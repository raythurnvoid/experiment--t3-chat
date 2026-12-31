import { R2 } from "@convex-dev/r2";
import { Workpool } from "@convex-dev/workpool";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import { r2_create_asset_key } from "./r2_assets.ts";
import { test_create_saved_placement_fixture as fixture } from "../server/files-saved-placement.test-fixtures.ts";
import {
	test_convex,
	test_create_saved_text_file,
	test_finish_transfer_run,
	test_mocks_fill_db_with,
	test_spy_handler,
} from "./setup.test.ts";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { ActionCtx } from "./_generated/server.js";
import {
	files_saved_placement_db_get_search_generation,
	files_saved_placement_db_get_node,
	files_saved_placement_db_get_slot,
} from "../server/files-saved-placement.ts";
import { files_media_validation_db_advance_version } from "./files_media_validation.ts";
import { list_tree_children } from "./files_tree.ts";
import { activities_db_require_by_source_id, activities_get_controls } from "./activities_db.ts";
import { files_pending_update_runs_db_request_stop } from "./files_pending_update_runs.ts";
import { files_transfer_db_request_stop } from "./files_transfer.ts";
import { files_ancestor_ids, files_archive_operation_id_new, files_PATH_MAX_LENGTH } from "../shared/files.ts";
import { files_sort_text_key } from "../shared/files-sort.ts";
import { channels_notifications_db_get_authority_pins } from "../server/channels-notifications.ts";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import {
	access_control_db_ensure_role_assignment,
	access_control_db_set_service_account_grant,
} from "./access_control.ts";
import { files_pending_overlay_list } from "../server/files-pending-overlay.ts";

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("cohort-wake-test-work" as never);
	vi.spyOn(Workpool.prototype, "cancel").mockResolvedValue(undefined as never);
	vi.spyOn(R2.prototype, "generateUploadUrl").mockImplementation(async (key = "") => ({
		key,
		url: "https://r2.test/upload",
	}));
	vi.spyOn(R2.prototype, "syncMetadata").mockResolvedValue(undefined);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(null, { status: 200 })),
	);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("Move cohort worker wake", () => {
	test("accepted uploads resume in pages after release, with no duplicate wake after a lost reply", async () => {
		const f = await fixture();
		const events = [];
		const reservations: Id<"files_move_source_reservations">[] = [];
		for (let index = 0; index < 10; index++) {
			const result = await f.asUser.mutation(api.files_nodes.create_upload_node, {
				membershipId: f.db.membershipId,
				parentId: "root",
				filename: `upload-${index}.png`,
				contentType: "image/png",
				size: 12,
			});
			if (result._nay) throw new Error(result._nay.message);
			const { nodeId, assetId } = result._yay;
			await f.stageNode(nodeId);
			reservations.push(
				await f.t.run((ctx) =>
					ctx.db.insert("files_move_source_reservations", {
						cohortId: f.cohortId,
						source: { kind: "saved", id: nodeId },
						mode: "placement",
						userId: null,
						generation: 1,
					}),
				),
			);
			const event = {
				assetId,
				r2Key: r2_create_asset_key({ ...f.db, assetId }),
				size: 12,
				eventId: `upload-event-${index}`,
			};
			events.push(event);
			expect(await f.t.mutation(internal.r2.process_uploaded_asset_event, event)).toEqual({ _yay: null });
		}
		const waiters = () =>
			f.t.run((ctx) =>
				ctx.db
					.query("files_move_waiters")
					.withIndex("by_cohort", (q) => q.eq("cohortId", f.cohortId))
					.collect(),
			);
		const scheduledEvents = () =>
			f.t.run(async (ctx) =>
				(await ctx.db.system.query("_scheduled_functions").collect())
					.filter((job) => job.name === "r2:process_uploaded_asset_event")
					.flatMap((job) => job.args),
			);
		const wake = () => f.t.mutation(internal.files_move_cohorts.wake_waiters, { cohortId: f.cohortId });
		expect(await waiters()).toHaveLength(10);
		await wake();
		expect(await scheduledEvents(), "staging never wakes accepted uploads").toEqual([]);
		await f.t.run((ctx) => ctx.db.patch("files_move_cohorts", f.cohortId, { phase: "complete" }));
		await wake();
		expect(await waiters(), "physical claims must be released before workers resume").toHaveLength(10);
		await f.t.run(async (ctx) => {
			for (const id of reservations) await ctx.db.delete("files_move_source_reservations", id);
			for (const claim of await ctx.db
				.query("files_move_slot_claims")
				.withIndex("by_cohort", (q) => q.eq("cohortId", f.cohortId))
				.collect())
				await ctx.db.delete("files_move_slot_claims", claim._id);
		});
		await wake();
		expect(await waiters(), "one native wake page leaves the remaining accepted uploads durable").toHaveLength(2);
		// Replay the lost reply. Removed rows cannot enqueue again.
		await wake();
		await wake();
		expect(await waiters()).toEqual([]);
		expect(await scheduledEvents(), "each accepted upload resumes exactly once").toEqual(events);
	});
});

async function native_rotation(count: number) {
	const t = test_convex({ transactionLimits: true });
	const db = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
	const scope = { organizationId: db.organizationId, workspaceId: db.workspaceId, userId: db.userId };
	const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
	const nodes: Id<"files_nodes">[] = [];
	for (let index = 0; index < count; index++) {
		if (index % 10 === 0) vi.setSystemTime(Date.now() + 60_000);
		const created = await asUser.mutation(api.files_nodes.create_folder_node, {
			membershipId: db.membershipId,
			parentId: "root",
			path: `/source-${index}`,
		});
		if (created._nay) throw new Error(created._nay.message);
		nodes.push(created._yay.nodeId);
	}
	const move = async (index: number, destName: string) => {
		const moved = await t.mutation(internal.files_pending_updates.upsert_file_pending_move_in_db, {
			...scope,
			target: { kind: "saved", id: nodes[index]! },
			destParent: { kind: "root" },
			destName,
		});
		if (moved._nay) throw new Error(moved._nay.message);
	};
	await move(0, "temporary-draft-name");
	for (let index = count - 1; index > 0; index--) await move(index, `source-${(index + 1) % count}`);
	await move(0, "source-1");
	const proposals = await t.run((ctx) =>
		Promise.all(
			nodes.map((id) =>
				ctx.db
					.query("files_pending_updates")
					.withIndex("by_user_target", (q) => q.eq("userId", db.userId).eq("target.kind", "saved").eq("target.id", id))
					.unique(),
			),
		),
	);
	const started = await asUser.mutation(api.files_pending_update_runs.start, {
		membershipId: db.membershipId,
		requestId: crypto.randomUUID(),
		kind: "accept",
		expectedItemCount: count,
		items: proposals.slice(0, 100).map((proposal) => ({
			pendingUpdateId: proposal!._id,
			reviewedRevision: proposal!.revision,
			selectedContentStateId: null,
		})),
	});
	if (started._nay) throw new Error(started._nay.message);
	const runId = started._yay.runId;
	for (let offset = 100; offset < count; offset += 100)
		expect(
			await asUser.mutation(api.files_pending_update_runs.append_items, {
				membershipId: db.membershipId,
				runId,
				offset,
				items: proposals.slice(offset, offset + 100).map((proposal) => ({
					pendingUpdateId: proposal!._id,
					reviewedRevision: proposal!.revision,
					selectedContentStateId: null,
				})),
			}),
		).toEqual({ _yay: null });
	expect(await asUser.mutation(api.files_pending_update_runs.seal, { membershipId: db.membershipId, runId })).toEqual({
		_yay: null,
	});
	for (let pass = 0; pass < 1000; pass++) {
		const job = await t.run((ctx) =>
			ctx.db
				.query("files_pending_overlay_jobs")
				.withIndex("by_org_ws", (q) =>
					q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId),
				)
				.first(),
		);
		if (job) {
			await t.mutation(internal.files_pending_overlay.run_job, {
				kind: job.kind,
				key: job.key,
				nextAttemptAt: job.nextAttemptAt,
			});
			continue;
		}
		await t.action(internal.files_pending_update_runs.plan, { runId, fence: 0 });
		const run = await t.run((ctx) => ctx.db.get("files_pending_update_runs", runId));
		if (run?.step !== "planning") break;
		if (pass === 999) throw new Error("Rotation planning did not finish");
	}
	await t.mutation(internal.files_pending_update_runs.advance, { runId });
	// The first step only takes the Review's ticket. The next step starts its group.
	await t.mutation(internal.files_pending_update_runs.advance, { runId });
	const unit = await t.run((ctx) =>
		ctx.db
			.query("files_pending_update_run_units")
			.withIndex("by_run_order", (q) => q.eq("runId", runId))
			.first(),
	);
	if (!unit?.cohortId) throw new Error("Rotation did not start a cohort");
	const readNames = () =>
		t.run((ctx) =>
			Promise.all(
				nodes.map((_node, index) =>
					files_saved_placement_db_get_slot(ctx.db, { ...scope, parentId: "root", name: `source-${index}` }),
				),
			),
		);
	return { t, db, scope, asUser, nodes, runId, cohortId: unit.cohortId, readNames };
}

async function finish_cohort(
	f: Pick<Awaited<ReturnType<typeof native_rotation>>, "t" | "cohortId" | "runId">,
	check?: (cohort: Doc<"files_move_cohorts">) => Promise<void>,
) {
	for (let pass = 0; pass < 10_000; pass++) {
		const cohort = await f.t.run((ctx) => ctx.db.get("files_move_cohorts", f.cohortId));
		if (!cohort) throw new Error("Missing cohort");
		if (check) await check(cohort);
		if (cohort.phase === "complete") {
			await f.t.mutation(internal.files_pending_update_runs.settle_cohort, { cohortId: cohort._id });
			await f.t.mutation(internal.files_pending_update_runs.advance, { runId: f.runId });
			return cohort;
		}
		await f.t.action(internal.files_move_run.run, {
			cohortId: cohort._id,
			step: cohort.step,
			runGeneration: cohort.runJob?.generation ?? null,
			mode: check ? "step" : "chain",
		});
	}
	throw new Error("The cohort did not finish");
}

/**
 * View reads use the slot's copy of the cohort view, so the copy must say what the cohort says.
 */
async function expect_slot_copies_view(f: Awaited<ReturnType<typeof native_rotation>>) {
	const { slot, cohort } = await f.t.run(async (ctx) => {
		const slot = await ctx.db
			.query("files_move_workspace_slots")
			.withIndex("by_workspace", (q) =>
				q.eq("organizationId", f.scope.organizationId).eq("workspaceId", f.scope.workspaceId),
			)
			.unique();
		return { slot, cohort: slot?.cohortId ? await ctx.db.get("files_move_cohorts", slot.cohortId) : null };
	});
	const toNormal = ["published", "finishing", "aborting", "complete"];
	if (slot?.cohortId) {
		expect(slot.cohortId).toBe(cohort?._id);
		expect(slot).not.toHaveProperty("generation");
		expect(cohort).not.toHaveProperty("slotGeneration");
		expect({ view: slot.visibleView, direction: slot.migrationDirection }).toEqual({
			view: cohort?.visibleView,
			direction: toNormal.includes(cohort!.phase) ? "to_normal" : "to_cohort",
		});
	} else {
		expect(slot, "release keeps the idle slot").not.toBeNull();
		expect(slot, "an idle slot has no visible view field").not.toHaveProperty("visibleView");
		expect(slot, "an idle slot has no migration direction field").not.toHaveProperty("migrationDirection");
	}
}

describe("Move cohort publication", () => {
	test("linked review items queue every selected saved subtree before descendants", async () => {
		const f = await native_rotation(3);
		for (let pass = 0; pass < 3; pass++) {
			const cohort = (await f.t.run((ctx) => ctx.db.get("files_move_cohorts", f.cohortId)))!;
			if (cohort.workPhase !== "items") break;
			await f.t.mutation(internal.files_move_cohorts.advance, {
				cohortId: cohort._id,
				step: cohort.step,
				runGeneration: cohort.runJob?.generation ?? null,
				join: false,
			});
		}
		const ranges = await f.t.run((ctx) =>
			ctx.db
				.query("files_move_work_ranges")
				.withIndex("by_cohort_key", (q) => q.eq("cohortId", f.cohortId))
				.collect(),
		);
		expect(
			ranges.map((range) => range.key).sort(),
			"each review item producer queues its selected saved subtree",
		).toEqual(f.nodes.map((id) => `saved-children:${id}`).sort());
		expect(
			ranges.map(({ status, processedCount, cursor }) => ({ status, processedCount, cursor })),
			"all selected subtrees are queued before any descendant work",
		).toEqual(
			f.nodes.map(() => ({
				status: "queued",
				processedCount: 0,
				cursor: JSON.stringify({ source: "before", cursor: null }),
			})),
		);
		expect(await f.t.run((ctx) => ctx.db.get("files_move_cohorts", f.cohortId))).toMatchObject({
			workPhase: "descendants",
			stagedItemCount: 3,
			pendingWorkCount: 3,
			publishedAt: null,
		});
		await finish_cohort(f);
		expect((await f.readNames()).map((node) => node?._id)).toEqual([f.nodes[2], f.nodes[0], f.nodes[1]]);
	});

	test("moves 140 linked items without a selection cap", async () => {
		const f = await native_rotation(140);
		expect((await f.readNames()).map((node) => node?._id)).toEqual(f.nodes);
		const finished = await finish_cohort(f);
		expect(finished.errorCode, "the linked group passes the former 139-item cap").toBeNull();
		expect(finished.publishedAt).not.toBeNull();
		expect(
			(await f.readNames()).map((node) => node?._id),
			"every linked destination has its final file ID",
		).toEqual([f.nodes.at(-1), ...f.nodes.slice(0, -1)]);
	}, 300_000);

	test("keeps normal names until one complete group switch", async () => {
		const f = await native_rotation(3);
		const authority = await f.t.run((ctx) => channels_notifications_db_get_authority_pins(ctx.db, f.scope));
		let switched = false;
		const finished = await finish_cohort(f, async (cohort) => {
			expect(
				await f.t.run((ctx) => channels_notifications_db_get_authority_pins(ctx.db, f.scope)),
				"a rename and its cleanup must not reveal hidden activity through Messages",
			).toEqual(authority);
			const ids = (await f.readNames()).map((node) => node?._id);
			if (cohort.publishedAt === null)
				expect(ids, "all old normal names keep the same file IDs until publication").toEqual(f.nodes);
			else {
				expect(ids, "publication exposes every final name at once").toEqual([f.nodes[2], f.nodes[0], f.nodes[1]]);
				switched = true;
			}
		});
		expect(finished.errorCode).toBeNull();
		expect(switched).toBe(true);
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect())).toEqual([]);
		expect(await f.t.run((ctx) => ctx.db.query("files_move_source_reservations").collect())).toEqual([]);
		expect(await f.t.run((ctx) => ctx.db.query("files_saved_places").collect())).toEqual([]);
	}, 120_000);

	test("a sharing change right before publication stops the Move", async () => {
		const f = await native_rotation(3);
		let restricted = false;
		const finished = await finish_cohort(f, async (cohort) => {
			if (restricted || cohort.workPhase !== "publish") return;
			expect(
				await f.asUser.mutation(api.files_sharing.restrict_node, {
					membershipId: f.db.membershipId,
					nodeId: f.nodes[0]!,
				}),
			).toEqual({ _yay: null });
			restricted = true;
		});
		expect(restricted).toBe(true);
		expect(finished.publishedAt, "a selected-place sharing change cannot publish the old plan").toBeNull();
		expect(finished.errorCode).toBe("needs_review");
	}, 120_000);

	test("Stop before publication keeps all old names and proposals", async () => {
		const f = await native_rotation(3);
		await f.t.action(internal.files_move_run.run, {
			cohortId: f.cohortId,
			step: 0,
			mode: "step",
			runGeneration: (await f.t.run((ctx) => ctx.db.get("files_move_cohorts", f.cohortId)))!.runJob?.generation ?? null,
		});
		const activityId = await f.t.run(
			async (ctx) =>
				(await ctx.db
					.query("activities")
					.withIndex("by_source_id", (q) => q.eq("source.id", f.runId))
					.unique())!._id,
		);
		expect(
			await f.asUser.mutation(api.activities.request_stop, { membershipId: f.db.membershipId, activityId }),
		).toEqual({ _yay: null });
		const finished = await finish_cohort(f);
		expect(finished.publishedAt).toBeNull();
		expect((await f.readNames()).map((node) => node?._id)).toEqual(f.nodes);
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect())).toHaveLength(3);
	}, 120_000);

	test("Stop after publication keeps the group and finishes physical repair", async () => {
		const f = await native_rotation(3);
		let stopped = false;
		const finished = await finish_cohort(f, async (cohort) => {
			if (cohort.publishedAt === null || stopped) return;
			const activityId = await f.t.run(
				async (ctx) =>
					(await ctx.db
						.query("activities")
						.withIndex("by_source_id", (q) => q.eq("source.id", f.runId))
						.unique())!._id,
			);
			expect(
				await f.asUser.mutation(api.activities.request_stop, { membershipId: f.db.membershipId, activityId }),
			).toEqual({ _yay: null });
			stopped = true;
		});
		expect(stopped).toBe(true);
		expect(finished.publishedAt).not.toBeNull();
		expect(
			(await f.readNames()).map((node) => node?._id),
			"Stop keeps every published destination",
		).toEqual([f.nodes[2], f.nodes[0], f.nodes[1]]);
		expect(
			await f.t.run((ctx) =>
				Promise.all(f.nodes.map((id) => ctx.db.get("files_nodes", id))).then((nodes) =>
					nodes.map((node) => node?.moveCohortId ?? null),
				),
			),
			"repair removes every physical marker after Stop",
		).toEqual([null, null, null]);
		expect(await f.t.run((ctx) => ctx.db.query("files_move_source_reservations").collect())).toEqual([]);
	}, 120_000);

	test("history cleanup waits for a stopped review's published repair without a busy loop", async () => {
		const f = await native_rotation(3);
		for (let pass = 0; ; pass++) {
			const cohort = (await f.t.run((ctx) => ctx.db.get("files_move_cohorts", f.cohortId)))!;
			if (cohort.publishedAt !== null) break;
			if (pass === 1_000) throw new Error("The group did not publish");
			await f.t.action(internal.files_move_run.run, {
				cohortId: cohort._id,
				step: cohort.step,
				runGeneration: cohort.runJob?.generation ?? null,
				mode: "step",
			});
		}
		// A timeout ends the Activity at once. The run cannot go while its group still repairs.
		await f.t.run((ctx) =>
			files_pending_update_runs_db_request_stop(ctx, { runId: f.runId, reason: "timeout", now: Date.now() }),
		);
		expect(
			await f.t.mutation(internal.activities.cleanup_history, { _test_now: Date.now() + 8 * 24 * 60 * 60 * 1000 }),
		).toEqual({ deletedCount: 0, done: false });
		const retries = (await f.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()))
			.filter((job) => job.name.endsWith("activities:cleanup_history") && job.state.kind === "pending")
			.map((job) => job.scheduledTime - Date.now());
		expect(retries, "a pass that deleted nothing ends the chain, and the daily cron tries again").toEqual([]);
	}, 120_000);

	test("Stop keeps the review Activity until its saved group ends repair", async () => {
		const f = await native_rotation(3);
		for (let pass = 0; ; pass++) {
			const cohort = (await f.t.run((ctx) => ctx.db.get("files_move_cohorts", f.cohortId)))!;
			if (cohort.publishedAt !== null) break;
			if (pass === 1_000) throw new Error("The group did not publish");
			await f.t.action(internal.files_move_run.run, {
				cohortId: cohort._id,
				step: cohort.step,
				runGeneration: cohort.runJob?.generation ?? null,
				mode: "step",
			});
		}
		const activity = () => f.t.run((ctx) => activities_db_require_by_source_id(ctx, f.runId));
		expect(
			await f.asUser.mutation(api.activities.request_stop, {
				membershipId: f.db.membershipId,
				activityId: (await activity())._id,
			}),
		).toEqual({ _yay: null });
		expect((await activity()).status, "Stop waits while the saved group repairs").toBe("stopping");
		await finish_cohort(f);
		expect((await activity()).status, "the Activity ends with the repair").toBe("canceled");
	}, 120_000);

	test("a new folder elsewhere does not stop publication", async () => {
		const f = await native_rotation(3);
		await f.t.action(internal.files_move_run.run, {
			cohortId: f.cohortId,
			step: 0,
			mode: "step",
			runGeneration: (await f.t.run((ctx) => ctx.db.get("files_move_cohorts", f.cohortId)))!.runJob?.generation ?? null,
		});
		expect(
			await f.asUser.mutation(api.files_nodes.create_folder_node, {
				membershipId: f.db.membershipId,
				parentId: "root",
				path: "/outside-change",
			}),
		).toHaveProperty("_yay.nodeId");
		const finished = await finish_cohort(f);
		expect(finished.errorCode, "a new folder outside the Move does not stop it").toBeNull();
		expect(finished.publishedAt).not.toBeNull();
		expect((await f.readNames()).map((node) => node?._id)).toEqual([f.nodes[2], f.nodes[0], f.nodes[1]]);
	}, 120_000);

	test("a fresh access change stops publication without changing old names", async () => {
		const f = await native_rotation(3);
		await f.t.action(internal.files_move_run.run, {
			cohortId: f.cohortId,
			step: 0,
			mode: "step",
			runGeneration: (await f.t.run((ctx) => ctx.db.get("files_move_cohorts", f.cohortId)))!.runJob?.generation ?? null,
		});
		await f.t.run((ctx) => files_media_validation_db_advance_version(ctx, f.scope));
		const finished = await finish_cohort(f);
		expect(finished.publishedAt, "a changed workspace clock prevents publication").toBeNull();
		expect(finished.errorCode).toBe("needs_review");
		expect((await f.readNames()).map((node) => node?._id)).toEqual(f.nodes);
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect())).toHaveLength(3);
	}, 120_000);

	test("a step that lost its preparation to a duplicate run does not stop the Move", async () => {
		const f = await native_rotation(3);
		const cohort = await f.t.run((ctx) => ctx.db.get("files_move_cohorts", f.cohortId));
		await f.t.mutation(internal.files_move_cohorts.resume, {
			cohortId: f.cohortId,
			step: cohort!.step,
			runGeneration: cohort!.runJob?.generation ?? null,
			error: { name: "stopped", message: "This Move step is no longer current." },
		});
		const finished = await finish_cohort(f);
		expect(finished.errorCode, "the stale step does not abort the Move").toBeNull();
		expect(finished.publishedAt).not.toBeNull();
	}, 120_000);

	test("history cleanup keeps the group until its parent is gone, then drains child rows", async () => {
		const f = await native_rotation(3);
		await finish_cohort(f);
		await f.t.mutation(internal.files_move_cohorts.cleanup, { cohortId: f.cohortId });
		expect(
			await f.t.run((ctx) => ctx.db.get("files_move_cohorts", f.cohortId)),
			"parent history still owns the group",
		).not.toBeNull();
		for (let pass = 0; pass < 50; pass++) {
			await f.t.mutation(internal.activities.cleanup_history, {
				_test_now: Date.now() + 8 * 24 * 60 * 60 * 1000,
				_test_disableReschedule: true,
			});
			if (!(await f.t.run((ctx) => ctx.db.get("files_pending_update_runs", f.runId)))) break;
		}
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_update_runs", f.runId))).toBeNull();
		const pending = async (name: string) =>
			(await f.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()))
				.filter((job) => job.name.endsWith(name) && job.state.kind === "pending")
				.map((job) => job.args[0]);
		const origins = await pending("files_move_cohorts:cleanup_origin");
		expect(origins, "deleting the parent starts its groups' cleanup").toEqual([
			{ origin: { kind: "review", runId: f.runId }, cursor: null },
		]);
		await f.t.mutation(internal.files_move_cohorts.cleanup_origin, origins[0]);
		expect(await pending("files_move_cohorts:cleanup")).toContainEqual({ cohortId: f.cohortId });
		for (let pass = 0; pass < 50; pass++) {
			await f.t.mutation(internal.files_move_cohorts.cleanup, { cohortId: f.cohortId });
			if (!(await f.t.run((ctx) => ctx.db.get("files_move_cohorts", f.cohortId)))) break;
		}
		expect(
			await f.t.run((ctx) => ctx.db.get("files_move_cohorts", f.cohortId)),
			"group history drains after its parent",
		).toBeNull();
		expect(await f.t.run((ctx) => ctx.db.query("files_move_cohort_nodes").collect())).toEqual([]);
		expect((await f.readNames()).map((node) => node?._id)).toEqual([f.nodes[2], f.nodes[0], f.nodes[1]]);
	}, 120_000);

	test("one recover chain starts cleanup for every due group whose parent is gone", async () => {
		const f = await native_rotation(3);
		const finished = await finish_cohort(f);
		await f.t.run(async (ctx) => {
			// Copies of the finished group have no child rows, so each cleanup ends in one step.
			const { _id, _creationTime, ...fields } = finished;
			for (let copy = 0; copy < 20; copy++) await ctx.db.insert("files_move_cohorts", fields);
			await ctx.db.delete("files_pending_update_runs", f.runId);
			for (const job of await ctx.db.system.query("_scheduled_functions").collect())
				if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
		});
		vi.setSystemTime(Date.now() + 31 * 60_000);
		await f.t.mutation(internal.files_move_cohorts.recover, {});
		for (let pass = 0; pass < 100; pass++) {
			vi.advanceTimersByTime(1_000);
			await f.t.finishInProgressScheduledFunctions();
		}
		expect(
			await f.t.run(async (ctx) => (await ctx.db.query("files_move_cohorts").collect()).length),
			"every due group is cleaned, not only the first page",
		).toBe(0);
	}, 120_000);

	test.each(["finish", "stop", "abort"] as const)(
		"the slot copies the cohort's view at every step (%s)",
		async (end) => {
			const f = await native_rotation(3);
			await expect_slot_copies_view(f);
			await f.t.action(internal.files_move_run.run, {
				cohortId: f.cohortId,
				step: 0,
				runGeneration:
					(await f.t.run((ctx) => ctx.db.get("files_move_cohorts", f.cohortId)))!.runJob?.generation ?? null,
				mode: "step",
			});
			if (end === "stop") {
				const activity = await f.t.run((ctx) => activities_db_require_by_source_id(ctx, f.runId));
				expect(
					await f.asUser.mutation(api.activities.request_stop, {
						membershipId: f.db.membershipId,
						activityId: activity._id,
					}),
				).toEqual({ _yay: null });
			}
			// A changed access clock makes the Move abort before it publishes.
			if (end === "abort") await f.t.run((ctx) => files_media_validation_db_advance_version(ctx, f.scope));
			const phases = new Set<string>();
			const finished = await finish_cohort(f, async (cohort) => {
				phases.add(cohort.phase);
				await expect_slot_copies_view(f);
			});
			expect(finished.errorCode).toBe(end === "finish" ? null : end === "stop" ? "stopped" : "needs_review");
			expect(phases, "the checks saw each view change").toContain(end === "finish" ? "published" : "aborting");
		},
		120_000,
	);

	test("a tree page reads neither the Move cohort nor the search number, so Move steps do not run it again", async () => {
		const f = await native_rotation(3);
		const outside = await f.asUser.mutation(api.files_nodes.create_folder_node, {
			membershipId: f.db.membershipId,
			parentId: "root",
			path: "/outside",
		});
		if (outside._nay) throw new Error(outside._nay.message);
		await f.asUser.mutation(api.files_nodes.create_folder_node, {
			membershipId: f.db.membershipId,
			parentId: outside._yay.nodeId,
			path: "inner",
		});
		// Convex runs a query again when a doc it read changes, and every Move step patches the cohort.
		const cohortReads: unknown[][] = [];
		const tables = new Set<string>();
		test_spy_handler(list_tree_children, async (handler, ctx, args) => {
			const get = vi.spyOn(ctx.db, "get");
			const query = vi.spyOn(ctx.db, "query");
			const result = await handler(ctx, args);
			cohortReads.push(...get.mock.calls.filter((call) => call.includes(f.cohortId)));
			for (const [table] of query.mock.calls) tables.add(table);
			return result;
		});
		const page = await f.asUser.query(api.files_tree.list_tree_children, {
			membershipId: f.db.membershipId,
			stream: "normal",
			parentId: outside._yay.nodeId,
			kind: "folder",
			restricted: false,
			paginationOpts: { numItems: 10, cursor: null },
		});
		expect(page.page.map((row) => row.name)).toEqual(["inner"]);
		expect(cohortReads, "the page never reads the Move cohort").toEqual([]);
		expect(tables, "an unrelated folder never reads the Move slot").not.toContain("files_move_workspace_slots");
		expect(tables, "the page does not read the search number").not.toContain("files_move_search_generations");
	});

	test("the slot changes only with the saved view, while search changes many times", async () => {
		const f = await native_rotation(3);
		const read = () =>
			f.t.run(async (ctx) => ({
				slot: await ctx.db
					.query("files_move_workspace_slots")
					.withIndex("by_workspace", (q) =>
						q.eq("organizationId", f.scope.organizationId).eq("workspaceId", f.scope.workspaceId),
					)
					.unique(),
				search: await files_saved_placement_db_get_search_generation(ctx.db, f.scope),
			}));
		const first = await read();
		let last = first;
		const slotChanges: string[] = [];
		await finish_cohort(f, async () => {
			const next = await read();
			if (JSON.stringify(next.slot) !== JSON.stringify(last.slot))
				slotChanges.push(
					next.slot?.cohortId ? `${next.slot.visibleView}/${next.slot.migrationDirection}` : "null/null",
				);
			last = next;
		});
		// Only folders with staged places read this slot.
		expect(slotChanges, "only publish and complete change the slot").toEqual(["after/to_normal", "null/null"]);
		expect(last.search - first.search, "each cleaned node still restarts search").toBeGreaterThan(2);
	}, 120_000);
});

async function transfer_workspace() {
	const t = test_convex();
	const db = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
	const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
	const folder = async (path: string) => {
		const created = await t.mutation(internal.files_nodes.create_folder_node_by_path, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			path,
		});
		if (created._nay) throw new Error(created._nay.message);
		return created._yay.nodeId;
	};
	const node = (id: Id<"files_nodes">) => t.run((ctx) => ctx.db.get("files_nodes", id));
	// Start a Move and step its group by hand until `isReady` holds.
	const move = async (
		sourceId: Id<"files_nodes">,
		targetParentId: Id<"files_nodes"> | "root",
		isReady: (cohortId: Id<"files_move_cohorts">) => Promise<boolean>,
	) => {
		const started = await asUser.mutation(api.files_transfer.accept_input, {
			membershipId: db.membershipId,
			requestId: crypto.randomUUID(),
			kind: "move",
			sourceIds: [sourceId],
			expectedSourceCount: 1,
			targetParentId,
		});
		if (started._nay) throw new Error(started._nay.message);
		expect(
			await asUser.mutation(api.files_transfer.seal, { membershipId: db.membershipId, runId: started._yay.runId }),
		).toEqual({ _yay: null });
		const slot = () =>
			t.run((ctx) =>
				ctx.db
					.query("files_move_workspace_slots")
					.withIndex("by_workspace", (q) => q.eq("organizationId", db.organizationId).eq("workspaceId", db.workspaceId))
					.unique(),
			);
		for (let pass = 0; pass < 10 && !(await slot())?.cohortId; pass++)
			await t.mutation(internal.files_transfer.advance, { runId: started._yay.runId });
		const cohortId = (await slot())?.cohortId;
		if (!cohortId) throw new Error("The Move did not start a group");
		for (let pass = 0; !(await isReady(cohortId)); pass++) {
			if (pass === 100) throw new Error("The Move did not reach the wanted step");
			const cohort = (await t.run((ctx) => ctx.db.get("files_move_cohorts", cohortId)))!;
			await t.mutation(internal.files_move_cohorts.advance, {
				cohortId,
				step: cohort.step,
				runGeneration: cohort.runJob?.generation ?? null,
				join: false,
			});
		}
		return cohortId;
	};
	const finish = () => t.finishAllScheduledFunctions(vi.runAllTimers, 2_000);
	return { t, db, asUser, folder, node, move, finish };
}

async function add_reader(w: Awaited<ReturnType<typeof transfer_workspace>>) {
	return await w.t.run(async (ctx) => {
		const userId = await ctx.db.insert("users", { clerkUserId: "move-reader" });
		const membershipId = await ctx.db.insert("organizations_workspaces_users", {
			organizationId: w.db.organizationId,
			workspaceId: w.db.workspaceId,
			userId,
			active: true,
			pendingOrganizationRemoval: false,
			updatedAt: Date.now(),
			displayName: "",
			sortDisplayName: "",
		});
		await access_control_db_ensure_role_assignment(ctx, {
			organizationId: w.db.organizationId,
			workspaceId: w.db.workspaceId,
			userId,
			role: "member",
			now: Date.now(),
		});
		return { userId, membershipId };
	});
}

describe("Move cohort and folder-wide jobs", () => {
	test("direct child extension listings follow saved and draft places during a folder Move", async () => {
		const w = await transfer_workspace();
		const source = await w.folder("/source");
		const dest = await w.folder("/dest");
		await test_create_saved_text_file(w.t, { membershipId: w.db.membershipId, path: "/source/saved.md" });
		await w.finish();
		for (const path of ["/source/draft.md", "/source/other.txt"]) {
			const draft = await w.t.mutation(internal.files_nodes.create_private_node_by_path, {
				organizationId: w.db.organizationId,
				workspaceId: w.db.workspaceId,
				userId: w.db.userId,
				path,
				kind: "file",
			});
			expect(draft._nay).toBeUndefined();
		}
		const read = async (folderPath: string) => {
			const result = await files_pending_overlay_list(
				{ runQuery: w.t.query } as unknown as Pick<ActionCtx, "runQuery">,
				{
					organizationId: w.db.organizationId,
					workspaceId: w.db.workspaceId,
					visibilityUserId: w.db.userId,
					subject: { kind: "user", userId: w.db.userId, plugin: null },
					overlayUserId: w.db.userId,
					folderPath,
					mode: "children",
					kind: "file",
					lowercaseExtension: "md",
					orderBy: "name",
					order: "asc",
					numItems: 10,
					cursor: null,
				},
			);
			if (result._nay) throw new Error(result._nay.message);
			return result._yay.items.map((row) => row.path);
		};
		expect(await read("/source")).toEqual(["/source/draft.md", "/source/saved.md"]);

		const cohortId = await w.move(source, dest, (id) =>
			w.t.run(async (ctx) => (await ctx.db.get("files_move_cohorts", id))?.phase === "published"),
		);
		const movedDrafts = await w.t.run((ctx) =>
			ctx.db
				.query("files_pending_places")
				.withIndex("by_move_view", (q) => q.eq("moveView.cohortId", cohortId).eq("moveView.view", "after"))
				.collect(),
		);
		expect(movedDrafts.map((place) => place.name)).toContain("draft.md");
		expect(await read("/dest/source")).toEqual(["/dest/source/draft.md", "/dest/source/saved.md"]);
	});

	test("a Move into a restricted folder rechecks the moved file's comments after publication", async () => {
		const w = await transfer_workspace();
		// The raw membership fixture has no lifetime yet. Intake must not create that authority fact here.
		await w.t.run(async (ctx) =>
			organizations_membership_lifetimes_db_ensure(
				ctx,
				(await ctx.db.get("organizations_workspaces_users", w.db.membershipId))!,
			),
		);
		const file = await test_create_saved_text_file(w.t, { membershipId: w.db.membershipId, path: "/plan.md" });
		const target = await w.folder("/restricted");
		expect(
			await w.asUser.mutation(api.files_sharing.restrict_node, {
				membershipId: w.db.membershipId,
				nodeId: target,
			}),
		).toEqual({ _yay: null });
		const reader = await add_reader(w);
		const asReader = w.t.withIdentity({ issuer: "https://clerk.test", external_id: reader.userId });
		for (const [as, membershipId, mentionUserIds] of [
			[asReader, reader.membershipId, []],
			[w.asUser, w.db.membershipId, [reader.userId]],
		] as const) {
			vi.setSystemTime(Date.now() + 1_001);
			const sent = await as.mutation(api.channels_messages.send_message, {
				membershipId,
				target: { kind: "file_comment", fileNodeId: file, anchorExcerpt: null },
				clientMessageId: crypto.randomUUID(),
				body: "Hello",
				mentionUserIds: [...mentionUserIds],
				fileMentionIds: [],
				fileQuotes: [],
				replyTo: null,
				attachments: [],
				alsoInChannel: false,
				title: null,
			});
			if (sent._nay) throw new Error(sent._nay.message);
		}
		// A comment does not follow the file. The reader follows it here, so the mention counts as a
		// mention channel.
		const channelId = await asReader.query(api.channels.get_file_channel, {
			membershipId: reader.membershipId,
			fileNodeId: file,
		});
		expect(
			await asReader.mutation(api.channels.join_channel, {
				membershipId: reader.membershipId,
				channelId: channelId!,
			}),
		).toEqual({ _yay: null });
		await w.finish();
		const totals = (as: typeof asReader, membershipId: Id<"organizations_workspaces_users">) =>
			as.query(api.channels_notifications.get_summary, { membershipId });
		const readerBefore = await totals(asReader, reader.membershipId);
		expect(readerBefore).toMatchObject({ state: "delayed", mentionChannels: 1 });
		const ownerBefore = await totals(w.asUser, w.db.membershipId);
		expect(ownerBefore).toMatchObject({ state: "delayed" });
		await w.move(file, target, async () => !!(await w.node(file))?.moveCohortId);
		await w.finish();
		expect((await w.node(file))?.parentId).toBe(target);
		// The scope key holds the workspace clock, so any reset during the Move would change it.
		expect(await totals(w.asUser, w.db.membershipId), "a file Move never resets other members' totals").toEqual(
			ownerBefore,
		);
		const readerAfter = await totals(asReader, reader.membershipId);
		expect(readerAfter, "the reader lost the moved file and its mention").toMatchObject({
			state: "delayed",
			mentionChannels: 0,
		});
	}, 120_000);

	test('a Move of an "Add people" folder into a restricted folder resets the workspace totals', async () => {
		const w = await transfer_workspace();
		const reader = await add_reader(w);
		const shared = await w.folder("/shared");
		await test_create_saved_text_file(w.t, { membershipId: w.db.membershipId, path: "/shared/plan.md" });
		expect(
			await w.asUser.mutation(api.files_sharing.set_node_share_grant, {
				membershipId: w.db.membershipId,
				nodeId: shared,
				principal: { kind: "user", userId: reader.userId },
				level: "read",
			}),
		).toEqual({ _yay: null });
		const target = await w.folder("/restricted");
		expect(
			await w.asUser.mutation(api.files_sharing.restrict_node, {
				membershipId: w.db.membershipId,
				nodeId: target,
			}),
		).toEqual({ _yay: null });
		await w.finish();
		expect((await w.node(shared))?.extendedScopeNodeId, 'the share made the folder an "Add people" root').toBe(shared);
		const pins = () => w.t.run((ctx) => channels_notifications_db_get_authority_pins(ctx.db, w.db));
		const before = (await pins()).workspaceAuthorityPin?.revision ?? 0;
		await w.move(shared, target, async () => !!(await w.node(shared))?.moveCohortId);
		await w.finish();
		expect((await w.node(shared))?.parentId).toBe(target);
		// The file inside keeps its pointer at the moved root, so it gets no write of its own.
		expect(
			(await pins()).workspaceAuthorityPin?.revision ?? 0,
			"the items inside the moved root changed access without a write of their own",
		).toBeGreaterThan(before);
	}, 120_000);

	test("a cleaned child stays out of the Trash list while its parent still uses the published Move view", async () => {
		const w = await transfer_workspace();
		const parent = await w.folder("/archive");
		const child = await w.folder("/archive/child");
		const scope = { organizationId: w.db.organizationId, workspaceId: w.db.workspaceId, userId: w.db.userId };
		const items = [];
		// Selecting the child first makes its physical cleanup finish before its parent's.
		for (const nodeId of [child, parent]) {
			expect(
				await w.t.mutation(internal.files_pending_updates.upsert_file_pending_archive_in_db, {
					...scope,
					target: { kind: "saved", id: nodeId },
				}),
			).toHaveProperty("_yay");
			const proposal = (await w.t.run((ctx) =>
				ctx.db
					.query("files_pending_updates")
					.withIndex("by_user_target", (q) =>
						q.eq("userId", scope.userId).eq("target.kind", "saved").eq("target.id", nodeId),
					)
					.unique(),
			))!;
			items.push({ pendingUpdateId: proposal._id, reviewedRevision: proposal.revision, selectedContentStateId: null });
		}
		const started = await w.asUser.mutation(api.files_pending_update_runs.start, {
			membershipId: w.db.membershipId,
			requestId: crypto.randomUUID(),
			kind: "accept",
			expectedItemCount: 2,
			items,
		});
		if (started._nay) throw new Error(started._nay.message);
		const { runId } = started._yay;
		expect(
			await w.asUser.mutation(api.files_pending_update_runs.seal, { membershipId: w.db.membershipId, runId }),
		).toEqual({ _yay: null });
		let cohortId: Id<"files_move_cohorts"> | null = null;
		for (let pass = 0; !cohortId; pass++) {
			if (pass === 100) throw new Error("The grouped Archive did not start");
			const job = await w.t.run((ctx) =>
				ctx.db
					.query("files_pending_overlay_jobs")
					.withIndex("by_org_ws", (q) =>
						q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId),
					)
					.first(),
			);
			if (job) {
				await w.t.mutation(internal.files_pending_overlay.run_job, {
					kind: job.kind,
					key: job.key,
					nextAttemptAt: job.nextAttemptAt,
				});
				continue;
			}
			const run = (await w.t.run((ctx) => ctx.db.get("files_pending_update_runs", runId)))!;
			if (run.step === "planning")
				await w.t.action(internal.files_pending_update_runs.plan, { runId, fence: run.fence });
			else await w.t.mutation(internal.files_pending_update_runs.advance, { runId });
			cohortId =
				(
					await w.t.run((ctx) =>
						ctx.db
							.query("files_pending_update_run_units")
							.withIndex("by_run_order", (q) => q.eq("runId", runId))
							.first(),
					)
				)?.cohortId ?? null;
		}
		for (let pass = 0; ; pass++) {
			if (pass === 100) throw new Error("The grouped Archive did not clean its child first");
			const physicalChild = (await w.node(child))!;
			const physicalParent = (await w.node(parent))!;
			if (physicalChild.moveCohortId === undefined && physicalChild.archiveOperationId !== null) {
				expect(physicalParent.moveCohortId).toBe(cohortId);
				expect(physicalParent.archiveOperationId).toBeNull();
				break;
			}
			const cohort = (await w.t.run((ctx) => ctx.db.get("files_move_cohorts", cohortId!)))!;
			await w.t.mutation(internal.files_move_cohorts.advance, {
				cohortId,
				step: cohort.step,
				runGeneration: cohort.runJob?.generation ?? null,
				join: false,
			});
		}
		expect(
			await w.asUser.mutation(api.files_nodes.read_only_set, {
				membershipId: w.db.membershipId,
				nodeId: child,
				readOnly: true,
			}),
		).toEqual({ _nay: { name: "in_trash", message: '"child" is in Trash. Restore it first.' } });
		// The parent's doc is not in Trash yet, but the saved view already shows it there.
		expect(
			await w.t.run(async (ctx) => {
				const serviceAccountId = await ctx.db.insert("access_control_service_accounts", {
					organizationId: scope.organizationId,
					workspaceId: scope.workspaceId,
					name: "Script",
					createdBy: scope.userId,
					createdAt: 10,
					updatedAt: 10,
					revokedAt: null,
				});
				return await access_control_db_set_service_account_grant(ctx, {
					organizationId: scope.organizationId,
					workspaceId: scope.workspaceId,
					serviceAccountId,
					resource: { kind: "file", nodeId: parent },
					level: "read",
				});
			}),
		).toEqual({ _nay: { name: "in_trash", message: '"archive" is in Trash. Restore it first.' } });
		expect(
			await w.asUser.query(api.files_tree.get_current_user_file_write_permission, {
				membershipId: w.db.membershipId,
				nodeId: parent,
			}),
			"an open editor stops typing when the saved view shows Trash",
		).toBe(false);
		const during = await w.asUser.query(api.files_tree.list_trash_entries, {
			membershipId: w.db.membershipId,
			folderId: null,
			paginationOpts: { numItems: 10, cursor: null },
		});
		expect(
			during.page.map((row) => row._id),
			"a cleaned child stays out of Trash while its parent is held",
		).toEqual([]);
		await finish_cohort({ t: w.t, runId, cohortId });
		const [root, inside] = await w.t.run((ctx) =>
			Promise.all([ctx.db.get("files_nodes", parent), ctx.db.get("files_nodes", child)]),
		);
		expect(inside!.archiveOperationId).toBe(root!.archiveOperationId);
		expect(inside!.treePath.startsWith(root!.treePath)).toBe(true);
		expect(inside!.parentId).toBe(parent);
		const final = await w.asUser.query(api.files_tree.list_trash_entries, {
			membershipId: w.db.membershipId,
			folderId: null,
			paginationOpts: { numItems: 10, cursor: null },
		});
		expect(
			final.page.map((row) => row._id),
			"only the parent lists after the grouped Archive finishes",
		).toEqual([parent]);
	});

	test("a Move an account started stops when its level drops after the checks", async () => {
		const w = await transfer_workspace();
		const space = await w.asUser.mutation(api.files_nodes.create_folder_node, {
			membershipId: w.db.membershipId,
			parentId: "root",
			path: "team",
			privateSpace: true,
		});
		if (space._nay) throw new Error(space._nay.message);
		await w.folder("/notes");
		const boxId = await w.folder("/team/box");
		// Keep work beyond the initial transaction's budget, before publication.
		for (let index = 0; index < 64; index++) await w.folder(`/team/box/child-${index}`);
		const account = await w.asUser.mutation(api.access_control.create_service_account, {
			membershipId: w.db.membershipId,
			name: "Organizer bot",
		});
		if (account._nay) throw new Error(account._nay.message);
		const { serviceAccountId } = account._yay;
		const set_grant = async (
			resource: { kind: "workspace" } | { kind: "file"; nodeId: Id<"files_nodes"> },
			level: "write" | "manage",
		) =>
			expect(
				await w.asUser.mutation(api.access_control.set_service_account_grant, {
					membershipId: w.db.membershipId,
					serviceAccountId,
					resource,
					level,
				}),
			).toEqual({ _yay: null });
		await set_grant({ kind: "workspace" }, "write");
		await set_grant({ kind: "file", nodeId: space._yay.nodeId }, "manage");
		// Only a signed-in person creates keys. Key creation has a small rate bucket, so let it refill first.
		await w.t.run((ctx) => ctx.db.patch("users", w.db.userId, { clerkUserId: "clerk-move-owner" }));
		vi.advanceTimersByTime(60_000);
		const key = await w.asUser.mutation(api.public_api.api_credential_create, {
			membershipId: w.db.membershipId,
			serviceAccountId,
			name: "Organizer bot",
			scopes: ["files:list", "files:write", "files:permissions"],
		});
		if (key._nay) throw new Error(key._nay.message);
		const response = await w.t.fetch("/api/v1/files/move", {
			method: "POST",
			headers: { Authorization: `Bearer ${key._yay.credential}`, "Content-Type": "application/json" },
			body: JSON.stringify({ from: ["/team/box"], to: "/notes", requestId: "lower-level" }),
		});
		const { jobId } = (await response.json()) as { jobId: Id<"activities"> };
		expect(response.status).toBe(200);
		const activity = (await w.t.run((ctx) => ctx.db.get("activities", jobId)))!;
		if (activity.source.kind !== "files_transfer_run") throw new Error("Not a transfer job");

		// Can edit on the space is not enough to take a folder out of it. The Move checked the folder before.
		let lowered = false;
		await test_finish_transfer_run(w.asUser, activity.source.id, async () => {
			const cohort = await w.t.run((ctx) => ctx.db.query("files_move_cohorts").order("desc").first());
			if (lowered || cohort?.workPhase !== "publish") return;
			expect(cohort.publishedAt).toBeNull();
			await set_grant({ kind: "file", nodeId: space._yay.nodeId }, "write");
			lowered = true;
		});
		expect(lowered).toBe(true);
		expect(await w.node(boxId), "the folder stays in its space").toMatchObject({ path: "/team/box" });
		expect(await w.t.run((ctx) => ctx.db.query("files_move_cohorts").order("desc").first())).toMatchObject({
			publishedAt: null,
			errorMessage: "Files or access changed. Review this Move again.",
		});
		// Nobody can review an API job, so it ends with its own reason.
		expect(await w.t.run((ctx) => ctx.db.get("activities", jobId))).toMatchObject({
			status: "failed",
			errorMessage: "Source changed",
		});
	});

	test.each(["finish", "stop_before", "stop_after", "first_archive"] as const)(
		"Save Archive keeps numeric and absent allowances through %s",
		async (end) => {
			const w = await transfer_workspace();
			const root = await w.folder("/archive");
			const short = await w.folder("/archive/short");
			const chain = `/archive/${[..."abc"].map((letter) => letter.repeat(255)).join("/")}`;
			const oldPath = `${chain}/${"d".repeat(247)}`;
			const long = await w.folder(oldPath);
			expect(oldPath.length).toBe(files_PATH_MAX_LENGTH);
			// This models the proved active path stored above the normal limit.
			await w.t.run((ctx) =>
				ctx.db.patch("files_nodes", long, {
					name: "d".repeat(248),
					sortName: files_sort_text_key("d".repeat(248)),
					path: `${oldPath}d`,
					treePath: `${oldPath}d/`,
				}),
			);
			expect(
				await w.asUser.mutation(api.files_nodes.archive_nodes, {
					membershipId: w.db.membershipId,
					nodeIds: [long, short],
				}),
			).toHaveProperty("_yay");
			await w.finish();
			expect((await w.node(long))?.archivedPathLength, "public Archive records the historical length").toBe(1025);
			expect((await w.node(short))?.archivedPathLength, "an ordinary Archive stores no allowance").toBeUndefined();
			if (end === "first_archive") {
				expect(
					await w.asUser.mutation(api.files_nodes.unarchive_nodes, {
						membershipId: w.db.membershipId,
						nodeIds: [long],
					}),
				).toHaveProperty("_yay");
				await w.finish();
				expect(await w.node(long), "public Restore keeps the active historical path").toMatchObject({
					_id: long,
					archiveOperationId: null,
					path: `${oldPath}d`,
				});
				expect(
					(await w.node(long))?.archivedPathLength,
					"public Restore clears the previous allowance",
				).toBeUndefined();
			}
			const ids = [root, long, short];
			const before = await Promise.all(ids.map(w.node));
			const beforeAllowances = before.map((node) => node!.archivedPathLength);
			const beforeOperations = before.map((node) => node!.archiveOperationId);
			expect(beforeAllowances, "the before view has the expected allowances").toEqual([
				undefined,
				end === "first_archive" ? undefined : 1025,
				undefined,
			]);
			expect(beforeOperations[0], "the parent starts active").toBeNull();
			const scope = { organizationId: w.db.organizationId, workspaceId: w.db.workspaceId, userId: w.db.userId };
			expect(
				await w.t.mutation(internal.files_pending_updates.upsert_file_pending_archive_in_db, {
					...scope,
					target: { kind: "saved", id: root },
				}),
			).toHaveProperty("_yay");
			const proposal = (await w.t.run((ctx) =>
				ctx.db
					.query("files_pending_updates")
					.withIndex("by_user_target", (q) =>
						q.eq("userId", scope.userId).eq("target.kind", "saved").eq("target.id", root),
					)
					.unique(),
			))!;
			const started = await w.asUser.mutation(api.files_pending_update_runs.start, {
				membershipId: w.db.membershipId,
				requestId: crypto.randomUUID(),
				kind: "accept",
				expectedItemCount: 1,
				items: [{ pendingUpdateId: proposal._id, reviewedRevision: proposal.revision, selectedContentStateId: null }],
			});
			if (started._nay) throw new Error(started._nay.message);
			const { runId, activityId } = started._yay;
			expect(
				await w.asUser.mutation(api.files_pending_update_runs.seal, { membershipId: w.db.membershipId, runId }),
			).toEqual({ _yay: null });
			let cohortId: Id<"files_move_cohorts"> | null = null;
			for (let pass = 0; !cohortId; pass++) {
				if (pass === 100) throw new Error("Save Archive did not start a cohort");
				const job = await w.t.run((ctx) =>
					ctx.db
						.query("files_pending_overlay_jobs")
						.withIndex("by_org_ws", (q) =>
							q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId),
						)
						.first(),
				);
				if (job) {
					await w.t.mutation(internal.files_pending_overlay.run_job, {
						kind: job.kind,
						key: job.key,
						nextAttemptAt: job.nextAttemptAt,
					});
					continue;
				}
				const run = (await w.t.run((ctx) => ctx.db.get("files_pending_update_runs", runId)))!;
				if (run.step === "planning")
					await w.t.action(internal.files_pending_update_runs.plan, { runId, fence: run.fence });
				else await w.t.mutation(internal.files_pending_update_runs.advance, { runId });
				cohortId =
					(
						await w.t.run((ctx) =>
							ctx.db
								.query("files_pending_update_run_units")
								.withIndex("by_run_order", (q) => q.eq("runId", runId))
								.first(),
						)
					)?.cohortId ?? null;
			}
			const stagedCohort = (await w.t.run((ctx) => ctx.db.get("files_move_cohorts", cohortId!)))!;
			const cohortOperation = files_archive_operation_id_new(stagedCohort.operationTime, stagedCohort._id);
			const afterOperations = beforeOperations.map((operation) => operation ?? cohortOperation);
			// The cohort collects live items only. Trash items keep their own stamp and get no cohort header.
			const liveIndexes = ids.flatMap((_, index) => (beforeOperations[index] === null ? [index] : []));
			const pick_live = <T>(values: T[]) => liveIndexes.map((index) => values[index]);
			let staged = false;
			let published = false;
			let stopped = false;
			const finished = await finish_cohort({ t: w.t, runId, cohortId }, async (cohort) => {
				const selected = await w.t.run((ctx) =>
					Promise.all(ids.map((id) => files_saved_placement_db_get_node(ctx.db, id))),
				);
				expect(
					selected.map((node) => node?._id),
					"each view keeps the same archived IDs",
				).toEqual(ids);
				expect(
					selected.map((node) => node?.archivedPathLength),
					"each selected view keeps numeric and absent allowances",
				).toEqual(cohort.publishedAt === null ? beforeAllowances : [undefined, 1025, undefined]);
				expect(
					selected.map((node) => node?.archiveOperationId),
					"each view selects new Archive operations and keeps the children's own operations",
				).toEqual(cohort.publishedAt === null ? beforeOperations : afterOperations);
				const places = await w.t.run(async (ctx) =>
					Promise.all(
						pick_live(ids).map(async (id) => {
							const record = await ctx.db
								.query("files_move_cohort_nodes")
								.withIndex("by_cohort_node", (q) => q.eq("cohortId", cohort._id).eq("nodeId", id))
								.unique();
							return record?.status === "staged" && record.beforePlaceId && record.afterPlaceId
								? [
										await ctx.db.get("files_saved_places", record.beforePlaceId),
										await ctx.db.get("files_saved_places", record.afterPlaceId),
									]
								: null;
						}),
					),
				);
				if (places.every((pair) => pair !== null)) {
					staged = true;
					for (const view of [0, 1]) {
						expect(
							places.map((pair) => pair![view]?.archivedPathLength),
							end === "first_archive" && view === 1
								? "the after header captures a new 1,025 allowance"
								: "both cohort headers keep numeric and absent allowances",
						).toEqual(pick_live(view === 0 ? beforeAllowances : [undefined, 1025, undefined]));
						expect(
							places.map((pair) => pair![view]?.archiveOperationId),
							"both cohort headers select the exact Archive operations",
						).toEqual(pick_live(view === 0 ? beforeOperations : afterOperations));
					}
				}
				published ||= cohort.publishedAt !== null;
				if (
					!stopped &&
					((end === "stop_before" && cohort.workPhase === "publish") ||
						(end === "stop_after" && cohort.publishedAt !== null))
				) {
					expect(
						await w.asUser.mutation(api.activities.request_stop, { membershipId: w.db.membershipId, activityId }),
					).toEqual({ _yay: null });
					stopped = true;
				}
			});
			expect(staged, "the checks reached both fully staged headers").toBe(true);
			expect(published).toBe(end !== "stop_before");
			expect(stopped).toBe(end === "stop_before" || end === "stop_after");
			expect(finished.errorCode).toBe(end === "stop_before" ? "stopped" : null);
			const physical = await Promise.all(ids.map(w.node));
			expect(physical.map((node) => node?._id)).toEqual(ids);
			expect(
				physical.map((node) => node?.archivedPathLength),
				"physical finish or abort preserves the selected allowances",
			).toEqual(end === "stop_before" ? beforeAllowances : [undefined, 1025, undefined]);
			expect(physical.map((node) => node?.path)).toEqual(before.map((node) => node?.path));
			expect(
				physical.map((node) => node?.archiveOperationId),
				"physical repair keeps the exact selected Archive operations",
			).toEqual(end === "stop_before" ? beforeOperations : afterOperations);
			expect(
				physical.every((node) => node?.moveCohortId === undefined),
				"cleanup releases every physical node",
			).toBe(true);
		},
		120_000,
	);

	test("moving a folder to root clears its old ancestors", async () => {
		const w = await transfer_workspace();
		const P = await w.folder("/P");
		const x = await w.folder("/P/x");
		const inner = await w.folder("/P/x/inner");
		expect(files_ancestor_ids((await w.node(x))!)).toEqual([P]);
		await w.move(x, "root", async () => {
			const moved = await w.node(x);
			return moved?.path === "/x" && moved.moveCohortId === undefined;
		});
		await w.finish();
		const moved = (await w.node(x))!;
		const child = (await w.node(inner))!;
		expect(moved.parentId).toBe("root");
		expect(moved.path).toBe("/x");
		expect(moved.moveCohortId).toBeUndefined();
		expect(files_ancestor_ids(moved), "a Move to root clears every old ancestor field").toEqual([]);
		expect(child.path).toBe("/x/inner");
		expect(files_ancestor_ids(child), "the child keeps only its current ancestor").toEqual([x]);
	});

	test("a moved folder keeps its modified time", async () => {
		const w = await transfer_workspace();
		await w.folder("/P");
		const x = await w.folder("/P/x");
		await w.t.run((ctx) => ctx.db.patch("files_nodes", x, { updatedAt: 1_000 }));
		await w.move(x, "root", async () => {
			const moved = await w.node(x);
			return moved?.path === "/x" && moved.moveCohortId === undefined;
		});
		await w.finish();
		expect((await w.node(x))?.updatedAt, "like mv, a Move keeps the item's modified time").toBe(1_000);
	});

	test("Restrict reaches the items an unpublished Move holds", async () => {
		const w = await transfer_workspace();
		const P = await w.folder("/P");
		const x = await w.folder("/P/x");
		const inner = await w.folder("/P/x/inner");
		const children = [inner];
		// Keep work beyond the initial transaction's budget, before publication.
		for (let index = 0; index < 64; index++) children.push(await w.folder(`/P/x/child-${index}`));
		const sub = await w.folder("/P/sub");
		const Q = await w.folder("/Q");
		const cohortId = await w.move(x, Q, async () => !!(await w.node(children[1]!))?.moveCohortId);
		expect(
			await w.t.run((ctx) => ctx.db.get("files_move_cohorts", cohortId)),
			"Restrict starts while the held Move is still unpublished",
		).toMatchObject({ publishedAt: null, visibleView: "before" });
		expect(
			await w.asUser.mutation(api.files_sharing.restrict_node, { membershipId: w.db.membershipId, nodeId: P }),
		).toEqual({
			_yay: null,
		});
		const op = (await w.t.run((ctx) => ctx.db.query("files_subtree_ops").collect())).find((op) => op.kind === "scope")!;
		const walk = (await w.t.run((ctx) => ctx.db.query("files_subtree_op_walks").collect())).find(
			(walk) => walk.opId === op._id,
		)!;
		const pendingSteps = async () =>
			(await w.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter(
				(job) => job.name.endsWith("files_subtree_ops:advance") && job.state.kind === "pending",
			).length;
		const before = await pendingSteps();
		await w.t.mutation(internal.files_subtree_ops.advance, { opId: op._id, step: walk.step });
		expect(await pendingSteps(), "a paused Restrict waits for the Move wake").toBe(before);
		await w.finish();
		for (const id of [x, ...children, sub]) {
			const node = await w.node(id);
			expect(node?.path.startsWith("/P/"), `${node?.path} stays in the restricted folder`).toBe(true);
			expect(node?.restrictedScopeNodeId, `${node?.path} gets the folder's scope`).toBe(P);
		}
	});

	test("folder protection reaches a destination folder that a Move holds", async () => {
		const w = await transfer_workspace();
		const P = await w.folder("/P");
		const sub = await w.folder("/P/sub");
		const deep = await w.folder("/P/sub/deep");
		const src = await w.folder("/src");
		await w.move(src, sub, async () => !!(await w.node(sub))?.moveCohortId);
		const started = await w.asUser.mutation(api.files_write_policy_runs.start, {
			membershipId: w.db.membershipId,
			nodeId: P,
			targetReadOnly: true,
		});
		if (started._nay) throw new Error(started._nay.message);
		const runId = (await w.t.run((ctx) => ctx.db.query("files_write_policy_runs").first()))!._id;
		await w.t.mutation(internal.files_write_policy_runs.advance, { runId });
		// This test ran that step by hand. Drop its scheduled copy, so only the Move wake resumes the run.
		await w.t.run(async (ctx) => {
			for (const job of await ctx.db.system.query("_scheduled_functions").collect())
				if (job.name.endsWith("files_write_policy_runs:advance") && job.state.kind === "pending")
					await ctx.scheduler.cancel(job._id);
		});
		const activity = () => w.t.run((ctx) => ctx.db.get("activities", started._yay.activityId));
		// The Move outlasts the first deadline. The sweep moves it, then the Move ends after the next one.
		vi.setSystemTime(Date.now() + 31 * 60_000);
		await w.t.mutation(internal.activities.recover_expired, {});
		expect((await activity())?.status, "the waiting protection is still active").toBe("queued");
		vi.setSystemTime(Date.now() + 31 * 60_000);
		await w.finish();
		expect((await activity())?.status).toBe("succeeded");
		expect((await w.node(sub))?.readOnly, "the held destination gets the protection").toBe(true);
		expect((await w.node(deep))?.readOnly).toBe(true);
	});

	test("folder protection resumes at the Activity sweep when the Move wake was lost", async () => {
		const w = await transfer_workspace();
		const P = await w.folder("/P");
		const sub = await w.folder("/P/sub");
		const src = await w.folder("/src");
		const cohortId = await w.move(src, sub, async () => !!(await w.node(sub))?.moveCohortId);
		const started = await w.asUser.mutation(api.files_write_policy_runs.start, {
			membershipId: w.db.membershipId,
			nodeId: P,
			targetReadOnly: true,
		});
		if (started._nay) throw new Error(started._nay.message);
		const runId = (await w.t.run((ctx) => ctx.db.query("files_write_policy_runs").first()))!._id;
		await w.t.mutation(internal.files_write_policy_runs.advance, { runId });
		const cancel = (name: string) =>
			w.t.run(async (ctx) => {
				let count = 0;
				for (const job of await ctx.db.system.query("_scheduled_functions").collect())
					if (job.name.endsWith(name) && job.state.kind === "pending") {
						await ctx.scheduler.cancel(job._id);
						count++;
					}
				return count;
			});
		// This test ran that step by hand. Drop its scheduled copy.
		await cancel("files_write_policy_runs:advance");
		const cohort = async () => (await w.t.run((ctx) => ctx.db.get("files_move_cohorts", cohortId)))!;
		for (let pass = 0; (await cohort()).phase !== "complete"; pass++) {
			if (pass === 100) throw new Error("The Move did not finish");
			await w.t.mutation(internal.files_move_cohorts.advance, {
				cohortId,
				step: (await cohort()).step,
				runGeneration: (await cohort()).runJob?.generation ?? null,
				join: false,
			});
		}
		// Drop the Move's wake, like a wake mutation that threw.
		expect(await cancel("files_move_cohorts:wake_waiters")).toBe(1);
		vi.setSystemTime(Date.now() + 31 * 60_000);
		await w.t.mutation(internal.activities.recover_expired, { _test_disableReschedule: true });
		for (let pass = 0; pass < 20; pass++) {
			vi.advanceTimersByTime(1_000);
			await w.t.finishInProgressScheduledFunctions();
		}
		expect(
			(await w.t.run((ctx) => ctx.db.get("activities", started._yay.activityId)))?.status,
			"the sweep resumes a run whose Move already ended",
		).toBe("succeeded");
		expect((await w.node(sub))?.readOnly).toBe(true);
		expect(await w.t.run((ctx) => ctx.db.query("files_move_waiters").collect())).toEqual([]);
	});

	test("Archive leaves no active item under an archived folder", async () => {
		const w = await transfer_workspace();
		const P = await w.folder("/P");
		const x = await w.folder("/P/x");
		const inner = await w.folder("/P/x/inner");
		const Q = await w.folder("/Q");
		await w.move(x, Q, async () => !!(await w.node(inner))?.moveCohortId);
		expect(
			await w.asUser.mutation(api.files_nodes.archive_nodes, { membershipId: w.db.membershipId, nodeIds: [P] }),
		).toHaveProperty("_yay");
		await w.finish();
		expect((await w.node(P))?.archiveOperationId).not.toBeNull();
		for (const id of [x, inner]) {
			const node = await w.node(id);
			expect(
				node?.archiveOperationId !== null || !node.path.startsWith("/P/"),
				`${node?.path} is archived or moved out of the archived folder`,
			).toBe(true);
		}
	});
});

describe("Move cohort Activity deadline", () => {
	test("published repair keeps the Move Activity alive, but not past a fixed deadline", async () => {
		const w = await transfer_workspace();
		const a = await w.folder("/a");
		await w.folder("/a/c1");
		await w.folder("/a/c2");
		const target = await w.folder("/target");
		const cohort = async () => (await w.t.run((ctx) => ctx.db.query("files_move_cohorts").first()))!;
		const cohortId = await w.move(a, target, async () => (await cohort()).publishedAt != null);
		const runId = (await cohort()).origin.runId;
		const activity = () => w.t.run((ctx) => activities_db_require_by_source_id(ctx, runId));
		const before = (await activity()).deadlineAt;
		vi.setSystemTime(Date.now() + 20 * 60 * 1000);
		await w.t.mutation(internal.files_move_cohorts.advance, {
			cohortId,
			step: (await cohort()).step,
			runGeneration: (await cohort()).runJob?.generation ?? null,
			join: false,
		});
		const refreshed = (await activity()).deadlineAt;
		expect(refreshed, "a repair step refreshes the Activity deadline").toBeGreaterThan(before);
		// An agent's Move keeps the deadline it asked for.
		await w.t.run((ctx) =>
			ctx.db.patch("files_transfer_runs", runId as Id<"files_transfer_runs">, { fixedDeadline: true }),
		);
		vi.setSystemTime(Date.now() + 60_000);
		await w.t.mutation(internal.files_move_cohorts.advance, {
			cohortId,
			step: (await cohort()).step,
			runGeneration: (await cohort()).runJob?.generation ?? null,
			join: false,
		});
		expect((await activity()).deadlineAt, "a repair step keeps a fixed deadline").toBe(refreshed);
	});
});

describe("Move cohort repair retries", () => {
	test("a repeated repair failure waits longer each time and keeps the workspace held", async () => {
		const w = await transfer_workspace();
		const a = await w.folder("/a");
		await w.folder("/a/c1");
		const target = await w.folder("/target");
		const cohort = async () => (await w.t.run((ctx) => ctx.db.query("files_move_cohorts").first()))!;
		const cohortId = await w.move(a, target, async () => (await cohort()).publishedAt != null);
		const nextRunDelays = async () => {
			const { step } = await cohort();
			return (await w.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()))
				.filter(
					(job) =>
						job.name.endsWith("files_move_run:run") &&
						job.state.kind === "pending" &&
						(job.args[0] as { step: number }).step === step,
				)
				.map((job) => job.scheduledTime - Date.now());
		};
		const cause = { name: "should_never_happen", message: "[should_never_happen] Move content cleanup failed" };
		const error = { name: "move_step_failed", message: "This Move step failed. Review it again.", cause };
		const delays: number[] = [];
		for (let failure = 0; failure < 4; failure++) {
			await w.t.mutation(internal.files_move_cohorts.resume, {
				cohortId,
				step: (await cohort()).step,
				runGeneration: (await cohort()).runJob?.generation ?? null,
				error,
			});
			delays.push(...(await nextRunDelays()));
		}
		expect(delays, "each repeated failure doubles the wait").toEqual([30_000, 60_000, 120_000, 240_000]);
		const slot = await w.t.run((ctx) =>
			ctx.db
				.query("files_move_workspace_slots")
				.withIndex("by_workspace", (q) =>
					q.eq("organizationId", w.db.organizationId).eq("workspaceId", w.db.workspaceId),
				)
				.unique(),
		);
		expect(slot?.cohortId, "published repair keeps the workspace").toBe(cohortId);
		expect(await cohort(), "the group keeps the real error").toMatchObject({
			repairFailureCount: 4,
			repairLastError: cause,
		});
		const { step } = await cohort();
		expect(
			await w.t.mutation(internal.files_move_cohorts.resume, {
				cohortId,
				step: (await cohort()).step,
				runGeneration: (await cohort()).runJob?.generation ?? null,
				error: null,
			}),
			"a good step resets the wait, and the worker goes on",
		).toEqual({
			kind: "next",
			step: step + 1,
		});
		const reset = await cohort();
		expect([reset.repairFailureCount, reset.repairNextRetryAt, reset.repairLastError]).toEqual([
			undefined,
			undefined,
			undefined,
		]);
	});

	test("a waiting repair is not tried early and its Activity does not time out", async () => {
		const w = await transfer_workspace();
		const a = await w.folder("/a");
		await w.folder("/a/c1");
		const target = await w.folder("/target");
		const cohort = async () => (await w.t.run((ctx) => ctx.db.query("files_move_cohorts").first()))!;
		const cohortId = await w.move(a, target, async () => (await cohort()).publishedAt != null);
		const runId = (await cohort()).origin.runId as Id<"files_transfer_runs">;
		const activity = () => w.t.run((ctx) => activities_db_require_by_source_id(ctx, runId));
		// Seven tries already failed. The next failure waits the longest.
		await w.t.run((ctx) => ctx.db.patch("files_move_cohorts", cohortId, { repairFailureCount: 7 }));
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = { name: "move_step_failed", message: "This Move step failed. Review it again." };
		await w.t.mutation(internal.files_move_cohorts.resume, {
			cohortId,
			step: (await cohort()).step,
			runGeneration: (await cohort()).runJob?.generation ?? null,
			error,
		});
		expect(errorLog.mock.calls.filter(([text]) => text === "Move repair stuck")).toHaveLength(1);
		errorLog.mockRestore();
		const retryAt = Date.now() + 60 * 60_000;
		const waiting = await cohort();
		expect(waiting.repairNextRetryAt, "the wait stops growing at one hour").toBe(retryAt);
		const status = (await activity()).status;
		// Past the 30 minute run deadline, but before the next try.
		vi.setSystemTime(Date.now() + 45 * 60_000);
		await w.t.mutation(internal.files_transfer.advance, { runId });
		await w.t.mutation(internal.files_move_cohorts.recover, {});
		await w.t.mutation(internal.files_move_cohorts.advance, {
			cohortId,
			step: waiting.step,
			runGeneration: waiting.runJob?.generation ?? null,
			join: false,
		});
		expect(await cohort(), "a wake does not try a waiting repair early").toMatchObject({
			step: waiting.step,
			repairFailureCount: 8,
		});
		await w.t.mutation(internal.activities.recover_expired, { _test_disableReschedule: true });
		expect((await activity()).status, "a waiting repair does not time out").toBe(status);
		vi.setSystemTime(retryAt);
		await w.t.mutation(internal.files_move_cohorts.advance, {
			cohortId,
			step: waiting.step,
			runGeneration: waiting.runJob?.generation ?? null,
			join: false,
		});
		expect((await cohort()).step, "the delayed try runs on time").toBe(waiting.step + 1);
	});

	// Publish a Move, then fail its repair three times in a row. `stop` stops the Move before the third failure.
	async function stuck_move(stop?: "user" | "timeout") {
		const w = await transfer_workspace();
		const a = await w.folder("/a");
		await w.folder("/a/c1");
		const target = await w.folder("/target");
		const cohort = async () => (await w.t.run((ctx) => ctx.db.query("files_move_cohorts").first()))!;
		const cohortId = await w.move(a, target, async () => (await cohort()).publishedAt != null);
		const runId = (await cohort()).origin.runId;
		const activity = () => w.t.run((ctx) => activities_db_require_by_source_id(ctx, runId));
		const fail = async () =>
			await w.t.mutation(internal.files_move_cohorts.resume, {
				cohortId,
				step: (await cohort()).step,
				runGeneration: (await cohort()).runJob?.generation ?? null,
				error: { name: "move_step_failed", message: "This Move step failed. Review it again." },
			});
		await fail();
		await fail();
		expect((await activity()).errorCode, "two failures do not ask for help yet").toBeUndefined();
		if (stop === "user")
			expect(
				await w.asUser.mutation(api.files_transfer.stop, {
					membershipId: w.db.membershipId,
					runId: runId as Id<"files_transfer_runs">,
				}),
			).toEqual({ _yay: null });
		if (stop === "timeout")
			await w.t.run((ctx) =>
				files_transfer_db_request_stop(ctx, {
					runId: runId as Id<"files_transfer_runs">,
					reason: "timeout",
					now: Date.now(),
				}),
			);
		await fail();
		return { w, cohortId, cohort, activity };
	}

	test("a repair that keeps failing asks the starter for help, and a good step clears it", async () => {
		const { w, cohortId, cohort, activity } = await stuck_move();
		const stuck = await activity();
		expect(stuck, "the third failure asks for help").toMatchObject({
			status: "running",
			errorCode: "move_repair_stuck",
			errorMessage: expect.stringContaining("Your files are already in their new place."),
		});
		expect(activities_get_controls(stuck, w.db.userId).canStop, "Stop is hidden after the files moved").toBe(false);
		await w.t.mutation(internal.files_move_cohorts.resume, {
			cohortId,
			step: (await cohort()).step,
			runGeneration: (await cohort()).runJob?.generation ?? null,
			error: null,
		});
		const fixed = await activity();
		expect([fixed.status, fixed.errorCode, fixed.errorMessage], "a good step clears the notice").toEqual([
			"running",
			undefined,
			null,
		]);
	});

	test.each([
		["user", "canceled"],
		["timeout", "timed_out"],
	] as const)("a %s Stop keeps its result when the repair then gets stuck", async (stop, status) => {
		const { w, cohortId, cohort, activity } = await stuck_move(stop);
		expect((await activity()).errorCode, "the stuck notice does not replace the Stop code").toBe(status);
		await w.t.mutation(internal.files_move_cohorts.resume, {
			cohortId,
			step: (await cohort()).step,
			runGeneration: (await cohort()).runJob?.generation ?? null,
			error: null,
		});
		// The worker goes on after a good step. Hand off like it does.
		await w.t.mutation(internal.files_move_cohorts.handoff, {
			cohortId,
			step: (await cohort()).step,
			runGeneration: (await cohort()).runJob?.generation ?? null,
		});
		await w.finish();
		expect((await activity()).status).toBe(status);
	});

	test("an abort that keeps failing does not say the files moved", async () => {
		const w = await transfer_workspace();
		const a = await w.folder("/a");
		for (let index = 0; index < 65; index++) await w.folder(`/a/child-${index}`);
		const target = await w.folder("/target");
		const cohort = async () => (await w.t.run((ctx) => ctx.db.query("files_move_cohorts").first()))!;
		const cohortId = await w.move(a, target, async () => true);
		expect(await cohort(), "the real initial budget leaves an unpublished group").toMatchObject({
			publishedAt: null,
			visibleView: "before",
		});
		const runId = (await cohort()).origin.runId;
		const error = { name: "move_step_failed", message: "This Move step failed. Review it again." };
		// The first failure aborts the unpublished group. The next ones are repair failures.
		for (let failure = 0; failure < 4; failure++)
			await w.t.mutation(internal.files_move_cohorts.resume, {
				cohortId,
				step: (await cohort()).step,
				runGeneration: (await cohort()).runJob?.generation ?? null,
				error,
			});
		expect(await cohort()).toMatchObject({ publishedAt: null, phase: "aborting", repairFailureCount: 3 });
		expect((await w.t.run((ctx) => activities_db_require_by_source_id(ctx, runId))).errorCode).not.toBe(
			"move_repair_stuck",
		);
	});

	test("a stuck repair that ends in the release step clears the notice", async () => {
		const w = await transfer_workspace();
		const a = await w.folder("/a");
		await w.folder("/a/c1");
		const target = await w.folder("/target");
		const cohort = async () => (await w.t.run((ctx) => ctx.db.query("files_move_cohorts").first()))!;
		const cohortId = await w.move(a, target, async () => (await cohort()).workPhase === "release");
		const runId = (await cohort()).origin.runId;
		const activity = () => w.t.run((ctx) => activities_db_require_by_source_id(ctx, runId));
		// Each release pass starts stuck, so the last one is like a retry that works right after a failure.
		for (let pass = 0; (await cohort()).phase !== "complete"; pass++) {
			if (pass === 20) throw new Error("The release did not end");
			await w.t.run(async (ctx) =>
				ctx.db.patch("activities", (await activities_db_require_by_source_id(ctx, runId))._id, {
					errorCode: "move_repair_stuck",
					errorMessage: "stuck",
				}),
			);
			await w.t.mutation(internal.files_move_cohorts.advance, {
				cohortId,
				step: (await cohort()).step,
				runGeneration: (await cohort()).runJob?.generation ?? null,
				join: false,
			});
		}
		const done = await activity();
		expect([done.status, done.errorCode, done.errorMessage], "the end of repair clears the notice").toEqual([
			"running",
			undefined,
			null,
		]);
	});

	test("Try again now is refused for another user and tries at once for the starter", async () => {
		const { w, cohortId, cohort, activity } = await stuck_move();
		const activityId = (await activity())._id;
		const pendingRunDelays = async () => {
			const { step } = await cohort();
			return (await w.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()))
				.filter(
					(job) =>
						job.name.endsWith("files_move_run:run") &&
						job.state.kind === "pending" &&
						(job.args[0] as { step: number }).step === step,
				)
				.map((job) => job.scheduledTime - Date.now())
				.sort((a, b) => a - b);
		};
		const other = await w.t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: "repair-other-member" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: w.db.organizationId,
				workspaceId: w.db.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			return { userId, membershipId };
		});
		const asOther = w.t.withIdentity({ issuer: "https://clerk.test", external_id: other.userId });
		expect(
			await asOther.mutation(api.activities.retry_move_repair, { membershipId: other.membershipId, activityId }),
			"another user cannot try again",
		).toEqual({ _nay: { message: "Activity not found" } });
		expect(await pendingRunDelays(), "a refused try changes nothing").toEqual([120_000]);
		const retry = () =>
			w.asUser.mutation(api.activities.retry_move_repair, { membershipId: w.db.membershipId, activityId });
		expect(await retry()).toEqual({ _yay: null });
		expect(await retry()).toEqual({ _yay: null });
		expect(await pendingRunDelays(), "the starter's try runs at once, and a second click adds nothing").toEqual([
			0, 120_000,
		]);
		await w.t.action(internal.files_move_run.run, {
			cohortId,
			step: (await cohort()).step,
			runGeneration: (await cohort()).runJob?.generation ?? null,
			mode: "step",
		});
		expect((await activity()).errorCode, "a try that works clears the notice").toBeUndefined();
	});

	test.each([{ visibility: "shared" as const }, { feedVisible: false }])(
		"Try again now is refused like Stop for %o",
		async (patch) => {
			const { w, cohort, activity } = await stuck_move();
			const activityId = (await activity())._id;
			await w.t.run((ctx) => ctx.db.patch("activities", activityId, patch));
			const before = await cohort();
			expect(
				await w.asUser.mutation(api.activities.retry_move_repair, { membershipId: w.db.membershipId, activityId }),
			).toEqual({ _nay: { message: "Activity not found" } });
			expect((await cohort()).repairNextRetryAt, "a refused try keeps the wait").toBe(before.repairNextRetryAt);
		},
	);

	test("ops find a stuck group and retry_now finishes it once the fault is gone", async () => {
		const { w, cohortId, cohort, activity } = await stuck_move();
		expect(
			(await w.t.query(internal.files_move_cohorts.list_stuck, {})).map((stuck) => stuck._id),
			"ops see the stuck group",
		).toEqual([cohortId]);
		await w.t.mutation(internal.files_move_cohorts.retry_now, { cohortId });
		for (let pass = 0; (await cohort()).phase !== "complete" && pass < 100; pass++)
			await w.t.action(internal.files_move_run.run, {
				cohortId,
				step: (await cohort()).step,
				runGeneration: (await cohort()).runJob?.generation ?? null,
				mode: "step",
			});
		expect((await cohort()).phase, "retry_now finishes the stuck group").toBe("complete");
		await w.finish();
		expect((await activity()).status).toBe("succeeded");
		expect(await w.t.query(internal.files_move_cohorts.list_stuck, {})).toEqual([]);
	});
});

describe("Review waiting for another Move", () => {
	test.each(["planning", "starting"] as const)("does not time out while %s", async (step) => {
		const w = await transfer_workspace();
		const src = await w.folder("/src");
		await w.folder("/src/c1");
		const target = await w.folder("/target");
		const y = await w.folder("/y");
		const scope = { organizationId: w.db.organizationId, workspaceId: w.db.workspaceId, userId: w.db.userId };
		const moved = await w.t.mutation(internal.files_pending_updates.upsert_file_pending_move_in_db, {
			...scope,
			target: { kind: "saved", id: y },
			destParent: { kind: "root" },
			destName: "y2",
		});
		if (moved._nay) throw new Error(moved._nay.message);
		const proposal = (await w.t.run((ctx) =>
			ctx.db
				.query("files_pending_updates")
				.withIndex("by_user_target", (q) => q.eq("userId", w.db.userId).eq("target.kind", "saved").eq("target.id", y))
				.unique(),
		))!;
		const drainOverlay = async () => {
			for (let pass = 0; pass < 100; pass++) {
				const job = await w.t.run((ctx) =>
					ctx.db
						.query("files_pending_overlay_jobs")
						.withIndex("by_org_ws", (q) =>
							q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId),
						)
						.first(),
				);
				if (!job) return;
				await w.t.mutation(internal.files_pending_overlay.run_job, {
					kind: job.kind,
					key: job.key,
					nextAttemptAt: job.nextAttemptAt,
				});
			}
			throw new Error("Overlay jobs did not finish");
		};
		await drainOverlay();
		// Another Move holds the workspace while the review plans, or after it planned.
		if (step === "planning") await w.move(src, target, async () => true);
		const started = await w.asUser.mutation(api.files_pending_update_runs.start, {
			membershipId: w.db.membershipId,
			requestId: crypto.randomUUID(),
			kind: "accept",
			expectedItemCount: 1,
			items: [{ pendingUpdateId: proposal._id, reviewedRevision: proposal.revision, selectedContentStateId: null }],
		});
		if (started._nay) throw new Error(started._nay.message);
		const { runId, activityId } = started._yay;
		expect(
			await w.asUser.mutation(api.files_pending_update_runs.seal, { membershipId: w.db.membershipId, runId }),
		).toEqual({
			_yay: null,
		});
		const run = async () => (await w.t.run((ctx) => ctx.db.get("files_pending_update_runs", runId)))!;
		const plan = async () => w.t.action(internal.files_pending_update_runs.plan, { runId, fence: (await run()).fence });
		if (step === "starting") {
			for (let pass = 0; (await run()).step === "planning"; pass++) {
				if (pass === 100) throw new Error("The review did not finish planning");
				await plan();
			}
			await w.move(src, target, async () => true);
		}
		const advance = () => w.t.mutation(internal.files_pending_update_runs.advance, { runId });
		const resumeName = step === "planning" ? "files_pending_update_runs:plan" : "files_pending_update_runs:advance";
		const pendingResumes = async () =>
			(await w.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter(
				(job) => job.name.endsWith(resumeName) && job.state.kind === "pending",
			).length;
		// The first start step only takes the Review's ticket and schedules the next step.
		if (step === "starting") await advance();
		const before = await pendingResumes();
		if (step === "planning") await plan();
		else await advance();
		expect(await pendingResumes(), "a parked review schedules no poll").toBe(before);
		// This test ran those steps by hand. Drop their scheduled copies, so only the Move wake resumes the review.
		await w.t.run(async (ctx) => {
			for (const job of await ctx.db.system.query("_scheduled_functions").collect())
				if (job.name.endsWith(resumeName) && job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
		});
		const waiters = () => w.t.run((ctx) => ctx.db.query("files_move_waiters").collect());
		expect((await waiters()).map((waiter) => waiter.worker)).toEqual([
			{ kind: "review", id: runId, fence: (await run()).fence },
		]);
		const fence = (await run()).fence;
		// Both recover crons run every 5 minutes. They keep a parked review alive without a new plan attempt.
		for (let minute = 5; minute <= 35; minute += 5) {
			vi.setSystemTime(Date.now() + 5 * 60_000);
			await w.t.mutation(internal.files_pending_update_runs.recover, {});
			await w.t.mutation(internal.activities.recover_expired, {});
		}
		const activity = () => w.t.run((ctx) => ctx.db.get("activities", activityId));
		expect((await activity())?.status, "the waiting review is still active").toBe("running");
		expect((await run()).fence).toBe(fence);
		// The Move ends after the review's deadline passed, before the next sweep. The wake moves the deadline.
		vi.setSystemTime(Date.now() + 31 * 60_000);
		// The Move's release wakes the review once, and the review finishes. Step the clock so far timers stay far.
		for (let pass = 0; (await activity())?.status === "running"; pass++) {
			if (pass === 100) throw new Error("The review did not finish");
			vi.advanceTimersByTime(1_000);
			await w.t.finishInProgressScheduledFunctions();
		}
		expect((await activity())?.status).toBe("succeeded");
		expect((await w.node(y))?.name).toBe("y2");
		expect(await waiters()).toEqual([]);
	});
});

describe("Move cohort share rows", () => {
	test("a share added while the Move finishes keeps its normal row", async () => {
		const w = await transfer_workspace();
		const P = await w.folder("/P");
		const shared = await w.folder("/P/shared");
		const dest = await w.folder("/dest");
		expect(
			await w.asUser.mutation(api.files_sharing.restrict_node, { membershipId: w.db.membershipId, nodeId: shared }),
		).toEqual({ _yay: null });
		await w.finish();
		const memberId = await w.t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: null });
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: w.db.organizationId,
				workspaceId: w.db.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			return userId;
		});
		const cohort = async () => (await w.t.run((ctx) => ctx.db.query("files_move_cohorts").first()))!;
		const cohortId = await w.move(
			P,
			dest,
			async () => (await cohort()).workPhase === "finish_nodes" && !!(await w.node(shared))?.moveCohortId,
		);
		// The grant lands after the side docs were finished, while the node is still held.
		expect(
			await w.asUser.mutation(api.files_sharing.set_node_share_grant, {
				membershipId: w.db.membershipId,
				nodeId: shared,
				principal: { kind: "user", userId: memberId },
				level: "read",
			}),
		).toEqual({ _yay: null });
		for (let pass = 0; (await cohort()).phase !== "complete"; pass++) {
			if (pass === 100) throw new Error("The Move did not finish");
			await w.t.mutation(internal.files_move_cohorts.advance, {
				cohortId,
				step: (await cohort()).step,
				runGeneration: (await cohort()).runJob?.generation ?? null,
				join: false,
			});
		}
		const rows = await w.t.run((ctx) =>
			ctx.db
				.query("files_share_rows")
				.withIndex("by_node", (q) => q.eq("nodeId", shared))
				.collect(),
		);
		expect(
			rows.map((row) => [row.moveView ?? null, row.name]),
			"the shared folder keeps one normal row",
		).toEqual([[null, "shared"]]);
	});
});

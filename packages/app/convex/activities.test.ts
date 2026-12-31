import type { FunctionReturnType } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { access_control_db_ensure_role_assignment } from "./access_control.ts";
import { activities_db_add_target, activities_get_result_status } from "./activities_db.ts";
import { test_convex, test_finish_pending_update_run, test_mocks_fill_db_with } from "./setup.test.ts";
import { files_ROOT_ID } from "../shared/files.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function create_transfer_activity() {
	const t = test_convex();
	const owner = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
	const member = await t.run(async (ctx) => {
		const userId = await ctx.db.insert("users", { clerkUserId: "clipboard-member" });
		const membershipId = await ctx.db.insert("organizations_workspaces_users", {
			organizationId: owner.organizationId,
			workspaceId: owner.workspaceId,
			userId,
			active: true,
			pendingOrganizationRemoval: false,
			updatedAt: Date.now(),
			displayName: "",
			sortDisplayName: "",
		});
		await access_control_db_ensure_role_assignment(ctx, {
			organizationId: owner.organizationId,
			workspaceId: owner.workspaceId,
			userId,
			role: "member",
			now: Date.now(),
		});
		return { userId, membershipId };
	});
	const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: owner.userId });
	const asMember = t.withIdentity({ issuer: "https://clerk.test", external_id: member.userId });
	const source = await asOwner.mutation(api.files_nodes.create_folder_node, {
		membershipId: owner.membershipId,
		parentId: files_ROOT_ID,
		path: "source",
	});
	if (source._nay) throw new Error(source._nay.message);
	const started = await asMember.mutation(api.files_transfer.accept_input, {
		membershipId: member.membershipId,
		requestId: "copy-activity",
		sourceIds: [source._yay.nodeId],
		kind: "copy",
		expectedSourceCount: 1,
		targetParentId: files_ROOT_ID,
	});
	if (started._nay) throw new Error(started._nay.message);
	expect(
		await asMember.mutation(api.files_transfer.seal, {
			membershipId: member.membershipId,
			runId: started._yay.runId,
		}),
	).toEqual({ _yay: null });
	for (let step = 0; step < 12; step++) {
		await t.mutation(internal.files_transfer.advance, { runId: started._yay.runId });
		const run = await t.run((ctx) => ctx.db.get("files_transfer_runs", started._yay.runId));
		if (run?.step === "discover") break;
	}
	expect(await t.run((ctx) => ctx.db.query("files_transfer_items").collect())).toHaveLength(1);
	const activity = await t.run((ctx) =>
		ctx.db
			.query("activities")
			.withIndex("by_source_id", (q) => q.eq("source.id", started._yay.runId))
			.unique(),
	);
	if (!activity) throw new Error("Missing activity");
	return { t, owner, member, asOwner, asMember, runId: started._yay.runId, activity };
}

describe("activities_get_result_status", () => {
	test.each([
		{ completed: 0, failed: 0, blocked: 0, canceled: 0, status: "succeeded" },
		{ completed: 1, failed: 0, blocked: 0, canceled: 0, status: "succeeded" },
		{ completed: 1, failed: 1, blocked: 0, canceled: 0, status: "partial" },
		{ completed: 1, failed: 0, blocked: 1, canceled: 0, status: "partial" },
		{ completed: 1, failed: 0, blocked: 0, canceled: 1, status: "partial" },
		{ completed: 0, failed: 1, blocked: 0, canceled: 1, status: "failed" },
		{ completed: 0, failed: 0, blocked: 1, canceled: 1, status: "failed" },
		{ completed: 0, failed: 0, blocked: 0, canceled: 1, status: "canceled" },
	])("reports $status for $completed completed, $failed failed, $blocked blocked, $canceled canceled", (progress) => {
		expect(activities_get_result_status(progress)).toBe(progress.status);
	});
});

describe("activities_db_add_target", () => {
	test("lists a target once and stops growing at twenty", async () => {
		const { t, owner, asOwner, runId, activity } = await create_transfer_activity();
		const nodeIds: Id<"files_nodes">[] = [];
		for (let index = 0; index < 21; index += 1) {
			const created = await asOwner.mutation(api.files_nodes.create_folder_node, {
				membershipId: owner.membershipId,
				parentId: files_ROOT_ID,
				path: `target-${index.toString().padStart(2, "0")}`,
			});
			if (created._nay) throw new Error(created._nay.message);
			nodeIds.push(created._yay.nodeId);
		}
		const add = async (index: number, now: number) =>
			await t.run((ctx) =>
				activities_db_add_target(ctx, {
					sourceId: runId,
					target: { kind: "file_node", id: nodeIds[index]!, path: `/target-${index}`, message: "" },
					now,
				}),
			);

		// A touch and the write that follows it name the same file, so the second call must not list
		// it twice, and it must still advance the job.
		await add(0, 1_000);
		await add(0, 2_000);
		expect(await t.run((ctx) => ctx.db.get("activities", activity._id))).toMatchObject({
			targets: [{ id: nodeIds[0], path: "/target-0" }],
			updatedAt: 2_000,
		});

		for (let index = 1; index < 21; index += 1) await add(index, 3_000 + index);
		const capped = await t.run((ctx) => ctx.db.get("activities", activity._id));
		expect(capped?.targets).toHaveLength(20);
		expect(capped?.targets.at(-1)?.id).toBe(nodeIds[19]);
		expect(capped?.targets.some((target) => target.id === nodeIds[20])).toBe(false);
		// The dropped target still advances the job it belongs to.
		expect(capped?.updatedAt).toBe(3_020);
	});
});

describe("list_page", () => {
	test("transfer progress and controls are private to its requester", async () => {
		const { asOwner, asMember, owner, member, activity } = await create_transfer_activity();
		expect(
			(
				await asOwner.query(api.activities_feed.list_page, {
					membershipId: owner.membershipId,
					section: "active",
					paginationOpts: { cursor: null, numItems: 50 },
				})
			).page,
		).toEqual([]);
		const listed = await asMember.query(api.activities_feed.list_page, {
			membershipId: member.membershipId,
			section: "active",
			paginationOpts: { cursor: null, numItems: 50 },
		});
		expect(listed.page).toEqual([{ ...activity, controls: { canStop: true, canRetry: false, canDismiss: false } }]);
		const denied = await asOwner.mutation(api.activities.archive_activity, {
			membershipId: owner.membershipId,
			activityId: activity._id,
		});
		expect(denied._nay?.message).toBe("Activity not found");
	});

	test("a protection job is private to its requester and names no item", async () => {
		const { t, asOwner, asMember, owner, member } = await create_transfer_activity();
		const folder = await asOwner.mutation(api.files_nodes.create_folder_node, {
			membershipId: owner.membershipId,
			parentId: files_ROOT_ID,
			path: "protected",
		});
		if (folder._nay) throw new Error(folder._nay.message);
		const started = await asOwner.mutation(api.files_write_policy_runs.start, {
			membershipId: owner.membershipId,
			nodeId: folder._yay.nodeId,
			targetReadOnly: true,
		});
		if (started._nay) throw new Error(started._nay.message);
		const activity = await t.run((ctx) => ctx.db.get("activities", started._yay.activityId));

		const listed = await asOwner.query(api.activities_feed.list_page, {
			membershipId: owner.membershipId,
			section: "active",
			paginationOpts: { cursor: null, numItems: 50 },
		});
		expect(listed.page).toEqual([{ ...activity, controls: { canStop: true, canRetry: false, canDismiss: false } }]);
		expect(activity).toMatchObject({ targets: [], feedVisible: true });
		const memberPage = await asMember.query(api.activities_feed.list_page, {
			membershipId: member.membershipId,
			section: "active",
			paginationOpts: { cursor: null, numItems: 50 },
		});
		expect(memberPage.page.some((item) => item._id === started._yay.activityId)).toBe(false);
	});

	test("an active Paste stays reachable beyond fifty newer finished jobs", async () => {
		const { t, asMember, member, activity, runId } = await create_transfer_activity();
		await t.run(async (ctx) => {
			const run = await ctx.db.get("files_transfer_runs", runId);
			if (!run) throw new Error("Missing run");
			const { _id: _runId, _creationTime: _runCreationTime, ...runFields } = run;
			const { _id: _activityId, _creationTime: _activityCreationTime, ...activityFields } = activity;
			for (let index = 0; index < 51; index += 1) {
				const finishedRunId = await ctx.db.insert("files_transfer_runs", {
					...runFields,
					requestId: `finished-${index}`,
				});
				await ctx.db.insert("activities", {
					...activityFields,
					status: "succeeded",
					finishedAt: Date.now() + index + 1,
					updatedAt: Date.now() + index + 1,
					source: { kind: "files_transfer_run", id: finishedRunId, transferKind: run.kind, isRename: false },
				});
			}
		});
		const active = await asMember.query(api.activities_feed.list_page, {
			membershipId: member.membershipId,
			section: "active",
			paginationOpts: { cursor: null, numItems: 50 },
		});
		// The active section reads a different index range than history, so newer finished cards cannot
		// push the running Paste off the page or take its Stop button away.
		expect(active.page).toEqual([{ ...activity, controls: { canStop: true, canRetry: false, canDismiss: false } }]);
		const history = await asMember.query(api.activities_feed.list_page, {
			membershipId: member.membershipId,
			section: "history",
			paginationOpts: { cursor: null, numItems: 50 },
		});
		expect(history.page).toHaveLength(50);
		expect(history.isDone).toBe(false);
		const next = await asMember.query(api.activities_feed.list_page, {
			membershipId: member.membershipId,
			section: "history",
			paginationOpts: { cursor: history.continueCursor, numItems: 50 },
		});
		expect(next.page).toHaveLength(1);
		expect(next.isDone).toBe(true);
	});

	test("shared jobs follow their source space, every target and the current viewer", async () => {
		const { t, owner, member, asOwner, asMember, activity } = await create_transfer_activity();
		const create = async (path: string, privateSpace: boolean) => {
			const result = await asOwner.mutation(api.files_nodes.create_folder_node, {
				membershipId: owner.membershipId,
				parentId: files_ROOT_ID,
				path,
				privateSpace,
			});
			if (result._nay) throw new Error(result._nay.message);
			return result._yay.nodeId;
		};
		const launch = await create("Launch", true);
		const general = await create("Report", false);
		const share = async (level: "read" | null) => {
			const result = await asOwner.mutation(api.files_sharing.set_space_member, {
				membershipId: owner.membershipId,
				nodeId: launch,
				userId: member.userId,
				level,
			});
			expect(result._nay).toBeUndefined();
		};
		const { _id: _activityId, _creationTime: _created, ...fields } = activity;
		const source = { kind: "file_node" as const, id: launch, path: "/Launch", message: "" };
		const report = { kind: "file_node" as const, id: general, path: "/Report", message: "" };
		const publish = (spaceId: Id<"files_nodes"> | null, targets: (typeof source)[], startedByUserId?: Id<"users">) =>
			t.run((ctx) =>
				ctx.db.insert("activities", {
					...fields,
					startedByUserId,
					visibility: "shared",
					status: "succeeded",
					finishedAt: Date.now(),
					spaceId,
					targets,
				}),
			);
		const privateId = await publish(launch, [source], member.userId);
		const generalId = await publish(null, [report]);
		const mixedId = await publish(null, [report, source]);
		const list = async (spaceId?: Id<"files_nodes"> | null) => {
			const page = await asMember.query(api.activities_feed.list_page, {
				membershipId: member.membershipId,
				section: "history",
				spaceId,
				paginationOpts: { cursor: null, numItems: 50 },
			});
			return page.page.map((row) => row._id).sort();
		};
		expect(await list()).toEqual([privateId]);
		expect(await list(launch)).toEqual([]);
		expect(await list(null)).toEqual([generalId]);
		await share("read");
		expect(await list(launch)).toEqual([privateId]);
		expect(await list(null)).toEqual([generalId, mixedId].sort());
		const mine = () =>
			asMember.query(api.activities_feed.list_page, {
				membershipId: member.membershipId,
				section: "history",
				paginationOpts: { cursor: null, numItems: 50 },
			});
		expect((await mine()).page).toMatchObject([{ _id: privateId, targets: [source] }]);
		await share(null);
		expect(await list(launch)).toEqual([]);
		expect((await mine()).page).toEqual([
			{
				_id: privateId,
				_creationTime: expect.any(Number),
				finishedAt: expect.any(Number),
				status: "succeeded",
			},
		]);
		await share("read");
		const dismissed = await asMember.mutation(api.activities.archive_all_activities, {
			membershipId: member.membershipId,
			cursor: null,
			spaceId: launch,
		});
		expect(dismissed._yay?.count).toBe(1);
		expect(await list(launch)).toEqual([]);
		expect(await list(null)).toEqual([generalId, mixedId].sort());
		const other = await asOwner.query(api.activities_feed.list_page, {
			membershipId: owner.membershipId,
			section: "history",
			spaceId: launch,
			paginationOpts: { cursor: null, numItems: 50 },
		});
		expect(other.page.map((row) => row._id)).toEqual([privateId]);
		await share(null);
		const ownGeneral = await publish(null, [report], member.userId);
		for (let i = 0; i < 60; i++) await publish(launch, [source], owner.userId);
		expect(await list(null)).toEqual([generalId, ownGeneral].sort());
		expect(await list()).toEqual([ownGeneral]);

		// The second page holds only a job the member cannot see. It must still say that more pages follow.
		const pages = [];
		let cursor: string | null = null;
		for (let count = 0; count < 3; count++) {
			const page: FunctionReturnType<typeof api.activities_feed.list_page> = await asMember.query(
				api.activities_feed.list_page,
				{
					membershipId: member.membershipId,
					section: "history",
					spaceId: null,
					paginationOpts: { cursor, numItems: 1 },
				},
			);
			pages.push(page.page.map((row) => row._id));
			if (page.isDone) break;
			cursor = page.continueCursor;
		}
		expect(pages).toEqual([[ownGeneral], [], [generalId]]);
	});

	test("My jobs skips other requesters before paging", async () => {
		const { t, asOwner, owner, activity, runId } = await create_transfer_activity();
		await t.run(async (ctx) => {
			const run = await ctx.db.get("files_transfer_runs", runId);
			if (!run) throw new Error("Missing run");
			const { _id: _runId, _creationTime: _runCreationTime, ...runFields } = run;
			const { _id: _activityId, _creationTime: _activityCreationTime, ...activityFields } = activity;
			for (let index = 0; index < 51; index += 1) {
				const id = await ctx.db.insert("files_transfer_runs", {
					...runFields,
					requestId: `hidden-${index}`,
				});
				await ctx.db.insert("activities", {
					...activityFields,
					status: "succeeded",
					finishedAt: Date.now() + index + 1,
					source: { kind: "files_transfer_run", id, transferKind: run.kind, isRename: false },
				});
			}
		});
		const page = await asOwner.query(api.activities_feed.list_page, {
			membershipId: owner.membershipId,
			section: "history",
			paginationOpts: { cursor: null, numItems: 50 },
		});
		expect(page.page).toEqual([]);
		expect(page.isDone).toBe(true);
	});
});

describe("request_stop", () => {
	test("only the requester can stop the job and repeating Stop keeps its result", async () => {
		const { t, asOwner, asMember, owner, member, activity, runId } = await create_transfer_activity();
		const denied = await asOwner.mutation(api.activities.request_stop, {
			membershipId: owner.membershipId,
			activityId: activity._id,
		});
		expect(denied._nay?.message).toBe("Activity not found");
		expect(await t.run((ctx) => ctx.db.get("activities", activity._id))).toEqual(activity);
		const stopped = await asMember.mutation(api.activities.request_stop, {
			membershipId: member.membershipId,
			activityId: activity._id,
		});
		expect(stopped._nay).toBeUndefined();
		const finished = await t.run((ctx) => ctx.db.get("activities", activity._id));
		expect(finished).toMatchObject({ status: "canceled", progress: { completed: 0, canceled: 1 } });
		vi.setSystemTime(Date.now() + 1000);
		expect(
			(
				await asMember.mutation(api.activities.request_stop, {
					membershipId: member.membershipId,
					activityId: activity._id,
				})
			)._nay,
		).toBeUndefined();
		expect(await t.run((ctx) => ctx.db.get("activities", activity._id))).toEqual(finished);
		expect(
			await t.run((ctx) =>
				ctx.db
					.query("files_transfer_items")
					.withIndex("by_run_order", (q) => q.eq("runId", runId))
					.collect(),
			),
		).toMatchObject([{ state: "canceled" }]);
	});
});

describe("recover_expired", () => {
	test("uses the execution deadline and settles a transfer through its producer", async () => {
		const { t, activity, runId } = await create_transfer_activity();
		expect(await t.mutation(internal.activities.recover_expired, { _test_now: activity.deadlineAt - 1 })).toEqual({
			processedCount: 0,
			done: true,
		});
		expect(await t.run((ctx) => ctx.db.get("activities", activity._id))).toEqual(activity);
		expect(await t.mutation(internal.activities.recover_expired, { _test_now: activity.deadlineAt })).toEqual({
			processedCount: 1,
			done: true,
		});
		const finished = await t.run((ctx) => ctx.db.get("activities", activity._id));
		expect(finished).toMatchObject({ status: "timed_out", progress: { completed: 0, canceled: 1 } });
		expect(
			await t.run((ctx) =>
				ctx.db
					.query("files_transfer_items")
					.withIndex("by_run_order", (q) => q.eq("runId", runId))
					.collect(),
			),
		).toMatchObject([{ state: "canceled", outputTarget: null }]);
	});
});

describe("cleanup_history", () => {
	test("drains expired Review graphs in separate transactions and keeps saved files", async () => {
		const t = test_convex({ transactionLimits: true });
		const db = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const reviews: {
			runId: Id<"files_pending_update_runs">;
			activityId: Id<"activities">;
			expiresAt: number;
		}[] = [];
		for (let index = 0; index < 2; index++) {
			const created = await t.mutation(internal.files_nodes.create_private_node_by_path, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: db.userId,
				path: `/review-folder-${index}`,
				kind: "folder",
			});
			if (created._nay || created._yay.target.kind !== "private" || !created._yay.pendingUpdateId)
				throw new Error("Expected a private folder proposal");
			const proposal = await t.run((ctx) => ctx.db.get("files_pending_updates", created._yay.pendingUpdateId!));
			if (!proposal) throw new Error("Expected the folder proposal");
			const queued = await asUser.action(api.files_pending_updates.save_file_pending_update, {
				membershipId: db.membershipId,
				target: proposal.target,
				pendingUpdateId: proposal._id,
				reviewedRevision: proposal.revision,
				reviewedParents: [],
			});
			if (queued._nay) throw new Error(queued._nay.message);
			if (!("kind" in queued._yay)) throw new Error("Expected a queued Review");
			const { runId, activityId } = queued._yay;
			await test_finish_pending_update_run(asUser, runId);
			const activity = await t.run((ctx) => ctx.db.get("activities", activityId));
			expect(activity?.status).toBe("succeeded");
			if (activity?.expiresAt === undefined) throw new Error("Expected Review history expiry");
			const plan = await t.run((ctx) =>
				ctx.db
					.query("files_pending_update_plans")
					.withIndex("by_run_epoch", (q) => q.eq("runId", runId))
					.first(),
			);
			if (!plan) throw new Error("Expected the completed Review plan");
			expect(
				await t.run((ctx) =>
					ctx.db
						.query("files_pending_update_plan_items")
						.withIndex("by_plan_order", (q) => q.eq("planId", plan._id))
						.first(),
				),
			).not.toBeNull();
			reviews.push({ runId, activityId, expiresAt: activity.expiresAt });
		}
		const files = await t.run((ctx) => ctx.db.query("files_nodes").collect());
		expect(files).toHaveLength(2);
		const now = Math.max(...reviews.map((review) => review.expiresAt));
		await expect(
			t.mutation(internal.activities.cleanup_history, { _test_now: now, _test_disableReschedule: true }),
			"Expired Review history cleanup uses one graph page per transaction",
		).resolves.toMatchObject({ done: false });
		let done = false;
		for (let pass = 0; pass < 100; pass++) {
			done = (await t.mutation(internal.activities.cleanup_history, { _test_now: now, _test_disableReschedule: true }))
				.done;
			if (done) break;
		}
		expect(done, "Both expired Review histories finish cleanup").toBe(true);
		await t.run(async (ctx) => {
			for (const review of reviews) {
				expect(await ctx.db.get("activities", review.activityId)).toBeNull();
				expect(await ctx.db.get("files_pending_update_runs", review.runId)).toBeNull();
			}
			for (const table of [
				"files_pending_update_plans",
				"files_pending_update_plan_edges",
				"files_pending_update_plan_frames",
				"files_pending_update_plan_walks",
				"files_pending_update_plan_relations",
				"files_pending_update_plan_components",
				"files_pending_update_plan_items",
				"files_pending_update_run_items",
				"files_pending_update_run_units",
				"files_pending_update_run_dependencies",
			] as const)
				expect(await ctx.db.query(table).collect()).toEqual([]);
			expect(await ctx.db.query("files_nodes").collect()).toEqual(files);
		});
	});

	test("keeps unexpired history and removes expired transfer receipts without deleting files", async () => {
		const { t, asMember, member, activity, runId } = await create_transfer_activity();
		await asMember.mutation(api.activities.request_stop, {
			membershipId: member.membershipId,
			activityId: activity._id,
		});
		const files = await t.run((ctx) => ctx.db.query("files_nodes").collect());
		const finished = await t.run((ctx) => ctx.db.get("activities", activity._id));
		if (finished?.expiresAt === undefined) throw new Error("Missing history expiry");
		expect(await t.mutation(internal.activities.cleanup_history, { _test_now: finished.expiresAt - 1 })).toEqual({
			deletedCount: 0,
			done: true,
		});
		expect(await t.run((ctx) => ctx.db.get("activities", activity._id))).toEqual(finished);
		// Selection docs drain before the work items and their Activity.
		expect(await t.mutation(internal.activities.cleanup_history, { _test_now: finished.expiresAt })).toEqual({
			deletedCount: 1,
			done: false,
		});
		const retries = (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()))
			.filter((job) => job.name.endsWith("activities:cleanup_history") && job.state.kind === "pending")
			.map((job) => job.scheduledTime - Date.now());
		expect(retries, "a pass that deleted rows goes on at once").toEqual([0]);
		expect(await t.run((ctx) => ctx.db.query("files_transfer_selection_items").collect())).toEqual([]);
		expect(await t.mutation(internal.activities.cleanup_history, { _test_now: finished.expiresAt })).toEqual({
			deletedCount: 3,
			done: true,
		});
		await t.run(async (ctx) => {
			expect(await ctx.db.get("activities", activity._id)).toBeNull();
			expect(await ctx.db.get("files_transfer_runs", runId)).toBeNull();
			expect(await ctx.db.query("files_transfer_items").collect()).toEqual([]);
			expect(await ctx.db.query("files_nodes").collect()).toEqual(files);
		});
	});
});

describe("archive_activity", () => {
	test.each(["queued", "running", "awaiting_input", "stopping"] as const)("cannot dismiss %s work", async (status) => {
		const { t, asMember, member, activity } = await create_transfer_activity();
		await t.run((ctx) => ctx.db.patch("activities", activity._id, { status }));
		const result = await asMember.mutation(api.activities.archive_activity, {
			membershipId: member.membershipId,
			activityId: activity._id,
		});
		expect(result._nay?.message).toBe("Activity is still running");
		expect(await t.run((ctx) => ctx.db.query("activities_user_states").collect())).toEqual([]);
	});

	test("a folder guest can stop and dismiss their own Paste", async () => {
		const { t, owner, member, asOwner, asMember, runId, activity } = await create_transfer_activity();
		const demoted = await asOwner.mutation(api.access_control.set_user_role, {
			organizationId: owner.organizationId,
			workspaceId: owner.workspaceId,
			userId: member.userId,
			role: null,
		});
		expect(demoted._nay).toBeUndefined();
		const active = await asMember.query(api.activities_feed.list_page, {
			membershipId: member.membershipId,
			section: "active",
			paginationOpts: { cursor: null, numItems: 50 },
		});
		expect(active.page[0]).toMatchObject({ controls: { canStop: true } });
		const stopped = await asMember.mutation(api.activities.request_stop, {
			membershipId: member.membershipId,
			activityId: activity._id,
		});
		expect(stopped._nay).toBeUndefined();
		await t.mutation(internal.files_transfer.advance, { runId });
		const dismissed = await asMember.mutation(api.activities.archive_activity, {
			membershipId: member.membershipId,
			activityId: activity._id,
		});
		expect(dismissed._nay).toBeUndefined();
		expect(
			(
				await asMember.query(api.activities_feed.list_page, {
					membershipId: member.membershipId,
					section: "history",
					paginationOpts: { cursor: null, numItems: 50 },
				})
			).page,
		).toEqual([]);
	});
});

describe("archive_all_activities", () => {
	test("dismisses only the requester's finished Paste and stores viewer state", async () => {
		const { t, owner, member, asMember, asOwner, runId, activity } = await create_transfer_activity();
		await asMember.mutation(api.files_transfer.stop, { membershipId: member.membershipId, runId });
		await t.mutation(internal.files_transfer.advance, { runId });
		const ownerDismissed = await asOwner.mutation(api.activities.archive_all_activities, {
			membershipId: owner.membershipId,
			cursor: null,
		});
		expect(ownerDismissed._yay?.count).toBe(0);
		const dismissed = await asMember.mutation(api.activities.archive_all_activities, {
			membershipId: member.membershipId,
			cursor: null,
		});
		expect(dismissed._yay?.count).toBe(1);
		expect(await t.run((ctx) => ctx.db.query("activities_user_states").collect())).toMatchObject([
			{ userId: member.userId, activityId: activity._id },
		]);
		expect((await t.run((ctx) => ctx.db.get("activities", activity._id)))?.status).toBe("canceled");
	});
});

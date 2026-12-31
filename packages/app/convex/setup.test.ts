import "./setup-env.test.ts";
// `test_convex` and the cleanup after each test live in setup-base.test.ts, so a test file that
// needs nothing else can skip the app modules this file loads.
import { files_saved_content_db_hydrate_text_chunk } from "../server/files-saved-content.ts";
import { test_convex } from "./setup-base.test.ts";
import { expect, vi } from "vitest";
import type { TestConvexRoot } from "convex-test";
import type { FunctionArgs } from "convex/server";
import { Result } from "common/errors-as-values-utils.ts";
import { faker } from "@faker-js/faker";
import { make } from "../src/lib/utils.ts";
import type { DataModel, Doc, Id, TableNames } from "./_generated/dataModel";
import { files_ROOT_ID } from "../server/files.ts";
import {
	files_pending_overlay_db_flush,
	files_pending_overlay_db_wrap,
	files_pending_overlay_list,
} from "../server/files-pending-overlay.ts";
import { files_move_reservations_db_wrap } from "../server/files-move-reservations.ts";
import { files_content_heads_db_wrap } from "../server/files-content-heads.ts";
import type { ActionCtx, MutationCtx } from "./_generated/server";
import {
	organizations_db_create,
	organizations_db_create_workspace,
	organizations_db_ensure_default_organization_and_workspace_for_user,
} from "./organizations.ts";
import { files_pending_updates_action_prepare_content } from "./files_pending_updates.ts";
import {
	files_MAX_TEXT_CONTENT_BYTES,
	files_TRANSFER_SELECTION_PAGE_SIZE,
	files_u8_to_array_buffer,
	type files_PendingTarget,
} from "../shared/files.ts";
import { files_db_yjs_push_update } from "./files_nodes.ts";
import { db_replace_file_chunks } from "./files_nodes_content.ts";
import { files_nodes_db_insert_committed_text_chunks } from "./files_nodes_create_db.ts";
import { files_chunk_markdown } from "../server/files-markdown-chunking-mastra.ts";
import { files_chunk_exact_text } from "../server/files-plain-text-chunking.ts";
import { path_tree_prefix_upper_bound, server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";
import { quotas_db_ensure } from "./quotas.ts";
import { api, components, internal } from "./_generated/api.js";
import { billing_PRODUCTS } from "../shared/billing.ts";
import { files_sort_text_key } from "../shared/files-sort.ts";
import type { files_metadata_SearchPlan } from "../shared/files-metadata.ts";
import { files_subtree_ops_db_find_repair } from "./files_subtree_ops_db.ts";
import { activities_db_get_by_source_id, activities_db_require_by_source_id } from "./activities_db.ts";
import { advance as advance_cohort } from "./files_move_cohorts.ts";
import { files_media_validation_db_capture_versions } from "./files_media_validation.ts";
import { files_saved_placement_db_bump_search_generation } from "../server/files-saved-placement.ts";
import { files_nodes_db_set_extended_scope } from "./files_sharing_db.ts";
import { access_control_FILE_SHARE_LEVELS } from "../shared/access-control.ts";

// #region helpers

export { test_convex };

/**
 * Add people to a folder, and stop before the scope job reaches the items in it. This is the only
 * state where a reader can open a folder but sees a file in it as locked. Only a folder can be
 * restricted, so a file is locked only while it still has the access it had before.
 *
 * Put the folder inside a restricted area the reader is not in (or use a guest, who reads no open
 * item). The reader gets `level` on the folder through Add people. Each item in `reachedIds` already
 * has the folder's new pair, so the reader can open it. Every other item in the folder keeps its old
 * pair, so it stays locked for the reader. Add people refuses manage, so `level` is never "manage".
 */
export async function test_add_people_before_scope_job(
	t: TestConvexRoot<DataModel>,
	args: {
		folderId: Id<"files_nodes">;
		principal:
			| { principalKind: "user"; userId: Id<"users"> }
			| { principalKind: "service_account"; serviceAccountId: Id<"access_control_service_accounts"> };
		level: "read" | "write";
		reachedIds: Array<Id<"files_nodes">>;
	},
) {
	await test_run_with_flush(t, async (ctx) => {
		const folder = (await ctx.db.get("files_nodes", args.folderId))!;
		// An Add people root is never a restricted root (`files_nodes_db_set_extended_scope`).
		if (folder.kind !== "folder" || folder.restrictedScopeNodeId === folder._id) {
			throw new Error("test_add_people_before_scope_job needs a folder that is not a restricted root");
		}

		await files_nodes_db_set_extended_scope(ctx, { nodeId: folder._id, extended: true });
		const now = Date.now();
		for (const permission of access_control_FILE_SHARE_LEVELS[args.level].permissions) {
			await ctx.db.insert("access_control_permission_grants", {
				// Test folders always live in a workspace.
				organizationId: folder.organizationId as Id<"organizations">,
				workspaceId: folder.workspaceId as Id<"organizations_workspaces">,
				resourceKind: "file",
				resourceId: String(folder._id),
				...args.principal,
				permission,
				createdAt: now,
				updatedAt: now,
			});
		}

		// An item the job reached takes the folder's pair. The others keep the old one.
		for (const nodeId of args.reachedIds) {
			await files_nodes_db_set_extended_scope(ctx, { nodeId, extended: false });
		}
	});
}

export function test_hydrate_text_pages(db: MutationCtx["db"], pages: Doc<"files_text_chunks">[]) {
	return Promise.all(pages.map((page) => files_saved_content_db_hydrate_text_chunk(db, page)));
}
/**
 * Like `t.run`, but the writes of `fn` go through the overlay capture of the mutation wrapper, and
 * the pending overlay flushes before the run ends. Run the jobs it schedules with
 * `t.finishAllScheduledFunctions`.
 */
export async function test_run_with_flush<T>(t: TestConvexRoot<DataModel>, fn: (ctx: MutationCtx) => Promise<T>) {
	return await t.run(async (ctx) => {
		const content = { ...ctx, ...files_content_heads_db_wrap(ctx) };
		const guarded = { ...content, ...files_move_reservations_db_wrap(content) };
		const wrapped = { ...guarded, ...files_pending_overlay_db_wrap(guarded) };
		const result = await fn(wrapped);
		await files_pending_overlay_db_flush(wrapped);
		return result;
	});
}

/**
 * Run each metadata catalog marker's compactor until no marker is left, so the suggestion doors see
 * every save before this call. The clock moves past the compactor's cutoff first. The scheduled
 * runs never fire on their own: `setSystemTime` moves no timer.
 */
export async function test_compact_metadata_catalog(t: TestConvexRoot<DataModel>) {
	for (let pass = 0; pass < 100; pass++) {
		vi.setSystemTime(Date.now() + 5001);
		const markers = await t.run(async (ctx) => await ctx.db.query("files_metadata_catalog_compactors").collect());
		if (markers.length === 0) return;
		for (const marker of markers)
			await t.mutation(internal.files_pending_overlay.compact_metadata_catalog, { markerId: marker._id });
	}
	throw new Error("The metadata catalog compactor did not drain");
}

/**
 * Check the follower before canceling jobs. Only the release under test can give it a new step.
 */
export async function test_parked_index_before_release(t: TestConvexRoot<DataModel>, nodeId: Id<"files_nodes">) {
	const run = await t.run(async (ctx) => {
		const state = await ctx.db
			.query("files_index_states")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", nodeId))
			.unique();
		return state?.activeRunId ? await ctx.db.get("files_index_runs", state.activeRunId) : null;
	});
	expect(run, "the follower is parked before cancellation").toMatchObject({ phase: "ready", scheduledId: null });
	await t.run(async (ctx) => {
		for (const job of await ctx.db.system.query("_scheduled_functions").collect()) {
			// A step run by hand can leave a scheduled copy of the old step.
			if (job.name === "files_index:advance" && (job.state.kind === "pending" || job.state.kind === "inProgress"))
				expect(job.args[0], "the parked step has no live advance").not.toMatchObject({
					runId: run!._id,
					step: run!.step,
					generation: run!.generation,
				});
			if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
		}
	});
	return run!;
}

export async function test_expect_index_handoff(t: TestConvexRoot<DataModel>, run: Doc<"files_index_runs">) {
	const current = await t.run((ctx) => ctx.db.get("files_index_runs", run._id));
	expect(current, "release keeps the same ready step").toMatchObject({
		phase: "ready",
		step: run.step,
		generation: run.generation,
	});
	const jobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
	expect(
		jobs.filter(
			(job) =>
				job.name === "files_index:advance" &&
				(job.state.kind === "pending" || job.state.kind === "inProgress") &&
				job.args[0]?.runId === current!._id &&
				job.args[0].step === current!.step &&
				job.args[0].generation === current!.generation,
		),
		"release schedules exactly one current advance for the follower",
	).toMatchObject([{ _id: current!.scheduledId, state: { kind: "pending" } }]);
}

/** Run only this file's index steps, without firing unrelated timers. */
export async function test_finish_file_index(
	t: TestConvexRoot<DataModel>,
	nodeId: Id<"files_nodes">,
	beforeStep?: (phase: Doc<"files_index_runs">["phase"]) => Promise<void>,
) {
	for (let pass = 0; pass < 10_000; pass++) {
		const state = await t.run((ctx) =>
			ctx.db
				.query("files_index_states")
				.withIndex("by_fileNode", (q) => q.eq("fileNodeId", nodeId))
				.first(),
		);
		if (!state?.activeRunId) {
			if (state && state.publishedRevision < state.requestedRevision) {
				await t.mutation(internal.files_index.start, { nodeId });
				const started = await t.run((ctx) => ctx.db.get("files_index_states", state._id));
				if (!started?.activeRunId) {
					const source = await t.run(async (ctx) => ({
						workspace: await ctx.db.get("organizations_workspaces", state.workspaceId),
						node: await ctx.db.get("files_nodes", nodeId),
					}));
					throw new Error(`The requested index did not start: ${JSON.stringify({ state: started, ...source })}`);
				}
				continue;
			}
			expect(state?.publishedRevision, "the idle index has published its latest request").toBe(
				state?.requestedRevision,
			);
			return;
		}
		const run = await t.run((ctx) => ctx.db.get("files_index_runs", state.activeRunId!));
		if (!run) throw new Error("The active file index run is missing");
		const args = { runId: run._id, step: run.step, generation: run.generation };
		await beforeStep?.(run.phase);
		if (run.phase === "prepare_candidates") await t.action(internal.files_index.prepare_candidates, args);
		else await t.mutation(internal.files_index.advance, args);
	}
	const waiting = await t.run(async (ctx) => {
		const state = await ctx.db
			.query("files_index_states")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", nodeId))
			.first();
		return {
			state,
			run: state?.activeRunId ? await ctx.db.get("files_index_runs", state.activeRunId) : null,
			workspace: state ? await ctx.db.get("organizations_workspaces", state.workspaceId) : null,
			node: await ctx.db.get("files_nodes", nodeId),
		};
	});
	throw new Error(`The file index did not finish: ${JSON.stringify(waiting)}`);
}

/**
 * Finish the index runs that hold the first tickets of the queue, in queue order, and the index
 * requests that have not started yet. A small file's run takes its ticket inside `start`, and its
 * next job would hand the queue on. The harness never runs that job, so a test that drives a Move,
 * Transfer or Review by hand runs this first.
 *
 * Start the waiting requests here too. With real timers, their scheduled `start` could run in the
 * middle of the hand-driven job and take a ticket before it.
 */
export async function test_finish_index_queue(t: TestConvexRoot<DataModel>) {
	for (let pass = 0; pass < 1000; pass++) {
		const nodeId = await t.run(async (ctx) => {
			const ticket = await ctx.db.query("files_index_tickets").withIndex("by_organization_workspace_order").first();
			if (ticket?.owner.kind === "index")
				return (await ctx.db.get("files_index_runs", ticket.owner.runId))?.fileNodeId ?? null;
			if (ticket) return null;
			const waiting = (await ctx.db.query("files_index_states").collect()).find(
				(state) => !state.activeRunId && state.publishedRevision < state.requestedRevision,
			);
			return waiting?.fileNodeId ?? null;
		});
		if (!nodeId) return;
		await test_finish_file_index(t, nodeId);
	}
	throw new Error("The index queue did not drain");
}

/**
 * Run the billing outbox drainer until the outbox is empty, so a test sees every signed-in usage
 * event of its saves as an `ingest_events` job on the usage pool. Only `Date.now` moves past the
 * drainer's cutoff, and only during these runs.
 */
export async function test_drain_billing_usage_event_outbox(t: TestConvexRoot<DataModel>) {
	// A test may mock `Date.now` itself; put its mock back after.
	const previous = vi.isMockFunction(Date.now) ? vi.mocked(Date.now).getMockImplementation() : undefined;
	// convex-test keeps creation times increasing, so a mocked clock in the past can be behind them.
	const newest = await t.run(async (ctx) => await ctx.db.query("billing_usage_event_outbox").order("desc").first());
	const now = Math.ceil(Math.max(Date.now(), newest?._creationTime ?? 0)) + 1001;
	const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
	try {
		for (let pass = 0; pass < 100; pass++) {
			const { marker, waiting } = await t.run(async (ctx) => ({
				marker: await ctx.db.query("billing_usage_event_outbox_drainers").first(),
				waiting: await ctx.db.query("billing_usage_event_outbox").first(),
			}));
			if (!waiting) break;
			if (!marker) throw new Error("Billing usage events wait in the outbox without a drainer marker");
			await t.mutation(internal.billing.drain_usage_event_outbox, { markerId: marker._id });
		}
		expect(
			await t.run(async (ctx) => await ctx.db.query("billing_usage_event_outbox").collect()),
			"the drainer must send every outbox event",
		).toEqual([]);
	} finally {
		if (previous) dateNow.mockImplementation(previous);
		else dateNow.mockRestore();
	}
}

/**
 * Return the real worker result after public paged Move intake.
 */
export async function test_move_nodes(
	t: ReturnType<typeof test_convex>,
	asUser: ReturnType<ReturnType<typeof test_convex>["withIdentity"]>,
	args: {
		membershipId: Id<"organizations_workspaces_users">;
		itemIds: Id<"files_nodes">[];
		targetParentId: Doc<"files_nodes">["parentId"];
		replaceNodeId?: Id<"files_nodes">;
		/** Runs before each step of the run, for checks while it moves. */
		onStep?: () => Promise<void>;
	},
) {
	const hadFakeTimers = vi.isFakeTimers();
	if (!hadFakeTimers) vi.useFakeTimers();
	try {
		const started = await asUser.mutation(api.files_transfer.accept_input, {
			membershipId: args.membershipId,
			requestId: crypto.randomUUID(),
			kind: "move",
			expectedSourceCount: args.itemIds.length,
			sourceIds: args.itemIds.slice(0, files_TRANSFER_SELECTION_PAGE_SIZE),
			targetParentId: args.targetParentId,
		});
		if (started._nay) return Result({ _nay: started._nay });
		const { runId, activityId } = started._yay;
		for (
			let offset = files_TRANSFER_SELECTION_PAGE_SIZE;
			offset < args.itemIds.length;
			offset += files_TRANSFER_SELECTION_PAGE_SIZE
		) {
			const appended = await asUser.mutation(api.files_transfer.append_input, {
				membershipId: args.membershipId,
				runId,
				offset,
				sourceIds: args.itemIds.slice(offset, offset + files_TRANSFER_SELECTION_PAGE_SIZE),
			});
			if (appended._nay) return Result({ _nay: appended._nay });
		}
		const sealed = await asUser.mutation(api.files_transfer.seal, { membershipId: args.membershipId, runId });
		if (sealed._nay) return Result({ _nay: sealed._nay });
		await test_finish_transfer_run(asUser, runId, args.onStep);
		if (args.replaceNodeId) {
			const view = await asUser.query(api.files_transfer_status.get, { membershipId: args.membershipId, runId });
			const items = await asUser.query(api.files_transfer_status.list_items, {
				membershipId: args.membershipId,
				runId,
				state: "conflict",
				paginationOpts: { numItems: 1, cursor: null },
			});
			const conflict = items?.page[0];
			if (!view || conflict?.conflict?.target.kind !== "saved" || conflict.conflict.target.id !== args.replaceNodeId)
				throw new Error("Expected the reviewed replacement conflict");
			const resolved = await asUser.mutation(api.files_transfer.resolve_conflicts, {
				membershipId: args.membershipId,
				runId,
				revision: view.revision,
				choices: [
					{
						itemId: conflict.itemId,
						choice: "replace",
						reviewedTarget: conflict.conflict.target,
						reviewedVersion: conflict.conflict.version,
					},
				],
				applyToRemaining: { file: null, folder: null },
			});
			if (resolved._nay) return Result({ _nay: resolved._nay });
			await test_finish_transfer_run(asUser, runId);
		}
		const activity = await t.run((ctx) => ctx.db.get("activities", activityId));
		if (activity?.status === "succeeded") return Result({ _yay: null });
		const cohort = await t.run((ctx) =>
			ctx.db
				.query("files_move_cohorts")
				.withIndex("by_origin_run", (q) => q.eq("origin.kind", "transfer").eq("origin.runId", runId))
				.order("desc")
				.first(),
		);
		const conflicts =
			activity?.status === "awaiting_input"
				? await asUser.query(api.files_transfer_status.list_items, {
						membershipId: args.membershipId,
						runId,
						state: "conflict",
						paginationOpts: { numItems: 1, cursor: null },
					})
				: null;
		const conflict = conflicts?.page[0];
		const message =
			cohort?.errorMessage ?? activity?.errorMessage ?? conflict?.errorMessage ?? "Move needs a conflict choice";
		// A refused test operation must not leave a paused job behind for the next assertion.
		if (activity?.status === "awaiting_input")
			await asUser.mutation(api.files_transfer.stop, { membershipId: args.membershipId, runId });
		return Result({
			_nay: { name: cohort?.errorCode ?? activity?.errorCode ?? conflict?.conflictKind ?? undefined, message },
		});
	} finally {
		if (!hadFakeTimers) vi.useRealTimers();
	}
}

async function test_run_pending_overlay_job(
	asUser: ReturnType<ReturnType<typeof test_convex>["withIdentity"]>,
	scope: { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> },
	allowFuture: boolean,
	jobs?: Doc<"files_pending_overlay_jobs">[],
) {
	jobs ??= await asUser.run((ctx) =>
		ctx.db
			.query("files_pending_overlay_jobs")
			.withIndex("by_org_ws", (q) => q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId))
			.collect(),
	);
	const ready = jobs.find((job) => !job.blockedByCohortId && job.nextAttemptAt <= Date.now());
	const job =
		ready ??
		(allowFuture
			? jobs.filter((job) => !job.blockedByCohortId).sort((a, b) => a.nextAttemptAt - b.nextAttemptAt)[0]
			: undefined);
	if (!job) return false;
	if (job.nextAttemptAt > Date.now()) {
		if (!vi.isFakeTimers()) throw new Error("A deferred overlay job needs fake timers");
		// Change the clock only. Firing timers would also run other users' jobs and expiry handlers.
		vi.setSystemTime(job.nextAttemptAt);
	}
	await asUser.mutation(internal.files_pending_overlay.run_job, {
		kind: job.kind,
		key: job.key,
		nextAttemptAt: job.nextAttemptAt,
	});
	const after = await asUser.run((ctx) => ctx.db.get("files_pending_overlay_jobs", job._id));
	if (JSON.stringify(after) === JSON.stringify(job)) throw new Error("Pending overlay job made no progress");
	return true;
}

export async function test_wake_move_cohort(
	asUser: ReturnType<ReturnType<typeof test_convex>["withIdentity"]>,
	cohortId: Id<"files_move_cohorts">,
) {
	// Each native wake page removes waiters or clears their blocked cohort. Do not fire the workers.
	while (true) {
		const waiter = await asUser.run((ctx) =>
			ctx.db
				.query("files_move_waiters")
				.withIndex("by_cohort", (q) => q.eq("cohortId", cohortId))
				.first(),
		);
		if (!waiter) break;
		await asUser.mutation(internal.files_move_cohorts.wake_waiters, { cohortId });
		if (await asUser.run((ctx) => ctx.db.get("files_move_waiters", waiter._id)))
			throw new Error("Move waiter wake made no progress");
	}
	while (true) {
		const job = await asUser.run((ctx) =>
			ctx.db
				.query("files_pending_overlay_jobs")
				.withIndex("by_blockedCohort", (q) => q.eq("blockedByCohortId", cohortId))
				.first(),
		);
		if (!job) break;
		await asUser.mutation(internal.files_move_cohorts.wake_owner_jobs, { cohortId });
		if ((await asUser.run((ctx) => ctx.db.get("files_pending_overlay_jobs", job._id)))?.blockedByCohortId === cohortId)
			throw new Error("Move owner job wake made no progress");
	}
}

/**
 * Drive this Transfer and its repairs without running another queued user job.
 */
export async function test_finish_transfer_run(
	asUser: ReturnType<ReturnType<typeof test_convex>["withIdentity"]>,
	runId: Id<"files_transfer_runs">,
	onStep?: () => Promise<void>,
	options: { stepwise?: boolean } = {},
) {
	let previous: string | undefined;
	while (true) {
		await onStep?.();
		const { run, activity, active, jobs, repair, ownedCohort, discoveryItem } = await asUser.run(async (ctx) => {
			const run = await ctx.db.get("files_transfer_runs", runId);
			if (!run) throw new Error("Missing transfer run");
			const activity = await activities_db_require_by_source_id(ctx, runId);
			const active = ["queued", "running", "stopping"].includes(activity.status);
			const jobs = await ctx.db
				.query("files_pending_overlay_jobs")
				.withIndex("by_org_ws", (q) => q.eq("organizationId", run.organizationId).eq("workspaceId", run.workspaceId))
				.collect();
			const hasOverlayJob = jobs.some((job) => !job.blockedByCohortId && (active || job.nextAttemptAt <= Date.now()));
			const ownedCohort =
				active && !hasOverlayJob
					? await ctx.db
							.query("files_move_cohorts")
							.withIndex("by_origin_run", (q) => q.eq("origin.kind", "transfer").eq("origin.runId", runId))
							.order("desc")
							.first()
					: null;
			const op =
				active && !hasOverlayJob && (!ownedCohort || ownedCohort.phase === "complete")
					? await files_subtree_ops_db_find_repair(ctx, run)
					: null;
			if (op?.kind === "archive" || op?.kind === "restore") throw new Error("Transfer waits for Archive or Restore");
			const walk = op
				? await ctx.db
						.query("files_subtree_op_walks")
						.withIndex("by_op", (q) => q.eq("opId", op._id))
						.unique()
				: null;
			if (op && !walk) throw new Error("Missing repair walk");
			const repair = op && walk ? { opId: op._id, step: walk.step } : null;
			const discoveryItem =
				active && run.kind === "copy" && run.step === "discover"
					? await ctx.db
							.query("files_transfer_items")
							.withIndex("by_run_discoveryDone_order", (q) => q.eq("runId", runId).eq("discoveryDone", false))
							.first()
					: null;
			return { run, activity, active, jobs, repair, ownedCohort, discoveryItem };
		});
		if (await test_run_pending_overlay_job(asUser, run, active, jobs)) {
			previous = undefined;
			continue;
		}
		if (!active) return;
		if (repair) {
			await asUser.mutation(internal.files_subtree_ops.advance, repair);
			const walk = await asUser.run((ctx) =>
				ctx.db
					.query("files_subtree_op_walks")
					.withIndex("by_op", (q) => q.eq("opId", repair.opId))
					.unique(),
			);
			if (walk?.step === repair.step) throw new Error("Transfer repair made no progress");
			previous = undefined;
			continue;
		}
		// Refreshing a deadline alone does not advance the worker.
		const current = JSON.stringify({
			run: { ...run, updatedAt: undefined },
			activity: { ...activity, updatedAt: undefined, deadlineAt: undefined },
			cohort: ownedCohort,
			// An empty Copy page changes the item, not the run.
			discovery: discoveryItem && {
				id: discoveryItem._id,
				cursor: discoveryItem.discoveryCursor,
				done: discoveryItem.discoveryDone,
			},
		});
		if (previous === current) throw new Error("Transfer made no progress. Finish its waiting work first.");
		previous = current;
		// A running cohort schedules its own pages. Stop still needs Transfer.advance.
		let cohort = activity.status === "running" && ownedCohort?.phase !== "complete" ? ownedCohort : null;
		if (!cohort) {
			await asUser.mutation(internal.files_transfer.advance, { runId });
			// A new Move group starts in this step, not in acceptance. Let `onStep` look at the Move before
			// the group's first job.
			if (onStep && !ownedCohort) continue;
			cohort = await asUser.run(async (ctx) => {
				const slot = await ctx.db
					.query("files_move_workspace_slots")
					.withIndex("by_workspace", (q) =>
						q.eq("organizationId", run.organizationId).eq("workspaceId", run.workspaceId),
					)
					.unique();
				if (!slot?.cohortId) return null;
				const cohort = await ctx.db.get("files_move_cohorts", slot.cohortId);
				if (!cohort) throw new Error("Transfer waits for another Move");
				return cohort;
			});
		}
		if (cohort) {
			const cohortId = cohort._id;
			if (cohort.origin.kind !== "transfer" || cohort.origin.runId !== runId)
				throw new Error("Transfer waits for another Move");
			const result = await asUser.action(internal.files_move_run.run, {
				cohortId,
				step: cohort.step,
				runGeneration: cohort.runJob?.generation ?? null,
				mode: onStep || options.stepwise ? "step" : "chain",
			});
			// The worker reports completion after release. No extra completion probe is needed.
			if (result === "complete") {
				await test_wake_move_cohort(asUser, cohortId);
				await asUser.mutation(internal.files_transfer.settle_cohort, { cohortId });
			}
		}
	}
}

/**
 * Fail a test drive loop that stops moving. Under fake timers no scheduled retry ever fires, so a
 * loop that sees the same state for 3 passes would only spin to its pass limit.
 */
export function test_progress_guard() {
	let lastKey = "";
	let samePasses = 0;
	return (state: unknown, label: string) => {
		const key = JSON.stringify(state);
		samePasses = key === lastKey ? samePasses + 1 : 0;
		lastKey = key;
		// With real timers a scheduled job can still move the state later.
		if (samePasses >= 3 && vi.isFakeTimers()) throw new Error(`Stuck for 3 passes: ${label}`);
	};
}

/**
 * The first overlay job of this workspace that no Move parks.
 */
export async function test_db_get_overlay_job(
	ctx: MutationCtx,
	scope: { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> },
) {
	return await ctx.db
		.query("files_pending_overlay_jobs")
		.withIndex("by_org_ws", (q) => q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId))
		.filter((q) => q.eq(q.field("blockedByCohortId"), undefined))
		.first();
}

/**
 * Run every saved scope job to its end, so saved chunks and metadata docs follow their nodes after
 * an Archive or Restore. Jobs a Move parks stay. Each item with many saved docs has a job, and each
 * job runs at least twice (metadata, then chunks).
 */
export async function test_finish_saved_scope_jobs(t: TestConvexRoot<DataModel>) {
	for (let run = 0; run < 10_000; run++) {
		const job = await t.run((ctx) =>
			ctx.db
				.query("files_pending_overlay_jobs")
				.withIndex("by_kind_key", (q) => q.eq("kind", "saved_scope"))
				.filter((q) => q.eq(q.field("blockedByCohortId"), undefined))
				.first(),
		);
		if (!job) return;
		await t.mutation(internal.files_pending_overlay.run_job, {
			kind: job.kind,
			key: job.key,
			nextAttemptAt: job.nextAttemptAt,
		});
	}
	throw new Error("Saved scope jobs did not finish");
}

/**
 * Run every archive job to its end. The Archive request stamps only the named items, so a test that
 * archives a folder with items inside runs this before it reads them.
 */
export async function test_finish_archive_jobs(t: TestConvexRoot<DataModel>) {
	for (let run = 0; run < 10_000; run++) {
		const walk = await t.run(async (ctx) => {
			const op = await ctx.db
				.query("files_subtree_ops")
				.filter((q) => q.and(q.eq(q.field("kind"), "archive"), q.eq(q.field("status"), "running")))
				.first();
			if (!op) return null;
			return await ctx.db
				.query("files_subtree_op_walks")
				.withIndex("by_op", (q) => q.eq("opId", op._id))
				.unique();
		});
		if (!walk) return;
		await t.mutation(internal.files_subtree_ops.advance, { opId: walk.opId, step: walk.step });
		const next = await t.run((ctx) => ctx.db.get("files_subtree_op_walks", walk._id));
		if (next?.step === walk.step) throw new Error("Archive job made no progress");
	}
	throw new Error("Archive jobs did not finish");
}

/**
 * The Move that holds this workspace's Move slot.
 */
export async function test_db_get_slot_cohort(
	ctx: MutationCtx,
	scope: { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> },
) {
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) => q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId))
		.unique();
	return slot?.cohortId ? await ctx.db.get("files_move_cohorts", slot.cohortId) : null;
}

/**
 * Start a staging Move that holds this workspace's Move slot, like files_move_cohorts.ts db_begin.
 * Add its reservations after this, so busy checks see the held slot.
 */
export async function test_db_hold_move_slot(
	ctx: MutationCtx,
	scope: Pick<Doc<"files_move_cohorts">, "organizationId" | "workspaceId" | "userId" | "membershipId">,
) {
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) => q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId))
		.unique();
	const pins = await files_media_validation_db_capture_versions(ctx, { userId: scope.userId, scopes: [scope] });
	const cohortId = await ctx.db.insert("files_move_cohorts", {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
		userId: scope.userId,
		membershipId: scope.membershipId,
		membershipLifetime: 0,
		// Busy checks and placement reads never load the origin, so these IDs only need the right table.
		origin: {
			kind: "transfer",
			runId: "999999files_transfer_runs" as Id<"files_transfer_runs">,
			itemId: "999999files_transfer_items" as Id<"files_transfer_items">,
		},
		fence: 1,
		attemptFence: 1,
		workId: null,
		deadlineAt: Date.now() + 60_000,
		reviewDeadlineAt: Date.now() + 60_000,
		phase: "staging",
		visibleView: "before",
		step: 0,
		workPhase: "items",
		operationTime: Date.now(),
		publishedAt: null,
		itemCount: 1,
		stagedItemCount: 0,
		validatedItemCount: 0,
		pendingWorkCount: 0,
		affectedNodeCount: 0,
		materializedNodeCount: 0,
		proofEpoch: 1,
		clockPins: {
			organization: pins.versions[0] as Doc<"files_move_cohorts">["clockPins"]["organization"],
			workspace: pins.versions[1] as Doc<"files_move_cohorts">["clockPins"]["workspace"],
			review: pins.pendingVersions[0]!,
		},
		billedUserId: scope.userId,
		contentCostCents: 0,
		storedByteDelta: 0,
		storedFileCount: 0,
		billingApplied: false,
		privateByteDelta: 0,
		privateNodeDelta: 0,
		privateAccountingApplied: false,
		planningCursor: null,
		stagingCursor: null,
		validationCursor: null,
		cleanupCursor: null,
		errorCode: null,
		errorMessage: null,
		conflictItemId: null,
	});
	if (slot) {
		await ctx.db.patch("files_move_workspace_slots", slot._id, {
			cohortId,
			visibleView: "before",
			migrationDirection: "to_cohort",
		});
	} else {
		await ctx.db.insert("files_move_workspace_slots", {
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
			cohortId,
			visibleView: "before",
			migrationDirection: "to_cohort",
		});
	}
	await files_saved_placement_db_bump_search_generation(ctx, scope);
	return cohortId;
}

export async function test_db_hold_move_source(
	ctx: MutationCtx,
	scope: Parameters<typeof test_db_hold_move_slot>[1],
	source: { kind: "saved"; id: Id<"files_nodes"> },
) {
	const node = await ctx.db.get("files_nodes", source.id);
	if (!node) throw new Error("Expected a saved Move source");
	const cohortId = await test_db_hold_move_slot(ctx, scope);
	await ctx.db.insert("files_move_source_reservations", {
		cohortId,
		source,
		mode: node.kind === "folder" ? "children" : "placement",
		userId: null,
		generation: 1,
	});
	return cohortId;
}

export function test_folder_chain_path(head: string, folders: number) {
	return `/${[head, ...Array<string>(folders - 1).fill("a")].join("/")}`;
}

export async function test_seed_folder_chain(
	t: TestConvexRoot<DataModel>,
	args: {
		scope: { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> };
		createdBy: Id<"users">;
		parentId: Id<"files_nodes"> | typeof files_ROOT_ID;
		parentPath: string;
		startDepth: number;
		depth: number;
		restrictedScopeNodeId: Id<"files_nodes"> | null;
	},
) {
	let id = args.parentId;
	let path = args.parentPath;

	// Seed at most 200 folders per transaction, so deep fixtures stay under the limits.
	for (let start = args.startDepth; start <= args.depth; start += 200) {
		({ id, path } = await t.run(async (ctx) => {
			let parentId = id;
			let parentPath = path;
			for (let pathDepth = start; pathDepth < start + 200 && pathDepth <= args.depth; pathDepth++) {
				parentPath = `${parentPath}/a`;
				parentId = await ctx.db.insert("files_nodes", {
					...test_mocks.files.base(),
					organizationId: args.scope.organizationId,
					workspaceId: args.scope.workspaceId,
					createdBy: args.createdBy,
					updatedBy: args.createdBy,
					parentId,
					name: "a",
					sortName: files_sort_text_key("a"),
					kind: "folder",
					path: parentPath,
					treePath: `${parentPath}/`,
					pathDepth,
					restrictedScopeNodeId: args.restrictedScopeNodeId,
				});
			}
			return { id: parentId, path: parentPath };
		}));
	}

	return { id, path };
}

/**
 * Accept the exact proposal through the public Review job.
 */
export async function test_apply_file_pending_move(
	asUser: ReturnType<ReturnType<typeof test_convex>["withIdentity"]>,
	args: {
		membershipId: Id<"organizations_workspaces_users">;
		target: Extract<files_PendingTarget, { kind: "saved" }>;
		pendingUpdateId: Id<"files_pending_updates">;
		reviewedRevision: number;
		/** Approve a delete that ignores Read-only. */
		ignoreReadOnly?: true;
	},
) {
	const hadFakeTimers = vi.isFakeTimers();
	if (!hadFakeTimers) vi.useFakeTimers();
	try {
		const proposal = await asUser.run((ctx) => ctx.db.get("files_pending_updates", args.pendingUpdateId));
		const started = await asUser.mutation(api.files_pending_update_runs.start, {
			membershipId: args.membershipId,
			requestId: crypto.randomUUID(),
			kind: "accept",
			expectedItemCount: 1,
			items: [
				{
					pendingUpdateId: args.pendingUpdateId,
					reviewedRevision: args.reviewedRevision,
					selectedContentStateId: proposal?.content?.stagedStateId ?? null,
					...(args.ignoreReadOnly ? { ignoreReadOnly: true as const } : {}),
				},
			],
		});
		if (started._nay) return Result({ _nay: started._nay });
		const { runId, activityId } = started._yay;
		const sealed = await asUser.mutation(api.files_pending_update_runs.seal, {
			membershipId: args.membershipId,
			runId,
		});
		if (sealed._nay) return Result({ _nay: sealed._nay });
		await test_finish_pending_update_run(asUser, runId);
		const activity = await asUser.run((ctx) => ctx.db.get("activities", activityId));
		if (activity?.status === "succeeded") return Result({ _yay: null });
		const unit = await asUser.run(async (ctx) =>
			(
				await ctx.db
					.query("files_pending_update_run_units")
					.withIndex("by_run_order", (q) => q.eq("runId", runId))
					.collect()
			).find((row) => row.errorMessage !== null),
		);
		return Result({
			_nay: {
				name: unit?.errorCode ?? activity?.errorCode ?? undefined,
				message: unit?.errorMessage ?? activity?.errorMessage ?? "Review did not finish",
			},
		});
	} finally {
		if (!hadFakeTimers) vi.useRealTimers();
	}
}

async function test_save_file_pending_update_core(
	ctx: ActionCtx,
	args: {
		membershipId: Id<"organizations_workspaces_users">;
		target: files_PendingTarget;
		pendingUpdateId: Id<"files_pending_updates">;
		reviewedRevision: number;
	},
) {
	const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
	if (!userAuth) return Result({ _nay: { message: "Unauthenticated" } });
	const prepared = await files_pending_updates_action_prepare_content(ctx, {
		...args,
		userId: userAuth.id,
		reviewedPrivateParentIds: [],
	});
	if (prepared._nay) return prepared;
	if (prepared._yay.kind === "private") throw new Error("Saved-content core received a private draft");
	try {
		return await ctx.runMutation(internal.files_pending_updates.commit_prepared_content, {
			userId: userAuth.id,
			prepared: prepared._yay,
		});
	} finally {
		await ctx.runMutation(internal.files_pending_updates.retire_prepared_content, { prepared: prepared._yay });
	}
}

/**
 * Drive the real durable workers without jumping to the job's expiry timer.
 */
export async function test_finish_pending_update_run(
	asUser: ReturnType<ReturnType<typeof test_convex>["withIdentity"]>,
	runId: Id<"files_pending_update_runs">,
	options: { stepwise?: boolean } = {},
) {
	let previous: string | undefined;
	while (true) {
		const { run, activity, active, jobs, repair, ...worker } = await asUser.run(async (ctx) => {
			const run = await ctx.db.get("files_pending_update_runs", runId);
			if (!run) throw new Error("Missing review run");
			const activity = await activities_db_require_by_source_id(ctx, runId);
			const active = run.step !== "finished";
			const jobs = await ctx.db
				.query("files_pending_overlay_jobs")
				.withIndex("by_org_ws", (q) => q.eq("organizationId", run.organizationId).eq("workspaceId", run.workspaceId))
				.collect();
			const hasOverlayJob = jobs.some((job) => !job.blockedByCohortId && (active || job.nextAttemptAt <= Date.now()));
			const unit =
				active && !hasOverlayJob
					? await ctx.db
							.query("files_pending_update_run_units")
							.withIndex("by_run_status_deleteLast_order", (q) => q.eq("runId", runId).eq("status", "preparing"))
							.first()
					: null;
			const cohort = unit?.cohortId ? await ctx.db.get("files_move_cohorts", unit.cohortId) : null;
			const op =
				active && !hasOverlayJob && (!cohort || cohort.phase === "complete")
					? await files_subtree_ops_db_find_repair(ctx, run)
					: null;
			if (op?.kind === "archive" || op?.kind === "restore") throw new Error("Review waits for Archive or Restore");
			const walk = op
				? await ctx.db
						.query("files_subtree_op_walks")
						.withIndex("by_op", (q) => q.eq("opId", op._id))
						.unique()
				: null;
			if (op && !walk) throw new Error("Missing repair walk");
			const repair = op && walk ? { opId: op._id, step: walk.step } : null;
			const driveWorker = active && !hasOverlayJob && !repair;
			const plan =
				driveWorker && run.graphPlanId ? await ctx.db.get("files_pending_update_plans", run.graphPlanId) : null;
			let settlingUnit: Doc<"files_pending_update_run_units"> | null = null;
			// A dependency page can finish before the next unit starts.
			if (driveWorker && run.step === "running" && !unit && run.finishedUnitCount > 0) {
				for (const status of ["completed", "blocked", "failed"] as const) {
					settlingUnit = await ctx.db
						.query("files_pending_update_run_units")
						.withIndex("by_run_status_dependentsSettled_order", (q) =>
							q.eq("runId", runId).eq("status", status).eq("dependentsSettled", false),
						)
						.first();
					if (settlingUnit) break;
				}
			}
			const requiredUnitId = settlingUnit?._id;
			const dependency = requiredUnitId
				? await ctx.db
						.query("files_pending_update_run_dependencies")
						.withIndex("by_required_settled", (q) => q.eq("requiredUnitId", requiredUnitId).eq("settled", false))
						.first()
				: null;
			return { run, activity, active, jobs, repair, plan, unit, cohort, settlingUnit, dependency };
		});
		if (await test_run_pending_overlay_job(asUser, run, active, jobs)) {
			previous = undefined;
			continue;
		}
		if (!active) return;
		if (repair) {
			await asUser.mutation(internal.files_subtree_ops.advance, repair);
			const walk = await asUser.run((ctx) =>
				ctx.db
					.query("files_subtree_op_walks")
					.withIndex("by_op", (q) => q.eq("opId", repair.opId))
					.unique(),
			);
			if (walk?.step === repair.step) throw new Error("Review repair made no progress");
			previous = undefined;
			continue;
		}
		const current = JSON.stringify({
			run: { ...run, updatedAt: undefined },
			activity: { ...activity, updatedAt: undefined, deadlineAt: undefined },
			...worker,
		});
		if (previous === current) throw new Error("Review made no progress. Finish its waiting work first.");
		previous = current;
		if (run.step === "uploading")
			await asUser.mutation(internal.files_pending_update_runs.append_single_save_input, {
				runId,
				fence: run.fence,
				offset: run.itemCount,
			});
		else if (run.step === "planning")
			await asUser.action(internal.files_pending_update_runs.plan, { runId, fence: run.fence });
		else {
			let unit = worker.unit;
			let cohort = activity.status === "running" && unit?.kind === "cohort" ? worker.cohort : null;
			// A running cohort schedules its own pages. Atomic retries still need Review.advance.
			if (!cohort) {
				await asUser.mutation(internal.files_pending_update_runs.advance, { runId });
				({ unit, cohort } = await asUser.run(async (ctx) => {
					const unit = await ctx.db
						.query("files_pending_update_run_units")
						.withIndex("by_run_status_deleteLast_order", (q) => q.eq("runId", runId).eq("status", "preparing"))
						.first();
					const cohort = unit?.cohortId ? await ctx.db.get("files_move_cohorts", unit.cohortId) : null;
					return { unit, cohort };
				}));
			}
			if (unit?.cohortId) {
				if (!cohort) throw new Error("Missing review cohort");
				const cohortId = cohort._id;
				const result =
					cohort.phase === "complete"
						? "complete"
						: await asUser.action(internal.files_move_run.run, {
								cohortId,
								step: cohort.step,
								runGeneration: cohort.runJob?.generation ?? null,
								mode: options.stepwise ? "step" : "chain",
							});
				if (result === "complete") {
					await test_wake_move_cohort(asUser, cohortId);
					await asUser.mutation(internal.files_pending_update_runs.settle_cohort, { cohortId });
				}
			} else if (unit?.kind === "atomic") {
				await asUser.action(internal.files_pending_update_runs.prepare_unit, {
					runId,
					fence: run.fence,
					unitId: unit._id,
					attemptFence: unit.attemptFence,
				});
			}
		}
	}
}

/**
 * Read what one drive pass of this review needs, and enough state to tell if the pass moved it.
 */
export async function test_db_get_review_state(ctx: MutationCtx, runId: Id<"files_pending_update_runs">) {
	const run = await ctx.db.get("files_pending_update_runs", runId);
	if (!run) throw new Error("Missing review run");
	const plan = await ctx.db
		.query("files_pending_update_plans")
		.withIndex("by_run_epoch", (q) => q.eq("runId", runId))
		.order("desc")
		.first();
	// advance can settle one page of dependents and change nothing else, so the next edge counts as progress.
	let settling: Id<"files_pending_update_run_units"> | Id<"files_pending_update_run_dependencies"> | null = null;
	for (const status of ["completed", "blocked", "failed"] as const) {
		const finished = await ctx.db
			.query("files_pending_update_run_units")
			.withIndex("by_run_status_dependentsSettled_order", (q) =>
				q.eq("runId", runId).eq("status", status).eq("dependentsSettled", false),
			)
			.first();
		if (!finished) continue;
		settling =
			(
				await ctx.db
					.query("files_pending_update_run_dependencies")
					.withIndex("by_required_settled", (q) => q.eq("requiredUnitId", finished._id).eq("settled", false))
					.first()
			)?._id ?? finished._id;
		break;
	}
	return {
		run,
		activity: await activities_db_get_by_source_id(ctx, runId),
		job: await test_db_get_overlay_job(ctx, run),
		plan,
		settling,
		...(await test_db_get_review_cohort(ctx, runId)),
	};
}

async function test_db_get_review_cohort(ctx: MutationCtx, runId: Id<"files_pending_update_runs">) {
	const unit = await ctx.db
		.query("files_pending_update_run_units")
		.withIndex("by_run_status_deleteLast_order", (q) => q.eq("runId", runId).eq("status", "preparing"))
		.first();
	return { unit, cohort: unit?.cohortId ? await ctx.db.get("files_move_cohorts", unit.cohortId) : null };
}

/**
 * Keep old body assertions, but send structural Save through the real public job.
 */
/**
 * The parent folder drafts the view shows now, as a Save click sends them.
 */
export async function test_reviewed_parents(
	asUser: ReturnType<ReturnType<typeof test_convex>["withIdentity"]>,
	args: { membershipId: Id<"organizations_workspaces_users">; target: files_PendingTarget },
) {
	const view = await asUser.query(api.files_pending_target.get_file_pending_target, {
		membershipId: args.membershipId,
		target: args.target,
	});
	return (view?.requiredParents ?? []).map((parent) => ({
		pendingUpdateId: parent.pendingUpdateId,
		reviewedRevision: parent.reviewedRevision,
	}));
}

export async function test_save_file_pending_update(
	asUser: ReturnType<ReturnType<typeof test_convex>["withIdentity"]>,
	args: {
		membershipId: Id<"organizations_workspaces_users">;
		target: files_PendingTarget;
		pendingUpdateId: Id<"files_pending_updates">;
		reviewedRevision: number;
	},
): Promise<Awaited<ReturnType<typeof test_save_file_pending_update_core>>> {
	if (args.target.kind === "saved") {
		const proposal = await asUser.run((ctx) => ctx.db.get("files_pending_updates", args.pendingUpdateId));
		if (!proposal?.pendingMove) return await asUser.action((ctx) => test_save_file_pending_update_core(ctx, args));
	}
	const hadFakeTimers = vi.isFakeTimers();
	if (!hadFakeTimers) vi.useFakeTimers();
	try {
		const queued = await asUser.action(api.files_pending_updates.save_file_pending_update, {
			...args,
			reviewedParents: await test_reviewed_parents(asUser, args),
		});
		if (queued._nay) return Result({ _nay: queued._nay });
		if (!("kind" in queued._yay)) return Result({ _yay: queued._yay });
		const { runId, activityId } = queued._yay;
		await test_finish_pending_update_run(asUser, runId);
		const activity = await asUser.run((ctx) => ctx.db.get("activities", activityId));
		if (activity?.status !== "succeeded") {
			const unit = await asUser.run(async (ctx) =>
				(
					await ctx.db
						.query("files_pending_update_run_units")
						.withIndex("by_run_order", (q) => q.eq("runId", runId))
						.collect()
				).find((row) => row.errorMessage !== null),
			);
			return Result({
				_nay: {
					name: unit?.errorCode ?? activity?.errorCode ?? undefined,
					message: unit?.errorMessage ?? activity?.errorMessage ?? "Single Save did not finish",
				},
			});
		}
		const nodeId =
			args.target.kind === "saved"
				? args.target.id
				: await asUser.run(async (ctx) => {
						const receipt = await ctx.db
							.query("files_pending_node_publish_receipts")
							.withIndex("by_privateNode", (q) => q.eq("privateNodeId", args.target.id as Id<"files_pending_nodes">))
							.first();
						if (!receipt) throw new Error("Missing single Save receipt");
						return receipt.savedNodeId;
					});
		const node = await asUser.run((ctx) => ctx.db.get("files_nodes", nodeId));
		const sequence = node?.yjsLastSequenceId
			? await asUser.run((ctx) => ctx.db.get("files_yjs_docs_last_sequences", node.yjsLastSequenceId!))
			: null;
		const proposal = await asUser.run((ctx) => ctx.db.get("files_pending_updates", args.pendingUpdateId));
		return Result({
			_yay: {
				target: { kind: "saved" as const, id: nodeId },
				newSequence: sequence?.lastSequence ?? null,
				pendingUpdateRevision: proposal?.revision ?? null,
			},
		});
	} finally {
		if (!hadFakeTimers) vi.useRealTimers();
	}
}

/**
 * Wrap a registered mutation's handler for the rest of the test. convex-test runs a function through
 * its `_handler`, so `wrap` sees each run's ctx and args: it can read metrics inside the transaction
 * or make one run throw. It calls `handler` to run the real code.
 */
export function test_spy_handler(
	registered: unknown,
	wrap: (handler: (ctx: MutationCtx, args: unknown) => Promise<null>, ctx: MutationCtx, args: unknown) => Promise<null>,
) {
	const target = registered as { _handler: (ctx: MutationCtx, args: unknown) => Promise<null> };
	// Keep the previous implementation. The next wrapper replaces the same mutable spy.
	const handler = vi.isMockFunction(target._handler) ? target._handler.getMockImplementation()! : target._handler;
	vi.spyOn(target, "_handler").mockImplementation(async (ctx, args) => await wrap(handler, ctx, args));
}

/**
 * Check, when a Move phase ends, that its ranges were fully handled. Move steps skip a range after an
 * empty probe, and later cleanup drains the same tags, so a wrong probe would not change the end state.
 * - content: no source or pending row of a content is left untagged
 * - content cleanup: no row of a content keeps the cohort tag
 * - owner closure: every row of a parent or prefix range has its owner work
 * The checks are soft: a throw inside the step would make the Move run retry it instead of failing.
 */
export function test_spy_move_ranges() {
	test_spy_handler(advance_cohort, async (handler, ctx, args) => {
		const { cohortId } = args as { cohortId: Id<"files_move_cohorts"> };
		const from = (await ctx.db.get("files_move_cohorts", cohortId))?.workPhase;
		const result = await handler(ctx, args);
		const cohort = (await ctx.db.get("files_move_cohorts", cohortId))!;
		const contents = await ctx.db
			.query("files_move_cohort_content")
			.withIndex("by_cohort_node", (q) => q.eq("cohortId", cohortId))
			.collect();
		const scope = { organizationId: cohort.organizationId, workspaceId: cohort.workspaceId };
		const content_rows = async (
			content: Doc<"files_move_cohort_content">,
			tag: { cohortId: Id<"files_move_cohorts">; view: "before" | "after" } | undefined,
		) => {
			const rows = [];
			for (const table of ["files_text_chunks", "files_plain_text_chunks"] as const) {
				const saved =
					table === "files_text_chunks"
						? await ctx.db
								.query(table)
								.withIndex("by_organization_workspace_fileNode_chunkIndex", (q) =>
									q
										.eq("organizationId", scope.organizationId)
										.eq("workspaceId", scope.workspaceId)
										.eq("fileNodeId", content.nodeId),
								)
								.collect()
						: await ctx.db
								.query(table)
								.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
									q
										.eq("organizationId", scope.organizationId)
										.eq("workspaceId", scope.workspaceId)
										.eq("sourceKind", "committed")
										.eq("fileNodeId", content.nodeId),
								)
								.collect();
				rows.push(
					...saved.filter((row) => row.moveView?.cohortId === tag?.cohortId && row.moveView?.view === tag?.view),
					...(await ctx.db
						.query(table === "files_plain_text_chunks" ? "files_pending_plain_text_chunks" : table)
						.withIndex("by_pendingUpdate_chunkIndex", (q) =>
							q
								.eq("pendingUpdateId", content.pendingUpdateId)
								.eq("moveView.cohortId", tag?.cohortId)
								.eq("moveView.view", tag?.view),
						)
						.collect()),
				);
			}
			rows.push(
				...(await ctx.db
					.query("files_yjs_updates")
					.withIndex("by_organization_workspace_fileNode_sequence", (q) =>
						q
							.eq("organizationId", scope.organizationId)
							.eq("workspaceId", scope.workspaceId)
							.eq("fileNodeId", content.nodeId)
							.eq("moveView.cohortId", tag?.cohortId)
							.eq("moveView.view", tag?.view),
					)
					.collect()),
				...(await ctx.db
					.query("files_metadata_docs")
					.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
						q
							.eq("organizationId", scope.organizationId)
							.eq("workspaceId", scope.workspaceId)
							.eq("sourceKind", "committed")
							.eq("fileNodeId", content.nodeId)
							.eq("moveView.cohortId", tag?.cohortId)
							.eq("moveView.view", tag?.view),
					)
					.collect()),
				...(await ctx.db
					.query("files_pending_metadata_docs")
					.withIndex("by_pendingUpdate_fieldPath", (q) =>
						q
							.eq("pendingUpdateId", content.pendingUpdateId)
							.eq("moveView.cohortId", tag?.cohortId)
							.eq("moveView.view", tag?.view),
					)
					.collect()),
			);
			return rows;
		};
		if (from === "content" && cohort.workPhase === "media")
			for (const content of contents)
				expect
					.soft(await content_rows(content, undefined), "content staging tags every source and pending row")
					.toEqual([]);
		if (
			(from === "finish_content" || from === "abort_content") &&
			(cohort.workPhase === "finish_owners" || cohort.workPhase === "abort_owners")
		)
			for (const content of contents)
				for (const view of ["before", "after"] as const)
					expect
						.soft(await content_rows(content, { cohortId, view }), "content cleanup clears every tagged row")
						.toEqual([]);
		if (from === "owners_closure" && cohort.workPhase === "content") {
			const ranges = await ctx.db
				.query("files_move_work_ranges")
				.withIndex("by_cohort_order", (q) => q.eq("cohortId", cohortId))
				.collect();
			const owners: { userId: Id<"users">; target: files_PendingTarget }[] = [];
			for (const { range } of ranges) {
				if (range.kind === "parent") {
					const { userId, parent } = range;
					const parentId = parent.kind === "root" ? undefined : parent.id;
					for (const row of await ctx.db
						.query("files_pending_nodes")
						.withIndex("by_organization_workspace_user_parent_state_name", (q) =>
							q
								.eq("organizationId", scope.organizationId)
								.eq("workspaceId", scope.workspaceId)
								.eq("userId", userId)
								.eq("parent.kind", parent.kind)
								.eq("parent.id", parentId)
								.eq("state", "active"),
						)
						.collect())
						owners.push({ userId: row.userId, target: { kind: "private", id: row._id } });
					for (const row of await ctx.db
						.query("files_pending_updates")
						.withIndex("by_org_ws_user_pendingMove_destParent_destName", (q) =>
							q
								.eq("organizationId", scope.organizationId)
								.eq("workspaceId", scope.workspaceId)
								.eq("userId", userId)
								.eq("pendingMove.destParent.kind", parent.kind)
								.eq("pendingMove.destParent.id", parentId),
						)
						.collect())
						owners.push({ userId: row.userId, target: row.target });
				} else if (range.kind === "prefix") {
					const { userId, prefix } = range;
					for (const row of await ctx.db
						.query("files_pending_places")
						.withIndex("by_org_ws_user_ownerTreePath", (q) =>
							q
								.eq("organizationId", scope.organizationId)
								.eq("workspaceId", scope.workspaceId)
								.eq("userId", userId)
								.eq("moveView.cohortId", undefined)
								.eq("moveView.view", undefined)
								.gt("ownerTreePath", prefix)
								.lt("ownerTreePath", path_tree_prefix_upper_bound(prefix)),
						)
						.collect())
						owners.push({ userId: row.userId, target: row.target });
				}
			}
			for (const { userId, target } of owners)
				expect
					.soft(
						await ctx.db
							.query("files_move_owner_work")
							.withIndex("by_cohort_owner_target", (q) =>
								q
									.eq("cohortId", cohortId)
									.eq("userId", userId)
									.eq("target.kind", target.kind)
									.eq("target.id", target.id),
							)
							.unique(),
						"owner closure adds every owner in its ranges",
					)
					.not.toBeNull();
		}
		return result;
	});
}

export async function test_get_file_yjs_pointers(t: ReturnType<typeof test_convex>, nodeId: Id<"files_nodes">) {
	return await t.run(async (ctx) => {
		const node = await ctx.db.get("files_nodes", nodeId);
		if (!node?.yjsLastSequenceId || !node.yjsSnapshotId) {
			throw new Error("Expected the test file to have Yjs pointers");
		}
		const head = (await ctx.db.get("files_saved_content_heads", node.contentHeadId!))!;

		return {
			yjsLastSequenceId: node.yjsLastSequenceId,
			yjsSnapshotId: node.yjsSnapshotId,
			logOwnerId: head.yjsContentHeadId!,
		};
	});
}

/**
 * Push one empty Yjs update and return its sequence. A materialization needs a sequence that the
 * snapshot does not cover yet, because a job for a covered sequence does nothing.
 */
export async function test_push_empty_yjs_update(
	t: ReturnType<typeof test_convex>,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		userId: Id<"users">;
		nodeId: Id<"files_nodes">;
	},
) {
	return await t.run(async (ctx) => {
		ctx = { ...ctx, db: files_content_heads_db_wrap(ctx).db };
		const node = (await ctx.db.get("files_nodes", args.nodeId))!;
		const result = await files_db_yjs_push_update(ctx, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			nodeId: args.nodeId,
			expectedYjsLastSequenceId: node.yjsLastSequenceId!,
			update: files_u8_to_array_buffer(new Uint8Array([0, 0])),
			sessionId: "empty-update-test-session",
			userId: args.userId,
			rootKind: node.textKind!,
			materializeImmediately: false,
		});
		if (result._nay) throw new Error(result._nay.message);
		return result._yay.newSequence;
	});
}

export async function test_create_space(
	t: ReturnType<typeof test_convex>,
	owner: { membershipId: Id<"organizations_workspaces_users">; userId: Id<"users"> },
	name: string,
) {
	const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: owner.userId });
	const membershipId = owner.membershipId;
	const created = await asOwner.mutation(api.files_nodes.create_folder_node, {
		membershipId,
		parentId: files_ROOT_ID,
		path: name,
		privateSpace: true,
	});
	if (created._nay) throw new Error(created._nay.message);
	const nodeId = created._yay.nodeId;
	return {
		nodeId,
		async set(userId: Id<"users">, level: "read" | "write" | "manage" | null) {
			const changed = await asOwner.mutation(api.files_sharing.set_space_member, {
				membershipId,
				nodeId,
				userId,
				level,
			});
			if (changed._nay) throw new Error(changed._nay.message);
		},
	};
}

export async function test_create_saved_text_file(
	t: ReturnType<typeof test_convex>,
	args: { membershipId: Id<"organizations_workspaces_users">; path: string; textContent?: string },
) {
	const membership = await t.run((ctx) => ctx.db.get("organizations_workspaces_users", args.membershipId));
	if (!membership) throw new Error("Expected a test membership");
	const scope = {
		organizationId: membership.organizationId,
		workspaceId: membership.workspaceId,
		userId: membership.userId,
	};
	const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: membership.userId });
	const segments = args.path.split("/").slice(1);
	for (let depth = 1; depth <= segments.length; depth++) {
		const kind = depth === segments.length ? "file" : "folder";
		const created = await t.mutation(internal.files_nodes.create_private_node_by_path, {
			...scope,
			path: `/${segments.slice(0, depth).join("/")}`,
			kind,
		});
		if (created._nay) throw new Error(created._nay.message);
		const { target, pendingUpdateId, operationBatchId } = created._yay;
		if (!created._yay.created) {
			// Never accept an existing parent's proposal as part of fixture setup.
			if (kind === "folder" && target.kind === "saved") continue;
			throw new Error(`Expected a new test ${kind}: ${args.path}`);
		}
		if (target.kind !== "private" || !pendingUpdateId) throw new Error("Expected a private test proposal");
		if (kind === "file") {
			if (!operationBatchId) throw new Error("Expected a private text batch");
			for (const role of ["staged", "unstaged"] as const) {
				const staged = await t.mutation(internal.files_pending_updates.stage_file_pending_update_text_input_internal, {
					...scope,
					operationBatchId,
					role,
					text: args.textContent ?? "",
				});
				if (staged._nay) throw new Error(staged._nay.message);
			}
			const ready = await t.action(internal.files_pending_updates.upsert_file_pending_update_internal_action, {
				...scope,
				target,
				pendingUpdateId,
				operationBatchId,
			});
			if (ready._nay) throw new Error(ready._nay.message);
		}
		// Keep new parents as drafts. The file's Save below saves them in the same job, and each
		// extra Save job costs about 100 steps.
		if (kind === "folder") continue;
		const proposal = await t.run((ctx) => ctx.db.get("files_pending_updates", pendingUpdateId));
		if (!proposal) throw new Error("Expected a proposal to save");
		// Publish the exact text at sequence 0.
		const saved = await test_save_file_pending_update(asUser, {
			membershipId: args.membershipId,
			target,
			pendingUpdateId,
			reviewedRevision: proposal.revision,
		});
		if (saved._nay) throw new Error(saved._nay.message);
		if (saved._yay.target.kind !== "saved") throw new Error("Expected a saved test node");
		return saved._yay.target.id;
	}
	throw new Error("Expected a test file path");
}

/**
 * The Convex limits at 75%. Jobs keep 25% free, so with `test_convex({ transactionLimits: this })`
 * any transaction that uses more than 75% of a limit throws, also in scheduled jobs.
 */
export const test_LIMITS_AT_75_PERCENT = {
	bytesRead: 12 * 1024 * 1024,
	bytesWritten: 12 * 1024 * 1024,
	documentsRead: 24_000,
	databaseQueries: 3072,
	documentsWritten: 12_000,
	functionsScheduled: 750,
	scheduledFunctionArgsBytes: 12 * 1024 * 1024,
};

/**
 * A 900 KB Markdown fixture with about 1,500 packed search chunks.
 * `head` goes first, for example frontmatter.
 */
export function test_max_chunks_markdown(head = "") {
	const unit = `x\n\n${"lorem ipsum ".repeat(100)}\n\n`;
	return head + unit.repeat(Math.floor((files_MAX_TEXT_CONTENT_BYTES - head.length) / unit.length));
}

/**
 * Text whose index change is too big for one transaction (`publish_at_once` in `files_index.ts`): it
 * makes 67 text chunks, over the 64 candidates of one step. Put it in a file when a test must stop
 * that file's index run between its paged steps.
 */
export function test_paged_index_text() {
	return "word ".repeat(16_000);
}

/**
 * Custom metadata entries with the same purpose as `test_paged_index_text`: 33 entries make 66
 * metadata docs, over the 64 candidates of one step. Add them to a Properties save whose index run a
 * test stops between its paged steps.
 */
export function test_paged_index_entries() {
	return Array.from({ length: 33 }, (_, index) => ({ key: `paged-${index}`, value: "value" }));
}

const test_max_chunks_by_head = new Map<string, ReturnType<typeof files_chunk_markdown>>();

/**
 * Give a saved text file `test_max_chunks_markdown` as its saved text, and return its chunk count.
 * A real Save of this text is slow in tests, so write the saved docs directly. The chunker alone
 * takes about 20 s for this text, so chunk it once per test file.
 */
export async function test_fill_saved_file_with_max_chunks(
	t: ReturnType<typeof test_convex>,
	nodeId: Id<"files_nodes">,
	head = "",
) {
	let chunking = test_max_chunks_by_head.get(head);
	if (!chunking) {
		chunking = files_chunk_markdown(test_max_chunks_markdown(head));
		test_max_chunks_by_head.set(head, chunking);
	}
	const chunks = await chunking;
	if (chunks._nay) throw new Error(chunks._nay.message);
	const pages = files_chunk_exact_text(test_max_chunks_markdown(head));
	const previousHeadId = await test_run_with_flush(t, async (ctx) => {
		const node = (await ctx.db.get("files_nodes", nodeId))!;
		const scope = { organizationId: node.organizationId, workspaceId: node.workspaceId };
		const previous = (await ctx.db.get("files_saved_content_heads", node.contentHeadId!))!;
		const { _id: _previousId, _creationTime: _previousCreationTime, ...fields } = previous;
		const headId = await ctx.db.insert("files_saved_content_heads", { ...fields, statsId: null });
		await ctx.db.patch("files_nodes", nodeId, { contentHeadId: headId, statsId: null });
		// Start a fresh source owner, then replace its small prefix with the full test chunks.
		await db_replace_file_chunks(ctx, {
			...scope,
			nodeId,
			previousHeadId: previous._id,
			textContent: head,
		});
		const headChunks = await Promise.all([
			ctx.db
				.query("files_text_chunks")
				.withIndex("by_organization_workspace_fileNode_chunkIndex", (q) =>
					q.eq("organizationId", node.organizationId).eq("workspaceId", node.workspaceId).eq("fileNodeId", nodeId),
				)
				.collect(),
			ctx.db
				.query("files_plain_text_chunks")
				.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
					q
						.eq("organizationId", node.organizationId)
						.eq("workspaceId", node.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", nodeId),
				)
				.collect(),
		]);
		for (const doc of headChunks[0]) await ctx.db.delete("files_text_chunks", doc._id);
		for (const doc of headChunks[1]) await ctx.db.delete("files_plain_text_chunks", doc._id);
		return previous._id;
	});
	for (let start = 0; start < chunks._yay.length; start += 100) {
		await test_run_with_flush(t, async (ctx) => {
			const node = (await ctx.db.get("files_nodes", nodeId))!;
			await files_nodes_db_insert_committed_text_chunks(ctx, {
				organizationId: node.organizationId,
				workspaceId: node.workspaceId,
				nodeId,
				archiveOperationId: node.archiveOperationId ?? undefined,
				chunkCount: chunks._yay.length,
				exactPages: start === 0 ? pages : [],
				chunks: chunks._yay.slice(start, start + 100),
			});
		});
	}
	await test_finish_file_index(t, nodeId);
	await t.mutation(internal.files_content_saves.retire, { headId: previousHeadId });
	await t.mutation(internal.files_content_saves.discard, { headId: previousHeadId });
	return chunks._yay.length;
}

/**
 * One page of the agent's `meta search` as `userId`, with the user's drafts: the metadata mode of
 * `files_pending_overlay_list`. Each stream query runs on its own, like in the action.
 */
export async function test_meta_search(
	t: ReturnType<typeof test_convex>,
	args: Pick<Parameters<typeof files_pending_overlay_list>[1], "agentSource" | "organizationId" | "workspaceId"> & {
		userId: Id<"users">;
		plan: files_metadata_SearchPlan;
		folderPath?: string;
	},
) {
	const result = await files_pending_overlay_list({ runQuery: t.query } as unknown as Pick<ActionCtx, "runQuery">, {
		agentSource: args.agentSource,
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
		visibilityUserId: args.userId,
		subject: { kind: "user", userId: args.userId, plugin: null },
		overlayUserId: args.userId,
		folderPath: args.folderPath ?? "/",
		mode: "metadata",
		plan: args.plan,
		order: "asc",
		numItems: 20,
		cursor: null,
	});
	if (result._nay) throw new Error(result._nay.message);
	return result._yay;
}

// #endregion

// #region mocks

export const test_mocks_hardcoded = ((/* iife */) => {
	const organization_id = {
		organization_1: "app_organization_test_1" as Id<"organizations">,
		organization_2: "app_organization_test_2" as Id<"organizations">,
	} as const;

	const workspace_id = {
		workspace_1: "app_workspace_test_1" as Id<"organizations_workspaces">,
		workspace_2: "app_workspace_test_2" as Id<"organizations_workspaces">,
	} as const;

	const membership_id = {
		membership_1: "test_membership" as Id<"organizations_workspaces_users">,
	} as const;

	const user = {
		user_1: {
			id: "user_1",
		},
		user_2: {
			id: "user_2",
		},
	} as const;

	const file_root_generic = {
		parentId: files_ROOT_ID,
	} as const;

	const file_root_1 = {
		name: "file_root_1_name",
		parentId: files_ROOT_ID,
	} as const;

	const file_root_2 = {
		name: "file_root_2_name",
		parentId: files_ROOT_ID,
	} as const;

	const file_root_1_child_1 = {
		name: "file_root_1_child_1_name",
	} as const;

	const file_root_1_child_2 = {
		name: "file_root_1_child_2_name",
	} as const;

	const file_root_1_child_1_deep_1 = {
		name: "file_root_1_child_1_deep_1_name",
	} as const;

	return {
		organization_id,
		workspace_id,
		membership_id,
		user,
		files: {
			file_root_generic,
			file_root_1,
			file_root_2,
			file_root_1_child_1,
			file_root_1_child_2,
			file_root_1_child_1_deep_1,
		},
	} as const;
})();

export const test_mocks = {
	files: ((/* iife */) => {
		const base = () => {
			const updatedAt = faker.date.recent().getTime();
			const name = faker.lorem.words({
				min: 1,
				max: 3,
			});

			return make<ConvexDocUserData<"files_nodes">>({
				organizationId: test_mocks_hardcoded.organization_id.organization_1,
				workspaceId: test_mocks_hardcoded.workspace_id.workspace_1,
				createdBy: test_mocks_hardcoded.user.user_1.id as Id<"users">,
				updatedAt: updatedAt,
				updatedBy: test_mocks_hardcoded.user.user_1.id as Id<"users">,
				parentId: test_mocks_hardcoded.files.file_root_1.parentId,
				name: name,
				sortName: files_sort_text_key(name),
				kind: "folder",
				path: `/${name}`,
				treePath: `/${name}/`,
				pathDepth: 1,
				lowercaseExtension: null,
				contentType: null,
				assetId: null,
				pendingContentVersion: 1,
				contentByteSize: null,
				textKind: null,
				collaborationEnabled: null,
				yjsSnapshotId: null,
				yjsLastSequenceId: null,
				statsId: null,
				contentTooLargeByteSize: null,
				contentShapeMismatchAt: null,
				contentYjsStateTooLargeByteSize: null,
				restrictedScopeNodeId: null,
				isRestrictedScopeRoot: false,
				extendedScopeNodeId: null,
				readOnly: false,
				readOnlyDecisionId: null,
				archiveOperationId: null,
			});
		};

		return {
			base,
		};
	})(),
};

/**
 * Workspace creation schedules a README seed action. Cancel it so test
 * workspaces stay empty and no background action races test assertions.
 */
export async function test_mocks_cancel_pending_home_file_seeds(ctx: MutationCtx) {
	const jobs = await ctx.db.system.query("_scheduled_functions").collect();
	for (const job of jobs) {
		if (job.state.kind === "pending" && job.name.includes("create_home_file")) {
			await ctx.scheduler.cancel(job._id);
		}
	}
}

const test_plan_product_ids: Record<keyof typeof billing_PRODUCTS, string> = {
	Free: "prod_test_free",
	"Pay As You Go": "prod_test_pay_as_you_go",
	Pro: "prod_test_pro",
};

export const test_mocks_fill_db_with = {
	/** A saved file comment for deletion tests, without running the live send door. */
	file_comment: async (
		ctx: MutationCtx,
		args: {
			organizationId: Id<"organizations">;
			workspaceId: Id<"organizations_workspaces">;
			userId: Id<"users">;
			fileNodeId: Id<"files_nodes">;
			body: string;
		},
	) => {
		const { organizationId, workspaceId, userId, fileNodeId, body } = args;
		const now = Date.now();
		const membership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_workspace_user_active", (q) =>
				q.eq("workspaceId", workspaceId).eq("userId", userId).eq("active", true),
			)
			.unique();
		if (!membership) throw new Error("The file-comment fixture needs a workspace membership");
		const channelId = await ctx.db.insert("channels", {
			kind: "file",
			organizationId,
			workspaceId,
			fileNodeId,
			createdBy: userId,
			createdAt: now,
		});
		await ctx.db.insert("channels_activity", {
			channelId,
			organizationId,
			workspaceId,
			lastMainSequence: 0,
			lastChannelSequence: 1,
			lastMainMessageAt: 0,
			lastMessageAt: now,
			memberCount: 1,
		});
		const rootMessageId = await ctx.db.insert("channels_messages", {
			channelId,
			organizationId,
			workspaceId,
			authorUserId: userId,
			authorWorkspaceMembershipId: membership._id,
			channelSequence: 1,
			mainSequence: null,
			threadRootId: null,
			threadSequence: null,
			replyTo: null,
			body,
			mentionUserIds: [],
			mentionWorkspaceMembershipIds: [],
			fileMentionIds: [],
			fileQuotes: [],
			attachments: [],
			hasAttachments: false,
			clientMessageId: crypto.randomUUID(),
			revision: 0,
			editedAt: null,
			deletedAt: null,
			listed: true,
		});
		const threadId = await ctx.db.insert("channels_threads", {
			channelId,
			organizationId,
			workspaceId,
			rootMessageId,
			title: null,
			anchor: null,
			lastReplySequence: 0,
			lastActivitySequence: 1,
			replyCount: 0,
			recentReplierUserIds: [],
			lastActivityAt: now,
			isResolved: false,
			resolvedAt: null,
			resolvedBy: null,
		});
		await Promise.all([
			ctx.db.insert("channels_members", {
				channelId,
				organizationId,
				workspaceId,
				userId,
				workspaceMembershipId: membership._id,
				channelKind: "file",
				level: "member",
				addedBy: null,
				notify: "mentions",
				muted: false,
				deliveryAfterChannelSequence: 0,
				starred: false,
				section: "files",
				hidden: false,
				sidebarArchived: false,
				sidebarName: null,
				sidebarActivityAt: now,
				starredAt: null,
				visibilityRevision: 0,
				countSummaryId: null,
				countGeneration: 0,
				countedMention: false,
				hiddenAtMainSequence: null,
				joinedAt: now,
			}),
			ctx.db.insert("channels_read_states", {
				workspaceMembershipId: membership._id,
				channelId,
				organizationId,
				workspaceId,
				userId,
				readSequence: 0,
				updatedAt: now,
			}),
			ctx.db.insert("channels_thread_followers", {
				workspaceMembershipId: membership._id,
				feedVisible: true,
				countSummaryId: null,
				countGeneration: 0,
				countedUnread: false,
				threadId,
				rootMessageId,
				channelId,
				organizationId,
				workspaceId,
				userId,
				readReplySequence: 0,
				following: true,
				optedOut: false,
				deliveryAfterReplySequence: 0,
				pendingRootMention: false,
				threadLastActivityAt: now,
				followedAt: now,
			}),
			ctx.db.insert("channels_reactions", {
				channelId,
				organizationId,
				workspaceId,
				userId,
				messageId: rootMessageId,
				emoji: "👍",
			}),
			ctx.db.insert("channels_reaction_counts", {
				organizationId,
				workspaceId,
				messageId: rootMessageId,
				emoji: "👍",
				count: 1,
			}),
			ctx.db.insert("channels_inbox", {
				workspaceMembershipId: membership._id,
				retired: false,
				countSummaryId: null,
				countGeneration: 0,
				countedUnread: false,
				recipientUserId: userId,
				organizationId,
				workspaceId,
				channelId,
				messageId: rootMessageId,
				kind: "mention",
				reasons: ["mention"],
				postSequence: null,
				mainSequence: null,
				threadRootId: rootMessageId,
				threadSequence: 0,
				createdAt: now,
			}),
		]);
		return { channelId, rootMessageId };
	},
	/**
	 * Put one user on a plan: a synced Polar product plus the usage snapshot that points at it.
	 * This is what the billing gates read.
	 */
	plan: async (ctx: MutationCtx, args: { userId: Id<"users">; plan: keyof typeof billing_PRODUCTS }) => {
		const productId = test_plan_product_ids[args.plan];
		// Two fixtures in one test may share a plan, and the component rejects a duplicate id.
		const product = await ctx.runQuery(components.polar.lib.getProduct, { id: productId });
		if (!product) {
			await ctx.runMutation(components.polar.lib.createProduct, {
				product: {
					id: productId,
					organizationId: "test_billing_org",
					name: billing_PRODUCTS[args.plan].name,
					description: null,
					isRecurring: true,
					isArchived: false,
					createdAt: "2026-01-01T00:00:00.000Z",
					modifiedAt: null,
					recurringInterval: "month",
					metadata: {},
					prices: [
						{
							id: `${productId}_price`,
							createdAt: "2026-01-01T00:00:00.000Z",
							modifiedAt: null,
							amountType: "fixed",
							isArchived: false,
							productId,
							priceCurrency: "eur",
							priceAmount: 0,
							recurringInterval: "month",
						},
					],
					medias: [],
					benefits: [],
				},
			});
		}

		const subscription = {
			id: `test_subscription_${args.userId}`,
			productId,
			currency: "eur",
			currentPeriodStart: "2026-01-01T00:00:00.000Z",
			currentPeriodEnd: "2026-02-01T00:00:00.000Z",
		};
		const snapshot = await ctx.db
			.query("billing_usage_snapshots")
			.withIndex("by_user", (q) => q.eq("userId", args.userId))
			.first();
		// Called again to move a user between plans mid-test, the way a real upgrade or downgrade does.
		if (snapshot) {
			await ctx.db.patch("billing_usage_snapshots", snapshot._id, { subscription });
			return;
		}

		await ctx.db.insert("billing_usage_snapshots", {
			userId: args.userId,
			polarCustomerId: `test_customer_${args.userId}`,
			subscription,
			meter: {
				id: "meter_press_usage",
				consumedUnits: 0,
				creditedUnits: 100_000,
				balance: 100_000,
				amountDueCents: 0,
			},
			lastSyncedAt: Date.now(),
		});
	},

	membership: async (
		ctx: MutationCtx,
		args?: {
			userId?: Id<"users">;
			organizationName?: string;
			workspaceName?: string;
			/**
			 * The plan the seeded user pays for. Uploads are closed to `Free`, so the fixture pays by
			 * default and a test about files fails on files instead of on billing. Pass `"Free"` to
			 * test a refusal, or `null` for a user with no billing state at all.
			 */
			plan?: keyof typeof billing_PRODUCTS | null;
			/**
			 * A custom organization with no policy doc allows no plugin and no MCP server. Most tests are
			 * not about the policy, so the fixture allows everything. Pass `null` to test the policy.
			 */
			integrationPolicy?: "allow_all" | null;
		},
	) => {
		const now = Date.now();
		const organizationName = args?.organizationName ?? "test-organization";
		const workspaceName = args?.workspaceName ?? "test-workspace";
		const userId =
			args?.userId ??
			(await ctx.db.insert("users", {
				clerkUserId: null,
			}));

		if (args?.plan !== null) {
			await test_mocks_fill_db_with.plan(ctx, { userId, plan: args?.plan ?? "Pay As You Go" });
		}

		await quotas_db_ensure(ctx, {
			quotaName: "extra_organizations",
			userId,
			now,
		});

		await organizations_db_ensure_default_organization_and_workspace_for_user(ctx, {
			userId,
			now,
		});

		const user = await ctx.db.get("users", userId);
		if (!user?.defaultOrganizationId || !user.defaultWorkspaceId) {
			throw new Error("Expected default organization bootstrap to set user defaults");
		}

		if (organizationName === "personal" && workspaceName === "home") {
			const membershipId = await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_workspace_user_active", (q) =>
					q.eq("workspaceId", user.defaultWorkspaceId!).eq("userId", userId),
				)
				.first()
				.then((membership) => membership?._id);
			if (!membershipId) {
				throw new Error("Expected default organization membership after bootstrap");
			}

			await test_mocks_cancel_pending_home_file_seeds(ctx);

			return {
				userId,
				organizationId: user.defaultOrganizationId,
				workspaceId: user.defaultWorkspaceId,
				membershipId,
			} as const;
		}

		const organizationResult = await organizations_db_create(ctx, {
			userId,
			name: organizationName,
			description: "",
			now,
		});
		if (organizationResult._nay) {
			throw new Error(`Failed to seed organization membership: ${organizationResult._nay.message}`);
		}
		if (args?.integrationPolicy !== null) {
			await ctx.db.insert("organizations_integration_policies", {
				organizationId: organizationResult._yay.organizationId,
				plugins: { mode: "allow_all", allowlist: [] },
				mcpServers: { mode: "allow_all", allowlist: [] },
				updatedBy: userId,
				updatedAt: now,
			});
		}

		let workspaceId = organizationResult._yay.defaultWorkspaceId;
		if (workspaceName !== "home") {
			const workspaceResult = await organizations_db_create_workspace(ctx, {
				userId,
				organizationId: organizationResult._yay.organizationId,
				name: workspaceName,
				description: "",
				now,
			});
			if (workspaceResult._nay) {
				throw new Error(`Failed to seed workspace membership: ${workspaceResult._nay.message}`);
			}

			workspaceId = workspaceResult._yay.workspaceId;
		}

		const membershipId = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_workspace_user_active", (q) => q.eq("workspaceId", workspaceId).eq("userId", userId))
			.first()
			.then((membership) => membership?._id);
		if (!membershipId) {
			throw new Error("Expected organization membership after seed setup");
		}

		await test_mocks_cancel_pending_home_file_seeds(ctx);

		return {
			userId,
			organizationId: organizationResult._yay.organizationId,
			workspaceId,
			membershipId,
		} as const;
	},

	plugin_service_account: async (
		ctx: MutationCtx,
		args: {
			organizationId: Id<"organizations">;
			workspaceId: Id<"organizations_workspaces">;
			pluginVersionId: Id<"plugins_versions">;
		},
	) => {
		const version = await ctx.db.get("plugins_versions", args.pluginVersionId);
		if (!version) {
			throw new Error("Expected plugin version");
		}
		const now = Date.now();
		const serviceAccountId = await ctx.db.insert("access_control_service_accounts", {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			name: version.name,
			createdBy: version.createdBy,
			createdAt: now,
			updatedAt: now,
			revokedAt: null,
		});
		await ctx.db.insert("plugins_service_account_bindings", {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			pluginName: version.name,
			publisherUserId: version.createdBy,
			sourceRepositoryUrl: version.sourceRepositoryUrl,
			serviceAccountId,
		});
		return serviceAccountId;
	},

	/**
	 * One member's MCP sign-in for one server. It holds a refresh token and a revocation endpoint, so
	 * deleting it leaves a revocation row.
	 */
	mcp_oauth_grant: async (
		ctx: MutationCtx,
		args: {
			organizationId: Id<"organizations">;
			workspaceId: Id<"organizations_workspaces">;
			userId: Id<"users">;
			target: Doc<"plugins_mcp_oauth_grants">["target"];
			connectedAt?: number;
		},
	) => {
		return await ctx.db.insert("plugins_mcp_oauth_grants", {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			userId: args.userId,
			target: args.target,
			issuer: "https://auth.example.com",
			resource: "https://mcp.example.com/mcp",
			tokenEndpoint: "https://auth.example.com/token",
			revocationEndpoint: "https://auth.example.com/revoke",
			clientId: "client-1",
			clientKind: "cimd",
			tokenEndpointAuthMethod: "none",
			accessToken: null,
			refreshToken: { ciphertext: new ArrayBuffer(8), nonce: new ArrayBuffer(12), keyId: "v1" },
			expiresAt: null,
			scope: "read",
			requestedScopes: ["read"],
			stepUpScope: null,
			connectedAt: args.connectedAt ?? Date.now(),
			status: "connected",
			version: 1,
			leaseId: null,
			leaseUntil: null,
		});
	},

	/**
	 * One member's MCP sign-in that has not come back from the sign-in server yet.
	 */
	mcp_oauth_pending: async (
		ctx: MutationCtx,
		args: {
			organizationId: Id<"organizations">;
			workspaceId: Id<"organizations_workspaces">;
			userId: Id<"users">;
			target: Doc<"plugins_mcp_oauth_pending">["target"];
		},
	) => {
		return await ctx.db.insert("plugins_mcp_oauth_pending", {
			stateHash: faker.string.hexadecimal({ length: 64, prefix: "" }),
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			userId: args.userId,
			target: args.target,
			destinationFingerprint: "sha256:pending",
			serverUrl: "https://mcp.example.com/mcp",
			resource: "https://mcp.example.com/mcp",
			issuer: "https://auth.example.com",
			authorizationEndpoint: "https://auth.example.com/authorize",
			tokenEndpoint: "https://auth.example.com/token",
			revocationEndpoint: null,
			issParameterSupported: true,
			clientId: "client-1",
			clientKind: "cimd",
			tokenEndpointAuthMethod: "none",
			scopes: ["read"],
			codeVerifier: { ciphertext: new ArrayBuffer(8), nonce: new ArrayBuffer(12), keyId: "v1" },
			returnPath: "/",
			expiresAt: Date.now() + 10 * 60 * 1000,
		});
	},

	/**
	 * One MCP tool call in the call ledger.
	 */
	mcp_call: async (
		ctx: MutationCtx,
		args: {
			organizationId: Id<"organizations">;
			workspaceId: Id<"organizations_workspaces">;
			userId: Id<"users">;
			threadId: Id<"ai_chat_threads">;
			target: Doc<"plugins_mcp_calls">["target"];
		},
	) => {
		return await ctx.db.insert("plugins_mcp_calls", {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			userId: args.userId,
			threadId: args.threadId,
			target: args.target,
			toolName: "search",
			startedAt: Date.now(),
			durationMs: 120,
			bytesIn: 64,
			bytesOut: 256,
			outcome: "ok",
		});
	},

	/**
	 * One member's own MCP server, with one secret row per secret name.
	 */
	mcp_custom_server: async (
		ctx: MutationCtx,
		args: {
			organizationId: Id<"organizations">;
			workspaceId: Id<"organizations_workspaces">;
			userId: Id<"users">;
			secretNames?: string[];
		},
	) => {
		const secretNames = args.secretNames ?? [];
		const customServerId = await ctx.db.insert("mcp_custom_servers", {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			userId: args.userId,
			name: "Tracker",
			toolPrefix: "my-tracker",
			url: "https://mcp.example.com/mcp",
			headers: secretNames.map((secretName) => ({
				name: `X-${secretName}`,
				parts: [{ kind: "secret" as const, secretName }],
			})),
			auth: secretNames.length > 0 ? { kind: "headers" } : { kind: "none" },
			destinationFingerprint: "sha256:custom",
			enabled: true,
			lastTest: null,
			failures: 0,
			unhealthyUntil: null,
			updatedAt: Date.now(),
		});
		for (const secretName of secretNames) {
			await ctx.db.insert("mcp_custom_server_secrets", {
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				userId: args.userId,
				customServerId,
				name: secretName,
				value: { ciphertext: new ArrayBuffer(8), nonce: new ArrayBuffer(12), keyId: "v1" },
				updatedAt: Date.now(),
			});
		}
		return customServerId;
	},

	nested_files: async (ctx: MutationCtx) => {
		const membership = await test_mocks_fill_db_with.membership(ctx);
		const createdByUserId = membership.userId;

		/** /root_1 */
		const file_root_1 = await ctx.db.get(
			"files_nodes",
			await ctx.db.insert("files_nodes", {
				...test_mocks.files.base(),
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				createdBy: createdByUserId,
				updatedBy: createdByUserId,
				name: test_mocks_hardcoded.files.file_root_1.name,
				parentId: test_mocks_hardcoded.files.file_root_1.parentId,
				path: `/${test_mocks_hardcoded.files.file_root_1.name}`,
				treePath: `/${test_mocks_hardcoded.files.file_root_1.name}/`,
				pathDepth: 1,
			}),
		);
		if (!file_root_1) throw new Error("file_root_1 not found");

		/** /root_1/child_1 */
		const file_root_1_child_1 = await ctx.db.get(
			"files_nodes",
			await ctx.db.insert("files_nodes", {
				...test_mocks.files.base(),
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				createdBy: createdByUserId,
				updatedBy: createdByUserId,
				name: test_mocks_hardcoded.files.file_root_1_child_1.name,
				parentId: file_root_1._id,
				path: `/${file_root_1.name}/${test_mocks_hardcoded.files.file_root_1_child_1.name}`,
				treePath: `/${file_root_1.name}/${test_mocks_hardcoded.files.file_root_1_child_1.name}/`,
				pathDepth: 2,
			}),
		);
		if (!file_root_1_child_1) throw new Error("file_root_1_child_1 not found");

		/** /root_1/child_1/deep_1 */
		const file_root_1_child_1_deep_1 = await ctx.db.get(
			"files_nodes",
			await ctx.db.insert("files_nodes", {
				...test_mocks.files.base(),
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				createdBy: createdByUserId,
				updatedBy: createdByUserId,
				name: test_mocks_hardcoded.files.file_root_1_child_1_deep_1.name,
				parentId: file_root_1_child_1._id,
				path: `/${file_root_1.name}/${file_root_1_child_1.name}/${test_mocks_hardcoded.files.file_root_1_child_1_deep_1.name}`,
				treePath: `/${file_root_1.name}/${file_root_1_child_1.name}/${test_mocks_hardcoded.files.file_root_1_child_1_deep_1.name}/`,
				pathDepth: 3,
			}),
		);
		if (!file_root_1_child_1_deep_1) throw new Error("file_root_1_child_1_deep_1 not found");

		/** /root_1/child_2 */
		const file_root_1_child_2 = await ctx.db.get(
			"files_nodes",
			await ctx.db.insert("files_nodes", {
				...test_mocks.files.base(),
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				createdBy: createdByUserId,
				updatedBy: createdByUserId,
				name: test_mocks_hardcoded.files.file_root_1_child_2.name,
				parentId: file_root_1._id,
				path: `/${file_root_1.name}/${test_mocks_hardcoded.files.file_root_1_child_2.name}`,
				treePath: `/${file_root_1.name}/${test_mocks_hardcoded.files.file_root_1_child_2.name}/`,
				pathDepth: 2,
			}),
		);
		if (!file_root_1_child_2) throw new Error("file_root_1_child_2 not found");

		/** /root_2 */
		const file_root_2 = await ctx.db.get(
			"files_nodes",
			await ctx.db.insert("files_nodes", {
				...test_mocks.files.base(),
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				createdBy: createdByUserId,
				updatedBy: createdByUserId,
				name: test_mocks_hardcoded.files.file_root_2.name,
				parentId: test_mocks_hardcoded.files.file_root_2.parentId,
				path: `/${test_mocks_hardcoded.files.file_root_2.name}`,
				treePath: `/${test_mocks_hardcoded.files.file_root_2.name}/`,
				pathDepth: 1,
			}),
		);
		if (!file_root_2) throw new Error("file_root_2 not found");

		return {
			userId: createdByUserId,
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			membershipId: membership.membershipId,
			files: {
				file_root_1,
				file_root_1_child_1,
				file_root_1_child_1_deep_1,
				file_root_1_child_2,
				file_root_2,
			},
		} as const;
	},
};

type ConvexDocUserData<T extends TableNames> = Omit<Doc<T>, "_creationTime" | "_id">;

// #endregion

export async function test_rename_node(
	_t: ReturnType<typeof test_convex>,
	asUser: ReturnType<ReturnType<typeof test_convex>["withIdentity"]>,
	args: Omit<FunctionArgs<typeof api.files_nodes.rename_node>, "requestId">,
) {
	const hadFakeTimers = vi.isFakeTimers();
	if (!hadFakeTimers) vi.useFakeTimers();
	try {
		const result = await asUser.mutation(api.files_nodes.rename_node, { ...args, requestId: crypto.randomUUID() });
		if (result._yay) await test_finish_transfer_run(asUser, result._yay.runId);
		return result;
	} finally {
		if (!hadFakeTimers) vi.useRealTimers();
	}
}

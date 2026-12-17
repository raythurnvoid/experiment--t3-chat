// Saved source requests and the shared Move/index publication queue.

import { internal } from "../convex/_generated/api.js";
import type { Doc, Id } from "../convex/_generated/dataModel.js";
import type { MutationCtx } from "../convex/_generated/server.js";
import { should_never_happen } from "../shared/shared-utils.ts";
import { files_saved_content_db_get_head } from "./files-saved-content-head.ts";

type Scope = Pick<Doc<"files_index_states">, "organizationId" | "workspaceId">;
export const files_index_RECOVER_MS = 2 * 60 * 1000;

/**
 * Record work with the source commit. This does not read the workspace publication slot.
 */
export async function files_index_db_request(
	ctx: MutationCtx,
	args: {
		nodeId: Id<"files_nodes">;
		contentChanged?: boolean;
		nativeSave?: { hash: string; assetId: Id<"files_r2_assets">; sameText: boolean };
		previousPublishedHeadId?: Id<"files_saved_content_heads"> | null;
	},
) {
	const node = await ctx.db.get("files_nodes", args.nodeId);
	if (!node) throw should_never_happen("Index request has no saved node", args);
	const organizationId = ctx.db.normalizeId("organizations", node.organizationId);
	const workspaceId = ctx.db.normalizeId("organizations_workspaces", node.workspaceId);
	if (!organizationId || !workspaceId) throw should_never_happen("Index requests require a workspace", args);
	const head = node.kind === "file" ? await files_saved_content_db_get_head(ctx.db, node) : null;
	const state = await ctx.db
		.query("files_index_states")
		.withIndex("by_fileNode", (q) => q.eq("fileNodeId", node._id))
		.unique();
	const contentRevision = (state?.contentRevision ?? 0) + (args.contentChanged === false ? 0 : 1);
	const indexRevision = (state?.requestedRevision ?? 0) + 1;
	const changes = {
		contentRevision,
		nativeSave: args.nativeSave
			? { hash: args.nativeSave.hash, assetId: args.nativeSave.assetId }
			: args.contentChanged === false
				? (state?.nativeSave ?? null)
				: null,
		...(args.nativeSave?.sameText &&
		state?.publishedInputs &&
		state.publishedInputs.contentRevision === state.contentRevision &&
		state.publishedHeadId === head?._id
			? { publishedInputs: { ...state.publishedInputs, contentRevision } }
			: {}),
		requestedRevision: indexRevision,
		requestedHeadId: head?._id ?? null,
		needsRun: !state?.activeRunId && !state?.movePublication,
		nextAttemptAt: Date.now() + files_index_RECOVER_MS,
	};
	if (
		changes.publishedInputs &&
		state &&
		!state.activeRunId &&
		!state.movePublication &&
		state.requestedRevision === state.publishedRevision
	) {
		// The same head is visible and all Properties requests have published.
		await ctx.db.patch("files_index_states", state._id, {
			...changes,
			publishedRevision: indexRevision,
			needsRun: false,
			nextAttemptAt: state.nextAttemptAt,
		});
		return { contentRevision, indexRevision };
	}
	if (args.nativeSave?.sameText && state?.activeRunId && !changes.publishedInputs) {
		const run = await ctx.db.get("files_index_runs", state.activeRunId);
		// The run staged these same bytes. Keep its revision current until it publishes.
		if (
			run?.rebuildText &&
			!run.published &&
			run.contentHeadId === head?._id &&
			run.contentRevision === state.contentRevision
		)
			await ctx.db.patch("files_index_runs", run._id, { contentRevision });
	}
	if (state) await ctx.db.patch("files_index_states", state._id, changes);
	else
		await ctx.db.insert("files_index_states", {
			organizationId,
			workspaceId,
			fileNodeId: node._id,
			...changes,
			// Source replacement passes its previous owner. Metadata-only work keeps the current one.
			publishedRevision: 0,
			publishedInputs: null,
			publishedHeadId: args.previousPublishedHeadId === undefined ? (head?._id ?? null) : args.previousPublishedHeadId,
			activeRunId: null,
			movePublication: null,
		});
	if (!state?.activeRunId) await ctx.scheduler.runAfter(0, internal.files_index.start, { nodeId: node._id });
	return { contentRevision, indexRevision };
}

/**
 * Reserve the accepted index's number before the Move flips. Later Saves get later numbers.
 */
export async function files_index_db_prepare_move(
	ctx: MutationCtx,
	args: Scope & {
		nodeId: Id<"files_nodes">;
		cohortId: Id<"files_move_cohorts">;
		headId: Id<"files_saved_content_heads"> | null;
		contentChanged: boolean;
	},
) {
	const state = await ctx.db
		.query("files_index_states")
		.withIndex("by_fileNode", (q) => q.eq("fileNodeId", args.nodeId))
		.unique();
	if (state?.movePublication?.cohortId === args.cohortId) return;
	if (state?.movePublication) throw should_never_happen("Saved indexes have two Move owners", args);
	const head = await files_saved_content_db_get_head(ctx.db, args.nodeId);
	const contentRevision = (state?.contentRevision ?? 0) + (args.contentChanged ? 1 : 0);
	const indexRevision = (state?.requestedRevision ?? 0) + 1;
	const changes = {
		contentRevision,
		requestedRevision: indexRevision,
		nativeSave: null,
		needsRun: false,
		nextAttemptAt: Date.now() + files_index_RECOVER_MS,
		movePublication: { cohortId: args.cohortId, indexRevision, contentRevision, headId: args.headId },
	};
	if (state) await ctx.db.patch("files_index_states", state._id, changes);
	else
		await ctx.db.insert("files_index_states", {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			fileNodeId: args.nodeId,
			...changes,
			requestedHeadId: head?._id ?? null,
			publishedRevision: 0,
			publishedInputs: null,
			publishedHeadId: head?._id ?? null,
			activeRunId: null,
		});
}

/**
 * The slot still belongs to Move here. Promote its pointer before the next publisher can enter.
 */
export async function files_index_db_finish_move(
	ctx: MutationCtx,
	args: { nodeId: Id<"files_nodes">; cohortId: Id<"files_move_cohorts">; published: boolean },
) {
	const state = await ctx.db
		.query("files_index_states")
		.withIndex("by_fileNode", (q) => q.eq("fileNodeId", args.nodeId))
		.unique();
	const side = state?.movePublication;
	if (!state || side?.cohortId !== args.cohortId) return;
	const head = await files_saved_content_db_get_head(ctx.db, args.nodeId);
	const needsRun = !state.activeRunId && (!args.published || state.requestedRevision > side.indexRevision);
	await ctx.db.patch("files_index_states", state._id, {
		movePublication: null,
		needsRun,
		nextAttemptAt: Date.now() + files_index_RECOVER_MS,
		...(state.requestedRevision === side.indexRevision ? { requestedHeadId: head?._id ?? null } : {}),
		...(args.published
			? { publishedRevision: side.indexRevision, publishedHeadId: side.headId, publishedInputs: null }
			: {}),
	});
	if (args.published)
		for (const headId of new Set([state.publishedHeadId, state.requestedHeadId]))
			if (headId && headId !== side.headId)
				await ctx.scheduler.runAfter(0, internal.files_content_saves.retire, { headId });
	if (needsRun) await ctx.scheduler.runAfter(0, internal.files_index.start, { nodeId: args.nodeId });
}

function ticket_key(owner: Doc<"files_index_tickets">["owner"]) {
	if (owner.kind === "index") return `index:${owner.runId}`;
	if (owner.kind === "transfer") return `transfer:${owner.runId}:${owner.itemId}:${owner.fence}:${owner.attemptFence}`;
	return `review:${owner.runId}:${owner.unitId}:${owner.planEpoch}:${owner.fence}:${owner.attemptFence}`;
}

/**
 * Take a ticket at place `order`, or keep the ticket this owner already has. The queue runs by
 * `order`, then by creation time. Most callers pass `Date.now()`, which is the start time of the
 * transaction, the same clock as `_creationTime`. So the queue keeps the ready order. A later root of a
 * Move passes the place of the Move's first root. Retries keep the same ticket and place in the queue.
 */
export async function files_index_db_ticket(
	ctx: MutationCtx,
	args: Scope & { owner: Doc<"files_index_tickets">["owner"]; order: number },
) {
	const key = ticket_key(args.owner);
	const existing = await ctx.db
		.query("files_index_tickets")
		.withIndex("by_organization_workspace_key", (q) =>
			q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("key", key),
		)
		.unique();
	const ticketId = existing?._id ?? (await ctx.db.insert("files_index_tickets", { ...args, key }));
	const first = await ctx.db
		.query("files_index_tickets")
		.withIndex("by_organization_workspace_order", (q) =>
			q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
		)
		.first();
	return { ticketId, first: first?._id === ticketId };
}

/**
 * Tell a job that waits in the workspace queue whether the queue moved since it last looked.
 *
 * The queue moved when its first ticket changed, or when the job that holds the queue did real work.
 * That job is the one in the workspace slot. When the slot is free, it is the first index run, which
 * takes its turn next. For an index run, real work is a new step. For a Move or Review group it is a
 * new step that did not fail: a failed repair also adds a step, so count steps minus failed repairs in
 * a row. One file or one group can need many steps, and a busy scheduler can run each step minutes
 * late. So a first ticket that stays the same can still be a queue that moves. A holder that keeps
 * failing does not move the queue, so its waiters time out after a whole deadline.
 *
 * A later root of a Move takes its ticket at the Move's old place (`files_transfer_runs.queueOrder`).
 * So its own ticket can be first while a job that came later still holds the slot. Then it waits for
 * that job.
 *
 * Read the slot and its job only when `readStep` is set (the deadline check does this once per
 * deadline), or when the caller's own ticket is first. Every step writes the job, so a poll that reads
 * it each second would lose its write conflicts again and again and stop polling.
 */
export async function files_index_db_queue_moved(
	ctx: MutationCtx,
	args: Scope & {
		ownerRunId: string;
		seen: { ticketId?: Id<"files_index_tickets">; step?: number };
		readStep: boolean;
	},
) {
	const first = await ctx.db
		.query("files_index_tickets")
		.withIndex("by_organization_workspace_order", (q) =>
			q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
		)
		.first();
	const ticketChanged = first?._id !== args.seen.ticketId;
	const ownFirst = first !== null && first.owner.kind !== "index" && first.owner.runId === args.ownerRunId;
	const slot =
		args.readStep || ownFirst
			? await ctx.db
					.query("files_move_workspace_slots")
					.withIndex("by_workspace", (q) =>
						q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
					)
					.unique()
			: null;

	let step = ticketChanged ? undefined : args.seen.step;
	if (args.readStep && first && !ticketChanged) {
		// A Move or Review that is first without the slot has done no work yet.
		if (slot?.cohortId) {
			const cohort = await ctx.db.get("files_move_cohorts", slot.cohortId);
			if (cohort) step = cohort.step - (cohort.repairFailureCount ?? 0);
		} else if (slot && "indexRunId" in slot) {
			const indexSlot = slot as Extract<Doc<"files_move_workspace_slots">, { indexRunId: Id<"files_index_runs"> }>;
			step = (await ctx.db.get("files_index_runs", indexSlot.indexRunId))?.step;
		} else if (first.owner.kind === "index") {
			step = (await ctx.db.get("files_index_runs", first.owner.runId))?.step;
		}
	}

	return {
		moved: ticketChanged || (step !== undefined && step !== args.seen.step),
		// The notice names what the job waits for. With its own ticket first, it waits only for the job in
		// the slot, or for nothing.
		waitingFor: ownFirst
			? slot?.cohortId
				? ("job" as const)
				: slot && "indexRunId" in slot
					? ("index" as const)
					: null
			: first === null
				? null
				: first.owner.kind === "index"
					? ("index" as const)
					: ("job" as const),
		seen: { ticketId: first?._id, step },
	};
}

export async function files_index_db_release_ticket(
	ctx: MutationCtx,
	args: Scope & { owner: Doc<"files_index_tickets">["owner"] },
) {
	const key = ticket_key(args.owner);
	const ticket = await ctx.db
		.query("files_index_tickets")
		.withIndex("by_organization_workspace_key", (q) =>
			q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("key", key),
		)
		.unique();
	if (ticket) await ctx.db.delete("files_index_tickets", ticket._id);

	// Hand the queue to the next job here, in the same transaction. Before, every release scheduled a
	// `wake` job, so a write burst made one extra job per file, and the backlog delayed every other job.
	//
	// A waiting Move or Review can give up its ticket while another job holds the slot. That job hands
	// the queue on when it frees the slot, so do nothing here.
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) => q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId))
		.unique();
	if (slot?.cohortId || (slot && "indexRunId" in slot)) return;
	const first = await ctx.db
		.query("files_index_tickets")
		.withIndex("by_organization_workspace_order", (q) =>
			q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
		)
		.first();
	if (!first) return;
	if (first.owner.kind === "index") {
		const run = await ctx.db.get("files_index_runs", first.owner.runId);
		const job = run?.phase === "ready" && run.scheduledId ? await ctx.db.system.get(run.scheduledId) : null;
		// A parked run has no job, and a run whose job failed needs a new one. Give it its next step, like
		// `schedule` in `files_index.ts`. A run whose job is pending or running moves the queue itself. If
		// the new job fails, `files_index.recover` retries it.
		if (run?.phase === "ready" && job?.state.kind !== "pending" && job?.state.kind !== "inProgress") {
			const scheduledId = await ctx.scheduler.runAfter(0, internal.files_index.advance, {
				runId: run._id,
				step: run.step,
				generation: run.generation,
			});
			await ctx.db.patch("files_index_runs", run._id, {
				scheduledId,
				nextAttemptAt: Date.now() + files_index_RECOVER_MS,
			});
		}
		// A missing run, or a run that is not ready, leaves a stale ticket. `wake` deletes it and wakes the
		// next job.
		if (run?.phase === "ready") return;
	}
	await ctx.scheduler.runAfter(0, internal.files_index.wake, {
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
	});
}

/**
 * Wake the queue for a job that waits behind the first ticket, only when no other job will.
 *
 * The job that holds the slot wakes the queue when it frees the slot. An index run at the front has a
 * job, or gets one from the release before it (`files_index_db_release_ticket`). Its job gives the
 * queue to the next job when it ends. So wake only when the slot is free and a Move or Review is first:
 * that ticket may be stale. If a job or a hand-off is lost, the `files_index.recover` cron wakes every
 * workspace that has a ticket.
 *
 * Before, every parked file woke the queue while the slot was free. During an import of small files
 * that is almost always, so each file scheduled one more `wake` that did nothing.
 */
export async function files_index_db_wake_behind(ctx: MutationCtx, args: Scope) {
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) => q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId))
		.unique();
	if (slot?.cohortId || (slot && "indexRunId" in slot)) return;
	const first = await ctx.db
		.query("files_index_tickets")
		.withIndex("by_organization_workspace_order", (q) =>
			q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
		)
		.first();
	if (!first || first.owner.kind === "index") return;
	await ctx.scheduler.runAfter(0, internal.files_index.wake, {
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
	});
}

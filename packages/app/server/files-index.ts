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

async function get_ticket(ctx: MutationCtx, args: Scope & { owner: Doc<"files_index_tickets">["owner"] }) {
	const key = ticket_key(args.owner);
	return await ctx.db
		.query("files_index_tickets")
		.withIndex("by_organization_workspace_key", (q) =>
			q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("key", key),
		)
		.unique();
}

/**
 * The ticket just before `ticket` in the queue, or null when `ticket` is first.
 *
 * Read only the range between the two tickets, never the first ticket of the queue. During an import,
 * almost every index step publishes a small file and deletes the first ticket. A transaction that read
 * that ticket would lose its write conflict to each of those steps. A Move start runs much longer than
 * one index step, so it lost every retry and could start only when the queue was empty. The range
 * read here changes only when the ticket just before leaves, or when a ticket joins between the two.
 */
async function ticket_before(ctx: MutationCtx, ticket: Doc<"files_index_tickets">) {
	const scope = { organizationId: ticket.organizationId, workspaceId: ticket.workspaceId };
	// Same place: the ticket created just before this one.
	const samePlace = await ctx.db
		.query("files_index_tickets")
		.withIndex("by_organization_workspace_order", (q) =>
			q
				.eq("organizationId", scope.organizationId)
				.eq("workspaceId", scope.workspaceId)
				.eq("order", ticket.order)
				.lt("_creationTime", ticket._creationTime),
		)
		.order("desc")
		.first();
	if (samePlace) return samePlace;
	return await ctx.db
		.query("files_index_tickets")
		.withIndex("by_organization_workspace_order", (q) =>
			q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId).lt("order", ticket.order),
		)
		.order("desc")
		.first();
}

/**
 * Read the ticket of a Move or Review that already joined the queue (`files_index_db_join_queue` in an
 * earlier transaction), and tell whether it is first.
 *
 * `before` is the ticket just before this one (see `ticket_before`). The ticket is first when it is null.
 */
export async function files_index_db_ticket(
	ctx: MutationCtx,
	args: Scope & { owner: Doc<"files_index_tickets">["owner"] },
) {
	const ticket = (await get_ticket(ctx, args))!;
	const before = await ticket_before(ctx, ticket);
	return { ticketId: ticket._id, first: before === null, before };
}

/**
 * Take a ticket for a Move or Review at place `order`, and read nothing else of the queue. Returns the
 * new ticket, or null when this owner already has one.
 *
 * The queue runs by `order`, then by creation time. A first root or unit passes `Date.now()`, which is
 * close to the start of the transaction, like `_creationTime`. A later root of a Move, or a later unit
 * of a Review, passes the place of the first one. Retries keep the same ticket and place.
 *
 * During an import, every written file takes an index ticket at the end of the queue. A new Move ticket
 * also goes to the end. If the Move start then read the ticket just before its own, every index ticket
 * that joined at the same moment landed in that read and broke it. A Move start is a long transaction,
 * so it lost all its retries, and the first click on Move failed. So the caller commits the new ticket
 * alone and looks at the queue in its next transaction. By then the new index tickets come after it.
 */
export async function files_index_db_join_queue(
	ctx: MutationCtx,
	args: Scope & { owner: Doc<"files_index_tickets">["owner"]; order: number },
) {
	if (await get_ticket(ctx, args)) return null;
	return await ctx.db.insert("files_index_tickets", { ...args, key: ticket_key(args.owner) });
}

/**
 * Take the ticket of an index run, or keep the one it has, and tell whether it is first.
 *
 * `admit` calls this in a short `advance` step. Read the first ticket, never the ticket just before
 * (`ticket_before`). During an import each run takes its ticket at the end of the queue. A read of the
 * range just before a new ticket broke on every ticket that another run added at that moment.
 */
export async function files_index_db_index_ticket(ctx: MutationCtx, args: Scope & { runId: Id<"files_index_runs"> }) {
	const owner = { kind: "index" as const, runId: args.runId };
	const scope = { organizationId: args.organizationId, workspaceId: args.workspaceId };
	const ticketId =
		(await get_ticket(ctx, { ...scope, owner }))?._id ??
		(await ctx.db.insert("files_index_tickets", { ...scope, owner, order: Date.now(), key: ticket_key(owner) }));
	const head = await ctx.db
		.query("files_index_tickets")
		.withIndex("by_organization_workspace_order", (q) =>
			q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId),
		)
		.first();
	return { first: head?._id === ticketId };
}

// Trial value for the 2,000-file comparison. Only the cost of parking depends on it.
const INDEX_START_GAP_MS = 2_000;

/**
 * Park behind the newest ticket with an order more than the gap below ours. Most starts in a burst
 * then avoid both the first ticket that each publish deletes and the range where other starts join.
 * Reading either on every start caused repeated conflicts and long scheduler retries.
 *
 * Order comes from the mutation's clock. A slow start can commit later with an earlier order, and
 * the only older ticket can be first. Either can still cause retries. A miss just costs a step:
 * `admit` checks the real first ticket and the slot before it lets any file publish.
 */
export async function files_index_db_queue_index(ctx: MutationCtx, args: Scope & { runId: Id<"files_index_runs"> }) {
	const owner = { kind: "index" as const, runId: args.runId };
	const scope = { organizationId: args.organizationId, workspaceId: args.workspaceId };
	const ticket = await get_ticket(ctx, { ...scope, owner });
	const order = ticket?.order ?? Date.now();
	if (!ticket) await ctx.db.insert("files_index_tickets", { ...scope, owner, order, key: ticket_key(owner) });
	const older = await ctx.db
		.query("files_index_tickets")
		.withIndex("by_organization_workspace_order", (q) =>
			q
				.eq("organizationId", scope.organizationId)
				.eq("workspaceId", scope.workspaceId)
				.lt("order", order - INDEX_START_GAP_MS),
		)
		.order("desc")
		.first();
	return { behindOlder: older !== null };
}

/**
 * Tell a job that waits in the workspace queue whether the queue moved since it last looked.
 *
 * Each poll looks only at the ticket just before the caller's own ticket (`ticket_before` says why it
 * never reads the first ticket). The queue moved when that ticket changed.
 *
 * A long queue can move for a whole deadline while the ticket just before stays the same. So the
 * deadline check (`readStep`) also looks at the first ticket and at the job that holds the queue. That
 * job is the one in the workspace slot. When the slot is free, it is the first index run, which takes
 * its turn next. The queue moved when the first ticket changed, when another job holds the queue, or
 * when the holder did real work. For an index run, real work is a new step. For a Move or Review group
 * it is a new step that did not fail: a failed repair also adds a step, so count steps minus failed
 * repairs in a row. A holder that keeps failing does not move the queue, so its waiters time out after
 * a whole deadline. The first deadline check only records what it saw.
 *
 * The deadline check runs once per deadline, so its reads of the first ticket and of the holder cost
 * little. Every index step writes both. If the check loses its write conflicts during an import, it
 * runs again later. That is late, never wrong: the job does not stop while the check cannot run.
 *
 * Each poll already read the slot in the same transaction (the Move and Review begin, and the Move's
 * check for its own group), so reading it here adds no write conflicts.
 */
export async function files_index_db_queue_moved(
	ctx: MutationCtx,
	args: Scope & {
		owner: Doc<"files_index_tickets">["owner"] | null;
		seen: {
			ticketId?: Id<"files_index_tickets">;
			headId?: Id<"files_index_tickets">;
			holderId?: Id<"files_move_cohorts"> | Id<"files_index_runs">;
			step?: number;
		};
		readStep: boolean;
	},
) {
	const ticket = args.owner ? await get_ticket(ctx, { ...args, owner: args.owner }) : null;
	const before = ticket ? await ticket_before(ctx, ticket) : null;
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) => q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId))
		.unique();

	let { headId, holderId, step } = args.seen;
	if (args.readStep) {
		const first = await ctx.db
			.query("files_index_tickets")
			.withIndex("by_organization_workspace_order", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
			)
			.first();
		headId = first?._id;

		// The job that holds the queue: the job in the slot, or the first index run while the slot is free.
		// A Move or Review that is first without the slot has done no work yet, so it is no holder.
		const indexRunId =
			slot && "indexRunId" in slot
				? (slot as Extract<Doc<"files_move_workspace_slots">, { indexRunId: Id<"files_index_runs"> }>).indexRunId
				: !slot?.cohortId && first?.owner.kind === "index"
					? first.owner.runId
					: undefined;
		holderId = slot?.cohortId ?? indexRunId;
		if (slot?.cohortId) {
			const cohort = await ctx.db.get("files_move_cohorts", slot.cohortId);
			step = cohort ? cohort.step - (cohort.repairFailureCount ?? 0) : undefined;
		} else {
			step = indexRunId ? (await ctx.db.get("files_index_runs", indexRunId))?.step : undefined;
		}
	}

	return {
		moved:
			before?._id !== args.seen.ticketId ||
			headId !== args.seen.headId ||
			holderId !== args.seen.holderId ||
			(step !== undefined && step !== args.seen.step),
		// The notice names the job it waits for: the job in the slot, or else the job of the ticket just
		// before. Its own ticket first and a free slot means it waits for nothing.
		waitingFor: slot?.cohortId
			? ("job" as const)
			: slot && "indexRunId" in slot
				? ("index" as const)
				: before === null
					? null
					: before.owner.kind === "index"
						? ("index" as const)
						: ("job" as const),
		seen: { ticketId: before?._id, headId, holderId, step },
	};
}

export async function files_index_db_release_ticket(
	ctx: MutationCtx,
	args: Scope & { owner: Doc<"files_index_tickets">["owner"] },
) {
	const ticket = await get_ticket(ctx, args);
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
 * Wake the queue for a job that waits behind another ticket, only when no other job will.
 *
 * The job that holds the slot wakes the queue when it frees the slot. An index run at the front has a
 * job, or gets one from the release before it (`files_index_db_release_ticket`). Its job gives the
 * queue to the next job when it ends. So wake only when the slot is free and the ticket `ahead` of the
 * caller is a Move or Review: that ticket may be stale. `ahead` is the ticket just before the caller's
 * own (`ticket_before` says why it never reads the first ticket). An index run never calls this (see
 * `park` in `files_index.ts`). A stale ticket further
 * ahead of a Move is woken when a Move right behind it polls. A parked Review looks only once, when it
 * parks. Otherwise, or if a job or a hand-off is lost, the `files_index.recover` cron wakes every
 * workspace that has a ticket.
 *
 * Do not wake on every park while the slot is free. During an import of small files the slot is almost
 * always free, so each file would schedule one more `wake` that does nothing.
 */
export async function files_index_db_wake_behind(
	ctx: MutationCtx,
	args: Scope & { ahead: Doc<"files_index_tickets"> | null },
) {
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) => q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId))
		.unique();
	if (slot?.cohortId || (slot && "indexRunId" in slot)) return;
	if (!args.ahead || args.ahead.owner.kind === "index") return;
	await ctx.scheduler.runAfter(0, internal.files_index.wake, {
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
	});
}

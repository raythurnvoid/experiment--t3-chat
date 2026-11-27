import { Result } from "common/errors-as-values-utils.ts";
import { v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { internalMutation } from "./functions.ts";
import { should_never_happen } from "../shared/shared-utils.ts";
import { files_check_name_and_path_length } from "../shared/files.ts";
import {
	files_private_storage_db_release,
	files_private_storage_db_release_deleted_resource,
	files_private_storage_db_reserve,
} from "./files_private_storage.ts";
import {
	files_db_cancel_scheduled_function_if_present,
	files_db_expire_pending_update_operation_batch,
	files_db_insert_pending_update,
	files_db_advance_pending_review_version,
	files_db_get_pending_update,
} from "../server/files.ts";
import { files_transfer_db_fence_private_target } from "./files_transfer.ts";
import { files_s9_db_drop_receipt_batch } from "../server/files-s9-draft-receipts.ts";
import {
	files_move_reservations_db_check,
	files_move_reservations_db_check_node_write,
	files_move_reservations_db_note_source,
} from "../server/files-move-reservations.ts";
import {
	files_pending_nodes_db_get_ancestry,
	files_pending_nodes_MAX_PRIVATE_ANCESTORS,
} from "./files_pending_nodes_db.ts";
const MAX_DISCARD_NODES = 256;
const PUBLISH_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A discarded private ID can be the last link from its index docs to their folder.
 * Drain one target range before removing the identity, or while purging its published file.
 * Zero means every range is empty. Otherwise this is the number of docs removed this time.
 */
export async function files_pending_nodes_db_drain_private_index(
	ctx: MutationCtx,
	scope: { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> },
	privateNodeId: Id<"files_pending_nodes">,
) {
	const exact = await ctx.db
		.query("files_text_chunks")
		.withIndex("by_organization_workspace_target_chunkIndex", (q) =>
			q
				.eq("organizationId", scope.organizationId)
				.eq("workspaceId", scope.workspaceId)
				.eq("target.kind", "private")
				.eq("target.id", privateNodeId),
		)
		.take(8);
	for (const page of exact) {
		files_move_reservations_db_note_source(ctx.db, { table: "files_text_chunks", id: page._id, old: page });
		await ctx.db.delete("files_text_chunks", page._id);
	}
	if (exact.length > 0) return exact.length;
	const text = await ctx.db
		.query("files_pending_plain_text_chunks")
		.withIndex("by_organization_workspace_target_chunkIndex", (q) =>
			q
				.eq("organizationId", scope.organizationId)
				.eq("workspaceId", scope.workspaceId)
				.eq("target.kind", "private")
				.eq("target.id", privateNodeId),
		)
		.take(32);
	for (const doc of text) {
		files_move_reservations_db_note_source(ctx.db, { table: "files_pending_plain_text_chunks", id: doc._id, old: doc });
		await ctx.db.delete("files_pending_plain_text_chunks", doc._id);
	}
	if (text.length > 0) return text.length;
	const fields = await ctx.db
		.query("files_pending_metadata_docs")
		.withIndex("by_organization_workspace_target_fieldPath", (q) =>
			q
				.eq("organizationId", scope.organizationId)
				.eq("workspaceId", scope.workspaceId)
				.eq("target.kind", "private")
				.eq("target.id", privateNodeId),
		)
		.take(32);
	for (const doc of fields) {
		files_move_reservations_db_note_source(ctx.db, { table: "files_pending_metadata_docs", id: doc._id, old: doc });
		await ctx.db.delete("files_pending_metadata_docs", doc._id);
	}
	if (fields.length > 0) return fields.length;
	const receipt = await ctx.db
		.query("files_s9_draft_rebuilds")
		.withIndex("by_organization_workspace_target", (q) =>
			q
				.eq("organizationId", scope.organizationId)
				.eq("workspaceId", scope.workspaceId)
				.eq("target.kind", "private")
				.eq("target.id", privateNodeId),
		)
		.first();
	return receipt ? await files_s9_db_drop_receipt_batch(ctx, receipt) : 0;
}

/**
 * Reserve a private identity and its one proposal. The caller checks the current draft path,
 * name, destination access, and policy, then seals content and schedules proposal expiry.
 */
export async function files_pending_nodes_db_create(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		userId: Id<"users">;
		parent: Doc<"files_pending_nodes">["parent"];
		name: string;
		kind: Doc<"files_pending_nodes">["kind"];
		threadId?: Id<"ai_chat_threads">;
		preparation?: Doc<"files_pending_updates">["preparation"];
	},
) {
	if (args.parent.kind === "private") {
		const ancestry = await files_pending_nodes_db_get_ancestry(ctx, { ...args, privateNodeId: args.parent.id });
		if (ancestry._nay) return ancestry;
		if (ancestry._yay.node.kind !== "folder") {
			return Result({ _nay: { name: "not_directory", message: "The destination is not a folder" } });
		}
		if (ancestry._yay.ancestors.length + 1 >= files_pending_nodes_MAX_PRIVATE_ANCESTORS) {
			return Result({ _nay: { name: "too_large", message: "This draft has too many parent folders" } });
		}
	}
	const tooLong = files_check_name_and_path_length({ names: [args.name] });
	if (tooLong._nay) return tooLong;
	const occupant = await ctx.db
		.query("files_pending_nodes")
		.withIndex("by_organization_workspace_user_parent_state_name", (q) =>
			q
				.eq("organizationId", args.organizationId)
				.eq("workspaceId", args.workspaceId)
				.eq("userId", args.userId)
				.eq("parent.kind", args.parent.kind)
				.eq("parent.id", args.parent.kind === "root" ? undefined : args.parent.id)
				.eq("state", "active")
				.eq("name", args.name),
		)
		.first();
	if (occupant) {
		return Result({ _nay: { name: "target_changed", message: "A draft already exists at this path" } });
	}
	const writable = await files_move_reservations_db_check(ctx.db, { parent: args.parent });
	if (writable._nay) return writable;

	const privateNodeId = await ctx.db.insert("files_pending_nodes", {
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
		userId: args.userId,
		kind: args.kind,
		name: args.name,
		parent: args.parent,
		structuralRevision: 1,
		creationGeneration: 1,
		state: "active",
		closedAt: null,
	});
	const reservation = await files_private_storage_db_reserve(ctx, {
		...args,
		resource: { kind: "node", id: privateNodeId },
		byteCount: 0,
	});
	if (reservation._nay) {
		await ctx.db.delete("files_pending_nodes", privateNodeId);
		return reservation;
	}
	const pendingUpdateId = await files_db_insert_pending_update(ctx, {
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
		userId: args.userId,
		target: { kind: "private", id: privateNodeId },
		revision: 1,
		...(args.threadId ? { threadIds: [args.threadId] } : {}),
		...(args.preparation ? { preparation: args.preparation } : {}),
		size: 0,
		updatedAt: Date.now(),
	});
	return Result({ _yay: { privateNodeId, pendingUpdateId } });
}

/**
 * Record identity publication in the same transaction as the saved node and residual proposal.
 * The caller passes docs read and checked in that transaction, after the full review preflight.
 */
export async function files_pending_nodes_db_publish(
	ctx: MutationCtx,
	args: {
		node: Doc<"files_pending_nodes">;
		pendingUpdate: Doc<"files_pending_updates">;
		savedNodeId: Id<"files_nodes">;
	},
) {
	const { node, pendingUpdate } = args;
	if (
		node.state !== "active" ||
		pendingUpdate.target.kind !== "private" ||
		pendingUpdate.target.id !== node._id ||
		pendingUpdate.organizationId !== node.organizationId ||
		pendingUpdate.workspaceId !== node.workspaceId ||
		pendingUpdate.userId !== node.userId ||
		!pendingUpdate.createIntent
	) {
		throw should_never_happen("Invalid private node publication", { privateNodeId: node._id });
	}
	const reservation = await ctx.db
		.query("files_private_storage_reservations")
		.withIndex("by_resource", (q) => q.eq("resource.kind", "node").eq("resource.id", node._id))
		.first();
	if (!reservation || reservation.settlement.kind !== "held") {
		throw should_never_happen("Private node has no storage reservation", { privateNodeId: node._id });
	}

	const now = Date.now();
	let copiedReadOnlyDecisionId: string | undefined;
	let copiedPath: string | undefined;
	if (node.kind === "folder" && pendingUpdate.copiedFrom?.sourceReadOnly) {
		const saved = await ctx.db.get("files_nodes", args.savedNodeId);
		if (!saved?.readOnly || !saved.readOnlyDecisionId)
			throw should_never_happen("Copied folder Read-only changed during publication", { privateNodeId: node._id });
		copiedReadOnlyDecisionId = saved.readOnlyDecisionId;
		copiedPath = saved.path;
	}
	// The receipt below is deleted after a week. Store the same link on the saved node, so an old
	// private link still resolves after that.
	await ctx.db.patch("files_nodes", args.savedNodeId, { publishedFromPrivateNodeId: node._id });
	await ctx.db.insert("files_pending_node_publish_receipts", {
		organizationId: node.organizationId,
		workspaceId: node.workspaceId,
		userId: node.userId,
		privateNodeId: node._id,
		creationGeneration: node.creationGeneration,
		structuralRevision: node.structuralRevision,
		proposalRevision: pendingUpdate.revision,
		savedNodeId: args.savedNodeId,
		copiedReadOnlyDecisionId,
		copiedPath,
		createdAt: now,
	});
	await ctx.db.patch("files_pending_nodes", node._id, {
		state: "published",
		creationGeneration: node.creationGeneration + 1,
		closedAt: now,
	});
	await files_private_storage_db_release(ctx, {
		reservationId: reservation._id,
		settlement: { kind: "saved", savedNodeId: args.savedNodeId, settledAt: now },
	});
}

/**
 * Close a reviewed root before paged Discard cleanup. Descendant reads check this same fence.
 * Keep its storage hold and tombstone until referring work and physical cleanup have settled.
 */
export async function files_pending_nodes_db_fence_discard(args: {
	ctx: MutationCtx;
	node: Doc<"files_pending_nodes">;
	reason?: "discard" | "expired";
	options?: { ancestorAlreadyFenced: true };
}) {
	const { ctx, node, reason = "discard", options } = args;

	if (node.state !== "active") return;
	if (!options?.ancestorAlreadyFenced) await files_db_advance_pending_review_version(ctx, node);
	await ctx.db.patch("files_pending_nodes", node._id, {
		state: "discarded",
		creationGeneration: node.creationGeneration + 1,
		closedAt: Date.now(),
	});
	await files_transfer_db_fence_private_target(ctx, { privateNodeId: node._id, reason });
}

/**
 * Check the complete small Discard unit before closing any private generation.
 */
export async function files_pending_nodes_db_discard(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		userId: Id<"users">;
		privateNodeId: Id<"files_pending_nodes">;
		pendingUpdateId: Id<"files_pending_updates">;
		expectedRevision: number;
		reason?: "expired";
		reviewedProposals?: { pendingUpdateId: Id<"files_pending_updates">; revision: number }[];
	},
) {
	const root = await ctx.db.get("files_pending_nodes", args.privateNodeId);
	if (
		!root ||
		root.organizationId !== args.organizationId ||
		root.workspaceId !== args.workspaceId ||
		root.userId !== args.userId
	) {
		return Result({ _nay: { name: "not_found", message: "Not found" } });
	}
	if (root.state === "discarded") return Result({ _yay: null });
	if (root.state === "published") {
		return Result({ _nay: { name: "target_changed", message: "This draft has already been saved" } });
	}

	const rootProposal = await ctx.db.get("files_pending_updates", args.pendingUpdateId);
	if (
		!rootProposal ||
		rootProposal.userId !== args.userId ||
		rootProposal.target.kind !== "private" ||
		rootProposal.target.id !== root._id ||
		rootProposal.revision !== args.expectedRevision
	) {
		return Result({ _nay: { name: "target_changed", message: "This draft changed. Review it again" } });
	}

	const reviewed = new Map(args.reviewedProposals?.map((proposal) => [proposal.pendingUpdateId, proposal.revision]));
	reviewed.set(rootProposal._id, args.expectedRevision);
	const nodes = [root];

	for (const node of nodes) {
		const proposal = await ctx.db
			.query("files_pending_updates")
			.withIndex("by_organization_workspace_user_target", (q) =>
				q
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId)
					.eq("userId", args.userId)
					.eq("target.kind", "private")
					.eq("target.id", node._id),
			)
			.unique();
		if (!proposal) throw should_never_happen("Active private node has no proposal", { privateNodeId: node._id });

		if (reviewed.has(proposal._id)) {
			if (reviewed.get(proposal._id) !== proposal.revision) {
				return Result({ _nay: { name: "target_changed", message: "A child draft changed. Review it again" } });
			}
		} else if (
			(proposal.createIntent && (proposal.createIntent.kind !== "text" || proposal.content)) ||
			proposal.threadIds?.some((threadId) => !rootProposal.threadIds?.includes(threadId))
		) {
			return Result({
				_nay: { name: "needs_review", message: "Review the child drafts before discarding this folder" },
			});
		}
		const writable = await files_move_reservations_db_check_node_write(ctx.db, {
			target: proposal.target,
			pendingUpdate: proposal,
			membership: true,
		});
		if (writable._nay) return writable;
		// Files cannot own children or destination claims.
		if (node.kind !== "folder") continue;

		const dependent = await ctx.db
			.query("files_pending_updates")
			.withIndex("by_pendingMove_destParent", (q) =>
				q.eq("pendingMove.destParent.kind", "private").eq("pendingMove.destParent.id", node._id),
			)
			.first();
		if (dependent) {
			return Result({
				_nay: { name: "needs_review", message: "Review the moves into this folder before discarding it" },
			});
		}
		const children = await ctx.db
			.query("files_pending_nodes")
			.withIndex("by_organization_workspace_user_parent_state_name", (q) =>
				q
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId)
					.eq("userId", args.userId)
					.eq("parent.kind", "private")
					.eq("parent.id", node._id)
					.eq("state", "active"),
			)
			.take(args.reason === "expired" ? 1 : MAX_DISCARD_NODES - nodes.length + 1);
		// Expiry removes one draft at a time, children first. So one live child keeps every
		// ancestor. Return `needs_review`, because the expiry job already treats it as "try this
		// folder again later".
		if (args.reason === "expired" && children.length > 0) {
			return Result({ _nay: { name: "needs_review", message: "A child draft must expire first" } });
		}
		if (nodes.length + children.length > MAX_DISCARD_NODES) {
			return Result({ _nay: { name: "needs_review", message: "Use bulk Discard to review this larger folder" } });
		}
		nodes.push(...children);
	}

	for (const node of nodes) {
		await files_pending_nodes_db_fence_discard({ ctx, node, reason: args.reason ?? "discard" });
		await files_pending_nodes_db_start_cleanup(ctx, node);
	}
	return Result({ _yay: null });
}

/**
 * How many hidden active children one cleanup run closes before it continues in a new job.
 */
const CLEANUP_ACTIVE_CHILD_BATCH_SIZE = 16;

/**
 * Try again after this delay when the node still has a batch, a state, or a preparing transfer item.
 */
const CLEANUP_RETRY_MS = 60_000;

/**
 * A node waiting only for its children runs again after this delay. The last child to finish wakes
 * it much sooner, so this late run is only a safety net.
 */
const CLEANUP_CHILD_WAIT_MS = 15 * 60 * 1000;

/**
 * A task still in the past after this long means its job failed. The recovery cron starts it again.
 */
const CLEANUP_RECOVERY_MS = 15 * 60 * 1000;

/**
 * How many late tasks one recovery run starts again before it continues in a new transaction.
 */
const CLEANUP_RECOVERY_BATCH_SIZE = 32;

/**
 * Create the cleanup task of a node that was just fenced, with its one job.
 */
export async function files_pending_nodes_db_start_cleanup(ctx: MutationCtx, node: Doc<"files_pending_nodes">) {
	const now = Date.now();
	const scheduledFunctionId = await ctx.scheduler.runAt(now, internal.files_pending_nodes.cleanup_discarded_node, {
		privateNodeId: node._id,
	});
	await ctx.db.insert("files_pending_node_cleanup_tasks", {
		organizationId: node.organizationId,
		workspaceId: node.workspaceId,
		userId: node.userId,
		privateNodeId: node._id,
		nextAttemptAt: now,
		scheduledFunctionId,
	});
}

/**
 * Point the task at a new job that runs at `runAt`. This does not cancel the old job. A caller that
 * moves a task away from a job that may still run must cancel that job itself. A running job must
 * not cancel itself: Convex would then also cancel the job it schedules next.
 */
async function db_schedule_cleanup(args: {
	ctx: MutationCtx;
	task: Doc<"files_pending_node_cleanup_tasks">;
	runAt: number;
}) {
	const { ctx, task, runAt } = args;

	const scheduledFunctionId = await ctx.scheduler.runAt(runAt, internal.files_pending_nodes.cleanup_discarded_node, {
		privateNodeId: task.privateNodeId,
	});
	await ctx.db.patch("files_pending_node_cleanup_tasks", task._id, { nextAttemptAt: runAt, scheduledFunctionId });
}

/**
 * Move a task's job to `runAt` from outside that job, and cancel the job it had before.
 */
async function db_reschedule_cleanup(args: {
	ctx: MutationCtx;
	task: Doc<"files_pending_node_cleanup_tasks">;
	runAt: number;
}) {
	const { ctx, task, runAt } = args;

	await files_db_cancel_scheduled_function_if_present(ctx, task.scheduledFunctionId);
	await db_schedule_cleanup({ ctx, task, runAt });
}

/**
 * Remove one proposal, then wait for its owned payloads and children to finish cleanup.
 */
export const cleanup_discarded_node = internalMutation({
	args: { privateNodeId: v.id("files_pending_nodes") },
	returns: v.null(),
	handler: async (ctx, args) => {
		const now = Date.now();
		const task = await ctx.db
			.query("files_pending_node_cleanup_tasks")
			.withIndex("by_privateNode", (q) => q.eq("privateNodeId", args.privateNodeId))
			.unique();
		// A purge deleted the task, or a newer job now owns it.
		if (!task || task.nextAttemptAt > now) return null;

		const node = await ctx.db.get("files_pending_nodes", task.privateNodeId);
		if (!node) {
			await ctx.db.delete("files_pending_node_cleanup_tasks", task._id);
			return null;
		}
		if (node.state !== "discarded") {
			throw should_never_happen("Private cleanup target is not discarded", { privateNodeId: node._id });
		}
		const target = { kind: "private" as const, id: node._id };
		const pendingUpdate = await files_db_get_pending_update(ctx, { ...node, target });
		const writable = await files_move_reservations_db_check_node_write(ctx.db, {
			target,
			pendingUpdate,
			membership: true,
		});
		if (writable._nay) {
			await db_schedule_cleanup({ ctx, task, runAt: now + CLEANUP_RETRY_MS });
			return null;
		}

		// The approved root fence already hid these children. Closing them is physical cleanup.
		const activeChildren = await ctx.db
			.query("files_pending_nodes")
			.withIndex("by_organization_workspace_user_parent_state_name", (q) =>
				q
					.eq("organizationId", node.organizationId)
					.eq("workspaceId", node.workspaceId)
					.eq("userId", node.userId)
					.eq("parent.kind", "private")
					.eq("parent.id", node._id)
					.eq("state", "active"),
			)
			.take(CLEANUP_ACTIVE_CHILD_BATCH_SIZE);

		for (const child of activeChildren) {
			await files_pending_nodes_db_fence_discard({
				ctx,
				node: child,
				reason: "discard",
				options: { ancestorAlreadyFenced: true },
			});
			await files_pending_nodes_db_start_cleanup(ctx, child);
		}

		await ctx.runMutation(internal.files_pending_updates.remove_fenced_private_pending_update, {
			privateNodeId: node._id,
		});
		if (await files_pending_nodes_db_drain_private_index(ctx, node, node._id)) {
			await db_schedule_cleanup({ ctx, task, runAt: now });
			return null;
		}

		const batches = await ctx.db
			.query("files_pending_update_operation_batches")
			.withIndex("by_organization_workspace_user_target", (q) =>
				q
					.eq("organizationId", node.organizationId)
					.eq("workspaceId", node.workspaceId)
					.eq("userId", node.userId)
					.eq("target.kind", "private")
					.eq("target.id", node._id),
			)
			.take(1);
		if (batches[0] && batches[0].expiresAt !== 0) {
			await files_db_expire_pending_update_operation_batch(ctx, { operationBatchId: batches[0]._id });
		}

		const state = await ctx.db
			.query("files_pending_update_yjs_states")
			.withIndex("by_organization_workspace_target", (q) =>
				q
					.eq("organizationId", node.organizationId)
					.eq("workspaceId", node.workspaceId)
					.eq("target.kind", "private")
					.eq("target.id", node._id),
			)
			// A sealed transfer capture owns its bytes even after the source draft is gone.
			.filter((q) => q.neq(q.field("owner.kind"), "transfer_capture"))
			.first();
		const transferItem = await ctx.db
			.query("files_transfer_items")
			.withIndex("by_preparation_privateNode", (q) => q.eq("preparation.privateNodeId", node._id))
			.first();
		const child = await ctx.db
			.query("files_pending_nodes")
			.withIndex("by_organization_workspace_user_parent_state_name", (q) =>
				q
					.eq("organizationId", node.organizationId)
					.eq("workspaceId", node.workspaceId)
					.eq("userId", node.userId)
					.eq("parent.kind", "private")
					.eq("parent.id", node._id)
					.eq("state", "discarded"),
			)
			.first();

		// More hidden children may be left, so close the next group at once.
		if (activeChildren.length === CLEANUP_ACTIVE_CHILD_BATCH_SIZE) {
			await db_schedule_cleanup({ ctx, task, runAt: now });
			return null;
		}
		// Nothing wakes this task when a batch, a state, or a transfer item goes away, so poll.
		if (batches.length > 0 || state || transferItem?.workId) {
			await db_schedule_cleanup({ ctx, task, runAt: now + CLEANUP_RETRY_MS });
			return null;
		}
		// The last child to finish wakes this task below, so only a safety-net run is needed.
		if (child) {
			await db_schedule_cleanup({ ctx, task, runAt: now + CLEANUP_CHILD_WAIT_MS });
			return null;
		}

		await ctx.db.delete("files_pending_nodes", node._id);
		await files_private_storage_db_release_deleted_resource(ctx, { kind: "node", id: node._id });
		await ctx.db.delete("files_pending_node_cleanup_tasks", task._id);

		// Wake the parent when its last discarded child is gone. Otherwise a deep folder chain would
		// wait one safety-net delay per level.
		if (node.parent.kind === "private") {
			const parentId = node.parent.id;
			const sibling = await ctx.db
				.query("files_pending_nodes")
				.withIndex("by_organization_workspace_user_parent_state_name", (q) =>
					q
						.eq("organizationId", node.organizationId)
						.eq("workspaceId", node.workspaceId)
						.eq("userId", node.userId)
						.eq("parent.kind", "private")
						.eq("parent.id", parentId)
						.eq("state", "discarded"),
				)
				.first();
			const parentTask = sibling
				? null
				: await ctx.db
						.query("files_pending_node_cleanup_tasks")
						.withIndex("by_privateNode", (q) => q.eq("privateNodeId", parentId))
						.unique();
			if (parentTask && parentTask.nextAttemptAt > now)
				await db_reschedule_cleanup({ ctx, task: parentTask, runAt: now });
		}
		return null;
	},
});

/**
 * 15-minute cron. A task that is still in the past long after its time means its job failed or never
 * ran. Cancel that job and start a new one now.
 */
export const recover_discarded_node_cleanup = internalMutation({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		const now = Date.now();
		const tasks = await ctx.db
			.query("files_pending_node_cleanup_tasks")
			.withIndex("by_nextAttemptAt", (q) => q.lt("nextAttemptAt", now - CLEANUP_RECOVERY_MS))
			.take(CLEANUP_RECOVERY_BATCH_SIZE);
		for (const task of tasks) await db_reschedule_cleanup({ ctx, task, runAt: now });
		if (tasks.length === CLEANUP_RECOVERY_BATCH_SIZE)
			await ctx.scheduler.runAfter(0, internal.files_pending_nodes.recover_discarded_node_cleanup, {});
		return null;
	},
});

/**
 * Keep identity links while durable work still names the old private target.
 */
export const cleanup_published_nodes = internalMutation({
	args: { cursor: v.optional(paginationOptsValidator.fields.cursor) },
	returns: v.null(),
	handler: async (ctx, args) => {
		const page = await ctx.db
			.query("files_pending_nodes")
			.withIndex("by_state_closedAt", (q) =>
				q.eq("state", "published").lte("closedAt", Date.now() - PUBLISH_RECEIPT_RETENTION_MS),
			)
			.paginate({ cursor: args.cursor ?? null, numItems: 32 });

		for (const node of page.page) {
			const references = await Promise.all([
				ctx.db
					.query("files_pending_nodes")
					.withIndex("by_organization_workspace_user_parent_state_name", (q) =>
						q
							.eq("organizationId", node.organizationId)
							.eq("workspaceId", node.workspaceId)
							.eq("userId", node.userId)
							.eq("parent.kind", "private")
							.eq("parent.id", node._id),
					)
					.first(),
				ctx.db
					.query("files_pending_updates")
					.withIndex("by_target", (q) => q.eq("target.kind", "private").eq("target.id", node._id))
					.first(),
				ctx.db
					.query("files_pending_updates")
					.withIndex("by_pendingMove_destParent", (q) =>
						q.eq("pendingMove.destParent.kind", "private").eq("pendingMove.destParent.id", node._id),
					)
					.first(),
				ctx.db
					.query("files_pending_updates")
					.withIndex("by_copiedFrom_target", (q) =>
						q.eq("copiedFrom.target.kind", "private").eq("copiedFrom.target.id", node._id),
					)
					.first(),
				// Retired sets still need the alias until their dependencies are drained.
				ctx.db
					.query("files_media_dependencies")
					.withIndex("by_target", (q) => q.eq("dependency.target.kind", "private").eq("dependency.target.id", node._id))
					.first(),
				ctx.db
					.query("files_pending_update_operation_batches")
					.withIndex("by_organization_workspace_user_target", (q) =>
						q
							.eq("organizationId", node.organizationId)
							.eq("workspaceId", node.workspaceId)
							.eq("userId", node.userId)
							.eq("target.kind", "private")
							.eq("target.id", node._id),
					)
					.first(),
				ctx.db
					.query("files_pending_update_yjs_states")
					.withIndex("by_organization_workspace_target", (q) =>
						q
							.eq("organizationId", node.organizationId)
							.eq("workspaceId", node.workspaceId)
							.eq("target.kind", "private")
							.eq("target.id", node._id),
					)
					.first(),
				ctx.db
					.query("files_pending_update_run_items")
					.withIndex("by_target", (q) => q.eq("target.kind", "private").eq("target.id", node._id))
					.first(),
				ctx.db
					.query("files_transfer_items")
					.withIndex("by_source", (q) => q.eq("source.kind", "private").eq("source.id", node._id))
					.first(),
				ctx.db
					.query("files_transfer_items")
					.withIndex("by_sourceParent", (q) => q.eq("sourceParent.kind", "private").eq("sourceParent.id", node._id))
					.first(),
				ctx.db
					.query("files_transfer_items")
					.withIndex("by_outputTarget", (q) => q.eq("outputTarget.kind", "private").eq("outputTarget.id", node._id))
					.first(),
				ctx.db
					.query("files_transfer_items")
					.withIndex("by_preparation_privateNode", (q) => q.eq("preparation.privateNodeId", node._id))
					.first(),
				ctx.db
					.query("files_transfer_runs")
					.withIndex("by_targetParent", (q) => q.eq("targetParent.kind", "private").eq("targetParent.id", node._id))
					.first(),
				ctx.db
					.query("files_transfer_runs")
					.withIndex("by_preparedParent", (q) =>
						q.eq("preparedParent.kind", "private").eq("preparedParent.id", node._id),
					)
					.first(),
				// Several shells can share one folder; any live shell keeps the node.
				ctx.db
					.query("ai_chat_bash_shells")
					.withIndex("by_cwdTarget", (q) => q.eq("cwdTarget.kind", "private").eq("cwdTarget.id", node._id))
					.first(),
			]);
			if (references.some((reference) => reference !== null)) continue;

			const receipt = await ctx.db
				.query("files_pending_node_publish_receipts")
				.withIndex("by_privateNode", (q) => q.eq("privateNodeId", node._id))
				.unique();
			if (!receipt) throw should_never_happen("Published private node has no receipt", { privateNodeId: node._id });

			await ctx.db.delete("files_pending_node_publish_receipts", receipt._id);
			await ctx.db.delete("files_pending_nodes", node._id);
		}

		if (!page.isDone)
			await ctx.scheduler.runAfter(0, internal.files_pending_nodes.cleanup_published_nodes, {
				cursor: page.continueCursor,
			});

		return null;
	},
});

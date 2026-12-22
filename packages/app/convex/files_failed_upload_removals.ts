// No production code starts this worker yet. The callers and the recovery cron must switch together.
import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { internalMutation } from "./functions.ts";
import { files_pending_updates_db_discard_saved } from "./files_pending_updates.ts";
import { files_metadata_maps_db_read } from "../server/files-metadata-maps.ts";
import {
	files_move_reservations_db_check_node_write,
	files_move_reservations_db_find_blocker,
} from "../server/files-move-reservations.ts";
import {
	files_pending_overlay_db_schedule_removed_upload,
	files_pending_overlay_db_sync_list_key,
} from "../server/files-pending-overlay.ts";

type Removal = Doc<"files_failed_upload_removals">;
const RETRY_MS = 30_000;
const RECOVER_MS = 5 * 60_000;

async function cancel_pending(ctx: MutationCtx, task: Removal) {
	// A duplicate delivery can find the next step already queued. Never cancel a running job.
	const id = task.scheduledFunctionId;
	if (id && (await ctx.db.system.get("_scheduled_functions", id))?.state.kind === "pending")
		await ctx.scheduler.cancel(id);
}

async function schedule(ctx: MutationCtx, task: Removal, delay: number, attempts = 0) {
	const nextAttemptAt = Date.now() + delay;
	const scheduledFunctionId = await ctx.scheduler.runAt(nextAttemptAt, internal.files_failed_upload_removals.advance, {
		removalId: task._id,
	});
	await ctx.db.patch("files_failed_upload_removals", task._id, { nextAttemptAt, scheduledFunctionId, attempts });
}

async function drain_lists(
	ctx: MutationCtx,
	task: Removal,
	userId: Id<"users">,
	pendingUpdateId: Id<"files_pending_updates">,
) {
	const { organizationId, workspaceId } = task;
	const rows = await ctx.db
		.query("files_pending_list_rows")
		.withIndex("by_pendingUpdate", (q) => q.eq("pendingUpdateId", pendingUpdateId))
		.take(8);
	for (const row of rows) {
		if (row.organizationId !== organizationId || row.workspaceId !== workspaceId || row.userId !== userId)
			throw new Error("Wrong owner for removed upload list");
		if (row.moveView) return "wait";
		await ctx.db.delete("files_pending_list_rows", row._id);
		await files_pending_overlay_db_sync_list_key(ctx.db, { organizationId, workspaceId, userId, listKey: row.listKey });
	}
	return rows.length ? "more" : "empty";
}

async function drain_proposal(ctx: MutationCtx, task: Removal, proposal: Doc<"files_pending_updates">) {
	const { organizationId, workspaceId, nodeId } = task;
	const { userId, _id: pendingUpdateId } = proposal;
	if (proposal.organizationId !== organizationId || proposal.workspaceId !== workspaceId)
		throw new Error("Wrong workspace for removed upload proposal");

	// Review can be waiting on an overlay repair. Leave those jobs free to finish while we wait.
	for (const status of ["queued", "running", "awaiting_input", "stopping"] as const) {
		const activity = await ctx.db
			.query("activities")
			.withIndex("by_user_workspace_source_kind_status", (q) =>
				q
					.eq("userId", userId)
					.eq("workspaceId", workspaceId)
					.eq("source.kind", "files_pending_update_run")
					.eq("status", status),
			)
			.first();
		if (activity) return "wait";
	}
	const writable = await files_move_reservations_db_check_node_write(ctx.db, {
		target: proposal.target,
		pendingUpdate: proposal,
		membership: true,
	});
	if (writable._nay) return "wait";
	const list = await drain_lists(ctx, task, userId, pendingUpdateId);
	if (list !== "empty") return list;

	// Normal Discard collects the remaining fields. Empty that range first, including stale revisions.
	const fields = await ctx.db
		.query("files_pending_metadata_docs")
		.withIndex("by_pendingUpdate", (q) => q.eq("pendingUpdateId", pendingUpdateId))
		.take(4);
	for (const field of fields) {
		if (
			field.organizationId !== organizationId ||
			field.workspaceId !== workspaceId ||
			field.userId !== userId ||
			field.target.id !== nodeId
		)
			throw new Error("Wrong owner for removed upload field");
		if (field.moveView) return "wait";
		await ctx.db.delete("files_pending_metadata_docs", field._id);
	}
	if (fields.length) return "more";

	// One canonical header for each of base, staged and unstaged. Pages stay with the state sweeper.
	const states = await ctx.db
		.query("files_pending_update_yjs_states")
		.withIndex("by_owner_pendingUpdate", (q) => q.eq("owner.pendingUpdateId", pendingUpdateId))
		.take(4);
	if (
		states.length > 3 ||
		states.some(
			(s) =>
				s.organizationId !== organizationId ||
				s.workspaceId !== workspaceId ||
				s.userId !== userId ||
				s.target.id !== nodeId,
		)
	)
		throw new Error("Unexpected state for removed upload proposal");
	if (proposal.pendingReplacement) {
		const asset = await ctx.db.get("files_r2_assets", proposal.pendingReplacement.assetId);
		if (asset && (asset.organizationId !== organizationId || asset.workspaceId !== workspaceId))
			throw new Error("Wrong workspace for replacement asset");
	}
	const discarded = await files_pending_updates_db_discard_saved(ctx, proposal);
	return discarded._nay ? "wait" : "more";
}

async function tenant_owns_cleanup(ctx: MutationCtx, task: Removal, recovering = false) {
	const { organizationId, workspaceId } = task;
	const workspace = await ctx.db.get("organizations_workspaces", workspaceId);
	// Delete workspace removes the workspace now and queues its content for later.
	const queued =
		!workspace &&
		(await ctx.db
			.query("data_deletion_requests")
			.withIndex("by_organization_workspace_scope", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("scope", "workspace"),
			)
			.first());
	if (
		!queued &&
		(workspace?.organizationId !== organizationId || !(await ctx.db.get("organizations", organizationId)))
	) {
		if (!recovering) throw new Error("Missing tenant for removed upload");
		// Keep the evidence. A broken record must not block recovery of the rest of the page.
		console.error("Missing tenant for removed upload", task._id);
		await ctx.db.patch("files_failed_upload_removals", task._id, { nextAttemptAt: Date.now() + RECOVER_MS });
		return true;
	}
	if (workspace && workspace.pluginDataPurgeStartedAt === undefined) return false;
	await ctx.db.patch("files_failed_upload_removals", task._id, {
		nextAttemptAt: undefined,
		scheduledFunctionId: undefined,
	});
	return true;
}

async function step(ctx: MutationCtx, task: Removal) {
	const { organizationId, workspaceId, nodeId } = task;
	if ((await ctx.db.get("files_nodes", nodeId)) || (await ctx.db.get("files_r2_assets", task.assetId)))
		throw new Error("Upload removal is not complete");
	// Each service target creates its own file. A retry or a settled upload still owns it.
	const service = await ctx.db
		.query("plugin_service_storage_targets")
		.withIndex("by_node", (q) => q.eq("nodeId", nodeId))
		.unique();
	if (
		service &&
		(service.organizationId !== organizationId || service.workspaceId !== workspaceId || service.state !== "released")
	)
		throw new Error("Service still owns this upload");

	// The slot covers both Move views and the owner's pinned Review clock. Never wait on overlay jobs.
	if (await files_move_reservations_db_find_blocker(ctx.db, { wholeWorkspace: task })) return "wait";
	if (
		await ctx.db
			.query("files_pending_holds")
			.withIndex("by_target_role", (q) => q.eq("target.kind", "saved").eq("target.id", nodeId))
			.first()
	)
		return "wait";
	for (const state of ["preparing", "ready"] as const)
		if (
			await ctx.db
				.query("files_content_save_requests")
				.withIndex("by_fileNode_state", (q) => q.eq("fileNodeId", nodeId).eq("progress.state", state))
				.first()
		)
			return "wait";
	const proposal = await ctx.db
		.query("files_pending_updates")
		.withIndex("by_target", (q) => q.eq("target.kind", "saved").eq("target.id", nodeId))
		.first();
	if (proposal) return await drain_proposal(ctx, task, proposal);
	const orphan = await ctx.db
		.query("files_failed_upload_lists")
		.withIndex("by_organization_workspace_node", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("nodeId", nodeId),
		)
		.first();
	if (orphan) {
		if (await ctx.db.get("files_pending_updates", orphan.pendingUpdateId)) throw new Error("List still has a proposal");
		const list = await drain_lists(ctx, task, orphan.userId, orphan.pendingUpdateId);
		if (list !== "empty") return list;
		await ctx.db.delete("files_failed_upload_lists", orphan._id);
		return "more";
	}

	// The index worker owns tagged rows, its ticket and retirement of the old content heads.
	const state = await ctx.db
		.query("files_index_states")
		.withIndex("by_fileNode", (q) => q.eq("fileNodeId", nodeId))
		.unique();
	if (state) {
		if (state.organizationId !== organizationId || state.workspaceId !== workspaceId)
			throw new Error("Wrong index tenant");
		if (state.activeRunId || state.movePublication) return "wait";
		await ctx.runMutation(internal.files_index.start, { nodeId });
		return "more";
	}
	if (
		await ctx.db
			.query("files_index_runs")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", nodeId))
			.first()
	)
		return "wait";

	const grants = await ctx.db
		.query("access_control_permission_grants")
		.withIndex("by_organization_workspace_resource_user_permission", (q) =>
			q
				.eq("organizationId", organizationId)
				.eq("workspaceId", workspaceId)
				.eq("resourceKind", "file")
				.eq("resourceId", nodeId),
		)
		.take(8);
	for (const grant of grants) await ctx.db.delete("access_control_permission_grants", grant._id);
	if (grants.length) return "more";
	const sequences = await ctx.db
		.query("files_pending_updates_last_sequence_saved")
		.withIndex("by_organization_workspace_fileNode_user", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("fileNodeId", nodeId),
		)
		.take(8);
	for (const row of sequences) await ctx.db.delete("files_pending_updates_last_sequence_saved", row._id);
	if (sequences.length) return "more";
	const map = await files_metadata_maps_db_read(ctx.db, { kind: "saved", id: nodeId });
	if (map) {
		if (map.organizationId !== organizationId || map.workspaceId !== workspaceId)
			throw new Error("Wrong metadata tenant");
		await ctx.db.delete("files_metadata_maps", map._id);
		return "more";
	}

	// Recheck all six shrinking ranges before dropping proof. Never seek past a tagged row.
	const pendingFields = await ctx.db
		.query("files_pending_metadata_docs")
		.withIndex("by_organization_workspace_target_fieldPath", (q) =>
			q
				.eq("organizationId", organizationId)
				.eq("workspaceId", workspaceId)
				.eq("target.kind", "saved")
				.eq("target.id", nodeId),
		)
		.take(4);
	for (const row of pendingFields) {
		if (row.moveView) return "wait";
		await ctx.db.delete("files_pending_metadata_docs", row._id);
	}
	if (pendingFields.length) return "more";
	const pendingText = await ctx.db
		.query("files_pending_plain_text_chunks")
		.withIndex("by_organization_workspace_target_chunkIndex", (q) =>
			q
				.eq("organizationId", organizationId)
				.eq("workspaceId", workspaceId)
				.eq("target.kind", "saved")
				.eq("target.id", nodeId),
		)
		.take(4);
	for (const row of pendingText) {
		if (row.moveView) return "wait";
		await ctx.db.delete("files_pending_plain_text_chunks", row._id);
	}
	if (pendingText.length) return "more";
	const pendingExact = await ctx.db
		.query("files_text_chunks")
		.withIndex("by_organization_workspace_target_chunkIndex", (q) =>
			q
				.eq("organizationId", organizationId)
				.eq("workspaceId", workspaceId)
				.eq("target.kind", "saved")
				.eq("target.id", nodeId),
		)
		.take(4);
	for (const row of pendingExact) {
		if (row.moveView) return "wait";
		await ctx.db.delete("files_text_chunks", row._id);
	}
	if (pendingExact.length) return "more";
	const exact = await ctx.db
		.query("files_text_chunks")
		.withIndex("by_organization_workspace_fileNode_chunkIndex", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("fileNodeId", nodeId),
		)
		.take(4);
	for (const row of exact) {
		if (row.moveView) return "wait";
		await ctx.db.delete("files_text_chunks", row._id);
	}
	if (exact.length) return "more";
	const plain = await ctx.db
		.query("files_plain_text_chunks")
		.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
			q
				.eq("organizationId", organizationId)
				.eq("workspaceId", workspaceId)
				.eq("sourceKind", "committed")
				.eq("fileNodeId", nodeId),
		)
		.take(4);
	for (const row of plain) {
		if (row.moveView) return "wait";
		await ctx.db.delete("files_plain_text_chunks", row._id);
	}
	if (plain.length) return "more";
	const fields = await ctx.db
		.query("files_metadata_docs")
		.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
			q
				.eq("organizationId", organizationId)
				.eq("workspaceId", workspaceId)
				.eq("sourceKind", "committed")
				.eq("fileNodeId", nodeId),
		)
		.take(4);
	for (const row of fields) {
		if (row.moveView) return "wait";
		await ctx.db.delete("files_metadata_docs", row._id);
	}
	if (fields.length) return "more";
	await files_pending_overlay_db_schedule_removed_upload(ctx, task);
	return "done";
}

export const advance = internalMutation({
	args: { removalId: v.id("files_failed_upload_removals") },
	returns: v.null(),
	handler: async (ctx, { removalId }) => {
		const task = await ctx.db.get("files_failed_upload_removals", removalId);
		if (!task || task.nextAttemptAt === undefined || task.nextAttemptAt > Date.now()) return null;
		await cancel_pending(ctx, task);
		if (await tenant_owns_cleanup(ctx, task)) return null;
		const result = await step(ctx, task);
		if (result === "done") await ctx.db.delete("files_failed_upload_removals", removalId);
		else await schedule(ctx, task, result === "wait" ? RETRY_MS : 0);
		return null;
	},
});

export const recover = internalMutation({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		const overdue = await ctx.db
			.query("files_failed_upload_removals")
			.withIndex("by_nextAttemptAt", (q) => q.gte("nextAttemptAt", 0).lte("nextAttemptAt", Date.now() - RECOVER_MS))
			.take(8);
		for (const task of overdue) {
			await cancel_pending(ctx, task);
			if (await tenant_owns_cleanup(ctx, task, true)) continue;
			const attempts = (task.attempts ?? 0) + 1;
			if (attempts >= 3) console.error("Repeated failed upload cleanup retries", task._id, attempts);
			await schedule(ctx, task, attempts > 1 ? RETRY_MS * Math.min(attempts, 10) : 0, attempts);
		}
		return null;
	},
});

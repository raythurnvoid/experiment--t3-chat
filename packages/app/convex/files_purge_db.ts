// Delete permanently: the per-node steps of a purge run (`files_archive_runs` kind "purge"). A node is
// drained in small steps, one family of docs at a time, and its doc goes last, only when nothing is
// left under it. The run owns the walk; this module owns what one node holds.
import { Workpool } from "@convex-dev/workpool";
import { components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { access_control_db_resolve_trash_entry_area } from "./access_control.ts";
import { channels_notifications_db_delete_source } from "../server/channels-notifications.ts";
import { channels_LIMITS } from "../shared/channels.ts";
import { files_media_validation_db_advance_version } from "./files_media_validation.ts";
import { cancel_file_content_materialization, files_nodes_db_handoff_yjs_cleanup_task } from "./files_nodes.ts";
import { files_pending_nodes_db_discard, files_pending_nodes_db_drain_private_index } from "./files_pending_nodes.ts";
import { files_pending_updates_db_discard_saved } from "./files_pending_updates.ts";
import { files_share_links_db_delete_for_node } from "./files_share_links_db.ts";
import { files_updated_by_db_delete_for_node } from "./files_updated_by.ts";
import { quotas_db_ensure } from "./quotas.ts";
import { r2_create_asset_key, r2_enqueue_object_deletion_job, r2_PUT_MAY_ARRIVE_MARGIN_MS } from "./r2_assets.ts";
import { files_content_retention_db_uses_asset } from "../server/files-content-retention.ts";
import {
	files_move_reservations_db_check_node_write,
	files_move_reservations_db_note_source,
} from "../server/files-move-reservations.ts";
import {
	files_s9_db_delete_proposal_receipt_batch,
	files_s9_db_drop_receipt_batch,
} from "../server/files-s9-draft-receipts.ts";
import { files_trash_entries_db_set_area } from "../server/files-trash-entries.ts";

/**
 * How many docs of one family one drain call deletes.
 */
const DRAIN_BATCH_SIZE = 64;

/**
 * Exact text bodies, Yjs updates and snapshots can be large.
 */
const DRAIN_LARGE_BATCH_SIZE = 8;

/**
 * Workspace purges and this module both cancel upload conversion before an asset doc goes.
 */
const files_upload_conversion_workpool = new Workpool(components.files_upload_conversion_workpool, {
	maxParallelism: 1,
	retryActionsByDefault: true,
	defaultRetryBehavior: {
		initialBackoffMs: 60 * 1000,
		base: 1.2,
		maxAttempts: Number.POSITIVE_INFINITY,
	} as const,
});

/**
 * Delete one asset for good: stop its upload conversion, queue the delete of its R2 file, and give
 * back the bytes it added to `stored_file_bytes`. Call it in the transaction that deletes the last
 * doc that points at the asset. The asset doc goes in the same transaction, so its bytes can never
 * come back twice.
 *
 * An asset that live content, a Move or another node still uses is kept. Its owner deletes it later.
 */
export async function files_purge_db_delete_asset(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		assetId: Id<"files_r2_assets">;
	},
) {
	const { organizationId, workspaceId } = args;
	const asset = await ctx.db.get("files_r2_assets", args.assetId);
	if (!asset || asset.organizationId !== organizationId || asset.workspaceId !== workspaceId) return;

	const [usedByContent, claim, node] = await Promise.all([
		files_content_retention_db_uses_asset(ctx.db, asset._id),
		ctx.db
			.query("files_move_asset_claims")
			.withIndex("by_asset", (q) => q.eq("assetId", asset._id))
			.first(),
		ctx.db
			.query("files_nodes")
			.withIndex("by_organization_workspace_asset", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("assetId", asset._id),
			)
			.first(),
	]);
	if (usedByContent || claim || node) return;

	if (asset.processingWorkId) {
		await files_upload_conversion_workpool.cancel(ctx, asset.processingWorkId);
	}
	const now = Date.now();
	await r2_enqueue_object_deletion_job(ctx, {
		organizationId,
		workspaceId,
		r2Key: asset.r2Key ?? r2_create_asset_key({ organizationId, workspaceId, assetId: asset._id }),
		reason: "permanent_delete",
		// A signed URL can create the object again after an early delete.
		putMayArriveUntil:
			asset.kind === "upload" || asset.uploadUrlExpiresAt !== undefined || asset.unfinalizedExpiresAt !== undefined
				? (asset.uploadUrlExpiresAt ?? asset.unfinalizedExpiresAt ?? now) + r2_PUT_MAY_ARRIVE_MARGIN_MS
				: undefined,
	});

	if (asset.storedFileBytes) {
		const quotaId = await quotas_db_ensure(ctx, { quotaName: "stored_file_bytes", organizationId, workspaceId, now });
		const quota = (await ctx.db.get("quotas", quotaId))!;
		await ctx.db.patch("quotas", quotaId, {
			usedCount: Math.max(0, quota.usedCount - asset.storedFileBytes),
			updatedAt: now,
		});
	}
	await ctx.db.delete("files_r2_assets", asset._id);
}

/**
 * Do one small step of deleting one archived node for good. Call it again until it answers
 * `deleted`, `busy` or `not_empty`. Each call deletes one batch of one family of docs, so a file
 * with a long history finishes over several calls.
 *
 * - `more`: something was deleted. Call again.
 * - `busy`: other work still uses the node. Nothing more was deleted. Try again later.
 * - `not_empty`: the folder still has a child. Nothing was changed, and the run keeps the folder.
 * - `deleted`: the node doc and everything in it are gone.
 *
 * The first call that passes the busy checks sets `purgeRunId`. From then on no write can land on
 * the node (`files_nodes_db_require_writable`), so the families below can only shrink. That call or a
 * later one may still answer `busy`. Then the run must call again later and must not keep the node.
 *
 * A `purgeRunId` of another run is left by a job that ended, or set by a second purge that reached
 * the same older Trash item through its folder. Each family below only deletes docs, so this run
 * takes the node over, and the run that finds the node gone counts it as skipped.
 */
export async function files_purge_db_drain_node_batch(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		node: Doc<"files_nodes">;
		runId: Id<"files_archive_runs">;
		privateIndexWalk?: Doc<"files_subtree_op_nodes">["privateIndexWalk"];
	},
) {
	const { organizationId, workspaceId, node, runId } = args;
	const nodeId = node._id;

	// A folder goes only after everything inside it, and the purge run deletes the children first. So a
	// child that is still here was kept. Check this before any write, so a kept folder keeps its grants
	// and stays writable. Drafts that move live files into the folder are not children. They stay, and
	// saving one answers "Not found" once the folder is gone.
	if (node.kind === "folder") {
		const child = await ctx.db
			.query("files_nodes")
			.withIndex("by_organization_workspace_parent_name", (q) =>
				q
					.eq("organizationId", organizationId)
					.eq("workspaceId", workspaceId)
					.eq("moveCohortId", undefined)
					.eq("parentId", nodeId),
			)
			.first();
		if (child) return { kind: "not_empty" as const };
	}

	// Busy: a Move, a transfer, an API save or a plugin upload is still working on the node. These
	// end on their own, so the run tries the node again later.
	const [moveWrite, hold, savingRequest, pendingStorageTarget] = await Promise.all([
		files_move_reservations_db_check_node_write(ctx.db, {
			target: { kind: "saved", id: nodeId },
			pendingUpdate: null,
			membership: true,
		}),
		ctx.db
			.query("files_pending_holds")
			.withIndex("by_target_role", (q) => q.eq("target.kind", "saved").eq("target.id", nodeId))
			.first(),
		// A file has few save requests: only API saves make them, and each one expires.
		ctx.db
			.query("files_content_save_requests")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", nodeId))
			.filter((q) => q.or(q.eq(q.field("progress.state"), "preparing"), q.eq(q.field("progress.state"), "ready")))
			.first(),
		// A plugin upload makes one target per node it writes.
		ctx.db
			.query("plugin_service_storage_targets")
			.withIndex("by_node", (q) => q.eq("nodeId", nodeId))
			.filter((q) => q.eq(q.field("state"), "pending"))
			.first(),
	]);
	if (node.moveCohortId || moveWrite._nay || hold || savingRequest || pendingStorageTarget) {
		return { kind: "busy" as const };
	}

	if (node.purgeRunId !== runId) {
		await ctx.db.patch("files_nodes", nodeId, { purgeRunId: runId });
	}

	// Cancel an unpublished reader, even if its action failed before it could advance.
	// Keep exact pages until the index worker finishes its own cleanup.
	const indexState = await ctx.db
		.query("files_index_states")
		.withIndex("by_fileNode", (q) => q.eq("fileNodeId", nodeId))
		.unique();
	if (indexState?.activeRunId) {
		const run = await ctx.db.get("files_index_runs", indexState.activeRunId);
		if (run && !run.aborting && !run.published)
			await ctx.runMutation(internal.files_index.advance, {
				runId: run._id,
				step: run.step,
				generation: run.generation,
			});
		return { kind: "busy" as const };
	}

	// Include ended consents. This node cannot accept new ones after the purge starts.
	const pluginConsents = await ctx.db
		.query("plugins_file_consents")
		.withIndex("by_rootNode_open", (q) => q.eq("rootNodeId", nodeId))
		.take(DRAIN_BATCH_SIZE);
	for (const consent of pluginConsents) await ctx.db.delete("plugins_file_consents", consent._id);
	if (pluginConsents.length > 0) return { kind: "more" as const };

	// Items of older deletes can still list in this restricted folder's area, after their live folder
	// moved out of it. Move their entries to the area the folder lists in, so they still list there.
	// They keep their pointer at this folder, so they stay closed (`access_control_db_resolve_live_restricted_scope`).
	if (node.kind === "folder") {
		const moved = await files_trash_entries_db_set_area(ctx, {
			organizationId,
			workspaceId,
			from: nodeId,
			to: await access_control_db_resolve_trash_entry_area(ctx, node),
			limit: DRAIN_BATCH_SIZE,
		});
		if (moved > 0) return { kind: "more" as const };
	}

	// Drafts on the node, of every user. Discard releases their replacement files and Yjs states.
	// Temporary, capture and retired Yjs states stay with their owners, which expire or clean them
	// up on their own, like after `files_nodes_db_hard_delete_node`.
	const pendingUpdate = await ctx.db
		.query("files_pending_updates")
		.withIndex("by_target", (q) => q.eq("target.kind", "saved").eq("target.id", nodeId))
		.first();
	if (pendingUpdate) {
		if (await files_s9_db_delete_proposal_receipt_batch(ctx, pendingUpdate._id)) return { kind: "more" as const };
		const discarded = await files_pending_updates_db_discard_saved(ctx, pendingUpdate);
		return { kind: discarded._nay ? ("busy" as const) : ("more" as const) };
	}

	// New files and folders that someone drafted inside the folder. Discard one leaf at a time, like
	// draft expiry does, so the children of a drafted folder go first.
	if (node.kind === "folder") {
		const childOf = (parent: Doc<"files_pending_updates">["target"], state: "active" | "discarded") =>
			ctx.db
				.query("files_pending_nodes")
				.withIndex("by_org_ws_parent_state_name", (q) =>
					q
						.eq("organizationId", organizationId)
						.eq("workspaceId", workspaceId)
						.eq("parent.kind", parent.kind)
						.eq("parent.id", parent.id)
						.eq("state", state),
				)
				.first();
		const savedParent = { kind: "saved" as const, id: nodeId };
		const privateParent = node.publishedFromPrivateNodeId
			? { kind: "private" as const, id: node.publishedFromPrivateNodeId }
			: null;
		let draft = (await childOf(savedParent, "active")) ?? (privateParent && (await childOf(privateParent, "active")));
		// The path length limit bounds the depth.
		while (draft?.kind === "folder") {
			const parent: Doc<"files_pending_nodes"> = draft;
			const child = await ctx.db
				.query("files_pending_nodes")
				.withIndex("by_organization_workspace_user_parent_state_name", (q) =>
					q
						.eq("organizationId", organizationId)
						.eq("workspaceId", workspaceId)
						.eq("userId", parent.userId)
						.eq("parent.kind", "private")
						.eq("parent.id", parent._id)
						.eq("state", "active"),
				)
				.first();
			if (!child) break;
			draft = child;
		}
		if (draft) {
			const leaf = draft;
			const proposal = await ctx.db
				.query("files_pending_updates")
				.withIndex("by_target", (q) => q.eq("target.kind", "private").eq("target.id", leaf._id))
				.first();
			if (!proposal) return { kind: "busy" as const };
			if (await files_s9_db_delete_proposal_receipt_batch(ctx, proposal._id)) return { kind: "more" as const };
			const discarded = await files_pending_nodes_db_discard(ctx, {
				organizationId,
				workspaceId,
				userId: leaf.userId,
				privateNodeId: leaf._id,
				pendingUpdateId: proposal._id,
				expectedRevision: proposal.revision,
				reason: "expired",
			});
			return { kind: discarded._nay ? ("busy" as const) : ("more" as const) };
		}
		if (args.privateIndexWalk?.length) return { kind: "private_children" as const };
		if (
			!args.privateIndexWalk &&
			((await childOf(savedParent, "discarded")) || (privateParent && (await childOf(privateParent, "discarded"))))
		)
			return { kind: "private_children" as const };
	}

	if (
		node.publishedFromPrivateNodeId &&
		(await files_pending_nodes_db_drain_private_index(ctx, args, node.publishedFromPrivateNodeId))
	)
		return { kind: "more" as const };

	const lastSequences = await ctx.db
		.query("files_pending_updates_last_sequence_saved")
		.withIndex("by_organization_workspace_fileNode_user", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("fileNodeId", nodeId),
		)
		.take(DRAIN_BATCH_SIZE);
	for (const doc of lastSequences) await ctx.db.delete("files_pending_updates_last_sequence_saved", doc._id);
	if (lastSequences.length > 0) return { kind: "more" as const };

	// A full metadata map is large, so delete it alone.
	const metadataMap = await ctx.db
		.query("files_metadata_maps")
		.withIndex("by_owner", (q) => q.eq("owner.kind", "saved").eq("owner.id", nodeId))
		.first();
	if (metadataMap) {
		files_move_reservations_db_note_source(ctx.db, {
			table: "files_metadata_maps",
			id: metadataMap._id,
			old: { organizationId, workspaceId, owner: metadataMap.owner },
		});
		await ctx.db.delete("files_metadata_maps", metadataMap._id);
		return { kind: "more" as const };
	}

	// Saved rows use the node index. Draft rows of the node use the target index.
	const [metadataDocs, metadataTargetDocs, plainTextChunks, plainTextTargetChunks, textChunks, textTargetChunks] =
		await Promise.all([
			ctx.db
				.query("files_metadata_docs")
				.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
					q
						.eq("organizationId", organizationId)
						.eq("workspaceId", workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", nodeId),
				)
				.take(DRAIN_BATCH_SIZE),
			ctx.db
				.query("files_pending_metadata_docs")
				.withIndex("by_organization_workspace_target_fieldPath", (q) =>
					q
						.eq("organizationId", organizationId)
						.eq("workspaceId", workspaceId)
						.eq("target.kind", "saved")
						.eq("target.id", nodeId),
				)
				.take(DRAIN_BATCH_SIZE),
			ctx.db
				.query("files_plain_text_chunks")
				.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
					q
						.eq("organizationId", organizationId)
						.eq("workspaceId", workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", nodeId),
				)
				.take(DRAIN_BATCH_SIZE),
			ctx.db
				.query("files_pending_plain_text_chunks")
				.withIndex("by_organization_workspace_target_chunkIndex", (q) =>
					q
						.eq("organizationId", organizationId)
						.eq("workspaceId", workspaceId)
						.eq("target.kind", "saved")
						.eq("target.id", nodeId),
				)
				.take(DRAIN_BATCH_SIZE),
			ctx.db
				.query("files_text_chunks")
				.withIndex("by_organization_workspace_fileNode_chunkIndex", (q) =>
					q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("fileNodeId", nodeId),
				)
				.take(DRAIN_LARGE_BATCH_SIZE),
			ctx.db
				.query("files_text_chunks")
				.withIndex("by_organization_workspace_target_chunkIndex", (q) =>
					q
						.eq("organizationId", organizationId)
						.eq("workspaceId", workspaceId)
						.eq("target.kind", "saved")
						.eq("target.id", nodeId),
				)
				.take(DRAIN_LARGE_BATCH_SIZE),
		]);
	// Exact chunks can still appear in both ranges.

	const textChunkIds = new Set([...textChunks, ...textTargetChunks].map((doc) => doc._id));
	for (const doc of metadataDocs) await ctx.db.delete("files_metadata_docs", doc._id);
	for (const doc of metadataTargetDocs) await ctx.db.delete("files_pending_metadata_docs", doc._id);
	for (const doc of plainTextChunks) await ctx.db.delete("files_plain_text_chunks", doc._id);
	for (const doc of plainTextTargetChunks) await ctx.db.delete("files_pending_plain_text_chunks", doc._id);
	for (const id of textChunkIds) await ctx.db.delete("files_text_chunks", id);
	if (
		metadataDocs.length +
			metadataTargetDocs.length +
			plainTextChunks.length +
			plainTextTargetChunks.length +
			textChunkIds.size >
		0
	)
		return { kind: "more" as const };

	const yjsUpdates = await ctx.db
		.query("files_yjs_updates")
		.withIndex("by_organization_workspace_fileNode_sequence", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("fileNodeId", nodeId),
		)
		.take(DRAIN_LARGE_BATCH_SIZE);
	for (const doc of yjsUpdates) await ctx.db.delete("files_yjs_updates", doc._id);
	if (yjsUpdates.length > 0) return { kind: "more" as const };

	// The file's heads still use some snapshot assets, so `files_purge_db_delete_asset` keeps them
	// here. The last call below deletes them after it retires the heads.
	const [yjsSnapshots, versionSnapshots, yjsCleanupTasks] = await Promise.all([
		ctx.db
			.query("files_yjs_snapshots")
			.withIndex("by_organization_workspace_fileNode_sequence", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("fileNodeId", nodeId),
			)
			.take(DRAIN_LARGE_BATCH_SIZE),
		ctx.db
			.query("files_snapshots")
			.withIndex("by_organization_workspace_fileNode_archivedAt", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("fileNodeId", nodeId),
			)
			.take(DRAIN_LARGE_BATCH_SIZE),
		ctx.db
			.query("files_yjs_cleanup_tasks")
			.withIndex("by_organization_workspace_fileNode_historyPending", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("fileNodeId", nodeId),
			)
			.take(DRAIN_LARGE_BATCH_SIZE),
	]);
	for (const doc of yjsSnapshots) {
		await ctx.db.delete("files_yjs_snapshots", doc._id);
		await files_purge_db_delete_asset(ctx, { organizationId, workspaceId, assetId: doc.assetId });
	}
	for (const doc of versionSnapshots) {
		await ctx.db.delete("files_snapshots", doc._id);
		await files_purge_db_delete_asset(ctx, { organizationId, workspaceId, assetId: doc.assetId });
	}
	// The handoff gives the late-upload deadline to the R2 delete job before the asset doc goes.
	for (const task of yjsCleanupTasks) {
		await files_nodes_db_handoff_yjs_cleanup_task(ctx, task);
		await files_purge_db_delete_asset(ctx, { organizationId, workspaceId, assetId: task.supersededYjsAssetId });
	}
	if (yjsSnapshots.length + versionSnapshots.length + yjsCleanupTasks.length > 0) return { kind: "more" as const };

	const [yjsLastSequences, fileStats, folderSorts, shareGrants, saveRequests] = await Promise.all([
		ctx.db
			.query("files_yjs_docs_last_sequences")
			.withIndex("by_organization_workspace_fileNode", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("fileNodeId", nodeId),
			)
			.take(DRAIN_BATCH_SIZE),
		ctx.db
			.query("file_stats")
			.withIndex("by_organization_workspace_fileNode", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("fileNodeId", nodeId),
			)
			.take(DRAIN_BATCH_SIZE),
		ctx.db
			.query("files_folder_sorts")
			.withIndex("by_organization_workspace_folder", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("folderId", nodeId),
			)
			.take(DRAIN_BATCH_SIZE),
		ctx.db
			.query("access_control_permission_grants")
			.withIndex("by_organization_workspace_resource_user_permission", (q) =>
				q
					.eq("organizationId", organizationId)
					.eq("workspaceId", workspaceId)
					.eq("resourceKind", "file")
					.eq("resourceId", String(nodeId)),
			)
			.take(DRAIN_BATCH_SIZE),
		// The busy check above found no preparing or ready request, so these have all finished.
		ctx.db
			.query("files_content_save_requests")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", nodeId))
			.take(DRAIN_BATCH_SIZE),
	]);
	await Promise.all([
		...yjsLastSequences.map((doc) => ctx.db.delete("files_yjs_docs_last_sequences", doc._id)),
		...fileStats.map((doc) => ctx.db.delete("file_stats", doc._id)),
		...folderSorts.map((doc) => ctx.db.delete("files_folder_sorts", doc._id)),
		...shareGrants.map((doc) => ctx.db.delete("access_control_permission_grants", doc._id)),
		...saveRequests.map((doc) => ctx.db.delete("files_content_save_requests", doc._id)),
	]);
	if (yjsLastSequences.length + fileStats.length + folderSorts.length + shareGrants.length + saveRequests.length > 0) {
		return { kind: "more" as const };
	}

	// A prior Discard may have queued cleanup after removing this node's proposal.
	const receipt = await ctx.db
		.query("files_s9_draft_rebuilds")
		.withIndex("by_organization_workspace_target", (q) =>
			q
				.eq("organizationId", organizationId)
				.eq("workspaceId", workspaceId)
				.eq("target.kind", "saved")
				.eq("target.id", nodeId),
		)
		.first();
	if (receipt) {
		await files_s9_db_drop_receipt_batch(ctx, receipt);
		return { kind: "more" as const };
	}
	// The file's comment channel, with its messages, threads and uploads.
	const channel = await ctx.db
		.query("channels")
		.withIndex("by_organization_workspace_fileNode", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("fileNodeId", nodeId),
		)
		.first();
	if (channel) {
		await channels_db_purge_channel_batch(ctx, { channel, batchSize: DRAIN_BATCH_SIZE });
		return { kind: "more" as const };
	}

	// Last call: the small one-per-node docs, then the node.
	await files_share_links_db_delete_for_node(ctx, { organizationId, workspaceId, nodeId });
	await files_updated_by_db_delete_for_node(ctx, { nodeId });
	await cancel_file_content_materialization(ctx, { nodeId });
	// A file has only a few heads: old ones retire soon after each save, and discard deletes them.
	const heads = await ctx.db
		.query("files_saved_content_heads")
		.withIndex("by_fileNode", (q) => q.eq("fileNodeId", nodeId))
		.collect();

	// Deleting the node also deletes its current head (`server/files-content-heads.ts`).
	await ctx.db.delete("files_nodes", nodeId);
	// An old head can still hold an earlier version's assets, and the current head's live Yjs log can
	// belong to an old head. Once the node is gone, nothing retires them. So retire them here, like
	// `files_content_saves.retire`, and their discard deletes them. Their assets can then go below.
	for (const head of heads) {
		if (head._id === node.contentHeadId) continue;
		if (!head.retired) await ctx.db.patch("files_saved_content_heads", head._id, { retired: true, ready: false });
		await ctx.scheduler.runAfter(0, internal.files_content_saves.discard, { headId: head._id });
	}
	const assetIds = new Set([node.assetId, ...heads.flatMap((head) => [head.assetId, head.snapshotAssetId])]);
	for (const assetId of assetIds) {
		if (assetId) await files_purge_db_delete_asset(ctx, { organizationId, workspaceId, assetId });
	}
	// A pinned media check must not publish a link to the deleted node.
	await files_media_validation_db_advance_version(ctx, { organizationId, workspaceId });

	return { kind: "deleted" as const };
}

/**
 * Delete permanently: delete one file channel and everything in it, children before parents, in
 * the same order as the workspace purge. Each call deletes about `batchSize` docs of one table.
 * The call that finds nothing left deletes the channel doc and returns `done: true`.
 */
export async function channels_db_purge_channel_batch(
	ctx: MutationCtx,
	args: { channel: Doc<"channels">; batchSize: number },
) {
	const { channel, batchSize } = args;
	const { organizationId, workspaceId } = channel;

	for (const table of [
		"channels_reactions",
		"channels_inbox",
		"channels_thread_followers",
		"channels_uploads",
	] as const) {
		const rows = await ctx.db
			.query(table)
			.withIndex("by_channel", (q) => q.eq("channelId", channel._id))
			.take(batchSize);
		if (rows.length) {
			for (const row of rows) {
				if ("countedUnread" in row) await channels_notifications_db_delete_source(ctx, row);
				else {
					await ctx.db.delete(table, row._id);
					// Delete the upload's R2 file and give back its bytes in the same transaction.
					if ("assetId" in row)
						await files_purge_db_delete_asset(ctx, { organizationId, workspaceId, assetId: row.assetId });
				}
			}
			return { done: false };
		}
	}

	const threads = await ctx.db
		.query("channels_threads")
		.withIndex("by_channel_lastActivityAt", (q) => q.eq("channelId", channel._id))
		.take(batchSize);
	if (threads.length) {
		await Promise.all(threads.map((thread) => ctx.db.delete("channels_threads", thread._id)));
		return { done: false };
	}

	const messages = await ctx.db
		.query("channels_messages")
		.withIndex("by_channel_listed", (q) => q.eq("channelId", channel._id))
		.take(batchSize);
	if (messages.length) {
		let deleted = 0;
		for (const message of messages) {
			if (deleted >= batchSize) break;
			// Reaction counts have no channel field. A message has at most `channels_LIMITS.emoji`
			// of them, a limit enforced on write, so they go with their message.
			const counts = await ctx.db
				.query("channels_reaction_counts")
				.withIndex("by_message_emoji", (q) => q.eq("messageId", message._id))
				.take(channels_LIMITS.emoji);
			await Promise.all(counts.map((count) => ctx.db.delete("channels_reaction_counts", count._id)));
			await ctx.db.delete("channels_messages", message._id);
			deleted += counts.length + 1;
		}
		return { done: false };
	}

	// Durable jobs return early once their doc is gone, so deleting a pending job is safe.
	for (const table of [
		"channels_read_states",
		"channels_sidebar_jobs",
		"channels_access_jobs",
		"channels_thread_jobs",
		"channels_inbox_jobs",
	] as const) {
		const rows = await ctx.db
			.query(table)
			.withIndex("by_channel", (q) => q.eq("channelId", channel._id))
			.take(batchSize);
		if (rows.length) {
			await Promise.all(rows.map((row) => ctx.db.delete(table, row._id)));
			return { done: false };
		}
	}

	const members = await ctx.db
		.query("channels_members")
		.withIndex("by_channel_user", (q) => q.eq("channelId", channel._id))
		.take(batchSize);
	if (members.length) {
		for (const member of members) await channels_notifications_db_delete_source(ctx, member);
		return { done: false };
	}

	const activity = await ctx.db
		.query("channels_activity")
		.withIndex("by_channel", (q) => q.eq("channelId", channel._id))
		.unique();
	if (activity) await ctx.db.delete("channels_activity", activity._id);
	await ctx.db.delete("channels", channel._id);
	return { done: true };
}

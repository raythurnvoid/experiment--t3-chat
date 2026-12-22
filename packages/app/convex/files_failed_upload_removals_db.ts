// Remove failed uploads at once. `files_failed_upload_removals.ts` deletes the rest in small steps.
// No production code calls this yet. The six failed-upload callers must switch before the 50-share limit goes away.

import { Result } from "common/errors-as-values-utils.ts";
import { internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { files_share_links_db_delete_for_node } from "./files_share_links_db.ts";
import { files_updated_by_db_delete_for_node } from "./files_updated_by.ts";
import { r2_create_asset_key, r2_enqueue_object_deletion_job, r2_PUT_MAY_ARRIVE_MARGIN_MS } from "./r2_assets.ts";
import { files_move_reservations_db_check_node_write } from "../server/files-move-reservations.ts";
import { files_saved_placement_db_get_node } from "../server/files-saved-placement.ts";

type Tenant = { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> };

type Upload = { nodeId: Id<"files_nodes"> } & (
	| {
			// The creator gives up on the upload the file has now.
			reason: "discard";
			userId: Id<"users">;
	  }
	| {
			// The caller looked in storage after the recovery window and found no object.
			reason: "missing";
			assetId: Id<"files_r2_assets">;
	  }
	| {
			// Storage holds more bytes than the upload declared.
			reason: "oversized";
			assetId: Id<"files_r2_assets">;
			actualBytes: number;
			r2EventId?: string;
	  }
	| {
			// The plugin service deletes its target, or finds that the asset doc is already gone.
			reason: "service_delete" | "service_expired";
			targetId: Id<"plugin_service_storage_targets">;
	  }
);

/**
 * A signed upload URL works for 15 minutes.
 */
const UPLOAD_URL_TTL_MS = 15 * 60 * 1000;

const NOT_FOUND = { name: "not_found", message: "Not found" };
const CONFLICT = { name: "conflict", message: "This file's content changed" };

async function db_check_upload(ctx: MutationCtx, tenant: Tenant, upload: Upload) {
	const { organizationId, workspaceId } = tenant;
	const node = await ctx.db.get("files_nodes", upload.nodeId);
	if (!node || node.kind !== "file" || node.organizationId !== organizationId || node.workspaceId !== workspaceId)
		return Result({ _nay: NOT_FOUND });
	if (upload.reason === "discard") {
		if (node.archiveOperationId !== null) return Result({ _nay: NOT_FOUND });
		if (node.createdBy !== upload.userId)
			return Result({ _nay: { name: "permission_denied", message: "Permission denied" } });
	}

	// Removing the file changes its folder too, so this also checks the parent and the name.
	const busy = await files_move_reservations_db_check_node_write(ctx.db, {
		target: { kind: "saved", id: node._id },
		pendingUpdate: null,
		membership: true,
	});
	if (busy._nay) return busy;

	// The cleanup worker finds the service target the same way. Each target creates its own file.
	const target = await ctx.db
		.query("plugin_service_storage_targets")
		.withIndex("by_node", (q) => q.eq("nodeId", node._id))
		.unique();
	const byService = upload.reason === "service_delete" || upload.reason === "service_expired";
	if (byService && (target?._id !== upload.targetId || target.state !== "pending")) return Result({ _nay: CONFLICT });

	// The node, its published content and the caller must all name the same attempt.
	const assetId = "assetId" in upload ? upload.assetId : byService ? target?.assetId : node.assetId;
	const published = await files_saved_placement_db_get_node(ctx.db, node._id);
	if (!assetId || node.assetId !== assetId || published?.assetId !== assetId) return Result({ _nay: CONFLICT });
	if (
		target &&
		(target.organizationId !== organizationId ||
			target.workspaceId !== workspaceId ||
			target.state === "committed" ||
			(target.state === "pending" && target.assetId !== assetId))
	)
		return Result({ _nay: CONFLICT });
	const pendingTarget = target?.state === "pending" ? target : null;
	// The service can still ask for a new URL, so keep its placeholder.
	if (upload.reason === "missing" && pendingTarget)
		return Result({ _nay: { name: "retryable", message: "This upload can still be retried" } });

	const asset = await ctx.db.get("files_r2_assets", assetId);
	if (asset) {
		if (
			asset.organizationId !== organizationId ||
			asset.workspaceId !== workspaceId ||
			// The upload finished first, so the file is real now.
			asset.kind !== "upload" ||
			asset.r2Key !== undefined ||
			upload.reason === "service_expired" ||
			(upload.reason === "oversized" && upload.actualBytes <= (pendingTarget?.declaredBytes ?? asset.size))
		)
			return Result({ _nay: CONFLICT });
	} else if (!byService) return Result({ _nay: CONFLICT });

	return Result({ _yay: { upload, node, assetId, asset, pendingTarget } });
}

/**
 * Remove unfinished uploads and record the cleanup that is left, all in the caller's transaction.
 * Access ends with the node, so old grants, links and drafts open nothing.
 *
 * Check every upload before the first write. A refusal means that nothing changed. Call this before
 * other writes of the same request, because a returned refusal still commits them.
 *
 * The caller proves its own reason first: the member, the service grant or the storage lookup. It also
 * limits the list. One plugin delete group has at most 16 uploads.
 */
export async function files_failed_upload_removals_db_remove(ctx: MutationCtx, args: Tenant & { uploads: Upload[] }) {
	const { organizationId, workspaceId } = args;
	const workspace = await ctx.db.get("organizations_workspaces", workspaceId);
	// Workspace deletion removes these files itself. A record made after its last pass would stay forever.
	if (
		workspace?.organizationId !== organizationId ||
		workspace.pluginDataPurgeStartedAt !== undefined ||
		!(await ctx.db.get("organizations", organizationId))
	)
		return Result({ _nay: { name: "workspace_deleted", message: "This workspace is being deleted" } });

	const checked = [];
	for (const upload of args.uploads) {
		const result = await db_check_upload(ctx, args, upload);
		if (result._nay) return result;
		checked.push(result._yay);
	}

	const now = Date.now();
	for (const { upload, node, assetId, asset, pendingTarget } of checked) {
		const nodeId = node._id;

		// The signed URL can still write the object. Keep its exact key until that is over.
		await r2_enqueue_object_deletion_job(ctx, {
			organizationId,
			workspaceId,
			r2Key: r2_create_asset_key({ organizationId, workspaceId, assetId }),
			reason: "untracked_asset_event",
			putMayArriveUntil: (asset?.uploadUrlExpiresAt ?? now + UPLOAD_URL_TTL_MS) + r2_PUT_MAY_ARRIVE_MARGIN_MS,
			r2EventId: upload.reason === "oversized" ? upload.r2EventId : undefined,
		});
		if (pendingTarget)
			await ctx.db.patch("plugin_service_storage_targets", pendingTarget._id, {
				state: "released",
				...(upload.reason === "oversized" ? { releaseReason: "oversized" as const } : {}),
				updatedAt: now,
			});

		// An unfinished upload has one stats doc and no versions or Yjs docs. The worker takes the rest.
		await files_share_links_db_delete_for_node(ctx, { organizationId, workspaceId, nodeId });
		await files_updated_by_db_delete_for_node(ctx, { nodeId });
		if (node.statsId) await ctx.db.delete("file_stats", node.statsId);
		if (asset) await ctx.db.delete("files_r2_assets", asset._id);
		await ctx.db.delete("files_nodes", nodeId);

		const removalId = await ctx.db.insert("files_failed_upload_removals", {
			organizationId,
			workspaceId,
			nodeId,
			assetId,
			nextAttemptAt: now,
		});
		const scheduledFunctionId = await ctx.scheduler.runAfter(0, internal.files_failed_upload_removals.advance, {
			removalId,
		});
		await ctx.db.patch("files_failed_upload_removals", removalId, { scheduledFunctionId });
	}
	return Result({ _yay: null });
}

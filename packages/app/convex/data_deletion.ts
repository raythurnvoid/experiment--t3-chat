import { v } from "convex/values";
import { files_draft_split_paused } from "../server/files-draft-split-pause.ts";
import { Workpool } from "@convex-dev/workpool";
import type { RegisteredMutation } from "convex/server";
import { components, internal } from "./_generated/api.js";
import { access_control_db_ensure_owner_memberships } from "./access_control.ts";
import {
	access_control_changes_db_delete_scope_heads,
	access_control_changes_db_record,
} from "./access_control_changes.ts";
import { plugins_scheduled_runs_workpool } from "./plugins_schedules_db.ts";
import {
	activities_db_delete,
	activities_db_get_by_source_id,
	activities_db_require_by_source_id,
} from "./activities_db.ts";
import {
	ai_chat_files_db_delete_browser_invocations,
	ai_chat_files_db_delete_job_batch,
	ai_chat_files_db_request_job_stop,
} from "./ai_chat_files.ts";
import { organizations_membership_lifetimes_db_record } from "./organizations_membership_lifetimes.ts";
import { channels_db_drain_member_batch, channels_db_purge_workspace_batch } from "./channels.ts";
import { files_media_validation_db_advance_version } from "./files_media_validation.ts";
import { files_pending_nodes_db_drain_private_index } from "./files_pending_nodes.ts";
import { internalAction, internalQuery, type ActionCtx, type MutationCtx } from "./_generated/server.js";
import { internalMutation } from "./functions.ts";
import {
	files_move_reservations_db_check_node_write,
	files_move_reservations_db_note_source,
} from "../server/files-move-reservations.ts";
import type { Doc, Id } from "./_generated/dataModel.js";
import app_convex_schema from "./schema.ts";
import { presence } from "./presence.ts";
import { quotas_db_delete, quotas_db_ensure, quotas_db_get } from "./quotas.ts";
import {
	organizations_DEFAULT_WORKSPACE_NAME,
	organizations_DEFAULT_ORGANIZATION_NAME,
} from "../shared/organizations.ts";
import { should_never_happen } from "../shared/shared-utils.ts";
import { public_api_db_cleanup_file_write_stage } from "./public_api.ts";
import { public_api_service_uploads_db_drain_batch } from "./public_api_service_uploads.ts";
import {
	plugins_data_db_delete_append_replay_receipt,
	plugins_data_db_drain_batch,
	plugins_data_db_get_scope_cleanup_pairs,
} from "./plugins_data.ts";
import { plugins_db_delete_anonymized_review_if_unlinked } from "./plugins.ts";
import { plugins_volumes_db_drain_batch } from "./plugins_volumes.ts";
import { plugins_file_grants_db_drain_pair } from "./plugins_file_grants_cleanup.ts";
import { plugins_mcp_db_delete_user_batch, plugins_mcp_db_revoke_grant } from "./plugins_mcp.ts";
import { value_store_db_delete_user_batch } from "./value_store.ts";
import { files_nodes_db_handoff_yjs_cleanup_task } from "./files_nodes.ts";
import { files_pending_update_db_release_replacement_asset } from "./files_pending_updates_db.ts";
import { files_private_storage_db_release_purged_resources } from "./files_private_storage.ts";
import { files_ingestion_db_abort_receipt, files_ingestion_db_delete_receipt } from "./files_ingestion.ts";
import { ai_chat_outputs_db_drop_unattached_object, ai_chat_outputs_db_remove_owner } from "./ai_chat_outputs.ts";
import { files_transfer_db_delete_run_batch, files_transfer_db_request_stop } from "./files_transfer.ts";
import {
	files_browser_db_delete_user_batch,
	files_browser_db_purge_workspace_batch,
	files_browser_db_schedule_user_deletion,
} from "./files_browser.ts";
import { files_pending_update_runs_db_delete_run_batch } from "./files_pending_update_runs.ts";
import { files_write_policy_runs_db_delete_run_batch } from "./files_write_policy_runs.ts";
import { files_archive_runs_db_delete_run_batch, files_archive_runs_db_request_stop } from "./files_archive_runs.ts";
import {
	files_trash_requests_db_delete_batch,
	files_trash_requests_db_hold_archive_history,
} from "./files_trash_requests.ts";
import { files_subtree_ops_db_delete, files_subtree_ops_db_is_near_limits } from "./files_subtree_ops_db.ts";
import { files_subtree_op_paths_db_advance } from "./files_subtree_op_paths_db.ts";
import { files_db_delete_pending_update, files_db_expire_pending_update_operation_batch } from "../server/files.ts";
import { files_pending_overlay_db_delete_job } from "../server/files-pending-overlay.ts";
import { files_type_query_db_delete_batch } from "../server/files-type-query.ts";
import { files_pending_review_facts_db_get_state } from "../server/files-pending-review-facts.ts";
import { data_deletion_db_request } from "./data_deletion_requests.ts";
import { organizations_member_names_db_fields } from "./organizations_member_names.ts";
import { users_db_delete_auth_billing_and_activity_docs } from "./users.ts";
import { r2_PUT_MAY_ARRIVE_MARGIN_MS, r2_create_asset_key, r2_enqueue_object_deletion_job } from "./r2_assets.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). No mutable module-level state allowed here.
export const experimental_reuseContext = true;

const WORKSPACE_CONTENT_PURGE_BATCH_SIZE = 100;
// Pages and staged text can each approach 1 MiB. Leave room for the rest of the purge pass.
const PENDING_PAYLOAD_PURGE_BATCH_SIZE = 8;

/**
 * File grants the owner's account deletion deletes in its own transaction, across all owned
 * organizations together. Each one also costs a share row read and delete in the flush, so huge
 * organizations cannot delete them all at once. The queued organization purges delete the rest.
 */
const OWNER_ACCOUNT_DELETION_FILE_GRANT_BATCH_SIZE = 1000;

/**
 * Delete chat reads at most this many live-work docs per wait check.
 */
const DELETE_CHAT_WAIT_BATCH_SIZE = 20;

/**
 * Delete chat looks at live work again after this long when a pass deleted nothing.
 */
const DELETE_CHAT_WAIT_MS = 30 * 1000;

/**
 * Workpool handle for file content-materialization jobs.
 *
 * Workspace purges use it to cancel outstanding jobs before deleting their
 * tracking docs.
 */
const files_content_materialization_workpool = new Workpool(components.files_content_materialization_workpool, {
	maxParallelism: 1,
	retryActionsByDefault: true,
	defaultRetryBehavior: {
		initialBackoffMs: 60 * 1000,
		base: 1.2,
		maxAttempts: Number.POSITIVE_INFINITY,
	} as const,
});

/**
 * Workpool handle for upload-conversion jobs attached to R2 asset docs.
 *
 * Workspace purges cancel those jobs before deleting the asset docs and R2
 * objects.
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
 * Workpool handle for plugin event-run executions.
 *
 * Workspace purges cancel queued runs before deleting their tracking docs.
 */
const plugins_runtime_workpool = new Workpool(components.plugins_runtime_workpool, {
	maxParallelism: 4,
	retryActionsByDefault: true,
	defaultRetryBehavior: {
		initialBackoffMs: 10 * 1000,
		base: 2,
		maxAttempts: 3,
	} as const,
});

/**
 * Workpool that runs the deletion request processor.
 *
 * It serializes user, organization, and workspace queue processing so large purges
 * advance through bounded retryable worker passes.
 */
const data_deletion_workpool = new Workpool(components.data_deletion_workpool, {
	maxParallelism: 1,
});

function batch_size(args: { _test_batchSize?: number }) {
	return Math.max(
		1,
		Math.min(args._test_batchSize ?? WORKSPACE_CONTENT_PURGE_BATCH_SIZE, WORKSPACE_CONTENT_PURGE_BATCH_SIZE),
	);
}

/**
 * Creates a new personal/default organization and home workspace for a user.
 *
 * This is used after membership cleanup leaves an existing user without their
 * default organization. Data reset paths do not silently repair a broken preserved
 * default tenant.
 *
 * This is a local variant of `organizations_db_create` and exists for two reasons:
 * - `organizations.ts` imports this module, so importing it back would create an
 *   import cycle.
 * - Cleanup must never fail halfway: this inserts the docs directly and skips the
 *   name validation and quota checks that the sign-up path goes through.
 */
async function db_create_default_organization_and_workspace_for_user(
	ctx: MutationCtx,
	args: { userId: Id<"users">; now: number },
) {
	// Create the parent organization before the default workspace so all child docs
	// can reference stable ids.
	const organizationId = await ctx.db.insert("organizations", {
		name: organizations_DEFAULT_ORGANIZATION_NAME,
		description: "",
		default: true,
		billingMode: "user",
		ownerUserId: args.userId,
		updatedAt: args.now,
	});

	const defaultWorkspaceId = await ctx.db.insert("organizations_workspaces", {
		organizationId,
		name: organizations_DEFAULT_WORKSPACE_NAME,
		description: "",
		default: true,
		pluginInstallAccess: "owner",
		updatedAt: args.now,
	});

	const nameFields = await organizations_member_names_db_fields(ctx, args.userId);

	// Connect the new organization: point it at its default workspace, create the quota docs, add an
	// active membership, and set the user's default organization and workspace. No role assignment:
	// being in `organizations.ownerUserId` already gives the creator everything.
	await Promise.all([
		ctx.db.patch("organizations", organizationId, {
			defaultWorkspaceId,
		}),
		quotas_db_ensure(ctx, {
			quotaName: "extra_workspaces",
			organizationId,
			now: args.now,
		}),
		quotas_db_ensure(ctx, {
			quotaName: "active_api_credentials",
			userId: args.userId,
			organizationId,
			workspaceId: defaultWorkspaceId,
			now: args.now,
		}),
		ctx.db.insert("organizations_workspaces_users", {
			organizationId,
			workspaceId: defaultWorkspaceId,
			userId: args.userId,
			active: true,
			pendingOrganizationRemoval: false,
			updatedAt: args.now,
			...nameFields,
		}),
		ctx.db.patch("users", args.userId, {
			defaultOrganizationId: organizationId,
			defaultWorkspaceId,
		}),
	]);

	// Seeding the README needs an action (R2 writes), so it runs right after this mutation.
	await ctx.scheduler.runAfter(0, internal.files_nodes_content.create_home_file, {
		organizationId,
		workspaceId: defaultWorkspaceId,
		userId: args.userId,
	});

	return { organizationId, defaultWorkspaceId };
}

/**
 * Ensures membership cleanup does not leave an existing user without a default organization.
 *
 * Local variant of `organizations_db_ensure_default_organization_and_workspace_for_user`.
 * See `db_create_default_organization_and_workspace_for_user` for why this module keeps
 * its own copy.
 */
async function db_ensure_default_organization_and_workspace_for_user(
	ctx: MutationCtx,
	args: { userId: Id<"users">; now: number },
) {
	const user = await ctx.db.get("users", args.userId);
	// Missing user docs are already-deleted accounts.
	if (!user) {
		return;
	}

	// Existing users with a missing default organization get a fresh
	// personal/default tenant.
	const defaultOrganization = user.defaultOrganizationId
		? await ctx.db.get("organizations", user.defaultOrganizationId)
		: null;
	if (!defaultOrganization) {
		await db_create_default_organization_and_workspace_for_user(ctx, args);
	}
}

/**
 * All producers are fenced before this pass. Delete private children before their parent identity.
 */
async function db_drain_private_node_identities_batch(
	ctx: MutationCtx,
	scope: { userId: Id<"users"> } | { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> },
) {
	const first =
		"userId" in scope
			? await ctx.db
					.query("files_pending_nodes")
					.withIndex("by_user", (q) => q.eq("userId", scope.userId))
					.first()
			: await ctx.db
					.query("files_pending_nodes")
					.withIndex("by_organization_workspace", (q) =>
						q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId),
					)
					.first();
	if (!first) return 0;

	let node: Doc<"files_pending_nodes"> = first;
	// Private creation limits ancestry to 256 nodes.
	for (let depth = 0; depth < 256; depth++) {
		const parent: Doc<"files_pending_nodes"> = node;
		const child = await ctx.db
			.query("files_pending_nodes")
			.withIndex("by_organization_workspace_user_parent_state_name", (q) =>
				q
					.eq("organizationId", parent.organizationId)
					.eq("workspaceId", parent.workspaceId)
					.eq("userId", parent.userId)
					.eq("parent.kind", "private")
					.eq("parent.id", parent._id),
			)
			.first();
		if (child) {
			node = child;
			continue;
		}

		const task = await ctx.db
			.query("files_pending_node_cleanup_tasks")
			.withIndex("by_privateNode", (q) => q.eq("privateNodeId", node._id))
			.first();
		if (task) {
			await ctx.db.delete("files_pending_node_cleanup_tasks", task._id);
			return 1;
		}

		const receipt = await ctx.db
			.query("files_pending_node_publish_receipts")
			.withIndex("by_privateNode", (q) => q.eq("privateNodeId", node._id))
			.first();
		if (receipt) {
			await ctx.db.delete("files_pending_node_publish_receipts", receipt._id);
			return 1;
		}

		const removed = await files_pending_nodes_db_drain_private_index(ctx, node, node._id);
		if (removed) return removed;
		await ctx.db.delete("files_pending_nodes", node._id);
		return 1;
	}

	const errorData = { privateNodeId: node._id };
	console.error("Private purge exceeded the ancestry limit", errorData);
	throw should_never_happen("Private purge exceeded the ancestry limit", errorData);
}

/**
 * Delete leftover proposal holds and media dependency docs in one small batch.
 * Call it only after the producers and proposals are gone. These docs own no file bytes.
 */
async function db_drain_pending_references_batch(
	ctx: MutationCtx,
	args: (
		| { userId: Id<"users"> }
		| { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> }
	) & { batchSize: number },
) {
	const holds =
		"userId" in args
			? await ctx.db
					.query("files_pending_holds")
					.withIndex("by_user", (q) => q.eq("userId", args.userId))
					.take(args.batchSize)
			: await ctx.db
					.query("files_pending_holds")
					.withIndex("by_organization_workspace", (q) =>
						q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
					)
					.take(args.batchSize);
	if (holds.length > 0) {
		for (const hold of holds) await ctx.db.delete("files_pending_holds", hold._id);
		return holds.length;
	}
	const set =
		"userId" in args
			? await ctx.db
					.query("files_media_dependency_sets")
					.withIndex("by_user", (q) => q.eq("userId", args.userId))
					.first()
			: await ctx.db
					.query("files_media_dependency_sets")
					.withIndex("by_organization_workspace", (q) =>
						q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
					)
					.first();
	if (!set) return 0;
	const rows = await ctx.db
		.query("files_media_dependencies")
		.withIndex("by_set_order", (q) => q.eq("setId", set._id))
		.take(Math.min(args.batchSize, 50));
	if (rows.length > 0) {
		for (const row of rows) await ctx.db.delete("files_media_dependencies", row._id);
		return rows.length;
	}
	await ctx.db.delete("files_media_dependency_sets", set._id);
	return 1;
}

/**
 * Delete one batch of the pending overlay's derived docs (`server/files-pending-overlay.ts`). Call it
 * only after proposals, private nodes and receipts are gone: the flush recomputes derived docs from
 * the source docs left, so an earlier pass could see them written again. The flush deletes most of
 * them by itself; this pass removes the rest, for example docs a dashboard edit left behind.
 */
async function db_drain_pending_overlay_docs_batch(
	ctx: MutationCtx,
	args: (
		| { userId: Id<"users"> }
		| { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> }
	) & { batchSize: number },
) {
	const search =
		"userId" in args
			? await ctx.db
					.query("files_type_queries")
					.withIndex("by_user", (q) => q.eq("userId", args.userId))
					.first()
			: await ctx.db
					.query("files_type_queries")
					.withIndex("by_organization_workspace", (q) =>
						q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
					)
					.first();
	if (search) return await files_type_query_db_delete_batch(ctx.db, search._id, args.batchSize);

	// A job whose task doc is gone does nothing, so its scheduled run needs no cancel.
	const jobs =
		"userId" in args
			? await ctx.db
					.query("files_pending_overlay_jobs")
					.withIndex("by_user", (q) => q.eq("userId", args.userId))
					.take(args.batchSize)
			: await ctx.db
					.query("files_pending_overlay_jobs")
					.withIndex("by_org_ws", (q) =>
						q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
					)
					.take(args.batchSize);
	if (jobs.length > 0) {
		// Lower the review job count too: the plan producer waits while it is above 0.
		for (const job of jobs) await files_pending_overlay_db_delete_job(ctx, job);
		return jobs.length;
	}

	const resolveWork =
		"userId" in args
			? await ctx.db
					.query("files_pending_overlay_resolve_work")
					.withIndex("by_user", (q) => q.eq("userId", args.userId))
					.take(args.batchSize)
			: await ctx.db
					.query("files_pending_overlay_resolve_work")
					.withIndex("by_org_ws", (q) =>
						q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
					)
					.take(args.batchSize);
	if (resolveWork.length) {
		for (const row of resolveWork) await ctx.db.delete("files_pending_overlay_resolve_work", row._id);
		return resolveWork.length;
	}
	const types =
		"userId" in args
			? await ctx.db
					.query("files_pending_type_entries")
					.withIndex("by_user", (q) => q.eq("userId", args.userId))
					.take(args.batchSize)
			: await ctx.db
					.query("files_pending_type_entries")
					.withIndex("by_organization_workspace", (q) =>
						q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
					)
					.take(args.batchSize);
	if (types.length) {
		for (const row of types) await ctx.db.delete("files_pending_type_entries", row._id);
		return types.length;
	}

	// Place fields point at their place, so they go first.
	const fields =
		"userId" in args
			? await ctx.db
					.query("files_pending_place_fields")
					.withIndex("by_user", (q) => q.eq("userId", args.userId))
					.take(args.batchSize)
			: await ctx.db
					.query("files_pending_place_fields")
					.withIndex("by_org_ws_user_visible_docKind_field_tree", (q) =>
						q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
					)
					.take(args.batchSize);
	if (fields.length > 0) {
		for (const field of fields) await ctx.db.delete("files_pending_place_fields", field._id);
		return fields.length;
	}

	const places =
		"userId" in args
			? await ctx.db
					.query("files_pending_places")
					.withIndex("by_user", (q) => q.eq("userId", args.userId))
					.take(args.batchSize)
			: await ctx.db
					.query("files_pending_places")
					.withIndex("by_org_ws_user_ownerTreePath", (q) =>
						q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
					)
					.take(args.batchSize);
	if (places.length > 0) {
		for (const place of places) await ctx.db.delete("files_pending_places", place._id);
		return places.length;
	}

	const hides =
		"userId" in args
			? await ctx.db
					.query("files_pending_hides")
					.withIndex("by_user", (q) => q.eq("userId", args.userId))
					.take(args.batchSize)
			: await ctx.db
					.query("files_pending_hides")
					.withIndex("by_org_ws_user_treePath", (q) =>
						q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
					)
					.take(args.batchSize);
	if (hides.length > 0) {
		for (const hide of hides) await ctx.db.delete("files_pending_hides", hide._id);
		return hides.length;
	}

	const listRows =
		"userId" in args
			? await ctx.db
					.query("files_pending_list_rows")
					.withIndex("by_user", (q) => q.eq("userId", args.userId))
					.take(args.batchSize)
			: await ctx.db
					.query("files_pending_list_rows")
					.withIndex("by_org_ws_user_listKey_updatedAt", (q) =>
						q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
					)
					.take(args.batchSize);
	if (listRows.length > 0) {
		for (const row of listRows) await ctx.db.delete("files_pending_list_rows", row._id);
		return listRows.length;
	}

	const listKeys =
		"userId" in args
			? await ctx.db
					.query("files_pending_list_keys")
					.withIndex("by_user", (q) => q.eq("userId", args.userId))
					.take(args.batchSize)
			: await ctx.db
					.query("files_pending_list_keys")
					.withIndex("by_org_ws_user_listKey", (q) =>
						q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
					)
					.take(args.batchSize);
	for (const key of listKeys) await ctx.db.delete("files_pending_list_keys", key._id);
	return listKeys.length;
}

/**
 * Deletes one limited set of workspace-owned content docs.
 *
 * Queue processors call this repeatedly. Each branch deletes one class of docs
 * and returns immediately so large workspaces stay within mutation limits.
 */
async function db_purge_organization_workspace_content_batch(
	ctx: MutationCtx,
	args: { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces">; batchSize: number },
) {
	const { organizationId, workspaceId, batchSize } = args;

	// Close every plugin door before the first bounded purge step. A data-only reset keeps the
	// workspace doc, so later calls must see this fence while non-plugin families are still draining.
	const workspace = await ctx.db.get("organizations_workspaces", workspaceId);
	if (workspace?.organizationId === organizationId && workspace.pluginDataPurgeStartedAt === undefined) {
		await ctx.db.patch("organizations_workspaces", workspace._id, { pluginDataPurgeStartedAt: Date.now() });
		await files_media_validation_db_advance_version(ctx, { organizationId, workspaceId });
		await access_control_changes_db_record(ctx, [
			{
				scope: { kind: "workspace", organizationId, workspaceId },
				event: { kind: "revoked", reason: "workspace_deleted" },
			},
		]);
	}

	// Stop runs for either file workspace or the chat workspace before deleting tenant files.
	// Run cleanup owns staged work and history, not completed output in a surviving workspace.
	const transferRun =
		(await ctx.db
			.query("files_transfer_runs")
			.withIndex("by_organization_workspace", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
			)
			.first()) ??
		(await ctx.db
			.query("files_transfer_runs")
			.withIndex("by_sourceScope_workspace", (q) => q.eq("sourceScope.workspaceId", workspaceId))
			.first()) ??
		(await ctx.db
			.query("files_transfer_runs")
			.withIndex("by_destinationScope_workspace", (q) => q.eq("destinationScope.workspaceId", workspaceId))
			.first());
	if (transferRun) {
		const purged = await files_transfer_db_delete_run_batch(ctx, { runId: transferRun._id, batchSize });
		return { done: false, deletedCount: purged.deletedCount };
	}
	const trashRequests = await files_trash_requests_db_delete_batch(ctx, { organizationId, workspaceId });
	if (!trashRequests.done) return trashRequests;
	const reviewRun = await ctx.db
		.query("files_pending_update_runs")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.first();
	if (reviewRun) {
		const purged = await files_pending_update_runs_db_delete_run_batch(ctx, { runId: reviewRun._id, batchSize });
		return { done: false, deletedCount: purged.deletedCount };
	}
	const writePolicyRun = await ctx.db
		.query("files_write_policy_runs")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.first();
	if (writePolicyRun) {
		const purged = await files_write_policy_runs_db_delete_run_batch(ctx, { runId: writePolicyRun._id });
		return { done: false, deletedCount: purged.deletedCount };
	}
	const archiveRun = await ctx.db
		.query("files_archive_runs")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.first();
	if (archiveRun) {
		const purged = await files_archive_runs_db_delete_run_batch(ctx, { runId: archiveRun._id });
		return { done: false, deletedCount: purged.deletedCount };
	}
	// The runs above delete their own ops. A scope op has no run, so delete it and its
	// Activity here. The files it walks go away with the workspace.
	const subtreeOp = await ctx.db
		.query("files_subtree_ops")
		.withIndex("by_organization_workspace_kind", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.first();
	if (subtreeOp) {
		const activity = await activities_db_require_by_source_id(ctx, subtreeOp._id);
		const deletedActivity = await activities_db_delete(ctx, activity._id);
		if (deletedActivity.done) await files_subtree_ops_db_delete(ctx, { opId: subtreeOp._id, now: Date.now() });
		return { done: false, deletedCount: deletedActivity.deletedCount + (deletedActivity.done ? 1 : 0) };
	}
	// Op deletion leaves large path sets to their own cleanup. Drain that work before the workspace
	// disappears, so an old callback cannot leave path records behind.
	const pathJob = await ctx.db
		.query("files_subtree_op_path_jobs")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.first();
	if (pathJob) {
		const deletedCount = await files_subtree_op_paths_db_advance(ctx, {
			jobId: pathJob._id,
			generation: pathJob.generation,
			step: pathJob.step,
		});
		// The caller needs this count to keep scheduling cleanup while it makes progress.
		return { done: false, deletedCount };
	}

	// Retire unfinished producers before removing their batches or private targets.
	const ingestionReceipts = await ctx.db
		.query("files_ingestion_receipts")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(Math.min(batchSize, 8));
	if (ingestionReceipts.length > 0) {
		for (const receipt of ingestionReceipts) await files_ingestion_db_delete_receipt(ctx, receipt);
		return { done: false, deletedCount: ingestionReceipts.length };
	}

	// Pages go before states, and staged text goes before operation batches.
	const statePages = await ctx.db
		.query("files_pending_update_yjs_state_pages")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(Math.min(batchSize, PENDING_PAYLOAD_PURGE_BATCH_SIZE));
	if (statePages.length > 0) {
		await Promise.all(statePages.map((doc) => ctx.db.delete("files_pending_update_yjs_state_pages", doc._id)));
		return { done: false, deletedCount: statePages.length };
	}

	const stateDocs = await ctx.db
		.query("files_pending_update_yjs_states")
		.withIndex("by_organization_workspace_target", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (stateDocs.length > 0) {
		await Promise.all(stateDocs.map((doc) => ctx.db.delete("files_pending_update_yjs_states", doc._id)));
		return { done: false, deletedCount: stateDocs.length };
	}

	const stateCleanupTasks = await ctx.db
		.query("files_pending_update_state_cleanup_tasks")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (stateCleanupTasks.length > 0) {
		await Promise.all(
			stateCleanupTasks.map((doc) => ctx.db.delete("files_pending_update_state_cleanup_tasks", doc._id)),
		);
		return { done: false, deletedCount: stateCleanupTasks.length };
	}

	const textInputs = await ctx.db
		.query("files_pending_update_text_inputs")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(Math.min(batchSize, PENDING_PAYLOAD_PURGE_BATCH_SIZE));
	if (textInputs.length > 0) {
		await Promise.all(textInputs.map((doc) => ctx.db.delete("files_pending_update_text_inputs", doc._id)));
		return { done: false, deletedCount: textInputs.length };
	}

	const operationBatches = await ctx.db
		.query("files_pending_update_operation_batches")
		.withIndex("by_organization_workspace_user_target", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (operationBatches.length > 0) {
		await Promise.all(operationBatches.map((doc) => ctx.db.delete("files_pending_update_operation_batches", doc._id)));
		return { done: false, deletedCount: operationBatches.length };
	}

	const trustedUpdateStages = await ctx.db
		.query("files_yjs_trusted_update_stages")
		.withIndex("by_organization_workspace_user_fileNode", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(Math.min(batchSize, PENDING_PAYLOAD_PURGE_BATCH_SIZE));
	if (trustedUpdateStages.length > 0) {
		await Promise.all(trustedUpdateStages.map((doc) => ctx.db.delete("files_yjs_trusted_update_stages", doc._id)));
		return { done: false, deletedCount: trustedUpdateStages.length };
	}

	// Delete the expiry checks before the drafts, so no expiry job works on drafts during the purge.
	// A job whose check is gone does nothing.
	const expiryChecks = await ctx.db
		.query("files_pending_update_expiry_checks")
		.withIndex("by_organization_workspace_user", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (expiryChecks.length > 0) {
		await Promise.all(expiryChecks.map((doc) => ctx.db.delete("files_pending_update_expiry_checks", doc._id)));
		return { done: false, deletedCount: expiryChecks.length };
	}

	// Pending-update parent docs have chunk and metadata children. Delete those children first,
	// then delete the parent pending-update doc.
	const pendingUpdate = await ctx.db
		.query("files_pending_updates")
		.withIndex("by_organization_workspace_user_target", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.first();
	if (pendingUpdate) {
		const pendingPlainTextChunks = await ctx.db
			.query("files_plain_text_chunks")
			.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", pendingUpdate._id))
			.take(batchSize);
		if (pendingPlainTextChunks.length > 0) {
			await Promise.all(pendingPlainTextChunks.map((doc) => ctx.db.delete("files_plain_text_chunks", doc._id)));
			return { done: false, deletedCount: pendingPlainTextChunks.length };
		}

		const textChunks = await ctx.db
			.query("files_text_chunks")
			.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", pendingUpdate._id))
			.take(Math.max(1, Math.floor(batchSize / 2)));
		if (textChunks.length > 0) {
			await Promise.all(textChunks.map((doc) => ctx.db.delete("files_text_chunks", doc._id)));
			return { done: false, deletedCount: textChunks.length * 2 };
		}

		const metadataDocs = await ctx.db
			.query("files_metadata_docs")
			.withIndex("by_pendingUpdate_fieldPath", (q) => q.eq("pendingUpdateId", pendingUpdate._id))
			.take(batchSize);
		if (metadataDocs.length > 0) {
			await Promise.all(metadataDocs.map((doc) => ctx.db.delete("files_metadata_docs", doc._id)));
			return { done: false, deletedCount: metadataDocs.length };
		}

		// Stored proposals own their prepared object until Save or deletion.
		const assetIds = new Set<Id<"files_r2_assets">>();
		if (pendingUpdate.createIntent?.kind === "stored") assetIds.add(pendingUpdate.createIntent.assetId);
		if (pendingUpdate.pendingReplacement) assetIds.add(pendingUpdate.pendingReplacement.assetId);
		for (const assetId of assetIds) {
			await files_pending_update_db_release_replacement_asset(ctx, {
				organizationId,
				workspaceId,
				assetId,
			});
		}
		await files_db_delete_pending_update({ ctx, pendingUpdateId: pendingUpdate._id });
		return { done: false, deletedCount: 1 };
	}

	// Last-sequence docs are independent of pending-update parents but still
	// scoped to the workspace being purged.
	const lastSequenceSaved = await ctx.db
		.query("files_pending_updates_last_sequence_saved")
		.withIndex("by_organization_workspace_fileNode_user", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (lastSequenceSaved.length > 0) {
		await Promise.all(
			lastSequenceSaved.map((doc) => ctx.db.delete("files_pending_updates_last_sequence_saved", doc._id)),
		);
		return { done: false, deletedCount: lastSequenceSaved.length };
	}

	// Finish or delete browser call receipts before deleting the chat. Late receipts keep copied IDs.
	const browserInvocations = await ctx.db
		.query("ai_chat_browser_invocations")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (browserInvocations.length > 0)
		return ai_chat_files_db_delete_browser_invocations({
			ctx,
			invocations: browserInvocations,
			options: { cloudCommands: "interrupt" },
		});

	// Bash command links and terminal receipts live until their owning threads are purged.
	const bashTransferLinks = await ctx.db
		.query("ai_chat_bash_invocation_transfers")
		.withIndex("by_organization_workspace_thread", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (bashTransferLinks.length > 0) {
		await Promise.all(bashTransferLinks.map((link) => ctx.db.delete("ai_chat_bash_invocation_transfers", link._id)));
		return { done: false, deletedCount: bashTransferLinks.length };
	}
	const bashInvocations = await ctx.db
		.query("ai_chat_bash_invocations")
		.withIndex("by_organization_workspace_thread", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		// A retained result can use 700 KiB. Keep this pass below the transaction byte limit.
		.take(Math.min(batchSize, 8));
	if (bashInvocations.length > 0) {
		// A job row owns an Activity, so it goes through the job delete batch, one per pass. A
		// batch with no job row is deleted at once.
		const job = bashInvocations.find((invocation) => invocation.job !== undefined);
		if (job) {
			const deleted = await ai_chat_files_db_delete_job_batch(ctx, { invocationId: job._id, batchSize });
			return { done: false, deletedCount: deleted.deletedCount };
		}
		await Promise.all(bashInvocations.map((invocation) => ctx.db.delete("ai_chat_bash_invocations", invocation._id)));
		return { done: false, deletedCount: bashInvocations.length };
	}

	// AI file content docs are deleted before the AI file metadata docs.
	const aiFileContents = await ctx.db
		.query("ai_chat_files_content")
		.withIndex("by_organization_workspace_fileNode", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (aiFileContents.length > 0) {
		await Promise.all(aiFileContents.map((doc) => ctx.db.delete("ai_chat_files_content", doc._id)));
		return { done: false, deletedCount: aiFileContents.length };
	}

	const aiFiles = await ctx.db
		.query("ai_chat_files")
		.withIndex("by_organization_workspace_thread_path", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (aiFiles.length > 0) {
		await Promise.all(aiFiles.map((doc) => ctx.db.delete("ai_chat_files", doc._id)));
		return { done: false, deletedCount: aiFiles.length };
	}

	// A reply step can be close to 1 MiB, so delete a few per pass.
	const runSteps = await ctx.db
		.query("ai_chat_run_steps")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(Math.min(batchSize, 8));
	if (runSteps.length > 0) {
		await Promise.all(runSteps.map((doc) => ctx.db.delete("ai_chat_run_steps", doc._id)));
		return { done: false, deletedCount: runSteps.length };
	}

	const runInbox = await ctx.db
		.query("ai_chat_run_inbox")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (runInbox.length > 0) {
		await Promise.all(runInbox.map((doc) => ctx.db.delete("ai_chat_run_inbox", doc._id)));
		return { done: false, deletedCount: runInbox.length };
	}

	const toolReceipts = await ctx.db
		.query("ai_chat_tool_receipts")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (toolReceipts.length > 0) {
		await Promise.all(toolReceipts.map((doc) => ctx.db.delete("ai_chat_tool_receipts", doc._id)));
		return { done: false, deletedCount: toolReceipts.length };
	}

	const compactions = await ctx.db
		.query("ai_chat_compactions")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (compactions.length > 0) {
		await Promise.all(compactions.map((doc) => ctx.db.delete("ai_chat_compactions", doc._id)));
		return { done: false, deletedCount: compactions.length };
	}

	// AI thread messages, shells and transcripts are children of the thread docs, so they are
	// removed before deleting the thread docs themselves.
	const aiChatMessages = await ctx.db
		.query("ai_chat_threads_messages_aisdk_5")
		.withIndex("by_organization_workspace_thread", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (aiChatMessages.length > 0) {
		await Promise.all(aiChatMessages.map((doc) => ctx.db.delete("ai_chat_threads_messages_aisdk_5", doc._id)));
		return { done: false, deletedCount: aiChatMessages.length };
	}

	const shellTranscripts = await ctx.db
		.query("ai_chat_bash_shell_transcripts")
		.withIndex("by_organization_workspace_thread", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		// A transcript entry can be about 830 KB. Keep this pass below the transaction byte limit.
		.take(Math.min(batchSize, 8));
	if (shellTranscripts.length > 0) {
		await Promise.all(shellTranscripts.map((doc) => ctx.db.delete("ai_chat_bash_shell_transcripts", doc._id)));
		return { done: false, deletedCount: shellTranscripts.length };
	}

	const shells = await ctx.db
		.query("ai_chat_bash_shells")
		.withIndex("by_organization_workspace_thread", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		// A shell state snapshot can be 128 KiB.
		.take(Math.min(batchSize, 32));
	if (shells.length > 0) {
		await Promise.all(shells.map((doc) => ctx.db.delete("ai_chat_bash_shells", doc._id)));
		return { done: false, deletedCount: shells.length };
	}

	// Stored tool outputs go before the runs. Their R2 deletion jobs outlive this purge and give
	// the quota back; the quota step below retires counters that still have holds.
	const outputOwners = await ctx.db
		.query("ai_chat_output_owners")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(Math.min(batchSize, 32));
	if (outputOwners.length > 0) {
		// Remove in sequence: owners of one object update the same object doc.
		for (const owner of outputOwners) {
			await ai_chat_outputs_db_remove_owner(ctx, owner);
		}
		return { done: false, deletedCount: outputOwners.length };
	}
	// "reserved" and "uploading" sort after "ready"; "deleting" sorts before it and is left to its job.
	const unattachedOutputs = await ctx.db
		.query("ai_chat_output_objects")
		.withIndex("by_organization_workspace_state", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).gt("state.kind", "ready"),
		)
		.take(Math.min(batchSize, 32));
	if (unattachedOutputs.length > 0) {
		for (const object of unattachedOutputs) {
			await ai_chat_outputs_db_drop_unattached_object(ctx, object);
		}
		return { done: false, deletedCount: unattachedOutputs.length };
	}

	const threadCopy = await ctx.db
		.query("ai_chat_thread_copies")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.first();
	if (threadCopy) {
		return { done: false, deletedCount: await db_delete_thread_copy_batch(ctx, { copy: threadCopy, batchSize }) };
	}

	const chatRuns = await ctx.db
		.query("ai_chat_runs")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (chatRuns.length > 0) {
		await Promise.all(chatRuns.map((doc) => ctx.db.delete("ai_chat_runs", doc._id)));
		return { done: false, deletedCount: chatRuns.length };
	}

	// Browser sessions die with the workspace. Their draft captures keep their own short expiry and
	// the hourly browser sweep deletes them with their stored blobs.
	const browserPurge = await files_browser_db_purge_workspace_batch(ctx, {
		organizationId,
		workspaceId,
		batchSize,
	});
	if (!browserPurge.done) {
		return browserPurge;
	}

	const aiChatThreads = await ctx.db
		.query("ai_chat_threads")
		.withIndex("by_organization_workspace_archived_lastMessageAt", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (aiChatThreads.length > 0) {
		// Budgets belong to the source chat, even when one grant reads personal/home.
		for (const thread of aiChatThreads) {
			const budgets = await ctx.db
				.query("ai_chat_code_read_budgets")
				.withIndex("by_thread", (q) => q.eq("threadId", thread._id))
				.take(batchSize);
			if (budgets.length > 0) {
				await Promise.all(budgets.map((doc) => ctx.db.delete("ai_chat_code_read_budgets", doc._id)));
				return { done: false, deletedCount: budgets.length };
			}
		}
		await Promise.all(aiChatThreads.map((doc) => ctx.db.delete("ai_chat_threads", doc._id)));
		return { done: false, deletedCount: aiChatThreads.length };
	}

	const apiCredentialUsages = await ctx.db
		.query("api_credentials_last_used")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (apiCredentialUsages.length > 0) {
		await Promise.all(apiCredentialUsages.map((doc) => ctx.db.delete("api_credentials_last_used", doc._id)));
		return { done: false, deletedCount: apiCredentialUsages.length };
	}

	const apiCredentials = await ctx.db
		.query("api_credentials")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (apiCredentials.length > 0) {
		await Promise.all(apiCredentials.map((doc) => ctx.db.delete("api_credentials", doc._id)));
		return { done: false, deletedCount: apiCredentials.length };
	}

	const publicApiGrants = await ctx.db
		.query("public_api_grants")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (publicApiGrants.length > 0) {
		await Promise.all(publicApiGrants.map((doc) => ctx.db.delete("public_api_grants", doc._id)));
		return { done: false, deletedCount: publicApiGrants.length };
	}

	// Stage cleanup hands its object keys and upload windows to the deletion ledger before
	// the later asset pass removes the remaining asset docs.
	const fileWriteStages = await ctx.db
		.query("public_api_file_write_stages")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (fileWriteStages.length > 0) {
		for (const stage of fileWriteStages) {
			await public_api_db_cleanup_file_write_stage({ ctx, stage });
		}
		return { done: false, deletedCount: fileWriteStages.length };
	}

	// Disable installs before any plugin-owned family drains. Keep the disabled status until the
	// later session and installation passes remove these records.
	const enabledPluginInstallations = await ctx.db
		.query("plugins_workspace_installations")
		.withIndex("by_organization_workspace_status_pluginName", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("status", "enabled"),
		)
		.take(batchSize);
	if (enabledPluginInstallations.length > 0) {
		const disabledAt = Date.now();
		for (const installation of enabledPluginInstallations) {
			await ctx.db.patch("plugins_workspace_installations", installation._id, {
				status: "disabled",
				updatedAt: disabledAt,
			});
		}

		return { done: false, deletedCount: enabledPluginInstallations.length };
	}

	const pluginRunCalls = await ctx.db
		.query("plugins_event_run_calls")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (pluginRunCalls.length > 0) {
		await Promise.all(pluginRunCalls.map((doc) => ctx.db.delete("plugins_event_run_calls", doc._id)));
		return { done: false, deletedCount: pluginRunCalls.length };
	}

	// Plugin runs execute on the plugins-runtime workpool component; cancel
	// queued work before deleting the tracking docs.
	const pluginRun = await ctx.db
		.query("plugins_event_runs")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.first();
	if (pluginRun) {
		if (pluginRun.workId)
			await (
				pluginRun.event === "schedule.interval.elapsed" ? plugins_scheduled_runs_workpool : plugins_runtime_workpool
			).cancel(ctx, pluginRun.workId);
		const activity = await activities_db_require_by_source_id(ctx, pluginRun._id);
		const deleted = await activities_db_delete(ctx, activity._id);
		if (!deleted.done) return { done: false, deletedCount: deleted.deletedCount };
		// Shared recovery may run between purge passes, so never leave an Activity without its run.
		await ctx.db.delete("plugins_event_runs", pluginRun._id);
		return { done: false, deletedCount: deleted.deletedCount + 1 };
	}

	const pluginHandlers = await ctx.db
		.query("plugins_workspace_event_handlers")
		.withIndex("by_organization_workspace_installation", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (pluginHandlers.length > 0) {
		await Promise.all(pluginHandlers.map((doc) => ctx.db.delete("plugins_workspace_event_handlers", doc._id)));
		return { done: false, deletedCount: pluginHandlers.length };
	}

	const pluginSecrets = await ctx.db
		.query("plugins_workspace_installation_secrets")
		.withIndex("by_organization_workspace_installation", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (pluginSecrets.length > 0) {
		await Promise.all(pluginSecrets.map((doc) => ctx.db.delete("plugins_workspace_installation_secrets", doc._id)));
		return { done: false, deletedCount: pluginSecrets.length };
	}

	const mcpServers = await ctx.db
		.query("plugins_mcp_servers")
		.withIndex("by_organization_workspace_installation", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (mcpServers.length > 0) {
		await Promise.all(mcpServers.map((doc) => ctx.db.delete("plugins_mcp_servers", doc._id)));
		return { done: false, deletedCount: mcpServers.length };
	}

	for (const tableName of [
		"mcp_custom_servers",
		"mcp_custom_server_secrets",
		"plugins_mcp_oauth_pending",
		"plugins_mcp_calls",
		"ai_chat_ui_calls",
	] as const) {
		const docs = await ctx.db
			.query(tableName)
			.withIndex("by_organization_workspace_user", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
			)
			.take(batchSize);
		if (docs.length > 0) {
			await Promise.all(docs.map((doc) => ctx.db.delete(tableName, doc._id)));
			return { done: false, deletedCount: docs.length };
		}
	}

	const mcpGrants = await ctx.db
		.query("plugins_mcp_oauth_grants")
		.withIndex("by_organization_workspace_user", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (mcpGrants.length > 0) {
		for (const grant of mcpGrants) {
			await plugins_mcp_db_revoke_grant(ctx, grant);
		}
		return { done: false, deletedCount: mcpGrants.length };
	}

	// External writers cannot publish through the workspace fence. Drain their children first.
	for (const tableName of [
		"plugins_external_file_receipts",
		"plugins_external_file_writers",
		"plugin_service_grant_requests",
	] as const) {
		const docs = await ctx.db
			.query(tableName)
			.withIndex("by_organization_workspace_installation", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
			)
			.take(batchSize);
		if (docs.length > 0) {
			await Promise.all(docs.map((doc) => ctx.db.delete(tableName, doc._id)));
			return { done: false, deletedCount: docs.length };
		}
	}

	const pluginFilePair = await ctx.db
		.query("plugins_file_pairs")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.first();
	if (pluginFilePair) return await plugins_file_grants_db_drain_pair(ctx, { pair: pluginFilePair, batchSize });
	for (const table of ["plugins_file_grant_jobs", "plugins_file_authority_versions"] as const) {
		const row = await ctx.db
			.query(table)
			.withIndex("by_organization_workspace", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
			)
			.first();
		if (row) await ctx.db.delete(table, row._id);
	}

	// Stored plugin documents, their reservations, tombstones, accounting docs, and service grants.
	// One pass covers every installation in the workspace, and it runs before the installations
	// below so no row is left pointing at an installation that is already gone.
	const pluginData = await plugins_data_db_drain_batch(ctx, {
		organizationId,
		workspaceId,
		installationId: null,
		batchSize,
	});
	if (!pluginData.done) {
		return { done: false, deletedCount: pluginData.deletedCount };
	}
	const pluginVolumes = await plugins_volumes_db_drain_batch(ctx, {
		organizationId,
		workspaceId,
		installationId: null,
		volumeId: null,
		batchSize: 200,
	});
	if (!pluginVolumes.done) return pluginVolumes;

	const pluginInstallation = await ctx.db
		.query("plugins_workspace_installations")
		.withIndex("by_organization_workspace_pluginName", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.first();
	if (pluginInstallation) {
		// One installation per pass. Its UI sessions are deleted one batch per transaction, and the
		// installation itself only once no sessions remain — so a crash mid-way never leaves
		// sessions behind without their installation.
		const pluginUiSessions = await ctx.db
			.query("plugins_ui_sessions")
			.withIndex("by_installation", (q) => q.eq("installationId", pluginInstallation._id))
			.take(batchSize);
		if (pluginUiSessions.length > 0) {
			await Promise.all(pluginUiSessions.map((doc) => ctx.db.delete("plugins_ui_sessions", doc._id)));
			return { done: false, deletedCount: pluginUiSessions.length };
		}
		const mounts = await ctx.db
			.query("plugins_mounts")
			.withIndex("by_organization_workspace_installation", (q) =>
				q
					.eq("organizationId", organizationId)
					.eq("workspaceId", workspaceId)
					.eq("installationId", pluginInstallation._id),
			)
			.take(batchSize);
		for (const mount of mounts) await ctx.db.delete("plugins_mounts", mount._id);
		if (mounts.length > 0) return { done: false, deletedCount: mounts.length };
		const volumeUsage = await ctx.db
			.query("plugins_volume_usage")
			.withIndex("by_organization_workspace_installation", (q) =>
				q
					.eq("organizationId", organizationId)
					.eq("workspaceId", workspaceId)
					.eq("installationId", pluginInstallation._id),
			)
			.unique();
		if (volumeUsage) {
			await ctx.db.delete("plugins_volume_usage", volumeUsage._id);
			return { done: false, deletedCount: 1 };
		}
		await access_control_changes_db_delete_scope_heads(ctx, [
			{ kind: "installation", installationId: pluginInstallation._id },
		]);
		await ctx.db.delete("plugins_workspace_installations", pluginInstallation._id);
		return { done: false, deletedCount: 1 };
	}

	const deletedChannels = await channels_db_purge_workspace_batch(ctx, { organizationId, workspaceId, batchSize });
	if (deletedChannels > 0) return { done: false, deletedCount: deletedChannels };

	// File-derived content and snapshot docs are removed before jobs, assets,
	// and file nodes, which are cleaned up at the end of this helper.
	// The workspace purge fence stops publishers. Drain their children before removing each run.
	const indexRun = await ctx.db
		.query("files_index_runs")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.first();
	if (indexRun) {
		const candidates = await ctx.db
			.query("files_index_candidates")
			.withIndex("by_run", (q) => q.eq("runId", indexRun._id))
			.paginate({ cursor: null, numItems: Math.min(batchSize, 32), maximumBytesRead: 512 * 1024 });
		for (const candidate of candidates.page) await ctx.db.delete("files_index_candidates", candidate._id);
		if (candidates.page.length > 0) return { done: false, deletedCount: candidates.page.length };
		const input = await ctx.db
			.query("files_index_inputs")
			.withIndex("by_run", (q) => q.eq("runId", indexRun._id))
			.unique();
		if (input) await ctx.db.delete("files_index_inputs", input._id);
		const slot = await ctx.db
			.query("files_move_workspace_slots")
			.withIndex("by_workspace", (q) => q.eq("organizationId", organizationId).eq("workspaceId", workspaceId))
			.unique();
		if (slot && "indexRunId" in slot && slot.indexRunId === indexRun._id)
			await ctx.db.replace("files_move_workspace_slots", slot._id, {
				organizationId,
				workspaceId,
				cohortId: null,
			});
		await ctx.db.delete("files_index_runs", indexRun._id);
		return { done: false, deletedCount: 1 + (input ? 1 : 0) };
	}
	for (const table of ["files_index_states", "files_index_tickets", "files_content_save_requests"] as const) {
		const docs = await ctx.db
			.query(table)
			.withIndex("by_organization_workspace", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
			)
			.take(batchSize);
		if (docs.length > 0) {
			for (const doc of docs) await ctx.db.delete(table, doc._id);
			return { done: false, deletedCount: docs.length };
		}
	}
	// Full maps are large. Delete each map before reading the next. Continue in a later pass.
	let deletedMetadataMaps = 0;
	for await (const map of ctx.db
		.query("files_metadata_maps")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)) {
		files_move_reservations_db_note_source(ctx.db, {
			table: "files_metadata_maps",
			id: map._id,
			old: { organizationId: map.organizationId, workspaceId: map.workspaceId, owner: map.owner },
		});
		await ctx.db.delete("files_metadata_maps", map._id);
		deletedMetadataMaps++;
		if (deletedMetadataMaps >= batchSize || (await files_subtree_ops_db_is_near_limits(ctx))) break;
	}
	if (deletedMetadataMaps > 0) return { done: false, deletedCount: deletedMetadataMaps };
	const metadataDocs = await ctx.db
		.query("files_metadata_docs")
		.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (metadataDocs.length > 0) {
		await Promise.all(metadataDocs.map((doc) => ctx.db.delete("files_metadata_docs", doc._id)));
		return { done: false, deletedCount: metadataDocs.length };
	}

	const plainTextChunks = await ctx.db
		.query("files_plain_text_chunks")
		.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (plainTextChunks.length > 0) {
		await Promise.all(plainTextChunks.map((doc) => ctx.db.delete("files_plain_text_chunks", doc._id)));
		return { done: false, deletedCount: plainTextChunks.length };
	}
	const pendingMetadata = await ctx.db
		.query("files_pending_metadata_docs")
		.withIndex("by_organization_workspace_target_fieldPath", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (pendingMetadata.length > 0) {
		await Promise.all(pendingMetadata.map((doc) => ctx.db.delete("files_pending_metadata_docs", doc._id)));
		return { done: false, deletedCount: pendingMetadata.length };
	}

	const pendingPlain = await ctx.db
		.query("files_pending_plain_text_chunks")
		.withIndex("by_organization_workspace_target_chunkIndex", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (pendingPlain.length > 0) {
		await Promise.all(pendingPlain.map((doc) => ctx.db.delete("files_pending_plain_text_chunks", doc._id)));
		return { done: false, deletedCount: pendingPlain.length };
	}

	const textChunks = await ctx.db
		.query("files_text_chunks")
		.withIndex("by_organization_workspace_fileNode_chunkIndex", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(Math.max(1, Math.floor(batchSize / 2)));
	if (textChunks.length > 0) {
		await Promise.all(textChunks.map((doc) => ctx.db.delete("files_text_chunks", doc._id)));
		return { done: false, deletedCount: textChunks.length * 2 };
	}

	const yjsSnapshots = await ctx.db
		.query("files_yjs_snapshots")
		.withIndex("by_organization_workspace_fileNode_sequence", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (yjsSnapshots.length > 0) {
		await Promise.all(yjsSnapshots.map((doc) => ctx.db.delete("files_yjs_snapshots", doc._id)));
		return { done: false, deletedCount: yjsSnapshots.length };
	}

	const yjsUpdates = await ctx.db
		.query("files_yjs_updates")
		.withIndex("by_organization_workspace_fileNode_sequence", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (yjsUpdates.length > 0) {
		await Promise.all(yjsUpdates.map((doc) => ctx.db.delete("files_yjs_updates", doc._id)));
		return { done: false, deletedCount: yjsUpdates.length };
	}

	const yjsLastSequences = await ctx.db
		.query("files_yjs_docs_last_sequences")
		.withIndex("by_organization_workspace_fileNode", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (yjsLastSequences.length > 0) {
		await Promise.all(yjsLastSequences.map((doc) => ctx.db.delete("files_yjs_docs_last_sequences", doc._id)));
		return { done: false, deletedCount: yjsLastSequences.length };
	}

	const fileSnapshots = await ctx.db
		.query("files_snapshots")
		.withIndex("by_organization_workspace_fileNode_archivedAt", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (fileSnapshots.length > 0) {
		await Promise.all(fileSnapshots.map((doc) => ctx.db.delete("files_snapshots", doc._id)));
		return { done: false, deletedCount: fileSnapshots.length };
	}

	const fileStats = await ctx.db
		.query("file_stats")
		.withIndex("by_organization_workspace_fileNode", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (fileStats.length > 0) {
		await Promise.all(fileStats.map((doc) => ctx.db.delete("file_stats", doc._id)));
		return { done: false, deletedCount: fileStats.length };
	}

	const folderSorts = await ctx.db
		.query("files_folder_sorts")
		.withIndex("by_organization_workspace_folder", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (folderSorts.length > 0) {
		await Promise.all(folderSorts.map((doc) => ctx.db.delete("files_folder_sorts", doc._id)));
		return { done: false, deletedCount: folderSorts.length };
	}

	const updatedByDocs = await ctx.db
		.query("files_updated_by_docs")
		.withIndex("by_org_ws_archive_parent_restricted_kind_sort", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (updatedByDocs.length > 0) {
		await Promise.all(updatedByDocs.map((doc) => ctx.db.delete("files_updated_by_docs", doc._id)));
		return { done: false, deletedCount: updatedByDocs.length };
	}

	const contentHeads = await ctx.db
		.query("files_saved_content_heads")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (contentHeads.length > 0) {
		for (const head of contentHeads) await ctx.db.delete("files_saved_content_heads", head._id);
		return { done: false, deletedCount: contentHeads.length };
	}

	// Cancel materialization jobs before deleting their tracking docs.
	const materializationJobs = await ctx.db
		.query("files_content_materialization_jobs")
		.withIndex("by_organization_workspace_fileNode", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (materializationJobs.length > 0) {
		await Promise.all(materializationJobs.map((job) => files_content_materialization_workpool.cancel(ctx, job.jobId)));
		await Promise.all(materializationJobs.map((doc) => ctx.db.delete("files_content_materialization_jobs", doc._id)));
		return { done: false, deletedCount: materializationJobs.length };
	}

	// Preserve cleanup deadlines before the generic asset pass removes their source docs.
	const yjsCleanupTasks = await ctx.db
		.query("files_yjs_cleanup_tasks")
		.withIndex("by_organization_workspace_fileNode_historyPending", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(Math.min(batchSize, 32));
	if (yjsCleanupTasks.length > 0) {
		await Promise.all(yjsCleanupTasks.map((task) => files_nodes_db_handoff_yjs_cleanup_task(ctx, task)));
		return { done: false, deletedCount: yjsCleanupTasks.length };
	}

	// Stop upload conversion. Create a deletion job for each possible R2 key before deleting the
	// asset docs that store those keys.
	const assets = await ctx.db
		.query("files_r2_assets")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (assets.length > 0) {
		await Promise.all(
			assets.flatMap((asset) =>
				asset.processingWorkId ? [files_upload_conversion_workpool.cancel(ctx, asset.processingWorkId)] : [],
			),
		);
		const now = Date.now();
		await Promise.all(
			assets.map((asset) => {
				const liveR2Key =
					asset.r2Key ??
					r2_create_asset_key({
						organizationId,
						workspaceId,
						assetId: asset._id,
					});
				const uploadPutMayArriveUntil =
					(asset.uploadUrlExpiresAt ?? asset.unfinalizedExpiresAt ?? now) + r2_PUT_MAY_ARRIVE_MARGIN_MS;
				return r2_enqueue_object_deletion_job(ctx, {
					organizationId,
					workspaceId,
					r2Key: liveR2Key,
					reason: "untracked_asset_event",
					// A signed URL can create the object again after an early delete.
					putMayArriveUntil:
						asset.kind === "upload" ||
						asset.uploadUrlExpiresAt !== undefined ||
						asset.unfinalizedExpiresAt !== undefined
							? uploadPutMayArriveUntil
							: undefined,
				});
			}),
		);
		// The exact-key jobs are the durable handoff. Their scheduled action retries R2 after this
		// mutation commits, so an R2 outage never rolls the tenant purge back.
		await Promise.all(assets.map((doc) => ctx.db.delete("files_r2_assets", doc._id)));
		return { done: false, deletedCount: assets.length };
	}

	// Public links point at file nodes by id. Delete them before the file-node pass too. The purge
	// fence above already hides them from visitors.
	const shareLinks = await ctx.db
		.query("files_share_links")
		.withIndex("by_organization_workspace_node", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (shareLinks.length > 0) {
		await Promise.all(shareLinks.map((doc) => ctx.db.delete("files_share_links", doc._id)));
		return { done: false, deletedCount: shareLinks.length };
	}

	// File grants point at scope nodes by id. Delete them before the final file-node pass, including
	// when data-only reset keeps the workspace structure and never runs the structure purge.
	const permissionGrants = await ctx.db
		.query("access_control_permission_grants")
		.withIndex("by_organization_workspace_resource_user_permission", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (permissionGrants.length > 0) {
		await Promise.all(permissionGrants.map((doc) => ctx.db.delete("access_control_permission_grants", doc._id)));
		return { done: false, deletedCount: permissionGrants.length };
	}

	// File nodes are deleted last because the content, job, and asset docs above
	// can reference them.
	const fileNodes = await ctx.db
		.query("files_nodes")
		.withIndex("by_organization_workspace_parent_name_archiveOperation", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (fileNodes.length > 0) {
		await Promise.all(fileNodes.map((doc) => ctx.db.delete("files_nodes", doc._id)));
		return { done: false, deletedCount: fileNodes.length };
	}

	// Keep service attribution until no remaining upload can be mistaken for an ordinary upload.
	const serviceUploads = await public_api_service_uploads_db_drain_batch(ctx, {
		organizationId,
		workspaceId,
		batchSize,
	});
	if (!serviceUploads.done) {
		return { done: false, deletedCount: serviceUploads.deletedCount };
	}

	const pluginAccountBindings = await ctx.db
		.query("plugins_service_account_bindings")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (pluginAccountBindings.length > 0) {
		await Promise.all(pluginAccountBindings.map((doc) => ctx.db.delete("plugins_service_account_bindings", doc._id)));
		return { done: false, deletedCount: pluginAccountBindings.length };
	}

	// Keep identities until their protected files, credentials, and grants are gone.
	const serviceAccounts = await ctx.db
		.query("access_control_service_accounts")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (serviceAccounts.length > 0) {
		await access_control_changes_db_delete_scope_heads(
			ctx,
			serviceAccounts.map((doc) => ({ kind: "service_account" as const, serviceAccountId: doc._id })),
		);
		await Promise.all(serviceAccounts.map((doc) => ctx.db.delete("access_control_service_accounts", doc._id)));
		return { done: false, deletedCount: serviceAccounts.length };
	}

	const pendingReferenceCount = await db_drain_pending_references_batch(ctx, args);
	if (pendingReferenceCount > 0) return { done: false, deletedCount: pendingReferenceCount };
	const privateIdentityCount = await db_drain_private_node_identities_batch(ctx, { organizationId, workspaceId });
	if (privateIdentityCount > 0) return { done: false, deletedCount: privateIdentityCount };
	const overlayDocCount = await db_drain_pending_overlay_docs_batch(ctx, args);
	if (overlayDocCount > 0) return { done: false, deletedCount: overlayDocCount };
	// The flush deleted the share rows with their grants and nodes above. This last pass deletes the
	// rest, for example rows a dashboard edit left behind.
	const shareRows = await ctx.db
		.query("files_share_rows")
		.withIndex("by_org_ws_principal_archive_sortName_name", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (shareRows.length > 0) {
		await Promise.all(shareRows.map((doc) => ctx.db.delete("files_share_rows", doc._id)));
		return { done: false, deletedCount: shareRows.length };
	}
	// The flush deleted the Trash entries with their nodes above. This pass deletes the rest.
	const trashEntries = await ctx.db
		.query("files_trash_entries")
		.withIndex("by_org_ws_area_order_path", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (trashEntries.length > 0) {
		await Promise.all(trashEntries.map((doc) => ctx.db.delete("files_trash_entries", doc._id)));
		return { done: false, deletedCount: trashEntries.length };
	}
	// The metadata docs above are gone, so no saver adds catalog deltas now. Delete the marker first:
	// its scheduled compactor and rebuild jobs then do nothing.
	for (const table of ["files_metadata_catalog_compactors", "files_metadata_catalog_deltas"] as const) {
		const docs = await ctx.db
			.query(table)
			.withIndex("by_org_ws", (q) => q.eq("organizationId", organizationId).eq("workspaceId", workspaceId))
			.take(batchSize);
		if (docs.length > 0) {
			await Promise.all(docs.map((doc) => ctx.db.delete(table, doc._id)));
			return { done: false, deletedCount: docs.length };
		}
	}
	const catalogRows = await ctx.db
		.query("files_metadata_catalog")
		.withIndex("by_org_ws_family_parent_lower_field_value", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (catalogRows.length > 0) {
		await Promise.all(catalogRows.map((doc) => ctx.db.delete("files_metadata_catalog", doc._id)));
		return { done: false, deletedCount: catalogRows.length };
	}
	const releasedPrivateCount = await files_private_storage_db_release_purged_resources(ctx, args);
	if (releasedPrivateCount > 0) return { done: false, deletedCount: releasedPrivateCount };
	const pendingReviewVersions = await ctx.db
		.query("files_pending_review_versions")
		.withIndex("by_organization_workspace_user", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.take(batchSize);
	if (pendingReviewVersions.length > 0) {
		await Promise.all(
			pendingReviewVersions.map((version) => ctx.db.delete("files_pending_review_versions", version._id)),
		);
		return { done: false, deletedCount: pendingReviewVersions.length };
	}
	// Keep monotonic upload budgets until every service target and asset is gone. An R2 event may
	// still settle accepted bytes during a workspace's retention window. A preserved data-reset
	// workspace also starts with fresh upload budgets after its content has been cleared.
	for (const quotaName of [
		"stored_file_bytes",
		"files_private_user_bytes",
		"files_private_workspace_bytes",
		"files_private_nodes",
	] as const) {
		const quotaDocs = await ctx.db
			.query("quotas")
			.withIndex("by_workspace_retiredAt_quotaName", (q) =>
				q.eq("workspaceId", workspaceId).eq("retiredAt", undefined).eq("quotaName", quotaName),
			)
			.take(batchSize);
		if (quotaDocs.length > 0) {
			await Promise.all(quotaDocs.map((doc) => quotas_db_delete(ctx, doc)));
			return { done: false, deletedCount: quotaDocs.length };
		}
	}

	const mediaVersion = await ctx.db
		.query("files_media_validation_versions")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.unique();
	if (mediaVersion) await ctx.db.delete("files_media_validation_versions", mediaVersion._id);
	const contentVersion = await ctx.db
		.query("files_content_versions")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.unique();
	if (contentVersion) await ctx.db.delete("files_content_versions", contentVersion._id);
	const accessVersion = await ctx.db
		.query("files_access_versions")
		.withIndex("by_organization_workspace", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.unique();
	if (accessVersion) await ctx.db.delete("files_access_versions", accessVersion._id);
	await access_control_changes_db_delete_scope_heads(ctx, [{ kind: "workspace", organizationId, workspaceId }]);
	const reviewFactState = await files_pending_review_facts_db_get_state(ctx.db, { organizationId, workspaceId });
	if (reviewFactState) await ctx.db.delete("files_pending_review_fact_state", reviewFactState._id);
	return {
		done: true,
		deletedCount:
			(mediaVersion ? 1 : 0) + (contentVersion ? 1 : 0) + (accessVersion ? 1 : 0) + (reviewFactState ? 1 : 0),
	};
}

/**
 * Clears completed queue docs for exactly one deletion scope.
 *
 * Organization and workspace deletion requests share resource indexes, so the final
 * filter below keeps one scope from consuming another scope's queue doc.
 */
async function db_delete_data_deletion_requests(
	ctx: MutationCtx,
	args:
		| { scope: "user"; userId: Id<"users"> }
		| { scope: "organization"; organizationId: Id<"organizations"> }
		| { scope: "workspace"; organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> },
) {
	// User deletion finalization only clears the user-scope queue doc.
	// Organization/workspace queue docs may still own tenant purge work.
	if (args.scope === "user") {
		const docs = await ctx.db
			.query("data_deletion_requests")
			.withIndex("by_user", (q) => q.eq("userId", args.userId))
			.collect();

		await Promise.all(
			docs.filter((doc) => doc.scope === "user").map((doc) => ctx.db.delete("data_deletion_requests", doc._id)),
		);

		return;
	}

	// Resource deletion cleanup is scoped by organization/workspace ids and then
	// filtered by explicit request scope so organization cleanup does not delete a
	// queued workspace purge.
	const docs = await ctx.db
		.query("data_deletion_requests")
		.withIndex(
			"by_organization_workspace",
			args.scope === "workspace"
				? (q) => q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId)
				: (q) => q.eq("organizationId", args.organizationId),
		)
		.collect();

	await Promise.all(
		docs
			.filter((doc) =>
				args.scope === "workspace"
					? doc.scope === "workspace"
					: doc.scope === "organization" && doc.workspaceId === undefined,
			)
			.map((doc) => ctx.db.delete("data_deletion_requests", doc._id)),
	);
}

/**
 * Deletes workspace structure after workspace content is gone.
 *
 * Each call removes one bounded class of docs so large workspace deletion remains
 * retryable across scheduled deletion worker runs.
 */
async function db_delete_workspace_structure_batch(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		batchSize: number;
	},
) {
	// Remove user-facing workspace notifications before removing access docs and
	// the workspace doc itself.
	const notifications = await ctx.db
		.query("notifications")
		.withIndex("by_organization_workspace_user", (q) =>
			q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
		)
		.take(args.batchSize);
	if (notifications.length > 0) {
		await Promise.all(notifications.map((doc) => ctx.db.delete("notifications", doc._id)));
		return { done: false, deletedCount: notifications.length };
	}

	// Heavy workspace content has already been purged before this helper runs.
	const memberships = await ctx.db
		.query("organizations_workspaces_users")
		.withIndex("by_workspace_user_active", (q) => q.eq("workspaceId", args.workspaceId))
		.take(args.batchSize);
	if (memberships.length > 0) {
		await Promise.all(memberships.map((doc) => ctx.db.delete("organizations_workspaces_users", doc._id)));
		return { done: false, deletedCount: memberships.length };
	}

	const workspaceQuotaDocs = await ctx.db
		.query("quotas")
		.withIndex("by_workspace_retiredAt_quotaName", (q) =>
			q.eq("workspaceId", args.workspaceId).eq("retiredAt", undefined),
		)
		.take(args.batchSize);
	if (workspaceQuotaDocs.length > 0) {
		await Promise.all(workspaceQuotaDocs.map((doc) => quotas_db_delete(ctx, doc)));
		return { done: false, deletedCount: workspaceQuotaDocs.length };
	}

	const roleAssignments = await ctx.db
		.query("access_control_role_assignments")
		.withIndex("by_organization_workspace_user", (q) =>
			q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
		)
		.take(args.batchSize);
	if (roleAssignments.length > 0) {
		await Promise.all(roleAssignments.map((doc) => ctx.db.delete("access_control_role_assignments", doc._id)));
		await files_media_validation_db_advance_version(ctx, { organizationId: args.organizationId, workspaceId: null });
		return { done: false, deletedCount: roleAssignments.length };
	}

	const permissionGrants = await ctx.db
		.query("access_control_permission_grants")
		.withIndex("by_organization_workspace_resource_user_permission", (q) =>
			q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
		)
		.take(args.batchSize);
	if (permissionGrants.length > 0) {
		await Promise.all(permissionGrants.map((doc) => ctx.db.delete("access_control_permission_grants", doc._id)));
		return { done: false, deletedCount: permissionGrants.length };
	}

	// Delete the workspace doc last so retries can continue to target the same
	// workspace id until all child structure is gone.
	const workspace = await ctx.db.get("organizations_workspaces", args.workspaceId);
	if (workspace) {
		await ctx.db.delete("organizations_workspaces", workspace._id);
		return { done: true, deletedCount: 1 };
	}

	return { done: true, deletedCount: 0 };
}

/**
 * Runs workspace deletion in two phases: content first, then structure.
 */
async function db_delete_workspace_batch(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		batchSize: number;
	},
) {
	const content = await db_purge_organization_workspace_content_batch(ctx, args);
	if (!content.done) {
		return content;
	}

	const structural = await db_delete_workspace_structure_batch(ctx, args);
	if (!structural.done) {
		return structural;
	}

	// The workspace queue doc is complete only after both content and structure
	// have been deleted.
	await db_delete_data_deletion_requests(ctx, {
		scope: "workspace",
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
	});

	return { done: true, deletedCount: content.deletedCount + structural.deletedCount };
}

/**
 * Deletes one bounded organization batch.
 *
 * Organization cleanup drains queued workspace-content purges first, then deletes
 * remaining workspace docs, organization-level structure, and finally the organization doc.
 */
async function db_delete_organization_batch(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		batchSize: number;
	},
) {
	// An organization request may include workspace purge docs that outlive their
	// workspace docs. Drain those queued content purges before scanning workspaces.
	const queuedWorkspaceRequest = await ctx.db
		.query("data_deletion_requests")
		.withIndex("by_organization_scope", (q) => q.eq("organizationId", args.organizationId).eq("scope", "workspace"))
		.first();
	if (queuedWorkspaceRequest?.workspaceId) {
		const content = await db_purge_organization_workspace_content_batch(ctx, {
			organizationId: args.organizationId,
			workspaceId: queuedWorkspaceRequest.workspaceId,
			batchSize: args.batchSize,
		});
		if (!content.done) {
			return content;
		}

		await ctx.db.delete("data_deletion_requests", queuedWorkspaceRequest._id);
		return { done: false, deletedCount: 1 };
	}

	// Existing workspace docs still need full workspace deletion before organization
	// structure can be removed.
	const workspace = await ctx.db
		.query("organizations_workspaces")
		.withIndex("by_organization_default", (q) => q.eq("organizationId", args.organizationId))
		.first();
	if (workspace) {
		const result = await db_delete_workspace_batch(ctx, {
			organizationId: args.organizationId,
			workspaceId: workspace._id,
			batchSize: args.batchSize,
		});
		return result.done ? { done: false, deletedCount: result.deletedCount } : result;
	}

	// Once workspaces are gone, remove organization-level structure in bounded
	// chunks before deleting the organization doc.
	const notifications = await ctx.db
		.query("notifications")
		.withIndex("by_organization_user_archivedAt", (q) => q.eq("organizationId", args.organizationId))
		.take(args.batchSize);
	if (notifications.length > 0) {
		await Promise.all(notifications.map((doc) => ctx.db.delete("notifications", doc._id)));
		return { done: false, deletedCount: notifications.length };
	}

	// A member's Messages repair covers the whole organization, so no workspace purge removes it.
	const memberAuthorityJobs = await ctx.db
		.query("channels_member_authority_jobs")
		.withIndex("by_organization_user", (q) => q.eq("organizationId", args.organizationId))
		.take(args.batchSize);
	if (memberAuthorityJobs.length > 0) {
		await Promise.all(memberAuthorityJobs.map((doc) => ctx.db.delete("channels_member_authority_jobs", doc._id)));
		return { done: false, deletedCount: memberAuthorityJobs.length };
	}

	const roleAssignments = await ctx.db
		.query("access_control_role_assignments")
		.withIndex("by_organization_workspace_user", (q) => q.eq("organizationId", args.organizationId))
		.take(args.batchSize);
	if (roleAssignments.length > 0) {
		await Promise.all(roleAssignments.map((doc) => ctx.db.delete("access_control_role_assignments", doc._id)));
		await files_media_validation_db_advance_version(ctx, { organizationId: args.organizationId, workspaceId: null });
		return { done: false, deletedCount: roleAssignments.length };
	}

	const permissionGrants = await ctx.db
		.query("access_control_permission_grants")
		.withIndex("by_organization_workspace_resource_user_permission", (q) => q.eq("organizationId", args.organizationId))
		.take(args.batchSize);
	if (permissionGrants.length > 0) {
		await Promise.all(permissionGrants.map((doc) => ctx.db.delete("access_control_permission_grants", doc._id)));
		if (permissionGrants.some((grant) => grant.resourceKind === "file" && grant.principalKind !== "service_account")) {
			await files_media_validation_db_advance_version(ctx, { organizationId: args.organizationId, workspaceId: null });
		}
		return { done: false, deletedCount: permissionGrants.length };
	}

	const customRoles = await ctx.db
		.query("access_control_roles")
		.withIndex("by_organization_normalizedName", (q) => q.eq("organizationId", args.organizationId))
		.take(args.batchSize);
	if (customRoles.length > 0) {
		await Promise.all(customRoles.map((doc) => ctx.db.delete("access_control_roles", doc._id)));
		await files_media_validation_db_advance_version(ctx, { organizationId: args.organizationId, workspaceId: null });
		return { done: false, deletedCount: customRoles.length };
	}

	const quotaDocs = await ctx.db
		.query("quotas")
		.withIndex("by_organization_retiredAt", (q) =>
			q.eq("organizationId", args.organizationId).eq("retiredAt", undefined),
		)
		.take(args.batchSize);
	if (quotaDocs.length > 0) {
		await Promise.all(quotaDocs.map((doc) => quotas_db_delete(ctx, doc)));
		return { done: false, deletedCount: quotaDocs.length };
	}

	// The policy has no workspace, so the workspace purge cannot reach it.
	const integrationPolicy = await ctx.db
		.query("organizations_integration_policies")
		.withIndex("by_organization", (q) => q.eq("organizationId", args.organizationId))
		.first();
	if (integrationPolicy) {
		await ctx.db.delete("organizations_integration_policies", integrationPolicy._id);
		return { done: false, deletedCount: 1 };
	}

	// Delete the organization doc last so retries can continue to target the same
	// organization id until all scoped docs are gone.
	const organization = await ctx.db.get("organizations", args.organizationId);
	if (organization) {
		const mediaVersion = await ctx.db
			.query("files_media_validation_versions")
			.withIndex("by_organization_workspace", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", null),
			)
			.unique();
		if (mediaVersion) await ctx.db.delete("files_media_validation_versions", mediaVersion._id);
		const accessVersion = await ctx.db
			.query("files_access_versions")
			.withIndex("by_organization_workspace", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", null),
			)
			.unique();
		if (accessVersion) await ctx.db.delete("files_access_versions", accessVersion._id);
		// Organization-wide work has no workspace purge to remove it.
		for (const table of [
			"channels_authority_jobs",
			"channels_authority_versions",
			"plugins_file_grant_jobs",
			"plugins_file_authority_versions",
		] as const) {
			const row = await ctx.db
				.query(table)
				.withIndex("by_organization_workspace", (q) =>
					q.eq("organizationId", args.organizationId).eq("workspaceId", null),
				)
				.unique();
			if (row) await ctx.db.delete(table, row._id);
		}
		await access_control_changes_db_delete_scope_heads(ctx, [
			{ kind: "organization", organizationId: args.organizationId },
		]);
		await ctx.db.delete("organizations", args.organizationId);
		return { done: true, deletedCount: 1 };
	}

	return { done: true, deletedCount: 0 };
}

/**
 * Phase 1 for an owned non-default organization during account deletion.
 *
 * The user-facing account deletion flow asks the owner to transfer or delete
 * owned organizations first. Internal/admin deletion paths can still reach this
 * helper with an owned organization. In that case, queue the organization for the
 * phase-2 purge worker, remove access docs and memberships immediately, and
 * release the owner's organization quota slot. The organization/workspace docs and
 * heavy content are left for the queued organization purge.
 */
async function db_queue_organization_deletion_for_owner_account_deletion(
	ctx: MutationCtx,
	args: {
		organizationOwnerUserId: Id<"users">;
		organization: Doc<"organizations">;
		now: number;
		fileGrantBudget: number;
	},
) {
	// Do the immediate organization cleanup in parallel:
	// - create or reuse the organization-scope queue doc;
	// - remove role docs and permission docs (file grants only up to the budget) so the organization
	//   is no longer usable;
	// - remove workspace memberships and keep the affected user ids for default
	//   tenant checks below.
	let workspaceFenced = false;
	const [, assignments, fileGrants, roles, userIdsPerWorkspace] = await Promise.all([
		data_deletion_db_request(ctx, {
			userId: args.organizationOwnerUserId,
			organizationId: args.organization._id,
			scope: "organization",
		}),
		ctx.db
			.query("access_control_role_assignments")
			.withIndex("by_organization_workspace_user", (q) => q.eq("organizationId", args.organization._id))
			.collect()
			.then((docs) => Promise.all(docs.map((doc) => ctx.db.delete("access_control_role_assignments", doc._id)))),
		// Delete every grant now, except file grants past the budget: the flush deletes the share row of
		// each file grant. Public and service account grants go first, since they need no membership.
		// The order is per organization only. A grant left behind gives no access (see the
		// data-deletion skill) and waits for the queued purge.
		ctx.db
			.query("access_control_permission_grants")
			.withIndex("by_organization_workspace_resource_user_permission", (q) =>
				q.eq("organizationId", args.organization._id),
			)
			.collect()
			.then(async (docs) => {
				const fileGrants = docs
					.filter((grant) => grant.resourceKind === "file")
					.sort(
						(a, b) =>
							Number(a.principalKind === "user" || a.principalKind === "role") -
							Number(b.principalKind === "user" || b.principalKind === "role"),
					)
					.slice(0, args.fileGrantBudget);
				const deleted = [...docs.filter((grant) => grant.resourceKind !== "file"), ...fileGrants];
				await Promise.all(deleted.map((doc) => ctx.db.delete("access_control_permission_grants", doc._id)));
				return fileGrants;
			}),
		ctx.db
			.query("access_control_roles")
			.withIndex("by_organization_normalizedName", (q) => q.eq("organizationId", args.organization._id))
			.collect()
			.then((docs) => Promise.all(docs.map((doc) => ctx.db.delete("access_control_roles", doc._id)))),
		ctx.db
			.query("organizations_workspaces")
			.withIndex("by_organization_default", (q) => q.eq("organizationId", args.organization._id))
			.collect()
			.then((organizationWorkspaces) =>
				Promise.all(
					organizationWorkspaces.map(async (workspace) => {
						// Keep delayed purge from leaving live plugin authority after account deletion
						// removes every member from this retained workspace.
						if (workspace.pluginDataPurgeStartedAt === undefined) {
							await ctx.db.patch("organizations_workspaces", workspace._id, {
								pluginDataPurgeStartedAt: args.now,
							});
							await files_media_validation_db_advance_version(ctx, {
								organizationId: args.organization._id,
								workspaceId: workspace._id,
							});
							workspaceFenced = true;
						}

						const workspaceUsers = await ctx.db
							.query("organizations_workspaces_users")
							.withIndex("by_workspace_user_active", (q) => q.eq("workspaceId", workspace._id))
							.collect();

						await Promise.all(
							workspaceUsers.map((workspaceUser) => ctx.db.delete("organizations_workspaces_users", workspaceUser._id)),
						);

						return workspaceUsers.map((workspaceUser) => workspaceUser.userId);
					}),
				),
			),
	]);

	if (
		workspaceFenced ||
		assignments.length > 0 ||
		fileGrants.some((grant) => grant.principalKind !== "service_account") ||
		roles.length > 0 ||
		userIdsPerWorkspace.some((ids) => ids.length > 0)
	) {
		await files_media_validation_db_advance_version(ctx, { organizationId: args.organization._id, workspaceId: null });
	}
	await access_control_changes_db_record(ctx, [
		{
			scope: { kind: "organization", organizationId: args.organization._id },
			event: { kind: "revoked", reason: "organization_deleted" },
		},
	]);

	// The owner consumed one `extra_organizations` quota slot for this organization.
	// Release it now because the organization is already queued for deletion and no
	// longer usable by members.
	const quota = await quotas_db_get(ctx, {
		quotaName: "extra_organizations",
		userId: args.organizationOwnerUserId,
	});
	if (quota.usedCount > 0) {
		await ctx.db.patch("quotas", quota._id, {
			usedCount: quota.usedCount - 1,
			updatedAt: args.now,
		});
	}

	// Removing memberships can leave affected users without a usable default
	// tenant if this organization was their only remaining organization. Re-check each
	// affected user after membership removal.
	for (const userId of new Set<Id<"users">>(userIdsPerWorkspace.flat())) {
		await db_ensure_default_organization_and_workspace_for_user(ctx, {
			userId,
			now: args.now,
		});
	}

	return fileGrants.length;
}

/**
 * Phase 1 for the user account itself.
 *
 * This marks the user as deleted and deactivates memberships, but keeps the
 * user doc and tenant docs in place during the retention window. That keeps the
 * deletion reversible while making the user's memberships non-effective.
 */
async function db_prepare_user_for_deletion(
	ctx: MutationCtx,
	args: {
		user: Doc<"users">;
		now: number;
	},
) {
	// Load memberships before tombstoning so the same set can be deactivated
	// together with the user doc.
	const memberships = await ctx.db
		.query("organizations_workspaces_users")
		.withIndex("by_user_organization_workspace_active", (q) => q.eq("userId", args.user._id))
		.collect();

	// A repeated phase-1 call is idempotent. Once `deletedAt` is set, do not
	// rewrite memberships again.
	if (args.user.deletedAt == null) {
		// Tombstone the user and deactivate memberships so phase 1 stays
		// reversible while phase 2 still has the affected tenants available.
		await Promise.all(
			memberships.map((membership) =>
				ctx.db.patch("organizations_workspaces_users", membership._id, {
					active: false,
					updatedAt: args.now,
				}),
			),
		);

		// This is the tombstone write: the user doc stays recoverable while `deletedAt` marks it deleted.
		await ctx.db.patch("users", args.user._id, {
			deletedAt: args.now,
		});
		await organizations_membership_lifetimes_db_record(
			ctx,
			memberships.map((membership) => ({ membership, active: false })),
		);

		// Tell subscribed plugins the account is gone. This sits inside the tombstone branch, so the
		// repeated calls that drive the rest of this deletion do not fan out again. The fan-out is
		// scheduled rather than done here: its size grows with the workspaces the user belonged to,
		// and this transaction is on a user-facing path.
		await ctx.scheduler.runAfter(0, internal.plugins_runtime.enqueue_account_deleted_runs, {
			userId: args.user._id,
		});

		// Saved browser logins do not wait for the retention window, and account recovery does not
		// bring them back. This closes live browsers and deletes the profiles in scheduled batches.
		await files_browser_db_schedule_user_deletion(ctx, { userId: args.user._id });
		// The same for MCP servers, secrets, and sign-ins. Account deletion does not purge organizations
		// the user does not own, so their docs there would stay without this.
		await ctx.scheduler.runAfter(0, internal.plugins_mcp.drain_user_mcp_docs, { userId: args.user._id });
	}

	// Remove presence docs so the tombstoned user no longer appears in rooms.
	// The presence component tolerates missing docs if another cleanup already
	// removed some of them.
	const presenceRooms = await presence.listUser(ctx, args.user._id, false, 10_000);
	await Promise.all(presenceRooms.map((room) => presence.removeRoomUser(ctx, room.roomId, args.user._id)));
}

/**
 * Stop and drain one Paste run before removing its user's memberships.
 * Completed copies belong to the workspace and stay until its content is purged.
 */
async function db_drain_user_transfer_runs_batch(ctx: MutationCtx, args: { userId: Id<"users">; batchSize: number }) {
	const run = await ctx.db
		.query("files_transfer_runs")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.first();
	if (run) {
		const purged = await files_transfer_db_delete_run_batch(ctx, { runId: run._id, batchSize: args.batchSize });
		// A retry can block this pass without deleting anything. The family is not empty yet.
		return { done: false, deletedCount: purged.deletedCount };
	}
	return { done: true, deletedCount: 0 };
}

/**
 * Stop and delete one background Bash job before removing the user's memberships. The job's Activity
 * is deleted with the row, not settled.
 */
async function db_drain_user_bash_jobs_batch(ctx: MutationCtx, args: { userId: Id<"users">; batchSize: number }) {
	const job = await ctx.db
		.query("ai_chat_bash_invocations")
		.withIndex("by_user_job", (q) => q.eq("userId", args.userId).gt("job.jobNumber", 0))
		.first();
	if (job) {
		if (job.status === "running")
			await ai_chat_files_db_request_job_stop(ctx, { invocationId: job._id, reason: "user", now: Date.now() });
		const deleted = await ai_chat_files_db_delete_job_batch(ctx, { invocationId: job._id, batchSize: args.batchSize });
		return deleted.deletedCount;
	}
	return 0;
}

/**
 * Close review workers before deleting the proposals and prepared content they use.
 */
async function db_drain_user_pending_review_runs_batch(
	ctx: MutationCtx,
	args: { userId: Id<"users">; batchSize: number },
) {
	const run = await ctx.db
		.query("files_pending_update_runs")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.first();
	if (!run) return { done: true, deletedCount: 0 };
	const purged = await files_pending_update_runs_db_delete_run_batch(ctx, {
		runId: run._id,
		batchSize: args.batchSize,
	});
	// An abort can still hold drafts without deleting anything.
	return { done: false, deletedCount: purged.deletedCount };
}

/**
 * Stop and delete one "Apply to contents" job. Items it already updated keep their new rule.
 */
async function db_drain_user_write_policy_runs_batch(ctx: MutationCtx, args: { userId: Id<"users"> }) {
	const run = await ctx.db
		.query("files_write_policy_runs")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.first();
	if (!run) return 0;
	const purged = await files_write_policy_runs_db_delete_run_batch(ctx, { runId: run._id });
	return purged.deletedCount;
}

/**
 * Stop and delete one archive or restore job. Items it already changed keep the job's archive
 * operation id, so they can still be restored or archived as one unit.
 *
 * An archive that already stamps items is left to finish, and the deletion does not wait for it.
 * Public links end only when the job stamps each file, so a stop there would leave files inside an
 * archived folder public. The stamps do not need the user, and the expired Activity deletes the run
 * later. Move and scope jobs keep running the same way.
 *
 * A Delete permanently job is left too. It may be halfway through one file, and it ends on its own
 * after that file once the user's membership is gone.
 *
 * A restore or forced archive that already changed items is stopped and left. Before it ends, it gives
 * Trash entries to the items it left in Trash, so none of them goes missing from the Trash list.
 */
async function db_drain_user_archive_runs_batch(ctx: MutationCtx, args: { userId: Id<"users"> }) {
	// Skip the stamping archives, so the user's other jobs behind them are still found.
	for await (const run of ctx.db.query("files_archive_runs").withIndex("by_user", (q) => q.eq("userId", args.userId))) {
		if (await files_trash_requests_db_hold_archive_history(ctx, run)) continue;
		if (run.active && run.kind === "archive" && run.phase === "apply" && !run.force) continue;
		if (run.active && run.kind === "purge") continue;
		if (run.active && run.phase === "apply" && (run.kind === "restore" || run.force)) {
			await files_archive_runs_db_request_stop(ctx, { runId: run._id, reason: "user", now: Date.now() });
			// A job whose op did not run yet changed nothing, and the stop ended it. Delete it below.
			if ((await ctx.db.get("files_archive_runs", run._id))?.active) continue;
		}
		const purged = await files_archive_runs_db_delete_run_batch(ctx, { runId: run._id });
		return purged.deletedCount;
	}
	return 0;
}

/**
 * Delete a batch of one branch copy's pages, then the copy doc. Returns how many docs it deleted.
 */
async function db_delete_thread_copy_batch(
	ctx: MutationCtx,
	args: { copy: Doc<"ai_chat_thread_copies">; batchSize: number },
) {
	const pages = await ctx.db
		.query("ai_chat_thread_copy_pages")
		.withIndex("by_copy_page", (q) => q.eq("copyId", args.copy._id))
		.take(args.batchSize);
	if (pages.length > 0) {
		await Promise.all(pages.map((doc) => ctx.db.delete("ai_chat_thread_copy_pages", doc._id)));
		return pages.length;
	}
	await ctx.db.delete("ai_chat_thread_copies", args.copy._id);
	return 1;
}

/**
 * Delete one bounded step of one thread, children first, even when its workspace survives or
 * membership is gone. Delete chat and account deletion both call this until the thread is gone.
 * Callers stop or wait for live work first: account deletion drains the user's runs, jobs and
 * browser calls before this pass, and Delete chat waits in `db_wait_deleting_thread`.
 * Returns `done: true` on the pass that deletes the thread doc.
 */
async function db_drain_thread_batch(
	ctx: MutationCtx,
	args: { thread: Doc<"ai_chat_threads">; batchSize: number; now: number },
) {
	const { thread } = args;

	const invocation = await ctx.db
		.query("ai_chat_bash_invocations")
		.withIndex("by_thread_toolCall", (q) => q.eq("threadId", thread._id))
		.first();
	if (invocation?.job) {
		if (invocation.status === "running")
			await ai_chat_files_db_request_job_stop(ctx, { invocationId: invocation._id, reason: "user", now: args.now });
		const deleted = await ai_chat_files_db_delete_job_batch(ctx, {
			invocationId: invocation._id,
			batchSize: args.batchSize,
		});
		return { done: false, deletedCount: deleted.deletedCount };
	}
	if (invocation) {
		const transfers = await ctx.db
			.query("ai_chat_bash_invocation_transfers")
			.withIndex("by_invocation_commandNumber", (q) => q.eq("invocationId", invocation._id))
			.take(args.batchSize);
		if (transfers.length > 0) {
			await Promise.all(transfers.map((transfer) => ctx.db.delete("ai_chat_bash_invocation_transfers", transfer._id)));
			return { done: false, deletedCount: transfers.length };
		}
		await ctx.db.delete("ai_chat_bash_invocations", invocation._id);
		return { done: false, deletedCount: 1 };
	}

	// Chat-bound Files read grants go before the read budget they spend.
	const grants = await ctx.db
		.query("public_api_grants")
		.withIndex("by_thread", (q) => q.eq("threadId", thread._id))
		.take(args.batchSize);
	if (grants.length > 0) {
		await Promise.all(grants.map((doc) => ctx.db.delete("public_api_grants", doc._id)));
		return { done: false, deletedCount: grants.length };
	}

	const codeReadBudgets = await ctx.db
		.query("ai_chat_code_read_budgets")
		.withIndex("by_thread", (q) => q.eq("threadId", thread._id))
		.take(args.batchSize);
	if (codeReadBudgets.length > 0) {
		await Promise.all(codeReadBudgets.map((doc) => ctx.db.delete("ai_chat_code_read_budgets", doc._id)));
		return { done: false, deletedCount: codeReadBudgets.length };
	}

	// Close Files work the chat was still preparing. Without the thread it would fail its source
	// check later anyway. Completed proposals and their source fields stay.
	const preparingIngestions = await ctx.db
		.query("files_ingestion_receipts")
		.withIndex("by_thread_state", (q) => q.eq("threadId", thread._id).eq("state.kind", "preparing"))
		.take(Math.min(args.batchSize, 8));
	if (preparingIngestions.length > 0) {
		for (const receipt of preparingIngestions) await files_ingestion_db_abort_receipt(ctx, receipt);
		return { done: false, deletedCount: preparingIngestions.length };
	}

	const preparingBatches = await ctx.db
		.query("files_pending_update_operation_batches")
		.withIndex("by_agentThread_expiresAt", (q) => q.eq("agentSource.threadId", thread._id).gt("expiresAt", args.now))
		.take(Math.min(args.batchSize, 8));
	if (preparingBatches.length > 0) {
		for (const batch of preparingBatches)
			await files_db_expire_pending_update_operation_batch(ctx, { operationBatchId: batch._id });
		return { done: false, deletedCount: preparingBatches.length };
	}

	// Scratch bytes and messages can each approach 1 MiB.
	const contents = await ctx.db
		.query("ai_chat_files_content")
		.withIndex("by_thread_fileNode", (q) => q.eq("threadId", thread._id))
		.take(Math.min(args.batchSize, 8));
	if (contents.length > 0) {
		await Promise.all(contents.map((doc) => ctx.db.delete("ai_chat_files_content", doc._id)));
		return { done: false, deletedCount: contents.length };
	}

	const files = await ctx.db
		.query("ai_chat_files")
		.withIndex("by_thread_path", (q) => q.eq("threadId", thread._id))
		.take(args.batchSize);
	if (files.length > 0) {
		await Promise.all(files.map((doc) => ctx.db.delete("ai_chat_files", doc._id)));
		return { done: false, deletedCount: files.length };
	}

	// Stored tool outputs go before the runs. Removing an object's last owner queues its R2
	// deletion, and that job gives the quota back.
	const outputOwners = await ctx.db
		.query("ai_chat_output_owners")
		.withIndex("by_thread", (q) => q.eq("threadId", thread._id))
		.take(Math.min(args.batchSize, 32));
	if (outputOwners.length > 0) {
		// Remove in sequence: owners of one object update the same object doc.
		for (const owner of outputOwners) {
			await ai_chat_outputs_db_remove_owner(ctx, owner);
		}
		return { done: false, deletedCount: outputOwners.length };
	}
	// "reserved" and "uploading" sort after "ready"; "deleting" sorts before it and is left to its job.
	const unattachedOutputs = await ctx.db
		.query("ai_chat_output_objects")
		.withIndex("by_thread_state", (q) => q.eq("threadId", thread._id).gt("state.kind", "ready"))
		.take(Math.min(args.batchSize, 32));
	if (unattachedOutputs.length > 0) {
		for (const object of unattachedOutputs) {
			await ai_chat_outputs_db_drop_unattached_object(ctx, object);
		}
		return { done: false, deletedCount: unattachedOutputs.length };
	}

	const runs = await ctx.db
		.query("ai_chat_runs")
		.withIndex("by_thread_status", (q) => q.eq("threadId", thread._id))
		.take(args.batchSize);
	if (runs.length > 0) {
		await Promise.all(runs.map((doc) => ctx.db.delete("ai_chat_runs", doc._id)));
		return { done: false, deletedCount: runs.length };
	}

	// An aborted branch copy leaves its copy doc and pages on the target chat.
	const copy = await ctx.db
		.query("ai_chat_thread_copies")
		.withIndex("by_target", (q) => q.eq("targetThreadId", thread._id))
		.first();
	if (copy) {
		const deletedCount = await db_delete_thread_copy_batch(ctx, { copy, batchSize: args.batchSize });
		return { done: false, deletedCount };
	}

	// The MCP call log is part of the chat, so it goes with it.
	const mcpCalls = await ctx.db
		.query("plugins_mcp_calls")
		.withIndex("by_thread", (q) => q.eq("threadId", thread._id))
		.take(args.batchSize);
	if (mcpCalls.length > 0) {
		await Promise.all(mcpCalls.map((doc) => ctx.db.delete("plugins_mcp_calls", doc._id)));
		return { done: false, deletedCount: mcpCalls.length };
	}

	// A UI call waiting for the member's tab is part of the chat too.
	const uiCalls = await ctx.db
		.query("ai_chat_ui_calls")
		.withIndex("by_thread", (q) => q.eq("threadId", thread._id))
		.take(args.batchSize);
	if (uiCalls.length > 0) {
		await Promise.all(uiCalls.map((doc) => ctx.db.delete("ai_chat_ui_calls", doc._id)));
		return { done: false, deletedCount: uiCalls.length };
	}

	// A reply step can be close to 1 MiB, so delete a few per pass.
	const steps = await ctx.db
		.query("ai_chat_run_steps")
		.withIndex("by_thread", (q) => q.eq("threadId", thread._id))
		.take(Math.min(args.batchSize, 8));
	if (steps.length > 0) {
		await Promise.all(steps.map((doc) => ctx.db.delete("ai_chat_run_steps", doc._id)));
		return { done: false, deletedCount: steps.length };
	}

	const inbox = await ctx.db
		.query("ai_chat_run_inbox")
		.withIndex("by_thread_state", (q) => q.eq("threadId", thread._id))
		.take(args.batchSize);
	if (inbox.length > 0) {
		await Promise.all(inbox.map((doc) => ctx.db.delete("ai_chat_run_inbox", doc._id)));
		return { done: false, deletedCount: inbox.length };
	}

	const toolReceipts = await ctx.db
		.query("ai_chat_tool_receipts")
		.withIndex("by_thread_opKey", (q) => q.eq("threadId", thread._id))
		.take(args.batchSize);
	if (toolReceipts.length > 0) {
		await Promise.all(toolReceipts.map((doc) => ctx.db.delete("ai_chat_tool_receipts", doc._id)));
		return { done: false, deletedCount: toolReceipts.length };
	}

	const compactions = await ctx.db
		.query("ai_chat_compactions")
		.withIndex("by_thread_tailNode", (q) => q.eq("threadId", thread._id))
		.take(args.batchSize);
	if (compactions.length > 0) {
		await Promise.all(compactions.map((doc) => ctx.db.delete("ai_chat_compactions", doc._id)));
		return { done: false, deletedCount: compactions.length };
	}

	const messages = await ctx.db
		.query("ai_chat_threads_messages_aisdk_5")
		.withIndex("by_organization_workspace_thread", (q) =>
			q.eq("organizationId", thread.organizationId).eq("workspaceId", thread.workspaceId).eq("threadId", thread._id),
		)
		.take(Math.min(args.batchSize, 8));
	if (messages.length > 0) {
		await Promise.all(messages.map((doc) => ctx.db.delete("ai_chat_threads_messages_aisdk_5", doc._id)));
		return { done: false, deletedCount: messages.length };
	}

	const transcripts = await ctx.db
		.query("ai_chat_bash_shell_transcripts")
		.withIndex("by_organization_workspace_thread", (q) =>
			q.eq("organizationId", thread.organizationId).eq("workspaceId", thread.workspaceId).eq("threadId", thread._id),
		)
		.take(Math.min(args.batchSize, 8));
	if (transcripts.length > 0) {
		await Promise.all(transcripts.map((doc) => ctx.db.delete("ai_chat_bash_shell_transcripts", doc._id)));
		return { done: false, deletedCount: transcripts.length };
	}

	const shells = await ctx.db
		.query("ai_chat_bash_shells")
		.withIndex("by_thread_name", (q) => q.eq("threadId", thread._id))
		.take(Math.min(args.batchSize, 32));
	if (shells.length > 0) {
		await Promise.all(shells.map((doc) => ctx.db.delete("ai_chat_bash_shells", doc._id)));
		return { done: false, deletedCount: shells.length };
	}

	await ctx.db.delete("ai_chat_threads", thread._id);
	return { done: true, deletedCount: 1 };
}

/**
 * Wait until live work of a chat that Delete chat marked has ended. Returns `null` when nothing is
 * live, so the drain can delete the next step. The chat's doors already refuse new work, so each
 * wait here ends by itself.
 */
async function db_wait_deleting_thread(ctx: MutationCtx, args: { thread: Doc<"ai_chat_threads">; now: number }) {
	const { thread } = args;

	// Delete chat stopped the live run. Its action saves its last step and ends it. A run whose
	// lease passed without a run end is ended by the `end expired chat runs` cron.
	for (const status of ["running", "stopping"] as const) {
		const runs = await ctx.db
			.query("ai_chat_runs")
			.withIndex("by_thread_status", (q) => q.eq("threadId", thread._id).eq("status", status))
			.take(DELETE_CHAT_WAIT_BATCH_SIZE);
		if (runs.some((run) => run.leaseExpiresAt > args.now)) return { done: false, deletedCount: 0 };
	}

	// Stop the Files transfers the chat's commands started, and their retries, and wait until each
	// one ends. The transfers stay in Activity; only their links to the chat are deleted later.
	const organizationId = ctx.db.normalizeId("organizations", thread.organizationId);
	const workspaceId = ctx.db.normalizeId("organizations_workspaces", thread.workspaceId);
	if (!organizationId || !workspaceId) {
		throw should_never_happen("Chat thread has invalid tenant ids", { threadId: thread._id });
	}
	const transferLinks = await ctx.db
		.query("ai_chat_bash_invocation_transfers")
		.withIndex("by_organization_workspace_thread", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("threadId", thread._id),
		)
		.take(DELETE_CHAT_WAIT_BATCH_SIZE);
	let transferRunning = false;
	const runIds = transferLinks.map((link) => link.runId);
	for (let index = 0; index < runIds.length && index < DELETE_CHAT_WAIT_BATCH_SIZE; index++) {
		const runId = runIds[index]!;
		const activity = await activities_db_get_by_source_id(ctx, runId);
		if (
			activity &&
			(activity.status === "queued" ||
				activity.status === "running" ||
				activity.status === "awaiting_input" ||
				activity.status === "stopping")
		) {
			transferRunning = true;
			await files_transfer_db_request_stop(ctx, { runId, reason: "user", now: args.now });
		}
		const retries = await ctx.db
			.query("files_transfer_runs")
			.withIndex("by_retryOf", (q) => q.eq("retryOf", runId))
			.take(DELETE_CHAT_WAIT_BATCH_SIZE);
		runIds.push(...retries.map((retry) => retry._id));
	}
	if (transferRunning) return { done: false, deletedCount: 0 };

	// The drain deletes invocations in this order. A foreground command ends by itself, or its
	// scheduled interrupt ends it at the deadline.
	const invocation = await ctx.db
		.query("ai_chat_bash_invocations")
		.withIndex("by_thread_toolCall", (q) => q.eq("threadId", thread._id))
		.first();
	if (invocation && !invocation.job && invocation.status === "running" && invocation.deadlineAt > args.now)
		return { done: false, deletedCount: 0 };

	const browserInvocations = await ctx.db
		.query("ai_chat_browser_invocations")
		.withIndex("by_thread_toolCall", (q) => q.eq("threadId", thread._id))
		.take(DELETE_CHAT_WAIT_BATCH_SIZE);
	if (browserInvocations.length > 0)
		return await ai_chat_files_db_delete_browser_invocations({
			ctx,
			invocations: browserInvocations,
			options: { cloudCommands: "wait" },
		});

	return null;
}

/**
 * Delete chat's drain. Each run does one wait check or one bounded delete step, then schedules
 * the next run until the thread doc is gone.
 */
export const drain_deleting_thread = internalMutation({
	args: {
		threadId: v.id("ai_chat_threads"),
		_test_now: v.optional(v.number()),
		_test_disableReschedule: v.optional(v.boolean()),
	},
	returns: v.object({ done: v.boolean(), deletedCount: v.number() }),
	handler: async (ctx, args) => {
		const thread = await ctx.db.get("ai_chat_threads", args.threadId);
		if (!thread || thread.deletingAt === undefined) return { done: true, deletedCount: 0 };
		if (await files_draft_split_paused(ctx)) {
			if (!args._test_disableReschedule)
				await ctx.scheduler.runAfter(DELETE_CHAT_WAIT_MS, internal.data_deletion.drain_deleting_thread, args);
			return { done: false, deletedCount: 0 };
		}
		const now = args._test_now ?? Date.now();

		const step =
			(await db_wait_deleting_thread(ctx, { thread, now })) ??
			(await db_drain_thread_batch(ctx, { thread, batchSize: batch_size({}), now }));
		if (!step.done && !args._test_disableReschedule) {
			// A pass that deleted nothing is waiting for live work, so look again a little later.
			await ctx.scheduler.runAfter(
				step.deletedCount > 0 ? 0 : DELETE_CHAT_WAIT_MS,
				internal.data_deletion.drain_deleting_thread,
				{ threadId: thread._id },
			);
		}
		return step;
	},
});

/**
 * Deletes one batch of a user's plugin UI page sessions. Both user-deletion paths call this until
 * no sessions remain before running `db_finalize_deleted_user`, so finalize never has to read
 * them.
 */
async function db_drain_user_plugin_ui_sessions_batch(
	ctx: MutationCtx,
	args: { userId: Id<"users">; batchSize: number },
) {
	const sessions = await ctx.db
		.query("plugins_ui_sessions")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	await Promise.all(sessions.map((doc) => ctx.db.delete("plugins_ui_sessions", doc._id)));
	return sessions.length;
}

/**
 * Deletes one bounded publisher-doc phase. Secrets go first because repository docs are their parents.
 * Both user-deletion paths repeat this helper until it returns zero before finalization.
 */
async function db_drain_user_plugin_publisher_docs_batch(
	ctx: MutationCtx,
	args: { userId: Id<"users">; batchSize: number },
) {
	const secrets = await ctx.db
		.query("plugins_publisher_repository_secrets")
		.withIndex("by_ownerUser", (q) => q.eq("ownerUserId", args.userId))
		.take(args.batchSize);
	if (secrets.length > 0) {
		await Promise.all(secrets.map((doc) => ctx.db.delete("plugins_publisher_repository_secrets", doc._id)));
		return secrets.length;
	}

	const repositories = await ctx.db
		.query("plugins_publisher_repositories")
		.withIndex("by_ownerUser_repositoryUrl", (q) => q.eq("ownerUserId", args.userId))
		.take(args.batchSize);
	if (repositories.length > 0) {
		await Promise.all(
			repositories.map(async (doc) => {
				await ctx.db.delete("plugins_publisher_repositories", doc._id);
				if (doc.lastPublishAttempt?.reviewId) {
					await plugins_db_delete_anonymized_review_if_unlinked(ctx, doc.lastPublishAttempt.reviewId);
				}
			}),
		);
		return repositories.length;
	}

	const reviews = await ctx.db
		.query("plugins_version_reviews")
		.withIndex("by_createdBy_pluginName", (q) => q.eq("createdBy", args.userId))
		.take(args.batchSize);
	await Promise.all(
		reviews.map(async (review) => {
			const [linkedVersion, linkedAttempt] = await Promise.all([
				ctx.db
					.query("plugins_versions")
					.withIndex("by_reviewId", (q) => q.eq("reviewId", review._id))
					.first(),
				ctx.db
					.query("plugins_publisher_repositories")
					.withIndex("by_lastPublishAttempt_reviewId", (q) => q.eq("lastPublishAttempt.reviewId", review._id))
					.first(),
			]);
			// Keep the immutable decision while a global version or another publisher's attempt points at it.
			if (linkedVersion || linkedAttempt) {
				await ctx.db.patch("plugins_version_reviews", review._id, { createdBy: null });
				return;
			}
			await ctx.db.delete("plugins_version_reviews", review._id);
		}),
	);
	return reviews.length;
}

/**
 * Deletes one batch of viewer state or notifications where the deleted user is the recipient. Both user-deletion
 * paths call this until none remain before `db_finalize_deleted_user`. The per-user cap sweep in
 * `notifications.cleanup_extra_notifications` walks the `users` table, so once the user record is
 * purged its rows could never be reached again. Notifications that only name this user as the
 * actor sit in another user's inbox and stay.
 */
async function db_drain_user_inbox_batch(ctx: MutationCtx, args: { userId: Id<"users">; batchSize: number }) {
	const channels = await channels_db_drain_member_batch(ctx, { userId: args.userId });
	if (channels.drainedAny) return 1;
	const activityStates = await ctx.db
		.query("activities_user_states")
		.withIndex("by_user_activity", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	if (activityStates.length > 0) {
		await Promise.all(activityStates.map((state) => ctx.db.delete("activities_user_states", state._id)));
		return activityStates.length;
	}
	const notifications = await ctx.db
		.query("notifications")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	await Promise.all(notifications.map((doc) => ctx.db.delete("notifications", doc._id)));
	return notifications.length;
}

/**
 * Deletes one indexed batch of direct grants before finalization. A plugin-scope grant also queues
 * the existing scope cleanup, so a plugin data scope keeps a manager or is deleted.
 */
async function db_drain_user_direct_permission_grants_batch(
	ctx: MutationCtx,
	args: { userId: Id<"users">; batchSize: number },
) {
	const grants = await ctx.db
		.query("access_control_permission_grants")
		.withIndex("by_user_organization_workspace_resource_permission", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	await Promise.all(grants.map((doc) => ctx.db.delete("access_control_permission_grants", doc._id)));
	const fileScopes = new Map(
		grants.filter((grant) => grant.resourceKind === "file").map((grant) => [grant.workspaceId, grant]),
	);
	for (const grant of fileScopes.values()) {
		await files_media_validation_db_advance_version(ctx, {
			organizationId: grant.organizationId,
			workspaceId: grant.workspaceId,
		});
	}

	const scopeCleanupPairs = plugins_data_db_get_scope_cleanup_pairs(ctx, grants);
	if (scopeCleanupPairs.length > 0) {
		// Run after this batch commits, so cleanup sees every grant that survived this indexed pass.
		await ctx.scheduler.runAfter(0, internal.plugins_data.cleanup_stranded_scopes, {
			scopes: scopeCleanupPairs,
		});
	}

	return grants.length;
}

/**
 * Deletes one bounded batch of service grants owned by the deleting user.
 */
async function db_drain_user_plugin_service_grants_batch(
	ctx: MutationCtx,
	args: { userId: Id<"users">; batchSize: number },
) {
	const grants = await ctx.db
		.query("plugin_service_grants")
		.withIndex("by_actorUser", (q) => q.eq("actorUserId", args.userId))
		.take(args.batchSize);
	await Promise.all(grants.map((doc) => ctx.db.delete("plugin_service_grants", doc._id)));
	return grants.length;
}

/**
 * Drains one bounded membership or ownership-transfer batch.
 *
 * Keep organization decisions next to the membership rows. Once those rows are gone, a later
 * transaction can no longer find every organization that this user left.
 */
async function db_drain_user_memberships_batch(
	ctx: MutationCtx,
	args: { userId: Id<"users">; now: number; batchSize: number },
) {
	const memberships = await ctx.db
		.query("organizations_workspaces_users")
		.withIndex("by_user_organization_workspace_active", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	if (memberships.length === 0) {
		return 0;
	}

	const organizationIds = new Set(memberships.map((membership) => membership.organizationId));
	for (const organizationId of organizationIds) {
		const organization = await ctx.db.get("organizations", organizationId);
		if (!organization) {
			continue;
		}

		const defaultWorkspaceId = organization.defaultWorkspaceId;
		if (!defaultWorkspaceId) {
			const errorMessage = "organization.defaultWorkspaceId is not set";
			const errorData = { organizationId: organization._id };
			console.error(errorMessage, errorData);
			throw should_never_happen(errorMessage, errorData);
		}

		const remainingMembership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_active_organization_workspace_user", (q) =>
				q.eq("active", true).eq("organizationId", organization._id).eq("workspaceId", defaultWorkspaceId),
			)
			.first();
		if (!remainingMembership) {
			// Queue the tenant before deleting its last membership, so the decision survives this pass.
			await data_deletion_db_request(ctx, {
				userId: args.userId,
				organizationId: organization._id,
				scope: "organization",
				eligibleAt: args.now,
			});
			continue;
		}

		if (!organization.default && organization.ownerUserId === args.userId) {
			// An owner has no role row. The six-workspace cap in `shared/quotas.ts` bounds this collect,
			// so remove every chosen-successor role, transfer ownership, and add the successor's missing
			// workspace memberships in the same transaction.
			const [nextOwnerAssignments, nextOwnerQuota] = await Promise.all([
				ctx.db
					.query("access_control_role_assignments")
					.withIndex("by_organization_user_workspace", (q) =>
						q.eq("organizationId", organization._id).eq("userId", remainingMembership.userId),
					)
					.collect(),
				quotas_db_get(ctx, {
					quotaName: "extra_organizations",
					userId: remainingMembership.userId,
				}),
			]);
			await Promise.all([
				...nextOwnerAssignments.map((assignment) => ctx.db.delete("access_control_role_assignments", assignment._id)),
				ctx.db.patch("organizations", organization._id, {
					ownerUserId: remainingMembership.userId,
					// Do not silently make the chosen member pay for the whole organization.
					billingMode: "user",
					updatedAt: args.now,
				}),
				ctx.db.patch("quotas", nextOwnerQuota._id, {
					usedCount: nextOwnerQuota.usedCount + 1,
					updatedAt: args.now,
				}),
			]);
			await access_control_db_ensure_owner_memberships(ctx, {
				organizationId: organization._id,
				ownerUserId: remainingMembership.userId,
				now: args.now,
			});
			await files_media_validation_db_advance_version(ctx, { organizationId: organization._id, workspaceId: null });
			await access_control_changes_db_record(ctx, [
				{
					scope: { kind: "organization", organizationId: organization._id },
					event: { kind: "refresh", reason: "permissions" },
				},
			]);
		}
	}

	await Promise.all(memberships.map((membership) => ctx.db.delete("organizations_workspaces_users", membership._id)));
	return memberships.length;
}

/**
 * Deletes the owner's expiry checks first. Then deletes one pending-update child family, and its
 * parent in a later pass.
 */
async function db_drain_user_pending_updates_batch(ctx: MutationCtx, args: { userId: Id<"users">; batchSize: number }) {
	// Delete the expiry checks first, so no expiry job works on drafts during the drain.
	const expiryChecks = await ctx.db
		.query("files_pending_update_expiry_checks")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	if (expiryChecks.length > 0) {
		await Promise.all(expiryChecks.map((doc) => ctx.db.delete("files_pending_update_expiry_checks", doc._id)));
		return { done: false, deletedCount: expiryChecks.length };
	}

	const pendingUpdates = await ctx.db
		.query("files_pending_updates")
		.withIndex("by_user_target", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	const pendingUpdate = pendingUpdates[0];
	if (!pendingUpdate) {
		return { done: true, deletedCount: 0 };
	}
	// Keep the draft and its children together while another user's Move is reading them.
	const busy = await files_move_reservations_db_check_node_write(ctx.db, {
		target: pendingUpdate.target,
		pendingUpdate,
		membership: true,
	});
	if (busy._nay) return { done: false, deletedCount: 0 };

	const plainTextChunks = await ctx.db
		.query("files_plain_text_chunks")
		.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", pendingUpdate._id))
		.take(args.batchSize);
	if (plainTextChunks.length > 0) {
		await Promise.all(plainTextChunks.map((doc) => ctx.db.delete("files_plain_text_chunks", doc._id)));
		return { done: false, deletedCount: plainTextChunks.length };
	}

	const textChunks = await ctx.db
		.query("files_text_chunks")
		.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", pendingUpdate._id))
		.take(Math.max(1, Math.floor(args.batchSize / 2)));
	if (textChunks.length > 0) {
		await Promise.all(textChunks.map((doc) => ctx.db.delete("files_text_chunks", doc._id)));
		return { done: false, deletedCount: textChunks.length * 2 };
	}

	const metadataDocs = await ctx.db
		.query("files_metadata_docs")
		.withIndex("by_pendingUpdate_fieldPath", (q) => q.eq("pendingUpdateId", pendingUpdate._id))
		.take(args.batchSize);
	if (metadataDocs.length > 0) {
		await Promise.all(metadataDocs.map((doc) => ctx.db.delete("files_metadata_docs", doc._id)));
		return { done: false, deletedCount: metadataDocs.length };
	}

	// The old families are empty. Preparation can no longer copy this proposal back.
	const copiedText = await ctx.db
		.query("files_pending_plain_text_chunks")
		.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", pendingUpdate._id))
		.take(args.batchSize);
	if (copiedText.length) {
		await Promise.all(copiedText.map((doc) => ctx.db.delete("files_pending_plain_text_chunks", doc._id)));
		return { done: false, deletedCount: copiedText.length };
	}
	const copiedMetadata = await ctx.db
		.query("files_pending_metadata_docs")
		.withIndex("by_pendingUpdate", (q) => q.eq("pendingUpdateId", pendingUpdate._id))
		.take(args.batchSize);
	if (copiedMetadata.length) {
		await Promise.all(copiedMetadata.map((doc) => ctx.db.delete("files_pending_metadata_docs", doc._id)));
		return { done: false, deletedCount: copiedMetadata.length };
	}
	const assetIds = new Set<Id<"files_r2_assets">>();
	if (pendingUpdate.createIntent?.kind === "stored") assetIds.add(pendingUpdate.createIntent.assetId);
	if (pendingUpdate.pendingReplacement) assetIds.add(pendingUpdate.pendingReplacement.assetId);
	for (const assetId of assetIds) {
		await files_pending_update_db_release_replacement_asset(ctx, {
			organizationId: pendingUpdate.organizationId,
			workspaceId: pendingUpdate.workspaceId,
			assetId,
		});
	}
	await files_db_delete_pending_update({ ctx, pendingUpdateId: pendingUpdate._id });
	return { done: false, deletedCount: 1 };
}

/**
 * Deletes one Yjs page batch, then its state parent in a later pass.
 */
async function db_drain_user_pending_yjs_states_batch(
	ctx: MutationCtx,
	args: { userId: Id<"users">; batchSize: number },
) {
	const states = await ctx.db
		.query("files_pending_update_yjs_states")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	const state = states[0];
	if (!state) {
		return 0;
	}

	const pages = await ctx.db
		.query("files_pending_update_yjs_state_pages")
		.withIndex("by_state_pageIndex", (q) => q.eq("stateId", state._id))
		.take(Math.min(args.batchSize, PENDING_PAYLOAD_PURGE_BATCH_SIZE));
	if (pages.length > 0) {
		await Promise.all(pages.map((page) => ctx.db.delete("files_pending_update_yjs_state_pages", page._id)));
		return pages.length;
	}

	await ctx.db.delete("files_pending_update_yjs_states", state._id);
	return 1;
}

/**
 * Deletes the first non-empty user-scoped finalization family.
 */
async function db_drain_user_finalization_batch(
	ctx: MutationCtx,
	args: { userId: Id<"users">; now: number; batchSize: number },
) {
	const transferRuns = await db_drain_user_transfer_runs_batch(ctx, args);
	if (!transferRuns.done) return transferRuns;

	const bashJobCount = await db_drain_user_bash_jobs_batch(ctx, args);
	if (bashJobCount > 0) return { done: false, deletedCount: bashJobCount };

	const trashRequests = await files_trash_requests_db_delete_batch(ctx, { userId: args.userId });
	if (!trashRequests.done) return trashRequests;

	const reviewRuns = await db_drain_user_pending_review_runs_batch(ctx, args);
	if (!reviewRuns.done) return reviewRuns;

	const writePolicyRunCount = await db_drain_user_write_policy_runs_batch(ctx, args);
	if (writePolicyRunCount > 0) return { done: false, deletedCount: writePolicyRunCount };

	const archiveRunCount = await db_drain_user_archive_runs_batch(ctx, args);
	if (archiveRunCount > 0) return { done: false, deletedCount: archiveRunCount };

	const browserDelete = await files_browser_db_delete_user_batch(ctx, {
		userId: args.userId,
		batchSize: args.batchSize,
	});
	if (!browserDelete.done) return browserDelete;

	const mcpCount = (await plugins_mcp_db_delete_user_batch(ctx, { userId: args.userId, batchSize: args.batchSize }))
		.deletedCount;
	if (mcpCount > 0) return { done: false, deletedCount: mcpCount };

	const serviceGrantCount = await db_drain_user_plugin_service_grants_batch(ctx, args);
	if (serviceGrantCount > 0) {
		return { done: false, deletedCount: serviceGrantCount };
	}

	const pluginFilePair = await ctx.db
		.query("plugins_file_pairs")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.first();
	if (pluginFilePair) {
		return await plugins_file_grants_db_drain_pair(ctx, { pair: pluginFilePair, batchSize: args.batchSize });
	}

	const membershipCount = await db_drain_user_memberships_batch(ctx, args);
	if (membershipCount > 0) {
		return { done: false, deletedCount: membershipCount };
	}

	const roleAssignments = await ctx.db
		.query("access_control_role_assignments")
		.withIndex("by_user_organization_workspace", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	if (roleAssignments.length > 0) {
		await Promise.all(roleAssignments.map((doc) => ctx.db.delete("access_control_role_assignments", doc._id)));
		for (const organizationId of new Set(roleAssignments.map((assignment) => assignment.organizationId))) {
			await files_media_validation_db_advance_version(ctx, { organizationId, workspaceId: null });
		}
		return { done: false, deletedCount: roleAssignments.length };
	}

	// Retire unfinished producers before their text batches or private targets disappear.
	const ingestionReceipts = await ctx.db
		.query("files_ingestion_receipts")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(Math.min(args.batchSize, 8));
	if (ingestionReceipts.length > 0) {
		for (const receipt of ingestionReceipts) await files_ingestion_db_delete_receipt(ctx, receipt);
		return { done: false, deletedCount: ingestionReceipts.length };
	}

	const pendingUpdates = await db_drain_user_pending_updates_batch(ctx, args);
	if (!pendingUpdates.done) return pendingUpdates;

	const lastSequenceDocs = await ctx.db
		.query("files_pending_updates_last_sequence_saved")
		.withIndex("by_user_fileNode", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	if (lastSequenceDocs.length > 0) {
		await Promise.all(
			lastSequenceDocs.map((doc) => ctx.db.delete("files_pending_updates_last_sequence_saved", doc._id)),
		);
		return { done: false, deletedCount: lastSequenceDocs.length };
	}

	const yjsStateCount = await db_drain_user_pending_yjs_states_batch(ctx, args);
	if (yjsStateCount > 0) {
		return { done: false, deletedCount: yjsStateCount };
	}

	const textInputs = await ctx.db
		.query("files_pending_update_text_inputs")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(Math.min(args.batchSize, PENDING_PAYLOAD_PURGE_BATCH_SIZE));
	if (textInputs.length > 0) {
		await Promise.all(textInputs.map((doc) => ctx.db.delete("files_pending_update_text_inputs", doc._id)));
		return { done: false, deletedCount: textInputs.length };
	}

	const operationBatches = await ctx.db
		.query("files_pending_update_operation_batches")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	if (operationBatches.length > 0) {
		for (const batch of operationBatches) {
			if (batch.publication?.kind === "assets") {
				for (const assetId of [batch.publication.contentAssetId, batch.publication.yjsSnapshotAssetId]) {
					if (!assetId) continue;
					const reservation = await ctx.db
						.query("files_private_storage_reservations")
						.withIndex("by_resource", (q) => q.eq("resource.kind", "asset").eq("resource.id", assetId))
						.first();
					// A successful publication can leave the batch doc behind until its final cleanup.
					if (reservation?.settlement.kind === "held") {
						await files_pending_update_db_release_replacement_asset(ctx, { ...batch, assetId });
					}
				}
			}
			await ctx.db.delete("files_pending_update_operation_batches", batch._id);
		}
		return { done: false, deletedCount: operationBatches.length };
	}

	const trustedStages = await ctx.db
		.query("files_yjs_trusted_update_stages")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(Math.min(args.batchSize, PENDING_PAYLOAD_PURGE_BATCH_SIZE));
	if (trustedStages.length > 0) {
		await Promise.all(trustedStages.map((doc) => ctx.db.delete("files_yjs_trusted_update_stages", doc._id)));
		return { done: false, deletedCount: trustedStages.length };
	}

	const pendingReferenceCount = await db_drain_pending_references_batch(ctx, args);
	if (pendingReferenceCount > 0) return { done: false, deletedCount: pendingReferenceCount };
	const privateIdentityCount = await db_drain_private_node_identities_batch(ctx, { userId: args.userId });
	if (privateIdentityCount > 0) return { done: false, deletedCount: privateIdentityCount };
	const overlayDocCount = await db_drain_pending_overlay_docs_batch(ctx, args);
	if (overlayDocCount > 0) return { done: false, deletedCount: overlayDocCount };
	const releasedPrivateCount = await files_private_storage_db_release_purged_resources(ctx, args);
	if (releasedPrivateCount > 0) return { done: false, deletedCount: releasedPrivateCount };
	const pendingReviewVersions = await ctx.db
		.query("files_pending_review_versions")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	if (pendingReviewVersions.length > 0) {
		await Promise.all(
			pendingReviewVersions.map((version) => ctx.db.delete("files_pending_review_versions", version._id)),
		);
		return { done: false, deletedCount: pendingReviewVersions.length };
	}

	const appendReplayReceipts = await ctx.db
		.query("plugins_data_append_replay_receipts")
		.withIndex("by_createdBy", (q) => q.eq("createdBy", args.userId))
		.take(args.batchSize);
	if (appendReplayReceipts.length > 0) {
		for (const receipt of appendReplayReceipts) {
			await plugins_data_db_delete_append_replay_receipt(ctx, receipt);
		}
		return { done: false, deletedCount: appendReplayReceipts.length };
	}

	const pluginMemberUsage = await ctx.db
		.query("plugins_data_member_usage")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	if (pluginMemberUsage.length > 0) {
		await Promise.all(pluginMemberUsage.map((doc) => ctx.db.delete("plugins_data_member_usage", doc._id)));
		return { done: false, deletedCount: pluginMemberUsage.length };
	}

	const quotaDocs = await ctx.db
		.query("quotas")
		.withIndex("by_user_retiredAt", (q) => q.eq("userId", args.userId).eq("retiredAt", undefined))
		.take(args.batchSize);
	if (quotaDocs.length > 0) {
		await Promise.all(quotaDocs.map((doc) => quotas_db_delete(ctx, doc)));
		return { done: false, deletedCount: quotaDocs.length };
	}

	const apiCredentialUsages = await ctx.db
		.query("api_credentials_last_used")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	if (apiCredentialUsages.length > 0) {
		await Promise.all(apiCredentialUsages.map((doc) => ctx.db.delete("api_credentials_last_used", doc._id)));
		return { done: false, deletedCount: apiCredentialUsages.length };
	}

	const apiCredentials = await ctx.db
		.query("api_credentials")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	if (apiCredentials.length > 0) {
		await Promise.all(apiCredentials.map((doc) => ctx.db.delete("api_credentials", doc._id)));
		return { done: false, deletedCount: apiCredentials.length };
	}

	const publicApiGrants = await ctx.db
		.query("public_api_grants")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	await Promise.all(publicApiGrants.map((doc) => ctx.db.delete("public_api_grants", doc._id)));
	if (publicApiGrants.length > 0) return { done: false, deletedCount: publicApiGrants.length };

	const codeReadBudgets = await ctx.db
		.query("ai_chat_code_read_budgets")
		.withIndex("by_user", (q) => q.eq("userId", args.userId))
		.take(args.batchSize);
	await Promise.all(codeReadBudgets.map((doc) => ctx.db.delete("ai_chat_code_read_budgets", doc._id)));
	if (codeReadBudgets.length > 0) return { done: false, deletedCount: codeReadBudgets.length };

	// Search cursors hold file paths.
	const storedValueCount = await value_store_db_delete_user_batch(ctx, args);
	if (storedValueCount > 0) return { done: false, deletedCount: storedValueCount };

	// User finalization stopped this user's writers and removed their grants before this pass.
	const thread = await ctx.db
		.query("ai_chat_threads")
		.withIndex("by_createdBy", (q) => q.eq("createdBy", args.userId))
		.first();
	if (!thread) {
		// A discarded proposal can still have a second copy. Retirement wakes the queue.
		const overlap = await ctx.db.query("files_draft_split_runs").first();
		return { done: overlap === null, deletedCount: 0 };
	}
	const drained = await db_drain_thread_batch(ctx, { thread, batchSize: args.batchSize, now: args.now });
	return { done: false, deletedCount: drained.deletedCount };
}

/**
 * Makes one bounded batch of this user's retained tenant requests ready for the worker.
 */
async function db_make_user_deletion_requests_eligible_batch(
	ctx: MutationCtx,
	args: { userId: Id<"users">; now: number; batchSize: number },
) {
	const requests = await ctx.db
		.query("data_deletion_requests")
		.withIndex("by_user_eligibleAt", (q) => q.eq("userId", args.userId).gt("eligibleAt", args.now))
		.take(args.batchSize);
	await Promise.all(
		requests.map((request) => ctx.db.patch("data_deletion_requests", request._id, { eligibleAt: args.now })),
	);
	return requests.length;
}

/**
 * Delete the R2 files that this user's unfinished uploads left behind.
 *
 * Assets prepared before a file exists still belong to the deleted user's storage holds. No file
 * node points at them yet, so the passes that walk the file tree never see them. This pass walks
 * the held reservations instead, because each one keeps the exact key the upload was going to use.
 */
export const purge_user_private_assets = internalMutation({
	args: { userId: v.id("users"), createdBefore: v.number(), cursor: v.union(v.string(), v.null()) },
	returns: v.null(),
	handler: async (ctx, args) => {
		const page = await ctx.db
			.query("files_private_storage_reservations")
			.withIndex("by_user_settlement_resource", (q) =>
				q
					.eq("userId", args.userId)
					.eq("settlement.kind", "held")
					.eq("resource.kind", "asset")
					.lte("_creationTime", args.createdBefore),
			)
			.paginate({ numItems: 50, cursor: args.cursor });

		for (const reservation of page.page) {
			// The index already selects asset holds. Repeat the check so TypeScript narrows the union.
			if (reservation.resource.kind !== "asset") continue;

			const asset = await ctx.db.get("files_r2_assets", reservation.resource.id);
			// The hold keeps the exact object key even if an earlier cleanup already removed its asset doc.
			await r2_enqueue_object_deletion_job(ctx, {
				organizationId: reservation.organizationId,
				workspaceId: reservation.workspaceId,
				r2Key: reservation.resource.r2Key,
				reason: "failed_create",
				mode: "ensure",
				// The signed upload URL can still be in flight. Tell the job to delete the key again
				// after that time, so bytes that land later do not survive the user.
				putMayArriveUntil:
					asset?.putMayArriveUntil ??
					(asset?.uploadUrlExpiresAt !== undefined
						? asset.uploadUrlExpiresAt + r2_PUT_MAY_ARRIVE_MARGIN_MS
						: undefined),
			});
			if (asset) await ctx.db.delete("files_r2_assets", asset._id);
		}

		// Holds stay until R2 confirms deletion, so advance past them with a cursor.
		if (!page.isDone)
			await ctx.scheduler.runAfter(0, internal.data_deletion.purge_user_private_assets, {
				...args,
				cursor: page.continueCursor,
			});

		return null;
	},
});

/**
 * Finishes phase 2 after every growing user-scoped family has been drained.
 *
 * The remaining auth, billing, and activity tables have one-row user invariants. This final transaction
 * either clears the recovery fence or removes the user record and its anagraphic.
 */
async function db_finalize_deleted_user(
	ctx: MutationCtx,
	args: {
		userId: Id<"users">;
		now: number;
		deleteUserAuth?: boolean;
		deleteBillingState?: boolean;
		deleteUserRecord?: boolean;
	},
) {
	const user = await ctx.db.get("users", args.userId);
	if (!user || user.deletedAt == null) {
		return;
	}

	// The leftover upload holds are read one page at a time, so they cannot be cleaned up inside
	// this transaction. Schedule that pass instead.
	await ctx.scheduler.runAfter(0, internal.data_deletion.purge_user_private_assets, {
		userId: args.userId,
		createdBefore: args.now,
		cursor: null,
	});

	await users_db_delete_auth_billing_and_activity_docs(ctx, {
		userId: user._id,
		deleteUserAuth: args.deleteUserAuth,
		deleteBillingState: args.deleteBillingState,
	});

	if (args.deleteUserRecord) {
		await Promise.all([
			...(user.anagraphic ? [ctx.db.delete("users_anagraphics", user.anagraphic)] : []),
			ctx.db.delete("users", user._id),
		]);
		// Files this user updated that still exist now sort as "Unknown".
		await ctx.scheduler.runAfter(0, internal.files_updated_by.drain_user_name, { userId: user._id });
		return;
	}

	await ctx.db.patch("users", user._id, {
		...(args.deleteUserAuth ? { clerkUserId: null, anonymousAuthToken: undefined } : {}),
		defaultOrganizationId: undefined,
		defaultWorkspaceId: undefined,
		deletedAt: user.deletedAt ?? args.now,
		deletionFinalizationStartedAt: undefined,
	});
}

/**
 * Starts account deletion phase 1 and creates the user-scope queue doc.
 *
 * Still-owned non-default organizations are queued before the user tombstone, so
 * restoring the user during retention does not restore those organization deletions.
 */
export const init_user_deletion = internalMutation({
	args: {
		userId: v.id("users"),
		nowTs: v.optional(v.number()),
	},
	returns: v.union(v.id("data_deletion_requests"), v.null()),
	handler: async (ctx, args) => {
		const user = await ctx.db.get("users", args.userId);
		// Idempotent no-op when an admin path already removed the user doc.
		if (!user) {
			return null;
		}

		const now = args.nowTs ?? Date.now();
		// Internal/admin callers can still start account deletion for a user who
		// owns non-default organizations. Queue those organizations for phase 2 first.
		const ownedOrganizations = await ctx.db
			.query("organizations")
			.withIndex("by_ownerUser", (q) => q.eq("ownerUserId", args.userId))
			.collect();

		// All owned organizations share one file grant budget, because they all run in this transaction.
		let fileGrantBudget = OWNER_ACCOUNT_DELETION_FILE_GRANT_BATCH_SIZE;
		for (const organization of ownedOrganizations.filter((organization) => !organization.default)) {
			// This removes access immediately and leaves organization content for the
			// organization-scope purge worker.
			fileGrantBudget -= await db_queue_organization_deletion_for_owner_account_deletion(ctx, {
				organizationOwnerUserId: user._id,
				organization,
				now,
				fileGrantBudget,
			});
		}

		// Keep phase 1 reversible for the account itself. Owned organizations that
		// remain after any frontend transfer calls are queued for deletion here,
		// so restoring the account does not recover those organization deletions.
		await db_prepare_user_for_deletion(ctx, {
			user,
			now,
		});

		// The user-scope request controls delayed phase-2 user finalization.
		const requestId = await data_deletion_db_request(ctx, {
			userId: args.userId,
			scope: "user",
		});

		return requestId;
	},
});

/**
 * Lists eligible queue docs for one deletion scope.
 *
 * The worker calls this separately for users, organizations, and workspaces so the
 * action can enforce its processing order. `eligibleAt` is the retention gate:
 * docs with a future value stay queued until a later run.
 */
export const list_deletion_request_ids_by_scope = internalQuery({
	args: {
		scope: app_convex_schema.tables.data_deletion_requests.validator.fields.scope,
		limit: v.number(),
		_test_now: v.optional(v.number()),
	},
	returns: v.array(v.id("data_deletion_requests")),
	handler: async (ctx, args) => {
		const now = args._test_now ?? Date.now();
		const ids: Array<Id<"data_deletion_requests">> = [];

		// Read only docs whose scope is due. Stop at the caller's limit so one
		// worker run cannot materialize the whole queue.
		for await (const doc of ctx.db
			.query("data_deletion_requests")
			.withIndex("by_scope_eligibleAt", (q) => q.eq("scope", args.scope).lte("eligibleAt", now))
			.order("asc")) {
			ids.push(doc._id);
			if (ids.length >= args.limit) {
				break;
			}
		}

		return ids;
	},
});

/**
 * Moves a failed resource request behind the other work that was already due.
 *
 * The request stays eligible and retryable; only its place in the existing
 * `eligibleAt` index changes so repeated provider failures cannot block the queue.
 */
export const move_failed_deletion_request_to_queue_tail = internalMutation({
	args: {
		requestId: v.id("data_deletion_requests"),
		attemptedAt: v.number(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		await ctx.db.patch("data_deletion_requests", args.requestId, {
			eligibleAt: args.attemptedAt,
		});

		return null;
	},
});

/**
 * Returns whether any queued deletion doc still references this user.
 */
export const has_deletion_requests_for_user = internalQuery({
	args: {
		userId: v.id("users"),
	},
	returns: v.boolean(),
	handler: async (ctx, args) => {
		const request = await ctx.db
			.query("data_deletion_requests")
			.withIndex("by_user", (q) => q.eq("userId", args.userId))
			.first();

		return request !== null;
	},
});

/**
 * Returns whether the user still has a Paste run. The admin hard delete waits a little before its next
 * round while one drains, because a retry can block the drain for a while.
 */
export const has_transfer_run_for_user = internalQuery({
	args: {
		userId: v.id("users"),
	},
	returns: v.boolean(),
	handler: async (ctx, args) => {
		const run = await ctx.db
			.query("files_transfer_runs")
			.withIndex("by_user", (q) => q.eq("userId", args.userId))
			.first();
		return run !== null;
	},
});

/**
 * Process one queued user-scope deletion.
 *
 * The caller must only pass request docs whose `eligibleAt` has passed.
 */
export const process_user_deletion_request = internalMutation({
	args: {
		requestId: v.id("data_deletion_requests"),
		/**
		 * Internal simulated wall time (ms) used by tests for finalization timestamps
		 * and now-eligible organization requests created while processing the user.
		 *
		 * Omit in normal production flows (`Date.now()` is used).
		 */
		_test_now: v.optional(v.number()),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.object({
		done: v.boolean(),
		deletedCount: v.number(),
		paused: v.optional(v.literal(true)),
	}),
	handler: async (ctx, args) => {
		const now = args._test_now ?? Date.now();
		const request = await ctx.db.get("data_deletion_requests", args.requestId);

		// A retry can reach here after an earlier run already removed the queue doc.
		if (!request) {
			return { done: true, deletedCount: 0 };
		}

		// This mutation only owns user-scope requests.
		if (await files_draft_split_paused(ctx)) return { done: false, deletedCount: 0, paused: true as const };
		if (request.scope !== "user") {
			return { done: true, deletedCount: 0 };
		}

		const user = await ctx.db.get("users", request.userId);

		// The user doc can be purged manually or by an admin path before the queued
		// request runs. Keep the same bounded drain order so its tenant cleanup still survives.
		if (!user) {
			const drainedSessions = await db_drain_user_plugin_ui_sessions_batch(ctx, {
				userId: request.userId,
				batchSize: batch_size(args),
			});
			if (drainedSessions > 0) {
				return { done: false, deletedCount: drainedSessions };
			}

			const drainedPublisherDocs = await db_drain_user_plugin_publisher_docs_batch(ctx, {
				userId: request.userId,
				batchSize: batch_size(args),
			});
			if (drainedPublisherDocs > 0) {
				return { done: false, deletedCount: drainedPublisherDocs };
			}

			const drainedInboxDocs = await db_drain_user_inbox_batch(ctx, {
				userId: request.userId,
				batchSize: batch_size(args),
			});
			if (drainedInboxDocs > 0) {
				return { done: false, deletedCount: drainedInboxDocs };
			}

			const drainedPermissionGrants = await db_drain_user_direct_permission_grants_batch(ctx, {
				userId: request.userId,
				batchSize: batch_size(args),
			});
			if (drainedPermissionGrants > 0) {
				return { done: false, deletedCount: drainedPermissionGrants };
			}

			const drainedFinalizationDocs = await db_drain_user_finalization_batch(ctx, {
				userId: request.userId,
				now,
				batchSize: batch_size(args),
			});
			if (!drainedFinalizationDocs.done) {
				return drainedFinalizationDocs;
			}

			// The user doc is already gone, so nothing else will reach its leftover upload holds.
			await ctx.scheduler.runAfter(0, internal.data_deletion.purge_user_private_assets, {
				userId: request.userId,
				createdBefore: now,
				cursor: null,
			});

			// Older tombstone purges could leave these docs after removing the user.
			await users_db_delete_auth_billing_and_activity_docs(ctx, {
				userId: request.userId,
				deleteUserAuth: true,
				deleteBillingState: true,
			});

			await ctx.db.delete("data_deletion_requests", request._id);
			return { done: true, deletedCount: 1 };
		}

		// A user request is valid only for a tombstoned user. Keep the request doc
		// and log if a caller queued it before setting `deletedAt`.
		if (user.deletedAt == null) {
			console.error("Deletion request made no progress", {
				scope: "user",
				requestId: request._id,
			});
			return { done: false, deletedCount: 0 };
		}

		// Fence recovery in the same transaction as the first destructive batch. Recovery may
		// resume only after the whole finalization succeeds and clears this field.
		if (user.deletionFinalizationStartedAt == null) {
			await ctx.db.patch("users", user._id, {
				deletionFinalizationStartedAt: now,
			});
		}

		// A user can have any number of plugin UI sessions, so delete one batch per pass and keep
		// the request queued (done: false) until none remain. Finalization then never has to read
		// them all at once.
		const drainedSessions = await db_drain_user_plugin_ui_sessions_batch(ctx, {
			userId: user._id,
			batchSize: batch_size(args),
		});
		if (drainedSessions > 0) {
			return { done: false, deletedCount: drainedSessions };
		}

		const drainedPublisherDocs = await db_drain_user_plugin_publisher_docs_batch(ctx, {
			userId: user._id,
			batchSize: batch_size(args),
		});
		if (drainedPublisherDocs > 0) {
			return { done: false, deletedCount: drainedPublisherDocs };
		}

		const drainedInboxDocs = await db_drain_user_inbox_batch(ctx, {
			userId: user._id,
			batchSize: batch_size(args),
		});
		if (drainedInboxDocs > 0) {
			return { done: false, deletedCount: drainedInboxDocs };
		}

		const drainedPermissionGrants = await db_drain_user_direct_permission_grants_batch(ctx, {
			userId: user._id,
			batchSize: batch_size(args),
		});
		if (drainedPermissionGrants > 0) {
			return { done: false, deletedCount: drainedPermissionGrants };
		}

		const drainedFinalizationDocs = await db_drain_user_finalization_batch(ctx, {
			userId: user._id,
			now,
			batchSize: batch_size(args),
		});
		if (!drainedFinalizationDocs.done) {
			return drainedFinalizationDocs;
		}

		await db_finalize_deleted_user(ctx, {
			userId: user._id,
			now,
		});

		// User finalization and organization queueing are complete.
		await ctx.db.delete("data_deletion_requests", request._id);

		return { done: true, deletedCount: 1 };
	},
});

type process_user_deletion_request_Result =
	typeof process_user_deletion_request extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * Process one queued organization-scope deletion.
 *
 * The caller must only pass request docs whose `eligibleAt` has passed.
 */
export const process_organization_deletion_request = internalMutation({
	args: {
		requestId: v.id("data_deletion_requests"),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.object({
		done: v.boolean(),
		deletedCount: v.number(),
		paused: v.optional(v.literal(true)),
	}),
	handler: async (ctx, args) => {
		const request = await ctx.db.get("data_deletion_requests", args.requestId);

		// A retry can reach here after an earlier run already removed the queue doc.
		if (!request) {
			return { done: true, deletedCount: 0 };
		}

		// This mutation only owns organization-scope requests.
		if (await files_draft_split_paused(ctx)) return { done: false, deletedCount: 0, paused: true as const };
		if (request.scope !== "organization") {
			return { done: true, deletedCount: 0 };
		}

		const organizationId = request.organizationId;

		// An organization request without an organization id cannot target organization docs.
		// Remove the invalid queue doc instead of retrying forever.
		if (!organizationId) {
			await ctx.db.delete("data_deletion_requests", request._id);
			return { done: true, deletedCount: 1 };
		}

		// Delete only a limited number of docs for this organization. If content or
		// structure remains, keep the request doc so the next worker run continues.
		const result = await db_delete_organization_batch(ctx, {
			organizationId,
			batchSize: batch_size(args),
		});

		// No-progress incomplete results should be rare. Log them so the queue does
		// not silently loop without deleting docs.
		if (!result.done) {
			if (result.deletedCount === 0) {
				console.error("Deletion request made no progress", {
					scope: "organization",
					requestId: request._id,
				});
			}
			return result;
		}

		// All covered organization content and structure is gone, so the queue doc is complete.
		await ctx.db.delete("data_deletion_requests", request._id);

		return { done: true, deletedCount: 1 };
	},
});

type process_organization_deletion_request_Result =
	typeof process_organization_deletion_request extends RegisteredMutation<
		infer _Visibility,
		infer _Args,
		infer ReturnValue
	>
		? Awaited<ReturnValue>
		: never;

/**
 * Process one queued workspace-scope deletion.
 *
 * The caller must only pass request docs whose `eligibleAt` has passed.
 */
export const process_workspace_deletion_request = internalMutation({
	args: {
		requestId: v.id("data_deletion_requests"),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.object({
		done: v.boolean(),
		deletedCount: v.number(),
		paused: v.optional(v.literal(true)),
	}),
	handler: async (ctx, args) => {
		const request = await ctx.db.get("data_deletion_requests", args.requestId);
		// A retry can reach here after an earlier run already removed the queue doc.
		if (!request) {
			return { done: true, deletedCount: 0 };
		}

		// This mutation only owns workspace-scope requests.
		if (await files_draft_split_paused(ctx)) return { done: false, deletedCount: 0, paused: true as const };
		if (request.scope !== "workspace") {
			return { done: true, deletedCount: 0 };
		}

		// A workspace request without both ids cannot target workspace content.
		// Remove the invalid queue doc instead of retrying forever.
		if (!request.organizationId || !request.workspaceId) {
			await ctx.db.delete("data_deletion_requests", request._id);
			return { done: true, deletedCount: 1 };
		}

		// Delete only a limited number of docs for this workspace. If content remains,
		// keep the request doc so the next worker run continues from the same scope.
		const result = await db_purge_organization_workspace_content_batch(ctx, {
			organizationId: request.organizationId,
			workspaceId: request.workspaceId,
			batchSize: batch_size(args),
		});
		if (!result.done) {
			if (result.deletedCount === 0) {
				console.error("Deletion request made no progress", {
					scope: "workspace",
					requestId: request._id,
				});
			}
			return result;
		}

		// All covered workspace content is gone, so this queue doc is complete.
		await ctx.db.delete("data_deletion_requests", request._id);

		return { done: true, deletedCount: 1 };
	},
});

type process_workspace_deletion_request_Result =
	typeof process_workspace_deletion_request extends RegisteredMutation<
		infer _Visibility,
		infer _Args,
		infer ReturnValue
	>
		? Awaited<ReturnValue>
		: never;

// #region admin hard deletion

/**
 * Internal admin data-reset entrypoint.
 *
 * Used by `users.hard_delete_user_now` for `purgeUserMod: "data"`. It removes
 * reset-owned data without deleting the account. It keeps the `users` doc, auth
 * ids, profile, billing state, and default tenant: the `personal` organization
 * plus the `home` workspace.
 *
 * Each call deletes only a limited number of docs. The parent admin action repeats
 * it and schedules the same user/mode when another action window is needed.
 */
export const hard_delete_user_data = internalMutation({
	args: {
		userId: v.id("users"),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.object({
		done: v.boolean(),
		deletedCount: v.number(),
	}),
	handler: async (ctx, args) => {
		const user = await ctx.db.get("users", args.userId);
		if (!user) {
			// The local user doc is already gone, so there is no account to reset.
			return { done: true, deletedCount: 0 };
		}
		if (await files_draft_split_paused(ctx)) return { done: false, deletedCount: 0 };

		const now = Date.now();

		// The app expects every usable account to have an organization quota doc.
		// Ensure it before we reuse the user's default organization.
		await quotas_db_ensure(ctx, {
			quotaName: "extra_organizations",
			userId: user._id,
			now,
		});

		// Try to load the user's current default tenant from the pointers cached on
		// the user doc. This should normally be the personal organization and home workspace.
		const [organization, workspace] =
			user.defaultOrganizationId && user.defaultWorkspaceId
				? await Promise.all([
						ctx.db.get("organizations", user.defaultOrganizationId),
						ctx.db.get("organizations_workspaces", user.defaultWorkspaceId),
					])
				: [null, null];
		// We also need a membership doc for the default workspace. Without it, the UI
		// cannot resolve the user's personal/home route after the reset.
		const membership =
			organization && workspace
				? await ctx.db
						.query("organizations_workspaces_users")
						.withIndex("by_user_organization_workspace_active", (q) =>
							q.eq("userId", user._id).eq("organizationId", organization._id).eq("workspaceId", workspace._id),
						)
						.first()
				: null;
		let defaultTenant: { organizationId: Id<"organizations">; defaultWorkspaceId: Id<"organizations_workspaces"> };

		// Reuse the existing default organization. First make sure its workspace quota doc exists, then
		// below make sure the membership exists, so the default organization and workspace still work
		// after the reset. Ownership needs no work: it lives on `organizations.ownerUserId`, which the
		// reset never touches.
		if (
			organization?.default &&
			workspace &&
			workspace.organizationId === organization._id &&
			organization.defaultWorkspaceId === workspace._id &&
			membership
		) {
			await quotas_db_ensure(ctx, {
				quotaName: "extra_workspaces",
				organizationId: organization._id,
				now,
			});

			// Check for an active default-workspace membership doc directly. A broad
			// `first()` could return an inactive doc even when an active one exists.
			const activeMembership = await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_active_user_organization_workspace", (q) =>
					q
						.eq("active", true)
						.eq("userId", user._id)
						.eq("organizationId", organization._id)
						.eq("workspaceId", workspace._id),
				)
				.first();

			// If no active default-workspace membership exists, reactivate one
			// inactive doc for this same user/organization/workspace instead of
			// creating a duplicate.
			if (!activeMembership) {
				const inactiveMembership = await ctx.db
					.query("organizations_workspaces_users")
					.withIndex("by_user_organization_workspace_active", (q) =>
						q
							.eq("userId", user._id)
							.eq("organizationId", organization._id)
							.eq("workspaceId", workspace._id)
							.eq("active", false),
					)
					.first();

				// The user had this default-workspace membership, but it was
				// deactivated during deletion setup. Mark it active again so the
				// user can open the personal/home workspace after the reset.
				if (inactiveMembership) {
					await ctx.db.patch("organizations_workspaces_users", inactiveMembership._id, {
						active: true,
						updatedAt: now,
					});
				} else {
					const errorMessage = "Default tenant exists without a default-workspace membership doc during data reset";
					const errorData = {
						userId: user._id,
						organizationId: organization._id,
						workspaceId: workspace._id,
					};
					console.error(errorMessage, errorData);
					throw should_never_happen(errorMessage, errorData);
				}
			}

			// Everything below must preserve these default organization/workspace docs.
			defaultTenant = {
				organizationId: organization._id,
				defaultWorkspaceId: workspace._id,
			};
		} else {
			const errorMessage = "Default tenant is missing or inconsistent during data reset";
			const errorData = {
				userId: user._id,
				defaultOrganizationId: user.defaultOrganizationId,
				defaultWorkspaceId: user.defaultWorkspaceId,
				organizationFound: Boolean(organization),
				organizationDefault: organization?.default,
				organizationDefaultWorkspaceId: organization?.defaultWorkspaceId,
				workspaceFound: Boolean(workspace),
				workspaceDefault: workspace?.default,
				workspaceOrganizationId: workspace?.organizationId,
				membershipFound: Boolean(membership),
			};
			console.error(errorMessage, errorData);
			throw should_never_happen(errorMessage, errorData);
		}

		// Commit the usable account state before deleting data. This keeps auth,
		// profile, and billing state intact while making sure the user points to
		// the default organization/workspace selected above.
		await Promise.all([
			// Clear `deletedAt` because a data reset should leave the account usable,
			// even if it started from a tombstoned state.
			ctx.db.patch("users", user._id, {
				defaultOrganizationId: defaultTenant.organizationId,
				defaultWorkspaceId: defaultTenant.defaultWorkspaceId,
				deletedAt: undefined,
				deletionFinalizationStartedAt: undefined,
			}),
			// Cancel the user-scope deletion request. Resource-scope requests must stay
			// queued until this reset either consumes them or proves they target the
			// preserved default organization/workspace.
			db_delete_data_deletion_requests(ctx, {
				scope: "user",
				userId: user._id,
			}),
		]);

		// The personal/home workspace is the one workspace we keep. Purge only its
		// content docs so the user opens a clean home workspace after reset.
		const defaultWorkspacePurge = await db_purge_organization_workspace_content_batch(ctx, {
			organizationId: defaultTenant.organizationId,
			workspaceId: defaultTenant.defaultWorkspaceId,
			batchSize: batch_size(args),
		});
		if (!defaultWorkspacePurge.done) {
			// The home workspace still has more content than fits in this batch.
			return defaultWorkspacePurge;
		}

		const apiCredentialQuota = await quotas_db_get(ctx, {
			quotaName: "active_api_credentials",
			userId: user._id,
			organizationId: defaultTenant.organizationId,
			workspaceId: defaultTenant.defaultWorkspaceId,
		});
		await Promise.all([
			// The home membership and quota doc survive data-only reset, so clear the counter after its keys are gone.
			ctx.db.patch("quotas", apiCredentialQuota._id, {
				usedCount: 0,
				updatedAt: now,
			}),
			// The default tenant must not be deleted later by an old queued request.
			db_delete_data_deletion_requests(ctx, {
				scope: "organization",
				organizationId: defaultTenant.organizationId,
			}),
			db_delete_data_deletion_requests(ctx, {
				scope: "workspace",
				organizationId: defaultTenant.organizationId,
				workspaceId: defaultTenant.defaultWorkspaceId,
			}),
		]);

		// Admin data reset can run after workspace deletion phase 1 but before the
		// queued background purge finishes phase 2:
		//
		// 1. `delete_workspace` has already queued a workspace-scope request.
		// 2. `delete_workspace` has already deleted the `organizations_workspaces` doc,
		//    so scanning workspace docs below will not find this workspace anymore.
		// 3. The queued purge has not yet deleted that workspace's files, threads,
		//    assets, and other workspace content docs.
		//
		// At that point the queue doc is the only remaining pointer to the workspace
		// id whose content still exists. Use it here so the admin reset can force
		// that purge immediately instead of leaving the content for a later worker.
		// Then continue with the workspace docs that still exist.
		const queuedDefaultOrganizationWorkspaceRequest = await ctx.db
			.query("data_deletion_requests")
			.withIndex("by_organization_scope", (q) =>
				q.eq("organizationId", defaultTenant.organizationId).eq("scope", "workspace"),
			)
			.first();
		if (
			queuedDefaultOrganizationWorkspaceRequest?.workspaceId &&
			queuedDefaultOrganizationWorkspaceRequest.workspaceId !== defaultTenant.defaultWorkspaceId
		) {
			const queuedWorkspacePurge = await db_purge_organization_workspace_content_batch(ctx, {
				organizationId: defaultTenant.organizationId,
				workspaceId: queuedDefaultOrganizationWorkspaceRequest.workspaceId,
				batchSize: batch_size(args),
			});
			if (!queuedWorkspacePurge.done) {
				return queuedWorkspacePurge;
			}

			await ctx.db.delete("data_deletion_requests", queuedDefaultOrganizationWorkspaceRequest._id);
			return { done: false, deletedCount: 1 };
		}

		const defaultOrganizationWorkspaces = await ctx.db
			.query("organizations_workspaces")
			.withIndex("by_organization_default", (q) => q.eq("organizationId", defaultTenant.organizationId))
			.collect();
		// Extra workspaces under the personal organization are user-owned data for this
		// reset flow. Leave only the primary home workspace behind.
		for (const workspace of defaultOrganizationWorkspaces) {
			// Everywhere else only `organization.defaultWorkspaceId` decides which workspace is the
			// default one. Here we also accept the `default` flag on purpose: this loop deletes, so if
			// the two ever disagree we would rather keep one workspace too many than delete a home.
			if (workspace._id === defaultTenant.defaultWorkspaceId || workspace.default) {
				// This is the home workspace doc we intentionally kept.
				continue;
			}

			const workspaceDelete = await db_delete_workspace_batch(ctx, {
				organizationId: defaultTenant.organizationId,
				workspaceId: workspace._id,
				batchSize: batch_size(args),
			});
			if (!workspaceDelete.done) {
				// The extra workspace still has content or structure left. Stop so the
				// caller can run another limited deletion step.
				return workspaceDelete;
			}

			// The extra personal workspace is gone, so release one workspace quota slot
			// from the personal organization.
			await quotas_db_ensure(ctx, {
				quotaName: "extra_workspaces",
				organizationId: defaultTenant.organizationId,
				now,
			});
			const quota = await quotas_db_get(ctx, {
				quotaName: "extra_workspaces",
				organizationId: defaultTenant.organizationId,
			});
			await ctx.db.patch("quotas", quota._id, {
				usedCount: Math.max(0, quota.usedCount - 1),
				updatedAt: now,
			});
			// Delete at most one extra workspace doc and its related structure per call.
			return { done: false, deletedCount: 1 };
		}

		// Custom roles belong to the personal organization, which the reset keeps. Delete them only
		// after the home purge and all queued or live extra workspaces have removed their file grants.
		// Their number per organization is limited, so one pass is enough.
		const customRoles = await ctx.db
			.query("access_control_roles")
			.withIndex("by_organization_normalizedName", (q) => q.eq("organizationId", defaultTenant.organizationId))
			.collect();
		await Promise.all(customRoles.map((role) => ctx.db.delete("access_control_roles", role._id)));
		if (customRoles.length > 0) {
			await files_media_validation_db_advance_version(ctx, {
				organizationId: defaultTenant.organizationId,
				workspaceId: null,
			});
		}

		// Now review every non-default organization connected to the user. Memberships
		// catch shared organizations; ownership catches owned organizations whose
		// membership docs may already have been removed by a prior deletion attempt.
		const memberships = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_user_organization_workspace_active", (q) => q.eq("userId", user._id))
			.collect();
		const organizationIdsToReview = new Set<Id<"organizations">>();
		for (const membership of memberships) {
			if (membership.active === true && membership.organizationId !== defaultTenant.organizationId) {
				// Active membership means the user still has data or access in this
				// organization, so the reset needs to inspect it.
				organizationIdsToReview.add(membership.organizationId);
			}
		}

		const ownedOrganizations = await ctx.db
			.query("organizations")
			.withIndex("by_ownerUser", (q) => q.eq("ownerUserId", user._id))
			.collect();
		for (const organization of ownedOrganizations) {
			if (!organization.default && organization._id !== defaultTenant.organizationId) {
				// Include extra organizations still owned by this user. Account-deletion
				// setup can remove membership docs before this reset runs, but the
				// owner field still shows the organization belongs to this user.
				organizationIdsToReview.add(organization._id);
			}
		}

		for (const organizationId of organizationIdsToReview) {
			const organization = await ctx.db.get("organizations", organizationId);
			if (!organization || organization.default) {
				// Missing organizations are already gone. Default organizations are not part
				// of this non-default organization cleanup.
				continue;
			}

			// A deleted workspace has no live doc to scan below. Its queue request is the only
			// pointer left, so force that content purge during the immediate admin reset.
			const queuedWorkspaceRequest = await ctx.db
				.query("data_deletion_requests")
				.withIndex("by_organization_scope", (q) => q.eq("organizationId", organization._id).eq("scope", "workspace"))
				.first();
			if (queuedWorkspaceRequest?.workspaceId) {
				const queuedWorkspacePurge = await db_purge_organization_workspace_content_batch(ctx, {
					organizationId: organization._id,
					workspaceId: queuedWorkspaceRequest.workspaceId,
					batchSize: batch_size(args),
				});
				if (!queuedWorkspacePurge.done) {
					return queuedWorkspacePurge;
				}

				await ctx.db.delete("data_deletion_requests", queuedWorkspaceRequest._id);
				return { done: false, deletedCount: 1 };
			}

			// Load workspaces so we can check whether anyone other than the reset user
			// still actively uses this organization.
			const workspaces = await ctx.db
				.query("organizations_workspaces")
				.withIndex("by_organization_default", (q) => q.eq("organizationId", organization._id))
				.collect();
			let hasOtherActiveUser = false;
			for (const workspace of workspaces) {
				// The index is ordered by user id, so checking one doc before and one
				// doc after the reset user is enough to know whether another active
				// user exists for this workspace.
				const [activeUserBefore, activeUserAfter] = await Promise.all([
					ctx.db
						.query("organizations_workspaces_users")
						.withIndex("by_active_organization_workspace_user", (q) =>
							q
								.eq("active", true)
								.eq("organizationId", organization._id)
								.eq("workspaceId", workspace._id)
								.lt("userId", user._id),
						)
						.first(),
					ctx.db
						.query("organizations_workspaces_users")
						.withIndex("by_active_organization_workspace_user", (q) =>
							q
								.eq("active", true)
								.eq("organizationId", organization._id)
								.eq("workspaceId", workspace._id)
								.gt("userId", user._id),
						)
						.first(),
				]);
				if (activeUserBefore || activeUserAfter) {
					hasOtherActiveUser = true;
					break;
				}
			}

			// Delete an owned non-default organization only when no other active user
			// appears in any of its workspaces.
			if (organization.ownerUserId === user._id && !hasOtherActiveUser) {
				const organizationDelete = await db_delete_organization_batch(ctx, {
					organizationId: organization._id,
					batchSize: batch_size(args),
				});
				if (!organizationDelete.done) {
					// The organization still has more docs than this call is allowed to delete.
					return organizationDelete;
				}

				// The owned organization with no other active users is gone. Clear stale
				// queue docs and release one organization quota slot from the reset user.
				await db_delete_data_deletion_requests(ctx, {
					scope: "organization",
					organizationId: organization._id,
				});
				await quotas_db_ensure(ctx, {
					quotaName: "extra_organizations",
					userId: user._id,
					now,
				});
				const quota = await quotas_db_get(ctx, {
					quotaName: "extra_organizations",
					userId: user._id,
				});
				await ctx.db.patch("quotas", quota._id, {
					usedCount: Math.max(0, quota.usedCount - 1),
					updatedAt: now,
				});
				// Delete at most one organization doc and its related structure per call.
				return { done: false, deletedCount: 1 };
			}

			// In shared organizations, preserve the organization default `home` workspace and
			// only delete extra workspaces that have no active member other than the
			// reset user.
			for (const workspace of workspaces) {
				// Same as the personal-organization loop above: this loop deletes, so it accepts the
				// `default` flag as well as `organization.defaultWorkspaceId` and keeps either one.
				if (workspace.default || workspace._id === organization.defaultWorkspaceId) {
					// The organization default workspace carries the organization membership
					// roster. Keep it.
					continue;
				}

				// For non-default workspaces, delete only data that belongs solely to
				// the reset user. The workspace qualifies when the reset user is an
				// active workspace member or owns the organization, and nobody else is an
				// active workspace member.
				const [resetUserMembership, activeUserBefore, activeUserAfter] = await Promise.all([
					ctx.db
						.query("organizations_workspaces_users")
						.withIndex("by_active_user_organization_workspace", (q) =>
							q
								.eq("active", true)
								.eq("userId", user._id)
								.eq("organizationId", organization._id)
								.eq("workspaceId", workspace._id),
						)
						.first(),
					ctx.db
						.query("organizations_workspaces_users")
						.withIndex("by_active_organization_workspace_user", (q) =>
							q
								.eq("active", true)
								.eq("organizationId", organization._id)
								.eq("workspaceId", workspace._id)
								.lt("userId", user._id),
						)
						.first(),
					ctx.db
						.query("organizations_workspaces_users")
						.withIndex("by_active_organization_workspace_user", (q) =>
							q
								.eq("active", true)
								.eq("organizationId", organization._id)
								.eq("workspaceId", workspace._id)
								.gt("userId", user._id),
						)
						.first(),
				]);
				// Skip when the reset user is neither an active member nor the
				// organization owner, or when another active member still uses it.
				if ((!resetUserMembership && organization.ownerUserId !== user._id) || activeUserBefore || activeUserAfter) {
					continue;
				}

				const workspaceDelete = await db_delete_workspace_batch(ctx, {
					organizationId: organization._id,
					workspaceId: workspace._id,
					batchSize: batch_size(args),
				});
				if (!workspaceDelete.done) {
					// The workspace still has more docs than this call is allowed to delete.
					return workspaceDelete;
				}

				// The extra workspace is gone, so release one workspace quota slot from
				// its organization.
				await quotas_db_ensure(ctx, {
					quotaName: "extra_workspaces",
					organizationId: organization._id,
					now,
				});
				const quota = await quotas_db_get(ctx, {
					quotaName: "extra_workspaces",
					organizationId: organization._id,
				});
				await ctx.db.patch("quotas", quota._id, {
					usedCount: Math.max(0, quota.usedCount - 1),
					updatedAt: now,
				});
				// Delete at most one shared extra workspace doc and its related structure per call.
				return { done: false, deletedCount: 1 };
			}
		}

		// The reset also removes the user's browser records in every workspace, including the saved
		// logins. Each deleted profile gets its runner wipe.
		const browserDelete = await files_browser_db_delete_user_batch(ctx, {
			userId: user._id,
			batchSize: batch_size(args),
		});
		if (!browserDelete.done) {
			return browserDelete;
		}

		// The preserved home workspace is usable again only after its store, sessions, and installations
		// are gone. Real workspace deletion removes this fence with the workspace doc instead.
		const resetWorkspace = await ctx.db.get("organizations_workspaces", defaultTenant.defaultWorkspaceId);
		if (resetWorkspace?.pluginDataPurgeStartedAt !== undefined) {
			await ctx.db.patch("organizations_workspaces", resetWorkspace._id, {
				pluginDataPurgeStartedAt: undefined,
			});
			await files_media_validation_db_advance_version(ctx, {
				organizationId: resetWorkspace.organizationId,
				workspaceId: resetWorkspace._id,
			});
		}

		// No reset-owned data was left to delete.
		return { done: true, deletedCount: 0 };
	},
});

/**
 * Tombstones a user and advances the bounded cleanup that must finish before provider writes.
 *
 * The admin action repeats this mutation before calling external providers. This keeps the
 * local account authoritative and ensures no user-owned session or publisher doc is left.
 */
export const prepare_user_for_hard_deletion = internalMutation({
	args: {
		userId: v.id("users"),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.boolean(),
	handler: async (ctx, args) => {
		const user = await ctx.db.get("users", args.userId);
		if (!user) {
			return true;
		}

		const now = Date.now();
		if (await files_draft_split_paused(ctx)) return false;
		if (user.deletedAt == null) {
			await db_prepare_user_for_deletion(ctx, {
				user,
				now,
			});
		}
		// Keep this marker through bounded continuations and provider retries. The final local
		// mutation clears it only after every destructive step succeeds.
		if (user.deletionFinalizationStartedAt == null) {
			await ctx.db.patch("users", user._id, {
				deletionFinalizationStartedAt: now,
			});
		}

		const batchSize = batch_size(args);
		const transferRuns = await db_drain_user_transfer_runs_batch(ctx, { userId: args.userId, batchSize });
		if (!transferRuns.done) {
			return false;
		}

		const deletedBashJobCount = await db_drain_user_bash_jobs_batch(ctx, { userId: args.userId, batchSize });
		if (deletedBashJobCount > 0) return false;

		const trashRequests = await files_trash_requests_db_delete_batch(ctx, { userId: args.userId });
		if (!trashRequests.done) return false;

		const reviewRuns = await db_drain_user_pending_review_runs_batch(ctx, {
			userId: args.userId,
			batchSize,
		});
		if (!reviewRuns.done) return false;

		const deletedWritePolicyRunCount = await db_drain_user_write_policy_runs_batch(ctx, { userId: args.userId });
		if (deletedWritePolicyRunCount > 0) return false;

		const deletedArchiveRunCount = await db_drain_user_archive_runs_batch(ctx, { userId: args.userId });
		if (deletedArchiveRunCount > 0) return false;

		const browserDelete = await files_browser_db_delete_user_batch(ctx, { userId: args.userId, batchSize });
		if (!browserDelete.done) return false;

		const deletedSessionCount = await db_drain_user_plugin_ui_sessions_batch(ctx, {
			userId: args.userId,
			batchSize,
		});
		if (deletedSessionCount > 0) {
			return false;
		}

		const deletedPublisherDocCount = await db_drain_user_plugin_publisher_docs_batch(ctx, {
			userId: args.userId,
			batchSize,
		});
		// Repeat every nonempty publisher phase: a short batch may leave later families untouched.
		if (deletedPublisherDocCount > 0) {
			return false;
		}

		const deletedInboxDocCount = await db_drain_user_inbox_batch(ctx, {
			userId: args.userId,
			batchSize,
		});
		if (deletedInboxDocCount > 0) {
			return false;
		}

		const deletedPermissionGrantCount = await db_drain_user_direct_permission_grants_batch(ctx, {
			userId: args.userId,
			batchSize,
		});
		return deletedPermissionGrantCount === 0;
	},
});

/**
 * Internal admin finalization entrypoint for auth-removing hard-delete modes.
 *
 * This advances bounded local finalization after the admin caller finishes provider deletion.
 * It may preserve or remove auth and billing state depending on the caller's mode.
 */
export const finalize_user_deletion_data = internalMutation({
	args: {
		userId: v.id("users"),
		deleteUserAuth: v.optional(v.boolean()),
		deleteBillingState: v.optional(v.boolean()),
		deleteUserRecord: v.optional(v.boolean()),
		_test_batchSize: v.optional(v.number()),
		_test_disableReschedule: v.optional(v.boolean()),
	},
	returns: v.boolean(),
	handler: async (ctx, args) => {
		const user = await ctx.db.get("users", args.userId);
		if (!user) {
			return true;
		}

		const now = Date.now();
		// Finalization is idempotent, so direct admin callers may pass either a live or tombstoned user.
		if (await files_draft_split_paused(ctx)) return false;
		await db_prepare_user_for_deletion(ctx, {
			user,
			now,
		});
		// This entrypoint now has bounded continuations of its own, so fence recovery before its first pass.
		if (user.deletionFinalizationStartedAt == null) {
			await ctx.db.patch("users", user._id, {
				deletionFinalizationStartedAt: now,
			});
		}

		const batchSize = batch_size(args);
		const drainedFinalizationDocs = await db_drain_user_finalization_batch(ctx, {
			userId: user._id,
			now,
			batchSize,
		});
		if (!drainedFinalizationDocs.done) {
			return false;
		}

		// Provider deletion has succeeded before this mutation runs. Only now make retained tenant
		// requests immediate, one indexed batch at a time.
		const eligibleRequestCount = await db_make_user_deletion_requests_eligible_batch(ctx, {
			userId: user._id,
			now,
			batchSize,
		});
		if (eligibleRequestCount > 0) {
			return false;
		}

		const userDeletionRequest = await ctx.db
			.query("data_deletion_requests")
			.withIndex("by_user_scope", (q) => q.eq("userId", user._id).eq("scope", "user"))
			.first();
		if (userDeletionRequest) {
			await ctx.db.delete("data_deletion_requests", userDeletionRequest._id);
		}

		const remainingDeletionRequest = args.deleteUserRecord
			? await ctx.db
					.query("data_deletion_requests")
					.withIndex("by_user", (q) => q.eq("userId", user._id))
					.first()
			: null;
		if (remainingDeletionRequest && !args._test_disableReschedule) {
			// Schedule the tenant worker in the same transaction that removes the user. A retry cannot
			// discover these requests after the user record is gone.
			await ctx.scheduler.runAfter(0, internal.data_deletion.enqueue_deletion_requests_processing, {});
		}

		await db_finalize_deleted_user(ctx, {
			userId: user._id,
			now,
			deleteUserAuth: args.deleteUserAuth,
			deleteBillingState: args.deleteBillingState,
			deleteUserRecord: args.deleteUserRecord,
		});

		return true;
	},
});

// #endregion admin hard deletion

// #region data deletion orchestration

const DELETION_MUTATION_STEPS_PER_ACTION = 25;
const USER_DELETION_REQUEST_BATCH_SIZE = 20;
const ORGANIZATION_DELETION_REQUEST_BATCH_SIZE = 50;
const WORKSPACE_DELETION_REQUEST_BATCH_SIZE = 200;

/**
 * Processes a limited number of eligible deletion requests.
 *
 * Requests run in order: users, organizations, then workspaces. Each request deletes
 * one limited deletion step, so large deletes stay retryable and continue in later
 * Workpool jobs when `shouldReschedule` is true.
 */
async function run_deletion_request_batches(
	ctx: ActionCtx,
	args: {
		_test_now?: number;
		_test_batchSize?: number;
	},
) {
	const test_now = args._test_now;
	/**
	 * Number of request-processing mutations attempted by this worker run.
	 */
	let steps = 0;
	/**
	 * Whether the Workpool action should enqueue another run after this pass.
	 */
	let shouldReschedule = false;

	// Bound each worker run so a large deletion queue continues through follow-up Workpool jobs
	// without one action monopolizing the scheduler.
	while (steps < DELETION_MUTATION_STEPS_PER_ACTION) {
		let madeProgress = false;
		let hadFailure = false;

		const userRequestIds: Id<"data_deletion_requests">[] = await ctx.runQuery(
			internal.data_deletion.list_deletion_request_ids_by_scope,
			{ scope: "user", limit: USER_DELETION_REQUEST_BATCH_SIZE, _test_now: test_now },
		);
		shouldReschedule ||= userRequestIds.length >= USER_DELETION_REQUEST_BATCH_SIZE;

		// Process each request independently so one failed request does not stop the batch.
		// Count attempts, not only successful deletes, toward the per-run step budget.
		for (const requestId of userRequestIds) {
			try {
				const result = (await ctx.runMutation(internal.data_deletion.process_user_deletion_request, {
					requestId,
					_test_now: test_now,
					_test_batchSize: args._test_batchSize,
				})) as process_user_deletion_request_Result;
				if ("paused" in result && result.paused) return { steps: steps + 1, shouldReschedule: true };
				madeProgress ||= result.deletedCount > 0 || result.done;
				shouldReschedule ||= !result.done;
			} catch (error) {
				hadFailure = true;
				shouldReschedule = true;
				console.error("Failed to process user deletion request", {
					error,
					requestId,
				});
			}

			// This request attempted one mutation, so it counts against this worker run.
			steps += 1;
			if (steps >= DELETION_MUTATION_STEPS_PER_ACTION) {
				break;
			}
		}

		// If user requests used the whole step budget, continue later before moving
		// on to lower-priority organization/workspace requests.
		if (steps >= DELETION_MUTATION_STEPS_PER_ACTION) {
			shouldReschedule ||= userRequestIds.length > 0;
			break;
		}

		const organizationRequestIds: Id<"data_deletion_requests">[] = await ctx.runQuery(
			internal.data_deletion.list_deletion_request_ids_by_scope,
			{
				scope: "organization",
				limit: ORGANIZATION_DELETION_REQUEST_BATCH_SIZE,
				_test_now: test_now,
			},
		);
		shouldReschedule ||= organizationRequestIds.length >= ORGANIZATION_DELETION_REQUEST_BATCH_SIZE;

		// Process each request independently so one failed request does not stop the batch.
		// Count attempts, not only successful deletes, toward the per-run step budget.
		for (const requestId of organizationRequestIds) {
			try {
				const result = (await ctx.runMutation(internal.data_deletion.process_organization_deletion_request, {
					requestId,
					_test_batchSize: args._test_batchSize,
				})) as process_organization_deletion_request_Result;
				if ("paused" in result && result.paused) return { steps: steps + 1, shouldReschedule: true };
				madeProgress ||= result.deletedCount > 0 || result.done;
				shouldReschedule ||= !result.done;
			} catch (error) {
				hadFailure = true;
				shouldReschedule = true;
				await ctx.runMutation(internal.data_deletion.move_failed_deletion_request_to_queue_tail, {
					requestId,
					attemptedAt: test_now ?? Date.now(),
				});
				console.error("Failed to process organization deletion request", {
					error,
					requestId,
				});
			}

			// This request attempted one mutation, so it counts against this worker run.
			steps += 1;
			if (steps >= DELETION_MUTATION_STEPS_PER_ACTION) {
				break;
			}
		}

		// If organization requests used the whole step budget, continue later before
		// moving on to lower-priority workspace requests.
		if (steps >= DELETION_MUTATION_STEPS_PER_ACTION) {
			shouldReschedule ||= organizationRequestIds.length > 0;
			break;
		}

		const workspaceRequestIds: Id<"data_deletion_requests">[] = await ctx.runQuery(
			internal.data_deletion.list_deletion_request_ids_by_scope,
			{ scope: "workspace", limit: WORKSPACE_DELETION_REQUEST_BATCH_SIZE, _test_now: test_now },
		);
		shouldReschedule ||= workspaceRequestIds.length >= WORKSPACE_DELETION_REQUEST_BATCH_SIZE;

		// Process each request independently so one failed request does not stop the batch.
		// Count attempts, not only successful deletes, toward the per-run step budget.
		for (const requestId of workspaceRequestIds) {
			try {
				const result = (await ctx.runMutation(internal.data_deletion.process_workspace_deletion_request, {
					requestId,
					_test_batchSize: args._test_batchSize,
				})) as process_workspace_deletion_request_Result;
				if ("paused" in result && result.paused) return { steps: steps + 1, shouldReschedule: true };
				madeProgress ||= result.deletedCount > 0 || result.done;
				shouldReschedule ||= !result.done;
			} catch (error) {
				hadFailure = true;
				shouldReschedule = true;
				await ctx.runMutation(internal.data_deletion.move_failed_deletion_request_to_queue_tail, {
					requestId,
					attemptedAt: test_now ?? Date.now(),
				});
				console.error("Failed to process workspace deletion request", {
					error,
					requestId,
				});
			}

			// This request attempted one mutation, so it counts against this worker run.
			steps += 1;
			if (steps >= DELETION_MUTATION_STEPS_PER_ACTION) {
				break;
			}
		}

		// If workspace requests used the whole step budget, continue later. There
		// may be more workspace requests than this worker run was allowed to attempt.
		if (steps >= DELETION_MUTATION_STEPS_PER_ACTION) {
			shouldReschedule ||= workspaceRequestIds.length > 0;
			break;
		}

		// Stop when no request deleted data or finished in this pass. If a processor
		// threw, enqueue another run because the request doc stayed retryable.
		if (!madeProgress && !hadFailure) {
			shouldReschedule = false;
			break;
		}
		if (!madeProgress) {
			break;
		}
	}

	return { shouldReschedule, steps };
}

export const process_deletion_requests = internalAction({
	args: {
		/**
		 * Internal simulated wall time (ms) for listing and per-request mutations used by tests.
		 *
		 * Omit in normal production flows; downstream handlers use `Date.now()`.
		 */
		_test_now: v.optional(v.number()),
		_test_batchSize: v.optional(v.number()),
		_test_disableReschedule: v.optional(v.boolean()),
	},
	returns: v.object({
		shouldReschedule: v.boolean(),
		steps: v.number(),
	}),
	handler: async (ctx, args) => {
		const split = await ctx.runQuery(internal.files_draft_split.status, {});
		if (split && split.phase !== "prepare") {
			if (!args._test_disableReschedule)
				await ctx.scheduler.runAfter(5_000, internal.data_deletion.enqueue_deletion_requests_processing, args);
			return { shouldReschedule: true, steps: 0 };
		}
		const result = await run_deletion_request_batches(ctx, args);

		if (result.shouldReschedule && !args._test_disableReschedule) {
			await data_deletion_workpool.enqueueAction(ctx, internal.data_deletion.process_deletion_requests, args);
		}

		return result;
	},
});

export const enqueue_deletion_requests_processing = internalAction({
	args: {
		/**
		 * Internal simulated wall time (ms) for listing and per-request mutations used by tests.
		 *
		 * Omit in normal production flows; downstream handlers use `Date.now()`.
		 */
		_test_now: v.optional(v.number()),
		_test_batchSize: v.optional(v.number()),
		_test_disableReschedule: v.optional(v.boolean()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		await data_deletion_workpool.enqueueAction(ctx, internal.data_deletion.process_deletion_requests, args);

		return null;
	},
});

// #endregion data deletion orchestration

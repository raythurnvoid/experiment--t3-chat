// Files nodes are organized as a file tree where each node is either a folder or a Markdown file.
//
// This structure allows file-system-like operations such as finding all items under a path (`/docs/*`) or
// listing folder children and reading file content (`/docs/README.md`).

import { action, internalAction, internalQuery, query, type QueryCtx, type MutationCtx } from "./_generated/server.js";
import {
	db_get_file_content_materialization_db_state,
	db_get_file_content_materialization_header,
	files_content_materialization_workpool,
	files_nodes_db_get_content_version,
} from "./files_nodes_db.ts";
import {
	files_nodes_db_resolve_parent_restricted_scope,
	files_nodes_db_authorize_read_only_management,
	files_write_policy_db_has_write_context_permission as db_has_write_context_permission,
	files_nodes_db_require_read_only_management,
} from "./files_write_policy_db.ts";
import { files_path_depth, files_nodes_db_create_node_recursively_at_path } from "./files_nodes_create_db.ts";
import { internalMutation, mutation } from "./functions.ts";
import type { Doc, Id } from "./_generated/dataModel";
import {
	paginationOptsValidator,
	paginationResultValidator,
	type RegisteredMutation,
	type RegisteredQuery,
	type IndexRange,
} from "convex/server";
import {
	path_extract_segments_from,
	server_path_normalize,
	server_convex_get_user_fallback_to_anonymous,
	path_join,
	path_tree_prefix_upper_bound,
} from "../server/server-utils.ts";
import { compareValues, v, type Infer } from "convex/values";
import { z } from "zod";
import {
	date_get_week_start_timestamp,
	date_get_day_start_timestamp,
	date_get_hour_start_timestamp,
	date_MS_DAY,
	date_MS_DAYS_30,
	date_MS_WEEK,
} from "../shared/date.ts";
import {
	files_ROOT_ID,
	files_IMPORT_MAX_ITEMS_PER_CALL,
	files_MAX_UPLOADS_BYTES,
	files_MAX_UNMATERIALIZED_YJS_UPDATE_BYTES,
	files_MAX_UNMATERIALIZED_YJS_UPDATE_COUNT,
	files_MAX_YJS_WIRE_BYTES,
	files_UPLOAD_PATH_TAKEN_MESSAGE,
	files_INVALID_CONTENT_TYPE_MESSAGE,
	files_get_signed_download_serving,
	files_resolve_upload_content_type,
	files_is_inline_media_content_type,
	files_get_utf8_byte_size,
	files_node_has_editable_text_content,
	files_node_has_editable_yjs_state,
	files_pending_update_has_pending_chunks,
	files_db_delete_pending_update_yjs_states,
	files_db_patch_pending_update,
	files_db_delete_pending_update,
	files_db_get_visible_node_by_path,
	files_db_get_path_access,
	type files_YjsRootKind,
} from "../server/files.ts";
import { files_yjs_COMPACTION_RETRY_MESSAGE, files_yjs_scan_client_update } from "../shared/files-yjs.ts";
import { files_metadata_SEARCH_VALUE_MAX_LENGTH } from "../shared/files-metadata.ts";
import { files_sort_text_key } from "../shared/files-sort.ts";
import { path_name_of } from "../shared/paths.ts";
import { Result, Result_all } from "common/errors-as-values-utils.ts";
import { composite_id, should_never_happen, text_head } from "../shared/shared-utils.ts";
import { organizations_is_global_organization_id } from "../shared/organizations.ts";
import app_convex_schema, {
	ai_chat_workspaces_source_validator,
	files_metadata_search_plan_validator,
	files_pending_target_validator,
	file_content_materialization_state_validator,
	file_content_materialization_header_validator,
	files_saved_stream_validator,
	files_index_stream_validator,
} from "./schema.ts";
import { files_search_db_create_reader } from "./files_search.ts";
import {
	files_saved_placement_db_get_node,
	files_saved_placement_db_get_view,
	files_saved_placement_db_get_proposal,
	files_saved_placement_db_get_sequence,
} from "../server/files-saved-placement.ts";
import { files_saved_stream_db_create } from "../server/files-saved-stream.ts";
import {
	files_saved_index_db_get_stream,
	files_saved_index_db_get_view,
	type files_saved_index_ViewTag,
} from "../server/files-saved-index.ts";
import { files_content_retention_db_uses_asset } from "../server/files-content-retention.ts";
import {
	files_saved_content_collect,
	files_saved_content_db_plain_text_chunks,
	files_saved_content_db_hydrate_text_chunk,
	files_saved_content_db_text_headers,
	files_saved_content_db_text_chunks,
	files_saved_content_db_yjs_updates,
} from "../server/files-saved-content.ts";
import { files_index_range_apply, files_index_range_phases } from "../server/files-index-range.ts";
import {
	files_tree_walk_db_boundaries,
	files_tree_walk_db_resolve_stack,
	files_tree_walk_check_frame,
	files_tree_walk_boundary_status_validator,
	files_tree_walk_frame_validator,
	files_tree_walk_phase,
	files_tree_walk_stack_validator,
} from "../server/files-tree-walk.ts";
import { files_share_links_db_is_selected } from "../server/files-share-links.ts";
import {
	files_archive_runs_REQUEST_MAX_CHECK_NODES,
	files_archive_runs_REQUEST_MAX_NODES,
} from "../server/files-archive-runs.ts";
import { files_saved_placement_db_get_search_generation } from "../server/files-saved-placement.ts";
import {
	files_move_reservations_db_check,
	files_move_reservations_db_check_node_write,
	files_move_reservations_db_enter_security,
	files_move_reservations_db_find_blocker,
} from "../server/files-move-reservations.ts";
import { files_visible_db_create_reader } from "./files_visible_db.ts";
import {
	files_media_validation_db_advance_version,
	files_media_validation_db_can_back_media,
} from "./files_media_validation.ts";
import type { files_PendingTarget } from "../shared/files.ts";
import { internal } from "./_generated/api.js";
import { doc } from "convex-helpers/validators";
import { billing_event } from "../server/billing.ts";
import { convex_error, convex_invalid_cursor_error, v_result } from "../server/convex-utils.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { ai_chat_workspaces_db_authorize_file_scope } from "./ai_chat_workspaces.ts";
import { files_db_resolve_scope } from "./files_scopes.ts";
import { files_share_links_db_delete_for_node } from "./files_share_links_db.ts";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import { files_nodes_db_set_public } from "./files_sharing_db.ts";
import { files_updated_by_db_delete_for_node, files_updated_by_db_sync_node } from "./files_updated_by.ts";
import { files_db_authorize_file_read } from "./files_volume_access.ts";
import {
	access_control_create_file_checker,
	access_control_db_authorize_membership,
	access_control_db_authorize_node,
	access_control_db_authorize_file_write,
	access_control_db_can_act_on_file_node,
	access_control_db_filter_readable_file_nodes,
	access_control_subject_validator,
	type access_control_Subject,
} from "./access_control.ts";
import { access_control_subject_reads_drafts } from "../shared/access-control.ts";
import { billing_db_check_credits, billing_pick_billed_user_id, billing_ingest_events } from "./billing_db.ts";
import { files_stored_uploads_db_admit } from "./files_stored_uploads.ts";
import { files_transfer_source_versions_equal } from "./files_transfer.ts";
import { rate_limiter_check_by_key, rate_limiter_limit_by_key } from "./rate_limiter.ts";
import {
	files_ANCESTOR_FIELD_COUNT,
	files_derive_tree_path_for_file_node,
	files_lowercase_extension,
	files_default_text_shape_for_name,
	files_get_normalized_node_path_segments,
	files_normalize_markdown_name,
	files_normalize_name,
	files_normalize_special_node_path,
	files_normalize_upload_file_name,
	files_parse_content_type_prefix,
	files_pending_update_index_revision,
	files_TEXT_SEARCH_MAX_RESULTS,
	files_NAME_MAX_LENGTH,
	type files_VisibleEntry,
	files_check_name_and_path_length,
	files_PATH_MAX_LENGTH,
	files_check_new_folder_count,
	files_check_request_folder_prefixes,
	files_archive_operation_id_cutoff,
	files_archive_operation_id_new,
	files_NEW_FOLDER_DEPTH_MAX,
} from "../shared/files.ts";
import {
	files_search_query_field_path_is_valid,
	files_search_query_FIELD_PATH_MAX_LENGTH,
	files_search_query_FOLDER_PATH_MAX_LENGTH,
	files_search_query_GUEST_FIELD_PROBLEM,
	files_search_query_CONTENT_FOLDER_PROBLEM,
	files_search_query_FOLDER_TOO_DEEP_PROBLEM,
	files_search_query_GUEST_NAME_PROBLEM,
	files_search_query_VALUE_TOO_LONG_PROBLEM,
} from "../shared/files-search-query.ts";
import {
	files_archive_runs_db_check_fast,
	files_archive_runs_db_parent_refusal,
	files_archive_runs_db_select_restore,
	files_archive_runs_db_check_plugin_pins,
	files_archive_runs_db_start,
	files_archive_runs_db_start_purge,
	files_archive_runs_get_all_refused_nay,
} from "./files_archive_runs.ts";
import { files_subtree_ops_db_check_live_limit } from "./files_subtree_ops_db.ts";
import { files_transfer_db_start_rename } from "./files_transfer.ts";
import { public_api_service_uploads_db_get_target_by_asset } from "./public_api_service_uploads.ts";
import { public_api_credentials_db_get_write_context } from "./public_api_credentials_db.ts";
import { files_pending_nodes_db_create } from "./files_pending_nodes.ts";
import { files_pending_update_db_release_replacement_asset } from "./files_pending_updates_db.ts";
import {
	files_pending_nodes_db_get_ancestry,
	files_pending_nodes_db_resolve_read_target,
} from "./files_pending_nodes_db.ts";
import { quotas_db_ensure } from "./quotas.ts";
import {
	files_pending_overlay_db_follow_saved_scope,
	files_pending_overlay_db_schedule_saved_scope,
	files_pending_overlay_list,
	files_pending_overlay_list_over_budget,
} from "../server/files-pending-overlay.ts";
import { files_trash_entries_db_delete, files_trash_entries_db_insert } from "../server/files-trash-entries.ts";
import { quotas } from "../shared/quotas.ts";
import { r2 } from "./r2_client.ts";
import {
	r2_create_asset_key,
	r2_enqueue_object_deletion_job,
	r2_PUT_MAY_ARRIVE_MARGIN_MS,
	r2_UNFINALIZED_ASSET_TTL_MS,
} from "./r2_assets.ts";
import {
	type files_nodes_WriteContext,
	files_nodes_user_write_context,
	files_nodes_db_require_user_writable,
} from "../server/files-write-policy.ts";
import {
	files_nodes_db_get_tree_reader,
	files_tree_db_get_readable_node,
	files_tree_db_is_removed_upload,
	files_tree_db_page_needs_split,
	files_tree_db_page_split_required,
} from "./files_tree_db.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). No mutable module-level state allowed here.
export const experimental_reuseContext = true;

// A search box page holds at most this many rows. A text search page has no split cursor and can
// grow on a rerun, so a bigger one restarts from the first page before any per-row read.
const SEARCH_SAVED_MAX_ITEMS = 100;
// The split guard of the search box's link pages. Each row reads its node with one
// `get` and checks access once per restricted scope. The worst row is its own restricted scope,
// read by a member: the node, the scope node, the user grant, 2 role assignments and 2 role
// grants, 7 reads, so floor(3,000 / 7) = 428, and the guard is 400.
const SEARCH_SAVED_SPLIT_GUARD = 400;
const SEARCH_SAVED_TEXT_MAX_LENGTH = 200;
// Like a Bash cursor: a custom-field search can go on for a day.
const SEARCH_SAVED_CURSOR_TTL_MS = 24 * 60 * 60 * 1000;

export async function enqueue_file_content_materialization(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		nodeId: Id<"files_nodes">;
		userId: Id<"users">;
		targetSequence: number;
		delayMs: number;
	},
) {
	const existingJobs = await ctx.db
		.query("files_content_materialization_jobs")
		.withIndex("by_fileNode", (q) => q.eq("fileNodeId", args.nodeId))
		.collect();

	const jobId = await files_content_materialization_workpool.enqueueAction(
		ctx,
		internal.files_nodes_content.materialize_file_content,
		{
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			nodeId: args.nodeId,
			userId: args.userId,
			targetSequence: args.targetSequence,
		},
		{
			runAfter: args.delayMs,
		},
	);

	await Promise.all([
		ctx.db.insert("files_content_materialization_jobs", {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			fileNodeId: args.nodeId,
			jobId,
			targetSequence: args.targetSequence,
		}),
		...existingJobs.map((job) => files_content_materialization_workpool.cancel(ctx, job.jobId)),
		...existingJobs.map((job) => ctx.db.delete("files_content_materialization_jobs", job._id)),
	]);
}

/**
 * Stop materialization for one file and forget its job docs.
 *
 * Cancel the workpool item before deleting the tracking doc. Deleting the doc alone leaves the
 * worker running, and that worker still writes the file's Yjs snapshot object to R2 after the
 * caller removed it. The workspace purge cancels in this order for the same reason.
 */
export async function cancel_file_content_materialization(ctx: MutationCtx, args: { nodeId: Id<"files_nodes"> }) {
	const jobs = await ctx.db
		.query("files_content_materialization_jobs")
		.withIndex("by_fileNode", (q) => q.eq("fileNodeId", args.nodeId))
		.collect();

	await Promise.all([
		...jobs.map((job) => files_content_materialization_workpool.cancel(ctx, job.jobId)),
		...jobs.map((job) => ctx.db.delete("files_content_materialization_jobs", job._id)),
	]);
}

export const get_by_path = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
		workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
		path: v.string(),
		/**
		 * Who is looking. Required, not optional, so a new caller cannot forget it and quietly get an
		 * unfiltered view: a restricted node answers `null` for anybody without a grant on it.
		 */
		visibilityUserId: v.id("users"),
		/** Who the access checks act as. `visibilityUserId` only picks personal rows and drafts. */
		subject: access_control_subject_validator,
		/** When set, resolve through this user's pending path overlay (their pending moves). */
		overlayUserId: v.optional(v.id("users")),
	},
	returns: v.union(doc(app_convex_schema, "files_nodes"), v.null()),
	handler: async (ctx, args) => {
		const authorized = await files_db_authorize_file_read(ctx, { ...args, userId: args.visibilityUserId });
		if (authorized._nay) return null;
		const scope = files_db_resolve_scope(ctx, args.workspaceId);
		if (scope.kind === "volume") return await files_db_get_visible_node_by_path(ctx, args);
		if (
			args.overlayUserId &&
			access_control_subject_reads_drafts(args.subject) &&
			!organizations_is_global_organization_id(args.organizationId) &&
			scope.kind === "workspace"
		) {
			if (args.overlayUserId !== args.visibilityUserId) return null;
			const reader = await files_visible_db_create_reader(ctx, {
				organizationId: args.organizationId,
				workspaceId: scope.workspaceId,
				userId: args.visibilityUserId,
				readLimit: 2048,
			});
			const entry = await reader.resolvePath(args.path);
			if (reader.exhausted) throw convex_error({ message: "File path lookup exceeded its read limit." });
			return entry?.kind === "saved" ? entry.node : null;
		}
		const fileNode = await files_db_get_visible_node_by_path(ctx, args);
		if (!fileNode) {
			return null;
		}

		const [readable] = await access_control_db_filter_readable_file_nodes(ctx, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			subject: args.subject,
			nodes: [fileNode],
		});
		return readable ?? null;
	},
});

export type files_nodes_get_by_path_Result =
	typeof get_by_path extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/** `files_db_get_path_access` for actions (Bash, the API, the agent tools). */
export const get_path_access = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
		workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
		subject: access_control_subject_validator,
		path: v.string(),
	},
	returns: v.union(
		v.object({ status: v.literal("found"), node: doc(app_convex_schema, "files_nodes") }),
		v.object({ status: v.literal("locked"), node: v.union(doc(app_convex_schema, "files_nodes"), v.null()) }),
		v.object({ status: v.literal("missing") }),
	),
	handler: async (ctx, args) => {
		// A chat that cannot use this workspace sees nothing in it, so nothing is locked for it either.
		if (
			args.agentSource &&
			(args.subject.kind !== "user" ||
				(await files_db_authorize_file_read(ctx, { ...args, userId: args.subject.userId }))._nay)
		) {
			return { status: "missing" as const };
		}
		const scope = files_db_resolve_scope(ctx, args.workspaceId);
		// Volumes and mounts have no restricted items.
		if (organizations_is_global_organization_id(args.organizationId) || scope.kind !== "workspace") {
			const node = await files_db_get_visible_node_by_path(ctx, args);
			return node ? { status: "found" as const, node } : { status: "missing" as const };
		}
		return await files_db_get_path_access(ctx, { ...args, workspaceId: scope.workspaceId });
	},
});

export const get_visible_entry_by_path = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
		workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
		path: v.string(),
		visibilityUserId: v.id("users"),
		/** Who the access checks act as. `visibilityUserId` only picks personal rows and drafts. */
		subject: access_control_subject_validator,
		overlayUserId: v.optional(v.id("users")),
	},
	returns: v.union(
		v.object({
			kind: v.literal("saved"),
			node: doc(app_convex_schema, "files_nodes"),
			pendingUpdate: v.union(doc(app_convex_schema, "files_pending_updates"), v.null()),
			path: v.string(),
		}),
		v.object({
			kind: v.literal("private"),
			node: doc(app_convex_schema, "files_pending_nodes"),
			pendingUpdate: doc(app_convex_schema, "files_pending_updates"),
			path: v.string(),
		}),
		v.null(),
	),
	handler: async (ctx, args): Promise<files_VisibleEntry | null> => {
		const authorized = await files_db_authorize_file_read(ctx, { ...args, userId: args.visibilityUserId });
		if (authorized._nay) return null;
		const scope = files_db_resolve_scope(ctx, args.workspaceId);
		if (organizations_is_global_organization_id(args.organizationId) || scope.kind !== "workspace") {
			const node = await files_db_get_visible_node_by_path(ctx, args);
			return node ? { kind: "saved" as const, node, pendingUpdate: null, path: args.path } : null;
		}

		const organizationId = args.organizationId;
		const workspaceId = scope.workspaceId;
		const membership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_user_organization_workspace_active", (q) =>
				q
					.eq("userId", args.visibilityUserId)
					.eq("organizationId", organizationId)
					.eq("workspaceId", workspaceId)
					.eq("active", true),
			)
			.first();
		if (!membership) return null;

		const savedNode =
			args.overlayUserId === undefined || !access_control_subject_reads_drafts(args.subject)
				? await files_db_get_visible_node_by_path(ctx, { organizationId, workspaceId, path: args.path })
				: null;

		const entry: files_VisibleEntry | null =
			args.overlayUserId === undefined || !access_control_subject_reads_drafts(args.subject)
				? savedNode
					? { kind: "saved" as const, node: savedNode, pendingUpdate: null, path: args.path }
					: null
				: args.overlayUserId === args.visibilityUserId
					? ((await ctx.runQuery(internal.files_visible.internal_get_by_path, {
							organizationId,
							workspaceId,
							userId: args.visibilityUserId,
							path: args.path,
						})) as files_VisibleEntry | null)
					: null;
		if (!entry) return null;

		let accessNode: Doc<"files_nodes"> | null;
		if (entry.kind === "private") {
			const ancestry = await files_pending_nodes_db_get_ancestry(ctx, {
				organizationId,
				workspaceId,
				userId: args.visibilityUserId,
				privateNodeId: entry.node._id,
			});
			if (ancestry._nay) return null;
			accessNode = ancestry._yay.savedParent;
		} else {
			accessNode = entry.node;
		}

		// A draft at the top level has no saved parent, so it needs read on the workspace root.
		const readable = await access_control_db_can_act_on_file_node(ctx, {
			organizationId,
			workspaceId,
			subject: args.subject,
			fileNode: accessNode,
			permission: "content.read",
		});
		return readable ? entry : null;
	},
});

export type files_nodes_get_visible_entry_by_path_Result =
	typeof get_visible_entry_by_path extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

export const get_visible_target_by_path = query({
	args: { membershipId: v.id("organizations_workspaces_users"), path: v.string() },
	returns: v.union(
		v.object({ target: files_pending_target_validator, kind: doc(app_convex_schema, "files_nodes").fields.kind }),
		v.null(),
	),
	// The two same-file lookups below make an inference cycle, so name the return type.
	handler: async (ctx, args): Promise<{ target: files_PendingTarget; kind: Doc<"files_nodes">["kind"] } | null> => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) throw convex_error({ message: "Unauthenticated" });
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) return null;
		const path = server_path_normalize(args.path);
		// Look up the saved row first, with its access check. An unreadable saved row counts as not
		// found, so the answer never depends on a locked row. Only then look for the caller's own
		// drafts at this path, so a link to a draft still opens.
		const savedEntry = (await ctx.runQuery(internal.files_nodes.get_visible_entry_by_path, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			visibilityUserId: userAuth.id,
			subject: { kind: "user", userId: userAuth.id, plugin: null },
			path,
		})) as files_nodes_get_visible_entry_by_path_Result;
		const entry: files_nodes_get_visible_entry_by_path_Result =
			savedEntry ??
			((await ctx.runQuery(internal.files_nodes.get_visible_entry_by_path, {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				visibilityUserId: userAuth.id,
				subject: { kind: "user", userId: userAuth.id, plugin: null },
				overlayUserId: userAuth.id,
				path,
			})) as files_nodes_get_visible_entry_by_path_Result);
		if (!entry) return null;
		return {
			target:
				entry.kind === "private"
					? { kind: "private" as const, id: entry.node._id }
					: { kind: "saved" as const, id: entry.node._id },
			kind: entry.node.kind,
		};
	},
});

/**
 * Whether a path the caller could not open is locked or missing, so the page can say "You don't have
 * access" or "File not found". Ask it only after a lookup answered `null`.
 */
export const get_path_access_for_membership = query({
	args: { membershipId: v.id("organizations_workspaces_users"), path: v.string() },
	returns: v.union(v.literal("found"), v.literal("locked"), v.literal("missing")),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) throw convex_error({ message: "Unauthenticated" });
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) return "missing";
		const access = await files_db_get_path_access(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			subject: { kind: "user", userId: userAuth.id, plugin: null },
			path: server_path_normalize(args.path),
		});
		return access.status;
	},
});

/**
 * The chat route already proves workspace read access. This lookup checks the node and
 * returns its path in the same user's pending tree.
 */
export const get_path_by_id = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		visibilityUserId: v.id("users"),
		/**
		 * Keep raw IDs so invalid input returns null instead of an argument error.
		 */
		nodeId: v.string(),
	},
	// A node the user cannot open is not missing: it answers locked, with no path.
	returns: v.union(v.string(), v.null(), v.object({ status: v.literal("locked") })),
	handler: async (ctx, args) => {
		if (args.agentSource) {
			const authorized = await ai_chat_workspaces_db_authorize_file_scope(ctx, {
				...args,
				agentSource: args.agentSource,
				userId: args.visibilityUserId,
			});
			if (authorized._nay) return null;
		}
		const nodeId = ctx.db.normalizeId("files_nodes", args.nodeId);
		const privateNodeId = ctx.db.normalizeId("files_pending_nodes", args.nodeId);
		if (!nodeId && !privateNodeId) {
			return null;
		}
		const target = await files_pending_nodes_db_resolve_read_target(ctx, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			target: nodeId ? { kind: "saved", id: nodeId } : { kind: "private", id: privateNodeId! },
		});
		if (!target) return null;

		const reader = await files_visible_db_create_reader(ctx, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			userId: args.visibilityUserId,
			readLimit: 2048,
		});
		const access = await reader.resolveTargetAccess(target);
		if (reader.exhausted) throw convex_error({ message: "File path lookup exceeded its read limit." });
		if (access.status === "locked") return { status: "locked" as const };
		return access.status === "found" ? access.entry.path : null;
	},
});

export const resolve_new_node_path = internalQuery({
	args: {
		organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
		workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
		path: v.string(),
		normalizedPath: v.string(),
		overlayUserId: v.optional(v.id("users")),
	},
	returns: v.string(),
	handler: async (ctx, args) => {
		if (args.path === args.normalizedPath) return args.path;
		const scope = files_db_resolve_scope(ctx, args.workspaceId);
		// Locked targets still occupy their names. Write doors check access after choosing the path.
		if (
			args.overlayUserId &&
			!organizations_is_global_organization_id(args.organizationId) &&
			scope.kind === "workspace"
		) {
			const reader = await files_visible_db_create_reader(ctx, {
				organizationId: args.organizationId,
				workspaceId: scope.workspaceId,
				userId: args.overlayUserId,
				readLimit: 2048,
			});
			const entry = await reader.findPath(args.path);
			if (reader.exhausted) throw convex_error({ message: "File path lookup exceeded its read limit." });
			return entry ? args.path : args.normalizedPath;
		}
		return (await files_db_get_visible_node_by_path(ctx, args)) ? args.path : args.normalizedPath;
	},
});

// #region write-policy

/**
 * Actions check the current actor's ACL and policy before writing external objects.
 */
export const get_user_file_write_access = internalQuery({
	args: {
		organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
		workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
		userId: v.id("users"),
		nodeId: v.union(v.id("files_nodes"), v.literal(files_ROOT_ID)),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const node = args.nodeId === files_ROOT_ID ? null : await ctx.db.get("files_nodes", args.nodeId);
		if (
			(args.nodeId !== files_ROOT_ID && !node) ||
			(node && (node.organizationId !== args.organizationId || node.workspaceId !== args.workspaceId))
		) {
			return Result({ _nay: { message: "Not found" } });
		}

		const writeContext: files_nodes_WriteContext = {
			subject: { kind: "user", userId: args.userId, plugin: null },
			actorUserId: args.userId,
			resourceScope: { kind: "workspace" },
			force: false,
		};
		if (!(await db_has_write_context_permission(ctx, { ...args, node, writeContext, permission: "content.write" }))) {
			return Result({ _nay: { message: "Permission denied" } });
		}

		return node
			? await files_nodes_db_require_user_writable(ctx, { node, userId: args.userId })
			: Result({ _yay: null });
	},
});

export type files_nodes_get_user_file_write_access_Result =
	typeof get_user_file_write_access extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

export async function files_nodes_db_set_read_only(
	ctx: MutationCtx,
	args: { node: Doc<"files_nodes">; writeContext: files_nodes_WriteContext; readOnly: boolean },
) {
	const allowed = await files_nodes_db_require_read_only_management(ctx, {
		organizationId: args.node.organizationId,
		workspaceId: args.node.workspaceId,
		writeContext: args.writeContext,
		target: { kind: "node", node: args.node },
	});
	if (allowed._nay) return allowed;
	if (args.readOnly === args.node.readOnly) return Result({ _yay: null });

	// Security changes must survive a Move's older placement snapshot.
	if (
		args.node.moveCohortId ||
		(await files_move_reservations_db_find_blocker(ctx.db, { source: { kind: "saved", id: args.node._id } }))
	)
		files_move_reservations_db_enter_security(ctx, { nodeId: args.node._id });
	await ctx.db.patch("files_nodes", args.node._id, {
		readOnly: args.readOnly,
		readOnlyDecisionId: args.readOnly ? crypto.randomUUID() : null,
	});
	await files_media_validation_db_advance_version(ctx, args.node);
	return Result({ _yay: null });
}

export async function files_nodes_db_get_read_only_state(
	ctx: QueryCtx | MutationCtx,
	args: { node: Doc<"files_nodes">; writeContext: files_nodes_WriteContext },
) {
	const allowed = await files_nodes_db_require_read_only_management(ctx, {
		organizationId: args.node.organizationId,
		workspaceId: args.node.workspaceId,
		writeContext: args.writeContext,
		target: { kind: "node", node: args.node },
	});
	return { nodeId: args.node._id, readOnly: args.node.readOnly, canEdit: !allowed._nay };
}

export const files_nodes_read_only_state_validator = v.object({
	nodeId: v.id("files_nodes"),
	readOnly: v.boolean(),
	canEdit: v.boolean(),
});

export const read_only_get = query({
	args: { membershipId: v.id("organizations_workspaces_users"), nodeId: v.id("files_nodes") },
	returns: v.union(v.null(), files_nodes_read_only_state_validator),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) throw convex_error({ message: "Unauthenticated" });
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) return null;
		const authorized = await access_control_db_authorize_node(ctx, {
			userAuth,
			membership,
			nodeId: args.nodeId,
			permission: "content.read",
		});
		if (authorized._nay) return null;
		return await files_nodes_db_get_read_only_state(ctx, {
			node: authorized._yay.fileNode,
			writeContext: files_nodes_user_write_context(userAuth.id),
		});
	},
});

export const read_only_set = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		nodeId: v.id("files_nodes"),
		readOnly: v.boolean(),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) return Result({ _nay: { message: "Unauthenticated" } });
		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: userAuth.id });
		if (rateLimit) return Result({ _nay: { message: rateLimit.message } });
		const authorized = await files_nodes_db_authorize_read_only_management(ctx, {
			userAuth,
			membershipId: args.membershipId,
			nodeId: args.nodeId,
		});
		if (authorized._nay) return authorized;
		return await files_nodes_db_set_read_only(ctx, {
			node: authorized._yay.node,
			writeContext: files_nodes_user_write_context(userAuth.id),
			readOnly: args.readOnly,
		});
	},
});

// #endregion write-policy

/**
 * Check the third permission leg of a move: leaving a restricted folder.
 *
 * A move already asks two questions. May the caller write this node, and may they write where it
 * lands. There is a third. When a node sits inside a restricted folder and lands somewhere that
 * folder does not cover, everybody who can read the destination can now read the file, its history
 * and its comments. That is a change to who can see it, so it needs the permission that owns
 * sharing. `content.write` means "change what is inside", never "change who can see it".
 *
 * Moving a folder does this to every file under it in one action, so the cost of getting it wrong
 * is a whole subtree, not one file. "They could copy the text out anyway" is a different thing:
 * copying gives one person a copy, this hands everyone the real file.
 *
 * A folder that is the restricted scope itself carries that scope wherever it goes, so it changes
 * nobody's access and is not asked about.
 *
 * Restore asks it as the job's write context: the person, or the service account of the API key.
 */
export async function authorize_leaving_restricted_scope(
	ctx: MutationCtx,
	args: {
		membership: Doc<"organizations_workspaces_users">;
		writeContext: files_nodes_WriteContext;
		fileNode: Doc<"files_nodes">;
		destParentId: Doc<"files_nodes">["parentId"];
	},
) {
	if (!args.fileNode.restrictedScopeNodeId || args.fileNode.restrictedScopeNodeId === args.fileNode._id) {
		return Result({ _yay: null });
	}

	const destScopeNodeId = await files_nodes_db_resolve_parent_restricted_scope(ctx, {
		parentId: args.destParentId,
	});
	if (destScopeNodeId === args.fileNode.restrictedScopeNodeId) {
		return Result({ _yay: null });
	}

	const authorized = await db_has_write_context_permission(ctx, {
		organizationId: args.membership.organizationId,
		workspaceId: args.membership.workspaceId,
		writeContext: args.writeContext,
		membership: args.membership,
		node: args.fileNode,
		permission: "content.permissions.manage",
	});
	if (!authorized) {
		// Name the level the Share dialog shows, so the message says what to ask a manager for.
		return Result({
			_nay: { name: "nay", message: "You need Can manage on the shared folder to move this out of it." },
		});
	}

	return Result({ _yay: null });
}

export const create_folder_node = mutation({
	args: {
		privateSpace: v.optional(v.boolean()),
		membershipId: v.id("organizations_workspaces_users"),
		parentId: v.union(v.id("files_nodes"), v.literal(files_ROOT_ID)),
		path: v.string(),
	},
	returns: v_result({ _yay: v.object({ nodeId: v.id("files_nodes") }) }),
	handler: async (ctx, args) => {
		const userAuthPromise = server_convex_get_user_fallback_to_anonymous(ctx);
		const membershipPromise = ctx.db.get("organizations_workspaces_users", args.membershipId);

		const userAuth = await userAuthPromise;
		if (!userAuth) {
			await membershipPromise;
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const [rateLimit, membership] = await Promise.all([
			rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: userAuth.id }),
			membershipPromise,
		]);
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message } });
		}

		if (!membership || membership.userId !== userAuth.id || membership.active === false) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		const authorized = await access_control_db_authorize_file_write(ctx, {
			userAuth,
			membership,
			nodeId: args.parentId,
		});
		if (authorized._nay) {
			return authorized;
		}

		if (args.privateSpace && (args.parentId !== files_ROOT_ID || path_extract_segments_from(args.path).length !== 1)) {
			return Result({ _nay: { message: "Create a private space at the top level." } });
		}
		const nodeIdResult = await files_nodes_db_create_node_recursively_at_path(ctx, {
			userId: userAuth.id,
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			parentId: args.parentId,
			path: args.path,
			kind: "folder",
			now: Date.now(),
		});

		if (nodeIdResult._nay) {
			return nodeIdResult;
		}

		const nodeId = nodeIdResult._yay;
		if (args.privateSpace) {
			await ctx.db.patch("files_nodes", nodeId, {
				restrictedScopeNodeId: nodeId,
				isRestrictedScopeRoot: true,
				parentScopeNodeId: null,
			});
			await files_updated_by_db_sync_node(ctx, { nodeId });
			const lifetime = await organizations_membership_lifetimes_db_ensure(ctx, membership);
			await ctx.db.insert("files_space_members", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				spaceId: nodeId,
				principal: { kind: "user", id: userAuth.id, lifetime },
				level: "manage",
			});
		}
		return Result({ _yay: { nodeId } });
	},
});

/**
 * Create a folder at a trusted absolute path for server-side agent tools.
 *
 * Trust callers to validate and normalize `path` before calling this mutation.
 */
export const create_folder_node_by_path = internalMutation({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		path: v.string(),
	},
	returns: v_result({ _yay: v.object({ nodeId: v.id("files_nodes"), exists: v.boolean() }) }),
	handler: async (ctx, args) => {
		const activeNode = await ctx.db
			.query("files_nodes")
			.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
				q
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId)
					.eq("moveCohortId", undefined)
					.eq("path", args.path)
					.eq("archiveOperationId", null),
			)
			.first();

		// The lookup above is raw, so it also finds a node the caller cannot see. Handing back the id of a
		// restricted folder would be enough: `mkdir` remembers what it gets, so `stat` would then read that
		// folder too. A taken path still says something is there, as every path entrypoint does, but not what.
		if (
			activeNode &&
			!(await access_control_db_can_act_on_file_node(ctx, {
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				subject: { kind: "user", userId: args.userId, plugin: null },
				fileNode: activeNode,
				permission: "content.write",
			}))
		) {
			return Result({ _nay: { message: "Permission denied" } });
		}

		if (activeNode?.kind === "folder") {
			return Result({ _yay: { nodeId: activeNode._id, exists: true } });
		}
		if (activeNode?.kind === "file") {
			return Result({ _nay: { message: "A file already exists at this path." } });
		}

		// Nothing is at this path, so no existing node answered the permission question, and the walk
		// below will not ask one either: it only checks nodes that already exist. The caller is an
		// action, which proves nothing before calling, so the workspace has to answer here, in the
		// transaction that writes. `create_file_node` asks the same question for the same reason, so
		// `mkdir` and `touch` refuse the same people.
		const membership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_active_user_organization_workspace", (q) =>
				q
					.eq("active", true)
					.eq("userId", args.userId)
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId),
			)
			.first();
		if (!membership) {
			return Result({ _nay: { message: "Permission denied" } });
		}

		const authorized = await access_control_db_authorize_file_write(ctx, {
			userAuth: { id: args.userId },
			membership,
			nodeId: files_ROOT_ID,
		});
		if (authorized._nay) {
			return Result({ _nay: { message: "Permission denied" } });
		}

		const nodeId = await files_nodes_db_create_node_recursively_at_path(ctx, {
			userId: args.userId,
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			parentId: files_ROOT_ID,
			path: args.path,
			kind: "folder",
			now: Date.now(),
		});

		if (nodeId._nay) {
			return nodeId;
		}

		return Result({ _yay: { nodeId: nodeId._yay, exists: false } });
	},
});

export type files_nodes_create_folder_node_by_path_Result =
	typeof create_folder_node_by_path extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * Check a private create before allocating content. Commit repeats this same plan because
 * access, quotas, and occupied names can change while the action prepares the content.
 */
export async function files_nodes_db_plan_private_node_by_path(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		userId: Id<"users">;
		path: string;
		kind: "file" | "folder";
		uniqueName?: boolean;
	},
) {
	if (
		args.path.length > 1024 ||
		!args.path.startsWith("/") ||
		/[\\*?\[\]{}]/.test(args.path) ||
		args.path
			.slice(1)
			.split("/")
			.some((segment) => segment === "" || segment === "." || segment === "..")
	)
		return Result({ _nay: { message: "Invalid file path" } });
	const normalized = files_get_normalized_node_path_segments({
		kind: args.kind,
		nameOrPath: args.path,
		fileNamePolicy: "keep_extension",
	});
	if (
		!normalized ||
		"validationMessage" in normalized ||
		`/${normalized.normalizedPathSegments.join("/")}` !== args.path
	) {
		return Result({ _nay: { message: "Invalid file path" } });
	}
	let segments = normalized.normalizedPathSegments;

	const membership = await ctx.db
		.query("organizations_workspaces_users")
		.withIndex("by_active_user_organization_workspace", (q) =>
			q
				.eq("active", true)
				.eq("userId", args.userId)
				.eq("organizationId", args.organizationId)
				.eq("workspaceId", args.workspaceId),
		)
		.first();
	if (!membership) return Result({ _nay: { message: "Permission denied" } });

	const reader = await files_visible_db_create_reader(ctx, { ...args, readLimit: 4096 });
	let path = args.path;
	if (args.uniqueName) {
		const dot = path.lastIndexOf(".");
		const extensionStart = dot > path.lastIndexOf("/") + 1 ? dot : path.length;
		let available = false;
		for (let suffix = 0; suffix < 100; suffix++) {
			const candidate =
				suffix === 0 ? path : `${path.slice(0, extensionStart)}-${suffix + 1}${path.slice(extensionStart)}`;
			// A pending move or delete can hide a saved occupant from the owner's view.
			const saved = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", candidate)
						.eq("archiveOperationId", null),
				)
				.first();
			if (!saved && !(await reader.findPath(candidate))) {
				path = candidate;
				available = true;
				break;
			}
		}
		if (!available || reader.exhausted) return Result({ _nay: { message: "No free filename was found" } });
		segments = path.slice(1).split("/");
	}

	let parent: Doc<"files_pending_nodes">["parent"] = { kind: "root" };
	let savedParent: Doc<"files_nodes"> | null = null;
	let privateDepth = 0;
	let missingFrom = 0;

	// Find existing parents so creation can reuse them and add only the missing path.
	for (; missingFrom < segments.length; missingFrom++) {
		const entry = (await reader.findPath(`/${segments.slice(0, missingFrom + 1).join("/")}`))?.entry;
		if (reader.exhausted) return Result({ _nay: { message: "Create path lookup exceeded its read limit." } });
		if (!entry) break;

		if (entry.kind === "private") {
			const ancestry = await files_pending_nodes_db_get_ancestry(ctx, { ...args, privateNodeId: entry.node._id });
			if (ancestry._nay) return ancestry;
			savedParent = ancestry._yay.savedParent;
			privateDepth = ancestry._yay.ancestors.length + 1;
		} else {
			savedParent = entry.node;
			privateDepth = 0;
		}

		const readable = await access_control_db_authorize_membership(ctx, {
			userAuth: { id: args.userId },
			membership,
			fileNode: savedParent ?? undefined,
			permission: "content.read",
		});
		if (readable._nay) return Result({ _nay: { message: "Permission denied" } });

		if (missingFrom === segments.length - 1) {
			if (entry.node.kind !== args.kind)
				return Result({ _nay: { message: "A different entry already exists at this path" } });
			return Result({
				_yay: {
					kind: "existing" as const,
					target:
						entry.kind === "saved"
							? { kind: "saved" as const, id: entry.node._id }
							: { kind: "private" as const, id: entry.node._id },
					created: false,
					pendingUpdateId: entry.pendingUpdate?._id ?? null,
					operationBatchId: null,
				},
			});
		}

		if (entry.node.kind !== "folder") return Result({ _nay: { message: "Not a directory" } });
		if (entry.kind === "private" && entry.pendingUpdate.createIntent?.kind !== "folder") {
			return Result({ _nay: { name: "preparing", message: "This draft folder is still preparing" } });
		}
		parent = entry.kind === "saved" ? { kind: "saved", id: entry.node._id } : { kind: "private", id: entry.node._id };
	}

	const writable = await access_control_db_authorize_file_write(ctx, {
		userAuth: { id: args.userId },
		membership,
		nodeId: savedParent?._id ?? files_ROOT_ID,
	});
	if (writable._nay) return writable;
	if (savedParent) {
		const policy = await files_nodes_db_require_user_writable(ctx, { node: savedParent, userId: args.userId });
		if (policy._nay) return policy;
	}

	const tooLong = files_check_name_and_path_length({ names: segments.slice(missingFrom) });
	if (tooLong._nay) return tooLong;
	const busy = await files_move_reservations_db_check(ctx.db, {
		parent,
		...(parent.kind !== "private"
			? {
					slot: {
						organizationId: args.organizationId,
						workspaceId: args.workspaceId,
						parentId: parent.kind === "root" ? files_ROOT_ID : parent.id,
						name: segments[missingFrom]!,
					},
				}
			: {}),
	});
	if (busy._nay) return busy;

	const missingCount = segments.length - missingFrom;
	// Bound the ancestor checks and writes of one implicit-parent create.
	if (missingCount > files_NEW_FOLDER_DEPTH_MAX || privateDepth + missingCount > 256) {
		return Result({ _nay: { name: "too_large", message: "Create the parent folders in smaller groups" } });
	}

	const now = Date.now();
	const quotaId = await quotas_db_ensure(ctx, { ...args, quotaName: "files_private_nodes", now });
	const quota = await ctx.db.get("quotas", quotaId);
	if (!quota) throw should_never_happen("Missing private node quota", { quotaId });
	if (quota.usedCount + missingCount > quota.maxCount) {
		return Result({ _nay: { name: "storage_full", message: quotas.files_private_nodes.disabledReason } });
	}
	return Result({ _yay: { kind: "create" as const, path, segments, missingFrom, parent, now } });
}

/**
 * Create only the missing path. Text stays Preparing until its initial batch commits.
 * Stored content attaches in the caller's transaction after its upload completes.
 */
export async function files_nodes_db_create_private_node_by_path(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		userId: Id<"users">;
		path: string;
		kind: "file" | "folder";
		threadId?: Id<"ai_chat_threads">;
		agentSource?: Infer<typeof ai_chat_workspaces_source_validator>;
		content?:
			| { kind: "stored"; assetId: Id<"files_r2_assets">; size: number; contentType: string }
			| { kind: "text"; contentType: string; textKind: files_YjsRootKind };
	},
) {
	if (args.agentSource) {
		const allowed = await ai_chat_workspaces_db_authorize_file_scope(ctx, { ...args, agentSource: args.agentSource });
		if (allowed._nay) return allowed;
	}
	const planned = await files_nodes_db_plan_private_node_by_path(ctx, {
		...args,
		uniqueName: args.content !== undefined,
	});
	if (planned._nay) return planned;
	if (planned._yay.kind === "existing") {
		const { kind: _kind, ...existing } = planned._yay;
		return Result({ _yay: { ...existing, createdNodeIds: [] as Id<"files_pending_nodes">[], path: args.path } });
	}
	const { path, segments, missingFrom, now } = planned._yay;
	let parent = planned._yay.parent;
	const createdNodeIds: Id<"files_pending_nodes">[] = [];

	for (let index = missingFrom; index < segments.length; index++) {
		const kind = index === segments.length - 1 ? args.kind : "folder";
		const created = await files_pending_nodes_db_create(ctx, { ...args, parent, name: segments[index]!, kind });
		if (created._nay) throw should_never_happen("Private path changed after preflight", { path: args.path });
		const { privateNodeId, pendingUpdateId } = created._yay;
		createdNodeIds.push(privateNodeId);
		const shape =
			args.content?.kind === "text"
				? { contentType: args.content.contentType, rootKind: args.content.textKind }
				: files_default_text_shape_for_name(segments[index]!);

		await files_db_patch_pending_update({
			ctx,
			pendingUpdateId,
			value: {
				createIntent:
					kind === "folder"
						? { kind: "folder" }
						: args.content?.kind === "stored"
							? args.content
							: {
									kind: "text",
									contentType: shape.contentType,
									textKind: shape.rootKind,
									collaborationEnabled: true,
								},
				// Uploaded bytes already know their size. A text create keeps size 0 until its first batch.
				...(kind === "file" && args.content?.kind === "stored" ? { size: args.content.size } : {}),
			},
		});
		parent = { kind: "private", id: privateNodeId };

		if (index === segments.length - 1) {
			// Text still needs its first edit batch. Stored bytes are already complete at creation.
			const operationBatchId =
				kind === "file" && args.content?.kind !== "stored"
					? await ctx.db.insert("files_pending_update_operation_batches", {
							organizationId: args.organizationId,
							workspaceId: args.workspaceId,
							userId: args.userId,
							target: { kind: "private", id: privateNodeId },
							expectedPendingUpdateId: pendingUpdateId,
							expectedRevision: 1,
							expectedPrivateVersion: { creationGeneration: 1, structuralRevision: 1 },
							expectedPendingContentVersion: null,
							initialCreation: true,
							...(args.agentSource ? { agentSource: args.agentSource } : {}),
							expiresAt: now + 30 * 60 * 1000,
							updatedAt: now,
							lastActivityAt: now,
						})
					: null;
			return Result({
				_yay: {
					target: { kind: "private" as const, id: privateNodeId },
					created: true,
					pendingUpdateId,
					operationBatchId,
					createdNodeIds,
					path,
				},
			});
		}
	}

	throw should_never_happen("Private create has no path segments", { path: args.path });
}

export const create_private_node_by_path = internalMutation({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		path: v.string(),
		kind: v.union(v.literal("file"), v.literal("folder")),
		threadId: v.optional(v.id("ai_chat_threads")),
		agentSource: v.optional(ai_chat_workspaces_source_validator),
	},
	returns: v_result({
		_yay: v.object({
			target: files_pending_target_validator,
			created: v.boolean(),
			pendingUpdateId: v.union(v.id("files_pending_updates"), v.null()),
			operationBatchId: v.union(v.id("files_pending_update_operation_batches"), v.null()),
		}),
	}),
	handler: async (ctx, args) => {
		const result = await files_nodes_db_create_private_node_by_path(ctx, args);
		if (result._nay) return result;
		const { createdNodeIds: _createdNodeIds, path: _path, ...created } = result._yay;
		return Result({ _yay: created });
	},
});

export type files_nodes_create_private_node_by_path_Result =
	typeof create_private_node_by_path extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * Delete one bounded batch of a subtree: range-scan `files_nodes` by `treePath` over
 * `[prefix, path_tree_prefix_upper_bound(prefix))` and, for each node, delete its committed chunks, `file_stats`,
 * metadata docs, and R2 asset (object + doc, gated on `r2Key`) BEFORE the node doc itself, so a
 * crash never orphans children. Asset and node deletion are one budget unit pair so a node never
 * commits with a missing asset reference. Callers drive this to `done: true` by calling repeatedly.
 *
 * This deletes no public links. Every caller deletes a global or plugin-volume tree, and those files
 * can never get a link. Add link cleanup before a workspace caller uses this.
 */
export async function files_nodes_db_delete_subtree_batch(
	ctx: MutationCtx,
	args: {
		organizationId: Doc<"files_nodes">["organizationId"];
		workspaceId: Doc<"files_nodes">["workspaceId"];
		/** `files_nodes.treePath` prefix of the subtree, including the trailing slash (e.g. `/<root>/`). */
		treePathPrefix: string;
		batchSize: number;
	},
) {
	const draftOrg = ctx.db.normalizeId("organizations", args.organizationId);
	const draftWorkspace = ctx.db.normalizeId("organizations_workspaces", args.workspaceId);
	const lower = args.treePathPrefix;
	const upper = path_tree_prefix_upper_bound(lower);

	let deletedCount = 0;
	while (deletedCount < args.batchSize) {
		const node = await ctx.db
			.query("files_nodes")
			.withIndex("by_organization_workspace_treePath", (q) =>
				q
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId)
					.eq("moveCohortId", undefined)
					.gte("treePath", lower)
					.lt("treePath", upper),
			)
			.order("desc")
			.first();
		if (!node) {
			break;
		}

		const remainingPlainTextChunks = args.batchSize - deletedCount;
		let plainTextChunks: Doc<"files_plain_text_chunks" | "files_pending_plain_text_chunks">[] = await ctx.db
			.query("files_plain_text_chunks")
			.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
				q
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", node._id),
			)
			.take(remainingPlainTextChunks);
		if (plainTextChunks.length === 0 && draftOrg && draftWorkspace) {
			plainTextChunks = await ctx.db
				.query("files_pending_plain_text_chunks")
				.withIndex("by_organization_workspace_target_chunkIndex", (q) =>
					q
						.eq("organizationId", draftOrg)
						.eq("workspaceId", draftWorkspace)
						.eq("target.kind", "saved")
						.eq("target.id", node._id),
				)
				.take(remainingPlainTextChunks);
		}
		for (const chunk of plainTextChunks) {
			await ctx.db.delete(
				chunk.sourceKind === "pending" ? "files_pending_plain_text_chunks" : "files_plain_text_chunks",
				chunk._id,
			);
			deletedCount++;
		}
		if (plainTextChunks.length > 0) {
			continue;
		}

		const remainingTextChunks = Math.max(1, Math.floor((args.batchSize - deletedCount) / 2));
		let textChunks = await ctx.db
			.query("files_text_chunks")
			.withIndex("by_organization_workspace_fileNode_chunkIndex", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("fileNodeId", node._id),
			)
			.take(remainingTextChunks);
		if (textChunks.length === 0) {
			textChunks = await ctx.db
				.query("files_text_chunks")
				.withIndex("by_organization_workspace_target_chunkIndex", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("target.kind", "saved")
						.eq("target.id", node._id),
				)
				.take(remainingTextChunks);
		}
		for (const chunk of textChunks) {
			if (deletedCount + 2 > args.batchSize) return { done: false, deletedCount };
			await ctx.db.delete("files_text_chunks", chunk._id);
			deletedCount += 2;
		}
		if (textChunks.length > 0) {
			continue;
		}

		const remainingFileStats = args.batchSize - deletedCount;
		const fileStats = await ctx.db
			.query("file_stats")
			.withIndex("by_organization_workspace_fileNode", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("fileNodeId", node._id),
			)
			.take(remainingFileStats);
		for (const stats of fileStats) {
			await ctx.db.delete("file_stats", stats._id);
			deletedCount++;
		}
		if (fileStats.length > 0) {
			continue;
		}

		const remainingMetadataDocs = args.batchSize - deletedCount;
		let metadataDocs: Doc<"files_metadata_docs" | "files_pending_metadata_docs">[] = await ctx.db
			.query("files_metadata_docs")
			.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
				q
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", node._id),
			)
			.take(remainingMetadataDocs);
		if (metadataDocs.length === 0 && draftOrg && draftWorkspace) {
			metadataDocs = await ctx.db
				.query("files_pending_metadata_docs")
				.withIndex("by_organization_workspace_target_fieldPath", (q) =>
					q
						.eq("organizationId", draftOrg)
						.eq("workspaceId", draftWorkspace)
						.eq("target.kind", "saved")
						.eq("target.id", node._id),
				)
				.take(remainingMetadataDocs);
		}
		for (const metadataDoc of metadataDocs) {
			await ctx.db.delete(
				metadataDoc.sourceKind === "pending" ? "files_pending_metadata_docs" : "files_metadata_docs",
				metadataDoc._id,
			);
			deletedCount++;
		}
		if (metadataDocs.length > 0) {
			continue;
		}

		if (node.assetId) {
			const asset = await ctx.db.get("files_r2_assets", node.assetId);
			if (asset) {
				if (deletedCount + 2 > args.batchSize) {
					break;
				}
				if (asset.r2Key) {
					await r2.deleteObject(ctx, asset.r2Key);
				}
				await ctx.db.delete("files_r2_assets", asset._id);
				await ctx.db.delete("files_nodes", node._id);
				deletedCount += 2;
				continue;
			}
		}

		if (deletedCount >= args.batchSize) {
			break;
		}
		await ctx.db.delete("files_nodes", node._id);
		deletedCount++;
	}

	const remaining = await ctx.db
		.query("files_nodes")
		.withIndex("by_organization_workspace_treePath", (q) =>
			q
				.eq("organizationId", args.organizationId)
				.eq("workspaceId", args.workspaceId)
				.eq("moveCohortId", undefined)
				.gte("treePath", lower)
				.lt("treePath", upper),
		)
		.first();

	return { done: remaining === null, deletedCount };
}

/**
 * Transfer the late-PUT deadline before node or tenant deletion removes this asset.
 * The caller owns deleting the node's snapshots and the asset doc.
 */
export async function files_nodes_db_handoff_yjs_cleanup_task(ctx: MutationCtx, task: Doc<"files_yjs_cleanup_tasks">) {
	const asset = await ctx.db.get("files_r2_assets", task.supersededYjsAssetId);
	if (asset) {
		await r2_enqueue_object_deletion_job(ctx, {
			organizationId: task.organizationId,
			workspaceId: task.workspaceId,
			r2Key:
				asset.r2Key ??
				r2_create_asset_key({
					organizationId: task.organizationId,
					workspaceId: task.workspaceId,
					assetId: asset._id,
				}),
			reason: "untracked_asset_event",
			putMayArriveUntil: task.putMayArriveUntil ?? undefined,
		});
	}

	await ctx.db.delete("files_yjs_cleanup_tasks", task._id);
}

/**
 * Remove a failed file creation and its linked content, proposals, and assets.
 *
 * Delete permanently has its own batched list of the same docs, in `files_purge_db.ts`. When a node
 * gets a new kind of doc, add it to both.
 */
export async function files_nodes_db_hard_delete_node(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		nodeId: Id<"files_nodes">;
	},
) {
	const node = await ctx.db.get("files_nodes", args.nodeId);
	if (!node || node.organizationId !== args.organizationId || node.workspaceId !== args.workspaceId) {
		return;
	}
	// Every caller cleans up an upload that never completed, and all of them pass a file node.
	if (node.kind !== "file") {
		const errorMessage = "files_nodes_db_hard_delete_node only supports file nodes";
		const errorData = { nodeId: args.nodeId, kind: node.kind };
		console.error(errorMessage, errorData);
		throw should_never_happen(errorMessage, errorData);
	}

	await files_share_links_db_delete_for_node(ctx, args);
	await files_updated_by_db_delete_for_node(ctx, { nodeId: node._id });

	const [
		plainTextChunks,
		textChunks,
		fileStats,
		metadataDocs,
		yjsSnapshots,
		yjsUpdates,
		yjsLastSequences,
		materializationJobs,
		snapshots,
		pendingUpdates,
		lastSequenceSavedDocs,
		shareGrants,
		yjsCleanupTasks,
	] = await Promise.all([
		Promise.all([
			ctx.db
				.query("files_plain_text_chunks")
				.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", node._id),
				)
				.collect(),
			ctx.db
				.query("files_pending_plain_text_chunks")
				.withIndex("by_organization_workspace_target_chunkIndex", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("target.kind", "saved")
						.eq("target.id", node._id),
				)
				.collect(),
		]).then((families) => families.flat()),
		Promise.all([
			ctx.db
				.query("files_text_chunks")
				.withIndex("by_organization_workspace_fileNode_chunkIndex", (q) =>
					q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("fileNodeId", node._id),
				)
				.collect(),
			ctx.db
				.query("files_text_chunks")
				.withIndex("by_organization_workspace_target_chunkIndex", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("target.kind", "saved")
						.eq("target.id", node._id),
				)
				.collect(),
		]).then((families) => families.flat()),
		ctx.db
			.query("file_stats")
			.withIndex("by_organization_workspace_fileNode", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("fileNodeId", node._id),
			)
			.collect(),
		Promise.all([
			ctx.db
				.query("files_metadata_docs")
				.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", node._id),
				)
				.collect(),
			ctx.db
				.query("files_pending_metadata_docs")
				.withIndex("by_organization_workspace_target_fieldPath", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("target.kind", "saved")
						.eq("target.id", node._id),
				)
				.collect(),
		]).then((families) => families.flat()),
		ctx.db
			.query("files_yjs_snapshots")
			.withIndex("by_organization_workspace_fileNode_sequence", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("fileNodeId", node._id),
			)
			.collect(),
		ctx.db
			.query("files_yjs_updates")
			.withIndex("by_organization_workspace_fileNode_sequence", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("fileNodeId", node._id),
			)
			.collect(),
		ctx.db
			.query("files_yjs_docs_last_sequences")
			.withIndex("by_organization_workspace_fileNode", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("fileNodeId", node._id),
			)
			.collect(),
		ctx.db
			.query("files_content_materialization_jobs")
			.withIndex("by_organization_workspace_fileNode", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("fileNodeId", node._id),
			)
			.collect(),
		ctx.db
			.query("files_snapshots")
			.withIndex("by_organization_workspace_fileNode_archivedAt", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("fileNodeId", node._id),
			)
			.collect(),
		ctx.db
			.query("files_pending_updates")
			.withIndex("by_target", (q) => q.eq("target.kind", "saved").eq("target.id", node._id))
			.collect(),
		ctx.db
			.query("files_pending_updates_last_sequence_saved")
			.withIndex("by_organization_workspace_fileNode_user", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("fileNodeId", node._id),
			)
			.collect(),
		// A file with added people owns share grants. Deleting the file without
		// them would leave rows nothing can ever reach or remove.
		ctx.db
			.query("access_control_permission_grants")
			.withIndex("by_organization_workspace_resource_user_permission", (q) =>
				q
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId)
					.eq("resourceKind", "file")
					.eq("resourceId", String(node._id)),
			)
			.collect(),
		ctx.db
			.query("files_yjs_cleanup_tasks")
			.withIndex("by_organization_workspace_fileNode_historyPending", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId).eq("fileNodeId", node._id),
			)
			.collect(),
	]);

	// node.assetId points at the newest version snapshot for editable files, so the same asset id
	// can appear again in `snapshots`; dedupe before deleting.
	const assetIds = new Set<Id<"files_r2_assets">>();
	if (node.assetId) {
		assetIds.add(node.assetId);
	}
	for (const yjsSnapshot of yjsSnapshots) {
		assetIds.add(yjsSnapshot.assetId);
	}
	for (const snapshot of snapshots) {
		assetIds.add(snapshot.assetId);
	}
	// Transfer the late-PUT deadline before deleting the retired snapshot asset.
	for (const task of yjsCleanupTasks) {
		assetIds.add(task.supersededYjsAssetId);
		await files_nodes_db_handoff_yjs_cleanup_task(ctx, task);
	}
	// A proposed copy has its own write deadline and storage hold.
	for (const pendingUpdate of pendingUpdates) {
		if (pendingUpdate.pendingReplacement) {
			await files_pending_update_db_release_replacement_asset(ctx, {
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				assetId: pendingUpdate.pendingReplacement.assetId,
			});
		}
	}

	// Delete only proposal-owned states. Batch expiry, transfer and retirement cleanup
	// need their state IDs to release the storage holds after deleting the last page.
	await Promise.all(
		pendingUpdates.map((pendingUpdate) =>
			files_db_delete_pending_update_yjs_states(ctx, { pendingUpdateId: pendingUpdate._id }),
		),
	);

	await Promise.all([
		...plainTextChunks.map((chunk) =>
			ctx.db.delete(
				chunk.sourceKind === "pending" ? "files_pending_plain_text_chunks" : "files_plain_text_chunks",
				chunk._id,
			),
		),
		...textChunks.map((chunk) => ctx.db.delete("files_text_chunks", chunk._id)),
		...fileStats.map((stats) => ctx.db.delete("file_stats", stats._id)),
		...metadataDocs.map((metadataDoc) =>
			ctx.db.delete(
				metadataDoc.sourceKind === "pending" ? "files_pending_metadata_docs" : "files_metadata_docs",
				metadataDoc._id,
			),
		),
		...yjsSnapshots.map((yjsSnapshot) => ctx.db.delete("files_yjs_snapshots", yjsSnapshot._id)),
		...yjsUpdates.map((yjsUpdate) => ctx.db.delete("files_yjs_updates", yjsUpdate._id)),
		...yjsLastSequences.map((lastSequence) => ctx.db.delete("files_yjs_docs_last_sequences", lastSequence._id)),
		...materializationJobs.map((job) => ctx.db.delete("files_content_materialization_jobs", job._id)),
		...snapshots.map((snapshot) => ctx.db.delete("files_snapshots", snapshot._id)),
		...pendingUpdates.map((pendingUpdate) =>
			files_db_delete_pending_update({ ctx, pendingUpdateId: pendingUpdate._id }),
		),
		...lastSequenceSavedDocs.map((doc) => ctx.db.delete("files_pending_updates_last_sequence_saved", doc._id)),
		...shareGrants.map((grant) => ctx.db.delete("access_control_permission_grants", grant._id)),
	]);

	for (const assetId of assetIds) {
		const asset = await ctx.db.get("files_r2_assets", assetId);
		if (!asset) {
			continue;
		}
		// Keep cleanup retryable after the asset doc is gone. Upload callers already own their guards.
		await r2_enqueue_object_deletion_job(ctx, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			r2Key:
				asset.r2Key ??
				r2_create_asset_key({
					organizationId: args.organizationId,
					workspaceId: args.workspaceId,
					assetId: asset._id,
				}),
			reason: "untracked_asset_event",
			mode: "ensure",
		});
		await ctx.db.delete("files_r2_assets", asset._id);
	}

	await ctx.db.delete("files_nodes", node._id);
}

/**
 * A signed upload URL works for 15 minutes.
 * Store its end time so cleanup knows when the URL can no longer write the temporary R2 file.
 */
export const files_UPLOAD_URL_TTL_MS = 15 * 60 * 1000;

export const create_upload_node = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		parentId: v.union(v.id("files_nodes"), v.literal(files_ROOT_ID)),
		filename: v.string(),
		contentType: v.optional(v.string()),
		size: v.number(),
		/**
		 * What to do when the target path is taken. Defaults to "replace", which archives the
		 * file that holds the path. "fail" leaves it alone and answers
		 * `files_UPLOAD_PATH_TAKEN_MESSAGE`, for callers that pick their own name and can try
		 * the next one, like the rich text editor uploading a pasted image.
		 */
		onConflict: v.optional(v.union(v.literal("replace"), v.literal("fail"))),
		/**
		 * The document this upload goes into, like a pasted image. When that document has a public
		 * link, a new image or video is public at once, so the link page shows it.
		 */
		documentNodeId: v.optional(v.id("files_nodes")),
	},
	returns: v_result({
		_yay: v.object({
			assetId: v.id("files_r2_assets"),
			nodeId: v.id("files_nodes"),
			url: v.string(),
			headers: v.record(v.string(), v.string()),
		}),
	}),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message } });
		}

		const authorized = await access_control_db_authorize_file_write(ctx, {
			userAuth,
			membership,
			nodeId: args.parentId,
		});
		if (authorized._nay) {
			return authorized;
		}

		const organization = await ctx.db.get("organizations", membership.organizationId);
		if (!organization) {
			const errorMessage = "membership.organizationId points to a missing organizations doc";
			const errorData = {
				membershipId: membership._id,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
			};
			console.error(errorMessage, errorData);
			throw should_never_happen(errorMessage, errorData);
		}

		const admission = await files_stored_uploads_db_admit(ctx, {
			organization,
			actorUserId: userAuth.id,
			workspaceId: membership.workspaceId,
			declaredBytes: [args.size],
		});
		if (admission._nay) return admission;

		// The stored type decides how the upload is processed and opened, so settle it before any
		// write. The caller's type wins when it is valid. The name is only a hint when no type was
		// sent, and a file with neither is stored bytes. A broken type is refused, not guessed.
		const storedContentType = files_resolve_upload_content_type({
			contentType: args.contentType,
			fileName: path_name_of(args.filename),
		});
		if (storedContentType === null) {
			return Result({ _nay: { message: files_INVALID_CONTENT_TYPE_MESSAGE } });
		}

		let parentPath = "/";
		if (args.parentId !== files_ROOT_ID) {
			const parent = await ctx.db.get("files_nodes", args.parentId);
			if (
				!parent ||
				parent.organizationId !== membership.organizationId ||
				parent.workspaceId !== membership.workspaceId ||
				parent.kind !== "folder" ||
				parent.archiveOperationId !== null
			) {
				return Result({ _nay: { message: "Not found" } });
			}
			// The caller has write permission, but the folder can still be read-only.
			// Check before writing the archive or asset docs.
			const parentWritable = await files_nodes_db_require_user_writable(ctx, { node: parent, userId: userAuth.id });
			if (parentWritable._nay) {
				return parentWritable;
			}
			parentPath = parent.path;
		}

		args = { ...args, filename: files_normalize_special_node_path("file", args.filename) };
		const path = path_join(parentPath, args.filename);
		const existingNode = await ctx.db
			.query("files_nodes")
			.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
				q
					.eq("organizationId", membership.organizationId)
					.eq("workspaceId", membership.workspaceId)
					.eq("moveCohortId", undefined)
					.eq("path", path)
					.eq("archiveOperationId", null),
			)
			.first();
		const now = Date.now();

		// The check at the top of the handler asked about `parentId`. A filename may carry path
		// segments, so between `parentId` and the file there can be folders nobody has asked about, and
		// one of them can be a restricted folder this caller may not write. The create below walks them
		// and does refuse — but by then this mutation has archived the old file and written an asset
		// doc, and a Convex mutation that returns normally commits both. So ask about them here, while
		// nothing has been written yet. Only folders that already exist can carry a restriction, which
		// is the same set the create walk checks.
		const nameSegments = path_extract_segments_from(args.filename);
		let intermediateParentId = args.parentId;
		let existingSegmentCount = 0;
		for (const name of nameSegments.slice(0, -1)) {
			const intermediate = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_parent_name_archiveOperation", (q) =>
					q
						.eq("organizationId", membership.organizationId)
						.eq("workspaceId", membership.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("parentId", intermediateParentId)
						.eq("name", name)
						.eq("archiveOperationId", null),
				)
				.first();
			if (!intermediate) {
				break;
			}

			if (
				!(await access_control_db_can_act_on_file_node(ctx, {
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					subject: { kind: "user", userId: userAuth.id, plugin: null },
					fileNode: intermediate,
					permission: "content.write",
				}))
			) {
				return Result({ _nay: { message: "Permission denied" } });
			}

			// Check every existing folder in the path. Each folder stores its current lock.
			// Do this before writing the archive or asset docs.
			const intermediateWritable = await files_nodes_db_require_user_writable(ctx, {
				node: intermediate,
				userId: userAuth.id,
			});
			if (intermediateWritable._nay) {
				return intermediateWritable;
			}

			// A file cannot hold other files, so this upload can never succeed. The create below says the
			// same thing, in the same words and only to callers who got past the check above, but it says
			// it after the asset doc is written. Answer here, while nothing has been written yet.
			if (intermediate.kind !== "folder") {
				return Result({ _nay: { message: "This folder already exists." } });
			}

			intermediateParentId = intermediate._id;
			existingSegmentCount++;
		}

		// Refuse before the archive and asset writes below. Check only the names this upload adds: an
		// older folder on the way and a replaced file keep their names.
		if (!existingNode) {
			const tooLong = files_check_name_and_path_length({ names: nameSegments.slice(existingSegmentCount), path });
			if (tooLong._nay) return tooLong;
		}

		if (existingNode) {
			// Answer before the permission check below, so a caller that may write the parent
			// folder gets the same reply whether or not it may write the file holding the path.
			// `create_upload_nodes` answers a locked path the same way.
			if (args.onConflict === "fail") {
				return Result({ _nay: { message: files_UPLOAD_PATH_TAKEN_MESSAGE } });
			}

			if (existingNode.kind !== "file") {
				return Result({
					_nay: {
						message: "The path cannot point to a folder",
					},
				});
			}

			// Uploading over a name archives whatever holds it. The check above asked about the folder, so
			// without this an upload could replace a restricted file the caller cannot even open.
			if (
				!(await access_control_db_can_act_on_file_node(ctx, {
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					subject: { kind: "user", userId: userAuth.id, plugin: null },
					fileNode: existingNode,
					permission: "content.write",
				}))
			) {
				return Result({ _nay: { message: "Permission denied" } });
			}

			// Replace archives the current file, so that file must be writable.
			// The caller can use another upload name when it is locked.
			const occupantWritable = await files_nodes_db_require_user_writable(ctx, {
				node: existingNode,
				userId: userAuth.id,
			});
			if (occupantWritable._nay) {
				return occupantWritable;
			}

			await files_nodes_db_archive_nodes({
				ctx,
				nodeIds: [existingNode._id],
				updatedBy: userAuth.id,
				now,
			});
		}

		const assetId = await ctx.db.insert("files_r2_assets", {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			kind: "upload",
			r2Bucket: r2.config.bucket,
			size: args.size,
			createdBy: membership.userId,
			unfinalizedExpiresAt: now + r2_UNFINALIZED_ASSET_TTL_MS,
			updatedAt: now,
		});
		const uploadR2Key = r2_create_asset_key({
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			assetId,
		});

		const nodeIdResult = await files_nodes_db_create_node_recursively_at_path(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			userId: membership.userId,
			parentId: args.parentId,
			path: args.filename,
			kind: "file",
			contentType: storedContentType,
			assetId,
			...(existingNode ? { replacesArchivedFile: true as const } : {}),
			// The size and the media type are not stamped here: both are client-declared at this
			// point. The R2 event publish stamps the real ones.
			metadata: [
				{ key: "source", value: "upload" },
				{ key: "original-name", value: args.filename },
			],
			now,
		});
		if (nodeIdResult._nay) {
			return Result({ _nay: nodeIdResult._nay });
		}

		// The uploader can edit the new file, so they may make it public, like `set_node_public`. Only
		// this upload and turning a link on make images public: a save never does, so it stays fast.
		// The read check on the document keeps a caller from learning that a file they cannot open has
		// a link.
		if (args.documentNodeId && !userAuth.isAnonymous && files_is_inline_media_content_type(storedContentType)) {
			const documentNodeId = args.documentNodeId;
			const link = await ctx.db
				.query("files_share_links")
				.withIndex("by_organization_workspace_node", (q) =>
					q
						.eq("organizationId", membership.organizationId)
						.eq("workspaceId", membership.workspaceId)
						.eq("nodeId", documentNodeId),
				)
				.first();
			const documentNode = link ? await files_saved_placement_db_get_node(ctx.db, documentNodeId) : null;
			if (
				link &&
				documentNode &&
				(await files_share_links_db_is_selected(ctx.db, link)) &&
				(await access_control_db_can_act_on_file_node(ctx, {
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					subject: { kind: "user", userId: userAuth.id, plugin: null },
					fileNode: documentNode,
					permission: "content.read",
				}))
			) {
				await files_nodes_db_set_public(ctx, { nodeId: nodeIdResult._yay, public: true });
			}
		}

		// Keep the URL end time so cleanup can remove a late PUT.
		// An accepted upload always finishes. A later lock stops new writes, not this one.
		await ctx.db.patch("files_r2_assets", assetId, {
			uploadUrlExpiresAt: now + files_UPLOAD_URL_TTL_MS,
		});
		const signedUpload = await r2.generateUploadUrl(uploadR2Key, {
			createOnly: true,
			expiresIn: files_UPLOAD_URL_TTL_MS / 1000,
		});
		const headers: Record<string, string> = { "Content-Type": storedContentType, "If-None-Match": "*" };

		return Result({
			_yay: {
				assetId,
				nodeId: nodeIdResult._yay,
				url: signedUpload.url,
				headers,
			},
		});
	},
});

/**
 * Create upload nodes and presigned R2 PUT urls for a folder import from the browser.
 *
 * The batch contract: after validation, one file's problem never fails the whole call. Every
 * item ends as created or as skipped with a reason. A malformed item (bad path shape, bad
 * name, bad size, duplicate target) still fails the whole call, because the client
 * pre-normalizes and only a buggy or hostile caller sends one. A file over the storage left is
 * skipped as "storage_full", even when no file fits.
 *
 * Unlike `data_import.create_upload_targets`, assets keep `processingWorkId` unset, so the R2
 * event finalizer runs Markdown conversion and plugin dispatch like any single-file upload.
 */
export const create_upload_nodes = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		parentId: v.union(v.id("files_nodes"), v.literal(files_ROOT_ID)),
		/**
		 * What to do when a file already sits on an item's target path. "replace" archives it
		 * like `create_upload_node`; "skip" leaves it and reports the item as skipped. The
		 * client sends "skip" unless the user explicitly confirmed replacing.
		 */
		onConflict: v.union(v.literal("replace"), v.literal("skip")),
		items: v.array(
			v.object({
				relativePath: v.string(),
				contentType: v.optional(v.string()),
				size: v.number(),
			}),
		),
	},
	returns: v_result({
		_yay: v.object({
			created: v.array(
				v.object({
					relativePath: v.string(),
					assetId: v.id("files_r2_assets"),
					nodeId: v.id("files_nodes"),
					url: v.string(),
					headers: v.record(v.string(), v.string()),
				}),
			),
			// "conflict" covers every refusal about the target file itself, including permission
			// refusals, so the payload never says which paths are restricted. "path_blocked" means
			// the path cannot hold a file now: a folder owns it, a file owns an ancestor, or a Move or a
			// running Trash job still holds the path.
			// "storage_full" means the file does not fit the storage left after the earlier files.
			skipped: v.array(
				v.object({
					relativePath: v.string(),
					reason: v.union(v.literal("conflict"), v.literal("path_blocked"), v.literal("storage_full")),
				}),
			),
			// The caller's own free workspace storage after this call's files, so the client can skip
			// later files over it without a call.
			freeBytes: v.number(),
		}),
		_nay: {
			data: v.object({
				retryAfterMs: v.optional(v.number()),
				path: v.optional(v.string()),
			}),
		},
	}),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		if (args.items.length === 0) {
			return Result({ _nay: { message: "No files to import" } });
		}
		if (args.items.length > files_IMPORT_MAX_ITEMS_PER_CALL) {
			return Result({ _nay: { message: "Too many files" } });
		}

		// Two buckets: `files_tree_write` for call parity with the other tree mutations, and the
		// per-item import bucket so one call cannot mint 50 nodes for a single tree-write token.
		// Ask the item bucket first without consuming: a successful charge commits even when the
		// mutation then returns `_nay`, so charging tree-write before knowing the item bucket
		// would pass would burn a token on every refused retry.
		const bulkCheck = await rate_limiter_check_by_key(ctx, {
			name: "files_bulk_import",
			key: userAuth.id,
			count: args.items.length,
		});
		if (bulkCheck) {
			return Result({ _nay: { message: bulkCheck.message, data: { retryAfterMs: bulkCheck.retryAfterMs } } });
		}
		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message, data: { retryAfterMs: rateLimit.retryAfterMs } } });
		}
		const bulkLimit = await rate_limiter_limit_by_key(ctx, {
			name: "files_bulk_import",
			key: userAuth.id,
			count: args.items.length,
		});
		if (bulkLimit) {
			return Result({ _nay: { message: bulkLimit.message, data: { retryAfterMs: bulkLimit.retryAfterMs } } });
		}

		const authorized = await access_control_db_authorize_file_write(ctx, {
			userAuth,
			membership,
			nodeId: args.parentId,
		});
		if (authorized._nay) {
			return authorized;
		}

		const organization = await ctx.db.get("organizations", membership.organizationId);
		if (!organization) {
			const errorMessage = "membership.organizationId points to a missing organizations doc";
			const errorData = {
				membershipId: membership._id,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
			};
			console.error(errorMessage, errorData);
			throw should_never_happen(errorMessage, errorData);
		}

		let parentPath = "/";
		if (args.parentId !== files_ROOT_ID) {
			const parent = await ctx.db.get("files_nodes", args.parentId);
			if (
				!parent ||
				parent.organizationId !== membership.organizationId ||
				parent.workspaceId !== membership.workspaceId ||
				parent.kind !== "folder" ||
				parent.archiveOperationId !== null
			) {
				return Result({ _nay: { message: "Not found" } });
			}
			// A read-only parent folder refuses the whole import before any write.
			// A problem inside one item path skips only that item below.
			const parentWritable = await files_nodes_db_require_user_writable(ctx, { node: parent, userId: userAuth.id });
			if (parentWritable._nay) {
				return parentWritable;
			}
			parentPath = parent.path;
		}

		// Structural validation for the whole batch, before any write. The client pre-normalizes,
		// so a failure here is a caller bug and fails the whole call with the path attached.
		const targetPaths = new Set<string>();
		const validated: Array<{
			relativePath: string;
			segments: string[];
			targetPath: string;
			contentType: string | undefined;
			size: number;
		}> = [];
		for (const rawItem of args.items) {
			const item = { ...rawItem, relativePath: files_normalize_special_node_path("file", rawItem.relativePath) };
			const segments = path_extract_segments_from(item.relativePath);

			// The splitter drops empty segments, so without this reconstruction check `a//b`, a
			// leading `/`, or a trailing `/` would be silently accepted instead of rejected.
			if (segments.length === 0 || segments.join("/") !== item.relativePath) {
				return Result({
					_nay: { message: "Path must be relative and normalized", data: { path: item.relativePath } },
				});
			}

			for (const segment of segments.slice(0, -1)) {
				const normalizedSegment = files_normalize_name("folder", segment);
				if (normalizedSegment._nay || normalizedSegment._yay !== segment) {
					return Result({
						_nay: { message: "Path contains an invalid folder name", data: { path: item.relativePath } },
					});
				}
			}

			// Use the same leaf split as the single-file flow. A `.md` name keeps the Markdown name
			// rule (README casing), every other name keeps its real extension. Both are name rules
			// only: the stored type below never comes from the name when the caller sent one.
			const leafName = segments[segments.length - 1];
			if (leafName.toLowerCase().endsWith(".md")) {
				const normalizedLeaf = files_normalize_markdown_name(leafName);
				if (normalizedLeaf._nay || normalizedLeaf._yay !== leafName) {
					return Result({
						_nay: { message: "Path ends in an invalid file name", data: { path: item.relativePath } },
					});
				}
			} else if (files_normalize_upload_file_name(leafName) !== leafName) {
				return Result({
					_nay: { message: "Path ends in an invalid file name", data: { path: item.relativePath } },
				});
			}
			const contentType = files_resolve_upload_content_type({ contentType: item.contentType, fileName: leafName });
			if (contentType === null) {
				return Result({
					_nay: { message: files_INVALID_CONTENT_TYPE_MESSAGE, data: { path: item.relativePath } },
				});
			}

			if (!Number.isSafeInteger(item.size) || item.size < 0) {
				return Result({ _nay: { message: "Invalid file size", data: { path: item.relativePath } } });
			}
			if (item.size > files_MAX_UPLOADS_BYTES) {
				return Result({ _nay: { message: "File too large", data: { path: item.relativePath } } });
			}

			const targetPath = path_join(parentPath, item.relativePath);
			if (targetPaths.has(targetPath)) {
				return Result({ _nay: { message: "Duplicate path in batch", data: { path: item.relativePath } } });
			}
			targetPaths.add(targetPath);

			validated.push({
				relativePath: item.relativePath,
				segments,
				targetPath,
				contentType,
				size: item.size,
			});
		}
		// Bound the folder lookups of this call before the first one.
		const folderCount = files_check_request_folder_prefixes(validated.map((item) => item.relativePath));
		if (folderCount._nay) {
			return folderCount;
		}

		const now = Date.now();
		const skipped: Array<{ relativePath: string; reason: "conflict" | "path_blocked" | "storage_full" }> = [];
		// Each folder on the way is looked up and checked once per call. Items in one folder share it.
		const walkedFolders = new Map<
			string,
			{ node: Doc<"files_nodes"> | null; skipReason: "conflict" | "path_blocked" | null }
		>();
		const runnable: Array<(typeof validated)[number] & { existingNodeId: Id<"files_nodes"> | null }> = [];
		const folders = new Map<string, Doc<"files_nodes">>();

		// Conflicts with nodes that already exist in the workspace are per-item skips, never call
		// failures. The walk below also asks `content.write` about every folder that already
		// exists on the item's way, before anything is archived: a leaf can be writable while an
		// outer restricted folder is not, and archiving first would keep the archive when the
		// create then refuses (a normal return commits every prior write). The permission refusal
		// reports the same generic "conflict" as a skipped replace, so the response never says
		// which paths are restricted.
		for (const item of validated) {
			let itemSkipReason: "conflict" | "path_blocked" | null = null;
			let walkParentId: Doc<"files_nodes">["parentId"] | null = args.parentId;
			let existingSegmentCount = 0;
			for (const [depth, name] of item.segments.slice(0, -1).entries()) {
				// Another item in this batch wants a file where this item needs a folder.
				const ancestorTargetPath = path_join(parentPath, item.segments.slice(0, depth + 1).join("/"));
				if (targetPaths.has(ancestorTargetPath)) {
					itemSkipReason = "path_blocked";
					break;
				}

				// Once one segment is missing, the deeper ones cannot exist either; only the
				// batch-internal check above still applies below this depth.
				if (walkParentId === null) {
					continue;
				}
				// The annotation breaks a TypeScript inference cycle: the narrowed type of
				// `walkParentId` depends on `intermediate`, whose query depends on this constant.
				const currentWalkParentId: Doc<"files_nodes">["parentId"] = walkParentId;

				let walked = walkedFolders.get(ancestorTargetPath);
				if (!walked) {
					const intermediate = await ctx.db
						.query("files_nodes")
						.withIndex("by_organization_workspace_parent_name_archiveOperation", (q) =>
							q
								.eq("organizationId", membership.organizationId)
								.eq("workspaceId", membership.workspaceId)
								.eq("moveCohortId", undefined)
								.eq("parentId", currentWalkParentId)
								.eq("name", name)
								.eq("archiveOperationId", null),
						)
						.first();
					walked = { node: intermediate, skipReason: null };
					// "path_blocked" says a file sits on this path. Report it only when the caller can
					// read that node. A locked node answers the generic "conflict", and the conflict
					// pre-check (`get_upload_conflicts`) does not list it either.
					if (intermediate && intermediate.kind !== "folder") {
						walked.skipReason = (await access_control_db_can_act_on_file_node(ctx, {
							organizationId: membership.organizationId,
							workspaceId: membership.workspaceId,
							subject: { kind: "user", userId: userAuth.id, plugin: null },
							fileNode: intermediate,
							permission: "content.read",
						}))
							? "path_blocked"
							: "conflict";
					} else if (
						intermediate &&
						(!(await access_control_db_can_act_on_file_node(ctx, {
							organizationId: membership.organizationId,
							workspaceId: membership.workspaceId,
							subject: { kind: "user", userId: userAuth.id, plugin: null },
							fileNode: intermediate,
							permission: "content.write",
						})) ||
							// Report a general conflict. Do not reveal that a locked folder is read-only.
							(await files_nodes_db_require_user_writable(ctx, { node: intermediate, userId: userAuth.id }))._nay)
					) {
						walked.skipReason = "conflict";
					}
					walkedFolders.set(ancestorTargetPath, walked);
				}
				if (!walked.node) {
					walkParentId = null;
					continue;
				}
				if (walked.skipReason) {
					itemSkipReason = walked.skipReason;
					break;
				}
				walkParentId = walked.node._id;
				existingSegmentCount++;
			}
			if (itemSkipReason) {
				skipped.push({ relativePath: item.relativePath, reason: itemSkipReason });
				continue;
			}

			const existingNode = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", membership.organizationId)
						.eq("workspaceId", membership.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", item.targetPath)
						.eq("archiveOperationId", null),
				)
				.first();
			if (existingNode) {
				// Same rule as the walk above: only a readable folder may report "path_blocked",
				// a locked one answers a plain conflict.
				if (existingNode.kind !== "file") {
					const canReadBlockingNode = await access_control_db_can_act_on_file_node(ctx, {
						organizationId: membership.organizationId,
						workspaceId: membership.workspaceId,
						subject: { kind: "user", userId: userAuth.id, plugin: null },
						fileNode: existingNode,
						permission: "content.read",
					});
					skipped.push({
						relativePath: item.relativePath,
						reason: canReadBlockingNode ? "path_blocked" : "conflict",
					});
					continue;
				}
				if (args.onConflict === "skip") {
					skipped.push({ relativePath: item.relativePath, reason: "conflict" });
					continue;
				}
				if (
					!(await access_control_db_can_act_on_file_node(ctx, {
						organizationId: membership.organizationId,
						workspaceId: membership.workspaceId,
						subject: { kind: "user", userId: userAuth.id, plugin: null },
						fileNode: existingNode,
						permission: "content.write",
					}))
				) {
					skipped.push({ relativePath: item.relativePath, reason: "conflict" });
					continue;
				}
				// If the file being replaced is locked, skip only this item.
				// Keep that file active and continue the other imports.
				if ((await files_nodes_db_require_user_writable(ctx, { node: existingNode, userId: userAuth.id }))._nay) {
					skipped.push({ relativePath: item.relativePath, reason: "conflict" });
					continue;
				}
			}

			// Still before any write. Check only the names this item adds: an older folder on the way and a
			// replaced file keep their names.
			if (!existingNode) {
				const tooLong = files_check_name_and_path_length({
					names: item.segments.slice(existingSegmentCount),
					path: item.targetPath,
				});
				if (tooLong._nay) {
					return Result({ _nay: { message: tooLong._nay.message, data: { path: item.relativePath } } });
				}
				const newFolders = files_check_new_folder_count(item.segments.length - 1 - existingSegmentCount);
				if (newFolders._nay) {
					return Result({ _nay: { ...newFolders._nay, data: { path: item.relativePath } } });
				}
			}

			runnable.push({ ...item, existingNodeId: existingNode?._id ?? null });
		}

		// Admit only accepted items, before replacing any existing file. A file that does not fit the
		// storage left is skipped, and a replaced file keeps its old version. Storage never refuses the
		// whole call, so the other skips still reach the client.
		const admission = await files_stored_uploads_db_admit(ctx, {
			organization,
			actorUserId: userAuth.id,
			workspaceId: membership.workspaceId,
			declaredBytes: runnable.map((item) => item.size),
			admitWhatFits: true,
		});
		if (admission._nay) return admission;
		const refusedIndexes = new Set(admission._yay.refusedIndexes);
		// `admitWhatFits` always sets it; the fallback only satisfies the type.
		const freeBytes = admission._yay.freeBytes ?? 0;

		const created: Array<{
			relativePath: string;
			assetId: Id<"files_r2_assets">;
			nodeId: Id<"files_nodes">;
			url: string;
			headers: Record<string, string>;
		}> = [];
		for (const [index, item] of runnable.entries()) {
			if (refusedIndexes.has(index)) {
				skipped.push({ relativePath: item.relativePath, reason: "storage_full" });
				continue;
			}
			if (item.existingNodeId) {
				await files_nodes_db_archive_nodes({
					ctx,
					nodeIds: [item.existingNodeId],
					updatedBy: userAuth.id,
					now,
				});
			}
			const assetId = await ctx.db.insert("files_r2_assets", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				kind: "upload",
				r2Bucket: r2.config.bucket,
				size: item.size,
				createdBy: membership.userId,
				unfinalizedExpiresAt: now + r2_UNFINALIZED_ASSET_TTL_MS,
				updatedAt: now,
			});

			const nodeIdResult = await files_nodes_db_create_node_recursively_at_path(ctx, {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				userId: membership.userId,
				parentId: args.parentId,
				path: item.relativePath,
				kind: "file",
				contentType: item.contentType,
				assetId,
				...(item.existingNodeId ? { replacesArchivedFile: true as const } : {}),
				folders,
				// A folder import also records the path the file had inside the imported folder. Once
				// the import is placed under another parent, the stored path no longer shows it.
				metadata: [
					{ key: "source", value: "upload" },
					{ key: "original-name", value: path_name_of(item.relativePath) },
					{ key: "import-relative-path", value: item.relativePath },
				],
				now,
			});
			// The checks above do not cover a Move that holds the parent or the new name (`move_busy`), or
			// live items of a running Trash or Move job under a new folder's path (`path_busy`). Skip that
			// item as `path_blocked`, and keep the others.
			// Use "conflict" for permission and read-only errors, like the checks above.
			if (nodeIdResult._nay) {
				await ctx.db.delete("files_r2_assets", assetId);
				skipped.push({
					relativePath: item.relativePath,
					reason:
						nodeIdResult._nay.message === "Permission denied" || nodeIdResult._nay.name === "read_only"
							? "conflict"
							: "path_blocked",
				});
				continue;
			}

			const uploadR2Key = r2_create_asset_key({
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId,
			});

			// Keep the URL end time so cleanup can remove a late PUT.
			// A later lock does not stop this accepted upload.
			await ctx.db.patch("files_r2_assets", assetId, {
				uploadUrlExpiresAt: now + files_UPLOAD_URL_TTL_MS,
			});
			const signedUpload = await r2.generateUploadUrl(uploadR2Key, {
				createOnly: true,
				expiresIn: files_UPLOAD_URL_TTL_MS / 1000,
			});

			created.push({
				relativePath: item.relativePath,
				assetId,
				nodeId: nodeIdResult._yay,
				url: signedUpload.url,
				headers: { ...(item.contentType ? { "Content-Type": item.contentType } : {}), "If-None-Match": "*" },
			});
		}

		return Result({ _yay: { created, skipped, freeBytes } });
	},
});

/**
 * Which of these target paths already hold a node the caller can read. The folder-import
 * confirm modal asks this once before any write.
 *
 * A batch query for one UI is normally avoided, but a pre-check for up to 1,000 paths cannot
 * be 1,000 single queries; `data_import.verify_metadata` is the same shape. Queries cannot
 * charge the rate limiter, so this must never reveal more than the tree (`list_tree_children`)
 * does: a node the caller cannot read is reported as no conflict, and the (rate-limited) import
 * mutation later reports it as a generic skip.
 */
export const get_upload_conflicts = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		parentId: v.union(v.id("files_nodes"), v.literal(files_ROOT_ID)),
		relativePaths: v.array(v.string()),
	},
	returns: v.array(
		v.object({
			relativePath: v.string(),
			kind: doc(app_convex_schema, "files_nodes").fields.kind,
		}),
	),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			throw convex_error({ message: "Unauthenticated" });
		}

		// The import caps mutation calls at this size too; a bigger path list here is a caller
		// bug, and silently answering only part of it would make missing conflicts look like none.
		if (args.relativePaths.length > files_IMPORT_MAX_ITEMS_PER_CALL) {
			throw convex_error({ message: "Too many paths" });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return [];
		}

		let parentPath = "/";
		if (args.parentId !== files_ROOT_ID) {
			const parent = await ctx.db.get("files_nodes", args.parentId);
			if (
				!parent ||
				parent.organizationId !== membership.organizationId ||
				parent.workspaceId !== membership.workspaceId ||
				parent.kind !== "folder" ||
				parent.archiveOperationId !== null
			) {
				return [];
			}
			parentPath = parent.path;
		}

		const conflicts = await Promise.all(
			args.relativePaths.map(async (relativePath) => {
				const fileNode = await ctx.db
					.query("files_nodes")
					.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
						q
							.eq("organizationId", membership.organizationId)
							.eq("workspaceId", membership.workspaceId)
							.eq("moveCohortId", undefined)
							.eq("path", path_join(parentPath, relativePath))
							.eq("archiveOperationId", null),
					)
					.first();
				if (!fileNode) {
					return null;
				}

				// Same per-node check as `get_authorized_by_path`: a restricted node the caller
				// cannot read must look exactly like no conflict.
				const authorized = await access_control_db_authorize_membership(ctx, {
					userAuth,
					membership,
					permission: "content.read",
					fileNode,
				});
				if (authorized._nay) {
					return null;
				}

				return { relativePath, kind: fileNode.kind };
			}),
		);

		return conflicts.filter((conflict) => conflict !== null);
	},
});

/**
 * Delete a node whose upload never reached R2, so a failed or cancelled PUT does not leave a
 * permanent "waiting for upload" file in the tree. Only the creator's own unfinalized upload
 * qualifies; when the R2 event already recorded the object (`r2Key` set, or the Markdown
 * finalizer already re-pointed the node), the node stays and `removed: false` tells the
 * client to count the file as imported after all.
 */
export const discard_failed_upload_node = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		nodeId: v.id("files_nodes"),
	},
	returns: v_result({
		_yay: v.object({ removed: v.boolean() }),
		_nay: { data: v.object({ retryAfterMs: v.optional(v.number()) }) },
	}),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		// Metered on the import bucket: cleanup after a failed chunk can be dozens of calls and
		// must not starve the shared tree-write bucket the rest of the sidebar runs on.
		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_bulk_import", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message, data: { retryAfterMs: rateLimit.retryAfterMs } } });
		}

		const node = await ctx.db.get("files_nodes", args.nodeId);
		if (
			!node ||
			node.organizationId !== membership.organizationId ||
			node.workspaceId !== membership.workspaceId ||
			node.kind !== "file" ||
			node.archiveOperationId !== null
		) {
			return Result({ _nay: { message: "Not found" } });
		}

		// Only the creator may discard: this is cleanup of their own failed upload, not a
		// delete feature, so nobody else's `content.write` grant applies here.
		if (node.createdBy !== userAuth.id) {
			return Result({ _nay: { message: "Permission denied" } });
		}

		if (!node.assetId) {
			return Result({ _yay: { removed: false } });
		}
		const asset = await ctx.db.get("files_r2_assets", node.assetId);
		if (!asset) {
			const errorMessage = "fileNode.assetId points to a missing files_r2_assets doc";
			const errorData = { nodeId: node._id, assetId: node.assetId };
			console.error(errorMessage, errorData);
			throw should_never_happen(errorMessage, errorData);
		}

		// `r2Key` set means the R2 event won the race and the upload actually finished; a
		// non-upload asset kind means the Markdown finalizer already made the node editable.
		// Either way the file is real now, so keep it.
		if (asset.kind !== "upload" || asset.r2Key !== undefined) {
			return Result({ _yay: { removed: false } });
		}
		const serviceTarget = await public_api_service_uploads_db_get_target_by_asset(ctx, asset._id);
		const busy = await files_move_reservations_db_check_node_write(ctx.db, {
			target: { kind: "saved", id: node._id },
			pendingUpdate: null,
			membership: true,
		});
		if (busy._nay) return busy;

		// Cancel removes the unfinished upload even if it is locked. A lock stops new
		// writes, not cleanup of an upload that never landed. Landed files return early above.

		const now = Date.now();
		const liveR2Key = r2_create_asset_key({
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			assetId: asset._id,
		});
		await r2_enqueue_object_deletion_job(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			r2Key: liveR2Key,
			reason: "untracked_asset_event",
			putMayArriveUntil: (asset.uploadUrlExpiresAt ?? asset.unfinalizedExpiresAt ?? now) + r2_PUT_MAY_ARRIVE_MARGIN_MS,
		});

		// This member action ends a service upload too. Release its replay state in the same transaction
		// that removes the asset, so a late R2 event can settle any extra stored bytes exactly once.
		if (serviceTarget?.state === "pending" && serviceTarget.assetId === asset._id) {
			await ctx.db.patch("plugin_service_storage_targets", serviceTarget._id, {
				state: "released",
				updatedAt: now,
			});
		}

		// The job owns the exact key before its node and asset docs disappear.
		// If the URL creates the object again, its job will delete it later.
		await files_nodes_db_hard_delete_node(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			nodeId: node._id,
		});

		return Result({ _yay: { removed: true } });
	},
});

/**
 * rename() semantics: only an EMPTY folder can be replaced. Committed active children count
 * as occupancy, and so do the user's own pending moves into the folder (replacing it would
 * break their destinations).
 */
async function db_folder_replacement_error(
	ctx: QueryCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		target: files_PendingTarget;
		userId: Id<"users">;
	},
) {
	const target = args.target;
	const activeChild =
		target.kind === "saved"
			? await ctx.db
					.query("files_nodes")
					.withIndex("by_organization_workspace_parent_archiveOperation_name", (q) =>
						q
							.eq("organizationId", args.organizationId)
							.eq("workspaceId", args.workspaceId)
							.eq("moveCohortId", undefined)
							.eq("parentId", target.id)
							.eq("archiveOperationId", null),
					)
					.first()
			: null;
	if (activeChild) {
		return "Directory not empty";
	}

	const reader = await files_visible_db_create_reader(ctx, args);
	for (const parent of await reader.parentAliases(args.target)) {
		const [privateChild, pendingMove] = await Promise.all([
			ctx.db
				.query("files_pending_nodes")
				.withIndex("by_organization_workspace_user_parent_state_name", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("userId", args.userId)
						.eq("parent.kind", parent.kind)
						.eq("parent.id", parent.kind === "root" ? undefined : parent.id)
						.eq("state", "active"),
				)
				.first(),
			ctx.db
				.query("files_pending_updates")
				.withIndex("by_org_ws_user_pendingMove_destParent_destName", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("userId", args.userId)
						.eq("pendingMove.destParent.kind", parent.kind)
						.eq("pendingMove.destParent.id", parent.kind === "root" ? undefined : parent.id),
				)
				.first(),
		]);
		if (privateChild) return "Directory not empty";
		if (pendingMove) {
			if (
				pendingMove.target.kind === "saved" &&
				(await files_tree_db_is_removed_upload(ctx, args, pendingMove.target.id))
			) {
				return "Cleanup in progress. Try again.";
			}
			return "Directory not empty";
		}
	}

	return null;
}

/**
 * Validate the visible occupant before a move replaces it. Private occupants are retired only
 * after this check. A saved occupant stays intact until the proposal is saved.
 */
export async function files_nodes_db_validate_occupant_replace(
	ctx: MutationCtx,
	args: {
		membership: Doc<"organizations_workspaces_users">;
		sourceKind: "file" | "folder";
		occupant: files_VisibleEntry;
		replace: boolean;
	},
) {
	const { membership, occupant } = args;
	const scope = {
		organizationId: membership.organizationId,
		workspaceId: membership.workspaceId,
		userId: membership.userId,
	};

	if (
		!args.replace ||
		args.sourceKind !== occupant.node.kind ||
		(occupant.kind === "saved" && occupant.pendingUpdate?.pendingMove)
	)
		return Result({ _nay: { message: "Path already exists" } });

	let replacesNode = occupant.kind === "saved" ? occupant.node : null;
	let replacesContentVersion = replacesNode ? await files_nodes_db_get_content_version(ctx, replacesNode) : null;

	if (occupant.kind === "private") {
		const ready =
			!occupant.pendingUpdate.preparation &&
			occupant.pendingUpdate.createIntent &&
			(occupant.pendingUpdate.createIntent.kind !== "text" || occupant.pendingUpdate.content?.base.kind === "new");
		if (!ready) return Result({ _nay: { name: "preparing", message: "The destination draft is still preparing" } });
		const ancestry = await files_pending_nodes_db_get_ancestry(ctx, { ...scope, privateNodeId: occupant.node._id });
		if (ancestry._nay) return ancestry;

		const allowed = await access_control_db_authorize_membership(ctx, {
			userAuth: { id: membership.userId },
			membership,
			permission: "content.write",
			fileNode: ancestry._yay.savedParent ?? undefined,
		});
		if (allowed._nay) return allowed;
		if (ancestry._yay.savedParent) {
			const writable = await files_nodes_db_require_user_writable(ctx, {
				node: ancestry._yay.savedParent,
				userId: membership.userId,
			});
			if (writable._nay) return writable;
		}

		const claim = occupant.pendingUpdate.pendingMove;
		if (claim?.replacesTarget?.kind === "saved") {
			if (claim.replacesContentVersion === undefined)
				return Result({
					_nay: { name: "destination_changed", message: "The destination changed. Start the move again." },
				});
			replacesNode = await ctx.db.get("files_nodes", claim.replacesTarget.id);
			if (
				!replacesNode ||
				replacesNode.organizationId !== membership.organizationId ||
				replacesNode.workspaceId !== membership.workspaceId ||
				replacesNode.archiveOperationId !== null ||
				replacesNode.parentId !== (ancestry._yay.savedParent?._id ?? files_ROOT_ID) ||
				replacesNode.name !== occupant.node.name ||
				replacesNode.kind !== occupant.node.kind ||
				!files_transfer_source_versions_equal(
					await files_nodes_db_get_content_version(ctx, replacesNode),
					claim.replacesContentVersion,
				)
			)
				return Result({
					_nay: { name: "destination_changed", message: "The destination changed. Start the move again." },
				});
			replacesContentVersion = claim.replacesContentVersion;
		}
	}

	if (occupant.node.kind === "folder") {
		const message = await db_folder_replacement_error(ctx, {
			...scope,
			target:
				occupant.kind === "private"
					? { kind: "private", id: occupant.node._id }
					: { kind: "saved", id: occupant.node._id },
		});
		if (message) return Result({ _nay: { message } });
	}

	if (replacesNode) {
		const allowed = await access_control_db_authorize_membership(ctx, {
			userAuth: { id: membership.userId },
			membership,
			permission: "content.write",
			fileNode: replacesNode,
		});
		if (allowed._nay) return allowed;
		const writable = await files_nodes_db_require_user_writable(ctx, { node: replacesNode, userId: membership.userId });
		if (writable._nay) return writable;

		// This only records a draft. The Save cohort checks the replaced item again before publication.
	}

	return Result({ _yay: { replacesEntry: occupant, replacesNode, replacesContentVersion } });
}

/**
 * Proposal-time validation for a pending move, against the proposer's visible tree: a committed
 * sibling with a pending move away does not conflict, and a destination already claimed by
 * another pending move is rejected.
 */
export async function files_nodes_db_validate_pending_move_target_for_proposal(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		nodeId: Id<"files_nodes">;
		destParent: Doc<"files_pending_nodes">["parent"];
		destName: string;
		/**
		 * Replace opt-in: file-onto-file (`mv -f`), or folder-onto-EMPTY-folder (rename()
		 * semantics). `"any-active-occupant"` accepts whichever active node owns the destination;
		 * a node id requires the destination to still be exactly that node.
		 */
		replaceTarget?: Id<"files_nodes"> | "any-active-occupant";
		/** The owner whose pending paths the move uses. */
		userId: Id<"users">;
		membership: Doc<"organizations_workspaces_users">;
	},
) {
	const node = await ctx.db.get("files_nodes", args.nodeId);
	if (
		!node ||
		node.organizationId !== args.organizationId ||
		node.workspaceId !== args.workspaceId ||
		node.archiveOperationId !== null
	) {
		return Result({ _nay: { message: "Not found" } });
	}

	const reader = await files_visible_db_create_reader(ctx, {
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
		userId: args.userId,
		readLimit: 4096,
	});

	let destParentPath = "/";
	let visibleDestParentPath = "/";
	if (args.destParent.kind !== "root") {
		const parent = await reader.resolveTarget(args.destParent);
		if (reader.exhausted) return Result({ _nay: { message: "Move path lookup exceeded its read limit." } });
		if (!parent || parent.node.kind !== "folder") {
			return Result({ _nay: { message: "Destination folder is missing" } });
		}
		destParentPath = parent.kind === "saved" ? parent.node.path : parent.path;
		visibleDestParentPath = parent.path;
	}

	const destPath = path_join(destParentPath, args.destName);
	const visibleDestPath = path_join(visibleDestParentPath, args.destName);
	const tooLong = files_check_name_and_path_length({
		names: args.destName === node.name ? [] : [args.destName],
		path: destPath,
		oldPathLength: node.path.length,
	});
	if (tooLong._nay) return tooLong;
	const visibleNodePath = (await reader.resolveTarget({ kind: "saved", id: node._id }))?.path;
	if (reader.exhausted) return Result({ _nay: { message: "Move path lookup exceeded its read limit." } });
	if (!visibleNodePath) return Result({ _nay: { message: "Not found" } });
	if (visibleDestPath === visibleNodePath) {
		return Result({ _nay: { message: "Source and destination are the same" } });
	}
	if (node.kind === "folder" && visibleDestPath.startsWith(`${visibleNodePath}/`)) {
		return Result({ _nay: { message: "Cannot move a folder into itself" } });
	}

	const occupant = (await reader.findPath(visibleDestPath))?.entry;
	if (reader.exhausted) return Result({ _nay: { message: "Move path lookup exceeded its read limit." } });
	if (occupant && (occupant.kind !== "saved" || occupant.node._id !== node._id)) {
		const checked = await files_nodes_db_validate_occupant_replace(ctx, {
			membership: args.membership,
			sourceKind: node.kind,
			occupant,
			replace:
				args.replaceTarget === "any-active-occupant" ||
				(occupant.kind === "saved" && args.replaceTarget === occupant.node._id),
		});
		if (checked._nay) return checked;
		return Result({ _yay: { node, destParentPath, destPath, ...checked._yay } });
	}

	return Result({
		_yay: { node, destParentPath, destPath, replacesEntry: null, replacesNode: null, replacesContentVersion: null },
	});
}

export const rename_node = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		requestId: v.string(),
		nodeId: v.id("files_nodes"),
		path: v.string(),
	},
	returns: v_result({
		_yay: v.union(v.object({ runId: v.id("files_transfer_runs"), activityId: v.id("activities") }), v.null()),
		_nay: { data: v.any() },
	}),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) return Result({ _nay: { message: "Unauthenticated" } });
		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: userAuth.id });
		if (rateLimit) return Result({ _nay: { message: rateLimit.message } });
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) return Result({ _nay: { message: "Unauthorized" } });
		return await files_transfer_db_start_rename(ctx, {
			membership,
			requestId: args.requestId,
			nodeId: args.nodeId,
			path: args.path,
		});
	},
});

// #region archive nodes
/**
 * Archive one node under `archiveOperationId`. The caller decides whether to advance the media
 * validation version (see `files_nodes_db_archive_nodes`).
 *
 * It also deletes the node's own public link. A folder's links below it are the caller's job, because
 * this archives only the one node.
 */
export async function files_nodes_db_archive_node(
	ctx: MutationCtx,
	args: {
		node: Doc<"files_nodes">;
		archiveOperationId: string;
		updatedBy: Id<"users">;
		now: number;
		/**
		 * How the node's saved chunks and metadata docs follow. `follow`: patch them in this mutation
		 * when there are few, else a saved scope job (`files_pending_overlay_db_follow_saved_scope`). Use
		 * it only when the caller checks the transaction limits between nodes. `job`: always a saved
		 * scope job, for a caller that archives many nodes in one mutation.
		 */
		savedScope: "follow" | "job";
		/**
		 * Whether the node is in Trash on its own after this step, so it has a Trash entry
		 * (`server/files-trash-entries.ts`). False for an item that goes to Trash with a folder of the
		 * same delete, or joins one. A forced delete passes true only for its named items. When it keeps
		 * a folder, it gives entries later to the items it moved to Trash inside it. The archive helper of
		 * the plugin and service routes (`public_api_file_archives_db_archive`) passes false and decides
		 * after it has moved every item.
		 */
		trashEntry: boolean;
	},
) {
	await files_share_links_db_delete_for_node(ctx, {
		organizationId: args.node.organizationId,
		workspaceId: args.node.workspaceId,
		nodeId: args.node._id,
	});
	await ctx.db.patch("files_nodes", args.node._id, {
		archiveOperationId: args.archiveOperationId,
		// Already archived nodes keep their first Archive allowance, including absence.
		archivedPathLength:
			args.node.archiveOperationId === null
				? args.node.path.length > files_PATH_MAX_LENGTH
					? args.node.path.length
					: undefined
				: args.node.archivedPathLength,
		// The owner list shows the first delete path.
		archivedPath: args.node.archiveOperationId === null ? args.node.path : args.node.archivedPath,
		updatedBy: args.updatedBy,
		updatedAt: args.now,
	});
	if (args.savedScope === "follow") await files_pending_overlay_db_follow_saved_scope(ctx, args.node);
	else await files_pending_overlay_db_schedule_saved_scope(ctx, args.node);
	await files_updated_by_db_sync_node(ctx, { nodeId: args.node._id });
	if (args.trashEntry) {
		const node = (await ctx.db.get("files_nodes", args.node._id))!;
		await files_trash_entries_db_insert(ctx, node);
	} else await files_trash_entries_db_delete(ctx, args.node._id);
}

/**
 * Restore one archived node under `parent`, which is active, or under the workspace root when it is
 * null. Its saved chunks and metadata docs follow like `savedScope: "follow"` on Archive, so the
 * caller checks the transaction limits between nodes. The node takes the parent's restricted scope
 * unless it is its own scope root, like a move. The caller advances the media validation version once
 * after its writes.
 *
 * Items inside keep their old path here. The restore job walks the folder and gives them the new
 * path and scope.
 */
export async function files_nodes_db_restore_node(
	ctx: MutationCtx,
	args: {
		node: Doc<"files_nodes">;
		parent: Doc<"files_nodes"> | null;
		name: string;
		updatedBy: Id<"users">;
		now: number;
	},
) {
	const parentId = args.parent?._id ?? files_ROOT_ID;
	const path = path_join(args.parent?.path ?? "/", args.name);
	const restrictedScopeNodeId =
		args.node.restrictedScopeNodeId === args.node._id ? args.node._id : (args.parent?.restrictedScopeNodeId ?? null);

	// A restored file comes back without a public link. Turning it on again makes a new token.
	await files_share_links_db_delete_for_node(ctx, {
		organizationId: args.node.organizationId,
		workspaceId: args.node.workspaceId,
		nodeId: args.node._id,
	});
	await ctx.db.patch("files_nodes", args.node._id, {
		archiveOperationId: null,
		archivedPathLength: undefined,
		archivedPath: undefined,
		parentId,
		name: args.name,
		sortName: files_sort_text_key(args.name),
		path,
		treePath: files_derive_tree_path_for_file_node(path, args.node.kind),
		pathDepth: files_path_depth(path),
		lowercaseExtension: files_lowercase_extension(path, args.node.kind),
		restrictedScopeNodeId,
		nameSpaceId: args.parent?.restrictedScopeNodeId ?? undefined,
		parentScopeNodeId: restrictedScopeNodeId === args.node._id ? null : undefined,
		extendedScopeNodeId: null,
		parentExtendedScopeNodeId: undefined,
		// Like the scope op: a public file stays public only in its own area.
		isPublic: args.node.restrictedScopeNodeId === restrictedScopeNodeId ? args.node.isPublic : undefined,
		updatedBy: args.updatedBy,
		updatedAt: args.now,
	});
	await files_pending_overlay_db_follow_saved_scope(ctx, args.node);
	await files_updated_by_db_sync_node(ctx, { nodeId: args.node._id });
}

/**
 * Archive the named nodes under one new archive operation.
 *
 * It stamps only the named nodes, and each stamp deletes that node's public link. Name a folder only
 * with all its active descendants, or archive it through the archive run.
 */
export async function files_nodes_db_archive_nodes(args: {
	ctx: MutationCtx;
	nodeIds: Array<Id<"files_nodes">>;
	updatedBy: Id<"users">;
	now: number;
}) {
	const { ctx } = args;

	const archiveOperationId = files_archive_operation_id_new(args.now);
	// A node named twice would schedule its saved scope job twice in parallel, and make two job docs.
	const fileNodes = (
		await Promise.all([...new Set(args.nodeIds)].map((nodeId) => ctx.db.get("files_nodes", nodeId)))
	).filter((fileNode) => fileNode !== null);
	const archivedWorkspaces = new Map<Doc<"files_nodes">["workspaceId"], Doc<"files_nodes">["organizationId"]>();
	for (const fileNode of fileNodes) {
		archivedWorkspaces.set(fileNode.workspaceId, fileNode.organizationId);
	}

	// Archiving a file that cannot back media cannot break a media proof, so it skips the advance. A
	// folder hides everything below it.
	const proofWorkspaces = new Set<Doc<"files_nodes">["workspaceId"]>();
	for (const fileNode of fileNodes) {
		if (proofWorkspaces.has(fileNode.workspaceId)) continue;
		if (fileNode.kind === "folder" || (await files_media_validation_db_can_back_media(ctx, fileNode)))
			proofWorkspaces.add(fileNode.workspaceId);
	}

	// A named folder comes with all its descendants, so only a node whose parent is not named is in
	// Trash on its own. Decide it from the ids, not from the parallel stamps below.
	const namedIds = new Set(fileNodes.map((fileNode) => fileNode._id));
	// Up to a few hundred nodes and no limit check between them, so their docs follow in jobs.
	await Promise.all(
		fileNodes.map((fileNode) =>
			files_nodes_db_archive_node(ctx, {
				node: fileNode,
				archiveOperationId,
				updatedBy: args.updatedBy,
				now: args.now,
				savedScope: "job",
				trashEntry: fileNode.parentId === files_ROOT_ID || !namedIds.has(fileNode.parentId),
			}),
		),
	);

	// Advance each workspace once, after its parallel Archive writes finish.
	for (const [workspaceId, organizationId] of archivedWorkspaces)
		if (proofWorkspaces.has(workspaceId))
			await files_media_validation_db_advance_version(ctx, { organizationId, workspaceId });
}

/**
 * The most items one Archive or Restore call may name.
 */
const MAX_ARCHIVE_NAMED_NODES = 500;

/**
 * Archive the named items through the job, like `rm` with several files. The caller checked the
 * membership, the rate limit, and the item count. `credentialId` is the API key that asked, or null
 * for the app.
 */
export async function files_nodes_db_archive_named_nodes(
	ctx: MutationCtx,
	args: {
		userAuth: { id: Id<"users"> };
		membership: Doc<"organizations_workspaces_users">;
		nodeIds: Array<Id<"files_nodes">>;
		credentialId: Id<"api_credentials"> | null;
		force?: boolean;
		unsharedOnly?: boolean;
		deleteTargets?: Doc<"files_archive_runs">["deleteTargets"];
	},
) {
	const { userAuth, membership, nodeIds } = args;
	const writeContext = await public_api_credentials_db_get_write_context(ctx, {
		credentialId: args.credentialId,
		userId: userAuth.id,
		force: args.force,
	});

	// Like `rm` with several files, a named item that is missing is "Not found" for that item alone,
	// and one the caller cannot open or change is "Permission denied". The caller is the person, or
	// the service account of the API key. The job lists it and archives the others.
	const refusedNodes = new Map<Id<"files_nodes">, { name: string | null; message: string }>();
	const fileNodes: Doc<"files_nodes">[] = [];
	const writableNodeIds = new Set<Id<"files_nodes">>();
	const loadedNodes = await Promise.all(nodeIds.map((nodeId) => ctx.db.get("files_nodes", nodeId)));
	// Per node, not per workspace, because a grant on one restricted folder has to be enough to
	// archive what is inside it. This loop refuses a node the caller cannot read. A node they can read
	// but not change is refused below, only when it is active, so an archived one is still dropped
	// like in `rm -f`. The write check costs no extra read for an unrestricted tree, and the read
	// check runs only when the write check fails.
	for (const [index, fileNode] of loadedNodes.entries()) {
		if (
			!fileNode ||
			fileNode.organizationId !== membership.organizationId ||
			fileNode.workspaceId !== membership.workspaceId
		) {
			refusedNodes.set(nodeIds[index]!, { name: null, message: "Not found" });
			continue;
		}

		const authorized = await db_has_write_context_permission(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			writeContext,
			node: fileNode,
			permission: "content.write",
		});
		if (authorized) {
			writableNodeIds.add(fileNode._id);
		} else {
			// A node the caller cannot open is locked. It is refused here, whether it is archived or
			// not, so the answer tells nothing more about it. A member with only folder grants has no
			// workspace read, so an open node is locked for them too.
			const [readable] = await access_control_db_filter_readable_file_nodes(ctx, {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				subject: writeContext.subject,
				nodes: [fileNode],
			});
			if (!readable) {
				refusedNodes.set(fileNode._id, { name: null, message: "Permission denied" });
				continue;
			}
		}
		fileNodes.push(fileNode);
	}

	// Drop an item that is already archived, like `rm -f` drops a missing file. Also drop an item that
	// sits inside another named folder. The folder's walk archives it, so the job does not count it twice.
	const activeFileNodes = [
		...new Map(fileNodes.filter((node) => node.archiveOperationId === null).map((node) => [node._id, node])).values(),
	];
	const rootFileNodes = activeFileNodes.filter(
		(node) =>
			!activeFileNodes.some(
				(other) => other.kind === "folder" && other._id !== node._id && node.treePath.startsWith(other.treePath),
			),
	);
	for (const node of rootFileNodes) {
		if (!writableNodeIds.has(node._id)) refusedNodes.set(node._id, { name: null, message: "Permission denied" });
	}

	// When index reads prove that the check would pass, the request stamps the named items at once and
	// the job runs no check. Incomplete op paths wait and retry; other uncertainty checks every child.
	const fastCheck = await files_archive_runs_db_check_fast(ctx, {
		writeContext,
		membership,
		nodes: rootFileNodes.filter((node) => !refusedNodes.has(node._id)),
		opCheck: "overlapping",
	});
	for (const [nodeId, refusal] of fastCheck.refusals) refusedNodes.set(nodeId, refusal);

	const jobFileNodes = rootFileNodes.filter((node) => !refusedNodes.has(node._id));
	const refusedItems = [...refusedNodes].map(([nodeId, refusal]) => ({ nodeId, refusal }));
	// The message is general when several items are refused. `data` keeps each item's own reason for the
	// API, which answers per path.
	if (jobFileNodes.length === 0) {
		if (refusedItems.length === 0) return Result({ _yay: null });

		// Name the Read-only item behind each refusal apart from its message, so the dialog can show its
		// path in a path box. The fast check already read it, and sets a blocker only for an item the
		// person may read. Same shape as the `rm` refusal in `files_pending_updates.ts`.
		const blockedItems = [...fastCheck.blockers].map(([nodeId, blocker]) => ({
			nodeId,
			place: blocker.place,
			path: blocker.path,
			hasMore: blocker.hasMore,
		}));
		return Result({
			_nay: { ...files_archive_runs_get_all_refused_nay(refusedItems), data: { refusedItems, blockedItems } },
		});
	}

	const liveLimit = await files_subtree_ops_db_check_live_limit(ctx, {
		organizationId: membership.organizationId,
		workspaceId: membership.workspaceId,
		count: 1,
	});
	if (liveLimit) return Result({ _nay: liveLimit });

	const started = await files_archive_runs_db_start(ctx, {
		kind: "archive",
		force: args.force ?? false,
		userAuth,
		membership,
		credentialId: args.credentialId,
		unsharedOnly: args.unsharedOnly,
		deleteTargets: args.deleteTargets,
		archiveOperationId: files_archive_operation_id_new(Date.now()),
		rootNodeIds: jobFileNodes.map((node) => node._id),
		restoreRoots: [],
		refusedNodes: refusedItems,
		isFast: fastCheck.isFast,
		waitForPathIndex: fastCheck.indexPending,
		treePaths: jobFileNodes.map((node) => node.treePath),
		budget: {
			nodes: files_archive_runs_REQUEST_MAX_NODES,
			checkNodes: files_archive_runs_REQUEST_MAX_CHECK_NODES,
			hasPaginated: false,
		},
		previousRunId: null,
		applyToRemaining: { file: null, folder: null },
	});
	if (started._nay || !started._yay) return started;

	// Ordinary archive keeps a refused subtree. Forced archive can keep the parent after deleting a child.
	const job = started._yay;
	const getNamedIdsWithin = (nodeIds: Array<Id<"files_nodes">>) => {
		const folders = rootFileNodes.filter((node) => node.kind === "folder" && nodeIds.includes(node._id));
		return activeFileNodes
			.filter(
				(node) => nodeIds.includes(node._id) || folders.some((folder) => node.treePath.startsWith(folder.treePath)),
			)
			.map((node) => node._id);
	};
	let notArchivedNodeIds = getNamedIdsWithin(job.notArchivedNodeIds);
	if (args.force) {
		const currentNodes = await Promise.all(notArchivedNodeIds.map((nodeId) => ctx.db.get("files_nodes", nodeId)));
		notArchivedNodeIds = currentNodes.flatMap((node) => (node?.archiveOperationId === null ? [node._id] : []));
	}
	notArchivedNodeIds = [...new Set([...refusedNodes.keys(), ...notArchivedNodeIds])];
	return Result({ _yay: { ...job, notArchivedNodeIds, waitingNodeIds: getNamedIdsWithin(job.waitingNodeIds) } });
}

export const archive_nodes = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		nodeIds: v.array(v.string()),
	},
	returns: v_result({
		_yay: v.union(
			v.null(),
			v.object({
				runId: v.id("files_archive_runs"),
				activityId: v.id("activities"),
				/**
				 * True when the job ended inside the request. The job is kept only to list what was not
				 * archived.
				 */
				isDone: v.boolean(),
				/**
				 * The named ids that were missing, locked or not writable, and the named ids the job refused so far
				 * with the named ids inside them. The refused ones stay active.
				 */
				notArchivedNodeIds: v.array(v.id("files_nodes")),
				/**
				 * The named items refused so far, each with the reason and how to fix it. A named item inside a
				 * refused folder is not listed here.
				 */
				refusedItems: v.array(
					v.object({ nodeId: v.id("files_nodes"), name: v.union(v.string(), v.null()), message: v.string() }),
				),
				/**
				 * The named ids that stay in the tree until a later step stamps them, with the named ids inside
				 * them.
				 */
				waitingNodeIds: v.array(v.id("files_nodes")),
				/**
				 * True while the job still checks every node before it stamps any. The check may still refuse
				 * the waiting items.
				 */
				isChecking: v.boolean(),
			}),
		),
		_nay: { data: v.any() },
	}),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message } });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		if (args.nodeIds.length > MAX_ARCHIVE_NAMED_NODES) {
			return Result({ _nay: { message: `Move at most ${MAX_ARCHIVE_NAMED_NODES} items to Trash at once.` } });
		}

		const nodeIds = [];
		for (const maybeNodeId of args.nodeIds) {
			const nodeId = ctx.db.normalizeId("files_nodes", maybeNodeId);
			if (!nodeId) {
				return Result({ _nay: { name: "nay", message: "Not found", data: { nodeId: maybeNodeId } } });
			}
			nodeIds.push(nodeId);
		}

		const archived = await files_nodes_db_archive_named_nodes(ctx, {
			userAuth,
			membership,
			nodeIds,
			credentialId: null,
		});
		// The app shows the one message and the paths of the Read-only items behind it. Only the API reads
		// each item's reason from `refusedItems`.
		if (archived._nay) {
			const { data, ...nay } = archived._nay;
			const blockedItems = data && "blockedItems" in data ? data.blockedItems : [];
			return Result({ _nay: { ...nay, data: { blockedItems } } });
		}
		return archived;
	},
});

export const unarchive_nodes = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		nodeIds: v.array(v.string()),
	},
	returns: v_result({
		_yay: v.union(v.null(), v.object({ runId: v.id("files_archive_runs"), activityId: v.id("activities") })),
		_nay: { data: v.any() },
	}),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message } });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		if (args.nodeIds.length === 0) {
			return Result({ _yay: null });
		}

		if (args.nodeIds.length > MAX_ARCHIVE_NAMED_NODES) {
			return Result({ _nay: { message: `Restore at most ${MAX_ARCHIVE_NAMED_NODES} items at once.` } });
		}

		const nodeIds = [];
		for (const maybeNodeId of args.nodeIds) {
			const nodeId = ctx.db.normalizeId("files_nodes", maybeNodeId);
			if (!nodeId) {
				return Result({ _nay: { name: "nay", message: "Not found", data: { nodeId: maybeNodeId } } });
			}
			nodeIds.push(nodeId);
		}

		const fileNodes = Result_all(
			await Promise.all(
				nodeIds.map((nodeId) =>
					files_saved_placement_db_get_node(ctx.db, nodeId).then((fileNode) => {
						if (
							!fileNode ||
							fileNode.organizationId !== membership.organizationId ||
							fileNode.workspaceId !== membership.workspaceId
						) {
							return Result({ _nay: { name: "nay", message: "Not found", data: { nodeId } } });
						}
						return Result({ _yay: fileNode });
					}),
				),
			),
		);

		if (fileNodes._nay) {
			return fileNodes;
		}

		// Per node, like `archive_nodes`. An archived node keeps the restricted scope it had, so
		// restoring something out of a restricted folder still asks that folder for permission.
		for (const fileNode of fileNodes._yay) {
			const authorized = await access_control_db_authorize_membership(ctx, {
				userAuth,
				membership,
				permission: "content.write",
				fileNode,
			});
			// "Permission denied" also for a node the caller cannot open (a locked node), like `archive_nodes`.
			if (authorized._nay) return authorized;
		}

		const restored = await files_nodes_db_restore_named_nodes(ctx, {
			userAuth,
			membership,
			nodes: fileNodes._yay,
			credentialId: null,
			applyToRemaining: { file: null, folder: null },
			stopAtRefusal: true,
		});
		if (restored.parentRefusals.length) {
			const checker = access_control_create_file_checker(ctx, {
				...membership,
				subject: { kind: "user", userId: userAuth.id, plugin: null },
			});
			const refusedItems = await Promise.all(
				restored.parentRefusals.map(async ({ nodeId, parentId }) => ({
					nodeId,
					...(await files_archive_runs_db_parent_refusal(ctx, checker, parentId)),
				})),
			);
			const { name, message, folderId } = refusedItems[0]!;
			return Result({ _nay: { name, message, data: { folderId, refusedItems } } });
		}
		const refusal = restored.refusals[0];
		if (refusal) {
			return Result({ _nay: refusal.nay });
		}
		const firstJob = restored.jobs[0] ?? null;
		return Result({ _yay: firstJob && { runId: firstJob.runId, activityId: firstJob.activityId } });
	},
});

/**
 * Delete archived items permanently, with everything inside them. It needs Can manage on each item.
 * One refused item refuses the whole request, because this cannot be undone.
 */
export const purge_nodes = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		nodeIds: v.array(v.string()),
	},
	returns: v_result({
		_yay: v.object({
			/**
			 * Null when every item was deleted inside the request. Otherwise the job that goes on.
			 */
			runId: v.union(v.id("files_archive_runs"), v.null()),
			/**
			 * Counts of named items only, not of the items inside them.
			 */
			itemCount: v.number(),
			deletedCount: v.number(),
			keptCount: v.number(),
		}),
	}),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message } });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		if (args.nodeIds.length > MAX_ARCHIVE_NAMED_NODES) {
			return Result({ _nay: { message: `Delete at most ${MAX_ARCHIVE_NAMED_NODES} items at once.` } });
		}

		const nodes: Doc<"files_nodes">[] = [];
		for (const maybeNodeId of new Set(args.nodeIds)) {
			const nodeId = ctx.db.normalizeId("files_nodes", maybeNodeId);
			const node = nodeId && (await ctx.db.get("files_nodes", nodeId));
			if (!node || node.organizationId !== membership.organizationId || node.workspaceId !== membership.workspaceId) {
				return Result({ _nay: { message: "Not found" } });
			}
			// A locked item answers like a missing one, so the refusal tells nothing about it.
			const readable = await access_control_db_authorize_membership(ctx, {
				userAuth,
				membership,
				permission: "content.read",
				fileNode: node,
			});
			if (readable._nay) {
				return Result({ _nay: { message: "Not found" } });
			}
			if (node.archiveOperationId === null) {
				return Result({ _nay: { message: `${node.path} is not in Trash. Move it to Trash first.` } });
			}
			const manageable = await access_control_db_authorize_membership(ctx, {
				userAuth,
				membership,
				permission: "content.permissions.manage",
				fileNode: node,
			});
			if (manageable._nay) {
				return Result({ _nay: { message: "Permission denied" } });
			}
			// An archive that still stamps the items inside, or a restore that brings them back, must end first.
			const archiveRun = await ctx.db
				.query("files_archive_runs")
				.withIndex("by_organization_workspace_archiveOperation_active", (q) =>
					q
						.eq("organizationId", membership.organizationId)
						.eq("workspaceId", membership.workspaceId)
						.eq("archiveOperationId", node.archiveOperationId!)
						.eq("active", true),
				)
				.first();
			if (archiveRun) {
				return Result({
					_nay: {
						name: "busy",
						message:
							archiveRun.kind === "archive"
								? "These items are being moved to Trash. Wait for it to finish."
								: "These items are being restored. Wait for it to finish.",
					},
				});
			}
			nodes.push(node);
		}

		// A named item inside another named item keeps its own place in the job. The walk of the outer
		// item may delete it first, and then its own turn finds nothing. When the walk cannot go inside a
		// kept folder, its own turn still deletes it.
		return await files_archive_runs_db_start_purge(ctx, { userAuth, membership, nodes, emptyArchive: null });
	},
});

/**
 * Empty one live folder's Trash. The workspace root uses null.
 * The job keeps items the caller cannot delete.
 */
export const empty_archive = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		folderId: v.union(v.null(), v.id("files_nodes")),
	},
	returns: v_result({
		_yay: v.object({
			/**
			 * Null when the archive was emptied inside the request. Otherwise the job that goes on.
			 */
			runId: v.union(v.id("files_archive_runs"), v.null()),
			/**
			 * Counts of Trash entries found so far, not of the items inside them.
			 */
			itemCount: v.number(),
			deletedCount: v.number(),
			keptCount: v.number(),
		}),
	}),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message } });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		const folder = args.folderId && (await ctx.db.get("files_nodes", args.folderId));
		if (args.folderId !== null) {
			const readable =
				folder &&
				folder.organizationId === membership.organizationId &&
				folder.workspaceId === membership.workspaceId &&
				folder.archiveOperationId === null &&
				folder.kind === "folder" &&
				(
					await access_control_db_authorize_membership(ctx, {
						userAuth,
						membership,
						permission: "content.read",
						fileNode: folder,
					})
				)._yay;
			if (!readable) {
				return Result({ _nay: { message: "Not found" } });
			}
		}
		const manageable = await access_control_db_authorize_membership(ctx, {
			userAuth,
			membership,
			permission: "content.permissions.manage",
			...(folder && { fileNode: folder }),
		});
		if (manageable._nay) {
			return Result({ _nay: { message: "Permission denied" } });
		}

		// A Move takes its operation id when it starts but archives the items in its way when it ends. So
		// its items would look older than the cutoff.
		const moveSlot = await ctx.db
			.query("files_move_workspace_slots")
			.withIndex("by_workspace", (q) =>
				q.eq("organizationId", membership.organizationId).eq("workspaceId", membership.workspaceId),
			)
			.unique();
		if (moveSlot?.cohortId) {
			return Result({ _nay: { message: "Files are still moving in this workspace. Try again when the move ends." } });
		}

		// One Empty Trash at a time in a workspace.
		// The index finds Empty jobs only, so other purges add no cost.
		const emptyRun = await ctx.db
			.query("files_archive_runs")
			.withIndex("by_org_ws_active_emptyArchive_cutoff", (q) =>
				q
					.eq("organizationId", membership.organizationId)
					.eq("workspaceId", membership.workspaceId)
					.eq("active", true)
					.gte("emptyArchive.cutoff", ""),
			)
			.first();
		if (emptyRun)
			return Result({
				_nay: { name: "busy", message: "The Trash is already being emptied. Wait for it to finish." },
			});

		return await files_archive_runs_db_start_purge(ctx, {
			userAuth,
			membership,
			nodes: [],
			emptyArchive: { parentId: args.folderId ?? files_ROOT_ID, cutoff: files_archive_operation_id_cutoff(Date.now()) },
		});
	},
});

/**
 * Restore each named node and the items inside it that were moved to Trash with it.
 * The caller checked the membership, the rate limit, the item count, and write access on each node.
 * `credentialId` is the API key that asked, or null for the app and for a plugin. `plugin` holds the
 * pins of the plugin run that asked. Each job checks them again at every step.
 *
 * Each operation is one unit. A refused operation keeps the operations restored before it. With
 * `stopAtRefusal` the rest are not started. Without it they are, like `rm` with several files.
 */
export async function files_nodes_db_restore_named_nodes(
	ctx: MutationCtx,
	args: {
		userAuth: { id: Id<"users"> };
		membership: Doc<"organizations_workspaces_users">;
		nodes: Doc<"files_nodes">[];
		credentialId: Id<"api_credentials"> | null;
		plugin?: NonNullable<Doc<"files_archive_runs">["plugin"]>;
		force?: boolean;
		applyToRemaining: Doc<"files_archive_runs">["applyToRemaining"];
		stopAtRefusal: boolean;
	},
) {
	const { membership } = args;

	const { rootsByOperationId, parentRefusals } = await files_archive_runs_db_select_restore(ctx, args.nodes);
	if (!rootsByOperationId.size) return { jobs: [], refusals: [], parentRefusals };

	// Each delete operation gets its own job. When they do not all fit, start none of them.
	const liveLimit = await files_subtree_ops_db_check_live_limit(ctx, {
		organizationId: membership.organizationId,
		workspaceId: membership.workspaceId,
		count: rootsByOperationId.size,
	});
	if (liveLimit) {
		return {
			jobs: [],
			parentRefusals,
			refusals: [...rootsByOperationId.keys()].map((archiveOperationId) => ({ archiveOperationId, nay: liveLimit })),
		};
	}

	const budget = {
		nodes: files_archive_runs_REQUEST_MAX_NODES,
		checkNodes: files_archive_runs_REQUEST_MAX_CHECK_NODES,
		hasPaginated: false,
	};
	// Check a plugin's pins once for the whole request. Each job would read the same rows again in this
	// same transaction, and with 100 deletes that costs about 1,200 database queries.
	const pluginCheck =
		args.plugin &&
		(await files_archive_runs_db_check_plugin_pins(ctx, {
			userAuth: args.userAuth,
			membership,
			plugin: args.plugin,
			force: args.force ?? false,
		}));
	const jobs = [];
	const refusals = [];
	let previousJob = null;
	// Sort by path so parent selections start first. Later jobs wait, so their writes cannot overlap.
	for (const [archiveOperationId, restoreRoots] of [...rootsByOperationId].toSorted((a, b) =>
		a[1][0]!.treePath < b[1][0]!.treePath ? -1 : a[1][0]!.treePath > b[1][0]!.treePath ? 1 : 0,
	)) {
		const started = await files_archive_runs_db_start(ctx, {
			kind: "restore",
			force: args.force ?? false,
			userAuth: args.userAuth,
			membership,
			credentialId: args.credentialId,
			plugin: args.plugin,
			pluginCheck,
			archiveOperationId,
			rootNodeIds: [],
			restoreRoots,
			refusedNodes: [],
			isFast: false,
			treePaths: restoreRoots.map((root) => root.treePath),
			budget,
			previousRunId: previousJob?.runId ?? null,
			applyToRemaining: args.applyToRemaining,
		});
		if (started._nay) {
			refusals.push({ archiveOperationId, nay: started._nay });
			// A job that stopped partway keeps what it restored, so list it too. The caller can read what it did.
			if (started._nay.data && "runId" in started._nay.data) {
				jobs.push(started._nay.data);
				// It may still hold its op while it gives Trash entries, so the next job waits for it.
				if (!started._nay.data.isDone) previousJob = started._nay.data;
			}
			if (args.stopAtRefusal) break;
			continue;
		}
		if (!started._yay) continue;
		jobs.push(started._yay);
		// A job that already ended deleted its op, so the next job has nothing to wait for. It may still
		// exist, to list items kept archived or for an API retry.
		if (!started._yay.isDone) previousJob = started._yay;
	}

	return { jobs, refusals, parentRefusals };
}
// #endregion archive nodes

export const get_authorized_by_path = query({
	args: { membershipId: v.id("organizations_workspaces_users"), path: v.string() },
	returns: v.union(
		v.object({
			nodeId: v.id("files_nodes"),
			name: v.string(),
			kind: doc(app_convex_schema, "files_nodes").fields.kind,
			assetId: doc(app_convex_schema, "files_nodes").fields.assetId,
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			throw convex_error({ message: "Unauthenticated" });
		}
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return null;
		}

		const fileNode = await files_db_get_visible_node_by_path(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			path: args.path,
		});

		if (!fileNode) {
			return null;
		}

		// A link that uses a path opens the same nodes as a link that uses `?nodeId=`, so it gets the
		// same check on the node. Otherwise a shared path URL would give out a node id that
		// `get_file_node_for_membership` would then refuse to open.
		const authorized = await access_control_db_authorize_membership(ctx, {
			userAuth,
			membership,
			permission: "content.read",
			fileNode,
		});
		if (authorized._nay) {
			return null;
		}

		return {
			nodeId: fileNode._id,
			name: fileNode.name,
			kind: fileNode.kind,
			assetId: fileNode.assetId,
		};
	},
});

// #region list

const subtree_key_validator = v.object({
	value: v.string(),
	createdAt: v.number(),
	nodeId: v.string(),
});

const list_root_validator = v.object({
	nodeId: v.union(v.id("files_nodes"), v.null()),
	treePath: v.string(),
	scopeNodeId: v.union(v.id("files_nodes"), v.null()),
});

// The public action reads each range in a separate query. A frame checked by an earlier query
// may now be under a locked ancestor, even when its own grant is still valid.
async function check_list_root(
	ctx: QueryCtx,
	args: Pick<Doc<"files_nodes">, "organizationId" | "workspaceId"> & {
		subject: access_control_Subject;
		listRoot?: Infer<typeof list_root_validator>;
		frame?: Infer<typeof files_tree_walk_frame_validator>;
	},
) {
	const start = args.listRoot;
	if (!start) return;
	const checker = access_control_create_file_checker(ctx, args);
	const volume = files_db_resolve_scope(ctx, args.workspaceId).kind === "volume";
	if (start.nodeId) {
		const root = await files_saved_placement_db_get_node(ctx.db, start.nodeId);
		if (
			!root ||
			root.organizationId !== args.organizationId ||
			root.workspaceId !== args.workspaceId ||
			root.archiveOperationId !== null ||
			root.treePath !== start.treePath ||
			root.kind !== "folder" ||
			root.restrictedScopeNodeId !== start.scopeNodeId ||
			(!volume && !(await checker.can(root, "content.read")))
		)
			throw convex_invalid_cursor_error("The listed folder changed.");
	} else if (!volume && !(await checker.can(null, "content.read")))
		throw convex_invalid_cursor_error("The listed folder changed.");
	if (args.frame)
		await files_tree_walk_check_frame(
			{
				get_node: (id) => files_saved_placement_db_get_node(ctx.db, id),
				can: async (node) => volume || (await checker.can(node, "content.read")),
				start,
			},
			args.frame,
		);
}

export const list_subtree = internalQuery({
	args: {
		listRoot: v.optional(list_root_validator),
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
		workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
		/** Who is looking. Required so a new caller cannot forget it and walk into a restricted folder. */
		visibilityUserId: v.id("users"),
		/** Who the access checks act as. `visibilityUserId` only picks personal rows and drafts. */
		subject: access_control_subject_validator,
		folderPath: v.string(),
		numItems: v.number(),
		cursor: paginationOptsValidator.fields.cursor,
		savedStream: v.optional(files_saved_stream_validator),
		seek: v.optional(
			v.object({
				lowerKey: v.union(subtree_key_validator, v.null()),
				upperKey: v.union(subtree_key_validator, v.null()),
				phase: v.number(),
			}),
		),
		order: v.optional(v.union(v.literal("asc"), v.literal("desc"))),
		kind: v.optional(doc(app_convex_schema, "files_nodes").fields.kind),
		lowercaseExtension: v.optional(v.string()),
		/** One `contentTypePrefixes` value of the public files list, like `image/` or `image/png`. */
		contentTypePrefix: v.optional(v.string()),
		minDepth: v.optional(v.number()),
		maxDepth: v.optional(v.number()),
		/**
		 * Direct children only: also return the children the subject cannot open, with their ids in
		 * `lockedIds`, so a folder list shows them locked. A recursive list still leaves them out.
		 */
		withLocked: v.optional(v.literal(true)),
		/**
		 * Recursive only: one page of one area of the walk (`server/files-tree-walk.ts`), in the frame's
		 * range. Rows a scope job has not reached yet come back with their ids in `lockedIds` when the
		 * subject cannot open them. Without it a recursive read pages the open area only: volumes and
		 * mounts have no other.
		 */
		frame: v.optional(files_tree_walk_frame_validator),
	},
	returns: v.object({
		...paginationResultValidator(doc(app_convex_schema, "files_nodes")).fields,
		frontier: v.optional(v.union(subtree_key_validator, v.null())),
		phaseCount: v.optional(v.number()),
		lockedIds: v.optional(v.array(v.id("files_nodes"))),
	}),
	handler: async (ctx, args) => {
		const authorized = await files_db_authorize_file_read(ctx, { ...args, userId: args.visibilityUserId });
		if (authorized._nay) {
			if (args.listRoot) throw convex_invalid_cursor_error("The listed folder is no longer accessible.");
			return { page: [], continueCursor: args.cursor ?? "", isDone: true };
		}
		const scope = files_db_resolve_scope(ctx, args.workspaceId);
		const saved = await files_saved_stream_db_create(ctx.db, args, args.savedStream);
		await check_list_root(ctx, args);
		const lowercaseExtension = args.lowercaseExtension;
		const kind = args.kind;
		const contentTypeMatch =
			args.contentTypePrefix === undefined ? null : files_parse_content_type_prefix(args.contentTypePrefix);
		// The type indexes cover the whole subtree only. The public route refuses the other shapes first.
		if (
			args.contentTypePrefix !== undefined &&
			(contentTypeMatch === null || lowercaseExtension != null || args.maxDepth !== undefined)
		)
			throw convex_error({
				message: "list_subtree takes one content type family or exact type, on a whole subtree, without an extension.",
			});

		if ((lowercaseExtension != null || contentTypeMatch !== null) && kind === "folder") {
			return { page: [], continueCursor: args.cursor ?? "", isDone: true };
		}

		const normalizedPath = server_path_normalize(args.folderPath);
		const lowerBound = files_derive_tree_path_for_file_node(normalizedPath, "folder");
		const upperBound = path_tree_prefix_upper_bound(lowerBound);

		// Depth has three shapes, each one index range: the root row only (`maxDepth: 0`), the root row
		// plus direct children (`maxDepth: 1`, parent index), or the whole subtree. `minDepth: 1`
		// leaves the root row out. A depth filter on the subtree range would read every row under the
		// folder to find the few at one depth, so other depths are refused. Bash callers map their
		// depths with `map_find_depth` in `server/bash-find-command.ts`.
		const minDepth = args.minDepth ?? 0;
		if (
			(minDepth !== 0 && minDepth !== 1) ||
			(args.maxDepth !== undefined && args.maxDepth !== 0 && args.maxDepth !== 1) ||
			minDepth > (args.maxDepth ?? 1)
		)
			throw convex_error({
				message: "list_subtree takes minDepth 0 or 1, and maxDepth 0, 1 or none (the whole subtree).",
			});
		const directChildren = args.maxDepth !== undefined;
		const withRoot = minDepth === 0;

		let rootNode: Doc<"files_nodes"> | null = null;
		if (directChildren && normalizedPath !== "/") {
			rootNode = await files_db_get_visible_node_by_path(ctx, { ...args, path: normalizedPath });
			if (rootNode?.kind !== "folder") return { page: [], continueCursor: args.cursor ?? "", isDone: true };
		}
		const parentId = rootNode?._id ?? files_ROOT_ID;
		// The root row only when it matches the filter. The workspace root has no row.
		const rootRow =
			withRoot && rootNode !== null && (kind === undefined || kind === "folder") && lowercaseExtension === undefined
				? rootNode
				: null;
		const filter_readable = async (nodes: Doc<"files_nodes">[]) =>
			scope.kind === "volume"
				? nodes
				: await access_control_db_filter_readable_file_nodes(ctx, {
						organizationId: args.organizationId,
						workspaceId: args.workspaceId,
						subject: args.subject,
						nodes,
					});

		if (args.maxDepth === 0) {
			return {
				page: rootRow && args.cursor === null ? await filter_readable([rootRow]) : [],
				continueCursor: "",
				isDone: true,
			};
		}

		const seek = args.seek;
		if (seek && (withRoot || !Number.isInteger(seek.phase) || seek.phase < 0)) {
			throw convex_invalid_cursor_error("Invalid saved list seek.");
		}
		if (args.frame && (directChildren || seek || args.cursor !== null || args.order === "desc"))
			throw convex_error({ message: "A walk frame reads a whole subtree in path order, from its own start." });
		const frameRange = args.frame
			? files_tree_walk_phase(
					args.frame,
					args.savedStream?.kind === "cohort" ? ["nodeCreationTime", "nodeId"] : ["_creationTime", "_id"],
				)
			: null;
		for (const key of [seek?.lowerKey, seek?.upperKey]) {
			if (
				key &&
				!directChildren &&
				(compareValues(key.value, lowerBound) <= 0 || compareValues(key.value, upperBound) >= 0)
			) {
				throw convex_invalid_cursor_error("The saved list key is outside its folder.");
			}
		}
		const phases = files_index_range_phases({
			fields: [
				directChildren ? "name" : "treePath",
				...(args.savedStream?.kind === "cohort" ? ["nodeCreationTime", "nodeId"] : ["_creationTime", "_id"]),
			],
			order: args.order ?? "asc",
			start: seek?.lowerKey
				? [seek.lowerKey.value, seek.lowerKey.createdAt, seek.lowerKey.nodeId]
				: directChildren
					? []
					: [lowerBound],
			end: seek?.upperKey
				? [seek.upperKey.value, seek.upperKey.createdAt, seek.upperKey.nodeId]
				: directChildren
					? []
					: [upperBound],
			startInclusive: seek?.lowerKey ? false : withRoot,
			endInclusive: false,
		});
		const phase = frameRange ? frameRange.bounds : phases[seek?.phase ?? 0];
		const phaseCount = frameRange ? frameRange.phaseCount : phases.length;
		if (!phase) return { page: [], continueCursor: "", isDone: true, phaseCount, frontier: null };
		const range = (q: IndexRange) => files_index_range_apply(q, phase);
		const scopeNodeId = args.frame?.scopeNodeId ?? null;
		const query = (
			directChildren
				? lowercaseExtension != null
					? saved.queries.by_parent_archive_kind_ext_name((q) =>
							range(
								q
									.eq("parentId", parentId)
									.eq("archiveOperationId", null)
									.eq("kind", "file")
									.eq("lowercaseExtension", lowercaseExtension),
							),
						)
					: kind == null
						? saved.queries.by_parent_archive_name((q) =>
								range(q.eq("parentId", parentId).eq("archiveOperationId", null)),
							)
						: saved.queries.by_parent_archive_kind_name((q) =>
								range(q.eq("parentId", parentId).eq("archiveOperationId", null).eq("kind", kind)),
							)
				: lowercaseExtension != null
					? saved.queries.by_scope_archive_kind_ext_tree((q) =>
							range(
								q
									.eq("restrictedScopeNodeId", scopeNodeId)
									.eq("archiveOperationId", null)
									.eq("kind", "file")
									.eq("lowercaseExtension", lowercaseExtension),
							),
						)
					: contentTypeMatch?.field === "contentTypeFamily"
						? saved.queries.by_scope_archive_family_tree((q) =>
								range(
									q
										.eq("restrictedScopeNodeId", scopeNodeId)
										.eq("archiveOperationId", null)
										.eq("contentTypeFamily", contentTypeMatch.value),
								),
							)
						: contentTypeMatch?.field === "contentTypeEssence"
							? saved.queries.by_scope_archive_essence_tree((q) =>
									range(
										q
											.eq("restrictedScopeNodeId", scopeNodeId)
											.eq("archiveOperationId", null)
											.eq("contentTypeEssence", contentTypeMatch.value),
									),
								)
							: kind == null
								? saved.queries.by_scope_archive_tree((q) =>
										range(q.eq("restrictedScopeNodeId", scopeNodeId).eq("archiveOperationId", null)),
									)
								: saved.queries.by_scope_archive_kind_tree((q) =>
										range(q.eq("restrictedScopeNodeId", scopeNodeId).eq("archiveOperationId", null).eq("kind", kind)),
									)
		).order(args.order ?? "asc");

		// The first page of direct children starts with the root row (the last page, in desc order). With
		// `numItems` 1 that page holds the root row and one child: a page of only the root row would need
		// a cursor for the start of the children, and Convex has no such cursor.
		const rootFirst = directChildren && rootRow !== null && args.cursor === null && args.order !== "desc";
		const result = await query.paginate({
			cursor: args.cursor,
			numItems: rootFirst ? Math.max(1, args.numItems - 1) : args.numItems,
		});
		const rootLast = directChildren && rootRow !== null && result.isDone && args.order === "desc";
		const nodes = [
			...(rootFirst && rootRow ? [rootRow] : []),
			...(await saved.read_nodes(result.page)),
			...(rootLast && rootRow ? [rootRow] : []),
		];

		// Without `withLocked`, the access check can make a page shorter. The cursor still walks the whole
		// subtree; only the page size varies.
		// The frontier is read before the access check, so it can be a doc the caller cannot open. It must
		// never reach a caller as plain text: `files_saved_list_page` seals it inside the public cursor.
		const last = result.page.at(-1);
		const frontier = last
			? {
					value: directChildren ? last.name : last.treePath,
					createdAt: "nodeId" in last ? last.nodeCreationTime : last._creationTime,
					nodeId: "nodeId" in last ? last.nodeId : last._id,
				}
			: null;
		const readable = await filter_readable(nodes);
		if (args.frame) {
			const withLocked =
				scope.kind === "volume" || (await walk_frame_lists_locked(ctx, { ...args, frame: args.frame }));
			return {
				...result,
				page: withLocked ? nodes : readable,
				lockedIds: withLocked ? nodes.filter((node) => !readable.includes(node)).map((node) => node._id) : [],
				frontier,
				phaseCount,
			};
		}
		// A folder list never drops a child of a readable folder: the caller sees it locked. Check the
		// folder here, in this query: the caller looked it up in another one, and access may have changed
		// since. A caller who cannot open it (also the workspace root, for a guest with one shared folder)
		// gets only the children they can open.
		if (
			args.withLocked &&
			directChildren &&
			(scope.kind === "volume" ||
				(await access_control_db_can_act_on_file_node(ctx, {
					...args,
					fileNode: rootNode,
					permission: "content.read",
				})))
		)
			return {
				...result,
				page: nodes,
				lockedIds: nodes.filter((node) => !readable.includes(node)).map((node) => node._id),
				frontier,
				...(seek ? { phaseCount: phases.length } : {}),
			};
		return {
			...result,
			page: readable,
			frontier,
			...(seek ? { phaseCount: phases.length } : {}),
		};
	},
});

export type files_nodes_list_subtree_Result =
	typeof list_subtree extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

const walk_read_args = {
	agentSource: v.optional(ai_chat_workspaces_source_validator),
	organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
	workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
	visibilityUserId: v.id("users"),
	subject: access_control_subject_validator,
};

/**
 * Whether a walk frame lists the items the subject cannot open, as locked. Locked items show only when
 * the folder that holds them is readable. Every frame root is, except the workspace root: a guest with
 * one shared folder, or an account with no grant, cannot open it, so that frame lists only what they
 * can open (like the folder list of the root).
 */
async function walk_frame_lists_locked(
	ctx: QueryCtx,
	args: Pick<Doc<"files_nodes">, "organizationId" | "workspaceId"> & {
		subject: access_control_Subject;
		frame: { treePath: string };
	},
) {
	return (
		args.frame.treePath !== "/" ||
		(await access_control_db_can_act_on_file_node(ctx, { ...args, fileNode: null, permission: "content.read" }))
	);
}

/**
 * One page of a walk frame's boundaries (`server/files-tree-walk.ts`): the restricted roots directly
 * inside its area, each with its status for the subject. `matches` says whether the node matches the
 * list's filter, so a locked one is listed.
 */
export const list_subtree_boundaries = internalQuery({
	args: {
		...walk_read_args,
		listRoot: v.optional(list_root_validator),
		savedStream: v.optional(files_saved_stream_validator),
		frame: files_tree_walk_frame_validator,
		numItems: v.number(),
		kind: v.optional(doc(app_convex_schema, "files_nodes").fields.kind),
		lowercaseExtension: v.optional(v.string()),
		contentTypePrefixes: v.optional(v.array(v.string())),
	},
	returns: v.object({
		page: v.array(
			v.object({
				node: doc(app_convex_schema, "files_nodes"),
				status: files_tree_walk_boundary_status_validator,
				matches: v.boolean(),
			}),
		),
		frontier: v.union(v.array(v.any()), v.null()),
		phaseCount: v.number(),
		isDone: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const authorized = await files_db_authorize_file_read(ctx, { ...args, userId: args.visibilityUserId });
		if (authorized._nay) {
			if (args.listRoot) throw convex_invalid_cursor_error("The listed folder is no longer accessible.");
			return { page: [], frontier: null, phaseCount: 0, isDone: true };
		}
		const saved = await files_saved_stream_db_create(ctx.db, args, args.savedStream);
		await check_list_root(ctx, args);
		const checker = access_control_create_file_checker(ctx, args);
		const result = await files_tree_walk_db_boundaries({
			saved,
			frame: args.frame,
			numItems: args.numItems,
			can: (node) => checker.can(node, "content.read"),
		});
		const types = args.contentTypePrefixes?.map((prefix) => files_parse_content_type_prefix(prefix));
		const withLocked = await walk_frame_lists_locked(ctx, args);
		return {
			...result,
			// The walk does not enter a locked one either way, so leaving it out only drops its row.
			page: result.page
				.filter(({ status }) => withLocked || status === "readable" || status === "former_readable")
				.map(({ node, status }) => ({
					node,
					status,
					matches:
						(args.kind === undefined || node.kind === args.kind) &&
						(args.lowercaseExtension === undefined ||
							(node.kind === "file" && node.lowercaseExtension === args.lowercaseExtension)) &&
						(types === undefined || types.some((type) => type !== null && node[type.field] === type.value)),
				})),
		};
	},
});

/**
 * The walk frames above a cursor's top frame (`files_tree_walk_db_resolve_stack`), in the view of
 * `savedStream`, where the frames came from. Null when the chain changed.
 */
export const resolve_walk_stack = internalQuery({
	args: {
		...walk_read_args,
		savedStream: v.optional(files_saved_stream_validator),
		start: v.object({ scopeNodeId: v.union(v.id("files_nodes"), v.null()), treePath: v.string() }),
		top: v.object({ nodeId: v.id("files_nodes"), treePath: v.string() }),
	},
	returns: files_tree_walk_stack_validator,
	handler: async (ctx, args) => {
		const authorized = await files_db_authorize_file_read(ctx, { ...args, userId: args.visibilityUserId });
		if (authorized._nay) return null;
		const saved = await files_saved_stream_db_create(ctx.db, args, args.savedStream);
		const checker = access_control_create_file_checker(ctx, args);
		return await files_tree_walk_db_resolve_stack({
			get_node: (nodeId) => files_saved_placement_db_get_node(ctx.db, nodeId, saved.tag),
			can: (node) => checker.can(node, "content.read"),
			start: args.start,
			top: args.top,
		});
	},
});

// #endregion list

export const search_paths = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
		workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
		/** Who is looking. Required so a new caller cannot forget it and match a restricted path. */
		visibilityUserId: v.id("users"),
		/** Who the access checks act as. `visibilityUserId` only picks personal rows and drafts. */
		subject: access_control_subject_validator,
		pathQuery: v.string(),
		numItems: v.number(),
		cursor: paginationOptsValidator.fields.cursor,
		kind: v.optional(v.union(v.literal("folder"), v.literal("file"))),
		parentId: v.optional(v.union(v.id("files_nodes"), v.literal(files_ROOT_ID))),
		pathPrefix: v.optional(v.string()),
		minPathDepth: v.optional(v.number()),
	},
	returns: v.object({
		items: v.array(
			v.object({
				path: v.string(),
				kind: v.union(v.literal("folder"), v.literal("file")),
				updatedAt: v.number(),
				contentByteSize: doc(app_convex_schema, "files_nodes").fields.contentByteSize,
			}),
		),
		continueCursor: v.string(),
		isDone: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const authorized = await files_db_authorize_file_read(ctx, { ...args, userId: args.visibilityUserId });
		if (authorized._nay) return { items: [], continueCursor: args.cursor ?? "", isDone: true };
		const scope = files_db_resolve_scope(ctx, args.workspaceId);
		if (args.parentId != null && args.parentId !== files_ROOT_ID) {
			const parent = await ctx.db.get("files_nodes", args.parentId);
			if (
				!parent ||
				parent.organizationId !== args.organizationId ||
				parent.workspaceId !== args.workspaceId ||
				parent.kind !== "folder"
			) {
				return { items: [], continueCursor: args.cursor ?? "", isDone: true };
			}
		}

		const pathPrefixFilter =
			args.pathPrefix == null || args.pathPrefix === "/"
				? null
				: files_derive_tree_path_for_file_node(args.pathPrefix, "folder");

		let searchQuery = ctx.db.query("files_nodes").withSearchIndex("search_path", (q) => {
			const base = q
				.search("path", args.pathQuery)
				.eq("organizationId", args.organizationId)
				.eq("workspaceId", args.workspaceId)
				.eq("archiveOperationId", null);

			if (args.kind != null && args.parentId != null) {
				return base.eq("kind", args.kind).eq("parentId", args.parentId);
			}
			if (args.kind != null) {
				return base.eq("kind", args.kind);
			}
			if (args.parentId != null) {
				return base.eq("parentId", args.parentId);
			}
			return base;
		});
		// Subtree scope rides a post-index `.filter()` (search filterFields are equality-only, so a
		// prefix range cannot ride the index): numItems counts docs that pass the filter, so pages
		// fill with descendants instead of thinning, and the tree prefix upper bound keeps a
		// sibling-prefix folder like /foo-bar out of a /foo scope.
		if (pathPrefixFilter != null) {
			searchQuery = searchQuery.filter((q) =>
				q.and(
					q.gte(q.field("treePath"), pathPrefixFilter),
					q.lt(q.field("treePath"), path_tree_prefix_upper_bound(pathPrefixFilter)),
				),
			);
		}

		// The depth floor also runs after the search index. It excludes the starting
		// folder for scoped `find -mindepth 1 --path-query ...`.
		if (args.minPathDepth != null) {
			const minPathDepth = args.minPathDepth;
			searchQuery = searchQuery.filter((q) => q.gte(q.field("pathDepth"), minPathDepth));
		}

		const result = await searchQuery.paginate({
			cursor: args.cursor,
			numItems: args.numItems,
		});

		const readable =
			scope.kind === "volume"
				? result.page
				: await access_control_db_filter_readable_file_nodes(ctx, {
						organizationId: args.organizationId,
						workspaceId: args.workspaceId,
						subject: args.subject,
						nodes: result.page,
					});

		return {
			items: readable.map((fileNode) => ({
				path: fileNode.path,
				kind: fileNode.kind,
				updatedAt: fileNode.updatedAt,
				contentByteSize: fileNode.contentByteSize,
			})),
			continueCursor: result.continueCursor,
			isDone: result.isDone,
		};
	},
});

export type files_nodes_search_paths_Result =
	typeof search_paths extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

export const get_file_content_materialization_state = internalQuery({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		nodeId: v.id("files_nodes"),
		/** When set, the node must be readable by this subject. System callers leave it out. */
		subject: v.optional(access_control_subject_validator),
	},
	returns: v.union(file_content_materialization_state_validator, v.null()),
	handler: async (ctx, args) => {
		if (args.subject !== undefined) {
			const node = await files_saved_placement_db_get_node(ctx.db, args.nodeId);
			if (!node) {
				return null;
			}
			const [readable] = await access_control_db_filter_readable_file_nodes(ctx, {
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				subject: args.subject,
				nodes: [node],
			});
			if (!readable) {
				return null;
			}
		}
		return await db_get_file_content_materialization_db_state(ctx, args);
	},
});

export type get_file_content_materialization_state_Result =
	typeof get_file_content_materialization_state extends RegisteredQuery<
		infer _Visibility,
		infer _Args,
		infer ReturnValue
	>
		? Awaited<ReturnValue>
		: never;

export const get_file_content_materialization_header = internalQuery({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		nodeId: v.id("files_nodes"),
		targetSequence: v.number(),
	},
	returns: v.union(file_content_materialization_header_validator, v.null()),
	handler: async (ctx, args) => {
		const header = await db_get_file_content_materialization_header(ctx, args);
		if (!header) {
			return null;
		}

		return {
			...header,
			throughSequence: args.targetSequence,
		};
	},
});

export type get_file_content_materialization_header_Result =
	typeof get_file_content_materialization_header extends RegisteredQuery<
		infer _Visibility,
		infer _Args,
		infer ReturnValue
	>
		? Awaited<ReturnValue>
		: never;

/**
 * Read exactly one update doc inside `(afterSequence, throughSequence]`. One doc is the only
 * safe page size because one allowed doc may itself be 930,000 bytes. The caller passes the
 * frozen `throughSequence` from the materialization header, so a concurrent `S+1` push never
 * changes what this run reads. A gap or duplicate in the sequence order is refused instead of
 * silently skipped: reconstruction from a broken log would commit wrong content.
 */
export const get_file_next_yjs_update = internalQuery({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		nodeId: v.id("files_nodes"),
		expectedLastSequenceId: v.id("files_yjs_docs_last_sequences"),
		expectedLineageGeneration: v.number(),
		afterSequence: v.number(),
		throughSequence: v.number(),
	},
	returns: v.union(
		v.object({ kind: v.literal("row"), row: doc(app_convex_schema, "files_yjs_updates") }),
		v.object({ kind: v.literal("done") }),
		v.object({ kind: v.literal("gap"), expectedSequence: v.number(), foundSequence: v.number() }),
	),
	handler: async (ctx, args) => {
		const node = await files_saved_placement_db_get_node(ctx.db, args.nodeId);
		if (!node || node.organizationId !== args.organizationId || node.workspaceId !== args.workspaceId)
			return { kind: "done" as const };
		const head = await files_saved_placement_db_get_sequence(ctx.db, node);
		if (head?._id !== args.expectedLastSequenceId || head.lineageGeneration !== args.expectedLineageGeneration)
			return { kind: "done" as const };
		const rows: Doc<"files_yjs_updates">[] = [];
		for await (const update of files_saved_content_db_yjs_updates(ctx.db, args)) {
			rows.push(update);
			if (rows.length === 2) break;
		}

		const row = rows[0];
		if (!row) {
			return { kind: "done" as const };
		}
		if (row.sequence !== args.afterSequence + 1) {
			return { kind: "gap" as const, expectedSequence: args.afterSequence + 1, foundSequence: row.sequence };
		}
		if (rows[1] && rows[1].sequence === row.sequence) {
			return { kind: "gap" as const, expectedSequence: row.sequence + 1, foundSequence: rows[1].sequence };
		}

		return { kind: "row" as const, row };
	},
});

export type get_file_next_yjs_update_Result =
	typeof get_file_next_yjs_update extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

// #region read file

// Bound pages by lines and bytes so a complete page fits in a chat tool result.
// Export the line cap for the Bash tool prompt.
export const files_READ_RANGE_MAX_LINES = 500;
const files_READ_RANGE_MAX_BYTES = 64 * 1024;

/**
 * Size bound (UTF-16 code units) for one chunk-range scan. The line-based stop conditions bound
 * ordinary files, but every piece of a mid-line-split long line carries the same line number, so
 * a single huge line would otherwise be collected whole into one query result. A scan that trips
 * this bound reports "not usable" and the caller falls back to its byte-window read.
 */
const files_READ_RANGE_MAX_SCAN_CHARS = 256_000;
// A single very long line (legitimately minified content, or a deliberate attempt to bypass
// line-based limits) is truncated for display at this many characters, with a marker, so one
// line cannot dominate the bounded output. Generous enough not to clip normal prose lines.
const files_READ_MAX_LINE_CHARS = 8000;

/**
 * Truncate one display line that is pathologically long, appending a clear marker so the
 * agent understands the line continues (rather than being silently cut). Returns the line
 * unchanged when it is within the cap.
 */
function files_truncate_long_display_line(line: string) {
	if (line.length <= files_READ_MAX_LINE_CHARS) {
		return line;
	}
	return `${text_head(line, files_READ_MAX_LINE_CHARS)} …[line truncated to ${files_READ_MAX_LINE_CHARS} chars — the full line is ${line.length}+ chars]`;
}

/**
 * Returns lines [`startLine`, `startLine`+`maxLines`) of `content` (1-based, each line with
 * its trailing newline), plus how many lines were returned and whether more lines follow
 * within `content`. `content` may be a leading window of a larger file. Over-long lines are
 * truncated for display (with a marker) so a single huge line cannot flood the output.
 */
export function files_line_range_from_text(args: { content: string; startLine: number; maxLines: number }) {
	const { content, startLine, maxLines } = args;

	if (maxLines <= 0 || content.length === 0) {
		return { content: "", linesReturned: 0, moreLines: false };
	}
	const hasTrailingNewline = content.endsWith("\n");
	const split = content.split("\n");
	// A trailing newline yields an empty final element that is not a real line; drop it.
	const lines = hasTrailingNewline ? split.slice(0, -1) : split;
	const start = Math.max(0, startLine - 1);
	const slice: string[] = [];
	let bytes = 0;
	for (const line of lines.slice(start, start + maxLines)) {
		const displayed = files_truncate_long_display_line(line);
		const lineBytes = files_get_utf8_byte_size(displayed) + 1;
		if (bytes + lineBytes > files_READ_RANGE_MAX_BYTES) break;
		slice.push(displayed);
		bytes += lineBytes;
	}
	const moreLines = start + slice.length < lines.length;
	const out = slice.length > 0 ? `${slice.join("\n")}\n` : "";
	return { content: out, linesReturned: slice.length, moreLines };
}

/** Returns the last `maxLines` lines of `content` (over-long lines truncated for display). */
export function files_tail_lines_from_text(content: string, maxLines: number) {
	if (maxLines <= 0 || content.length === 0) {
		return { content: "", moreAbove: false };
	}
	const hasTrailingNewline = content.endsWith("\n");
	const split = content.split("\n");
	const lines = hasTrailingNewline ? split.slice(0, -1) : split;
	const slice: string[] = [];
	let bytes = 0;
	for (let index = lines.length - 1; index >= Math.max(0, lines.length - maxLines); index--) {
		const displayed = files_truncate_long_display_line(lines[index]);
		const lineBytes = files_get_utf8_byte_size(displayed) + 1;
		if (bytes + lineBytes > files_READ_RANGE_MAX_BYTES) break;
		slice.push(displayed);
		bytes += lineBytes;
	}
	slice.reverse();
	// `moreAbove` is true when the file (or this window) holds lines before the returned tail, so a
	// `tail` view can honestly signal it is partial rather than implying it shows the whole file.
	return { content: slice.length > 0 ? `${slice.join("\n")}\n` : "", moreAbove: lines.length > slice.length };
}

/**
 * Resolve the committed-chunk read target for a path, or null when the chunk fast path must NOT
 * be used: a pending user overlay (not yet committed), a stale snapshot (latest edits not yet
 * committed — chunks would disagree with `cat`), an explicit pendingUpdateId (caller wants a
 * pending view), or a non-file / non-editable node. `byteSize` is the committed content byte size.
 */
async function db_resolve_committed_chunk_source(
	ctx: QueryCtx,
	args: {
		organizationId: Doc<"files_nodes">["organizationId"];
		workspaceId: Doc<"files_nodes">["workspaceId"];
		userId: Id<"users">;
		path: string;
		pendingUpdateId?: Id<"files_pending_updates">;
		overlayUserId?: Id<"users">;
	},
): Promise<{
	nodeId: Id<"files_nodes">;
	byteSize: number;
	counts: { lineCount: number; wordCount: number; charCount: number } | null;
} | null> {
	// An explicit pending view is requested → committed chunks are not what the caller wants.
	if (args.pendingUpdateId || args.path === "/") return null;
	const scope = files_db_resolve_scope(ctx, args.workspaceId);

	let fileNode: Doc<"files_nodes"> | null;
	if (
		args.overlayUserId &&
		!organizations_is_global_organization_id(args.organizationId) &&
		scope.kind === "workspace"
	) {
		if (args.overlayUserId !== args.userId) return null;
		const reader = await files_visible_db_create_reader(ctx, {
			organizationId: args.organizationId,
			workspaceId: scope.workspaceId,
			userId: args.userId,
			readLimit: 2048,
		});
		const entry = await reader.resolvePath(args.path);
		if (reader.exhausted) throw convex_error({ message: "File path lookup exceeded its read limit." });
		fileNode = entry?.kind === "saved" ? entry.node : null;
	} else {
		fileNode = await files_db_get_visible_node_by_path(ctx, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			path: args.path,
		});
	}
	if (fileNode == null) return null;
	if (fileNode.kind !== "file") return null;

	// This reader hands out no text, but `wc` reports exact line, word and byte counts, which is
	// plenty to learn from a file somebody was not given.
	const readable =
		scope.kind === "volume" ||
		(await access_control_db_can_act_on_file_node(ctx, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			subject: { kind: "user", userId: args.userId, plugin: null },
			fileNode,
			permission: "content.read",
		}));
	if (!readable) return null;

	// Exact wc counts from the linked file_stats doc (read O(1) by id — the back-ref the node holds).
	// null when unlinked (old file not yet migrated) or flagged unprocessable (-1), so the stats
	// query falls back to the windowed estimate. Shared by both scopes.
	const resolve_counts = async () => {
		const stats = fileNode.statsId ? await ctx.db.get("file_stats", fileNode.statsId) : null;
		return stats && stats.lineCount >= 0 && stats.wordCount >= 0 && stats.charCount >= 0
			? { lineCount: stats.lineCount, wordCount: stats.wordCount, charCount: stats.charCount }
			: null;
	};

	// External (reserved) scope: no Yjs/pending/materialization. Committed chunks are addressed by
	// node id alone; byte size comes from the linked R2 content asset.
	if (organizations_is_global_organization_id(args.organizationId) || scope.kind !== "workspace") {
		const asset = fileNode.assetId ? await ctx.db.get("files_r2_assets", fileNode.assetId) : null;
		const byteSize =
			asset &&
			asset.organizationId === args.organizationId &&
			asset.workspaceId === args.workspaceId &&
			asset.kind === "content"
				? asset.size
				: 0;
		return { nodeId: fileNode._id, byteSize, counts: await resolve_counts() };
	}

	if (!files_node_has_editable_text_content(fileNode)) return null;

	// Tenant scope (the guards above narrowed both ids): bind them so the narrowing reaches the
	// `withIndex` callback — TS drops property narrowing at closure boundaries.
	const organizationId = args.organizationId;
	const workspaceId = scope.workspaceId;

	// Saved counts do not describe the user's draft, even after Save or Restore changes the file.
	// A move-only doc has no text of its own and can still use saved counts.
	const pendingSource = await ctx.db
		.query("files_pending_updates")
		.withIndex("by_organization_workspace_user_target", (q) =>
			q
				.eq("organizationId", organizationId)
				.eq("workspaceId", workspaceId)
				.eq("userId", args.userId)
				.eq("target.kind", "saved")
				.eq("target.id", fileNode._id),
		)
		.first();
	const pendingUpdate = pendingSource ? await files_saved_placement_db_get_proposal(ctx.db, pendingSource._id) : null;
	if (pendingUpdate != null && files_pending_update_has_pending_chunks(pendingUpdate)) {
		return null;
	}

	if (!files_node_has_editable_yjs_state(fileNode)) {
		// A non-collaborative file has no Yjs document and so no materialization state. Its
		// committed chunks are always current, and its byte size comes from the linked content
		// asset, the same way the reserved scope above reads it. Do not check the asset kind:
		// `node.assetId` always holds the file's current bytes but the kind varies, as
		// `db_get_file_content_materialization_header` explains.
		const asset = await ctx.db.get("files_r2_assets", fileNode.assetId);
		const byteSize =
			asset && asset.organizationId === args.organizationId && asset.workspaceId === args.workspaceId ? asset.size : 0;
		return { nodeId: fileNode._id, byteSize, counts: await resolve_counts() };
	}

	const materializationState = await db_get_file_content_materialization_db_state(ctx, {
		organizationId,
		workspaceId,
		nodeId: fileNode._id,
	});
	if (!materializationState) return null;
	// Stale: edits exist beyond the materialized snapshot, so chunks are behind the committed view.
	if (materializationState.yjsLastSequenceDoc.lastSequence > materializationState.yjsSnapshotDoc.sequence) return null;

	return {
		nodeId: fileNode._id,
		byteSize: materializationState.asset.size,
		counts: await resolve_counts(),
	};
}

/**
 * Concatenate chunks (given in ascending chunkIndex order) into the exact source substring they
 * span. Returns null if the chunks are not contiguous (each startIndex must equal the previous
 * endIndex) — a safety check so a materialization anomaly falls back rather than returning text
 * with a hidden gap.
 */
export function files_merge_contiguous_chunks(
	chunks: Array<{ startIndex: number; endIndex: number; textChunk: string }>,
): string | null {
	let out = "";
	let prevEnd: number | null = null;
	for (const chunk of chunks) {
		if (prevEnd !== null && chunk.startIndex !== prevEnd) return null;
		out += chunk.textChunk;
		prevEnd = chunk.endIndex;
	}
	return out;
}

export async function files_read_prefix_from_ordered_chunks(
	chunks: AsyncIterable<{ startIndex: number; endIndex: number; textChunk: string }>,
	maxBytes: number,
) {
	let content = "";
	let endIndex = 0;
	let hasChunks = false;
	for await (const chunk of chunks) {
		hasChunks = true;
		if (chunk.startIndex !== endIndex) return null;
		content += chunk.textChunk;
		endIndex = chunk.endIndex;
		const bytes = new TextEncoder().encode(content);
		if (bytes.byteLength > maxBytes) {
			// Streaming decode drops an unfinished UTF-8 character at the byte boundary.
			return {
				hasChunks,
				content: new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true }),
				moreLines: true,
			};
		}
	}
	return { hasChunks, content, moreLines: false };
}

/**
 * Read a forward line window from chunks that are already ordered by their line range.
 *
 * The caller chooses the source query: pending update chunks or committed snapshot chunks.
 * This helper only keeps the chunks that overlap the requested lines, verifies they form
 * one contiguous text span, and then slices the merged text with the same line helper used
 * by action fallbacks.
 */
export async function files_read_forward_line_range_from_ordered_chunks(
	chunks: AsyncIterable<{
		startIndex: number;
		endIndex: number;
		lineStart: number;
		lineEnd: number;
		textChunk: string;
	}>,
	args: { startLine: number; maxLines: number; onScanLimit?: () => void },
) {
	const startLine = Math.max(1, Math.trunc(args.startLine));
	const maxLines = Math.max(1, Math.min(files_READ_RANGE_MAX_LINES, Math.trunc(args.maxLines)));
	const endLine = startLine + maxLines - 1;
	const overlapping: Array<{
		startIndex: number;
		endIndex: number;
		lineStart: number;
		lineEnd: number;
		textChunk: string;
	}> = [];
	let hasChunks = false;
	let sawBeyond = false;
	let stoppedForSize = false;
	let overlappingLength = 0;

	for await (const chunk of chunks) {
		hasChunks = true;

		// The index may start before the requested line when the first returned
		// chunk spans across it. Skip anything that still ends too early.
		if (chunk.lineEnd < startLine) {
			continue;
		}

		// Once a chunk starts after the requested window, every later ordered
		// chunk is also beyond it. Stop so line reads do not scan the whole file.
		if (chunk.lineStart > endLine) {
			sawBeyond = true;
			break;
		}

		// Bound the scan by size as well as by lines. Every piece of a mid-line-split long line
		// reports that one line's number, so the line-based stop above can never fire inside it
		// and `head -n 5 huge.json` would otherwise buffer every chunk of the file into one
		// query. Give up instead; the caller falls back to its bounded byte-window read.
		// `trash cat` has no byte-window fallback. The callback lets it show its own long-line error.
		overlappingLength += chunk.textChunk.length;
		if (overlappingLength > files_READ_RANGE_MAX_SCAN_CHARS) {
			args.onScanLimit?.();
			return null;
		}
		overlapping.push(chunk);
		if (overlappingLength >= files_READ_RANGE_MAX_BYTES && chunk.lineEnd > startLine) {
			stoppedForSize = true;
			break;
		}
	}

	if (overlapping.length === 0) {
		return { hasChunks, content: "", moreLines: sawBeyond };
	}

	let merged = files_merge_contiguous_chunks(overlapping);
	if (merged == null) return null;
	// A size-limited scan may end inside a line. Leave that line for the next page.
	if (stoppedForSize && !merged.endsWith("\n")) {
		merged = merged.slice(0, merged.lastIndexOf("\n") + 1);
	}
	const baseLine = overlapping[0]!.lineStart;
	// The merged text begins at baseLine, so translate the document line number
	// into the merged-string line number before slicing.
	const range = files_line_range_from_text({ content: merged, startLine: startLine - baseLine + 1, maxLines });
	return { hasChunks, content: range.content, moreLines: range.moreLines || sawBeyond || stoppedForSize };
}

/**
 * Read a line range (or the trailing lines) of committed, up-to-date content directly from
 * materialized chunks. Returns { usable: false } when the content is not committed-current (the
 * action then falls back to the in-memory / windowed path). For a forward range it seeks the
 * chunks overlapping [startLine, startLine+maxLines) via the lineEnd index; for `fromEnd` it walks
 * chunks from the end until it has enough trailing lines. Works at any depth — no byte window.
 */
export const read_committed_file_chunks_line_range = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
		workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
		userId: v.id("users"),
		path: v.string(),
		startLine: v.number(),
		maxLines: v.number(),
		fromEnd: v.boolean(),
		pendingUpdateId: v.optional(v.id("files_pending_updates")),
		/** When set, resolve `path` through this user's pending path overlay (their pending moves). */
		overlayUserId: v.optional(v.id("users")),
	},
	returns: v.union(
		v.object({ usable: v.literal(false) }),
		v.object({
			usable: v.literal(true),
			nodeId: v.id("files_nodes"),
			content: v.string(),
			moreLines: v.boolean(),
		}),
	),
	handler: async (ctx, args) => {
		const authorized = await files_db_authorize_file_read(ctx, args);
		if (authorized._nay) return { usable: false as const };
		const source = await db_resolve_committed_chunk_source(ctx, args);
		if (!source) return { usable: false as const };
		const maxLines = Math.max(1, Math.min(files_READ_RANGE_MAX_LINES, Math.trunc(args.maxLines)));

		if (args.fromEnd) {
			const scope = { ...args, nodeId: source.nodeId, pendingUpdateId: undefined, startLine: undefined };
			const { value: last } = await files_saved_content_db_text_headers(ctx.db, { ...scope, order: "desc" }).next();
			if (!last) {
				if (source.byteSize > 0) return { usable: false as const };
				return { usable: true as const, nodeId: source.nodeId, content: "", moreLines: false };
			}
			// Seek to the first requested line. Its first character may be in an earlier page.
			const startLine = Math.max(1, last.lineEnd - maxLines + 1);
			const tailChunks = [];
			let length = 0;
			for await (const chunk of files_saved_content_db_text_chunks(ctx.db, { ...scope, startLine })) {
				length += chunk.textChunk.length;
				if (length > files_READ_RANGE_MAX_SCAN_CHARS) return { usable: false as const };
				tailChunks.push(chunk);
			}
			const merged = files_merge_contiguous_chunks(tailChunks);
			if (merged === null) return { usable: false as const };
			const tail = files_tail_lines_from_text(merged, maxLines);
			return {
				usable: true as const,
				nodeId: source.nodeId,
				content: tail.content,
				moreLines: tail.moreAbove || startLine > 1,
			};
		}

		// Seek to the first chunk whose lineEnd >= startLine (which contains the start of line
		// `startLine`), then stream forward in chunkIndex order (the index's trailing chunkIndex column
		// orders same-lineEnd ties), stopping at the first chunk that starts past endLine. lineStart is
		// non-decreasing in chunkIndex, so that first beyond-chunk means every later chunk is beyond too
		// — we read only the chunks overlapping the range, never the whole file, regardless of depth.
		const range = await files_read_forward_line_range_from_ordered_chunks(
			files_saved_content_db_text_chunks(ctx.db, {
				...args,
				nodeId: source.nodeId,
				pendingUpdateId: undefined,
				startLine: Math.max(1, Math.trunc(args.startLine)),
			}),
			{ startLine: args.startLine, maxLines },
		);
		if (range == null) return { usable: false as const };
		if (!range.hasChunks) {
			// No chunk ends at/after startLine: either startLine is past EOF (a valid empty page on a
			// materialized file) or the file is not materialized (fall back).
			const { value: anyChunk } = await files_saved_content_db_text_chunks(ctx.db, {
				...args,
				nodeId: source.nodeId,
				pendingUpdateId: undefined,
				startLine: undefined,
			}).next();
			if (anyChunk) return { usable: true as const, nodeId: source.nodeId, content: "", moreLines: false };
			return source.byteSize > 0
				? { usable: false as const }
				: { usable: true as const, nodeId: source.nodeId, content: "", moreLines: false };
		}
		return { usable: true as const, nodeId: source.nodeId, content: range.content, moreLines: range.moreLines };
	},
});

export type files_nodes_read_committed_file_chunks_line_range_Result =
	typeof read_committed_file_chunks_line_range extends RegisteredQuery<
		infer _Visibility,
		infer _Args,
		infer ReturnValue
	>
		? Awaited<ReturnValue>
		: never;

/**
 * Read app-file content directly from chunk tables.
 *
 * Pending update chunks win because they are the user's current view of the file.
 * When there is no pending update, the query reads committed text chunks only if
 * the materialized snapshot is current. Returning null means chunks cannot serve this
 * request; callers decide whether to treat that as no content or use an action fallback.
 */
export const read_file_content_from_chunks = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
		workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
		userId: v.id("users"),
		/** Who the access checks act as. `userId` only picks drafts. */
		subject: access_control_subject_validator,
		path: v.string(),
		pendingUpdateId: v.optional(v.id("files_pending_updates")),
		/** When set, resolve `path` through this user's pending path overlay (their pending moves). */
		overlayUserId: v.optional(v.id("users")),
		/**
		 * Skip the lookup of this user's pending doc, so the read serves the committed chunks. An
		 * explicit `pendingUpdateId` and the `overlayUserId` path overlay still apply.
		 */
		committedOnly: v.optional(v.boolean()),
		mode: v.union(
			v.object({
				kind: v.literal("prefix"),
				maxBytes: v.number(),
			}),
			v.object({
				kind: v.literal("full"),
				maxBytes: v.number(),
			}),
			v.object({
				kind: v.literal("lines"),
				startLine: v.number(),
				maxLines: v.number(),
			}),
		),
	},
	returns: v.union(
		v.object({
			target: files_pending_target_validator,
			content: v.string(),
			moreLines: v.boolean(),
			pendingUpdateId: v.union(v.id("files_pending_updates"), v.null()),
			pendingUpdateBaseStateId: v.optional(v.id("files_pending_update_yjs_states")),
			pendingContentVersion: v.union(v.number(), v.null()),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		// Translate the path through the overlay first; the per-user pending-content logic
		// below then runs on the resolved node, so content-plus-move docs compose.
		const entry = (await ctx.runQuery(internal.files_nodes.get_visible_entry_by_path, {
			agentSource: args.agentSource,
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			path: args.path,
			visibilityUserId: args.userId,
			subject: args.subject,
			overlayUserId: args.overlayUserId,
		})) as files_nodes_get_visible_entry_by_path_Result;
		if (!entry || entry.node.kind !== "file") return null;
		if (
			entry.kind === "private" &&
			(args.committedOnly === true ||
				entry.pendingUpdate.createIntent?.kind !== "text" ||
				entry.pendingUpdate.content?.base.kind !== "new")
		)
			return null;

		const fileNode = entry.kind === "saved" ? entry.node : null;
		const target = entry.kind === "saved" ? { kind: "saved" as const, id: entry.node._id } : entry.pendingUpdate.target;
		const pendingContentVersion = fileNode?.pendingContentVersion ?? null;

		const requestedOrganizationId = args.organizationId;
		const requestedWorkspaceId = args.workspaceId;
		const scope = files_db_resolve_scope(ctx, requestedWorkspaceId);
		const realTenantScope =
			organizations_is_global_organization_id(requestedOrganizationId) || scope.kind !== "workspace"
				? null
				: {
						organizationId: requestedOrganizationId,
						workspaceId: scope.workspaceId,
					};
		const isEditableTextFile = fileNode !== null && files_node_has_editable_yjs_state(fileNode);
		// A non-collaborative file is editable text with no Yjs document. Its pending proposals
		// apply the same way, but it has no materialization state and reads its committed chunks
		// directly.
		const isNonCollaborativeTextFile =
			fileNode !== null && !isEditableTextFile && files_node_has_editable_text_content(fileNode);
		const isReadOnlyPlainTextFile =
			!isEditableTextFile && !isNonCollaborativeTextFile && (fileNode?.contentType?.startsWith("text/plain") ?? false);
		let pendingUpdateBaseStateId: Id<"files_pending_update_yjs_states"> | undefined;
		if (realTenantScope) {
			if (args.pendingUpdateId != null || args.committedOnly !== true) {
				// Bind the guard-narrowed ids; TS drops property narrowing inside the closures below.
				const { organizationId, workspaceId } = realTenantScope;

				// Prefer the explicit pending update when the caller is continuing a known
				// read. Otherwise use the current pending edit for this user and file.
				let pendingUpdate: Doc<"files_pending_updates"> | null = null;
				if (args.pendingUpdateId != null) {
					pendingUpdate = await files_saved_placement_db_get_proposal(ctx.db, args.pendingUpdateId).then(
						(pendingUpdate) => {
							if (
								!pendingUpdate ||
								pendingUpdate.organizationId !== organizationId ||
								pendingUpdate.workspaceId !== workspaceId ||
								pendingUpdate.userId !== args.userId ||
								pendingUpdate.target.kind !== target.kind ||
								pendingUpdate.target.id !== target.id
							) {
								return null;
							}
							return pendingUpdate;
						},
					);
					if (pendingUpdate == null) return null;
				} else if (args.committedOnly !== true) {
					pendingUpdate = await ctx.db
						.query("files_pending_updates")
						.withIndex("by_organization_workspace_user_target", (q) =>
							q
								.eq("organizationId", organizationId)
								.eq("workspaceId", workspaceId)
								.eq("userId", args.userId)
								.eq("target.kind", target.kind)
								.eq("target.id", target.id),
						)
						.first();
				}
				if (pendingUpdate) pendingUpdate = await files_saved_placement_db_get_proposal(ctx.db, pendingUpdate._id);

				// Review may replace this family before a read-based edit writes its result.
				pendingUpdateBaseStateId = pendingUpdate?.content?.baseStateId;
				// A stored replacement has no text. The old saved text is no longer this user's view.
				if (pendingUpdate?.pendingReplacement && pendingUpdate.pendingReplacement.yjsRootKind === undefined)
					return null;

				// Read retained drafts before checking the saved type. Restore may have changed it.
				// Move-only docs have no text and fall through to committed chunks.
				if (pendingUpdate != null && files_pending_update_has_pending_chunks(pendingUpdate)) {
					// Pending chunks are already the markdown text the user sees. Full reads
					// still honor maxBytes; line reads stream only the overlapping chunks.
					const chunks = files_saved_content_db_text_chunks(ctx.db, {
						...args,
						pendingUpdateId: pendingUpdate._id,
						proposalRevision: files_pending_update_index_revision(pendingUpdate),
					});

					if (args.mode.kind === "prefix") {
						const prefix = await files_read_prefix_from_ordered_chunks(
							chunks,
							Math.max(0, Math.min(files_READ_RANGE_MAX_BYTES, args.mode.maxBytes)),
						);
						if (prefix == null || (!prefix.hasChunks && pendingUpdate.size > 0)) return null;
						return {
							target,
							content: prefix.content,
							moreLines: prefix.moreLines,
							pendingUpdateId: pendingUpdate._id,
							pendingUpdateBaseStateId,
							pendingContentVersion,
						};
					}

					if (args.mode.kind === "full") {
						if (pendingUpdate.size > args.mode.maxBytes) return null;
						const collectedChunks = await files_saved_content_collect(chunks);
						if (collectedChunks.length === 0) {
							return pendingUpdate.size > 0
								? null
								: {
										target,
										content: "",
										moreLines: false,
										pendingUpdateId: pendingUpdate._id,
										pendingUpdateBaseStateId,
										pendingContentVersion,
									};
						}

						const content = files_merge_contiguous_chunks(collectedChunks);
						if (content == null || files_get_utf8_byte_size(content) > args.mode.maxBytes) return null;
						return {
							target,
							content,
							moreLines: false,
							pendingUpdateId: pendingUpdate._id,
							pendingUpdateBaseStateId,
							pendingContentVersion,
						};
					}

					const startLine = Math.max(1, Math.trunc(args.mode.startLine));
					const range = await files_read_forward_line_range_from_ordered_chunks(
						files_saved_content_db_text_chunks(ctx.db, {
							...args,
							pendingUpdateId: pendingUpdate._id,
							proposalRevision: files_pending_update_index_revision(pendingUpdate),
							startLine,
						}),
						{
							startLine,
							maxLines: args.mode.maxLines,
						},
					);
					if (range == null || (!range.hasChunks && pendingUpdate.size > 0)) return null;
					return {
						target,
						content: range.content,
						moreLines: range.moreLines,
						pendingUpdateId: pendingUpdate._id,
						pendingUpdateBaseStateId,
						pendingContentVersion,
					};
				}
			}
			if (entry.kind === "saved" && !isEditableTextFile && !isNonCollaborativeTextFile && !isReadOnlyPlainTextFile)
				return null;
		} else if (args.pendingUpdateId != null) {
			// External (reserved) nodes never have pending docs; an explicit pending view cannot resolve.
			return null;
		}

		// Private preparation never falls through to saved chunks or an empty saved file.
		if (!fileNode) return null;

		// Determine the committed byte size used for the cap/empty checks below. Tenant: the materialized
		// snapshot must be current (stale → null so the action fallback runs). External: the linked R2
		// content asset's size.
		let byteSize: number;
		if (realTenantScope && isEditableTextFile) {
			const materializationState = await db_get_file_content_materialization_db_state(ctx, {
				organizationId: realTenantScope.organizationId,
				workspaceId: realTenantScope.workspaceId,
				nodeId: fileNode._id,
			});
			if (
				!materializationState ||
				materializationState.yjsLastSequenceDoc.lastSequence > materializationState.yjsSnapshotDoc.sequence
			) {
				return null;
			}
			byteSize = materializationState.asset.size;
		} else {
			const asset = fileNode.assetId ? await ctx.db.get("files_r2_assets", fileNode.assetId) : null;
			// A non-collaborative file points at the version snapshot its last save wrote, not at an
			// upload row, so the kind check that fits an external mount would read its size as 0 and
			// stop enforcing `maxBytes`. `node.assetId` always holds the file's current bytes either
			// way, as `db_get_file_content_materialization_header` explains.
			const allowedAssetKind = isNonCollaborativeTextFile ? "content_snapshot" : "content";
			byteSize =
				asset &&
				asset.organizationId === args.organizationId &&
				asset.workspaceId === args.workspaceId &&
				asset.kind === allowedAssetKind
					? asset.size
					: 0;
		}

		if (args.mode.kind === "prefix") {
			const prefix = await files_read_prefix_from_ordered_chunks(
				files_saved_content_db_text_chunks(ctx.db, { ...args, nodeId: fileNode._id, pendingUpdateId: undefined }),
				Math.max(0, Math.min(files_READ_RANGE_MAX_BYTES, args.mode.maxBytes)),
			);
			if (prefix == null || (!prefix.hasChunks && byteSize > 0)) return null;
			return {
				target,
				content: prefix.content,
				moreLines: prefix.moreLines,
				pendingUpdateId: null,
				pendingUpdateBaseStateId,
				pendingContentVersion,
			};
		}

		if (args.mode.kind === "full") {
			// Full reads use the byte size as the cheap cap check, then merge the materialized chunks
			// only when the file is small enough to return inline.
			if (byteSize > args.mode.maxBytes) return null;

			const chunks = await files_saved_content_collect(
				files_saved_content_db_text_chunks(ctx.db, {
					...args,
					nodeId: fileNode._id,
					pendingUpdateId: undefined,
				}),
			);
			if (chunks.length === 0) {
				return byteSize > 0
					? null
					: {
							target,
							content: "",
							moreLines: false,
							pendingUpdateId: null,
							pendingUpdateBaseStateId,
							pendingContentVersion,
						};
			}

			const content = files_merge_contiguous_chunks(chunks);
			if (content == null) return null;
			return {
				target,
				content,
				moreLines: false,
				pendingUpdateId: null,
				pendingUpdateBaseStateId,
				pendingContentVersion,
			};
		}

		// Line reads use the lineEnd index to seek near the requested start line
		// and avoid reading unrelated leading chunks.
		const startLine = Math.max(1, Math.trunc(args.mode.startLine));
		const range = await files_read_forward_line_range_from_ordered_chunks(
			files_saved_content_db_text_chunks(ctx.db, {
				...args,
				nodeId: fileNode._id,
				pendingUpdateId: undefined,
				startLine,
			}),
			{ startLine, maxLines: args.mode.maxLines },
		);
		if (range == null) return null;
		if (!range.hasChunks) {
			const { value: anyChunk } = await files_saved_content_db_text_chunks(ctx.db, {
				...args,
				nodeId: fileNode._id,
				pendingUpdateId: undefined,
			}).next();
			if (!anyChunk && byteSize > 0) return null;
		}

		return {
			target,
			content: range.content,
			moreLines: range.moreLines,
			pendingUpdateId: null,
			pendingUpdateBaseStateId,
			pendingContentVersion,
		};
	},
});

export type files_nodes_read_file_content_from_chunks_Result =
	typeof read_file_content_from_chunks extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * Exact line/word/char/byte counts for committed, up-to-date content — read O(1) from the counts
 * stored on the file node at materialization (NO file/chunk content is read). Returns
 * { usable: false } when not committed-current, or for a file materialized before counts were
 * stored (the action then falls back to the windowed estimate). byteCount is the content byte size.
 */
export const read_committed_file_chunk_stats = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
		workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
		userId: v.id("users"),
		path: v.string(),
		pendingUpdateId: v.optional(v.id("files_pending_updates")),
		/** When set, resolve `path` through this user's pending path overlay (their pending moves). */
		overlayUserId: v.optional(v.id("users")),
	},
	returns: v.union(
		v.object({ usable: v.literal(false) }),
		v.object({
			usable: v.literal(true),
			nodeId: v.id("files_nodes"),
			lineCount: v.number(),
			wordCount: v.number(),
			charCount: v.number(),
			byteCount: v.number(),
		}),
	),
	handler: async (ctx, args) => {
		const authorized = await files_db_authorize_file_read(ctx, args);
		if (authorized._nay) return { usable: false as const };
		const source = await db_resolve_committed_chunk_source(ctx, args);
		// Counts are persisted on the node at materialization; if absent (older file), fall back.
		if (!source || !source.counts) return { usable: false as const };
		return {
			usable: true as const,
			nodeId: source.nodeId,
			lineCount: source.counts.lineCount,
			wordCount: source.counts.wordCount,
			charCount: source.counts.charCount,
			byteCount: source.byteSize,
		};
	},
});

export type files_nodes_read_committed_file_chunk_stats_Result =
	typeof read_committed_file_chunk_stats extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

// #endregion read file

// #region match

// Per-file `grep` scans chunks streaming-style and bounds only the retained output state.
// Matches come back in pages. Each page ends with a continuation when more text is left.
const files_GREP_MAX_MATCHES = 100;
const files_GREP_MAX_CONTEXT_LINES = 20;
const files_GREP_MAX_OUTPUT_LINES = 200;
/**
 * How many bytes of text one call may scan. It equals the plugin file limit (`plugins_MAX_FILE_BYTES`
 * in `shared/plugins.ts`), so the plugin review can search any plugin file to its end in one call. A
 * bigger workspace file gets a continuation. The value is copied, not imported, because
 * `shared/plugins.ts` loads YAML and this hot module does not need it.
 */
const files_GREP_MAX_SCAN_BYTES = 1_000_000;
/**
 * How many chunk docs one call may read. Convex lets one query scan 32,000 docs. A plain-text chunk
 * holds up to 1,200 characters, and two neighbor chunks always hold more than 1,200 together, so
 * 1,000,000 bytes is at most about 1,700 plain-text chunks. Markdown chunks have no lower size bound,
 * so this cap keeps tiny chunks inside the limit and leaves room for the access reads.
 */
const files_GREP_MAX_SCAN_CHUNKS = 10_000;
/**
 * How many characters of lines one page may return. Bash cuts stdout at 128 KiB (`OUTPUT_LIMIT` in
 * `server/bash.ts`). A cut would hide matches that the continuation then skips. So end the page well
 * below that, and leave room for `-n` prefixes and `--` separators.
 */
const files_GREP_MAX_OUTPUT_CHARS = 64 * 1024;

type MatchChunksListTruncatedReason =
	| "selected_match_limit_reached"
	| "output_line_limit_reached"
	| "line_window_ended"
	| "scan_byte_limit_reached"
	| "scan_chunk_limit_reached"
	| "slice_window_ended";

/**
 * Scan ordered text chunks as one logical file.
 *
 * This owns the hard part that both grep modes share: stitching ordered chunks,
 * preserving source line numbers, adding context, and stopping at the scan caps.
 * Callers choose either fixed-string substring matching or regex matching.
 */
async function match_text_chunks_list(
	chunks: AsyncIterable<{
		chunkIndex: number;
		lineStart?: number;
		lineEnd?: number;
		startIndex?: number;
		endIndex?: number;
		textChunk?: string;
	}>,
	args: {
		target: files_PendingTarget;
		pattern: string;
		invert: boolean;
		before: number;
		after: number;
		match: { kind: "substring"; needle: string; ignoreCase: boolean } | { kind: "regex"; regex: RegExp };
		window?:
			| { kind: "lines"; startLine: number; maxLines?: number }
			| { kind: "slice"; startIndex: number; maxChars: number };
	},
) {
	const linesByNumber = new Map<number, { lineNumber: number; line: string; matched: boolean }>();
	const previousLines: Array<{ lineNumber: number; line: string }> = [];
	const requestedBefore = Math.max(0, args.before);
	const requestedAfter = Math.max(0, args.after);
	const before = Math.min(requestedBefore, files_GREP_MAX_CONTEXT_LINES);
	const after = Math.min(requestedAfter, files_GREP_MAX_CONTEXT_LINES);
	const lineWindowStart = args.window?.kind === "lines" ? Math.max(1, Math.trunc(args.window.startLine)) : 1;
	// Without `maxLines`, only the scan caps end the scan.
	const lineWindowEnd =
		args.window?.kind === "lines" && args.window.maxLines !== undefined
			? lineWindowStart + Math.max(1, Math.trunc(args.window.maxLines)) - 1
			: Number.POSITIVE_INFINITY;
	const sliceWindow =
		args.window?.kind === "slice"
			? {
					startIndex: Math.max(0, Math.trunc(args.window.startIndex)),
					maxChars: Math.max(1, Math.min(files_GREP_MAX_SCAN_BYTES, Math.trunc(args.window.maxChars))),
				}
			: null;
	const sliceWindowEnd = sliceWindow == null ? null : sliceWindow.startIndex + sliceWindow.maxChars;

	let afterRemaining = 0;
	let afterContextCapPending = false;
	let carry = "";
	let carryStartIndex: number | null = null;
	let lineNumber: number | null = null;
	let prevEnd: number | null = null;
	let previousChunkIndex: number | null = null;
	let selectedCount = 0;
	let selectedStored = 0;
	let scanTruncated = false;
	let outputTruncated = false;
	let stopScanning = false;
	const truncation = {
		reason: null as MatchChunksListTruncatedReason | null,
		nextStartLine: null as number | null,
		nextStartIndex: null as number | null,
	};
	let lastScannedLine: number | null = null;
	let lastScannedIndex: number | null = null;
	let scannedBytes = 0;
	let scannedChunks = 0;
	let outputChars = 0;

	const setTruncated = (args: {
		reason: MatchChunksListTruncatedReason;
		nextLine: number | null;
		nextIndex: number | null;
	}) => {
		const { reason, nextLine, nextIndex } = args;

		scanTruncated = true;
		stopScanning = true;
		if (truncation.reason == null) {
			truncation.reason = reason;
			truncation.nextStartLine = nextLine;
			truncation.nextStartIndex = nextIndex;
		}
	};

	const includeLine = (line: { lineNumber: number; line: string }, matched: boolean) => {
		const existing = linesByNumber.get(line.lineNumber);
		if (existing) {
			if (matched) {
				existing.matched = true;
			}
			return true;
		}
		// End the page before this line, so the continuation starts at the first line not shown.
		if (
			linesByNumber.size >= files_GREP_MAX_OUTPUT_LINES ||
			outputChars + line.line.length + 1 > files_GREP_MAX_OUTPUT_CHARS
		) {
			outputTruncated = true;
			setTruncated({ reason: "output_line_limit_reached", nextLine: line.lineNumber, nextIndex: null });
			return false;
		}
		linesByNumber.set(line.lineNumber, { ...line, matched });
		outputChars += line.line.length + 1;
		return true;
	};

	const rememberPreviousLine = (line: { lineNumber: number; line: string }) => {
		if (before === 0) {
			return;
		}
		previousLines.push(line);
		if (previousLines.length > before) {
			previousLines.shift();
		}
	};

	const processLine = (line: string, lineStartIndex: number | null, lineEndIndex: number | null) => {
		lineNumber = (lineNumber ?? 0) + 1;
		if (lineNumber < lineWindowStart) {
			return true;
		}
		if (lineNumber > lineWindowEnd) {
			setTruncated({ reason: "line_window_ended", nextLine: lineNumber, nextIndex: null });
			return false;
		}

		// Count the newline after the check, so a file of exactly the cap still fits when it has no final newline.
		const lineBytes = files_get_utf8_byte_size(line);
		if (scannedBytes + lineBytes > files_GREP_MAX_SCAN_BYTES) {
			const lineExceedsByteCap = lineBytes > files_GREP_MAX_SCAN_BYTES;
			setTruncated({
				reason: "scan_byte_limit_reached",
				nextLine: lineExceedsByteCap ? null : lineNumber,
				nextIndex: lineExceedsByteCap ? lineStartIndex : null,
			});
			return false;
		}
		scannedBytes += lineBytes + 1;
		lastScannedLine = lineNumber;
		lastScannedIndex = lineEndIndex;

		const displayLine = { lineNumber, line: files_truncate_long_display_line(line) };
		const isMatch =
			args.pattern.length > 0 &&
			(args.match.kind === "substring"
				? (args.match.ignoreCase ? line.toLowerCase() : line).includes(args.match.needle)
				: args.match.regex.test(line));
		const selected = args.invert ? !isMatch : isMatch;

		if (!selected && afterRemaining === 0 && afterContextCapPending) {
			outputTruncated = true;
			afterContextCapPending = false;
		}

		if (selected) {
			if (selectedStored < files_GREP_MAX_MATCHES) {
				if (!includeLine(displayLine, true)) {
					rememberPreviousLine(displayLine);
					return false;
				}
				selectedCount++;
				selectedStored++;
				if (requestedBefore > before && previousLines.length === before) {
					outputTruncated = true;
				}
				for (const previousLine of previousLines) {
					if (!includeLine(previousLine, false)) {
						rememberPreviousLine(displayLine);
						return false;
					}
				}
				afterRemaining = after;
				afterContextCapPending = requestedAfter > after;
			} else {
				setTruncated({ reason: "selected_match_limit_reached", nextLine: lineNumber, nextIndex: null });
				rememberPreviousLine(displayLine);
				return afterRemaining > 0;
			}
		} else if (afterRemaining > 0) {
			if (!includeLine(displayLine, false)) {
				rememberPreviousLine(displayLine);
				return false;
			}
			afterRemaining--;
		}

		rememberPreviousLine(displayLine);
		return true;
	};

	for await (const chunk of chunks) {
		// Stop at the chunk cap. The next call starts at the line this call did not finish. In slice mode it
		// starts at that line's first character.
		if (scannedChunks >= files_GREP_MAX_SCAN_CHUNKS) {
			setTruncated({
				reason: "scan_chunk_limit_reached",
				nextLine: sliceWindow == null ? Math.max(lineWindowStart, (lineNumber ?? 0) + 1) : null,
				nextIndex: sliceWindow == null ? null : carryStartIndex,
			});
			break;
		}
		scannedChunks++;

		if (previousChunkIndex !== null && chunk.chunkIndex !== previousChunkIndex + 1) {
			return null;
		}
		previousChunkIndex = chunk.chunkIndex;

		let text = chunk.textChunk;
		if (text == null) {
			return null;
		}
		if (chunk.startIndex != null && chunk.endIndex != null && prevEnd !== null && chunk.startIndex !== prevEnd) {
			return null;
		}
		prevEnd = chunk.endIndex ?? prevEnd;

		let textStartIndex = chunk.startIndex ?? null;
		let textPrefixForLineNumber = "";
		if (sliceWindow != null) {
			if (chunk.startIndex == null || chunk.endIndex == null) {
				return null;
			}
			if (chunk.endIndex <= sliceWindow.startIndex) {
				continue;
			}
			if (sliceWindowEnd != null && chunk.startIndex >= sliceWindowEnd) {
				setTruncated({
					reason: "slice_window_ended",
					nextLine: null,
					nextIndex: sliceWindow.startIndex + sliceWindow.maxChars,
				});
				break;
			}
			const trimStart = Math.max(0, sliceWindow.startIndex - chunk.startIndex);
			const trimEnd = Math.min(text.length, sliceWindowEnd == null ? text.length : sliceWindowEnd - chunk.startIndex);
			if (trimStart > trimEnd) {
				continue;
			}
			textPrefixForLineNumber = text.slice(0, trimStart);
			text = text.slice(trimStart, trimEnd);
			textStartIndex = chunk.startIndex + trimStart;
			if (chunk.startIndex + trimEnd < chunk.endIndex) {
				setTruncated({
					reason: "slice_window_ended",
					nextLine: null,
					nextIndex: sliceWindow.startIndex + Math.max(1, sliceWindow.maxChars - args.pattern.length + 1),
				});
			}
		}

		if (lineNumber == null) {
			let skippedLines = 0;
			for (const char of textPrefixForLineNumber) {
				if (char === "\n") {
					skippedLines++;
				}
			}
			lineNumber = chunk.lineStart == null ? 0 : chunk.lineStart - 1 + skippedLines;
		}
		if (carry.length === 0) {
			carryStartIndex = textStartIndex;
		}
		carry += text;

		let newlineIndex = carry.indexOf("\n");
		while (newlineIndex !== -1) {
			const line = carry.slice(0, newlineIndex);
			const lineStartIndex = carryStartIndex;
			const lineEndIndex: number | null = carryStartIndex == null ? null : carryStartIndex + newlineIndex;
			carry = carry.slice(newlineIndex + 1);
			carryStartIndex = lineEndIndex == null ? null : lineEndIndex + 1;
			if (!processLine(line, lineStartIndex, lineEndIndex)) {
				break;
			}
			newlineIndex = carry.indexOf("\n");
		}
		// A line longer than the scan cap can never be scanned whole. Stop before buffering more of it,
		// and continue in slice mode from its start. One character is at least one UTF-8 byte.
		if (!stopScanning && carry.length > files_GREP_MAX_SCAN_BYTES) {
			setTruncated({ reason: "scan_byte_limit_reached", nextLine: null, nextIndex: carryStartIndex });
		}
		if (stopScanning || (scanTruncated && afterRemaining <= 0)) {
			break;
		}
	}

	if ((!scanTruncated || truncation.reason === "slice_window_ended") && carry.length > 0) {
		const lineStartIndex = carryStartIndex;
		const lineEndIndex = carryStartIndex == null ? null : carryStartIndex + carry.length;
		processLine(carry, lineStartIndex, lineEndIndex);
	}

	const resultTruncatedReason = truncation.reason ?? (outputTruncated ? "output_line_limit_reached" : null);

	return {
		target: args.target,
		lines: [...linesByNumber.values()].sort((left, right) => left.lineNumber - right.lineNumber),
		selectedCount,
		scanTruncated: scanTruncated || outputTruncated,
		truncatedReason: resultTruncatedReason,
		nextStartLine: truncation.nextStartLine,
		nextStartIndex: truncation.nextStartIndex,
		lastScannedLine,
		lastScannedIndex,
	};
}

/**
 * Scan ordered plain-text chunks as one logical file for regex line matching.
 */
async function match_plain_text_chunks_list(
	chunks: AsyncIterable<{
		chunkIndex: number;
		lineStart?: number;
		plainTextChunk?: string;
	}>,
	args: {
		target: files_PendingTarget;
		pattern: string;
		ignoreCase: boolean;
		fixedStrings: boolean;
		invert: boolean;
	},
) {
	let match: { kind: "substring"; needle: string; ignoreCase: boolean } | { kind: "regex"; regex: RegExp };
	if (args.fixedStrings) {
		// `textgrep -F` treats regex metacharacters as normal text.
		match = {
			kind: "substring",
			needle: args.ignoreCase ? args.pattern.toLowerCase() : args.pattern,
			ignoreCase: args.ignoreCase,
		};
	} else {
		try {
			match = { kind: "regex", regex: new RegExp(args.pattern, args.ignoreCase ? "iu" : "u") };
		} catch {
			return null;
		}
	}

	const linesByNumber = new Map<number, { lineNumber: number; line: string; matched: boolean }>();
	let carry = "";
	let lineNumber: number | null = null;
	let previousChunkIndex: number | null = null;
	let selectedCount = 0;
	let selectedStored = 0;
	let scanTruncated = false;
	let outputTruncated = false;
	let stopScanning = false;
	const truncation = {
		reason: null as MatchChunksListTruncatedReason | null,
		nextStartLine: null as number | null,
	};
	let lastScannedLine: number | null = null;
	let scannedBytes = 0;
	let scannedChunks = 0;
	let outputChars = 0;

	const setTruncated = (reason: MatchChunksListTruncatedReason, nextLine: number | null) => {
		scanTruncated = true;
		stopScanning = true;
		if (truncation.reason == null) {
			truncation.reason = reason;
			truncation.nextStartLine = nextLine;
		}
	};

	const includeLine = (line: { lineNumber: number; line: string }) => {
		if (linesByNumber.has(line.lineNumber)) {
			return true;
		}
		if (
			linesByNumber.size >= files_GREP_MAX_OUTPUT_LINES ||
			outputChars + line.line.length + 1 > files_GREP_MAX_OUTPUT_CHARS
		) {
			outputTruncated = true;
			setTruncated("output_line_limit_reached", line.lineNumber);
			return false;
		}
		linesByNumber.set(line.lineNumber, { ...line, matched: true });
		outputChars += line.line.length + 1;
		return true;
	};

	const processLine = (line: string) => {
		lineNumber = (lineNumber ?? 0) + 1;

		const lineBytes = files_get_utf8_byte_size(line);
		if (scannedBytes + lineBytes > files_GREP_MAX_SCAN_BYTES) {
			setTruncated("scan_byte_limit_reached", lineBytes > files_GREP_MAX_SCAN_BYTES ? null : lineNumber);
			return false;
		}
		scannedBytes += lineBytes + 1;
		lastScannedLine = lineNumber;

		const isMatch =
			args.pattern.length > 0 &&
			(match.kind === "substring"
				? (match.ignoreCase ? line.toLowerCase() : line).includes(match.needle)
				: match.regex.test(line));
		const selected = args.invert ? !isMatch : isMatch;
		if (!selected) {
			return true;
		}

		if (selectedStored >= files_GREP_MAX_MATCHES) {
			setTruncated("selected_match_limit_reached", lineNumber);
			return false;
		}

		if (!includeLine({ lineNumber, line: files_truncate_long_display_line(line) })) {
			return false;
		}
		selectedCount++;
		selectedStored++;
		return true;
	};

	for await (const chunk of chunks) {
		if (scannedChunks >= files_GREP_MAX_SCAN_CHUNKS) {
			setTruncated("scan_chunk_limit_reached", (lineNumber ?? 0) + 1);
			break;
		}
		scannedChunks++;

		if (previousChunkIndex !== null && chunk.chunkIndex !== previousChunkIndex + 1) {
			return null;
		}
		previousChunkIndex = chunk.chunkIndex;

		const text = chunk.plainTextChunk;
		if (text == null) {
			return null;
		}
		if (lineNumber == null) {
			lineNumber = chunk.lineStart == null ? 0 : chunk.lineStart - 1;
		}
		carry += text;

		let newlineIndex = carry.indexOf("\n");
		while (newlineIndex !== -1) {
			const line = carry.slice(0, newlineIndex);
			carry = carry.slice(newlineIndex + 1);
			if (!processLine(line)) {
				break;
			}
			newlineIndex = carry.indexOf("\n");
		}
		// Do not buffer a line that is already longer than the scan cap.
		if (!stopScanning && carry.length > files_GREP_MAX_SCAN_BYTES) {
			setTruncated("scan_byte_limit_reached", null);
		}
		if (stopScanning) {
			break;
		}
	}

	if (!scanTruncated && carry.length > 0) {
		processLine(carry);
	}

	const resultTruncatedReason = truncation.reason ?? (outputTruncated ? "output_line_limit_reached" : null);
	return {
		target: args.target,
		lines: [...linesByNumber.values()].sort((left, right) => left.lineNumber - right.lineNumber),
		selectedCount,
		scanTruncated: scanTruncated || outputTruncated,
		truncatedReason: resultTruncatedReason,
		nextStartLine: truncation.nextStartLine,
		nextStartIndex: null,
		lastScannedLine,
		lastScannedIndex: null,
	};
}

async function* db_plain_text_chunks_with_lines(
	chunks: AsyncIterable<Doc<"files_plain_text_chunks" | "files_pending_plain_text_chunks">>,
) {
	for await (const chunk of chunks) {
		yield {
			chunkIndex: chunk.chunkIndex,
			lineStart: chunk.lineStart,
			plainTextChunk: chunk.plainTextChunk,
		};
	}
}

/**
 * The two grep views share owner, readiness, and saved-content checks.
 */
async function db_get_text_match_source(
	ctx: QueryCtx,
	args: {
		organizationId: Doc<"files_nodes">["organizationId"];
		workspaceId: Doc<"files_nodes">["workspaceId"];
		userId: Id<"users">;
		target: files_PendingTarget;
		pendingUpdateId?: Id<"files_pending_updates">;
	},
) {
	const scope = files_db_resolve_scope(ctx, args.workspaceId);
	const tenantScope =
		!organizations_is_global_organization_id(args.organizationId) && scope.kind === "workspace"
			? { organizationId: args.organizationId, workspaceId: scope.workspaceId, userId: args.userId }
			: null;

	let fileNode: Doc<"files_nodes"> | null = null;
	if (tenantScope) {
		const entry = (await ctx.runQuery(internal.files_visible.internal_get_by_target, {
			...tenantScope,
			target: args.target,
		})) as files_VisibleEntry | null;
		if (!entry || entry.node.kind !== "file") return null;
		const pending = entry.pendingUpdate;
		if (args.pendingUpdateId != null && pending?._id !== args.pendingUpdateId) return null;

		if (entry.kind === "private") {
			if (
				entry.pendingUpdate.preparation ||
				entry.pendingUpdate.createIntent?.kind !== "text" ||
				!files_pending_update_has_pending_chunks(entry.pendingUpdate)
			)
				return null;
			return {
				fileNode,
				pendingUpdateId: entry.pendingUpdate._id,
				proposalRevision: files_pending_update_index_revision(entry.pendingUpdate),
			};
		} else {
			fileNode = entry.node;
			// A retained draft keeps its text even when Restore changes the saved type.
			if (pending && !pending.preparation && files_pending_update_has_pending_chunks(pending)) {
				return {
					fileNode,
					pendingUpdateId: pending._id,
					proposalRevision: files_pending_update_index_revision(pending),
				};
			} else if (!files_node_has_editable_text_content(fileNode)) return null;
		}
	} else {
		if (args.target.kind !== "saved" || args.pendingUpdateId != null) return null;
		fileNode = await files_saved_placement_db_get_node(ctx.db, args.target.id);
		if (
			!fileNode ||
			fileNode.organizationId !== args.organizationId ||
			fileNode.workspaceId !== args.workspaceId ||
			fileNode.archiveOperationId !== null
		)
			return null;

		if (
			scope.kind !== "volume" &&
			!(await access_control_db_can_act_on_file_node(ctx, {
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				subject: { kind: "user", userId: args.userId, plugin: null },
				fileNode,
				permission: "content.read",
			}))
		)
			return null;
	}

	return { fileNode, pendingUpdateId: null, proposalRevision: undefined };
}

/**
 * Match lines in text chunks for the Bash `grep` command's single-file path.
 *
 * Normal grep uses regex matching over the Markdown representation. `grep -F`
 * uses fixed-string matching through the same chunk scan.
 */
export const match_text_file_lines = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
		workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
		userId: v.id("users"),
		target: files_pending_target_validator,
		pattern: v.string(),
		ignoreCase: v.boolean(),
		fixedStrings: v.boolean(),
		invert: v.boolean(),
		before: v.number(),
		after: v.number(),
		pendingUpdateId: v.optional(v.id("files_pending_updates")),
		window: v.optional(
			v.union(
				v.object({
					kind: v.literal("lines"),
					startLine: v.number(),
					maxLines: v.optional(v.number()),
				}),
				v.object({
					kind: v.literal("slice"),
					startIndex: v.number(),
					maxChars: v.number(),
				}),
			),
		),
	},
	returns: v.union(
		v.null(),
		v.object({
			target: files_pending_target_validator,
			lines: v.array(
				v.object({
					lineNumber: v.number(),
					line: v.string(),
					matched: v.boolean(),
				}),
			),
			selectedCount: v.number(),
			scanTruncated: v.boolean(),
			truncatedReason: v.union(
				v.literal("selected_match_limit_reached"),
				v.literal("output_line_limit_reached"),
				v.literal("line_window_ended"),
				v.literal("scan_byte_limit_reached"),
				v.literal("scan_chunk_limit_reached"),
				v.literal("slice_window_ended"),
				v.null(),
			),
			nextStartLine: v.union(v.number(), v.null()),
			nextStartIndex: v.union(v.number(), v.null()),
			lastScannedLine: v.union(v.number(), v.null()),
			lastScannedIndex: v.union(v.number(), v.null()),
		}),
	),
	handler: async (ctx, args) => {
		const authorized = await files_db_authorize_file_read(ctx, args);
		if (authorized._nay) return null;
		const scope = files_db_resolve_scope(ctx, args.workspaceId);
		const source = await db_get_text_match_source(ctx, args);
		if (!source) return null;
		const { fileNode, pendingUpdateId, proposalRevision } = source;

		let match: { kind: "substring"; needle: string; ignoreCase: boolean } | { kind: "regex"; regex: RegExp };
		if (args.fixedStrings) {
			// `grep -F` treats regex metacharacters as normal text.
			match = {
				kind: "substring",
				needle: args.ignoreCase ? args.pattern.toLowerCase() : args.pattern,
				ignoreCase: args.ignoreCase,
			};
		} else {
			try {
				match = { kind: "regex", regex: new RegExp(args.pattern, args.ignoreCase ? "iu" : "u") };
			} catch {
				return null;
			}
		}

		const window = args.window;
		if (pendingUpdateId != null) {
			const chunks = files_saved_content_db_text_chunks(ctx.db, {
				...args,
				pendingUpdateId,
				proposalRevision,
				startLine: window?.kind === "lines" ? Math.max(1, Math.trunc(window.startLine)) : undefined,
				startIndex: window?.kind === "slice" ? Math.max(0, Math.trunc(window.startIndex)) + 1 : undefined,
			});

			return await match_text_chunks_list(chunks, {
				target: args.target,
				pattern: args.pattern,
				invert: args.invert,
				before: args.before,
				after: args.after,
				match,
				window,
			});
		}

		if (!fileNode) return null;

		// Tenant committed chunks are valid only when the latest Yjs sequence is materialized; external
		// (reserved) nodes have no Yjs/materialization state and read committed chunks by node id. A
		// non-collaborative file has no Yjs sequence either, so its committed chunks are always current.
		if (
			!organizations_is_global_organization_id(args.organizationId) &&
			scope.kind === "workspace" &&
			files_node_has_editable_yjs_state(fileNode)
		) {
			const materializationState = await db_get_file_content_materialization_db_state(ctx, {
				organizationId: args.organizationId,
				workspaceId: scope.workspaceId,
				nodeId: fileNode._id,
			});
			if (
				!materializationState ||
				materializationState.yjsLastSequenceDoc.lastSequence > materializationState.yjsSnapshotDoc.sequence
			) {
				return null;
			}
		}

		const chunks = files_saved_content_db_text_chunks(ctx.db, {
			...args,
			nodeId: fileNode._id,
			pendingUpdateId: undefined,
			startLine: window?.kind === "lines" ? Math.max(1, Math.trunc(window.startLine)) : undefined,
			startIndex: window?.kind === "slice" ? Math.max(0, Math.trunc(window.startIndex)) + 1 : undefined,
		});

		return await match_text_chunks_list(chunks, {
			target: args.target,
			pattern: args.pattern,
			invert: args.invert,
			before: args.before,
			after: args.after,
			match,
			window,
		});
	},
});

export type files_nodes_match_text_file_lines_Result =
	typeof match_text_file_lines extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * Match lines in plain-text chunks for the Bash `textgrep` command's single-file path.
 * This uses regex matching over rendered plain text.
 */
export const match_plain_text_file_lines = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
		workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
		userId: v.id("users"),
		target: files_pending_target_validator,
		pattern: v.string(),
		ignoreCase: v.boolean(),
		fixedStrings: v.boolean(),
		invert: v.boolean(),
		pendingUpdateId: v.optional(v.id("files_pending_updates")),
	},
	returns: v.union(
		v.null(),
		v.object({
			target: files_pending_target_validator,
			lines: v.array(
				v.object({
					lineNumber: v.number(),
					line: v.string(),
					matched: v.boolean(),
				}),
			),
			selectedCount: v.number(),
			scanTruncated: v.boolean(),
			truncatedReason: v.union(
				v.literal("selected_match_limit_reached"),
				v.literal("output_line_limit_reached"),
				v.literal("line_window_ended"),
				v.literal("scan_byte_limit_reached"),
				v.literal("scan_chunk_limit_reached"),
				v.literal("slice_window_ended"),
				v.null(),
			),
			nextStartLine: v.union(v.number(), v.null()),
			nextStartIndex: v.union(v.number(), v.null()),
			lastScannedLine: v.union(v.number(), v.null()),
			lastScannedIndex: v.union(v.number(), v.null()),
		}),
	),
	handler: async (ctx, args) => {
		const authorized = await files_db_authorize_file_read(ctx, args);
		if (authorized._nay) return null;
		const scope = files_db_resolve_scope(ctx, args.workspaceId);
		const source = await db_get_text_match_source(ctx, args);
		if (!source) return null;
		const { fileNode, pendingUpdateId, proposalRevision } = source;

		if (pendingUpdateId != null) {
			const chunks = files_saved_content_db_plain_text_chunks(ctx.db, { ...args, pendingUpdateId, proposalRevision });

			return await match_plain_text_chunks_list(db_plain_text_chunks_with_lines(chunks), {
				target: args.target,
				pattern: args.pattern,
				ignoreCase: args.ignoreCase,
				fixedStrings: args.fixedStrings,
				invert: args.invert,
			});
		}

		if (!fileNode) return null;

		// Tenant committed chunks are valid only when the latest Yjs sequence is materialized; external
		// (reserved) nodes have no Yjs/materialization state and read committed chunks by node id. A
		// non-collaborative file has no Yjs sequence either, so its committed chunks are always current.
		if (
			!organizations_is_global_organization_id(args.organizationId) &&
			scope.kind === "workspace" &&
			files_node_has_editable_yjs_state(fileNode)
		) {
			const materializationState = await db_get_file_content_materialization_db_state(ctx, {
				organizationId: args.organizationId,
				workspaceId: scope.workspaceId,
				nodeId: fileNode._id,
			});
			if (
				!materializationState ||
				materializationState.yjsLastSequenceDoc.lastSequence > materializationState.yjsSnapshotDoc.sequence
			) {
				return null;
			}
		}

		const chunks = files_saved_content_db_plain_text_chunks(ctx.db, {
			...args,
			nodeId: fileNode._id,
			pendingUpdateId: undefined,
		});

		return await match_plain_text_chunks_list(db_plain_text_chunks_with_lines(chunks), {
			target: args.target,
			pattern: args.pattern,
			ignoreCase: args.ignoreCase,
			fixedStrings: args.fixedStrings,
			invert: args.invert,
		});
	},
});

export type files_nodes_match_plain_text_file_lines_Result =
	typeof match_plain_text_file_lines extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

// #endregion match

function db_search_snippet_reader(ctx: QueryCtx, savedOnly = false) {
	const bodies = new Map<Id<"files_text_bodies">, Promise<string>>();
	const heads = new Map<Id<"files_saved_content_heads">, Promise<Doc<"files_saved_content_heads"> | null>>();
	return async (
		chunk: Doc<"files_plain_text_chunks" | "files_pending_plain_text_chunks">,
		proposal?: Doc<"files_pending_updates"> | null,
	) => {
		let head: Doc<"files_saved_content_heads"> | null = null;
		if (chunk.sourceKind === "committed" && chunk.contentHeadId) {
			let read = heads.get(chunk.contentHeadId);
			if (!read) {
				read = ctx.db.get("files_saved_content_heads", chunk.contentHeadId);
				heads.set(chunk.contentHeadId, read);
			}
			head = await read;
		}
		const source =
			chunk.sourceKind === "committed"
				? head && { nodeId: chunk.fileNodeId, head }
				: proposal && { pendingUpdateId: chunk.pendingUpdateId, proposalRevision: chunk.proposalRevision, proposal };
		if (!source) {
			if (savedOnly) return null;
			throw should_never_happen("Search snippet lost its owner", { id: chunk._id });
		}
		let next = chunk.startIndex;
		let text = "";
		// All bounds are integer UTF-16 offsets. The first end greater than start overlaps this hit.
		for await (const header of files_saved_content_db_text_headers(ctx.db, {
			organizationId: chunk.organizationId,
			workspaceId: chunk.workspaceId,
			startIndex: next + 1,
			...source,
		})) {
			if (
				header.organizationId !== chunk.organizationId ||
				header.workspaceId !== chunk.workspaceId ||
				(header.sourceKind === "pending"
					? chunk.sourceKind !== "pending" ||
						header.userId !== chunk.userId ||
						header.target.kind !== chunk.target.kind ||
						header.target.id !== chunk.target.id
					: chunk.sourceKind !== "committed" || header.fileNodeId !== chunk.fileNodeId)
			)
				throw should_never_happen("Search snippet has a different exact owner", { id: chunk._id });
			if (
				header.startIndex > next ||
				(next !== chunk.startIndex && header.startIndex !== next) ||
				header.endIndex <= next ||
				(header.sourceKind === "committed" &&
					chunk.sourceKind === "committed" &&
					header.yjsSequence !== chunk.yjsSequence)
			)
				break;
			const end = Math.min(chunk.endIndex, header.endIndex);
			const { textChunk } = await files_saved_content_db_hydrate_text_chunk(ctx.db, header, bodies);
			if (textChunk.length !== header.endIndex - header.startIndex)
				throw should_never_happen("Search snippet has an invalid exact page length", { id: chunk._id });
			text += textChunk.slice(next - header.startIndex, end - header.startIndex);
			next = end;
			if (next === chunk.endIndex) return text;
		}
		// Public search can still see a retained hit after its exact text is gone.
		if (savedOnly) return null;
		throw should_never_happen("Search snippet has incomplete exact pages", { id: chunk._id });
	};
}

function db_text_search_filtered_query(
	ctx: QueryCtx,
	args: {
		organizationId: Doc<"files_plain_text_chunks">["organizationId"];
		workspaceId: Doc<"files_plain_text_chunks">["workspaceId"];
		userId: Id<"users">;
		query: string;
		targets?: files_PendingTarget[];
		sourceKind: "pending" | "committed";
		tag?: files_saved_index_ViewTag;
		spaceId?: Id<"files_nodes"> | null;
	},
) {
	// Current paths, proposal revisions, and access are checked on the bounded page below.
	const targets = args.targets;
	if (args.sourceKind === "pending") {
		const organizationId = ctx.db.normalizeId("organizations", args.organizationId);
		const workspaceId = ctx.db.normalizeId("organizations_workspaces", args.workspaceId);
		const cohortId = args.tag && ctx.db.normalizeId("files_move_cohorts", args.tag.cohortId);
		if (!organizationId || !workspaceId)
			throw should_never_happen("Draft search requires a workspace", { workspaceId: args.workspaceId });
		const query = ctx.db.query("files_pending_plain_text_chunks").withSearchIndex("search_by_plainTextChunk", (q) => {
			const rows = q
				.search("plainTextChunk", args.query)
				.eq("organizationId", organizationId)
				.eq("workspaceId", workspaceId)
				.eq("moveView.cohortId", cohortId ?? undefined)
				.eq("moveView.view", args.tag?.view)
				.eq("archiveOperationId", undefined)
				.eq("userId", args.userId);
			return args.spaceId === undefined ? rows : rows.eq("restrictedScopeNodeId", args.spaceId ?? undefined);
		});
		if (!targets) return query;
		return query.filter((q) =>
			q.or(
				...targets.map((target) =>
					q.and(q.eq(q.field("target.kind"), target.kind), q.eq(q.field("target.id"), target.id)),
				),
			),
		);
	}
	const query = ctx.db
		.query("files_plain_text_chunks")
		.withSearchIndex("search_by_plainTextChunk", (q) => {
			const rows = q
				.search("plainTextChunk", args.query)
				.eq("organizationId", args.organizationId)
				.eq("workspaceId", args.workspaceId)
				.eq("moveView.cohortId", args.tag?.cohortId)
				.eq("moveView.view", args.tag?.view)
				.eq("archiveOperationId", undefined);
			return args.spaceId === undefined ? rows : rows.eq("restrictedScopeNodeId", args.spaceId ?? undefined);
		});
	if (!targets) return query;
	return query.filter((q) =>
		q.or(
			...targets.filter((target) => target.kind === "saved").map((target) => q.eq(q.field("fileNodeId"), target.id)),
		),
	);
}

/**
 * Each owner/saved and normal/selected source gets its own native page.
 * The cursor pins the search and saved view. A side-row change requires a fresh search.
 */
type TextSearchPosition = {
	sourceIndex: number;
	cursor: string | null;
	read: number;
	scope: string;
	searchedTop: boolean;
};

function text_search_parse_cursor(cursor: string): TextSearchPosition | null {
	let raw: unknown;
	try {
		raw = JSON.parse(cursor);
	} catch {
		return null;
	}
	if (typeof raw !== "object" || raw === null) return null;
	const { sourceIndex, cursor: innerCursor, read, scope, searchedTop } = raw as Record<string, unknown>;
	if (typeof sourceIndex !== "number" || !Number.isInteger(sourceIndex) || sourceIndex < 0) return null;
	if (innerCursor !== null && typeof innerCursor !== "string") return null;
	if (typeof read !== "number" || !Number.isSafeInteger(read) || read < 0) return null;
	if (typeof scope !== "string" || typeof searchedTop !== "boolean") return null;
	return { sourceIndex, cursor: innerCursor, read, scope, searchedTop };
}

const text_search_args = {
	organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
	workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
	userId: v.id("users"),
	/**
	 * Who the access checks act as. `userId` only picks drafts.
	 * Required on purpose: a forgotten subject must be a validator error, never an unchecked search
	 * that streams snippets of files the caller cannot read.
	 */
	subject: access_control_subject_validator,
	query: v.string(),
	/** Optional subtree scope: keep only matches whose file path is under this folder prefix. */
	pathPrefix: v.optional(v.string()),
	/**
	 * Files matching the structured filters. This only narrows the existing access checks.
	 */
	targets: v.optional(v.array(files_pending_target_validator)),
};

export const text_search_files = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		...text_search_args,
		spaceId: v.optional(v.union(v.id("files_nodes"), v.null())),
		savedOnly: v.optional(v.boolean()),
		numItems: v.number(),
		cursor: paginationOptsValidator.fields.cursor,
	},
	returns: v.object({
		items: v.array(
			v.object({
				target: files_pending_target_validator,
				path: v.string(),
				textChunk: v.string(),
				chunkIndex: v.number(),
				startIndex: v.number(),
				endIndex: v.number(),
				lineStart: v.number(),
				lineEnd: v.number(),
				chunkFlags: v.number(),
				hasChunkAbove: v.boolean(),
				hasChunkBelow: v.boolean(),
			}),
		),
		continueCursor: v.string(),
		isDone: v.boolean(),
		/**
		 * The page ran out of reads. Nothing was returned: read the same cursor again with fewer rows.
		 */
		retrySmaller: v.boolean(),
		/**
		 * The committed search ended on the 1,024 rows Convex returns at most, so it may have missed
		 * matches.
		 */
		searchedTop: v.boolean(),
	}),
	handler: async (
		ctx,
		args,
	): Promise<{
		items: Array<{
			target: files_PendingTarget;
			path: string;
			textChunk: string;
			chunkIndex: number;
			startIndex: number;
			endIndex: number;
			lineStart: number;
			lineEnd: number;
			chunkFlags: number;
			hasChunkAbove: boolean;
			hasChunkBelow: boolean;
		}>;
		continueCursor: string;
		isDone: boolean;
		retrySmaller: boolean;
		searchedTop: boolean;
	}> => {
		const empty = {
			items: [],
			continueCursor: args.cursor ?? "",
			isDone: true,
			retrySmaller: false,
			searchedTop: false,
		};
		const scope = files_db_resolve_scope(ctx, args.workspaceId);
		if (args.agentSource && scope.kind !== "volume") {
			const authorized = await ai_chat_workspaces_db_authorize_file_scope(ctx, {
				...args,
				agentSource: args.agentSource,
			});
			if (authorized._nay) return empty;
		}
		const reader = await files_search_db_create_reader(ctx, args);
		if (!reader.active) return empty;
		if (args.spaceId !== undefined && !(await reader.canSearchSpace(args.spaceId))) return empty;

		const view = {
			...(await files_saved_index_db_get_view(ctx.db, args)),
			// The cursor keeps the whole view, so a search change starts the search again.
			searchGeneration: await files_saved_placement_db_get_search_generation(ctx.db, args),
		};
		const tags = view.cohortId && view.view ? [undefined, { cohortId: view.cohortId, view: view.view }] : [undefined];
		const sources = (reader.readsDrafts ? ["pending" as const, "committed" as const] : ["committed" as const]).flatMap(
			(sourceKind) => tags.map((tag) => ({ sourceKind, tag })),
		);
		const cursorScope = JSON.stringify({
			// A cursor belongs to one full-text index and its filters.
			searchIndexVersion: 3,
			spaceId: args.spaceId,
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			userId: args.userId,
			subject: args.subject,
			// A later chat turn uses the same cursor. The check above still validates its current run.
			agentSource: args.agentSource && { ...args.agentSource, run: undefined },
			savedOnly: args.savedOnly,
			query: args.query,
			pathPrefix: args.pathPrefix,
			targets: args.targets,
			view,
		});
		const position =
			args.cursor === null
				? { sourceIndex: 0, cursor: null, read: 0, scope: cursorScope, searchedTop: false }
				: text_search_parse_cursor(args.cursor);
		if (!position || position.scope !== cursorScope || !sources[position.sourceIndex]) {
			if (args.savedOnly) throw convex_invalid_cursor_error("Search changed. Start the search again.");
			throw convex_error({ message: "Search changed. Start the search again." });
		}
		const source = sources[position.sourceIndex]!;
		const result = await db_text_search_filtered_query(ctx, { ...args, ...source }).paginate({
			cursor: position.cursor,
			numItems: Math.max(1, Math.min(100, args.numItems)),
		});

		const items = [];
		const rawPrefix = args.pathPrefix?.trim();
		const pathPrefix = rawPrefix && rawPrefix !== "/" ? `/${rawPrefix.replace(/^\/+|\/+$/gu, "")}/` : null;
		const snippet = db_search_snippet_reader(ctx, args.savedOnly);
		for (const searchChunk of result.page) {
			const entry = await reader.resolveDocument(searchChunk);
			const visible = entry && (!pathPrefix || entry.path.startsWith(pathPrefix));
			const textChunk = visible ? await snippet(searchChunk, entry.pendingUpdate) : null;
			// A search page cannot stop part way, because its cursor covers the whole page. So the action
			// reads the same cursor again with fewer rows.
			if (reader.exhausted || files_pending_overlay_list_over_budget(await ctx.meta.getTransactionMetrics()))
				return { ...empty, isDone: false, retrySmaller: true };
			// Draft moves can change the visible folder without changing the saved text's space.
			if (!entry || textChunk === null) continue;
			items.push({
				target: entry.target,
				path: entry.path,
				textChunk,
				chunkIndex: searchChunk.chunkIndex,
				startIndex: searchChunk.startIndex,
				endIndex: searchChunk.endIndex,
				lineStart: searchChunk.lineStart,
				lineEnd: searchChunk.lineEnd,
				chunkFlags: searchChunk.chunkFlags,
				hasChunkAbove: searchChunk.chunkIndex > 0,
				hasChunkBelow: searchChunk.hasChunkBelow,
			});
		}

		const read = position.read + result.page.length;
		const searchedTop = position.searchedTop || read >= files_TEXT_SEARCH_MAX_RESULTS;
		const next: TextSearchPosition | null = !result.isDone
			? { ...position, cursor: result.continueCursor, read, searchedTop }
			: position.sourceIndex + 1 < sources.length
				? { ...position, sourceIndex: position.sourceIndex + 1, cursor: null, read: 0, searchedTop }
				: null;
		return {
			items,
			continueCursor: next ? JSON.stringify(next) : "",
			isDone: next === null,
			retrySmaller: false,
			searchedTop,
		};
	},
});

export type files_nodes_text_search_files_Result =
	typeof text_search_files extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * The search box door: one clause plus an optional folder, one page of matching rows. Every read is
 * one index range or one text search. The client merges and dedupes pages by `nodeId`. Custom fields
 * use `search_saved_metadata`.
 *
 * A problem comes back as the only row of a done page, because `usePaginatedQuery` shows rows only.
 * Input the app never sends gets an empty, done page.
 *
 * A guest searches their spaces. A name or content request without a folder would search General
 * and is refused.
 */
export const search_saved = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		savedStream: v.optional(files_index_stream_validator),
		searchGeneration: v.optional(v.number()),
		clause: v.union(
			// An equality range keeps every exact filename available past the ranked text limit.
			v.object({ kind: v.literal("exact_name"), text: v.string() }),
			// Whole words and word starts of the name. `nodeKind` lists only files or only folders.
			// `childrenOnly` keeps only the direct children of the folder (`file.path:/a/*`).
			v.object({
				kind: v.literal("name"),
				text: v.string(),
				nodeKind: v.optional(doc(app_convex_schema, "files_nodes").fields.kind),
				childrenOnly: v.optional(v.boolean()),
			}),
			v.object({ kind: v.literal("content"), text: v.string() }),
			// An exact path, with its case, or a saved node id.
			v.object({ kind: v.literal("path"), path: v.string() }),
			// `file.link:public`: the files with a public link.
			v.object({ kind: v.literal("link") }),
		),
		/**
		 * The exact path of the folder to search inside. Names and links take one.
		 */
		folderPath: v.optional(v.string()),
		paginationOpts: paginationOptsValidator,
	},
	returns: paginationResultValidator(
		v.union(
			v.object({
				kind: doc(app_convex_schema, "files_nodes").fields.kind,
				nodeId: v.id("files_nodes"),
				path: doc(app_convex_schema, "files_nodes").fields.path,
				// The media picker shows files that are not images or videos as disabled.
				contentType: doc(app_convex_schema, "files_nodes").fields.contentType,
				// Name and path searches only: the caller cannot open this item, but its parent folder is
				// readable, so its name already shows there.
				locked: v.boolean(),
				// Content rows only: the first matching chunk of the file on this page.
				textChunk: v.optional(v.string()),
				lineStart: v.optional(v.number()),
			}),
			v.object({
				kind: v.literal("problem"),
				message: v.union(
					v.literal("Folder not found"),
					v.literal(files_search_query_FOLDER_TOO_DEEP_PROBLEM),
					v.literal(files_search_query_CONTENT_FOLDER_PROBLEM),
					v.literal(files_search_query_GUEST_NAME_PROBLEM),
				),
			}),
		),
	).extend({ rawHits: v.optional(v.number()) }),
	handler: async (ctx, args) => {
		// Saved rows only: UI lists never show drafts. Drafts show in the Pending tab, in the draft
		// folder view and to the agent (files-explorer-tree skill, "Saved-only lists").

		const refused = { page: [], isDone: true, continueCursor: "" };

		const reader = await files_nodes_db_get_tree_reader(ctx, { membershipId: args.membershipId });
		if (!reader) {
			return refused;
		}
		const { userAuth, membership } = reader;
		const clause = args.clause;
		const index =
			clause.kind === "content" ? await files_saved_index_db_get_stream(ctx.db, membership, args.savedStream) : null;
		const moveId =
			args.savedStream?.kind === "cohort" ? ctx.db.normalizeId("files_move_cohorts", args.savedStream.cohortId) : null;
		if (!index && args.savedStream?.kind === "cohort" && !moveId) return refused;
		const saved = await files_saved_stream_db_create(
			ctx.db,
			membership,
			index
				? { kind: "normal", generation: (await files_saved_placement_db_get_view(ctx.db, membership)).generation }
				: args.savedStream?.kind === "cohort" && moveId
					? { ...args.savedStream, cohortId: moveId }
					: args.savedStream?.kind === "normal"
						? args.savedStream
						: undefined,
		);
		if (
			args.searchGeneration !== undefined &&
			args.searchGeneration !== (await files_saved_placement_db_get_search_generation(ctx.db, membership))
		) {
			throw convex_invalid_cursor_error("The saved search view changed.", "saved_search_view_changed");
		}
		const paginationOpts = {
			...args.paginationOpts,
			numItems: Math.min(args.paginationOpts.numItems, SEARCH_SAVED_MAX_ITEMS),
		};

		/**
		 * Keep the active nodes of the membership's workspace that the caller may read, once each.
		 *
		 * With `showLocked`, a node the caller cannot open stays as a locked row when its parent folder
		 * is readable, like in the folder list. Only name and path searches pass it: a content, custom
		 * field or link match would tell something about the locked item itself.
		 */
		const readable_rows = async (nodes: Array<Doc<"files_nodes"> | null>, showLocked = false) => {
			const byId = new Map<Id<"files_nodes">, Doc<"files_nodes">>();
			for (const node of nodes) {
				if (
					node?.archiveOperationId === null &&
					node.organizationId === membership.organizationId &&
					node.workspaceId === membership.workspaceId
				) {
					byId.set(node._id, node);
				}
			}
			const access = {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				subject: { kind: "user", userId: userAuth.id, plugin: null },
			} as const;
			// A locked row needs a readable parent folder. The parents are checked in the same call as the
			// hits, so a deep chain of added people is walked once for both, and the parents add few reads
			// (500-level cost test). The budget check here limits only the parent reads: a parent that is
			// not read leaves its locked hits out (fail closed).
			const parents = new Map<Id<"files_nodes">, Doc<"files_nodes"> | null>();
			for (const node of showLocked ? byId.values() : []) {
				if (node.parentId === files_ROOT_ID || parents.has(node.parentId)) continue;
				if (files_pending_overlay_list_over_budget(await ctx.meta.getTransactionMetrics())) break;
				parents.set(node.parentId, await files_saved_placement_db_get_node(ctx.db, node.parentId, saved.tag));
			}
			const readable = new Set<Doc<"files_nodes">>(
				await access_control_db_filter_readable_file_nodes(ctx, {
					...access,
					nodes: [...byId.values(), ...[...parents.values()].filter((parent) => parent !== null)],
				}),
			);
			let rootReadable: boolean | undefined;
			const rows = [];
			for (const node of byId.values()) {
				const locked = !readable.has(node);
				if (locked) {
					if (!showLocked) continue;
					if (node.parentId === files_ROOT_ID) {
						rootReadable ??= await access_control_db_can_act_on_file_node(ctx, {
							...access,
							fileNode: null,
							permission: "content.read",
						});
						if (!rootReadable) continue;
					} else {
						const parent = parents.get(node.parentId);
						if (!parent || !readable.has(parent)) continue;
					}
				}
				// A locked row has no content: the client shows it like a locked row of a folder list.
				rows.push({ kind: node.kind, nodeId: node._id, path: node.path, contentType: node.contentType, locked });
			}
			return rows;
		};

		if (clause.kind === "path") {
			if (saved.tag) return refused;
			if (args.folderPath !== undefined || clause.path.length > files_search_query_FOLDER_PATH_MAX_LENGTH) {
				return refused;
			}
			// A pasted link holds the node id.
			const nodeId = clause.path.startsWith("/")
				? (
						await files_db_get_visible_node_by_path(ctx, {
							organizationId: membership.organizationId,
							workspaceId: membership.workspaceId,
							path: clause.path,
						})
					)?._id
				: ctx.db.normalizeId("files_nodes", clause.path);
			return {
				...refused,
				page: await readable_rows([nodeId ? await files_saved_placement_db_get_node(ctx.db, nodeId) : null], true),
			};
		}

		// The folder comes from its saved row, never from the typed text: its stored ancestors and
		// tree path scope the read. A missing, unreadable or archived folder answers the same.
		let folder: Doc<"files_nodes"> | null = null;
		if (args.folderPath !== undefined && args.folderPath !== "/") {
			const folderNode =
				args.folderPath.startsWith("/") && args.folderPath.length <= files_search_query_FOLDER_PATH_MAX_LENGTH
					? await files_db_get_visible_node_by_path(ctx, {
							organizationId: membership.organizationId,
							workspaceId: membership.workspaceId,
							path: args.folderPath,
						})
					: null;
			folder =
				folderNode?.kind === "folder"
					? await files_tree_db_get_readable_node(ctx, { reader, nodeId: folderNode._id })
					: null;
			if (!folder) {
				return { ...refused, page: [{ kind: "problem" as const, message: "Folder not found" as const }] };
			}
			// A node keeps only its top 11 ancestors, so a deeper folder cannot scope a name search. Direct
			// children also read the ancestor field below the folder, so they reach one level less deep.
			if (folder.pathDepth > files_ANCESTOR_FIELD_COUNT - (clause.kind === "name" && clause.childrenOnly ? 1 : 0)) {
				return {
					...refused,
					page: [
						{
							kind: "problem" as const,
							message: files_search_query_FOLDER_TOO_DEEP_PROBLEM,
						},
					],
				};
			}
		}
		const folderId = folder?._id ?? null;
		const folderTreePath = folder?.treePath ?? null;

		if (clause.kind === "exact_name") {
			if (
				!clause.text ||
				clause.text.length > files_NAME_MAX_LENGTH ||
				(folder ? !folder.isRestrictedScopeRoot : !reader.hasWorkspaceRead)
			)
				return refused;
			const result = saved.tag
				? await ctx.db
						.query("files_saved_places")
						.withIndex("by_view_space_name", (q) =>
							q
								.eq("cohortId", saved.tag!.cohortId)
								.eq("view", saved.tag!.view)
								.eq("archiveOperationId", null)
								.eq("nameSpaceId", folder?._id)
								.eq("name", clause.text),
						)
						.paginate(paginationOpts)
				: await ctx.db
						.query("files_nodes")
						.withIndex("by_workspace_space_name", (q) =>
							q
								.eq("workspaceId", membership.workspaceId)
								.eq("moveCohortId", undefined)
								.eq("archiveOperationId", null)
								.eq("nameSpaceId", folder?._id)
								.eq("name", clause.text),
						)
						.paginate(paginationOpts);
			if (files_tree_db_page_needs_split(result, SEARCH_SAVED_SPLIT_GUARD))
				return files_tree_db_page_split_required(result);
			return { ...result, page: await readable_rows(await saved.read_nodes(result.page), true) };
		}

		if (clause.kind === "name" || clause.kind === "content") {
			const text = clause.text.trim();
			if (text.length === 0 || text.length > SEARCH_SAVED_TEXT_MAX_LENGTH) return refused;
			if (clause.kind === "content" && folder && !folder.isRestrictedScopeRoot) {
				return { ...refused, page: [{ kind: "problem" as const, message: files_search_query_CONTENT_FOLDER_PROBLEM }] };
			}

			if (!folder && !reader.hasWorkspaceRead) {
				return { ...refused, page: [{ kind: "problem" as const, message: files_search_query_GUEST_NAME_PROBLEM }] };
			}
			if (clause.kind === "name") {
				const nodeKind = clause.nodeKind;
				type AncestorField = Extract<keyof Doc<"files_nodes">, `ancestor${number}`>;
				// A node is under the folder exactly when its ancestor at the folder's depth is the folder.
				const ancestorField = `ancestor${folder?.pathDepth ?? 1}` as AncestorField;
				// A direct child has no ancestor one level below the folder. At the root that is `ancestor1`.
				const childField = clause.childrenOnly ? (`ancestor${(folder?.pathDepth ?? 0) + 1}` as AncestorField) : null;
				const result = saved.tag
					? await ctx.db
							.query("files_saved_places")
							.withSearchIndex("search_name", (q) => {
								const active = q
									.search("name", text)
									.eq("nameSpaceId", folder?.restrictedScopeNodeId ?? undefined)
									.eq("cohortId", saved.tag!.cohortId)
									.eq("view", saved.tag!.view)
									.eq("archiveOperationId", null);
								const kinded = nodeKind ? active.eq("kind", nodeKind) : active;
								const inFolder = folderId ? kinded.eq(ancestorField, folderId) : kinded;
								return childField ? inFolder.eq(childField, undefined) : inFolder;
							})
							.paginate(paginationOpts)
					: await ctx.db
							.query("files_nodes")
							.withSearchIndex("search_name", (q) => {
								const active = q
									.search("name", text)
									.eq("nameSpaceId", folder?.restrictedScopeNodeId ?? undefined)
									.eq("workspaceId", membership.workspaceId)
									.eq("moveCohortId", undefined)
									.eq("archiveOperationId", null);
								const kinded = nodeKind ? active.eq("kind", nodeKind) : active;
								const inFolder = folderId ? kinded.eq(ancestorField, folderId) : kinded;
								return childField ? inFolder.eq(childField, undefined) : inFolder;
							})
							.paginate(paginationOpts);
				if (result.page.length > SEARCH_SAVED_MAX_ITEMS) {
					throw convex_invalid_cursor_error("The search page grew past its cap");
				}
				return {
					...result,
					rawHits: result.page.length,
					page: await readable_rows(await saved.read_nodes(result.page), true),
				};
			}

			// Committed chunks only: drafts never count toward the top matches.
			const result = await ctx.db
				.query("files_plain_text_chunks")
				.withSearchIndex("search_by_plainTextChunk", (q) =>
					q
						.search("plainTextChunk", text)
						.eq("restrictedScopeNodeId", folder?.restrictedScopeNodeId ?? undefined)
						.eq("organizationId", membership.organizationId)
						.eq("workspaceId", membership.workspaceId)
						.eq("archiveOperationId", undefined)
						.eq("moveView.cohortId", index?.tag?.cohortId)
						.eq("moveView.view", index?.tag?.view),
				)
				.paginate(paginationOpts);
			if (result.page.length > SEARCH_SAVED_MAX_ITEMS) {
				throw convex_invalid_cursor_error("The search page grew past its cap");
			}
			const chunks = result.page;
			const snippet = db_search_snippet_reader(ctx);
			// Check current access again before returning text from a search hit.
			const rows = await readable_rows(
				await Promise.all(
					chunks.map((chunk) => files_saved_placement_db_get_node(ctx.db, chunk.fileNodeId, saved.tag)),
				),
			);
			return {
				...result,
				rawHits: chunks.length,
				page: await Promise.all(
					rows.map(async (row) => {
						// Chunks come in relevance order, so the first chunk of a file is its best one.
						const chunk = chunks.find((searchChunk) => searchChunk.fileNodeId === row.nodeId)!;
						const textChunk = (await snippet(chunk))!;
						return { ...row, textChunk, lineStart: chunk.lineStart };
					}),
				),
			};
		}

		// `set_node_share_link` keeps at most 500 links in a workspace, so a folder can drop rows of a
		// page here instead of in an index range.
		if (saved.tag) return refused;
		const result = await ctx.db
			.query("files_share_links")
			.withIndex("by_organization_workspace_node", (q) =>
				q.eq("organizationId", membership.organizationId).eq("workspaceId", membership.workspaceId),
			)
			.paginate(paginationOpts);
		if (files_tree_db_page_needs_split(result, SEARCH_SAVED_SPLIT_GUARD)) {
			return files_tree_db_page_split_required(result);
		}
		const nodes = await Promise.all(
			result.page.map(async (link) =>
				(await files_share_links_db_is_selected(ctx.db, link))
					? await files_saved_placement_db_get_node(ctx.db, link.nodeId)
					: null,
			),
		);
		return {
			...result,
			page: await readable_rows(
				nodes.filter((node) => folderTreePath === null || node?.treePath.startsWith(folderTreePath)),
			),
		};
	},
});

const search_saved_metadata_problem_validator = v.object({
	kind: v.literal("problem"),
	message: v.union(
		v.literal("Folder not found"),
		v.literal(files_search_query_VALUE_TOO_LONG_PROBLEM),
		v.literal(files_search_query_GUEST_FIELD_PROBLEM),
	),
});

/**
 * Check the field and the value of one custom-field search. `folderPath` is undefined for the whole
 * workspace. Returns null when the search can run.
 */
function get_search_metadata_plan_problem(
	plan: Infer<typeof files_metadata_search_plan_validator>,
	folderPath: string | undefined,
) {
	// A folder scopes `eq` and `exists` only: `prefix` and `range` put their range on the value.
	if (
		plan.fieldPath.length > files_search_query_FIELD_PATH_MAX_LENGTH ||
		!files_search_query_field_path_is_valid(plan.fieldPath) ||
		(folderPath !== undefined && (plan.op === "prefix" || plan.op === "range"))
	) {
		return "invalid" as const;
	}
	// The index cuts long values, so a longer value could match a different one. Refuse it like the
	// search box does.
	if (
		(plan.op === "eq" || plan.op === "prefix") &&
		typeof plan.value === "string" &&
		plan.value.length > files_metadata_SEARCH_VALUE_MAX_LENGTH
	) {
		return "value_too_long" as const;
	}

	return null;
}

/**
 * The checks of a search box custom-field search, then the caller's tenant and search view. Null is
 * input the app never sends.
 */
export const get_search_saved_metadata_start = internalQuery({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		plan: files_metadata_search_plan_validator,
		folderPath: v.optional(v.string()),
	},
	returns: v.union(
		v.object({
			kind: v.literal("start"),
			organizationId: v.id("organizations"),
			workspaceId: v.id("organizations_workspaces"),
			userId: v.id("users"),
			searchGeneration: v.number(),
		}),
		search_saved_metadata_problem_validator,
		v.null(),
	),
	handler: async (ctx, args) => {
		const reader = await files_nodes_db_get_tree_reader(ctx, { membershipId: args.membershipId });
		if (!reader) return null;
		const { membership, userAuth } = reader;
		const plan = args.plan;
		const folderPath = args.folderPath === "/" ? undefined : args.folderPath;
		const planProblem = get_search_metadata_plan_problem(plan, folderPath);
		if (planProblem === "invalid") return null;
		if (planProblem === "value_too_long") {
			return { kind: "problem" as const, message: files_search_query_VALUE_TOO_LONG_PROBLEM };
		}
		// Refuse a guest's custom-field search of the whole workspace, for every operation. A guest
		// cannot open the workspace root. A search from there reads values of files the guest cannot
		// open and drops those rows. The size of the page and its cursor would then tell the guest
		// which hidden values exist.
		//
		// To lift this limit for `eq` and `exists`, read only what is shared with the guest, from an
		// index of the items shared with each guest. `prefix` and `range` need a search engine that
		// filters by access inside the engine.
		if (folderPath === undefined && !reader.hasWorkspaceRead) {
			return { kind: "problem" as const, message: files_search_query_GUEST_FIELD_PROBLEM };
		}
		if (folderPath !== undefined) {
			const folderNode =
				folderPath.startsWith("/") && folderPath.length <= files_search_query_FOLDER_PATH_MAX_LENGTH
					? await files_db_get_visible_node_by_path(ctx, {
							organizationId: membership.organizationId,
							workspaceId: membership.workspaceId,
							path: folderPath,
						})
					: null;
			const folder =
				folderNode?.kind === "folder"
					? await files_tree_db_get_readable_node(ctx, { reader, nodeId: folderNode._id })
					: null;
			if (!folder) return { kind: "problem" as const, message: "Folder not found" as const };
		}
		return {
			kind: "start" as const,
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			userId: userAuth.id,
			searchGeneration: await files_saved_placement_db_get_search_generation(ctx.db, membership),
		};
	},
});

/**
 * The checks of a custom-field search of the public `/api/v1/files/query` route, then the start
 * folder and the search view. The caller is any subject: a user, a service account or a plugin pair.
 *
 * The subject must be able to open the start folder. `prefix` and `range` read the whole open area,
 * so their start folder is the workspace root, and a subject who cannot open the root is refused.
 */
export const get_query_search_start = internalQuery({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		subject: access_control_subject_validator,
		plan: files_metadata_search_plan_validator,
		/**
		 * A normalized path. `/` is the workspace root.
		 */
		folderPath: v.string(),
	},
	returns: v.union(
		v.object({
			kind: v.literal("start"),
			/**
			 * Null is the workspace root.
			 */
			folderNodeId: v.union(v.id("files_nodes"), v.null()),
			searchGeneration: v.number(),
		}),
		v.object({
			kind: v.literal("problem"),
			name: v.union(
				v.literal("invalid_plan"),
				v.literal("value_too_long"),
				v.literal("folder_locked"),
				v.literal("folder_missing"),
				v.literal("not_a_folder"),
			),
		}),
	),
	handler: async (ctx, args) => {
		const planProblem = get_search_metadata_plan_problem(
			args.plan,
			args.folderPath === "/" ? undefined : args.folderPath,
		);
		if (planProblem === "invalid") return { kind: "problem" as const, name: "invalid_plan" as const };
		if (planProblem === "value_too_long") return { kind: "problem" as const, name: "value_too_long" as const };

		// Locked, not hidden: a folder the subject cannot open, or any path below one, is locked. Only a
		// path in a readable folder can be missing. The root has no node: it answers `missing` when the
		// subject can open it.
		const access = await files_db_get_path_access(ctx, { ...args, path: args.folderPath });
		if (access.status === "locked") return { kind: "problem" as const, name: "folder_locked" as const };
		if (access.status === "missing" && args.folderPath !== "/") {
			return { kind: "problem" as const, name: "folder_missing" as const };
		}
		if (access.status === "found" && access.node.kind !== "folder") {
			return { kind: "problem" as const, name: "not_a_folder" as const };
		}

		return {
			kind: "start" as const,
			folderNodeId: access.status === "found" ? access.node._id : null,
			searchGeneration: await files_saved_placement_db_get_search_generation(ctx.db, args),
		};
	},
});

export type files_nodes_get_query_search_start_Result =
	typeof get_query_search_start extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

const search_saved_metadata_page_validator = v.object({
	page: v.array(
		v.union(
			v.object({
				kind: doc(app_convex_schema, "files_nodes").fields.kind,
				nodeId: v.id("files_nodes"),
				path: doc(app_convex_schema, "files_nodes").fields.path,
				contentType: doc(app_convex_schema, "files_nodes").fields.contentType,
				locked: v.boolean(),
			}),
			search_saved_metadata_problem_validator,
		),
	),
	cursor: v.union(v.string(), v.null()),
	isDone: v.boolean(),
});

type search_saved_metadata_Result =
	| { _yay: Infer<typeof search_saved_metadata_page_validator>; _nay?: undefined }
	| { _nay: { message: string }; _yay?: undefined };

/**
 * The `value_store` value of a `search_saved_metadata` cursor. `kind` keeps out other values, like a
 * Bash cursor.
 */
const search_saved_metadata_cursor_schema = z.object({
	kind: z.literal("search_saved_metadata"),
	searchGeneration: z.number(),
	cursor: z.string(),
});

/**
 * The search box's custom-field search: one page of saved rows. It runs the walk of Bash `meta
 * search` (`files_pending_overlay_list`), so it reads nothing under a folder the caller cannot open.
 * `prefix` and `range` take no folder. The rows are a snapshot, not reactive. The cursor is a
 * `value_store` id, bound to the search view.
 *
 * A guest (a member who cannot open the workspace root) searches only inside a folder shared with
 * them. Their search of the whole workspace gets a problem row.
 */
export const search_saved_metadata = action({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		searchGeneration: v.optional(v.number()),
		// One plan of `files_search_query_to_plans`. A chip with two plans is two calls.
		plan: files_metadata_search_plan_validator,
		folderPath: v.optional(v.string()),
		numItems: v.number(),
		cursor: v.union(v.string(), v.null()),
	},
	returns: v_result({ _yay: search_saved_metadata_page_validator }),
	handler: async (ctx, args): Promise<search_saved_metadata_Result> => {
		const start = await ctx.runQuery(internal.files_nodes.get_search_saved_metadata_start, {
			membershipId: args.membershipId,
			plan: args.plan,
			folderPath: args.folderPath,
		});
		if (start?.kind !== "start") return Result({ _yay: { page: start ? [start] : [], cursor: null, isDone: true } });
		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_search_metadata", key: start.userId });
		if (rateLimit) return Result({ _nay: { message: rateLimit.message } });
		let stored: z.infer<typeof search_saved_metadata_cursor_schema> | null = null;
		if (args.cursor !== null) {
			const value = await ctx.runQuery(internal.value_store.get, { id: args.cursor });
			if (!value) return Result({ _nay: { message: "This search expired. Search again." } });
			let raw: unknown = null;
			try {
				raw = JSON.parse(value.value);
			} catch {
				// Not JSON: not a cursor of this search.
			}
			const parsed = search_saved_metadata_cursor_schema.safeParse(raw);
			if (!parsed.success) return Result({ _nay: { message: "This search cursor is not valid. Search again." } });
			stored = parsed.data;
		}
		// A page of another search view could skip or repeat rows.
		if ((stored?.searchGeneration ?? args.searchGeneration ?? start.searchGeneration) !== start.searchGeneration) {
			return Result({ _nay: { message: "The saved search view changed. Search again." } });
		}
		const result = await files_pending_overlay_list(ctx, {
			organizationId: start.organizationId,
			workspaceId: start.workspaceId,
			visibilityUserId: start.userId,
			subject: { kind: "user", userId: start.userId, plugin: null },
			folderPath: args.folderPath ?? "/",
			mode: "metadata",
			plan: args.plan,
			order: "asc",
			// `prefix` and `range` read the whole open area by value, so only a caller who can open the
			// workspace root may run them. The start query above already refuses a guest. This check runs
			// in the same transaction as the read, so a role change between the two calls opens no gap.
			// `eq` and `exists` get the same check from the walk's own start.
			requireRoot: args.plan.op === "prefix" || args.plan.op === "range",
			numItems: Math.min(args.numItems, SEARCH_SAVED_MAX_ITEMS),
			cursor: stored?.cursor ?? null,
		});
		if (result._nay) return Result({ _nay: { message: result._nay.message } });
		// No overlay user, so every row is saved.
		const page = result._yay.items.flatMap((item) =>
			item.target.kind === "saved"
				? [
						{
							kind: item.kind,
							nodeId: item.target.id,
							path: item.path,
							contentType: item.contentType,
							locked: item.locked,
						},
					]
				: [],
		);
		const cursor =
			result._yay.continueCursor === null
				? null
				: await ctx.runMutation(internal.value_store.put, {
						value: JSON.stringify({
							kind: "search_saved_metadata",
							searchGeneration: start.searchGeneration,
							cursor: result._yay.continueCursor,
						} satisfies z.infer<typeof search_saved_metadata_cursor_schema>),
						userId: start.userId,
						ttl: SEARCH_SAVED_CURSOR_TTL_MS,
					});
		return Result({ _yay: { page, cursor, isDone: cursor === null } });
	},
});

export const profile_text_search_files = internalAction({
	args: {
		...text_search_args,
		numItems: v.number(),
		cursor: paginationOptsValidator.fields.cursor,
	},
	returns: v.object({
		durationMs: v.number(),
		itemCount: v.number(),
		continueCursor: v.string(),
		isDone: v.boolean(),
		firstPaths: v.array(v.string()),
	}),
	handler: async (ctx, args) => {
		const startedAt = Date.now();
		const result: files_nodes_text_search_files_Result = await ctx.runQuery(
			internal.files_nodes.text_search_files,
			args,
		);
		return {
			durationMs: Date.now() - startedAt,
			itemCount: result.items.length,
			continueCursor: result.continueCursor,
			isDone: result.isDone,
			firstPaths: result.items.slice(0, 5).map((item) => item.path),
		};
	},
});

export const get_file_snapshots_list = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		nodeId: v.id("files_nodes"),
		showArchived: v.boolean(),
	},
	returns: v.object({
		snapshots: v.array(doc(app_convex_schema, "files_snapshots")),
	}),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			throw convex_error({ message: "Unauthenticated" });
		}
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return {
				snapshots: [],
			};
		}

		// Against the node, not the workspace: a file's version list says when it changed and how
		// often, and a restricted file must not answer that to everybody in the workspace.
		const authorized = await access_control_db_authorize_node(ctx, {
			userAuth,
			membership,
			nodeId: args.nodeId,
			permission: "content.read",
		});
		if (authorized._nay) {
			return {
				snapshots: [],
			};
		}

		const snapshots = await ctx.db
			.query("files_snapshots")
			.withIndex("by_organization_workspace_fileNode_archivedAt", (q) => {
				const qBase = q
					.eq("organizationId", membership.organizationId)
					.eq("workspaceId", membership.workspaceId)
					.eq("fileNodeId", args.nodeId);

				const qFinal = args.showArchived ? qBase.gt("archivedAt", 0) : qBase.lte("archivedAt", 0);

				return qFinal;
			})
			.order("desc")
			.collect();

		return {
			snapshots,
		};
	},
});

export const get_file_snapshot = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		nodeId: v.id("files_nodes"),
		snapshotId: v.id("files_snapshots"),
	},
	returns: v.union(doc(app_convex_schema, "files_snapshots"), v.null()),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			throw convex_error({ message: "Unauthenticated" });
		}
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return null;
		}

		const authorized = await access_control_db_authorize_node(ctx, {
			userAuth,
			membership,
			nodeId: args.nodeId,
			permission: "content.read",
		});
		if (authorized._nay) {
			return null;
		}

		const snapshot = await ctx.db.get("files_snapshots", args.snapshotId);
		if (!snapshot) {
			return null;
		}

		if (
			snapshot.organizationId !== membership.organizationId ||
			snapshot.workspaceId !== membership.workspaceId ||
			snapshot.fileNodeId !== args.nodeId
		) {
			return null;
		}

		return snapshot;
	},
});

export async function db_get_file_snapshot_content(
	ctx: QueryCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		nodeId: Id<"files_nodes">;
		snapshotId: Id<"files_snapshots">;
	},
) {
	const snapshot = await ctx.db.get("files_snapshots", args.snapshotId);
	if (
		!snapshot ||
		snapshot.organizationId !== args.organizationId ||
		snapshot.workspaceId !== args.workspaceId ||
		snapshot.fileNodeId !== args.nodeId
	) {
		return null;
	}

	const asset = await ctx.db
		.get("files_r2_assets", snapshot.assetId)
		.then((asset) =>
			asset && asset.organizationId === args.organizationId && asset.workspaceId === args.workspaceId ? asset : null,
		);
	if (!asset) {
		return null;
	}

	return {
		asset,
		snapshotId: snapshot._id,
		_creationTime: snapshot._creationTime,
		contentType: snapshot.contentType,
		yjsRootKind: snapshot.yjsRootKind,
		collaborationEnabled: snapshot.collaborationEnabled,
	};
}

export const get_data_for_create_file_snapshot_content_url = internalQuery({
	args: {
		userId: v.id("users"),
		membershipId: v.id("organizations_workspaces_users"),
		nodeId: v.id("files_nodes"),
		snapshotId: v.id("files_snapshots"),
	},
	returns: v.union(
		v.object({
			asset: doc(app_convex_schema, "files_r2_assets"),
			snapshotId: v.id("files_snapshots"),
			_creationTime: v.number(),
			/**
			 * The version's own content type. The signer pins the served type from it.
			 */
			contentType: doc(app_convex_schema, "files_snapshots").fields.contentType,
			yjsRootKind: doc(app_convex_schema, "files_snapshots").fields.yjsRootKind,
			collaborationEnabled: doc(app_convex_schema, "files_snapshots").fields.collaborationEnabled,
			/**
			 * The AUTHORIZED node's name, for the disposition file name. The signer must use this
			 * server-resolved value, never a caller-supplied name.
			 */
			fileName: v.string(),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const membership = await organizations_db_get_membership(ctx, {
			userId: args.userId,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return null;
		}

		const authorized = await access_control_db_authorize_node(ctx, {
			userAuth: { id: args.userId },
			membership,
			nodeId: args.nodeId,
			permission: "content.read",
		});
		if (authorized._nay) {
			return null;
		}

		const snapshotContent = await db_get_file_snapshot_content(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			nodeId: args.nodeId,
			snapshotId: args.snapshotId,
		});
		if (!snapshotContent) {
			return null;
		}

		return {
			...snapshotContent,
			fileName: authorized._yay.fileNode.name,
		};
	},
});

type get_data_for_create_file_snapshot_content_url_Result =
	typeof get_data_for_create_file_snapshot_content_url extends RegisteredQuery<
		infer _Visibility,
		infer _Args,
		infer ReturnValue
	>
		? Awaited<ReturnValue>
		: never;

export const create_file_snapshot_content_url = action({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		nodeId: v.id("files_nodes"),
		snapshotId: v.id("files_snapshots"),
	},
	returns: v.union(
		v.object({
			url: v.string(),
			snapshotId: v.id("files_snapshots"),
			_creationTime: v.number(),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			throw convex_error({ message: "Unauthenticated" });
		}

		const data = (await ctx.runQuery(internal.files_nodes.get_data_for_create_file_snapshot_content_url, {
			userId: userAuth.id,
			membershipId: args.membershipId,
			nodeId: args.nodeId,
			snapshotId: args.snapshotId,
		})) as get_data_for_create_file_snapshot_content_url_Result;
		if (!data) {
			return null;
		}
		if (!data.asset.r2Key) {
			const errorMessage = "snapshot.assetId points to an asset without r2Key";
			const errorData = {
				nodeId: args.nodeId,
				snapshotId: args.snapshotId,
				assetId: data.asset._id,
			};
			console.error(errorMessage, errorData);
			throw should_never_happen(errorMessage, errorData);
		}

		// A presigned R2 GET has no nosniff/CSP, so the pinned type plus the disposition below is
		// the whole defense. The type is the version's own stored type, and the name is the
		// authorized node name the query returned, never a caller-supplied name.
		const serving = files_get_signed_download_serving({ contentType: data.contentType, fileName: data.fileName });
		return {
			url: await r2.getUrl(data.asset.r2Key, {
				expiresIn: 15 * 60,
				responseContentType: serving.responseContentType,
				responseContentDisposition: serving.responseContentDisposition,
			}),
			snapshotId: data.snapshotId,
			_creationTime: data._creationTime,
		};
	},
});

export const archive_snapshot = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		snapshotId: v.id("files_snapshots"),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_snapshot_write", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message } });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return Result({ _yay: null });
		}

		// The snapshot comes first here, because the permission belongs to the file it is a version of.
		// This mutation takes only a snapshot id, so there is no node to check until it is loaded.
		const snapshot = await ctx.db.get("files_snapshots", args.snapshotId);
		if (
			!snapshot ||
			snapshot.organizationId !== membership.organizationId ||
			snapshot.workspaceId !== membership.workspaceId
		) {
			return Result({ _yay: null });
		}

		const authorized = await access_control_db_authorize_node(ctx, {
			userAuth,
			membership,
			nodeId: snapshot.fileNodeId,
			permission: "content.write",
		});
		if (authorized._nay) {
			return authorized;
		}

		// A read-only file still allows snapshot reads and downloads.
		// Archiving a snapshot changes version history, so it is blocked.
		const nodeWritable = await files_nodes_db_require_user_writable(ctx, {
			node: authorized._yay.fileNode,
			userId: userAuth.id,
		});
		if (nodeWritable._nay) {
			return nodeWritable;
		}

		await ctx.db.patch("files_snapshots", args.snapshotId, {
			archivedAt: Date.now(),
		});

		return Result({ _yay: null });
	},
});

export const unarchive_snapshot = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		snapshotId: v.id("files_snapshots"),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_snapshot_write", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message } });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return Result({ _yay: null });
		}

		// Same order as `archive_snapshot`: the snapshot names the file, and the file carries the
		// permission.
		const snapshot = await ctx.db.get("files_snapshots", args.snapshotId);
		if (
			!snapshot ||
			snapshot.organizationId !== membership.organizationId ||
			snapshot.workspaceId !== membership.workspaceId
		) {
			return Result({ _yay: null });
		}

		const authorized = await access_control_db_authorize_node(ctx, {
			userAuth,
			membership,
			nodeId: snapshot.fileNodeId,
			permission: "content.write",
		});
		if (authorized._nay) {
			return authorized;
		}

		// A read-only file still allows snapshot reads.
		// Restoring an archived snapshot changes version history, so it is blocked.
		const nodeWritable = await files_nodes_db_require_user_writable(ctx, {
			node: authorized._yay.fileNode,
			userId: userAuth.id,
		});
		if (nodeWritable._nay) {
			return nodeWritable;
		}

		await ctx.db.patch("files_snapshots", args.snapshotId, {
			archivedAt: 0,
		});
		return Result({ _yay: null });
	},
});

/**
 * Refusal message returned while a durable shape/state marker is set on the node. All three
 * update writers refuse new edits until the operator repair clears the marker.
 */
export const files_yjs_NODE_NEEDS_REPAIR_MESSAGE = "File is not accepting new edits until an operator repairs it";

/**
 * The shared reserve-and-increment gate for the three `files_yjs_updates` writers (door 1,
 * snapshot restore, public fill). Every sequence increment inserts exactly one update doc, so
 * this helper also maintains the aggregate unmaterialized counters (absent means 0).
 *
 * Refusals happen BEFORE the sequence increment, so a refused write leaves no bumped
 * `lastSequence` without an update doc:
 * - empty or over-`files_MAX_YJS_WIRE_BYTES` docs are rejected (the trusted writers skip door
 *   1's content scan, but every stored doc must stay under the Convex value cap);
 * - while a durable shape/state marker is set on the node, all writers refuse until repair;
 * - when the aggregate byte/count budget would be crossed, schedule immediate materialization
 *   and return a visible retry message without a sequence or update write.
 */
export async function yjs_reserve_and_increment_last_sequence(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		nodeId: Id<"files_nodes">;
		userId: Id<"users">;
		/**
		 * Refuse when this write was built for a Yjs document that the file no longer uses.
		 */
		expectedYjsLastSequenceId: Id<"files_yjs_docs_last_sequences">;
		/** Byte size of the `files_yjs_updates.update` value the caller inserts at the new sequence. */
		updateByteLength: number;
	},
) {
	if (args.updateByteLength === 0) {
		return Result({ _nay: { message: "Empty update" } });
	}
	if (args.updateByteLength > files_MAX_YJS_WIRE_BYTES) {
		return Result({ _nay: { message: "Update too large" } });
	}

	const fileNode = await files_saved_placement_db_get_node(ctx.db, args.nodeId);
	if (
		!fileNode ||
		fileNode.organizationId !== args.organizationId ||
		fileNode.workspaceId !== args.workspaceId ||
		!files_node_has_editable_yjs_state(fileNode)
	) {
		return Result({ _nay: { message: "Not found" } });
	}
	if (fileNode.yjsLastSequenceId !== args.expectedYjsLastSequenceId) {
		return Result({
			_nay: {
				message: "This file changed while you were editing. Copy your local changes before reloading, then try again.",
			},
		});
	}
	// A durable refusal marker means materialization already refused this file's state and an
	// operator repair is the only exit; accepting more updates would only grow the broken log.
	if (fileNode.contentShapeMismatchAt !== null || fileNode.contentYjsStateTooLargeByteSize !== null) {
		return Result({ _nay: { message: files_yjs_NODE_NEEDS_REPAIR_MESSAGE } });
	}

	const lastSequenceData = await files_saved_placement_db_get_sequence(ctx.db, fileNode);
	if (
		!lastSequenceData ||
		lastSequenceData.organizationId !== args.organizationId ||
		lastSequenceData.workspaceId !== args.workspaceId ||
		lastSequenceData.fileNodeId !== args.nodeId
	) {
		const errorMessage = "fileNode.yjsLastSequenceId points to a missing or mismatched last-sequence doc";
		console.error(errorMessage, { nodeId: args.nodeId, yjsLastSequenceId: args.expectedYjsLastSequenceId });
		throw should_never_happen(errorMessage, {
			nodeId: args.nodeId,
			yjsLastSequenceId: args.expectedYjsLastSequenceId,
		});
	}

	// Enforce the aggregate budget before the increment. On a would-cross, materialize what is
	// already stored right away and ask the caller to retry: nothing is written here, so the
	// refusal cannot leave a bumped sequence behind.
	if (lastSequenceData) {
		const nextCount = lastSequenceData.unmaterializedUpdateCount + 1;
		const nextBytes = lastSequenceData.unmaterializedUpdateBytes + args.updateByteLength;
		if (
			nextCount > files_MAX_UNMATERIALIZED_YJS_UPDATE_COUNT ||
			nextBytes > files_MAX_UNMATERIALIZED_YJS_UPDATE_BYTES
		) {
			// A settle marker (too-large text) means materialization completes without
			// advancing the committed content, so the counters can never
			// shrink and "retry in a moment" would be permanently false. The repair path is the
			// only exit in that state, so return the repair message instead of enqueueing a
			// materialization that would settle again without freeing budget.
			if (fileNode.contentTooLargeByteSize !== null) {
				return Result({ _nay: { message: files_yjs_NODE_NEEDS_REPAIR_MESSAGE } });
			}
			await enqueue_file_content_materialization(ctx, {
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				nodeId: args.nodeId,
				userId: args.userId,
				targetSequence: lastSequenceData.lastSequence,
				delayMs: 0,
			});
			return Result({ _nay: { message: files_yjs_COMPACTION_RETRY_MESSAGE } });
		}
	}

	await ctx.db.patch("files_yjs_docs_last_sequences", lastSequenceData._id, {
		lastSequence: lastSequenceData.lastSequence + 1,
		unmaterializedUpdateCount: lastSequenceData.unmaterializedUpdateCount + 1,
		unmaterializedUpdateBytes: lastSequenceData.unmaterializedUpdateBytes + args.updateByteLength,
	});

	return Result({
		_yay: {
			...lastSequenceData,
			lastSequence: lastSequenceData.lastSequence + 1,
			unmaterializedUpdateCount: lastSequenceData.unmaterializedUpdateCount + 1,
			unmaterializedUpdateBytes: lastSequenceData.unmaterializedUpdateBytes + args.updateByteLength,
		},
	});
}

export async function files_db_yjs_push_update(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		nodeId: Id<"files_nodes">;
		update: ArrayBuffer;
		sessionId: string;
		userId: Id<"users">;
		expectedYjsLastSequenceId: Id<"files_yjs_docs_last_sequences">;
		/**
		 * The shape stored on the node (`textKind`). Both callers already hold the node; this
		 * function does not load it, so the scan below needs the value here.
		 */
		rootKind: files_YjsRootKind;
		/**
		 * True for one-shot commits (save/accept) so committed chunks refresh right away
		 * and readers do not see stale content. False for live editor keystreams:
		 * materialization keeps the 30s debounce (each push reschedules the job).
		 */
		materializeImmediately: boolean;
	},
) {
	// Door 1: the byte checks and the content scan are the FIRST statements — above every write.
	// `yjs_reserve_and_increment_last_sequence` writes, and a returning Convex mutation commits,
	// so a scan placed between the increment and the insert would commit a bumped `lastSequence`
	// with no `files_yjs_updates` doc on every refusal. The raw byte checks also run before the
	// first decode so an oversized payload is never decoded.
	// Zero bytes are not a legal wire no-op: merging a stored zero-byte update into the next
	// snapshot throws forever. The canonical two-byte v1 no-op remains legal.
	if (args.update.byteLength === 0) {
		return Result({ _nay: { message: "Empty update" } });
	}
	if (args.update.byteLength > files_MAX_YJS_WIRE_BYTES) {
		return Result({ _nay: { message: "Update too large" } });
	}
	const scan = files_yjs_scan_client_update({ update: new Uint8Array(args.update), rootKind: args.rootKind });
	if (scan._nay) {
		// Log with the node id here: the shared scan has no id to log. Keep the content kinds
		// only — the update's bytes were refused, so nothing else is safe to log.
		console.warn("Refused client Yjs update", {
			nodeId: args.nodeId,
			rootKind: args.rootKind,
			message: scan._nay.message,
			cause: scan._nay.cause,
		});
		return scan;
	}

	const now = Date.now();

	const reserved = await yjs_reserve_and_increment_last_sequence(ctx, {
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
		nodeId: args.nodeId,
		userId: args.userId,
		expectedYjsLastSequenceId: args.expectedYjsLastSequenceId,
		updateByteLength: args.update.byteLength,
	});
	if (reserved._nay) {
		return reserved;
	}
	const newSequenceData = reserved._yay;

	await ctx.db.insert("files_yjs_updates", {
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
		fileNodeId: args.nodeId,
		sequence: newSequenceData.lastSequence,
		update: args.update,
		origin: {
			type: "USER_EDIT",
			sessionId: args.sessionId,
		},
		createdBy: args.userId,
		createdAt: now,
	});

	const snapshotScheduleDelayMs = args.materializeImmediately
		? 0
		: newSequenceData.lastSequence > 0 && newSequenceData.lastSequence % 50 === 0
			? 0
			: 30_000;

	await enqueue_file_content_materialization(ctx, {
		userId: args.userId,
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
		nodeId: args.nodeId,
		targetSequence: newSequenceData.lastSequence,
		delayMs: snapshotScheduleDelayMs,
	});

	return Result({ _yay: { newSequence: newSequenceData.lastSequence } });
}

export const yjs_push_update = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		nodeId: v.id("files_nodes"),
		update: v.bytes(),
		sessionId: v.string(),
		expectedYjsLastSequenceId: v.id("files_yjs_docs_last_sequences"),
	},
	returns: v_result({
		_yay: v.object({
			newSequence: v.number(),
		}),
	}),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_yjs_push_update", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message } });
		}

		const user = await ctx.db.get("users", userAuth.id);
		if (!user) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}
		const membership = await organizations_db_get_membership(ctx, {
			userId: user._id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		const fileNode = await files_saved_placement_db_get_node(ctx.db, args.nodeId);
		if (!fileNode) {
			return Result({ _nay: { message: "Not found" } });
		}
		if (fileNode.organizationId !== membership.organizationId || fileNode.workspaceId !== membership.workspaceId) {
			return Result({ _nay: { message: "Unauthorized" } });
		}
		if (!files_node_has_editable_yjs_state(fileNode)) {
			return Result({ _nay: { message: "Not found" } });
		}

		const authorized = await access_control_db_authorize_membership(ctx, {
			userAuth,
			membership,
			permission: "content.write",
			fileNode,
		});
		if (authorized._nay) {
			return authorized;
		}

		// Check the current lock before reserving a sequence.
		// An old lock does not matter after the file becomes writable again.
		const writable = await files_nodes_db_require_user_writable(ctx, { node: fileNode, userId: userAuth.id });
		if (writable._nay) {
			return writable;
		}
		// Answer before the write guard throws, so the editor can keep the edit and say why it waits.
		const busy = await files_move_reservations_db_check(ctx.db, { source: { kind: "saved", id: fileNode._id } });
		if (busy._nay) return busy;

		const organization = await ctx.db.get("organizations", membership.organizationId);
		if (!organization) {
			const errorMessage = "membership.organizationId points to a missing organizations doc";
			const errorData = {
				membershipId: membership._id,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				nodeId: args.nodeId,
			};
			console.error(errorMessage, errorData);
			throw should_never_happen(errorMessage, errorData);
		}
		const billedUserId = billing_pick_billed_user_id({
			userId: user._id,
			organization,
		});
		const billedUser = await ctx.db.get("users", billedUserId);
		if (!billedUser) {
			const errorMessage = "billedUserId points to a missing users doc";
			const errorData = {
				userId: user._id,
				organizationId: organization._id,
				billedUserId,
			};
			console.error(errorMessage, errorData);
			throw should_never_happen(errorMessage, errorData);
		}

		const check = await billing_db_check_credits(ctx, {
			userId: billedUser._id,
			minimumRequiredCents: 1,
		});
		if (!check.hasCredits) {
			return Result({
				_nay: {
					message: "Insufficient funds",
				},
			});
		}

		const pushResult = await files_db_yjs_push_update(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			nodeId: args.nodeId,
			update: args.update,
			sessionId: args.sessionId,
			userId: user._id,
			expectedYjsLastSequenceId: args.expectedYjsLastSequenceId,
			rootKind: fileNode.textKind,
			// Live editor keystream: keep the materialization debounce.
			materializeImmediately: false,
		});
		if (pushResult._nay) {
			// Log the cause and return a message-only `_nay`; a `cause` field would fail the
			// `v_result` returns validator this Result crosses.
			if (pushResult._nay.cause !== undefined) {
				console.warn("Client Yjs update push refused", {
					nodeId: args.nodeId,
					message: pushResult._nay.message,
					cause: pushResult._nay.cause,
				});
				return Result({ _nay: { message: pushResult._nay.message } });
			}
			return pushResult;
		}

		// Bill with the lineage id too. Turning collaboration off and on again starts a new lineage
		// at sequence 0, so the sequence alone would repeat an id Polar has already seen.
		const saveVersion = `${args.expectedYjsLastSequenceId}:${pushResult._yay.newSequence}`;
		await billing_ingest_events(ctx, {
			billedUserEvents: [
				{
					billedUser,
					event: billing_event({
						name: "file_save",
						externalCustomerId: billedUser._id,
						externalMemberId: user._id,
						externalId: composite_id(
							"billing",
							"file_save",
							billedUser._id,
							user._id,
							membership.organizationId,
							membership.workspaceId,
							args.nodeId,
							saveVersion,
						),
						metadata: {
							amount: 1,
							actorUserId: user._id,
							billedUserId: billedUser._id,
							organizationId: fileNode.organizationId,
							workspaceId: fileNode.workspaceId,
							nodeId: args.nodeId,
							version: saveVersion,
						},
					}),
				},
			],
		});

		return pushResult;
	},
});

// #region snapshots

const SNAPSHOT_CLEANUP_BATCH_SIZE = 200;

/**
 * Internal mutation to cleanup old snapshots based on retention rules.
 * Runs daily at 5AM UTC via cron job. Each run scans one bounded newest-first page of the 60-day
 * window and reschedules itself with the page cursor until the window is covered, so the mutation
 * stays inside Convex transaction limits no matter how many snapshots exist.
 *
 * Retention rules:
 * - Older than 30 days: keep only the last snapshot for each week
 * - Older than 7 days (but <= 30 days): keep only the last snapshot for each day
 * - Older than 1 day (but <= 7 days): keep only the last snapshot each hour
 * - <= 1 day old: keep all snapshots
 */
export const cleanup_old_snapshots = internalMutation({
	args: {
		/**
		 * Sweep wall time (ms). The first run leaves it unset and uses `Date.now()`. Continuation
		 * runs pass the first run's value along so the 60-day scan bound stays identical across
		 * batches and the pagination cursor stays valid. Tests may set it to pin the window.
		 */
		now: v.optional(v.number()),
		batchSize: v.optional(v.number()),
		cursor: v.optional(v.string()),
	},
	returns: v.object({
		deletedCount: v.number(),
		done: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const now = args.now ?? Date.now();
		const batchSize = Math.min(Math.max(args.batchSize ?? SNAPSHOT_CLEANUP_BATCH_SIZE, 1), 1000);
		const timestamp60DaysAgo = now - 60 * date_MS_DAY;

		const page = await ctx.db
			.query("files_snapshots")
			.withIndex("by_creation_time", (q) => q.gte("_creationTime", timestamp60DaysAgo))
			.order("desc")
			.paginate({ numItems: batchSize, cursor: args.cursor ?? null });

		// The per-slot dedup set restarts empty on every batch. When a slot's newest snapshot
		// landed in an earlier batch, the first same-slot snapshot of this batch is kept as if it
		// were the newest, so a page boundary can only over-retain: deleting still requires a newer
		// same-slot snapshot inside this same batch. The next daily sweep prunes those leftovers
		// once page boundaries move.
		const latestSnapshotNodeIdWithTimeSlot = new Set<string>();
		const snapshotsToDelete: Array<{
			snapshotId: Id<"files_snapshots">;
			assetId: Id<"files_r2_assets">;
			r2Key: string;
		}> = [];

		for (const snapshot of page.page) {
			const age = now - snapshot._creationTime;
			let keepSnapshot = false;

			// If the snapshot is less than 1 day old, keep it
			if (age <= date_MS_DAY) {
				keepSnapshot = true;
			} else {
				// If the snapshot is older than 1 day, we need to determine the time slot it belongs to
				let bucketTimestamp: number;

				if (age > date_MS_DAYS_30) {
					bucketTimestamp = date_get_week_start_timestamp(snapshot._creationTime);
				} else if (age > date_MS_WEEK) {
					bucketTimestamp = date_get_day_start_timestamp(snapshot._creationTime);
				} else {
					bucketTimestamp = date_get_hour_start_timestamp(snapshot._creationTime);
				}

				// If this is the first snapshot for this time slot, it means it's the latest
				// therefore we keep it
				const snapshotTimeSlotKey = `${snapshot.fileNodeId}::${bucketTimestamp}`;
				if (!latestSnapshotNodeIdWithTimeSlot.has(snapshotTimeSlotKey)) {
					latestSnapshotNodeIdWithTimeSlot.add(snapshotTimeSlotKey);
					keepSnapshot = true;
				}
			}

			if (keepSnapshot) {
				continue;
			}

			// Never delete the snapshot the node points at: it holds the file's current bytes and
			// must stay downloadable. The newest-first rule alone is not safe here: a restore
			// writes two snapshots in one transaction, so they share the same creation time.
			const node = await ctx.db.get("files_nodes", snapshot.fileNodeId);
			if (node?.assetId === snapshot.assetId) {
				continue;
			}
			if (await files_content_retention_db_uses_asset(ctx.db, snapshot.assetId)) continue;
			const claim = await ctx.db
				.query("files_move_asset_claims")
				.withIndex("by_asset", (q) => q.eq("assetId", snapshot.assetId))
				.first();
			if (claim) continue;
			// A Move can hold the file without claiming its older versions.
			if (await files_move_reservations_db_find_blocker(ctx.db, { source: { kind: "saved", id: snapshot.fileNodeId } }))
				continue;

			const asset = await ctx.db.get("files_r2_assets", snapshot.assetId);
			// Keep every old version of a stored file (an upload, a pasted or a restored copy). A Replace
			// writes the version of the old bytes together with the version of the new ones. So both fall in
			// the same time slot, and the slot rule would always delete the original one day later.
			if (asset?.kind === "upload" || asset?.kind === "content") continue;
			if (
				!asset ||
				asset.organizationId !== snapshot.organizationId ||
				asset.workspaceId !== snapshot.workspaceId ||
				asset.kind !== "content_snapshot"
			) {
				const errorMessage = "snapshot.assetId points to a missing or mismatched files_r2_assets doc";
				const errorData = {
					snapshotId: snapshot._id,
					assetId: snapshot.assetId,
				};
				console.error(errorMessage, errorData);
				throw should_never_happen(errorMessage, errorData);
			}
			if (!asset.r2Key) {
				const errorMessage = "snapshotAsset.r2Key is not set";
				const errorData = {
					snapshotId: snapshot._id,
					assetId: asset._id,
				};
				console.error(errorMessage, errorData);
				throw should_never_happen(errorMessage, errorData);
			}

			snapshotsToDelete.push({
				snapshotId: snapshot._id,
				assetId: asset._id,
				r2Key: asset.r2Key,
			});
		}

		await Promise.all(snapshotsToDelete.map((snapshot) => r2.deleteObject(ctx, snapshot.r2Key)));
		await Promise.all(snapshotsToDelete.map((snapshot) => ctx.db.delete("files_snapshots", snapshot.snapshotId)));
		await Promise.all(snapshotsToDelete.map((snapshot) => ctx.db.delete("files_r2_assets", snapshot.assetId)));

		if (!page.isDone) {
			await ctx.scheduler.runAfter(0, internal.files_nodes.cleanup_old_snapshots, {
				now,
				batchSize: args.batchSize,
				cursor: page.continueCursor,
			});
		}

		return { deletedCount: snapshotsToDelete.length, done: page.isDone };
	},
});

// #endregion snapshots

// #region tests
if (process.env.NODE_ENV === "test" && import.meta.vitest) {
	const { describe, expect, test } = import.meta.vitest;

	const grepTestFileNodeId = "grep-test-file-node" as Id<"files_nodes">;
	const matchMarkdownTestScannerOptions = {
		target: { kind: "saved" as const, id: grepTestFileNodeId },
		invert: false,
		before: 0,
		after: 0,
	};

	function grepTestLineNumberAt(content: string, offset: number) {
		return content.slice(0, offset).split("\n").length;
	}

	function grepTestChunks(content: string, splitIndexes: number[] = []) {
		const chunks: Array<{
			chunkIndex: number;
			startIndex: number;
			endIndex: number;
			lineStart: number;
			lineEnd: number;
			textChunk: string;
		}> = [];
		let startIndex = 0;
		for (const [chunkIndex, endIndex] of [...splitIndexes, content.length].entries()) {
			chunks.push({
				chunkIndex,
				startIndex,
				endIndex,
				lineStart: grepTestLineNumberAt(content, startIndex),
				lineEnd: grepTestLineNumberAt(content, endIndex),
				textChunk: content.slice(startIndex, endIndex),
			});
			startIndex = endIndex;
		}
		return chunks;
	}

	async function* grepTestChunkIterator(
		chunks: Array<{
			chunkIndex: number;
			startIndex?: number;
			endIndex?: number;
			lineStart?: number;
			lineEnd?: number;
			textChunk?: string;
			plainTextChunk?: string;
		}>,
	) {
		for (const chunk of chunks) {
			yield chunk;
		}
	}

	async function* lineRangeTestChunkIterator(
		chunks: Array<{
			startIndex: number;
			endIndex: number;
			lineStart: number;
			lineEnd: number;
			textChunk: string;
		}>,
	) {
		for (const chunk of chunks) {
			yield chunk;
		}
	}

	async function grepTestScan(
		content: string,
		args: {
			pattern: string;
			ignoreCase?: boolean;
			invert?: boolean;
			before?: number;
			after?: number;
			splitIndexes?: number[];
		},
	) {
		return await match_text_chunks_list(grepTestChunkIterator(grepTestChunks(content, args.splitIndexes)), {
			...matchMarkdownTestScannerOptions,
			pattern: args.pattern,
			invert: args.invert ?? false,
			before: args.before ?? 0,
			after: args.after ?? 0,
			match: {
				kind: "substring",
				needle: args.ignoreCase ? args.pattern.toLowerCase() : args.pattern,
				ignoreCase: args.ignoreCase ?? false,
			},
		});
	}

	describe("chunk line range reads", () => {
		test("line range reads the first page and reports more lines", async () => {
			const result = await files_read_forward_line_range_from_ordered_chunks(
				lineRangeTestChunkIterator([
					{ startIndex: 0, endIndex: 5, lineStart: 1, lineEnd: 2, textChunk: "one\nt" },
					{ startIndex: 5, endIndex: 14, lineStart: 2, lineEnd: 3, textChunk: "wo\nthree\n" },
					{ startIndex: 14, endIndex: 19, lineStart: 4, lineEnd: 4, textChunk: "four\n" },
				]),
				{ startLine: 1, maxLines: 2 },
			);

			expect(result).toEqual({ hasChunks: true, content: "one\ntwo\n", moreLines: true });
		});

		test("line range reads an offset page across chunk boundaries", async () => {
			const result = await files_read_forward_line_range_from_ordered_chunks(
				lineRangeTestChunkIterator([
					{ startIndex: 0, endIndex: 5, lineStart: 1, lineEnd: 2, textChunk: "one\nt" },
					{ startIndex: 5, endIndex: 14, lineStart: 2, lineEnd: 3, textChunk: "wo\nthree\n" },
					{ startIndex: 14, endIndex: 19, lineStart: 4, lineEnd: 4, textChunk: "four\n" },
				]),
				{ startLine: 2, maxLines: 2 },
			);

			expect(result).toEqual({ hasChunks: true, content: "two\nthree\n", moreLines: true });
		});

		test("line range returns null for non-contiguous chunks", async () => {
			const result = await files_read_forward_line_range_from_ordered_chunks(
				lineRangeTestChunkIterator([
					{ startIndex: 0, endIndex: 4, lineStart: 1, lineEnd: 1, textChunk: "one\n" },
					{ startIndex: 6, endIndex: 10, lineStart: 2, lineEnd: 2, textChunk: "two\n" },
				]),
				{ startLine: 1, maxLines: 2 },
			);

			expect(result).toBeNull();
		});

		test("line range gives up when a split line's pieces exceed the scan size bound", async () => {
			// Every piece of a mid-line-split long line reports line 1, so the line-based stop can
			// never fire; only the size bound keeps this read from buffering the whole file.
			const pieceText = "x".repeat(64_000);
			const pieces = Array.from({ length: 5 }, (_, index) => ({
				startIndex: index * pieceText.length,
				endIndex: (index + 1) * pieceText.length,
				lineStart: 1,
				lineEnd: 1,
				textChunk: pieceText,
			}));

			const result = await files_read_forward_line_range_from_ordered_chunks(lineRangeTestChunkIterator(pieces), {
				startLine: 1,
				maxLines: 5,
			});

			expect(result).toBeNull();
		});
	});

	describe("match_text_chunks_list", () => {
		test("finds literal substring matches without context", async () => {
			const content = "alpha\nneedle one\nbeta\nneedle two\n";
			const result = await grepTestScan(content, { pattern: "needle" });

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			expect(result.lines).toEqual([
				{ lineNumber: 2, line: "needle one", matched: true },
				{ lineNumber: 4, line: "needle two", matched: true },
			]);
			expect(result.selectedCount).toBe(2);
			expect(result.scanTruncated).toBe(false);
		});

		test("matches case-insensitively", async () => {
			const content = "alpha\nNeedle one\nbeta\nNEEDLE two\n";
			const result = await grepTestScan(content, { pattern: "needle", ignoreCase: true });

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			expect(result.lines).toEqual([
				{ lineNumber: 2, line: "Needle one", matched: true },
				{ lineNumber: 4, line: "NEEDLE two", matched: true },
			]);
			expect(result.selectedCount).toBe(2);
			expect(result.scanTruncated).toBe(false);
		});

		test("reassembles lines across chunk boundaries", async () => {
			const content = "first\nboundary-needle-line\nlast";
			const result = await grepTestScan(content, {
				pattern: "needle",
				splitIndexes: [content.indexOf("needle") + 2],
			});

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			expect(result.lines).toEqual([{ lineNumber: 2, line: "boundary-needle-line", matched: true }]);
			expect(result.selectedCount).toBe(1);
			expect(result.scanTruncated).toBe(false);
		});

		test("returns no lines for an empty pattern", async () => {
			const result = await grepTestScan("alpha\nbeta\n", { pattern: "" });

			expect(result).toEqual({
				target: { kind: "saved", id: grepTestFileNodeId },
				lines: [],
				selectedCount: 0,
				scanTruncated: false,
				truncatedReason: null,
				nextStartLine: null,
				nextStartIndex: null,
				lastScannedLine: 2,
				lastScannedIndex: 10,
			});
		});

		test("returns null for non-contiguous chunks", async () => {
			const result = await match_text_chunks_list(
				grepTestChunkIterator([
					{ chunkIndex: 0, startIndex: 0, endIndex: 5, textChunk: "hello" },
					{ chunkIndex: 1, startIndex: 6, endIndex: 11, textChunk: "world" },
				]),
				{
					...matchMarkdownTestScannerOptions,
					pattern: "world",
					match: { kind: "substring", needle: "world", ignoreCase: false },
				},
			);

			expect(result).toBeNull();
		});

		test("matches regex over text chunks", async () => {
			const content = "intro\ncritical   alert\noutro\n";
			const result = await match_text_chunks_list(grepTestChunkIterator(grepTestChunks(content)), {
				...matchMarkdownTestScannerOptions,
				pattern: String.raw`critical\s+alert`,
				match: { kind: "regex", regex: /critical\s+alert/u },
			});

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			expect(result.lines).toEqual([{ lineNumber: 2, line: "critical   alert", matched: true }]);
			expect(result.selectedCount).toBe(1);
			expect(result.scanTruncated).toBe(false);
		});

		test("matches regex over plain-text chunks", async () => {
			const result = await match_plain_text_chunks_list(
				grepTestChunkIterator([{ chunkIndex: 0, plainTextChunk: "intro\ncritical alert\noutro\n" }]),
				{
					target: { kind: "saved", id: grepTestFileNodeId },
					pattern: String.raw`critical\s+alert`,
					ignoreCase: false,
					fixedStrings: false,
					invert: false,
				},
			);

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			expect(result.lines).toEqual([{ lineNumber: 2, line: "critical alert", matched: true }]);
			expect(result.selectedCount).toBe(1);
			expect(result.scanTruncated).toBe(false);
		});

		test("returns before and after context", async () => {
			const content = "one\ntwo\nneedle one\nfour\nfive\nneedle two\nseven\n";
			const result = await grepTestScan(content, { pattern: "needle", before: 1, after: 1 });

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			expect(result.lines).toEqual([
				{ lineNumber: 2, line: "two", matched: false },
				{ lineNumber: 3, line: "needle one", matched: true },
				{ lineNumber: 4, line: "four", matched: false },
				{ lineNumber: 5, line: "five", matched: false },
				{ lineNumber: 6, line: "needle two", matched: true },
				{ lineNumber: 7, line: "seven", matched: false },
			]);
			expect(result.selectedCount).toBe(2);
			expect(result.scanTruncated).toBe(false);
		});

		test("returns inverted selections", async () => {
			const content = "keep one\nneedle one\nkeep two\nneedle two\nkeep three\n";
			const result = await grepTestScan(content, { pattern: "needle", invert: true });

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			expect(result.lines).toEqual([
				{ lineNumber: 1, line: "keep one", matched: true },
				{ lineNumber: 3, line: "keep two", matched: true },
				{ lineNumber: 5, line: "keep three", matched: true },
			]);
			expect(result.selectedCount).toBe(3);
			expect(result.scanTruncated).toBe(false);
		});

		test("reports the bounded selected count when the selected cap is hit", async () => {
			const content = Array.from({ length: files_GREP_MAX_MATCHES + 5 }, (_, index) => `needle ${index + 1}`).join(
				"\n",
			);
			const result = await grepTestScan(content, { pattern: "needle" });

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			expect(result.lines).toHaveLength(files_GREP_MAX_MATCHES);
			expect(result.selectedCount).toBe(files_GREP_MAX_MATCHES);
			expect(result.scanTruncated).toBe(true);
			expect(result.truncatedReason).toBe("selected_match_limit_reached");
			expect(result.nextStartLine).toBe(files_GREP_MAX_MATCHES + 1);
		});

		test("starts from a non-zero line window source origin", async () => {
			const content = "one\ntwo\nthree\nneedle four\nneedle five\n";
			const chunks = grepTestChunks(content, [14]).filter((chunk) => chunk.lineEnd >= 4);
			const result = await match_text_chunks_list(grepTestChunkIterator(chunks), {
				...matchMarkdownTestScannerOptions,
				pattern: "needle",
				match: { kind: "substring", needle: "needle", ignoreCase: false },
				window: { kind: "lines", startLine: 4, maxLines: 1 },
			});

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			expect(result.lines).toEqual([{ lineNumber: 4, line: "needle four", matched: true }]);
			expect(result.selectedCount).toBe(1);
			expect(result.scanTruncated).toBe(true);
			expect(result.truncatedReason).toBe("line_window_ended");
			expect(result.nextStartLine).toBe(5);
		});

		test("ends a page before its lines outgrow the output cap and continues at the first line not shown", async () => {
			// Bash cuts longer stdout, so a page past this cap would hide matches the next page skips.
			const lineText = `needle ${"x".repeat(1000)}`;
			const content = Array.from({ length: 90 }, () => lineText).join("\n");
			const result = await grepTestScan(content, { pattern: "needle" });

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			const shown = Math.floor(files_GREP_MAX_OUTPUT_CHARS / (lineText.length + 1));
			expect(result.lines.map((line) => line.lineNumber)).toEqual(
				Array.from({ length: shown }, (_, index) => index + 1),
			);
			expect(result.truncatedReason).toBe("output_line_limit_reached");
			expect(result.nextStartLine).toBe(shown + 1);
		});

		test("stops before an oversized line and returns a slice continuation index", async () => {
			const content = `${"x".repeat(files_GREP_MAX_SCAN_BYTES + 10)}needle\n`;
			const result = await grepTestScan(content, { pattern: "needle" });

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			expect(result.lines).toEqual([]);
			expect(result.scanTruncated).toBe(true);
			expect(result.truncatedReason).toBe("scan_byte_limit_reached");
			expect(result.nextStartIndex).toBe(0);
		});

		test("counts UTF-8 bytes when applying the scan byte cap", async () => {
			const content = `${"é".repeat(Math.floor(files_GREP_MAX_SCAN_BYTES / 2))}needle\n`;
			const result = await grepTestScan(content, { pattern: "needle" });

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			expect(result.lines).toEqual([]);
			expect(result.scanTruncated).toBe(true);
			expect(result.truncatedReason).toBe("scan_byte_limit_reached");
			expect(result.nextStartIndex).toBe(0);
		});

		test("slice window scans inside an oversized line", async () => {
			const prefix = "x".repeat(files_GREP_MAX_SCAN_BYTES + 10);
			const content = `${prefix}needle-end\n`;
			const result = await match_text_chunks_list(grepTestChunkIterator(grepTestChunks(content, [prefix.length - 5])), {
				...matchMarkdownTestScannerOptions,
				pattern: "needle",
				match: { kind: "substring", needle: "needle", ignoreCase: false },
				window: { kind: "slice", startIndex: prefix.length - 5, maxChars: 64 },
			});

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			expect(result.lines).toEqual([{ lineNumber: 1, line: "xxxxxneedle-end", matched: true }]);
			expect(result.selectedCount).toBe(1);
			expect(result.scanTruncated).toBe(false);
		});

		test("reports a slice window that ended before the match", async () => {
			// The slice is the caller's own window, so running out of it is not a cap the scanner hit.
			// It has to be its own reason, because the continuation resumes at a character index rather
			// than at the next line.
			const content = `${"x".repeat(files_GREP_MAX_SCAN_BYTES + 10)}needle-end\n`;
			const result = await match_text_chunks_list(grepTestChunkIterator(grepTestChunks(content)), {
				...matchMarkdownTestScannerOptions,
				pattern: "needle",
				match: { kind: "substring", needle: "needle", ignoreCase: false },
				window: { kind: "slice", startIndex: 0, maxChars: 64 },
			});

			expect(result).not.toBeNull();
			if (!result) throw new Error("expected grep scan result");
			expect(result.lines).toEqual([]);
			expect(result.scanTruncated).toBe(true);
			expect(result.truncatedReason).toBe("slice_window_ended");
			// The next page starts five characters back from the window end, not at it. "needle" is six
			// characters, so a match sitting across the edge would be missed by both pages otherwise.
			expect(result.nextStartIndex).toBe(64 - ("needle".length - 1));
		});
	});
}
// #endregion tests

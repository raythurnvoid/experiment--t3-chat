import {
	paginationOptsValidator,
	paginationResultValidator,
	type RegisteredQuery,
	type WithoutSystemFields,
} from "convex/server";
import { compareValues, v, type Infer } from "convex/values";
import { doc } from "convex-helpers/validators";
import { z } from "zod";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalQuery, query } from "./_generated/server.js";
import { internalMutation, mutation } from "./functions.ts";
import app_convex_schema, {
	files_pending_target_validator,
	files_index_stream_validator,
	files_metadata_entries_validator,
	ai_chat_workspaces_source_validator,
} from "./schema.ts";
import { ai_chat_workspaces_db_authorize_file_scope } from "./ai_chat_workspaces.ts";
import { files_visible_db_create_reader } from "./files_visible_db.ts";
import { files_db_resolve_scope } from "./files_scopes.ts";
import { files_db_authorize_file_read } from "./files_volume_access.ts";
import {
	files_metadata_value_doc_payload,
	files_metadata_committed_field_sort_fields,
	files_metadata_db_write_entries,
} from "./files_metadata_db.ts";
import { files_pending_update_db_update_index_revision } from "./files_pending_updates_db.ts";
import { files_transfer_db_get_entry_version } from "./files_transfer.ts";
import {
	access_control_create_file_checker,
	access_control_db_authorize_membership,
	access_control_db_filter_readable_file_nodes,
	access_control_subject_validator,
} from "./access_control.ts";
import { access_control_subject_reads_drafts } from "../shared/access-control.ts";
import { files_nodes_db_get_tree_reader } from "./files_tree_db.ts";
import { files_nodes_db_require_user_writable } from "../server/files-write-policy.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { rate_limiter_limit_by_key } from "./rate_limiter.ts";
import { Result } from "common/errors-as-values-utils.ts";
import { should_never_happen } from "../shared/shared-utils.ts";
import { server_convex_get_user_fallback_to_anonymous, string_prefix_upper_bound } from "../server/server-utils.ts";
import { convex_error, v_result } from "../server/convex-utils.ts";
import { files_metadata_saved_prefix, files_metadata_typed_fields } from "../server/files-metadata-index.ts";
import { files_index_range_apply } from "../server/files-index-range.ts";
import { files_move_reservations_db_check } from "../server/files-move-reservations.ts";
import { files_metadata_maps_db_read } from "../server/files-metadata-maps.ts";
import { files_saved_content_db_get_tags } from "../server/files-saved-content.ts";
import {
	files_saved_index_db_get_stream,
	files_saved_index_db_get_view,
	files_saved_index_db_get_table_field,
	files_saved_index_check_table_field_source,
	type files_saved_index_ViewTag,
} from "../server/files-saved-index.ts";
import {
	files_metadata_frontmatter_exceeds_index_caps,
	files_metadata_apply_set_and_remove,
	files_metadata_catalog_lower,
	files_metadata_extract_entries,
	files_metadata_METADATA_FIELD_PREFIX,
	files_metadata_parse_entries_yaml,
	files_metadata_validate_remove_keys,
	files_metadata_preflight_frontmatter,
	files_metadata_QUERY_FIELDS_MAX,
	files_metadata_QUERY_ITEMS_CHUNK,
	files_metadata_search_values,
	files_metadata_validate_entries,
	type files_metadata_Entry,
	type files_metadata_SearchPlan,
} from "../shared/files-metadata.ts";
import {
	files_search_query_field_path_is_valid,
	files_search_query_FIELD_PATH_MAX_LENGTH,
} from "../shared/files-search-query.ts";
import { organizations_is_global_organization_id } from "../shared/organizations.ts";
import { files_db_get_visible_node_by_path, files_db_patch_pending_update } from "../server/files.ts";
import { files_pending_overlay_db_has_saved_scope_job } from "../server/files-pending-overlay.ts";
import {
	files_saved_placement_db_get_node,
	files_saved_placement_db_get_node_view,
	files_saved_placement_db_get_search_generation,
} from "../server/files-saved-placement.ts";
import {
	files_pending_update_has_pending_chunks,
	files_pending_update_index_revision,
	files_get_utf8_byte_size,
	type files_PendingTarget,
	type files_VisibleEntry,
} from "../shared/files.ts";

const TABLE_FIELDS_MAX_CANDIDATES = 50;
const TABLE_FIELDS_MAX_BYTES = 4 * 1024 * 1024;
const TABLE_FIELDS_BYTE_RESERVE = 1024 * 1024;
const TABLE_FIELDS_MAX_CALLS = 1000;
const TABLE_FIELDS_CALL_RESERVE = 16;

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). No mutable module-level state allowed here.
export const experimental_reuseContext = true;

export const get_workspace_index_view = query({
	args: { membershipId: v.id("organizations_workspaces_users") },
	returns: v.union(
		v.null(),
		v.object({
			cohortId: v.union(v.id("files_move_cohorts"), v.id("files_index_runs"), v.null()),
			view: v.union(v.literal("before"), v.literal("after"), v.null()),
			generation: v.union(v.string(), v.literal(0)),
			searchGeneration: v.number(),
		}),
	),
	handler: async (ctx, args) => {
		const reader = await files_nodes_db_get_tree_reader(ctx, args);
		if (!reader) return null;
		const { cohortId, view, generation } = await files_saved_index_db_get_view(ctx.db, reader.membership);
		const searchGeneration = await files_saved_placement_db_get_search_generation(ctx.db, reader.membership);
		return { cohortId, view, generation, searchGeneration };
	},
});

// #region indexed doc writes

export async function files_metadata_db_delete_pending(
	ctx: MutationCtx,
	args: { pendingUpdateId: Id<"files_pending_updates"> },
) {
	const docs = await ctx.db
		.query("files_pending_metadata_docs")
		.withIndex("by_pendingUpdate_fieldPath", (q) =>
			q.eq("pendingUpdateId", args.pendingUpdateId).eq("moveView.cohortId", undefined).eq("moveView.view", undefined),
		)
		.collect();
	await Promise.all(docs.map((doc) => ctx.db.delete("files_pending_metadata_docs", doc._id)));
}

/**
 * Build one file's write-bounded metadata. The cohort writes this output in pages.
 */
export function files_metadata_content_stage_docs(args: {
	node: Doc<"files_nodes">;
	metadata?: files_metadata_Entry[];
	yjsSequence?: number;
	text?: string;
	pending?: {
		proposalId: Id<"files_pending_updates">;
		proposal: WithoutSystemFields<Doc<"files_pending_updates">>;
		text?: string;
		metadata?: files_metadata_Entry[];
	};
}) {
	const docs: WithoutSystemFields<Doc<"files_metadata_docs" | "files_pending_metadata_docs">>[] = [];
	const build = (text: string | undefined, createMetadata: files_metadata_Entry[] = []) => {
		const fullMetadata = files_metadata_extract_entries(createMetadata);
		const metadata = files_metadata_search_values(fullMetadata);
		const entryIndexByField = new Map(metadata.fields.map((field, index) => [field, index]));
		const preflight = text === undefined ? null : files_metadata_preflight_frontmatter(text);
		if (preflight?._yay) {
			if (files_metadata_frontmatter_exceeds_index_caps(preflight._yay))
				throw convex_error({ message: "Too many frontmatter fields" });
			metadata.fields.push(...preflight._yay.metadata.fields);
			metadata.values.push(...preflight._yay.metadata.values);
			fullMetadata.fields.push(...preflight._yay.fullMetadata.fields);
			fullMetadata.values.push(...preflight._yay.fullMetadata.values);
		}
		return { metadata, fullMetadata, entryIndexByField };
	};
	const committed = build(args.node.textKind === "rich_text" ? args.text : undefined, args.metadata);
	const savedScope = {
		organizationId: args.node.organizationId,
		workspaceId: args.node.workspaceId,
		fileNodeId: args.node._id,
		sourceKind: "committed" as const,
		yjsSequence: args.yjsSequence,
		treePath: args.node.treePath,
		archiveOperationId: args.node.archiveOperationId ?? undefined,
		restrictedScopeNodeId: args.node.restrictedScopeNodeId,
	};
	for (const fieldPath of committed.metadata.fields)
		docs.push({
			...savedScope,
			fieldPath,
			docKind: "field",
			...files_metadata_committed_field_sort_fields(
				args.node,
				committed.metadata.values.filter((value) => value.fieldPath === fieldPath),
				committed.fullMetadata.values.filter((value) => value.fieldPath === fieldPath),
			),
		});
	for (const value of committed.metadata.values)
		docs.push({
			...savedScope,
			fieldPath: value.fieldPath,
			entryIndex: committed.entryIndexByField.get(value.fieldPath),
			...files_metadata_value_doc_payload(value),
		});
	if (args.pending) {
		const proposal = args.pending.proposal;
		const pending = build(
			args.node.textKind === "rich_text" ? args.pending.text : undefined,
			args.pending.metadata ?? [],
		);
		const scope = {
			organizationId: proposal.organizationId,
			workspaceId: proposal.workspaceId,
			userId: proposal.userId,
			target: proposal.target,
			pendingUpdateId: args.pending.proposalId,
			proposalRevision: proposal.revision,
			sourceKind: "pending" as const,
			treePath: args.node.path,
			archiveOperationId: args.node.archiveOperationId ?? undefined,
		};
		for (const fieldPath of pending.metadata.fields) docs.push({ ...scope, fieldPath, docKind: "field" });
		for (const value of pending.metadata.values)
			docs.push({
				...scope,
				fieldPath: value.fieldPath,
				entryIndex: pending.entryIndexByField.get(value.fieldPath),
				...files_metadata_value_doc_payload(value),
			});
	}
	return docs;
}

export async function files_metadata_db_replace_pending(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		userId: Id<"users">;
		target: Doc<"files_pending_updates">["target"];
		pendingUpdateId: Id<"files_pending_updates">;
		proposalRevision: number;
		path: string;
		archiveOperationId?: string;
		unstagedText?: string;
		createMetadata?: files_metadata_Entry[];
	},
) {
	await files_metadata_db_delete_pending(ctx, { pendingUpdateId: args.pendingUpdateId });

	const metadata = files_metadata_search_values(files_metadata_extract_entries(args.createMetadata ?? []));
	const entryIndexByField = new Map(metadata.fields.map((fieldPath, index) => [fieldPath, index]));
	const preflight = args.unstagedText === undefined ? null : files_metadata_preflight_frontmatter(args.unstagedText);
	// Malformed frontmatter must not hide a new file's separate metadata map.
	if (preflight?._nay) {
		console.warn("Skipped pending frontmatter metadata: the frontmatter could not be parsed", {
			target: args.target,
			pendingUpdateId: args.pendingUpdateId,
			error: preflight._nay,
		});
	} else if (preflight?._yay) {
		// Writers check the caps before they change the proposal. Check them again here, because
		// this transaction is the last place that can still refuse.
		if (files_metadata_frontmatter_exceeds_index_caps(preflight._yay)) {
			throw convex_error({ message: "Too many frontmatter fields" });
		}
		metadata.fields.push(...preflight._yay.metadata.fields);
		metadata.values.push(...preflight._yay.metadata.values);
	}

	const scope = {
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
		sourceKind: "pending" as const,
		target: args.target,
		userId: args.userId,
		pendingUpdateId: args.pendingUpdateId,
		proposalRevision: args.proposalRevision,
		treePath: args.path,
		archiveOperationId: args.archiveOperationId,
	};
	await Promise.all([
		...metadata.fields.map((fieldPath) =>
			ctx.db.insert("files_pending_metadata_docs", {
				...scope,
				fieldPath,
				docKind: "field" as const,
			}),
		),
		...metadata.values.map((value) =>
			ctx.db.insert("files_pending_metadata_docs", {
				...scope,
				fieldPath: value.fieldPath,
				entryIndex: entryIndexByField.get(value.fieldPath),
				...files_metadata_value_doc_payload(value),
			}),
		),
	]);
}

// #endregion indexed doc writes

// #region search box

/**
 * Rows per suggestion page. Each page is one range of the metadata catalog, so this bounds its read.
 */
const SEARCH_PAGE_MAX_ITEMS = 50;
const SEARCH_VALUE_PREFIX_MAX_LENGTH = 200;
const SEARCH_VALUE_KINDS = ["string", "number", "boolean", "maybe_date"] as const;

/**
 * The key grammar `shared/files-search-query.ts` produces. Anything else did not come from the
 * app, and the doors answer it with their empty shape.
 */
function search_field_path_is_valid(fieldPath: string) {
	return (
		fieldPath.length <= files_search_query_FIELD_PATH_MAX_LENGTH && files_search_query_field_path_is_valid(fieldPath)
	);
}

/** Read the selected workspace or area in (kind, value, path, time, id) order. */
export function files_metadata_db_query_saved_plan(
	ctx: QueryCtx,
	args: {
		organizationId: string;
		workspaceId: string;
		plan: files_metadata_SearchPlan;
		moveView?: files_saved_index_ViewTag;
		scopeNodeId?: Id<"files_nodes"> | null;
		bounds: Parameters<typeof files_index_range_apply>[1];
	},
) {
	const prefix = files_metadata_saved_prefix(args, args.moveView ?? {}, args.plan, args.scopeNodeId);
	const index =
		args.scopeNodeId === undefined
			? "by_org_ws_source_archive_docKind_field_value_tree"
			: "by_org_ws_source_archive_docKind_field_scope_value_tree";
	return ctx.db
		.query("files_metadata_docs")
		.withIndex(index, (q) => files_index_range_apply(q, [...prefix, ...args.bounds]));
}

/**
 * One page of the saved metadata keys whose path starts with `prefix`, ignoring case, with the value
 * kinds each one holds. The page is one range of the metadata catalog (`server/files-metadata-catalog.ts`),
 * in key order. It reads one stream: the normal rows, or the rows of one Move view (`savedStream`).
 * The browser merges the normal stream with the visible view's stream.
 *
 * Saved docs only, like the search box rows: a key that exists only in a draft is not suggested.
 */
export const list_search_fields = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		savedStream: v.optional(files_index_stream_validator),
		prefix: v.string(),
		paginationOpts: paginationOptsValidator,
	},
	returns: paginationResultValidator(
		v.object({
			fieldPath: v.string(),
			valueKinds: v.array(
				v.union(v.literal("string"), v.literal("number"), v.literal("boolean"), v.literal("maybe_date")),
			),
		}),
	),
	handler: async (ctx, args) => {
		// The catalog has no access data, and its counts change late after a restrict. So only the owner,
		// who can open every file, reads it. Everyone else gets the same empty, done page, whatever the
		// workspace holds. See the file-metadata skill, "Suggestions".
		const refused = { page: [], isDone: true, continueCursor: "" };
		const reader = await files_nodes_db_get_tree_reader(ctx, args);
		// No key is longer than this, so a longer prefix matches nothing.
		if (!reader?.isOwner || args.prefix.length > files_search_query_FIELD_PATH_MAX_LENGTH) {
			return refused;
		}

		const { membership } = reader;
		const { tag } = await files_saved_index_db_get_stream(ctx.db, membership, args.savedStream);
		const lower = files_metadata_catalog_lower(args.prefix);
		const upperBound = string_prefix_upper_bound(lower);
		const result = await ctx.db
			.query("files_metadata_catalog")
			.withIndex("by_org_ws_family_parent_lower_field_value", (q) => {
				const keys = q
					.eq("organizationId", membership.organizationId)
					.eq("workspaceId", membership.workspaceId)
					.eq("moveView.cohortId", tag?.cohortId)
					.eq("moveView.view", tag?.view)
					.eq("family", "key")
					.eq("parentId", undefined)
					.gte("fieldPathLower", lower);
				return upperBound === null ? keys : keys.lt("fieldPathLower", upperBound);
			})
			.paginate({
				...args.paginationOpts,
				numItems: Math.min(args.paginationOpts.numItems, SEARCH_PAGE_MAX_ITEMS),
			});
		return {
			...result,
			page: result.page.map((row) => ({
				fieldPath: row.fieldPath,
				valueKinds: SEARCH_VALUE_KINDS.filter((kind) => (row.kindCounts?.[kind] ?? 0) > 0),
			})),
		};
	},
});

/**
 * The value kinds of one saved key, or null when no saved doc has it. It reads the key's exact
 * catalog row in the normal stream and in the visible Move view, so a page of case variants can
 * never hide it. The search box uses it to offer `true` and `false`.
 */
export const get_search_field = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		fieldPath: v.string(),
	},
	returns: v.union(
		v.object({
			valueKinds: v.array(
				v.union(v.literal("string"), v.literal("number"), v.literal("boolean"), v.literal("maybe_date")),
			),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		// Like `list_search_fields`: only the owner reads the catalog.
		const reader = await files_nodes_db_get_tree_reader(ctx, args);
		if (!reader?.isOwner || !search_field_path_is_valid(args.fieldPath)) {
			return null;
		}

		const { membership } = reader;
		const moveView = await files_saved_index_db_get_view(ctx.db, membership);
		const rows = await Promise.all(
			[undefined, ...(moveView.cohortId === null ? [] : [{ cohortId: moveView.cohortId, view: moveView.view }])].map(
				(view) =>
					ctx.db
						.query("files_metadata_catalog")
						.withIndex("by_org_ws_family_parent_lower_field_value", (q) =>
							q
								.eq("organizationId", membership.organizationId)
								.eq("workspaceId", membership.workspaceId)
								.eq("moveView.cohortId", view?.cohortId)
								.eq("moveView.view", view?.view)
								.eq("family", "key")
								.eq("parentId", undefined)
								.eq("fieldPathLower", files_metadata_catalog_lower(args.fieldPath))
								.eq("fieldPath", args.fieldPath)
								.eq("stringValue", undefined),
						)
						.first(),
			),
		);
		if (rows.every((row) => row === null)) {
			return null;
		}
		return {
			valueKinds: SEARCH_VALUE_KINDS.filter((kind) => rows.some((row) => (row?.kindCounts?.[kind] ?? 0) > 0)),
		};
	},
});

/**
 * One page of the saved string values of one key that start with `prefix`, in exact case. Like
 * `list_search_fields`, it is one catalog range of one stream. Only values of at most 1,024 encoded
 * bytes have a row (`files_metadata_catalog_value_is_short`).
 */
export const list_search_values = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		savedStream: v.optional(files_index_stream_validator),
		fieldPath: v.string(),
		prefix: v.string(),
		paginationOpts: paginationOptsValidator,
	},
	returns: paginationResultValidator(v.string()),
	handler: async (ctx, args) => {
		// Like `list_search_fields`: only the owner reads the catalog.
		const refused = { page: [], isDone: true, continueCursor: "" };
		const reader = await files_nodes_db_get_tree_reader(ctx, args);
		if (
			!reader?.isOwner ||
			!search_field_path_is_valid(args.fieldPath) ||
			args.prefix.length > SEARCH_VALUE_PREFIX_MAX_LENGTH
		) {
			return refused;
		}

		const { membership } = reader;
		const { tag } = await files_saved_index_db_get_stream(ctx.db, membership, args.savedStream);
		const upperBound = string_prefix_upper_bound(args.prefix);
		const result = await ctx.db
			.query("files_metadata_catalog")
			.withIndex("by_org_ws_family_parent_lower_field_value", (q) => {
				const values = q
					.eq("organizationId", membership.organizationId)
					.eq("workspaceId", membership.workspaceId)
					.eq("moveView.cohortId", tag?.cohortId)
					.eq("moveView.view", tag?.view)
					.eq("family", "value")
					.eq("parentId", undefined)
					.eq("fieldPathLower", files_metadata_catalog_lower(args.fieldPath))
					.eq("fieldPath", args.fieldPath)
					.gte("stringValue", args.prefix);
				return upperBound === null ? values : values.lt("stringValue", upperBound);
			})
			.paginate({
				...args.paginationOpts,
				numItems: Math.min(args.paginationOpts.numItems, SEARCH_PAGE_MAX_ITEMS),
			});
		return { ...result, page: result.page.map((row) => row.stringValue!) };
	},
});

// #endregion search box

// #region folder table fields

const node_fields_cursor_schema = z.object({
	scope: z.string(),
	afterField: z.string(),
});

/**
 * Resolve who is calling through `membershipId`. Return null when the membership is not theirs;
 * the table doors answer that with null. Each door then checks the node itself.
 */
async function db_get_table_caller(ctx: QueryCtx, args: { membershipId: Id<"organizations_workspaces_users"> }) {
	const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
	const user = userAuth ? await ctx.db.get("users", userAuth.id) : null;
	if (!userAuth || !user || (userAuth.kind === "anonymous" && user.deletedAt !== undefined)) {
		throw convex_error({ message: "Unauthenticated" });
	}

	const membership = await organizations_db_get_membership(ctx, {
		userId: userAuth.id,
		membershipId: args.membershipId,
	});
	if (!membership) {
		return null;
	}
	return { userAuth, membership };
}

function count_table_doc(budget: { readBytes: number }, metadataDoc: object | null) {
	if (metadataDoc) budget.readBytes += files_get_utf8_byte_size(JSON.stringify(metadataDoc)) + 128;
}

async function fits_table_read_budget(args: { ctx: QueryCtx; budget: { readBytes: number }; reserve?: boolean }) {
	const { ctx, budget, reserve = false } = args;

	// Keep room for one max-sized doc. Metrics also count auth and access reads.
	const metrics = await ctx.meta.getTransactionMetrics();
	const bytes = reserve ? TABLE_FIELDS_BYTE_RESERVE : 0;
	const calls = reserve ? TABLE_FIELDS_CALL_RESERVE : 0;
	return (
		Math.max(budget.readBytes, metrics.bytesRead.used) + bytes <= TABLE_FIELDS_MAX_BYTES &&
		metrics.bytesRead.remaining >= bytes &&
		metrics.databaseQueries.used + calls <= TABLE_FIELDS_MAX_CALLS &&
		metrics.databaseQueries.remaining >= calls
	);
}

/**
 * Load the saved node of one folder table row. Return null when the target is a private draft, or
 * when the node is missing, in another workspace, archived, or not readable by the caller. Every
 * failure gives the same null, so the answer tells nothing more about a locked node.
 */
export async function files_metadata_db_get_table_node(
	ctx: QueryCtx,
	args: {
		userAuth: { id: Id<"users"> };
		membership: Doc<"organizations_workspaces_users">;
		target: files_PendingTarget;
	},
) {
	if (args.target.kind !== "saved") return null;
	const fileNode = await files_saved_placement_db_get_node(ctx.db, args.target.id);
	if (
		!fileNode ||
		fileNode.organizationId !== args.membership.organizationId ||
		fileNode.workspaceId !== args.membership.workspaceId ||
		fileNode.archiveOperationId !== null
	)
		return null;

	const readable = await access_control_db_authorize_membership(ctx, {
		userAuth: args.userAuth,
		membership: args.membership,
		permission: "content.read",
		fileNode,
	});
	return readable._nay ? null : fileNode;
}

/**
 * One page of the keys on a folder's saved children whose path starts with `prefix`, ignoring case,
 * for the folder's Columns menu and filter bar. The page is one range of the catalog, in one stream
 * (`savedStream`).
 *
 * Like `list_tree_children`, the keys come in an open stream and a restricted twin. The open stream
 * (`parent` rows) holds the keys of the children that are not their own restricted root, the twin
 * (`parent_restricted` rows) the others. The client merges the streams.
 *
 * Only the owner gets rows, like the search box doors. Everyone else types a field name by hand.
 */
export const list_folder_fields = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		savedStream: v.optional(files_index_stream_validator),
		parentId: doc(app_convex_schema, "files_nodes").fields.parentId,
		/**
		 * Read the keys of the children that are their own restricted root.
		 */
		restricted: v.boolean(),
		prefix: v.string(),
		paginationOpts: paginationOptsValidator,
	},
	returns: paginationResultValidator(v.string()),
	handler: async (ctx, args) => {
		// Every refusal gives this one answer, like `list_tree_children`. A different answer for a
		// missing, foreign, or locked folder would tell the caller which one it is.
		const refused = { page: [], isDone: true, continueCursor: "" };
		const reader = await files_nodes_db_get_tree_reader(ctx, args);
		// Only the owner reads the catalog: its counts change late after a restrict, so a member could see
		// the key of a child that is no longer open to them. The owner opens every folder, so no access
		// check follows. See the file-metadata skill, "Suggestions".
		// No key is longer than this, so a longer prefix matches nothing.
		if (!reader?.isOwner || args.prefix.length > files_search_query_FIELD_PATH_MAX_LENGTH) {
			return refused;
		}
		const { membership } = reader;
		if (args.parentId !== "root") {
			const folder = await files_saved_placement_db_get_node(ctx.db, args.parentId);
			if (
				!folder ||
				folder.kind !== "folder" ||
				folder.organizationId !== membership.organizationId ||
				folder.workspaceId !== membership.workspaceId ||
				folder.archiveOperationId !== null
			)
				return refused;
		}

		const { tag } = await files_saved_index_db_get_stream(ctx.db, membership, args.savedStream);
		const lower = files_metadata_catalog_lower(args.prefix);
		const upperBound = string_prefix_upper_bound(lower);
		const result = await ctx.db
			.query("files_metadata_catalog")
			.withIndex("by_org_ws_family_parent_lower_field_value", (q) => {
				const keys = q
					.eq("organizationId", membership.organizationId)
					.eq("workspaceId", membership.workspaceId)
					.eq("moveView.cohortId", tag?.cohortId)
					.eq("moveView.view", tag?.view)
					.eq("family", args.restricted ? "parent_restricted" : "parent")
					.eq("parentId", args.parentId)
					.gte("fieldPathLower", lower);
				return upperBound === null ? keys : keys.lt("fieldPathLower", upperBound);
			})
			.paginate({
				...args.paginationOpts,
				numItems: Math.min(args.paginationOpts.numItems, SEARCH_PAGE_MAX_ITEMS),
			});
		return { ...result, page: result.page.map((row) => row.fieldPath) };
	},
});

export const list_node_fields = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		target: files_pending_target_validator,
		cursor: v.union(v.string(), v.null()),
	},
	returns: v.union(
		v.object({ fields: v.array(v.string()), continueCursor: v.string(), isDone: v.boolean() }),
		v.null(),
	),
	handler: async (ctx, args) => {
		// Saved rows only: UI lists never show drafts. Drafts show in the Pending tab and to the agent
		// (files-explorer-tree skill, "Saved-only lists").
		const caller = await db_get_table_caller(ctx, args);
		if (!caller) return null;
		const fileNode = await files_metadata_db_get_table_node(ctx, { ...caller, target: args.target });
		if (!fileNode) return null;
		const moveView = await files_saved_index_db_get_view(ctx.db, caller.membership);
		const views = [
			undefined,
			...(moveView.cohortId === null ? [] : [{ cohortId: moveView.cohortId, view: moveView.view }]),
		];
		const scope = JSON.stringify([
			args.membershipId,
			args.target.kind,
			args.target.id,
			moveView.cohortId,
			moveView.view,
			moveView.generation,
		]);
		let afterField: string | null = null;
		if (args.cursor !== null) {
			let cursor;
			try {
				cursor = node_fields_cursor_schema.parse(JSON.parse(args.cursor));
			} catch {
				throw convex_error({ message: "Invalid field cursor." });
			}
			if (cursor.scope !== scope) throw convex_error({ message: "Invalid field cursor." });
			afterField = cursor.afterField;
		}
		const budget = { readBytes: 0 };
		const fields: string[] = [];
		let completed = 0;
		let isDone = false;
		for (let count = 0; count < TABLE_FIELDS_MAX_CANDIDATES; count++) {
			if (!(await fits_table_read_budget({ ctx, budget, reserve: true }))) break;
			const after = afterField;
			const candidates = await Promise.all(
				views.map((view) =>
					ctx.db
						.query("files_metadata_docs")
						.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) => {
							const prefix = q
								.eq("organizationId", caller.membership.organizationId)
								.eq("workspaceId", caller.membership.workspaceId)
								.eq("sourceKind", "committed")
								.eq("fileNodeId", fileNode._id)
								.eq("moveView.cohortId", view?.cohortId)
								.eq("moveView.view", view?.view);
							return after === null ? prefix : prefix.gt("fieldPath", after);
						})
						.first(),
				),
			);
			const metadataDoc = candidates.reduce<Doc<"files_metadata_docs"> | null>(
				(first, doc) => (doc && (!first || compareValues(doc.fieldPath, first.fieldPath) < 0) ? doc : first),
				null,
			);
			count_table_doc(budget, metadataDoc);
			if (!(await fits_table_read_budget({ ctx, budget }))) break;
			if (!metadataDoc) {
				isDone = true;
				break;
			}
			// After a Restore of a node with many saved docs, the doc keeps its archive id until the saved
			// scope job runs. Skip it until then.
			const inTransit =
				metadataDoc.archiveOperationId !== undefined &&
				(await files_pending_overlay_db_has_saved_scope_job(ctx, fileNode._id));
			if (!inTransit) files_saved_index_check_table_field_source(metadataDoc, fileNode);
			afterField = metadataDoc.fieldPath;
			completed++;
			if (!inTransit && search_field_path_is_valid(afterField)) fields.push(afterField);
		}
		if (!isDone && completed === 0) throw convex_error({ message: "Metadata read exceeded its work limit." });
		return {
			fields,
			continueCursor: afterField === null ? "" : JSON.stringify({ scope, afterField }),
			isDone,
		};
	},
});

export const get_field_values = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		target: files_pending_target_validator,
		fields: v.array(v.string()),
		afterField: v.union(v.string(), v.null()),
	},
	returns: v.union(
		v.object({
			values: v.array(
				v.object({
					field: v.string(),
					value: v.union(v.string(), v.number(), v.boolean(), v.null()),
					isPreview: v.boolean(),
				}),
			),
			afterField: v.union(v.string(), v.null()),
			isDone: v.boolean(),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		// Saved rows only: UI lists never show drafts. Drafts show in the Pending tab and to the agent
		// (files-explorer-tree skill, "Saved-only lists"). So a saved row shows its committed
		// frontmatter even while the owner edits pending text.
		const caller = await db_get_table_caller(ctx, args);
		if (!caller) return null;
		if (
			args.fields.length === 0 ||
			args.fields.length > 7 ||
			args.fields.some(
				(field, index) => !search_field_path_is_valid(field) || (index > 0 && args.fields[index - 1]! >= field),
			) ||
			(args.afterField !== null && !args.fields.includes(args.afterField))
		)
			throw convex_error({ message: "Invalid metadata fields." });
		const fileNode = await files_metadata_db_get_table_node(ctx, { ...caller, target: args.target });
		if (!fileNode) return null;
		const selected = await files_saved_index_db_get_view(ctx.db, fileNode);
		const budget = { readBytes: 0 };
		const values: Array<{ field: string; value: string | number | boolean | null; isPreview: boolean }> = [];
		let afterField = args.afterField;
		const start = afterField === null ? 0 : args.fields.indexOf(afterField) + 1;
		for (const field of args.fields.slice(start)) {
			if (!(await fits_table_read_budget({ ctx, budget, reserve: true }))) break;
			const metadataDoc = await files_saved_index_db_get_table_field(ctx, { fileNode, field, selected });
			count_table_doc(budget, metadataDoc);
			if (!(await fits_table_read_budget({ ctx, budget }))) break;
			values.push({
				field,
				value: metadataDoc?.sortDisplayValue ?? null,
				isPreview: metadataDoc?.sortDisplayValueIsPreview ?? false,
			});
			afterField = field;
		}
		const isDone = afterField === args.fields.at(-1);
		if (!isDone && values.length === 0) throw convex_error({ message: "Metadata read exceeded its work limit." });
		return { values, afterField, isDone };
	},
});

/**
 * One item of a `files/query` page, when the subject can still open it.
 */
async function db_get_query_item(
	ctx: QueryCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		checker: ReturnType<typeof access_control_create_file_checker>;
		nodeId: Id<"files_nodes">;
	},
) {
	const fileNode = await files_saved_placement_db_get_node(ctx.db, args.nodeId);
	if (
		!fileNode ||
		fileNode.organizationId !== args.organizationId ||
		fileNode.workspaceId !== args.workspaceId ||
		fileNode.archiveOperationId !== null ||
		!(await args.checker.can(fileNode, "content.read"))
	)
		return null;
	return fileNode;
}

/**
 * The `files/list` item fields and the field values of a few saved nodes, for the public `/api/v1/files/query`
 * route. The route found the nodes in an earlier query, so check each one again here: a node that
 * is gone, archived, in another workspace or not readable by the subject now is left out.
 *
 * The caller is any subject: a user, a service account or a plugin pair.
 */
export const get_query_items = internalQuery({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		subject: access_control_subject_validator,
		nodeIds: v.array(v.id("files_nodes")),
		/**
		 * Qualified fields, such as `metadata.status` or `frontmatter.due`.
		 */
		fields: v.array(v.string()),
	},
	returns: v.array(
		v.object({
			nodeId: v.id("files_nodes"),
			path: v.string(),
			name: v.string(),
			kind: doc(app_convex_schema, "files_nodes").fields.kind,
			contentType: v.union(v.string(), v.null()),
			updatedAt: v.number(),
			assetId: v.union(v.id("files_r2_assets"), v.null()),
			readOnly: v.boolean(),
			/**
			 * One entry per asked field, in the asked order. A list because a field name can hold any
			 * character.
			 */
			fields: v.array(
				v.object({
					field: v.string(),
					value: v.union(v.string(), v.number(), v.boolean(), v.null()),
					isPreview: v.boolean(),
				}),
			),
		}),
	),
	handler: async (ctx, args) => {
		if (
			args.nodeIds.length > files_metadata_QUERY_ITEMS_CHUNK ||
			args.fields.length > files_metadata_QUERY_FIELDS_MAX ||
			new Set(args.fields).size !== args.fields.length ||
			args.fields.some((field) => !search_field_path_is_valid(field))
		)
			throw convex_error({ message: "Invalid metadata fields." });

		const checker = access_control_create_file_checker(ctx, args);
		// Every item is in this workspace, so one view serves every field of every item.
		const selected = await files_saved_index_db_get_view(ctx.db, args);

		const rows = await Promise.all(
			args.nodeIds.map(async (nodeId) => {
				const fileNode = await db_get_query_item(ctx, { ...args, checker, nodeId });
				if (!fileNode) return null;

				// This read filters the field's index range and takes the first doc. The range also holds
				// the key's value docs.
				//
				// Every writer inserts the field doc before the value docs of the same file and view. So
				// the field doc is usually the first doc of its range, and the read stops after 1 doc. A file
				// without the key has an empty range.
				//
				// A Move or an index run copies a file's docs between views in pages. For a short time the
				// field doc can be in one view and some value docs in the other. Then this read goes through
				// those value docs. The bound is the write limit of 512 index docs per file.
				const fields = await Promise.all(
					args.fields.map(async (field) => {
						const metadataDoc = await files_saved_index_db_get_table_field(ctx, { fileNode, field, selected });
						return {
							field,
							value: metadataDoc?.sortDisplayValue ?? null,
							isPreview: metadataDoc?.sortDisplayValueIsPreview ?? false,
						};
					}),
				);

				return {
					nodeId: fileNode._id,
					path: fileNode.path,
					name: fileNode.name,
					kind: fileNode.kind,
					contentType: fileNode.contentType ?? null,
					updatedAt: fileNode.updatedAt,
					assetId: fileNode.assetId ?? null,
					readOnly: fileNode.readOnly,
					fields,
				};
			}),
		);

		return rows.filter((row) => row !== null);
	},
});

export type files_metadata_get_query_items_Result =
	typeof get_query_items extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * Check one batch of a `files/query` page again, after all its details were read. The page and its
 * details were read in separate queries, and access may have changed between them.
 *
 * The route checks a page in batches of `files_metadata_QUERY_ITEMS_CHUNK` items, like the detail
 * reads. One query for a whole page would pass the Convex limit of 4,096 index ranges: each item can
 * sit under its own "Add people" chain, and the check walks that chain. Each batch checks the start
 * folder too, so every batch confirms the same folder.
 *
 * `folderOpen` is false when the subject cannot open the start folder now, or when it is no longer the
 * same folder at the same path. `nodeIds` are the items the subject can still open.
 */
export const recheck_query_page = internalQuery({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		subject: access_control_subject_validator,
		/**
		 * The start folder of the page, with the path the caller asked for. A null id is the workspace root.
		 */
		folder: v.object({ nodeId: v.union(v.id("files_nodes"), v.null()), path: v.string() }),
		/**
		 * At most `files_metadata_QUERY_ITEMS_CHUNK` items. An empty page sends none and still checks
		 * the folder.
		 */
		nodeIds: v.array(v.id("files_nodes")),
	},
	returns: v.object({ folderOpen: v.boolean(), nodeIds: v.array(v.id("files_nodes")) }),
	handler: async (ctx, args) => {
		if (args.nodeIds.length > files_metadata_QUERY_ITEMS_CHUNK) throw convex_error({ message: "Too many items." });

		const checker = access_control_create_file_checker(ctx, args);

		// The id alone would accept the folder after a Move. The path alone would accept another folder
		// made at the same path. So check both.
		const folder = args.folder.nodeId ? await files_saved_placement_db_get_node(ctx.db, args.folder.nodeId) : null;
		const folderOpen =
			args.folder.nodeId === null
				? args.folder.path === "/" && (await checker.can(null, "content.read"))
				: folder !== null &&
					folder.organizationId === args.organizationId &&
					folder.workspaceId === args.workspaceId &&
					folder.kind === "folder" &&
					folder.archiveOperationId === null &&
					folder.path === args.folder.path &&
					(await checker.can(folder, "content.read"));
		if (!folderOpen) return { folderOpen, nodeIds: [] };

		const items = await Promise.all(args.nodeIds.map((nodeId) => db_get_query_item(ctx, { ...args, checker, nodeId })));
		return { folderOpen, nodeIds: items.flatMap((item) => (item ? [item._id] : [])) };
	},
});

export type files_metadata_recheck_query_page_Result =
	typeof recheck_query_page extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

// #endregion folder table fields

// #region get by path

const read_path_args_validator = v.object({
	agentSource: v.optional(ai_chat_workspaces_source_validator),
	organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
	workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
	userId: v.id("users"),
	/** Who the access checks act as. `userId` only picks drafts. */
	subject: access_control_subject_validator,
	path: v.string(),
	overlayUserId: v.optional(v.id("users")),
});

async function db_get_read_entry_by_path(ctx: QueryCtx, args: Infer<typeof read_path_args_validator>) {
	const scope = files_db_resolve_scope(ctx, args.workspaceId);
	const authorized = await files_db_authorize_file_read(ctx, args);
	if (authorized._nay) return null;
	let entry: files_VisibleEntry | null;
	if (
		access_control_subject_reads_drafts(args.subject) &&
		!organizations_is_global_organization_id(args.organizationId) &&
		scope.kind === "workspace"
	) {
		const reader = await files_visible_db_create_reader(ctx, {
			organizationId: args.organizationId,
			workspaceId: scope.workspaceId,
			userId: args.userId,
		});
		entry = await reader.resolvePath(args.path);
		if (reader.exhausted) throw convex_error({ message: "Metadata path lookup exceeded its read limit." });
	} else {
		const node = await files_db_get_visible_node_by_path(ctx, args);
		if (!node) return null;
		const [readable] = await access_control_db_filter_readable_file_nodes(ctx, { ...args, nodes: [node] });
		entry = readable ? { kind: "saved", node, pendingUpdate: null, path: node.path } : null;
	}
	if (!entry) return null;
	if (
		entry.kind === "private" &&
		(entry.pendingUpdate.preparation ||
			!entry.pendingUpdate.createIntent ||
			(entry.pendingUpdate.createIntent.kind === "text" && !entry.pendingUpdate.content))
	)
		return null;
	return entry;
}

const full_read_source_validator = v.object({
	path: v.string(),
	target: files_pending_target_validator,
	sourceKind: v.union(v.literal("committed"), v.literal("pending")),
	organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
	workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
	userId: v.id("users"),
	metadata: files_metadata_entries_validator,
	revision: v.string(),
	textRead: v.union(
		v.object({ includePending: v.boolean(), pendingUpdateId: v.union(v.id("files_pending_updates"), v.null()) }),
		v.null(),
	),
});

export type files_metadata_FullReadSource = Infer<typeof full_read_source_validator>;

async function db_get_full_read_source(
	ctx: QueryCtx,
	args: { entry: files_VisibleEntry; userId: Id<"users">; metadataOnly?: boolean },
): Promise<files_metadata_FullReadSource> {
	const { entry } = args;
	const pending =
		entry.pendingUpdate &&
		(entry.kind === "private" ||
			(!args.metadataOnly &&
				!entry.pendingUpdate.preparation &&
				files_pending_update_has_pending_chunks(entry.pendingUpdate)))
			? entry.pendingUpdate
			: null;
	const selected = entry.kind === "private" ? entry : { ...entry, pendingUpdate: pending };
	const target =
		entry.kind === "saved"
			? { kind: "saved" as const, id: entry.node._id }
			: { kind: "private" as const, id: entry.node._id };
	const map = await files_metadata_maps_db_read(
		ctx.db,
		entry.kind === "private" ? { kind: "pending", id: entry.pendingUpdate._id } : { kind: "saved", id: entry.node._id },
	);
	const version = args.metadataOnly ? null : await files_transfer_db_get_entry_version(ctx, selected);
	const view = entry.kind === "saved" ? await files_saved_placement_db_get_node_view(ctx.db, entry.node._id) : null;
	return {
		path: entry.path,
		target,
		sourceKind: pending ? "pending" : "committed",
		organizationId: entry.node.organizationId,
		workspaceId: entry.node.workspaceId,
		userId: args.userId,
		metadata: map?.entries ?? [],
		revision: JSON.stringify([
			target,
			entry.path,
			view,
			version,
			pending && !args.metadataOnly ? [pending._id, pending.revision, pending.content?.unstagedStateId ?? null] : null,
			map ? [map._id, map.revision] : null,
		]),
		textRead:
			!args.metadataOnly && (pending?.content?.rootKind ?? version?.textKind) === "rich_text"
				? { includePending: pending !== null, pendingUpdateId: pending?._id ?? null }
				: null,
	};
}

export const get_read_source_by_path = internalQuery({
	args: v.object({ ...read_path_args_validator.fields, metadataOnly: v.optional(v.boolean()) }),
	returns: v.union(full_read_source_validator, v.null()),
	handler: async (ctx, args): Promise<files_metadata_FullReadSource | null> => {
		const entry = await db_get_read_entry_by_path(ctx, args);
		return entry
			? await db_get_full_read_source(ctx, { entry, userId: args.userId, metadataOnly: args.metadataOnly })
			: null;
	},
});

export const get_field_read_source = internalQuery({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		target: files_pending_target_validator,
		metadataOnly: v.optional(v.boolean()),
	},
	returns: v.union(full_read_source_validator, v.null()),
	handler: async (ctx, args): Promise<files_metadata_FullReadSource | null> => {
		const caller = await db_get_table_caller(ctx, args);
		if (!caller) return null;
		const node = await files_metadata_db_get_table_node(ctx, { ...caller, target: args.target });
		return node
			? await db_get_full_read_source(ctx, {
					entry: { kind: "saved", node, pendingUpdate: null, path: node.path },
					userId: caller.userAuth.id,
					metadataOnly: args.metadataOnly,
				})
			: null;
	},
});

function format_get_by_path_value(doc: Doc<"files_metadata_docs" | "files_pending_metadata_docs">) {
	const typed = files_metadata_typed_fields(doc);
	switch (doc.valueKind) {
		case "string":
			return {
				fieldPath: doc.fieldPath,
				valueKind: "string" as const,
				stringValue: typed.stringValue,
			};
		case "number":
			return {
				fieldPath: doc.fieldPath,
				valueKind: "number" as const,
				numberValue: typed.numberValue,
			};
		case "boolean":
			return {
				fieldPath: doc.fieldPath,
				valueKind: "boolean" as const,
				booleanValue: typed.booleanValue,
			};
		case "maybe_date":
			return {
				fieldPath: doc.fieldPath,
				valueKind: "maybe_date" as const,
				numberValue: typed.numberValue,
			};
		default: {
			const errorMessage = "metadataDoc.valueKind is not set";
			const errorData = {
				metadataDocId: doc._id,
				fieldPath: doc.fieldPath,
				docKind: doc.docKind,
			};
			console.error(errorMessage, errorData);
			throw should_never_happen(errorMessage, errorData);
		}
	}
}

// This read inspects the derived index. Full-value callers use the source above.
export const get_index_values_by_path = internalQuery({
	args: read_path_args_validator,
	returns: v.union(
		v.object({
			path: v.string(),
			target: files_pending_target_validator,
			sourceKind: v.union(v.literal("committed"), v.literal("pending")),
			fields: v.array(v.string()),
			values: v.array(
				v.object({
					fieldPath: v.string(),
					valueKind: v.union(v.literal("string"), v.literal("number"), v.literal("boolean"), v.literal("maybe_date")),
					stringValue: v.optional(v.string()),
					numberValue: v.optional(v.number()),
					booleanValue: v.optional(v.boolean()),
				}),
			),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const entry = await db_get_read_entry_by_path(ctx, args);
		if (!entry) return null;

		const pendingUpdate =
			entry.pendingUpdate && (entry.kind === "private" || files_pending_update_has_pending_chunks(entry.pendingUpdate))
				? entry.pendingUpdate
				: null;

		// Source and search publish separately. Read the last complete index for both metadata families.
		const sourceKind = pendingUpdate ? ("pending" as const) : ("committed" as const);
		const view = entry.kind === "private" ? undefined : await files_saved_index_db_get_view(ctx.db, entry.node);
		const committedTags =
			entry.kind === "private"
				? []
				: view?.cohortId && view.view
					? [undefined, { cohortId: view.cohortId, view: view.view }]
					: [undefined];
		const committedDocs =
			entry.kind === "private"
				? []
				: (
						await Promise.all(
							committedTags.map((tag) =>
								ctx.db
									.query("files_metadata_docs")
									.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
										q
											.eq("organizationId", args.organizationId)
											.eq("workspaceId", args.workspaceId)
											.eq("sourceKind", "committed")
											.eq("fileNodeId", entry.node._id)
											.eq("moveView.cohortId", tag?.cohortId)
											.eq("moveView.view", tag?.view),
									)
									.collect(),
							),
						)
					).flat();
		const pendingTags = pendingUpdate
			? await files_saved_content_db_get_tags(ctx.db, { pendingUpdateId: pendingUpdate._id })
			: [];
		const pendingDocs = !pendingUpdate
			? []
			: (
					await Promise.all(
						pendingTags.map((tag) =>
							ctx.db
								.query("files_pending_metadata_docs")
								.withIndex("by_pendingUpdate_fieldPath", (q) =>
									q
										.eq("pendingUpdateId", pendingUpdate._id)
										.eq("moveView.cohortId", tag?.cohortId)
										.eq("moveView.view", tag?.view),
								)
								.collect(),
						),
					)
				).flat();
		const docs = pendingUpdate
			? [
					...committedDocs.filter((doc) => doc.fieldPath.startsWith(files_metadata_METADATA_FIELD_PREFIX)),
					...pendingDocs.filter(
						(doc) =>
							doc.sourceKind === "pending" &&
							doc.proposalRevision === files_pending_update_index_revision(pendingUpdate),
					),
				]
			: committedDocs;

		return {
			path: entry.path,
			target:
				entry.kind === "saved"
					? { kind: "saved" as const, id: entry.node._id }
					: { kind: "private" as const, id: entry.node._id },
			sourceKind,
			fields: docs.filter((doc) => doc.docKind === "field").map((doc) => doc.fieldPath),
			values: docs.filter((doc) => doc.docKind === "value").map(format_get_by_path_value),
		};
	},
});

// #endregion get by path

// #region file metadata

/**
 * Read the ordered full map of one exact saved owner. Search docs are derived short copies.
 */
export async function files_metadata_db_read_entries(
	ctx: QueryCtx,
	args: {
		organizationId: Doc<"files_metadata_docs">["organizationId"];
		workspaceId: Doc<"files_metadata_docs">["workspaceId"];
		fileNodeId: Id<"files_nodes">;
	},
) {
	return (await files_metadata_maps_db_read(ctx.db, { kind: "saved", id: args.fileNodeId }))?.entries ?? [];
}

export async function files_metadata_db_read_entry(
	ctx: QueryCtx,
	args: {
		organizationId: Doc<"files_metadata_docs">["organizationId"];
		workspaceId: Doc<"files_metadata_docs">["workspaceId"];
		fileNodeId: Id<"files_nodes">;
		key: string;
	},
) {
	const map = await files_metadata_maps_db_read(ctx.db, { kind: "saved", id: args.fileNodeId });
	if (map?.organizationId !== args.organizationId || map.workspaceId !== args.workspaceId) return undefined;
	return map.entries.find((entry) => entry.key === args.key)?.value;
}

/**
 * The write door for file metadata.
 *
 * Metadata uses the same `content.write` permission as the file's content, because metadata is part
 * of what the file says. Keys have no owner. Anybody who may write the file may set any key, so
 * there is no second permission to check. A read-only file refuses metadata writes too, exactly
 * like its content.
 */
async function db_authorize_metadata_write(
	ctx: MutationCtx,
	args: {
		userAuth: { id: Id<"users"> };
		membership: Doc<"organizations_workspaces_users">;
		fileNodeId: Id<"files_nodes">;
	},
) {
	const fileNode = await files_saved_placement_db_get_node(ctx.db, args.fileNodeId);
	// A node from another workspace is not this member's to see.
	if (
		!fileNode ||
		fileNode.organizationId !== args.membership.organizationId ||
		fileNode.workspaceId !== args.membership.workspaceId
	) {
		return Result({ _nay: { message: "Not found" } });
	}

	const authorized = await access_control_db_authorize_membership(ctx, {
		userAuth: args.userAuth,
		membership: args.membership,
		permission: "content.write",
		fileNode,
	});
	if (authorized._nay) {
		return authorized;
	}

	const writable = await files_nodes_db_require_user_writable(ctx, { node: fileNode, userId: args.userAuth.id });
	if (writable._nay) {
		return writable;
	}
	const busy = await files_move_reservations_db_check(ctx.db, { source: { kind: "saved", id: fileNode._id } });
	if (busy._nay) return busy;

	return Result({ _yay: fileNode });
}

export const get_entries = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		fileNodeId: v.id("files_nodes"),
	},
	returns: files_metadata_entries_validator,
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
			return [];
		}

		const fileNode = await files_saved_placement_db_get_node(ctx.db, args.fileNodeId);
		if (
			!fileNode ||
			fileNode.organizationId !== membership.organizationId ||
			fileNode.workspaceId !== membership.workspaceId
		) {
			return [];
		}

		// Ask about the node, not the workspace, so a file inside a restricted folder is refused here
		// even for somebody the workspace lets read everything else.
		const authorized = await access_control_db_authorize_membership(ctx, {
			userAuth,
			membership,
			permission: "content.read",
			fileNode,
		});
		if (authorized._nay) {
			return [];
		}

		return await files_metadata_db_read_entries(ctx, {
			organizationId: fileNode.organizationId,
			workspaceId: fileNode.workspaceId,
			fileNodeId: fileNode._id,
		});
	},
});

export const set_entries = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		fileNodeId: v.id("files_nodes"),
		metadataYaml: v.string(),
	},
	returns: v_result({ _yay: v.null() }),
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

		const authorized = await db_authorize_metadata_write(ctx, {
			userAuth,
			membership,
			fileNodeId: args.fileNodeId,
		});
		if (authorized._nay) {
			return authorized;
		}

		// The modal parses the same text before it calls, so the user normally sees a mistake without
		// spending a write. This is the real door: any other caller can send anything.
		const parsed = files_metadata_parse_entries_yaml(args.metadataYaml);
		if (parsed._nay) {
			return parsed;
		}

		await files_metadata_db_write_entries(ctx, { fileNode: authorized._yay, entries: parsed._yay.entries });

		return Result({ _yay: null });
	},
});

/**
 * The agent's write door: set some keys, remove some others, leave the rest alone.
 *
 * The agent works with paths, so the node is resolved the same way its file reads resolve one. It
 * has no membership doc, so permissions are checked against the user it acts for, exactly like the
 * agent's content writes.
 */
export const update_entries_by_path = internalMutation({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		path: v.string(),
		set: files_metadata_entries_validator,
		remove: v.array(v.string()),
	},
	returns: v_result({ _yay: v.object({ path: v.string(), entries: files_metadata_entries_validator }) }),
	handler: async (ctx, args) => {
		if (args.agentSource) {
			const allowed = await ai_chat_workspaces_db_authorize_file_scope(ctx, { ...args, agentSource: args.agentSource });
			if (allowed._nay) return allowed;
		}
		const reader = await files_visible_db_create_reader(ctx, args);
		const resolved = await reader.findPath(args.path);
		if (reader.exhausted) return Result({ _nay: { message: "Metadata path lookup exceeded its read limit." } });

		if (!resolved || !(await reader.canRead(resolved.accessNode))) {
			return Result({ _nay: { message: "Not found" } });
		}
		const { entry, accessNode } = resolved;

		if (
			entry.kind === "private" &&
			(entry.pendingUpdate.preparation ||
				!entry.pendingUpdate.createIntent ||
				(entry.pendingUpdate.createIntent.kind === "text" && !entry.pendingUpdate.content))
		) {
			return Result({ _nay: { name: "preparing", message: "This draft is still preparing." } });
		}

		const membership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_user_organization_workspace_active", (q) =>
				q
					.eq("userId", args.userId)
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId)
					.eq("active", true),
			)
			.first();
		if (!membership) return Result({ _nay: { message: "Unauthorized" } });

		const authorized = await access_control_db_authorize_membership(ctx, {
			userAuth: { id: args.userId },
			membership,
			fileNode: accessNode ?? undefined,
			permission: "content.write",
		});
		if (authorized._nay) return authorized;

		if (accessNode) {
			const writable = await files_nodes_db_require_user_writable(ctx, { node: accessNode, userId: args.userId });
			if (writable._nay) return writable;
		}
		const busy = await files_move_reservations_db_check(ctx.db, {
			source: entry.kind === "saved" ? { kind: "saved", id: entry.node._id } : { kind: "private", id: entry.node._id },
		});
		if (busy._nay) return busy;
		if (entry.kind === "private") {
			const proposalBusy = await files_move_reservations_db_check(ctx.db, {
				source: { kind: "proposal", id: entry.pendingUpdate._id },
			});
			if (proposalBusy._nay) return proposalBusy;
		}

		const currentEntries =
			entry.kind === "private"
				? ((await files_metadata_maps_db_read(ctx.db, { kind: "pending", id: entry.pendingUpdate._id }))?.entries ?? [])
				: await files_metadata_db_read_entries(ctx, {
						organizationId: entry.node.organizationId,
						workspaceId: entry.node.workspaceId,
						fileNodeId: entry.node._id,
					});
		// Check the removed keys before applying them. A key that cannot exist would remove nothing, and
		// the call would still report success, so the caller would never learn it made a mistake.
		const removeKeys = files_metadata_validate_remove_keys(args.remove);
		if (removeKeys._nay) {
			return removeKeys;
		}

		const entries = files_metadata_apply_set_and_remove(currentEntries, { set: args.set, remove: args.remove });

		// The map the file ends up with is what gets checked, not just the keys this call touches:
		// the caps are about the whole map.
		const validated = files_metadata_validate_entries(entries);
		if (validated._nay) {
			return validated;
		}

		if (entry.kind === "private") {
			const revision = entry.pendingUpdate.revision + 1;
			const updatedAt = Date.now();
			await files_db_patch_pending_update({
				ctx,
				pendingUpdateId: entry.pendingUpdate._id,
				value: { revision, updatedAt },
			});
			const indexRevision = await files_pending_update_db_update_index_revision(ctx, {
				pendingUpdateId: entry.pendingUpdate._id,
				proposalRevision: revision,
			});
			await files_metadata_db_write_entries(ctx, {
				privateEntry: {
					...entry,
					pendingUpdate: { ...entry.pendingUpdate, revision, updatedAt, indexRevision },
				},
				entries: validated._yay.entries,
			});
		} else {
			await files_metadata_db_write_entries(ctx, { fileNode: entry.node, entries: validated._yay.entries });
		}

		return Result({ _yay: { path: entry.path, entries: validated._yay.entries } });
	},
});

// #endregion file metadata

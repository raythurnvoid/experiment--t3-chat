// Saved Files tree and table queries. Keep editor handlers out of this module.

import { internalQuery, query, type QueryCtx } from "./_generated/server.js";
import type { Doc, Id } from "./_generated/dataModel";
import {
	paginationOptsValidator,
	paginationResultValidator,
	type PaginationOptions,
	type PaginationResult,
	type RegisteredQuery,
} from "convex/server";
import { server_convex_get_user_fallback_to_anonymous, string_prefix_upper_bound } from "../server/server-utils.ts";
import { compareValues, v, type Infer, type Value } from "convex/values";
import { files_ROOT_ID, type files_DirectoryView, type files_IndexDirectoryView } from "../shared/files.ts";
import {
	files_sort_is_valid,
	files_sort_text_key,
	files_sort_value_key,
	type files_sort_Key,
	type files_sort_RowKey,
} from "../shared/files-sort.ts";
import {
	files_table_filter_is_valid,
	files_table_filter_order_field,
	files_table_filter_takes_name_prefix,
	files_table_metadata_field,
	type files_table_Filter,
} from "../shared/files-table.ts";
import { should_never_happen } from "../shared/shared-utils.ts";
import app_convex_schema, {
	files_sort_row_key_validator,
	files_sort_validator,
	files_table_filter_validator,
	files_saved_stream_validator,
	files_directory_view_validator,
	files_index_directory_view_validator,
	files_index_stream_validator,
} from "./schema.ts";
import { files_saved_placement_db_get_node } from "../server/files-saved-placement.ts";
import { files_saved_stream_db_create, files_saved_stream_db_create_directory } from "../server/files-saved-stream.ts";
import {
	files_saved_index_db_get_directory,
	files_saved_index_db_get_range_stream,
	files_saved_index_db_get_stream,
	files_saved_index_db_get_table_field,
	files_saved_index_db_get_view,
} from "../server/files-saved-index.ts";
import { files_index_range_apply, files_index_range_phases } from "../server/files-index-range.ts";
import {
	files_saved_placement_db_get_search_generation,
	files_saved_placement_db_get_view,
} from "../server/files-saved-placement.ts";
import { doc } from "convex-helpers/validators";
import { convex_error, convex_invalid_cursor_error } from "../server/convex-utils.ts";
import {
	access_control_create_file_checker,
	access_control_db_authorize_file_write,
	access_control_db_authorize_membership,
	access_control_db_filter_readable_file_nodes,
	access_control_db_resolve_role_refs,
	access_control_subject_validator,
} from "./access_control.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { files_share_rows_NODE_FIELDS, files_share_rows_principal_key } from "../server/files-share-rows.ts";
import { files_pending_overlay_db_has_saved_scope_job } from "../server/files-pending-overlay.ts";
import {
	files_node_public_doc_fields,
	files_tree_db_get_public_node_fields,
	files_nodes_db_get_tree_reader,
	files_tree_db_get_readable_node,
	files_tree_db_get_list_rows,
	files_tree_db_get_locked_node_ids,
	files_tree_db_get_rows,
	files_tree_locked_row_fields,
	files_tree_db_page_needs_split,
	files_tree_db_page_split_required,
	type files_tree_db_FileChecker,
	type files_tree_db_Reader,
} from "./files_tree_db.ts";
import { files_nodes_db_require_user_writable } from "../server/files-write-policy.ts";

// Reuse the loaded module between calls. Keep request state inside each query.
export const experimental_reuseContext = true;

const TREE_CHILDREN_MAX_ITEMS = 200;

// The index ranges one call may read. Each split guard below is this budget divided by its worst row.
const TREE_PAGE_MAX_RANGES = 3000;

// The page cap and the split guard of "Shared with you". Each share row is its own scope, so each one
// reads its node and checks its access. The worst row is shared with the member's second role.
// Loading a published Move file and its content head brings this to at most 18 reads (the cost test
// in `files_tree.budgets.test.ts` checks it), floor(3,000 / 18) = 166.
const TREE_SHARE_PAGE_MAX_ITEMS = 166;

// The page cap and the split guard of the custom-field filter share pages: the worst share row as
// above, another saved node load and its field docs: up to 27 reads for a published Move file,
// floor(3,000 / 27) = 111. Normal index docs can still point to reserved nodes during staging.
const TREE_SHARE_FILTER_PAGE_MAX_ITEMS = 111;

// The split guard of an owner's restricted rows in the tree and the folder table. An open row needs
// no read: the open children of a folder share one access scope, and the rows check each scope once.
// An owner restricted row is its own scope, so it checks access. The owner check is cached and
// each row checks its restricted scope is live: 1 read. Keep the conservative guard of 1,000.
const TREE_RESTRICTED_SPLIT_GUARD = 1000;

// The page cap and the split guard of the restricted rows of every other reader. Each row is its own
// scope, so it checks access. The worst row is one the member opens through their second role; a row
// they can open also checks write access. A locked row checks only read access. At most 16 index
// ranges (the cost test in `files_nodes.tree_locked_rows.test.ts` checks it), floor(3,000 / 16) = 187.
const TREE_RESTRICTED_MEMBER_SPLIT_GUARD = 187;

// The split guard of the open rows in the tree and the folder table. Most open rows share the
// folder's access and read nothing. A row the scope job has not reached gets the full check: the
// worst one is its own "Add people" root that still points at an old root, read through added people
// above and a second role. A folder costs 7 reads; a file also reads its content head: 8,
// floor(3,000 / 8) = 375 (measured in `files_tree.budgets.test.ts`).
const TREE_OPEN_SPLIT_GUARD = 375;

// Move rows load their saved placement and content head before access checks. A published file
// costs up to 18 reads for an open or member restricted row, and 7 for an owner's restricted row.
const TREE_COHORT_SPLIT_GUARD = 166;
const TREE_COHORT_RESTRICTED_OWNER_SPLIT_GUARD = 428;

// Metadata rows load the node separately from the access checker: an ordinary open file costs 10
// reads, and a published Move file costs 18. Use the Move cost for both index streams: normal field
// docs can point to reserved nodes before Move copies them. Owner restricted rows cost at most 7.
const TREE_METADATA_OPEN_SPLIT_GUARD = 166;
const TREE_METADATA_RESTRICTED_SPLIT_GUARD = 428;

// A published Move file costs 18 reads per Trash row, like a share row.
const TRASH_ENTRIES_PAGE_MAX_ITEMS = 50;
const TRASH_ENTRIES_SPLIT_GUARD = 166;

const TREE_ANCESTORS_MAX_DEPTH = 64;

/**
 * A split guard shrunk by what this call already read. The folder check before a page can walk a
 * long "Add people" chain (at most about 2,500 ranges at 500 levels), so less is left for the rows.
 * At least 1, so a page always moves on.
 */
async function db_shrink_split_guard(ctx: QueryCtx, guard: number) {
	// A row that reads nothing needs no guard.
	if (guard === Infinity) return guard;
	const { used } = (await ctx.meta.getTransactionMetrics()).databaseQueries;
	// Leave one range for the page query itself.
	return Math.max(1, Math.floor((guard * Math.max(0, TREE_PAGE_MAX_RANGES - used - 1)) / TREE_PAGE_MAX_RANGES));
}

/**
 * The split guard of an open stream. Its rows share the folder's "Add people" chain for their write
 * check, so check the folder's write access first: the rows reuse the answer, and the shrink then
 * counts that chain walk too. `folder` is null at the root.
 */
async function db_open_split_guard(
	ctx: QueryCtx,
	args: { checker: files_tree_db_FileChecker; folder: Doc<"files_nodes"> | null; guard: number },
) {
	await args.checker.can(args.folder, "content.write");
	return await db_shrink_split_guard(ctx, args.guard);
}

// The open row of the tree lists. These four fields cannot contain reserved `GLOBAL` or `SYSTEM`
// values in the visible tree.
const tree_open_row_fields = {
	...files_node_public_doc_fields,
	organizationId: v.id("organizations"),
	workspaceId: v.id("organizations_workspaces"),
	createdBy: v.id("users"),
	updatedBy: v.id("users"),
	locked: v.literal(false),
};

export const get_workspace_move_view = query({
	args: { membershipId: v.id("organizations_workspaces_users") },
	returns: v.union(
		v.null(),
		v.object({
			cohortId: v.union(v.id("files_move_cohorts"), v.null()),
			view: v.union(v.literal("before"), v.literal("after"), v.null()),
			generation: v.union(v.string(), v.literal(0)),
			searchGeneration: v.number(),
		}),
	),
	handler: async (ctx, args) => {
		const reader = await files_nodes_db_get_tree_reader(ctx, args);
		if (!reader) return null;
		const { cohortId, view, generation } = await files_saved_placement_db_get_view(ctx.db, reader.membership);
		// Search hooks use this too. Tree pagers ignore it, so a search change does not restart them.
		const searchGeneration = await files_saved_placement_db_get_search_generation(ctx.db, reader.membership);
		return { cohortId, view, generation, searchGeneration };
	},
});

/**
 * Whether the caller may write a file here. `nodeId` is the node that decides, the same one
 * `access_control_db_authorize_file_write` takes.
 *
 * An action cannot read the database, so every action that writes a file asks this first. Without
 * it those actions would still be asking the workspace, and would refuse the one person a grant was
 * meant for.
 */
export const get_current_user_file_write_permission = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		nodeId: v.union(v.id("files_nodes"), v.literal(files_ROOT_ID)),
	},
	returns: v.boolean(),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return false;
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return false;
		}

		const authorized = await access_control_db_authorize_file_write(ctx, { userAuth, membership, nodeId: args.nodeId });
		if (authorized._nay) {
			return false;
		}
		if (args.nodeId === files_ROOT_ID) {
			return true;
		}
		const node = await ctx.db.get("files_nodes", args.nodeId);
		return node !== null && !(await files_nodes_db_require_user_writable(ctx, { node, userId: userAuth.id }))._nay;
	},
});

export const get_file_node_for_membership = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		fileNodeId: v.string(),
	},
	returns: v.union(v.object(files_node_public_doc_fields), v.null()),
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

		const fileNodeId = ctx.db.normalizeId("files_nodes", args.fileNodeId);
		if (!fileNodeId) {
			return null;
		}

		const fileNode = await files_saved_placement_db_get_node(ctx.db, fileNodeId);
		if (!fileNode) {
			return null;
		}

		// The permission is checked against the node, not the workspace, so a file inside a restricted
		// folder is refused here even for somebody the workspace lets read everything else.
		const authorized = await access_control_db_authorize_membership(ctx, {
			userAuth,
			membership,
			permission: "content.read",
			fileNode,
		});
		if (authorized._nay) {
			return null;
		}

		// Return the lock source only when this member can read it.
		// Keep the ids and paths of folders the member cannot open private.
		const canWriteContent = await access_control_db_authorize_membership(ctx, {
			userAuth,
			membership,
			permission: "content.write",
			fileNode,
		});
		const writable = await files_nodes_db_require_user_writable(ctx, { node: fileNode, userId: userAuth.id });
		return files_tree_db_get_public_node_fields(
			fileNode,
			canWriteContent._nay ? "permission" : writable._nay ? "read_only" : null,
		);
	},
});

/**
 * Whether a node the caller could not open is locked or gone, so the node view can show the access
 * screen instead of going Home. Ask it only after `get_file_node_for_membership` answered `null`. It
 * answers no name: the node can be below a folder the caller cannot open.
 */
export const get_file_node_access_for_membership = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		fileNodeId: v.string(),
	},
	returns: v.union(v.literal("found"), v.literal("locked"), v.literal("missing")),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			throw convex_error({ message: "Unauthenticated" });
		}
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		const fileNodeId = ctx.db.normalizeId("files_nodes", args.fileNodeId);
		const fileNode = membership && fileNodeId ? await files_saved_placement_db_get_node(ctx.db, fileNodeId) : null;
		// A node of another workspace is missing here, so an id from elsewhere tells nothing.
		if (
			!membership ||
			!fileNode ||
			fileNode.organizationId !== membership.organizationId ||
			fileNode.workspaceId !== membership.workspaceId
		) {
			return "missing";
		}
		const authorized = await access_control_db_authorize_membership(ctx, {
			userAuth,
			membership,
			permission: "content.read",
			fileNode,
		});
		return authorized._nay ? "locked" : "found";
	},
});

/**
 * The README of one folder: its active file child whose name, in lowercase, is `readme.md`.
 *
 * Names sort by raw bytes, so no single index range finds every letter case. Scan the 8 case
 * variants of the prefix `rea` instead, in byte order. Then the first readable match is the same
 * README that a byte-ordered listing shows first.
 */
export const get_folder_readme = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		folderId: doc(app_convex_schema, "files_nodes").fields.parentId,
	},
	returns: v.union(
		v.null(),
		v.object({
			...files_node_public_doc_fields,
			// These four fields cannot contain reserved `GLOBAL` or `SYSTEM` values in the visible tree.
			organizationId: v.id("organizations"),
			workspaceId: v.id("organizations_workspaces"),
			createdBy: v.id("users"),
			updatedBy: v.id("users"),
		}),
	),
	handler: async (ctx, args) => {
		const reader = await files_nodes_db_get_tree_reader(ctx, { membershipId: args.membershipId });
		if (!reader) {
			return null;
		}
		const { userAuth, membership } = reader;

		// Use the same folder gate as `list_tree_children`: a folder the caller cannot open has no README.
		if (
			args.folderId !== files_ROOT_ID &&
			!(await files_tree_db_get_readable_node(ctx, { reader, nodeId: args.folderId }))
		) {
			return null;
		}

		const prefixes = ["REA", "REa", "ReA", "Rea", "rEA", "rEa", "reA", "rea"];
		const candidateLists = await Promise.all(
			prefixes.map((prefix) =>
				ctx.db
					.query("files_nodes")
					.withIndex("by_organization_workspace_parent_archiveOperation_kind_name", (q) => {
						const range = q
							.eq("organizationId", membership.organizationId)
							.eq("workspaceId", membership.workspaceId)
							.eq("moveCohortId", undefined)
							.eq("parentId", args.folderId)
							.eq("archiveOperationId", null)
							.eq("kind", "file")
							.gte("name", prefix);
						const upperBound = string_prefix_upper_bound(prefix);
						return upperBound === null ? range : range.lt("name", upperBound);
					})
					.take(50),
			),
		);

		// A Move takes its files out of the normal docs until it ends. Read the same ranges on the places
		// of the view that readers see now, so a README that the Move holds stays visible.
		const view = await files_saved_placement_db_get_view(ctx.db, membership);
		const selected = view.cohortId && view.view ? { cohortId: view.cohortId, view: view.view } : null;
		const placeLists = selected
			? await Promise.all(
					prefixes.map(async (prefix) => {
						const places = await ctx.db
							.query("files_saved_places")
							.withIndex("by_view_parent_archive_kind_name", (q) => {
								const range = q
									.eq("cohortId", selected.cohortId)
									.eq("view", selected.view)
									.eq("parentId", args.folderId)
									.eq("archiveOperationId", null)
									.eq("kind", "file")
									.gte("name", prefix);
								const upperBound = string_prefix_upper_bound(prefix);
								return upperBound === null ? range : range.lt("name", upperBound);
							})
							.take(50);
						const nodes = await Promise.all(
							places.map((place) => files_saved_placement_db_get_node(ctx.db, place.nodeId, selected)),
						);
						return nodes.filter((node) => node !== null);
					}),
				)
			: [];

		// Both sources give README names in plain ASCII, so a string sort keeps the byte order.
		const candidates = [...candidateLists.flat(), ...placeLists.flat()]
			.filter((fileNode) => fileNode.name.toLowerCase() === "readme.md")
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		const readmes = await access_control_db_filter_readable_file_nodes(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			subject: { kind: "user", userId: userAuth.id, plugin: null },
			nodes: candidates,
		});
		if (readmes.length === 0) {
			return null;
		}

		const [readme] = await files_tree_db_get_rows(ctx, { userAuth, membership, fileNodes: [readmes[0]] });
		return readme;
	},
});

/**
 * Whether the caller has a draft that adds, moves or removes items in this saved folder. The folder
 * table shows saved rows only, so it uses this to point to the Pending tab. A draft that only
 * changes content makes no place and no hide, so it gives no hint.
 */
export const has_drafts_in_folder = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		folderId: doc(app_convex_schema, "files_nodes").fields.parentId,
	},
	returns: v.boolean(),
	handler: async (ctx, args) => {
		const reader = await files_nodes_db_get_tree_reader(ctx, { membershipId: args.membershipId });
		if (!reader) {
			return false;
		}
		const { userAuth, membership } = reader;

		// Use the same folder gate as `list_tree_children`: a folder the caller cannot open shows no hint.
		if (
			args.folderId !== files_ROOT_ID &&
			!(await files_tree_db_get_readable_node(ctx, { reader, nodeId: args.folderId }))
		) {
			return false;
		}

		// A draft that adds or moves an item here has a visible place in this folder.
		const view = await files_saved_placement_db_get_view(ctx.db, membership);
		const selected = view.cohortId && view.view ? { cohortId: view.cohortId, view: view.view } : undefined;
		const views = selected ? [undefined, selected] : [undefined];
		const places = await Promise.all(
			views.map((moveView) =>
				ctx.db
					.query("files_pending_places")
					.withIndex("by_org_ws_user_visible_parent_name", (q) => {
						const visible = q
							.eq("organizationId", membership.organizationId)
							.eq("workspaceId", membership.workspaceId)
							.eq("userId", userAuth.id)
							.eq("moveView.cohortId", moveView?.cohortId)
							.eq("moveView.view", moveView?.view)
							.eq("isVisible", true);
						return args.folderId === files_ROOT_ID
							? visible.eq("parent.kind", "root")
							: visible.eq("parent.kind", "saved").eq("parent.id", args.folderId);
					})
					.first(),
			),
		);
		if (places.some((place) => place !== null)) {
			return true;
		}

		// A draft that moves, renames or deletes a saved item here has a hide in this folder.
		const hides = await Promise.all(
			views.map((moveView) =>
				ctx.db
					.query("files_pending_hides")
					.withIndex("by_org_ws_user_parent_name", (q) =>
						q
							.eq("organizationId", membership.organizationId)
							.eq("workspaceId", membership.workspaceId)
							.eq("userId", userAuth.id)
							.eq("moveView.cohortId", moveView?.cohortId)
							.eq("moveView.view", moveView?.view)
							.eq("parentId", args.folderId),
					)
					.first(),
			),
		);
		return hides.some((hide) => hide !== null);
	},
});

/**
 * Fail loudly when a stream row is not what its index range promised. The open streams check no
 * row's access, so a row of another workspace, or a row whose copied scope fields are out of step
 * with the node, must never show.
 */
function check_tree_stream_row(
	node: Doc<"files_nodes">,
	args: {
		membership: Pick<Doc<"organizations_workspaces_users">, "organizationId" | "workspaceId">;
		parentId: Doc<"files_nodes">["parentId"];
		restricted: boolean;
	},
) {
	if (
		node.organizationId !== args.membership.organizationId ||
		node.workspaceId !== args.membership.workspaceId ||
		node.parentId !== args.parentId ||
		node.archiveOperationId !== null ||
		node.isRestrictedScopeRoot !== args.restricted ||
		(node.restrictedScopeNodeId === node._id) !== args.restricted
	) {
		const errorMessage = "files_nodes tree stream row scope is mismatched";
		const errorData = { nodeId: node._id, parentId: args.parentId };
		console.error(errorMessage, errorData);
		throw should_never_happen(errorMessage, errorData);
	}
}

/**
 * Check the sort, filter, name prefix and segment of one folder table stream, and say how to read
 * it. Returns null when the stream has no rows: an invalid sort, or a `missing` segment that this
 * order does not have. Throws on an invalid filter or page limit.
 */
function get_table_read_args(args: {
	kind: Doc<"files_nodes">["kind"];
	sort: Infer<typeof files_sort_validator>;
	filter: Infer<typeof files_table_filter_validator> | null;
	namePrefix: string | null;
	segment: "value" | "missing";
	paginationOpts: { numItems: number };
}) {
	if (!files_sort_is_valid(args.sort)) {
		return null;
	}
	const sort = args.sort[0]!;
	const filter = args.filter;
	if (
		!Number.isInteger(args.paginationOpts.numItems) ||
		args.paginationOpts.numItems < 1 ||
		(filter !== null &&
			(!files_table_filter_is_valid(filter) || sort.field !== files_table_filter_order_field(filter))) ||
		(args.namePrefix !== null &&
			(filter === null ||
				!files_table_filter_takes_name_prefix(filter) ||
				!files_table_filter_is_valid({ kind: "name", field: "name", op: "starts_with", value: args.namePrefix })))
	)
		throw convex_error({ message: "Invalid table filter or page limit." });

	// Only an extension or size sort with no filter keeps the rows with no value in a `missing`
	// segment. Folders have no size, so the size sort reads them by name in the `value` segment. A
	// metadata sort hides the rows with no value.
	if (
		args.segment === "missing" &&
		(filter !== null ||
			(sort.field !== "extension" && sort.field !== "size") ||
			(sort.field === "size" && args.kind === "folder"))
	) {
		return null;
	}

	// `name starts with` is one range on the stored name key. The upper bound is null only for an
	// empty key (a prefix of only accent marks), and that prefix matches every name.
	const namePrefixText = filter?.kind === "name" ? filter.value : args.namePrefix;
	const namePrefixStart = namePrefixText === null ? null : files_sort_text_key(namePrefixText);
	const namePrefix =
		namePrefixStart === null ? null : { start: namePrefixStart, end: string_prefix_upper_bound(namePrefixStart) };

	return { sort, filter, namePrefix, metadataField: files_table_metadata_field({ sort, filter }) };
}

/**
 * Read one page of the children of one folder that have a custom field (metadata or frontmatter).
 * The page comes from the field's committed field docs, which carry the node's sort fields.
 *
 * `tail` is one index range after the fixed fields: the value first, then the name.
 *
 * `rows` is null when the page must split before its per-doc reads. A row that a background job has
 * not reached yet is left out, so `rows` can be shorter than `result.page`.
 */
async function db_page_children_by_field(
	ctx: QueryCtx,
	args: {
		tenant: Pick<Doc<"files_nodes">, "organizationId" | "workspaceId">;
		checker: files_tree_db_FileChecker;
		folder: Doc<"files_nodes"> | null;
		parentId: Doc<"files_nodes">["parentId"];
		restricted: boolean;
		kind: Doc<"files_nodes">["kind"];
		metadataField: string;
		direction: "asc" | "desc";
		indexTag: Awaited<ReturnType<typeof files_saved_index_db_get_stream>>["tag"];
		savedTag: Parameters<typeof files_saved_placement_db_get_node>[2];
		tail: Parameters<typeof files_index_range_apply>[1];
		paginationOpts: PaginationOptions;
	},
) {
	const guard = args.restricted
		? await db_shrink_split_guard(ctx, TREE_METADATA_RESTRICTED_SPLIT_GUARD)
		: await db_open_split_guard(ctx, {
				checker: args.checker,
				folder: args.folder,
				guard: TREE_METADATA_OPEN_SPLIT_GUARD,
			});
	const result = await ctx.db
		.query("files_metadata_docs")
		.withIndex("by_org_ws_source_archive_docKind_field_parent_restricted_sort", (q) =>
			files_index_range_apply(
				q
					.eq("organizationId", args.tenant.organizationId)
					.eq("workspaceId", args.tenant.workspaceId)
					.eq("sourceKind", "committed")
					.eq("moveView.cohortId", args.indexTag?.cohortId)
					.eq("moveView.view", args.indexTag?.view)
					.eq("archiveOperationId", undefined)
					.eq("docKind", "field")
					.eq("fieldPath", args.metadataField)
					.eq("parentId", args.parentId)
					.eq("isRestrictedScopeRoot", args.restricted)
					.eq("nodeKind", args.kind),
				args.tail,
			),
		)
		.order(args.direction)
		.paginate({
			...args.paginationOpts,
			numItems: Math.min(args.paginationOpts.numItems, TREE_CHILDREN_MAX_ITEMS, guard),
			maximumBytesRead: 4 * 1024 * 1024,
		});

	if (files_tree_db_page_needs_split(result, guard)) {
		return { result, rows: null };
	}

	const rows = await Promise.all(
		result.page.map(async (fieldDoc) => {
			const node =
				fieldDoc.sourceKind === "committed"
					? await files_saved_placement_db_get_node(ctx.db, fieldDoc.fileNodeId, args.savedTag)
					: null;
			if (!node || fieldDoc.sourceKind !== "committed") {
				const errorMessage = "fieldDoc.fileNodeId points to a missing files_nodes doc";
				const errorData = { fieldDocId: fieldDoc._id };
				console.error(errorMessage, errorData);
				throw should_never_happen(errorMessage, errorData);
			}
			// Archive, restrict and Move change the node first, and a background job copies the new
			// scope onto its field docs later. Until then the row belongs to another stream, so leave
			// it out, and the page can come back short. A node of another workspace is still a bug.
			if (
				node.organizationId === args.tenant.organizationId &&
				node.workspaceId === args.tenant.workspaceId &&
				(node.archiveOperationId !== null ||
					node.parentId !== args.parentId ||
					node.isRestrictedScopeRoot !== args.restricted)
			) {
				return null;
			}
			// Archive, then Restore with Keep both, can rename a node with many saved docs in the same
			// folder before the saved scope job copies the new name. Leave the row out while that job is
			// pending.
			if (
				(fieldDoc.sortName !== node.sortName || fieldDoc.name !== node.name) &&
				fieldDoc.nodeKind === node.kind &&
				(await files_pending_overlay_db_has_saved_scope_job(ctx, node._id))
			) {
				return null;
			}
			// The field doc copies the node's name and kind. A stale copy would put the row in the
			// wrong place or the wrong stream, so it must fail loudly.
			if (fieldDoc.sortName !== node.sortName || fieldDoc.name !== node.name || fieldDoc.nodeKind !== node.kind) {
				const errorMessage = "fieldDoc sort fields are mismatched";
				const errorData = { fieldDocId: fieldDoc._id, nodeId: node._id };
				console.error(errorMessage, errorData);
				throw should_never_happen(errorMessage, errorData);
			}

			return { node, fieldDoc, sortValue: fieldDoc.sortValue ?? null };
		}),
	);

	return { result, rows: rows.filter((row) => row !== null) };
}

/**
 * The `principalKey`s of the share rows a member reads, by `principalIndex`: 0 is the member, 1 and
 * 2 are their workspace role and organization role (`access_control_db_resolve_role_refs`), 3 is
 * "Everyone in this workspace can view". A role they do not have has no key, and a member without
 * workspace read (a guest) has no workspace key, like the permission check.
 */
export async function files_tree_db_get_share_principal_keys(
	ctx: QueryCtx,
	reader: {
		userAuth: { id: Id<"users"> };
		membership: Doc<"organizations_workspaces_users">;
		defaultWorkspaceId: Id<"organizations_workspaces">;
		hasWorkspaceRead: boolean;
	},
) {
	const roleRefs = await access_control_db_resolve_role_refs(ctx, {
		organizationId: reader.membership.organizationId,
		workspaceId: reader.membership.workspaceId,
		defaultWorkspaceId: reader.defaultWorkspaceId,
		userId: reader.userAuth.id,
	});
	// Fixed places, so a missing role never moves the workspace key to a role index.
	return [
		files_share_rows_principal_key("user", reader.userAuth.id),
		roleRefs[0] ? files_share_rows_principal_key("role", roleRefs[0]) : null,
		roleRefs[1] ? files_share_rows_principal_key("role", roleRefs[1]) : null,
		reader.hasWorkspaceRead ? files_share_rows_principal_key("workspace", reader.membership.workspaceId) : null,
	];
}

/**
 * The tree rows of one page of share rows. A share row is a copy, so each row keeps a full access
 * check: its node must be a restricted root of the reader's workspace (or an extended root, with
 * `extendedRoots`) and readable by the reader.
 * Its copied fields must match the node, so the node is still where the index range read it: under
 * the read's folder and live. Rows that fail are dropped, so a page can be short.
 */
async function db_get_share_tree_rows(
	ctx: QueryCtx,
	args: {
		reader: {
			userAuth: { id: Id<"users"> };
			membership: Doc<"organizations_workspaces_users">;
			hasWorkspaceRead: boolean;
			checker: files_tree_db_FileChecker;
		};
		shareRows: Doc<"files_share_rows">[];
		/** Also keep rows of items with added people. The folder streams list only restricted children. */
		extendedRoots: boolean;
	},
) {
	const { userAuth, membership } = args.reader;

	const pairs = (
		await Promise.all(
			args.shareRows.map(async (shareRow) => ({
				shareRow,
				node: await files_saved_placement_db_get_node(ctx.db, shareRow.nodeId, shareRow.moveView),
			})),
		)
	).filter((pair): pair is { shareRow: Doc<"files_share_rows">; node: Doc<"files_nodes"> } => {
		const { shareRow, node } = pair;
		if (node === null) {
			return false;
		}
		// The overlay flush keeps the copy in step with the node. A copy out of step is a bug, and its
		// row would show in the wrong folder, segment or order.
		if (
			shareRow.nodeCreationTime !== node._creationTime ||
			files_share_rows_NODE_FIELDS.some((field) => shareRow[field] !== (node[field] ?? null))
		) {
			console.error("files_share_rows copy is mismatched", { shareRowId: shareRow._id, nodeId: node._id });
			return false;
		}
		return (
			node.organizationId === membership.organizationId &&
			node.workspaceId === membership.workspaceId &&
			(node.restrictedScopeNodeId === node._id || (args.extendedRoots && node.extendedScopeNodeId === node._id))
		);
	});
	const kept: typeof pairs = [];
	for (const pair of pairs) {
		if (await args.reader.checker.can(pair.node, "content.read")) {
			kept.push(pair);
		}
	}
	const treeRows = await files_tree_db_get_rows(ctx, {
		userAuth,
		membership,
		checker: args.reader.checker,
		fileNodes: kept.map((pair) => pair.node),
	});
	return kept.map((pair, index) => ({ shareRow: pair.shareRow, treeRow: treeRows[index]! }));
}

/**
 * One page of the children of one folder, of one kind. The Files tree loads each open folder with it.
 *
 * Saved rows only: UI lists never show drafts. Drafts show in the Pending tab and to the agent
 * (files-explorer-tree skill, "Saved-only lists").
 *
 * Like the folder table, each kind has an open stream and a restricted twin. The open stream reads
 * the children that are not their own restricted root. When the caller may read the folder, every
 * such child is readable. Every reader gets the twin; rows they cannot open come back locked. So no
 * row is dropped after paging, and pages are full. The client merges the streams. Live rows come
 * in the folder table's name order `(sortName, name)`. Trash has its own list.
 */
export const list_tree_children = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		stream: v.union(v.literal("normal"), v.literal("cohort")),
		pageView: v.optional(files_directory_view_validator),
		parentId: doc(app_convex_schema, "files_nodes").fields.parentId,
		kind: doc(app_convex_schema, "files_nodes").fields.kind,
		/**
		 * Read the children that are their own restricted root.
		 */
		restricted: v.boolean(),
		paginationOpts: paginationOptsValidator,
	},
	returns: v.object({
		...paginationResultValidator(v.union(v.object(tree_open_row_fields), v.object(files_tree_locked_row_fields)))
			.fields,
		directoryView: files_directory_view_validator,
	}),
	handler: async (ctx, args) => {
		// Every refusal gives this one answer: the caller cannot open this folder. The path door tells a
		// locked folder from a missing one.
		const refused = { page: [], isDone: true, continueCursor: "", directoryView: null };

		const reader = await files_nodes_db_get_tree_reader(ctx, { membershipId: args.membershipId });
		if (!reader) {
			return refused;
		}
		const { userAuth, membership } = reader;

		// A grant-only member reads no open node, and they get their root rows from
		// `list_tree_shared_roots` instead.
		let folder: Doc<"files_nodes"> | null = null;
		if (args.parentId === files_ROOT_ID) {
			if (!reader.hasWorkspaceRead) {
				return refused;
			}
		} else {
			folder = await files_tree_db_get_readable_node(ctx, { reader, nodeId: args.parentId });
			if (!folder) {
				return refused;
			}
		}

		const saved = await files_saved_stream_db_create_directory(ctx.db, membership, args);
		if (saved.empty) return { ...refused, directoryView: saved.directoryView };

		const baseGuard =
			args.stream === "cohort"
				? args.restricted && reader.isOwner
					? TREE_COHORT_RESTRICTED_OWNER_SPLIT_GUARD
					: TREE_COHORT_SPLIT_GUARD
				: !args.restricted
					? TREE_OPEN_SPLIT_GUARD
					: reader.isOwner
						? TREE_RESTRICTED_SPLIT_GUARD
						: TREE_RESTRICTED_MEMBER_SPLIT_GUARD;
		const guard = !args.restricted
			? await db_open_split_guard(ctx, { checker: reader.checker, folder, guard: baseGuard })
			: await db_shrink_split_guard(ctx, baseGuard);
		const paginationOpts = {
			...args.paginationOpts,
			numItems: Math.min(args.paginationOpts.numItems, TREE_CHILDREN_MAX_ITEMS, guard),
		};
		const rawResult = await saved.queries
			.by_parent_archive_restricted_kind_sort_name((q) =>
				q
					.eq("parentId", args.parentId)
					.eq("archiveOperationId", null)
					.eq("isRestrictedScopeRoot", args.restricted)
					.eq("kind", args.kind),
			)
			.paginate(paginationOpts);
		if (files_tree_db_page_needs_split(rawResult, guard)) {
			return { ...files_tree_db_page_split_required(rawResult), directoryView: saved.directoryView };
		}
		const result = { ...rawResult, directoryView: saved.directoryView, page: await saved.read_nodes(rawResult.page) };
		for (const node of result.page) {
			check_tree_stream_row(node, {
				membership,
				parentId: args.parentId,
				restricted: args.restricted,
			});
		}

		const page = await files_tree_db_get_list_rows(ctx, {
			userAuth,
			membership,
			checker: reader.checker,
			folder,
			fileNodes: result.page,
		});
		// A page can be empty after a split. Only isDone ends the folder.
		return { ...result, page };
	},
});

/**
 * One page of one stream of one folder's children, for the folder table.
 *
 * A stream is one kind, one segment, and either the open or the restricted children. It reads one
 * index range with one `.paginate()`. The filter picks the index, and the index fixes the order, so
 * `sort` must be the filter's order (`files_table_filter_order_field`). The browser merges the
 * streams by `sortKey` with `files_sort_compare`. Folders come first.
 *
 * The open stream reads the children that are not their own restricted root. When the caller may
 * read the folder, every such child is readable. Every reader gets the restricted stream; rows they
 * cannot open come back locked. So no row is dropped for access after paging, and pages are full.
 *
 * A custom field (metadata or frontmatter) is never read for a row the caller cannot open, and never
 * changes what they see. So only the owner reads the restricted stream by value. For other readers,
 * a custom-field sort gives the restricted stream by name, after every value row (its `sortKey` has
 * no value part), and a custom-field filter gives no restricted stream: the restricted children they
 * can open come from `list_tree_children_shared`.
 */
export const list_tree_children_sorted = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		stream: v.union(v.literal("normal"), v.literal("cohort")),
		pageView: v.optional(files_index_directory_view_validator),
		parentId: doc(app_convex_schema, "files_nodes").fields.parentId,
		kind: doc(app_convex_schema, "files_nodes").fields.kind,
		/**
		 * One clause: the filter's order when a filter is on, else the saved sort.
		 */
		sort: files_sort_validator,
		filter: v.union(files_table_filter_validator, v.null()),
		/**
		 * `name starts with`, next to an "is" filter only. A `name starts with` alone is the filter.
		 */
		namePrefix: v.union(v.string(), v.null()),
		/**
		 * Read the children that are their own restricted root.
		 */
		restricted: v.boolean(),
		/**
		 * The rows with no value. Only an extension or size sort with no filter has them.
		 */
		segment: v.union(v.literal("value"), v.literal("missing")),
		paginationOpts: paginationOptsValidator,
	},
	returns: v.object({
		...paginationResultValidator(
			v.union(
				v.object({
					...tree_open_row_fields,
					/**
					 * The row's index key in the table order. Compare it with `files_sort_compare`.
					 */
					sortKey: files_sort_row_key_validator,
				}),
				// Built only from the fields a locked row shows.
				v.object({ ...files_tree_locked_row_fields, sortKey: files_sort_row_key_validator }),
			),
		).fields,
		directoryView: files_index_directory_view_validator,
	}),
	handler: async (
		ctx,
		args,
	): Promise<
		PaginationResult<
			Awaited<ReturnType<typeof files_tree_db_get_list_rows>>[number] & { sortKey: files_sort_RowKey }
		> & { directoryView: files_IndexDirectoryView }
	> => {
		// Saved rows only: UI lists never show drafts. Drafts show in the Pending tab and to the agent
		// (files-explorer-tree skill, "Saved-only lists").

		// Every refusal gives this one answer, like `list_tree_children`.
		const refused = { page: [], isDone: true, continueCursor: "", directoryView: null };

		const reader = await files_nodes_db_get_tree_reader(ctx, { membershipId: args.membershipId });
		if (!reader) {
			return refused;
		}
		const { userAuth, membership } = reader;

		// A grant-only member reads no open node. "Shared with you" gives them their shared roots.
		let folder: Doc<"files_nodes"> | null = null;
		if (args.parentId === files_ROOT_ID) {
			if (!reader.hasWorkspaceRead) {
				return refused;
			}
		} else {
			folder = await files_tree_db_get_readable_node(ctx, { reader, nodeId: args.parentId });
			if (!folder) {
				return refused;
			}
		}

		const table = get_table_read_args(args);
		if (!table) return refused;
		const { sort, filter, namePrefix, metadataField } = table;
		const index = metadataField !== null ? await files_saved_index_db_get_directory(ctx.db, membership, args) : null;
		const pageMoveId = args.pageView ? ctx.db.normalizeId("files_move_cohorts", args.pageView.cohortId) : null;
		const saved = await files_saved_stream_db_create_directory(ctx.db, membership, {
			...args,
			pageView: index
				? undefined
				: args.pageView && pageMoveId
					? { ...args.pageView, cohortId: pageMoveId }
					: args.pageView === null
						? null
						: undefined,
			paginationOpts: index ? { ...args.paginationOpts, cursor: null, endCursor: undefined } : args.paginationOpts,
		});
		const directoryView = index ? index.directoryView : saved.directoryView;
		const empty = { ...refused, directoryView };
		if (index ? index.empty : saved.empty) return empty;

		// Only the owner reads the restricted metadata twin: its values decide the order, and other
		// readers may not see them. Other readers get the restricted children of a custom-field filter
		// from `list_tree_children_shared`, and those of a custom-field sort by name, below.
		const ownerOrOpen = !args.restricted || reader.isOwner;
		if (!ownerOrOpen && saved.empty) return empty;
		if (metadataField !== null && !ownerOrOpen && filter !== null) {
			return empty;
		}

		const direction = sort.direction;

		const table_page = async (
			result: PaginationResult<unknown>,
			rows: Array<{ node: Doc<"files_nodes">; sortKey: files_sort_Key | null }>,
		) => {
			for (const { node } of rows) {
				check_tree_stream_row(node, {
					membership,
					parentId: args.parentId,
					restricted: args.restricted,
				});
			}
			const listRows = await files_tree_db_get_list_rows(ctx, {
				userAuth,
				membership,
				checker: reader.checker,
				folder,
				fileNodes: rows.map((row) => row.node),
			});
			return {
				...result,
				directoryView,
				page: listRows.map((listRow, index) => {
					const row = rows[index]!;
					// Name, size, dates and extension are fields a locked row shows, so its key may use them.
					const sortKey: files_sort_RowKey = { parts: [row.sortKey], nameKey: [row.node.sortName, row.node.name] };
					return { ...listRow, sortKey };
				}),
			};
		};

		// A metadata or frontmatter key: its committed field docs carry the node's sort fields.
		if (metadataField !== null && ownerOrOpen) {
			const tail: Parameters<typeof files_index_range_apply>[1] = [];
			// "is" reads one value. Its rows are in name order, so the name prefix is one more range.
			if (filter?.kind === "text" && filter.op === "is") {
				tail.push(["eq", "sortValue", files_sort_value_key(filter.value)]);
				if (namePrefix) {
					tail.push(["gte", "sortName", namePrefix.start]);
					if (namePrefix.end !== null) tail.push(["lt", "sortName", namePrefix.end]);
				}
			} else if (filter?.kind === "text" && filter.op === "starts_with") {
				const start = files_sort_text_key(filter.value);
				const end = string_prefix_upper_bound(start);
				tail.push(["gte", "sortValue", start]);
				if (end !== null) tail.push(["lt", "sortValue", end]);
			}
			// Leave out docs with no value, such as a frontmatter map. Their missing key sorts before
			// `null`, and every stored key sorts after it.
			else tail.push(["gt", "sortValue", null]);

			const fieldPage = await db_page_children_by_field(ctx, {
				tenant: membership,
				checker: reader.checker,
				folder,
				parentId: args.parentId,
				restricted: args.restricted,
				kind: args.kind,
				metadataField,
				direction,
				indexTag: index?.tag,
				savedTag: saved.tag,
				tail,
				paginationOpts: args.paginationOpts,
			});
			if (fieldPage.rows === null) {
				return { ...files_tree_db_page_split_required(fieldPage.result), directoryView };
			}

			const page = await table_page(
				fieldPage.result,
				fieldPage.rows.map(({ node, sortValue }) => ({
					node,
					sortKey: sort.field === "name" ? [node.sortName, node.name] : [sortValue, node.sortName, node.name],
				})),
			);
			// An open row the scope job has not reached yet can come back locked. Its place in this order
			// comes from its value, so leave it out until the job ends; the page can be short then.
			return { ...page, page: page.page.filter((row) => !row.locked) };
		}

		const baseGuard =
			args.stream === "cohort"
				? args.restricted && reader.isOwner
					? TREE_COHORT_RESTRICTED_OWNER_SPLIT_GUARD
					: TREE_COHORT_SPLIT_GUARD
				: !args.restricted
					? TREE_OPEN_SPLIT_GUARD
					: reader.isOwner
						? TREE_RESTRICTED_SPLIT_GUARD
						: TREE_RESTRICTED_MEMBER_SPLIT_GUARD;
		const guard = !args.restricted
			? await db_open_split_guard(ctx, { checker: reader.checker, folder, guard: baseGuard })
			: await db_shrink_split_guard(ctx, baseGuard);
		const paginationOpts = {
			...args.paginationOpts,
			numItems: Math.min(args.paginationOpts.numItems, TREE_CHILDREN_MAX_ITEMS, guard),
		};

		const by_name = (node: Doc<"files_nodes">): files_sort_Key => [node.sortName, node.name];
		const stream = await (async (/* iife */): Promise<{
			result: PaginationResult<Doc<"files_nodes"> | Doc<"files_saved_places">>;
			sortKey: (node: Doc<"files_nodes">) => files_sort_Key | null;
		}> => {
			// Convex appends `_creationTime` to every index, so this index is in creation order.
			if (filter === null ? sort.field === "created" : filter.kind === "date" && filter.field === "created") {
				const day = filter?.kind === "date" ? filter : null;
				return {
					result: await saved.queries
						.by_parent_archive_restricted_kind_created({
							parentId: args.parentId,
							archiveOperationId: null,
							isRestrictedScopeRoot: args.restricted,
							kind: args.kind,
							day,
						})
						.order(direction)
						.paginate(paginationOpts),
					sortKey: (node) => [node._creationTime],
				};
			}

			if (filter === null ? sort.field === "updated" : filter.kind === "date") {
				const day = filter?.kind === "date" ? filter : null;
				return {
					result: await saved.queries
						.by_parent_archive_restricted_kind_updated((q) => {
							const children = q
								.eq("parentId", args.parentId)
								.eq("archiveOperationId", null)
								.eq("isRestrictedScopeRoot", args.restricted)
								.eq("kind", args.kind);
							return day === null
								? children
								: day.op === "before"
									? children.lt("updatedAt", day.start)
									: day.op === "after"
										? children.gte("updatedAt", day.end)
										: children.gte("updatedAt", day.start).lt("updatedAt", day.end);
						})
						.order(direction)
						.paginate(paginationOpts),
					sortKey: (node) => [node.updatedAt, node.sortName, node.name],
				};
			}

			// An "is" or "missing" filter reads one value. Its rows are in name order, so the name prefix
			// is one more range.
			if (filter?.kind === "extension") {
				const extension = filter.op === "is" ? filter.value.toLowerCase() : null;
				return {
					result: await saved.queries
						.by_parent_archive_restricted_kind_ext((q) => {
							const value = q
								.eq("parentId", args.parentId)
								.eq("archiveOperationId", null)
								.eq("isRestrictedScopeRoot", args.restricted)
								.eq("kind", args.kind)
								.eq("lowercaseExtension", extension);
							if (!namePrefix) return value;
							const fromName = value.gte("sortName", namePrefix.start);
							return namePrefix.end === null ? fromName : fromName.lt("sortName", namePrefix.end);
						})
						.order(direction)
						.paginate(paginationOpts),
					sortKey: by_name,
				};
			}

			if (filter?.kind === "size" && (filter.op === "is" || filter.op === "missing")) {
				const size = filter.op === "is" ? filter.value : null;
				return {
					result: await saved.queries
						.by_parent_archive_restricted_kind_size((q) => {
							const value = q
								.eq("parentId", args.parentId)
								.eq("archiveOperationId", null)
								.eq("isRestrictedScopeRoot", args.restricted)
								.eq("kind", args.kind)
								.eq("contentByteSize", size);
							if (!namePrefix) return value;
							const fromName = value.gte("sortName", namePrefix.start);
							return namePrefix.end === null ? fromName : fromName.lt("sortName", namePrefix.end);
						})
						.order(direction)
						.paginate(paginationOpts),
					sortKey: by_name,
				};
			}

			// A size range orders by size. `at_most` leaves out the rows with no size.
			if (filter?.kind === "size") {
				const bound = filter.value;
				return {
					result: await saved.queries
						.by_parent_archive_restricted_kind_size((q) => {
							const children = q
								.eq("parentId", args.parentId)
								.eq("archiveOperationId", null)
								.eq("isRestrictedScopeRoot", args.restricted)
								.eq("kind", args.kind);
							return filter.op === "at_least"
								? children.gte("contentByteSize", bound)
								: children.gt("contentByteSize", null).lte("contentByteSize", bound);
						})
						.order(direction)
						.paginate(paginationOpts),
					sortKey: (node) => [node.contentByteSize, node.sortName, node.name],
				};
			}

			// Null means no extension or no known size. With no filter, those rows are the `missing`
			// segment, by name.
			const missing = args.segment === "missing";
			if (filter === null && sort.field === "extension") {
				return {
					result: await saved.queries
						.by_parent_archive_restricted_kind_ext((q) => {
							const children = q
								.eq("parentId", args.parentId)
								.eq("archiveOperationId", null)
								.eq("isRestrictedScopeRoot", args.restricted)
								.eq("kind", args.kind);
							return missing ? children.eq("lowercaseExtension", null) : children.gt("lowercaseExtension", null);
						})
						.order(missing ? "asc" : direction)
						.paginate(paginationOpts),
					sortKey: (node) => (missing ? null : [node.lowercaseExtension, node.sortName, node.name]),
				};
			}

			if (filter === null && sort.field === "size" && args.kind === "file") {
				return {
					result: await saved.queries
						.by_parent_archive_restricted_kind_size((q) => {
							const children = q
								.eq("parentId", args.parentId)
								.eq("archiveOperationId", null)
								.eq("isRestrictedScopeRoot", args.restricted)
								.eq("kind", args.kind);
							return missing ? children.eq("contentByteSize", null) : children.gt("contentByteSize", null);
						})
						.order(missing ? "asc" : direction)
						.paginate(paginationOpts),
					sortKey: (node) => (missing ? null : [node.contentByteSize, node.sortName, node.name]),
				};
			}

			// The name order: no filter with a name sort, a `name starts with` filter, folders in a size
			// sort (they have no size, so their key is null), and the restricted rows of a custom-field sort
			// for a reader who is not the owner (no value in their key, so they come after every value row).
			return {
				result: await saved.queries
					.by_parent_archive_restricted_kind_sort_name((q) => {
						const children = q
							.eq("parentId", args.parentId)
							.eq("archiveOperationId", null)
							.eq("isRestrictedScopeRoot", args.restricted)
							.eq("kind", args.kind);
						if (!namePrefix) return children;
						const fromName = children.gte("sortName", namePrefix.start);
						return namePrefix.end === null ? fromName : fromName.lt("sortName", namePrefix.end);
					})
					.order(sort.field === "name" ? direction : "asc")
					.paginate(paginationOpts),
				sortKey: (node) => (sort.field === "name" ? by_name(node) : null),
			};
		})();

		if (files_tree_db_page_needs_split(stream.result, guard)) {
			return { ...files_tree_db_page_split_required(stream.result), directoryView };
		}

		return await table_page(
			stream.result,
			(await saved.read_nodes(stream.result.page)).map((node) => ({ node, sortKey: stream.sortKey(node) })),
		);
	},
});

/**
 * The place of one field doc in the order: `[sortValue, sortName, name, fileNodeId]`. `sortValue` is
 * a number, a boolean or a text key.
 *
 * Docs of one file share a key on purpose. A save, a Move or an index run gives the file a new doc,
 * and the file must keep its place across pages. So keep `fileNodeId` last, and do not end the key
 * with a part of the doc itself, such as its `_creationTime` or `_id`: a new doc would then sort
 * past the cursor, and the page would lose the file or return it twice.
 */
const children_by_field_key_validator = v.array(v.union(v.string(), v.number(), v.boolean()));

/**
 * One native page of one folder's children that have a custom field, for the public
 * `/api/v1/files/query` route in folder mode. It reads the same field docs as the folder table.
 *
 * The caller is any subject: a user, a service account or a plugin pair. The rows are the ones the
 * subject can open. A row carries only its node id and its place in the order.
 *
 * Read the folder's own area only (`isRestrictedScopeRoot: false`), for every caller. In the folder
 * table only the owner reads the restricted children by value, because other readers may not see
 * those values. A public caller gets one rule instead: a restricted child is not in this list.
 *
 * Page by seek, not by a native cursor. During a Move or an index run a file's field doc moves
 * between the normal docs and the view docs. A native cursor of one source would then skip it. So
 * the caller sends the last key it used, and each source is read again from that key.
 *
 * Returns null when the subject cannot read the folder now, or when the folder is gone.
 */
export const list_children_by_field = internalQuery({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		subject: access_control_subject_validator,
		/**
		 * The folder to read. Null is the workspace root.
		 */
		folderId: v.union(v.id("files_nodes"), v.null()),
		kind: doc(app_convex_schema, "files_nodes").fields.kind,
		/**
		 * A qualified field, such as `metadata.status` or `frontmatter.due`.
		 */
		field: v.string(),
		/**
		 * `eq` reads one value in name order. It is strict by type: the number 850 and the text "850"
		 * are two values. `prefix` reads a range of text values in value order. Null reads every child
		 * that has a value, in value order.
		 */
		match: v.union(
			v.object({ kind: v.literal("eq"), value: v.union(v.string(), v.number(), v.boolean()) }),
			v.object({ kind: v.literal("prefix"), value: v.string() }),
			v.null(),
		),
		order: v.union(v.literal("asc"), v.literal("desc")),
		source: files_index_stream_validator,
		seek: v.object({
			/**
			 * The key of the last field doc the caller used. Null on the first page.
			 */
			lastKey: v.union(children_by_field_key_validator, v.null()),
			phase: v.number(),
		}),
		numItems: v.number(),
	},
	returns: v.union(
		v.object({
			rows: v.array(v.object({ nodeId: v.id("files_nodes"), key: children_by_field_key_validator })),
			/**
			 * The key of the last field doc this call read, also when its row was left out. Null when the
			 * call read no doc.
			 */
			frontier: v.union(children_by_field_key_validator, v.null()),
			phaseCount: v.number(),
			isDone: v.boolean(),
			/**
			 * The page was too large to read in one call. Ask again with fewer items.
			 */
			split: v.boolean(),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const checker = access_control_create_file_checker(ctx, args);

		// Check the folder in this query, on every call. The caller looked it up in another query, and
		// access may have changed since.
		let folder: Doc<"files_nodes"> | null = null;
		if (args.folderId === null) {
			if (!(await checker.can(null, "content.read"))) return null;
		} else {
			folder = await files_tree_db_get_readable_node(ctx, {
				reader: { membership: args, checker },
				nodeId: args.folderId,
			});
			if (!folder || folder.kind !== "folder" || folder.archiveOperationId !== null) return null;
		}

		const filter: files_table_Filter =
			args.match === null
				? { kind: "text", field: args.field, op: "present" }
				: args.match.kind === "eq"
					? { kind: "text", field: args.field, op: "is", value: args.match.value }
					: { kind: "text", field: args.field, op: "starts_with", value: args.match.value };
		const table = get_table_read_args({
			kind: args.kind,
			sort: [{ field: files_table_filter_order_field(filter), direction: args.order }],
			filter,
			namePrefix: null,
			segment: "value",
			paginationOpts: { numItems: args.numItems },
		});
		if (!table || table.metadataField === null) throw convex_error({ message: "Invalid table filter or page limit." });
		if (!Number.isInteger(args.seek.phase) || args.seek.phase < 0 || (args.seek.lastKey?.length ?? 4) !== 4) {
			throw convex_invalid_cursor_error("Invalid field list seek.");
		}

		// The window of the match, as the lowest and the highest key. An empty end means no limit.
		//
		// With no match, read every doc that has a value. A doc with no value has no key, and that sorts
		// before `null`. Every stored key (a number, a boolean or text) sorts after `null`. So the
		// window starts right after `null`.
		let start: Value[] = [null];
		let startInclusive = false;
		let end: Value[] = [];
		let endInclusive = false;
		if (args.match?.kind === "eq") {
			start = [files_sort_value_key(args.match.value)];
			startInclusive = true;
			end = start;
			endInclusive = true;
		} else if (args.match?.kind === "prefix") {
			const prefixStart = files_sort_text_key(args.match.value);
			const prefixEnd = string_prefix_upper_bound(prefixStart);
			start = [prefixStart];
			startInclusive = true;
			end = prefixEnd === null ? [] : [prefixEnd];
		}
		// Go on after the last key. One bound per field, so the seek replaces one side of the window.
		//
		// The key ends with the file id, not with the field doc's own `_creationTime` and `_id`. Names are
		// unique among live children, but not among field docs: a trashed file's doc stays in this range
		// until its scope job runs. And a save gives the same file a new doc. With the doc's creation time
		// in the key, that new doc could sort before the last key of the page, and the file would be
		// skipped (or come twice in the other order). The file id stays the same.
		const phases = files_index_range_phases({
			fields: ["sortValue", "sortName", "name", "fileNodeId"],
			order: args.order,
			start: args.seek.lastKey && args.order === "asc" ? args.seek.lastKey : start,
			end: args.seek.lastKey && args.order === "desc" ? args.seek.lastKey : end,
			startInclusive: args.seek.lastKey && args.order === "asc" ? false : startInclusive,
			endInclusive: args.seek.lastKey && args.order === "desc" ? false : endInclusive,
		});
		const tail = phases[args.seek.phase];
		if (!tail) return { rows: [], frontier: null, phaseCount: phases.length, isDone: true, split: false };

		const parentId = folder?._id ?? files_ROOT_ID;
		// Only background work on this range moves its docs between the sources. A save or a Move
		// elsewhere must not make this read fail.
		const index = await files_saved_index_db_get_range_stream(ctx, {
			tenant: args,
			checker,
			field: table.metadataField,
			parentId,
			kind: args.kind,
			source: args.source,
		});
		const saved = await files_saved_stream_db_create_directory(ctx.db, args, {
			parentId,
			stream: args.source.kind,
			paginationOpts: { numItems: args.numItems, cursor: null },
		});
		const fieldPage = await db_page_children_by_field(ctx, {
			tenant: args,
			checker,
			folder,
			parentId,
			restricted: false,
			kind: args.kind,
			metadataField: table.metadataField,
			direction: args.order,
			indexTag: index.tag,
			savedTag: saved.tag,
			tail,
			paginationOpts: { numItems: args.numItems, cursor: null },
		});
		if (fieldPage.rows === null) {
			return { rows: [], frontier: null, phaseCount: phases.length, isDone: false, split: true };
		}

		for (const { node } of fieldPage.rows) {
			check_tree_stream_row(node, { membership: args, parentId, restricted: false });
		}
		// The children of a readable folder share its access, so most rows need no check. A row the
		// scope job has not reached yet can still be locked. Leave it out: its place in this order comes
		// from its value, and a locked row shows no value.
		const lockedIds = await files_tree_db_get_locked_node_ids({
			checker,
			folder,
			fileNodes: fieldPage.rows.map((row) => row.node),
		});
		// The frontier is read before the access check, so it can be a doc the caller cannot open. It
		// must never reach a caller as plain text: the route seals it inside the public cursor.
		const last = fieldPage.result.page.at(-1);

		return {
			rows: fieldPage.rows.flatMap(({ node, sortValue }) =>
				lockedIds.has(node._id) || sortValue === null
					? []
					: [{ nodeId: node._id, key: [sortValue, node.sortName, node.name, node._id] }],
			),
			// Every doc in this range is a committed field doc with a value. The checks only narrow the
			// optional schema fields.
			frontier:
				last?.sourceKind === "committed" &&
				last.sortValue !== undefined &&
				last.sortName !== undefined &&
				last.name !== undefined
					? [last.sortValue, last.sortName, last.name, last.fileNodeId]
					: null,
			phaseCount: phases.length,
			isDone: fieldPage.result.isDone,
			split: false,
		};
	},
});

export type files_tree_list_children_by_field_Result =
	typeof list_children_by_field extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * One page of one share stream of one folder's children, for a custom-field (metadata or
 * frontmatter) filter of the folder table: the restricted children shared with a member that match.
 * Every other sort and filter reads the restricted twin of `list_tree_children_sorted`.
 *
 * A locked child's custom field is never read, so the filter never shows it, and its value never
 * changes the rows, the page size or the cursor. So a member reads their share rows instead of the
 * twin: they list only children the member can open (checked again per row), and a row is kept
 * when its own field doc matches. An "is" filter is in name order, so its rows merge with the open
 * rows by name. A "starts with" or "present" filter is in value order, so these rows have no value
 * in their key and come after the value rows, by name. The owner reads the restricted metadata twin
 * of `list_tree_children_sorted`, so the owner gets an empty page.
 *
 * A share row is one copy per share (one grant to a user, a role or the whole workspace), not one
 * per member who can read the node. A share to a role stays one row however many members hold the
 * role, and a role change writes nothing. So a member reads up to 4 streams per kind, by
 * `principalIndex` (`files_tree_db_get_share_principal_keys`), and the client drops a node it already
 * has.
 */
export const list_tree_children_shared = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		stream: v.union(v.literal("normal"), v.literal("cohort")),
		pageView: v.optional(files_index_directory_view_validator),
		parentId: doc(app_convex_schema, "files_nodes").fields.parentId,
		kind: doc(app_convex_schema, "files_nodes").fields.kind,
		/**
		 * 0 reads the member's own shares, 1 and 2 the shares of their roles, 3 the items everyone in the
		 * workspace can view.
		 */
		principalIndex: v.union(v.literal(0), v.literal(1), v.literal(2), v.literal(3)),
		sort: files_sort_validator,
		filter: v.union(files_table_filter_validator, v.null()),
		namePrefix: v.union(v.string(), v.null()),
		segment: v.union(v.literal("value"), v.literal("missing")),
		paginationOpts: paginationOptsValidator,
	},
	returns: v.object({
		...paginationResultValidator(
			v.object({
				...tree_open_row_fields,
				/**
				 * The row's index key in the table order. Compare it with `files_sort_compare`.
				 */
				sortKey: files_sort_row_key_validator,
			}),
		).fields,
		directoryView: files_index_directory_view_validator,
	}),
	handler: async (
		ctx,
		args,
	): Promise<
		PaginationResult<
			Awaited<ReturnType<typeof files_tree_db_get_rows>>[number] & { locked: false; sortKey: files_sort_RowKey }
		> & { directoryView: files_IndexDirectoryView }
	> => {
		// Saved rows only: UI lists never show drafts. Drafts show in the Pending tab and to the agent
		// (files-explorer-tree skill, "Saved-only lists").

		// Every refusal gives this one answer, like `list_tree_children`.
		const refused = { page: [], isDone: true, continueCursor: "", directoryView: null };

		const reader = await files_nodes_db_get_tree_reader(ctx, { membershipId: args.membershipId });
		if (!reader) {
			return refused;
		}
		const { membership } = reader;

		if (
			args.parentId === files_ROOT_ID
				? !reader.hasWorkspaceRead
				: !(await files_tree_db_get_readable_node(ctx, { reader, nodeId: args.parentId }))
		) {
			return refused;
		}
		const table = get_table_read_args(args);
		const index =
			table?.metadataField && table.filter?.kind === "text"
				? await files_saved_index_db_get_directory(ctx.db, membership, args)
				: null;
		const saved = await files_saved_stream_db_create_directory(ctx.db, membership, {
			...args,
			pageView: index ? undefined : (args.pageView as files_DirectoryView | undefined),
			paginationOpts: index ? { ...args.paginationOpts, cursor: null, endCursor: undefined } : args.paginationOpts,
		});
		const directoryView = index ? index.directoryView : saved.directoryView;
		const empty = { ...refused, directoryView };
		if (saved.empty) return empty;

		if (!table || reader.isOwner || table.metadataField === null || table.filter?.kind !== "text") {
			return empty;
		}
		const { sort, filter, namePrefix, metadataField } = table;

		// The server builds the key from the caller only, never from the client.
		const principalKey = (await files_tree_db_get_share_principal_keys(ctx, reader))[args.principalIndex];
		if (!principalKey) {
			return empty;
		}

		// Each share row reads its node, checks its access and reads its field doc.
		const guard = await db_shrink_split_guard(ctx, TREE_SHARE_FILTER_PAGE_MAX_ITEMS);
		const { tag } = saved;
		const result = await ctx.db
			.query("files_share_rows")
			.withIndex("by_org_ws_principal_parent_kind_archive_sortName_name", (q) => {
				const children = q
					.eq("organizationId", membership.organizationId)
					.eq("workspaceId", membership.workspaceId)
					.eq("principalKey", principalKey)
					.eq("moveView.cohortId", tag?.cohortId)
					.eq("moveView.view", tag?.view)
					.eq("parentId", args.parentId)
					.eq("kind", args.kind)
					.eq("archiveOperationId", null);
				if (!namePrefix) return children;
				const fromName = children.gte("sortName", namePrefix.start);
				return namePrefix.end === null ? fromName : fromName.lt("sortName", namePrefix.end);
			})
			// "is" reads one value, so its order is the name order. The value orders put these rows last, by name.
			.order(sort.field === "name" ? sort.direction : "asc")
			.paginate({ ...args.paginationOpts, numItems: Math.min(args.paginationOpts.numItems, guard) });

		if (files_tree_db_page_needs_split(result, guard)) {
			return { ...files_tree_db_page_split_required(result), directoryView };
		}

		const rows = await db_get_share_tree_rows(ctx, { reader, shareRows: result.page, extendedRoots: false });
		// Reads only restricted children the caller can open; role streams are capped by
		// MAX_FILE_SHARES_PER_ROLE. The workspace stream has no such cap, but it holds only items that
		// everyone can view, and only a caller with workspace read gets it, so the caller can open
		// them. Approved exception: a row that does not match is left out after this read, so a page
		// can be short.
		const selected = await files_saved_index_db_get_view(ctx.db, reader.membership);
		const fieldDocs = await Promise.all(
			rows.map(async ({ shareRow }) => {
				const node = await files_saved_placement_db_get_node(ctx.db, shareRow.nodeId);
				return node
					? files_saved_index_db_get_table_field(ctx, { fileNode: node, field: metadataField, selected })
					: null;
			}),
		);
		const start = filter.op === "present" ? null : files_sort_value_key(filter.value);
		const end = filter.op === "starts_with" ? string_prefix_upper_bound(files_sort_text_key(filter.value)) : null;
		// "is" compares the key with its type. A number or boolean key sorts before every text key, so
		// it never passes the `starts with` bounds.
		const matches = (sortValue: string | number | boolean | undefined) =>
			sortValue !== undefined &&
			(filter.op === "present" ||
				(filter.op === "is"
					? sortValue === start
					: compareValues(sortValue, start!) >= 0 && (end === null || compareValues(sortValue, end) < 0)));
		return {
			...result,
			directoryView,
			page: rows.flatMap(({ shareRow, treeRow }, index) => {
				const fieldDoc = fieldDocs[index];
				if (fieldDoc?.sourceKind !== "committed" || !matches(fieldDoc.sortValue)) return [];
				// The key comes from the share row, the index key of this page, so the merge sees what the
				// index sorted.
				const sortKey: files_sort_RowKey = {
					parts: [sort.field === "name" ? [shareRow.sortName, shareRow.name] : null],
					nameKey: [shareRow.sortName, shareRow.name],
				};
				return [{ ...treeRow, locked: false as const, sortKey }];
			}),
		};
	},
});

/**
 * A node and the readable folders above it, for deep links, reveal, and the breadcrumb.
 *
 * `ancestors` go from the top readable folder down to the node's parent. The walk stops at the
 * first folder the caller cannot read, because the tree cannot show a row under a folder it cannot
 * show. So the node's rows hang from the root. Every row still carries its `path` and `parentId`,
 * like `list_tree_children` rows, so the names of the locked folders above it are not secret.
 */
export const get_tree_ancestors = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		/**
		 * Keep raw IDs so invalid input returns null instead of an argument error.
		 */
		nodeId: v.string(),
	},
	returns: v.union(
		v.null(),
		v.object({
			node: v.object({
				...files_node_public_doc_fields,
				// These four fields cannot contain reserved `GLOBAL` or `SYSTEM` values in the visible tree.
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				createdBy: v.id("users"),
				updatedBy: v.id("users"),
			}),
			ancestors: v.array(
				v.object({
					...files_node_public_doc_fields,
					// These four fields cannot contain reserved `GLOBAL` or `SYSTEM` values in the visible tree.
					organizationId: v.id("organizations"),
					workspaceId: v.id("organizations_workspaces"),
					createdBy: v.id("users"),
					updatedBy: v.id("users"),
				}),
			),
		}),
	),
	handler: async (ctx, args) => {
		const reader = await files_nodes_db_get_tree_reader(ctx, { membershipId: args.membershipId });
		if (!reader) {
			return null;
		}

		const nodeId = ctx.db.normalizeId("files_nodes", args.nodeId);
		if (!nodeId) {
			return null;
		}

		// Archived nodes are allowed. The caller decides how to show them.
		const fileNode = await files_tree_db_get_readable_node(ctx, { reader, nodeId });
		if (!fileNode) {
			return null;
		}

		const ancestors: Doc<"files_nodes">[] = [];
		let parentId = fileNode.parentId;
		while (parentId !== files_ROOT_ID && ancestors.length < TREE_ANCESTORS_MAX_DEPTH) {
			const parent = await files_tree_db_get_readable_node(ctx, { reader, nodeId: parentId });
			if (!parent) {
				break;
			}

			ancestors.unshift(parent);
			parentId = parent.parentId;
		}

		const [node, ...ancestorRows] = await files_tree_db_get_rows(ctx, {
			userAuth: reader.userAuth,
			membership: reader.membership,
			fileNodes: [fileNode, ...ancestors],
		});
		return { node, ancestors: ancestorRows };
	},
});

/**
 * The "Shared with you" group of the Files tree: every share of the caller, one page of one
 * principal (see `list_tree_children_shared`). The client merges the 3 principal streams and drops
 * a node it already has. A share is always readable, so no row is locked.
 *
 * Saved rows only. A share inside a folder the member can open shows here and in its folder. The
 * owner reads everything, so the owner gets nothing. Live rows come in `(sortName, name)` order.
 * Trash has its own list.
 */
export const list_tree_shared_roots = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		savedStream: v.optional(files_saved_stream_validator),
		/**
		 * 0 reads the member's own shares, 1 and 2 the shares of their roles. Index 3 (everyone in the
		 * workspace) is not taken: those items are not shared with the member in particular.
		 */
		principalIndex: v.union(v.literal(0), v.literal(1), v.literal(2)),
		paginationOpts: paginationOptsValidator,
	},
	returns: paginationResultValidator(v.object(tree_open_row_fields)),
	handler: async (ctx, args) => {
		const refused = { page: [], isDone: true, continueCursor: "" };

		const reader = await files_nodes_db_get_tree_reader(ctx, { membershipId: args.membershipId });
		if (!reader || reader.isOwner) {
			return refused;
		}
		const principalKey = (await files_tree_db_get_share_principal_keys(ctx, reader))[args.principalIndex];
		if (!principalKey) {
			return refused;
		}
		const { tag } = await files_saved_stream_db_create(ctx.db, reader.membership, args.savedStream);
		const guard = await db_shrink_split_guard(ctx, TREE_SHARE_PAGE_MAX_ITEMS);

		const result = await ctx.db
			.query("files_share_rows")
			.withIndex("by_org_ws_principal_archive_sortName_name", (q) =>
				q
					.eq("organizationId", reader.membership.organizationId)
					.eq("workspaceId", reader.membership.workspaceId)
					.eq("principalKey", principalKey)
					.eq("moveView.cohortId", tag?.cohortId)
					.eq("moveView.view", tag?.view)
					.eq("archiveOperationId", null),
			)
			.paginate({
				...args.paginationOpts,
				numItems: Math.min(args.paginationOpts.numItems, guard),
			});

		// Each share row reads its node and checks its access (`TREE_SHARE_PAGE_MAX_ITEMS`).
		if (files_tree_db_page_needs_split(result, guard)) {
			return files_tree_db_page_split_required(result);
		}

		const rows = await db_get_share_tree_rows(ctx, { reader, shareRows: result.page, extendedRoots: true });
		return { ...result, page: rows.map((row) => ({ ...row.treeRow, locked: false as const })) };
	},
});

/**
 * The area picker of the Trash view: every active restricted folder the caller can open, by
 * `treePath`. The open part of the workspace is the picker's first choice and has no row.
 *
 * One page of one principal, like `list_tree_children_shared`. Members read their share rows. The
 * owner can open every folder, so the owner reads all restricted folders on principal 0 and gets
 * empty pages for 1 to 3. The client merges the streams by `treePath` and drops a node it already
 * has. Saved rows only. A guest has no Trash view and gets nothing.
 */
export const list_archive_areas = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		savedStream: files_saved_stream_validator,
		/**
		 * 0 reads the member's own shares, 1 and 2 the shares of their roles, and 3 the folders everyone
		 * in the workspace can view.
		 */
		principalIndex: v.union(v.literal(0), v.literal(1), v.literal(2), v.literal(3)),
		paginationOpts: paginationOptsValidator,
	},
	returns: paginationResultValidator(v.object(tree_open_row_fields)),
	handler: async (ctx, args) => {
		const refused = { page: [], isDone: true, continueCursor: "" };

		const reader = await files_nodes_db_get_tree_reader(ctx, { membershipId: args.membershipId });
		if (!reader || !reader.hasWorkspaceRead) {
			return refused;
		}
		const saved = await files_saved_stream_db_create(ctx.db, reader.membership, args.savedStream);

		if (reader.isOwner) {
			if (args.principalIndex !== 0) {
				return refused;
			}

			const guard = await db_shrink_split_guard(
				ctx,
				saved.tag ? TREE_COHORT_RESTRICTED_OWNER_SPLIT_GUARD : TREE_RESTRICTED_SPLIT_GUARD,
			);
			const result = await saved.queries
				.by_archive_restricted_kind_tree((q) =>
					q.eq("archiveOperationId", null).eq("isRestrictedScopeRoot", true).eq("kind", "folder"),
				)
				.paginate({ ...args.paginationOpts, numItems: Math.min(args.paginationOpts.numItems, guard) });
			if (files_tree_db_page_needs_split(result, guard)) {
				return files_tree_db_page_split_required(result);
			}

			const rows = await files_tree_db_get_rows(ctx, {
				userAuth: reader.userAuth,
				membership: reader.membership,
				checker: reader.checker,
				fileNodes: await saved.read_nodes(result.page),
			});
			return { ...result, page: rows.map((row) => ({ ...row, locked: false as const })) };
		}

		// The server builds the key from the caller only, never from the client.
		const principalKey = (await files_tree_db_get_share_principal_keys(ctx, reader))[args.principalIndex];
		if (!principalKey) {
			return refused;
		}
		const { tag } = saved;
		const guard = await db_shrink_split_guard(ctx, TREE_SHARE_PAGE_MAX_ITEMS);

		const result = await ctx.db
			.query("files_share_rows")
			.withIndex("by_org_ws_principal_restricted_kind_archive_treePath", (q) =>
				q
					.eq("organizationId", reader.membership.organizationId)
					.eq("workspaceId", reader.membership.workspaceId)
					.eq("principalKey", principalKey)
					.eq("moveView.cohortId", tag?.cohortId)
					.eq("moveView.view", tag?.view)
					.eq("isRestrictedScopeRoot", true)
					.eq("kind", "folder")
					.eq("archiveOperationId", null),
			)
			.paginate({ ...args.paginationOpts, numItems: Math.min(args.paginationOpts.numItems, guard) });

		// Each share row reads its node and checks its access (`TREE_SHARE_PAGE_MAX_ITEMS`).
		if (files_tree_db_page_needs_split(result, guard)) {
			return files_tree_db_page_split_required(result);
		}

		const rows = await db_get_share_tree_rows(ctx, { reader, shareRows: result.page, extendedRoots: false });
		return { ...result, page: rows.map((row) => ({ ...row.treeRow, locked: false as const })) };
	},
});

/**
 * The Trash view: the Trash entries of one area, newest delete first, then by the path each item had
 * when it moved to Trash. An entry is an item in Trash on its own. Items inside it from the same
 * delete do not show separately.
 *
 * `area` is the open part of the workspace (null) or one restricted folder the caller can open. A
 * restricted folder lists in the area of its parent, locked when the caller cannot open it.
 *
 * One index range, so reads grow with the rows returned at any Trash size. Each row reads its node in
 * the caller's current saved view.
 */
export const list_trash_entries = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		area: v.union(v.null(), v.id("files_nodes")),
		paginationOpts: paginationOptsValidator,
	},
	returns: paginationResultValidator(v.union(v.object(tree_open_row_fields), v.object(files_tree_locked_row_fields))),
	handler: async (ctx, args) => {
		const refused = { page: [], isDone: true, continueCursor: "" };

		const reader = await files_nodes_db_get_tree_reader(ctx, { membershipId: args.membershipId });
		// A guest has no Trash view.
		if (!reader || !reader.hasWorkspaceRead) {
			return refused;
		}
		if (args.area !== null) {
			const areaNode = await files_tree_db_get_readable_node(ctx, { reader, nodeId: args.area });
			if (areaNode?.restrictedScopeNodeId !== args.area) {
				return refused;
			}
		}

		return await files_tree_db_list_trash_entries(ctx, {
			reader,
			area: args.area,
			paginationOpts: args.paginationOpts,
		});
	},
});

/**
 * One page of `list_trash_entries` for a reader with workspace read and an area it may open. The agent's
 * `trash ls` reads the same page (`files_trash_agent.ts`).
 */
export async function files_tree_db_list_trash_entries(
	ctx: QueryCtx,
	args: { reader: files_tree_db_Reader; area: Id<"files_nodes"> | null; paginationOpts: PaginationOptions },
) {
	const { reader } = args;
	const { userAuth, membership } = reader;

	const guard = await db_shrink_split_guard(ctx, TRASH_ENTRIES_SPLIT_GUARD);
	const result = await ctx.db
		.query("files_trash_entries")
		.withIndex("by_org_ws_area_order_path", (q) =>
			q.eq("organizationId", membership.organizationId).eq("workspaceId", membership.workspaceId).eq("area", args.area),
		)
		.paginate({
			...args.paginationOpts,
			numItems: Math.min(args.paginationOpts.numItems, TRASH_ENTRIES_PAGE_MAX_ITEMS, guard),
		});
	if (files_tree_db_page_needs_split(result, guard)) {
		return files_tree_db_page_split_required(result);
	}

	// Entries follow the stored nodes. While a Move runs, the current view can already show a moved
	// node out of Trash. Its Move cleanup fixes the entry. Until then, leave the row out. Only nodes of
	// the running Move can differ, so this drops few rows.
	//
	// Do not compare the node's area with `args.area`. After an unrestrict, the entry lists in the new
	// area while the node can still have its old pointer. The list rows check each node's access.
	const nodes = await Promise.all(result.page.map((entry) => files_saved_placement_db_get_node(ctx.db, entry.nodeId)));
	const rows = await files_tree_db_get_list_rows(ctx, {
		userAuth,
		membership,
		checker: reader.checker,
		folder: { restrictedScopeNodeId: args.area, extendedScopeNodeId: null },
		fileNodes: nodes.filter((node): node is Doc<"files_nodes"> => node !== null && node.archiveOperationId !== null),
	});
	return { ...result, page: rows };
}

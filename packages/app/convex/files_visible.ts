import {
	paginationOptsValidator,
	paginationResultValidator,
	type PaginationResult,
	type RegisteredQuery,
} from "convex/server";
import { compareValues, v, type Infer, type Value } from "convex/values";
import { doc } from "convex-helpers/validators";
import { Result } from "common/errors-as-values-utils.ts";
import { z } from "zod";
import type { Doc, Id } from "./_generated/dataModel.js";
import { internalQuery, query, type QueryCtx } from "./_generated/server.js";
import app_convex_schema, {
	files_pending_target_validator,
	files_pending_parent_validator,
	files_metadata_search_plan_validator,
	ai_chat_workspaces_source_validator,
	files_saved_stream_validator,
	files_index_stream_validator,
	files_index_view_tag_validator,
} from "./schema.ts";
import { ai_chat_workspaces_db_authorize_file_scope } from "./ai_chat_workspaces.ts";
import { files_db_resolve_scope } from "./files_scopes.ts";
import { files_db_authorize_file_read } from "./files_volume_access.ts";
import {
	access_control_create_file_checker,
	access_control_db_can_act_on_file_node,
	access_control_db_filter_readable_file_nodes,
	access_control_subject_validator,
} from "./access_control.ts";
import { access_control_subject_reads_drafts } from "../shared/access-control.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { files_tree_db_list_spaces } from "./files_tree_db.ts";
import { files_metadata_folder_range_fits, files_metadata_typed_fields } from "../server/files-metadata-index.ts";
import { files_metadata_db_query_saved_plan } from "./files_metadata.ts";
import { files_db_get_visible_node_by_path } from "../server/files.ts";
import { files_visible_db_create_reader } from "./files_visible_db.ts";
import {
	files_saved_placement_db_get_node,
	files_saved_placement_db_get_proposal,
	files_saved_placement_db_get_search_generation,
	files_saved_placement_db_get_view,
} from "../server/files-saved-placement.ts";
import { files_saved_stream_db_create } from "../server/files-saved-stream.ts";
import {
	files_saved_index_db_get_range_view,
	files_saved_index_db_get_stream,
	files_saved_index_db_get_view,
} from "../server/files-saved-index.ts";
import { files_index_range_apply, files_index_range_phases } from "../server/files-index-range.ts";
import {
	files_tree_walk_db_boundaries,
	files_tree_walk_db_resolve_stack,
	files_tree_walk_check_frame,
	files_tree_walk_boundary_status_validator,
	files_tree_walk_frame_validator,
	files_tree_walk_phase,
	files_tree_walk_stack_validator,
	files_tree_walk_time_key,
	files_tree_walk_time_lower,
} from "../server/files-tree-walk.ts";
import {
	files_pending_overlay_LIST_STREAM_MAX_PAGE,
	files_pending_overlay_list_over_budget,
	files_pending_overlay_search_directory,
	files_pending_overlay_window_ranges,
} from "../server/files-pending-overlay.ts";
import { convex_error, convex_invalid_cursor_error, v_result } from "../server/convex-utils.ts";
import {
	path_tree_prefix_upper_bound,
	server_convex_get_user_fallback_to_anonymous,
	server_path_normalize,
	string_prefix_upper_bound,
} from "../server/server-utils.ts";
import {
	files_ANCESTOR_FIELD_COUNT,
	files_ROOT_ID,
	files_derive_tree_path_for_file_node,
	files_pending_update_content_size,
	files_pending_update_has_pending_chunks,
	files_pending_update_index_revision,
	type files_PendingTarget,
	type files_PendingParent,
} from "../shared/files.ts";
import { organizations_is_global_organization_id } from "../shared/organizations.ts";
import { path_name_of } from "../shared/paths.ts";
import { should_never_happen } from "../shared/shared-utils.ts";

// The page cap and the split guard of `list_private_folder_children`. The worst row is a saved node
// that is the top folder of a private space: it reads the node and runs a fresh access check. The
// cost test under `list_private_folder_children` checks that 250 such rows fit in 3,000 index ranges.
const PRIVATE_FOLDER_PAGE_MAX_ITEMS = 250;

// Outside the owner's overlay, the read filter of an agent stream checks access on this many rows at
// a time.
const STREAM_ACCESS_CHUNK = 25;

// The hidden folders one subtree stream call reads under the listing folder.
const STREAM_HIDDEN_FOLDERS_MAX = 1_000;

// The folders one `find -mmin` stream call reads when its frame reads folder by folder.
const STREAM_RECENT_FOLDERS_MAX = 25;

// The rows one `find -mmin` stream call reads from an area's time index. It is more than a page:
// recent rows outside the listing folder are dropped, and the call stops at a page of kept rows.
const STREAM_RECENT_READ_PAGE = 100;

/**
 * Whether a private node is still preparing: it has no create intent yet, or it is a text file whose
 * content is not sealed yet.
 */
export function files_visible_is_preparing(
	update: Pick<Doc<"files_pending_updates">, "createIntent" | "content"> | null | undefined,
) {
	const intent = update?.createIntent;
	return !intent || (intent.kind === "text" && !update?.content);
}

const entry_validator = v.object({
	target: files_pending_target_validator,
	path: v.string(),
	name: v.string(),
	kind: doc(app_convex_schema, "files_nodes").fields.kind,
	updatedAt: v.number(),
	/**
	 * Missing on a locked row: who changed an item is not shown to someone who cannot open it.
	 */
	updatedBy: v.optional(doc(app_convex_schema, "files_nodes").fields.updatedBy),
	contentType: doc(app_convex_schema, "files_nodes").fields.contentType,
	/**
	 * Bytes of the content this reader reads: the caller's draft when there is one, else the saved file,
	 * like Bash `stat`. Null for a folder and for a new file that is still preparing.
	 */
	size: v.union(v.number(), v.null()),
	preparing: v.boolean(),
	/**
	 * A saved child the caller cannot open. Its folder is readable, so its name, type, size and dates
	 * show, like a file `ls` lists but `cat` cannot read.
	 */
	locked: v.boolean(),
});

export type files_visible_list_Result =
	| {
			_yay: {
				items: ReadonlyArray<Infer<typeof entry_validator> & { match?: Infer<typeof metadata_match_validator> }>;
				/**
				 * A recursive listing only: the locked folders it did not enter, for "Permission denied" lines.
				 */
				denied?: string[];
				continueCursor: string | null;
				isDone: boolean;
			};
			_nay?: undefined;
	  }
	| { _nay: { message: string; name?: string }; _yay?: undefined };

export const internal_page = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
		workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
		visibilityUserId: v.id("users"),
		kind: v.union(v.literal("saved"), v.literal("private"), v.literal("moved")),
		parent: files_pending_parent_validator,
		cursor: paginationOptsValidator.fields.cursor,
		order: v.union(v.literal("asc"), v.literal("desc")),
	},
	returns: v.object({
		target: v.union(files_pending_target_validator, v.null()),
		savedNode: v.union(doc(app_convex_schema, "files_nodes"), v.null()),
		cursor: v.string(),
		done: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const fileScope = files_db_resolve_scope(ctx, args.workspaceId);
		const tenantScope =
			!organizations_is_global_organization_id(args.organizationId) && fileScope.kind === "workspace"
				? { organizationId: args.organizationId, workspaceId: fileScope.workspaceId }
				: null;
		if (fileScope.kind === "volume") {
			// A volume has saved entries only, even if a cursor asks for a private stream.
			if (args.kind !== "saved" || args.parent.kind === "private")
				return { target: null, savedNode: null, cursor: args.cursor ?? "", done: true };
			const authorized = await files_db_authorize_file_read(ctx, { ...args, userId: args.visibilityUserId });
			if (authorized._nay) return { target: null, savedNode: null, cursor: args.cursor ?? "", done: true };
		}
		const stream = args;
		const order = args.order;

		let target: files_PendingTarget | null = null;
		let savedNode: Doc<"files_nodes"> | null = null;
		let cursor: string;
		let done: boolean;

		if (stream.kind === "saved") {
			const parentId = stream.parent.kind === "saved" ? stream.parent.id : "root";

			const savedQuery = ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_parent_archiveOperation_name", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("parentId", parentId)
						.eq("archiveOperationId", null),
				);

			const page = await savedQuery.order(order).paginate({ cursor: stream.cursor, numItems: 1 });
			savedNode = page.page[0] ?? null;
			target = savedNode ? { kind: "saved", id: savedNode._id } : null;
			cursor = page.continueCursor;
			done = page.isDone;
		} else if (stream.kind === "private") {
			if (!tenantScope) return { target: null, savedNode: null, cursor: args.cursor ?? "", done: true };
			const parent = stream.parent;

			const page = await ctx.db
				.query("files_pending_nodes")
				.withIndex("by_organization_workspace_user_parent_state_name", (q) =>
					q
						.eq("organizationId", tenantScope.organizationId)
						.eq("workspaceId", tenantScope.workspaceId)
						.eq("userId", args.visibilityUserId)
						.eq("parent.kind", parent.kind)
						.eq("parent.id", parent.kind === "root" ? undefined : parent.id)
						.eq("state", "active"),
				)
				.order(order)
				.paginate({ cursor: stream.cursor, numItems: 1 });

			target = page.page[0] ? { kind: "private", id: page.page[0]._id } : null;
			cursor = page.continueCursor;
			done = page.isDone;
		} else {
			if (!tenantScope) return { target: null, savedNode: null, cursor: args.cursor ?? "", done: true };
			const parent = stream.parent;

			const pendingQuery = ctx.db
				.query("files_pending_updates")
				.withIndex("by_org_ws_user_pendingMove_destParent_destName", (q) =>
					q
						.eq("organizationId", tenantScope.organizationId)
						.eq("workspaceId", tenantScope.workspaceId)
						.eq("userId", args.visibilityUserId)
						.eq("pendingMove.destParent.kind", parent.kind)
						.eq("pendingMove.destParent.id", parent.kind === "root" ? undefined : parent.id),
				);

			const page = await pendingQuery.order(order).paginate({ cursor: stream.cursor, numItems: 1 });
			target = page.page[0]?.target ?? null;
			// Private replacement claims already appear in the private-node stream.
			if (target?.kind === "private") target = null;
			cursor = page.continueCursor;
			done = page.isDone;
		}

		return { target, savedNode, cursor, done };
	},
});

const visible_entry_validator = v.union(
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
);

export const internal_get_by_path = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		path: v.string(),
	},
	returns: visible_entry_validator,
	handler: async (ctx, args) => {
		if (args.agentSource) {
			const authorized = await ai_chat_workspaces_db_authorize_file_scope(ctx, {
				...args,
				agentSource: args.agentSource,
			});
			if (authorized._nay) return null;
		}
		const reader = await files_visible_db_create_reader(ctx, args);
		const entry = await reader.resolvePath(args.path);
		if (reader.exhausted) throw convex_error({ message: "This path needs too many reads. Use a shorter folder path." });
		return entry;
	},
});

export const internal_get_by_target = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		target: files_pending_target_validator,
	},
	returns: visible_entry_validator,
	handler: async (ctx, args) => {
		if (args.agentSource) {
			const authorized = await ai_chat_workspaces_db_authorize_file_scope(ctx, {
				...args,
				agentSource: args.agentSource,
			});
			if (authorized._nay) return null;
		}
		const reader = await files_visible_db_create_reader(ctx, args);
		const entry = await reader.resolveTarget(args.target);
		if (reader.exhausted) throw convex_error({ message: "This path needs too many reads. Use a shorter folder path." });
		return entry;
	},
});

/**
 * A chat keeps folder identity across moves and private publication, with current read access.
 */
export const internal_get_directory_path = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		target: files_pending_target_validator,
	},
	returns: v.union(v.object({ target: files_pending_target_validator, path: v.string() }), v.null()),
	handler: async (ctx, args) => {
		if (args.agentSource) {
			const authorized = await ai_chat_workspaces_db_authorize_file_scope(ctx, {
				...args,
				agentSource: args.agentSource,
			});
			if (authorized._nay) return null;
		}
		const reader = await files_visible_db_create_reader(ctx, { ...args, readLimit: 4096 });
		const access = await reader.resolveTargetAccess(args.target);
		if (reader.exhausted) throw convex_error({ message: "Folder path lookup exceeded its read limit." });
		// `cd` may enter a locked folder whose parent is open, so the next call stays in it. Only its
		// path comes back, which its locked row already shows.
		if (access.status === "locked")
			return access.node?.kind === "folder"
				? { target: { kind: "saved" as const, id: access.node._id }, path: access.node.path }
				: null;
		const entry = access.status === "found" ? access.entry : null;
		return entry?.node.kind === "folder"
			? {
					target:
						entry.kind === "saved"
							? { kind: "saved" as const, id: entry.node._id }
							: { kind: "private" as const, id: entry.node._id },
					path: entry.path,
				}
			: null;
	},
});

// Agent streams: each query reads one index stream of an agent listing. `files_pending_overlay_list`
// merges them into one page.

/**
 * Where a stream goes on. `rangeStart` starts a new index range (a subtree stream restarts after a
 * hidden folder), `cursor` is the Convex cursor inside that range, and `lastKey` is the index key of
 * the last decided row: the next call reads the same page again and skips the rows up to it.
 */
const stream_position_validator = v.object({
	rangeStart: v.union(v.string(), v.null()),
	cursor: v.union(v.string(), v.null()),
	lastKey: v.union(v.array(v.any()), v.null()),
});

type StreamPosition = Infer<typeof stream_position_validator>;

const moved_in_validator = v.object({ savedNodeId: v.id("files_nodes"), ownerTreePath: v.string() });

const stream_args = v.object({
	agentSource: v.optional(ai_chat_workspaces_source_validator),
	organizationId: doc(app_convex_schema, "files_nodes").fields.organizationId,
	workspaceId: doc(app_convex_schema, "files_nodes").fields.workspaceId,
	visibilityUserId: v.id("users"),
	subject: access_control_subject_validator,
	overlayUserId: v.optional(v.id("users")),
	// Copy discovery must refuse an incomplete folder instead of leaving rows out. Children its user
	// cannot open come back locked, so it decides about those itself.
	requireComplete: v.optional(v.boolean()),
	folderPath: v.string(),
	numItems: v.number(),
	position: stream_position_validator,
	savedStream: v.optional(files_saved_stream_validator),
	searchGeneration: v.optional(v.number()),
	seek: v.optional(v.object({ key: v.array(v.any()), inclusive: v.boolean() })),
});

/**
 * The stream args without the page: name search streams page with a plain search cursor.
 */
type StreamOpenArgs = Omit<Infer<typeof stream_args>, "numItems" | "position">;

function stream_move_view(args: Pick<StreamOpenArgs, "savedStream">) {
	return args.savedStream?.kind === "cohort" ? args.savedStream : undefined;
}

const stream_filter_args = {
	kind: v.optional(doc(app_convex_schema, "files_nodes").fields.kind),
	lowercaseExtension: v.optional(v.string()),
};

/**
 * The `updatedAt` window of `find -mmin` / `-mtime`, both ends included. Null is no bound.
 */
const updated_window_validator = v.object({ from: v.union(v.number(), v.null()), to: v.union(v.number(), v.null()) });

function updated_in(window: Infer<typeof updated_window_validator> | undefined, updatedAt: number) {
	return (
		!window || ((window.from === null || updatedAt >= window.from) && (window.to === null || updatedAt <= window.to))
	);
}

/**
 * Whether a row matches the stream filter, for the reads whose index does not hold it.
 */
function stream_filter_matches(
	args: { kind?: Doc<"files_nodes">["kind"]; lowercaseExtension?: string },
	row: Pick<Doc<"files_nodes">, "kind" | "lowercaseExtension">,
) {
	return (
		(args.kind === undefined || row.kind === args.kind) &&
		(args.lowercaseExtension === undefined ||
			(row.kind === "file" && row.lowercaseExtension === args.lowercaseExtension))
	);
}

/**
 * The metadata value a `meta search` row matched.
 */
const metadata_match_validator = v.object({
	fieldPath: v.string(),
	metadataKind: v.string(),
	sourceKind: v.union(v.literal("committed"), v.literal("pending")),
	valueKind: v.union(
		v.literal("none"),
		v.literal("string"),
		v.literal("number"),
		v.literal("boolean"),
		v.literal("maybe_date"),
	),
	stringValue: v.optional(v.string()),
	numberValue: v.optional(v.number()),
	booleanValue: v.optional(v.boolean()),
});

const stream_row_validator = v.object({
	/**
	 * The merge key: the name, the update time, or the owner's tree path.
	 */
	key: v.array(v.any()),
	/**
	 * Null for a moved-in folder row that only opens a nested stream.
	 */
	item: v.union(entry_validator, v.null()),
	movedIn: v.optional(moved_in_validator),
	match: v.optional(metadata_match_validator),
	/**
	 * Where the stream goes on when the merge stops after this row.
	 */
	position: stream_position_validator,
});

const stream_result = v_result({
	_yay: v.object({
		/**
		 * The listing root this call resolved. The merge refuses a cursor whose root changed.
		 */
		root: v.union(files_pending_parent_validator, v.null()),
		rows: v.array(stream_row_validator),
		/**
		 * The merge key of the last decided row. Rows up to it are decided.
		 */
		frontier: v.union(v.array(v.any()), v.null()),
		position: stream_position_validator,
		done: v.boolean(),
		decided: v.number(),
		/**
		 * True when the call stopped on the read budget. The merge then keeps the page size.
		 */
		overBudget: v.boolean(),
		/**
		 * Walk frames only: how many native ranges the frame's read has (`files_tree_walk_phase`).
		 */
		phaseCount: v.optional(v.number()),
	}),
});

type StreamDecision = {
	item: Infer<typeof entry_validator> | null;
	movedIn?: Infer<typeof moved_in_validator>;
	match?: Infer<typeof metadata_match_validator>;
};

function stream_done(root: files_PendingParent | null) {
	return Result({
		_yay: {
			root,
			rows: [],
			frontier: null,
			position: { rangeStart: null, cursor: null, lastKey: null },
			done: true,
			decided: 0,
			overBudget: false,
		},
	});
}

/**
 * The one gate of every agent stream: `files_db_authorize_file_read`, then under `ownerScope` the
 * owner's reader with an active membership. Hides and places are read only under `ownerScope`;
 * outside it a stream reads saved rows with the read filter. Transfer discovery has no
 * `agentSource`, so the gate does not rely on it.
 *
 * Also resolves the listing root. Returns null when the caller may not read here or the root is not
 * a folder, and a `permission_denied` nay when the root is a locked folder.
 */
async function db_stream_open(ctx: QueryCtx, args: StreamOpenArgs & { readLimit?: number }) {
	const authorized = await files_db_authorize_file_read(ctx, { ...args, userId: args.visibilityUserId });
	if (authorized._nay) return Result({ _yay: null });

	const organizationId = args.organizationId;
	const fileScope = files_db_resolve_scope(ctx, args.workspaceId);
	const saved = await files_saved_stream_db_create(ctx.db, args, args.savedStream);
	if (
		args.searchGeneration !== undefined &&
		args.searchGeneration !== (await files_saved_placement_db_get_search_generation(ctx.db, args))
	)
		throw convex_invalid_cursor_error("The saved Move search changed.");
	// The owner's overlay in a workspace. `tenant` is set only then, with the reader.
	const ownerScope =
		args.overlayUserId === args.visibilityUserId &&
		access_control_subject_reads_drafts(args.subject) &&
		!organizations_is_global_organization_id(organizationId) &&
		fileScope.kind === "workspace";
	const tenant = ownerScope ? { organizationId, workspaceId: fileScope.workspaceId } : null;
	const reader = tenant
		? await files_visible_db_create_reader(ctx, {
				...tenant,
				userId: args.visibilityUserId,
				readLimit: args.readLimit,
			})
		: null;
	if (reader && !reader.active) return Result({ _yay: null });

	const folderPath = server_path_normalize(args.folderPath);
	let root: { parent: files_PendingParent; savedNode: Doc<"files_nodes"> | null; path: string };
	if (folderPath === "/") root = { parent: { kind: "root" }, savedNode: null, path: "/" };
	else if (reader) {
		const entry = (await reader.findPath(folderPath))?.entry;
		if (reader.exhausted) return Result({ _nay: { message: "Listing is too broad. Narrow the folder or filters." } });
		if (entry?.node.kind !== "folder") return Result({ _yay: null });
		root =
			entry.kind === "saved"
				? { parent: { kind: "saved", id: entry.node._id }, savedNode: entry.node, path: entry.path }
				: { parent: { kind: "private", id: entry.node._id }, savedNode: null, path: entry.path };
	} else {
		const node = await files_db_get_visible_node_by_path(ctx, { ...args, path: folderPath });
		if (node?.kind !== "folder") return Result({ _yay: null });
		root = { parent: { kind: "saved", id: node._id }, savedNode: node, path: node.path };
	}
	// A folder the subject cannot open is locked, not empty, so the caller can say "Permission denied".
	if (root.savedNode && !(await db_stream_saved_access(ctx, args, reader, [root.savedNode])(root.savedNode)))
		return Result({ _nay: { name: "permission_denied", message: "Permission denied" } });

	return Result({
		_yay: { reader, tenant, root, saved, treePath: files_derive_tree_path_for_file_node(root.path, "folder") },
	});
}

const move_view_validator = v.object({
	cohortId: v.union(v.id("files_move_cohorts"), v.null()),
	view: v.union(v.literal("before"), v.literal("after"), v.null()),
	generation: v.union(v.string(), v.literal(0)),
	searchGeneration: v.number(),
	migrationDirection: v.union(v.literal("to_cohort"), v.literal("to_normal"), v.null()),
});

export const internal_get_move_view = internalQuery({
	args: stream_args.omit("numItems", "position", "savedStream").fields,
	returns: v.union(move_view_validator, v.null()),
	handler: async (ctx, args) => {
		const authorized = await files_db_authorize_file_read(ctx, { ...args, userId: args.visibilityUserId });
		if (authorized._nay) return null;
		return {
			...(await files_saved_placement_db_get_view(ctx.db, args)),
			searchGeneration: await files_saved_placement_db_get_search_generation(ctx.db, args),
		};
	},
});

export const internal_get_index_view = internalQuery({
	args: stream_args.omit("numItems", "position", "savedStream").fields,
	returns: v.union(
		v.object({
			...move_view_validator.omit("searchGeneration").fields,
			cohortId: v.union(files_index_view_tag_validator.fields.cohortId, v.null()),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const authorized = await files_db_authorize_file_read(ctx, { ...args, userId: args.visibilityUserId });
		if (authorized._nay) return null;
		return await files_saved_index_db_get_view(ctx.db, args);
	},
});

/**
 * The index view of one folder's field range, for the public folder query. A save or a Move in
 * another folder, field or kind leaves it idle. See `files_saved_index_db_get_range_view`.
 */
export const internal_get_range_index_view = internalQuery({
	args: {
		...stream_args.omit("numItems", "position", "savedStream", "folderPath").fields,
		/**
		 * The folder to read. Null is the workspace root.
		 */
		folderId: v.union(v.id("files_nodes"), v.null()),
		field: v.string(),
	},
	returns: v.union(
		v.object({
			...move_view_validator.omit("searchGeneration").fields,
			cohortId: v.union(files_index_view_tag_validator.fields.cohortId, v.null()),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const authorized = await files_db_authorize_file_read(ctx, { ...args, userId: args.visibilityUserId });
		if (authorized._nay) return null;
		return await files_saved_index_db_get_range_view(ctx, {
			tenant: args,
			checker: access_control_create_file_checker(ctx, args),
			field: args.field,
			parentId: args.folderId ?? files_ROOT_ID,
		});
	},
});

export type files_visible_internal_get_range_index_view_Result =
	typeof internal_get_range_index_view extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

export const internal_get_list_parent_aliases = internalQuery({
	args: stream_args.omit("numItems", "position").fields,
	returns: v.array(files_pending_parent_validator),
	handler: async (ctx, args) => {
		const opened = await db_stream_open(ctx, args);
		if (!opened._yay) return [];
		return opened._yay.reader
			? await opened._yay.reader.parentAliases(opened._yay.root.parent)
			: [opened._yay.root.parent];
	},
});

function stream_page_size(numItems: number) {
	return Math.max(1, Math.min(files_pending_overlay_LIST_STREAM_MAX_PAGE, Math.floor(numItems)));
}

/**
 * One native phase after the shared normal/selected frontier. No docs are read here.
 */
function stream_range(args: {
	fields: string[];
	order: "asc" | "desc";
	position: StreamPosition;
	numItems: number;
	seek?: Infer<typeof stream_args>["seek"];
	lower?: { key: Value[]; inclusive: boolean };
	upper?: { key: Value[]; inclusive: boolean };
}) {
	let lower = args.lower;
	let upper = args.upper;
	const compare_bound = (
		a: { key: Value[]; inclusive: boolean },
		b: { key: Value[]; inclusive: boolean },
		side: "lower" | "upper",
	) => {
		const length = Math.min(a.key.length, b.key.length);
		const compared = compareValues(a.key.slice(0, length), b.key.slice(0, length));
		if (compared !== 0) return compared;
		if (a.key.length === b.key.length)
			return side === "lower" ? Number(b.inclusive) - Number(a.inclusive) : Number(a.inclusive) - Number(b.inclusive);
		if (a.key.length > b.key.length) return (side === "lower" ? b.inclusive : !b.inclusive) ? 1 : -1;
		return (side === "lower" ? a.inclusive : !a.inclusive) ? -1 : 1;
	};
	if (args.seek?.key.length) {
		if (args.order === "asc" && (!lower || compare_bound(args.seek, lower, "lower") > 0)) lower = args.seek;
		if (args.order === "desc" && (!upper || compare_bound(args.seek, upper, "upper") < 0)) upper = args.seek;
	}
	if (lower && upper) {
		const length = Math.min(lower.key.length, upper.key.length);
		const compared = compareValues(lower.key.slice(0, length), upper.key.slice(0, length));
		if (
			compared > 0 ||
			(compared === 0 &&
				((lower.key.length <= upper.key.length && !lower.inclusive) ||
					(upper.key.length <= lower.key.length && !upper.inclusive)))
		)
			return null;
	}
	const phases = files_index_range_phases({
		fields: args.fields,
		order: args.order,
		start: lower?.key ?? [],
		startInclusive: lower?.inclusive ?? true,
		end: upper?.key ?? [],
		endInclusive: upper?.inclusive ?? true,
	});
	const position =
		args.position.cursor === null
			? { phase: 0, cursor: null }
			: z
					.object({ phase: z.number().int().nonnegative(), cursor: z.string().nullable() })
					.parse(JSON.parse(args.position.cursor));
	const bounds = phases[position.phase];
	if (!bounds) return null;
	return {
		bounds,
		pagination: { cursor: position.cursor, numItems: stream_page_size(args.numItems) },
		finish: <T extends PaginationResult<unknown>>(page: T) => ({
			...page,
			isDone: page.isDone && position.phase === phases.length - 1,
			continueCursor: JSON.stringify(
				page.isDone
					? { phase: position.phase + 1, cursor: null }
					: { phase: position.phase, cursor: page.continueCursor },
			),
		}),
	};
}

/**
 * The page rows after `lastKey`: the call reads its page again and skips rows it already decided.
 * `key` is every index field after the equal ones, then `_creationTime` and `_id`.
 */
function stream_rows_after<T>(args: {
	page: T[];
	lastKey: Value[] | null;
	order: "asc" | "desc";
	indexKey: (row: T) => Value[];
}) {
	const { lastKey } = args;
	if (lastKey === null) return args.page;
	return args.page.filter((row) => compareValues(args.indexKey(row), lastKey) * (args.order === "asc" ? 1 : -1) > 0);
}

/**
 * Decide stream rows one by one under the listing read budget, and say where the stream goes on.
 * Always decides at least one row, so every call makes progress.
 *
 * `decide` returns the row to show, null to drop it, "denied" when access drops it (recursive, recent
 * and search streams; the saved children stream marks the row locked instead), "denied_destination"
 * when a draft moves the row into a folder the user can no longer read, or "stop" when the reader ran
 * out before this row.
 */
async function db_stream_decide<T>(
	ctx: QueryCtx,
	args: {
		root: files_PendingParent;
		requireComplete: boolean | undefined;
		order: "asc" | "desc";
		position: StreamPosition;
		page: PaginationResult<T>;
		/**
		 * The page rows after `lastKey`, maybe cut short of the page end.
		 */
		rows: T[];
		cut: boolean;
		indexKey: (row: T) => Value[];
		mergeKey: (row: T) => Value[];
		/**
		 * The key of `frontier`, `mergeKey` by default. A walk frame merges by the saved index key.
		 */
		frontierKey?: (row: T) => Value[];
		phaseCount?: number;
		decide: (row: T) => Promise<StreamDecision | null | "denied" | "denied_destination" | "stop">;
		/**
		 * Subtree streams: where a new range starts after a row under a hidden folder.
		 */
		restartAfter?: (row: T) => string | null;
	},
) {
	const rows: Infer<typeof stream_row_validator>[] = [];
	let last: T | null = null;
	let decided = 0;
	let restart: string | null = null;
	let overBudget = false;

	for (const row of args.rows) {
		if (decided > 0 && files_pending_overlay_list_over_budget(await ctx.meta.getTransactionMetrics())) {
			overBudget = true;
			break;
		}
		const decision = await args.decide(row);
		if (decision === "stop") {
			if (decided === 0) return Result({ _nay: { message: "Listing is too broad. Narrow the folder or filters." } });
			overBudget = true;
			break;
		}
		if (decision === "denied" && args.requireComplete) return Result({ _nay: { message: "Permission denied" } });
		// The message names no folder: the user cannot read the destination.
		if (decision === "denied_destination" && args.requireComplete)
			return Result({
				_nay: {
					message:
						"A draft move here, or of a folder above it, goes into a folder you can no longer open. Discard that move and try again.",
				},
			});
		decided++;
		last = row;
		if (decision === null || typeof decision === "string") restart = args.restartAfter?.(row) ?? null;
		else {
			restart = null;
			rows.push({
				key: args.mergeKey(row),
				...decision,
				position: { ...args.position, lastKey: args.indexKey(row) },
			});
		}
	}

	const complete = decided === args.rows.length && !args.cut;
	const done = complete && args.page.isDone;
	const position: StreamPosition =
		!done && restart !== null
			? { rangeStart: restart, cursor: null, lastKey: null }
			: complete
				? {
						rangeStart: args.position.rangeStart,
						cursor: args.page.continueCursor,
						// Rows added before `lastKey`, or a smaller page, can end the page before `lastKey`.
						// Keep it, so the next page still skips the rows already shown.
						lastKey: args.rows.length === 0 ? args.position.lastKey : null,
					}
				: { ...args.position, lastKey: args.indexKey(last!) };
	const frontierRow = last ?? args.page.page.at(-1) ?? null;

	return Result({
		_yay: {
			root: args.root,
			rows,
			// A walk frame skips the rest of a hidden folder too: its frontier is the folder's end, as a
			// key of only a path (`server/files-tree-walk.ts`).
			frontier:
				frontierRow === null
					? null
					: args.frontierKey && !done && restart !== null
						? [restart]
						: (args.frontierKey ?? args.mergeKey)(frontierRow),
			position,
			done,
			decided,
			overBudget,
			...(args.phaseCount === undefined ? {} : { phaseCount: args.phaseCount }),
		},
	});
}

/**
 * Whether the user has a hide of one saved node, in the normal view or the page's Move view.
 */
async function db_stream_is_hidden(
	ctx: QueryCtx,
	args: {
		savedNodeId: Id<"files_nodes">;
		userId: Id<"users">;
		view: Awaited<ReturnType<typeof files_saved_placement_db_get_view>>;
	},
) {
	const tags = [undefined, ...(args.view.cohortId ? [{ cohortId: args.view.cohortId, view: args.view.view! }] : [])];
	for (const tag of tags) {
		const hide = await ctx.db
			.query("files_pending_hides")
			.withIndex("by_savedNode_user", (q) =>
				q
					.eq("savedNodeId", args.savedNodeId)
					.eq("userId", args.userId)
					.eq("moveView.cohortId", tag?.cohortId)
					.eq("moveView.view", tag?.view),
			)
			.unique();
		if (hide) return true;
	}
	return false;
}

/**
 * Whether the user's hides remove a saved row of the page, from one window of hides with keys from
 * `first` to `last` on `index`. The window holds one hide per hidden row of the page, plus hides of
 * rows the stream skips: the user's own drafts, and rows a kind or extension filter skips when the
 * index has no such field.
 *
 * The window reads at most `limit` hides. Past it, each row reads its own hide when it is decided, so
 * a filter that skips many hidden rows cannot make this read unbounded.
 */
async function db_stream_hide_window(
	ctx: QueryCtx,
	args: {
		index:
			| "by_org_ws_user_parent_name"
			| "by_org_ws_user_treePath"
			| "by_org_ws_user_kind_treePath"
			| "by_org_ws_user_kind_ext_treePath";
		eq: Array<[field: string, value: Value]>;
		fields: string[];
		first: Value[];
		last: Value[];
		order: "asc" | "desc";
		userId: Id<"users">;
		limit: number;
		view: Awaited<ReturnType<typeof files_saved_placement_db_get_view>>;
	},
) {
	const hidden = new Set<Id<"files_nodes">>();
	const tags = [undefined, ...(args.view.cohortId ? [{ cohortId: args.view.cohortId, view: args.view.view! }] : [])];
	for (const tag of tags)
		for (const range of files_pending_overlay_window_ranges(args)) {
			const hides = await ctx.db
				.query("files_pending_hides")
				.withIndex(args.index, (q) => {
					// The window helper names the fields, so the typed range builder cannot check them.
					let builder: any = q;
					for (const [field, value] of [
						...args.eq.slice(0, 3),
						["moveView.cohortId", tag?.cohortId],
						["moveView.view", tag?.view],
						...args.eq.slice(3),
						...range.eq,
					])
						builder = builder.eq(field, value);
					if (range.lower)
						builder = range.lower.inclusive
							? builder.gte(range.lower.field, range.lower.value)
							: builder.gt(range.lower.field, range.lower.value);
					if (range.upper)
						builder = range.upper.inclusive
							? builder.lte(range.upper.field, range.upper.value)
							: builder.lt(range.upper.field, range.upper.value);
					return builder;
				})
				.take(args.limit + 1 - hidden.size);
			if (hidden.size + hides.length > args.limit)
				return async (savedNodeId: Id<"files_nodes">) => await db_stream_is_hidden(ctx, { ...args, savedNodeId });
			for (const hide of hides) hidden.add(hide.savedNodeId);
		}
	return async (savedNodeId: Id<"files_nodes">) => hidden.has(savedNodeId);
}

/**
 * Access for saved stream rows: the owner's reader per row, or outside the overlay the read filter
 * on chunks of rows.
 */
function db_stream_saved_access(
	ctx: QueryCtx,
	args: StreamOpenArgs,
	reader: Awaited<ReturnType<typeof files_visible_db_create_reader>> | null,
	rows: Doc<"files_nodes">[],
) {
	if (reader) return (node: Doc<"files_nodes">) => reader.canRead(node);
	const readable = new Map<Id<"files_nodes">, boolean>();
	return async (node: Doc<"files_nodes">) => {
		if (!readable.has(node._id)) {
			const start = rows.indexOf(node);
			const chunk = rows.slice(start, start + STREAM_ACCESS_CHUNK);
			const kept = await access_control_db_filter_readable_file_nodes(ctx, {
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				subject: args.subject,
				nodes: chunk,
			});
			for (const chunkNode of chunk) readable.set(chunkNode._id, kept.includes(chunkNode));
		}
		return readable.get(node._id)!;
	};
}

/**
 * Whether a walk frame lists the items the subject cannot open, as locked. Locked items show only when
 * the folder that holds them is readable. Every frame root is readable except maybe the root:
 * `internal_get_walk_start` refuses a walk of a workspace root the caller cannot open, and this check
 * covers the root of any other walk.
 */
async function db_stream_frame_lists_locked(
	ctx: QueryCtx,
	args: StreamOpenArgs,
	reader: Awaited<ReturnType<typeof files_visible_db_create_reader>> | null,
	frame: { treePath: string },
) {
	if (frame.treePath !== "/") return true;
	return reader
		? await reader.canRead(null)
		: await access_control_db_can_act_on_file_node(ctx, { ...args, fileNode: null, permission: "content.read" });
}

/**
 * Whether the opened folder is a workspace root the caller cannot open (a guest, or a plugin whose
 * account has only folder grants). A walk or a name search of it is "Permission denied", like the
 * folder list of the root.
 */
async function db_stream_root_locked(
	ctx: QueryCtx,
	args: StreamOpenArgs,
	opened: {
		reader: Awaited<ReturnType<typeof files_visible_db_create_reader>> | null;
		root: { parent: files_PendingParent };
	},
) {
	return (
		opened.root.parent.kind === "root" &&
		files_db_resolve_scope(ctx, args.workspaceId).kind === "workspace" &&
		!organizations_is_global_organization_id(args.organizationId) &&
		!(await db_stream_frame_lists_locked(ctx, args, opened.reader, { treePath: "/" }))
	);
}

/**
 * A saved row as an entry. Under the overlay a pending replacement gives the content type, as in
 * `to_item` (one point read per row).
 */
async function db_stream_saved_item(
	ctx: QueryCtx,
	args: { node: Doc<"files_nodes">; path: string; overlayUserId: Id<"users"> | null; locked?: boolean },
): Promise<StreamDecision> {
	const { node, path, overlayUserId, locked = false } = args;
	// A locked row shows the saved fields only: no author, and no draft read for it.
	const sourceProposal =
		overlayUserId && !locked
			? await ctx.db
					.query("files_pending_updates")
					.withIndex("by_user_target", (q) =>
						q.eq("userId", overlayUserId).eq("target.kind", "saved").eq("target.id", node._id),
					)
					.unique()
			: null;
	const proposal = sourceProposal ? await files_saved_placement_db_get_proposal(ctx.db, sourceProposal._id) : null;
	return {
		item: {
			target: { kind: "saved", id: node._id },
			path,
			name: path_name_of(path),
			kind: node.kind,
			updatedAt: node.updatedAt,
			...(locked ? {} : { updatedBy: node.updatedBy }),
			contentType: proposal?.pendingReplacement?.contentType ?? node.contentType,
			size: node.kind === "folder" ? null : (files_pending_update_content_size(proposal) ?? node.contentByteSize),
			preparing: false,
			locked,
		},
	};
}

/**
 * Whether the user may still read every move destination a place's path goes through. The place
 * stores them, but access can change after it was written. If the user cannot read one, listings
 * leave the place out, so its path never names that folder.
 *
 * Null when a destination is gone or archived: the overlay jobs that fix the place can lag.
 */
async function db_place_destinations_readable(
	ctx: QueryCtx,
	reader: Awaited<ReturnType<typeof files_visible_db_create_reader>>,
	place: Doc<"files_pending_places">,
) {
	for (const nodeId of place.destinationAccessNodeIds) {
		const node = nodeId && (await files_saved_placement_db_get_node(ctx.db, nodeId, reader.fixedView));
		if (nodeId && (!node || node.archiveOperationId !== null)) return null;
		if (!(await reader.canRead(node))) return false;
	}
	return true;
}

async function db_stream_saved_place(
	ctx: QueryCtx,
	reader: Awaited<ReturnType<typeof files_visible_db_create_reader>>,
	args: { nodeId: Id<"files_nodes">; userId: Id<"users"> },
) {
	const selected =
		reader.fixedView ??
		(reader.view.cohortId ? { cohortId: reader.view.cohortId, view: reader.view.view! } : undefined);
	// A place can move between the selected and normal ranges during repair.
	for (const tag of selected ? [selected, undefined] : [undefined]) {
		const place = await ctx.db
			.query("files_pending_places")
			.withIndex("by_target_user", (q) =>
				q
					.eq("target.kind", "saved")
					.eq("target.id", args.nodeId)
					.eq("userId", args.userId)
					.eq("moveView.cohortId", tag?.cohortId)
					.eq("moveView.view", tag?.view),
			)
			.unique();
		if (place) return place;
	}
	return null;
}

/**
 * A place row as an entry. Every place checks access on its `accessNodeId`, like
 * `list_private_folder_children`, and on its destinations, since the row shows its path; the
 * proposal gives the content type and `preparing`.
 */
async function db_stream_place_item(
	ctx: QueryCtx,
	reader: Awaited<ReturnType<typeof files_visible_db_create_reader>>,
	place: Doc<"files_pending_places">,
): Promise<StreamDecision | null | "denied" | "denied_destination"> {
	// A null `accessNodeId` is a private node at the root. An archived access node hides the row:
	// the overlay jobs that fix the place can lag after an archive.
	const accessNode = place.accessNodeId
		? await files_saved_placement_db_get_node(ctx.db, place.accessNodeId, reader.fixedView)
		: null;
	if (place.accessNodeId !== null && (!accessNode || accessNode.archiveOperationId !== null)) return null;
	if (!(await reader.canRead(accessNode))) return "denied";
	const destinationsReadable = await db_place_destinations_readable(ctx, reader, place);
	if (destinationsReadable === null) return null;
	if (!destinationsReadable) return "denied_destination";

	const proposal = await files_saved_placement_db_get_proposal(ctx.db, place.pendingUpdateId, reader.fixedView);
	const path = place.kind === "folder" ? place.ownerTreePath.slice(0, -1) : place.ownerTreePath;
	if (place.target.kind === "saved") {
		// For a moved saved node the access node is the node itself.
		if (!accessNode) return null;
		return {
			item: {
				target: place.target,
				path,
				name: place.name,
				kind: place.kind,
				updatedAt: place.updatedAt,
				updatedBy: accessNode.updatedBy,
				contentType: proposal?.pendingReplacement?.contentType ?? accessNode.contentType,
				size:
					place.kind === "folder" ? null : (files_pending_update_content_size(proposal) ?? accessNode.contentByteSize),
				preparing: false,
				locked: false,
			},
			...(place.kind === "folder"
				? { movedIn: { savedNodeId: place.target.id, ownerTreePath: place.ownerTreePath } }
				: {}),
		};
	}
	const intent = proposal?.createIntent;
	return {
		item: {
			target: place.target,
			path,
			name: place.name,
			kind: place.kind,
			updatedAt: place.updatedAt,
			updatedBy: place.userId,
			contentType: intent && intent.kind !== "folder" ? intent.contentType : null,
			size: place.kind === "folder" ? null : (files_pending_update_content_size(proposal) ?? null),
			preparing: files_visible_is_preparing(proposal),
			locked: false,
		},
	};
}

/**
 * The user's visible places under one folder of the user's tree, with the stream filter on the index.
 */
function db_stream_places_under(
	ctx: QueryCtx,
	args: {
		tenant: { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> };
		visibilityUserId: Id<"users">;
		savedStream?: Infer<typeof files_saved_stream_validator>;
		treePath: string;
		kind?: Doc<"files_pending_places">["kind"];
		lowercaseExtension?: string;
		bounds?: ReturnType<typeof files_index_range_phases>[number];
	},
) {
	const upper = path_tree_prefix_upper_bound(args.treePath);
	const places = ctx.db.query("files_pending_places");
	const bounds: ReturnType<typeof files_index_range_phases>[number] = args.bounds ?? [
		["gt", "ownerTreePath", args.treePath],
		["lt", "ownerTreePath", upper],
	];
	return args.lowercaseExtension !== undefined
		? places.withIndex("by_org_ws_user_visible_kind_ext_ownerTreePath", (q) =>
				files_index_range_apply(
					q
						.eq("organizationId", args.tenant.organizationId)
						.eq("workspaceId", args.tenant.workspaceId)
						.eq("userId", args.visibilityUserId)
						.eq("moveView.cohortId", stream_move_view(args)?.cohortId)
						.eq("moveView.view", stream_move_view(args)?.view)
						.eq("isVisible", true)
						.eq("kind", "file")
						.eq("lowercaseExtension", args.lowercaseExtension!),
					bounds,
				),
			)
		: args.kind !== undefined
			? places.withIndex("by_org_ws_user_visible_kind_ownerTreePath", (q) =>
					files_index_range_apply(
						q
							.eq("organizationId", args.tenant.organizationId)
							.eq("workspaceId", args.tenant.workspaceId)
							.eq("userId", args.visibilityUserId)
							.eq("moveView.cohortId", stream_move_view(args)?.cohortId)
							.eq("moveView.view", stream_move_view(args)?.view)
							.eq("isVisible", true)
							.eq("kind", args.kind!),
						bounds,
					),
				)
			: places.withIndex("by_org_ws_user_visible_ownerTreePath", (q) =>
					files_index_range_apply(
						q
							.eq("organizationId", args.tenant.organizationId)
							.eq("workspaceId", args.tenant.workspaceId)
							.eq("userId", args.visibilityUserId)
							.eq("moveView.cohortId", stream_move_view(args)?.cohortId)
							.eq("moveView.view", stream_move_view(args)?.view)
							.eq("isVisible", true),
						bounds,
					),
				);
}

/**
 * Saved children of the listing folder, in name or update order. In name order the user's hides in
 * the page come from one exact window; in update order each row reads its own hide (1 range, 2 in a
 * Move view). Every child is returned; one the caller cannot open is marked `locked`.
 *
 * The read budget check in `db_stream_decide` runs before each row, so a call stops near 3,000
 * ranges. The room left under Convex's 4,096 must hold one more row. Under the owner's overlay the
 * worst row is a restricted child with no cached answer, 9 ranges (measured in the cost test "ls of a
 * folder with many restricted children stays under the Convex limits"), plus its hide read in update
 * order. Outside it, the row that starts a chunk checks all `STREAM_ACCESS_CHUNK` rows with a new
 * checker, so it costs up to 25 such rows, and more when the folder sits deep in an Add-people chain:
 * that checker reads the chain again.
 */
export const internal_list_children_saved = internalQuery({
	args: {
		...stream_args.fields,
		...stream_filter_args,
		orderBy: v.union(v.literal("name"), v.literal("updatedAt")),
		order: v.union(v.literal("asc"), v.literal("desc")),
	},
	returns: stream_result,
	handler: async (ctx, args) => {
		const opened = await db_stream_open(ctx, args);
		if (opened._nay) return opened;
		if (!opened._yay) return stream_done(null);
		const { reader, root, saved } = opened._yay;
		if (root.parent.kind === "private") return stream_done(root.parent);
		// The workspace root has no row, so ask about it here. A caller who cannot open it (a guest with
		// one space) must not see the names of its children.
		if (
			root.parent.kind === "root" &&
			!(reader
				? await reader.canRead(null)
				: await access_control_db_can_act_on_file_node(ctx, { ...args, fileNode: null, permission: "content.read" }))
		)
			return Result({ _nay: { name: "permission_denied", message: "Permission denied" } });

		const parentId = root.parent.kind === "saved" ? root.parent.id : "root";
		const byTime = args.orderBy === "updatedAt";
		const tag = stream_move_view(args);
		const range = args.seek
			? stream_range({
					...args,
					fields: [byTime ? "updatedAt" : "name", ...(tag ? ["nodeCreationTime", "nodeId"] : ["_creationTime", "_id"])],
				})
			: null;
		if (args.seek && !range) return stream_done(root.parent);
		const query = range
			? tag
				? ctx.db
						.query("files_saved_places")
						.withIndex(
							byTime
								? "by_view_parent_archive_updated"
								: args.lowercaseExtension !== undefined
									? "by_view_parent_archive_kind_ext_name"
									: args.kind !== undefined
										? "by_view_parent_archive_kind_name"
										: "by_view_parent_archive_name",
							(q) =>
								files_index_range_apply(q, [
									["eq", "cohortId", tag.cohortId],
									["eq", "view", tag.view],
									["eq", "parentId", parentId],
									["eq", "archiveOperationId", null],
									...(!byTime && args.lowercaseExtension !== undefined
										? ([
												["eq", "kind", "file"],
												["eq", "lowercaseExtension", args.lowercaseExtension],
											] as ReturnType<typeof files_index_range_phases>[number])
										: !byTime && args.kind !== undefined
											? ([["eq", "kind", args.kind]] as ReturnType<typeof files_index_range_phases>[number])
											: []),
									...range.bounds,
								]),
						)
				: ctx.db
						.query("files_nodes")
						.withIndex(
							byTime
								? "by_organization_workspace_parent_archiveOperation_updatedAt"
								: args.lowercaseExtension !== undefined
									? "by_org_ws_parent_archive_kind_ext_name"
									: args.kind !== undefined
										? "by_organization_workspace_parent_archiveOperation_kind_name"
										: "by_organization_workspace_parent_archiveOperation_name",
							(q) =>
								files_index_range_apply(q, [
									["eq", "organizationId", args.organizationId],
									["eq", "workspaceId", args.workspaceId],
									["eq", "moveCohortId", undefined],
									["eq", "parentId", parentId],
									["eq", "archiveOperationId", null],
									...(!byTime && args.lowercaseExtension !== undefined
										? ([
												["eq", "kind", "file"],
												["eq", "lowercaseExtension", args.lowercaseExtension],
											] as ReturnType<typeof files_index_range_phases>[number])
										: !byTime && args.kind !== undefined
											? ([["eq", "kind", args.kind]] as ReturnType<typeof files_index_range_phases>[number])
											: []),
									...range.bounds,
								]),
						)
			: byTime
				? saved.queries.by_parent_archive_updated((q) => q.eq("parentId", parentId).eq("archiveOperationId", null))
				: args.lowercaseExtension !== undefined
					? saved.queries.by_parent_archive_kind_ext_name((q) =>
							q
								.eq("parentId", parentId)
								.eq("archiveOperationId", null)
								.eq("kind", "file")
								.eq("lowercaseExtension", args.lowercaseExtension!),
						)
					: args.kind !== undefined
						? saved.queries.by_parent_archive_kind_name((q) =>
								q.eq("parentId", parentId).eq("archiveOperationId", null).eq("kind", args.kind!),
							)
						: saved.queries.by_parent_archive_name((q) => q.eq("parentId", parentId).eq("archiveOperationId", null));
		const nativePage = await query
			.order(args.order)
			.paginate(range?.pagination ?? { cursor: args.position.cursor, numItems: stream_page_size(args.numItems) });
		const rawPage = range ? range.finish(nativePage) : nativePage;
		const page = { ...rawPage, page: await saved.read_nodes(rawPage.page) };

		const indexKey = (node: Doc<"files_nodes">) =>
			byTime ? [node.updatedAt, node._creationTime, node._id] : [node.name, node._creationTime, node._id];
		const rows = stream_rows_after({ page: page.page, lastKey: args.position.lastKey, order: args.order, indexKey });
		// Hides do not copy `updatedAt`, so update order checks each saved node's own hide.
		const is_hidden =
			!reader || rows.length === 0
				? null
				: byTime
					? async (savedNodeId: Id<"files_nodes">) =>
							await db_stream_is_hidden(ctx, {
								savedNodeId,
								userId: args.visibilityUserId,
								view: opened._yay.saved.view,
							})
					: await db_stream_hide_window(ctx, {
							index: "by_org_ws_user_parent_name",
							eq: [
								["organizationId", args.organizationId],
								["workspaceId", args.workspaceId],
								["userId", args.visibilityUserId],
								["parentId", parentId],
							],
							fields: ["name"],
							first: [rows[0]!.name],
							last: [rows.at(-1)!.name],
							order: args.order,
							userId: args.visibilityUserId,
							limit: rows.length,
							view: opened._yay.saved.view,
						});
		const can_read = db_stream_saved_access(ctx, args, reader, rows);
		const parentPath = root.path === "/" ? "" : root.path;

		return await db_stream_decide(ctx, {
			root: root.parent,
			requireComplete: args.requireComplete,
			order: args.order,
			position: args.position,
			page,
			rows,
			cut: false,
			indexKey,
			mergeKey: indexKey,
			decide: async (node) => {
				// A saved child the user's own drafts hide is read, then dropped. This is a known limit to review:
				// "Known limit: hidden rows in children listings" in the files-agent-pending-updates skill.
				if (is_hidden && (await is_hidden(node._id))) {
					if (!args.requireComplete || !reader) return null;
					// A draft move into a folder the user can no longer read drops the place too, so a full
					// listing would miss the node. Refuse instead.
					const place = await db_stream_saved_place(ctx, reader, {
						nodeId: node._id,
						userId: args.visibilityUserId,
					});
					return place && (await db_place_destinations_readable(ctx, reader, place)) === false
						? "denied_destination"
						: null;
				}
				// No child is dropped: one the caller cannot open comes back locked. The access answer is
				// cached per scope pair, so rows of the folder's own area cost no read after the first.
				return await db_stream_saved_item(ctx, {
					node,
					path: `${parentPath}/${node.name}`,
					overlayUserId: reader ? args.visibilityUserId : null,
					locked: !(await can_read(node)),
				});
			},
		});
	},
});

export type files_visible_stream_Result =
	typeof internal_list_children_saved extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * The user's places in the listing folder, in name or update order. In name order, kind and file
 * extension are index bounds. The update-time index has neither field and filters after the read.
 */
export const internal_list_children_places = internalQuery({
	args: {
		...stream_args.fields,
		...stream_filter_args,
		parentAlias: v.optional(files_pending_parent_validator),
		orderBy: v.union(v.literal("name"), v.literal("updatedAt")),
		order: v.union(v.literal("asc"), v.literal("desc")),
	},
	returns: stream_result,
	handler: async (ctx, args) => {
		const opened = await db_stream_open(ctx, args);
		if (opened._nay) return opened;
		if (!opened._yay) return stream_done(null);
		const { reader, tenant, root } = opened._yay;
		if (!reader || !tenant) return stream_done(root.parent);

		const aliases = args.parentAlias ? await reader.parentAliases(root.parent) : [root.parent];
		if (
			args.parentAlias &&
			!aliases.some(
				(parent) =>
					parent.kind === args.parentAlias!.kind &&
					(parent.kind === "root" || (args.parentAlias!.kind !== "root" && parent.id === args.parentAlias!.id)),
			)
		)
			return stream_done(root.parent);
		const parent = args.parentAlias ?? root.parent;
		const byTime = args.orderBy === "updatedAt";
		const range = args.seek
			? stream_range({ ...args, fields: [byTime ? "updatedAt" : "name", "_creationTime", "_id"] })
			: null;
		if (args.seek && !range) return stream_done(root.parent);
		const byExtension = !byTime && args.lowercaseExtension !== undefined;
		const byKind = !byTime && args.kind !== undefined;
		const nativePage = await ctx.db
			.query("files_pending_places")
			.withIndex(
				byTime
					? "by_org_ws_user_visible_parent_updatedAt"
					: byExtension
						? "by_org_ws_user_visible_parent_kind_ext_name"
						: byKind
							? "by_org_ws_user_visible_parent_kind_name"
							: "by_org_ws_user_visible_parent_name",
				(q) =>
					files_index_range_apply(q, [
						["eq", "organizationId", tenant.organizationId],
						["eq", "workspaceId", tenant.workspaceId],
						["eq", "userId", args.visibilityUserId],
						["eq", "moveView.cohortId", stream_move_view(args)?.cohortId],
						["eq", "moveView.view", stream_move_view(args)?.view],
						["eq", "isVisible", true],
						["eq", "parent.kind", parent.kind],
						["eq", "parent.id", parent.kind === "root" ? undefined : parent.id],
						...(byExtension
							? ([
									["eq", "kind", "file"],
									["eq", "lowercaseExtension", args.lowercaseExtension],
								] as ReturnType<typeof files_index_range_phases>[number])
							: byKind
								? ([["eq", "kind", args.kind]] as ReturnType<typeof files_index_range_phases>[number])
								: []),
						...(range?.bounds ?? []),
					]),
			)
			.order(args.order)
			.paginate(range?.pagination ?? { cursor: args.position.cursor, numItems: stream_page_size(args.numItems) });
		const page = range ? range.finish(nativePage) : nativePage;

		const indexKey = (place: Doc<"files_pending_places">) =>
			byTime ? [place.updatedAt, place._creationTime, place._id] : [place.name, place._creationTime, place._id];
		return await db_stream_decide(ctx, {
			root: root.parent,
			requireComplete: args.requireComplete,
			order: args.order,
			position: args.position,
			page,
			rows: stream_rows_after({ page: page.page, lastKey: args.position.lastKey, order: args.order, indexKey }),
			cut: false,
			indexKey,
			mergeKey: indexKey,
			decide: async (place) => {
				if (
					(args.kind !== undefined && place.kind !== args.kind) ||
					(args.lowercaseExtension !== undefined &&
						(place.kind !== "file" || place.lowercaseExtension !== args.lowercaseExtension))
				)
					return null;
				const decision = await db_stream_place_item(ctx, reader, place);
				// The user drafted a Move of this item into the folder, then lost access to the item. Copy skips
				// it and copies the rest. The name and place come from the draft itself. Do not give the type or size.
				if (decision === "denied" && args.requireComplete) {
					return {
						item: {
							target: place.target,
							path: place.kind === "folder" ? place.ownerTreePath.slice(0, -1) : place.ownerTreePath,
							name: place.name,
							kind: place.kind,
							updatedAt: place.updatedAt,
							contentType: null,
							size: null,
							preparing: false,
							locked: true,
						},
					};
				}
				// A children listing does not walk into moved-in folders.
				return decision && typeof decision === "object" ? { item: decision.item } : decision;
			},
		});
	},
});

/**
 * The saved range a subtree stream reads (`savedTreePath`) and the same folder in the user's paths
 * (`ownerTreePath`): the listing folder, or with `movedIn` one saved folder the user moved under the
 * listing folder (the moved-in folder). `node` is that saved folder, null for the workspace root.
 * Null when the stream has nothing to read.
 */
async function db_stream_subtree_range(
	ctx: QueryCtx,
	args: StreamOpenArgs & { movedIn?: Infer<typeof moved_in_validator> },
	opened: NonNullable<Awaited<ReturnType<typeof db_stream_open>>["_yay"]>,
) {
	const { reader, root } = opened;
	if (!args.movedIn) {
		if (root.parent.kind === "private") return null;
		return { node: root.savedNode, savedTreePath: root.savedNode?.treePath ?? "/", ownerTreePath: opened.treePath };
	}
	if (!reader) return null;
	const movedIn = args.movedIn;
	// Check the moved-in folder's place every call: another chat of the user can change it between
	// calls.
	const place = await db_stream_saved_place(ctx, reader, {
		nodeId: movedIn.savedNodeId,
		userId: args.visibilityUserId,
	});
	const node = await files_saved_placement_db_get_node(ctx.db, movedIn.savedNodeId);
	if (
		!place?.isVisible ||
		place.organizationId !== args.organizationId ||
		place.workspaceId !== args.workspaceId ||
		place.ownerTreePath !== movedIn.ownerTreePath ||
		!place.ownerTreePath.startsWith(opened.treePath) ||
		node?.kind !== "folder" ||
		node.archiveOperationId !== null ||
		!(await reader.canRead(node)) ||
		// The rows below are checked on their own, but their paths would name the destination.
		(await db_place_destinations_readable(ctx, reader, place)) !== true
	)
		return null;
	return { node, savedTreePath: node.treePath, ownerTreePath: place.ownerTreePath };
}

/**
 * The folders the user's drafts hide among saved rows from `first` to `last` (saved tree paths)
 * below `savedTreePath`: hidden folders inside that range, at most 1,000, and the hidden folders
 * above `first`. When the range read is full, rows after `end` are not decided.
 */
async function db_stream_hidden_folders(
	ctx: QueryCtx,
	args: {
		tenant: { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> };
		userId: Id<"users">;
		view: Awaited<ReturnType<typeof files_saved_placement_db_get_view>>;
		savedTreePath: string;
		first: string;
		last: string;
	},
) {
	const { tenant, first } = args;
	const hiddenFolders = new Set<string>();
	let end: string | null = null;
	const tags = [undefined, ...(args.view.cohortId ? [{ cohortId: args.view.cohortId, view: args.view.view! }] : [])];
	for (const tag of tags) {
		const folders = await ctx.db
			.query("files_pending_hides")
			.withIndex("by_org_ws_user_kind_treePath", (q) =>
				q
					.eq("organizationId", tenant.organizationId)
					.eq("workspaceId", tenant.workspaceId)
					.eq("userId", args.userId)
					.eq("moveView.cohortId", tag?.cohortId)
					.eq("moveView.view", tag?.view)
					.eq("kind", "folder")
					.gte("treePath", first)
					.lte("treePath", args.last),
			)
			.take(STREAM_HIDDEN_FOLDERS_MAX);
		for (const folder of folders) hiddenFolders.add(folder.treePath);
		if (folders.length === STREAM_HIDDEN_FOLDERS_MAX) {
			const folderEnd = folders.at(-1)!.treePath;
			if (end === null || compareValues(folderEnd, end) < 0) end = folderEnd;
		}
	}

	// A hidden folder that starts before the page and holds a page row also holds the first row,
	// so check only the first row's ancestors inside the range. The moved-in folder itself and the
	// folders above the listing folder are outside it, so a moved-in root never hides its own rows.
	for (
		let index = first.indexOf("/", args.savedTreePath.length);
		index !== -1 && index < first.length - 1;
		index = first.indexOf("/", index + 1)
	) {
		const ancestor = first.slice(0, index + 1);
		for (const tag of tags) {
			const hide = await ctx.db
				.query("files_pending_hides")
				.withIndex("by_org_ws_user_kind_treePath", (q) =>
					q
						.eq("organizationId", tenant.organizationId)
						.eq("workspaceId", tenant.workspaceId)
						.eq("userId", args.userId)
						.eq("moveView.cohortId", tag?.cohortId)
						.eq("moveView.view", tag?.view)
						.eq("kind", "folder")
						.eq("treePath", ancestor),
				)
				.first();
			if (hide) hiddenFolders.add(ancestor);
		}
	}
	return { hiddenFolders, end };
}

/**
 * The outermost folder of `hiddenFolders` that holds this saved row, if any.
 */
function stream_hidden_folder_of(hiddenFolders: Set<string>, savedTreePath: string, treePath: string) {
	for (
		let index = treePath.indexOf("/", savedTreePath.length);
		index !== -1 && index < treePath.length - 1;
		index = treePath.indexOf("/", index + 1)
	) {
		if (hiddenFolders.has(treePath.slice(0, index + 1))) return treePath.slice(0, index + 1);
	}
	return null;
}

/**
 * Saved rows under the listing folder in tree path order, or with `movedIn` under one saved folder
 * the user moved under the listing folder (the moved-in folder), with its saved path rewritten to the
 * user's path. Asc only with the overlay; desc is for saved-only listings (no hides).
 *
 * With `frame` it is the rows stream of one walk frame (`server/files-tree-walk.ts`): one area in the
 * frame's range, keyed by the saved index key. Without it, it reads the open area only: only a
 * saved-only reverse listing of a volume or the codebase reads that way, and they have no other area.
 */
export const internal_list_subtree_saved = internalQuery({
	args: {
		...stream_args.fields,
		...stream_filter_args,
		order: v.union(v.literal("asc"), v.literal("desc")),
		movedIn: v.optional(moved_in_validator),
		frame: v.optional(files_tree_walk_frame_validator),
		/**
		 * `find -mmin +N` / `-mtime +N`: rows outside the window are read and dropped.
		 */
		updated: v.optional(updated_window_validator),
	},
	returns: stream_result,
	handler: async (ctx, args) => {
		const opened = await db_stream_open(ctx, args);
		if (opened._nay) return opened;
		if (!opened._yay) return stream_done(null);
		const { reader, tenant, root, saved } = opened._yay;
		if (reader && args.order === "desc") {
			const message = "Subtree streams with drafts read in path order only";
			const data = { folderPath: args.folderPath };
			console.error(message, data);
			throw should_never_happen(message, data);
		}

		// `savedTreePath` is the range in saved space, `ownerTreePath` the same folder in the user's paths.
		const subtree = await db_stream_subtree_range(ctx, args, opened._yay);
		if (!subtree) {
			if (args.frame) throw convex_invalid_cursor_error("The listed folder changed.");
			return stream_done(root.parent);
		}
		const { savedTreePath, ownerTreePath } = subtree;

		if (args.frame) {
			const checker = access_control_create_file_checker(ctx, args);
			await files_tree_walk_check_frame(
				{
					get_node: (id) => files_saved_placement_db_get_node(ctx.db, id),
					can: reader ? reader.canRead : (node) => checker.can(node, "content.read"),
					start: { treePath: savedTreePath, scopeNodeId: subtree.node?.restrictedScopeNodeId ?? null },
				},
				args.frame,
			);
		}
		// Clamp the start into the saved folder. The last key only skips rows inside that range.
		const upper = path_tree_prefix_upper_bound(savedTreePath);
		const rangeStart = args.position.rangeStart;
		if (rangeStart !== null && compareValues(rangeStart, upper) >= 0) return stream_done(root.parent);
		const start = rangeStart !== null && compareValues(rangeStart, savedTreePath) > 0 ? rangeStart : null;
		const tag = stream_move_view(args);
		let seek = args.seek;
		if (seek?.key.length && typeof seek.key[0] === "string") {
			const key = seek.key[0];
			if (
				args.order === "asc"
					? compareValues(key, path_tree_prefix_upper_bound(ownerTreePath)) >= 0
					: compareValues(key, ownerTreePath) <= 0
			)
				return stream_done(root.parent);
			seek = key.startsWith(ownerTreePath)
				? { ...seek, key: [savedTreePath + key.slice(ownerTreePath.length), ...seek.key.slice(1)] }
				: { key: [], inclusive: false };
		}
		const range = args.seek
			? stream_range({
					...args,
					seek,
					fields: ["treePath", ...(tag ? ["nodeCreationTime", "nodeId"] : ["_creationTime", "_id"])],
					lower: { key: [start ?? savedTreePath], inclusive: start !== null },
					upper: { key: [upper], inclusive: false },
				})
			: null;
		if (args.seek && !range) return stream_done(root.parent);
		const frameRange = args.frame
			? files_tree_walk_phase(args.frame, tag ? ["nodeCreationTime", "nodeId"] : ["_creationTime", "_id"])
			: null;
		if (frameRange && !frameRange.bounds) return stream_done(root.parent);
		const treeBounds: ReturnType<typeof files_index_range_phases>[number] = frameRange?.bounds ??
			range?.bounds ?? [
				[start === null ? "gt" : "gte", "treePath", start ?? savedTreePath],
				["lt", "treePath", upper],
			];
		const scopeNodeId = args.frame?.scopeNodeId ?? null;
		const query =
			args.lowercaseExtension !== undefined
				? saved.queries.by_scope_archive_kind_ext_tree((q) =>
						files_index_range_apply(
							q
								.eq("restrictedScopeNodeId", scopeNodeId)
								.eq("archiveOperationId", null)
								.eq("kind", "file")
								.eq("lowercaseExtension", args.lowercaseExtension!),
							treeBounds,
						),
					)
				: args.kind !== undefined
					? saved.queries.by_scope_archive_kind_tree((q) =>
							files_index_range_apply(
								q.eq("restrictedScopeNodeId", scopeNodeId).eq("archiveOperationId", null).eq("kind", args.kind!),
								treeBounds,
							),
						)
					: saved.queries.by_scope_archive_tree((q) =>
							files_index_range_apply(
								q.eq("restrictedScopeNodeId", scopeNodeId).eq("archiveOperationId", null),
								treeBounds,
							),
						);
		const nativePage = await query
			.order(args.order)
			.paginate(
				frameRange
					? { cursor: null, numItems: stream_page_size(args.numItems) }
					: (range?.pagination ?? { cursor: args.position.cursor, numItems: stream_page_size(args.numItems) }),
			);
		const rawPage = range ? range.finish(nativePage) : nativePage;
		const page = { ...rawPage, page: await saved.read_nodes(rawPage.page) };

		const indexKey = (node: Doc<"files_nodes">) => [node.treePath, node._creationTime, node._id];
		let rows = stream_rows_after({ page: page.page, lastKey: args.position.lastKey, order: args.order, indexKey });
		let cut = false;

		// Saved rows the user's drafts remove: hides of the rows, and rows under a hidden folder.
		let is_hidden: ((savedNodeId: Id<"files_nodes">) => Promise<boolean>) | null = null;
		let hiddenFolders = new Set<string>();
		if (reader && tenant && rows.length > 0) {
			const first = rows[0]!.treePath;
			const last = rows.at(-1)!.treePath;

			// When the hidden folder read is full, decide rows only up to the last folder read.
			const hidden = await db_stream_hidden_folders(ctx, {
				tenant,
				userId: args.visibilityUserId,
				view: opened._yay.saved.view,
				savedTreePath,
				first,
				last,
			});
			hiddenFolders = hidden.hiddenFolders;
			if (hidden.end !== null) {
				const end = hidden.end;
				const kept = rows.filter((row) => compareValues(row.treePath, end) <= 0);
				cut ||= kept.length < rows.length;
				rows = kept;
			}

			// The hide window on the hide index that matches the filter.
			const filter: Array<[string, Value]> =
				args.lowercaseExtension !== undefined
					? [
							["kind", "file"],
							["lowercaseExtension", args.lowercaseExtension],
						]
					: args.kind !== undefined
						? [["kind", args.kind]]
						: [];
			is_hidden = await db_stream_hide_window(ctx, {
				index:
					args.lowercaseExtension !== undefined
						? "by_org_ws_user_kind_ext_treePath"
						: args.kind !== undefined
							? "by_org_ws_user_kind_treePath"
							: "by_org_ws_user_treePath",
				eq: [
					["organizationId", args.organizationId],
					["workspaceId", args.workspaceId],
					["userId", args.visibilityUserId],
					...filter,
				],
				fields: ["treePath"],
				first: [first],
				last: [rows.at(-1)!.treePath],
				order: "asc",
				userId: args.visibilityUserId,
				limit: rows.length,
				view: opened._yay.saved.view,
			});
		}

		const hidden_folder_of = (treePath: string) => stream_hidden_folder_of(hiddenFolders, savedTreePath, treePath);
		const owner_tree_path = (node: Doc<"files_nodes">) => ownerTreePath + node.treePath.slice(savedTreePath.length);
		const can_read = db_stream_saved_access(ctx, args, reader, rows);
		const withLocked = args.frame && (await db_stream_frame_lists_locked(ctx, args, reader, args.frame));

		return await db_stream_decide(ctx, {
			root: root.parent,
			requireComplete: args.requireComplete,
			order: args.order,
			position: args.position,
			page,
			rows,
			cut,
			indexKey,
			mergeKey: (node) => [owner_tree_path(node), node._creationTime, node._id],
			...(frameRange ? { frontierKey: indexKey, phaseCount: frameRange.phaseCount } : {}),
			decide: async (node) => {
				if (hidden_folder_of(node.treePath) !== null || (is_hidden && (await is_hidden(node._id)))) return null;
				if (!updated_in(args.updated, node.updatedAt)) return null;
				const treePath = owner_tree_path(node);
				const path = node.kind === "folder" ? treePath.slice(0, -1) : treePath;
				if (!(await can_read(node)))
					// In a walk frame this is a row a scope job has not reached yet: listed locked, like in a
					// folder list.
					return args.frame
						? withLocked
							? await db_stream_saved_item(ctx, { node, path, overlayUserId: null, locked: true })
							: null
						: "denied";
				return await db_stream_saved_item(ctx, {
					node,
					path,
					overlayUserId: reader ? args.visibilityUserId : null,
				});
			},
			restartAfter: (node) => {
				const folder = hidden_folder_of(node.treePath);
				return folder === null ? null : path_tree_prefix_upper_bound(folder);
			},
		});
	},
});

/**
 * One page of a walk frame's boundaries for an agent listing (`server/files-tree-walk.ts`), keyed by
 * the saved index key, each with its status. A locked one that matches the filter comes with its
 * locked row; a metadata listing gets no locked rows. Boundaries the user's drafts hide are left out.
 */
export const internal_list_subtree_boundaries = internalQuery({
	args: {
		...stream_args.fields,
		...stream_filter_args,
		movedIn: v.optional(moved_in_validator),
		frame: files_tree_walk_frame_validator,
		withRows: v.boolean(),
		metadataBound: v.optional(
			v.object({ plan: files_metadata_search_plan_validator, sources: v.array(files_index_stream_validator) }),
		),
		/**
		 * `find -mmin` / `-mtime`: a locked row is listed only when it changed in the window.
		 */
		updated: v.optional(updated_window_validator),
	},
	returns: v_result({
		_yay: v.object({
			root: v.union(files_pending_parent_validator, v.null()),
			longBoundPath: v.optional(v.string()),
			boundaries: v.array(
				v.object({
					key: v.array(v.any()),
					node: v.object({
						_id: v.id("files_nodes"),
						treePath: v.string(),
						kind: doc(app_convex_schema, "files_nodes").fields.kind,
					}),
					status: files_tree_walk_boundary_status_validator,
					row: v.union(stream_row_validator, v.null()),
					path: v.string(),
				}),
			),
			frontier: v.union(v.array(v.any()), v.null()),
			phaseCount: v.number(),
			isDone: v.boolean(),
		}),
	}),
	handler: async (ctx, args) => {
		const opened = await db_stream_open(ctx, args);
		if (opened._nay) return opened;
		const none = { boundaries: [], frontier: null, phaseCount: 0, isDone: true };
		if (!opened._yay) return Result({ _yay: { root: null, ...none } });
		const { reader, tenant, root, saved } = opened._yay;
		const subtree = await db_stream_subtree_range(ctx, args, opened._yay);
		if (!subtree) throw convex_invalid_cursor_error("The listed folder changed.");
		const { savedTreePath, ownerTreePath } = subtree;
		const checker = access_control_create_file_checker(ctx, args);
		await files_tree_walk_check_frame(
			{
				get_node: (id) => files_saved_placement_db_get_node(ctx.db, id),
				can: reader ? reader.canRead : (node) => checker.can(node, "content.read"),
				start: { treePath: savedTreePath, scopeNodeId: subtree.node?.restrictedScopeNodeId ?? null },
			},
			args.frame,
		);
		const result = await files_tree_walk_db_boundaries({
			saved,
			frame: args.frame,
			numItems: args.numItems,
			can: reader ? reader.canRead : (node) => checker.can(node, "content.read"),
		});
		const first = result.page[0]?.node.treePath;
		const hidden =
			reader && tenant && first !== undefined
				? await db_stream_hidden_folders(ctx, {
						tenant,
						userId: args.visibilityUserId,
						view: saved.view,
						savedTreePath,
						first,
						last: result.page.at(-1)!.node.treePath,
					})
				: null;
		// More than 1,000 hidden folders among one page of boundaries: stop, like a hide window that runs out.
		if (hidden && hidden.end !== null)
			return Result({ _nay: { message: "Listing is too broad. Narrow the folder or filters." } });
		const withLocked = await db_stream_frame_lists_locked(ctx, args, reader, args.frame);
		const boundaries = [];
		const blockedParents = new Set<Id<"files_nodes">>();
		for (const { node, status } of result.page) {
			// The walk does not enter a locked one either way, so leaving it out only drops its row and line.
			if (!withLocked && status !== "readable") continue;
			if (
				hidden &&
				(stream_hidden_folder_of(hidden.hiddenFolders, savedTreePath, node.treePath) !== null ||
					hidden.hiddenFolders.has(node.treePath) ||
					(await db_stream_is_hidden(ctx, { savedNodeId: node._id, userId: args.visibilityUserId, view: saved.view })))
			)
				continue;
			const treePath = ownerTreePath + node.treePath.slice(savedTreePath.length);
			const path = node.kind === "folder" ? treePath.slice(0, -1) : treePath;
			const bound = args.metadataBound;
			if (
				bound &&
				(bound.plan.op === "eq" || bound.plan.op === "exists") &&
				status === "readable" &&
				!files_metadata_folder_range_fits(
					args,
					bound.plan,
					{
						start: { treePath: node.treePath, scopeNodeId: node._id, kind: node.kind },
						sources: bound.sources.map((source) => (source.kind === "cohort" ? source : {})),
					},
					null,
				)
			) {
				// A scope repair can leave this boundary below a newly locked parent.
				let current: typeof node | null = node;
				while (current && current.treePath.startsWith(savedTreePath)) {
					if (blockedParents.has(current._id)) break;
					if (
						current.organizationId !== args.organizationId ||
						current.workspaceId !== args.workspaceId ||
						!(await (reader ? reader.canRead(current) : checker.can(current, "content.read")))
					) {
						blockedParents.add(current._id);
						break;
					}
					if (current._id === subtree.node?._id || (current.parentId === files_ROOT_ID && subtree.node === null))
						return Result({ _yay: { root: root.parent, ...none, longBoundPath: path } });
					if (current.parentId === files_ROOT_ID) break;
					current = await files_saved_placement_db_get_node(ctx.db, current.parentId, reader?.fixedView);
				}
			}
			const matches = args.withRows && stream_filter_matches(args, node) && updated_in(args.updated, node.updatedAt);
			boundaries.push({
				key: [node.treePath, node._creationTime, node._id],
				node: { _id: node._id, treePath: node.treePath, kind: node.kind },
				status,
				row:
					status === "locked" && matches
						? {
								key: [treePath, node._creationTime, node._id],
								...(await db_stream_saved_item(ctx, { node, path, overlayUserId: null, locked: true })),
								position: { rangeStart: null, cursor: null, lastKey: null },
							}
						: null,
				path,
			});
		}
		return Result({
			_yay: {
				root: root.parent,
				boundaries,
				frontier: result.frontier,
				phaseCount: result.phaseCount,
				isDone: result.isDone,
			},
		});
	},
});

const walk_start_validator = v.object({ scopeNodeId: v.union(v.id("files_nodes"), v.null()), treePath: v.string() });

/**
 * The start of an agent listing's walk: the saved folder it reads (`db_stream_subtree_range`) and its
 * area.
 */
export const internal_get_walk_start = internalQuery({
	args: {
		...stream_args.omit("numItems", "position").fields,
		movedIn: v.optional(moved_in_validator),
	},
	returns: v_result({
		_yay: v.object({
			root: v.union(files_pending_parent_validator, v.null()),
			start: v.union(walk_start_validator, v.null()),
			ownerTreePath: v.optional(v.string()),
			/** Whether the start is the top of its area: the root, or a private space's top folder. */
			areaTop: v.boolean(),
		}),
	}),
	handler: async (ctx, args) => {
		const opened = await db_stream_open(ctx, args);
		if (opened._nay) return opened;
		if (!opened._yay) return Result({ _yay: { root: null, start: null, areaTop: false } });
		if (await db_stream_root_locked(ctx, args, opened._yay))
			return Result({ _nay: { name: "permission_denied", message: "Permission denied" } });
		const subtree = await db_stream_subtree_range(ctx, args, opened._yay);
		const root = opened._yay.root.parent;
		if (!subtree) return Result({ _yay: { root, start: null, areaTop: false, ownerTreePath: opened._yay.treePath } });
		return Result({
			_yay: {
				root,
				ownerTreePath: opened._yay.treePath,
				start: { scopeNodeId: subtree.node?.restrictedScopeNodeId ?? null, treePath: subtree.savedTreePath },
				areaTop: !subtree.node || subtree.node.restrictedScopeNodeId === subtree.node._id,
			},
		});
	},
});

/**
 * The frames above a walk cursor's top frame (`files_tree_walk_db_resolve_stack`), null when that chain
 * changed. It is its own query, so its reads do not add up with the folder lookup of
 * `internal_get_walk_start`. Both get large at deep paths.
 */
export const internal_resolve_walk_stack = internalQuery({
	args: {
		...stream_args.omit("numItems", "position").fields,
		start: walk_start_validator,
		top: v.object({ nodeId: v.id("files_nodes"), treePath: v.string() }),
	},
	returns: files_tree_walk_stack_validator,
	handler: async (ctx, args) => {
		// `internal_get_walk_start` checked the folder. Open at the root, which needs no lookup.
		const opened = await db_stream_open(ctx, { ...args, folderPath: "/" });
		if (!opened._yay) return null;
		const { reader, saved } = opened._yay;
		const checker = access_control_create_file_checker(ctx, args);
		return await files_tree_walk_db_resolve_stack({
			get_node: (nodeId) => files_saved_placement_db_get_node(ctx.db, nodeId, saved.tag),
			can: reader ? reader.canRead : (node) => checker.can(node, "content.read"),
			start: args.start,
			top: args.top,
		});
	},
});

/**
 * One open folder of a depth walk (`files_pending_overlay_list_levels`): the folder now at
 * `folderPath`, null when no folder is there. "Permission denied" when the caller cannot open it.
 *
 * The walk checks every open folder at the start of each page, so a page never goes on below a folder
 * that was renamed or locked since the last page. Path lookup does not check access on every parent,
 * so a check of the top folder alone is not enough. It is one query per folder, because each lookup
 * resolves the whole path and deep paths read a lot (like `internal_resolve_walk_stack`).
 */
export const internal_get_walk_frame = internalQuery({
	args: stream_args.omit("numItems", "position").fields,
	returns: v_result({ _yay: v.union(files_pending_parent_validator, v.null()) }),
	handler: async (ctx, args) => {
		const opened = await db_stream_open(ctx, args);
		if (opened._nay) return opened;
		if (!opened._yay) return Result({ _yay: null });
		// The workspace root has no row, so the open does not check it.
		if (await db_stream_root_locked(ctx, args, opened._yay))
			return Result({ _nay: { name: "permission_denied", message: "Permission denied" } });
		return Result({ _yay: opened._yay.root.parent });
	},
});

/**
 * The user's places under the listing folder in the user's tree path order. A moved-in saved folder
 * also opens a nested saved stream.
 */
export const internal_list_subtree_places = internalQuery({
	args: { ...stream_args.fields, ...stream_filter_args, updated: v.optional(updated_window_validator) },
	returns: stream_result,
	handler: async (ctx, args) => {
		const opened = await db_stream_open(ctx, args);
		if (opened._nay) return opened;
		if (!opened._yay) return stream_done(null);
		const { reader, tenant, root, treePath } = opened._yay;
		if (!reader || !tenant) return stream_done(root.parent);

		const range = args.seek
			? stream_range({
					...args,
					order: "asc",
					fields: ["ownerTreePath", "_creationTime", "_id"],
					lower: { key: [treePath], inclusive: false },
					upper: { key: [path_tree_prefix_upper_bound(treePath)], inclusive: false },
				})
			: null;
		if (args.seek && !range) return stream_done(root.parent);
		const nativePage = await db_stream_places_under(ctx, { ...args, tenant, treePath, bounds: range?.bounds }).paginate(
			range?.pagination ?? {
				cursor: args.position.cursor,
				numItems: stream_page_size(args.numItems),
			},
		);
		const page = range ? range.finish(nativePage) : nativePage;
		const indexKey = (place: Doc<"files_pending_places">) => [place.ownerTreePath, place._creationTime, place._id];
		return await db_stream_decide(ctx, {
			root: root.parent,
			requireComplete: args.requireComplete,
			order: "asc",
			position: args.position,
			page,
			rows: stream_rows_after({ page: page.page, lastKey: args.position.lastKey, order: "asc", indexKey }),
			cut: false,
			indexKey,
			mergeKey: indexKey,
			decide: async (place) => {
				const decision = await db_stream_place_item(ctx, reader, place);
				// A moved-in folder outside the window still opens the stream of the rows inside it.
				if (decision && typeof decision === "object" && !updated_in(args.updated, place.updatedAt))
					return decision.movedIn ? { item: null, movedIn: decision.movedIn } : null;
				return decision;
			},
		});
	},
});

/**
 * Saved folders the user moved under the listing folder, for a filtered subtree whose rows leave
 * folders out (`-type f`, `--extension`). Each row only opens a nested saved stream; the user's
 * private folders hold places only.
 */
export const internal_list_subtree_moved_in_folders = internalQuery({
	args: {
		...stream_args.fields,
		/**
		 * Skip folders whose saved node is already under the listing folder. Name and metadata
		 * searches read those rows in their main stream, so a nested stream would keep none of them.
		 */
		outsideOnly: v.optional(v.boolean()),
		spaceId: v.optional(v.union(v.id("files_nodes"), v.null())),
	},
	returns: stream_result,
	handler: async (ctx, args) => {
		const opened = await db_stream_open(ctx, args);
		if (opened._nay) return opened;
		if (!opened._yay) return stream_done(null);
		const { reader, tenant, root, treePath } = opened._yay;
		if (!reader || !tenant) return stream_done(root.parent);

		const range = args.seek
			? stream_range({
					...args,
					order: "asc",
					fields: ["ownerTreePath", "_creationTime", "_id"],
					lower: { key: [treePath], inclusive: false },
					upper: { key: [path_tree_prefix_upper_bound(treePath)], inclusive: false },
				})
			: null;
		if (args.seek && !range) return stream_done(root.parent);
		const nativePage = await db_stream_places_under(ctx, {
			...args,
			tenant,
			treePath,
			kind: "folder",
			bounds: range?.bounds,
		}).paginate(
			range?.pagination ?? {
				cursor: args.position.cursor,
				numItems: stream_page_size(args.numItems),
			},
		);
		const page = range ? range.finish(nativePage) : nativePage;
		const indexKey = (place: Doc<"files_pending_places">) => [place.ownerTreePath, place._creationTime, place._id];
		return await db_stream_decide(ctx, {
			root: root.parent,
			requireComplete: args.requireComplete,
			order: "asc",
			position: args.position,
			page,
			rows: stream_rows_after({ page: page.page, lastKey: args.position.lastKey, order: "asc", indexKey }),
			cut: false,
			indexKey,
			mergeKey: indexKey,
			// A private Move needs access to both ends before its saved path can affect a search.
			decide: async (place) => {
				if (place.target.kind !== "saved") return null;
				if (args.spaceId !== undefined && (place.restrictedScopeNodeId ?? null) !== args.spaceId) return null;
				if ((await db_place_destinations_readable(ctx, reader, place)) !== true) return null;
				const node = await files_saved_placement_db_get_node(ctx.db, place.target.id);
				if (!node || node.archiveOperationId !== null || !(await reader.canRead(node))) return null;
				if (args.outsideOnly && root.savedNode && node.treePath.startsWith(root.savedNode.treePath)) return null;
				return { item: null, movedIn: { savedNodeId: place.target.id, ownerTreePath: place.ownerTreePath } };
			},
		});
	},
});

/**
 * The rows stream of one walk frame of `find -mmin` / `-mtime` (`files_tree_walk_time_key`): the rows of
 * the frame's area changed in the window, newest first. Rows outside the listing folder are read and
 * dropped: an area can be bigger than the folder. That waste is bounded by recent writes. With only
 * `+N` (no `from`) the walk uses this stream only for an area the folder holds whole, so it reads
 * only matching rows (`files_pending_overlay_list`).
 *
 * The time index serves a frame only when the subject can open its whole area. Otherwise (a
 * plugin that can open only some folders inside a space) the start frame reads its folders in path
 * order and each folder's recent children, so it reads no row the subject cannot open.
 *
 * A workspace root the subject cannot open is refused before this (`internal_get_walk_start`). That
 * rule skips the global organization and reserved workspaces. There a per-folder read of the root
 * would read every folder, so a root keeps the time index and checks each row, like the walk does.
 *
 * Under the owner's overlay each row reads its hide and its path through the user's reader. Rows
 * inside a folder the user moved here by a draft from another area are not read.
 */
export const internal_list_subtree_recent_saved = internalQuery({
	args: {
		...stream_args.fields,
		...stream_filter_args,
		frame: files_tree_walk_frame_validator,
		updated: updated_window_validator,
	},
	returns: stream_result,
	handler: async (ctx, args) => {
		// Leave the reader most of the listing read budget; it stops a call before it runs out.
		const opened = await db_stream_open(ctx, { ...args, readLimit: 2_000 });
		if (opened._nay) return opened;
		if (!opened._yay) return stream_done(null);
		const { reader, root, saved } = opened._yay;
		const subtree = await db_stream_subtree_range(ctx, args, opened._yay);
		if (!subtree) return stream_done(root.parent);
		const { savedTreePath, ownerTreePath } = subtree;
		const { frame } = args;

		const checker = access_control_create_file_checker(ctx, args);
		const can = reader ? reader.canRead : (node: Doc<"files_nodes"> | null) => checker.can(node, "content.read");
		const byFolder =
			frame.treePath === savedTreePath &&
			savedTreePath !== "/" &&
			!(await can(
				frame.scopeNodeId === null
					? null
					: await files_saved_placement_db_get_node(ctx.db, frame.scopeNodeId, saved.tag),
			));
		const lower = files_tree_walk_time_lower(frame, byFolder);
		if (!lower) return stream_done(root.parent);
		const idFields = saved.tag ? ["nodeCreationTime", "nodeId"] : ["_creationTime", "_id"];
		const window_phases = (after: Value[] | null) =>
			files_index_range_phases({
				fields: ["updatedAt", ...idFields],
				order: "desc",
				start: args.updated.from === null ? [] : [args.updated.from],
				startInclusive: true,
				end: after ?? (args.updated.to === null ? [] : [args.updated.to]),
				endInclusive: after === null,
			});

		let nativePage: PaginationResult<Doc<"files_nodes"> | Doc<"files_saved_places">> | null = null;
		let folderTreePath: string | undefined;
		if (!byFolder) {
			// Every phase in this one call, with `take`: the walk goes on from the frontier, not a cursor.
			const size = stream_page_size(Math.max(args.numItems, STREAM_RECENT_READ_PAGE));
			const rows: Array<Doc<"files_nodes"> | Doc<"files_saved_places">> = [];
			for (const bounds of window_phases(lower.after)) {
				if (rows.length >= size) break;
				rows.push(
					...(await saved.queries
						.by_scope_archive_updated((q) =>
							files_index_range_apply(
								q.eq("restrictedScopeNodeId", frame.scopeNodeId).eq("archiveOperationId", null),
								bounds,
							),
						)
						.order("desc")
						.take(size - rows.length)),
				);
			}
			nativePage = { page: rows, isDone: rows.length < size, continueCursor: "" };
		} else {
			// The next folder from `lower.folder` with a recent child. The start folder comes first.
			let next = lower.folder!;
			let after = lower.after;
			for (let count = 0; count < STREAM_RECENT_FOLDERS_MAX && !nativePage; count++) {
				const found =
					next === savedTreePath
						? subtree.node
						: await saved.queries
								.by_scope_archive_kind_tree((q) =>
									q
										.eq("restrictedScopeNodeId", frame.scopeNodeId)
										.eq("archiveOperationId", null)
										.eq("kind", "folder")
										.gte("treePath", next)
										.lt("treePath", path_tree_prefix_upper_bound(savedTreePath)),
								)
								.first();
				const [folder] = found ? await saved.read_nodes([found]) : [];
				if (!folder) return stream_done(root.parent);
				if (folder.treePath !== next) after = null;
				for (const bounds of window_phases(after)) {
					const children = await saved.queries
						.by_parent_archive_updated((q) =>
							files_index_range_apply(q.eq("parentId", folder._id).eq("archiveOperationId", null), bounds),
						)
						.order("desc")
						.take(stream_page_size(args.numItems));
					if (children.length > 0) {
						// Later folders may hold more rows. The walk goes on from the frontier, not a cursor.
						nativePage = { page: children, isDone: false, continueCursor: "" };
						folderTreePath = folder.treePath;
						break;
					}
				}
				// No recent child here: go on after this folder. Its subfolders sort after this key.
				next = `${folder.treePath}\u0000`;
				after = null;
			}
			if (!nativePage)
				return Result({
					_yay: {
						root: root.parent,
						rows: [],
						frontier: [frame.treePath, next] as Value[],
						position: { rangeStart: null, cursor: null, lastKey: null },
						done: false,
						decided: 0,
						overBudget: false,
						phaseCount: 1,
					},
				});
		}
		const page = { ...nativePage, page: await saved.read_nodes(nativePage.page) };

		const indexKey = (node: Doc<"files_nodes">) => files_tree_walk_time_key(frame, node, folderTreePath);
		const ownerFrameTreePath = ownerTreePath + frame.treePath.slice(savedTreePath.length);
		const can_read = db_stream_saved_access(ctx, args, reader, page.page);
		const withLocked = await db_stream_frame_lists_locked(ctx, args, reader, frame);
		let kept = 0;
		return await db_stream_decide(ctx, {
			root: root.parent,
			requireComplete: args.requireComplete,
			order: "desc",
			position: args.position,
			page,
			rows: page.page,
			cut: false,
			indexKey,
			mergeKey: (node) => [ownerFrameTreePath, ...indexKey(node).slice(1)],
			frontierKey: indexKey,
			decide: async (node) => {
				// A page of kept rows is enough; the next call goes on after the last decided row.
				if (kept >= args.numItems) return "stop";
				// Children of a folder in another area are that area's frame (or its boundary).
				if (node.restrictedScopeNodeId !== frame.scopeNodeId || !stream_filter_matches(args, node)) return null;
				let path = node.path;
				let accessNode: Doc<"files_nodes"> | null = node;
				if (reader) {
					if (
						await db_stream_is_hidden(ctx, { savedNodeId: node._id, userId: args.visibilityUserId, view: saved.view })
					)
						return null;
					const resolved = await reader.resolve({ kind: "saved", id: node._id });
					if (reader.exhausted) return "stop";
					if (resolved?.entry.kind !== "saved") return null;
					path = resolved.entry.path;
					accessNode = resolved.accessNode;
				}
				const treePath = files_derive_tree_path_for_file_node(path, node.kind);
				if (!treePath.startsWith(ownerTreePath) || treePath === ownerTreePath) return null;
				const readable = await (reader ? reader.canRead(accessNode) : can_read(node));
				if (!readable && !withLocked) return null;
				kept++;
				return readable
					? await db_stream_saved_item(ctx, { node, path, overlayUserId: reader ? args.visibilityUserId : null })
					: await db_stream_saved_item(ctx, { node, path, overlayUserId: null, locked: true });
			},
		});
	},
});

/**
 * The user's places under the listing folder changed in the window, newest first, for `find -mmin` /
 * `-mtime`. Their keys put them in the walk's first group (`files_tree_walk_time_key`).
 */
export const internal_list_subtree_recent_places = internalQuery({
	args: {
		...stream_args.fields,
		...stream_filter_args,
		updated: updated_window_validator,
	},
	returns: stream_result,
	handler: async (ctx, args) => {
		const opened = await db_stream_open(ctx, args);
		if (opened._nay) return opened;
		if (!opened._yay) return stream_done(null);
		const { reader, tenant, root, treePath } = opened._yay;
		if (!reader || !tenant) return stream_done(root.parent);

		// The merge key `[treePath, -updatedAt, -creation time, id]` as an index key, for a Move view's seek.
		const seek = args.seek?.key.length === 4 ? args.seek : null;
		const range = args.seek
			? stream_range({
					...args,
					order: "desc",
					fields: ["updatedAt", "_creationTime", "_id"],
					seek: seek
						? { key: [-(seek.key[1] as number), -(seek.key[2] as number), seek.key[3]], inclusive: seek.inclusive }
						: undefined,
					lower: args.updated.from === null ? undefined : { key: [args.updated.from], inclusive: true },
					upper: args.updated.to === null ? undefined : { key: [args.updated.to], inclusive: true },
				})
			: null;
		if (args.seek && !range) return stream_done(root.parent);
		const windowBounds: ReturnType<typeof files_index_range_phases>[number] = [];
		if (args.updated.from !== null) windowBounds.push(["gte", "updatedAt", args.updated.from]);
		if (args.updated.to !== null) windowBounds.push(["lte", "updatedAt", args.updated.to]);
		const nativePage = await ctx.db
			.query("files_pending_places")
			.withIndex("by_org_ws_user_visible_updatedAt", (q) =>
				files_index_range_apply(
					q
						.eq("organizationId", tenant.organizationId)
						.eq("workspaceId", tenant.workspaceId)
						.eq("userId", args.visibilityUserId)
						.eq("moveView.cohortId", stream_move_view(args)?.cohortId)
						.eq("moveView.view", stream_move_view(args)?.view)
						.eq("isVisible", true),
					range?.bounds ?? windowBounds,
				),
			)
			.order("desc")
			.paginate(range?.pagination ?? { cursor: args.position.cursor, numItems: stream_page_size(args.numItems) });
		const page = range ? range.finish(nativePage) : nativePage;
		const indexKey = (place: Doc<"files_pending_places">) => [place.updatedAt, place._creationTime, place._id];
		return await db_stream_decide(ctx, {
			root: root.parent,
			requireComplete: args.requireComplete,
			order: "desc",
			position: args.position,
			page,
			rows: stream_rows_after({ page: page.page, lastKey: args.position.lastKey, order: "desc", indexKey }),
			cut: false,
			indexKey,
			mergeKey: (place) => files_tree_walk_time_key({ treePath }, place),
			decide: async (place) => {
				if (!place.ownerTreePath.startsWith(treePath) || place.ownerTreePath === treePath) return null;
				if (!stream_filter_matches(args, place)) return null;
				// A moved-in folder opens no stream here: the time read has no path order to merge it by.
				const decision = await db_stream_place_item(ctx, reader, place);
				return decision && typeof decision === "object" ? { item: decision.item } : decision;
			},
		});
	},
});

// Name search streams for `find -name`. Text search returns rows in relevance order with no key to
// stop at inside a page, so a page that runs out of reads returns `retrySmaller` and the merge asks
// again with half the page.

/**
 * Search the folder's own space and the sources of the user's draft Moves into it.
 * The workspace root uses the directory instead. Each stream checks access again.
 */
export const internal_search_spaces = internalQuery({
	args: {
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: stream_args.fields.organizationId,
		workspaceId: stream_args.fields.workspaceId,
		userId: v.id("users"),
		folderPath: v.string(),
		cursor: files_pending_overlay_search_directory,
	},
	returns: v.object({
		spaces: v.array(v.union(v.id("files_nodes"), v.null())),
		total: v.number(),
		cursor: files_pending_overlay_search_directory,
	}),
	handler: async (ctx, args) => {
		const empty = { spaces: [], total: 0, cursor: null };
		if ((await files_db_authorize_file_read(ctx, args))._nay) return empty;
		const scope = files_db_resolve_scope(ctx, args.workspaceId);
		const { organizationId, userId, cursor } = args;
		if (scope.kind !== "workspace" || organizations_is_global_organization_id(organizationId)) return empty;
		const { workspaceId } = scope;
		const reader = await files_visible_db_create_reader(ctx, { organizationId, workspaceId, userId });
		if (!reader.active) return empty;
		if (args.folderPath !== "/") {
			const folder = await reader.findPath(args.folderPath);
			if (folder?.entry.node.kind !== "folder" || !(await reader.canRead(folder.accessNode))) return empty;
			const { cohortId, view, generation } = reader.view;
			if (typeof cursor === "string" || (cursor && cursor.generation !== generation))
				throw convex_invalid_cursor_error("The saved Move search changed.");
			const home = folder.accessNode?.restrictedScopeNodeId ?? null;
			const spaces = cursor ? [] : [home];
			const treePath = files_derive_tree_path_for_file_node(folder.entry.path, "folder");
			const end = path_tree_prefix_upper_bound(treePath);
			const cohort = cursor?.cohort ?? false;
			const places = ctx.db.query("files_pending_places");
			const moves = await places
				.withIndex("by_org_ws_user_visible_target_kind_ownerTreePath", (q) =>
					q
						.eq("organizationId", organizationId)
						.eq("workspaceId", workspaceId)
						.eq("userId", userId)
						.eq("moveView.cohortId", cohort ? cohortId! : undefined)
						.eq("moveView.view", cohort ? view! : undefined)
						.eq("isVisible", true)
						.eq("target.kind", "saved")
						.gt("ownerTreePath", treePath)
						.lt("ownerTreePath", end),
				)
				.paginate({ cursor: cursor?.cursor ?? null, numItems: 20 - spaces.length });
			const checked = new Set([home]);
			for (const move of moves.page) {
				const source = move.restrictedScopeNodeId ?? null;
				if (checked.has(source)) continue;
				checked.add(source);
				if (cursor) {
					// Only the first Move from this space opens a search, even across pages and Move views.
					const first = (inCohort: boolean) =>
						places
							.withIndex("by_org_ws_user_visible_target_kind_space_ownerTreePath", (q) =>
								q
									.eq("organizationId", organizationId)
									.eq("workspaceId", workspaceId)
									.eq("userId", userId)
									.eq("moveView.cohortId", inCohort ? cohortId! : undefined)
									.eq("moveView.view", inCohort ? view! : undefined)
									.eq("isVisible", true)
									.eq("target.kind", "saved")
									.eq("restrictedScopeNodeId", move.restrictedScopeNodeId)
									.gt("ownerTreePath", treePath)
									.lt("ownerTreePath", end),
							)
							.first();
					const earliest = (await first(false)) ?? (cohort ? await first(true) : null);
					if (earliest?._id !== move._id) continue;
				}
				if (await reader.canSearchSpace(source)) spaces.push(source);
			}
			return {
				spaces,
				total: spaces.length,
				cursor: !moves.isDone
					? { generation, cohort, cursor: moves.continueCursor }
					: !cohort && cohortId
						? { generation, cohort: true, cursor: null }
						: null,
			};
		}
		if (cursor !== null && typeof cursor !== "string") throw convex_invalid_cursor_error("Search folder changed.");
		const general = await reader.canRead(null);
		const first = general && cursor === null ? [null] : [];
		const opts = { cursor, numItems: 20 - first.length };
		const organization = await ctx.db.get("organizations", organizationId);
		const result = await files_tree_db_list_spaces(ctx, {
			organizationId,
			workspaceId,
			userId,
			isOwner: organization?.ownerUserId === userId,
			opts,
		});
		return {
			spaces: [...first, ...result.page],
			total: result.total + Number(general),
			cursor: result.isDone ? null : result.continueCursor,
		};
	},
});

const search_name_args = {
	...stream_args.omit("numItems", "position").fields,
	spaceId: v.optional(v.union(v.id("files_nodes"), v.null())),
	query: v.string(),
	kind: stream_filter_args.kind,
	numItems: v.number(),
	cursor: v.union(v.string(), v.null()),
};

const search_name_result = v_result({
	_yay: v.object({
		items: v.array(entry_validator),
		continueCursor: v.string(),
		isDone: v.boolean(),
		/**
		 * The search rows of this page before drops. The merge adds them up to tell when a search hit
		 * the 1,024 rows Convex returns at most.
		 */
		scanned: v.number(),
		retrySmaller: v.boolean(),
		/**
		 * A moved-in folder too deep for the `ancestor<depth>` filter.
		 */
		tooDeep: v.boolean(),
	}),
});

const search_name_done = {
	items: [] as Infer<typeof entry_validator>[],
	continueCursor: "",
	isDone: true,
	scanned: 0,
	retrySmaller: false,
	tooDeep: false,
};

/**
 * Name search reads at most 100 rows per page, as content search does.
 */
function search_name_page_size(numItems: number) {
	return Math.max(1, Math.min(100, Math.floor(numItems)));
}

/**
 * Saved nodes whose name matches. With a folder, the `ancestor<depth>` filter keeps nodes under it;
 * with `movedIn`, nodes under one saved folder the user moved into the folder by a draft.
 *
 * Under the overlay every row reads the user's hide and resolves the user's path with the reader,
 * like `find -mmin`; a draft can move a row out of the folder, so the path is checked too.
 */
export const internal_search_name_saved = internalQuery({
	args: { ...search_name_args, movedIn: v.optional(moved_in_validator) },
	returns: search_name_result,
	handler: async (ctx, args) => {
		// Leave the reader most of the read budget, like `find -mmin`.
		const opened = await db_stream_open(ctx, { ...args, readLimit: 2_000 });
		if (opened._nay) return opened;
		if (!opened._yay) return Result({ _yay: search_name_done });
		const { reader, root } = opened._yay;

		if (args.spaceId !== undefined) {
			if (!(await reader?.canSearchSpace(args.spaceId))) return Result({ _yay: search_name_done });
		} else if (await db_stream_root_locked(ctx, args, opened._yay))
			return Result({ _nay: { name: "permission_denied", message: "Permission denied" } });
		// The saved folder whose `ancestor<depth>` filter scopes the search.
		let scope = root.savedNode;
		if (args.movedIn) {
			if (!reader) return Result({ _yay: search_name_done });
			scope = await files_saved_placement_db_get_node(ctx.db, args.movedIn.savedNodeId);
			if (scope?.kind !== "folder" || scope.archiveOperationId !== null) return Result({ _yay: search_name_done });
		} else if (root.parent.kind === "private") return Result({ _yay: search_name_done });
		// A node keeps only its top 11 ancestors, so a deeper folder cannot scope a name search.
		if (scope && scope.pathDepth > files_ANCESTOR_FIELD_COUNT) {
			if (args.movedIn) return Result({ _yay: { ...search_name_done, tooDeep: true } });
			return Result({
				_nay: { message: "Name search supports folders up to 11 levels deep. Search a folder higher up." },
			});
		}

		type AncestorField = Extract<keyof Doc<"files_nodes">, `ancestor${number}`>;
		const tag = stream_move_view(args);
		const query = tag
			? ctx.db.query("files_saved_places").withSearchIndex("search_name", (q) => {
					const active = q
						.search("name", args.query)
						.eq("cohortId", tag.cohortId)
						.eq("view", tag.view)
						.eq("archiveOperationId", null);
					const kinded = args.kind ? active.eq("kind", args.kind) : active;
					const rows = args.spaceId === undefined ? kinded : kinded.eq("nameSpaceId", args.spaceId ?? undefined);
					return scope ? rows.eq(`ancestor${scope.pathDepth}` as AncestorField, scope._id) : rows;
				})
			: ctx.db.query("files_nodes").withSearchIndex("search_name", (q) => {
					const active = q
						.search("name", args.query)
						.eq("moveCohortId", undefined)
						.eq("workspaceId", args.workspaceId)
						.eq("archiveOperationId", null);
					const kinded = args.kind ? active.eq("kind", args.kind) : active;
					// A node is under the folder exactly when its ancestor at the folder's depth is the folder.
					const rows = args.spaceId === undefined ? kinded : kinded.eq("nameSpaceId", args.spaceId ?? undefined);
					return scope ? rows.eq(`ancestor${scope.pathDepth}` as AncestorField, scope._id) : rows;
				});
		const rawPage = await query.paginate({ cursor: args.cursor, numItems: search_name_page_size(args.numItems) });
		const page = { ...rawPage, page: await opened._yay.saved.read_nodes(rawPage.page) };

		// Rows under the listing folder in saved space come from the main search, not a moved-in one.
		const listingFolder = args.movedIn ? root.savedNode : null;
		const under = args.movedIn ? args.movedIn.ownerTreePath : opened._yay.treePath;
		// In a moved-in folder, a row must sit at its saved path inside that folder. A row under a
		// folder the user moved or renamed again comes from that folder's own search.
		const movedFolder = args.movedIn ? scope : null;
		const can_read = db_stream_saved_access(ctx, args, reader, page.page);
		const retry = Result({ _yay: { ...search_name_done, isDone: false, retrySmaller: true } });
		// A locked space shows by name in General. Its contents never do.
		const general =
			root.parent.kind === "root" && (await db_stream_frame_lists_locked(ctx, args, reader, { treePath: "/" }));
		const items: Infer<typeof entry_validator>[] = [];
		for (const [index, node] of page.page.entries()) {
			if (index > 0 && files_pending_overlay_list_over_budget(await ctx.meta.getTransactionMetrics())) return retry;
			if (!reader) {
				const locked = !(await can_read(node));
				if (locked && !(general && node.isRestrictedScopeRoot)) continue;
				const decision = await db_stream_saved_item(ctx, { node, path: node.path, overlayUserId: null, locked });
				items.push(decision.item!);
				continue;
			}
			if (listingFolder && node[`ancestor${listingFolder.pathDepth}` as AncestorField] === listingFolder._id) continue;
			const hide = await db_stream_is_hidden(ctx, {
				savedNodeId: node._id,
				userId: args.visibilityUserId,
				view: opened._yay.saved.view,
			});
			if (hide) continue;
			const resolved = await reader.resolve({ kind: "saved", id: node._id });
			if (reader.exhausted) return retry;
			if (resolved?.entry.kind !== "saved" || !resolved.entry.path.startsWith(under)) continue;
			if (movedFolder && resolved.entry.path !== under + node.path.slice(movedFolder.treePath.length)) continue;
			const locked = !(await reader.canRead(resolved.accessNode));
			if (locked && !(general && node.isRestrictedScopeRoot)) continue;
			const decision = await db_stream_saved_item(ctx, {
				node,
				path: resolved.entry.path,
				overlayUserId: args.visibilityUserId,
				locked,
			});
			items.push(decision.item!);
		}

		return Result({
			_yay: {
				items,
				continueCursor: page.continueCursor,
				isDone: page.isDone,
				scanned: page.page.length,
				retrySmaller: false,
				tooDeep: false,
			},
		});
	},
});

/**
 * The user's places whose name matches. The places search has no folder filter, so a folder is
 * checked per row, on the user's top 1,024 matching places.
 */
export const internal_search_name_places = internalQuery({
	args: search_name_args,
	returns: search_name_result,
	handler: async (ctx, args) => {
		const opened = await db_stream_open(ctx, args);
		if (opened._nay) return opened;
		if (!opened._yay) return Result({ _yay: search_name_done });
		const { reader, tenant, treePath } = opened._yay;
		if (!reader || !tenant) return Result({ _yay: search_name_done });
		if (args.spaceId !== undefined) {
			if (!(await reader.canSearchSpace(args.spaceId))) return Result({ _yay: search_name_done });
		} else if (await db_stream_root_locked(ctx, args, opened._yay))
			return Result({ _nay: { name: "permission_denied", message: "Permission denied" } });

		const page = await ctx.db
			.query("files_pending_places")
			.withSearchIndex("search_name", (q) => {
				const visible = q
					.search("name", args.query)
					.eq("organizationId", tenant.organizationId)
					.eq("workspaceId", tenant.workspaceId)
					.eq("userId", args.visibilityUserId)
					.eq("moveView.cohortId", stream_move_view(args)?.cohortId)
					.eq("moveView.view", stream_move_view(args)?.view)
					.eq("isVisible", true);
				const rows =
					args.spaceId === undefined ? visible : visible.eq("restrictedScopeNodeId", args.spaceId ?? undefined);
				return args.kind ? rows.eq("kind", args.kind) : rows;
			})
			.paginate({ cursor: args.cursor, numItems: search_name_page_size(args.numItems) });

		const items: Infer<typeof entry_validator>[] = [];
		for (const [index, place] of page.page.entries()) {
			if (index > 0 && files_pending_overlay_list_over_budget(await ctx.meta.getTransactionMetrics()))
				return Result({ _yay: { ...search_name_done, isDone: false, retrySmaller: true } });
			if (!place.ownerTreePath.startsWith(treePath) || place.ownerTreePath === treePath) continue;
			const decision = await db_stream_place_item(ctx, reader, place);
			if (decision && typeof decision === "object" && decision.item) items.push(decision.item);
		}

		return Result({
			_yay: {
				items,
				continueCursor: page.continueCursor,
				isDone: page.isDone,
				scanned: page.page.length,
				retrySmaller: false,
				tooDeep: false,
			},
		});
	},
});

export type files_visible_search_name_Result =
	typeof internal_search_name_saved extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

// `meta search` streams. `exists` and `eq` read the folder's range of a value index; `prefix` and
// `range` read a value range of the whole workspace. Pinned mounts keep only rows under their pin.

function metadata_match(
	doc: Pick<
		Doc<"files_pending_place_fields">,
		"docKind" | "fieldPath" | "valueKind" | "stringValue" | "numberValue" | "booleanValue"
	>,
	sourceKind: "committed" | "pending",
): Infer<typeof metadata_match_validator> {
	const base = {
		fieldPath: doc.fieldPath,
		metadataKind: doc.fieldPath.slice(0, doc.fieldPath.indexOf(".")),
		sourceKind,
	};
	if (doc.docKind === "field") return { ...base, valueKind: "none" };
	switch (doc.valueKind) {
		case "string":
			return { ...base, valueKind: "string", stringValue: doc.stringValue };
		case "boolean":
			return { ...base, valueKind: "boolean", booleanValue: doc.booleanValue };
		case "number":
		case "maybe_date":
			return { ...base, valueKind: doc.valueKind, numberValue: doc.numberValue };
		default:
			throw should_never_happen("metadataDoc.valueKind is not set", { fieldPath: doc.fieldPath });
	}
}

/**
 * Whether one metadata doc matches a plan, for docs read by proposal instead of by a plan's index.
 */
function metadata_plan_matches(
	plan: Infer<typeof files_metadata_search_plan_validator>,
	doc: Pick<Doc<"files_metadata_docs">, "docKind" | "valueKind" | "searchValue">,
) {
	switch (plan.op) {
		case "exists":
			return doc.docKind === "field";
		case "eq":
			return doc.docKind === "value" && doc.valueKind === typeof plan.value && doc.searchValue === plan.value;
		case "prefix":
			return (
				doc.docKind === "value" &&
				doc.valueKind === "string" &&
				typeof doc.searchValue === "string" &&
				doc.searchValue.startsWith(plan.value)
			);
		case "range": {
			if (doc.docKind !== "value" || doc.valueKind !== plan.valueKind || typeof doc.searchValue !== "number")
				return false;
			const value = doc.searchValue;
			return (
				(plan.gte == null || value >= plan.gte) &&
				(plan.gt == null || value > plan.gt) &&
				(plan.lte == null || value <= plan.lte) &&
				(plan.lt == null || value < plan.lt)
			);
		}
	}
}

/**
 * Whether the user's draft of a saved file has readable text. The file's frontmatter then comes from
 * the draft, not from the saved text, as in `files_search_db_create_reader`.
 */
function metadata_has_pending_text(proposal: Doc<"files_pending_updates"> | null) {
	return proposal !== null && !proposal.preparation && files_pending_update_has_pending_chunks(proposal);
}

/**
 * The index key of a metadata row after the equal fields, then `_creationTime` and `_id`.
 */
function metadata_index_key(
	plan: Infer<typeof files_metadata_search_plan_validator>,
	row: { stringValue?: string; numberValue?: number; _creationTime: number; _id: string },
	treePath: string,
): Value[] {
	if (plan.op === "prefix") return [row.stringValue!, treePath, row._creationTime, row._id];
	if (plan.op === "range") return [row.numberValue!, treePath, row._creationTime, row._id];
	return [treePath, row._creationTime, row._id];
}

function metadata_range(
	args: Infer<typeof stream_args> & { plan: Infer<typeof files_metadata_search_plan_validator> },
	treeField: string,
	treePath: string | null,
) {
	const { plan } = args;
	const valueField =
		plan.op === "prefix" || plan.op === "range"
			? treeField === "treePath"
				? "searchValue"
				: plan.op === "prefix"
					? "stringValue"
					: "numberValue"
			: null;
	const lower =
		plan.op === "prefix"
			? { key: [plan.value], inclusive: true }
			: plan.op === "range"
				? plan.gte != null
					? { key: [plan.gte], inclusive: true }
					: plan.gt != null
						? { key: [plan.gt], inclusive: false }
						: undefined
				: treePath !== null
					? { key: [treePath], inclusive: true }
					: undefined;
	const prefixEnd = plan.op === "prefix" ? string_prefix_upper_bound(plan.value) : null;
	const upper =
		plan.op === "prefix"
			? prefixEnd !== null
				? { key: [prefixEnd], inclusive: false }
				: undefined
			: plan.op === "range"
				? plan.lte != null
					? { key: [plan.lte], inclusive: true }
					: plan.lt != null
						? { key: [plan.lt], inclusive: false }
						: undefined
				: treePath !== null
					? { key: [path_tree_prefix_upper_bound(treePath)], inclusive: false }
					: undefined;
	return stream_range({
		...args,
		order: "asc",
		fields: [...(valueField ? [valueField] : []), treeField, "_creationTime", "_id"],
		lower,
		upper,
	});
}

/**
 * The user's place fields of one plan, under `treePath` when it is set.
 */
function db_stream_place_fields(
	ctx: QueryCtx,
	args: {
		tenant: { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> };
		visibilityUserId: Id<"users">;
		savedStream?: Infer<typeof files_saved_stream_validator>;
		plan: Infer<typeof files_metadata_search_plan_validator>;
		treePath: string | null;
		bounds?: ReturnType<typeof files_index_range_phases>[number];
	},
) {
	const { plan, treePath } = args;
	const fields = ctx.db.query("files_pending_place_fields");
	const upper = treePath === null ? null : path_tree_prefix_upper_bound(treePath);
	switch (plan.op) {
		case "exists":
			return fields.withIndex("by_org_ws_user_visible_docKind_field_tree", (q) => {
				const base = q
					.eq("organizationId", args.tenant.organizationId)
					.eq("workspaceId", args.tenant.workspaceId)
					.eq("userId", args.visibilityUserId)
					.eq("moveView.cohortId", stream_move_view(args)?.cohortId)
					.eq("moveView.view", stream_move_view(args)?.view)
					.eq("isVisible", true)
					.eq("docKind", "field")
					.eq("fieldPath", plan.fieldPath);
				if (args.bounds) return files_index_range_apply(base, args.bounds);
				return treePath === null ? base : base.gte("ownerTreePath", treePath).lt("ownerTreePath", upper!);
			});

		case "eq": {
			const value = plan.value;
			if (typeof value === "string")
				return fields.withIndex("by_org_ws_user_visible_docKind_field_string_tree", (q) => {
					const base = q
						.eq("organizationId", args.tenant.organizationId)
						.eq("workspaceId", args.tenant.workspaceId)
						.eq("userId", args.visibilityUserId)
						.eq("moveView.cohortId", stream_move_view(args)?.cohortId)
						.eq("moveView.view", stream_move_view(args)?.view)
						.eq("isVisible", true)
						.eq("docKind", "value")
						.eq("fieldPath", plan.fieldPath)
						.eq("valueKind", "string")
						.eq("stringValue", value);
					if (args.bounds) return files_index_range_apply(base, args.bounds);
					return treePath === null ? base : base.gte("ownerTreePath", treePath).lt("ownerTreePath", upper!);
				});
			if (typeof value === "number")
				return fields.withIndex("by_org_ws_user_visible_docKind_field_number_tree", (q) => {
					const base = q
						.eq("organizationId", args.tenant.organizationId)
						.eq("workspaceId", args.tenant.workspaceId)
						.eq("userId", args.visibilityUserId)
						.eq("moveView.cohortId", stream_move_view(args)?.cohortId)
						.eq("moveView.view", stream_move_view(args)?.view)
						.eq("isVisible", true)
						.eq("docKind", "value")
						.eq("fieldPath", plan.fieldPath)
						.eq("valueKind", "number")
						.eq("numberValue", value);
					if (args.bounds) return files_index_range_apply(base, args.bounds);
					return treePath === null ? base : base.gte("ownerTreePath", treePath).lt("ownerTreePath", upper!);
				});
			return fields.withIndex("by_org_ws_user_visible_docKind_field_boolean_tree", (q) => {
				const base = q
					.eq("organizationId", args.tenant.organizationId)
					.eq("workspaceId", args.tenant.workspaceId)
					.eq("userId", args.visibilityUserId)
					.eq("moveView.cohortId", stream_move_view(args)?.cohortId)
					.eq("moveView.view", stream_move_view(args)?.view)
					.eq("isVisible", true)
					.eq("docKind", "value")
					.eq("fieldPath", plan.fieldPath)
					.eq("valueKind", "boolean")
					.eq("booleanValue", value);
				if (args.bounds) return files_index_range_apply(base, args.bounds);
				return treePath === null ? base : base.gte("ownerTreePath", treePath).lt("ownerTreePath", upper!);
			});
		}

		case "prefix":
			return fields.withIndex("by_org_ws_user_visible_docKind_field_string_tree", (q) => {
				const base = q
					.eq("organizationId", args.tenant.organizationId)
					.eq("workspaceId", args.tenant.workspaceId)
					.eq("userId", args.visibilityUserId)
					.eq("moveView.cohortId", stream_move_view(args)?.cohortId)
					.eq("moveView.view", stream_move_view(args)?.view)
					.eq("isVisible", true)
					.eq("docKind", "value")
					.eq("fieldPath", plan.fieldPath)
					.eq("valueKind", "string");
				if (args.bounds) return files_index_range_apply(base, args.bounds);
				const upperBound = string_prefix_upper_bound(plan.value);
				return upperBound === null
					? base.gte("stringValue", plan.value)
					: base.gte("stringValue", plan.value).lt("stringValue", upperBound);
			});

		case "range":
			// maybe_date docs keep their epoch milliseconds in numberValue, apart by valueKind.
			return fields.withIndex("by_org_ws_user_visible_docKind_field_number_tree", (q) => {
				const base = q
					.eq("organizationId", args.tenant.organizationId)
					.eq("workspaceId", args.tenant.workspaceId)
					.eq("userId", args.visibilityUserId)
					.eq("moveView.cohortId", stream_move_view(args)?.cohortId)
					.eq("moveView.view", stream_move_view(args)?.view)
					.eq("isVisible", true)
					.eq("docKind", "value")
					.eq("fieldPath", plan.fieldPath)
					.eq("valueKind", plan.valueKind);
				if (args.bounds) return files_index_range_apply(base, args.bounds);
				if (plan.gte != null) {
					const lower = base.gte("numberValue", plan.gte);
					if (plan.lte != null) return lower.lte("numberValue", plan.lte);
					if (plan.lt != null) return lower.lt("numberValue", plan.lt);
					return lower;
				}
				if (plan.gt != null) {
					const lower = base.gt("numberValue", plan.gt);
					if (plan.lte != null) return lower.lte("numberValue", plan.lte);
					if (plan.lt != null) return lower.lt("numberValue", plan.lt);
					return lower;
				}
				if (plan.lte != null) return base.lte("numberValue", plan.lte);
				if (plan.lt != null) return base.lt("numberValue", plan.lt);
				return base;
			});
	}
}

/**
 * Whether a metadata search reads every private space in one range: the organization owner, or a
 * volume or the codebase, which have no private spaces.
 */
async function db_reads_every_area(ctx: QueryCtx, args: StreamOpenArgs) {
	if (
		files_db_resolve_scope(ctx, args.workspaceId).kind === "volume" ||
		organizations_is_global_organization_id(args.organizationId)
	)
		return true;
	if (args.subject.kind !== "user") return false;
	const organizationId = ctx.db.normalizeId("organizations", String(args.organizationId));
	const organization = organizationId ? await ctx.db.get("organizations", organizationId) : null;
	return organization?.ownerUserId === args.subject.userId;
}

/**
 * Committed metadata rows of saved nodes, or with `movedIn` the rows under one saved folder the user
 * moved into the listing folder by a draft (`exists` and `eq` only: `prefix` and `range` read the
 * whole workspace, so they already meet those rows).
 *
 * `exists` and `eq` read one walk frame (`frame`, `server/files-tree-walk.ts`): one space in
 * the frame's range, so no doc under a locked folder is read. `prefix` and `range` keep value order,
 * which cannot merge many areas: a member reads the open area only, the owner every area.
 *
 * Under the overlay every row reads the user's hide and resolves the user's path with the reader,
 * like `find -mmin`. A saved row shows its committed metadata, also while the user has a
 * content edit on it; drafts come from place fields.
 */
export const internal_search_metadata_saved = internalQuery({
	args: {
		...stream_args.fields,
		indexStream: v.optional(files_index_stream_validator),
		plan: files_metadata_search_plan_validator,
		movedIn: v.optional(moved_in_validator),
		frame: v.optional(files_tree_walk_frame_validator),
		/**
		 * Refuse a caller who cannot open the workspace root. The public `/api/v1/files/query` route,
		 * the UI search box and Bash `meta search` set it for `prefix` and `range`.
		 */
		requireRoot: v.optional(v.boolean()),
	},
	returns: stream_result,
	handler: async (ctx, args) => {
		// Leave the reader most of the read budget, like `find -mmin`.
		const opened = await db_stream_open(ctx, { ...args, readLimit: 2_000 });
		if (opened._nay) return opened;
		if (!opened._yay) return stream_done(null);
		// `prefix` and `range` read the open area by value and drop the rows the caller cannot open. For a
		// caller who can open the root, every row of the open area is readable, so nothing is dropped.
		// For any other caller the page size and the cursor could hint at files they cannot open. So
		// check the root here, in the same transaction as the read.
		if (
			args.requireRoot &&
			(opened._yay.root.parent.kind !== "root" || (await db_stream_root_locked(ctx, args, opened._yay)))
		)
			return Result({ _nay: { name: "permission_denied", message: "Permission denied" } });
		const { reader, root } = opened._yay;
		const { plan } = args;
		const index = await files_saved_index_db_get_stream(ctx.db, args, args.indexStream ?? args.savedStream);
		const byTree = plan.op === "exists" || plan.op === "eq";

		// A private Move or its permissions can change between opening the walk and reading this range.
		let rangeFolder = root.savedNode;
		if (args.movedIn) {
			if (!byTree) return stream_done(root.parent);
			const subtree = await db_stream_subtree_range(ctx, args, opened._yay);
			if (!subtree) return stream_done(root.parent);
			rangeFolder = subtree.node;
		} else if (byTree && root.parent.kind === "private") return stream_done(root.parent);

		const under = args.movedIn ? args.movedIn.ownerTreePath : opened._yay.treePath;
		const savedTreePath = rangeFolder?.treePath ?? "/";
		if (args.frame) {
			const checker = access_control_create_file_checker(ctx, args);
			await files_tree_walk_check_frame(
				{
					get_node: (id) => files_saved_placement_db_get_node(ctx.db, id),
					can: reader ? reader.canRead : (node) => checker.can(node, "content.read"),
					start: { treePath: savedTreePath, scopeNodeId: rangeFolder?.restrictedScopeNodeId ?? null },
				},
				args.frame,
			);
		}
		// The shared cursor uses the owner's path. This native range uses the saved path.
		let seek = args.seek;
		if (byTree && seek?.key.length && typeof seek.key[0] === "string") {
			const key = seek.key[0];
			if (compareValues(key, path_tree_prefix_upper_bound(under)) >= 0) return stream_done(root.parent);
			seek = key.startsWith(under)
				? { ...seek, key: [savedTreePath + key.slice(under.length), ...seek.key.slice(1)] }
				: { key: [], inclusive: false };
		}
		if (byTree !== (args.frame !== undefined))
			throw should_never_happen("Metadata exists and eq read walk frames only", { op: plan.op });
		const frameRange = args.frame ? files_tree_walk_phase(args.frame, ["_creationTime", "_id"]) : null;
		if (frameRange && !frameRange.bounds) return stream_done(root.parent);
		const everyArea = !args.frame && (await db_reads_every_area(ctx, args));
		const range = args.frame ? null : metadata_range({ ...args, seek }, "treePath", null);
		if (!args.frame && !range) return stream_done(root.parent);
		const nativePage = await files_metadata_db_query_saved_plan(ctx, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			plan,
			moveView: index.tag,
			scopeNodeId: everyArea ? undefined : (args.frame?.scopeNodeId ?? null),
			bounds: frameRange?.bounds ?? range!.bounds,
		}).paginate(
			frameRange
				? { cursor: null, numItems: stream_page_size(args.numItems) }
				: (range?.pagination ?? { cursor: args.position.cursor, numItems: stream_page_size(args.numItems) }),
		);
		const page = range ? range.finish(nativePage) : nativePage;

		const indexKey = (doc: Doc<"files_metadata_docs">) =>
			metadata_index_key(plan, { ...doc, ...files_metadata_typed_fields(doc) }, doc.treePath);
		// Rows under the listing folder in saved space come from the main stream, not a moved-in one.
		const listingFolder = args.movedIn ? root.savedNode : null;
		// In a moved-in folder, a row must sit at its saved path inside that folder. A row under a
		// folder the user moved or renamed again comes from that folder's own stream.
		const movedFolder = args.movedIn ? rangeFolder : null;
		// `exists` and `eq` merge by the user's path, like the place stream and `ls -R`. A moved-in folder
		// keyed by its saved path sorts outside the listing, so its stream would stay open to the end
		// and many of them would overflow the cursor.
		const mergeKey = (doc: Doc<"files_metadata_docs">) =>
			byTree
				? metadata_index_key(
						plan,
						{ ...doc, ...files_metadata_typed_fields(doc) },
						under + doc.treePath.slice(savedTreePath.length),
					)
				: indexKey(doc);
		return await db_stream_decide(ctx, {
			root: root.parent,
			requireComplete: args.requireComplete,
			order: "asc",
			position: args.position,
			page,
			rows: stream_rows_after({ page: page.page, lastKey: args.position.lastKey, order: "asc", indexKey }),
			cut: false,
			indexKey,
			mergeKey,
			...(frameRange ? { frontierKey: indexKey, phaseCount: frameRange.phaseCount } : {}),
			decide: async (doc) => {
				if (doc.sourceKind !== "committed") return null;
				const node = await files_saved_placement_db_get_node(ctx.db, doc.fileNodeId);
				if (!node || node.archiveOperationId !== null) return null;
				const match = metadata_match({ ...doc, ...files_metadata_typed_fields(doc) }, "committed");
				if (!reader) {
					if (byTree && !`${node.path}/`.startsWith(under)) return null;
					const readable = await access_control_db_filter_readable_file_nodes(ctx, {
						organizationId: args.organizationId,
						workspaceId: args.workspaceId,
						subject: args.subject,
						nodes: [node],
					});
					// Every row of a readable area is readable. Only a row a scope job has not reached yet can
					// fail here; the job ends this soon, so it hides only rows that were open seconds ago.
					if (readable.length === 0) return null;
					return { ...(await db_stream_saved_item(ctx, { node, path: node.path, overlayUserId: null })), match };
				}
				if (listingFolder && doc.treePath.startsWith(listingFolder.treePath)) return null;
				const hide = await db_stream_is_hidden(ctx, {
					savedNodeId: node._id,
					userId: args.visibilityUserId,
					view: opened._yay.saved.view,
				});
				if (hide) return null;
				const resolved = await reader.resolve({ kind: "saved", id: node._id });
				if (reader.exhausted) return "stop";
				// A draft can move a row out of the folder.
				if (resolved?.entry.kind !== "saved" || (byTree && !`${resolved.entry.path}/`.startsWith(under))) return null;
				if (movedFolder && `${resolved.entry.path}/` !== under + `${node.path}/`.slice(movedFolder.treePath.length))
					return null;
				// Only a row a scope job has not reached yet, or a draft move, fails here (see above).
				if (!(await reader.canRead(resolved.accessNode))) return null;
				if (doc.fieldPath.startsWith("frontmatter.")) {
					const sourceProposal = await ctx.db
						.query("files_pending_updates")
						.withIndex("by_user_target", (q) =>
							q.eq("userId", args.visibilityUserId).eq("target.kind", "saved").eq("target.id", node._id),
						)
						.unique();
					const proposal = sourceProposal
						? await files_saved_placement_db_get_proposal(ctx.db, sourceProposal._id)
						: null;
					// The pending stream shows the frontmatter of the user's text draft instead.
					if (metadata_has_pending_text(proposal)) return null;
				}
				const decision = await db_stream_saved_item(ctx, {
					node,
					path: resolved.entry.path,
					overlayUserId: args.visibilityUserId,
				});
				return { ...decision, match };
			},
		});
	},
});

/**
 * Frontmatter of the user's text drafts of saved files. Frontmatter follows the text, so while a
 * draft's text is ready its pending docs stand in for the committed ones. Reads the user's
 * proposals on saved files, so its cost is the user's own drafts; the folder is checked per row.
 * Pending `metadata.*` docs belong to private drafts only, which place fields cover.
 */
export const internal_search_metadata_pending = internalQuery({
	args: { ...stream_args.fields, plan: files_metadata_search_plan_validator },
	returns: stream_result,
	handler: async (ctx, args) => {
		// Leave the reader most of the read budget, like `find -mmin`.
		const opened = await db_stream_open(ctx, { ...args, readLimit: 2_000 });
		if (opened._nay) return opened;
		if (!opened._yay) return stream_done(null);
		const { reader, tenant, root, treePath } = opened._yay;
		const { plan } = args;
		if (!reader || !tenant || !plan.fieldPath.startsWith("frontmatter.")) return stream_done(root.parent);

		const page = await ctx.db
			.query("files_pending_updates")
			.withIndex("by_user_target", (q) => q.eq("userId", args.visibilityUserId).eq("target.kind", "saved"))
			.paginate({ cursor: args.position.cursor, numItems: stream_page_size(args.numItems) });
		const indexKey = (proposal: Doc<"files_pending_updates">) => [
			proposal.target.id,
			proposal._creationTime,
			proposal._id,
		];
		return await db_stream_decide(ctx, {
			root: root.parent,
			requireComplete: args.requireComplete,
			order: "asc",
			position: args.position,
			page,
			rows: stream_rows_after({ page: page.page, lastKey: args.position.lastKey, order: "asc", indexKey }),
			cut: false,
			indexKey,
			mergeKey: indexKey,
			decide: async (sourceProposal) => {
				const proposal = await files_saved_placement_db_get_proposal(ctx.db, sourceProposal._id);
				if (
					!proposal ||
					proposal.target.kind !== "saved" ||
					proposal.organizationId !== tenant.organizationId ||
					proposal.workspaceId !== tenant.workspaceId
				)
					return null;
				const node = await files_saved_placement_db_get_node(ctx.db, proposal.target.id);
				if (!node || node.archiveOperationId !== null || !metadata_has_pending_text(proposal)) return null;
				const tags = [
					undefined,
					...(opened._yay.saved.view.cohortId
						? [
								{
									cohortId: opened._yay.saved.view.cohortId,
									view: opened._yay.saved.view.view!,
								},
							]
						: []),
				];
				const docs = (
					await Promise.all(
						tags.map((tag) =>
							ctx.db
								.query("files_pending_metadata_docs")
								.withIndex("by_pendingUpdate_fieldPath", (q) =>
									q
										.eq("pendingUpdateId", proposal._id)
										.eq("moveView.cohortId", tag?.cohortId)
										.eq("moveView.view", tag?.view)
										.eq("fieldPath", plan.fieldPath),
								)
								.collect(),
						),
					)
				).flat();
				const doc = docs.find(
					(pending) =>
						pending.sourceKind === "pending" &&
						pending.proposalRevision === files_pending_update_index_revision(proposal) &&
						metadata_plan_matches(plan, pending),
				);
				if (!doc) return null;
				const resolved = await reader.resolve({ kind: "saved", id: node._id });
				if (reader.exhausted) return "stop";
				if (resolved?.entry.kind !== "saved" || !`${resolved.entry.path}/`.startsWith(treePath)) return null;
				if (!(await reader.canRead(resolved.accessNode))) return "denied";
				const decision = await db_stream_saved_item(ctx, {
					node,
					path: resolved.entry.path,
					overlayUserId: args.visibilityUserId,
				});
				return { ...decision, match: metadata_match({ ...doc, ...files_metadata_typed_fields(doc) }, "pending") };
			},
		});
	},
});

/**
 * The user's place fields: metadata of drafts at their place. A field doc copies its place, and the
 * fields jobs can lag, so only the place's published copy with its current `fieldsVersion` is used.
 * Access is checked on every row, like other place streams.
 */
export const internal_search_metadata_places = internalQuery({
	args: { ...stream_args.fields, plan: files_metadata_search_plan_validator },
	returns: stream_result,
	handler: async (ctx, args) => {
		const opened = await db_stream_open(ctx, args);
		if (opened._nay) return opened;
		if (!opened._yay) return stream_done(null);
		const { reader, tenant, root, treePath } = opened._yay;
		if (!reader || !tenant) return stream_done(root.parent);
		const { plan } = args;
		const byTree = plan.op === "exists" || plan.op === "eq";

		const range = args.seek ? metadata_range(args, "ownerTreePath", byTree ? treePath : null) : null;
		if (args.seek && !range) return stream_done(root.parent);
		const nativePage = await db_stream_place_fields(ctx, {
			savedStream: args.savedStream,
			tenant,
			visibilityUserId: args.visibilityUserId,
			plan,
			treePath: byTree ? treePath : null,
			bounds: range?.bounds,
		}).paginate(range?.pagination ?? { cursor: args.position.cursor, numItems: stream_page_size(args.numItems) });
		const page = range ? range.finish(nativePage) : nativePage;

		const indexKey = (field: Doc<"files_pending_place_fields">) => metadata_index_key(plan, field, field.ownerTreePath);
		return await db_stream_decide(ctx, {
			root: root.parent,
			requireComplete: args.requireComplete,
			order: "asc",
			position: args.position,
			page,
			rows: stream_rows_after({ page: page.page, lastKey: args.position.lastKey, order: "asc", indexKey }),
			cut: false,
			indexKey,
			mergeKey: indexKey,
			decide: async (field) => {
				if (byTree && !field.ownerTreePath.startsWith(treePath)) return null;
				const place = await ctx.db.get("files_pending_places", field.placeId);
				if (
					!place?.isVisible ||
					place.fieldsVersion !== field.fieldsVersion ||
					place.fieldsRefreshId !== field.fieldsRefreshId ||
					place.ownerTreePath !== field.ownerTreePath ||
					place.accessNodeId !== field.accessNodeId
				)
					return null;
				const decision = await db_stream_place_item(ctx, reader, place);
				if (!decision || typeof decision === "string") return decision;
				// A moved saved file's fields copy its committed docs. Its frontmatter comes from the
				// pending stream when the user has a ready text draft.
				if (place.target.kind === "saved" && field.fieldPath.startsWith("frontmatter.")) {
					const node = await files_saved_placement_db_get_node(ctx.db, place.target.id);
					const proposal = await files_saved_placement_db_get_proposal(ctx.db, place.pendingUpdateId);
					if (node && metadata_has_pending_text(proposal)) return null;
				}
				return {
					item: decision.item,
					match: metadata_match(field, place.target.kind === "saved" ? "committed" : "pending"),
				};
			},
		});
	},
});

export const get_path = query({
	args: { membershipId: v.id("organizations_workspaces_users"), target: files_pending_target_validator },
	returns: v.union(v.string(), v.null()),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) throw convex_error({ message: "Unauthenticated" });
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) return null;
		const reader = await files_visible_db_create_reader(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			userId: userAuth.id,
		});
		const entry = await reader.resolveTarget(args.target);
		if (reader.exhausted) throw convex_error({ message: "This path needs too many reads. Use a shorter folder path." });
		return entry?.path ?? null;
	},
});

/**
 * The children of one of the caller's draft (private) folders, for the draft folder view: one page
 * of the caller's `files_pending_places` in this folder, in raw name order with folders mixed in.
 * Rows are private nodes and saved nodes the caller's drafts move here.
 *
 * Each row checks access on its `accessNodeId`. A row the caller cannot read any more is left out,
 * so a page can be short.
 */
export const list_private_folder_children = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		folderId: v.id("files_pending_nodes"),
		paginationOpts: paginationOptsValidator,
		savedStream: v.optional(files_saved_stream_validator),
	},
	returns: paginationResultValidator(
		v.object({
			target: files_pending_target_validator,
			name: v.string(),
			kind: doc(app_convex_schema, "files_pending_places").fields.kind,
			preparing: v.boolean(),
			placeCreationTime: v.number(),
			placeId: v.id("files_pending_places"),
		}),
	),
	handler: async (ctx, args) => {
		const refused = { page: [], isDone: true, continueCursor: "" };

		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) throw convex_error({ message: "Unauthenticated" });
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) return refused;
		await files_saved_stream_db_create(ctx.db, membership, args.savedStream);
		const tag = args.savedStream?.kind === "cohort" ? args.savedStream : undefined;

		const folder = await ctx.db.get("files_pending_nodes", args.folderId);
		if (
			!folder ||
			folder.userId !== userAuth.id ||
			folder.organizationId !== membership.organizationId ||
			folder.workspaceId !== membership.workspaceId ||
			folder.state !== "active" ||
			folder.kind !== "folder"
		)
			return refused;

		const reader = await files_visible_db_create_reader(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			userId: userAuth.id,
		});
		if (!reader.active) return refused;

		const result = await ctx.db
			.query("files_pending_places")
			.withIndex("by_org_ws_user_visible_parent_name", (q) =>
				q
					.eq("organizationId", membership.organizationId)
					.eq("workspaceId", membership.workspaceId)
					.eq("userId", userAuth.id)
					.eq("moveView.cohortId", tag?.cohortId)
					.eq("moveView.view", tag?.view)
					.eq("isVisible", true)
					.eq("parent.kind", "private")
					.eq("parent.id", args.folderId),
			)
			.paginate({
				...args.paginationOpts,
				numItems: Math.min(args.paginationOpts.numItems, PRIVATE_FOLDER_PAGE_MAX_ITEMS),
			});

		// Split before any per-row read, like `files_tree_db_page_needs_split` in `files_tree_db.ts`: a reactive
		// rerun has no row cap, so a page can grow far past `numItems`.
		if (result.splitCursor && (result.page.length > PRIVATE_FOLDER_PAGE_MAX_ITEMS || result.pageStatus)) {
			return {
				page: [],
				isDone: result.isDone,
				continueCursor: result.continueCursor,
				splitCursor: result.splitCursor,
				pageStatus: "SplitRequired" as const,
			};
		}

		const rows = await Promise.all(
			result.page.map(async (place) => {
				// A null `accessNodeId` is a private node at the root: the workspace scope decides. An archived
				// access node hides the row, like the old reader: the overlay jobs that fix the place can
				// lag after an archive.
				const accessNode = place.accessNodeId
					? await files_saved_placement_db_get_node(ctx.db, place.accessNodeId)
					: null;
				if (
					(place.accessNodeId !== null && (!accessNode || accessNode.archiveOperationId !== null)) ||
					!(await reader.canRead(accessNode))
				)
					return null;
				if ((await db_place_destinations_readable(ctx, reader, place)) !== true) return null;

				const proposal =
					place.target.kind === "private"
						? await files_saved_placement_db_get_proposal(ctx.db, place.pendingUpdateId)
						: null;
				return {
					target: place.target,
					name: place.name,
					kind: place.kind,
					preparing: place.target.kind === "private" && files_visible_is_preparing(proposal),
					placeCreationTime: place._creationTime,
					placeId: place._id,
				};
			}),
		);
		return { ...result, page: rows.filter((row) => row !== null) };
	},
});

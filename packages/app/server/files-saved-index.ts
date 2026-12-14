import type { Doc, Id } from "../convex/_generated/dataModel.js";
import type { QueryCtx } from "../convex/_generated/server.js";
import type { PaginationOptions } from "convex/server";
import { files_saved_view_key, type files_IndexDirectoryView, type files_IndexStream } from "../shared/files.ts";
import { should_never_happen } from "../shared/shared-utils.ts";
import { convex_invalid_cursor_error } from "./convex-utils.ts";
import type { files_tree_db_FileChecker } from "../convex/files_tree_db.ts";

export type files_saved_index_ViewTag = {
	cohortId: Id<"files_move_cohorts"> | Id<"files_index_runs">;
	view: "before" | "after";
};

/**
 * Scope jobs wait until this file's index docs stop changing views.
 */
export async function files_saved_index_db_is_publishing(db: QueryCtx["db"], nodeId: Id<"files_nodes">) {
	const state = await db
		.query("files_index_states")
		.withIndex("by_fileNode", (q) => q.eq("fileNodeId", nodeId))
		.unique();
	const run = state?.activeRunId ? await db.get("files_index_runs", state.activeRunId) : null;
	return run?.admitted ?? false;
}

/**
 * Source reads and tree rows keep their separate Move-only view.
 */
export async function files_saved_index_db_get_view(
	db: QueryCtx["db"],
	args: Pick<Doc<"files_nodes">, "organizationId" | "workspaceId">,
) {
	const organizationId = db.normalizeId("organizations", args.organizationId);
	const workspaceId = db.normalizeId("organizations_workspaces", args.workspaceId);
	const slot =
		organizationId && workspaceId
			? await db
					.query("files_move_workspace_slots")
					.withIndex("by_workspace", (q) => q.eq("organizationId", organizationId).eq("workspaceId", workspaceId))
					.unique()
			: null;
	if (slot && "indexRunId" in slot) {
		const indexSlot = slot as Extract<Doc<"files_move_workspace_slots">, { indexRunId: Id<"files_index_runs"> }>;
		return {
			cohortId: indexSlot.indexRunId,
			view: indexSlot.visibleView,
			generation: files_saved_view_key(indexSlot.indexRunId, indexSlot.visibleView, indexSlot.migrationDirection),
			migrationDirection: indexSlot.migrationDirection,
		};
	}
	if (slot?.cohortId)
		return {
			cohortId: slot.cohortId,
			view: slot.visibleView,
			generation: files_saved_view_key(slot.cohortId, slot.visibleView, slot.migrationDirection),
			migrationDirection: slot.migrationDirection,
		};
	return { cohortId: null, view: null, generation: 0 as const, migrationDirection: null };
}

/**
 * The saved index view of one folder's field range, for one reader. The range is the open files of
 * one field in one folder, whatever the value. Custom fields list files only.
 *
 * A save or a Move elsewhere in the workspace takes the workspace slot, but it tags no doc of this
 * range. Then reading the tagged source adds nothing, so the read needs no tag, and the view stays
 * idle. The first doc tagged into the range and the last doc untagged out of it change this view,
 * so a reader that compares it before and after a round reads that round again.
 *
 * An index run tags the docs of one file. They count only while the reader can open that file in
 * this folder. Otherwise the page leaves the file out anyway, and its save must not change the view.
 * A Move tags many files, so its docs count without this check.
 */
export async function files_saved_index_db_get_range_view(
	ctx: QueryCtx,
	args: {
		tenant: Pick<Doc<"files_nodes">, "organizationId" | "workspaceId">;
		checker: files_tree_db_FileChecker;
		field: string;
		parentId: Doc<"files_nodes">["parentId"];
	},
) {
	const idle = { cohortId: null, view: null, generation: 0 as const, migrationDirection: null };
	const view = await files_saved_index_db_get_view(ctx.db, args.tenant);
	if (view.cohortId === null || view.view === null) return view;

	const tagged = await ctx.db
		.query("files_metadata_docs")
		.withIndex("by_org_ws_source_archive_docKind_field_parent_restricted_sort", (q) =>
			q
				.eq("organizationId", args.tenant.organizationId)
				.eq("workspaceId", args.tenant.workspaceId)
				.eq("sourceKind", "committed")
				.eq("moveView.cohortId", view.cohortId)
				.eq("moveView.view", view.view)
				.eq("archiveOperationId", undefined)
				.eq("docKind", "field")
				.eq("fieldPath", args.field)
				.eq("parentId", args.parentId)
				.eq("isRestrictedScopeRoot", false)
				.eq("nodeKind", "file"),
		)
		.first();
	// The range already fixes `sourceKind`. The check only narrows `fileNodeId` to a node id.
	if (!tagged || tagged.sourceKind !== "committed") return idle;

	// An index run holds the slot alone, so no Move changes placements now, and the node doc is the live
	// placement. One run owns one file, so the first tagged doc names it.
	if (ctx.db.normalizeId("files_index_runs", view.cohortId)) {
		const node = await ctx.db.get("files_nodes", tagged.fileNodeId);
		if (
			!node ||
			node.archiveOperationId !== null ||
			node.parentId !== args.parentId ||
			node.isRestrictedScopeRoot ||
			!(await args.checker.can(node, "content.read"))
		)
			return idle;
	}
	return view;
}

/**
 * Pin each native index range to the complete selected version.
 */
export async function files_saved_index_db_get_stream(
	db: QueryCtx["db"],
	scope: Pick<Doc<"files_nodes">, "organizationId" | "workspaceId">,
	source?: files_IndexStream,
) {
	const view = await files_saved_index_db_get_view(db, scope);
	if (!source && view.cohortId !== null) throw should_never_happen("A saved index read has no selected view", scope);
	return pin_stream(view, source);
}

/**
 * Pin one source of one folder's field range to the range view.
 */
export async function files_saved_index_db_get_range_stream(
	ctx: QueryCtx,
	args: Parameters<typeof files_saved_index_db_get_range_view>[1] & { source: files_IndexStream },
) {
	return pin_stream(await files_saved_index_db_get_range_view(ctx, args), args.source);
}

function pin_stream(
	view: Awaited<ReturnType<typeof files_saved_index_db_get_view>>,
	source: files_IndexStream | undefined,
) {
	if (
		source &&
		(source.generation !== view.generation ||
			(source.kind === "cohort" && (source.cohortId !== view.cohortId || source.view !== view.view)))
	)
		throw convex_invalid_cursor_error("The saved index view changed.", "saved_index_view_changed");
	return { tag: source?.kind === "cohort" ? { cohortId: source.cohortId, view: source.view } : undefined, view };
}

/**
 * The view of one folder table field pager: the range view of this folder's file range for one field.
 *
 * Only the cohort source depends on the view. The normal source is the same index range in every
 * view, so its native cursor stays valid when the view changes, and only a cohort page with a
 * cursor checks `pageView`. The browser renders every page from one database state, so a normal
 * page and a cohort page it merges always read the same view. The normal pager still reports the
 * view, so the browser can tell when both pagers of a pair caught up.
 */
export async function files_saved_index_db_get_range_directory(
	ctx: QueryCtx,
	args: Parameters<typeof files_saved_index_db_get_range_view>[1] & {
		stream: "normal" | "cohort";
		pageView?: files_IndexDirectoryView;
		paginationOpts: PaginationOptions;
	},
) {
	const view = await files_saved_index_db_get_range_view(ctx, args);
	const directoryView: files_IndexDirectoryView =
		view.cohortId && view.view ? { cohortId: view.cohortId, view: view.view } : null;
	if (
		args.stream === "cohort" &&
		(args.paginationOpts.cursor !== null || args.paginationOpts.endCursor != null) &&
		(args.pageView === undefined ||
			args.pageView?.cohortId !== directoryView?.cohortId ||
			args.pageView?.view !== directoryView?.view)
	)
		throw convex_invalid_cursor_error("The saved index view changed.", "saved_index_view_changed");
	return {
		directoryView,
		tag: args.stream === "cohort" ? (directoryView ?? undefined) : undefined,
		empty: args.stream === "cohort" && directoryView === null,
	};
}

export function files_saved_index_check_table_field_source(
	metadataDoc: Doc<"files_metadata_docs">,
	fileNode: Doc<"files_nodes">,
): asserts metadataDoc is Extract<Doc<"files_metadata_docs">, { sourceKind: "committed" }> {
	const valid =
		metadataDoc.organizationId === fileNode.organizationId &&
		metadataDoc.workspaceId === fileNode.workspaceId &&
		metadataDoc.archiveOperationId === undefined &&
		metadataDoc.sourceKind === "committed" &&
		metadataDoc.fileNodeId === fileNode._id;
	if (!valid) {
		const errorMessage = "metadataDoc source is mismatched";
		const errorData = { metadataDocId: metadataDoc._id, fileNodeId: fileNode._id };
		console.error(errorMessage, errorData);
		throw should_never_happen(errorMessage, errorData);
	}
}

/**
 * Read one folder table field from the complete selected index.
 * The range holds only this key's field doc and its value docs.
 *
 * `selected` is `files_saved_index_db_get_view` of the file's workspace. Read it once per query and
 * pass it to every field read. A query sees one snapshot, so the view is the same for every file and
 * field, and reading it again per field can pass the Convex limit of 4,096 index reads.
 */
export async function files_saved_index_db_get_table_field(
	ctx: QueryCtx,
	args: {
		fileNode: Doc<"files_nodes">;
		field: string;
		selected: Awaited<ReturnType<typeof files_saved_index_db_get_view>>;
	},
) {
	const { selected } = args;
	const views =
		selected.cohortId && selected.view
			? [undefined, { cohortId: selected.cohortId, view: selected.view }]
			: [undefined];
	const candidates = await Promise.all(
		views.map((moveView) =>
			ctx.db
				.query("files_metadata_docs")
				.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
					q
						.eq("organizationId", args.fileNode.organizationId)
						.eq("workspaceId", args.fileNode.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", args.fileNode._id)
						.eq("moveView.cohortId", moveView?.cohortId)
						.eq("moveView.view", moveView?.view)
						.eq("fieldPath", args.field),
				)
				.filter((q) => q.eq(q.field("docKind"), "field"))
				.first(),
		),
	);
	// Staging and cleanup move each bounded field between these two exact ranges.
	const metadataDoc = candidates.find((candidate) => candidate !== null);
	if (!metadataDoc) return null;
	// Restore keeps the old archive id until the saved scope job reaches this doc.
	if (
		metadataDoc.archiveOperationId !== undefined &&
		(await ctx.db
			.query("files_pending_overlay_jobs")
			.withIndex("by_kind_key", (q) => q.eq("kind", "saved_scope").eq("key", args.fileNode._id))
			.unique()) !== null
	)
		return null;
	files_saved_index_check_table_field_source(metadataDoc, args.fileNode);
	return metadataDoc;
}

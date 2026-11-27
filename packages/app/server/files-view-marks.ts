import { getDocumentSize } from "convex/values";
import type { Doc, Id, TableNames } from "../convex/_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "../convex/_generated/server.js";
import { should_never_happen } from "../shared/shared-utils.ts";

type Mark = Doc<"files_view_marks">;
type Tag = Pick<Mark, "cohortId" | "view">;
export type files_ViewMarkTable = Mark["rowTable"];

export function files_view_marks_is_table(table: TableNames): table is files_ViewMarkTable {
	return table === "files_metadata_docs" || table === "files_plain_text_chunks" || table === "files_text_chunks";
}

export function files_view_marks_db_range(
	db: QueryCtx["db"],
	rowTable: files_ViewMarkTable,
	cohortId: Mark["cohortId"],
	view?: Mark["view"],
) {
	return db.query("files_view_marks").withIndex("by_cohort_table", (q) => {
		const source = q.eq("cohortId", cohortId).eq("rowTable", rowTable);
		return view === undefined ? source : source.eq("view", view);
	});
}

/** The caller clears every returned mark. Each next page starts at the first remaining mark. */
export async function files_view_marks_db_drain_page<T extends files_ViewMarkTable>(
	db: QueryCtx["db"],
	table: T,
	cohortId: Mark["cohortId"],
	view: Mark["view"] | undefined,
	numItems: number,
	maximumBytesRead: number,
) {
	const marks = await files_view_marks_db_range(db, table, cohortId, view).paginate({ cursor: null, numItems });
	const page: Doc<T>[] = [];
	let bytes = 0;
	for (const mark of marks.page) {
		const row = await db.get(table, mark.rowId as Id<T>);
		if (!row || row.moveView?.cohortId !== cohortId || row.moveView.view !== mark.view)
			throw should_never_happen("View mark lost its source", { markId: mark._id, table });
		page.push(row);
		// The small mark cannot tell us how large its source is.
		bytes += getDocumentSize(row);
		if (bytes >= maximumBytesRead) break;
	}
	return { ...marks, page, isDone: marks.isDone && page.length === marks.page.length };
}

export async function files_view_marks_db_set(
	db: MutationCtx["db"],
	rowTable: files_ViewMarkTable,
	rowId: Id<files_ViewMarkTable>,
	tag: Tag | undefined,
	inserted = false,
) {
	// A fresh source ID cannot have a mark yet.
	const mark = inserted
		? null
		: await db
				.query("files_view_marks")
				.withIndex("by_row", (q) => q.eq("rowId", rowId))
				.unique();
	if (!tag) {
		if (mark) await db.delete("files_view_marks", mark._id);
	} else if (!mark) {
		await db.insert("files_view_marks", { rowTable, rowId, ...tag });
	} else if (mark.cohortId !== tag.cohortId || mark.view !== tag.view || mark.rowTable !== rowTable) {
		await db.patch("files_view_marks", mark._id, { rowTable, ...tag });
	}
}

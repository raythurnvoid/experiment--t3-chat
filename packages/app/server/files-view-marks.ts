import type { Doc, Id, TableNames } from "../convex/_generated/dataModel.js";
import type { MutationCtx } from "../convex/_generated/server.js";

type Mark = Doc<"files_view_marks">;
type Tag = Pick<Mark, "cohortId" | "view">;
export type files_ViewMarkTable = Mark["rowTable"];

export function files_view_marks_is_table(table: TableNames): table is files_ViewMarkTable {
	return table === "files_metadata_docs" || table === "files_plain_text_chunks" || table === "files_text_chunks";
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

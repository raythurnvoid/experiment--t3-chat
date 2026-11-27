import { Migrations } from "@convex-dev/migrations";
import { v } from "convex/values";
import { components, internal } from "./_generated/api.js";
import { internalQuery } from "./_generated/server.js";
import { internalMutation } from "./functions.ts";
import app_convex_schema, { files_view_mark_table_validator } from "./schema.ts";
import { files_view_marks_db_set, type files_ViewMarkTable } from "../server/files-view-marks.ts";

// The schema lets a migration read through an index with `customRange`.
const app_migrations = new Migrations(components.migrations, {
	internalMutation,
	schema: app_convex_schema,
});

/**
 * Run from packages/app: `vp env exec pnpm exec convex run migrations:run_<migration_name>`.
 */
export const run = app_migrations.runner();

function backfill_view_marks(table: files_ViewMarkTable) {
	return app_migrations.define({
		table,
		batchSize: 4,
		customRange: (q) => q.withIndex("by_move_view", (range) => range.gt("moveView.cohortId", undefined)),
		migrateOne: (ctx, row) => files_view_marks_db_set(ctx.db, table, row._id, row.moveView),
	});
}

export const mark_exact = backfill_view_marks("files_text_chunks");
export const mark_search = backfill_view_marks("files_plain_text_chunks");
export const mark_metadata = backfill_view_marks("files_metadata_docs");

/**
 * Roll back one batch and report only its cursor and cost.
 */
export const preview_view_marks = internalMutation({
	args: { table: files_view_mark_table_validator, cursor: v.union(v.string(), v.null()), attemptId: v.string() },
	returns: v.null(),
	handler: async (ctx, { table, cursor, attemptId }) => {
		const mutation = {
			files_text_chunks: internal.migrations.mark_exact,
			files_plain_text_chunks: internal.migrations.mark_search,
			files_metadata_docs: internal.migrations.mark_metadata,
		}[table];
		const page = (await ctx.runMutation(mutation, { cursor, oneBatchOnly: true, batchSize: 4, dryRun: false })) as {
			processed: number;
			isDone: boolean;
			continueCursor: string;
		};
		const { bytesRead, bytesWritten, documentsRead, documentsWritten } = await ctx.meta.getTransactionMetrics();
		throw Error(
			`Mark preview rolled back [${attemptId} ${table}] ` +
				JSON.stringify({
					checked: page.processed,
					done: page.isDone,
					cursor: page.continueCursor,
					bytesRead: bytesRead.used,
					bytesWritten: bytesWritten.used,
					docsRead: documentsRead.used,
					docsWritten: documentsWritten.used,
				}),
		);
	},
});

export const run_view_marks = app_migrations.runner([
	internal.migrations.mark_exact,
	internal.migrations.mark_search,
	internal.migrations.mark_metadata,
]);

/**
 * Check tagged docs and their marks in both directions.
 */
export const audit_view_marks = internalQuery({
	args: {
		table: v.union(files_view_mark_table_validator, v.literal("files_view_marks")),
		cursor: v.union(v.string(), v.null()),
	},
	handler: async (ctx, args) => {
		const options = { cursor: args.cursor, numItems: 4, maximumBytesRead: 128 * 1024 };
		let missing = 0;
		let duplicate = 0;
		let mismatch = 0;
		if (args.table === "files_view_marks") {
			const page = await ctx.db.query("files_view_marks").paginate(options);
			for (const mark of page.page) {
				const id = ctx.db.normalizeId(mark.rowTable, mark.rowId);
				const row = id && (await ctx.db.get(mark.rowTable, id));
				if (!row) missing++;
				else if (row.moveView?.cohortId !== mark.cohortId || row.moveView.view !== mark.view) mismatch++;
			}
			return { cursor: page.continueCursor, done: page.isDone, checked: page.page.length, missing, duplicate, mismatch };
		}
		const page = await ctx.db
			.query(args.table)
			.withIndex("by_move_view", (q) => q.gt("moveView.cohortId", undefined))
			.paginate(options);
		for (const row of page.page) {
			const marks = await ctx.db
				.query("files_view_marks")
				.withIndex("by_row", (q) => q.eq("rowId", row._id))
				.take(2);
			const mark = marks[0];
			if (!mark) missing++;
			else if (marks.length > 1) duplicate++;
			else if (mark.rowTable !== args.table || mark.cohortId !== row.moveView?.cohortId || mark.view !== row.moveView?.view)
				mismatch++;
		}
		return { cursor: page.continueCursor, done: page.isDone, checked: page.page.length, missing, duplicate, mismatch };
	},
});

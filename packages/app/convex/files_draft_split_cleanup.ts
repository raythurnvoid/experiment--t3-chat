import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import { internalQuery } from "./_generated/server.js";
import { retireDraftCopiesMutation } from "./functions.ts";
import { convex_error } from "../server/convex-utils.ts";

export const status = internalQuery({
	args: {},
	handler: async (ctx) => await ctx.db.query("files_draft_split_runs").unique(),
});

export const strip = retireDraftCopiesMutation({
	args: { id: v.id("files_draft_split_runs") },
	handler: async (ctx, { id }) => {
		const run = await ctx.db.get("files_draft_split_runs", id);
		if (!run || run.phase !== "audited") throw convex_error({ message: "Missing final audit." });
		for (const side of ["lt", "gt"] as const) {
			if (
				await ctx.db
					.query("files_move_cohorts")
					.withIndex("by_deadline", (q) => q[side]("phase", "complete"))
					.first()
			)
				throw convex_error({ message: "Wait for all Moves to finish." });
		}
		const opts = { cursor: null, numItems: 32, maximumBytesRead: 256 * 1024 };
		if (run.step < 14) {
			let page;
			if (run.step === 10) {
				page = await ctx.db
					.query("files_plain_text_chunks")
					.withIndex("by_pendingUpdate_chunkIndex", (q) => q.gt("pendingUpdateId", undefined))
					.paginate(opts);
				for (const row of page.page) await ctx.db.delete("files_plain_text_chunks", row._id);
			} else if (run.step === 11) {
				page = await ctx.db
					.query("files_metadata_docs")
					.withIndex("by_pendingUpdate", (q) => q.gt("pendingUpdateId", undefined))
					.paginate(opts);
				for (const row of page.page) await ctx.db.delete("files_metadata_docs", row._id);
			} else {
				const table = run.step === 12 ? "files_pending_plain_text_chunks" : "files_pending_metadata_docs";
				page = await ctx.db
					.query(table)
					.withIndex("by_legacy", (q) => q.gt("legacyId", undefined))
					.paginate(opts);
				for (const row of page.page) await ctx.db.patch(table, row._id, { legacyId: undefined });
			}
			if (page.isDone) await ctx.db.patch("files_draft_split_runs", id, { step: run.step + 1, cursor: null });
			return { done: false, step: run.step, rows: page.page.length };
		}
		for (const table of ["files_pending_plain_text_chunks", "files_pending_metadata_docs"] as const) {
			if (
				await ctx.db
					.query(table)
					.withIndex("by_legacy", (q) => q.gt("legacyId", undefined))
					.first()
			) {
				await ctx.db.patch("files_draft_split_runs", id, { step: 12, cursor: null });
				return { done: false };
			}
		}
		await ctx.db.delete("files_draft_split_runs", id);
		await ctx.scheduler.runAfter(0, internal.data_deletion.enqueue_deletion_requests_processing, {});
		return { done: true };
	},
});

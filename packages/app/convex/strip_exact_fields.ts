// Include this module only in the release that reads all body-backed pages and writes no layout fields.
import { v } from "convex/values";
import { internalMutation } from "./functions.ts";

export const strip = internalMutation({
	args: { id: v.id("files_exact_migration_audit"), attempt: v.string() },
	handler: async (ctx, args) => {
		const job = await ctx.db.get("files_exact_migration_audit", args.id);
		if (!job || job.attempt !== args.attempt || job.phase < 6) throw Error("Verified census required.");
		// This release is serving calls by the time its first strip mutation commits.
		if (job.fieldRemovalStartedAt === undefined)
			await ctx.db.patch("files_exact_migration_audit", job._id, { fieldRemovalStartedAt: Date.now() });
		if (job.phase === 11) return { done: true, phase: 11 };
		const opts = { cursor: job.cursor, numItems: 16, maximumBytesRead: 128 * 1024 };
		async function advance(page: { isDone: boolean; continueCursor: string }) {
			const phase = job!.phase + (page.isDone ? 1 : 0);
			await ctx.db.patch("files_exact_migration_audit", args.id, {
				phase,
				cursor: page.isDone ? null : page.continueCursor,
			});
			return { phase, done: phase === 11 };
		}
		const busy = await Promise.all([
			ctx.db
				.query("files_move_cohorts")
				.withIndex("by_deadline", (q) => q.lt("phase", "complete"))
				.first(),
			ctx.db
				.query("files_move_cohorts")
				.withIndex("by_deadline", (q) => q.gt("phase", "complete"))
				.first(),
		]);
		if (busy.some(Boolean)) throw Error("Wait for Move cleanup.");
		if (job.phase === 6) {
			const result = await ctx.db.query("files_text_chunks").paginate(opts);
			for (const row of result.page) {
				if (!row.textId) throw Error("Legacy header.");
				if (row.pageLayout !== undefined) await ctx.db.patch("files_text_chunks", row._id, { pageLayout: undefined });
			}
			return await advance(result);
		}
		if (job.phase === 7) {
			const result = await ctx.db.query("files_saved_content_heads").paginate(opts);
			for (const row of result.page)
				if (row.pageLayout !== undefined || row.exactMigration)
					await ctx.db.patch("files_saved_content_heads", row._id, {
						pageLayout: undefined,
						exactMigration: undefined,
					});
			return await advance(result);
		}
		const fields = { pagedTextRevision: undefined, migratedTextRevision: undefined, exactMigration: undefined };
		if (job.phase === 8) {
			const result = await ctx.db.query("files_pending_updates").paginate(opts);
			for (const row of result.page)
				if (row.pagedTextRevision !== undefined || row.migratedTextRevision !== undefined || row.exactMigration)
					await ctx.db.patch("files_pending_updates", row._id, fields);
			return await advance(result);
		}
		if (job.phase === 10) {
			const result = await ctx.db.query("files_text_bodies").paginate(opts);
			for (const body of result.page)
				if (body.auditHeaderId) {
					const header = await ctx.db.get("files_text_chunks", body.auditHeaderId);
					if (header?.textId !== body._id) throw Error("Dangling exact body " + body._id);
					await ctx.db.patch("files_text_bodies", body._id, { auditHeaderId: undefined });
				}
			return await advance(result);
		}
		if (job.phase !== 9) throw Error("Invalid cleanup table.");
		const result = await ctx.db.query("files_move_cohort_items").paginate(opts);
		for (const row of result.page) {
			const proposed = row.afterProposal;
			if (
				proposed &&
				(proposed.pagedTextRevision !== undefined ||
					proposed.migratedTextRevision !== undefined ||
					proposed.exactMigration)
			) {
				const { pagedTextRevision: _, migratedTextRevision: _m, exactMigration: _e, ...rest } = proposed;
				await ctx.db.patch("files_move_cohort_items", row._id, { afterProposal: rest });
			}
		}
		return await advance(result);
	},
});

export const finish = internalMutation({
	args: { id: v.id("files_exact_migration_audit"), attempt: v.string() },
	handler: async (ctx, args) => {
		const job = await ctx.db.get("files_exact_migration_audit", args.id);
		if (!job) return true;
		if (job.phase !== 11 || job.attempt !== args.attempt) throw Error("Field strip is incomplete.");
		if (job.fieldRemovalStartedAt === undefined || Date.now() - job.fieldRemovalStartedAt < 600_000)
			throw Error("Wait for bridge actions to finish their ten-minute window.");
		await ctx.db.delete("files_exact_migration_audit", job._id);
		return true;
	},
});

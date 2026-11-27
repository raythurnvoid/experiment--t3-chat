import { Migrations } from "@convex-dev/migrations";
import { components } from "./_generated/api.js";
import { internalQuery, type QueryCtx } from "./_generated/server.js";
import { v } from "convex/values";
import type { files_pending_overlay_SavedPlacesCursor } from "../server/files-pending-overlay.ts";
import { internalMutation } from "./functions.ts";
import app_convex_schema from "./schema.ts";

// The schema lets a migration read through an index with `customRange`.
const app_migrations = new Migrations(components.migrations, {
	internalMutation,
	schema: app_convex_schema,
});

/**
 * Run from packages/app: `vp env exec pnpm exec convex run migrations:run_<migration_name>`.
 */
export const run = app_migrations.runner();

async function check_idle(ctx: Pick<QueryCtx, "db">) {
	const moves = await Promise.all([
		// A queued Move can exist before its cohort.
		...(["queued", "running", "awaiting_input", "stopping"] as const).map((status) =>
			ctx.db
				.query("activities")
				.withIndex("by_transferKind_status", (q) => q.eq("source.transferKind", "move").eq("status", status))
				.first(),
		),
		ctx.db
			.query("files_move_cohorts")
			.withIndex("by_deadline", (q) => q.lt("phase", "complete"))
			.first(),
		ctx.db
			.query("files_move_cohorts")
			.withIndex("by_deadline", (q) => q.gt("phase", "complete"))
			.first(),
	]);
	if (moves.some(Boolean)) throw new Error("Wait for active Moves before migrating metadata.");
	if (await ctx.db.query("files_index_runs").first())
		throw new Error("Wait for active index runs before migrating metadata.");
}

export const audit_metadata_index_cursors = internalQuery({
	args: {
		table: v.union(v.literal("catalog"), v.literal("saved_scope"), v.literal("saved_places")),
		cutoff: v.union(v.number(), v.null()),
		cursor: v.union(v.string(), v.null()),
	},
	returns: v.object({
		cutoff: v.number(),
		cursor: v.string(),
		done: v.boolean(),
		checked: v.number(),
		old: v.number(),
	}),
	handler: async (ctx, args) => {
		const cutoff = args.cutoff ?? Date.now();
		await check_idle(ctx);
		const opts = { cursor: args.cursor, numItems: 64, maximumBytesRead: 256 * 1024 };
		if (args.table === "catalog") {
			const page = await ctx.db
				.query("files_metadata_catalog_compactors")
				.withIndex("by_creation_time", (q) => q.lte("_creationTime", cutoff))
				.paginate(opts);
			return {
				cutoff,
				cursor: page.continueCursor,
				done: page.isDone,
				checked: page.page.length,
				old: page.page.filter((row) => row.phase === "seeding").length,
			};
		}
		const kind = args.table;
		const page = await ctx.db
			.query("files_pending_overlay_jobs")
			.withIndex("by_kind_key", (q) => q.eq("kind", kind))
			.paginate(opts);
		let old = 0;
		for (const row of page.page) {
			if (row.cursor === null || row._creationTime > cutoff) continue;
			if (row.kind === "saved_scope") {
				const cursor = JSON.parse(row.cursor) as { phase: number; page: string | null; fieldIndex?: boolean };
				if (cursor.phase === 0 && cursor.page !== null && !cursor.fieldIndex) old++;
			} else if (row.kind === "saved_places") {
				const { place } = JSON.parse(row.cursor) as files_pending_overlay_SavedPlacesCursor;
				if (place?.phase === "build" && place.page !== null && !place.fieldIndex) old++;
			}
		}
		return { cutoff, cursor: page.continueCursor, done: page.isDone, checked: page.page.length, old };
	},
});

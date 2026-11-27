import { Migrations } from "@convex-dev/migrations";
import { v } from "convex/values";
import { internalQuery } from "./_generated/server.js";
import { crypto_sha256_hex } from "../server/crypto-utils.ts";
import { components, internal } from "./_generated/api.js";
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

export const backfill_index_state_inputs = app_migrations.define({
	table: "files_index_states",
	batchSize: 64,
	migrateOne: async (ctx, state) => {
		if (state.publishedInputs !== undefined && state.nativeSave !== undefined) return;
		// A published Move may have supplied different rows. Let the first index run record its actual inputs.
		await ctx.db.patch("files_index_states", state._id, { publishedInputs: null, nativeSave: null });
	},
});

export const backfill_index_run_inputs = app_migrations.define({
	table: "files_index_runs",
	batchSize: 32,
	migrateOne: async (ctx, run) => {
		if (run.rebuildText !== undefined && run.rebuildProperties !== undefined) return;
		await ctx.db.patch("files_index_runs", run._id, { rebuildText: true, rebuildProperties: true });
	},
});

const index_input_table = v.union(v.literal("files_index_runs"), v.literal("files_index_states"));

// Component dry runs log row contents. Roll back the real writes and report only counts.
export const preview_index_inputs = internalMutation({
	args: { table: index_input_table, attemptId: v.string() },
	returns: v.null(),
	handler: async (ctx, { table, attemptId }) => {
		const backfill =
			table === "files_index_states"
				? internal.migrations.backfill_index_state_inputs
				: internal.migrations.backfill_index_run_inputs;
		const page = (await ctx.runMutation(backfill, {
			cursor: null,
			oneBatchOnly: true,
			dryRun: false,
		})) as { processed: number };
		const { bytesRead, bytesWritten, documentsRead, documentsWritten, databaseQueries } =
			await ctx.meta.getTransactionMetrics();
		throw new Error(
			`Index inputs preview rolled back [${table} ${attemptId}]: ${JSON.stringify({
				rows: page.processed,
				bytesRead: bytesRead.used,
				bytesWritten: bytesWritten.used,
				documentsRead: documentsRead.used,
				documentsWritten: documentsWritten.used,
				databaseQueries: databaseQueries.used,
			})}`,
		);
	},
});

export const audit_index_inputs = internalQuery({
	args: {
		table: index_input_table,
		attemptId: v.string(),
		cutoff: v.number(),
		cursor: v.union(v.string(), v.null()),
	},
	returns: v.object({
		table: index_input_table,
		attemptId: v.string(),
		cutoff: v.number(),
		count: v.number(),
		missing: v.number(),
		hash: v.string(),
		done: v.boolean(),
		cursor: v.string(),
	}),
	handler: async (ctx, args) => {
		// Keep the pre-migration creation cutoff for the post-migration audit.
		const page = await ctx.db
			.query(args.table)
			.withIndex("by_creation_time", (q) => q.lte("_creationTime", args.cutoff))
			.paginate({ cursor: args.cursor, numItems: 64 });
		let missing = 0;
		const original = page.page.map((doc) => {
			if ("indexRevision" in doc) {
				const { rebuildText, rebuildProperties, ...fields } = doc;
				if (rebuildText !== true || rebuildProperties !== true) missing++;
				return fields;
			}
			const { nativeSave, publishedInputs, ...fields } = doc;
			if (nativeSave !== null || publishedInputs !== null) missing++;
			return fields;
		});
		return {
			table: args.table,
			attemptId: args.attemptId,
			cutoff: args.cutoff,
			count: original.length,
			missing,
			hash: await crypto_sha256_hex(JSON.stringify(original)),
			done: page.isDone,
			cursor: page.continueCursor,
		};
	},
});

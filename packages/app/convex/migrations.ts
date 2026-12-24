import { Migrations } from "@convex-dev/migrations";
import { components } from "./_generated/api.js";
import { activities_is_active } from "./activities_db.ts";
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

/**
 * One time: timed plugin runs that finished before `activities_db_finish` gave them an end date.
 * Keep the rule the same as there. Delete this code after the audit on both deployments.
 */
export const fill_timed_run_expiry = app_migrations.define({
	table: "activities",
	// Only plugin runs have an installation.
	customRange: (q) =>
		q.withIndex("by_source_installation_updatedAt", (range) => range.gt("source.installationId", undefined)),
	migrateOne: async (ctx, activity) => {
		if (
			activity.source.kind !== "plugin_run" ||
			activity.expiresAt !== undefined ||
			activities_is_active(activity.status)
		) {
			return;
		}
		const run = await ctx.db.get("plugins_event_runs", activity.source.id);
		const retentionMs = Math.max(30 * 24 * 60 * 60 * 1000, 6 * (run?.scheduleIntervalMinutes ?? 0) * 60 * 1000);
		return { expiresAt: (activity.finishedAt ?? activity.updatedAt) + retentionMs };
	},
});

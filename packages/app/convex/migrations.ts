import { Migrations } from "@convex-dev/migrations";
import { components, internal } from "./_generated/api.js";
import { should_never_happen } from "../shared/shared-utils.ts";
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

// Release 2 made the metadata catalog owner-only, so nothing reads the `area_*` families any more.
// Delete their rows and the deltas that still wait for the compactor. Run both after the deploy that
// stopped writing them, then remove these runners and the families from the schema.
const AREA_FAMILIES = new Set(["area_key", "area_value", "check_area_key", "check_area_value"]);

export const delete_area_catalog_rows = app_migrations.define({
	table: "files_metadata_catalog",
	migrateOne: async (ctx, row) => {
		if (AREA_FAMILIES.has(row.family)) await ctx.db.delete("files_metadata_catalog", row._id);
	},
});

export const delete_area_catalog_deltas = app_migrations.define({
	table: "files_metadata_catalog_deltas",
	migrateOne: async (ctx, delta) => {
		if (AREA_FAMILIES.has(delta.family)) await ctx.db.delete("files_metadata_catalog_deltas", delta._id);
	},
});

export const run_delete_area_catalog_rows = app_migrations.runner([
	internal.migrations.delete_area_catalog_deltas,
	internal.migrations.delete_area_catalog_rows,
]);

// Release 5 lists a folder's Trash by the parent of each Trash entry. Copy it from the entry's node,
// by id. An item in Trash keeps its parent, so the copy stays true. Remove this after it has run on both
// deployments and the schema field is required.
export const fill_trash_entry_parent = app_migrations.define({
	table: "files_trash_entries",
	migrateOne: async (ctx, entry) => {
		const node = await ctx.db.get("files_nodes", entry.nodeId);
		// Purge deletes the entry with its node, so an entry always has its node.
		if (!node) throw should_never_happen("Trash entry has no node", { entryId: entry._id });
		if (entry.parentId !== node.parentId) return { parentId: node.parentId };
	},
});

export const run_fill_trash_entry_parent = app_migrations.runner([internal.migrations.fill_trash_entry_parent]);

// Frozen copies move with the schema switch. Only current drafts serve Trash lists.
export const fill_trash_draft_parent = app_migrations.define({
	table: "files_pending_updates",
	migrateOne: async (ctx, draft) => {
		if (!draft.pendingArchive || draft.target.kind !== "saved") return;
		const node = await ctx.db.get("files_nodes", draft.target.id);
		if (!node) throw should_never_happen("Draft delete has no node", { draftId: draft._id });
		if (draft.pendingArchive.parentId !== node.parentId)
			return { pendingArchive: { ...draft.pendingArchive, parentId: node.parentId } };
	},
});

export const run_fill_trash_draft_parent = app_migrations.runner([internal.migrations.fill_trash_draft_parent]);

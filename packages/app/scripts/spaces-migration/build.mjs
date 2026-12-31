// Build only in a fresh release directory outside Git. This command never deploys.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync, copyFileSync } from "node:fs";
import { resolve, join } from "node:path";

const [mode, directory] = process.argv.slice(2);
const app = resolve(directory);
if (
	!["stage", "closed", "strict"].includes(mode) ||
	!existsSync(join(app, "convex/schema.ts")) ||
	existsSync(resolve(app, "../../.git")) ||
	existsSync(join(app, ".env.local"))
)
	throw Error("Use a fresh release copy");
const config = join(app, "convex.json");
const dir = join(app, mode === "stage" ? "convex" : mode);
const write = (name, source) => writeFileSync(join(dir, name), source, { flag: "wx" });

if (mode === "stage") {
	// Append to the old schema. The old code never reads these staged indexes.
	const schema = join(dir, "schema.ts");
	const original = readFileSync(schema, "utf8");
	if (!original.includes("files_share_rows: defineTable") || original.includes("by_workspace_space_name"))
		throw Error("Expected the old schema");
	const extended = original
		.replace("files_nodes: defineTable({", 'files_nodes: defineTable({ nameSpaceId: v.optional(v.id("files_nodes")),')
		.replace(
			"files_trash_entries: defineTable({",
			'files_trash_entries: defineTable({ spaceId: v.optional(v.union(v.id("files_nodes"), v.null())),',
		)
		.replace(
			"activities: defineTable({",
			'activities: defineTable({ startedByUserId: v.optional(v.id("users")), spaceId: v.optional(v.union(v.id("files_nodes"), v.null())),',
		);
	writeFileSync(
		schema,
		extended +
			`
app_convex_schema.tables.files_nodes
	.index("by_workspace_isRestrictedScopeRoot", { fields: ["workspaceId", "isRestrictedScopeRoot"], staged: true })
	.index("by_workspace_space_name", { fields: ["workspaceId", "moveCohortId", "archiveOperationId", "nameSpaceId", "name"], staged: true });
app_convex_schema.tables.files_trash_entries.index("by_org_ws_space_order_path", { fields: ["organizationId", "workspaceId", "spaceId", "order", "archivedPath"], staged: true });
app_convex_schema.tables.activities
	.index("by_workspace_visible_starter_finished_updated", { fields: ["workspaceId", "feedVisible", "startedByUserId", "finishedAt", "updatedAt"], staged: true })
	.index("by_workspace_visible_space_finished_updated", { fields: ["workspaceId", "feedVisible", "visibility", "spaceId", "finishedAt", "updatedAt"], staged: true });
`,
	);
} else {
	mkdirSync(dir);
	copyFileSync(join(app, "convex/convex.config.ts"), join(dir, "convex.config.ts"));
	// No public module, HTTP router or cron is registered in this directory.
	if (mode === "closed") {
		write(
			"old.ts",
			execFileSync("git", ["show", "215d2299:packages/app/convex/schema.ts"], { cwd: import.meta.dirname }),
		);
		write(
			"schema.ts",
			`
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import previous from "./old.ts";
import current from "../convex/schema.ts";

for (const name of ["files_nodes", "files_trash_entries", "access_control_permission_grants", "files_write_policy_runs"]) {
	const table = current.tables[name];
	table.validator = v.union(previous.tables[name].validator, table.validator);
}
// No code searches while the app is closed. Drop these text indexes, so the edits do not write them,
// and let the strict release build each of them once.
for (const name of ["files_nodes", "files_plain_text_chunks"]) current.tables[name].searchIndexes = [];
export default defineSchema({
	...current.tables,
	files_share_rows: previous.tables.files_share_rows,
	spaces_migration: defineTable(v.any()),
	spaces_plan: defineTable({ key: v.string(), value: v.any() }).index("by_key", ["key"]),
});
`,
		);
		write(
			"migration.ts",
			'export { inventory, status, start, load, seal, step, finish } from "../scripts/spaces-migration/migration.ts";\n',
		);
	} else {
		write("schema.ts", 'export { default } from "../convex/schema.ts";\n');
		write(
			"files_pending_overlay.ts",
			'export { check_ancestors, check_restricted_scopes } from "../convex/files_pending_overlay.ts";\n',
		);
	}
	const options = JSON.parse(readFileSync(config, "utf8"));
	options.functions = mode;
	writeFileSync(config, JSON.stringify(options));
}

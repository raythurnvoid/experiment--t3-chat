import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const appRoot = fileURLToPath(new URL("..", import.meta.url));
const esbuild: {
	build(options: object): Promise<{ metafile: { inputs: Record<string, unknown> } }>;
} = createRequire(createRequire(appRoot + "package.json").resolve("convex/package.json"))("esbuild");

const modules = [
	"ai_chat_files_view",
	"ai_chat_runs",
	"ai_chat_thread_list",
	"ai_chat_threads",
	"billing_bootstrap",
	"channels",
	"channels_inbox",
	"channels_messages_view",
	"channels_notifications",
	"files_browser_availability",
	"files_browser_preferences",
	"files_pending_update_runs_recovery",
	"files_share_links_list",
	"files_trash_requests_list",
	"files_trash_requests_recovery",
	"organizations_create_db",
	"organizations_directory",
	"plugins_data",
	"plugins_installation_details",
	"plugins_ui",
	"plugins_volumes_recovery",
	"public_api_principal",
	"users",
	"users_anagraphics",
	"users_lookup",
	"users_signing_key",
];

test.each(modules)("%s loads without the runner or editor", async (name) => {
	const result = await esbuild.build({
		entryPoints: [appRoot + "convex/" + name + ".ts"],
		bundle: true,
		write: false,
		metafile: true,
		format: "esm",
		platform: "browser",
		conditions: ["convex", "module"],
		define: { "process.env.NODE_ENV": '"production"' },
		logLevel: "silent",
	});

	const paths = Object.keys(result.metafile.inputs).map((path) => path.replaceAll("\\", "/"));
	const heavyModules =
		/(?:^|\/)(?:convex\/(?:ai_chat|files_browser|playwriter_browser|plugins|public_api|r2_client)|server\/(?:files-browser|mcp-client)|shared\/files-tiptap)\.ts$/;
	expect(paths.filter((path) => heavyModules.test(path))).toEqual([]);
	if (name === "billing_bootstrap" || name === "users_anagraphics") {
		expect(paths.filter((path) => /(?:^|\/)(?:convex\/billing\.ts$|@polar-sh\/sdk\/)/.test(path))).toEqual([]);
	}
});

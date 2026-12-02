import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const appRoot = fileURLToPath(new URL("..", import.meta.url));
const esbuild: {
	build(options: object): Promise<{ metafile: { inputs: Record<string, unknown> } }>;
} = createRequire(createRequire(appRoot + "package.json").resolve("convex/package.json"))("esbuild");

const modules = ["files_browser_availability", "files_browser_preferences", "files_share_links_list", "users_lookup"];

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
		/(?:^|\/)(?:convex\/(?:files_browser|playwriter_browser)|server\/files-browser|shared\/files-tiptap)\.ts$/;
	expect(paths.filter((path) => heavyModules.test(path))).toEqual([]);
});

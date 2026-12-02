// Run the `convex dev` watcher against the self-hosted backend without breaking `.env.local`.
//
// When `convex dev` starts with a self-hosted URL, the CLI removes `CONVEX_DEPLOYMENT` from
// `.env.local` and writes the local URL into `VITE_CONVEX_URL` there. No flag turns this off
// (Convex 1.51, `handleManuallySetUrlAndAdminKey`). `.env.local` belongs to the cloud deployment,
// so after that write, plain `convex` commands and `pnpm run dev` would no longer reach the cloud.
// So this script saves `.env.local` before the watcher starts, and puts it back when the CLI
// removes `CONVEX_DEPLOYMENT`.
//
// Usage (from packages/app): vp env exec pnpm run convex:self-hosted [-- <more convex dev args>]
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const ENV_FILE = ".env.local";
const saved = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : null;

function restore_env_file() {
	if (saved === null || !existsSync(ENV_FILE)) return;

	// The CLI's write always drops `CONVEX_DEPLOYMENT`. Restore only then, so a manual edit of
	// another line while the watcher runs is kept.
	const current = readFileSync(ENV_FILE, "utf8");
	if (current !== saved && !/^CONVEX_DEPLOYMENT=/m.test(current)) {
		writeFileSync(ENV_FILE, saved, "utf8");
		console.log(`[convex-dev] Restored ${ENV_FILE} after the Convex CLI changed it.`);
	}
}

const child = spawn(
	process.execPath,
	[
		"node_modules/convex/bin/main.js",
		"dev",
		"--typecheck",
		"disable",
		"--env-file",
		".env.self-hosted.local",
		...process.argv.slice(2),
	],
	{ stdio: "inherit" },
);

// The CLI writes the file once, at startup. Check often, so Vite (which reloads on env changes)
// sees the wrong values for less than a second.
const timer = setInterval(restore_env_file, 250);

for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => child.kill(signal));
}

child.on("exit", (code) => {
	clearInterval(timer);
	restore_env_file();
	process.exit(code ?? 1);
});

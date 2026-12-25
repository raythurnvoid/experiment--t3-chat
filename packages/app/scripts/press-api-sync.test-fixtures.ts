import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished } from "vitest";

// The fake cloud and the synced folder of the `press-api-sync*.test.ts` files. Each test runs the real CLI.

const cliPath = fileURLToPath(new URL("../../../.agents/skills/press-api/scripts/api.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const scratchRoot = path.resolve(
	repoRoot,
	"..",
	`${path.basename(repoRoot)}-+personal`,
	"+ai",
	`press-api-sync-tests-${new Date().toISOString().slice(0, 10)}`,
);

/**
 * An item in the fake cloud. `gone`: it is in the Trash or in a folder outside the synced one. A list and `stat` do not
 * tell which.
 */
type Item = {
	id: string;
	parentId: string;
	name: string;
	kind: "file" | "folder";
	content: string;
	version: number;
	locked: boolean;
	restricted: boolean;
	pending: boolean;
	gone: boolean;
};
type Body = { fileNodeIds?: string[]; cursor?: string | null; path?: string; paths?: string[]; savedOnly?: boolean };
type Report = {
	status: string;
	message?: string;
	runError?: { code: string };
	actions: Record<string, number>;
	agentFiles: string[];
	safety: string[];
	notes: { why: string; path: string; code?: string }[];
};
/**
 * Let calls on the disk fail: `on` are functions of `node:fs`, for example "promises.readFile". `path` is a pattern for
 * one of their paths, with "/".
 */
export type Fault = { on: string[]; path: string; code: string };

/**
 * Code that runs in the CLI process before the CLI. Waiting takes no time there: a wait only moves the clock.
 *
 * - SYNC_KILL_AT kills the process after that many steps on the disk. Without it, the last line of stderr has the
 *   number of steps.
 * - SYNC_DISK_FULL lets each new download fail, as on a full disk. SYNC_FREE_BYTES is the free space on the disk
 *   while `tmp/` is empty.
 * - SYNC_EDIT is a file. A program types in it right before new bytes replace it.
 * - SYNC_SAVE_AGAIN is a file that gets a new name in this round. A program saves it again right before it has the name.
 * - SYNC_FAULTS is a list of `Fault`. SYNC_CLOSE_FAILS lets the end of the state fail.
 * - SYNC_SILENT lets the time for a silent download pass 30 times faster.
 * - SYNC_LATER_MS lets the program run this much later.
 *
 * The last line of stderr also has how long the process waited.
 */
const HOOK = `
	import fs from "node:fs";
	import { syncBuiltinESMExports } from "node:module";
	import { DatabaseSync } from "node:sqlite";
	import timers from "node:timers/promises";
	const now = Date.now;
	const later = Number(process.env.SYNC_LATER_MS ?? 0);
	let shift = 0;
	Date.now = () => now() + later + shift;
	timers.setTimeout = async (ms) => { shift += ms; };
	let steps = 0;
	const step = () => { if (++steps === Number(process.env.SYNC_KILL_AT)) process.kill(process.pid, "SIGKILL"); };
	for (const name of ["renameSync", "linkSync", "unlinkSync", "rmSync", "mkdirSync", "rmdirSync"]) {
		const real = fs[name];
		fs[name] = (...args) => { const result = real(...args); step(); return result; };
	}
	for (const { on, path, code } of JSON.parse(process.env.SYNC_FAULTS ?? "[]")) {
		const isHere = (file) => typeof file === "string" && new RegExp(path, "u").test(file.replaceAll("\\\\", "/"));
		for (const name of on) {
			const owner = name.startsWith("promises.") ? fs.promises : fs;
			const call = name.replace("promises.", "");
			const real = owner[call];
			owner[call] = (...args) => {
				if (args.some(isHere)) throw Object.assign(new Error(code + ": test, " + name), { code, syscall: name });
				return real(...args);
			};
		}
	}
	if (process.env.SYNC_CLOSE_FAILS) {
		DatabaseSync.prototype.close = () => { throw new Error("test"); };
	}
	if (process.env.SYNC_SILENT) {
		const real = globalThis.setTimeout;
		globalThis.setTimeout = (work, ms) => {
			if (ms < 10_000) return real(work, ms);
			// Timers that run at the same time move the clock only one time.
			const end = Date.now() + ms;
			return real(() => { shift = Math.max(shift, end - now()); work(); }, ms / 30);
		};
	}
	const exec = DatabaseSync.prototype.exec;
	DatabaseSync.prototype.exec = function (sql) { exec.call(this, sql); if (sql === "COMMIT") step(); };
	if (process.env.SYNC_DISK_FULL) {
		fs.promises.open = async () => { throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); };
	}
	if (process.env.SYNC_EDIT) {
		const rename = fs.renameSync;
		fs.renameSync = (from, to) => {
			if (to === process.env.SYNC_EDIT) fs.writeFileSync(to, "typed just now");
			rename(from, to);
		};
	}
	if (process.env.SYNC_SAVE_AGAIN) {
		const link = fs.linkSync;
		fs.linkSync = (from, to) => {
			if (from.includes("user-")) fs.writeFileSync(process.env.SYNC_SAVE_AGAIN, "typed just now");
			link(from, to);
		};
	}
	if (process.env.SYNC_FREE_BYTES) {
		fs.statfsSync = (folder) => {
			const used = fs.readdirSync(folder).reduce((sum, name) => sum + fs.statSync(folder + "/" + name).size, 0);
			return { bavail: Number(process.env.SYNC_FREE_BYTES) - used, bsize: 1 };
		};
	}
	syncBuiltinESMExports();
	process.on("exit", () => process.stderr.write("\\nwaited=" + shift + "\\nsteps=" + steps));
`;

export function json(response: ServerResponse, body: unknown, status = 200) {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify(body));
}

export async function listen(answer: (request: IncomingMessage, response: ServerResponse) => Promise<void>) {
	const server = createServer((request, response) => {
		void answer(request, response).catch(() => response.destroy());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const without_random = (name: string) => name.replace(/-\d{8}-\d{6}-[0-9a-f]{4}/u, "");

/**
 * A cloud folder /notes with a fake server, and a local folder for it. `convex/public_api.sync_client.test.ts` checks
 * that the server answers like the real routes.
 */
export async function fixture() {
	fs.mkdirSync(scratchRoot, { recursive: true });
	const folder = fs.mkdtempSync(path.join(scratchRoot, "round-"));
	onTestFinished(() => fs.rmSync(folder, { recursive: true, force: true }));
	const target = path.join(folder, "copy");
	const items = new Map<string, Item>();
	const calls: { route: string; body: Body }[] = [];
	const gets: string[] = [];
	const remote = {
		key: {
			organizationId: "o1",
			organizationName: "studio",
			workspaceId: "w1",
			workspaceName: "design",
			sponsorUserId: "u1",
			serviceAccountId: null as string | null,
			scopes: ["files:list", "files:download"],
		},
		root: { nodeId: "root", locked: false, isMissing: false },
		api: undefined as ((route: string, body: Body, response: ServerResponse) => boolean) | undefined,
		storage: undefined as ((id: string, response: ServerResponse) => boolean) | undefined,
	};

	function add(parentId: string, name: string, content?: string) {
		const id = `n${items.size + 1}`;
		const kind = content === undefined ? "folder" : "file";
		const rest = { version: 1, locked: false, restricted: false, pending: false, gone: false };
		items.set(id, { id, parentId, name, kind, content: content ?? "", ...rest });
		return id;
	}
	function change(id: string, facts: Partial<Item>) {
		const item = items.get(id)!;
		Object.assign(item, facts, facts.content === undefined ? {} : { version: item.version + 1 });
	}

	const row = (item: Item, itemPath: string) => {
		const isOpen = !item.locked;
		return {
			path: itemPath,
			name: item.name,
			kind: item.kind,
			nodeId: item.id,
			parentNodeId: item.parentId,
			locked: item.locked,
			status: item.kind === "file" && isOpen ? (item.pending ? "pending" : "ready") : null,
			contentType: item.kind === "file" ? "text/markdown;charset=utf-8" : null,
			contentVersion: item.kind === "file" && isOpen && !item.pending ? `${item.id}-v${item.version}` : null,
			readOnly: isOpen ? false : null,
			restricted: item.kind === "folder" && isOpen ? item.restricted : null,
			size: item.kind === "file" ? item.content.length : null,
			updatedAt: 100,
		};
	};
	/**
	 * Everything that a recursive list of the folder shows, in path order. It never enters a locked folder.
	 */
	function listed(parentId = "root", parentPath = "/notes"): ReturnType<typeof row>[] {
		// The real list sorts a folder as if its path ends with "/", so `d.md` comes before the folder `d`.
		const key_of = (item: Item) => item.name + (item.kind === "folder" ? "/" : "");
		return [...items.values()]
			.filter((item) => item.parentId === parentId && !item.gone)
			.sort((a, b) => (key_of(a) < key_of(b) ? -1 : 1))
			.flatMap((item) => {
				const itemPath = `${parentPath}/${item.name}`;
				return [row(item, itemPath), ...(item.locked ? [] : listed(item.id, itemPath))];
			});
	}
	function stat(itemPath: string) {
		if (itemPath === "/notes") {
			const { nodeId, locked, isMissing } = remote.root;
			if (isMissing) return { path: itemPath, status: "missing" };
			return { path: itemPath, status: "found", item: { nodeId, locked, kind: "folder" } };
		}
		const rows = listed();
		const item = rows.find((each) => each.path === itemPath);
		if (item) {
			const { parentNodeId: _parentNodeId, ...rest } = item;
			const isOpenFile = item.kind === "file" && !item.locked;
			const revision = isOpenFile ? `${item.nodeId}-r${items.get(item.nodeId)!.version}` : null;
			// A file that is still uploading has no text yet.
			const editableText = isOpenFile ? item.status === "ready" : null;
			return { path: itemPath, status: "found", item: { ...rest, revision, editableText } };
		}
		const isDenied = rows.some((each) => each.locked && itemPath.startsWith(each.path + "/"));
		return { path: itemPath, status: isDenied ? "denied" : "missing" };
	}

	const storage = await listen(async (request, response) => {
		const id = request.url!.slice(1);
		gets.push(id);
		if (!remote.storage?.(id, response)) response.end(items.get(id)!.content);
	});
	const api = await listen(async (request, response) => {
		let text = "";
		for await (const chunk of request) text += chunk;
		const body: Body = text ? JSON.parse(text) : {};
		const route = request.url!.slice("/api/v1/".length);
		calls.push({ route, body });
		if (remote.api?.(route, body, response)) return;
		if (route === "auth/verify") json(response, remote.key);
		else if (route === "files/stat") json(response, { items: body.paths!.map(stat) });
		else if (route === "files/list") {
			const rows = listed();
			const start = Number(body.cursor ?? 0);
			const isDone = start + 4 >= rows.length;
			json(response, { items: rows.slice(start, start + 4), isDone, cursor: isDone ? null : String(start + 4) });
		} else if (route === "files/download-urls") {
			// Without `savedOnly`, the real route saves the text that somebody is typing, and that makes a new version.
			if (!body.savedOnly) throw new Error("A sync must not save a document.");
			// The real route answers for the first 20 IDs only, and says so in `truncated`.
			const ids = body.fileNodeIds!.slice(0, 20);
			const is_open = (id: string) => listed().some((each) => each.nodeId === id && each.contentVersion !== null);
			// An item in a locked folder is locked too. An item in the Trash, a pending file and an open folder are not found.
			function is_locked(id: string): boolean {
				if (id === "root") return remote.root.locked;
				const item = items.get(id);
				return item !== undefined && !item.gone && (item.locked || is_locked(item.parentId));
			}
			json(response, {
				items: ids.filter(is_open).map((id) => ({
					fileNodeId: id,
					name: items.get(id)!.name,
					contentType: "text/markdown;charset=utf-8",
					url: `${storage}/${id}`,
					expiresAt: Date.now() + 900_000,
					contentVersion: `${id}-v${items.get(id)!.version}`,
				})),
				errors: ids
					.filter((id) => !is_open(id))
					.map((id) =>
						is_locked(id)
							? { fileNodeId: id, message: "Permission denied", errorCode: "permission_denied" }
							: { fileNodeId: id, message: "Not found", errorCode: "not_found" },
					),
				truncated: ids.length < body.fileNodeIds!.length,
			});
		} else json(response, { message: "Unknown route" }, 404);
	});

	async function sync(args: string[] = [], env: Record<string, string> = {}, destination = target) {
		const hook = `data:text/javascript,${encodeURIComponent(HOOK)}`;
		const command = ["--import", hook, cliPath, "sync", "/notes", "--to", destination, ...args];
		const child = spawn(process.execPath, ["--no-warnings", ...command], {
			env: { ...process.env, T3_API_ORIGIN: api, T3_API_KEY: "pk_sync_test_secret", ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (part) => (stdout += part));
		child.stderr.setEncoding("utf8").on("data", (part) => (stderr += part));
		const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
		const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
		clearTimeout(timer);
		const steps = Number(/steps=(\d+)$/u.exec(stderr)?.[1]);
		const waitedMs = Number(/waited=(\d+)$/mu.exec(stderr)?.[1]);
		return { code, report: (stdout ? JSON.parse(stdout) : null) as Report, stderr, steps, waitedMs };
	}

	const file = (name: string) => path.join(target, name);
	const write = (name: string, content: string) => fs.writeFileSync(file(name), content);
	const read_files = (root: string) =>
		fs
			.readdirSync(root, { recursive: true, withFileTypes: true })
			.map((entry) => {
				const full = path.join(entry.parentPath, entry.name);
				const name = without_random(path.relative(root, full).replaceAll("\\", "/"));
				return entry.isDirectory() ? name + "/" : `${name}=${fs.readFileSync(full, "utf8")}`;
			})
			.sort();
	const disk = () => read_files(target);
	/**
	 * The bytes that sync keeps outside the synced folder.
	 */
	const kept = () =>
		["tmp", "safety"]
			.flatMap((name) => read_files(path.join(target + ".bonobo-sync", name)))
			.filter((name) => !name.endsWith("/"))
			.map((name) => name.slice(name.indexOf("=") + 1));
	return {
		folder,
		target,
		api,
		storage,
		remote,
		items,
		calls,
		gets,
		add,
		change,
		listed,
		sync,
		file,
		write,
		disk,
		kept,
	};
}

/**
 * A synced folder with two files in `d` and one next to it.
 */
export async function synced() {
	const f = await fixture();
	const d = f.add("root", "d");
	const a = f.add(d, "a.md", "cloud-a");
	const b = f.add(d, "b.md", "cloud-b");
	const c = f.add("root", "c.md", "cloud-c");
	const { code, stderr } = await f.sync();
	expect(code, stderr).toBe(0);
	f.calls.length = 0;
	f.gets.length = 0;
	return { ...f, d, a, b, c };
}
export const ALL = ["c.md=cloud-c", "d/", "d/a.md=cloud-a", "d/b.md=cloud-b"];

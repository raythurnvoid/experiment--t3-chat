import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, onTestFinished, test } from "vitest";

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
type Fault = { on: string[]; path: string; code: string };

/**
 * Code that runs in the CLI process before the CLI. Waiting takes no time there: a wait only moves the clock.
 *
 * - SYNC_KILL_AT kills the process after that many steps on the disk. Without it, the last line of stderr has the
 *   number of steps.
 * - SYNC_DISK_FULL lets each new download fail, as on a full disk. SYNC_FREE_BYTES is the free space on the disk
 *   while `tmp/` is empty.
 * - SYNC_EDIT is a file. A program types in it right before new bytes replace it.
 * - SYNC_FAULTS is a list of `Fault`. SYNC_CLOSE_FAILS lets the end of the state fail.
 * - SYNC_SILENT lets the time for a silent download pass 30 times faster.
 *
 * The last line of stderr also has how long the process waited.
 */
const HOOK = `
	import fs from "node:fs";
	import { syncBuiltinESMExports } from "node:module";
	import { DatabaseSync } from "node:sqlite";
	import timers from "node:timers/promises";
	const now = Date.now;
	let shift = 0;
	Date.now = () => now() + shift;
	timers.setTimeout = async (ms) => { shift += ms; };
	let steps = 0;
	const step = () => { if (++steps === Number(process.env.SYNC_KILL_AT)) process.kill(process.pid, "SIGKILL"); };
	for (const name of ["renameSync", "linkSync", "unlinkSync", "mkdirSync", "rmdirSync"]) {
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
		globalThis.setTimeout = (work, ms) => ms < 10_000 ? real(work, ms) : real(() => { shift += ms; work(); }, ms / 30);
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
	if (process.env.SYNC_FREE_BYTES) {
		fs.statfsSync = (folder) => {
			const used = fs.readdirSync(folder).reduce((sum, name) => sum + fs.statSync(folder + "/" + name).size, 0);
			return { bavail: Number(process.env.SYNC_FREE_BYTES) - used, bsize: 1 };
		};
	}
	syncBuiltinESMExports();
	process.on("exit", () => process.stderr.write("\\nwaited=" + shift + "\\nsteps=" + steps));
`;

function json(response: ServerResponse, body: unknown, status = 200) {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify(body));
}

async function listen(answer: (request: IncomingMessage, response: ServerResponse) => Promise<void>) {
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

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const without_random = (name: string) => name.replace(/-\d{8}-\d{6}-[0-9a-f]{4}/u, "");

/**
 * A cloud folder /notes with a fake server, and a local folder for it. The server has the fields that sync needs and
 * that the real one does not have yet: `contentVersion`, `parentNodeId`, `restricted` and `savedOnly`.
 */
async function fixture() {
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
		const rest = { version: 1, locked: false, pending: false, gone: false };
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
			contentType: item.kind === "file" ? "text/markdown" : null,
			contentVersion: item.kind === "file" && isOpen && !item.pending ? `${item.id}-v${item.version}` : null,
			readOnly: isOpen ? false : null,
			restricted: false,
			size: item.content.length,
			updatedAt: 100,
		};
	};
	/**
	 * Everything that a recursive list of the folder shows, in path order. It never enters a locked folder.
	 */
	function listed(parentId = "root", parentPath = "/notes"): ReturnType<typeof row>[] {
		return [...items.values()]
			.filter((item) => item.parentId === parentId && !item.gone)
			.sort((a, b) => (a.name < b.name ? -1 : 1))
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
		if (item) return { path: itemPath, status: "found", item };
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
			const is_open = (id: string) => listed().some((each) => each.nodeId === id && each.contentVersion !== null);
			json(response, {
				items: body.fileNodeIds!.filter(is_open).map((id) => ({
					fileNodeId: id,
					url: `${storage}/${id}`,
					expiresAt: Date.now() + 900_000,
					contentVersion: `${id}-v${items.get(id)!.version}`,
				})),
				errors: body
					.fileNodeIds!.filter((id) => !is_open(id))
					.map((id) => ({ fileNodeId: id, message: "Permission denied", errorCode: "permission_denied" })),
				truncated: false,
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
async function synced() {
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
const ALL = ["c.md=cloud-c", "d/", "d/a.md=cloud-a", "d/b.md=cloud-b"];

describe("sync", () => {
	test("copies a folder, follows its changes, and does nothing when nothing changed", async () => {
		const f = await synced();
		expect(f.disk()).toEqual(ALL);
		const second = await f.sync();
		expect([second.report.status, second.report.actions, second.report.notes]).toEqual(["complete", {}, []]);
		expect(f.gets).toEqual([]);

		f.change(f.a, { content: "cloud-a2" });
		f.change(f.b, { name: "renamed.md", parentId: "root" });
		f.change(f.c, { gone: true });
		f.add(f.add("root", "empty"), "deep");
		f.add(f.d, "AGENTS.md", "do this");
		const third = await f.sync();
		expect(third.code, third.stderr).toBe(0);
		expect(f.disk()).toEqual([
			"d/",
			"d/AGENTS.md=do this",
			"d/a.md=cloud-a2",
			"empty/",
			"empty/deep/",
			"renamed.md=cloud-b",
		]);
		// A rename loads no bytes. Agents on this computer follow the new file, so the report names it.
		expect(f.gets).toHaveLength(2);
		expect(third.report.agentFiles).toEqual(["d/AGENTS.md"]);
		expect(f.kept()).toEqual([]);
	});

	test("names a file that agents follow because of a rename", async () => {
		const f = await synced();
		f.change(f.c, { name: "AGENTS.md" });
		f.change(f.d, { name: ".agents" });
		const { report } = await f.sync();
		expect(report.actions).toEqual({ rename: 2 });
		expect(report.agentFiles.sort()).toEqual([".agents/a.md", ".agents/b.md", "AGENTS.md"]);
	});

	test("keeps local edits, and never sends anything", async () => {
		const f = await synced();
		f.write("d/a.md", "user-a");
		f.write("d/b.md", "user-b");
		f.write("mine.md", "only here");
		f.change(f.a, { content: "cloud-a2" });
		fs.unlinkSync(f.file("c.md"));
		const { report } = await f.sync(["--device", "Laptop"]);
		expect(f.disk()).toEqual([
			"c.md=cloud-c",
			"d/",
			"d/a.conflict-laptop.md=user-a",
			"d/a.md=cloud-a2",
			"d/b.md=user-b",
			"mine.md=only here",
		]);
		expect(report.notes.map((note) => note.why).sort()).toEqual(["changed-here", "only-here", "only-here"]);
		const routes = ["auth/verify", "files/download-urls", "files/list", "files/stat"];
		expect([...new Set(f.calls.map((call) => call.route))].sort()).toEqual(routes);

		// The device is remembered.
		f.change(f.b, { content: "cloud-b2" });
		await f.sync();
		expect(f.disk()).toContain("d/b.conflict-laptop.md=user-b");
	});

	test("finds an edit that has the size and the time of the old file", async () => {
		const f = await synced();
		// A whole second, because Node cannot give a file the exact time of another one.
		const time = new Date(2026, 0, 1);
		fs.utimesSync(f.file("c.md"), time, time);
		await f.sync();
		f.write("c.md", "user--c");
		fs.utimesSync(f.file("c.md"), time, time);
		f.change(f.c, { content: "cloud-c2" });
		expect((await f.sync()).code).toBe(0);
		expect(f.disk().slice(0, 2)).toEqual(["c.conflict-pc.md=user--c", "c.md=cloud-c2"]);
	});

	test("an edit right before the new bytes come is a conflict copy, and the report has it", async () => {
		const f = await synced();
		f.change(f.a, { content: "cloud-a2" });
		const { report } = await f.sync([], { SYNC_EDIT: fs.realpathSync.native(f.file("d/a.md")) });
		expect(f.disk()).toEqual([
			"c.md=cloud-c",
			"d/",
			"d/a.conflict-pc.md=typed just now",
			"d/a.md=cloud-a2",
			"d/b.md=cloud-b",
		]);
		expect(report.notes.map((note) => note.why)).toEqual(["only-here"]);
	});

	test("does not replace files that were there before the first sync", async () => {
		const f = await fixture();
		f.add("root", "same.md", "same");
		f.add("root", "other.md", "cloud");
		fs.mkdirSync(f.target);
		f.write("same.md", "same");
		f.write("other.md", "user");
		f.write("My Notes.txt", "only here");
		await f.sync();
		expect(f.disk()).toEqual(["My Notes.txt=only here", "other.conflict-pc.md=user", "other.md=cloud", "same.md=same"]);
	});

	test("access lost: unchanged files go and no copy is kept, an edit goes to the safety folder", async () => {
		const f = await synced();
		f.write("d/b.md", "user-b");
		f.write("d/new.md", "user-new");
		fs.writeFileSync(path.join(f.target + ".bonobo-sync", "tmp", "download-0123456789abcdef"), "half of cloud-a");
		f.change(f.d, { locked: true });
		const { report } = await f.sync();
		expect(f.disk()).toEqual(["c.md=cloud-c"]);
		expect(f.kept().sort()).toEqual(["user-b", "user-new"]);
		// The user must see where each file was.
		const places = report.safety.map((file) => file.replaceAll("\\", "/").split("/").slice(-2).join("/"));
		expect(places.sort()).toEqual(["d/b.md", "d/new.md"]);
		expect(report.notes).toEqual([{ why: "locked", path: "d" }]);
		// A locked folder can hold very many files. Do not ask for each of them.
		expect(new Set(f.calls.flatMap((call) => call.body.paths ?? []))).toEqual(new Set(["/notes"]));
	});

	test("access lost during a download leaves no half file", async () => {
		const f = await synced();
		f.change(f.a, { content: "cloud-a2" });
		f.remote.storage = (_id, response) => {
			response.writeHead(200, { "content-length": "8" }).write("half");
			f.change(f.d, { locked: true });
			setTimeout(() => response.destroy(), 20);
			return true;
		};
		const { code, report } = await f.sync();
		expect(code).toBe(1);
		expect(report.notes).toContainEqual({ why: "not-downloaded", path: "d/a.md" });
		expect(f.kept()).toEqual([]);
		await f.sync();
		expect(f.disk()).toEqual(["c.md=cloud-c"]);
	});

	test("a download that breaks is tried again", async () => {
		const f = await synced();
		f.change(f.a, { content: "cloud-a2" });
		f.remote.storage = (_id, response) => {
			f.remote.storage = undefined;
			response.writeHead(200, { "content-length": "8" }).write("half");
			setTimeout(() => response.destroy(), 20);
			return true;
		};
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toContain("d/a.md=cloud-a2");
		expect(f.kept()).toEqual([]);
	});

	test("loads a file once when it changes in the cloud after the list", async () => {
		const f = await synced();
		f.change(f.a, { content: "cloud-a2" });
		f.remote.api = (route) => {
			if (route === "files/download-urls") f.change(f.a, { content: "cloud-a3" });
			return false;
		};
		await f.sync();
		expect(f.disk()).toContain("d/a.md=cloud-a3");
		f.remote.api = undefined;
		expect((await f.sync()).report.actions).toEqual({});
		expect(f.gets).toHaveLength(1);
	});

	test("edits that the user makes while the round runs are kept", async () => {
		const f = await synced();
		f.change(f.a, { content: "cloud-a2" });
		f.change(f.b, { name: "renamed.md" });
		f.remote.storage = () => {
			f.remote.storage = undefined;
			f.write("d/a.md", "user-a");
			f.write("d/b.md", "user-b");
			return false;
		};
		const { code } = await f.sync();
		expect(code).toBe(0);
		expect(f.disk()).toEqual([
			"c.md=cloud-c",
			"d/",
			"d/a.conflict-pc.md=user-a",
			"d/a.md=cloud-a2",
			"d/renamed.md=user-b",
		]);
		expect((await f.sync()).report.actions).toEqual({});
	});

	test("a file that the user renames while its new version loads stays, also when a new file gets its name", async () => {
		const f = await synced();
		f.change(f.a, { content: "cloud-a2" });
		f.remote.storage = () => {
			f.remote.storage = undefined;
			fs.renameSync(f.file("d/a.md"), f.file("d/mine.md"));
			f.write("d/a.md", "user-a");
			return false;
		};
		await f.sync();
		expect(f.disk()).toEqual([
			"c.md=cloud-c",
			"d/",
			"d/a.conflict-pc.md=user-a",
			"d/a.md=cloud-a2",
			"d/b.md=cloud-b",
			"d/mine.md=cloud-a",
		]);
	});

	test("a file that changes again and again is left for the next round", async () => {
		const f = await synced();
		f.change(f.a, { content: "cloud-a2" });
		let count = 0;
		f.remote.storage = () => {
			f.write("d/a.md", `user-${++count}`);
			return false;
		};
		const { code, report } = await f.sync();
		expect([code, report.status]).toEqual([1, "partial"]);
		expect(report.notes).toContainEqual({ why: "changed", path: "d/a.md" });
		// The last text of the user is kept, and a calm round gets the cloud file.
		expect(f.disk().join("\n")).toContain(`=user-${count}`);
		f.remote.storage = undefined;
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toContain("d/a.md=cloud-a2");
	});

	test.runIf(process.platform === "win32")(
		"a file that another program holds open does not stop the others",
		async () => {
			const f = await synced();
			f.change(f.a, { content: "cloud-a2" });
			f.change(f.b, { content: "cloud-b2" });
			// Only this process can use the file: 0x10000000 is UV_FS_O_EXLOCK.
			const handle = fs.openSync(f.file("d/a.md"), fs.constants.O_RDWR | 0x10000000);
			const { code, report } = await f.sync();
			fs.closeSync(handle);
			expect(code).toBe(1);
			expect(report.notes).toEqual([{ why: "busy", path: "d/a.md" }]);
			expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/a.md=cloud-a", "d/b.md=cloud-b2"]);
			expect((await f.sync()).code).toBe(0);
			expect(f.disk()).toContain("d/a.md=cloud-a2");
		},
	);

	test.runIf(process.platform === "win32")("a file that nobody can read does not stop the others", async () => {
		const f = await synced();
		f.write("mine.md", "only here");
		const old = path.join(f.target + ".bonobo-sync", "tmp", `user-${sha256("old")}-00000000-old.md`);
		fs.writeFileSync(old, "edited");
		f.change(f.a, { content: "cloud-a2" });
		const handles = [f.file("mine.md"), old].map((file) => fs.openSync(file, fs.constants.O_RDWR | 0x10000000));
		const first = await f.sync();
		for (const handle of handles) fs.closeSync(handle);
		expect([first.code, first.report.notes]).toEqual([
			1,
			[
				{ why: "busy", path: "old.md" },
				{ why: "busy", path: "mine.md" },
			],
		]);
		expect(f.disk()).toContain("d/a.md=cloud-a2");

		const second = await f.sync();
		expect(second.code).toBe(0);
		expect(second.report.safety.map((file) => fs.readFileSync(file, "utf8"))).toEqual(["edited"]);
	});

	test.runIf(process.platform === "win32")(
		"open files that sync does not know do not stop the files like them",
		async () => {
			const f = await fixture();
			f.add("root", "a.md", "cloud-a");
			f.add("root", "b.md", "cloud-b");
			f.add("root", "c.md", "cloud-c");
			fs.mkdirSync(f.target);
			for (const name of ["a", "b", "c"]) f.write(`${name}.md`, `user-${name}`);
			// The first look can read the files. Then a program opens two of them.
			let handles: number[] | undefined;
			f.remote.storage = () => {
				handles ??= ["a.md", "b.md"].map((name) => fs.openSync(f.file(name), fs.constants.O_RDWR | 0x10000000));
				return false;
			};
			const { code, report } = await f.sync();
			for (const handle of handles!) fs.closeSync(handle);
			expect([code, report?.status]).toEqual([1, "partial"]);
			expect(report.notes).toContainEqual({ why: "busy", path: "a.md" });
			expect(report.notes).toContainEqual({ why: "busy", path: "b.md" });
			expect(f.disk()).toEqual(["a.md=user-a", "b.md=user-b", "c.conflict-pc.md=user-c", "c.md=cloud-c"]);
		},
	);

	test("a file that is still uploading is listed, and comes when it is complete", async () => {
		const f = await synced();
		f.change(f.a, { gone: true });
		const next = f.add(f.d, "a.md", "cloud-next");
		f.change(next, { pending: true });
		const { code, report } = await f.sync();
		expect(code).toBe(1);
		expect(report).toMatchObject({ status: "partial", notes: [{ why: "pending", path: "d/a.md" }] });
		// The server does not say if the old file is in the Trash or in a place that this key cannot open. So it goes.
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/b.md=cloud-b"]);
		f.change(next, { pending: false });
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/a.md=cloud-next", "d/b.md=cloud-b"]);
	});

	test("a cloud item that cannot be on this disk is listed and not written", async () => {
		const f = await fixture();
		f.add(f.add("root", "../outside"), "a.md", "bad");
		f.add("root", "claude.md", "for another agent");
		// A folder with this name would be the state of another sync, and that stops each next round.
		f.add(f.add("root", "old.bonobo-sync"), "a.md", "state");
		f.add("root", "readme.md", "lower");
		f.add("root", "README.md", "upper");
		f.add("root", "ok.md", "ok");
		const { report } = await f.sync();
		const disk = f.disk();
		expect(disk).toContain("ok.md=ok");
		expect(disk.some((name) => name.includes("claude"))).toBe(false);
		expect(fs.readdirSync(f.folder).sort()).toEqual(["copy", "copy.bonobo-sync"]);
		expect(report.notes).toContainEqual({ why: "name-refused", path: "../outside" });
		expect(report.notes).toContainEqual({ why: "skipped", path: "claude.md" });
		expect(report.notes).toContainEqual({ why: "skipped", path: "old.bonobo-sync" });
		expect(disk.some((name) => name.includes("bonobo-sync"))).toBe(false);
		// On a disk that ignores upper and lower case, only one of the two files can be there.
		const readmes = disk.filter((name) => /^readme/iu.test(name));
		const isOneFile = readmes.length === 1;
		expect(report.notes.some((note) => note.why === "name-clash")).toBe(isOneFile);
		expect(readmes).toEqual(isOneFile ? ["readme.md=lower"] : ["README.md=upper", "readme.md=lower"]);
	});

	test("a name that is skipped from now on stays on both sides", async () => {
		const f = await synced();
		const { report } = await f.sync(["--exclude", "D", "--exclude", "c.*"]);
		expect(report.actions).toEqual({});
		f.change(f.a, { content: "cloud-a2" });
		f.change(f.c, { gone: true });
		fs.renameSync(f.file("d/a.md"), f.file("a.md"));
		// The names are remembered.
		expect((await f.sync()).report.actions).toEqual({});
		expect(f.disk()).toEqual(["a.md=cloud-a", "c.md=cloud-c", "d/", "d/b.md=cloud-b"]);
		await f.sync(["--exclude", ""]);
		expect(f.disk()).toEqual(["d/", "d/a.md=cloud-a2", "d/b.md=cloud-b"]);
	});

	test.runIf(process.platform === "win32")("works in a folder whose real path has another root", async () => {
		const f = await synced();
		const { code, report } = await f.sync([], {}, path.toNamespacedPath(f.target));
		expect([code, report?.actions]).toEqual([0, {}]);
	});

	test("counts only the files that it writes when it looks at the free space", async () => {
		const f = await fixture();
		const text = "ten bytes.";
		f.add(f.add("root", "videos"), "big.md", "a text that is too long");
		fs.mkdirSync(f.target);
		for (const name of ["here-1.md", "here-2.md", "here-3.md"]) {
			f.add("root", name, text);
			f.write(name, text);
		}
		f.add("root", "small.md", "small");
		// The files that are here are loaded only to compare them. There is space for one of them at a time.
		const { code } = await f.sync(["--exclude", "videos"], { SYNC_FREE_BYTES: "15" });
		expect(code).toBe(0);
		expect(f.disk()).toEqual([...[1, 2, 3].map((n) => `here-${n}.md=${text}`), "small.md=small"]);
		// The small file is loaded one time, together with the first of the others.
		const batches = f.calls.filter((call) => call.route === "files/download-urls");
		expect(batches.map((call) => call.body.fileNodeIds!.length)).toEqual([2, 1, 1]);
	});

	test("a file that is too big for the disk does not stop the others", async () => {
		const f = await synced();
		const big = "a text that is too long";
		f.add("root", "video.md", big);
		f.add("root", "mine.md", big);
		f.write("mine.md", "only here");
		f.change(f.a, { content: "cloud-a2" });
		const { code, report } = await f.sync([], { SYNC_FREE_BYTES: "10" });
		expect([code, report.status]).toEqual([1, "partial"]);
		expect(report.notes.filter((note) => note.why === "no-space").map((note) => note.path)).toEqual([
			"mine.md",
			"video.md",
		]);
		expect(f.disk()).toContain("d/a.md=cloud-a2");
		expect(f.gets).toEqual([f.a]);
	});

	test("--exclude refuses a path, because it would never fit a name", async () => {
		const f = await fixture();
		for (const name of ["videos/", "d\\a.md"]) expect((await f.sync(["--exclude", name])).code, name).toBe(2);
		expect(f.calls).toEqual([]);
	});

	test("a file is also skipped by the name that it has here", async () => {
		const f = await synced();
		// A round that stops in the middle can leave a file at another place, with that place in its row.
		const database = new DatabaseSync(path.join(f.target + ".bonobo-sync", "state.sqlite"));
		const localPlace = JSON.stringify({ parentId: f.d, name: "x.md", aside: true });
		database.prepare("UPDATE base SET row = json_set(row, '$.localPlace', json(?)) WHERE id = ?").run(localPlace, f.a);
		database.close();
		fs.renameSync(f.file("d/a.md"), f.file("d/x.md"));
		const { report } = await f.sync(["--exclude", "x.md"]);
		expect(report.actions).toEqual({});
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/b.md=cloud-b", "d/x.md=cloud-a"]);
	});
});

describe("sync reads the cloud", () => {
	test("keeps a file that one list does not show and stat still finds", async () => {
		const f = await synced();
		f.remote.api = (route, _body, response) => {
			if (route !== "files/list") return false;
			json(response, { items: f.listed().filter((row) => row.nodeId !== f.a), isDone: true, cursor: null });
			return true;
		};
		const { report } = await f.sync();
		expect([report.status, report.actions]).toEqual(["complete", {}]);
		expect(f.disk()).toEqual(ALL);
	});

	test("removes a file that the list does not show and stat shows as locked", async () => {
		const f = await synced();
		f.remote.api = (route, _body, response) => {
			if (route !== "files/list") return false;
			f.change(f.a, { locked: true });
			json(response, { items: f.listed().filter((row) => row.nodeId !== f.a), isDone: true, cursor: null });
			return true;
		};
		await f.sync();
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/b.md=cloud-b"]);
	});

	test("stops at an answer that it does not understand, and changes nothing", async () => {
		const f = await synced();
		f.change(f.a, { content: "cloud-a2" });
		f.change(f.c, { gone: true });
		const [row] = f.listed();
		const page = { items: f.listed(), isDone: true, cursor: null };
		for (const [route, answer] of [
			["files/list", null],
			["files/list", { items: [] }],
			["files/list", { isDone: true }],
			["files/list", { items: [], isDone: false, cursor: null }],
			["files/list", { items: [], isDone: false, cursor: "always the same" }],
			["files/list", { ...page, items: [null] }],
			["files/list", { ...page, items: [{ ...row, name: undefined }] }],
			["files/list", { ...page, items: [{ ...row, locked: undefined }] }],
			["files/list", { ...page, items: [{ ...row, kind: "link" }] }],
			["files/stat", null],
			["files/stat", { items: [] }],
			["files/download-urls", null],
			["files/download-urls", { items: [] }],
		] as const) {
			f.remote.api = (asked, _body, response) => {
				if (asked !== route) return false;
				json(response, answer);
				return true;
			};
			const { code, report } = await f.sync();
			expect([code, report.runError?.code], route + JSON.stringify(answer)).toEqual([1, "invalid_response"]);
			// The cloud file that is gone goes before the download that fails.
			if (route !== "files/download-urls") expect(f.disk()).toEqual(ALL);
		}

		// The folder itself is found, and the answer about the missing file is not complete.
		f.change(f.b, { gone: true });
		const before = f.disk();
		f.remote.api = (route, body, response) => {
			if (route !== "files/stat" || body.paths![0] === "/notes") return false;
			json(response, { items: [] });
			return true;
		};
		expect((await f.sync()).report.runError?.code).toBe("invalid_response");
		expect(f.disk()).toEqual(before);
	});

	test("does not save bytes without their version", async () => {
		const f = await synced();
		f.change(f.a, { content: "cloud-a2" });
		f.remote.api = (route, _body, response) => {
			if (route !== "files/download-urls") return false;
			const link = { fileNodeId: f.a, url: `${f.storage}/${f.a}`, expiresAt: Date.now() + 900_000 };
			json(response, { items: [link], errors: [] });
			return true;
		};
		const { report } = await f.sync();
		expect(report.notes).toEqual([{ why: "not-downloaded", path: "d/a.md" }]);
		expect(f.disk()).toEqual(ALL);
	});

	test("lists again before it removes a file, because the file can move while the list runs", async () => {
		const f = await synced();
		f.change(f.a, { parentId: "root", name: "moved.md" });
		let lists = 0;
		f.remote.api = (route, _body, response) => {
			if (route !== "files/list" || ++lists > 1) return false;
			json(response, { items: f.listed().filter((row) => row.nodeId !== f.a), isDone: true, cursor: null });
			return true;
		};
		const { report } = await f.sync();
		expect(report.actions).toEqual({ rename: 1 });
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/b.md=cloud-b", "moved.md=cloud-a"]);
	});

	test("does not take a file away when the list shows it without its new folder", async () => {
		const f = await synced();
		const e = f.add("root", "e");
		f.change(f.a, { parentId: e });
		let lists = 0;
		f.remote.api = (route, _body, response) => {
			if (route !== "files/list" || ++lists > 1) return false;
			json(response, { items: f.listed().filter((row) => row.nodeId !== e), isDone: true, cursor: null });
			return true;
		};
		const { report } = await f.sync();
		expect(report.actions).toEqual({ "make-folder": 1, rename: 1 });
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/b.md=cloud-b", "e/", "e/a.md=cloud-a"]);
	});

	test("stops when the server does not send the fields that sync needs", async () => {
		const f = await synced();
		f.remote.api = (route, _body, response) => {
			if (route !== "files/list") return false;
			const items = f.listed().map(({ contentVersion: _version, parentNodeId: _parent, ...row }) => row);
			json(response, { items, isDone: true, cursor: null });
			return true;
		};
		const { code, report } = await f.sync();
		expect([code, report.runError!.code]).toEqual([1, "old_server"]);
		expect(f.disk()).toEqual(ALL);
	});
});

describe("sync stops and changes nothing", () => {
	test("when the key or the cloud folder is not the one of the last sync", async () => {
		const f = await synced();
		const [key, root] = [{ ...f.remote.key }, { ...f.remote.root }];
		// If a round went on with these, it would remove every file.
		for (const item of f.items.values()) item.gone = true;
		for (const [changes, code] of [
			[{ key: { organizationId: "o2" } }, "other_source"],
			[{ key: { workspaceId: "w2" } }, "other_source"],
			[{ key: { sponsorUserId: "u2" } }, "other_source"],
			[{ key: { serviceAccountId: "s1" } }, "other_source"],
			[{ root: { nodeId: "another-folder" } }, "other_source"],
			[{ root: { locked: true } }, "permission_denied"],
			[{ root: { isMissing: true } }, "missing_folder"],
		] as const) {
			f.remote.key = { ...key, ...("key" in changes ? changes.key : {}) };
			f.remote.root = { ...root, ...("root" in changes ? changes.root : {}) };
			const { code: exitCode, report } = await f.sync();
			expect([exitCode, report.runError?.code], JSON.stringify(changes)).toEqual([1, code]);
			expect(f.disk()).toEqual(ALL);
		}
		[f.remote.key, f.remote.root] = [key, root];
		const { report } = await f.sync([], { T3_API_ORIGIN: f.api.replace("127.0.0.1", "localhost") });
		expect(report.runError?.code).toBe("other_source");
		expect(f.disk()).toEqual(ALL);
	});

	test("when there is no network, with an exit code of its own", async () => {
		const f = await synced();
		const { code, report } = await f.sync([], { T3_API_ORIGIN: "http://127.0.0.1:1" });
		expect([code, report.runError?.code]).toEqual([3, "network_error"]);
		expect(f.disk()).toEqual(ALL);
	});

	test("when another folder takes the path in the cloud while it is listed", async () => {
		const f = await synced();
		f.remote.api = (route) => {
			if (route === "files/list") f.remote.root.nodeId = "another-folder";
			return false;
		};
		for (const item of f.items.values()) item.gone = true;
		const { report } = await f.sync();
		expect(report.runError!.code).toBe("source_changed");
		expect(f.disk()).toEqual(ALL);
	});

	test("when the local folder is missing, empty, or another folder", async () => {
		const f = await synced();
		const away = path.join(f.folder, "away");
		fs.renameSync(f.target, away);
		for (const prepare of [() => {}, () => fs.mkdirSync(f.target), () => f.write("other.md", "another folder")]) {
			prepare();
			const { code, report } = await f.sync();
			expect([code, report.runError?.code]).toEqual([1, "folder_lost"]);
		}
		expect(f.disk()).toEqual(["other.md=another folder"]);

		fs.rmSync(f.target, { recursive: true });
		fs.renameSync(away, f.target);
		const { report } = await f.sync();
		expect([report.status, report.actions]).toEqual(["complete", {}]);
		for (const name of fs.readdirSync(f.target)) fs.rmSync(f.file(name), { recursive: true });
		expect((await f.sync()).report.runError?.code).toBe("folder_lost");
	});

	test("when the folder shares files with another sync", async () => {
		const f = await synced();
		const inside = [f.file("d"), f.file("new/copy"), path.join(f.target + ".bonobo-sync", "copy")];
		for (const destination of [...inside, f.folder]) {
			const { code, report } = await f.sync([], {}, destination);
			expect([code, report.runError?.code], destination).toEqual([1, "unsafe_path"]);
		}
		expect(f.disk()).toEqual(ALL);
	});

	test("when another sync writes the same folder", async () => {
		const f = await synced();
		f.change(f.a, { content: "cloud-a2" });
		let second: Awaited<ReturnType<typeof f.sync>> | undefined;
		f.remote.storage = (id, response) => {
			void f.sync().then((result) => {
				second = result;
				response.end(f.items.get(id)!.content);
			});
			return true;
		};
		expect((await f.sync()).code).toBe(0);
		expect(second!.report.runError!.code).toBe("busy");
	});

	test("when the disk is too small for the files", async () => {
		const f = await synced();
		f.change(f.a, { content: "a longer text" });
		f.change(f.b, { content: "a longer text" });
		const { report } = await f.sync([], { SYNC_FREE_BYTES: "25" });
		expect(report.runError!.code).toBe("disk_full");
		expect(f.gets).toEqual([]);
		expect((await f.sync([], { SYNC_FREE_BYTES: "26" })).code).toBe(0);
	});

	test("a disk without space for the new files does not keep files whose access is lost", async () => {
		const small: Record<string, string>[] = [{ SYNC_FREE_BYTES: "5" }, { SYNC_DISK_FULL: "1" }];
		for (const env of small) {
			const f = await synced();
			f.change(f.d, { locked: true });
			f.change(f.c, { name: "renamed.md" });
			f.add("root", "new-1.md", "text");
			f.add("root", "new-2.md", "text");
			const { report } = await f.sync([], env);
			expect(report.runError!.code).toBe("disk_full");
			expect(f.disk()).toEqual(["renamed.md=cloud-c"]);
		}
	});

	test("when the disk becomes full during a download", async () => {
		const f = await synced();
		f.change(f.a, { content: "cloud-a2" });
		f.change(f.b, { content: "cloud-b2" });
		const { report } = await f.sync([], { SYNC_DISK_FULL: "1" });
		expect(report.runError!.code).toBe("disk_full");
		expect(f.disk()).toEqual(ALL);
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/a.md=cloud-a2", "d/b.md=cloud-b2"]);
	});
});

/**
 * The rule for each item that cannot be done now: it never stops, hides or delays the others for long. The round always
 * ends, frees the lock, and names the item with its reason.
 */
describe("sync with a stuck item", () => {
	const LIMIT_MS = 60_000;

	/**
	 * A synced folder with the files of one stuck item, and four other changes that each round must do: an update, a new
	 * file, a file whose access is lost, and two files that change their names with each other.
	 */
	async function with_others(add_stuck: (f: Awaited<ReturnType<typeof fixture>>) => () => void) {
		const f = await fixture();
		const [text, secret, one, two] = ["text", "secret", "one", "two"].map((name) =>
			f.add("root", `other-${name}.md`, `cloud-${name}`),
		);
		const change_stuck = add_stuck(f);
		expect((await f.sync()).code).toBe(0);
		f.change(text!, { content: "cloud-text2" });
		f.change(secret!, { locked: true });
		f.change(one!, { name: "other-two.md" });
		f.change(two!, { name: "other-one.md" });
		f.add("root", "other-new.md", "cloud-new");
		change_stuck();
		return f;
	}
	const OTHERS = [
		"other-new.md=cloud-new",
		"other-one.md=cloud-two",
		"other-text.md=cloud-text2",
		"other-two.md=cloud-one",
	];
	const others_of = (disk: string[]) => disk.filter((name) => name.startsWith("other-"));

	type Kind = {
		/** What must be on the disk after a good round, next to the other files. */
		end: string[];
		/** The path of the stuck item in the report. */
		path: string;
		/** The call on the disk that does the work of this action. Without it, no failure of the disk can stop the action. */
		fault?: Omit<Fault, "code">;
		/** The new path can be too long. */
		isNewPath: boolean;
		/** It loads this file. */
		loads?: string;
		/** The note in the report, when it is another one than for the other kinds. */
		note?: { why: string; code: string };
		/** An edit of the user that must never be lost. */
		edit?: string;
		add: (f: Awaited<ReturnType<typeof fixture>>) => () => void;
	};
	const locked = (f: Awaited<ReturnType<typeof fixture>>, id: string) => () => f.change(id, { locked: true });
	const KINDS: Record<string, Kind> = {
		"write over a file": {
			end: ["s.md=new"],
			path: "s.md",
			fault: { on: ["renameSync"], path: "/s\\.md$" },
			isNewPath: true,
			loads: "s.md",
			add: (f) => {
				const id = f.add("root", "s.md", "old");
				return () => f.change(id, { content: "new" });
			},
		},
		"write a new file": {
			end: ["s.md=new"],
			path: "s.md",
			fault: { on: ["linkSync"], path: "/s\\.md$" },
			isNewPath: true,
			loads: "s.md",
			add: (f) => () => void f.add("root", "s.md", "new"),
		},
		"make a folder": {
			end: ["s/", "s/in.md=new"],
			path: "s",
			fault: { on: ["mkdirSync"], path: "/s$" },
			isNewPath: true,
			add: (f) => () => void f.add(f.add("root", "s"), "in.md", "new"),
		},
		fetch: {
			end: ["s.conflict-pc.md=mine", "s.md=new"],
			path: "s.md",
			isNewPath: false,
			loads: "s.md",
			edit: "mine",
			add: (f) => () => {
				f.add("root", "s.md", "new");
				f.write("s.md", "mine");
			},
		},
		"rename a file": {
			end: ["t.md=old"],
			path: "s.md",
			fault: { on: ["linkSync"], path: "/s\\.md$" },
			isNewPath: true,
			add: (f) => {
				const id = f.add("root", "s.md", "old");
				return () => f.change(id, { name: "t.md" });
			},
		},
		"rename a folder": {
			end: ["t/", "t/in.md=new"],
			path: "s",
			fault: { on: ["renameSync"], path: "/s$" },
			isNewPath: true,
			add: (f) => {
				const id = f.add("root", "s");
				const inside = f.add(id, "in.md", "old");
				return () => {
					f.change(id, { name: "t" });
					f.change(inside, { content: "new" });
				};
			},
		},
		park: {
			end: ["s-1.md=two", "s-2.md=one"],
			path: "s-1.md",
			fault: { on: ["linkSync"], path: "/s-1\\.md$" },
			isNewPath: true,
			add: (f) => {
				const [one, two] = [f.add("root", "s-1.md", "one"), f.add("root", "s-2.md", "two")];
				return () => {
					f.change(one, { name: "s-2.md" });
					f.change(two, { name: "s-1.md" });
				};
			},
		},
		"remove a file": {
			end: [],
			path: "s.md",
			fault: { on: ["renameSync"], path: "/s\\.md$" },
			isNewPath: true,
			add: (f) => locked(f, f.add("root", "s.md", "old")),
		},
		"remove a file that nobody can delete": {
			end: [],
			path: "s.md",
			fault: { on: ["openSync", "createReadStream"], path: "/user-[^/]*-s\\.md$" },
			isNewPath: false,
			add: (f) => locked(f, f.add("root", "s.md", "old")),
		},
		"remove a file that nobody can delete or put back": {
			end: [],
			path: "s.md",
			fault: { on: ["openSync", "createReadStream", "unlinkSync"], path: "/user-[^/]*-s\\.md$" },
			isNewPath: false,
			note: { why: "failed", code: "waits_in_tmp" },
			add: (f) => locked(f, f.add("root", "s.md", "old")),
		},
		"remove a folder": {
			end: [],
			path: "s",
			fault: { on: ["rmdirSync"], path: "/s$" },
			isNewPath: false,
			add: (f) => {
				const id = f.add("root", "s");
				return () => f.change(id, { gone: true });
			},
		},
		"set aside": {
			end: ["s.conflict-pc.md=mine", "s.md=new"],
			path: "s.md",
			fault: { on: ["linkSync"], path: "/s\\.md$" },
			isNewPath: true,
			edit: "mine",
			add: (f) => {
				const id = f.add("root", "s.md", "old");
				return () => {
					f.change(id, { content: "new" });
					f.write("s.md", "mine");
				};
			},
		},
		"to safety": {
			end: [],
			path: "s.md",
			fault: { on: ["renameSync"], path: "/s\\.md$" },
			isNewPath: true,
			edit: "mine",
			add: (f) => {
				const id = f.add("root", "s.md", "old");
				return () => {
					f.change(id, { locked: true });
					f.write("s.md", "mine");
				};
			},
		},
		"clean up an edit in tmp": {
			end: [],
			path: "s.md",
			fault: { on: ["renameSync"], path: "/user-[^/]*-s\\.md$" },
			isNewPath: true,
			edit: "mine",
			add: (f) => () => {
				const name = `user-${sha256("old")}-00000000-s.md`;
				fs.writeFileSync(path.join(f.target + ".bonobo-sync", "tmp", name), "mine");
			},
		},
		"clean up a download in tmp": {
			end: [],
			path: "download-00",
			fault: { on: ["rmSync"], path: "/download-00$" },
			isNewPath: false,
			add: (f) => () => fs.writeFileSync(path.join(f.target + ".bonobo-sync", "tmp", "download-00"), "half"),
		},
	};
	// These pairs cannot happen:
	// - Another program in the way, an error of the disk: "fetch" changes nothing in the folder. It only loads.
	// - A bad new path: "fetch", "remove a folder" and the clean-up of a download make no new path.
	// - A failed load, a server error for the link: only "write" and "fetch" load a file.
	const FAILURES = {
		busy: (kind: Kind) => kind.fault && { code: "EBUSY", note: { why: "busy" } },
		"disk error": (kind: Kind) => kind.fault && { code: "EIO", note: { why: "failed", code: "EIO" } },
		"bad path": (kind: Kind) =>
			kind.fault && kind.isNewPath && { code: "ENAMETOOLONG", note: { why: "failed", code: "ENAMETOOLONG" } },
		"failed load": (kind: Kind) => kind.loads && { storage: 404, note: { why: "not-downloaded" } },
		"server error": (kind: Kind) => kind.loads && { api: 500, note: { why: "not-downloaded" } },
	};
	const PAIRS = Object.entries(KINDS).flatMap(([name, kind]) =>
		Object.entries(FAILURES).flatMap(([failure, make]) => {
			const how = make(kind);
			return how ? [{ title: `${name}: ${failure}`, kind, how }] : [];
		}),
	);

	test("each kind of action with each kind of failure", { timeout: 120_000 }, async () => {
		expect(PAIRS).toHaveLength(44);
		const wrong: unknown[] = [];
		const queue = [...PAIRS];
		async function work() {
			for (let pair = queue.shift(); pair; pair = queue.shift()) {
				const { title, kind, how } = pair;
				const f = await with_others(kind.add);
				const is_stuck = (id: string) => f.items.get(id)!.name === kind.loads;
				if ("storage" in how) {
					f.remote.storage = (id, response) => {
						if (is_stuck(id)) response.writeHead(how.storage).end();
						return is_stuck(id);
					};
				}
				if ("api" in how) {
					f.remote.api = (route, body, response) => {
						const isBroken = route === "files/download-urls" && body.fileNodeIds!.some(is_stuck);
						if (isBroken) json(response, { message: "Internal error" }, how.api);
						return isBroken;
					};
				}
				const faults = "code" in how && how.code ? [{ ...kind.fault!, code: how.code }] : [];
				const first = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults) });
				const found = {
					code: first.code,
					others: others_of(f.disk()),
					isInTime: first.waitedMs <= LIMIT_MS,
					// The planner can have a second note, for example that a file is locked.
					isNamed: first.report.notes.some((note) =>
						isDeepStrictEqual(note, { ...(kind.note ?? how.note), path: kind.path }),
					),
					hasEdit: !kind.edit || [...f.disk().map((name) => name.split("=")[1]), ...f.kept()].includes(kind.edit),
				};
				const right = {
					code: 1,
					others: OTHERS,
					isInTime: true,
					isNamed: true,
					hasEdit: true,
				};
				if (JSON.stringify(found) !== JSON.stringify(right)) wrong.push({ title, found, report: first.report });

				// The lock is free, and a round without the failure does the rest.
				f.remote.storage = undefined;
				f.remote.api = undefined;
				const second = await f.sync();
				const [disk, kept] = [f.disk(), f.kept()];
				const isEnd = JSON.stringify(disk) === JSON.stringify([...OTHERS, ...kind.end].sort());
				const isKept = !kind.edit || [...disk.map((name) => name.split("=")[1]), ...kept].includes(kind.edit);
				if (second.code !== 0 || !isEnd || !isKept) wrong.push({ title, code: second.code, disk, kept });
			}
		}
		await Promise.all(Array.from({ length: 6 }, work));
		expect(wrong).toEqual([]);
	});

	test("a folder that cannot get its new name does not keep what is inside", async () => {
		const f = await synced();
		f.change(f.d, { name: "e" });
		f.change(f.a, { locked: true });
		f.change(f.b, { content: "cloud-b2" });
		const faults: Fault[] = [{ on: ["renameSync"], path: "/d$", code: "EPERM" }];
		const { report } = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults) });
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/b.md=cloud-b2"]);
		expect(report.notes).toEqual([
			{ why: "locked", path: "e/a.md" },
			{ why: "busy", path: "d" },
		]);
	});

	test.runIf(process.platform === "win32")(
		"a link at the old name of a folder does not keep the files of the folder",
		async () => {
			const f = await synced();
			const outside = path.join(f.folder, "outside");
			fs.mkdirSync(outside);
			fs.renameSync(f.file("d"), f.file("mine"));
			fs.symlinkSync(outside, f.file("d"), "junction");
			f.change(f.d, { locked: true });
			f.write("mine/b.md", "user-b");
			await f.sync();
			expect(fs.readdirSync(f.target).sort()).toEqual(["c.md", "d"]);
			expect(f.kept()).toEqual(["user-b"]);
		},
	);

	test("a download that another program has open does not stop the round", async () => {
		const f = await synced();
		f.add("root", "mine.md", "cloud-mine");
		f.write("mine.md", "cloud-mine");
		f.change(f.a, { content: "cloud-a2" });
		const faults: Fault[] = [
			{ on: ["rmSync"], path: "/download-", code: "EBUSY" },
			// The old bytes of a replaced file.
			{ on: ["openSync", "createReadStream"], path: "/user-[^/]*-a\\.md$", code: "EIO" },
		];
		const { code } = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults) });
		expect(code).toBe(0);
		expect(f.disk()).toContain("d/a.md=cloud-a2");
		// The next round deletes what is left.
		expect((await f.sync()).code).toBe(0);
		expect(f.kept()).toEqual([]);
	});

	test("a state that cannot be closed does not keep the lock", async () => {
		const f = await synced();
		expect((await f.sync([], { SYNC_CLOSE_FAILS: "1" })).code).toBe(0);
		expect((await f.sync()).code).toBe(0);
	});

	test("a local file with a broken place on the disk does not stop the others", async () => {
		const f = await synced();
		f.write("mine.md", "only here");
		f.change(f.a, { content: "cloud-a2" });
		f.change(f.b, { locked: true });
		const faults: Fault[] = [{ on: ["promises.readFile", "lstatSync"], path: "/mine\\.md$", code: "EIO" }];
		const { report } = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults) });
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/a.md=cloud-a2", "mine.md=only here"]);
		expect([report.status, report.notes]).toEqual([
			"partial",
			[
				{ why: "locked", path: "d/b.md" },
				{ why: "cannot-read", path: "mine.md" },
			],
		]);
	});

	test("files that break the call for the links are left alone, with few calls", async () => {
		// In one half, in both halves, and all of them.
		for (const [bad, calls] of [
			[["f3.md"], 14],
			[["f3.md", "f17.md"], 25],
			[Array.from({ length: 20 }, (_, index) => `f${index}.md`), 25],
		] as const) {
			const f = await synced();
			f.change(f.a, { gone: true });
			for (let index = 0; index < 20; index++) f.add("root", `f${index}.md`, "new");
			f.remote.api = (route, body, response) => {
				const names = body.fileNodeIds?.map((id) => f.items.get(id)!.name) ?? [];
				const isBroken = names.some((name) => (bad as readonly string[]).includes(name));
				if (isBroken) json(response, { message: "Internal error" }, 500);
				return isBroken && route === "files/download-urls";
			};
			const { report, waitedMs } = await f.sync();
			const asked = f.calls.filter((call) => call.route === "files/download-urls").length;
			// `auth/verify` is asked one time at the start of each round.
			const plain = f.calls.filter((call) => call.route === "auth/verify").length - 1;
			expect(asked + plain).toBe(calls);
			expect(f.disk().filter((name) => name.startsWith("f"))).toHaveLength(20 - bad.length);
			const left = report.notes.filter((note) => note.why === "not-downloaded").map((note) => note.path);
			expect(left.sort()).toEqual([...bad].sort());
			expect(waitedMs).toBeLessThanOrEqual(LIMIT_MS);
			expect(f.disk()).not.toContain("d/a.md=cloud-a");
			// No link for a full batch: the server is not right, and nothing more is asked.
			expect(report.status).toBe(bad.length === 20 ? "stopped" : "partial");
		}
	});

	test("a server that is down gets few calls, and the round stops", async () => {
		const f = await synced();
		for (let index = 0; index < 60; index++) f.add("root", `f${index}.md`, "new");
		f.change(f.a, { locked: true });
		const faults: Fault[] = [{ on: ["renameSync"], path: "/a\\.md$", code: "EBUSY" }];
		let isDown = false;
		f.remote.api = (route, _body, response) => {
			isDown ||= route === "files/download-urls";
			if (isDown) json(response, { message: "Internal error" }, 500);
			return isDown;
		};
		const { report } = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults) });
		const first = f.calls.findIndex((call) => call.route === "files/download-urls");
		expect(f.calls.slice(first)).toHaveLength(9);
		expect(report).toMatchObject({ status: "stopped", runError: { code: "api_error" } });
		// The report names what was stuck before the round stopped.
		expect(report.notes).toContainEqual({ why: "busy", path: "d/a.md" });
	});

	test("a path that breaks the question about missing files does not stop the round", async () => {
		const f = await synced();
		f.change(f.a, { gone: true });
		f.change(f.b, { content: "cloud-b2" });
		f.remote.api = (route, body, response) => {
			const isBroken = route === "files/stat" && body.paths!.includes("/notes/d/a.md");
			if (isBroken) json(response, { message: "Internal error" }, 500);
			return isBroken;
		};
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/b.md=cloud-b2"]);
	});

	test("many stuck files share one time limit", async () => {
		const f = await synced();
		for (let index = 0; index < 200; index++) f.add(f.d, `new-${index}.md`, "new");
		f.add("root", "last.md", "last");
		const faults: Fault[] = [{ on: ["linkSync"], path: "/d/new-", code: "EPERM" }];
		const { report, waitedMs } = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults) });
		// The pace of the download limit is no waiting for a stuck file: 201 files are 91 seconds.
		expect(waitedMs).toBeLessThanOrEqual(LIMIT_MS + 95_000);
		expect(report.notes.filter((note) => note.why === "busy")).toHaveLength(200);
		expect(f.disk()).toContain("last.md=last");
	});

	test("a round without time left names the files that it is not sure about", async () => {
		const f = await synced();
		for (let index = 0; index < 7; index++) {
			fs.writeFileSync(path.join(f.target + ".bonobo-sync", "tmp", `download-${index}`), "half");
		}
		fs.rmSync(f.file("c.md"));
		f.write("mine.md", "typed just now");
		const faults: Fault[] = [{ on: ["rmSync"], path: "/download-\\d$", code: "EBUSY" }];
		const { report, waitedMs } = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults) });
		expect(waitedMs).toBeLessThanOrEqual(LIMIT_MS);
		expect(report.status).toBe("partial");
		expect(report.notes).toContainEqual({ why: "changed", path: "c.md" });
		expect(report.notes).toContainEqual({ why: "busy", path: "mine.md" });
	});

	test("downloads that send nothing share the same time limit", { timeout: 30_000 }, async () => {
		const f = await synced();
		for (let index = 0; index < 8; index++) f.add("root", `silent-${index}.md`, "new");
		f.change(f.a, { content: "cloud-a2" });
		f.remote.storage = (id) => f.items.get(id)!.name.startsWith("silent");
		const { report, waitedMs } = await f.sync([], { SYNC_SILENT: "1" });
		// Four at a time: 30 seconds for the first ones, then 10 for each other one. The clock of the test adds up what
		// really runs at the same time. The new files of this test had to be quiet first.
		expect(waitedMs).toBeLessThanOrEqual(5 * 30_000 + 3 * 10_000 + 10_000);
		expect(report.notes).toHaveLength(8);
		expect(f.disk()).toContain("d/a.md=cloud-a2");
	});

	test("nothing more is loaded when storage sends nothing for a full batch", { timeout: 30_000 }, async () => {
		const f = await synced();
		for (let index = 0; index < 50; index++) f.add("root", `silent-${index}.md`, "new");
		f.change(f.a, { locked: true });
		f.remote.storage = (_id, response) => Boolean(response.destroy());
		const { report } = await f.sync();
		expect(report).toMatchObject({ status: "stopped", runError: { code: "storage_interrupted" } });
		expect(f.gets.length).toBeLessThanOrEqual(5 * 20);
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/b.md=cloud-b"]);
	});

	test("a full disk does not hide the files that are stuck for another reason", async () => {
		const f = await synced();
		f.change(f.a, { locked: true });
		f.add("root", "new-1.md", "text");
		f.add("root", "new-2.md", "text");
		const faults: Fault[] = [{ on: ["renameSync"], path: "/a\\.md$", code: "EBUSY" }];
		const { report } = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults), SYNC_FREE_BYTES: "5" });
		expect(report.runError!.code).toBe("disk_full");
		expect(report.notes).toContainEqual({ why: "busy", path: "d/a.md" });
	});

	test("a move that was cut in two and an open file do not stop the round", async () => {
		const f = await synced();
		// Sync was killed after it gave the file its new name, and before it took the old name away.
		fs.linkSync(f.file("c.md"), f.file("moved.md"));
		const database = new DatabaseSync(path.join(f.target + ".bonobo-sync", "state.sqlite"));
		const move = JSON.stringify({ from: "c.md", to: "moved.md" });
		database.prepare("INSERT INTO about (id, row) VALUES ('move', ?)").run(move);
		database.close();
		f.change(f.c, { name: "moved.md" });
		f.change(f.a, { locked: true });
		// Windows does not delete the name that a program opened. The other name of the same file can go.
		const faults: Fault[] = [{ on: ["unlinkSync"], path: "/c\\.md$", code: "EBUSY" }];
		const { report } = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults) });
		expect(report.notes).toContainEqual({ why: "busy", path: "c.md" });
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/b.md=cloud-b"]);
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toEqual(["d/", "d/b.md=cloud-b", "moved.md=cloud-c"]);
	});

	test("an item that waits for the place of a stuck one is named too", async () => {
		const f = await synced();
		f.change(f.a, { name: "z.md" });
		f.change(f.b, { name: "a.md" });
		const faults: Fault[] = [{ on: ["linkSync"], path: "/a\\.md$", code: "EBUSY" }];
		const { report } = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults) });
		expect(report.notes.sort((x, y) => (x.path < y.path ? -1 : 1))).toEqual([
			{ why: "busy", path: "d/a.md" },
			{ why: "waiting", path: "d/b.md" },
		]);
	});

	test("a very long path of the synced folder works", async () => {
		const f = await fixture();
		f.add("root", "a.md", "cloud-a");
		const destination = path.join(f.folder, "n".repeat(100), "m".repeat(100), "copy");
		expect((await f.sync([], {}, destination)).code).toBe(0);
		expect(fs.readdirSync(destination)).toEqual(["a.md"]);
	});
});

describe("sync after a kill", () => {
	/**
	 * A folder in which one round does each kind of action.
	 */
	async function changed_folder() {
		const f = await synced();
		const swap = [f.add("root", "one.md", "cloud-1"), f.add("root", "two.md", "cloud-2")];
		const moved = f.add("root", "moved");
		f.add(moved, "inside.md", "cloud-inside");
		const secret = f.add("root", "secret");
		f.add(secret, "same.md", "cloud-same");
		f.add(secret, "edited.md", "cloud-edited");
		const old = f.add("root", "old.md", "cloud-old");
		const both = f.add("root", "both.md", "cloud-both");
		await f.sync();

		f.change(f.a, { content: "cloud-a2" });
		f.change(f.b, { name: "renamed.md" });
		f.change(swap[0]!, { name: "two.md" });
		f.change(swap[1]!, { name: "one.md" });
		f.change(moved, { parentId: f.d });
		f.change(secret, { locked: true });
		f.write("secret/edited.md", "user-edited");
		f.change(old, { gone: true });
		f.change(both, { content: "cloud-both2" });
		f.write("both.md", "user-both");
		f.add(f.add("root", "new"), "new.md", "cloud-new");
		return f;
	}

	/**
	 * Kill a round after each of its steps, and collect what `check` finds wrong.
	 */
	async function kill_at_each_step(
		steps: number,
		prepare: () => ReturnType<typeof synced>,
		check: (f: Awaited<ReturnType<typeof synced>>) => Promise<unknown>,
	) {
		const wrong: unknown[] = [];
		const queue = Array.from({ length: steps }, (_, index) => index + 1);
		async function work() {
			for (let step = queue.shift(); step !== undefined; step = queue.shift()) {
				const f = await prepare();
				const killed = await f.sync([], { SYNC_KILL_AT: String(step) });
				const found = killed.report ?? (await check(f));
				if (found) wrong.push({ step, found });
			}
		}
		await Promise.all(Array.from({ length: 6 }, work));
		return wrong;
	}

	test("no copy stays when the access is lost before the next round", { timeout: 60_000 }, async () => {
		async function prepare() {
			const f = await synced();
			f.change(f.a, { content: "cloud-a2" });
			f.change(f.b, { name: "renamed.md" });
			f.add(f.d, "new.md", "cloud-new");
			return f;
		}
		const { steps } = await (await prepare()).sync();
		expect(steps).toBeGreaterThan(10);
		const wrong = await kill_at_each_step(steps, prepare, async (f) => {
			f.change(f.d, { locked: true });
			await f.sync();
			const left = [...f.disk(), ...f.kept()];
			return left.join() === "c.md=cloud-c" ? null : left;
		});
		expect(wrong).toEqual([]);
	});

	test("the next round finishes the work, whatever step was the last one", { timeout: 240_000 }, async () => {
		const expected = await changed_folder();
		const { steps, report } = await expected.sync();
		expect(Object.keys(report.actions).sort()).toEqual([
			"fetch",
			"make-folder",
			"park",
			"remove",
			"remove-folder",
			"rename",
			"set-aside",
			"to-safety",
			"write",
		]);
		expect(steps).toBeGreaterThan(50);

		const wrong = await kill_at_each_step(steps, changed_folder, async (f) => {
			const { code } = await f.sync();
			const [disk, kept] = [f.disk(), f.kept()];
			const isSame = JSON.stringify([disk, kept]) === JSON.stringify([expected.disk(), expected.kept()]);
			return code === 0 && isSame ? null : { code, disk, kept };
		});
		expect(wrong).toEqual([]);
	});
});

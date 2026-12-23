import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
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
	notes: { why: string; path: string }[];
};

/**
 * Code that runs in the CLI process before the CLI. Waiting takes no time there: a wait only moves the clock.
 *
 * - SYNC_KILL_AT kills the process after that many steps on the disk. Without it, the last line of stderr has the
 *   number of steps.
 * - SYNC_DISK_FULL lets each new download fail, as on a full disk. SYNC_FREE_BYTES is the free space on the disk
 *   while `tmp/` is empty.
 * - SYNC_EDIT is a file. A program types in it right before new bytes replace it.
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
	process.on("exit", () => process.stderr.write("\\nsteps=" + steps));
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
		return { code, report: (stdout ? JSON.parse(stdout) : null) as Report, stderr, steps };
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
		"an open file that sync does not know does not stop the files like it",
		async () => {
			const f = await fixture();
			f.add("root", "a.md", "cloud-a");
			f.add("root", "b.md", "cloud-b");
			fs.mkdirSync(f.target);
			f.write("a.md", "user-a");
			f.write("b.md", "user-b");
			// The first look can read the file. Then a program opens it.
			let handle: number | undefined;
			f.remote.storage = () => {
				handle ??= fs.openSync(f.file("a.md"), fs.constants.O_RDWR | 0x10000000);
				return false;
			};
			const { code, report } = await f.sync();
			fs.closeSync(handle!);
			expect([code, report?.status]).toEqual([1, "partial"]);
			expect(report.notes).toContainEqual({ why: "busy", path: "a.md" });
			expect(f.disk()).toEqual(["a.md=user-a", "b.conflict-pc.md=user-b", "b.md=cloud-b"]);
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
		const big = "a text that is too long";
		f.add(f.add("root", "videos"), "big.md", big);
		f.add("root", "here.md", big);
		f.add("root", "small.md", "small");
		fs.mkdirSync(f.target);
		f.write("here.md", big);
		const { code } = await f.sync(["--exclude", "videos"], { SYNC_FREE_BYTES: "5" });
		expect(code).toBe(0);
		expect(f.disk()).toEqual([`here.md=${big}`, "small.md=small"]);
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
		const { report } = await f.sync([], { SYNC_FREE_BYTES: "12" });
		expect(report.runError!.code).toBe("disk_full");
		expect(f.gets).toEqual([]);
		expect((await f.sync([], { SYNC_FREE_BYTES: "13" })).code).toBe(0);
	});

	test("a file that is loaded already does not count again when the round plans again", async () => {
		const f = await synced();
		for (const id of [f.a, f.b, f.c]) f.change(id, { content: "12345678" });
		// Sync sees this edit when all three files are in `tmp/`, and plans again. The other two need no more space.
		f.remote.storage = (id) => {
			if (id === f.a) f.write("d/a.md", "user-a");
			return false;
		};
		const { code, report } = await f.sync([], { SYNC_FREE_BYTES: "24" });
		expect([code, report.runError]).toEqual([1, undefined]);
		expect(f.disk()).toEqual(expect.arrayContaining(["c.md=12345678", "d/b.md=12345678"]));
	});

	test("a disk without space for the new files does not keep files whose access is lost", async () => {
		const small: Record<string, string>[] = [{ SYNC_FREE_BYTES: "5" }, { SYNC_DISK_FULL: "1" }];
		for (const env of small) {
			const f = await synced();
			f.change(f.d, { locked: true });
			f.change(f.c, { name: "renamed.md" });
			f.add("root", "big.md", "a longer text");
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

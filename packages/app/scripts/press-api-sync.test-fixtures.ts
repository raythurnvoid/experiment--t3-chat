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
 * tell which. `history`: the texts that it had before.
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
	readOnly: boolean;
	gone: boolean;
	history: string[];
};
type SentFile = {
	path: string;
	content?: string;
	contentType?: string;
	size?: number;
	overwrite?: "fail" | "replace";
	expectedRevision?: string;
	expectedParentNodeId?: string;
};
type Body = {
	stageId?: string;
	fileNodeIds?: string[];
	cursor?: string | null;
	path?: string;
	paths?: string[];
	targets?: Array<{ path: string; nodeId: string; expectedRevision?: string; revisionPath?: string; emptyOnly?: true }>;
	savedOnly?: boolean;
	includeRevision?: boolean;
	files?: SentFile[];
	from?: string[];
	moveIntent?: { sourceNodeIds: string[]; parentNodeId: string; kind: "rename" | "into" };
	to?: string;
	unsharedOnly?: boolean;
	overwrite?: "fail" | "replace";
	skipIfUnchanged?: boolean;
	expectedParentNodeId?: string;
	requestId?: string;
	jobId?: string;
};
/**
 * How the server refuses a change of one item or of a whole call.
 */
type Refusal = { status: number; errorCode: string; reason?: string };
type Report = {
	status: string;
	mode?: "one-way" | "two-way";
	waiting?: number;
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
 * - SYNC_KILL_AT kills the process after that many steps. A step is a change on the disk, a call to a server that starts,
 *   or its answer. Without it, the last line of stderr has the number of steps.
 * - SYNC_DISK_FULL lets each new download fail, as on a full disk. SYNC_FREE_BYTES is the free space on the disk
 *   while `tmp/` is empty.
 * - SYNC_EDIT is a file. A program types in it right before new bytes replace it.
 * - SYNC_EDITOR_SAVE removes a file during the scan and puts the new text there on the next wait.
 * - SYNC_REMOVE removes a file during the first quiet wait.
 * - SYNC_SAVE_AGAIN is a file that gets a new name in this round. A program saves it again right before it has the name.
 * - SYNC_FAULTS is a list of `Fault`. SYNC_CLOSE_FAILS lets the end of the state fail.
 * - SYNC_SILENT lets the time for a silent download pass 30 times faster.
 * - SYNC_LATER_MS lets the program run this much later.
 * - SYNC_EXIT_BEFORE_RENAME and SYNC_EXIT_AFTER_RENAME stop around a move of the named file.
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
	const step = () => {
		if (++steps !== Number(process.env.SYNC_KILL_AT)) return;
		fs.writeSync(2, "sync-kill=" + steps + "\\n");
		process.kill(process.pid, "SIGKILL");
	};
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
	if (process.env.SYNC_EXIT_BEFORE_RENAME || process.env.SYNC_EXIT_AFTER_RENAME) {
		const rename = fs.renameSync;
		fs.renameSync = (from, to) => {
			if (to === process.env.SYNC_EXIT_BEFORE_RENAME) process.kill(process.pid, "SIGKILL");
			rename(from, to);
			if (from === process.env.SYNC_EXIT_AFTER_RENAME || to === process.env.SYNC_EXIT_AFTER_RENAME) process.kill(process.pid, "SIGKILL");
		};
	}
	if (process.env.SYNC_CLOSE_FAILS) {
		DatabaseSync.prototype.close = () => { throw new Error("test"); };
	}
	if (process.env.SYNC_SILENT) {
		const real = globalThis.setTimeout;
		globalThis.setTimeout = (work, ms, ...args) => {
			if (ms < 10_000) return real(work, ms, ...args);
			// Timers that run at the same time move the clock only one time.
			const end = Date.now() + ms;
			return real(function () { shift = Math.max(shift, end - now()); work.apply(this, args); }, ms / 30);
		};
	}
	const exec = DatabaseSync.prototype.exec;
	DatabaseSync.prototype.exec = function (sql) { exec.call(this, sql); if (sql === "COMMIT") step(); };
	if (process.env.SYNC_DISK_FULL) {
		fs.promises.open = async () => { throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); };
	}
	if (process.env.SYNC_REMOVE) {
		const wait = timers.setTimeout;
		timers.setTimeout = async (ms) => {
			timers.setTimeout = wait;
			syncBuiltinESMExports();
			fs.unlinkSync(process.env.SYNC_REMOVE);
			await wait(ms);
		};
	}
	if (process.env.SYNC_EDITOR_SAVE) {
		const file = process.env.SYNC_EDITOR_SAVE;
		const stat = fs.promises.lstat;
		fs.promises.lstat = async (...args) => {
			const entry = await stat(...args);
			if (args[0] === file) {
				fs.promises.lstat = stat;
				fs.unlinkSync(file);
				const wait = timers.setTimeout;
				timers.setTimeout = async (ms) => {
					timers.setTimeout = wait;
					syncBuiltinESMExports();
					fs.writeFileSync(file, "saved in editor");
					await wait(ms);
				};
				syncBuiltinESMExports();
			}
			return entry;
		};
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
	const send = globalThis.fetch;
	globalThis.fetch = async (...args) => { step(); const answer = await send(...args); step(); return answer; };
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
		root: { nodeId: "root", locked: false, isMissing: false, restricted: false },
		/**
		 * Why another person can open the workspace, or why the server does not know that now. Then it refuses each change.
		 */
		shared: null as Refusal | null,
		/**
		 * The error code for a text that the server does not save.
		 */
		refuse: undefined as ((path: string) => string | undefined) | undefined,
		api: undefined as ((route: string, body: Body, response: ServerResponse) => boolean) | undefined,
		storage: undefined as ((id: string, response: ServerResponse) => boolean) | undefined,
	};

	function add(parentId: string, name: string, content?: string) {
		const id = `n${items.size + 1}`;
		const kind = content === undefined ? "folder" : "file";
		const rest = { version: 1, locked: false, restricted: false, pending: false, readOnly: false, gone: false };
		items.set(id, { id, parentId, name, kind, content: content ?? "", ...rest, history: [] });
		return id;
	}
	function change(id: string, facts: Partial<Item>) {
		const item = items.get(id)!;
		if (facts.content !== undefined) item.history.push(item.content);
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
			readOnly: isOpen ? item.readOnly : null,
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
			const { nodeId, locked, isMissing, restricted } = remote.root;
			if (isMissing) return { path: itemPath, status: "missing" };
			return { path: itemPath, status: "found", item: { nodeId, locked, restricted, kind: "folder", revision: null } };
		}
		const rows = listed();
		const item = rows.find((each) => each.path === itemPath);
		if (item) {
			const { parentNodeId: _parentNodeId, ...rest } = item;
			const isOpenFile = item.kind === "file" && !item.locked;
			const revision = isOpenFile ? `${item.nodeId}-r${items.get(item.nodeId)!.version}` : null;
			// A file that is still uploading has no text yet.
			const editableText = isOpenFile ? item.status === "ready" && !item.name.endsWith(".png") : null;
			return { path: itemPath, status: "found", item: { ...rest, revision, editableText } };
		}
		const isDenied = rows.some((each) => each.locked && itemPath.startsWith(each.path + "/"));
		return { path: itemPath, status: isDenied ? "denied" : "missing" };
	}

	/**
	 * The item at a path of the cloud: its id, `null` for nothing, or `undefined` when its folder is not there.
	 */
	function find(itemPath: string): string | null | undefined {
		if (itemPath === "/notes") return "root";
		if (itemPath === "/") return undefined;
		const parentId = find(path.posix.dirname(itemPath));
		if (!parentId) return undefined;
		const name = path.posix.basename(itemPath);
		return (
			[...items.values()].find((item) => item.parentId === parentId && item.name === name && !item.gone)?.id ?? null
		);
	}
	const is_clean = (itemPath: string) => /^(?:\/(?:[a-z0-9._-]+|README\.(?:md|pdf)|AGENTS\.md))+$/u.test(itemPath);

	/**
	 * Why the server does not save this file, or `null`.
	 */
	function refuse_file(sent: SentFile, overwrite = sent.overwrite): Refusal | null {
		const id = find(sent.path);
		const parentId = find(path.posix.dirname(sent.path));
		const old = id ? items.get(id)! : null;
		if (sent.expectedParentNodeId !== undefined && parentId !== sent.expectedParentNodeId) {
			return { status: 409, errorCode: "stale_write" };
		}
		if (!parentId) throw new Error(`The fake server makes no folder for ${sent.path}`);
		if ([old, items.get(parentId)].some((item) => item?.locked)) return { status: 403, errorCode: "permission_denied" };
		if (old && overwrite === "fail") return { status: 409, errorCode: "file_exists" };
		if (sent.expectedRevision !== undefined && sent.expectedRevision !== `${id}-r${old?.version}`) {
			return { status: 409, errorCode: "file_changed" };
		}
		if ((old ?? items.get(parentId))?.readOnly) return { status: 409, errorCode: "read_only" };
		return null;
	}
	/**
	 * Move an item or put it in the Trash. The answer says why not, or `null`.
	 */
	function change_item(id: string | null | undefined, facts: Partial<Item>): Refusal | null {
		const item = id ? items.get(id)! : null;
		if (!item) return { status: 404, errorCode: "not_found" };
		if (item.locked) return { status: 403, errorCode: "permission_denied" };
		if (item.readOnly || items.get(item.parentId)?.readOnly) return { status: 409, errorCode: "read_only" };
		Object.assign(item, facts);
		return null;
	}
	let job: Record<string, unknown> = {};
	const stages = new Map<string, { sent: SentFile; content?: string }>();
	let nextStage = 0;
	/**
	 * Answer a call that changes something.
	 */
	function write(route: string, body: Body, response: ServerResponse) {
		const refuse = ({ status, ...rest }: Refusal, itemPath?: string) =>
			json(response, { message: "Not done.", ...rest, ...(itemPath === undefined ? {} : { path: itemPath }) }, status);
		if (body.unsharedOnly !== true) throw new Error("A sync must not send without `unsharedOnly`.");
		const paths = body.files?.map((sent) => sent.path) ?? body.paths ?? [];
		const wrong = paths.find(
			(itemPath) => !is_clean(itemPath) || paths.indexOf(itemPath) !== paths.lastIndexOf(itemPath),
		);
		if (wrong !== undefined) return refuse({ status: 400, errorCode: "invalid_input" }, wrong);
		if (route === "files/write-many") {
			const empty = body.files!.find((sent) => sent.content === "");
			if (empty) return refuse({ status: 400, errorCode: "invalid_input" }, empty.path);
		}
		if (remote.shared) {
			// The real route answers for each text. For uploads and folders it names the first one.
			if (route === "files/write-many") {
				const { status: _status, ...rest } = remote.shared;
				const errors = paths.map((itemPath) => ({ path: itemPath, message: "Not saved.", ...rest }));
				return json(response, { written: [], errors });
			}
			return refuse(remote.shared, /upload-stages|mkdir/u.test(route) ? paths[0] : undefined);
		}

		if (route === "files/write-many") {
			const written: unknown[] = [];
			const errors: unknown[] = [];
			for (const sent of body.files!) {
				const errorCode = remote.refuse?.(sent.path) ?? refuse_file(sent)?.errorCode;
				if (errorCode) {
					errors.push({ path: sent.path, message: "Not saved.", errorCode });
					continue;
				}
				const content = sent.content!.replace(/\r\n?/gu, "\n");
				const old = find(sent.path);
				const isSame = old && items.get(old)!.content === content;
				const id = old ?? add(find(path.posix.dirname(sent.path))!, path.posix.basename(sent.path), content);
				if (old && !isSame) change(id, { content });
				const normalizations = content === sent.content ? [] : ["line_endings"];
				written.push({
					path: sent.path,
					nodeId: id,
					contentType: "text/markdown;charset=utf-8",
					revision: `${id}-r${items.get(id)!.version}`,
					size: Buffer.byteLength(content),
					contentChanged: normalizations.length > 0,
					normalizations,
					usedEditorText: false,
					...(isSame ? { unchanged: true } : {}),
				});
			}
			return json(response, { written, errors });
		}
		if (route === "files/upload-stages") {
			if (body.stageId) {
				const stage = stages.get(body.stageId);
				if (!stage || stage.content === undefined) return refuse({ status: 409, errorCode: "not_ready" });
				stages.delete(body.stageId);
				const { sent, content } = stage;
				const refusal = refuse_file(sent, "fail");
				if (refusal) return refuse(refusal, sent.path);
				const id = add(find(path.posix.dirname(sent.path))!, path.posix.basename(sent.path), content);
				return json(response, {
					published: { path: sent.path, nodeId: id, revision: `${id}-r${items.get(id)!.version}` },
				});
			}
			for (const sent of body.files!) {
				const refusal = refuse_file(sent, body.overwrite);
				if (refusal) return refuse(refusal, sent.path);
			}
			const targets = body.files!.map((sent) => {
				const stageId = `stage-${++nextStage}`;
				stages.set(stageId, { sent });
				const headers = { "Content-Type": sent.contentType, "If-None-Match": "*" };
				return { path: sent.path, stageId, uploadUrl: `${storage}/${stageId}`, headers };
			});
			return json(response, { stages: targets });
		}
		if (route === "files/mkdir") {
			for (const itemPath of body.paths!) {
				const parentId = find(path.posix.dirname(itemPath));
				if (body.expectedParentNodeId !== undefined && parentId !== body.expectedParentNodeId) {
					return refuse({ status: 409, errorCode: "stale_write" }, itemPath);
				}
				const id = find(itemPath);
				if (id && id !== "root" && items.get(id)!.kind === "file") {
					return refuse({ status: 409, errorCode: "file_exists" }, itemPath);
				}
			}
			const made = body.paths!.map((itemPath) => {
				const id = find(itemPath);
				const name = path.posix.basename(itemPath);
				return { path: itemPath, nodeId: id ?? add(find(path.posix.dirname(itemPath))!, name), created: !id };
			});
			return json(response, { items: made });
		}

		// The real server does this in a job. Here it is done at once.
		const refused: unknown[] = [];
		const targetId = body.to === undefined ? undefined : find(body.to);
		const isInto = Boolean(targetId) && (targetId === "root" || items.get(targetId!)!.kind === "folder");
		const place_of = (itemPath: string) => (isInto ? `${body.to}/${path.posix.basename(itemPath)}` : body.to!);
		if (body.to !== undefined && !find(path.posix.dirname(place_of("x")))) {
			return refuse({ status: 409, errorCode: "conflict" }, body.to);
		}
		if (body.from && body.unsharedOnly) {
			const { moveIntent } = body;
			if (!moveIntent) return refuse({ status: 409, errorCode: "update_required" });
			if (
				moveIntent.kind !== (isInto ? "into" : "rename") ||
				moveIntent.parentNodeId !== find(path.posix.dirname(place_of("x"))) ||
				body.from.some((name, i) => find(name) && find(name) !== moveIntent.sourceNodeIds[i])
			) {
				return refuse({ status: 409, errorCode: "conflict" });
			}
		}
		if (route === "files/delete" && body.unsharedOnly) {
			if (!body.targets) return refuse({ status: 409, errorCode: "update_required" });
			for (const target of body.targets) {
				const item = stat(target.path).item;
				if (!item) {
					refused.push({ path: target.path, message: "Not found.", errorCode: "not_found" });
					continue;
				}
				if (target.nodeId !== item.nodeId || target.expectedRevision !== (item.revision ?? undefined)) {
					return refuse({ status: 409, errorCode: "conflict" });
				}
			}
			if (refused.length) return json(response, { jobId: null, isDone: true, refused });
		}
		let keptFolder = false;
		// When one new path is taken, the job of a move fails, and nothing moves.
		const isTaken = Boolean(body.from?.some((itemPath) => find(itemPath) && find(place_of(itemPath))));
		const kind = body.from ? "move" : "delete";
		for (const itemPath of body.from ?? body.paths!) {
			const id = find(itemPath);
			if (isTaken && id) continue;
			const place = body.to === undefined ? null : place_of(itemPath);
			if (place === null && id && [...items.values()].some((child) => child.parentId === id && !child.gone)) {
				keptFolder = true;
				refused.push({ path: itemPath, message: "This folder still contains items.", errorCode: "not_empty" });
				continue;
			}
			const refusal = change_item(
				id,
				place === null
					? { gone: true }
					: { parentId: find(path.posix.dirname(place))!, name: path.posix.basename(place) },
			);
			if (refusal) refused.push({ path: itemPath, message: "Not done.", errorCode: refusal.errorCode });
		}
		const isJob = refused.length < (body.from ?? body.paths!).length;
		const blocked = keptFolder ? refused.length : 0;
		const total = (body.from ?? body.paths!).length - refused.length + blocked;
		const canceled = isTaken ? total : 0;
		const status = isTaken ? "failed" : keptFolder ? (isJob ? "partial" : "failed") : "succeeded";
		job = {
			kind,
			status,
			progress: {
				unit: body.from ? "files" : "items",
				total,
				discovered: total,
				completed: total - canceled - blocked,
				blocked,
				canceled,
				failed: 0,
				skipped: 0,
			},
		};
		json(response, { jobId: isJob || keptFolder ? "job1" : null, isDone: true, refused });
	}

	const storage = await listen(async (request, response) => {
		const id = request.url!.slice(1);
		if (request.method === "PUT") {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk as Buffer);
			if (remote.storage?.(id, response)) return;
			const stage = stages.get(id)!;
			if (stage.content === undefined) stage.content = Buffer.concat(chunks).toString("utf8");
			else response.statusCode = 412;
			response.end();
			return;
		}
		gets.push(id);
		if (!remote.storage?.(id, response)) response.end(items.get(id)!.content);
	});
	const api = await listen(async (request, response) => {
		let text = "";
		for await (const chunk of request) text += chunk;
		const body: Body = text ? JSON.parse(text) : {};
		const route = request.url!.slice("/api/v1/".length);
		if (route === "files/delete" && typeof body.paths?.[0] === "object") {
			body.targets = body.paths as unknown as NonNullable<Body["targets"]>;
			body.paths = body.targets.map((target) => target.path);
		}
		calls.push({ route, body });
		if (remote.api?.(route, body, response)) return;
		if (route === "auth/verify") json(response, remote.key);
		else if (route === "files/stat") json(response, { items: body.paths!.map(stat) });
		else if (route === "files/list") {
			const rows = listed(find(body.path!)!, body.path);
			const start = Number(body.cursor ?? 0);
			const isDone = start + 4 >= rows.length;
			json(response, { items: rows.slice(start, start + 4), isDone, cursor: isDone ? null : String(start + 4) });
		} else if (route === "files/download-urls") {
			// Without `savedOnly`, the real route saves the text that somebody is typing, and that makes a new version.
			if (!body.savedOnly) throw new Error("A sync must not save a document.");
			// The real route answers for the first 20 IDs only, and says so in `truncated`.
			const ids = body.fileNodeIds!.slice(0, 20);
			const paths = new Map(
				listed()
					.filter((node) => node.contentVersion !== null)
					.map((node) => [node.nodeId, node.path]),
			);
			const is_open = (id: string) => paths.has(id);
			// An item in a locked folder is locked too. An item in the Trash, a pending file and an open folder are not found.
			function is_locked(id: string): boolean {
				if (id === "root") return remote.root.locked;
				const item = items.get(id);
				return item !== undefined && !item.gone && (item.locked || is_locked(item.parentId));
			}
			function in_private_space(id: string): boolean {
				if (id === "root") return remote.root.restricted;
				const item = items.get(id)!;
				return item.restricted || in_private_space(item.parentId);
			}
			json(response, {
				items: ids.filter(is_open).map((id) => ({
					fileNodeId: id,
					name: items.get(id)!.name,
					contentType: "text/markdown;charset=utf-8",
					url: `${storage}/${id}`,
					expiresAt: Date.now() + 900_000,
					contentVersion: `${id}-v${items.get(id)!.version}`,
					savedLocation: { path: paths.get(id), inPrivateSpace: in_private_space(id) },
					...(body.includeRevision
						? {
								revision: `${id}-r${items.get(id)!.version}`,
								revisionPath: paths.get(id),
							}
						: {}),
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
		} else if (route === "files/jobs/get") {
			json(response, { jobId: body.jobId, ...job, errorMessage: null, refused: [] });
		} else if (/^files\/(?:write-many|upload-stages|mkdir|move|delete)$/u.test(route)) write(route, body, response);
		else json(response, { message: "Unknown route" }, 404);
	});

	async function sync(args: string[] = [], env: Record<string, string> = {}, destination = target, source = "/notes") {
		const hook = `data:text/javascript,${encodeURIComponent(HOOK)}`;
		const command = ["--import", hook, cliPath, "sync", source, "--to", destination, ...args];
		const child = spawn(process.execPath, ["--no-warnings", ...command], {
			env: { ...process.env, T3_API_ORIGIN: api, T3_API_KEY: "pk_sync_test_secret", ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (part) => (stdout += part));
		child.stderr.setEncoding("utf8").on("data", (part) => (stderr += part));
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, 20_000);
		const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
		clearTimeout(timer);
		const steps = Number(/steps=(\d+)$/u.exec(stderr)?.[1]);
		const waitedMs = Number(/waited=(\d+)$/mu.exec(stderr)?.[1]);
		return {
			code,
			signal: child.signalCode,
			timedOut,
			killed: !!env.SYNC_KILL_AT && stderr.includes(`sync-kill=${env.SYNC_KILL_AT}\n`),
			report: (stdout ? JSON.parse(stdout) : null) as Report,
			stderr,
			steps,
			waitedMs,
		};
	}

	const file = (name: string) => path.join(target, name);
	const write_file = (name: string, content: string) => fs.writeFileSync(file(name), content);
	const read_files = (root: string) =>
		fs
			.readdirSync(root, { recursive: true, withFileTypes: true })
			.map((entry) => {
				const full = path.join(entry.parentPath, entry.name);
				const name = without_random(path.relative(root, full).replaceAll("\\", "/"));
				return entry.isDirectory() ? name + "/" : `${name}=${fs.readFileSync(full, "utf8")}`;
			})
			.sort();
	const disk = (root = target) => read_files(root);
	/**
	 * The bytes that sync keeps outside the synced folder.
	 */
	const kept = (root = target) =>
		["tmp", "safety"]
			.flatMap((name) => read_files(path.join(root + ".bonobo-sync", name)))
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
		find,
		sync,
		file,
		write: write_file,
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

/**
 * The same folder with a two-way sync on two PCs. `copy` and `copy-2` are their folders.
 */
export async function synced_two_way() {
	const f = await fixture();
	f.remote.key.scopes.push("files:write");
	const d = f.add("root", "d");
	const a = f.add(d, "a.md", "cloud-a");
	const b = f.add(d, "b.md", "cloud-b");
	const c = f.add("root", "c.md", "cloud-c");
	const target2 = f.target + "-2";
	const sync2 = (args: string[] = [], env: Record<string, string> = {}) => f.sync(args, env, target2);
	for (const { code, stderr } of [await f.sync(["--two-way"]), await sync2(["--two-way", "--device", "pc2"])]) {
		expect(code, stderr).toBe(0);
	}
	f.calls.length = 0;
	f.gets.length = 0;

	const cloud = () =>
		f
			.listed()
			.map(({ path: itemPath, kind, nodeId }) => {
				const name = without_random(itemPath.slice("/notes/".length));
				return kind === "folder" ? name + "/" : `${name}=${f.items.get(nodeId)!.content}`;
			})
			.sort();
	/**
	 * Every text that is somewhere: on a PC, in its state folder, or in the cloud with its Trash and old versions.
	 */
	const texts = () => [
		...[f.target, target2].flatMap((root) => [
			...f.disk(root).map((name) => name.slice(name.indexOf("=") + 1)),
			...f.kept(root),
		]),
		...[...f.items.values()].flatMap((item) => [item.content, ...item.history]),
	];
	const file2 = (name: string) => path.join(target2, name);
	const disk2 = () => f.disk(target2);
	const kept2 = () => f.kept(target2);
	const sends = () =>
		f.calls.map(({ route }) => route).filter((route) => /write-many|upload-stages|mkdir|move|delete/u.test(route));
	return { ...f, d, a, b, c, target2, sync2, file2, disk2, kept2, cloud, texts, sends };
}
export const ALL = ["c.md=cloud-c", "d/", "d/a.md=cloud-a", "d/b.md=cloud-b"];

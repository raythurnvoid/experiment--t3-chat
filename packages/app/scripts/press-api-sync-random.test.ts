import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { synced_two_way } from "./press-api-sync.test-fixtures.ts";

// Use SYNC_SEEDS and SYNC_FIRST_SEED for a long run or to repeat one seed. SYNC_TRACE is a file that gets what happened.
// The first seed is one of a few that lose a text when the look right before a save does not compare the version.
const FIRST_SEED = Number(process.env.SYNC_FIRST_SEED ?? 1015);
const SEEDS = Number(process.env.SYNC_SEEDS ?? 12);

function open_random(seed: number) {
	let state = seed;
	const next = () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const below = (end: number) => Math.floor(next() * end);
	return { below, chance: (share: number) => next() < share, pick: <T>(list: T[]) => list[below(list.length)]! };
}

/**
 * Two PCs and the website change the same folder in a random order. Syncs run in between. Some are killed, some lose an
 * answer, and somebody can work while they run.
 *
 * The answer is what went wrong, or null.
 */
async function play(seed: number) {
	const f = await synced_two_way();
	const { below, chance, pick } = open_random(seed);
	const roots = [f.target, f.target2];
	const log: string[] = [];
	const names = ["a", "b", "c", "e"];
	// The texts that no person replaced or deleted. Sync must lose none of them.
	const alive = new Set(["cloud-a", "cloud-b", "cloud-c"]);
	let count = 0;
	const new_text = () => {
		const text = `text-${seed}-${++count}`;
		alive.add(text);
		return text;
	};
	const new_name = (kind: "file" | "folder", end = chance(0.2) ? ".png" : ".md") =>
		pick(names) + (kind === "file" ? end : "");

	function tree(root: string) {
		return fs.readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => ({
			path: path.join(entry.parentPath, entry.name),
			kind: entry.isDirectory() ? ("folder" as const) : ("file" as const),
		}));
	}
	/**
	 * One change of a person on a PC.
	 */
	function work_on_pc(pc: number) {
		const root = roots[pc]!;
		const entries = tree(root);
		const files = entries.filter(({ kind }) => kind === "file");
		const folders = [root, ...entries.filter(({ kind }) => kind === "folder").map((entry) => entry.path)];
		const say = (what: string, ...paths: string[]) =>
			log.push(`pc${pc + 1} ${what} ${paths.map((each) => path.relative(root, each)).join(" -> ")}`);
		const forget = (entry: { path: string; kind: string }) => {
			const inside = entry.kind === "file" ? [entry] : tree(entry.path).filter(({ kind }) => kind === "file");
			for (const each of inside) alive.delete(fs.readFileSync(each.path, "utf8"));
		};
		const what = pick(["edit", "edit", "new", "new", "folder", "rename", "move", "move", "delete"]);
		if (what === "edit") {
			// A changed image is not sent in this version, so it never becomes equal.
			const texts = files.filter((file) => file.path.endsWith(".md"));
			if (texts.length === 0) return;
			const file = pick(texts);
			forget(file);
			say("edit", file.path);
			fs.writeFileSync(file.path, new_text());
		} else if (what === "new") {
			const file = path.join(pick(folders), new_name("file"));
			if (fs.existsSync(file)) return;
			say("new", file);
			fs.writeFileSync(file, new_text());
		} else if (what === "folder") {
			const folder = path.join(pick(folders), new_name("folder"));
			if (fs.existsSync(folder)) return;
			say("folder", folder);
			fs.mkdirSync(folder);
		} else if (entries.length === 0) {
			return;
		} else if (what === "delete") {
			const entry = pick(entries);
			forget(entry);
			say("delete", entry.path);
			fs.rmSync(entry.path, { recursive: true });
		} else {
			const entry = pick(entries);
			const folder = what === "rename" ? path.dirname(entry.path) : pick(folders);
			const name = what === "rename" ? new_name(entry.kind, path.extname(entry.path)) : path.basename(entry.path);
			const to = path.join(folder, name);
			if (fs.existsSync(to) || (folder + path.sep).startsWith(entry.path + path.sep)) return;
			say("move", entry.path, to);
			fs.renameSync(entry.path, to);
		}
	}
	/**
	 * One change on the website.
	 */
	function work_on_web() {
		const rows = f.listed();
		const files = rows.filter(({ kind, status }) => kind === "file" && status === "ready");
		const folders = [{ path: "/notes", nodeId: "root" }, ...rows.filter(({ kind }) => kind === "folder")];
		const what = pick(["edit", "edit", "new", "folder", "move", "move", "delete"]);
		if (what === "edit") {
			const texts = files.filter((file) => file.name.endsWith(".md"));
			if (texts.length === 0) return;
			const { nodeId, path: itemPath } = pick(texts);
			alive.delete(f.items.get(nodeId)!.content);
			log.push("web edit " + itemPath);
			f.change(nodeId, { content: new_text() });
		} else if (what === "new" || what === "folder") {
			const folder = pick(folders);
			const name = new_name(what === "new" ? "file" : "folder", ".md");
			if (f.find(`${folder.path}/${name}`)) return;
			log.push(`web ${what} ${folder.path}/${name}`);
			f.add(folder.nodeId, name, ...(what === "new" ? [new_text()] : []));
		} else if (rows.length === 0) {
			return;
		} else {
			const item = pick(rows);
			if (item.status === "pending") return;
			if (what === "delete") {
				for (const row of rows) {
					if (row.path === item.path || row.path.startsWith(item.path + "/"))
						alive.delete(f.items.get(row.nodeId)!.content);
				}
				log.push("web delete " + item.path);
				f.change(item.nodeId, { gone: true });
				return;
			}
			const folder = pick(folders);
			const name = chance(0.5) ? item.name : new_name(item.kind, path.extname(item.name));
			if (f.find(`${folder.path}/${name}`) || (folder.path + "/").startsWith(item.path + "/")) return;
			log.push(`web move ${item.path} -> ${folder.path}/${name}`);
			f.change(item.nodeId, { parentId: folder.nodeId, name });
		}
	}

	const cloud_now = () => JSON.stringify([...f.items.values()]);
	const lost_texts = () => {
		const texts = new Set(f.texts());
		return [...alive].filter((text) => !texts.has(text));
	};
	async function sync(pc: number, args: string[] = [], env: Record<string, string> = {}) {
		return await (pc === 0 ? f.sync : f.sync2)(args, env);
	}

	for (let turn = 0; turn < 10; turn++) {
		for (let changes = below(4); changes > 0; changes--) chance(0.7) ? work_on_pc(below(2)) : work_on_web();
		if (chance(0.15)) {
			f.remote.shared = f.remote.shared ? null : { status: 409, errorCode: "shared", reason: "public_link" };
			log.push(f.remote.shared ? "share" : "unshare");
		}

		const pc = below(2);
		const env: Record<string, string> = {};
		if (chance(0.4)) env.SYNC_KILL_AT = String(1 + below(90));
		const [workAt, dropAt] = [chance(0.4) ? 1 + below(20) : 0, chance(0.3) ? 1 + below(4) : 0];
		let [calls, sends] = [0, 0];
		let isWebAtWork = false;
		f.remote.api = (route, _body, response) => {
			if (++calls === workAt) {
				if (chance(0.5)) work_on_pc(pc);
				else {
					isWebAtWork = true;
					work_on_web();
				}
			}
			if (!/write-many|upload-stages|mkdir|move|delete/u.test(route) || ++sends !== dropAt) return false;
			if (chance(0.3)) {
				log.push(`${route} does not come`);
				response.destroy();
				return true;
			}
			log.push(`the answer of ${route} is lost`);
			response.end = (() => response.destroy()) as never;
			return false;
		};
		const before = cloud_now();
		const { code, signal, timedOut, report, stderr } = await sync(pc, chance(0.3) ? ["--yes"] : [], env);
		f.remote.api = undefined;
		log.push(
			`sync pc${pc + 1} ${JSON.stringify(env)} ${report ? report.status + " " + JSON.stringify(report.actions) : code}`,
		);
		if (!report && (!env.SYNC_KILL_AT || timedOut)) return { log, code, signal, timedOut, stderr };
		if (report?.runError && !["network_error", "folder_lost"].includes(report.runError.code)) return { log, stderr };
		if (f.remote.shared && !isWebAtWork && before !== cloud_now()) return { log, wrong: "sent while shared" };
		if (lost_texts().length > 0) return { log, wrong: "lost", texts: lost_texts() };
	}

	// Now everybody rests. Both folders must become equal to the cloud, and each text is still there.
	f.remote.shared = null;
	const last = [];
	for (let turn = 0; turn < 8; turn++) {
		const { code, signal, timedOut, report, stderr } = await sync(turn % 2, ["--yes"]);
		if (!report) return { log, code, signal, timedOut, stderr };
		last.push(report.runError?.code ?? report.status);
		// The person deleted everything in the folder. Sync wants to be sure of that, so put a file there.
		if (report.runError?.code === "folder_lost") fs.writeFileSync(path.join(roots[turn % 2]!, "back.md"), new_text());
	}
	log.push("at rest: " + last.join());
	if (process.env.SYNC_TRACE) fs.appendFileSync(process.env.SYNC_TRACE, `seed ${seed}\n${log.join("\n")}\n`);
	const [cloud, ...disks] = [f.cloud(), f.disk(), f.disk2()];
	if (lost_texts().length > 0) return { log, wrong: "lost at the end", texts: lost_texts() };
	if (disks.some((disk) => disk.join() !== cloud.join())) return { log, wrong: "not equal", cloud, disks };
	if (last.slice(-2).join() !== "complete,complete") return { log, wrong: "not complete" };
	const kept = [...f.kept(), ...f.kept2()];
	const missing = [...alive].filter((text) => !cloud.some((name) => name.endsWith("=" + text)) && !kept.includes(text));
	if (missing.length > 0) return { log, wrong: "only in the Trash or in an old version", texts: missing, cloud, kept };
	return null;
}

test("two PCs and the website lose no text, whatever happens in between", { timeout: 60_000 * SEEDS }, async () => {
	const wrong: unknown[] = [];
	const seeds = Array.from({ length: SEEDS }, (_, index) => FIRST_SEED + index);
	async function work() {
		for (let seed = seeds.shift(); seed !== undefined; seed = seeds.shift()) {
			const found = await play(seed);
			if (found) wrong.push({ seed, ...found });
		}
	}
	await Promise.all(Array.from({ length: 6 }, work));
	expect(wrong).toEqual([]);
});

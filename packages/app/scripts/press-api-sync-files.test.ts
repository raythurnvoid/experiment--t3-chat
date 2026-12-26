import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import {
	files_normalize_file_rename_name,
	files_normalize_name,
	files_normalize_special_node_path,
} from "../shared/files.ts";

type Kind = "file" | "folder";
type Look = {
	kind: Kind;
	fileId: string;
	since: number;
	hash?: string | null;
	textHash?: string | null;
	problem?: string | null;
	skippedInside?: boolean;
	missingSince?: number;
};
type Looks = Map<string, Look>;
type Change = { in: string; id: string; row: unknown };
type Place = {
	root: string;
	tmp: string;
	safety: string;
	fileIds: boolean;
	links: boolean;
	caseSensitive: boolean;
	waitMs: number;
};
type Download = { file: string; hash: string; size: number; fileId: string | null };
type Action = {
	do: string;
	kind?: Kind;
	path?: string;
	from?: string;
	to?: string;
	expect?: string | null;
	fileId?: string | null;
	folderFileId?: string | null;
};
type Entry = { path: string; busy: boolean; hash?: string | null; textHash?: string | null; badName: string | null };
type State = {
	base: Map<string, unknown>;
	looks: Looks;
	save: (changes: Change[]) => void;
	close: () => void;
};

const scripts = new URL("../../bonobo-senate-skills/skills/press-api/scripts/", import.meta.url);
const files = (await import(new URL("sync-files.mjs", scripts).href)) as {
	QUIET_MS: number;
	SKIPPED_NAMES: string[];
	is_skipped_name: (name: string, skipped: string[]) => boolean;
	hidden_reason: (name: string, skipped: string[]) => string | null;
	make_conflict_name: (name: string, kind: Kind, device: string, date: Date) => string;
	scan_folder: (
		root: string,
		looks: Looks,
		now: number,
		skipped: string[],
	) => Promise<{ changes: Change[]; unsure: { path: string; why: string }[]; skippedFileIds: Set<string> }>;
	local_tree: (
		place: { fileIds: boolean },
		looks: Looks,
		unsure: { path: string }[],
		now: number,
	) => { local: Entry[]; unsure: string[] };
	open_place: (root: string, state: string, device: string) => Promise<Place>;
	recover_tmp: (place: Place, looks: Looks) => Promise<{ saved: string[]; stuck: { path: string }[] }>;
	save_download: (place: Place, chunks: AsyncIterable<Buffer> | Buffer[], size?: number) => Promise<Download>;
	do_local_action: (
		place: Place,
		action: Action,
		looks: Looks,
		download?: Download,
	) => Promise<{ fileId: string | null; changes: Change[]; savedTo?: string; hasNew?: boolean }>;
};
const { open_state } = (await import(new URL("sync-state.mjs", scripts).href)) as {
	open_state: (file: string) => Promise<State>;
};

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const scratchRoot = path.resolve(
	repoRoot,
	"..",
	`${path.basename(repoRoot)}-+personal`,
	"+ai",
	`press-api-sync-tests-${new Date().toISOString().slice(0, 10)}`,
);

/**
 * True when a public write route takes this name and keeps it, except for the capitals of README, AGENTS and SKILL. A
 * bare README becomes README.md there, so it is not kept.
 */
function server_keeps(kind: Kind, name: string) {
	const spelled = files_normalize_special_node_path(kind, name);
	const normalized =
		kind === "folder" || spelled.toLowerCase().endsWith(".md")
			? files_normalize_name(kind, kind === "folder" ? name : spelled)
			: files_normalize_file_rename_name(spelled);
	return !normalized._nay && normalized._yay === spelled && spelled.toLowerCase() === name.toLowerCase();
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function scratch() {
	fs.mkdirSync(scratchRoot, { recursive: true });
	const folder = fs.mkdtempSync(path.join(scratchRoot, "files-"));
	onTestFinished(() => {
		vi.restoreAllMocks();
		fs.rmSync(folder, { recursive: true, force: true });
	});
	return folder;
}

/**
 * A synced folder on the real disk, with these files. A path that ends with "/" is a folder.
 */
async function start(tree: Record<string, string>) {
	const folder = scratch();
	const root = path.join(folder, "notes");
	fs.mkdirSync(root);
	for (const [file, content] of Object.entries(tree)) {
		if (file.endsWith("/")) fs.mkdirSync(path.join(root, file), { recursive: true });
		else {
			fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			fs.writeFileSync(path.join(root, file), content);
		}
	}
	const place = await files.open_place(root, root + ".bonobo-sync", "pc");
	const looks: Looks = new Map();
	let now = Date.now();

	function save(changes: Change[]) {
		for (const { id, row } of changes) {
			if (row === null) looks.delete(id);
			else looks.set(id, row as Look);
		}
	}
	async function scan(waitMs = 0, skipped = files.SKIPPED_NAMES) {
		now += waitMs;
		const scanned = await files.scan_folder(root, looks, now, skipped);
		save(scanned.changes);
		return { ...scanned, tree: files.local_tree(place, looks, scanned.unsure, now) };
	}
	async function act(action: Action, bytes?: string) {
		const download = bytes === undefined ? undefined : await files.save_download(place, [Buffer.from(bytes)]);
		const done = await files.do_local_action(place, action, looks, download);
		save(done.changes);
		return done;
	}
	const file_id = (file: string) => {
		const entry = fs.lstatSync(path.join(root, file), { bigint: true });
		return `${entry.ino}-${entry.birthtimeNs}`;
	};
	const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
	/** What is in `tmp/` and in `safety/`. */
	const kept = () =>
		fs
			.readdirSync(root + ".bonobo-sync", { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"));
	return { folder, root, place, looks, scan, act, file_id, read, kept, names: () => fs.readdirSync(root).sort() };
}

const changed = expect.objectContaining({ code: "changed" });

describe("names", () => {
	test("the client and the server accept the same new names", () => {
		const parts = ["a", "readme", "README", "Agents", "skill", "9", "é", "con", "n".repeat(250)];
		const ends = ["", ".md", ".MD", ".txt", ".tar.gz", ".", "..md", " .md"];
		const middles = ["", "-", "_", ".", "--", "._", " ", "-b", "_b", ".b", "+b", "=b"];
		const starts = ["", ".", "-", "_", " "];
		const names = [".agents", ".AGENTS", ".system", ".git", "agents", "AGENTS.md", "agents.MD", "Skill.md"];
		for (const start of starts) {
			for (const part of parts) {
				for (const middle of middles) for (const end of ends) names.push(start + part + middle + end);
			}
		}
		expect(names.length).toBeGreaterThan(4000);

		for (const kind of ["file", "folder"] as const) {
			const look = { kind, fileId: "1", since: 0, hash: "h" };
			const looks: Looks = new Map(names.map((name) => [name, look]));
			const { local } = files.local_tree({ fileIds: true }, looks, [], files.QUIET_MS);
			// The server checks the length on its own.
			const wrong = local.filter(
				({ path: name, badName }) => (badName === null) !== (name.length <= 255 && server_keeps(kind, name)),
			);
			expect(wrong, kind).toEqual([]);
		}
	});

	test("the server accepts the name of each conflict copy", () => {
		const date = new Date(2026, 11, 22, 14, 5, 12);
		for (const [name, kind] of [
			["README.md", "file"],
			["AGENTS.md", "file"],
			["report.tar.gz", "file"],
			["noend", "file"],
			["n".repeat(252) + ".md", "file"],
			["v1.2-", "folder"],
			["plans", "folder"],
		] as const) {
			const copy = files.make_conflict_name(name, kind, "Ann's  PC", date);
			expect(copy).toMatch(/\.conflict-ann-s-pc-20261222-140512-[0-9a-f]{4}/u);
			expect(server_keeps(kind, copy), copy).toBe(true);
			expect(copy.length).toBeLessThanOrEqual(255);
		}
	});

	test.runIf(process.platform === "win32")("a name that Windows changes or refuses is not put on the disk", () => {
		for (const name of ["con", "nul.txt", "com1", "a:b", "a.", "a ", "what?.md", "..", "a/b", "a\\b"]) {
			expect(files.hidden_reason(name, []), name).toBe("name-refused");
		}
		expect(files.hidden_reason("console.md", [])).toBeNull();
	});

	test("skipped names ignore upper and lower case, and each star is any text", () => {
		const skipped = [...files.SKIPPED_NAMES, "*.Log", "ab*ba", "*draft*", "x*y*yz"];
		for (const name of ["claude.md", "CLAUDE.md", "~$report.docx", "debug.LOG", "my-Draft-1.md", "draft", "x-y-yz"]) {
			expect(files.is_skipped_name(name, skipped), name).toBe(true);
		}
		for (const name of ["claude.md.txt", "tmp", "logs", "a.tmp.md", "aba", "draf-t", "x-yz"]) {
			expect(files.is_skipped_name(name, skipped), name).toBe(false);
		}
	});
});

describe("scan_folder", () => {
	test("a file is busy until it looked the same for 10 seconds", async () => {
		const pc = await start({ "a.md": "one" });
		expect((await pc.scan()).tree.local).toMatchObject([{ path: "a.md", busy: true }]);
		fs.writeFileSync(path.join(pc.root, "a.md"), "two!");
		expect((await pc.scan(files.QUIET_MS)).tree.local).toMatchObject([{ busy: true }]);
		expect((await pc.scan(files.QUIET_MS)).tree.local).toMatchObject([{ busy: false, hash: sha256("two!") }]);
	});

	test("a missing file stays unsure for 10 seconds", async () => {
		const pc = await start({ "a.md": "one" });
		await pc.scan();
		await pc.scan(files.QUIET_MS);
		fs.unlinkSync(path.join(pc.root, "a.md"));
		expect((await pc.scan()).tree).toEqual({ local: [], unsure: ["a.md"] });
		expect((await pc.scan(files.QUIET_MS)).tree).toEqual({ local: [], unsure: [] });
	});

	test("a clock that was set back does not make files busy for hours", async () => {
		const pc = await start({ "a.md": "one", "b.md": "two" });
		await pc.scan();
		await pc.scan(files.QUIET_MS);
		fs.unlinkSync(path.join(pc.root, "b.md"));
		await pc.scan();
		await pc.scan(-3_600_000);
		expect((await pc.scan(files.QUIET_MS)).tree).toMatchObject({ local: [{ path: "a.md", busy: false }], unsure: [] });
	});

	test("line ends and a byte order mark are no change for the cloud", async () => {
		const pc = await start({ "a.md": "\uFEFFone\r\ntwo\r\n" });
		await pc.scan();
		const { tree } = await pc.scan(files.QUIET_MS);
		expect(tree.local).toMatchObject([{ textHash: sha256("one\ntwo\n") }]);
	});

	test("a file that the server cannot take has the reason", async () => {
		const big = "x".repeat(900_001);
		const pc = await start({ "empty.png": "", "big.md": big, "big.png": big, "ok.md": "one" });
		fs.writeFileSync(path.join(pc.root, "bytes.md"), Buffer.from([0xff, 0xfe, 0x00]));
		await pc.scan();
		await pc.scan(files.QUIET_MS);
		const reasons = [...pc.looks].map(([name, look]) => [name, look.problem]);
		expect(Object.fromEntries(reasons)).toEqual({
			"empty.png": "empty",
			"big.md": "text-too-big",
			"big.png": null,
			"bytes.md": "not-text",
			"ok.md": null,
		});
	});

	test("a file that changes while it is read is still busy, also with the same size and time", async () => {
		const pc = await start({ "a.md": "one" });
		// A whole second, because Node cannot give a file the exact time of another one.
		const time = new Date(2026, 0, 1);
		fs.utimesSync(path.join(pc.root, "a.md"), time, time);
		await pc.scan();
		let observedEdit = false;
		const read = fs.promises.readFile;
		vi.spyOn(fs.promises, "readFile").mockImplementationOnce((async (file: string) => {
			expect(file).toBe(path.join(pc.root, "a.md"));
			const before = fs.statSync(file, { bigint: true }).ctimeNs;
			const bytes = await read(file);
			fs.writeFileSync(file, "two");
			// The simulated quiet period does not advance the Windows file clock.
			await vi.waitFor(() => {
				fs.utimesSync(file, time, time);
				expect(fs.statSync(file, { bigint: true }).ctimeNs).not.toBe(before);
			});
			observedEdit = true;
			return bytes;
		}) as never);
		const { tree } = await pc.scan(files.QUIET_MS);
		expect(observedEdit, "the disk change time advanced").toBe(true);
		expect(tree.local).toMatchObject([{ busy: true, hash: null }]);
		await pc.scan();
		expect((await pc.scan(files.QUIET_MS)).tree.local).toMatchObject([{ busy: false, hash: sha256("two") }]);
	});

	test("a folder that cannot be read is not an empty folder", async () => {
		const pc = await start({ "d/a.md": "one" });
		await pc.scan();
		await pc.scan(files.QUIET_MS);
		const readdir = fs.promises.readdir;
		vi.spyOn(fs.promises, "readdir").mockImplementation(((folder: string, options: { withFileTypes: true }) =>
			path.basename(folder) === "d"
				? Promise.reject(Object.assign(new Error("no"), { code: "EPERM" }))
				: readdir(folder, options)) as never);
		await pc.scan();
		const { tree } = await pc.scan(files.QUIET_MS);
		expect(tree.unsure).toEqual(["d"]);
		expect(tree.local.map((entry) => entry.path)).toEqual(["d", "d/a.md"]);
	});

	test("a junction is never followed", async () => {
		const pc = await start({ "a.md": "one" });
		const outside = path.join(pc.folder, "outside");
		fs.mkdirSync(outside);
		fs.writeFileSync(path.join(outside, "private.md"), "private");
		fs.symlinkSync(outside, path.join(pc.root, "link"), "junction");
		const { tree, unsure } = await pc.scan();
		expect(unsure).toEqual([{ path: "link", why: "link" }]);
		expect(tree.local.map((entry) => entry.path)).toEqual(["a.md"]);
	});
});

describe("do_local_action", () => {
	test("each action changes the disk, and the next scan finds nothing new", async () => {
		const pc = await start({ "a.md": "one", "d/b.md": "two", "e/": "" });
		await pc.scan();
		await pc.scan(files.QUIET_MS);
		await pc.act({ do: "make-folder", path: "f" });
		await pc.act({ do: "write", path: "f/new.md", expect: null, folderFileId: pc.file_id("f") }, "new");
		const [one, two] = [sha256("one"), sha256("two")];
		await pc.act({ do: "write", path: "a.md", expect: one, fileId: pc.file_id("a.md") }, "one, changed");
		await pc.act({
			do: "rename",
			kind: "file",
			from: "d/b.md",
			to: "f/b.md",
			expect: two,
			fileId: pc.file_id("d/b.md"),
		});
		await pc.act({ do: "remove", kind: "file", path: "f/b.md", expect: two, fileId: pc.file_id("f/b.md") });
		await pc.act({ do: "remove-folder", kind: "folder", path: "d", fileId: pc.file_id("d") });
		await pc.act({ do: "rename", kind: "folder", from: "f", to: "g", fileId: pc.file_id("f") });

		expect(pc.names()).toEqual(["a.md", "e", "g"]);
		expect([pc.read("a.md"), pc.read("g/new.md")]).toEqual(["one, changed", "new"]);
		expect((await pc.scan()).changes).toEqual([]);
		// No bytes of a removed or replaced file stay anywhere.
		expect(pc.kept()).toEqual([]);
	});

	test("nothing is replaced or removed when the disk is not as the plan saw it", async () => {
		const pc = await start({ "a.md": "edited", "b.md": "two", "d/c.md": "three", "e/": "" });
		const old = { expect: sha256("one"), fileId: pc.file_id("a.md"), kind: "file" as const };
		await expect(pc.act({ do: "write", path: "a.md", ...old }, "new")).rejects.toEqual(changed);
		await expect(pc.act({ do: "remove", path: "a.md", ...old })).rejects.toEqual(changed);
		await expect(pc.act({ do: "write", path: "a.md", expect: null }, "new")).rejects.toEqual(changed);
		const two = { expect: sha256("two"), fileId: pc.file_id("b.md"), kind: "file" as const };
		await expect(pc.act({ do: "rename", from: "b.md", to: "a.md", ...two })).rejects.toEqual(changed);
		const d = { kind: "folder" as const, path: "d", fileId: pc.file_id("d") };
		await expect(pc.act({ do: "remove-folder", ...d })).rejects.toEqual(changed);
		// Some disks have no safe file ids.
		const noId = { path: "e", expect: sha256("one"), fileId: null };
		await expect(pc.act({ do: "remove", kind: "file", ...noId })).rejects.toEqual(changed);

		expect([pc.read("a.md"), pc.read("b.md"), pc.read("d/c.md")]).toEqual(["edited", "two", "three"]);
	});

	test("nothing lands in another folder or on another file with the same path and bytes", async () => {
		const pc = await start({ "open/": "", "secret/": "", "a.md": "one" });
		const secret = pc.file_id("secret");
		const wrong = { expect: sha256("one"), fileId: pc.file_id("a.md") };
		fs.renameSync(path.join(pc.root, "secret"), path.join(pc.root, "moved"));
		fs.renameSync(path.join(pc.root, "open"), path.join(pc.root, "secret"));
		const into = { path: "secret/plan.md", folderFileId: secret };
		await expect(pc.act({ do: "write", expect: null, ...into }, "private")).rejects.toEqual(changed);
		await expect(pc.act({ do: "make-folder", ...into })).rejects.toEqual(changed);
		const move = { kind: "file" as const, from: "a.md", to: "secret/plan.md", folderFileId: secret, ...wrong };
		await expect(pc.act({ do: "rename", ...move })).rejects.toEqual(changed);
		fs.renameSync(path.join(pc.root, "a.md"), path.join(pc.root, "b.md"));
		fs.writeFileSync(path.join(pc.root, "a.md"), "one");
		await expect(pc.act({ do: "remove", kind: "file", path: "a.md", ...wrong })).rejects.toEqual(changed);

		expect(fs.readdirSync(path.join(pc.root, "secret"))).toEqual([]);
		expect(pc.read("a.md")).toBe("one");
	});

	test("an edit between the check and the replace becomes a conflict copy", async () => {
		const pc = await start({ "report.md": "one" });
		const rename = fs.renameSync;
		vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
			fs.writeFileSync(to, "typed just now");
			rename(from, to);
		});
		const target = { path: "report.md", expect: sha256("one"), fileId: pc.file_id("report.md") };
		const done = await pc.act({ do: "write", ...target }, "from the cloud");

		expect(done.hasNew).toBe(true);
		expect(pc.read("report.md")).toBe("from the cloud");
		const copy = pc.names().find((name) => /^report\.conflict-pc-.*\.md$/u.test(name))!;
		expect(pc.read(copy)).toBe("typed just now");
	});

	test("an edit that cannot get a name in the folder waits in tmp", async () => {
		const pc = await start({ "report.md": "one" });
		const [rename, link] = [fs.renameSync, fs.linkSync];
		vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
			fs.writeFileSync(to, "typed just now");
			rename(from, to);
		});
		vi.spyOn(fs, "linkSync")
			.mockImplementationOnce(link)
			.mockImplementationOnce(() => {
				throw Object.assign(new Error("broken"), { code: "EIO" });
			});
		const target = { path: "report.md", expect: sha256("one"), fileId: pc.file_id("report.md") };
		await pc.act({ do: "write", ...target }, "from the cloud");
		expect(pc.read("report.md")).toBe("from the cloud");
		expect(pc.kept()).toEqual(["typed just now"]);
	});

	test("a virus scanner that holds a new file for a moment is no problem", async () => {
		const busy = () => {
			throw Object.assign(new Error("busy"), { code: "EPERM" });
		};
		// The first rename of a round is the one that finds out what the disk can do.
		vi.spyOn(fs, "renameSync").mockImplementationOnce(busy);
		const pc = await start({ "a.md": "one", "b.md": "two" });
		expect(pc.place.fileIds).toBe(true);

		vi.spyOn(fs, "linkSync").mockImplementationOnce(busy);
		const moved = { expect: sha256("one"), fileId: pc.file_id("a.md") };
		await pc.act({ do: "rename", kind: "file", from: "a.md", to: "c.md", ...moved });

		vi.spyOn(fs, "linkSync").mockImplementationOnce(busy);
		await pc.act({ do: "write", path: "b.md", expect: sha256("two"), fileId: pc.file_id("b.md") }, "new");
		expect([pc.names(), pc.read("b.md"), pc.kept()]).toEqual([["b.md", "c.md"], "new", []]);
	});

	test("a save at any step of a move is not lost", async () => {
		const real = { ...fs };
		const reached: string[] = [];
		for (const isBusy of [false, true]) {
			// Save before the first step on the disk, then before the second one, until the move has no more steps.
			for (let at = 1, isReached = true; isReached; at++) {
				isReached = false;
				const pc = await start({ "a.md": "one" });
				const moved = { expect: sha256("one"), fileId: pc.file_id("a.md") };
				let steps = 0;
				for (const step of ["renameSync", "linkSync", "unlinkSync", "rmSync"] as const) {
					vi.spyOn(fs, step).mockImplementation((...args: unknown[]) => {
						if (++steps === at) {
							isReached = true;
							reached.push(step);
							// Many programs save with a new file and a rename. This one is outside the synced folder, so the
							// check below cannot find the text in it.
							real.writeFileSync(path.join(pc.folder, "new"), "typed just now");
							real.renameSync(path.join(pc.folder, "new"), path.join(pc.root, "a.md"));
							if (isBusy) throw Object.assign(new Error("busy"), { code: "EBUSY" });
						}
						(real[step] as (...args: unknown[]) => void)(...args);
					});
				}
				await pc.act({ do: "rename", kind: "file", from: "a.md", to: "b.md", ...moved });
				vi.restoreAllMocks();
				const texts = [...pc.names().map(pc.read), ...pc.kept()];
				if (isReached) expect(texts, `a save before ${reached.at(-1)}, busy: ${isBusy}`).toContain("typed just now");
			}
		}
		// Out of the folder, to the new name, and out of `tmp/`. No step deletes the old name.
		const steps = ["renameSync", "linkSync", "rmSync"];
		expect(reached).toEqual([...steps, ...steps]);
	});

	test("a file that comes to the new name right before a move gives it is not replaced", async () => {
		const pc = await start({ "a.md": "one" });
		const link = fs.linkSync;
		vi.spyOn(fs, "linkSync").mockImplementationOnce((from, to) => {
			fs.writeFileSync(to, "typed just now");
			link(from, to);
		});
		const moved = { from: "a.md", to: "b.md", expect: sha256("one"), fileId: pc.file_id("a.md") };
		await expect(pc.act({ do: "rename", kind: "file", ...moved })).rejects.toEqual(changed);
		expect([pc.read("a.md"), pc.read("b.md"), pc.kept()]).toEqual(["one", "typed just now", []]);
	});

	test.runIf(process.platform === "win32")(
		"a file goes back after one second when nobody can make its new name",
		async () => {
			const pc = await start({ "a.md": "one", "d/": "" });
			// Everyone may do everything in this folder, but not add a file.
			execFileSync("icacls", [path.join(pc.root, "d"), "/deny", "*S-1-1-0:(WD)"]);
			const moved = { from: "a.md", to: "d/a.md", expect: sha256("one"), fileId: pc.file_id("a.md") };
			await expect(pc.act({ do: "rename", kind: "file", ...moved })).rejects.toMatchObject({ code: "busy" });
			expect([pc.names(), pc.kept(), pc.place.waitMs]).toEqual([["a.md", "d"], [], 59_000]);

			// When its old name does not work either, it waits in `tmp/` after one more second.
			vi.spyOn(fs, "linkSync").mockImplementation(() => {
				throw Object.assign(new Error("busy"), { code: "EPERM" });
			});
			await expect(pc.act({ do: "rename", kind: "file", ...moved })).rejects.toMatchObject({ code: "waits_in_tmp" });
			expect(pc.place.waitMs).toBe(57_000);
		},
	);

	test.runIf(process.platform === "win32")("a file does not leave a folder where nobody can put it back", async () => {
		const pc = await start({ "d/a.md": "one" });
		execFileSync("icacls", [path.join(pc.root, "d"), "/deny", "*S-1-1-0:(WD)"]);
		pc.place.waitMs = 1000;
		const moved = { from: "d/a.md", to: "d/b.md", expect: sha256("one"), fileId: pc.file_id("d/a.md") };
		await expect(pc.act({ do: "rename", kind: "file", ...moved })).rejects.toMatchObject({ code: "busy" });
		expect([pc.read("d/a.md"), pc.kept(), fs.readdirSync(pc.place.tmp)]).toEqual(["one", [], []]);
	});

	test("a file that a program puts there while the replace waits is not replaced", async () => {
		const pc = await start({ "report.md": "one" });
		const report = path.join(pc.root, "report.md");
		const rename = fs.renameSync;
		vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
			// The program had the old file open. Now it saves with a new file and a rename.
			fs.writeFileSync(report + ".new", "saved just now");
			rename(report + ".new", report);
			throw Object.assign(new Error("busy"), { code: "EPERM" });
		});
		const target = { path: "report.md", expect: sha256("one"), fileId: pc.file_id("report.md") };
		await expect(pc.act({ do: "write", ...target }, "from the cloud")).rejects.toEqual(changed);
		expect(pc.read("report.md")).toBe("saved just now");
	});

	test("a file that goes away while sync reads it is a change, not an error", async () => {
		const pc = await start({ "report.md": "one" });
		const target = { path: "report.md", expect: sha256("one"), fileId: pc.file_id("report.md") };
		const create = fs.createReadStream;
		vi.spyOn(fs, "createReadStream").mockImplementationOnce((file, options) => {
			const stream = create(file, options);
			stream.on("end", () => fs.unlinkSync(path.join(pc.root, "report.md")));
			return stream;
		});
		await expect(pc.act({ do: "write", ...target }, "from the cloud")).rejects.toEqual(changed);
	});

	test.runIf(process.platform === "win32")("a replace that does not work keeps the Read-only mark", async () => {
		const pc = await start({ "report.md": "one" });
		const report = path.join(pc.root, "report.md");
		fs.chmodSync(report, 0o444);
		const target = { path: "report.md", expect: sha256("one"), fileId: pc.file_id("report.md") };
		vi.spyOn(fs, "renameSync").mockImplementation(() => {
			throw Object.assign(new Error("busy"), { code: "EPERM" });
		});
		pc.place.waitMs = 0;
		const write = pc.act({ do: "write", ...target }, "from the cloud");
		await expect(write).rejects.toEqual(expect.objectContaining({ code: "busy" }));
		expect(fs.statSync(report).mode & 0o200).toBe(0);
		vi.restoreAllMocks();
		fs.chmodSync(report, 0o666);
	});

	test("an edit between the check and the delete stays in the folder", async () => {
		const pc = await start({ "a.md": "one" });
		const rename = fs.renameSync;
		vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
			fs.writeFileSync(from, "typed just now");
			rename(from, to);
		});
		const target = { path: "a.md", expect: sha256("one"), fileId: pc.file_id("a.md") };
		await expect(pc.act({ do: "remove", kind: "file", ...target })).rejects.toEqual(changed);
		expect(pc.read("a.md")).toBe("typed just now");
		expect(pc.kept()).toEqual([]);
	});

	test("an edit goes to the safety folder when a new file has its place", async () => {
		const pc = await start({ "d/": "", "d/a.md": "one" });
		const rename = fs.renameSync;
		vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
			fs.writeFileSync(from, "typed just now");
			rename(from, to);
			fs.writeFileSync(from, "a new file");
		});
		const target = { path: "d/a.md", expect: sha256("one"), fileId: pc.file_id("d/a.md") };
		const failed = await pc.act({ do: "remove", kind: "file", ...target }).catch((error) => error);
		expect(failed).toEqual(changed);
		expect(pc.read("d/a.md")).toBe("a new file");
		// The report needs the path. Nobody would look there without it.
		expect(failed.savedTo.replaceAll("\\", "/")).toMatch(/\/safety\/[^/]+\/d\/a\.md$/u);
		expect(fs.readFileSync(failed.savedTo, "utf8")).toBe("typed just now");
	});

	test("a file that goes away right before its action is a change, not an error", async () => {
		const pc = await start({ "a.md": "one", "b.md": "two" });
		const rename = fs.renameSync;
		vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
			fs.unlinkSync(from);
			rename(from, to);
		});
		const target = { path: "a.md", expect: sha256("one"), fileId: pc.file_id("a.md") };
		await expect(pc.act({ do: "remove", kind: "file", ...target })).rejects.toEqual(changed);

		const other = { path: "b.md", expect: sha256("two"), fileId: pc.file_id("b.md") };
		const link = fs.linkSync;
		vi.spyOn(fs, "linkSync").mockImplementationOnce((from, to) => {
			fs.unlinkSync(from);
			link(from, to);
		});
		await expect(pc.act({ do: "write", ...other }, "new")).rejects.toEqual(changed);
	});

	test("a path that leaves the synced folder is refused", async () => {
		const pc = await start({ "d/": "" });
		for (const place of ["../a.md", "d/../../a.md", "/a.md", "d//a.md"]) {
			const write = pc.act({ do: "write", path: place, expect: null }, "new");
			await expect(write, place).rejects.toMatchObject({ code: "unsafe_path" });
		}
		expect(fs.readdirSync(pc.folder).sort()).toEqual(["notes", "notes.bonobo-sync"]);
	});

	test.runIf(process.platform === "win32")(
		"a file with the Read-only mark of Windows is replaced and deleted",
		async () => {
			const pc = await start({ "a.md": "one", "b.md": "two" });
			for (const name of ["a.md", "b.md"]) fs.chmodSync(path.join(pc.root, name), 0o444);
			pc.place.waitMs = 0;
			await pc.act({ do: "write", path: "a.md", expect: sha256("one"), fileId: pc.file_id("a.md") }, "new");
			await pc.act({ do: "remove", kind: "file", path: "b.md", expect: sha256("two"), fileId: pc.file_id("b.md") });
			expect([pc.names(), pc.read("a.md"), pc.kept()]).toEqual([["a.md"], "new", []]);
		},
	);

	test.runIf(process.platform === "win32")(
		"a local name that sync would not make can still be moved away",
		async () => {
			const pc = await start({ "d/": "" });
			const aux = path.toNamespacedPath(path.join(pc.root, "d", "aux.md"));
			fs.writeFileSync(aux, "edited");
			const action = {
				do: "to-safety",
				kind: "file" as const,
				path: "d/aux.md",
				expect: sha256("edited"),
				fileId: null,
			};
			await pc.act(action);
			expect(fs.readdirSync(path.join(pc.root, "d"))).toEqual([]);
			expect(pc.kept()).toEqual(["edited"]);
		},
	);

	test("a new file that nobody can read right after the write is read by the next scan", async () => {
		const pc = await start({});
		vi.spyOn(fs.promises, "readFile").mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }));
		await pc.act({ do: "write", path: "a.md", expect: null }, "new");
		expect(pc.looks.get("a.md")).toMatchObject({ hash: null });
		expect((await pc.scan()).tree.local).toMatchObject([{ busy: false, hash: sha256("new") }]);
	});

	test.runIf(process.platform === "win32")("a file is not deleted while a program can still write to it", async () => {
		const pc = await start({ "a.md": "one" });
		const target = { path: "a.md", expect: sha256("one"), fileId: pc.file_id("a.md") };
		const handle = fs.openSync(path.join(pc.root, "a.md"), "r+");
		pc.place.waitMs = 0;
		await expect(pc.act({ do: "remove", kind: "file", ...target })).rejects.toMatchObject({ code: "busy" });
		fs.writeSync(handle, "typed later", 0);
		fs.closeSync(handle);
		expect(pc.read("a.md")).toBe("typed later");
	});

	test.runIf(process.platform === "win32")(
		"a file that another program holds open is tried again for a while, then left alone",
		async () => {
			const pc = await start({ "a.md": "one", "d/b.md": "two" });
			const target = { path: "a.md", expect: sha256("one"), fileId: pc.file_id("a.md") };
			// Windows gives this process alone the file: 0x10000000 is UV_FS_O_EXLOCK.
			const handle = fs.openSync(path.join(pc.root, "a.md"), fs.constants.O_RDWR | 0x10000000);
			for (const action of [
				{ do: "remove", kind: "file" as const, ...target },
				{ do: "rename", kind: "file" as const, from: "a.md", to: "c.md", ...target },
			]) {
				// The round has time for three more tries.
				pc.place.waitMs = 600;
				await expect(pc.act(action)).rejects.toMatchObject({ code: "busy" });
				expect(pc.place.waitMs).toBe(0);
			}
			await expect(pc.act({ do: "write", ...target }, "new")).rejects.toMatchObject({ code: "busy" });
			fs.closeSync(handle);
			// Or the program opens it after the check.
			const rename = vi.spyOn(fs, "renameSync").mockImplementation(() => {
				throw Object.assign(new Error("busy"), { code: "EPERM" });
			});
			await expect(pc.act({ do: "write", ...target }, "new")).rejects.toMatchObject({ code: "busy" });
			rename.mockRestore();
			expect(pc.kept()).not.toContain("one");
			expect(pc.names()).toEqual(["a.md", "d"]);
			expect(pc.read("a.md")).toBe("one");

			await pc.act({ do: "write", ...target }, "new");
			expect(pc.read("a.md")).toBe("new");
		},
	);

	test("system files go with their folder, other skipped files keep it", async () => {
		const pc = await start({ "d/desktop.ini": "x", "e/node_modules/a.js": "x" });
		await pc.scan();
		const inside = (name: string) => pc.looks.get(name)!.skippedInside;
		expect([inside("d"), inside("e")]).toEqual([false, true]);
		await pc.act({ do: "remove-folder", kind: "folder", path: "d", fileId: pc.file_id("d") });
		const e = { kind: "folder" as const, path: "e", fileId: pc.file_id("e") };
		await expect(pc.act({ do: "remove-folder", ...e })).rejects.toEqual(changed);
		expect(pc.names()).toEqual(["e"]);
	});

	test("a folder that became a junction is not written through", async () => {
		const pc = await start({ "d/": "" });
		const outside = path.join(pc.folder, "outside");
		fs.renameSync(path.join(pc.root, "d"), outside);
		fs.symlinkSync(outside, path.join(pc.root, "d"), "junction");
		await expect(pc.act({ do: "write", path: "d/a.md", expect: null }, "new")).rejects.toEqual(changed);
		expect(fs.readdirSync(outside)).toEqual([]);
	});
});

describe("save_download", () => {
	test("a download that stops or has another length leaves nothing behind", async () => {
		const pc = await start({});
		async function* broken() {
			yield Buffer.from("half");
			throw new Error("connection lost");
		}
		const stopped = expect.objectContaining({ code: "storage_interrupted" });
		await expect(files.save_download(pc.place, broken())).rejects.toEqual(stopped);
		await expect(files.save_download(pc.place, [Buffer.from("half")], 8)).rejects.toEqual(stopped);
		expect(pc.kept()).toEqual([]);
	});
});

describe("after a stop", () => {
	test("tmp is cleaned, and an edit in it is saved", async () => {
		const pc = await start({});
		const write = (name: string, text: string) => fs.writeFileSync(path.join(pc.place.tmp, name), text);
		write("download-0123456789abcdef", "half");
		write(`user-${sha256("one")}-00000000-a.md`, "one");
		write(`user-${sha256("one")}-11111111-b.md`, "typed just now");
		const { saved } = await files.recover_tmp(pc.place, pc.looks);
		expect(saved.map((file) => path.basename(file))).toEqual(["b.md"]);
		expect(pc.kept()).toEqual(["typed just now"]);
	});

	test("a second name in tmp of a file that is still in the folder goes away", async () => {
		const pc = await start({ "a.md": "one", "b.md": "two" });
		await pc.scan();
		// Sync was killed while it waited to replace this file. Then the user saved it.
		fs.linkSync(path.join(pc.root, "a.md"), path.join(pc.place.tmp, `user-${sha256("one")}-00000000-a.md`));
		fs.writeFileSync(path.join(pc.root, "a.md"), "typed just now");
		// This file is not in the folder any more. That the user has a second name of it somewhere else is not enough.
		fs.linkSync(path.join(pc.root, "b.md"), path.join(pc.folder, "backup.md"));
		fs.renameSync(path.join(pc.root, "b.md"), path.join(pc.place.tmp, `user-${sha256("two")}-00000000-b.md`));
		fs.writeFileSync(path.join(pc.folder, "backup.md"), "an edit");
		const { saved } = await files.recover_tmp(pc.place, pc.looks);
		expect(saved.map((file) => path.basename(file))).toEqual(["b.md"]);
		expect(pc.kept()).toEqual(["an edit"]);
		expect(pc.read("a.md")).toBe("typed just now");
	});

	test("a disk without file ids never makes an edit in tmp look like a second name", async () => {
		const pc = await start({ "a.md": "an edit" });
		await pc.scan();
		// On a disk like this two files can have the same id. A link gives the same picture here.
		fs.linkSync(path.join(pc.root, "a.md"), path.join(pc.place.tmp, `user-${sha256("one")}-00000000-b.md`));
		const { saved } = await files.recover_tmp({ ...pc.place, fileIds: false }, pc.looks);
		expect(saved.map((file) => path.basename(file))).toEqual(["b.md"]);
	});
});

describe("open_state", () => {
	test("keeps the rows, and never half of one save", async () => {
		const file = path.join(scratch(), "state.sqlite");
		const state = await open_state(file);
		state.save([
			{ in: "base", id: "1", row: { name: "a.md" } },
			{ in: "looks", id: "a.md", row: { since: 0 } },
		]);
		const loop: Record<string, unknown> = {};
		loop.loop = loop;
		const half = [
			{ in: "base", id: "1", row: null },
			{ in: "base", id: "2", row: loop },
		];
		expect(() => state.save(half)).toThrow("circular");
		expect([...state.base.keys()]).toEqual(["1"]);
		state.close();

		const again = await open_state(file);
		expect([...again.base]).toEqual([["1", { name: "a.md" }]]);
		expect([...again.looks]).toEqual([["a.md", { since: 0 }]]);
		again.close();
	});

	test("a second program cannot open the state, also when it does not see the lock of the first", async () => {
		const file = path.join(scratch(), "state.sqlite");
		for (const _start of ["new", "again"]) {
			const state = await open_state(file);
			await expect(open_state(file)).rejects.toMatchObject({ code: "busy" });
			state.close();
		}
	});

	test("a full disk during a save has the code of a full disk", async () => {
		const state = await open_state(path.join(scratch(), "state.sqlite"));
		const { exec } = DatabaseSync.prototype;
		vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
			if (sql === "COMMIT") throw Object.assign(new Error("full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
			exec.call(this, sql);
		});
		expect(() => state.save([{ in: "base", id: "1", row: {} }])).toThrow(expect.objectContaining({ code: "ENOSPC" }));
		expect(state.base.size).toBe(0);
		state.close();
	});

	test("refuses a state that it cannot understand and changes nothing in it", async () => {
		const folder = scratch();
		const newer = path.join(folder, "newer.sqlite");
		const database = new DatabaseSync(newer);
		database.exec("PRAGMA user_version = 99");
		database.close();
		const broken = path.join(folder, "broken.sqlite");
		fs.writeFileSync(broken, "not a database".repeat(100));
		for (const file of [newer, broken]) {
			const before = fs.readFileSync(file);
			await expect(open_state(file)).rejects.toMatchObject({ code: "invalid_state" });
			expect(fs.readFileSync(file).equals(before)).toBe(true);
		}
	});
});

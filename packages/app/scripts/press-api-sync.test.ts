import fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { ALL, type Fault, fixture, json, sha256, synced } from "./press-api-sync.test-fixtures.ts";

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

	test("a file that the user saves again while it gets its new name: both texts stay", async () => {
		const f = await synced();
		f.change(f.c, { name: "moved.md" });
		const env = { SYNC_SAVE_AGAIN: fs.realpathSync.native(f.file("c.md")) };
		const { report } = await f.sync([], env);
		expect(f.disk()).toEqual(["c.md=typed just now", ...ALL.slice(1), "moved.md=cloud-c"]);
		expect(report.notes).toEqual([{ why: "only-here", path: "c.md" }]);
	});

	test("a file that the user saves again while its new name does not work: the old text goes to safety", async () => {
		const f = await synced();
		f.change(f.c, { name: "moved.md" });
		const faults: Fault[] = [{ on: ["linkSync"], path: "/moved\\.md$", code: "EPERM" }];
		const env = {
			SYNC_SAVE_AGAIN: fs.realpathSync.native(f.file("c.md")),
			SYNC_FAULTS: JSON.stringify(faults),
		};
		const { report } = await f.sync([], env);
		expect(f.disk()).toEqual(["c.md=typed just now", ...ALL.slice(1)]);
		expect(report.safety.map((file) => fs.readFileSync(file, "utf8"))).toEqual(["cloud-c"]);
		expect(report.notes).toContainEqual({ why: "busy", path: "c.md" });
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

	test("access lost in a folder with a new name: the file goes before anything is loaded", async () => {
		const f = await synced();
		f.change(f.d, { name: "e" });
		f.change(f.a, { locked: true });
		f.add("root", "new.md", "new");
		f.remote.api = (route, _body, response) => {
			if (route !== "files/download-urls") return false;
			json(response, { message: "Unauthorized" }, 401);
			return true;
		};
		const { report } = await f.sync();
		expect(report.status).toBe("stopped");
		expect(f.disk()).toEqual(["c.md=cloud-c", "e/", "e/b.md=cloud-b"]);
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

	test("refreshes the list before retrying a move later in a batch", async () => {
		const f = await fixture();
		f.add("root", "a.md", "first");
		const b = f.add("root", "b.md", "second");
		f.remote.api = (route) => {
			if (route === "files/download-urls") {
				f.remote.api = undefined;
				f.change(b, { name: "c.md" });
			}
			return false;
		};
		const result = await f.sync();
		expect(f.disk()).toEqual(["a.md=first", "c.md=second"]);
		expect(result.code, result.stderr).toBe(0);
		expect(f.gets).toHaveLength(2);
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
				{ why: "busy", path: "mine.md" },
				{ why: "busy", path: "old.md" },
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
		const next = f.add(f.d, "new.md", "cloud-new");
		f.change(next, { pending: true });
		const { code, report } = await f.sync();
		expect(code).toBe(1);
		expect(report).toMatchObject({ status: "partial", notes: [{ why: "pending", path: "d/new.md" }] });
		expect(f.disk()).toEqual(ALL);
		f.change(next, { pending: false });
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toEqual([...ALL, "d/new.md=cloud-new"]);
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

	test("stops before downloading from an older server without saved locations", async () => {
		const f = await synced();
		f.change(f.a, { content: "cloud-a2" });
		f.remote.api = (route, _body, response) => {
			if (route !== "files/download-urls") return false;
			const link = {
				fileNodeId: f.a,
				url: `${f.storage}/${f.a}`,
				expiresAt: Date.now() + 900_000,
				contentVersion: "new",
			};
			json(response, { items: [link], errors: [] });
			return true;
		};
		expect((await f.sync()).report.runError?.code).toBe("old_server");
		expect(f.gets).toEqual([]);
		expect(f.disk()).toEqual(ALL);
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
			[{ key: { sponsorUserId: "u2" }, root: { locked: true } }, "other_source"],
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

	test("a removed selection stays stopped until the user starts a new sync", async () => {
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
		expect((await f.sync()).report.runError?.code).toBe("folder_lost");
		fs.renameSync(f.target + ".bonobo-sync", away + ".bonobo-sync");
		fs.renameSync(f.target, away);
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toEqual(f.disk(away));
		const { report } = await f.sync();
		expect([report.status, report.actions]).toEqual(["complete", {}]);
		for (const name of fs.readdirSync(f.target)) fs.rmSync(f.file(name), { recursive: true });
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toEqual(f.disk(away));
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

describe("sync when the synced folder itself is locked", () => {
	const later = (minutes: number) => ({ SYNC_LATER_MS: String(minutes * 60_000) });

	test("the second look, 15 minutes later, removes the copies and never deletes an edited or a new file", async () => {
		const f = await synced();
		f.write("c.md", "my edit");
		f.write("d/new.md", "my new file");
		// This edit has the size and the time of the old file, so only the bytes show it.
		const { atime, mtime } = fs.statSync(f.file("d/a.md"));
		f.write("d/a.md", "mine--a");
		fs.utimesSync(f.file("d/a.md"), atime, mtime);
		const files = f.disk();
		f.remote.root.locked = true;

		const first = await f.sync();
		expect([first.code, first.report.runError?.code]).toEqual([1, "permission_denied"]);
		expect(first.report.message).toContain("Nothing was changed.");
		expect(f.disk()).toEqual(files);
		expect((await f.sync([], later(14))).report.actions).toEqual({});
		expect(f.disk()).toEqual(files);

		const { code, report } = await f.sync([], later(16));
		expect([code, report.status, report.runError?.code]).toEqual([1, "stopped", "permission_denied"]);
		expect(f.disk()).toEqual([]);
		expect(f.kept().sort(), "only the files of the user, not the copy of b.md").toEqual([
			"mine--a",
			"my edit",
			"my new file",
		]);
		expect(report.message).toMatch(/Copies deleted: 1\..*Items that are still in .*: 0\.$/);
		expect(report.safety).toHaveLength(3);
	});

	test("files that the user had before the first sync go to the safety folder, also after an upload by hand", async () => {
		const f = await fixture();
		f.add("root", "copy.md", "cloud");
		f.add("root", "mine.md", "my file");
		fs.mkdirSync(f.target);
		const edited = f.add("root", "edited.md", "cloud");
		f.write("mine.md", "my file");
		expect((await f.sync()).report.actions).toMatchObject({ join: 1 });
		f.write("edited.md", "my edit");
		f.change(edited, { content: "my edit" });
		expect((await f.sync()).code).toBe(0);

		f.remote.root.locked = true;
		await f.sync();
		const { report } = await f.sync([], later(16));
		expect(f.disk()).toEqual([]);
		expect(f.kept().sort()).toEqual(["my edit", "my file"]);
		expect(report.message).toContain("Copies deleted: 1.");
	});

	test("another answer between two looks starts the time again", async () => {
		const f = await synced();
		f.remote.root.locked = true;
		await f.sync();
		f.remote.root.locked = false;
		expect((await f.sync([], later(5))).code).toBe(0);
		f.remote.root.locked = true;
		await f.sync([], later(16));
		expect(f.disk(), "after a good answer").toEqual(ALL);

		f.remote.api = (route, _body, response) => {
			if (route !== "files/download-urls") return false;
			json(response, { items: [], errors: [{ fileNodeId: "root", message: "Not found", errorCode: "not_found" }] });
			return true;
		};
		await f.sync([], later(20));
		f.remote.api = undefined;
		await f.sync([], later(32));
		expect(f.disk(), "after the folder was in the Trash").toEqual(ALL);
		await f.sync([], later(48));
		expect(f.disk()).toEqual([]);
	});

	test("a first look with a wrong clock does not keep the copies for years", async () => {
		const f = await synced();
		f.remote.root.locked = true;
		await f.sync([], later(1_000_000));
		await f.sync();
		expect(f.disk()).toEqual(ALL);
		await f.sync([], later(16));
		expect(f.disk()).toEqual([]);
	});

	test("every other answer about the folder changes nothing", async () => {
		const f = await synced();
		f.remote.root.locked = true;
		const no = { fileNodeId: "root", message: "Permission denied", errorCode: "permission_denied" };
		for (const [name, status, body] of [
			["in the Trash", 200, { items: [], errors: [{ ...no, errorCode: "not_found" }] }],
			["another folder", 200, { items: [], errors: [{ ...no, fileNodeId: "other" }] }],
			["two answers", 200, { items: [], errors: [no, no] }],
			["a link", 200, { items: [{ fileNodeId: "root" }], errors: [no] }],
			["no list", 200, {}],
			["refused", 403, { message: "Permission denied", errorCode: "permission_denied" }],
			["broken", 500, { message: "Internal error", errorCode: "internal_error" }],
		] as const) {
			f.remote.api = undefined;
			expect((await f.sync()).report.message).toContain("Nothing was changed.");
			f.remote.api = (route, _body, response) => {
				if (route !== "files/download-urls") return false;
				json(response, body, status);
				return true;
			};
			const { code, report } = await f.sync([], later(16));
			expect([code, report.status, report.actions], name).toEqual([1, "stopped", {}]);
			expect(f.disk(), name).toEqual(ALL);
		}
	});

	test("a folder that moved into a locked folder is lost too", async () => {
		const f = await synced();
		Object.assign(f.remote.root, { locked: true, isMissing: true });
		await f.sync();
		expect(f.disk()).toEqual(ALL);
		await f.sync([], later(16));
		expect(f.disk()).toEqual([]);
	});

	test("when the access comes back, all files come again and the edit stays in the safety folder", async () => {
		const f = await synced();
		f.write("c.md", "my edit");
		f.remote.root.locked = true;
		await f.sync();
		await f.sync([], later(16));
		expect(f.disk()).toEqual([]);

		f.remote.root.locked = false;
		const { code, stderr } = await f.sync();
		expect(code, stderr).toBe(0);
		expect(f.disk()).toEqual(ALL);
		expect(f.kept()).toEqual(["my edit"]);
	});
});

/**
 * The rule for each item that cannot be done now: it never stops, hides or delays the others for long. The round always
 * ends, frees the lock, and names the item with its reason.
 */

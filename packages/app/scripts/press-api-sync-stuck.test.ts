import fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, test } from "vitest";
import { type Fault, fixture, json, sha256, synced } from "./press-api-sync.test-fixtures.ts";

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
			fault: { on: ["renameSync"], path: "/s\\.md$" },
			isNewPath: true,
			add: (f) => {
				const id = f.add("root", "s.md", "old");
				return () => f.change(id, { name: "t.md" });
			},
		},
		"rename a file to a name that nobody can make": {
			end: ["t.md=mine"],
			path: "s.md",
			fault: { on: ["linkSync"], path: "/t\\.md$" },
			isNewPath: true,
			edit: "mine",
			add: (f) => {
				const id = f.add("root", "s.md", "old");
				return () => {
					f.change(id, { name: "t.md" });
					f.write("s.md", "mine");
				};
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
			fault: { on: ["renameSync"], path: "/s-1\\.md$" },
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
			fault: { on: ["openSync", "createReadStream", "linkSync"], path: "/user-[^/]*-s\\.md$" },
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
			fault: { on: ["renameSync"], path: "/s\\.md$" },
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
		expect(PAIRS).toHaveLength(47);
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
		const { code, report } = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults) });
		expect([code, report.status]).toEqual([1, "partial"]);
		expect(report.notes).toEqual([
			{ why: "busy", path: expect.stringMatching(/^download-/u) },
			{ why: "failed", path: "a.md", code: "EIO" },
		]);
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
		// Each of these files waits 10 seconds for its name. In this time the user deletes a file and saves another one.
		for (let index = 0; index < 7; index++) f.add("root", `new-${index}.md`, "new");
		f.remote.storage = () => {
			fs.rmSync(f.file("c.md"), { force: true });
			f.write("mine.md", "typed just now");
			return false;
		};
		const faults: Fault[] = [{ on: ["linkSync"], path: "/new-\\d\\.md$", code: "EBUSY" }];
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
		// Four at a time: 30 seconds for each half, then 10 for the last try of the first half.
		expect(waitedMs).toBeLessThanOrEqual(2 * 30_000 + 10_000);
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

	test("a moved file that is still open in tmp is named, and no copy stays when the program closes it", async () => {
		const faults: Fault[] = [{ on: ["rmSync", "openSync"], path: "/user-[^/]*-c\\.md$", code: "EBUSY" }];
		const open = { SYNC_FAULTS: JSON.stringify(faults) };
		async function moved() {
			const f = await synced();
			f.change(f.c, { name: "moved.md" });
			const { code, report } = await f.sync([], open);
			expect([code, report.notes]).toEqual([1, [{ why: "busy", path: "moved.md" }]]);
			expect(f.kept()).toEqual(["cloud-c"]);
			return f;
		}

		const lost = await moved();
		lost.change(lost.c, { locked: true });
		expect((await lost.sync([], open)).report.notes).toContainEqual({ why: "busy", path: "c.md" });
		await lost.sync();
		expect([lost.disk(), lost.kept()]).toEqual([["d/", "d/a.md=cloud-a", "d/b.md=cloud-b"], []]);

		// The open name is a second name of the file. So it has this edit too, and it can still go.
		const edited = await moved();
		edited.write("moved.md", "typed later");
		await edited.sync();
		expect(edited.disk()).toContain("moved.md=typed later");
		expect(edited.kept()).toEqual([]);
	});

	test("files that stay open in tmp cost no waiting, and are named one time", async () => {
		const f = await synced();
		for (let index = 0; index < 7; index++) {
			const name = `user-${sha256("cloud-c")}-0000000${index}-c.md`;
			fs.linkSync(f.file("c.md"), path.join(f.target + ".bonobo-sync", "tmp", name));
		}
		const faults: Fault[] = [{ on: ["rmSync"], path: "/user-", code: "EBUSY" }];
		const { report, waitedMs } = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults) });
		expect([report.notes, waitedMs]).toEqual([[{ why: "busy", path: "c.md" }], 0]);
	});

	test("a folder that is stuck in each round does not hold the downloads", async () => {
		const f = await synced();
		f.change(f.d, { name: "e" });
		const faults: Fault[] = [{ on: ["renameSync"], path: "/d$", code: "EPERM" }];
		for (const round of [1, 2, 3]) {
			f.add("root", `new-${round}.md`, "new");
			f.change(f.b, { content: `cloud-${round}` });
			const { report } = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults) });
			expect(report.notes).toEqual([{ why: "busy", path: "d" }]);
			expect(f.disk()).toEqual(expect.arrayContaining([`new-${round}.md=new`, `d/b.md=cloud-${round}`]));
		}
	});

	test("a break of the network counts one time for the downloads that wait together", { timeout: 30_000 }, async () => {
		const f = await synced();
		for (let index = 0; index < 10; index++) f.add("root", `new-${index}.md`, "new");
		// Four downloads run at the same time. They get nothing. After that, each other file fails one time.
		f.remote.storage = (id, response) => {
			if (f.gets.length <= 4) return true;
			if (f.gets.filter((each) => each === id).length > 1) return false;
			response.destroy();
			return true;
		};
		const { code, stderr } = await f.sync([], { SYNC_SILENT: "1" });
		expect(code, stderr).toBe(0);
	});

	test("an item that waits for the place of a stuck one is named too", async () => {
		const f = await synced();
		f.change(f.a, { name: "z.md" });
		f.change(f.b, { name: "a.md" });
		const faults: Fault[] = [{ on: ["renameSync"], path: "/a\\.md$", code: "EBUSY" }];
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

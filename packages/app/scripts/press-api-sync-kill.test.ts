import fs from "node:fs";
import { describe, expect, test } from "vitest";
import { fixture, synced, synced_two_way } from "./press-api-sync.test-fixtures.ts";

describe("sync after a kill", () => {
	test("a scheduled kill counts only when the child reached the step", async () => {
		const f = await synced();
		const stopped = await f.sync([], { SYNC_KILL_AT: "1" });
		expect(stopped.killed).toBe(true);
		expect(stopped.report).toBeNull();
		const finished = await f.sync([], { SYNC_KILL_AT: "1000000" });
		expect(finished.killed).toBe(false);
		expect(finished.code).toBe(0);
	});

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
	async function kill_at_each_step<Folder extends Awaited<ReturnType<typeof fixture>>>(
		steps: number,
		prepare: () => Promise<Folder>,
		check: (f: Folder) => Promise<unknown>,
		env: Record<string, string> = {},
	) {
		const wrong: unknown[] = [];
		const queue = Array.from({ length: steps }, (_, index) => index + 1);
		async function work() {
			for (let step = queue.shift(); step !== undefined; step = queue.shift()) {
				const f = await prepare();
				const { killed, code, signal, timedOut, report } = await f.sync([], { ...env, SYNC_KILL_AT: String(step) });
				const found = killed && !timedOut && !report ? await check(f) : { code, signal, timedOut, killed };
				if (found) wrong.push({ step, found });
			}
		}
		await Promise.all(Array.from({ length: 6 }, work));
		return wrong;
	}

	test("the clean-up of a locked synced folder goes on, and loses no edit", { timeout: 60_000 }, async () => {
		const later = { SYNC_LATER_MS: String(16 * 60_000) };
		async function prepare() {
			const f = await synced();
			f.write("d/a.md", "my edit");
			f.write("new.md", "my new file");
			f.remote.root.locked = true;
			await f.sync();
			return f;
		}
		const { steps } = await (await prepare()).sync([], later);
		expect(steps).toBeGreaterThan(10);
		const check = async (f: Awaited<ReturnType<typeof prepare>>) => {
			await f.sync([], later);
			const left = [...f.disk(), ...f.kept().sort()];
			return left.join() === "my edit,my new file" ? null : left;
		};
		expect(await kill_at_each_step(steps, prepare, check, later)).toEqual([]);
	});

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

	describe("while a new file takes the place of an old one", () => {
		async function prepare() {
			const f = await synced();
			f.change(f.a, { gone: true });
			const next = f.add(f.d, "a.md", "cloud-next");
			return { ...f, next };
		}
		type Replaced = Awaited<ReturnType<typeof prepare>>;
		function lose(f: Replaced, id: string) {
			const secret = f.add("root", "secret");
			f.change(secret, { locked: true });
			f.change(id, { gone: false, parentId: secret });
		}
		const with_a = (text: string | null) =>
			["c.md=cloud-c", "d/", text === null ? [] : "d/a.md=" + text, "d/b.md=cloud-b"].flat().join();

		// The last part has the texts that may be at the path after the next round, for each text that was there after the
		// kill.
		test.each<[string, (f: Replaced) => void, Record<string, (string | null)[]>]>([
			["nothing else changes", () => {}, { "cloud-a": ["cloud-next"], "cloud-next": ["cloud-next"] }],
			[
				"the user undoes it",
				(f) => {
					f.change(f.a, { gone: false });
					f.change(f.next, { gone: true });
				},
				{ "cloud-a": ["cloud-a"], "cloud-next": ["cloud-a"] },
			],
			[
				"the access to the old file is lost and the new one is not ready",
				(f) => {
					lose(f, f.a);
					f.change(f.next, { pending: true });
				},
				{ "cloud-a": [null], "cloud-next": [null, "cloud-next"] },
			],
			[
				"the access to the new file is lost and a third one is not ready",
				(f) => {
					lose(f, f.next);
					f.change(f.add(f.d, "a.md", "cloud-third"), { pending: true });
				},
				{ "cloud-a": ["cloud-a"], "cloud-next": [null] },
			],
		])(
			"the path always has a file, and the next round is right when %s",
			{ timeout: 60_000 },
			async (_, change, right) => {
				const { steps } = await (await prepare()).sync();
				expect(steps).toBeGreaterThan(5);
				const texts = new Set<string>();
				const wrong = await kill_at_each_step(steps, prepare, async (f) => {
					const between = f.disk().join();
					const text = Object.keys(right).find((each) => between === with_a(each));
					if (text === undefined) return { between };
					texts.add(text);
					change(f);
					await f.sync();
					const [disk, kept] = [f.disk().join(), f.kept()];
					return kept.length === 0 && right[text]!.some((each) => disk === with_a(each)) ? null : { text, disk, kept };
				});
				expect(wrong).toEqual([]);
				// The kills were before and after the swap.
				expect([...texts].sort()).toEqual(["cloud-a", "cloud-next"]);
			},
		);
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
			const { code, report } = await f.sync();
			const [disk, kept] = [f.disk(), f.kept()];
			// An edit that was on its way to its conflict copy is in `safety/` after a stop. The report must name it.
			const isInSafety = report.safety.some((file) => fs.readFileSync(file, "utf8") === "user-both");
			const [files, edits] = isInSafety
				? [expected.disk().filter((name) => name !== "both.conflict-pc.md=user-both"), ["user-both", "user-edited"]]
				: [expected.disk(), expected.kept()];
			const isSame = JSON.stringify([disk, kept.sort()]) === JSON.stringify([files, edits]);
			return code === 0 && isSame ? null : { code, disk, kept };
		});
		expect(wrong).toEqual([]);
	});

	test("a two-way round finishes the work, whatever step was the last one", { timeout: 240_000 }, async () => {
		async function prepare() {
			const f = await synced_two_way();
			f.add(f.add("root", "old"), "old.md", "cloud-old");
			const both = f.add("root", "both.md", "cloud-both");
			await f.sync();

			f.write("d/a.md", "user-a");
			fs.mkdirSync(f.file("new"));
			f.write("new/new.md", "user-new");
			f.write("new/photo.png", "user-photo");
			fs.renameSync(f.file("d/b.md"), f.file("new/moved.md"));
			fs.renameSync(f.file("d"), f.file("named"));
			fs.rmSync(f.file("c.md"));
			fs.rmSync(f.file("old"), { recursive: true });
			f.write("both.md", "user-both");
			f.change(both, { content: "cloud-both2" });
			return f;
		}
		const expected = await prepare();
		const { steps, report } = await expected.sync();
		expect(report.notes).toEqual([{ why: "folder-not-empty", path: "old" }]);
		expect(Object.keys(report.actions).sort()).toEqual([
			"fetch",
			"make-folder",
			"move",
			"save",
			"send-folder",
			"send-new",
			"set-aside",
			"settle",
			"trash",
			"write",
		]);
		expect(steps).toBeGreaterThan(50);
		const right = [
			"both.conflict-pc.md=user-both",
			"both.md=cloud-both2",
			"named/",
			"named/a.md=user-a",
			"new/",
			"new/moved.md=cloud-b",
			"new/new.md=user-new",
			"new/photo.png=user-photo",
			"old/",
			"old/old.md=cloud-old",
		];
		expect(expected.cloud()).toEqual(right);

		let undone = 0;
		const wrong = await kill_at_each_step(steps, prepare, async (f) => {
			const { code, report, stderr } = await f.sync();
			if (!report) return { code, stderr };
			const [cloud, disk, kept] = [f.cloud(), f.disk(), f.kept()];
			// An edit that was on its way to its conflict copy is in `safety/` after a stop. The report must name it.
			const isInSafety = report.safety.some((file) => fs.readFileSync(file, "utf8") === "user-both");
			const [files, edits] = isInSafety ? [right.slice(1), ["user-both"]] : [[...right], []];
			// Nobody knows if a delete ran when its answer is lost. When it did not, the files come back here.
			if (cloud.includes("c.md=cloud-c")) {
				undone++;
				files.push("c.md=cloud-c");
				files.sort();
			}
			const isSame = JSON.stringify([cloud, disk, kept]) === JSON.stringify([files, files, edits]);
			const keptFolder =
				code === 1 &&
				report.notes.length === 1 &&
				report.notes[0]?.why === "folder-not-empty" &&
				report.notes[0].path === "old";
			return (code === 0 || keptFolder) && isSame ? null : { code, notes: report.notes, cloud, disk, kept };
		});
		expect(wrong).toEqual([]);
		// Right before the call, and while it is on its way.
		expect(undone).toBeLessThanOrEqual(2);
	});

	test.each(["cloud-c", "typed by the user"])(
		"a file with the text %j that gets a new name is there one time",
		{ timeout: 60_000 },
		async (text) => {
			async function prepare() {
				const f = await synced();
				f.write("c.md", text);
				f.change(f.c, { name: "moved.md" });
				return f;
			}
			const { steps } = await (await prepare()).sync();
			expect(steps).toBeGreaterThan(5);
			const wrong = await kill_at_each_step(steps, prepare, async (f) => {
				const { code, report } = await f.sync();
				const [disk, kept] = [f.disk(), f.kept()];
				const saved = report.safety.map((file) => fs.readFileSync(file, "utf8"));
				// Only an edit can be in `safety/`, and then the file in the folder has the text of the cloud.
				const isInSafety = text !== "cloud-c" && saved.join() === text;
				const file = "moved.md=" + (isInSafety ? "cloud-c" : text);
				const right = [["d/", "d/a.md=cloud-a", "d/b.md=cloud-b", file], isInSafety ? [text] : []];
				return code === 0 && JSON.stringify([disk, kept]) === JSON.stringify(right)
					? null
					: { code, disk, kept, saved };
			});
			expect(wrong).toEqual([]);
		},
	);

	test.each([
		["gets a new name", "cloud-text", { name: "moved.md" }],
		["has an edit and gets a new name", "typed by the user", { name: "moved.md" }],
		["must leave", "cloud-text", { locked: true }],
	])("the next round goes on when the only file %s", { timeout: 60_000 }, async (_, text, facts) => {
		async function prepare() {
			const f = await fixture();
			const only = f.add("root", "only.md", "cloud-text");
			await f.sync();
			f.write("only.md", text);
			f.change(only, facts);
			return f;
		}
		const { steps } = await (await prepare()).sync();
		let emptyFolders = 0;
		const wrong = await kill_at_each_step(steps, prepare, async (f) => {
			// The folder of the user is empty now, because the only file is in `tmp/`.
			if (f.disk().length === 0 && f.kept().join() === text) emptyFolders++;
			const { code, report, signal, timedOut, stderr } = await f.sync();
			if (!report) return { code, signal, timedOut, stderr };
			if (code !== 0) return report;
			const [disk, kept] = [f.disk(), f.kept()];
			const saved = report.safety.map((file) => fs.readFileSync(file, "utf8"));
			// Only an edit can be in `safety/`, and then the file in the folder has the text of the cloud.
			const isInSafety = text !== "cloud-text" && saved.join() === text;
			const files = "locked" in facts ? [] : ["moved.md=" + (isInSafety ? "cloud-text" : text)];
			const right = [files, isInSafety ? [text] : []];
			return JSON.stringify([disk, kept]) === JSON.stringify(right) ? null : { disk, kept, saved };
		});
		expect(wrong).toEqual([]);
		expect(emptyFolders).toBeGreaterThan(0);
	});
});

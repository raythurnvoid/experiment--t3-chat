import fs from "node:fs";
import type { ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { ALL, fixture, json, synced, synced_two_way } from "./press-api-sync.test-fixtures.ts";

type TwoWay = Awaited<ReturnType<typeof synced_two_way>>;

/**
 * Change something right before the server runs the first call of this route. With `itemPath`: the first look at it.
 */
function right_before(f: TwoWay, route: string, change: () => void, itemPath?: string) {
	f.remote.api = (called, body) => {
		if (called !== route || (itemPath !== undefined && !body.paths?.includes(itemPath))) return false;
		f.remote.api = undefined;
		change();
		return false;
	};
}

describe("two-way sync", () => {
	test("a removal above a missing parent defers Trash", async () => {
		const f = await synced_two_way();
		const deep = f.add(f.d, "deep");
		const id = f.add(deep, "inside.md", "stay");
		expect((await f.sync()).code).toBe(0);
		fs.rmSync(f.file("d/deep"), { recursive: true });
		right_before(f, "files/stat", () => fs.unlinkSync(f.file("d/b.md")), "/notes/d/deep/inside.md");
		const first = await f.sync();
		expect(f.sends()).toEqual([]);
		expect(first.report.runError?.code).toBe("changed");
		fs.rmSync(f.target, { recursive: true });
		expect((await f.sync()).report.runError?.code).toBe("folder_lost");
		expect(f.find("/notes/d/deep/inside.md")).toBe(id);
		expect(f.find("/notes/d/b.md")).toBe(f.b);
	});

	test.each(["during a quiet wait", "after an interrupted replacement"])(
		"removing the selected file %s stops sync",
		async (when) => {
			const f = await fixture();
			f.remote.key.scopes.push("files:write");
			const id = f.add("root", "note.md", "one");
			const file = f.target + ".md";
			const sync = (args: string[] = [], env = {}) => f.sync(args, env, file, "/notes/note.md");
			expect((await sync(["--two-way"])).code).toBe(0);
			if (when === "during a quiet wait") {
				fs.writeFileSync(file, "in progress");
				const stopped = await sync([], { SYNC_REMOVE: file });
				expect(fs.existsSync(file)).toBe(false);
				expect(stopped.report.runError?.code, stopped.stderr).toBe("file_lost");
			} else {
				f.change(id, { content: "updated" });
				const stopped = await sync([], { SYNC_EXIT_AFTER_RENAME: file });
				expect(stopped.timedOut).toBe(false);
				expect(stopped.report).toBeNull();
				expect(fs.readFileSync(file, "utf8")).toBe("updated");
				fs.unlinkSync(file);
				const next = await sync();
				expect(next.report.runError?.code, next.stderr).toBe("file_lost");
			}
			expect(fs.existsSync(file)).toBe(false);
			fs.writeFileSync(file, "unrelated");
			f.calls.length = 0;
			expect((await sync()).report.runError?.code).toBe("file_lost");
			expect(f.calls).toEqual([]);
			expect(f.items.get(id)!.content).toBe(when === "during a quiet wait" ? "one" : "updated");
		},
	);

	test("a second removal inside a nested folder defers Trash", async () => {
		const f = await synced_two_way();
		fs.unlinkSync(f.file("d/a.md"));
		right_before(f, "files/stat", () => fs.unlinkSync(f.file("d/b.md")), "/notes/d/a.md");
		const first = await f.sync();
		expect(f.sends()).toEqual([]);
		expect(first.report.runError?.code).toBe("changed");
		fs.rmSync(f.target, { recursive: true });
		expect((await f.sync()).report.runError?.code).toBe("folder_lost");
		expect(f.cloud()).toEqual(ALL);
	});

	test("a job status retry counts toward the last check", async () => {
		const f = await synced_two_way();
		fs.unlinkSync(f.file("c.md"));
		let checks = 0;
		f.remote.api = (route, _body, response) => {
			if (route === "files/delete") json(response, { jobId: "job", isDone: false, refused: [] });
			else if (route !== "files/jobs/get") return false;
			else if (++checks === 1) json(response, { errorCode: "rate_limited", retryAfterMs: 60_000 }, 429);
			else json(response, { kind: "delete", status: "running", progress: { completed: 0, total: 1 }, refused: [] });
			return true;
		};
		const result = await f.sync();
		expect(checks).toBe(2);
		expect(result.report.message).toContain("Trash is still running");
	});

	test("an editor save during the selected file scan can finish", async () => {
		const f = await fixture();
		f.remote.key.scopes.push("files:write");
		const id = f.add("root", "note.md", "one");
		const file = f.target + ".md";
		const sync = (args: string[] = [], env = {}) => f.sync(args, env, file, "/notes/note.md");
		expect((await sync(["--two-way"])).code).toBe(0);
		const result = await sync([], { SYNC_EDITOR_SAVE: file });
		expect(result.code, result.stderr).toBe(0);
		expect(fs.readFileSync(file, "utf8")).toBe("saved in editor");
		expect((await sync()).code).toBe(0);
		expect(f.items.get(id)!.content).toBe("saved in editor");
		expect((await sync()).report.actions).toEqual({});
	});

	test("typing during a selected file download keeps the last edit in safety", async () => {
		const f = await fixture();
		const id = f.add("root", "note.md", "one");
		const file = f.target + ".md";
		const sync = (env = {}) => f.sync([], env, file, "/notes/note.md");
		expect((await sync()).code).toBe(0);
		f.change(id, { content: "updated" });
		const result = await sync({ SYNC_EDIT: file });
		expect(result.code, result.stderr).toBe(0);
		expect(f.kept(file)).toEqual(["typed just now"]);
		expect(fs.readFileSync(result.report.safety[0]!, "utf8")).toBe("typed just now");
		expect(fs.readFileSync(file, "utf8")).toBe("updated");
		expect((await sync()).report.actions).toEqual({});
	});

	test("a removal still in progress at the last stat defers Trash", async () => {
		const f = await synced_two_way();
		fs.unlinkSync(f.file("c.md"));
		right_before(f, "files/stat", () => fs.rmSync(f.file("d"), { recursive: true }), "/notes/c.md");
		const first = await f.sync();
		expect(f.sends()).toEqual([]);
		expect(first.report.runError?.code).toBe("changed");
		fs.rmdirSync(f.target);
		expect((await f.sync()).report.runError?.code).toBe("folder_lost");
		expect(fs.existsSync(f.target)).toBe(false);
		expect(f.cloud()).toEqual(ALL);
	});

	test("unavailable local storage does not end sync or send anything", async () => {
		const f = await synced_two_way();
		const faults = [{ on: ["lstatSync"], path: "/copy$", code: "EIO" }];
		const result = await f.sync([], { SYNC_FAULTS: JSON.stringify(faults) });
		expect(result.report.runError?.code).toBe("EIO");
		expect(f.sends()).toEqual([]);
		expect((await f.sync()).report.actions).toEqual({});
		expect(f.disk()).toEqual(ALL);
		expect(f.cloud()).toEqual(ALL);
	});

	test("starting a sync never writes to test permission", async () => {
		const f = await fixture();
		f.remote.key.scopes.push("files:write");
		f.add("root", "note.md", "one");
		expect((await f.sync(["--two-way"])).code).toBe(0);
		expect(f.calls.filter(({ route }) => /mkdir|write|move|delete/u.test(route))).toEqual([]);
		expect(f.disk()).toEqual(["note.md=one"]);
	});

	test("a selected file never writes in one-way mode or follows a replacement online", async () => {
		const f = await fixture();
		const id = f.add("root", "note.md", "one");
		const file = f.target + ".md";
		const sync = (args: string[] = []) => f.sync(args, {}, file, "/notes/note.md");
		fs.writeFileSync(file, "mine");
		expect((await sync()).report.runError?.code).toBe("not_empty");
		expect(fs.readFileSync(file, "utf8")).toBe("mine");
		fs.unlinkSync(file);
		expect((await sync()).code).toBe(0);
		fs.writeFileSync(file, "my edit");
		expect((await sync(["--two-way"])).report.runError?.code).toBe("one_way");
		expect((await sync()).code).toBe(0);
		expect(f.items.get(id)!.content).toBe("one");
		f.change(id, { name: "original.md" });
		const other = f.add("root", "note.md", "other");
		expect((await sync()).report.runError?.code).toBe("other_source");
		expect(fs.readFileSync(file, "utf8")).toBe("my edit");
		expect(f.items.get(other)!.content).toBe("other");
		expect(f.calls.filter(({ route }) => /mkdir|list|move|delete|write/u.test(route))).toEqual([]);
	});

	test("a file removed while checking a save stops before sending", async () => {
		const f = await fixture();
		f.remote.key.scopes.push("files:write");
		const id = f.add("root", "note.md", "one");
		const file = f.target + ".md";
		const sync = (args: string[] = []) => f.sync(args, {}, file, "/notes/note.md");
		expect((await sync(["--two-way"])).code).toBe(0);
		fs.writeFileSync(file, "new bytes");
		let stats = 0;
		f.remote.api = (route) => {
			if (route === "files/stat" && ++stats === 2) fs.unlinkSync(file);
			return false;
		};
		const result = await sync();
		expect(stats).toBe(2);
		expect(result.report.runError?.code).toBe("file_lost");
		expect((await sync()).report.runError?.code).toBe("file_lost");
		expect(fs.existsSync(file)).toBe(false);
		expect(f.items.get(id)!.content).toBe("one");
		expect(f.calls.filter(({ route }) => /write|delete/u.test(route))).toEqual([]);
	});

	test("a selected file follows saves, saves conflicts and stops when removed", async () => {
		const f = await fixture();
		f.remote.key.scopes.push("files:write");
		const id = f.add("root", "note.md", "first");
		const other = f.add("root", "other.md", "unrelated");
		const file = f.target + ".md";
		const sibling = f.target + "-other.md";
		fs.writeFileSync(sibling, "private");
		const sync = (args: string[] = [], env = {}) => f.sync(args, env, file, "/notes/note.md");
		const start = await sync(["--two-way"]);
		expect(start.code, start.stderr).toBe(0);
		expect(fs.readFileSync(file, "utf8")).toBe("first");
		fs.writeFileSync(f.target, "editor save");
		fs.renameSync(f.target, file);
		expect((await sync()).code).toBe(0);
		expect(f.items.get(id)!.content).toBe("editor save");
		f.change(id, { content: "cloud save" });
		expect((await sync()).code).toBe(0);
		expect(fs.readFileSync(file, "utf8")).toBe("cloud save");
		fs.writeFileSync(file, "local conflict");
		f.change(id, { content: "online conflict" });
		const conflict = await sync();
		expect(f.kept(file)).toEqual(["local conflict"]);
		expect(conflict.code, conflict.stderr).toBe(0);
		expect(fs.readFileSync(conflict.report.safety[0]!, "utf8")).toBe("local conflict");
		expect(fs.readFileSync(file, "utf8")).toBe("online conflict");
		expect((await sync()).report.actions).toEqual({});
		expect(f.calls.filter(({ route }) => /mkdir|list|move|delete|upload-stages/u.test(route))).toEqual([]);
		expect(f.gets.every((item) => item === id)).toBe(true);
		f.calls.length = 0;
		fs.unlinkSync(file);
		expect((await sync([], { T3_API_ORIGIN: "" })).report.runError?.code).toBe("file_lost");
		expect(fs.existsSync(file)).toBe(false);
		fs.writeFileSync(file, "another file");
		expect((await sync(["--yes"])).report.runError?.code).toBe("file_lost");
		expect(f.calls).toEqual([]);
		expect(fs.readFileSync(file, "utf8")).toBe("another file");
		expect(fs.readFileSync(sibling, "utf8")).toBe("private");
		expect(f.kept(file)).toEqual(["local conflict"]);
		expect(f.items.get(id)!.content).toBe("online conflict");
		expect(f.items.get(other)!.content).toBe("unrelated");
		expect(f.listed()).toHaveLength(2);
	});

	test("a late edit and a new file survive removal of their local folder", async () => {
		const f = await synced_two_way();
		fs.rmSync(f.file("d"), { recursive: true });
		right_before(
			f,
			"files/stat",
			() => {
				f.change(f.a, { content: "new online" });
				f.add(f.d, "new.md", "unseen");
			},
			"/notes/d/a.md",
		);
		const first = await f.sync();
		expect(first.report.status).toBe("partial");
		expect(f.find("/notes/d/a.md")).toBe(f.a);
		expect(f.calls.flatMap(({ body }) => body.targets?.map(({ nodeId }) => nodeId) ?? [])).toEqual([f.b]);
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/a.md=new online", "d/new.md=unseen"]);
		expect(f.cloud()).toEqual(f.disk());
		expect((await f.sync()).report.actions).toEqual({});
	});

	test("a file restored during a rate limit is not sent to Trash on retry", async () => {
		const f = await synced_two_way();
		fs.rmSync(f.file("c.md"));
		f.remote.api = (route, _body, response) => {
			if (route !== "files/delete") return false;
			f.remote.api = undefined;
			f.write("c.md", "restored during wait");
			json(response, { errorCode: "rate_limited", retryAfterMs: 1 }, 429);
			return true;
		};
		await f.sync();
		expect(f.sends().filter((route) => route === "files/delete")).toHaveLength(1);
		expect((await f.sync()).code).toBe(0);
		expect(f.find("/notes/c.md")).toBe(f.c);
		expect(f.items.get(f.c)!.content).toBe("restored during wait");
	});

	test.each(["list", "stat"])("replacing the selected folder during %s never sends Trash", async (step) => {
		const f = await synced_two_way();
		if (step === "stat") fs.rmSync(f.file("c.md"));
		const away = f.target + "-saved";
		right_before(
			f,
			"files/" + step,
			() => {
				fs.renameSync(f.target, away);
				fs.mkdirSync(f.target);
			},
			step === "stat" ? "/notes/c.md" : undefined,
		);
		const first = await f.sync();
		expect(f.sends()).toEqual([]);
		expect(first.report.runError?.code).toBe("folder_lost");
		expect(f.disk()).toEqual([]);
		fs.rmdirSync(f.target);
		fs.renameSync(away, f.target);
		f.calls.length = 0;
		expect((await f.sync(["--yes"])).report.runError?.code).toBe("folder_lost");
		expect(f.calls).toEqual([]);
		expect(f.cloud()).toEqual(ALL);
	});

	test("deleting the last child sends known files before their empty folders", async () => {
		const f = await synced_two_way();
		const deep = f.add(f.d, "deep");
		const last = f.add(deep, "last.md", "last");
		expect((await f.sync()).code).toBe(0);
		fs.rmSync(f.file("d"), { recursive: true });
		fs.rmSync(f.file("c.md"));
		const result = await f.sync();
		expect(f.cloud()).toEqual([]);
		expect(result.code, result.stderr).toBe(0);
		const targets = f.calls.flatMap(({ body }) => body.targets ?? []);
		expect(
			targets
				.slice(0, 4)
				.map((item) => item.nodeId)
				.sort(),
		).toEqual([f.a, f.b, f.c, last].sort());
		expect(targets.slice(0, 4).every((item) => item.expectedRevision)).toBe(true);
		expect(targets.slice(4)).toEqual([
			{ nodeId: deep, path: "/notes/d/deep", emptyOnly: true },
			{ nodeId: f.d, path: "/notes/d", emptyOnly: true },
		]);
		expect((await f.sync()).report.actions).toEqual({});
		expect(f.disk()).toEqual([]);
	});

	test.each(["missing", "changed", "old host"])(
		"a protected delete keeps its original condition (%s)",
		async (mode) => {
			const f = await synced_two_way();
			fs.rmSync(f.file("c.md"));
			const db = new DatabaseSync(f.target + ".bonobo-sync/state.sqlite");
			const row = db.prepare("SELECT row FROM base WHERE id = ?").get(f.c)!;
			const original = JSON.parse(String(row.row)) as { revision?: string };
			expect(original.revision).toBeTruthy();
			if (mode === "missing") {
				db.prepare("UPDATE base SET row = json_remove(row, '$.revision') WHERE id = ?").run(f.c);
			}
			db.close();
			f.remote.api = (route, body, response) => {
				if (mode === "changed" && route === "files/stat" && body.paths?.includes("/notes/c.md")) {
					const item = {
						nodeId: f.c,
						kind: "file",
						contentVersion: `${f.c}-v${f.items.get(f.c)!.version}`,
						revision: "changed",
					};
					json(response, { items: [{ status: "found", item }] });
					return true;
				}
				if (route !== "files/delete") return false;
				json(response, { errorCode: "invalid_input" }, 400);
				return true;
			};
			const result = await f.sync();
			expect(result.report.status).not.toBe("complete");
			const deletes = f.calls.filter(({ route }) => route === "files/delete");
			expect(deletes).toHaveLength(mode === "old host" ? 1 : 0);
			if (mode === "old host") {
				expect(deletes[0]!.body.unsharedOnly).toBe(true);
				expect(deletes[0]!.body.targets).toEqual([
					{ path: "/notes/c.md", nodeId: f.c, expectedRevision: original.revision },
				]);
			}
			expect(f.find("/notes/c.md")).toBe(f.c);
			expect(f.disk()).not.toContain("c.md=cloud-c");
		},
	);

	test("an earlier local save can still have the old download flag", async () => {
		const f = await synced_two_way();
		f.change(f.c, { content: "downloaded again" });
		await f.sync();
		f.write("c.md", "my saved edit");
		expect((await f.sync()).code).toBe(0);
		const db = new DatabaseSync(f.target + ".bonobo-sync/state.sqlite");
		db.prepare(
			"UPDATE base SET row = json_set(json_remove(row, '$.revision', '$.syncedPath'), '$.own', json('false')) WHERE id = ?",
		).run(f.c);
		db.close();
		f.remote.root.locked = true;
		await f.sync();
		await f.sync([], { SYNC_LATER_MS: String(16 * 60_000) });
		expect(f.disk()).toContain("c.md=my saved edit");
	});

	test.each(["before", "after"])("sync stops %s replacing a local original with the same bytes", async (when) => {
		const f = await synced_two_way();
		f.write("photo.png", "local original");
		expect((await f.sync()).code).toBe(0);
		const id = f.find("/notes/photo.png")!;
		f.change(id, { content: "other edit" });
		f.change(id, { content: "local original" });
		const stop = when === "before" ? "SYNC_EXIT_BEFORE_RENAME" : "SYNC_EXIT_AFTER_RENAME";
		const stopped = await f.sync([], { [stop]: f.file("photo.png") });
		expect(stopped.report, stopped.stderr).toBeNull();
		f.calls.length = 0;
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toContain("photo.png=local original");
		f.remote.root.locked = true;
		await f.sync();
		await f.sync([], { SYNC_LATER_MS: String(16 * 60_000) });
		expect(f.kept()).toEqual(when === "before" ? ["local original"] : []);
		expect(f.disk()).toEqual([]);
		expect(f.sends()).toEqual([]);
	});

	test.each(["rename", "download"])("access is lost after sync stops during a %s", async (mode) => {
		const f = await synced_two_way();
		f.write("photo.png", "local original");
		await f.sync();
		const id = f.find("/notes/photo.png")!;
		f.change(id, mode === "rename" ? { name: "next.png" } : { content: "new private bytes" });
		const stopped = await f.sync([], { SYNC_EXIT_AFTER_RENAME: f.file("photo.png") });
		expect(stopped.report, stopped.stderr).toBeNull();
		if (mode === "rename") expect(f.disk().some((name) => name.endsWith("local original"))).toBe(false);
		if (mode === "download") expect(f.disk()).toContain("photo.png=new private bytes");
		f.remote.root.locked = true;
		await f.sync();
		await f.sync([], { SYNC_LATER_MS: String(16 * 60_000) });
		if (mode === "rename") expect(f.kept()).toContain("local original");
		expect(f.kept()).not.toContain("new private bytes");
		expect(f.disk()).toEqual([]);
	});

	test.each(["locked", "edited", "missing parent"])("two renamed hard links (%s)", async (mode) => {
		const f = await synced_two_way();
		f.change(f.b, { content: "cloud-a" });
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toContain("d/b.md=cloud-a");
		fs.unlinkSync(f.file("d/b.md"));
		fs.linkSync(f.file("d/a.md"), f.file("d/b.md"));
		expect((await f.sync()).code).toBe(0);
		fs.renameSync(f.file("d/a.md"), f.file("one.md"));
		fs.renameSync(f.file("d/b.md"), f.file("two.md"));
		f.calls.length = 0;
		if (mode === "missing parent") {
			fs.rmdirSync(f.file("d"));
			expect((await f.sync()).report.status).toBe("partial");
			expect((await f.sync()).report.status).toBe("partial");
			expect(f.sends()).toEqual([]);
			fs.renameSync(f.file("one.md"), f.file("a.md"));
			expect((await f.sync()).code).toBe(0);
			expect(f.find("/notes/a.md")).toBe(f.a);
			expect(f.find("/notes/two.md")).toBe(f.b);
			expect(f.cloud()).toEqual(f.disk());
			return;
		}

		if (mode === "edited") f.write("one.md", "user-edit");
		const before = f.disk();
		f.remote.root.locked = true;
		expect((await f.sync()).report.message).toContain("Nothing was changed.");
		expect(f.disk()).toEqual(before);
		expect(f.kept()).toEqual([]);
		for (const minutes of [16, 17]) {
			await f.sync([], { SYNC_LATER_MS: String(minutes * 60_000) });
			expect(f.disk()).toEqual([]);
			expect(f.kept()).toEqual(mode === "edited" ? ["user-edit", "user-edit"] : []);
		}
		expect(f.sends()).toEqual([]);
	});

	test.each([
		["download first", false],
		["local first", false],
		["download first", true],
		["local first", true],
		["all downloaded", false],
		["extra links", false],
	] as const)(
		"access loss respects the origin of each renamed hard link (%s, old name reused %s)",
		async (mode, reused) => {
			const f = await fixture();
			f.remote.key.scopes.push("files:write");
			const all = mode === "all downloaded" || mode === "extra links";
			if (mode !== "local first") f.add("root", "a.md", "same");
			if (all) {
				f.add("root", "b.md", "same");
				f.add("root", "c.md", "same");
			}
			expect((await f.sync(["--two-way"])).code).toBe(0);
			if (!all) {
				f.write("b.md", "same");
				expect((await f.sync()).code).toBe(0);
				if (mode === "local first") {
					f.add("root", "a.md", "same");
					expect((await f.sync()).code).toBe(0);
				}
			}

			for (const name of all ? ["a.md", "c.md"] : ["a.md"]) {
				fs.unlinkSync(f.file(name));
				fs.linkSync(f.file("b.md"), f.file(name));
			}
			expect((await f.sync()).code).toBe(0);
			fs.renameSync(f.file("a.md"), f.file("one.md"));
			fs.renameSync(f.file("b.md"), f.file("two.md"));
			if (reused) f.write("b.md", "second text");
			if (all) fs.renameSync(f.file("c.md"), f.file("three.md"));
			if (mode === "extra links") {
				fs.linkSync(f.file("two.md"), f.file("four.md"));
				fs.linkSync(f.file("two.md"), f.file("five.md"));
			}
			f.remote.root.locked = true;
			expect((await f.sync()).report.message).toContain("Nothing was changed.");
			for (const minutes of [16, 17]) {
				await f.sync([], { SYNC_LATER_MS: String(minutes * 60_000) });
				expect(f.disk()).toEqual([]);
				expect(f.kept().sort()).toEqual(all ? [] : reused ? ["same", "second text"] : ["same"]);
			}
		},
	);

	test.each(["locked", "edited", "restored", "restored edit", "reused name"])(
		"a busy link to a download (%s)",
		async (mode) => {
			const f = await synced_two_way();
			const expected = f.cloud();
			fs.linkSync(f.file("c.md"), f.file("extra.md"));
			f.remote.root.locked = true;
			const warning = await f.sync([], { SYNC_LATER_MS: String(-16 * 60_000) });
			expect(warning.report.message).toContain("Nothing was changed.");
			await f.sync([], {
				SYNC_FAULTS: JSON.stringify([{ on: ["renameSync"], path: "/extra[.]md$", code: "EBUSY" }]),
			});
			expect(f.disk()).toEqual(["extra.md=cloud-c"]);
			expect(f.kept()).toEqual([]);
			if (mode === "reused name") {
				fs.unlinkSync(f.file("extra.md"));
				f.write("c.md", "written after refusal");
				expected.push("c.conflict-pc.md=written after refusal");
			} else if (mode === "edited" || mode === "restored edit") {
				f.write("extra.md", "written after refusal");
				expected.push("extra.md=written after refusal");
			}
			f.remote.root.locked = mode === "locked" || mode === "edited";
			for (const minutes of [1, 2]) {
				const { report } = await f.sync([], { SYNC_LATER_MS: String(minutes * 60_000) });
				if (f.remote.root.locked) {
					expect(f.disk()).toEqual([]);
					expect(f.kept()).toEqual(mode === "edited" ? ["written after refusal"] : []);
					expect(f.sends()).toEqual([]);
				} else {
					expect(report.status).toBe("complete");
					expect(f.find("/notes/c.md")).toBe(f.c);
					expect(f.items.get(f.c)?.content).toBe("cloud-c");
					expect(f.disk()).toEqual(expected.sort());
					expect(f.cloud()).toEqual(f.disk());
				}
				if (minutes === 2) expect(report.actions).toEqual({});
			}
		},
	);

	test.each(["old name", "missing folder", "busy read"])("a returned download stays a download (%s)", async (mode) => {
		const f = await synced_two_way();
		const before = f.cloud();
		const name = mode === "missing folder" ? "d/a.md" : "c.md";
		fs.linkSync(f.file(name), f.file("extra.md"));
		f.remote.root.locked = true;
		await f.sync([], { SYNC_LATER_MS: String(-16 * 60_000) });
		await f.sync([], {
			SYNC_FAULTS: JSON.stringify([{ on: ["renameSync"], path: "/extra[.]md$", code: "EBUSY" }]),
		});
		expect(f.disk()).toEqual([mode === "missing folder" ? "extra.md=cloud-a" : "extra.md=cloud-c"]);
		f.remote.root.locked = false;
		if (mode === "old name") fs.renameSync(f.file("extra.md"), f.file(name));
		if (mode === "busy read") {
			fs.utimesSync(f.file("extra.md"), 100, 100);
			const { report } = await f.sync([], {
				SYNC_FAULTS: JSON.stringify([{ on: ["promises.readFile"], path: "/extra[.]md$", code: "EACCES" }]),
			});
			expect(report.status).toBe("partial");
		}
		expect((await f.sync()).code).toBe(0);
		expect(f.cloud()).toEqual(before);
		expect(f.disk()).toEqual(before);
		expect(f.sends()).toEqual([]);
		expect((await f.sync()).report.actions).toEqual({});
		f.remote.root.locked = true;
		await f.sync();
		await f.sync([], { SYNC_LATER_MS: String(16 * 60_000) });
		expect(f.disk()).toEqual([]);
		expect(f.kept()).toEqual([]);
	});

	test.each(["read", "folder"])("another failure while a download returns (%s)", async (mode) => {
		const f = await synced_two_way();
		fs.linkSync(f.file("d/a.md"), f.file("extra.md"));
		f.remote.root.locked = true;
		await f.sync([], { SYNC_LATER_MS: String(-16 * 60_000) });
		await f.sync([], {
			SYNC_FAULTS: JSON.stringify([{ on: ["renameSync"], path: "/extra[.]md$", code: "EBUSY" }]),
		});
		expect(f.disk()).toEqual(["extra.md=cloud-a"]);
		f.remote.root.locked = false;
		if (mode === "read") {
			f.write("extra.md", "local edit");
			fs.renameSync(f.file("extra.md"), f.file("a.md"));
			fs.mkdirSync(f.file("more"));
			fs.linkSync(f.file("a.md"), f.file("more/z.md"));
			await f.sync([], {
				SYNC_FAULTS: JSON.stringify([{ on: ["promises.readFile"], path: "/more/z[.]md$", code: "EACCES" }]),
			});
		} else {
			await f.sync([], {
				SYNC_FAULTS: JSON.stringify([{ on: ["mkdirSync"], path: "/d$", code: "EBUSY" }]),
			});
			fs.mkdirSync(f.file("d"));
			fs.renameSync(f.file("extra.md"), f.file("d/a.md"));
			f.write("extra.md", "local edit");
		}
		const names = mode === "read" ? ["a.md", "more/z.md"] : ["extra.md"];
		expect((await f.sync()).code).toBe(0);
		const paths = f.listed();
		expect(f.items.get(f.a)?.content).toBe("cloud-a");
		expect(f.find("/notes/d/a.md")).toBe(f.a);
		const ids = names.map((name) => f.find("/notes/" + name));
		expect(new Set([f.a, ...ids]).size).toBe(1 + names.length);
		for (const name of names) expect(f.disk()).toContain(name + "=local edit");
		expect(f.cloud()).toEqual(f.disk());
		expect((await f.sync()).report.actions).toEqual({});
		expect(f.listed()).toEqual(paths);
		expect(f.cloud()).toEqual(f.disk());
	});

	test.each(["edited links", "active", "active edit"])("a removed download waits for links (%s)", async (mode) => {
		const f = await synced_two_way();
		const active = mode !== "edited links";
		if (active) {
			f.change(f.b, { content: "cloud-a" });
			expect((await f.sync()).code).toBe(0);
			fs.unlinkSync(f.file("d/b.md"));
			fs.linkSync(f.file("d/a.md"), f.file("d/b.md"));
			expect((await f.sync()).code).toBe(0);
		}
		fs.linkSync(f.file("d/a.md"), f.file("d/extra.md"));
		f.remote.root.locked = true;
		await f.sync([], { SYNC_LATER_MS: String(-16 * 60_000) });
		const path = active ? "/(b|extra)[.]md$" : "/extra[.]md$";
		await f.sync([], { SYNC_FAULTS: JSON.stringify([{ on: ["renameSync"], path, code: "EBUSY" }]) });
		expect(f.disk()).not.toContain("d/a.md=cloud-a");
		f.remote.root.locked = false;
		if (active) {
			fs.unlinkSync(f.file("d/extra.md"));
			fs.renameSync(f.file("d/b.md"), f.file("d/a.md"));
			if (mode === "active edit") f.write("d/a.md", "local edit");
		} else {
			f.write("d/extra.md", "local edit");
			fs.linkSync(f.file("d/extra.md"), f.file("d/z.md"));
		}
		const result = await f.sync();
		expect(f.sends()).not.toContain("files/delete");
		expect(result.report.status).toBe("complete");
		expect(f.find("/notes/d/a.md")).toBe(f.a);
		expect(f.find("/notes/d/b.md")).toBe(f.b);
		expect(f.disk()).toContain("d/a.md=cloud-a");
		if (active) expect(f.disk()).toContain(mode === "active" ? "d/b.md=cloud-a" : "d/b.md=local edit");
		else {
			expect(f.disk()).toContain("d/extra.md=local edit");
			expect(f.disk()).toContain("d/z.md=local edit");
			expect(f.find("/notes/d/extra.md")).not.toBe(f.find("/notes/d/z.md"));
		}
		expect(f.cloud()).toEqual(f.disk());
		expect((await f.sync()).report.actions).toEqual({});
	});

	test.each(["move", "read", "skip", "both", "update"])("a download returns on a free link (%s)", async (mode) => {
		const f = await fixture();
		f.remote.key.scopes.push("files:write");
		const a = f.add("root", "a.md", "original");
		const b = mode === "skip" ? null : f.add("root", "b.md", "original");
		expect((await f.sync(["--two-way"])).code).toBe(0);
		if (b) {
			fs.unlinkSync(f.file("b.md"));
			fs.linkSync(f.file("a.md"), f.file("b.md"));
			expect((await f.sync()).code).toBe(0);
		}
		fs.linkSync(f.file("a.md"), f.file("extra.md"));
		if (mode === "both") fs.linkSync(f.file("a.md"), f.file("extra2.md"));
		f.remote.root.locked = true;
		await f.sync([], { SYNC_LATER_MS: String(-16 * 60_000) });
		const path = mode === "both" ? "/extra2?[.]md$" : "/(b|extra)[.]md$";
		await f.sync([], { SYNC_FAULTS: JSON.stringify([{ on: ["renameSync"], path, code: "EBUSY" }]) });
		if (mode === "both") expect(f.disk()).toEqual(["extra.md=original", "extra2.md=original"]);
		else expect(f.disk()).toEqual(b ? ["b.md=original", "extra.md=original"] : ["extra.md=original"]);
		f.remote.root.locked = false;
		if (b) fs.renameSync(f.file("extra.md"), f.file("a.md"));
		if (mode === "both") fs.renameSync(f.file("extra2.md"), f.file("b.md"));
		if (mode === "move") {
			fs.mkdirSync(f.file("more"));
			fs.renameSync(f.file("b.md"), f.file("more/b.md"));
		}
		if (mode === "read" || mode === "update") {
			fs.utimesSync(f.file("a.md"), 100, 100);
			const { report } = await f.sync([], {
				SYNC_FAULTS: JSON.stringify([{ on: ["promises.readFile"], path: "/a[.]md$", code: "EACCES" }]),
			});
			expect(report.status).toBe("partial");
			if (mode === "update") f.change(a, { content: "cloud edit" });
		}
		if (mode === "skip") await f.sync(["--exclude", "extra.md"]);
		expect((await f.sync(mode === "skip" ? ["--exclude", ""] : [])).code).toBe(0);
		expect((await f.sync()).report.actions).toEqual({});
		expect(f.find("/notes/a.md")).toBe(a);
		expect(f.disk()).toContain(mode === "update" ? "a.md=cloud edit" : "a.md=original");
		if (b) {
			const name = mode === "move" ? "more/b.md" : "b.md";
			expect(f.find("/notes/" + name)).toBe(b);
			expect(f.disk()).toContain(name + "=original");
		}
		expect(f.find("/notes/extra.md")).toBeNull();
		expect(f.calls.map(({ route }) => route)).not.toContain("files/delete");
		f.remote.root.locked = true;
		await f.sync();
		await f.sync([], { SYNC_LATER_MS: String(16 * 60_000) });
		expect(f.disk()).toEqual([]);
		expect(f.kept()).toEqual([]);
	});

	test("a renamed local upload stays in safety when another file takes its place and the root locks", async () => {
		const f = await synced_two_way();
		f.write("photo.png", "original");
		expect((await f.sync()).code).toBe(0);
		fs.renameSync(f.file("photo.png"), f.file("old.png"));
		f.write("photo.png", "second");
		f.remote.root.locked = true;
		await f.sync();
		await f.sync([], { SYNC_LATER_MS: String(16 * 60_000) });
		expect(f.kept()).toContain("original");
	});

	test.each(["upload", "download"])("a legacy row without ownership stops after an old %s", async (source) => {
		const f = await synced_two_way();
		if (source === "upload") f.write("photo.png", "original");
		else f.add("root", "photo.png", "original");
		expect((await f.sync()).code).toBe(0);
		const db = new DatabaseSync(f.target + ".bonobo-sync/state.sqlite");
		db.prepare("UPDATE base SET row = json_remove(row, '$.own', '$.revision') WHERE id = ?").run(
			f.find("/notes/photo.png")!,
		);
		db.close();
		fs.renameSync(f.file("photo.png"), f.file("old.png"));
		f.write("photo.png", "second");
		f.calls.length = 0;
		f.remote.root.locked = true;
		await f.sync();
		const result = await f.sync([], { SYNC_LATER_MS: String(16 * 60_000) });
		expect(f.disk()).toContain("old.png=original");
		expect(result.report.message).toContain("older sync");
		f.remote.root.locked = false;
		f.change(f.find("/notes/photo.png")!, { content: "other" });
		expect((await f.sync()).code).not.toBe(0);
		expect(f.disk()).toEqual(expect.arrayContaining(["old.png=original", "photo.png=second"]));
		expect(f.cloud()).toContain("photo.png=other");
		expect(f.sends()).toEqual([]);
	});

	test("a later download over a local upload stays a download after a rename", async () => {
		const f = await synced_two_way();
		f.write("photo.png", "original");
		await f.sync();
		f.change(f.find("/notes/photo.png")!, { content: "downloaded" });
		await f.sync();
		expect(f.disk()).toContain("photo.png=downloaded");
		fs.renameSync(f.file("photo.png"), f.file("old.png"));
		f.write("photo.png", "second");
		f.remote.root.locked = true;
		await f.sync();
		await f.sync([], { SYNC_LATER_MS: String(16 * 60_000) });
		expect(f.kept()).toEqual(["second"]);
		expect(f.disk()).toEqual([]);
	});

	test("a server can change the case of README during a private upload", async () => {
		const f = await synced_two_way();
		f.write("readme.pdf", "instructions");
		f.write("next.pdf", "next");
		f.remote.api = (route, body) => {
			if (route === "files/upload-stages") {
				for (const item of body.files ?? []) if (item.path === "/notes/readme.pdf") item.path = "/notes/README.pdf";
			}
			return false;
		};
		expect((await f.sync()).code).toBe(0);
		expect(f.cloud()).toEqual(expect.arrayContaining(["README.pdf=instructions", "next.pdf=next"]));
	});

	test("a revoked key stops queued uploads and waits for active uploads", async () => {
		const f = await synced_two_way();
		for (let i = 0; i < 8; i++) f.write(i + ".png", "local");
		let puts = 0;
		let waiting = 0;
		f.remote.storage = (id, response) => {
			if (!id.startsWith("stage-") || ++puts === 1) return false;
			waiting++;
			setTimeout(() => {
				waiting--;
				response.statusCode = 403;
				response.end();
			}, 250);
			return true;
		};
		f.remote.api = (route, body, response) => {
			if (route !== "files/upload-stages" || !body.stageId) return false;
			json(response, { errorCode: "unauthenticated" }, 401);
			return true;
		};
		expect((await f.sync()).code).not.toBe(0);
		expect(waiting).toBe(0);
		expect(puts).toBeLessThanOrEqual(4);
	});
	test("a local upload stays in safety if access to the folder is lost", async () => {
		const f = await synced_two_way();
		f.write("photo.png", "local photo");
		expect((await f.sync()).code).toBe(0);
		f.remote.root.locked = true;
		await f.sync();
		await f.sync([], { SYNC_LATER_MS: String(16 * 60_000) });
		expect(f.kept()).toContain("local photo");
	});

	test.each([null, "old-id"])("a legacy upload record (%s) cannot trash a different pending file", async (id) => {
		const f = await synced_two_way();
		const other = f.add("root", "scan.pdf", "");
		f.change(other, { pending: true });
		f.write("scan.pdf", "unsent");
		const db = new DatabaseSync(f.target + ".bonobo-sync/state.sqlite");
		db.prepare("INSERT OR REPLACE INTO about (id, row) VALUES ('uploads', ?)").run(
			JSON.stringify([{ id, name: "scan.pdf", parentId: null, sentAt: null }]),
		);
		db.close();
		await f.sync();
		expect(f.sends()).not.toContain("files/delete");
		expect(f.find("/notes/scan.pdf")).toBe(other);
		expect(f.items.get(other)?.pending).toBe(true);
		expect([...f.disk(), ...f.kept()].some((value) => value.endsWith("unsent"))).toBe(true);
	});

	test.each(["unsupported", "refused", "lost"])("a private upload is %s without a direct fallback", async (issue) => {
		const f = await synced_two_way();
		f.write("photo.png", "local photo");
		let puts = 0;
		f.remote.storage = (id) => {
			if (id.startsWith("stage-")) puts++;
			return false;
		};
		f.remote.api = (route, body, response) => {
			if (route !== "files/upload-stages") return false;
			if (issue === "unsupported") {
				json(response, { errorCode: "not_found" }, 404);
				return true;
			}
			if (!body.stageId) return false;
			if (issue === "lost") {
				response.end = (() => response.destroy()) as never;
				return false;
			}
			json(response, { errorCode: "permission_denied" }, 403);
			return true;
		};
		const { code, report } = await f.sync();
		if (issue === "lost") {
			expect((await f.sync()).code).toBe(0);
			expect(f.cloud()).toEqual([...ALL, "photo.png=local photo"]);
		} else {
			expect(code).not.toBe(0);
			expect(report.status).not.toBe("complete");
			expect(f.cloud()).toEqual(ALL);
		}
		expect(f.calls.some(({ route }) => route === "files/upload-urls")).toBe(false);
		expect(puts).toBe(issue === "unsupported" ? 0 : 1);
		expect(f.disk()).toContain("photo.png=local photo");
	});

	test("each kind of change reaches the cloud and the other PC", async () => {
		const f = await synced_two_way();
		f.add(f.add("root", "old"), "o.md", "cloud-o");
		const swap = f.add("root", "swap");
		f.add(swap, "1.md", "cloud-1");
		f.add(swap, "2.md", "cloud-2");
		await f.sync();
		await f.sync2();

		f.write("d/a.md", "user-a\r\nmore");
		f.write("new.md", "user-new");
		fs.mkdirSync(f.file("sub/deep"), { recursive: true });
		f.write("sub/deep/in.md", "user-in");
		f.write("sub/photo.png", "user-photo");
		fs.renameSync(f.file("d/b.md"), f.file("sub/b2.md"));
		fs.rmSync(f.file("c.md"));
		fs.renameSync(f.file("d"), f.file("e"));
		fs.rmSync(f.file("old"), { recursive: true });
		fs.renameSync(f.file("swap/1.md"), f.file("swap/tmp"));
		fs.renameSync(f.file("swap/2.md"), f.file("swap/1.md"));
		fs.renameSync(f.file("swap/tmp"), f.file("swap/2.md"));
		const { code, report, stderr } = await f.sync();
		expect(report.notes).toEqual([]);
		expect(code, stderr).toBe(0);
		expect(report.actions.trash).toBe(3);

		const right = [
			"e/",
			"e/a.md=user-a\nmore",
			"new.md=user-new",
			"sub/",
			"sub/b2.md=cloud-b",
			"sub/deep/",
			"sub/deep/in.md=user-in",
			"sub/photo.png=user-photo",
			"swap/",
			"swap/1.md=cloud-2",
			"swap/2.md=cloud-1",
		];
		expect(f.cloud()).toEqual(right);
		expect(f.find("/notes/sub/b2.md"), "a rename keeps the item").toBe(f.b);
		await f.sync2();
		expect(f.disk2()).toEqual(right);

		f.calls.length = 0;
		expect([(await f.sync()).report.actions, (await f.sync2()).report.actions]).toEqual([{}, {}]);
		expect(f.sends()).toEqual([]);
	});

	test("an edit with the size and the time of the old file is sent", async () => {
		const f = await synced_two_way();
		// A whole second, because Node cannot give a file the exact time of another one.
		const time = new Date(2026, 0, 1);
		fs.utimesSync(f.file("c.md"), time, time);
		await f.sync();
		f.write("c.md", "user--c");
		fs.utimesSync(f.file("c.md"), time, time);
		await f.sync();
		expect(f.items.get(f.c)!.content).toBe("user--c");
	});

	test("an edit on both PCs keeps both texts", async () => {
		const f = await synced_two_way();
		f.write("d/a.md", "user-1");
		fs.writeFileSync(f.file2("d/a.md"), "user-2");
		await f.sync();
		await f.sync2();
		await f.sync();

		const right = ["c.md=cloud-c", "d/", "d/a.conflict-pc2.md=user-2", "d/a.md=user-1", "d/b.md=cloud-b"];
		expect(f.cloud()).toEqual(right);
		expect([f.disk(), f.disk2()]).toEqual([right, right]);
	});

	test("one-way sync sends nothing", async () => {
		const f = await synced();
		f.write("d/a.md", "user-a");
		f.write("new.md", "user-new");
		fs.rmSync(f.file("c.md"));
		await f.sync();

		expect(
			f.calls.map(({ route }) => route).filter((route) => !/^files\/(?:list|stat|download-urls)$/u.test(route)),
		).toEqual(["auth/verify"]);
	});

	describe("the start", () => {
		type Fake = Awaited<ReturnType<typeof fixture>>;
		test.each<[string, string, (f: Fake) => void]>([
			[
				"a folder with files",
				"not_empty",
				(f) => {
					fs.mkdirSync(f.target);
					f.write("mine.md", "user-mine");
				},
			],
			["the key of a service account", "wrong_key", (f) => (f.remote.key.serviceAccountId = "s1")],
			["a key that cannot write", "missing_scope", (f) => f.remote.key.scopes.pop()],
		])("%s stops it", async (_, code, change) => {
			const f = await fixture();
			f.remote.key.scopes.push("files:write");
			f.add("root", "c.md", "cloud-c");
			change(f);
			const { report } = await f.sync(["--two-way"]);
			expect(report).toMatchObject({ status: "stopped", runError: { code } });
			expect(fs.existsSync(f.target) ? f.disk() : []).toEqual(code === "not_empty" ? ["mine.md=user-mine"] : []);
		});

		test.each(["not_personal", "old server", "offline"])("a refused first save stays here (%s)", async (reason) => {
			const f = await fixture();
			f.remote.key.scopes.push("files:write");
			const id = f.add("root", "note.md", "one");
			f.remote.api = (route, body, response) => {
				if (route !== "files/write-many") return false;
				expect(body.unsharedOnly).toBe(true);
				if (reason === "offline") response.destroy();
				else if (reason === "old server") json(response, { errorCode: "invalid_input" }, 400);
				else json(response, { errorCode: "shared", reason }, 409);
				return true;
			};
			expect((await f.sync(["--two-way"])).code).toBe(0);
			f.write("note.md", "mine");
			const result = await f.sync();
			expect(result.report.notes.length + (result.report.waiting ?? 0)).toBeGreaterThan(0);
			// A lost answer allows one more guarded save after reading the cloud again.
			const saves = f.calls.filter(({ route }) => route === "files/write-many");
			expect(saves).toHaveLength(reason === "offline" ? 2 : 1);
			for (const { body } of saves) {
				expect(body.files).toEqual([{ path: "/notes/note.md", expectedRevision: id + "-r1", content: "mine" }]);
			}
			expect(f.items.get(id)!.content).toBe("one");
			expect(f.disk()).toEqual(["note.md=mine"]);
		});

		test("a one-way folder never becomes two-way", async () => {
			const f = await synced();
			f.remote.key.scopes.push("files:write");
			f.write("d/a.md", "user-a");
			expect((await f.sync(["--two-way"])).report).toMatchObject({ status: "stopped", runError: { code: "one_way" } });
			expect((await f.sync()).report.mode).toBe("one-way");
			expect(f.items.get(f.a)!.content).toBe("cloud-a");
		});
	});

	describe("with a private space in the synced folder", () => {
		async function with_space() {
			const f = await fixture();
			f.remote.key.scopes.push("files:write");
			f.add("root", "open.md", "cloud-open");
			const space = f.add("root", "My space");
			f.change(space, { restricted: true });
			f.add(space, "p.md", "cloud-private");
			return f;
		}

		test("a new sync reads and sends nothing until the space is left out", async () => {
			const f = await with_space();
			const first = await f.sync(["--two-way", "--exclude", "x.md"]);
			expect(first.code).toBe(1);
			expect(first.report).toMatchObject({ status: "stopped", runError: { code: "private_space" } });
			expect(first.report.message).toContain('--exclude "x.md" --exclude "My space"');
			expect([f.disk(), f.gets]).toEqual([[], []]);

			const next = await f.sync(["--exclude", "x.md", "--exclude", "My space"]);
			expect(next.code, next.stderr).toBe(0);
			f.write("open.md", "user-open");
			f.write("new.md", "user-new");
			expect((await f.sync()).code).toBe(0);
			expect(f.disk()).toEqual(["new.md=user-new", "open.md=user-open"]);
			expect(f.items.get(f.find("/notes/open.md")!)!.content).toBe("user-open");
			expect(f.find("/notes/new.md")).toBeDefined();
		});

		test("an open file that goes into the left out space leaves this PC, and sync goes on", async () => {
			const f = await with_space();
			expect((await f.sync(["--two-way", "--exclude", "My space"])).code).toBe(0);
			const id = f.find("/notes/open.md")!;
			f.change(id, { parentId: f.find("/notes/My space")!, content: "cloud-private-now" });
			f.write("new.md", "user-new");
			const { code, stderr } = await f.sync();
			expect(code, stderr).toBe(0);
			expect(f.disk()).toEqual(["new.md=user-new"]);
			expect(f.find("/notes/new.md")).toBeDefined();
		});

		test("copies from before the folder was private stop sync, and leaving the space out does not help", async () => {
			const f = await synced_two_way();
			f.change(f.d, { restricted: true });
			f.change(f.a, { content: "cloud-private" });
			// A copy of a private file has no link to the original.
			f.write("copy.md", "cloud-b");
			fs.renameSync(f.file("d/b.md"), f.file("moved.md"));
			const [cloud, disk] = [f.cloud(), f.disk()];
			for (const args of [[], ["--exclude", "d"], ["--exclude", "d"]]) {
				const { report } = await f.sync(args);
				expect(report).toMatchObject({ status: "stopped", runError: { code: "private_space" } });
				expect(report.message).toContain("new empty folder");
			}
			expect([f.cloud(), f.disk(), f.gets, f.sends()]).toEqual([cloud, disk, [], []]);
		});

		test.each(["the space is deleted", "only its files are deleted"])(
			"a copy that an older sync made stays here when %s",
			async (gone) => {
				const f = await synced_two_way();
				// An older sync read the space. It saved the space as such, and then removed the files that were deleted online.
				f.change(f.a, { gone: true });
				f.change(f.b, { gone: true });
				expect((await f.sync()).code).toBe(0);
				f.change(f.d, { restricted: true });
				const database = new DatabaseSync(f.target + ".bonobo-sync/state.sqlite");
				const { row } = database.prepare("SELECT row FROM cloud WHERE id = ?").get(f.d) as { row: string };
				const space = JSON.stringify({ ...(JSON.parse(row) as object), restricted: true });
				database.prepare("UPDATE cloud SET row = ? WHERE id = ?").run(space, f.d);
				database.close();
				f.write("copy.md", "a text from the space");
				if (gone === "the space is deleted") f.change(f.d, { gone: true });

				for (const args of [[], ["--exclude", "d"]]) {
					expect((await f.sync(args)).report.runError?.code).toBe("private_space");
				}
				expect(f.sends()).toEqual([]);
				expect(f.disk()).toContain("copy.md=a text from the space");
			},
		);

		test("a file that moves into a space after the list is not downloaded", async () => {
			const f = await with_space();
			expect((await f.sync(["--two-way", "--exclude", "My space"])).code).toBe(0);
			const folder = f.add("root", "g");
			const id = f.add(folder, "a.md", "cloud-a");
			f.gets.length = 0;
			right_before(f, "files/download-urls", () => {
				f.change(folder, { parentId: f.find("/notes/My space")! });
				f.change(id, { content: "cloud-private-now" });
			});
			const { code, stderr } = await f.sync();
			expect(code, stderr).toBe(0);
			expect(f.gets).toEqual([]);
			expect(f.disk().filter((name) => name.includes("="))).toEqual(["open.md=cloud-open"]);
		});

		test.each(["the synced folder", "one synced file"])("%s in a private space needs a one-way sync", async (what) => {
			const f = await fixture();
			f.remote.key.scopes.push("files:write");
			f.remote.root.restricted = true;
			f.add("root", "note.md", "cloud-private");
			const isFile = what === "one synced file";
			const to = isFile ? f.target + ".md" : f.target;
			const sync = (args: string[]) => f.sync(args, {}, to, isFile ? "/notes/note.md" : "/notes");
			const { report } = await sync(["--two-way"]);
			expect(report.runError?.code).toBe("private_space");
			expect(report.message).toContain('"/notes" is a private space');
			expect(f.gets).toEqual([]);
			expect((await sync([])).code).toBe(0);
			expect(fs.readFileSync(isFile ? to : f.file("note.md"), "utf8")).toBe("cloud-private");
		});

		test("a space that appears while sync sends stops the rest of the round", async () => {
			const f = await synced_two_way();
			f.write("c.md", "user-c");
			right_before(f, "files/write-many", () => {
				f.change(f.c, { content: "cloud-c2" });
				const space = f.add("root", "space");
				f.change(space, { restricted: true });
				f.add(space, "p.md", "cloud-private");
			});
			expect((await f.sync()).report.runError?.code).toBe("private_space");
			expect([f.gets, f.find("/notes/space/p.md") === undefined]).toEqual([[], false]);
			expect(f.disk()).toEqual(["c.md=user-c", "d/", "d/a.md=cloud-a", "d/b.md=cloud-b"]);
		});

		test("a one-way sync still downloads the space", async () => {
			const f = await with_space();
			expect((await f.sync()).code).toBe(0);
			expect(f.disk()).toEqual(["My space/", "My space/p.md=cloud-private", "open.md=cloud-open"]);
		});
	});

	describe("while another person can open the workspace", () => {
		test.each(["public_link", "restricted_folder", "not_personal", "a reason this copy does not know"])(
			"nothing is sent, and downloads go on (%s)",
			async (reason) => {
				const f = await synced_two_way();
				f.write("d/a.md", "user-a");
				f.write("new.md", "user-new");
				fs.rmSync(f.file("c.md"));
				f.change(f.b, { content: "cloud-b2" });
				const before = f.cloud();
				f.remote.shared = { status: 409, errorCode: "shared", reason };
				const { code, report } = await f.sync();

				expect(f.cloud()).toEqual(before);
				expect(f.sends(), "one question is enough").toHaveLength(1);
				expect(f.disk()).toEqual(["d/", "d/a.md=user-a", "d/b.md=cloud-b2", "new.md=user-new"]);
				expect([code, report.status, report.waiting]).toEqual([1, "partial", 3]);
				expect(report.message).toContain("no other person");
				expect(report.message).toContain("Nothing was sent.");

				f.remote.shared = null;
				expect((await f.sync()).code).toBe(0);
				expect(f.cloud()).toEqual(["d/", "d/a.md=user-a", "d/b.md=cloud-b2", "new.md=user-new"]);
			},
		);

		test.each(["neither", "source", "destination"])(
			"an editor save keeps the file ID while sharing blocks its new folder, renamed folder %s",
			async (renamed) => {
				const f = await synced_two_way();
				fs.mkdirSync(f.file("new"));
				const parentMoved = renamed === "source";
				const id = parentMoved ? f.b : f.c;
				fs.renameSync(f.file(parentMoved ? "d/b.md" : "c.md"), f.file("new/c.md"));
				if (parentMoved) fs.renameSync(f.file("d"), f.file("dd"));
				right_before(f, "files/mkdir", () => {
					f.remote.shared = { status: 409, errorCode: "shared", reason: "public_link" };
				});
				expect((await f.sync()).report.status).toBe("partial");
				expect(f.find(parentMoved ? "/notes/dd/b.md" : "/notes/c.md")).toBe(id);
				const folder = renamed === "destination" ? "renamed" : "new";
				if (renamed === "destination") fs.renameSync(f.file("new"), f.file(folder));
				f.write("temp", "edited");
				fs.renameSync(f.file("temp"), f.file(folder + "/c.md"));
				f.remote.shared = null;
				expect((await f.sync()).code).toBe(0);
				expect(f.sends()).not.toContain("files/delete");
				expect(f.find("/notes/" + folder + "/c.md")).toBe(id);
				expect(f.items.get(id)!.content).toBe("edited");
				expect((await f.sync()).report.actions).toEqual({});
			},
		);

		test.each(["removed parent", "refused name"])("an editor save keeps the file ID after a %s", async (change) => {
			const f = await synced_two_way();
			const outer = change === "removed parent" ? "outer/" : "";
			if (outer) {
				fs.mkdirSync(f.file("outer"));
				expect((await f.sync()).code).toBe(0);
			}
			fs.mkdirSync(f.file(outer + "new"));
			fs.renameSync(f.file("c.md"), f.file(outer + "new/c.md"));
			f.remote.shared = { status: 409, errorCode: "shared", reason: "public_link" };
			expect((await f.sync()).report.status).toBe("partial");
			if (outer) {
				fs.renameSync(f.file("outer/new"), f.file("done"));
				fs.rmdirSync(f.file("outer"));
			} else {
				fs.renameSync(f.file("new"), f.file("New folder"));
				const { report } = await f.sync();
				expect(report.status).toBe("complete");
				expect(report.notes.map((note) => note.why).sort()).toEqual(["bad-name", "only-here"]);
				expect(f.find("/notes/c.md")).toBe(f.c);
				fs.renameSync(f.file("New folder"), f.file("done"));
			}
			f.write("temp", "edited");
			fs.renameSync(f.file("temp"), f.file("done/c.md"));
			f.remote.shared = null;
			expect((await f.sync()).code).toBe(0);
			expect(f.find("/notes/done/c.md")).toBe(f.c);
			expect(f.items.get(f.c)!.content).toBe("edited");
			expect((await f.sync()).report.actions).toEqual({});
		});

		test("an editor save that waits keeps its file ID through a later rename", async () => {
			const f = await synced_two_way();
			fs.mkdirSync(f.file("new"));
			fs.renameSync(f.file("c.md"), f.file("new/c.md"));
			f.remote.shared = { status: 409, errorCode: "shared", reason: "public_link" };
			expect((await f.sync()).report.status).toBe("partial");
			fs.renameSync(f.file("new"), f.file("New folder"));
			f.write("temp", "edited");
			fs.renameSync(f.file("temp"), f.file("New folder/c.md"));
			expect((await f.sync()).report.status).toBe("partial");
			fs.renameSync(f.file("New folder/c.md"), f.file("New folder/edited.md"));
			fs.renameSync(f.file("New folder"), f.file("done"));
			f.remote.shared = null;
			expect((await f.sync()).code).toBe(0);
			expect(f.find("/notes/done/edited.md")).toBe(f.c);
			expect(f.items.get(f.c)!.content).toBe("edited");
			expect(f.sends()).not.toContain("files/delete");
			expect((await f.sync()).report.actions).toEqual({});
		});

		test("an editor save keeps the ID while a renamed folder waits for its inner folder", async () => {
			const f = await synced_two_way();
			fs.mkdirSync(f.file("outer/inner"), { recursive: true });
			fs.renameSync(f.file("c.md"), f.file("outer/inner/c.md"));
			right_before(f, "files/mkdir", () => {
				right_before(f, "files/mkdir", () => {
					f.remote.shared = { status: 409, errorCode: "shared", reason: "public_link" };
				});
			});
			expect((await f.sync()).report.status).toBe("partial");
			expect(f.cloud()).toEqual([...ALL, "outer/"]);
			fs.renameSync(f.file("outer"), f.file("renamed"));
			f.write("temp", "edited");
			fs.renameSync(f.file("temp"), f.file("renamed/inner/c.md"));
			f.remote.shared = null;
			expect((await f.sync()).code).toBe(0);
			expect(f.sends()).not.toContain("files/delete");
			expect(f.find("/notes/renamed/inner/c.md")).toBe(f.c);
			expect(f.items.get(f.c)!.content).toBe("edited");
			expect((await f.sync()).report.actions).toEqual({});
		});

		test("a link that comes between two calls stops the rest", async () => {
			const f = await synced_two_way();
			f.write("d/a.md", "user-a");
			fs.rmSync(f.file("c.md"));
			f.remote.api = (route) => {
				if (route === "files/jobs/get" || route === "files/stat") return false;
				if (f.sends().length === 2) f.remote.shared = { status: 409, errorCode: "shared", reason: "public_link" };
				return false;
			};
			const { report } = await f.sync();
			expect(f.sends()).toHaveLength(2);
			expect(report.waiting).toBe(1);
			expect(report.message).toContain("Changes sent before that: 1.");
		});

		test.each(["not_ready", "move_busy"])("%s only means later", async (errorCode) => {
			const f = await synced_two_way();
			f.write("d/a.md", "user-a");
			f.remote.shared = { status: 409, errorCode };
			f.remote.api = () => {
				if (f.sends().length === 3) f.remote.shared = null;
				return false;
			};
			expect((await f.sync()).code).toBe(0);
			expect(f.items.get(f.a)!.content).toBe("user-a");
		});
	});

	describe("the cloud changes right before a call", () => {
		test("one missing target holds the whole Trash request until the next sync", async () => {
			const f = await synced_two_way();
			fs.unlinkSync(f.file("c.md"));
			fs.unlinkSync(f.file("d/a.md"));
			right_before(f, "files/delete", () => f.change(f.c, { gone: true }));
			const { report } = await f.sync();
			expect(f.sends()).toEqual(["files/delete"]);
			expect(report.status).toBe("partial");
			expect(report.notes).toContainEqual({ why: "not-sent", path: "c.md", code: "not_found" });
			expect(report.notes).toContainEqual({ why: "not-sent", path: "d/a.md", code: "batch_refused" });
			expect(f.items.get(f.a)!.gone).toBe(false);
			expect((await f.sync()).code).toBe(0);
			expect(f.items.get(f.a)!.gone).toBe(true);
		});

		test.each(["files/stat", "files/write-many"])("an edit of another person is not lost (%s)", async (route) => {
			const f = await synced_two_way();
			f.write("d/a.md", "user-a");
			const itemPath = route === "files/stat" ? "/notes/d/a.md" : undefined;
			right_before(f, route, () => f.change(f.a, { content: "cloud-a2" }), itemPath);
			await f.sync();
			expect(f.cloud()).toEqual([
				"c.md=cloud-c",
				"d/",
				"d/a.conflict-pc.md=user-a",
				"d/a.md=cloud-a2",
				"d/b.md=cloud-b",
			]);
		});

		test("a new file with the same name does not go over the other one", async () => {
			const f = await synced_two_way();
			f.write("new.md", "user-new");
			right_before(f, "files/write-many", () => f.add("root", "new.md", "cloud-new"));
			await f.sync();
			expect(f.cloud()).toEqual([...ALL, "new.conflict-pc.md=user-new", "new.md=cloud-new"]);
		});

		test("an edit right after ours comes to this PC", async () => {
			const f = await synced_two_way();
			f.write("d/a.md", "user-a");
			let isSaved = false;
			f.remote.api = (route, body) => {
				if (isSaved && route === "files/stat" && body.paths?.includes("/notes/d/a.md")) {
					f.remote.api = undefined;
					f.change(f.a, { content: "cloud-a2" });
				}
				isSaved ||= route === "files/write-many";
				return false;
			};
			await f.sync();
			expect(f.disk()).toContain("d/a.md=cloud-a2");
			expect(f.texts()).toContain("user-a");
		});

		test("a folder with a new name does not go into another folder that has this name now", async () => {
			const f = await synced_two_way();
			fs.renameSync(f.file("d"), f.file("e"));
			right_before(f, "files/stat", () => f.add("root", "e"), "/notes/e");
			await f.sync();
			expect(f.items.get(f.d)!.parentId).toBe("root");
			expect(f.disk()).toEqual(f.cloud());
		});

		test("a move does not go into another folder that has the path now", async () => {
			const f = await synced_two_way();
			fs.renameSync(f.file("c.md"), f.file("d/c.md"));
			const change = () => {
				f.change(f.d, { name: "moved" });
				f.add("root", "d");
			};
			right_before(f, "files/stat", change, "/notes/d");
			await f.sync();
			expect(f.find("/notes/moved/c.md")).toBe(f.c);
			expect(f.disk()).toEqual(f.cloud());
		});

		test("a new file does not go into another folder that has the path now", async () => {
			const f = await synced_two_way();
			f.write("d/new.md", "user-new");
			right_before(f, "files/write-many", () => {
				f.change(f.d, { name: "moved" });
				f.add("root", "d");
			});
			await f.sync();
			expect(f.items.get(f.find("/notes/moved/new.md")!)!.content).toBe("user-new");
			expect(f.disk()).toContain("moved/new.md=user-new");
		});

		test("an excluded folder moved out of a missing parent keeps its edited child", async () => {
			const f = await synced_two_way();
			const parent = f.add("root", "p");
			f.change(f.d, { parentId: parent });
			expect((await f.sync()).code).toBe(0);
			await f.sync(["--exclude", "d"]);
			fs.renameSync(f.file("p/d"), f.file("d"));
			fs.rmdirSync(f.file("p"));
			const replacement = f.add("root", "d");
			await f.sync();
			f.write("d/a.md", "edit in d");
			await f.sync(["--exclude", ""]);
			expect(f.find("/notes/d")).toBe(replacement);
			expect(f.find("/notes/d/a.md")).toBeNull();
			expect(f.find("/notes/p/d/a.md")).toBe(f.a);
			expect(f.items.get(f.a)!.content).toBe("edit in d");
			expect((await f.sync()).code).toBe(0);
			expect(f.disk()).toEqual(f.cloud());
		});

		test("restart after saving only the missing parent keeps a skipped child online", async () => {
			const f = await synced_two_way();
			fs.rmSync(f.file("d"), { recursive: true });
			f.change(f.d, { name: "moved" });
			// A stop after saving the folder's absence left both child rows marked present.
			const db = new DatabaseSync(f.target + ".bonobo-sync/state.sqlite");
			db.prepare("UPDATE base SET row = json_set(row, '$.here', json('false')) WHERE id = ?").run(f.d);
			db.close();
			await f.sync(["--exclude", "b.md"]);
			expect(f.disk()).toContain("moved/a.md=cloud-a");
			expect(f.disk()).not.toContain("moved/b.md=cloud-b");
			expect((await f.sync(["--exclude", ""])).code).toBe(0);
			expect(f.find("/notes/moved/b.md")).toBe(f.b);
			expect((await f.sync()).code).toBe(0);
			expect(f.disk()).toEqual(f.cloud());
			expect(f.sends()).toEqual([]);
		});

		test.each([false, true])(
			"an excluded folder follows its own move after an edit, replacement %s",
			async (replace) => {
				const f = await synced_two_way();
				f.change(f.d, { name: "moved" });
				await f.sync(["--exclude", "d"]);
				f.write("d/b.md", "edited while excluded");
				const replacement = replace ? f.add("root", "d") : null;
				await f.sync();
				expect(f.disk()).toContain("d/b.md=edited while excluded");
				expect(f.sends()).toEqual([]);
				expect((await f.sync(["--exclude", ""])).code).toBe(0);
				expect(f.find("/notes/d")).toBe(replacement);
				expect(f.find("/notes/moved/b.md")).toBe(f.b);
				expect(f.items.get(f.b)!.content).toBe("edited while excluded");
				expect((await f.sync()).code).toBe(0);
				expect(f.disk()).toEqual(f.cloud());
				expect(f.sends()).toEqual(["files/write-many"]);
			},
		);

		test.each(["d", "moved"])(
			"clearing an exclusion after %s comes back keeps the missing child online",
			async (name) => {
				const f = await synced_two_way();
				fs.rmSync(f.file("d"), { recursive: true });
				if (name === "moved") f.change(f.d, { name });
				const before = f.cloud();
				const first = await f.sync(["--exclude", "b.md"]);
				if (name === "d") expect(first.report.status).toBe("partial");
				expect(f.disk()).toContain(`${name}/a.md=cloud-a`);
				expect(f.disk()).not.toContain(`${name}/b.md=cloud-b`);
				expect((await f.sync(["--exclude", ""])).code).toBe(0);
				expect(f.find(`/notes/${name}/b.md`)).toBe(f.b);
				expect(f.cloud()).toEqual(before);
				expect(f.disk()).toEqual(before);
				expect((await f.sync()).code).toBe(0);
				expect(f.sends()).toEqual([]);
			},
		);

		test.each(["late child", "old host"])("an empty folder delete keeps its condition (%s)", async (mode) => {
			const f = await synced_two_way();
			const folder = f.add("root", "empty");
			expect((await f.sync()).code).toBe(0);
			fs.rmdirSync(f.file("empty"));
			f.remote.api = (route, _body, response) => {
				if (route !== "files/delete") return false;
				if (mode === "old host") {
					json(response, { errorCode: "invalid_input" }, 400);
					return true;
				}
				f.remote.api = undefined;
				f.add(folder, "late.md", "other edit");
				return false;
			};
			const first = await f.sync();
			expect(first.report.status).not.toBe("complete");
			const deletes = f.calls.filter(({ route }) => route === "files/delete");
			expect(deletes).toHaveLength(1);
			expect(deletes[0]!.body.unsharedOnly).toBe(true);
			expect(deletes[0]!.body.targets).toEqual([{ path: "/notes/empty", nodeId: folder, emptyOnly: true }]);
			expect(f.find("/notes/empty")).toBe(folder);
			if (mode === "old host") return;
			expect(first.report.message).toContain("still online");
			expect(f.cloud()).toContain("empty/late.md=other edit");
			await f.sync();
			expect((await f.sync()).code).toBe(0);
			expect(f.disk()).toEqual(f.cloud());
			expect(f.sends()).toEqual(["files/delete"]);
		});

		test("a new file of another person in a folder that was deleted here stays", async () => {
			const f = await synced_two_way();
			fs.rmSync(f.file("d"), { recursive: true });
			const theirs = f.add(f.d, "theirs.md", "cloud-theirs");
			const first = await f.sync();
			expect(first.report.status).toBe("complete");
			expect(f.find("/notes/d/theirs.md")).toBe(theirs);
			expect(f.cloud()).toEqual(["c.md=cloud-c", "d/", "d/theirs.md=cloud-theirs"]);
			expect(f.disk()).toEqual(f.cloud());
			expect((await f.sync()).report.actions).toEqual({});
			const ids = f.calls.flatMap(({ body }) => body.targets?.map(({ nodeId }) => nodeId) ?? []);
			expect(ids.sort()).toEqual([f.a, f.b].sort());
		});
	});

	describe("the disk changes while sync is sending", () => {
		test("a file that is typed just now waits until it is quiet", async () => {
			const f = await synced_two_way();
			fs.rmSync(f.file("c.md"));
			f.write("d/a.md", "user-a");
			right_before(f, "files/delete", () => f.write("d/a.md", "typed just now"));
			const { stderr } = await f.sync();
			expect(stderr).toContain("Waiting ");
			expect(f.cloud()).toContain("d/a.md=typed just now");
		});

		test("a picture that is saved again right before its upload goes out as it is now", async () => {
			const f = await synced_two_way();
			fs.renameSync(f.file("c.md"), f.file("moved.md"));
			f.write("photo.png", "user-photo");
			right_before(f, "files/move", () => f.write("photo.png", "user-photo-2"));
			await f.sync();
			expect(f.cloud()).toContain("photo.png=user-photo-2");
			// With a wrong hash in the state, sync would say that it cannot send the change of a picture.
			expect((await f.sync()).report.notes).toEqual([]);
		});

		test("a picture that is saved again during its upload goes out as it is now", async () => {
			const f = await synced_two_way();
			f.write("photo.png", "user-photo");
			right_before(f, "files/upload-stages", () => f.write("photo.png", "user-photo-2"));
			const { report } = await f.sync();
			expect(f.cloud()).toContain("photo.png=user-photo-2");
			expect(report.notes).toEqual([]);
		});

		test("a delete that the user takes back does not run", async () => {
			const f = await synced_two_way();
			fs.renameSync(f.file("d/b.md"), f.file("b.md"));
			fs.rmSync(f.file("c.md"));
			right_before(f, "files/move", () => f.write("c.md", "cloud-c"));
			await f.sync();
			expect(f.find("/notes/c.md")).toBe(f.c);
		});
	});

	describe("the server does not do it now", () => {
		test("a delete goes to the Trash when nothing is shared any more", async () => {
			const f = await synced_two_way();
			fs.rmSync(f.file("c.md"));
			f.remote.shared = { status: 409, errorCode: "shared", reason: "public_link" };
			await f.sync();
			expect(f.cloud()).toEqual(ALL);
			f.remote.shared = null;
			await f.sync();
			expect(f.cloud()).toEqual(ALL.slice(1));
			expect(f.disk()).toEqual(ALL.slice(1));
		});

		test.each(["canceled", "running"])("a file replaced after a %s Move keeps its ID", async (status) => {
			const f = await synced_two_way();
			fs.renameSync(f.file("c.md"), f.file("d/c.md"));
			f.remote.api = (route, _body, response) => {
				if (route === "files/move") json(response, { jobId: "job", isDone: false, refused: [] });
				else if (route === "files/jobs/get") json(response, { status, progress: { completed: 0, total: 1 } });
				else return false;
				return true;
			};
			expect((await f.sync()).report.status).toBe("partial");
			f.remote.api = undefined;
			f.write("new.md", "edited after exit");
			fs.renameSync(f.file("new.md"), f.file("d/c.md"));
			if (status === "running") {
				f.change(f.c, { parentId: f.d });
				f.write("c.md", "new at old path");
			}
			expect((await f.sync()).code).toBe(0);
			expect(f.sends()).not.toContain("files/delete");
			expect(f.find("/notes/d/c.md")).toBe(f.c);
			expect(f.items.get(f.c)!.content).toBe("edited after exit");
			if (status === "running") expect(f.cloud()).toContain("c.md=new at old path");
			expect((await f.sync()).report.actions).toEqual({});
			expect(f.disk()).toEqual(f.cloud());
			expect(f.kept()).toEqual([]);
		});

		test("a Move that refuses every item reports the job result", async () => {
			const f = await synced_two_way();
			fs.renameSync(f.file("c.md"), f.file("local.md"));
			f.remote.api = (route, _body, response) => {
				if (route === "files/move") json(response, { jobId: "job", isDone: false, refused: [] });
				else if (route === "files/jobs/get") {
					const message = "The source folder is shared.";
					json(response, {
						status: "failed",
						progress: { completed: 0, total: 1 },
						errorMessage: message,
						refused: [{ path: "/notes/c.md", errorCode: "shared", message }],
					});
				} else return false;
				return true;
			};
			const { report } = await f.sync();
			expect(report.status).toBe("partial");
			expect(report.message).toContain("Move failed.");
			expect(report.message).toContain("0 of 1");
			expect(report.message).toContain("The source folder is shared.");
			expect(f.sends()).toEqual(["files/move"]);
		});

		test.each([false, true])("a failed Trash job waits for another sync, isDone %s", async (isDone) => {
			const f = await synced_two_way();
			fs.unlinkSync(f.file("c.md"));
			f.remote.api = (route, _body, response) => {
				if (route === "files/delete") json(response, { jobId: "job", isDone, refused: [] });
				else if (route === "files/jobs/get") {
					f.remote.api = undefined;
					json(response, { kind: "delete", status: "failed", errorMessage: "The workspace is shared.", refused: [] });
				} else return false;
				return true;
			};
			const { report } = await f.sync();
			expect(f.sends()).toEqual(["files/delete"]);
			expect(report.status).toBe("partial");
			expect(report.message).toContain("Trash failed.");
			expect(report.message).toContain("The workspace is shared.");
			expect(f.find("/notes/c.md")).toBe(f.c);
		});

		test.each(["failed", "canceled", "timed_out"])("a %s Move stays unsent until another sync", async (status) => {
			const f = await synced_two_way();
			fs.renameSync(f.file("c.md"), f.file("local.md"));
			f.remote.api = (route, _body, response) => {
				if (route === "files/move") {
					if (status !== "canceled") f.change(f.c, { name: "local.md" });
					json(response, { jobId: "pending", isDone: status === "failed", refused: [] });
				} else if (route === "files/jobs/get") {
					f.remote.api = undefined;
					json(response, { status, refused: [] });
				} else return false;
				return true;
			};
			const { report } = await f.sync();
			expect(report.status).toBe("partial");
			expect(report.actions.move).toBeUndefined();
			expect(report.notes).toMatchObject([{ why: "not-sent", path: "local.md" }]);
			expect(f.sends()).toEqual(["files/move"]);
			expect(f.disk()).toContain("local.md=cloud-c");
			expect((await f.sync()).code).toBe(0);
			expect(f.find("/notes/local.md")).toBe(f.c);
			expect(f.disk()).toEqual(f.cloud());
		});

		test("a partial Move reports the completed count without guessing which item moved", async () => {
			const f = await synced_two_way();
			for (const name of ["a.md", "b.md"]) fs.renameSync(f.file("d/" + name), f.file(name));
			f.remote.api = (route, _body, response) => {
				if (route === "files/move") {
					f.change(f.a, { parentId: "root" });
					json(response, { jobId: "partial", isDone: false, refused: [] });
				} else if (route === "files/jobs/get") {
					f.remote.api = undefined;
					json(response, { status: "partial", progress: { completed: 1, total: 2 }, refused: [] });
				} else return false;
				return true;
			};
			const { report } = await f.sync();
			expect(report.status).toBe("partial");
			expect(report.actions.move).toBe(1);
			expect(report.message).toContain("1 of 2");
			expect(report.notes).toEqual([]);
			expect(f.sends()).toEqual(["files/move"]);
			expect((await f.sync()).code).toBe(0);
			expect(f.calls.filter(({ route }) => route === "files/move").map(({ body }) => body.from)).toEqual([
				["/notes/d/a.md", "/notes/d/b.md"],
				["/notes/d/b.md"],
			]);
			expect(f.disk()).toEqual(f.cloud());
			expect(f.find("/notes/a.md")).toBe(f.a);
			expect(f.find("/notes/b.md")).toBe(f.b);
		});

		test("a Move can finish after the client leaves without repeating it or losing a local edit", async () => {
			const f = await synced_two_way();
			const ids = Array.from({ length: 99 }, (_, i) => f.add("root", "folder" + i));
			expect((await f.sync()).code).toBe(0);
			ids.push(f.c);
			for (const id of ids) {
				const name = f.items.get(id)!.name;
				fs.renameSync(f.file(name), f.file("d/" + name));
			}
			let submitted = false;
			f.remote.api = (route, body, response) => {
				if (route === "files/move") {
					expect(submitted).toBe(false);
					expect(body.from).toHaveLength(ids.length);
					submitted = true;
					json(response, { jobId: "large", isDone: false, refused: [] });
				} else if (route === "files/jobs/get") {
					json(response, { status: "running", progress: { completed: 0, total: ids.length }, refused: [] });
				} else return false;
				return true;
			};
			const { report } = await f.sync();
			expect(submitted).toBe(true);
			expect(f.calls.filter(({ route }) => route === "files/jobs/get")).toHaveLength(10);
			expect(report.status).toBe("partial");
			expect(report.message).toContain("still running");
			expect(report.actions.move).toBeUndefined();
			expect(report.notes).toEqual([]);
			f.write("d/c.md", "edit after exit");
			for (const id of ids) f.change(id, { parentId: f.d });
			f.remote.api = undefined;
			expect((await f.sync()).code).toBe(0);
			expect((await f.sync()).code).toBe(0);
			expect(f.sends()).toEqual(["files/move", "files/write-many"]);
			expect(f.items.get(f.c)!.content).toBe("edit after exit");
			expect(f.disk()).toEqual(f.cloud());
		});

		test("a move that its job refuses goes out again", async () => {
			const f = await synced_two_way();
			fs.renameSync(f.file("c.md"), f.file("moved.md"));
			let count = 0;
			f.remote.api = (route, body, response) => {
				if (route !== "files/move" || count++ > 0) return false;
				const refused = [{ path: body.from![0], message: "Busy.", errorCode: "path_busy" }];
				json(response, { jobId: null, isDone: true, refused });
				return true;
			};
			await f.sync();
			expect(count).toBe(2);
			expect(f.find("/notes/moved.md")).toBe(f.c);
		});
	});

	describe("lost answers and changes during Trash", () => {
		const do_and_drop = (f: TwoWay, wanted: string) => {
			let count = 0;
			f.remote.api = (route, _body, response: ServerResponse) => {
				if (route !== wanted || count++ > 0) return false;
				// The server does the work, and its answer never comes.
				response.end = (() => response.destroy()) as never;
				return false;
			};
			return () => count;
		};
		test.each<[string, (f: TwoWay) => void, string[]]>([
			["files/write-many", (f) => f.write("new.md", "user-new"), [...ALL, "new.md=user-new"]],
			["files/write-many", (f) => f.write("c.md", "user-c"), ["c.md=user-c", ...ALL.slice(1)]],
			["files/upload-stages", (f) => f.write("new.png", "user-new"), [...ALL, "new.png=user-new"]],
			["files/mkdir", (f) => fs.mkdirSync(f.file("new")), [...ALL, "new/"]],
			["files/move", (f) => fs.renameSync(f.file("c.md"), f.file("moved.md")), [...ALL.slice(1), "moved.md=cloud-c"]],
			["files/delete", (f) => fs.rmSync(f.file("c.md")), ALL.slice(1)],
		])("%s runs one time, case %#", async (route, change, right) => {
			const f = await synced_two_way();
			change(f);
			const count = do_and_drop(f, route);
			await f.sync();
			await f.sync();
			expect(count()).toBeGreaterThan(0);
			expect([f.cloud(), f.disk()]).toEqual([right, right]);
			expect(f.kept()).toEqual([]);
		});

		test.each(["failed", "succeeded"])(
			"a %s Trash job keeps restored folders and counts only completed items",
			async (status) => {
				const f = await synced_two_way();
				const ids = Array.from({ length: 11 }, (_, i) => f.add("root", "empty" + i));
				expect((await f.sync()).code).toBe(0);
				for (const id of ids) fs.rmdirSync(f.file(f.items.get(id)!.name));
				const failed = status === "failed";
				f.remote.api = (route, body, response) => {
					if (route === "files/delete") {
						expect(body.targets).toHaveLength(11);
						for (const id of ids.slice(0, 10)) {
							if (failed) f.add(id, "late.md", "stay");
							else f.change(id, { gone: true });
						}
						f.change(ids[10]!, { gone: true });
						json(response, { jobId: "job", isDone: false, refused: [] });
					} else if (route === "files/jobs/get") {
						const refused = failed
							? ids.slice(0, 10).map((id) => ({
									path: "/notes/" + f.items.get(id)!.name,
									errorCode: "not_empty",
									message: "Folder is not empty.",
								}))
							: [];
						const progress = { completed: failed ? 0 : 10, total: 11, skipped: 1, blocked: refused.length };
						json(response, { kind: "delete", status, progress, refused });
						f.remote.api = undefined;
					} else return false;
					return true;
				};
				const { report } = await f.sync();
				expect(report.actions.trash ?? 0).toBe(failed ? 0 : 10);
				expect(report.status).toBe("partial");
				if (!failed) expect(report.message).toContain("finished with 1 skipped");
				f.change(ids[10]!, { gone: false });
				await f.sync();
				expect(f.sends()).toEqual(["files/delete"]);
				expect(f.disk()).toContain("empty10/");
			},
		);

		test("Trash keeps a file restored before the successful job reply", async () => {
			const f = await synced_two_way();
			fs.unlinkSync(f.file("c.md"));
			right_before(f, "files/jobs/get", () => {
				expect(f.items.get(f.c)!.gone).toBe(true);
				f.change(f.c, { gone: false });
			});
			expect((await f.sync()).code).toBe(0);
			expect((await f.sync()).code).toBe(0);
			expect(f.sends()).toEqual(["files/delete"]);
			expect([f.cloud(), f.disk()]).toEqual([ALL, ALL]);
		});

		test.each(["running", "renamed", "unreadable"])(
			"Trash keeps the job result after exit or a change (%s)",
			async (mode) => {
				const f = await synced_two_way();
				for (let i = 0; i < 21; i++) f.add("root", i + ".md", "text");
				expect((await f.sync()).code).toBe(0);
				for (let i = 0; i < 11; i++) fs.unlinkSync(f.file(i + ".md"));
				const running = mode === "running";
				let last = "";
				f.remote.api = (route, body, response) => {
					if (route === "files/delete") {
						const targets = body.targets!;
						expect(targets).toHaveLength(11);
						for (const { nodeId } of targets.slice(0, 10)) f.change(nodeId, { gone: true });
						last = targets[10]!.nodeId;
						if (!running) f.change(last, { name: "kept.md", locked: mode === "unreadable" });
						json(response, { jobId: "job", isDone: false, refused: [] });
					} else if (route === "files/jobs/get") {
						const path = mode === "unreadable" ? null : "/notes/kept.md";
						json(response, {
							kind: "delete",
							status: running ? "running" : "partial",
							progress: { completed: 10, total: 11 },
							refused: running ? [] : [{ path, errorCode: "permission_denied", message: "Permission denied." }],
						});
					} else return false;
					return true;
				};
				const { report, code } = await f.sync();
				expect(last).toBeTruthy();
				expect(code).toBe(1);
				expect(report.status).toBe("partial");
				expect(report.message).toContain(running ? "Trash is still running" : "Trash finished in part");
				expect(report.message).toContain("10 of 11");
				expect(f.calls.filter(({ route }) => route === "files/jobs/get")).toHaveLength(running ? 10 : 1);
				if (!running) expect(report.message).toContain("Permission denied.");
				f.remote.api = undefined;
				if (running) f.change(last, { gone: true });
				else expect(f.items.get(last)!.gone).toBe(false);
				for (let i = 11; i < 14; i++) fs.unlinkSync(f.file(i + ".md"));
				const next = await f.sync();
				expect(f.sends()).toEqual(["files/delete"]);
				expect(next.report.message).toContain(running ? "You deleted 14 files" : "You deleted 13 files");
				expect(report.actions.trash).toBe(10);
			},
		);

		test("Trash keeps a folder restored after the client exits", async () => {
			const f = await synced_two_way();
			const ids = Array.from({ length: 11 }, (_, i) => f.add("root", "empty" + i));
			expect((await f.sync()).code).toBe(0);
			for (const id of ids) fs.rmdirSync(f.file(f.items.get(id)!.name));
			f.remote.api = (route, body, response) => {
				if (route === "files/delete") {
					expect(body.targets).toHaveLength(11);
					for (const id of ids.slice(0, 10)) f.change(id, { gone: true });
					json(response, { jobId: "job", isDone: false, refused: [] });
				} else if (route === "files/jobs/get") {
					json(response, { kind: "delete", status: "running", progress: { completed: 10, total: 11 }, refused: [] });
				} else return false;
				return true;
			};
			expect((await f.sync()).report.status).toBe("partial");
			f.remote.api = undefined;
			f.change(ids[10]!, { gone: true });
			f.change(ids[0]!, { gone: false });
			expect((await f.sync()).code).toBe(0);
			expect(f.sends()).toEqual(["files/delete"]);
			expect(f.disk()).toContain("empty0/");
		});

		test("a file that somebody restores right after its delete does not go to the Trash again", async () => {
			const f = await synced_two_way();
			fs.rmSync(f.file("c.md"));
			do_and_drop(f, "files/delete");
			const { api } = f.remote;
			f.remote.api = (route, body, response) => {
				if (f.items.get(f.c)!.gone) f.change(f.c, { gone: false });
				return api!(route, body, response);
			};
			await f.sync();
			expect(f.sends()).toEqual(["files/delete"]);
			expect([f.cloud(), f.disk()]).toEqual([ALL, ALL]);
		});
	});

	describe("many changes", () => {
		test("removing all included children leaves skipped files alone", async () => {
			const f = await synced_two_way();
			fs.mkdirSync(f.file("private"));
			f.write("private/p.md", "user-p");
			f.write("desktop.ini", "user-ini");
			await f.sync(["--exclude", "private"]);
			fs.rmSync(f.file("d"), { recursive: true });
			fs.rmSync(f.file("c.md"));
			expect((await f.sync()).code).toBe(0);
			expect(f.cloud()).toEqual([]);
			expect(f.disk()).toEqual(["desktop.ini=user-ini", "private/", "private/p.md=user-p"]);
			expect((await f.sync()).report.actions).toEqual({});
		});

		async function twelve() {
			const f = await synced_two_way();
			const many = f.add("root", "many");
			for (let index = 10; index < 22; index++) f.add(many, `${index}.md`, `cloud-${index}`);
			await f.sync();
			return f;
		}
		test("one approval cannot cover extra deletes during a rescan", async () => {
			const f = await synced_two_way();
			for (let i = 0; i < 27; i++) f.add("root", i + ".md", "old");
			expect((await f.sync()).code).toBe(0);
			for (let i = 0; i < 16; i++) fs.unlinkSync(f.file(i + ".md"));
			expect((await f.sync()).report.message).toContain("You deleted 16 files");
			f.write("16.md", "edit");
			right_before(f, "files/delete", () => {
				for (let i = 16; i < 24; i++) fs.unlinkSync(f.file(i + ".md"));
			});
			const next = await f.sync(["--yes"]);
			expect(f.sends().filter((route) => route === "files/delete")).toHaveLength(1);
			expect(next.report.waiting).toBe(8);
			expect(f.find("/notes/16.md")).toBeTruthy();
			expect((await f.sync(["--yes"])).code).toBe(0);
			expect(f.cloud()).toHaveLength(7);
			expect((await f.sync()).report.actions).toEqual({});
		});

		test("accepting uploads does not approve more deletes", async () => {
			const f = await twelve();
			for (let i = 10; i < 17; i++) fs.unlinkSync(f.file(`many/${i}.md`));
			for (let i = 0; i < 101; i++) f.write("new-" + i + ".md", "new");
			const first = await f.sync();
			expect(first.report.actions.trash).toBe(7);
			expect(first.report.message).toContain("101 files");
			fs.unlinkSync(f.file("many/17.md"));
			const next = await f.sync(["--yes"]);
			expect(f.sends().filter((route) => route === "files/delete")).toHaveLength(1);
			expect(next.report.message).toContain("You deleted 8 files");
		});

		test("many deletes wait for a yes, and more of them ask again", async () => {
			const f = await twelve();
			for (let index = 10; index < 18; index++) fs.rmSync(f.file(`many/${index}.md`));
			f.write("c.md", "user-c");
			const asked = await f.sync();
			expect(asked.report).toMatchObject({ status: "partial", waiting: 8 });
			expect(asked.report.message).toContain("You deleted 8 files");
			expect(f.items.get(f.c)!.content, "other changes go on").toBe("user-c");
			expect(f.listed()).toHaveLength(17);

			fs.rmSync(f.file("many/18.md"));
			expect((await f.sync(["--yes"])).report.waiting, "nobody was asked about the last one").toBe(9);
			expect(f.listed()).toHaveLength(17);
			expect((await f.sync(["--yes"])).code).toBe(0);
			expect(f.listed()).toHaveLength(8);
		});

		test.each([false, true])("the daily warning counts a pending file once, extra sync %s", async (extra) => {
			const f = await synced_two_way();
			for (let i = 0; i < 20; i++) f.add("root", i + ".md", "text");
			expect((await f.sync()).code).toBe(0);
			for (let i = 0; i < 11; i++) fs.unlinkSync(f.file(i + ".md"));
			f.remote.api = (route, body, response) => {
				if (route === "files/delete") {
					expect(body.targets).toHaveLength(11);
					for (const { nodeId } of body.targets!.slice(0, 10)) f.change(nodeId, { gone: true });
					json(response, { jobId: "job", isDone: false, refused: [] });
				} else if (route === "files/jobs/get") {
					json(response, { kind: "delete", status: "running", progress: { completed: 10, total: 11 }, refused: [] });
				} else return false;
				return true;
			};
			expect((await f.sync()).report.actions.trash).toBe(10);
			f.remote.api = undefined;
			if (extra) await f.sync();
			fs.unlinkSync(f.file("11.md"));
			const next = await f.sync();
			expect(f.sends()).toEqual(["files/delete"]);
			expect(next.report.message).toContain("You deleted 12 files");
		});

		test("the daily warning includes earlier counts saved without file IDs", async () => {
			const f = await synced_two_way();
			for (let i = 0; i < 4; i++) f.add("root", i + ".md", "text");
			expect((await f.sync()).code).toBe(0);
			const db = new DatabaseSync(f.target + ".bonobo-sync/state.sqlite");
			const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
			db.prepare("INSERT OR REPLACE INTO about (id, row) VALUES ('sent', ?)").run(
				JSON.stringify([{ hour, deletes: 3, sends: 0 }]),
			);
			db.close();
			fs.unlinkSync(f.file("0.md"));
			fs.unlinkSync(f.file("1.md"));
			expect((await f.sync()).report.actions.trash).toBe(2);
			fs.unlinkSync(f.file("2.md"));
			const next = await f.sync();
			expect(f.sends()).toEqual(["files/delete"]);
			expect(next.report.message).toContain("You deleted 6 files");
		});

		test("a refusal keeps the daily warning at ten files", async () => {
			const f = await synced_two_way();
			for (let i = 0; i < 7; i++) f.add("root", i + ".md", "text");
			expect((await f.sync()).code).toBe(0);
			for (let i = 0; i < 5; i++) fs.unlinkSync(f.file(i + ".md"));
			f.remote.api = (route, body, response) => {
				if (route === "files/delete") {
					expect(body.targets).toHaveLength(5);
					for (const { nodeId, path } of body.targets!) {
						if (path !== "/notes/4.md") f.change(nodeId, { gone: true });
					}
					json(response, { jobId: "job", isDone: true, refused: [] });
				} else if (route === "files/jobs/get") {
					f.remote.api = undefined;
					json(response, {
						kind: "delete",
						status: "partial",
						progress: { completed: 4, total: 5, blocked: 1 },
						refused: [{ path: "/notes/4.md", errorCode: "read_only", message: "Read only." }],
					});
				} else return false;
				return true;
			};
			expect((await f.sync()).report.actions.trash).toBe(4);
			for (let i = 5; i < 7; i++) fs.unlinkSync(f.file(i + ".md"));
			const next = await f.sync();
			expect(f.sends()).toEqual(["files/delete"]);
			expect(next.report.message).toContain("You deleted 6 files");
			expect(f.disk()).toContain("4.md=text");
		});

		test("a few deletes in each round count together", async () => {
			const f = await twelve();
			for (let index = 10; index < 14; index++) fs.rmSync(f.file(`many/${index}.md`));
			expect((await f.sync()).report.waiting).toBe(0);
			for (let index = 14; index < 18; index++) fs.rmSync(f.file(`many/${index}.md`));
			const { report } = await f.sync();
			expect(report.waiting).toBe(4);
			expect(report.message).toContain("You deleted 8 files");
		});

		test("many new files wait for a yes", async () => {
			const f = await synced_two_way();
			for (let index = 0; index < 101; index++) f.write(`${index}.md`, `user-${index}`);
			expect((await f.sync()).report).toMatchObject({ status: "partial", waiting: 101 });
			expect(f.sends()).toEqual([]);
			const { code, stderr } = await f.sync(["--yes"]);
			expect(code, stderr).toBe(0);
			expect(f.cloud()).toEqual(f.disk());
		});
	});

	describe("a change that the server does not take", () => {
		test("a full storage stops uploads, and text goes on", async () => {
			const f = await synced_two_way();
			f.write("new.png", "user-photo");
			f.write("new.md", "user-new");
			f.remote.api = (route, _, response) => {
				if (route !== "files/upload-stages") return false;
				json(response, { message: "Full.", errorCode: "storage_full", path: "/notes/new.png" }, 403);
				return true;
			};
			const { report } = await f.sync();
			expect(f.cloud()).toEqual([...ALL, "new.md=user-new"]);
			expect(report.notes).toEqual([{ why: "not-sent", path: "new.png" }]);
		});

		test("a changed image and a read-only file stay here with a note, and the rest goes", async () => {
			const f = await synced_two_way();
			f.add("root", "photo.png", "cloud-photo");
			f.add("root", "text.abc", "cloud-text");
			await f.sync();
			f.write("photo.png", "user-photo");
			fs.writeFileSync(f.file("text.abc"), Buffer.from([255, 254]));
			f.change(f.b, { readOnly: true });
			f.write("d/b.md", "user-b");
			f.write("c.md", "user-c");
			const { report } = await f.sync();
			expect(f.cloud()).toEqual([
				"c.md=user-c",
				"d/",
				"d/a.md=cloud-a",
				"d/b.md=cloud-b",
				"photo.png=cloud-photo",
				"text.abc=cloud-text",
			]);
			expect(report.notes).toEqual([
				{ why: "read-only", path: "d/b.md" },
				{ why: "refused", path: "photo.png", code: "stored_file" },
				{ why: "refused", path: "text.abc", code: "not_text" },
			]);
			expect(f.disk()).toContain("photo.png=user-photo");
			expect(report.waiting, "nothing here can go out later").toBe(0);
		});

		test("a cloud that changes again and again does not hold sync for ever", async () => {
			const f = await synced_two_way();
			f.write("d/a.md", "user-a");
			let count = 0;
			f.remote.api = (route) => {
				if (route === "files/write-many") f.change(f.a, { content: `cloud-${++count}` });
				return false;
			};
			await f.sync();
			expect(count).toBe(2);
			expect(f.cloud()).toContain("d/a.conflict-pc.md=user-a");
		});

		test("one round reads the cloud at most four times", async () => {
			const f = await synced_two_way();
			// After each look one more folder is in the cloud, and one more text goes out for the first time.
			fs.mkdirSync(f.file("x/x/x/x"), { recursive: true });
			for (const name of ["x/1", "x/x/2", "x/x/x/3", "x/x/x/x/4"]) f.write(name + ".md", "user-new");
			f.remote.refuse = () => "stale_write";
			const { report } = await f.sync();
			expect(f.calls.filter(({ route, body }) => route === "files/list" && !body.cursor)).toHaveLength(4);
			expect(report).toMatchObject({ status: "partial", waiting: 4 });
			expect(report.message).toContain("The cloud changed again and again");
		});

		test.each([
			["storage_failure", 1],
			["conflict", 3],
		])("texts that the server never saves do not hold the others (%s)", async (code, looks) => {
			const f = await synced_two_way();
			// One of them is in each call.
			const names = Array.from({ length: 89 }, (_, index) => `n-${index + 10}${index % 20 === 0 ? "-bad" : ""}.md`);
			for (const name of names) f.write(name, "user-new");
			f.remote.refuse = (itemPath) => (itemPath.includes("bad") ? code : undefined);
			const { report } = await f.sync();
			const bad = names.filter((name) => name.includes("bad"));
			expect(f.cloud()).toHaveLength(ALL.length + names.length - bad.length);
			expect(report.notes).toEqual(bad.map((name) => ({ why: "not-sent", path: name, code })));
			expect(f.calls.filter(({ route, body }) => route === "files/list" && !body.cursor)).toHaveLength(looks);
		});

		test("a Move without a reply waits for a new sync before another attempt", async () => {
			const f = await synced_two_way();
			fs.renameSync(f.file("c.md"), f.file("mine.md"));
			f.remote.api = (route, _body, response) => route === "files/move" && Boolean(response.destroy());
			expect((await f.sync()).report.status).toBe("partial");
			expect(f.sends()).toEqual(["files/move"]);
			f.remote.api = undefined;
			expect((await f.sync()).code).toBe(0);
			expect(f.find("/notes/mine.md")).toBe(f.c);
			expect((await f.sync()).report.actions).toEqual({});
		});

		test("when no answer comes, sync looks at the cloud before it sends the next change", async () => {
			const f = await synced_two_way();
			fs.renameSync(f.file("d/a.md"), f.file("moved.md"));
			f.write("c.md", "user-c");
			fs.rmSync(f.file("d/b.md"));
			f.remote.api = (route, _, response) => {
				if (!/write-many|move|delete/u.test(route)) return false;
				response.destroy();
				return true;
			};
			const { report } = await f.sync();
			const routes = f.calls.map(({ route }) => route).filter((route) => !/stat|verify/u.test(route));
			expect(routes.join(" ")).not.toMatch(/(?:write-many|move|delete) files\/(?:write-many|move|delete)/u);
			expect(report).toMatchObject({ status: "partial", waiting: 2 });
			// The file is still in the cloud, so it comes back here.
			expect(f.disk()).toEqual(["c.md=user-c", "d/", "d/b.md=cloud-b", "moved.md=cloud-a"]);
		});

		test("a change that the server never takes does not hold the others", async () => {
			const f = await synced_two_way();
			f.write("d/a.md", "user-a");
			f.write("c.md", "user-c");
			fs.rmSync(f.file("d/b.md"));
			f.remote.api = (route, body, response) => {
				if (route !== "files/write-many") return false;
				const errors = body.files.map(({ path }: { path: string }) => ({
					path,
					message: "Old.",
					errorCode: "stale_write",
				}));
				json(response, { written: [], errors });
				return true;
			};
			const { report } = await f.sync();
			expect(f.sends().length).toBeLessThan(5);
			expect(report).toMatchObject({ status: "partial", waiting: 2 });
			expect(f.disk()).toEqual(["c.md=user-c", "d/", "d/a.md=user-a"]);
			expect(f.cloud()).toEqual(["c.md=cloud-c", "d/", "d/a.md=cloud-a"]);
		});
	});
});

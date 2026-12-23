import { describe, expect, test } from "vitest";
import { ALL, json, synced } from "./press-api-sync.test-fixtures.ts";

const WITHOUT_A = ["c.md=cloud-c", "d/", "d/b.md=cloud-b"];
const WITH_NEXT = ["c.md=cloud-c", "d/", "d/a.md=cloud-next", "d/b.md=cloud-b"];

/**
 * "Replace" in the app: `d/a.md` goes to the Trash, and a new file with another id gets its path.
 */
async function replaced(isPending: boolean) {
	const f = await synced();
	f.change(f.a, { gone: true });
	const next = f.add(f.d, "a.md", "cloud-next");
	f.change(next, { pending: isPending });
	const asked = () =>
		f.calls.filter(({ route }) => route === "files/download-urls").map(({ body }) => body.fileNodeIds);
	return { ...f, next, asked };
}
type Replaced = Awaited<ReturnType<typeof replaced>>;

describe("sync after Replace in the app", () => {
	test("the old file stays until the new one is loaded, also for many rounds", async () => {
		const f = await replaced(true);
		for (let round = 0; round < 3; round++) {
			f.calls.length = 0;
			const { code, report } = await f.sync();
			expect(code).toBe(1);
			expect(report).toMatchObject({ status: "partial", notes: [{ why: "pending", path: "d/a.md" }] });
			expect(report.notes).toHaveLength(1);
			expect(f.disk()).toEqual(ALL);
			// Ask in each round: the caller can lose the access later.
			expect(f.asked()).toEqual([[f.a]]);
		}

		f.change(f.next, { pending: false });
		const seen: string[][] = [];
		f.remote.storage = () => {
			seen.push(f.disk());
			return false;
		};
		const { code, report } = await f.sync();
		expect({ code, actions: report.actions, notes: report.notes }).toEqual({
			code: 0,
			actions: { write: 1 },
			notes: [],
		});
		expect(seen).toEqual([ALL]);
		expect(f.disk()).toEqual(WITH_NEXT);
		expect(f.kept()).toEqual([]);

		f.calls.length = 0;
		expect((await f.sync()).report.actions).toEqual({});
		expect(f.asked()).toEqual([]);
	});

	test.each<[string, (f: Replaced) => void]>([
		["is in a locked folder", (f) => f.change(f.a, { gone: false, parentId: f.add("root", "secret") })],
		[
			"is in another open folder",
			(f) =>
				(f.remote.api = (route, _body, response) => {
					if (route !== "files/download-urls") return false;
					const link = { url: `${f.storage}/${f.a}`, expiresAt: Date.now() + 900_000, contentVersion: "v1" };
					json(response, { items: [{ fileNodeId: f.a, ...link }], errors: [] });
					return true;
				}),
		],
		[
			"breaks the question",
			(f) =>
				(f.remote.api = (route, _body, response) => {
					if (route !== "files/download-urls") return false;
					json(response, { message: "Internal error", errorCode: "internal_error" }, 500);
					return true;
				}),
		],
		[
			"is not in the answer",
			(f) =>
				(f.remote.api = (route, _body, response) => {
					if (route !== "files/download-urls") return false;
					json(response, { items: [], errors: [] });
					return true;
				}),
		],
	])("the old file goes at once when it %s", async (title, change) => {
		const f = await replaced(true);
		change(f);
		for (const item of f.items.values()) if (item.name === "secret") f.change(item.id, { locked: true });
		const { code, report } = await f.sync();
		expect(code).toBe(1);
		expect(report.notes).toContainEqual({ why: "pending", path: "d/a.md" });
		expect(f.asked()[0], title).toEqual([f.a]);
		expect(f.disk()).toEqual(WITHOUT_A);
		expect(f.kept()).toEqual([]);
	});

	test("the old file goes when the access is lost after it stayed for a round", async () => {
		const f = await replaced(true);
		await f.sync();
		expect(f.disk()).toEqual(ALL);
		const secret = f.add("root", "secret");
		f.change(secret, { locked: true });
		f.change(f.a, { gone: false, parentId: secret });
		await f.sync();
		expect(f.disk()).toEqual(WITHOUT_A);
	});

	test.each<[string, Record<string, string>, (f: Replaced) => void, object]>([
		[
			"storage refuses it",
			{},
			(f) =>
				(f.remote.storage = (_id, response) => {
					response.writeHead(403).end();
					return true;
				}),
			{ why: "not-downloaded", path: "d/a.md" },
		],
		[
			"there is no link for it",
			{},
			(f) =>
				(f.remote.api = (route, body, response) => {
					if (route !== "files/download-urls" || body.fileNodeIds![0] !== f.next) return false;
					json(response, { items: [], errors: [{ fileNodeId: f.next, message: "Not found", errorCode: "not_found" }] });
					return true;
				}),
			{ why: "not-downloaded", path: "d/a.md" },
		],
		["it is too big for the disk", { SYNC_FREE_BYTES: "5" }, () => {}, { why: "no-space", path: "d/a.md" }],
		["the disk becomes full", { SYNC_DISK_FULL: "1" }, () => {}, { why: "no-space", path: "d/a.md" }],
		[
			"the disk is too small for all new files",
			{ SYNC_FREE_BYTES: "15" },
			(f) => void f.add("root", "other.md", "cloud-other"),
			{ why: "not-downloaded", path: "d/a.md" },
		],
	])("the old file stays with a note when %s", async (_, env, change, note) => {
		const f = await replaced(false);
		change(f);
		for (let round = 0; round < 2; round++) {
			const { code, report } = await f.sync([], env);
			expect(code).toBe(1);
			expect(report.notes.filter((each) => each.path === "d/a.md")).toEqual([note]);
			expect(f.disk()).toEqual(ALL);
			expect(f.kept()).toEqual([]);
		}
		f.remote.api = f.remote.storage = undefined;
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toEqual(expect.arrayContaining(WITH_NEXT));
	});

	test.each<[string, (f: Replaced) => void, string[]]>([
		["is locked", (f) => f.change(f.next, { locked: true }), WITHOUT_A],
		["is a folder", (f) => f.change(f.next, { kind: "folder" }), ["c.md=cloud-c", "d/", "d/a.md/", "d/b.md=cloud-b"]],
		["does not come", (f) => f.change(f.next, { gone: true }), WITHOUT_A],
	])("the old file goes at once, without a question, when the new item %s", async (_, change, disk) => {
		const f = await replaced(false);
		change(f);
		await f.sync();
		expect(f.disk()).toEqual(disk);
		expect(f.kept()).toEqual([]);
		expect(f.asked()).toEqual([]);
	});

	test("an edit of the old file goes to the safety folder, and the new file comes", async () => {
		const f = await replaced(true);
		f.write("d/a.md", "user-a");
		const { report } = await f.sync();
		expect(report.safety).toHaveLength(1);
		expect([f.disk(), f.kept()]).toEqual([WITHOUT_A, ["user-a"]]);
		f.change(f.next, { pending: false });
		expect((await f.sync()).code).toBe(0);
		expect([f.disk(), f.kept()]).toEqual([WITH_NEXT, ["user-a"]]);
	});

	test("an edit after the old file stayed for a round goes to the safety folder", async () => {
		const f = await replaced(true);
		await f.sync();
		f.write("d/a.md", "user-a");
		f.change(f.next, { pending: false });
		expect((await f.sync()).code).toBe(0);
		expect([f.disk(), f.kept()]).toEqual([WITH_NEXT, ["user-a"]]);
	});

	test("an edit right before the new bytes come is a conflict copy", async () => {
		const f = await replaced(false);
		await f.sync([], { SYNC_EDIT: f.file("d/a.md") });
		const texts = f.disk().filter((name) => name.startsWith("d/a."));
		expect(texts).toHaveLength(2);
		expect(texts).toContain("d/a.md=cloud-next");
		expect(texts.join()).toContain("=typed just now");
	});

	test("a file that was moved over the old one gets its new name without a download", async () => {
		const f = await synced();
		f.change(f.a, { gone: true });
		f.change(f.b, { name: "a.md" });
		const { code, report } = await f.sync();
		expect({ code, actions: report.actions }).toEqual({ code: 0, actions: { remove: 1, rename: 1 } });
		expect(f.disk()).toEqual(["c.md=cloud-c", "d/", "d/a.md=cloud-b"]);
		expect(f.gets).toEqual([]);
	});

	test("no links in this minute: the round waits and asks again", async () => {
		const f = await replaced(false);
		let refusals = 0;
		f.remote.api = (route, _body, response) => {
			if (route !== "files/download-urls" || refusals === 2) return false;
			refusals++;
			json(response, { message: "Too many", errorCode: "rate_limited", retryAfterMs: 30_000 }, 429);
			return true;
		};
		const { code, waitedMs } = await f.sync();
		expect(code).toBe(0);
		expect(waitedMs).toBeGreaterThanOrEqual(60_000);
		expect(f.disk()).toEqual(WITH_NEXT);
	});

	test("no links for long: the round stops, the old file stays, and a lost file goes all the same", async () => {
		const f = await replaced(false);
		f.change(f.c, { locked: true });
		f.remote.api = (route, _body, response) => {
			if (route !== "files/download-urls") return false;
			json(response, { message: "Too many", errorCode: "rate_limited", retryAfterMs: 30_000 }, 429);
			return true;
		};
		const { code, report } = await f.sync();
		expect({ code, status: report.status, error: report.runError!.code }).toEqual({
			code: 1,
			status: "stopped",
			error: "rate_limited",
		});
		expect(f.disk()).toEqual(["d/", "d/a.md=cloud-a", "d/b.md=cloud-b"]);
		f.remote.api = undefined;
		expect((await f.sync()).code).toBe(0);
		expect(f.disk()).toEqual(["d/", "d/a.md=cloud-next", "d/b.md=cloud-b"]);
	});

	test("many replaced files: 20 questions in one call, and a lost file does not wait for all of them", async () => {
		const f = await synced();
		const old = Array.from({ length: 45 }, (_, index) => f.add(f.d, `n${index}.md`, `cloud-${index}`));
		await f.sync();
		const secret = f.add("root", "secret");
		f.change(secret, { locked: true });
		for (const [index, id] of old.entries()) {
			f.change(id, { gone: true });
			f.change(f.add(f.d, `n${index}.md`, `cloud-next-${index}`), { pending: true });
		}
		const counts: number[] = [];
		const filesHere: number[] = [];
		f.remote.api = (route, body) => {
			if (route !== "files/download-urls") return false;
			// The access to one file of the first call is lost.
			if (counts.length === 0) f.change(body.fileNodeIds![7]!, { gone: false, parentId: secret });
			counts.push(body.fileNodeIds!.length);
			filesHere.push(f.disk().length);
			return false;
		};
		await f.sync();
		expect(counts).toEqual([20, 20, 5]);
		const all = ALL.length + 45;
		expect(filesHere).toEqual([all, all - 1, all - 1]);
		expect(f.disk()).toHaveLength(all - 1);
	});
});

// @vitest-environment node
import fs from "node:fs";
import { request as http_request } from "node:http";
import path from "node:path";
import { R2 } from "@convex-dev/r2";
import { Workpool } from "@convex-dev/workpool";
import { afterEach, describe, expect, test, vi } from "vitest";
import { encodeStateAsUpdate } from "yjs";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { quotas_db_ensure } from "./quotas.ts";
import {
	test_convex,
	test_create_space,
	test_finish_archive_jobs,
	test_finish_file_index,
	test_finish_index_queue,
	test_finish_transfer_run,
	test_get_file_yjs_pointers,
	test_mocks_fill_db_with,
	test_move_nodes,
	test_rename_node,
} from "./setup.test.ts";
import { fixture as sync_fixture, listen } from "../scripts/press-api-sync.test-fixtures.ts";
import { files_u8_to_array_buffer } from "../server/files.ts";
import { files_yjs_doc_create_from_text } from "../shared/files-tiptap.ts";

// The other tests of `sync` use a fake server and live in `scripts/`. These run the real CLI against the real routes, so
// they need `convex-test` and live here.

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

/**
 * Serve the real routes on a local port, with the R2 objects in memory. The CLI is another process, so it needs a port.
 *
 * `before_call` runs before each route. `take_upload` can refuse the bytes of an upload.
 */
async function serve_routes(t: ReturnType<typeof test_convex>) {
	const objects = new Map<string, ArrayBuffer>();
	const downloads: string[] = [];
	const hooks = { before_call: async (_route: string) => {}, take_upload: () => true };
	const origin = await listen(async (request, response) => {
		const url = new URL(request.url!, "http://127.0.0.1");
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk);
		if (url.pathname === "/object") {
			const key = url.searchParams.get("key")!;
			if (request.method === "PUT") {
				if (hooks.take_upload()) {
					const bytes = Buffer.concat(chunks);
					objects.set(key, new Uint8Array(bytes).buffer);
					// The bucket tells the app about the new object.
					await t.mutation(internal.r2.process_uploaded_asset_event, {
						assetId: key.split("/").at(-1) as Id<"files_r2_assets">,
						r2Key: key,
						size: bytes.length,
						eventId: key,
					});
				} else response.statusCode = 403;
				response.end();
				return;
			}
			downloads.push(key);
			response.end(Buffer.from(objects.get(key)!));
			return;
		}
		await hooks.before_call(url.pathname.slice("/api/v1/".length));
		const answer = await t.fetch(url.pathname, {
			method: "POST",
			headers: { Authorization: request.headers.authorization!, "Content-Type": "application/json" },
			body: Buffer.concat(chunks).toString("utf8"),
		});
		response.writeHead(answer.status, Object.fromEntries(answer.headers));
		response.end(await answer.text());
	});
	const url_of = (key: string) => `${origin}/object?key=${encodeURIComponent(key)}`;
	vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("work_sync_client" as never);
	vi.spyOn(R2.prototype, "generateUploadUrl").mockImplementation(async (key = "") => ({ key, url: url_of(key) }));
	vi.spyOn(R2.prototype, "getUrl").mockImplementation(async (key) => url_of(key));
	vi.spyOn(R2.prototype, "syncMetadata").mockResolvedValue(undefined);
	vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
		const key = new URL(input).searchParams.get("key")!;
		if (init?.method === "PUT") {
			objects.set(key, await new Response(init.body).arrayBuffer());
			return new Response(null, { status: 200 });
		}
		const body = objects.get(key);
		return body === undefined
			? new Response(null, { status: 404 })
			: new Response(body, { status: 200, headers: { "Content-Length": String(body.byteLength) } });
	});
	return { origin, downloads, hooks };
}

/**
 * The folder `/notes` in the personal workspace of one person, and a two-way sync of it on two PCs.
 */
async function personal_fixture(files: Record<string, string> = {}) {
	const t = test_convex();
	const { origin, downloads, hooks } = await serve_routes(t);
	const db = await t.run(async (ctx) => {
		const userId = await ctx.db.insert("users", { clerkUserId: "clerk-sync-client-personal" });
		const db = await test_mocks_fill_db_with.membership(ctx, {
			userId,
			organizationName: "personal",
			workspaceName: "home",
		});
		await quotas_db_ensure(ctx, {
			quotaName: "active_api_credentials",
			userId,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			now: Date.now(),
		});
		return db;
	});
	const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
	const created = await asOwner.mutation(api.public_api.api_credential_create, {
		serviceAccountId: null,
		membershipId: db.membershipId,
		name: "Sync",
		scopes: ["files:list", "files:read", "files:download", "files:write"],
	});
	if (created._nay) throw new Error(created._nay.message);
	const key = created._yay.credential;

	// Nothing runs in the background here. So do that work when the client asks for a job, and before any other call.
	hooks.before_call = async () => {
		await test_finish_index_queue(t);
		await test_finish_archive_jobs(t);
		const runs = await t.run((ctx) => ctx.db.query("files_transfer_runs").collect());
		for (const run of runs) await test_finish_transfer_run(t, run._id);
	};
	const post = (route: string, body: Record<string, unknown>) => call(origin, key, route, body);
	const folders = new Set(Object.keys(files).map((name) => path.posix.join("/notes", path.posix.dirname(name))));
	await post("files/mkdir", {
		paths: ["/notes", ...folders].filter((each, index, all) => all.indexOf(each) === index),
	});
	for (const [name, content] of Object.entries(files)) await post("files/write", { path: "/notes/" + name, content });

	const local = await sync_fixture();
	const target2 = local.target + "-2";
	const env = { T3_API_ORIGIN: origin, T3_API_KEY: key };
	const sync = (args: string[] = []) => local.sync(args, env);
	const sync2 = (args: string[] = []) => local.sync(args, env, target2);
	for (const { code, stderr } of [await sync(["--two-way"]), await sync2(["--two-way", "--device", "pc2"])]) {
		expect(code, stderr).toBe(0);
	}
	const live = () =>
		t.run(async (ctx) =>
			(await ctx.db.query("files_nodes").collect()).filter((node) => node.archiveOperationId === null),
		);
	const disk2 = () => local.disk(target2);
	return { t, db, asOwner, origin, key, downloads, hooks, local, sync, sync2, disk2, live };
}

// The guest can read the notes space and cannot open the private space.
async function notes_fixture() {
	const t = test_convex();
	const { origin, downloads } = await serve_routes(t);
	const { db, guest } = await t.run(async (ctx) => {
		const db = await test_mocks_fill_db_with.membership(ctx, {
			userId: await ctx.db.insert("users", { clerkUserId: "clerk-sync-client-owner" }),
		});
		const userId = await ctx.db.insert("users", { clerkUserId: "clerk-sync-client-guest" });
		const membershipId = await ctx.db.insert("organizations_workspaces_users", {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId,
			active: true,
			pendingOrganizationRemoval: false,
			updatedAt: Date.now(),
			displayName: "",
			sortDisplayName: "",
		});
		await quotas_db_ensure(ctx, {
			quotaName: "active_api_credentials",
			userId,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			now: Date.now(),
		});
		return { db, guest: { userId, membershipId } };
	});
	const as_user = (userId: Id<"users">) => t.withIdentity({ issuer: "https://clerk.test", external_id: userId });
	const asOwner = as_user(db.userId);
	const create_key = async (userId: Id<"users">, membershipId: Id<"organizations_workspaces_users">) => {
		const created = await as_user(userId).mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId,
			name: "Sync",
			scopes: ["files:list", "files:read", "files:download", "files:write"],
		});
		if (created._nay) throw new Error(created._nay.message);
		return created._yay.credential;
	};
	const ownerKey = await create_key(db.userId, db.membershipId);
	const guestKey = await create_key(guest.userId, guest.membershipId);

	const post = async (route: string, body: Record<string, unknown>) => {
		const response = await t.fetch(`/api/v1/${route}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${ownerKey}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(response.status, await response.clone().text()).toBe(200);
		return (await response.json()) as unknown;
	};
	const write = async (path: string, content: string) => {
		const { nodeId } = (await post("files/write", { path, content })) as { nodeId: Id<"files_nodes"> };
		// A rename or a move waits until the new text is indexed.
		await test_finish_file_index(t, nodeId);
		return nodeId;
	};

	const notes = await test_create_space(t, db, "notes");
	const locked = await test_create_space(t, db, "private");
	await post("files/mkdir", { paths: ["/notes/d", "/notes/team"] });
	await write("/notes/a.md", "a one\n");
	await write("/notes/d/b.md", "b one\n");
	await write("/notes/d.md", "d one\n");
	await write("/notes/team/t.md", "t one\n");
	await post("files/touch", { paths: ["/notes/empty.md"] });
	const nodes = await t.run((ctx) => ctx.db.query("files_nodes").collect());
	const id_of = (path: string) => nodes.find((node) => node.path === `/notes${path}`)!._id;

	await notes.set(guest.userId, "read");
	return { t, db, asOwner, origin, downloads, ownerKey, guestKey, post, write, id_of, guest, notes, locked };
}

/**
 * Call a route of the real or the fake server through its port. `serve_routes` replaces `fetch`, so use `node:http`.
 */
function send_call(origin: string, key: string, route: string, body: Record<string, unknown> = {}) {
	return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
		const request = http_request(
			`${origin}/api/v1/${route}`,
			{ method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" } },
			(response) => {
				let text = "";
				response.setEncoding("utf8").on("data", (part: string) => (text += part));
				response.on("end", () => resolve({ status: response.statusCode!, body: JSON.parse(text) }));
			},
		);
		request.on("error", reject).end(JSON.stringify(body));
	});
}

async function call(origin: string, key: string, route: string, body?: Record<string, unknown>) {
	return (await send_call(origin, key, route, body)).body;
}

describe("sync with the real routes", () => {
	test("a verified sync after moving a file lets the user delete it", async () => {
		const f = await personal_fixture({ "keep.md": "stay", "before.md": "unchanged" });
		const { local } = f;
		fs.renameSync(local.file("before.md"), local.file("after.md"));
		expect((await f.sync()).code).toBe(0);
		expect((await f.live()).some((node) => node.name === "after.md")).toBe(true);
		fs.rmSync(local.file("after.md"));
		const result = await f.sync();
		expect(result.code, result.stderr).toBe(0);
		expect((await f.live()).some((node) => node.name === "after.md")).toBe(false);
	});
	test("moving a folder twice keeps the original file revision without downloads", async () => {
		const f = await personal_fixture({ "keep.md": "stay", "before/a.md": "unchanged", "before/b.md": "untouched" });
		const { local } = f;
		const original = (await f.live()).find((node) => node.path === "/notes/before/a.md")!;
		f.downloads.length = 0;
		for (const [from, to] of [
			["before", "between"],
			["between", "after"],
		] as const) {
			fs.renameSync(local.file(from), local.file(to));
			const first = await f.sync();
			expect(first.code, first.stderr).toBe(0);
			const second = await f.sync2();
			expect(second.code, second.stderr).toBe(0);
			expect(f.disk2()).toContain(to + "/a.md=unchanged");
		}
		expect(f.downloads, "the moves on both PCs need no new bytes").toEqual([]);
		expect((await f.live()).find((node) => node._id === original._id)?.path).toBe("/notes/after/a.md");
		fs.rmSync(local.file("after/a.md"));
		const deleted = await f.sync();
		expect(deleted.code, deleted.stderr).toBe(0);
		expect((await f.live()).some((node) => node._id === original._id)).toBe(false);
		expect((await f.live()).some((node) => node.path === "/notes/after/b.md")).toBe(true);
	});

	test("a move between listing and signing keeps the path of the signed revision", async () => {
		const f = await personal_fixture({ "keep.md": "stay" });
		const path = "/notes/before.md";
		await call(f.origin, f.key, "files/write", { path, content: "original" });
		const original = (await f.live()).find((node) => node.path === path)!;
		const before = f.hooks.before_call;
		let moved = false;
		f.hooks.before_call = async (route) => {
			await before(route);
			if (moved || route !== "files/download-urls") return;
			moved = true;
			await call(f.origin, f.key, "files/move", {
				from: [path],
				to: "/notes/after.md",
				onConflict: "error",
				requestId: "move-before-signing",
			});
			await before(route);
		};
		await f.sync();
		expect(moved).toBe(true);
		expect((await f.sync()).code).toBe(0);
		expect(f.local.disk()).toContain("after.md=original");
		expect((await f.live()).find((node) => node._id === original._id)?.path).toBe("/notes/after.md");
		fs.rmSync(f.local.file("after.md"));
		const result = await f.sync();
		expect(result.code, result.stderr).toBe(0);
		expect((await f.live()).some((node) => node._id === original._id)).toBe(false);
	});

	test.each([
		["one-way", "unchanged bytes"],
		["one-way", "typing"],
		["one-way", "same path"],
		["two-way", "typing"],
		["two-way", "same path"],
	] as const)("%s skips a file moved to a private space before signing (%s)", async (mode, change) => {
		const edited = mode === "two-way" && change === "typing";
		const f = await personal_fixture(edited ? { "a.md": "original" } : {});
		if (edited) f.local.write("a.md", "local edit");
		const written = await call(f.origin, f.key, "files/write", { path: "/notes/a.md", content: "general" });
		const nodeId = written.nodeId as Id<"files_nodes">;
		const membershipId = f.db.membershipId;
		const before = f.hooks.before_call;
		let moved = false;
		f.downloads.length = 0;
		f.hooks.before_call = async (route) => {
			await before(route);
			if (route !== "files/download-urls") return;
			f.hooks.before_call = before;
			// A different folder can take the same name, even for the same file ID.
			if (change === "same path") {
				const notes = (await f.live()).find((node) => node.path === "/notes")!;
				await test_rename_node(f.t, f.asOwner, { membershipId, nodeId: notes._id, path: "old" });
			}
			const name = change === "same path" ? "notes" : "private";
			const space = await test_create_space(f.t, f.db, name);
			const result = await test_move_nodes(f.t, f.asOwner, {
				membershipId,
				itemIds: [nodeId],
				targetParentId: space.nodeId,
			});
			expect(result._nay).toBeUndefined();
			if (change === "typing") {
				const saved = await call(f.origin, f.key, "files/write", { path: "/private/a.md", content: "private" });
				expect(saved.nodeId).toBe(nodeId);
				await before(route);
				const doc = files_yjs_doc_create_from_text({ rootKind: "rich_text", text: "still typing" });
				if ("_nay" in doc) throw new Error(doc._nay.message);
				const pushed = await f.asOwner.mutation(api.files_nodes.yjs_push_update, {
					membershipId,
					nodeId,
					expectedYjsLastSequenceId: (await test_get_file_yjs_pointers(f.t, nodeId)).yjsLastSequenceId,
					update: files_u8_to_array_buffer(encodeStateAsUpdate(doc)),
					sessionId: "sync-move",
				});
				doc.destroy();
				expect(pushed._nay).toBeUndefined();
			}
			moved = true;
		};
		const target = mode === "one-way" ? f.local.target + "-one-way" : f.local.target;
		const result = await f.local.sync([], { T3_API_ORIGIN: f.origin, T3_API_KEY: f.key }, target);
		expect(moved).toBe(true);
		expect(f.downloads, "no bytes for the old location").toEqual([]);
		if (change === "same path") {
			expect(result.report.runError?.code).toBe(mode === "one-way" ? "source_changed" : "private_space");
		} else expect(result.code, result.stderr).toBe(0);
		expect(f.local.disk(target)).toEqual([]);
		expect(f.local.kept(target)).toEqual(edited ? ["local edit"] : []);
	});

	test("copies, follows changes and removes what the caller cannot open any more", async () => {
		const f = await notes_fixture();
		const local = await sync_fixture();
		const sync = async () => {
			f.downloads.length = 0;
			const { code, report, stderr } = await local.sync([], { T3_API_ORIGIN: f.origin, T3_API_KEY: f.guestKey });
			expect(code, stderr).toBe(0);
			return report;
		};

		const first = await sync();
		expect(local.disk()).toEqual([
			"a.md=a one\n",
			"d.md=d one\n",
			"d/",
			"d/b.md=b one\n",
			"empty.md=",
			"team/",
			"team/t.md=t one\n",
		]);
		expect(first.notes).toEqual([]);

		expect((await sync()).actions, "nothing changed").toEqual({});
		expect(f.downloads).toEqual([]);

		await f.write("/notes/late.md", "late one\n");
		await f.write("/notes/a.md", "a two\n");
		expect((await sync()).notes).toEqual([]);
		expect(f.downloads, "only the new file and the changed file").toHaveLength(2);
		expect(local.disk()).toEqual(expect.arrayContaining(["a.md=a two\n", "late.md=late one\n"]));

		const renamed = await test_rename_node(f.t, f.asOwner, {
			membershipId: f.db.membershipId,
			nodeId: f.id_of("/d"),
			path: "renamed",
		});
		expect(renamed._nay).toBeUndefined();
		await sync();
		expect(f.downloads, "a rename downloads nothing").toEqual([]);
		expect(local.disk()).toEqual(expect.arrayContaining(["renamed/", "renamed/b.md=b one\n"]));
		expect(local.disk()).not.toContain("d/");

		// The file goes into the folder that the guest cannot open.
		const moved = await test_move_nodes(f.t, f.asOwner, {
			membershipId: f.db.membershipId,
			itemIds: [f.id_of("/a.md")],
			targetParentId: f.locked.nodeId,
		});
		expect(moved._nay).toBeUndefined();
		await sync();
		expect(local.disk()).toEqual([
			"d.md=d one\n",
			"empty.md=",
			"late.md=late one\n",
			"renamed/",
			"renamed/b.md=b one\n",
			"team/",
			"team/t.md=t one\n",
		]);
		expect(local.kept(), "no copy of the locked file stays").toEqual([]);

		// The guest loses the synced folder itself. By its path and by its id, the server says "locked" and not "missing".
		await f.notes.set(f.guest.userId, null);
		const env = { T3_API_ORIGIN: f.origin, T3_API_KEY: f.guestKey };
		const files = local.disk();
		expect((await local.sync([], env)).report.message).toContain("Nothing was changed.");
		expect(local.disk()).toEqual(files);
		await local.sync([], { ...env, SYNC_LATER_MS: String(16 * 60_000) });
		expect(local.disk()).toEqual([]);
	}, 120_000);

	test("two-way: moving a folder and its child to the same parent keeps them side by side", async () => {
		const f = await personal_fixture({ "d/a.md": "one", "dest/keep.md": "stay" });
		const before = await f.live();
		const folder = before.find((node) => node.path === "/notes/d")!;
		const file = before.find((node) => node.path === "/notes/d/a.md")!;
		fs.renameSync(f.local.file("d"), f.local.file("dest/d"));
		fs.renameSync(f.local.file("dest/d/a.md"), f.local.file("dest/a.md"));

		const { code, report, stderr } = await f.sync();
		expect(code, stderr).toBe(0);
		expect(report.actions.move).toBe(2);
		const after = await f.live();
		expect(after.find((node) => node._id === folder._id)?.path).toBe("/notes/dest/d");
		expect(after.find((node) => node._id === file._id)).toMatchObject({
			path: "/notes/dest/a.md",
			assetId: file.assetId,
		});
		expect((await f.sync()).report.actions).toEqual({});
		expect(f.local.disk()).toContain("dest/a.md=one");
	}, 120_000);

	test("one selected file keeps its ID through saves and stops independently", async () => {
		const f = await personal_fixture({ "a.md": "one", "other.md": "other" });
		const file = f.local.target + ".md";
		const env = { T3_API_ORIGIN: f.origin, T3_API_KEY: f.key };
		const sync = (args: string[] = []) => f.local.sync(args, env, file, "/notes/a.md");
		const ids = async () => (await f.live()).map(({ path, _id }) => [path, _id]).sort();
		const before = await ids();
		const seen: string[] = [];
		const work = f.hooks.before_call;
		f.hooks.before_call = async (route) => {
			seen.push(route);
			await work(route);
		};
		const first = await sync(["--two-way"]);
		expect(first.code, first.stderr).toBe(0);
		expect(fs.readFileSync(file, "utf8")).toBe("one");
		fs.writeFileSync(file + ".tmp", "local edit");
		fs.renameSync(file + ".tmp", file);
		expect((await sync()).code).toBe(0);
		expect(seen.filter((route) => /mkdir|list|move|delete/u.test(route))).toEqual([]);
		expect((await f.sync2()).code).toBe(0);
		expect(f.disk2()).toEqual(["a.md=local edit", "other.md=other"]);
		expect((await f.sync()).code).toBe(0);
		f.local.write("a.md", "peer edit");
		expect((await f.sync()).code).toBe(0);
		fs.writeFileSync(file, "unsent here");
		expect((await sync()).code).toBe(0);
		expect(fs.readFileSync(file, "utf8")).toBe("peer edit");
		expect(f.local.kept(file)).toEqual(["unsent here"]);
		expect((await sync()).report.actions).toEqual({});
		fs.unlinkSync(file);
		seen.length = 0;
		expect((await sync()).report.runError?.code).toBe("file_lost");
		expect((await sync()).report.runError?.code).toBe("file_lost");
		expect(seen).toEqual([]);
		expect(fs.existsSync(file)).toBe(false);
		expect(await ids()).toEqual(before);
		fs.renameSync(file + ".bonobo-sync", file + ".saved");
		expect((await sync(["--two-way"])).code).toBe(0);
		expect(fs.readFileSync(file, "utf8")).toBe("peer edit");
		expect((await sync()).report.actions).toEqual({});
		expect((await f.sync()).code).toBe(0);
		expect(f.local.disk()).toEqual(["a.md=peer edit", "other.md=other"]);
	}, 120_000);

	test("a child added during removal keeps its folder online", async () => {
		const f = await personal_fixture({ "d/a.md": "old" });
		const work = f.hooks.before_call;
		let deletes = 0;
		f.hooks.before_call = async (route) => {
			await work(route);
			if (route === "files/delete" && ++deletes === 2) {
				await call(f.origin, f.key, "files/write", { path: "/notes/d/new.md", content: "late" });
			}
		};
		fs.rmSync(f.local.file("d"), { recursive: true });
		const result = await f.sync();
		expect(deletes).toBe(2);
		expect(result.report.status).toBe("partial");
		expect((await f.sync()).code).toBe(0);
		expect(f.local.disk()).toEqual(["d/", "d/new.md=late"]);
		expect((await f.sync()).report.actions).toEqual({});
		expect((await f.sync2()).code).toBe(0);
		expect(f.disk2()).toEqual(f.local.disk());
		expect(deletes).toBe(2);
	}, 120_000);

	test("two-way: an editor save keeps the child ID while the folder moves", async () => {
		const f = await personal_fixture({ "d/a.md": "one", "dest/keep.md": "stay" });
		const file = (await f.live()).find((node) => node.path === "/notes/d/a.md")!;
		fs.renameSync(f.local.file("d"), f.local.file("dest/d"));
		fs.renameSync(f.local.file("dest/d/a.md"), f.local.file("dest/a.md"));
		const before = f.hooks.before_call;
		let saved = false;
		let deletes = 0;
		f.hooks.before_call = async (route) => {
			await before(route);
			if (route === "files/delete") deletes++;
			if (saved || route !== "files/move") return;
			saved = true;
			f.local.write("temp", "edited");
			fs.renameSync(f.local.file("temp"), f.local.file("dest/a.md"));
		};
		const first = await f.sync();
		expect(saved).toBe(true);
		expect(first.code, first.stderr).toBe(0);
		expect((await f.sync()).code).toBe(0);
		expect(deletes).toBe(0);
		expect((await f.live()).find((node) => node._id === file._id)?.path).toBe("/notes/dest/a.md");
		expect((await f.sync2()).code).toBe(0);
		expect(f.disk2()).toContain("dest/a.md=edited");
		expect((await f.sync()).report.actions).toEqual({});
	}, 120_000);

	test("two-way: each kind of change goes to the cloud, and to the second PC", async () => {
		const f = await personal_fixture({
			"a.md": "a one\n",
			"b.md": "b one\n",
			"d/c.md": "c one\n",
			"d/e.md": "e one\n",
			"gone.md": "gone\n",
			"old/o.md": "o one\n",
			"swap/1.md": "one\n",
			"swap/2.md": "two\n",
		});
		const { local } = f;
		const id_of = async (name: string) => (await f.live()).find((node) => node.path === "/notes/" + name)?._id;
		const before = { b: await id_of("b.md"), d: await id_of("d"), a: await id_of("a.md") };

		local.write("a.md", "a two\r\nwith two lines");
		fs.mkdirSync(local.file("new/deep"), { recursive: true });
		local.write("new/deep/n.md", "n one\n");
		local.write("new/photo.png", "not really a photo");
		local.write("empty.md", "");
		fs.renameSync(local.file("b.md"), local.file("new/b2.md"));
		fs.renameSync(local.file("d"), local.file("dd"));
		fs.rmSync(local.file("gone.md"));
		fs.rmSync(local.file("old"), { recursive: true });
		fs.renameSync(local.file("swap/1.md"), local.file("swap/x"));
		fs.renameSync(local.file("swap/2.md"), local.file("swap/1.md"));
		fs.renameSync(local.file("swap/x"), local.file("swap/2.md"));

		const { code, report, stderr } = await f.sync();
		expect(code, stderr).toBe(0);
		expect(report.status).toBe("complete");
		expect(report.notes).toContainEqual({ why: "empty", path: "empty.md" });
		expect(await id_of("old/o.md")).toBeUndefined();
		expect(await id_of("old")).toBeUndefined();
		expect(local.disk()).not.toContain("old/");
		const second = await f.sync2();
		expect(second.code, second.stderr).toBe(0);
		expect(f.disk2()).toEqual([
			"a.md=a two\nwith two lines",
			"dd/",
			"dd/c.md=c one\n",
			"dd/e.md=e one\n",
			"new/",
			"new/b2.md=b one\n",
			"new/deep/",
			"new/deep/n.md=n one\n",
			"new/photo.png=not really a photo",
			"swap/",
			"swap/1.md=two\n",
			"swap/2.md=one\n",
		]);
		const after = { b: await id_of("new/b2.md"), d: await id_of("dd"), a: await id_of("a.md") };
		expect(after, "a renamed item is still the same item").toEqual(before);

		f.downloads.length = 0;
		for (const { report } of [await f.sync(), await f.sync2()]) expect(report.actions, "nothing changed").toEqual({});
		expect(f.downloads).toEqual([]);
	}, 240_000);

	test("two-way: a text of each file type gets to the second PC as it is", async () => {
		const f = await personal_fixture();
		const markdown =
			"---\ntitle: x\n---\n# Title #\n\n* one\n  + two\n\ttab\n1) three  \n<b>html</b> &amp; \\* ü 🙂\n\n\n| a|b |\n|-|:-:|\n|1|2|\n\n***\nend";
		const texts: Record<string, string> = {
			"note.md": markdown,
			"note-2.md": "\n\n  starts late\n\n\n",
			"a.txt": "line\n\n\ttab \n",
			"a.log": "1 ok",
			"a.html": "<!doctype html>\n<p>Hi<br>there\n",
			"a.htm": "<p>x",
			"a.json": '{"a":1,\n "b": [1,2 ]}',
			"a.jsonc": "// c\n{}\n",
			"a.yaml": "a:   1\nb: [ x ]\n",
			"a.yml": "a: 'x'\n",
			"a.toml": "a = 1\n",
			"a.ini": "[a]\nb=1\n",
			"a.csv": 'a,b\n"1,2",3\n',
			"a.tsv": "a\tb\n",
			"a.css": "a{b:c}\n",
			"a.js": "const a=1",
			"a.cjs": "a()\n",
			"a.mjs": "a()\n",
			"a.jsx": "<a/>\n",
			"a.ts": "let a:number\n",
			"a.tsx": "<a />\n",
			"a.sh": "#!/bin/sh\necho 'x'\n",
			"a.sql": "select 1;\n",
		};
		for (const [name, content] of Object.entries(texts)) f.local.write(name, content);
		const { code, report, stderr } = await f.sync();
		expect({ code, notes: report.notes }, stderr).toEqual({ code: 0, notes: [] });
		// These are more files than the server gives links for at once, and a wait of the CLI takes no time here. So give the
		// server the time.
		await vi.waitFor(async () => expect((await f.sync2()).code).toBe(0), { timeout: 60_000, interval: 2000 });
		const all = Object.entries(texts).map(([name, content]) => `${name}=${content}`);
		expect(f.disk2()).toEqual(all.sort());
		for (const { report } of [await f.sync(), await f.sync2()]) expect(report.actions, "nothing changed").toEqual({});
	}, 240_000);

	test("two-way: sharing after the PUT keeps the PDF local and reports an unsent change", async () => {
		const f = await personal_fixture({ "a.md": "a one\n" });
		f.local.write("scan.pdf", "local pdf");
		const before = f.hooks.before_call;
		const routes: string[] = [];
		f.hooks.before_call = async (route) => {
			await before(route);
			routes.push(route);
			if (route !== "files/upload-stages" || routes.filter((name) => name === route).length !== 2) return;
			const link = await f.asOwner.mutation(api.files_share_links.set_node_share_link, {
				membershipId: f.db.membershipId,
				nodeId: (await f.live()).find((node) => node.path === "/notes/a.md")!._id,
				enabled: true,
			});
			expect(link._nay).toBeUndefined();
		};
		const result = await f.sync();
		expect(result.code).toBe(1);
		expect(result.report.notes).toContainEqual({ why: "not-sent", path: "scan.pdf" });
		expect(routes.filter((route) => route === "files/upload-stages")).toHaveLength(2);
		expect(routes).not.toContain("files/upload-urls");
		expect(routes).not.toContain("files/delete");
		expect((await f.live()).some((node) => node.path === "/notes/scan.pdf")).toBe(false);
		expect(f.local.disk()).toContain("scan.pdf=local pdf");
	}, 240_000);

	test("two-way: a failed PUT leaves no file, and a retry publishes once", async () => {
		const f = await personal_fixture({ "a.md": "a one\n" });
		f.local.write("photo.png", "not really a photo");
		f.hooks.take_upload = () => false;
		const cut = await f.sync();
		expect({ code: cut.code, notes: cut.report.notes }, cut.stderr).toEqual({
			code: 1,
			notes: [{ why: "failed", path: "photo.png", code: "upload_failed" }],
		});
		const [empty] = (await f.live()).filter((node) => node.path === "/notes/photo.png");
		expect(empty, "no placeholder before publication").toBeUndefined();
		await f.sync2();
		expect(f.disk2(), "the other PC does not get an empty file").toEqual(["a.md=a one\n"]);

		f.hooks.take_upload = () => true;
		const { code, stderr } = await f.sync();
		expect(code, stderr).toBe(0);
		await f.sync2();
		expect(f.disk2()).toEqual(["a.md=a one\n", "photo.png=not really a photo"]);
		const photos = await f.t.run(async (ctx) =>
			(await ctx.db.query("files_nodes").collect()).filter((n) => n.name === "photo.png"),
		);
		expect(photos).toHaveLength(1);
		expect(photos[0]!.archiveOperationId).toBeNull();
	}, 240_000);

	test("the fake server of the other sync tests changes files like the real routes", async () => {
		const f = await personal_fixture({
			"a.md": "a one\n",
			"b.md": "b one\n",
			"d/c.md": "c one\n",
			"e/x.md": "x one\n",
		});
		const { local } = f;
		local.add("root", "a.md", "a one\n");
		local.add("root", "b.md", "b one\n");
		local.add(local.add("root", "d"), "c.md", "c one\n");
		local.add(local.add("root", "e"), "x.md", "x one\n");

		/**
		 * Send the same changes to one server. The answers have no ids and no messages. `set_shared` opens the workspace to
		 * another person, or closes it.
		 */
		const read_answers = async (origin: string, key: string, set_shared: (isShared: boolean) => Promise<void>) => {
			const send = (route: string, body: Record<string, unknown>) => send_call(origin, key, route, body);
			const find = async (name: string) => {
				const { body } = await send("files/stat", { paths: ["/notes" + name] });
				return (body.items as { item: { nodeId: string; revision: string } }[])[0]!.item;
			};
			const plain = ({ status, body }: Awaited<ReturnType<typeof send>>) => ({
				status,
				body: JSON.parse(JSON.stringify(body), (name, field: unknown) => {
					if (name === "message") return undefined;
					return ["nodeId", "revision", "uploadUrl", "stageId", "jobId"].includes(name) && field !== null
						? typeof field
						: field;
				}) as unknown,
			});
			const answers: Record<string, unknown> = {};
			let requests = 0;
			const ask = async (name: string, route: string, body: Record<string, unknown>) => {
				const isJob = route === "files/move" || route === "files/delete";
				const answer = await send(route, {
					...body,
					unsharedOnly: true,
					...(isJob ? { requestId: `request-${++requests}` } : {}),
				});
				answers[name] = plain(answer);
				if (!answer.body.jobId) return;
				// The real server can end the job later. The refused items are in its last answer then.
				const { body: job } = await send("files/jobs/get", { jobId: answer.body.jobId });
				const items = [...(answer.body.refused as { path: string; errorCode: string }[]), ...(job.refused as [])];
				const refused = [...new Set(items.map((item) => `${item.path} ${item.errorCode}`))];
				answers[name] = { status: answer.status, kind: job.kind, job: job.status, progress: job.progress, refused };
			};
			const root = (await find("")).nodeId;
			const first = await find("/a.md");

			const write = (file: Record<string, unknown>, ...more: Record<string, unknown>[]) => ({
				files: [file, ...more],
				skipIfUnchanged: true,
			});
			const isNew = { overwrite: "fail", expectedParentNodeId: root };
			await ask("a new text", "files/write-many", write({ path: "/notes/new.md", content: "one\r\ntwo", ...isNew }));
			await ask("its name is taken", "files/write-many", write({ path: "/notes/new.md", content: "x", ...isNew }));
			await ask(
				"three texts",
				"files/write-many",
				write(
					{ path: "/notes/a.md", content: "a two\n", expectedRevision: first.revision },
					{ path: "/notes/b.md", content: "b two\n", expectedRevision: first.revision },
					{ path: "/notes/d/new.md", content: "x", ...isNew },
				),
			);
			await ask(
				"an old revision",
				"files/write-many",
				write({ path: "/notes/a.md", content: "a", expectedRevision: first.revision }),
			);
			await ask(
				"a revision of nothing",
				"files/write-many",
				write({ path: "/notes/no.md", content: "a", expectedRevision: first.revision }),
			);
			await ask(
				"the same text",
				"files/write-many",
				write({ path: "/notes/a.md", content: "a two\n", expectedRevision: (await find("/a.md")).revision }),
			);
			await ask("an empty text", "files/write-many", write({ path: "/notes/n.md", content: "", ...isNew }));
			await ask("a wrong name", "files/write-many", write({ path: "/notes/n?.md", content: "x", ...isNew }));
			await ask(
				"a path twice",
				"files/write-many",
				write({ path: "/notes/n.md", content: "x", ...isNew }, { path: "/notes/n.md", content: "y", ...isNew }),
			);

			const upload = (path: string, more = {}) => ({
				files: [{ path, contentType: "image/png", size: 3, expectedParentNodeId: root, ...more }],
				overwrite: "fail",
				skipProcessing: true,
			});
			await ask("an upload", "files/upload-stages", upload("/notes/p.png"));
			await ask("an upload on a file", "files/upload-stages", upload("/notes/a.md"));
			await ask("an upload before the first PUT", "files/upload-stages", upload("/notes/p.png"));
			await ask("an upload into another folder", "files/upload-stages", upload("/notes/d/p.png"));
			await ask("an upload with a wrong name", "files/upload-stages", upload("/notes/p?.png"));

			await ask("two folders", "files/mkdir", { paths: ["/notes/f", "/notes/d"], expectedParentNodeId: root });
			await ask("a folder on a file", "files/mkdir", {
				paths: ["/notes/g", "/notes/a.md"],
				expectedParentNodeId: root,
			});
			await ask("a folder in another folder", "files/mkdir", { paths: ["/notes/d/g"], expectedParentNodeId: root });
			await ask("a folder with a wrong name", "files/mkdir", { paths: ["/notes/g?"], expectedParentNodeId: root });

			const { body } = await send("files/stat", { paths: ["/notes/b.md", "/notes/d", "/notes/f", "/notes/new.md"] });
			const [b, d, folder, created] = (body.items as { item: { nodeId: string } }[]).map(({ item }) => item.nodeId);
			const move = (to: string, parentNodeId: string, ...sources: [string, string][]) => ({
				from: sources.map(([name]) => name),
				to,
				onConflict: "error",
				moveIntent: {
					sourceNodeIds: sources.map(([, id]) => id),
					parentNodeId,
					kind: parentNodeId === root ? "rename" : "into",
				},
			});
			const missing: [string, string] = ["/notes/nope.md", "missing"];
			const newFile: [string, string] = ["/notes/new.md", created!];
			await ask("a new name", "files/move", move("/notes/b2.md", root, ["/notes/b.md", b!]));
			await ask("into a folder", "files/move", move("/notes/f", folder!, ["/notes/b2.md", b!], missing));
			await ask("a move of nothing", "files/move", move("/notes/f", folder!, missing));
			await ask("a move to a taken name", "files/move", move("/notes/a.md", root, newFile));
			const inFolder = { overwrite: "fail", expectedParentNodeId: folder! };
			await ask(
				"a text in a new folder",
				"files/write-many",
				write({ path: "/notes/f/new.md", content: "x", ...inFolder }),
			);
			await ask(
				"two moves, the first name is taken",
				"files/move",
				move("/notes/f", folder!, newFile, ["/notes/a.md", first.nodeId]),
			);
			await ask(
				"two moves, the last name is taken",
				"files/move",
				move("/notes/f", folder!, ["/notes/d", d!], newFile),
			);
			await ask("a move into no folder", "files/move", move("/notes/no/new.md", root, newFile));

			await ask("a nonempty folder", "files/delete", {
				paths: [{ path: "/notes/e", nodeId: (await find("/e")).nodeId, emptyOnly: true }],
			});
			const kept = await find("/a.md");
			await ask("a protected delete with one missing file", "files/delete", {
				paths: [
					{ path: "/notes/a.md", nodeId: kept.nodeId, expectedRevision: kept.revision },
					{ path: "/notes/nope.md", nodeId: "gone", expectedRevision: "old" },
				],
			});

			await ask("a delete of nothing", "files/delete", {
				paths: [{ path: "/notes/nope.md", nodeId: "gone", expectedRevision: "old" }],
			});
			await ask(
				"a text into a kept folder",
				"files/write-many",
				write({ path: "/notes/e/n.md", content: "x", ...isNew }),
			);

			await set_shared(true);
			await ask("shared: text", "files/write-many", write({ path: "/notes/s.md", content: "x", ...isNew }));
			await ask("shared: upload", "files/upload-stages", upload("/notes/s.png"));
			await ask("shared: folder", "files/mkdir", { paths: ["/notes/s"], expectedParentNodeId: root });
			await ask("shared: move", "files/move", move("/notes/d", d!, newFile));
			const target = await find("/new.md");
			const paths = [{ path: "/notes/new.md", nodeId: target.nodeId, expectedRevision: target.revision }];
			await ask("shared: delete", "files/delete", { paths });
			await set_shared(false);
			await ask("not shared any more", "files/delete", { paths });
			const left: string[] = [];
			for (let cursor: unknown = null, isDone = false; !isDone;) {
				const { body } = await send("files/list", { path: "/notes", recursive: true, cursor });
				left.push(...(body.items as { path: string }[]).map((item) => item.path));
				({ cursor } = body);
				isDone = body.isDone as boolean;
			}
			return { ...answers, left };
		};

		const real = await read_answers(f.origin, f.key, async (enabled) => {
			const linked = await f.asOwner.mutation(api.files_share_links.set_node_share_link, {
				membershipId: f.db.membershipId,
				nodeId: (await f.live()).find((node) => node.path === "/notes/a.md")!._id,
				enabled,
			});
			expect(linked._nay).toBeUndefined();
		});
		const fake = await read_answers(local.api, "any", async (isShared) => {
			local.remote.shared = isShared ? { status: 409, errorCode: "shared", reason: "public_link" } : null;
		});
		expect(fake).toEqual(real);
	}, 240_000);

	test("the fake server of the other sync tests answers like the real routes", async () => {
		const f = await notes_fixture();
		await f.write("/notes/gone.md", "gone\n");
		await f.post("files/upload-urls", {
			files: [{ path: "/notes/pending.md", contentType: "text/markdown;charset=utf-8", size: 8 }],
		});
		const nodes = await f.t.run((ctx) => ctx.db.query("files_nodes").collect());
		const real_id_of = (path: string) => nodes.find((node) => node.path === path)!._id as string;
		await f.post("files/delete", { paths: ["/notes/gone.md"], requestId: "gone" });

		const local = await sync_fixture();
		local.remote.root.restricted = true;
		const d = local.add("root", "d");
		const team = local.add("root", "team");
		const fakeIds: Record<string, string> = {
			"/notes": local.remote.root.nodeId,
			"/notes/a.md": local.add("root", "a.md", "a one\n"),
			"/notes/d": d,
			"/notes/d/b.md": local.add(d, "b.md", "b one\n"),
			"/notes/d.md": local.add("root", "d.md", "d one\n"),
			"/notes/empty.md": local.add("root", "empty.md", ""),
			"/notes/gone.md": local.add("root", "gone.md", "gone\n"),
			"/notes/pending.md": local.add("root", "pending.md", "not yet\n"),
			"/notes/team": team,
			"/notes/team/t.md": local.add(team, "t.md", "t one\n"),
		};
		local.change(fakeIds["/notes/pending.md"]!, { pending: true });
		local.change(fakeIds["/notes/gone.md"]!, { gone: true });

		/**
		 * Ask one server for everything. Ids become paths, and values that differ on each run become their type.
		 */
		const read_answers = async (origin: string, key: string, id_of: (path: string) => string) => {
			const plain = (value: unknown) => {
				let text = JSON.stringify(value);
				for (const path of Object.keys(fakeIds)) text = text.replaceAll(`"${id_of(path)}"`, JSON.stringify(path));
				return JSON.parse(text, (name, field: unknown) =>
					["updatedAt", "expiresAt", "contentVersion", "revision", "url"].includes(name) && field !== null
						? typeof field
						: field,
				) as unknown;
			};
			const rows: unknown[] = [];
			for (let cursor: unknown = null, isDone = false; !isDone;) {
				const page = await call(origin, key, "files/list", { path: "/notes", recursive: true, cursor });
				rows.push(...(page.items as unknown[]));
				({ cursor } = page);
				isDone = page.isDone as boolean;
			}
			const paths = [...Object.keys(fakeIds).slice(1), "/notes/nope"];
			return {
				list: plain(rows),
				stat: plain((await call(origin, key, "files/stat", { paths })).items),
				downloads: plain(
					await call(origin, key, "files/download-urls", {
						fileNodeIds: [...Object.keys(fakeIds).map(id_of), "nope"],
						savedOnly: true,
					}),
				),
				verify: Object.keys(await call(origin, key, "auth/verify")).sort(),
			};
		};
		const real = await read_answers(f.origin, f.guestKey, real_id_of);
		expect(await read_answers(local.api, "any", (path) => fakeIds[path]!)).toEqual(real);

		// The owner's key has its own download limit, so these IDs do not wait for the ones above.
		const many = { fileNodeIds: Array.from({ length: 21 }, (_, index) => `nope-${index}`), savedOnly: true };
		const clipped = await call(f.origin, f.ownerKey, "files/download-urls", many);
		expect(clipped.truncated).toBe(true);
		expect(await call(local.api, "any", "files/download-urls", many), "at most 20 IDs in one answer").toEqual(clipped);
	});
});

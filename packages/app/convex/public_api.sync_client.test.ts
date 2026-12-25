// @vitest-environment node
import { request as http_request } from "node:http";
import { R2 } from "@convex-dev/r2";
import { Workpool } from "@convex-dev/workpool";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { files_nodes_db_set_extended_scope } from "./files_sharing_db.ts";
import { quotas_db_ensure } from "./quotas.ts";
import {
	test_add_people_before_scope_job,
	test_convex,
	test_finish_file_index,
	test_mocks_fill_db_with,
	test_rename_node,
	test_run_with_flush,
} from "./setup.test.ts";
import { fixture as sync_fixture, listen } from "../scripts/press-api-sync.test-fixtures.ts";

// The other tests of `sync` use a fake server and live in `scripts/`. These run the real CLI against the real routes, so
// they need `convex-test` and live here.

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

/**
 * Serve the real routes on a local port, with the R2 objects in memory. The CLI is another process, so it needs a port.
 */
async function serve_routes(t: ReturnType<typeof test_convex>) {
	const objects = new Map<string, ArrayBuffer>();
	const downloads: string[] = [];
	const origin = await listen(async (request, response) => {
		const url = new URL(request.url!, "http://127.0.0.1");
		if (url.pathname === "/object") {
			const key = url.searchParams.get("key")!;
			downloads.push(key);
			response.end(Buffer.from(objects.get(key)!));
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk);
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
		return body === undefined ? new Response(null, { status: 404 }) : new Response(body, { status: 200 });
	});
	return { origin, downloads };
}

/**
 * The folder `/notes` in the real app. A guest reads it through Add people:
 *
 * - `a.md`, `d/b.md`, `d.md` and the empty `empty.md` are open.
 * - `team` is a restricted folder that is shared with the guest. `private` is one that is not.
 * - The job of Add people has not reached `late.md` yet, so it is a locked file.
 */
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

	await post("files/mkdir", { paths: ["/notes/d", "/notes/team", "/notes/private"] });
	const ids = {
		"a.md": await write("/notes/a.md", "a one\n"),
		"d/b.md": await write("/notes/d/b.md", "b one\n"),
		"d.md": await write("/notes/d.md", "d one\n"),
		"late.md": await write("/notes/late.md", "late one\n"),
		"team/t.md": await write("/notes/team/t.md", "t one\n"),
		"private/p.md": await write("/notes/private/p.md", "p one\n"),
	};
	await post("files/touch", { paths: ["/notes/empty.md"] });
	const nodes = await t.run((ctx) => ctx.db.query("files_nodes").collect());
	const id_of = (path: string) => nodes.find((node) => node.path === `/notes${path}`)!._id;

	await t.run(async (ctx) => {
		// Each item in a restricted folder carries the scope, the way `restrict_node` stamps it.
		for (const [folder, file] of [
			[id_of("/team"), ids["team/t.md"]],
			[id_of("/private"), ids["private/p.md"]],
		] as const) {
			await ctx.db.patch("files_nodes", folder, {
				restrictedScopeNodeId: folder,
				isRestrictedScopeRoot: true,
				parentScopeNodeId: null,
			});
			await ctx.db.patch("files_nodes", file, { restrictedScopeNodeId: folder });
		}
		await ctx.db.insert("access_control_permission_grants", {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			resourceKind: "file",
			resourceId: String(id_of("/team")),
			principalKind: "user",
			userId: guest.userId,
			permission: "content.read",
			createdAt: Date.now(),
			updatedAt: Date.now(),
		});
	});
	await test_add_people_before_scope_job(t, {
		folderId: id_of(""),
		principal: { principalKind: "user", userId: guest.userId },
		level: "read",
		reachedIds: ["/a.md", "/d", "/d/b.md", "/d.md", "/empty.md"].map(id_of),
	});
	return { t, db, asOwner, origin, downloads, ownerKey, guestKey, post, write, id_of };
}

/**
 * Call a route of the real or the fake server through its port. `serve_routes` replaces `fetch`, so use `node:http`.
 */
function call(origin: string, key: string, route: string, body: Record<string, unknown> = {}) {
	return new Promise<Record<string, unknown>>((resolve, reject) => {
		const request = http_request(
			`${origin}/api/v1/${route}`,
			{ method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" } },
			(response) => {
				let text = "";
				response.setEncoding("utf8").on("data", (part: string) => (text += part));
				response.on("end", () => resolve(JSON.parse(text) as Record<string, unknown>));
			},
		);
		request.on("error", reject).end(JSON.stringify(body));
	});
}

describe("sync with the real routes", () => {
	test("copies, follows changes and removes what the caller cannot open any more", async () => {
		const f = await notes_fixture();
		const local = await sync_fixture();
		const sync = async () => {
			f.downloads.length = 0;
			const { code, report, stderr } = await local.sync([], { T3_API_ORIGIN: f.origin, T3_API_KEY: f.guestKey });
			expect(code, stderr).toBe(0);
			return report;
		};
		const locked = { why: "locked", path: "private" };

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
		expect(first.notes).toEqual([{ why: "locked", path: "late.md" }, locked]);

		expect((await sync()).actions, "nothing changed").toEqual({});
		expect(f.downloads).toEqual([]);

		// The job of Add people reaches the locked file.
		await test_run_with_flush(f.t, (ctx) =>
			files_nodes_db_set_extended_scope(ctx, { nodeId: f.id_of("/late.md"), extended: false }),
		);
		await f.write("/notes/a.md", "a two\n");
		expect((await sync()).notes).toEqual([locked]);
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
		const moved = await test_rename_node(f.t, f.asOwner, {
			membershipId: f.db.membershipId,
			nodeId: f.id_of("/a.md"),
			path: "private/a.md",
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
		await f.t.run(async (ctx) => {
			for (const grant of await ctx.db.query("access_control_permission_grants").collect()) {
				if (grant.resourceId === String(f.id_of("")))
					await ctx.db.delete("access_control_permission_grants", grant._id);
			}
		});
		const env = { T3_API_ORIGIN: f.origin, T3_API_KEY: f.guestKey };
		const files = local.disk();
		expect((await local.sync([], env)).report.message).toContain("Nothing was changed.");
		expect(local.disk()).toEqual(files);
		await local.sync([], { ...env, SYNC_LATER_MS: String(16 * 60_000) });
		expect(local.disk()).toEqual([]);
	}, 120_000);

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
		const d = local.add("root", "d");
		const team = local.add("root", "team");
		const locked = local.add("root", "private");
		const fakeIds: Record<string, string> = {
			"/notes": local.remote.root.nodeId,
			"/notes/a.md": local.add("root", "a.md", "a one\n"),
			"/notes/d": d,
			"/notes/d/b.md": local.add(d, "b.md", "b one\n"),
			"/notes/d.md": local.add("root", "d.md", "d one\n"),
			"/notes/empty.md": local.add("root", "empty.md", ""),
			"/notes/gone.md": local.add("root", "gone.md", "gone\n"),
			"/notes/late.md": local.add("root", "late.md", "late one\n"),
			"/notes/pending.md": local.add("root", "pending.md", "not yet\n"),
			"/notes/private": locked,
			"/notes/private/p.md": local.add(locked, "p.md", "p one\n"),
			"/notes/team": team,
			"/notes/team/t.md": local.add(team, "t.md", "t one\n"),
		};
		local.change(team, { restricted: true });
		local.change(locked, { locked: true });
		local.change(fakeIds["/notes/late.md"]!, { locked: true });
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
			const paths = [...Object.keys(fakeIds).slice(1), "/notes/nope", "/notes/private/nope"];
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

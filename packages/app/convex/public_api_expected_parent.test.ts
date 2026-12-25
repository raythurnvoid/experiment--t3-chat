import { R2 } from "@convex-dev/r2";
import { Workpool } from "@convex-dev/workpool";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { quotas_db_ensure } from "./quotas.ts";
import {
	test_convex,
	test_finish_archive_jobs,
	test_finish_file_index,
	test_finish_transfer_run,
	test_mocks_fill_db_with,
	test_rename_node,
} from "./setup.test.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

/**
 * An owner, a member, and `/salaries` with one report. Only the owner can open `/salaries`.
 * The R2 objects are in memory. `on_upload` runs once, during the next upload of a file object.
 */
async function salaries_fixture() {
	const t = test_convex();
	const objects = new Map<string, ArrayBuffer>();
	const hooks: { on_upload: (() => Promise<void>) | null } = { on_upload: null };
	const url_of = (key: string) => `https://r2.test/object?key=${encodeURIComponent(key)}`;
	vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("work_expected_parent" as never);
	vi.spyOn(R2.prototype, "generateUploadUrl").mockImplementation(async (key = "") => ({ key, url: url_of(key) }));
	vi.spyOn(R2.prototype, "getUrl").mockImplementation(async (key) => url_of(key));
	vi.spyOn(R2.prototype, "syncMetadata").mockResolvedValue(undefined);
	vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
		const key = new URL(input).searchParams.get("key")!;
		if (init?.method === "PUT") {
			objects.set(key, await new Response(init.body).arrayBuffer());
			const { on_upload } = hooks;
			hooks.on_upload = null;
			await on_upload?.();
			return new Response(null, { status: 200 });
		}
		const body = objects.get(key);
		if (body === undefined) return new Response(null, { status: 404 });
		const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get("Range") ?? "");
		if (!range) return new Response(body, { status: 200 });
		const part = body.slice(Number(range[1]), Number(range[2]) + 1);
		return new Response(part, {
			status: 206,
			headers: {
				ETag: '"expected-parent"',
				"Content-Range": `bytes ${range[1]}-${Number(range[1]) + part.byteLength - 1}/${body.byteLength}`,
				"Content-Length": String(part.byteLength),
			},
		});
	});

	const { db, member } = await t.run(async (ctx) => {
		const db = await test_mocks_fill_db_with.membership(ctx, {
			userId: await ctx.db.insert("users", { clerkUserId: "clerk-expected-parent-owner" }),
		});
		const tenant = { organizationId: db.organizationId, workspaceId: db.workspaceId };
		const userId = await ctx.db.insert("users", { clerkUserId: "clerk-expected-parent-member" });
		await test_mocks_fill_db_with.plan(ctx, { userId, plan: "Pay As You Go" });
		const membershipId = await ctx.db.insert("organizations_workspaces_users", {
			...tenant,
			userId,
			active: true,
			pendingOrganizationRemoval: false,
			updatedAt: Date.now(),
			displayName: "",
			sortDisplayName: "",
		});
		await ctx.db.insert("access_control_role_assignments", {
			...tenant,
			userId,
			role: "member",
			createdAt: Date.now(),
			updatedAt: Date.now(),
		});
		await quotas_db_ensure(ctx, { quotaName: "active_api_credentials", userId, ...tenant, now: Date.now() });
		return { db, member: { userId, membershipId } };
	});

	const as_user = (userId: Id<"users">) => t.withIdentity({ issuer: "https://clerk.test", external_id: userId });
	const asOwner = as_user(db.userId);
	const create_key = async (args: {
		userId: Id<"users">;
		membershipId: Id<"organizations_workspaces_users">;
		serviceAccountId?: Id<"access_control_service_accounts">;
	}) => {
		const created = await as_user(args.userId).mutation(api.public_api.api_credential_create, {
			serviceAccountId: args.serviceAccountId ?? null,
			membershipId: args.membershipId,
			name: "Nightly report",
			scopes: ["files:list", "files:read", "files:write"],
		});
		if (created._nay) throw new Error(created._nay.message);
		return created._yay.credential;
	};
	const ownerKey = await create_key(db);

	const call = async (key: string, route: string, body: Record<string, unknown>) => {
		const response = await t.fetch(`/api/v1/${route}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		const text = await response.text();
		return { status: response.status, text };
	};
	const live_nodes = async () =>
		await t.run(async (ctx) =>
			(await ctx.db.query("files_nodes").collect()).filter((node) => node.archiveOperationId === null),
		);
	const live_paths = async () => (await live_nodes()).map((node) => node.path).sort();

	const mkdir = async (path: string) => {
		const made = await call(ownerKey, "files/mkdir", { paths: [path] });
		expect(made.status, made.text).toBe(200);
		return (JSON.parse(made.text) as { items: Array<{ nodeId: Id<"files_nodes"> }> }).items[0]!.nodeId;
	};
	const folderId = await mkdir("/salaries");
	const restricted = await asOwner.mutation(api.files_sharing.restrict_node, {
		membershipId: db.membershipId,
		nodeId: folderId,
	});
	expect(restricted._nay).toBeUndefined();
	const report = await call(ownerKey, "files/write", { path: "/salaries/report.md", content: "night one\n" });
	expect(report.status, report.text).toBe(200);
	const reportId = (JSON.parse(report.text) as { nodeId: Id<"files_nodes"> }).nodeId;
	await test_finish_file_index(t, reportId);

	const rename_folder = async () => {
		const renamed = await test_rename_node(t, asOwner, {
			membershipId: db.membershipId,
			nodeId: folderId,
			path: "salaries-2026",
		});
		expect(renamed._nay).toBeUndefined();
	};
	return {
		t,
		db,
		member,
		asOwner,
		ownerKey,
		create_key,
		call,
		live_paths,
		mkdir,
		folderId,
		reportId,
		hooks,
		rename_folder,
	};
}

type Fixture = Awaited<ReturnType<typeof salaries_fixture>>;

/**
 * The four calls that can make a missing folder, each for a new name in `/salaries`. Return the status
 * and the error code of each call.
 */
async function save_with_each_call(f: Fixture, key: string, expectedParentNodeId: string) {
	const file = { path: "/salaries/new.md", content: "night two\n", expectedParentNodeId };
	const upload = { path: "/salaries/new.pdf", contentType: "application/pdf", size: 8, expectedParentNodeId };
	const answers = {
		write: await f.call(key, "files/write", file),
		writeMany: await f.call(key, "files/write-many", { files: [file] }),
		uploadUrls: await f.call(key, "files/upload-urls", { files: [upload] }),
		mkdir: await f.call(key, "files/mkdir", { paths: ["/salaries/2026"], expectedParentNodeId }),
	};
	return Object.fromEntries(
		Object.entries(answers).map(([name, answer]) => {
			const body = JSON.parse(answer.text) as { errorCode?: string; errors?: Array<{ errorCode: string }> };
			return [name, `${answer.status} ${body.errorCode ?? body.errors?.[0]?.errorCode ?? "saved"}`];
		}),
	);
}

const REFUSED = {
	write: "409 stale_write",
	writeMany: "200 stale_write",
	uploadUrls: "409 stale_write",
	mkdir: "409 stale_write",
};

describe("expectedParentNodeId of an API key", () => {
	test("saves while the folder is at its path", async () => {
		const f = await salaries_fixture();
		expect(await save_with_each_call(f, f.ownerKey, f.folderId)).toEqual({
			write: "200 saved",
			writeMany: "200 saved",
			uploadUrls: "200 saved",
			mkdir: "200 saved",
		});
	});

	test("after a rename, every call is refused and makes no open folder", async () => {
		const f = await salaries_fixture();
		await f.rename_folder();
		const before = await f.live_paths();
		expect(await save_with_each_call(f, f.ownerKey, f.folderId)).toEqual(REFUSED);
		expect(await f.live_paths()).toEqual(before);

		// Without the ID a save by path makes the folder again, like Dropbox.
		const plain = await f.call(f.ownerKey, "files/write", { path: "/salaries/new.md", content: "night two\n" });
		expect(plain.status, plain.text).toBe(200);
		expect(await f.live_paths()).toEqual([...before, "/salaries", "/salaries/new.md"].sort());
	});

	test("after the folder goes to the Trash, every call is refused and makes no open folder", async () => {
		const f = await salaries_fixture();
		const deleted = await f.call(f.ownerKey, "files/delete", { paths: ["/salaries"], requestId: "trash" });
		expect(deleted.status, deleted.text).toBe(200);
		await test_finish_archive_jobs(f.t);
		const before = await f.live_paths();
		expect(await save_with_each_call(f, f.ownerKey, f.folderId)).toEqual(REFUSED);
		expect(await f.live_paths()).toEqual(before);
	});

	test("refuses a new open folder with the old name, also for files and folders that exist there", async () => {
		const f = await salaries_fixture();
		await f.rename_folder();
		await f.mkdir("/salaries");
		await f.mkdir("/salaries/2026");
		const existing = await f.call(f.ownerKey, "files/write", { path: "/salaries/new.md", content: "night two\n" });
		expect(existing.status, existing.text).toBe(200);
		await test_finish_file_index(f.t, (JSON.parse(existing.text) as { nodeId: Id<"files_nodes"> }).nodeId);
		const before = await f.live_paths();
		expect(await save_with_each_call(f, f.ownerKey, f.folderId)).toEqual(REFUSED);

		// The text is the same, so a skipped save would answer 200 and hide the wrong folder.
		const skipped = await f.call(f.ownerKey, "files/write", {
			path: "/salaries/new.md",
			content: "night two\n",
			skipIfUnchanged: true,
			expectedParentNodeId: f.folderId,
		});
		expect(skipped.status, skipped.text).toBe(409);
		expect(await f.live_paths()).toEqual(before);
	});

	test.each(["report.md", "new.md"])("refuses %s when the folder is renamed during the upload", async (name) => {
		const f = await salaries_fixture();
		f.hooks.on_upload = f.rename_folder;
		const saved = await f.call(f.ownerKey, "files/write", {
			path: `/salaries/${name}`,
			content: "night two\n",
			expectedParentNodeId: f.folderId,
		});
		expect(f.hooks.on_upload, "the rename ran during the upload").toBeNull();
		expect({ status: saved.status, code: JSON.parse(saved.text).errorCode }).toEqual({
			status: 409,
			code: "stale_write",
		});
		expect(await f.live_paths()).toEqual(["/salaries-2026", "/salaries-2026/report.md"]);
	});

	// The path is the same again after the move, so only the parent of the file shows the other folder.
	test("refuses an existing file that moves to a new folder with the old name during the upload", async () => {
		const f = await salaries_fixture();
		f.hooks.on_upload = async () => {
			await f.rename_folder();
			const openId = await f.mkdir("/salaries");
			vi.useFakeTimers();
			const moved = await f.asOwner.mutation(api.files_transfer.accept_input, {
				membershipId: f.db.membershipId,
				requestId: "move-report",
				kind: "move",
				sourceIds: [f.reportId],
				expectedSourceCount: 1,
				targetParentId: openId,
			});
			if (moved._nay) throw new Error(moved._nay.message);
			await test_finish_transfer_run(f.asOwner, moved._yay.runId);
			vi.useRealTimers();
		};
		const saved = await f.call(f.ownerKey, "files/write", {
			path: "/salaries/report.md",
			content: "night two\n",
			expectedParentNodeId: f.folderId,
		});
		expect(f.hooks.on_upload, "the move ran during the upload").toBeNull();
		expect(await f.live_paths()).toContain("/salaries/report.md");
		expect({ status: saved.status, code: JSON.parse(saved.text).errorCode }).toEqual({
			status: 409,
			code: "stale_write",
		});
	});

	test("a wrong folder in write-many fails alone and names its file", async () => {
		const f = await salaries_fixture();
		const openId = await f.mkdir("/open");
		const saved = await f.call(f.ownerKey, "files/write-many", {
			files: [
				{ path: "/salaries/one.md", content: "one\n", expectedParentNodeId: f.folderId },
				{ path: "/salaries/two.md", content: "two\n", expectedParentNodeId: openId },
				{ path: "/salaries/three.md", content: "three\n" },
			],
		});
		const body = JSON.parse(saved.text) as { written: Array<{ path: string }>; errors: unknown[] };
		expect(body.written.map((item) => item.path)).toEqual(["/salaries/one.md", "/salaries/three.md"]);
		expect(body.errors).toEqual([
			{ path: "/salaries/two.md", errorCode: "stale_write", message: expect.stringContaining("Not saved") },
		]);
	});

	test("every wrong ID gets the same answer", async () => {
		const f = await salaries_fixture();
		const { otherFolderId, goneId } = await f.t.run(async (ctx) => {
			const other = await test_mocks_fill_db_with.membership(ctx, {
				userId: await ctx.db.insert("users", { clerkUserId: "clerk-expected-parent-other" }),
				organizationName: "other-organization",
			});
			const { _id, _creationTime, ...folder } = (await ctx.db.get("files_nodes", f.folderId))!;
			const otherFolderId = await ctx.db.insert("files_nodes", {
				...folder,
				organizationId: other.organizationId,
				workspaceId: other.workspaceId,
			});
			const goneId = await ctx.db.insert("files_nodes", { ...folder, path: "/gone", name: "gone" });
			await ctx.db.delete("files_nodes", goneId);
			return { otherFolderId, goneId };
		});
		const answers = new Set<string>();
		for (const wrongId of [otherFolderId, goneId, f.reportId, "not an ID"]) {
			expect(await save_with_each_call(f, f.ownerKey, wrongId), wrongId).toEqual(REFUSED);
			const refused = await f.call(f.ownerKey, "files/write", {
				path: "/salaries/new.md",
				content: "x\n",
				expectedParentNodeId: wrongId,
			});
			answers.add(refused.text);
		}
		expect([...answers]).toHaveLength(1);
	});

	test("a caller who cannot write there gets the same 403 for a right and a wrong ID", async () => {
		const f = await salaries_fixture();
		const openId = await f.mkdir("/open");
		// An account that may write only in `/open`.
		const account = await f.asOwner.mutation(api.access_control.create_service_account, {
			membershipId: f.db.membershipId,
			name: "Nightly report",
		});
		if (account._nay) throw new Error(account._nay.message);
		const { serviceAccountId } = account._yay;
		const shared = await f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
			membershipId: f.db.membershipId,
			nodeId: openId,
			principal: { kind: "service_account", serviceAccountId },
			level: "write",
		});
		expect(shared._nay).toBeUndefined();
		const accountKey = await f.create_key({ ...f.db, serviceAccountId });
		const memberKey = await f.create_key(f.member);

		const denied = {
			write: "403 permission_denied",
			writeMany: "200 permission_denied",
			uploadUrls: "403 permission_denied",
			mkdir: "403 permission_denied",
		};
		for (const key of [accountKey, memberKey]) {
			for (const id of [f.folderId, openId]) {
				expect(await save_with_each_call(f, key, id)).toEqual(denied);
			}
		}
	});
});

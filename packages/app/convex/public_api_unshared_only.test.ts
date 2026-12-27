import { R2 } from "@convex-dev/r2";
import { Workpool } from "@convex-dev/workpool";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { seed_tree } from "./files_archive_runs.setup.test.ts";
import { files_archive_runs_db_delete_target } from "./files_archive_runs.ts";
import { delete_paths } from "./public_api_files_organize.ts";
import { quotas_db_ensure } from "./quotas.ts";
import {
	test_convex,
	test_db_hold_move_slot,
	test_finish_archive_jobs,
	test_finish_file_index,
	test_finish_transfer_run,
	test_mocks_fill_db_with,
	test_spy_handler,
} from "./setup.test.ts";
import * as overlay from "../server/files-pending-overlay.ts";
import { files_content_heads_db_wrap } from "../server/files-content-heads.ts";

// Scheduled steps never run on their own under fake timers. Each test drives the jobs itself.
beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

/**
 * An owner with one key, `/notes` with two files, and the empty folder `/done`. The R2 objects are in
 * memory. `on_upload` runs once, during the next upload of a file object.
 */
async function notes_fixture(args: { organizationName: "personal" | "acme" } = { organizationName: "personal" }) {
	const t = test_convex();
	const objects = new Map<string, ArrayBuffer>();
	const hooks: { on_upload: (() => Promise<unknown>) | null } = { on_upload: null };
	const url_of = (key: string) => `https://r2.test/object?key=${encodeURIComponent(key)}`;
	vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("work_unshared_only" as never);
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
		if (!range) return new Response(body, { status: 200, headers: { "Content-Length": String(body.byteLength) } });
		const part = body.slice(Number(range[1]), Number(range[2]) + 1);
		return new Response(part, {
			status: 206,
			headers: {
				ETag: '"unshared-only"',
				"Content-Range": `bytes ${range[1]}-${Number(range[1]) + part.byteLength - 1}/${body.byteLength}`,
				"Content-Length": String(part.byteLength),
			},
		});
	});

	const db = await t.run(async (ctx) => {
		const userId = await ctx.db.insert("users", { clerkUserId: "clerk-unshared-only-owner" });
		const db = await test_mocks_fill_db_with.membership(ctx, {
			userId,
			organizationName: args.organizationName,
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
	const create_key = async (serviceAccountId: Id<"access_control_service_accounts"> | null) => {
		const created = await asOwner.mutation(api.public_api.api_credential_create, {
			serviceAccountId,
			membershipId: db.membershipId,
			name: "Sync",
			scopes: ["files:list", "files:read", "files:write", "files:download", "files:read-only"],
		});
		if (created._nay) throw new Error(created._nay.message);
		return created._yay.credential;
	};
	const ownerKey = await create_key(null);

	const call = async (route: string, body: Record<string, unknown>, key = ownerKey) => {
		// Let the rate buckets fill up again.
		vi.setSystemTime(Date.now() + 60_000);
		const response = await t.fetch(`/api/v1/${route}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		const text = await response.text();
		return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
	};
	const find_node = async (path: string) =>
		await t.run(async (ctx) =>
			(await ctx.db.query("files_nodes").collect()).find(
				(node) => node.path === path && node.archiveOperationId === null,
			),
		);
	const live_paths = async () =>
		await t.run(async (ctx) =>
			(await ctx.db.query("files_nodes").collect())
				.filter((node) => node.archiveOperationId === null)
				.map((node) => node.path)
				.sort(),
		);

	const made = await call("files/mkdir", { paths: ["/notes", "/done"] });
	expect(made.status, made.text).toBe(200);
	for (const name of ["one.md", "two.md"]) {
		const saved = await call("files/write", { path: `/notes/${name}`, content: "my text\n" });
		expect(saved.status, saved.text).toBe(200);
		await test_finish_file_index(t, saved.body.nodeId as Id<"files_nodes">);
	}
	const notesId = (await find_node("/notes"))!._id;

	const set_link = async (enabled: boolean) => {
		const linked = await asOwner.mutation(api.files_share_links.set_node_share_link, {
			membershipId: db.membershipId,
			nodeId: (await find_node("/notes/two.md"))!._id,
			enabled,
		});
		expect(linked._nay).toBeUndefined();
	};
	const create_account = async () => {
		const created = await asOwner.mutation(api.access_control.create_service_account, {
			membershipId: db.membershipId,
			name: "Helper program",
		});
		if (created._nay) throw new Error(created._nay.message);
		return created._yay.serviceAccountId;
	};
	const share = async (nodeId: Id<"files_nodes">, serviceAccountId: Id<"access_control_service_accounts">) => {
		const shared = await asOwner.mutation(api.files_sharing.set_node_share_grant, {
			membershipId: db.membershipId,
			nodeId,
			principal: { kind: "service_account", serviceAccountId },
			level: "read",
		});
		expect(shared._nay).toBeUndefined();
	};
	/**
	 * Run the jobs that mark the items of a folder after a share or a restriction.
	 */
	const finish_scope_jobs = async () => {
		for (let step = 0; step < 100; step++) {
			const walk = await t.run(async (ctx) => {
				const op = await ctx.db
					.query("files_subtree_ops")
					.filter((q) => q.and(q.eq(q.field("kind"), "scope"), q.eq(q.field("status"), "running")))
					.first();
				if (!op) return null;
				return await ctx.db
					.query("files_subtree_op_walks")
					.withIndex("by_op", (q) => q.eq("opId", op._id))
					.unique();
			});
			if (!walk) return;
			await t.mutation(internal.files_subtree_ops.advance, { opId: walk.opId, step: walk.step });
		}
		throw new Error("Scope jobs did not finish");
	};
	/**
	 * Run the job of a move or a delete to its end, and return its Activity.
	 */
	const finish_job = async (jobId: unknown, onStep?: () => Promise<void>) => {
		const read = async () => (await t.run((ctx) => ctx.db.get("activities", jobId as Id<"activities">)))!;
		const { source } = await read();
		if (source.kind === "files_transfer_run") await test_finish_transfer_run(t, source.id, onStep);
		else await test_finish_archive_jobs(t);
		return await read();
	};
	return {
		t,
		db,
		asOwner,
		objects,
		hooks,
		create_key,
		call,
		find_node,
		live_paths,
		notesId,
		set_link,
		create_account,
		share,
		finish_scope_jobs,
		finish_job,
	};
}

type Fixture = Awaited<ReturnType<typeof notes_fixture>>;

async function move_into(f: Fixture, from = ["/notes/one.md"], to = "/done") {
	const sourceNodeIds = await Promise.all(from.map(async (path) => (await f.find_node(path))!._id));
	const parentNodeId = to === "/" ? "root" : (await f.find_node(to))!._id;
	return { from, to, moveIntent: { sourceNodeIds, parentNodeId, kind: "into" }, unsharedOnly: true };
}

async function delete_targets(f: Fixture, paths: string[]) {
	const answer = await f.call("files/stat", { paths });
	const items = answer.body.items as Array<{ item: { nodeId: string; revision: string | null } }>;
	return items.map(({ item }, index) => ({
		path: paths[index]!,
		nodeId: item.nodeId,
		...(item.revision ? { expectedRevision: item.revision } : {}),
	}));
}

let requestCount = 0;

/**
 * Send each of the five calls once with `unsharedOnly`. Return the status, the error code and the reason
 * of each one. Finish the jobs, so the next calls find no running job.
 */
async function send_each_call(f: Fixture) {
	const requestId = `request-${++requestCount}`;
	const name = `new-${requestCount}`;
	const answers = {
		writeNew: await f.call("files/write-many", {
			files: [{ path: `/notes/${name}.md`, content: "a new text\n" }],
			unsharedOnly: true,
		}),
		writeExisting: await f.call("files/write-many", {
			files: [{ path: "/notes/one.md", content: `a changed text ${requestId}\n` }],
			unsharedOnly: true,
		}),
		uploadUrls: await f.call("files/upload-stages", {
			files: [{ path: `/notes/${name}.pdf`, contentType: "application/pdf", size: 8 }],
			unsharedOnly: true,
		}),
		mkdir: await f.call("files/mkdir", { paths: [`/notes/${name}`], unsharedOnly: true }),
		move: await f.call("files/move", { ...(await move_into(f)), requestId }),
	};
	if (answers.move.body.jobId) {
		expect((await f.finish_job(answers.move.body.jobId)).status).toBe("succeeded");
		// Bring it back for the next calls.
		const back = await f.call("files/move", { from: ["/done/one.md"], to: "/notes", requestId: `${requestId}-back` });
		expect((await f.finish_job(back.body.jobId)).status).toBe("succeeded");
	}
	const paths = await delete_targets(f, ["/notes/one.md"]);
	const deleted = await f.call("files/delete", { paths, requestId, unsharedOnly: true });
	if (deleted.body.jobId) {
		expect((await f.finish_job(deleted.body.jobId)).status).toBe("succeeded");
		const restored = await f.call("files/restore", { paths: ["/notes/one.md"], requestId: `${requestId}-restore` });
		expect(restored.status, restored.text).toBe(200);
	}
	return Object.fromEntries(
		Object.entries({ ...answers, delete: deleted }).map(([route, answer]) => {
			type Refusal = { errorCode: string; reason?: string; message: string };
			const { errors, refused } = answer.body as { errors?: Refusal[]; refused?: Refusal[] };
			const refusal = errors?.[0] ?? refused?.[0] ?? (answer.status === 200 ? null : (answer.body as Refusal));
			if (refusal) expect(refusal.message).toMatch(/^Refused by unsharedOnly: /);
			return [route, refusal ? [answer.status, refusal.errorCode, refusal.reason].filter(Boolean).join(" ") : "done"];
		}),
	);
}

const DONE = {
	writeNew: "done",
	writeExisting: "done",
	uploadUrls: "done",
	mkdir: "done",
	move: "done",
	delete: "done",
};

function refused_by(answer: string) {
	return {
		writeNew: `200 ${answer}`,
		writeExisting: `200 ${answer}`,
		uploadUrls: `409 ${answer}`,
		mkdir: `409 ${answer}`,
		move: `409 ${answer}`,
		delete: `409 ${answer}`,
	};
}

describe("unsharedOnly", () => {
	test("every call works in a personal workspace that shares nothing", async () => {
		const f = await notes_fixture();
		expect(await send_each_call(f)).toEqual(DONE);
	});

	test("refuses an organization where other people can be invited", async () => {
		const f = await notes_fixture({ organizationName: "acme" });
		const before = await f.live_paths();
		expect(await send_each_call(f)).toEqual(refused_by("shared not_personal"));
		expect(await f.live_paths()).toEqual(before);
	});

	test("refuses while any file has a public link", async () => {
		const f = await notes_fixture();
		await f.set_link(true);
		const before = await f.live_paths();
		const uploadCount = f.objects.size;
		expect(await send_each_call(f)).toEqual(refused_by("shared public_link"));
		expect(await f.live_paths()).toEqual(before);
		expect(f.objects.size, "no text is uploaded for a refused save").toBe(uploadCount);

		await f.set_link(false);
		expect(await send_each_call(f)).toEqual(DONE);
	});

	test("refuses while a restricted folder exists, also in the Trash", async () => {
		const f = await notes_fixture();
		await f.call("files/mkdir", { paths: ["/private"] });
		const node = { membershipId: f.db.membershipId, nodeId: (await f.find_node("/private"))!._id };
		expect((await f.asOwner.mutation(api.files_sharing.restrict_node, node))._nay).toBeUndefined();
		await f.finish_scope_jobs();
		expect(await send_each_call(f)).toEqual(refused_by("shared restricted_folder"));

		const { membershipId, nodeId } = node;
		const archived = await f.asOwner.mutation(api.files_nodes.archive_nodes, { membershipId, nodeIds: [nodeId] });
		expect(archived._nay).toBeUndefined();
		await test_finish_archive_jobs(f.t);
		expect(await f.find_node("/private")).toBeNull();
		expect(await send_each_call(f), "in the Trash").toEqual(refused_by("shared restricted_folder"));

		const restored = await f.asOwner.mutation(api.files_nodes.unarchive_nodes, { membershipId, nodeIds: [nodeId] });
		expect(restored._nay).toBeUndefined();
		expect((await f.asOwner.mutation(api.files_sharing.unrestrict_node, node))._nay).toBeUndefined();
		await f.finish_scope_jobs();
		expect(await send_each_call(f)).toEqual(DONE);
	});

	test("refuses only the items of a shared folder", async () => {
		const f = await notes_fixture();
		const serviceAccountId = await f.create_account();
		await f.share(f.notesId, serviceAccountId);
		await f.finish_scope_jobs();
		expect(await send_each_call(f)).toEqual({
			writeNew: "200 shared shared_folder",
			writeExisting: "200 shared shared_folder",
			uploadUrls: "409 shared shared_folder",
			mkdir: "409 shared shared_folder",
			move: "200 shared",
			delete: "200 shared",
		});
		const elsewhere = await f.call("files/write-many", {
			files: [{ path: "/done/other.md", content: "other\n" }],
			unsharedOnly: true,
		});
		expect(elsewhere.body, elsewhere.text).toMatchObject({ written: [{ path: "/done/other.md" }], errors: [] });
		const moved = await f.call("files/move", {
			...(await move_into(f, ["/done/other.md"], "/notes")),
			requestId: "into-shared",
		});
		expect(moved, "a move into the shared folder").toMatchObject({
			status: 409,
			body: { errorCode: "shared", reason: "shared_folder", path: "/notes" },
		});

		const removed = await f.asOwner.mutation(api.files_sharing.remove_node_share_grant, {
			membershipId: f.db.membershipId,
			nodeId: f.notesId,
			principal: { kind: "service_account", serviceAccountId },
		});
		expect(removed._nay).toBeUndefined();
		await f.finish_scope_jobs();
		expect(await send_each_call(f)).toEqual(DONE);
	});

	test("asks to wait while a Move runs, and not because of an old Move", async () => {
		const f = await notes_fixture();
		await f.t.run((ctx) => test_db_hold_move_slot(ctx, f.db));
		expect(await send_each_call(f)).toEqual(refused_by("move_busy"));

		await f.t.run(async (ctx) => {
			const slot = (await ctx.db.query("files_move_workspace_slots").first())!;
			await ctx.db.delete("files_move_cohorts", slot.cohortId!);
			await ctx.db.replace("files_move_workspace_slots", slot._id, {
				organizationId: slot.organizationId,
				workspaceId: slot.workspaceId,
				cohortId: null,
			});
		});
		expect(await send_each_call(f)).toEqual(DONE);
	});

	test("asks to wait while a share still marks the items of a big folder", async () => {
		const f = await notes_fixture();
		await seed_tree(f, { name: "big", folderCount: 1, filesPerFolder: 100 });
		const serviceAccountId = await f.create_account();
		const accountKey = await f.create_key(serviceAccountId);
		await f.share((await f.find_node("/big"))!._id, serviceAccountId);

		// The job has not reached the last file, so the file itself does not show the share yet.
		expect((await f.find_node("/big/d0/f099.md"))!.extendedScopeNodeId).toBeNull();
		const save = () =>
			f.call("files/mkdir", { paths: ["/big/d0/new"], unsharedOnly: true }).then(({ status, body }) => ({
				status,
				errorCode: body.errorCode,
				reason: body.reason,
			}));
		expect(await save()).toEqual({ status: 409, errorCode: "not_ready", reason: undefined });
		await f.finish_scope_jobs();
		expect(await save()).toEqual({ status: 409, errorCode: "shared", reason: "shared_folder" });
		const seen = await f.call("files/stat", { paths: ["/big/d0/f099.md"] }, accountKey);
		expect(seen.body, "the program can read the file").toMatchObject({ items: [{ status: "found" }] });
	});

	test.each(["one.md", "new.md"])("does not save %s when a link is made during the upload", async (name) => {
		const f = await notes_fixture();
		const before = await f.live_paths();
		const revision = (await f.find_node("/notes/one.md"))!.updatedAt;
		f.hooks.on_upload = () => f.set_link(true);
		const saved = await f.call("files/write-many", {
			files: [{ path: `/notes/${name}`, content: "a secret\n" }],
			unsharedOnly: true,
		});
		expect(f.hooks.on_upload, "the link was made during the upload").toBeNull();
		expect(saved.body, saved.text).toMatchObject({
			written: [],
			errors: [{ path: `/notes/${name}`, errorCode: "shared", reason: "public_link" }],
		});
		expect(await f.live_paths()).toEqual(before);
		expect((await f.find_node("/notes/one.md"))!.updatedAt).toBe(revision);
	});

	test("protected mkdir refuses an active folder below a folder in Trash", async () => {
		const f = await notes_fixture();
		const folder = "/notes/deep";
		const made = await f.call("files/mkdir", { paths: [folder], unsharedOnly: true });
		expect(made.status, made.text).toBe(200);
		const parent = (await f.find_node(folder))!;
		const archived = await f.call("files/delete", { paths: ["/notes"], requestId: "parent" });
		expect(archived.body.isDone).toBe(false);
		expect(await f.find_node("/notes")).toBeNull();
		expect((await f.find_node(folder))!._id).toBe(parent._id);

		const path = "/notes/deep/new";
		const saved = await f.call("files/mkdir", {
			paths: [path],
			expectedParentNodeId: parent._id,
			unsharedOnly: true,
		});
		expect(saved.status, saved.text).toBe(409);
		expect(saved.body).toMatchObject({ errorCode: "not_ready" });
		expect(await f.find_node(path)).toBeNull();
	});

	test.each(["/notes", "/notes/deep"])("a fill under %s cannot publish after /notes enters Trash", async (folder) => {
		const f = await notes_fixture();
		const path = `${folder}/one.md`;
		if (folder !== "/notes") {
			const created = await f.call("files/write", { path, content: "nested\n" });
			expect(created.status, created.text).toBe(200);
		}
		const parent = (await f.find_node(folder))!;
		const before = (await f.find_node(path))!;
		const keys = new Set(f.objects.keys());
		let betweenSteps = false;
		f.hooks.on_upload = async () => {
			const archived = await f.call("files/delete", { paths: ["/notes"], requestId: "parent" });
			betweenSteps = archived.body.isDone === false && !(await f.find_node("/notes")) && !!(await f.find_node(path));
		};
		const saved = await f.call("files/write-many", {
			files: [{ path, content: "late edit\n", expectedParentNodeId: parent._id }],
			unsharedOnly: true,
		});
		expect(betweenSteps).toBe(true);
		expect(saved.body.written, "a file below a trashed folder gets no edit").toEqual([]);
		expect((await f.find_node(path))!.updatedAt).toBe(before.updatedAt);
		const uploaded = [...f.objects.keys()].filter((key) => !keys.has(key));
		expect(uploaded.length).toBeGreaterThan(0);
		await f.t.run(async (ctx) => {
			expect(await ctx.db.query("public_api_file_write_stages").first()).toBeNull();
			expect(await ctx.db.query("files_yjs_trusted_update_stages").first()).toBeNull();
			const jobs = await ctx.db.query("files_r2_object_deletion_jobs").collect();
			expect(jobs.map((job) => job.r2Key)).toEqual(expect.arrayContaining(uploaded));
		});
	});

	test("protected Move checks each original item, the parent and the destination kind even with force", async () => {
		const f = await notes_fixture();
		const before = await f.live_paths();
		const body = await move_into(f, ["/notes/one.md", "/notes/two.md"]);
		const { moveIntent } = body;
		const call = (changes: Record<string, unknown>) =>
			f.call("files/move", { ...body, requestId: "batch", force: true, ...changes });
		expect((await call({ moveIntent: undefined })).body.errorCode).toBe("update_required");
		expect((await call({ onConflict: "replace" })).body.errorCode).toBe("invalid_input");
		expect((await call({ unsharedOnly: false })).body.errorCode).toBe("invalid_input");
		expect((await call({ moveIntent: { ...moveIntent, sourceNodeIds: [] } })).body.errorCode).toBe("invalid_input");
		const mismatch = await call({ moveIntent: { ...moveIntent, sourceNodeIds: moveIntent.sourceNodeIds.slice(1) } });
		expect(mismatch.body.errorCode).toBe("invalid_input");
		expect(mismatch.body.message).toContain("one ID per source");
		const from = Array.from({ length: 101 }, (_, index) => `/notes/${index}.md`);
		const over = await call({ from, moveIntent: { ...moveIntent, sourceNodeIds: from.map((_, i) => String(i)) } });
		expect(over.body.message).toContain("Move at most 100 paths");
		const changed = [
			{ ...moveIntent, sourceNodeIds: [...moveIntent.sourceNodeIds].reverse() },
			{ ...moveIntent, parentNodeId: f.notesId },
			{ ...moveIntent, kind: "rename" },
		];
		for (const intent of changed) expect((await call({ moveIntent: intent })).body.errorCode).toBe("conflict");
		expect(await f.live_paths()).toEqual(before);
		const first = await call({});
		expect((await f.finish_job(first.body.jobId)).status).toBe("succeeded");
		expect((await call({})).body.jobId).toBe(first.body.jobId);
		for (const intent of changed) expect((await call({ moveIntent: intent })).body.errorCode).toBe("request_id_reused");
		for (const [index, path] of body.from.entries()) {
			expect((await f.find_node(path.replace("/notes/", "/done/")))!._id).toBe(moveIntent.sourceNodeIds[index]);
		}
	});

	test("a protected Move into the root and a rename inside it keep the original file", async () => {
		const f = await notes_fixture();
		const body = await move_into(f, ["/notes/one.md"], "/");
		const first = await f.call("files/move", { ...body, requestId: "root" });
		expect((await f.finish_job(first.body.jobId)).status).toBe("succeeded");
		const rename = {
			from: ["/one.md"],
			to: "/new.md",
			moveIntent: { ...body.moveIntent, kind: "rename" },
			unsharedOnly: true,
			requestId: "rename",
		};
		const moved = await f.call("files/move", rename);
		expect((await f.finish_job(moved.body.jobId)).status).toBe("succeeded");
		expect((await f.find_node("/new.md"))!._id).toBe(body.moveIntent.sourceNodeIds[0]);
	});

	test("a protected rename cannot trim the requested name", async () => {
		const f = await notes_fixture();
		const body = await move_into(f);
		const moveIntent = { ...body.moveIntent, kind: "rename" };
		const moved = await f.call("files/move", { ...body, to: "/done/new.md ", moveIntent, requestId: "trim" });
		expect(moved.body.errorCode).toBe("invalid_input");
		expect((await f.find_node("/notes/one.md"))!._id).toBe(moveIntent.sourceNodeIds[0]);
		expect(await f.find_node("/done/new.md")).toBeNull();
	});

	test("a protected rename cannot change the spelling of a free name", async () => {
		const f = await notes_fixture();
		const body = await move_into(f);
		const to = "/done/readme.md";
		const moveIntent = { ...body.moveIntent, kind: "rename" };
		const moved = await f.call("files/move", { ...body, to, moveIntent, requestId: "exact", force: true });
		expect((await f.finish_job(moved.body.jobId)).status).toBe("failed");
		expect((await f.find_node("/notes/one.md"))!._id).toBe(moveIntent.sourceNodeIds[0]);
		expect(await f.find_node("/done/README.md")).toBeNull();
		const ordinary = await f.call("files/move", { from: body.from, to, requestId: "ordinary" });
		expect((await f.finish_job(ordinary.body.jobId)).status).toBe("succeeded");
		expect((await f.find_node("/done/README.md"))!._id).toBe(moveIntent.sourceNodeIds[0]);
	});

	test("protected Move keeps a literal source and an existing literal target", async () => {
		const f = await notes_fixture();
		const original = (await f.find_node("/notes/one.md"))!;
		const literal = "/notes/readme.md";
		await f.t.run((ctx) => ctx.db.patch("files_nodes", original._id, { name: "readme.md", path: literal }));
		const body = await move_into(f, [literal]);
		const moved = await f.call("files/move", { ...body, requestId: "literal" });
		expect((await f.finish_job(moved.body.jobId)).status).toBe("failed");
		expect((await f.find_node(literal))!._id).toBe(original._id);
		const other = await move_into(f, ["/notes/two.md"], "/notes");
		const moveIntent = { ...other.moveIntent, kind: "rename" };
		const taken = await f.call("files/move", { ...other, moveIntent, to: literal, requestId: "taken" });
		expect((await f.finish_job(taken.body.jobId)).status).toBe("failed");
		expect((await f.find_node(literal))!._id).toBe(original._id);
		expect((await f.find_node("/notes/two.md"))!._id).toBe(moveIntent.sourceNodeIds[0]);
		expect(await f.find_node("/notes/README.md")).toBeNull();
	});

	test("a protected Move stops if the selected item changes names while queued", async () => {
		const f = await notes_fixture();
		const body = await move_into(f);
		const move = await f.call("files/move", { ...body, requestId: "queued" });
		const id = body.moveIntent.sourceNodeIds[0]!;
		await f.t.run((ctx) => ctx.db.patch("files_nodes", id, { name: "later.md", path: "/notes/later.md" }));
		expect(await f.finish_job(move.body.jobId)).toMatchObject({ status: "failed", errorMessage: "Source changed" });
		expect((await f.find_node("/notes/later.md"))!._id).toBe(id);
		expect(await f.find_node("/done/later.md")).toBeNull();
	});

	test.each(["before", "after"])("an older Move resumes %s publication", async (when) => {
		const f = await notes_fixture();
		const body = await move_into(f);
		const move = await f.call("files/move", { ...body, requestId: "older" });
		vi.spyOn(overlay, "files_pending_overlay_db_can_join_step").mockResolvedValue(false);
		let resumed = false;
		const result = await f.finish_job(move.body.jobId, async () => {
			if (resumed) return;
			await f.t.run(async (ctx) => {
				const cohort = await ctx.db.query("files_move_cohorts").first();
				if (!cohort || cohort.phase === "complete" || cohort.origin.kind !== "transfer") return;
				if (when === "before" ? cohort.workPhase !== "publish" : cohort.publishedAt === null) return;
				const run = (await ctx.db.get("files_transfer_runs", cohort.origin.runId))!;
				if (run.origin.kind !== "api") throw new Error("Expected an API Move");
				await ctx.db.patch("files_transfer_runs", run._id, {
					origin: { ...run.origin, moveIntentVerified: undefined },
				});
				resumed = true;
			});
		});
		expect(resumed).toBe(true);
		expect(result.status).toBe(when === "before" ? "failed" : "succeeded");
		const path = when === "before" ? "/notes/one.md" : "/done/one.md";
		expect((await f.find_node(path))!._id).toBe(body.moveIntent.sourceNodeIds[0]);
	});

	test("a Move refuses a source shared while the job was queued", async () => {
		const f = await notes_fixture();
		const before = await f.live_paths();
		const move = await f.call("files/move", { ...(await move_into(f)), requestId: "source" });
		expect(move.body.jobId).toBeTruthy();
		await f.share(f.notesId, await f.create_account());
		await f.finish_scope_jobs();
		const activity = await f.finish_job(move.body.jobId);
		expect(await f.live_paths(), "the shared source stays in place").toEqual(before);
		expect(activity.status).toBe("failed");
		expect((await f.call("files/jobs/get", { jobId: move.body.jobId })).body.refused).toMatchObject([
			{ path: "/notes/one.md", errorCode: "shared" },
		]);
	});

	test.each(["source", "destination", "child"])("a share on the %s just before Move publishes", async (item) => {
		const f = await notes_fixture();
		const account = await f.create_account();
		const before = await f.live_paths();
		const node = (await f.find_node(item === "destination" ? "/done" : "/notes/one.md"))!;
		const move = await f.call("files/move", {
			...(await move_into(f, [item === "child" ? "/notes" : "/notes/one.md"])),
			requestId: item,
		});
		expect(move.status, move.text).toBe(200);
		let shared = false;
		// Even a small Move must take a separate transaction to publish in this test.
		vi.spyOn(overlay, "files_pending_overlay_db_can_join_step").mockResolvedValue(false);
		const activity = await f.finish_job(move.body.jobId, async () => {
			const cohort = await f.t.run((ctx) => ctx.db.query("files_move_cohorts").first());
			if (shared || cohort?.workPhase !== "publish") return;
			await f.share(node._id, account);
			shared = true;
		});
		expect(shared, "the Move reached publication").toBe(true);
		expect(await f.live_paths(), "the original stays put").toEqual(before);
		expect((await f.find_node(node.path))!._id).toBe(node._id);
		expect(activity.status).toBe("failed");
	});

	test("sharing one source still lets the other Move finish", async () => {
		const f = await notes_fixture();
		const move = await f.call("files/move", {
			...(await move_into(f, ["/notes/one.md", "/notes/two.md"])),
			requestId: "two",
		});
		await f.share((await f.find_node("/notes/one.md"))!._id, await f.create_account());
		expect((await f.finish_job(move.body.jobId)).status).toBe("partial");
		expect(await f.live_paths()).toEqual(["/done", "/done/two.md", "/notes", "/notes/one.md"]);
	});

	test("a Move job stops when its workspace or its folder is shared before it is saved", async () => {
		const f = await notes_fixture();
		const serviceAccountId = await f.create_account();
		const before = await f.live_paths();
		const start = async (requestId: string) =>
			(await f.call("files/move", { ...(await move_into(f)), requestId })).body.jobId;

		const linked = await start("link");
		await f.set_link(true);
		expect(await f.finish_job(linked)).toMatchObject({
			status: "failed",
			errorMessage: expect.stringContaining("has a public link"),
		});
		await f.set_link(false);

		const shared = await start("share");
		await f.share((await f.find_node("/done"))!._id, serviceAccountId);
		await f.finish_scope_jobs();
		expect(await f.finish_job(shared)).toMatchObject({
			status: "failed",
			errorMessage: expect.stringContaining("is shared on its own"),
		});
		expect(await f.live_paths()).toEqual(before);
	});

	test("protected deletes fit the largest batch of named files", async () => {
		const f = await notes_fixture();
		await seed_tree(f, { name: "many", folderCount: 1, filesPerFolder: 200 });
		const names = (await f.live_paths()).filter((path) => path.startsWith("/many/d0/"));
		const paths = [...(await delete_targets(f, names.slice(0, 100))), ...(await delete_targets(f, names.slice(100)))];
		expect(paths).toHaveLength(200);
		const queries: number[] = [];
		test_spy_handler(delete_paths, async (handler, ctx, args) => {
			const result = await handler(ctx, args);
			queries.push((await ctx.meta.getTransactionMetrics()).databaseQueries.used);
			return result;
		});
		const result = await f.call("files/delete", { paths, requestId: "bulk", unsharedOnly: true });
		expect(result.status, result.text).toBe(200);
		expect(queries).toHaveLength(1);
		expect(queries[0]).toBeLessThan(4096);
	});

	test.each([false, true])("protected Trash leaves a nonempty folder intact (force %s)", async (force) => {
		const f = await notes_fixture();
		await seed_tree(f, { name: "many", folderCount: 1, filesPerFolder: 1 });
		const before = await f.live_paths();
		const paths = await delete_targets(f, ["/many", "/notes"]);
		const body = { paths, requestId: "keep", unsharedOnly: true, force };
		const result = await f.call("files/delete", body);
		expect(result.status, result.text).toBe(200);
		await f.finish_job(result.body.jobId);
		expect(await f.live_paths(), "no child or folder goes to Trash").toEqual(before);
		const job = await f.call("files/jobs/get", { jobId: result.body.jobId });
		expect(job.body.refused).toMatchObject([{ errorCode: "not_empty" }, { errorCode: "not_empty" }]);
		expect((await f.call("files/delete", body)).body.jobId).toBe(result.body.jobId);
	});

	test("an older protected forced job keeps the reason saved on its folder detail", async () => {
		const f = await notes_fixture();
		const paths = await delete_targets(f, ["/notes"]);
		const result = await f.call("files/delete", { paths, requestId: "older", unsharedOnly: true, force: true });
		await f.finish_job(result.body.jobId);
		// Earlier jobs saved a generic refusal on the root and the reason on its detail row.
		await f.t.run(async (ctx) => {
			const run = (await ctx.db.query("files_archive_runs").unique())!;
			const refusal = { name: null, message: "Some items could not be moved to Trash. See the job results." };
			await ctx.db.patch("files_archive_runs", run._id, { refusedItems: [{ nodeId: f.notesId, refusal }] });
		});
		const job = await f.call("files/jobs/get", { jobId: result.body.jobId });
		expect(job.body.refused).toMatchObject([{ path: "/notes", errorCode: "not_empty" }]);
	});

	test("a first child before the queued stamp keeps the folder online", async () => {
		const f = await notes_fixture();
		await seed_tree(f, { name: "many", folderCount: 11, filesPerFolder: 0 });
		const names = Array.from({ length: 11 }, (_, i) => `/many/d${i}`);
		const paths = (await delete_targets(f, names)).map((item) => ({ ...item, emptyOnly: true }));
		const body = { paths, requestId: "empty", unsharedOnly: true };
		const result = await f.call("files/delete", body);
		expect(result.body, result.text).toMatchObject({ isDone: false });
		const remaining = (await f.live_paths()).filter((path) => names.includes(path));
		expect(remaining).toHaveLength(1);
		const path = remaining[0] + "/late.md";
		const added = await f.call("files/write", { path, content: "late" });
		expect(added.status, added.text).toBe(200);
		await f.finish_job(result.body.jobId);
		expect((await f.find_node(path))?._id).toBe(added.body.nodeId);
		expect((await f.find_node(remaining[0]!))?._id).toBe(paths.find((item) => item.path === remaining[0])!.nodeId);
		expect((await f.call("files/delete", body)).body.jobId).toBe(result.body.jobId);
		const job = await f.call("files/jobs/get", { jobId: result.body.jobId });
		expect(job.body.refused).toMatchObject([{ path: remaining[0], errorCode: "not_empty" }]);
	});

	test("a pending upload is enough to keep its folder out of protected Trash", async () => {
		const f = await notes_fixture();
		const path = "/done/pending.pdf";
		const upload = await f.call("files/upload-urls", { files: [{ path, contentType: "application/pdf", size: 8 }] });
		expect(upload.status, upload.text).toBe(200);
		const child = (await f.find_node(path))!;
		const paths = await delete_targets(f, ["/done"]);
		const result = await f.call("files/delete", { paths, requestId: "pending", unsharedOnly: true });
		await f.finish_job(result.body.jobId);
		expect((await f.find_node(path))?._id).toBe(child._id);
		expect((await f.find_node("/done"))?._id).toBe(paths[0]!.nodeId);
	});

	test("a Move holding the only child stops the queued folder stamp", async () => {
		const f = await notes_fixture();
		await seed_tree(f, { name: "many", folderCount: 11, filesPerFolder: 0 });
		const names = Array.from({ length: 11 }, (_, i) => `/many/d${i}`);
		const paths = await delete_targets(f, names);
		const result = await f.call("files/delete", { paths, requestId: "hold", unsharedOnly: true });
		const remaining = (await f.live_paths()).filter((path) => names.includes(path));
		expect(remaining).toHaveLength(1);
		const parent = (await f.find_node(remaining[0]!))!;
		const path = parent.path + "/late.md";
		expect((await f.call("files/write", { path, content: "late" })).status).toBe(200);
		const child = (await f.find_node(path))!;
		const walk = await f.t.run(async (ctx) => {
			const moveCohortId = await test_db_hold_move_slot(ctx, f.db);
			await ctx.db.patch("files_nodes", child._id, { moveCohortId });
			return (await ctx.db.query("files_subtree_op_walks").unique())!;
		});
		await f.t.mutation(internal.files_subtree_ops.advance, { opId: walk.opId, step: walk.step });
		await f.t.run(async (ctx) => {
			expect((await ctx.db.get("files_nodes", parent._id))?.archiveOperationId).toBeNull();
			expect(await ctx.db.query("files_move_waiters").collect()).toHaveLength(1);
			const slot = (await ctx.db.query("files_move_workspace_slots").unique())!;
			await ctx.db.patch("files_nodes", child._id, { moveCohortId: undefined });
			await ctx.db.delete("files_move_cohorts", slot.cohortId!);
			await ctx.db.replace("files_move_workspace_slots", slot._id, {
				organizationId: slot.organizationId,
				workspaceId: slot.workspaceId,
				cohortId: null,
			});
		});
		await f.finish_job(result.body.jobId);
		expect((await f.find_node(path))?._id).toBe(child._id);
		expect((await f.find_node(parent.path))?._id).toBe(parent._id);
	});

	test.each(["pinned", "unpinned"])(
		"a forced legacy Archive cannot stamp queued children of a %s folder",
		async (mode) => {
			const f = await notes_fixture();
			await seed_tree(f, { name: "many", folderCount: 1, filesPerFolder: 100 });
			const root = (await f.find_node("/many"))!;
			// A previous version already queued children for this root.
			const body = { paths: ["/many"], requestId: "old-force", force: true };
			const removed = await f.call("files/delete", body);
			expect(removed.body, removed.text).toMatchObject({ isDone: false });
			const before = await f.live_paths();
			await f.t.run(async (ctx) => {
				const run = (await ctx.db.query("files_archive_runs").unique())!;
				const target = await files_archive_runs_db_delete_target(ctx, root);
				const deleteTargets = mode === "pinned" ? { [root._id]: target! } : undefined;
				await ctx.db.patch("files_archive_runs", run._id, { unsharedOnly: true, deleteTargets });
			});
			await f.finish_job(removed.body.jobId);
			expect(await f.live_paths(), "a protected job leaves all queued children alone").toEqual(before);
		},
	);

	test("protected deletes require the synced target before archiving any path", async () => {
		const f = await notes_fixture();
		const path = "/notes/one.md";
		const paths = await delete_targets(f, ["/done", path]);
		const [folder, file] = paths;
		const remove = (targets: unknown[]) =>
			f.call("files/delete", { paths: targets, unsharedOnly: true, requestId: "original" });
		expect((await remove([path])).body).toMatchObject({ errorCode: "update_required" });
		expect((await remove([folder, { path, nodeId: file!.nodeId }])).body.errorCode).toBe("update_required");
		expect((await remove([{ ...folder, nodeId: file!.nodeId }])).body.errorCode).toBe("conflict");
		expect((await remove([{ ...folder, expectedRevision: "wrong" }])).body.errorCode).toBe("conflict");
		expect((await remove([folder, { ...file, nodeId: folder!.nodeId }])).body.errorCode).toBe("conflict");
		const changed = await f.call("files/write", { path, content: "newer" });
		expect(changed.status, changed.text).toBe(200);
		expect((await remove(paths)).body.errorCode).toBe("conflict");
		expect(await f.find_node(path)).not.toBeNull();
		expect(await f.find_node("/done")).not.toBeNull();
		expect(await f.t.run((ctx) => ctx.db.query("files_archive_runs").collect())).toHaveLength(0);
		const fresh = await delete_targets(f, ["/done", path]);
		const removed = await remove(fresh);
		expect(removed.body.jobId, removed.text).toBeTruthy();
		await f.finish_job(removed.body.jobId);
		expect(await f.find_node(path)).toBeNull();
		expect(await f.find_node("/done")).toBeNull();
		expect((await remove(fresh)).body.jobId).toBe(removed.body.jobId);
		expect((await remove(paths)).body.errorCode).toBe("request_id_reused");
	});

	test.each(["unchanged", "edited", "replaced"])("delete after a move checks the original file (%s)", async (mode) => {
		const f = await notes_fixture();
		const revisionPath = "/notes/one.md";
		const path = "/done/one.md";
		const [original] = await delete_targets(f, [revisionPath]);
		const moved = await f.call("files/move", { from: [revisionPath], to: "/done", requestId: "move" });
		await f.finish_job(moved.body.jobId);
		expect((await f.find_node(path))?._id).toBe(original!.nodeId);
		expect((await f.call("files/write", { path: revisionPath, content: "other file" })).status).toBe(200);
		const other = (await f.find_node(revisionPath))!;
		if (mode === "replaced") {
			const removed = await f.call("files/delete", { paths: [path], requestId: "ordinary" });
			await f.finish_job(removed.body.jobId);
		}
		if (mode !== "unchanged") {
			expect((await f.call("files/write", { path, content: "changed" })).status).toBe(200);
		}
		const current = (await f.find_node(path))!;
		const remove = (prior: string) =>
			f.call("files/delete", {
				paths: [{ ...original, path, revisionPath: prior }],
				unsharedOnly: true,
				requestId: "protected",
			});
		if (mode === "unchanged") expect((await remove("/wrong")).body.errorCode).toBe("conflict");
		const result = await remove(revisionPath);
		if (mode === "unchanged") {
			expect(result.body.jobId, result.text).toBeTruthy();
			await f.finish_job(result.body.jobId);
			expect(await f.find_node(path)).toBeNull();
			expect((await remove(revisionPath)).body.jobId).toBe(result.body.jobId);
			expect((await remove("/wrong")).body.errorCode).toBe("request_id_reused");
		} else {
			expect(result.body.errorCode, "the original path cannot authorize new content or a different file").toBe(
				"conflict",
			);
			expect((await f.find_node(path))?._id).toBe(current._id);
		}
		expect((await f.find_node(revisionPath))?._id).toBe(other._id);
	});

	test("a replacement under the old path cannot take its place in a delete", async () => {
		const f = await notes_fixture();
		const path = "/notes/one.md";
		const paths = await delete_targets(f, [path]);
		const removed = await f.call("files/delete", { paths: [path], requestId: "ordinary" });
		await f.finish_job(removed.body.jobId);
		expect((await f.call("files/write", { path, content: "other" })).status).toBe(200);
		const other = (await f.find_node(path))!._id;
		expect(other).not.toBe(paths[0]!.nodeId);
		const result = await f.call("files/delete", { paths, requestId: "protected", unsharedOnly: true });
		expect(result.body.errorCode).toBe("conflict");
		expect((await f.find_node(path))?._id).toBe(other);
	});

	test.each(["new revision", "legacy job", "move and edit"])(
		"a partial Archive keeps the last named file after a %s",
		async (mode) => {
			const f = await notes_fixture();
			await seed_tree(f, { name: "many", folderCount: 1, filesPerFolder: 11 });
			const original = (await f.live_paths()).filter((path) => path.startsWith("/many/d0/"));
			const pins = await delete_targets(f, original);
			if (mode === "move and edit") {
				const moved = await f.call("files/move", { from: ["/many/d0"], to: "/done", requestId: "parent" });
				await f.finish_job(moved.body.jobId);
			}
			const paths =
				mode === "move and edit"
					? pins.map((item) => ({ ...item, revisionPath: item.path, path: item.path.replace("/many/", "/done/") }))
					: pins;
			const names = paths.map((item) => item.path);
			const body = { paths, requestId: "partial", unsharedOnly: true };
			const removed = await f.call("files/delete", body);
			expect(removed.body, removed.text).toMatchObject({ isDone: false });
			const remaining = (await f.live_paths()).filter((path) => names.includes(path));
			expect(remaining).toHaveLength(1);
			const last = (await f.find_node(remaining[0]!))!;
			await f.t.run(async (ctx) => {
				if (mode === "legacy job") {
					const run = (await ctx.db.query("files_archive_runs").unique())!;
					await ctx.db.patch("files_archive_runs", run._id, { deleteTargets: undefined });
				} else {
					const { db } = files_content_heads_db_wrap(ctx);
					await db.patch("files_nodes", last._id, {
						contentType: last.contentType === "text/plain" ? "text/markdown" : "text/plain",
					});
				}
			});
			if (mode === "new revision") expect(await delete_targets(f, remaining)).not.toEqual(paths.slice(-1));
			await f.finish_job(removed.body.jobId);
			expect((await f.find_node(last.path))?._id, "do not stamp a changed or unpinned file").toBe(last._id);
			expect((await f.call("files/delete", body)).body.jobId).toBe(removed.body.jobId);
		},
	);

	test("a link between archive steps keeps the remaining named items out of Trash", async () => {
		const f = await notes_fixture();
		await seed_tree(f, { name: "many", folderCount: 1, filesPerFolder: 16 });
		const paths = (await f.live_paths()).filter((path) => path.startsWith("/many/d0/"));
		const body = { paths: await delete_targets(f, paths), requestId: "archive-batch", unsharedOnly: true };
		const deleted = await f.call("files/delete", body);
		expect(deleted.body, deleted.text).toMatchObject({ isDone: false });
		const remaining = (await f.live_paths()).filter((path) => paths.includes(path));
		expect(remaining.length).toBeGreaterThan(0);
		expect(remaining.length).toBeLessThan(paths.length);
		await f.set_link(true);
		const activity = await f.finish_job(deleted.body.jobId);
		expect(
			(await f.live_paths()).filter((path) => paths.includes(path)),
			"no further named item enters Trash after sharing",
		).toEqual(remaining);
		expect(activity.status).toBe("partial");
		const job = await f.call("files/jobs/get", { jobId: deleted.body.jobId });
		expect(job.body.refused).toMatchObject(remaining.map((path) => ({ path, errorCode: "shared" })));
		expect((await f.call("files/delete", body)).body.jobId).toBe(deleted.body.jobId);
	});

	test("Archive explains a new lock on the parent of a remaining file", async () => {
		const f = await notes_fixture();
		await seed_tree(f, { name: "many", folderCount: 1, filesPerFolder: 11 });
		const paths = (await f.live_paths()).filter((path) => path.startsWith("/many/d0/"));
		const removed = await f.call("files/delete", {
			paths: await delete_targets(f, paths),
			requestId: "parent",
			unsharedOnly: true,
		});
		const locked = await f.asOwner.mutation(api.files_nodes.read_only_set, {
			membershipId: f.db.membershipId,
			nodeId: (await f.find_node("/many/d0"))!._id,
			readOnly: true,
		});
		expect(locked._nay).toBeUndefined();
		await f.finish_job(removed.body.jobId);
		const job = await f.call("files/jobs/get", { jobId: removed.body.jobId });
		expect(job.body.refused).toMatchObject([{ message: expect.stringContaining("folder"), errorCode: "read_only" }]);
	});

	test.each([false, true])("Archive keeps a separately shared child in place (force %s)", async (force) => {
		const f = await notes_fixture();
		const child = (await f.find_node("/notes/one.md"))!;
		await f.share(child._id, await f.create_account());
		const paths = await delete_targets(f, ["/notes"]);
		const removed = await f.call("files/delete", { paths, requestId: "folder", unsharedOnly: true, force });
		expect(removed.status, removed.text).toBe(200);
		const activity = await f.finish_job(removed.body.jobId);
		expect((await f.find_node(child.path))?._id, "the shared child stays active").toBe(child._id);
		expect((await f.find_node("/notes"))?._id).toBe(f.notesId);
		expect(activity.status).toBe("failed");
		const job = await f.call("files/jobs/get", { jobId: removed.body.jobId });
		expect(job.body.refused).toMatchObject([{ path: "/notes", errorCode: "shared" }]);
	});

	test.each([
		[false, false],
		[true, false],
		[false, true],
		[true, true],
	])("Archive checks current access during Move (force %s, restricted %s)", async (force, restricted) => {
		const f = await notes_fixture();
		const grant = {
			membershipId: f.db.membershipId,
			serviceAccountId: await f.create_account(),
			resource: { kind: "workspace" as const },
		};
		const granted = await f.asOwner.mutation(api.access_control.set_service_account_grant, {
			...grant,
			level: "manage",
		});
		expect(granted._nay).toBeUndefined();
		const key = await f.create_key(grant.serviceAccountId);
		await f.share((await f.find_node("/notes/one.md"))!._id, await f.create_account());
		const paths = await delete_targets(f, ["/notes"]);
		const deleted = await f.call("files/delete", { paths, requestId: "folder", unsharedOnly: true, force }, key);
		expect(deleted.body.refused).toMatchObject([{ path: "/notes", errorCode: "shared" }]);
		const jobId = deleted.body.jobId;
		await f.finish_job(jobId);

		if (restricted) {
			const folder = { membershipId: f.db.membershipId, nodeId: (await f.find_node("/done"))!._id };
			expect((await f.asOwner.mutation(api.files_sharing.restrict_node, folder))._nay).toBeUndefined();
			await f.finish_scope_jobs();
		}
		const mover = await f.asOwner.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: f.db.membershipId,
			name: "Mover",
			scopes: ["files:list", "files:read", "files:write", "files:permissions"],
		});
		if (mover._nay) throw new Error(mover._nay.message);
		const to = restricted ? "/done" : "/renamed";
		const path = restricted ? "/done/notes" : to;
		const moved = await f.call("files/move", { from: ["/notes"], to, requestId: "rename" }, mover._yay.credential);
		const denied = [{ path: null, errorCode: "permission_denied", message: "Permission denied" }];
		let published = false;
		const result = await f.finish_job(moved.body.jobId, async () => {
			if (published) return;
			const cohort = await f.t.run((ctx) => ctx.db.query("files_move_cohorts").first());
			if (!cohort || cohort.publishedAt === null) return;
			expect((await f.find_node("/notes"))!._id).toBe(f.notesId);
			const visible = await f.asOwner.query(api.files_tree.get_file_node_for_membership, {
				membershipId: f.db.membershipId,
				fileNodeId: f.notesId,
			});
			expect(visible?.path).toBe(path);
			const job = await f.call("files/jobs/get", { jobId }, key);
			expect(job.body.refused, "published path and access before repair").toMatchObject(
				restricted ? denied : [{ path, errorCode: "shared" }],
			);
			published = true;
		});
		expect(published).toBe(true);
		expect(result.status).toBe("succeeded");
		expect((await f.find_node(path))!._id).toBe(f.notesId);
		const renamed = await f.call("files/jobs/get", { jobId }, key);
		expect(renamed.body.refused).toMatchObject(restricted ? denied : [{ path, errorCode: "shared" }]);

		const removed = await f.asOwner.mutation(api.access_control.remove_service_account_grant, grant);
		expect(removed._nay).toBeUndefined();
		const hidden = await f.call("files/jobs/get", { jobId }, key);
		expect(hidden.body.refused).toEqual(denied);
	});

	test("Archive finishes the children of committed roots and leaves the next folder alone", async () => {
		const f = await notes_fixture();
		await seed_tree(f, { name: "many", folderCount: 11, filesPerFolder: 1 });
		const paths = Array.from({ length: 11 }, (_, i) => `/many/d${i}`);
		// Simulate roots already committed before the protected folder rule changed.
		const removed = await f.call("files/delete", { paths, requestId: "folders" });
		await f.t.run(async (ctx) => {
			const run = (await ctx.db.query("files_archive_runs").unique())!;
			await ctx.db.patch("files_archive_runs", run._id, { unsharedOnly: true });
		});
		const remaining = (await f.live_paths()).filter((path) => paths.includes(path));
		expect(remaining).toHaveLength(1);
		await f.set_link(true);
		const activity = await f.finish_job(removed.body.jobId);
		expect((await f.live_paths()).filter((path) => path.startsWith("/many/"))).toEqual([
			remaining[0],
			`${remaining[0]}/f000.md`,
		]);
		expect(activity).toMatchObject({ status: "partial", progress: { completed: 20, blocked: 1 } });
	});

	test("a delete job stops when a link is made before it has checked its items", async () => {
		const f = await notes_fixture();
		await seed_tree(f, { name: "big", folderCount: 1, filesPerFolder: 200 });
		// A forced delete checks each item at the step that deletes it.
		const deleted = await f.call("files/delete", {
			paths: await delete_targets(f, (await f.live_paths()).filter((path) => path.startsWith("/big/d0/")).slice(0, 40)),
			requestId: "big",
			force: true,
			unsharedOnly: true,
		});
		expect(deleted.body, deleted.text).toMatchObject({ isDone: false });
		await f.set_link(true);
		expect(await f.finish_job(deleted.body.jobId)).toMatchObject({
			errorMessage: expect.stringContaining("has a public link"),
		});
		expect(await f.find_node("/big")).not.toBeNull();
	});

	test("a retry of a finished move or delete gets its answer, and needs the same option", async () => {
		const f = await notes_fixture();
		for (const [route, request] of [
			["files/move", { ...(await move_into(f)), requestId: "retry" }],
			["files/delete", { paths: ["/done/one.md"], requestId: "retry" }],
		] as const) {
			const body =
				route === "files/delete" ? { ...request, paths: await delete_targets(f, [...request.paths]) } : request;
			const first = await f.call(route, { ...body, unsharedOnly: true });
			expect(first.status, first.text).toBe(200);
			await f.finish_job(first.body.jobId);
			// The first answer was lost, and a link was made after the job. The change is already saved.
			await f.set_link(true);
			expect((await f.call(route, { ...body, unsharedOnly: true })).body).toMatchObject({ jobId: first.body.jobId });
			expect((await f.call(route, { ...body, unsharedOnly: false })).body).toMatchObject({
				errorCode: "request_id_reused",
			});
			await f.set_link(false);
		}
	});

	test("a copy does not take the option", async () => {
		const f = await notes_fixture();
		const copied = await f.call("files/copy", {
			from: ["/notes/one.md"],
			to: "/done",
			requestId: "copy",
			unsharedOnly: true,
		});
		expect(copied).toMatchObject({ status: 400, body: { errorCode: "invalid_input" } });
	});

	test("only a two-way key gets the saved revision and its path together", async () => {
		const f = await notes_fixture();
		const path = "/notes/one.md";
		const [target] = await delete_targets(f, [path]);
		const body = { fileNodeIds: [target!.nodeId], savedOnly: true, includeRevision: true };
		const signed = await f.call("files/download-urls", body);
		expect(signed.body.items).toMatchObject([{ revision: target!.expectedRevision, revisionPath: path }]);
		for (const scope of ["files:write", "files:list"] as const) {
			const key = await f.asOwner.mutation(api.public_api.api_credential_create, {
				serviceAccountId: null,
				membershipId: f.db.membershipId,
				name: "Partial access",
				scopes: ["files:download", scope],
			});
			if (key._nay) throw new Error(key._nay.message);
			const result = await f.call("files/download-urls", body, key._yay.credential);
			expect(result.body.items).toMatchObject([{ fileNodeId: target!.nodeId }]);
			const [item] = result.body.items as unknown[];
			expect(item).not.toHaveProperty("revision");
			expect(item).not.toHaveProperty("revisionPath");
		}
	});

	// Use a real signed-download route and fetch the returned object from the in-memory bucket.
	async function download(f: Fixture, nodeId: string, key?: string) {
		const response = await f.call("files/download-urls", { fileNodeIds: [nodeId] }, key);
		expect(response.status, response.text).toBe(200);
		const [item] = response.body.items as { url: string }[];
		return await (await fetch(item!.url)).text();
	}

	async function stage_upload(f: Fixture, path: string, text = "next pdf") {
		const response = await f.call("files/upload-stages", {
			files: [{ path, contentType: "application/pdf", size: text.length }],
			unsharedOnly: true,
			skipProcessing: true,
		});
		expect(response.status, response.text).toBe(200);
		const [target] = response.body.stages as {
			stageId: Id<"files_r2_assets">;
			uploadUrl: string;
			headers: Record<string, string>;
		}[];
		const { stageId, uploadUrl, headers } = target!;
		expect(headers["If-None-Match"]).toBe("*");
		const r2Key = new URL(uploadUrl).searchParams.get("key")!;
		expect(r2Key).not.toContain(path.split("/").at(-1));
		return {
			stageId,
			r2Key,
			put: () => fetch(uploadUrl, { method: "PUT", headers, body: text }),
			event: () =>
				f.t.mutation(internal.r2.process_uploaded_asset_event, {
					assetId: stageId,
					r2Key,
					size: text.length,
					eventId: "private-event",
				}),
			finish: (key?: string) => f.call("files/upload-stages", { stageId, unsharedOnly: true }, key),
		};
	}

	test("a shared folder never shows the staged name or grants a download", async () => {
		const f = await notes_fixture();
		const serviceAccountId = await f.create_account();
		const accountKey = await f.create_key(serviceAccountId);
		const path = "/notes/scan.pdf";
		const stage = await stage_upload(f, path);
		expect(await f.live_paths()).not.toContain(path);
		await f.share(f.notesId, serviceAccountId);
		await f.finish_scope_jobs();
		await stage.put();
		await stage.event();
		for (const key of [accountKey, undefined]) {
			const seen = await f.call("files/stat", { paths: [path] }, key);
			expect(seen.body).toMatchObject({ items: [{ status: "missing" }] });
			const denied = await f.call("files/download-urls", { fileNodeIds: [stage.stageId] }, key);
			expect(denied.body).toMatchObject({ items: [], errors: [{ errorCode: "not_found" }] });
			expect(denied.text).not.toContain("https://r2.test/");
		}
		expect(await stage.finish()).toMatchObject({ status: 409, body: { errorCode: "shared" } });
		await stage.event();
		expect(await stage.finish()).toMatchObject({ status: 409, body: { errorCode: "stale_write" } });
		expect(await f.live_paths()).not.toContain(path);
		const asset = await f.t.run((ctx) => ctx.db.get("files_r2_assets", stage.stageId));
		expect(asset?.r2Key).toBeUndefined();
		expect(asset?.storedFileBytes).toBeUndefined();
	});

	test("only the original key can publish once, even when events arrive first and last", async () => {
		const f = await notes_fixture();
		const path = "/notes/scan.pdf";
		const stage = await stage_upload(f, path);
		expect(await stage.finish()).toMatchObject({ status: 409, body: { errorCode: "not_ready" } });
		await stage.put();
		await stage.event();
		await stage.event();
		expect(await stage.finish(await f.create_key(null))).toMatchObject({ status: 409 });
		expect(await f.live_paths()).not.toContain(path);
		const published = await stage.finish();
		expect(published.status, published.text).toBe(200);
		const node = (await f.find_node(path))!;
		expect(published.body).toMatchObject({ published: { path, nodeId: node._id, revision: expect.any(String) } });
		expect(await download(f, node._id)).toBe("next pdf");
		await stage.event();
		expect(await stage.finish()).toMatchObject({ status: 409, body: { errorCode: "stale_write" } });
		expect((await f.find_node(path))!._id).toBe(node._id);
		expect(await f.t.run((ctx) => ctx.db.get("files_r2_assets", stage.stageId))).toMatchObject({ r2Key: stage.r2Key });
	});

	test("a refused replacement keeps the old file and its bytes for the new reader", async () => {
		const f = await notes_fixture();
		const path = "/notes/scan.pdf";
		const first = await stage_upload(f, path, "old pdf");
		await first.put();
		expect((await first.finish()).status).toBe(200);
		const old = (await f.find_node(path))!;
		const stage = await stage_upload(f, path);
		expect((await f.find_node(path))!._id).toBe(old._id);
		await stage.put();
		const account = await f.create_account();
		const key = await f.create_key(account);
		await f.share(f.notesId, account);
		await f.finish_scope_jobs();
		expect(await stage.finish()).toMatchObject({ status: 409, body: { errorCode: "shared" } });
		await stage.event();
		expect((await f.find_node(path))!._id).toBe(old._id);
		expect(await download(f, old._id, key)).toBe("old pdf");
	});

	test("a second protected replace cannot overwrite the first one's new version", async () => {
		const f = await notes_fixture();
		const path = "/notes/one.md";
		const stage = await stage_upload(f, path);
		const winner = await stage_upload(f, path, "wins");
		await stage.put();
		await winner.put();
		expect((await winner.finish()).status).toBe(200);
		expect(await stage.finish()).toMatchObject({ status: 409, body: { errorCode: "stale_write" } });
		expect(await download(f, (await f.find_node(path))!._id)).toBe("wins");
	});

	test("expired private bytes get a deletion job and no folder", async () => {
		const f = await notes_fixture();
		const stage = await stage_upload(f, "/notes/new/scan.pdf");
		await stage.put();
		vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
		expect(await stage.finish()).toMatchObject({ status: 409, body: { errorCode: "stale_write" } });
		await f.t.mutation(internal.r2.cleanup_expired_unfinalized_assets, { _test_disableReschedule: true });
		await f.t.run(async (ctx) => {
			expect(await ctx.db.get("files_r2_assets", stage.stageId)).toBeNull();
			const jobs = await ctx.db.query("files_r2_object_deletion_jobs").collect();
			expect(jobs.map((job) => job.r2Key)).toContain(stage.r2Key);
		});
		await stage.event();
		expect(await f.live_paths()).not.toContain("/notes/new");
	});

	test("old protected clients fail before minting while ordinary uploads still get a node", async () => {
		const f = await notes_fixture();
		const path = "/notes/scan.pdf";
		const files = [{ path, contentType: "application/pdf", size: 8 }];
		const before = await f.t.run((ctx) => ctx.db.query("files_r2_assets").collect());
		expect(await f.call("files/upload-urls", { files, unsharedOnly: true })).toMatchObject({
			status: 409,
			body: { errorCode: "conflict" },
		});
		expect(await f.call("files/upload-stages", { files })).toMatchObject({ status: 400 });
		expect(await f.t.run((ctx) => ctx.db.query("files_r2_assets").collect())).toEqual(before);
		expect(await f.live_paths()).not.toContain(path);
		const direct = await f.call("files/upload-urls", { files });
		expect(direct.status, direct.text).toBe(200);
		expect(direct.body).toMatchObject({
			files: [{ nodeId: (await f.find_node(path))!._id, uploadUrl: expect.any(String) }],
		});
	});
});

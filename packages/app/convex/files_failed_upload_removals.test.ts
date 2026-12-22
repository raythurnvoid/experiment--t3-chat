import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { data_deletion_db_request } from "./data_deletion_requests.ts";
import { read_pending_update_row, upsert_file_pending_move_for_test } from "./files_pending_updates.setup.test.ts";
import { fixture, mock_share_storage, type Fixture } from "./files_share_links.setup.test.ts";
import {
	test_db_get_overlay_job,
	test_db_hold_move_slot,
	test_finish_file_index,
	test_mocks_fill_db_with,
	test_save_file_pending_update,
} from "./setup.test.ts";

beforeEach(mock_share_storage);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function upload(f: Fixture, filename: string) {
	const { organizationId, workspaceId, membershipId } = f.db;
	const result = await f.asOwner.mutation(api.files_nodes.create_upload_node, {
		membershipId,
		parentId: "root",
		filename,
		contentType: "application/pdf",
		size: 12,
	});
	if (result._nay) throw new Error(result._nay.message);
	const { nodeId, assetId } = result._yay;
	return { organizationId, workspaceId, nodeId, assetId };
}

// Pause after removal, with the old fields and proposals still present.
function remove(f: Fixture, file: Awaited<ReturnType<typeof upload>>) {
	return f.t.run(async (ctx) => {
		await ctx.db.delete("files_nodes", file.nodeId);
		await ctx.db.delete("files_r2_assets", file.assetId);
		return await ctx.db.insert("files_failed_upload_removals", file);
	});
}

async function indexed(f: Fixture, filename: string) {
	const file = await upload(f, filename);
	const saved = await f.asOwner.mutation(api.files_metadata.set_entries, {
		membershipId: f.db.membershipId,
		fileNodeId: file.nodeId,
		metadataYaml: "status: waiting",
	});
	expect(saved._nay).toBeUndefined();
	await test_finish_file_index(f.t, file.nodeId);
	return file;
}

function tree(f: Fixture, cursor: string | null = null, actor = f.asOwner, membershipId = f.db.membershipId) {
	return actor.query(api.files_tree.list_tree_children_sorted, {
		membershipId,
		parentId: "root",
		kind: "file",
		stream: "normal",
		sort: [{ field: "metadata.status", direction: "asc" }],
		filter: null,
		namePrefix: null,
		segment: "value",
		restricted: false,
		paginationOpts: { cursor, numItems: 1 },
	});
}

async function seek(
	f: Fixture,
	{
		lastKey = null,
		userId = f.db.userId,
		phase = 0,
		order = "asc",
	}: {
		lastKey?: (string | number | boolean)[] | null;
		userId?: Id<"users">;
		phase?: number;
		order?: "asc" | "desc";
	} = {},
) {
	const { organizationId, workspaceId } = f.db;
	const base = { organizationId, workspaceId, folderId: null, field: "metadata.status" };
	const view = await f.t.query(internal.files_visible.internal_get_range_index_view, {
		...base,
		visibilityUserId: f.db.userId,
		subject: { kind: "user", userId: f.db.userId, plugin: null },
	});
	if (!view) throw new Error("Missing index view");
	return await f.t.query(internal.files_tree.list_children_by_field, {
		...base,
		subject: { kind: "user", userId, plugin: null },
		match: null,
		order,
		source: { kind: "normal", generation: view.generation },
		seek: { lastKey, phase },
		numItems: 1,
	});
}

test("the tree skips a removed upload and keeps the cursor for the next file", async () => {
	const f = await fixture();
	const old = await indexed(f, "a.pdf");
	const live = await indexed(f, "z.pdf");
	await remove(f, old);
	const first = await tree(f);
	expect(first.page).toEqual([]);
	expect(first.isDone).toBe(false);
	expect((await tree(f, first.continueCursor)).page.map((row) => row._id)).toEqual([live.nodeId]);
	const replacement = await indexed(f, "a.pdf");
	expect(replacement.nodeId).not.toBe(old.nodeId);
	const member = await tree(f, null, f.asMember, f.memberMembershipId);
	const next = await tree(f, member.continueCursor, f.asMember, f.memberMembershipId);
	expect([...member.page, ...next.page].map((row) => row._id)).toEqual([replacement.nodeId]);
});

test("field seek keeps the skipped ID and visits a same-name replacement once in either order", async () => {
	const f = await fixture();
	const old = await indexed(f, "a.pdf");
	const live = await indexed(f, "z.pdf");
	await remove(f, old);
	const first = await seek(f);
	expect(first?.rows).toEqual([]);
	expect(first?.isDone).toBe(false);
	expect(first?.frontier?.at(-1)).toBe(old.nodeId);
	const replacement = await indexed(f, "a.pdf");
	for (const order of ["asc", "desc"] as const) {
		const ids = [];
		const seen = new Set();
		let lastKey = null;
		for (;;) {
			let page = await seek(f, { lastKey, order });
			for (let phase = 1; page && !page.frontier && phase < page.phaseCount; phase++) {
				page = await seek(f, { lastKey, order, phase });
			}
			if (!page || page.split) throw new Error("Expected a readable page");
			ids.push(...page.rows.map((row) => row.nodeId));
			if (!page.frontier) {
				expect(page.isDone).toBe(true);
				break;
			}
			lastKey = page.frontier;
			const id = lastKey.at(-1);
			expect(seen.has(id)).toBe(false);
			seen.add(id);
		}
		expect(seen).toEqual(new Set([old.nodeId, replacement.nodeId, live.nodeId]));
		expect(ids).toEqual(order === "asc" ? [replacement.nodeId, live.nodeId] : [live.nodeId, replacement.nodeId]);
	}
});

test("only exact removal proof excuses a missing field target", async () => {
	const f = await fixture();
	const old = await indexed(f, "a.pdf");
	const other = await f.t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "other-org" }));
	const outsider = f.t.withIdentity({ issuer: "https://clerk.test", external_id: other.userId });
	const missing = async () => {
		const message = "fieldDoc.fileNodeId points to a missing files_nodes doc";
		await expect(tree(f)).rejects.toThrow(message);
		await expect(seek(f)).rejects.toThrow(message);
	};
	const proof = await remove(f, old);
	expect((await tree(f, null, outsider)).refused).toBe(true);
	expect(await seek(f, { userId: other.userId })).toBeNull();
	for (const bad of [
		{ organizationId: other.organizationId },
		{ workspaceId: other.workspaceId },
		{ nodeId: f.nodeId },
	]) {
		await f.t.run((ctx) => ctx.db.replace("files_failed_upload_removals", proof, { ...old, ...bad }));
		await missing();
	}
	await f.t.run((ctx) => ctx.db.delete("files_failed_upload_removals", proof));
	await missing();
});

test("a premature removal record cannot hide a live file or excuse its hidden Move placement", async () => {
	const f = await fixture();
	const live = await indexed(f, "a.pdf");
	await f.t.run((ctx) => ctx.db.insert("files_failed_upload_removals", live));
	expect((await tree(f)).page[0]._id).toBe(live.nodeId);
	expect((await seek(f))?.rows[0].nodeId).toBe(live.nodeId);
	await f.t.run(async (ctx) => {
		const cohortId = await test_db_hold_move_slot(ctx, f.db);
		await ctx.db.patch("files_nodes", live.nodeId, { moveCohortId: cohortId });
		await ctx.db.insert("files_move_cohort_nodes", {
			cohortId,
			nodeId: live.nodeId,
			order: 0,
			role: "allocated",
			itemId: null,
			beforePlaceId: null,
			afterPlaceId: null,
			sourceContentVersion: null,
			status: "reserved",
			validatedEpoch: null,
			sourceReservationId: null,
		});
	});
	const message = "fieldDoc.fileNodeId points to a missing files_nodes doc";
	await expect(tree(f)).rejects.toThrow(message);
	await expect(seek(f)).rejects.toThrow(message);
});

async function folder(f: Fixture, path: string) {
	const created = await f.asOwner.mutation(api.files_nodes.create_folder_node, {
		membershipId: f.db.membershipId,
		parentId: "root",
		path,
	});
	if (created._nay) throw new Error(created._nay.message);
	return created._yay.nodeId;
}

test("folder replacement waits for removed uploads and still protects a live incoming Move", async () => {
	const f = await fixture();
	const { t, db } = f;
	const source = await folder(f, "/source");
	const dest = await folder(f, "/empty");
	const move = (nodeId: Id<"files_nodes">, destParentId: Id<"files_nodes"> | "root", destName: string) =>
		upsert_file_pending_move_for_test({ ...db, t, nodeId, destParentId, destName, replace: true });
	const replace = () => move(source, "root", "empty");
	const incoming = async (name: string) => {
		const file = await upload(f, name);
		expect((await move(file.nodeId, dest, name))._nay).toBeUndefined();
		const pending = await t.run((ctx) => read_pending_update_row({ ...db, ctx, nodeId: file.nodeId }));
		if (!pending) throw new Error("Missing proposal");
		const review = {
			membershipId: db.membershipId,
			target: pending.target,
			pendingUpdateId: pending._id,
			reviewedRevision: pending.revision,
		};
		return { file, review };
	};
	const a = await incoming("a.pdf");
	const b = await incoming("b.pdf");
	const c = await incoming("c.pdf");
	// Another user's proposal must not block this user's retry.
	const other = await upsert_file_pending_move_for_test({
		...db,
		t,
		userId: f.memberId,
		nodeId: a.file.nodeId,
		destParentId: dest,
		destName: "other.pdf",
	});
	expect(other._nay).toBeUndefined();
	while (true) {
		const job = await t.run((ctx) => test_db_get_overlay_job(ctx, db));
		if (!job) break;
		const { kind, key, nextAttemptAt } = job;
		await t.mutation(internal.files_pending_overlay.run_job, { kind, key, nextAttemptAt });
	}
	expect((await replace())._nay?.message).toBe("Directory not empty");
	const early = await t.run((ctx) => ctx.db.insert("files_failed_upload_removals", a.file));
	expect((await replace())._nay?.message).toBe("Directory not empty");
	await t.run((ctx) => ctx.db.delete("files_failed_upload_removals", early));
	const proof = await remove(f, a.file);
	await remove(f, b.file);
	expect((await replace())._nay?.message).toBe("Cleanup in progress. Try again.");
	await t.run((ctx) => ctx.db.delete("files_failed_upload_removals", proof));
	expect((await replace())._nay?.message).toBe("Directory not empty");
	await t.run((ctx) => ctx.db.insert("files_failed_upload_removals", a.file));
	const fresh = await upload(f, "a.pdf");
	expect(fresh.nodeId).not.toBe(a.file.nodeId);
	expect((await test_save_file_pending_update(f.asOwner, a.review))._nay).toBeDefined();
	expect(await t.run((ctx) => ctx.db.get("files_nodes", fresh.nodeId))).toMatchObject({ path: "/a.pdf" });

	const clear = async (entry: typeof a) => {
		const discarded = await f.asOwner.mutation(api.files_pending_updates.discard_file_pending_update, entry.review);
		expect(discarded._nay).toBeUndefined();
	};
	await clear(a);
	expect((await replace())._nay?.message).toBe("Cleanup in progress. Try again.");
	await clear(b);
	expect((await replace())._nay?.message).toBe("Directory not empty");
	await clear(c);
	expect((await replace())._yay?.replacesExistingOccupant).toBe(true);
	expect(await t.run((ctx) => ctx.db.get("files_nodes", dest))).toMatchObject({ path: "/empty" });
	expect(
		await t.run((ctx) => read_pending_update_row({ ...db, ctx, userId: f.memberId, nodeId: a.file.nodeId })),
	).not.toBeNull();
});

test("workspace purge drops only its own removals before organization purge drains the sibling", async () => {
	const f = await fixture();
	await remove(f, await upload(f, "a.pdf"));
	await remove(f, await upload(f, "b.pdf"));
	const { organizationId, workspaceId, userId } = f.db;
	const home = await f.t.run(async (ctx) => {
		const id = (await ctx.db.get("organizations", organizationId))?.defaultWorkspaceId;
		if (!id || id === workspaceId) throw new Error("Missing sibling workspace");
		const membership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_workspace_user_active", (q) => q.eq("workspaceId", id).eq("userId", userId).eq("active", true))
			.unique();
		if (!membership) throw new Error("Missing sibling membership");
		return { ...f.db, workspaceId: id, membershipId: membership._id };
	});
	const sibling = await remove(f, await upload({ ...f, db: home }, "sibling.pdf"));
	const other = await f.t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "other-org" }));
	const asOwner = f.t.withIdentity({ issuer: "https://clerk.test", external_id: other.userId });
	const control = await remove(f, await upload({ ...f, db: other, asOwner }, "control.pdf"));
	const remaining = () => f.t.run((ctx) => ctx.db.query("files_failed_upload_removals").collect());
	for (const scope of ["workspace", "organization"] as const) {
		const requestId = await f.t.run((ctx) =>
			data_deletion_db_request(ctx, {
				userId,
				organizationId,
				workspaceId: scope === "workspace" ? workspaceId : undefined,
				scope,
				eligibleAt: 0,
			}),
		);
		const processRequest =
			scope === "workspace"
				? internal.data_deletion.process_workspace_deletion_request
				: internal.data_deletion.process_organization_deletion_request;
		let records = await remaining();
		let done = false;
		for (let i = 0; i < 100 && !done; i++) {
			const step = await f.t.mutation(processRequest, { requestId, _test_batchSize: 1 });
			const next = await remaining();
			if (next.length !== records.length) {
				expect(records.length - next.length).toBe(1);
				expect(step).toEqual({ done: false, deletedCount: 1 });
			}
			records = next;
			done = step.done;
		}
		expect(done).toBe(true);
		expect(records.map((row) => row._id)).toEqual(scope === "workspace" ? [sibling, control] : [control]);
	}
});

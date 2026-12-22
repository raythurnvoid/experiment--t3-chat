import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { data_deletion_db_request } from "./data_deletion_requests.ts";
import { expect_under_convex_limits, transaction_cost } from "./files_pending_overlay_limits.setup.test.ts";
import { files_private_storage_db_reserve } from "./files_private_storage.ts";
import { read_pending_update_row, upsert_file_pending_move_for_test } from "./files_pending_updates.setup.test.ts";
import { fixture, mock_share_storage, type Fixture } from "./files_share_links.setup.test.ts";
import {
	test_db_get_overlay_job,
	test_db_hold_move_slot,
	test_finish_file_index,
	test_mocks_fill_db_with,
	test_run_with_flush,
	test_save_file_pending_update,
} from "./setup.test.ts";

beforeEach(mock_share_storage);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function upload(f: Fixture, filename: string, parentId: Id<"files_nodes"> | "root" = "root") {
	const { organizationId, workspaceId, membershipId } = f.db;
	const result = await f.asOwner.mutation(api.files_nodes.create_upload_node, {
		membershipId,
		parentId,
		filename,
		contentType: "application/pdf",
		size: 12,
	});
	if (result._nay) throw new Error(result._nay.message);
	const { nodeId, assetId } = result._yay;
	return { organizationId, workspaceId, nodeId, assetId, nextAttemptAt: Date.now() };
}

// Pause after removal, with the old fields and proposals still present.
function remove(f: Fixture, file: Awaited<ReturnType<typeof upload>>) {
	return f.t.run(async (ctx) => {
		await ctx.db.delete("files_nodes", file.nodeId);
		await ctx.db.delete("files_r2_assets", file.assetId);
		return await ctx.db.insert("files_failed_upload_removals", file);
	});
}

async function indexed(f: Fixture, filename: string, metadataYaml = "status: waiting") {
	const file = await upload(f, filename);
	const saved = await f.asOwner.mutation(api.files_metadata.set_entries, {
		membershipId: f.db.membershipId,
		fileNodeId: file.nodeId,
		metadataYaml,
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

async function advance(f: Fixture, removalId: Id<"files_failed_upload_removals">) {
	return await f.t.run(async (ctx) => {
		const before = await ctx.meta.getTransactionMetrics();
		await ctx.runMutation(internal.files_failed_upload_removals.advance, { removalId });
		const cost = transaction_cost(before, await ctx.meta.getTransactionMetrics());
		expect_under_convex_limits(cost);
		return cost;
	});
}

async function finish(f: Fixture, removalId: Id<"files_failed_upload_removals">) {
	for (let i = 0; i < 40; i++) {
		const task = await f.t.run((ctx) => ctx.db.get("files_failed_upload_removals", removalId));
		if (!task) return;
		expect(task.nextAttemptAt).toBeLessThanOrEqual(Date.now());
		await advance(f, removalId);
	}
	throw new Error("Removal did not finish");
}

async function proposed(f: Fixture) {
	const file = await upload(f, "draft.pdf");
	const destParentId = await folder(f, "/dest");
	const result = await upsert_file_pending_move_for_test({
		...f.db,
		t: f.t,
		nodeId: file.nodeId,
		destParentId,
		destName: "draft.pdf",
	});
	if (result._nay) throw new Error(result._nay.message);
	const proposal = await f.t.run((ctx) => read_pending_update_row({ ...f.db, ctx, nodeId: file.nodeId }));
	if (!proposal) throw new Error("No saved draft");
	return { file, proposal, destParentId };
}

test("claim repair for a removed draft leaves queued owner work alone", async () => {
	const f = await fixture();
	const { organizationId, workspaceId, userId } = f.db;
	const { file, destParentId } = await proposed(f);
	const live = await upload(f, "draft.pdf", destParentId);
	for (;;) {
		const job = await f.t.run((ctx) => test_db_get_overlay_job(ctx, f.db));
		if (!job) break;
		const { kind, key, nextAttemptAt } = job;
		await f.t.mutation(internal.files_pending_overlay.run_job, { kind, key, nextAttemptAt });
	}
	const hide = () =>
		f.t.run((ctx) =>
			ctx.db
				.query("files_pending_hides")
				.withIndex("by_savedNode_user", (q) => q.eq("savedNodeId", live.nodeId).eq("userId", userId))
				.first(),
		);
	expect(await hide()).not.toBeNull();
	const id = await remove(f, file);
	const base = `${organizationId}:${workspaceId}:${userId}`;
	const nextAttemptAt = Date.now() + 60_000;
	await f.t.run(async (ctx) => {
		for (const key of [base, base + ":1"]) {
			const job = { kind: "targets" as const, key, nextAttemptAt };
			await ctx.db.insert("files_pending_overlay_jobs", {
				...job,
				organizationId,
				workspaceId,
				userId,
				items: [{ target: { kind: "saved", id: f.nodeId }, pendingUpdateId: null, fieldsChanged: false }],
				cursor: null,
				scheduledFunctionId: await ctx.scheduler.runAt(nextAttemptAt, internal.files_pending_overlay.run_job, job),
				attempts: 0,
			});
		}
	});
	const jobs = () =>
		f.t.run((ctx) =>
			ctx.db
				.query("files_pending_overlay_jobs")
				.withIndex("by_kind_key", (q) => q.eq("kind", "targets"))
				.collect(),
		);
	const queued = await jobs();
	await finish(f, id);
	const after = await jobs();
	expect(after.filter((job) => job.nextAttemptAt === nextAttemptAt)).toEqual(queued);
	const repair = after.find((job) => job.nextAttemptAt === Date.now());
	if (!repair) throw new Error("Missing claim repair");
	await f.t.mutation(internal.files_pending_overlay.run_job, {
		kind: repair.kind,
		key: repair.key,
		nextAttemptAt: repair.nextAttemptAt,
	});
	expect(await hide()).toBeNull();
	expect(await jobs()).toEqual(queued);
	expect(await f.t.run((ctx) => ctx.db.get("files_nodes", live.nodeId))).not.toBeNull();
});

test("the worker keeps proof through the last field page and leaves the same name alone", async () => {
	const f = await fixture();
	const old = await indexed(f, "old.pdf");
	const id = await remove(f, old);
	const replacement = await indexed(f, "old.pdf");
	const fields = (fileNodeId: Id<"files_nodes">) =>
		f.t.run((ctx) =>
			ctx.db
				.query("files_metadata_docs")
				.filter((q) => q.eq(q.field("fileNodeId"), fileNodeId))
				.collect(),
		);
	const live = await fields(replacement.nodeId);
	const first = (await fields(old.nodeId))[0]!;
	await f.t.run(async (ctx) => {
		const { _id, _creationTime, ...field } = first;
		for (let i = 0; i < 5; i++) await ctx.db.insert("files_metadata_docs", { ...field, fieldPath: "metadata.a" + i });
	});
	const count = (await fields(old.nodeId)).length;
	for (let i = 0; i < 6 && (await fields(old.nodeId)).length === count; i++) await advance(f, id);
	expect(await fields(old.nodeId)).toHaveLength(count - 4);
	expect(await f.t.run((ctx) => ctx.db.get("files_failed_upload_removals", id))).not.toBeNull();
	expect((await tree(f)).page).toEqual([]);
	await finish(f, id);
	expect(await fields(old.nodeId)).toEqual([]);
	expect(await fields(replacement.nodeId)).toEqual(live);
	expect((await tree(f)).page.map((row) => row._id)).toEqual([replacement.nodeId]);
	const duplicate = await advance(f, id);
	expect(duplicate.documentsWritten).toBe(0);
	expect(duplicate.functionsScheduled).toBe(0);
	expect(
		await f.t.run((ctx) =>
			ctx.db
				.query("files_pending_overlay_jobs")
				.withIndex("by_kind_key", (q) => q.eq("kind", "saved_node").eq("key", old.nodeId))
				.unique(),
		),
	).toMatchObject({ savedNodeId: old.nodeId });
});

test("live and retryable uploads refuse cleanup even with a premature record", async () => {
	const f = await fixture();
	const file = await indexed(f, "live.pdf");
	const id = await f.t.run((ctx) => ctx.db.insert("files_failed_upload_removals", file));
	await expect(advance(f, id)).rejects.toThrow("Upload removal is not complete");
	await f.t.run((ctx) => ctx.db.delete("files_nodes", file.nodeId));
	await expect(advance(f, id)).rejects.toThrow("Upload removal is not complete");
	expect(await f.t.run((ctx) => ctx.db.get("files_r2_assets", file.assetId))).not.toBeNull();
	const other = await f.t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "wrong-org" }));
	await f.t.run((ctx) => ctx.db.patch("files_failed_upload_removals", id, { organizationId: other.organizationId }));
	await expect(advance(f, id)).rejects.toThrow("Missing tenant");
});

test("recovery restarts a missed job once and moves a repeated failure to the back", async () => {
	const f = await fixture();
	const id = await remove(f, await upload(f, "late.pdf"));
	const recover = () => f.t.mutation(internal.files_failed_upload_removals.recover, {});
	const read = () => f.t.run((ctx) => ctx.db.get("files_failed_upload_removals", id));
	vi.setSystemTime(Date.now() + 6 * 60_000);
	await recover();
	const first = await read();
	expect(first?.scheduledFunctionId).toBeDefined();
	expect(first?.attempts).toBe(1);
	await recover();
	expect(await read()).toEqual(first);
	vi.setSystemTime(Date.now() + 6 * 60_000);
	await recover();
	const next = (await read())!;
	expect(next.scheduledFunctionId).not.toBe(first?.scheduledFunctionId);
	expect(next.attempts).toBe(2);
	expect(next.nextAttemptAt).toBeGreaterThan(Date.now());
	expect((await advance(f, id)).documentsWritten).toBe(0);
	vi.setSystemTime(next.nextAttemptAt!);
	await finish(f, id);
});

test("a Review and a Move each keep the dead proposal and its list until release", async () => {
	const f = await fixture();
	const { file, proposal } = await proposed(f);
	const { membershipId } = f.db;
	const review = await f.asOwner.mutation(api.files_pending_update_runs.start, {
		membershipId,
		requestId: crypto.randomUUID(),
		kind: "accept",
		expectedItemCount: 1,
		items: [{ pendingUpdateId: proposal._id, reviewedRevision: proposal.revision, selectedContentStateId: null }],
	});
	if (review._nay) throw new Error(review._nay.message);
	const id = await remove(f, file);
	const rows = () => f.t.run((ctx) => ctx.db.query("files_pending_list_rows").collect());
	const original = await rows();
	expect(original).toHaveLength(2);
	await advance(f, id);
	expect(await rows()).toEqual(original);
	const stopped = await f.asOwner.mutation(api.activities.request_stop, {
		membershipId,
		activityId: review._yay.activityId,
	});
	expect(stopped._nay).toBeUndefined();
	await f.t.mutation(internal.files_pending_holds.release_producer, {
		producer: { kind: "files_pending_update_run", id: review._yay.runId },
	});
	await f.t.run((ctx) => test_db_hold_move_slot(ctx, f.db));
	vi.setSystemTime(Date.now() + 60_000);
	await advance(f, id);
	expect(await rows()).toEqual(original);
	await f.t.run(async (ctx) => {
		const slot = (await ctx.db.query("files_move_workspace_slots").unique())!;
		await ctx.db.delete("files_move_workspace_slots", slot._id);
	});
	vi.setSystemTime(Date.now() + 60_000);
	await finish(f, id);
	expect(await rows()).toEqual([]);
	expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", proposal._id))).toBeNull();
});

test("competing Discard hands off the remaining list page without recreating the first", async () => {
	const f = await fixture();
	const { file, proposal } = await proposed(f);
	const { membershipId } = f.db;
	await test_run_with_flush(f.t, (ctx) =>
		ctx.db.patch("files_pending_updates", proposal._id, {
			threadIds: Array.from({ length: 10 }, (_, i) => `${10000 + i}ai_chat_threads` as Id<"ai_chat_threads">),
		}),
	);
	const id = await remove(f, file);
	const rows = () => f.t.run((ctx) => ctx.db.query("files_pending_list_rows").collect());
	expect(await rows()).toHaveLength(11);
	const cost = await advance(f, id);
	expect(cost.databaseQueries).toBeLessThan(150);
	expect(await rows()).toHaveLength(3);
	await test_run_with_flush(f.t, (ctx) =>
		ctx.db.patch("files_pending_updates", proposal._id, { updatedAt: proposal.updatedAt + 1 }),
	);
	expect(await rows()).toHaveLength(3);
	expect(await f.t.run((ctx) => ctx.db.query("files_pending_list_keys").collect())).toHaveLength(3);
	const discarded = await f.asOwner.mutation(api.files_pending_updates.discard_file_pending_update, {
		membershipId,
		target: proposal.target,
		pendingUpdateId: proposal._id,
		reviewedRevision: proposal.revision,
	});
	expect(discarded._nay).toBeUndefined();
	expect(await rows()).toHaveLength(3);
	expect(await f.t.run((ctx) => ctx.db.query("files_failed_upload_lists").unique())).toMatchObject({
		pendingUpdateId: proposal._id,
	});
	await finish(f, id);
	expect(await rows()).toEqual([]);
	expect(await f.t.run((ctx) => ctx.db.query("files_failed_upload_lists").first())).toBeNull();
	expect(await f.t.run((ctx) => ctx.db.query("files_pending_list_keys").first())).toBeNull();
});

test("proposal fields page before Discard and storage keeps the state and late PUT deadline", async () => {
	const f = await fixture();
	const { file, proposal } = await proposed(f);
	const { organizationId, workspaceId, userId } = f.db;
	const scope = { organizationId, workspaceId, userId, target: proposal.target };
	const putMayArriveUntil = Date.now() + 150_000;
	const stateId = await f.t.run(async (ctx) => {
		const assetId = await ctx.db.insert("files_r2_assets", {
			organizationId,
			workspaceId,
			kind: "upload",
			createdBy: userId,
			r2Bucket: "test",
			r2Key: "replacement",
			updatedAt: Date.now(),
			size: 12,
			putMayArriveUntil,
		});
		const reserved = await files_private_storage_db_reserve(ctx, {
			organizationId,
			workspaceId,
			userId,
			resource: { kind: "asset", id: assetId, r2Key: "replacement" },
			byteCount: 12,
		});
		if (reserved._nay) throw new Error(reserved._nay.message);
		await ctx.db.patch("files_pending_updates", proposal._id, {
			pendingReplacement: {
				assetId,
				size: 12,
				contentType: "application/pdf",
				baseAssetId: file.assetId,
				baseContentVersion: {
					kind: "asset",
					assetId: file.assetId,
					contentType: "application/pdf",
					textKind: null,
					collaborationEnabled: null,
				},
			},
		});
		for (let i = 0; i < 5; i++)
			await ctx.db.insert("files_pending_metadata_docs", {
				...scope,
				pendingUpdateId: proposal._id,
				proposalRevision: proposal.revision,
				sourceKind: "pending",
				treePath: "/draft.pdf",
				fieldPath: "metadata.x" + i,
				docKind: "field",
			});
		return await ctx.db.insert("files_pending_update_yjs_states", {
			...scope,
			owner: { kind: "active", pendingUpdateId: proposal._id, role: "base" },
			sealed: true,
			totalBytes: 0,
			pageCount: 0,
			digest: "",
		});
	});
	const id = await remove(f, file);
	await advance(f, id);
	await advance(f, id);
	expect(await f.t.run((ctx) => ctx.db.query("files_pending_metadata_docs").collect())).toHaveLength(1);
	expect(await f.t.run((ctx) => ctx.db.query("files_pending_list_rows").first())).toBeNull();
	expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", proposal._id))).not.toBeNull();
	await finish(f, id);
	const state = await f.t.run((ctx) => ctx.db.get("files_pending_update_yjs_states", stateId));
	if (state?.owner.kind !== "retired") throw new Error("State still active");
	const { cleanupTaskId } = state.owner;
	expect(await f.t.run((ctx) => ctx.db.get("files_pending_update_state_cleanup_tasks", cleanupTaskId))).toMatchObject({
		organizationId,
		workspaceId,
	});
	await f.t.run(async (ctx) => {
		const job = await ctx.db
			.query("files_r2_object_deletion_jobs")
			.withIndex("by_r2_key", (q) => q.eq("r2Key", "replacement"))
			.unique();
		expect(job).toMatchObject({ reason: "discarded_replacement", putMayArriveUntil });
		if (!job?.privateStorageReservationId) throw new Error("Missing replacement hold");
		expect(await ctx.db.get("files_private_storage_reservations", job.privateStorageReservationId)).toMatchObject({
			settlement: { kind: "held" },
		});
	});
	expect(await f.t.run((ctx) => ctx.db.query("files_pending_metadata_docs").first())).toBeNull();
});

test.each(["ready", "publish"])("index ownership keeps proof at %s", async (pause) => {
	const f = await fixture();
	const file = await indexed(f, "index.pdf", "a: 1\nb: 2\nc: 3\nd: 4\ne: 5");
	const saved = await f.asOwner.mutation(api.files_metadata.set_entries, {
		membershipId: f.db.membershipId,
		fileNodeId: file.nodeId,
		metadataYaml: "status: changed",
	});
	expect(saved._nay).toBeUndefined();
	let id: Id<"files_failed_upload_removals"> | undefined;
	const fields = () => f.t.run((ctx) => ctx.db.query("files_metadata_docs").collect());
	await test_finish_file_index(f.t, file.nodeId, async (phase) => {
		if (phase !== pause || id) return;
		const before = await fields();
		expect(before.length).toBeGreaterThan(4);
		if (pause === "publish")
			expect(new Set(before.map((row) => row.moveView?.view))).toEqual(new Set(["before", "after"]));
		const removalId = await remove(f, file);
		id = removalId;
		await advance(f, removalId);
		expect(await fields()).toEqual(before);
		const task = await f.t.run((ctx) => ctx.db.get("files_failed_upload_removals", removalId));
		expect(task?.nextAttemptAt).toBeGreaterThan(Date.now());
	});
	if (!id) throw new Error("Index did not reach " + pause);
	vi.setSystemTime(Date.now() + 60_000);
	await finish(f, id);
	expect(await fields()).toEqual([]);
});

test("the last grant releases the role and leaves the replacement and other sequences alone", async () => {
	const f = await fixture();
	const file = await upload(f, "shared.pdf");
	const id = await remove(f, file);
	const live = await upload(f, "shared.pdf");
	const { organizationId, workspaceId, userId } = f.db;
	const scope = { organizationId, workspaceId };
	const roleId = await f.t.run(async (ctx) => {
		for (const fileNodeId of [file.nodeId, live.nodeId])
			await ctx.db.insert("files_pending_updates_last_sequence_saved", {
				...scope,
				fileNodeId,
				userId,
				lastSequenceSaved: 1,
				pendingContentVersion: 1,
				updatedAt: Date.now(),
			});
		const times = { createdAt: Date.now(), updatedAt: Date.now() };
		const roles = [];
		for (let i = 0; i < 8; i++) {
			const name = "test" + i;
			const role = await ctx.db.insert("access_control_roles", {
				organizationId,
				name,
				normalizedName: name,
				description: "",
				permissions: [],
				createdBy: userId,
				...times,
			});
			roles.push(role);
			const grant = {
				...scope,
				...times,
				resourceKind: "file" as const,
				resourceId: file.nodeId,
				principalKind: "role" as const,
				role,
			};
			await ctx.db.insert("access_control_permission_grants", { ...grant, permission: "content.read" });
			if (i === 7) await ctx.db.insert("access_control_permission_grants", { ...grant, permission: "content.write" });
		}
		return roles[7]!;
	});
	const grants = () =>
		f.t.run((ctx) =>
			ctx.db
				.query("access_control_permission_grants")
				.withIndex("by_organization_role_workspace_resource", (q) =>
					q.eq("organizationId", organizationId).eq("principalKind", "role").eq("role", roleId),
				)
				.collect(),
		);
	for (let i = 0; i < 4 && (await grants()).length === 2; i++) await advance(f, id);
	expect(await grants()).toHaveLength(1);
	expect((await f.asOwner.mutation(api.access_control.delete_role, { roleId }))._nay?.message).toBe(
		"This role is still used to share a file or folder",
	);
	const node = (await f.t.run((ctx) => ctx.db.get("files_nodes", live.nodeId)))!;
	const share = {
		membershipId: f.db.membershipId,
		nodeId: live.nodeId,
		principal: { kind: "role" as const, role: roleId },
	};
	const invite = () =>
		f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
			...share,
			level: "read",
			acknowledgedInvitationName: { name: node.name, updatedAt: node.updatedAt },
		});
	const others = await f.t.run(async (ctx) => {
		const ids = [];
		for (let i = 0; i < 49; i++)
			ids.push(
				await ctx.db.insert("access_control_permission_grants", {
					...scope,
					resourceKind: "file",
					resourceId: `filled-file-${i}`,
					principalKind: "role",
					role: roleId,
					permission: "content.read",
					createdAt: Date.now(),
					updatedAt: Date.now(),
				}),
			);
		return ids;
	});
	expect((await invite())._nay?.message).toContain("This role is already on 50 share lists");
	await finish(f, id);
	expect((await grants()).map((row) => row._id).sort()).toEqual([...others].sort());
	expect(await f.t.run((ctx) => ctx.db.query("files_pending_updates_last_sequence_saved").unique())).toMatchObject({
		fileNodeId: live.nodeId,
	});
	expect((await invite())._nay).toBeUndefined();
	await f.t.run(async (ctx) => {
		for (const grant of others) await ctx.db.delete("access_control_permission_grants", grant);
	});
	await advance(f, id);
	expect((await grants()).map((row) => row.resourceId)).toEqual([live.nodeId]);
	expect((await f.asOwner.mutation(api.files_sharing.remove_node_share_grant, share))._nay).toBeUndefined();
	expect((await f.asOwner.mutation(api.access_control.delete_role, { roleId }))._nay).toBeUndefined();
});

test.each(["inline", "leftover"])("pending and committed chunks drain by ID with their bodies (%s)", async (mode) => {
	const f = await fixture();
	const { file, proposal } = await proposed(f);
	const id = await remove(f, file);
	if (mode === "leftover") {
		// Pause after Discard, with the last rows still waiting for its scheduled drain.
		await advance(f, id);
		await advance(f, id);
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", proposal._id))).toBeNull();
		expect(await f.t.run((ctx) => ctx.db.get("files_failed_upload_removals", id))).not.toBeNull();
	}
	const { organizationId, workspaceId, userId } = f.db;
	const rows = () =>
		f.t.run(async (ctx) =>
			Promise.all(
				(
					[
						"files_pending_metadata_docs",
						"files_text_chunks",
						"files_plain_text_chunks",
						"files_pending_plain_text_chunks",
						"files_text_bodies",
					] as const
				).map((table) => ctx.db.query(table).collect()),
			),
		);
	const before = await rows();
	await f.t.run(async (ctx) => {
		const position = {
			organizationId,
			workspaceId,
			chunkIndex: 0,
			startIndex: 0,
			endIndex: 1,
			lineStart: 1,
			lineEnd: 1,
			chunkFlags: 0,
		};
		const plain = { ...position, plainTextChunk: "a", hasChunkBelow: false };
		const pending = {
			sourceKind: "pending" as const,
			target: proposal.target,
			userId,
			pendingUpdateId: proposal._id,
			proposalRevision: 1,
		};
		const saved = { sourceKind: "committed" as const, fileNodeId: file.nodeId };
		await ctx.db.insert("files_pending_plain_text_chunks", { ...pending, ...plain });
		await ctx.db.insert("files_plain_text_chunks", { ...saved, ...plain });
		await ctx.db.insert("files_pending_metadata_docs", {
			...pending,
			organizationId,
			workspaceId,
			treePath: "/draft.pdf",
			fieldPath: "metadata.x",
			docKind: "field",
		});
		for (const source of [pending, saved])
			await ctx.db.insert("files_text_chunks", {
				...source,
				...position,
				textId: await ctx.db.insert("files_text_bodies", { text: "a" }),
			});
	});
	await finish(f, id);
	expect(await rows()).toEqual(before);
});

test("a service placeholder and a pending save protect the original ID", async () => {
	const f = await fixture();
	const file = await upload(f, "service.pdf");
	const id = await remove(f, file);
	const { organizationId, workspaceId, userId } = f.db;
	const targetId = await f.t.run((ctx) =>
		ctx.db.insert("plugin_service_storage_targets", {
			organizationId,
			workspaceId,
			nodeId: file.nodeId,
			assetId: file.assetId,
			installationId: "999999plugins_workspace_installations" as Id<"plugins_workspace_installations">,
			filePairId: null,
			serviceAccountId: null,
			idempotencyKey: "group",
			targetKey: "one",
			requestFingerprint: "first",
			readOnly: false,
			force: false,
			nonCollaborative: false,
			destinationPath: "/",
			destinationNodeId: f.nodeId,
			destinationEpoch: 0,
			path: "/service.pdf",
			contentType: "application/pdf",
			declaredBytes: 12,
			actualBytes: null,
			chargedBytes: 0,
			state: "pending",
			createdBy: userId,
			updatedAt: Date.now(),
		}),
	);
	await expect(advance(f, id)).rejects.toThrow("Service still owns this upload");
	const saveId = await f.t.run(async (ctx) => {
		await ctx.db.patch("plugin_service_storage_targets", targetId, { state: "released" });
		return await ctx.db.insert("files_content_save_requests", {
			organizationId,
			workspaceId,
			userId,
			fileNodeId: file.nodeId,
			requestId: "save",
			requestHash: "request",
			textByteSize: 1,
			expiresAt: Date.now() + 1000,
			progress: {
				state: "ready",
				generation: 1,
				headId: "999999files_saved_content_heads" as Id<"files_saved_content_heads">,
				assetId: file.assetId,
			},
		});
	});
	await advance(f, id);
	expect((await f.t.run((ctx) => ctx.db.get("files_failed_upload_removals", id)))?.nextAttemptAt).toBeGreaterThan(
		Date.now(),
	);
	await f.t.run((ctx) =>
		ctx.db.patch("files_content_save_requests", saveId, { progress: { state: "expired", expiredAt: Date.now() } }),
	);
	vi.setSystemTime(Date.now() + 60_000);
	await finish(f, id);
	expect(await f.t.run((ctx) => ctx.db.get("plugin_service_storage_targets", targetId))).toMatchObject({
		state: "released",
		chargedBytes: 0,
	});
});

test.each(["purge", "delete"])("workspace takeover by %s stops both callbacks and recovery", async (mode) => {
	const f = await fixture();
	const { file, proposal } = await proposed(f);
	const id = await remove(f, file);
	const { organizationId, workspaceId, userId } = f.db;
	const missed = await remove(f, await upload(f, "missed.pdf"));
	if (mode === "delete") {
		expect(await f.asOwner.mutation(api.organizations.delete_workspace, { workspaceId })).toEqual({ _yay: null });
		expect(await f.t.run((ctx) => ctx.db.get("organizations_workspaces", workspaceId))).toBeNull();
	} else {
		await f.t.run((ctx) =>
			data_deletion_db_request(ctx, { userId, organizationId, workspaceId, scope: "workspace", eligibleAt: 0 }),
		);
	}
	const request = await f.t.run((ctx) => ctx.db.query("data_deletion_requests").unique());
	if (!request) throw new Error("Missing deletion request");
	const purge = () =>
		f.t.mutation(internal.data_deletion.process_workspace_deletion_request, {
			requestId: request._id,
			_test_batchSize: 1,
		});
	if (mode === "purge") expect((await purge()).done).toBe(false);
	const lists = () => f.t.run((ctx) => ctx.db.query("files_pending_list_rows").collect());
	const before = await lists();
	expect(before).toHaveLength(2);
	await advance(f, id);
	expect(await lists()).toEqual(before);
	const stopped = await f.t.run((ctx) => ctx.db.get("files_failed_upload_removals", id));
	expect(stopped).not.toBeNull();
	expect(stopped?.nextAttemptAt).toBeUndefined();
	expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", proposal._id))).not.toBeNull();
	vi.setSystemTime(Date.now() + 10 * 60_000);
	await f.t.mutation(internal.files_failed_upload_removals.recover, {});
	const task = await f.t.run((ctx) => ctx.db.get("files_failed_upload_removals", id));
	expect(task).not.toBeNull();
	expect(task?.nextAttemptAt).toBeUndefined();
	const parked = await f.t.run((ctx) => ctx.db.get("files_failed_upload_removals", missed));
	expect(parked).not.toBeNull();
	expect(parked?.nextAttemptAt).toBeUndefined();
	vi.setSystemTime(Math.max(Date.now(), request.eligibleAt));
	let done = false;
	for (let i = 0; i < 100 && !done; i++) done = (await purge()).done;
	expect(done).toBe(true);
	expect(await f.t.run((ctx) => ctx.db.get("files_failed_upload_removals", id))).toBeNull();
	expect((await advance(f, id)).documentsWritten).toBe(0);
});

test("the proposal owner must match the removal even in another workspace of the same organization", async () => {
	const f = await fixture();
	const { file, proposal } = await proposed(f);
	const id = await remove(f, file);
	// Empty the list first. Its own owner check would hide a missing check on the proposal.
	await advance(f, id);
	expect(await f.t.run((ctx) => ctx.db.query("files_pending_list_rows").collect())).toEqual([]);
	const sibling = await f.t.run(
		async (ctx) => (await ctx.db.get("organizations", file.organizationId))?.defaultWorkspaceId,
	);
	if (!sibling || sibling === file.workspaceId) throw new Error("Missing sibling");
	await f.t.run((ctx) => ctx.db.patch("files_failed_upload_removals", id, { workspaceId: sibling }));
	await expect(advance(f, id)).rejects.toThrow("Wrong workspace for removed upload proposal");
	expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", proposal._id))).toEqual(proposal);
});

test.each(["organization", "workspace"])("a queued deletion cannot park a removal of another %s", async (other) => {
	const f = await fixture();
	const id = await remove(f, await upload(f, "a.pdf"));
	const { workspaceId } = f.db;
	expect(await f.asOwner.mutation(api.organizations.delete_workspace, { workspaceId })).toEqual({ _yay: null });
	const wrong = await f.t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "other-org" }));
	await f.t.run(async (ctx) => {
		if (other === "organization") {
			await ctx.db.patch("files_failed_upload_removals", id, { organizationId: wrong.organizationId });
			return;
		}
		// Another workspace that is gone, with no queued deletion of its own.
		await ctx.db.delete("organizations_workspaces", wrong.workspaceId);
		await ctx.db.patch("files_failed_upload_removals", id, { workspaceId: wrong.workspaceId });
	});
	await expect(advance(f, id)).rejects.toThrow("Missing tenant for removed upload");
	vi.setSystemTime(Date.now() + 10 * 60_000);
	await f.t.mutation(internal.files_failed_upload_removals.recover, {});
	// Recovery keeps retrying a broken record. Only the matching deletion may stop it.
	const task = await f.t.run((ctx) => ctx.db.get("files_failed_upload_removals", id));
	expect(task?.nextAttemptAt).toBeGreaterThan(Date.now());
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

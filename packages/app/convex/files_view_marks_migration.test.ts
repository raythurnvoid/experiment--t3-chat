import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { files_content_heads_db_wrap } from "../server/files-content-heads.ts";
import { test_create_saved_placement_fixture } from "../server/files-saved-placement.test-fixtures.ts";
import { api, internal } from "./_generated/api.js";
import { mock_nodes_content_storage } from "./files_nodes_content.setup.test.ts";
import { test_finish_file_index } from "./setup.test.ts";

beforeEach(() => {
	vi.useFakeTimers();
	mock_nodes_content_storage();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

test("the mark backfill reads only tagged sources and audits both directions", async () => {
	const f = await test_create_saved_placement_fixture({
		beforeMove: async ({ t, db, nodeId }) => {
			const user = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
			expect(
				await user.mutation(api.files_metadata.set_entries, {
					membershipId: db.membershipId,
					fileNodeId: nodeId,
					metadataYaml: "marker: value",
				}),
			).toEqual({ _yay: null });
			await test_finish_file_index(t, nodeId);
		},
	});
	const tables = ["files_metadata_docs", "files_plain_text_chunks", "files_text_chunks"] as const;
	// Raw writes model rows that were already tagged when the bridge arrived.
	for (const table of tables) {
		const tag = { cohortId: f.cohortId, view: "before" } as const;
		await f.t.run(async (ctx) => {
			const row = (await ctx.db.query(table).first())!;
			await ctx.db.patch(table, row._id, { moveView: tag });
		});
		expect(await f.t.query(internal.migrations.audit_view_marks, { table, cursor: null })).toMatchObject({
			done: true,
			checked: 1,
			missing: 1,
			duplicate: 0,
			mismatch: 0,
		});
		const mutation = {
			files_metadata_docs: internal.migrations.mark_metadata,
			files_plain_text_chunks: internal.migrations.mark_search,
			files_text_chunks: internal.migrations.mark_exact,
		}[table];
		const preview = await f.t
			.mutation(internal.migrations.preview_view_marks, { table, cursor: null, attemptId: "local-test" })
			.catch((error: Error) => error.message);
		expect(
			await f.t.query(internal.migrations.audit_view_marks, { table, cursor: null }),
			"the preview must roll back the missing mark it inserted",
		).toMatchObject({ checked: 1, missing: 1 });
		expect(preview).toContain(`Mark preview rolled back [local-test ${table}]`);
		for (let pass = 0; pass < 2; pass++)
			expect(await f.t.mutation(mutation, { oneBatchOnly: true, dryRun: false, cursor: null })).toMatchObject({
				processed: 1,
				isDone: true,
			});
		expect(await f.t.query(internal.migrations.audit_view_marks, { table, cursor: null })).toMatchObject({
			done: true,
			checked: 1,
			missing: 0,
			duplicate: 0,
			mismatch: 0,
		});
	}
	const reverse = () => f.t.query(internal.migrations.audit_view_marks, { table: "files_view_marks", cursor: null });
	expect(await reverse()).toMatchObject({ checked: 3, missing: 0, duplicate: 0, mismatch: 0, done: true });
	await f.t.run(async (ctx) => {
		const mark = (await ctx.db.query("files_view_marks").first())!;
		await ctx.db.patch("files_view_marks", mark._id, { view: "after" });
	});
	expect(await reverse()).toMatchObject({ checked: 3, missing: 0, mismatch: 1 });
	const table = await f.t.run(async (ctx) => {
		const { _id, _creationTime, ...mark } = (await ctx.db.query("files_view_marks").first())!;
		await ctx.db.insert("files_view_marks", mark);
		return mark.rowTable;
	});
	expect(await f.t.query(internal.migrations.audit_view_marks, { table, cursor: null })).toMatchObject({ duplicate: 1 });
});

test("a paused backfill keeps clears, deletes, retags and new tagged rows", async () => {
	const f = await test_create_saved_placement_fixture({
		beforeMove: ({ t, nodeId }) => test_finish_file_index(t, nodeId),
	});
	const table = "files_plain_text_chunks";
	const before = { cohortId: f.cohortId, view: "before" } as const;
	const after = { ...before, view: "after" } as const;
	const ids = await f.t.run(async (ctx) => {
		const { _id: id, _creationTime, ...fields } = (await ctx.db.query(table).first())!;
		await ctx.db.patch(table, id, { moveView: before });
		const ids = [id];
		for (let chunkIndex = 1; chunkIndex < 6; chunkIndex++)
			ids.push(await ctx.db.insert(table, { ...fields, chunkIndex, moveView: before }));
		return ids;
	});
	const step = (cursor: string | null) =>
		f.t.mutation(internal.migrations.mark_search, { oneBatchOnly: true, dryRun: false, cursor, batchSize: 1 });
	let page = await step(null);
	expect(page).toMatchObject({ processed: 1, isDone: false });
	const added = await f.t.run(async (ctx) => {
		const { db } = files_content_heads_db_wrap(ctx);
		const marked = (await db.query("files_view_marks").first())!;
		expect(marked.rowId).toBe(ids[0]);
		const { _id, _creationTime, ...fields } = (await db.get(table, ids[0]!))!;
		await db.patch(table, ids[0]!, { moveView: undefined });
		await db.patch(table, ids[1]!, { moveView: after });
		await db.delete(table, ids[2]!);
		return await db.insert(table, { ...fields, chunkIndex: 6, moveView: after });
	});
	while (!page.isDone) page = await step(page.continueCursor);
	const actual = await f.t.run((ctx) => ctx.db.query("files_view_marks").collect());
	expect(actual.map((mark) => [mark.rowId, mark.view]).sort()).toEqual(
		[[ids[1], "after"], ...ids.slice(3).map((id) => [id, "before"]), [added, "after"]].sort(),
	);
	for (const family of [table, "files_view_marks"] as const) {
		let cursor: string | null = null;
		let count = 0;
		for (;;) {
			const audit: { cursor: string; done: boolean; checked: number; missing: number; duplicate: number; mismatch: number } = await f.t.query(
				internal.migrations.audit_view_marks,
				{ table: family, cursor },
			);
			expect(audit).toMatchObject({ missing: 0, duplicate: 0, mismatch: 0 });
			count += audit.checked;
			if (audit.done) break;
			cursor = audit.cursor;
		}
		expect(count).toBe(actual.length);
	}
});

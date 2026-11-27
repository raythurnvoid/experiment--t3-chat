import { afterEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import { create_file_fixture, mock_nodes_content_storage } from "./files_nodes_content.setup.test.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

test("index input previews roll back and both backfills keep prior fields on retry", async ({ task }) => {
	vi.useFakeTimers();
	mock_nodes_content_storage();
	const { asUser, db, nodeId, t } = await create_file_fixture("rich_text");
	expect(
		await asUser.mutation(api.files_metadata.set_entries, {
			membershipId: db.membershipId,
			fileNodeId: nodeId,
			metadataYaml: "topic: property",
		}),
	).toHaveProperty("_yay");
	await t.mutation(internal.files_index.start, { nodeId });
	await t.run(async (ctx) => {
		const state = await ctx.db
			.query("files_index_states")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", nodeId))
			.unique();
		if (!state?.activeRunId) throw new Error("Expected an active index run");
		await ctx.db.patch("files_index_states", state._id, { nativeSave: undefined, publishedInputs: undefined });
		await ctx.db.patch("files_index_runs", state.activeRunId, { rebuildText: undefined, rebuildProperties: undefined });
	});
	for (const [table, backfill] of [
		["files_index_states", internal.migrations.backfill_index_state_inputs],
		["files_index_runs", internal.migrations.backfill_index_run_inputs],
	] as const) {
		const attemptId = crypto.randomUUID();
		const args = { table, attemptId, cutoff: Date.now() + 10000, cursor: null };
		const before = await t.query(internal.migrations.audit_index_inputs, args);
		expect(before).toMatchObject({ table, attemptId, cutoff: args.cutoff });
		expect(before.missing).toBe(1);
		const original = await t.run((ctx) => ctx.db.query(table).collect());
		const preview = await t.mutation(internal.migrations.preview_index_inputs, { table, attemptId }).then(
			() => "",
			(error: Error) => error.message,
		);
		expect(await t.run((ctx) => ctx.db.query(table).collect()), "the preview rolls back every field").toEqual(original);
		const prefix = `Index inputs preview rolled back [${table} ${attemptId}]: `;
		expect(preview.startsWith(prefix)).toBe(true);
		const summary = JSON.parse(preview.slice(prefix.length));
		expect(summary).toEqual({
			rows: 1,
			bytesRead: expect.any(Number),
			bytesWritten: expect.any(Number),
			documentsRead: expect.any(Number),
			documentsWritten: 1,
			databaseQueries: expect.any(Number),
		});
		expect(summary.bytesWritten).toBeGreaterThan(0);
		Object.assign(task.meta, { [table]: summary });
		for (let pass = 0; pass < 2; pass++) {
			await t.mutation(backfill, { cursor: null, dryRun: false, oneBatchOnly: true });
			expect(await t.query(internal.migrations.audit_index_inputs, args)).toMatchObject({
				count: before.count,
				hash: before.hash,
				done: true,
				missing: 0,
			});
		}
	}
});

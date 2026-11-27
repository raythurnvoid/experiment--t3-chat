import { expect, test, vi } from "vitest";
import { internal } from "./_generated/api.js";
import { test_convex, test_mocks_fill_db_with } from "./setup.test.ts";
import { files_db_insert_pending_update } from "../server/files.ts";

test("a bridge action sees open writes after the serving switch", async () => {
	const t = test_convex();
	await expect(
		t.query(internal.files_draft_split.status, {}),
		"an in-flight deletion can continue",
	).resolves.toBeNull();
});

test("the serving schema rejects an audit the bridge reopened", async () => {
	const t = test_convex();
	const run = {
		phase: "audited" as const,
		startedAt: 1,
		pausedAt: 2,
		auditedAt: 3,
		step: 10,
		cursor: null,
		rows: 0,
		version: 0,
		auditVersion: 0,
	};
	const id = await t.run((ctx) => ctx.db.insert("files_draft_split_runs", run));
	await expect(
		t.run((ctx) =>
			ctx.db.patch("files_draft_split_runs", id, {
				phase: "prepare" as never,
				step: 0,
				pausedAt: null,
				auditedAt: null,
			}),
		),
		"reopening disqualifies the switch schema",
	).rejects.toThrow();
});

test("a legacy metadata drain restarts on the new table and cleanup leaves the current revision readable", async () => {
	vi.useFakeTimers();
	try {
		const t = test_convex();
		const f = await t.run(async (ctx) => {
			const { organizationId, workspaceId, userId, files } = await test_mocks_fill_db_with.nested_files(ctx);
			const node = files.file_root_1_child_1,
				target = { kind: "saved" as const, id: node._id };
			const pendingUpdateId = await files_db_insert_pending_update(ctx, {
				organizationId,
				workspaceId,
				userId,
				target,
				revision: 4,
				size: 50,
				updatedAt: Date.now(),
			});
			const field = {
				organizationId,
				workspaceId,
				userId,
				target,
				pendingUpdateId,
				sourceKind: "pending" as const,
				proposalRevision: 4,
				fieldPath: "frontmatter.keep",
				path: node.path,
				treePath: node.treePath,
				docKind: "field" as const,
			};
			const legacyId = await ctx.db.insert("files_metadata_docs", field);
			const current = await ctx.db.insert("files_pending_metadata_docs", { ...field, legacyId });
			const stale = await ctx.db.insert("files_pending_metadata_docs", { ...field, proposalRevision: 3 });
			const run = await ctx.db.insert("files_draft_split_runs", {
				phase: "audited",
				startedAt: 1,
				pausedAt: 2,
				auditedAt: 3,
				step: 10,
				cursor: null,
				rows: 0,
				version: 0,
				auditVersion: 0,
			});
			await ctx.db.insert("files_metadata_docs", { ...field, fieldPath: "frontmatter.earlier" });
			const page = await ctx.db
				.query("files_metadata_docs")
				.withIndex("by_pendingUpdate", (q) =>
					q.eq("pendingUpdateId", pendingUpdateId).eq("moveView.cohortId", undefined).eq("moveView.view", undefined),
				)
				.paginate({ numItems: 1, cursor: null });
			expect(page.isDone).toBe(false);
			const args = { pendingUpdateId, tableIndex: 2, cursor: page.continueCursor };
			const scheduled = await ctx.scheduler.runAfter(
				100000,
				internal.files_pending_updates.drain_pending_update_docs,
				args,
			);
			return { run, stale, current, legacyId, scheduled };
		});
		const strip = () => t.mutation(internal.files_draft_split_cleanup.strip, { id: f.run });
		let done = false;
		for (let i = 0; i < 8 && !done; i++) done = (await strip()).done;
		expect(done, "retirement finishes while the old drain is queued").toBe(true);
		expect(await t.query(internal.files_draft_split_cleanup.status, {})).toBeNull();
		const job = await t.run((ctx) => ctx.db.system.get("_scheduled_functions", f.scheduled));
		expect(job?.state.kind).toBe("pending");
		await t.mutation(internal.files_pending_updates.drain_pending_update_docs, job!.args[0] as never);
		expect(
			await t.run((ctx) => ctx.db.get("files_pending_metadata_docs", f.stale)),
			"old scheduled cursor drains stale metadata",
		).toBeNull();
		expect(
			await t.run((ctx) => ctx.db.get("files_pending_metadata_docs", f.current)),
			"current metadata survives both steps",
		).toMatchObject({ proposalRevision: 4 });
		expect(await t.run((ctx) => ctx.db.get("files_metadata_docs", f.legacyId))).toBeNull();
		// The manual invocation above ran the same arguments. Remove its test-only duplicate timer.
		await t.run((ctx) => ctx.scheduler.cancel(f.scheduled));
	} finally {
		vi.useRealTimers();
	}
});

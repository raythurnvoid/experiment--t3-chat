import { expect, test, vi } from "vitest";
import { internal } from "./_generated/api.js";
import { drain_pending_update_docs } from "./files_pending_updates.ts";
import { test_convex, test_mocks_fill_db_with, test_spy_handler } from "./setup.test.ts";
import { files_db_insert_pending_update } from "../server/files.ts";

test("a queued metadata drain resumes its range and restarts after a draft revision changes", async ({ task }) => {
	vi.useFakeTimers();
	try {
		const t = test_convex();
		const f = await t.run(async (ctx) => {
			const { organizationId, workspaceId, userId, files } = await test_mocks_fill_db_with.nested_files(ctx);
			const node = files.file_root_1_child_1;
			const target = { kind: "saved" as const, id: node._id };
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
				pendingUpdateId,
				target,
				sourceKind: "pending" as const,
				proposalRevision: 4,
				fieldPath: "frontmatter.keep",
				path: node.path,
				treePath: node.treePath,
				docKind: "field" as const,
			};
			const first = await ctx.db.insert("files_pending_metadata_docs", { ...field, proposalRevision: 3 });
			const keep = await ctx.db.insert("files_pending_metadata_docs", field);
			for (let i = 0; i < 510; i++) await ctx.db.insert("files_pending_metadata_docs", field);
			const tail = await ctx.db.insert("files_pending_metadata_docs", { ...field, proposalRevision: 3 });
			return { field, first, keep, tail };
		});
		const { pendingUpdateId } = f.field;
		const drain = internal.files_pending_updates.drain_pending_update_docs;
		const args = { pendingUpdateId, tableIndex: 2 };
		// A job may still carry a native cursor for another range.
		const raw = await t.run(async (ctx) => {
			const page = await ctx.db.query("files_nodes").paginate({ cursor: null, numItems: 1 });
			expect(page.isDone).toBe(false);
			return page.continueCursor;
		});
		await t.mutation(drain, { ...args, cursor: raw });
		const step = await t.run(async (ctx) => {
			expect(await ctx.db.get("files_pending_metadata_docs", f.first), "the first stale row is gone").toBeNull();
			expect(
				await ctx.db.get("files_pending_metadata_docs", f.tail),
				"the last stale row waits for the next page",
			).not.toBeNull();
			const queued = (await ctx.db.system.query("_scheduled_functions").collect()).find(
				(job) => job.name.endsWith(":drain_pending_update_docs") && job.args[0]?.pendingUpdateId === pendingUpdateId,
			);
			if (!queued) throw Error("Missing metadata continuation");
			await ctx.scheduler.cancel(queued._id);
			return queued.args[0] as typeof args & { cursor: string };
		});
		let reads = 0;
		test_spy_handler(drain_pending_update_docs, async (handler, ctx, page) => {
			const result = await handler(ctx, page);
			reads = (await ctx.meta.getTransactionMetrics()).documentsRead.used;
			return result;
		});
		await t.mutation(drain, step);
		expect(reads, "a matching cursor skips the 511 current rows already checked").toBeLessThan(100);
		Object.assign(task.meta, { continuationReads: reads });
		expect(await t.run((ctx) => ctx.db.get("files_pending_metadata_docs", f.tail))).toBeNull();
		await t.mutation(drain, step);
		expect(
			await t.run((ctx) => ctx.db.get("files_pending_metadata_docs", f.keep)),
			"replaying the page keeps current rows",
		).not.toBeNull();
		const latest = await t.run(async (ctx) => {
			await ctx.db.patch("files_pending_updates", pendingUpdateId, { revision: 5 });
			return await ctx.db.insert("files_pending_metadata_docs", { ...f.field, proposalRevision: 5 });
		});
		await t.mutation(drain, step);
		expect(
			await t.run((ctx) => ctx.db.get("files_pending_metadata_docs", f.keep)),
			"the revision change restarts before the old cursor",
		).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("files_pending_metadata_docs", latest))).not.toBeNull();
	} finally {
		vi.restoreAllMocks();
		vi.useRealTimers();
	}
});

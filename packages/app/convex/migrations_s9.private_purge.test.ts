import { afterEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import { archive, fixture, purge, purge_job, run_to_end } from "./files_archive_runs.setup.test.ts";
import { max_files, mock_scope_budget_storage } from "./files_archive_runs.scope_budget.setup.test.ts";
import { create_private_text_for_test } from "./files_pending_updates.setup.test.ts";
import { test_finish_file_index, test_save_file_pending_update } from "./setup.test.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

test.each(["published private file", "discarded private child"] as const)(
	"permanent purge clears temporary receipts for a %s with the S9 operator stopped",
	async (kind) => {
		mock_scope_budget_storage();
		const f = await fixture({ transactionLimits: true });
		const [seed] = await max_files(f, ["/holder/seed.md"], { fill: false });
		const parent = (await f.t.run((ctx) => ctx.db.get("files_nodes", seed!)))!.parentId;
		if (parent === "root") throw new Error("Missing saved folder");
		const draft = await create_private_text_for_test(
			{ path: "/holder/private.md", staged: "private text" },
			{ t: f.t, membershipId: f.db.membershipId },
		);
		await f.t.run(async (ctx) => {
			const first = await ctx.db
				.query("files_pending_plain_text_chunks")
				.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", draft.pendingUpdateId))
				.first();
			if (!first) throw new Error("Missing private draft search row");
			await ctx.db.patch("files_pending_plain_text_chunks", first._id, { hasChunkAbove: false });
		});
		const work = (await f.t.mutation(internal.migrations.s9_begin, { proposalId: draft.pendingUpdateId }))!;
		expect(await f.t.mutation(internal.migrations.s9_prepare, { workId: work })).toBe("ready");
		const receipt = (await f.t.run((ctx) => ctx.db.get("files_s9_draft_rebuilds", work)))!;
		expect(receipt.target).toEqual(draft.target);
		expect(receipt.pageIds).toHaveLength(1);
		const review = {
			membershipId: f.db.membershipId,
			target: draft.target,
			pendingUpdateId: draft.pendingUpdateId,
			reviewedRevision: draft.proposal.revision,
		};
		let purgeNodeId = parent;
		if (kind === "published private file") {
			const saved = await test_save_file_pending_update(f.asOwner, review);
			if (saved._nay) throw new Error(saved._nay.message);
			if (saved._yay.target.kind !== "saved") throw new Error("Expected a published file");
			purgeNodeId = saved._yay.target.id;
			expect((await f.t.run((ctx) => ctx.db.get("files_nodes", purgeNodeId)))?.publishedFromPrivateNodeId).toBe(
				draft.target.id,
			);
			await test_finish_file_index(f.t, purgeNodeId);
		} else {
			expect(await f.asOwner.mutation(api.files_pending_updates.discard_file_pending_update, review)).toEqual({
				_yay: null,
			});
			await f.t.mutation(internal.files_pending_updates.remove_fenced_private_pending_update, {
				privateNodeId: draft.target.id,
			});
		}
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", draft.pendingUpdateId))).toBeNull();
		expect(await f.t.run((ctx) => ctx.db.get("files_s9_draft_rebuilds", work))).not.toBeNull();
		const archived = await archive(f, [purgeNodeId]);
		if (archived._nay) throw new Error(archived._nay.message);
		if (archived._yay) await run_to_end(f, archived._yay);
		const job = await purge(f, [purgeNodeId]);
		if (job.runId) await run_to_end(f, await purge_job(f, job.runId));
		expect(await f.t.run((ctx) => ctx.db.get("files_nodes", purgeNodeId))).toBeNull();
		expect(
			await f.t.run((ctx) => ctx.db.get("files_s9_draft_rebuilds", work)),
			"the completed purge removed its private target's receipt",
		).toBeNull();
		expect(await f.t.run((ctx) => ctx.db.get("files_s9_draft_pages", receipt.pageIds[0]!))).toBeNull();
	},
);

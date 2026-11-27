import { expect, test, vi } from "vitest";
import { internal } from "./_generated/api.js";
import { fixture } from "./files_pending_overlay.setup.test.ts";
import { files_content_heads_db_wrap, files_content_heads_db_insert_text_page } from "../server/files-content-heads.ts";
import { files_saved_content_db_text_chunks, files_saved_content_collect } from "../server/files-saved-content.ts";
import type { Id } from "./_generated/dataModel.js";

test("Accept keeps working before the field strip reaches a marked draft", async () => {
	const f = await fixture(true);
	const node = await f.saved(null, "before.md");
	const target = { kind: "saved" as const, id: node._id };
	await f.draft_move(target, { kind: "root" }, "after.md");
	const draft = await f.proposal_of(target);
	await f.t.run((ctx) => ctx.db.patch("files_pending_updates", draft._id, {
		pagedTextRevision: draft.revision,
		migratedTextRevision: draft.revision,
		exactMigration: { token: "old-copy", phase: "verify", count: 1 },
	}));
	vi.useFakeTimers();
	try {
		await f.review("accept", [draft]);
		const unit = await f.t.run((ctx) => ctx.db.query("files_pending_update_run_units").first());
		expect(unit?.status, unit?.errorMessage ?? "Accept completes with the stored draft header").toBe("completed");
	} finally {
		vi.useRealTimers();
	}
});

test("strict readers keep the text across every field strip and the control row is removed last", async () => {
	const f = await fixture(true);
	const node = await f.saved(null, "strip.txt");
	await f.create_private("/draft.md");
	const ids = await f.t.run(async (ctx) => {
		const header = await files_content_heads_db_insert_text_page(files_content_heads_db_wrap(ctx).db, {
			organizationId: node.organizationId,
			workspaceId: node.workspaceId,
			fileNodeId: node._id,
			contentHeadId: node.contentHeadId!,
			sourceKind: "committed",
			textChunk: "body",
			startIndex: 0,
			endIndex: 4,
			chunkIndex: 0,
			lineStart: 1,
			lineEnd: 1,
			chunkFlags: 0,
		});
		const body = (await ctx.db.get("files_text_chunks", header))!.textId;
		await ctx.db.patch("files_text_bodies", body, { auditHeaderId: header });
		await ctx.db.patch("files_text_chunks", header, { pageLayout: "migration" });
		await ctx.db.patch("files_saved_content_heads", node.contentHeadId!, { pageLayout: "migration" });
		const draft = (await ctx.db.query("files_pending_updates").first())!;
		await ctx.db.patch("files_pending_updates", draft._id, { pagedTextRevision: draft.revision });
		const { _id, _creationTime, moveCohortId: _, ...fields } = draft;
		// These foreign rows may already be gone from a completed Move.
		const item = await ctx.db.insert("files_move_cohort_items", {
			cohortId: "10000files_move_cohorts" as Id<"files_move_cohorts">,
			order: 0,
			origin: { kind: "transfer", itemId: "10000files_transfer_items" as Id<"files_transfer_items"> },
			pendingUpdateId: draft._id,
			reviewedRevision: draft.revision,
			selectedContentStateId: null,
			target: draft.target,
			privateVersion: null,
			nodeRecordId: "10000files_move_cohort_nodes" as Id<"files_move_cohort_nodes">,
			afterProposal: { ...fields, migratedTextRevision: draft.revision },
			contentId: null,
			replacementItemId: null,
			status: "materialized",
			validatedEpoch: null,
			billingState: "none",
		});
		const job = await ctx.db.insert("files_exact_migration_audit", {
			attempt: "strict",
			bridgePushId: "test",
			pushedAt: 0,
			phase: 5,
			cutoff: 0,
			cursor: null,
			rows: 0,
			headers: 0,
			bodies: 0,
		});
		return { body, header, item, draft: draft._id, job };
	});
	const args = { attempt: "strict", id: ids.job },
		api = internal.strip_exact_fields;
	await expect(f.t.mutation(api.strip, args)).rejects.toThrow("Verified census required");
	await f.t.run((ctx) => ctx.db.patch("files_exact_migration_audit", ids.job, { phase: 6 }));
	await expect(f.t.mutation(api.finish, args)).rejects.toThrow("incomplete");
	const { _id, _creationTime, ...oldHead } = (await f.t.run((ctx) =>
		ctx.db.get("files_saved_content_heads", node.contentHeadId!),
	))!;
	for (;;) {
		const result = await f.t.mutation(api.strip, args);
		if (result.phase === 8)
			await f.t.run(async (ctx) => {
				const copied = await files_content_heads_db_wrap(ctx).db.insert("files_saved_content_heads", oldHead);
				expect(await ctx.db.get("files_saved_content_heads", copied)).not.toHaveProperty("pageLayout");
			});
		const text = await f.t.run(async (ctx) =>
			(
				await files_saved_content_collect(
					files_saved_content_db_text_chunks(ctx.db, {
						nodeId: node._id,
						organizationId: node.organizationId,
						workspaceId: node.workspaceId,
					}),
				)
			)
				.map((row) => row.textChunk)
				.join(""),
		);
		expect(text).toBe("body");
		if (result.done) break;
	}
	await expect(f.t.mutation(api.finish, args)).rejects.toThrow("ten-minute window");
	const started = (await f.t.run((ctx) => ctx.db.get("files_exact_migration_audit", ids.job)))!.fieldRemovalStartedAt!;
	const clock = vi.spyOn(Date, "now").mockReturnValue(started + 600_000);
	try {
		await f.t.mutation(api.finish, args);
	} finally {
		clock.mockRestore();
	}
	await f.t.run(async (ctx) => {
		expect(await ctx.db.get("files_exact_migration_audit", ids.job)).toBeNull();
		expect(await ctx.db.get("files_text_bodies", ids.body)).not.toHaveProperty("auditHeaderId");
		expect(await ctx.db.get("files_text_chunks", ids.header)).not.toHaveProperty("pageLayout");
		expect(await ctx.db.get("files_saved_content_heads", node.contentHeadId!)).not.toHaveProperty("pageLayout");
		expect(await ctx.db.get("files_pending_updates", ids.draft)).not.toHaveProperty("pagedTextRevision");
		expect((await ctx.db.get("files_move_cohort_items", ids.item))!.afterProposal).not.toHaveProperty(
			"migratedTextRevision",
		);
	});
});

import { expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import { test_convex, test_mocks_fill_db_with } from "./setup.test.ts";
import { files_db_insert_pending_update } from "../server/files.ts";

test.each([false, true])("account deletion erases the private copies (already discarded: %s)", async (discarded) => {
	vi.useFakeTimers();
	try {
		const t = test_convex({ transactionLimits: true });
		const f = await t.run(async (ctx) => {
			const { organizationId, workspaceId, userId, membershipId, files } =
				await test_mocks_fill_db_with.nested_files(ctx);
			const other = await test_mocks_fill_db_with.membership(ctx, {
				organizationName: "personal",
				workspaceName: "home",
			});
			await ctx.db.patch("organizations", organizationId, { ownerUserId: other.userId });
			const node = files.file_root_1_child_1;
			const target = { kind: "saved" as const, id: node._id };
			const pendingUpdateId = await files_db_insert_pending_update(ctx, {
				organizationId,
				workspaceId,
				userId,
				target,
				revision: 1,
				size: 5,
				updatedAt: Date.now(),
			});
			const scope = {
				organizationId,
				workspaceId,
				userId,
				target,
				pendingUpdateId,
				sourceKind: "pending" as const,
				proposalRevision: 1,
			};
			const text = {
				...scope,
				chunkIndex: 0,
				plainTextChunk: "draft",
				startIndex: 0,
				endIndex: 5,
				lineStart: 1,
				lineEnd: 1,
				chunkFlags: 0,
				hasChunkAbove: false,
				hasChunkBelow: false,
			};
			const field = {
				...scope,
				path: node.path,
				treePath: node.treePath,
				fieldPath: "frontmatter.private",
				docKind: "field" as const,
			};
			const oldText = await ctx.db.insert("files_plain_text_chunks", text);
			const oldField = await ctx.db.insert("files_metadata_docs", field);
			const newText = await ctx.db.insert("files_pending_plain_text_chunks", { ...text, legacyId: oldText });
			const newField = await ctx.db.insert("files_pending_metadata_docs", { ...field, legacyId: oldField });
			return { userId, membershipId, target, node: node._id, pendingUpdateId, oldText, oldField, newText, newField };
		});
		const run = discarded
			? await t.run((ctx) =>
					ctx.db.insert("files_draft_split_runs", {
						phase: "prepare",
						pausedAt: null,
						auditedAt: null,
						startedAt: 1,
						step: 4,
						cursor: null,
						rows: 0,
						version: 0,
						auditVersion: 0,
					}),
				)
			: null;
		if (run) {
			const owner = t.withIdentity({ issuer: "https://clerk.test", external_id: f.userId });
			const result = await owner.mutation(api.files_pending_updates.discard_file_pending_update, {
				membershipId: f.membershipId,
				target: f.target,
				pendingUpdateId: f.pendingUpdateId,
				reviewedRevision: 1,
			});
			if (result._nay) throw Error(result._nay.message);
			expect(await t.run((ctx) => ctx.db.get("files_pending_updates", f.pendingUpdateId))).toBeNull();
			expect(await t.run((ctx) => ctx.db.get("files_pending_plain_text_chunks", f.newText))).not.toBeNull();
		}
		const requestId = await t.mutation(internal.data_deletion.init_user_deletion, { userId: f.userId });
		if (!requestId) throw Error("Missing account deletion request");
		const request = await t.run((ctx) => ctx.db.get("data_deletion_requests", requestId));
		let done = false;
		for (let pass = 0; pass < 100 && !done; pass++) {
			const progress = await t.mutation(internal.data_deletion.process_user_deletion_request, {
				requestId,
				_test_now: request!.eligibleAt + 1,
			});
			done = progress.done;
			if (run) {
				if (progress.deletedCount === 0) break;
				continue;
			}
			await t.run(async (ctx) => {
				if (await ctx.db.get("files_pending_updates", f.pendingUpdateId)) return;
				expect(
					await Promise.all([
						ctx.db.get("files_plain_text_chunks", f.oldText),
						ctx.db.get("files_metadata_docs", f.oldField),
						ctx.db.get("files_pending_plain_text_chunks", f.newText),
						ctx.db.get("files_pending_metadata_docs", f.newField),
					]),
					"both stored copies disappear before the proposal",
				).toEqual([null, null, null, null]);
			});
		}
		if (run) {
			expect(done, "a discarded proposal keeps account deletion queued until retirement").toBe(false);
			expect(await t.run((ctx) => ctx.db.get("data_deletion_requests", requestId))).not.toBeNull();
			for (let i = 0; i < 20; i++) {
				const page = await t.mutation(internal.files_draft_split.discard_stage, { id: run });
				if (page.done) break;
			}
			expect(await t.run((ctx) => ctx.db.get("files_draft_split_runs", run))).toBeNull();
			const jobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
			expect(
				jobs.some((job) => job.name.endsWith(":enqueue_deletion_requests_processing")),
				"retirement wakes the deletion queue",
			).toBe(true);
			done = (
				await t.mutation(internal.data_deletion.process_user_deletion_request, {
					requestId,
					_test_now: request!.eligibleAt + 1,
				})
			).done;
			expect(
				await t.run((ctx) =>
					Promise.all([
						ctx.db.get("files_plain_text_chunks", f.oldText),
						ctx.db.get("files_metadata_docs", f.oldField),
						ctx.db.get("files_pending_plain_text_chunks", f.newText),
						ctx.db.get("files_pending_metadata_docs", f.newField),
					]),
				),
			).toEqual([null, null, null, null]);
		}
		expect(done).toBe(true);
		expect(
			await t.run((ctx) => ctx.db.get("files_nodes", f.node)),
			"the shared workspace retains its saved file",
		).not.toBeNull();
	} finally {
		vi.useRealTimers();
	}
});

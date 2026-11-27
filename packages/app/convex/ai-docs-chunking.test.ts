import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { files_chunk_markdown } from "../server/files-markdown-chunking-mastra.ts";
import { files_chunk_exact_text } from "../server/files-plain-text-chunking.ts";
import { api, internal } from "./_generated/api.js";
import { mock_nodes_content_storage } from "./files_nodes_content.setup.test.ts";
import {
	test_hydrate_text_pages,
	test_convex,
	test_create_saved_text_file,
	test_finish_file_index,
	test_mocks_fill_db_with,
} from "./setup.test.ts";

beforeEach(() => {
	vi.useFakeTimers();
	mock_nodes_content_storage();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

test("native Save replaces exact chunks and their search rows", async () => {
	const t = test_convex({ transactionLimits: true });
	const db = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
	const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
	const nodeId = await test_create_saved_text_file(t, {
		membershipId: db.membershipId,
		path: "/chunked-page.md",
		textContent: "Old markdown chunk",
	});
	expect(
		await asUser.mutation(api.files_nodes_content.set_file_non_collaborative, {
			membershipId: db.membershipId,
			nodeId,
			acknowledgeDropCollaborativeHistory: true,
		}),
	).toHaveProperty("_yay");
	const previousHeadId = await t.run(async (ctx) => (await ctx.db.get("files_nodes", nodeId))!.contentHeadId!);
	const freshText = "# Fresh heading\n\nFresh paragraph";
	expect(
		await asUser.action(api.files_nodes_content.replace_file_content, {
			membershipId: db.membershipId,
			nodeId,
			requestId: "replace-chunks",
			text: freshText,
		}),
	).toHaveProperty("_yay");
	await test_finish_file_index(t, nodeId);
	await t.mutation(internal.files_content_saves.retire, { headId: previousHeadId });
	await t.mutation(internal.files_content_saves.discard, { headId: previousHeadId });
	await t.run(async (ctx) => {
		const node = (await ctx.db.get("files_nodes", nodeId))!;
		const textChunks = await ctx.db
			.query("files_text_chunks")
			.withIndex("by_contentHead_yjsSeq_chunk", (q) => q.eq("contentHeadId", node.contentHeadId!))
			.collect();
		const plainTextChunks = await ctx.db
			.query("files_plain_text_chunks")
			.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
				q
					.eq("organizationId", db.organizationId)
					.eq("workspaceId", db.workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", nodeId),
			)
			.collect();
		expect(
			await ctx.db
				.query("files_text_chunks")
				.withIndex("by_contentHead_yjsSeq_chunk", (q) => q.eq("contentHeadId", previousHeadId))
				.collect(),
		).toEqual([]);
		expect(await test_hydrate_text_pages(ctx.db, textChunks)).toMatchObject(files_chunk_exact_text(freshText));
		const expected = await files_chunk_markdown(freshText);
		if (expected._nay) throw new Error(expected._nay.message);
		expect(plainTextChunks).toHaveLength(expected._yay.length);
		expect(textChunks.every((chunk) => chunk.startIndex >= 0 && chunk.endIndex > chunk.startIndex)).toBe(true);
		for (const [index, chunk] of plainTextChunks.entries()) {
			const textChunk = expected._yay[index]!;
			expect(freshText.slice(chunk.startIndex, chunk.endIndex)).toBe(textChunk.textChunk);
			expect(chunk.plainTextChunk).toBe(textChunk.plainTextChunk);
			expect(chunk).not.toHaveProperty("textChunk");
			expect(chunk).not.toHaveProperty("path");
			expect(chunk).toMatchObject({
				sourceKind: "committed",
				contentHeadId: node.contentHeadId,
				startIndex: textChunk.startIndex,
				endIndex: textChunk.endIndex,
				lineStart: textChunk.lineStart,
				lineEnd: textChunk.lineEnd,
				chunkFlags: textChunk.chunkFlags,
				hasChunkAbove: chunk.chunkIndex > 0,
				hasChunkBelow: chunk.chunkIndex < plainTextChunks.length - 1,
			});
		}
	});
});

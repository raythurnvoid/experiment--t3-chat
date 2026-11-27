import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	files_content_heads_db_for_head,
	files_content_heads_db_insert_text_page,
} from "../server/files-content-heads.ts";
import { files_chunk_exact_text, files_chunk_plain_text } from "../server/files-plain-text-chunking.ts";
import { files_MAX_TEXT_CONTENT_BYTES } from "../shared/files.ts";
import { files_saved_content_collect, files_saved_content_db_text_chunks } from "../server/files-saved-content.ts";
import { api, internal } from "./_generated/api.js";
import { mock_nodes_content_storage } from "./files_nodes_content.setup.test.ts";
import { upsert_pending_update_internal_for_test } from "./files_nodes.setup.test.ts";
import { files_nodes_db_delete_subtree_batch } from "./files_nodes.ts";
import { commit_file_pending_update_upsert_in_db } from "./files_pending_updates.ts";
import {
	test_convex,
	test_create_saved_text_file,
	test_finish_file_index,
	test_mocks_fill_db_with,
	test_move_nodes,
	test_run_with_flush,
	test_spy_handler,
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

test("a draft snippet reads only its selected revision and physical layout", async () => {
	const t = test_convex({ transactionLimits: true });
	const scope = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
	const user = t.withIdentity({ issuer: "https://clerk.test", external_id: scope.userId });
	const nodeId = await test_create_saved_text_file(t, {
		membershipId: scope.membershipId,
		path: "/draft.md",
		textContent: "saved",
	});
	const pending = await upsert_pending_update_internal_for_test(t, {
		...scope,
		nodeId,
		unstagedMarkdown: "# draftneedle",
	});
	if (pending._nay) throw new Error(pending._nay.message);
	const hit = await t.run(async (ctx) => {
		const row = (await ctx.db.query("files_plain_text_chunks").collect()).find((row) => row.sourceKind === "pending");
		if (row?.sourceKind !== "pending") throw new Error("Expected a draft hit");
		await ctx.db.patch("files_plain_text_chunks", row._id, { textChunkId: undefined, startIndex: 2, endIndex: 8 });
		return row;
	});
	const raw = "**ol\r\nd**";
	await test_run_with_flush(t, async (ctx) => {
		for await (const old of ctx.db
			.query("files_text_chunks")
			.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", hit.pendingUpdateId))) {
			await ctx.db.delete("files_text_chunks", old._id);
		}
		const fields = {
			sourceKind: "pending" as const,
			userId: hit.userId,
			target: hit.target,
			organizationId: hit.organizationId,
			workspaceId: hit.workspaceId,
			pendingUpdateId: hit.pendingUpdateId,
			lineStart: 1,
			lineEnd: 2,
			chunkFlags: 0,
		};
		for (const [index, text] of [raw.slice(0, 4), raw.slice(4)].entries()) {
			const page = { ...fields, chunkIndex: index, startIndex: index ? 4 : 0, endIndex: index ? raw.length : 4 };
			await files_content_heads_db_insert_text_page(
				ctx.db,
				{ ...page, proposalRevision: hit.proposalRevision, textChunk: text },
				"migration",
			);
			await files_content_heads_db_insert_text_page(ctx.db, {
				...page,
				proposalRevision: hit.proposalRevision,
				textChunk: "x".repeat(text.length),
			});
			await files_content_heads_db_insert_text_page(
				ctx.db,
				{ ...page, proposalRevision: hit.proposalRevision - 1, textChunk: "y".repeat(text.length) },
				"migration",
			);
		}
		await ctx.db.patch("files_pending_updates", hit.pendingUpdateId, {
			pagedTextRevision: undefined,
			migratedTextRevision: hit.proposalRevision,
		});
	});
	const search = () =>
		user.query(internal.files_nodes.text_search_files, {
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
			userId: scope.userId,
			subject: { kind: "user", userId: scope.userId, plugin: null },
			query: "draftneedle",
			numItems: 10,
			cursor: null,
		});
	expect((await search()).items).toMatchObject([{ textChunk: raw.slice(2, 8) }]);
	await t.run((ctx) =>
		ctx.db.patch("files_pending_updates", hit.pendingUpdateId, { pagedTextRevision: hit.proposalRevision }),
	);
	expect((await search()).items).toMatchObject([{ textChunk: "xxxxxx" }]);
});

test("a draft search keeps its exact Markdown before and after a Move", async () => {
	const t = test_convex({ transactionLimits: true });
	const scope = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
	const user = t.withIdentity({ issuer: "https://clerk.test", external_id: scope.userId });
	const nodeId = await test_create_saved_text_file(t, {
		membershipId: scope.membershipId,
		path: "/source.md",
		textContent: "saved",
	});
	const folder = await user.mutation(api.files_nodes.create_folder_node, {
		membershipId: scope.membershipId,
		parentId: "root",
		path: "/moved",
	});
	if (folder._nay) throw Error(folder._nay.message);
	const raw = "# A **draftneedle** heading\n";
	const written = await upsert_pending_update_internal_for_test(t, { ...scope, nodeId, unstagedMarkdown: raw });
	if (written._nay) throw Error(written._nay.message);
	const search = () =>
		user.query(internal.files_nodes.text_search_files, {
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
			userId: scope.userId,
			subject: { kind: "user", userId: scope.userId, plugin: null },
			query: "draftneedle",
			numItems: 10,
			cursor: null,
		});
	const before = (await search()).items.map(({ path, textChunk }) => ({ path, textChunk }));
	expect(before).toEqual([{ path: "/source.md", textChunk: raw }]);
	const moved = await test_move_nodes(t, user, {
		membershipId: scope.membershipId,
		itemIds: [nodeId],
		targetParentId: folder._yay.nodeId,
	});
	if (moved._nay) throw Error(moved._nay.message);
	expect((await search()).items).toMatchObject([{ path: "/moved/source.md", textChunk: raw }]);
});

test("a draft drain bounds the bodies behind its headers across stale revisions", async ({ task }) => {
	// Leave room to measure the broken drain even when it crosses the native 16 MiB limit.
	const t = test_convex({ transactionLimits: { bytesRead: 64 * 1024 * 1024 } });
	const scope = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
	const nodeId = await test_create_saved_text_file(t, {
		membershipId: scope.membershipId,
		path: "/draft.txt",
		textContent: "saved",
	});
	const written = await upsert_pending_update_internal_for_test(t, { ...scope, nodeId, unstagedMarkdown: "旧" });
	if (written._nay) throw Error(written._nay.message);
	const draft = (await t.run((ctx) => ctx.db.query("files_pending_updates").unique()))!;
	const beforeEdit = 28;
	await t.run(async (ctx) => {
		await ctx.db.patch("files_pending_updates", draft._id, { revision: beforeEdit });
		const row = (await ctx.db
			.query("files_text_chunks")
			.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", draft._id))
			.unique())!;
		await ctx.db.patch("files_text_chunks", row._id, { proposalRevision: beforeEdit });
	});
	// Old small headers can occupy an edit's inline cleanup. New revisions then wait behind them.
	const text = "界".repeat(files_MAX_TEXT_CONTENT_BYTES / 3);
	for (let revision = 1; revision < beforeEdit; revision++)
		await t.run(async (ctx) => {
			const old = String.fromCharCode(0x4e00 + revision) + text.slice(1);
			for (const page of files_chunk_exact_text(old))
				await files_content_heads_db_insert_text_page(ctx.db, {
					organizationId: draft.organizationId,
					workspaceId: draft.workspaceId,
					userId: draft.userId,
					sourceKind: "pending",
					target: draft.target,
					pendingUpdateId: draft._id,
					proposalRevision: revision,
					...page,
				});
			if (revision === 1) {
				const original = (await ctx.db
					.query("files_plain_text_chunks")
					.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", draft._id))
					.unique())!;
				if (original.sourceKind !== "pending") throw Error("Expected a draft search hit");
				const { _id, _creationTime, ...fields } = original;
				// Together with the current hit, search has exactly one inline page and needs no job.
				for (const { textChunk, ...chunk } of files_chunk_plain_text(old).slice(0, 127))
					await ctx.db.insert("files_plain_text_chunks", { ...fields, ...chunk, proposalRevision: revision });
			}
		});
	let editRead = 0;
	test_spy_handler(commit_file_pending_update_upsert_in_db, async (handler, ctx, args) => {
		const result = await handler(ctx, args);
		editRead = (await ctx.meta.getTransactionMetrics()).bytesRead.used;
		return result;
	});
	const edited = await upsert_pending_update_internal_for_test(t, { ...scope, nodeId, unstagedMarkdown: text });
	if (edited._nay) throw Error(edited._nay.message);
	expect(editRead, "the edit retires old bodies inline").toBeGreaterThan(files_MAX_TEXT_CONTENT_BYTES);
	expect(editRead, "inline cleanup fits alongside a full-size draft edit").toBeLessThan(12 * 1024 * 1024);
	const staleBytes = () =>
		t.run(async (ctx) => {
			const rows = await ctx.db
				.query("files_text_chunks")
				.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", draft._id))
				.collect();
			return rows
				.filter((row) => row.sourceKind === "pending" && row.proposalRevision !== beforeEdit + 1)
				.reduce((bytes, row) => bytes + 3 * (row.endIndex - row.startIndex), 0);
		});
	let remaining = await staleBytes();
	const inlineBodyBytes = (beforeEdit - 1) * files_MAX_TEXT_CONTENT_BYTES + 3 - remaining;
	Object.assign(task.meta, { editRead, inlineBodyBytes });
	expect(inlineBodyBytes, "leave room for other drafts in the same expiry batch").toBeLessThan(512 * 1024);
	const queued = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
	expect(queued.some((job) => job.name.includes("drain_pending_update_docs") && job.state.kind === "pending")).toBe(
		true,
	);
	expect(remaining, "the inline delete leaves more than one transaction of old bodies").toBeGreaterThan(
		16 * 1024 * 1024,
	);
	let peakDrainRead = 0;
	while (remaining) {
		const read = await t.run(async (ctx) => {
			await ctx.runMutation(internal.files_pending_updates.drain_pending_update_docs, { pendingUpdateId: draft._id });
			return (await ctx.meta.getTransactionMetrics()).bytesRead.used;
		});
		const next = await staleBytes();
		peakDrainRead = Math.max(peakDrainRead, read);
		Object.assign(task.meta, { editRead, peakDrainRead });
		expect(read, "one exact drain must stay within the read budget").toBeLessThan(2 * 1024 * 1024);
		expect(remaining - next, "one exact drain must bound the bodies it deletes").toBeLessThan(2 * 1024 * 1024);
		expect(next).toBeLessThan(remaining);
		remaining = next;
	}
	const current = await t.run(async (ctx) =>
		files_saved_content_collect(
			files_saved_content_db_text_chunks(ctx.db, {
				...scope,
				pendingUpdateId: draft._id,
				proposalRevision: beforeEdit + 1,
			}),
		),
	);
	expect(current.map((row) => row.textChunk).join("")).toBe(text);
});

test("saved search and tail read exact Markdown across page boundaries", async () => {
	const t = test_convex({ transactionLimits: true });
	const scope = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
	const user = t.withIdentity({ issuer: "https://clerk.test", external_id: scope.userId });
	const nodeId = await test_create_saved_text_file(t, {
		membershipId: scope.membershipId,
		path: "/pages.md",
		textContent: "sample",
	});
	await test_finish_file_index(t, nodeId);
	const raw = "first\r\n" + "α".repeat(15_982) + "**needle**\r\n" + "Z".repeat(24_010) + "last";
	const startIndex = raw.indexOf("**needle**");
	const endIndex = startIndex + "**needle**\r\nZZ".length;
	const pages = files_chunk_plain_text(raw, { maxChunkSize: 16_000 });
	expect(pages.some((page) => page.endIndex > startIndex && page.endIndex < endIndex)).toBe(true);
	const hit = await t.run(async (ctx) => {
		const hit = (await ctx.db.query("files_plain_text_chunks").first())!;
		if (hit.sourceKind !== "committed" || !hit.contentHeadId) throw new Error("Expected saved search");
		await ctx.db.patch("files_plain_text_chunks", hit._id, {
			textChunkId: undefined,
			plainTextChunk: "needle",
			startIndex,
			endIndex,
			lineStart: 2,
			lineEnd: 3,
		});
		return hit;
	});
	const headers = await test_run_with_flush(t, async (ctx) => {
		const head = (await ctx.db.get("files_saved_content_heads", hit.contentHeadId!))!;
		const db = files_content_heads_db_for_head(ctx, head);
		for await (const old of ctx.db
			.query("files_text_chunks")
			.withIndex("by_contentHead_yjsSeq_chunk", (q) => q.eq("contentHeadId", head._id))) {
			await ctx.db.delete("files_text_chunks", old._id);
		}
		const ids = [];
		for (const { plainTextChunk, ...page } of pages) {
			ids.push(
				await files_content_heads_db_insert_text_page(db, {
					organizationId: scope.organizationId,
					workspaceId: scope.workspaceId,
					fileNodeId: nodeId,
					sourceKind: "committed",
					yjsSequence: hit.yjsSequence,
					...page,
				}),
			);
		}
		await ctx.db.patch("files_saved_content_heads", head._id, { pageLayout: true });
		return ids;
	});
	const read = await t.run((ctx) =>
		files_saved_content_collect(files_saved_content_db_text_chunks(ctx.db, { ...scope, nodeId })),
	);
	expect(read.map((row) => row.textChunk).join("")).toBe(raw);
	const needle = raw.slice(startIndex, endIndex);
	const saved = await user.query(api.files_nodes.search_saved, {
		membershipId: scope.membershipId,
		clause: { kind: "content", text: "needle" },
		paginationOpts: { numItems: 10, cursor: null },
	});
	expect(saved.page).toMatchObject([{ textChunk: needle }]);
	const agent = await user.query(internal.files_nodes.text_search_files, {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
		userId: scope.userId,
		subject: { kind: "user", userId: scope.userId, plugin: null },
		savedOnly: true,
		query: "needle",
		numItems: 10,
		cursor: null,
	});
	expect(agent.items).toMatchObject([{ textChunk: needle }]);
	const tail = await user.query(internal.files_nodes.read_committed_file_chunks_line_range, {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
		userId: scope.userId,
		path: "/pages.md",
		startLine: 1,
		maxLines: 1,
		fromEnd: true,
	});
	expect(tail).toMatchObject({
		usable: true,
		content: "Z".repeat(8000) + " …[line truncated to 8000 chars — the full line is 24014+ chars]\n",
		moreLines: true,
	});
	await t.run(async (ctx) => {
		const { _id, _creationTime, ...fields } = (await ctx.db.get("files_saved_content_heads", hit.contentHeadId!))!;
		const current = await ctx.db.insert("files_saved_content_heads", fields);
		await ctx.db.patch("files_nodes", nodeId, { contentHeadId: current });
	});
	const retained = await user.query(api.files_nodes.search_saved, {
		membershipId: scope.membershipId,
		clause: { kind: "content", text: "needle" },
		paginationOpts: { numItems: 10, cursor: null },
	});
	expect(retained.page).toMatchObject([{ textChunk: needle }]);
	const owned = await t.run(async (ctx) =>
		Promise.all(headers.map(async (id) => (await ctx.db.get("files_text_chunks", id))!.textId!)),
	);
	await t.run((ctx) => ctx.db.patch("files_nodes", nodeId, { moveCohortId: undefined, treePath: "/test-pages/" }));
	await test_run_with_flush(t, async (ctx) => {
		await ctx.db.delete("files_plain_text_chunks", hit._id);
		const node = (await ctx.db.get("files_nodes", nodeId))!;
		const step = await files_nodes_db_delete_subtree_batch(ctx, {
			organizationId: node.organizationId,
			workspaceId: node.workspaceId,
			treePathPrefix: node.treePath,
			batchSize: 3,
		});
		expect(step).toEqual({ done: false, deletedCount: 2 });
		const remaining = await Promise.all(headers.map((id) => ctx.db.get("files_text_chunks", id)));
		expect(remaining.filter(Boolean)).toHaveLength(headers.length - 1);
		for (const page of remaining) if (page) await ctx.db.delete("files_text_chunks", page._id);
	});
	expect(await t.run((ctx) => Promise.all(owned.map((id) => ctx.db.get("files_text_bodies", id))))).toEqual(
		owned.map(() => null),
	);
});

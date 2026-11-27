import { expect, test } from "vitest";
import { internal } from "./_generated/api.js";
import { fixture } from "./files_pending_overlay.setup.test.ts";
import { archive, purge, purge_job, read_activity, run_to_end, step } from "./files_archive_runs.setup.test.ts";
import { upsert_pending_update_internal_for_test } from "./files_nodes.setup.test.ts";
import { mock_nodes_content_storage } from "./files_nodes_content.setup.test.ts";
import { files_content_heads_db_insert_text_page, files_content_heads_db_wrap } from "../server/files-content-heads.ts";
import { files_chunk_plain_text } from "../server/files-plain-text-chunking.ts";
import { files_chunk_markdown_bounds } from "../server/files-markdown-chunking-mastra.ts";
import { files_pending_update_index_revision } from "../shared/files.ts";
import { test_create_saved_text_file, test_finish_file_index, test_spy_handler } from "./setup.test.ts";
import * as migration from "./exact_migration.ts";
import { vi } from "vitest";
import { getDocumentSize } from "convex/values";
import { crypto_sha256_hex } from "../server/crypto-utils.ts";
import { files_index_db_request } from "../server/files-index.ts";
import type { Id } from "./_generated/dataModel.js";

async function migrate_owner(
	t: Awaited<ReturnType<typeof fixture>>["t"],
	id: Id<"files_saved_content_heads"> | Id<"files_pending_updates">,
) {
	const result = await t.action(internal.exact_migration.migrate, { id });
	await t.mutation(internal.exact_migration.publish, {
		...result.guard,
		count: result.pages,
		before: result.before,
		after: result.after,
	});
	return result;
}

test("tail reads the complete last Markdown line before and after migration", async ({ onTestFinished }) => {
	vi.useFakeTimers();
	mock_nodes_content_storage();
	onTestFinished(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});
	const f = await fixture(true);
	const line = "first word " + "middle ".repeat(425) + "last word\n";
	const markdown = "# Heading\n" + line;
	const nodeId = await test_create_saved_text_file(f.t, {
		membershipId: f.db.membershipId,
		path: "/tail.md",
		textContent: markdown,
	});
	await test_finish_file_index(f.t, nodeId);
	const node = (await f.t.run((ctx) => ctx.db.get("files_nodes", nodeId)))!;
	const id = node.contentHeadId!;
	const chunks = (await files_chunk_markdown_bounds(markdown))._yay!;
	expect(chunks.length).toBeGreaterThan(2);
	await f.t.run(async (ctx) => {
		for await (const old of ctx.db
			.query("files_text_chunks")
			.withIndex("by_contentHead_yjsSeq_chunk", (q) => q.eq("contentHeadId", id))) {
			await files_content_heads_db_wrap(ctx).db.delete("files_text_chunks", old._id);
		}
		await ctx.db.patch("files_saved_content_heads", id, { pageLayout: undefined });
		for (const chunk of chunks) {
			await ctx.db.insert("files_text_chunks", {
				...chunk,
				sourceKind: "committed",
				organizationId: node.organizationId,
				workspaceId: node.workspaceId,
				fileNodeId: node._id,
				contentHeadId: id,
			});
		}
	});
	const read = () =>
		f.asU.query(internal.files_nodes.read_committed_file_chunks_line_range, {
			...f.u,
			path: "/tail.md",
			startLine: 1,
			maxLines: 1,
			fromEnd: true,
		});
	expect(await read(), "legacy tail keeps the first words").toMatchObject({ usable: true, content: line });
	await migrate_owner(f.t, id);
	expect(await read(), "migrated tail keeps the first words").toMatchObject({ usable: true, content: line });
});

test("staging survives a restart and a changed source blocks the old switch", async () => {
	const f = await fixture(true);
	const node = await f.saved(null, "history.md");
	const id = node.contentHeadId!;
	const text = ("z".repeat(7996) + "😀\r\n").repeat(12);
	const raw = files_chunk_plain_text(text);
	const first = await f.t.run(async (ctx) => {
		await ctx.db.patch("files_saved_content_heads", id, { pageLayout: undefined });
		let first;
		for (const { plainTextChunk: _, ...chunk } of raw) {
			const row = await ctx.db.insert("files_text_chunks", {
				...chunk,
				sourceKind: "committed",
				organizationId: node.organizationId,
				workspaceId: node.workspaceId,
				fileNodeId: node._id,
				contentHeadId: id,
			});
			first ??= row;
		}
		return first!;
	});
	const api = internal.exact_migration;
	await expect(f.t.mutation(api.preview_stage, { id })).rejects.toThrow("Rolled back exact stage");
	expect(await f.t.run((ctx) => ctx.db.query("files_text_bodies").first())).toBeNull();
	expect((await f.t.run((ctx) => ctx.db.get("files_saved_content_heads", id)))?.exactMigration).toBeUndefined();
	const staged = await f.t.action(api.migrate, { id });
	expect(staged.before).toBe(await crypto_sha256_hex(text));
	expect(staged.pages).toBeGreaterThan(4);
	const head = await f.t.run((ctx) => ctx.db.get("files_saved_content_heads", id));
	expect(head?.pageLayout, "the source still serves while the runner records the hashes").toBeUndefined();
	const rows = await f.t.run((ctx) =>
		ctx.db
			.query("files_text_chunks")
			.withIndex("by_contentHead_yjsSeq_chunk", (q) => q.eq("contentHeadId", id).eq("pageLayout", undefined))
			.collect(),
	);
	expect(rows.map((row) => row.textChunk).join("")).toBe(text);
	const args = await f.t.mutation(api.begin, { id });
	while (!(await f.t.mutation(api.reset, args))) {
		/* Resume a partially staged owner. */
	}
	await f.t.mutation(api.freeze, { ...args, count: 0 });
	await f.t.run(async (ctx) => {
		const db = files_content_heads_db_wrap(ctx).db;
		await db.patch("files_text_chunks", first, { textChunk: "X" + raw[0]!.textChunk.slice(1) });
	});
	await expect(
		f.t.mutation(api.publish, { ...args, before: staged.before, after: staged.after, count: 0 }),
	).rejects.toThrow("Source changed");
	const done = await migrate_owner(f.t, id);
	expect(done.before).toBe(done.after);
	expect(done.before).not.toBe(staged.before);
	const after = await f.t.run(async (ctx) => {
		const head = await ctx.db.get("files_saved_content_heads", id);
		const headers = await ctx.db
			.query("files_text_chunks")
			.withIndex("by_contentHead_yjsSeq_chunk", (q) => q.eq("contentHeadId", id).eq("pageLayout", head!.pageLayout))
			.collect();
		return {
			head,
			text: (
				await Promise.all(headers.map(async (row) => (await ctx.db.get("files_text_bodies", row.textId!))!.text))
			).join(""),
		};
	});
	expect(after.head?.pageLayout).toBe("migration");
	expect(after.text).toBe("X" + text.slice(1));
});

test("a 896112-byte source uses 112 exact pages and bounded mutations", async ({ task }) => {
	const f = await fixture(true);
	const node = await f.saved(null, "large.txt");
	const id = node.contentHeadId!;
	const text = ("a".repeat(8000) + "\n").repeat(112);
	const chunks = files_chunk_plain_text(text);
	await f.t.run((ctx) => ctx.db.patch("files_saved_content_heads", id, { pageLayout: undefined }));
	for (let i = 0; i < chunks.length; i += 20)
		await f.t.run(async (ctx) => {
			for (const { plainTextChunk: _, ...chunk } of chunks.slice(i, i + 20))
				await ctx.db.insert("files_text_chunks", {
					...chunk,
					sourceKind: "committed",
					contentHeadId: id,
					fileNodeId: node._id,
					organizationId: node.organizationId,
					workspaceId: node.workspaceId,
				});
		});
	const cost = { calls: 0, read: 0, written: 0, peakRead: 0, peakWritten: 0, maxDocs: 0 };
	for (const name of ["begin", "reset", "read", "stage", "freeze", "publish"] as const)
		test_spy_handler(migration[name], async (handler, ctx, args) => {
			const before = await ctx.meta.getTransactionMetrics();
			const result = await handler(ctx, args);
			const after = await ctx.meta.getTransactionMetrics();
			const read = after.bytesRead.used - before.bytesRead.used,
				written = after.bytesWritten.used - before.bytesWritten.used;
			cost.calls++;
			cost.read += read;
			cost.written += written;
			cost.peakRead = Math.max(cost.peakRead, read);
			cost.peakWritten = Math.max(cost.peakWritten, written);
			cost.maxDocs = Math.max(cost.maxDocs, after.documentsWritten.used - before.documentsWritten.used);
			return result;
		});
	try {
		const result = await migrate_owner(f.t, id);
		expect(result.pages).toBe(112);
		Object.assign(task.meta, { cost });
		const storage = { oldHeaders: 0, newHeaders: 0, bodies: 0 };
		for (const table of ["files_text_chunks", "files_text_bodies"] as const) {
			let cursor: string | null = null;
			for (;;) {
				const result: { done: boolean; cursor: string } = await f.t.run(async (ctx) => {
					const page = await ctx.db.query(table).paginate({ numItems: 24, cursor });
					for (const row of page.page) {
						// The pinned schema has ten paid header indexes and no paid body index.
						if ("text" in row) storage.bodies += getDocumentSize(row);
						else storage[row.pageLayout ? "newHeaders" : "oldHeaders"] += 11 * getDocumentSize(row);
					}
					return { done: page.isDone, cursor: page.continueCursor };
				});
				if (result.done) break;
				cursor = result.cursor;
			}
		}
		Object.assign(task.meta, { estimatedStorage: storage });
		expect(cost.peakRead, JSON.stringify(cost)).toBeLessThan(512 * 1024);
		expect(cost.peakWritten).toBeLessThan(256 * 1024);
		expect(cost.maxDocs).toBeLessThan(32);
	} finally {
		vi.restoreAllMocks();
	}
});

test("a metadata-only draft switches its effective revision and keeps old work separate", async () => {
	const f = await fixture(true);
	await f.create_private("/draft.md");
	const text = "before\r\n" + "文".repeat(32_005) + "😀after";
	const chunks = files_chunk_plain_text(text);
	const id = await f.t.run(async (ctx) => {
		const doc = (await ctx.db.query("files_pending_updates").first())!;
		const rev = files_pending_update_index_revision(doc);
		await ctx.db.patch("files_pending_updates", doc._id, {
			revision: rev + 1,
			indexRevision: { proposal: rev + 1, docs: rev },
			pagedTextRevision: undefined,
		});
		const fields = {
			sourceKind: "pending" as const,
			organizationId: doc.organizationId,
			workspaceId: doc.workspaceId,
			userId: doc.userId,
			target: doc.target,
			pendingUpdateId: doc._id,
			proposalRevision: rev,
		};
		for (const { plainTextChunk, ...chunk } of chunks) {
			const textChunkId = await ctx.db.insert("files_text_chunks", { ...fields, ...chunk });
			const { textChunk: _, ...positions } = chunk;
			await ctx.db.insert("files_plain_text_chunks", {
				...fields,
				...positions,
				textChunkId,
				plainTextChunk,
				hasChunkAbove: chunk.chunkIndex > 0,
				hasChunkBelow: chunk.chunkIndex < chunks.length - 1,
			});
		}
		return doc._id;
	});
	const api = internal.exact_migration;
	await migrate_owner(f.t, id);
	const updated = await f.t.run((ctx) => ctx.db.get("files_pending_updates", id));
	expect(updated!.migratedTextRevision).toBe(updated!.revision - 1);
	expect(files_pending_update_index_revision(updated!)).toBe(updated!.revision - 1);
	const attempt = "draft";
	const audit = await f.t.mutation(api.census_start, {
		attempt,
		bridgePushId: "fixture",
		pushedAt: Date.now() - 601_000,
	});
	while (!(await f.t.mutation(api.census, { id: audit, attempt, jobsChecked: true })).done) {
		/* Resume from the stored cursor. */
	}
	const rows = await f.t.run(async (ctx) => {
		const headers = await ctx.db
			.query("files_text_chunks")
			.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", id))
			.collect();
		const links = await ctx.db.query("files_plain_text_chunks").collect();
		return {
			clean: links.every((row) => row.textChunkId === undefined),
			pageCount: headers.length,
			text: (
				await Promise.all(headers.map(async (row) => (await ctx.db.get("files_text_bodies", row.textId!))!.text))
			).join(""),
		};
	});
	expect(rows.clean).toBe(true);
	expect(rows.pageCount).toBeLessThan(chunks.length);
	expect(rows.text).toBe(text);
});

async function censusFixture() {
	const f = await fixture(true);
	const node = await f.saved(null, "body.txt");
	const fields = {
		organizationId: node.organizationId,
		workspaceId: node.workspaceId,
		fileNodeId: node._id,
		contentHeadId: node.contentHeadId!,
		sourceKind: "committed" as const,
		chunkIndex: 0,
		startIndex: 0,
		endIndex: 4,
		lineStart: 1,
		lineEnd: 1,
		chunkFlags: 0,
		textChunk: "text",
	};
	const insert = () =>
		f.t.run((ctx) => files_content_heads_db_insert_text_page(files_content_heads_db_wrap(ctx).db, fields));
	const headerId = await insert();
	const bodyId = (await f.t.run((ctx) => ctx.db.get("files_text_chunks", headerId)))!.textId!;
	await f.t.run((ctx) => ctx.db.patch("files_text_bodies", bodyId, { auditHeaderId: undefined }));
	const attempt = "body-audit";
	const id = await f.t.mutation(internal.exact_migration.census_start, {
		attempt,
		bridgePushId: "fixture",
		pushedAt: Date.now() - 601_000,
	});
	const tick = () => f.t.mutation(internal.exact_migration.census, { id, attempt, jobsChecked: true });
	return { f, insert, fields, headerId, bodyId, id, tick };
}

test("the Save census skips completed receipts in its first page", async () => {
	const { f, fields, tick } = await censusFixture();
	await f.t.run(async (ctx) => {
		for (let i = 0; i < 17; ++i) {
			await ctx.db.insert("files_content_save_requests", {
				organizationId: f.db.organizationId, workspaceId: f.db.workspaceId,
				userId: f.db.userId, fileNodeId: fields.fileNodeId, requestId: String(i),
				requestHash: "done", textByteSize: 4, expiresAt: null,
				progress: { state: "committed", contentRevision: i + 1, committedAt: Date.now() },
			});
		}
	});
	expect((await tick()).phase, "completed Saves do not use a census page").toBe(-4);
});

test("a rename created during the census needs no exact pages", async () => {
	const { f, fields, tick } = await censusFixture();
	while ((await tick()).phase !== 3) {
		/* Reach the draft check with no draft at discovery time. */
	}
	const target = { kind: "saved" as const, id: fields.fileNodeId };
	await f.draft_move(target, { kind: "root" }, "renamed.txt");
	const proposal = await f.proposal_of(target);
	expect(proposal.content).toBeUndefined();
	expect(proposal.pagedTextRevision).toBeUndefined();
	await expect(tick()).resolves.toMatchObject({ phase: 4 });
});

test("a saved head with two offset spaces stops before staging either sequence", async () => {
	const { f, fields, headerId } = await censusFixture();
	await f.t.run(async (ctx) => {
		const { textId } = (await ctx.db.get("files_text_chunks", headerId))!;
		await ctx.db.delete("files_text_chunks", headerId);
		await ctx.db.delete("files_text_bodies", textId!);
		await ctx.db.patch("files_saved_content_heads", fields.contentHeadId, { pageLayout: undefined });
		for (const yjsSequence of [1, 2]) await ctx.db.insert("files_text_chunks", { ...fields, yjsSequence });
	});
	await expect(
		f.t.action(internal.exact_migration.migrate, { id: fields.contentHeadId }),
	).rejects.toThrow("Unserved owner");
	expect(
		(await f.t.run((ctx) => ctx.db.get("files_saved_content_heads", fields.contentHeadId)))?.exactMigration,
	).toBeUndefined();
});

test("the bridge index worker stops before joining two saved text sequences", async () => {
	const { f, fields, headerId } = await censusFixture();
	const archived = { t: f.t, db: f.db, asOwner: f.asU };
	const moved = await archive(archived, [fields.fileNodeId]);
	if (moved._nay) throw Error(moved._nay.message);
	if (moved._yay) await run_to_end(archived, moved._yay);
	await f.t.run(async (ctx) => {
		await files_content_heads_db_wrap(ctx).db.delete("files_text_chunks", headerId);
		await ctx.db.patch("files_saved_content_heads", fields.contentHeadId, {
			pageLayout: undefined,
			textKind: "plain_text",
		});
		for (const yjsSequence of [1, 2]) await ctx.db.insert("files_text_chunks", { ...fields, yjsSequence });
		await files_index_db_request(ctx, { nodeId: fields.fileNodeId });
	});
	await f.t.mutation(internal.files_index.start, { nodeId: fields.fileNodeId });
	const run = await f.t.run((ctx) => ctx.db.query("files_index_runs").unique());
	if (!run) throw Error("The fixture must start the saved index run.");
	await expect(
		f.t.query(internal.files_index.read_text, { runId: run._id, step: run.step, generation: run.generation, cursor: null }),
	).rejects.toThrow("multiple saved text sequences");
	const guard = { runId: run._id, step: run.step, generation: run.generation };
	await expect(f.t.action(internal.files_index.prepare_candidates, guard)).rejects.toThrow(
		"multiple saved text sequences",
	);
	const job = await purge_job(archived, (await purge(archived, [fields.fileNodeId])).runId);
	expect(await f.t.run((ctx) => ctx.db.query("files_text_chunks").collect())).toHaveLength(2);
	const canceled = await f.t.run((ctx) => ctx.db.get("files_index_runs", run._id));
	expect(canceled, "purge must fence a failed mixed-sequence worker").toMatchObject({
		aborting: true,
		phase: "cleanup_candidates",
	});
	expect(await f.t.query(internal.files_index.read_text, { ...guard, cursor: null })).toBeNull();
	await f.t.mutation(internal.files_index.advance, {
		...guard,
		step: canceled!.step,
		generation: canceled!.generation,
	});
	await step(archived, job.runId);
	expect((await read_activity(archived, job.activityId)).status).toBe("succeeded");
	expect(await f.t.run((ctx) => ctx.db.get("files_nodes", fields.fileNodeId))).toBeNull();
});

test("online census allows concurrent deletes and stamps new rows past the cutoff", async () => {
	const { f, insert, headerId, bodyId, tick } = await censusFixture();
	while ((await tick()).phase !== 1) {
		/* Stop after the body claim commits. */
	}
	expect((await f.t.run((ctx) => ctx.db.get("files_text_bodies", bodyId)))?.auditHeaderId).toBe(headerId);
	await f.t.run((ctx) => files_content_heads_db_wrap(ctx).db.delete("files_text_chunks", headerId));
	const newer = await insert();
	while (!(await tick()).done) {
		/* The reverse range may now be empty. */
	}
	const rows = await f.t.run((ctx) => ctx.db.query("files_text_bodies").collect());
	expect(rows.map((row) => row.auditHeaderId)).toEqual([newer]);
});

test("the body census claims full UTF-8 pages within the mutation budget", async ({ task }) => {
	const { f, fields, id, tick } = await censusFixture();
	for (let i = 1; i <= 8; i++)
		await f.t.run(async (ctx) => {
			const header = await files_content_heads_db_insert_text_page(files_content_heads_db_wrap(ctx).db, {
				...fields,
				textChunk: "文".repeat(16000),
				startIndex: 4 + (i - 1) * 16000,
				endIndex: 4 + i * 16000,
				chunkIndex: i,
			});
			const body = (await ctx.db.get("files_text_chunks", header))!.textId!;
			await ctx.db.patch("files_text_bodies", body, { auditHeaderId: undefined });
		});
	const peak = { read: 0, written: 0, docs: 0 };
	test_spy_handler(migration.census, async (handler, ctx, args) => {
		const job = await ctx.db.get("files_exact_migration_audit", id);
		const before = await ctx.meta.getTransactionMetrics(),
			result = await handler(ctx, args),
			after = await ctx.meta.getTransactionMetrics();
		if (job?.phase === 0 || job?.phase === 1) {
			peak.read = Math.max(peak.read, after.bytesRead.used - before.bytesRead.used);
			peak.written = Math.max(peak.written, after.bytesWritten.used - before.bytesWritten.used);
			peak.docs = Math.max(peak.docs, after.documentsWritten.used - before.documentsWritten.used);
		}
		return result;
	});
	try {
		while (!(await tick()).done) {
			/* Every step reads its own durable cursor. */
		}
		Object.assign(task.meta, { peak });
		expect(peak.read).toBeLessThan(600_000);
		expect(peak.written).toBeLessThan(410_000);
		expect(peak.docs).toBeLessThanOrEqual(9);
	} finally {
		vi.restoreAllMocks();
	}
});

test("two headers cannot claim one body, including when the header count matches the body count", async () => {
	const { f, headerId, bodyId, id, tick } = await censusFixture();
	await f.t.run(async (ctx) => {
		const { _id, _creationTime, ...doc } = (await ctx.db.get("files_text_chunks", headerId))!;
		await ctx.db.insert("files_text_chunks", doc);
		await ctx.db.insert("files_text_bodies", { text: "text" });
	});
	while ((await tick()).phase !== 0) {
		/* Complete the cleanup passes. */
	}
	await expect(tick()).rejects.toThrow("Duplicate body claim");
	expect((await f.t.run((ctx) => ctx.db.get("files_exact_migration_audit", id)))?.phase).toBe(0);
	expect((await f.t.run((ctx) => ctx.db.get("files_text_bodies", bodyId)))?.auditHeaderId).toBeUndefined();
});

test("reverse census rejects an unclaimed body and does not advance past it", async () => {
	const { f, id, tick } = await censusFixture();
	await f.t.run((ctx) => ctx.db.insert("files_text_bodies", { text: "orphan" }));
	while ((await tick()).phase !== 1) {
		/* Verify all forward claims first. */
	}
	await expect(tick()).rejects.toThrow("Dangling exact body");
	expect((await f.t.run((ctx) => ctx.db.get("files_exact_migration_audit", id)))?.phase).toBe(1);
});

test("reverse census rejects a body pointing at another header and delete cannot steal a body", async () => {
	const { f, bodyId, headerId, insert, tick } = await censusFixture();
	const other = await insert();
	while ((await tick()).phase !== 1) {
		/* Inject a broken reverse pointer after the forward pass. */
	}
	await f.t.run((ctx) => ctx.db.patch("files_text_bodies", bodyId, { auditHeaderId: other }));
	await expect(tick()).rejects.toThrow("Dangling exact body");
	await expect(
		f.t.run((ctx) => files_content_heads_db_wrap(ctx).db.delete("files_text_chunks", headerId)),
	).rejects.toThrow("different owner");
	expect(await f.t.run((ctx) => ctx.db.get("files_text_bodies", bodyId))).not.toBeNull();
});

test("editing an empty legacy draft clears its migration token", async () => {
	vi.useFakeTimers();
	mock_nodes_content_storage();
	try {
		const f = await fixture(true);
		const nodeId = await test_create_saved_text_file(f.t, {
			membershipId: f.db.membershipId,
			path: "/empty-draft.md",
			textContent: "saved",
		});
		const target = { kind: "saved" as const, id: nodeId };
		await f.draft_move(target, { kind: "root" }, "renamed.md");
		const proposal = await f.proposal_of(target);
		await f.t.run((ctx) => ctx.db.patch("files_pending_updates", proposal._id, { pagedTextRevision: undefined }));
		await f.t.mutation(internal.exact_migration.begin, { id: proposal._id });
		const edit = await upsert_pending_update_internal_for_test(f.t, {
			...f.u,
			nodeId,
			unstagedMarkdown: "# New draft",
		});
		if (edit._nay) throw Error(edit._nay.message);
		const edited = await f.proposal_of(target);
		expect(edited.pagedTextRevision).toBe(files_pending_update_index_revision(edited));
		expect(edited.exactMigration).toBeUndefined();
		const resumed = f.t.query(internal.files_move_pages.pending_chunks, {
			pendingUpdateId: edited._id,
			cursor: "old index position",
		});
		await expect(resumed, "old Move workers restart at the remaining untagged draft text").resolves.toMatchObject({
			page: [expect.objectContaining({ pendingUpdateId: edited._id, proposalRevision: edited.pagedTextRevision })],
		});
		await test_finish_file_index(f.t, nodeId);
		const attempt = "edit-empty";
		const id = await f.t.mutation(internal.exact_migration.census_start, {
			attempt,
			bridgePushId: "fixture",
			pushedAt: Date.now() - 601_000,
		});
		let progress;
		do {
			progress = await f.t.mutation(internal.exact_migration.census, { id, attempt, jobsChecked: true });
		} while (!progress.done);
		expect(progress.phase).toBe(6);
	} finally {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	}
});

test("Accept can finish while a draft has a migration token", async () => {
	const f = await fixture(true);
	const node = await f.saved(null, "before-copy.md");
	const target = { kind: "saved" as const, id: node._id };
	await f.draft_move(target, { kind: "root" }, "after-copy.md");
	const proposal = await f.proposal_of(target);
	await f.t.run((ctx) => ctx.db.patch("files_pending_updates", proposal._id, { pagedTextRevision: undefined }));
	const guard = await f.t.mutation(internal.exact_migration.begin, { id: proposal._id });
	expect(guard.token).toBeTruthy();
	vi.useFakeTimers();
	try {
		await expect(f.review("accept", [proposal])).resolves.toBeUndefined();
	} finally {
		vi.useRealTimers();
	}
	const unit = await f.t.run((ctx) => ctx.db.query("files_pending_update_run_units").first());
	expect(unit?.status, unit?.errorMessage ?? undefined).toBe("completed");
	expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", proposal._id))).toBeNull();
});

test("a preparing source blocks cutover", async () => {
	const f = await fixture(true);
	const node = await f.saved(null, "pending.txt");
	const id = node.contentHeadId!;
	await f.t.run((ctx) => ctx.db.patch("files_saved_content_heads", id, { pageLayout: undefined, ready: false }));
	await expect(f.t.mutation(internal.exact_migration.begin, { id })).rejects.toThrow("preparation or retirement");
});

test("the census waits at phase five for the indexed scheduler checks", async () => {
	const f = await fixture(true);
	const attempt = "scheduler-check";
	const id = await f.t.mutation(internal.exact_migration.census_start, {
		attempt,
		bridgePushId: "fixture",
		pushedAt: Date.now() - 601_000,
	});
	await f.t.run((ctx) => ctx.db.patch("files_exact_migration_audit", id, { phase: 5 }));
	await expect(f.t.action(internal.exact_migration.census_batch, { id, attempt })).resolves.toMatchObject({
		phase: 5,
		done: false,
	});
	await expect(
		f.t.mutation(internal.exact_migration.census, { id, attempt, jobsChecked: true }),
	).resolves.toMatchObject({ phase: 6, done: true });
});

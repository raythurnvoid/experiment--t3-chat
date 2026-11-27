import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getDocumentSize } from "convex/values";
import {
	files_content_heads_db_note_untagged_metadata,
	files_content_heads_db_wrap,
} from "../server/files-content-heads.ts";
import { test_create_saved_placement_fixture } from "../server/files-saved-placement.test-fixtures.ts";
import { files_view_marks_db_drain_page } from "../server/files-view-marks.ts";
import { files_STORED_PATH_MAX_LENGTH } from "../shared/files.ts";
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

test("Move cleanup pages count source bytes for long stored paths", async ({ task }) => {
	const f = await test_create_saved_placement_fixture({
		transactionLimits: true,
		beforeMove: async ({ t, db, nodeId }) => {
			const user = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
			const saved = await user.mutation(api.files_metadata.set_entries, {
				membershipId: db.membershipId,
				fileNodeId: nodeId,
				metadataYaml: "mark: value",
			});
			if (saved._nay) throw Error(saved._nay.message);
			await test_finish_file_index(t, nodeId);
		},
	});
	// A metadata row keeps one tree path. All 64 rows on a Move page now fit under 1 MiB.
	const path = ("/" + "界".repeat(239)).repeat(18).slice(0, files_STORED_PATH_MAX_LENGTH);
	const tag = { cohortId: f.cohortId, view: "before" } as const;
	await f.t.run(async (ctx) => {
		const { db } = files_content_heads_db_wrap(ctx);
		const original = (await db.query("files_metadata_docs").first())!;
		const { _id, _creationTime, ...fields } = original;
		for (let i = 0; i < 65; i++)
			await db.insert("files_metadata_docs", {
				...fields,
				treePath: path,
				fieldPath: "metadata.field" + i,
				moveView: tag,
			});
	});
	const small = await f.t.run((ctx) =>
		files_view_marks_db_drain_page(ctx.db, "files_metadata_docs", f.cohortId, "before", 64, 512 * 1024),
	);
	const smallBytes = small.page.reduce((size, row) => size + getDocumentSize(row), 0);
	expect(smallBytes, "the byte limit counts source rows reached through marks").toBeLessThan(512 * 1024 + 16 * 1024);
	expect(smallBytes).toBeGreaterThanOrEqual(512 * 1024);
	let total = 0;
	let peakRead = 0;
	let pages = 0;
	for (;;) {
		const result = await f.t.run(async (ctx) => {
			const page = await ctx.runQuery(internal.files_move_pages.side_cleanup, {
				...tag,
				family: "files_metadata_docs",
				cursor: null,
			});
			const bytes = page.page.reduce((size, row) => size + getDocumentSize(row), 0);
			const { db } = files_content_heads_db_wrap(ctx);
			for (const row of page.page) {
				const id = db.normalizeId("files_metadata_docs", row._id)!;
				await db.delete("files_metadata_docs", id);
			}
			return {
				count: page.page.length,
				done: page.isDone,
				bytes,
				read: (await ctx.meta.getTransactionMetrics()).bytesRead.used,
			};
		});
		pages++;
		peakRead = Math.max(peakRead, result.read);
		total += result.count;
		if (pages === 1) {
			expect(result.done, "one source row remains behind the first mark page").toBe(false);
			expect(result.count).toBe(64);
			expect(result.bytes).toBeLessThan(1024 * 1024);
		}
		if (result.done) break;
		expect(result.count).toBeGreaterThan(0);
	}
	expect(total).toBe(65);
	expect(pages).toBe(2);
	expect(peakRead).toBeLessThan(4 * 1024 * 1024);
	Object.assign(task.meta, { pages, peakRead });
});

test("a stale outer metadata read cannot skip a mark after serial or parallel tag changes", async () => {
	const f = await test_create_saved_placement_fixture({
		beforeMove: async ({ t, nodeId, db }) => {
			const user = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
			const saved = await user.mutation(api.files_metadata.set_entries, {
				membershipId: db.membershipId,
				fileNodeId: nodeId,
				metadataYaml: "mark: value",
			});
			if (saved._nay) throw Error(saved._nay.message);
			await test_finish_file_index(t, nodeId);
		},
	});
	await f.t.run(async (ctx) => {
		const { db, runMutation } = files_content_heads_db_wrap(ctx);
		const { _id, _creationTime, ...source } = (await db.query("files_metadata_docs").first())!;
		const mark = (id: typeof _id) =>
			db
				.query("files_view_marks")
				.withIndex("by_row", (q) => q.eq("rowId", id))
				.unique();
		const before = { cohortId: f.cohortId, view: "before" } as const;
		const after = { ...before, view: "after" } as const;
		for (const parallel of [false, true]) {
			const id = await db.insert("files_metadata_docs", { ...source, moveView: undefined });
			files_content_heads_db_note_untagged_metadata(db, id);
			const first = db.patch("files_metadata_docs", id, { moveView: before });
			if (!parallel) await first;
			await Promise.all([first, db.patch("files_metadata_docs", id, { moveView: after })]);
			expect(await mark(id)).toMatchObject((await db.get("files_metadata_docs", id))!.moveView!);
			files_content_heads_db_note_untagged_metadata(db, id);
			await db.delete("files_metadata_docs", id);
			expect(await mark(id), "the stale read must not leave a mark behind").toBeNull();
		}
		const id = await db.insert("files_metadata_docs", { ...source, moveView: undefined });
		files_content_heads_db_note_untagged_metadata(db, id);
		// A child uses its own writer. The parent's earlier read cannot describe that writer's tag.
		await runMutation(internal.files_pending_updates.cleanup_expired_pending_state_rows, {
			_test_disableReschedule: true,
		});
		await files_content_heads_db_wrap(ctx).db.patch("files_metadata_docs", id, { moveView: before });
		files_content_heads_db_note_untagged_metadata(db, id);
		await db.delete("files_metadata_docs", id);
		expect(await mark(id), "a child can change the mark").toBeNull();
	});
});

test("source insert, clear, replace and delete keep exactly one mark per tagged row", async () => {
	const f = await test_create_saved_placement_fixture({
		beforeMove: async ({ t, nodeId }) => {
			await test_finish_file_index(t, nodeId);
			expect(
				await t.run((ctx) => ctx.db.query("files_view_marks").first()),
				"a finished index clears its marks",
			).toBeNull();
		},
	});
	await f.t.run(async (ctx) => {
		const { db } = files_content_heads_db_wrap(ctx);
		const source = (await db.query("files_plain_text_chunks").first())!;
		const { _id, _creationTime, ...fields } = source;
		const before = { cohortId: f.cohortId, view: "before" } as const;
		const after = { ...before, view: "after" } as const;
		const id = await db.insert("files_plain_text_chunks", { ...fields, moveView: before });
		const marks = () =>
			db
				.query("files_view_marks")
				.withIndex("by_row", (q) => q.eq("rowId", id))
				.collect();
		expect(await marks(), "a tagged insert creates its mark").toMatchObject([
			{ rowTable: "files_plain_text_chunks", ...before },
		]);
		await db.patch("files_plain_text_chunks", id, { moveView: undefined });
		expect(await marks()).toEqual([]);
		await Promise.all([
			db.patch("files_plain_text_chunks", id, { moveView: before }),
			db.patch("files_plain_text_chunks", id, { moveView: after }),
		]);
		const tagged = await db.get("files_plain_text_chunks", id);
		expect(await marks(), "parallel tag changes leave a single matching mark").toMatchObject([tagged!.moveView!]);
		await db.patch("files_plain_text_chunks", id, { moveView: before });
		await db.replace("files_plain_text_chunks", id, { ...fields, moveView: after });
		expect(await marks()).toMatchObject([after]);
		await db.delete("files_plain_text_chunks", id);
		expect(await marks(), "a direct source delete removes its mark").toEqual([]);
	});
});

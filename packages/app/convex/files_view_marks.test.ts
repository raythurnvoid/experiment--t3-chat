import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	files_content_heads_db_note_untagged_metadata,
	files_content_heads_db_wrap,
} from "../server/files-content-heads.ts";
import { test_create_saved_placement_fixture } from "../server/files-saved-placement.test-fixtures.ts";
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
		beforeMove: ({ t, nodeId }) => test_finish_file_index(t, nodeId),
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
		await db.patch("files_plain_text_chunks", id, { moveView: before });
		await db.replace("files_plain_text_chunks", id, { ...fields, moveView: after });
		expect(await marks()).toMatchObject([after]);
		await db.delete("files_plain_text_chunks", id);
		expect(await marks(), "a direct source delete removes its mark").toEqual([]);
	});
});

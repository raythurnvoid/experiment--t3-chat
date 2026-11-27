import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FunctionArgs } from "convex/server";
import type { Doc } from "./_generated/dataModel.js";
import { stage_candidates } from "./files_index.ts";
import { api, internal } from "./_generated/api.js";
import { files_index_db_request } from "../server/files-index.ts";
import { mock_nodes_content_storage } from "./files_nodes_content.setup.test.ts";
import { fixture } from "./files_pending_overlay.setup.test.ts";
import {
	test_convex,
	test_create_saved_text_file,
	test_finish_file_index,
	test_mocks_fill_db_with,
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

test("a running metadata worker and the path migration keep every other field", async () => {
	const t = test_convex({ transactionLimits: true });
	const db = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
	const nodeId = await test_create_saved_text_file(t, {
		membershipId: db.membershipId,
		path: "/note.md",
		textContent: "---\ntopic: atlas\ncount: 0\nready: false\nday: 2026-01-02\n---\nNote",
	});
	await test_finish_file_index(t, nodeId);
	await t.run((ctx) => files_index_db_request(ctx, { nodeId }));
	test_spy_handler(stage_candidates, async (handler, ctx, input) => {
		const args = input as FunctionArgs<typeof internal.files_index.stage_candidates>;
		return await handler(ctx, {
			...args,
			values: args.values.map((item) =>
				item.kind === "metadata" ? { ...item, value: { ...item.value, path: "/note.md" } } : item,
			),
		});
	});
	let staged = false;
	const retained: Doc<"files_index_candidates">[] = [];
	const stripArgs = {
		table: "files_index_candidates" as const,
		cursor: null,
		cutoff: Date.now() + 60_000,
		preview: false,
	};
	await test_finish_file_index(t, nodeId, async (phase) => {
		if (phase !== "ready" || staged) return;
		const run = (await t.run((ctx) => ctx.db.query("files_index_runs").first()))!;
		const candidates = await t.run((ctx) =>
			ctx.db
				.query("files_index_candidates")
				.withIndex("by_run_kind_position", (q) => q.eq("runId", run._id).eq("kind", "metadata"))
				.collect(),
		);
		const candidate = candidates.find((item) => item.kind === "metadata" && item.value.searchValue === false);
		if (candidate?.kind !== "metadata") throw new Error("Expected a staged metadata row");
		expect(candidate.value).not.toHaveProperty("path");
		expect(candidate.value.searchValue, "old actions retain a false unified value").toBe(false);
		const textCandidate = await t.run((ctx) =>
			ctx.db
				.query("files_index_candidates")
				.withIndex("by_run_kind_position", (q) => q.eq("runId", run._id).eq("kind", "text"))
				.first(),
		);
		if (textCandidate?.kind !== "text") throw new Error("Expected a staged text row");
		await t.run((ctx) =>
			ctx.db.patch("files_index_candidates", candidate._id, { value: { ...candidate.value, path: "/note.md" } }),
		);
		await expect(t.mutation(internal.migrations.strip_metadata_paths, stripArgs)).rejects.toThrow(
			"Wait for active index runs",
		);
		expect((await t.run((ctx) => ctx.db.get("files_index_candidates", candidate._id)))?.value).toHaveProperty(
			"path",
			"/note.md",
		);
		staged = true;
		retained.push(candidate, textCandidate);
	});
	expect(staged).toBe(true);
	const fields = await t.run((ctx) => ctx.db.query("files_metadata_docs").collect());
	expect(fields.length).toBeGreaterThan(0);
	expect(fields.every((doc) => !("path" in doc) && doc.treePath === "/note.md")).toBe(true);
	const [candidate, textCandidate] = retained;
	if (candidate?.kind !== "metadata" || textCandidate?.kind !== "text")
		throw new Error("Expected both candidate kinds");
	// Obsolete candidates can remain after a worker finishes. Keep both kinds in the sweep.
	const [metaId, textId] = await t.run(async (ctx) => {
		const { _id: _metaId, _creationTime: _metaTime, ...oldMeta } = candidate;
		const { _id: _textId, _creationTime: _textTime, ...oldText } = textCandidate;
		return [
			await ctx.db.insert("files_index_candidates", { ...oldMeta, value: { ...oldMeta.value, path: "/note.md" } }),
			await ctx.db.insert("files_index_candidates", oldText),
		] as const;
	});
	const scan = { table: "files_index_candidates" as const, cutoff: Date.now() + 60_000, cursor: null, digest: "" };
	const saved = await t.query(internal.migrations.audit_metadata_paths, scan);
	await t.run((ctx) =>
		ctx.db.patch("files_index_candidates", textId, {
			value: { ...textCandidate.value, plainTextChunk: "changed" },
		}),
	);
	const changed = await t.query(internal.migrations.audit_metadata_paths, scan);
	expect(changed.digest, "the audit includes retained text candidates").not.toBe(saved.digest);
	await t.run((ctx) => ctx.db.patch("files_index_candidates", textId, { value: textCandidate.value }));
	const oldValues = await t.run((ctx) => ctx.db.query("files_metadata_docs").collect());
	expect(oldValues.map((row) => row.searchValue)).toEqual(
		expect.arrayContaining(["atlas", 0, false, Date.UTC(2026, 0, 2)]),
	);
	await t.run(async (ctx) => {
		for (const row of await ctx.db.query("files_metadata_docs").collect())
			await ctx.db.patch("files_metadata_docs", row._id, { path: "/note.md" });
	});
	for (const table of ["files_metadata_docs", "files_index_candidates"] as const) {
		const scan = { table, cutoff: Date.now() + 60_000, cursor: null, digest: "" };
		const before = await t.query(internal.migrations.audit_metadata_paths, scan);
		expect(before.done).toBe(true);
		expect(before.legacy).toBeGreaterThan(0);
		expect(before.maxSavedKeyBytes).toBeLessThan(2500);
		expect(before.maxSavedKeyBytes > 0).toBe(table === "files_metadata_docs");
		const strip = { table, cutoff: scan.cutoff, cursor: null };
		await expect(t.mutation(internal.migrations.strip_metadata_paths, { ...strip, preview: true })).rejects.toThrow(
			"S10 strip preview rolled back",
		);
		expect(await t.query(internal.migrations.audit_metadata_paths, scan)).toEqual(before);
		let cursor: string | null = null;
		for (;;) {
			const page: { done: boolean; cursor: string } = await t.mutation(internal.migrations.strip_metadata_paths, {
				...strip,
				cursor,
				preview: false,
			});
			if (page.done) break;
			cursor = page.cursor;
		}
		const after = await t.query(internal.migrations.audit_metadata_paths, scan);
		expect(after).toMatchObject({ done: true, legacy: 0, rows: before.rows, digest: before.digest });
	}
	expect(await t.run((ctx) => ctx.db.query("files_metadata_docs").collect())).toEqual(oldValues);
	expect((await t.run((ctx) => ctx.db.get("files_index_candidates", metaId)))?.value).not.toHaveProperty("path");
	expect(await t.mutation(internal.migrations.strip_metadata_paths, stripArgs)).toMatchObject({
		changed: 0,
		done: true,
	});
});

test("a repeated strip page preserves duplicate owner rows, obsolete revisions and the post-cutoff tail", async ({
	task,
}) => {
	const f = await fixture();
	const target = await f.create_private("/private.md");
	const proposal = await f.proposal_of(target);
	const table = "files_pending_metadata_docs" as const;
	const stored = {
		organizationId: f.u.organizationId,
		workspaceId: f.u.workspaceId,
		userId: f.u.userId,
		target,
		pendingUpdateId: proposal._id,
		sourceKind: "pending" as const,
		proposalRevision: proposal.revision,
		treePath: "/private.md",
		path: "/old.md",
		docKind: "value" as const,
		fieldPath: "metadata.cost",
		valueKind: "number" as const,
		searchValue: 0,
	};
	await f.t.run(async (ctx) => {
		for (let i = 0; i < 37; i++)
			await ctx.db.insert(table, { ...stored, proposalRevision: i % 2 ? proposal.revision : 0 });
	});
	const cutoff = Date.now() + 1000;
	const args = { table, cutoff, cursor: null };
	const before = await f.t.query(internal.migrations.audit_metadata_paths, { ...args, digest: "" });
	expect(before.legacy).toBe(37);
	const source = await f.saved(null, "source.md");
	const input = { sourceIds: [source._id], expectedSourceCount: 2, targetParentId: "root" as const };
	const move = await f.asU.mutation(api.files_transfer.accept_input, {
		...input,
		membershipId: f.db.membershipId,
		requestId: "s10-move",
		kind: "move",
	});
	const copy = await f.asV.mutation(api.files_transfer.accept_input, {
		...input,
		membershipId: f.vMember.membershipId,
		requestId: "s10-copy",
		kind: "copy",
	});
	if (move._nay || copy._nay) throw new Error(move._nay?.message ?? copy._nay?.message);
	const activityId = move._yay.activityId;
	expect(await f.t.run((ctx) => ctx.db.query("files_move_cohorts").first())).toBeNull();
	for (const status of ["queued", "running", "awaiting_input", "stopping"] as const) {
		await f.t.run((ctx) => ctx.db.patch("activities", activityId, { status }));
		await expect(
			f.t.mutation(internal.migrations.strip_metadata_paths, { ...args, preview: false }),
			"a Move without a cohort must block the first strip write",
		).rejects.toThrow("Wait for active Moves");
	}
	expect((await f.t.run((ctx) => ctx.db.query(table).collect())).filter((row) => row.path !== undefined)).toHaveLength(
		37,
	);
	await f.t.run((ctx) => ctx.db.patch("activities", activityId, { status: "canceled" }));
	expect((await f.t.run((ctx) => ctx.db.get("activities", copy._yay.activityId)))?.status).toBe("queued");
	const first = await f.t.mutation(internal.migrations.strip_metadata_paths, { ...args, preview: false });
	expect(first.done).toBe(false);
	const repeated = await f.t.mutation(internal.migrations.strip_metadata_paths, { ...args, preview: false });
	expect(repeated).toMatchObject({ cursor: first.cursor, changed: 0, bytesWritten: 0, done: false });
	const last = await f.t.mutation(internal.migrations.strip_metadata_paths, {
		...args,
		cursor: repeated.cursor,
		preview: false,
	});
	expect(last.done).toBe(true);
	expect(first.changed + last.changed).toBe(before.legacy);
	Object.assign(task.meta, {
		stripPages: [first, repeated, last].map(({ rows, changed, bytesRead, bytesWritten }) => ({
			rows,
			changed,
			bytesRead,
			bytesWritten,
		})),
	});
	const after = await f.t.query(internal.migrations.audit_metadata_paths, { ...args, digest: "" });
	expect(after).toMatchObject({ legacy: 0, digest: before.digest, rows: before.rows });
	vi.setSystemTime(cutoff + 1000);
	const tailId = await f.t.run((ctx) => ctx.db.insert(table, { ...stored, path: undefined }));
	const tail = { ...args, after: cutoff, cutoff: cutoff + 2000, digest: "" };
	expect(await f.t.query(internal.migrations.audit_metadata_paths, tail)).toMatchObject({ rows: 1, legacy: 0 });
	await f.t.run((ctx) => ctx.db.patch(table, tailId, { fieldPath: "metadata." + "界".repeat(129) }));
	await expect(f.t.query(internal.migrations.audit_metadata_paths, tail)).rejects.toThrow(
		"exceeds the measured key size",
	);
});

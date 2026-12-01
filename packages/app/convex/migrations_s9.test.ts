import { afterEach, expect, test, vi } from "vitest";
import { getDocumentSize } from "convex/values";
import { api, internal } from "./_generated/api.js";
import { add_member, archive, fixture, purge, purge_job, run_to_end } from "./files_archive_runs.setup.test.ts";
import { deep_path, max_files, mock_scope_budget_storage } from "./files_archive_runs.scope_budget.setup.test.ts";
import { text_search_files_all_pages } from "./files_nodes.setup.test.ts";
import { migrations_s9_db_publish, migrations_s9_db_saved } from "./migrations_s9_db.ts";
import {
	test_create_saved_text_file,
	test_finish_file_index,
	test_mocks_fill_db_with,
	test_run_with_flush,
} from "./setup.test.ts";
import { files_index_db_request } from "../server/files-index.ts";
import { files_metadata_maps_db_read } from "../server/files-metadata-maps.ts";
import * as markdown from "../server/files-markdown-chunking-mastra.ts";
import {
	organizations_GLOBAL_ORGANIZATION_ID,
	organizations_GLOBAL_PLUGINS_WORKSPACE_ID,
} from "../shared/organizations.ts";
import { plugins_MAX_FILE_BYTES } from "../shared/plugins.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function legacy_draft(
	input: string,
	existing?: Awaited<ReturnType<typeof fixture>>,
	savedNodeId?: Awaited<ReturnType<typeof test_create_saved_text_file>>,
) {
	if (!existing) mock_scope_budget_storage();
	const f = existing ?? (await fixture({ transactionLimits: true }));
	const scope = { organizationId: f.db.organizationId, workspaceId: f.db.workspaceId, userId: f.db.userId };
	const nodeId = savedNodeId ?? (await max_files(f, [deep_path("a")], { fill: false }))[0];
	const target = { kind: "saved" as const, id: nodeId! };
	const batch = await f.t.mutation(internal.files_pending_updates.create_file_pending_update_operation_batch_internal, {
		...scope,
		target,
		expectedPendingContentVersion: (await f.t.run((ctx) => ctx.db.get("files_nodes", target.id)))!
			.pendingContentVersion,
	});
	if (batch._nay) throw Error(batch._nay.message);
	const stage = await f.t.mutation(internal.files_pending_updates.stage_file_pending_update_text_input_internal, {
		...scope,
		operationBatchId: batch._yay.operationBatchId,
		role: "unstaged",
		text: input,
	});
	if (stage._nay) throw Error(stage._nay.message);
	// Use the old splitter for this one Save. Later calls use the rollout writer.
	const legacy = vi.spyOn(markdown, "files_chunk_markdown").mockImplementation(async (text) => {
		const chunks = await markdown.files_chunk_markdown_bounds(text, { packAdjacent: false });
		if (chunks._nay) return chunks;
		return markdown.files_chunk_markdown_add_plain_text(chunks._yay);
	});
	const accepted = await f.t.action(internal.files_pending_updates.upsert_file_pending_update_internal_action, {
		...scope,
		target,
		operationBatchId: batch._yay.operationBatchId,
	});
	legacy.mockRestore();
	if (accepted._nay) throw Error(accepted._nay.message);
	const proposal = (await f.t.run((ctx) =>
		ctx.db
			.query("files_pending_updates")
			.withIndex("by_organization_workspace_user_target", (q) =>
				q
					.eq("organizationId", scope.organizationId)
					.eq("workspaceId", scope.workspaceId)
					.eq("userId", scope.userId)
					.eq("target.kind", "saved")
					.eq("target.id", target.id),
			)
			.unique(),
	))!;
	let count = 0;
	let cursor: string | null = null;
	do {
		const page: { count: number; cursor: string | null } = await f.t.run(async (ctx) => {
			const part = await ctx.db
				.query("files_pending_plain_text_chunks")
				.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", proposal._id))
				.paginate({ cursor, numItems: 400 });
			await Promise.all(
				part.page.map((row) =>
					ctx.db.patch("files_pending_plain_text_chunks", row._id, { hasChunkAbove: row.chunkIndex > 0 }),
				),
			);
			return { count: part.page.length, cursor: part.isDone ? null : part.continueCursor };
		});
		cursor = page.cursor;
		count += page.count;
	} while (cursor);
	const workId = await f.t.mutation(internal.migrations.s9_begin, { proposalId: proposal._id });
	if (!workId) throw Error("Expected a pending text owner");
	return { f, scope, target, proposal, workId, count };
}

test("initial draft retries return one work ID after both callers saw an empty queue", async () => {
	const { f, proposal, workId } = await legacy_draft("two initial requests");
	await f.t.run((ctx) => ctx.db.delete("files_s9_draft_rebuilds", workId));
	const works = () =>
		f.t.run((ctx) =>
			ctx.db
				.query("files_s9_draft_rebuilds")
				.withIndex("by_proposal", (q) => q.eq("proposalId", proposal._id))
				.collect(),
		);
	expect(await works()).toHaveLength(0);
	const begin = () => f.t.mutation(internal.migrations.s9_begin, { proposalId: proposal._id, resumeInitial: true });
	const [first, retry] = await Promise.all([begin(), begin()]);
	expect(first).toBeTruthy();
	expect(retry, "the retry must return the original work ID").toBe(first);
	expect(await works()).toHaveLength(1);
});

test("the largest dense draft publishes from its checked ID pages within one transaction", async ({ task }) => {
	const separators = ["\n# ", "```\n", "\n***\n", "\n---\n", "\n___\n", "\n\n", "\n", " "];
	const pieces = ["\n# ", ...separators, "x".repeat(1200), ...separators.slice(1).reverse()];
	const unit = pieces.map((s, i) => (i === 11 ? s + "a" : s)).join("");
	const input = "````text\n" + unit.repeat(Math.floor((900_000 - 15) / unit.length)) + "\n````";
	const { f, workId, count, target, proposal } = await legacy_draft(input);
	expect(count).toBe(12_206);
	let fullPages = 0;
	while ((await f.t.mutation(internal.migrations.s9_prepare, { workId })) === "prepare") fullPages++;
	expect(fullPages).toBe(30);
	const result = await test_run_with_flush(f.t, async (ctx) => {
		const published = await migrations_s9_db_publish(ctx, workId);
		return { published, metrics: await ctx.meta.getTransactionMetrics() };
	});
	expect(result.published).toEqual({ rebuilt: 1437 });
	Object.assign(task.meta, { legacyRows: count, packedRows: result.published.rebuilt, publishMetrics: result.metrics });
	expect(result.metrics.documentsWritten.used).toBeLessThan(16_000);
	expect(result.metrics.bytesRead.used).toBeLessThan(16 * 1024 * 1024);
	expect(await f.t.mutation(internal.migrations.s9_publish, { workId })).toEqual({ rebuilt: 0 });
	expect(await f.t.mutation(internal.migrations.s9_audit, { workId })).toMatchObject({ rows: 1437 });
	const work = (await f.t.run((ctx) => ctx.db.get("files_s9_draft_rebuilds", workId)))!;
	expect(work.pageIds).toHaveLength(31);
	const discard = await f.asOwner.run(async (ctx) => {
		const result = await ctx.runMutation(api.files_pending_updates.discard_file_pending_update, {
			membershipId: f.db.membershipId,
			target,
			pendingUpdateId: proposal._id,
			reviewedRevision: proposal.revision,
		});
		return { result, metrics: await ctx.meta.getTransactionMetrics() };
	});
	expect(discard.result).toEqual({ _yay: null });
	const cleanup = [];
	for (let i = 0; i < 4; i++)
		cleanup.push(
			await f.t.run(async (ctx) => {
				await ctx.runMutation(internal.migrations.s9_cleanup_deleted, { proposalId: proposal._id });
				return await ctx.meta.getTransactionMetrics();
			}),
		);
	expect(await f.t.run((ctx) => ctx.db.get("files_s9_draft_rebuilds", workId))).toBeNull();
	Object.assign(task.meta, {
		workBytes: getDocumentSize(work),
		temporaryIndexBytes: 3 * getDocumentSize(work),
		discard: discard.metrics,
		cleanup,
	});
	expect(await f.t.run((ctx) => ctx.db.query("files_s9_draft_pages").first())).toBeNull();
}, 600_000);

test("draft grep and workspace search keep the complete private view across the swap", async () => {
	const input = "a".repeat(1180) + "\n\n# Short\nneedleword\n\n# Outro\nendneedle";
	const { f, workId, target, scope, proposal } = await legacy_draft(input);
	vi.setSystemTime(Date.now() + 10_000);
	const cutoff = await f.t.query(internal.migrations.s9_cutoff, {});
	const table = "files_pending_plain_text_chunks";
	expect((await f.t.action(internal.migrations.s9_scan_rows, { table, cutoff, cursor: null })).ownerId).toBe(
		proposal._id,
	);
	expect(
		(await f.t.action(internal.migrations.s9_scan_rows, { table: "files_plain_text_chunks", cutoff, cursor: null }))
			.legacyId,
	).toBeNull();
	const other = await add_member(f);
	const visible = async () => {
		const find = (userId: typeof scope.userId) =>
			text_search_files_all_pages(f.t, {
				...scope,
				userId,
				subject: { kind: "user", userId, plugin: null },
				query: "endneedle",
				cursor: null,
				numItems: 10,
			});
		const grep = await f.t.query(internal.files_nodes.match_plain_text_file_lines, {
			...scope,
			target,
			pendingUpdateId: proposal._id,
			pattern: "endneedle",
			ignoreCase: false,
			fixedStrings: true,
			invert: false,
		});
		expect(grep?.lines.some((line) => line.matched && line.line.includes("endneedle"))).toBe(true);
		expect((await find(scope.userId)).items.map((item) => item.target.id)).toContain(target.id);
		expect((await find(other.userId)).items).toHaveLength(0);
	};
	await visible();
	expect(await f.t.mutation(internal.migrations.s9_prepare, { workId })).toBe("ready");
	await visible();
	vi.setSystemTime(Date.now() + 10_000);
	await f.t.mutation(internal.migrations.s9_publish, { workId });
	await visible();
	const first = await f.t.mutation(internal.migrations.s9_audit, { workId });
	vi.setSystemTime(Date.now() + 10_000);
	const tail = await f.t.query(internal.migrations.s9_next_window, { cutoff });
	expect(tail).toBeGreaterThan(cutoff);
	expect(
		await f.t.action(internal.migrations.s9_scan_rows, { table, after: cutoff, cutoff: tail!, cursor: null }),
	).toMatchObject({ done: true, legacyId: null, count: first.rows });
	expect(await f.t.query(internal.migrations.s9_next_window, { cutoff: tail! })).toBeNull();
	const retry = await f.t.mutation(internal.migrations.s9_begin, { proposalId: proposal._id });
	expect(await f.t.mutation(internal.migrations.s9_publish, { workId: retry! })).toEqual({ rebuilt: 0 });
	expect(await f.t.action(internal.migrations.s9_finish_draft, { workId: retry! })).toEqual(first);
});

test("a queued Move blocks draft publication before its cohort exists while Copy can keep running", async () => {
	const { f, target, workId } = await legacy_draft("needleword");
	expect(await f.t.mutation(internal.migrations.s9_prepare, { workId })).toBe("ready");
	const other = await add_member(f);
	const start = (kind: "copy" | "move") =>
		(kind === "move" ? f.asOwner : other.asUser).mutation(api.files_transfer.accept_input, {
			membershipId: kind === "move" ? f.db.membershipId : other.membershipId,
			requestId: "s9-" + kind,
			kind,
			expectedSourceCount: 2,
			sourceIds: [target.id],
			targetParentId: "root",
		});
	const copy = await start("copy");
	const move = await start("move");
	if (copy._nay) throw Error(copy._nay.message);
	if (move._nay) throw Error(move._nay.message);
	const activityId = move._yay.activityId;
	expect((await f.t.run((ctx) => ctx.db.get("activities", activityId)))?.status).toBe("queued");
	const cohorts = await f.t.run((ctx) => ctx.db.query("files_move_cohorts").collect());
	expect(cohorts.every((row) => row.phase === "complete")).toBe(true);
	expect(cohorts.some((row) => row.origin.kind === "transfer" && row.origin.runId === move._yay.runId)).toBe(false);
	for (const status of ["queued", "running", "awaiting_input", "stopping"] as const) {
		await f.t.run((ctx) => ctx.db.patch("activities", activityId, { status }));
		await expect(f.t.mutation(internal.migrations.s9_publish, { workId })).rejects.toThrow("Wait for Move");
		expect((await f.t.run((ctx) => ctx.db.get("files_s9_draft_rebuilds", workId)))?.phase).toBe("ready");
	}
	await f.t.run((ctx) => ctx.db.patch("activities", activityId, { status: "canceled" }));
	expect((await f.t.run((ctx) => ctx.db.get("activities", copy._yay.activityId)))?.status).toBe("queued");
	expect(await f.t.mutation(internal.migrations.s9_publish, { workId })).toEqual({ rebuilt: 1 });
});

test("a draft revision change invalidates prepared IDs", async () => {
	const { f, workId, proposal } = await legacy_draft("needleword");
	await f.t.mutation(internal.migrations.s9_prepare, { workId });
	await f.t.run((ctx) => ctx.db.patch("files_pending_updates", proposal._id, { revision: proposal.revision + 1 }));
	await expect(f.t.mutation(internal.migrations.s9_publish, { workId })).rejects.toThrow(
		"visible search generation changed",
	);
	expect(
		await f.t.run((ctx) =>
			ctx.db
				.query("files_pending_plain_text_chunks")
				.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", proposal._id))
				.first(),
		),
	).toHaveProperty("hasChunkAbove");
	const owner = { kind: "draft" as const, id: proposal._id };
	const drained = () => f.t.query(internal.migrations.s9_owner_drained, { owner });
	expect(await drained()).toBe(false);
	await f.t.run((ctx) => ctx.db.delete("files_pending_updates", proposal._id));
	expect(await drained(), "a deleted draft still owns a search row").toBe(false);
	await f.t.run(async (ctx) => {
		const rows = await ctx.db
			.query("files_pending_plain_text_chunks")
			.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", proposal._id))
			.collect();
		for (const row of rows) await ctx.db.delete("files_pending_plain_text_chunks", row._id);
	});
	expect(await drained()).toBe(true);
	await f.t.mutation(internal.migrations.s9_cleanup, { workId });
	expect(await f.t.run((ctx) => ctx.db.get("files_s9_draft_rebuilds", workId))).toBeNull();
});

test("an unrelated Save resumes the original draft receipt and removes its stale ID page", async ({ task }) => {
	mock_scope_budget_storage();
	const f = await fixture({ transactionLimits: true });
	const [nodeId] = await max_files(f, ["/unrelated.md"], { fill: false });
	const { workId, proposal } = await legacy_draft("A private draft with a needleword.", f);
	expect(await f.t.mutation(internal.migrations.s9_prepare, { workId })).toBe("ready");
	const original = (await f.t.run((ctx) => ctx.db.get("files_s9_draft_rebuilds", workId)))!;
	Object.assign(task.meta, {
		workBytes: getDocumentSize(original),
		temporaryIndexBytes: 3 * getDocumentSize(original),
	});
	expect(original.pageIds).toHaveLength(1);
	const change = { membershipId: f.db.membershipId, nodeId: nodeId! };
	expect(
		await f.asOwner.mutation(api.files_nodes_content.set_file_non_collaborative, {
			...change,
			acknowledgeDropCollaborativeHistory: true,
		}),
	).toHaveProperty("_yay");
	expect(
		await f.asOwner.action(api.files_nodes_content.replace_file_content, {
			...change,
			requestId: "ordinary-save",
			text: "# Another file",
		}),
	).toHaveProperty("_yay");
	await test_finish_file_index(f.t, nodeId!);
	await expect(f.t.mutation(internal.migrations.s9_publish, { workId })).rejects.toThrow(
		"visible search generation changed",
	);
	await expect(
		f.t.action(internal.migrations.s9_finish_draft, { workId }),
		"an unrelated Save preserves the draft checkpoint and source",
	).resolves.toEqual({
		rows: 1,
		sourceHash: original.sourceHash,
	});
	expect(await f.t.run((ctx) => ctx.db.get("files_s9_draft_pages", original.pageIds[0]!))).toBeNull();
	const current = (await f.t.run((ctx) => ctx.db.get("files_s9_draft_rebuilds", workId)))!;
	expect(current.proposalId).toBe(proposal._id);
	expect(current.headerHash).toBe(original.headerHash);
	Object.assign(task.meta, { oldPages: original.pageIds.length, newPages: current.pageIds.length });
	await f.t.mutation(internal.migrations.s9_cleanup, { workId });
	expect(await f.t.query(internal.migrations.s9_receipts, {})).toEqual({ work: null, page: null });
});

test("an edited draft keeps the old receipt until its replacement is audited", async () => {
	const { f, scope, target, proposal, workId } = await legacy_draft("the prior draft");
	await f.t.mutation(internal.migrations.s9_prepare, { workId });
	const old = (await f.t.run((ctx) => ctx.db.get("files_s9_draft_rebuilds", workId)))!;
	const node = (await f.t.run((ctx) => ctx.db.get("files_nodes", target.id)))!;
	const batch = await f.t.mutation(internal.files_pending_updates.create_file_pending_update_operation_batch_internal, {
		...scope,
		target,
		expectedPendingContentVersion: node.pendingContentVersion,
	});
	if (batch._nay) throw Error(batch._nay.message);
	expect(
		await f.t.mutation(internal.files_pending_updates.stage_file_pending_update_text_input_internal, {
			...scope,
			operationBatchId: batch._yay.operationBatchId,
			role: "unstaged",
			text: "the new private source",
		}),
	).toEqual({ _yay: null });
	expect(
		await f.t.action(internal.files_pending_updates.upsert_file_pending_update_internal_action, {
			...scope,
			target,
			operationBatchId: batch._yay.operationBatchId,
		}),
	).toEqual({ _yay: null });
	await expect(f.t.action(internal.migrations.s9_finish_draft, { workId })).rejects.toThrow(
		"Draft or visible search generation changed",
	);
	const args = { proposalId: proposal._id, replaces: workId };
	const next = (await f.t.mutation(internal.migrations.s9_begin, args))!;
	expect(await f.t.mutation(internal.migrations.s9_begin, args), "a lost reply reuses the replacement receipt").toBe(
		next,
	);
	await expect(f.t.mutation(internal.migrations.s9_cleanup, { workId, replacementId: next })).rejects.toThrow(
		"Audit the current draft",
	);
	const audit = await f.t.action(internal.migrations.s9_finish_draft, { workId: next });
	expect(audit.sourceHash).not.toBe(old.sourceHash);
	await f.t.mutation(internal.migrations.s9_cleanup, { workId, replacementId: next });
	expect(await f.t.run((ctx) => ctx.db.get("files_s9_draft_pages", old.pageIds[0]!))).toBeNull();
	await f.t.mutation(internal.migrations.s9_cleanup, { workId: next });
	expect(await f.t.query(internal.migrations.s9_receipts, {})).toEqual({ work: null, page: null });
});

test.each(["discard", "file", "workspace", "account", "queued account", "missing account"] as const)(
	"%s deletion clears every S9 receipt for its owner with the operator stopped",
	async (mode) => {
		mock_scope_budget_storage();
		const f = await fixture({ transactionLimits: true });
		const db = await f.t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "s9-other-tenant" }));
		const otherFixture = {
			t: f.t,
			db,
			asOwner: f.t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId }),
		};
		const [outsideId] = await max_files(otherFixture, ["/outside.md"], { fill: false });
		const { proposal, workId, target, scope } = await legacy_draft("private text waiting to rebuild", f);
		const other = await legacy_draft("outside the deletion scope", otherFixture, outsideId);
		await f.t.mutation(internal.migrations.s9_prepare, { workId: other.workId });
		const keep = (await f.t.run((ctx) => ctx.db.get("files_s9_draft_rebuilds", other.workId)))!;
		const second = (await f.t.mutation(internal.migrations.s9_begin, { proposalId: proposal._id }))!;
		for (const id of [workId, second])
			expect(await f.t.mutation(internal.migrations.s9_prepare, { workId: id })).toBe("ready");
		const receipts = () =>
			f.t.run(async (ctx) => ({
				work: (await ctx.db.query("files_s9_draft_rebuilds").collect()).filter((row) => row._id !== keep._id),
				pages: (await ctx.db.query("files_s9_draft_pages").collect()).filter((row) => row.workId !== keep._id),
			}));
		const full = await receipts();
		expect(full.work).toHaveLength(2);
		expect(full.pages).toHaveLength(2);
		const discarded = await f.asOwner.mutation(api.files_pending_updates.discard_file_pending_update, {
			membershipId: f.db.membershipId,
			target,
			pendingUpdateId: proposal._id,
			reviewedRevision: proposal.revision,
		});
		expect(discarded).toEqual({ _yay: null });
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", proposal._id))).toBeNull();
		expect((await receipts()).work).toHaveLength(2);
		if (mode === "discard") {
			// Run only the normal deletion wake. The migration operator stays stopped.
			const used = new Set<string>();
			for (let n = 0; n < 4 && (await receipts()).work.length; n++) {
				const jobs = await f.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
				const wake = jobs.find((job) => job.name.endsWith("s9_cleanup_deleted") && !used.has(job._id));
				expect(wake, "Discard schedules S9 cleanup for its owner").toBeDefined();
				used.add(wake!._id);
				await f.t.mutation(
					internal.migrations.s9_cleanup_deleted,
					wake!.args[0] as { proposalId: typeof proposal._id },
				);
			}
		} else if (mode === "file") {
			const archived = await archive(f, [target.id]);
			if (archived._nay) throw Error(archived._nay.message);
			if (archived._yay) await run_to_end(f, archived._yay);
			const job = await purge(f, [target.id]);
			if (job.runId) await run_to_end(f, await purge_job(f, job.runId));
			expect(await f.t.run((ctx) => ctx.db.get("files_nodes", target.id))).toBeNull();
		} else {
			if (mode === "missing account") await f.t.run((ctx) => ctx.db.delete("users", scope.userId));
			if (mode === "queued account")
				await f.t.run((ctx) => ctx.db.patch("users", scope.userId, { deletedAt: Date.now() }));
			const requestId =
				mode === "workspace" || mode === "queued account"
					? await f.t.run((ctx) =>
							ctx.db.insert("data_deletion_requests", {
								userId: scope.userId,
								organizationId: scope.organizationId,
								workspaceId: scope.workspaceId,
								scope: mode === "workspace" ? "workspace" : "user",
								eligibleAt: Date.now(),
							}),
						)
					: null;
			for (let n = 0; ; n++) {
				expect(n).toBeLessThan(200);
				const page = requestId
					? mode === "workspace"
						? await f.t.mutation(internal.data_deletion.process_workspace_deletion_request, { requestId })
						: await f.t.mutation(internal.data_deletion.process_user_deletion_request, { requestId })
					: await f.t.mutation(internal.data_deletion.hard_delete_user_data, { userId: scope.userId });
				if (page.done) break;
			}
		}
		expect(await receipts(), "completed deletion clears its private hash and ID pages").toEqual({
			work: [],
			pages: [],
		});
		expect(await f.t.run((ctx) => ctx.db.get("files_s9_draft_rebuilds", keep._id))).toEqual(keep);
		expect(await f.t.run((ctx) => ctx.db.get("files_s9_draft_pages", keep.pageIds[0]!))).toMatchObject({
			workId: keep._id,
		});
	},
);

test("the audit rejects changed exact line fields with identical source bytes", async () => {
	const { f, workId, proposal } = await legacy_draft("same bytes");
	await f.t.action(internal.migrations.s9_finish_draft, { workId });
	await f.t.run(async (ctx) => {
		const row = await ctx.db
			.query("files_text_chunks")
			.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", proposal._id))
			.first();
		if (!row) throw new Error("Expected an exact header");
		await ctx.db.patch("files_text_chunks", row._id, { lineEnd: row.lineEnd + 1 });
	});
	await expect(f.t.mutation(internal.migrations.s9_audit, { workId })).rejects.toThrow("Draft exact headers changed");
});

test("foreign ID receipts are refused and a competing publication closes the older job", async () => {
	const { f, workId, proposal } = await legacy_draft("private receipt");
	const second = (await f.t.mutation(internal.migrations.s9_begin, { proposalId: proposal._id }))!;
	for (const id of [workId, second]) await f.t.mutation(internal.migrations.s9_prepare, { workId: id });
	const first = (await f.t.run((ctx) => ctx.db.get("files_s9_draft_rebuilds", workId)))!;
	await f.t.run((ctx) => ctx.db.patch("files_s9_draft_rebuilds", second, { pageIds: first.pageIds }));
	await expect(f.t.mutation(internal.migrations.s9_publish, { workId: second })).rejects.toThrow(
		"Foreign or missing draft ID page",
	);
	expect(await f.t.mutation(internal.migrations.s9_publish, { workId })).toEqual({ rebuilt: 1 });
	await expect(f.t.mutation(internal.migrations.s9_publish, { workId: second })).rejects.toThrow(
		"visible search generation changed",
	);
	expect(await f.t.mutation(internal.migrations.s9_audit, { workId })).toMatchObject({ rows: 1 });
});

test("unchanged saved Markdown rebuilds through the normal index worker and audits on retry", async () => {
	mock_scope_budget_storage();
	const f = await fixture();
	const [nodeId] = await max_files(f, ["/saved.md"], { fill: false });
	const id = nodeId!;
	expect(
		await f.asOwner.mutation(api.files_nodes_content.set_file_non_collaborative, {
			membershipId: f.db.membershipId,
			nodeId: id,
			acknowledgeDropCollaborativeHistory: true,
		}),
	).toHaveProperty("_yay");
	expect(
		await f.asOwner.action(api.files_nodes_content.replace_file_content, {
			membershipId: f.db.membershipId,
			nodeId: id,
			requestId: "frontmatter-s9",
			text: "---\ntopic: history\n---\n# A saved search document",
		}),
	).toHaveProperty("_yay");
	await test_finish_file_index(f.t, id);
	const state = await f.t.run((ctx) =>
		ctx.db
			.query("files_index_states")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", id))
			.unique(),
	);
	expect(state?.publishedInputs?.contentRevision).toBe(state?.contentRevision);
	expect(state?.publishedInputs).toBeTruthy();
	await f.t.run(async (ctx) => {
		const row = await ctx.db
			.query("files_plain_text_chunks")
			.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
				q
					.eq("organizationId", f.db.organizationId)
					.eq("workspaceId", f.db.workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", id),
			)
			.first();
		if (!row) throw new Error("Missing initial saved search row");
		await ctx.db.patch("files_plain_text_chunks", row._id, { hasChunkAbove: false });
	});
	const before = await f.t.query(internal.migrations.s9_saved_before, { nodeId: id });
	expect(before.legacy).toBe(true);
	const digestArgs = { nodeId: id, propertiesVersion: before.propertiesVersion, cursor: null, digest: "" };
	const metadata = await f.t.action(internal.migrations.s9_metadata_digest, { ...digestArgs, cutoff: null });
	expect(metadata.count).toBe(2);
	const args = { nodeId: id, hash: before.hash };
	expect(await f.t.mutation(internal.migrations.s9_saved, args)).toHaveProperty("indexRevision");
	await test_finish_file_index(f.t, id);
	const after = await f.t.query(internal.migrations.s9_saved_audit, { nodeId: id, hash: before.hash });
	expect(after.legacy).toBe(false);
	const audited = await f.t.action(internal.migrations.s9_metadata_digest, { ...digestArgs, cutoff: metadata.cutoff });
	expect(audited, "search-only publication keeps both metadata IDs and values").toMatchObject({
		done: true,
		digest: metadata.digest,
		count: metadata.count,
	});
	const originalMetadata = await f.t.run((ctx) => ctx.db.query("files_metadata_docs").collect());
	const patchMetadata = (fields: { treePath: string; path: string } | { searchValue: string }) =>
		f.t.run(async (ctx) => {
			for (const row of await ctx.db.query("files_metadata_docs").collect())
				await ctx.db.patch("files_metadata_docs", row._id, fields);
		});
	await patchMetadata({ treePath: "/moved/", path: "/moved/file.md" });
	expect(
		await f.t.action(internal.migrations.s9_metadata_digest, { ...digestArgs, cutoff: metadata.cutoff }),
		"a share, Trash or rename patches place fields in place and must not stop S9",
	).toMatchObject({ done: true, digest: metadata.digest });
	await patchMetadata({ searchValue: "changed" });
	expect(
		(await f.t.action(internal.migrations.s9_metadata_digest, { ...digestArgs, cutoff: metadata.cutoff })).digest,
	).not.toBe(metadata.digest);
	await f.t.run(async (ctx) => {
		for (const { _id, _creationTime, ...fields } of originalMetadata)
			await ctx.db.replace("files_metadata_docs", _id, fields);
	});
	const published = await f.t.run((ctx) => ctx.db.get("files_index_states", state!._id));
	expect(published?.publishedInputs).toEqual(state?.publishedInputs);
	expect(await f.t.mutation(internal.migrations.s9_saved, args)).toEqual({
		hash: before.hash,
		alreadyCurrent: true,
	});
	await f.t.run(async (ctx) => {
		const old = await ctx.db
			.query("files_metadata_docs")
			.withIndex("by_organization_workspace_source_fileNode", (q) =>
				q
					.eq("organizationId", f.db.organizationId)
					.eq("workspaceId", f.db.workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", id),
			)
			.first();
		if (!old) throw Error("Expected saved frontmatter");
		const { _id, _creationTime, ...fields } = old;
		await ctx.db.delete("files_metadata_docs", _id);
		await ctx.db.insert("files_metadata_docs", fields);
	});
	await expect(
		f.t.action(internal.migrations.s9_metadata_digest, { ...digestArgs, cutoff: metadata.cutoff }),
	).rejects.toThrow("File metadata changed after its cutoff");
	const owner = { kind: "saved" as const, id, organizationId: f.db.organizationId, workspaceId: f.db.workspaceId };
	const drained = () => f.t.query(internal.migrations.s9_owner_drained, { owner });
	expect(await drained()).toBe(false);
	await f.t.run((ctx) => ctx.db.delete("files_nodes", id));
	expect(await drained(), "a deleted file still owns its search rows until the purge drains them").toBe(false);
	const lastSearch = await f.t.run(async (ctx) => {
		const search = await ctx.db.query("files_plain_text_chunks").collect();
		for (const row of search) await ctx.db.delete("files_plain_text_chunks", row._id);
		const { _id, _creationTime, ...fields } = search[0]!;
		return fields;
	});
	expect(await drained(), "a deleted file still owns its metadata until the purge drains it").toBe(false);
	await f.t.run(async (ctx) => {
		const metadata = await ctx.db.query("files_metadata_docs").collect();
		for (const row of metadata) await ctx.db.delete("files_metadata_docs", row._id);
	});
	expect(await drained()).toBe(true);
	await f.t.run((ctx) => ctx.db.insert("files_plain_text_chunks", lastSearch));
	expect(await drained(), "a lone search row still holds the file receipt").toBe(false);
});

test.for(["Save", "Properties"] as const)(
	"a same-file %s invalidates the captured S9 source before rebuild and after publication",
	async (edit, { task }) => {
		mock_scope_budget_storage();
		const f = await fixture({ transactionLimits: true });
		const [id] = await max_files(f, ["/restart.md"], { fill: false });
		if (!id) throw Error("Missing test file");
		const membershipId = f.db.membershipId;
		const save = (version: number) =>
			f.asOwner.action(api.files_nodes_content.replace_file_content, {
				membershipId,
				nodeId: id,
				requestId: "save-" + version,
				text: "---\nversion: " + version + "\n---\n# A saved file",
			});
		const properties = (metadataYaml: string) =>
			f.asOwner.mutation(api.files_metadata.set_entries, { membershipId, fileNodeId: id, metadataYaml });
		expect(
			await f.asOwner.mutation(api.files_nodes_content.set_file_non_collaborative, {
				membershipId,
				nodeId: id,
				acknowledgeDropCollaborativeHistory: true,
			}),
		).toHaveProperty("_yay");
		expect(await save(0)).toHaveProperty("_yay");
		await test_finish_file_index(f.t, id);
		const metadataArgs = { nodeId: id, cursor: null, digest: "" };
		for (const requested of [false, true]) {
			await f.t.run(async (ctx) => {
				const row = await ctx.db
					.query("files_plain_text_chunks")
					.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
						q
							.eq("organizationId", f.db.organizationId)
							.eq("workspaceId", f.db.workspaceId)
							.eq("sourceKind", "committed")
							.eq("fileNodeId", id),
					)
					.first();
				if (!row) throw Error("Missing saved search row");
				await ctx.db.patch("files_plain_text_chunks", row._id, { hasChunkAbove: false });
			});
			const captured = await f.t.query(internal.migrations.s9_saved_before, { nodeId: id });
			const stale = { nodeId: id, hash: captured.hash };
			const capturedArgs = { ...metadataArgs, propertiesVersion: captured.propertiesVersion };
			if (edit === "Properties" && !requested) {
				expect(await properties("brief: true")).toHaveProperty("_yay");
				await test_finish_file_index(f.t, id);
				await expect(
					f.t.action(internal.migrations.s9_metadata_digest, { ...capturedArgs, cutoff: null }),
				).rejects.toThrow("File Properties changed");
				expect(await properties("")).toHaveProperty("_yay");
				await test_finish_file_index(f.t, id);
			}
			const before = await f.t.action(internal.migrations.s9_metadata_digest, { ...capturedArgs, cutoff: null });
			if (requested) {
				await f.t.mutation(internal.migrations.s9_saved, stale);
				await test_finish_file_index(f.t, id);
				expect(await f.t.query(internal.migrations.s9_saved_audit, stale)).toMatchObject({ legacy: false });
			}
			const version = requested ? 2 : 1;
			expect(await (edit === "Save" ? save(version) : properties("category: " + version))).toHaveProperty("_yay");
			await test_finish_file_index(f.t, id);
			const next = await f.t.query(internal.migrations.s9_saved_before, { nodeId: id });
			const metrics = await f.t.run(async (ctx) => {
				await files_metadata_maps_db_read(ctx.db, { kind: "saved", id });
				return await ctx.meta.getTransactionMetrics();
			});
			expect(metrics.databaseQueries.used).toBe(1);
			expect(metrics.documentsWritten.used).toBe(0);
			Object.assign(task.meta, { mapQueries: metrics.databaseQueries.used, mapBytesRead: metrics.bytesRead.used });
			expect(next.hash, "the public edit invalidates the old owner receipt").not.toBe(captured.hash);
			if (edit === "Properties") expect(next.headId).toBe(captured.headId);
			if (requested) await expect(f.t.query(internal.migrations.s9_saved_audit, stale)).rejects.toThrow("changed");
			else await expect(f.t.mutation(internal.migrations.s9_saved, stale)).rejects.toThrow("changed");
			await expect(
				f.t.action(internal.migrations.s9_metadata_digest, { ...capturedArgs, cutoff: before.cutoff }),
			).rejects.toThrow(edit === "Save" ? "File metadata changed after its cutoff" : "File Properties changed");
			const freshArgs = { ...metadataArgs, propertiesVersion: next.propertiesVersion };
			const fresh = await f.t.action(internal.migrations.s9_metadata_digest, { ...freshArgs, cutoff: null });
			const restart = { nodeId: id, hash: next.hash };
			await f.t.mutation(internal.migrations.s9_saved, restart);
			await test_finish_file_index(f.t, id);
			expect(
				await f.t.action(internal.migrations.s9_metadata_digest, { ...freshArgs, cutoff: fresh.cutoff }),
			).toMatchObject({ count: fresh.count, digest: fresh.digest });
			expect(await f.t.query(internal.migrations.s9_saved_audit, restart)).toMatchObject({
				hash: next.hash,
				headId: next.headId,
				legacy: false,
			});
		}
	},
);

test("a resumed saved index action keeps the old candidate positions and reaches the tail", async () => {
	mock_scope_budget_storage();
	const f = await fixture();
	const input =
		"````text\n" + ("\n# \n***\n---\n___\n" + "x".repeat(1200) + "\n---\n***\n").repeat(24) + "\n````\n\ntailneedle";
	const nodeId = await test_create_saved_text_file(f.t, {
		membershipId: f.db.membershipId,
		path: "/mixed.md",
		textContent: input,
	});
	await test_finish_file_index(f.t, nodeId);
	await test_run_with_flush(f.t, (ctx) => files_index_db_request(ctx, { nodeId }));
	await f.t.mutation(internal.files_index.start, { nodeId });
	const run = await f.t.run((ctx) =>
		ctx.db
			.query("files_index_runs")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", nodeId))
			.unique(),
	);
	if (!run) throw Error("Missing index run");
	const guard = { runId: run._id, step: run.step, generation: run.generation };
	const page = await f.t.query(internal.files_index.read_source_page, { ...guard, cursor: null });
	expect(page?.isDone).toBe(true);
	const source = page!.page.map((row) => row.textChunk).join("");
	const old = (await markdown.files_chunk_markdown(source, { packAdjacent: false }))._yay!;
	const packed = (await markdown.files_chunk_markdown(source))._yay!;
	expect(old.length).toBeGreaterThan(packed.length);
	expect(packed.length).toBeGreaterThan(16);
	const prefix = old.slice(0, 16).map(({ textChunk, ...chunk }) => ({
		kind: "text" as const,
		value: { ...chunk, hasChunkAbove: chunk.chunkIndex > 0, hasChunkBelow: chunk.chunkIndex < old.length - 1 },
	}));
	await f.t.mutation(internal.files_index.stage_candidates, {
		...guard,
		position: 0,
		done: false,
		values: prefix,
	});
	await test_finish_file_index(f.t, nodeId);
	const visible = await f.t.run((ctx) =>
		ctx.db
			.query("files_plain_text_chunks")
			.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
				q
					.eq("organizationId", f.db.organizationId)
					.eq("workspaceId", f.db.workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", nodeId),
			)
			.collect(),
	);
	expect(
		visible.map((row) => [row.startIndex, row.endIndex, row.hasChunkAbove]),
		"the old candidate range survives restart",
	).toEqual(old.map((chunk) => [chunk.startIndex, chunk.endIndex, chunk.chunkIndex > 0]));
	expect(visible.at(-1)?.plainTextChunk).toContain("tailneedle");
});

test("rebuilds an accepted one-million-byte plugin source", async ({ task }) => {
	mock_scope_budget_storage();
	const f = await fixture();
	const workspaceId = organizations_GLOBAL_PLUGINS_WORKSPACE_ID;
	const organizationId = organizations_GLOBAL_ORGANIZATION_ID;
	const text = ("x".repeat(600) + "\n").repeat(1663).padEnd(plugins_MAX_FILE_BYTES, "y");
	const result = await f.t.action(internal.files_nodes_content.create_file_node_internal, {
		workspaceId,
		path: "/plugin/1/src/file.js",
		rawText: text,
	});
	if (result._nay) throw new Error(result._nay.message);
	const nodeId = result._yay.nodeId;
	await f.t.run(async (ctx) => {
		const rows = await ctx.db
			.query("files_plain_text_chunks")
			.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
				q
					.eq("organizationId", organizationId)
					.eq("workspaceId", workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", nodeId),
			)
			.collect();
		for (const row of rows)
			await ctx.db.patch("files_plain_text_chunks", row._id, { hasChunkAbove: row.chunkIndex > 0 });
	});
	const before = await f.t.query(internal.migrations.s9_saved_before, { nodeId });
	expect(before.legacy).toBe(true);
	const published = await test_run_with_flush(f.t, async (ctx) => ({
		result: await migrations_s9_db_saved(ctx, nodeId, before.hash),
		metrics: await ctx.meta.getTransactionMetrics(),
	}));
	Object.assign(task.meta, { metrics: published.metrics });
	expect(published.result).toMatchObject({ rebuilt: 1663 });
	expect(await f.t.query(internal.migrations.s9_saved_audit, { nodeId, hash: before.hash })).toMatchObject({
		legacy: false,
	});
}, 300_000);

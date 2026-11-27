import { expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import {
	test_convex,
	test_create_saved_text_file,
	test_db_hold_move_slot,
	test_finish_file_index,
	test_mocks_fill_db_with,
	test_spy_handler,
} from "./setup.test.ts";
import { process_workspace_deletion_request } from "./data_deletion.ts";
import { mock_nodes_content_storage } from "./files_nodes_content.setup.test.ts";
import { fixture } from "./files_pending_overlay.setup.test.ts";
import { files_db_insert_pending_update } from "../server/files.ts";
import { files_draft_split_db } from "../server/files-draft-split-pause.ts";

test("an active Move blocks the first copy and a resumed page", async () => {
	const t = test_convex();
	const cohort = await t.run(async (ctx) => test_db_hold_move_slot(ctx, await test_mocks_fill_db_with.membership(ctx)));
	await expect(t.mutation(internal.files_draft_split.begin, {})).rejects.toThrow("Wait for all Moves");
	await t.run((ctx) => ctx.db.patch("files_move_cohorts", cohort, { phase: "complete" }));
	const id = await t.mutation(internal.files_draft_split.begin, {});
	await t.run((ctx) => ctx.db.patch("files_move_cohorts", cohort, { phase: "staging" }));
	await expect(t.mutation(internal.files_draft_split.page, { id, step: 0, cursor: null })).rejects.toThrow(
		"Wait for all Moves",
	);
});

test.each(["paused", "audited"])("a lost operator leaves the %s pause only until its deadline", async (phase) => {
	vi.useFakeTimers();
	try {
		const t = test_convex();
		const id = await t.mutation(internal.files_draft_split.begin, {});
		const status = () => t.query(internal.files_draft_split.status, {});
		const advance = async (step: number) => {
			let run = (await status())!;
			while (run.step < step) {
				await t.mutation(internal.files_draft_split.page, { id, step: run.step, cursor: run.cursor });
				run = (await status())!;
			}
		};
		await advance(8);
		await t.mutation(internal.files_draft_split.pause, { id });
		if (phase === "audited") await advance(10);
		const previous = (await status())!;
		expect(previous.phase).toBe(phase);
		const timers = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
		expect(
			timers.some((job) => job.name.endsWith(":recover") && job.scheduledTime === previous.pausedAt! + 180_000),
			"the pause commits its own timed recovery",
		).toBe(true);
		await vi.advanceTimersByTimeAsync(180_000);
		await t.finishInProgressScheduledFunctions();
		const recovered = (await status())!;
		expect(recovered, "the database reopens edits without the operator").toMatchObject({
			phase: "prepare",
			step: 0,
			lastPause: { startedAt: previous.pausedAt, auditedAt: previous.auditedAt, endedAt: previous.pausedAt! + 180_000 },
		});
		await expect(t.mutation(internal.files_draft_split.pause, { id })).rejects.toThrow("Repeat the preparation");
		await advance(8);
		await t.mutation(internal.files_draft_split.pause, { id });
		await t.mutation(internal.files_pending_holds.recover, {});
		expect((await status())?.phase, "a replay of the old timer keeps the new pause").toBe("paused");
	} finally {
		vi.useRealTimers();
	}
});

test("a deletion worker waits in its queue when the pause starts during a batch", async () => {
	vi.useFakeTimers();
	try {
		const t = test_convex();
		const id = await t.mutation(internal.files_draft_split.begin, {});
		const request = await t.run(async (ctx) => {
			const { userId, organizationId, workspaceId } = await test_mocks_fill_db_with.membership(ctx);
			return ctx.db.insert("data_deletion_requests", {
				userId, organizationId, workspaceId, scope: "workspace", eligibleAt: Date.now() - 1,
			});
		});
		test_spy_handler(process_workspace_deletion_request, async (handler, ctx, args) => {
			await ctx.db.patch("files_draft_split_runs", id, { phase: "paused", pausedAt: Date.now() });
			return handler(ctx, args);
		});
		const result = await t.action(internal.data_deletion.process_deletion_requests, { _test_disableReschedule: true });
		expect(result, "a pause during the batch leaves the worker due").toEqual({ steps: 1, shouldReschedule: true });
		expect(await t.run((ctx) => ctx.db.get("data_deletion_requests", request))).not.toBeNull();
		await t.action(internal.data_deletion.process_deletion_requests, {});
		const jobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
		expect(jobs.filter((job) => job.name.endsWith(":enqueue_deletion_requests_processing")),
			"pause retries use the single-worker queue").toHaveLength(1);
	} finally {
		vi.restoreAllMocks();
		vi.useRealTimers();
	}
});

test("a discarded draft keeps its scheduled cleanup during the final audit", async () => {
	vi.useFakeTimers();
	try {
		const f = await fixture(true);
		const target = await f.create_private("/discard.md");
		await f.undo(target);
		const task = await f.t.run((ctx) => ctx.db.query("files_pending_node_cleanup_tasks").unique());
		if (!task) throw Error("Expected a cleanup task for the discarded file.");
		const id = await f.t.mutation(internal.files_draft_split.begin, {});
		await f.t.run((ctx) => ctx.db.patch("files_draft_split_runs", id, { phase: "paused", pausedAt: Date.now() }));
		await f.t.mutation(internal.files_pending_nodes.cleanup_discarded_node, { privateNodeId: task.privateNodeId });
		const retry = await f.t.run((ctx) => ctx.db.get("files_pending_node_cleanup_tasks", task._id));
		expect(retry?.nextAttemptAt, "the task records its next wake during the pause").toBe(Date.now() + 5_000);
		expect(retry?.scheduledFunctionId).not.toEqual(task.scheduledFunctionId);
		await f.t.mutation(internal.files_pending_nodes.recover_discarded_node_cleanup, {});
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_node_cleanup_tasks", task._id))).toEqual(retry);
		await f.t.mutation(internal.files_draft_split.reopen, { id });
		vi.setSystemTime(retry!.nextAttemptAt);
		await f.t.mutation(internal.files_pending_nodes.cleanup_discarded_node, { privateNodeId: task.privateNodeId });
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_node_cleanup_tasks", task._id))).not.toEqual(retry);
	} finally {
		vi.useRealTimers();
	}
});

test("a saved file can finish indexing without invalidating the private draft audit", async () => {
	vi.useFakeTimers();
	mock_nodes_content_storage();
	try {
		const { t, asU: owner, db: { membershipId } } = await fixture(true);
		const nodeId = await test_create_saved_text_file(t, { membershipId, path: "/audit.md", textContent: "# Before" });
		expect(await owner.mutation(api.files_nodes_content.set_file_non_collaborative, {
			membershipId, nodeId, acknowledgeDropCollaborativeHistory: true,
		})).toHaveProperty("_yay");
		await test_finish_file_index(t, nodeId);
		const id = await t.mutation(internal.files_draft_split.begin, {});
		let state = (await t.query(internal.files_draft_split.status, {}))!;
		while (state.step < 8) {
			await t.mutation(internal.files_draft_split.page, { id, step: state.step, cursor: state.cursor });
			state = (await t.query(internal.files_draft_split.status, {}))!;
		}
		expect(await owner.action(api.files_nodes_content.replace_file_content, {
			membershipId, nodeId, requestId: "during-draft-audit", text: "# After",
		})).toHaveProperty("_yay");
		await test_finish_file_index(t, nodeId);
		expect((await t.query(internal.files_draft_split.status, {}))?.version, "saved indexing preserves the draft audit").toBe(state.version);
		await t.mutation(internal.files_draft_split.pause, { id });
	} finally {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		vi.useRealTimers();
	}
});

test("the final copy keeps every revision and duplicate, repairs deleted rows, and restarts a mid-page job", async ({
	task,
}) => {
	vi.useFakeTimers();
	try {
		const t = test_convex();
		const f = await t.run(async (ctx) => {
			const { organizationId, workspaceId, userId, membershipId, files } =
				await test_mocks_fill_db_with.nested_files(ctx);
			const node = files.file_root_1_child_1;
			const target = { kind: "saved" as const, id: node._id };
			const sequence = await ctx.db.insert("files_yjs_docs_last_sequences", {
				organizationId,
				workspaceId,
				fileNodeId: node._id,
				lastSequence: 137,
				unmaterializedUpdateCount: 2,
				unmaterializedUpdateBytes: 19,
				lineageGeneration: 3,
			});
			await ctx.db.patch("files_nodes", node._id, { yjsLastSequenceId: sequence });
			const savedCheckpoint = await ctx.db.insert("files_pending_updates_last_sequence_saved", {
				organizationId,
				workspaceId,
				userId,
				fileNodeId: node._id,
				lastSequenceSaved: 130,
				pendingContentVersion: 1,
				updatedAt: Date.now(),
			});
			const foreign = await test_mocks_fill_db_with.membership(ctx, {
				organizationName: "other",
				workspaceName: "other",
			});
			const pendingUpdateId = await files_db_insert_pending_update(ctx, {
				organizationId,
				workspaceId,
				userId,
				target,
				revision: 4,
				size: 50,
				updatedAt: Date.now(),
			});
			const fields = { organizationId, workspaceId, userId, target, pendingUpdateId, sourceKind: "pending" as const };
			const old = await ctx.db.insert("files_plain_text_chunks", {
				...fields,
				proposalRevision: 1,
				chunkIndex: 0,
				plainTextChunk: "old",
				startIndex: 0,
				endIndex: 3,
				lineStart: 1,
				lineEnd: 1,
				chunkFlags: 0,
				hasChunkAbove: false,
				hasChunkBelow: false,
			});
			const current = await ctx.db.insert("files_plain_text_chunks", {
				...fields,
				proposalRevision: 4,
				chunkIndex: 0,
				plainTextChunk: "current",
				startIndex: 0,
				endIndex: 7,
				lineStart: 1,
				lineEnd: 1,
				chunkFlags: 0,
				hasChunkAbove: false,
				hasChunkBelow: false,
			});
			const field = {
				...fields,
				proposalRevision: 4,
				fieldPath: "metadata.test",
				path: node.path,
				treePath: node.treePath,
				docKind: "field" as const,
			};
			for (let i = 0; i < 35; i++) await ctx.db.insert("files_metadata_docs", field);
			for (const [valueKind, searchValue] of [
				["string", ""],
				["number", 0],
				["boolean", false],
				["maybe_date", 1_700_000_000_000],
			] as const)
				await ctx.db.insert("files_metadata_docs", { ...field, docKind: "value", valueKind, searchValue });
			const key = String(node._id),
				nextAttemptAt = Date.now() + 100_000;
			const scheduledFunctionId = await ctx.scheduler.runAfter(100_000, internal.files_pending_overlay.run_job, {
				kind: "saved_node",
				key,
				nextAttemptAt,
			});
			const job = await ctx.db.insert("files_pending_overlay_jobs", {
				organizationId,
				workspaceId,
				kind: "saved_node",
				key,
				savedNodeId: node._id,
				nextAttemptAt,
				scheduledFunctionId,
				attempts: 2,
				cursor: JSON.stringify({
					phase: 5,
					pending: [current],
					isDone: false,
					page: "old table cursor",
					proposalId: pendingUpdateId,
					proposalPage: "old outer position",
					rerun: true,
				}),
			});
			return {
				old,
				current,
				job,
				scheduledFunctionId,
				pendingUpdateId,
				membershipId,
				userId,
				target,
				sequence,
				savedCheckpoint,
				foreign,
			};
		});
		const proposal = await t.run((ctx) => ctx.db.get("files_pending_updates", f.pendingUpdateId));
		const sequenceBefore = await t.run((ctx) => ctx.db.get("files_yjs_docs_last_sequences", f.sequence));
		const checkpointBefore = await t.run((ctx) =>
			ctx.db.get("files_pending_updates_last_sequence_saved", f.savedCheckpoint),
		);
		const id = await t.mutation(internal.files_draft_split.begin, {});
		const advance = async (limit: number) => {
			for (let i = 0; i < 100; i++) {
				const state = (await t.query(internal.files_draft_split.status, {}))!;
				if (state.step === limit) return;
				await t.mutation(internal.files_draft_split.page, { id, step: state.step, cursor: state.cursor });
			}
			throw Error("Copy failed to advance");
		};
		await advance(2);
		expect(
			await t.run((ctx) => ctx.db.query("files_pending_plain_text_chunks").collect()),
			"copy includes the stale revision",
		).toHaveLength(2);
		const copiedMetadata = await t.run((ctx) => ctx.db.query("files_pending_metadata_docs").collect());
		expect(copiedMetadata.filter((row) => row.docKind === "field")).toHaveLength(35);
		const values = copiedMetadata.filter((row) => row.docKind === "value");
		const byKind = Object.fromEntries(values.map((row) => [row.valueKind, row.searchValue]));
		expect(byKind, "copied values keep their types").toEqual({
			string: "",
			number: 0,
			boolean: false,
			maybe_date: 1_700_000_000_000,
		});
		const beforeDrain = (await t.query(internal.files_draft_split.status, {}))!;
		await t.mutation(internal.files_pending_updates.drain_pending_update_docs, {
			pendingUpdateId: f.pendingUpdateId,
			tableIndex: 1,
		});
		expect(
			(await t.query(internal.files_draft_split.status, {}))?.version,
			"the ordinary drain invalidates the copy",
		).toBe(beforeDrain.version + 1);
		expect(await t.run((ctx) => ctx.db.get("files_plain_text_chunks", f.old))).toBeNull();
		await t.mutation(internal.files_draft_split.reopen, { id });
		await advance(2);
		await t.run(async (ctx) => {
			const db = files_draft_split_db(ctx);
			await db.patch("files_plain_text_chunks", f.current, { plainTextChunk: "edited!" });
		});
		await expect(advance(4), "reverse preparation repairs edits made after the forward copy").resolves.toBeUndefined();
		const copy = (await t.run((ctx) => ctx.db.query("files_pending_plain_text_chunks").unique()))!;
		expect(copy.plainTextChunk, "final pass copies concurrent edits").toBe("edited!");
		await t.run((ctx) => ctx.db.patch("files_pending_plain_text_chunks", copy._id, { plainTextChunk: "broken" }));
		await expect(advance(10), "audit rejects changed draft text").rejects.toThrow("Draft text differs");
		await t.run((ctx) => ctx.db.patch("files_pending_plain_text_chunks", copy._id, { plainTextChunk: "edited!" }));
		await advance(8);
		await t.run((ctx) =>
			files_draft_split_db(ctx).patch("files_plain_text_chunks", f.current, { plainTextChunk: "later!!" }),
		);
		await expect(
			t.mutation(internal.files_draft_split.pause, { id }),
			"late edit invalidates the audit",
		).rejects.toThrow("Drafts changed");
		await t.mutation(internal.files_draft_split.reopen, { id });
		await advance(8);
		const wallStart = vi.getRealSystemTime();
		await t.mutation(internal.files_draft_split.pause, { id });
		const owner = t.withIdentity({ issuer: "https://clerk.test", external_id: f.userId });
		expect(
			await t.mutation(internal.data_deletion.hard_delete_user_data, { userId: f.userId }),
			"account reset waits without deleting data",
		).toEqual({ done: false, deletedCount: 0 });
		const outsider = t.withIdentity({ issuer: "https://clerk.test", external_id: f.foreign.userId });
		expect(
			await outsider.query(api.files_pending_target.get_file_pending_target, {
				membershipId: f.foreign.membershipId,
				target: f.target,
			}),
			"a different tenant cannot read the draft during the pause",
		).toBeNull();
		expect(
			await owner.query(api.files_pending_target.get_file_pending_target, {
				membershipId: f.membershipId,
				target: f.target,
			}),
			"the owner's draft remains readable",
		).not.toBeNull();
		expect(
			await owner.mutation(api.files_pending_updates.discard_file_pending_update, {
				membershipId: f.membershipId,
				target: f.target,
				pendingUpdateId: f.pendingUpdateId,
				reviewedRevision: 4,
			}),
			"a paused edit has a retry reply",
		).toMatchObject({ _nay: { message: "Draft edits are briefly paused. Try again in a moment." } });
		await expect(
			t.run((ctx) => files_draft_split_db(ctx).delete("files_plain_text_chunks", f.current)),
		).rejects.toThrow("briefly paused");
		await advance(10);
		Object.assign(task.meta, { localPauseToAuditMs: vi.getRealSystemTime() - wallStart });
		expect(await t.run((ctx) => ctx.db.get("files_pending_updates", f.pendingUpdateId))).toEqual(proposal);
		expect(
			await t.run((ctx) => ctx.db.get("files_yjs_docs_last_sequences", f.sequence)),
			"active sequence and lineage survive",
		).toEqual(sequenceBefore);
		expect((await t.run((ctx) => ctx.db.get("files_nodes", f.target.id)))?.yjsLastSequenceId).toBe(f.sequence);
		expect(await t.run((ctx) => ctx.db.get("files_pending_updates_last_sequence_saved", f.savedCheckpoint))).toEqual(
			checkpointBefore,
		);
		const job = (await t.run((ctx) => ctx.db.get("files_pending_overlay_jobs", f.job)))!;
		expect(job.scheduledFunctionId).toBe(f.scheduledFunctionId);
		expect(JSON.parse(job.cursor!), "restart physical IDs and cursor together").toMatchObject({
			phase: 5,
			pending: [],
			page: null,
			proposalId: null,
			isDone: false,
			rerun: true,
		});
		vi.setSystemTime(job.nextAttemptAt);
		await t.mutation(internal.files_pending_overlay.run_job, {
			kind: job.kind,
			key: job.key,
			nextAttemptAt: job.nextAttemptAt,
		});
		const waiting = (await t.run((ctx) => ctx.db.get("files_pending_overlay_jobs", f.job)))!;
		expect(waiting.cursor, "waiting keeps the audited position").toBe(job.cursor);
		expect(waiting.scheduledFunctionId, "the waiting job owns its replacement timer").not.toBe(job.scheduledFunctionId);
		await expect(t.mutation(internal.files_draft_split.discard_stage, { id })).rejects.toThrow("Reopen draft writes");
		await t.mutation(internal.files_draft_split.reopen, { id });
		await t.run((ctx) =>
			files_draft_split_db(ctx).patch("files_plain_text_chunks", f.current, { plainTextChunk: "resumed" }),
		);
		let removed = false;
		for (let page = 0; page < 10 && !removed; page++)
			removed = (await t.mutation(internal.files_draft_split.discard_stage, { id })).done;
		expect(removed, "abandoned copies are removed in bounded pages").toBe(true);
		expect(await t.run((ctx) => ctx.db.query("files_pending_metadata_docs").first())).toBeNull();
		expect((await t.run((ctx) => ctx.db.get("files_plain_text_chunks", f.current)))?.plainTextChunk).toBe("resumed");
		expect(await t.run((ctx) => ctx.db.get("files_pending_updates", f.pendingUpdateId))).toEqual(proposal);
	} finally {
		vi.useRealTimers();
	}
});

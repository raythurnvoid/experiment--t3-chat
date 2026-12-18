import { Workpool } from "@convex-dev/workpool";
import { getFunctionName, type FunctionReturnType } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import {
	test_drain_billing_usage_event_outbox,
	test_mocks,
	test_progress_guard,
	test_spy_handler,
	test_spy_move_ranges,
} from "./setup.test.ts";
import { advance as advance_cohort } from "./files_move_cohorts.ts";
import type { Id } from "./_generated/dataModel.js";
import {
	mark_copied,
	finish_review,
	fixture,
	mock_review_storage,
	private_media,
	private_node,
	saved_text,
	stage_text,
	start_review,
} from "./files_pending_update_runs_content.setup.test.ts";
import {
	files_db_load_pending_update_yjs_state_bytes,
	files_db_patch_pending_update,
	files_u8_to_array_buffer,
} from "../server/files.ts";
import { files_yjs_doc_create_from_array_buffer_update } from "../shared/files-yjs.ts";
import { files_yjs_doc_get_text } from "../shared/files-tiptap.ts";
import { files_metadata_maps_db_read } from "../server/files-metadata-maps.ts";

beforeEach(mock_review_storage);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("review job content", () => {
	test("rebinds only the exact partial Save remainder hold to its published target", async () => {
		const f = await fixture();
		const draft = await private_node({ f, path: "/partial.txt", text: "initial\n" });
		const other = await private_node({ f, path: "/other" });
		const batch = await f.asUser.mutation(api.files_pending_updates.create_file_pending_update_operation_batch, {
			membershipId: f.db.membershipId,
			target: draft.target,
			expectedPendingContentVersion: null,
		});
		if (batch._nay) throw new Error(batch._nay.message);
		const partial = await stage_text({
			f,
			target: draft.target,
			operationBatchId: batch._yay.operationBatchId,
			text: "selected\n",
			pendingUpdateId: draft._id,
			unstagedText: "remainder\n",
		});
		const runId = await start_review({ f, proposals: [partial, other], selected: "staged" });
		await f.t.mutation(internal.files_pending_update_runs.advance, { runId });
		// The first step only takes the Review's ticket. The next step starts its group.
		await f.t.mutation(internal.files_pending_update_runs.advance, { runId });
		const unit = await f.t.run((ctx) =>
			ctx.db
				.query("files_pending_update_run_units")
				.withIndex("by_run_order", (q) => q.eq("runId", runId))
				.first(),
		);
		expect(unit?.status).toBe("preparing");
		if (!unit?.cohortId) throw new Error("Expected the partial Save group");
		const progress = test_progress_guard();
		for (let pass = 0; pass < 50_000; pass++) {
			const cohort = await f.t.run((ctx) => ctx.db.get("files_move_cohorts", unit.cohortId!));
			if (!cohort) throw new Error("Expected the partial Save group");
			progress(cohort, `Move ${cohort.phase}/${cohort.workPhase} step ${cohort.step}`);
			if (cohort.phase === "complete") {
				await f.t.mutation(internal.files_pending_update_runs.settle_cohort, { cohortId: cohort._id });
				break;
			}
			await f.t.action(internal.files_move_run.run, {
				cohortId: cohort._id,
				step: cohort.step,
				runGeneration: cohort.runJob?.generation ?? null,
				mode: "step",
			});
			if (pass === 49_999) throw new Error("Partial Save did not finish");
		}
		const remainder = await f.t.run((ctx) => ctx.db.get("files_pending_updates", partial._id));
		expect(remainder).toMatchObject({ target: { kind: "saved" }, revision: partial.revision + 1 });
		if (remainder?.target.kind !== "saved") throw new Error("Expected the saved remainder");
		expect(await saved_text(f, remainder.target.id)).toBe("selected\n");
		const hold = await f.t.run((ctx) =>
			ctx.db
				.query("files_pending_holds")
				.withIndex("by_pendingUpdate", (q) => q.eq("pendingUpdateId", remainder._id))
				.unique(),
		);
		expect(hold).toMatchObject({
			target: remainder.target,
			privateGeneration: null,
			role: "review",
			producer: { id: runId },
		});
		vi.setSystemTime(Date.now() + 10 * 60 * 1000);
		const result = await finish_review({ f, runId });
		expect(result?.activity).toMatchObject({ status: "succeeded", progress: { completed: 2 } });
		await f.t.mutation(internal.files_pending_holds.release_producer, {
			producer: { kind: "files_pending_update_run", id: runId },
		});
		// The release moves only the expiry, to the review's fixed deadline.
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", remainder._id))).toEqual({
			...remainder,
			expiresAt: result!.activity.finishedAt! + 4 * 60 * 60 * 1000,
		});
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_node_publish_receipts").collect())).toHaveLength(2);
	});

	test("keeps a partial Save remainder held after Stop until published repair finishes", async () => {
		const f = await fixture();
		const draft = await private_node({ f, path: "/partial.txt", text: "initial\n" });
		const other = await private_node({ f, path: "/other" });
		const batch = await f.asUser.mutation(api.files_pending_updates.create_file_pending_update_operation_batch, {
			membershipId: f.db.membershipId,
			target: draft.target,
			expectedPendingContentVersion: null,
		});
		if (batch._nay) throw new Error(batch._nay.message);
		const partial = await stage_text({
			f,
			target: draft.target,
			operationBatchId: batch._yay.operationBatchId,
			text: "selected\n",
			pendingUpdateId: draft._id,
			unstagedText: "remainder\n",
		});
		const runId = await start_review({ f, proposals: [partial, other], selected: "staged" });
		await f.t.mutation(internal.files_pending_update_runs.advance, { runId });
		// The first step only takes the Review's ticket. The next step starts its group.
		await f.t.mutation(internal.files_pending_update_runs.advance, { runId });
		const unit = await f.t.run((ctx) =>
			ctx.db
				.query("files_pending_update_run_units")
				.withIndex("by_run_order", (q) => q.eq("runId", runId))
				.first(),
		);
		if (!unit?.cohortId) throw new Error("Expected the partial Save group");
		const cohortId = unit.cohortId;
		const progress = test_progress_guard();
		for (let pass = 0; pass < 50_000; pass++) {
			const cohort = await f.t.run((ctx) => ctx.db.get("files_move_cohorts", cohortId));
			if (!cohort) throw new Error("Expected the partial Save group");
			progress(cohort, `Move ${cohort.phase}/${cohort.workPhase} step ${cohort.step}`);
			if (cohort.publishedAt !== null) {
				expect(cohort.workPhase).toBe("finish_content");
				break;
			}
			await f.t.action(internal.files_move_run.run, {
				cohortId,
				step: cohort.step,
				runGeneration: cohort.runJob?.generation ?? null,
				mode: "step",
			});
			if (pass === 49_999) throw new Error("Partial Save did not publish");
		}
		const beforeRepair = await f.t.run((ctx) => ctx.db.get("files_pending_updates", partial._id));
		expect(beforeRepair).toMatchObject({ target: partial.target, revision: partial.revision });
		const current = await f.asUser.query(api.files_pending_update_runs.get, {
			membershipId: f.db.membershipId,
			runId,
		});
		if (!current) throw new Error("Expected the review Activity");
		vi.setSystemTime(Date.now() + 60_000);
		expect(
			await f.asUser.mutation(api.activities.request_stop, {
				membershipId: f.db.membershipId,
				activityId: current.activity._id,
			}),
		).toEqual({ _yay: null });
		// Stop keeps the Activity until repair ends, so the review deadline is not fixed yet.
		const stopped = await f.t.run((ctx) => ctx.db.get("files_pending_update_runs", runId));
		expect(stopped?.outputReviewUntil).toBeUndefined();
		const producer = { kind: "files_pending_update_run" as const, id: runId };
		const getHold = () =>
			f.t.run((ctx) =>
				ctx.db
					.query("files_pending_holds")
					.withIndex("by_producer_pendingUpdate_role", (q) =>
						q
							.eq("producer.kind", producer.kind)
							.eq("producer.id", runId)
							.eq("pendingUpdateId", partial._id)
							.eq("role", "review"),
					)
					.unique(),
			);
		const hold = await getHold();
		expect(hold).toMatchObject({ target: partial.target, privateGeneration: 1 });
		await expect(
			f.t.mutation(internal.files_pending_holds.release_producer, { producer }),
			"terminal hold release waits for published repair and finishes afterward",
		).resolves.toBeNull();
		expect(await getHold()).toEqual(hold);
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", partial._id))).toEqual(beforeRepair);
		// Deliver the real expiry job while the original draft is due and repair still owns it.
		vi.setSystemTime(partial.expiresAt + 1);
		await expect(
			f.t.mutation(internal.files_pending_updates.expire_file_pending_updates, f.scope),
			"due expiry waits for published repair without changing the remainder",
		).resolves.toBeNull();
		expect(await getHold()).toEqual(hold);
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", partial._id))).toEqual(beforeRepair);
		const repairProgress = test_progress_guard();
		for (let pass = 0; pass < 50_000; pass++) {
			const cohort = await f.t.run((ctx) => ctx.db.get("files_move_cohorts", cohortId));
			if (!cohort) throw new Error("Expected the partial Save group");
			repairProgress(cohort, `Move ${cohort.phase}/${cohort.workPhase} step ${cohort.step}`);
			if (cohort.phase === "complete") break;
			await f.t.action(internal.files_move_run.run, {
				cohortId,
				step: cohort.step,
				runGeneration: cohort.runJob?.generation ?? null,
				mode: "step",
			});
			if (pass === 49_999) throw new Error("Stopped partial Save did not finish repair");
		}
		await f.t.mutation(internal.files_pending_update_runs.settle_cohort, { cohortId });
		const outputReviewUntil = (await f.t.run((ctx) => ctx.db.get("files_pending_update_runs", runId)))
			?.outputReviewUntil;
		if (outputReviewUntil === undefined) throw new Error("Expected the fixed review deadline");
		expect(outputReviewUntil).toBeGreaterThan(partial.expiresAt);
		await f.t.mutation(internal.files_move_cohorts.wake_waiters, { cohortId });
		expect(await f.t.mutation(internal.files_pending_holds.release_producer, { producer })).toBeNull();
		expect(await getHold()).toBeNull();
		const remainder = await f.t.run((ctx) => ctx.db.get("files_pending_updates", partial._id));
		expect(remainder).toMatchObject({ target: { kind: "saved" }, revision: partial.revision + 1 });
		if (remainder?.target.kind !== "saved") throw new Error("Expected the saved remainder");
		expect(await saved_text(f, remainder.target.id)).toBe("selected\n");
		const remainderText = await f.t.run(async (ctx) => {
			if (!remainder.content) throw new Error("Expected the remainder content");
			const state = await ctx.db.get("files_pending_update_yjs_states", remainder.content.unstagedStateId);
			if (!state) throw new Error("Expected the remainder state");
			const bytes = await files_db_load_pending_update_yjs_state_bytes(ctx, { stateDoc: state });
			if (bytes._nay) throw new Error(bytes._nay.message);
			const yjsDoc = files_yjs_doc_create_from_array_buffer_update(files_u8_to_array_buffer(bytes._yay));
			const text = files_yjs_doc_get_text({ yjsDoc, rootKind: "plain_text" });
			if (text._nay) throw new Error(text._nay.message);
			return text._yay;
		});
		expect(remainderText).toBe("remainder\n");
		expect(remainder.expiresAt).toBeGreaterThanOrEqual(outputReviewUntil);
		vi.setSystemTime(Date.now() + 60_000);
		expect(await f.t.mutation(internal.files_pending_holds.release_producer, { producer })).toBeNull();
		expect(
			await f.asUser.mutation(api.activities.request_stop, {
				membershipId: f.db.membershipId,
				activityId: current.activity._id,
			}),
		).toEqual({ _yay: null });
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", partial._id))).toEqual(remainder);
		expect((await f.t.run((ctx) => ctx.db.get("files_pending_update_runs", runId)))?.outputReviewUntil).toBe(
			outputReviewUntil,
		);
	});

	test("finishes published repair when the payer doc is gone", async () => {
		const f = await fixture();
		const draft = await private_node({ f, path: "/note.txt", text: "hello\n" });
		const runId = await start_review({ f, proposals: [draft] });
		await f.t.mutation(internal.files_pending_update_runs.advance, { runId });
		// The first step only takes the Review's ticket. The next step starts its group.
		await f.t.mutation(internal.files_pending_update_runs.advance, { runId });
		const unit = await f.t.run((ctx) =>
			ctx.db
				.query("files_pending_update_run_units")
				.withIndex("by_run_order", (q) => q.eq("runId", runId))
				.first(),
		);
		if (!unit?.cohortId) throw new Error("Expected the Save group");
		const cohortId = unit.cohortId;
		const cohort = async () => (await f.t.run((ctx) => ctx.db.get("files_move_cohorts", cohortId)))!;
		for (let pass = 0; (await cohort()).publishedAt === null; pass++) {
			if (pass === 5_000) throw new Error("The Save did not publish");
			await f.t.action(internal.files_move_run.run, {
				cohortId,
				step: (await cohort()).step,
				runGeneration: (await cohort()).runJob?.generation ?? null,
				mode: "step",
			});
		}
		// An organization owner can pay for this group. Their user doc can be deleted after publication.
		await f.t.run(async (ctx) => {
			const ownerId = await ctx.db.insert("users", { clerkUserId: "clerk_deleted_owner" });
			await ctx.db.patch("files_move_cohorts", cohortId, { billedUserId: ownerId });
			await ctx.db.delete("users", ownerId);
		});
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		for (let pass = 0; (await cohort()).phase !== "complete"; pass++) {
			if (pass === 100) break;
			await f.t.action(internal.files_move_run.run, {
				cohortId,
				step: (await cohort()).step,
				runGeneration: (await cohort()).runJob?.generation ?? null,
				mode: "step",
			});
		}
		expect((await cohort()).phase, "published repair finishes without its payer").toBe("complete");
		expect(errors.mock.calls.map((call) => call[0])).toEqual([
			"Published Move lost its payer. Skipping its billing event.",
		]);
		expect(
			(await f.t.run((ctx) => ctx.db.query("files_move_cohort_items").collect())).map((item) => item.billingState),
		).toEqual(["payer_missing"]);
	});

	test("saves independent Copy replacements separately with exact target IDs and one charge each", async () => {
		const f = await fixture();
		const initial = [];
		for (const root of ["source", "target"]) {
			initial.push(await private_node({ f, path: `/${root}` }));
			for (const name of ["a", "b"])
				initial.push(await private_node({ f, path: `/${root}/${name}.txt`, text: `${root} ${name}\n` }));
		}
		expect((await finish_review({ f, runId: await start_review({ f, proposals: initial }) }))?.activity.status).toBe(
			"succeeded",
		);
		const before = await f.t.run((ctx) => ctx.db.query("files_nodes").collect());
		const parent = before.find((node) => node.path === "/target")!;
		const sources = before
			.filter((node) => node.path.startsWith("/source/"))
			.map((node) => ({ kind: "saved" as const, id: node._id }));
		const thread = await f.asUser.mutation(api.ai_chat.thread_create, {
			membershipId: f.db.membershipId,
			clientGeneratedId: "copy-replacements",
			lastMessageAt: Date.now(),
		});
		if (thread._nay) throw new Error(thread._nay.message);
		const copied = await f.t.mutation(internal.files_transfer.start_for_agent, {
			membershipId: f.db.membershipId,
			threadId: thread._yay.threadId,
			requestId: "copy-replacements",
			kind: "copy",
			sourceWorkspace: "current",
			destinationWorkspace: "current",
			expectedSourceCount: 2,
			sources,
			targetParent: { kind: "saved", id: parent._id },
			targetPath: "/target",
			targetName: null,
			missingParentNames: [],
			conflictPolicy: { file: "replace", folder: "error" },
		});
		if (copied._nay) throw new Error(copied._nay.message);
		expect(
			await f.t.mutation(internal.files_transfer.seal_for_agent, {
				membershipId: f.db.membershipId,
				threadId: thread._yay.threadId,
				runId: copied._yay.runId,
			}),
		).toEqual({ _yay: null });
		for (let pass = 0; pass < 100; pass++) {
			await f.t.mutation(internal.files_transfer.advance, { runId: copied._yay.runId });
			const items = await f.t.run((ctx) => ctx.db.query("files_transfer_items").collect());
			for (const item of items.filter((item) => item.state === "copying")) {
				if (!item.workId) throw new Error("Expected the Copy worker");
				await f.t.action(internal.files_nodes_content.copy_transfer_file, { itemId: item._id, attempt: item.attempt });
				await f.t.mutation(internal.files_transfer.handle_copy_complete, {
					workId: item.workId,
					context: { itemId: item._id, attempt: item.attempt },
					result: { kind: "success", returnValue: null },
				});
			}
			const activity = await f.t.run((ctx) => ctx.db.get("activities", copied._yay.activityId));
			if (activity?.status === "succeeded") break;
			if (pass === 99) throw new Error(`Copy did not finish: ${activity?.status}`);
		}
		const proposals = await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect());
		expect(proposals).toHaveLength(2);
		expect(
			proposals.every(
				(proposal) => proposal.target.kind === "saved" && proposal.copiedFrom && proposal.pendingReplacement,
			),
		).toBe(true);
		for (const name of ["a", "b"])
			expect(await saved_text(f, before.find((node) => node.path === `/target/${name}.txt`)!._id)).toBe(
				`target ${name}\n`,
			);
		// Send the earlier saves first, so the spy below sees only this review's charges.
		await test_drain_billing_usage_event_outbox(f.t);
		const enqueue = vi.spyOn(Workpool.prototype, "enqueueAction");
		const runId = await start_review({ f, proposals });
		expect(
			await f.t.run((ctx) =>
				ctx.db
					.query("files_pending_update_run_units")
					.withIndex("by_run_order", (q) => q.eq("runId", runId))
					.collect(),
			),
		).toMatchObject([
			{ kind: "cohort", itemCount: 1 },
			{ kind: "cohort", itemCount: 1 },
		]);
		expect((await finish_review({ f, runId }))?.activity).toMatchObject({
			status: "succeeded",
			progress: { completed: 2 },
		});
		for (const name of ["a", "b"]) {
			const destination = before.find((node) => node.path === `/target/${name}.txt`)!;
			expect(await f.t.run((ctx) => ctx.db.get("files_nodes", destination._id))).toMatchObject({
				path: destination.path,
				archiveOperationId: null,
			});
			expect(await saved_text(f, destination._id)).toBe(`source ${name}\n`);
			expect(await saved_text(f, before.find((node) => node.path === `/source/${name}.txt`)!._id)).toBe(
				`source ${name}\n`,
			);
		}
		// Billed events, after the outbox drainer sent them.
		const billing = async () => {
			await test_drain_billing_usage_event_outbox(f.t);
			return enqueue.mock.calls
				.filter((call) => getFunctionName(call[1]) === "billing:ingest_events")
				.flatMap((call) => (call[2] as { events: unknown[] }).events);
		};
		expect(await billing()).toHaveLength(2);
		const units = await f.t.run((ctx) =>
			ctx.db
				.query("files_pending_update_run_units")
				.withIndex("by_run_order", (q) => q.eq("runId", runId))
				.collect(),
		);
		for (const unit of units)
			await f.t.action(internal.files_pending_update_runs.prepare_unit, {
				runId,
				fence: 0,
				unitId: unit._id,
				attemptFence: unit.attemptFence - 1,
			});
		expect(await billing()).toHaveLength(2);
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect())).toEqual([]);
		expect((await f.t.run((ctx) => ctx.db.query("files_nodes").collect())).map((node) => node._id)).toEqual(
			before.map((node) => node._id),
		);
	});

	test.each([false, true])(
		"plans an embed added through public edits after Copy (captured media: %s)",
		async (hasCapturedMedia) => {
			const f = await fixture();
			const oldImage = hasCapturedMedia ? await private_media({ f, path: "/old-image.png" }) : null;
			const sourceText = oldImage ? `Before\n\n![Old image](${oldImage.src})\n` : "Before\n";
			const source = await private_node({ f, path: "/source.md", text: sourceText });
			const destination = await private_node({ f, path: "/destination" });
			expect(
				(
					await finish_review({
						f,
						runId: await start_review({ f, proposals: [...(oldImage ? [oldImage.pending] : []), source, destination] }),
					})
				)?.activity.status,
			).toBe("succeeded");
			const before = await f.t.run((ctx) => ctx.db.query("files_nodes").collect());
			const sourceId = before.find((node) => node.path === "/source.md")!._id;
			const thread = await f.asUser.mutation(api.ai_chat.thread_create, {
				membershipId: f.db.membershipId,
				clientGeneratedId: "edited-copy-media",
				lastMessageAt: Date.now(),
			});
			if (thread._nay) throw new Error(thread._nay.message);
			const sourceIds = [sourceId, ...(oldImage ? [before.find((node) => node.path === "/old-image.png")!._id] : [])];
			const copied = await f.t.mutation(internal.files_transfer.start_for_agent, {
				membershipId: f.db.membershipId,
				threadId: thread._yay.threadId,
				requestId: "edited-copy-media",
				kind: "copy",
				sourceWorkspace: "current",
				destinationWorkspace: "current",
				expectedSourceCount: sourceIds.length,
				sources: sourceIds.map((id) => ({ kind: "saved" as const, id })),
				targetParent: { kind: "saved", id: before.find((node) => node.path === "/destination")!._id },
				targetPath: "/destination",
				targetName: null,
				missingParentNames: [],
				conflictPolicy: { file: "error", folder: "error" },
			});
			if (copied._nay) throw new Error(copied._nay.message);
			expect(
				await f.t.mutation(internal.files_transfer.seal_for_agent, {
					membershipId: f.db.membershipId,
					threadId: thread._yay.threadId,
					runId: copied._yay.runId,
				}),
			).toEqual({ _yay: null });
			for (let pass = 0; pass < 100; pass++) {
				await f.t.mutation(internal.files_transfer.advance, { runId: copied._yay.runId });
				const items = await f.t.run((ctx) => ctx.db.query("files_transfer_items").collect());
				for (const item of items.filter((item) => item.state === "copying")) {
					if (!item.workId) throw new Error("Expected the Copy worker");
					await f.t.action(internal.files_nodes_content.copy_transfer_file, {
						itemId: item._id,
						attempt: item.attempt,
					});
					await f.t.mutation(internal.files_transfer.handle_copy_complete, {
						workId: item.workId,
						context: { itemId: item._id, attempt: item.attempt },
						result: { kind: "success", returnValue: null },
					});
				}
				const activity = await f.t.run((ctx) => ctx.db.get("activities", copied._yay.activityId));
				if (activity?.status === "succeeded") break;
				if (pass === 99) throw new Error(`Copy did not finish: ${activity?.status}`);
			}
			const copiedProposals = await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect());
			const document = copiedProposals.find((proposal) => proposal.copiedFrom?.target.id === sourceId);
			if (!document?.copiedFrom) throw new Error("Expected the copied document");
			const image = await private_media({ f, path: "/new-image.png" });
			const text = `Before\n\n![New image](${image.src})\n`;
			const batch = await f.asUser.mutation(api.files_pending_updates.create_file_pending_update_operation_batch, {
				membershipId: f.db.membershipId,
				target: document.target,
				expectedPendingContentVersion: await f.asUser.run(async (ctx) =>
					document.target.kind === "saved"
						? (await ctx.db.get("files_nodes", document.target.id))!.pendingContentVersion
						: null,
				),
			});
			if (batch._nay) throw new Error(batch._nay.message);
			for (const role of ["staged", "unstaged"] as const) {
				const staged = await f.asUser.mutation(api.files_pending_updates.stage_file_pending_update_text_input, {
					membershipId: f.db.membershipId,
					operationBatchId: batch._yay.operationBatchId,
					role,
					text,
				});
				if (staged._nay) throw new Error(staged._nay.message);
			}
			const edited = await f.asUser.action(api.files_pending_updates.upsert_file_pending_update, {
				membershipId: f.db.membershipId,
				target: document.target,
				operationBatchId: batch._yay.operationBatchId,
				pendingUpdateId: document._id,
				reviewedRevision: document.revision,
			});
			if (edited._nay || !edited._yay.pendingUpdate) throw new Error("Expected the edited Copy");
			const current = (await f.t.run((ctx) => ctx.db.get("files_pending_updates", document._id)))!;
			expect(current.revision).toBeGreaterThan(document.revision);
			const runId = await start_review({ f, proposals: [current, image.pending] });
			const result = await finish_review({ f, runId });
			expect(result?.activity).toMatchObject({ status: "succeeded", progress: { completed: 2, blocked: 0 } });
			const saved = await f.t.run((ctx) => ctx.db.query("files_nodes").collect());
			expect(await saved_text(f, saved.find((node) => node.path === "/destination/source.md")!._id)).toBe(text);
			expect(await saved_text(f, sourceId)).toBe(sourceText);
			expect(saved.find((node) => node.path === "/new-image.png")).toMatchObject({ kind: "file" });
			expect(await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect())).toEqual(
				copiedProposals.filter((proposal) => proposal._id !== document._id),
			);
			expect(await f.t.run((ctx) => ctx.db.query("files_pending_node_publish_receipts").collect())).toHaveLength(
				hasCapturedMedia ? 5 : 4,
			);
		},
	);

	test("resumes the exact reviewed-embed cursor without adding duplicate prerequisites", async () => {
		const f = await fixture();
		const source = await f.t.mutation(internal.files_nodes.create_folder_node_by_path, { ...f.scope, path: "/source" });
		if (source._nay) throw new Error(source._nay.message);
		const images = [];
		for (let index = 0; index < 9; index++)
			images.push(await private_media({ f, path: `/image-${index}.png`, sourceId: source._yay.nodeId }));
		const text = images.map(({ src }) => `![Image](${src})`).join("\n\n") + "\n";
		const document = await mark_copied({
			f,
			pending: await private_node({ f, path: "/document.md", text }),
			sourceId: source._yay.nodeId,
		});
		const proposals = [document, ...images.map(({ pending }) => pending)];
		const started = await f.asUser.mutation(api.files_pending_update_runs.start, {
			membershipId: f.db.membershipId,
			requestId: "dependency-page-replay",
			kind: "accept",
			expectedItemCount: proposals.length,
			items: proposals.map((proposal) => ({
				pendingUpdateId: proposal._id,
				reviewedRevision: proposal.revision,
				selectedContentStateId: proposal.content?.unstagedStateId ?? null,
			})),
		});
		if (started._nay) throw new Error(started._nay.message);
		const runId = started._yay.runId;
		expect(
			await f.asUser.mutation(api.files_pending_update_runs.seal, { membershipId: f.db.membershipId, runId }),
		).toEqual({ _yay: null });
		let page: NonNullable<
			FunctionReturnType<typeof internal.files_pending_update_plan_producer.advance>["_yay"]
		> | null = null;
		for (let pass = 0; pass < 100; pass++) {
			const job = await f.t.run((ctx) => ctx.db.query("files_pending_overlay_jobs").first());
			if (job) {
				await f.t.mutation(internal.files_pending_overlay.run_job, {
					kind: job.kind,
					key: job.key,
					nextAttemptAt: job.nextAttemptAt,
				});
				continue;
			}
			const produced = await f.t.mutation(internal.files_pending_update_plan_producer.advance, {
				runId,
				fence: 0,
				planEpoch: 0,
			});
			if (produced._nay) throw new Error(produced._nay.message);
			if (produced._yay.media) {
				page = produced._yay;
				break;
			}
		}
		if (!page?.media) throw new Error("Expected the document dependency page");
		const args = {
			runId,
			fence: 0,
			planEpoch: page.plan.epoch,
			offset: 0,
			itemId: page.media.item._id,
			refs: images.slice(0, 8).map(({ src }) => src),
			isDone: false,
			error: null,
		};
		expect((await f.t.mutation(internal.files_pending_update_plan_producer.stage_media, args))._nay).toBeUndefined();
		const before = await f.t.run((ctx) => ctx.db.get("files_pending_update_plans", page.plan._id));
		expect(before).toMatchObject({ producerPhase: "media", producerMediaOffset: 8, relationCount: 8 });
		expect(await f.t.mutation(internal.files_pending_update_plan_producer.stage_media, args)).toMatchObject({
			_nay: { name: "invalid_plan" },
		});
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_update_plan_relations").collect())).toHaveLength(8);
		vi.setSystemTime(Date.now() + 5 * 60 * 1000);
		await f.t.mutation(internal.files_pending_update_runs.recover, {});
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_update_runs", runId))).toMatchObject({
			fence: 1,
			graphPlanId: before!._id,
		});
		expect(await f.t.mutation(internal.files_pending_update_plan_producer.stage_media, args)).toMatchObject({
			_nay: { name: "stopped" },
		});
		await f.t.action(internal.files_pending_update_runs.plan, { runId, fence: 1 });
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_update_runs", runId))).toMatchObject({
			step: "running",
		});
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_update_plans", before!._id))).toMatchObject({
			producerPhase: "sealed",
			phase: "ready",
			producerMediaOffset: 0,
		});
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_update_plan_relations").collect())).toHaveLength(9);
		const unitId = (await f.t.run((ctx) => ctx.db.get("files_pending_update_run_items", args.itemId)))!.unitId!;
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_update_run_units", unitId))).toMatchObject({
			remainingPrerequisiteCount: 9,
			status: "waiting",
		});
		expect((await finish_review({ f, runId, stepMs: 1_200 }))?.activity).toMatchObject({
			status: "succeeded",
			progress: { completed: 10 },
		});
		const saved = await f.t.run((ctx) => ctx.db.query("files_nodes").collect());
		expect(saved).toHaveLength(11);
		expect(await saved_text(f, saved.find((node) => node.path === "/document.md")!._id)).toBe(text);
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_node_publish_receipts").collect())).toHaveLength(10);
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect())).toEqual([]);
	});

	test("blocks a document after its selected media changes but saves an unrelated Copy", async () => {
		const f = await fixture();
		const source = await f.t.mutation(internal.files_nodes.create_folder_node_by_path, { ...f.scope, path: "/source" });
		if (source._nay) throw new Error(source._nay.message);
		const image = await private_media({ f, path: "/photo.png", sourceId: source._yay.nodeId });
		const text = `![Image](${image.src})\n`;
		const document = await mark_copied({
			f,
			pending: await private_node({ f, path: "/document.md", text }),
			sourceId: source._yay.nodeId,
		});
		const unrelated = await private_node({ f, path: "/unrelated.txt", text: "keep this Copy\n" });
		const other = await f.t.run(async (ctx) => {
			await files_db_patch_pending_update({
				ctx,
				pendingUpdateId: unrelated._id,
				value: {
					copiedFrom: { target: { kind: "saved", id: source._yay.nodeId }, path: "/source", sourceReadOnly: false },
				},
			});
			return (await ctx.db.get("files_pending_updates", unrelated._id))!;
		});
		const runId = await start_review({ f, proposals: [document, image.pending, other] });
		expect(
			(
				await f.t.mutation(internal.files_pending_updates.upsert_file_pending_move_in_db, {
					...f.scope,
					target: image.pending.target,
					destParent: { kind: "root" },
					destName: "changed.png",
				})
			)._nay,
		).toBeUndefined();
		const result = await finish_review({ f, runId });
		expect(result?.activity).toMatchObject({ status: "partial", progress: { completed: 1, blocked: 2 } });
		const saved = await f.t.run((ctx) => ctx.db.query("files_nodes").collect());
		expect(saved.map((node) => node.path).sort()).toEqual(["/source", "/unrelated.txt"]);
		expect(await saved_text(f, saved.find((node) => node.path === "/unrelated.txt")!._id)).toBe("keep this Copy\n");
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", document._id))).toEqual(document);
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", image.pending._id))).toMatchObject({
			revision: image.pending.revision + 1,
		});
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_node_publish_receipts").collect())).toHaveLength(1);
	});

	test("checks both media proofs before a linked parent and two documents change the clocks", async () => {
		const f = await fixture();
		const parent = await private_node({ f, path: "/parent" });
		const image = await private_media({ f, path: "/parent/photo.png" });
		const text = `![Image](${image.src})\n`;
		const first = await private_node({ f, path: "/parent/first.md", text });
		const second = await private_node({ f, path: "/parent/second.md", text });
		const runId = await start_review({ f, proposals: [first, second, image.pending, parent] });
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_update_run_units").collect())).toMatchObject([
			{ kind: "cohort", itemCount: 4 },
		]);
		const result = await finish_review({ f, runId });
		expect(result?.activity).toMatchObject({ status: "succeeded", progress: { completed: 4 } });
		const saved = await f.t.run((ctx) => ctx.db.query("files_nodes").collect());
		expect(saved).toHaveLength(4);
		for (const name of ["first", "second"])
			expect(await saved_text(f, saved.find((node) => node.path === `/parent/${name}.md`)!._id)).toBe(text);
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect())).toEqual([]);
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_node_publish_receipts").collect())).toHaveLength(4);
	});

	test.each([false, true])("checks the total connected Save cost (anonymous: %s)", async (anonymous) => {
		const f = await fixture(anonymous);
		const parent = await private_node({ f, path: "/parent" });
		const first = await private_node({ f, path: "/parent/first.txt", text: "first\n" });
		const second = await private_node({ f, path: "/parent/second.txt", text: "second\n" });
		const proposals = [parent, first, second];
		await f.t.run(async (ctx) => {
			const snapshot = await ctx.db
				.query("billing_usage_snapshots")
				.withIndex("by_user", (q) => q.eq("userId", f.scope.userId))
				.unique();
			if (!snapshot?.meter) throw new Error("Expected the Free balance");
			await ctx.db.patch("billing_usage_snapshots", snapshot._id, { meter: { ...snapshot.meter, balance: 1 } });
		});
		const enqueue = vi.spyOn(Workpool.prototype, "enqueueAction");
		const result = await finish_review({ f, runId: await start_review({ f, proposals }) });
		expect(result?.activity).toMatchObject({ status: "failed", progress: { completed: 0, blocked: 3 } });
		expect(await f.t.run((ctx) => ctx.db.query("files_nodes").collect())).toEqual([]);
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_node_publish_receipts").collect())).toEqual([]);
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect())).toEqual(proposals);
		await test_drain_billing_usage_event_outbox(f.t);
		expect(enqueue.mock.calls.filter((call) => getFunctionName(call[1]) === "billing:ingest_events")).toEqual([]);
		const failedUnit = await f.t.run((ctx) => ctx.db.query("files_pending_update_run_units").unique());
		await f.t.mutation(internal.files_pending_update_runs.retire_unit_preparation, { unitId: failedUnit!._id });
		await f.t.run(async (ctx) => {
			const snapshot = await ctx.db
				.query("billing_usage_snapshots")
				.withIndex("by_user", (q) => q.eq("userId", f.scope.userId))
				.unique();
			expect(snapshot?.meter?.balance).toBe(1);
			await ctx.db.patch("billing_usage_snapshots", snapshot!._id, { meter: { ...snapshot!.meter!, balance: 2 } });
		});
		const retry = await finish_review({ f, runId: await start_review({ f, proposals }) });
		expect(retry?.activity).toMatchObject({ status: "succeeded", progress: { completed: 3 } });
		const saved = await f.t.run((ctx) => ctx.db.query("files_nodes").collect());
		expect(saved.map((node) => node.path).sort()).toEqual(["/parent", "/parent/first.txt", "/parent/second.txt"]);
		for (const name of ["first", "second"])
			expect(await saved_text(f, saved.find((node) => node.name === `${name}.txt`)!._id)).toBe(`${name}\n`);
		const balance = await f.t.run((ctx) =>
			ctx.db
				.query("billing_usage_snapshots")
				.withIndex("by_user", (q) => q.eq("userId", f.scope.userId))
				.unique(),
		);
		expect(balance?.meter?.balance).toBe(anonymous ? 0 : 2);
		await test_drain_billing_usage_event_outbox(f.t);
		expect(
			enqueue.mock.calls
				.filter((call) => getFunctionName(call[1]) === "billing:ingest_events")
				.flatMap((call) => (call[2] as { events: unknown[] }).events),
		).toHaveLength(anonymous ? 0 : 2);
	});

	test("publishes private text before archiving its selected saved parent", async () => {
		const f = await fixture();
		const parentId = await f.t.run((ctx) =>
			ctx.db.insert("files_nodes", {
				...test_mocks.files.base(),
				organizationId: f.scope.organizationId,
				workspaceId: f.scope.workspaceId,
				createdBy: f.scope.userId,
				updatedBy: f.scope.userId,
				parentId: "root",
				name: "parent",
				path: "/parent",
				treePath: "/parent/",
			}),
		);
		const child = await private_node({ f, path: "/parent/child.txt", text: "reviewed child\n" });
		expect(
			(
				await f.t.mutation(internal.files_pending_updates.upsert_file_pending_archive_in_db, {
					...f.scope,
					target: { kind: "saved", id: parentId },
				})
			)._nay,
		).toBeUndefined();
		const proposals = await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect());
		const result = await finish_review({ f, runId: await start_review({ f, proposals }) });
		expect(result?.activity).toMatchObject({ status: "succeeded", progress: { completed: 2 } });
		expect(result?.run.unitCount).toBe(1);
		const saved = await f.t.run((ctx) => ctx.db.query("files_nodes").collect());
		expect(saved.map((node) => node.path).sort()).toEqual(["/parent", "/parent/child.txt"]);
		expect(saved.every((node) => node.archiveOperationId !== null)).toBe(true);
		expect(await saved_text(f, saved.find((node) => node.path.endsWith(".txt"))!._id)).toBe("reviewed child\n");
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", child._id))).toBeNull();
	});

	test("accepting a delete with a text edit removes the draft and its index docs", async () => {
		const f = await fixture();
		const draft = await private_node({ f, path: "/a.txt", text: "one\n" });
		expect((await finish_review({ f, runId: await start_review({ f, proposals: [draft] }) }))?.activity.status).toBe(
			"succeeded",
		);
		const saved = (await f.t.run((ctx) => ctx.db.query("files_nodes").collect())).find(
			(node) => node.name === "a.txt",
		)!;
		const target = { kind: "saved", id: saved._id } as const;
		const batch = await f.asUser.mutation(api.files_pending_updates.create_file_pending_update_operation_batch, {
			membershipId: f.db.membershipId,
			target,
			expectedPendingContentVersion: saved.pendingContentVersion,
		});
		if (batch._nay) throw new Error(batch._nay.message);
		await stage_text({ f, target, operationBatchId: batch._yay.operationBatchId, text: "two\n" });
		expect(
			(await f.t.mutation(internal.files_pending_updates.upsert_file_pending_archive_in_db, { ...f.scope, target }))
				._nay,
		).toBeUndefined();
		const proposal = (await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect())).find(
			(row) => row.target.id === saved._id,
		)!;
		expect(proposal.pendingArchive && proposal.content).toBeTruthy();
		const result = await finish_review({ f, runId: await start_review({ f, proposals: [proposal] }) });
		expect(result?.activity.status).toBe("succeeded");
		expect((await f.t.run((ctx) => ctx.db.get("files_nodes", saved._id)))?.archiveOperationId).not.toBeNull();
		expect(
			await f.t.run((ctx) => ctx.db.get("files_pending_updates", proposal._id)),
			"accepting a delete removes the draft",
		).toBeNull();
		const indexDocs = await f.t.run(async (ctx) =>
			[
				...(await ctx.db.query("files_plain_text_chunks").collect()),
				...(await ctx.db.query("files_text_chunks").collect()),
				...(await ctx.db.query("files_metadata_docs").collect()),
			].filter((row) => "pendingUpdateId" in row && row.pendingUpdateId === proposal._id),
		);
		expect(indexDocs, "no pending index doc outlives the draft").toEqual([]);
	});

	test("keeps saved child content and its selected parent move in one unit", async () => {
		const f = await fixture();
		const parent = await private_node({ f, path: "/parent" });
		const child = await private_node({ f, path: "/parent/child.txt", text: "before\n" });
		expect(
			(await finish_review({ f, runId: await start_review({ f, proposals: [parent, child] }) }))?.activity.status,
		).toBe("succeeded");
		const saved = await f.t.run((ctx) => ctx.db.query("files_nodes").collect());
		const savedParent = saved.find((node) => node.kind === "folder")!;
		const savedChild = saved.find((node) => node.kind === "file")!;
		const target = { kind: "saved", id: savedChild._id } as const;
		const batch = await f.asUser.mutation(api.files_pending_updates.create_file_pending_update_operation_batch, {
			membershipId: f.db.membershipId,
			target,
			expectedPendingContentVersion: savedChild.pendingContentVersion,
		});
		if (batch._nay) throw new Error(batch._nay.message);
		const edited = await stage_text({ f, target, operationBatchId: batch._yay.operationBatchId, text: "after\n" });
		expect(
			(
				await f.t.mutation(internal.files_pending_updates.upsert_file_pending_move_in_db, {
					...f.scope,
					target: { kind: "saved", id: savedParent._id },
					destParent: { kind: "root" },
					destName: "moved",
				})
			)._nay,
		).toBeUndefined();
		const proposals = await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect());
		const result = await finish_review({
			f,
			runId: await start_review({
				f,
				proposals: [edited, ...proposals.filter((proposal) => proposal._id !== edited._id)],
			}),
		});
		expect(result?.activity).toMatchObject({ status: "succeeded", progress: { completed: 2 } });
		expect(result?.run.unitCount).toBe(1);
		expect(await f.t.run((ctx) => ctx.db.get("files_nodes", savedChild._id))).toMatchObject({
			path: "/moved/child.txt",
			parentId: savedParent._id,
		});
		expect(await saved_text(f, savedChild._id)).toBe("after\n");
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_updates").collect())).toEqual([]);
	});

	test("publishes mixed private folders and text in parent order", async () => {
		test_spy_move_ranges();
		const f = await fixture();
		const parent = await private_node({ f, path: "/parent" });
		const nested = await private_node({ f, path: "/parent/nested" });
		const sibling = await private_node({ f, path: "/parent/sibling.txt", text: "sibling\n" });
		const child = await private_node({ f, path: "/parent/nested/child.txt", text: "child\n" });
		const result = await finish_review({
			f,
			runId: await start_review({ f, proposals: [child, sibling, nested, parent] }),
		});
		expect(result?.activity).toMatchObject({ status: "succeeded", progress: { completed: 4 } });
		expect(result?.run.unitCount).toBe(1);
		const saved = await f.t.run((ctx) => ctx.db.query("files_nodes").collect());
		expect(saved.map((node) => node.path).sort()).toEqual([
			"/parent",
			"/parent/nested",
			"/parent/nested/child.txt",
			"/parent/sibling.txt",
		]);
		for (const node of saved.filter((node) => node.kind === "file"))
			expect(await saved_text(f, node._id)).toBe(node.name === "child.txt" ? "child\n" : "sibling\n");
		expect(await f.t.run((ctx) => ctx.db.query("files_pending_node_publish_receipts").collect())).toHaveLength(4);
	});

	test("keeps private metadata key order after Save", async () => {
		test_spy_move_ranges();
		const f = await fixture();
		const proposal = await private_node({ f, path: "/metadata" });
		const entries = [
			{ key: "z", value: 1 },
			{ key: "a", value: 2 },
		];
		expect(
			await f.t.mutation(internal.files_metadata.update_entries_by_path, {
				...f.scope,
				path: "/metadata",
				set: entries,
				remove: [],
			}),
		).toEqual({ _yay: { path: "/metadata", entries } });
		const current = (await f.t.run((ctx) => ctx.db.get("files_pending_updates", proposal._id)))!;
		expect(
			(await f.t.run((ctx) => files_metadata_maps_db_read(ctx.db, { kind: "pending", id: current._id })))?.entries,
		).toEqual(entries);
		const result = await finish_review({ f, runId: await start_review({ f, proposals: [current] }) });
		expect(result?.activity).toMatchObject({ status: "succeeded", progress: { completed: 1 } });
		const saved = await f.t.run((ctx) => ctx.db.query("files_nodes").first());
		if (!saved) throw new Error("Expected the saved folder");
		expect(saved.path).toBe("/metadata");
		expect(
			await f.asUser.query(api.files_metadata.get_entries, {
				membershipId: f.db.membershipId,
				fileNodeId: saved._id,
			}),
			"Save keeps private metadata in the written key order",
		).toEqual(entries);
	});

	test.each([1, 10])("a Save of %i private text files keeps its Move step count", async (count) => {
		const f = await fixture();
		const proposals = [];
		for (let index = 0; index < count; index++)
			proposals.push(await private_node({ f, path: `/file-${index}.txt`, text: `file ${index}\n` }));
		let steps = 0;
		test_spy_handler(advance_cohort, async (handler, ctx, args) => {
			const { cohortId, step } = args as { cohortId: Id<"files_move_cohorts">; step: number };
			if ((await ctx.db.get("files_move_cohorts", cohortId))?.step === step) steps++;
			return await handler(ctx, args);
		});
		const result = await finish_review({ f, runId: await start_review({ f, proposals }) });
		expect(result?.activity).toMatchObject({ status: "succeeded", progress: { completed: count } });
		// Each Move step is one scheduled transaction, so it adds latency to every Save.
		// Steps that only find an empty range must not come back. Lower this when a change removes steps.
		expect(steps, "one private text file takes at most 40 Move steps").toBeLessThanOrEqual(count * 40);
	});
});

import { v, convexToJson, type Value } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { QueryCtx } from "./_generated/server.js";
import { internalQuery } from "./_generated/server.js";
import { internal } from "./_generated/api.js";
import { internalMutation } from "./functions.ts";
import { convex_error } from "../server/convex-utils.ts";
import { files_draft_split_db_reopen, files_draft_split_PAUSE_MS } from "../server/files-draft-split-pause.ts";
import { files_pending_nodes_MAX_PRIVATE_ANCESTORS } from "./files_pending_nodes_db.ts";

const plain = "files_plain_text_chunks";
const draftPlain = "files_pending_plain_text_chunks";
const metadata = "files_metadata_docs";
const draftMetadata = "files_pending_metadata_docs";
const limits = { numItems: 32, maximumBytesRead: 256 * 1024 };

async function assert_idle(ctx: QueryCtx) {
	const moves = ctx.db.query("files_move_cohorts");
	const earlier = await moves.withIndex("by_deadline", (q) => q.lt("phase", "complete")).first();
	const later = await moves.withIndex("by_deadline", (q) => q.gt("phase", "complete")).first();
	if (earlier || later) throw convex_error({ message: "Wait for all Moves to finish." });
}

function payload(row: { _id: string; _creationTime: number; legacyId?: string }) {
	const { _id, _creationTime, legacyId, ...fields } = row;
	return fields;
}

function same(left: object, right: object) {
	return JSON.stringify(convexToJson(left as Value)) === JSON.stringify(convexToJson(right as Value));
}

export const status = internalQuery({
	args: {},
	handler: async (ctx) => await ctx.db.query("files_draft_split_runs").unique(),
});

export const begin = internalMutation({
	args: {},
	handler: async (ctx) => {
		await assert_idle(ctx);
		const existing = await ctx.db.query("files_draft_split_runs").unique();
		return (
			existing?._id ??
			(await ctx.db.insert("files_draft_split_runs", {
				phase: "prepare",
				startedAt: Date.now(),
				pausedAt: null,
				auditedAt: null,
				step: 0,
				cursor: null,
				rows: 0,
				version: 0,
				auditVersion: null,
			}))
		);
	},
});

export const pause = internalMutation({
	args: { id: v.id("files_draft_split_runs") },
	handler: async (ctx, { id }) => {
		await assert_idle(ctx);
		const run = await ctx.db.get("files_draft_split_runs", id);
		if (!run) throw convex_error({ message: "Unknown copy run." });
		if (run.phase !== "prepare") return;
		if (run.step !== 8 || run.auditVersion !== run.version)
			throw convex_error({
				message: "Drafts changed during the audit. Repeat the preparation pass before pausing edits.",
			});
		// A preparing ingestion owns the bytes between its upload and its final mutation.
		if (
			await ctx.db
				.query("files_ingestion_receipts")
				.withIndex("by_split_state", (q) => q.eq("state.kind", "preparing"))
				.first()
		)
			throw convex_error({ message: "Wait for in-flight file ingestions to finish." });
		// These jobs have real execution deadlines. Let them finish before taking the pause.
		for (const kind of ["files_pending_update_run", "files_transfer_run", "files_archive_run"] as const) {
			for (const status of ["queued", "running", "awaiting_input", "stopping"] as const) {
				const active = await ctx.db
					.query("activities")
					.withIndex("by_source_kind_event_status_deadline_organization", (q) =>
						q.eq("source.kind", kind).eq("source.event", undefined).eq("status", status),
					)
					.first();
				if (active)
					throw convex_error({
						message: "Wait for active Files reviews, transfers and Trash jobs before pausing edits.",
					});
			}
		}
		const pausedAt = Date.now();
		await ctx.db.patch("files_draft_split_runs", id, { phase: "paused", pausedAt, cursor: null, rows: 0 });
		// This worker still exists after the switch. Only the bridge reopens an expired pause.
		await ctx.scheduler.runAt(pausedAt + files_draft_split_PAUSE_MS, internal.files_pending_holds.recover, {});
	},
});

// A failed audit leaves reads on the original rows. Reopen edits and repeat the preparation pass.
export const reopen = internalMutation({
	args: { id: v.id("files_draft_split_runs"), pausedAt: v.optional(v.number()) },
	handler: async (ctx, { id, pausedAt }) => {
		const run = await ctx.db.get("files_draft_split_runs", id);
		if (!run || (pausedAt !== undefined && run.pausedAt !== pausedAt))
			throw convex_error({ message: "The draft pause changed." });
		return files_draft_split_db_reopen(ctx, run);
	},
});

export const page = internalMutation({
	args: { id: v.id("files_draft_split_runs"), step: v.number(), cursor: v.union(v.string(), v.null()) },
	handler: async (ctx, args) => {
		const run = await ctx.db.get("files_draft_split_runs", args.id);
		if (!run) throw convex_error({ message: "Unknown copy run." });
		if (run.step < 0) throw convex_error({ message: "Finish discarding the unused staging copy first." });
		if (run.step !== args.step || run.cursor !== args.cursor || run.phase === "audited") return;
		if (run.phase === "prepare" && run.step >= 8) return;
		await assert_idle(ctx);
		// A source page can contain unrelated files at the maximum private folder depth.
		const sourceLimit = 8;
		const exactPrefix = "private-exact:";
		const firstSource = "private-source-start";
		const opts = { ...limits, cursor: run.cursor === firstSource ? null : run.cursor };
		const knownPrivate = new Set<string>();
		const checkPrivateTarget = async (
			row: Pick<Doc<"files_pending_updates">, "target" | "organizationId" | "workspaceId" | "userId"> & {
				pendingUpdateId: Id<"files_pending_updates">;
			},
		) => {
			if (row.target.kind !== "private") return;
			const owner = row.target.id;
			const key = [row.organizationId, row.workspaceId, row.userId, owner].join("/");
			if (knownPrivate.has(key)) return;
			let id = owner;
			const fail = (missing: string) =>
				convex_error({
					message:
						"Wait for the old draft index cleanup for private target " +
						owner +
						", proposal " +
						row.pendingUpdateId +
						". Its parent link cannot be verified at " +
						missing +
						". Check the pending cleanup and retry the same page.",
				});
			for (let depth = 0; depth < files_pending_nodes_MAX_PRIVATE_ANCESTORS; depth++) {
				const node = await ctx.db.get("files_pending_nodes", id);
				if (
					node &&
					(node.organizationId !== row.organizationId ||
						node.workspaceId !== row.workspaceId ||
						node.userId !== row.userId ||
						(depth > 0 && node.kind !== "folder"))
				)
					throw fail(id);
				if (!node || node.state === "published") {
					const saved = await ctx.db
						.query("files_nodes")
						.withIndex("by_organization_workspace_publishedFromPrivateNode", (q) =>
							q
								.eq("organizationId", row.organizationId)
								.eq("workspaceId", row.workspaceId)
								.eq("publishedFromPrivateNodeId", id),
						)
						.first();
					if (!saved || (depth > 0 && saved.kind !== "folder")) throw fail(id);
					knownPrivate.add(key);
					return;
				}
				if (node.parent.kind === "private") {
					id = node.parent.id;
					continue;
				}
				if (node.parent.kind === "saved") {
					const saved = await ctx.db.get("files_nodes", node.parent.id);
					if (
						!saved ||
						saved.organizationId !== row.organizationId ||
						saved.workspaceId !== row.workspaceId ||
						saved.kind !== "folder"
					)
						throw fail(node.parent.id);
				}
				knownPrivate.add(key);
				return;
			}
			throw fail(id);
		};

		// Exact headers stay in place during the split. An old Discard may have left only exact text.
		if (run.step === 0 && (run.cursor === null || run.cursor.startsWith(exactPrefix))) {
			const exact = await ctx.db
				.query("files_text_chunks")
				.withIndex("by_pendingUpdate_chunkIndex", (q) => q.gt("pendingUpdateId", undefined))
				.paginate({
					...limits,
					numItems: sourceLimit,
					cursor: run.cursor === null ? null : run.cursor.slice(exactPrefix.length),
				});
			for (const row of exact.page) {
				if (row.sourceKind !== "pending") throw convex_error({ message: "Unexpected saved exact header." });
				await checkPrivateTarget(row);
			}
			await ctx.db.patch("files_draft_split_runs", run._id, {
				cursor: exact.isDone ? firstSource : exactPrefix + exact.continueCursor,
			});
			return;
		}
		let page;
		// First copy and repair both families. Next remove copies deleted before the pause.
		// Finally check both directions, including proposals whose old rows are awaiting a drain.
		const reverse = run.step === 2 || run.step === 3 || run.step === 6 || run.step === 7;
		const audit = run.step >= 4;
		if (run.step >= 8) {
			page = await ctx.db
				.query("files_pending_overlay_jobs")
				.withIndex("by_kind_key", (q) => q.eq("kind", "saved_node"))
				.paginate(opts);
			for (const job of page.page) {
				if (job.kind !== "saved_node" || !job.cursor) continue;
				const position = JSON.parse(job.cursor);
				if (position.phase !== 4 && position.phase !== 5) continue;
				// The pending IDs can outlive the last inner metadata page. Replay the phase,
				// including its outer proposal walk. Scope patches compare before writing.
				if (
					position.page === null &&
					!position.isDone &&
					!position.pending.length &&
					!position.proposalId &&
					!position.proposalPage
				)
					continue;
				if (run.step === 9) throw convex_error({ message: "Old job position remains: " + job._id });
				await ctx.db.patch("files_pending_overlay_jobs", job._id, {
					cursor: JSON.stringify({
						...position,
						page: null,
						pending: [],
						isDone: false,
						proposalId: null,
						proposalPage: null,
					}),
				});
			}
		} else if (!reverse && run.step % 2 === 0) {
			page = await ctx.db
				.query(plain)
				.withIndex("by_pendingUpdate_chunkIndex", (q) => q.gt("pendingUpdateId", undefined))
				.paginate({ ...opts, numItems: sourceLimit });
			for (const row of page.page) {
				if (row.sourceKind !== "pending") throw convex_error({ message: "Unexpected saved row." });
				await checkPrivateTarget(row);
				const copy = await ctx.db
					.query(draftPlain)
					.withIndex("by_legacy", (q) => q.eq("legacyId", row._id))
					.unique();
				const { _id, _creationTime, ...fields } = row;
				if (copy && same(fields, payload(copy))) continue;
				if (audit) throw convex_error({ message: "Draft text differs: " + _id });
				if (copy) await ctx.db.replace(draftPlain, copy._id, { ...fields, legacyId: _id });
				else await ctx.db.insert(draftPlain, { ...fields, legacyId: _id });
			}
		} else if (!reverse) {
			page = await ctx.db
				.query(metadata)
				.withIndex("by_pendingUpdate", (q) => q.gt("pendingUpdateId", undefined))
				.paginate({ ...opts, numItems: sourceLimit });
			for (const row of page.page) {
				if (row.sourceKind !== "pending") throw convex_error({ message: "Unexpected saved row." });
				await checkPrivateTarget(row);
				const copy = await ctx.db
					.query(draftMetadata)
					.withIndex("by_legacy", (q) => q.eq("legacyId", row._id))
					.unique();
				const { _id, _creationTime, ...fields } = row;
				if (copy && same(fields, payload(copy))) continue;
				if (audit) throw convex_error({ message: "Draft metadata differs: " + _id });
				if (copy) await ctx.db.replace(draftMetadata, copy._id, { ...fields, legacyId: _id });
				else await ctx.db.insert(draftMetadata, { ...fields, legacyId: _id });
			}
		} else {
			const table = run.step % 2 === 0 ? draftPlain : draftMetadata;
			page = await ctx.db.query(table).paginate(opts);
			for (const row of page.page) {
				if (!row.legacyId) throw convex_error({ message: "Copy lacks its source ID: " + row._id });
				const source = await ctx.db.get(run.step % 2 === 0 ? plain : metadata, row.legacyId);
				if (source?.sourceKind === "pending" && same(payload(row), payload(source))) continue;
				if (audit || (source && source.sourceKind !== "pending"))
					throw convex_error({ message: "Unexpected draft copy: " + row._id });
				if (source && "plainTextChunk" in source) {
					const { _id, _creationTime, ...fields } = source;
					await ctx.db.replace(table, row._id, { ...fields, legacyId: _id });
				} else if (source) {
					const { _id, _creationTime, ...fields } = source;
					await ctx.db.replace(table, row._id, { ...fields, legacyId: _id });
				} else {
					await ctx.db.delete(table, row._id);
				}
			}
		}
		const step = run.step + Number(page.isDone);
		await ctx.db.patch("files_draft_split_runs", run._id, {
			step,
			cursor: page.isDone ? null : page.continueCursor,
			rows: run.rows + page.page.length,
			...(step === 4 && run.step === 3 ? { auditVersion: run.version } : {}),
			...(step === 10 ? { phase: "audited" as const, auditedAt: Date.now() } : {}),
		});
	},
});

// The old layout still serves every read and write. Remove only this bridge's unused copies.
export const discard_stage = internalMutation({
	args: { id: v.id("files_draft_split_runs") },
	handler: async (ctx, { id }) => {
		await assert_idle(ctx);
		const run = await ctx.db.get("files_draft_split_runs", id);
		if (!run) return { done: true };
		if (run.phase !== "prepare")
			throw convex_error({ message: "Reopen draft writes before discarding the staging copy." });
		const step = run.step === -1 ? -1 : -2;
		const table = step === -2 ? draftPlain : draftMetadata;
		const page = await ctx.db.query(table).paginate({ ...limits, cursor: null });
		for (const doc of page.page) await ctx.db.delete(table, doc._id);
		if (page.isDone && step === -1) {
			await ctx.db.delete("files_draft_split_runs", id);
			await ctx.scheduler.runAfter(0, internal.data_deletion.enqueue_deletion_requests_processing, {});
			return { done: true };
		}
		await ctx.db.patch("files_draft_split_runs", id, { step: page.isDone ? -1 : step, cursor: null });
		return { done: false };
	},
});

import type { PaginationResult, WithoutSystemFields } from "convex/server";
import { paginationResultValidator } from "convex/server";
import { v } from "convex/values";
import { doc } from "convex-helpers/validators";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { internalAction, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { internalMutation } from "./functions.ts";
import app_convex_schema, { files_metadata_entries_validator } from "./schema.ts";
import {
	files_index_db_index_ticket,
	files_index_db_queue_index,
	files_index_db_release_ticket,
	files_index_RECOVER_MS as RECOVER_MS,
} from "../server/files-index.ts";
import { files_content_heads_db_for_head, files_content_heads_db_flush } from "../server/files-content-heads.ts";
import { files_view_marks_db_drain_page } from "../server/files-view-marks.ts";
import { files_metadata_maps_db_read } from "../server/files-metadata-maps.ts";
import {
	files_pending_overlay_db_has_saved_scope_job,
	files_pending_overlay_db_schedule_saved_scope,
	files_pending_overlay_db_schedule_saved_places,
} from "../server/files-pending-overlay.ts";
import {
	files_saved_placement_db_bump_search_generation,
	files_saved_placement_db_get_node,
} from "../server/files-saved-placement.ts";
import { files_chunk_markdown } from "../server/files-markdown-chunking-mastra.ts";
import { files_chunk_plain_text } from "../server/files-plain-text-chunking.ts";
import { files_saved_content_db_hydrate_text_chunk } from "../server/files-saved-content.ts";
import { files_pending_update_runs_db_resume_parked } from "./files_pending_update_runs_db.ts";
import { activities_db_get_by_source_id, activities_is_active } from "./activities_db.ts";
import { files_metadata_value_doc_payload } from "./files_metadata_db.ts";
import {
	files_metadata_extract_entries,
	files_metadata_FRONTMATTER_FIELD_PREFIX,
	files_metadata_METADATA_FIELD_PREFIX,
	files_metadata_preflight_frontmatter,
	files_metadata_search_values,
	files_metadata_scalar_preview,
	type files_metadata_Value,
} from "../shared/files-metadata.ts";
import { files_sort_value_of } from "../shared/files-sort.ts";
import { should_never_happen } from "../shared/shared-utils.ts";

export const experimental_reuseContext = true;

const PAGE_SIZE = 32;
/**
 * The most characters of text a small file has. The text chunkers in `server/files-*-chunking.ts` cut
 * chunks of at most 1,200 characters, so longer text always gives more than `2 * PAGE_SIZE` chunks.
 */
const SMALL_TEXT_CHARS = 2 * PAGE_SIZE * 1_200;
/**
 * The `nextAttemptAt` of a ready run that waits for its turn in the workspace queue. Recovery reads
 * runs by `nextAttemptAt`, so it never visits a parked run. The job that releases the queue gives the
 * next run its job, and `recover_workspaces` wakes a workspace whose hand-off was lost.
 */
const PARKED_AT = Number.MAX_SAFE_INTEGER;
const PAGE_BYTES = 512 * 1024;
/**
 * The most old index docs of each kind that `publish_at_once` replaces. See its bound.
 */
const ONE_STEP_OLD_DOCS = 4;
const guard_args = { runId: v.id("files_index_runs"), step: v.number(), generation: v.number() };
type Guard = { runId: Id<"files_index_runs">; step: number; generation: number };
type Run = Doc<"files_index_runs">;
type MetadataValue = Extract<Doc<"files_index_candidates">, { kind: "metadata" }>["value"];
const [textCandidate, metadataCandidate] = app_convex_schema.tables.files_index_candidates.validator.members;
const candidate = v.union(textCandidate.omit("runId", "position"), metadataCandidate.omit("runId", "position"));
type Candidate =
	| Pick<Extract<Doc<"files_index_candidates">, { kind: "text" }>, "kind" | "value">
	| { kind: "metadata"; value: MetadataValue };

function placement(node: Doc<"files_nodes">): Run["placement"] {
	return {
		parentId: node.parentId,
		kind: node.kind,
		name: node.name,
		sortName: node.sortName,
		path: node.path,
		treePath: node.treePath,
		archiveOperationId: node.archiveOperationId,
		restrictedScopeNodeId: node.restrictedScopeNodeId,
		isRestrictedScopeRoot: node.isRestrictedScopeRoot,
	};
}

function same_placement(node: Doc<"files_nodes">, saved: Run["placement"]) {
	return (Object.keys(saved) as Array<keyof Run["placement"]>).every((key) => node[key] === saved[key]);
}

async function current(ctx: QueryCtx | MutationCtx, args: Guard) {
	const run = await ctx.db.get("files_index_runs", args.runId);
	return run && run.phase !== "complete" && run.step === args.step && run.generation === args.generation ? run : null;
}

async function workspace_live(ctx: QueryCtx | MutationCtx, run: Pick<Run, "organizationId" | "workspaceId">) {
	const workspace = await ctx.db.get("organizations_workspaces", run.workspaceId);
	return workspace?.organizationId === run.organizationId && workspace.pluginDataPurgeStartedAt === undefined;
}

async function schedule(ctx: MutationCtx, run: Run, delay = 0) {
	const args = { runId: run._id, step: run.step, generation: run.generation };
	const scheduledId =
		run.phase === "prepare_candidates"
			? await ctx.scheduler.runAfter(delay, internal.files_index.prepare_candidates, args)
			: await ctx.scheduler.runAfter(delay, internal.files_index.advance, args);
	await ctx.db.patch("files_index_runs", run._id, { scheduledId, nextAttemptAt: Date.now() + delay + RECOVER_MS });
}

async function progress(
	ctx: MutationCtx,
	run: Run,
	patch: Partial<WithoutSystemFields<Run>>,
	options: { schedule?: boolean; delay?: number } = {},
) {
	const next = {
		...run,
		error: null,
		...patch,
		step: run.step + 1,
		nextAttemptAt: patch.nextAttemptAt ?? Date.now() + RECOVER_MS,
	};
	await ctx.db.patch("files_index_runs", run._id, {
		error: null,
		...patch,
		step: next.step,
		nextAttemptAt: next.nextAttemptAt,
	});
	if (options.schedule !== false) await schedule(ctx, next, options.delay);
	return { runId: run._id, step: next.step, generation: next.generation };
}

async function forget_deleted_file(ctx: MutationCtx, state: Doc<"files_index_states">) {
	await ctx.db.delete("files_index_states", state._id);
	for (const headId of new Set([state.requestedHeadId, state.publishedHeadId]))
		if (headId) await ctx.scheduler.runAfter(0, internal.files_content_saves.retire, { headId });
}

export const start = internalMutation({
	args: { nodeId: v.id("files_nodes") },
	returns: v.null(),
	handler: async (ctx, args) => {
		const state = await ctx.db
			.query("files_index_states")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", args.nodeId))
			.unique();
		if (!state || state.activeRunId || state.movePublication) return null;
		if (!(await workspace_live(ctx, state))) return null;
		const node = await files_saved_placement_db_get_node(ctx.db, args.nodeId);
		if (!node) {
			await forget_deleted_file(ctx, state);
			return null;
		}
		// Purge may already have removed some of this file's exact pages.
		if (node.purgeRunId) {
			if (state.needsRun) await ctx.db.patch("files_index_states", state._id, { needsRun: false });
			return null;
		}
		if (state.requestedRevision <= state.publishedRevision) return null;
		const head = state.requestedHeadId ? await ctx.db.get("files_saved_content_heads", state.requestedHeadId) : null;
		if (state.requestedHeadId && (!head || head.fileNodeId !== node._id))
			throw should_never_happen("Index request lost its source head", { nodeId: node._id });
		const map = await files_metadata_maps_db_read(ctx.db, { kind: "saved", id: node._id });
		const previous = state.publishedInputs;
		const rebuildText =
			previous?.contentRevision !== state.contentRevision || state.requestedHeadId !== state.publishedHeadId;
		const rebuildProperties =
			!previous ||
			previous.metadataMapId !== (map?._id ?? null) ||
			previous.metadataRevision !== (map?.revision ?? null);
		const lastChunk =
			rebuildText && head
				? await ctx.db
						.query("files_text_chunks")
						.withIndex("by_contentHead_yjsSeq_chunk", (q) => q.eq("contentHeadId", head._id))
						.order("desc")
						.first()
				: null;
		const runId = await ctx.db.insert("files_index_runs", {
			organizationId: state.organizationId,
			workspaceId: state.workspaceId,
			fileNodeId: node._id,
			indexRevision: state.requestedRevision,
			contentRevision: state.contentRevision,
			contentHeadId: head?._id ?? null,
			previousHeadId: null,
			rebuildText,
			rebuildProperties,
			textKind: head?.textKind ?? null,
			yjsSequence: lastChunk?.sourceKind === "committed" ? lastChunk.yjsSequence : undefined,
			placement: placement(node),
			phase: "prepare_candidates",
			cursor: null,
			nextPosition: 0,
			step: 0,
			generation: 0,
			nextAttemptAt: Date.now() + RECOVER_MS,
			scheduledId: null,
			admitted: false,
			published: false,
			aborting: false,
			error: null,
		});
		const entries = rebuildProperties ? (map?.entries ?? []) : [];
		await ctx.db.insert("files_index_inputs", {
			runId,
			metadataMapId: map?._id ?? null,
			metadataRevision: map?.revision ?? null,
			entries,
		});
		await ctx.db.patch("files_index_states", state._id, { activeRunId: runId, needsRun: false });
		const run = (await ctx.db.get("files_index_runs", runId))!;

		// Prepare a small file here. Before, each file also scheduled a `prepare_candidates` action. During
		// a write burst those actions filled the scheduler, and every other job ran late.
		const candidates = await small_candidates(ctx, run, entries, lastChunk?.endIndex ?? 0);
		if (!candidates) {
			await schedule(ctx, run);
			return null;
		}
		for (const [position, value] of candidates.entries())
			await ctx.db.insert("files_index_candidates", { runId, position, ...value });
		await queue_ready(ctx, run);
		return null;
	},
});

export const read_input = internalQuery({
	args: guard_args,
	returns: v.union(
		v.object({ run: doc(app_convex_schema, "files_index_runs"), entries: files_metadata_entries_validator }),
		v.null(),
	),
	handler: async (ctx, args) => {
		const run = await current(ctx, args);
		if (!run || run.phase !== "prepare_candidates" || !(await workspace_live(ctx, run))) return null;
		const input = await ctx.db
			.query("files_index_inputs")
			.withIndex("by_run", (q) => q.eq("runId", run._id))
			.unique();
		if (!input) throw should_never_happen("Index run lost its custom metadata", { runId: run._id });
		return { run, entries: input.entries };
	},
});

export const read_source_page = internalQuery({
	args: { ...guard_args, cursor: v.union(v.string(), v.null()) },
	returns: v.union(paginationResultValidator(v.object({ textChunk: v.string() })), v.null()),
	handler: async (ctx, args) => {
		const run = await current(ctx, args);
		if (!run || run.phase !== "prepare_candidates" || !run.contentHeadId || !(await workspace_live(ctx, run)))
			return null;
		const headId = run.contentHeadId;
		// Ten 16,000-unit pages contain at most 480,000 UTF-8 bytes.
		const headers = await ctx.db
			.query("files_text_chunks")
			.withIndex("by_contentHead_yjsSeq_chunk", (q) => q.eq("contentHeadId", headId))
			.paginate({ cursor: args.cursor, numItems: 10, maximumBytesRead: PAGE_BYTES });
		const page = await Promise.all(
			headers.page.map(async (header) => {
				const { textChunk } = await files_saved_content_db_hydrate_text_chunk(ctx.db, header);
				return { textChunk };
			}),
		);
		return { ...headers, page };
	},
});

export const stage_candidates = internalMutation({
	args: {
		...guard_args,
		position: v.number(),
		done: v.boolean(),
		values: v.array(candidate),
	},
	returns: v.union(v.object(guard_args), v.null()),
	handler: async (ctx, args) => {
		const run = await current(ctx, args);
		if (!run || run.phase !== "prepare_candidates" || run.nextPosition !== args.position) return null;
		if (!(await workspace_live(ctx, run))) {
			await progress(ctx, run, { phase: "cleanup_candidates", aborting: true });
			return null;
		}
		for (const [index, value] of args.values.entries())
			await ctx.db.insert("files_index_candidates", {
				runId: run._id,
				position: args.position + index,
				...value,
			});
		if (!args.done)
			return await progress(ctx, run, { nextPosition: args.position + args.values.length }, { schedule: false });
		return await queue_ready(ctx, run);
	},
});

/**
 * Take the ticket when the candidates are ready. Park now only if another ticket is more than
 * two seconds older by stored order. Otherwise schedule a separate step for `admit`.
 */
async function queue_ready(ctx: MutationCtx, run: Run) {
	const ticket = await files_index_db_queue_index(ctx, {
		organizationId: run.organizationId,
		workspaceId: run.workspaceId,
		runId: run._id,
	});
	if (ticket.behindOlder) return await park(ctx, run, { phase: "ready", nextPosition: 0 });
	return await progress(ctx, run, { phase: "ready", nextPosition: 0 });
}

/**
 * Build the candidates of a small file in a mutation, or return null for a bigger file.
 *
 * A small file has at most `SMALL_TEXT_CHARS` characters of text and at most `2 * PAGE_SIZE`
 * candidates: one step of `publish_at_once`. `textLength` comes from the last saved chunk, so a longer
 * file returns null before any text is read or chunked. Chunking 76,800 characters stays far below
 * the mutation time limit. A bigger file reads its text in pages in the `prepare_candidates` action.
 */
async function small_candidates(
	ctx: MutationCtx,
	run: Run,
	entries: Doc<"files_index_inputs">["entries"],
	textLength: number,
) {
	let source: string | null = null;
	if (run.rebuildText && run.textKind && run.contentHeadId) {
		if (textLength > SMALL_TEXT_CHARS) return null;
		const headId = run.contentHeadId;
		const headers = await ctx.db
			.query("files_text_chunks")
			.withIndex("by_contentHead_yjsSeq_chunk", (q) => q.eq("contentHeadId", headId))
			.take(2 * PAGE_SIZE + 1);
		if (headers.length > 2 * PAGE_SIZE) return null;
		const chunks = await Promise.all(
			headers.map((header) => files_saved_content_db_hydrate_text_chunk(ctx.db, header)),
		);
		source = chunks.map((chunk) => chunk.textChunk).join("");
	}
	const candidates = await build_candidates(run, entries, source);
	return candidates.length > 2 * PAGE_SIZE ? null : candidates;
}

export const prepare_candidates = internalAction({
	args: guard_args,
	returns: v.null(),
	handler: async (ctx, args) => {
		const input = await ctx.runQuery(internal.files_index.read_input, args);
		if (!input) {
			await ctx.runMutation(internal.files_index.advance, args);
			return null;
		}
		const { run, entries } = input;
		let source: string | null = null;
		if (run.rebuildText && run.textKind && run.contentHeadId) {
			let cursor: string | null = null;
			const text: string[] = [];
			while (true) {
				const page: PaginationResult<{ textChunk: string }> | null = await ctx.runQuery(
					internal.files_index.read_source_page,
					{ ...args, cursor },
				);
				if (!page) {
					await ctx.runMutation(internal.files_index.advance, args);
					return null;
				}
				text.push(...page.page.map((chunk) => chunk.textChunk));
				if (page.isDone) break;
				cursor = page.continueCursor;
			}
			source = text.join("");
		}
		const candidates = await build_candidates(run, entries, source);
		let guard: Guard | null = args;
		let position = run.nextPosition;
		while (guard) {
			const page: Candidate[] = [];
			let bytes = 0;
			while (position + page.length < candidates.length && page.length < PAGE_SIZE) {
				const value = candidates[position + page.length]!;
				const size = new TextEncoder().encode(JSON.stringify(value)).byteLength;
				if (page.length > 0 && bytes + size > PAGE_BYTES) break;
				page.push(value);
				bytes += size;
			}
			const done = position + page.length === candidates.length;
			guard = await ctx.runMutation(internal.files_index.stage_candidates, { ...guard, position, values: page, done });
			if (done) break;
			position += page.length;
		}
		return null;
	},
});

/**
 * Build a run's candidates from its saved text and its custom metadata. `source` is null when the run
 * does not rebuild its text.
 */
async function build_candidates(run: Run, entries: Doc<"files_index_inputs">["entries"], source: string | null) {
	const full = files_metadata_extract_entries(entries);
	const values = files_metadata_search_values(full);
	const entryIndexes = new Map(values.fields.map((field, index) => [field, index]));
	const candidates: Candidate[] = [];
	if (source !== null) {
		const markdown = run.textKind === "rich_text" ? await files_chunk_markdown(source) : null;
		if (markdown?._nay) throw should_never_happen("Saved Markdown could not be indexed", { runId: run._id });
		const chunks = markdown?._yay ?? files_chunk_plain_text(source);
		for (const { textChunk: _raw, ...chunk } of chunks) {
			candidates.push({
				kind: "text",
				value: {
					...chunk,
					archiveOperationId: run.placement.archiveOperationId ?? undefined,
					hasChunkBelow: chunk.chunkIndex < chunks.length - 1,
				},
			});
		}
		const frontmatter = run.textKind === "rich_text" ? files_metadata_preflight_frontmatter(source) : null;
		if (frontmatter?._yay) {
			full.fields.push(...frontmatter._yay.fullMetadata.fields);
			full.values.push(...frontmatter._yay.fullMetadata.values);
			values.fields.push(...frontmatter._yay.metadata.fields);
			values.values.push(...frontmatter._yay.metadata.values);
		} else if (frontmatter?._nay)
			console.warn("Skipped invalid frontmatter while indexing", { runId: run._id, error: frontmatter._nay });
	}
	const grouped = new Map<string, files_metadata_Value[]>();
	const groupedFull = new Map<string, files_metadata_Value[]>();
	for (const [source, target] of [
		[values.values, grouped],
		[full.values, groupedFull],
	] as const)
		for (const value of source) {
			const group = target.get(value.fieldPath) ?? [];
			group.push(value);
			target.set(value.fieldPath, group);
		}
	const scope = {
		treePath: run.placement.treePath,
		archiveOperationId: run.placement.archiveOperationId ?? undefined,
	};
	const docs: MetadataValue[] = [];
	for (const fieldPath of values.fields) {
		const sort = files_sort_value_of(grouped.get(fieldPath) ?? []);
		const plain = (groupedFull.get(fieldPath) ?? []).filter((value) => value.valueKind !== "maybe_date");
		const preview = plain[0] ? files_metadata_scalar_preview(plain[0].value) : null;
		docs.push({
			...scope,
			fieldPath,
			docKind: "field",
			parentId: run.placement.parentId,
			nodeKind: run.placement.kind,
			isRestrictedScopeRoot: run.placement.isRestrictedScopeRoot,
			name: run.placement.name,
			sortName: run.placement.sortName,
			...(sort && preview
				? {
						sortValue: sort.sortValue,
						sortDisplayValue: preview.value,
						sortDisplayValueIsPreview: preview.isPreview || plain.length > 1,
					}
				: {}),
		});
	}
	for (const value of values.values)
		docs.push({
			...scope,
			fieldPath: value.fieldPath,
			entryIndex: entryIndexes.get(value.fieldPath),
			...files_metadata_value_doc_payload(value),
		});
	for (const value of docs) candidates.push({ kind: "metadata", value });
	return candidates;
}

/**
 * Park a ready run until the queue reaches it. Before, recovery woke every waiting run every 10
 * minutes, and thousands of waiting runs fought over the same first run and workspace slot.
 *
 * A parked run never wakes the queue. The job at the front gives the queue to the next job when it
 * ends, and a release wakes a Move or Review that becomes first. A waiting Move polls itself. Before,
 * each run that parked while a Move or Review was first and the slot was free scheduled one `wake`
 * that did nothing, so a burst behind one Move made one job per file. A stale first ticket is left to
 * the `files_index.recover` cron, like a lost hand-off.
 *
 * Clear `scheduledId`. A run parked by `stage_candidates` still points to its running
 * `prepare_candidates` action. A null `scheduledId` tells the release before this run that the run
 * has no job and needs one.
 */
async function park(ctx: MutationCtx, run: Run, patch: Partial<WithoutSystemFields<Run>>) {
	return await progress(ctx, run, { ...patch, nextAttemptAt: PARKED_AT, scheduledId: null }, { schedule: false });
}

async function admit(ctx: MutationCtx, run: Run) {
	if (!(await workspace_live(ctx, run)))
		return await progress(ctx, run, { phase: "cleanup_candidates", aborting: true });
	const ticket = await files_index_db_index_ticket(ctx, {
		organizationId: run.organizationId,
		workspaceId: run.workspaceId,
		runId: run._id,
	});
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) => q.eq("organizationId", run.organizationId).eq("workspaceId", run.workspaceId))
		.unique();
	if (!ticket.first || (slot && (slot.cohortId !== null || "indexRunId" in slot))) return await park(ctx, run, {});
	const node = await files_saved_placement_db_get_node(ctx.db, run.fileNodeId);
	const state = await ctx.db
		.query("files_index_states")
		.withIndex("by_fileNode", (q) => q.eq("fileNodeId", run.fileNodeId))
		.unique();
	if (
		!node ||
		!state ||
		state.movePublication ||
		state.activeRunId !== run._id ||
		state.publishedRevision >= run.indexRevision ||
		!same_placement(node, run.placement)
	)
		return await progress(ctx, run, { phase: "cleanup_candidates", aborting: true, nextPosition: 0 });
	if (await publish_at_once(ctx, run, state)) return null;
	const fields = {
		organizationId: run.organizationId,
		workspaceId: run.workspaceId,
		cohortId: null,
		indexRunId: run._id,
		visibleView: "before" as const,
		migrationDirection: "to_cohort" as const,
	};
	if (slot) await ctx.db.replace("files_move_workspace_slots", slot._id, fields);
	else await ctx.db.insert("files_move_workspace_slots", fields);
	await files_saved_placement_db_bump_search_generation(ctx, run);
	return await progress(ctx, run, {
		phase: run.rebuildText ? "tag_text" : run.rebuildProperties ? "tag_metadata" : "publish",
		admitted: true,
		previousHeadId: state.publishedHeadId,
		cursor: null,
	});
}

async function slot_for(ctx: MutationCtx, run: Run) {
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) => q.eq("organizationId", run.organizationId).eq("workspaceId", run.workspaceId))
		.unique();
	if (!slot || !("indexRunId" in slot) || slot.indexRunId !== run._id)
		throw should_never_happen("Index publisher lost its workspace slot", { runId: run._id });
	return slot;
}

/**
 * Publish a small file in this one transaction: delete its old index docs, insert the new ones, mark
 * them published and give up the ticket. The run holds the first ticket and the slot is free, so this
 * is its turn in the queue. Readers see the old docs before and the new docs after, never a half state.
 * So the run needs no view marks and never takes the slot. Return false for a bigger file. It takes
 * the paged steps below, and nothing was written.
 *
 * The bound, checked before any write:
 * - All new candidates (text and metadata) are one page: at most `2 * PAGE_SIZE` docs, and the read
 *   stops near `PAGE_BYTES` (`isDone` on the first page). A page can pass `PAGE_BYTES` by its last
 *   doc, so this reads at most 1.5 MiB.
 * - The old text docs and the old metadata docs are at most `ONE_STEP_OLD_DOCS` each. Convex allows
 *   one `paginate` per function, so these reads use `take`, which has no byte limit. A Convex doc has
 *   at most 1 MiB, so the two reads of `ONE_STEP_OLD_DOCS + 1` docs read at most 10 MiB.
 * So the reads stay under 11.5 MiB, besides small bookkeeping docs: the control docs (run, input,
 * state, node, ticket, slot) that every paged step reads too, and the view mark, catalog and write
 * marks that the db wrappers touch for each doc. The writes are the same index docs again (insert the
 * new ones, delete the candidates and the old docs): about 136 index docs and 11.5 MiB, plus small
 * bookkeeping docs. Convex allows 16 MiB read, 16 MiB written and 16,000 docs written in one
 * transaction.
 *
 * A first index of a new file has no old docs, so an import of small files takes this path. A Save of
 * a file with more old docs takes the paged path.
 */
async function publish_at_once(ctx: MutationCtx, run: Run, state: Doc<"files_index_states">) {
	const candidates = await ctx.db
		.query("files_index_candidates")
		.withIndex("by_run", (q) => q.eq("runId", run._id))
		.paginate({ cursor: null, numItems: 2 * PAGE_SIZE, maximumBytesRead: PAGE_BYTES });
	if (!candidates.isDone) return false;
	// Use the same ranges as the paged steps: `admit` picks the text steps only for `rebuildText`, and
	// the metadata steps for either rebuild.
	const oldText = run.rebuildText ? await old_docs(ctx, run, "text").take(ONE_STEP_OLD_DOCS + 1) : [];
	const oldMetadata =
		run.rebuildText || run.rebuildProperties ? await old_docs(ctx, run, "metadata").take(ONE_STEP_OLD_DOCS + 1) : [];
	if (oldText.length > ONE_STEP_OLD_DOCS || oldMetadata.length > ONE_STEP_OLD_DOCS) return false;

	for (const item of [...oldText, ...oldMetadata]) {
		const table = "plainTextChunk" in item ? "files_plain_text_chunks" : "files_metadata_docs";
		await ctx.db.delete(table, item._id);
	}
	await insert_docs(ctx, run, candidates.page, undefined);
	for (const item of candidates.page) await ctx.db.delete("files_index_candidates", item._id);
	await files_content_heads_db_flush(ctx);
	await mark_published(ctx, run, state);
	await files_saved_placement_db_bump_search_generation(ctx, run);
	await end_run(ctx, run, { holdsSlot: false, publishing: true, previousHeadId: state.publishedHeadId });
	return true;
}

/**
 * This file's normal index docs that the run replaces.
 */
function old_docs(ctx: MutationCtx, run: Run, kind: "text" | "metadata") {
	const prefix = run.rebuildText ? files_metadata_FRONTMATTER_FIELD_PREFIX : files_metadata_METADATA_FIELD_PREFIX;
	return kind === "text"
		? ctx.db
				.query("files_plain_text_chunks")
				.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
					q
						.eq("organizationId", run.organizationId)
						.eq("workspaceId", run.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", run.fileNodeId)
						.eq("moveView.cohortId", undefined)
						.eq("moveView.view", undefined),
				)
		: ctx.db.query("files_metadata_docs").withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) => {
				const rows = q
					.eq("organizationId", run.organizationId)
					.eq("workspaceId", run.workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", run.fileNodeId)
					.eq("moveView.cohortId", undefined)
					.eq("moveView.view", undefined);
				return run.rebuildText && run.rebuildProperties
					? rows
					: rows.gte("fieldPath", prefix).lt("fieldPath", prefix.slice(0, -1) + "/");
			});
}

async function tag_old(ctx: MutationCtx, run: Run) {
	await slot_for(ctx, run);
	const page = await old_docs(ctx, run, run.phase === "tag_text" ? "text" : "metadata").paginate({
		cursor: null,
		numItems: PAGE_SIZE,
		maximumBytesRead: PAGE_BYTES,
	});
	for (const item of page.page) {
		const table = "plainTextChunk" in item ? "files_plain_text_chunks" : "files_metadata_docs";
		await ctx.db.patch(table, item._id, { moveView: { cohortId: run._id, view: "before" } });
	}
	await files_content_heads_db_flush(ctx);
	await files_saved_placement_db_bump_search_generation(ctx, run);
	return await progress(
		ctx,
		run,
		page.isDone
			? {
					phase: run.phase === "tag_text" ? "tag_metadata" : run.rebuildText ? "install_text" : "install_metadata",
					cursor: null,
				}
			: {},
	);
}

/**
 * Insert new index docs from candidates. The paged steps tag them with the after view. A small file
 * published in one transaction inserts normal docs.
 */
async function insert_docs(
	ctx: MutationCtx,
	run: Run,
	items: Array<Doc<"files_index_candidates">>,
	moveView: { cohortId: Id<"files_index_runs">; view: "after" } | undefined,
) {
	const head = run.contentHeadId ? await ctx.db.get("files_saved_content_heads", run.contentHeadId) : null;
	if (run.contentHeadId && !head) throw should_never_happen("Index candidate lost its source", { runId: run._id });
	const db = head ? files_content_heads_db_for_head(ctx, head) : ctx.db;
	const scope = {
		organizationId: run.organizationId,
		workspaceId: run.workspaceId,
		fileNodeId: run.fileNodeId,
		sourceKind: "committed" as const,
		yjsSequence: run.yjsSequence,
		...(moveView ? { moveView } : {}),
	};
	for (const item of items) {
		if (item.kind === "text")
			await db.insert("files_plain_text_chunks", {
				...scope,
				...item.value,
				restrictedScopeNodeId: run.placement.restrictedScopeNodeId ?? undefined,
			});
		else
			await db.insert("files_metadata_docs", {
				...scope,
				...item.value,
				restrictedScopeNodeId: run.placement.restrictedScopeNodeId,
			});
	}
}

async function install(ctx: MutationCtx, run: Run) {
	await slot_for(ctx, run);
	const kind = run.phase === "install_text" ? "text" : "metadata";
	const page = await ctx.db
		.query("files_index_candidates")
		.withIndex("by_run_kind_position", (q) => q.eq("runId", run._id).eq("kind", kind))
		.paginate({ cursor: run.cursor, numItems: PAGE_SIZE, maximumBytesRead: PAGE_BYTES });
	await insert_docs(ctx, run, page.page, { cohortId: run._id, view: "after" });
	await files_content_heads_db_flush(ctx);
	await files_saved_placement_db_bump_search_generation(ctx, run);
	return await progress(
		ctx,
		run,
		page.isDone
			? { phase: kind === "text" ? "install_metadata" : "publish", cursor: null }
			: { cursor: page.continueCursor },
	);
}

async function mark_published(ctx: MutationCtx, run: Run, state: Doc<"files_index_states">) {
	const input = await ctx.db
		.query("files_index_inputs")
		.withIndex("by_run", (q) => q.eq("runId", run._id))
		.unique();
	if (!input) throw should_never_happen("Index publish lost its source metadata", { runId: run._id });
	await ctx.db.patch("files_index_states", state._id, {
		publishedRevision: run.indexRevision,
		publishedHeadId: run.contentHeadId,
		publishedInputs: {
			// A Properties run can overlap an identical Save that advanced this source.
			contentRevision: run.rebuildText
				? run.contentRevision
				: (state.publishedInputs?.contentRevision ?? run.contentRevision),
			metadataMapId: input.metadataMapId,
			metadataRevision: input.metadataRevision,
		},
	});
}

async function publish(ctx: MutationCtx, run: Run) {
	const slot = await slot_for(ctx, run);
	const state = await ctx.db
		.query("files_index_states")
		.withIndex("by_fileNode", (q) => q.eq("fileNodeId", run.fileNodeId))
		.unique();
	const node = await files_saved_placement_db_get_node(ctx.db, run.fileNodeId);
	const valid =
		(await workspace_live(ctx, run)) &&
		state?.activeRunId === run._id &&
		!state.movePublication &&
		state.publishedRevision < run.indexRevision &&
		node &&
		same_placement(node, run.placement);
	if (valid) await mark_published(ctx, run, state);
	await ctx.db.patch("files_move_workspace_slots", slot._id, {
		visibleView: valid ? "after" : "before",
		migrationDirection: "to_normal",
	});
	await files_saved_placement_db_bump_search_generation(ctx, run);
	return await progress(ctx, run, { phase: "cleanup_text", published: Boolean(valid), aborting: !valid, cursor: null });
}

async function cleanup(ctx: MutationCtx, run: Run) {
	await slot_for(ctx, run);
	const table = run.phase === "cleanup_text" ? "files_plain_text_chunks" : "files_metadata_docs";
	// A canceled upload has no selected side left to restore.
	const kept = (await ctx.db.get("files_nodes", run.fileNodeId)) ? (run.published ? "after" : "before") : null;
	const page = await files_view_marks_db_drain_page(ctx.db, table, run._id, undefined, PAGE_SIZE, PAGE_BYTES);
	for (const item of page.page) {
		if (item.moveView?.view === kept) await ctx.db.patch(table, item._id, { moveView: undefined });
		else await ctx.db.delete(table, item._id);
	}
	await files_content_heads_db_flush(ctx);
	await files_saved_placement_db_bump_search_generation(ctx, run);
	return await progress(
		ctx,
		run,
		page.isDone
			? { phase: table === "files_plain_text_chunks" ? "cleanup_metadata" : "cleanup_candidates", cursor: null }
			: {},
	);
}

async function finish(ctx: MutationCtx, run: Run) {
	const candidates = await ctx.db
		.query("files_index_candidates")
		.withIndex("by_run", (q) => q.eq("runId", run._id))
		.paginate({ cursor: null, numItems: PAGE_SIZE, maximumBytesRead: PAGE_BYTES });
	for (const item of candidates.page) await ctx.db.delete("files_index_candidates", item._id);
	if (!candidates.isDone) return await progress(ctx, run, {});
	return await end_run(ctx, run, {
		holdsSlot: run.admitted,
		publishing: run.admitted,
		previousHeadId: run.previousHeadId,
	});
}

/**
 * Delete the run after its candidates are gone, give up its ticket and slot, and start the next run of
 * this file when a newer Save waits. `publishing` is true when the run reached its turn: then refresh
 * the saved places. `previousHeadId` is the head the run replaced, so it can retire.
 */
async function end_run(
	ctx: MutationCtx,
	run: Run,
	ended: { holdsSlot: boolean; publishing: boolean; previousHeadId: Run["previousHeadId"] },
) {
	const input = await ctx.db
		.query("files_index_inputs")
		.withIndex("by_run", (q) => q.eq("runId", run._id))
		.unique();
	if (input) await ctx.db.delete("files_index_inputs", input._id);
	if (ended.holdsSlot) {
		const slot = await slot_for(ctx, run);
		await ctx.db.replace("files_move_workspace_slots", slot._id, {
			organizationId: run.organizationId,
			workspaceId: run.workspaceId,
			cohortId: null,
		});
		await files_saved_placement_db_bump_search_generation(ctx, run);
	}
	await files_index_db_release_ticket(ctx, {
		organizationId: run.organizationId,
		workspaceId: run.workspaceId,
		owner: { kind: "index", runId: run._id },
	});
	await ctx.db.delete("files_index_runs", run._id);
	const node = await ctx.db.get("files_nodes", run.fileNodeId);
	if (node && ended.publishing)
		await files_pending_overlay_db_schedule_saved_places(
			ctx,
			{
				organizationId: run.organizationId,
				workspaceId: run.workspaceId,
				_id: run.fileNodeId,
			},
			{ fieldsChanged: true },
		);
	if (node && (await files_pending_overlay_db_has_saved_scope_job(ctx, run.fileNodeId)))
		await files_pending_overlay_db_schedule_saved_scope(ctx, {
			organizationId: run.organizationId,
			workspaceId: run.workspaceId,
			_id: run.fileNodeId,
		});
	for (const headId of new Set([run.contentHeadId, ended.previousHeadId]))
		if (headId) await ctx.scheduler.runAfter(0, internal.files_content_saves.retire, { headId });
	const state = await ctx.db
		.query("files_index_states")
		.withIndex("by_fileNode", (q) => q.eq("fileNodeId", run.fileNodeId))
		.unique();
	if (state?.activeRunId === run._id) {
		if (!node) {
			await forget_deleted_file(ctx, state);
			return null;
		}
		const needsRun = !node.purgeRunId && state.requestedRevision > state.publishedRevision;
		await ctx.db.patch("files_index_states", state._id, {
			activeRunId: null,
			needsRun,
			nextAttemptAt: Date.now() + RECOVER_MS,
		});
		if (needsRun) await ctx.scheduler.runAfter(0, internal.files_index.start, { nodeId: run.fileNodeId });
	}
	return null;
}

export const advance = internalMutation({
	args: guard_args,
	returns: v.null(),
	handler: async (ctx, args) => {
		const run = await current(ctx, args);
		if (!run) return null;
		const node = run.aborting ? null : await ctx.db.get("files_nodes", run.fileNodeId);
		if (!run.aborting && (!node || (!run.published && (node.purgeRunId || !(await workspace_live(ctx, run)))))) {
			const publishing = run.admitted;
			if (publishing) {
				const slot = await slot_for(ctx, run);
				await ctx.db.patch("files_move_workspace_slots", slot._id, {
					visibleView: "before",
					migrationDirection: "to_normal",
				});
			}
			await progress(ctx, run, {
				phase: publishing ? "cleanup_text" : "cleanup_candidates",
				aborting: true,
				cursor: null,
			});
			return null;
		}
		switch (run.phase) {
			case "prepare_candidates":
				await schedule(ctx, run);
				break;
			case "ready":
				await admit(ctx, run);
				break;
			case "tag_text":
			case "tag_metadata":
				await tag_old(ctx, run);
				break;
			case "install_text":
			case "install_metadata":
				await install(ctx, run);
				break;
			case "publish":
				await publish(ctx, run);
				break;
			case "cleanup_text":
			case "cleanup_metadata":
				await cleanup(ctx, run);
				break;
			case "cleanup_candidates":
				await finish(ctx, run);
				break;
		}
		return null;
	},
});

export const wake = internalMutation({
	args: { organizationId: v.id("organizations"), workspaceId: v.id("organizations_workspaces") },
	returns: v.null(),
	handler: async (ctx, args) => {
		const slot = await ctx.db
			.query("files_move_workspace_slots")
			.withIndex("by_workspace", (q) => q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId))
			.unique();
		if (slot?.cohortId || (slot && "indexRunId" in slot)) return null;
		const ticket = await ctx.db
			.query("files_index_tickets")
			.withIndex("by_organization_workspace_order", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
			)
			.first();
		if (!ticket) return null;
		const owner = ticket.owner;
		let valid = false;
		if (owner.kind === "index") {
			const run = await ctx.db.get("files_index_runs", owner.runId);
			valid = run?.phase === "ready";
			// Many wakes can reach the same first run. Schedule it once: a call that has not finished
			// yet admits it, or parks it again and gets its next job from the release before it.
			const job = valid && run?.scheduledId ? await ctx.db.system.get(run.scheduledId) : null;
			if (valid && run && job?.state.kind !== "pending" && job?.state.kind !== "inProgress") await schedule(ctx, run);
		} else if (owner.kind === "transfer") {
			const run = await ctx.db.get("files_transfer_runs", owner.runId);
			const item = await ctx.db.get("files_transfer_items", owner.itemId);
			const activity = await activities_db_get_by_source_id(ctx, owner.runId);
			valid = Boolean(
				activity &&
				activities_is_active(activity.status) &&
				run?.revision === owner.fence &&
				item?.runId === run._id &&
				item.attempt === owner.attemptFence &&
				item.state === "pending",
			);
			// The waiting Move polls itself. Start its poll only when no poll is pending or running, so
			// many wakes never start a second poll chain.
			const poll = valid && run?.waitPollId ? await ctx.db.system.get(run.waitPollId) : null;
			if (valid && run && poll?.state.kind !== "pending" && poll?.state.kind !== "inProgress")
				await ctx.db.patch("files_transfer_runs", run._id, {
					waitPollId: await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: owner.runId }),
				});
		} else {
			const run = await ctx.db.get("files_pending_update_runs", owner.runId);
			const unit = await ctx.db.get("files_pending_update_run_units", owner.unitId);
			const activity = await activities_db_get_by_source_id(ctx, owner.runId);
			valid = Boolean(
				activity &&
				activities_is_active(activity.status) &&
				run?.fence === owner.fence &&
				run.planEpoch === owner.planEpoch &&
				run.step === "running" &&
				unit?.runId === run._id &&
				unit.attemptFence === owner.attemptFence &&
				unit.status === "preparing",
			);
			if (valid) await files_pending_update_runs_db_resume_parked(ctx, { runId: owner.runId, fence: owner.fence });
		}
		if (!valid) {
			await ctx.db.delete("files_index_tickets", ticket._id);
			await ctx.scheduler.runAfter(0, internal.files_index.wake, args);
		}
		return null;
	},
});

export const recover = internalMutation({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		await ctx.scheduler.runAfter(0, internal.files_index.recover_requests, { cutoff: Date.now(), cursor: null });
		await ctx.scheduler.runAfter(0, internal.files_index.recover_workspaces, { after: null });
		await ctx.scheduler.runAfter(0, internal.files_index.recover_page, {
			cutoff: Date.now(),
			phase: "prepare_candidates",
			cursor: null,
		});
		return null;
	},
});

/**
 * A failed first callback has no run yet. Visit only idle requests whose wake-up is overdue.
 */
export const recover_requests = internalMutation({
	args: { cutoff: v.number(), cursor: v.union(v.string(), v.null()) },
	returns: v.null(),
	handler: async (ctx, args) => {
		const page = await ctx.db
			.query("files_index_states")
			.withIndex("by_needsRun_nextAttemptAt", (q) => q.eq("needsRun", true).lte("nextAttemptAt", args.cutoff))
			.paginate({ cursor: args.cursor, numItems: 8 });
		for (const state of page.page) {
			await ctx.scheduler.runAfter(0, internal.files_index.start, { nodeId: state.fileNodeId });
			await ctx.db.patch("files_index_states", state._id, { nextAttemptAt: Date.now() + RECOVER_MS });
		}
		if (!page.isDone)
			await ctx.scheduler.runAfter(0, internal.files_index.recover_requests, { ...args, cursor: page.continueCursor });
		return null;
	},
});

/**
 * Wake each workspace that has a ticket in its queue. Parked runs wait for the job before them to
 * hand off the queue, and this repairs a lost hand-off or a failed wake job. `wake` does nothing
 * while the slot is busy: the recovery of that run or cohort resumes the queue.
 *
 * Start from the tickets, not from the slot rows. A workspace gets its slot row only when its first
 * run is admitted, so a queue whose first run was canceled before that has no slot row yet.
 *
 * Skip from one workspace to the next in the ticket index: two index reads for each workspace with a
 * queue, and none for an idle workspace. This runs in a background job no user waits on.
 */
export const recover_workspaces = internalMutation({
	args: {
		after: v.union(
			v.object({ organizationId: v.id("organizations"), workspaceId: v.id("organizations_workspaces") }),
			v.null(),
		),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		let after = args.after;
		for (let index = 0; index < 32; index++) {
			const last = after;
			const ticket = !last
				? await ctx.db.query("files_index_tickets").withIndex("by_organization_workspace").first()
				: ((await ctx.db
						.query("files_index_tickets")
						.withIndex("by_organization_workspace", (q) =>
							q.eq("organizationId", last.organizationId).gt("workspaceId", last.workspaceId),
						)
						.first()) ??
					(await ctx.db
						.query("files_index_tickets")
						.withIndex("by_organization_workspace", (q) => q.gt("organizationId", last.organizationId))
						.first()));
			if (!ticket) return null;
			after = { organizationId: ticket.organizationId, workspaceId: ticket.workspaceId };
			await ctx.scheduler.runAfter(0, internal.files_index.wake, after);
		}
		await ctx.scheduler.runAfter(0, internal.files_index.recover_workspaces, { after });
		return null;
	},
});

export const recover_page = internalMutation({
	args: {
		cutoff: v.number(),
		phase: app_convex_schema.tables.files_index_runs.validator.fields.phase,
		cursor: v.union(v.string(), v.null()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const phases = [
			"prepare_candidates",
			"ready",
			"tag_text",
			"tag_metadata",
			"install_text",
			"install_metadata",
			"publish",
			"cleanup_text",
			"cleanup_metadata",
			"cleanup_candidates",
		] as const;
		if (args.phase === "complete") return null;
		const page = await ctx.db
			.query("files_index_runs")
			.withIndex("by_phase_nextAttemptAt", (q) => q.eq("phase", args.phase).lte("nextAttemptAt", args.cutoff))
			.paginate({ cursor: args.cursor, numItems: 8 });
		for (const run of page.page) {
			const job = run.scheduledId ? await ctx.db.system.get(run.scheduledId) : null;
			if (job?.state.kind === "pending" || job?.state.kind === "inProgress") continue;
			// Recovery keeps the same publisher. A late action loses its old generation.
			const next = { ...run, generation: run.generation + 1 };
			if (job?.state.kind === "failed")
				console.error("Resuming failed saved index", { runId: run._id, phase: run.phase, error: job.state });
			await ctx.db.patch("files_index_runs", run._id, {
				generation: next.generation,
				error: job?.state.kind === "failed" ? "Scheduled index step failed" : null,
			});
			await schedule(ctx, next);
		}
		const phase = page.isDone ? phases[phases.indexOf(args.phase) + 1] : args.phase;
		if (phase)
			await ctx.scheduler.runAfter(0, internal.files_index.recover_page, {
				...args,
				phase,
				cursor: page.isDone ? null : page.continueCursor,
			});
		return null;
	},
});

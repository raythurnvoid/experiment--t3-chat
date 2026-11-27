import { convexToJson, v, type Infer } from "convex/values";
import { internalAction, internalQuery, type QueryCtx, type MutationCtx, type ActionCtx } from "./_generated/server.js";
import { internal } from "./_generated/api.js";
import { EXACT_PAGE_SIZE, files_chunk_exact_text } from "../server/files-plain-text-chunking.ts";
import { internalMutation } from "./functions.ts";
import { crypto_sha256_hex } from "../server/crypto-utils.ts";
import {
	files_content_heads_db_enter_exact_migration,
	files_content_heads_db_for_head,
	files_content_heads_db_insert_text_page,
} from "../server/files-content-heads.ts";
import { files_pending_update_has_pending_chunks, files_pending_update_index_revision } from "../shared/files.ts";
import type { Doc } from "./_generated/dataModel.js";

const source = v.union(v.id("files_saved_content_heads"), v.id("files_pending_updates"));
type Source = Infer<typeof source>;
type Owner = Doc<"files_saved_content_heads"> | Doc<"files_pending_updates">;
const guard = { id: source, token: v.string(), snapshot: v.string() };
const cursor = v.union(v.null(), v.string());
const page = v.object({
	chunkIndex: v.number(),
	startIndex: v.number(),
	endIndex: v.number(),
	lineStart: v.number(),
	lineEnd: v.number(),
	chunkFlags: v.number(),
	textChunk: v.string(),
});

async function owner(ctx: QueryCtx, id: Source) {
	const head = ctx.db.normalizeId("files_saved_content_heads", id);
	return head
		? ctx.db.get("files_saved_content_heads", head)
		: ctx.db.get("files_pending_updates", ctx.db.normalizeId("files_pending_updates", id)!);
}

async function inspect(ctx: QueryCtx, id: Source) {
	const audit = await ctx.db.query("files_exact_migration_audit").first();
	if (audit && audit.phase >= 0) throw Error("The census has closed migration staging.");
	const doc = await owner(ctx, id);
	if (!doc) throw Error("Owner was removed. Restart discovery.");
	const { exactMigration: _attempt, ...fields } = doc;
	const snapshot = await crypto_sha256_hex(JSON.stringify(convexToJson(fields)));
	const busy = await Promise.all([
		ctx.db
			.query("files_move_cohorts")
			.withIndex("by_deadline", (q) => q.lt("phase", "complete"))
			.first(),
		ctx.db
			.query("files_move_cohorts")
			.withIndex("by_deadline", (q) => q.gt("phase", "complete"))
			.first(),
	]);
	if (busy.some(Boolean)) throw Error("Wait for Move cleanup.");
	if ("ready" in doc) {
		if (doc.pageLayout) throw Error("Saved head already switched.");
		if (!doc.ready || doc.retired) throw Error("Wait for saved source preparation or retirement.");
		if (
			await ctx.db
				.query("files_index_runs")
				.withIndex("by_contentHead", (q) => q.eq("contentHeadId", doc._id))
				.first()
		)
			throw Error("Index job still holds this source.");
	} else {
		const rev = files_pending_update_index_revision(doc);
		if (doc.pagedTextRevision === rev || doc.migratedTextRevision === rev) throw Error("Draft already switched.");
	}
	return { doc, snapshot };
}

async function checked(ctx: QueryCtx, args: Infer<typeof guardValidator>) {
	const { doc, snapshot } = await inspect(ctx, args.id);
	if (doc.exactMigration?.token !== args.token || snapshot !== args.snapshot)
		throw Error("Source changed. Restart this owner.");
	return doc;
}
const guardValidator = v.object(guard);

function range(ctx: QueryCtx, doc: Owner, layout: undefined | "migration") {
	return "ready" in doc
		? ctx.db
				.query("files_text_chunks")
				.withIndex("by_contentHead_yjsSeq_chunk", (q) => q.eq("contentHeadId", doc._id).eq("pageLayout", layout))
		: ctx.db
				.query("files_text_chunks")
				.withIndex("by_pendingUpdate_chunkIndex", (q) =>
					q
						.eq("pendingUpdateId", doc._id)
						.eq("moveView.cohortId", undefined)
						.eq("moveView.view", undefined)
						.eq("proposalRevision", files_pending_update_index_revision(doc))
						.eq("pageLayout", layout),
				);
}

async function lock(ctx: MutationCtx, doc: Owner, value: Owner["exactMigration"]) {
	if ("ready" in doc) await ctx.db.patch("files_saved_content_heads", doc._id, { exactMigration: value });
	else await ctx.db.patch("files_pending_updates", doc._id, { exactMigration: value });
}

export const discover = internalQuery({
	args: { drafts: v.boolean(), cursor },
	handler: async (ctx, args) => {
		const opts = { cursor: args.cursor, numItems: 16, maximumBytesRead: 256 * 1024 };
		if (args.drafts) {
			const result = await ctx.db.query("files_pending_updates").paginate(opts);
			return {
				...result,
				page: result.page
					.filter((doc) => {
						const rev = files_pending_update_index_revision(doc);
						return rev !== doc.pagedTextRevision && rev !== doc.migratedTextRevision;
					})
					.map((doc) => doc._id),
			};
		}
		const result = await ctx.db.query("files_saved_content_heads").paginate(opts);
		return { ...result, page: result.page.filter((doc) => !doc.pageLayout && !doc.retired).map((doc) => doc._id) };
	},
});

export const begin = internalMutation({
	args: { id: source },
	handler: async (ctx, args) => {
		const { doc, snapshot } = await inspect(ctx, args.id);
		if ("ready" in doc) {
			const [first, last] = await Promise.all([
				range(ctx, doc, undefined).first(),
				range(ctx, doc, undefined).order("desc").first(),
			]);
			if (
				first?.sourceKind === "committed" &&
				last?.sourceKind === "committed" &&
				first.yjsSequence !== last.yjsSequence
			)
				throw Error(
					"Unserved owner " + doc._id + ": the saved line and offset indexes cannot select two Yjs sequences.",
				);
		}
		files_content_heads_db_enter_exact_migration(ctx);
		const token = crypto.randomUUID();
		await lock(ctx, doc, { token, phase: "reset", count: 0 });
		return { ...args, snapshot, token };
	},
});

export const reset = internalMutation({
	args: guard,
	handler: async (ctx, args) => {
		const doc = await checked(ctx, args);
		if (doc.exactMigration!.phase !== "reset") throw Error("Wrong reset phase.");
		files_content_heads_db_enter_exact_migration(ctx);
		const rows = await range(ctx, doc, "migration").take(4);
		for (const row of rows) await ctx.db.delete("files_text_chunks", row._id);
		if (!rows.length) await lock(ctx, doc, { token: args.token, phase: "stage", count: 0 });
		return rows.length === 0;
	},
});

export const read = internalQuery({
	args: { ...guard, staged: v.boolean(), cursor },
	handler: async (ctx, args) => {
		const doc = await checked(ctx, args);
		const result = await range(ctx, doc, args.staged ? "migration" : undefined).paginate({
			cursor: args.cursor,
			numItems: 8,
			maximumBytesRead: 256 * 1024,
		});
		return {
			...result,
			page: await Promise.all(
				result.page.map(async (row) => {
					if (
						row.moveView ||
						row.organizationId !== doc.organizationId ||
						row.workspaceId !== doc.workspaceId ||
						("ready" in doc
							? row.sourceKind !== "committed" || row.fileNodeId !== doc.fileNodeId
							: row.sourceKind !== "pending" ||
								row.userId !== doc.userId ||
								row.target.id !== doc.target.id ||
								row.target.kind !== doc.target.kind)
					)
						throw Error("Exact source scope changed.");
					const text =
						args.staged && row.textId ? (await ctx.db.get("files_text_bodies", row.textId))?.text : row.textChunk;
					if (text === undefined || args.staged !== Boolean(row.textId) || (args.staged && row.textChunk !== undefined))
						throw Error("Invalid header or body.");
					return {
						seq: row.sourceKind === "committed" ? (row.yjsSequence ?? null) : null,
						chunkIndex: row.chunkIndex,
						startIndex: row.startIndex,
						endIndex: row.endIndex,
						lineStart: row.lineStart,
						lineEnd: row.lineEnd,
						chunkFlags: row.chunkFlags,
						text,
					};
				}),
			),
		};
	},
});

export const stage = internalMutation({
	args: { ...guard, position: v.number(), seq: v.union(v.null(), v.number()), pages: v.array(page) },
	handler: async (ctx, args) => {
		const doc = await checked(ctx, args);
		const state = doc.exactMigration!;
		if (state.phase !== "stage" || state.count !== args.position || !args.pages.length || args.pages.length > 4)
			throw Error("Wrong stage position.");
		files_content_heads_db_enter_exact_migration(ctx);
		const db = "ready" in doc ? files_content_heads_db_for_head(ctx, doc) : ctx.db;
		for (const page of args.pages) {
			if (
				!page.textChunk.length ||
				page.textChunk.length > EXACT_PAGE_SIZE ||
				page.endIndex - page.startIndex !== page.textChunk.length
			)
				throw Error("Invalid exact page.");
			const common = { organizationId: doc.organizationId, workspaceId: doc.workspaceId, ...page };
			if ("ready" in doc)
				await files_content_heads_db_insert_text_page(
					db,
					{
						...common,
						sourceKind: "committed",
						contentHeadId: doc._id,
						fileNodeId: doc.fileNodeId,
						yjsSequence: args.seq ?? undefined,
					},
					"migration",
				);
			else
				await files_content_heads_db_insert_text_page(
					db,
					{
						...page,
						organizationId: doc.organizationId,
						workspaceId: doc.workspaceId,
						sourceKind: "pending",
						userId: doc.userId,
						target: doc.target,
						pendingUpdateId: doc._id,
						proposalRevision: files_pending_update_index_revision(doc),
					},
					"migration",
				);
		}
		await lock(ctx, doc, { ...state, count: state.count + args.pages.length });
	},
});

export const freeze = internalMutation({
	args: { ...guard, count: v.number() },
	handler: async (ctx, args) => {
		const doc = await checked(ctx, args);
		const state = doc.exactMigration!;
		if (state.phase !== "stage" || state.count !== args.count) throw Error("Partial stage.");
		files_content_heads_db_enter_exact_migration(ctx);
		await lock(ctx, doc, { ...state, phase: "verify" });
	},
});

export const publish = internalMutation({
	args: { ...guard, count: v.number(), before: v.string(), after: v.string() },
	handler: async (ctx, args) => {
		const doc = await checked(ctx, args);
		const state = doc.exactMigration!;
		if (
			state.phase !== "verify" ||
			state.count !== args.count ||
			args.before !== args.after ||
			!/^[a-f0-9]{64}$/.test(args.before)
		)
			throw Error("Text verification failed.");
		files_content_heads_db_enter_exact_migration(ctx);
		if ("ready" in doc)
			await ctx.db.patch("files_saved_content_heads", doc._id, { exactMigration: undefined, pageLayout: "migration" });
		else
			await ctx.db.patch("files_pending_updates", doc._id, {
				exactMigration: undefined,
				migratedTextRevision: files_pending_update_index_revision(doc),
			});
	},
});

type ReadRow = Omit<Infer<typeof page>, "textChunk"> & { text: string; seq: number | null };
async function* sequences(ctx: ActionCtx, args: Infer<typeof guardValidator>, staged: boolean) {
	let cursor: string | null = null;
	let seq: number | null = null;
	let offset = 0;
	let parts: string[] = [];
	do {
		const result: { page: ReadRow[]; continueCursor: string; isDone: boolean } = await ctx.runQuery(
			internal.exact_migration.read,
			{ ...args, cursor, staged },
		);
		for (const row of result.page) {
			if (parts.length && row.seq !== seq) {
				yield { seq, text: parts.join("") };
				parts = [];
				offset = 0;
			}
			if (row.chunkIndex !== parts.length || row.startIndex !== offset || row.endIndex !== offset + row.text.length)
				throw Error("Exact chunks have a gap, overlap or duplicate.");
			parts.push(row.text);
			offset = row.endIndex;
			seq = row.seq;
		}
		if (result.isDone) break;
		cursor = result.continueCursor;
	} while (true);
	if (parts.length) yield { seq, text: parts.join("") };
}

export const migrate = internalAction({
	args: { id: source },
	returns: v.object({ before: v.string(), after: v.string(), pages: v.number(), guard: guardValidator }),
	handler: async (
		ctx,
		{ id },
	): Promise<{ before: string; after: string; pages: number; guard: Infer<typeof guardValidator> }> => {
		const api = internal.exact_migration;
		const args = await ctx.runMutation(api.begin, { id });
		while (!(await ctx.runMutation(api.reset, args))) {
			/* Drain only the private layout. */
		}
		let before = "",
			pages = 0;
		let sourceSequence: number | null = null;
		for await (const { seq, text } of sequences(ctx, args, false)) {
			if (before)
				throw Error(
					"Saved offset and line ranges cannot select two Yjs sequences on head " + id + ". Keep its legacy layout.",
				);
			before = await crypto_sha256_hex(text);
			sourceSequence = seq;
			const exact = files_chunk_exact_text(text);
			for (let start = 0; start < exact.length; start += 4) {
				const batch = exact.slice(start, start + 4);
				await ctx.runMutation(api.stage, { ...args, seq, position: pages, pages: batch });
				pages += batch.length;
			}
		}
		await ctx.runMutation(api.freeze, { ...args, count: pages });
		let after = "";
		for await (const { seq, text } of sequences(ctx, args, true)) {
			if (after || seq !== sourceSequence) throw Error("Staged sequence differs.");
			after = await crypto_sha256_hex(text);
		}
		if (!before) before = await crypto_sha256_hex("");
		if (!after) after = await crypto_sha256_hex("");
		if (before !== after) throw Error("Reconstructed text differs.");
		// The runner saves these hashes before calling publish.
		return { before, after, pages, guard: args };
	},
});

async function check_idle(ctx: QueryCtx) {
	const busy = await Promise.all([
		ctx.db
			.query("files_move_cohorts")
			.withIndex("by_deadline", (q) => q.lt("phase", "complete"))
			.first(),
		ctx.db
			.query("files_move_cohorts")
			.withIndex("by_deadline", (q) => q.gt("phase", "complete"))
			.first(),
		ctx.db.query("files_index_runs").first(),
		ctx.db.query("files_index_candidates").first(),
		ctx.db.query("files_index_inputs").first(),
	]);
	if (busy.some(Boolean)) throw Error("Wait for Move and index jobs to drain.");
}

async function check_slice(ctx: QueryCtx, row: Doc<"files_text_chunks">) {
	if (row.moveView || row.textChunk === undefined || row.textId || row.pageLayout !== undefined)
		throw Error("Unexpected legacy header.");
	let query;
	if (row.sourceKind === "committed") {
		const head = row.contentHeadId && (await ctx.db.get("files_saved_content_heads", row.contentHeadId));
		if (
			!head?.pageLayout ||
			head.retired ||
			head.fileNodeId !== row.fileNodeId ||
			head.organizationId !== row.organizationId ||
			head.workspaceId !== row.workspaceId
		)
			throw Error("Wait for the saved owner.");
		query = ctx.db
			.query("files_text_chunks")
			.withIndex("by_contentHead_endIndex_chunk", (q) =>
				q.eq("contentHeadId", head._id).eq("pageLayout", head.pageLayout).gt("endIndex", row.startIndex),
			);
	} else {
		const draft = await ctx.db.get("files_pending_updates", row.pendingUpdateId);
		if (
			!draft ||
			files_pending_update_index_revision(draft) !== row.proposalRevision ||
			draft.organizationId !== row.organizationId ||
			draft.workspaceId !== row.workspaceId ||
			draft.userId !== row.userId ||
			draft.target.id !== row.target.id ||
			draft.target.kind !== row.target.kind
		)
			throw Error("Wait for stale draft cleanup.");
		const layout =
			draft.pagedTextRevision === row.proposalRevision
				? true
				: draft.migratedTextRevision === row.proposalRevision
					? "migration"
					: undefined;
		if (!layout) throw Error("Draft has not switched.");
		query = ctx.db
			.query("files_text_chunks")
			.withIndex("by_pendingUpdate_endIndex_chunkIndex", (q) =>
				q
					.eq("pendingUpdateId", draft._id)
					.eq("moveView.cohortId", undefined)
					.eq("moveView.view", undefined)
					.eq("proposalRevision", row.proposalRevision)
					.eq("pageLayout", layout)
					.gt("endIndex", row.startIndex),
			);
	}
	let next = row.startIndex;
	for await (const header of query) {
		if (row.sourceKind === "committed" && (header.sourceKind !== "committed" || header.yjsSequence !== row.yjsSequence))
			throw Error("Saved offset range contains a different sequence.");
		if (header.startIndex > next || header.endIndex <= next || !header.textId)
			throw Error("Incomplete selected range.");
		const body = await ctx.db.get("files_text_bodies", header.textId);
		const end = Math.min(header.endIndex, row.endIndex);
		if (
			!body ||
			body.text.length !== header.endIndex - header.startIndex ||
			body.text.slice(next - header.startIndex, end - header.startIndex) !==
				row.textChunk.slice(next - row.startIndex, end - row.startIndex)
		)
			throw Error("Selected text differs from the old source.");
		next = end;
		if (next === row.endIndex) break;
	}
	if (next !== row.endIndex || row.textChunk.length !== row.endIndex - row.startIndex)
		throw Error("Incomplete selected text.");
}

async function cleanup(ctx: MutationCtx, args: { links: boolean; cursor: string | null; dryRun: boolean }) {
	await check_idle(ctx);
	const opts = { cursor: args.cursor, numItems: 4, maximumBytesRead: 128 * 1024 };
	if (args.links) {
		const result = await ctx.db.query("files_plain_text_chunks").paginate(opts);
		for (const row of result.page) {
			if (!row.textChunkId) continue;
			const exact = await ctx.db.get("files_text_chunks", row.textChunkId);
			if (
				!exact ||
				exact.startIndex !== row.startIndex ||
				exact.endIndex !== row.endIndex ||
				exact.organizationId !== row.organizationId ||
				exact.workspaceId !== row.workspaceId ||
				(row.sourceKind === "committed"
					? exact.sourceKind !== "committed" ||
						exact.fileNodeId !== row.fileNodeId ||
						exact.contentHeadId !== row.contentHeadId ||
						exact.yjsSequence !== row.yjsSequence
					: exact.sourceKind !== "pending" ||
						exact.pendingUpdateId !== row.pendingUpdateId ||
						exact.proposalRevision !== row.proposalRevision ||
						exact.userId !== row.userId ||
						exact.target.kind !== row.target.kind ||
						exact.target.id !== row.target.id)
			)
				throw Error(
					"Search link " +
						row._id +
						" names a different source on " +
						(row.sourceKind === "committed" ? row.contentHeadId : row.pendingUpdateId),
				);
			await check_slice(ctx, exact);
			if (!args.dryRun) await ctx.db.patch("files_plain_text_chunks", row._id, { textChunkId: undefined });
		}
		return { done: result.isDone, cursor: result.continueCursor };
	}
	const result = await ctx.db.query("files_text_chunks").paginate(opts);
	for (const row of result.page) {
		if (row.pageLayout === undefined) {
			await check_slice(ctx, row);
		} else if (row.pageLayout === "migration") {
			const id = row.sourceKind === "committed" ? row.contentHeadId : row.pendingUpdateId;
			const doc = id && (await owner(ctx, id));
			if (!doc || doc.exactMigration) throw Error("Wait for owner cleanup.");
			if ("ready" in doc) {
				if (doc.pageLayout === "migration") continue;
				if (doc.pageLayout !== true || doc.retired) throw Error("Wait for saved source cleanup.");
			} else {
				const rev = files_pending_update_index_revision(doc);
				if (row.sourceKind !== "pending" || row.proposalRevision !== rev) throw Error("Wait for stale draft cleanup.");
				if (doc.migratedTextRevision === rev && doc.pagedTextRevision !== rev) continue;
				if (doc.pagedTextRevision !== rev) throw Error("Restart this draft.");
			}
		} else continue;
		if (!args.dryRun) await ctx.db.delete("files_text_chunks", row._id);
	}
	return { done: result.isDone, cursor: result.continueCursor };
}

export const preview_stage = internalMutation({
	args: { id: source },
	handler: async (ctx, { id }) => {
		const api = internal.exact_migration;
		const args: Infer<typeof guardValidator> = await ctx.runMutation(api.begin, { id });
		if (!(await ctx.runMutation(api.reset, args))) throw Error("Preview needs an owner without an abandoned stage.");
		const first: { page: ReadRow[] } = await ctx.runQuery(api.read, { ...args, staged: false, cursor: null });
		const row = first.page[0];
		if (!row) throw Error("Preview needs a nonempty owner.");
		await ctx.runMutation(api.stage, {
			...args,
			seq: row.seq,
			position: 0,
			pages: files_chunk_exact_text(row.text).slice(0, 4),
		});
		const { bytesRead, bytesWritten, documentsWritten } = await ctx.meta.getTransactionMetrics();
		throw Error(
			"Rolled back exact stage " +
				JSON.stringify({
					bytesRead: bytesRead.used,
					bytesWritten: bytesWritten.used,
					documentsWritten: documentsWritten.used,
				}),
		);
	},
});

export const preview_cleanup = internalMutation({
	args: { links: v.boolean(), cursor },
	handler: async (ctx, args) => {
		const result = await cleanup(ctx, {
			...args,
			dryRun: false,
		});
		const { bytesRead, bytesWritten, documentsWritten } = await ctx.meta.getTransactionMetrics();
		throw Error(
			"Rolled back exact cleanup " +
				JSON.stringify({
					result,
					bytesRead: bytesRead.used,
					bytesWritten: bytesWritten.used,
					documentsWritten: documentsWritten.used,
				}),
		);
	},
});

async function check_header(ctx: QueryCtx, row: Doc<"files_text_chunks">, body: Doc<"files_text_bodies"> | null) {
	if (row.moveView) throw Error("Wait for the Move side to retire on exact header " + row._id);
	if (
		!body ||
		row.textId !== body._id ||
		row.textChunk !== undefined ||
		!row.pageLayout ||
		body.text.length !== row.endIndex - row.startIndex ||
		!body.text.length ||
		body.text.length > EXACT_PAGE_SIZE
	)
		throw Error("Invalid exact header or body " + row._id);
	if (row.sourceKind === "committed") {
		const head = row.contentHeadId && (await ctx.db.get("files_saved_content_heads", row.contentHeadId));
		if (
			!head ||
			head.retired ||
			head.exactMigration ||
			row.pageLayout !== head.pageLayout ||
			head.fileNodeId !== row.fileNodeId ||
			head.organizationId !== row.organizationId ||
			head.workspaceId !== row.workspaceId
		)
			throw Error("Unselected saved page " + row._id);
	} else {
		const draft = await ctx.db.get("files_pending_updates", row.pendingUpdateId);
		if (
			!draft ||
			draft.exactMigration ||
			draft.userId !== row.userId ||
			draft.target.kind !== row.target.kind ||
			draft.target.id !== row.target.id ||
			draft.organizationId !== row.organizationId ||
			draft.workspaceId !== row.workspaceId ||
			files_pending_update_index_revision(draft) !== row.proposalRevision ||
			row.pageLayout !==
				(draft.pagedTextRevision === row.proposalRevision
					? true
					: draft.migratedTextRevision === row.proposalRevision
						? "migration"
						: undefined)
		)
			throw Error("Unselected draft page " + row._id);
	}
}

// One temporary row holds the cursor. Only one operator can advance a given step.
export const census_start = internalMutation({
	args: { attempt: v.string(), bridgePushId: v.string(), pushedAt: v.number() },
	handler: async (ctx, args) => {
		await check_idle(ctx);
		const old = await ctx.db.query("files_exact_migration_audit").first();
		if (!args.bridgePushId || args.pushedAt <= 0 || args.pushedAt > Date.now()) throw Error("Invalid bridge receipt.");
		if (
			old &&
			(old.attempt !== args.attempt || old.bridgePushId !== args.bridgePushId || old.pushedAt !== args.pushedAt)
		)
			throw Error("Another census owns this rollout.");
		return (
			old?._id ??
			(await ctx.db.insert("files_exact_migration_audit", {
				attempt: args.attempt,
				bridgePushId: args.bridgePushId,
				pushedAt: args.pushedAt,
				cutoff: Date.now(),
				headers: 0,
				bodies: 0,
				phase: -5,
				cursor: null,
				rows: 0,
			}))
		);
	},
});

export const census = internalMutation({
	args: { id: v.id("files_exact_migration_audit"), attempt: v.string(), jobsChecked: v.optional(v.boolean()) },
	handler: async (ctx, args) => {
		const job = await ctx.db.get("files_exact_migration_audit", args.id);
		if (!job || job.attempt !== args.attempt) throw Error("Wrong audit attempt.");
		if (Date.now() - job.pushedAt < 600_000)
			throw Error("Wait for directly invoked pre-bridge actions to finish their ten-minute window.");
		if (job.phase >= 6)
			return { phase: job.phase, rows: job.rows, headers: job.headers, bodies: job.bodies, done: true };
		// The rollout runner checks the dashboard's three active-job indexes before it releases phase five.
		if (job.phase === 5 && !args.jobsChecked)
			return { phase: 5, rows: job.rows, headers: job.headers, bodies: job.bodies, done: false };
		await check_idle(ctx);
		// Claiming a body also charges its payload to the patch's read budget.
		const opts = { cursor: job.cursor, numItems: job.phase === 0 ? 4 : 8, maximumBytesRead: 128 * 1024 };
		let result: { page: unknown[]; isDone: boolean; continueCursor: string };
		if (job.phase === -5) {
			const requests = await ctx.db
				.query("files_content_save_requests")
				.withIndex("by_progress_head", (q) => q.gt("progress.headId", undefined))
				.paginate(opts);
			for (const request of requests.page) {
				const progress = request.progress;
				if (progress.state !== "preparing" && progress.state !== "ready") continue;
				const head = await ctx.db.get("files_saved_content_heads", progress.headId);
				if (
					!head ||
					head.retired ||
					head.fileNodeId !== request.fileNodeId ||
					head.organizationId !== request.organizationId ||
					head.workspaceId !== request.workspaceId ||
					(progress.state === "preparing" ? head.pageLayout !== true : !head.ready)
				)
					throw Error("Wait for Save receipt " + request._id + " on head " + progress.headId);
			}
			result = requests;
		} else if (job.phase < 0) {
			const clean = await cleanup(ctx, {
				cursor: job.cursor,
				links: job.phase <= -3,
				dryRun: job.phase === -4 || job.phase === -2,
			});
			result = { isDone: clean.done, continueCursor: clean.cursor, page: [] };
		} else if (job.phase === 0) {
			const headers = await ctx.db
				.query("files_text_chunks")
				.withIndex("by_creation_time", (q) => q.lte("_creationTime", job.cutoff))
				.paginate(opts);
			for (const header of headers.page) {
				const body = header.textId ? await ctx.db.get("files_text_bodies", header.textId) : null;
				await check_header(ctx, header, body);
				if (body!.auditHeaderId && body!.auditHeaderId !== header._id)
					throw Error("Duplicate body claim " + header._id);
				if (!body!.auditHeaderId) await ctx.db.patch("files_text_bodies", body!._id, { auditHeaderId: header._id });
			}
			result = headers;
		} else if (job.phase === 1) {
			const bodies = await ctx.db
				.query("files_text_bodies")
				.withIndex("by_creation_time", (q) => q.lte("_creationTime", job.cutoff))
				.paginate(opts);
			for (const body of bodies.page) {
				const header = body.auditHeaderId ? await ctx.db.get("files_text_chunks", body.auditHeaderId) : null;
				if (!header || header.textId !== body._id) throw Error("Dangling exact body " + body._id);
				await check_header(ctx, header, body);
			}
			result = bodies;
		} else if (job.phase === 2) {
			const heads = await ctx.db.query("files_saved_content_heads").paginate(opts);
			for (const head of heads.page)
				if (head.exactMigration || (!head.retired && !head.pageLayout))
					throw Error("Unfinished saved head " + head._id);
			result = heads;
		} else if (job.phase === 3) {
			const drafts = await ctx.db.query("files_pending_updates").paginate(opts);
			for (const draft of drafts.page) {
				const rev = files_pending_update_index_revision(draft);
				if (draft.exactMigration) throw Error("Unfinished draft " + draft._id);
				if (rev === draft.pagedTextRevision || rev === draft.migratedTextRevision) continue;
				// A rename or folder draft created during the census has no text to migrate.
				if (files_pending_update_has_pending_chunks(draft) || (await range(ctx, draft, undefined).first()))
					throw Error("Unfinished draft " + draft._id);
			}
			result = drafts;
		} else if (job.phase === 4) {
			const links = await ctx.db.query("files_plain_text_chunks").paginate(opts);
			for (const row of links.page) if (row.textChunkId) throw Error("Old search link " + row._id);
			result = links;
		} else {
			result = { isDone: true, continueCursor: "", page: [] };
		}
		const phase = result.isDone ? job.phase + 1 : job.phase;
		const rows = job.rows + result.page.length;
		const headers = job.headers + (job.phase === 0 ? result.page.length : 0);
		const bodies = job.bodies + (job.phase === 1 ? result.page.length : 0);
		let cutoff = job.cutoff;
		if (job.phase === -1 && phase === 0) {
			const [lastHeader, lastBody] = await Promise.all([
				ctx.db.query("files_text_chunks").order("desc").first(),
				ctx.db.query("files_text_bodies").order("desc").first(),
			]);
			cutoff = Math.max(lastHeader?._creationTime ?? 0, lastBody?._creationTime ?? 0);
		}
		await ctx.db.patch("files_exact_migration_audit", job._id, {
			phase,
			rows,
			cutoff,
			headers,
			bodies,
			cursor: result.isDone ? null : result.continueCursor,
		});
		return { phase, rows, headers, bodies, done: phase === 6 };
	},
});

export const census_reopen = internalMutation({
	args: { id: v.id("files_exact_migration_audit"), attempt: v.string() },
	handler: async (ctx, args) => {
		const job = await ctx.db.get("files_exact_migration_audit", args.id);
		if (!job || job.attempt !== args.attempt || job.phase > 6) throw Error("Wrong bridge attempt.");
		await ctx.db.patch("files_exact_migration_audit", job._id, {
			phase: -5,
			cursor: null,
			rows: 0,
			headers: 0,
			bodies: 0,
		});
	},
});

export const census_batch = internalAction({
	args: { id: v.id("files_exact_migration_audit"), attempt: v.string() },
	handler: async (
		ctx,
		args,
	): Promise<{ phase: number; rows: number; headers: number; bodies: number; done: boolean }> => {
		for (let i = 1; ; i++) {
			const result: { phase: number; rows: number; headers: number; bodies: number; done: boolean } =
				await ctx.runMutation(internal.exact_migration.census, args);
			if (result.done || result.phase === 5 || i === 64) return result;
		}
	},
});

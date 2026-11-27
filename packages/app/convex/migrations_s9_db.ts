import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";
import { files_db_resolve_scope } from "./files_scopes.ts";
import { migrations_s9_db_rebuild_mount } from "./migrations_s9_mount.ts";
import { crypto_sha256_hex } from "../server/crypto-utils.ts";
import { files_index_db_request } from "../server/files-index.ts";
import { files_chunk_markdown } from "../server/files-markdown-chunking-mastra.ts";
import { files_metadata_maps_db_read } from "../server/files-metadata-maps.ts";
import { files_move_reservations_db_note_source } from "../server/files-move-reservations.ts";
import { files_chunk_plain_text } from "../server/files-plain-text-chunking.ts";
import { files_saved_content_db_text_chunks } from "../server/files-saved-content.ts";
import { files_s9_db_drop_id_pages } from "../server/files-s9-draft-receipts.ts";
import {
	files_saved_placement_db_bump_search_generation,
	files_saved_placement_db_get_search_generation,
} from "../server/files-saved-placement.ts";
import {
	files_get_utf8_byte_size,
	files_pending_update_content_size,
	files_pending_update_index_revision,
} from "../shared/files.ts";

export async function migrations_s9_db_idle(ctx: Pick<QueryCtx, "db">) {
	const active = await Promise.all([
		// A Move can be queued before its first cohort exists.
		...(["queued", "running", "awaiting_input", "stopping"] as const).map((status) =>
			ctx.db
				.query("activities")
				.withIndex("by_transferKind_status", (q) => q.eq("source.transferKind", "move").eq("status", status))
				.first(),
		),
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
		ctx.db.query("files_subtree_ops").first(),
		ctx.db
			.query("files_index_states")
			.withIndex("by_needsRun_nextAttemptAt", (q) => q.eq("needsRun", true))
			.first(),
		ctx.db
			.query("files_pending_overlay_jobs")
			.withIndex("by_kind_key", (q) => q.eq("kind", "saved_scope"))
			.first(),
	]);
	if (active.some(Boolean)) throw new Error("Wait for Move, scope and saved index work to drain");
}

async function draft_owner(ctx: QueryCtx | MutationCtx, id: Id<"files_pending_updates">) {
	await migrations_s9_db_idle(ctx);
	const p = await ctx.db.get("files_pending_updates", id);
	if (!p || p.preparation || p.moveCohortId) throw new Error("Draft is missing, moving or being prepared");
	const reserved = await ctx.db
		.query("files_move_source_reservations")
		.withIndex("by_source", (q) => q.eq("source.kind", "proposal").eq("source.id", id))
		.first();
	if (reserved) throw new Error("Wait for the draft Move reservation");
	const t =
		p.target.kind === "saved"
			? await ctx.db.get("files_nodes", p.target.id)
			: await ctx.db.get("files_pending_nodes", p.target.id);
	if (
		!t ||
		t.organizationId !== p.organizationId ||
		t.workspaceId !== p.workspaceId ||
		("userId" in t && (t.userId !== p.userId || t.state !== "active")) ||
		("moveCohortId" in t && t.moveCohortId)
	)
		throw new Error("Draft target changed");
	const archiveOperationId = "archiveOperationId" in t ? (t.archiveOperationId ?? undefined) : undefined;
	const ownerHash = await crypto_sha256_hex(
		JSON.stringify([
			p,
			t._id,
			archiveOperationId ?? null,
			"pendingContentVersion" in t ? t.pendingContentVersion : t.structuralRevision,
		]),
	);
	return {
		p,
		ownerHash,
		archiveOperationId,
		revision: files_pending_update_index_revision(p),
		generation: await files_saved_placement_db_get_search_generation(ctx.db, p),
		rootKind: p.content?.rootKind ?? p.pendingReplacement?.yjsRootKind,
	};
}

type Owner = Awaited<ReturnType<typeof draft_owner>>;
type Work = Doc<"files_s9_draft_rebuilds">;

function owns(row: Doc<"files_pending_plain_text_chunks"> | Doc<"files_text_chunks">, owner: Owner) {
	const p = owner.p;
	return (
		row.sourceKind === "pending" &&
		row.pendingUpdateId === p._id &&
		row.userId === p.userId &&
		row.organizationId === p.organizationId &&
		row.workspaceId === p.workspaceId &&
		!row.moveView &&
		row.proposalRevision === owner.revision &&
		row.target.kind === p.target.kind &&
		row.target.id === p.target.id
	);
}

function draft_rows(ctx: QueryCtx | MutationCtx, owner: Owner) {
	return ctx.db
		.query("files_pending_plain_text_chunks")
		.withIndex("by_pendingUpdate_chunkIndex", (q) =>
			q
				.eq("pendingUpdateId", owner.p._id)
				.eq("moveView.cohortId", undefined)
				.eq("moveView.view", undefined)
				.eq("proposalRevision", owner.revision),
		);
}

async function exact(ctx: QueryCtx | MutationCtx, owner: Owner) {
	let text = "";
	const headers: Doc<"files_text_chunks">[] = [];
	for await (const row of files_saved_content_db_text_chunks(ctx.db, {
		organizationId: owner.p.organizationId,
		workspaceId: owner.p.workspaceId,
		proposal: owner.p,
		pendingUpdateId: owner.p._id,
		proposalRevision: owner.revision,
	})) {
		if (
			!owns(row, owner) ||
			row.chunkIndex !== headers.length ||
			row.startIndex !== text.length ||
			row.endIndex !== text.length + row.textChunk.length
		)
			throw new Error("Draft exact pages are incomplete or foreign");
		const { textChunk, ...header } = row;
		headers.push(header);
		text += textChunk;
	}
	if (files_get_utf8_byte_size(text) !== files_pending_update_content_size(owner.p))
		throw new Error("Draft exact size changed");
	return { text, headerHash: await crypto_sha256_hex(JSON.stringify(headers)) };
}

async function packed(ctx: MutationCtx, owner: Owner, work: Work) {
	const { text, headerHash } = await exact(ctx, owner);
	if (headerHash !== work.headerHash) throw new Error("Draft exact headers changed");
	if ((await crypto_sha256_hex(text)) !== work.sourceHash) throw new Error("Draft exact bytes changed");
	if (owner.rootKind === "plain_text") return files_chunk_plain_text(text);
	const chunks = await files_chunk_markdown(text);
	if (chunks._nay) throw new Error("Could not build draft search rows");
	return chunks._yay;
}

async function selected(ctx: MutationCtx, workId: Id<"files_s9_draft_rebuilds">, refresh = false) {
	const work = await ctx.db.get("files_s9_draft_rebuilds", workId);
	if (!work) throw new Error("Missing draft rebuild receipt");
	const owner = await draft_owner(ctx, work.proposalId);
	if (owner.ownerHash !== work.ownerHash || (!refresh && owner.generation !== work.searchGeneration))
		throw new Error("Draft or visible search generation changed. Start again for this owner");
	return { owner, work };
}

export async function migrations_s9_db_begin(
	ctx: MutationCtx,
	proposalId: Id<"files_pending_updates">,
	replaces?: Id<"files_s9_draft_rebuilds">,
	resumeInitial?: true,
) {
	const owner = await draft_owner(ctx, proposalId);
	if (resumeInitial && !replaces) {
		// Two initial requests can overlap after a lost reply. Read and insert in one transaction.
		const existing = await ctx.db
			.query("files_s9_draft_rebuilds")
			.withIndex("by_proposal", (q) => q.eq("proposalId", proposalId))
			.first();
		if (existing) return existing._id;
	}
	const old = replaces ? await ctx.db.get("files_s9_draft_rebuilds", replaces) : null;
	if (replaces && (!old || old.proposalId !== proposalId)) throw new Error("Wrong draft receipt for restart");
	if (
		old &&
		(old.userId !== owner.p.userId ||
			old.organizationId !== owner.p.organizationId ||
			old.workspaceId !== owner.p.workspaceId)
	)
		throw new Error("Draft ownership changed. Inspect both owners before restart");
	if (old?.replacementId) return old.replacementId;
	if (old?.ownerHash === owner.ownerHash) throw new Error("Draft owner still matches. Resume its receipt");
	const first = await draft_rows(ctx, owner).first();
	if (!owner.rootKind) {
		if (first) throw new Error("A structural draft still owns current search rows");
		return null;
	}
	const { text, headerHash } = await exact(ctx, owner);
	if (!first && text.length) throw new Error("Draft has exact bytes but no search rows");
	const workId = await ctx.db.insert("files_s9_draft_rebuilds", {
		proposalId,
		organizationId: owner.p.organizationId,
		workspaceId: owner.p.workspaceId,
		userId: owner.p.userId,
		target: owner.p.target,
		ownerHash: owner.ownerHash,
		sourceHash: await crypto_sha256_hex(text),
		headerHash,
		sourceUnits: text.length,
		searchGeneration: owner.generation,
		cursor: null,
		pageIds: [],
		count: 0,
		end: 0,
		phase: first?.hasChunkAbove === undefined ? "published" : "prepare",
	});
	if (old) await ctx.db.patch("files_s9_draft_rebuilds", old._id, { replacementId: workId });
	return workId;
}

export async function migrations_s9_db_prepare(ctx: MutationCtx, workId: Id<"files_s9_draft_rebuilds">) {
	const { owner, work } = await selected(ctx, workId, true);
	if (owner.generation !== work.searchGeneration) {
		// Another Save can advance the workspace clock without changing this draft.
		// Keep its original exact hashes. Re-read the IDs before the next atomic swap.
		if (work.phase === "published" || work.phase === "audited") {
			await ctx.db.patch("files_s9_draft_rebuilds", workId, { searchGeneration: owner.generation });
			return work.phase;
		}
		const remaining = await files_s9_db_drop_id_pages(ctx, work);
		if (remaining) return "prepare";
		const first = await draft_rows(ctx, owner).first();
		const phase = first?.hasChunkAbove === undefined ? "published" : "prepare";
		await ctx.db.patch("files_s9_draft_rebuilds", workId, {
			pageIds: [],
			count: 0,
			end: 0,
			cursor: null,
			phase,
			searchGeneration: owner.generation,
		});
		return phase;
	}
	if (work.phase !== "prepare") return work.phase;
	const page = await draft_rows(ctx, owner).paginate({ cursor: work.cursor, numItems: 400 });
	let count = work.count;
	let end = work.end;
	for (const row of page.page) {
		if (
			!owns(row, owner) ||
			row.archiveOperationId !== owner.archiveOperationId ||
			row.chunkIndex !== count ||
			// A Move that kept its old bounds may have finished under the new writer.
			(row.hasChunkAbove !== undefined && row.hasChunkAbove !== count > 0) ||
			row.startIndex !== end ||
			row.endIndex <= end ||
			row.hasChunkBelow !== row.endIndex < work.sourceUnits
		)
			throw new Error("Legacy draft search rows are incomplete or foreign");
		count++;
		end = row.endIndex;
	}
	if (page.isDone && end !== work.sourceUnits) throw new Error("Legacy draft search range is incomplete");
	const pageIds = [...work.pageIds];
	if (page.page.length)
		pageIds.push(
			await ctx.db.insert("files_s9_draft_pages", {
				workId,
				start: work.count,
				ids: page.page.map((row) => row._id),
			}),
		);
	const phase = page.isDone ? "ready" : "prepare";
	await ctx.db.patch("files_s9_draft_rebuilds", workId, { pageIds, count, end, phase, cursor: page.continueCursor });
	return phase;
}

export async function migrations_s9_db_publish(ctx: MutationCtx, workId: Id<"files_s9_draft_rebuilds">) {
	const { work, owner } = await selected(ctx, workId);
	if (work.phase === "published" || work.phase === "audited") return { rebuilt: 0 };
	if (work.phase !== "ready") throw new Error("Draft search preparation is incomplete");
	const chunks = await packed(ctx, owner, work);
	const p = owner.p;
	const scope = { organizationId: p.organizationId, workspaceId: p.workspaceId };
	let oldCount = 0;
	for (const pageId of work.pageIds) {
		const page = await ctx.db.get("files_s9_draft_pages", pageId);
		if (!page || page.workId !== workId || page.start !== oldCount) throw new Error("Foreign or missing draft ID page");
		for (let i = 0; i < page.ids.length; i += 100)
			await Promise.all(
				page.ids.slice(i, i + 100).map(async (id) => {
					files_move_reservations_db_note_source(ctx.db, { table: "files_pending_plain_text_chunks", id, old: scope });
					await ctx.db.delete("files_pending_plain_text_chunks", id);
				}),
			);
		oldCount += page.ids.length;
	}
	if (oldCount !== work.count) throw new Error("Draft ID receipts are incomplete");
	for (let i = 0; i < chunks.length; i += 100)
		await Promise.all(
			chunks.slice(i, i + 100).map(({ textChunk, ...row }) =>
				ctx.db.insert("files_pending_plain_text_chunks", {
					...scope,
					...row,
					userId: p.userId,
					target: p.target,
					sourceKind: "pending",
					pendingUpdateId: p._id,
					proposalRevision: owner.revision,
					archiveOperationId: owner.archiveOperationId,
					hasChunkBelow: row.chunkIndex < chunks.length - 1,
				}),
			),
		);
	await files_saved_placement_db_bump_search_generation(ctx, p);
	await ctx.db.patch("files_s9_draft_rebuilds", workId, { phase: "published", searchGeneration: owner.generation + 1 });
	return { rebuilt: chunks.length };
}

export async function migrations_s9_db_audit(ctx: MutationCtx, workId: Id<"files_s9_draft_rebuilds">) {
	const { work, owner } = await selected(ctx, workId);
	if (work.phase !== "published" && work.phase !== "audited") throw new Error("Draft search is not published");
	const expected = await packed(ctx, owner, work);
	const rows = await draft_rows(ctx, owner).take(expected.length + 1);
	if (
		rows.length !== expected.length ||
		rows.some((row, index) => {
			const chunk = expected[index]!;
			return (
				!owns(row, owner) ||
				row.archiveOperationId !== owner.archiveOperationId ||
				row.chunkIndex !== index ||
				row.startIndex !== chunk.startIndex ||
				row.endIndex !== chunk.endIndex ||
				row.lineStart !== chunk.lineStart ||
				row.lineEnd !== chunk.lineEnd ||
				row.chunkFlags !== chunk.chunkFlags ||
				row.plainTextChunk !== chunk.plainTextChunk ||
				row.hasChunkAbove !== undefined ||
				row.hasChunkBelow !== index < expected.length - 1
			);
		})
	)
		throw new Error("Published draft rows differ from their exact source");
	if (work.phase !== "audited") await ctx.db.patch("files_s9_draft_rebuilds", workId, { phase: "audited" });
	return { rows: rows.length, sourceHash: work.sourceHash };
}

export async function migrations_s9_db_cleanup(
	ctx: MutationCtx,
	workId: Id<"files_s9_draft_rebuilds">,
	replacementId?: Id<"files_s9_draft_rebuilds">,
) {
	await migrations_s9_db_idle(ctx);
	const work = await ctx.db.get("files_s9_draft_rebuilds", workId);
	if (!work) return;
	if (work.phase !== "audited") {
		const replacement = replacementId && (await ctx.db.get("files_s9_draft_rebuilds", replacementId));
		const proposal = await ctx.db.get("files_pending_updates", work.proposalId);
		const gone =
			!(proposal?.content || proposal?.pendingReplacement?.yjsRootKind) &&
			!(await ctx.db
				.query("files_pending_plain_text_chunks")
				.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", work.proposalId))
				.first());
		if (!gone && (!replacement || replacement.proposalId !== work.proposalId || replacement.phase !== "audited"))
			throw new Error("Audit the current draft before clearing its receipts");
	}
	for (const id of work.pageIds) {
		const page = await ctx.db.get("files_s9_draft_pages", id);
		if (!page || page.workId !== workId) throw new Error("Foreign or missing draft ID page");
		await ctx.db.delete("files_s9_draft_pages", id);
	}
	await ctx.db.delete("files_s9_draft_rebuilds", workId);
}

// An empty Properties map has no row. Each edit to a stored map advances its revision.
export async function migrations_s9_db_properties_version(ctx: QueryCtx | MutationCtx, node: Doc<"files_nodes">) {
	const map = await files_metadata_maps_db_read(ctx.db, { kind: "saved", id: node._id });
	if (map && (map.organizationId !== node.organizationId || map.workspaceId !== node.workspaceId))
		throw new Error("File metadata owner changed");
	return map ? JSON.stringify([map._id, map.revision]) : null;
}

export async function migrations_s9_db_check_saved(
	ctx: QueryCtx | MutationCtx,
	nodeId: Id<"files_nodes">,
	beforeHash?: string,
) {
	await migrations_s9_db_idle(ctx);
	const node = await ctx.db.get("files_nodes", nodeId);
	if (!node || node.kind !== "file" || !node.contentHeadId) throw new Error("File no longer owns a content head");
	const scope = { organizationId: node.organizationId, workspaceId: node.workspaceId };
	const head = await ctx.db.get("files_saved_content_heads", node.contentHeadId);
	if (
		!head ||
		head.fileNodeId !== node._id ||
		head.workspaceId !== node.workspaceId ||
		head.organizationId !== node.organizationId ||
		node.moveCohortId
	)
		throw new Error("File content owner changed");
	const rows = () =>
		ctx.db
			.query("files_plain_text_chunks")
			.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
				q
					.eq("organizationId", node.organizationId)
					.eq("workspaceId", node.workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", nodeId)
					.eq("moveView.cohortId", undefined)
					.eq("moveView.view", undefined),
			);
	let text = "";
	let sequence: number | undefined;
	const pages: Doc<"files_text_chunks">[] = [];
	for await (const row of files_saved_content_db_text_chunks(ctx.db, { ...scope, nodeId, head })) {
		if (
			row.sourceKind !== "committed" ||
			row.fileNodeId !== nodeId ||
			row.organizationId !== node.organizationId ||
			row.workspaceId !== node.workspaceId ||
			row.chunkIndex !== pages.length ||
			row.startIndex !== text.length ||
			row.endIndex !== text.length + row.textChunk.length ||
			(pages.length && row.yjsSequence !== sequence)
		)
			throw new Error("File has mixed or incomplete exact pages");
		sequence = row.yjsSequence;
		const { textChunk, ...header } = row;
		text += textChunk;
		pages.push(header);
	}
	// Properties can replace the saved metadata without changing the content head.
	const propertiesVersion = await migrations_s9_db_properties_version(ctx, node);
	const hash = await crypto_sha256_hex(
		JSON.stringify([node, head, pages, await crypto_sha256_hex(text), propertiesVersion]),
	);
	const legacy = (await rows().first())?.hasChunkAbove !== undefined;
	if (beforeHash !== undefined || !legacy) {
		if (beforeHash !== undefined && hash !== beforeHash) throw new Error("File or exact pages changed");
		const workspace = files_db_resolve_scope(ctx, node.workspaceId).kind === "workspace";
		const rich = workspace && head.textKind === "rich_text" ? await files_chunk_markdown(text) : null;
		if (rich?._nay) throw new Error("Could not parse saved Markdown");
		const chunks = rich?._yay ?? files_chunk_plain_text(text);
		const published = await rows().take(chunks.length + 1);
		if (
			published.length !== chunks.length ||
			published.some((row, i) => {
				const ch = chunks[i]!;
				return (
					row.sourceKind !== "committed" ||
					row.contentHeadId !== head._id ||
					row.yjsSequence !== sequence ||
					row.archiveOperationId !== (node.archiveOperationId ?? undefined) ||
					row.chunkIndex !== i ||
					row.startIndex !== ch.startIndex ||
					row.endIndex !== ch.endIndex ||
					row.lineStart !== ch.lineStart ||
					row.lineEnd !== ch.lineEnd ||
					row.chunkFlags !== ch.chunkFlags ||
					row.plainTextChunk !== ch.plainTextChunk ||
					row.hasChunkAbove !== undefined ||
					row.hasChunkBelow !== i < chunks.length - 1
				);
			})
		)
			throw new Error("Published saved search rows differ from their exact source");
	}
	return { hash, legacy, headId: head._id, propertiesVersion };
}

export async function migrations_s9_db_saved(ctx: MutationCtx, nodeId: Id<"files_nodes">, expectedHash: string) {
	const { hash, legacy, headId } = await migrations_s9_db_check_saved(ctx, nodeId);
	if (hash !== expectedHash) throw new Error("File changed after its before audit");
	if (!legacy) return { hash, alreadyCurrent: true };
	const node = (await ctx.db.get("files_nodes", nodeId))!;
	if (files_db_resolve_scope(ctx, node.workspaceId).kind !== "workspace")
		return { hash, ...(await migrations_s9_db_rebuild_mount(ctx, { nodeId, headId })) };
	const request = await files_index_db_request(ctx, { nodeId, contentChanged: false });
	// Start while the request is still in this transaction. A queued normal start then sees the active run.
	await ctx.runMutation(internal.files_index.start, { nodeId, s9SearchOnly: true });
	const run = await ctx.db
		.query("files_index_runs")
		.withIndex("by_fileNode", (q) => q.eq("fileNodeId", nodeId))
		.unique();
	if (!run?.s9SearchOnly || run.indexRevision !== request.indexRevision)
		throw new Error("Saved search rebuild did not start");
	return { hash, ...request };
}

import type { Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { files_db_resolve_scope } from "./files_scopes.ts";
import { files_content_heads_db_for_head } from "../server/files-content-heads.ts";
import { files_move_reservations_db_note_source } from "../server/files-move-reservations.ts";
import { files_chunk_plain_text } from "../server/files-plain-text-chunking.ts";
import { files_saved_content_db_text_chunks } from "../server/files-saved-content.ts";
import { files_get_utf8_byte_size } from "../shared/files.ts";

// One read-only mount file per transaction. All its search rows become visible together.
export async function migrations_s9_db_rebuild_mount(
	ctx: MutationCtx,
	args: { nodeId: Id<"files_nodes">; headId: Id<"files_saved_content_heads"> },
) {
	const node = await ctx.db.get("files_nodes", args.nodeId);
	if (!node || node.contentHeadId !== args.headId) return { changed: true };
	if (node.kind !== "file" || files_db_resolve_scope(ctx, node.workspaceId).kind === "workspace")
		throw new Error("Expected a mount file");
	const head = await ctx.db.get("files_saved_content_heads", args.headId);
	const asset = node.assetId && (await ctx.db.get("files_r2_assets", node.assetId));
	if (
		!head ||
		!asset ||
		asset.organizationId !== node.organizationId ||
		asset.workspaceId !== node.workspaceId ||
		head.fileNodeId !== node._id ||
		head.organizationId !== node.organizationId ||
		head.workspaceId !== node.workspaceId ||
		node.moveCohortId
	)
		throw new Error("Mount source changed or has no expected size");
	const scope = { organizationId: node.organizationId, workspaceId: node.workspaceId };
	let text = "";
	for await (const page of files_saved_content_db_text_chunks(ctx.db, { ...scope, nodeId: node._id, head })) {
		if (
			page.sourceKind !== "committed" ||
			page.fileNodeId !== node._id ||
			page.yjsSequence !== undefined ||
			page.startIndex !== text.length ||
			page.endIndex !== page.startIndex + page.textChunk.length
		)
			throw new Error("Mount source has a gap or a foreign page");
		text += page.textChunk;
	}
	if (files_get_utf8_byte_size(text) !== asset.size) throw new Error("Mount source size differs");
	const chunks = files_chunk_plain_text(text);
	const rows = await ctx.db
		.query("files_plain_text_chunks")
		.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
			q
				.eq("organizationId", node.organizationId)
				.eq("workspaceId", node.workspaceId)
				.eq("sourceKind", "committed")
				.eq("fileNodeId", node._id),
		)
		.take(chunks.length + 1);
	if (
		rows.length !== chunks.length ||
		rows.some(
			(row, index) =>
				row.sourceKind !== "committed" ||
				row.contentHeadId !== head._id ||
				row.moveView ||
				row.yjsSequence !== undefined ||
				row.chunkIndex !== index ||
				row.archiveOperationId !== (node.archiveOperationId ?? undefined),
		)
	)
		throw new Error("Mount search rows differ from the expected layout");
	const db = files_content_heads_db_for_head(ctx, head);
	let rebuilt = 0;
	for (const [index, chunk] of chunks.entries()) {
		const row = rows[index]!;
		const { textChunk, ...fields } = chunk;
		const hasChunkBelow = index < chunks.length - 1;
		if (row.hasChunkAbove === undefined) {
			if (
				row.plainTextChunk !== fields.plainTextChunk ||
				row.startIndex !== fields.startIndex ||
				row.endIndex !== fields.endIndex ||
				row.lineStart !== fields.lineStart ||
				row.lineEnd !== fields.lineEnd ||
				row.chunkFlags !== fields.chunkFlags ||
				row.hasChunkBelow !== hasChunkBelow
			)
				throw new Error("Rebuilt mount search row differs");
			continue;
		}
		files_move_reservations_db_note_source(ctx.db, { table: "files_plain_text_chunks", id: row._id, old: row });
		await ctx.db.delete("files_plain_text_chunks", row._id);
		await db.insert("files_plain_text_chunks", {
			...fields,
			...scope,
			fileNodeId: node._id,
			sourceKind: "committed",
			archiveOperationId: node.archiveOperationId ?? undefined,
			hasChunkBelow,
		});
		rebuilt++;
	}
	return { changed: false, chunks: chunks.length, rebuilt };
}

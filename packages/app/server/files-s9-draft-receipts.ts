import type { Doc, Id } from "../convex/_generated/dataModel.js";
import type { MutationCtx } from "../convex/_generated/server.js";

// Each receipt page contains up to 400 private row IDs.
export async function files_s9_db_drop_id_pages(ctx: MutationCtx, work: Doc<"files_s9_draft_rebuilds">) {
	const remaining = Math.max(0, work.pageIds.length - 8);
	for (const id of work.pageIds.slice(remaining)) {
		const page = await ctx.db.get("files_s9_draft_pages", id);
		if (!page || page.workId !== work._id) throw new Error("Foreign or missing draft ID page");
		await ctx.db.delete("files_s9_draft_pages", id);
	}
	if (remaining) await ctx.db.patch("files_s9_draft_rebuilds", work._id, { pageIds: work.pageIds.slice(0, remaining) });
	return remaining;
}

export async function files_s9_db_drop_receipt_batch(ctx: MutationCtx, work: Doc<"files_s9_draft_rebuilds">) {
	const remaining = await files_s9_db_drop_id_pages(ctx, work);
	if (!remaining) await ctx.db.delete("files_s9_draft_rebuilds", work._id);
	return work.pageIds.length - remaining + (remaining ? 0 : 1);
}

export async function files_s9_db_delete_user_receipt_batch(ctx: MutationCtx, userId: Id<"users">) {
	const work = await ctx.db
		.query("files_s9_draft_rebuilds")
		.withIndex("by_user", (q) => q.eq("userId", userId))
		.first();
	return work ? await files_s9_db_drop_receipt_batch(ctx, work) : 0;
}

export async function files_s9_db_delete_proposal_receipt_batch(
	ctx: MutationCtx,
	proposalId: Id<"files_pending_updates">,
) {
	const work = await ctx.db
		.query("files_s9_draft_rebuilds")
		.withIndex("by_proposal", (q) => q.eq("proposalId", proposalId))
		.first();
	return work ? await files_s9_db_drop_receipt_batch(ctx, work) : 0;
}

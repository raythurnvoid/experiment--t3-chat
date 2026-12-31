import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";

// Drain children before their pair. Every caller repeats until done.
export async function plugins_file_grants_db_drain_pair(
	ctx: MutationCtx,
	args: { pair: Doc<"plugins_file_pairs">; batchSize: number },
) {
	const consents = await ctx.db
		.query("plugins_file_consents")
		.withIndex("by_pair", (q) => q.eq("pairId", args.pair._id))
		.take(args.batchSize);
	for (const consent of consents) await ctx.db.delete("plugins_file_consents", consent._id);
	if (consents.length > 0) return { done: false, deletedCount: consents.length };
	await ctx.db.delete("plugins_file_pairs", args.pair._id);
	return { done: false, deletedCount: 1 };
}

export async function plugins_file_grants_db_drain_installation(
	ctx: MutationCtx,
	args: { installationId: Id<"plugins_workspace_installations">; batchSize: number },
) {
	const pair = await ctx.db
		.query("plugins_file_pairs")
		.withIndex("by_installation_user_lifetime", (q) => q.eq("installationId", args.installationId))
		.first();
	if (pair) return await plugins_file_grants_db_drain_pair(ctx, { pair, batchSize: args.batchSize });
	return { done: true, deletedCount: 0 };
}

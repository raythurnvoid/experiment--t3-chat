// Exact membership reads, without tenant writers or bootstrap work.

import type { MutationCtx, QueryCtx } from "./_generated/server.js";
import type { Id } from "./_generated/dataModel.js";

/**
 * Get a membership doc by id and verify it belongs to the given user.
 */
export async function organizations_db_get_membership(
	ctx: QueryCtx | MutationCtx,
	args: { userId: Id<"users">; membershipId: Id<"organizations_workspaces_users"> },
) {
	const membership = await ctx.db.get("organizations_workspaces_users", args.membershipId);
	if (!membership || membership.userId !== args.userId || membership.active === false) {
		return null;
	}
	return membership;
}

export async function organizations_membership_lifetimes_db_get(
	ctx: QueryCtx | MutationCtx,
	args: { workspaceId: Id<"organizations_workspaces">; userId: Id<"users"> },
) {
	return await ctx.db
		.query("organizations_membership_lifetimes")
		.withIndex("by_workspace_user", (q) => q.eq("workspaceId", args.workspaceId).eq("userId", args.userId))
		.first();
}

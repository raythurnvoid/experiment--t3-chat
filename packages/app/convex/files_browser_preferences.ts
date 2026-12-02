// Read preferences without loading the browser runner and file editors on a cold workspace open.

import { v } from "convex/values";
import type { Id } from "./_generated/dataModel.js";
import { query, type QueryCtx, type MutationCtx } from "./_generated/server.js";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";
import { convex_error } from "../server/convex-utils.ts";

export const browser_preferences_public_validator = v.object({
	policyRevision: v.number(),
	webAgentAccess: v.boolean(),
	agentBlockedHosts: v.array(v.string()),
	syncPending: v.boolean(),
});

export async function files_browser_db_get_preferences(
	ctx: QueryCtx | MutationCtx,
	args: { userId: Id<"users">; organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> },
) {
	const saved = await ctx.db
		.query("files_browser_preferences")
		.withIndex("by_owner_organization_workspace", (q) =>
			q.eq("ownerId", args.userId).eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
		)
		.first();
	return (
		saved ?? {
			ownerId: args.userId,
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			webAgentAccess: true,
			policyRevision: 0,
			agentBlockedHosts: [],
			syncPending: false,
			updatedAt: 0,
		}
	);
}

export function browser_preferences_public(preference: Awaited<ReturnType<typeof files_browser_db_get_preferences>>) {
	return {
		policyRevision: preference.policyRevision,
		webAgentAccess: preference.webAgentAccess,
		agentBlockedHosts: preference.agentBlockedHosts,
		syncPending: preference.syncPending,
	};
}

export const current_browser_preferences = query({
	args: { membershipId: v.id("organizations_workspaces_users") },
	returns: v.union(browser_preferences_public_validator, v.null()),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		const user = userAuth ? await ctx.db.get("users", userAuth.id) : null;
		if (!user || user.deletedAt !== undefined) throw convex_error({ message: "Unauthenticated" });
		const membership = await organizations_db_get_membership(ctx, {
			userId: user._id,
			membershipId: args.membershipId,
		});
		if (!membership) return null;
		return browser_preferences_public(await files_browser_db_get_preferences(ctx, membership));
	},
});

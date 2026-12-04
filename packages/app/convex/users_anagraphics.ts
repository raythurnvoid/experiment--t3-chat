// About 20 components read user names and avatars as soon as a page loads. Keep these reads out of
// users.ts: that module loads billing and the account deletion code. After a backend restart, the
// first call must load all of it, and that load counts against the query time limit.

import { doc } from "convex-helpers/validators";
import { v } from "convex/values";
import { query } from "./_generated/server.js";
import app_convex_schema from "./schema.ts";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). Do not keep request state in module-level values.
export const experimental_reuseContext = true;

/**
 * Return a user's app-owned profile document.
 *
 * You can also use this for the current logged-in profile in the UI by passing
 * the authenticated `userId` from `AppAuthProvider.useAuth()`.
 *
 * `email` comes back only when you ask for yourself.
 */
export const get_anagraphic = query({
	args: {
		userId: v.id("users"),
	},
	returns: v.union(doc(app_convex_schema, "users_anagraphics"), v.null()),
	handler: async (ctx, args) => {
		// Being logged in, anonymous included, is the only rule for reading a name and avatar. They are
		// shown next to file edits, snapshots and notifications, where the caller often shares no
		// organization with the person being named. We also do not check `deletedAt` here, unlike the
		// membership helper: an account waiting to be deleted still reads names everywhere else in the
		// app, and there is nothing sensitive to reach here.
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return null;
		}

		const user = await ctx.db.get("users", args.userId);
		if (!user || !user.anagraphic) {
			return null;
		}

		const anagraphic = await ctx.db.get("users_anagraphics", user.anagraphic);
		if (!anagraphic) {
			return null;
		}

		// Anyone who can call this query needs only a `users` id, and ids are not secret: a presence
		// list hands out a whole room of them at once. Without this, a caller could turn that list into
		// a list of email addresses. We send `""`, which is what anonymous users already have, so every
		// reader already handles an empty email.
		return user._id === userAuth.id ? anagraphic : { ...anagraphic, email: "" };
	},
});

/**
 * Return a workspace member's profile, including email.
 *
 * Use this on the Users page. `get_anagraphic` blanks email for anyone but the caller because its
 * only argument is a `users` id, and those ids are not secret. This query first proves that the
 * caller and the named user are both active members of the same workspace, so the address is only
 * shown to people who already share that workspace.
 */
export const get_workspace_member_anagraphic = query({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
	},
	returns: v.union(doc(app_convex_schema, "users_anagraphics"), v.null()),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return null;
		}

		const [currentWorkspaceMembership, targetWorkspaceMembership, user] = await Promise.all([
			ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_active_user_organization_workspace", (q) =>
					q
						.eq("active", true)
						.eq("userId", userAuth.id)
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId),
				)
				.first(),
			ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_active_user_organization_workspace", (q) =>
					q
						.eq("active", true)
						.eq("userId", args.userId)
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId),
				)
				.first(),
			ctx.db.get("users", args.userId),
		]);

		// Both memberships are required. Without the target's, a caller who is in the workspace could
		// still ask about any `users` id and read that person's email. Without the caller's, this would
		// be the same as widening `get_anagraphic`.
		if (!currentWorkspaceMembership || !targetWorkspaceMembership || !user?.anagraphic) {
			return null;
		}

		return await ctx.db.get("users_anagraphics", user.anagraphic);
	},
});

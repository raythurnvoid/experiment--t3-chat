import { math_clamp } from "../src/lib/utils.ts";
import { query } from "./_generated/server.js";
import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { doc } from "convex-helpers/validators";
import { v } from "convex/values";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { access_control_db_authorize_membership } from "./access_control.ts";
import { convex_error } from "../server/convex-utils.ts";
import app_convex_schema from "./schema.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). Do not keep request state in module-level values.
export const experimental_reuseContext = true;

export const threads_list = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		paginationOpts: paginationOptsValidator,
		archived: v.optional(v.boolean()),
	},
	returns: paginationResultValidator(doc(app_convex_schema, "ai_chat_threads")),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			throw convex_error({ message: "Unauthenticated" });
		}
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});

		if (!membership) {
			return {
				page: [],
				isDone: true,
				continueCursor: "",
			};
		}

		// Chats are private to their creator. An active membership is enough, so a guest chats too, and
		// leaving the workspace removes access. Every file read and write checks the node.
		const authorized = await access_control_db_authorize_membership(ctx, {
			userAuth,
			membership,
			permission: null,
		});
		if (authorized._nay) {
			return {
				page: [],
				isDone: true,
				continueCursor: "",
			};
		}

		const numItems = math_clamp({ value: args.paginationOpts.numItems ?? 100, min: 1, max: 100 });
		const archived = args.archived ?? false;

		const threads_query = ctx.db
			.query("ai_chat_threads")
			.withIndex("by_organization_workspace_createdBy_archived_lastMessageAt", (q) =>
				q
					.eq("organizationId", membership.organizationId)
					.eq("workspaceId", membership.workspaceId)
					.eq("createdBy", userAuth.id)
					.eq("archived", archived),
			);

		const result = await threads_query.order("desc").paginate({
			...args.paginationOpts,
			numItems,
		});

		// A chat being deleted is gone for the user. The drain removes it within minutes, so a page
		// can be one item short only for that time. A branch copy stays hidden until it is published.
		return {
			...result,
			page: result.page.filter((thread) => thread.deletingAt === undefined && thread.copyingAt === undefined),
		};
	},
});

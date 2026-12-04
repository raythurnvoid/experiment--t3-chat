// The chat page reads its thread and marks it read as soon as it opens. Keep these functions out of
// ai_chat.ts: that module loads the AI SDK, the MCP client and the Files editor. After a backend
// restart, loading those imports counts against the query time limit.

import { Result } from "common/errors-as-values-utils.ts";
import { doc } from "convex-helpers/validators";
import type { RegisteredMutation } from "convex/server";
import { v } from "convex/values";
import { query } from "./_generated/server.js";
import { mutation } from "./functions.ts";
import app_convex_schema from "./schema.ts";
import { access_control_db_authorize_membership } from "./access_control.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { rate_limiter_limit_by_key } from "./rate_limiter.ts";
import { convex_error, v_result } from "../server/convex-utils.ts";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). Do not keep request state in module-level values.
export const experimental_reuseContext = true;

/**
 * Query to get a single thread by ID
 */
export const thread_get = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		/**
			 * The chat client can supply a temporary ID.
			 */
		threadId: v.string(),
	},
	returns: v.union(doc(app_convex_schema, "ai_chat_threads"), v.null()),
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
			return null;
		}

		const authorized = await access_control_db_authorize_membership(ctx, {
			userAuth,
			membership,
			permission: null,
		});
		if (authorized._nay) {
			return null;
		}

		const id_normalized = ctx.db.normalizeId("ai_chat_threads", args.threadId);

		if (!id_normalized) {
			return null;
		}

		const thread = await ctx.db.get("ai_chat_threads", id_normalized);

		if (
			!thread ||
			thread.deletingAt !== undefined ||
			thread.copyingAt !== undefined ||
			thread.organizationId !== membership.organizationId ||
			thread.workspaceId !== membership.workspaceId ||
			thread.createdBy !== userAuth.id
		) {
			return null;
		}

		return thread;
	},
});

/**
 * Mutation to update thread details
 */
export const thread_update = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		threadId: v.string(),
		title: v.optional(v.union(v.string(), v.null())),
		isArchived: v.optional(v.boolean()),
		starred: v.optional(v.boolean()),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "ai_chat_thread_write", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message } });
		}

		const authorized = await access_control_db_authorize_membership(ctx, {
			userAuth,
			membership,
			permission: null,
		});
		if (authorized._nay) {
			return authorized;
		}

		const threadId = ctx.db.normalizeId("ai_chat_threads", args.threadId);
		if (!threadId) {
			return Result({ _nay: { message: "Not found" } });
		}

		const thread = await ctx.db.get("ai_chat_threads", threadId);
		if (!thread || thread.deletingAt !== undefined || thread.copyingAt !== undefined) {
			return Result({ _nay: { message: "Not found" } });
		}
		if (
			thread.organizationId !== membership.organizationId ||
			thread.workspaceId !== membership.workspaceId ||
			thread.createdBy !== userAuth.id
		) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		await ctx.db.patch(
			"ai_chat_threads",
			threadId,
			Object.assign(
				{
					updatedBy: userAuth.id,
					updatedAt: Date.now(),
				},
				args.title !== undefined
					? {
							title: args.title,
						}
					: {},
				args.isArchived !== undefined
					? {
							archived: args.isArchived,
						}
					: {},
				args.starred !== undefined
					? {
							starred: args.starred,
						}
					: {},
			),
		);

		return Result({ _yay: null });
	},
});

export type ai_chat_threads_thread_update_Result =
	typeof thread_update extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * Move the thread read cursor up to the newest message.
 *
 * Unread is derived (`lastMessageAt > readAt`), so nothing ever marks a thread
 * unread: a new message does that on its own. This is the only write.
 */
export const thread_mark_read = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		threadId: v.string(),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "ai_chat_thread_write", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message } });
		}

		const authorized = await access_control_db_authorize_membership(ctx, {
			userAuth,
			membership,
			permission: null,
		});
		if (authorized._nay) {
			return authorized;
		}

		const threadId = ctx.db.normalizeId("ai_chat_threads", args.threadId);
		if (!threadId) {
			return Result({ _nay: { message: "Not found" } });
		}

		const thread = await ctx.db.get("ai_chat_threads", threadId);
		if (!thread || thread.deletingAt !== undefined || thread.copyingAt !== undefined) {
			return Result({ _nay: { message: "Not found" } });
		}
		if (
			thread.organizationId !== membership.organizationId ||
			thread.workspaceId !== membership.workspaceId ||
			thread.createdBy !== userAuth.id
		) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		// Reading is not a content edit, so `updatedAt`/`updatedBy` stay untouched.
		// `Math.max` keeps the cursor correct when the newest message is already persisted.
		await ctx.db.patch("ai_chat_threads", threadId, {
			readAt: Math.max(Date.now(), thread.lastMessageAt ?? 0),
		});

		return Result({ _yay: null });
	},
});

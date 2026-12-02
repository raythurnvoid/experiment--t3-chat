// Sidebar reads stay separate from the jobs that change files after review.
import { Result } from "common/errors-as-values-utils.ts";
import { doc } from "convex-helpers/validators";
import { paginationOptsValidator, paginationResultValidator, type PaginationOptions } from "convex/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel.js";
import { query, type QueryCtx } from "./_generated/server.js";
import app_convex_schema from "./schema.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { convex_error } from "../server/convex-utils.ts";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";

export const experimental_reuseContext = true;

const request_fields = doc(app_convex_schema, "files_trash_requests").fields;
export const files_trash_requests_list_item_validator = v.object({
	requestId: v.id("files_trash_requests"),
	kind: request_fields.kind,
	status: request_fields.status,
	updatedAt: v.number(),
});

export async function files_trash_requests_db_get_public_membership(
	ctx: QueryCtx,
	membershipId: Id<"organizations_workspaces_users">,
) {
	const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
	if (!userAuth) return Result({ _nay: { message: "Unauthenticated" } });
	const membership = await organizations_db_get_membership(ctx, { userId: userAuth.id, membershipId });
	return membership ? Result({ _yay: membership }) : Result({ _nay: { message: "Unauthorized" } });
}

export async function files_trash_requests_db_list(
	ctx: QueryCtx,
	args: { membership: Doc<"organizations_workspaces_users">; listKey: string; paginationOpts: PaginationOptions },
) {
	const { membership } = args;
	const threadId = ctx.db.normalizeId("ai_chat_threads", args.listKey);
	if (args.listKey !== "all" && threadId === null) return { page: [], isDone: true, continueCursor: "" };
	const range =
		args.listKey === "all"
			? ctx.db
					.query("files_trash_requests")
					.withIndex("by_org_ws_user", (q) =>
						q
							.eq("organizationId", membership.organizationId)
							.eq("workspaceId", membership.workspaceId)
							.eq("userId", membership.userId),
					)
			: ctx.db
					.query("files_trash_requests")
					.withIndex("by_org_ws_user_thread", (q) =>
						q
							.eq("organizationId", membership.organizationId)
							.eq("workspaceId", membership.workspaceId)
							.eq("userId", membership.userId)
							.eq("threadId", threadId!),
					);
	const result = await range
		.order("desc")
		.paginate({ ...args.paginationOpts, numItems: Math.min(args.paginationOpts.numItems, 50) });
	return {
		...result,
		page: result.page.map((request) => ({
			requestId: request._id,
			kind: request.kind,
			status: request.status,
			updatedAt: request.updatedAt,
		})),
	};
}

export const list_requests = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		listKey: v.string(),
		paginationOpts: paginationOptsValidator,
	},
	returns: paginationResultValidator(files_trash_requests_list_item_validator),
	handler: async (ctx, args) => {
		const membership = await files_trash_requests_db_get_public_membership(ctx, args.membershipId);
		if (membership._nay) {
			if (membership._nay.message === "Unauthenticated") throw convex_error(membership._nay);
			return { page: [], isDone: true, continueCursor: "" };
		}
		return await files_trash_requests_db_list(ctx, { ...args, membership: membership._yay });
	},
});

export const list_sources = query({
	args: { membershipId: v.id("organizations_workspaces_users"), paginationOpts: paginationOptsValidator },
	returns: paginationResultValidator(
		v.object({
			listKey: v.string(),
			lastUpdatedAt: v.number(),
			keyCreationTime: v.number(),
			keyId: v.id("files_trash_request_summaries"),
		}),
	),
	handler: async (ctx, args) => {
		const authorized = await files_trash_requests_db_get_public_membership(ctx, args.membershipId);
		if (authorized._nay) {
			if (authorized._nay.message === "Unauthenticated") throw convex_error(authorized._nay);
			return { page: [], isDone: true, continueCursor: "" };
		}
		const membership = authorized._yay;
		const result = await ctx.db
			.query("files_trash_request_summaries")
			.withIndex("by_org_ws_user_isSource_lastUpdatedAt", (q) =>
				q
					.eq("organizationId", membership.organizationId)
					.eq("workspaceId", membership.workspaceId)
					.eq("userId", membership.userId)
					.eq("isSource", true),
			)
			.order("desc")
			.paginate(args.paginationOpts);
		return {
			...result,
			page: result.page.map((summary) => ({
				listKey: summary.listKey,
				lastUpdatedAt: summary.lastUpdatedAt,
				keyCreationTime: summary._creationTime,
				keyId: summary._id,
			})),
		};
	},
});

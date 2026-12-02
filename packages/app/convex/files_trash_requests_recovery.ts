import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { files_DRAFT_IDLE_EXPIRY_MS } from "../server/files.ts";
import { internalMutation } from "./functions.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";

export const RECOVER_AFTER_MS = 5 * 60 * 1000;

export async function db_change_summaries(
	ctx: MutationCtx,
	request: Pick<Doc<"files_trash_requests">, "organizationId" | "workspaceId" | "userId" | "threadId">,
	change: 1 | -1,
) {
	for (const listKey of ["all", request.threadId]) {
		const summary = await ctx.db
			.query("files_trash_request_summaries")
			.withIndex("by_org_ws_user_listKey", (q) =>
				q
					.eq("organizationId", request.organizationId)
					.eq("workspaceId", request.workspaceId)
					.eq("userId", request.userId)
					.eq("listKey", listKey),
			)
			.first();
		const count = (summary?.count ?? 0) + change;
		if (count <= 0) {
			if (summary) await ctx.db.delete("files_trash_request_summaries", summary._id);
			continue;
		}
		const latest =
			listKey === "all"
				? await ctx.db
						.query("files_trash_requests")
						.withIndex("by_org_ws_user", (q) =>
							q
								.eq("organizationId", request.organizationId)
								.eq("workspaceId", request.workspaceId)
								.eq("userId", request.userId),
						)
						.order("desc")
						.first()
				: await ctx.db
						.query("files_trash_requests")
						.withIndex("by_org_ws_user_thread", (q) =>
							q
								.eq("organizationId", request.organizationId)
								.eq("workspaceId", request.workspaceId)
								.eq("userId", request.userId)
								.eq("threadId", request.threadId),
						)
						.order("desc")
						.first();
		const fields = { count, lastUpdatedAt: latest?._creationTime ?? Date.now() };
		if (summary) await ctx.db.patch("files_trash_request_summaries", summary._id, fields);
		else
			await ctx.db.insert("files_trash_request_summaries", {
				organizationId: request.organizationId,
				workspaceId: request.workspaceId,
				userId: request.userId,
				listKey,
				isSource: listKey !== "all",
				...fields,
			});
	}
}

export async function db_delete_request(ctx: MutationCtx, request: Doc<"files_trash_requests">) {
	await ctx.db.delete("files_trash_requests", request._id);
	await db_change_summaries(ctx, request, -1);
}

export const recover = internalMutation({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		const now = Date.now();
		for (const step of ["uploading", "running"] as const) {
			const batches = await ctx.db
				.query("files_trash_request_batches")
				.withIndex("by_step_updatedAt", (q) => q.eq("step", step).lte("updatedAt", now - RECOVER_AFTER_MS))
				.take(50);
			for (const batch of batches) {
				await ctx.db.patch("files_trash_request_batches", batch._id, {
					updatedAt: now,
					...(step === "uploading" && {
						stopping: true,
						errorMessage: "The selection upload expired. Select the requests again.",
					}),
				});
				await ctx.scheduler.runAfter(0, internal.files_trash_requests.advance, { batchId: batch._id });
			}
		}
		for (const status of ["waiting", "finished"] as const) {
			const requests = await ctx.db
				.query("files_trash_requests")
				.withIndex("by_status_expiresAt", (q) => q.eq("status", status).lte("expiresAt", now))
				.take(50);
			for (const request of requests) {
				const batch = request.batchId ? await ctx.db.get("files_trash_request_batches", request.batchId) : null;
				const activity = await ctx.db
					.query("users_last_active")
					.withIndex("by_user", (q) => q.eq("userId", request.userId))
					.first();
				const activeUntil = (activity?.lastActiveAt ?? 0) + files_DRAFT_IDLE_EXPIRY_MS;
				const membership = await organizations_db_get_membership(ctx, {
					userId: request.userId,
					membershipId: request.membershipId,
				});
				if (batch?.active || (membership && activeUntil > now))
					await ctx.db.patch("files_trash_requests", request._id, {
						expiresAt: batch?.active ? now + files_DRAFT_IDLE_EXPIRY_MS : activeUntil,
					});
				else await db_delete_request(ctx, request);
			}
		}
		const finished = await ctx.db
			.query("files_trash_request_batches")
			.withIndex("by_step_updatedAt", (q) => q.eq("step", "finished").lte("updatedAt", now - 7 * 24 * 60 * 60 * 1000))
			.take(50);
		for (const batch of finished) await ctx.db.delete("files_trash_request_batches", batch._id);
		return null;
	},
});

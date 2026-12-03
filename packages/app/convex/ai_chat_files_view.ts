// The chat view reads its live jobs and file outputs while it loads. Keep these reads out of
// ai_chat_files.ts: that module loads the Files editor, S3 and the browser runner. After a backend
// restart, the first call must load all of it, and that alone can pass the 1 s query limit.

import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { query } from "./_generated/server.js";
import app_convex_schema, { files_pending_target_validator } from "./schema.ts";
import { access_control_db_authorize_membership } from "./access_control.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { files_visible_db_create_reader } from "./files_visible_db.ts";
import { files_pending_nodes_db_resolve_read_target } from "./files_pending_nodes_db.ts";
import { convex_error } from "../server/convex-utils.ts";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";
import { should_never_happen } from "../shared/shared-utils.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). Do not keep request state in module-level values.
export const experimental_reuseContext = true;

// Live jobs per user and workspace, counted on the Activity rows.
export const ai_chat_files_BASH_JOB_LIVE_MAX_COUNT = 10;

export const ai_chat_files_bash_job_summary_validator = v.object({
	jobNumber: v.number(),
	status: app_convex_schema.tables.activities.validator.fields.status,
	shellName: v.string(),
	scriptPreview: v.string(),
	parentJobNumber: v.union(v.number(), v.null()),
	invocationId: v.id("ai_chat_bash_invocations"),
	startedAt: v.optional(v.number()),
	finishedAt: v.optional(v.number()),
});

/**
 * `jobs` lines come from the small Activity row, never from the invocation row (up to 700 KiB).
 */
export function ai_chat_files_job_summary(activity: Doc<"activities">) {
	const source = activity.source;
	if (source.kind !== "ai_chat_bash_job")
		throw should_never_happen("Job Activity has another source kind", { activityId: activity._id });
	return {
		jobNumber: source.jobNumber,
		status: activity.status,
		shellName: source.shellName,
		scriptPreview: source.scriptPreview,
		parentJobNumber: source.parentJobNumber,
		invocationId: source.id,
		startedAt: activity.startedAt,
		finishedAt: activity.finishedAt,
	};
}

/**
 * The caller's live jobs in one thread, for the chat's tool spinner and jobs
 * popover. Same read as the `live` select of `list_thread_jobs`, but through
 * the caller's own membership: a member sees only the jobs they started.
 */
export const list_live_thread_jobs = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		threadId: v.string(),
	},
	returns: v.array(ai_chat_files_bash_job_summary_validator),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) throw convex_error({ message: "Unauthenticated" });
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) return [];
		const threadId = ctx.db.normalizeId("ai_chat_threads", args.threadId);
		if (!threadId) return [];
		const thread = await ctx.db.get("ai_chat_threads", threadId);
		if (
			!thread ||
			thread.deletingAt !== undefined ||
			thread.copyingAt !== undefined ||
			thread.createdBy !== userAuth.id ||
			thread.organizationId !== membership.organizationId ||
			thread.workspaceId !== membership.workspaceId
		)
			return [];
		const authorized = await access_control_db_authorize_membership(ctx, {
			userAuth,
			membership,
			permission: null,
		});
		if (authorized._nay) return [];
		const live: Doc<"activities">[] = [];
		for (const status of ["queued", "running", "stopping"] as const) {
			live.push(
				...(await ctx.db
					.query("activities")
					.withIndex("by_user_workspace_source_kind_status", (q) =>
						q
							.eq("userId", userAuth.id)
							.eq("workspaceId", membership.workspaceId)
							.eq("source.kind", "ai_chat_bash_job")
							.eq("status", status),
					)
					.take(ai_chat_files_BASH_JOB_LIVE_MAX_COUNT + 1)),
			);
		}
		return live
			.filter(
				(activity) =>
					activity.organizationId === membership.organizationId &&
					activity.source.kind === "ai_chat_bash_job" &&
					activity.source.threadId === threadId,
			)
			.map(ai_chat_files_job_summary)
			.sort((a, b) => a.jobNumber - b.jobNumber);
	},
});

export const get_file_output_target = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		target: v.object({ kind: v.union(v.literal("saved"), v.literal("private")), id: v.string() }),
	},
	returns: v.union(
		v.object({
			target: files_pending_target_validator,
			path: v.string(),
			readiness: v.union(v.literal("preparing"), v.literal("ready")),
			organizationName: v.string(),
			workspaceName: v.string(),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) throw convex_error({ message: "Unauthenticated" });
		const current = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!current) return null;
		const user = (await ctx.db.get("users", userAuth.id))!;
		const personal = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_active_user_organization_workspace", (q) =>
				q
					.eq("active", true)
					.eq("userId", userAuth.id)
					.eq("organizationId", user.defaultOrganizationId!)
					.eq("workspaceId", user.defaultWorkspaceId!),
			)
			.first();
		let target: Doc<"files_pending_updates">["target"];
		if (args.target.kind === "saved") {
			const id = ctx.db.normalizeId("files_nodes", args.target.id);
			if (!id) return null;
			target = { kind: "saved", id };
		} else {
			const id = ctx.db.normalizeId("files_pending_nodes", args.target.id);
			if (!id) return null;
			target = { kind: "private", id };
		}
		// The target keeps its ID through Save. Try only these two authorized workspace scopes.
		for (const membership of personal && personal._id !== current._id ? [current, personal] : [current]) {
			const scope = {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				userId: userAuth.id,
			};
			const readTarget = await files_pending_nodes_db_resolve_read_target(ctx, { ...scope, target });
			if (!readTarget) continue;
			const reader = await files_visible_db_create_reader(ctx, { ...scope, readLimit: 2048 });
			const file = await reader.resolve(readTarget);
			if (!file || !(await reader.canRead(file.accessNode))) continue;
			const { entry } = file;
			if (entry.kind === "saved" && entry.node.archiveOperationId !== null) return null;
			const organization = (await ctx.db.get("organizations", membership.organizationId))!;
			const workspace = (await ctx.db.get("organizations_workspaces", membership.workspaceId))!;
			return {
				target: readTarget,
				path: entry.path,
				readiness: entry.pendingUpdate?.preparation ? ("preparing" as const) : ("ready" as const),
				organizationName: organization.name,
				workspaceName: workspace.name,
			};
		}
		return null;
	},
});

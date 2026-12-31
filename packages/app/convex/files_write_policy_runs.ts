// "Apply to contents" sets a folder's protection rule on every item inside it. A big folder does not
// fit in one mutation, so a background job walks the folder in path order, a few items per step.

import { v } from "convex/values";
import { Result } from "common/errors-as-values-utils.ts";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";
import { internalMutation, mutation } from "./functions.ts";
import {
	activities_db_delete,
	activities_db_finish,
	activities_db_require_by_source_id,
	activities_db_start,
	activities_get_result_status,
	activities_is_active,
} from "./activities_db.ts";
import { files_nodes_db_set_read_only } from "./files_nodes.ts";
import {
	files_nodes_db_authorize_read_only_management,
	files_nodes_db_require_read_only_management,
} from "./files_write_policy_db.ts";
import { type files_nodes_WriteContext } from "../server/files-write-policy.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import {
	organizations_membership_lifetimes_db_ensure,
	organizations_membership_lifetimes_db_get,
} from "./organizations_membership_lifetimes.ts";
import { rate_limiter_limit_by_key } from "./rate_limiter.ts";
import { v_result } from "../server/convex-utils.ts";
import { path_tree_prefix_upper_bound, server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";
import { should_never_happen } from "../shared/shared-utils.ts";
import { files_move_reservations_db_pause_worker } from "../server/files-move-reservations.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). No mutable module-level state allowed here.
export const experimental_reuseContext = true;

const STEP_MAX_ITEMS = 50;
const RUN_TIMEOUT_MS = 30 * 60 * 1000;

async function db_require_activity(ctx: QueryCtx | MutationCtx, runId: Id<"files_write_policy_runs">) {
	const activity = await activities_db_require_by_source_id(ctx, runId);
	if (!activity.progress || !activity.membershipId || activity.membershipLifetime === undefined) {
		const errorMessage = "Protection activity is missing progress or membership";
		const errorData = { runId, activityId: activity._id };
		console.error(errorMessage, errorData);
		throw should_never_happen(errorMessage, errorData);
	}
	return {
		...activity,
		progress: activity.progress,
		membershipId: activity.membershipId,
		membershipLifetime: activity.membershipLifetime,
	};
}

/**
 * Recheck the membership the job started with. A leave and re-join gives a new lifetime, so it stops
 * the job even though the person is a member again.
 */
async function db_get_run_membership(args: {
	ctx: QueryCtx | MutationCtx;
	run: Doc<"files_write_policy_runs">;
	activity: Awaited<ReturnType<typeof db_require_activity>>;
}) {
	const { ctx, run, activity } = args;

	const user = await ctx.db.get("users", run.userId);
	if (!user || user.deletedAt !== undefined) return null;

	const workspace = await ctx.db.get("organizations_workspaces", run.workspaceId);
	if (!workspace || workspace.organizationId !== run.organizationId || workspace.pluginDataPurgeStartedAt !== undefined)
		return null;

	const lifetime = await organizations_membership_lifetimes_db_get(ctx, {
		workspaceId: run.workspaceId,
		userId: run.userId,
	});
	if (
		!lifetime?.active ||
		lifetime.membershipId !== activity.membershipId ||
		lifetime.lifetime !== activity.membershipLifetime
	)
		return null;

	return await organizations_db_get_membership(ctx, { userId: run.userId, membershipId: activity.membershipId });
}

async function db_fail_run(args: {
	ctx: MutationCtx;
	run: Doc<"files_write_policy_runs">;
	errorMessage: string;
	now: number;
}) {
	const { ctx, run, errorMessage, now } = args;

	await activities_db_finish(ctx, { sourceId: run._id, status: "failed", errorMessage, errorCode: "failed", now });
}

/**
 * Finish the job at once. It has no worker to wait for, so it never stays in `stopping`.
 * Items already updated keep the new rule.
 */
export async function files_write_policy_runs_db_request_stop(
	ctx: MutationCtx,
	args: { runId: Id<"files_write_policy_runs">; reason: "user" | "timeout"; now: number },
) {
	await activities_db_finish(ctx, {
		sourceId: args.runId,
		status: args.reason === "timeout" ? "timed_out" : "canceled",
		errorMessage: args.reason === "timeout" ? "The protection update reached its time limit." : null,
		errorCode: args.reason === "timeout" ? "timed_out" : "canceled",
		now: args.now,
	});
}

export const start = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		nodeId: v.id("files_nodes"),
		targetReadOnly: v.boolean(),
	},
	returns: v_result({ _yay: v.object({ activityId: v.id("activities") }) }),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message } });
		}

		const authorized = await files_nodes_db_authorize_read_only_management(ctx, {
			userAuth,
			membershipId: args.membershipId,
			nodeId: args.nodeId,
		});
		if (authorized._nay) {
			return authorized;
		}
		const { membership, node: folder } = authorized._yay;
		if (folder.kind !== "folder") {
			return Result({ _nay: { message: "Only folders have contents to update." } });
		}

		// A data-only reset keeps the members while it deletes the workspace files. Start no job then.
		const workspace = await ctx.db.get("organizations_workspaces", membership.workspaceId);
		if (!workspace || workspace.pluginDataPurgeStartedAt !== undefined) {
			return Result({ _nay: { message: "Permission denied" } });
		}

		// One job per person and workspace. It bounds what one rate-limit token can start.
		for (const status of ["queued", "running"] as const) {
			const active = await ctx.db
				.query("activities")
				.withIndex("by_user_workspace_source_kind_status", (q) =>
					q
						.eq("userId", userAuth.id)
						.eq("workspaceId", membership.workspaceId)
						.eq("source.kind", "files_write_policy_run")
						.eq("status", status),
				)
				.first();
			if (active) {
				return Result({ _nay: { name: "busy", message: "Another protection update is still running." } });
			}
		}

		const now = Date.now();
		const runId = await ctx.db.insert("files_write_policy_runs", {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			userId: userAuth.id,
			folderId: folder._id,
			folderTreePath: folder.treePath,
			targetReadOnly: args.targetReadOnly,
			cursor: null,
		});
		// Keep targets empty. The Activity must not name the folder or anything inside it.
		const activityId = await activities_db_start(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			userId: userAuth.id,
			membershipId: membership._id,
			membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, membership),
			source: { kind: "files_write_policy_run", id: runId },
			title: args.targetReadOnly ? "Make folder contents Read-only" : "Clear Read-only from folder contents",
			targets: [],
			visibility: "requester",
			feedVisible: true,
			status: "queued",
			resultKind: "saved",
			progress: {
				unit: "items",
				discovered: 0,
				total: null,
				completed: 0,
				skipped: 0,
				failed: 0,
				blocked: 0,
				canceled: 0,
			},
			deadlineAt: now + RUN_TIMEOUT_MS,
			now,
		});
		await ctx.scheduler.runAfter(0, internal.files_write_policy_runs.advance, { runId });

		return Result({ _yay: { activityId } });
	},
});

export const advance = internalMutation({
	args: { runId: v.id("files_write_policy_runs") },
	returns: v.null(),
	handler: async (ctx, args) => {
		const run = await ctx.db.get("files_write_policy_runs", args.runId);
		if (!run) return null;

		// Stop and the deadline finish the Activity. A step scheduled before that does nothing.
		const activity = await db_require_activity(ctx, run._id);
		if (!activities_is_active(activity.status)) return null;
		const now = Date.now();
		if (activity.deadlineAt <= now) {
			await files_write_policy_runs_db_request_stop(ctx, { runId: run._id, reason: "timeout", now });
			return null;
		}

		// Check again every step. Items updated before a failed check keep the new rule.
		const membership = await db_get_run_membership({ ctx, run, activity });
		if (!membership) {
			await db_fail_run({ ctx, run, errorMessage: "You can no longer change this folder's protection.", now });
			return null;
		}
		const folder = await ctx.db.get("files_nodes", run.folderId);
		if (!folder || folder.archiveOperationId !== null || folder.treePath !== run.folderTreePath) {
			await db_fail_run({
				ctx,
				run,
				errorMessage: "The folder moved or went to Trash during the update. Run it again.",
				now,
			});
			return null;
		}
		const writeContext: files_nodes_WriteContext = {
			subject: { kind: "user", userId: run.userId, plugin: null },
			actorUserId: run.userId,
			resourceScope: { kind: "workspace" },
			force: false,
		};
		const folderManaged = await files_nodes_db_require_read_only_management(ctx, {
			organizationId: run.organizationId,
			workspaceId: run.workspaceId,
			writeContext,
			target: { kind: "node", node: folder },
		});
		if (folderManaged._nay) {
			await db_fail_run({ ctx, run, errorMessage: "You can no longer change this folder's protection.", now });
			return null;
		}
		// The walk skips nodes that a Move holds. Wait while any Move holds the workspace, so no held node
		// inside the folder misses the new rule.
		if (
			await files_move_reservations_db_pause_worker(ctx, {
				worker: { kind: "write_policy", id: run._id },
				check: { wholeWorkspace: run },
			})
		)
			return null;

		if (activity.status === "queued") {
			await ctx.db.patch("activities", activity._id, {
				status: "running",
				startedAt: now,
				deadlineAt: now + RUN_TIMEOUT_MS,
				updatedAt: now,
			});
		}

		// Active nodes inside the folder, in path order. Archived items keep their rules.
		const page = await ctx.db
			.query("files_nodes")
			.withIndex("by_organization_workspace_archiveOperation_treePath", (q) =>
				q
					.eq("organizationId", run.organizationId)
					.eq("workspaceId", run.workspaceId)
					.eq("moveCohortId", undefined)
					.eq("archiveOperationId", null)
					.gt("treePath", run.cursor ?? run.folderTreePath)
					.lt("treePath", path_tree_prefix_upper_bound(run.folderTreePath)),
			)
			.take(STEP_MAX_ITEMS);

		const progress = { ...activity.progress };
		for (const node of page) {
			// The folder check above also covers every item inside. A private space is always a top folder,
			// so an item has the same space as the folder it is in.
			//
			// A Move, a move to Trash and a restore change paths too. No new folder or Move takes a path
			// that still has active items from an older folder, so this range holds no item of another space.
			const changed = await files_nodes_db_set_read_only(ctx, {
				node,
				writeContext,
				readOnly: run.targetReadOnly,
			});
			if (changed._nay) {
				const errorMessage = "An item inside the folder refused its new protection";
				const errorData = { runId: run._id, nodeId: node._id, error: changed._nay };
				console.error(errorMessage, errorData);
				throw should_never_happen(errorMessage, errorData);
			}
			if (node.readOnly === run.targetReadOnly) progress.skipped += 1;
			else progress.completed += 1;
			progress.discovered += 1;
		}

		if (page.length < STEP_MAX_ITEMS) {
			await ctx.db.patch("activities", activity._id, { progress: { ...progress, total: progress.discovered } });
			await activities_db_finish(ctx, {
				sourceId: run._id,
				status: activities_get_result_status(progress),
				errorMessage: null,
				now,
			});
			return null;
		}

		await ctx.db.patch("files_write_policy_runs", run._id, { cursor: page.at(-1)!.treePath });
		await ctx.db.patch("activities", activity._id, {
			progress,
			deadlineAt: now + RUN_TIMEOUT_MS,
			updatedAt: now,
		});
		await ctx.scheduler.runAfter(0, internal.files_write_policy_runs.advance, args);
		return null;
	},
});

/**
 * Deletion callers drain this before deleting memberships and files. History cleanup calls it too.
 */
export async function files_write_policy_runs_db_delete_run_batch(
	ctx: MutationCtx,
	args: { runId: Id<"files_write_policy_runs"> },
) {
	const run = await ctx.db.get("files_write_policy_runs", args.runId);
	if (!run) return { done: true, deletedCount: 0 };

	// Stop first, so a step that is already scheduled writes nothing.
	await files_write_policy_runs_db_request_stop(ctx, { runId: run._id, reason: "user", now: Date.now() });
	const activity = await activities_db_require_by_source_id(ctx, run._id);
	const deletedActivity = await activities_db_delete(ctx, activity._id);
	if (!deletedActivity.done) return deletedActivity;

	await ctx.db.delete("files_write_policy_runs", run._id);
	return { done: true, deletedCount: deletedActivity.deletedCount + 1 };
}

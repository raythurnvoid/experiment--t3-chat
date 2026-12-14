// Show the status of a Copy, Move or Rename run: the run view with its conflicts, its items, whether a
// Move request was accepted, and the agent's view of the job. The Files page reads these while it is open.
// Starting, running and stopping a run stay in files_transfer.ts, because they need its heavy imports.
//
// Keep the imports of this module small. On a cold call Convex loads every file that this module imports,
// even the unused ones. files_transfer.ts imports the shared run helpers below from here, never the other way.

import { v } from "convex/values";
import { doc } from "convex-helpers/validators";
import { paginationOptsValidator, paginationResultValidator, type RegisteredQuery } from "convex/server";
import { Result } from "common/errors-as-values-utils.ts";
import type { Doc, Id } from "./_generated/dataModel.js";
import { internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { activities_db_require_by_source_id, activities_get_controls, activities_is_active } from "./activities_db.ts";
import { ai_chat_files_db_get_door_membership } from "./ai_chat_files_db.ts";
import { access_control_db_authorize_membership } from "./access_control.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { organizations_membership_lifetimes_db_get } from "./organizations_membership_lifetimes.ts";
import app_convex_schema, {
	files_pending_target_validator,
	files_transfer_source_version_validator,
} from "./schema.ts";
import { files_visible_db_create_reader } from "./files_visible_db.ts";
import { files_saved_placement_db_get_node } from "../server/files-saved-placement.ts";
import { server_convex_get_user_fallback_to_anonymous, should_never_happen } from "../server/server-utils.ts";
import { convex_error } from "../server/convex-utils.ts";
import type { files_PendingTarget, files_VisibleEntry } from "../shared/files.ts";
import { files_type_query_db_get_readiness } from "../server/files-type-query.ts";
import { files_transfer_status_MAX_SELECTED_NODES } from "../server/files-transfer-status.ts";

// Reuse the loaded module between calls. Keep request state inside each query.
export const experimental_reuseContext = true;

export async function files_transfer_status_db_require_activity(
	ctx: QueryCtx | MutationCtx,
	runId: Id<"files_transfer_runs">,
) {
	const activity = await activities_db_require_by_source_id(ctx, runId);
	if (!activity.progress || !activity.membershipId || activity.membershipLifetime === undefined) {
		const errorMessage = "Transfer activity is missing progress or membership";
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

export async function files_transfer_status_db_get_current_activity(
	ctx: QueryCtx | MutationCtx,
	args: { userId: Id<"users">; workspaceId: Id<"organizations_workspaces"> },
	readyRenamesOnly = false,
) {
	// A Rename waiting for a conflict answer gives way until its pins are checked again.
	// It also does not block new Copy or Move starts. Its Activity card still opens it.
	const statuses = readyRenamesOnly
		? (["running", "stopping", "queued"] as const)
		: (["queued", "running", "awaiting_input", "stopping"] as const);
	for (const isRename of readyRenamesOnly ? [true] : [false, true]) {
		for (const status of statuses) {
			if (isRename && status === "awaiting_input") continue;
			const query = ctx.db
				.query("activities")
				.withIndex("by_user_workspace_source_kind_isRename_status", (q) =>
					q
						.eq("userId", args.userId)
						.eq("workspaceId", args.workspaceId)
						.eq("source.kind", "files_transfer_run")
						.eq("source.isRename", isRename)
						.eq("status", status),
				);
			const activity = isRename ? await query.first() : await query.unique();
			if (activity) return activity;
		}
	}
	return null;
}

export async function files_transfer_status_db_get_owned_run(
	ctx: QueryCtx | MutationCtx,
	args: { membershipId: Id<"organizations_workspaces_users">; runId: Id<"files_transfer_runs"> },
) {
	const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
	if (!userAuth) return Result({ _nay: { message: "Unauthenticated" } });

	const membership = await organizations_db_get_membership(ctx, {
		userId: userAuth.id,
		membershipId: args.membershipId,
	});
	if (!membership) return Result({ _nay: { message: "Unauthorized" } });
	const authorized = await access_control_db_authorize_membership(ctx, { userAuth, membership, permission: null });
	if (authorized._nay) return authorized;

	const run = await ctx.db.get("files_transfer_runs", args.runId);
	if (
		!run ||
		run.userId !== userAuth.id ||
		run.organizationId !== membership.organizationId ||
		run.workspaceId !== membership.workspaceId
	) {
		return Result({ _nay: { message: "Not found" } });
	}
	return Result({ _yay: { run, membership } });
}

export async function files_transfer_status_db_get_entry(args: {
	ctx: QueryCtx | MutationCtx;
	run: Pick<Doc<"files_transfer_runs">, "organizationId" | "workspaceId" | "userId" | "sourceView">;
	target: files_PendingTarget;
	reader: Awaited<ReturnType<typeof files_visible_db_create_reader>>;
}): Promise<files_VisibleEntry | null> {
	const { ctx, run, target, reader } = args;

	if (run.sourceView === "draft") return await reader.resolveTarget(target);
	if (target.kind !== "saved") return null;
	const node = await files_saved_placement_db_get_node(ctx.db, target.id);
	if (
		!node ||
		node.organizationId !== run.organizationId ||
		node.workspaceId !== run.workspaceId ||
		node.archiveOperationId !== null ||
		!(await reader.canRead(node))
	)
		return null;
	return { kind: "saved", node, pendingUpdate: null, path: node.path };
}

const run_view_validator = v.object({
	_id: v.id("files_transfer_runs"),
	kind: doc(app_convex_schema, "files_transfer_runs").fields.kind,
	publication: doc(app_convex_schema, "files_transfer_runs").fields.publication,
	step: doc(app_convex_schema, "files_transfer_runs").fields.step,
	revision: v.number(),
	activity: doc(app_convex_schema, "activities"),
	controls: v.object({ canStop: v.boolean(), canRetry: v.boolean(), canDismiss: v.boolean() }),
	conflicts: v.array(
		v.object({
			itemId: v.id("files_transfer_items"),
			sourceName: v.union(v.string(), v.null()),
			sourcePath: v.union(v.string(), v.null()),
			targetName: v.union(v.string(), v.null()),
			kind: v.union(v.literal("name_conflict"), v.literal("source_changed"), v.literal("destination_changed")),
		}),
	),
	movedNodeIds: v.array(v.id("files_nodes")),
});

async function db_get_run_view(args: {
	ctx: QueryCtx;
	run: Doc<"files_transfer_runs">;
	membership: Doc<"organizations_workspaces_users">;
}) {
	const { ctx, run, membership } = args;

	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	const conflicts = await ctx.db
		.query("files_transfer_items")
		.withIndex("by_run_state_order", (q) => q.eq("runId", run._id).eq("state", "conflict"))
		.take(files_transfer_status_MAX_SELECTED_NODES);

	const movedItems =
		run.kind === "move"
			? await ctx.db
					.query("files_transfer_items")
					.withIndex("by_run_state_order", (q) => q.eq("runId", run._id).eq("state", "completed"))
					.take(files_transfer_status_MAX_SELECTED_NODES)
			: [];

	return {
		_id: run._id,
		kind: run.kind,
		publication: run.publication,
		step: run.step,
		revision: run.revision,
		activity,
		controls: activities_get_controls(activity, membership.userId),
		conflicts: conflicts.map((item) => ({
			itemId: item._id,
			sourceName: item.sourceName,
			sourcePath: item.sourcePath,
			targetName: item.sourceName,
			kind: item.conflictKind ?? ("source_changed" as const),
		})),
		movedNodeIds: movedItems.flatMap((item) => (item.outputTarget?.kind === "saved" ? [item.outputTarget.id] : [])),
	};
}

export const get = query({
	args: { membershipId: v.id("organizations_workspaces_users"), runId: v.id("files_transfer_runs") },
	returns: v.union(run_view_validator, v.null()),
	handler: async (ctx, args) => {
		const owned = await files_transfer_status_db_get_owned_run(ctx, args);
		if (owned._nay) {
			if (owned._nay.message === "Unauthenticated") throw convex_error({ message: "Unauthenticated" });
			return null;
		}
		return await db_get_run_view({ ctx, run: owned._yay.run, membership: owned._yay.membership });
	},
});

export const get_activity_for_agent = internalQuery({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		threadId: v.id("ai_chat_threads"),
		activityId: v.string(),
	},
	returns: v.union(
		v.null(),
		v.object({
			activityId: v.id("activities"),
			/**
			 * A Move or Copy, or a Trash job: "archive" (Move to Trash), "restore", or "purge" (Delete permanently).
			 */
			kind: v.union(
				v.literal("copy"),
				v.literal("move"),
				v.literal("rename"),
				v.literal("archive"),
				v.literal("restore"),
				v.literal("purge"),
			),
			status: doc(app_convex_schema, "activities").fields.status,
			resultKind: v.union(v.literal("ready_for_review"), v.literal("saved")),
			progress: doc(app_convex_schema, "activities").fields.progress,
			phase: v.string(),
			nextAction: v.union(v.string(), v.null()),
			paths: v.object({
				state: v.union(v.literal("ready"), v.literal("updating"), v.literal("unavailable")),
				scope: v.literal("workspace"),
				checkedAt: v.number(),
			}),
		}),
	),
	handler: async (ctx, args) => {
		const membership = await ai_chat_files_db_get_door_membership(ctx, args);
		if (membership._nay) return null;
		const activityId = ctx.db.normalizeId("activities", args.activityId);
		const activity = activityId ? await ctx.db.get("activities", activityId) : null;
		// The agent's `trash ls` names the Activity of the user's own running Trash job.
		if (
			activity?.source.kind === "files_archive_run" &&
			activity.userId === args.userId &&
			activity.organizationId === args.organizationId &&
			activity.workspaceId === args.workspaceId
		) {
			const active = activities_is_active(activity.status);
			return {
				activityId: activity._id,
				kind: activity.source.archiveKind,
				status: activity.status,
				resultKind: "saved" as const,
				progress: activity.progress,
				phase: activity.status === "awaiting_input" ? "waiting for input" : active ? "applying" : "finished",
				// A restore started in the app asks the person at each name clash.
				nextAction: activity.status === "awaiting_input" ? "Open Files to resolve this job." : null,
				paths: {
					...(await files_type_query_db_get_readiness(ctx.db, activity)),
					scope: "workspace" as const,
					checkedAt: Date.now(),
				},
			};
		}
		if (
			!activity ||
			activity.source.kind !== "files_transfer_run" ||
			activity.userId !== args.userId ||
			activity.organizationId !== args.organizationId ||
			activity.workspaceId !== args.workspaceId
		)
			return null;
		const run = await ctx.db.get("files_transfer_runs", activity.source.id);
		if (!run) {
			const errorMessage = "Transfer Activity points to a missing run";
			const errorData = { activityId: activity._id, runId: activity.source.id };
			console.error(errorMessage, errorData);
			throw should_never_happen(errorMessage, errorData);
		}
		if (
			run.userId !== args.userId ||
			run.organizationId !== args.organizationId ||
			run.workspaceId !== args.workspaceId
		)
			return null;
		const checkedActivity = await files_transfer_status_db_require_activity(ctx, run._id);
		const destinationMembership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_user_organization_workspace_active", (q) =>
				q
					.eq("userId", args.userId)
					.eq("organizationId", run.destinationScope.organizationId)
					.eq("workspaceId", run.destinationScope.workspaceId)
					.eq("active", true),
			)
			.first();
		// The path readiness says nothing about any node, so an active member (a guest too) may see it.
		const destinationAccess = destinationMembership
			? await access_control_db_authorize_membership(ctx, {
					userAuth: { id: args.userId },
					membership: destinationMembership,
					permission: null,
				})
			: null;
		const paths = destinationAccess?._yay
			? await files_type_query_db_get_readiness(ctx.db, run.destinationScope)
			: { state: "unavailable" as const };
		let phase: string = activities_is_active(activity.status)
			? {
					uploading: "preparing input",
					select: "reading selection",
					normalize: "checking selection",
					discover: "reading source items",
					plan: "planning",
					reserve: "reserving names",
					apply: "applying",
					retry: "preparing retry",
				}[run.step]
			: "finished";
		let nextAction: string | null = null;
		if (activity.status === "awaiting_input") {
			phase = "waiting for input";
			nextAction = "Open Files to resolve this transfer.";
		} else if (activity.errorCode === "waiting_for_move" && activities_is_active(activity.status)) {
			phase = "waiting for another Move in this workspace";
		} else if (activity.errorCode === "waiting_for_index" && activities_is_active(activity.status)) {
			phase = "waiting for search indexing in this workspace";
		}
		if (run.kind === "move" && run.publication === "saved") {
			const slot = await ctx.db
				.query("files_move_workspace_slots")
				.withIndex("by_workspace", (q) =>
					q
						.eq("organizationId", run.destinationScope.organizationId)
						.eq("workspaceId", run.destinationScope.workspaceId),
				)
				.unique();
			const cohort = slot?.cohortId ? await ctx.db.get("files_move_cohorts", slot.cohortId) : null;
			// Another Move may now own the workspace slot. Its phase is not this run's phase.
			if (cohort?.origin.kind === "transfer" && cohort.origin.runId === run._id && cohort.phase !== "complete") {
				phase =
					cohort.publishedAt !== null
						? "current group saved; cleanup running"
						: cohort.phase === "aborting"
							? "cleaning up an unpublished group"
							: "preparing saved move";
			} else if (run.repairOpId && (await ctx.db.get("files_subtree_ops", run.repairOpId))) {
				phase = "saved move cleanup running";
			}
		}
		if (activity.errorCode === "move_repair_stuck" && activities_is_active(activity.status)) {
			phase = "current group saved; cleanup needs help";
			nextAction = "Open Files and choose Try again now.";
		} else if (!activities_is_active(activity.status)) {
			nextAction =
				run.publication === "proposal" && checkedActivity.progress.completed > 0
					? "Review the pending changes in Files to save them."
					: activity.status === "succeeded"
						? null
						: "Open Files to inspect this transfer.";
		}
		return {
			activityId: activity._id,
			kind: run.rename ? ("rename" as const) : run.kind,
			status: activity.status,
			resultKind: run.publication === "proposal" ? ("ready_for_review" as const) : ("saved" as const),
			progress: checkedActivity.progress,
			phase,
			nextAction,
			paths: { ...paths, scope: "workspace" as const, checkedAt: Date.now() },
		};
	},
});

export type files_transfer_status_get_activity_for_agent_Result =
	typeof get_activity_for_agent extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

export const get_move_acceptance = query({
	args: { membershipId: v.id("organizations_workspaces_users"), requestId: v.string() },
	returns: v.union(
		v.object({
			runId: v.id("files_transfer_runs"),
			step: doc(app_convex_schema, "files_transfer_runs").fields.step,
			isFinished: v.boolean(),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) throw convex_error({ message: "Unauthenticated" });
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) return null;
		const run = await ctx.db
			.query("files_transfer_runs")
			.withIndex("by_user_workspace_request", (q) =>
				q.eq("userId", userAuth.id).eq("workspaceId", membership.workspaceId).eq("requestId", args.requestId),
			)
			.unique();
		if (!run || run.kind !== "move" || run.organizationId !== membership.organizationId) return null;
		const activity = await files_transfer_status_db_require_activity(ctx, run._id);
		const isFinished = activity.finishedAt !== undefined;
		// A finished run can retire old browser input after a reinvite. Live input keeps its lifetime fence.
		if (!isFinished) {
			const lifetime = await organizations_membership_lifetimes_db_get(ctx, {
				workspaceId: run.workspaceId,
				userId: run.userId,
			});
			if (
				!lifetime?.active ||
				membership._id !== activity.membershipId ||
				lifetime.membershipId !== activity.membershipId ||
				lifetime.lifetime !== activity.membershipLifetime
			)
				return null;
		}
		return { runId: run._id, step: run.step, isFinished };
	},
});

export const list_current = query({
	args: { membershipId: v.id("organizations_workspaces_users") },
	returns: v.array(run_view_validator),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) throw convex_error({ message: "Unauthenticated" });
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) return [];
		const authorized = await access_control_db_authorize_membership(ctx, { userAuth, membership, permission: null });
		if (authorized._nay) {
			if (authorized._nay.message === "Unauthenticated") throw convex_error({ message: "Unauthenticated" });
			return [];
		}

		const activity = await files_transfer_status_db_get_current_activity(ctx, {
			userId: userAuth.id,
			workspaceId: membership.workspaceId,
		});
		if (!activity || activity.source.kind !== "files_transfer_run") return [];
		const run = await ctx.db.get("files_transfer_runs", activity.source.id);
		return run ? [await db_get_run_view({ ctx, run, membership })] : [];
	},
});

const item_view_target_validator = v.object({
	target: files_pending_target_validator,
	path: v.string(),
	name: v.string(),
});

const item_view_validator = v.object({
	itemId: v.id("files_transfer_items"),
	state: doc(app_convex_schema, "files_transfer_items").fields.state,
	kind: doc(app_convex_schema, "files_transfer_items").fields.kind,
	outcome: doc(app_convex_schema, "files_transfer_items").fields.outcome,
	movedNodeId: v.union(v.id("files_nodes"), v.null()),
	source: v.union(item_view_target_validator, v.null()),
	output: v.union(item_view_target_validator, v.null()),
	// Why this is separate from `conflict`: two sources in one paste can claim the same new name
	// while nothing occupies it yet. Then the item is a name conflict with no destination doc, so
	// `conflict` below is null. The caller still has to offer Keep both and Skip, so it reads the
	// kind from here and uses `conflict` only for Replace and Merge, which need a doc to act on.
	conflictKind: doc(app_convex_schema, "files_transfer_items").fields.conflictKind,
	conflict: v.union(
		v.object({
			kind: doc(app_convex_schema, "files_transfer_items").fields.conflictKind,
			target: files_pending_target_validator,
			version: v.union(files_transfer_source_version_validator, v.null()),
			path: v.string(),
		}),
		v.null(),
	),
	errorMessage: v.union(v.string(), v.null()),
	// The recorded path of a child that Copy could list but could not open.
	lockedPath: v.union(v.string(), v.null()),
});

export const list_items = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		runId: v.id("files_transfer_runs"),
		state: v.optional(doc(app_convex_schema, "files_transfer_items").fields.state),
		paginationOpts: paginationOptsValidator,
	},
	returns: v.union(paginationResultValidator(item_view_validator), v.null()),
	handler: async (ctx, args) => {
		const owned = await files_transfer_status_db_get_owned_run(ctx, args);
		if (owned._nay) {
			if (owned._nay.message === "Unauthenticated") throw convex_error({ message: "Unauthenticated" });
			return null;
		}
		const { run } = owned._yay;
		const items = await (
			args.state === undefined
				? ctx.db.query("files_transfer_items").withIndex("by_run_order", (q) => q.eq("runId", run._id))
				: ctx.db
						.query("files_transfer_items")
						.withIndex("by_run_state_order", (q) => q.eq("runId", run._id).eq("state", args.state!))
		).paginate({ ...args.paginationOpts, numItems: Math.max(1, Math.min(50, args.paginationOpts.numItems)) });
		// Results are history. Only a pending conflict needs a current target for Replace.
		const reader = items.page.some((item) => item.state === "conflict" && item.conflictTarget)
			? await files_visible_db_create_reader(ctx, { ...run, ...run.destinationScope })
			: null;
		const page = [];
		for (const item of items.page) {
			const conflict =
				reader && item.state === "conflict" && item.conflictTarget
					? await reader.resolveTarget(item.conflictTarget)
					: null;
			page.push({
				itemId: item._id,
				state: item.state,
				kind: item.kind,
				outcome: item.outcome,
				movedNodeId:
					run.kind === "move" && item.state === "completed" && item.outputTarget?.kind === "saved"
						? item.outputTarget.id
						: null,
				source:
					item.skipReason === "permission_denied"
						? null
						: { target: item.source, path: item.sourcePath, name: item.sourceName },
				output:
					item.outputTarget && item.outputPath !== null && item.outputName !== null
						? { target: item.outputTarget, path: item.outputPath, name: item.outputName }
						: null,
				conflictKind: item.conflictKind,
				conflict:
					conflict && item.conflictTarget
						? {
								kind: item.conflictKind,
								target: item.conflictTarget,
								version: item.conflictVersion,
								path: conflict.path,
							}
						: null,
				errorMessage: item.errorMessage,
				lockedPath: item.skipReason === "permission_denied" ? item.sourcePath : null,
			});
		}
		return { ...items, page };
	},
});

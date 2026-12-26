import { vOnCompleteArgs, vWorkId, Workpool, type WorkId } from "@convex-dev/workpool";
import { compareValues, v } from "convex/values";
import { doc } from "convex-helpers/validators";
import { Result } from "common/errors-as-values-utils.ts";
import { components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { internalMutation, mutation } from "./functions.ts";
import { text_head } from "../shared/shared-utils.ts";
import {
	files_transfer_status_db_require_activity,
	files_transfer_status_db_get_current_activity,
	files_transfer_status_db_get_owned_run,
	files_transfer_status_db_get_entry,
} from "./files_transfer_status.ts";
import { access_control_db_authorize_membership } from "./access_control.ts";
import {
	activities_db_delete,
	activities_db_finish,
	activities_db_start,
	activities_get_controls,
	activities_get_result_status,
	activities_is_active,
} from "./activities_db.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import {
	ai_chat_files_db_check_copy_admission,
	ai_chat_files_db_check_copy_sources,
	ai_chat_files_db_get_bash_transfer,
	ai_chat_files_db_link_bash_transfer,
	ai_chat_files_db_link_copy_admission,
	ai_chat_files_db_seal_copy_admission,
} from "./ai_chat_files_db.ts";
import { ai_chat_workspaces_db_resolve } from "./ai_chat_workspaces.ts";
import {
	organizations_membership_lifetimes_db_ensure,
	organizations_membership_lifetimes_db_get,
} from "./organizations_membership_lifetimes.ts";
import app_convex_schema, {
	files_pending_parent_validator,
	files_pending_target_validator,
	files_transfer_source_version_validator,
} from "./schema.ts";
import { files_nodes_db_create_node_recursively_at_path } from "./files_nodes_create_db.ts";
import {
	files_nodes_db_copied_from_read_only_fields,
	files_write_policy_db_has_write_context_permission,
} from "./files_write_policy_db.ts";
import { files_nodes_db_get_content_version } from "./files_nodes_db.ts";
import {
	files_nodes_db_require_user_writable,
	files_nodes_db_require_writable,
	files_nodes_db_require_writable_or_matching_decision,
	type files_nodes_WriteContext,
} from "../server/files-write-policy.ts";
import { files_visible_db_create_reader } from "./files_visible_db.ts";
import {
	files_move_cohorts_db_begin_transfer_item,
	files_move_cohorts_db_request_stop,
	files_move_cohorts_db_schedule,
} from "./files_move_cohorts.ts";
import { files_pending_overlay_list, files_pending_overlay_db_can_join_step } from "../server/files-pending-overlay.ts";
import { files_move_reservations_db_check } from "../server/files-move-reservations.ts";
import { files_index_db_queue_moved, files_index_db_release_ticket } from "../server/files-index.ts";
import {
	files_saved_placement_db_get_node,
	files_saved_placement_db_get_slot,
	files_saved_placement_db_get_view,
} from "../server/files-saved-placement.ts";
import { files_pending_nodes_db_create, files_pending_nodes_db_discard } from "./files_pending_nodes.ts";
import { files_pending_nodes_db_resolve_saved_parent } from "./files_pending_nodes_db.ts";
import {
	files_pending_holds_db_acquire,
	files_pending_holds_db_finish,
	files_pending_holds_db_release_producer_batch,
} from "./files_pending_holds.ts";
import { files_db_patch_pending_update, files_db_get_pending_update } from "../server/files.ts";
import type { upsert_file_pending_move_in_db_Result } from "./files_pending_updates.ts";
import { files_metadata_db_read_entries, files_metadata_db_replace_pending } from "./files_metadata.ts";
import { files_metadata_maps_db_read, files_metadata_maps_db_write } from "../server/files-metadata-maps.ts";
import { files_transfer_status_MAX_SELECTED_NODES } from "../server/files-transfer-status.ts";
import { files_stored_uploads_db_admit } from "./files_stored_uploads.ts";
import {
	files_nodes_content_db_discard_transfer_file_attempt,
	files_nodes_content_db_discard_transfer_file_capture,
} from "./files_transfer_assets_db.ts";
import {
	public_api_credentials_db_get_write_context,
	public_api_credentials_db_is_live,
} from "./public_api_credentials_db.ts";
import { rate_limiter_limit_by_key } from "./rate_limiter.ts";
import {
	files_subtree_ops_db_delete,
	files_subtree_ops_db_find_blocker,
	files_subtree_ops_db_find_repair,
	files_subtree_ops_db_insert,
	files_subtree_ops_db_recover,
	files_subtree_ops_RECOVER_AFTER_MS,
} from "./files_subtree_ops_db.ts";
import {
	path_extract_segments_from,
	path_join,
	server_convex_get_user_fallback_to_anonymous,
	should_never_happen,
} from "../server/server-utils.ts";
import { convex_error, v_result } from "../server/convex-utils.ts";
import { crypto_sha256_hex } from "../server/crypto-utils.ts";
import {
	files_normalize_file_rename_name,
	files_normalize_name,
	files_normalize_special_node_path,
	files_ROOT_ID,
	files_TRANSFER_SELECTION_PAGE_SIZE,
	type files_PendingParent,
	type files_PendingTarget,
	type files_VisibleEntry,
	files_check_name_and_path_length,
	files_NAME_MAX_LENGTH,
	files_MOVE_WAIT_CODE,
	files_INDEX_WAIT_CODE,
} from "../shared/files.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). No mutable module-level state allowed here.
export const experimental_reuseContext = true;
const DISCOVERY_PAGE_SIZE = 50;
const MAX_NAME_ATTEMPTS = 100;
const MAX_NAME_LOOKUPS_PER_BATCH = 200;
const MAX_IN_FLIGHT = 2;
const MAX_ATTEMPTS = 3;
const ATTEMPT_TIMEOUT_MS = 10 * 60 * 1000;
const RUN_TIMEOUT_MS = 30 * 60 * 1000;
const CHOICE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const STOP_BATCH_SIZE = 50;

const files_transfer_workpool = new Workpool(components.files_transfer_workpool, {
	maxParallelism: MAX_IN_FLIGHT,
	retryActionsByDefault: false,
});

/**
 * Recheck the chat and both captured memberships before any transfer work. Also return the write
 * context the job acts as: the person, or the service account of its API key.
 */
async function db_get_run_memberships(args: {
	ctx: QueryCtx | MutationCtx;
	run: Doc<"files_transfer_runs">;
	activity: Awaited<ReturnType<typeof files_transfer_status_db_require_activity>>;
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
	const membership = await organizations_db_get_membership(ctx, {
		userId: run.userId,
		membershipId: activity.membershipId,
	});
	if (!membership) return null;
	if (run.origin.kind === "agent") {
		const thread = await ctx.db.get("ai_chat_threads", run.origin.threadId);
		if (
			!thread ||
			thread.deletingAt !== undefined ||
			thread.copyingAt !== undefined ||
			thread.archived ||
			thread.createdBy !== run.userId ||
			thread.organizationId !== run.organizationId ||
			thread.workspaceId !== run.workspaceId
		)
			return null;
		// An active member is enough, so a guest's agent can copy and move. Each item checks read on its
		// source and write on its destination.
		const authorized = await access_control_db_authorize_membership(ctx, {
			userAuth: { id: run.userId },
			membership,
			permission: null,
		});
		if (authorized._nay) return null;
	}
	// A job an API key started stops at its next step once the key is revoked or loses a scope it
	// needs, or its service account is revoked, like a lost membership. A copy reads its sources, so it also needs read and download.
	if (
		run.origin.kind === "api" &&
		!(await public_api_credentials_db_is_live(ctx, {
			credentialId: run.origin.credentialId,
			userId: run.userId,
			workspaceId: run.workspaceId,
			scopes: [
				"files:write",
				...(run.kind === "copy" ? (["files:read", "files:download"] as const) : []),
				...(run.force ? (["files:read-only"] as const) : []),
			],
		}))
	)
		return null;

	// This guard does not write. Equal scopes can share its actor docs.
	const memberships = await Promise.all(
		[run.sourceScope, run.destinationScope].map(async (scope) => {
			const currentLifetime =
				scope.workspaceId === run.workspaceId
					? lifetime
					: await organizations_membership_lifetimes_db_get(ctx, {
							workspaceId: scope.workspaceId,
							userId: run.userId,
						});
			if (
				!currentLifetime?.active ||
				currentLifetime.membershipId !== scope.membershipId ||
				currentLifetime.lifetime !== scope.membershipLifetime
			)
				return null;
			const current =
				scope.membershipId === activity.membershipId
					? membership
					: await organizations_db_get_membership(ctx, {
							userId: run.userId,
							membershipId: scope.membershipId,
						});
			if (!current || current.organizationId !== scope.organizationId || current.workspaceId !== scope.workspaceId)
				return null;
			const currentWorkspace =
				scope.workspaceId === run.workspaceId
					? workspace
					: await ctx.db.get("organizations_workspaces", scope.workspaceId);
			return currentWorkspace && currentWorkspace.pluginDataPurgeStartedAt === undefined ? current : null;
		}),
	);
	const [source, destination] = memberships;
	if (!source || !destination) return null;
	const writeContext = await public_api_credentials_db_get_write_context(ctx, {
		credentialId: run.origin.kind === "api" ? run.origin.credentialId : null,
		userId: run.userId,
		force: run.force,
	});
	return { source, destination, writeContext };
}

export async function files_transfer_db_get_job_copy(
	ctx: QueryCtx | MutationCtx,
	args: { runId: Id<"files_transfer_runs">; invocationId: Id<"ai_chat_bash_invocations">; commandNumber: number },
) {
	const [run, invocation] = await Promise.all([
		ctx.db.get("files_transfer_runs", args.runId),
		ctx.db.get("ai_chat_bash_invocations", args.invocationId),
	]);
	const copy = invocation?.job?.copy;
	if (
		!run ||
		!invocation ||
		invocation.status !== "running" ||
		!copy ||
		copy.phase === "admitting" ||
		copy.runId !== run._id ||
		copy.commandNumber !== args.commandNumber ||
		run.kind !== (copy.command === "mv" ? "move" : "copy") ||
		run.publication !== "proposal" ||
		run.bashJob?.invocationId !== invocation._id ||
		run.bashJob.commandNumber !== args.commandNumber ||
		run.userId !== invocation.userId ||
		run.organizationId !== invocation.organizationId ||
		run.workspaceId !== invocation.workspaceId ||
		run.origin.kind !== "agent" ||
		run.origin.threadId !== invocation.threadId
	)
		return Result({ _nay: { name: "stale_job", message: "This Copy is no longer attached to the command." } });
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	if (
		activity.membershipId !== invocation.membershipId ||
		activity.membershipLifetime !== invocation.membershipLifetime ||
		!(await db_get_run_memberships({ ctx, run, activity }))
	)
		return Result({ _nay: { name: "permission_denied", message: "This Copy is no longer available." } });
	// A finished Copy still needs the original access checks before shell continuation.
	return Result({ _yay: { run, activity } });
}

export function files_transfer_source_versions_equal(
	left: NonNullable<Doc<"files_transfer_items">["capture"]>["sourceVersion"] | null,
	right: NonNullable<Doc<"files_transfer_items">["capture"]>["sourceVersion"] | null,
): boolean {
	if (left === null || right === null) return left === right;
	if (
		left.kind !== right.kind ||
		left.contentType !== right.contentType ||
		left.textKind !== right.textKind ||
		left.collaborationEnabled !== right.collaborationEnabled
	)
		return false;
	if (left.kind === "asset" && right.kind === "asset") return left.assetId === right.assetId;
	if (left.kind === "yjs" && right.kind === "yjs")
		return (
			left.pendingContentVersion === right.pendingContentVersion &&
			left.lastSequenceId === right.lastSequenceId &&
			left.lineageGeneration === right.lineageGeneration &&
			left.sequence === right.sequence
		);
	return (
		left.kind === "pending" &&
		right.kind === "pending" &&
		left.pendingUpdateId === right.pendingUpdateId &&
		left.revision === right.revision &&
		left.privateVersion?.creationGeneration === right.privateVersion?.creationGeneration &&
		left.privateVersion?.structuralRevision === right.privateVersion?.structuralRevision &&
		files_transfer_source_versions_equal(left.savedVersion, right.savedVersion)
	);
}

export async function files_transfer_db_get_entry_version(ctx: QueryCtx | MutationCtx, entry: files_VisibleEntry) {
	const pending = entry.pendingUpdate;
	if (entry.node.kind !== "file") return null;
	if (pending && (entry.kind === "private" || pending.content || pending.pendingReplacement)) {
		const intent = pending.createIntent;
		const replacement = pending.pendingReplacement;
		const contentType =
			replacement?.contentType ??
			(intent && intent.kind !== "folder"
				? intent.contentType
				: entry.kind === "saved"
					? entry.node.contentType
					: null);
		if (contentType === null || (entry.kind === "private" && (!intent || pending.preparation))) return null;
		return {
			kind: "pending" as const,
			pendingUpdateId: pending._id,
			revision: pending.revision,
			savedVersion: entry.kind === "saved" ? await files_nodes_db_get_content_version(ctx, entry.node) : null,
			privateVersion:
				entry.kind === "private"
					? { creationGeneration: entry.node.creationGeneration, structuralRevision: entry.node.structuralRevision }
					: null,
			contentType,
			textKind: replacement
				? (replacement.yjsRootKind ?? null)
				: intent?.kind === "text"
					? intent.textKind
					: entry.kind === "saved"
						? entry.node.textKind
						: null,
			collaborationEnabled: replacement
				? replacement.yjsRootKind !== undefined && !replacement.nonCollaborative
				: intent?.kind === "text"
					? intent.collaborationEnabled
					: entry.kind === "saved"
						? entry.node.collaborationEnabled
						: null,
		};
	}
	return entry.kind === "saved" ? await files_nodes_db_get_content_version(ctx, entry.node) : null;
}

async function db_get_destination(
	ctx: QueryCtx | MutationCtx,
	args: {
		run: Pick<Doc<"files_transfer_runs">, "destinationScope" | "userId" | "sourceView">;
		membership: Doc<"organizations_workspaces_users">;
		writeContext: files_nodes_WriteContext;
		parent: files_PendingParent;
		expectedPath: string;
		runWrittenReadOnlyDecisionId?: string;
	},
) {
	const scope = { ...args.run.destinationScope, userId: args.run.userId, sourceView: args.run.sourceView };
	const reader = await files_visible_db_create_reader(ctx, { ...scope, subject: args.writeContext.subject });
	let parent = args.parent;
	if (parent.kind === "private") {
		const privateNode = await ctx.db.get("files_pending_nodes", parent.id);
		if (privateNode?.state === "published") {
			const saved = await files_pending_nodes_db_resolve_saved_parent(ctx, { ...scope, parent });
			if (saved._nay) return saved;
			parent = saved._yay.parentId === files_ROOT_ID ? { kind: "root" } : { kind: "saved", id: saved._yay.parentId };
		}
	}
	const entry =
		parent.kind === "root"
			? null
			: await files_transfer_status_db_get_entry({ ctx, run: scope, target: parent, reader });
	if (parent.kind !== "root" && (!entry || entry.node.kind !== "folder" || entry.path !== args.expectedPath))
		return Result({ _nay: { message: "Destination changed" } });
	const node =
		entry?.kind === "saved"
			? entry.node
			: parent.kind === "private"
				? ((await reader.resolve(parent))?.accessNode ?? null)
				: null;

	// Ask about the folder where a Move shows it, like every other write check.
	const placedNode = node ? await files_saved_placement_db_get_node(ctx.db, node._id) : null;
	if (
		(node && !placedNode) ||
		!(await files_write_policy_db_has_write_context_permission(ctx, {
			...args.run.destinationScope,
			writeContext: args.writeContext,
			membership: args.membership,
			node: placedNode,
			permission: "content.write",
		}))
	)
		return Result({ _nay: { message: "Permission denied" } });

	if (node) {
		const writable = await files_nodes_db_require_writable_or_matching_decision(ctx, {
			node,
			writeContext: args.writeContext,
			runWrittenReadOnlyDecisionId: args.runWrittenReadOnlyDecisionId,
		});
		// The Activity shows this text on the item, so do not say "This item". A draft folder takes its
		// access from the nearest saved folder above it, so the lock may be on a folder higher up.
		if (writable._nay?.name === "read_only")
			return Result({
				_nay: {
					name: "read_only",
					message:
						entry?.kind === "saved"
							? "The destination folder is read-only. Unlock it, then try again."
							: "A folder in the destination path is read-only. Unlock it, then try again.",
				},
			});
		if (writable._nay) return writable;
	}
	return Result({ _yay: { entry, parent } });
}

async function db_pause_item(args: {
	ctx: MutationCtx;
	item: Doc<"files_transfer_items">;
	kind: NonNullable<Doc<"files_transfer_items">["conflictKind"]>;
}) {
	const { ctx, item, kind } = args;

	const run = await ctx.db.get("files_transfer_runs", item.runId);
	if (!run) return;
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	if (!activities_is_active(activity.status) || activity.status === "stopping") return;
	// Nobody can answer a choice for an API job, so it stops with the reason. Items already done stay done.
	if (run.fixedDeadline || run.origin.kind === "api") {
		await db_stop_run({ ctx, run, errorMessage: kind === "source_changed" ? "Source changed" : "Destination changed" });
		return;
	}

	// Leave the queue before the item stops being pending: the ticket key names this pending item.
	await db_leave_queue(ctx, run, activity);
	if (kind !== "name_conflict") await files_nodes_content_db_discard_transfer_file_capture(ctx, { itemId: item._id });
	await ctx.db.patch("files_transfer_items", item._id, { state: "conflict", conflictKind: kind, choice: null });
	await ctx.db.patch("files_transfer_runs", run._id, { revision: run.revision + 1 });
	await ctx.db.patch("activities", activity._id, {
		status: "awaiting_input",
		progress: { ...activity.progress, blocked: activity.progress.blocked + 1 },
		deadlineAt: run.fixedDeadline ? activity.deadlineAt : Date.now() + CHOICE_TIMEOUT_MS,
		updatedAt: Date.now(),
	});
}

async function db_skip_item(ctx: MutationCtx, item: Doc<"files_transfer_items">) {
	if (item.state === "completed" || item.state === "skipped" || item.state === "failed" || item.state === "canceled")
		return;

	const run = await ctx.db.get("files_transfer_runs", item.runId);
	if (!run) return;
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);

	// The Move's ticket names its first pending item. Give it back before that item stops being pending,
	// or nothing can find the ticket again. The release also wakes the queue: a wake may have skipped the
	// next job while this Move's poll was pending.
	if (item.state === "pending") {
		const firstPending = await ctx.db
			.query("files_transfer_items")
			.withIndex("by_run_state_order", (q) => q.eq("runId", run._id).eq("state", "pending"))
			.first();
		if (firstPending?._id === item._id) await db_leave_queue(ctx, run, activity);
	}

	await files_nodes_content_db_discard_transfer_file_attempt(ctx, { itemId: item._id, attempt: item.attempt });
	await files_nodes_content_db_discard_transfer_file_capture(ctx, { itemId: item._id });
	await ctx.db.patch("files_transfer_items", item._id, {
		state: "skipped",
		conflictKind: null,
		choice: "skip",
		plannedPath: null,
	});
	if (item.preparation)
		await files_pending_nodes_db_discard(ctx, {
			...run,
			...run.destinationScope,
			...item.preparation,
			expectedRevision: item.preparation.proposalRevision,
		});
	await ctx.db.patch("activities", activity._id, {
		progress: { ...activity.progress, skipped: activity.progress.skipped + 1 },
		updatedAt: Date.now(),
	});
}

async function db_handle_changed_source(
	ctx: MutationCtx,
	run: Doc<"files_transfer_runs">,
	item: Doc<"files_transfer_items">,
	reader: Awaited<ReturnType<typeof files_visible_db_create_reader>>,
	missing: boolean,
) {
	if (reader.exhausted || !reader.active || (missing && reader.isBlocked(item.source))) {
		await db_stop_run({
			ctx,
			run,
			errorMessage: reader.exhausted ? "The source path needs too many reads" : "Permission denied",
		});
		return;
	}
	if (run.kind !== "copy" || !item.parentItemId || !(run.fixedDeadline || run.origin.kind === "api")) {
		await db_pause_item({ ctx, item, kind: "source_changed" });
		return;
	}
	// The child was listed earlier. Preserve the result while the rest of an unattended Copy continues.
	let message = missing ? "Source no longer available" : "Source moved";
	if (missing && item.source.kind === "saved") {
		const node = await files_saved_placement_db_get_node(ctx.db, item.source.id);
		if (node && node.archiveOperationId === null && !(await reader.canRead(node))) message = "Permission denied";
	}
	if (item.state === "copying") {
		await files_transfer_db_fail_copy_item(ctx, {
			itemId: item._id,
			attempt: item.attempt,
			message,
			errorCode: message === "Permission denied" ? "permission_denied" : undefined,
		});
	} else {
		const activity = await files_transfer_status_db_require_activity(ctx, run._id);
		if (item.kind === "folder" && !item.discoveryDone && !run.incompleteDiscovery)
			await ctx.db.patch("files_transfer_runs", run._id, { incompleteDiscovery: true });
		await ctx.db.patch("files_transfer_items", item._id, {
			state: "failed",
			discoveryDone: true,
			errorMessage: message,
			errorCode: message === "Permission denied" ? "permission_denied" : null,
		});
		await ctx.db.patch("activities", activity._id, {
			progress: { ...activity.progress, failed: activity.progress.failed + 1 },
			errorMessage: activity.errorMessage ?? message,
			errorCode: "copy_failed",
			updatedAt: Date.now(),
		});
	}
	await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
}

async function db_get_active_move_cohort(ctx: MutationCtx, run: Doc<"files_transfer_runs">) {
	if (run.kind !== "move" || run.publication !== "saved") return null;
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) => q.eq("organizationId", run.organizationId).eq("workspaceId", run.workspaceId))
		.unique();
	const cohort = slot?.cohortId ? await ctx.db.get("files_move_cohorts", slot.cohortId) : null;
	return cohort?.phase !== "complete" ? cohort : null;
}

async function db_cancel_items(args: { ctx: MutationCtx; run: Doc<"files_transfer_runs">; now: number }) {
	const { ctx, run, now } = args;
	// Publication may already be counted. Keep its inputs until physical cleanup finishes.
	const cohort = await db_get_active_move_cohort(ctx, run);
	if (cohort?.origin.kind === "transfer" && cohort.origin.runId === run._id) {
		await files_move_cohorts_db_request_stop(ctx, { cohortId: cohort._id });
		return;
	}

	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	// Give up the ticket before the items change, because it belongs to the first pending item. Stop,
	// failure and timeout all come here. A wake may have skipped the next job because this Move's poll
	// was pending, and that poll now ends without taking its turn. The release wakes the queue instead.
	await db_leave_queue(ctx, run, activity);
	let canceled = 0;
	let blocked = 0;

	for (const state of ["pending", "waiting_media", "blocked", "conflict", "copying"] as const) {
		const items = await ctx.db
			.query("files_transfer_items")
			.withIndex("by_run_state_order", (q) => q.eq("runId", run._id).eq("state", state))
			.take(STOP_BATCH_SIZE - canceled);

		for (const item of items) {
			await files_nodes_content_db_discard_transfer_file_attempt(ctx, { itemId: item._id, attempt: item.attempt });
			await files_nodes_content_db_discard_transfer_file_capture(ctx, { itemId: item._id });
			await ctx.db.patch("files_transfer_items", item._id, {
				state: "canceled",
				cancelReason: activity.errorCode === "timed_out" ? "timeout" : "stop",
				conflictKind: null,
				...(item.workId === null ? { attemptExpiresAt: null } : {}),
			});
			if (item.preparation)
				await files_pending_nodes_db_discard(ctx, {
					...run,
					...run.destinationScope,
					...item.preparation,
					expectedRevision: item.preparation.proposalRevision,
				});
		}

		canceled += items.length;
		if (state === "conflict") blocked += items.length;
		if (canceled === STOP_BATCH_SIZE) break;
	}

	if (canceled > 0) {
		await ctx.db.patch("activities", activity._id, {
			progress: {
				...activity.progress,
				blocked: activity.progress.blocked - blocked,
				canceled: activity.progress.canceled + canceled,
			},
			updatedAt: now,
		});
	}

	if (canceled === STOP_BATCH_SIZE) {
		await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
	} else if (run.inFlight === 0) {
		await activities_db_finish(ctx, {
			sourceId: run._id,
			status:
				activity.errorCode === "timed_out"
					? "timed_out"
					: activity.errorCode === "canceled"
						? "canceled"
						: activity.progress.completed > 0
							? "partial"
							: "failed",
			errorMessage: activity.errorMessage,
			errorCode: activity.errorCode,
			now,
		});
		await files_pending_holds_db_finish(ctx, { producer: { kind: "files_transfer_run", id: run._id } });
		if (run.kind === "copy") {
			await db_delete_copy_op({ ctx, runId: run._id, now });
		}
	}
}

/**
 * A paste writes saved files. So it waits while an earlier op still changes the target folder or a
 * source, like a restore does. The op is only the paste's place in that line. The transfer run keeps
 * the steps. Returns true when the paste waits.
 */
async function db_insert_copy_op(
	ctx: MutationCtx,
	args: { run: Doc<"files_transfer_runs">; sources: files_PendingTarget[]; now: number },
) {
	const { run } = args;
	const target =
		run.targetParent.kind === "saved" ? await files_saved_placement_db_get_node(ctx.db, run.targetParent.id) : null;
	const treePaths = target ? [target.treePath] : [];
	const sourceTreePaths = new Set<string>();
	for (const source of args.sources) {
		const node = source.kind === "saved" ? await files_saved_placement_db_get_node(ctx.db, source.id) : null;
		// The ids come from the client and are checked only later. Ops of this workspace only overlap its
		// own paths, so a node of another workspace adds nothing. Its path must not decide a wait either.
		if (
			node &&
			node.organizationId === run.destinationScope.organizationId &&
			node.workspaceId === run.destinationScope.workspaceId
		) {
			sourceTreePaths.add(node.treePath);
		}
	}

	const blocker = await files_subtree_ops_db_find_blocker(ctx, {
		organizationId: run.destinationScope.organizationId,
		workspaceId: run.destinationScope.workspaceId,
		treePaths: [...treePaths, ...sourceTreePaths],
		waiter: null,
	});
	await files_subtree_ops_db_insert(ctx, {
		op: {
			kind: "copy",
			organizationId: run.destinationScope.organizationId,
			workspaceId: run.destinationScope.workspaceId,
			userId: run.userId,
			status: blocker ? "queued" : "running",
			blockedByOpId: blocker?._id ?? null,
			rootNodeIds: target ? [target._id] : [],
			treePaths,
			transferRunId: run._id,
			sourceTreePaths: [...sourceTreePaths],
		},
		now: args.now,
	});
	return blocker !== null;
}

/**
 * Delete the op of an ended paste, so the ops that wait for it can start.
 */
async function db_delete_copy_op(args: { ctx: MutationCtx; runId: Id<"files_transfer_runs">; now: number }) {
	const { ctx, runId, now } = args;

	const op = await ctx.db
		.query("files_subtree_ops")
		.withIndex("by_transferRun", (q) => q.eq("transferRunId", runId))
		.first();
	if (op) await files_subtree_ops_db_delete(ctx, { opId: op._id, now });
}

/**
 * Start a paste whose earlier op ended. Its deadline starts now, so the wait does not time it out.
 */
export async function files_transfer_db_promote(
	ctx: MutationCtx,
	args: { op: Extract<Doc<"files_subtree_ops">, { kind: "copy" }>; now: number },
) {
	await ctx.db.patch("files_subtree_ops", args.op._id, { status: "running" });
	const activity = await files_transfer_status_db_require_activity(ctx, args.op.transferRunId);
	await ctx.db.patch("activities", activity._id, {
		feedVisible: true,
		deadlineAt: args.now + RUN_TIMEOUT_MS,
		updatedAt: args.now,
	});
	await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: args.op.transferRunId });
}

/**
 * Poll this waiting run again in one second. Schedule nothing while an earlier poll is still
 * pending, so a wake or a repeated call never starts a second poll chain.
 */
async function db_schedule_wait_poll(ctx: MutationCtx, run: Doc<"files_transfer_runs">, delayMs = 1000) {
	const poll = run.waitPollId ? await ctx.db.system.get(run.waitPollId) : null;
	if (poll?.state.kind === "pending") return;
	const waitPollId = await ctx.scheduler.runAfter(delayMs, internal.files_transfer.advance, { runId: run._id });
	await ctx.db.patch("files_transfer_runs", run._id, { waitPollId });
}

/**
 * The owner of this Move's ticket in the workspace queue. The ticket belongs to the first pending item,
 * like in `db_commit_move`.
 */
async function db_get_queue_owner(ctx: MutationCtx, run: Doc<"files_transfer_runs">) {
	const item = await ctx.db
		.query("files_transfer_items")
		.withIndex("by_run_state_order", (q) => q.eq("runId", run._id).eq("state", "pending"))
		.first();
	return item
		? {
				kind: "transfer" as const,
				runId: run._id,
				itemId: item._id,
				fence: run.revision,
				attemptFence: item.attempt,
			}
		: null;
}

/**
 * Give up this Move's ticket in the workspace queue while it waits for something else: a Rename, a
 * Copy, a path repair or a name choice. A kept ticket blocks every later file, Move and Review in the
 * workspace, and a Rename behind it would wait for this Move forever. The Move takes a new ticket when
 * it can run again, at the place it had in the queue (`queueOrder`).
 */
async function db_leave_queue(ctx: MutationCtx, run: Doc<"files_transfer_runs">, activity: Doc<"activities">) {
	if (!run.queueWait) return;
	const owner = await db_get_queue_owner(ctx, run);
	if (owner)
		await files_index_db_release_ticket(ctx, {
			organizationId: run.organizationId,
			workspaceId: run.workspaceId,
			owner,
		});
	await ctx.db.patch("files_transfer_runs", run._id, { queueWait: undefined });
	if (activity.errorCode === files_INDEX_WAIT_CODE || activity.errorCode === files_MOVE_WAIT_CODE)
		await ctx.db.patch("activities", activity._id, { errorCode: undefined });
}

/**
 * Wait for this Move's turn in the workspace queue, and poll again in one second.
 *
 * Each poll checks only the ticket just before this Move's own ticket, and moves the deadline when it
 * changed. The commit already read that range, so this read adds no new write conflicts. The deadline
 * check in `files_transfer_db_request_stop` also asks whether the queue's first ticket changed, or the
 * job that holds the queue did work.
 */
async function db_wait_in_queue(ctx: MutationCtx, run: Doc<"files_transfer_runs">, activity: Doc<"activities">) {
	const queue = await files_index_db_queue_moved(ctx, {
		organizationId: run.organizationId,
		workspaceId: run.workspaceId,
		owner: await db_get_queue_owner(ctx, run),
		seen: run.queueWait ?? {},
		readStep: false,
	});
	const errorCode =
		queue.waitingFor === "job"
			? files_MOVE_WAIT_CODE
			: queue.waitingFor === "index"
				? files_INDEX_WAIT_CODE
				: undefined;
	if (!run.queueWait || queue.seen.ticketId !== run.queueWait.ticketId)
		await ctx.db.patch("files_transfer_runs", run._id, { queueWait: queue.seen });
	if (queue.moved || activity.errorCode !== errorCode)
		await ctx.db.patch("activities", activity._id, {
			errorCode,
			updatedAt: Date.now(),
			...(queue.moved && !run.fixedDeadline ? { deadlineAt: Date.now() + RUN_TIMEOUT_MS } : {}),
		});
	await db_schedule_wait_poll(ctx, run);
}

async function db_stop_run(args: {
	ctx: MutationCtx;
	run: Doc<"files_transfer_runs">;
	errorMessage: string | null;
	now?: number;
	errorCode?: string;
}) {
	const { ctx, run, errorMessage, now = Date.now(), errorCode = errorMessage ? "failed" : "canceled" } = args;

	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	if (!activities_is_active(activity.status)) return;
	if (activity.status === "stopping") {
		if (run.step !== "retry") await db_cancel_items({ ctx, run, now });
		return;
	}

	await ctx.db.patch("activities", activity._id, {
		status: "stopping",
		stopRequestedAt: now,
		errorMessage,
		errorCode,
		updatedAt: now,
	});
	// Finish copying the frozen manifest under the Stop fence, so later retries lose no entries.
	if (run.step === "retry") {
		await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
		return;
	}

	// MAX_IN_FLIGHT caps the workers, so this many items cover every live worker.
	const inFlightItems = await ctx.db
		.query("files_transfer_items")
		.withIndex("by_run_work", (q) => q.eq("runId", run._id).gt("workId", null))
		.take(MAX_IN_FLIGHT);
	for (const item of inFlightItems) {
		if (item.workId) await files_transfer_workpool.cancel(ctx, item.workId);
		// A canceled worker's upload can still land, so hand its staged assets to the deletion ledger.
		await files_nodes_content_db_discard_transfer_file_attempt(ctx, { itemId: item._id, attempt: item.attempt });
		await files_nodes_content_db_discard_transfer_file_capture(ctx, { itemId: item._id });
	}
	await db_cancel_items({ ctx, run, now });
}

/**
 * Let a Move that waits in the workspace queue check its passed deadline in its own poll. Returns
 * false when the Move does not wait there.
 *
 * The check reads the queue's first ticket, which every index step deletes. The Activity expiry job
 * handles the expired Activities of all workspaces in one transaction. If it ran the check, it would
 * lose write conflicts to a busy index queue, and every other expired Activity would wait too.
 */
export async function files_transfer_db_poll_queue_wait(
	ctx: MutationCtx,
	args: { runId: Id<"files_transfer_runs">; activity: Doc<"activities"> },
) {
	const run = await ctx.db.get("files_transfer_runs", args.runId);
	if (!run?.queueWait || run.fixedDeadline || (args.activity.status !== "queued" && args.activity.status !== "running"))
		return false;
	await db_schedule_wait_poll(ctx, run);
	return true;
}

export async function files_transfer_db_request_stop(
	ctx: MutationCtx,
	args: { runId: Id<"files_transfer_runs">; reason: "user" | "timeout"; now: number },
) {
	const run = await ctx.db.get("files_transfer_runs", args.runId);
	if (!run) return;

	// A paste that waits for an earlier op has not started, so its deadline does not end it. Move the
	// deadline and look at the op again.
	if (args.reason === "timeout") {
		const op = await ctx.db
			.query("files_subtree_ops")
			.withIndex("by_transferRun", (q) => q.eq("transferRunId", run._id))
			.first();
		if (op?.status === "queued") {
			const activity = await files_transfer_status_db_require_activity(ctx, run._id);
			await ctx.db.patch("activities", activity._id, {
				deadlineAt: args.now + files_subtree_ops_RECOVER_AFTER_MS,
				updatedAt: args.now,
			});
			await files_subtree_ops_db_recover(ctx, { opId: op._id });
			return;
		}
	}

	const activity = await files_transfer_status_db_require_activity(ctx, run._id);

	// A Move that waits for its turn in the workspace queue checks the queue once more before it times
	// out. Its own poll comes here, and it can run late, just after the queue moved. The Activity
	// expiry job does not: it schedules the poll instead (`files_transfer_db_poll_queue_wait`). This check also asks, once per deadline, whether the queue's first ticket changed
	// or the job that holds the queue did work: an index run took a step, or a Move or Review group took
	// a step that did not fail.
	//
	// A holder that does no work for a whole deadline stops the Move. The first check only records what
	// it saw, so a stuck queue stops the Move after one or two deadlines.
	if (
		args.reason === "timeout" &&
		run.queueWait &&
		!run.fixedDeadline &&
		(activity.status === "queued" || activity.status === "running")
	) {
		const queue = await files_index_db_queue_moved(ctx, {
			organizationId: run.organizationId,
			workspaceId: run.workspaceId,
			owner: await db_get_queue_owner(ctx, run),
			seen: run.queueWait,
			readStep: true,
		});
		if (queue.moved) {
			await ctx.db.patch("files_transfer_runs", run._id, { queueWait: queue.seen });
			await ctx.db.patch("activities", activity._id, { deadlineAt: args.now + RUN_TIMEOUT_MS, updatedAt: args.now });
			await db_schedule_wait_poll(ctx, run);
			return;
		}
	}

	await db_stop_run({
		ctx,
		run,
		errorMessage:
			args.reason !== "timeout"
				? null
				: activity.errorCode === files_MOVE_WAIT_CODE
					? `Another Move in this workspace did not finish in time.${activity.progress?.completed ? "" : " Nothing was moved."} Try again later.`
					: activity.errorCode === files_INDEX_WAIT_CODE
						? `Search indexing in this workspace stopped making progress.${activity.progress?.completed ? "" : " Nothing was moved."} Try again later.`
						: "Paste timed out.",
		now: args.now,
		errorCode: args.reason === "timeout" ? "timed_out" : "canceled",
	});
}

function copy_candidate_name(args: { kind: "file" | "folder"; name: string; counter: number }) {
	let { kind, name, counter } = args;

	// Normalize before adding the counter so bare README keeps its .md extension.
	const normalized = kind === "folder" ? files_normalize_name("folder", name) : files_normalize_file_rename_name(name);
	if (normalized._nay) return normalized;
	name = normalized._yay;
	// A normalized file name never starts with a dot. `.env` becomes `untitled.env`, because an empty
	// base name falls back to "untitled". Start at index 1 so a leading dot could never be read as
	// the extension separator if that ever changes.
	let dot = kind === "file" ? name.indexOf(".", 1) : -1;
	const counterSuffix = `-copy-${counter}`;
	// Keep compound extensions unless the counter leaves no base character.
	if (dot >= 0 && files_NAME_MAX_LENGTH - counterSuffix.length - (name.length - dot) < 1) dot = name.lastIndexOf(".");
	const base = dot < 0 ? name : name.slice(0, dot);
	const suffix = `${counterSuffix}${dot < 0 ? "" : name.slice(dot)}`;
	// Cut the base, so a long name still gets a copy name inside the limit.
	const candidate = `${text_head(base, Math.max(1, files_NAME_MAX_LENGTH - suffix.length))}${suffix}`;
	return kind === "folder" ? files_normalize_name("folder", candidate) : files_normalize_file_rename_name(candidate);
}

async function db_resolve_name(
	ctx: MutationCtx,
	args: {
		run: Doc<"files_transfer_runs">;
		item: Doc<"files_transfer_items">;
		membership: Doc<"organizations_workspaces_users">;
		writeContext: files_nodes_WriteContext;
		/**
		 * Null means a folder this run has not created yet, so nothing saved can be in it.
		 */
		parent: files_PendingParent | null;
		parentPath: string;
		reader?: Awaited<ReturnType<typeof files_visible_db_create_reader>>;
		reserved?: Set<string>;
		nameLookups?: { remaining: number };
	},
) {
	const scope = { ...args.run, ...args.run.destinationScope };
	const reader =
		args.reader ??
		(await files_visible_db_create_reader(ctx, { ...scope, subject: args.writeContext.subject, readLimit: 2048 }));
	const choice = args.item.choice ?? args.run.applyToRemaining[args.item.kind];
	// Publication keeps the planned name even when another worker finishes first.
	let targetName =
		(args.run.step === "apply" || args.run.step === "reserve") && args.item.plannedPath !== null
			? args.item.plannedPath.slice(args.item.plannedPath.lastIndexOf("/") + 1)
			: args.item.targetName;
	let counter = args.run.kind === "move" ? (args.item.nameCounter ?? 0) : 0;
	let attempts = 0;
	while (args.run.kind === "move" ? attempts++ <= MAX_NAME_ATTEMPTS : counter <= MAX_NAME_ATTEMPTS) {
		let name = targetName;
		if (counter > 0) {
			const renamed = copy_candidate_name({ kind: args.item.kind, name: args.item.targetName, counter });
			if (renamed._nay) return renamed;
			name = renamed._yay;
		}

		const path = path_join(args.parentPath, name);
		// A Copy checks every item here, so a folder copied deeper refuses before any write. A Move
		// keeps an older long name, and an older long path may get shorter.
		const tooLong = files_check_name_and_path_length({
			names: args.run.kind === "move" && name === args.item.sourceName ? [] : [name],
			path,
			oldPathLength: args.run.kind === "move" ? args.item.sourcePath.length : undefined,
		});
		if (tooLong._nay) return tooLong;
		const claims =
			args.item.parentItemId === null
				? await ctx.db
						.query("files_transfer_items")
						.withIndex("by_run_parentItem_plannedPath", (q) => {
							const matches = q.eq("runId", args.run._id).eq("parentItemId", null).eq("plannedPath", path);
							return args.run.step === "plan" ? matches.lt("order", args.item.order) : matches;
						})
						.take(2)
				: [];
		const reserved = args.reserved?.has(path) || claims.some((claim) => claim._id !== args.item._id);
		if (args.nameLookups) {
			if (args.nameLookups.remaining === 0) break;
			args.nameLookups.remaining -= 1;
		}

		const savedOccupant =
			args.run.sourceView === "saved" && args.parent && args.parent.kind !== "private"
				? await files_saved_placement_db_get_slot(ctx.db, {
						organizationId: scope.organizationId,
						workspaceId: scope.workspaceId,
						parentId: args.parent.kind === "saved" ? args.parent.id : files_ROOT_ID,
						name,
					})
				: null;
		const occupant: files_VisibleEntry | null =
			args.run.sourceView === "draft"
				? ((await reader.findPath(path))?.entry ?? null)
				: savedOccupant
					? { kind: "saved", node: savedOccupant, pendingUpdate: null, path: savedOccupant.path }
					: null;
		if (reader.exhausted) return Result({ _nay: { message: "The destination path needs too many reads" } });

		// Keep an existing literal target. Only normalize a free name, then check that name too.
		if (!occupant && counter === 0) {
			const normalized =
				args.item.kind === "folder" ? files_normalize_name("folder", name) : files_normalize_file_rename_name(name);
			if (normalized._nay) return normalized;
			if (normalized._yay !== name) {
				if (args.run.origin.kind === "api" && args.run.origin.unsharedOnly) {
					return Result({ _nay: { message: "This Move would change the spelling of the name." } });
				}
				targetName = normalized._yay;
				continue;
			}
		}

		// Moving onto the source path does not change the file.
		const occupied =
			occupant &&
			!(args.run.kind === "move" && occupant.node._id === args.item.source.id) &&
			occupant.node._id !== args.item.preparation?.privateNodeId;
		if (occupied) {
			// An unreadable occupant answers "Permission denied" so its path stays hidden.
			const readable = await files_transfer_status_db_get_entry({
				ctx,
				run: scope,
				target:
					occupant.kind === "saved"
						? { kind: "saved", id: occupant.node._id }
						: { kind: "private", id: occupant.node._id },
				reader,
			});
			if (!readable) return Result({ _nay: { message: "Permission denied" } });
		}

		const policy = args.run.conflictPolicy[args.item.kind];
		// Bash `-n` and the API's `onConflict: "skip"` skip later source branches.
		// An existing destination folder still merges.
		const effective =
			reserved &&
			(args.run.origin.kind === "agent" || args.run.origin.kind === "api") &&
			args.run.conflictPolicy.file === "skip"
				? "skip"
				: (choice ?? policy);

		if (!occupied && !reserved) {
			if (
				args.item.conflictTarget &&
				!(occupant && occupant.node._id === args.item.preparation?.privateNodeId) &&
				(effective === "replace" || effective === "merge" || effective === "replace_empty")
			) {
				await db_pause_item({ ctx, item: args.item, kind: "destination_changed" });
				return Result({ _yay: null });
			}
			if (args.run.kind === "move") await ctx.db.patch("files_transfer_items", args.item._id, { nameCounter: counter });
			return Result({ _yay: { name, path, existing: null } });
		}

		// Someone took the planned name after planning. Nobody reviewed this item, so ask about it like a name
		// conflict found while planning, with Replace, Keep both and Skip. Do this even when an earlier answer
		// says Replace. An API or agent job cannot ask, so it stops here.
		if (
			args.item.plannedPath !== null &&
			occupied &&
			!args.item.conflictTarget &&
			effective !== "keep_both" &&
			effective !== "skip"
		) {
			await ctx.db.patch("files_transfer_items", args.item._id, {
				conflictTarget:
					occupant.kind === "saved"
						? { kind: "saved", id: occupant.node._id }
						: { kind: "private", id: occupant.node._id },
				conflictVersion: await files_transfer_db_get_entry_version(ctx, occupant),
			});
			await db_pause_item({ ctx, item: args.item, kind: "name_conflict" });
			return Result({ _yay: null });
		}

		if (occupied && !reserved && (effective === "merge" || effective === "replace" || effective === "replace_empty")) {
			const target: files_PendingTarget =
				occupant.kind === "saved"
					? { kind: "saved", id: occupant.node._id }
					: { kind: "private", id: occupant.node._id };
			const version = await files_transfer_db_get_entry_version(ctx, occupant);

			if (
				args.item.conflictTarget &&
				(args.item.conflictTarget.kind !== target.kind ||
					args.item.conflictTarget.id !== target.id ||
					!files_transfer_source_versions_equal(args.item.conflictVersion, version))
			) {
				await db_pause_item({ ctx, item: args.item, kind: "destination_changed" });
				return Result({ _yay: null });
			}

			if (occupant.node.kind !== args.item.kind)
				return Result({ _nay: { message: "The source and destination types differ" } });
			if (
				occupant.kind === "private" &&
				(!occupant.pendingUpdate.createIntent ||
					occupant.pendingUpdate.preparation ||
					(occupant.pendingUpdate.createIntent.kind === "text" && !occupant.pendingUpdate.content))
			)
				return Result({ _nay: { message: "The destination draft is still preparing" } });

			const source = await ctx.db
				.query("files_transfer_items")
				.withIndex("by_run_source", (q) =>
					q.eq("runId", args.run._id).eq("source.kind", target.kind).eq("source.id", target.id),
				)
				.first();
			if (source) return Result({ _nay: { message: "A copy cannot replace or merge into its sources" } });

			const accessNode = occupant.kind === "saved" ? occupant.node : (await reader.resolve(target))?.accessNode;
			const placedNode = accessNode ? await files_saved_placement_db_get_node(ctx.db, accessNode._id) : null;
			if (
				(accessNode && !placedNode) ||
				!(await files_write_policy_db_has_write_context_permission(ctx, {
					...args.run.destinationScope,
					writeContext: args.writeContext,
					membership: args.membership,
					node: placedNode,
					permission: "content.write",
				}))
			)
				return Result({ _nay: { message: "Permission denied" } });
			if (accessNode) {
				const writable = await files_nodes_db_require_writable(ctx, {
					...args.run.destinationScope,
					writeContext: args.writeContext,
					target: { kind: "node", node: accessNode },
				});
				// The Activity shows this text for the whole Copy or Move, so do not say "This item". A draft takes
				// its access from the nearest saved folder above it.
				if (writable._nay?.name === "read_only")
					return Result({
						_nay: {
							name: "read_only",
							message:
								occupant.kind === "private"
									? "A folder in the destination path is read-only. Unlock it, then try again."
									: occupant.node.kind === "folder"
										? "The destination folder is read-only. Unlock it, then try again."
										: "The destination file is read-only. Unlock it, then try again.",
						},
					});
				if (writable._nay) return writable;
			}

			await ctx.db.patch("files_transfer_items", args.item._id, { conflictTarget: target, conflictVersion: version });
			return Result({ _yay: { name, path, existing: occupant } });
		}

		if (effective === "skip") {
			await db_skip_item(ctx, args.item);
			return Result({ _yay: null });
		}
		if (effective !== "keep_both") {
			if (effective === "error") return Result({ _nay: { message: "The destination already exists" } });
			if (reserved && effective !== "ask")
				return Result({ _nay: { message: "Several sources use the same destination" } });
			if (occupied)
				await ctx.db.patch("files_transfer_items", args.item._id, {
					conflictTarget:
						occupant.kind === "saved"
							? { kind: "saved", id: occupant.node._id }
							: { kind: "private", id: occupant.node._id },
					conflictVersion: await files_transfer_db_get_entry_version(ctx, occupant),
				});
			await db_pause_item({ ctx, item: args.item, kind: "name_conflict" });
			return Result({ _yay: null });
		}
		counter += 1;
		if (args.run.kind === "move") {
			const latest = await ctx.db
				.query("files_transfer_items")
				.withIndex("by_run_parentItem_kind_targetName_nameCounter", (q) =>
					q
						.eq("runId", args.run._id)
						.eq("parentItemId", args.item.parentItemId)
						.eq("kind", args.item.kind)
						.eq("targetName", args.item.targetName),
				)
				.order("desc")
				.first();
			counter = Math.max(counter, (latest?.nameCounter ?? 0) + 1);
		}
	}
	if (args.run.kind === "move") {
		await ctx.db.patch("files_transfer_items", args.item._id, { nameCounter: counter });
		await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: args.run._id });
		return Result({ _yay: null });
	}
	return Result({ _nay: { message: "No free copy name found" } });
}

/**
 * Every folder/file publication re-validates its run, item, source, and destination here, so Stop
 * wins over later writes. A null _yay means the attempt was superseded, skipped, or paused for a
 * choice; the caller does nothing.
 */
export async function files_transfer_db_prepare_copy_item(
	ctx: MutationCtx,
	args: {
		itemId: Id<"files_transfer_items">;
		attempt: number;
		workId?: NonNullable<Doc<"files_transfer_items">["workId"]>;
	},
) {
	const item = await ctx.db.get("files_transfer_items", args.itemId);
	if (
		!item ||
		item.attempt !== args.attempt ||
		(args.workId !== undefined && item.workId !== args.workId) ||
		item.state !== "copying"
	)
		return Result({ _yay: null });

	const run = await ctx.db.get("files_transfer_runs", item.runId);
	if (!run) return Result({ _yay: null });
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	if (activity.status !== "running" || (run.step !== "apply" && run.step !== "reserve")) return Result({ _yay: null });
	if (activity.deadlineAt <= Date.now()) {
		await files_transfer_db_request_stop(ctx, { runId: run._id, reason: "timeout", now: Date.now() });
		return Result({ _yay: null });
	}
	if (item.attemptExpiresAt !== null && item.attemptExpiresAt <= Date.now()) return Result({ _yay: null });

	// A lost membership or a changed destination stops the whole run.
	const memberships = await db_get_run_memberships({ ctx, run, activity });
	if (!memberships) {
		await db_stop_run({ ctx, run, errorMessage: "Permission denied" });
		return Result({ _yay: null });
	}
	const membership = memberships.destination;
	const { writeContext } = memberships;

	const destination = await db_get_destination(ctx, {
		run,
		membership,
		writeContext,
		parent: run.targetParent,
		expectedPath: run.targetPath,
	});
	if (destination._nay) {
		await db_stop_run({ ctx, run, errorMessage: destination._nay.message });
		return Result({ _yay: null });
	}

	// A changed or unreadable source pauses only this item for a choice.
	const sourceScope = { ...run, ...run.sourceScope };
	const sourceReader = await files_visible_db_create_reader(ctx, { ...sourceScope, subject: writeContext.subject });
	const sourceEntry = await files_transfer_status_db_get_entry({
		ctx,
		run: sourceScope,
		target: item.source,
		reader: sourceReader,
	});
	if (!sourceEntry || sourceEntry.path !== item.sourcePath) {
		await db_handle_changed_source(ctx, run, item, sourceReader, !sourceEntry);
		return Result({ _yay: null });
	}
	const copiedFlags = files_nodes_db_copied_from_read_only_fields({
		prev: sourceEntry.kind === "private" ? sourceEntry.pendingUpdate.copiedFrom : null,
		...(sourceEntry.kind === "saved"
			? {
					sourceReadOnly: sourceEntry.node.readOnly,
				}
			: {}),
	});
	let parent = run.preparedParent ?? destination._yay.parent;
	let parentPath = run.missingParentNames.reduce(path_join, run.targetPath);
	let runWrittenReadOnlyDecisionId: string | undefined;
	if (item.parentItemId) {
		// A child copies into the folder its parent item produced.
		const parentItem = await ctx.db.get("files_transfer_items", item.parentItemId);
		if (!parentItem || parentItem.state !== "completed" || !parentItem.outputTarget || parentItem.outputPath === null) {
			await db_skip_item(ctx, item);
			return Result({ _yay: null });
		}
		parent = parentItem.outputTarget;
		parentPath = parentItem.outputPath;
		runWrittenReadOnlyDecisionId = parentItem.outputReadOnlyDecisionId;
		const parentDestination = await db_get_destination(ctx, {
			run,
			membership,
			writeContext,
			parent,
			expectedPath: parentPath,
			runWrittenReadOnlyDecisionId,
		});
		if (parentDestination._nay) {
			if (parentDestination._nay.name === "read_only") {
				return parentDestination;
			}

			await db_pause_item({ ctx, item, kind: "destination_changed" });
			return Result({ _yay: null });
		}
		parent = parentDestination._yay.parent;
	}

	if (item.choice === "skip") {
		await db_skip_item(ctx, item);
		return Result({ _yay: null });
	}

	const resolved = await db_resolve_name(ctx, { run, item, membership, writeContext, parent, parentPath });
	if (resolved._nay) return resolved;
	if (!resolved._yay) return Result({ _yay: null });
	if (item.preparation) {
		const privateNode = await ctx.db.get("files_pending_nodes", item.preparation.privateNodeId);
		const proposal = await ctx.db.get("files_pending_updates", item.preparation.pendingUpdateId);
		if (
			!privateNode ||
			privateNode.state !== "active" ||
			privateNode.creationGeneration !== item.preparation.creationGeneration ||
			privateNode.structuralRevision !== item.preparation.structuralRevision ||
			proposal?.revision !== item.preparation.proposalRevision ||
			proposal.preparation?.transferItemId !== item._id
		) {
			await files_transfer_db_fence_private_target(ctx, {
				privateNodeId: item.preparation.privateNodeId,
				reason: "discard",
			});
			return Result({ _yay: null });
		}
	}

	return Result({
		_yay: {
			run,
			item,
			sourceEntry,
			parent,
			name: resolved._yay.name,
			path: resolved._yay.path,
			existing: resolved._yay.existing,
			destinationMembership: membership,
			sourceMembership: memberships.source,
			writeContext,
			copiedFlags,
			runWrittenReadOnlyDecisionId,
		},
	});
}

/**
 * Keep the sealed capture while the callback returns this item to its queue.
 */
export async function files_transfer_db_wait_copy_item(
	ctx: MutationCtx,
	args: { run: Doc<"files_transfer_runs">; item: Doc<"files_transfer_items"> },
) {
	const activity = await files_transfer_status_db_require_activity(ctx, args.run._id);
	await ctx.db.patch("files_transfer_items", args.item._id, { errorCode: files_MOVE_WAIT_CODE });
	await ctx.db.patch("activities", activity._id, {
		errorCode: files_MOVE_WAIT_CODE,
		updatedAt: Date.now(),
		deadlineAt: args.run.fixedDeadline ? activity.deadlineAt : Date.now() + RUN_TIMEOUT_MS,
	});
	await ctx.scheduler.runAfter(1000, internal.files_transfer.advance, { runId: args.run._id });
}

export async function files_transfer_db_fence_private_target(
	ctx: MutationCtx,
	args: { privateNodeId: Id<"files_pending_nodes">; reason: "discard" | "expired" },
) {
	const item = await ctx.db
		.query("files_transfer_items")
		.withIndex("by_preparation_privateNode", (q) => q.eq("preparation.privateNodeId", args.privateNodeId))
		.first();
	if (
		!item ||
		item.state === "completed" ||
		item.state === "canceled" ||
		item.state === "failed" ||
		item.state === "skipped"
	)
		return;
	const run = await ctx.db.get("files_transfer_runs", item.runId);
	if (!run) return;
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	if (item.workId) await files_transfer_workpool.cancel(ctx, item.workId);
	await files_nodes_content_db_discard_transfer_file_attempt(ctx, { itemId: item._id, attempt: item.attempt });
	await files_nodes_content_db_discard_transfer_file_capture(ctx, { itemId: item._id });
	await ctx.db.patch("files_transfer_items", item._id, {
		state: "canceled",
		cancelReason: args.reason === "expired" ? "proposal_expiry" : "proposal_discard",
		conflictKind: null,
	});
	await ctx.db.patch("activities", activity._id, {
		progress: {
			...activity.progress,
			canceled: activity.progress.canceled + 1,
			blocked: activity.progress.blocked - (item.state === "conflict" ? 1 : 0),
		},
		updatedAt: Date.now(),
	});
	await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
}

async function db_hold_proposal(args: {
	ctx: MutationCtx;
	run: Doc<"files_transfer_runs">;
	target: files_PendingTarget;
	role: "source" | "destination_parent" | "output";
	expectedOutputProposal?: Doc<"files_transfer_items">["outputProposal"];
}) {
	const { ctx, run, target, role, expectedOutputProposal } = args;

	const scope = role === "source" ? run.sourceScope : run.destinationScope;
	const pending = await files_db_get_pending_update(ctx, { ...scope, userId: run.userId, target });
	if (!pending) return;
	const node = target.kind === "private" ? await ctx.db.get("files_pending_nodes", target.id) : null;
	const outputProposal = {
		pendingUpdateId: pending._id,
		privateGeneration: node?.creationGeneration ?? null,
		replacementAssetId: pending.pendingReplacement?.assetId ?? null,
	};
	if (
		expectedOutputProposal &&
		(expectedOutputProposal.pendingUpdateId !== outputProposal.pendingUpdateId ||
			expectedOutputProposal.privateGeneration !== outputProposal.privateGeneration ||
			expectedOutputProposal.replacementAssetId !== outputProposal.replacementAssetId)
	)
		return;
	const held = await files_pending_holds_db_acquire(ctx, {
		producer: { kind: "files_transfer_run", id: run._id },
		pendingUpdateId: pending._id,
		target,
		privateGeneration: node?.creationGeneration ?? null,
		expectedRevision: pending.revision,
		role,
	});
	if (held._nay) throw convex_error(held._nay);
	return outputProposal;
}

export async function files_transfer_db_complete_copy_item(
	ctx: MutationCtx,
	args: {
		itemId: Id<"files_transfer_items">;
		attempt: number;
		workId?: NonNullable<Doc<"files_transfer_items">["workId"]>;
		target: files_PendingTarget;
		name: string;
		path: string;
		outcome?: "copied" | "merged";
	},
) {
	const item = await ctx.db.get("files_transfer_items", args.itemId);
	if (
		!item ||
		item.attempt !== args.attempt ||
		(args.workId !== undefined && item.workId !== args.workId) ||
		item.state === "completed"
	)
		return;

	const run = await ctx.db.get("files_transfer_runs", item.runId);
	if (!run) return;
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	// Ready output and its hold must be adopted together.
	const outputProposal =
		run.publication === "proposal"
			? await db_hold_proposal({ ctx, run, target: args.target, role: "output" })
			: undefined;

	// Only folders store the value: they are the only items whose children read it.
	const savedTarget =
		args.target.kind === "saved" && item.kind === "folder" && (args.outcome ?? "copied") === "copied"
			? args.target
			: null;
	const outputDecision =
		item.outputReadOnlyDecisionId !== undefined || savedTarget === null
			? {}
			: await (async (/* iife */) => {
					const node = await ctx.db.get("files_nodes", savedTarget.id);
					if (!node) {
						return {};
					}

					return node.readOnly && node.readOnlyDecisionId ? { outputReadOnlyDecisionId: node.readOnlyDecisionId } : {};
				})();

	await ctx.db.patch("files_transfer_items", item._id, {
		state: "completed",
		conflictKind: null,
		outputTarget: args.target,
		outputProposal,
		outputMediaAssetId:
			item.capture?.sourceVersion.textKind === null &&
			(item.capture.sourceVersion.contentType.startsWith("image/") ||
				item.capture.sourceVersion.contentType.startsWith("video/"))
				? item.capture.artifact?.contentAssetId
				: undefined,
		outcome: args.outcome ?? "copied",
		outputName: args.name,
		outputPath: args.path,
		stagedAssetIds: [],
		// The saved file now owns these assets. Run cleanup must leave them alone.
		capture: item.capture ? { ...item.capture, artifact: null } : null,
		...(item.workId === null ? { attemptExpiresAt: null } : {}),
		...outputDecision,
	});
	await ctx.db.patch("activities", activity._id, {
		progress: { ...activity.progress, completed: activity.progress.completed + 1 },
		deadlineAt: run.fixedDeadline ? activity.deadlineAt : Date.now() + RUN_TIMEOUT_MS,
		updatedAt: Date.now(),
	});
	await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
}

export async function files_transfer_db_fail_copy_item(
	ctx: MutationCtx,
	args: {
		itemId: Id<"files_transfer_items">;
		attempt: number;
		workId?: NonNullable<Doc<"files_transfer_items">["workId"]>;
		errorCode?: string;
		message: string;
	},
) {
	const item = await ctx.db.get("files_transfer_items", args.itemId);
	if (
		!item ||
		item.attempt !== args.attempt ||
		(args.workId !== undefined && item.workId !== args.workId) ||
		item.state !== "copying"
	)
		return;

	const run = await ctx.db.get("files_transfer_runs", item.runId);
	if (!run) return;
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	if (activity.status !== "running") return;

	await files_nodes_content_db_discard_transfer_file_attempt(ctx, args);
	await files_nodes_content_db_discard_transfer_file_capture(ctx, { itemId: item._id });
	await ctx.db.patch("files_transfer_items", item._id, {
		state: "failed",
		errorMessage: args.message,
		errorCode: args.errorCode ?? null,
	});
	if (item.preparation)
		await files_pending_nodes_db_discard(ctx, {
			...run,
			...run.destinationScope,
			...item.preparation,
			expectedRevision: item.preparation.proposalRevision,
		});
	// Keep messages free of names, paths, and file content: run history can outlive source access.
	await ctx.db.patch("activities", activity._id, {
		progress: { ...activity.progress, failed: activity.progress.failed + 1 },
		errorMessage: activity.errorMessage ?? args.message,
		errorCode: "copy_failed",
		updatedAt: Date.now(),
	});
}

async function db_insert_item(
	ctx: MutationCtx,
	args: Pick<
		Doc<"files_transfer_items">,
		| "organizationId"
		| "workspaceId"
		| "runId"
		| "source"
		| "sourceParent"
		| "sourceName"
		| "sourcePath"
		| "targetName"
		| "kind"
		| "parentItemId"
		| "order"
		| "discoveryDone"
	> &
		Partial<Pick<Doc<"files_transfer_items">, "skipReason">>,
) {
	return await ctx.db.insert("files_transfer_items", {
		...args,
		plannedPath: null,
		discoveryCursor: null,
		// An item with a skip reason is skipped from the start, so no later step prepares or copies it.
		state: args.skipReason ? "skipped" : "pending",
		conflictKind: null,
		choice: args.skipReason ? "skip" : null,
		conflictTarget: null,
		conflictVersion: null,
		preparation: null,
		outcome: null,
		cancelReason: null,
		errorCode: null,
		attempt: 0,
		workId: null,
		attemptExpiresAt: null,
		stagedAssetIds: [],
		capture: null,
		billedUserId: null,
		outputTarget: null,
		outputName: null,
		outputPath: null,
		errorMessage: null,
	});
}

async function db_start(
	ctx: MutationCtx,
	args: {
		membership: Doc<"organizations_workspaces_users">;
		sourceMembership: Doc<"organizations_workspaces_users">;
		destinationMembership: Doc<"organizations_workspaces_users">;
		requestId: string;
		kind: Doc<"files_transfer_runs">["kind"];
		sources: files_PendingTarget[];
		sourcePaths?: string[];
		expectedSourceCount?: number;
		targetParent: files_PendingParent;
		targetPath: string;
		targetName: string | null;
		missingParentNames: string[];
		conflictPolicy: Doc<"files_transfer_runs">["conflictPolicy"];
		origin: Doc<"files_transfer_runs">["origin"];
		force?: boolean;
		rename?: Doc<"files_transfer_runs">["rename"];
		/**
		 * A transfer started by a background Bash job hides its Activity from the feed: the job's
		 * own Activity is the one row with the Stop button.
		 */
		feedVisible: boolean;
		executionDeadlineAt?: number;
	},
) {
	const { membership } = args;
	const sourceCount = args.expectedSourceCount ?? args.sources.length;
	if (!args.requestId || args.requestId.length > 128) return Result({ _nay: { message: "Invalid request ID" } });
	if (
		!Number.isSafeInteger(sourceCount) ||
		sourceCount < 1 ||
		args.sources.length === 0 ||
		args.sources.length > sourceCount ||
		args.sources.length > files_TRANSFER_SELECTION_PAGE_SIZE ||
		(args.kind === "copy" && args.expectedSourceCount === undefined)
	)
		return Result({ _nay: { name: "invalid_selection", message: "Invalid source count or selection page size" } });
	if (
		args.missingParentNames.length > 32 ||
		(args.kind === "move" && args.missingParentNames.length > 0) ||
		(args.targetName !== null && sourceCount !== 1)
	)
		return Result({ _nay: { message: "Invalid transfer destination" } });

	const user = await ctx.db.get("users", membership.userId);
	const workspace = await ctx.db.get("organizations_workspaces", membership.workspaceId);
	if (
		!user ||
		user.deletedAt !== undefined ||
		!workspace ||
		workspace.organizationId !== membership.organizationId ||
		workspace.pluginDataPurgeStartedAt !== undefined
	)
		return Result({ _nay: { message: "Permission denied" } });

	if (args.kind === "move" && args.sourceMembership.workspaceId !== args.destinationMembership.workspaceId)
		return Result({
			_nay: {
				name: "cross_workspace_move",
				message:
					"Moves between workspaces are not allowed. Use cp to copy files instead, or cp -R for a folder. The originals will stay in place.",
			},
		});

	const sourceView = args.origin.kind === "agent" ? ("draft" as const) : ("saved" as const);
	if (
		args.force &&
		(args.origin.kind !== "api" ||
			!(await public_api_credentials_db_is_live(ctx, {
				credentialId: args.origin.credentialId,
				userId: membership.userId,
				workspaceId: membership.workspaceId,
				scopes: ["files:write", "files:read-only"],
			})))
	)
		return Result({ _nay: { message: "Permission denied" } });
	const writeContext = await public_api_credentials_db_get_write_context(ctx, {
		credentialId: args.origin.kind === "api" ? args.origin.credentialId : null,
		userId: membership.userId,
		force: args.force,
	});
	const publication = args.origin.kind === "agent" ? ("proposal" as const) : ("saved" as const);
	const scope = {
		organizationId: membership.organizationId,
		workspaceId: membership.workspaceId,
		userId: membership.userId,
	};
	const sourceScope = {
		organizationId: args.sourceMembership.organizationId,
		workspaceId: args.sourceMembership.workspaceId,
		membershipId: args.sourceMembership._id,
		membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, args.sourceMembership),
	};
	const destinationScope = {
		organizationId: args.destinationMembership.organizationId,
		workspaceId: args.destinationMembership.workspaceId,
		membershipId: args.destinationMembership._id,
		membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, args.destinationMembership),
	};

	for (const name of args.missingParentNames) {
		const normalized = files_normalize_name("folder", name);
		if (normalized._nay || normalized._yay !== name) return Result({ _nay: { message: "Invalid folder name" } });
	}
	const newNames = args.targetName === null ? args.missingParentNames : [...args.missingParentNames, args.targetName];
	// A Rename or a Move to a new name (one source) may make an older long path shorter.
	const moveSource =
		args.kind === "move" && args.targetName !== null && !args.rename
			? await files_transfer_status_db_get_entry({
					ctx,
					run: { ...scope, ...sourceScope, sourceView },
					target: args.sources[0]!,
					reader: await files_visible_db_create_reader(ctx, {
						...scope,
						...sourceScope,
						subject: writeContext.subject,
					}),
				})
			: null;
	const tooLong = files_check_name_and_path_length({
		names: newNames,
		path: newNames.reduce(path_join, args.targetPath),
		oldPathLength: args.rename?.source.path.length ?? moveSource?.path.length,
	});
	if (tooLong._nay) return tooLong;

	// Only opting into force changes the request identity.
	const requestHash = await crypto_sha256_hex(
		JSON.stringify([
			args.kind,
			sourceScope,
			destinationScope,
			sourceCount,
			args.sources,
			args.targetParent,
			args.targetPath,
			args.targetName,
			args.missingParentNames,
			args.conflictPolicy,
			args.origin,
			...(args.force === true ? [true] : []),
			args.rename,
			args.executionDeadlineAt !== undefined,
		]),
	);

	const previous = await ctx.db
		.query("files_transfer_runs")
		.withIndex("by_user_workspace_request", (q) =>
			q.eq("userId", membership.userId).eq("workspaceId", membership.workspaceId).eq("requestId", args.requestId),
		)
		.unique();
	if (previous) {
		if (previous.requestHash !== requestHash)
			return Result({
				_nay: { name: "request_changed", message: "This request ID was already used for another transfer" },
			});
		const activity = await files_transfer_status_db_require_activity(ctx, previous._id);
		return Result({ _yay: { runId: previous._id, activityId: activity._id } });
	}

	if (!args.rename) {
		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: membership.userId });
		if (rateLimit) {
			return Result({
				_nay: { name: "rate_limited", message: rateLimit.message, data: { retryAfterMs: rateLimit.retryAfterMs } },
			});
		}
	}

	const activeActivity = args.rename ? null : await files_transfer_status_db_get_current_activity(ctx, scope);
	if (activeActivity && activeActivity.source.kind === "files_transfer_run")
		return Result({
			_nay: {
				name: "busy",
				message: "A transfer is already running in this workspace",
				data: { runId: activeActivity.source.id, activityId: activeActivity._id },
			},
		});

	if (!args.rename) {
		const destination = await db_get_destination(ctx, {
			run: { ...scope, sourceView, destinationScope },
			membership: args.destinationMembership,
			writeContext,
			parent: args.targetParent,
			expectedPath: args.targetPath,
		});
		if (destination._nay) return destination;
	}

	const now = Date.now();
	if (
		args.executionDeadlineAt !== undefined &&
		(!Number.isFinite(args.executionDeadlineAt) || args.executionDeadlineAt <= now)
	)
		return Result({ _nay: { name: "timed_out", message: "Transfer timed out" } });

	const membershipLifetime = await organizations_membership_lifetimes_db_ensure(ctx, membership);
	const runId = await ctx.db.insert("files_transfer_runs", {
		...scope,
		sourceScope,
		destinationScope,
		requestId: args.requestId,
		requestHash,
		kind: args.kind,
		sourceView,
		publication,
		origin: args.origin,
		force: args.force ?? false,
		...(args.rename ? { rename: args.rename } : {}),
		targetParent: args.targetParent,
		targetPath: args.targetPath,
		targetName: args.targetName,
		missingParentNames: args.missingParentNames,
		preparedParent: null,
		fixedDeadline: args.executionDeadlineAt !== undefined,
		conflictPolicy: args.conflictPolicy,
		step: "uploading",
		selection: { expectedCount: sourceCount, count: args.sources.length, cursor: -1 },
		planCursor: null,
		reserveCursor: null,
		retryOf: null,
		retryCursor: null,
		revision: 0,
		inFlight: 0,
		applyToRemaining: { file: null, folder: null },
	});

	for (const [order, source] of args.sources.entries()) {
		await ctx.db.insert("files_transfer_selection_items", {
			runId,
			order,
			source,
			path: args.sourcePaths?.[order] ?? null,
			kind: null,
		});
	}

	const activityId = await activities_db_start(ctx, {
		...scope,
		membershipId: membership._id,
		membershipLifetime,
		status: "queued",
		visibility: "requester",
		feedVisible: args.feedVisible,
		source: { kind: "files_transfer_run", id: runId, transferKind: args.kind, isRename: Boolean(args.rename) },
		progress: {
			unit: "files",
			discovered: 0,
			total: null,
			completed: 0,
			skipped: 0,
			failed: 0,
			blocked: 0,
			canceled: 0,
		},
		resultKind: publication === "proposal" ? "ready_for_review" : "saved",
		title: args.rename ? "Rename item" : args.kind === "move" ? "Move files" : "Copy files",
		targets: [],
		deadlineAt: args.executionDeadlineAt ?? now + RUN_TIMEOUT_MS,
		now,
	});
	if (sourceView === "draft") {
		const run = (await ctx.db.get("files_transfer_runs", runId))!;
		for (const source of args.sources) await db_hold_proposal({ ctx, run, target: source, role: "source" });
		if (args.targetParent.kind === "private")
			await db_hold_proposal({ ctx, run, target: args.targetParent, role: "destination_parent" });
	}

	return Result({ _yay: { runId, activityId } });
}

/**
 * Start a Move or Copy for a personal API key. The caller resolved and checked the paths as the key.
 * At most `files_TRANSFER_SELECTION_PAGE_SIZE` sources, so the whole selection fits in one page and
 * the run starts at once.
 */
export async function files_transfer_db_start_for_api(
	ctx: MutationCtx,
	args: {
		membership: Doc<"organizations_workspaces_users">;
		requestId: string;
		kind: Doc<"files_transfer_runs">["kind"];
		sources: files_PendingTarget[];
		sourcePaths?: string[];
		targetParent: files_PendingParent;
		targetPath: string;
		targetName: string | null;
		conflictPolicy: Doc<"files_transfer_runs">["conflictPolicy"];
		origin: Extract<Doc<"files_transfer_runs">["origin"], { kind: "api" }>;
		force?: boolean;
	},
) {
	const started = await db_start(ctx, {
		...args,
		sourceMembership: args.membership,
		destinationMembership: args.membership,
		// A saved copy plans its top items into `targetParent`, so that folder must already exist.
		missingParentNames: [],
		expectedSourceCount: args.sources.length,
		feedVisible: true,
	});
	if (started._nay) return started;

	const run = (await ctx.db.get("files_transfer_runs", started._yay.runId))!;
	const sealed = await db_seal({ ctx, run });
	if (sealed._nay) return sealed;
	return started;
}

export async function files_transfer_db_start_rename(
	ctx: MutationCtx,
	args: {
		membership: Doc<"organizations_workspaces_users">;
		requestId: string;
		nodeId: Id<"files_nodes">;
		path: string;
	},
) {
	const { membership } = args;
	const previous = await ctx.db
		.query("files_transfer_runs")
		.withIndex("by_user_workspace_request", (q) =>
			q.eq("userId", membership.userId).eq("workspaceId", membership.workspaceId).eq("requestId", args.requestId),
		)
		.unique();
	if (previous) {
		const item = await ctx.db
			.query("files_transfer_items")
			.withIndex("by_run_order", (q) => q.eq("runId", previous._id))
			.first();
		if (
			previous.origin.kind !== "rename" ||
			!previous.rename ||
			item?.source.kind !== "saved" ||
			item.source.id !== args.nodeId ||
			previous.rename.inputPath !== files_normalize_special_node_path(item.kind, args.path)
		)
			return Result({
				_nay: { name: "request_changed", message: "This request ID was already used for another transfer" },
			});
		const activity = await files_transfer_status_db_require_activity(ctx, previous._id);
		if (!(await db_get_run_memberships({ ctx, run: previous, activity })))
			return Result({ _nay: { message: "Permission denied" } });
		return Result({ _yay: { runId: previous._id, activityId: activity._id } });
	}
	const source = await files_saved_placement_db_get_node(ctx.db, args.nodeId);
	if (!source || source.organizationId !== membership.organizationId || source.workspaceId !== membership.workspaceId)
		return Result({ _nay: { message: "Not found" } });
	const authorized = await access_control_db_authorize_membership(ctx, {
		userAuth: { id: membership.userId },
		membership,
		permission: "content.write",
		fileNode: source,
	});
	if (authorized._nay) return authorized;
	// Trash items stay as they were at delete time, like in the Windows Recycle Bin and the macOS Trash.
	if (source.archiveOperationId !== null)
		return Result({ _nay: { name: "nay", message: "This item is in Trash. Restore it before you rename it." } });
	const writable = await files_nodes_db_require_user_writable(ctx, { node: source, userId: membership.userId });
	if (writable._nay) return writable;
	const parent =
		source.parentId === files_ROOT_ID ? null : await files_saved_placement_db_get_node(ctx.db, source.parentId);
	if (parent) {
		const parentWritable = await files_nodes_db_require_user_writable(ctx, { node: parent, userId: membership.userId });
		// The refusal is about the folder, not the renamed item.
		if (parentWritable._nay?.name === "read_only")
			return Result({ _nay: { name: "read_only", message: "Its folder is read-only. Unlock it, then try again." } });
		if (parentWritable._nay) return parentWritable;
	}
	const inputPath = files_normalize_special_node_path(source.kind, args.path);
	const segments = path_extract_segments_from(inputPath);
	const name =
		source.kind === "file"
			? files_normalize_file_rename_name(segments.at(-1) ?? "")
			: files_normalize_name("folder", segments.at(-1) ?? "");
	if (name._nay) return name;
	if (name._yay !== segments.at(-1)) return Result({ _nay: { message: "The destination name is not valid." } });
	for (const segment of segments.slice(0, -1)) {
		const valid = files_normalize_name("folder", segment);
		if (valid._nay) return valid;
		if (valid._yay !== segment) return Result({ _nay: { message: "Invalid folder name" } });
	}
	if (segments.length === 1 && name._yay === source.name) return Result({ _yay: null });
	if (segments.length === 1) {
		const occupant = await files_saved_placement_db_get_slot(ctx.db, {
			...membership,
			parentId: source.parentId,
			name: name._yay,
		});
		if (occupant && occupant._id !== source._id) {
			const allowed = await access_control_db_authorize_membership(ctx, {
				userAuth: { id: membership.userId },
				membership,
				permission: "content.write",
				fileNode: occupant,
			});
			if (allowed._nay) return Result({ _nay: { name: "nay", message: "Permission denied" } });
			return Result({ _nay: { name: "nay", message: "Path already exists" } });
		}
	}
	// Parent segments are resolved by the worker. The accepted source stays pinned.
	const started = await db_start(ctx, {
		membership,
		sourceMembership: membership,
		destinationMembership: membership,
		requestId: args.requestId,
		kind: "move",
		sources: [{ kind: "saved", id: source._id }],
		targetParent: source.parentId === files_ROOT_ID ? { kind: "root" } : { kind: "saved", id: source.parentId },
		targetPath: parent?.path ?? "/",
		targetName: name._yay,
		missingParentNames: [],
		conflictPolicy: { file: "ask", folder: "ask" },
		origin: { kind: "rename" },
		feedVisible: true,
		rename: {
			inputPath,
			source: {
				parentId: source.parentId,
				name: source.name,
				path: source.path,
			},
			parentPath: parent?.path ?? "/",
		},
	});
	if (started._nay) return started;
	await db_insert_item(ctx, {
		organizationId: membership.organizationId,
		workspaceId: membership.workspaceId,
		runId: started._yay.runId,
		source: { kind: "saved", id: source._id },
		sourceParent: source.parentId === files_ROOT_ID ? { kind: "root" } : { kind: "saved", id: source.parentId },
		sourceName: source.name,
		sourcePath: source.path,
		targetName: name._yay,
		kind: source.kind,
		parentItemId: null,
		order: 0,
		discoveryDone: true,
	});
	await ctx.db.patch("files_transfer_runs", started._yay.runId, {
		step: "apply",
		selection: { expectedCount: 1, count: 1, cursor: 0 },
	});
	const activity = await files_transfer_status_db_require_activity(ctx, started._yay.runId);
	await ctx.db.patch("activities", activity._id, { progress: { ...activity.progress, discovered: 1, total: 1 } });
	await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: started._yay.runId });
	return started;
}

export const accept_input = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		requestId: v.string(),
		kind: doc(app_convex_schema, "files_transfer_runs").fields.kind,
		expectedSourceCount: v.optional(v.number()),
		sourceIds: v.array(v.id("files_nodes")),
		targetParentId: v.union(v.id("files_nodes"), v.literal(files_ROOT_ID)),
	},
	returns: v_result({
		_yay: v.object({ runId: v.id("files_transfer_runs"), activityId: v.id("activities") }),
		// A busy transfer answers its run, and the rate limit answers its wait.
		_nay: {
			data: v.union(
				v.object({ runId: v.id("files_transfer_runs"), activityId: v.id("activities") }),
				v.object({ retryAfterMs: v.number() }),
			),
		},
	}),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) return Result({ _nay: { message: "Unauthenticated" } });
		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) return Result({ _nay: { message: "Unauthorized" } });
		const target =
			args.targetParentId === files_ROOT_ID
				? null
				: await files_saved_placement_db_get_node(ctx.db, args.targetParentId);
		const started = await db_start(ctx, {
			membership,
			sourceMembership: membership,
			destinationMembership: membership,
			requestId: args.requestId,
			kind: args.kind,
			expectedSourceCount: args.expectedSourceCount,
			sources: args.sourceIds.map((id) => ({ kind: "saved", id })),
			targetParent:
				args.targetParentId === files_ROOT_ID ? { kind: "root" } : { kind: "saved", id: args.targetParentId },
			targetPath: target?.path ?? "/",
			targetName: null,
			missingParentNames: [],
			conflictPolicy: { file: "ask", folder: "ask" },
			origin: { kind: "clipboard" },
			feedVisible: true,
		});
		if (started._nay) return started;
		const run = (await ctx.db.get("files_transfer_runs", started._yay.runId))!;
		const accepted = await db_accept_complete_move({ ctx, run });
		if (accepted._nay) return accepted;
		return started;
	},
});

export const start_for_agent = internalMutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		threadId: v.id("ai_chat_threads"),
		sourceWorkspace: v.union(v.literal("current"), v.literal("personal")),
		destinationWorkspace: v.union(v.literal("current"), v.literal("personal")),
		invocation: v.optional(
			v.object({ id: v.id("ai_chat_bash_invocations"), commandNumber: v.number(), workId: v.optional(vWorkId) }),
		),
		requestId: v.string(),
		kind: doc(app_convex_schema, "files_transfer_runs").fields.kind,
		expectedSourceCount: v.optional(v.number()),
		sources: v.array(files_pending_target_validator),
		targetParent: files_pending_parent_validator,
		targetPath: v.string(),
		targetName: v.union(v.string(), v.null()),
		missingParentNames: v.array(v.string()),
		conflictPolicy: doc(app_convex_schema, "files_transfer_runs").fields.conflictPolicy,
		executionDeadlineAt: v.optional(v.number()),
	},
	returns: v_result({
		_yay: v.object({ runId: v.id("files_transfer_runs"), activityId: v.id("activities") }),
		// A busy transfer answers its run, and the rate limit answers its wait.
		_nay: {
			data: v.union(
				v.object({ runId: v.id("files_transfer_runs"), activityId: v.id("activities") }),
				v.object({ retryAfterMs: v.number() }),
			),
		},
	}),
	handler: async (ctx, args) => {
		const membership = await ctx.db.get("organizations_workspaces_users", args.membershipId);
		const thread = await ctx.db.get("ai_chat_threads", args.threadId);
		if (
			!membership?.active ||
			!thread ||
			thread.deletingAt !== undefined ||
			thread.copyingAt !== undefined ||
			thread.createdBy !== membership.userId ||
			thread.organizationId !== membership.organizationId ||
			thread.workspaceId !== membership.workspaceId
		)
			return Result({ _nay: { message: "Unauthorized" } });

		const invocation = args.invocation ? await ctx.db.get("ai_chat_bash_invocations", args.invocation.id) : null;
		if (
			args.invocation &&
			(!invocation ||
				invocation.membershipId !== membership._id ||
				invocation.userId !== membership.userId ||
				invocation.threadId !== thread._id ||
				invocation.organizationId !== membership.organizationId ||
				invocation.workspaceId !== membership.workspaceId)
		)
			return Result({ _nay: { message: "Unauthorized" } });

		const existing = args.invocation
			? await ai_chat_files_db_get_bash_transfer(ctx, {
					invocationId: args.invocation.id,
					commandNumber: args.invocation.commandNumber,
				})
			: null;
		const job = args.invocation?.workId
			? {
					invocationId: args.invocation.id,
					commandNumber: args.invocation.commandNumber,
					workId: args.invocation.workId,
				}
			: null;
		const admission = job ? await ai_chat_files_db_check_copy_admission(ctx, job) : null;
		if (admission?._nay) return admission;
		const checkpoint = admission?._yay.checkpoint;
		if (
			(checkpoint &&
				(args.kind !== (checkpoint.command === "mv" ? "move" : "copy") || checkpoint.phase !== "admitting")) ||
			(!job && invocation?.job?.copy && invocation.job.copy.commandNumber === args.invocation?.commandNumber)
		)
			return Result({ _nay: { name: "stale_job", message: "This Copy must use its current Bash job checkpoint." } });
		if (
			invocation &&
			!existing &&
			(invocation.status !== "running" || (!job && invocation.transferDeadlineAt <= Date.now()))
		)
			return Result({ _nay: { name: "timed_out", message: "This Bash call has ended. Start a new command." } });
		// A user stop does not change the row status, so the flag is checked on its own.
		if (invocation?.job && !existing && invocation.job.stopRequestedAt !== null)
			return Result({ _nay: { name: "stopped", message: "This job is stopping. No new transfer can start." } });

		const agentSource = {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			userId: membership.userId,
			threadId: thread._id,
			membershipId: membership._id,
			membershipLifetime:
				invocation?.membershipLifetime ?? (await organizations_membership_lifetimes_db_ensure(ctx, membership)),
		};
		const source = await ai_chat_workspaces_db_resolve(ctx, { source: agentSource, workspace: args.sourceWorkspace });
		if (source._nay) return source;
		const destination = await ai_chat_workspaces_db_resolve(ctx, {
			source: agentSource,
			workspace: args.destinationWorkspace,
		});
		if (destination._nay) return destination;
		const sourceMembership = (await ctx.db.get("organizations_workspaces_users", source._yay.membershipId))!;
		const destinationMembership = (await ctx.db.get("organizations_workspaces_users", destination._yay.membershipId))!;
		if (checkpoint?.phase === "admitting") {
			const sourceScope = {
				organizationId: sourceMembership.organizationId,
				workspaceId: sourceMembership.workspaceId,
				membershipId: sourceMembership._id,
				membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, sourceMembership),
			};
			const destinationScope = {
				organizationId: destinationMembership.organizationId,
				workspaceId: destinationMembership.workspaceId,
				membershipId: destinationMembership._id,
				membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, destinationMembership),
			};
			if (
				compareValues(checkpoint.sourceScope, sourceScope) !== 0 ||
				compareValues(checkpoint.destinationScope, destinationScope) !== 0 ||
				checkpoint.sourceWorkspace !== args.sourceWorkspace ||
				checkpoint.destinationWorkspace !== args.destinationWorkspace ||
				checkpoint.expectedSourceCount !== args.expectedSourceCount ||
				args.sources.length !== 1 ||
				compareValues(checkpoint.targetParent, args.targetParent) !== 0 ||
				checkpoint.targetPath !== args.targetPath ||
				checkpoint.targetName !== args.targetName ||
				compareValues(checkpoint.missingParentNames, args.missingParentNames) !== 0 ||
				compareValues(checkpoint.conflictPolicy, args.conflictPolicy) !== 0 ||
				(checkpoint.runId !== null && checkpoint.runId !== existing?.runId)
			)
				return Result({ _nay: { name: "request_changed", message: "Copy no longer matches the saved Bash input." } });
			const sources = await ai_chat_files_db_check_copy_sources(ctx, { ...job!, offset: 0, sources: args.sources });
			if (sources._nay) return sources;
		}

		const started = await db_start(ctx, {
			...args,
			membership,
			sourceMembership,
			destinationMembership,
			requestId: args.invocation ? `${args.invocation.id}:${args.invocation.commandNumber}` : args.requestId,
			executionDeadlineAt: job ? undefined : (invocation?.transferDeadlineAt ?? args.executionDeadlineAt),
			origin: { kind: "agent", threadId: args.threadId },
			// One command must not make two feed rows: a job's copy hides behind the job's Activity.
			feedVisible: !invocation?.job,
		});
		if (started._nay || !args.invocation) return started;

		const linked = await ai_chat_files_db_link_bash_transfer(ctx, {
			invocationId: args.invocation.id,
			commandNumber: args.invocation.commandNumber,
			...started._yay,
		});
		// The receipt and accepted run must commit together.
		if (linked._nay) throw convex_error(linked._nay);
		if (job) {
			await ctx.db.patch("files_transfer_runs", started._yay.runId, {
				bashJob: { invocationId: job.invocationId, commandNumber: job.commandNumber },
			});
			await ai_chat_files_db_link_copy_admission(ctx, { ...job, runId: started._yay.runId });
		}

		return started;
	},
});

async function db_get_agent_run(
	ctx: QueryCtx | MutationCtx,
	args: {
		membershipId: Id<"organizations_workspaces_users">;
		threadId: Id<"ai_chat_threads">;
		runId: Id<"files_transfer_runs">;
	},
) {
	const membership = await ctx.db.get("organizations_workspaces_users", args.membershipId);
	const thread = await ctx.db.get("ai_chat_threads", args.threadId);
	const run = await ctx.db.get("files_transfer_runs", args.runId);
	if (
		!membership?.active ||
		!thread ||
		thread.deletingAt !== undefined ||
		thread.copyingAt !== undefined ||
		!run ||
		thread.createdBy !== membership.userId ||
		thread.organizationId !== membership.organizationId ||
		thread.workspaceId !== membership.workspaceId ||
		run.userId !== membership.userId ||
		run.organizationId !== membership.organizationId ||
		run.workspaceId !== membership.workspaceId
	)
		return null;
	return run;
}

async function db_check_copy_job(args: {
	ctx: QueryCtx | MutationCtx;
	run: Doc<"files_transfer_runs">;
	job?: { invocationId: Id<"ai_chat_bash_invocations">; commandNumber: number; workId: WorkId };
}) {
	const { ctx, run, job } = args;

	if (!run.bashJob && !job) return Result({ _yay: null });
	if (!job || run.bashJob?.invocationId !== job.invocationId || run.bashJob.commandNumber !== job.commandNumber)
		return Result({ _nay: { name: "stale_job", message: "This Copy must use its current Bash job checkpoint." } });
	const checked = await ai_chat_files_db_check_copy_admission(ctx, job);
	if (checked._nay) return checked;
	if (checked._yay.checkpoint.runId !== run._id)
		return Result({ _nay: { name: "stale_job", message: "This Bash Copy checkpoint belongs to another transfer." } });
	return Result({ _yay: null });
}

async function db_append_sources(args: {
	ctx: MutationCtx;
	run: Doc<"files_transfer_runs">;
	offset: number;
	sources: files_PendingTarget[];
	job?: { invocationId: Id<"ai_chat_bash_invocations">; commandNumber: number; workId: WorkId };
}) {
	const { ctx, run } = args;

	const job = await db_check_copy_job({ ctx, run, job: args.job });
	if (job._nay) return job;
	if (args.job) {
		const sources = await ai_chat_files_db_check_copy_sources(ctx, {
			...args.job,
			offset: args.offset,
			sources: args.sources,
		});
		if (sources._nay) return sources;
	}
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	if (!(await db_get_run_memberships({ ctx, run, activity })))
		return Result({ _nay: { message: "Permission denied" } });
	if (
		!run.selection ||
		!Number.isSafeInteger(args.offset) ||
		args.offset < 0 ||
		args.offset > run.selection.count ||
		args.sources.length < 1 ||
		args.sources.length > files_TRANSFER_SELECTION_PAGE_SIZE ||
		args.offset + args.sources.length > run.selection.expectedCount
	)
		return Result({ _nay: { name: "invalid_selection", message: "Invalid source page position or size" } });

	if (args.offset < run.selection.count) {
		const existing = await ctx.db
			.query("files_transfer_selection_items")
			.withIndex("by_run_order", (q) =>
				q
					.eq("runId", run._id)
					.gte("order", args.offset)
					.lt("order", args.offset + args.sources.length),
			)
			.take(files_TRANSFER_SELECTION_PAGE_SIZE);
		if (
			existing.length !== args.sources.length ||
			existing.some((item, index) => {
				const source = args.sources[index]!;
				return item.source.kind !== source.kind || item.source.id !== source.id;
			})
		)
			return Result({
				_nay: { name: "request_changed", message: "This source page was already sent with different items" },
			});
		return Result({ _yay: null });
	}
	if (run.step !== "uploading")
		return Result({ _nay: { name: "selection_sealed", message: "This transfer selection is already closed" } });
	const now = Date.now();
	if (!activities_is_active(activity.status) || activity.status === "stopping" || activity.deadlineAt <= now)
		return Result({ _nay: { name: "timed_out", message: "This Copy request has ended" } });
	for (const [index, source] of args.sources.entries()) {
		await ctx.db.insert("files_transfer_selection_items", {
			runId: run._id,
			order: args.offset + index,
			source,
			path: null,
			kind: null,
		});
		if (run.sourceView === "draft") await db_hold_proposal({ ctx, run, target: source, role: "source" });
	}
	await ctx.db.patch("files_transfer_runs", run._id, {
		selection: { ...run.selection, count: run.selection.count + args.sources.length },
	});
	await ctx.db.patch("activities", activity._id, {
		deadlineAt: run.fixedDeadline ? activity.deadlineAt : now + RUN_TIMEOUT_MS,
		updatedAt: now,
	});
	return Result({ _yay: null });
}

async function db_seal(args: {
	ctx: MutationCtx;
	run: Doc<"files_transfer_runs">;
	job?: { invocationId: Id<"ai_chat_bash_invocations">; commandNumber: number; workId: WorkId };
}) {
	const { ctx, run, job } = args;

	const checked = await db_check_copy_job({ ctx, run, job });
	if (checked._nay) return checked;
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	const memberships = await db_get_run_memberships({ ctx, run, activity });
	if (!memberships) return Result({ _nay: { message: "Permission denied" } });
	if (!run.selection) return Result({ _nay: { name: "invalid_selection", message: "This transfer has no selection" } });
	if (run.step !== "uploading") return Result({ _yay: null });
	if (run.selection.count !== run.selection.expectedCount)
		return Result({ _nay: { name: "incomplete_selection", message: "Send all sources before starting the transfer" } });
	const now = Date.now();
	if (!activities_is_active(activity.status) || activity.status === "stopping" || activity.deadlineAt <= now)
		return Result({ _nay: { name: "timed_out", message: "This Copy request has ended" } });
	await ctx.db.patch("files_transfer_runs", run._id, { step: "select" });
	await ctx.db.patch("activities", activity._id, {
		deadlineAt: run.fixedDeadline ? activity.deadlineAt : now + RUN_TIMEOUT_MS,
		updatedAt: now,
	});
	const selection =
		run.kind === "copy" && run.publication === "saved"
			? await ctx.db
					.query("files_transfer_selection_items")
					.withIndex("by_run_order", (q) => q.eq("runId", run._id))
					.collect()
			: [];
	// A Bash copy writes proposals, not saved files, so it takes no op and never waits.
	if (
		run.kind === "copy" &&
		run.publication === "saved" &&
		(await db_insert_copy_op(ctx, { run, sources: selection.map((item) => item.source), now }))
	) {
		// A waiting paste shows no card until it starts.
		await ctx.db.patch("activities", activity._id, { feedVisible: false });
	} else if (
		run.kind === "move" &&
		run.origin.kind === "clipboard" &&
		(await files_pending_overlay_db_can_join_step(ctx))
	) {
		await db_advance(ctx, { runId: run._id }, memberships);
	} else {
		await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
	}
	if (job)
		await ai_chat_files_db_seal_copy_admission(ctx, {
			...job,
			runId: run._id,
			deadlineAt: run.fixedDeadline ? activity.deadlineAt : now + RUN_TIMEOUT_MS,
			now,
		});
	return Result({ _yay: null });
}

async function db_accept_complete_move(args: { ctx: MutationCtx; run: Doc<"files_transfer_runs"> }) {
	const { ctx, run } = args;
	if (
		run.kind !== "move" ||
		run.origin.kind !== "clipboard" ||
		run.step !== "uploading" ||
		!run.selection ||
		run.selection.count !== run.selection.expectedCount
	)
		return Result({ _yay: null });
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	// Exact accepted replays never restart a stopped or finished run.
	if (!activities_is_active(activity.status) || activity.status === "stopping") return Result({ _yay: null });
	return await db_seal(args);
}

export const append_input = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		runId: v.id("files_transfer_runs"),
		offset: v.number(),
		sourceIds: v.array(v.id("files_nodes")),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const owned = await files_transfer_status_db_get_owned_run(ctx, args);
		if (owned._nay) return owned;
		const appended = await db_append_sources({
			ctx,
			run: owned._yay.run,
			offset: args.offset,
			sources: args.sourceIds.map((id) => ({ kind: "saved", id })),
		});
		if (appended._nay) return appended;
		// The accepted page changed the count in this transaction.
		const run = (await ctx.db.get("files_transfer_runs", args.runId))!;
		return await db_accept_complete_move({ ctx, run });
	},
});

export const seal = mutation({
	args: { membershipId: v.id("organizations_workspaces_users"), runId: v.id("files_transfer_runs") },
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const owned = await files_transfer_status_db_get_owned_run(ctx, args);
		if (owned._nay) return owned;
		return await db_seal({ ctx, run: owned._yay.run });
	},
});

export const append_sources_for_agent = internalMutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		threadId: v.id("ai_chat_threads"),
		runId: v.id("files_transfer_runs"),
		offset: v.number(),
		sources: v.array(files_pending_target_validator),
		job: v.optional(
			v.object({ invocationId: v.id("ai_chat_bash_invocations"), commandNumber: v.number(), workId: vWorkId }),
		),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const run = await db_get_agent_run(ctx, args);
		if (!run) return Result({ _nay: { message: "Not found" } });
		return await db_append_sources({ ctx, run, ...args });
	},
});

export const seal_for_agent = internalMutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		threadId: v.id("ai_chat_threads"),
		runId: v.id("files_transfer_runs"),
		job: v.optional(
			v.object({ invocationId: v.id("ai_chat_bash_invocations"), commandNumber: v.number(), workId: vWorkId }),
		),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const run = await db_get_agent_run(ctx, args);
		if (!run) return Result({ _nay: { message: "Not found" } });
		return await db_seal({ ctx, run, job: args.job });
	},
});

/**
 * The lane check a background Bash job polls before it starts a copy: one transfer per user and
 * workspace, and four jobs can share that lane. This query never charges the rate limiter, unlike
 * a refused `start_for_agent`. Fenced like `db_get_agent_run`.
 */
export const get_current_activity_for_agent = internalQuery({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		threadId: v.id("ai_chat_threads"),
	},
	returns: v.union(
		v.object({
			activityId: v.id("activities"),
			status: doc(app_convex_schema, "activities").fields.status,
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const membership = await ctx.db.get("organizations_workspaces_users", args.membershipId);
		const thread = await ctx.db.get("ai_chat_threads", args.threadId);
		if (
			!membership?.active ||
			!thread ||
			thread.deletingAt !== undefined ||
			thread.copyingAt !== undefined ||
			thread.createdBy !== membership.userId ||
			thread.organizationId !== membership.organizationId ||
			thread.workspaceId !== membership.workspaceId
		)
			return null;
		const activity = await files_transfer_status_db_get_current_activity(ctx, {
			userId: membership.userId,
			workspaceId: membership.workspaceId,
		});
		return activity ? { activityId: activity._id, status: activity.status } : null;
	},
});

export const get_for_agent = internalQuery({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		threadId: v.id("ai_chat_threads"),
		runId: v.id("files_transfer_runs"),
	},
	returns: v.union(
		v.object({
			runId: v.id("files_transfer_runs"),
			publication: doc(app_convex_schema, "files_transfer_runs").fields.publication,
			step: doc(app_convex_schema, "files_transfer_runs").fields.step,
			selection: v.union(v.object({ expectedCount: v.number(), count: v.number() }), v.null()),
			activity: doc(app_convex_schema, "activities"),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const run = await db_get_agent_run(ctx, args);
		if (!run) return null;
		return {
			runId: run._id,
			publication: run.publication,
			step: run.step,
			selection: run.selection ? { expectedCount: run.selection.expectedCount, count: run.selection.count } : null,
			activity: await files_transfer_status_db_require_activity(ctx, run._id),
		};
	},
});

/**
 * The first 100 items a Copy skipped because its user cannot open them, in discovery order. Bash
 * prints one "Permission denied" line for each, and one line without a count when there are more:
 * the run's `skipped` count also holds `cp -n` skips. Pass failed to read actual per-item errors.
 */
export const list_denied_for_agent = internalQuery({
	args: {
		failed: v.optional(v.boolean()),
		membershipId: v.id("organizations_workspaces_users"),
		threadId: v.id("ai_chat_threads"),
		runId: v.id("files_transfer_runs"),
	},
	returns: v.union(
		v.object({
			items: v.array(
				v.object({
					path: v.string(),
					kind: v.union(v.literal("folder"), v.literal("file")),
					message: v.optional(v.string()),
				}),
			),
			isDone: v.boolean(),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const run = await db_get_agent_run(ctx, args);
		if (!run) return null;
		const items = ctx.db.query("files_transfer_items");
		const query = args.failed
			? items.withIndex("by_run_state_order", (q) => q.eq("runId", run._id).eq("state", "failed"))
			: items.withIndex("by_run_skipReason_order", (q) => q.eq("runId", run._id).eq("skipReason", "permission_denied"));
		const page = await query.paginate({ numItems: 100, cursor: null });
		return {
			items: page.page.map((item) => ({
				path: item.sourcePath,
				kind: item.kind,
				...(args.failed ? { message: item.errorMessage ?? "Copy failed" } : {}),
			})),
			isDone: page.isDone,
		};
	},
});

export const stop_for_agent = internalMutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		threadId: v.id("ai_chat_threads"),
		runId: v.id("files_transfer_runs"),
		reason: v.union(v.literal("user"), v.literal("timeout")),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const run = await db_get_agent_run(ctx, args);
		if (!run) return Result({ _nay: { message: "Not found" } });
		await files_transfer_db_request_stop(ctx, { runId: run._id, reason: args.reason, now: Date.now() });
		return Result({ _yay: null });
	},
});

export const resolve_conflicts = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		runId: v.id("files_transfer_runs"),
		revision: v.number(),
		choices: v.array(
			v.object({
				itemId: v.id("files_transfer_items"),
				choice: v.union(v.literal("keep_both"), v.literal("skip"), v.literal("replace")),
				reviewedTarget: v.optional(files_pending_target_validator),
				reviewedVersion: v.optional(v.union(files_transfer_source_version_validator, v.null())),
			}),
		),
		applyToRemaining: doc(app_convex_schema, "files_transfer_runs").fields.applyToRemaining,
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const owned = await files_transfer_status_db_get_owned_run(ctx, args);
		if (owned._nay) return owned;

		const { run } = owned._yay;
		// A person never merges a pasted folder into another folder. Only a Bash copy merges.
		if (args.applyToRemaining.folder === "merge")
			return Result({ _nay: { message: "A pasted folder cannot merge into another folder" } });
		const activity = await files_transfer_status_db_require_activity(ctx, run._id);
		// The revision pins the conflict set the user reviewed; a new conflict bumps it.
		if (activity.status !== "awaiting_input" || run.revision !== args.revision)
			return Result({ _nay: { message: "The conflicts changed. Review them again." } });
		if (!(await db_get_run_memberships({ ctx, run, activity })))
			return Result({ _nay: { message: "Permission denied" } });
		if (activity.deadlineAt <= Date.now()) {
			await files_transfer_db_request_stop(ctx, { runId: run._id, reason: "timeout", now: Date.now() });
			return Result({ _nay: { message: "Paste timed out" } });
		}

		if (
			args.choices.length === 0 ||
			args.choices.length > files_transfer_status_MAX_SELECTED_NODES ||
			new Set(args.choices.map((choice) => choice.itemId)).size !== args.choices.length
		) {
			return Result({ _nay: { message: "Choose how to handle each conflict" } });
		}

		const items = await Promise.all(args.choices.map((choice) => ctx.db.get("files_transfer_items", choice.itemId)));
		const reader = await files_visible_db_create_reader(ctx, { ...run, ...run.destinationScope });
		for (const [index, item] of items.entries()) {
			// Only a name conflict accepts keep_both; a changed source or destination can only be skipped.
			if (
				!item ||
				item.runId !== run._id ||
				item.state !== "conflict" ||
				(item.conflictKind !== "name_conflict" && args.choices[index]!.choice !== "skip")
			) {
				return Result({ _nay: { message: "The conflicts changed. Review them again." } });
			}
			const choice = args.choices[index]!;
			if (choice.choice === "replace") {
				if (
					(item.kind !== "file" && run.kind !== "move") ||
					!choice.reviewedTarget ||
					!item.conflictTarget ||
					choice.reviewedTarget.kind !== item.conflictTarget.kind ||
					choice.reviewedTarget.id !== item.conflictTarget.id ||
					choice.reviewedVersion === undefined ||
					!files_transfer_source_versions_equal(choice.reviewedVersion, item.conflictVersion)
				)
					return Result({ _nay: { message: "Review this exact destination before replacing it" } });
				// Compare the same saved or draft view that recorded this conflict.
				const current = await files_transfer_status_db_get_entry({
					ctx,
					run: { ...run, ...run.destinationScope },
					target: item.conflictTarget,
					reader,
				});
				if (
					!current ||
					!files_transfer_source_versions_equal(
						await files_transfer_db_get_entry_version(ctx, current),
						choice.reviewedVersion,
					)
				)
					return Result({ _nay: { message: "The destination changed. Review it again." } });
				// A Move replaces only an empty folder. Refuse here, so the item keeps Keep both and Skip.
				if (current.kind === "saved" && current.node.kind === "folder") {
					const folder = current.node;
					const child = await ctx.db
						.query("files_nodes")
						.withIndex("by_organization_workspace_parent_archiveOperation_name", (q) =>
							q
								.eq("organizationId", folder.organizationId)
								.eq("workspaceId", folder.workspaceId)
								.eq("moveCohortId", undefined)
								.eq("parentId", folder._id)
								.eq("archiveOperationId", null),
						)
						.first();
					// Another Move takes its children out of the normal docs until it ends. Check the places of
					// the view that readers see now too, or a full folder would look empty.
					const view = child ? null : await files_saved_placement_db_get_view(ctx.db, folder);
					const cohortId = view?.cohortId;
					const moveView = view?.view;
					const placedChild =
						cohortId && moveView
							? await ctx.db
									.query("files_saved_places")
									.withIndex("by_view_parent_archive_name", (q) =>
										q
											.eq("cohortId", cohortId)
											.eq("view", moveView)
											.eq("parentId", folder._id)
											.eq("archiveOperationId", null),
									)
									.first()
							: null;
					if (child || placedChild)
						return Result({ _nay: { message: "Cannot replace a folder that is not empty. Keep both or skip it." } });
				}
			}
		}

		for (const choice of args.choices) {
			await ctx.db.patch("files_transfer_items", choice.itemId, {
				state: "pending",
				conflictKind: null,
				choice: choice.choice,
			});
		}

		const conflict = await ctx.db
			.query("files_transfer_items")
			.withIndex("by_run_state_order", (q) => q.eq("runId", run._id).eq("state", "conflict"))
			.first();
		const undiscovered = await ctx.db
			.query("files_transfer_items")
			.withIndex("by_run_discoveryDone_order", (q) => q.eq("runId", run._id).eq("discoveryDone", false))
			.first();

		await ctx.db.patch("files_transfer_runs", run._id, {
			step: undiscovered ? "discover" : run.step === "apply" ? "apply" : "plan",
			planCursor: null,
			reserveCursor: null,
			applyToRemaining: args.applyToRemaining,
		});
		await ctx.db.patch("activities", activity._id, {
			status: conflict ? "awaiting_input" : "running",
			progress: {
				...activity.progress,
				total: undiscovered ? null : activity.progress.discovered,
				blocked: activity.progress.blocked - args.choices.length,
			},
			deadlineAt: run.fixedDeadline
				? activity.deadlineAt
				: Date.now() + (conflict ? CHOICE_TIMEOUT_MS : RUN_TIMEOUT_MS),
			updatedAt: Date.now(),
		});
		if (!conflict) await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
		return Result({ _yay: null });
	},
});

export const stop = mutation({
	args: { membershipId: v.id("organizations_workspaces_users"), runId: v.id("files_transfer_runs") },
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const owned = await files_transfer_status_db_get_owned_run(ctx, args);
		if (owned._nay) {
			// Missing and unowned runs get the same reply. Neither needs a write.
			if (owned._nay.message === "Not found") return Result({ _yay: null });
			return owned;
		}

		await files_transfer_db_request_stop(ctx, { runId: owned._yay.run._id, reason: "user", now: Date.now() });
		return Result({ _yay: null });
	},
});

/**
 * A new run copies the old manifest and reads current source versions.
 */
export const retry_remaining = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		runId: v.id("files_transfer_runs"),
		requestId: v.string(),
	},
	returns: v_result({ _yay: v.object({ runId: v.id("files_transfer_runs"), activityId: v.id("activities") }) }),
	handler: async (ctx, args) => {
		const owned = await files_transfer_status_db_get_owned_run(ctx, args);
		if (owned._nay) return owned;
		const { run, membership } = owned._yay;
		if (!args.requestId || args.requestId.length > 128) return Result({ _nay: { message: "Invalid request ID" } });

		const activity = await files_transfer_status_db_require_activity(ctx, run._id);
		const memberships = await db_get_run_memberships({ ctx, run, activity });
		if (!memberships) return Result({ _nay: { message: "Permission denied" } });

		const requestHash = await crypto_sha256_hex(JSON.stringify(["retry", run._id]));
		const previous = await ctx.db
			.query("files_transfer_runs")
			.withIndex("by_user_workspace_request", (q) =>
				q.eq("userId", run.userId).eq("workspaceId", run.workspaceId).eq("requestId", args.requestId),
			)
			.unique();
		if (previous) {
			if (previous.requestHash !== requestHash)
				return Result({ _nay: { message: "This request ID was already used for another transfer" } });
			return Result({
				_yay: {
					runId: previous._id,
					activityId: (await files_transfer_status_db_require_activity(ctx, previous._id))._id,
				},
			});
		}

		const kindLabel = run.kind === "move" ? "Move" : "Copy";
		// Retry reuses the old item list. It is complete only after discovery set the total.
		if (!activities_is_active(activity.status) && activity.progress.total === null)
			return Result({
				_nay: { message: `This ${kindLabel} stopped before it found all its files. Start a new ${kindLabel} instead.` },
			});
		if (!activities_get_controls(activity, run.userId).canRetry)
			return Result({ _nay: { message: "This transfer has no stopped or failed work to retry" } });

		const successor = await ctx.db
			.query("files_transfer_runs")
			.withIndex("by_retryOf", (q) => q.eq("retryOf", run._id))
			.first();
		if (successor)
			return Result({
				_yay: {
					runId: successor._id,
					activityId: (await files_transfer_status_db_require_activity(ctx, successor._id))._id,
				},
			});

		if (!run.rename && (await files_transfer_status_db_get_current_activity(ctx, run)))
			return Result({ _nay: { message: "A transfer is already running in this workspace" } });
		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: run.userId });
		if (rateLimit) return Result({ _nay: { message: rateLimit.message } });

		const destination = await db_get_destination(ctx, {
			run,
			membership: memberships.destination,
			writeContext: memberships.writeContext,
			parent: run.targetParent,
			expectedPath: run.targetPath,
		});
		if (destination._nay) return destination;

		const { _id, _creationTime, ...fields } = run;
		const runId = await ctx.db.insert("files_transfer_runs", {
			...fields,
			requestId: args.requestId,
			requestHash,
			retryOf: _id,
			selection: undefined,
			bashJob: undefined,
			outputReviewUntil: undefined,
			retryCursor: null,
			step: "retry",
			repairOpId: undefined,
			// These describe the old run's wait. The new run takes its own ticket, at a new place.
			queueWait: undefined,
			queueOrder: undefined,
			waitPollId: undefined,
			planCursor: null,
			reserveCursor: null,
			revision: 0,
			inFlight: 0,
			fixedDeadline: false,
			applyToRemaining: { file: null, folder: null },
		});

		const now = Date.now();
		const activityId = await activities_db_start(ctx, {
			organizationId: run.organizationId,
			workspaceId: run.workspaceId,
			userId: run.userId,
			membershipId: membership._id,
			membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, membership),
			source: { kind: "files_transfer_run", id: runId, transferKind: run.kind, isRename: Boolean(run.rename) },
			visibility: "requester",
			// A retry of a job-owned copy stays out of the feed like its source.
			feedVisible: activity.feedVisible,
			status: "queued",
			progress: {
				unit: "files",
				discovered: 0,
				total: null,
				completed: 0,
				skipped: 0,
				failed: 0,
				blocked: 0,
				canceled: 0,
			},
			resultKind: run.publication === "proposal" ? "ready_for_review" : "saved",
			title: "Retry remaining files",
			targets: [],
			deadlineAt: now + RUN_TIMEOUT_MS,
			now,
		});

		// These parents are not manifest items, so hold them before the first retry page.
		if (run.publication === "proposal") {
			const retry = (await ctx.db.get("files_transfer_runs", runId))!;
			if (run.targetParent.kind === "private")
				await db_hold_proposal({ ctx, run: retry, target: run.targetParent, role: "destination_parent" });
			if (run.preparedParent?.kind === "private")
				await db_hold_proposal({ ctx, run: retry, target: run.preparedParent, role: "destination_parent" });
		}

		// A move retry is still a move. It takes no op and never waits, like the first move run.
		const isSavedCopy = run.kind === "copy" && run.publication === "saved";
		const roots = isSavedCopy
			? await ctx.db
					.query("files_transfer_items")
					.withIndex("by_run_parentItem", (q) => q.eq("runId", run._id).eq("parentItemId", null))
					.collect()
			: [];
		if (
			isSavedCopy &&
			(await db_insert_copy_op(ctx, {
				run: (await ctx.db.get("files_transfer_runs", runId))!,
				sources: roots.map((item) => item.source),
				now,
			}))
		) {
			await ctx.db.patch("activities", activityId, { feedVisible: false });
		} else {
			await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId });
		}
		return Result({ _yay: { runId, activityId } });
	},
});

// #region advance

async function db_copy_retry_manifest(ctx: MutationCtx, run: Doc<"files_transfer_runs">) {
	if (!run.retryOf) throw should_never_happen("Retry run has no source run", { runId: run._id });
	const previous = await ctx.db.get("files_transfer_runs", run.retryOf);
	if (!previous) {
		await db_stop_run({ ctx, run, errorMessage: "The previous transfer is no longer available" });
		return;
	}

	const items = await ctx.db
		.query("files_transfer_items")
		.withIndex("by_run_order", (q) => q.eq("runId", previous._id).gt("order", run.retryCursor ?? -1))
		.take(DISCOVERY_PAGE_SIZE);
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	const progress = { ...activity.progress };

	for (const item of items) {
		const oldParent = item.parentItemId ? await ctx.db.get("files_transfer_items", item.parentItemId) : null;
		const parent = oldParent
			? await ctx.db
					.query("files_transfer_items")
					.withIndex("by_run_source", (q) =>
						q.eq("runId", run._id).eq("source.kind", oldParent.source.kind).eq("source.id", oldParent.source.id),
					)
					.first()
			: null;

		const eligible =
			(item.state === "failed" ||
				item.state === "blocked" ||
				item.state === "conflict" ||
				(item.state === "canceled" && (item.cancelReason === "stop" || item.cancelReason === "timeout"))) &&
			parent?.state !== "skipped" &&
			parent?.state !== "canceled";

		const { _id, _creationTime, ...fields } = item;
		await ctx.db.insert("files_transfer_items", {
			...fields,
			runId: run._id,
			parentItemId: parent?._id ?? null,
			discoveryDone: true,
			discoveryCursor: null,
			workId: null,
			attemptExpiresAt: null,
			stagedAssetIds: [],
			capture: null,
			attempt: 0,
			billedUserId: null,
			...(eligible
				? {
						state: "pending" as const,
						preparation: null,
						outputTarget: null,
						outputProposal: undefined,
						outputName: null,
						outputPath: null,
						outcome: null,
						conflictKind: null,
						conflictTarget: null,
						conflictVersion: null,
						plannedPath: null,
						choice: null,
						cancelReason: null,
						errorMessage: null,
						errorCode: null,
					}
				: {}),
		});
		// A later replacement at the same target is not this completed output.
		if (run.publication === "proposal" && item.state === "completed" && item.outputTarget && item.outputProposal)
			await db_hold_proposal({
				ctx,
				run,
				target: item.outputTarget,
				role: "output",
				expectedOutputProposal: item.outputProposal,
			});
		if (run.sourceView === "draft" && eligible)
			await db_hold_proposal({ ctx, run, target: item.source, role: "source" });

		progress.discovered += 1;
		if (!eligible) {
			if (item.state === "completed") progress.completed += 1;
			else if (item.state === "skipped") progress.skipped += 1;
			else progress.canceled += 1;
		}
	}

	const done = items.length < DISCOVERY_PAGE_SIZE;
	await ctx.db.patch("files_transfer_runs", run._id, {
		retryCursor: items.at(-1)?.order ?? run.retryCursor,
		...(done ? { step: "plan" as const } : {}),
	});
	await ctx.db.patch("activities", activity._id, {
		progress: { ...progress, total: done ? progress.discovered : null },
		updatedAt: Date.now(),
	});

	await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
}

async function db_select_sources(
	ctx: MutationCtx,
	run: Doc<"files_transfer_runs">,
	writeContext: files_nodes_WriteContext,
) {
	const selection = run.selection!;
	const items = await ctx.db
		.query("files_transfer_selection_items")
		.withIndex("by_run_order", (q) => q.eq("runId", run._id).gt("order", selection.cursor))
		.take(run.step === "normalize" ? 1 : 8);
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	const scope = { ...run, ...run.sourceScope };
	const reader = await files_visible_db_create_reader(ctx, {
		...scope,
		subject: writeContext.subject,
		readLimit: 2048,
	});
	let cursor = selection.cursor;
	let added = 0;
	let normalizingParentPath = selection.normalizingParentPath;
	for (const item of items) {
		const first = await ctx.db
			.query("files_transfer_selection_items")
			.withIndex("by_run_source_order", (q) =>
				q.eq("runId", run._id).eq("source.kind", item.source.kind).eq("source.id", item.source.id),
			)
			.first();
		if (first!._id !== item._id) {
			cursor = item.order;
			normalizingParentPath = undefined;
			continue;
		}
		const entry = await files_transfer_status_db_get_entry({ ctx, run: scope, target: item.source, reader });
		if (reader.exhausted && cursor !== selection.cursor) break;
		if (!entry || (item.path !== null && entry.path !== item.path)) {
			// A source deleted after it was picked is not found, like `mv` on Linux. A locked one is denied.
			const missing = !entry && reader.active && (await reader.resolveTargetAccess(item.source)).status === "missing";
			await db_stop_run({
				ctx,
				run,
				errorMessage: reader.exhausted
					? "The source path needs too many reads"
					: missing
						? "Not found"
						: entry && run.origin.kind === "api" && run.origin.unsharedOnly
							? "Source changed"
							: "Permission denied",
			});
			return false;
		}
		if (entry.pendingUpdate?.preparation || (entry.kind === "private" && !entry.pendingUpdate.createIntent)) {
			await db_stop_run({ ctx, run, errorMessage: "The source draft is still preparing" });
			return false;
		}
		if (run.step === "select") {
			if (
				run.kind === "move" &&
				entry.node.kind === "folder" &&
				(run.targetPath === entry.path || run.targetPath.startsWith(entry.path + "/"))
			) {
				await db_stop_run({ ctx, run, errorMessage: "A folder cannot be transferred inside itself" });
				return false;
			}
			await ctx.db.patch("files_transfer_selection_items", item._id, { path: entry.path, kind: entry.node.kind });
		} else {
			// All pages have paths now, so a later selected ancestor also covers this child.
			let covered = false;
			let parentPath = normalizingParentPath ?? entry.path.slice(0, entry.path.lastIndexOf("/"));
			for (let checked = 0; parentPath && checked < 32; checked++) {
				const ancestor = await ctx.db
					.query("files_transfer_selection_items")
					.withIndex("by_run_path", (q) => q.eq("runId", run._id).eq("path", parentPath))
					.first();
				if (ancestor?.kind === "folder") {
					covered = true;
					break;
				}
				parentPath = parentPath.slice(0, parentPath.lastIndexOf("/"));
			}
			// Keep this input unfinished until every parent prefix has been checked.
			if (!covered && parentPath) {
				normalizingParentPath = parentPath;
				break;
			}
			normalizingParentPath = undefined;
			if (!covered) {
				const name = entry.path.slice(entry.path.lastIndexOf("/") + 1);
				const targetName = run.targetName ?? name;
				const normalized =
					entry.node.kind === "folder"
						? files_normalize_name("folder", targetName)
						: files_normalize_file_rename_name(targetName);
				if (normalized._nay || !targetName || targetName === "." || /[/\\]/.test(targetName)) {
					await db_stop_run({ ctx, run, errorMessage: "Invalid destination name" });
					return false;
				}
				await db_insert_item(ctx, {
					organizationId: run.organizationId,
					workspaceId: run.workspaceId,
					runId: run._id,
					source: item.source,
					sourceParent:
						entry.kind === "private"
							? entry.node.parent
							: (entry.pendingUpdate?.pendingMove?.destParent ??
								(entry.node.parentId === files_ROOT_ID
									? { kind: "root" }
									: { kind: "saved", id: entry.node.parentId })),
					sourceName: name,
					sourcePath: entry.path,
					targetName,
					kind: entry.node.kind,
					parentItemId: null,
					order: activity.progress.discovered + added,
					discoveryDone: run.kind === "move" || entry.node.kind === "file",
				});
				added++;
			}
		}
		cursor = item.order;
	}
	const done = cursor + 1 === selection.count;
	await ctx.db.patch("files_transfer_runs", run._id, {
		selection: { ...selection, cursor: done && run.step === "select" ? -1 : cursor, normalizingParentPath },
		...(done
			? {
					step:
						run.step === "select"
							? ("normalize" as const)
							: run.kind === "move"
								? ("plan" as const)
								: ("discover" as const),
				}
			: {}),
	});
	await ctx.db.patch("activities", activity._id, {
		progress: {
			...activity.progress,
			discovered: activity.progress.discovered + added,
			...(done && run.step === "normalize" && run.kind === "move"
				? { total: activity.progress.discovered + added }
				: {}),
		},
		deadlineAt: run.fixedDeadline ? activity.deadlineAt : Date.now() + RUN_TIMEOUT_MS,
		updatedAt: Date.now(),
	});
	return true;
}

async function db_discover(ctx: MutationCtx, run: Doc<"files_transfer_runs">, writeContext: files_nodes_WriteContext) {
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	const item = await ctx.db
		.query("files_transfer_items")
		.withIndex("by_run_discoveryDone_order", (q) => q.eq("runId", run._id).eq("discoveryDone", false))
		.first();
	const sourceScope = { ...run, ...run.sourceScope };
	const reader = await files_visible_db_create_reader(ctx, { ...sourceScope, subject: writeContext.subject });

	if (item) {
		const parent = item.parentItemId ? await ctx.db.get("files_transfer_items", item.parentItemId) : null;
		if (
			item.choice === "skip" ||
			parent?.state === "skipped" ||
			parent?.state === "failed" ||
			parent?.state === "canceled"
		) {
			await db_skip_item(ctx, item);
			await ctx.db.patch("files_transfer_items", item._id, { discoveryDone: true });
			await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
			return;
		}

		const source = await files_transfer_status_db_get_entry({ ctx, run: sourceScope, target: item.source, reader });
		if (!source || source.path !== item.sourcePath) {
			await db_handle_changed_source(ctx, run, item, reader, !source);
			return;
		}

		const listed = await files_pending_overlay_list(ctx, {
			organizationId: sourceScope.organizationId,
			workspaceId: sourceScope.workspaceId,
			visibilityUserId: run.userId,
			subject: writeContext.subject,
			overlayUserId: run.sourceView === "draft" ? run.userId : undefined,
			requireComplete: true,
			expectedRoot:
				source.kind === "saved" ? { kind: "saved", id: source.node._id } : { kind: "private", id: source.node._id },
			folderPath: source.path,
			mode: "children",
			order: "asc",
			cursor: item.discoveryCursor,
			numItems: DISCOVERY_PAGE_SIZE,
		});
		if (listed._nay) {
			await db_stop_run({ ctx, run, errorMessage: listed._nay.message });
			return;
		}
		const { items: children, isDone, continueCursor } = listed._yay;
		if (children.some((child) => child.preparing)) {
			await db_pause_item({ ctx, item, kind: "source_changed" });
			return;
		}

		let added = 0;
		let denied = 0;
		for (const child of children) {
			const existing = await ctx.db
				.query("files_transfer_items")
				.withIndex("by_run_source", (q) =>
					q.eq("runId", run._id).eq("source.kind", child.target.kind).eq("source.id", child.target.id),
				)
				.unique();
			if (existing) continue;

			// Like GNU `cp -r`, a Copy skips a child its user cannot open and copies the rest. The item is
			// skipped from the start: nothing is created for it and a locked folder is never read.
			await db_insert_item(ctx, {
				organizationId: run.organizationId,
				workspaceId: run.workspaceId,
				runId: run._id,
				source: child.target,
				sourceParent: item.source,
				sourceName: child.name,
				sourcePath: child.path,
				targetName: child.name,
				kind: child.kind,
				parentItemId: item._id,
				order: activity.progress.discovered + added,
				discoveryDone: child.kind === "file" || child.locked,
				...(child.locked ? { skipReason: "permission_denied" as const } : {}),
			});
			if (child.locked) denied += 1;
			else if (run.sourceView === "draft") await db_hold_proposal({ ctx, run, target: child.target, role: "source" });
			added += 1;
		}

		await ctx.db.patch("files_transfer_items", item._id, {
			discoveryDone: isDone,
			discoveryCursor: isDone ? null : continueCursor,
		});
		// Count the locked children here, in the same patch: `db_skip_item` would write the progress
		// itself, and this patch would then overwrite it with the copy read above.
		await ctx.db.patch("activities", activity._id, {
			progress: {
				...activity.progress,
				discovered: activity.progress.discovered + added,
				skipped: activity.progress.skipped + denied,
			},
			deadlineAt: run.fixedDeadline ? activity.deadlineAt : Date.now() + RUN_TIMEOUT_MS,
			updatedAt: Date.now(),
		});

		await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
		return;
	}

	const currentActivity = await files_transfer_status_db_require_activity(ctx, run._id);
	if (!run.incompleteDiscovery && (currentActivity.status === "running" || currentActivity.status === "awaiting_input"))
		await ctx.db.patch("activities", currentActivity._id, {
			progress: { ...currentActivity.progress, total: currentActivity.progress.discovered },
			updatedAt: Date.now(),
		});

	if (currentActivity.status === "running") {
		await ctx.db.patch("files_transfer_runs", run._id, { step: "plan" });
		await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
	}
}

async function db_plan(args: {
	ctx: MutationCtx;
	run: Doc<"files_transfer_runs">;
	membership: Doc<"organizations_workspaces_users">;
	writeContext: files_nodes_WriteContext;
}) {
	const { ctx, run, membership, writeContext } = args;

	const pageSize = run.kind === "move" ? 8 : DISCOVERY_PAGE_SIZE;
	const items = await ctx.db
		.query("files_transfer_items")
		.withIndex("by_run_order", (q) => q.eq("runId", run._id).gt("order", run.planCursor ?? -1))
		.take(pageSize);
	const sourceScope = { ...run, ...run.sourceScope };
	const reader = await files_visible_db_create_reader(ctx, { ...sourceScope, subject: writeContext.subject });
	const nameLookups = { remaining: MAX_NAME_LOOKUPS_PER_BATCH };
	let cursor = run.planCursor;

	for (const item of items) {
		// Leave the next item for another step if its name search could exceed this step's budget.
		if (run.kind === "copy" && nameLookups.remaining < MAX_NAME_ATTEMPTS + 2) break;
		const parent = item.parentItemId ? await ctx.db.get("files_transfer_items", item.parentItemId) : null;
		if (
			item.state === "completed" ||
			item.state === "canceled" ||
			item.state === "conflict" ||
			item.state === "failed"
		) {
			cursor = item.order;
			continue;
		}
		if (
			item.state === "skipped" ||
			item.choice === "skip" ||
			parent?.state === "skipped" ||
			parent?.state === "failed"
		) {
			if (item.state !== "skipped") await db_skip_item(ctx, item);
			cursor = item.order;
			continue;
		}

		const source = await files_transfer_status_db_get_entry({ ctx, run: sourceScope, target: item.source, reader });
		if (reader.exhausted && cursor !== run.planCursor) break;
		if (!source || source.path !== item.sourcePath) {
			await db_handle_changed_source(ctx, run, item, reader, !source);
			return false;
		}

		const parentPath = parent
			? (parent.outputPath ?? parent.plannedPath)
			: run.missingParentNames.reduce(path_join, run.targetPath);
		// A parent conflict also leaves its descendants unplanned. Review restarts this scan.
		if (!parentPath) {
			cursor = item.order;
			continue;
		}

		if (parent?.state === "completed" && parent.outputTarget) {
			const destination = await db_get_destination(ctx, {
				run,
				membership,
				writeContext,
				parent: parent.outputTarget,
				expectedPath: parentPath,
				runWrittenReadOnlyDecisionId: parent.outputReadOnlyDecisionId,
			});
			if (destination._nay) {
				await db_pause_item({ ctx, item, kind: "destination_changed" });
				return false;
			}
		}

		const resolved = await db_resolve_name(ctx, {
			run,
			item,
			membership,
			writeContext,
			// A child goes in the folder its parent item makes. A paste never merges folders, so a parent
			// folder that is only planned is new and empty.
			parent: parent ? (parent.state === "completed" ? parent.outputTarget : null) : run.targetParent,
			parentPath,
			reader: run.kind === "move" && run.sourceView === "saved" ? reader : undefined,
			nameLookups,
		});
		if (resolved._nay) {
			await db_stop_run({ ctx, run, errorMessage: resolved._nay.message });
			return false;
		}
		if (!resolved._yay) {
			const current = await ctx.db.get("files_transfer_items", item._id);
			if (current?.state === "skipped" || current?.state === "conflict") {
				cursor = item.order;
				continue;
			}
			// A pending suffix search already scheduled its next call.
			return false;
		}

		await ctx.db.patch("files_transfer_items", item._id, { plannedPath: resolved._yay.path });
		cursor = item.order;
		await ctx.db.patch("files_transfer_runs", run._id, { planCursor: cursor });
	}

	const done = items.length < pageSize && (items.length === 0 || cursor === items.at(-1)!.order);
	const conflict = await ctx.db
		.query("files_transfer_items")
		.withIndex("by_run_state_order", (q) => q.eq("runId", run._id).eq("state", "conflict"))
		.first();
	await ctx.db.patch("files_transfer_runs", run._id, {
		planCursor: cursor,
		...(done && !conflict
			? {
					step:
						run.sourceScope.workspaceId === run.destinationScope.workspaceId
							? ("apply" as const)
							: ("reserve" as const),
				}
			: {}),
	});
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	if (activities_is_active(activity.status) && activity.status !== "stopping") {
		await ctx.db.patch("activities", activity._id, {
			status: done && conflict ? "awaiting_input" : "running",
			deadlineAt: run.fixedDeadline
				? activity.deadlineAt
				: Date.now() + (done && conflict ? CHOICE_TIMEOUT_MS : RUN_TIMEOUT_MS),
			updatedAt: Date.now(),
		});
	}

	return !done || !conflict;
}

async function db_commit_move(args: {
	ctx: MutationCtx;
	run: Doc<"files_transfer_runs">;
	membership: Doc<"organizations_workspaces_users">;
	writeContext: files_nodes_WriteContext;
}) {
	const { ctx, run, membership, writeContext } = args;

	const scope = { ...run, ...run.sourceScope };
	const reader = await files_visible_db_create_reader(ctx, { ...scope, subject: writeContext.subject });
	if (run.publication === "proposal") {
		const item = await ctx.db
			.query("files_transfer_items")
			.withIndex("by_run_state_order", (q) => q.eq("runId", run._id).eq("state", "pending"))
			.first();
		if (!item) {
			const activity = await files_transfer_status_db_require_activity(ctx, run._id);
			await activities_db_finish(ctx, {
				sourceId: run._id,
				status: activities_get_result_status(activity.progress),
				errorMessage: activity.errorMessage,
				now: Date.now(),
			});
			await files_pending_holds_db_finish(ctx, { producer: { kind: "files_transfer_run", id: run._id } });
			return;
		}

		const source = await files_transfer_status_db_get_entry({ ctx, run: scope, target: item.source, reader });
		if (!source || source.path !== item.sourcePath) {
			await db_pause_item({ ctx, item, kind: "source_changed" });
			return;
		}

		const resolved = await db_resolve_name(ctx, {
			run,
			item,
			membership,
			writeContext,
			parent: run.targetParent,
			parentPath: run.targetPath,
			reader,
		});
		if (resolved._nay) {
			await db_stop_run({ ctx, run, errorMessage: resolved._nay.message });
			return;
		}

		if (resolved._yay) {
			const moved = (await ctx.runMutation(internal.files_pending_updates.upsert_file_pending_move_in_db, {
				organizationId: scope.organizationId,
				workspaceId: scope.workspaceId,
				userId: run.userId,
				target: item.source,
				destParent: run.targetParent,
				destName: resolved._yay.name,
				replace: resolved._yay.existing !== null,
				threadId: run.origin.kind === "agent" ? run.origin.threadId : undefined,
			})) as upsert_file_pending_move_in_db_Result;
			if (moved._nay) {
				await db_stop_run({ ctx, run, errorMessage: moved._nay.message });
				return;
			}

			const outputProposal = await db_hold_proposal({ ctx, run, target: item.source, role: "output" });
			await ctx.db.patch("files_transfer_items", item._id, {
				state: "completed",
				outputProposal,
				outcome: moved._yay.fromPath === moved._yay.destPath ? "unchanged" : "moved",
				plannedPath: resolved._yay.path,
				outputTarget: item.source,
				outputName: resolved._yay.name,
				outputPath: moved._yay.destPath,
			});

			const activity = await files_transfer_status_db_require_activity(ctx, run._id);
			await ctx.db.patch("activities", activity._id, {
				progress: { ...activity.progress, completed: activity.progress.completed + 1 },
				updatedAt: Date.now(),
				deadlineAt: run.fixedDeadline ? activity.deadlineAt : Date.now() + RUN_TIMEOUT_MS,
			});
		}

		await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
		return;
	}

	if (run.targetParent.kind === "private") return;
	const targetParentId = run.targetParent.kind === "root" ? files_ROOT_ID : run.targetParent.id;
	const item = await ctx.db
		.query("files_transfer_items")
		.withIndex("by_run_state_order", (q) => q.eq("runId", run._id).eq("state", "pending"))
		.first();
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	if (!item) {
		await activities_db_finish(ctx, {
			sourceId: run._id,
			status: activities_get_result_status(activity.progress),
			errorMessage: activity.errorMessage,
			now: Date.now(),
		});
		return;
	}
	if (item.choice === "skip") {
		await db_skip_item(ctx, item);
		await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
		return;
	}
	const source = item.source.kind === "saved" ? await files_saved_placement_db_get_node(ctx.db, item.source.id) : null;
	if (
		!source ||
		source.archiveOperationId !== null ||
		source.path !== item.sourcePath ||
		source.parentId !== (item.sourceParent.kind === "root" ? files_ROOT_ID : item.sourceParent.id) ||
		source.name !== item.sourceName
	) {
		await db_pause_item({ ctx, item, kind: "source_changed" });
		return;
	}
	const resolved = run.rename
		? Result({ _yay: { name: run.targetName!, path: path_join(run.rename.parentPath, run.rename.inputPath) } })
		: await db_resolve_name(ctx, {
				run,
				item,
				membership,
				writeContext,
				parent: run.targetParent,
				parentPath: run.targetPath,
				reader,
			});
	if (resolved._nay) {
		await db_stop_run({ ctx, run, errorMessage: resolved._nay.message });
		return;
	}
	if (!resolved._yay) {
		const current = await ctx.db.get("files_transfer_items", item._id);
		if (current?.state === "skipped")
			await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
		return;
	}

	if (!run.rename && source.parentId === targetParentId && resolved._yay.path === source.path) {
		const authorized = await files_write_policy_db_has_write_context_permission(ctx, {
			...run.sourceScope,
			writeContext,
			membership,
			node: source,
			permission: "content.write",
		});
		const writable = authorized
			? await files_nodes_db_require_writable(ctx, {
					...run.sourceScope,
					writeContext,
					target: { kind: "node", node: source },
				})
			: Result({ _nay: { message: "Permission denied" } });
		if (writable._nay) {
			await db_stop_run({ ctx, run, errorMessage: writable._nay.message });
			return;
		}
		// An unchanged Move records its outcome without rewriting the saved header or its descendants.
		await ctx.db.patch("files_transfer_items", item._id, {
			state: "completed",
			outcome: "unchanged",
			plannedPath: source.path,
			outputTarget: item.source,
			outputName: source.name,
			outputPath: source.path,
		});
		await ctx.db.patch("activities", activity._id, {
			progress: { ...activity.progress, completed: activity.progress.completed + 1 },
			updatedAt: Date.now(),
			deadlineAt: run.fixedDeadline ? activity.deadlineAt : Date.now() + RUN_TIMEOUT_MS,
		});
		await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
		return;
	}

	await ctx.db.patch("files_transfer_items", item._id, {
		targetName: resolved._yay.name,
		plannedPath: resolved._yay.path,
	});
	const started = await files_move_cohorts_db_begin_transfer_item(ctx, {
		runId: run._id,
		itemId: item._id,
		fence: run.revision,
		attemptFence: item.attempt,
	});
	if (started._nay) {
		// The workspace publication queue is busy. Keep the deadline alive while the queue moves, and
		// show a wait notice. A long queue that keeps moving never stops this Move. A queue whose holder
		// does no work for a whole deadline does: the deadline check stops it.
		if (started._nay.name === "move_busy" || started._nay.name === "queue_joined") {
			// Put the name back as it was before this try. The next try picks the name again, and a Keep
			// both name such as "notes-copy-1.md" would get a second copy number.
			await ctx.db.patch("files_transfer_items", item._id, {
				targetName: item.targetName,
				plannedPath: item.plannedPath,
			});
			if (started._nay.name === "move_busy") {
				await db_wait_in_queue(ctx, run, activity);
				return;
			}
			// The new ticket commits alone, so do not look at the queue here. Record the Move's own ticket as
			// the one seen before it. No ticket before can have that id, so the next try always records
			// the wait and shows its notice. A recorded wait also lets Stop give the ticket back.
			//
			// Poll at once, so a Move in an empty queue does not wait one more second. The next try finds the
			// ticket, so this does not repeat.
			await ctx.db.patch("files_transfer_runs", run._id, { queueWait: { ticketId: started._nay.data.ticketId } });
			await db_schedule_wait_poll(ctx, run, 0);
			return;
		}
		await db_stop_run({ ctx, run, errorMessage: started._nay.message });
		return;
	}
	if (run.queueWait) await ctx.db.patch("files_transfer_runs", run._id, { queueWait: undefined });
	await ctx.db.patch("activities", activity._id, {
		updatedAt: Date.now(),
		deadlineAt: run.fixedDeadline ? activity.deadlineAt : Date.now() + RUN_TIMEOUT_MS,
		...(activity.errorCode === files_INDEX_WAIT_CODE || activity.errorCode === files_MOVE_WAIT_CODE
			? { errorCode: undefined }
			: {}),
	});
	await files_move_cohorts_db_schedule(ctx, { cohortId: started._yay });
}

/**
 * Record the accepted outcome once, even when Stop or access loss follows publication.
 */
export async function files_transfer_db_record_cohort_publication(
	ctx: MutationCtx,
	args: { cohortId: Id<"files_move_cohorts"> },
) {
	const cohort = await ctx.db.get("files_move_cohorts", args.cohortId);
	if (!cohort || cohort.origin.kind !== "transfer" || cohort.publishedAt === null) return;
	const run = await ctx.db.get("files_transfer_runs", cohort.origin.runId);
	const item = await ctx.db.get("files_transfer_items", cohort.origin.itemId);
	if (!run || !item || item.runId !== run._id || item.state === "completed") return;
	if (
		run.revision !== cohort.fence ||
		item.attempt !== cohort.attemptFence ||
		item.state !== "pending" ||
		item.source.kind !== "saved"
	)
		throw should_never_happen("A changed Move attempt cannot publish", args);
	const nodeId = item.source.id;
	const record = await ctx.db
		.query("files_move_cohort_nodes")
		.withIndex("by_cohort_node", (q) => q.eq("cohortId", cohort._id).eq("nodeId", nodeId))
		.unique();
	const place = record?.afterPlaceId ? await ctx.db.get("files_saved_places", record.afterPlaceId) : null;
	if (!place) throw should_never_happen("A published Move has no output header", args);
	await ctx.db.patch("files_transfer_items", item._id, {
		state: "completed",
		plannedPath: place.path,
		outputTarget: item.source,
		outcome: place.path === item.sourcePath ? "unchanged" : "moved",
		outputName: place.name,
		outputPath: place.path,
	});
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	await ctx.db.patch("activities", activity._id, {
		progress: { ...activity.progress, completed: activity.progress.completed + 1 },
		updatedAt: Date.now(),
	});
}

export const settle_cohort = internalMutation({
	args: { cohortId: v.id("files_move_cohorts") },
	returns: v.null(),
	handler: async (ctx, args) => {
		const cohort = await ctx.db.get("files_move_cohorts", args.cohortId);
		if (!cohort || cohort.origin.kind !== "transfer" || cohort.phase !== "complete") return null;
		const run = await ctx.db.get("files_transfer_runs", cohort.origin.runId);
		const item = await ctx.db.get("files_transfer_items", cohort.origin.itemId);
		if (
			!run ||
			!item ||
			item.runId !== run._id ||
			run.revision !== cohort.fence ||
			item.attempt !== cohort.attemptFence
		)
			return null;
		if (cohort.publishedAt !== null && item.state !== "completed")
			throw should_never_happen("A published Move has no completion receipt", args);
		const activity = await files_transfer_status_db_require_activity(ctx, run._id);
		if (!activities_is_active(activity.status)) return null;
		if (cohort.publishedAt === null && activity.status !== "stopping" && item.state === "pending") {
			// Another write took the name while the cohort ran. A Move asks about the item that has the name now,
			// with Replace, Keep both and Skip, like a name conflict found before the cohort. A Rename offers only
			// Skip, like Finder, and says how to fix it. An API job stops with "Destination changed" either way.
			if (cohort.errorCode === "name_taken") {
				const scope = { ...run, ...run.destinationScope };
				const parentId =
					run.targetParent.kind === "root"
						? files_ROOT_ID
						: run.targetParent.kind === "saved"
							? run.targetParent.id
							: null;
				const occupant =
					!run.rename && parentId
						? await files_saved_placement_db_get_slot(ctx.db, {
								organizationId: scope.organizationId,
								workspaceId: scope.workspaceId,
								parentId,
								name: item.targetName,
							})
						: null;
				const entry = occupant
					? await files_transfer_status_db_get_entry({
							ctx,
							run: scope,
							target: { kind: "saved", id: occupant._id },
							reader: await files_visible_db_create_reader(ctx, scope),
						})
					: null;
				if (entry) {
					await ctx.db.patch("files_transfer_items", item._id, {
						conflictTarget:
							entry.kind === "saved" ? { kind: "saved", id: entry.node._id } : { kind: "private", id: entry.node._id },
						conflictVersion: await files_transfer_db_get_entry_version(ctx, entry),
					});
					await db_pause_item({ ctx, item, kind: "name_conflict" });
					return null;
				}

				// The user may not be able to open the item that has the name. It shows as a locked row with its
				// name, so say the name and offer Skip, instead of a vague "destination changed".
				if (run.rename || occupant)
					await ctx.db.patch("files_transfer_items", item._id, {
						errorMessage: run.rename
							? `An item named "${item.targetName}" is already in "${run.targetPath}". Choose another name.`
							: `An item named "${item.targetName}" is already in "${run.targetPath}", and you cannot open it. Skip this item or stop.`,
					});
				await db_pause_item({ ctx, item, kind: "destination_changed" });
				return null;
			}
			if (
				cohort.errorCode === "needs_review" ||
				cohort.errorCode === "source_changed" ||
				cohort.errorCode === "destination_changed" ||
				cohort.errorCode === "move_changed"
			) {
				await db_pause_item({
					ctx,
					item,
					kind: cohort.errorCode === "destination_changed" ? "destination_changed" : "source_changed",
				});
				return null;
			}
			// An API move refuses each item alone, like `files/delete`. The item keeps the refusal and its
			// code, and `files/jobs/get` lists it. The other items go on.
			if (run.origin.kind === "api" && (cohort.errorCode === "permission_denied" || cohort.errorCode === "shared")) {
				await ctx.db.patch("files_transfer_items", item._id, {
					state: "failed",
					errorMessage: cohort.errorMessage ?? "Permission denied",
					errorCode: cohort.errorCode,
				});
				await ctx.db.patch("activities", activity._id, {
					progress: { ...activity.progress, failed: activity.progress.failed + 1 },
					updatedAt: Date.now(),
				});
				await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
				return null;
			}
			await db_stop_run({ ctx, run, errorMessage: cohort.errorMessage ?? "This Move could not finish." });
			return null;
		}
		await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
		return null;
	},
});

async function db_prepare_parent_folders(ctx: MutationCtx, run: Doc<"files_transfer_runs">) {
	if (run.missingParentNames.length === 0) return true;
	const scope = { ...run, ...run.destinationScope };
	const reader = await files_visible_db_create_reader(ctx, scope);
	let parent = run.preparedParent ?? run.targetParent;
	let parentPath = run.targetPath;
	if (run.preparedParent && parent.kind !== "root") {
		let entry = await reader.resolveTarget(parent);
		if (!entry && parent.kind === "private") {
			const saved = await files_pending_nodes_db_resolve_saved_parent(ctx, { ...scope, parent });
			if (!saved._nay && saved._yay.parentId !== files_ROOT_ID) {
				parent = { kind: "saved", id: saved._yay.parentId };
				entry = await reader.resolveTarget(parent);
			}
		}
		if (!entry) {
			await db_stop_run({ ctx, run, errorMessage: "Destination changed" });
			return false;
		}
		parentPath = entry.path;
	}
	const paths = run.missingParentNames.map((_name, index) =>
		run.missingParentNames.slice(0, index + 1).reduce(path_join, run.targetPath),
	);
	const completed = parentPath === run.targetPath ? 0 : paths.indexOf(parentPath) + 1;
	if (completed === run.missingParentNames.length) return true;
	if ((parentPath !== run.targetPath && completed === 0) || (await reader.findPath(paths[completed]!))) {
		await db_stop_run({ ctx, run, errorMessage: "Destination changed" });
		return false;
	}
	const created = await files_pending_nodes_db_create(ctx, {
		...scope,
		parent,
		name: run.missingParentNames[completed]!,
		kind: "folder",
		threadId: run.origin.kind === "agent" ? run.origin.threadId : undefined,
	});
	if (created._nay) {
		await db_stop_run({ ctx, run, errorMessage: created._nay.message });
		return false;
	}
	await files_db_patch_pending_update({
		ctx,
		pendingUpdateId: created._yay.pendingUpdateId,
		value: {
			createIntent: { kind: "folder" },
		},
	});
	const held = await files_pending_holds_db_acquire(ctx, {
		producer: { kind: "files_transfer_run", id: run._id },
		pendingUpdateId: created._yay.pendingUpdateId,
		target: { kind: "private", id: created._yay.privateNodeId },
		privateGeneration: 1,
		expectedRevision: 1,
		role: "output",
	});
	if (held._nay) throw convex_error(held._nay);
	await ctx.db.patch("files_transfer_runs", run._id, {
		preparedParent: { kind: "private", id: created._yay.privateNodeId },
	});
	await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
	return false;
}

async function db_advance(
	ctx: MutationCtx,
	args: { runId: Id<"files_transfer_runs"> },
	/**
	 * Seal checked these in the same transaction just before.
	 */
	sealedMemberships?: Awaited<ReturnType<typeof db_get_run_memberships>>,
) {
	// Each joined unit reads the run and its Activity again and repeats the Stop and deadline checks.
	// A set `checked` also means this transaction already passed the checks below.
	let checked: { membership: Doc<"organizations_workspaces_users">; writeContext: files_nodes_WriteContext } | null =
		null;
	while (true) {
		const run = await ctx.db.get("files_transfer_runs", args.runId);
		if (!run) return null;
		const activity = await files_transfer_status_db_require_activity(ctx, run._id);
		if (!activities_is_active(activity.status)) return null;
		if (activity.status === "stopping") {
			if (run.step === "retry") {
				await db_copy_retry_manifest(ctx, run);
				return null;
			}
			await db_cancel_items({ ctx, run, now: Date.now() });
			return null;
		}
		const cohort = checked ? null : await db_get_active_move_cohort(ctx, run);
		if (cohort?.origin.kind === "transfer" && cohort.origin.runId === run._id) {
			await files_move_cohorts_db_schedule(ctx, { cohortId: cohort._id });
			return null;
		}
		if (run.origin.kind === "api" && run.origin.unsharedOnly && !run.origin.moveIntentVerified) {
			// Repair can finish the last published item after the upgrade. There is no new Move to stop.
			if (activity.progress.completed > 0 && activity.progress.completed === activity.progress.total) {
				await activities_db_finish(ctx, {
					sourceId: run._id,
					status: "succeeded",
					errorMessage: null,
					now: Date.now(),
				});
				return null;
			}
			await db_stop_run({
				ctx,
				run,
				errorMessage: "This older Move could not verify the items. Update your client and sync again.",
			});
			return null;
		}
		if (activity.deadlineAt <= Date.now()) {
			await files_transfer_db_request_stop(ctx, { runId: run._id, reason: "timeout", now: Date.now() });
			return null;
		}
		if (activity.status === "awaiting_input") return null;
		if (run.step === "uploading") return null;

		// Run the access, wait and destination checks once per transaction. The joined units write only
		// this run, its selection and items, and its Activity, so a second check gives the same answer.
		// If a unit starts to write other docs, check again in each unit.
		if (!checked) {
			const memberships = sealedMemberships ?? (await db_get_run_memberships({ ctx, run, activity }));
			if (!memberships) {
				await db_stop_run({ ctx, run, errorMessage: "Permission denied" });
				return null;
			}
			// A Move that already has a ticket waits in the queue, whoever holds the slot. Only the queue
			// rule moves its deadline. A Paste without a ticket waits for the other Move like before.
			if (cohort && run.queueWait) {
				await db_wait_in_queue(ctx, run, activity);
				return null;
			}
			if (
				cohort ||
				(run.kind === "copy" &&
					activity.errorCode === files_MOVE_WAIT_CODE &&
					(await files_move_reservations_db_check(ctx.db, { wholeWorkspace: run.destinationScope }))._nay)
			) {
				await ctx.db.patch("activities", activity._id, {
					updatedAt: Date.now(),
					deadlineAt: run.fixedDeadline ? activity.deadlineAt : Date.now() + RUN_TIMEOUT_MS,
					// The card says why nothing moves. It never names the other Move or its files.
					errorCode: files_MOVE_WAIT_CODE,
				});
				await db_schedule_wait_poll(ctx, run);
				return null;
			}
			if (activity.errorCode === files_MOVE_WAIT_CODE)
				await ctx.db.patch("activities", activity._id, { errorCode: undefined });

			// Finish an owned group first. Rename then gets the next free boundary.
			let waitingForRename = false;
			for (const workspaceId of new Set([
				run.workspaceId,
				run.sourceScope.workspaceId,
				run.destinationScope.workspaceId,
			])) {
				const nextRename = await files_transfer_status_db_get_current_activity(
					ctx,
					{ userId: run.userId, workspaceId },
					true,
				);
				if (nextRename && nextRename.source.id !== run._id) {
					waitingForRename = true;
					break;
				}
			}
			let waitingForCopy = false;
			if (run.rename) {
				// Copy may have started in another chat workspace. Wait for its exact workers to drain.
				const sourceCopy = await ctx.db
					.query("files_transfer_runs")
					.withIndex("by_user_source_workspace_kind_inFlight", (q) =>
						q
							.eq("userId", run.userId)
							.eq("sourceScope.workspaceId", run.workspaceId)
							.eq("kind", "copy")
							.gt("inFlight", 0),
					)
					.first();
				const destinationCopy = sourceCopy
					? null
					: await ctx.db
							.query("files_transfer_runs")
							.withIndex("by_user_destination_workspace_kind_inFlight", (q) =>
								q
									.eq("userId", run.userId)
									.eq("destinationScope.workspaceId", run.workspaceId)
									.eq("kind", "copy")
									.gt("inFlight", 0),
							)
							.first();
				waitingForCopy = Boolean(sourceCopy || destinationCopy);
			}
			if (waitingForRename || waitingForCopy) {
				await db_leave_queue(ctx, run, activity);
				await ctx.db.patch("activities", activity._id, {
					updatedAt: Date.now(),
					deadlineAt: run.fixedDeadline ? activity.deadlineAt : Date.now() + RUN_TIMEOUT_MS,
				});
				await db_schedule_wait_poll(ctx, run);
				return null;
			}
			if (run.kind === "move") {
				// Wait for stored paths to settle before validating or publishing another root.
				const repair = run.repairOpId ? await ctx.db.get("files_subtree_ops", run.repairOpId) : null;
				const blocker = repair ?? (await files_subtree_ops_db_find_repair(ctx, run.sourceScope));
				if (blocker) {
					await db_leave_queue(ctx, run, activity);
					await ctx.db.patch("activities", activity._id, {
						updatedAt: Date.now(),
						deadlineAt: run.fixedDeadline ? activity.deadlineAt : Date.now() + RUN_TIMEOUT_MS,
					});
					await db_schedule_wait_poll(ctx, run);
					return null;
				}
				if (run.repairOpId) await ctx.db.patch("files_transfer_runs", run._id, { repairOpId: undefined });
			}

			if (!run.rename) {
				const destination = await db_get_destination(ctx, {
					run,
					membership: memberships.destination,
					writeContext: memberships.writeContext,
					parent: run.targetParent,
					expectedPath: run.targetPath,
				});
				if (destination._nay) {
					await db_stop_run({ ctx, run, errorMessage: destination._nay.message });
					return null;
				}
			}
			checked = { membership: memberships.destination, writeContext: memberships.writeContext };
		}

		if (activity.status === "queued") {
			await ctx.db.patch("activities", activity._id, {
				status: "running",
				startedAt: Date.now(),
				updatedAt: Date.now(),
			});
		}
		if (run.step === "retry") {
			await db_copy_retry_manifest(ctx, run);
			return null;
		}
		if (run.step === "select" || run.step === "normalize") {
			if (!(await db_select_sources(ctx, run, checked.writeContext))) return null;
			if (run.kind === "move" && (await files_pending_overlay_db_can_join_step(ctx))) continue;
			await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
			return null;
		}
		if (run.step === "discover") {
			await db_discover(ctx, run, checked.writeContext);
			return null;
		}
		if (run.step === "plan") {
			if (!(await db_plan({ ctx, run, ...checked }))) return null;
			if (run.kind === "move" && (await files_pending_overlay_db_can_join_step(ctx))) continue;
			await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
			return null;
		}
		if (!run.rename && !(await db_prepare_parent_folders(ctx, run))) return null;
		// Start refuses cross-workspace Move, and Retry keeps the old scopes, so every Move is in one workspace.
		if (run.kind === "move") {
			await db_commit_move({ ctx, run, ...checked });
			return null;
		}
		if (run.inFlight >= MAX_IN_FLIGHT) return null;

		const item = await ctx.db
			.query("files_transfer_items")
			.withIndex("by_run_state_order", (q) => {
				const pending = q.eq("runId", run._id).eq("state", "pending");
				return run.step === "reserve" ? pending.gt("order", run.reserveCursor ?? -1) : pending;
			})
			.first();
		if (!item) {
			if (run.step === "reserve") {
				await ctx.db.patch("files_transfer_runs", run._id, { step: "apply" });
				await ctx.scheduler.runAfter(0, internal.files_transfer.advance, args);
				return null;
			}
			if (run.inFlight === 0) {
				// Selected media must be ready before document copies capture their exact versions.
				const waiting = await ctx.db
					.query("files_transfer_items")
					.withIndex("by_run_state_order", (q) => q.eq("runId", run._id).eq("state", "waiting_media"))
					.take(DISCOVERY_PAGE_SIZE);
				if (waiting.length > 0) {
					for (const next of waiting) await ctx.db.patch("files_transfer_items", next._id, { state: "pending" });
					await ctx.scheduler.runAfter(0, internal.files_transfer.advance, args);
					return null;
				}
				await activities_db_finish(ctx, {
					sourceId: run._id,
					status: activities_get_result_status(activity.progress),
					errorMessage: activity.errorMessage,
					errorCode: activity.errorCode,
					now: Date.now(),
				});
				await files_pending_holds_db_finish(ctx, { producer: { kind: "files_transfer_run", id: run._id } });
				await db_delete_copy_op({ ctx, runId: run._id, now: Date.now() });
			}
			return null;
		}

		// An old worker must finish its callback before a resolved conflict starts a new attempt.
		if (item.workId !== null) return null;
		if (run.step === "reserve") await ctx.db.patch("files_transfer_runs", run._id, { reserveCursor: item.order });

		const parent = item.parentItemId ? await ctx.db.get("files_transfer_items", item.parentItemId) : null;
		if (
			item.choice === "skip" ||
			(parent && (parent.state === "skipped" || parent.state === "failed" || parent.state === "canceled"))
		) {
			await db_skip_item(ctx, item);
			await ctx.scheduler.runAfter(0, internal.files_transfer.advance, args);
			return null;
		}

		// Reservation creates IDs, not a content worker, so it does not spend a retry.
		const attempt = item.attempt + (run.step === "reserve" ? 0 : 1);
		await ctx.db.patch("files_transfer_items", item._id, {
			state: "copying",
			attempt,
			...(item.errorCode === files_MOVE_WAIT_CODE ? { errorCode: null } : {}),
			attemptExpiresAt: Date.now() + ATTEMPT_TIMEOUT_MS,
		});

		const prepared = await files_transfer_db_prepare_copy_item(ctx, { itemId: item._id, attempt });
		if (prepared._nay) {
			await files_transfer_db_fail_copy_item(ctx, { itemId: item._id, attempt, message: prepared._nay.message });
			await ctx.scheduler.runAfter(0, internal.files_transfer.advance, args);
			return null;
		}
		if (!prepared._yay) {
			await ctx.scheduler.runAfter(0, internal.files_transfer.advance, args);
			return null;
		}
		const {
			sourceEntry,
			parent: outputParent,
			name,
			path,
			existing,
			runWrittenReadOnlyDecisionId,
			copiedFlags,
		} = prepared._yay;

		// Folder merge retains the destination identity, metadata, and unrelated children.
		if (item.kind === "folder" && existing) {
			await files_transfer_db_complete_copy_item(ctx, {
				itemId: item._id,
				attempt,
				target:
					existing.kind === "saved"
						? { kind: "saved", id: existing.node._id }
						: { kind: "private", id: existing.node._id },
				name,
				path,
				outcome: "merged",
			});
			return null;
		}

		if (run.publication === "proposal" && !item.preparation && !existing) {
			const sourceVersion = await files_transfer_db_get_entry_version(ctx, sourceEntry);
			if (sourceVersion?.textKind === null) {
				const intent = sourceEntry.pendingUpdate?.createIntent;
				const assetId =
					item.capture?.artifact?.contentAssetId ??
					item.capture?.sourceAssetId ??
					sourceEntry.pendingUpdate?.pendingReplacement?.assetId ??
					(intent?.kind === "stored" ? intent.assetId : sourceEntry.kind === "saved" ? sourceEntry.node.assetId : null);
				const asset = assetId ? await ctx.db.get("files_r2_assets", assetId) : null;
				const organization = await ctx.db.get("organizations", run.destinationScope.organizationId);
				if (!organization || !asset?.r2Key) {
					await files_transfer_db_fail_copy_item(ctx, {
						itemId: item._id,
						attempt,
						message: organization ? "The source file is still saving. Try again." : "Permission denied",
					});
					await ctx.scheduler.runAfter(0, internal.files_transfer.advance, args);
					return null;
				}
				// Check stored bytes before private-node creation seeds its quota.
				const admitted = await files_stored_uploads_db_admit(ctx, {
					organization,
					actorUserId: run.userId,
					workspaceId: run.destinationScope.workspaceId,
					declaredBytes: [asset.size],
					billedUserId: item.billedUserId ?? undefined,
				});
				if (admitted._nay) {
					await files_transfer_db_fail_copy_item(ctx, { itemId: item._id, attempt, message: admitted._nay.message });
					await ctx.scheduler.runAfter(0, internal.files_transfer.advance, args);
					return null;
				}
				if (item.billedUserId === null)
					await ctx.db.patch("files_transfer_items", item._id, { billedUserId: admitted._yay.billedUserId });
			}
			const created = await files_pending_nodes_db_create(ctx, {
				organizationId: run.destinationScope.organizationId,
				workspaceId: run.destinationScope.workspaceId,
				userId: run.userId,
				parent: outputParent,
				name,
				kind: item.kind,
				threadId: run.origin.kind === "agent" ? run.origin.threadId : undefined,
				...(item.kind === "file" ? { preparation: { transferItemId: item._id, creationGeneration: 1 } } : {}),
			});
			if (created._nay) {
				await files_transfer_db_fail_copy_item(ctx, { itemId: item._id, attempt, message: created._nay.message });
				await ctx.scheduler.runAfter(0, internal.files_transfer.advance, args);
				return null;
			}

			if (item.kind === "folder") {
				const metadata =
					sourceEntry.kind === "private"
						? ((await files_metadata_maps_db_read(ctx.db, { kind: "pending", id: sourceEntry.pendingUpdate._id }))
								?.entries ?? [])
						: await files_metadata_db_read_entries(ctx, {
								organizationId: run.sourceScope.organizationId,
								workspaceId: run.sourceScope.workspaceId,
								fileNodeId: sourceEntry.node._id,
							});
				await files_db_patch_pending_update({
					ctx,
					pendingUpdateId: created._yay.pendingUpdateId,
					value: {
						createIntent: { kind: "folder" },
						copiedFrom: {
							target: item.source,
							path: item.sourcePath,
							...copiedFlags,
						},
					},
				});
				await files_metadata_maps_db_write(ctx.db, {
					...run.destinationScope,
					owner: { kind: "pending", id: created._yay.pendingUpdateId },
					entries: metadata,
				});
				await files_metadata_db_replace_pending(ctx, {
					...run.destinationScope,
					userId: run.userId,
					target: { kind: "private", id: created._yay.privateNodeId },
					pendingUpdateId: created._yay.pendingUpdateId,
					proposalRevision: 1,
					path,
					createMetadata: metadata,
				});
			} else {
				await ctx.db.patch("files_transfer_items", item._id, {
					preparation: {
						privateNodeId: created._yay.privateNodeId,
						pendingUpdateId: created._yay.pendingUpdateId,
						creationGeneration: 1,
						structuralRevision: 1,
						proposalRevision: 1,
					},
				});
			}

			if (item.kind === "file") {
				const held = await files_pending_holds_db_acquire(ctx, {
					producer: { kind: "files_transfer_run", id: run._id },
					pendingUpdateId: created._yay.pendingUpdateId,
					target: { kind: "private", id: created._yay.privateNodeId },
					privateGeneration: 1,
					expectedRevision: 1,
					role: "preparing_output",
				});
				if (held._nay) throw convex_error(held._nay);
			}

			if (item.kind === "folder") {
				await files_transfer_db_complete_copy_item(ctx, {
					itemId: item._id,
					attempt,
					target: { kind: "private", id: created._yay.privateNodeId },
					name,
					path,
				});
				return null;
			}
		}

		// Saved folders have no bytes to stage and publish in this transaction.
		if (item.kind === "folder") {
			if (outputParent.kind === "private") return null;
			const metadata =
				sourceEntry.kind === "private"
					? ((await files_metadata_maps_db_read(ctx.db, { kind: "pending", id: sourceEntry.pendingUpdate._id }))
							?.entries ?? [])
					: await files_metadata_db_read_entries(ctx, {
							organizationId: run.sourceScope.organizationId,
							workspaceId: run.sourceScope.workspaceId,
							fileNodeId: sourceEntry.node._id,
						});

			const copied = await files_nodes_db_create_node_recursively_at_path(ctx, {
				userId: run.userId,
				writeContext: checked.writeContext,
				organizationId: run.destinationScope.organizationId,
				workspaceId: run.destinationScope.workspaceId,
				parentId: outputParent.kind === "root" ? files_ROOT_ID : outputParent.id,
				path: name,
				kind: "folder",
				metadata,
				expectedParentReadOnlyDecisionId: runWrittenReadOnlyDecisionId,
				readOnly: copiedFlags.sourceReadOnly ?? false,
				now: Date.now(),
			});
			// A job still moves the old items under this path. Put the item back in the queue with its old
			// attempt, so the wait spends no attempt, and try again when the job may have ended. Like the Move waits,
			// push the deadline, because a big folder can take minutes to reach Trash.
			if (copied._nay?.name === "path_busy") {
				await ctx.db.patch("files_transfer_items", item._id, {
					state: "pending",
					attempt: item.attempt,
					attemptExpiresAt: null,
				});
				if (run.step === "reserve")
					await ctx.db.patch("files_transfer_runs", run._id, { reserveCursor: run.reserveCursor });
				await ctx.db.patch("activities", activity._id, {
					updatedAt: Date.now(),
					deadlineAt: run.fixedDeadline ? activity.deadlineAt : Date.now() + RUN_TIMEOUT_MS,
				});
				await ctx.scheduler.runAfter(1000, internal.files_transfer.advance, args);
				return null;
			}
			if (copied._nay) throw convex_error({ message: "Could not copy folder", cause: copied._nay });

			await files_transfer_db_complete_copy_item(ctx, {
				itemId: item._id,
				attempt,
				target: { kind: "saved", id: copied._yay },
				name,
				path,
			});
			return null;
		}

		// Documents need stable destination media IDs before any file content is copied.
		if (run.step === "reserve") {
			const version = await files_transfer_db_get_entry_version(ctx, sourceEntry);
			const isMedia = /^(image|video)\//.test(version?.contentType ?? "");
			await ctx.db.patch("files_transfer_items", item._id, {
				state: isMedia ? "pending" : "waiting_media",
				attemptExpiresAt: null,
			});
			await ctx.scheduler.runAfter(0, internal.files_transfer.advance, args);
			return null;
		}

		const workId = await files_transfer_workpool.enqueueAction(
			ctx,
			internal.files_nodes_content.copy_transfer_file,
			{ itemId: item._id, attempt },
			{
				retry: false,
				onComplete: internal.files_transfer.handle_copy_complete,
				context: { itemId: item._id, attempt },
			},
		);
		await ctx.db.patch("files_transfer_items", item._id, { workId });
		await ctx.db.patch("files_transfer_runs", run._id, { inFlight: run.inFlight + 1 });
		await ctx.db.patch("activities", activity._id, {
			deadlineAt: run.fixedDeadline ? activity.deadlineAt : Date.now() + RUN_TIMEOUT_MS,
			updatedAt: Date.now(),
		});

		await ctx.scheduler.runAfter(0, internal.files_transfer.advance, args);
		return null;
	}
}

export const advance = internalMutation({
	args: { runId: v.id("files_transfer_runs") },
	returns: v.null(),
	handler: db_advance,
});

/**
 * Callbacks and expiry share the same Stop and retry rules.
 */
async function db_finish_copy_attempt(args: {
	ctx: MutationCtx;
	item: Doc<"files_transfer_items">;
	run: Doc<"files_transfer_runs">;
	now: number;
}) {
	const { ctx, item, run, now } = args;

	const inFlight = item.workId ? run.inFlight - 1 : run.inFlight;
	await ctx.db.patch("files_transfer_runs", run._id, { inFlight });

	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	if (activity.status === "stopping") {
		await db_cancel_items({ ctx, run: { ...run, inFlight }, now });
		return;
	}

	if (item.state === "copying") {
		if (
			activity.status === "awaiting_input" ||
			item.errorCode === files_MOVE_WAIT_CODE ||
			item.attempt < MAX_ATTEMPTS
		) {
			await ctx.db.patch("files_transfer_items", item._id, { state: "pending" });
		} else {
			await files_transfer_db_fail_copy_item(ctx, {
				itemId: item._id,
				attempt: item.attempt,
				message: "Could not copy file",
			});
		}
	}
}

export const handle_copy_complete = internalMutation({
	args: vOnCompleteArgs(v.object({ itemId: v.id("files_transfer_items"), attempt: v.number() })),
	returns: v.null(),
	handler: async (ctx, args) => {
		const item = await ctx.db.get("files_transfer_items", args.context.itemId);
		// A canceled or superseded worker's callback must no-op.
		if (!item || item.attempt !== args.context.attempt || item.workId !== args.workId) return null;

		const run = await ctx.db.get("files_transfer_runs", item.runId);
		if (!run) return null;

		await files_nodes_content_db_discard_transfer_file_attempt(ctx, args.context);
		await ctx.db.patch("files_transfer_items", item._id, { workId: null, attemptExpiresAt: null });
		await db_finish_copy_attempt({ ctx, item, run, now: Date.now() });

		// A failed attempt retries after a short pause.
		const activity = await files_transfer_status_db_require_activity(ctx, run._id);
		if (activity.status === "running" || activity.status === "stopping")
			await ctx.scheduler.runAfter(args.result.kind === "failed" ? 1000 : 0, internal.files_transfer.advance, {
				runId: run._id,
			});
		return null;
	},
});

// #endregion advance

/**
 * Deletion callers drain this before deleting memberships, files, and assets.
 */
export async function files_transfer_db_delete_run_batch(
	ctx: MutationCtx,
	args: { runId: Id<"files_transfer_runs">; batchSize: number },
) {
	const { runId } = args;
	const run = await ctx.db.get("files_transfer_runs", runId);
	if (!run) return { done: true, deletedCount: 0 };
	const activity = await files_transfer_status_db_require_activity(ctx, run._id);
	// Retry copies this run's item list first. Keep the old docs until that step ends.
	const copyingRetry = await ctx.db
		.query("files_transfer_runs")
		.withIndex("by_retryOf", (q) => q.eq("retryOf", runId).eq("step", "retry"))
		.first();
	if (copyingRetry) return { done: false, deletedCount: 0 };

	if (activities_is_active(activity.status)) {
		await db_stop_run({ ctx, run, errorMessage: null });
		if (run.step === "retry") return { done: false, deletedCount: 0 };
	}
	const cohort = await db_get_active_move_cohort(ctx, run);
	if (cohort?.origin.kind === "transfer" && cohort.origin.runId === run._id) return { done: false, deletedCount: 0 };

	const batchSize = Math.max(1, Math.min(50, args.batchSize));
	const selection = await ctx.db
		.query("files_transfer_selection_items")
		.withIndex("by_run_order", (q) => q.eq("runId", runId))
		.take(batchSize);
	if (selection.length) {
		for (const item of selection) await ctx.db.delete("files_transfer_selection_items", item._id);
		return { done: false, deletedCount: selection.length };
	}
	const items = await ctx.db
		.query("files_transfer_items")
		.withIndex("by_run_order", (q) => q.eq("runId", runId))
		.take(batchSize);
	for (const item of items) {
		await files_nodes_content_db_discard_transfer_file_attempt(ctx, { itemId: item._id, attempt: item.attempt });
		await files_nodes_content_db_discard_transfer_file_capture(ctx, { itemId: item._id });
		await ctx.db.delete("files_transfer_items", item._id);
	}
	if (items.length === batchSize) return { done: false, deletedCount: items.length };

	// The Stop fence and deleted work items prevent late workers from publishing.
	await activities_db_finish(ctx, { sourceId: runId, status: "canceled", errorMessage: null, now: Date.now() });
	if (run.kind === "copy") {
		await files_pending_holds_db_finish(ctx, { producer: { kind: "files_transfer_run", id: runId } });
		await db_delete_copy_op({ ctx, runId, now: Date.now() });
	}
	const holds = await files_pending_holds_db_release_producer_batch(ctx, {
		producer: { kind: "files_transfer_run", id: runId },
	});
	if (!holds.done || holds.deletedCount) return { done: false, deletedCount: items.length + holds.deletedCount };

	const deletedActivity = await activities_db_delete(ctx, activity._id);
	if (!deletedActivity.done) return { done: false, deletedCount: items.length + deletedActivity.deletedCount };

	await ctx.db.delete("files_transfer_runs", runId);
	if (run.kind === "move")
		await ctx.scheduler.runAfter(0, internal.files_move_cohorts.cleanup_origin, {
			origin: { kind: "transfer", runId },
			cursor: null,
		});
	return { done: true, deletedCount: items.length + 1 + deletedActivity.deletedCount };
}

export const delete_run_batch = internalMutation({
	args: { runId: v.id("files_transfer_runs") },
	returns: v.null(),
	handler: async (ctx, args) => {
		const deleted = await files_transfer_db_delete_run_batch(ctx, { ...args, batchSize: 50 });
		if (!deleted.done) {
			await ctx.scheduler.runAfter(0, internal.files_transfer.delete_run_batch, args);
		}
		return null;
	},
});

/**
 * Expired attempts cannot publish, even if their action returns after its worker was canceled.
 */
export const recover_expired_attempts = internalMutation({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		const now = Date.now();
		const items = await ctx.db
			.query("files_transfer_items")
			.withIndex("by_attemptExpiresAt", (q) => q.gt("attemptExpiresAt", null).lte("attemptExpiresAt", now))
			.take(50);
		for (const item of items) {
			const run = await ctx.db.get("files_transfer_runs", item.runId);
			if (item.workId) await files_transfer_workpool.cancel(ctx, item.workId);
			await files_nodes_content_db_discard_transfer_file_attempt(ctx, { itemId: item._id, attempt: item.attempt });
			await ctx.db.patch("files_transfer_items", item._id, { workId: null, attemptExpiresAt: null });
			if (!run) {
				await files_nodes_content_db_discard_transfer_file_capture(ctx, { itemId: item._id });
				continue;
			}
			const activity = await files_transfer_status_db_require_activity(ctx, run._id);
			if (!activities_is_active(activity.status)) {
				await files_nodes_content_db_discard_transfer_file_capture(ctx, { itemId: item._id });
				continue;
			}
			await db_finish_copy_attempt({ ctx, item, run, now });
			if (activity.status === "running" || activity.status === "stopping")
				await ctx.scheduler.runAfter(0, internal.files_transfer.advance, { runId: run._id });
		}
		return null;
	},
});

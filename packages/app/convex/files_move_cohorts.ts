import { Result } from "common/errors-as-values-utils.ts";
import type { PaginationResult, WithoutSystemFields } from "convex/server";
import { v } from "convex/values";
import { doc } from "convex-helpers/validators";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { internalMutation } from "./functions.ts";
import {
	files_metadata_maps_db_delete,
	files_metadata_maps_db_read,
	files_metadata_maps_db_write,
} from "../server/files-metadata-maps.ts";
import app_convex_schema from "./schema.ts";
import {
	files_nodes_db_check_replacement_upload,
	files_nodes_db_get_content_version,
	files_nodes_db_resume_file_content_materialization,
} from "./files_nodes_db.ts";
import {
	files_nodes_db_require_writable,
	files_nodes_user_write_context,
	type files_nodes_WriteContext,
} from "../server/files-write-policy.ts";
import { files_write_policy_db_has_write_context_permission } from "./files_write_policy_db.ts";
import { files_subtree_ops_db_find_repair, files_subtree_ops_db_recover } from "./files_subtree_ops_db.ts";
import { files_subtree_ops_db_start_rebuild } from "./files_subtree_ops_rebuild.ts";
import { files_move_reservations_db_take_waiters } from "../server/files-move-reservations.ts";
import {
	files_pending_overlay_db_can_join_step,
	files_pending_overlay_db_set_cohort_staging,
	files_pending_overlay_db_set_cohort_allocation,
	files_pending_overlay_db_set_cohort_materialization,
	files_pending_overlay_db_wake_job,
} from "../server/files-pending-overlay.ts";
import {
	files_move_reservations_db_check,
	files_move_reservations_db_get_source,
} from "../server/files-move-reservations.ts";
import {
	files_saved_placement_db_bump_search_generation,
	files_saved_placement_db_get_node,
	files_saved_placement_db_get_slot,
	files_saved_placement_db_get_publish_receipt,
} from "../server/files-saved-placement.ts";
import {
	activities_db_get_by_source_id,
	activities_db_require_by_source_id,
	activities_is_active,
} from "./activities_db.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { organizations_membership_lifetimes_db_get } from "./organizations_membership_lifetimes.ts";
import {
	public_api_credentials_db_get_write_context,
	public_api_credentials_db_is_live,
} from "./public_api_credentials_db.ts";
import { files_pending_nodes_db_can_save_to_copied_parent } from "./files_pending_nodes_db.ts";
import { billing_pick_billed_user_id } from "./billing_db.ts";
import {
	files_media_validation_db_capture_versions,
	files_media_validation_db_versions_match,
	files_media_validation_db_advance_version,
} from "./files_media_validation.ts";
import {
	files_ancestor_fields,
	files_ancestor_ids,
	files_content_type_index_fields,
	files_derive_tree_path_for_file_node,
	files_lowercase_extension,
	files_check_name_and_path_length,
	files_archive_operation_id_new,
	files_PATH_MAX_LENGTH,
	files_MOVE_REPAIR_STUCK_CODE,
} from "../shared/files.ts";
import { files_sort_text_key } from "../shared/files-sort.ts";
import { path_join, path_extract_segments_from } from "../server/server-utils.ts";
import { files_transfer_source_versions_equal } from "./files_transfer.ts";
import { files_updated_by_db_sync_node } from "./files_updated_by.ts";
import { files_share_rows_db_sync_node } from "../server/files-share-rows.ts";
import { files_content_heads_db_for_head } from "../server/files-content-heads.ts";
import { files_view_marks_db_range, files_view_marks_is_table } from "../server/files-view-marks.ts";
import {
	files_trash_entries_db_insert,
	files_trash_entries_db_sync,
	files_trash_entries_db_sync_draft_parents,
} from "../server/files-trash-entries.ts";
import { files_share_links_db_delete } from "./files_share_links_db.ts";
import {
	files_move_content_db_create,
	files_move_content_db_finish,
	files_move_content_db_abort,
	files_move_content_db_publish_accounting,
	files_move_content_db_release_claims,
	files_move_content_changes_saved_content,
	files_move_content_PAGE_SIZE,
} from "./files_move_content_db.ts";
import type { files_move_content_db_stage } from "./files_move_content.ts";
import { files_move_media_db_validate_next } from "./files_move_media_db.ts";
import {
	files_move_owner_work_db_collect_node,
	files_move_owner_work_db_collect_closure,
	files_move_owner_work_db_stage,
	files_move_owner_work_db_finish,
	files_move_owner_work_db_abort,
} from "./files_move_owner_work.ts";
import { billing_db_check_credits, billing_db_debit_anonymous_snapshot } from "./billing_db.ts";
import {
	files_pending_update_runs_db_record_cohort_publication,
	files_pending_update_runs_db_resume_parked,
} from "./files_pending_update_runs_db.ts";
import { files_transfer_db_record_cohort_publication } from "./files_transfer.ts";
import {
	files_db_create_unshared_checker,
	files_db_delete_pending_update,
	files_db_advance_pending_review_version,
	files_db_retire_pending_update_yjs_states,
} from "../server/files.ts";
import {
	files_pending_update_db_delete_chunks,
	files_pending_update_db_release_replacement_asset,
} from "./files_pending_updates_db.ts";
import { should_never_happen } from "../shared/shared-utils.ts";
import {
	files_index_db_finish_move,
	files_index_db_prepare_move,
	files_index_db_join_queue,
	files_index_db_release_ticket,
	files_index_db_ticket,
	files_index_db_wake_behind,
} from "../server/files-index.ts";
import { files_access_version_messages_route } from "../server/files-access-version.ts";
import {
	channels_notifications_db_advance_authority,
	channels_notifications_db_enqueue_access,
} from "../server/channels-notifications.ts";

// Reuse loaded modules. Keep each request's state inside its handler.
export const experimental_reuseContext = true;

const WAKE_PAGE_SIZE = 8;
const RUN_TIMEOUT_MS = 30 * 60 * 1000;
const RECOVER_IDLE_MS = 2 * 60 * 1000;
const CLEANUP_DEADLINE_MS = 5 * 60 * 1000;
const REPAIR_RETRY_MS = 30 * 1000;
const REPAIR_RETRY_MAX_MS = 60 * 60 * 1000;
const REPAIR_STUCK_COUNT = 8;
/**
 * After this many failed repair tries in a row, the starter sees that the Move needs help.
 */
const REPAIR_HELP_COUNT = 3;
const REPAIR_STUCK_MESSAGE =
	"Your files are already in their new place. A cleanup step keeps failing. We try again on our own. Until it finishes, other Moves, Trash changes and access changes in this workspace wait.";

function placement_header(node: Doc<"files_nodes">) {
	const {
		_id: _id,
		_creationTime: _creationTime,
		organizationId: _organizationId,
		workspaceId: _workspaceId,
		createdBy: _createdBy,
		readOnly: _readOnly,
		readOnlyDecisionId: _readOnlyDecisionId,
		moveCohortId: _moveCohortId,
		scopeOpId: _scopeOpId,
		purgeRunId: _purgeRunId,
		...header
	} = node;
	return header;
}

function placement_header_from_place(place: Doc<"files_saved_places">) {
	const {
		_id: _id,
		_creationTime: _time,
		cohortId: _cohort,
		view: _view,
		nodeId: _node,
		nodeCreationTime: _creation,
		organizationId: _org,
		workspaceId: _workspace,
		contentId: _content,
		...header
	} = place;
	// Explicit optional fields clear values from the other view.
	return {
		...header,
		archivedPathLength: place.archivedPathLength,
		archivedPath: place.archivedPath,
		parentScopeNodeId: place.parentScopeNodeId,
		extendedScopeNodeId: place.extendedScopeNodeId,
		parentExtendedScopeNodeId: place.parentExtendedScopeNodeId,
		isPublic: place.isPublic,
		...files_ancestor_fields(files_ancestor_ids(place)),
	};
}

async function db_read_membership(
	ctx: QueryCtx | MutationCtx,
	args: Pick<Doc<"files_move_cohorts">, "organizationId" | "workspaceId" | "userId" | "membershipId">,
) {
	return await Promise.all([
		ctx.db.get("users", args.userId),
		ctx.db.get("organizations_workspaces", args.workspaceId),
		ctx.db.get("organizations", args.organizationId),
		organizations_membership_lifetimes_db_get(ctx, args),
		organizations_db_get_membership(ctx, { userId: args.userId, membershipId: args.membershipId }),
	]);
}

type MembershipReads = {
	docs?: Awaited<ReturnType<typeof db_read_membership>>;
	checkUnshared?: ReturnType<typeof files_db_create_unshared_checker>;
};
type MessagesReset = { done: boolean };

async function db_get_membership(
	ctx: QueryCtx | MutationCtx,
	args: Pick<
		Doc<"files_move_cohorts">,
		"organizationId" | "workspaceId" | "userId" | "membershipId" | "membershipLifetime"
	>,
	docs?: MembershipReads["docs"],
) {
	const [user, workspace, organization, lifetime, membership] = docs ?? (await db_read_membership(ctx, args));
	if (
		!user ||
		user.deletedAt !== undefined ||
		!workspace ||
		!organization ||
		workspace.organizationId !== args.organizationId ||
		workspace.pluginDataPurgeStartedAt !== undefined ||
		!membership ||
		!lifetime?.active ||
		lifetime.membershipId !== args.membershipId ||
		lifetime.lifetime !== args.membershipLifetime
	)
		return Result({ _nay: { name: "permission_denied", message: "This Move is no longer available." } });
	return Result({ _yay: { membership, organization } });
}

async function db_begin(
	ctx: MutationCtx,
	args: Pick<
		WithoutSystemFields<Doc<"files_move_cohorts">>,
		| "organizationId"
		| "workspaceId"
		| "userId"
		| "membershipId"
		| "membershipLifetime"
		| "origin"
		| "fence"
		| "attemptFence"
		| "itemCount"
	>,
	/**
	 * The place of a new ticket in the workspace queue. See `files_index_db_join_queue`.
	 */
	order: number,
) {
	const authorized = await db_get_membership(ctx, args);
	if (authorized._nay) return authorized;
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) => q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId))
		.unique();
	if (slot?.cohortId) {
		const current = await ctx.db.get("files_move_cohorts", slot.cohortId);
		if (
			current &&
			current.origin.kind === args.origin.kind &&
			current.origin.runId === args.origin.runId &&
			(current.origin.kind === "review" && args.origin.kind === "review"
				? current.origin.unitId === args.origin.unitId && current.origin.planEpoch === args.origin.planEpoch
				: current.origin.kind === "transfer" &&
					args.origin.kind === "transfer" &&
					current.origin.itemId === args.origin.itemId) &&
			current.fence === args.fence &&
			current.attemptFence === args.attemptFence
		)
			return Result({ _yay: current._id });
	}
	// A repair may start after Review planning. Its paths must settle before a view is selected.
	if (args.origin.kind === "review" && (await files_subtree_ops_db_find_repair(ctx, args)))
		return Result({ _nay: { name: "repair_busy", message: "Files are still being updated. This review will wait." } });
	const queue = {
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
		owner: { ...args.origin, fence: args.fence, attemptFence: args.attemptFence },
		order,
	};
	// A new ticket commits alone. The caller looks at the queue in its next transaction
	// (`files_index_db_join_queue` says why).
	//
	// This also covers a later root of a Move, or a later unit of a Review. It takes its ticket at its
	// run's old place, ahead of index runs that came later. Those runs do not see the ticket before it
	// commits, so they keep publishing files, and each publish bumps the search number. The group's
	// first steps bump that number too, so a start in the same transaction lost every write conflict.
	const joinedId = await files_index_db_join_queue(ctx, queue);
	if (joinedId)
		return Result({
			_nay: { name: "queue_joined", message: "This Move joined the workspace queue.", data: { ticketId: joinedId } },
		});
	const ticket = await files_index_db_ticket(ctx, queue);
	if (!ticket.first || slot?.cohortId || (slot && "indexRunId" in slot)) {
		// The job at the front gives the queue to the next job when it ends. Wake only in the rare case
		// that `files_index_db_wake_behind` explains.
		await files_index_db_wake_behind(ctx, { ...args, ahead: ticket.before });
		return Result({ _nay: { name: "move_busy", message: "Another file update is finishing. This Move will wait." } });
	}
	const pins = await files_media_validation_db_capture_versions(ctx, { userId: args.userId, scopes: [args] });
	const now = Date.now();
	const cohortId = await ctx.db.insert("files_move_cohorts", {
		...args,
		workId: null,
		deadlineAt: now + RUN_TIMEOUT_MS,
		reviewDeadlineAt: now + RUN_TIMEOUT_MS,
		phase: "staging",
		visibleView: "before",
		step: 0,
		workPhase: "items",
		operationTime: now,
		publishedAt: null,
		stagedItemCount: 0,
		validatedItemCount: 0,
		pendingWorkCount: 0,
		affectedNodeCount: 0,
		materializedNodeCount: 0,
		proofEpoch: 1,
		// The first two pins are the access clocks. A Move skips the content clock, so new files elsewhere do not stop it.
		clockPins: {
			organization: pins.versions[0] as Doc<"files_move_cohorts">["clockPins"]["organization"],
			workspace: pins.versions[1] as Doc<"files_move_cohorts">["clockPins"]["workspace"],
			review: pins.pendingVersions[0]!,
		},
		billedUserId: billing_pick_billed_user_id({ userId: args.userId, organization: authorized._yay.organization }),
		contentCostCents: 0,
		storedByteDelta: 0,
		storedFileCount: 0,
		billingApplied: false,
		privateByteDelta: 0,
		privateNodeDelta: 0,
		privateAccountingApplied: false,
		planningCursor: null,
		stagingCursor: null,
		validationCursor: null,
		cleanupCursor: null,
		errorCode: null,
		errorMessage: null,
		conflictItemId: null,
	});
	const fields = {
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
		cohortId,
		visibleView: "before" as const,
		migrationDirection: "to_cohort" as const,
	};
	if (slot) await ctx.db.replace("files_move_workspace_slots", slot._id, fields);
	else await ctx.db.insert("files_move_workspace_slots", fields);
	await files_saved_placement_db_bump_search_generation(ctx, args);
	return Result({ _yay: cohortId });
}

/**
 * A sealed review unit is the manifest. No call loads the whole selection.
 */
export async function files_move_cohorts_db_begin_review_unit(
	ctx: MutationCtx,
	args: {
		runId: Id<"files_pending_update_runs">;
		unitId: Id<"files_pending_update_run_units">;
		planEpoch: number;
		fence: number;
		attemptFence: number;
	},
) {
	const run = await ctx.db.get("files_pending_update_runs", args.runId);
	const unit = await ctx.db.get("files_pending_update_run_units", args.unitId);
	if (
		!run ||
		run.kind !== "accept" ||
		run.step !== "running" ||
		run.fence !== args.fence ||
		run.planEpoch !== args.planEpoch ||
		!unit ||
		unit.runId !== run._id ||
		unit.kind !== "cohort" ||
		unit.planEpoch !== args.planEpoch ||
		unit.status !== "preparing" ||
		unit.attemptFence !== args.attemptFence
	)
		return Result({ _nay: { name: "stopped", message: "This review attempt is no longer running." } });
	const activity = await activities_db_require_by_source_id(ctx, run._id);
	if (
		!activities_is_active(activity.status) ||
		activity.deadlineAt <= Date.now() ||
		!activity.membershipId ||
		typeof activity.membershipLifetime !== "number"
	)
		return Result({ _nay: { name: "stopped", message: "This review attempt has stopped." } });
	if (!run.graphPlanId) throw should_never_happen("Review unit has no sealed graph", args);
	const plan = await ctx.db.get("files_pending_update_plans", run.graphPlanId);
	if (!plan || plan.phase !== "ready" || plan.epoch !== args.planEpoch || plan.runId !== run._id)
		throw should_never_happen("Review unit graph is not ready", args);

	// Like the roots of a Move, every unit of a Review takes its ticket at the place of the first unit.
	const order = run.queueOrder ?? Date.now();
	if (run.queueOrder === undefined) await ctx.db.patch("files_pending_update_runs", run._id, { queueOrder: order });
	const started = await db_begin(
		ctx,
		{
			organizationId: run.organizationId,
			workspaceId: run.workspaceId,
			userId: run.userId,
			membershipId: activity.membershipId,
			membershipLifetime: activity.membershipLifetime,
			origin: { kind: "review", runId: run._id, unitId: unit._id, planEpoch: args.planEpoch },
			fence: args.fence,
			attemptFence: args.attemptFence,
			itemCount: unit.itemCount,
		},
		order,
	);
	if (started._yay) await ctx.db.patch("files_pending_update_run_units", unit._id, { cohortId: started._yay });
	return started;
}

async function db_reserve_source(
	ctx: MutationCtx,
	cohort: Doc<"files_move_cohorts">,
	source: Doc<"files_move_source_reservations">["source"],
	mode: Doc<"files_move_source_reservations">["mode"],
) {
	const existing = await ctx.db
		.query("files_move_source_reservations")
		.withIndex("by_source", (q) => q.eq("source.kind", source.kind).eq("source.id", source.id))
		.unique();
	if (existing) {
		if (existing.cohortId !== cohort._id)
			return Result({ _nay: { name: "move_busy", message: "This input is being moved." } });
		if ((mode === "children" || mode === "subtree") && existing.mode === "placement")
			await ctx.db.patch("files_move_source_reservations", existing._id, { mode });
		return Result({ _yay: existing._id });
	}
	return Result({
		_yay: await ctx.db.insert("files_move_source_reservations", {
			cohortId: cohort._id,
			source,
			mode,
			userId: source.kind === "private" || source.kind === "proposal" ? cohort.userId : null,
			generation: cohort.proofEpoch,
		}),
	});
}

async function db_claim_slot(
	ctx: MutationCtx,
	cohort: Doc<"files_move_cohorts">,
	args: { parentId: Doc<"files_nodes">["parentId"]; name: string; afterNodeId?: Id<"files_nodes"> },
) {
	const existing = await ctx.db
		.query("files_move_slot_claims")
		.withIndex("by_workspace_slot", (q) =>
			q
				.eq("organizationId", cohort.organizationId)
				.eq("workspaceId", cohort.workspaceId)
				.eq("parentId", args.parentId)
				.eq("name", args.name),
		)
		.unique();
	if (existing) {
		if (existing.cohortId !== cohort._id)
			return Result({ _nay: { name: "move_busy", message: "This destination is being moved." } });
		if (args.afterNodeId && existing.afterNodeId && existing.afterNodeId !== args.afterNodeId)
			return Result({ _nay: { name: "needs_review", message: "Two selected items have the same destination." } });
		if (args.afterNodeId) await ctx.db.patch("files_move_slot_claims", existing._id, { afterNodeId: args.afterNodeId });
		return Result({ _yay: existing._id });
	}
	const before = await files_saved_placement_db_get_slot(
		ctx.db,
		{ ...cohort, ...args },
		{ cohortId: cohort._id, view: "before" },
	);
	return Result({
		_yay: await ctx.db.insert("files_move_slot_claims", {
			cohortId: cohort._id,
			organizationId: cohort.organizationId,
			workspaceId: cohort.workspaceId,
			parentId: args.parentId,
			name: args.name,
			beforeNodeId: before?._id ?? null,
			afterNodeId: args.afterNodeId ?? null,
		}),
	});
}

/**
 * Who a Move step acts as: the person's membership, and the write context its access checks use. A
 * Move that an API key bound to a service account started checks access as the account.
 */
type MoveActor = {
	membership: Doc<"organizations_workspaces_users">;
	writeContext: files_nodes_WriteContext;
	/**
	 * True when an API key started the Move. It refuses each item alone, like `files/delete`.
	 */
	apiRun: boolean;
	/**
	 * The items to check until a protected API Move publishes.
	 */
	unsharedMove: {
		targetParent: Doc<"files_transfer_runs">["targetParent"];
		source: Doc<"files_transfer_items">["source"];
		replacement: Doc<"files_transfer_items">["conflictTarget"];
	} | null;
};

async function db_authorize_node(
	ctx: QueryCtx | MutationCtx,
	cohort: Doc<"files_move_cohorts">,
	actor: MoveActor,
	node: Doc<"files_nodes"> | null,
	privateSource?: Doc<"files_pending_nodes">,
) {
	if (node && (node.organizationId !== cohort.organizationId || node.workspaceId !== cohort.workspaceId))
		return Result({ _nay: { name: "permission_denied", message: "Permission denied" } });
	// An API Move gets a named refusal, so it refuses this item alone. Without a name, the Move asks for
	// review: the app shows that, but an API Move would stop with "Source changed".
	if (
		!(await files_write_policy_db_has_write_context_permission(ctx, {
			...cohort,
			writeContext: actor.writeContext,
			membership: actor.membership,
			node,
			permission: "content.write",
		}))
	)
		return Result({
			_nay: { ...(actor.apiRun ? { name: "permission_denied" } : {}), message: "Permission denied" },
		});
	if (node) {
		const writable = await files_nodes_db_require_writable(ctx, {
			...cohort,
			writeContext: actor.writeContext,
			target: { kind: "node", node },
		});
		if (
			writable._nay &&
			privateSource &&
			(await files_pending_nodes_db_can_save_to_copied_parent(ctx, {
				membership: actor.membership,
				node: privateSource,
				savedParent: node,
				cohort: { cohortId: cohort._id, fence: cohort.fence, attemptFence: cohort.attemptFence },
			}))
		)
			return Result({ _yay: null });
		return writable;
	}
	return Result({ _yay: null });
}

/**
 * Get who a check acts as for one record. The user approved one delete that ignores Read-only, so the
 * records of that delete (its root and the items inside it) skip only the Read-only flag. Records of any
 * other change in the same group, and the anchor folders around it, keep the normal checks.
 */
async function db_get_record_actor(
	ctx: QueryCtx | MutationCtx,
	actor: MoveActor,
	record: Doc<"files_move_cohort_nodes">,
) {
	if ((record.role !== "selected" && record.role !== "descendant") || !record.itemId) return actor;
	const item = await ctx.db.get("files_move_cohort_items", record.itemId);
	return item?.ignoreReadOnly ? { ...actor, writeContext: { ...actor.writeContext, force: true } } : actor;
}

async function db_reserve_saved(
	ctx: MutationCtx,
	cohort: Doc<"files_move_cohorts">,
	args: {
		node: Doc<"files_nodes">;
		role: Doc<"files_move_cohort_nodes">["role"];
		itemId?: Id<"files_move_cohort_items">;
	},
) {
	const { node } = args;
	const existing = await ctx.db
		.query("files_move_cohort_nodes")
		.withIndex("by_cohort_node", (q) => q.eq("cohortId", cohort._id).eq("nodeId", node._id))
		.unique();
	if (existing) {
		// A destination anchor can later become a source folder in this same Move.
		if (node.kind === "folder" && args.role !== "anchor") {
			const held = await db_reserve_source(ctx, cohort, { kind: "saved", id: node._id }, "children");
			if (held._nay) return held;
		}
		if (
			args.itemId &&
			(existing.itemId === null ||
				existing.role === "anchor" ||
				(args.role === "replacement" && existing.role === "descendant"))
		)
			await ctx.db.patch("files_move_cohort_nodes", existing._id, {
				itemId: args.itemId,
				role: args.role,
				status: "planned",
			});
		return Result({ _yay: existing._id });
	}
	const busy = await files_move_reservations_db_check(ctx.db, { source: { kind: "saved", id: node._id } });
	if (busy._nay) return busy;
	const source = await db_reserve_source(
		ctx,
		cohort,
		{ kind: "saved", id: node._id },
		node.kind === "folder" && args.role !== "anchor" ? "children" : "placement",
	);
	if (source._nay) return source;
	const claim = node.archiveOperationId === null ? await db_claim_slot(ctx, cohort, node) : Result({ _yay: null });
	if (claim._nay) return claim;
	const place = {
		cohortId: cohort._id,
		nodeId: node._id,
		nodeCreationTime: node._creationTime,
		organizationId: cohort.organizationId,
		workspaceId: cohort.workspaceId,
		...placement_header(node),
		contentId: null,
	};
	const beforePlaceId = await ctx.db.insert("files_saved_places", { ...place, view: "before" });
	const afterPlaceId = await ctx.db.insert("files_saved_places", { ...place, view: "after" });
	const latest = (await ctx.db.get("files_move_cohorts", cohort._id))!;
	const nodeRecordId = await ctx.db.insert("files_move_cohort_nodes", {
		cohortId: cohort._id,
		nodeId: node._id,
		order: latest.affectedNodeCount,
		role: args.role,
		itemId: args.itemId ?? null,
		beforePlaceId,
		afterPlaceId,
		sourceContentVersion: await files_nodes_db_get_content_version(ctx, node),
		status: "planned",
		validatedEpoch: null,
		sourceReservationId: source._yay,
	});
	await ctx.db.patch("files_nodes", node._id, { moveCohortId: cohort._id });
	await ctx.db.patch("files_move_cohorts", cohort._id, { affectedNodeCount: latest.affectedNodeCount + 1 });
	return Result({ _yay: nodeRecordId });
}

export async function files_move_cohorts_db_schedule(
	ctx: MutationCtx,
	args: { cohortId: Id<"files_move_cohorts">; delayMs?: number; handoff?: boolean },
) {
	let cohort = await ctx.db.get("files_move_cohorts", args.cohortId);
	if (!cohort || cohort.phase === "complete") return;
	// Start ready steps before scheduling the first job. Stop at a parent page or publication.
	if (!args.handoff && !cohort.runJob && cohort.step === 0 && (await files_pending_overlay_db_can_join_step(ctx, 4))) {
		await files_move_cohorts_db_advance(
			ctx,
			{ cohortId: cohort._id, step: cohort.step, runGeneration: null, join: true },
			4,
		);
		cohort = (await ctx.db.get("files_move_cohorts", args.cohortId))!;
		if (cohort.phase === "complete") return;
	}
	if (!args.handoff && cohort.runJob?.step === cohort.step) {
		const job = await ctx.db.system.get(cohort.runJob.id);
		if (job?.state.kind === "pending" || job?.state.kind === "inProgress") return;
	}
	const generation = (cohort.runJob?.generation ?? 0) + 1;
	const id = await ctx.scheduler.runAfter(args.delayMs ?? 0, internal.files_move_run.run, {
		cohortId: cohort._id,
		step: cohort.step,
		runGeneration: generation,
		mode: "chain",
	});
	await ctx.db.patch("files_move_cohorts", cohort._id, { runJob: { id, step: cohort.step, generation } });
}

export async function files_move_cohorts_db_request_stop(
	ctx: MutationCtx,
	args: { cohortId: Id<"files_move_cohorts">; error?: { name: string; message: string } },
) {
	const cohort = await ctx.db.get("files_move_cohorts", args.cohortId);
	if (!cohort || cohort.phase === "complete") return;
	if (cohort.publishedAt === null && cohort.phase !== "aborting") {
		await ctx.db.patch("files_move_cohorts", cohort._id, {
			phase: "aborting",
			workPhase: "abort_content",
			step: cohort.step + 1,
			cleanupCursor: null,
			errorCode: args.error?.name ?? "stopped",
			errorMessage: args.error?.message ?? "This Move stopped before it was saved.",
		});
		await db_save_slot_abort(ctx, cohort);
	}
	await files_move_cohorts_db_schedule(ctx, args);
}

/**
 * Keep restored content and its search location before an active Move or Review publishes.
 */
export async function files_move_cohorts_db_follow_restore(ctx: MutationCtx, args: { nodeId: Id<"files_nodes"> }) {
	const reservation = await files_move_reservations_db_get_source(ctx.db, { kind: "saved", id: args.nodeId });
	const cohort = reservation ? await ctx.db.get("files_move_cohorts", reservation.cohortId) : null;
	if (!cohort || cohort.publishedAt !== null) return;
	if (cohort.origin.kind === "transfer") {
		const record = await ctx.db
			.query("files_move_cohort_nodes")
			.withIndex("by_cohort_node", (q) => q.eq("cohortId", cohort._id).eq("nodeId", args.nodeId))
			.unique();
		if (record?.role !== "replacement") {
			if (!record || !["sides", "owners_stage", "validate", "publish"].includes(cohort.workPhase)) return;
			// Restore may replace metadata that was already copied. Stage its new docs before publication.
			let order = record.order - 1;
			if (cohort.workPhase === "sides" && cohort.stagingCursor) {
				const cursor = JSON.parse(cohort.stagingCursor) as { order: number };
				order = Math.min(order, cursor.order);
			}
			await db_save_step(ctx, cohort, {
				phase: "staging",
				workPhase: "sides",
				stagingCursor: JSON.stringify({ order, part: 0, page: null }),
				validationCursor: null,
			});
			return;
		}
	}
	await files_move_cohorts_db_request_stop(ctx, {
		cohortId: cohort._id,
		error: { name: "needs_review", message: "A file was restored. Review these changes again." },
	});
}

/**
 * Try a waiting repair now. A second click finds no waiting try and does nothing.
 */
export async function files_move_cohorts_db_retry_repair_now(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">) {
	if (cohort.phase === "complete" || cohort.repairNextRetryAt === undefined) return;
	await ctx.db.patch("files_move_cohorts", cohort._id, { repairNextRetryAt: undefined });
	// A new run generation, so the delayed try does nothing when it runs.
	await files_move_cohorts_db_schedule(ctx, { cohortId: cohort._id, handoff: true });
}

/**
 * Keep the parent job until its published headers or aborted candidates are repaired.
 */
export async function files_move_cohorts_db_stop_origin(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		origin:
			| { kind: "review"; runId: Id<"files_pending_update_runs"> }
			| { kind: "transfer"; runId: Id<"files_transfer_runs"> };
	},
) {
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) => q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId))
		.unique();
	const cohort = slot?.cohortId ? await ctx.db.get("files_move_cohorts", slot.cohortId) : null;
	if (
		!cohort ||
		cohort.phase === "complete" ||
		cohort.origin.kind !== args.origin.kind ||
		cohort.origin.runId !== args.origin.runId
	)
		return true;
	await files_move_cohorts_db_request_stop(ctx, { cohortId: cohort._id });
	return false;
}

export async function files_move_cohorts_db_begin_transfer_item(
	ctx: MutationCtx,
	args: {
		runId: Id<"files_transfer_runs">;
		itemId: Id<"files_transfer_items">;
		fence: number;
		attemptFence: number;
	},
) {
	const run = await ctx.db.get("files_transfer_runs", args.runId);
	const item = await ctx.db.get("files_transfer_items", args.itemId);
	if (
		!run ||
		run.kind !== "move" ||
		run.publication !== "saved" ||
		run.revision !== args.fence ||
		!item ||
		item.runId !== run._id ||
		item.attempt !== args.attemptFence ||
		item.state !== "pending"
	)
		return Result({ _nay: { name: "stopped", message: "This Move attempt is no longer running." } });
	const activity = await activities_db_require_by_source_id(ctx, run._id);
	if (!activities_is_active(activity.status) || activity.deadlineAt <= Date.now())
		return Result({ _nay: { name: "stopped", message: "This Move has stopped." } });

	// Each root takes its own ticket, but every root takes it at the place of the first root. So a Move
	// with many roots waits behind the queue once, not once per root. A root still gives up its ticket
	// while it waits for a repair, Rename or Copy: it keeps only its place, never a held ticket.
	const order = run.queueOrder ?? Date.now();
	if (run.queueOrder === undefined) await ctx.db.patch("files_transfer_runs", run._id, { queueOrder: order });
	return await db_begin(
		ctx,
		{
			organizationId: run.organizationId,
			workspaceId: run.workspaceId,
			userId: run.userId,
			membershipId: run.sourceScope.membershipId,
			membershipLifetime: run.sourceScope.membershipLifetime,
			origin: { kind: "transfer", runId: run._id, itemId: item._id },
			fence: args.fence,
			attemptFence: args.attemptFence,
			itemCount: 1,
		},
		order,
	);
}

async function db_parent_id(
	ctx: MutationCtx,
	cohort: Doc<"files_move_cohorts">,
	parent: Doc<"files_pending_nodes">["parent"],
) {
	if (parent.kind === "root") return Result({ _yay: "root" as const });
	if (parent.kind === "saved") return Result({ _yay: parent.id });
	const selected = await ctx.db
		.query("files_move_cohort_items")
		.withIndex("by_cohort_target", (q) =>
			q.eq("cohortId", cohort._id).eq("target.kind", "private").eq("target.id", parent.id),
		)
		.unique();
	if (selected) {
		const record = await ctx.db.get("files_move_cohort_nodes", selected.nodeRecordId);
		if (!record) throw should_never_happen("Private Move output has no record", { itemId: selected._id });
		return Result({ _yay: record.nodeId });
	}
	const receipt = await files_saved_placement_db_get_publish_receipt(ctx.db, { ...cohort, privateNodeId: parent.id });
	if (!receipt)
		return Result({ _nay: { name: "needs_review", message: "Save the destination folder with this Move." } });
	return Result({ _yay: receipt.savedNodeId });
}

async function db_allocate_private(
	ctx: MutationCtx,
	cohort: Doc<"files_move_cohorts">,
	node: Doc<"files_pending_nodes">,
	proposal: Doc<"files_pending_updates">,
) {
	if (node.userId !== cohort.userId || node.state !== "active" || !proposal.createIntent)
		return Result({ _nay: { name: "needs_review", message: "This draft changed. Review it again." } });
	const held = await db_reserve_source(
		ctx,
		cohort,
		{ kind: "private", id: node._id },
		node.kind === "folder" ? "subtree" : "placement",
	);
	if (held._nay) return held;
	const opted = await files_pending_overlay_db_set_cohort_allocation(ctx, {
		cohortId: cohort._id,
		fence: cohort.fence,
		attemptFence: cohort.attemptFence,
		privateNodeId: node._id,
	});
	if (opted._nay) return opted;
	// This output is after-only. Its final parent is resolved after every selected draft has an ID.
	//
	// Unlike a create, it skips `files_nodes_db_find_live_under_path`. A Move begins only when no
	// archive or Move job runs (`files_subtree_ops_db_find_repair`), so no live item is left under an
	// old folder path.
	const path = path_join("/", node.name);
	const intent = proposal.createIntent;
	const contentType = intent.kind === "folder" ? null : intent.contentType;
	const fields = {
		organizationId: cohort.organizationId,
		workspaceId: cohort.workspaceId,
		parentId: "root" as const,
		kind: node.kind,
		name: node.name,
		sortName: files_sort_text_key(node.name),
		path,
		treePath: files_derive_tree_path_for_file_node(path, node.kind),
		pathDepth: 1,
		lowercaseExtension: files_lowercase_extension(path, node.kind),
		contentType,
		...files_content_type_index_fields(contentType),
		assetId: intent.kind === "stored" ? intent.assetId : null,
		contentByteSize: intent.kind === "stored" ? intent.size : null,
		textKind: intent.kind === "text" ? intent.textKind : null,
		collaborationEnabled: intent.kind === "text" ? intent.collaborationEnabled : null,
		pendingContentVersion: 1,
		yjsSnapshotId: null,
		yjsLastSequenceId: null,
		statsId: null,
		contentTooLargeByteSize: null,
		contentShapeMismatchAt: null,
		contentYjsStateTooLargeByteSize: null,
		restrictedScopeNodeId: null,
		isRestrictedScopeRoot: false,
		extendedScopeNodeId: null,
		archiveOperationId: null,
		readOnly: proposal.copiedFrom?.sourceReadOnly ?? false,
		readOnlyDecisionId: proposal.copiedFrom?.sourceReadOnly ? crypto.randomUUID() : null,
		createdBy: cohort.userId,
		updatedBy: cohort.userId,
		updatedAt: cohort.operationTime,
		publishedFromPrivateNodeId: node._id,
		moveCohortId: cohort._id,
	};
	const nodeId = await ctx.db.insert("files_nodes", fields);
	const saved = (await ctx.db.get("files_nodes", nodeId))!;
	await files_metadata_maps_db_write(ctx.db, {
		organizationId: cohort.organizationId,
		workspaceId: cohort.workspaceId,
		owner: { kind: "saved", id: nodeId },
		entries: (await files_metadata_maps_db_read(ctx.db, { kind: "pending", id: proposal._id }))?.entries ?? [],
	});
	const afterPlaceId = await ctx.db.insert("files_saved_places", {
		cohortId: cohort._id,
		view: "after",
		nodeId,
		nodeCreationTime: saved._creationTime,
		organizationId: cohort.organizationId,
		workspaceId: cohort.workspaceId,
		...placement_header(saved),
		contentId: null,
	});
	const latest = (await ctx.db.get("files_move_cohorts", cohort._id))!;
	const nodeRecordId = await ctx.db.insert("files_move_cohort_nodes", {
		cohortId: cohort._id,
		nodeId,
		order: latest.affectedNodeCount,
		role: "allocated",
		itemId: null,
		beforePlaceId: null,
		afterPlaceId,
		sourceContentVersion: null,
		status: "planned",
		validatedEpoch: null,
		sourceReservationId: held._yay,
	});
	await db_reserve_source(
		ctx,
		cohort,
		{ kind: "saved", id: nodeId },
		node.kind === "folder" ? "children" : "placement",
	);
	await ctx.db.patch("files_move_cohorts", cohort._id, { affectedNodeCount: latest.affectedNodeCount + 1 });
	await ctx.db.insert("files_pending_node_publish_receipts", {
		organizationId: cohort.organizationId,
		workspaceId: cohort.workspaceId,
		userId: cohort.userId,
		privateNodeId: node._id,
		creationGeneration: node.creationGeneration,
		structuralRevision: node.structuralRevision,
		proposalRevision: proposal.revision,
		savedNodeId: nodeId,
		createdAt: cohort.operationTime,
		moveView: { cohortId: cohort._id, view: "after" },
		copiedReadOnlyDecisionId:
			saved.kind === "folder" && saved.readOnly ? (saved.readOnlyDecisionId ?? undefined) : undefined,
	});
	return Result({ _yay: nodeRecordId });
}

async function db_items(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">, actor: MoveActor) {
	const order = cohort.stagedItemCount;
	let target: Doc<"files_move_cohort_items">["target"];
	let origin: Doc<"files_move_cohort_items">["origin"];
	let proposal: Doc<"files_pending_updates"> | null = null;
	let input: Doc<"files_pending_update_run_items"> | null = null;
	let settlementOnly = false;
	let ignoreReadOnly = false;
	let parentPage = false;
	if (cohort.origin.kind === "review") {
		input = await ctx.db
			.query("files_pending_update_run_items")
			.withIndex("by_unit_order", (q) => q.eq("unitId", cohort.origin.kind === "review" ? cohort.origin.unitId : null))
			.order("asc")
			.paginate({ cursor: cohort.planningCursor, numItems: 1 })
			.then((page) => {
				return { item: page.page[0] ?? null, cursor: page.continueCursor };
			})
			.then(async (page) => {
				await ctx.db.patch("files_move_cohorts", cohort._id, { planningCursor: page.cursor });
				return page.item;
			});
		parentPage = true;
		if (!input) return Result({ _yay: { done: true, paged: true, parentPage } });
		const { runId, planEpoch, unitId } = cohort.origin;
		const runItemId = input._id;
		const plan = await ctx.db
			.query("files_pending_update_plans")
			.withIndex("by_run_epoch", (q) => q.eq("runId", runId).eq("epoch", planEpoch))
			.unique();
		if (!plan || plan.phase !== "ready")
			throw should_never_happen("Review item has no ready graph", { cohortId: cohort._id, itemId: input._id });
		const planned = await ctx.db
			.query("files_pending_update_plan_items")
			.withIndex("by_plan_runItem", (q) => q.eq("planId", plan._id).eq("runItemId", runItemId))
			.unique();
		if (!planned || planned.unitId !== unitId)
			throw should_never_happen("Review item is missing from its unit graph", {
				cohortId: cohort._id,
				itemId: input._id,
			});
		proposal = await ctx.db.get("files_pending_updates", input.pendingUpdateId);
		if (!proposal || proposal.revision !== input.reviewedRevision || proposal.userId !== cohort.userId)
			return Result({ _nay: { name: "needs_review", message: "A reviewed change was revised. Review it again." } });
		target = proposal.target;
		origin = { kind: "review", itemId: input._id };
		// The graph marks a selected occupant that this group replaces. Only a saved node can be one.
		settlementOnly = target.kind === "saved" && planned.settlementOnly;
		// The run already matched the approval to this revision. A replaced occupant only settles, so it
		// never skips Read-only.
		ignoreReadOnly = !settlementOnly && !!input.ignoreReadOnly && !!proposal.pendingArchive?.ignoreReadOnly;
	} else {
		if (order !== 0) return Result({ _yay: { done: true, paged: false, parentPage } });
		const transfer = await ctx.db.get("files_transfer_items", cohort.origin.itemId);
		if (!transfer) throw should_never_happen("Move origin item is missing", { cohortId: cohort._id });
		target = transfer.source;
		origin = { kind: "transfer", itemId: transfer._id };
	}
	const held = proposal
		? await db_reserve_source(ctx, cohort, { kind: "proposal", id: proposal._id }, "proposal")
		: Result({ _yay: null });
	if (held._nay) return held;
	let reserved;
	if (target.kind === "saved") {
		const node = await files_saved_placement_db_get_node(ctx.db, target.id, { cohortId: cohort._id, view: "before" });
		if (!node || node.archiveOperationId !== null || (input?.reviewSource && input.reviewSource.path !== node.path))
			return Result({ _nay: { name: "needs_review", message: "A reviewed source moved. Review it again." } });
		if (origin.kind === "transfer") {
			const transfer = (await ctx.db.get("files_transfer_items", origin.itemId))!;
			if (
				node.path !== transfer.sourcePath ||
				node.name !== transfer.sourceName ||
				node.parentId !== (transfer.sourceParent.kind === "root" ? "root" : transfer.sourceParent.id)
			)
				return Result({ _nay: { name: "source_changed", message: "The source changed. Review this Move again." } });
		}
		// The item and its record do not exist yet, so this check cannot use db_get_record_actor.
		const authorized = await db_authorize_node(
			ctx,
			cohort,
			ignoreReadOnly ? { ...actor, writeContext: { ...actor.writeContext, force: true } } : actor,
			node,
		);
		if (authorized._nay) return authorized;
		reserved = await db_reserve_saved(ctx, cohort, { node, role: settlementOnly ? "replacement" : "selected" });
	} else {
		const node = await ctx.db.get("files_pending_nodes", target.id);
		if (
			!node ||
			!proposal ||
			node.creationGeneration !== input?.reviewSource?.privateVersion?.creationGeneration ||
			node.structuralRevision !== input?.reviewSource?.privateVersion?.structuralRevision
		)
			return Result({ _nay: { name: "needs_review", message: "A reviewed draft changed. Review it again." } });
		reserved = await db_allocate_private(ctx, cohort, node, proposal);
	}
	if (reserved._nay) return reserved;
	// Accepting a delete ignores the content changes and removes the draft with its pending index docs.
	// A replaced occupant does the same: its selected change only settles when the occupant is archived.
	const afterProposal =
		!settlementOnly && !proposal?.pendingArchive && (proposal?.content || proposal?.pendingReplacement)
			? (() => {
					const { _id: _id, _creationTime: _time, moveCohortId: _marker, ...header } = proposal;
					return { ...header, pendingMove: undefined, pendingArchive: undefined, revision: proposal.revision + 1 };
				})()
			: null;
	const itemId = await ctx.db.insert("files_move_cohort_items", {
		cohortId: cohort._id,
		order,
		origin,
		target,
		pendingUpdateId: proposal?._id ?? null,
		reviewedRevision: proposal?.revision ?? null,
		selectedContentStateId: input?.selectedContentStateId ?? null,
		privateVersion: input?.reviewSource?.privateVersion ?? null,
		nodeRecordId: reserved._yay,
		...(ignoreReadOnly ? { ignoreReadOnly: true as const } : {}),
		afterProposal,
		contentId: null,
		replacementItemId: null,
		status: "planned",
		validatedEpoch: null,
		billingState: "none",
	});
	await ctx.db.patch("files_move_cohort_nodes", reserved._yay, {
		itemId,
		role: target.kind === "private" ? "allocated" : settlementOnly ? "replacement" : "selected",
	});
	await db_add_subtree(ctx, cohort, (await ctx.db.get("files_move_cohort_nodes", reserved._yay))!);
	if (proposal) await ctx.db.patch("files_pending_updates", proposal._id, { moveCohortId: cohort._id });
	await ctx.db.patch("files_move_cohorts", cohort._id, { stagedItemCount: order + 1 });
	// The unit's exact item count ends the phase, so no extra step reads an empty page.
	return Result({ _yay: { done: order + 1 === cohort.itemCount, paged: parentPage, parentPage } });
}

async function db_rename_parents(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">, actor: MoveActor) {
	if (cohort.origin.kind !== "transfer") return Result({ _yay: { done: true } });
	const run = (await ctx.db.get("files_transfer_runs", cohort.origin.runId))!;
	if (!run.rename) return Result({ _yay: { done: true } });
	const names = path_extract_segments_from(run.rename.inputPath);
	if (!cohort.planningCursor) {
		await ctx.db.patch("files_move_cohorts", cohort._id, {
			planningCursor: JSON.stringify({
				segmentIndex: 0,
				parentId: run.rename.source.parentId,
				parentPath: run.rename.parentPath,
			}),
		});
		return Result({ _yay: { done: false } });
	}
	const cursor = JSON.parse(cohort.planningCursor) as {
		segmentIndex: number;
		parentId: Doc<"files_nodes">["parentId"];
		parentPath: string;
	};
	const parent =
		cursor.parentId === "root"
			? null
			: await files_saved_placement_db_get_node(ctx.db, cursor.parentId, { cohortId: cohort._id, view: "after" });
	// A folder keeps its path when it moves to Trash, so check its delete id too. Every folder on the
	// cursor was live when the Rename started.
	if ((parent?.path ?? "/") !== cursor.parentPath || (parent?.archiveOperationId ?? null) !== null)
		return Result({
			_nay: { name: "destination_changed", message: "The destination changed. Review this Rename again." },
		});
	if (cursor.segmentIndex >= names.length - 1) {
		await ctx.db.patch("files_transfer_runs", run._id, {
			targetParent: cursor.parentId === "root" ? { kind: "root" } : { kind: "saved", id: cursor.parentId },
			targetPath: cursor.parentPath,
		});
		return Result({ _yay: { done: true } });
	}
	const access = await db_authorize_node(ctx, cohort, actor, parent);
	// The Activity shows this text for the renamed item, so do not say "This item". The walk checks each
	// folder of the new path, starting with the item's own folder, so do not say "The destination folder".
	if (access._nay?.name === "read_only")
		return Result({
			_nay: { name: "read_only", message: "A folder in the destination path is read-only. Unlock it, then try again." },
		});
	if (access._nay) return access;
	const name = names[cursor.segmentIndex]!;
	if (cursor.parentId === run.rename.source.parentId && name === run.rename.source.name)
		return Result({ _nay: { name: "destination_changed", message: "A folder cannot move into itself." } });
	// The start refuses a Rename in Trash, so every folder of the new path is live.
	let folder = await files_saved_placement_db_get_slot(
		ctx.db,
		{ ...cohort, parentId: cursor.parentId, name },
		{ cohortId: cohort._id, view: "after" },
	);
	if (folder) {
		const selected = await ctx.db
			.query("files_move_cohort_items")
			.withIndex("by_cohort_target", (q) =>
				q.eq("cohortId", cohort._id).eq("target.kind", "saved").eq("target.id", folder!._id),
			)
			.unique();
		if (selected || folder.kind !== "folder")
			return Result({ _nay: { name: "destination_changed", message: "This folder already exists." } });
		const allowed = await db_authorize_node(ctx, cohort, actor, folder);
		if (allowed._nay?.name === "read_only")
			return Result({
				_nay: {
					name: "read_only",
					message: "A folder in the destination path is read-only. Unlock it, then try again.",
				},
			});
		if (allowed._nay) return allowed;
		const reserved = await db_reserve_saved(ctx, cohort, { node: folder, role: "anchor" });
		if (reserved._nay) return reserved;
	} else {
		const path = path_join(cursor.parentPath, name);
		// Check before the first write: an existing folder may keep a longer name, a new one may not.
		const tooLong = files_check_name_and_path_length({ names: [name], path });
		if (tooLong._nay) return tooLong;
		const claimed = await db_claim_slot(ctx, cohort, { parentId: cursor.parentId, name });
		if (claimed._nay) return claimed;
		// No `files_nodes_db_find_live_under_path` check (see `db_allocate_private`).
		const nodeId = await ctx.db.insert("files_nodes", {
			organizationId: cohort.organizationId,
			workspaceId: cohort.workspaceId,
			kind: "folder",
			parentId: cursor.parentId,
			name,
			sortName: files_sort_text_key(name),
			path,
			treePath: files_derive_tree_path_for_file_node(path, "folder"),
			pathDepth: path_extract_segments_from(path).length,
			lowercaseExtension: null,
			contentType: null,
			contentTypeEssence: null,
			contentTypeFamily: null,
			assetId: null,
			contentByteSize: null,
			textKind: null,
			collaborationEnabled: null,
			pendingContentVersion: 1,
			yjsSnapshotId: null,
			yjsLastSequenceId: null,
			statsId: null,
			contentTooLargeByteSize: null,
			contentShapeMismatchAt: null,
			contentYjsStateTooLargeByteSize: null,
			restrictedScopeNodeId: parent?.restrictedScopeNodeId ?? null,
			isRestrictedScopeRoot: false,
			extendedScopeNodeId: parent?.extendedScopeNodeId ?? null,
			archiveOperationId: null,
			readOnly: false,
			readOnlyDecisionId: null,
			createdBy: cohort.userId,
			updatedBy: cohort.userId,
			updatedAt: cohort.operationTime,
			moveCohortId: cohort._id,
			...files_ancestor_fields(parent ? [...files_ancestor_ids(parent), parent._id] : []),
		});
		folder = (await ctx.db.get("files_nodes", nodeId))!;
		const held = await db_reserve_source(ctx, cohort, { kind: "saved", id: nodeId }, "children");
		if (held._nay) throw should_never_happen("New Rename folder could not be reserved", { nodeId });
		const afterPlaceId = await ctx.db.insert("files_saved_places", {
			cohortId: cohort._id,
			view: "after",
			nodeId,
			nodeCreationTime: folder._creationTime,
			organizationId: cohort.organizationId,
			workspaceId: cohort.workspaceId,
			...placement_header(folder),
			contentId: null,
		});
		const latest = (await ctx.db.get("files_move_cohorts", cohort._id))!;
		await ctx.db.insert("files_move_cohort_nodes", {
			cohortId: cohort._id,
			nodeId,
			order: latest.affectedNodeCount,
			role: "derived",
			itemId: null,
			beforePlaceId: null,
			afterPlaceId,
			sourceContentVersion: null,
			status: "reserved",
			validatedEpoch: null,
			sourceReservationId: held._yay,
		});
		await ctx.db.patch("files_move_cohorts", cohort._id, { affectedNodeCount: latest.affectedNodeCount + 1 });
		if (claimed._yay) await ctx.db.patch("files_move_slot_claims", claimed._yay, { afterNodeId: nodeId });
	}
	await ctx.db.patch("files_move_cohorts", cohort._id, {
		planningCursor: JSON.stringify({
			segmentIndex: cursor.segmentIndex + 1,
			parentId: folder._id,
			parentPath: folder.path,
		}),
	});
	return Result({ _yay: { done: false } });
}

async function db_add_subtree(
	ctx: MutationCtx,
	cohort: Doc<"files_move_cohorts">,
	record: Doc<"files_move_cohort_nodes">,
) {
	const node = await ctx.db.get("files_nodes", record.nodeId);
	if (node?.kind !== "folder" || record.role === "anchor" || record.role === "allocated" || record.role === "derived")
		return false;
	// Replacement must also check children already collected by a selected parent.
	const key = `${record.role === "replacement" ? "replacement" : "saved"}-children:${record.nodeId}`;
	const existing = await ctx.db
		.query("files_move_work_ranges")
		.withIndex("by_cohort_key", (q) => q.eq("cohortId", cohort._id).eq("key", key))
		.unique();
	if (existing) return false;
	await ctx.db.insert("files_move_work_ranges", {
		cohortId: cohort._id,
		key,
		nodeRecordId: record._id,
		ownerWorkId: null,
		order: record.order,
		kind: "saved_subtree",
		range: { kind: "node", nodeId: node._id },
		phase: "collect",
		status: "queued",
		cursor: JSON.stringify({ source: "before", cursor: null }),
		generation: cohort.proofEpoch,
		attemptFence: cohort.attemptFence,
		workId: null,
		nextAttemptAt: Date.now(),
		processedCount: 0,
	});
	const latest = (await ctx.db.get("files_move_cohorts", cohort._id))!;
	await ctx.db.patch("files_move_cohorts", cohort._id, { pendingWorkCount: latest.pendingWorkCount + 1 });
	return true;
}

async function db_descendants(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">, actor: MoveActor) {
	// Item, child and replacement producers queue their physical child ranges.
	let range = await ctx.db
		.query("files_move_work_ranges")
		.withIndex("by_cohort_phase_status_order", (q) =>
			q.eq("cohortId", cohort._id).eq("phase", "collect").eq("status", "running"),
		)
		.first();
	range ??= await ctx.db
		.query("files_move_work_ranges")
		.withIndex("by_cohort_phase_status_order", (q) =>
			q.eq("cohortId", cohort._id).eq("phase", "collect").eq("status", "queued"),
		)
		.first();
	if (!range) return Result({ _yay: { done: true } });
	if (range.kind !== "saved_subtree" || range.range.kind !== "node" || !range.nodeRecordId)
		throw should_never_happen("Unexpected saved tree work", { rangeId: range._id });
	const rootRecord = (await ctx.db.get("files_move_cohort_nodes", range.nodeRecordId))!;
	if (rootRecord.itemId) {
		const selected = (await ctx.db.get("files_move_cohort_items", rootRecord.itemId))!;
		const selectedRecord = (await ctx.db.get("files_move_cohort_nodes", selected.nodeRecordId))!;
		const selectedNode = await files_saved_placement_db_get_node(ctx.db, selectedRecord.nodeId, {
			cohortId: cohort._id,
			view: "before",
		});
		const authorized = await db_authorize_node(
			ctx,
			cohort,
			await db_get_record_actor(ctx, actor, selectedRecord),
			selectedNode,
		);
		if (authorized._nay) return authorized;
	}
	const cursor = JSON.parse(range.cursor!) as { source: "before" | "normal"; cursor: string | null };
	const parentId = range.range.nodeId;
	let done = false;
	let paged = false;
	// Skip empty phases, then return to the shared budget check after one page.
	while (!done) {
		if (cursor.cursor === null) {
			const first =
				cursor.source === "before"
					? await ctx.db
							.query("files_saved_places")
							.withIndex("by_view_parent_archive_name", (q) =>
								q
									.eq("cohortId", cohort._id)
									.eq("view", "before")
									.eq("parentId", parentId)
									.eq("archiveOperationId", null),
							)
							.first()
					: await ctx.db
							.query("files_nodes")
							.withIndex("by_organization_workspace_parent_archiveOperation_name", (q) =>
								q
									.eq("organizationId", cohort.organizationId)
									.eq("workspaceId", cohort.workspaceId)
									.eq("moveCohortId", undefined)
									.eq("parentId", parentId)
									.eq("archiveOperationId", null),
							)
							.first();
			if (!first) {
				if (cursor.source === "before") {
					cursor.source = "normal";
					continue;
				}
				done = true;
				break;
			}
		}
		const page = await ctx.runQuery(internal.files_move_pages.descendants, {
			organizationId: cohort.organizationId,
			workspaceId: cohort.workspaceId,
			cohortId: cohort._id,
			source: cursor.source,
			parentId,
			cursor: cursor.cursor,
		});
		paged = true;
		for (const entry of page.page) {
			const nodeId = "nodeId" in entry ? entry.nodeId : entry._id;
			const child = (await files_saved_placement_db_get_node(ctx.db, nodeId, {
				cohortId: cohort._id,
				view: "before",
			}))!;
			const reserved = await db_reserve_saved(ctx, cohort, {
				node: child,
				role: rootRecord.role === "replacement" ? "replacement" : "descendant",
				itemId: rootRecord.itemId ?? undefined,
			});
			if (reserved._nay) return reserved;
			await db_add_subtree(ctx, cohort, (await ctx.db.get("files_move_cohort_nodes", reserved._yay))!);
		}
		done = cursor.source === "normal" && page.isDone;
		if (cursor.source === "before" && page.isDone) {
			cursor.source = "normal";
			cursor.cursor = null;
		} else cursor.cursor = page.continueCursor;
		break;
	}
	await ctx.db.patch("files_move_work_ranges", range._id, {
		cursor: JSON.stringify(cursor),
		status: done ? "complete" : "running",
	});
	if (done) {
		const latest = (await ctx.db.get("files_move_cohorts", cohort._id))!;
		await ctx.db.patch("files_move_cohorts", cohort._id, { pendingWorkCount: latest.pendingWorkCount - 1 });
	}
	return Result({ _yay: { done: false, paged, parentPage: false } });
}

async function db_headers(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">, actor: MoveActor) {
	const record = cohort.planningCursor
		? await ctx.db.get("files_move_cohort_nodes", cohort.planningCursor as Id<"files_move_cohort_nodes">)
		: await ctx.db
				.query("files_move_cohort_nodes")
				.withIndex("by_cohort_status_order", (q) => q.eq("cohortId", cohort._id).eq("status", "planned"))
				.first();
	if (!record) return Result({ _yay: { done: true } });
	if (!record.afterPlaceId) throw should_never_happen("Move candidate has no header", { recordId: record._id });
	const old = record.beforePlaceId ? (await ctx.db.get("files_saved_places", record.beforePlaceId))! : null;
	const item = record.itemId ? await ctx.db.get("files_move_cohort_items", record.itemId) : null;
	const selected = record.role === "selected" || record.role === "allocated";
	const proposal =
		selected && item?.pendingUpdateId ? await ctx.db.get("files_pending_updates", item.pendingUpdateId) : null;
	const physical = (await ctx.db.get("files_nodes", record.nodeId))!;
	let parentId = old?.parentId ?? "root";
	let name = old?.name ?? physical.name;
	let archiveOperationId = old?.archiveOperationId ?? null;
	// The replaced item and its live items go to Trash in this Move's own delete.
	if (record.role === "replacement" || proposal?.pendingArchive)
		archiveOperationId = files_archive_operation_id_new(cohort.operationTime, cohort._id);
	if (selected && item) {
		let parent: Doc<"files_pending_nodes">["parent"];
		if (item.origin.kind === "transfer" && cohort.origin.kind === "transfer") {
			const run = (await ctx.db.get("files_transfer_runs", cohort.origin.runId))!;
			const input = (await ctx.db.get("files_transfer_items", item.origin.itemId))!;
			parent = run.targetParent;
			name = input.targetName;
		} else if (proposal?.pendingMove) {
			parent = proposal.pendingMove.destParent;
			name = proposal.pendingMove.destName;
		} else if (item.target.kind === "private") {
			const node = (await ctx.db.get("files_pending_nodes", item.target.id))!;
			parent = node.parent;
			name = node.name;
		} else parent = parentId === "root" ? { kind: "root" } : { kind: "saved", id: parentId };
		const resolved = await db_parent_id(ctx, cohort, parent);
		if (resolved._nay) return resolved;
		parentId = resolved._yay;
	}
	let parent: Doc<"files_nodes"> | null = null;
	if (parentId !== "root") {
		if (parentId === record.nodeId)
			return Result({ _nay: { name: "needs_review", message: "A folder cannot move into itself." } });
		let parentRecord = await ctx.db
			.query("files_move_cohort_nodes")
			.withIndex("by_cohort_node", (q) => q.eq("cohortId", cohort._id).eq("nodeId", parentId))
			.unique();
		if (!parentRecord) {
			const sourceParent = await files_saved_placement_db_get_node(ctx.db, parentId, {
				cohortId: cohort._id,
				view: "before",
			});
			if (!sourceParent || sourceParent.kind !== "folder" || sourceParent.archiveOperationId !== null)
				return Result({ _nay: { name: "needs_review", message: "The destination folder changed. Review it again." } });
			const reserved = await db_reserve_saved(ctx, cohort, { node: sourceParent, role: "anchor" });
			if (reserved._nay) return reserved;
			parentRecord = (await ctx.db.get("files_move_cohort_nodes", reserved._yay))!;
		}
		if (parentRecord.status === "planned") {
			await ctx.db.patch("files_move_cohorts", cohort._id, { planningCursor: parentRecord._id });
			return Result({ _yay: { done: false } });
		}
		parent = await files_saved_placement_db_get_node(ctx.db, parentId, { cohortId: cohort._id, view: "after" });
		if (!parent) throw should_never_happen("Sealed Move parent has no header", { parentId });
	}
	if (selected && item?.origin.kind === "transfer" && cohort.origin.kind === "transfer") {
		const run = (await ctx.db.get("files_transfer_runs", cohort.origin.runId))!;
		if ((parent?.path ?? "/") !== run.targetPath)
			return Result({
				_nay: { name: "destination_changed", message: "The destination changed. Review this Move again." },
			});
	}
	if (selected && item?.origin.kind === "review") {
		const reviewed = (await ctx.db.get("files_pending_update_run_items", item.origin.itemId))!;
		if (reviewed.expectedDestinationParentPath !== null) {
			const beforeParent =
				parentId === "root"
					? null
					: await files_saved_placement_db_get_node(ctx.db, parentId, { cohortId: cohort._id, view: "before" });
			// Selected private parents have no saved BEFORE header. Their versions are pinned with each item.
			if (
				(parentId === "root" || beforeParent) &&
				(beforeParent?.path ?? "/") !== reviewed.expectedDestinationParentPath
			)
				return Result({ _nay: { name: "needs_review", message: "A reviewed destination moved. Review it again." } });
		}
	}
	const path = path_join(parent?.path ?? "/", name);
	// This step visits every node of the Move, so a folder moved deeper refuses here for any path below it.
	// An older path over the limit may stay or get shorter. A new node has no old path, so 0 still names it.
	const tooLong = files_check_name_and_path_length({
		names: name === old?.name ? [] : [name],
		path,
		oldPathLength: old?.path.length ?? 0,
	});
	if (tooLong._nay) {
		if (record.role === "descendant" && old && old.parentId !== "root" && item) {
			const sourceParent = (await files_saved_placement_db_get_node(ctx.db, old.parentId, {
				cohortId: cohort._id,
				view: "before",
			}))!;
			const readable = await files_write_policy_db_has_write_context_permission(ctx, {
				...cohort,
				writeContext: actor.writeContext,
				membership: actor.membership,
				node: sourceParent,
				permission: "content.read",
			});
			// Move carries locked descendants, but an error must not name anything below them.
			if (!readable) {
				const root = (await ctx.db.get("files_move_cohort_nodes", item.nodeRecordId))!;
				const source = (await files_saved_placement_db_get_node(ctx.db, root.nodeId, {
					cohortId: cohort._id,
					view: "before",
				}))!;
				return Result({
					_nay: {
						...tooLong._nay,
						message: `An item inside "${source.name}" would exceed the ${files_PATH_MAX_LENGTH.toLocaleString("en-US")}-character path limit. Shorten a folder name or move it higher.`,
					},
				});
			}
		}
		return tooLong;
	}
	const scope = physical.isRestrictedScopeRoot ? physical._id : (parent?.restrictedScopeNodeId ?? null);
	// A public file keeps its flag only inside its own restricted area. A Move into another area clears
	// it, like a restrict does.
	const isPublic = (old ?? physical).restrictedScopeNodeId === scope ? (old ?? physical).isPublic : undefined;
	// The people added to the new parent's chain can open the item after the Move. An extended root keeps
	// its own added people and links to that chain too.
	const destinationExtendedScopeNodeId = scope === physical._id ? null : (parent?.extendedScopeNodeId ?? null);
	if (selected) {
		const run = cohort.origin.kind === "transfer" ? await ctx.db.get("files_transfer_runs", cohort.origin.runId) : null;
		// A delete stays in its folder, so this parent is its current one. An approved delete from a
		// Read-only folder must pass here too.
		const recordActor = await db_get_record_actor(ctx, actor, record);
		if (!run?.rename || old?.parentId !== parentId) {
			const privateSource =
				item?.target.kind === "private" ? (await ctx.db.get("files_pending_nodes", item.target.id))! : undefined;
			// A parent that this Move deletes takes the item to Trash with it. The item lands before that
			// delete, so check the parent as it was before. Any other parent in Trash is read-only.
			const parentDeletedHere =
				parent?.archiveOperationId === files_archive_operation_id_new(cohort.operationTime, cohort._id);
			const access = await db_authorize_node(
				ctx,
				cohort,
				recordActor,
				parent && parentDeletedHere ? { ...parent, archiveOperationId: null } : parent,
				privateSource,
			);
			// The review or the Activity shows this text on the moved or deleted item, so do not say "This item".
			// Leave the path out. The text is saved and shown later without a new access check.
			if (access._nay?.name === "read_only")
				return Result({
					_nay: {
						name: "read_only",
						message: proposal?.pendingArchive
							? "Its folder is read-only. Unlock it, then try again."
							: "The destination folder is read-only. Unlock it, then try again.",
					},
				});
			if (access._nay) return access;
		}
		if (old && old.parentId !== "root") {
			const sourceParent = await files_saved_placement_db_get_node(ctx.db, old.parentId, {
				cohortId: cohort._id,
				view: "before",
			});
			if (sourceParent) {
				const writable = recordActor.writeContext.force
					? await db_authorize_node(ctx, cohort, recordActor, sourceParent)
					: await files_nodes_db_require_writable(ctx, {
							...cohort,
							writeContext: recordActor.writeContext,
							target: { kind: "node", node: sourceParent },
						});
				if (writable._nay?.name === "read_only")
					return Result({
						_nay: { name: "read_only", message: "The source folder is read-only. Unlock it, then try again." },
					});
				if (writable._nay) return writable;
			}
		}
		if (
			old?.restrictedScopeNodeId &&
			old.restrictedScopeNodeId !== record.nodeId &&
			old.restrictedScopeNodeId !== scope
		) {
			const authorized = await files_write_policy_db_has_write_context_permission(ctx, {
				...cohort,
				writeContext: actor.writeContext,
				membership: actor.membership,
				node: { ...physical, ...placement_header_from_place(old) },
				permission: "content.permissions.manage",
			});
			if (!authorized)
				return Result({
					_nay: {
						name: "permission_denied",
						message: "You need Can manage on the shared folder to move this out of it.",
					},
				});
		}

		// Moving into an Add people folder only adds access at the destination.
		// Crossing a restricted boundary changes the item's main access list.
		if (run?.origin.kind === "api") {
			const apiScopes = (await ctx.db.get("api_credentials", run.origin.credentialId))?.scopes ?? [];
			const before = old ?? physical;
			// A moved restricted folder keeps its own people.
			if (
				!apiScopes.includes("files:permissions") &&
				scope !== physical._id &&
				(before.restrictedScopeNodeId ?? null) !== scope
			)
				return Result({
					_nay: {
						name: "permission_denied",
						message: `Moving "${name}" into or out of a restricted folder changes who can open it. That needs an API key with the files:permissions scope.`,
					},
				});
		}
	}
	// A restricted folder inside the moved folder moves along and keeps its own people, like a folder
	// on Linux or Windows. So the mover needs no access to it.
	if (record.role === "replacement") {
		const authorized = await db_authorize_node(ctx, cohort, actor, {
			...physical,
			...placement_header_from_place(old!),
		});
		// The review or the Activity shows this text on the moved item. A replacement record is the item the
		// Move replaces or an item inside it, so name neither one.
		if (authorized._nay?.name === "read_only")
			return Result({
				_nay: { name: "read_only", message: "An item the Move replaces is read-only. Unlock it, then try again." },
			});
		if (authorized._nay) return authorized;
	}
	const afterArchive = archiveOperationId ?? parent?.archiveOperationId ?? null;
	if (selected && afterArchive === null) {
		const occupant = await files_saved_placement_db_get_slot(
			ctx.db,
			{ ...cohort, parentId, name },
			{ cohortId: cohort._id, view: "before" },
		);
		if (occupant && occupant._id !== record.nodeId) {
			const occupantRecord = await ctx.db
				.query("files_move_cohort_nodes")
				.withIndex("by_cohort_node", (q) => q.eq("cohortId", cohort._id).eq("nodeId", occupant._id))
				.unique();
			// A replacement record here is the occupant's own selected change. The source still checks the occupant.
			if (
				!occupantRecord ||
				occupantRecord.role === "anchor" ||
				occupantRecord.role === "descendant" ||
				occupantRecord.role === "replacement"
			) {
				let replacement = proposal?.pendingMove?.replacesTarget;
				let version = proposal?.pendingMove?.replacesContentVersion ?? null;
				if (item?.origin.kind === "transfer") {
					const input = (await ctx.db.get("files_transfer_items", item.origin.itemId))!;
					replacement = input.conflictTarget ?? undefined;
					version = input.conflictVersion?.kind === "pending" ? null : input.conflictVersion;
				}
				const isReviewedOccupant = replacement?.kind === "saved" && replacement.id === occupant._id;
				// Another write took the name after the Paste or Rename planned it, and nobody reviewed that item.
				// A transfer asks about it as a new name conflict, so give it its own name. A review keeps
				// `destination_changed`, because its readers expect that name.
				if (!isReviewedOccupant && item?.origin.kind === "transfer")
					return Result({ _nay: { name: "name_taken", message: "An item with this name is already there." } });
				if (
					!isReviewedOccupant ||
					!files_transfer_source_versions_equal(await files_nodes_db_get_content_version(ctx, occupant), version)
				)
					return Result({
						_nay: { name: "destination_changed", message: "The destination is occupied. Review this Move again." },
					});
				const access = await db_authorize_node(ctx, cohort, actor, occupant);
				// The review or the Activity shows this text on the moved item, not on the item it replaces.
				if (access._nay?.name === "read_only")
					return Result({
						_nay: {
							name: "read_only",
							message:
								occupant.kind === "folder"
									? "The destination folder is read-only. Unlock it, then try again."
									: "The destination file is read-only. Unlock it, then try again.",
						},
					});
				if (access._nay) return access;
				if (occupant.kind === "folder") {
					const child = await ctx.db
						.query("files_nodes")
						.withIndex("by_organization_workspace_parent_archiveOperation_name", (q) =>
							q
								.eq("organizationId", cohort.organizationId)
								.eq("workspaceId", cohort.workspaceId)
								.eq("moveCohortId", undefined)
								.eq("parentId", occupant._id)
								.eq("archiveOperationId", null),
						)
						.first();
					const stagedChild = await ctx.db
						.query("files_saved_places")
						.withIndex("by_view_parent_archive_name", (q) =>
							q
								.eq("cohortId", cohort._id)
								.eq("view", "before")
								.eq("parentId", occupant._id)
								.eq("archiveOperationId", null),
						)
						.first();
					if (child || stagedChild)
						return Result({ _nay: { name: "needs_review", message: "Cannot replace a non-empty folder." } });
				}
				const reserved = await db_reserve_saved(ctx, cohort, {
					node: occupant,
					role: "replacement",
					itemId: item?._id,
				});
				if (reserved._nay) return reserved;
				await db_add_subtree(ctx, cohort, (await ctx.db.get("files_move_cohort_nodes", reserved._yay))!);
				// An inherited child may already own its final slot. Replacement vacates it.
				const slot = await ctx.db
					.query("files_move_slot_claims")
					.withIndex("by_workspace_slot", (q) =>
						q
							.eq("organizationId", cohort.organizationId)
							.eq("workspaceId", cohort.workspaceId)
							.eq("parentId", parentId)
							.eq("name", name),
					)
					.unique();
				if (slot?.afterNodeId === occupant._id)
					await ctx.db.patch("files_move_slot_claims", slot._id, { afterNodeId: null });
			}
		}
	}
	const claim =
		afterArchive === null
			? await db_claim_slot(ctx, cohort, { parentId, name, afterNodeId: record.nodeId })
			: Result({ _yay: null });
	if (claim._nay) return claim;
	await ctx.db.patch("files_saved_places", record.afterPlaceId, {
		parentId,
		name,
		sortName: files_sort_text_key(name),
		path,
		treePath: files_derive_tree_path_for_file_node(path, physical.kind),
		pathDepth: path_extract_segments_from(path).length,
		lowercaseExtension: files_lowercase_extension(path, physical.kind),
		restrictedScopeNodeId: scope,
		isRestrictedScopeRoot: scope === physical._id,
		// A restricted folder is a boundary of the area it lands in. A moved folder whose unrestrict op
		// still runs is not one at the new place. A destination folder does not move and keeps its value.
		parentScopeNodeId:
			scope === physical._id
				? (parent?.restrictedScopeNodeId ?? null)
				: record.role === "anchor"
					? old?.parentScopeNodeId
					: undefined,
		// An extended root keeps its added people and links to the chain where it lands. Any other item
		// takes the chain of its new parent, so people added to the old folder lose it.
		extendedScopeNodeId:
			scope === physical._id
				? null
				: physical.parentExtendedScopeNodeId !== undefined
					? physical._id
					: destinationExtendedScopeNodeId,
		parentExtendedScopeNodeId:
			scope !== physical._id && physical.parentExtendedScopeNodeId !== undefined
				? destinationExtendedScopeNodeId
				: undefined,
		isPublic,
		archiveOperationId: afterArchive,
		// A Move collects live items only, so an item that ends in Trash here goes to Trash in this Move.
		archivedPathLength: afterArchive !== null && path.length > files_PATH_MAX_LENGTH ? path.length : undefined,
		archivedPath: afterArchive === null ? undefined : path,
		...files_ancestor_fields(parent ? [...files_ancestor_ids(parent), parent._id] : []),
		// Like `mv`, a Move or Rename keeps the item's modified time. An Archive or Restore here is a real
		// change. A content change sets its own time when its content is sealed.
		...(old && old.archiveOperationId !== afterArchive
			? { updatedAt: cohort.operationTime, updatedBy: cohort.userId }
			: {}),
	});
	if (
		item?.target.kind === "private" &&
		physical.kind === "folder" &&
		proposal?.copiedFrom?.sourceReadOnly !== undefined
	) {
		const privateNodeId = item.target.id;
		const receipt = await ctx.db
			.query("files_pending_node_publish_receipts")
			.withIndex("by_privateNode", (q) =>
				q.eq("privateNodeId", privateNodeId).eq("moveView.cohortId", cohort._id).eq("moveView.view", "after"),
			)
			.unique();
		if (!receipt) throw should_never_happen("Copied folder candidate has no receipt", { itemId: item._id });
		await ctx.db.patch("files_pending_node_publish_receipts", receipt._id, { copiedPath: path });
	}
	await ctx.db.patch("files_move_cohort_nodes", record._id, { status: "reserved" });
	await ctx.db.patch("files_move_cohorts", cohort._id, { planningCursor: null });
	// The same check as the next step ends the phase now.
	const next = await ctx.db
		.query("files_move_cohort_nodes")
		.withIndex("by_cohort_status_order", (q) => q.eq("cohortId", cohort._id).eq("status", "planned"))
		.first();
	return Result({ _yay: { done: !next } });
}

async function db_authorize_record(
	ctx: MutationCtx,
	cohort: Doc<"files_move_cohorts">,
	actor: MoveActor,
	record: Doc<"files_move_cohort_nodes">,
) {
	if (record.role === "anchor") return Result({ _yay: null });
	const recordActor = await db_get_record_actor(ctx, actor, record);
	if (record.role === "derived") {
		const after = (await ctx.db.get("files_saved_places", record.afterPlaceId!))!;
		const parent =
			after.parentId === "root"
				? null
				: await files_saved_placement_db_get_node(ctx.db, after.parentId, { cohortId: cohort._id, view: "after" });
		const access = await db_authorize_node(ctx, cohort, recordActor, parent);
		// A derived folder is one the Move creates on the way to the destination. The Activity shows this
		// text on the moved item, so name the folder above, not the item.
		if (access._nay?.name === "read_only")
			return Result({
				_nay: {
					name: "read_only",
					message: "A folder in the destination path is read-only. Unlock it, then try again.",
				},
			});
		return access;
	}
	let sourceId = record.nodeId;
	let archiveDescendant = false;
	if (record.role === "descendant" && record.itemId) {
		const item = (await ctx.db.get("files_move_cohort_items", record.itemId))!;
		// Move carries descendants, so it checks the moved item. Delete checks each descendant.
		const proposal = item.pendingUpdateId ? await ctx.db.get("files_pending_updates", item.pendingUpdateId) : null;
		archiveDescendant = Boolean(proposal?.pendingArchive);
		if (!proposal?.pendingArchive) {
			const root = (await ctx.db.get("files_move_cohort_nodes", item.nodeRecordId))!;
			sourceId = root.nodeId;
		}
	}
	const node = await files_saved_placement_db_get_node(ctx.db, sourceId, { cohortId: cohort._id, view: "before" });
	if (record.role === "allocated") {
		const item = record.itemId ? await ctx.db.get("files_move_cohort_items", record.itemId) : null;
		const privateNode =
			item?.target.kind === "private" ? await ctx.db.get("files_pending_nodes", item.target.id) : null;
		if (
			!privateNode ||
			privateNode.userId !== cohort.userId ||
			privateNode.state !== "active" ||
			privateNode.creationGeneration !== item?.privateVersion?.creationGeneration ||
			privateNode.structuralRevision !== item.privateVersion.structuralRevision
		)
			return Result({ _nay: { name: "needs_review", message: "This draft changed. Review it again." } });
		const after = await files_saved_placement_db_get_node(ctx.db, record.nodeId, {
			cohortId: cohort._id,
			view: "after",
		});
		const parent =
			after?.parentId && after.parentId !== "root"
				? await files_saved_placement_db_get_node(ctx.db, after.parentId, { cohortId: cohort._id, view: "after" })
				: null;
		// A parent that this cohort deletes is checked as it was before, like the selected record above.
		const parentDeletedHere =
			parent?.archiveOperationId === files_archive_operation_id_new(cohort.operationTime, cohort._id);
		return await db_authorize_node(
			ctx,
			cohort,
			recordActor,
			parent && parentDeletedHere ? { ...parent, archiveOperationId: null } : parent,
			privateNode,
		);
	}
	if (!node) return Result({ _nay: { name: "needs_review", message: "A moved file is no longer available." } });
	const access = await db_authorize_node(ctx, cohort, recordActor, node);
	// The review shows this text on the deleted folder, so do not say "This item". Leave the path out:
	// the text is saved and shown later without a new access check.
	if (archiveDescendant && access._nay?.name === "read_only")
		return Result({
			_nay: { name: "read_only", message: "An item inside it is read-only. Unlock it, then try again." },
		});
	// A replacement record is the item the Move replaces or an item inside it. The text shows on the
	// moved item, so name neither one.
	if (record.role === "replacement" && access._nay?.name === "read_only")
		return Result({
			_nay: { name: "read_only", message: "An item the Move replaces is read-only. Unlock it, then try again." },
		});
	return access;
}

async function db_sides(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">, actor: MoveActor, limitFactor: 4 | 16) {
	const cursor = cohort.stagingCursor
		? (JSON.parse(cohort.stagingCursor) as { order: number; part: number; page: string | null })
		: { order: -1, part: 0, page: null };
	const record = await ctx.db
		.query("files_move_cohort_nodes")
		.withIndex("by_cohort_order", (q) => q.eq("cohortId", cohort._id).gt("order", cursor.order))
		.first();
	if (!record) return Result({ _yay: { done: true } });
	const access = await db_authorize_record(ctx, cohort, actor, record);
	if (access._nay) return access;
	const after = await files_saved_placement_db_get_node(ctx.db, record.nodeId, { cohortId: cohort._id, view: "after" });
	if (!after) throw should_never_happen("Move side work has no candidate", { recordId: record._id });
	const item = record.itemId ? await ctx.db.get("files_move_cohort_items", record.itemId) : null;
	const ownsContent = item?.nodeRecordId === record._id && item.contentId !== null;
	if (ownsContent && item.contentId) {
		const content = await ctx.db.get("files_move_cohort_content", item.contentId);
		if (!content?.sealed) throw should_never_happen("Move indexes have no sealed content", { itemId: item._id });
		await files_index_db_prepare_move(ctx, {
			organizationId: cohort.organizationId,
			workspaceId: cohort.workspaceId,
			nodeId: record.nodeId,
			cohortId: cohort._id,
			headId: content.afterHeadId ?? null,
			contentChanged: content.prepared !== null && files_move_content_changes_saved_content(content.prepared),
		});
	}
	const before = record.beforePlaceId ? await ctx.db.get("files_saved_places", record.beforePlaceId) : null;
	const beforeTag = { cohortId: cohort._id, view: "before" as const };
	const afterTag = { cohortId: cohort._id, view: "after" as const };
	let paginated = false;
	let joined = false;
	let done = false;
	// Skip empty phases, then stop after one native page.
	while (cursor.part < 2 && !paginated) {
		// Text search reads current placement by ID. Unchanged chunks can serve both views.
		if (cursor.part === 1 && before && !ownsContent && before.archiveOperationId === after.archiveOperationId) {
			cursor.part++;
			continue;
		}
		if (!ownsContent && record.beforePlaceId) {
			if (cursor.part === 0) {
				const first = await ctx.db
					.query("files_metadata_docs")
					.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
						q
							.eq("organizationId", cohort.organizationId)
							.eq("workspaceId", cohort.workspaceId)
							.eq("sourceKind", "committed")
							.eq("fileNodeId", record.nodeId)
							.eq("moveView.cohortId", undefined)
							.eq("moveView.view", undefined),
					)
					.first();
				if (!first) {
					cursor.part++;
					continue;
				}
				const page = await ctx.runQuery(internal.files_move_pages.metadata, {
					organizationId: cohort.organizationId,
					workspaceId: cohort.workspaceId,
					nodeId: record.nodeId,
					cursor: null,
				});
				for (const row of page.page) {
					const { _id, _creationTime: _time, ...fields } = row;
					await ctx.db.patch("files_metadata_docs", _id, { moveView: beforeTag });
					await ctx.db.insert("files_metadata_docs", {
						...fields,
						moveView: afterTag,
						treePath: after.treePath,
						archiveOperationId: after.archiveOperationId ?? undefined,
						// The page holds committed docs only; the check narrows the type.
						...(row.sourceKind === "committed" ? { restrictedScopeNodeId: after.restrictedScopeNodeId } : {}),
						...(row.docKind === "field"
							? {
									parentId: after.parentId,
									nodeKind: after.kind,
									isRestrictedScopeRoot: after.isRestrictedScopeRoot,
									name: after.name,
									sortName: after.sortName,
								}
							: {}),
					});
				}
				// Tagged docs leave this range. A long field key makes its native cursor too large to store.
				cursor.page = null;
				if (page.isDone) cursor.part++;
				paginated = true;
			} else {
				if (cursor.page === null) {
					const first = await ctx.db
						.query("files_plain_text_chunks")
						.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
							q
								.eq("organizationId", cohort.organizationId)
								.eq("workspaceId", cohort.workspaceId)
								.eq("sourceKind", "committed")
								.eq("fileNodeId", record.nodeId)
								.eq("moveView.cohortId", undefined)
								.eq("moveView.view", undefined),
						)
						.first();
					if (!first) {
						cursor.part++;
						continue;
					}
				}
				const page = await ctx.runQuery(internal.files_move_pages.plain_chunks, {
					organizationId: cohort.organizationId,
					workspaceId: cohort.workspaceId,
					nodeId: record.nodeId,
					cursor: cursor.page,
				});
				let sourceHeadId: Id<"files_saved_content_heads"> | undefined;
				let sourceDb = ctx.db;
				for (const row of page.page) {
					const { _id, _creationTime: _time, ...fields } = row;
					// Search can still serve the previous Save while the next index waits.
					if (row.sourceKind !== "committed" || !row.contentHeadId)
						throw should_never_happen("Saved search chunk has no source head", { chunkId: _id });
					if (sourceHeadId !== row.contentHeadId) {
						const sourceHead = await ctx.db.get("files_saved_content_heads", row.contentHeadId);
						if (!sourceHead) throw should_never_happen("Search source head is missing", { chunkId: _id });
						sourceDb = files_content_heads_db_for_head(ctx, sourceHead);
						sourceHeadId = row.contentHeadId;
					}
					await ctx.db.patch("files_plain_text_chunks", _id, { moveView: beforeTag });
					await sourceDb.insert("files_plain_text_chunks", {
						...fields,
						moveView: afterTag,
						archiveOperationId: after.archiveOperationId ?? undefined,
					});
				}
				cursor.page = page.isDone ? null : page.continueCursor;
				if (page.isDone) cursor.part++;
				paginated = true;
			}
		} else cursor.part++;
	}
	if (!paginated && cursor.part === 2) {
		await files_updated_by_db_sync_node(ctx, { nodeId: record.nodeId });
		await files_share_rows_db_sync_node(ctx.db, {
			...cohort,
			nodeId: record.nodeId,
			node: (await ctx.db.get("files_nodes", record.nodeId))!,
		});
		cursor.part++;
		joined = true;
	}
	// Part 3 reads no page either, so it joins part 2 when the budget allows.
	if (
		!paginated &&
		cursor.part === 3 &&
		(!joined || (await files_pending_overlay_db_can_join_step(ctx, limitFactor)))
	) {
		let reparented = before?.parentId !== after.parentId;
		if (record.role === "descendant" && item) {
			const root = (await ctx.db.get("files_move_cohort_nodes", item.nodeRecordId))!;
			const rootBefore = root.beforePlaceId ? await ctx.db.get("files_saved_places", root.beforePlaceId) : null;
			const rootAfter = root.afterPlaceId ? await ctx.db.get("files_saved_places", root.afterPlaceId) : null;
			reparented ||= rootBefore?.parentId !== rootAfter?.parentId;
		}
		if (
			before &&
			(reparented || before.restrictedScopeNodeId !== after.restrictedScopeNodeId || after.archiveOperationId !== null)
		) {
			const link = await ctx.db
				.query("files_share_links")
				.withIndex("by_organization_workspace_node", (q) =>
					q
						.eq("organizationId", cohort.organizationId)
						.eq("workspaceId", cohort.workspaceId)
						.eq("nodeId", record.nodeId),
				)
				.unique();
			if (link) await ctx.db.patch("files_share_links", link._id, { moveView: beforeTag });
		}
		await ctx.db.patch("files_move_cohort_nodes", record._id, { status: "staged" });
		cursor.order = record.order;
		cursor.part = 0;
		cursor.page = null;
		// This step read no page. The same check as the next step ends the phase now.
		const next = await ctx.db
			.query("files_move_cohort_nodes")
			.withIndex("by_cohort_order", (q) => q.eq("cohortId", cohort._id).gt("order", record.order))
			.first();
		done = !next;
	}
	await ctx.db.patch("files_move_cohorts", cohort._id, { stagingCursor: JSON.stringify(cursor) });
	return Result({ _yay: { done, paged: paginated, parentPage: false } });
}

async function db_cleanup_sides(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">) {
	const chosen = cohort.publishedAt === null ? "before" : "after";
	// Each old/new family has a native cohort range. Removing the first page makes restart exact.
	const families = (
		[
			"files_metadata_docs",
			"files_pending_metadata_docs",
			"files_text_chunks",
			"files_plain_text_chunks",
			"files_pending_plain_text_chunks",
			"files_yjs_updates",
			"files_updated_by_docs",
			"files_share_rows",
			"files_share_links",
		] as const
	).flatMap((table) => (["before", "after"] as const).map((view) => ({ table, view })));
	const probe = (index: number) => {
		const { table, view } = families[index]!;
		if (files_view_marks_is_table(table)) return files_view_marks_db_range(ctx.db, table, cohort._id, view).first();
		return ctx.db
			.query(table)
			.withIndex("by_move_view", (q) => q.eq("moveView.cohortId", cohort._id).eq("moveView.view", view))
			.first();
	};
	for (let index = 0; index < families.length; index++) {
		if (!(await probe(index))) continue;
		// Probe the later families before the page. After the page this step may use only its isDone.
		let later = false;
		for (let next = index + 1; next < families.length && !later; next++) later = (await probe(next)) !== null;
		const { table, view } = families[index]!;
		const page: PaginationResult<Doc<typeof table>> = await ctx.runQuery(internal.files_move_pages.side_cleanup, {
			cohortId: cohort._id,
			family: table,
			view,
			cursor: null,
		});
		for (const row of page.page) {
			if (view === chosen) await ctx.db.patch(table, row._id, { moveView: undefined });
			else if (table === "files_share_links")
				await files_share_links_db_delete(ctx, row._id as Id<"files_share_links">);
			else await ctx.db.delete(table, row._id as Id<typeof table>);
		}
		// A done page tagged or deleted its whole range, so the cleanup ends when no later family has rows.
		return { done: page.isDone && !later, paged: true, parentPage: false };
	}
	return { done: true, paged: false, parentPage: false };
}

async function db_record_unselected_proposal(
	ctx: MutationCtx,
	cohort: Doc<"files_move_cohorts">,
	pendingUpdateId: Id<"files_pending_updates">,
) {
	if (cohort.origin.kind !== "review") return;
	const run = (await ctx.db.get("files_pending_update_runs", cohort.origin.runId))!;
	await ctx.db.patch("files_pending_update_runs", run._id, {
		needsReviewIds: [...new Set([...run.needsReviewIds, pendingUpdateId])].slice(0, 20),
	});
}

// The same checks as the next validate step. Use them only in a step that read no page.
async function db_validate_done(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">) {
	for (const table of ["files_move_cohort_items", "files_move_cohort_nodes", "files_move_owner_work"] as const) {
		const next = await ctx.db
			.query(table)
			.withIndex("by_cohort_status_order", (q) => q.eq("cohortId", cohort._id).eq("status", "staged"))
			.first();
		if (next) return false;
	}
	return true;
}

async function db_validate(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">, actor: MoveActor) {
	const item = await ctx.db
		.query("files_move_cohort_items")
		.withIndex("by_cohort_status_order", (q) => q.eq("cohortId", cohort._id).eq("status", "staged"))
		.first();
	if (item) {
		if (item.pendingUpdateId) {
			const proposal = await ctx.db.get("files_pending_updates", item.pendingUpdateId);
			if (!proposal || proposal.revision !== item.reviewedRevision || proposal.moveCohortId !== cohort._id)
				return Result({ _nay: { name: "needs_review", message: "A reviewed change was revised. Review it again." } });
		}
		const record = (await ctx.db.get("files_move_cohort_nodes", item.nodeRecordId))!;
		const access = await db_authorize_record(ctx, cohort, actor, record);
		if (access._nay) return access;
		let paged = false;
		if (item.contentId) {
			const content = await ctx.db.get("files_move_cohort_content", item.contentId);
			if (!content?.sealed || content.proofEpoch !== cohort.proofEpoch)
				return Result({ _nay: { name: "needs_review", message: "A saved content candidate is not ready." } });
			const media = await files_move_media_db_validate_next(ctx, {
				cohortId: cohort._id,
				contentId: content._id,
				proofEpoch: cohort.proofEpoch,
				cursor: cohort.validationCursor,
			});
			if (media._nay) return media;
			paged = media._yay.paged;
			if (!media._yay.done) {
				await ctx.db.patch("files_move_cohorts", cohort._id, { validationCursor: media._yay.cursor });
				return Result({ _yay: { done: false, paged, parentPage: paged } });
			}
		}
		await ctx.db.patch("files_move_cohort_items", item._id, { status: "validated", validatedEpoch: cohort.proofEpoch });
		await ctx.db.patch("files_move_cohorts", cohort._id, {
			validatedItemCount: cohort.validatedItemCount + 1,
			validationCursor: null,
		});
		// After a media page this step may not read more.
		return Result({ _yay: { done: !paged && (await db_validate_done(ctx, cohort)), paged, parentPage: paged } });
	}
	const record = await ctx.db
		.query("files_move_cohort_nodes")
		.withIndex("by_cohort_status_order", (q) => q.eq("cohortId", cohort._id).eq("status", "staged"))
		.first();
	if (record) {
		const access = await db_authorize_record(ctx, cohort, actor, record);
		if (access._nay) return access;
		// A plain Move changes location only. Replacing an occupant still checks its content.
		const movesSource =
			cohort.origin.kind === "transfer" && (record.role === "selected" || record.role === "descendant");
		if (record.beforePlaceId && record.role !== "anchor" && !movesSource) {
			const before = await files_saved_placement_db_get_node(ctx.db, record.nodeId, {
				cohortId: cohort._id,
				view: "before",
			});
			if (
				!before ||
				!files_transfer_source_versions_equal(
					await files_nodes_db_get_content_version(ctx, before),
					record.sourceContentVersion,
				)
			)
				return Result({ _nay: { name: "needs_review", message: "A moved file changed. Review it again." } });
		}
		await ctx.db.patch("files_move_cohort_nodes", record._id, {
			status: "validated",
			validatedEpoch: cohort.proofEpoch,
		});
		return Result({ _yay: { done: await db_validate_done(ctx, cohort) } });
	}
	const owner = await ctx.db
		.query("files_move_owner_work")
		.withIndex("by_cohort_status_order", (q) => q.eq("cohortId", cohort._id).eq("status", "staged"))
		.first();
	if (owner) {
		// The id this Move stamps on what it archives, like `db_headers` does.
		const cohortArchiveOperationId = files_archive_operation_id_new(cohort.operationTime, cohort._id);
		const proposal = owner.pendingUpdateId ? await ctx.db.get("files_pending_updates", owner.pendingUpdateId) : null;
		if (owner.pendingUpdateId && (!proposal || proposal.revision !== owner.reviewedRevision))
			return Result({ _nay: { name: "needs_review", message: "An affected draft changed. Review this Move again." } });
		if (owner.target.kind === "private") {
			const node = await ctx.db.get("files_pending_nodes", owner.target.id);
			if (
				!node ||
				node.state !== "active" ||
				node.creationGeneration !== owner.privateVersion?.creationGeneration ||
				node.structuralRevision !== owner.privateVersion?.structuralRevision
			)
				return Result({ _nay: { name: "needs_review", message: "An affected draft moved. Review this Move again." } });
			if (owner.userId === cohort.userId && owner.pendingUpdateId) {
				const selected = await ctx.db
					.query("files_move_cohort_items")
					.withIndex("by_cohort_proposal", (q) =>
						q.eq("cohortId", cohort._id).eq("pendingUpdateId", owner.pendingUpdateId),
					)
					.unique();
				const receipt =
					node.parent.kind === "private"
						? await files_saved_placement_db_get_publish_receipt(
								ctx.db,
								{ ...cohort, privateNodeId: node.parent.id },
								{ cohortId: cohort._id, view: "after" },
							)
						: null;
				const parentId = node.parent.kind === "saved" ? node.parent.id : receipt?.savedNodeId;
				const parent = parentId
					? await files_saved_placement_db_get_node(ctx.db, parentId, { cohortId: cohort._id, view: "after" })
					: null;
				if (!selected && parent?.archiveOperationId === cohortArchiveOperationId) {
					await db_record_unselected_proposal(ctx, cohort, owner.pendingUpdateId);
					return Result({
						_nay: { name: "needs_review", message: "This folder has other pending changes. Review them first." },
					});
				}
			}
		}
		if (owner.userId === cohort.userId && owner.pendingUpdateId && owner.nodeRecordId) {
			const nodeRecord = (await ctx.db.get("files_move_cohort_nodes", owner.nodeRecordId))!;
			const after = nodeRecord.afterPlaceId ? await ctx.db.get("files_saved_places", nodeRecord.afterPlaceId) : null;
			const selected = await ctx.db
				.query("files_move_cohort_items")
				.withIndex("by_cohort_proposal", (q) =>
					q.eq("cohortId", cohort._id).eq("pendingUpdateId", owner.pendingUpdateId),
				)
				.unique();
			if (after?.archiveOperationId === cohortArchiveOperationId && !selected && nodeRecord.role !== "replacement") {
				await db_record_unselected_proposal(ctx, cohort, owner.pendingUpdateId);
				return Result({
					_nay: { name: "needs_review", message: "This folder has other pending changes. Review them first." },
				});
			}
		}
		await ctx.db.patch("files_move_owner_work", owner._id, { status: "validated", validatedEpoch: cohort.proofEpoch });
		return Result({ _yay: { done: await db_validate_done(ctx, cohort) } });
	}
	return Result({ _yay: { done: true } });
}

/**
 * Check one page of replaced originals in the last step before publication. An earlier check is not
 * enough: a group can wait here while a deploy adds a new rule.
 *
 * A finished upload stays finished, so a checked page needs no second look.
 */
async function db_check_originals(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">) {
	const contents = await ctx.db
		.query("files_move_cohort_content")
		.withIndex("by_cohort_node", (q) =>
			cohort.validationCursor === null
				? q.eq("cohortId", cohort._id)
				: q.eq("cohortId", cohort._id).gt("nodeId", cohort.validationCursor as Id<"files_nodes">),
		)
		.take(files_move_content_PAGE_SIZE);
	for (const content of contents) {
		if (content.prepared?.kind !== "replacement" || content.beforeContentVersion?.kind !== "asset") continue;
		const blocked = await files_nodes_db_check_replacement_upload(ctx, content.beforeContentVersion.assetId);
		if (blocked) return blocked;
	}
	const done = contents.length < files_move_content_PAGE_SIZE;
	if (!done) await ctx.db.patch("files_move_cohorts", cohort._id, { validationCursor: contents.at(-1)!.nodeId });
	return Result({ _yay: { done } });
}

async function db_publish(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">, organization: Doc<"organizations">) {
	if (cohort.validatedItemCount !== cohort.itemCount || cohort.pendingWorkCount !== 0)
		throw should_never_happen("Move has unfinished work at publication", { cohortId: cohort._id });
	if (billing_pick_billed_user_id({ userId: cohort.userId, organization }) !== cohort.billedUserId)
		return Result({ _nay: { name: "needs_review", message: "Billing changed. Review these changes again." } });
	if (cohort.contentCostCents > 0) {
		const credits = await billing_db_check_credits(ctx, {
			userId: cohort.billedUserId,
			minimumRequiredCents: cohort.contentCostCents,
		});
		if (!credits.hasCredits) return Result({ _nay: { name: "insufficient_funds", message: "Insufficient funds" } });
	}
	const payer = await ctx.db.get("users", cohort.billedUserId);
	if (!payer) return Result({ _nay: { name: "permission_denied", message: "This payer is no longer available." } });
	const accounting = await files_move_content_db_publish_accounting(ctx, {
		cohortId: cohort._id,
		fence: cohort.fence,
		attemptFence: cohort.attemptFence,
	});
	if (accounting._nay) return accounting;
	if (!payer.clerkUserId && cohort.contentCostCents > 0)
		await billing_db_debit_anonymous_snapshot(ctx, { userId: payer._id, amount: cohort.contentCostCents });
	await ctx.db.patch("files_move_cohorts", cohort._id, {
		phase: "published",
		visibleView: "after",
		publishedAt: Date.now(),
		billingApplied: true,
	});
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) =>
			q.eq("organizationId", cohort.organizationId).eq("workspaceId", cohort.workspaceId),
		)
		.unique();
	if (slot?.cohortId !== cohort._id)
		throw should_never_happen("Move lost its workspace slot", { cohortId: cohort._id });
	await ctx.db.patch("files_move_workspace_slots", slot._id, { visibleView: "after", migrationDirection: "to_normal" });
	await files_saved_placement_db_bump_search_generation(ctx, cohort);
	await files_media_validation_db_advance_version(ctx, cohort);
	if (cohort.origin.kind === "review")
		await files_pending_update_runs_db_record_cohort_publication(ctx, { cohortId: cohort._id });
	else await files_transfer_db_record_cohort_publication(ctx, { cohortId: cohort._id });
	return Result({ _yay: { done: true } });
}

async function db_cleanup_nodes(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">, messagesReset: MessagesReset) {
	const record = await ctx.db
		.query("files_move_cohort_nodes")
		.withIndex("by_cohort_order", (q) =>
			cohort.cleanupCursor === null
				? q.eq("cohortId", cohort._id)
				: q.eq("cohortId", cohort._id).gt("order", Number(cohort.cleanupCursor)),
		)
		.first();
	if (!record) return true;
	const finish = cohort.publishedAt !== null;
	const placeId = finish ? record.afterPlaceId : record.beforePlaceId;
	const place = placeId ? await ctx.db.get("files_saved_places", placeId) : null;
	if (place) {
		const current = await files_saved_placement_db_get_node(ctx.db, record.nodeId);
		if (!current) throw should_never_happen("Move lost its current node", { nodeId: record.nodeId });
		const {
			contentHeadId: _contentHeadId,
			contentType: _contentType,
			contentTypeEssence: _contentTypeEssence,
			contentTypeFamily: _contentTypeFamily,
			assetId: _assetId,
			pendingContentVersion: _pendingContentVersion,
			contentByteSize: _contentByteSize,
			textKind: _textKind,
			collaborationEnabled: _collaborationEnabled,
			yjsSnapshotId: _yjsSnapshotId,
			yjsLastSequenceId: _yjsLastSequenceId,
			statsId: _statsId,
			contentTooLargeByteSize: _contentTooLargeByteSize,
			contentShapeMismatchAt: _contentShapeMismatchAt,
			contentYjsStateTooLargeByteSize: _contentYjsStateTooLargeByteSize,
			updatedAt,
			updatedBy,
			...location
		} = placement_header_from_place(place);
		// Content cleanup owns file headers. Moving the file must not restore an old header.
		await ctx.db.patch("files_nodes", record.nodeId, {
			...location,
			updatedAt: Math.max(current.updatedAt, updatedAt),
			updatedBy: updatedAt > current.updatedAt ? updatedBy : current.updatedBy,
			moveCohortId: undefined,
		});
	} else await ctx.db.delete("files_nodes", record.nodeId);
	const finalNode = await ctx.db.get("files_nodes", record.nodeId);
	// The Messages wrapper skips writes to a node that a Move holds, like the write above. Publication may
	// have changed who can open this item, so update Messages totals here. A new item has no old comments.
	if (finish && record.beforePlaceId) {
		const before = await ctx.db.get("files_saved_places", record.beforePlaceId);
		const route = files_access_version_messages_route(before, place, record.nodeId);
		// One workspace reset covers every record that this transaction cleans.
		if (route === "workspace" && !messagesReset.done) {
			messagesReset.done = true;
			await channels_notifications_db_advance_authority(ctx, cohort);
		} else if (route === "file")
			await channels_notifications_db_enqueue_access(ctx, { ...cohort, fileNodeId: record.nodeId });
	}
	// A share change while the node was held wrote tagged rows only. Rebuild the rows from the final node.
	await files_share_rows_db_sync_node(ctx.db, { ...cohort, nodeId: record.nodeId, node: finalNode });
	// These raw writes skip the overlay flush, so keep the node's Trash entry true here.
	await files_trash_entries_db_sync(ctx, { nodeId: record.nodeId, node: finalNode });
	// Keep draft deletes with the saved parent after a Move.
	await files_trash_entries_db_sync_draft_parents(ctx, { nodeId: record.nodeId, node: finalNode });
	// A Move that moved the item to Trash (a replaced item, an applied draft delete) decides that it is
	// in Trash on its own when its parent is not in the same delete.
	if (finish && finalNode && finalNode.archiveOperationId !== null) {
		const before = record.beforePlaceId ? await ctx.db.get("files_saved_places", record.beforePlaceId) : null;
		const parent =
			finalNode.parentId === "root" ? null : await files_saved_placement_db_get_node(ctx.db, finalNode.parentId);
		if (
			before?.archiveOperationId !== finalNode.archiveOperationId &&
			parent?.archiveOperationId !== finalNode.archiveOperationId
		)
			await files_trash_entries_db_insert(ctx, finalNode);
	}
	const item = record.itemId ? await ctx.db.get("files_move_cohort_items", record.itemId) : null;
	const ownsContent = item?.nodeRecordId === record._id && item.contentId !== null;
	if (ownsContent)
		await files_index_db_finish_move(ctx, { nodeId: record.nodeId, cohortId: cohort._id, published: finish });
	// A Move reads live items only. The older Trash items inside a moved folder still have the scope of
	// the old place, but they must follow their folder. So a selected folder that changed scope starts a
	// scope job. The job waits until this Move lets go of the workspace.
	//
	// No index says whether a folder has Trash items inside. So the job starts for every such folder
	// and reads all items inside it again.
	if (
		finish &&
		item?.nodeRecordId === record._id &&
		record.beforePlaceId &&
		finalNode?.kind === "folder" &&
		finalNode.archiveOperationId === null
	) {
		const before = await ctx.db.get("files_saved_places", record.beforePlaceId);
		if (
			before &&
			(before.restrictedScopeNodeId !== finalNode.restrictedScopeNodeId ||
				before.extendedScopeNodeId !== finalNode.extendedScopeNodeId)
		)
			await files_subtree_ops_db_start_rebuild(ctx, {
				organizationId: cohort.organizationId,
				workspaceId: cohort.workspaceId,
				userId: cohort.userId,
				membership: null,
				roots: [finalNode],
				budget: { nodes: 0, hasPaginated: false },
				deferWalk: true,
				now: Date.now(),
			});
	}
	if (item && item.nodeRecordId === record._id) {
		if (item.pendingUpdateId) {
			const proposal = await ctx.db.get("files_pending_updates", item.pendingUpdateId);
			if (proposal) {
				if (!finish) await ctx.db.patch("files_pending_updates", proposal._id, { moveCohortId: undefined });
				else if (item.afterProposal) {
					await files_db_advance_pending_review_version(ctx, proposal);
					await ctx.db.replace("files_pending_updates", proposal._id, item.afterProposal);
					if (item.target.kind === "private")
						await files_metadata_maps_db_delete(ctx.db, { kind: "pending", id: proposal._id });
					if (cohort.origin.kind === "review" && item.target.kind === "private") {
						const runId = cohort.origin.runId;
						const hold = await ctx.db
							.query("files_pending_holds")
							.withIndex("by_producer_pendingUpdate_role", (q) =>
								q
									.eq("producer.kind", "files_pending_update_run")
									.eq("producer.id", runId)
									.eq("pendingUpdateId", proposal._id)
									.eq("role", "review"),
							)
							.unique();
						// Keep the remainder held after its private draft becomes a saved file.
						if (hold)
							await ctx.db.patch("files_pending_holds", hold._id, {
								target: item.afterProposal.target,
								privateGeneration: null,
							});
					}
				} else {
					// A content proposal owns three states. Delete and a replaced occupant skip the content finisher.
					if (proposal.content)
						await files_db_retire_pending_update_yjs_states(ctx, {
							organizationId: cohort.organizationId,
							workspaceId: cohort.workspaceId,
							pendingUpdateId: proposal._id,
						});
					// Drop the text the delete or the replaced occupant ignored, with its untagged index docs.
					if (
						(proposal.pendingArchive || record.role === "replacement") &&
						(proposal.content || proposal.pendingReplacement)
					)
						await files_pending_update_db_delete_chunks(ctx, { pendingUpdateId: proposal._id });
					// The content finisher keeps adopted assets. Delete and a replaced occupant skip that finisher, so a
					// whole-file copy releases its staged object, like Discard.
					if (item.contentId === null && proposal.pendingReplacement)
						await files_pending_update_db_release_replacement_asset(ctx, {
							organizationId: cohort.organizationId,
							workspaceId: cohort.workspaceId,
							assetId: proposal.pendingReplacement.assetId,
						});
					await files_db_delete_pending_update({ ctx, pendingUpdateId: proposal._id });
				}
			}
		}
		if (item.target.kind === "private") {
			const privateNode = await ctx.db.get("files_pending_nodes", item.target.id);
			const receipt = await ctx.db
				.query("files_pending_node_publish_receipts")
				.withIndex("by_privateNode", (q) =>
					q
						.eq("privateNodeId", item.target.kind === "private" ? item.target.id : ("" as Id<"files_pending_nodes">))
						.eq("moveView.cohortId", cohort._id)
						.eq("moveView.view", "after"),
				)
				.unique();
			if (finish) {
				if (!privateNode || !receipt)
					throw should_never_happen("Published draft lost its receipt", { itemId: item._id });
				await ctx.db.patch("files_pending_nodes", privateNode._id, {
					state: "published",
					creationGeneration: privateNode.creationGeneration + 1,
					closedAt: cohort.operationTime,
				});
				await ctx.db.patch("files_pending_node_publish_receipts", receipt._id, { moveView: undefined });
			} else if (receipt) await ctx.db.delete("files_pending_node_publish_receipts", receipt._id);
		}
		await ctx.db.patch("files_move_cohort_items", item._id, { status: "materialized" });
	}
	for (const id of [record.beforePlaceId, record.afterPlaceId]) if (id) await ctx.db.delete("files_saved_places", id);
	await ctx.db.patch("files_move_cohort_nodes", record._id, { status: "materialized" });
	await ctx.db.patch("files_move_cohorts", cohort._id, {
		cleanupCursor: String(record.order),
		materializedNodeCount: cohort.materializedNodeCount + 1,
	});
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) =>
			q.eq("organizationId", cohort.organizationId).eq("workspaceId", cohort.workspaceId),
		)
		.unique();
	if (slot?.cohortId === cohort._id) await files_saved_placement_db_bump_search_generation(ctx, cohort);
	// This step read no page. The same check as the next step ends the phase now.
	const next = await ctx.db
		.query("files_move_cohort_nodes")
		.withIndex("by_cohort_order", (q) => q.eq("cohortId", cohort._id).gt("order", record.order))
		.first();
	return !next;
}

async function db_release(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">) {
	// One budget covers the claims and reservations. A short take() read the whole range.
	let budget = 8;
	const released = await files_move_content_db_release_claims(ctx, {
		cohortId: cohort._id,
		fence: cohort.fence,
		attemptFence: cohort.attemptFence,
		limit: budget,
	});
	if (released._nay) throw should_never_happen("Move could not release content claims", released._nay);
	budget -= released._yay.count;
	if (budget === 0) return false;
	for (const table of ["files_move_source_reservations", "files_move_slot_claims"] as const) {
		const rows = await ctx.db
			.query(table)
			.withIndex("by_cohort", (q) => q.eq("cohortId", cohort._id))
			.take(budget);
		budget -= rows.length;
		for (const row of rows) {
			if (table === "files_move_source_reservations" && "source" in row && row.source.kind === "proposal") {
				const proposal = await ctx.db.get("files_pending_updates", row.source.id);
				if (proposal?.moveCohortId === cohort._id)
					await ctx.db.patch("files_pending_updates", proposal._id, { moveCohortId: undefined });
			}
			await ctx.db.delete(table, row._id);
		}
		if (budget === 0) return false;
	}
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) =>
			q.eq("organizationId", cohort.organizationId).eq("workspaceId", cohort.workspaceId),
		)
		.unique();
	if (slot?.cohortId === cohort._id) {
		await ctx.db.replace("files_move_workspace_slots", slot._id, {
			organizationId: slot.organizationId,
			workspaceId: slot.workspaceId,
			cohortId: null,
		});
		await files_saved_placement_db_bump_search_generation(ctx, cohort);
	}
	await files_index_db_release_ticket(ctx, {
		organizationId: cohort.organizationId,
		workspaceId: cohort.workspaceId,
		owner: { ...cohort.origin, fence: cohort.fence, attemptFence: cohort.attemptFence },
	});
	await ctx.db.patch("files_move_cohorts", cohort._id, {
		phase: "complete",
		workPhase: "complete",
		workId: null,
		runJob: undefined,
		repairFailureCount: undefined,
		repairNextRetryAt: undefined,
		repairLastError: undefined,
	});
	// This last step skips `db_save_step`, so take the stuck notice away here too.
	const activity = await activities_db_require_by_source_id(ctx, cohort.origin.runId);
	if (activities_is_active(activity.status) && activity.errorCode === files_MOVE_REPAIR_STUCK_CODE)
		await ctx.db.patch("activities", activity._id, { errorCode: undefined, errorMessage: null });
	await ctx.scheduler.runAfter(0, internal.files_move_cohorts.wake_waiters, { cohortId: cohort._id });
	await ctx.scheduler.runAfter(0, internal.files_move_cohorts.wake_owner_jobs, { cohortId: cohort._id });
	if (cohort.origin.kind === "review")
		await ctx.scheduler.runAfter(0, internal.files_pending_update_runs.settle_cohort, { cohortId: cohort._id });
	else await ctx.scheduler.runAfter(0, internal.files_transfer.settle_cohort, { cohortId: cohort._id });
	return true;
}

async function db_save_step(
	ctx: MutationCtx,
	cohort: Doc<"files_move_cohorts">,
	patch: Partial<WithoutSystemFields<Doc<"files_move_cohorts">>> = {},
	delayMs = 0,
	schedule = true,
) {
	const now = Date.now();
	await ctx.db.patch("files_move_cohorts", cohort._id, {
		step: cohort.step + 1,
		// A delayed retry must not look lost to recover before it runs.
		deadlineAt: now + delayMs + RUN_TIMEOUT_MS,
		...(cohort.runJob ? { runJob: { ...cohort.runJob, step: cohort.step + 1 } } : {}),
		repairFailureCount: undefined,
		repairNextRetryAt: undefined,
		repairLastError: undefined,
		...patch,
	});
	// Repair after publication or an abort can take many steps too. Keep the Activity alive while it runs,
	// but do not revive one that already passed its deadline, and never move an agent's fixed deadline.
	const activity = await activities_db_require_by_source_id(ctx, cohort.origin.runId);
	const transfer =
		cohort.origin.kind === "transfer" ? await ctx.db.get("files_transfer_runs", cohort.origin.runId) : null;
	if (activities_is_active(activity.status) && activity.deadlineAt > now && !transfer?.fixedDeadline)
		await ctx.db.patch("activities", activity._id, { updatedAt: now, deadlineAt: now + delayMs + RUN_TIMEOUT_MS });
	// A good step takes the notice away. Only set or clear the notice itself: a Stop's "canceled" or
	// "timed_out" code picks the final status, so it must stay. The notice says the files already moved,
	// so an abort that never published does not get it.
	const needsHelp = (patch.repairFailureCount ?? 0) >= REPAIR_HELP_COUNT && cohort.publishedAt !== null;
	if (
		activities_is_active(activity.status) &&
		(needsHelp ? activity.errorCode == null : activity.errorCode === files_MOVE_REPAIR_STUCK_CODE)
	)
		await ctx.db.patch(
			"activities",
			activity._id,
			needsHelp
				? { errorCode: files_MOVE_REPAIR_STUCK_CODE, errorMessage: REPAIR_STUCK_MESSAGE }
				: { errorCode: undefined, errorMessage: null },
		);
	if (cohort.publishedAt === null && cohort.phase !== "aborting") {
		if (cohort.origin.kind === "review") {
			const unit = await ctx.db.get("files_pending_update_run_units", cohort.origin.unitId);
			if (unit?.cohortId === cohort._id && unit.status === "preparing")
				await ctx.db.patch("files_pending_update_run_units", unit._id, { attemptDeadlineAt: now + RUN_TIMEOUT_MS });
		}
	}
	if (schedule) await files_move_cohorts_db_schedule(ctx, { cohortId: cohort._id, delayMs, handoff: true });
}

/**
 * An abort turns the saved view back to normal docs. Copy that onto the slot, which view reads use.
 */
async function db_save_slot_abort(ctx: MutationCtx, cohort: Doc<"files_move_cohorts">) {
	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) =>
			q.eq("organizationId", cohort.organizationId).eq("workspaceId", cohort.workspaceId),
		)
		.unique();
	if (slot?.cohortId === cohort._id)
		await ctx.db.patch("files_move_workspace_slots", slot._id, { migrationDirection: "to_normal" });
}

async function db_abort(
	ctx: MutationCtx,
	cohort: Doc<"files_move_cohorts">,
	error: { name?: string; message: string },
) {
	if (cohort.publishedAt !== null) throw should_never_happen("A published Move cannot abort", { cohortId: cohort._id });
	await db_save_step(ctx, cohort, {
		phase: "aborting",
		workPhase: "abort_content",
		cleanupCursor: null,
		errorCode: error.name ?? "needs_review",
		errorMessage: error.message,
	});
	await db_save_slot_abort(ctx, cohort);
}

/**
 * Repair cannot abort and keeps the slot. A failure that repeats waits longer each time.
 */
async function db_retry_repair(
	ctx: MutationCtx,
	cohort: Doc<"files_move_cohorts">,
	error: { name: string; message: string },
) {
	const count = (cohort.repairFailureCount ?? 0) + 1;
	const delayMs = Math.min(REPAIR_RETRY_MS * 2 ** (count - 1), REPAIR_RETRY_MAX_MS);
	if (count === REPAIR_STUCK_COUNT)
		console.error("Move repair stuck", { cohortId: cohort._id, workPhase: cohort.workPhase, count, error });
	await db_save_step(
		ctx,
		cohort,
		{ repairFailureCount: count, repairNextRetryAt: Date.now() + delayMs, repairLastError: error },
		delayMs,
	);
}

/**
 * Get who this step acts as while the job that owns the Move still runs, or null when it stopped.
 */
async function db_get_running_write_context(
	ctx: MutationCtx,
	cohort: Doc<"files_move_cohorts">,
): Promise<Omit<MoveActor, "membership"> | null> {
	const activity = await activities_db_require_by_source_id(ctx, cohort.origin.runId);
	if (!activities_is_active(activity.status) || activity.deadlineAt <= Date.now()) return null;
	if (cohort.origin.kind === "review") {
		const run = await ctx.db.get("files_pending_update_runs", cohort.origin.runId);
		const unit = await ctx.db.get("files_pending_update_run_units", cohort.origin.unitId);
		return run?.step === "running" &&
			run.fence === cohort.fence &&
			run.planEpoch === cohort.origin.planEpoch &&
			unit?.status === "preparing" &&
			unit.attemptFence === cohort.attemptFence &&
			unit.cohortId === cohort._id
			? { writeContext: files_nodes_user_write_context(cohort.userId), apiRun: false, unsharedMove: null }
			: null;
	}
	const run = await ctx.db.get("files_transfer_runs", cohort.origin.runId);
	const item = await ctx.db.get("files_transfer_items", cohort.origin.itemId);
	// Published Moves finish repair. An older protected Move cannot prove the original request.
	if (run?.origin.kind === "api" && run.origin.unsharedOnly && !run.origin.moveIntentVerified) return null;
	// A Move that an API key started stops at its next step once the key is revoked or loses write, or
	// its service account is revoked.
	if (
		run?.origin.kind === "api" &&
		!(await public_api_credentials_db_is_live(ctx, {
			credentialId: run.origin.credentialId,
			userId: run.userId,
			workspaceId: run.workspaceId,
			scopes: run.force ? ["files:write", "files:read-only"] : ["files:write"],
		}))
	)
		return null;
	if (!run || run.revision !== cohort.fence || item?.state !== "pending" || item.attempt !== cohort.attemptFence)
		return null;
	return {
		writeContext: await public_api_credentials_db_get_write_context(ctx, {
			credentialId: run.origin.kind === "api" ? run.origin.credentialId : null,
			userId: run.userId,
			force: run.force,
		}),
		apiRun: run.origin.kind === "api",
		unsharedMove:
			run.origin.kind === "api" && run.origin.unsharedOnly
				? { targetParent: run.targetParent, source: item.source, replacement: item.conflictTarget }
				: null,
	};
}

type StageRequest = {
	contentId: Id<"files_move_cohort_content">;
	fence: number;
	attemptFence: number;
	preparationFence: number;
};

async function db_advance_step(
	ctx: MutationCtx,
	args: { cohortId: Id<"files_move_cohorts">; step: number; runGeneration: number | null; stage?: StageRequest },
	limitFactor: 4 | 16,
	membershipReads: MembershipReads,
	messagesReset: MessagesReset,
	stageContent?: typeof files_move_content_db_stage,
) {
	const cohort = await ctx.db.get("files_move_cohorts", args.cohortId);
	if (
		!cohort ||
		cohort.phase === "complete" ||
		cohort.step !== args.step ||
		(cohort.runJob?.generation ?? null) !== args.runGeneration
	)
		return null;
	if (
		args.stage &&
		(cohort.phase !== "staging" ||
			cohort.visibleView !== "before" ||
			cohort.workPhase !== "content" ||
			cohort.fence !== args.stage.fence ||
			cohort.attemptFence !== args.stage.attemptFence)
	)
		return null;
	// A failed repair waits for its delayed try. Other wakes must not retry it early.
	if (cohort.repairNextRetryAt !== undefined && cohort.repairNextRetryAt > Date.now()) return null;
	const call = { cohortId: cohort._id, fence: cohort.fence, attemptFence: cohort.attemptFence };
	const repairing = cohort.publishedAt !== null || cohort.phase === "aborting";
	let actor: MoveActor | null = null;
	let organization: Doc<"organizations"> | null = null;
	if (!repairing) {
		membershipReads.docs ??= await db_read_membership(ctx, cohort);
		const authorized = await db_get_membership(ctx, cohort, membershipReads.docs);
		const running = authorized._nay ? null : await db_get_running_write_context(ctx, cohort);
		if (authorized._nay || !running) {
			await db_abort(
				ctx,
				cohort,
				authorized._nay ?? { name: "stopped", message: "This Move stopped before it was saved." },
			);
			return null;
		}
		actor = { membership: authorized._yay.membership, ...running };
		organization = authorized._yay.organization;
		if (running.unsharedMove) {
			// A public link does not change the pins below, so every step before the publish checks again.
			membershipReads.checkUnshared ??= files_db_create_unshared_checker(ctx, {
				organizationId: cohort.organizationId,
				workspaceId: cohort.workspaceId,
				unsharedOnly: true,
				isMoveStep: true,
			});
			const { targetParent, source, replacement } = running.unsharedMove;
			const parent = targetParent.kind === "saved" ? await ctx.db.get("files_nodes", targetParent.id) : null;
			if (targetParent.kind !== "root" && (!parent || parent.archiveOperationId !== null)) {
				await db_abort(ctx, cohort, { name: "destination_changed", message: "The destination changed." });
				return null;
			}
			const unshared = await membershipReads.checkUnshared(parent);
			if (unshared._nay) {
				await db_abort(ctx, cohort, unshared._nay);
				return null;
			}
			for (const target of [source, replacement]) {
				if (!target) continue;
				const node = target.kind === "saved" ? await ctx.db.get("files_nodes", target.id) : null;
				if (!node || node.archiveOperationId !== null) {
					await db_abort(ctx, cohort, { name: "source_changed", message: "An item changed." });
					return null;
				}
				const item = await membershipReads.checkUnshared(node, "subtree");
				if (item._nay) {
					await db_abort(ctx, cohort, { name: "shared", message: item._nay.message });
					return null;
				}
			}
		}
		const pins = cohort.clockPins;
		// Keep this check even with no media: the same pins catch write policy and access changes while staging.
		if (
			!(await files_media_validation_db_versions_match(ctx, {
				versions: [pins.organization, pins.workspace],
				pendingVersions: pins.review ? [pins.review] : [],
			}))
		) {
			await db_abort(ctx, cohort, {
				name: "needs_review",
				message: "Files or access changed. Review this Move again.",
			});
			return null;
		}
	}
	const entered = repairing
		? await files_pending_overlay_db_set_cohort_materialization(ctx, {
				...call,
				mode: cohort.publishedAt === null ? "abort" : "finish",
			})
		: await files_pending_overlay_db_set_cohort_staging(ctx, call);
	if (entered._nay) return null;
	let result:
		| { _yay: { done: boolean; paged?: boolean; parentPage?: boolean }; _nay?: undefined }
		| { _nay: { name?: string; message: string }; _yay?: undefined } = Result({ _yay: { done: false } });
	let next: Doc<"files_move_cohorts">["workPhase"] | null = null;
	if (cohort.workPhase === "items") {
		result = await db_items(ctx, cohort, actor!);
		// Only a Transfer Rename has parent folders to create.
		next =
			cohort.origin.kind === "transfer" && (await ctx.db.get("files_transfer_runs", cohort.origin.runId))?.rename
				? "rename_parents"
				: "descendants";
	} else if (cohort.workPhase === "rename_parents") {
		result = await db_rename_parents(ctx, cohort, actor!);
		next = "descendants";
	} else if (cohort.workPhase === "descendants") {
		result = await db_descendants(ctx, cohort, actor!);
		next = "headers";
	} else if (cohort.workPhase === "headers") {
		result = await db_headers(ctx, cohort, actor!);
		next = "owners_collect";
		if (result._yay?.done) {
			const subtree = await ctx.db
				.query("files_move_work_ranges")
				.withIndex("by_cohort_phase_status_order", (q) =>
					q.eq("cohortId", cohort._id).eq("phase", "collect").eq("status", "queued"),
				)
				.first();
			if (subtree) next = "descendants";
		}
	} else if (cohort.workPhase === "owners_collect") {
		const cursor = cohort.stagingCursor
			? (JSON.parse(cohort.stagingCursor) as { order: number; page: string | null })
			: { order: -1, page: null };
		const record = await ctx.db
			.query("files_move_cohort_nodes")
			.withIndex("by_cohort_order", (q) => q.eq("cohortId", cohort._id).gt("order", cursor.order))
			.first();
		if (!record) result = Result({ _yay: { done: true } });
		else {
			const access = await db_authorize_record(ctx, cohort, actor!, record);
			if (access._nay) {
				await db_abort(ctx, cohort, access._nay);
				return null;
			}
			const collected = await files_move_owner_work_db_collect_node(
				ctx,
				{ ...call, nodeRecordId: record._id, cursor: cursor.page },
				limitFactor,
			);
			if (collected._nay) {
				await db_abort(ctx, cohort, collected._nay);
				return null;
			}
			await ctx.db.patch("files_move_cohorts", cohort._id, {
				stagingCursor: JSON.stringify({
					order: collected._yay.done ? record.order : cursor.order,
					page: collected._yay.done ? null : collected._yay.cursor,
				}),
			});
			// Record orders count up from 0, so the last record ends the phase without another read.
			result = Result({
				_yay: {
					done: collected._yay.done && record.order + 1 === cohort.affectedNodeCount,
					paged: collected._yay.paged,
					parentPage: collected._yay.parentPage,
				},
			});
		}
		next = "owners_closure";
	} else if (cohort.workPhase === "owners_closure") {
		result = await files_move_owner_work_db_collect_closure(ctx, call, limitFactor);
		next = "content";
		// Skip content and media work for saved Move and Rename: their bytes do not change.
		// Stage the transfer's one selected item here so final validation can still require it.
		if (result._yay?.done && cohort.origin.kind === "transfer") {
			const item = (await ctx.db
				.query("files_move_cohort_items")
				.withIndex("by_cohort_order", (q) => q.eq("cohortId", cohort._id).eq("order", 0))
				.unique())!;
			await ctx.db.patch("files_move_cohort_items", item._id, { status: "staged" });
			next = "sides";
		}
	} else if (cohort.workPhase === "content") {
		const item = await ctx.db
			.query("files_move_cohort_items")
			.withIndex("by_cohort_status_order", (q) => q.eq("cohortId", cohort._id).eq("status", "planned"))
			.first();
		if (args.stage && item?.contentId !== args.stage.contentId) return null;
		if (!item) result = Result({ _yay: { done: true } });
		else {
			const record = (await ctx.db.get("files_move_cohort_nodes", item.nodeRecordId))!;
			const access = await db_authorize_record(ctx, cohort, actor!, record);
			if (access._nay) {
				await db_abort(ctx, cohort, access._nay);
				return null;
			}
			const proposal = item.pendingUpdateId ? await ctx.db.get("files_pending_updates", item.pendingUpdateId) : null;
			if (
				record.role !== "replacement" &&
				proposal &&
				!proposal.pendingArchive &&
				(proposal.content || proposal.pendingReplacement || item.target.kind === "private")
			) {
				const created = await files_move_content_db_create(ctx, { ...call, itemId: item._id, nodeId: record.nodeId });
				if (created._nay) {
					await db_abort(ctx, cohort, created._nay);
					return null;
				}
				const content = (await ctx.db.get("files_move_cohort_content", created._yay))!;
				// Bind the new transaction to the prepared content named by the lean step.
				if (
					args.stage &&
					(content._id !== args.stage.contentId ||
						content.preparationFence !== args.stage.preparationFence ||
						!content.prepared ||
						content.sealed)
				)
					return null;
				if (!content.prepared)
					return {
						step: cohort.step,
						contentId: content._id,
						fence: cohort.fence,
						attemptFence: cohort.attemptFence,
						kind: "prepare" as const,
					};
				if (!content.sealed) {
					if (!stageContent)
						return {
							step: cohort.step,
							contentId: content._id,
							fence: cohort.fence,
							attemptFence: cohort.attemptFence,
							preparationFence: content.preparationFence,
							kind: "stage" as const,
						};
					const staged = await stageContent(ctx, { ...call, contentId: content._id });
					if (staged._nay) {
						await db_abort(ctx, cohort, staged._nay);
						return null;
					}
					// Text chunking and metadata generation keep their own CPU budget.
					await db_save_step(ctx, cohort, {}, 0, false);
					return { kind: "next" as const, step: cohort.step + 1, yield: true };
				}
			}
			await ctx.db.patch("files_move_cohort_items", item._id, { status: "staged" });
			// This step read no page. The same check as the next step ends the phase now.
			const nextItem = await ctx.db
				.query("files_move_cohort_items")
				.withIndex("by_cohort_status_order", (q) => q.eq("cohortId", cohort._id).eq("status", "planned"))
				.first();
			result = Result({ _yay: { done: !nextItem } });
		}
		next = "media";
	} else if (cohort.workPhase === "media") {
		// Linked media may be later in the group. Stage every content candidate first.
		const content = await ctx.db
			.query("files_move_cohort_content")
			.withIndex("by_cohort_node", (q) =>
				cohort.stagingCursor === null
					? q.eq("cohortId", cohort._id)
					: q.eq("cohortId", cohort._id).gt("nodeId", cohort.stagingCursor as Id<"files_nodes">),
			)
			.first();
		if (!content) result = Result({ _yay: { done: true } });
		else {
			const item = (await ctx.db.get("files_move_cohort_items", content.itemId))!;
			const record = (await ctx.db.get("files_move_cohort_nodes", item.nodeRecordId))!;
			const access = await db_authorize_record(ctx, cohort, actor!, record);
			if (access._nay) {
				await db_abort(ctx, cohort, access._nay);
				return null;
			}
			const mediaSet = content.preparedMediaSet
				? await ctx.db.get("files_media_dependency_sets", content.preparedMediaSet.setId)
				: null;
			if (!mediaSet?.sealed)
				return {
					step: cohort.step,
					contentId: content._id,
					fence: cohort.fence,
					attemptFence: cohort.attemptFence,
					kind: "media" as const,
				};
			await ctx.db.patch("files_move_cohorts", cohort._id, { stagingCursor: content.nodeId });
			const nextContent = await ctx.db
				.query("files_move_cohort_content")
				.withIndex("by_cohort_node", (q) => q.eq("cohortId", cohort._id).gt("nodeId", content.nodeId))
				.first();
			result = Result({ _yay: { done: !nextContent } });
		}
		next = "sides";
	} else if (cohort.workPhase === "sides") {
		result = await db_sides(ctx, cohort, actor!, limitFactor);
		next = "owners_stage";
	} else if (cohort.workPhase === "owners_stage") {
		result = await files_move_owner_work_db_stage(ctx, call, limitFactor);
		next = "validate";
	} else if (cohort.workPhase === "validate") {
		result = await db_validate(ctx, cohort, actor!);
		next = "publish";
	} else if (cohort.workPhase === "publish") {
		// The last page of originals and the publication commit together.
		result = await db_check_originals(ctx, cohort);
		if (result._yay?.done) result = await db_publish(ctx, cohort, organization!);
		next = "finish_content";
	} else if (cohort.workPhase === "finish_content" || cohort.workPhase === "abort_content") {
		const content = await ctx.db
			.query("files_move_cohort_content")
			.withIndex("by_cohort_node", (q) =>
				cohort.cleanupCursor === null
					? q.eq("cohortId", cohort._id)
					: q.eq("cohortId", cohort._id).gt("nodeId", cohort.cleanupCursor as Id<"files_nodes">),
			)
			.first();
		if (!content) result = Result({ _yay: { done: true } });
		else {
			const cleaned = await (cohort.publishedAt === null ? files_move_content_db_abort : files_move_content_db_finish)(
				ctx,
				{ ...call, contentId: content._id },
			);
			if (cleaned._nay) throw should_never_happen("Move content cleanup failed", cleaned._nay);
			result = Result({ _yay: { done: false, paged: cleaned._yay.paged, parentPage: cleaned._yay.paged } });
			if (cleaned._yay.done) {
				await ctx.db.patch("files_move_cohorts", cohort._id, { cleanupCursor: content.nodeId });
				// A finished content cleanup read no page in this step, so it can check for the next content.
				const nextContent = await ctx.db
					.query("files_move_cohort_content")
					.withIndex("by_cohort_node", (q) => q.eq("cohortId", cohort._id).gt("nodeId", content.nodeId))
					.first();
				result = Result({ _yay: { done: !nextContent, paged: cleaned._yay.paged, parentPage: cleaned._yay.paged } });
			}
		}
		next = cohort.publishedAt === null ? "abort_owners" : "finish_owners";
	} else if (cohort.workPhase === "finish_owners" || cohort.workPhase === "abort_owners") {
		result = await (cohort.publishedAt === null ? files_move_owner_work_db_abort : files_move_owner_work_db_finish)(
			ctx,
			call,
		);
		next = cohort.publishedAt === null ? "abort_sides" : "finish_sides";
	} else if (cohort.workPhase === "finish_sides" || cohort.workPhase === "abort_sides") {
		result = Result({ _yay: await db_cleanup_sides(ctx, cohort) });
		next = cohort.publishedAt === null ? "abort_nodes" : "finish_nodes";
	} else if (cohort.workPhase === "finish_nodes" || cohort.workPhase === "abort_nodes") {
		result = Result({ _yay: { done: await db_cleanup_nodes(ctx, cohort, messagesReset) } });
		next = "release";
	} else if (cohort.workPhase === "release") {
		if (await db_release(ctx, cohort)) return { kind: "complete" as const };
	} else throw should_never_happen("Unexpected Move step", { cohortId: cohort._id, workPhase: cohort.workPhase });
	if (result._nay) {
		if (repairing)
			await db_retry_repair(ctx, cohort, { name: result._nay.name ?? "repair_failed", message: result._nay.message });
		else await db_abort(ctx, cohort, result._nay);
		return null;
	}
	await db_save_step(
		ctx,
		cohort,
		result._yay.done && next
			? {
					workPhase: next,
					planningCursor: null,
					stagingCursor: null,
					validationCursor: null,
					cleanupCursor: null,
					...(next === "validate"
						? { phase: "validating" as const }
						: next === "publish"
							? { phase: "ready" as const }
							: {}),
				}
			: {},
		0,
		false,
	);
	// Commit the new view before doing physical repair, so the publication ends this transaction.
	return {
		kind: "next" as const,
		step: cohort.step + 1,
		yield: result._yay.parentPage === true || (cohort.workPhase === "publish" && result._yay.done),
	};
}

/**
 * Join small exact work and child pages. Parent pages and heavy content work end this transaction.
 */
export async function files_move_cohorts_db_advance(
	ctx: MutationCtx,
	args: {
		cohortId: Id<"files_move_cohorts">;
		step: number;
		runGeneration: number | null;
		join: boolean;
		stage?: StageRequest;
	},
	limitFactor: 4 | 16 = 16,
	stageContent?: typeof files_move_content_db_stage,
) {
	let step = args.step;
	// Move steps do not edit these actor docs. The next transaction reads them again.
	const membershipReads: MembershipReads = {};
	// Cleanup steps joined in this transaction reset the workspace Messages totals at most once.
	const messagesReset: MessagesReset = { done: false };
	while (true) {
		// Nested joins use this transaction's budget too.
		const result = await db_advance_step(
			ctx,
			{ ...args, step },
			limitFactor,
			membershipReads,
			messagesReset,
			stageContent,
		);
		if (result?.kind !== "next") return result;
		step = result.step;
		if (!args.join) {
			await files_move_cohorts_db_schedule(ctx, { cohortId: args.cohortId, handoff: true });
			return { kind: "next" as const, step };
		}
		if (result.yield || !(await files_pending_overlay_db_can_join_step(ctx, limitFactor)))
			return { kind: "next" as const, step };
	}
}

export const advance = internalMutation({
	args: {
		cohortId: v.id("files_move_cohorts"),
		step: v.number(),
		runGeneration: v.union(v.number(), v.null()),
		join: v.boolean(),
	},
	returns: v.union(
		v.null(),
		v.object({ kind: v.literal("complete") }),
		v.object({ kind: v.literal("next"), step: v.number() }),
		v.object({
			step: v.number(),
			contentId: v.id("files_move_cohort_content"),
			fence: v.number(),
			attemptFence: v.number(),
			kind: v.union(v.literal("prepare"), v.literal("media")),
		}),
		v.object({
			step: v.number(),
			contentId: v.id("files_move_cohort_content"),
			fence: v.number(),
			attemptFence: v.number(),
			preparationFence: v.number(),
			kind: v.literal("stage"),
		}),
	),
	handler: files_move_cohorts_db_advance,
});

export const resume = internalMutation({
	args: {
		cohortId: v.id("files_move_cohorts"),
		step: v.number(),
		runGeneration: v.union(v.number(), v.null()),
		error: v.union(
			v.object({
				name: v.optional(v.string()),
				message: v.string(),
				/**
				 * The real error. Only repair keeps it, the user sees the message above.
				 */
				cause: v.optional(v.object({ name: v.string(), message: v.string() })),
			}),
			v.null(),
		),
	},
	returns: v.union(v.null(), v.object({ kind: v.literal("next"), step: v.number() })),
	handler: async (ctx, args) => {
		const cohort = await ctx.db.get("files_move_cohorts", args.cohortId);
		if (
			!cohort ||
			cohort.phase === "complete" ||
			cohort.step !== args.step ||
			(cohort.runJob?.generation ?? null) !== args.runGeneration
		)
			return null;
		// A stopped preparation must not advance this group.
		if (args.error?.name === "stopped") return null;
		if (args.error && cohort.publishedAt === null && cohort.phase !== "aborting")
			await db_abort(ctx, cohort, args.error);
		else if (args.error)
			await db_retry_repair(
				ctx,
				cohort,
				args.error.cause ?? { name: args.error.name ?? "repair_failed", message: args.error.message },
			);
		else {
			await db_save_step(ctx, cohort, {}, 0, false);
			return { kind: "next" as const, step: cohort.step + 1 };
		}
		return null;
	},
});

export const handoff = internalMutation({
	args: { cohortId: v.id("files_move_cohorts"), step: v.number(), runGeneration: v.union(v.number(), v.null()) },
	returns: v.null(),
	handler: async (ctx, args) => {
		const cohort = await ctx.db.get("files_move_cohorts", args.cohortId);
		if (
			cohort &&
			cohort.phase !== "complete" &&
			cohort.step === args.step &&
			(cohort.runJob?.generation ?? null) === args.runGeneration
		)
			await files_move_cohorts_db_schedule(ctx, { cohortId: cohort._id, handoff: true });
		return null;
	},
});

export const recover = internalMutation({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		await ctx.scheduler.runAfter(0, internal.files_move_cohorts.recover_page, {
			now: Date.now(),
			phase: "planning",
			cursor: null,
		});
		return null;
	},
});

/**
 * Keep the cutoff fixed while paging. Every idle group is visited, including overflow.
 */
export const recover_page = internalMutation({
	args: {
		now: v.number(),
		cursor: v.union(v.string(), v.null()),
		phase: v.union(
			...(
				["planning", "staging", "validating", "ready", "published", "aborting", "finishing", "complete"] as const
			).map((phase) => v.literal(phase)),
		),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const phases = [
			"planning",
			"staging",
			"validating",
			"ready",
			"published",
			"aborting",
			"finishing",
			"complete",
		] as const;
		const page = await ctx.db
			.query("files_move_cohorts")
			.withIndex("by_deadline", (q) =>
				q
					.eq("phase", args.phase)
					.lte("deadlineAt", args.phase === "complete" ? args.now : args.now + RUN_TIMEOUT_MS - RECOVER_IDLE_MS),
			)
			.paginate({ cursor: args.cursor, numItems: WAKE_PAGE_SIZE });
		for (const cohort of page.page) {
			if (cohort.phase === "complete") await db_start_cleanup(ctx, cohort._id);
			else if (cohort.deadlineAt <= args.now && cohort.publishedAt === null && cohort.phase !== "aborting")
				await db_abort(ctx, cohort, { name: "timeout", message: "This Move stopped before it was saved." });
			else await files_move_cohorts_db_schedule(ctx, { cohortId: cohort._id });
		}
		const phase = page.isDone ? phases[phases.indexOf(args.phase) + 1] : args.phase;
		if (phase)
			await ctx.scheduler.runAfter(0, internal.files_move_cohorts.recover_page, {
				now: args.now,
				phase,
				cursor: page.isDone ? null : page.continueCursor,
			});
		return null;
	},
});

/**
 * Cleanup sets the next deadline itself. Move it now, so another page does not start this group twice.
 */
async function db_start_cleanup(ctx: MutationCtx, cohortId: Id<"files_move_cohorts">) {
	await ctx.db.patch("files_move_cohorts", cohortId, { deadlineAt: Date.now() + CLEANUP_DEADLINE_MS });
	await ctx.scheduler.runAfter(0, internal.files_move_cohorts.cleanup, { cohortId });
}

/**
 * A deleted parent run no longer keeps its completed groups. Start their cleanup now.
 */
export const cleanup_origin = internalMutation({
	args: {
		origin: v.union(
			v.object({ kind: v.literal("transfer"), runId: v.id("files_transfer_runs") }),
			v.object({ kind: v.literal("review"), runId: v.id("files_pending_update_runs") }),
		),
		cursor: v.union(v.string(), v.null()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const page = await ctx.db
			.query("files_move_cohorts")
			.withIndex("by_origin_run", (q) => q.eq("origin.kind", args.origin.kind).eq("origin.runId", args.origin.runId))
			.paginate({ cursor: args.cursor, numItems: WAKE_PAGE_SIZE });
		for (const cohort of page.page) if (cohort.phase === "complete") await db_start_cleanup(ctx, cohort._id);
		if (!page.isDone)
			await ctx.scheduler.runAfter(0, internal.files_move_cohorts.cleanup_origin, {
				...args,
				cursor: page.continueCursor,
			});
		return null;
	},
});

/**
 * Parent history can go first. Keep delayed storage receipts until their final release.
 */
export const cleanup = internalMutation({
	args: { cohortId: v.id("files_move_cohorts") },
	returns: v.null(),
	handler: async (ctx, args) => {
		const cohort = await ctx.db.get("files_move_cohorts", args.cohortId);
		if (!cohort || cohort.phase !== "complete") return null;
		const parent =
			cohort.origin.kind === "review"
				? await ctx.db.get("files_pending_update_runs", cohort.origin.runId)
				: await ctx.db.get("files_transfer_runs", cohort.origin.runId);
		if (parent) {
			await ctx.db.patch("files_move_cohorts", cohort._id, { deadlineAt: Date.now() + 24 * 60 * 60 * 1000 });
			return null;
		}
		const waiter = await ctx.db
			.query("files_move_waiters")
			.withIndex("by_cohort", (q) => q.eq("cohortId", cohort._id))
			.first();
		const ownerJob = await ctx.db
			.query("files_pending_overlay_jobs")
			.withIndex("by_blockedCohort", (q) => q.eq("blockedByCohortId", cohort._id))
			.first();
		if (waiter || ownerJob) {
			await ctx.scheduler.runAfter(0, internal.files_move_cohorts.wake_waiters, args);
			await ctx.scheduler.runAfter(0, internal.files_move_cohorts.wake_owner_jobs, args);
			await ctx.db.patch("files_move_cohorts", cohort._id, { deadlineAt: Date.now() + CLEANUP_DEADLINE_MS });
			return null;
		}
		const content = await ctx.db
			.query("files_move_cohort_content")
			.withIndex("by_cohort_node", (q) => q.eq("cohortId", cohort._id))
			.first();
		if (content) {
			if (content.storageResourceCount > 0) {
				await ctx.db.patch("files_move_cohorts", cohort._id, { deadlineAt: Date.now() + CLEANUP_DEADLINE_MS });
				return null;
			}
			await ctx.db.delete("files_move_cohort_content", content._id);
		} else {
			let removed = false;
			for (const table of [
				"files_move_cohort_items",
				"files_move_cohort_nodes",
				"files_move_owner_work",
				"files_move_work_ranges",
			] as const) {
				const rows = await ctx.db
					.query(table)
					.withIndex("by_cohort_order", (q) => q.eq("cohortId", cohort._id))
					.take(8);
				if (!rows.length) continue;
				for (const row of rows) await ctx.db.delete(table, row._id);
				removed = true;
				break;
			}
			if (!removed) {
				const keys = await ctx.db
					.query("files_move_owner_list_keys")
					.withIndex("by_cohort", (q) => q.eq("cohortId", cohort._id))
					.take(8);
				for (const key of keys) await ctx.db.delete("files_move_owner_list_keys", key._id);
				removed = keys.length > 0;
			}
			if (!removed) {
				const workspace = await ctx.db.get("organizations_workspaces", cohort.workspaceId);
				if (!workspace) {
					const slot = await ctx.db
						.query("files_move_workspace_slots")
						.withIndex("by_workspace", (q) =>
							q.eq("organizationId", cohort.organizationId).eq("workspaceId", cohort.workspaceId),
						)
						.unique();
					if (slot?.cohortId === null && !("indexRunId" in slot))
						await ctx.db.delete("files_move_workspace_slots", slot._id);
					const search = await ctx.db
						.query("files_move_search_generations")
						.withIndex("by_workspace", (q) =>
							q.eq("organizationId", cohort.organizationId).eq("workspaceId", cohort.workspaceId),
						)
						.unique();
					// A Move that still holds the slot needs the number. Its own cleanup removes this doc later.
					if (search && !slot?.cohortId && !(slot && "indexRunId" in slot))
						await ctx.db.delete("files_move_search_generations", search._id);
				}
				await ctx.db.delete("files_move_cohorts", cohort._id);
				return null;
			}
		}
		await ctx.scheduler.runAfter(0, internal.files_move_cohorts.cleanup, args);
		return null;
	},
});

/**
 * For ops: groups whose repair failed several times in a row, most failures first.
 */
export const list_stuck = internalQuery({
	args: {},
	returns: v.array(doc(app_convex_schema, "files_move_cohorts")),
	handler: async (ctx) =>
		await ctx.db
			.query("files_move_cohorts")
			.withIndex("by_repair_failure_count", (q) => q.gte("repairFailureCount", REPAIR_HELP_COUNT))
			.order("desc")
			.take(50),
});

/**
 * For ops: the same as the starter's "Try again now", without auth.
 */
export const retry_now = internalMutation({
	args: { cohortId: v.id("files_move_cohorts") },
	returns: v.null(),
	handler: async (ctx, args) => {
		const cohort = await ctx.db.get("files_move_cohorts", args.cohortId);
		if (cohort) await files_move_cohorts_db_retry_repair_now(ctx, cohort);
		return null;
	},
});

async function db_can_wake(ctx: MutationCtx, cohortId: Id<"files_move_cohorts">) {
	const cohort = await ctx.db.get("files_move_cohorts", cohortId);
	if (!cohort || cohort.phase !== "complete") return false;
	const source = await ctx.db
		.query("files_move_source_reservations")
		.withIndex("by_cohort", (q) => q.eq("cohortId", cohortId))
		.first();
	const slot = await ctx.db
		.query("files_move_slot_claims")
		.withIndex("by_cohort", (q) => q.eq("cohortId", cohortId))
		.first();
	return !source && !slot;
}

/**
 * Accepted workers resume only after this group's physical writes and reservations are settled.
 */
export const wake_waiters = internalMutation({
	args: { cohortId: v.id("files_move_cohorts") },
	returns: v.null(),
	handler: async (ctx, args) => {
		if (!(await db_can_wake(ctx, args.cohortId))) return null;
		const page = await files_move_reservations_db_take_waiters(ctx, {
			cohortId: args.cohortId,
			numItems: WAKE_PAGE_SIZE,
		});
		for (const waiter of page.page) {
			const worker = waiter.worker;
			switch (worker.kind) {
				case "content":
					await files_nodes_db_resume_file_content_materialization(ctx, { jobId: worker.id, userId: worker.userId });
					break;
				case "content_cleanup":
					await ctx.scheduler.runAfter(0, internal.files_nodes_content.cleanup_file_materialization_covered_rows, {
						logOwnerId: worker.logOwnerId,
						organizationId: worker.organizationId,
						workspaceId: worker.workspaceId,
						nodeId: worker.nodeId,
						expectedYjsLastSequenceId: worker.id,
						throughSequence: worker.throughSequence,
					});
					break;
				case "yjs_task":
					await ctx.scheduler.runAfter(0, internal.files_nodes_content.cleanup_file_yjs_task, { taskId: worker.id });
					break;
				case "discard_head":
					await ctx.scheduler.runAfter(0, internal.files_content_saves.discard, { headId: worker.id });
					break;
				case "yjs_covered":
					await ctx.scheduler.runAfter(0, internal.files_nodes_content.cleanup_file_yjs_covered_rows, {
						logOwnerId: worker.logOwnerId,
						organizationId: worker.organizationId,
						workspaceId: worker.workspaceId,
						nodeId: worker.nodeId,
						supersededYjsAssetId: worker.id,
						throughSequence: worker.throughSequence,
						expectedActiveYjsLastSequenceId: worker.expectedActiveYjsLastSequenceId,
						putMayArriveUntil: worker.putMayArriveUntil,
					});
					break;
				case "subtree":
					await files_subtree_ops_db_recover(ctx, { opId: worker.id });
					break;
				case "write_policy": {
					// Only the Activity sweep moved this run's deadline while it waited. Move it before the run resumes.
					const activity = await activities_db_get_by_source_id(ctx, worker.id);
					if (activity && activities_is_active(activity.status)) {
						const now = Date.now();
						await ctx.db.patch("activities", activity._id, { updatedAt: now, deadlineAt: now + RUN_TIMEOUT_MS });
					}
					await ctx.scheduler.runAfter(0, internal.files_write_policy_runs.advance, { runId: worker.id });
					break;
				}
				case "review":
					await files_pending_update_runs_db_resume_parked(ctx, { runId: worker.id, fence: worker.fence });
					break;
				case "pending_hold_release":
					await ctx.scheduler.runAfter(0, internal.files_pending_holds.release_producer, { producer: worker.producer });
					break;
				case "upload":
					if (worker.resume.kind === "event") {
						const { kind: _kind, ...event } = worker.resume;
						await ctx.scheduler.runAfter(0, internal.r2.process_uploaded_asset_event, { assetId: worker.id, ...event });
					} else {
						const asset = await ctx.db.get("files_r2_assets", worker.id);
						if (asset)
							await ctx.scheduler.runAfter(0, internal.r2.finalize_uploaded_text_file, {
								organizationId: asset.organizationId,
								workspaceId: asset.workspaceId,
								assetId: asset._id,
								eventId: worker.resume.eventId,
							});
					}
					break;
			}
			// Scheduling and removal commit together. A lost reply cannot enqueue this waiter twice.
			await ctx.db.delete("files_move_waiters", waiter._id);
		}
		if (!page.isDone) await ctx.scheduler.runAfter(0, internal.files_move_cohorts.wake_waiters, args);
		return null;
	},
});

export const wake_owner_jobs = internalMutation({
	args: { cohortId: v.id("files_move_cohorts") },
	returns: v.null(),
	handler: async (ctx, args) => {
		if (!(await db_can_wake(ctx, args.cohortId))) return null;
		const page = await ctx.db
			.query("files_pending_overlay_jobs")
			.withIndex("by_blockedCohort", (q) => q.eq("blockedByCohortId", args.cohortId))
			.paginate({ cursor: null, numItems: WAKE_PAGE_SIZE });
		for (const job of page.page)
			await files_pending_overlay_db_wake_job(ctx, { cohortId: args.cohortId, jobId: job._id });
		if (!page.isDone) await ctx.scheduler.runAfter(0, internal.files_move_cohorts.wake_owner_jobs, args);
		return null;
	},
});

import { Result } from "common/errors-as-values-utils.ts";
import type { GenericTableInfo, OrderedQuery, PaginationResult } from "convex/server";
import { internal } from "./_generated/api.js";
import type { DataModel, Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import {
	files_pending_overlay_db_can_join_step,
	files_pending_overlay_db_resolve_facts,
	files_pending_overlay_db_schedule_saved_places,
	files_pending_overlay_db_stage_owner,
	files_pending_overlay_db_stage_owner_fields,
	files_pending_overlay_db_stage_owner_lists,
} from "../server/files-pending-overlay.ts";
import {
	files_saved_placement_db_bump_search_generation,
	files_saved_placement_db_get_node,
} from "../server/files-saved-placement.ts";
import { files_tree_db_is_removed_upload } from "./files_tree_db.ts";
import { files_move_reservations_db_enter } from "../server/files-move-reservations.ts";
import { path_tree_prefix_upper_bound } from "../server/server-utils.ts";
import {
	files_pending_update_index_revision,
	type files_PendingParent,
	type files_PendingTarget,
} from "../shared/files.ts";
import { should_never_happen } from "../shared/shared-utils.ts";

const PAGE_SIZE = 8;
type Args = { cohortId: Id<"files_move_cohorts">; fence: number; attemptFence: number };
type Range = Doc<"files_move_work_ranges">;
type ParentRange = Extract<Range["range"], { kind: "parent" }>;
type PrefixRange = Extract<Range["range"], { kind: "prefix" }>;
type Cohort = Doc<"files_move_cohorts">;

async function db_get_cohort(ctx: MutationCtx, args: Args, workPhase: Cohort["workPhase"]) {
	const cohort = await ctx.db.get("files_move_cohorts", args.cohortId);
	if (
		!cohort ||
		cohort.fence !== args.fence ||
		cohort.attemptFence !== args.attemptFence ||
		cohort.workPhase !== workPhase ||
		(workPhase.startsWith("owners_") && cohort.phase !== "staging") ||
		(workPhase === "finish_owners" && cohort.phase !== "published" && cohort.phase !== "finishing") ||
		(workPhase === "abort_owners" && (cohort.phase !== "aborting" || cohort.visibleView !== "before"))
	)
		return Result({ _nay: { name: "stopped", message: "This Move owner step is no longer current." } });
	return Result({ _yay: cohort });
}

async function db_add_range(
	ctx: MutationCtx,
	cohortId: Id<"files_move_cohorts">,
	args: Pick<Range, "key" | "kind" | "range" | "phase"> & Partial<Pick<Range, "nodeRecordId" | "ownerWorkId">>,
) {
	const old = await ctx.db
		.query("files_move_work_ranges")
		.withIndex("by_cohort_key", (q) => q.eq("cohortId", cohortId).eq("key", args.key))
		.unique();
	if (old) return old;
	const cohort = await ctx.db.get("files_move_cohorts", cohortId);
	if (!cohort) throw should_never_happen("Owner work has no cohort", { cohortId });
	const last = await ctx.db
		.query("files_move_work_ranges")
		.withIndex("by_cohort_order", (q) => q.eq("cohortId", cohortId))
		.order("desc")
		.first();
	const fields = {
		cohortId,
		...args,
		nodeRecordId: args.nodeRecordId ?? null,
		ownerWorkId: args.ownerWorkId ?? null,
		order: (last?.order ?? -1) + 1,
		status: "queued" as const,
		cursor: null,
		generation: 1,
		attemptFence: cohort.attemptFence,
		workId: null,
		nextAttemptAt: Date.now(),
		processedCount: 0,
	};
	const id = await ctx.db.insert("files_move_work_ranges", fields);
	await ctx.db.patch("files_move_cohorts", cohortId, { pendingWorkCount: cohort.pendingWorkCount + 1 });
	return (await ctx.db.get("files_move_work_ranges", id))!;
}

async function db_complete_range(ctx: MutationCtx, range: Range) {
	const cohort = await ctx.db.get("files_move_cohorts", range.cohortId);
	if (!cohort || cohort.pendingWorkCount <= 0)
		throw should_never_happen("Owner work count is missing", { rangeId: range._id });
	await ctx.db.patch("files_move_work_ranges", range._id, { status: "complete" });
	await ctx.db.patch("files_move_cohorts", cohort._id, { pendingWorkCount: cohort.pendingWorkCount - 1 });
}

async function db_next_range(ctx: MutationCtx, cohortId: Id<"files_move_cohorts">, phase: Range["phase"]) {
	for (const status of ["running", "queued"] as const) {
		const range = await ctx.db
			.query("files_move_work_ranges")
			.withIndex("by_cohort_phase_status_order", (q) =>
				q.eq("cohortId", cohortId).eq("phase", phase).eq("status", status),
			)
			.first();
		if (range) return range;
	}
	return null;
}

async function db_reserve(
	ctx: MutationCtx,
	cohort: Cohort,
	source: Doc<"files_move_source_reservations">["source"],
	mode: Doc<"files_move_source_reservations">["mode"],
	userId: Id<"users"> | null,
) {
	const old = await ctx.db
		.query("files_move_source_reservations")
		.withIndex("by_source", (q) => q.eq("source.kind", source.kind).eq("source.id", source.id))
		.unique();
	if (old && old.cohortId !== cohort._id)
		return Result({ _nay: { name: "move_busy", message: "A pending input is being moved." } });
	if (!old)
		await ctx.db.insert("files_move_source_reservations", {
			cohortId: cohort._id,
			source,
			mode,
			userId,
			generation: 1,
		});
	else if ((mode === "children" || mode === "subtree") && old.mode === "placement")
		await ctx.db.patch("files_move_source_reservations", old._id, { mode });
	return Result({ _yay: null });
}

async function db_add_saved_folder(ctx: MutationCtx, cohortId: Id<"files_move_cohorts">, nodeId: Id<"files_nodes">) {
	const physical = await ctx.db
		.query("files_move_work_ranges")
		.withIndex("by_cohort_key", (q) => q.eq("cohortId", cohortId).eq("key", `saved-children:${nodeId}`))
		.unique();
	if (physical?.status === "complete") return;
	await db_add_range(ctx, cohortId, {
		key: `saved-folders:${nodeId}`,
		kind: "owner_saved_folders",
		range: { kind: "node", nodeId },
		phase: "frontier",
	});
}

async function db_collect_saved_folders(ctx: MutationCtx, cohort: Cohort) {
	const range = await db_next_range(ctx, cohort._id, "frontier");
	if (!range) return null;
	if (range.kind !== "owner_saved_folders" || range.range.kind !== "node")
		throw should_never_happen("Unexpected saved folder work", { rangeId: range._id });
	const parentId = range.range.nodeId;
	const held = await db_reserve(ctx, cohort, { kind: "saved", id: parentId }, "children", null);
	if (held._nay) return held;
	const cursor = range.cursor
		? (JSON.parse(range.cursor) as { source: "before" | "normal"; page: string | null })
		: { source: "before" as const, page: null as string | null };
	let done = false;
	let paged = false;
	let processedCount = range.processedCount;
	// Close each folder before its child pages. Files need no extra hold here.
	while (!done) {
		if (cursor.page === null) {
			const first =
				cursor.source === "before"
					? await ctx.db
							.query("files_saved_places")
							.withIndex("by_view_parent_archive_kind_name", (q) =>
								q
									.eq("cohortId", cohort._id)
									.eq("view", "before")
									.eq("parentId", parentId)
									.eq("archiveOperationId", null)
									.eq("kind", "folder"),
							)
							.first()
					: await ctx.db
							.query("files_nodes")
							.withIndex("by_organization_workspace_parent_archiveOperation_kind_name", (q) =>
								q
									.eq("organizationId", cohort.organizationId)
									.eq("workspaceId", cohort.workspaceId)
									.eq("moveCohortId", undefined)
									.eq("parentId", parentId)
									.eq("archiveOperationId", null)
									.eq("kind", "folder"),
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
		const page = await ctx.runQuery(internal.files_move_pages.owner_saved_folders, {
			organizationId: cohort.organizationId,
			workspaceId: cohort.workspaceId,
			cohortId: cohort._id,
			source: cursor.source,
			parentId,
			cursor: cursor.page,
		});
		paged = true;
		for (const folder of page.page) {
			const nodeId = "nodeId" in folder ? folder.nodeId : folder._id;
			const reserved = await db_reserve(ctx, cohort, { kind: "saved", id: nodeId }, "children", null);
			if (reserved._nay) return reserved;
			await db_add_saved_folder(ctx, cohort._id, nodeId);
		}
		processedCount += page.page.length;
		done = cursor.source === "normal" && page.isDone;
		if (cursor.source === "before" && page.isDone) {
			cursor.source = "normal";
			cursor.page = null;
		} else cursor.page = page.continueCursor;
		break;
	}
	await ctx.db.patch("files_move_work_ranges", range._id, {
		cursor: JSON.stringify(cursor),
		status: "running",
		processedCount,
	});
	if (done) await db_complete_range(ctx, range);
	return Result({ _yay: { done: false, paged, parentPage: false } });
}

async function db_add_owner(ctx: MutationCtx, cohort: Cohort, userId: Id<"users">, target: files_PendingTarget) {
	const old = await ctx.db
		.query("files_move_owner_work")
		.withIndex("by_cohort_owner_target", (q) =>
			q.eq("cohortId", cohort._id).eq("userId", userId).eq("target.kind", target.kind).eq("target.id", target.id),
		)
		.unique();
	if (old) return Result({ _yay: old._id });
	const proposal = await ctx.db
		.query("files_pending_updates")
		.withIndex("by_user_target", (q) =>
			q.eq("userId", userId).eq("target.kind", target.kind).eq("target.id", target.id),
		)
		.unique();
	const node =
		target.kind === "saved"
			? await ctx.db.get("files_nodes", target.id)
			: await ctx.db.get("files_pending_nodes", target.id);
	// No list shows a draft of a removed upload. Leave it to the failed upload worker, which waits for this Move.
	if (!node && target.kind === "saved" && (await files_tree_db_is_removed_upload(ctx, cohort, target.id)))
		return Result({ _yay: null });
	if (
		!node ||
		node.organizationId !== cohort.organizationId ||
		node.workspaceId !== cohort.workspaceId ||
		(proposal && (proposal.organizationId !== cohort.organizationId || proposal.workspaceId !== cohort.workspaceId))
	)
		return Result({ _nay: { name: "move_changed", message: "A pending input is no longer available." } });
	const privateNode = target.kind === "private" ? (node as Doc<"files_pending_nodes">) : null;
	if (privateNode && privateNode.userId !== userId)
		return Result({ _nay: { name: "move_changed", message: "A private input changed owner." } });
	const reserved = await db_reserve(
		ctx,
		cohort,
		target,
		node.kind === "folder" ? (target.kind === "saved" ? "children" : "subtree") : "placement",
		target.kind === "private" ? userId : null,
	);
	if (reserved._nay) return reserved;
	// Owner-only saved roots have no physical child walk to close deeper folders.
	if (target.kind === "saved" && node.kind === "folder") await db_add_saved_folder(ctx, cohort._id, target.id);
	if (proposal) {
		const held = await db_reserve(ctx, cohort, { kind: "proposal", id: proposal._id }, "proposal", userId);
		if (held._nay) return held;
	}
	const record =
		target.kind === "saved"
			? await ctx.db
					.query("files_move_cohort_nodes")
					.withIndex("by_cohort_node", (q) => q.eq("cohortId", cohort._id).eq("nodeId", target.id))
					.unique()
			: null;
	const last = await ctx.db
		.query("files_move_owner_work")
		.withIndex("by_cohort_order", (q) => q.eq("cohortId", cohort._id))
		.order("desc")
		.first();
	const id = await ctx.db.insert("files_move_owner_work", {
		cohortId: cohort._id,
		userId,
		target,
		order: (last?.order ?? -1) + 1,
		pendingUpdateId: proposal?._id ?? null,
		reviewedRevision: proposal?.revision ?? null,
		privateVersion: privateNode
			? { creationGeneration: privateNode.creationGeneration, structuralRevision: privateNode.structuralRevision }
			: null,
		nodeRecordId: record?._id ?? null,
		beforeHideId: null,
		afterHideId: null,
		beforePlaceId: null,
		afterPlaceId: null,
		status: "queued",
		dependencyCursor: null,
		fieldCursor: null,
		generation: 1,
		validatedEpoch: null,
	});
	await db_add_range(ctx, cohort._id, {
		key: `owner-stage:${id}`,
		kind: "places",
		range: { kind: "owner", userId, target },
		phase: "stage",
		ownerWorkId: id,
	});
	return Result({ _yay: id });
}

async function db_add_parent(
	ctx: MutationCtx,
	cohortId: Id<"files_move_cohorts">,
	userId: Id<"users">,
	parent: Exclude<files_PendingParent, { kind: "root" }>,
) {
	await db_add_range(ctx, cohortId, {
		key: `owner-parent:${userId}:${parent.kind}:${parent.id}`,
		kind: "pending_children",
		range: { kind: "parent", userId, parent },
		phase: "collect",
	});
}

async function db_owner_page<TableInfo extends GenericTableInfo>(
	query: () => OrderedQuery<TableInfo>,
	cursor: string | null,
	readPage: () => Promise<PaginationResult<TableInfo["document"]>>,
	options: { smallDocs?: boolean } = {},
) {
	if (cursor === null) {
		if (options.smallDocs) {
			// Only docs with small fields opt in. The extra doc proves the whole range fits.
			const page = await query().take(PAGE_SIZE + 1);
			if (page.length === 0) return null;
			if (page.length <= PAGE_SIZE)
				return { page, isDone: true, continueCursor: null, paged: false, parentPage: false };
		} else if (!(await query().first())) return null;
	}
	// The child owns the page journal; its reads still use the parent's transaction budget.
	return {
		...(await readPage()),
		paged: true,
		parentPage: false,
	};
}

/**
 * Collection ends before staging changes any normal owner range. Root pins access and headers.
 */
export async function files_move_owner_work_db_collect_node(
	ctx: MutationCtx,
	args: Args & { nodeRecordId: Id<"files_move_cohort_nodes">; cursor: string | null },
	limitFactor: 4 | 16 = 16,
) {
	const checked = await db_get_cohort(ctx, args, "owners_collect");
	if (checked._nay) return checked;
	const cohort = checked._yay;
	const frontier = await db_collect_saved_folders(ctx, cohort);
	if (frontier?._nay) return frontier;
	if (frontier?._yay) return Result({ _yay: { ...frontier._yay, cursor: args.cursor } });
	const record = await ctx.db.get("files_move_cohort_nodes", args.nodeRecordId);
	if (record?.cohortId !== cohort._id)
		return Result({ _nay: { name: "stopped", message: "This saved input changed." } });
	// Remaining anchors keep their placement. Changed sources still discover affected owners.
	if (record.role === "anchor") return Result({ _yay: { cursor: null, done: true, paged: false, parentPage: false } });
	const range = await db_add_range(ctx, cohort._id, {
		key: `source-owners:${record._id}`,
		kind: "source_owners",
		range: { kind: "node", nodeId: record.nodeId },
		phase: "collect",
		nodeRecordId: record._id,
	});
	if (range.status === "complete")
		return Result({ _yay: { cursor: range.cursor, done: true, paged: false, parentPage: false } });
	if (range.cursor !== args.cursor)
		return Result({ _nay: { name: "stopped", message: "This owner page already changed." } });
	const cursor = args.cursor
		? (JSON.parse(args.cursor) as { phase: number; page: string | null })
		: { phase: 0, page: null };
	const before = record.beforePlaceId ? await ctx.db.get("files_saved_places", record.beforePlaceId) : null;
	const after = record.afterPlaceId ? await ctx.db.get("files_saved_places", record.afterPlaceId) : null;
	let paginated = false;
	// Complete small ranges may join. A native page still ends this unit.
	for (let joined = 0; cursor.phase < 9; joined++) {
		if (joined > 0 && !(await files_pending_overlay_db_can_join_step(ctx, limitFactor))) break;
		let isDone = true;
		let continueCursor: string | null = null;
		if (cursor.phase === 0) {
			const page: Awaited<ReturnType<typeof db_owner_page<DataModel["files_pending_updates"]>>> = await db_owner_page(
				() =>
					ctx.db
						.query("files_pending_updates")
						.withIndex("by_target", (q) => q.eq("target.kind", "saved").eq("target.id", record.nodeId)),
				cursor.page,
				(): Promise<PaginationResult<Doc<"files_pending_updates">>> =>
					ctx.runQuery(internal.files_move_pages.owner_proposals, { nodeId: record.nodeId, cursor: cursor.page }),
			);
			for (const row of page?.page ?? []) {
				const added = await db_add_owner(ctx, cohort, row.userId, row.target);
				if (added._nay) return added;
			}
			if (page) {
				({ isDone, continueCursor } = page);
				paginated = page.paged;
			}
		} else if (cursor.phase === 1) {
			const page: Awaited<ReturnType<typeof db_owner_page<DataModel["files_pending_hides"]>>> = await db_owner_page(
				() =>
					ctx.db.query("files_pending_hides").withIndex("by_savedNode_user", (q) => q.eq("savedNodeId", record.nodeId)),
				cursor.page,
				(): Promise<PaginationResult<Doc<"files_pending_hides">>> =>
					ctx.runQuery(internal.files_move_pages.owner_hides, { nodeId: record.nodeId, cursor: cursor.page }),
			);
			for (const row of page?.page ?? []) {
				const added = await db_add_owner(ctx, cohort, row.userId, { kind: "saved", id: record.nodeId });
				if (added._nay) return added;
			}
			if (page) {
				({ isDone, continueCursor } = page);
				paginated = page.paged;
			}
		} else if (cursor.phase === 2) {
			const page: Awaited<ReturnType<typeof db_owner_page<DataModel["files_pending_places"]>>> = await db_owner_page(
				() =>
					ctx.db
						.query("files_pending_places")
						.withIndex("by_target_user", (q) => q.eq("target.kind", "saved").eq("target.id", record.nodeId)),
				cursor.page,
				(): Promise<PaginationResult<Doc<"files_pending_places">>> =>
					ctx.runQuery(internal.files_move_pages.owner_places, { nodeId: record.nodeId, cursor: cursor.page }),
			);
			for (const row of page?.page ?? []) {
				const added = await db_add_owner(ctx, cohort, row.userId, row.target);
				if (added._nay) return added;
			}
			if (page) {
				({ isDone, continueCursor } = page);
				paginated = page.paged;
			}
		} else if (cursor.phase === 3 || cursor.phase === 4) {
			const place = cursor.phase === 3 ? before : after;
			if (place) {
				const page: Awaited<ReturnType<typeof db_owner_page<DataModel["files_pending_places"]>>> = await db_owner_page(
					() =>
						ctx.db.query("files_pending_places").withIndex("by_org_ws_parent_name", (q) =>
							q
								.eq("organizationId", cohort.organizationId)
								.eq("workspaceId", cohort.workspaceId)
								.eq("moveView.cohortId", undefined)
								.eq("moveView.view", undefined)
								.eq("parent.kind", place.parentId === "root" ? "root" : "saved")
								.eq("parent.id", place.parentId === "root" ? undefined : place.parentId)
								.eq("name", place.name),
						),
					cursor.page,
					(): Promise<PaginationResult<Doc<"files_pending_places">>> =>
						ctx.runQuery(internal.files_move_pages.owner_slot_places, {
							organizationId: cohort.organizationId,
							workspaceId: cohort.workspaceId,
							parentId: place.parentId,
							name: place.name,
							cursor: cursor.page,
						}),
				);
				for (const row of page?.page ?? []) {
					const claimant = await db_add_owner(ctx, cohort, row.userId, row.target);
					if (claimant._nay) return claimant;
					const hidden = await db_add_owner(ctx, cohort, row.userId, { kind: "saved", id: record.nodeId });
					if (hidden._nay) return hidden;
				}
				if (page) {
					({ isDone, continueCursor } = page);
					paginated = page.paged;
				}
			}
		} else if (cursor.phase === 5 && (before ?? after)?.kind === "folder") {
			const page: Awaited<ReturnType<typeof db_owner_page<DataModel["files_pending_nodes"]>>> = await db_owner_page(
				() =>
					ctx.db
						.query("files_pending_nodes")
						.withIndex("by_org_ws_parent_state_name", (q) =>
							q
								.eq("organizationId", cohort.organizationId)
								.eq("workspaceId", cohort.workspaceId)
								.eq("parent.kind", "saved")
								.eq("parent.id", record.nodeId)
								.eq("state", "active"),
						),
				cursor.page,
				(): Promise<PaginationResult<Doc<"files_pending_nodes">>> =>
					ctx.runQuery(internal.files_move_pages.private_children, {
						organizationId: cohort.organizationId,
						workspaceId: cohort.workspaceId,
						parentId: record.nodeId,
						cursor: cursor.page,
					}),
				// Private nodes have one capped name; the other fields are IDs, flags, and numbers.
				{ smallDocs: true },
			);
			for (const row of page?.page ?? []) {
				const added = await db_add_owner(ctx, cohort, row.userId, { kind: "private", id: row._id });
				if (added._nay) return added;
			}
			if (page) {
				({ isDone, continueCursor } = page);
				paginated = page.paged;
			}
		} else if (cursor.phase === 6 && (before ?? after)?.kind === "folder") {
			const page: Awaited<ReturnType<typeof db_owner_page<DataModel["files_pending_updates"]>>> = await db_owner_page(
				() =>
					ctx.db
						.query("files_pending_updates")
						.withIndex("by_pendingMove_destParent", (q) =>
							q.eq("pendingMove.destParent.kind", "saved").eq("pendingMove.destParent.id", record.nodeId),
						),
				cursor.page,
				(): Promise<PaginationResult<Doc<"files_pending_updates">>> =>
					ctx.runQuery(internal.files_move_pages.incoming_moves, { nodeId: record.nodeId, cursor: cursor.page }),
			);
			for (const row of page?.page ?? []) {
				const added = await db_add_owner(ctx, cohort, row.userId, row.target);
				if (added._nay) return added;
			}
			if (page) {
				({ isDone, continueCursor } = page);
				paginated = page.paged;
			}
		} else if (cursor.phase === 7 || cursor.phase === 8) {
			const page: Awaited<ReturnType<typeof db_owner_page<DataModel["files_pending_node_publish_receipts"]>>> =
				await db_owner_page(
					() =>
						ctx.db.query("files_pending_node_publish_receipts").withIndex("by_savedNode", (q) =>
							q
								.eq("savedNodeId", record.nodeId)
								.eq("moveView.cohortId", cursor.phase === 7 ? undefined : cohort._id)
								.eq("moveView.view", cursor.phase === 7 ? undefined : "after"),
						),
					cursor.page,
					(): Promise<PaginationResult<Doc<"files_pending_node_publish_receipts">>> =>
						ctx.runQuery(internal.files_move_pages.publish_receipts, {
							nodeId: record.nodeId,
							cohortId: cursor.phase === 7 ? null : cohort._id,
							cursor: cursor.page,
						}),
				);
			for (const row of page?.page ?? []) {
				const held = await db_reserve(ctx, cohort, { kind: "receipt", id: row._id }, "receipt", row.userId);
				if (held._nay) return held;
				const heldParent = await db_reserve(
					ctx,
					cohort,
					{ kind: "private", id: row.privateNodeId },
					"subtree",
					row.userId,
				);
				if (heldParent._nay) return heldParent;
				await db_add_parent(ctx, cohort._id, row.userId, { kind: "private", id: row.privateNodeId });
			}
			if (page) {
				({ isDone, continueCursor } = page);
				paginated = page.paged;
			}
		}
		cursor.page = isDone ? null : continueCursor;
		if (isDone) cursor.phase++;
		if (paginated) break;
	}
	const next = JSON.stringify(cursor);
	await ctx.db.patch("files_move_work_ranges", range._id, { cursor: next, status: "running" });
	if (cursor.phase === 9) await db_complete_range(ctx, range);
	return Result({ _yay: { cursor: next, done: cursor.phase === 9, paged: paginated, parentPage: false } });
}

export async function files_move_owner_work_db_collect_closure(ctx: MutationCtx, args: Args, limitFactor: 4 | 16 = 16) {
	const checked = await db_get_cohort(ctx, args, "owners_closure");
	if (checked._nay) return checked;
	const cohort = checked._yay;
	const frontier = await db_collect_saved_folders(ctx, cohort);
	if (frontier) return frontier;
	const work = await ctx.db
		.query("files_move_owner_work")
		.withIndex("by_cohort_status_order", (q) => q.eq("cohortId", cohort._id).eq("status", "queued"))
		.first();
	if (work) {
		const node =
			work.target.kind === "saved"
				? await files_saved_placement_db_get_node(ctx.db, work.target.id, { cohortId: cohort._id, view: "before" })
				: await ctx.db.get("files_pending_nodes", work.target.id);
		let parentPage = false;
		if (node?.kind === "folder") {
			await db_add_parent(ctx, cohort._id, work.userId, work.target);
			const place = await ctx.db
				.query("files_pending_places")
				.withIndex("by_target_user", (q) =>
					q
						.eq("target.kind", work.target.kind)
						.eq("target.id", work.target.id)
						.eq("userId", work.userId)
						.eq("moveView.cohortId", undefined)
						.eq("moveView.view", undefined),
				)
				.unique();
			const resolved = await files_pending_overlay_db_resolve_facts(ctx, {
				organizationId: cohort.organizationId,
				workspaceId: cohort.workspaceId,
				userId: work.userId,
				fixedView: { cohortId: cohort._id, view: "before" },
				target: work.target,
				allowPagination: true,
			});
			if (!resolved.facts) return Result({ _yay: { done: false, paged: true, parentPage: true } });
			parentPage = resolved.parentPage;
			const own = resolved.facts.own;
			for (const prefix of new Set([
				place?.ownerTreePath,
				place?.childTreePath,
				own?.entry.path && `${own.entry.path.replace(/\/$/, "")}/`,
			])) {
				if (!prefix?.endsWith("/")) continue;
				await db_add_range(ctx, cohort._id, {
					key: `owner-prefix:${work.userId}:${prefix}`,
					kind: "owner_prefix",
					range: { kind: "prefix", userId: work.userId, prefix },
					phase: "collect",
				});
			}
		}
		await ctx.db.patch("files_move_owner_work", work._id, { status: "planned" });
		return Result({ _yay: { done: false, paged: parentPage, parentPage } });
	}
	// Each probe below uses the same range as its page.
	const private_children = ({ userId, parent }: ParentRange) =>
		ctx.db.query("files_pending_nodes").withIndex("by_organization_workspace_user_parent_state_name", (q) =>
			q
				.eq("organizationId", cohort.organizationId)
				.eq("workspaceId", cohort.workspaceId)
				.eq("userId", userId)
				.eq("parent.kind", parent.kind)
				.eq("parent.id", parent.kind === "root" ? undefined : parent.id)
				.eq("state", "active"),
		);
	const moved_children = ({ userId, parent }: ParentRange) =>
		ctx.db.query("files_pending_updates").withIndex("by_org_ws_user_pendingMove_destParent_destName", (q) =>
			q
				.eq("organizationId", cohort.organizationId)
				.eq("workspaceId", cohort.workspaceId)
				.eq("userId", userId)
				.eq("pendingMove.destParent.kind", parent.kind)
				.eq("pendingMove.destParent.id", parent.kind === "root" ? undefined : parent.id),
		);
	const prefix_places = ({ userId, prefix }: PrefixRange) =>
		ctx.db
			.query("files_pending_places")
			.withIndex("by_org_ws_user_ownerTreePath", (q) =>
				q
					.eq("organizationId", cohort.organizationId)
					.eq("workspaceId", cohort.workspaceId)
					.eq("userId", userId)
					.eq("moveView.cohortId", undefined)
					.eq("moveView.view", undefined)
					.gt("ownerTreePath", prefix)
					.lt("ownerTreePath", path_tree_prefix_upper_bound(prefix)),
			);
	const typed_children = ({ userId, parent }: ParentRange) =>
		ctx.db.query("files_pending_type_entries").withIndex("by_org_ws_user_parent_name", (q) =>
			q
				.eq("organizationId", cohort.organizationId)
				.eq("workspaceId", cohort.workspaceId)
				.eq("userId", userId)
				.eq("moveView.cohortId", undefined)
				.eq("moveView.view", undefined)
				.eq("parent.kind", parent.kind)
				.eq("parent.id", parent.kind === "root" ? undefined : parent.id),
		);
	const prefix_types = ({ userId, prefix }: PrefixRange) =>
		ctx.db
			.query("files_pending_type_entries")
			.withIndex("by_org_ws_user_ownerTreePath", (q) =>
				q
					.eq("organizationId", cohort.organizationId)
					.eq("workspaceId", cohort.workspaceId)
					.eq("userId", userId)
					.eq("moveView.cohortId", undefined)
					.eq("moveView.view", undefined)
					.gt("ownerTreePath", prefix)
					.lt("ownerTreePath", path_tree_prefix_upper_bound(prefix)),
			);
	const parse = (range: Range | null) =>
		range?.cursor ? (JSON.parse(range.cursor) as { phase: number; page: string | null }) : { phase: 0, page: null };
	let range = await db_next_range(ctx, cohort._id, "collect");
	let cursor = parse(range);
	// Complete empty ranges while the next sub-step still fits the shared budget.
	for (let joined = 0; range && cursor.page === null; joined++) {
		if (joined > 0 && !(await files_pending_overlay_db_can_join_step(ctx, limitFactor))) {
			await ctx.db.patch("files_move_work_ranges", range._id, { cursor: JSON.stringify(cursor) });
			return Result({ _yay: { done: false, paged: false, parentPage: false } });
		}
		const r = range.range;
		const first =
			r.kind === "parent"
				? await (
						cursor.phase === 0 ? private_children(r) : cursor.phase === 1 ? moved_children(r) : typed_children(r)
					).first()
				: r.kind === "prefix"
					? await (cursor.phase === 0 ? prefix_places(r) : prefix_types(r)).first()
					: range;
		if (first) break;
		if ((r.kind === "parent" && cursor.phase < 2) || (r.kind === "prefix" && cursor.phase === 0)) {
			cursor.phase++;
			continue;
		}
		cursor.phase++;
		await ctx.db.patch("files_move_work_ranges", range._id, { cursor: JSON.stringify(cursor) });
		await db_complete_range(ctx, range);
		range = await db_next_range(ctx, cohort._id, "collect");
		cursor = parse(range);
	}
	if (!range) return Result({ _yay: { done: true, paged: false, parentPage: false } });
	let isDone: boolean;
	let continueCursor: string | null;
	let paged = true;
	if (range.range.kind === "parent") {
		if (cursor.phase === 0) {
			const parent = range.range;
			const page: Awaited<ReturnType<typeof db_owner_page<DataModel["files_pending_nodes"]>>> = await db_owner_page(
				() => private_children(parent),
				cursor.page,
				(): Promise<PaginationResult<Doc<"files_pending_nodes">>> =>
					ctx.runQuery(internal.files_move_pages.owner_private_children, {
						organizationId: cohort.organizationId,
						workspaceId: cohort.workspaceId,
						userId: parent.userId,
						parent: parent.parent,
						cursor: cursor.page,
					}),
				{ smallDocs: true },
			);
			for (const row of page?.page ?? []) {
				const added = await db_add_owner(ctx, cohort, row.userId, { kind: "private", id: row._id });
				if (added._nay) return added;
			}
			isDone = page?.isDone ?? true;
			continueCursor = page?.continueCursor ?? null;
			paged = page?.paged ?? false;
		} else {
			const page: PaginationResult<Doc<"files_pending_updates"> | Doc<"files_pending_type_entries">> =
				await ctx.runQuery(
					cursor.phase === 1
						? internal.files_move_pages.owner_incoming_moves
						: internal.files_move_pages.owner_typed_children,
					{
						organizationId: cohort.organizationId,
						workspaceId: cohort.workspaceId,
						userId: range.range.userId,
						parent: range.range.parent,
						cursor: cursor.page,
					},
				);
			for (const row of page.page) {
				const added = await db_add_owner(ctx, cohort, row.userId, row.target);
				if (added._nay) return added;
			}
			({ isDone, continueCursor } = page);
		}
		cursor.page = isDone ? null : continueCursor;
		if (isDone) cursor.phase++;
		if (cursor.phase === 3) await db_complete_range(ctx, range);
	} else if (range.range.kind === "prefix") {
		const page: PaginationResult<Doc<"files_pending_places"> | Doc<"files_pending_type_entries">> = await ctx.runQuery(
			cursor.phase === 0 ? internal.files_move_pages.owner_prefix_places : internal.files_move_pages.owner_prefix_types,
			{
				organizationId: cohort.organizationId,
				workspaceId: cohort.workspaceId,
				userId: range.range.userId,
				prefix: range.range.prefix,
				prefixEnd: path_tree_prefix_upper_bound(range.range.prefix),
				cursor: cursor.page,
			},
		);
		for (const row of page.page) {
			const added = await db_add_owner(ctx, cohort, row.userId, row.target);
			if (added._nay) return added;
		}
		cursor.page = page.isDone ? null : page.continueCursor;
		if (page.isDone) cursor.phase++;
		if (cursor.phase === 2) await db_complete_range(ctx, range);
	} else throw should_never_happen("Unexpected owner closure range", { rangeId: range._id });
	await ctx.db.patch("files_move_work_ranges", range._id, { cursor: JSON.stringify(cursor) });
	// New owners must return through the queued-owner check before closure can finish.
	return Result({ _yay: { done: false, paged, parentPage: false } });
}

async function db_stage_pending_scope(
	ctx: MutationCtx,
	cohort: Cohort,
	args: Args & {
		ownerWorkId: Id<"files_move_owner_work">;
		phase: "pending_plain" | "pending_metadata";
	},
) {
	const work = await ctx.db.get("files_move_owner_work", args.ownerWorkId);
	if (work?.cohortId !== cohort._id)
		return Result({ _nay: { name: "stopped", message: "This pending scope changed." } });
	if (!work.pendingUpdateId) return Result({ _yay: { cursor: null, done: true, paged: false, parentPage: false } });
	const proposal = await ctx.db.get("files_pending_updates", work.pendingUpdateId);
	if (
		!proposal ||
		proposal.organizationId !== cohort.organizationId ||
		proposal.workspaceId !== cohort.workspaceId ||
		proposal.userId !== work.userId ||
		proposal.revision !== work.reviewedRevision ||
		proposal.target.kind !== work.target.kind ||
		proposal.target.id !== work.target.id
	)
		return Result({ _nay: { name: "move_changed", message: "Pending changes were revised." } });
	const item = await ctx.db
		.query("files_move_cohort_items")
		.withIndex("by_cohort_proposal", (q) => q.eq("cohortId", cohort._id).eq("pendingUpdateId", proposal._id))
		.unique();
	// The selected content producer already seals these families, including a partial remainder.
	if (item?.contentId) return Result({ _yay: { cursor: null, done: true, paged: false, parentPage: false } });
	const after = { cohortId: cohort._id, view: "after" as const };
	const saved =
		work.target.kind === "saved" ? await files_saved_placement_db_get_node(ctx.db, work.target.id, after) : null;
	// Header staging already finished the resumable path work for this private target.
	const place = !saved && work.afterPlaceId ? await ctx.db.get("files_pending_places", work.afterPlaceId) : null;
	// Hidden targets keep captured scope; owner readers still decide visibility.
	const path = saved?.path ?? (place && !place.isPathless ? place.ownerTreePath.replace(/\/$/, "") : undefined);
	const archiveOperationId = saved?.archiveOperationId ?? undefined;
	const entered = await files_move_reservations_db_enter(ctx, { ...args, mode: "stage" });
	if (entered._nay) return entered;
	const before = { cohortId: cohort._id, view: "before" as const };
	const query = () =>
		args.phase === "pending_plain"
			? ctx.db
					.query("files_pending_plain_text_chunks")
					.withIndex("by_pendingUpdate_chunkIndex", (q) =>
						q.eq("pendingUpdateId", proposal._id).eq("moveView.cohortId", undefined).eq("moveView.view", undefined),
					)
			: ctx.db
					.query("files_pending_metadata_docs")
					.withIndex("by_pendingUpdate_fieldPath", (q) =>
						q.eq("pendingUpdateId", proposal._id).eq("moveView.cohortId", undefined).eq("moveView.view", undefined),
					);
	if (!(await query().first())) return Result({ _yay: { cursor: null, done: true, paged: false, parentPage: false } });
	const page: PaginationResult<Doc<"files_pending_plain_text_chunks"> | Doc<"files_pending_metadata_docs">> =
		args.phase === "pending_plain"
			? await ctx.runQuery(internal.files_move_pages.pending_chunks, {
					pendingUpdateId: proposal._id,
					cursor: null,
				})
			: await ctx.runQuery(internal.files_move_pages.pending_metadata, { pendingUpdateId: proposal._id, cursor: null });
	for (const row of page.page) {
		if (row.sourceKind !== "pending" || row.userId !== work.userId)
			return Result({ _nay: { name: "move_changed", message: "Pending content changed." } });
		// An old doc waits for its drain. The Move tags it like the others but does not copy it.
		const current = row.proposalRevision === files_pending_update_index_revision(proposal);
		if ("fieldPath" in row) {
			const { _id: _id, _creationTime: _time, ...fields } = row;
			await ctx.db.patch("files_pending_metadata_docs", row._id, { moveView: before });
			if (current && (!item || item.afterProposal))
				await ctx.db.insert("files_pending_metadata_docs", {
					...fields,
					moveView: after,
					treePath: saved?.treePath ?? path ?? row.treePath,
					archiveOperationId,
				});
		} else {
			const { _id: _id, _creationTime: _time, ...fields } = row;
			await ctx.db.patch("files_pending_plain_text_chunks", row._id, { moveView: before });
			if (current && (!item || item.afterProposal))
				await ctx.db.insert("files_pending_plain_text_chunks", {
					...fields,
					moveView: after,
					archiveOperationId,
					restrictedScopeNodeId: saved?.restrictedScopeNodeId ?? place?.restrictedScopeNodeId,
				});
		}
	}
	// Tagging removes each row from the untagged range. The next page starts at the front.
	return Result({
		_yay: {
			cursor: null,
			done: page.isDone,
			paged: true,
			parentPage: false,
		},
	});
}

/**
 * Root seals selected content first. Owner scope is sealed here before fields and publication.
 */
export async function files_move_owner_work_db_stage(ctx: MutationCtx, args: Args, limitFactor: 4 | 16 = 16) {
	const checked = await db_get_cohort(ctx, args, "owners_stage");
	if (checked._nay) return checked;
	const range = await db_next_range(ctx, args.cohortId, "stage");
	if (!range) return Result({ _yay: { done: true, paged: false, parentPage: false } });
	if (!range.ownerWorkId) throw should_never_happen("Owner stage range has no owner", { rangeId: range._id });
	const cursor = range.cursor
		? (JSON.parse(range.cursor) as {
				phase: "headers" | "pending_plain" | "pending_metadata" | "lists" | "fields";
				page: string | null;
			})
		: { phase: "headers" as const, page: null };
	let paged = false;
	let parentPage = false;
	let complete = false;
	// Small sub-phases join within the shared budget. A native page ends the step.
	for (let joined = 0; !paged && !complete; joined++) {
		if (joined > 0 && !(await files_pending_overlay_db_can_join_step(ctx, limitFactor))) break;
		if (cursor.phase === "headers") {
			const staged = await files_pending_overlay_db_stage_owner(ctx, { ...args, ownerWorkId: range.ownerWorkId });
			if (staged._nay) return staged;
			// Unfinished facts also need a fresh transaction.
			parentPage = staged._yay.parentPage || "unfinished" in staged._yay;
			paged = parentPage;
			if ("unfinished" in staged._yay) break;
			cursor.phase = "pending_plain";
		} else if (cursor.phase === "pending_plain" || cursor.phase === "pending_metadata") {
			const staged = await db_stage_pending_scope(ctx, checked._yay, {
				...args,
				ownerWorkId: range.ownerWorkId,
				phase: cursor.phase,
			});
			if (staged._nay) return staged;
			paged = staged._yay.paged;
			parentPage = staged._yay.parentPage;
			cursor.page = staged._yay.cursor;
			if (staged._yay.done) cursor.phase = cursor.phase === "pending_plain" ? "pending_metadata" : "lists";
		} else {
			const pageArgs = { ...args, ownerWorkId: range.ownerWorkId, cursor: cursor.page };
			const staged =
				cursor.phase === "lists"
					? await files_pending_overlay_db_stage_owner_lists(ctx, pageArgs)
					: await files_pending_overlay_db_stage_owner_fields(ctx, pageArgs);
			if (staged._nay) return staged;
			paged = staged._yay.paged;
			parentPage = staged._yay.parentPage;
			cursor.page = staged._yay.cursor;
			if (staged._yay.done) {
				if (cursor.phase === "fields") {
					await db_complete_range(ctx, range);
					complete = true;
				} else {
					cursor.phase = "fields";
					cursor.page = null;
				}
			}
		}
	}
	await ctx.db.patch("files_move_work_ranges", range._id, { cursor: JSON.stringify(cursor) });
	// With no native page, the same check as the next step can end the phase now.
	return Result({
		_yay: { done: complete && !paged && !(await db_next_range(ctx, args.cohortId, "stage")), paged, parentPage },
	});
}

async function db_cleanup(ctx: MutationCtx, args: Args, mode: "finish" | "abort") {
	const checked = await db_get_cohort(ctx, args, mode === "finish" ? "finish_owners" : "abort_owners");
	if (checked._nay) return checked;
	const cohort = checked._yay;
	const range = await db_add_range(ctx, cohort._id, {
		key: `owner-${mode}`,
		kind: "finish",
		range: { kind: "cohort" },
		phase: mode,
	});
	if (range.status === "complete") return Result({ _yay: { done: true, paged: false, parentPage: false } });
	const cursor = range.cursor
		? (JSON.parse(range.cursor) as { phase: number; view: "before" | "after"; page: string | null })
		: { phase: 0, view: "before" as const, page: null };
	const keep = mode === "finish" ? "after" : "before";
	let done = false;
	let paginated = false;
	// Empty and small cleanup ranges share a step. Any native page ends the unit.
	while (cursor.phase < 10) {
		if (cursor.phase < 5 || cursor.phase >= 8) {
			// Remove old field joins before removing their places. Promotion keeps native IDs and time.
			// Keep existing phase numbers: saved cleanup cursors may resume after a deploy.
			const table =
				cursor.phase === 8
					? "files_pending_type_entries"
					: cursor.phase === 9
						? "files_pending_overlay_resolve_work"
						: (
								[
									"files_pending_place_fields",
									"files_pending_list_rows",
									"files_pending_hides",
									"files_pending_places",
									"files_pending_review_facts",
								] as const
							)[cursor.phase]!;
			if (table === "files_pending_review_facts") {
				const page: Awaited<ReturnType<typeof db_owner_page<DataModel["files_pending_review_facts"]>>> =
					await db_owner_page(
						() =>
							ctx.db
								.query(table)
								.withIndex("by_cohort_view", (q) => q.eq("cohortId", cohort._id).eq("view", cursor.view)),
						null,
						(): Promise<PaginationResult<Doc<"files_pending_review_facts">>> =>
							ctx.runQuery(internal.files_move_pages.owner_review_facts, {
								cohortId: cohort._id,
								view: cursor.view,
								cursor: null,
							}),
					);
				for (const row of page?.page ?? []) {
					if (cursor.view === keep) await ctx.db.patch(table, row._id, { cohortId: null, view: "normal" });
					else await ctx.db.delete(table, row._id);
				}
				if (page && !page.isDone) return Result({ _yay: { done: false, paged: true, parentPage: false } });
				paginated = page?.paged ?? false;
			} else {
				const page: Awaited<ReturnType<typeof db_owner_page<DataModel[typeof table]>>> = await db_owner_page(
					() =>
						ctx.db
							.query(table)
							.withIndex("by_move_view", (q) => q.eq("moveView.cohortId", cohort._id).eq("moveView.view", cursor.view)),
					null,
					(): Promise<PaginationResult<Doc<typeof table>>> =>
						ctx.runQuery(internal.files_move_pages.owner_cleanup, {
							cohortId: cohort._id,
							family: table,
							view: cursor.view,
							cursor: null,
						}),
				);
				for (const row of page?.page ?? []) {
					if (cursor.view === keep && table !== "files_pending_overlay_resolve_work") {
						await ctx.db.patch(table, row._id as Id<typeof table>, { moveView: undefined });
						if (table === "files_pending_places") {
							const place = row as Doc<"files_pending_places">;
							// Staged copies can predate a saved refresh that has already finished.
							if (place.target.kind === "saved")
								await files_pending_overlay_db_schedule_saved_places(
									ctx,
									{ ...cohort, _id: place.target.id as Id<"files_nodes"> },
									{ fieldsChanged: true },
								);
						}
					} else await ctx.db.delete(table, row._id);
				}
				if ((table === "files_pending_places" || table === "files_pending_type_entries") && page?.page.length) {
					const slot = await ctx.db
						.query("files_move_workspace_slots")
						.withIndex("by_workspace", (q) =>
							q.eq("organizationId", cohort.organizationId).eq("workspaceId", cohort.workspaceId),
						)
						.unique();
					if (slot?.cohortId !== cohort._id) throw should_never_happen("Owner cleanup lost its workspace slot", args);
					await files_saved_placement_db_bump_search_generation(ctx, cohort);
				}
				if (page && !page.isDone) return Result({ _yay: { done: false, paged: true, parentPage: false } });
				paginated = page?.paged ?? false;
			}
			if (cursor.view === "before") cursor.view = "after";
			else {
				cursor.phase++;
				cursor.view = "before";
			}
		} else if (cursor.phase === 5) {
			const page: Awaited<ReturnType<typeof db_owner_page<DataModel["files_move_owner_list_keys"]>>> =
				await db_owner_page(
					() => ctx.db.query("files_move_owner_list_keys").withIndex("by_cohort", (q) => q.eq("cohortId", cohort._id)),
					null,
					(): Promise<PaginationResult<Doc<"files_move_owner_list_keys">>> =>
						ctx.runQuery(internal.files_move_pages.owner_list_keys, { cohortId: cohort._id, cursor: null }),
					// These claims contain only IDs and the all/own/chat list key.
					{ smallDocs: true },
				);
			for (const claim of page?.page ?? []) {
				const chosen = mode === "finish" ? claim.afterKeyId : claim.beforeKeyId;
				const removed = mode === "finish" ? claim.beforeKeyId : claim.afterKeyId;
				if (removed) await ctx.db.delete("files_pending_list_keys", removed);
				if (chosen) await ctx.db.patch("files_pending_list_keys", chosen, { moveView: undefined });
				// A later unrelated draft write can now refresh this normal key.
				await ctx.db.delete("files_move_owner_list_keys", claim._id);
			}
			if (!page || page.isDone) cursor.phase++;
			paginated = page?.paged ?? false;
		} else if (cursor.phase === 6) {
			const pending =
				mode === "abort"
					? ((await db_next_range(ctx, cohort._id, "frontier")) ??
						(await db_next_range(ctx, cohort._id, "collect")) ??
						(await db_next_range(ctx, cohort._id, "stage")))
					: null;
			if (pending) {
				await db_complete_range(ctx, pending);
				break;
			} else cursor.phase++;
		} else {
			const page: Awaited<ReturnType<typeof db_owner_page<DataModel["files_move_owner_work"]>>> = await db_owner_page(
				() => ctx.db.query("files_move_owner_work").withIndex("by_cohort_order", (q) => q.eq("cohortId", cohort._id)),
				cursor.page,
				(): Promise<PaginationResult<Doc<"files_move_owner_work">>> =>
					ctx.runQuery(internal.files_move_pages.owner_work, { cohortId: cohort._id, cursor: cursor.page }),
			);
			for (const work of page?.page ?? [])
				await ctx.db.patch("files_move_owner_work", work._id, { status: "materialized" });
			paginated = page?.paged ?? false;
			cursor.page = page?.continueCursor ?? null;
			// A native page ends this step; typed docs and resolver work still need cleanup.
			if (!page || page.isDone) {
				cursor.phase++;
				cursor.page = null;
			}
		}
		if (paginated) break;
	}
	if (cursor.phase === 10) {
		await db_complete_range(ctx, range);
		done = true;
	}
	await ctx.db.patch("files_move_work_ranges", range._id, { cursor: JSON.stringify(cursor) });
	return Result({ _yay: { done, paged: paginated, parentPage: false } });
}

export async function files_move_owner_work_db_finish(ctx: MutationCtx, args: Args) {
	return await db_cleanup(ctx, args, "finish");
}

export async function files_move_owner_work_db_abort(ctx: MutationCtx, args: Args) {
	return await db_cleanup(ctx, args, "abort");
}

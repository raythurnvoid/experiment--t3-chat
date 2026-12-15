// Give the items inside a newly scoped folder the access area of their parent. Live items also get
// its path. Items in Trash follow their folder too, but keep their delete-time path. The request
// changes the folder itself, then starts an op here. The first step runs in the same mutation, so a
// small folder is done at once. Later steps run in `advance` in files_subtree_ops.ts. The archive job
// also calls `files_nodes_db_rebuild_node` for each child it restores.
//
// Keep the imports of this module small. On a cold call Convex loads every file that this module imports,
// even the unused ones. The sharing doors start ops here, so this module must not import files_nodes.ts or
// files_subtree_ops.ts. Every module that imports this one already loads access_control.ts.

import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { access_control_db_resolve_trash_entry_area } from "./access_control.ts";
import { activities_db_start } from "./activities_db.ts";
import { files_media_validation_db_advance_version } from "./files_media_validation.ts";
import { files_path_depth } from "./files_nodes_create_db.ts";
import { files_share_links_db_delete_for_node } from "./files_share_links_db.ts";
import {
	files_subtree_ops_RECOVER_AFTER_MS,
	files_subtree_ops_db_delete,
	files_subtree_ops_db_enqueue_nodes,
	files_subtree_ops_db_first_node,
	files_subtree_ops_db_insert,
	files_subtree_ops_db_is_near_limits,
	files_subtree_ops_db_next_children,
	files_subtree_ops_db_pause_for_move,
	files_subtree_ops_db_require_walk,
	files_subtree_ops_db_save_page,
	files_subtree_ops_db_schedule_step,
} from "./files_subtree_ops_db.ts";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import { files_pending_overlay_db_follow_saved_scope } from "../server/files-pending-overlay.ts";
import {
	files_trash_entries_db_set_area,
	files_trash_entries_db_set_node_area,
} from "../server/files-trash-entries.ts";
import { path_join } from "../server/server-utils.ts";
import { files_derive_tree_path_for_file_node } from "../shared/files.ts";

/**
 * A step ends after it writes this many nodes, like the archive job.
 */
export const files_subtree_ops_STEP_MAX_NODES = 75;

/**
 * Give a child the path and restricted scope that its live parent implies. Its saved chunks and
 * metadata docs follow in this mutation when there are few, else in a saved scope job
 * (`files_pending_overlay_db_follow_saved_scope`). A restrict or restore job calls this for each child
 * after the parent is right, and checks the transaction limits between children. Returns whether it
 * wrote anything. The caller advances the media validation version once after its writes.
 *
 * A stopped restore also gives each branch left in Trash its own delete id.
 *
 * It does not check the path limit. A restore gives an item of its own delete that stays in Trash the
 * path of its folder, even when that path is a few characters over the limit. Its own restore uses its
 * first Archive allowance, or the normal limit when it is absent.
 *
 * With `keepPath`, only the scope changes. The scope job passes it for an item in Trash: the Trash
 * list shows the delete-time path, and a plugin's folder choice matches Trash items by that path.
 */
export async function files_nodes_db_rebuild_node(
	ctx: MutationCtx,
	args: { node: Doc<"files_nodes">; parent: Doc<"files_nodes">; keepPath: boolean; archiveOperationId?: string },
) {
	const { node, parent } = args;
	const path = args.keepPath ? node.path : path_join(parent.path, node.name);
	// A boundary, live or former, points at its parent's area.
	const isBoundary = node.isRestrictedScopeRoot || node.parentScopeNodeId !== undefined;
	const isExtendedRoot = node.parentExtendedScopeNodeId !== undefined;
	const restrictedScopeNodeId = node.restrictedScopeNodeId === node._id ? node._id : parent.restrictedScopeNodeId;
	const fields = {
		...(args.archiveOperationId ? { archiveOperationId: args.archiveOperationId } : {}),
		path,
		treePath: files_derive_tree_path_for_file_node(path, node.kind),
		pathDepth: files_path_depth(path),
		// A child that is its own restricted folder keeps its scope.
		restrictedScopeNodeId,
		...(isBoundary ? { parentScopeNodeId: parent.restrictedScopeNodeId } : {}),
		// A restricted root starts with no added people from above. An extended root keeps its own and
		// links to its parent's chain. Any other child takes its parent's chain.
		extendedScopeNodeId:
			restrictedScopeNodeId === node._id ? null : isExtendedRoot ? node._id : parent.extendedScopeNodeId,
		...(isExtendedRoot ? { parentExtendedScopeNodeId: parent.extendedScopeNodeId } : {}),
		// A public file stays public only in its own area.
		isPublic: node.restrictedScopeNodeId === restrictedScopeNodeId ? node.isPublic : undefined,
	};
	if (
		!args.archiveOperationId &&
		node.path === fields.path &&
		node.treePath === fields.treePath &&
		node.pathDepth === fields.pathDepth &&
		node.restrictedScopeNodeId === fields.restrictedScopeNodeId &&
		(!isBoundary || node.parentScopeNodeId === parent.restrictedScopeNodeId) &&
		node.extendedScopeNodeId === fields.extendedScopeNodeId &&
		(!isExtendedRoot || node.parentExtendedScopeNodeId === parent.extendedScopeNodeId) &&
		node.isPublic === fields.isPublic
	) {
		return false;
	}

	// A new scope ends the public link. Rename keeps links. Move cohorts remove reparented links
	// before publication. Scope repair also uses this helper.
	if (node.restrictedScopeNodeId !== fields.restrictedScopeNodeId) {
		await files_share_links_db_delete_for_node(ctx, {
			organizationId: node.organizationId,
			workspaceId: node.workspaceId,
			nodeId: node._id,
		});
	}

	await ctx.db.patch("files_nodes", node._id, fields);
	// A new delete id changes the saved chunks too.
	if (args.archiveOperationId) await files_pending_overlay_db_follow_saved_scope(ctx, node);
	else if (node.path !== path || node.restrictedScopeNodeId !== fields.restrictedScopeNodeId)
		await files_pending_overlay_db_follow_saved_scope(ctx, node, { metadataOnly: true });
	return true;
}

/**
 * Move the Trash entries of each root that stopped being restricted to the area the root is in now.
 * Returns false when the budget ended first. The next step goes on.
 *
 * The walk already moved the entries of the Trash items it reached. This moves the rest: Trash items
 * whose folder a Move took out of the root, when the Move's own scope job has not reached them yet.
 * They still point at the root, and access follows that pointer through the root to its live area
 * (`access_control_db_resolve_live_restricted_scope`).
 * Run it after the walk: then no live item inside still points at the root, so a later delete gets the
 * new area itself.
 */
async function db_set_trash_entries_area(
	ctx: MutationCtx,
	args: { op: Doc<"files_subtree_ops">; budget: { nodes: number } },
) {
	const { op, budget } = args;

	for (const nodeId of op.rootNodeIds) {
		const root = await ctx.db.get("files_nodes", nodeId);
		// Only a root that stopped being restricted has entries to move. A root that was never restricted,
		// or is restricted again, keeps them: it is an area.
		if (!root || root.isRestrictedScopeRoot || root.parentScopeNodeId === undefined) continue;

		const moved = await files_trash_entries_db_set_area(ctx, {
			organizationId: op.organizationId,
			workspaceId: op.workspaceId,
			from: root._id,
			to: await access_control_db_resolve_trash_entry_area(ctx, root),
			limit: budget.nodes,
		});
		budget.nodes -= moved;
		if (budget.nodes <= 0) return false;
	}
	return true;
}

/**
 * Rewrite the path and scope of each child in the op's queue from its parent. The request already
 * changed the roots. When the queue is empty, a pass ended. Walk again from the roots, until a pass
 * writes nothing. A scope op then moves the Trash entries of an opened folder that the walk did not
 * reach (`db_set_trash_entries_area`).
 *
 * An item in Trash follows its folder, like in Dropbox and Google Drive. So the walk reads Trash
 * children too, and goes into folders in Trash. A person who cannot open a folder then cannot open
 * its Trash items either. The cost grows with the folder's Trash items as well as its live ones.
 */
export async function files_subtree_ops_db_rebuild_walk(args: {
	ctx: MutationCtx;
	op: Doc<"files_subtree_ops">;
	budget: { nodes: number; hasPaginated: boolean };
}) {
	const { ctx, op, budget } = args;

	const walk = await files_subtree_ops_db_require_walk(ctx, op._id);
	let passWrote = walk.passWrote;
	let isWritten = false;
	let count = 0;
	let isDone = false;

	while (budget.nodes > 0 && !(count > 0 && (await files_subtree_ops_db_is_near_limits(ctx)))) {
		const row = await files_subtree_ops_db_first_node(ctx, op._id);
		// A child that got a name before the cursor during a pass was missed, so only a pass that
		// wrote nothing ends the walk.
		if (!row) {
			if (!passWrote) {
				if (op.kind === "scope" && !(await db_set_trash_entries_area(ctx, { op, budget }))) break;
				isDone = true;
				break;
			}
			passWrote = false;
			await files_subtree_ops_db_enqueue_nodes(ctx, {
				opId: op._id,
				nodes: op.rootNodeIds.map((nodeId) => ({ nodeId, nodeDone: true })),
			});
			continue;
		}
		// Count the row too. A step that only clears empty or deleted folders must still stop near the
		// limits.
		count += 1;

		const folder = await ctx.db.get("files_nodes", row.nodeId);
		if (!folder) {
			await ctx.db.delete("files_subtree_op_nodes", row._id);
			continue;
		}

		const next = await files_subtree_ops_db_next_children(ctx, { row, folder, childrenOf: "all", budget });
		if (!next) break;
		const folderIds = [];
		let pending: Array<Id<"files_nodes">> = [];
		for (const [index, child] of next.children.entries()) {
			// A file with many side docs writes a lot, so a full step can end inside the page. The children
			// it did not reach wait in `pending` for the next step.
			if (index > 0 && (budget.nodes <= 0 || (await files_subtree_ops_db_is_near_limits(ctx)))) {
				pending = next.children.slice(index).map((pendingChild) => pendingChild._id);
				break;
			}
			count += 1;

			const isInTrash = child.archiveOperationId !== null;

			// Count only the items the step writes. A later pass reads items that are already right, and
			// they cost only a read.
			if (await files_nodes_db_rebuild_node(ctx, { node: child, parent: folder, keepPath: isInTrash })) {
				budget.nodes -= 1;
				passWrote = true;
				isWritten = true;

				// A Trash item lists in the Trash of its area. Read it again, so its entry gets the new area.
				if (isInTrash) {
					const writtenChild = (await ctx.db.get("files_nodes", child._id))!;
					await files_trash_entries_db_set_node_area(ctx, {
						nodeId: child._id,
						area: await access_control_db_resolve_trash_entry_area(ctx, writtenChild),
					});
				}
			}
			// A scope change stops at a restricted folder: the scopes inside it depend only on that folder.
			// The rebuild above still gives the folder its new parent scope.
			if (child.kind === "folder" && !(op.kind === "scope" && child.isRestrictedScopeRoot)) {
				folderIds.push(child._id);
			}
		}
		await files_subtree_ops_db_save_page(ctx, {
			row,
			cursor: next.cursor,
			isDone: next.isDone,
			pending,
			folderIds,
			isRowFirst: false,
		});
	}

	if (passWrote !== walk.passWrote) {
		await ctx.db.patch("files_subtree_op_walks", walk._id, { passWrote });
	}
	if (isWritten) {
		await files_media_validation_db_advance_version(ctx, op);
	}
	return isDone;
}

/**
 * Start the scope walk after the request changed the roots' scope fields. A caller with no budget
 * left defers the first walk to a step. Return null when the walk finished in this request.
 */
export async function files_subtree_ops_db_start_rebuild(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		userId: Id<"users">;
		/**
		 * Null when the caller has no membership doc: a plugin door, or a Move cleanup. The hidden scope
		 * Activity then carries no membership.
		 */
		membership: Doc<"organizations_workspaces_users"> | null;
		/**
		 * The roots as the request left them.
		 */
		roots: Array<Doc<"files_nodes">>;
		budget: { nodes: number; hasPaginated: boolean };
		deferWalk?: boolean;
		now: number;
	},
) {
	const folders = args.roots.filter((root) => root.kind === "folder");
	if (folders.length === 0) {
		return null;
	}

	const opId = await files_subtree_ops_db_insert(ctx, {
		op: {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			userId: args.userId,
			status: "running",
			blockedByOpId: null,
			rootNodeIds: folders.map((root) => root._id),
			treePaths: folders.map((root) => root.treePath),
			kind: "scope",
		},
		now: args.now,
	});
	// Each root remembers its newest scope op. Only that op's end may stop it being a boundary.
	for (const root of folders) await ctx.db.patch("files_nodes", root._id, { scopeOpId: opId });
	await files_subtree_ops_db_enqueue_nodes(ctx, {
		opId,
		nodes: folders.map((root) => ({ nodeId: root._id, nodeDone: true })),
	});

	const op = (await ctx.db.get("files_subtree_ops", opId))!;
	if (
		!args.deferWalk &&
		!(await files_subtree_ops_db_pause_for_move(ctx, op)) &&
		(await files_subtree_ops_db_rebuild_walk({ ctx, op, budget: args.budget }))
	) {
		await files_subtree_ops_db_delete(ctx, { opId, now: args.now });
		return null;
	}

	const activityId = await activities_db_start(ctx, {
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
		userId: args.userId,
		...(args.membership
			? {
					membershipId: args.membership._id,
					membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, args.membership),
				}
			: {}),
		source: { kind: "files_subtree_op", id: opId },
		// Keep names and paths out of the title. The requester may lose access to the items later.
		title: "Restrict files",
		targets: [],
		visibility: "requester",
		// The request that changed the scope owns what people see. Keep this Activity for recovery only.
		feedVisible: false,
		status: "running",
		resultKind: "saved",
		deadlineAt: args.now + files_subtree_ops_RECOVER_AFTER_MS,
		now: args.now,
	});
	await files_subtree_ops_db_schedule_step(ctx, { opId, now: args.now });
	return { opId, activityId };
}

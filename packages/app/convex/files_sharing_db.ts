// Write the public flag on a saved file and both of its Move views.
//
// Keep the imports of this module small. On a cold call Convex loads every file that this module imports,
// even the unused ones. The sharing doors import this module, so it must not import files_nodes.ts,
// files_share_links.ts or files_subtree_ops.ts.

import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { files_subtree_ops_busy_tree_paths } from "./files_subtree_ops_db.ts";
import { Result } from "common/errors-as-values-utils.ts";
import {
	files_move_reservations_db_enter_security,
	files_move_reservations_db_find_blocker,
} from "../server/files-move-reservations.ts";
import { files_saved_placement_db_get_node } from "../server/files-saved-placement.ts";
import { files_share_links_db_check_live_node } from "../server/files-share-links.ts";

/**
 * Write the public flag of one node, also in both Move views when a Move holds it. It runs no checks:
 * the caller checks who may do it, and that the node is a file. `files_sharing_db_set_node_public` below
 * runs the checks first.
 *
 * Off works while a Move holds the file: both Move views change now, so the Move end does not write
 * the old value back.
 */
export async function files_nodes_db_set_public(
	ctx: MutationCtx,
	args: { nodeId: Id<"files_nodes">; public: boolean },
) {
	const node = await files_saved_placement_db_get_node(ctx.db, args.nodeId);
	if (!node) return;
	const fields = { isPublic: args.public ? (true as const) : undefined };
	if (
		node.moveCohortId ||
		(await files_move_reservations_db_find_blocker(ctx.db, { source: { kind: "saved", id: node._id } }))
	)
		files_move_reservations_db_enter_security(ctx, { nodeId: node._id });
	if (node.moveCohortId) {
		for (const view of ["before", "after"] as const) {
			const fixedView = { cohortId: node.moveCohortId, view };
			const place = await ctx.db
				.query("files_saved_places")
				.withIndex("by_cohort_view_node", (q) =>
					q.eq("cohortId", fixedView.cohortId).eq("view", view).eq("nodeId", node._id),
				)
				.unique();
			if (!place) continue;
			await ctx.db.patch("files_saved_places", place._id, fields);
		}
	}
	await ctx.db.patch("files_nodes", args.nodeId, fields);
}

/**
 * Turn the public flag of one file on or off. Public link pages then show the file when it is an image
 * or video inside the linked file. It never opens a file by id. Folders have no flag.
 *
 * The caller already checked "edit" on the file, and "view" for On. The app, the public API and the
 * link door share this. Off only removes access, so it skips the On checks and works while a Move holds
 * the file.
 */
export async function files_sharing_db_set_node_public(
	ctx: MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		node: Doc<"files_nodes">;
		enabled: boolean;
	},
) {
	const { node } = args;
	if (node.kind !== "file") {
		return Result({
			_nay: {
				name: "not_a_file",
				message: "Only files can be public. Make the files inside this folder public instead.",
			},
		});
	}
	// An item in Trash is read-only, and that includes its sharing, like Google Drive.
	if (node.archiveOperationId !== null) {
		return Result({ _nay: { name: "in_trash", message: `"${node.name}" is in Trash. Restore it first.` } });
	}
	// Turning it on or off twice writes nothing.
	if (Boolean(node.isPublic) === args.enabled) {
		return Result({ _yay: { public: args.enabled } });
	}
	if (args.enabled) {
		// The Move decides the area the file lands in, and a file keeps its flag only in its own area.
		if (
			node.moveCohortId ||
			(await files_move_reservations_db_find_blocker(ctx.db, { source: { kind: "saved", id: node._id } }))
		) {
			return Result({
				_nay: { name: "move_busy", message: "This item is being moved. Try again when the Move ends." },
			});
		}
		// A job on a folder above, such as a restrict that has not reached the file yet, may still move it
		// into another area. That would turn the flag off again, so wait for it.
		for await (const op of ctx.db
			.query("files_subtree_ops")
			.withIndex("by_organization_workspace_kind", (q) =>
				q.eq("organizationId", args.organizationId).eq("workspaceId", args.workspaceId),
			)) {
			if (
				files_subtree_ops_busy_tree_paths(op).some(
					(busyPath) => busyPath === node.treePath || (busyPath.endsWith("/") && node.treePath.startsWith(busyPath)),
				)
			) {
				return Result({
					_nay: { name: "not_ready", message: "Wait until the access change of this item or a folder above finishes" },
				});
			}
		}
		const live = await files_share_links_db_check_live_node(ctx, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			node,
		});
		if (live._nay) {
			return live;
		}
	}

	await files_nodes_db_set_public(ctx, { nodeId: node._id, public: args.enabled });
	return Result({ _yay: { public: args.enabled } });
}

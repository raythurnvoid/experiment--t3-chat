// Trash entries (`files_trash_entries`): one doc per item that is in Trash on its own. The Trash list
// of a folder is one index range over them.
//
// An entry is a fact. The step that decides "this item is in Trash on its own" inserts it. The list of
// those steps is the Trash entries principle in `.agents/skills/files-explorer-tree/SKILL.md`.
//
// The overlay flush (`server/files-pending-overlay.ts`) and Move cleanup keep each entry true for its
// own node. The entry goes away when the node leaves Trash or is deleted. Its delete id and space
// follow the node. A node in Trash has one delete id, so it has at most one entry.
//
// An entry lists in the Trash of its parent folder (`parentId`). An item in Trash never changes its
// parent, because a Move walks live children only. The scope job updates the item's space later.
//
// Leaf module: import only `convex/_generated`, `shared/`, `common/` and other leaf modules (see
// `server/files-visible-resolve.ts`).

import type { Doc, Id } from "../convex/_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "../convex/_generated/server.js";

export function files_trash_entries_db_range(
	ctx: QueryCtx,
	scope: { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> },
	target: Doc<"files_nodes">["parentId"] | "all" | { spaceId: Id<"files_nodes"> | null },
) {
	const entries = ctx.db.query("files_trash_entries");
	if (typeof target === "object")
		return entries.withIndex("by_org_ws_space_order_path", (q) =>
			q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId).eq("spaceId", target.spaceId),
		);
	return target === "all"
		? entries.withIndex("by_org_ws_order_path", (q) =>
				q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId),
			)
		: entries.withIndex("by_org_ws_parent_order_path", (q) =>
				q.eq("organizationId", scope.organizationId).eq("workspaceId", scope.workspaceId).eq("parentId", target),
			);
}

/**
 * The sort key of a delete id. Delete ids start with the delete time, so mapping each char to
 * `127 - code` makes ascending order newest delete first. Paths then stay A to Z.
 */
export function files_trash_entries_order(archiveOperationId: string) {
	return Array.from(archiveOperationId, (char) => String.fromCharCode(127 - char.charCodeAt(0))).join("");
}

/**
 * Record that `node` is in Trash on its own, in the Trash of its parent folder. Call it after the
 * stamp, only from the step that decides it. A second call for the same node does nothing.
 */
export async function files_trash_entries_db_insert(ctx: MutationCtx, node: Doc<"files_nodes">) {
	if (node.archiveOperationId === null) return;
	const existing = await ctx.db
		.query("files_trash_entries")
		.withIndex("by_node", (q) => q.eq("nodeId", node._id))
		.unique();
	if (existing) return;
	await ctx.db.insert("files_trash_entries", {
		organizationId: node.organizationId,
		workspaceId: node.workspaceId,
		nodeId: node._id,
		spaceId: node.restrictedScopeNodeId,
		archiveOperationId: node.archiveOperationId,
		parentId: node.parentId,
		order: files_trash_entries_order(node.archiveOperationId),
		// Nodes deleted before `archivedPath` existed keep their path in Trash.
		archivedPath: node.archivedPath ?? node.path,
	});
}

/**
 * Record that `nodeId` is not in Trash on its own: it went to Trash with a folder of the same delete,
 * or joined one.
 */
export async function files_trash_entries_db_delete(ctx: MutationCtx, nodeId: Doc<"files_nodes">["_id"]) {
	const entry = await ctx.db
		.query("files_trash_entries")
		.withIndex("by_node", (q) => q.eq("nodeId", nodeId))
		.unique();
	if (entry) await ctx.db.delete("files_trash_entries", entry._id);
}

/**
 * Keep the entry of one node true after a write. Delete it when the node is gone or no longer in
 * Trash. Follow the node's delete id and space. Never insert: only producers decide that.
 */
export async function files_trash_entries_db_sync(
	ctx: MutationCtx,
	args: { nodeId: Doc<"files_nodes">["_id"]; node: Doc<"files_nodes"> | null },
) {
	const entry = await ctx.db
		.query("files_trash_entries")
		.withIndex("by_node", (q) => q.eq("nodeId", args.nodeId))
		.unique();
	if (!entry) return;
	const { node } = args;
	if (!node || node.archiveOperationId === null) {
		await ctx.db.delete("files_trash_entries", entry._id);
		return;
	}

	if (entry.archiveOperationId !== node.archiveOperationId || entry.spaceId !== node.restrictedScopeNodeId)
		await ctx.db.patch("files_trash_entries", entry._id, {
			spaceId: node.restrictedScopeNodeId,
			archiveOperationId: node.archiveOperationId,
			order: files_trash_entries_order(node.archiveOperationId),
		});
}

/**
 * Keep draft deletes in their saved folder after a Move. Only Move cleanup calls this: a Move is the
 * only write that changes the saved parent of a live item, and a draft delete exists only for a live
 * item.
 *
 * The range has at most one doc per member with a draft on this node.
 */
export async function files_trash_entries_db_sync_draft_parents(
	ctx: MutationCtx,
	args: { nodeId: Doc<"files_nodes">["_id"]; node: Doc<"files_nodes"> | null },
) {
	const { node } = args;
	// A draft delete exists only for a live node. Accept and hard delete settle the draft themselves.
	if (!node || node.archiveOperationId !== null) return;

	const drafts = await ctx.db
		.query("files_pending_updates")
		.withIndex("by_target", (q) => q.eq("target.kind", "saved").eq("target.id", args.nodeId))
		.collect();
	for (const draft of drafts)
		if (draft.pendingArchive && draft.pendingArchive.parentId !== node.parentId)
			await ctx.db.patch("files_pending_updates", draft._id, {
				pendingArchive: { ...draft.pendingArchive, parentId: node.parentId },
			});
}

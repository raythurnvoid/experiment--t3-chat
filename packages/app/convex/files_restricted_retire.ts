/**
 * Temporary (sharing release 3). Operator tools that retire old restricted files: files that are
 * their own restricted root. Release 1 stopped making them. Release 3 moves each one into a new
 * owner-only restricted folder next to it, then ends its own restriction, so its people stay as added
 * people on the same file. The runbook is "Retire old restricted files" in the access-control skill.
 *
 * Only `convex run` with the admin key can call these. They only read. The changes go through the
 * app's own doors, as the owner. Remove this module, its tests and the runbook with the release 3
 * cleanup.
 */

import { v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel.js";
import { internalQuery, type QueryCtx } from "./_generated/server.js";
import { files_normalize_name } from "../shared/files.ts";

/**
 * Rows per page of `check_restricted_files`. A workspace row costs three more reads.
 */
const CHECK_PAGE_SIZE = 100;

/**
 * The tables `check_restricted_files` reads, one per phase. The last phase checks every workspace for
 * running work, so a busy workspace with no file rows left is still found.
 */
const CHECK_PHASES = ["nodes", "places", "workspaces"] as const;

/**
 * Losses the owner may accept for one file. The runbook says what each one means for people.
 */
const loss_kind_validator = v.union(
	v.literal("public_link"),
	v.literal("public_embed"),
	v.literal("workspace_view"),
	v.literal("manager"),
);

/**
 * Why the workspace is busy, or null. Rows can change under a check while a Move or index run, a
 * subtree op or an archive, restore or purge run is active.
 */
async function db_get_busy_reason(
	ctx: QueryCtx,
	args: { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> },
) {
	const { organizationId, workspaceId } = args;

	const slot = await ctx.db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) => q.eq("organizationId", organizationId).eq("workspaceId", workspaceId))
		.unique();
	if (slot?.cohortId) return `a Move (${slot.cohortId})`;
	if (slot !== null && "indexRunId" in slot) return "an index run";

	const op = await ctx.db
		.query("files_subtree_ops")
		.withIndex("by_organization_workspace_kind", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.first();
	if (op) return `a ${op.kind} job`;

	const run = await ctx.db
		.query("files_archive_runs")
		.withIndex("by_organization_workspace_active_kind", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("active", true),
		)
		.first();
	if (run) return `a running ${run.kind}`;

	return null;
}

/**
 * List every file that is still its own restricted root: live, in Trash, tagged with a Move, or a
 * staged Move place. A file counts when its flag is true or its pointer is itself, so a stale flag
 * shows too. The last phase lists every workspace with work running.
 *
 * Zero needs a full walk with no file and no busy workspace, then a second full walk. Call again with
 * the returned cursor until it is null.
 */
export const check_restricted_files = internalQuery({
	args: { cursor: v.union(v.string(), v.null()) },
	returns: v.object({
		differences: v.array(v.string()),
		busyWorkspaceIds: v.array(v.id("organizations_workspaces")),
		cursor: v.union(v.string(), v.null()),
	}),
	handler: async (ctx, args) => {
		const position = args.cursor
			? (JSON.parse(args.cursor) as { phase: number; page: string | null })
			: { phase: 0, page: null };
		const phase = CHECK_PHASES[position.phase]!;
		// An operator audit that no user or agent waits on, so it may read every row of each table.
		const paginationOpts = { cursor: position.page, numItems: CHECK_PAGE_SIZE };
		const differences: string[] = [];
		const busyWorkspaceIds: Array<Id<"organizations_workspaces">> = [];

		let result: { isDone: boolean; continueCursor: string };
		if (phase === "nodes") {
			const nodes = await ctx.db.query("files_nodes").paginate(paginationOpts);
			for (const node of nodes.page) {
				if (node.kind !== "file") continue;
				if (!node.isRestrictedScopeRoot && node.restrictedScopeNodeId !== node._id) continue;

				const state = node.archiveOperationId === null ? "live" : "in Trash";
				const move = node.moveCohortId ? `, Move ${node.moveCohortId}` : "";
				differences.push(
					`restricted file ${node._id} (${state}${move}) in workspace ${node.workspaceId}: flag ${node.isRestrictedScopeRoot}, pointer ${node.restrictedScopeNodeId}`,
				);
			}
			result = nodes;
		} else if (phase === "places") {
			const places = await ctx.db.query("files_saved_places").paginate(paginationOpts);
			for (const place of places.page) {
				if (place.kind !== "file") continue;
				if (!place.isRestrictedScopeRoot && place.restrictedScopeNodeId !== place.nodeId) continue;

				differences.push(
					`restricted file ${place.nodeId} staged in Move ${place.cohortId} (${place.view}) in workspace ${place.workspaceId}: flag ${place.isRestrictedScopeRoot}, pointer ${place.restrictedScopeNodeId}`,
				);
			}
			result = places;
		} else {
			const workspaces = await ctx.db.query("organizations_workspaces").paginate(paginationOpts);
			for (const workspace of workspaces.page) {
				const busy = await db_get_busy_reason(ctx, {
					organizationId: workspace.organizationId,
					workspaceId: workspace._id,
				});
				if (busy) busyWorkspaceIds.push(workspace._id);
			}
			result = workspaces;
		}

		const next = result.isDone
			? { phase: position.phase + 1, page: null }
			: { ...position, page: result.continueCursor };
		return {
			differences,
			busyWorkspaceIds,
			cursor: next.phase < CHECK_PHASES.length ? JSON.stringify(next) : null,
		};
	},
});

/**
 * Check one restricted file and its new folder, before the Move and after `unrestrict_node`. Return
 * each problem as a difference, and each thing the owner may accept losing as a loss. Write nothing.
 *
 * - Before the Move, without `newFolderId`: the file's blockers, losses and people. Nothing is made yet.
 * - Before the Move, with `newFolderId`: also an empty owner-only restricted folder next to the file.
 * - After the Move and `unrestrict_node`: the file sits in the folder, takes its access from it, and
 *   keeps its people as added people. The folder holds only this file.
 *
 * It reads one file, one folder and their small lists, so it costs the same in any folder. A file has
 * few grants: sharing limits the people of one item when they are added.
 */
export const check_restricted_file_retire = internalQuery({
	args: {
		fileId: v.id("files_nodes"),
		newFolderId: v.optional(v.id("files_nodes")),
	},
	returns: v.object({
		differences: v.array(v.string()),
		losses: v.array(v.object({ kind: loss_kind_validator, text: v.string() })),
		people: v.array(v.string()),
		retired: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const differences: string[] = [];
		const losses: Array<{ kind: Infer<typeof loss_kind_validator>; text: string }> = [];

		const file = await ctx.db.get("files_nodes", args.fileId);
		if (!file) return { differences: ["file is missing"], losses, people: [], retired: false };
		const organizationId = ctx.db.normalizeId("organizations", file.organizationId);
		const workspaceId = ctx.db.normalizeId("organizations_workspaces", file.workspaceId);
		if (!organizationId || !workspaceId)
			return { differences: ["file is not in an app workspace"], losses, people: [], retired: false };

		const grantsOf = async (nodeId: Id<"files_nodes">) =>
			await ctx.db
				.query("access_control_permission_grants")
				.withIndex("by_resource_permission", (q) =>
					q
						.eq("organizationId", organizationId)
						.eq("workspaceId", workspaceId)
						.eq("resourceKind", "file")
						.eq("resourceId", nodeId),
				)
				.collect();
		const key_of = (grant: Doc<"access_control_permission_grants">) =>
			`${grant.principalKind}:${grant.userId ?? grant.role ?? grant.serviceAccountId ?? ""}:${grant.permission}`;

		const grants = await grantsOf(file._id);
		const people = grants.map(key_of).sort();
		const flag = file.isRestrictedScopeRoot;
		const pointsAtItself = file.restrictedScopeNodeId === file._id;
		const retired = !flag && !pointsAtItself;

		if (file.kind !== "file") differences.push("not a file");
		// A file in Trash cannot end its restriction (`unrestrict_node` refuses it). Purging it discards
		// every draft of it, and the owner cannot accept that for another person.
		if (file.archiveOperationId !== null) {
			differences.push("file is in Trash: see the runbook case for files in Trash");
			const draft = await ctx.db
				.query("files_pending_updates")
				.withIndex("by_target", (q) => q.eq("target.kind", "saved").eq("target.id", file._id))
				.first();
			if (draft) differences.push(`file in Trash has a draft of user ${draft.userId}: they save or discard it first`);
		}
		// One sign without the other is a damaged row. The access check follows the pointer, so the
		// people who can open the file today are not clear. Repair it on its own first.
		if (flag !== pointsAtItself)
			differences.push(
				`stale restriction: flag ${flag}, pointer ${file.restrictedScopeNodeId}: ask a developer to repair it first`,
			);

		// Before `unrestrict_node`: what it will end. It deletes public links when the access changes,
		// keeps `isPublic` only inside the same area, drops workspace View and lowers Can manage to Can edit.
		if (!retired) {
			const link = await ctx.db
				.query("files_share_links")
				.withIndex("by_organization_workspace_node", (q) =>
					q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("nodeId", file._id),
				)
				.first();
			if (link) losses.push({ kind: "public_link", text: "file has a public link: it stops working" });
			if (file.isPublic)
				losses.push({ kind: "public_embed", text: "file is shown on a public page: that page loses it" });
			if (grants.some((grant) => grant.principalKind === "workspace"))
				losses.push({ kind: "workspace_view", text: "file has workspace View: only the listed people keep access" });
			for (const grant of grants) {
				if (grant.permission === "content.permissions.manage" && grant.principalKind !== "workspace")
					losses.push({ kind: "manager", text: `file has a manager (${key_of(grant)}): they keep Can edit only` });
			}
		}
		for (const grant of grants) {
			if (grant.principalKind === "public")
				differences.push(`file has a public grant (${key_of(grant)}): ask a developer`);
		}

		// The folder: a live restricted folder, named after the file, with no people and no plugin choice.
		// Before the Move it sits next to the file and is empty. After it, it holds only the file. Folder
		// names follow the Files name rules, so `notes.md` gets `notes-private`, then `notes-private-2`
		// when that name is taken.
		if (args.newFolderId) {
			const folder = await ctx.db.get("files_nodes", args.newFolderId);
			const moved = file.parentId === args.newFolderId;
			if (!folder) {
				differences.push("new folder is missing");
			} else {
				if (
					folder.kind !== "folder" ||
					folder.archiveOperationId !== null ||
					folder.moveCohortId ||
					!folder.isRestrictedScopeRoot ||
					folder.restrictedScopeNodeId !== folder._id ||
					folder.organizationId !== organizationId ||
					folder.workspaceId !== workspaceId
				)
					differences.push("new folder is not a live restricted folder in the same workspace");
				if (!moved && folder.parentId !== file.parentId) differences.push("new folder is not next to the file");

				const folderName = files_normalize_name("folder", `${file.name.replace(/\.[^.]*$/, "")}-private`);
				if (folderName._nay) {
					differences.push(`the file name gives no folder name: ${folderName._nay.message}`);
				} else {
					const suffix = folder.name.startsWith(folderName._yay) ? folder.name.slice(folderName._yay.length) : null;
					if (suffix === null || !/^(-[2-9]|-[1-9]\d+)?$/.test(suffix))
						differences.push(`new folder is named ${folder.name}, not ${folderName._yay}`);
				}

				const children = await ctx.db
					.query("files_nodes")
					.withIndex("by_organization_workspace_parent_name", (q) =>
						q
							.eq("organizationId", organizationId)
							.eq("workspaceId", workspaceId)
							.eq("moveCohortId", undefined)
							.eq("parentId", folder._id),
					)
					.take(2);
				const expectedChildren = moved ? [file._id] : [];
				if (
					children.length !== expectedChildren.length ||
					children.some((child, i) => child._id !== expectedChildren[i])
				)
					differences.push(moved ? "new folder holds something other than the file" : "new folder is not empty");

				const folderGrants = (await grantsOf(folder._id)).map(key_of).sort();
				if (folderGrants.length > 0) differences.push(`new folder has people: ${folderGrants.join(", ")}`);
				const folderChoice = await ctx.db
					.query("plugins_file_consents")
					.withIndex("by_rootNode_open", (q) => q.eq("rootNodeId", folder._id).eq("open", true))
					.first();
				if (folderChoice) differences.push("new folder has a plugin choice: end it first");
			}

			// After `unrestrict_node`: the file takes its access from the folder. Its people reach it only
			// through its own added-people root, so both pointers must say so.
			if (retired) {
				if (!moved) differences.push("file is not restricted, but it is not in the new folder");
				if (file.restrictedScopeNodeId !== args.newFolderId)
					differences.push("file does not take its access from the new folder");
				const kept = grants.filter((grant) => grant.principalKind !== "public");
				if (kept.length > 0 && (file.extendedScopeNodeId !== file._id || file.parentExtendedScopeNodeId !== null))
					differences.push("file's people do not reach it: its added-people pointers are wrong");
				if (grants.some((grant) => grant.principalKind === "workspace"))
					differences.push("file still has workspace View");
				for (const grant of grants) {
					if (grant.permission === "content.permissions.manage" && grant.principalKind !== "workspace")
						differences.push(`file still has a manager (${key_of(grant)})`);
				}
			}
		} else if (retired) {
			differences.push("file is not restricted: pass newFolderId to check the result");
		}

		return { differences, losses, people, retired };
	},
});

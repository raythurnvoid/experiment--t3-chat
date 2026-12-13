/**
 * Temporary (sharing release 3). Operator tools that retire old restricted files: files that are
 * their own restricted root. Release 1 stopped making them. Release 3 replaces each one with a copy in
 * a new owner-only restricted folder next to it, and gives the copy the old file's people. The runbook
 * is "Retire old restricted files" in the access-control skill.
 *
 * Only `convex run` with the admin key can call these. Remove this module, its tests and the runbook
 * with the release 3 cleanup.
 */

import { v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel.js";
import { internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { internalMutation } from "./functions.ts";
import { files_archive_runs_db_start_purge } from "./files_archive_runs.ts";
import { files_nodes_db_archive_named_nodes } from "./files_nodes.ts";
import { files_nodes_db_get_content_version } from "./files_nodes_db.ts";
import { convex_error } from "../server/convex-utils.ts";
import { files_saved_placement_db_get_sequence } from "../server/files-saved-placement.ts";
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
	v.literal("comments"),
	v.literal("public_link"),
	v.literal("public_embed"),
	v.literal("plugin_choice"),
	v.literal("workspace_view"),
	v.literal("manager"),
);

type LossKind = Infer<typeof loss_kind_validator>;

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
 * The saved content version of a file as text, and whether edits still wait for the background save.
 * A live edit raises the sequence at once, but the saved file changes only when that save runs, often
 * 30 seconds later. So a Copy made while edits wait can miss them.
 */
async function db_get_content(ctx: QueryCtx, node: Doc<"files_nodes">) {
	const version = await files_nodes_db_get_content_version(ctx, node);
	const sequence = version?.kind === "yjs" ? await files_saved_placement_db_get_sequence(ctx.db, node) : null;
	return {
		version: JSON.stringify(version),
		unsaved: (sequence?.unmaterializedUpdateCount ?? 0) > 0,
	};
}

/**
 * Check one old restricted file, and the new folder and copy when they are given. Return each problem
 * as a difference, and each thing the owner may accept losing as a loss.
 *
 * Three stages, so the operator learns about blockers before writing anything:
 * - Only the old file: its people, its blockers and its content version. Nothing is made yet.
 * - With the new folder: also an empty owner-only restricted folder next to the old file.
 * - With the copy: while the old file is live, the copy has no people yet. Once the old file is in
 *   Trash, the copy must have exactly the old file's people.
 *
 * It reads one file, one folder and their small lists, so it costs the same in any folder. A file has
 * few grants: sharing limits the people of one item when they are added.
 */
async function db_check_retire(
	ctx: QueryCtx,
	args: { oldFileId: Id<"files_nodes">; newFolderId: Id<"files_nodes"> | null; newFileId: Id<"files_nodes"> | null },
) {
	const differences: string[] = [];
	const losses: Array<{ kind: LossKind; text: string }> = [];

	const missing = (difference: string) => ({
		differences: [difference],
		losses,
		people: [],
		oldFile: null,
		scope: null,
		oldContentVersion: null,
		newContentVersion: null,
	});
	const oldFile = await ctx.db.get("files_nodes", args.oldFileId);
	if (!oldFile) return missing("old file is missing");
	const organizationId = ctx.db.normalizeId("organizations", oldFile.organizationId);
	const workspaceId = ctx.db.normalizeId("organizations_workspaces", oldFile.workspaceId);
	if (!organizationId || !workspaceId) return missing("old file is not in an app workspace");
	const scope = { organizationId, workspaceId };

	// The old file: a file that is its own restricted root, not held by a Move. It may be in Trash only
	// after `retire_restricted_file` moved it there, which needs the copy.
	if (oldFile.kind !== "file" || (!oldFile.isRestrictedScopeRoot && oldFile.restrictedScopeNodeId !== oldFile._id))
		differences.push("old file is not a restricted file");
	if (oldFile.archiveOperationId !== null && args.newFileId === null)
		differences.push("old file is in Trash: see the runbook case for files in Trash");
	if (oldFile.moveCohortId) differences.push(`old file is held by Move ${oldFile.moveCohortId}`);
	const busy = await db_get_busy_reason(ctx, scope);
	if (busy) differences.push(`workspace is busy with ${busy}: wait and check again`);

	// Drafts. A purge discards every draft of the old file, so each one is a stop. The owner cannot
	// accept this loss for another person: that person saves or discards the draft first.
	const draft = await ctx.db
		.query("files_pending_updates")
		.withIndex("by_target", (q) => q.eq("target.kind", "saved").eq("target.id", oldFile._id))
		.first();
	if (draft) differences.push(`old file has a draft of user ${draft.userId}: save or discard it first`);
	const draftCopy = await ctx.db
		.query("files_pending_updates")
		.withIndex("by_copiedFrom_target", (q) =>
			q.eq("copiedFrom.target.kind", "saved").eq("copiedFrom.target.id", oldFile._id),
		)
		.first();
	if (draftCopy) differences.push(`a draft of user ${draftCopy.userId} copies the old file: save or discard it first`);
	// A draft of another item that moves over the old file with Replace names the old id. It would not
	// replace the copy. Only the draft holds that claim, so read the drafts that move into the old
	// file's folder. An operator check that no user waits on, so it may read them all.
	//
	// `by_pendingMove_destParent` has no workspace, so its root range would hold the root moves of every
	// workspace. At the root, read each member's own root moves instead. That grows with this
	// workspace's members and their drafts only. A removed member's row stays, so their drafts count too.
	const intoFolder: Array<Doc<"files_pending_updates">> = [];
	if (oldFile.parentId === "root") {
		const memberships = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_workspace_user_active", (q) => q.eq("workspaceId", workspaceId))
			.collect();
		for (const { userId } of memberships) {
			const moves = await ctx.db
				.query("files_pending_updates")
				.withIndex("by_org_ws_user_pendingMove_destParent_destName", (q) =>
					q
						.eq("organizationId", organizationId)
						.eq("workspaceId", workspaceId)
						.eq("userId", userId)
						.eq("pendingMove.destParent.kind", "root")
						.eq("pendingMove.destParent.id", undefined),
				)
				.collect();
			intoFolder.push(...moves);
		}
	} else {
		const parentId = oldFile.parentId;
		intoFolder.push(
			...(await ctx.db
				.query("files_pending_updates")
				.withIndex("by_pendingMove_destParent", (q) =>
					q.eq("pendingMove.destParent.kind", "saved").eq("pendingMove.destParent.id", parentId),
				)
				.collect()),
		);
	}
	const claim = intoFolder.find((proposal) => proposal.pendingMove?.replacesTarget?.id === oldFile._id);
	if (claim) differences.push(`a draft of user ${claim.userId} replaces the old file: save or discard it first`);

	// Things the purge ends. The owner may accept each loss.
	const channel = await ctx.db
		.query("channels")
		.withIndex("by_organization_workspace_fileNode", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("fileNodeId", oldFile._id),
		)
		.first();
	if (channel) losses.push({ kind: "comments", text: "old file has comments: they are deleted with it" });
	const oldLink = await ctx.db
		.query("files_share_links")
		.withIndex("by_organization_workspace_node", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("nodeId", oldFile._id),
		)
		.first();
	if (oldLink) losses.push({ kind: "public_link", text: "old file has a public link: it stops working" });
	if (oldFile.isPublic)
		losses.push({ kind: "public_embed", text: "old file is shown on a public page: that page loses it" });
	const oldChoice = await ctx.db
		.query("plugins_file_consents")
		.withIndex("by_rootNode_open", (q) => q.eq("rootNodeId", oldFile._id).eq("open", true))
		.first();
	if (oldChoice) losses.push({ kind: "plugin_choice", text: "old file has a plugin choice: it ends" });

	// People of the old file, as `kind:id:permission`.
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

	const oldGrants = await grantsOf(oldFile._id);
	const people = oldGrants.map(key_of).sort();
	// The grants the copy must get. A file inside a restricted folder takes only Can view and Can edit
	// from Add people, so workspace View and Can manage cannot move to the copy.
	const expected = new Set<string>();
	for (const grant of oldGrants) {
		const key = key_of(grant);
		if (grant.principalKind === "workspace") {
			losses.push({ kind: "workspace_view", text: "old file has workspace View: only the listed people keep access" });
			continue;
		}
		if (grant.permission === "content.permissions.manage") {
			losses.push({ kind: "manager", text: `old file has a manager (${key}): they keep Can edit only` });
			continue;
		}
		if (grant.principalKind === "public") {
			differences.push(`old file has a public grant (${key}): ask a developer`);
			continue;
		}
		expected.add(key);

		// Add people on the copy refuses a person or account that is gone, so stop before the copy.
		if (grant.principalKind === "user" && grant.userId) {
			const userId = grant.userId;
			const membership = await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_workspace_user_active", (q) =>
					q.eq("workspaceId", workspaceId).eq("userId", userId).eq("active", true),
				)
				.first();
			if (!membership) differences.push(`old file has ${key}, but that user is not an active member`);
		}
		if (grant.principalKind === "service_account" && grant.serviceAccountId) {
			const account = await ctx.db.get("access_control_service_accounts", grant.serviceAccountId);
			if (!account || account.revokedAt !== null || account.workspaceId !== workspaceId)
				differences.push(`old file has ${key}, but that service account is revoked or gone`);
		}
		if (grant.principalKind === "role" && grant.role) {
			const roleId = ctx.db.normalizeId("access_control_roles", grant.role);
			if (roleId && !(await ctx.db.get("access_control_roles", roleId)))
				differences.push(`old file has ${key}, but that role is gone`);
		}
	}

	// The content must be saved before the Copy reads it.
	const oldContent = await db_get_content(ctx, oldFile);
	if (oldContent.unsaved)
		differences.push("old file has edits that wait for the background save: wait and check again");

	// The folder: a live restricted folder next to the old file, named after it, with nobody else in it.
	// Folder names follow the Files name rules, so `notes.md` gets `notes-private`, then `notes-private-2`
	// when that name is taken.
	const newFile = args.newFileId ? await ctx.db.get("files_nodes", args.newFileId) : null;
	if (args.newFileId && !newFile) differences.push("new file is missing");
	const folderId = newFile ? (newFile.parentId === "root" ? null : newFile.parentId) : args.newFolderId;
	if (args.newFolderId && folderId !== args.newFolderId) differences.push("new file is not in the new folder");
	const folder = folderId ? await ctx.db.get("files_nodes", folderId) : null;
	if ((args.newFolderId || newFile) && folder) {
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
		if (folder.parentId !== oldFile.parentId) differences.push("new folder is not next to the old file");

		const folderName = files_normalize_name("folder", `${oldFile.name.replace(/\.[^.]*$/, "")}-private`);
		if (folderName._nay) {
			differences.push(`the old file name gives no folder name: ${folderName._nay.message}`);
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
		const expectedChildren = newFile ? [newFile._id] : [];
		if (children.length !== expectedChildren.length || children.some((child, i) => child._id !== expectedChildren[i]))
			differences.push(newFile ? "new folder holds something other than the copy" : "new folder is not empty");

		const folderGrants = (await grantsOf(folder._id)).map(key_of).sort();
		if (folderGrants.length > 0) differences.push(`new folder has people: ${folderGrants.join(", ")}`);
		const folderChoice = await ctx.db
			.query("plugins_file_consents")
			.withIndex("by_rootNode_open", (q) => q.eq("rootNodeId", folder._id).eq("open", true))
			.first();
		if (folderChoice) differences.push("new folder has a plugin choice: end it first");
	} else if (args.newFolderId || newFile) {
		differences.push("new folder is missing");
	}

	// The copy: a live ordinary file with the old name and type, taking its access from its folder.
	let newContent: Awaited<ReturnType<typeof db_get_content>> | null = null;
	if (newFile) {
		if (newFile.kind !== "file" || newFile.archiveOperationId !== null || newFile.moveCohortId)
			differences.push("new file is not a live file");
		if (newFile.name !== oldFile.name) differences.push(`new file is named ${newFile.name}, not ${oldFile.name}`);
		if (newFile.contentType !== oldFile.contentType)
			differences.push(`new file has type ${newFile.contentType}, not ${oldFile.contentType}`);
		if (newFile.isRestrictedScopeRoot || !folder || newFile.restrictedScopeNodeId !== folder._id)
			differences.push("new file does not take its access from its folder");
		if (newFile.isPublic) differences.push("new file is public");
		const newLink = await ctx.db
			.query("files_share_links")
			.withIndex("by_organization_workspace_node", (q) =>
				q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("nodeId", newFile._id),
			)
			.first();
		if (newLink) differences.push("new file has a public link");
		const newChoice = await ctx.db
			.query("plugins_file_consents")
			.withIndex("by_rootNode_open", (q) => q.eq("rootNodeId", newFile._id).eq("open", true))
			.first();
		if (newChoice) differences.push("new file has a plugin choice: end it first");

		newContent = await db_get_content(ctx, newFile);
		if (newContent.unsaved)
			differences.push("new file has edits that wait for the background save: wait and check again");

		// People. While the old file is live, only the owner may open the copy, so a stop leaves nobody
		// with two files. Once the old file is in Trash, the copy needs exactly its people.
		const newGrants = (await grantsOf(newFile._id)).map(key_of).sort();
		if (oldFile.archiveOperationId === null) {
			if (newGrants.length > 0)
				differences.push(`new file has people before the old file is in Trash: ${newGrants.join(", ")}`);
		} else {
			for (const key of [...expected].sort())
				if (!newGrants.includes(key)) differences.push(`new file is missing ${key}`);
			for (const key of newGrants) if (!expected.has(key)) differences.push(`new file has extra ${key}`);
			// Add people makes the copy its own added-people root. Without that pointer the grants reach nobody.
			if (newGrants.length > 0 && newFile.extendedScopeNodeId !== newFile._id)
				differences.push("new file's people do not reach it: its added-people pointer is not itself");
		}
	}

	return {
		differences,
		losses,
		people,
		oldFile,
		scope,
		oldContentVersion: oldContent.version,
		newContentVersion: newContent?.version ?? null,
	};
}

/**
 * Check one old restricted file before and after it is retired. See `db_check_retire` for the three
 * stages. Write nothing.
 */
export const check_restricted_file_retire = internalQuery({
	args: {
		oldFileId: v.id("files_nodes"),
		newFolderId: v.optional(v.id("files_nodes")),
		newFileId: v.optional(v.id("files_nodes")),
	},
	returns: v.object({
		differences: v.array(v.string()),
		losses: v.array(v.object({ kind: loss_kind_validator, text: v.string() })),
		people: v.array(v.string()),
		oldFileArchived: v.boolean(),
		oldContentVersion: v.union(v.string(), v.null()),
		newContentVersion: v.union(v.string(), v.null()),
	}),
	handler: async (ctx, args) => {
		const result = await db_check_retire(ctx, {
			oldFileId: args.oldFileId,
			newFolderId: args.newFolderId ?? null,
			newFileId: args.newFileId ?? null,
		});
		return {
			differences: result.differences,
			losses: result.losses,
			people: result.people,
			oldFileArchived: result.oldFile?.archiveOperationId != null,
			oldContentVersion: result.oldContentVersion ?? null,
			newContentVersion: result.newContentVersion ?? null,
		};
	},
});

/**
 * Check the old file and its copy again and move the old file to Trash, in one transaction. So no edit,
 * draft, link or new person can slip in between the last check and the move to Trash.
 *
 * The content versions must equal the ones the operator read before the Copy started (old file) and
 * after it ended (copy). Every loss must be one the owner accepted. Otherwise nothing changes and the
 * differences come back. The old file goes to Trash as the workspace owner, through the normal move to
 * Trash, so its saved checks still apply.
 */
export const retire_restricted_file = internalMutation({
	args: {
		oldFileId: v.id("files_nodes"),
		newFileId: v.id("files_nodes"),
		oldContentVersion: v.string(),
		newContentVersion: v.string(),
		acceptLosses: v.array(loss_kind_validator),
	},
	returns: v.object({
		differences: v.array(v.string()),
		runId: v.union(v.id("files_archive_runs"), v.null()),
	}),
	handler: async (ctx: MutationCtx, args) => {
		const result = await db_check_retire(ctx, {
			oldFileId: args.oldFileId,
			newFolderId: null,
			newFileId: args.newFileId,
		});
		const { oldFile, scope } = result;
		if (!oldFile || !scope) return { differences: result.differences, runId: null };

		const differences = [...result.differences];
		if (oldFile.archiveOperationId !== null) differences.push("old file is already in Trash");
		for (const loss of result.losses) {
			if (!args.acceptLosses.includes(loss.kind)) differences.push(`not accepted by the owner: ${loss.text}`);
		}
		if (result.oldContentVersion !== args.oldContentVersion)
			differences.push("old file changed since the check before the Copy: start again");
		if (result.newContentVersion !== args.newContentVersion)
			differences.push("new file changed since the check after the Copy: check it again");
		if (differences.length > 0) return { differences, runId: null };

		const organization = await ctx.db.get("organizations", scope.organizationId);
		const membership = organization
			? await ctx.db
					.query("organizations_workspaces_users")
					.withIndex("by_active_user_organization_workspace", (q) =>
						q
							.eq("active", true)
							.eq("userId", organization.ownerUserId)
							.eq("organizationId", organization._id)
							.eq("workspaceId", scope.workspaceId),
					)
					.first()
			: null;
		if (!organization || !membership) return { differences: ["the owner is not an active member"], runId: null };

		const archived = await files_nodes_db_archive_named_nodes(ctx, {
			userAuth: { id: organization.ownerUserId },
			membership,
			nodeIds: [oldFile._id],
			credentialId: null,
		});
		const after = await ctx.db.get("files_nodes", oldFile._id);
		// The quiet workspace lets the move to Trash finish in this transaction. If it starts a background
		// job instead, an edit could still slip in before the job reaches the file. So throw: the archive run
		// and its Activity roll back too, and the operator checks again later.
		if (archived._nay || after?.archiveOperationId == null) {
			throw convex_error({
				message: "Failed to move the old file to Trash in this step: check again later",
				cause: archived._nay,
			});
		}
		return { differences: [], runId: archived._yay?.runId ?? null };
	},
});

/**
 * Delete the retired old file from Trash for good, after its copy has the right people. The app still
 * takes edits to a file in Trash from an editor that has it open. So this checks again, in the same
 * transaction as the delete, that the old file's content is the one the Copy read.
 *
 * Nothing changes when a check fails: the differences come back.
 */
export const purge_retired_file = internalMutation({
	args: {
		oldFileId: v.id("files_nodes"),
		newFileId: v.id("files_nodes"),
		oldContentVersion: v.string(),
	},
	returns: v.object({ differences: v.array(v.string()) }),
	handler: async (ctx: MutationCtx, args) => {
		const result = await db_check_retire(ctx, {
			oldFileId: args.oldFileId,
			newFolderId: null,
			newFileId: args.newFileId,
		});
		const { oldFile, scope } = result;
		if (!oldFile || !scope) return { differences: result.differences };

		// The losses were accepted when the old file moved to Trash, so only differences stop the purge.
		const differences = [...result.differences];
		if (oldFile.archiveOperationId === null) differences.push("old file is not in Trash");
		if (result.oldContentVersion !== args.oldContentVersion)
			differences.push("old file changed in Trash: restore it and start again");
		if (differences.length > 0) return { differences };

		const organization = (await ctx.db.get("organizations", scope.organizationId))!;
		const membership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_active_user_organization_workspace", (q) =>
				q
					.eq("active", true)
					.eq("userId", organization.ownerUserId)
					.eq("organizationId", organization._id)
					.eq("workspaceId", scope.workspaceId),
			)
			.first();
		if (!membership) return { differences: ["the owner is not an active member"] };

		const purged = await files_archive_runs_db_start_purge(ctx, {
			userAuth: { id: organization.ownerUserId },
			membership,
			nodes: [oldFile],
			emptyArchive: null,
		});
		// Like the move to Trash: if the delete would go on as a background job, an edit could still slip
		// in. So throw, which rolls the job back, and the operator checks again later.
		if (purged._nay || (await ctx.db.get("files_nodes", oldFile._id)) !== null) {
			throw convex_error({
				message: "Failed to delete the old file in this step: check again later",
				cause: purged._nay,
			});
		}
		return { differences: [] };
	},
});

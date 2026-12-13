/**
 * Temporary (sharing release 3). Operator tools that retire old restricted files: files that are
 * their own restricted root. Release 1 stopped making them. Release 3 moves each one into a new
 * owner-only restricted folder next to it, then ends its own restriction, so its people stay as added
 * people on the same file. The runbook is "Retire old restricted files" in the access-control skill.
 *
 * Only `convex run` with the admin key can call these. The checks only read. The two steps that change
 * access check the file again in the same transaction as their change: `retire_restricted_file_prepare`
 * makes and restricts the folder, and `retire_restricted_file_finish` calls the same code as
 * `unrestrict_node`. The Move between them goes through the app's own door, as the owner. Remove this
 * module, its tests and the runbook with the release 3 cleanup.
 */

import { v, type Infer } from "convex/values";
import { doc } from "convex-helpers/validators";
import type { Doc, Id } from "./_generated/dataModel.js";
import { internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { access_control_db_authorize_file_write } from "./access_control.ts";
import { files_nodes_db_create_node_recursively_at_path } from "./files_nodes_create_db.ts";
import { files_sharing_db_restrict_node, files_sharing_db_unrestrict_node } from "./files_sharing.ts";
import { files_nodes_db_has_extended_grants } from "./files_sharing_db.ts";
import { internalMutation } from "./functions.ts";
import app_convex_schema from "./schema.ts";
import { convex_error, v_result } from "../server/convex-utils.ts";
import { files_check_name_and_path_length, files_normalize_name, files_ROOT_ID } from "../shared/files.ts";
import { Result } from "common/errors-as-values-utils.ts";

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
 * Why the workspace is busy, or null. Rows can change under a check while a Move or index run, a
 * subtree op, an archive, restore or purge run, or the deletion of the workspace is active.
 */
async function db_get_busy_reason(
	db: QueryCtx["db"],
	args: { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> },
) {
	const { organizationId, workspaceId } = args;

	// A workspace that is being deleted or reset can have no job row while its files are drained.
	const workspace = await db.get("organizations_workspaces", workspaceId);
	if (workspace?.pluginDataPurgeStartedAt !== undefined) return "its deletion";

	const slot = await db
		.query("files_move_workspace_slots")
		.withIndex("by_workspace", (q) => q.eq("organizationId", organizationId).eq("workspaceId", workspaceId))
		.unique();
	if (slot?.cohortId) return `a Move (${slot.cohortId})`;
	if (slot !== null && "indexRunId" in slot) return "an index run";

	const op = await db
		.query("files_subtree_ops")
		.withIndex("by_organization_workspace_kind", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId),
		)
		.first();
	if (op) return `a ${op.kind} job`;

	const run = await db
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
				const busy = await db_get_busy_reason(ctx.db, {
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
 * Losses the owner may accept for one file. The runbook says what each one means for people.
 */
const loss_kind_validator = v.union(
	v.literal("public_link"),
	v.literal("public_embed"),
	v.literal("workspace_view"),
	v.literal("manager"),
	v.literal("plugin_choice"),
	v.literal("move_out"),
);

/**
 * Where the runbook is: before the Move (step 1 and 2), after the Move (step 3), after the finish (step 4).
 */
const stage_validator = v.union(v.literal("before_move"), v.literal("after_move"), v.literal("after_retire"));

/**
 * What the owner approves before the Move. The check returns it, and the finish refuses when the file
 * no longer matches it.
 */
const approval_validator = v.object({
	/** The file this approval is for. */
	fileId: v.id("files_nodes"),
	/** `<kind>:<id>:<permission>`, with `:revoked` for a revoked service account. */
	people: v.array(v.string()),
	links: v.array(v.id("files_share_links")),
	isPublic: v.boolean(),
	/**
	 * Whether the file has an open plugin choice. Not the list: one file can have a choice for every
	 * person and plugin pair, and nothing limits that number when a choice is made.
	 */
	pluginChoices: v.boolean(),
});

type Approval = Infer<typeof approval_validator>;

/**
 * The new folder is `<file name without extension>-private`, or that name with `-2`, `-3`, ... when
 * it is taken.
 */
function folder_base_name(fileName: string) {
	return files_normalize_name("folder", `${fileName.replace(/\.[^.]*$/, "")}-private`);
}

/**
 * Why the folder `folderName` next to the file, or the file's path after the Move, would break the
 * Files limits. Empty when both fit.
 */
function folder_fit_problems(file: Doc<"files_nodes">, folderName: string) {
	const folderPath = `${file.path.slice(0, file.path.lastIndexOf("/"))}/${folderName}`;
	return [
		files_check_name_and_path_length({ names: [folderName], path: folderPath }),
		files_check_name_and_path_length({ path: `${folderPath}/${file.name}`, oldPathLength: file.path.length }),
	].flatMap((fits) =>
		fits._nay ? [`${fits._nay.message} Rename the file or move it higher with the owner, then start again.`] : [],
	);
}

function is_folder_name(name: string, baseName: string) {
	return name.startsWith(baseName) && /^(-[2-9]|-[1-9]\d+)?$/.test(name.slice(baseName.length));
}

/**
 * Check one restricted file and its new folder at one stage of the runbook. Return each problem as a
 * difference, each thing the owner may accept losing as a loss, and the current approval state.
 *
 * It reads one file, one folder and their small lists, so it costs the same in any folder. A file has
 * few grants and links: sharing limits the people of one item when they are added. Nothing limits the
 * plugin choices of one file, so it only asks whether one is open.
 */
async function db_check_retire(
	ctx: QueryCtx | MutationCtx,
	args: {
		fileId: Id<"files_nodes">;
		folderId: Id<"files_nodes"> | null;
		originalParentId: Doc<"files_nodes">["parentId"];
		stage: Infer<typeof stage_validator>;
		approval: Approval | null;
	},
) {
	const { db } = ctx;
	const { stage } = args;
	const differences: string[] = [];
	const losses: Array<{ kind: Infer<typeof loss_kind_validator>; text: string }> = [];
	const empty = { fileId: args.fileId, people: [], links: [], isPublic: false, pluginChoices: false };

	const file = await db.get("files_nodes", args.fileId);
	if (!file) return { differences: ["file is missing"], losses, approval: empty, retired: false };
	const organizationId = db.normalizeId("organizations", file.organizationId);
	const workspaceId = db.normalizeId("organizations_workspaces", file.workspaceId);
	if (!organizationId || !workspaceId)
		return { differences: ["file is not in an app workspace"], losses, approval: empty, retired: false };

	const grantsOf = async (nodeId: Id<"files_nodes">) =>
		await db
			.query("access_control_permission_grants")
			.withIndex("by_resource_permission", (q) =>
				q
					.eq("organizationId", organizationId)
					.eq("workspaceId", workspaceId)
					.eq("resourceKind", "file")
					.eq("resourceId", nodeId),
			)
			.collect();
	const hasOpenChoice = async (nodeId: Id<"files_nodes">) =>
		(await db
			.query("plugins_file_consents")
			.withIndex("by_rootNode_open", (q) => q.eq("rootNodeId", nodeId).eq("open", true))
			.first()) !== null;

	const grants = await grantsOf(file._id);
	// A revoked account has no access today. When it has Can manage, `unrestrict_node` deletes all its
	// grants. So it is marked, and the result check expects such an account gone.
	const revoked = new Set<string>();
	for (const grant of grants) {
		if (grant.principalKind !== "service_account" || !grant.serviceAccountId) continue;
		const account = await db.get("access_control_service_accounts", grant.serviceAccountId);
		if (account?.revokedAt !== null) revoked.add(grant.serviceAccountId);
	}
	const key_of = (grant: Doc<"access_control_permission_grants">) =>
		`${grant.principalKind}:${grant.userId ?? grant.role ?? grant.serviceAccountId ?? ""}:${grant.permission}${grant.serviceAccountId && revoked.has(grant.serviceAccountId) ? ":revoked" : ""}`;
	const links = await db
		.query("files_share_links")
		.withIndex("by_organization_workspace_node", (q) =>
			q.eq("organizationId", organizationId).eq("workspaceId", workspaceId).eq("nodeId", file._id),
		)
		.collect();
	const approval: Approval = {
		fileId: file._id,
		people: grants.map(key_of).sort(),
		links: links.map((link) => link._id).sort(),
		isPublic: file.isPublic === true,
		pluginChoices: await hasOpenChoice(file._id),
	};

	const flag = file.isRestrictedScopeRoot;
	const pointsAtItself = file.restrictedScopeNodeId === file._id;
	const retired = !flag && !pointsAtItself;
	const hasWorkspaceView = grants.some((grant) => grant.principalKind === "workspace");
	const isManager = (grant: Doc<"access_control_permission_grants">) =>
		grant.permission === "content.permissions.manage" &&
		grant.principalKind !== "workspace" &&
		!(grant.serviceAccountId && revoked.has(grant.serviceAccountId));

	// Blockers at every stage.
	if (file.kind !== "file") differences.push("not a file");
	// A file in Trash cannot end its restriction (`unrestrict_node` refuses it). The owner restores it
	// and retires it like any other file, or deletes it for good in the app as their own decision.
	if (file.archiveOperationId !== null)
		differences.push("file is in Trash: the owner restores it first, or deletes it for good in the app");
	// One sign without the other is a damaged row. The access check follows the pointer, so the
	// people who can open the file today are not clear. Repair it on its own first.
	if (flag !== pointsAtItself)
		differences.push(
			`stale restriction: flag ${flag}, pointer ${file.restrictedScopeNodeId}: ask a developer to repair it first`,
		);
	for (const grant of grants) {
		if (grant.principalKind === "public")
			differences.push(`file has a public grant (${key_of(grant)}): ask a developer`);
	}
	if (file.moveCohortId) differences.push(`file is held by a Move (${file.moveCohortId}): wait and check again`);
	// The Move refuses a Read-only file or folder, and nobody else may unlock it for the owner.
	if (stage === "before_move") {
		const parent = file.parentId === files_ROOT_ID ? null : await db.get("files_nodes", file.parentId);
		if (file.readOnly) differences.push("file is Read-only: the owner unlocks it first");
		if (parent?.readOnly) differences.push("the file's folder is Read-only: the owner unlocks it first");
	}
	const busy = await db_get_busy_reason(db, { organizationId, workspaceId });
	if (busy) differences.push(`workspace is busy with ${busy}: wait and check again`);

	// Where the file must be at this stage.
	if (stage === "after_retire") {
		if (!retired) differences.push("file is still restricted");
	} else if (retired) {
		differences.push("file is not restricted");
	}
	if (stage === "before_move") {
		if (file.parentId !== args.originalParentId) differences.push("file is not in its original folder");
	} else if (!args.folderId) {
		differences.push("pass the new folder");
	} else if (file.parentId !== args.folderId) {
		differences.push("file is not in the new folder");
	}

	// What the retire will end. The Move (step 3) ends every public link of the file, like any Move in the
	// app that changes the file's access. That includes a link a manager makes after this check and
	// before the Move reaches the file. `unrestrict_node` keeps `isPublic` only inside the same area,
	// drops workspace View and lowers Can manage to Can edit.
	if (!retired) {
		if (approval.links.length > 0)
			losses.push({
				kind: "public_link",
				text: "file has a public link: it stops working at the Move, and a Move back does not bring it back",
			});
		if (approval.isPublic)
			losses.push({ kind: "public_embed", text: "file is shown on a public page: a page may lose the embed" });
		if (hasWorkspaceView)
			losses.push({ kind: "workspace_view", text: "file has workspace View: only the listed people keep access" });
		for (const grant of grants) {
			if (isManager(grant))
				losses.push({ kind: "manager", text: `file has a manager (${key_of(grant)}): they keep Can edit only` });
		}
		if (hasWorkspaceView && approval.pluginChoices)
			losses.push({
				kind: "plugin_choice",
				text: "file has open plugin choices: a choice ends when its person reads the file only through workspace View",
			});
		losses.push({
			kind: "move_out",
			text: "after the finish only the owner can Move the file out of its new folder: people with Can edit can still rename it",
		});
	}

	// The new folder's name and the file's path after the Move must fit the Files limits. Check before
	// anything is made. Step 2 checks again with the real name, which can end in `-2`, `-3`, ...
	const folderName = folder_base_name(file.name);
	if (folderName._nay) {
		differences.push(`the file name gives no folder name: ${folderName._nay.message}`);
	} else if (stage === "before_move") {
		differences.push(...folder_fit_problems(file, folderName._yay));
	}

	// The folder: a live owner-only folder in the file's original folder, named after the file, with no
	// people and no plugin choice. Before the Move it is empty. After it, it holds only the file.
	if (args.folderId) {
		const folder = await db.get("files_nodes", args.folderId);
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
			if (folder.parentId !== args.originalParentId)
				differences.push("new folder is not in the file's original folder");

			if (!folderName._nay && !is_folder_name(folder.name, folderName._yay))
				differences.push(`new folder is named ${folder.name}, not ${folderName._yay}`);

			// Saved children. Drafts are checked below.
			const children = await db
				.query("files_nodes")
				.withIndex("by_organization_workspace_parent_name", (q) =>
					q
						.eq("organizationId", organizationId)
						.eq("workspaceId", workspaceId)
						.eq("moveCohortId", undefined)
						.eq("parentId", folder._id),
				)
				.take(2);
			const expectedChildren = stage === "before_move" ? [] : [file._id];
			if (children.length !== expectedChildren.length || children.some((child, i) => child._id !== expectedChildren[i]))
				differences.push(
					stage === "before_move" ? "new folder is not empty" : "new folder holds something other than the file",
				);

			// A draft made in the folder, or a drafted Move into it, would publish into the owner-only folder.
			// One row from each index answers it.
			const draftChild = await db
				.query("files_pending_nodes")
				.withIndex("by_org_ws_parent_state_name", (q) =>
					q
						.eq("organizationId", organizationId)
						.eq("workspaceId", workspaceId)
						.eq("parent.kind", "saved")
						.eq("parent.id", folder._id)
						.eq("state", "active"),
				)
				.first();
			const draftMove = await db
				.query("files_pending_updates")
				.withIndex("by_pendingMove_destParent", (q) =>
					q.eq("pendingMove.destParent.kind", "saved").eq("pendingMove.destParent.id", folder._id),
				)
				.first();
			if (draftChild || draftMove)
				differences.push("new folder has a draft in it: ask its author to save or discard it");

			const folderGrants = (await grantsOf(folder._id)).map(key_of).sort();
			if (folderGrants.length > 0) differences.push(`new folder has people: ${folderGrants.join(", ")}`);
			if (await hasOpenChoice(folder._id)) differences.push("new folder has a plugin choice: end it first");
		}
	}

	// After the finish: the file takes its access from the folder. Its people reach it only through its
	// own added-people root, so both pointers must say so.
	if (stage === "after_retire" && retired) {
		if (file.restrictedScopeNodeId !== args.folderId)
			differences.push("file does not take its access from the new folder");
		// The same rule `unrestrict_node` uses: people, roles, accounts or an open plugin choice keep the anchor.
		if (
			(await files_nodes_db_has_extended_grants(ctx, { nodeId: file._id })) &&
			(file.extendedScopeNodeId !== file._id || file.parentExtendedScopeNodeId !== null)
		)
			differences.push("file's people do not reach it: its added-people pointers are wrong");
		if (hasWorkspaceView) differences.push("file still has workspace View");
		for (const grant of grants) {
			if (grant.permission === "content.permissions.manage" && grant.principalKind !== "workspace")
				differences.push(`file still has a manager (${key_of(grant)})`);
		}
	}

	// The owner approved one state of this file. Before the finish nothing may differ, except the public
	// link that the Move ends. After it, the people are the approved ones without workspace View and Can
	// manage. A revoked account with Can manage goes whole, because the account writer cannot give it a
	// new level. A revoked account without Can manage keeps its rows, like it does in the app.
	if (args.approval) {
		if (args.approval.fileId !== file._id) differences.push("the approval is for another file");
		const revokedManagers = args.approval.people
			.filter((key) => key.endsWith(":content.permissions.manage:revoked"))
			.map((key) => key.split(":")[1]);
		const expected =
			stage === "after_retire"
				? {
						people: args.approval.people.filter(
							(key) =>
								!key.startsWith("workspace:") &&
								!key.endsWith(":content.permissions.manage") &&
								!revokedManagers.some((accountId) => key.startsWith(`service_account:${accountId}:`)),
						),
						isPublic: false,
					}
				: { people: args.approval.people, isPublic: args.approval.isPublic };
		if (JSON.stringify(approval.people) !== JSON.stringify(expected.people))
			differences.push(`people differ from the approval: now ${approval.people.join(", ") || "nobody"}`);
		if (approval.isPublic !== expected.isPublic) differences.push("the public page flag differs from the approval");
		if (approval.links.some((linkId) => !args.approval!.links.includes(linkId)))
			differences.push("file has a public link that was not approved");
		// Before the Move every approved link is still there. The Move ends them, so later stages skip this.
		if (stage === "before_move" && args.approval.links.some((linkId) => !approval.links.includes(linkId)))
			differences.push("an approved public link is gone: record the approval again");
		// The finish ends a plugin choice only when its person loses workspace View. Without workspace
		// View every choice stays.
		const choicesMayEnd = stage === "after_retire" && args.approval.people.some((key) => key.startsWith("workspace:"));
		if (!choicesMayEnd && approval.pluginChoices !== args.approval.pluginChoices)
			differences.push("plugin choices on the file differ from the approval");
	}

	return { differences, losses, approval, retired };
}

/**
 * Check one restricted file at one stage of the runbook. Write nothing.
 *
 * - `before_move`: the file's blockers, losses and people, and its approval state. With `newFolderId`,
 *   also an empty owner-only restricted folder in the file's original folder.
 * - `after_move`: the file sits in that folder and is still restricted. This is what the finish checks.
 * - `after_retire`: the file takes its access from the folder and keeps its people as added people.
 *
 * Pass the recorded `approval` to compare with it.
 */
export const check_restricted_file_retire = internalQuery({
	args: {
		fileId: v.id("files_nodes"),
		newFolderId: v.optional(v.id("files_nodes")),
		originalParentId: doc(app_convex_schema, "files_nodes").fields.parentId,
		stage: stage_validator,
		approval: v.optional(approval_validator),
	},
	returns: v.object({
		differences: v.array(v.string()),
		losses: v.array(v.object({ kind: loss_kind_validator, text: v.string() })),
		approval: approval_validator,
		retired: v.boolean(),
	}),
	handler: async (ctx, args) =>
		await db_check_retire(ctx, {
			fileId: args.fileId,
			folderId: args.newFolderId ?? null,
			originalParentId: args.originalParentId,
			stage: args.stage,
			approval: args.approval ?? null,
		}),
});

/**
 * The membership the two changing steps act as: the organization owner's active membership in the
 * file's workspace. `convex run --identity` cannot call an internal function, so the operator passes
 * the membership id. Any other membership is refused before anything is made, so a wrong id never
 * makes a folder, not even in another workspace.
 */
async function db_get_owner(
	db: QueryCtx["db"],
	args: { membershipId: Id<"organizations_workspaces_users">; fileId: Id<"files_nodes"> },
) {
	const [membership, file] = await Promise.all([
		db.get("organizations_workspaces_users", args.membershipId),
		db.get("files_nodes", args.fileId),
	]);
	if (
		!membership ||
		membership.active === false ||
		!file ||
		membership.organizationId !== file.organizationId ||
		membership.workspaceId !== file.workspaceId
	)
		return null;
	const organization = await db.get("organizations", membership.organizationId);
	if (organization?.ownerUserId !== membership.userId) return null;

	return { membership, userAuth: { id: membership.userId } };
}

/**
 * Step 2 of the runbook: make the owner-only folder `folderName` next to the file, acting as the owner's
 * membership. It runs only when the file still passes the `before_move` check and still matches the owner's
 * approval. One transaction checks, makes the folder with the same code as `create_folder_node`, and
 * restricts it with the same code as `restrict_node`. So nobody can save into the folder while it is still
 * open. On any difference it refuses and makes nothing.
 */
export const retire_restricted_file_prepare = internalMutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		fileId: v.id("files_nodes"),
		originalParentId: doc(app_convex_schema, "files_nodes").fields.parentId,
		folderName: v.string(),
		approval: approval_validator,
	},
	returns: v_result({ _yay: v.object({ folderId: v.id("files_nodes") }) }),
	handler: async (ctx, args) => {
		const owner = await db_get_owner(ctx.db, args);
		if (!owner) {
			return Result({ _nay: { message: "Unauthorized" } });
		}
		const { membership, userAuth } = owner;

		const checked = await db_check_retire(ctx, {
			fileId: args.fileId,
			folderId: null,
			originalParentId: args.originalParentId,
			stage: "before_move",
			approval: args.approval,
		});
		if (checked.differences.length > 0) {
			return Result({ _nay: { message: `Not prepared: ${checked.differences.join("; ")}` } });
		}

		// The check found the file in its original folder.
		const file = (await ctx.db.get("files_nodes", args.fileId))!;
		const baseName = folder_base_name(file.name);
		if (baseName._nay || !is_folder_name(args.folderName, baseName._yay)) {
			return Result({
				_nay: {
					message: `Not prepared: the folder name must be ${baseName._yay ?? ""}, or that name with -2, -3, ...`,
				},
			});
		}
		const fitProblems = folder_fit_problems(file, args.folderName);
		if (fitProblems.length > 0) {
			return Result({ _nay: { message: `Not prepared: ${fitProblems.join("; ")}` } });
		}
		// A folder with this name may be somebody's. Never reuse it: the runbook tries the next suffix.
		const taken = await ctx.db
			.query("files_nodes")
			.withIndex("by_organization_workspace_parent_name", (q) =>
				q
					.eq("organizationId", file.organizationId)
					.eq("workspaceId", file.workspaceId)
					.eq("moveCohortId", undefined)
					.eq("parentId", file.parentId)
					.eq("name", args.folderName),
			)
			.first();
		if (taken) {
			return Result({ _nay: { message: `Not prepared: ${args.folderName} is taken: try the next suffix` } });
		}

		const writable = await access_control_db_authorize_file_write(ctx, {
			userAuth,
			membership,
			nodeId: file.parentId,
		});
		if (writable._nay) {
			return writable;
		}
		const created = await files_nodes_db_create_node_recursively_at_path(ctx, {
			userId: userAuth.id,
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			parentId: file.parentId,
			path: args.folderName,
			kind: "folder",
			now: Date.now(),
		});
		if (created._nay) {
			return created;
		}

		const restricted = await files_sharing_db_restrict_node(ctx, {
			userAuth,
			membershipId: args.membershipId,
			nodeId: created._yay,
		});
		// A refusal here would leave an open folder. Throw, so the folder is not made either.
		if (restricted._nay) {
			throw convex_error(restricted._nay);
		}

		return Result({ _yay: { folderId: created._yay } });
	},
});

/**
 * Step 4 of the runbook: end the file's own restriction, acting as the owner's membership. It runs only
 * when the file still passes the `after_move` check and still matches the owner's approval. Check and
 * change run in one transaction, so nothing can change in between. On any difference it refuses and
 * changes nothing.
 */
export const retire_restricted_file_finish = internalMutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		fileId: v.id("files_nodes"),
		folderId: v.id("files_nodes"),
		originalParentId: doc(app_convex_schema, "files_nodes").fields.parentId,
		approval: approval_validator,
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const owner = await db_get_owner(ctx.db, args);
		if (!owner) {
			return Result({ _nay: { message: "Unauthorized" } });
		}
		const { userAuth } = owner;

		const checked = await db_check_retire(ctx, {
			fileId: args.fileId,
			folderId: args.folderId,
			originalParentId: args.originalParentId,
			stage: "after_move",
			approval: args.approval,
		});
		if (checked.differences.length > 0) {
			return Result({ _nay: { message: `Not finished: ${checked.differences.join("; ")}` } });
		}

		return await files_sharing_db_unrestrict_node(ctx, {
			userAuth,
			membershipId: args.membershipId,
			nodeId: args.fileId,
		});
	},
});

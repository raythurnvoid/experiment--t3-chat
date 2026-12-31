// Space membership applies to the whole top-level folder.
import { paginationOptsValidator, paginationResultValidator, type RegisteredMutation } from "convex/server";
import { v } from "convex/values";
import { doc } from "convex-helpers/validators";
import { api } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { mutation } from "./functions.ts";
import {
	access_control_create_file_checker,
	access_control_db_authorize_membership,
	access_control_db_authorize_node,
	access_control_db_has_permission,
} from "./access_control.ts";
// Keep these two as type imports. The modules behind them are too heavy for the Share window.
import type { create_folder_node } from "./files_nodes.ts";
import type { accept_input } from "./files_transfer.ts";
import { files_sharing_db_set_node_public } from "./files_sharing_db.ts";
import { files_tree_db_page_needs_split, files_tree_db_page_split_required } from "./files_tree_db.ts";
import {
	organizations_db_get_membership,
	organizations_membership_lifetimes_db_get,
} from "./organizations_memberships_db.ts";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import { files_media_validation_db_advance_version } from "./files_media_validation.ts";
import { rate_limiter_limit_by_key } from "./rate_limiter.ts";
import app_convex_schema from "./schema.ts";
import { convex_error, v_result } from "../server/convex-utils.ts";
import { files_share_links_db_is_selected } from "../server/files-share-links.ts";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";
import { files_saved_placement_db_get_node } from "../server/files-saved-placement.ts";
import { files_nodes_db_require_user_writable } from "../server/files-write-policy.ts";
import { Result } from "common/errors-as-values-utils.ts";
import { access_control_PERMISSION_CATALOG, type access_control_Permission } from "../shared/access-control.ts";
import { files_ROOT_ID, files_is_inline_media_content_type, files_normalize_name } from "../shared/files.ts";

export const experimental_reuseContext = true;

const SPACE_PAGE_MAX_ITEMS = 25;

async function authorize_node_sharing(
	ctx: QueryCtx | MutationCtx,
	args: {
		userAuth: { id: Id<"users"> };
		membershipId: Id<"organizations_workspaces_users">;
		nodeId: Id<"files_nodes">;
		permission: access_control_Permission;
	},
) {
	const membership = await organizations_db_get_membership(ctx, {
		userId: args.userAuth.id,
		membershipId: args.membershipId,
	});
	if (!membership) {
		return Result({ _nay: { message: "Unauthorized" } });
	}

	const authorized = await access_control_db_authorize_node(ctx, {
		userAuth: args.userAuth,
		membership,
		nodeId: args.nodeId,
		permission: args.permission,
	});
	if (authorized._nay) {
		return authorized;
	}

	return Result({
		_yay: {
			membership,
			node: authorized._yay.fileNode,
			organization: authorized._yay.organization,
			defaultWorkspaceId: authorized._yay.defaultWorkspaceId,
		},
	});
}

/**
 * The live membership behind one member row, or null when the row gives no access.
 *
 * A person who leaves the workspace gets a new lifetime, also when they come back. So the old row
 * stays without power until a manager adds the person again or removes the row.
 */
async function db_get_space_member_person(ctx: QueryCtx | MutationCtx, member: Doc<"files_space_members">) {
	if (member.principal.kind !== "user") return null;
	const lifetime = await organizations_membership_lifetimes_db_get(ctx, {
		workspaceId: member.workspaceId,
		userId: member.principal.id,
	});
	if (!lifetime?.active || !lifetime.membershipId || lifetime.lifetime !== member.principal.lifetime) return null;
	const person = await ctx.db.get("organizations_workspaces_users", lifetime.membershipId);
	return person?.active && !person.pendingOrganizationRemoval ? person : null;
}

/**
 * Whether this one person has a live Can manage row on the member list of the space.
 */
async function db_is_space_manager(
	ctx: QueryCtx | MutationCtx,
	args: { spaceId: Id<"files_nodes">; userId: Id<"users"> },
) {
	const member = await ctx.db
		.query("files_space_members")
		.withIndex("by_space_principal", (q) => q.eq("spaceId", args.spaceId).eq("principal.id", args.userId))
		.unique();
	return member?.level === "manage" && (await db_get_space_member_person(ctx, member)) !== null;
}

export const get_node_share_state = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		nodeId: v.id("files_nodes"),
	},
	returns: v.union(
		v.null(),
		v.object({
			nodeId: v.id("files_nodes"),
			nodePath: v.string(),
			nodeName: v.string(),
			nodeKind: doc(app_convex_schema, "files_nodes").fields.kind,
			/**
			 * The private space that holds the item, or the item itself when it is one. Null in General.
			 */
			space: v.union(
				v.null(),
				v.object({
					nodeId: v.id("files_nodes"),
					name: v.string(),
					/**
					 * The caller's own level on the member list. Null for an owner who is not on the list.
					 */
					callerLevel: v.union(doc(app_convex_schema, "files_space_members").fields.level, v.null()),
					/**
					 * Whether the caller must name another manager to leave. See `leave_space`.
					 */
					leaveNeedsManager: v.boolean(),
				}),
			),
			inTrash: v.boolean(),
			canManage: v.boolean(),
			/**
			 * Whether the caller may make a new private space and move this item into it.
			 */
			canCreateSpace: v.boolean(),
			callerUserId: v.id("users"),
			organizationOwnerUserId: v.id("users"),
			/**
			 * The file's public link. Only a live manager of the file gets it, because the token opens the
			 * file to anyone who has it.
			 */
			link: v.union(
				v.null(),
				v.object({
					token: doc(app_convex_schema, "files_share_links").fields.token,
					createdBy: doc(app_convex_schema, "files_share_links").fields.createdBy,
					createdAt: doc(app_convex_schema, "files_share_links").fields.createdAt,
				}),
			),
			/**
			 * The public flag of an image or video file: public link pages show it inside a linked file.
			 * Null for a folder and for any other file. `canChange` needs "edit" on the file.
			 */
			public: v.union(
				v.null(),
				v.object({
					isPublic: v.boolean(),
					canChange: v.boolean(),
					mediaKind: v.union(v.literal("image"), v.literal("video")),
				}),
			),
		}),
	),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return null;
		}

		const authorized = await authorize_node_sharing(ctx, {
			userAuth,
			membershipId: args.membershipId,
			nodeId: args.nodeId,
			permission: "content.read",
		});
		if (authorized._nay) {
			return null;
		}
		const { membership, node, organization, defaultWorkspaceId } = authorized._yay;
		const canManage = await access_control_db_has_permission(ctx, {
			organizationId: organization._id,
			workspaceId: membership.workspaceId,
			defaultWorkspaceId,
			organizationOwnerUserId: organization.ownerUserId,
			resource: {
				kind: "file",
				id: String(node._id),
				restrictedScopeNodeId: node.restrictedScopeNodeId ?? null,
			},
			permission: "content.permissions.manage",
			userId: userAuth.id,
		});

		const linkDoc =
			node.kind === "file" && canManage
				? await ctx.db
						.query("files_share_links")
						.withIndex("by_organization_workspace_node", (q) =>
							q.eq("organizationId", organization._id).eq("workspaceId", membership.workspaceId).eq("nodeId", node._id),
						)
						.first()
				: null;
		// A Move keeps the ended link until its cleanup. The public page already refuses it, so show it as off.
		const link =
			linkDoc && (await files_share_links_db_is_selected(ctx.db, linkDoc))
				? { token: linkDoc.token, createdBy: linkDoc.createdBy, createdAt: linkDoc.createdAt }
				: null;
		const publicFlag =
			node.kind === "file" && files_is_inline_media_content_type(node.contentType)
				? {
						isPublic: node.isPublic === true,
						canChange: await access_control_create_file_checker(ctx, {
							organizationId: organization._id,
							workspaceId: membership.workspaceId,
							subject: { kind: "user", userId: userAuth.id, plugin: null },
						}).can(node, "content.write"),
						mediaKind: node.contentType?.startsWith("video/") ? ("video" as const) : ("image" as const),
					}
				: null;

		const spaceNode = node.restrictedScopeNodeId
			? await files_saved_placement_db_get_node(ctx.db, node.restrictedScopeNodeId)
			: null;
		const callerRow = spaceNode
			? await ctx.db
					.query("files_space_members")
					.withIndex("by_space_principal", (q) => q.eq("spaceId", spaceNode._id).eq("principal.id", userAuth.id))
					.unique()
			: null;
		const callerLevel = callerRow && (await db_get_space_member_person(ctx, callerRow)) ? callerRow.level : null;

		return {
			nodeId: node._id,
			nodePath: node.path,
			nodeName: node.name,
			nodeKind: node.kind,
			space: spaceNode && {
				nodeId: spaceNode._id,
				name: spaceNode.name,
				callerLevel,
				leaveNeedsManager:
					callerLevel === "manage" &&
					userAuth.id !== organization.ownerUserId &&
					!(await db_is_space_manager(ctx, { spaceId: spaceNode._id, userId: organization.ownerUserId })),
			},
			inTrash: node.archiveOperationId !== null,
			organizationOwnerUserId: organization.ownerUserId,
			callerUserId: userAuth.id,
			canManage,
			// A space cannot go inside another space. Taking an item out of a space needs Manage there.
			canCreateSpace:
				!node.isRestrictedScopeRoot &&
				node.archiveOperationId === null &&
				(node.restrictedScopeNodeId === null || canManage) &&
				(await access_control_db_has_permission(ctx, {
					organizationId: organization._id,
					workspaceId: membership.workspaceId,
					defaultWorkspaceId,
					organizationOwnerUserId: organization.ownerUserId,
					resource: { kind: "workspace", id: String(membership.workspaceId) },
					permission: "content.write",
					userId: userAuth.id,
				})),
			link,
			public: publicFlag,
		};
	},
});

// #region space members
const member_level_validator = doc(app_convex_schema, "files_space_members").fields.level;
const space_args = { membershipId: v.id("organizations_workspaces_users"), nodeId: v.id("files_nodes") };

/**
 * One page of the member list of a space, for its managers: people and service accounts. Everyone else
 * gets an empty page.
 */
export const list_space_members = query({
	args: { ...space_args, paginationOpts: paginationOptsValidator },
	returns: paginationResultValidator(
		v.union(
			v.object({
				userId: v.id("users"),
				/**
				 * Null when the person left the workspace. The row gives no access, and a manager can remove it.
				 */
				name: v.union(v.string(), v.null()),
				level: member_level_validator,
			}),
			v.object({
				serviceAccountId: v.id("access_control_service_accounts"),
				/**
				 * Null when the account was revoked. The row gives no access.
				 */
				name: v.union(v.string(), v.null()),
				/**
				 * The installed plugin that uses this account, if any.
				 */
				pluginName: v.union(v.string(), v.null()),
				level: member_level_validator,
			}),
		),
	),
	handler: async (ctx, args) => {
		const refused = { page: [], isDone: true, continueCursor: "" };
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) return refused;
		const access = await authorize_node_sharing(ctx, { ...args, userAuth, permission: "content.permissions.manage" });
		if (access._nay || !access._yay.node.isRestrictedScopeRoot) return refused;
		const { organization } = access._yay;

		const result = await ctx.db
			.query("files_space_members")
			.withIndex("by_space_principal", (q) => q.eq("spaceId", args.nodeId))
			.paginate({ ...args.paginationOpts, numItems: Math.min(args.paginationOpts.numItems, SPACE_PAGE_MAX_ITEMS) });
		if (files_tree_db_page_needs_split(result, SPACE_PAGE_MAX_ITEMS)) return files_tree_db_page_split_required(result);

		const page = [];
		for (const member of result.page) {
			if (member.principal.kind === "service_account") {
				const serviceAccountId = member.principal.id;
				const account = await ctx.db.get("access_control_service_accounts", serviceAccountId);
				const installation = await ctx.db
					.query("plugins_workspace_installations")
					.withIndex("by_serviceAccount", (q) => q.eq("serviceAccountId", serviceAccountId))
					.first();
				const version = installation ? await ctx.db.get("plugins_versions", installation.pluginVersionId) : null;
				page.push({
					serviceAccountId,
					name: account && account.revokedAt === null ? account.name : null,
					pluginName: version?.displayName ?? null,
					level: member.level,
				});
				continue;
			}

			// The dialog shows the owner above the list, so leave out their one row.
			if (member.principal.id === organization.ownerUserId) continue;
			const person = await db_get_space_member_person(ctx, member);
			page.push({ userId: member.principal.id, name: person?.displayName ?? null, level: member.level });
		}
		return { ...result, page };
	},
});

/**
 * Add a person to a space, change their level, or take them off the list. A null `level` removes them.
 *
 * Only a manager of the space may call it, and nobody changes their own row here (`leave_space` does
 * that). A person who left and came back is added again with their new membership.
 */
export const set_space_member = mutation({
	args: {
		...space_args,
		userId: v.id("users"),
		level: v.union(member_level_validator, v.null()),
		/**
		 * Set by the Add form, so it cannot change the level of a person who is already in the space.
		 */
		addOnly: v.optional(v.boolean()),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) return Result({ _nay: { message: "Unauthenticated" } });

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_sharing_write", key: userAuth.id });
		if (rateLimit) return Result({ _nay: { message: rateLimit.message } });

		const access = await authorize_node_sharing(ctx, { ...args, userAuth, permission: "content.permissions.manage" });
		if (access._nay) return access;
		const { node, organization, membership } = access._yay;

		if (!node.isRestrictedScopeRoot || node.parentId !== files_ROOT_ID || node.archiveOperationId !== null)
			return Result({ _nay: { message: "Choose a live private space." } });
		if (args.userId === organization.ownerUserId)
			return Result({ _nay: { message: "The organization owner always has access." } });
		// The acting manager must still have access at commit, including when two managers remove each other.
		if (args.userId === userAuth.id) return Result({ _nay: { message: "Ask another manager to change your access." } });

		const existing = await ctx.db
			.query("files_space_members")
			.withIndex("by_space_principal", (q) => q.eq("spaceId", args.nodeId).eq("principal.id", args.userId))
			.unique();
		const tenant = { organizationId: membership.organizationId, workspaceId: membership.workspaceId };

		if (args.level === null) {
			if (!existing) return Result({ _yay: null });
			await ctx.db.delete("files_space_members", existing._id);
		} else {
			const person = await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_active_user_organization_workspace", (q) =>
					q
						.eq("active", true)
						.eq("userId", args.userId)
						.eq("organizationId", tenant.organizationId)
						.eq("workspaceId", tenant.workspaceId),
				)
				.first();
			if (!person || person.pendingOrganizationRemoval)
				return Result({ _nay: { message: "Choose a current workspace member." } });

			const lifetime = await organizations_membership_lifetimes_db_ensure(ctx, person);
			if (args.addOnly && existing?.principal.kind === "user" && existing.principal.lifetime === lifetime)
				return Result({ _nay: { message: "This person already has access. Change their level in the member list." } });
			if (
				existing?.principal.kind === "user" &&
				existing.principal.lifetime === lifetime &&
				existing.level === args.level
			)
				return Result({ _yay: null });

			const row = {
				...tenant,
				spaceId: node._id,
				principal: { kind: "user" as const, id: person.userId, lifetime },
				level: args.level,
			};
			if (existing) await ctx.db.replace("files_space_members", existing._id, row);
			else await ctx.db.insert("files_space_members", row);
		}

		await files_media_validation_db_advance_version(ctx, tenant);
		return Result({ _yay: null });
	},
});

/**
 * Take the caller off the member list of one space.
 *
 * The last person with Manage on the list cannot leave, so somebody in the space can always change
 * the list. The organization owner can always leave, because the owner keeps access without a row.
 *
 * The caller names one other manager, and this reads only that person. Rows of people who left the
 * workspace stay on the list, so a search for a live manager could read the whole list.
 */
export const leave_space = mutation({
	args: {
		...space_args,
		/**
		 * A manager who stays. Null when `leaveNeedsManager` of `get_node_share_state` is false.
		 */
		otherManagerUserId: v.union(v.id("users"), v.null()),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) return Result({ _nay: { message: "Unauthenticated" } });

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_sharing_write", key: userAuth.id });
		if (rateLimit) return Result({ _nay: { message: rateLimit.message } });

		const access = await authorize_node_sharing(ctx, { ...args, userAuth, permission: "content.read" });
		if (access._nay) return access;
		const { node, organization, membership } = access._yay;

		if (!node.isRestrictedScopeRoot || node.archiveOperationId !== null)
			return Result({ _nay: { message: "Choose a live private space." } });

		const own = await ctx.db
			.query("files_space_members")
			.withIndex("by_space_principal", (q) => q.eq("spaceId", node._id).eq("principal.id", userAuth.id))
			.unique();
		if (!own) return Result({ _nay: { message: "You are not on the member list of this space." } });

		if (own.level === "manage" && userAuth.id !== organization.ownerUserId) {
			// The organization owner counts too. The member list leaves out their row, so nobody can name it.
			// Two managers who leave at the same time read each other's row, so the second one tries again and
			// is refused.
			const hasOtherManager =
				(await db_is_space_manager(ctx, { spaceId: node._id, userId: organization.ownerUserId })) ||
				(args.otherManagerUserId !== null &&
					args.otherManagerUserId !== userAuth.id &&
					(await db_is_space_manager(ctx, { spaceId: node._id, userId: args.otherManagerUserId })));
			if (!hasOtherManager)
				return Result({
					_nay: { message: "Another person with Can manage must stay in this space. Add one, then leave." },
				});
		}

		await ctx.db.delete("files_space_members", own._id);
		await files_media_validation_db_advance_version(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
		});
		return Result({ _yay: null });
	},
});

type create_folder_node_Result =
	typeof create_folder_node extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

type accept_input_Result =
	typeof accept_input extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * Make a new private space and start a Move of one item into it.
 *
 * It calls the two public doors, so the new space and the Move keep all of their own checks. The Move
 * ends later in the background. Until then the item keeps its old place and its old readers.
 */
export const create_space_from_node = mutation({
	args: { ...space_args, name: v.string(), requestId: v.string() },
	returns: v_result({ _yay: v.object({ spaceId: v.id("files_nodes"), runId: v.id("files_transfer_runs") }) }),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) return Result({ _nay: { message: "Unauthenticated" } });

		const access = await authorize_node_sharing(ctx, { ...args, userAuth, permission: "content.write" });
		if (access._nay) return access;
		const { node, membership } = access._yay;

		if (node.isRestrictedScopeRoot) return Result({ _nay: { message: "This folder is already a private space." } });
		if (node.archiveOperationId !== null)
			return Result({ _nay: { message: `"${node.name}" is in Trash. Restore it first.` } });

		// The Move finds these three in the background, after the new space exists. Check them now, so a
		// refusal leaves no empty space.
		const parent =
			node.parentId === files_ROOT_ID ? null : await files_saved_placement_db_get_node(ctx.db, node.parentId);
		for (const item of parent ? [node, parent] : [node]) {
			const writable = await files_nodes_db_require_user_writable(ctx, { node: item, userId: userAuth.id });
			if (writable._nay) return Result({ _nay: { message: `"${item.name}": ${writable._nay.message}` } });
		}

		if (node.restrictedScopeNodeId) {
			const manage = await access_control_db_authorize_membership(ctx, {
				userAuth,
				membership,
				permission: "content.permissions.manage",
				fileNode: node,
			});
			if (manage._nay)
				return Result({ _nay: { message: "You need Can manage on this space to move an item out of it." } });
		}

		const name = files_normalize_name("folder", args.name);
		if (name._nay) return Result({ _nay: { message: name._nay.message } });

		const created = (await ctx.runMutation(api.files_nodes.create_folder_node, {
			membershipId: args.membershipId,
			parentId: files_ROOT_ID,
			path: name._yay,
			privateSpace: true,
		})) as create_folder_node_Result;
		if (created._nay) return Result({ _nay: { message: created._nay.message } });
		const spaceId = created._yay.nodeId;

		const moved = (await ctx.runMutation(api.files_transfer.accept_input, {
			membershipId: args.membershipId,
			requestId: args.requestId,
			kind: "move",
			expectedSourceCount: 1,
			sourceIds: [node._id],
			targetParentId: spaceId,
		})) as accept_input_Result;
		// Throw, so the new space goes away too. A returned refusal would keep it.
		if (moved._nay) throw convex_error({ message: moved._nay.message });

		return Result({ _yay: { spaceId, runId: moved._yay.runId } });
	},
});
// #endregion space members

// #region person
/**
 * Whose spaces the caller may look up for another person: every space for the organization owner, and
 * for anybody else only the spaces they manage. Null when they manage none.
 */
async function db_get_people_view(
	ctx: QueryCtx,
	args: { userAuth: { id: Id<"users"> }; membershipId: Id<"organizations_workspaces_users"> },
) {
	const membership = await organizations_db_get_membership(ctx, {
		userId: args.userAuth.id,
		membershipId: args.membershipId,
	});
	if (!membership) return null;
	const authorized = await access_control_db_authorize_membership(ctx, {
		userAuth: args.userAuth,
		membership,
		permission: null,
	});
	if (authorized._nay) return null;
	const { organization } = authorized._yay;

	if (organization.ownerUserId === args.userAuth.id) return { kind: "all" as const, membership, organization };

	const lifetime = await organizations_membership_lifetimes_db_get(ctx, {
		workspaceId: membership.workspaceId,
		userId: args.userAuth.id,
	});
	if (!lifetime?.active) return null;

	const managed = await ctx.db
		.query("files_space_members")
		.withIndex("by_workspace_principal_lifetime_level", (q) =>
			q
				.eq("workspaceId", membership.workspaceId)
				.eq("principal.id", args.userAuth.id)
				.eq("principal.lifetime", lifetime.lifetime)
				.eq("level", "manage"),
		)
		.first();
	return managed ? { kind: "managed" as const, membership, organization, lifetime: lifetime.lifetime } : null;
}

export const get_people_view = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		/**
		 * The person from the page URL. It is any text, so it is not a `users` id yet. Null for no person.
		 */
		person: v.union(v.string(), v.null()),
	},
	returns: v.union(
		v.null(),
		v.object({
			kind: v.union(v.literal("all"), v.literal("managed")),
			organizationOwnerUserId: v.id("users"),
			/**
			 * `person` as an id for the other queries. Null when the text is not a `users` id.
			 */
			personUserId: v.union(v.id("users"), v.null()),
		}),
	),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		const view = userAuth && (await db_get_people_view(ctx, { userAuth, membershipId: args.membershipId }));
		return (
			view && {
				kind: view.kind,
				organizationOwnerUserId: view.organization.ownerUserId,
				personUserId: args.person === null ? null : ctx.db.normalizeId("users", args.person),
			}
		);
	},
});

/**
 * The spaces of one person in this workspace.
 *
 * The owner gets every space of the person. A manager gets every space that manager manages, and
 * `level` is null where the person is not on the list. So each page is full, and it says nothing about
 * other spaces.
 */
export const list_person_spaces = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		userId: v.id("users"),
		paginationOpts: paginationOptsValidator,
	},
	returns: paginationResultValidator(
		v.object({
			spaceId: v.id("files_nodes"),
			name: v.string(),
			inTrash: v.boolean(),
			level: v.union(member_level_validator, v.null()),
		}),
	),
	handler: async (ctx, args) => {
		const refused = { page: [], isDone: true, continueCursor: "" };
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		const view = userAuth && (await db_get_people_view(ctx, { userAuth, membershipId: args.membershipId }));
		if (!view) return refused;

		const { workspaceId } = view.membership;
		const personLifetime = await organizations_membership_lifetimes_db_get(ctx, { workspaceId, userId: args.userId });
		if (!personLifetime?.active) return refused;

		const listed =
			view.kind === "all"
				? ctx.db
						.query("files_space_members")
						.withIndex("by_workspace_principal_lifetime_level", (q) =>
							q
								.eq("workspaceId", workspaceId)
								.eq("principal.id", args.userId)
								.eq("principal.lifetime", personLifetime.lifetime),
						)
				: ctx.db
						.query("files_space_members")
						.withIndex("by_workspace_principal_lifetime_level", (q) =>
							q
								.eq("workspaceId", workspaceId)
								.eq("principal.id", userAuth.id)
								.eq("principal.lifetime", view.lifetime)
								.eq("level", "manage"),
						);
		const result = await listed.paginate({
			...args.paginationOpts,
			numItems: Math.min(args.paginationOpts.numItems, SPACE_PAGE_MAX_ITEMS),
		});
		if (files_tree_db_page_needs_split(result, SPACE_PAGE_MAX_ITEMS)) return files_tree_db_page_split_required(result);

		const page = [];
		for (const row of result.page) {
			const space = await files_saved_placement_db_get_node(ctx.db, row.spaceId);
			// The permanent delete removes the member rows before the folder, so the folder is always here.
			if (!space) continue;
			const member =
				view.kind === "all"
					? row
					: await ctx.db
							.query("files_space_members")
							.withIndex("by_space_principal", (q) => q.eq("spaceId", row.spaceId).eq("principal.id", args.userId))
							.unique();
			page.push({
				spaceId: space._id,
				name: space.name,
				inTrash: space.archiveOperationId !== null,
				level:
					member?.principal.kind === "user" && member.principal.lifetime === personLifetime.lifetime
						? member.level
						: null,
			});
		}
		return { ...result, page };
	},
});
// #endregion person

// #region public flag

/**
 * Turn the public flag of one file on or off. Both need "edit" on the file: a person who can edit an
 * image can already upload a copy of it into a linked document.
 */
export const set_node_public = mutation({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		nodeId: v.id("files_nodes"),
		enabled: v.boolean(),
	},
	returns: v_result({ _yay: v.object({ public: v.boolean() }) }),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_sharing_write", key: userAuth.id });
		if (rateLimit) {
			return Result({ _nay: { message: rateLimit.message } });
		}

		// An anonymous account cannot publish, like the public link.
		if (args.enabled && userAuth.isAnonymous) {
			return Result({ _nay: { message: "Sign in to make files public" } });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		const node = await files_saved_placement_db_get_node(ctx.db, args.nodeId);
		if (!node || node.organizationId !== membership.organizationId || node.workspaceId !== membership.workspaceId) {
			return Result({ _nay: { message: "Not found" } });
		}

		const authorized = await access_control_db_authorize_membership(ctx, { userAuth, membership, permission: null });
		if (authorized._nay) {
			return authorized;
		}
		const checker = access_control_create_file_checker(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			subject: { kind: "user", userId: userAuth.id, plugin: null },
		});
		if (!(await checker.can(node, "content.write"))) {
			return Result({ _nay: { message: "Permission denied" } });
		}
		// Nobody publishes content they cannot read themselves.
		if (args.enabled && !(await checker.can(node, "content.read"))) {
			return Result({
				_nay: {
					message: `You need "${access_control_PERMISSION_CATALOG["content.read"].label}" on this file to make it public`,
				},
			});
		}

		return await files_sharing_db_set_node_public(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			node,
			enabled: args.enabled,
		});
	},
});

// #endregion public flag

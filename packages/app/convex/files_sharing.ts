// Space membership applies to the whole top-level folder.
import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v } from "convex/values";
import { doc } from "convex-helpers/validators";
import type { Id } from "./_generated/dataModel.js";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { mutation } from "./functions.ts";
import {
	access_control_create_file_checker,
	access_control_db_authorize_membership,
	access_control_db_authorize_node,
	access_control_db_has_permission,
} from "./access_control.ts";
import { files_sharing_db_set_node_public } from "./files_sharing_db.ts";
import { organizations_db_get_membership, organizations_membership_lifetimes_db_get } from "./organizations_memberships_db.ts";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import { files_media_validation_db_advance_version } from "./files_media_validation.ts";
import { rate_limiter_limit_by_key } from "./rate_limiter.ts";
import app_convex_schema from "./schema.ts";
import { v_result } from "../server/convex-utils.ts";
import { files_share_links_db_is_selected } from "../server/files-share-links.ts";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";
import { files_saved_placement_db_get_node } from "../server/files-saved-placement.ts";
import { Result } from "common/errors-as-values-utils.ts";
import { access_control_PERMISSION_CATALOG, type access_control_Permission } from "../shared/access-control.ts";
import { files_is_inline_media_content_type } from "../shared/files.ts";

export const experimental_reuseContext = true;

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
			spaceId: v.union(v.id("files_nodes"), v.null()),
			inTrash: v.boolean(),
			canManage: v.boolean(),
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

		return {
			nodeId: node._id,
			nodePath: node.path,
			nodeName: node.name,
			nodeKind: node.kind,
			spaceId: node.restrictedScopeNodeId,
			inTrash: node.archiveOperationId !== null,
			organizationOwnerUserId: organization.ownerUserId,
			callerUserId: userAuth.id,
			canManage,
			link,
			public: publicFlag,
		};
	},
});

const memberLevel = doc(app_convex_schema, "files_space_members").fields.level;
const spaceArgs = { membershipId: v.id("organizations_workspaces_users"), nodeId: v.id("files_nodes") };

export const list_space_members = query({
	args: { ...spaceArgs, paginationOpts: paginationOptsValidator },
	returns: paginationResultValidator(v.object({ userId: v.id("users"), name: v.string(), level: memberLevel })),
	handler: async (ctx, args) => {
		const refused = { page: [], isDone: true, continueCursor: "" };
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) return refused;
		const access = await authorize_node_sharing(ctx, { ...args, userAuth, permission: "content.permissions.manage" });
		if (access._nay || !access._yay.node.isRestrictedScopeRoot) return refused;
		const { membership, organization } = access._yay;
		const result = await ctx.db
			.query("files_space_members")
			.withIndex("by_space_principal", (q) => q.eq("spaceId", args.nodeId))
			.paginate({ ...args.paginationOpts, numItems: Math.min(args.paginationOpts.numItems, 25) });
		const page = [];
		for (const { principal, level } of result.page) {
			if (principal.kind !== "user" || principal.id === organization.ownerUserId) continue;
			const lifetime = await organizations_membership_lifetimes_db_get(ctx, {
				workspaceId: membership.workspaceId,
				userId: principal.id,
			});
			if (!lifetime?.active || !lifetime.membershipId || lifetime.lifetime !== principal.lifetime) continue;
			const person = await ctx.db.get("organizations_workspaces_users", lifetime.membershipId);
			if (person?.active) page.push({ userId: principal.id, name: person.displayName, level });
		}
		return { ...result, page };
	},
});

export const set_space_member = mutation({
	args: { ...spaceArgs, userId: v.id("users"), level: v.union(memberLevel, v.null()), addOnly: v.optional(v.boolean()) },
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) return Result({ _nay: { message: "Unauthenticated" } });
		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_sharing_write", key: userAuth.id });
		if (rateLimit) return Result({ _nay: { message: rateLimit.message } });
		const access = await authorize_node_sharing(ctx, { ...args, userAuth, permission: "content.permissions.manage" });
		if (access._nay) return access;
		const { node, organization, membership } = access._yay;
		if (!node.isRestrictedScopeRoot || node.parentId !== "root" || node.archiveOperationId !== null)
			return Result({ _nay: { message: "Choose a live private space." } });
		if (args.userId === organization.ownerUserId)
			return Result({ _nay: { message: "The organization owner always has access." } });
		// The acting manager must still have access at commit, including when two managers remove each other.
		if (args.userId === userAuth.id)
			return Result({ _nay: { message: "Ask another manager to change your access." } });
		const existing = await ctx.db
			.query("files_space_members")
			.withIndex("by_space_principal", (q) => q.eq("spaceId", args.nodeId).eq("principal.id", args.userId))
			.unique();
		const tenant = { organizationId: membership.organizationId, workspaceId: membership.workspaceId };
		if (args.level === null) {
			if (existing) await ctx.db.delete("files_space_members", existing._id);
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

// The Files sidebar reads this list on every cold open. Keep the public view's rich text code out.
import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v } from "convex/values";
import { doc } from "convex-helpers/validators";
import { query } from "./_generated/server.js";
import {
	access_control_db_authorize_membership,
	access_control_db_filter_readable_file_nodes,
} from "./access_control.ts";
import { files_share_links_MAX_PER_WORKSPACE } from "./files_share_links_db.ts";
import {
	files_nodes_db_get_tree_reader,
	files_tree_db_page_needs_split,
	files_tree_db_page_split_required,
} from "./files_tree_db.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import app_convex_schema from "./schema.ts";
import { files_saved_placement_db_get_node } from "../server/files-saved-placement.ts";
import { files_share_links_db_is_selected } from "../server/files-share-links.ts";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";

export const experimental_reuseContext = true;

const SPACE_LINKS_PAGE_MAX_ITEMS = 25;

/**
 * List the public links of one workspace, one item for each linked file the caller may read. The Files
 * tree marks these files, and the `file.link:public` search filter lists them.
 *
 * It never returns the token. Only a manager of the file gets it, from `get_node_share_state`. The
 * browser takes names and paths from its own tree rows.
 */
export const list_workspace_links = query({
	args: { membershipId: v.id("organizations_workspaces_users") },
	returns: v.union(
		v.null(),
		v.array(
			v.object({
				nodeId: doc(app_convex_schema, "files_share_links").fields.nodeId,
				createdBy: doc(app_convex_schema, "files_share_links").fields.createdBy,
				createdAt: doc(app_convex_schema, "files_share_links").fields.createdAt,
			}),
		),
	),
	handler: async (ctx, args) => {
		// Answer the same members as the Files tree, including one who was only given single files.
		const reader = await files_nodes_db_get_tree_reader(ctx, { membershipId: args.membershipId });
		if (!reader) {
			return null;
		}
		const { userAuth, membership } = reader;

		// `set_node_share_link` keeps at most this many links in a workspace.
		const stored = await ctx.db
			.query("files_share_links")
			.withIndex("by_organization_workspace_node", (q) =>
				q.eq("organizationId", membership.organizationId).eq("workspaceId", membership.workspaceId),
			)
			.take(files_share_links_MAX_PER_WORKSPACE);
		const links = (
			await Promise.all(
				stored.map(async (link) => ((await files_share_links_db_is_selected(ctx.db, link)) ? link : null)),
			)
		).filter((link) => link !== null);

		// The link doc keeps the file's space. A Move into another space deletes the link in the same
		// write, so the space is current.
		const readable = await access_control_db_filter_readable_file_nodes(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			subject: { kind: "user", userId: userAuth.id, plugin: null },
			nodes: links.map((link) => ({
				_id: link.nodeId,
				restrictedScopeNodeId: link.restrictedScopeNodeId,
				createdBy: link.createdBy,
				createdAt: link.createdAt,
			})),
		});

		return readable.map((link) => ({ nodeId: link._id, createdBy: link.createdBy, createdAt: link.createdAt }));
	},
});

/**
 * List the public links of one private space, or of General when `spaceId` is null, for the people who
 * can turn them off there.
 *
 * It never returns the token.
 */
export const list_space_links = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		spaceId: v.union(v.id("files_nodes"), v.null()),
		paginationOpts: paginationOptsValidator,
	},
	returns: paginationResultValidator(
		v.object({
			nodeId: doc(app_convex_schema, "files_share_links").fields.nodeId,
			name: v.string(),
			path: v.string(),
			createdBy: doc(app_convex_schema, "files_share_links").fields.createdBy,
			createdAt: doc(app_convex_schema, "files_share_links").fields.createdAt,
		}),
	),
	handler: async (ctx, args) => {
		const refused = { page: [], isDone: true, continueCursor: "" };
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		const membership =
			userAuth &&
			(await organizations_db_get_membership(ctx, { userId: userAuth.id, membershipId: args.membershipId }));
		if (!membership) return refused;
		const space = args.spaceId ? await files_saved_placement_db_get_node(ctx.db, args.spaceId) : null;
		if (
			args.spaceId &&
			(!space?.isRestrictedScopeRoot ||
				space.organizationId !== membership.organizationId ||
				space.workspaceId !== membership.workspaceId)
		)
			return refused;
		// The list has names and paths, so it needs read too. An old custom role can have manage without read.
		for (const permission of ["content.read", "content.permissions.manage"] as const) {
			const authorized = await access_control_db_authorize_membership(ctx, {
				userAuth,
				membership,
				permission,
				...(space ? { fileNode: space } : {}),
			});
			if (authorized._nay) return refused;
		}

		const result = await ctx.db
			.query("files_share_links")
			.withIndex("by_organization_workspace_scope", (q) =>
				q
					.eq("organizationId", membership.organizationId)
					.eq("workspaceId", membership.workspaceId)
					.eq("restrictedScopeNodeId", args.spaceId),
			)
			.paginate({
				...args.paginationOpts,
				numItems: Math.min(args.paginationOpts.numItems, SPACE_LINKS_PAGE_MAX_ITEMS),
			});
		if (files_tree_db_page_needs_split(result, SPACE_LINKS_PAGE_MAX_ITEMS))
			return files_tree_db_page_split_required(result);

		const page = [];
		for (const link of result.page) {
			// A Move that just ended leaves dead links until its cleanup runs. `set_node_share_link` keeps
			// at most 500 links in a workspace, so this skip stays small.
			if (!(await files_share_links_db_is_selected(ctx.db, link))) continue;
			const node = await files_saved_placement_db_get_node(ctx.db, link.nodeId);
			if (!node) continue;
			page.push({
				nodeId: node._id,
				name: node.name,
				path: node.path,
				createdBy: link.createdBy,
				createdAt: link.createdAt,
			});
		}
		return { ...result, page };
	},
});

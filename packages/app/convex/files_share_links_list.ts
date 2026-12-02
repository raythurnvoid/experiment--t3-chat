// The Files sidebar reads this list on every cold open. Keep the public view's rich text code out.
import { v } from "convex/values";
import { doc } from "convex-helpers/validators";
import { query } from "./_generated/server.js";
import { access_control_db_filter_readable_file_nodes } from "./access_control.ts";
import { files_share_links_MAX_PER_WORKSPACE } from "./files_share_links_db.ts";
import { files_nodes_db_get_tree_reader } from "./files_tree_db.ts";
import app_convex_schema from "./schema.ts";
import { files_share_links_db_is_selected } from "../server/files-share-links.ts";

export const experimental_reuseContext = true;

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

		// The link doc keeps the file's restricted scope. The hooks that change a file's scope delete its
		// link in the same write, so the scope is current. The check still reads each node for its added
		// people.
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

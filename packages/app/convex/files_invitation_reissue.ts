// Temporary operator tools for the switch to invitations. No app code calls them.
//
// Delete this file, its test and the `by_invitation_audit` index after the switch, then regenerate `_generated/api.d.ts`.

import { v } from "convex/values";
import { doc } from "convex-helpers/validators";

import type { Id } from "./_generated/dataModel.js";
import { internalQuery } from "./_generated/server.js";
import { internalMutation } from "./functions.ts";
import app_convex_schema from "./schema.ts";
import { v_result } from "../server/convex-utils.ts";
import { files_saved_placement_db_get_node } from "../server/files-saved-placement.ts";
import { files_sort_invitation_key } from "../server/server-utils.ts";
import { Result } from "common/errors-as-values-utils.ts";
import { access_control_FILE_SHARE_PERMISSIONS, access_control_is_system_role } from "../shared/access-control.ts";

const AUDIT_PAGE_SIZE = 200;
const REISSUED_LABEL = "Shared item";

const grant_fields = doc(app_convex_schema, "access_control_permission_grants").fields;

/**
 * Give one older Read grant its invitation. The operator passes the exact grant and the facts that were
 * approved for it. Any difference refuses and writes nothing.
 *
 * Never look for a similar grant here. A revoked grant must stay revoked.
 *
 * A person who deleted their account is refused, but can still come back for some days with the same grants.
 * So never skip such a grant in the audit. Wait until the person is back or the grant is deleted.
 */
export const reissue = internalMutation({
	args: {
		grantId: v.id("access_control_permission_grants"),
		approved: v.object({
			organizationId: v.id("organizations"),
			// A new owner must approve again.
			ownerUserId: v.id("users"),
			workspaceId: v.id("organizations_workspaces"),
			nodeId: v.id("files_nodes"),
			root: v.union(v.literal("restricted"), v.literal("added_people")),
			// Only people and roles have invitations. Accounts have none.
			principal: v.union(
				v.object({ kind: v.literal("user"), userId: v.id("users") }),
				v.object({
					kind: v.literal("role"),
					role: doc(app_convex_schema, "access_control_role_assignments").fields.role,
				}),
			),
			// Every permission this person or role holds on the file, in any order.
			permissions: v.array(grant_fields.permission),
		}),
	},
	returns: v_result({ _yay: v.object({ invitedAt: v.number() }) }),
	handler: async (ctx, args) => {
		const { organizationId, workspaceId, nodeId, principal } = args.approved;

		const grant = await ctx.db.get("access_control_permission_grants", args.grantId);
		if (!grant) return Result({ _nay: { message: "This grant was revoked" } });
		if (grant.organizationId !== organizationId || grant.workspaceId !== workspaceId)
			return Result({ _nay: { message: "This grant is in another workspace" } });
		if (grant.resourceKind !== "file" || grant.resourceId !== String(nodeId))
			return Result({ _nay: { message: "This grant is for another item" } });
		if (grant.permission !== "content.read") return Result({ _nay: { message: "This grant is not a Read grant" } });
		if (
			grant.principalKind !== principal.kind ||
			grant.userId !== (principal.kind === "user" ? principal.userId : undefined) ||
			grant.role !== (principal.kind === "role" ? principal.role : undefined)
		)
			return Result({ _nay: { message: "This grant is for another person or role" } });

		const organization = await ctx.db.get("organizations", organizationId);
		if (organization?.ownerUserId !== args.approved.ownerUserId)
			return Result({ _nay: { message: "The organization owner changed" } });

		// A file in the Trash keeps its grants. Without a date here, its invitation would be missing after Restore.
		const node = await files_saved_placement_db_get_node(ctx.db, nodeId);
		if (!node || node.purgeRunId || node.organizationId !== organizationId || node.workspaceId !== workspaceId)
			return Result({ _nay: { message: "This item no longer exists" } });
		const root =
			node.restrictedScopeNodeId === nodeId
				? "restricted"
				: node.extendedScopeNodeId === nodeId && node.parentExtendedScopeNodeId !== undefined
					? "added_people"
					: null;
		if (root !== args.approved.root) return Result({ _nay: { message: "The sharing of this item changed" } });

		if (principal.kind === "user") {
			const membership = await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_active_user_organization_workspace", (q) =>
					q
						.eq("active", true)
						.eq("userId", principal.userId)
						.eq("organizationId", organizationId)
						.eq("workspaceId", workspaceId),
				)
				.first();
			if (!membership) return Result({ _nay: { message: "This person is not an active member" } });
		} else if (!access_control_is_system_role(principal.role)) {
			// A role without holders is fine. The next holder gets this invitation.
			const roleId = ctx.db.normalizeId("access_control_roles", principal.role);
			const role = roleId ? await ctx.db.get("access_control_roles", roleId) : null;
			if (role?.organizationId !== organizationId) return Result({ _nay: { message: "This role no longer exists" } });
		}

		const grants =
			principal.kind === "user"
				? ctx.db
						.query("access_control_permission_grants")
						.withIndex("by_organization_workspace_resource_user_permission", (q) =>
							q
								.eq("organizationId", organizationId)
								.eq("workspaceId", workspaceId)
								.eq("resourceKind", "file")
								.eq("resourceId", String(nodeId))
								.eq("principalKind", "user")
								.eq("userId", principal.userId),
						)
				: ctx.db
						.query("access_control_permission_grants")
						.withIndex("by_organization_workspace_resource_role_permission", (q) =>
							q
								.eq("organizationId", organizationId)
								.eq("workspaceId", workspaceId)
								.eq("resourceKind", "file")
								.eq("resourceId", String(nodeId))
								.eq("principalKind", "role")
								.eq("role", principal.role),
						);
		// One grant per permission. One more than that shows a duplicate.
		const permissions = (await grants.take(access_control_FILE_SHARE_PERMISSIONS.length + 1)).map(
			(grant) => grant.permission,
		);
		if (permissions.sort().join() !== [...args.approved.permissions].sort().join())
			return Result({ _nay: { message: "The access level changed" } });

		// Keep the saved date when the reply was lost and the operator tries again.
		if (grant.invitedAt !== undefined && grant.invitationLabel !== undefined && grant.invitationKey !== undefined)
			return Result({ _yay: { invitedAt: grant.invitedAt } });
		if (grant.invitedAt !== undefined || grant.invitationLabel !== undefined || grant.invitationKey !== undefined)
			return Result({ _nay: { message: "This invitation is incomplete" } });

		// No right changes, so keep `updatedAt` and do not advance the access version.
		const invitedAt = Date.now();
		await ctx.db.patch("access_control_permission_grants", grant._id, {
			invitedAt,
			invitationLabel: REISSUED_LABEL,
			invitationKey: files_sort_invitation_key(REISSUED_LABEL),
		});
		return Result({ _yay: { invitedAt } });
	},
});

/**
 * Check one page of the file Reads of people or roles, in every workspace. Each of them must have a
 * complete invitation. Run both kinds from a null cursor to the end.
 *
 * The audit passes when no page lists a grant and the last page returns `undatedGrantId: null`.
 */
export const audit = internalQuery({
	args: {
		principalKind: v.union(v.literal("user"), v.literal("role")),
		cursor: v.union(v.string(), v.null()),
	},
	returns: v.object({
		checkedCount: v.number(),
		missingGrantIds: v.array(v.id("access_control_permission_grants")),
		partialGrantIds: v.array(v.id("access_control_permission_grants")),
		invalidGrantIds: v.array(v.id("access_control_permission_grants")),
		undatedGrantId: v.union(v.id("access_control_permission_grants"), v.null()),
		cursor: v.union(v.string(), v.null()),
	}),
	handler: async (ctx, args) => {
		const page = await ctx.db
			.query("access_control_permission_grants")
			.withIndex("by_invitation_audit", (q) =>
				q.eq("resourceKind", "file").eq("permission", "content.read").eq("principalKind", args.principalKind),
			)
			.paginate({ cursor: args.cursor, numItems: AUDIT_PAGE_SIZE });

		const missingGrantIds: Id<"access_control_permission_grants">[] = [];
		const partialGrantIds: Id<"access_control_permission_grants">[] = [];
		const invalidGrantIds: Id<"access_control_permission_grants">[] = [];
		for (const { _id, invitedAt, invitationLabel, invitationKey } of page.page) {
			if (invitedAt === undefined && invitationLabel === undefined && invitationKey === undefined)
				missingGrantIds.push(_id);
			else if (invitedAt === undefined || invitationLabel === undefined || invitationKey === undefined)
				partialGrantIds.push(_id);
			// The list reads dates from 0 up and searches by this key.
			else if (!(invitedAt >= 0) || !invitationLabel || invitationKey !== files_sort_invitation_key(invitationLabel))
				invalidGrantIds.push(_id);
		}

		// Grants without a date come first. An older request can add one behind the cursor, so read that place
		// again on the last page.
		const undated = page.isDone
			? await ctx.db
					.query("access_control_permission_grants")
					.withIndex("by_invitation_audit", (q) =>
						q
							.eq("resourceKind", "file")
							.eq("permission", "content.read")
							.eq("principalKind", args.principalKind)
							.eq("invitedAt", undefined),
					)
					.first()
			: null;
		return {
			checkedCount: page.page.length,
			missingGrantIds,
			partialGrantIds,
			invalidGrantIds,
			undatedGrantId: undated?._id ?? null,
			cursor: page.isDone ? null : page.continueCursor,
		};
	},
});

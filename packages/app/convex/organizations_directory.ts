import { v } from "convex/values";
import { doc } from "convex-helpers/validators";
import { query } from "./_generated/server.js";
import type { Id } from "./_generated/dataModel";
import { server_convex_get_user_fallback_to_anonymous, should_never_happen } from "../server/server-utils.ts";
import { convex_error } from "../server/convex-utils.ts";
import {
	organizations_list_sort_workspaces_for_organization,
	organizations_list_sort_organizations,
	organizations_name_autofix_and_validate,
} from "../shared/organizations.ts";
import app_convex_schema from "./schema.ts";
import { access_control_db_resolve_effective_permissions } from "./access_control.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). No mutable module-level state allowed here.
export const experimental_reuseContext = true;

export const list = query({
	args: {},
	returns: v.object({
		organizations: v.array(doc(app_convex_schema, "organizations")),
		organizationIdsWorkspacesDict: v.record(
			v.id("organizations"),
			v.array(doc(app_convex_schema, "organizations_workspaces")),
		),
		// What the caller may do in each workspace listed above, so the switcher can hide buttons the
		// server would refuse. `"all"` means the caller is the organization owner.
		//
		// This travels with the list instead of being its own query, even though our guidelines
		// normally prefer separate queries. Two reasons. The switcher draws every organization and
		// workspace at once, so a separate query would mean either one call per membership, or a second
		// round trip that makes the buttons appear after the names. And the price of joining them is
		// that this query re-runs when a role changes — which is exactly when the switcher's old
		// answer is wrong anyway.
		workspaceIdsPermissionsDict: v.record(
			v.id("organizations_workspaces"),
			v.union(v.literal("all"), v.array(doc(app_convex_schema, "access_control_permission_grants").fields.permission)),
		),
	}),
	handler: async (ctx) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			throw convex_error({ message: "Unauthenticated" });
		}
		const memberships = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_active_user_organization_workspace", (q) => q.eq("active", true).eq("userId", userAuth.id))
			.collect();

		const workspaceIdsByOrganization = new Map<Id<"organizations">, Set<Id<"organizations_workspaces">>>();
		for (const membership of memberships) {
			let workspaceIds = workspaceIdsByOrganization.get(membership.organizationId);
			if (!workspaceIds) {
				workspaceIds = new Set();
				workspaceIdsByOrganization.set(membership.organizationId, workspaceIds);
			}
			workspaceIds.add(membership.workspaceId);
		}

		const organizationsUnsorted = await Promise.try(async () => {
			const organizationsPromises = [];

			for (const organizationId of workspaceIdsByOrganization.keys()) {
				organizationsPromises.push(ctx.db.get("organizations", organizationId));
			}

			const organizations = [];
			for (const organizationPromise of organizationsPromises) {
				const organization = await organizationPromise;

				if (organization) {
					organizations.push(organization);
				}
			}

			return organizations;
		});

		// Presentation order: default organization first, then locale-aware name (+ `_id` tiebreaker). Workspace docs per organization: organization primary first (`defaultWorkspaceId` / `default` flag), then the same name rule.
		const organizations = organizations_list_sort_organizations(organizationsUnsorted);

		const organizationIdsWorkspacesDict = Object.fromEntries(
			await Promise.all(
				organizations.map(async (organization) => {
					const organizationId = organization._id;
					const workspaceIds = workspaceIdsByOrganization.get(organizationId);

					if (!workspaceIds) {
						const errorMessage = "Workspace ids not found for organization";
						const errorData = { organizationId };
						console.error(errorMessage, errorData);
						throw should_never_happen(errorMessage, errorData);
					}

					const workspacesPromises = [];
					for (const workspaceId of workspaceIds) {
						workspacesPromises.push(ctx.db.get("organizations_workspaces", workspaceId));
					}

					const workspaces = [];
					for (const workspacePromise of workspacesPromises) {
						const workspace = await workspacePromise;
						if (workspace !== null) {
							workspaces.push(workspace);
						}
					}

					const workspacesSorted = organizations_list_sort_workspaces_for_organization(organization, workspaces);

					return [organizationId, workspacesSorted] as const;
				}),
			),
		);

		const workspaceIdsPermissionsDict = Object.fromEntries(
			await Promise.all(
				organizations.flatMap((organization) =>
					(organizationIdsWorkspacesDict[organization._id] ?? []).map(async (workspace) => {
						const defaultWorkspaceId = organization.defaultWorkspaceId;
						// Do not use this workspace id as a stand-in for the default one. Organization-wide
						// permissions only work from the default workspace, so that would make a role that
						// exists only in this workspace look organization-wide. Report nothing instead and
						// let the server refuse the action.
						if (!defaultWorkspaceId) {
							console.error("organization.defaultWorkspaceId is not set", { organizationId: organization._id });
							return [workspace._id, []] as const;
						}

						const permissions = await access_control_db_resolve_effective_permissions(ctx, {
							organizationId: organization._id,
							workspaceId: workspace._id,
							defaultWorkspaceId,
							organizationOwnerUserId: organization.ownerUserId,
							userId: userAuth.id,
						});

						return [workspace._id, permissions === "all" ? "all" : [...permissions]] as const;
					}),
				),
			),
		);

		return {
			organizations,
			organizationIdsWorkspacesDict,
			workspaceIdsPermissionsDict,
		};
	},
});

export const get_membership_by_organization_workspace_name = query({
	args: {
		organizationName: v.string(),
		workspaceName: v.string(),
	},
	returns: v.union(doc(app_convex_schema, "organizations_workspaces_users"), v.null()),
	handler: async (ctx, args) => {
		const user = await server_convex_get_user_fallback_to_anonymous(ctx).then((userAuth) => {
			if (!userAuth) {
				return null;
			}

			return ctx.db.get("users", userAuth.id);
		});

		if (!user) {
			throw convex_error({ message: "Unauthenticated" });
		}

		const organizationNameResult = organizations_name_autofix_and_validate(args.organizationName);
		if (organizationNameResult._nay) {
			return null;
		}

		const workspaceNameResult = organizations_name_autofix_and_validate(args.workspaceName);
		if (workspaceNameResult._nay) {
			return null;
		}

		const memberships = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_active_user_organization_workspace", (q) => q.eq("active", true).eq("userId", user._id))
			.collect();

		const candidateMembershipsPromises = [];
		for (const membership of memberships) {
			candidateMembershipsPromises.push(
				Promise.all([
					ctx.db.get("organizations", membership.organizationId),
					ctx.db.get("organizations_workspaces", membership.workspaceId),
				]).then(([organization, workspace]) => {
					if (!organization || !workspace) {
						return;
					}

					if (workspace.organizationId !== membership.organizationId) {
						return;
					}

					if (organization.name !== organizationNameResult._yay || workspace.name !== workspaceNameResult._yay) {
						return;
					}

					return membership;
				}),
			);
		}

		let foundMembership = null;
		for (const candidateMembershipsPromise of candidateMembershipsPromises) {
			const candidateMembership = await candidateMembershipsPromise;
			if (candidateMembership) {
				foundMembership = candidateMembership;
				break;
			}
		}

		if (!foundMembership) {
			return null;
		}

		return foundMembership;
	},
});

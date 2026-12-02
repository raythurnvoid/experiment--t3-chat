import { internal } from "./_generated/api.js";
import { type MutationCtx } from "./_generated/server.js";
import type { Id } from "./_generated/dataModel";
import { Result } from "common/errors-as-values-utils.ts";
import { quotas_db_ensure, quotas_db_get } from "./quotas.ts";
import {
	organizations_DEFAULT_WORKSPACE_NAME,
	organizations_DEFAULT_ORGANIZATION_NAME,
	organizations_name_autofix_and_validate,
} from "../shared/organizations.ts";
import { organizations_member_names_db_fields } from "./organizations_member_names.ts";

/**
 * Autofix then validate an organization or workspace name.
 *
 * @returns A result containing the normalized name if valid, or an error message if invalid.
 */
export function organizations_validate_name(name: string) {
	return organizations_name_autofix_and_validate(name);
}

export async function organizations_db_create(
	ctx: MutationCtx,
	args: { userId: Id<"users">; name: string; description: string; now: number; default?: boolean },
) {
	const nameResult = organizations_validate_name(args.name);
	if (nameResult._nay) {
		return Result({
			_nay: {
				message: nameResult._nay.message,
			},
		});
	}
	const name = nameResult._yay;

	const isDefault = Boolean(args.default) && name === organizations_DEFAULT_ORGANIZATION_NAME;

	// Allow only default organizations to reuse their global name; user-created organizations stay globally unique.
	const existingOrganization = isDefault
		? null
		: await ctx.db
				.query("organizations")
				.withIndex("by_name", (q) => q.eq("name", name))
				.first();
	if (existingOrganization) {
		return Result({
			_nay: {
				message: "Organization name already exists",
			},
		});
	}

	if (!args.default) {
		// Non-default organization ownership consumes the creator's organization quota.
		const quota = await quotas_db_get(ctx, {
			quotaName: "extra_organizations",
			userId: args.userId,
		});
		const remainingCount = Math.max(0, quota.maxCount - quota.usedCount);
		if (remainingCount <= 0) {
			return Result({
				_nay: {
					message: "Organization quota reached",
				},
			});
		}

		await ctx.db.patch("quotas", quota._id, {
			usedCount: quota.usedCount + 1,
			updatedAt: args.now,
		});
	}

	const organizationId = await ctx.db.insert("organizations", {
		name,
		description: args.description,
		default: args.default ?? false,
		billingMode: "user",
		ownerUserId: args.userId,
		updatedAt: args.now,
	});

	const defaultWorkspaceId = await ctx.db.insert("organizations_workspaces", {
		organizationId,
		name: organizations_DEFAULT_WORKSPACE_NAME,
		description: "",
		default: true,
		pluginInstallAccess: "owner",
		updatedAt: args.now,
	});

	const nameFields = await organizations_member_names_db_fields(ctx, args.userId);

	const updates = [
		ctx.db.patch("organizations", organizationId, {
			defaultWorkspaceId,
		}),

		quotas_db_ensure(ctx, {
			quotaName: "extra_workspaces",
			organizationId,
			now: args.now,
		}),

		quotas_db_ensure(ctx, {
			quotaName: "active_api_credentials",
			userId: args.userId,
			organizationId,
			workspaceId: defaultWorkspaceId,
			now: args.now,
		}),

		// The creator gets no role assignment: being in `organizations.ownerUserId` already gives them
		// everything.
		ctx.db.insert("organizations_workspaces_users", {
			organizationId: organizationId,
			workspaceId: defaultWorkspaceId,
			userId: args.userId,
			active: true,
			pendingOrganizationRemoval: false,
			updatedAt: args.now,
			...nameFields,
		}),
	];

	if (args.default) {
		updates.push(
			ctx.db.patch("users", args.userId, {
				defaultOrganizationId: organizationId,
				defaultWorkspaceId,
			}),
		);
	}

	await Promise.all(updates);

	// Seeding the README needs an action (R2 writes), so it runs right after this mutation.
	await ctx.scheduler.runAfter(0, internal.files_nodes_content.create_home_file, {
		organizationId,
		workspaceId: defaultWorkspaceId,
		userId: args.userId,
	});

	return Result({
		_yay: {
			organizationId,
			defaultWorkspaceId,
			name,
			defaultWorkspaceName: organizations_DEFAULT_WORKSPACE_NAME,
		},
	});
}

export async function organizations_db_ensure_default_organization_and_workspace_for_user(
	ctx: MutationCtx,
	args: { userId: Id<"users">; now: number },
) {
	const user = await ctx.db.get("users", args.userId);
	if (!user) {
		return;
	}

	const defaultOrganization = user.defaultOrganizationId
		? await ctx.db.get("organizations", user.defaultOrganizationId)
		: null;

	if (!defaultOrganization) {
		await organizations_db_create(ctx, {
			userId: args.userId,
			name: organizations_DEFAULT_ORGANIZATION_NAME,
			description: "",
			now: args.now,
			default: true,
		});
	}
}

// Check workspace browser access without loading the runner or file editors.

import { v } from "convex/values";
import { Result } from "common/errors-as-values-utils.ts";
import type { Doc, Id } from "./_generated/dataModel.js";
import { query, type ActionCtx, type QueryCtx, type MutationCtx } from "./_generated/server.js";
import { access_control_db_authorize_membership } from "./access_control.ts";
import { billing_db_check_paid_plan, billing_pick_billed_user_id } from "./billing_db.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";
import { convex_error } from "../server/convex-utils.ts";

/**
 * Check that web mode is on and that the member may use the web browser in this workspace.
 * Web sessions have no file, so this permission is their whole access check.
 */
export async function browser_db_authorize_web_use(
	ctx: QueryCtx | MutationCtx,
	args: { userId: Id<"users">; membership: Doc<"organizations_workspaces_users"> },
) {
	if (process.env.AI_CHAT_BROWSER_ENABLED !== "true") {
		return Result({ _nay: { message: "Browser unavailable" } });
	}
	return await access_control_db_authorize_membership(ctx, {
		userAuth: { id: args.userId },
		membership: args.membership,
		permission: "workspace.browser.use",
	});
}

/**
 * Whether this member can start a web browser here. `enabled` is web mode on plus the
 * `workspace.browser.use` permission. `paidPlan` is the payer's plan: the organization owner in an
 * owner-billed organization, else the member.
 */
export const web_browser_available = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
	},
	returns: v.object({ enabled: v.boolean(), paidPlan: v.boolean() }),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		const user = userAuth ? await ctx.db.get("users", userAuth.id) : null;
		if (!user || (userAuth?.kind === "anonymous" && user.deletedAt !== undefined)) {
			throw convex_error({ message: "Unauthenticated" });
		}

		const membership = await organizations_db_get_membership(ctx, {
			userId: user._id,
			membershipId: args.membershipId,
		});
		if (!membership) {
			return { enabled: false, paidPlan: false };
		}

		const authorized = await browser_db_authorize_web_use(ctx, { userId: user._id, membership });
		const organization = await ctx.db.get("organizations", membership.organizationId);
		if (!organization) {
			return { enabled: false, paidPlan: false };
		}
		const billedUserId = billing_pick_billed_user_id({ userId: user._id, organization });
		const { hasPaidPlan } = await billing_db_check_paid_plan(ctx, { userId: billedUserId });
		return { enabled: !authorized._nay && userAuth?.kind !== "anonymous", paidPlan: hasPaidPlan };
	},
});

export const playwriter_SECRET_KEY_NAME = "BROWSER_REMOTE_SECRETS_ENCRYPTION_KEY";

export function playwriter_allowed_versions() {
	return (process.env.BROWSER_PLAYWRITER_ALLOWED_VERSIONS ?? "")
		.split(",")
		.map((item) => item.trim())
		.filter((item) => item.length <= 32 && /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.-]+)?$/.test(item))
		.slice(0, 16);
}

export function playwriter_enabled() {
	return (
		process.env.AI_CHAT_BROWSER_ENABLED === "true" &&
		process.env.AI_CHAT_PLAYWRITER_ENABLED === "true" &&
		Boolean(
			process.env.BROWSER_RUNNER_URL && process.env.BROWSER_RUNNER_SECRET && process.env[playwriter_SECRET_KEY_NAME],
		) &&
		playwriter_allowed_versions().length > 0
	);
}

export async function playwriter_db_member(args: {
	ctx: QueryCtx | MutationCtx;
	userId: Id<"users">;
	membershipId: Id<"organizations_workspaces_users">;
	use: boolean;
}) {
	const { ctx, use, ...previousArgs } = args;

	const user = await ctx.db.get("users", args.userId);
	if (!user || user.deletedAt !== undefined) return Result({ _nay: { message: "Unauthenticated" } });

	const membership = await organizations_db_get_membership(ctx, previousArgs);
	if (!membership) return Result({ _nay: { message: "Unauthorized" } });

	const workspace = await ctx.db.get("organizations_workspaces", membership.workspaceId);
	if (!workspace || workspace.pluginDataPurgeStartedAt !== undefined)
		return Result({ _nay: { message: "Unauthorized" } });

	if (use) {
		const allowed = await access_control_db_authorize_membership(ctx, {
			userAuth: { id: args.userId },
			membership,
			permission: "workspace.browser.use",
		});
		if (allowed._nay) return allowed;
	}

	return Result({ _yay: membership });
}

export async function playwriter_current_user(ctx: ActionCtx | QueryCtx) {
	const auth = await server_convex_get_user_fallback_to_anonymous(ctx);
	if (!auth) throw convex_error({ message: "Unauthenticated" });
	return auth.id;
}

export const remote_browser_available = query({
	args: { membershipId: v.id("organizations_workspaces_users") },
	returns: v.object({ enabled: v.boolean(), hasSavedConnection: v.boolean() }),
	handler: async (ctx, args) => {
		const userId = await playwriter_current_user(ctx);
		const checked = await playwriter_db_member({ ctx, ...args, userId, use: false });
		if (checked._nay) {
			if (checked._nay.message === "Unauthenticated") throw convex_error(checked._nay);
			return { enabled: false, hasSavedConnection: false };
		}
		const saved = await ctx.db
			.query("playwriter_connections")
			.withIndex("by_owner_organization_workspace", (q) =>
				q
					.eq("ownerId", userId)
					.eq("organizationId", checked._yay.organizationId)
					.eq("workspaceId", checked._yay.workspaceId),
			)
			.order("desc")
			.first();
		const allowed = await playwriter_db_member({ ctx, ...args, userId, use: true });
		return { enabled: playwriter_enabled() && !allowed._nay, hasSavedConnection: Boolean(saved?.encryptedShareId) };
	},
});

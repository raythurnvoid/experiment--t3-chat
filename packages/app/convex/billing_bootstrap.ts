import { v } from "convex/values";
import { doc } from "convex-helpers/validators";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";
import { components } from "./_generated/api.js";
import { query } from "./_generated/server.js";
import app_convex_schema from "./schema.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). No mutable module-level state allowed here.
export const experimental_reuseContext = true;

export const list_products = query({
	args: {},
	handler: async (ctx) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth || userAuth.kind !== "signed_in") {
			return [];
		}

		return await ctx.runQuery(components.polar.lib.listProducts, {});
	},
});

export const get_usage_snapshot = query({
	args: {},
	returns: v.union(v.null(), doc(app_convex_schema, "billing_usage_snapshots")),
	handler: async (ctx) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth || userAuth.kind !== "signed_in") {
			return null;
		}

		const usageSnapshot = await ctx.db
			.query("billing_usage_snapshots")
			.withIndex("by_user", (q) => q.eq("userId", userAuth.id))
			.first();

		return usageSnapshot;
	},
});

export const get_current_user_subscription = query({
	args: {},
	handler: async (ctx) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth || userAuth.kind !== "signed_in") {
			return null;
		}

		const currentSubscription = await ctx.runQuery(components.polar.lib.getCurrentSubscription, {
			userId: userAuth.id,
		});
		if (!currentSubscription) {
			return null;
		}

		const { product, ...subscription } = currentSubscription;
		return subscription;
	},
});

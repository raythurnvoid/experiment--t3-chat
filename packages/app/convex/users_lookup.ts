import { v } from "convex/values";
import { doc } from "convex-helpers/validators";
import { internalQuery } from "./_generated/server.js";
import app_convex_schema from "./schema.ts";

export const get = internalQuery({
	args: {
		userId: v.string(),
	},
	returns: v.union(doc(app_convex_schema, "users"), v.null()),
	handler: async (ctx, args) => {
		const userId = ctx.db.normalizeId("users", args.userId);
		if (!userId) {
			return null;
		}
		return await ctx.db.get("users", userId);
	},
});

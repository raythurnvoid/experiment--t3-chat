import { v } from "convex/values";
import { internalQuery } from "./_generated/server.js";

// A deletion action that started on the bridge can still ask whether it should wait.
export const status = internalQuery({ args: {}, returns: v.null(), handler: () => null });

import type { MutationCtx, QueryCtx } from "../convex/_generated/server.js";
import type { Doc, TableNames } from "../convex/_generated/dataModel.js";
import { convex_error } from "./convex-utils.ts";

export const files_draft_split_message = "Draft edits are briefly paused. Try again in a moment.";
export const files_draft_split_PAUSE_MS = 180_000;

export async function files_draft_split_db_reopen(ctx: MutationCtx, run: Doc<"files_draft_split_runs">) {
	const endedAt = Date.now();
	await ctx.db.patch("files_draft_split_runs", run._id, {
		...(run.pausedAt === null ? {} : { lastPause: { startedAt: run.pausedAt, auditedAt: run.auditedAt, endedAt } }),
		phase: "prepare",
		pausedAt: null,
		auditedAt: null,
		version: 0,
		auditVersion: null,
		step: 0,
		cursor: null,
		rows: 0,
	});
	return endedAt;
}

export async function files_draft_split_paused(ctx: QueryCtx) {
	const run = await ctx.db.query("files_draft_split_runs").unique();
	return run !== null && run.phase !== "prepare";
}

// A late action can reach a write after passing an earlier availability check.
// Refuse the whole transaction if a caller missed the busy reply at its entry point.
export function files_draft_split_db(ctx: MutationCtx) {
	const db = ctx.db;
	let state: ReturnType<typeof read> | undefined;
	let changed: Promise<void> | undefined;
	const read = () => db.query("files_draft_split_runs").unique();
	return new Proxy(db, {
		get(target, key) {
			const method = Reflect.get(target, key);
			if (!["insert", "patch", "replace", "delete"].includes(String(key)))
				return typeof method === "function" ? method.bind(target) : method;
			return async (...args: unknown[]) => {
				const table = args[0] as TableNames;
				const source = table === "files_plain_text_chunks" || table === "files_metadata_docs";
				if (source || table === "files_pending_updates" || (table === "files_move_cohorts" && key === "insert")) {
					const run = await (state ??= read());
					if (run && (run.phase !== "prepare" || (source && run.version === (run.auditVersion ?? 0)))) {
						const row = key === "insert" ? args[1] : source ? await db.get(table, args[1] as never) : null;
						if (!source || (row as { sourceKind?: string } | null)?.sourceKind === "pending") {
							if (run.phase !== "prepare") throw convex_error({ message: files_draft_split_message });
							// Only a private search doc can invalidate the copy.
							await (changed ??= db.patch("files_draft_split_runs", run._id, { version: run.version + 1 }));
						}
					}
				}
				return Reflect.apply(method, target, args);
			};
		},
	});
}

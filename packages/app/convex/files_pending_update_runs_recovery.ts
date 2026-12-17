import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import { internalMutation } from "./functions.ts";
import { activities_db_require_by_source_id } from "./activities_db.ts";
import { files_move_reservations_db_pause_worker } from "../server/files-move-reservations.ts";
import {
	files_pending_update_runs_ATTEMPT_TIMEOUT_MS as ATTEMPT_TIMEOUT_MS,
	files_pending_update_runs_MAX_ATTEMPTS as MAX_ATTEMPTS,
	files_pending_update_runs_db_get_membership as db_get_run_membership,
	files_pending_update_runs_db_resume_parked,
} from "./files_pending_update_runs_db.ts";

export const experimental_reuseContext = true;

export const recover = internalMutation({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		const now = Date.now();
		for (const step of ["uploading", "planning", "running"] as const) {
			const runs = await ctx.db
				.query("files_pending_update_runs")
				.withIndex("by_step_updatedAt", (q) => q.eq("step", step).lte("updatedAt", now - ATTEMPT_TIMEOUT_MS))
				.take(32);
			for (const run of runs) {
				const activity = await activities_db_require_by_source_id(ctx, run._id);
				// A review parked behind a Move has no live step. The Move's release wakes it, and the Activity
				// sweep keeps its deadline ahead. Resume it here only if the Move left and its wake was lost.
				const waiter = await ctx.db
					.query("files_move_waiters")
					.withIndex("by_worker", (q) => q.eq("worker.kind", "review").eq("worker.id", run._id))
					.unique();
				if (
					waiter?.worker.kind === "review" &&
					waiter.worker.fence === run.fence &&
					(!run.queueWait || activity.deadlineAt > now)
				) {
					await ctx.db.patch("files_pending_update_runs", run._id, { updatedAt: now });
					if (
						!(await files_move_reservations_db_pause_worker(ctx, {
							worker: waiter.worker,
							check: { wholeWorkspace: run },
						}))
					)
						await files_pending_update_runs_db_resume_parked(ctx, { runId: run._id, fence: run.fence });
					continue;
				}
				// A Review that waits in the index queue checks the queue in its own advance. That check reads
				// docs that every index step writes, so here it would make this whole batch lose write conflicts.
				if (activity.deadlineAt <= now && run.queueWait && step === "running")
					await ctx.scheduler.runAfter(0, internal.files_pending_update_runs.advance, { runId: run._id });
				else if (activity.deadlineAt <= now || !(await db_get_run_membership(ctx, run))) {
					await ctx.runMutation(internal.files_pending_update_runs.stop_recovered_run, {
						runId: run._id,
						reason: activity.deadlineAt <= now ? "timeout" : "permission",
						now,
					});
				} else if (step === "uploading" && run.singleSaveInput) {
					await ctx.scheduler.runAfter(0, internal.files_pending_update_runs.append_single_save_input, {
						runId: run._id,
						fence: run.fence,
						offset: run.itemCount,
					});
				} else if (step === "planning") {
					if (run.planningAttempts < MAX_ATTEMPTS) {
						await ctx.db.patch("files_pending_update_runs", run._id, {
							fence: run.fence + 1,
							planningAttempts: run.planningAttempts + 1,
							updatedAt: now,
						});
						await ctx.scheduler.runAfter(0, internal.files_pending_update_runs.plan, {
							runId: run._id,
							fence: run.fence + 1,
						});
					} else
						await ctx.runMutation(internal.files_pending_update_runs.fail_plan, {
							runId: run._id,
							fence: run.fence,
							code: "attempt_expired",
							message: "Review planning did not finish. Start a new review.",
							unreviewedIds: [],
						});
				} else if (run.queueWait)
					await files_pending_update_runs_db_resume_parked(ctx, { runId: run._id, fence: run.fence });
				else if (step === "running")
					await ctx.scheduler.runAfter(0, internal.files_pending_update_runs.advance, { runId: run._id });
			}
		}
		return null;
	},
});

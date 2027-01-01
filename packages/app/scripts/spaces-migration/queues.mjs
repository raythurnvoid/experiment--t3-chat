import { BaseConvexClient } from "convex/browser";
import { readFileSync } from "node:fs";

/**
 * These two timers only clear old data. They never read files or access. Their code and arguments are the
 * same before and after the switch, so they may wait through the switch. If one is lost, nothing stays behind:
 *
 * - Bash results of the chat, 7 days after the command. The daily cron cleanup_expired_bash_results also clears them.
 * - Saved answers to plugin grant requests, after 24 hours. Each run clears all expired answers, and each new
 *   request starts another timer. A plugin that runs twice a day always has some of them waiting.
 *
 * Keep the exact names. Every other open job still stops the switch.
 */
const allowed_timers = ["ai_chat_files.js:expire_bash_invocation_result", "plugins_service_grant_requests.js:cleanup"];

export function is_allowed_timer(componentPath, row) {
	return componentPath === "" && allowed_timers.includes(row.udfPath) && row.state.type === "pending";
}

// As in convex/src/cli/lib/run.ts, query system tables through a subscription.
// A separate client per component keeps identical table queries separate.
export async function assert_drained(url, key) {
	const config = readFileSync(new URL("../../convex/convex.config.ts", import.meta.url), "utf8");
	const pools = [...config.matchAll(/app\.use\(workpool, \{ name: "([^"]+)" /g)].map((m) => m[1]);
	if (pools.length !== 11) throw Error("Check changed Workpool list");
	const timers = [];
	const components = [
		"",
		"polar",
		"presence",
		"rate_limiter",
		"migrations",
		"r2",
		"r2/actionRetrier",
		...pools.flatMap((pool) => [pool, pool + "/batchWorker"]),
	];
	async function check(componentPath) {
		let resolve, reject;
		const client = new BaseConvexClient(
			url,
			(tokens) => {
				try {
					for (const token of tokens) {
						const page = client.localQueryResultByToken(token);
						if (page) resolve(page);
					}
				} catch (error) {
					reject(error);
				}
			},
			{ webSocketConstructor: WebSocket, unsavedChangesWarning: false, logger: false },
		);
		client.setAdminAuth(key);
		async function inspect(name, args, active) {
			let cursor = null;
			do {
				const result = new Promise((ok, fail) => {
					resolve = ok;
					reject = fail;
				});
				const timer = setTimeout(() => reject(Error("Queue check timed out for " + componentPath)), 15000);
				const sub = client.subscribe(
					name,
					{ ...args, paginationOpts: { cursor, numItems: 100 } },
					{ componentPath: componentPath || undefined },
				);
				try {
					const page = await result;
					const row = page.page.find(active);
					if (row)
						throw Error(
							"Finish " +
								(componentPath || "app") +
								" " +
								(args.table ?? "timer") +
								" " +
								(row.udfPath ?? row.fnName ?? ""),
						);
					cursor = page.isDone ? null : page.continueCursor;
				} finally {
					clearTimeout(timer);
					sub.unsubscribe();
				}
			} while (cursor !== null);
		}
		const inspect_table = (table, active) => inspect("_system/cli/tableData", { table, order: "desc" }, active);
		try {
			// This list has an index with only the waiting and the running jobs. The table of all jobs also keeps
			// 7 days of finished ones. Reading it took about two minutes on the cloud.
			await inspect("_system/frontend/paginatedScheduledJobs", { componentId: null }, (row) => {
				if (!is_allowed_timer(componentPath, row)) return true;
				timers.push({ id: row._id, due: Number(row.nextTs / 1_000_000n) });
				return false;
			});
			if (pools.includes(componentPath)) {
				for (const table of ["work", "pendingStart", "pendingCompletion", "pendingCancelation", "payload"])
					await inspect_table(table, () => true);
				await inspect_table("internalState", (row) => row.running.length > 0);
			}
			if (componentPath === "r2/actionRetrier") await inspect_table("runs", (row) => row.state.type !== "completed");
			console.log(JSON.stringify({ drained: componentPath || "app" }));
		} finally {
			await client.close();
		}
	}
	// Wait for every answer, also after a failed one. Then all clients are closed.
	const failed = (await Promise.allSettled(components.map(check))).find((answer) => answer.status === "rejected");
	if (failed) throw failed.reason;
	timers.sort((a, b) => a.due - b.due);
	console.log(
		JSON.stringify({ allowedTimers: timers.length, due: timers.map((timer) => new Date(timer.due).toISOString()) }),
	);
	return timers;
}

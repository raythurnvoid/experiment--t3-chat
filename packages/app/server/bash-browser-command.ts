import { defineCommand, type Command } from "just-bash/browser";
import z from "zod";
import type { Infer } from "convex/values";
import type { PlaywriterBrowserScriptOutput } from "common/playwriter-browser.ts";
import type { ActionCtx } from "../convex/_generated/server.js";
import type { Id } from "../convex/_generated/dataModel.js";
import { internal } from "../convex/_generated/api.js";
import type { ai_chat_browser_resource_validator, ai_chat_browser_source_validator } from "../convex/schema.ts";
import { ai_chat_files_browser_resource_key } from "../convex/ai_chat_files.ts";
import type { browser_Intent } from "../shared/browser-intent.ts";
import {
	files_get_normalized_node_path_segments,
	files_normalize_browser_download_name,
	files_normalize_content_type,
} from "../shared/files.ts";
import { crypto_sha256_hex } from "./crypto-utils.ts";
import { text_head } from "../shared/shared-utils.ts";
import {
	files_browser_refresh_session,
	files_browser_runner_call,
	files_browser_runner_session_schema,
} from "./files-browser.ts";
import {
	files_ingestion_decode_base64,
	files_ingestion_MAX_BASE64_CHARS,
	files_ingestion_write,
} from "./files-ingestion.ts";
import { playwriter_runner_call } from "./playwriter-browser.ts";
import {
	bash_COMMAND_EXIT_FAILURE,
	bash_COMMAND_EXIT_TIMED_OUT,
	bash_COMMAND_EXIT_USAGE,
	bash_decode_stdin_as_utf8,
} from "./bash-utils.ts";

/**
 * What the `browser` command knows about the chat call it runs in. Only a chat call with a browser
 * intent, a source user message, and a run gets one.
 */
export type bash_BrowserContext = {
	source: Infer<typeof ai_chat_browser_source_validator>;
	/**
	 * The web choice and settings revisions the user message was sent with. Every door checks them.
	 */
	browserIntent: browser_Intent;
	/**
	 * The chat run. Its doc holds the browser state of this turn. A job uses the run that started it.
	 */
	run: { runId: Id<"ai_chat_runs">; generation: number };
	/**
	 * Only Agent mode may save emitted files and downloads.
	 */
	canWriteFiles: boolean;
	invocationId: Id<"ai_chat_bash_invocations">;
	/**
	 * The call's `transferDeadlineAt`. A run does not start when it could end after it.
	 */
	deadlineAt: number;
	signal: AbortSignal;
	/**
	 * The per-call command counter shared with transfer receipts and job launches.
	 */
	nextCommandNumber: () => number;
};

type BrowserResource = Infer<typeof ai_chat_browser_resource_validator>;
type CloudResource = Extract<BrowserResource, { provider: "cloud" }>;
type PlaywriterResource = Extract<BrowserResource, { provider: "playwriter" }>;

type BrowserReason = keyof typeof REFUSAL_TEXT;

const USAGE = `Usage:
  browser status                          Show the web browsers and file preview this chat can use.
  browser tabs                            List every web tab: cloud tabs and the my browser tab.
  browser connect SHARE                   Connect the tab the user shared. SHARE is a Playwriter ID or its share link.
  browser open [URL]                      Open or reuse the cloud browser. It may start at URL.
  browser open --file PATH [--source saved|proposed|draft]
                                          Open an app HTML file in the cloud file preview.
  browser tab new [URL]                   Open one more cloud tab.
  browser tab close TAB                   Close a cloud tab.
  browser run [--tab TAB | --file] [-e CODE]
                                          Run Playwright code. Without -e the code is read from stdin.
  browser reload [--tab TAB | --file]     Reload a cloud tab or the file preview.
  browser close [--tab TAB | --file]      End the cloud browser, or stop automation of the my browser tab.

Web tabs are of two kinds. A cloud tab is in a Cloudflare browser that this command can open. The
my browser tab is the one tab the user shared from their own browser, where they are signed in as
themselves. Nothing can open a new my browser tab.

The code is an async function body. It gets page, frame (file preview only), expect, emitFile and state.
console.log lines and the return value print on stdout. Page console lines, page errors and state
warnings print on stderr. state keeps JSON data between runs of this chat while the browser stays open.
In Agent mode emitFile({workspace: "current" | "personal", path, bytes, contentType?}) saves a pending
file, for example a screenshot: emitFile({workspace: "current", path: "/reports/page.png", bytes: await
page.screenshot(), contentType: "image/png"}). Then use view_image to look at it. TAB is the
8-character id that status, open, tabs and tab new print. --tab may be left out when this turn knows
only one web tab.
Exit codes: 0 success, 1 failure or refusal, 2 usage error, 124 time limit.
`;

/**
 * Fixed text for each failure. The model must not retry `stale` or `unknown`.
 */
const REFUSAL_TEXT = {
	stale:
		"the browser changed since this reply last used it, for example a person used the page, or it was paused or closed. This is normal. Browser commands are paused until the user's next message, so stop using the browser for now and tell the user what you could not finish. In the next message the browser works again: start with browser tabs.",
	unknown: "the result is unknown, and the action may have run. Do not repeat it. Tell the user what is uncertain.",
	busy: "another chat is using the browser. Try again later.",
	agent_access_off: "the user turned off agent access to this browser.",
	agent_blocked_site: "this site is on the list of sites the agent may not use.",
	limit: "this turn used all 20 browser operations.",
	session_limit: "the my browser session reached its limit. Ask the user to reconnect it in Browser settings.",
	agent_required: "saving files needs Agent mode. Nothing was saved.",
	unavailable: "no browser is available for this command. Run: browser status",
	stopped: "the chat turn was stopped or has ended. This command did not run.",
	needs_capture: "the file preview shows an editor draft. Ask the user to capture the draft again first.",
	time: "this Bash call has too little time left to start a browser command. Run it in a new Bash call.",
	execution: "the browser command could not finish.",
	invalid_result: "the browser returned output that could not be read.",
	not_started: "the browser did not start this command.",
	permission_denied: "Permission denied: the user cannot open this file.",
} as const;

const CODE_MAX_CHARS = 20_000;
const RUN_TIME_MS = 30_000;
const STDOUT_MAX_CHARS = 100_000;
const STDERR_MAX_CHARS = 20_000;
const TAB_ID_PRINT_CHARS = 8;

const WEB_KIND_LABEL = { cloud: "cloud", playwriter: "my browser" } as const;

const run_schema = z.object({
	ok: z.literal(true),
	status: z.enum(["succeeded", "errored", "timed_out", "tainted", "refused"]),
	commandId: z.string(),
	codeHash: z.string(),
	elapsedMs: z.number(),
	result: z.unknown(),
	resultTruncated: z.boolean(),
	// Files the snippet asked to create. Base64 turns every 3 bytes into 4 characters, so this cap
	// refuses an oversized string before anything decodes it.
	files: z
		.array(
			z
				.object({
					workspace: z.enum(["current", "personal"]),
					path: z.string().min(1).max(1024),
					contentType: z.string().min(1).max(255).optional(),
					dataBase64: z.string().max(files_ingestion_MAX_BASE64_CHARS),
				})
				.strict(),
		)
		.max(8),
	// Files the page downloaded during the command, with the raw name the page chose. The runner
	// keeps `files` and `downloads` together within 8 items and 8 MiB. Only a succeeded run
	// carries `downloads`; the runner drops the downloads of any other run.
	downloads: z
		.array(
			z
				.object({
					name: z.string().max(255),
					contentType: z.string().max(255),
					dataBase64: z.string().max(files_ingestion_MAX_BASE64_CHARS),
				})
				.strict(),
		)
		.max(8)
		.optional(),
	// Downloads over the shared limit that the runner dropped. Omitted when 0.
	downloadsDropped: z.number().int().positive().optional(),
	consoleEntries: z.array(z.string()),
	pageErrors: z.array(z.string()),
	logs: z.array(z.string()),
	logsTruncated: z.boolean(),
	// The parts of `state` the runner could not save, for example a page handle or a Date.
	stateWarnings: z.array(z.string()).optional(),
	error: z.unknown(),
	session: files_browser_runner_session_schema.optional(),
});

/**
 * A run the runner lost track of. Its `error` says why, cleaned like a script error.
 */
const run_unknown_schema = z.object({
	status: z.literal("unknown"),
	error: z.object({ name: z.string(), message: z.string() }).optional(),
});

/**
 * Print the fixed text of a failure. When the real cause is known, print it on the next line, so the
 * model can tell the user what went wrong.
 */
function refuse(reason: BrowserReason, cause: string | null = null) {
	return {
		stdout: "",
		stderr: `browser: ${REFUSAL_TEXT[reason]}\n${cause ? `Cause: ${text_head(redact(cause), 1000)}\n` : ""}`,
		exitCode: bash_COMMAND_EXIT_FAILURE,
	};
}

/**
 * The `Cause:` text of a door or runner refusal.
 */
function nay_cause(nay: { name?: string; message: string }) {
	return nay.name ? `${nay.name}: ${nay.message}` : nay.message;
}

function usage_error(text: string) {
	return { stdout: "", stderr: `browser: ${text}\n${USAGE}`, exitCode: bash_COMMAND_EXIT_USAGE };
}

/**
 * Map a door or runner refusal name to the fixed text the model sees.
 */
function safe_reason(name: string | undefined | null): BrowserReason {
	if (name === "outcome_unknown" || name === "unknown") return "unknown";
	if (name === "blocked_site" || name === "agent_blocked_site") return "agent_blocked_site";
	if (name === "busy_command" || name === "busy") return "busy";
	if (name === "stale" || name === "stale_observation" || name === "stale_lease" || name === "stale_command")
		return "stale";
	if (
		name === "agent_access_off" ||
		name === "limit" ||
		name === "needs_capture" ||
		name === "unavailable" ||
		name === "permission_denied"
	)
		return name;
	if (name === "not_connected") return "unavailable";
	if (name === "operation_limit") return "session_limit";
	return "execution";
}

// Remove values that must never persist in chat history: inline images and protocol markers.
function redact(text: string) {
	return text
		.replace(/data:image\/[a-zA-Z0-9+;,=_-]+/g, "[redacted image]")
		.replace(/\[browser-source:/g, "[redacted source:")
		.replace(/\[file-read:/g, "[redacted file:");
}

function cap(text: string, max: number) {
	return text.length <= max ? text : `${text_head(text, max)}\n[output truncated]\n`;
}

function short_tab_id(tabId: string) {
	return tabId.slice(0, TAB_ID_PRINT_CHARS);
}

/**
 * The id the model uses for a web tab. The my browser tab is named by its random app handle, never
 * by the native target id.
 */
function web_tab_id(item: BrowserResource) {
	return item.provider === "playwriter" ? item.confirmedTargetHandle : (item.tabId ?? "");
}

/**
 * Print one run the same way for both browsers. stdout holds the snippet's own `console.log` lines
 * and its return value, so `| jq` reads only what the snippet produced.
 */
function print_run(run: {
	resultText: string | null;
	resultTruncated: boolean;
	logs: string[];
	logsTruncated: boolean;
	consoleEntries: string[];
	pageErrors: string[];
	stateWarnings: string[];
	errorText: string | null;
	notes: string[];
}) {
	let stdout = run.logs.map((line) => `${line}\n`).join("");
	if (run.logsTruncated) stdout += "[logs truncated]\n";
	if (run.resultText !== null) stdout += `${run.resultText}\n`;
	if (run.resultTruncated) stdout += "[result truncated]\n";

	let stderr = "";
	for (const entry of run.consoleEntries.slice(0, 50)) stderr += `[console] ${text_head(entry, 2000)}\n`;
	for (const entry of run.pageErrors.slice(0, 50)) stderr += `[page error] ${text_head(entry, 2000)}\n`;
	for (const entry of run.stateWarnings.slice(0, 20)) stderr += `[state] ${entry}\n`;
	if (run.errorText) stderr += `Error: ${text_head(run.errorText, 1000)}\n`;
	for (const note of run.notes) stderr += `browser: ${note}\n`;

	return { stdout: cap(redact(stdout), STDOUT_MAX_CHARS), stderr: cap(redact(stderr), STDERR_MAX_CHARS) };
}

function cloud_lease(binding: CloudResource, browser: bash_BrowserContext) {
	return {
		controlGen: binding.controlGen,
		loadGen: binding.loadGen,
		navGen: binding.navGen,
		...(binding.mode === "web"
			? {
					tabId: binding.tabId!,
					tabGen: binding.tabGen!,
					policyRevision: browser.browserIntent.policyRevision,
				}
			: {}),
	};
}

async function update_turn(args: {
	ctx: ActionCtx;
	browser: bash_BrowserContext;
	change:
		| { kind: "claim" }
		| { kind: "bind"; bindings: BrowserResource[]; ifAbsent: boolean }
		| { kind: "unbind"; keys: string[] }
		| { kind: "revoke" };
}) {
	const { ctx, browser, change } = args;

	return ctx.runMutation(internal.ai_chat_files.update_browser_turn, {
		run: browser.run,
		userId: browser.source.userId,
		change,
	});
}

/**
 * What changed since this turn learned the browser lease, in words the model can repeat to the user.
 * Null when the browser still has exactly that lease.
 */
async function binding_change(args: { ctx: ActionCtx; browser: bash_BrowserContext; binding: BrowserResource }) {
	const { ctx, browser, binding } = args;

	const allowed = await ctx.runQuery(internal.files_browser.check_browser_source, {
		source: browser.source,
		browserIntent: browser.browserIntent,
		...(binding.provider === "cloud" ? { mode: binding.mode } : {}),
	});
	if (allowed._nay) return nay_cause(allowed._nay);
	if (binding.provider === "playwriter") {
		const lease = await ctx.runQuery(internal.playwriter_browser.get_remote_lease, {
			source: browser.source,
			browserIntent: browser.browserIntent,
		});
		if (lease._nay) return nay_cause(lease._nay);
		const changes = [
			lease._yay.connectionId !== binding.connectionId ||
			lease._yay.connectionGeneration !== binding.connectionGeneration
				? "the my browser tab reconnected"
				: null,
			lease._yay.controlRevision !== binding.controlRevision ? "the user paused or resumed it" : null,
			lease._yay.confirmedTargetHandle !== binding.confirmedTargetHandle ? "the user shared another tab" : null,
			lease._yay.targetRevision !== binding.targetRevision ? "its tabs changed, for example a popup" : null,
			lease._yay.navRevision !== binding.navRevision ? "the page navigated" : null,
		].filter((change) => change !== null);
		return changes.length > 0 ? changes.join(", ") : null;
	}
	const access = await ctx.runQuery(internal.files_browser.check_browser_session_access, {
		organizationId: browser.source.organizationId,
		workspaceId: browser.source.workspaceId,
		userId: browser.source.userId,
		membershipId: browser.source.membershipId,
		sessionId: binding.sessionId,
		...(binding.mode === "web" ? { tabId: binding.tabId! } : {}),
	});
	if (!access.ok) return `the cloud browser is not available (${access.reason})`;
	const changes = [
		access.control !== "ready" ? `the cloud browser is in the "${access.control}" state, not ready` : null,
		access.controlGen !== binding.controlGen ? "the user took or returned control" : null,
		access.loadGen !== binding.loadGen ? "the file preview loaded again" : null,
		access.navGen !== binding.navGen ? "the page navigated" : null,
		binding.mode === "web" && (access.mode !== "web" || access.tabGen !== binding.tabGen) ? "the tab changed" : null,
	].filter((change) => change !== null);
	return changes.length > 0 ? changes.join(", ") : null;
}

/**
 * Check every binding of this turn before a command. A live lease is never silently rebound: a
 * change by a person ends browser access for the turn. Returns the bindings to keep, or the cause
 * that ends browser access for the turn.
 */
async function check_bindings(args: { ctx: ActionCtx; browser: bash_BrowserContext; bindings: BrowserResource[] }) {
	const { ctx, browser, bindings } = args;

	const checked: BrowserResource[] = [];
	const refreshed = new Set<string>();
	const ended = new Set<string>();
	for (const binding of bindings) {
		const ref = binding.provider === "playwriter" ? binding.connectionId : binding.sessionId;
		if (ended.has(ref)) continue;
		if (!refreshed.has(ref)) {
			refreshed.add(ref);
			if (binding.provider === "cloud") {
				const loaded = await ctx.runQuery(internal.files_browser.load_browser_session, {
					organizationId: browser.source.organizationId,
					workspaceId: browser.source.workspaceId,
					userId: browser.source.userId,
					membershipId: browser.source.membershipId,
					sessionId: binding.sessionId,
				});
				if (loaded._nay) return { _nay: nay_cause(loaded._nay) };

				const session = await files_browser_refresh_session(ctx, loaded._yay);
				// A cloud browser that is closing, for example at its idle limit, has no page a person
				// could change. Drop its tabs and keep the other browsers of this turn.
				if (session._nay?.name === "closing") {
					ended.add(ref);
					continue;
				}
				if (session._nay) return { _nay: nay_cause(session._nay) };
			} else {
				const loaded = await ctx.runQuery(internal.playwriter_browser.load_connection, {
					connectionId: binding.connectionId,
					userId: browser.source.userId,
					membershipId: browser.source.membershipId,
				});
				if (loaded._nay) return { _nay: nay_cause(loaded._nay) };

				const connection = loaded._yay;
				const status = await playwriter_runner_call({
					route: "status",
					timeoutMs: 5_000,
					body: {
						connectionId: connection._id,
						ownerId: connection.ownerId,
						organizationId: connection.organizationId,
						workspaceId: connection.workspaceId,
					},
				});
				// A dropped socket to the same confirmed tab may reconnect. The new lease must keep the
				// same control and target, so nothing a person did is adopted.
				if (
					status._nay?.name === "transport" ||
					(!status._nay && (status._yay.runtime.state === "failed" || status._yay.runtime.state === "disconnected"))
				) {
					const recovered = await ctx.runAction(internal.playwriter_browser.recover_for_source, {
						source: browser.source,
						browserIntent: browser.browserIntent,
						resource: binding,
					});
					if (recovered._nay) return { _nay: `the my browser tab could not reconnect: ${nay_cause(recovered._nay)}` };

					const lease = await ctx.runQuery(internal.playwriter_browser.get_remote_lease, {
						source: browser.source,
						browserIntent: browser.browserIntent,
					});
					if (lease._nay) return { _nay: nay_cause(lease._nay) };
					if (
						lease._yay.controlRevision !== binding.controlRevision ||
						lease._yay.confirmedTargetHandle !== binding.confirmedTargetHandle
					)
						return { _nay: "the user paused the my browser tab or shared another tab while it reconnected" };

					checked.push(lease._yay);
					continue;
				}

				if (status._nay) return { _nay: nay_cause(status._nay) };
				if (
					!(await ctx.runMutation(internal.playwriter_browser.commit_runtime, {
						connectionId: connection._id,
						attemptId: connection.connectAttemptId,
						expectedControlRevision: connection.controlRevision,
						runtime: status._yay.runtime,
					}))
				)
					return { _nay: "the my browser connection changed while it was checked" };
			}
		}

		// The same goes for a cloud browser or tab that already closed: drop it and keep the rest.
		if (binding.provider === "cloud") {
			const access = await ctx.runQuery(internal.files_browser.check_browser_session_access, {
				organizationId: browser.source.organizationId,
				workspaceId: browser.source.workspaceId,
				userId: browser.source.userId,
				membershipId: browser.source.membershipId,
				sessionId: binding.sessionId,
				...(binding.mode === "web" ? { tabId: binding.tabId! } : {}),
			});
			if (!access.ok && (access.reason === "closed" || access.reason === "tab_closed")) continue;
		}

		const change = await binding_change({ ctx, browser, binding });
		if (change !== null) return { _nay: change };
		checked.push(binding);
	}
	return { _yay: checked };
}

/**
 * Count one turn operation and write the call's durable receipt. Each operation gets its own call id
 * inside this Bash call, so a replayed Bash call never runs a browser action twice.
 */
async function claim(args: {
	ctx: ActionCtx;
	browser: bash_BrowserContext;
	operationHash: string;
	resource: BrowserResource | null;
	operationKind?: "run";
	mode?: "file";
}) {
	const { ctx, browser } = args;

	const claimed = await update_turn({ ctx, browser, change: { kind: "claim" } });
	if (claimed._nay) return { _nay: turn_reason(claimed._nay.name), cause: nay_cause(claimed._nay) };

	const toolCallId = `${browser.invocationId}:browser:${browser.nextCommandNumber()}`;
	const begun = await ctx.runMutation(internal.ai_chat_files.begin_browser_invocation, {
		source: browser.source,
		browserIntent: browser.browserIntent,
		toolCallId,
		operationHash: args.operationHash,
		resource: args.resource,
		run: browser.run,
		// Runs must fit the runner's short command deadline.
		timeoutMs: args.resource?.provider === "playwriter" || args.operationKind === "run" ? RUN_TIME_MS : 120_000,
		...(args.operationKind ? { operationKind: args.operationKind } : {}),
		...(args.mode ? { mode: args.mode } : {}),
	});
	// A begin refusal means agent access, a blocked site, or the lease changed, or the chat was stopped.
	if (begun._nay)
		return {
			_nay: begun._nay.message.startsWith("Stopped") ? ("stopped" as const) : ("stale" as const),
			cause: nay_cause(begun._nay),
		};
	return { _yay: { ...begun._yay, toolCallId, operationHash: args.operationHash } };
}

/**
 * Map a refusal of `update_browser_turn` to its fixed text.
 */
function turn_reason(name: string | undefined): BrowserReason {
	return name === "stopped" ? "stopped" : name === "limit" ? "limit" : "stale";
}

async function finish(args: {
	ctx: ActionCtx;
	invocation: { invocationId: Id<"ai_chat_browser_invocations">; commandId: string; operationHash: string };
	status: "succeeded" | "errored" | "cancelled";
	reason: string | null;
	resource?: BrowserResource;
}) {
	const { ctx, invocation, resource, reason, status } = args;

	await ctx.runMutation(internal.ai_chat_files.finish_browser_invocation, {
		invocationId: invocation.invocationId,
		commandId: invocation.commandId,
		operationHash: invocation.operationHash,
		result: { status, reason },
		...(resource ? { resource } : {}),
	});
}

/**
 * Pick the binding a command acts on. A turn that does not know the target yet binds the live one,
 * like `browser status` would: there is no older lease for a person's change to replace.
 */
async function target_binding(args: {
	ctx: ActionCtx;
	browser: bash_BrowserContext;
	bindings: BrowserResource[];
	target: { file: boolean; tab: string | null };
}) {
	const { ctx, browser, bindings, target } = args;

	const matching = (items: BrowserResource[]) =>
		items.filter((item) =>
			target.file
				? item.provider === "cloud" && item.mode === "file"
				: (item.provider === "playwriter" || item.mode === "web") &&
					(target.tab === null || web_tab_id(item).startsWith(target.tab)),
		);

	let candidates = matching(bindings);
	if (candidates.length === 0) {
		let live = matching(await live_resources(ctx, browser));
		// Reconnect a dropped my browser tab only when this command needs a web tab and nothing else
		// fits. Each reconnect uses the user's own connect budget, so status and tabs never do it.
		if (live.length === 0 && !target.file) {
			const remote = await my_browser_lease({ ctx, browser, recover: true });
			if (!remote._nay) live = matching([remote._yay]);
		}
		if (live.length > 0) {
			const bound = await update_turn({ ctx, browser, change: { kind: "bind", bindings: live, ifAbsent: true } });
			if (bound._nay) return { _nay: "stale" as const, cause: nay_cause(bound._nay) };
			candidates = matching(bound._yay.bindings);
		}
	}

	if (target.tab !== null && candidates.length === 0)
		return { _nay: "usage" as const, text: `unknown tab ${target.tab}. Run browser tabs to list the tabs.` };
	if (candidates.length === 0) return { _nay: "none" as const };
	if (candidates.length > 1)
		return {
			_nay: "usage" as const,
			text: `this turn knows ${candidates.length} web tabs. Name one with --tab: ${candidates
				.map((item) => `${short_tab_id(web_tab_id(item))} (${WEB_KIND_LABEL[item.provider]})`)
				.join(", ")}.`,
		};
	return { _yay: candidates[0]! };
}

/**
 * The lease of the my browser tab. With `recover`, a dropped connection reconnects once here, because
 * no person change is adopted by a reconnect to the same confirmed tab.
 */
async function my_browser_lease(args: { ctx: ActionCtx; browser: bash_BrowserContext; recover: boolean }) {
	const { ctx, browser, recover } = args;

	const lease = await ctx.runQuery(internal.playwriter_browser.get_remote_lease, {
		source: browser.source,
		browserIntent: browser.browserIntent,
	});
	if (!recover || lease._nay?.name !== "offline") return lease;

	const recovered = await ctx.runAction(internal.playwriter_browser.recover_for_source, {
		source: browser.source,
		browserIntent: browser.browserIntent,
	});
	if (recovered._nay) return lease;
	return ctx.runQuery(internal.playwriter_browser.get_remote_lease, {
		source: browser.source,
		browserIntent: browser.browserIntent,
	});
}

/**
 * The live sessions this chat may use now: the cloud catalog plus the my browser tab.
 */
async function live_resources(ctx: ActionCtx, browser: bash_BrowserContext) {
	const resources: BrowserResource[] = [];
	const catalog = await ctx.runQuery(internal.files_browser.get_agent_browser_catalog, {
		source: browser.source,
		browserIntent: browser.browserIntent,
	});
	if (!catalog._nay) for (const item of catalog._yay.browsers) resources.push(item.resource);
	const remote = await my_browser_lease({ ctx, browser, recover: false });
	if (!remote._nay) resources.push(remote._yay);
	return resources;
}

async function command_status(ctx: ActionCtx, browser: bash_BrowserContext) {
	const catalog = await ctx.runQuery(internal.files_browser.get_agent_browser_catalog, {
		source: browser.source,
		browserIntent: browser.browserIntent,
	});
	const resources = catalog._nay ? [] : catalog._yay.browsers.map((item) => item.resource);

	const webAllowed = await ctx.runQuery(internal.files_browser.check_browser_source, {
		source: browser.source,
		browserIntent: browser.browserIntent,
	});
	let web: string;
	// Both web kinds share one agent access switch and one policy revision.
	if (webAllowed._nay)
		web =
			webAllowed._nay.name === "agent_access_off"
				? "web: off. The user turned off agent access to web browsers."
				: "web: not available. The browser settings changed after this message was sent.";
	else {
		const session = resources.find((item) => item.provider === "cloud" && item.mode === "web");
		const cloud =
			session?.provider === "cloud" && session.tabId
				? `cloud browser: open, tab ${short_tab_id(session.tabId)}. Run browser tabs to list every tab.`
				: "cloud browser: not open. Run: browser open [URL]";

		const remote = await my_browser_lease({ ctx, browser, recover: false });
		let myBrowserLine: string;
		if (!remote._nay) {
			resources.push(remote._yay);
			myBrowserLine = `my browser: tab ${short_tab_id(remote._yay.confirmedTargetHandle)}, ready. It is the user's own tab, signed in as them.`;
		} else if (remote._nay.name === "not_connected")
			myBrowserLine =
				"my browser: not connected. Run browser connect ID with the Playwriter ID the user gave, or the user can connect it in Browser settings.";
		else if (remote._nay.name === "paused") myBrowserLine = "my browser: paused by the user.";
		else if (remote._nay.name === "offline")
			myBrowserLine = "my browser: offline. browser run reconnects it when no other web tab fits.";
		else myBrowserLine = `my browser: not ready (${remote._nay.name ?? "unavailable"}).`;

		web = `${cloud}\n${myBrowserLine}`;
	}

	const fileSession = resources.find((item) => item.provider === "cloud" && item.mode === "file");
	let file = "file preview: none. Run: browser open --file PATH";
	if (fileSession?.provider === "cloud") {
		const loaded = await ctx.runQuery(internal.files_browser.load_browser_session, {
			organizationId: browser.source.organizationId,
			workspaceId: browser.source.workspaceId,
			userId: browser.source.userId,
			membershipId: browser.source.membershipId,
			sessionId: fileSession.sessionId,
		});
		file =
			!loaded._nay && loaded._yay.mode === "file"
				? `file preview: open, ${loaded._yay.path} (${loaded._yay.sourceKind}).`
				: "file preview: open.";
	}

	if (resources.length > 0) {
		const bound = await update_turn({ ctx, browser, change: { kind: "bind", bindings: resources, ifAbsent: true } });
		if (bound._nay) return refuse(turn_reason(bound._nay.name), nay_cause(bound._nay));
	}
	return { stdout: `${web}\n${file}\n`, stderr: "", exitCode: 0 };
}

/**
 * Connect the tab a user shared in chat. The result never repeats the share ID.
 */
async function command_connect(args: { ctx: ActionCtx; browser: bash_BrowserContext; share: string }) {
	const { ctx, browser, share } = args;

	const connected = await ctx.runAction(internal.playwriter_browser.connect_tab_for_agent, {
		userId: browser.source.userId,
		membershipId: browser.source.membershipId,
		share,
	});
	if (connected._nay)
		return {
			stdout: "",
			// Only these refusals carry a fixed message. Other errors may contain the share ID, so their
			// cause hides every 32-character hex code.
			stderr: `browser: ${
				connected._nay.name === "invalid_share" ||
				connected._nay.name === "link_reserved" ||
				connected._nay.name === "busy" ||
				connected._nay.name === "rate_limit" ||
				connected._nay.name === "limit"
					? connected._nay.message
					: `the my browser tab could not be connected.\nCause: ${nay_cause(connected._nay).replace(/[0-9a-f]{32}/giu, "[share ID]")}`
			}\n`,
			exitCode: bash_COMMAND_EXIT_FAILURE,
		};

	// Print only the connected tab. A full tab list would also touch cloud tabs, and one that is
	// closing at that moment would fail this command although the connect worked.
	const mine = await my_browser_lease({ ctx, browser, recover: false });
	if (mine._nay)
		return {
			stdout: `my browser connected, but it is not ready yet (${mine._nay.name ?? "unavailable"}). Run: browser tabs\n`,
			stderr: "",
			exitCode: 0,
		};
	const bound = await update_turn({ ctx, browser, change: { kind: "bind", bindings: [mine._yay], ifAbsent: true } });
	if (bound._nay) return refuse(turn_reason(bound._nay.name), nay_cause(bound._nay));
	return {
		stdout: `my browser connected.\n${redact(await my_browser_tab_line({ ctx, browser, mine: mine._yay }))}`,
		stderr: "",
		exitCode: 0,
	};
}

async function command_open(args: {
	ctx: ActionCtx;
	browser: bash_BrowserContext;
	input: { url: string | null; file: { path: string; sourceKind: "saved" | "proposed" | "draft" } | null };
}) {
	const { ctx, browser, input } = args;

	const claimed = await claim({
		ctx,
		browser,
		operationHash: await crypto_sha256_hex(`browser_open\n${JSON.stringify(input)}`),
		resource: null,
		...(input.file ? { mode: "file" as const } : {}),
	});
	if (claimed._nay) return refuse(claimed._nay, claimed.cause);
	const invocation = claimed._yay;
	if (!invocation.isNew) return refuse("unknown", "this Bash call was replayed, and the command was already sent once");

	if (input.file) {
		const opened = await ctx.runAction(internal.files_browser.agent_open_file_browser, {
			source: browser.source,
			browserIntent: browser.browserIntent,
			operationId: invocation.commandId,
			operationDeadline: invocation.deadlineAt,
			toolCallId: invocation.toolCallId,
			path: input.file.path,
			sourceKind: input.file.sourceKind,
		});
		if (opened._nay) {
			const reason = safe_reason(opened._nay.name);
			await finish({ ctx, invocation, status: "errored", reason });
			// The fixed text already says it all for a locked file.
			return refuse(reason, reason === "permission_denied" ? null : nay_cause(opened._nay));
		}
		const session = opened._yay.session;
		const binding: BrowserResource = {
			provider: "cloud",
			mode: "file",
			sessionId: session.sessionId,
			controlGen: session.controlGen,
			loadGen: session.loadGen,
			navGen: session.navigationGeneration,
			tabId: null,
			tabGen: null,
		};
		await finish({ ctx, invocation, status: "succeeded", reason: null, resource: binding });
		await update_turn({ ctx, browser, change: { kind: "bind", bindings: [binding], ifAbsent: false } });
		return { stdout: `Opened the file preview of ${input.file.path}.\n`, stderr: "", exitCode: 0 };
	}

	const opened = await ctx.runAction(internal.files_browser.agent_open_browser, {
		source: browser.source,
		browserIntent: browser.browserIntent,
		operationId: invocation.commandId,
		operationDeadline: invocation.deadlineAt,
		toolCallId: invocation.toolCallId,
		...(input.url ? { startUrl: input.url } : {}),
	});
	if (opened._nay) {
		const reason = safe_reason(opened._nay.name);
		await finish({ ctx, invocation, status: "errored", reason });
		if (reason === "stale") await update_turn({ ctx, browser, change: { kind: "revoke" } });
		return refuse(reason, nay_cause(opened._nay));
	}
	const session = opened._yay.session;
	const binding: BrowserResource = {
		provider: "cloud",
		mode: "web",
		sessionId: session.sessionId,
		controlGen: session.controlGen,
		loadGen: session.loadGen,
		navGen: session.navigationGeneration,
		tabId: session.tabId,
		tabGen: session.tabGen,
	};
	await finish({ ctx, invocation, status: "succeeded", reason: null, resource: binding });
	await update_turn({ ctx, browser, change: { kind: "bind", bindings: [binding], ifAbsent: true } });
	return { stdout: `Opened the cloud browser. Tab ${short_tab_id(session.tabId ?? "")}.\n`, stderr: "", exitCode: 0 };
}

/**
 * One `browser tabs` line for the my browser tab. The app stores only the origin of its address.
 */
async function my_browser_tab_line(args: { ctx: ActionCtx; browser: bash_BrowserContext; mine: PlaywriterResource }) {
	const { ctx, browser, mine } = args;

	const loaded = await ctx.runQuery(internal.playwriter_browser.load_connection, {
		connectionId: mine.connectionId,
		userId: browser.source.userId,
		membershipId: browser.source.membershipId,
	});
	const target = loaded._nay
		? undefined
		: loaded._yay.targets.find((item) => item.handle === mine.confirmedTargetHandle);
	return `${short_tab_id(mine.confirmedTargetHandle)}  ${WEB_KIND_LABEL.playwriter}  ${target?.url ?? ""}  ${target?.title ?? ""}  (the user's own tab)\n`;
}

async function command_tabs(args: {
	ctx: ActionCtx;
	browser: bash_BrowserContext;
	bindings: BrowserResource[];
	input: { operation: "tabs" | "tab-new" | "tab-close"; url: string | null; tab: string | null };
}) {
	const { ctx, browser, input } = args;

	// Learn the live web tabs this turn does not know yet, like browser status does.
	let bindings = args.bindings;
	const live = (await live_resources(ctx, browser)).filter(
		(item) => item.provider === "playwriter" || item.mode === "web",
	);
	if (live.length > 0) {
		const bound = await update_turn({ ctx, browser, change: { kind: "bind", bindings: live, ifAbsent: true } });
		if (bound._nay) return refuse(turn_reason(bound._nay.name), nay_cause(bound._nay));
		bindings = bound._yay.bindings;
	}
	const mine = bindings.find((item) => item.provider === "playwriter");
	// Any known tab of the cloud session carries the session lease that the tab doors check.
	const session = bindings.find((item) => item.provider === "cloud" && item.mode === "web");
	if (session?.provider !== "cloud") {
		if (input.operation === "tabs" && mine?.provider === "playwriter")
			return { stdout: redact(await my_browser_tab_line({ ctx, browser, mine })), stderr: "", exitCode: 0 };
		return {
			stdout: "",
			stderr:
				input.operation === "tabs"
					? "browser: no web tab is open. Run: browser open [URL]\n"
					: "browser: no cloud browser is open. Run: browser open [URL]\n",
			exitCode: bash_COMMAND_EXIT_FAILURE,
		};
	}

	let closeTabId: string | null = null;
	if (input.operation === "tab-close") {
		const tab = input.tab!;
		if (mine && web_tab_id(mine).startsWith(tab))
			return usage_error(
				`tab ${tab} is the my browser tab, and only cloud tabs can be closed. To stop using it, run: browser close --tab ${tab}`,
			);
		const found = bindings.filter(
			(item) => item.provider === "cloud" && item.sessionId === session.sessionId && item.tabId?.startsWith(tab),
		);
		if (found.length !== 1 || found[0]!.provider !== "cloud")
			return usage_error(`unknown tab ${tab}. Run browser tabs to list the tabs.`);
		closeTabId = found[0]!.tabId;
	}

	const claimed = await claim({
		ctx,
		browser,
		operationHash: await crypto_sha256_hex(`browser_${input.operation}\n${JSON.stringify(input)}`),
		resource: session,
	});
	if (claimed._nay) {
		if (claimed._nay === "stale") await update_turn({ ctx, browser, change: { kind: "revoke" } });
		return refuse(claimed._nay, claimed.cause);
	}
	const invocation = claimed._yay;
	if (!invocation.isNew) return refuse("unknown", "this Bash call was replayed, and the command was already sent once");

	const result = await ctx.runAction(internal.files_browser.agent_browser_tabs, {
		source: browser.source,
		browserIntent: browser.browserIntent,
		sessionId: session.sessionId,
		expectedAgentLease: cloud_lease(session, browser),
		operationId: invocation.commandId,
		operationDeadline: invocation.deadlineAt,
		toolCallId: invocation.toolCallId,
		operation: input.operation,
		...(closeTabId ? { tabId: closeTabId } : {}),
		...(input.url ? { url: input.url } : {}),
	});
	if (result._nay) {
		const reason = safe_reason(result._nay.name);
		await finish({ ctx, invocation, status: "errored", reason });
		return refuse(reason, nay_cause(result._nay));
	}
	if (result._yay.status !== "completed") {
		const reason =
			result._yay.status === "unknown" || result._yay.status === "in_progress"
				? "unknown"
				: safe_reason(result._yay.result.reason);
		await finish({ ctx, invocation, status: "errored", reason });
		return refuse(reason, `${result._yay.status}: ${result._yay.result.reason ?? "no reason given"}`);
	}

	const listed = result._yay.session;
	// Only this tab change may advance control. A person's Take or Resume ends the turn.
	if (listed && listed.controlGen !== session.controlGen + (input.operation === "tabs" ? 0 : 1)) {
		await finish({ ctx, invocation, status: "errored", reason: "stale" });
		await update_turn({ ctx, browser, change: { kind: "revoke" } });
		return refuse("stale", "the user took or returned control of the cloud browser");
	}

	// Move this session's bindings to the listing. A late listing must not undo a run that already
	// advanced another tab, so an older tab keeps its binding.
	const removeKeys: string[] = [];
	const put: BrowserResource[] = [];
	for (const previous of bindings) {
		if (previous.provider !== "cloud" || previous.sessionId !== session.sessionId) continue;
		const tab = result._yay.tabs.find((item) => item.tabId === previous.tabId);
		if (!tab || !listed) removeKeys.push(ai_chat_files_browser_resource_key(previous));
		else if (
			listed.controlGen === previous.controlGen &&
			(tab.tabGen < previous.tabGen! || tab.navGen < previous.navGen)
		)
			continue;
		else put.push({ ...previous, controlGen: listed.controlGen, tabGen: tab.tabGen, navGen: tab.navGen });
	}
	if (listed)
		for (const tab of result._yay.tabs)
			if (!put.some((item) => item.provider === "cloud" && item.tabId === tab.tabId))
				put.push({
					provider: "cloud",
					mode: "web",
					sessionId: listed.sessionId,
					controlGen: listed.controlGen,
					loadGen: listed.loadGen,
					navGen: tab.navGen,
					tabId: tab.tabId,
					tabGen: tab.tabGen,
				});
	await finish({ ctx, invocation, status: "succeeded", reason: null });
	if (removeKeys.length > 0) await update_turn({ ctx, browser, change: { kind: "unbind", keys: removeKeys } });
	if (put.length > 0) await update_turn({ ctx, browser, change: { kind: "bind", bindings: put, ifAbsent: false } });

	if (input.operation === "tab-new")
		return { stdout: `Opened tab ${short_tab_id(result._yay.result.tabId ?? "")}.\n`, stderr: "", exitCode: 0 };
	if (input.operation === "tab-close")
		return {
			stdout: listed
				? `Closed tab ${input.tab}.\n`
				: `Closed tab ${input.tab}. It was the last tab, so the cloud browser ended.\n`,
			stderr: "",
			exitCode: 0,
		};
	const lines = result._yay.tabs.map(
		(tab) =>
			`${short_tab_id(tab.tabId)}  ${WEB_KIND_LABEL.cloud}  ${tab.url}  ${tab.title}${tab.tabId === result._yay.viewedTabId ? "  (the user sees this tab)" : ""}\n`,
	);
	if (mine?.provider === "playwriter") lines.push(await my_browser_tab_line({ ctx, browser, mine }));
	return { stdout: redact(lines.join("")), stderr: "", exitCode: 0 };
}

async function command_reload(args: { ctx: ActionCtx; browser: bash_BrowserContext; binding: CloudResource }) {
	const { ctx, browser, binding } = args;

	const claimed = await claim({
		ctx,
		browser,
		operationHash: await crypto_sha256_hex(`browser_reload\n${ai_chat_files_browser_resource_key(binding)}`),
		resource: binding,
	});
	if (claimed._nay) {
		if (claimed._nay === "stale") await update_turn({ ctx, browser, change: { kind: "revoke" } });
		return refuse(claimed._nay, claimed.cause);
	}
	const invocation = claimed._yay;
	if (!invocation.isNew) return refuse("unknown", "this Bash call was replayed, and the command was already sent once");

	const reloaded = await ctx.runAction(internal.files_browser.agent_reload_browser, {
		source: browser.source,
		browserIntent: browser.browserIntent,
		sessionId: binding.sessionId,
		expectedAgentLease: cloud_lease(binding, browser),
		operationId: invocation.commandId,
		operationDeadline: invocation.deadlineAt,
		toolCallId: invocation.toolCallId,
	});
	if (reloaded._nay) {
		const reason = safe_reason(reloaded._nay.name);
		await finish({ ctx, invocation, status: "errored", reason });
		return refuse(reason, nay_cause(reloaded._nay));
	}
	if (
		reloaded._yay.mode !== binding.mode ||
		reloaded._yay.controlGen !== binding.controlGen ||
		(reloaded._yay.mode === "web" && reloaded._yay.tabId !== binding.tabId)
	) {
		await finish({ ctx, invocation, status: "errored", reason: "stale" });
		await update_turn({ ctx, browser, change: { kind: "revoke" } });
		return refuse("stale", "the user took or returned control, or the tab changed, during the reload");
	}

	const next: CloudResource = {
		...binding,
		loadGen: reloaded._yay.loadGen,
		navGen: reloaded._yay.navGen,
		...(reloaded._yay.mode === "web" ? { tabGen: reloaded._yay.tabGen } : {}),
	};
	await finish({ ctx, invocation, status: "succeeded", reason: null, resource: next });
	await update_turn({ ctx, browser, change: { kind: "bind", bindings: [next], ifAbsent: false } });
	return { stdout: "Reloaded.\n", stderr: "", exitCode: 0 };
}

async function command_close(args: {
	ctx: ActionCtx;
	browser: bash_BrowserContext;
	bindings: BrowserResource[];
	binding: BrowserResource;
}) {
	const { ctx, browser, bindings, binding } = args;

	const claimed = await claim({
		ctx,
		browser,
		operationHash: await crypto_sha256_hex(`browser_close\n${ai_chat_files_browser_resource_key(binding)}`),
		resource: binding,
	});
	if (claimed._nay) {
		if (claimed._nay === "stale") await update_turn({ ctx, browser, change: { kind: "revoke" } });
		return refuse(claimed._nay, claimed.cause);
	}
	const invocation = claimed._yay;
	if (!invocation.isNew) return refuse("unknown", "this Bash call was replayed, and the command was already sent once");

	if (binding.provider === "playwriter") {
		const retired = await ctx.runMutation(internal.playwriter_browser.retire_session, {
			source: browser.source,
			browserIntent: browser.browserIntent,
			resource: binding,
		});
		if (retired._nay) {
			const reason = safe_reason(retired._nay.name);
			await finish({ ctx, invocation, status: "errored", reason });
			return refuse(reason, nay_cause(retired._nay));
		}
		const closed = await playwriter_runner_call({
			route: "disconnect",
			body: {
				connectionId: binding.connectionId,
				ownerId: browser.source.userId,
				organizationId: browser.source.organizationId,
				workspaceId: browser.source.workspaceId,
				generation: binding.connectionGeneration,
			},
		});
		await update_turn({ ctx, browser, change: { kind: "unbind", keys: [binding.connectionId] } });
		await finish({
			ctx,
			invocation,
			status: closed._nay ? "errored" : "succeeded",
			reason: closed._nay ? "execution" : null,
		});
		if (closed._nay) return refuse("execution", nay_cause(closed._nay));
		return {
			stdout: "Stopped automation of the my browser tab. The user's tab stays open.\n",
			stderr: "",
			exitCode: 0,
		};
	}

	const closed = await ctx.runAction(internal.files_browser.agent_close_browser, {
		source: browser.source,
		browserIntent: browser.browserIntent,
		sessionId: binding.sessionId,
		expectedAgentLease: cloud_lease(binding, browser),
		operationId: invocation.commandId,
		operationDeadline: invocation.deadlineAt,
		toolCallId: invocation.toolCallId,
	});
	if (closed._nay) {
		const reason = safe_reason(closed._nay.name);
		await finish({ ctx, invocation, status: "errored", reason });
		return refuse(reason, nay_cause(closed._nay));
	}
	await finish({ ctx, invocation, status: "succeeded", reason: null });
	await update_turn({
		ctx,
		browser,
		change: {
			kind: "unbind",
			keys: bindings
				.filter((item) => item.provider === "cloud" && item.sessionId === binding.sessionId)
				.map(ai_chat_files_browser_resource_key),
		},
	});
	return {
		stdout: binding.mode === "file" ? "Closed the file preview.\n" : "Closed the cloud browser.\n",
		stderr: "",
		exitCode: 0,
	};
}

function agent_source(browser: bash_BrowserContext) {
	return {
		userId: browser.source.userId,
		organizationId: browser.source.organizationId,
		workspaceId: browser.source.workspaceId,
		membershipId: browser.source.membershipId,
		membershipLifetime: browser.source.membershipLifetime,
		threadId: browser.source.threadId,
	};
}

/**
 * Save the emitted files and downloads of one successful command as pending files. Only Agent mode
 * saves files. The producer's mutations check again that the browser is still the one the command
 * ran in.
 */
async function save_files(args: {
	ctx: ActionCtx;
	browser: bash_BrowserContext;
	emitted: Array<{ workspace: "current" | "personal"; path: string; contentType?: string; dataBase64: string }>;
	downloads: Array<{ path: string; contentType: string | undefined; bytes: Uint8Array<ArrayBuffer> }>;
	producer: Parameters<typeof files_ingestion_write>[0]["producer"];
}) {
	const { ctx, browser, emitted, downloads, producer } = args;

	if (emitted.length === 0 && downloads.length === 0) return { notes: [], filesFailed: false };
	if (!browser.canWriteFiles) return { notes: [REFUSAL_TEXT.agent_required], filesFailed: true };

	const agentSource = agent_source(browser);
	const destinations = new Map<
		"current" | "personal",
		Parameters<typeof files_ingestion_write>[0]["files"][number]["scope"]
	>();
	const workspaces: Array<"current" | "personal"> = emitted.map((file) => file.workspace);
	if (downloads.length > 0) workspaces.push("current");
	for (const workspace of workspaces) {
		if (destinations.has(workspace)) continue;
		const resolved = await ctx.runQuery(internal.ai_chat_workspaces.resolve, { source: agentSource, workspace });
		if (resolved._nay) throw new Error(resolved._nay.message);
		const { organizationId, workspaceId, membershipId } = resolved._yay;
		destinations.set(workspace, {
			organizationId,
			workspaceId,
			membershipId,
			userId: browser.source.userId,
			threadId: browser.source.threadId,
			agentSource,
		});
	}
	const files = [
		...emitted.map(({ dataBase64, workspace, ...file }) => ({
			...file,
			scope: destinations.get(workspace)!,
			bytes: files_ingestion_decode_base64(dataBase64),
		})),
		...downloads.map((download) => ({ ...download, scope: destinations.get("current")! })),
	];
	const outcomes = await files_ingestion_write({ ctx, files, producer, abortSignal: browser.signal });

	const notes: string[] = [];
	let filesFailed = false;
	for (const item of outcomes) {
		if (item.status === "succeeded") notes.push(`pending file ${item.file.path}. The user reviews it in Files.`);
		else filesFailed = true;
	}
	if (filesFailed) notes.push("some files could not be saved.");
	return { notes, filesFailed };
}

/**
 * Run one snippet in a cloud web tab or the file preview. The lease is checked before and after the
 * run, so a person's change during the run is never reported as the agent's own result.
 */
async function run_cloud(args: { ctx: ActionCtx; browser: bash_BrowserContext; binding: CloudResource; code: string }) {
	const { ctx, browser, binding, code } = args;

	const readArgs = {
		organizationId: browser.source.organizationId,
		workspaceId: browser.source.workspaceId,
		userId: browser.source.userId,
		membershipId: browser.source.membershipId,
		sessionId: binding.sessionId,
		...(binding.mode === "web" && binding.tabId ? { tabId: binding.tabId } : {}),
	};
	const isCurrent = async (lease: CloudResource) => {
		const checked = await ctx.runQuery(internal.files_browser.check_browser_session_access, readArgs);
		return (
			checked.ok &&
			checked.control === "ready" &&
			checked.controlGen === lease.controlGen &&
			checked.loadGen === lease.loadGen &&
			checked.navGen === lease.navGen
		);
	};

	const codeHash = await crypto_sha256_hex(`browser-v3\n${code}`);
	const claimed = await claim({ ctx, browser, operationHash: codeHash, resource: binding, operationKind: "run" });
	if (claimed._nay) {
		if (claimed._nay === "stale") await update_turn({ ctx, browser, change: { kind: "revoke" } });
		return refuse(claimed._nay, claimed.cause);
	}
	const invocation = claimed._yay;
	if (!invocation.isNew) return refuse("unknown", "this Bash call was replayed, and the command was already sent once");

	const access = await ctx.runQuery(internal.files_browser.check_browser_session_access, readArgs);
	if (!access.ok && access.reason === "agent_access_off") {
		await finish({ ctx, invocation, status: "errored", reason: "agent_access_off" });
		return refuse("agent_access_off");
	}
	if (
		!access.ok ||
		access.control !== "ready" ||
		access.controlGen !== binding.controlGen ||
		access.loadGen !== binding.loadGen ||
		access.navGen !== binding.navGen
	) {
		await finish({ ctx, invocation, status: "errored", reason: "stale" });
		await update_turn({ ctx, browser, change: { kind: "revoke" } });
		return refuse("stale", await binding_change({ ctx, browser, binding }));
	}

	const response = await files_browser_runner_call({
		route: "run",
		body: {
			mode: binding.mode,
			sessionId: access.runnerSessionId,
			ownerId: browser.source.userId,
			organizationId: browser.source.organizationId,
			workspaceId: browser.source.workspaceId,
			navGen: binding.navGen,
			loadGen: binding.loadGen,
			controlGen: binding.controlGen,
			commandId: invocation.commandId,
			deadline: invocation.deadlineAt,
			receiptResolutionDeadline: invocation.receiptResolutionDeadline,
			source: {
				chatId: browser.source.threadId,
				sourceMessageId: browser.source.sourceMessageId,
				toolCallId: invocation.toolCallId,
			},
			...(binding.mode === "web"
				? {
						tabId: binding.tabId,
						tabGen: binding.tabGen,
						policyRevision: browser.browserIntent.policyRevision,
					}
				: {}),
			code,
		},
		signal: browser.signal,
	}).catch(() => null);

	// The runner did not report a session for this command, so it may still have run. The receipt
	// resolver settles it from the runner. These refusals only pick the text the model sees.
	if (!response) return refuse("unknown", "the chat stopped while the command ran");
	// `busy_command` means another chat's command is running on this browser right now.
	if (response._nay?.name === "busy_command") return refuse("busy");
	if (response._nay?.name === "agent_access_off") return refuse("agent_access_off");
	// The page is on a site the user blocked for the agent. The runner dropped the whole output.
	if (response._nay?.name === "agent_blocked_site") return refuse("agent_blocked_site");
	if (response._nay) return refuse("unknown", nay_cause(response._nay));

	// The runner lost track of the command, for example when it threw. It sends the error it caught.
	const lost = run_unknown_schema.safeParse(response._yay);
	if (lost.success)
		return refuse("unknown", lost.data.error ? `${lost.data.error.name}: ${lost.data.error.message}` : null);
	const parsed = run_schema.safeParse(response._yay);
	if (!parsed.success)
		return refuse(
			"invalid_result",
			parsed.error.issues
				.slice(0, 5)
				.map((issue) => `${issue.path.join(".")}: ${issue.code}`)
				.join(", "),
		);
	if (parsed.data.commandId !== invocation.commandId || parsed.data.codeHash !== codeHash)
		return refuse("invalid_result", "the reply belongs to another command");
	if (parsed.data.status !== "succeeded" && parsed.data.files.length > 0)
		return refuse("invalid_result", "a run that did not succeed sent files");
	const outcome = parsed.data;
	if (!outcome.session) return refuse("unknown", "the runner reported no browser session for this command");

	// Only this run may advance the lease. A changed mode, control, or tab means a person took over.
	const runner = outcome.session;
	if (
		runner.mode !== binding.mode ||
		runner.controlGen !== binding.controlGen ||
		(runner.mode === "web" && runner.tabId !== binding.tabId)
	) {
		await finish({ ctx, invocation, status: "errored", reason: "stale" });
		await update_turn({ ctx, browser, change: { kind: "revoke" } });
		return refuse("stale", "the user took or returned control, or the tab changed, during the run");
	}
	const synced = await ctx.runMutation(internal.files_browser.sync_browser_session, {
		sessionId: binding.sessionId,
		runner,
	});
	const next: CloudResource = {
		...binding,
		loadGen: runner.loadGen,
		navGen: runner.navGen,
		...(runner.mode === "web" ? { tabGen: runner.tabGen } : {}),
	};
	if (synced._nay || !synced._yay || !(await isCurrent(next))) {
		const after = await ctx.runQuery(internal.files_browser.check_browser_session_access, readArgs);
		// The user can turn agent access off while the command runs. Say so, so the model does not retry.
		const reason = !after.ok && after.reason === "agent_access_off" ? "agent_access_off" : "stale";
		await finish({ ctx, invocation, status: "errored", reason });
		if (reason === "stale") await update_turn({ ctx, browser, change: { kind: "revoke" } });
		return refuse(
			reason,
			synced._nay ? nay_cause(synced._nay) : !after.ok ? after.reason : "the browser changed after the run",
		);
	}
	await update_turn({ ctx, browser, change: { kind: "bind", bindings: [next], ifAbsent: false } });

	// Each download of a successful run becomes a pending file in `/.system/downloads/` of this
	// workspace, like an emitted file. The Files writer refuses the whole batch for one bad file, so
	// check each download here and drop only the bad one.
	const notes: string[] = [];
	const downloads: Array<{ path: string; contentType: string | undefined; bytes: Uint8Array<ArrayBuffer> }> = [];
	for (const download of outcome.downloads ?? []) {
		const path = `/.system/downloads/${files_normalize_browser_download_name(download.name)}`;
		const normalized = files_get_normalized_node_path_segments({
			kind: "file",
			nameOrPath: path.slice(1),
			fileNamePolicy: "keep_extension",
		});
		if (
			!normalized ||
			"validationMessage" in normalized ||
			normalized.normalizedPathSegments.join("/") !== path.slice(1)
		) {
			notes.push("a download was not saved: its name is not valid.");
			continue;
		}
		let bytes: Uint8Array<ArrayBuffer>;
		try {
			bytes = files_ingestion_decode_base64(download.dataBase64);
		} catch {
			notes.push(`a download for ${path} was not saved: its data could not be read.`);
			continue;
		}
		// A web server picks the type. A broken type is left out so the writer guesses from the name.
		downloads.push({ path, contentType: files_normalize_content_type(download.contentType) ?? undefined, bytes });
	}
	if (outcome.downloadsDropped)
		notes.push(`downloads over the limit that were not saved: ${outcome.downloadsDropped}.`);

	const browserScope = {
		agentSource: agent_source(browser),
		threadId: browser.source.threadId,
		modeId: "agent" as const,
		sessionId: binding.sessionId,
		expectedAgentLease: cloud_lease(next, browser),
		expectedSource:
			access.mode === "web"
				? { mode: "web" as const }
				: {
						mode: "file" as const,
						targetKind: access.targetKind,
						nodeId: access.nodeId,
						sourceKind: access.sourceKind,
						sourceVersion: access.sourceVersion,
						sourceHash: access.sourceHash,
					},
	};
	const saved = await save_files({
		ctx,
		browser,
		emitted: outcome.files,
		downloads,
		producer: {
			requestId: invocation.toolCallId,
			prepare: (args) => ctx.runMutation(internal.files_browser.prepare_file_output, { ...args, ...browserScope }),
			finalize: (args) => ctx.runMutation(internal.files_browser.finalize_file_output, { ...args, ...browserScope }),
		},
	});
	notes.push(...saved.notes);
	const filesFailed = saved.filesFailed;

	await finish({
		ctx,
		invocation,
		status: outcome.status === "succeeded" && !filesFailed ? "succeeded" : "errored",
		reason:
			outcome.status === "succeeded"
				? filesFailed
					? browser.canWriteFiles
						? "storage"
						: "agent_required"
					: null
				: "execution",
		resource: next,
	});

	const error = outcome.error as { name?: unknown; message?: unknown } | null | undefined;
	const printed = print_run({
		resultText:
			outcome.result === undefined || outcome.result === null
				? null
				: typeof outcome.result === "string"
					? outcome.result
					: (JSON.stringify(outcome.result) ?? null),
		resultTruncated: outcome.resultTruncated,
		logs: outcome.logs,
		logsTruncated: outcome.logsTruncated,
		consoleEntries: outcome.consoleEntries,
		pageErrors: outcome.pageErrors,
		stateWarnings: outcome.stateWarnings ?? [],
		errorText:
			error && typeof error.message === "string"
				? typeof error.name === "string"
					? `${error.name}: ${error.message}`
					: error.message
				: null,
		notes,
	});
	return {
		...printed,
		exitCode:
			outcome.status === "timed_out"
				? bash_COMMAND_EXIT_TIMED_OUT
				: outcome.status === "succeeded" && !filesFailed
					? 0
					: bash_COMMAND_EXIT_FAILURE,
	};
}

/**
 * Run one snippet in the user's shared tab through the Playwriter relay. The relay keeps one
 * unresolved command per connection. A lost reply stays with the scheduled resolver and is never
 * run again here.
 */
async function run_playwriter(args: {
	ctx: ActionCtx;
	browser: bash_BrowserContext;
	binding: PlaywriterResource;
	code: string;
}) {
	const { ctx, browser, binding, code } = args;

	const operation = { kind: "script" as const, code };
	const operationHash = await crypto_sha256_hex(`browser_script\n${JSON.stringify(operation)}`);

	const claimed = await update_turn({ ctx, browser, change: { kind: "claim" } });
	if (claimed._nay) return refuse(turn_reason(claimed._nay.name), nay_cause(claimed._nay));

	const toolCallId = `${browser.invocationId}:browser:${browser.nextCommandNumber()}`;
	const reserved = await ctx.runMutation(internal.playwriter_browser.reserve_command, {
		source: browser.source,
		browserIntent: browser.browserIntent,
		resource: binding,
		toolCallId,
		operationHash,
		run: browser.run,
	});
	if (reserved._nay) {
		// `busy` is a command of another chat that is still settling. `limit` is the shared session's
		// own limit. A pause, a stop, or a changed lease ends browser access for the turn.
		const reason: BrowserReason =
			reserved._nay.name === "busy"
				? "busy"
				: reserved._nay.name === "limit"
					? "session_limit"
					: reserved._nay.message.startsWith("Stopped")
						? "stopped"
						: "stale";
		if (reason === "stale") await update_turn({ ctx, browser, change: { kind: "revoke" } });
		return refuse(reason, nay_cause(reserved._nay));
	}
	const { connection, invocation, allowedVersions } = reserved._yay;
	if (!invocation.isNew) return refuse("unknown", "this Bash call was replayed, and the command was already sent once");

	const identity = {
		generation: binding.connectionGeneration,
		commandId: invocation.commandId,
		operationHash,
		source: { chatId: browser.source.threadId, sourceMessageId: browser.source.sourceMessageId, toolCallId },
		deadline: invocation.deadlineAt,
		receiptResolutionDeadline: invocation.receiptResolutionDeadline,
		invocationId: invocation.invocationId,
	};
	const base = {
		connectionId: connection._id,
		ownerId: browser.source.userId,
		organizationId: browser.source.organizationId,
		workspaceId: browser.source.workspaceId,
	};
	const { invocationId: _invocationId, ...receipt } = identity;
	const lastResolved = connection.pendingAcknowledgement;
	const response = await playwriter_runner_call({
		route: "run",
		signal: browser.signal,
		body: {
			...base,
			...receipt,
			controlRevision: binding.controlRevision,
			policyRevision: browser.browserIntent.policyRevision,
			targetRevision: binding.targetRevision,
			navRevision: binding.navRevision,
			targetId: connection.confirmedTargetId!,
			allowedVersions,
			operation,
			...(lastResolved
				? {
						lastResolved: {
							...base,
							generation: lastResolved.generation,
							commandId: lastResolved.commandId,
							operationHash: lastResolved.operationHash,
							source: lastResolved.source,
							deadline: lastResolved.deadline,
							receiptResolutionDeadline: lastResolved.receiptResolutionDeadline,
						},
					}
				: {}),
		},
	});
	// The scheduled resolver owns an uncertain reply. The script output is lost with it.
	if (
		response._nay ||
		!("status" in response._yay) ||
		response._yay.status === "in_progress" ||
		response._yay.status === "acknowledged"
	)
		return refuse(
			"unknown",
			response._nay
				? nay_cause(response._nay)
				: "status" in response._yay
					? `the runner reported the command as ${response._yay.status}`
					: "the runner sent no command status",
		);

	const run = response._yay;
	const safeStatus =
		run.status === "unknown"
			? "unknown"
			: run.status === "not_started"
				? "not_started"
				: run.result?.ok
					? "succeeded"
					: "errored";
	const finished = await ctx.runMutation(internal.playwriter_browser.finish_command, {
		connectionId: connection._id,
		identity,
		result: {
			status: safeStatus,
			reason: run.result?.reason && /^[a-z0-9_]{1,64}$/.test(run.result.reason) ? run.result.reason : null,
		},
		runtime: run.runtime,
		completedLease: run.completedLease,
		fenced: run.runtime.generation > identity.generation || run.result?.cleanup === "complete",
	});
	if (run.consumedAck)
		await ctx.runMutation(internal.playwriter_browser.clear_acknowledgement, {
			connectionId: connection._id,
			commandId: run.consumedAck.commandId,
			generation: run.consumedAck.generation,
		});
	if (!finished) return refuse("unknown", "the app could not save the command result, because its record changed");
	const acknowledged = await playwriter_runner_call({
		route: "command-ack",
		body: { ...base, ...receipt },
		timeoutMs: 3_000,
	});
	if (!acknowledged._nay && "status" in acknowledged._yay && acknowledged._yay.status === "acknowledged")
		await ctx.runMutation(internal.playwriter_browser.clear_acknowledgement, {
			connectionId: connection._id,
			commandId: identity.commandId,
			generation: identity.generation,
		});

	// Cleanup does not prove whether an uncertain action ran. Without script output the runner says
	// why. With output, the runner dropped it because the tab or its cleanup could not be trusted.
	if (safeStatus === "unknown")
		return refuse(
			"unknown",
			run.outputError
				? `${run.outputError.name}: ${run.outputError.message}`
				: run.result?.cleanup === "unknown"
					? "the runner could not confirm that the script stopped using the tab"
					: "the tab disconnected, or the user paused or changed it, while the script ran, so its output was dropped",
		);
	if (safeStatus !== "succeeded")
		return refuse(
			safeStatus === "not_started" ? "not_started" : safe_reason(run.result?.reason),
			run.result?.reason ?? null,
		);

	const completed = run.completedLease;
	if (
		!completed ||
		run.runtime.generation !== binding.connectionGeneration ||
		run.runtime.controlRevision !== binding.controlRevision ||
		run.runtime.policyRevision !== browser.browserIntent.policyRevision ||
		run.runtime.confirmedTargetId !== connection.confirmedTargetId ||
		completed.generation !== binding.connectionGeneration ||
		completed.controlRevision !== binding.controlRevision ||
		completed.policyRevision !== browser.browserIntent.policyRevision ||
		completed.confirmedTargetId !== connection.confirmedTargetId
	) {
		await update_turn({ ctx, browser, change: { kind: "revoke" } });
		return refuse(
			"stale",
			"the my browser tab reconnected, or the user paused it, changed its settings, or shared another tab, during the run",
		);
	}

	// A script's click often navigates after the script returns, while the runner cleans up. Adopt
	// the runtime revisions, not only the completed lease, or every such late navigation would end
	// browser access for the turn. A person's navigation in the same short window is adopted too.
	const next: PlaywriterResource = {
		...binding,
		navRevision: run.runtime.navRevision,
		targetRevision: run.runtime.targetRevision,
	};
	const change = await binding_change({ ctx, browser, binding: next });
	if (change !== null) {
		await update_turn({ ctx, browser, change: { kind: "revoke" } });
		return refuse("stale", change);
	}
	await update_turn({ ctx, browser, change: { kind: "bind", bindings: [next], ifAbsent: false } });

	// A thrown or timed out script still completes the receipt. Its own status decides the exit code.
	const script: PlaywriterBrowserScriptOutput | undefined = run.script;
	if (!script) return refuse("invalid_result", "the runner completed the command but sent no script output");
	if (script.status !== "succeeded" && script.files.length > 0)
		return refuse("invalid_result", "a script that did not succeed sent files");

	// The receipt already completed above, so a failed save shows only in the exit code and the notes.
	const browserScope = {
		agentSource: agent_source(browser),
		threadId: browser.source.threadId,
		modeId: "agent" as const,
		source: browser.source,
		browserIntent: browser.browserIntent,
		expectedLease: next,
	};
	const saved = await save_files({
		ctx,
		browser,
		emitted: script.files,
		downloads: [],
		producer: {
			requestId: toolCallId,
			prepare: (args) => ctx.runMutation(internal.playwriter_browser.prepare_file_output, { ...args, ...browserScope }),
			finalize: (args) =>
				ctx.runMutation(internal.playwriter_browser.finalize_file_output, { ...args, ...browserScope }),
		},
	});

	// Print a string result raw, like the cloud browser does. A cut result is no longer valid JSON.
	let resultText = script.resultJson;
	if (resultText !== null && !script.resultTruncated && resultText.startsWith('"')) {
		const value: unknown = JSON.parse(resultText);
		if (typeof value === "string") resultText = value;
	}
	const printed = print_run({
		resultText,
		resultTruncated: script.resultTruncated,
		logs: script.logs,
		logsTruncated: script.logsTruncated,
		consoleEntries: script.consoleEntries,
		pageErrors: script.pageErrors,
		stateWarnings: script.stateWarnings,
		errorText: script.error ? `${script.error.name}: ${script.error.message}` : null,
		notes: saved.notes,
	});
	return {
		...printed,
		exitCode:
			script.status === "timed_out"
				? bash_COMMAND_EXIT_TIMED_OUT
				: script.status === "succeeded" && !saved.filesFailed
					? 0
					: bash_COMMAND_EXIT_FAILURE,
	};
}

/**
 * `browser` drives web tabs and the cloud file preview with Playwright code, like the Playwriter CLI.
 * The agent picks the tab: a cloud tab, or the my browser tab the user shared. Output is normal Bash
 * output: it is saved with the chat like any other command.
 */
export function bash_browser_command_create(ctx: ActionCtx, browser: bash_BrowserContext): Command {
	return defineCommand("browser", async (args, commandCtx) => {
		const [subcommand, ...rest] = args;
		if (subcommand === undefined) return usage_error("missing subcommand");
		if (subcommand === "--help" || subcommand === "-h" || subcommand === "help")
			return { stdout: USAGE, stderr: "", exitCode: 0 };

		// Parse the flags every subcommand shares. Each subcommand then refuses the ones it does not take.
		let file = false;
		let tab: string | null = null;
		let code: string | null = null;
		let filePath: string | null = null;
		let sourceKind: "saved" | "proposed" | "draft" = "saved";
		let sourceKindGiven = false;
		const positionals: string[] = [];
		for (let index = 0; index < rest.length; index++) {
			const arg = rest[index]!;
			if (arg === "--file") {
				file = true;
				// `open --file PATH` takes a value; the other subcommands use --file as a target flag.
				if (subcommand === "open") {
					index += 1;
					filePath = rest[index] ?? null;
					if (!filePath) return usage_error("open --file needs a path");
				}
				continue;
			}
			if (arg === "--tab") {
				index += 1;
				tab = rest[index] ?? null;
				if (!tab || tab.length < 4) return usage_error("--tab needs a tab id of at least 4 characters");
				continue;
			}
			if (arg === "-e") {
				index += 1;
				code = rest[index] ?? null;
				if (code === null) return usage_error("-e needs code");
				continue;
			}
			if (arg === "--source") {
				index += 1;
				const value = rest[index];
				if (value !== "saved" && value !== "proposed" && value !== "draft")
					return usage_error("--source must be saved, proposed or draft");
				sourceKind = value;
				sourceKindGiven = true;
				continue;
			}
			if (arg.startsWith("-")) return usage_error(`unsupported option ${arg}`);
			positionals.push(arg);
		}

		const known = ["status", "open", "tabs", "connect", "tab", "run", "reload", "close"];
		if (!known.includes(subcommand)) return usage_error(`unknown subcommand ${subcommand}`);
		if (file && tab !== null) return usage_error("use --tab or --file, not both");
		if (code !== null && subcommand !== "run") return usage_error("-e works only with run");
		if (sourceKindGiven && !filePath) return usage_error("--source works only with open --file");
		if (tab !== null && subcommand !== "run" && subcommand !== "reload" && subcommand !== "close")
			return usage_error("--tab works only with run, reload and close");
		if (file && subcommand !== "run" && subcommand !== "reload" && subcommand !== "close" && subcommand !== "open")
			return usage_error(`--file does not work with ${subcommand}`);

		// The turn state comes from the run doc, because Bash runs outside the chat action.
		const turn = await ctx.runQuery(internal.ai_chat_files.get_browser_turn, {
			run: browser.run,
			userId: browser.source.userId,
		});
		if (turn._nay) return refuse("stale", nay_cause(turn._nay));
		// The first refused command of this reply already printed the cause.
		if (turn._yay.revoked) return refuse("stale", "an earlier browser command in this reply found the change");
		const checked = await check_bindings({ ctx, browser, bindings: turn._yay.bindings });
		if (checked._nay !== undefined) {
			await update_turn({ ctx, browser, change: { kind: "revoke" } });
			return refuse("stale", checked._nay);
		}
		const bindings = checked._yay;
		if (bindings.some((item, index) => item !== turn._yay.bindings[index]))
			await update_turn({ ctx, browser, change: { kind: "bind", bindings, ifAbsent: false } });

		if (subcommand === "status") {
			if (positionals.length > 0) return usage_error("status takes no arguments");
			return command_status(ctx, browser);
		}

		if (subcommand === "open") {
			if (positionals.length > (filePath ? 0 : 1)) return usage_error("open takes one URL");
			if (filePath) return command_open({ ctx, browser, input: { url: null, file: { path: filePath, sourceKind } } });
			return command_open({ ctx, browser, input: { url: positionals[0] ?? null, file: null } });
		}

		if (subcommand === "tabs") {
			if (positionals.length > 0) return usage_error("tabs takes no arguments");
			return command_tabs({ ctx, browser, bindings, input: { operation: "tabs", url: null, tab: null } });
		}

		if (subcommand === "connect") {
			if (positionals.length !== 1) return usage_error("connect takes one share ID or link");
			return command_connect({ ctx, browser, share: positionals[0]! });
		}

		if (subcommand === "tab") {
			const [action, value, extra] = positionals;
			if (action === "new" && extra === undefined)
				return command_tabs({ ctx, browser, bindings, input: { operation: "tab-new", url: value ?? null, tab: null } });
			if (action === "close" && value !== undefined && value.length >= 4 && extra === undefined)
				return command_tabs({ ctx, browser, bindings, input: { operation: "tab-close", url: null, tab: value } });
			return usage_error("use tab new [URL] or tab close TAB");
		}

		if (positionals.length > 0) return usage_error(`${subcommand} takes no positional arguments`);

		const target = await target_binding({ ctx, browser, bindings, target: { file, tab } });
		if (target._nay === "stale") return refuse("stale", target.cause);
		if (target._nay === "usage") return usage_error(target.text);
		if (target._nay === "none")
			return {
				stdout: "",
				stderr: file
					? "browser: no file preview is open. Run: browser open --file PATH\n"
					: "browser: no web tab is open. Run: browser open [URL]\n",
				exitCode: bash_COMMAND_EXIT_FAILURE,
			};
		const binding = target._yay;

		if (subcommand === "close") return command_close({ ctx, browser, bindings, binding });

		if (subcommand === "reload") {
			if (binding.provider !== "cloud")
				return {
					stdout: "",
					stderr: `browser: reload works only in cloud tabs. In the my browser tab use: browser run -e 'await page.reload()'\n`,
					exitCode: bash_COMMAND_EXIT_FAILURE,
				};
			return command_reload({ ctx, browser, binding });
		}

		const source = code ?? bash_decode_stdin_as_utf8(commandCtx.stdin);
		if (!source.trim()) return usage_error("run needs code: pass -e CODE or a heredoc on stdin");
		if (source.length > CODE_MAX_CHARS) return usage_error(`the code is longer than ${CODE_MAX_CHARS} characters`);
		// A run holds the browser for up to 30 seconds. It must end before this Bash call stores its result.
		if (Date.now() + RUN_TIME_MS > browser.deadlineAt)
			return { stdout: "", stderr: `browser: ${REFUSAL_TEXT.time}\n`, exitCode: bash_COMMAND_EXIT_TIMED_OUT };

		return binding.provider === "cloud"
			? run_cloud({ ctx, browser, binding, code: source })
			: run_playwriter({ ctx, browser, binding, code: source });
	});
}

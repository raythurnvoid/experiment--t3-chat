import type { Id } from "../convex/_generated/dataModel.js";
import type { ActionCtx } from "../convex/_generated/server.js";
import type { CommandContext, ExecResult } from "just-bash/browser";
import { internal } from "../convex/_generated/api.js";
import {
	files_TRANSFER_SELECTION_PAGE_SIZE,
	type files_PendingParent,
	type files_PendingTarget,
} from "../shared/files.ts";
import { path_name_of, path_extract_segments_from } from "../shared/paths.ts";
import {
	bash_ABORT_REASON_STOPPED,
	bash_COMMAND_EXIT_STOPPED,
	bash_COMMAND_EXIT_TIMED_OUT,
	bash_DbFilesPermissionDeniedError,
	bash_resolve_db_files_shell_path,
	bash_resolve_path,
	bash_parse_cp_mv_operands,
	type bash_DbFilesRoots,
} from "./bash-utils.ts";

export type bash_TransferContext = {
	invocationId: Id<"ai_chat_bash_invocations">;
	membershipId: Id<"organizations_workspaces_users">;
	deadlineAt: number;
	signal: AbortSignal;
	abort: (reason?: unknown) => void;
	nextCommandNumber: () => number;
	/**
	 * The job row when this shell is a background job's worker, `null` in a foreground call. A
	 * job's copy waits for a busy lane instead of failing, and polls slower.
	 */
	jobId: Id<"ai_chat_bash_invocations"> | null;
};

// Up to 10 live jobs share one transfer lane per user and workspace. A job's copy waits this long for it.
const LANE_WAIT_MAX_MS = 60_000;
const LANE_WAIT_POLL_MS = 2_000;

async function stop_transfer(args: {
	ctx: ActionCtx;
	scope: {
		membershipId: Id<"organizations_workspaces_users">;
		threadId: Id<"ai_chat_threads">;
		runId: Id<"files_transfer_runs">;
	};
	reason: "user" | "timeout";
}) {
	const { ctx, scope, reason } = args;

	try {
		const stopped = await ctx.runMutation(internal.files_transfer.stop_for_agent, { ...scope, reason });
		if (stopped._yay === null) return;
	} catch {
		// Read back a lost Stop reply before allowing later shell statements.
	}

	const view = await ctx.runQuery(internal.files_transfer.get_for_agent, scope);
	if (!view || ["queued", "running", "awaiting_input"].includes(view.activity.status))
		throw new Error(`Stop could not be confirmed for transfer ${scope.runId}`);
}

/**
 * How an abort ends a copy. A job Stop aborts the shell with its own reason: the transfer is
 * stopped as "user" and the command reports 143. Anything else is the deadline: "timeout", 124.
 */
function abort_outcome(signal: AbortSignal) {
	return signal.reason === bash_ABORT_REASON_STOPPED
		? { reason: "user" as const, exitCode: bash_COMMAND_EXIT_STOPPED, word: "stopped" }
		: { reason: "timeout" as const, exitCode: bash_COMMAND_EXIT_TIMED_OUT, word: "timed out" };
}

/**
 * Prepare the destination. Background jobs resolve sources after saving their input.
 */
export async function bash_transfer_command_prepare(args: {
	ctx: ActionCtx;
	dbFilesRoots: bash_DbFilesRoots;
	transferContext: bash_TransferContext | undefined;
	command: "cp" | "mv";
	commandCtx: Pick<CommandContext, "cwd">;
	parsed: NonNullable<ReturnType<typeof bash_parse_cp_mv_operands>["_yay"]>;
	resolveSources?: boolean;
}) {
	const { dbFilesRoots, command, commandCtx, parsed, transferContext } = args;
	const fail = (message: string) => ({ result: { stdout: "", stderr: `${command}: ${message}\n`, exitCode: 1 } });

	if (!dbFilesRoots.app.fs.allowDbFilesMkdir) return fail("app file writes require Agent mode");

	// The current root owns the chat even when both operands point to personal files.
	const threadId = dbFilesRoots.app.fs.ctxData.threadId;
	if (!transferContext || !threadId) return fail("this command has no active Bash invocation");

	const aborted = () => {
		const outcome = abort_outcome(transferContext.signal);
		return { result: { stdout: "", stderr: `${command}: transfer ${outcome.word}\n`, exitCode: outcome.exitCode } };
	};
	if (transferContext.signal.aborted || Date.now() >= transferContext.deadlineAt) return aborted();

	const resolvedSources = parsed.sources.map((source) => ({
		source,
		root: bash_resolve_db_files_shell_path(bash_resolve_path(commandCtx.cwd, source.path), dbFilesRoots),
	}));
	const sourceRoot = resolvedSources[0]!.root;
	const destinationRoot = bash_resolve_db_files_shell_path(
		bash_resolve_path(commandCtx.cwd, parsed.destination.path),
		dbFilesRoots,
	);
	const destinationPath = destinationRoot.dbFilesPath;
	if (
		resolvedSources.some(({ root }) => root.kind !== "app" || root.dbFilesPath === null) ||
		destinationRoot.kind !== "app" ||
		destinationPath === null
	)
		return fail("all sources and the destination must be app paths");

	// Check every resolved workspace before reading files or preparing any output.
	if (
		command === "mv" &&
		resolvedSources.some(
			({ root }) =>
				root.ctxData.organizationId !== destinationRoot.ctxData.organizationId ||
				root.ctxData.workspaceId !== destinationRoot.ctxData.workspaceId,
		)
	)
		return fail(
			"Moves between workspaces are not allowed. Use cp to copy files instead, or cp -R for a folder. The originals will stay in place.",
		);

	if (
		resolvedSources.some(
			({ root }) =>
				root.ctxData.organizationId !== sourceRoot.ctxData.organizationId ||
				root.ctxData.workspaceId !== sourceRoot.ctxData.workspaceId,
		)
	)
		return fail("all sources must be in one workspace; run a separate command for each source workspace");

	const sources: files_PendingTarget[] = [];
	for (const { source, root } of args.resolveSources === false ? [] : resolvedSources) {
		let entry;
		try {
			entry = await root.fs.getEntry(root.dbFilesPath!);
		} catch (error) {
			if (!(error instanceof bash_DbFilesPermissionDeniedError)) throw error;
			return fail(
				command === "cp"
					? `cannot open '${source.path}' for reading: Permission denied`
					: `cannot move '${source.path}': Permission denied`,
			);
		}
		if (!entry?.target || entry.target.kind === "root") return fail(`source '${source.path}' is not available`);
		if (entry.preparing) return fail(`draft '${source.path}' is still preparing`);
		if (source.requiresFolder && entry.kind !== "folder") return fail(`'${source.path}' is not a directory`);
		if (command === "cp" && entry.kind === "folder" && !parsed.recursive) return fail("copying a folder requires -R");
		sources.push(entry.target);
	}

	// A locked destination, or a locked folder or file on its way, cannot be written.
	const lockedDestination = () => fail(`cannot access '${parsed.destination.path}': Permission denied`);
	let destination;
	try {
		destination = await destinationRoot.fs.getEntry(destinationPath);
	} catch (error) {
		if (!(error instanceof bash_DbFilesPermissionDeniedError)) throw error;
		return lockedDestination();
	}
	if (destination?.preparing) return fail("the destination draft is still preparing");

	if (parsed.destination.requiresFolder && destination?.kind !== "folder")
		return fail("the destination must be an existing directory");

	let targetPath: string;
	let targetParent: files_PendingParent;
	let targetName: string | null = null;
	const missingParentNames: string[] = [];

	if (destination?.kind === "folder" && !parsed.noTargetDirectory) {
		targetPath = destinationPath;
		if (!destination.target) return fail("the destination is not available");
		targetParent = destination.target;
	} else {
		if (parsed.sources.length !== 1) return fail("multiple sources require a directory destination");

		// Let the transfer check the literal path before normalizing a missing name.
		targetName = path_name_of(destinationPath);
		targetPath = `/${path_extract_segments_from(destinationPath).slice(0, -1).join("/")}`;

		let parent;
		try {
			parent = await destinationRoot.fs.getEntry(targetPath);
			// The transfer start refuses more than 32 missing parents. Stop the walk at that count.
			// The check below then refuses this command with the destination message.
			while (!parent && command === "cp" && targetPath !== "/" && missingParentNames.length < 32) {
				missingParentNames.unshift(path_name_of(targetPath));
				targetPath = `/${path_extract_segments_from(targetPath).slice(0, -1).join("/")}`;
				parent = await destinationRoot.fs.getEntry(targetPath);
			}
		} catch (error) {
			if (!(error instanceof bash_DbFilesPermissionDeniedError)) throw error;
			return lockedDestination();
		}

		if (parent?.kind !== "folder" || !parent.target) return fail("the destination parent is not a directory");
		targetParent = parent.target;

		if (
			command === "mv" &&
			destination?.target &&
			(args.resolveSources === false
				? resolvedSources[0]!.root.dbFilesPath === destinationPath
				: destination.target.kind === sources[0]!.kind && destination.target.id === sources[0]!.id)
		)
			return { result: { stdout: "", stderr: "", exitCode: 0 } };
	}

	return {
		prepared: {
			threadId,
			transferContext,
			sourceRoot,
			destinationRoot,
			sourceWorkspace: sourceRoot.fs === dbFilesRoots.app.fs ? ("current" as const) : ("personal" as const),
			destinationWorkspace: destinationRoot.fs === dbFilesRoots.app.fs ? ("current" as const) : ("personal" as const),
			sources,
			sourceOperands: resolvedSources.map(({ source, root }) => ({
				path: root.dbFilesPath!,
				requiresFolder: source.requiresFolder,
			})),
			targetParent,
			targetPath,
			targetName,
			missingParentNames,
		},
	};
}

/**
 * App copies and moves use the same durable transfer jobs as Files.
 */
export async function bash_transfer_command_run(
	args: Parameters<typeof bash_transfer_command_prepare>[0],
): Promise<ExecResult> {
	const preparation = await bash_transfer_command_prepare(args);
	if (!("prepared" in preparation)) return preparation.result;
	const {
		threadId,
		transferContext,
		sourceRoot,
		destinationRoot,
		sourceWorkspace,
		destinationWorkspace,
		sources,
		targetParent,
		targetPath,
		targetName,
		missingParentNames,
	} = preparation.prepared;
	const { ctx, command, parsed } = args;
	const commandNumber = transferContext.nextCommandNumber();
	const fail = (message: string) => ({ stdout: "", stderr: `${command}: ${message}\n`, exitCode: 1 });
	const aborted = () => {
		const outcome = abort_outcome(transferContext.signal);
		return { stdout: "", stderr: `${command}: transfer ${outcome.word}\n`, exitCode: outcome.exitCode };
	};

	// A job waits for a busy lane instead of failing: up to 10 live jobs share one lane per user and
	// workspace. The wait reads only this non-charging query, so it never spends the rate limit
	// the user's own Files UI shares; `start_for_agent` then runs once, and its `busy` is final.
	if (transferContext.jobId !== null) {
		const until = Math.min(Date.now() + LANE_WAIT_MAX_MS, transferContext.deadlineAt);
		for (;;) {
			const current = await ctx.runQuery(internal.files_transfer.get_current_activity_for_agent, {
				membershipId: transferContext.membershipId,
				threadId,
			});
			if (!current) break;
			if (current.status === "awaiting_input")
				return fail(`a transfer in this workspace is waiting for input (activity ${current.activityId})`);
			if (transferContext.signal.aborted || Date.now() >= until) break;
			await new Promise<void>((resolve) => setTimeout(resolve, Math.min(LANE_WAIT_POLL_MS, until - Date.now())));
		}
		// A Stop that landed during the wait must not start a copy.
		if (transferContext.signal.aborted) return aborted();
	}

	const started = await ctx
		.runMutation(internal.files_transfer.start_for_agent, {
			membershipId: transferContext.membershipId,
			threadId,
			sourceWorkspace,
			destinationWorkspace,
			invocation: { id: transferContext.invocationId, commandNumber },
			requestId: `${transferContext.invocationId}:${commandNumber}`,
			kind: command === "cp" ? "copy" : "move",
			sources: sources.slice(0, files_TRANSFER_SELECTION_PAGE_SIZE),
			expectedSourceCount: sources.length,
			targetParent,
			targetPath,
			targetName,
			missingParentNames,
			conflictPolicy: {
				file: parsed.conflictPolicy,
				folder:
					command === "cp"
						? "merge"
						: parsed.conflictPolicy === "skip"
							? "skip"
							: parsed.noTargetDirectory && parsed.conflictPolicy === "replace"
								? "replace_empty"
								: "error",
			},
		})
		.catch((error: unknown) => {
			// A lost start reply may hide an accepted job. End this shell call before later writes.
			transferContext.abort(error);
			throw error;
		});

	if (started._nay)
		return {
			...fail(
				started._nay.message +
					(started._nay.data && "activityId" in started._nay.data ? ` (activity ${started._nay.data.activityId})` : ""),
			),
			exitCode: started._nay.name === "timed_out" ? bash_COMMAND_EXIT_TIMED_OUT : 1,
		};

	const { runId, activityId } = started._yay;
	const scope = { membershipId: transferContext.membershipId, threadId, runId };

	try {
		// Start only after every source page has been accepted and sealed.
		for (let offset = files_TRANSFER_SELECTION_PAGE_SIZE; ; offset += files_TRANSFER_SELECTION_PAGE_SIZE) {
			if (transferContext.signal.aborted || Date.now() >= transferContext.deadlineAt) {
				await stop_transfer({ ctx, scope, reason: abort_outcome(transferContext.signal).reason });
				return aborted();
			}
			const intake =
				offset < sources.length
					? await ctx.runMutation(internal.files_transfer.append_sources_for_agent, {
							...scope,
							offset,
							sources: sources.slice(offset, offset + files_TRANSFER_SELECTION_PAGE_SIZE),
						})
					: await ctx.runMutation(internal.files_transfer.seal_for_agent, scope);
			if (intake._nay) {
				await stop_transfer({ ctx, scope, reason: "user" });
				return fail(intake._nay.message);
			}
			if (offset >= sources.length) break;
		}

		for (;;) {
			const view = await ctx.runQuery(internal.files_transfer.get_for_agent, scope);
			if (!view) throw new Error("Transfer access changed");
			const { activity } = view;
			if (!["queued", "running", "stopping"].includes(activity.status)) {
				const progress = activity.progress;
				const completed = progress?.completed ?? 0;
				const skipped = progress?.skipped ?? 0;
				const failed = progress?.failed ?? 0;
				// A run that stopped before any item has nothing to review; print only why it stopped.
				const stoppedEmpty = activity.status !== "succeeded" && completed + skipped + failed === 0;
				// Like GNU `cp -r`, name each item the copy skipped because the user cannot open it. Past 100,
				// one line keeps the output short. It has no count: `skipped` also counts items `cp -n` left alone.
				const denied =
					command === "cp" && skipped > 0
						? await ctx.runQuery(internal.files_transfer.list_denied_for_agent, scope)
						: null;
				const issueLines = (denied?.items ?? []).map((item) =>
					item.kind === "file"
						? `cp: cannot open '${sourceRoot.renderShellPath(item.path)}' for reading: Permission denied\n`
						: `cp: cannot access '${sourceRoot.renderShellPath(item.path)}': Permission denied\n`,
				);
				if (denied && !denied.isDone) issueLines.push("cp: more items were not copied: Permission denied\n");
				const failedMessages = new Set<string>();
				if (command === "cp" && failed > 0) {
					const problems = await ctx.runQuery(internal.files_transfer.list_denied_for_agent, {
						...scope,
						failed: true,
					});
					for (const item of problems?.items ?? []) {
						if (item.message !== undefined) failedMessages.add(item.message);
						issueLines.push(`cp: '${sourceRoot.renderShellPath(item.path)}': ${item.message}\n`);
					}
					if (problems && !problems.isDone) issueLines.push("cp: more failures are listed in Files\n");
				}
				// Like GNU `cp`, print only the per-file lines when the run failed only because files failed.
				// The run keeps the first file's message without its path, so here it would only repeat a line
				// above. Any other reason, such as a stop, still gets its own line.
				const errorMessage =
					activity.errorCode === "copy_failed" &&
					activity.errorMessage !== null &&
					failedMessages.has(activity.errorMessage)
						? null
						: activity.errorMessage;
				return {
					stdout: stoppedEmpty
						? ""
						: `Transfer ${runId}: ${completed} ready for review, ${skipped} skipped, ${failed} failed. Activity ${activityId}. Review in Files.\n`,
					stderr:
						issueLines.join("") +
						(errorMessage
							? `${command}: ${errorMessage}\n`
							: stoppedEmpty
								? `${command}: transfer stopped. Activity ${activityId}\n`
								: ""),
					exitCode: activity.status === "succeeded" && issueLines.length === 0 ? 0 : 1,
				};
			}

			if (transferContext.signal.aborted || Date.now() >= transferContext.deadlineAt) {
				const outcome = abort_outcome(transferContext.signal);
				await stop_transfer({ ctx, scope, reason: outcome.reason });
				return {
					stdout: "",
					stderr: `${command}: transfer ${outcome.word}; remaining work was stopped. Activity ${activityId}\n`,
					exitCode: outcome.exitCode,
				};
			}

			// A job's copy is long-lived; a foreground copy answers within the call's 90 seconds.
			await new Promise<void>((resolve) => setTimeout(resolve, transferContext.jobId !== null ? 2_000 : 200));
		}
	} catch (error) {
		// A lost intake reply may have committed. Stop accepted work before any later shell write.
		try {
			await stop_transfer({
				ctx,
				scope,
				reason: transferContext.signal.aborted ? abort_outcome(transferContext.signal).reason : "user",
			});
		} finally {
			transferContext.abort(error);
		}
		throw error;
	} finally {
		sourceRoot.fs.resetProposalCaches();
		if (destinationRoot.fs !== sourceRoot.fs) destinationRoot.fs.resetProposalCaches();
	}
}

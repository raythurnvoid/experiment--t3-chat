import "./files-clipboard.css";

import { createContext, memo, use, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { useConvex, useQuery } from "convex/react";
import { ClipboardPaste, Copy, Scissors } from "lucide-react";
import { toast } from "sonner";
import { AppHotkeysProvider } from "@/components/app-hotkeys.tsx";
import { ActivityJobToast } from "@/components/activity-job-toast.tsx";
import { ActivityStatusIcon } from "@/components/activity-status-icon.tsx";
import { MyButton } from "@/components/my-button.tsx";
import { MyRadio } from "@/components/my-radio.tsx";
import {
	MyMenuItem,
	MyMenuItemContent,
	MyMenuItemContentIcon,
	MyMenuItemContentPrimary,
} from "@/components/my-menu.tsx";
import {
	MyModal,
	MyModalCloseTrigger,
	MyModalDescription,
	MyModalFooter,
	MyModalHeader,
	MyModalHeading,
	MyModalPopover,
	MyModalScrollableArea,
} from "@/components/my-modal.tsx";
import { useFn } from "@/hooks/utils-hooks.ts";
import { AppActivitiesProvider } from "@/lib/app-activities-context.tsx";
import {
	app_convex_api,
	type app_convex_Doc,
	type app_convex_FunctionArgs,
	type app_convex_FunctionReturnType,
	type app_convex_Id,
} from "@/lib/app-convex-client.ts";
import {
	files_INDEX_WAIT_CODE,
	files_MOVE_REPAIR_STUCK_CODE,
	files_MOVE_WAIT_CODE,
	files_TRANSFER_SELECTION_PAGE_SIZE,
} from "@/lib/files.ts";
import {
	files_move_intake_delete,
	files_move_intake_load,
	files_move_intake_read_page,
	files_move_intake_save,
	files_move_intake_update,
	type FilesMoveIntake,
} from "@/lib/files-move-intake.ts";

// #region provider
type FilesClipboard = {
	mode: "cut" | "copy";
	sourceIds: app_convex_Id<"files_nodes">[];
	revision: string;
};

type FilesTransferRun = NonNullable<app_convex_FunctionReturnType<typeof app_convex_api.files_transfer_status.get>>;

const FilesClipboardContext = createContext<{
	clipboard: FilesClipboard | null;
	isPasting: boolean;
	setClipboard: (mode: FilesClipboard["mode"], sourceIds: app_convex_Id<"files_nodes">[]) => void;
	clearClipboard: () => void;
	paste: (targetParentId: app_convex_Doc<"files_nodes">["parentId"]) => void;
	move: (sourceIds: app_convex_Id<"files_nodes">[], targetParentId: app_convex_Doc<"files_nodes">["parentId"]) => void;
	/**
	 * Ask "Move items?" first, then call `onConfirm` when the person picks Move. A rename to another folder
	 * uses it too. `onConfirm` must check its own state again, because it can change while the box is open.
	 */
	confirmMove: (onConfirm: () => void) => void;
	openRun: (runId: app_convex_Id<"files_transfer_runs">) => void;
	watchRun: (args: FilesWatchedRun) => void;
} | null>(null);

type FilesWatchedRun = {
	runId: app_convex_Id<"files_transfer_runs">;
	kind: keyof typeof TRANSFER_VERBS;
	/**
	 * What the job acts on, for example `3 items` or `"a.md" to "b.md"`.
	 */
	subject: string;
	onFinish: (() => void) | null;
};

const TRANSFER_VERBS = {
	rename: ["rename", "Renaming", "Renamed"],
	move: ["move", "Moving", "Moved"],
	copy: ["copy", "Copying", "Copied"],
} as const;

function items_label(count: number) {
	return `${count} ${count === 1 ? "item" : "items"}`;
}

const FilesClipboardProvider = Object.assign(
	memo(function FilesClipboardProvider(props: {
		// The tenant passes this. Importing app-auth here creates a router cycle.
		userId: app_convex_Id<"users">;
		membershipId: app_convex_Id<"organizations_workspaces_users">;
		children: ReactNode;
	}) {
		const { userId, membershipId, children } = props;
		const convex = useConvex();
		const { pendingStopSourceIds } = AppActivitiesProvider.useContext();
		const currentRuns = useQuery(app_convex_api.files_transfer_status.list_current, { membershipId });
		const [clipboard, setClipboardValue] = useState<FilesClipboard | null>(null);
		const [runId, setRunId] = useState<app_convex_Id<"files_transfer_runs"> | null>(null);
		const [isRunOpen, setIsRunOpen] = useState(false);
		const [isStarting, setIsStarting] = useState(false);
		const [isRecovering, setIsRecovering] = useState(true);
		const [startError, setStartError] = useState<{
			message: string;
			stopRequested: boolean;
			resumeRequired?: boolean;
			canForgetSelection?: boolean;
		} | null>(null);
		const run = useQuery(app_convex_api.files_transfer_status.get, runId ? { membershipId, runId } : "skip");
		const [cutRuns, setCutRuns] = useState<
			{
				runId: app_convex_Id<"files_transfer_runs">;
				revision: string;
				finished: boolean;
			}[]
		>([]);
		const [watchedRuns, setWatchedRuns] = useState<FilesWatchedRun[]>([]);
		// The open "Move items?" box. Only one can be open, so a second Move start is refused. The ref holds
		// the answer, so a double click on Move runs it once.
		const [isMoveConfirmOpen, setIsMoveConfirmOpen] = useState(false);
		const moveConfirmRef = useRef<(() => void) | null>(null);
		const startPendingRef = useRef(false);
		const mountedRef = useRef(true);
		const startRequestRef = useRef<{
			requestId: string;
			kind: "copy" | "move";
			sourceIds: app_convex_Id<"files_nodes">[] | null;
			sourceCount: number;
			revision: string | null;
			targetParentId: app_convex_Doc<"files_nodes">["parentId"];
			runId?: app_convex_Id<"files_transfer_runs">;
			stopRequested?: boolean;
			storedMove?: FilesMoveIntake;
		} | null>(null);
		// A still-loading run list may hide an already-active run, so treat it as busy.
		const isTransferBusy =
			isStarting ||
			isRecovering ||
			startError !== null ||
			currentRuns === undefined ||
			currentRuns.length > 0 ||
			cutRuns.some((item) => !item.finished && item.revision === clipboard?.revision);
		// An open "Move items?" box counts as busy too, so Paste, Escape and a second drag wait for its answer.
		const isPasting = isTransferBusy || isMoveConfirmOpen;

		useEffect(() => {
			mountedRef.current = true;
			return () => {
				mountedRef.current = false;
			};
		}, []);

		const setClipboard = useFn((mode: FilesClipboard["mode"], sourceIds: app_convex_Id<"files_nodes">[]) => {
			if (sourceIds.length === 0) return;
			setClipboardValue({ mode, sourceIds: [...new Set(sourceIds)], revision: crypto.randomUUID() });
		});

		const clearClipboard = useFn(() => setClipboardValue(null));

		const openRun = useFn((nextRunId: app_convex_Id<"files_transfer_runs">) => {
			setRunId(nextRunId);
			setIsRunOpen(true);
		});

		// A Rename, Paste or Move shows a toast while it runs, not this dialog. The dialog opens by itself
		// only for a name conflict choice.
		const watchRun = useFn((watchedRun: FilesWatchedRun) => {
			setWatchedRuns((current) =>
				current.some((item) => item.runId === watchedRun.runId) ? current : [...current, watchedRun],
			);
		});

		const finishWatchedRun = useFn((finishedRunId: app_convex_Id<"files_transfer_runs">) => {
			const watchedRun = watchedRuns.find((item) => item.runId === finishedRunId);
			setWatchedRuns((current) => current.filter((item) => item.runId !== finishedRunId));
			watchedRun?.onFinish?.();
		});

		const addCutRun = useFn((nextRunId: app_convex_Id<"files_transfer_runs">, revision: string | null) => {
			if (!revision) return;
			const cutRun = { runId: nextRunId, revision, finished: false };
			setCutRuns((current) => (current.some((item) => item.runId === cutRun.runId) ? current : [...current, cutRun]));
		});

		const isIntakeStopped = useFn((nextRunId: app_convex_Id<"files_transfer_runs">) => {
			const current = run?._id === nextRunId ? run : currentRuns?.find((item) => item._id === nextRunId);
			return (
				!mountedRef.current ||
				pendingStopSourceIds.has(nextRunId) ||
				current?.activity.status === "stopping" ||
				current?.activity.finishedAt !== undefined
			);
		});

		const retireAcceptedMove = useFn(async (request: NonNullable<typeof startRequestRef.current>) => {
			if (!request.storedMove || (request.runId && request.stopRequested)) return false;
			// Another tab may have accepted the selection and removed its saved pages.
			const accepted = await convex.query(app_convex_api.files_transfer_status.get_move_acceptance, {
				membershipId,
				requestId: request.requestId,
			});
			if (!accepted) return false;
			request.runId = accepted.runId;
			// A lost reply may hide a finished Move. Track its Cut before retiring the input.
			addCutRun(request.runId, request.revision);
			request.storedMove.runId = accepted.runId;
			await files_move_intake_update(request.storedMove);
			if (request.stopRequested || (accepted.step === "uploading" && !accepted.isFinished)) return false;
			await files_move_intake_delete(request.storedMove);
			startRequestRef.current = null;
			setStartError(null);
			if (mountedRef.current) {
				watchRun({
					runId: request.runId,
					kind: request.kind,
					subject: items_label(request.sourceCount),
					onFinish: null,
				});
			}
			return true;
		});

		const sendPaste = useFn(() => {
			const request = startRequestRef.current;
			if (!request || startPendingRef.current) return;

			// The ref blocks a second start in the same tick; the state only disables after a render.
			startPendingRef.current = true;
			setIsStarting(true);
			(async (/* iife */) => {
				let savedNewMove = false;
				if (request.kind === "move" && !request.storedMove) {
					const storedMove: FilesMoveIntake = {
						userId,
						membershipId,
						requestId: request.requestId,
						revision: request.revision,
						targetParentId: request.targetParentId,
						sourceCount: request.sourceCount,
						runId: null,
						stopRequested: false,
					};
					await files_move_intake_save({
						request: storedMove,
						sourceIds: request.sourceIds!,
					});
					request.storedMove = storedMove;
					request.sourceIds = null;
					savedNewMove = true;
				}
				// Leaving pauses incomplete input. Complete accepted input keeps running on the server.
				if (request.storedMove && !mountedRef.current) return;
				if (request.storedMove && request.stopRequested) {
					request.storedMove.stopRequested = true;
					await files_move_intake_update(request.storedMove);
				}
				// Replayed input still needs the accepted-run lookup.
				if (request.storedMove && !savedNewMove && (await retireAcceptedMove(request))) return;
				let refusal: string | undefined;
				// Stop retries must not send more input.
				if (!request.stopRequested) {
					// Replay the original selection and pages after a lost reply, even if the clipboard changed.
					const started = await convex.mutation(app_convex_api.files_transfer.accept_input, {
						membershipId,
						requestId: request.requestId,
						kind: request.kind,
						expectedSourceCount: request.sourceCount,
						sourceIds: request.storedMove
							? await files_move_intake_read_page({
									request: request.storedMove,
									offset: 0,
								})
							: request.sourceIds!.slice(0, files_TRANSFER_SELECTION_PAGE_SIZE),
						targetParentId: request.targetParentId,
					});
					refusal = started._nay?.message;
					if (!started._nay) {
						request.runId = started._yay.runId;
						if (request.kind === "move") addCutRun(request.runId, request.revision);
						if (request.storedMove) {
							request.storedMove.runId = request.runId;
							await files_move_intake_update(request.storedMove);
							if (!mountedRef.current) return;
						}
						if (mountedRef.current) {
							watchRun({
								runId: request.runId,
								kind: request.kind,
								subject: items_label(request.sourceCount),
								onFinish: null,
							});
						}
						for (
							let offset = files_TRANSFER_SELECTION_PAGE_SIZE;
							offset < request.sourceCount;
							offset += files_TRANSFER_SELECTION_PAGE_SIZE
						) {
							if (request.storedMove && !mountedRef.current) return;
							if (request.stopRequested || isIntakeStopped(request.runId)) break;
							const appended = await convex.mutation(app_convex_api.files_transfer.append_input, {
								membershipId,
								runId: request.runId,
								offset,
								sourceIds: request.storedMove
									? await files_move_intake_read_page({
											request: request.storedMove,
											offset,
										})
									: request.sourceIds!.slice(offset, offset + files_TRANSFER_SELECTION_PAGE_SIZE),
							});
							if (appended._nay) {
								refusal = appended._nay.message;
								break;
							}
						}
						if (request.storedMove && !mountedRef.current) return;
						request.stopRequested = !!request.stopRequested || !!refusal || isIntakeStopped(request.runId);
						if (request.kind === "copy" && !request.stopRequested) {
							const sealed = await convex.mutation(app_convex_api.files_transfer.seal, {
								membershipId,
								runId: request.runId,
							});
							refusal = sealed._nay?.message;
						}
					}
				}
				if (request.stopRequested && request.storedMove && !request.runId) {
					setStartError({
						message: "Stop is not confirmed. Retry Stop when connected.",
						stopRequested: true,
						canForgetSelection: true,
					});
					return;
				}
				if (refusal) toast.error(refusal);
				if (refusal && request.storedMove && !request.runId) {
					if (await retireAcceptedMove(request)) return;
					if (!request.runId) {
						setStartError({
							message: `${refusal}. The saved selection is kept. Retry to check this request.`,
							stopRequested: !!request.stopRequested,
							canForgetSelection: true,
						});
						return;
					}
				}
				if (request.runId && (refusal || request.stopRequested)) {
					request.stopRequested = true;
					if (request.storedMove) {
						request.storedMove.stopRequested = true;
						await files_move_intake_update(request.storedMove);
					}
					const stopped = await convex.mutation(app_convex_api.files_transfer.stop, {
						membershipId,
						runId: request.runId,
					});
					if (stopped._nay) {
						setStartError({
							message: `${stopped._nay.message}. Stop was not confirmed. Retry to stop this request.`,
							stopRequested: true,
						});
						return;
					}
				}
				if (request.storedMove) await files_move_intake_delete(request.storedMove);
				startRequestRef.current = null;
				setStartError(null);
			})()
				.catch(async (error) => {
					if (
						error instanceof Error &&
						error.message === "The saved Move selection is missing a page." &&
						(await retireAcceptedMove(request).catch(() => false))
					)
						return;
					console.error("[FilesClipboardProvider.paste] Failed to send paste request", { error });
					// A Move without saved input sent nothing to the server. Drop it so Copy and later Moves still work.
					if (request.kind === "move" && !request.storedMove) {
						startRequestRef.current = null;
						toast.error("Could not save the Move selection in this browser. Try again later.");
						return;
					}
					setStartError({
						message: request.stopRequested
							? "Stop was not confirmed. Retry to stop this request."
							: "Could not confirm Paste. Retry the same request when connected, or stop it from Activity.",
						stopRequested: !!request.stopRequested,
						canForgetSelection: !!request.storedMove && !request.runId,
					});
				})
				.finally(() => {
					startPendingRef.current = false;
					setIsStarting(false);
				});
		});

		const recoverMove = useFn(() => {
			setIsRecovering(true);
			files_move_intake_load({ userId, membershipId })
				.then(async (saved) => {
					if (!mountedRef.current) return;
					if (saved) {
						startRequestRef.current = {
							...saved,
							kind: "move",
							sourceIds: null,
							runId: saved.runId ?? undefined,
							storedMove: saved,
						};
						const request = startRequestRef.current;
						if (await retireAcceptedMove(request)) return;
						if (!mountedRef.current) return;
						// Resolve a lost reply before asking to start saved input.
						if (!request.runId && !request.stopRequested) {
							setStartError({
								message:
									"A Move selection is saved in this browser. Resume only if you still want to move these items.",
								stopRequested: false,
								resumeRequired: true,
							});
							return;
						}
						sendPaste();
					}
					setStartError(null);
				})
				.catch((error) => {
					console.error("[FilesClipboardProvider.recoverMove] Failed to load Move selection", { error });
					const request = startRequestRef.current;
					if (mountedRef.current && request) {
						setStartError({
							message: request.stopRequested
								? "Stop is not confirmed. Retry Stop when connected."
								: "Could not check the saved Move. Retry only if you still want to move these items.",
							stopRequested: !!request.stopRequested,
							canForgetSelection: !request.runId,
						});
						return;
					}
					// Do not block Paste here. Copy does not need browser storage, and a new Move refuses when it cannot save.
					if (mountedRef.current) toast.error("Could not load the saved Move. Reload the page to try again.");
				})
				.finally(() => {
					if (mountedRef.current) setIsRecovering(false);
				});
		});

		useEffect(() => recoverMove(), [recoverMove]);

		const confirmMove = useFn((onConfirm: () => void) => {
			if (moveConfirmRef.current) return;
			moveConfirmRef.current = onConfirm;
			setIsMoveConfirmOpen(true);
		});

		const answerMoveConfirm = useFn((confirmed: boolean) => {
			const onConfirm = moveConfirmRef.current;
			moveConfirmRef.current = null;
			setIsMoveConfirmOpen(false);
			if (confirmed) onConfirm?.();
		});

		/**
		 * Start a Move the person confirmed. The box can stay open for a while, so check again that nothing
		 * else started and that a Cut is still the same one. Never send a selection that changed.
		 */
		const startConfirmedMove = useFn(
			(args: {
				membershipId: app_convex_Id<"organizations_workspaces_users">;
				sourceIds: app_convex_Id<"files_nodes">[];
				revision: string | null;
				targetParentId: app_convex_Doc<"files_nodes">["parentId"];
			}) => {
				if (
					args.membershipId !== membershipId ||
					isTransferBusy ||
					startPendingRef.current ||
					startRequestRef.current
				) {
					toast.error("Wait for the current file operation to finish.");
					return;
				}
				if (
					args.revision !== null &&
					(clipboard?.mode !== "cut" ||
						clipboard.revision !== args.revision ||
						clipboard.sourceIds.length !== args.sourceIds.length)
				) {
					toast.error("The cut items changed. Cut them again, then paste.");
					return;
				}
				startRequestRef.current = {
					requestId: crypto.randomUUID(),
					kind: "move",
					sourceIds: args.sourceIds,
					sourceCount: args.sourceIds.length,
					revision: args.revision,
					targetParentId: args.targetParentId,
				};
				sendPaste();
			},
		);

		const paste = useFn((targetParentId: app_convex_Doc<"files_nodes">["parentId"]) => {
			if (!clipboard || isPasting || startPendingRef.current || startRequestRef.current) return;
			// A Move can change who has access and end public links, so it asks first. A Copy does not.
			if (clipboard.mode === "cut") {
				const selection = {
					membershipId,
					sourceIds: clipboard.sourceIds,
					revision: clipboard.revision,
					targetParentId,
				};
				confirmMove(() => startConfirmedMove(selection));
				return;
			}
			startRequestRef.current = {
				requestId: crypto.randomUUID(),
				kind: "copy",
				sourceIds: clipboard.sourceIds,
				sourceCount: clipboard.sourceIds.length,
				revision: null,
				targetParentId,
			};
			sendPaste();
		});

		const move = useFn(
			(sourceIds: app_convex_Id<"files_nodes">[], targetParentId: app_convex_Doc<"files_nodes">["parentId"]) => {
				if (sourceIds.length === 0) return;
				if (isPasting || startPendingRef.current || startRequestRef.current) {
					toast.error("Wait for the current file operation to finish.");
					return;
				}
				const selection = { membershipId, sourceIds: [...new Set(sourceIds)], revision: null, targetParentId };
				confirmMove(() => startConfirmedMove(selection));
			},
		);

		const finishCut = useFn(
			(
				finishedRunId: app_convex_Id<"files_transfer_runs">,
				revision: string,
				movedIds: ReadonlySet<app_convex_Id<"files_nodes">> | "stopped",
			) => {
				setClipboardValue((current) => {
					// A newer Cut or Copy changes the revision, so an older run finishing must not touch it.
					if (current?.revision !== revision) return current;
					if (movedIds === "stopped") return null;
					const sourceIds = current.sourceIds.filter((id) => !movedIds.has(id));
					return sourceIds.length > 0 ? { ...current, sourceIds } : null;
				});
				setCutRuns((current) =>
					current.map((item) => (item.runId === finishedRunId ? { ...item, finished: true } : item)),
				);
			},
		);
		const resume = useFn(() => (startRequestRef.current ? sendPaste() : recoverMove()));
		const discardSavedMove = useFn(() => {
			const request = startRequestRef.current;
			if (!request || startPendingRef.current) return;
			request.stopRequested = true;
			sendPaste();
		});
		const forgetSavedSelection = useFn(() => {
			const request = startRequestRef.current;
			if (!request?.storedMove || startPendingRef.current) return;
			startPendingRef.current = true;
			setIsStarting(true);
			files_move_intake_delete(request.storedMove, { forget: true })
				.then(() => {
					startRequestRef.current = null;
					setStartError(null);
					setClipboardValue((current) => (current?.revision === request.revision ? null : current));
				})
				.catch((error) => {
					console.error("[FilesClipboardProvider.forgetSavedSelection] Failed to forget selection", { error });
					toast.error("Could not forget the saved selection. Try again.");
				})
				.finally(() => {
					startPendingRef.current = false;
					setIsStarting(false);
				});
		});

		return (
			<FilesClipboardContext.Provider
				value={{
					clipboard,
					isPasting,
					setClipboard,
					clearClipboard,
					paste,
					move,
					confirmMove,
					openRun,
					watchRun,
				}}
			>
				{children}
				<FilesMoveConfirmModal
					open={isMoveConfirmOpen}
					onCancel={() => answerMoveConfirm(false)}
					onConfirm={() => answerMoveConfirm(true)}
				/>
				{watchedRuns.map((item) => (
					<ActivityJobToast
						key={item.runId}
						membershipId={membershipId}
						job={{ kind: "files_transfer_run", id: item.runId }}
						verbs={TRANSFER_VERBS[item.kind]}
						subject={item.subject}
						onOpen={() => openRun(item.runId)}
						onNeedsInput={() => openRun(item.runId)}
						onFinish={() => finishWatchedRun(item.runId)}
					/>
				))}
				{cutRuns
					.filter((item) => !item.finished)
					.map((item) => (
						<FilesCutReceipt
							key={item.runId}
							membershipId={membershipId}
							runId={item.runId}
							revision={item.revision}
							onFinish={finishCut}
						/>
					))}
				{startError && !isRunOpen ? (
					<div>
						<p role="alert">{startError.message}</p>
						<MyButton disabled={isStarting || isRecovering} onClick={resume}>
							{startError.stopRequested ? "Retry Stop" : startError.resumeRequired ? "Resume Move" : "Retry Paste"}
						</MyButton>
						{startError.resumeRequired ? (
							<MyButton disabled={isStarting || isRecovering} onClick={discardSavedMove}>
								Discard saved Move
							</MyButton>
						) : null}
						{startError.canForgetSelection ? (
							<>
								<p>Moves that already started keep going.</p>
								<MyButton disabled={isStarting || isRecovering} onClick={forgetSavedSelection}>
									Forget saved selection
								</MyButton>
							</>
						) : null}
					</div>
				) : null}
				{isRunOpen && runId ? (
					<FilesTransferRunModal
						key={runId}
						membershipId={membershipId}
						runId={runId}
						run={run}
						startError={startError}
						isStarting={isStarting}
						onResume={resume}
						onRetry={(nextRunId) => {
							const cutRun = cutRuns.find((item) => item.runId === runId);
							if (cutRun) setCutRuns((current) => [...current, { ...cutRun, runId: nextRunId, finished: false }]);
							openRun(nextRunId);
						}}
						onClose={() => setIsRunOpen(false)}
					/>
				) : null}
			</FilesClipboardContext.Provider>
		);
	}),
	{
		useContext() {
			const value = use(FilesClipboardContext);
			if (!value) throw new Error("FilesClipboardProvider.useContext must be used within FilesClipboardProvider");
			return value;
		},
		useHotkeys: useFilesClipboardHotkeys,
	},
);

export { FilesClipboardProvider };

const FilesCutReceipt = memo(function FilesCutReceipt(props: {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	runId: app_convex_Id<"files_transfer_runs">;
	revision: string;
	onFinish: (
		runId: app_convex_Id<"files_transfer_runs">,
		revision: string,
		movedIds: ReadonlySet<app_convex_Id<"files_nodes">> | "stopped",
	) => void;
}) {
	const { membershipId, runId, revision, onFinish } = props;
	const convex = useConvex();
	const run = useQuery(app_convex_api.files_transfer_status.get, {
		membershipId,
		runId,
	});
	const [attempt, setAttempt] = useState(0);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const receiptRef = useRef({
		cursor: null as string | null,
		movedIds: new Set<app_convex_Id<"files_nodes">>(),
	});
	const isFinished = run?.activity.finishedAt !== undefined;
	const stopped = run?.activity.status === "canceled";

	useEffect(() => {
		if (!isFinished) return;
		if (stopped) {
			onFinish(runId, revision, "stopped");
			return;
		}
		let active = true;
		setErrorMessage(null);
		(async (/* iife */) => {
			const receipt = receiptRef.current;
			while (active) {
				const page = await convex.query(app_convex_api.files_transfer_status.list_items, {
					membershipId,
					runId,
					state: "completed",
					paginationOpts: { numItems: 100, cursor: receipt.cursor },
				});
				if (!active) return;
				if (!page) throw new Error("Completed Move items are not available. Retry to clear this Cut.");
				for (const item of page.page) {
					if (item.movedNodeId) receipt.movedIds.add(item.movedNodeId);
				}
				if (page.isDone) {
					onFinish(runId, revision, receipt.movedIds);
					return;
				}
				receipt.cursor = page.continueCursor;
			}
		})().catch((error) => {
			console.error("[FilesCutReceipt] Failed to clear completed Cut items", {
				error,
			});
			if (active) setErrorMessage("Could not read completed Move items. Retry to clear this Cut.");
		});
		return () => {
			active = false;
		};
	}, [attempt, convex, isFinished, membershipId, onFinish, revision, runId, stopped]);

	if (!isFinished) return null;
	return errorMessage ? (
		<div>
			<p role="alert">{errorMessage}</p>
			<MyButton onClick={() => setAttempt((current) => current + 1)}>Retry clearing Cut</MyButton>
		</div>
	) : (
		<p role="status">Clearing completed Cut items…</p>
	);
});

function useFilesClipboardHotkeys(args: {
	target: RefObject<HTMLElement | null>;
	enabled?: boolean;
	getSourceIds: (event: KeyboardEvent, mode: FilesClipboard["mode"]) => app_convex_Id<"files_nodes">[];
	getTargetParentId: (event: KeyboardEvent) => app_convex_Doc<"files_nodes">["parentId"] | null;
}) {
	const { clipboard, isPasting, setClipboard, clearClipboard, paste } = FilesClipboardProvider.useContext();
	const options = { target: args.target, enabled: args.enabled ?? true, preventDefault: false, stopPropagation: false };
	const handleSetClipboard = (event: KeyboardEvent, mode: FilesClipboard["mode"]) => {
		// Leave selected text to the browser's normal copy and cut.
		if (event.defaultPrevented || event.isComposing || document.getSelection()?.isCollapsed === false) return;
		const sourceIds = args.getSourceIds(event, mode);
		if (sourceIds.length === 0) return;
		event.preventDefault();
		setClipboard(mode, sourceIds);
	};
	AppHotkeysProvider.useHotkey({ hotkey: "Mod+C", callback: (event) => handleSetClipboard(event, "copy"), options });
	AppHotkeysProvider.useHotkey({ hotkey: "Mod+X", callback: (event) => handleSetClipboard(event, "cut"), options });
	AppHotkeysProvider.useHotkey({
		hotkey: "Mod+V",
		callback: (event) => {
			if (event.defaultPrevented || event.isComposing || !clipboard || isPasting) return;
			const targetParentId = args.getTargetParentId(event);
			if (targetParentId === null) return;
			event.preventDefault();
			paste(targetParentId);
		},
		options,
	});
	AppHotkeysProvider.useHotkey({
		hotkey: "Escape",
		callback: (event) => {
			// Only a cut marks its rows, so only a cut gets an Escape cancel.
			if (event.defaultPrevented || event.isComposing || clipboard?.mode !== "cut" || isPasting) return;
			event.preventDefault();
			clearClipboard();
		},
		options,
	});
}
// #endregion provider

// #region move confirm
type FilesMoveConfirmModal_ClassNames = "FilesMoveConfirmModal" | "FilesMoveConfirmModal-text";

type FilesMoveConfirmModal_Props = {
	open: boolean;
	onCancel: () => void;
	onConfirm: () => void;
};

/**
 * Asked before every manual Move. A Move keeps direct invitations, but the new folder can give or take
 * access, and public links end. The text is the same for everybody, so it reads no access list and
 * tells nothing about who has access.
 */
const FilesMoveConfirmModal = memo(function FilesMoveConfirmModal(props: FilesMoveConfirmModal_Props) {
	const { open, onCancel, onConfirm } = props;

	const popoverRef = useRef<HTMLDivElement>(null);

	return (
		<MyModal
			open={open}
			setOpen={(nextOpen) => {
				if (!nextOpen) onCancel();
			}}
		>
			{/* Focus the box itself, not a button. A path rename opens it from the Enter key, and that same key
			    press would otherwise click the focused button (Cancel) at once. */}
			<MyModalPopover
				ref={popoverRef}
				className={"FilesMoveConfirmModal" satisfies FilesMoveConfirmModal_ClassNames}
				tabIndex={-1}
				initialFocus={popoverRef}
				unmountOnHide
			>
				<MyModalHeader>
					<MyModalHeading>Move items?</MyModalHeading>
					<MyModalDescription>Moving changes the path.</MyModalDescription>
				</MyModalHeader>
				<MyModalScrollableArea>
					<p className={"FilesMoveConfirmModal-text" satisfies FilesMoveConfirmModal_ClassNames}>
						People may gain or lose access. Deleted items inside a moved folder move too.
					</p>
					<p className={"FilesMoveConfirmModal-text" satisfies FilesMoveConfirmModal_ClassNames}>
						Moving a file to another folder ends its public link. Moving a folder ends public links inside it. Check
						your plugin approvals.
					</p>
				</MyModalScrollableArea>
				<MyModalFooter>
					<MyButton variant="ghost" onClick={onCancel}>
						Cancel
					</MyButton>
					<MyButton onClick={onConfirm}>Move</MyButton>
				</MyModalFooter>
				<MyModalCloseTrigger />
			</MyModalPopover>
		</MyModal>
	);
});
// #endregion move confirm

// #region menu items
export const FilesClipboardMenuItems = memo(function FilesClipboardMenuItems(props: {
	sourceIds: app_convex_Id<"files_nodes">[];
	canCut: boolean;
	canCopy: boolean;
	targetParentId: app_convex_Doc<"files_nodes">["parentId"] | null;
	targetName: string | null;
	canPaste: boolean;
}) {
	const { sourceIds, canCut, canCopy, targetParentId, targetName, canPaste } = props;
	const { clipboard, isPasting, setClipboard, paste } = FilesClipboardProvider.useContext();
	return (
		<>
			<MyMenuItem hideOnClick disabled={!canCut} onClick={() => setClipboard("cut", sourceIds)}>
				<MyMenuItemContent>
					<MyMenuItemContentIcon>
						<Scissors />
					</MyMenuItemContentIcon>
					<MyMenuItemContentPrimary>Cut</MyMenuItemContentPrimary>
				</MyMenuItemContent>
			</MyMenuItem>
			<MyMenuItem hideOnClick disabled={!canCopy} onClick={() => setClipboard("copy", sourceIds)}>
				<MyMenuItemContent>
					<MyMenuItemContentIcon>
						<Copy />
					</MyMenuItemContentIcon>
					<MyMenuItemContentPrimary>Copy</MyMenuItemContentPrimary>
				</MyMenuItemContent>
			</MyMenuItem>
			{targetParentId !== null ? (
				<MyMenuItem
					hideOnClick
					disabled={!canPaste || !clipboard || isPasting}
					aria-description={`Paste into ${targetName}`}
					onClick={() => paste(targetParentId)}
				>
					<MyMenuItemContent>
						<MyMenuItemContentIcon>
							<ClipboardPaste />
						</MyMenuItemContentIcon>
						<MyMenuItemContentPrimary>Paste</MyMenuItemContentPrimary>
					</MyMenuItemContent>
				</MyMenuItem>
			) : null}
		</>
	);
});
// #endregion menu items

// #region run modal
type ConflictChoices = app_convex_FunctionArgs<typeof app_convex_api.files_transfer.resolve_conflicts>;

type FilesTransferRunModal_ClassNames =
	| "FilesTransferRunModal"
	| "FilesTransferRunModal-title"
	| "FilesTransferRunModal-items"
	| "FilesTransferRunModal-defaults"
	| "FilesTransferRunModal-item"
	| "FilesTransferRunModal-path"
	| "FilesTransferRunModal-choice"
	| "FilesTransferRunModal-pages"
	| "FilesTransferRunModal-error";

const FilesTransferRunModal = memo(function FilesTransferRunModal(props: {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	runId: app_convex_Id<"files_transfer_runs">;
	run: FilesTransferRun | null | undefined;
	startError: { message: string; stopRequested: boolean; resumeRequired?: boolean } | null;
	isStarting: boolean;
	onResume: () => void;
	onRetry: (runId: app_convex_Id<"files_transfer_runs">) => void;
	onClose: () => void;
}) {
	const { membershipId, runId, run, startError, isStarting, onResume, onRetry, onClose } = props;
	const convex = useConvex();
	const { pendingStopSourceIds, stop } = AppActivitiesProvider.useContext();
	const [choices, setChoices] = useState<Record<string, ConflictChoices["choices"][number]["choice"]>>({});
	const [applyToRemaining, setApplyToRemaining] = useState<ConflictChoices["applyToRemaining"]>({
		file: null,
		folder: null,
	});
	const [cursors, setCursors] = useState<(string | null)[]>([null]);
	const itemState = run?.activity.status === "awaiting_input" ? "conflict" : undefined;
	const [previousItemState, setPreviousItemState] = useState(itemState);
	if (previousItemState !== itemState) {
		setPreviousItemState(itemState);
		setCursors([null]);
	}
	const itemPage = useQuery(
		app_convex_api.files_transfer_status.list_items,
		run
			? {
					membershipId,
					runId,
					state: itemState,
					paginationOpts: { numItems: 50, cursor: cursors[cursors.length - 1]! },
				}
			: "skip",
	);
	const [isSaving, setIsSaving] = useState(false);
	const retryRequestRef = useRef<string | null>(null);
	const hideButtonRef = useRef<HTMLButtonElement>(null);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [previousRevision, setPreviousRevision] = useState(run?.revision);
	const conflictChoiceName = `FilesTransferRunModal-${useId()}-choice`;

	if (previousRevision !== run?.revision) {
		setPreviousRevision(run?.revision);
		setChoices({});
		setApplyToRemaining({ file: null, folder: null });
		if (itemState === "conflict") setCursors([null]);
	}

	const status = run?.activity.status;
	const progress = run?.activity.progress;
	const isTerminal = run?.activity.finishedAt !== undefined;
	const isSelecting = run?.step === "uploading" || run?.step === "select" || run?.step === "normalize";
	const isStopPending = pendingStopSourceIds.has(runId);
	const conflicts = itemPage?.page.filter((item) => item.state === "conflict") ?? [];

	const completedLabel =
		run?.publication === "proposal" ? "ready for review" : run?.kind === "move" ? "moved" : "copied";

	const pageChoices = conflicts.map((item) => {
		const remaining = item.source && item.conflictKind === "name_conflict" ? applyToRemaining[item.kind] : null;

		// Replace needs a destination doc to act on. When another item in the same paste claims the name,
		// nothing is there yet, so the bulk choice cannot apply and the user picks per item.
		const choice = choices[item.itemId] ?? (remaining === "replace" && !item.conflict ? null : remaining);

		return {
			itemId: item.itemId,
			choice,
			...(item.conflict && choice === "replace"
				? {
						reviewedTarget: item.conflict.target,
						reviewedVersion: item.conflict.version,
					}
				: {}),
		};
	});

	const canContinue =
		conflicts.length > 0 &&
		pageChoices.every((selected, index) => {
			const item = conflicts[index]!;
			return (
				selected.choice === "skip" ||
				(item.source &&
					item.conflictKind === "name_conflict" &&
					(selected.choice === "keep_both" ||
						(item.conflict !== null &&
							(item.kind === "file" || run?.kind === "move") &&
							selected.choice === "replace")))
			);
		});

	// A Rename runs as a one-item Move. Name it as a Rename, and hide the counts, pages and bulk choices
	// that only help with many items.
	const isRename = run?.activity.source.kind === "files_transfer_run" && run.activity.source.isRename;

	const statusLabel =
		isStopPending && !isTerminal && status !== "stopping"
			? "Stop requested. Waiting for the server…"
			: !run
				? "Loading…"
				: run.step === "uploading" && !isTerminal && status !== "stopping"
					? "Loading selection…"
					: !isTerminal && run.activity.errorCode === files_MOVE_REPAIR_STUCK_CODE
						? "Files moved. Cleanup needs help."
						: // A wait notice can outlive the wait for one poll. A choice or a Stop wins over it.
							(status === "queued" || status === "running") && run.activity.errorCode === files_MOVE_WAIT_CODE
							? "Waiting for another Move in this workspace to finish."
							: (status === "queued" || status === "running") && run.activity.errorCode === files_INDEX_WAIT_CODE
								? "Waiting for search indexing in this workspace to finish."
								: status === "queued" ||
									  (status === "running" && (isSelecting || run.step === "discover" || run.step === "retry"))
									? "Checking files…"
									: status === "awaiting_input"
										? "Choose how to handle these files."
										: status === "running"
											? isRename
												? "Renaming…"
												: run.kind === "move"
													? "Moving files…"
													: "Copying files…"
											: status === "stopping"
												? "Stopping…"
												: status === "succeeded"
													? run.publication === "proposal"
														? "Ready for review."
														: "Completed."
													: status === "canceled"
														? "Stopped."
														: status === "partial"
															? "Some files completed."
															: status === "timed_out"
																? "Timed out."
																: "Failed.";

	const handleStop = useFn(() => {
		if (!run || !run.controls.canStop || isSaving || isStopPending) return;

		setErrorMessage(null);
		stop({ activityId: run.activity._id, sourceId: runId })
			.then((result) => {
				if (result._nay) setErrorMessage(result._nay.message);
			})
			.catch((error) => {
				console.error("[FilesTransferRunModal.handleStop] Failed to stop paste", { error });
				setErrorMessage("Stop was not confirmed. Reconnect and try again.");
			});
	});

	const handleContinue = useFn(() => {
		if (!run || !canContinue || isSaving || isStopPending) return;

		setIsSaving(true);
		setErrorMessage(null);
		convex
			.mutation(app_convex_api.files_transfer.resolve_conflicts, {
				membershipId,
				runId,
				revision: run.revision,
				choices: pageChoices.flatMap((selected) => (selected.choice ? [{ ...selected, choice: selected.choice }] : [])),
				applyToRemaining,
			})
			.then((result) => {
				if (result._nay) {
					setErrorMessage(result._nay.message);
					return;
				}

				// Continue disappears once the run goes on, or shows the next page of conflicts. Move focus to
				// Hide, which always stays, so keyboard focus does not fall to the page body.
				hideButtonRef.current?.focus();
			})
			.catch((error) => {
				console.error("[FilesTransferRunModal.handleContinue] Failed to resolve conflicts", { error });
				setErrorMessage("Could not save your choices. Try again when connected.");
			})
			.finally(() => setIsSaving(false));
	});

	const handleRetry = useFn(() => {
		if (!run?.controls.canRetry || isSaving) return;
		setIsSaving(true);
		setErrorMessage(null);
		if (!retryRequestRef.current) retryRequestRef.current = crypto.randomUUID();
		convex
			.mutation(app_convex_api.files_transfer.retry_remaining, {
				membershipId,
				runId,
				requestId: retryRequestRef.current,
			})
			.then((result) => {
				if (result._nay) {
					retryRequestRef.current = null;
					setErrorMessage(result._nay.message);
					return;
				}
				onRetry(result._yay.runId);
			})
			.catch((error) => {
				console.error("[FilesTransferRunModal.handleRetry] Failed to retry files", { error });
				setErrorMessage("Could not confirm the retry. Try again when connected.");
			})
			.finally(() => setIsSaving(false));
	});

	return (
		<MyModal
			open
			setOpen={(open) => {
				if (!open) onClose();
			}}
		>
			<MyModalPopover className={"FilesTransferRunModal" satisfies FilesTransferRunModal_ClassNames}>
				<MyModalHeader>
					<MyModalHeading className={"FilesTransferRunModal-title" satisfies FilesTransferRunModal_ClassNames}>
						{run ? <ActivityStatusIcon activity={run.activity} isRefusalOnly={false} /> : null}
						{!run ? "Paste files" : isRename ? "Rename item" : run.kind === "move" ? "Move files" : "Copy files"}
					</MyModalHeading>
					<MyModalDescription role="status">
						{run === null ? "This operation is no longer available." : statusLabel}
					</MyModalDescription>
				</MyModalHeader>
				<MyModalScrollableArea>
					{startError ? (
						<div>
							<p role="alert">{startError.message}</p>
							<MyButton disabled={isStarting} onClick={onResume}>
								{startError.stopRequested ? "Retry Stop" : startError.resumeRequired ? "Resume Move" : "Retry Paste"}
							</MyButton>
						</div>
					) : null}
					{run?.step === "uploading" && !isTerminal ? (
						<p>
							{run.kind === "move"
								? "If you reload, open this workspace again to continue."
								: "Keep this tab open until the copy starts."}
						</p>
					) : null}
					{progress && isSelecting && isTerminal ? <p role="status">Stopped before any files were found.</p> : null}
					{progress && !isSelecting && !isRename ? (
						<p role="status">
							{progress.completed} {completedLabel}, {progress.skipped} skipped, {progress.failed} failed,{" "}
							{progress.blocked} need a choice, {progress.canceled} stopped.{" "}
							{progress.total === null
								? `${progress.discovered} found. ${isTerminal ? "Stopped while finding files." : "Finding files…"}`
								: `${Math.max(0, progress.total - progress.completed - progress.skipped - progress.failed - progress.blocked - progress.canceled)} remaining.`}
						</p>
					) : null}
					{run && !isSelecting && itemPage === undefined ? <p role="status">Loading items…</p> : null}
					{itemPage === null ? <p>These items are no longer available.</p> : null}
					{itemPage && !isSelecting ? (
						<div className={"FilesTransferRunModal-items" satisfies FilesTransferRunModal_ClassNames}>
							{itemPage.page.map((item) => {
								const isConflict = status === "awaiting_input" && item.state === "conflict";
								const canChoose = item.source && item.conflictKind === "name_conflict";
								const selectedChoice = choices[item.itemId] ?? (canChoose ? applyToRemaining[item.kind] : null);
								return (
									<fieldset
										key={item.itemId}
										className={"FilesTransferRunModal-item" satisfies FilesTransferRunModal_ClassNames}
										disabled={isSaving || isStopPending}
									>
										<legend className={"FilesTransferRunModal-path" satisfies FilesTransferRunModal_ClassNames}>
											{item.source?.path ?? item.output?.path ?? item.lockedPath ?? "Unavailable item"}
										</legend>
										{isConflict ? (
											<>
												<p>
													{/* A Rename onto a name that was taken while it ran has its own text: the name, the folder,
													   and how to fix it. Show it instead of the general text, and only here. */}
													{!canChoose
														? item.errorMessage
															? item.errorMessage
															: item.conflictKind === "destination_changed"
																? "The destination changed or is no longer available. Skip it or stop."
																: "This item changed location or is no longer available. Skip it or stop."
														: item.conflict
															? "An item with this name is already there. Keep both adds a number to the name."
															: "Another item in this paste has the same name. Keep both adds a number to the name."}
												</p>
												{canChoose ? (
													<>
														{/* Only Replace acts on a destination doc, so it needs one to exist. A copied folder
														   has no Replace: a copy never merges into a folder. */}
														{item.conflict && (item.kind === "file" || run?.kind === "move") ? (
															<p className={"FilesTransferRunModal-path" satisfies FilesTransferRunModal_ClassNames}>
																Destination: {item.conflict.path}
															</p>
														) : null}
														<label
															className={"FilesTransferRunModal-choice" satisfies FilesTransferRunModal_ClassNames}
														>
															<MyRadio
																name={`${conflictChoiceName}-${item.itemId}`}
																checked={selectedChoice === "keep_both"}
																onChange={() => setChoices((current) => ({ ...current, [item.itemId]: "keep_both" }))}
															/>
															Keep both
														</label>
														{item.conflict && (item.kind === "file" || run?.kind === "move") ? (
															<label
																className={"FilesTransferRunModal-choice" satisfies FilesTransferRunModal_ClassNames}
															>
																<MyRadio
																	name={`${conflictChoiceName}-${item.itemId}`}
																	checked={selectedChoice === "replace"}
																	onChange={() => setChoices((current) => ({ ...current, [item.itemId]: "replace" }))}
																/>
																{item.kind === "file" ? "Replace" : "Replace empty folder"}
															</label>
														) : null}
													</>
												) : null}
												<label className={"FilesTransferRunModal-choice" satisfies FilesTransferRunModal_ClassNames}>
													<MyRadio
														name={`${conflictChoiceName}-${item.itemId}`}
														checked={selectedChoice === "skip"}
														onChange={() => setChoices((current) => ({ ...current, [item.itemId]: "skip" }))}
													/>
													Skip
												</label>
											</>
										) : (
											<>
												<p>
													{item.state === "completed"
														? run?.publication === "proposal"
															? "Ready for review"
															: "Saved"
														: item.state === "skipped"
															? item.lockedPath !== null
																? "Skipped: Permission denied"
																: "Skipped"
															: item.state === "failed"
																? "Failed"
																: item.state === "canceled"
																	? "Stopped"
																	: item.state === "conflict"
																		? "Needs a choice"
																		: "Preparing"}
												</p>
												{item.output ? (
													<p className={"FilesTransferRunModal-path" satisfies FilesTransferRunModal_ClassNames}>
														Destination: {item.output.path}
													</p>
												) : null}
											</>
										)}
										{item.errorMessage && !isConflict ? (
											<p className={"FilesTransferRunModal-error" satisfies FilesTransferRunModal_ClassNames}>
												{item.errorMessage}
											</p>
										) : null}
									</fieldset>
								);
							})}
							{itemPage.page.length === 0 ? <p>No items on this page.</p> : null}
						</div>
					) : null}
					{run && !isSelecting && !isRename ? (
						<div className={"FilesTransferRunModal-pages" satisfies FilesTransferRunModal_ClassNames}>
							<MyButton
								variant="ghost"
								disabled={isSaving || !itemPage || cursors.length === 1}
								onClick={() => setCursors((current) => current.slice(0, -1))}
							>
								Previous page
							</MyButton>
							<span role="status">Page {cursors.length}</span>
							<MyButton
								variant="ghost"
								disabled={isSaving || !itemPage || itemPage.isDone}
								onClick={() => {
									if (itemPage) setCursors((current) => [...current, itemPage.continueCursor]);
								}}
							>
								Next page
							</MyButton>
						</div>
					) : null}
					{status === "awaiting_input" && run && !isRename ? (
						<div className={"FilesTransferRunModal-defaults" satisfies FilesTransferRunModal_ClassNames}>
							{(["file", "folder"] as const).map((kind) => (
								<fieldset key={kind} disabled={isSaving || isStopPending}>
									<legend>Apply to remaining {kind} name conflicts</legend>
									{([null, "keep_both", "skip"] as const).map((choice) => (
										<label
											key={choice ?? "ask"}
											className={"FilesTransferRunModal-choice" satisfies FilesTransferRunModal_ClassNames}
										>
											<MyRadio
												name={`${conflictChoiceName}-remaining-${kind}`}
												checked={applyToRemaining[kind] === choice}
												onChange={() => setApplyToRemaining((current) => ({ ...current, [kind]: choice }))}
											/>
											{choice === null ? "Ask each time" : choice === "keep_both" ? "Keep both" : "Skip"}
										</label>
									))}
									{kind === "file" ? (
										<label className={"FilesTransferRunModal-choice" satisfies FilesTransferRunModal_ClassNames}>
											<MyRadio
												name={`${conflictChoiceName}-remaining-${kind}`}
												checked={applyToRemaining.file === "replace"}
												onChange={() => setApplyToRemaining((current) => ({ ...current, file: "replace" }))}
											/>
											Replace
										</label>
									) : null}
								</fieldset>
							))}
						</div>
					) : null}
					{errorMessage || run?.activity.errorMessage ? (
						<p role="alert" className={"FilesTransferRunModal-error" satisfies FilesTransferRunModal_ClassNames}>
							{errorMessage ?? run?.activity.errorMessage}
						</p>
					) : null}
				</MyModalScrollableArea>
				<MyModalFooter>
					<MyButton ref={hideButtonRef} variant="ghost" onClick={onClose}>
						{isTerminal ? "Close" : "Hide"}
					</MyButton>
					{run && !isTerminal ? (
						<MyButton
							variant="secondary"
							disabled={isSaving || isStopPending || !run.controls.canStop}
							onClick={handleStop}
						>
							{run.activity.progress.completed > 0
								? run.kind === "move"
									? "Stop and keep completed moves"
									: "Stop and keep completed copies"
								: "Stop"}
						</MyButton>
					) : null}
					{status === "awaiting_input" && run ? (
						<MyButton disabled={isSaving || isStopPending || !canContinue} onClick={handleContinue}>
							Continue
						</MyButton>
					) : null}
					{run?.controls.canRetry ? (
						<MyButton disabled={isSaving} onClick={handleRetry}>
							Retry remaining files
						</MyButton>
					) : null}
				</MyModalFooter>
				<MyModalCloseTrigger />
			</MyModalPopover>
		</MyModal>
	);
});
// #endregion run modal

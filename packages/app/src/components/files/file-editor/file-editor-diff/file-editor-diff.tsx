import "./file-editor-diff.css";
import { Check, Undo2 } from "lucide-react";
import { MyTooltip, MyTooltipArrow, MyTooltipContent, MyTooltipTrigger } from "@/components/my-tooltip.tsx";
import { app_monaco_THEME_NAME } from "@/lib/app-monaco-config.ts";
import { CoalescedRunner, usePromiseValue } from "@/lib/async.ts";
import React, { memo, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DiffEditor, type DiffEditorProps } from "@monaco-editor/react";
import { editor as monaco_editor, Range as monaco_Range } from "monaco-editor";
import { useConvex, useQuery } from "convex/react";
import { api } from "@/../convex/_generated/api.js";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { files_unsaved_text_capture, type files_UnsavedText } from "@/lib/files-unsaved-text.ts";
import { AppActivitiesProvider } from "@/lib/app-activities-context.tsx";
import { cn, copy_to_clipboard, should_never_happen, sx } from "@/lib/utils.ts";
import type { AppElementId } from "@/lib/dom-utils.ts";
import { app_qa_register_monaco_editor } from "@/lib/app-qa.ts";
import { MyBadge } from "@/components/my-badge.tsx";
import { MyButton, MyButtonIcon } from "@/components/my-button.tsx";
import { MySpinner } from "@/components/my-spinner.tsx";
import {
	file_editor_get_size_badge_text,
	file_editor_get_size_error_message,
	file_editor_get_size_status_message,
} from "@/lib/file-editor.ts";
import { files_PENDING_MOVE_ACCESS_NOTE, type files_PresenceStore } from "@/lib/files.ts";
import {
	app_convex,
	app_convex_api,
	app_convex_wait_new_query_value,
	type app_convex_Doc,
	type app_convex_Id,
} from "@/lib/app-convex-client.ts";
import { CheckCheck, RefreshCcw, Save, SaveAll, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Doc as YDoc, encodeStateAsUpdate } from "yjs";
import { useFn, useStateRef } from "@/hooks/utils-hooks.ts";
import { useStableQuery } from "@/hooks/convex-hooks.ts";
import {
	files_MAX_TEXT_CONTENT_BYTES,
	files_fetch_file_pending_update_yjs_state,
	files_fetch_file_yjs_state_and_text,
	files_get_comment_thread_ids_from_markdown,
	files_get_utf8_byte_size,
	files_monaco_execute_edits_with_read_only_fallback,
	files_pending_update_content_is_stale,
	files_pending_update_has_content,
	files_persist_file_pending_update_rebased_state,
	files_u8_to_array_buffer,
	files_upsert_file_pending_update,
	files_yjs_reconcile_branch_with_local_text,
	files_yjs_rebase_branch_with_local_text,
	type files_PendingTarget,
	type files_YjsRootKind,
} from "@/lib/files.ts";
import { files_monaco_create_editor_model, files_monaco_listen_selection_for_ai_chat } from "@/lib/files-monaco.ts";
import { files_yjs_doc_clone, files_yjs_doc_create_from_array_buffer_update } from "../../../../../shared/files-yjs.ts";
import { files_yjs_doc_get_text } from "../../../../../shared/files-tiptap.ts";
import { FileEditorCommentsSidebar } from "../file-editor-comments-sidebar.tsx";
import { FileEditorSnapshotsModal } from "../file-editor-snapshots-modal.tsx";
import { Result } from "common/errors-as-values-utils.ts";
import { FileEditorDiffSkeleton } from "./file-editor-diff-skeleton.tsx";
import { FileEditorMonacoTopViewZone } from "../file-editor-monaco-top-view-zone.tsx";
import type { FileEditor_Props, FileEditor_Ref } from "../file-editor.tsx";

// #region toolbar
type FileEditorDiffToolbarActions_ClassNames =
	| "FileEditorDiffToolbarActions"
	| "FileEditorDiffToolbarActions-button"
	| "FileEditorDiffToolbarActions-button-accept-all"
	| "FileEditorDiffToolbarActions-button-accept-all-and-save"
	| "FileEditorDiffToolbarActions-button-discard-all"
	| "FileEditorDiffToolbarActions-icon"
	| "FileEditorDiffToolbarActions-size-badge";

type FileEditorDiffToolbarActions_Props = {
	byteSize: number;
	editable: boolean;
	/**
	 * Hide Sync when collaboration is off because the file has no live Yjs document.
	 */
	showSync: boolean;
	/**
	 * Show versions when the current document can be restored from this view.
	 */
	showSnapshots: boolean;
	isSaveDisabled: boolean;
	isSyncDisabled: boolean;
	isAcceptAllDisabled: boolean;
	isAcceptAllAndSaveDisabled: boolean;
	isDiscardAllDisabled: boolean;
	nodeId: app_convex_Id<"files_nodes"> | null;
	sessionId: string;
	toolbarPortalHost: HTMLElement;
	getCurrentText: () => string;
	onApplySnapshotText: (markdown: string) => void;
	onClickSave: () => void;
	onClickSync: () => void;
	onClickAcceptAll: () => void;
	onClickAcceptAllAndSave: () => void;
	onClickDiscardAll: () => void;
};

const FileEditorDiffToolbarActions = memo(function FileEditorDiffToolbarActions(
	props: FileEditorDiffToolbarActions_Props,
) {
	const {
		byteSize,
		editable,
		showSync,
		showSnapshots,
		isSaveDisabled,
		isSyncDisabled,
		isAcceptAllDisabled,
		isAcceptAllAndSaveDisabled,
		isDiscardAllDisabled,
		nodeId,
		sessionId,
		toolbarPortalHost,
		getCurrentText,
		onApplySnapshotText,
		onClickSave,
		onClickSync,
		onClickAcceptAll,
		onClickAcceptAllAndSave,
		onClickDiscardAll,
	} = props;

	const sizeBadge = file_editor_get_size_badge_text(byteSize);

	return createPortal(
		<div
			role="group"
			aria-label="Diff editor actions"
			className={cn("FileEditorDiffToolbarActions" satisfies FileEditorDiffToolbarActions_ClassNames)}
		>
			<MyButton
				variant="ghost-highlightable"
				className={cn("FileEditorDiffToolbarActions-button" satisfies FileEditorDiffToolbarActions_ClassNames)}
				aria-label="Save staged changes"
				disabled={isSaveDisabled}
				onClick={onClickSave}
			>
				<MyButtonIcon
					className={cn("FileEditorDiffToolbarActions-icon" satisfies FileEditorDiffToolbarActions_ClassNames)}
				>
					<Save />
				</MyButtonIcon>
				Save
			</MyButton>
			{showSync && (
				<MyButton
					variant="ghost-highlightable"
					className={cn("FileEditorDiffToolbarActions-button" satisfies FileEditorDiffToolbarActions_ClassNames)}
					aria-label="Sync with live file"
					disabled={isSyncDisabled}
					onClick={onClickSync}
				>
					<MyButtonIcon
						className={cn("FileEditorDiffToolbarActions-icon" satisfies FileEditorDiffToolbarActions_ClassNames)}
					>
						<RefreshCcw />
					</MyButtonIcon>
					Sync
				</MyButton>
			)}
			<MyButton
				variant="ghost-highlightable"
				className={cn(
					"FileEditorDiffToolbarActions-button" satisfies FileEditorDiffToolbarActions_ClassNames,
					"FileEditorDiffToolbarActions-button-accept-all" satisfies FileEditorDiffToolbarActions_ClassNames,
				)}
				aria-label="Accept all pending changes in this file"
				disabled={isAcceptAllDisabled}
				onClick={onClickAcceptAll}
			>
				<MyButtonIcon
					className={cn("FileEditorDiffToolbarActions-icon" satisfies FileEditorDiffToolbarActions_ClassNames)}
				>
					<CheckCheck />
				</MyButtonIcon>
				Accept all
			</MyButton>
			<MyButton
				variant="ghost-highlightable"
				className={cn(
					"FileEditorDiffToolbarActions-button" satisfies FileEditorDiffToolbarActions_ClassNames,
					"FileEditorDiffToolbarActions-button-accept-all-and-save" satisfies FileEditorDiffToolbarActions_ClassNames,
				)}
				aria-label="Accept all pending changes and save"
				disabled={isAcceptAllAndSaveDisabled}
				onClick={onClickAcceptAllAndSave}
			>
				<MyButtonIcon
					className={cn("FileEditorDiffToolbarActions-icon" satisfies FileEditorDiffToolbarActions_ClassNames)}
				>
					<SaveAll />
				</MyButtonIcon>
				Accept all + save
			</MyButton>
			<MyButton
				variant="ghost-highlightable"
				className={cn(
					"FileEditorDiffToolbarActions-button" satisfies FileEditorDiffToolbarActions_ClassNames,
					"FileEditorDiffToolbarActions-button-discard-all" satisfies FileEditorDiffToolbarActions_ClassNames,
				)}
				aria-label="Discard all pending changes in this file"
				disabled={isDiscardAllDisabled}
				onClick={onClickDiscardAll}
			>
				<MyButtonIcon
					className={cn("FileEditorDiffToolbarActions-icon" satisfies FileEditorDiffToolbarActions_ClassNames)}
				>
					<Trash2 />
				</MyButtonIcon>
				Discard all
			</MyButton>
			{sizeBadge && (
				<MyBadge
					variant={sizeBadge.isOverCap ? "destructive" : "secondary"}
					className={cn("FileEditorDiffToolbarActions-size-badge" satisfies FileEditorDiffToolbarActions_ClassNames)}
				>
					{sizeBadge.label}
				</MyBadge>
			)}
			{/*
				The badge is silent, so without this a screen reader user only finds out the file is
				too big when Save is rejected, and the draft sync stops with no feedback at all.
				*/}
			<span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
				{file_editor_get_size_status_message({ byteSize, blocks: "saving" })}
			</span>
			{showSnapshots && nodeId && (
				<FileEditorSnapshotsModal
					nodeId={nodeId}
					sessionId={sessionId}
					editable={editable}
					getCurrentText={getCurrentText}
					onApplySnapshotText={onApplySnapshotText}
				/>
			)}
		</div>,
		toolbarPortalHost,
	);
});
// #endregion toolbar

// #region stale toolbar
type FileEditorDiffStaleToolbarActions_ClassNames =
	| "FileEditorDiffStaleToolbarActions"
	| "FileEditorDiffStaleToolbarActions-button"
	| "FileEditorDiffStaleToolbarActions-icon";

type FileEditorDiffStaleToolbarActions_Props = {
	/**
	 * Id of the status line that explains why the proposal cannot be accepted.
	 */
	describedById: string;
	isBusy: boolean;
	isPreparing?: boolean;
	toolbarPortalHost: HTMLElement;
	onClickRetry?: () => void;
	onCopyAccepted?: () => void;
	onCopyProposed?: () => void;
	onClickDiscard: () => void;
};

/**
 * Keep both text copies available while Review updates an old proposal. Retry follows a failed
 * preparation. Discard does not require content.write, like the pending list.
 */
const FileEditorDiffStaleToolbarActions = memo(function FileEditorDiffStaleToolbarActions(
	props: FileEditorDiffStaleToolbarActions_Props,
) {
	const {
		describedById,
		isBusy,
		isPreparing,
		toolbarPortalHost,
		onClickRetry,
		onCopyAccepted,
		onCopyProposed,
		onClickDiscard,
	} = props;

	return createPortal(
		<div
			role="group"
			aria-label="Diff editor actions"
			className={cn("FileEditorDiffStaleToolbarActions" satisfies FileEditorDiffStaleToolbarActions_ClassNames)}
		>
			{onClickRetry && (
				<MyButton
					variant="ghost-highlightable"
					aria-describedby={describedById}
					aria-busy={isPreparing}
					onClick={onClickRetry}
				>
					Retry
				</MyButton>
			)}
			{onCopyAccepted && (
				<MyButton variant="ghost-highlightable" onClick={onCopyAccepted}>
					Copy accepted text
				</MyButton>
			)}
			{onCopyProposed && (
				<MyButton variant="ghost-highlightable" onClick={onCopyProposed}>
					Copy proposed text
				</MyButton>
			)}
			<MyButton
				variant="ghost-highlightable"
				className={cn(
					"FileEditorDiffStaleToolbarActions-button" satisfies FileEditorDiffStaleToolbarActions_ClassNames,
				)}
				aria-describedby={describedById}
				// Keep the button enabled while the discard runs, or the browser throws a keyboard user
				// out to the page body. The click handler ignores a second press instead.
				aria-busy={isBusy}
				onClick={onClickDiscard}
			>
				<MyButtonIcon
					className={cn(
						"FileEditorDiffStaleToolbarActions-icon" satisfies FileEditorDiffStaleToolbarActions_ClassNames,
					)}
				>
					<Trash2 />
				</MyButtonIcon>
				Discard proposal
			</MyButton>
		</div>,
		toolbarPortalHost,
	);
});
// #endregion stale toolbar

// #region top sticky floating container
type FileEditorDiffTopStickyFloatingContainer_ClassNames = "FileEditorDiffTopStickyFloatingContainer";

type FileEditorDiffTopStickyFloatingContainer_Props = {
	topStickyFloatingSlot: React.ReactNode;
};

const FileEditorDiffTopStickyFloatingContainer = memo(function FileEditorDiffTopStickyFloatingContainer(
	props: FileEditorDiffTopStickyFloatingContainer_Props,
) {
	const { topStickyFloatingSlot } = props;

	return (
		<div
			className={cn(
				"FileEditorDiffTopStickyFloatingContainer" satisfies FileEditorDiffTopStickyFloatingContainer_ClassNames,
			)}
		>
			{topStickyFloatingSlot}
		</div>
	);
});
// #endregion top sticky floating container

// #region widget accept discard
type FileEditorDiffWidgetAcceptDiscard_ClassNames =
	| "FileEditorDiffWidgetAcceptDiscard"
	| "FileEditorDiffWidgetAcceptDiscard-monaco-decoration"
	| "FileEditorDiffWidgetAcceptDiscard-accept-button"
	| "FileEditorDiffWidgetAcceptDiscard-discard-button"
	| "FileEditorDiffWidgetAcceptDiscard-icon";

type FileEditorDiffWidgetAcceptDiscard_Props = {
	onAccept: () => void;
	onDiscard: () => void;
};

class FileEditorDiffWidgetAcceptDiscard_Monaco implements monaco_editor.IContentWidget {
	allowEditorOverflow: monaco_editor.IContentWidget["allowEditorOverflow"] = true;

	args: {
		editor: monaco_editor.IStandaloneCodeEditor;
		anchorName: string;
		index: number;
		lineNumber: number;
	};

	id: string;
	node: HTMLDivElement;

	decorations: monaco_editor.IEditorDecorationsCollection;

	disposeAbortController: AbortController;

	constructor(args: typeof this.args) {
		this.args = args;
		this.id = `FileEditorDiffWidgetAcceptDiscard-${this.args.index}`;

		this.node = document.createElement("div");
		this.node.classList.add("FileEditorDiffWidgetAcceptDiscard" satisfies FileEditorDiffWidgetAcceptDiscard_ClassNames);

		this.decorations = this.args.editor.createDecorationsCollection([this.createDecoration(this.args.lineNumber)]);

		this.disposeAbortController = new AbortController();

		const decorationsOnDidChangeDisposable = this.decorations.onDidChange(() => {
			this.args.editor.layoutContentWidget(this);
		});

		this.disposeAbortController.signal.addEventListener("abort", () => {
			decorationsOnDidChangeDisposable.dispose();
		});
	}

	getId: monaco_editor.IContentWidget["getId"] = () => {
		return this.id;
	};

	getDomNode: monaco_editor.IContentWidget["getDomNode"] = () => {
		return this.node;
	};

	getPosition: monaco_editor.IContentWidget["getPosition"] = () => {
		const range = this.decorations.getRange(0);
		if (!range) {
			const error = should_never_happen("[AcceptDiscardContentWidget.getPosition] Missing `range`", {
				range,
			});
			console.error(error);
			return null;
		}
		return {
			position: { lineNumber: range.startLineNumber, column: 1 },
			preference: [monaco_editor.ContentWidgetPositionPreference.EXACT],
			positionAffinity: monaco_editor.PositionAffinity.Right,
		};
	};

	beforeRender: monaco_editor.IContentWidget["beforeRender"] = () => {
		return {
			width: 52,
			height: 24,
		};
	};

	afterRender: monaco_editor.IContentWidget["afterRender"] = (position, coordinate) => {
		if (!coordinate) {
			this.node.style.display = "none";
			return;
		}

		// Anchor the widget to the editor's own top; page rows above must not push it down.
		this.node.style.top = `calc(anchor(top) + ${coordinate.top}px)`;
		this.node.style.transform = `translate3d(102px, 0, 0)`;
		this.node.style.display = "flex";
		this.node.style.left = `anchor(left)`;
		this.node.style.setProperty("position-anchor", this.args.anchorName);
	};

	private createDecoration(lineNumber: number): monaco_editor.IModelDeltaDecoration {
		return {
			range: new monaco_Range(lineNumber, 1, lineNumber, 1),
			options: {
				className:
					"FileEditorDiffWidgetAcceptDiscard-monaco-decoration" satisfies FileEditorDiffWidgetAcceptDiscard_ClassNames,
				stickiness: monaco_editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
				isWholeLine: false,
			},
		};
	}

	get disposed(): boolean {
		return this.disposeAbortController.signal.aborted;
	}

	updateLine(lineNumber: number) {
		this.args.lineNumber = lineNumber;
		this.decorations.set([this.createDecoration(lineNumber)]);
	}

	dispose() {
		this.disposeAbortController.abort();
		this.decorations.clear();
		this.args.editor.removeContentWidget(this);
	}
}

const FileEditorDiffWidgetAcceptDiscard = memo(function FileEditorDiffWidgetAcceptDiscard(
	props: FileEditorDiffWidgetAcceptDiscard_Props,
) {
	const { onAccept, onDiscard } = props;

	const handleMouseDown = useFn((e: React.MouseEvent) => {
		e.preventDefault();
	});

	const handleClickAccept = useFn((e: React.MouseEvent) => {
		e.preventDefault();
		onAccept();
	});

	const handleClickDiscard = useFn((e: React.MouseEvent) => {
		e.preventDefault();
		onDiscard();
	});

	return (
		<>
			<MyTooltip timeout={0} placement="top">
				<MyTooltipTrigger>
					<button
						type="button"
						className={cn(
							"FileEditorDiffWidgetAcceptDiscard-accept-button" satisfies FileEditorDiffWidgetAcceptDiscard_ClassNames,
						)}
						aria-label="Accept change"
						onMouseDown={handleMouseDown}
						onClick={handleClickAccept}
					>
						<Check
							className={cn(
								"FileEditorDiffWidgetAcceptDiscard-icon" satisfies FileEditorDiffWidgetAcceptDiscard_ClassNames,
							)}
						/>
					</button>
				</MyTooltipTrigger>
				<MyTooltipContent gutter={6}>
					<MyTooltipArrow />
					Accept change
				</MyTooltipContent>
			</MyTooltip>

			<MyTooltip timeout={0} placement="top">
				<MyTooltipTrigger>
					<button
						type="button"
						className={cn(
							"FileEditorDiffWidgetAcceptDiscard-discard-button" satisfies FileEditorDiffWidgetAcceptDiscard_ClassNames,
						)}
						aria-label="Discard change"
						onMouseDown={handleMouseDown}
						onClick={handleClickDiscard}
					>
						<Undo2
							className={cn(
								"FileEditorDiffWidgetAcceptDiscard-icon" satisfies FileEditorDiffWidgetAcceptDiscard_ClassNames,
							)}
						/>
					</button>
				</MyTooltipTrigger>
				<MyTooltipContent gutter={6}>
					<MyTooltipArrow />
					Discard change
				</MyTooltipContent>
			</MyTooltip>
		</>
	);
});
// #endregion widget accept discard

// #region collaborative root
type RemoteEditorContentState = {
	pendingUpdate: app_convex_Doc<"files_pending_updates"> | null;
	/**
	 * The saved version read with these panes. Private drafts have no saved version.
	 */
	pendingContentVersion: number | null;
	yjsLastSequenceId?: app_convex_Id<"files_yjs_docs_last_sequences">;
	baselineYjsDoc: YDoc;
	baselineMarkdown: string;
	stagedYjsDoc: YDoc;
	stagedMarkdown: string;
	unstagedYjsDoc: YDoc;
	unstagedMarkdown: string;
	/**
	 * The Yjs sequence the branches were built from. `null` for a proposal on a file with
	 * collaboration off, which has no Yjs document.
	 */
	yjsSequence: number | null;
};

function file_editor_diff_editor_base_yjs_sequence(args: {
	pendingUpdate: object | null | undefined;
	fileContentYjsSequence: number | undefined;
	remoteYjsSequence: number | undefined;
	lastSequenceSaved: number | undefined;
}) {
	if (args.pendingUpdate != null) {
		return args.remoteYjsSequence;
	}

	const sequenceCandidates = [args.fileContentYjsSequence, args.remoteYjsSequence, args.lastSequenceSaved].filter(
		(sequence): sequence is number => sequence != null,
	);

	if (sequenceCandidates.length === 0) {
		return undefined;
	}

	return Math.max(...sequenceCandidates);
}

function file_editor_diff_is_sync_disabled(args: {
	isSyncing: boolean;
	isSaving: boolean;
	serverSequence: number | null | undefined;
	editorBaseYjsSequence: number | undefined;
}) {
	return (
		args.isSyncing ||
		args.isSaving ||
		args.serverSequence == null ||
		args.editorBaseYjsSequence == null ||
		args.serverSequence <= args.editorBaseYjsSequence
	);
}

function file_editor_diff_should_apply_live_file_content_state(args: {
	pendingUpdate: object | null | undefined;
	isSaving: boolean;
	fileContentYjsSequence: number | undefined;
	lastSequenceSaved: number | undefined;
}) {
	if (args.pendingUpdate != null || args.isSaving || args.fileContentYjsSequence == null) {
		return false;
	}

	// Keep the post-save editor state until the fetched live file has caught up to
	// the sequence that save just committed. Content shape is not a staleness signal:
	// an empty file is a valid live state when its sequence is current.
	if (args.lastSequenceSaved != null && args.fileContentYjsSequence < args.lastSequenceSaved) {
		return false;
	}

	return true;
}

/**
 * Rejects content that the save would not be able to persist.
 *
 * Always measured from a raw model value, never from the `byteSize` state: "Accept all and
 * save" mutates the models and saves synchronously, so the state has not flushed yet.
 */
function check_markdown_fits_size_cap(markdown: string) {
	const markdownByteSize = files_get_utf8_byte_size(markdown);
	if (markdownByteSize <= files_MAX_TEXT_CONTENT_BYTES) {
		return true;
	}

	toast.error(file_editor_get_size_error_message(markdownByteSize));
	return false;
}

/**
 * A content discard deletes the doc, unless the doc also proposes a move or a delete. Then only
 * the text change goes, and that part stays in the Pending list.
 */
function content_discard_toast_text(
	pendingUpdate: Pick<app_convex_Doc<"files_pending_updates">, "pendingMove" | "pendingArchive">,
) {
	if (pendingUpdate.pendingArchive) return "Text change discarded. The delete is still pending.";
	if (pendingUpdate.pendingMove) return "Text change discarded. The move is still pending.";
	return "Proposal discarded";
}

function editor_content_states_match(left: RemoteEditorContentState, right: RemoteEditorContentState) {
	return (
		left.baselineMarkdown === right.baselineMarkdown &&
		left.stagedMarkdown === right.stagedMarkdown &&
		left.unstagedMarkdown === right.unstagedMarkdown &&
		left.yjsSequence === right.yjsSequence &&
		left.yjsLastSequenceId === right.yjsLastSequenceId &&
		left.pendingContentVersion === right.pendingContentVersion &&
		left.pendingUpdate?._id === right.pendingUpdate?._id &&
		left.pendingUpdate?.target.kind === right.pendingUpdate?.target.kind &&
		left.pendingUpdate?.target.id === right.pendingUpdate?.target.id &&
		left.pendingUpdate?.revision === right.pendingUpdate?.revision &&
		left.pendingUpdate?.content?.baseStateId === right.pendingUpdate?.content?.baseStateId &&
		left.pendingUpdate?.content?.stagedStateId === right.pendingUpdate?.content?.stagedStateId &&
		left.pendingUpdate?.content?.unstagedStateId === right.pendingUpdate?.content?.unstagedStateId &&
		left.pendingUpdate?.content?.rootKind === right.pendingUpdate?.content?.rootKind
	);
}

function pending_content_history_changed(
	left: NonNullable<app_convex_Doc<"files_pending_updates">["content"]>["base"] | undefined,
	right: NonNullable<app_convex_Doc<"files_pending_updates">["content"]>["base"] | undefined,
) {
	// Sequence changes within one lineage are synced without replacing local drafts.
	return (
		left?.kind !== right?.kind ||
		(left?.kind !== "new" && right?.kind !== "new" && left?.pendingContentVersion !== right?.pendingContentVersion) ||
		(left?.kind === "asset" && right?.kind === "asset" && left.assetId !== right.assetId) ||
		(left?.kind === "yjs" && right?.kind === "yjs" && left.lineageGeneration !== right.lineageGeneration)
	);
}

/**
 * Load the three canonical branch states of one pending update and read each one's text. The
 * states live in paged `files_pending_update_yjs_states` families, so each role is fetched page
 * by page and reassembled locally. Preserved branches keep their source shape until preparation
 * rebuilds them for the current node.
 */
async function create_editor_content_state_from_pending_update(args: {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	pendingUpdate: app_convex_Doc<"files_pending_updates">;
	pendingContentVersion: number | null;
	rootKind: files_YjsRootKind;
	yjsLastSequenceId?: app_convex_Id<"files_yjs_docs_last_sequences">;
}) {
	const { membershipId, pendingUpdate } = args;
	if (!files_pending_update_has_content(pendingUpdate)) {
		return Result({ _nay: { message: "Pending update has no content" } });
	}
	const rootKind = pendingUpdate.content.rootKind;

	const [baseBytes, stagedBytes, unstagedBytes] = await Promise.all([
		files_fetch_file_pending_update_yjs_state({
			membershipId,
			target: pendingUpdate.target,
			stateId: pendingUpdate.content.baseStateId,
		}),
		files_fetch_file_pending_update_yjs_state({
			membershipId,
			target: pendingUpdate.target,
			stateId: pendingUpdate.content.stagedStateId,
		}),
		files_fetch_file_pending_update_yjs_state({
			membershipId,
			target: pendingUpdate.target,
			stateId: pendingUpdate.content.unstagedStateId,
		}),
	]);
	if (baseBytes._nay) return baseBytes;
	if (stagedBytes._nay) return stagedBytes;
	if (unstagedBytes._nay) return unstagedBytes;

	const baseYjsDoc = files_yjs_doc_create_from_array_buffer_update(baseBytes._yay);
	const stagedYjsDoc = files_yjs_doc_create_from_array_buffer_update(stagedBytes._yay);
	const unstagedYjsDoc = files_yjs_doc_create_from_array_buffer_update(unstagedBytes._yay);

	const baseMarkdown = files_yjs_doc_get_text({ yjsDoc: baseYjsDoc, rootKind });
	const stagedMarkdown = files_yjs_doc_get_text({ yjsDoc: stagedYjsDoc, rootKind });
	const unstagedMarkdown = files_yjs_doc_get_text({ yjsDoc: unstagedYjsDoc, rootKind });

	if (baseMarkdown._nay) return baseMarkdown;
	else if (stagedMarkdown._nay) return stagedMarkdown;
	else if (unstagedMarkdown._nay) return unstagedMarkdown;

	return Result({
		_yay: {
			pendingUpdate,
			pendingContentVersion: args.pendingContentVersion,
			yjsLastSequenceId: args.yjsLastSequenceId,
			baselineYjsDoc: baseYjsDoc,
			baselineMarkdown: baseMarkdown._yay,
			stagedYjsDoc,
			stagedMarkdown: stagedMarkdown._yay,
			unstagedYjsDoc,
			unstagedMarkdown: unstagedMarkdown._yay,
			yjsSequence: pendingUpdate.content.base.kind === "yjs" ? pendingUpdate.content.base.sequence : null,
		} satisfies RemoteEditorContentState,
	});
}

function create_editor_content_state_from_file_content_data(
	fileContentData: NonNullable<Awaited<ReturnType<typeof files_fetch_file_yjs_state_and_text>>>,
) {
	if (fileContentData.text._nay) {
		return null;
	}

	const text = fileContentData.text._yay;
	return {
		pendingUpdate: null,
		pendingContentVersion: fileContentData.pendingContentVersion,
		yjsLastSequenceId: fileContentData.yjsLastSequenceId,
		baselineYjsDoc: fileContentData.yjsDoc,
		baselineMarkdown: text,
		stagedYjsDoc: files_yjs_doc_clone({ yjsDoc: fileContentData.yjsDoc }),
		stagedMarkdown: text,
		unstagedYjsDoc: files_yjs_doc_clone({ yjsDoc: fileContentData.yjsDoc }),
		unstagedMarkdown: text,
		yjsSequence: fileContentData.yjsSequence,
	} satisfies RemoteEditorContentState;
}

type FileEditorDiff_ClassNames =
	| "FileEditorDiff"
	| "FileEditorDiff-editor"
	| "FileEditorDiff-refusal"
	| "FileEditorDiff-stale"
	| "FileEditorDiff-saved-draft"
	| "FileEditorDiff-move-note";

type FileEditorDiff_CssVars = {
	"--FileEditorDiff-anchor-name": string;
	"--FileEditorDiff-status-top-padding": string;
};

export type FileEditorDiff_Props = {
	ref?: React.Ref<Pick<FileEditor_Ref, "getPreviewSnapshot">>;
	isActive?: boolean;
	className?: string;
	target: files_PendingTarget;
	editable: boolean;
	privateRequiredParents: NonNullable<FileEditor_Props["privateRequiredParents"]>;
	editBlockReason?: "read_only" | "permission" | "in_trash" | null;
	/**
	 * The node's document shape, threaded from the node the ROUTE already resolved — never from
	 * the nullable content fetch, which has no value in exactly the refused case.
	 */
	rootKind: files_YjsRootKind;
	/**
	 * Monaco language for the node, derived from its content type via `files_monaco_language_id_of_content_type`.
	 */
	monacoLanguageId: string;
	pendingUpdateId?: app_convex_Id<"files_pending_updates">;
	/**
	 * Collaboration is off for this node. The review then loads only the proposal's branches:
	 * there is no live Yjs document to fetch or sync with.
	 */
	nonCollaborative: boolean;
	/**
	 * The `assetId` of the editor node `FileNodeView` chose: the selected file or a folder's README,
	 * for a node with collaboration off. The proposal is stale when its base asset differs: a
	 * member saved the file after the agent made the proposal. `null` for a collaborative node, or
	 * while that node has not loaded.
	 */
	committedAssetId: app_convex_Id<"files_r2_assets"> | null;
	/**
	 * Identifies the live document, including a fresh ON document whose counter starts over.
	 */
	yjsLastSequenceId?: app_convex_Id<"files_yjs_docs_last_sequences">;
	presenceStore: files_PresenceStore;
	threadId?: string;
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	serverSequence?: number;
	topSafeArea?: number;
	onExit: () => void;
	onTargetChange?: (target: files_PendingTarget, options?: { keepReview: boolean }) => void;
	onPreviewSnapshotChange?: () => void;
	topStickyFloatingSlot?: React.ReactNode;
	topViewZoneSlot?: React.ReactNode;
};

type FileEditorDiffInner_Props = FileEditorDiff_Props & {
	hoistingContainer: HTMLElement;
	currentPendingContentVersion: number | null;
	editorContentState: RemoteEditorContentState;
	isSaving: boolean;
	isSyncing: boolean;
	isSyncDisabled: boolean;
	/**
	 * See `isBranchReloading` in `FileEditorDiff`: the panes still show the old branches.
	 */
	isBranchReloading: boolean;
	/**
	 * The incoming branches use another document, base asset, or lineage.
	 */
	isHistoryChanging: boolean;
	needsPreparation: boolean;
	preparationError: string | null;
	preparedRestoreUpdate: Pick<app_convex_Doc<"files_pending_updates">, "_id" | "revision"> | null | undefined;
	/**
	 * The doc under review, or null when the collaborative view has no proposal. A content discard
	 * keeps a move or delete on the doc, and the toast for a proposal that is over says so.
	 */
	pendingUpdate: Pick<app_convex_Doc<"files_pending_updates">, "pendingMove" | "pendingArchive"> | null;
	/**
	 * Show the move note: the file has a pending move, even when its doc has no text yet, or a Save
	 * write reply just brought one. Save approves the move together with the text.
	 */
	showMoveNote: boolean;
	isDiscardingStaleProposal: boolean;
	onRetryPreparation: (afterRestore?: boolean) => void;
	onSave: (args: {
		flushPendingUpdateUpsertIfNeeded: () => Promise<
			false | { pendingUpdate: app_convex_Doc<"files_pending_updates"> | null }
		>;
	}) => void;
	onClickSync: (editorValues: { stagedMarkdown: string; unstagedMarkdown: string; reviewedRevision?: number }) => void;
	onClickDiscardStaleProposal: () => void;
};

const FileEditorDiffInner = memo(function FileEditorDiffInner(props: FileEditorDiffInner_Props) {
	const {
		ref,
		isActive = true,
		className,
		target,
		editable,
		rootKind,
		monacoLanguageId,
		pendingUpdateId,
		nonCollaborative,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		hoistingContainer,
		editorContentState,
		isSaving,
		isSyncing: isSyncingProp,
		isSyncDisabled,
		isBranchReloading,
		isHistoryChanging,
		needsPreparation,
		preparationError,
		preparedRestoreUpdate,
		pendingUpdate,
		showMoveNote,
		isDiscardingStaleProposal,
		topSafeArea,
		onRetryPreparation,
		onSave,
		onClickSync,
		onClickDiscardStaleProposal,
		onPreviewSnapshotChange,
		topStickyFloatingSlot,
		topViewZoneSlot,
	} = props;

	const { membershipId, userId } = AppTenantProvider.useContext();
	const nodeId = target.kind === "saved" ? target.id : null;

	const id = useId();
	const anchorName = `${"--FileEditorDiff-anchor-name" satisfies keyof FileEditorDiff_CssVars}-${id}`;
	const staleStatusId = `FileEditorDiff-${id}-stale-status`;
	// Whether keyboard focus is inside the toolbar. When the proposal turns stale, the toolbar is
	// replaced and a focused button would vanish under the user, so the Discard button takes the
	// focus instead. The focusout handler below keeps the flag true when the button was removed.
	const toolbarFocusWithinRef = useRef(false);
	// True while focus left the toolbar because of a swap or a busy window. The effects after the
	// focus listeners move it back once the toolbar is idle.
	const refocusToolbarWhenIdleRef = useRef(false);

	const editorRef = useRef<monaco_editor.IStandaloneDiffEditor | null>(null);
	const [mountedModifiedEditor, setMountedModifiedEditor] = useState<monaco_editor.IStandaloneCodeEditor | null>(null);
	const pendingUpdateSyncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const ignoredProgrammaticModelChangesRef = useRef(0);
	const [pendingUpdateSyncRunner] = useState(() => new CoalescedRunner());
	const lastAppliedRemoteEditorContentStateRef = useRef(editorContentState);
	// A saved draft can load before the reactive query updates the panes.
	const lastPersistedDraftRef = useRef<RemoteEditorContentState | null>(null);
	const endedPendingUpdateRef = useRef<Pick<app_convex_Doc<"files_pending_updates">, "_id" | "revision"> | null>(null);
	const resumePendingUpdateSyncRef = useRef(false);
	const replaceBranchesAfterPreparationRef = useRef(false);

	const [savedLocalDraft, setSavedLocalDraft] = useState<{
		stagedMarkdown: string;
		unstagedMarkdown: string;
		stagedChanged: boolean;
		unstagedChanged: boolean;
	} | null>(null);
	const [needsDraftReloadRef, setNeedsDraftReload, needsDraftReload] = useStateRef(false);
	const [isRestoringProposal, setIsRestoringProposal] = useState(false);
	const [draftSyncVersion, setDraftSyncVersion] = useState(0);

	const isSyncing = isSyncingProp || isRestoringProposal;

	const canEditDraft = useFn(
		() => editable && !needsPreparation && !isHistoryChanging && !needsDraftReloadRef.current && !isRestoringProposal,
	);
	const canWriteDraft = useFn(() => canEditDraft() && !isBranchReloading);
	const canReadSavedDraft = useFn(
		(draft: RemoteEditorContentState) =>
			!needsPreparation &&
			draft.pendingContentVersion === props.currentPendingContentVersion &&
			(target.kind === "private" ||
				!nonCollaborative ||
				(draft.pendingUpdate?.content?.base.kind === "asset" &&
					draft.pendingUpdate.content.base.assetId === props.committedAssetId)) &&
			!(
				editorContentState.pendingUpdate === null &&
				editorContentState.yjsSequence != null &&
				draft.yjsSequence != null &&
				editorContentState.yjsSequence > draft.yjsSequence
			),
	);

	const currentYjsLastSequenceId = useFn(() => props.yjsLastSequenceId);
	const getConfirmedDraft = useFn(() => {
		const paneState = lastAppliedRemoteEditorContentStateRef.current;
		const persisted = lastPersistedDraftRef.current;

		return persisted &&
			persisted.pendingUpdate?._id === paneState.pendingUpdate?._id &&
			(persisted.pendingUpdate?.content?.base.kind === "asset"
				? persisted.pendingUpdate.content.base.assetId
				: undefined) ===
				(paneState.pendingUpdate?.content?.base.kind === "asset"
					? paneState.pendingUpdate.content.base.assetId
					: undefined) &&
			persisted.yjsLastSequenceId === paneState.yjsLastSequenceId &&
			persisted.pendingContentVersion === paneState.pendingContentVersion &&
			(persisted.pendingUpdate?.revision ?? 0) > (paneState.pendingUpdate?.revision ?? 0)
			? persisted
			: paneState;
	});

	// Keep the initial diff inputs stable after mount because the React wrapper still watches these props.
	// Remote updates are applied through our owned Monaco models, so changing the props would reset the diff.
	const [initialOriginalMarkdown] = useState(editorContentState.stagedMarkdown);
	const [initialUnstagedMarkdown] = useState(editorContentState.unstagedMarkdown);

	const [commentThreadIds, setCommentThreadIds] = useState<string[]>([]);
	const commentThreadIdsKeyRef = useRef<string>("");
	const qaMonacoCleanupRef = useRef<(() => void) | null>(null);

	/** Content widgets for per-change actions (accept/discard) */
	const [contentWidgetsRef, setContentWidgets, contentWidgets] = useStateRef<
		FileEditorDiffWidgetAcceptDiscard_Monaco[]
	>([]);
	const isUnmountingRef = useRef(false);

	const monacoListenersDisposeAbortControllers = useRef<AbortController>(null);
	const [editorModelsRef, setEditorModels, editorModels] = useStateRef<{
		original: monaco_editor.ITextModel;
		modified: monaco_editor.ITextModel;
	} | null>(null);

	// `isDirty` compares staged content to the baseline.
	// `hasUnstagedChanges` compares staged content to the
	// unstaged diff buffer so save and accept/discard actions can enable independently
	// without depending on server state.
	const [isDirty, setIsDirty] = useState(() => {
		return editorContentState.stagedMarkdown !== editorContentState.baselineMarkdown;
	});
	const [hasUnstagedChanges, setHasUnstagedChanges] = useState(() => {
		return editorContentState.stagedMarkdown !== editorContentState.unstagedMarkdown;
	});

	// Both branches are sent on every draft sync and the server rejects the whole upsert if either
	// is over the cap, so the badge tracks the larger of the two: it answers "will my draft save?".
	const [byteSize, setByteSize] = useState(() => {
		return Math.max(
			files_get_utf8_byte_size(editorContentState.stagedMarkdown),
			files_get_utf8_byte_size(editorContentState.unstagedMarkdown),
		);
	});

	/**
	 * We can allow updated to the remote `pendingUpdate` to write in the editor
	 * only if there's no other local edit being sent to the server, otherwise
	 * we might end-up in situations where the user edits are reverted by the sync.
	 */
	const pendingUpdateSyncStatusRef = useRef<"idle" | "debouncing" | "mutation_in_flight">("idle");

	const isSaveDisabled =
		!editable || needsDraftReload || isSaving || isSyncing || (target.kind === "saved" && !isDirty);
	const isAcceptAllDisabled = !editable || needsDraftReload || isSaving || isSyncing || !hasUnstagedChanges;
	const isAcceptAllAndSaveDisabled = !editable || needsDraftReload || isSaving || isSyncing || !hasUnstagedChanges;
	const isDiscardAllDisabled = !editable || needsDraftReload || isSaving || isSyncing || !hasUnstagedChanges;
	const hasTopViewZoneSlot = topViewZoneSlot != null && topViewZoneSlot !== false;
	const editorTopPadding = Math.max(16, topSafeArea ?? 0);
	// Keep construction-only Monaco options stable because @monaco-editor/react deep-clones
	// option updates and DOM references in these options are cyclic.
	const [diffEditorOptions] = useState(() => {
		return {
			overflowWidgetsDomNode: hoistingContainer,
			originalEditable: false,
			renderSideBySide: false,
			ignoreTrimWhitespace: false,
			glyphMargin: false,
			lineDecorationsWidth: 72,
			renderMarginRevertIcon: false,
			renderGutterMenu: false,
			fixedOverflowWidgets: true,
			fontSize: 16,
			lineHeight: 22,
			wordWrap: "on",
			scrollBeyondLastLine: false,
			minimap: { enabled: false },
			scrollbar: { vertical: "visible" },
			padding: { top: 0, bottom: 64 },

			lineNumbers: "on",
			renderLineHighlight: "all",
			renderLineHighlightOnlyWhenFocus: true,

			// The two panes are named for screen readers in `handleOnMount` instead. Passing
			// `originalAriaLabel` / `modifiedAriaLabel` here does nothing: they never reach the inner
			// editors, so both panes keep an empty `aria-label`.
		} satisfies NonNullable<DiffEditorProps["options"]>;
	});

	const updateThreadIds = (markdown: string) => {
		const nextThreadIds = files_get_comment_thread_ids_from_markdown(markdown, rootKind);
		if (!nextThreadIds) {
			return;
		}

		const nextKey = nextThreadIds.join("\n");
		if (nextKey === commentThreadIdsKeyRef.current) {
			return;
		}
		commentThreadIdsKeyRef.current = nextKey;
		setCommentThreadIds(nextThreadIds);
	};

	/**
	 * Port from VS Code: `applyLineChanges(original, modified, diffs): string`
	 * from `vscode/extensions/git/src/staging.ts`
	 **/
	const applyDiffs = (diffs: ReadonlyArray<monaco_editor.ILineChange>): string => {
		if (!editorModelsRef.current) {
			const error = should_never_happen("[FileEditorDiff.applyDiffs] Missing `editorModels`", {
				editorModels: editorModelsRef.current,
			});
			console.error(error);
			throw error;
		}

		const originalLineCount = editorModelsRef.current.original.getLineCount();
		const originalLastLineMaxColumn = editorModelsRef.current.original.getLineMaxColumn(originalLineCount);
		const modifiedLineCount = editorModelsRef.current.modified.getLineCount();
		const modifiedLastLineMaxColumn = editorModelsRef.current.modified.getLineMaxColumn(modifiedLineCount);

		const resultParts: string[] = [];
		let currentLine = 0; // zero-based

		for (const diff of diffs) {
			const isInsertion = diff.originalEndLineNumber === 0;
			const isDeletion = diff.modifiedEndLineNumber === 0;

			let endLine: number;
			let endCharacter: number;

			if (isInsertion) {
				// Correctly handle EOF insertions (Monaco can't point at lineCount + 1).
				if (diff.originalStartLineNumber === originalLineCount) {
					endLine = originalLineCount;
					endCharacter = originalLastLineMaxColumn;
				} else {
					// `+ 1` converts 0-based line indexes to Monaco's 1-based range.
					endLine = diff.originalStartLineNumber + 1;
					endCharacter = 1;
				}
			}
			// isDeletion
			else {
				if (diff.originalEndLineNumber === editorModelsRef.current.original.getLineCount()) {
					// if this is a deletion at the very end of the document,then we need to account
					// for a newline at the end of the last line which may have been deleted
					// https://github.com/microsoft/vscode/issues/59670
					if (diff.originalStartLineNumber <= 1) {
						// Monaco ranges are 1-based; when the deleted block starts on the first line,
						// the unchanged prefix is an empty range at 1:1.
						endLine = 1;
						endCharacter = 1;
					} else {
						endLine = diff.originalStartLineNumber - 1;
						endCharacter = editorModelsRef.current.original.getLineMaxColumn(endLine);
					}
				} else {
					// Regular index normalization to convert 0-based indexes from `diff` to 1-based indexes for Monaco ranges.
					endLine = diff.originalStartLineNumber;
					endCharacter = 1;
				}
			}

			resultParts.push(
				editorModelsRef.current.original.getValueInRange(
					new monaco_Range(
						// `+ 1` converts 0-based line index to Monaco's 1-based range.
						currentLine === originalLineCount ? originalLineCount : currentLine + 1,
						currentLine === originalLineCount ? originalLastLineMaxColumn : 1,
						endLine,
						endCharacter,
					),
				),
			);

			if (!isDeletion) {
				let fromLine: number;
				let fromCharacter: number;

				// if this is an insertion at the very end of the document,
				// then we must start the next range after the last character of the
				// previous line, in order to take the correct eol
				if (isInsertion && diff.originalStartLineNumber === editorModelsRef.current.original.getLineCount()) {
					if (diff.modifiedStartLineNumber <= 1) {
						fromLine = 0;
						fromCharacter = 0;
					} else {
						fromLine = diff.modifiedStartLineNumber - 2;
						fromCharacter = editorModelsRef.current.modified.getLineContent(fromLine + 1).length;
					}
				} else {
					fromLine = diff.modifiedStartLineNumber - 1;
					fromCharacter = 0;
				}

				resultParts.push(
					editorModelsRef.current.modified.getValueInRange(
						new monaco_Range(
							// `+ 1` converts 0-based line index to Monaco's 1-based range.
							fromLine === modifiedLineCount ? modifiedLineCount : fromLine + 1,
							fromLine === modifiedLineCount ? modifiedLastLineMaxColumn : fromCharacter + 1,
							// `+ 1` converts 0-based line index to Monaco's 1-based range.
							diff.modifiedEndLineNumber === modifiedLineCount ? modifiedLineCount : diff.modifiedEndLineNumber + 1,
							diff.modifiedEndLineNumber === modifiedLineCount ? modifiedLastLineMaxColumn : 1,
						),
					),
				);
			}

			currentLine = isInsertion ? diff.originalStartLineNumber : diff.originalEndLineNumber;
		}

		resultParts.push(
			editorModelsRef.current.original.getValueInRange(
				new monaco_Range(
					// `+ 1` converts 0-based line index to Monaco's 1-based range.
					currentLine === originalLineCount ? originalLineCount : currentLine + 1,
					currentLine === originalLineCount ? originalLastLineMaxColumn : 1,
					originalLineCount,
					originalLastLineMaxColumn,
				),
			),
		);

		return resultParts.join("");
	};

	const pushChangeToStagedEditor = (newMarkdown: string) => {
		if (!editorModelsRef.current) {
			const error = should_never_happen("[FileEditorDiff.pushChangeToStagedEditor] Missing `editorModels`", {
				editor: editorRef.current,
				editorModels: editorModelsRef.current,
			});
			console.error(error);
			throw error;
		}

		// Apply edits at the model level so staged content can be updated even when
		// `originalEditable` is false (original editor is read-only).
		editorModelsRef.current.original.pushStackElement();
		editorModelsRef.current.original.applyEdits([
			{ range: editorModelsRef.current.original.getFullModelRange(), text: newMarkdown },
		]);
		editorModelsRef.current.original.pushStackElement();
	};

	const pushChangeToUnstagedEditor = (newMarkdown: string) => {
		if (!editorRef.current) {
			const error = should_never_happen("[FileEditorDiff.pushChangeToUnstagedEditor] Missing `editorRef.current`", {
				editor: editorRef.current,
			});
			console.error(error);
			throw error;
		}

		if (!editorModelsRef.current) {
			const error = should_never_happen("[FileEditorDiff.pushChangeToUnstagedEditor] Missing `editorModels`", {
				editor: editorRef.current,
				editorModels: editorModelsRef.current,
			});
			console.error(error);
			throw error;
		}

		// Prefer editor-level edits so undo/redo behavior stays consistent with Monaco's normal
		// editing workflow while the user can type. Monaco refuses `executeEdits` while the editor
		// is read-only, which is the case when the user lost write permission; the helper then
		// falls back to a model-level edit, otherwise the modified pane would stay empty on mount
		// and keep stale content on remote updates. A model-level edit still fires the model
		// change event, so the programmatic-change counter above stays balanced.
		files_monaco_execute_edits_with_read_only_fallback({
			editor: editorRef.current.getModifiedEditor(),
			model: editorModelsRef.current.modified,
			edits: [{ range: editorModelsRef.current.modified.getFullModelRange(), text: newMarkdown }],
		});
	};

	const updateEditorValues = (editorValues: { stagedMarkdown: string; unstagedMarkdown: string }) => {
		if (editorModelsRef.current && editorRef.current) {
			if (editorModelsRef.current.original.getValue() !== editorValues.stagedMarkdown) {
				ignoredProgrammaticModelChangesRef.current += 1;
				pushChangeToStagedEditor(editorValues.stagedMarkdown);
			}

			if (editorModelsRef.current.modified.getValue() !== editorValues.unstagedMarkdown) {
				ignoredProgrammaticModelChangesRef.current += 1;
				pushChangeToUnstagedEditor(editorValues.unstagedMarkdown);
			}
		}

		setIsDirty(editorValues.stagedMarkdown !== editorContentState.baselineMarkdown);
		setHasUnstagedChanges(editorValues.stagedMarkdown !== editorValues.unstagedMarkdown);
		// Programmatic writes above bump `ignoredProgrammaticModelChangesRef`, so the model change
		// listeners early-return and the draft-sync measure never runs for them. Measure here too.
		setByteSize(
			Math.max(
				files_get_utf8_byte_size(editorValues.stagedMarkdown),
				files_get_utf8_byte_size(editorValues.unstagedMarkdown),
			),
		);
		updateThreadIds(editorValues.stagedMarkdown);
	};

	const retireDraft = (pending: Pick<app_convex_Doc<"files_pending_updates">, "_id" | "revision">) => {
		const previous = endedPendingUpdateRef.current;
		if (!previous || previous._id !== pending._id || previous.revision < pending.revision) {
			endedPendingUpdateRef.current = pending;
		}
		lastPersistedDraftRef.current = null;
	};

	const keepDraftForReopen = useFn((reviewedState: RemoteEditorContentState) => {
		if (
			!canEditDraft() ||
			!canReadSavedDraft(reviewedState) ||
			!editorModelsRef.current ||
			currentYjsLastSequenceId() !== reviewedState.yjsLastSequenceId
		)
			return;
		setNeedsDraftReload(true);
		const confirmed = getConfirmedDraft();
		setSavedLocalDraft({
			stagedMarkdown: editorModelsRef.current.original.getValue(),
			unstagedMarkdown: editorModelsRef.current.modified.getValue(),
			stagedChanged: editorModelsRef.current.original.getValue() !== confirmed.stagedMarkdown,
			unstagedChanged: editorModelsRef.current.modified.getValue() !== confirmed.unstagedMarkdown,
		});
		if (pendingUpdateSyncTimeoutRef.current != null) {
			clearTimeout(pendingUpdateSyncTimeoutRef.current);
			pendingUpdateSyncTimeoutRef.current = null;
		}
		resumePendingUpdateSyncRef.current = false;
	});

	const upsertPendingUpdate = async () => {
		if (!canWriteDraft() || !editorModelsRef.current) {
			return false;
		}
		resumePendingUpdateSyncRef.current = false;
		const paneState = lastAppliedRemoteEditorContentStateRef.current;
		const persistedDraft = lastPersistedDraftRef.current;
		// A new proposal starts at revision 1. A first draft can still arrive before its query.
		const reviewedState =
			persistedDraft &&
			(paneState.pendingUpdate === null || persistedDraft.pendingUpdate?._id === paneState.pendingUpdate._id) &&
			persistedDraft.yjsLastSequenceId === paneState.yjsLastSequenceId &&
			persistedDraft.pendingContentVersion === paneState.pendingContentVersion &&
			(persistedDraft.pendingUpdate?.content?.base.kind === "asset"
				? persistedDraft.pendingUpdate.content.base.assetId
				: undefined) ===
				(paneState.pendingUpdate?.content?.base.kind === "asset"
					? paneState.pendingUpdate.content.base.assetId
					: undefined) &&
			(persistedDraft.pendingUpdate?.revision ?? 0) > (paneState.pendingUpdate?.revision ?? 0)
				? persistedDraft
				: paneState;
		const previousPendingUpdateId = reviewedState.pendingUpdate?._id ?? pendingUpdateId;
		const endedPendingUpdate = endedPendingUpdateRef.current;
		const reviewedPendingUpdateId =
			endedPendingUpdate &&
			previousPendingUpdateId === endedPendingUpdate._id &&
			(reviewedState.pendingUpdate?.revision ?? 0) <= endedPendingUpdate.revision
				? undefined
				: previousPendingUpdateId;

		const stagedMarkdown = editorModelsRef.current.original.getValue();
		const unstagedMarkdown = editorModelsRef.current.modified.getValue();

		// This debounce already reads both branches, so measuring here is only the byte count on top.
		const nextByteSize = Math.max(files_get_utf8_byte_size(stagedMarkdown), files_get_utf8_byte_size(unstagedMarkdown));
		setByteSize(nextByteSize);

		// The server rejects an over-cap upsert anyway, so sending it would only burn a request on
		// every keystroke pause. Stay silent here and let the toolbar badge and its live region
		// report the state: a toast on a 250ms debounce would fire continuously while typing.
		if (nextByteSize > files_MAX_TEXT_CONTENT_BYTES) {
			return false;
		}

		pendingUpdateSyncStatusRef.current = "mutation_in_flight";

		// With collaboration off, a proposal put back on the saved text is over: the server deletes
		// the doc (or keeps only its move or delete) and `FileEditorInner` leaves the view. Say so,
		// because the view closes by itself.
		const endedProposal =
			target.kind === "saved" &&
			nonCollaborative &&
			stagedMarkdown === unstagedMarkdown &&
			stagedMarkdown === editorContentState.baselineMarkdown
				? pendingUpdate
				: null;

		return files_upsert_file_pending_update({
			membershipId,
			target,
			expectedPendingContentVersion: reviewedState.pendingContentVersion,
			pendingUpdateId: reviewedPendingUpdateId,
			reviewedRevision: reviewedPendingUpdateId ? reviewedState.pendingUpdate?.revision : undefined,
			stagedText: stagedMarkdown,
			unstagedText: unstagedMarkdown,
		})
			.then(async (upsertResult) => {
				if (upsertResult._nay) {
					if (
						reviewedPendingUpdateId &&
						(upsertResult._nay.message === "Not found" ||
							upsertResult._nay.message === "Pending update changed, retry the write" ||
							upsertResult._nay.message === "Pending changes were revised, review the latest version")
					) {
						keepDraftForReopen(reviewedState);
					}
					console.error("[FileEditorDiff.upsertPendingUpdateNow] Failed to sync pending updates", {
						nay: upsertResult._nay,
						nodeId,
					});
					return false;
				}
				// The action returns its exact saved doc. ConvexReactClient.query can still return
				// an older cached doc here, which would make the next query apply our typing twice.
				const persisted = upsertResult._yay.pendingUpdate;
				const savedYjsLastSequenceId = upsertResult._yay.currentYjsLastSequenceId ?? undefined;
				if (!files_pending_update_has_content(persisted)) {
					if (persisted) retireDraft(persisted);
					else if (reviewedState.pendingUpdate) retireDraft(reviewedState.pendingUpdate);
				}
				if (
					files_pending_update_has_content(persisted) &&
					(persisted._id !== endedPendingUpdateRef.current?._id ||
						persisted.revision > endedPendingUpdateRef.current.revision) &&
					(reviewedPendingUpdateId == null || persisted._id === reviewedPendingUpdateId) &&
					!files_pending_update_content_is_stale(persisted, {
						assetId: props.committedAssetId ?? null,
						pendingContentVersion: props.currentPendingContentVersion!,
					}) &&
					canReadSavedDraft(reviewedState) &&
					currentYjsLastSequenceId() === reviewedState.yjsLastSequenceId &&
					savedYjsLastSequenceId === reviewedState.yjsLastSequenceId &&
					(persisted.content.base.kind === "asset" ? persisted.content.base.assetId : undefined) ===
						(reviewedState.pendingUpdate?.content?.base.kind === "asset"
							? reviewedState.pendingUpdate.content.base.assetId
							: undefined)
				) {
					const loaded = await create_editor_content_state_from_pending_update({
						membershipId,
						pendingUpdate: persisted,
						pendingContentVersion: reviewedState.pendingContentVersion,
						rootKind,
						yjsLastSequenceId: savedYjsLastSequenceId,
					}).catch((error) => {
						keepDraftForReopen(reviewedState);
						throw error;
					});
					if (loaded._nay) {
						keepDraftForReopen(reviewedState);
						return false;
					}
					if (
						(persisted._id !== endedPendingUpdateRef.current?._id ||
							persisted.revision > endedPendingUpdateRef.current.revision) &&
						canReadSavedDraft(reviewedState) &&
						currentYjsLastSequenceId() === reviewedState.yjsLastSequenceId
					) {
						lastPersistedDraftRef.current = loaded._yay;
					}
				}

				if (endedProposal) {
					toast.success(content_discard_toast_text(endedProposal));
				}
				return { pendingUpdate: persisted };
			})
			.finally(() => {
				if (pendingUpdateSyncStatusRef.current === "mutation_in_flight") {
					pendingUpdateSyncStatusRef.current = pendingUpdateSyncTimeoutRef.current != null ? "debouncing" : "idle";
				}
				setDraftSyncVersion((version) => version + 1);
			});
	};

	const scheduleUpsertPendingUpdate = () => {
		if (!canEditDraft()) return;
		resumePendingUpdateSyncRef.current = true;
		if (!canWriteDraft()) return;
		if (pendingUpdateSyncTimeoutRef.current != null) {
			window.clearTimeout(pendingUpdateSyncTimeoutRef.current);
		}

		if (pendingUpdateSyncStatusRef.current !== "mutation_in_flight") pendingUpdateSyncStatusRef.current = "debouncing";
		pendingUpdateSyncTimeoutRef.current = setTimeout(() => {
			pendingUpdateSyncTimeoutRef.current = null;
			pendingUpdateSyncRunner
				.run(async () => upsertPendingUpdate())
				.catch((error) => {
					console.error("[FileEditorDiff.schedulePendingUpdateSync] Error on sync pending updates", {
						error,
					});
				});
		}, 250);
	};

	const flushPendingUpdateUpsertIfNeeded = async () => {
		if (!canWriteDraft()) return false;
		if (pendingUpdateSyncTimeoutRef.current != null) {
			clearTimeout(pendingUpdateSyncTimeoutRef.current);
			pendingUpdateSyncTimeoutRef.current = null;
		}

		// Wait for older queued/in-flight work first, then force one fresh upsert from the
		// current editor models so save operates on the latest local draft state.
		const flushResult = await pendingUpdateSyncRunner.flush();
		if (flushResult.aborted) {
			return false;
		}

		const runResult = await pendingUpdateSyncRunner.run(async () => upsertPendingUpdate());
		if (runResult.aborted) {
			return false;
		}

		return runResult.value;
	};

	const discardAllDiffs = () => {
		if (!editorRef.current) {
			const error = should_never_happen("[FileEditorDiff.discardAllDiffs] Missing `editorRef.current`", {
				editor: editorRef.current,
			});
			console.error(error);
			throw error;
		}

		if (!editorModelsRef.current) {
			console.error(
				should_never_happen("[FileEditorDiff.discardAllDiffs] Missing `editorModels`", {
					editorModels: editorModelsRef.current,
				}),
			);
			return;
		}

		pushChangeToUnstagedEditor(editorModelsRef.current.original.getValue());
		editorRef.current.focus();
	};

	const acceptAllDiffs = () => {
		if (!editorRef.current) {
			const error = should_never_happen("[FileEditorDiff.acceptAllDiffs] Missing `editorRef.current`", {
				editor: editorRef.current,
			});
			console.error(error);
			throw error;
		}

		if (!editorModelsRef.current) {
			const error = should_never_happen("[FileEditorDiff.acceptAllDiffs] Missing `editorModels`", {
				editor: editorRef.current,
				editorModels: editorModelsRef.current,
			});
			console.error(error);
			throw error;
		}

		const result = editorModelsRef.current.modified.getValue();
		pushChangeToStagedEditor(result);
		editorRef.current.focus();
	};

	/** "Accept all" promotes the unstaged content into staged, so that is the content to measure. */
	const checkAcceptAllFitsSizeCap = useFn(() => {
		const unstagedMarkdown = editorModelsRef.current?.modified.getValue();
		// Let `acceptAllDiffs` report the missing models instead of failing quietly here.
		if (unstagedMarkdown === undefined) return true;
		return check_markdown_fits_size_cap(unstagedMarkdown);
	});

	const doSave = () => {
		if (!canWriteDraft()) return;
		// The save disables every toolbar button, and the browser drops the focus of a disabled
		// button to `body`. Remember whether focus was in the toolbar; the idle effect finishes the move.
		refocusToolbarWhenIdleRef.current = toolbarFocusWithinRef.current;

		if (!editorModelsRef.current) {
			const error = should_never_happen("[FileEditorDiff.handleClickSave] Missing editor models", {
				editor: editorRef.current,
				editorModels: editorModelsRef.current,
			});
			console.error(error);
			throw error;
		}

		// `isDirty` state can be stale here so we need to check from real raw values
		// when this function is called with "Accept All and save"
		const currentStagedMarkdown = editorModelsRef.current.original.getValue();
		const isDirtyNow = currentStagedMarkdown !== editorContentState.baselineMarkdown;

		if (isSaving || isSyncing || (target.kind === "saved" && !isDirtyNow)) return;

		// Keep the over-cap content out of `flushPendingUpdateUpsertIfNeeded` further down.
		if (!check_markdown_fits_size_cap(currentStagedMarkdown)) return;

		onSave({ flushPendingUpdateUpsertIfNeeded });
	};

	const getCurrentText = useFn(() => {
		return editorModelsRef.current?.original.getValue() ?? editorContentState.stagedMarkdown;
	});

	const getPreviewSnapshot = useFn<FileEditor_Ref["getPreviewSnapshot"]>(() => {
		const model = editorModelsRef.current?.modified;
		if (
			!model ||
			isUnmountingRef.current ||
			needsPreparation ||
			isHistoryChanging ||
			isBranchReloading ||
			needsDraftReloadRef.current ||
			isRestoringProposal
		) {
			return null;
		}
		const confirmed = getConfirmedDraft();
		const proposal = confirmed.pendingUpdate;
		const text = model.getValue();
		return {
			text,
			sourceKind: proposal ? "proposed_changes" : "editor_draft",
			isDirty: text !== confirmed.unstagedMarkdown,
			membershipId,
			target,
			rootKind,
			yjsLastSequenceId: confirmed.yjsLastSequenceId ?? null,
			pendingUpdate: proposal
				? {
						_id: proposal._id,
						target: proposal.target,
						revision: proposal.revision,
						content: proposal.content,
					}
				: null,
		};
	});

	const handlePreviewSnapshotChange = useFn(() => onPreviewSnapshotChange?.());

	// No `editable` guard here on purpose: this runs only after the backend already committed the
	// restore, so skipping the refresh when permission was removed mid-restore would leave the
	// editor showing stale content. The pre-action gate lives in the snapshots modal.
	const handleApplySnapshotText = useFn(() => {
		if (!nodeId) return;
		// Restore keeps the proposal. Its query marker starts preparation and reloads both branches.
		if (pendingUpdate) {
			setIsRestoringProposal(true);
			replaceBranchesAfterPreparationRef.current = true;
			onRetryPreparation(true);
			return;
		}
		// Use an async IIFE because the React compiler has problems with try catch finally blocks
		(async (/* iife */) => {
			const remoteData = await files_fetch_file_yjs_state_and_text({
				membershipId,
				nodeId,
			});

			if (!remoteData) {
				console.error(
					should_never_happen("[FileEditorDiff.handleApplySnapshotText] Missing `remoteData`", {
						remoteData,
					}),
				);
				return;
			}

			// Surface the refusal: a silent return would leave the editor showing content
			// the restore already replaced on the server.
			if (remoteData.text._nay) {
				console.error("[FileEditorDiff.handleApplySnapshotText] Error while fetching remote data", {
					nay: remoteData.text._nay,
				});
				toast.error("Failed to refresh the editor after the restore. Reload the file.");
				return;
			}

			updateEditorValues({
				stagedMarkdown: remoteData.text._yay,
				unstagedMarkdown: remoteData.text._yay,
			});
		})()
			.catch((err) => {
				console.error("[FileEditorDiff] Failed to apply snapshot restore", err);
				toast.error(err instanceof Error ? err.message : "Failed to restore snapshot");
			})
			.finally(() => {});
	});

	const handleClickSave = useFn(() => {
		if (!canWriteDraft() || isSaving || isSyncing) return;
		doSave();
	});

	const handleClickAcceptAllAndSave = useFn(() => {
		if (!canWriteDraft() || isSaving || isSyncing || !hasUnstagedChanges) return;
		// Check before accepting, not after: accepting copies the unstaged content into the staged
		// model, and an over-cap upsert is rejected, so an accept applied here would look applied
		// but silently disappear on reload.
		if (!checkAcceptAllFitsSizeCap()) return;
		acceptAllDiffs();
		doSave();
	});

	const handleClickAcceptAll = useFn(() => {
		if (!canWriteDraft() || isSaving || isSyncing || !hasUnstagedChanges) return;
		if (!checkAcceptAllFitsSizeCap()) return;
		acceptAllDiffs();
	});

	const handleClickDiscardAll = useFn(() => {
		if (!canWriteDraft() || isSaving || isSyncing || !hasUnstagedChanges) return;
		discardAllDiffs();
	});

	const handleClickSync = useFn(() => {
		if (!canWriteDraft() || isSyncDisabled) return;

		if (!editorModelsRef.current) {
			console.error(
				should_never_happen("[FileEditorDiff.handleClickSync] Missing local draft state", {
					nodeId,
					editor: editorRef.current,
					editorModels: editorModelsRef.current,
				}),
			);
			return;
		}

		// Use an async IIFE because the React compiler has problems with try catch finally blocks
		(async (/* iife */) => {
			// Drain pending updates writes before sync so an older debounced upsert cannot land
			// after the rebase/persist flow.
			if (pendingUpdateSyncTimeoutRef.current != null) {
				await flushPendingUpdateUpsertIfNeeded();
			} else {
				await pendingUpdateSyncRunner.flush();
			}

			if (!canWriteDraft()) return;
			if (!editorModelsRef.current) {
				toast.error("Missing local draft state while syncing");
				return;
			}

			onClickSync({
				stagedMarkdown: editorModelsRef.current.original.getValue(),
				unstagedMarkdown: editorModelsRef.current.modified.getValue(),
				reviewedRevision: getConfirmedDraft().pendingUpdate?.revision,
			});
		})().catch((error) => {
			console.error("[FileEditorDiff.handleClickSync] Error while preparing sync", {
				error,
				nodeId,
			});
			toast.error("Error while preparing sync");
		});
	});

	const handleClickWidgetAccept = useFn((index: number) => {
		if (!canWriteDraft() || isSaving || isSyncing) return;

		if (!editorRef.current) {
			const error = should_never_happen("[FileEditorDiff.handleClickWidgetAccept] Missing `editorRef.current`", {
				editor: editorRef.current,
			});
			console.error(error);
			return;
		}

		const diffToApply = editorRef.current.getLineChanges()?.at(index);
		if (!diffToApply) {
			const error = should_never_happen("[FileEditorDiff.handleClickWidgetAccept] Missing `diff`", {
				editor: editorRef.current,
				index,
			});
			console.error(error);
			return;
		}

		const newEditorContent = applyDiffs([diffToApply]);
		pushChangeToStagedEditor(newEditorContent);
		editorRef.current.focus();
	});

	const handleClickWidgetDiscard = useFn((index: number) => {
		if (!canWriteDraft() || isSaving || isSyncing) return;

		if (!editorRef.current) {
			const error = should_never_happen("[FileEditorDiff.handleClickWidgetDiscard] Missing `editorRef.current`", {
				editor: editorRef.current,
			});
			console.error(error);
			return;
		}

		const diffs = editorRef.current.getLineChanges();
		if (!diffs) {
			const error = should_never_happen("[FileEditorDiff.handleClickWidgetDiscard] Missing `diffs`", {
				editor: editorRef.current,
				index,
			});
			console.error(error);
			return;
		}

		const diffsToKeep = diffs.filter((_, i) => i !== index);
		if (diffsToKeep.length === diffs.length) {
			const error = should_never_happen("[FileEditorDiff.handleClickWidgetDiscard] No diff removed", {
				editor: editorRef.current,
				diffs,
				index,
			});
			console.error(error);
			return;
		}

		const newEditorContent = applyDiffs(diffsToKeep);
		pushChangeToUnstagedEditor(newEditorContent);
		editorRef.current.focus();
	});

	const handleOnMount = useFn<DiffEditorProps["onMount"]>((editor) => {
		editorRef.current = editor;
		editor.updateOptions({ readOnly: !canEditDraft() });
		setMountedModifiedEditor(editor.getModifiedEditor());

		const prevModels = [editor.getModel()?.original, editor.getModel()?.modified];
		const nextModels = {
			original: files_monaco_create_editor_model(initialOriginalMarkdown, monacoLanguageId),
			modified: files_monaco_create_editor_model(initialUnstagedMarkdown, monacoLanguageId),
		};
		setEditorModels(nextModels);
		editor.setModel(nextModels);
		prevModels.forEach((model) => model?.dispose());

		updateThreadIds(initialOriginalMarkdown);

		qaMonacoCleanupRef.current?.();
		const qaOriginalCleanup = app_qa_register_monaco_editor("diffOriginal", editor.getOriginalEditor());
		const qaModifiedCleanup = app_qa_register_monaco_editor("diffModified", editor.getModifiedEditor());
		qaMonacoCleanupRef.current = () => {
			qaOriginalCleanup();
			qaModifiedCleanup();
		};

		monacoListenersDisposeAbortControllers.current?.abort();
		monacoListenersDisposeAbortControllers.current = new AbortController();

		const disposeListenersObjects = [
			editor.getOriginalEditor().onDidChangeModelContent(() => {
				handlePreviewSnapshotChange();
				if (ignoredProgrammaticModelChangesRef.current > 0) {
					ignoredProgrammaticModelChangesRef.current -= 1;
					return;
				}

				const nextStagedMarkdown = editorModelsRef.current?.original.getValue();
				if (nextStagedMarkdown != null) {
					updateThreadIds(nextStagedMarkdown);
				}

				if (editorModelsRef.current) {
					const stagedMarkdown = editorModelsRef.current.original.getValue();
					setIsDirty(stagedMarkdown !== editorContentState.baselineMarkdown);
					setHasUnstagedChanges(stagedMarkdown !== editorModelsRef.current.modified.getValue());
				}

				scheduleUpsertPendingUpdate();
			}),
			editor.getModifiedEditor().onDidChangeModelContent(() => {
				handlePreviewSnapshotChange();
				if (ignoredProgrammaticModelChangesRef.current > 0) {
					ignoredProgrammaticModelChangesRef.current -= 1;
					return;
				}

				if (editorModelsRef.current) {
					const stagedMarkdown = editorModelsRef.current.original.getValue();
					// Editing the modified/unstaged side should not affect whether the
					// staged branch differs from the baseline.
					setHasUnstagedChanges(stagedMarkdown !== editorModelsRef.current.modified.getValue());
				}

				scheduleUpsertPendingUpdate();
			}),
			editor.onDidUpdateDiff(() => {
				if (!editorRef.current) {
					const error = should_never_happen("[FileEditorDiff.handleOnMount] missing `editorRef.current`", {
						editorRef,
					});
					console.error(error);
					return;
				}

				const changes = editorRef.current.getLineChanges() ?? [];

				const modifiedEditor = editorRef.current.getModifiedEditor();
				const originalEditor = editorRef.current.getOriginalEditor();
				const modifiedModel = editorModelsRef.current?.modified;
				const originalModel = editorModelsRef.current?.original;
				if (!originalEditor || !modifiedEditor || !modifiedModel || !originalModel) {
					const error = should_never_happen("[FileEditorDiff.handleOnMount] missing deps", {
						originalEditor,
						modifiedEditor,
						modifiedModel,
						originalModel,
					});
					console.error(error);
					return;
				}

				const modifiedEditorDomNode = modifiedEditor.getDomNode();
				if (!modifiedEditorDomNode) {
					const error = should_never_happen(
						"[FileEditorDiff.handleOnMount modifiedEditor.getDomNode] Missing `modifiedEditorDomNode`",
						{
							modifiedEditor,
						},
					);
					console.error(error);
					return;
				}

				const newContentWidgets = [...contentWidgetsRef.current];

				// Remove widgets for changes that no longer exist
				const removedContentWidgets = newContentWidgets.splice(changes.length);
				for (const widget of removedContentWidgets) {
					widget.dispose();
				}

				// Create/update widgets
				changes.forEach((change, i) => {
					const lineNumber = change.modifiedEndLineNumber
						? change.modifiedStartLineNumber
						: change.originalStartLineNumber || 1;

					// Select the editor based on the changed lines to check if we are inserting or deleting text
					// to make sure the widget is correctly aligned with the diff.
					const isDeletion = change.modifiedEndLineNumber === 0;
					const targetEditor = isDeletion ? originalEditor : modifiedEditor;

					const existingWidget = newContentWidgets.at(i);

					if (existingWidget) {
						existingWidget.args.index = i;
						// If the widget for this index already exists,
						// and should target the same editor, update the line number
						if (existingWidget.args.editor === targetEditor) {
							existingWidget.updateLine(lineNumber);
							return; // continue;
						}

						// Otherwise, dispose the widget so that it can be recreated with
						// the new line number and target editor
						existingWidget.dispose();
					}

					const newWidget = new FileEditorDiffWidgetAcceptDiscard_Monaco({
						editor: targetEditor,
						anchorName,
						index: i,
						lineNumber,
					});
					targetEditor.addContentWidget(newWidget);

					if (existingWidget) {
						newContentWidgets[i] = newWidget;
					} else {
						newContentWidgets.push(newWidget);
					}
				});

				setContentWidgets(newContentWidgets);
			}),
		];

		monacoListenersDisposeAbortControllers.current.signal.addEventListener("abort", () => {
			for (const disposable of disposeListenersObjects) {
				disposable.dispose();
			}
		});
	});

	const copyText = useFn((text: string) => {
		copy_to_clipboard({ text }).then((result) => {
			if (result._nay) toast.error(result._nay.message);
			else toast.success("Text copied");
		});
	});

	// A hidden tab can miss monaco's async diff update when the pending update doc dies in another tab:
	// the throttled worker roundtrip can fail ("no diff result available") and never re-runs once
	// the model content has settled, leaving stale hunk widgets over already-converged identical
	// models. On foregrounding, detect that settled-but-stale state and rebuild the diff session
	// so the editor always lands in the plain live-file view.
	const handleVisibilityChangeDiffRecovery = useFn(() => {
		if (!isActive || document.visibilityState !== "visible") return;

		const editor = editorRef.current;
		const models = editorModelsRef.current;
		if (!editor || !models) return;

		const isLiveFileContentState =
			editorContentState.baselineMarkdown === editorContentState.stagedMarkdown &&
			editorContentState.stagedMarkdown === editorContentState.unstagedMarkdown;
		const hasSettledIdenticalModels = models.original.getValue() === models.modified.getValue();
		if (!isLiveFileContentState || !hasSettledIdenticalModels || contentWidgetsRef.current.length === 0) {
			return;
		}

		for (const widget of contentWidgetsRef.current) {
			widget.dispose();
		}
		setContentWidgets([]);

		// Re-setting the same models rebuilds the diff session, so the broken diff computation
		// re-runs against the identical models and clears the stale diff rendering.
		const viewState = editor.saveViewState();
		editor.setModel(models);
		if (viewState) {
			editor.restoreViewState(viewState);
		}
	});

	const warnIfUnsavedTextIsDropped = useFn((confirmed = getConfirmedDraft(), reason?: files_UnsavedText["reason"]) => {
		for (const [role, field, changed, model] of [
			["accepted", "stagedMarkdown", "stagedChanged", editorModelsRef.current?.original],
			["proposed", "unstagedMarkdown", "unstagedChanged", editorModelsRef.current?.modified],
		] as const) {
			const copies = new Set<string>();
			if (savedLocalDraft?.[changed]) copies.add(savedLocalDraft[field]);
			const currentText = model?.getValue();
			if (currentText !== undefined && currentText !== confirmed[field]) copies.add(currentText);
			for (const text of copies) {
				files_unsaved_text_capture({
					userId,
					membershipId,
					target,
					documentId: `${id}:${role}`,
					rootKind,
					text,
					reason: reason ?? props.editBlockReason ?? "closed",
				});
			}
		}
	});

	// Stop queued writes immediately when the document changes. Keep local text available even
	// when preparation replaces the stored branches while this editor stays mounted.
	useLayoutEffect(() => {
		if (!needsPreparation && !isBranchReloading) return;
		if (needsPreparation) replaceBranchesAfterPreparationRef.current = true;
		if (pendingUpdateSyncStatusRef.current === "debouncing") resumePendingUpdateSyncRef.current = true;
		if (pendingUpdateSyncTimeoutRef.current != null) {
			clearTimeout(pendingUpdateSyncTimeoutRef.current);
			pendingUpdateSyncTimeoutRef.current = null;
		}
		if (pendingUpdateSyncStatusRef.current === "debouncing") pendingUpdateSyncStatusRef.current = "idle";
		// A draft response can confirm typing before the proposal query updates the panes.
		const previous = getConfirmedDraft();
		if (
			editorModels &&
			(needsPreparation ||
				previous.yjsLastSequenceId !== props.yjsLastSequenceId ||
				(previous.pendingUpdate?.content?.base.kind === "asset"
					? previous.pendingUpdate.content.base.assetId
					: undefined) !==
					(editorContentState.pendingUpdate?.content?.base.kind === "asset"
						? editorContentState.pendingUpdate.content.base.assetId
						: undefined)) &&
			(editorModels.original.getValue() !== previous.stagedMarkdown ||
				editorModels.modified.getValue() !== previous.unstagedMarkdown)
		) {
			// Keep each draft before another reset replaces the inline recovery copy.
			warnIfUnsavedTextIsDropped(previous, "changed");
			setSavedLocalDraft({
				stagedMarkdown: editorModels.original.getValue(),
				unstagedMarkdown: editorModels.modified.getValue(),
				stagedChanged: editorModels.original.getValue() !== previous.stagedMarkdown,
				unstagedChanged: editorModels.modified.getValue() !== previous.unstagedMarkdown,
			});
		}
	}, [needsPreparation, isBranchReloading, editorModels]);

	// Reconcile the remote editor content state with the local editor values,
	// Needs to be a layout effect to ensure the `isDirty` state calculated
	// when the editor model value changes is updated before paint.
	useLayoutEffect(() => {
		const paneState = lastAppliedRemoteEditorContentStateRef.current;
		const savedDraft = lastPersistedDraftRef.current;
		// A completed save or discard ends this proposal. Do this before waiting for an
		// in-flight draft read, so its late state pages cannot restore the old target.
		if (
			!editorContentState.pendingUpdate &&
			(paneState.pendingUpdate ||
				(savedDraft &&
					editorContentState.yjsSequence != null &&
					savedDraft.yjsSequence != null &&
					editorContentState.yjsSequence > savedDraft.yjsSequence))
		) {
			const ended = paneState.pendingUpdate ?? savedDraft?.pendingUpdate;
			if (ended) retireDraft(ended);
		}
		if (!editorModels || needsDraftReloadRef.current) {
			return;
		}

		const persistedDraft = lastPersistedDraftRef.current;
		// The saved draft may arrive before its query result. Start later typing from that
		// loaded draft so its own edits are not applied twice when the query catches up.
		const previousRemoteEditorContentState =
			persistedDraft &&
			editorContentState.pendingUpdate?._id === persistedDraft.pendingUpdate?._id &&
			persistedDraft.yjsLastSequenceId === paneState.yjsLastSequenceId &&
			(persistedDraft.pendingUpdate?.content?.base.kind === "asset"
				? persistedDraft.pendingUpdate.content.base.assetId
				: undefined) ===
				(paneState.pendingUpdate?.content?.base.kind === "asset"
					? paneState.pendingUpdate.content.base.assetId
					: undefined) &&
			(persistedDraft.pendingUpdate?.revision ?? 0) > (paneState.pendingUpdate?.revision ?? 0)
				? persistedDraft
				: paneState;

		if (needsPreparation || isBranchReloading) return;

		const previousPendingUpdate = previousRemoteEditorContentState.pendingUpdate;
		const nextPendingUpdate = editorContentState.pendingUpdate;

		// A restore reply can arrive after preparation. Wait for its confirmed revision even
		// when loading that revision leaves the pane text and state ids unchanged.
		if (
			isRestoringProposal &&
			(preparedRestoreUpdate === undefined ||
				(preparedRestoreUpdate === null
					? nextPendingUpdate !== null
					: nextPendingUpdate?._id !== preparedRestoreUpdate._id ||
						nextPendingUpdate.revision < preparedRestoreUpdate.revision))
		)
			return;

		if (
			previousPendingUpdate &&
			nextPendingUpdate &&
			previousPendingUpdate._id === nextPendingUpdate._id &&
			previousPendingUpdate.revision > nextPendingUpdate.revision
		) {
			if (resumePendingUpdateSyncRef.current) scheduleUpsertPendingUpdate();
			return;
		}

		const historyChanged =
			replaceBranchesAfterPreparationRef.current ||
			previousRemoteEditorContentState.yjsLastSequenceId !== editorContentState.yjsLastSequenceId ||
			previousRemoteEditorContentState.pendingContentVersion !== editorContentState.pendingContentVersion ||
			(previousPendingUpdate &&
				nextPendingUpdate &&
				pending_content_history_changed(previousPendingUpdate.content?.base, nextPendingUpdate.content?.base));

		// A prepared family can arrive before an old write response. Show its exact text now;
		// waiting for that response would leave writable panes on the previous file version.
		if (historyChanged) {
			resumePendingUpdateSyncRef.current = false;
			lastPersistedDraftRef.current = null;

			if (
				editorModels.original.getValue() !== previousRemoteEditorContentState.stagedMarkdown ||
				editorModels.modified.getValue() !== previousRemoteEditorContentState.unstagedMarkdown
			) {
				warnIfUnsavedTextIsDropped(previousRemoteEditorContentState, "changed");
				setSavedLocalDraft({
					stagedMarkdown: editorModels.original.getValue(),
					unstagedMarkdown: editorModels.modified.getValue(),
					stagedChanged: editorModels.original.getValue() !== previousRemoteEditorContentState.stagedMarkdown,
					unstagedChanged: editorModels.modified.getValue() !== previousRemoteEditorContentState.unstagedMarkdown,
				});
			}

			updateEditorValues(editorContentState);
			lastAppliedRemoteEditorContentStateRef.current = editorContentState;
			replaceBranchesAfterPreparationRef.current = false;
			setIsRestoringProposal(false);
			return;
		}

		if (pendingUpdateSyncStatusRef.current !== "idle") return;

		if (editor_content_states_match(previousRemoteEditorContentState, editorContentState)) {
			lastAppliedRemoteEditorContentStateRef.current = editorContentState;
			if (resumePendingUpdateSyncRef.current) {
				resumePendingUpdateSyncRef.current = false;
				scheduleUpsertPendingUpdate();
			}
			return;
		}

		const mergedStagedBranchResult = files_yjs_reconcile_branch_with_local_text({
			previousRemoteYjsDoc: previousRemoteEditorContentState.stagedYjsDoc,
			nextRemoteYjsDoc: editorContentState.stagedYjsDoc,
			localText: editorModels.original.getValue(),
			rootKind,
		});
		if (mergedStagedBranchResult._nay) {
			console.error("[FileEditorDiff.reconcileRemoteEditorContentState] Failed to reconcile staged branch", {
				nay: mergedStagedBranchResult._nay,
				nodeId,
			});
			return;
		}

		const mergedUnstagedBranchResult = files_yjs_reconcile_branch_with_local_text({
			previousRemoteYjsDoc: previousRemoteEditorContentState.unstagedYjsDoc,
			nextRemoteYjsDoc: editorContentState.unstagedYjsDoc,
			localText: editorModels.modified.getValue(),
			rootKind,
		});
		if (mergedUnstagedBranchResult._nay) {
			console.error("[FileEditorDiff.reconcileRemoteEditorContentState] Failed to reconcile unstaged branch", {
				nay: mergedUnstagedBranchResult._nay,
				nodeId,
			});
			return;
		}

		updateEditorValues({
			stagedMarkdown: mergedStagedBranchResult._yay.mergedText,
			unstagedMarkdown: mergedUnstagedBranchResult._yay.mergedText,
		});
		lastAppliedRemoteEditorContentStateRef.current = editorContentState;
		if (resumePendingUpdateSyncRef.current) {
			resumePendingUpdateSyncRef.current = false;
			scheduleUpsertPendingUpdate();
		}
	}, [
		editorContentState,
		editorModels,
		needsPreparation,
		isBranchReloading,
		draftSyncVersion,
		isRestoringProposal,
		preparedRestoreUpdate,
	]);

	useImperativeHandle(ref, () => ({ getPreviewSnapshot }), [getPreviewSnapshot]);

	useEffect(() => {
		handlePreviewSnapshotChange();
	}, [
		mountedModifiedEditor,
		editorContentState,
		draftSyncVersion,
		isHistoryChanging,
		isBranchReloading,
		needsPreparation,
		needsDraftReload,
		isRestoringProposal,
		handlePreviewSnapshotChange,
	]);

	useEffect(() => {
		if (!isActive) return;
		editorRef.current?.layout();
		handleVisibilityChangeDiffRecovery();
	}, [isActive, mountedModifiedEditor, handleVisibilityChangeDiffRecovery]);

	// Keep the models mounted to preserve the cursor and undo history. A different document,
	// base, or lineage blocks typing until its branches load. An ordinary page reload keeps
	// local typing enabled; draft writes and Save wait until the stored branches catch up.
	useEffect(() => {
		editorRef.current?.updateOptions({ readOnly: !canEditDraft() || (target.kind === "private" && isSaving) });
	}, [editable, isHistoryChanging, needsPreparation, needsDraftReload, isRestoringProposal, target.kind, isSaving]);

	// Track focus inside the toolbar host, so the effect below can keep focus in the toolbar when
	// the toolbar is swapped. See `toolbarFocusWithinRef`.
	useEffect(() => {
		if (!isActive) {
			toolbarFocusWithinRef.current = false;
			refocusToolbarWhenIdleRef.current = false;
			return;
		}
		const handleFocusIn = () => {
			toolbarFocusWithinRef.current = true;
		};
		const handleFocusOut = (event: FocusEvent) => {
			// Edge fires focusout while React removes the focused button, with no `relatedTarget`,
			// the same as a click on plain page background. Tell the two apart after the removal is
			// done: a button that is gone lost its focus to the swap, not to the user.
			const target = event.target instanceof Node ? event.target : null;
			queueMicrotask(() => {
				toolbarFocusWithinRef.current =
					target?.isConnected === false || toolbarPortalHost.contains(document.activeElement);
			});
		};
		toolbarPortalHost.addEventListener("focusin", handleFocusIn);
		toolbarPortalHost.addEventListener("focusout", handleFocusOut);
		return () => {
			toolbarPortalHost.removeEventListener("focusin", handleFocusIn);
			toolbarPortalHost.removeEventListener("focusout", handleFocusOut);
		};
	}, [toolbarPortalHost, isActive]);

	// The stale flip swaps the whole toolbar, in both directions: a member save makes the proposal
	// stale, and preparation makes a fresh one. A button that had focus is gone after
	// the swap, so focus would fall to `body`. Move it to the first button of the new toolbar.
	useEffect(() => {
		if (!isActive || !toolbarFocusWithinRef.current) return;

		const button = toolbarPortalHost.querySelector<HTMLElement>("button:not(:disabled)");
		if (button) {
			button.focus();
			return;
		}
		// The fresh toolbar is busy while the rewritten branches load (`isBranchReloading` in the
		// parent), so every button is disabled. Finish the move once it is idle.
		refocusToolbarWhenIdleRef.current = true;
	}, [needsPreparation, preparationError, toolbarPortalHost, isActive]);

	// A Save disables every button while it runs, and the browser drops the focus of a disabled
	// button to `body`. `doSave` sets the flag; finish the move here once the toolbar is idle.
	useEffect(() => {
		if (!isActive || isSaving || isSyncing || !refocusToolbarWhenIdleRef.current) return;

		refocusToolbarWhenIdleRef.current = false;
		// The first idle render still compares the panes with the old branches, so the Save button
		// is enabled for one frame and disabled again once the rewritten branches are applied.
		// Focus after that settles, or the focus lands on Save and falls to `body` again.
		const timeoutId = setTimeout(() => {
			// The member may have moved on during the busy window, into the pane or the pending
			// list. Rescue only a focus that fell to `body`.
			if (document.activeElement !== document.body) return;
			toolbarPortalHost.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
		}, 0);
		return () => clearTimeout(timeoutId);
	}, [isSaving, isSyncing, toolbarPortalHost, isActive]);

	// Name each pane for screen readers. This has to run after the mount, not inside `onMount`:
	// Monaco rebuilds the two inner editors' options right after the diff editor is created, and
	// that pass overwrites the label with an empty string. The diff-level `originalAriaLabel` /
	// `modifiedAriaLabel` options never arrive at the inner editors at all, so without this both
	// panes announce with no name.
	useEffect(() => {
		if (!mountedModifiedEditor) {
			return;
		}

		editorRef.current?.getOriginalEditor().updateOptions({ ariaLabel: "Original file content" });
		editorRef.current?.getModifiedEditor().updateOptions({ ariaLabel: "Modified file content" });
	}, [mountedModifiedEditor]);

	useEffect(() => {
		const diffEditor = editorRef.current;
		if (!mountedModifiedEditor || !diffEditor) {
			return;
		}

		const cleanupOriginal = files_monaco_listen_selection_for_ai_chat(
			diffEditor,
			diffEditor.getOriginalEditor(),
			"diff_original",
		);
		const cleanupModified = files_monaco_listen_selection_for_ai_chat(
			diffEditor,
			mountedModifiedEditor,
			"diff_modified",
		);
		return () => {
			cleanupOriginal();
			cleanupModified();
		};
	}, [mountedModifiedEditor]);

	// Preparation can settle the proposal before its action returns. The parent then unmounts
	// Review immediately, so keep copies outside the editor before the models are disposed.
	useEffect(() => warnIfUnsavedTextIsDropped, [warnIfUnsavedTextIsDropped]);
	useEffect(() => {
		if (!editable) warnIfUnsavedTextIsDropped();
	}, [editable, warnIfUnsavedTextIsDropped]);

	useEffect(() => {
		// React can clean up and run this effect again on the same component (Fast Refresh does in dev).
		// Ensure we don't permanently disable host registration after the first cleanup.
		isUnmountingRef.current = false;

		document.addEventListener("visibilitychange", handleVisibilityChangeDiffRecovery);

		return () => {
			document.removeEventListener("visibilitychange", handleVisibilityChangeDiffRecovery);

			monacoListenersDisposeAbortControllers.current?.abort();
			monacoListenersDisposeAbortControllers.current = null;

			isUnmountingRef.current = true;

			for (const widget of contentWidgetsRef.current) {
				widget.dispose();
			}
			setContentWidgets([]);

			// Dispose the editor before its models. React runs this cleanup before the wrapper's own
			// cleanup, and Monaco throws if a model goes away while the diff editor still shows it.
			// The wrapper disposes the editor again later, which Monaco ignores.
			editorRef.current?.dispose();
			editorRef.current = null;

			editorModelsRef.current?.original.dispose();
			editorModelsRef.current?.modified.dispose();
			setEditorModels(null);

			if (pendingUpdateSyncTimeoutRef.current != null) {
				window.clearTimeout(pendingUpdateSyncTimeoutRef.current);
				pendingUpdateSyncTimeoutRef.current = null;
			}

			qaMonacoCleanupRef.current?.();
			qaMonacoCleanupRef.current = null;
		};
	}, []);

	return (
		<>
			<div
				className={cn("FileEditorDiff" satisfies FileEditorDiff_ClassNames, className)}
				aria-label="File diff editor"
				style={sx({
					"--FileEditorDiff-anchor-name": anchorName,
					"--FileEditorDiff-status-top-padding": `${Math.max(8, topSafeArea ?? 0)}px`,
				} satisfies Partial<FileEditorDiff_CssVars>)}
			>
				{needsPreparation ? (
					<FileEditorDiffStaleToolbarActions
						describedById={staleStatusId}
						isBusy={isDiscardingStaleProposal}
						isPreparing={preparationError === null}
						toolbarPortalHost={toolbarPortalHost}
						onClickRetry={preparationError ? () => onRetryPreparation() : undefined}
						onCopyAccepted={() => copyText(editorContentState.stagedMarkdown)}
						onCopyProposed={() => copyText(editorContentState.unstagedMarkdown)}
						onClickDiscard={onClickDiscardStaleProposal}
					/>
				) : (
					<FileEditorDiffToolbarActions
						byteSize={byteSize}
						editable={editable}
						showSync={target.kind === "saved" && !nonCollaborative}
						showSnapshots={target.kind === "saved" && !nonCollaborative && !isBranchReloading && !needsDraftReload}
						isSaveDisabled={isSaveDisabled}
						isSyncDisabled={isSyncDisabled || isSaving || needsDraftReload}
						isAcceptAllDisabled={isAcceptAllDisabled}
						isAcceptAllAndSaveDisabled={isAcceptAllAndSaveDisabled}
						isDiscardAllDisabled={isDiscardAllDisabled}
						nodeId={nodeId}
						sessionId={presenceStore.localSessionId}
						toolbarPortalHost={toolbarPortalHost}
						getCurrentText={getCurrentText}
						onApplySnapshotText={handleApplySnapshotText}
						onClickSave={handleClickSave}
						onClickSync={handleClickSync}
						onClickAcceptAll={handleClickAcceptAll}
						onClickAcceptAllAndSave={handleClickAcceptAllAndSave}
						onClickDiscardAll={handleClickDiscardAll}
					/>
				)}
				<FileEditorDiffTopStickyFloatingContainer topStickyFloatingSlot={topStickyFloatingSlot} />
				{/*
					The toolbar is portaled away, so this line sits right before the editor in reading
					order. Keep the live region mounted while fresh (empty): `role="status"` then announces
					the sentence when a member save turns the proposal stale. An element inserted together
					with its text is not announced by every screen reader. The same line says when the
					rewritten branches are loading: the swap to a disabled toolbar and a read-only pane is
					silent otherwise.
					*/}
				<p id={staleStatusId} role="status" className={"FileEditorDiff-stale" satisfies FileEditorDiff_ClassNames}>
					{needsDraftReload
						? "This proposal changed. Copy any unsaved text, then reopen Review."
						: needsPreparation
							? (preparationError ?? "Updating this proposal for the file's current text…")
							: isBranchReloading || isRestoringProposal
								? "Loading the updated proposal…"
								: null}
				</p>
				{/* Save on a saved file approves its pending move too, so say what a move can change first. A
				    private draft shows the same note once in the row under the toolbar, which is there
				    in every view of the draft. */}
				{target.kind === "saved" && showMoveNote ? (
					<p className={"FileEditorDiff-move-note" satisfies FileEditorDiff_ClassNames}>
						{files_PENDING_MOVE_ACCESS_NOTE}
					</p>
				) : null}
				{savedLocalDraft && (
					<div className={"FileEditorDiff-saved-draft" satisfies FileEditorDiff_ClassNames}>
						<p role="status">Your unsaved text was kept here while the proposal changed.</p>
						<MyButton variant="ghost" onClick={() => copyText(savedLocalDraft.stagedMarkdown)}>
							Copy unsaved accepted text
						</MyButton>
						<MyButton variant="ghost" onClick={() => copyText(savedLocalDraft.unstagedMarkdown)}>
							Copy unsaved proposed text
						</MyButton>
						<MyButton variant="ghost" onClick={() => setSavedLocalDraft(null)}>
							Dismiss
						</MyButton>
					</div>
				)}
				<div className={"FileEditorDiff-editor" satisfies FileEditorDiff_ClassNames}>
					<DiffEditor
						height="100%"
						theme={app_monaco_THEME_NAME}
						onMount={handleOnMount}
						// `onMount` swaps in our own models, so keep the wrapper's first models empty.
						original=""
						modified=""
						originalLanguage={monacoLanguageId}
						modifiedLanguage={monacoLanguageId}
						// We dispose the models ourselves, so they must outlive the editor.
						keepCurrentOriginalModel={true}
						keepCurrentModifiedModel={true}
						options={diffEditorOptions}
					/>
					<FileEditorMonacoTopViewZone editor={mountedModifiedEditor} topViewZoneGap={editorTopPadding}>
						{hasTopViewZoneSlot ? topViewZoneSlot : <div aria-hidden={true} />}
					</FileEditorMonacoTopViewZone>
				</div>
			</div>
			{target.kind === "saved" &&
				commentsPortalHost &&
				createPortal(
					<FileEditorCommentsSidebar key={target.id} fileNodeId={target.id} threadIds={commentThreadIds} />,
					commentsPortalHost,
				)}
			{isActive && editable && !needsPreparation && !isBranchReloading && !needsDraftReload
				? contentWidgets.map((widget) =>
						createPortal(
							<FileEditorDiffWidgetAcceptDiscard
								onAccept={() => handleClickWidgetAccept(widget.args.index)}
								onDiscard={() => handleClickWidgetDiscard(widget.args.index)}
							/>,
							widget.node,
							widget.id,
						),
					)
				: null}
		</>
	);
});

export const FileEditorDiff = memo(function FileEditorDiff(props: FileEditorDiff_Props) {
	const {
		isActive = true,
		target,
		editable,
		privateRequiredParents,
		rootKind,
		pendingUpdateId,
		nonCollaborative,
		committedAssetId,
		yjsLastSequenceId,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		className,
		serverSequence,
		onExit,
		onTargetChange,
		topStickyFloatingSlot,
		topViewZoneSlot,
	} = props;

	const { membershipId } = AppTenantProvider.useContext();
	const nodeId = target.kind === "saved" ? target.id : null;
	const targetKey = `${target.kind}:${target.id}`;

	const convex = useConvex();
	const { watchReviewRun } = AppActivitiesProvider.useContext();
	const pendingUpdateResult = useStableQuery(api.files_pending_target.get_file_pending_update, {
		membershipId,
		target,
		pendingUpdateId,
	});
	// Only the current target's content can load this editor.
	// Loading (`undefined`) passes through.
	const pendingUpdate =
		pendingUpdateResult &&
		(!files_pending_update_has_content(pendingUpdateResult) ||
			pendingUpdateResult.target.kind !== target.kind ||
			pendingUpdateResult.target.id !== target.id)
			? null
			: pendingUpdateResult;
	// Read the move apart from the text above. A move-only doc loads no text, but typing here can save the
	// text and the move together before the draft query catches up. So the move note must show already.
	const hasPendingMove =
		pendingUpdateResult != null &&
		pendingUpdateResult.target.kind === target.kind &&
		pendingUpdateResult.target.id === target.id &&
		pendingUpdateResult.pendingMove != null;
	// The saved sequence only matters for Sync against the live Yjs document, which a file with
	// collaboration off does not have.
	const pendingUpdateLastSequenceSaved = useQuery(
		api.files_pending_updates.get_file_pending_update_last_sequence_saved,
		nonCollaborative || !nodeId
			? "skip"
			: {
					membershipId,
					nodeId,
				},
	);
	const savedSequence = useQuery(
		api.files_yjs_load.get_file_last_yjs_sequence,
		nonCollaborative || !nodeId ? "skip" : { membershipId, nodeId },
	);
	const currentPendingContentVersion =
		target.kind === "private"
			? null
			: (pendingUpdate?.currentPendingContentVersion ?? savedSequence?.pendingContentVersion ?? null);

	// Saves and collaboration changes both keep the old branches until Review can merge them.
	const needsPreparation =
		pendingUpdate != null &&
		target.kind === "saved" &&
		currentPendingContentVersion !== null &&
		files_pending_update_content_is_stale(pendingUpdate, {
			assetId: committedAssetId,
			pendingContentVersion: currentPendingContentVersion,
		});

	const [fileContentData, setFileContentData] = useState<
		Awaited<ReturnType<typeof files_fetch_file_yjs_state_and_text>> | undefined
	>(undefined);
	// "refused" renders the refusal state instead of the editor: a fabricated empty stand-in
	// document would let every later Save diff the user's typing against emptiness.
	const [remoteEditorContentState, setRemoteEditorContentState] = useState<
		RemoteEditorContentState | "refused" | undefined
	>(undefined);
	const [isSaving, setIsSaving] = useState(false);
	// A move can reach this screen first in the write reply of a Save. Keep it here until the doc query
	// shows that revision, so the note is on screen before the next Save click.
	const [replyMove, setReplyMove] = useState<{
		pendingUpdateId: app_convex_Id<"files_pending_updates">;
		revision: number;
	} | null>(null);
	const replyMoveCaughtUp =
		replyMove != null &&
		pendingUpdateResult?._id === replyMove.pendingUpdateId &&
		pendingUpdateResult.revision >= replyMove.revision;
	// Drop the reply copy once the query shows that revision. From then on the query decides, so a later
	// Discard or Save hides the note again.
	if (replyMoveCaughtUp) setReplyMove(null);
	const showMoveNote = hasPendingMove || (replyMove != null && !replyMoveCaughtUp);
	const [isSyncing, setIsSyncing] = useState(false);
	const [isDiscardingStaleProposal, setIsDiscardingStaleProposal] = useState(false);
	const [preparationError, setPreparationError] = useState<string | null>(null);
	const [preparationAttempt, setPreparationAttempt] = useState(0);
	const [restorePreparationRequested, setRestorePreparationRequested] = useState(false);
	const [preparedRestoreUpdate, setPreparedRestoreUpdate] = useState<
		Pick<app_convex_Doc<"files_pending_updates">, "_id" | "revision"> | null | undefined
	>(undefined);
	const preparingPendingUpdateIdRef = useRef<app_convex_Id<"files_pending_updates"> | null>(null);
	// The asset the loaded branches were built from. Set when the page reads finish.
	const [loadedBaseAssetId, setLoadedBaseAssetId] = useState<app_convex_Id<"files_r2_assets"> | undefined>(undefined);
	const currentPendingUpdateId = pendingUpdate?._id ?? pendingUpdateId;
	// Keep actions blocked until the panes and query name the same stored family and document.
	// A no-packet Restore changes the version while keeping the live document ID.
	const fileDocumentId =
		target.kind === "private"
			? targetKey
			: `${nonCollaborative ? committedAssetId : yjsLastSequenceId}:${currentPendingContentVersion}`;
	const isCurrentFileDocument = useFn((id: typeof fileDocumentId) => !needsPreparation && fileDocumentId === id);
	const loadedPendingUpdate =
		remoteEditorContentState && remoteEditorContentState !== "refused" ? remoteEditorContentState.pendingUpdate : null;
	const loadedYjsLastSequenceId =
		remoteEditorContentState === "refused" ? undefined : remoteEditorContentState?.yjsLastSequenceId;
	const isHistoryChanging =
		remoteEditorContentState !== "refused" &&
		(loadedYjsLastSequenceId !== yjsLastSequenceId ||
			(remoteEditorContentState != null &&
				remoteEditorContentState.pendingContentVersion !== currentPendingContentVersion) ||
			(pendingUpdate != null &&
				((pendingUpdate.currentYjsLastSequenceId ?? undefined) !== loadedYjsLastSequenceId ||
					(loadedPendingUpdate != null &&
						pending_content_history_changed(pendingUpdate.content?.base, loadedPendingUpdate.content?.base)))));
	const isBranchReloading =
		(remoteEditorContentState !== "refused" && remoteEditorContentState?.yjsLastSequenceId !== yjsLastSequenceId) ||
		(remoteEditorContentState != null &&
			remoteEditorContentState !== "refused" &&
			remoteEditorContentState.pendingContentVersion !== currentPendingContentVersion) ||
		(pendingUpdate != null &&
			(pendingUpdate._id !== loadedPendingUpdate?._id ||
				pendingUpdate.revision !== loadedPendingUpdate.revision ||
				pendingUpdate.content?.baseStateId !== loadedPendingUpdate.content?.baseStateId ||
				pendingUpdate.content?.stagedStateId !== loadedPendingUpdate.content?.stagedStateId ||
				pendingUpdate.content?.unstagedStateId !== loadedPendingUpdate.content?.unstagedStateId ||
				(nonCollaborative &&
					(pendingUpdate.content?.base.kind === "asset" ? pendingUpdate.content.base.assetId : undefined) !==
						loadedBaseAssetId)));

	const editorBaseYjsSequence = file_editor_diff_editor_base_yjs_sequence({
		pendingUpdate,
		fileContentYjsSequence: fileContentData?.yjsSequence,
		remoteYjsSequence:
			remoteEditorContentState === "refused" ? undefined : (remoteEditorContentState?.yjsSequence ?? undefined),
		lastSequenceSaved: pendingUpdateLastSequenceSaved?.lastSequenceSaved,
	});

	const isSyncDisabled =
		target.kind === "private" ||
		!editable ||
		file_editor_diff_is_sync_disabled({
			isSyncing,
			isSaving,
			serverSequence,
			editorBaseYjsSequence,
		});

	/**
	 * The container for the tiptap hoisted elements.
	 * Used by the bubble to allow it to close when clicking on
	 * focusable elements in the file because it checks for the parent
	 * element to contain the focus relatedTarget and if the bubble
	 * is hoisted in the body, the body will always contain the focus relatedTarget
	 * preventing the bubble from closing.
	 */
	const hoistingContainer = document.getElementById("app_monaco_hoisting_container" satisfies AppElementId);

	const setRemoteEditorContentStateIfNotMatch = (nextRemoteEditorContentState: RemoteEditorContentState) => {
		setRemoteEditorContentState((currentRemoteEditorContentState) => {
			if (
				currentRemoteEditorContentState &&
				currentRemoteEditorContentState !== "refused" &&
				editor_content_states_match(currentRemoteEditorContentState, nextRemoteEditorContentState)
			) {
				return currentRemoteEditorContentState;
			}

			return nextRemoteEditorContentState;
		});
	};

	const handleSave = useFn<FileEditorDiffInner_Props["onSave"]>(({ flushPendingUpdateUpsertIfNeeded }) => {
		if (!editable || needsPreparation || isBranchReloading) return;
		const savedDocumentId = fileDocumentId;
		const moveNoteShownAtClick = showMoveNote;
		// This click read the reply copy of the move. The next click must see the move again, from the query
		// or from a new reply.
		setReplyMove(null);
		// The private parent folders on screen at the click. The draft write below can take a moment.
		const requiredParentsAtClick = privateRequiredParents;

		setIsSaving(true);

		// Use an async IIFE because the React compiler has problems with try catch finally blocks
		(async (/* iife */) => {
			const syncedPendingUpdate = await flushPendingUpdateUpsertIfNeeded();
			if (!syncedPendingUpdate) {
				toast.error("Failed to sync pending updates before save");
				return;
			}
			if (!isCurrentFileDocument(savedDocumentId)) return;
			const savedPendingUpdate = syncedPendingUpdate.pendingUpdate;
			if (!files_pending_update_has_content(savedPendingUpdate)) return;
			// With no proposal loaded, the write sends no reviewed revision. So its reply can carry a move
			// that an agent added just before, which the screen never showed. The click did not approve
			// that move: keep the text as a draft, show the note, and wait for a new Save click.
			if (savedPendingUpdate.pendingMove && !moveNoteShownAtClick) {
				setReplyMove({ pendingUpdateId: savedPendingUpdate._id, revision: savedPendingUpdate.revision });
				toast.info("This change now includes a move or rename. Read the note above the editor, then save again.");
				return;
			}

			const savePendingResult = await convex.action(api.files_pending_updates.save_file_pending_update, {
				membershipId,
				target,
				pendingUpdateId: savedPendingUpdate._id,
				reviewedRevision: savedPendingUpdate.revision,
				reviewedParents: requiredParentsAtClick.map((parent) => ({
					pendingUpdateId: parent.pendingUpdateId,
					reviewedRevision: parent.reviewedRevision,
				})),
			});
			if (!isCurrentFileDocument(savedDocumentId)) return;
			if (savePendingResult._nay) {
				// "Stale save" means another tab's save advanced the pending update doc before this
				// save's read landed; nothing was written and the reactive queries already show the truth, so
				// resolve silently (like handleClickSync) — the user can just click Save again.
				if (savePendingResult._nay.message === "Stale save") {
					return;
				}
				toast.error(savePendingResult._nay.message ?? "Failed to save pending updates");
				return;
			}
			if ("kind" in savePendingResult._yay) {
				watchReviewRun({ runId: savePendingResult._yay.runId, kind: "accept", subject: "your changes" });
				return;
			}
			if (savePendingResult._yay.target.kind !== target.kind || savePendingResult._yay.target.id !== target.id) {
				toast.success("Changes saved");
				onTargetChange?.(savePendingResult._yay.target, {
					keepReview: savePendingResult._yay.pendingUpdateRevision != null,
				});
				return;
			}

			// A file with collaboration off has no live Yjs state to refetch. The pending doc query
			// tells the rest: a full save takes the content off the doc and `FileEditorInner` leaves the
			// diff view; a partial save rewrites the doc and the reconcile effect reloads the branches.
			if (nonCollaborative || target.kind === "private") {
				toast.success("Changes saved");
				// The doc query can deliver the save later than the action result. Until it does, the
				// cache still holds the doc whose state pages the save deleted, and the reconcile effect
				// would reload them as soon as `isSaving` flips. So keep `isSaving` until the cache shows
				// what this save left behind: no doc, the doc rewritten by the save, or a newer doc.
				const savedRevision = savePendingResult._yay.pendingUpdateRevision;
				const pendingUpdateWatch = convex.watchQuery(api.files_pending_target.get_file_pending_update, {
					membershipId,
					target,
					pendingUpdateId,
				});
				const cacheShowsSave = () => {
					const doc = pendingUpdateWatch.localQueryResult();
					if (doc === undefined) return false;
					if (doc === null || doc._id !== currentPendingUpdateId) return true;
					return savedRevision != null && doc.revision >= savedRevision;
				};
				while (!cacheShowsSave()) {
					await app_convex_wait_new_query_value({
						query: api.files_pending_target.get_file_pending_update,
						queryArgs: {
							membershipId,
							target,
							pendingUpdateId,
						},
					});
				}
				return;
			}

			const [nextFileContentData] = await Promise.allSettled([
				files_fetch_file_yjs_state_and_text({
					membershipId,
					nodeId: target.id,
				}),
				// Fetch also the pending updates query to ensure we perform
				// the state cleanups only after we are sure the data is available
				// in the local convex cache.
				convex.query(api.files_pending_target.get_file_pending_update, {
					membershipId,
					target,
					pendingUpdateId: currentPendingUpdateId,
				}),
			]);

			if (nextFileContentData.status === "fulfilled") {
				const nextValue = nextFileContentData.value;
				if (
					!isCurrentFileDocument(savedDocumentId) ||
					(nextValue &&
						(nextValue.yjsLastSequenceId !== yjsLastSequenceId ||
							nextValue.pendingContentVersion !== currentPendingContentVersion))
				)
					return;
				if (
					nextValue &&
					savePendingResult._yay.newSequence != null &&
					nextValue.yjsSequence < savePendingResult._yay.newSequence
				) {
					// Keep the current editor state until a real live snapshot catches up.
					// Do not bump stale content to the saved sequence; that would make old
					// markdown look authoritative and can leave the editor dirty after save.
					return;
				} else {
					setFileContentData(nextValue);
				}
			}
		})()
			.catch((error) => {
				console.error("[FileEditorDiff.handleSave] Failed to refresh file content after save", {
					error,
					nodeId,
				});
			})
			.finally(() => {
				setIsSaving(false);
			});
	});

	const handleClickSync = useFn<FileEditorDiffInner_Props["onClickSync"]>((editorValues) => {
		if (!nodeId || !editable || isSyncing || needsPreparation || isBranchReloading) return;
		const syncedDocumentId = fileDocumentId;

		setIsSyncing(true);

		// Use an async IIFE because the React compiler has problems with try catch finally blocks
		(async (/* iife */) => {
			if (!remoteEditorContentState) {
				return Result({
					_nay: {
						message: "Missing remote editor state while syncing",
					},
				});
			}

			if (remoteEditorContentState === "refused") {
				return Result({
					_nay: {
						message: "The file content could not be read safely",
					},
				});
			}

			const nextFileContentData = await files_fetch_file_yjs_state_and_text({
				membershipId,
				nodeId,
			});
			if (!nextFileContentData) {
				return Result({
					_nay: {
						message: "Missing file content after sync",
					},
				});
			}
			if (nextFileContentData.text._nay) {
				return Result({
					_nay: {
						message: "Failed to reconstruct latest file content while syncing",
						cause: nextFileContentData.text._nay,
					},
				});
			}
			if (
				!isCurrentFileDocument(syncedDocumentId) ||
				nextFileContentData.yjsLastSequenceId !== yjsLastSequenceId ||
				nextFileContentData.pendingContentVersion !== currentPendingContentVersion ||
				nextFileContentData.yjsLastSequenceId !== remoteEditorContentState.yjsLastSequenceId
			)
				return Result({ _yay: null });

			const rebasedStagedBranchResult = files_yjs_rebase_branch_with_local_text({
				previousBaseYjsDoc: remoteEditorContentState.baselineYjsDoc,
				nextBaseYjsDoc: nextFileContentData.yjsDoc,
				previousBranchYjsDoc: remoteEditorContentState.stagedYjsDoc,
				localText: editorValues.stagedMarkdown,
				rootKind,
			});
			if (rebasedStagedBranchResult._nay) {
				return Result({
					_nay: {
						message: "Failed to rebase staged branch while syncing",
						cause: rebasedStagedBranchResult._nay,
					},
				});
			}

			const rebasedUnstagedBranchResult = files_yjs_rebase_branch_with_local_text({
				previousBaseYjsDoc: remoteEditorContentState.baselineYjsDoc,
				nextBaseYjsDoc: nextFileContentData.yjsDoc,
				previousBranchYjsDoc: remoteEditorContentState.unstagedYjsDoc,
				nextBranchYjsDoc: rebasedStagedBranchResult._yay.rebasedBranchYjsDoc,
				localText: editorValues.unstagedMarkdown,
				rootKind,
			});
			if (rebasedUnstagedBranchResult._nay) {
				return Result({
					_nay: {
						message: "Failed to rebase unstaged branch while syncing",
						cause: rebasedUnstagedBranchResult._nay,
					},
				});
			}

			// Stage the three rebased states page by page and finish with the ids-only action.
			const persistRebasedStateResult = await files_persist_file_pending_update_rebased_state({
				membershipId,
				target,
				expectedPendingContentVersion: nextFileContentData.pendingContentVersion,
				pendingUpdateId: currentPendingUpdateId,
				reviewedRevision: editorValues.reviewedRevision,
				baseYjsSequence: nextFileContentData.yjsSequence,
				baseYjsUpdate: files_u8_to_array_buffer(encodeStateAsUpdate(nextFileContentData.yjsDoc)),
				stagedBranchYjsUpdate: files_u8_to_array_buffer(
					encodeStateAsUpdate(rebasedStagedBranchResult._yay.rebasedBranchYjsDoc),
				),
				unstagedBranchYjsUpdate: files_u8_to_array_buffer(
					encodeStateAsUpdate(rebasedUnstagedBranchResult._yay.rebasedBranchYjsDoc),
				),
			});
			if (!isCurrentFileDocument(syncedDocumentId)) return Result({ _yay: null });
			// "Not found" means the pending update doc was discarded, fully accepted, or replaced
			// by a newer proposal in another tab while this sync was in flight (persistence is
			// update-only and patches only the exact synced doc). "Stale save" means another tab's
			// save advanced the doc past this sync's captured base. Both are benign races, not
			// errors: fall through so the refreshed queries below let the editor converge.
			if (
				persistRebasedStateResult._nay &&
				persistRebasedStateResult._nay.message !== "Not found" &&
				persistRebasedStateResult._nay.message !== "Stale save"
			) {
				return persistRebasedStateResult;
			}

			// Fetch the pending updates query before publishing the refreshed file content so
			// sync cleanup waits for the authoritative pending-edit cache state to converge.
			await Promise.allSettled([
				convex.query(api.files_pending_target.get_file_pending_update, {
					membershipId,
					target,
					pendingUpdateId: currentPendingUpdateId,
				}),
			]);

			if (!isCurrentFileDocument(syncedDocumentId) || nextFileContentData.yjsLastSequenceId !== yjsLastSequenceId)
				return Result({ _yay: null });
			setFileContentData(nextFileContentData);

			return Result({ _yay: null });
		})()
			.then((result) => {
				if (result._nay) {
					console.error("[FileEditorDiff.handleClickSync] Sync failed", {
						error: result._nay,
						nodeId,
					});
					toast.error(result._nay.message ?? "Failed to sync");
				}
			})
			.catch((error) => {
				console.error("[FileEditorDiff.handleClickSync] Error while syncing", {
					error,
					nodeId,
				});
				toast.error("Error while syncing");
			})
			.finally(() => {
				setIsSyncing(false);
			});
	});

	const handleClickDiscardStaleProposal = useFn(() => {
		if (isDiscardingStaleProposal || !pendingUpdate) return;

		setIsDiscardingStaleProposal(true);
		convex
			.mutation(api.files_pending_updates.discard_file_pending_content, {
				membershipId,
				target,
				pendingUpdateId: pendingUpdate._id,
				reviewedRevision: pendingUpdate.revision,
			})
			.then((result) => {
				if (result._nay) {
					toast.error(result._nay.message ?? "Failed to discard pending changes");
					return;
				}

				// The deleted doc reaches the pending list, and `FileEditorInner` leaves the diff view.
				toast.success(content_discard_toast_text(pendingUpdate));
			})
			.catch((error: unknown) => {
				console.error("[FileEditorDiff.handleClickDiscardStaleProposal] Unexpected error while discarding", {
					error,
					nodeId,
				});
				toast.error("Failed to discard pending changes");
			})
			.finally(() => {
				setIsDiscardingStaleProposal(false);
			});
	});

	const handleRetryPreparation = useFn((afterRestore = false) => {
		setPreparationError(null);
		if (afterRestore) {
			setRestorePreparationRequested(true);
			setPreparedRestoreUpdate(undefined);
		}
		if (remoteEditorContentState === "refused") setRemoteEditorContentState(undefined);
		setPreparationAttempt((attempt) => attempt + 1);
	});

	// Prepare the proposal text first, so a failed preparation still has text to read and copy.
	// Each request belongs to one proposal and one document; a later query cancels its result.
	useEffect(() => {
		if (!isActive) return;
		if ((!needsPreparation && !restorePreparationRequested) || isBranchReloading || !pendingUpdate) return;
		preparingPendingUpdateIdRef.current = pendingUpdate._id;
		if (!editable) {
			setPreparationError("This file can't be edited right now. You can still copy or discard the proposal.");
			return;
		}
		let didCancel = false;
		setPreparationError(null);
		convex
			.action(api.files_pending_updates.prepare_file_pending_update_for_review, {
				membershipId,
				target,
				pendingUpdateId: pendingUpdate._id,
			})
			.then((result) => {
				if (didCancel) return;
				if (result._nay) setPreparationError(result._nay.message);
				else if (restorePreparationRequested) {
					setPreparedRestoreUpdate(result._yay.pendingUpdate);
					setRestorePreparationRequested(false);
				}
			})
			.catch((error: unknown) => {
				if (didCancel) return;
				console.error("[FileEditorDiff.prepare] Failed to update the proposal", { error, nodeId });
				setPreparationError("Failed to update this proposal. Retry, or copy the text before discarding it.");
			});
		return () => {
			didCancel = true;
		};
	}, [
		membershipId,
		nodeId,
		pendingUpdate?._id,
		pendingUpdate?.revision,
		pendingUpdate?.content?.baseStateId,
		pendingUpdate?.content?.stagedStateId,
		pendingUpdate?.content?.unstagedStateId,
		needsPreparation,
		isBranchReloading,
		nonCollaborative,
		yjsLastSequenceId,
		committedAssetId,
		currentPendingContentVersion,
		editable,
		preparationAttempt,
		restorePreparationRequested,
		isActive,
	]);

	useLayoutEffect(() => {
		setFileContentData(undefined);
		setRemoteEditorContentState(undefined);
		setIsSaving(false);
		setIsSyncing(false);
		setIsDiscardingStaleProposal(false);
		setPreparationError(null);
		setRestorePreparationRequested(false);
		setPreparedRestoreUpdate(undefined);
		preparingPendingUpdateIdRef.current = null;
		setLoadedBaseAssetId(undefined);
	}, [targetKey]);

	// Fetch file content on load, on `nodeId` changes, and when the live Yjs state advances.
	useEffect(() => {
		// A file with collaboration off has no Yjs state, and its review needs only the proposal's
		// branches. The bootstrap below does not wait for `fileContentData` in that mode.
		if (nonCollaborative || !nodeId) return;

		let didCancel = false;

		// Use an async IIFE because the React compiler has problems with try catch finally blocks
		(async (/* iife */) => {
			const nextFileContentData = await files_fetch_file_yjs_state_and_text({
				membershipId,
				nodeId,
			});
			if (didCancel) return;

			setFileContentData(nextFileContentData);
		})().catch((error) => {
			if (didCancel) return;

			console.error("[FileEditorDiff.useLayoutEffect] Failed to fetch file content data", error);
			setFileContentData(null);
		});

		return () => {
			didCancel = true;
		};
	}, [nodeId, nonCollaborative, yjsLastSequenceId, currentPendingContentVersion]);

	// Refetch live file content only after a pending-edit save marker advances past the local file snapshot.
	useEffect(() => {
		if (
			!nodeId ||
			pendingUpdate !== null ||
			pendingUpdateLastSequenceSaved == null ||
			fileContentData == null ||
			pendingUpdateLastSequenceSaved.lastSequenceSaved <= fileContentData.yjsSequence
		) {
			return;
		}

		let didCancel = false;

		// Use an async IIFE because the React compiler has problems with try catch finally blocks
		(async (/* iife */) => {
			const nextFileContentData = await files_fetch_file_yjs_state_and_text({
				membershipId,
				nodeId,
			});
			if (didCancel) return;

			setFileContentData(nextFileContentData);
		})().catch((error) => {
			if (didCancel) return;

			console.error("[FileEditorDiff.savedSequenceRefetch] Failed to refetch file content data", {
				error,
				nodeId,
				lastSequenceSaved: pendingUpdateLastSequenceSaved.lastSequenceSaved,
			});
		});

		return () => {
			didCancel = true;
		};
	}, [fileContentData, nodeId, pendingUpdate, pendingUpdateLastSequenceSaved]);

	// Bootstrap the remote editor content state once `fileContentData` and `pendingUpdate` are
	// ready. The pending branch loads paged states, so it is async with a cancel guard.
	useLayoutEffect(() => {
		if (
			remoteEditorContentState !== undefined ||
			pendingUpdate === undefined ||
			(!pendingUpdate && !nonCollaborative && target.kind === "saved" && fileContentData === undefined)
		) {
			return;
		}

		if (pendingUpdate) {
			let didCancel = false;

			// Use an async IIFE because the React compiler has problems with try catch finally blocks
			(async (/* iife */) => {
				const pendingUpdateInitialEditorContentState = await create_editor_content_state_from_pending_update({
					membershipId,
					pendingUpdate,
					pendingContentVersion: pendingUpdate.currentPendingContentVersion,
					rootKind,
					yjsLastSequenceId: pendingUpdate.currentYjsLastSequenceId ?? undefined,
				});
				if (didCancel) return;
				if (pendingUpdateInitialEditorContentState._yay) {
					setLoadedBaseAssetId(
						pendingUpdate.content?.base.kind === "asset" ? pendingUpdate.content.base.assetId : undefined,
					);
					setRemoteEditorContentStateIfNotMatch(pendingUpdateInitialEditorContentState._yay);
					return;
				}

				// Refuse instead of falling through to the committed content or a fabricated empty
				// state: both stand-ins hide the user's proposal and let Save overwrite it.
				console.error("[FileEditorDiff] Failed to reconstruct initial remote editor content state", {
					error: pendingUpdateInitialEditorContentState._nay,
					nodeId,
				});
				setRemoteEditorContentState("refused");
			})().catch((error) => {
				if (didCancel) return;
				console.error("[FileEditorDiff.bootstrap] Unexpected error while loading the pending state", {
					error,
					nodeId,
				});
				setRemoteEditorContentState("refused");
			});

			return () => {
				didCancel = true;
			};
		}

		// With collaboration off there is no live-file view to fall back to. `FileEditorInner`
		// leaves the view once the doc is gone; do not flash the refusal alert before that.
		if (nonCollaborative || target.kind === "private") {
			return;
		}

		if (
			fileContentData &&
			(fileContentData.yjsLastSequenceId !== yjsLastSequenceId ||
				fileContentData.pendingContentVersion !== currentPendingContentVersion)
		)
			return;
		if (fileContentData) {
			const nextRemoteEditorContentState = create_editor_content_state_from_file_content_data(fileContentData);
			if (nextRemoteEditorContentState) {
				setRemoteEditorContentStateIfNotMatch(nextRemoteEditorContentState);
				setIsSyncing(false);
				return;
			}
		}

		// A missing or refused content read renders the refusal state, never three fabricated
		// empty documents: every downstream comparison would diff against fabricated emptiness.
		setRemoteEditorContentState("refused");
	}, [
		fileContentData,
		membershipId,
		nodeId,
		nonCollaborative,
		pendingUpdate,
		remoteEditorContentState,
		rootKind,
		yjsLastSequenceId,
		currentPendingContentVersion,
	]);

	// Needs to be a layout effect so sync/save convergence updates the remote editor
	// state before paint, avoiding a brief render with stale button enablement. The pending
	// branch loads paged states, so its update lands one frame later with a cancel guard.
	useLayoutEffect(() => {
		if (!remoteEditorContentState || remoteEditorContentState === "refused") {
			return;
		}
		// Narrow for the closures below: the guard above excluded the refused marker.
		const currentRemoteEditorContentState = remoteEditorContentState;

		if (pendingUpdate) {
			let didCancel = false;

			// Use an async IIFE because the React compiler has problems with try catch finally blocks
			(async (/* iife */) => {
				const nextRemoteEditorContentState = await create_editor_content_state_from_pending_update({
					membershipId,
					pendingUpdate,
					pendingContentVersion: pendingUpdate.currentPendingContentVersion,
					rootKind,
					yjsLastSequenceId: pendingUpdate.currentYjsLastSequenceId ?? undefined,
				});
				if (didCancel) return;
				if (nextRemoteEditorContentState._nay) {
					console.error("[FileEditorDiff.pendingUpdateReconcile] Failed to reconstruct remote editor content state", {
						error: nextRemoteEditorContentState._nay,
						nodeId,
					});
					// Collaboration off: the old branches may belong to a base the file no longer has,
					// and the toolbar would stay busy for good. Leave the review instead.
					if (needsPreparation || preparingPendingUpdateIdRef.current === pendingUpdate._id) {
						setPreparationError("Failed to read the proposal. Retry to load its text.");
						return;
					}
					if (nonCollaborative) {
						toast.error("Failed to load the updated proposal. Open it again.");
						onExit();
						return;
					}
					// Keep the last good state: it holds real decoded content, not a stand-in.
					setIsSyncing(false);
					return;
				}
				setLoadedBaseAssetId(
					pendingUpdate.content?.base.kind === "asset" ? pendingUpdate.content.base.assetId : undefined,
				);
				if (!needsPreparation) setPreparationError(null);
				if (!editor_content_states_match(currentRemoteEditorContentState, nextRemoteEditorContentState._yay)) {
					setRemoteEditorContentState(nextRemoteEditorContentState._yay);
				}

				setIsSyncing(false);
			})().catch((error) => {
				if (didCancel) return;
				console.error("[FileEditorDiff.pendingUpdateReconcile] Unexpected error while loading the pending state", {
					error,
					nodeId,
				});
				if (needsPreparation || preparingPendingUpdateIdRef.current === pendingUpdate._id) {
					setPreparationError("Failed to read the proposal. Retry to load its text.");
					return;
				}
				if (nonCollaborative) {
					toast.error("Failed to load the updated proposal. Open it again.");
					onExit();
					return;
				}
				setIsSyncing(false);
			});

			return () => {
				didCancel = true;
			};
		}

		if (
			!fileContentData ||
			fileContentData.yjsLastSequenceId !== yjsLastSequenceId ||
			fileContentData.pendingContentVersion !== currentPendingContentVersion
		) {
			setIsSyncing(false);
			return;
		}

		if (
			!file_editor_diff_should_apply_live_file_content_state({
				pendingUpdate,
				isSaving,
				fileContentYjsSequence: fileContentData.yjsSequence,
				lastSequenceSaved: pendingUpdateLastSequenceSaved?.lastSequenceSaved,
			})
		) {
			setIsSyncing(false);
			return;
		}

		const nextRemoteEditorContentState = create_editor_content_state_from_file_content_data(fileContentData);
		if (!nextRemoteEditorContentState) {
			setIsSyncing(false);
			return;
		}

		if (!editor_content_states_match(currentRemoteEditorContentState, nextRemoteEditorContentState)) {
			setRemoteEditorContentState(nextRemoteEditorContentState);
		}

		setIsSyncing(false);
	}, [
		fileContentData,
		isSaving,
		membershipId,
		nodeId,
		pendingUpdate,
		pendingUpdateLastSequenceSaved?.lastSequenceSaved,
		remoteEditorContentState,
		rootKind,
		yjsLastSequenceId,
		needsPreparation,
		preparationAttempt,
		currentPendingContentVersion,
	]);

	// Keep this hardcoded while debugging the diff editor loading state.
	const forceLoading = false;

	// Never mount the editor over a refused read: a fabricated empty state is legal in
	// shape, so Save would diff the user's typing against emptiness and overwrite real content.
	return forceLoading ||
		hoistingContainer == null ||
		pendingUpdate === undefined ||
		(target.kind === "saved" && currentPendingContentVersion === null) ||
		(!pendingUpdate && !nonCollaborative && target.kind === "saved" && fileContentData === undefined) ||
		remoteEditorContentState === undefined ? (
		<FileEditorDiffSkeleton />
	) : remoteEditorContentState === "refused" ? (
		<div className={cn("FileEditorDiff" satisfies FileEditorDiff_ClassNames, className)}>
			<div role="alert" className={"FileEditorDiff-refusal" satisfies FileEditorDiff_ClassNames}>
				This file's changes could not be read safely, so the diff editor stays closed to protect them. Reload the file
				or contact support if this keeps happening.
			</div>
			{needsPreparation && (
				<>
					<MyButton onClick={() => handleRetryPreparation()}>Retry</MyButton>
					<MyButton onClick={handleClickDiscardStaleProposal}>Discard proposal</MyButton>
				</>
			)}
		</div>
	) : (
		<FileEditorDiffInner
			key={targetKey}
			{...props}
			className={className}
			target={target}
			pendingUpdateId={currentPendingUpdateId}
			presenceStore={presenceStore}
			commentsPortalHost={commentsPortalHost}
			toolbarPortalHost={toolbarPortalHost}
			hoistingContainer={hoistingContainer}
			currentPendingContentVersion={currentPendingContentVersion}
			editorContentState={remoteEditorContentState}
			isSaving={isSaving}
			isSyncing={isSyncing || isBranchReloading || needsPreparation}
			isSyncDisabled={isSyncDisabled || isBranchReloading || needsPreparation}
			isBranchReloading={isBranchReloading}
			isHistoryChanging={isHistoryChanging}
			needsPreparation={
				needsPreparation || restorePreparationRequested || (preparationError != null && isBranchReloading)
			}
			preparationError={preparationError}
			preparedRestoreUpdate={preparedRestoreUpdate}
			pendingUpdate={pendingUpdate}
			showMoveNote={showMoveNote}
			isDiscardingStaleProposal={isDiscardingStaleProposal}
			onRetryPreparation={handleRetryPreparation}
			onSave={handleSave}
			onClickSync={handleClickSync}
			onClickDiscardStaleProposal={handleClickDiscardStaleProposal}
			topStickyFloatingSlot={topStickyFloatingSlot}
			topViewZoneSlot={topViewZoneSlot}
		/>
	);
});
// #endregion collaborative root

// #region non-collaborative toolbar
type FileEditorDiffNonCollabToolbarActions_ClassNames =
	| "FileEditorDiffNonCollabToolbarActions"
	| "FileEditorDiffNonCollabToolbarActions-button"
	| "FileEditorDiffNonCollabToolbarActions-button-discard-all"
	| "FileEditorDiffNonCollabToolbarActions-icon"
	| "FileEditorDiffNonCollabToolbarActions-size-badge";

type FileEditorDiffNonCollabToolbarActions_Props = {
	byteSize: number;
	editable: boolean;
	isSaveDisabled: boolean;
	isSaveDebouncing: boolean;
	isDiscardAllDisabled: boolean;
	nodeId: app_convex_Id<"files_nodes">;
	sessionId: string;
	toolbarPortalHost: HTMLElement;
	getCurrentText: () => string;
	onApplySnapshotText: (text: string) => void;
	onClickSave: () => void;
	onClickDiscardAll: () => void;
};

const FileEditorDiffNonCollabToolbarActions = memo(function FileEditorDiffNonCollabToolbarActions(
	props: FileEditorDiffNonCollabToolbarActions_Props,
) {
	const {
		byteSize,
		editable,
		isSaveDisabled,
		isSaveDebouncing,
		isDiscardAllDisabled,
		nodeId,
		sessionId,
		toolbarPortalHost,
		getCurrentText,
		onApplySnapshotText,
		onClickSave,
		onClickDiscardAll,
	} = props;

	const sizeBadge = file_editor_get_size_badge_text(byteSize);

	return createPortal(
		<div
			role="group"
			aria-label="Diff editor actions"
			className={cn("FileEditorDiffNonCollabToolbarActions" satisfies FileEditorDiffNonCollabToolbarActions_ClassNames)}
		>
			<MyButton
				variant="ghost-highlightable"
				className={cn(
					"FileEditorDiffNonCollabToolbarActions-button" satisfies FileEditorDiffNonCollabToolbarActions_ClassNames,
				)}
				disabled={isSaveDisabled}
				aria-busy={isSaveDebouncing}
				onClick={onClickSave}
			>
				<MyButtonIcon
					className={cn(
						"FileEditorDiffNonCollabToolbarActions-icon" satisfies FileEditorDiffNonCollabToolbarActions_ClassNames,
					)}
				>
					{isSaveDebouncing ? <MySpinner aria-label="Checking" /> : <Save />}
				</MyButtonIcon>
				Save
			</MyButton>
			<MyButton
				variant="ghost-highlightable"
				className={cn(
					"FileEditorDiffNonCollabToolbarActions-button" satisfies FileEditorDiffNonCollabToolbarActions_ClassNames,
					"FileEditorDiffNonCollabToolbarActions-button-discard-all" satisfies FileEditorDiffNonCollabToolbarActions_ClassNames,
				)}
				aria-label="Discard all changes in this file"
				disabled={isDiscardAllDisabled}
				onClick={onClickDiscardAll}
			>
				<MyButtonIcon
					className={cn(
						"FileEditorDiffNonCollabToolbarActions-icon" satisfies FileEditorDiffNonCollabToolbarActions_ClassNames,
					)}
				>
					<Trash2 />
				</MyButtonIcon>
				Discard all
			</MyButton>
			{sizeBadge && (
				<MyBadge
					variant={sizeBadge.isOverCap ? "destructive" : "secondary"}
					className={cn(
						"FileEditorDiffNonCollabToolbarActions-size-badge" satisfies FileEditorDiffNonCollabToolbarActions_ClassNames,
					)}
				>
					{sizeBadge.label}
				</MyBadge>
			)}
			{/*
				The badge is silent, so without this a screen reader user only finds out the file
				is too big when Save is rejected.
				*/}
			<span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
				{file_editor_get_size_status_message({ byteSize, blocks: "saving" })}
			</span>
			<FileEditorSnapshotsModal
				nodeId={nodeId}
				sessionId={sessionId}
				editable={editable}
				getCurrentText={getCurrentText}
				onApplySnapshotText={onApplySnapshotText}
			/>
		</div>,
		toolbarPortalHost,
	);
});
// #endregion non-collaborative toolbar

// #region non-collaborative root
type FileEditorDiffNonCollab_ClassNames =
	| "FileEditorDiffNonCollab"
	| "FileEditorDiffNonCollab-editor"
	| "FileEditorDiffNonCollab-refusal";

/**
 * What the loader read before the editor mounted: the committed text and the document shape.
 */
type FileEditorDiffNonCollab_LoadedContent = {
	text: string;
	rootKind: files_YjsRootKind;
};

type FileEditorDiffNonCollabInner_Props = {
	ref?: React.Ref<Pick<FileEditor_Ref, "getPreviewSnapshot">>;
	isActive: boolean;
	nodeId: app_convex_Id<"files_nodes">;
	editable: boolean;
	editBlockReason?: "read_only" | "permission" | "in_trash" | null;
	/**
	 * The Monaco language id derived from the node's content type (`files_monaco_language_id_of_content_type`).
	 */
	monacoLanguageId: string;
	initialData: FileEditorDiffNonCollab_LoadedContent;
	topSafeArea?: number;
	presenceStore: files_PresenceStore;
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	topStickyFloatingSlot?: React.ReactNode;
	topViewZoneSlot?: React.ReactNode;
	onPreviewSnapshotChange?: () => void;
};

const FileEditorDiffNonCollabInner = memo(function FileEditorDiffNonCollabInner(
	props: FileEditorDiffNonCollabInner_Props,
) {
	const {
		ref,
		isActive,
		initialData,
		nodeId,
		editable,
		monacoLanguageId,
		topSafeArea,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		topStickyFloatingSlot,
		topViewZoneSlot,
		onPreviewSnapshotChange,
	} = props;

	const { membershipId, userId } = AppTenantProvider.useContext();
	const [recoveryDocumentId] = useState(() => crypto.randomUUID());
	const retainUnsavedText = useFn(
		(text: string, reason: "read_only" | "permission" | "in_trash" | "closed" = "closed") => {
			files_unsaved_text_capture({
				userId,
				membershipId,
				target: { kind: "saved", id: nodeId },
				documentId: recoveryDocumentId,
				rootKind: initialData.rootKind,
				text,
				reason,
			});
		},
	);

	const editorRef = useRef<monaco_editor.IStandaloneDiffEditor | null>(null);
	const [mountedModifiedEditor, setMountedModifiedEditor] = useState<monaco_editor.IStandaloneCodeEditor | null>(null);
	const editorModelsRef = useRef<{
		original: monaco_editor.ITextModel;
		modified: monaco_editor.ITextModel;
	} | null>(null);

	const [commentThreadIds, setCommentThreadIds] = useState<string[]>([]);
	const commentThreadIdsKeyRef = useRef<string>("");
	const qaMonacoCleanupRef = useRef<(() => void) | null>(null);

	const [dirtyCheckState, setDirtyCheckState] = useState<"clean" | "checking" | "dirty">("clean");
	const dirtyCheckTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	const [isSaving, setIsSaving] = useState(false);
	// The text the save in flight sent, or `null`. Read from the unmount cleanup, which runs
	// outside render.
	const saveInFlightMarkdownRef = useRef<string | null>(null);
	const saveRequestRef = useRef<{ nodeId: string; text: string; requestId: string } | null>(null);

	const [byteSize, setByteSize] = useState(() => files_get_utf8_byte_size(initialData.text));

	const isSaveDebouncing = dirtyCheckState === "checking";
	const isSaveDisabled = !editable || isSaving || dirtyCheckState !== "dirty";
	const isDiscardAllDisabled = !editable || isSaving || dirtyCheckState !== "dirty";
	const hasTopViewZoneSlot = topViewZoneSlot != null && topViewZoneSlot !== false;
	const editorTopPadding = Math.max(16, topSafeArea ?? 0);

	const hoistingContainer = document.getElementById("app_monaco_hoisting_container" satisfies AppElementId);
	// Keep construction-only Monaco options stable because @monaco-editor/react deep-clones
	// option updates and DOM references in these options are cyclic.
	const [diffEditorOptions] = useState(() => {
		return {
			overflowWidgetsDomNode: hoistingContainer ?? undefined,
			originalEditable: false,
			renderSideBySide: false,
			ignoreTrimWhitespace: false,
			glyphMargin: false,
			lineDecorationsWidth: 72,
			// Monaco's built-in per-hunk revert replaces the accept/discard widgets of the
			// pending-updates diff editor: here every hunk is the member's own unsaved edit, and
			// reverting one just restores the committed text for that stretch.
			//
			// It must come from the gutter menu, not from `renderMarginRevertIcon`. Monaco turns the
			// margin arrow off whenever `renderSideBySide` is false, so on this inline diff that
			// option renders nothing at all (`shouldRenderOldRevertArrows` in Monaco's
			// diffEditorOptions).
			renderGutterMenu: true,
			fixedOverflowWidgets: true,
			fontSize: 16,
			lineHeight: 22,
			wordWrap: "on",
			scrollBeyondLastLine: false,
			minimap: { enabled: false },
			scrollbar: { vertical: "visible" },
			padding: { top: 0, bottom: 64 },

			lineNumbers: "on",
			renderLineHighlight: "all",
			renderLineHighlightOnlyWhenFocus: true,

			// The two panes are named for screen readers in `handleOnMount` instead. Passing
			// `originalAriaLabel` / `modifiedAriaLabel` here does nothing: they never reach the inner
			// editors, so both panes keep an empty `aria-label`.
		} satisfies NonNullable<DiffEditorProps["options"]>;
	});

	const updateThreadIds = (markdown: string) => {
		const nextThreadIds = files_get_comment_thread_ids_from_markdown(markdown, initialData.rootKind);
		if (!nextThreadIds) {
			return;
		}

		const nextKey = nextThreadIds.join("\n");
		if (nextKey === commentThreadIdsKeyRef.current) {
			return;
		}
		commentThreadIdsKeyRef.current = nextKey;
		setCommentThreadIds(nextThreadIds);
	};

	const scheduleDirtyCheck = () => {
		if (!editorModelsRef.current) return;

		setDirtyCheckState("checking");

		if (dirtyCheckTimeoutRef.current) {
			clearTimeout(dirtyCheckTimeoutRef.current);
		}

		dirtyCheckTimeoutRef.current = setTimeout(() => {
			dirtyCheckTimeoutRef.current = undefined;

			const editorModels = editorModelsRef.current;
			if (!editorModels) {
				const error = should_never_happen("[FileEditorDiffNonCollab.scheduleDirtyCheck] Missing `editorModels`", {
					editor: editorRef.current,
					editorModels,
				});
				console.error(error);
				return;
			}

			// This debounce already reads the full value for the dirty check, so measuring the
			// content size here is only the byte count on top.
			const localMarkdown = editorModels.modified.getValue();
			setByteSize(files_get_utf8_byte_size(localMarkdown));

			// The original pane always holds the committed text, so it is the dirty baseline.
			const isDirty = localMarkdown !== editorModels.original.getValue();
			setDirtyCheckState(isDirty ? "dirty" : "clean");
		}, 250);
	};

	const pushChangeToOriginalEditor = (newMarkdown: string) => {
		const editorModels = editorModelsRef.current;
		if (!editorModels) {
			const error = should_never_happen("[FileEditorDiffNonCollab.pushChangeToOriginalEditor] Missing `editorModels`", {
				editor: editorRef.current,
				editorModels,
			});
			console.error(error);
			throw error;
		}

		// Apply edits at the model level so the committed pane can be updated even though
		// `originalEditable` is false (original editor is read-only).
		editorModels.original.pushStackElement();
		editorModels.original.applyEdits([{ range: editorModels.original.getFullModelRange(), text: newMarkdown }]);
		editorModels.original.pushStackElement();
	};

	const pushChangeToModifiedEditor = (newMarkdown: string) => {
		const editor = editorRef.current;
		const editorModels = editorModelsRef.current;
		if (!editor || !editorModels) {
			const error = should_never_happen("[FileEditorDiffNonCollab.pushChangeToModifiedEditor] Missing editor", {
				editor,
				editorModels,
			});
			console.error(error);
			throw error;
		}

		// The helper falls back to model-level edits when Monaco is read-only, so a restore that
		// finishes after write permission was removed still updates the pane.
		files_monaco_execute_edits_with_read_only_fallback({
			editor: editor.getModifiedEditor(),
			model: editorModels.modified,
			edits: [{ range: editorModels.modified.getFullModelRange(), text: newMarkdown }],
		});
	};

	/**
	 * Keep a copy of the refused text, then put the modified pane back on the committed pane.
	 *
	 * Save sends the whole modified pane. Without the reset, the next Save after a Restore or a new
	 * grant would send the refused text again together with the new edits. The collaborative
	 * editors do the same: they load a new Y.Doc when access changes.
	 */
	const dropRefusedText = (reason: "read_only" | "permission" | "in_trash" | "closed") => {
		const editorModels = editorModelsRef.current;
		if (!editorModels || editorModels.modified.getValue() === editorModels.original.getValue()) {
			return;
		}

		retainUnsavedText(editorModels.modified.getValue(), reason);
		pushChangeToModifiedEditor(editorModels.original.getValue());
	};

	const getCurrentText = useFn(() => {
		return editorModelsRef.current?.modified.getValue() ?? initialData.text;
	});

	const getPreviewSnapshot = useFn<FileEditor_Ref["getPreviewSnapshot"]>(() => {
		const models = editorModelsRef.current;
		if (!models) return null;
		const text = models.modified.getValue();
		return {
			text,
			sourceKind: "editor_draft",
			isDirty: text !== models.original.getValue(),
			membershipId,
			target: { kind: "saved", id: nodeId },
			rootKind: initialData.rootKind,
			yjsLastSequenceId: null,
			pendingUpdate: null,
		};
	});

	const handlePreviewSnapshotChange = useFn(() => onPreviewSnapshotChange?.());

	// No `editable` guard here on purpose: this runs only after the backend already committed the
	// restore, so skipping the refresh when permission was removed mid-restore would leave the
	// editor showing stale content. The pre-action gate lives in the snapshots modal.
	const handleApplySnapshotText = useFn(() => {
		// Use an async IIFE because the React compiler has problems with try catch finally blocks
		(async (/* iife */) => {
			// Re-read the committed text after the restore.
			const restored = await app_convex.query(app_convex_api.files_nodes_content.get_non_collaborative_file_content, {
				membershipId,
				nodeId,
			});
			if (restored._nay) {
				console.error("[FileEditorDiffNonCollab.handleApplySnapshotText] Error while reading the restored content", {
					nay: restored._nay,
				});
				toast.error("Failed to refresh the editor after the restore. Reload the file.");
				return;
			}

			// The restored text is the new committed version and the new starting point of the
			// member's edits, so both panes show it and the diff is empty.
			pushChangeToOriginalEditor(restored._yay.text);
			pushChangeToModifiedEditor(restored._yay.text);
			updateThreadIds(restored._yay.text);
			setByteSize(files_get_utf8_byte_size(restored._yay.text));

			if (dirtyCheckTimeoutRef.current) {
				clearTimeout(dirtyCheckTimeoutRef.current);
				dirtyCheckTimeoutRef.current = undefined;
			}
			setDirtyCheckState("clean");
		})().catch((err) => {
			console.error("[FileEditorDiffNonCollab] Failed to apply snapshot restore", err);
			toast.error(err instanceof Error ? err.message : "Failed to restore snapshot");
		});
	});

	const handleClickSave = useFn(() => {
		if (!editable) return;

		const editorModels = editorModelsRef.current;
		if (!editorModels) {
			const error = should_never_happen("[FileEditorDiffNonCollab.handleClickSave] Missing `editorModels`", {
				editor: editorRef.current,
				editorModels,
			});
			console.error(error);
			throw error;
		}

		if (isSaving || dirtyCheckState !== "dirty") return;

		setIsSaving(true);
		const localMarkdown = editorModels.modified.getValue();
		saveInFlightMarkdownRef.current = localMarkdown;

		// Use an async IIFE because the React compiler has problems with try catch finally blocks
		(async (/* iife */) => {
			// Nothing is persisted until this point, so the cap is enforced here instead of on
			// paste. The content stays in the editor, so the user can trim it and save again.
			const localByteSize = files_get_utf8_byte_size(localMarkdown);
			if (localByteSize > files_MAX_TEXT_CONTENT_BYTES) {
				toast.error(file_editor_get_size_error_message(localByteSize));
				return;
			}

			// No document to diff, so Save replaces the whole text.
			if (saveRequestRef.current?.nodeId !== nodeId || saveRequestRef.current.text !== localMarkdown)
				saveRequestRef.current = { nodeId, text: localMarkdown, requestId: crypto.randomUUID() };
			const replaced = await app_convex.action(app_convex_api.files_nodes_content.replace_file_content, {
				membershipId,
				nodeId,
				text: localMarkdown,
				requestId: saveRequestRef.current.requestId,
			});
			if (replaced._nay) {
				if (replaced._nay.name === "save_expired") saveRequestRef.current = null;
				console.error("[FileEditorDiffNonCollab.handleClickSave] Error while replacing the file content", {
					nay: replaced._nay,
				});
				toast.error(replaced._nay.message);
				if (
					replaced._nay.name === "read_only" ||
					replaced._nay.name === "in_trash" ||
					replaced._nay.message === "Permission denied"
				) {
					dropRefusedText(
						replaced._nay.name === "read_only" || replaced._nay.name === "in_trash" ? replaced._nay.name : "permission",
					);
				}
				// The view was replaced while the save waited (see below), so the refused text is off the
				// screen now: warn the way the unmount would have.
				if (!editorModelsRef.current) {
					retainUnsavedText(
						localMarkdown,
						replaced._nay.name === "read_only" || replaced._nay.name === "in_trash"
							? replaced._nay.name
							: replaced._nay.message === "Permission denied"
								? "permission"
								: "closed",
					);
				}
				return;
			}

			saveRequestRef.current = null;
			// The agent's proposal can replace this view while the save waits (the chooser in
			// `FileEditorInner` swaps to the review). The saved text is the file now, so there is
			// nothing left to update here.
			if (!editorModelsRef.current) return;

			// The saved text becomes the committed pane.
			pushChangeToOriginalEditor(localMarkdown);
			updateThreadIds(localMarkdown);

			// If the member typed while the save was waiting, the extra typing stays in the
			// modified pane as unsaved hunks against the text the save captured.
			const currentModified = editorModels.modified.getValue();
			setByteSize(files_get_utf8_byte_size(currentModified));
			setDirtyCheckState(currentModified !== localMarkdown ? "dirty" : "clean");
		})()
			.catch((err) => {
				console.error("[FileEditorDiffNonCollab.handleClickSave] Save failed", err);
				toast.error(err?.message ?? "Failed to save");
				if (!editorModelsRef.current) {
					retainUnsavedText(localMarkdown);
				}
			})
			.finally(() => {
				saveInFlightMarkdownRef.current = null;
				setIsSaving(false);
			});
	});

	const handleClickDiscardAll = useFn(() => {
		if (!editable || isSaving) return;

		const editorModels = editorModelsRef.current;
		if (!editorModels) {
			const error = should_never_happen("[FileEditorDiffNonCollab.handleClickDiscardAll] Missing `editorModels`", {
				editor: editorRef.current,
				editorModels,
			});
			console.error(error);
			return;
		}

		// The committed pane is the baseline, so restoring the modified pane to it clears every
		// hunk. The content-change listener then schedules the dirty check that lands on clean.
		pushChangeToModifiedEditor(editorModels.original.getValue());
	});

	const handleOnMount = useFn<DiffEditorProps["onMount"]>((editor) => {
		editorRef.current = editor;
		editor.updateOptions({ readOnly: !editable });
		setMountedModifiedEditor(editor.getModifiedEditor());

		// Both panes start on the committed text: the modified pane is where the member edits, and
		// the diff fills in as they type.
		const prevModels = [editor.getModel()?.original, editor.getModel()?.modified];
		const nextModels = {
			original: files_monaco_create_editor_model(initialData.text, monacoLanguageId),
			modified: files_monaco_create_editor_model(initialData.text, monacoLanguageId),
		};
		editorModelsRef.current = nextModels;
		editor.setModel(nextModels);
		prevModels.forEach((model) => model?.dispose());

		updateThreadIds(initialData.text);

		qaMonacoCleanupRef.current?.();
		const qaOriginalCleanup = app_qa_register_monaco_editor("diffOriginal", editor.getOriginalEditor());
		const qaModifiedCleanup = app_qa_register_monaco_editor("diffModified", editor.getModifiedEditor());
		qaMonacoCleanupRef.current = () => {
			qaOriginalCleanup();
			qaModifiedCleanup();
		};

		editor.getModifiedEditor().onDidChangeModelContent(() => {
			scheduleDirtyCheck();
			handlePreviewSnapshotChange();
		});
	});

	useImperativeHandle(ref, () => ({ getPreviewSnapshot }), [getPreviewSnapshot]);

	useEffect(() => {
		handlePreviewSnapshotChange();
	}, [mountedModifiedEditor, isSaving, handlePreviewSnapshotChange]);

	useEffect(() => {
		if (isActive) editorRef.current?.layout();
	}, [isActive, mountedModifiedEditor]);

	// The permission query can resolve or change after Monaco mounts. Update the live editor instead
	// of rebuilding its models, which would drop the cursor and undo history.
	useEffect(() => {
		editorRef.current?.updateOptions({ readOnly: !editable });
	}, [editable]);

	// Name each pane for screen readers. This has to run after the mount, not inside `onMount`:
	// Monaco rebuilds the two inner editors' options right after the diff editor is created, and
	// that pass overwrites the label with an empty string. The diff-level `originalAriaLabel` /
	// `modifiedAriaLabel` options never arrive at the inner editors at all, so without this both
	// panes announce with no name.
	useEffect(() => {
		if (!mountedModifiedEditor) {
			return;
		}

		editorRef.current?.getOriginalEditor().updateOptions({ ariaLabel: "Original file content" });
		editorRef.current?.getModifiedEditor().updateOptions({ ariaLabel: "Modified file content" });
	}, [mountedModifiedEditor]);

	useEffect(() => {
		const diffEditor = editorRef.current;
		if (!mountedModifiedEditor || !diffEditor) {
			return;
		}

		const cleanupOriginal = files_monaco_listen_selection_for_ai_chat(
			diffEditor,
			diffEditor.getOriginalEditor(),
			"diff_original",
		);
		const cleanupModified = files_monaco_listen_selection_for_ai_chat(
			diffEditor,
			mountedModifiedEditor,
			"diff_modified",
		);
		return () => {
			cleanupOriginal();
			cleanupModified();
		};
	}, [mountedModifiedEditor]);

	/**
	 * Keep a copy before this editor closes.
	 *
	 * The committed pane is the baseline, so the unsaved text is whatever the modified pane holds
	 * on top of it. Read both models instead of the debounced dirty state, because that state is
	 * up to 250 ms behind and would miss the last words typed.
	 */
	const warnIfUnsavedTextIsDropped = useFn(() => {
		const editorModels = editorModelsRef.current;
		if (!editorModels) {
			return;
		}

		// A save in flight owns the text it sent: it lands as the file, or the save's own failure
		// path warns. Without this, the swap to the agent's review during a save would say that text
		// was dropped. Text typed after the click is not in the save, so it still gets the warning.
		const currentModified = editorModels.modified.getValue();
		const keptText = saveInFlightMarkdownRef.current ?? editorModels.original.getValue();
		if (currentModified === keptText) {
			return;
		}

		retainUnsavedText(currentModified, props.editBlockReason ?? "closed");
	});

	// Capture on unmount before the models are disposed.
	useEffect(() => warnIfUnsavedTextIsDropped, [warnIfUnsavedTextIsDropped]);

	const handleWriteAccessLost = useFn(() => dropRefusedText(props.editBlockReason ?? "closed"));

	// When write access is lost, capture and go back to the committed text. Wait for a Save in
	// flight: if it lands, its text becomes the committed pane.
	useEffect(() => {
		if (!editable && !isSaving) handleWriteAccessLost();
	}, [editable, isSaving, handleWriteAccessLost]);

	useEffect(() => {
		return () => {
			clearTimeout(dirtyCheckTimeoutRef.current);
			dirtyCheckTimeoutRef.current = undefined;

			// Dispose the editor before its models, like `FileEditorDiff` does.
			editorRef.current?.dispose();
			editorRef.current = null;

			editorModelsRef.current?.original.dispose();
			editorModelsRef.current?.modified.dispose();
			editorModelsRef.current = null;

			qaMonacoCleanupRef.current?.();
			qaMonacoCleanupRef.current = null;
		};
	}, []);

	return (
		<>
			<div
				className={"FileEditorDiffNonCollab" satisfies FileEditorDiffNonCollab_ClassNames}
				aria-label="File diff editor"
			>
				<FileEditorDiffNonCollabToolbarActions
					byteSize={byteSize}
					editable={editable}
					isSaveDisabled={isSaveDisabled}
					isSaveDebouncing={isSaveDebouncing}
					isDiscardAllDisabled={isDiscardAllDisabled}
					nodeId={nodeId}
					sessionId={presenceStore.localSessionId}
					toolbarPortalHost={toolbarPortalHost}
					getCurrentText={getCurrentText}
					onApplySnapshotText={handleApplySnapshotText}
					onClickSave={handleClickSave}
					onClickDiscardAll={handleClickDiscardAll}
				/>
				<FileEditorDiffTopStickyFloatingContainer topStickyFloatingSlot={topStickyFloatingSlot} />
				<div className={"FileEditorDiffNonCollab-editor" satisfies FileEditorDiffNonCollab_ClassNames}>
					<DiffEditor
						height="100%"
						theme={app_monaco_THEME_NAME}
						onMount={handleOnMount}
						// `onMount` swaps in our own models, so keep the wrapper's first models empty.
						original=""
						modified=""
						originalLanguage={monacoLanguageId}
						modifiedLanguage={monacoLanguageId}
						// We dispose the models ourselves, so they must outlive the editor.
						keepCurrentOriginalModel={true}
						keepCurrentModifiedModel={true}
						options={diffEditorOptions}
					/>
					<FileEditorMonacoTopViewZone editor={mountedModifiedEditor} topViewZoneGap={editorTopPadding}>
						{hasTopViewZoneSlot ? topViewZoneSlot : <div aria-hidden={true} />}
					</FileEditorMonacoTopViewZone>
				</div>
			</div>
			{commentsPortalHost &&
				createPortal(
					<FileEditorCommentsSidebar key={nodeId} fileNodeId={nodeId} threadIds={commentThreadIds} />,
					commentsPortalHost,
				)}
		</>
	);
});

export type FileEditorDiffNonCollab_Props = {
	ref?: React.Ref<Pick<FileEditor_Ref, "getPreviewSnapshot">>;
	isActive?: boolean;
	nodeId: app_convex_Id<"files_nodes">;
	editable: boolean;
	editBlockReason?: "read_only" | "permission" | "in_trash" | null;
	/**
	 * The Monaco language id derived from the node's content type (`files_monaco_language_id_of_content_type`).
	 */
	monacoLanguageId: string;
	presenceStore: files_PresenceStore;
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	topSafeArea?: number;
	topStickyFloatingSlot?: React.ReactNode;
	topViewZoneSlot?: React.ReactNode;
	onPreviewSnapshotChange?: () => void;
};

/**
 * The diff view for a file with collaboration turned off, when the member has no proposal on it
 * (`FileEditorDiff` reviews a proposal). There is no shared document here: the original pane shows
 * the committed text, the modified pane is where the member edits, and Save replaces the whole text.
 */
export const FileEditorDiffNonCollab = memo(function FileEditorDiffNonCollab(props: FileEditorDiffNonCollab_Props) {
	const {
		ref,
		isActive = true,
		nodeId,
		editable,
		monacoLanguageId,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		topSafeArea,
		topStickyFloatingSlot,
		topViewZoneSlot,
		onPreviewSnapshotChange,
	} = props;

	const { membershipId } = AppTenantProvider.useContext();

	const fileContentDataPromise = useMemo(() => {
		// Collaboration off: the server sends the committed text.
		return app_convex
			.query(app_convex_api.files_nodes_content.get_non_collaborative_file_content, { membershipId, nodeId })
			.then((result): FileEditorDiffNonCollab_LoadedContent | null => {
				if (result._nay) {
					console.error("[FileEditorDiffNonCollab] Error while reading the file content", result._nay);
					return null;
				}

				return {
					text: result._yay.text,
					rootKind: result._yay.textKind,
				};
			});
	}, [membershipId, nodeId]);
	const fileContentData = usePromiseValue(fileContentDataPromise);

	// On a refused or missing read, do not mount the editor over a stand-in document. A fabricated
	// empty committed pane is legal in shape, so every later Save would replace the real content
	// with whatever the member typed over emptiness. The refusal state is the only place this
	// corruption can be stopped. A legitimate `_yay: ""` is NOT a refusal — an empty file mounts
	// with its real committed text.
	return fileContentData === undefined ? (
		<FileEditorDiffSkeleton />
	) : fileContentData === null ? (
		<div className={"FileEditorDiffNonCollab" satisfies FileEditorDiffNonCollab_ClassNames}>
			<div role="alert" className={"FileEditorDiffNonCollab-refusal" satisfies FileEditorDiffNonCollab_ClassNames}>
				This file's content could not be read safely, so the editor stays closed to protect it. Reload the file or
				contact support if this keeps happening.
			</div>
		</div>
	) : (
		<FileEditorDiffNonCollabInner
			key={`non_collaborative:${nodeId}`}
			ref={ref}
			isActive={isActive}
			nodeId={nodeId}
			editable={editable}
			editBlockReason={props.editBlockReason}
			monacoLanguageId={monacoLanguageId}
			initialData={fileContentData}
			topSafeArea={topSafeArea}
			presenceStore={presenceStore}
			commentsPortalHost={commentsPortalHost}
			toolbarPortalHost={toolbarPortalHost}
			topStickyFloatingSlot={topStickyFloatingSlot}
			topViewZoneSlot={topViewZoneSlot}
			onPreviewSnapshotChange={onPreviewSnapshotChange}
		/>
	);
});
// #endregion non-collaborative root

// #region tests
if (process.env.NODE_ENV === "test" && import.meta.vitest) {
	const { describe, expect, test } = import.meta.vitest;

	describe("file_editor_diff_sync_gate", () => {
		test("does not enable sync during post-save convergence window", () => {
			const duringSave = file_editor_diff_is_sync_disabled({
				isSyncing: false,
				isSaving: true,
				serverSequence: 6,
				editorBaseYjsSequence: file_editor_diff_editor_base_yjs_sequence({
					pendingUpdate: null,
					fileContentYjsSequence: 5,
					remoteYjsSequence: 5,
					lastSequenceSaved: 6,
				}),
			});
			expect(duringSave).toBe(true);

			const afterSaveBeforeFetch = file_editor_diff_is_sync_disabled({
				isSyncing: false,
				isSaving: false,
				serverSequence: 6,
				editorBaseYjsSequence: file_editor_diff_editor_base_yjs_sequence({
					pendingUpdate: null,
					fileContentYjsSequence: 5,
					remoteYjsSequence: 5,
					lastSequenceSaved: 6,
				}),
			});
			expect(afterSaveBeforeFetch).toBe(true);

			const afterSaveWithBumpedFile = file_editor_diff_is_sync_disabled({
				isSyncing: false,
				isSaving: false,
				serverSequence: 6,
				editorBaseYjsSequence: file_editor_diff_editor_base_yjs_sequence({
					pendingUpdate: null,
					fileContentYjsSequence: 6,
					remoteYjsSequence: 5,
					lastSequenceSaved: 6,
				}),
			});
			expect(afterSaveWithBumpedFile).toBe(true);
		});

		test("enables sync only when server sequence is ahead of editor base", () => {
			const hasRemoteDrift = file_editor_diff_is_sync_disabled({
				isSyncing: false,
				isSaving: false,
				serverSequence: 7,
				editorBaseYjsSequence: file_editor_diff_editor_base_yjs_sequence({
					pendingUpdate: { _id: "pending" },
					fileContentYjsSequence: 6,
					remoteYjsSequence: 6,
					lastSequenceSaved: 6,
				}),
			});
			expect(hasRemoteDrift).toBe(false);

			const inSync = file_editor_diff_is_sync_disabled({
				isSyncing: false,
				isSaving: false,
				serverSequence: 6,
				editorBaseYjsSequence: file_editor_diff_editor_base_yjs_sequence({
					pendingUpdate: null,
					fileContentYjsSequence: 6,
					remoteYjsSequence: 6,
					lastSequenceSaved: 6,
				}),
			});
			expect(inSync).toBe(true);
		});

		test("applies live file content only after post-save sequence convergence", () => {
			const stalePostSaveFetch = file_editor_diff_should_apply_live_file_content_state({
				pendingUpdate: null,
				isSaving: false,
				fileContentYjsSequence: 5,
				lastSequenceSaved: 6,
			});
			expect(stalePostSaveFetch).toBe(false);

			const currentPostSaveFetch = file_editor_diff_should_apply_live_file_content_state({
				pendingUpdate: null,
				isSaving: false,
				fileContentYjsSequence: 6,
				lastSequenceSaved: 6,
			});
			expect(currentPostSaveFetch).toBe(true);
		});

		test("does not reject legitimate empty live content by content shape", () => {
			const shouldApplyEmptyContentAtCurrentSequence = file_editor_diff_should_apply_live_file_content_state({
				pendingUpdate: null,
				isSaving: false,
				fileContentYjsSequence: 7,
				lastSequenceSaved: 6,
			});

			expect(shouldApplyEmptyContentAtCurrentSequence).toBe(true);
		});
	});
}
// #endregion tests

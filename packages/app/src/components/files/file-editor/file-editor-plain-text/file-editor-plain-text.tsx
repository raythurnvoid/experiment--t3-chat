import "./file-editor-plain-text.css";
import { app_monaco_THEME_NAME } from "@/lib/app-monaco-config.ts";
import {
	files_u8_to_array_buffer,
	files_monaco_execute_edits_with_read_only_fallback,
	files_fetch_file_yjs_state_and_text,
	files_fetch_private_file_pending_text,
	files_save_private_file_pending_text,
	files_MAX_TEXT_CONTENT_BYTES,
	files_get_utf8_byte_size,
	files_get_comment_thread_ids_from_markdown,
	type files_YjsRootKind,
	type files_PendingTarget,
} from "@/lib/files.ts";
import { files_monaco_create_editor_model, files_monaco_listen_selection_for_ai_chat } from "@/lib/files-monaco.ts";
import { files_yjs_doc_clone, files_yjs_compute_diff_update_from_yjs_doc } from "../../../../../shared/files-yjs.ts";
import { files_text_diff_TOO_LARGE_MESSAGE } from "../../../../../shared/files-text-diff.ts";
import { files_yjs_doc_get_text, files_yjs_doc_update_from_text } from "../../../../../shared/files-tiptap.ts";
import {
	file_editor_get_size_badge_text,
	file_editor_get_size_error_message,
	file_editor_get_size_status_message,
} from "@/lib/file-editor.ts";
import { memo, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import { Editor, type EditorProps } from "@monaco-editor/react";
import { editor as monaco_editor, Range as monaco_Range } from "monaco-editor";
import { useMutation } from "convex/react";
import { api } from "@/../convex/_generated/api.js";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { files_unsaved_text_capture } from "@/lib/files-unsaved-text.ts";
import { AppActivitiesProvider } from "@/lib/app-activities-context.tsx";
import { cn, should_never_happen } from "@/lib/utils.ts";
import type { AppElementId } from "@/lib/dom-utils.ts";
import { usePromiseValue } from "@/lib/async.ts";
import { app_qa_register_monaco_editor } from "@/lib/app-qa.ts";
import { MyBadge } from "@/components/my-badge.tsx";
import { MyButton, MyButtonIcon } from "@/components/my-button.tsx";
import { MySpinner } from "@/components/my-spinner.tsx";
import type { files_PresenceStore } from "@/lib/files.ts";
import { app_convex, app_convex_api, type app_convex_Doc, type app_convex_Id } from "@/lib/app-convex-client.ts";
import { RefreshCcw, Save } from "lucide-react";
import { Doc as YDoc, applyUpdate } from "yjs";
import { toast } from "sonner";
import { FileEditorSnapshotsModal } from "../file-editor-snapshots-modal.tsx";
import { FileEditorCommentsSidebar } from "../file-editor-comments-sidebar.tsx";
import { FileEditorPlainTextSkeleton } from "./file-editor-plain-text-skeleton.tsx";
import { FileEditorMonacoTopViewZone } from "../file-editor-monaco-top-view-zone.tsx";
import { useFn } from "@/hooks/utils-hooks.ts";
import type { FileEditor_Props, FileEditor_Ref } from "../file-editor.tsx";

// #region toolbar
type FileEditorPlainTextToolbarActions_ClassNames =
	| "FileEditorPlainTextToolbarActions"
	| "FileEditorPlainTextToolbarActions-button"
	| "FileEditorPlainTextToolbarActions-icon"
	| "FileEditorPlainTextToolbarActions-size-badge";

type FileEditorPlainTextToolbarActions_Props = {
	byteSize: number;
	editable: boolean;
	isSaveDisabled: boolean;
	isSyncDisabled: boolean;
	isSaveDebouncing: boolean;
	nodeId: app_convex_Id<"files_nodes"> | null;
	nonCollaborative: boolean;
	sessionId: string;
	toolbarPortalHost: HTMLElement;
	getCurrentText: () => string;
	onApplySnapshotText: (text: string) => void;
	onClickSave: () => void;
	onClickSync: () => void;
};

const FileEditorPlainTextToolbarActions = memo(function FileEditorPlainTextToolbarActions(
	props: FileEditorPlainTextToolbarActions_Props,
) {
	const {
		byteSize,
		editable,
		isSaveDisabled,
		isSyncDisabled,
		isSaveDebouncing,
		nodeId,
		nonCollaborative,
		sessionId,
		toolbarPortalHost,
		getCurrentText,
		onApplySnapshotText,
		onClickSave,
		onClickSync,
	} = props;

	const sizeBadge = file_editor_get_size_badge_text(byteSize);

	return createPortal(
		<div
			role="group"
			aria-label="Text editor actions"
			className={cn("FileEditorPlainTextToolbarActions" satisfies FileEditorPlainTextToolbarActions_ClassNames)}
		>
			<MyButton
				variant="ghost-highlightable"
				className={cn(
					"FileEditorPlainTextToolbarActions-button" satisfies FileEditorPlainTextToolbarActions_ClassNames,
				)}
				disabled={isSaveDisabled}
				aria-busy={isSaveDebouncing}
				onClick={onClickSave}
			>
				<MyButtonIcon
					className={cn(
						"FileEditorPlainTextToolbarActions-icon" satisfies FileEditorPlainTextToolbarActions_ClassNames,
					)}
				>
					{isSaveDebouncing ? <MySpinner aria-label="Checking" /> : <Save />}
				</MyButtonIcon>
				Save
			</MyButton>
			{/* Sync merges this editor's document with the shared one. A file with collaboration
			    turned off has no shared document: saving replaces the whole text. */}
			{!nonCollaborative && (
				<MyButton
					variant="ghost-highlightable"
					className={cn(
						"FileEditorPlainTextToolbarActions-button" satisfies FileEditorPlainTextToolbarActions_ClassNames,
					)}
					disabled={isSyncDisabled}
					onClick={onClickSync}
				>
					<MyButtonIcon
						className={cn(
							"FileEditorPlainTextToolbarActions-icon" satisfies FileEditorPlainTextToolbarActions_ClassNames,
						)}
					>
						<RefreshCcw />
					</MyButtonIcon>
					Sync
				</MyButton>
			)}
			{sizeBadge && (
				<MyBadge
					variant={sizeBadge.isOverCap ? "destructive" : "secondary"}
					className={cn(
						"FileEditorPlainTextToolbarActions-size-badge" satisfies FileEditorPlainTextToolbarActions_ClassNames,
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
			{nodeId && (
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

// #region top sticky floating container
type FileEditorPlainTextTopStickyFloatingContainer_ClassNames = "FileEditorPlainTextTopStickyFloatingContainer";

type FileEditorPlainTextTopStickyFloatingContainer_Props = {
	topStickyFloatingSlot: React.ReactNode;
};

const FileEditorPlainTextTopStickyFloatingContainer = memo(function FileEditorPlainTextTopStickyFloatingContainer(
	props: FileEditorPlainTextTopStickyFloatingContainer_Props,
) {
	const { topStickyFloatingSlot } = props;

	return (
		<div
			className={cn(
				"FileEditorPlainTextTopStickyFloatingContainer" satisfies FileEditorPlainTextTopStickyFloatingContainer_ClassNames,
			)}
		>
			{topStickyFloatingSlot}
		</div>
	);
});
// #endregion top sticky floating container

// #region root
function is_high_surrogate(codeUnit: number) {
	return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function is_low_surrogate(codeUnit: number) {
	return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

/**
 * Find the one stretch of text that differs between two versions.
 *
 * Monaco can then rewrite only that stretch instead of the whole document, so the cursor and the
 * undo history survive a write that the user did not type.
 */
function compute_minimal_text_edit(previousText: string, nextText: string) {
	if (previousText === nextText) {
		return null;
	}

	const shortestLength = Math.min(previousText.length, nextText.length);

	let prefixLength = 0;
	while (prefixLength < shortestLength && previousText[prefixLength] === nextText[prefixLength]) {
		prefixLength += 1;
	}

	// Stop the shared ending before it reaches the shared beginning, otherwise the two would
	// overlap and the replacement range would be inverted.
	let suffixLength = 0;
	while (
		suffixLength < shortestLength - prefixLength &&
		previousText[previousText.length - 1 - suffixLength] === nextText[nextText.length - 1 - suffixLength]
	) {
		suffixLength += 1;
	}

	// A character outside the basic plane, such as an emoji, is stored as two code units. Never
	// cut between them: Monaco silently grows a range that starts or ends inside such a pair, so
	// the replacement text would no longer rebuild `nextText` and the user would lose characters.
	if (prefixLength > 0 && is_high_surrogate(previousText.charCodeAt(prefixLength - 1))) {
		prefixLength -= 1;
	}
	if (suffixLength > 0 && is_low_surrogate(previousText.charCodeAt(previousText.length - suffixLength))) {
		suffixLength -= 1;
	}

	return {
		startOffset: prefixLength,
		endOffset: previousText.length - suffixLength,
		text: nextText.slice(prefixLength, nextText.length - suffixLength),
	};
}

type FileEditorPlainText_ClassNames =
	| "FileEditorPlainText"
	| "FileEditorPlainText-editor"
	| "FileEditorPlainText-refusal";

/**
 * What the editor loaded before it mounted.
 *
 * A collaborative file arrives as a Yjs document, and Save pushes the difference between two
 * documents. A file with collaboration turned off arrives as plain text, and Save replaces the
 * whole text.
 */
type FileEditorPlainText_LoadedContent =
	| {
			kind: "collaborative";
			text: string;
			rootKind: files_YjsRootKind;
			mut_yjsDoc: YDoc;
			yjsSequence: number;
			yjsLastSequenceId: app_convex_Id<"files_yjs_docs_last_sequences">;
	  }
	| {
			kind: "non_collaborative";
			text: string;
			rootKind: files_YjsRootKind;
	  }
	| {
			kind: "private";
			text: string;
			rootKind: files_YjsRootKind;
			pendingUpdate: app_convex_Doc<"files_pending_updates">;
	  };

type FileEditorPlainTextInner_Props = {
	ref?: Ref<Pick<FileEditor_Ref, "getPreviewSnapshot">>;
	isActive: boolean;
	target: files_PendingTarget;
	editable: boolean;
	privateRequiredParents: NonNullable<FileEditor_Props["privateRequiredParents"]>;
	editBlockReason?: "read_only" | "permission" | "in_trash" | null;
	/** The node's document shape, resolved by the snapshot fetch; Save/Sync dispatch on it. */
	rootKind: files_YjsRootKind;
	/**
	 * The Monaco language id derived from the node's content type (`files_monaco_language_id_of_content_type`).
	 */
	monacoLanguageId: string;
	initialData: FileEditorPlainText_LoadedContent;
	topSafeArea?: number;
	presenceStore: files_PresenceStore;
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	serverSequence?: number;
	topStickyFloatingSlot?: React.ReactNode;
	topViewZoneSlot?: React.ReactNode;
	onPreviewSnapshotChange?: () => void;
	onTargetChange?: (target: files_PendingTarget) => void;
};

const FileEditorPlainTextInner = memo(function FileEditorPlainTextInner(props: FileEditorPlainTextInner_Props) {
	const {
		ref,
		isActive,
		initialData,
		target,
		editable,
		privateRequiredParents,
		rootKind,
		monacoLanguageId,
		topSafeArea,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		serverSequence,
		topStickyFloatingSlot,
		topViewZoneSlot,
		onPreviewSnapshotChange,
		onTargetChange,
	} = props;

	const { membershipId, userId } = AppTenantProvider.useContext();
	const { watchReviewRun } = AppActivitiesProvider.useContext();
	const nodeId = target.kind === "saved" ? target.id : null;
	const [recoveryDocumentId] = useState(() => crypto.randomUUID());
	const retainUnsavedText = useFn(
		(text: string, reason: "read_only" | "permission" | "in_trash" | "closed" = "closed") => {
			files_unsaved_text_capture({
				userId,
				membershipId,
				target,
				documentId: recoveryDocumentId,
				rootKind,
				text,
				reason,
			});
		},
	);

	const pushYjsUpdateMutation = useMutation(api.files_nodes.yjs_push_update);

	const editorRef = useRef<monaco_editor.IStandaloneCodeEditor | null>(null);
	const [mountedEditor, setMountedEditor] = useState<monaco_editor.IStandaloneCodeEditor | null>(null);
	const modelRef = useRef<monaco_editor.ITextModel | null>(null);
	// A file with collaboration off has no shared document to sync.
	const baselineYjsDocRef = useRef<YDoc | null>(initialData.kind === "collaborative" ? initialData.mut_yjsDoc : null);
	const yjsLastSequenceIdRef = useRef<app_convex_Id<"files_yjs_docs_last_sequences"> | null>(
		initialData.kind === "collaborative" ? initialData.yjsLastSequenceId : null,
	);
	const baselineMarkdownRef = useRef<string>(initialData.text);
	const saveRequestRef = useRef<{ nodeId: string; text: string; requestId: string } | null>(null);
	// Only this editor's successful upsert can advance the revision used by retries.
	const reviewedRevisionRef = useRef(initialData.kind === "private" ? initialData.pendingUpdate.revision : 0);

	const [commentThreadIds, setCommentThreadIds] = useState<string[]>([]);
	const commentThreadIdsKeyRef = useRef<string>("");
	const qaMonacoCleanupRef = useRef<(() => void) | null>(null);

	const [dirtyCheckState, setDirtyCheckState] = useState<"clean" | "checking" | "dirty">("clean");
	const dirtyCheckTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	const initialYjsSequence = initialData.kind === "collaborative" ? initialData.yjsSequence : 0;
	const [workingYjsDocSequence, setWorkingYjsSequence] = useState(initialYjsSequence);

	const [isSyncing, setIsSyncing] = useState(false);
	const [isSaving, setIsSaving] = useState(false);

	const [byteSize, setByteSize] = useState(() => files_get_utf8_byte_size(initialData.text));

	const isSaveDebouncing = dirtyCheckState === "checking";
	const isSaveDisabled = !editable || isSaving || isSyncing || (target.kind === "saved" && dirtyCheckState !== "dirty");
	const activeServerSequence = serverSequence ?? initialYjsSequence;
	const isSyncDisabled = !editable || isSyncing || isSaving || workingYjsDocSequence === activeServerSequence;
	const hasTopViewZoneSlot = topViewZoneSlot != null && topViewZoneSlot !== false;
	const editorTopPadding = Math.max(16, topSafeArea ?? 0);

	const hoistingContainer = document.getElementById("app_monaco_hoisting_container" satisfies AppElementId);
	// Keep construction-only Monaco options stable because @monaco-editor/react deep-clones
	// option updates and DOM references in these options are cyclic.
	const [editorOptions] = useState(() => {
		return {
			// Screen readers hear which pane this is; the diff editor names its panes separately.
			ariaLabel: "File content editor",
			overflowWidgetsDomNode: hoistingContainer ?? undefined,
			fixedOverflowWidgets: true,
			fontSize: 16,
			lineHeight: 22,
			wordWrap: "on",
			scrollBeyondLastLine: false,
			minimap: { enabled: false },

			// Force the scrollbar to always be visible otherwise the default
			// auto behaviour does not work well with the top view zone.
			scrollbar: { vertical: "visible" },

			padding: { top: 0, bottom: 64 },
		} satisfies NonNullable<EditorProps["options"]>;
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

	const updateDirtyBaseline = (newBaselineMarkdown: string) => {
		baselineMarkdownRef.current = newBaselineMarkdown;
		setByteSize(files_get_utf8_byte_size(newBaselineMarkdown));

		if (dirtyCheckTimeoutRef.current) {
			clearTimeout(dirtyCheckTimeoutRef.current);
			dirtyCheckTimeoutRef.current = undefined;
		}
		setDirtyCheckState("clean");
	};

	/**
	 * Move the baseline to the text the save actually sent, then ask the editor what it holds now.
	 * A save takes a snapshot of the text and then waits for the server. The member can keep typing
	 * during that wait. If we forced "clean" here, those later keystrokes would leave Save disabled
	 * and the member could not save them at all.
	 */
	const updateDirtyBaselineAfterSave = (savedMarkdown: string) => {
		baselineMarkdownRef.current = savedMarkdown;

		if (dirtyCheckTimeoutRef.current) {
			clearTimeout(dirtyCheckTimeoutRef.current);
			dirtyCheckTimeoutRef.current = undefined;
		}

		const currentMarkdown = modelRef.current?.getValue() ?? savedMarkdown;
		setByteSize(files_get_utf8_byte_size(currentMarkdown));
		setDirtyCheckState(currentMarkdown === savedMarkdown ? "clean" : "dirty");
	};

	const scheduleDirtyCheck = () => {
		if (!editorRef.current) return;

		setDirtyCheckState("checking");

		if (dirtyCheckTimeoutRef.current) {
			clearTimeout(dirtyCheckTimeoutRef.current);
		}

		dirtyCheckTimeoutRef.current = setTimeout(() => {
			dirtyCheckTimeoutRef.current = undefined;

			const model = modelRef.current;
			if (!model) {
				const error = should_never_happen("[FileEditorPlainText.scheduleDirtyCheck] Missing `model`", {
					editor: editorRef.current,
					model,
				});
				console.error(error);
				return;
			}

			// This debounce already reads the full value for the dirty check, so measuring the
			// content size here is only the byte count on top.
			const localMarkdown = model.getValue();
			setByteSize(files_get_utf8_byte_size(localMarkdown));

			const isDirty = localMarkdown !== baselineMarkdownRef.current;
			setDirtyCheckState(isDirty ? "dirty" : "clean");
		}, 250);
	};

	const pushChangeToEditor = (newMarkdown: string) => {
		if (!editorRef.current) {
			const error = should_never_happen("[FileEditorPlainText.pushChangeToEditor] Missing `editorRef.current`", {
				editor: editorRef.current,
			});
			console.error(error);
			throw error;
		}

		const model = modelRef.current;

		if (!model) {
			const error = should_never_happen("[FileEditorPlainText.pushChangeToEditor] `model`", {
				editor: editorRef.current,
				model,
			});
			console.error(error);
			throw error;
		}

		const edit = compute_minimal_text_edit(model.getValue(), newMarkdown);
		if (!edit) {
			return;
		}

		// The helper falls back to model-level edits when Monaco is read-only, so a sync or
		// restore that finishes after write permission was removed still updates the model
		// before the flow advances the Yjs baseline and working sequence below.
		files_monaco_execute_edits_with_read_only_fallback({
			editor: editorRef.current,
			model,
			edits: [
				{
					range: monaco_Range.fromPositions(model.getPositionAt(edit.startOffset), model.getPositionAt(edit.endOffset)),
					text: edit.text,
				},
			],
		});
	};

	/**
	 * Keep a copy of the refused text, then put the editor back on the saved text.
	 *
	 * Save sends the editor text against the saved baseline. Without the reset, the next Save after
	 * a Restore or a new grant would send the refused text again together with the new edits. The
	 * collaborative rich text editor does the same: it loads a new Y.Doc when access changes.
	 */
	const dropRefusedText = (reason: "read_only" | "permission" | "in_trash" | "closed") => {
		const currentMarkdown = modelRef.current?.getValue();
		if (currentMarkdown === undefined || currentMarkdown === baselineMarkdownRef.current) {
			return;
		}

		retainUnsavedText(currentMarkdown, reason);
		pushChangeToEditor(baselineMarkdownRef.current);
		updateDirtyBaseline(baselineMarkdownRef.current);
		updateThreadIds(baselineMarkdownRef.current);
	};

	const getCurrentText = useFn(() => {
		return modelRef.current?.getValue() ?? initialData.text;
	});

	const getPreviewSnapshot = useFn<FileEditor_Ref["getPreviewSnapshot"]>(() => {
		const model = modelRef.current;
		if (!editorRef.current || !model) return null;
		const text = model.getValue();
		return {
			text,
			sourceKind: initialData.kind === "private" ? "proposed_changes" : "editor_draft",
			isDirty: text !== baselineMarkdownRef.current,
			membershipId,
			target,
			rootKind,
			yjsLastSequenceId: yjsLastSequenceIdRef.current,
			pendingUpdate: initialData.kind === "private" ? initialData.pendingUpdate : null,
		};
	});

	const handlePreviewSnapshotChange = useFn(() => onPreviewSnapshotChange?.());

	// No `editable` guard here on purpose: this runs only after the backend already committed the
	// restore, so skipping the refresh when permission was removed mid-restore would leave the
	// editor showing stale content. The pre-action gate lives in the snapshots modal.
	const handleApplySnapshotText = useFn(() => {
		if (!nodeId) return;
		// Use an async IIFE because the React compiler has problems with try catch finally blocks
		(async (/* iife */) => {
			// Collaboration off: re-read the committed text after the restore.
			if (initialData.kind === "non_collaborative") {
				const restored = await app_convex.query(app_convex_api.files_nodes_content.get_non_collaborative_file_content, {
					membershipId,
					nodeId,
				});
				if (restored._nay) {
					console.error("[FileEditorPlainText.handleApplySnapshotText] Error while reading the restored content", {
						nay: restored._nay,
					});
					toast.error("Failed to refresh the editor after the restore. Reload the file.");
					return;
				}

				pushChangeToEditor(restored._yay.text);
				updateDirtyBaseline(restored._yay.text);
				updateThreadIds(restored._yay.text);
				return;
			}

			const remoteData = await files_fetch_file_yjs_state_and_text({
				membershipId,
				nodeId,
			});

			if (!remoteData) {
				console.error(
					should_never_happen("[FileEditorPlainText.handleApplySnapshotText] Missing `remoteData`", {
						remoteData,
					}),
				);
				return;
			}

			// Surface the refusal: a silent return would leave the editor showing content
			// the restore already replaced on the server.
			if (remoteData.text._nay) {
				console.error("[FileEditorPlainText.handleApplySnapshotText] Error while fetching remote data", {
					nay: remoteData.text._nay,
				});
				toast.error("Failed to refresh the editor after the restore. Reload the file.");
				return;
			}

			if (remoteData.yjsLastSequenceId !== yjsLastSequenceIdRef.current) {
				toast.error(
					"This file changed while you were editing. Copy your local changes before reloading, then try again.",
				);
				return;
			}

			// Write into the current model instead of building a new one. A new model starts with an
			// empty undo stack, and `setModel` also rebuilds the editor view, which drops the top view
			// zone without re-adding it.
			pushChangeToEditor(remoteData.text._yay);
			updateDirtyBaseline(remoteData.text._yay);
			updateThreadIds(remoteData.text._yay);
			baselineYjsDocRef.current = remoteData.yjsDoc;
			yjsLastSequenceIdRef.current = remoteData.yjsLastSequenceId;
			setWorkingYjsSequence(remoteData.yjsSequence);
		})()
			.catch((err) => {
				console.error("[FileEditorPlainText] Failed to apply snapshot restore", err);
				toast.error(err instanceof Error ? err.message : "Failed to restore snapshot");
			})
			.finally(() => {});
	});

	const handleClickSave = useFn(() => {
		if (!editable) return;

		const editorModel = modelRef.current;
		if (!editorModel) {
			const error = should_never_happen("[FileEditorPlainText.handleClickSave] Missing editorModel", {
				editor: editorRef.current,
				editorModel,
			});
			console.error(error);
			throw error;
		}

		if (isSaving || isSyncing || (target.kind === "saved" && dirtyCheckState !== "dirty")) return;

		setIsSaving(true);

		// Use an async IIFE because the React compiler has problems with try catch finally blocks
		(async (/* iife */) => {
			const localMarkdown = editorModel.getValue();

			// Nothing is persisted until this point, so the cap is enforced here instead of on
			// paste. The content stays in the editor, so the user can trim it and save again.
			const localByteSize = files_get_utf8_byte_size(localMarkdown);
			if (localByteSize > files_MAX_TEXT_CONTENT_BYTES) {
				toast.error(file_editor_get_size_error_message(localByteSize));
				return;
			}
			if (target.kind === "private" && initialData.kind === "private") {
				const saved = await files_save_private_file_pending_text({
					membershipId,
					target,
					pendingUpdateId: initialData.pendingUpdate._id,
					reviewedRevision: reviewedRevisionRef.current,
					requiredParents: privateRequiredParents,
					text: localMarkdown,
					onUpserted: (revision) => {
						reviewedRevisionRef.current = revision;
					},
					watchReviewRun,
				});
				if (saved._nay) {
					toast.error(saved._nay.message);
					return;
				}
				if ("kind" in saved._yay) return;
				updateDirtyBaselineAfterSave(localMarkdown);
				if (saved._yay.target) onTargetChange?.(saved._yay.target);
				return;
			}
			if (!nodeId) return;

			// Collaboration off: no document to diff, so Save replaces the whole text.
			if (initialData.kind === "non_collaborative") {
				if (saveRequestRef.current?.nodeId !== nodeId || saveRequestRef.current.text !== localMarkdown)
					saveRequestRef.current = { nodeId, text: localMarkdown, requestId: crypto.randomUUID() };
				const replaced = await app_convex.action(app_convex_api.files_nodes_content.replace_file_content, {
					membershipId,
					nodeId,
					text: localMarkdown,
					requestId: saveRequestRef.current.requestId,
				});
				if (replaced._nay) {
					if (
						replaced._nay.name === "read_only" ||
						replaced._nay.name === "in_trash" ||
						replaced._nay.message === "Permission denied"
					) {
						dropRefusedText(
							replaced._nay.name === "read_only" || replaced._nay.name === "in_trash"
								? replaced._nay.name
								: "permission",
						);
					}
					if (replaced._nay.name === "save_expired") saveRequestRef.current = null;
					console.error("[FileEditorPlainText.handleClickSave] Error while replacing the file content", {
						nay: replaced._nay,
					});
					toast.error(replaced._nay.message);
					return;
				}

				saveRequestRef.current = null;
				updateDirtyBaselineAfterSave(localMarkdown);
				updateThreadIds(localMarkdown);
				return;
			}

			if (initialData.kind !== "collaborative" || !yjsLastSequenceIdRef.current) {
				throw should_never_happen("[FileEditorPlainText.handleClickSave] Missing collaborative content", {
					nodeId,
				});
			}

			const baselineYjsDoc = baselineYjsDocRef.current;
			if (!baselineYjsDoc) {
				const error = should_never_happen("[FileEditorPlainText.handleClickSave] Missing baselineYjsDoc", {
					nodeId,
				});
				console.error(error);
				throw error;
			}

			const workingYjsDoc = files_yjs_doc_clone({ yjsDoc: baselineYjsDoc });

			const workingYjsDocFromText = files_yjs_doc_update_from_text({
				mut_yjsDoc: workingYjsDoc,
				text: localMarkdown,
				rootKind,
			});
			// Surface the refusal: a silent return would leave Save looking like a no-op
			// while the buffer keeps content that will never persist. The diff module defines its
			// budget message as user-facing, so show it verbatim; other setter refusals keep the
			// generic message.
			if (workingYjsDocFromText._nay) {
				console.error("[FileEditorPlainText.handleClickSave] Error while rebuilding Y.Doc from the buffer", {
					nay: workingYjsDocFromText._nay,
				});
				toast.error(
					workingYjsDocFromText._nay.message === files_text_diff_TOO_LARGE_MESSAGE
						? files_text_diff_TOO_LARGE_MESSAGE
						: "Failed to save: the file content cannot be applied safely",
				);
				return;
			}

			// Diff update from baseline to working.
			const diffUpdate = files_yjs_compute_diff_update_from_yjs_doc({
				yjsDoc: workingYjsDoc,
				yjsBeforeDoc: baselineYjsDoc,
			});

			if (diffUpdate) {
				const result = await pushYjsUpdateMutation({
					membershipId,
					nodeId,
					update: files_u8_to_array_buffer(diffUpdate),
					sessionId: presenceStore.localSessionId,
					expectedYjsLastSequenceId: yjsLastSequenceIdRef.current,
				});

				if (result._nay) {
					if (
						result._nay.name === "read_only" ||
						result._nay.name === "in_trash" ||
						result._nay.message === "Permission denied"
					) {
						dropRefusedText(
							result._nay.name === "read_only" || result._nay.name === "in_trash" ? result._nay.name : "permission",
						);
					}
					toast.error(result._nay.message ?? "Failed to save");
					return;
				}

				// Update baseline yjs doc
				applyUpdate(baselineYjsDoc, diffUpdate);

				// Only update `workingYjsDocSequence` if we're in sync with remote (no concurrent updates).
				// If the returned remote sequence is `workingYjsDocSequence` + 1, we can safely update
				// because it means no other updates happened between our save and the server response.
				// Otherwise, keep `workingYjsDocSequence` unchanged so the user knows he has to sync.
				const pushPayload = result._yay;
				if (
					pushPayload &&
					typeof pushPayload === "object" &&
					"newSequence" in pushPayload &&
					pushPayload.newSequence === workingYjsDocSequence + 1
				) {
					setWorkingYjsSequence(pushPayload.newSequence);
				}
			}

			updateDirtyBaselineAfterSave(localMarkdown);
			updateThreadIds(localMarkdown);
		})()
			.catch((err) => {
				console.error("[FileEditorPlainText.handleClickSave] Save failed", err);
				toast.error(err?.message ?? "Failed to save");
			})
			.finally(() => {
				setIsSaving(false);
			});
	});

	const handleClickSync = useFn(() => {
		if (!nodeId || !editable || isSyncing || isSaving) return;

		setDirtyCheckState("checking");
		clearTimeout(dirtyCheckTimeoutRef.current);
		dirtyCheckTimeoutRef.current = undefined;

		const model = modelRef.current;

		if (!model) {
			console.error(
				should_never_happen("[FileEditorPlainText.handleClickSync] Missing `model`", {
					model,
				}),
			);
			return;
		}

		setIsSyncing(true);

		// Use an async IIFE because the React compiler has problems with try catch finally blocks
		(async (/* iife */) => {
			const localMarkdown = model.getValue();
			const baselineYjsDoc = baselineYjsDocRef.current;
			// Sync merges two Yjs documents. The toolbar hides it when collaboration is off, where
			// there is no second document to merge.
			if (!baselineYjsDoc) {
				const error = should_never_happen("[FileEditorPlainText.handleClickSync] Missing baselineYjsDoc", {
					nodeId,
				});
				console.error(error);
				throw error;
			}

			const workingYjsDoc = files_yjs_doc_clone({ yjsDoc: baselineYjsDoc });
			const workingYjsDocFromText = files_yjs_doc_update_from_text({
				mut_yjsDoc: workingYjsDoc,
				text: localMarkdown,
				rootKind,
			});
			// A setter refusal means the local buffer cannot be represented: tell the user instead
			// of silently aborting the Sync before its fetch. The diff module defines its
			// budget message as user-facing, so show it verbatim; other setter refusals keep the
			// generic message.
			if (workingYjsDocFromText._nay) {
				console.error("[FileEditorPlainText.handleClickSync] Error while rebuilding Y.Doc from the buffer", {
					nay: workingYjsDocFromText._nay,
				});
				toast.error(
					workingYjsDocFromText._nay.message === files_text_diff_TOO_LARGE_MESSAGE
						? files_text_diff_TOO_LARGE_MESSAGE
						: "Failed to sync: the editor content cannot be applied safely",
				);
				return;
			}

			const remoteData = await files_fetch_file_yjs_state_and_text({
				membershipId,
				nodeId,
			});

			if (!remoteData) {
				console.error(
					should_never_happen("[FileEditorPlainText.handleClickSync] Missing `remoteData`", {
						remoteData,
					}),
				);
				return;
			}

			// A remote read refusal means the remote state is unreadable: Sync must visibly not run
			// rather than appear to have run.
			if (remoteData.text._nay) {
				console.error("[FileEditorPlainText.handleClickSync] Error while fetching remote data", {
					nay: remoteData.text._nay,
				});
				toast.error("Failed to sync: the file content cannot be read safely");
				return;
			}

			if (remoteData.yjsLastSequenceId !== yjsLastSequenceIdRef.current) {
				toast.error(
					"This file changed while you were editing. Copy your local changes before reloading, then try again.",
				);
				return;
			}

			// Diff update from working to remote.
			const diffUpdate = files_yjs_compute_diff_update_from_yjs_doc({
				yjsDoc: remoteData.yjsDoc,
				yjsBeforeDoc: workingYjsDoc,
			});

			if (diffUpdate) {
				applyUpdate(workingYjsDoc, diffUpdate);
			}
			const mergedText = files_yjs_doc_get_text({ yjsDoc: workingYjsDoc, rootKind });
			if (mergedText._nay) {
				console.error("[FileEditorPlainText.handleClickSync] Error while getting the merged text", {
					nay: mergedText._nay,
				});
				toast.error("Failed to sync: the merged content cannot be read safely");
				return;
			}

			// Write the merged content into the model the user has been typing in. Only the part that
			// actually changed is rewritten, so everything the user did before the sync stays in the
			// undo stack and one Ctrl+Z undoes the sync alone.
			pushChangeToEditor(mergedText._yay);

			// The server content is the new baseline, even though the editor keeps the merged content.
			baselineYjsDocRef.current = remoteData.yjsDoc;
			yjsLastSequenceIdRef.current = remoteData.yjsLastSequenceId;
			setWorkingYjsSequence(remoteData.yjsSequence);
			updateDirtyBaseline(remoteData.text._yay);
			updateThreadIds(remoteData.text._yay);

			// `updateDirtyBaseline` measured the server content and marked the file clean. The editor
			// shows the merged content instead, so correct both when the merge kept local edits that
			// Save still has to push.
			if (mergedText._yay !== remoteData.text._yay) {
				setByteSize(files_get_utf8_byte_size(mergedText._yay));
				setDirtyCheckState("dirty");
			}
		})()
			.catch((err) => {
				console.error("[FileEditorPlainText.handleClickSync] Sync failed", err);
			})
			.finally(() => {
				setIsSyncing(false);
			});
	});

	const handleOnMount = useFn<EditorProps["onMount"]>((editor) => {
		editorRef.current = editor;
		editor.updateOptions({ readOnly: !editable });
		setMountedEditor(editor);
		// Create the model here, not during render. A model made during render leaks when the user
		// leaves before Monaco mounts. After this point the editor wrapper disposes it on unmount.
		const prevModel = editor.getModel();
		const model = files_monaco_create_editor_model(initialData.text, monacoLanguageId);
		editor.setModel(model);
		prevModel?.dispose();
		modelRef.current = model;
		updateDirtyBaseline(initialData.text);
		updateThreadIds(initialData.text);
		qaMonacoCleanupRef.current?.();
		qaMonacoCleanupRef.current = app_qa_register_monaco_editor("plainText", editor);

		editor.onDidChangeModelContent(() => {
			scheduleDirtyCheck();
			handlePreviewSnapshotChange();
		});
	});

	useImperativeHandle(ref, () => ({ getPreviewSnapshot }), [getPreviewSnapshot]);

	useEffect(() => {
		handlePreviewSnapshotChange();
	}, [mountedEditor, isSaving, isSyncing, workingYjsDocSequence, handlePreviewSnapshotChange]);

	useEffect(() => {
		if (isActive) mountedEditor?.layout();
	}, [isActive, mountedEditor]);

	useEffect(() => {
		if (mountedEditor) {
			return files_monaco_listen_selection_for_ai_chat(mountedEditor, mountedEditor, "plain_text");
		}
	}, [mountedEditor]);

	// The permission query can resolve or change after Monaco mounts. Update the live editor instead
	// of rebuilding its model, which would drop the cursor and undo history.
	useEffect(() => {
		mountedEditor?.updateOptions({ readOnly: !editable || (target.kind === "private" && isSaving) });
	}, [editable, mountedEditor, target.kind, isSaving]);

	/**
	 * Keep a copy before this editor closes.
	 *
	 * Read the model because the debounced dirty
	 * state is up to 250 ms behind and would miss the last words typed.
	 */
	const warnIfUnsavedTextIsDropped = useFn(() => {
		const currentMarkdown = modelRef.current?.getValue();
		if (currentMarkdown === undefined || currentMarkdown === baselineMarkdownRef.current) {
			return;
		}

		retainUnsavedText(currentMarkdown, props.editBlockReason ?? "closed");
	});

	// Capture on unmount before the model is disposed.
	useEffect(() => warnIfUnsavedTextIsDropped, [warnIfUnsavedTextIsDropped]);

	const handleWriteAccessLost = useFn(() => dropRefusedText(props.editBlockReason ?? "closed"));

	// When write access is lost, capture and go back to the saved text. Wait for a Save in flight:
	// if it lands, its text is the saved text and must stay in the editor.
	useEffect(() => {
		if (!editable && !isSaving) handleWriteAccessLost();
	}, [editable, isSaving, handleWriteAccessLost]);

	useEffect(() => {
		return () => {
			clearTimeout(dirtyCheckTimeoutRef.current);
			dirtyCheckTimeoutRef.current = undefined;
			modelRef.current = null;
			qaMonacoCleanupRef.current?.();
			qaMonacoCleanupRef.current = null;
		};
	}, []);

	return (
		<>
			<div className={"FileEditorPlainText" satisfies FileEditorPlainText_ClassNames}>
				<FileEditorPlainTextToolbarActions
					byteSize={byteSize}
					editable={editable}
					isSaveDisabled={isSaveDisabled}
					isSyncDisabled={isSyncDisabled}
					isSaveDebouncing={isSaveDebouncing}
					nodeId={nodeId}
					nonCollaborative={initialData.kind !== "collaborative"}
					sessionId={presenceStore.localSessionId}
					toolbarPortalHost={toolbarPortalHost}
					getCurrentText={getCurrentText}
					onApplySnapshotText={handleApplySnapshotText}
					onClickSave={handleClickSave}
					onClickSync={handleClickSync}
				/>
				<FileEditorPlainTextTopStickyFloatingContainer topStickyFloatingSlot={topStickyFloatingSlot} />
				<div className={"FileEditorPlainText-editor" satisfies FileEditorPlainText_ClassNames}>
					{hoistingContainer && (
						<>
							<Editor
								height="100%"
								language={monacoLanguageId}
								theme={app_monaco_THEME_NAME}
								options={editorOptions}
								onMount={handleOnMount}
							/>
							<FileEditorMonacoTopViewZone editor={mountedEditor} topViewZoneGap={editorTopPadding}>
								{hasTopViewZoneSlot ? topViewZoneSlot : <div aria-hidden={true} />}
							</FileEditorMonacoTopViewZone>
						</>
					)}
				</div>
			</div>
			{target.kind === "saved" &&
				commentsPortalHost &&
				createPortal(
					<FileEditorCommentsSidebar key={target.id} fileNodeId={target.id} threadIds={commentThreadIds} />,
					commentsPortalHost,
				)}
		</>
	);
});

export type FileEditorPlainText_Props = {
	ref?: Ref<Pick<FileEditor_Ref, "getPreviewSnapshot">>;
	isActive?: boolean;
	target: files_PendingTarget;
	editable: boolean;
	privateRequiredParents: NonNullable<FileEditor_Props["privateRequiredParents"]>;
	editBlockReason?: "read_only" | "permission" | "in_trash" | null;
	/**
	 * The Monaco language id derived from the node's content type (`files_monaco_language_id_of_content_type`).
	 */
	monacoLanguageId: string;
	/**
	 * Collaboration is off for this file: it has no Yjs document, so Save replaces the whole text.
	 */
	nonCollaborative: boolean;
	/**
	 * Reload the construction-owned baseline when the server replaces this exact lineage.
	 */
	yjsLastSequenceId?: app_convex_Id<"files_yjs_docs_last_sequences">;
	presenceStore: files_PresenceStore;
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	serverSequence?: number;
	topSafeArea?: number;
	topStickyFloatingSlot?: React.ReactNode;
	topViewZoneSlot?: React.ReactNode;
	onPreviewSnapshotChange?: () => void;
	onTargetChange?: (target: files_PendingTarget) => void;
};

export const FileEditorPlainText = memo(function FileEditorPlainText(props: FileEditorPlainText_Props) {
	const {
		ref,
		isActive = true,
		target,
		editable,
		privateRequiredParents,
		monacoLanguageId,
		nonCollaborative,
		yjsLastSequenceId,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		serverSequence,
		topSafeArea,
		topStickyFloatingSlot,
		topViewZoneSlot,
		onPreviewSnapshotChange,
		onTargetChange,
	} = props;

	const { membershipId } = AppTenantProvider.useContext();

	const fileContentDataPromise = useMemo(() => {
		if (target.kind === "private") {
			return files_fetch_private_file_pending_text({ membershipId, target: { kind: "private", id: target.id } }).then(
				(result): FileEditorPlainText_LoadedContent | null => {
					if (result._nay) {
						console.error("[FileEditorPlainText] Error while reading the proposed text", result._nay);
						return null;
					}
					return { kind: "private", ...result._yay };
				},
			);
		}
		const nodeId = target.id;
		// Wait for the route's exact document token before starting the three-part Yjs read. The
		// route query often resolves one render after the file, and a token-free read cannot be used.
		if (!nonCollaborative && !yjsLastSequenceId) {
			return Promise.resolve(undefined);
		}

		// Collaboration off: there is no Yjs document, so read the committed text.
		if (nonCollaborative) {
			return app_convex
				.query(app_convex_api.files_nodes_content.get_non_collaborative_file_content, { membershipId, nodeId })
				.then((result): FileEditorPlainText_LoadedContent | null => {
					if (result._nay) {
						console.error("[FileEditorPlainText] Error while reading the file content", result._nay);
						return null;
					}

					return {
						kind: "non_collaborative",
						text: result._yay.text,
						rootKind: result._yay.textKind,
					};
				});
		}

		return files_fetch_file_yjs_state_and_text({ membershipId, nodeId }).then(
			(result): FileEditorPlainText_LoadedContent | null => {
				if (!result) {
					return null;
				}
				// The route can move to a new lineage without showing the short mode change between
				// OFF and ON. Use the route token here so this loader cannot keep its old promise.
				if (!yjsLastSequenceId || result.yjsLastSequenceId !== yjsLastSequenceId) {
					return null;
				}
				if (result.text._nay) {
					console.error("[FileEditorPlainText] Error while fetching file content data", result.text._nay);
					return null;
				}

				return {
					kind: "collaborative",
					text: result.text._yay,
					rootKind: result.textKind,
					mut_yjsDoc: result.yjsDoc,
					yjsSequence: result.yjsSequence,
					yjsLastSequenceId: result.yjsLastSequenceId,
				};
			},
		);
	}, [membershipId, target.kind, target.id, nonCollaborative, yjsLastSequenceId]);
	const fileContentData = usePromiseValue(fileContentDataPromise);

	// On a refused or missing read, do not mount the editor over a stand-in document.
	// a fabricated empty baseline is legal in shape, so every later Save would diff the user's
	// typing against emptiness and push it into the real document's log. The refusal state is the
	// only place this corruption can be stopped. A legitimate `_yay: ""` is NOT a refusal — an
	// empty file mounts with its real document and server sequence.
	return fileContentData === undefined ? (
		<FileEditorPlainTextSkeleton />
	) : fileContentData === null ? (
		<div className={"FileEditorPlainText" satisfies FileEditorPlainText_ClassNames}>
			<div role="alert" className={"FileEditorPlainText-refusal" satisfies FileEditorPlainText_ClassNames}>
				This file's content could not be read safely, so the editor stays closed to protect it. Reload the file or
				contact support if this keeps happening.
			</div>
		</div>
	) : (
		<FileEditorPlainTextInner
			ref={ref}
			isActive={isActive}
			key={
				fileContentData.kind === "collaborative"
					? `collaborative:${fileContentData.yjsLastSequenceId}`
					: `${target.kind}:${target.id}`
			}
			target={target}
			privateRequiredParents={privateRequiredParents}
			editable={editable}
			editBlockReason={props.editBlockReason}
			rootKind={fileContentData.rootKind}
			monacoLanguageId={monacoLanguageId}
			initialData={fileContentData}
			topSafeArea={topSafeArea}
			presenceStore={presenceStore}
			commentsPortalHost={commentsPortalHost}
			toolbarPortalHost={toolbarPortalHost}
			serverSequence={serverSequence}
			topStickyFloatingSlot={topStickyFloatingSlot}
			topViewZoneSlot={topViewZoneSlot}
			onPreviewSnapshotChange={onPreviewSnapshotChange}
			onTargetChange={onTargetChange}
		/>
	);
});
// #endregion root

// #region tests
// The NODE_ENV check comes first so client builds erase this block; `import.meta.vitest` is
// only defined when vitest runs this file.
if (process.env.NODE_ENV === "test" && import.meta.vitest) {
	const { describe, expect, test } = import.meta.vitest;

	describe("compute_minimal_text_edit", () => {
		test("returns null when nothing changed", () => {
			expect(compute_minimal_text_edit("same text", "same text")).toBe(null);
		});

		test("replaces only the part between the shared start and the shared end", () => {
			expect(compute_minimal_text_edit("hello brave world", "hello cruel world")).toEqual({
				startOffset: 6,
				endOffset: 11,
				text: "cruel",
			});
		});

		test("reports an inserted line as an empty range", () => {
			// The shared start runs past the line break into `line t`, so the range is tighter than
			// the whole inserted line. Monaco only needs the replacement to rebuild the same text.
			expect(compute_minimal_text_edit("line one\nline three", "line one\nline two\nline three")).toEqual({
				startOffset: 15,
				endOffset: 15,
				text: "wo\nline t",
			});
		});

		test("reports a deleted line as empty replacement text", () => {
			expect(compute_minimal_text_edit("line one\nline two\nline three", "line one\nline three")).toEqual({
				startOffset: 15,
				endOffset: 24,
				text: "",
			});
		});

		test("keeps the range valid when the shared start and the shared end overlap", () => {
			// Both texts repeat `a`, so a naive shared-end scan would run past the shared start and
			// produce an inverted range.
			expect(compute_minimal_text_edit("aaa", "aaaaa")).toEqual({
				startOffset: 3,
				endOffset: 3,
				text: "aa",
			});
		});

		test("replaces everything when the two versions share nothing", () => {
			expect(compute_minimal_text_edit("old", "new")).toEqual({
				startOffset: 0,
				endOffset: 3,
				text: "new",
			});
		});

		test("handles an empty starting document", () => {
			expect(compute_minimal_text_edit("", "first line")).toEqual({
				startOffset: 0,
				endOffset: 0,
				text: "first line",
			});
		});

		test("never cuts an emoji in half", () => {
			// Both emoji start with the same code unit, so an unguarded scan would put the range
			// boundary between the two halves of one character.
			expect(compute_minimal_text_edit("😀😁\n", "😁\n")).toEqual({
				startOffset: 0,
				endOffset: 4,
				text: "😁",
			});
			expect(compute_minimal_text_edit("😀", "😁")).toEqual({
				startOffset: 0,
				endOffset: 2,
				text: "😁",
			});
		});

		test("applying the edit rebuilds the next version", () => {
			const cases: [string, string][] = [
				["# Welcome\nold body", "# Welcome\nnew body"],
				["one\ntwo\nthree", "one\nthree"],
				["one\nthree", "one\ntwo\nthree"],
				["aaa", "aaaaa"],
				["😀😁\n", "😁\n"],
				["😀", "😁"],
				["", "anything"],
				["anything", ""],
			];

			for (const [previousText, nextText] of cases) {
				const edit = compute_minimal_text_edit(previousText, nextText);
				const applied = edit
					? previousText.slice(0, edit.startOffset) + edit.text + previousText.slice(edit.endOffset)
					: previousText;
				expect(applied).toBe(nextText);
			}
		});
	});
}
// #endregion tests

import "./file-editor-rich-text.css";
import { memo, useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import {
	EditorContent,
	EditorRoot,
	type EditorContentProps,
	ImageResizer,
	handleCommandNavigation,
	EditorBubble,
} from "novel";
import { Editor, useEditorState } from "@tiptap/react";
import { isTextSelection } from "@tiptap/core";
import { toast } from "sonner";
import { useFileEditorRichTextExtension } from "@/lib/file-editor-rich-text-extension.ts";
import type { YjsSyncStatus } from "@liveblocks/core";
import { EditorState, Plugin, PluginKey } from "@tiptap/pm/state";
import { defaultExtensions, nonCollaborativeExtensions } from "./extensions.ts";
import { FileEditorRichTextToolsColorSelector } from "./file-editor-rich-text-tools-color-selector.tsx";
import { FileEditorRichTextToolsLinkSetter } from "./file-editor-rich-text-tools-link-setter.tsx";
import { FileEditorRichTextToolsNodeSelector } from "./file-editor-rich-text-tools-node-selector.tsx";
import { FileEditorRichTextToolsMathToggle } from "./file-editor-rich-text-tools-math-toggle.tsx";
import { FileEditorRichTextToolsTextStyles } from "./file-editor-rich-text-tools-text-styles.tsx";
import { FileEditorRichTextToolsSlashCommand } from "./file-editor-rich-text-tools-slash-command.tsx";
import { FileEditorRichTextToolsTable } from "./file-editor-rich-text-tools-table.tsx";
import { FileEditorRichTextToolsHistoryButtons } from "./file-editor-rich-text-tools-history-buttons.tsx";
import { MySeparator } from "@/components/my-separator.tsx";
import {
	file_editor_rich_text_handle_media_drop,
	file_editor_rich_text_handle_media_paste,
	file_editor_rich_text_upload_media_files,
} from "./file-editor-rich-text-media-upload.ts";
import {
	FileEditorRichTextMediaEmbedPicker,
	file_editor_rich_text_MediaInsertExtension,
} from "./file-editor-rich-text-media-insert.tsx";
import { FileEditorRichTextAnchoredComments } from "./file-editor-rich-text-comments.tsx";
import { FileEditorCommentsSidebar } from "../file-editor-comments-sidebar.tsx";
import { FileEditorSnapshotsModal } from "../file-editor-snapshots-modal.tsx";
import { AI_NAME } from "./constants.ts";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { files_unsaved_text_capture } from "@/lib/files-unsaved-text.ts";
import { AppActivitiesProvider } from "@/lib/app-activities-context.tsx";
import { check_element_is_in_allowed_areas, cn } from "@/lib/utils.ts";
import type { AppClassName, AppElementId } from "@/lib/dom-utils.ts";
import { app_fetch_ai_docs_contextual_prompt } from "@/lib/fetch.ts";
import { MyBadge } from "@/components/my-badge.tsx";
import { app_convex, app_convex_api } from "@/lib/app-convex-client.ts";
import type { app_convex_Doc, app_convex_Id, app_convex_FunctionReturnType } from "@/lib/app-convex-client.ts";
import {
	files_MAX_TEXT_CONTENT_BYTES,
	files_PresenceStore,
	files_YJS_DOC_KEYS,
	files_get_utf8_byte_size,
	files_fetch_private_file_pending_text,
	files_save_private_file_pending_text,
	type files_PendingTarget,
} from "@/lib/files.ts";
import { files_tiptap_markdown_to_json } from "../../../../../shared/files-tiptap.ts";
import { file_quotes_schema } from "../../../../../shared/file-quotes.ts";
import { ai_chat_ui_context_clear_selection, ai_chat_ui_context_set_selection } from "@/lib/ai-chat-ui-context.ts";
import { usePromiseValue } from "@/lib/async.ts";
import { MySpinner } from "@/components/my-spinner.tsx";
import {
	file_editor_SIZE_MEASURE_CHARS,
	file_editor_get_size_badge_text,
	file_editor_get_size_error_message,
	file_editor_get_size_status_message,
} from "@/lib/file-editor.ts";
import { file_editor_rich_text_SizeLimitExtension } from "@/lib/file-editor-rich-text-size-limit-extension.ts";
import { file_editor_rich_text_MediaExtension } from "./file-editor-rich-text-media-extension.ts";
import { MyButton, MyButtonIcon, type MyButton_Props } from "@/components/my-button.tsx";
import { MyFloatingSurface } from "@/components/my-floating-surface.tsx";
import type { MyPopoverContent_ClassNames } from "@/components/my-popover.tsx";
import type { MySelectPopover_ClassNames } from "@/components/my-select.tsx";
import { FileEditorRichTextToolsInlineAi } from "./file-editor-rich-text-tools-inline-ai.tsx";
import {
	FileEditorRichTextToolsComment,
	type FileEditorRichTextToolsComment_Props,
} from "./file-editor-rich-text-tools-comment.tsx";
import { Save, Sparkles } from "lucide-react";
import { FileEditorRichTextDragHandle } from "./file-editor-rich-text-drag-handle.tsx";
import type { EditorBubbleProps } from "../../../../../vendor/novel/packages/headless/src/components/editor-bubble.tsx";
import type { FileEditor_Props } from "../file-editor.tsx";
import { bubbleMenuReevaluateVisibility } from "../../../../../vendor/tiptap/packages/extension-bubble-menu/src/index.ts";
import { useDebounce, useFn, useRenderPromise, useStateRef } from "../../../../hooks/utils-hooks.ts";
import { useQueries, useQuery } from "convex/react";
import { useFilesYjs } from "@/hooks/files-hooks.ts";
import type { files_yjs_EditBlockReason, files_yjs_PushRefusalReason } from "@/lib/files-yjs-provider.ts";
import { files_get_thread_ids_from_editor_state } from "../../../../../shared/files-tiptap-comments.ts";
import { global_custom_event_dispatch, global_event_listen_all } from "../../../../lib/global-event.tsx";
import { FileEditorRichTextSkeleton } from "./file-editor-rich-text-skeleton.tsx";

type SyncStatus = YjsSyncStatus;

// #region toolbar
type FileEditorRichTextToolbarActions_ClassNames =
	| "FileEditorRichTextToolbarActions"
	| "FileEditorRichTextToolbarActions-status-badge"
	| "FileEditorRichTextToolbarActions-word-count-badge"
	| "FileEditorRichTextToolbarActions-word-count-badge-hidden"
	| "FileEditorRichTextToolbarActions-size-badge";

/**
 * Shared between the toolbar, which measures the content size, and the editor plugin that
 * rejects growth once the content is over the cap. A ref keeps the measurement out of the
 * editor's render path.
 */
type FileEditorRichTextSizeRef = { current: { isOverCap: boolean } };

type FileEditorRichTextToolbarActions_Props = {
	editor: Editor;
	nodeId: app_convex_Id<"files_nodes">;
	editable: boolean;
	sessionId: string;
	sizeRef: FileEditorRichTextSizeRef;
	syncChanged: boolean;
	syncStatus: SyncStatus;
	toolbarPortalHost: HTMLElement;
};

type FileEditorRichTextToolbarTools_Props = {
	editor: Editor;
	editable: boolean;
};

const FileEditorRichTextToolbarTools = memo(function FileEditorRichTextToolbarTools(
	props: FileEditorRichTextToolbarTools_Props,
) {
	const { editor, editable } = props;

	if (!editable) {
		return null;
	}

	return (
		<>
			<FileEditorRichTextToolsHistoryButtons editor={editor} />
			<MySeparator orientation="vertical" />
			<FileEditorRichTextToolsNodeSelector editor={editor} setDecorationHighlightOnOpen={true} />
			<MySeparator orientation="vertical" />
			<FileEditorRichTextToolsLinkSetter editor={editor} setDecorationHighlightOnOpen={true} />
			<MySeparator orientation="vertical" />
			<FileEditorRichTextToolsMathToggle editor={editor} />
			<MySeparator orientation="vertical" />
			<FileEditorRichTextToolsTextStyles editor={editor} />
			<MySeparator orientation="vertical" />
			<FileEditorRichTextToolsColorSelector editor={editor} setDecorationHighlightOnOpen={true} />
			<MySeparator orientation="vertical" />
			<FileEditorRichTextToolsTable editor={editor} />
			<MySeparator orientation="vertical" />
		</>
	);
});

type FileEditorRichTextToolbarStatus_Props = {
	editor: Editor;
	editable: boolean;
	getCurrentText: () => string;
	nodeId: app_convex_Id<"files_nodes">;
	sessionId: string;
	sizeRef: FileEditorRichTextSizeRef;
	syncChanged: boolean;
	syncStatus: SyncStatus;
};

const FileEditorRichTextToolbarStatus = memo(function FileEditorRichTextToolbarStatus(
	props: FileEditorRichTextToolbarStatus_Props,
) {
	const { editor, editable, getCurrentText, nodeId, sessionId, sizeRef, syncChanged, syncStatus } = props;

	const wordsCount = useEditorState({
		editor,
		selector: ({ editor: currentEditor }) => currentEditor.storage.characterCount.words(),
	});

	// The character count is a cheap lower bound on the Markdown byte size, so serializing the
	// whole document only starts once it is big enough to get near the cap. Serializing a document
	// that big is expensive, so it is debounced and runs when typing pauses, not on every keystroke.
	const charactersCount = useEditorState({
		editor,
		selector: ({ editor: currentEditor }) => currentEditor.storage.characterCount.characters() as number,
	});
	const isWorthMeasuring = charactersCount >= file_editor_SIZE_MEASURE_CHARS;
	const debouncedCharactersCount = useDebounce(charactersCount, 500);

	const [byteSize, setByteSize] = useState<number | null>(null);

	useEffect(() => {
		if (!isWorthMeasuring) {
			setByteSize(null);
			sizeRef.current.isOverCap = false;
			return;
		}

		const nextByteSize = files_get_utf8_byte_size(getCurrentText());
		setByteSize(nextByteSize);
		sizeRef.current.isOverCap = nextByteSize > files_MAX_TEXT_CONTENT_BYTES;
		// `getCurrentText` is a `useFn` wrapper: stable identity, always calling the latest
		// closure. It stays out of the deps because it says nothing about when to re-measure —
		// the debounced character count is what decides that.
	}, [debouncedCharactersCount, isWorthMeasuring, sizeRef]);

	const sizeBadge = file_editor_get_size_badge_text(byteSize);

	return (
		<>
			<MyBadge
				variant="secondary"
				className={cn(
					"FileEditorRichTextToolbarActions-status-badge" satisfies FileEditorRichTextToolbarActions_ClassNames,
				)}
			>
				{/*
					If syncChanged it's false then force to show "Saved" because when the
					editor is mounted the liveblocks syncStatus is stuck to "synchronizing"
					*/}
				{syncStatus === "synchronizing" && syncChanged ? "Unsaved" : "Saved"}
			</MyBadge>
			<MyBadge
				variant="secondary"
				className={cn(
					wordsCount
						? ("FileEditorRichTextToolbarActions-word-count-badge" satisfies FileEditorRichTextToolbarActions_ClassNames)
						: ("FileEditorRichTextToolbarActions-word-count-badge-hidden" satisfies FileEditorRichTextToolbarActions_ClassNames),
				)}
			>
				{wordsCount} Words
			</MyBadge>
			{sizeBadge && (
				<MyBadge
					variant={sizeBadge.isOverCap ? "destructive" : "secondary"}
					className={cn(
						"FileEditorRichTextToolbarActions-size-badge" satisfies FileEditorRichTextToolbarActions_ClassNames,
					)}
				>
					{sizeBadge.label}
				</MyBadge>
			)}
			{/*
				The badge is silent, and over the cap the editor stops accepting input, so without
				this a screen reader user just sees the keyboard stop working.
				*/}
			<span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
				{file_editor_get_size_status_message({ byteSize, blocks: "editing" })}
			</span>
			<FileEditorSnapshotsModal
				nodeId={nodeId}
				sessionId={sessionId}
				editable={editable}
				getCurrentText={getCurrentText}
			/>
		</>
	);
});

const FileEditorRichTextToolbarActions = memo(function FileEditorRichTextToolbarActions(
	props: FileEditorRichTextToolbarActions_Props,
) {
	const { editor, nodeId, editable, sessionId, sizeRef, syncChanged, syncStatus, toolbarPortalHost } = props;

	const getCurrentText = useFn(() => serialize_editor_markdown(editor));

	return createPortal(
		<div
			role="group"
			aria-label="Rich text editor actions"
			className={cn("FileEditorRichTextToolbarActions" satisfies FileEditorRichTextToolbarActions_ClassNames)}
		>
			<FileEditorRichTextToolbarTools editor={editor} editable={editable} />
			<FileEditorRichTextToolbarStatus
				editor={editor}
				editable={editable}
				getCurrentText={getCurrentText}
				nodeId={nodeId}
				sessionId={sessionId}
				sizeRef={sizeRef}
				syncChanged={syncChanged}
				syncStatus={syncStatus}
			/>
		</div>,
		toolbarPortalHost,
	);
});
// #endregion toolbar

// #region top sticky floating container
type FileEditorRichTextTopStickyFloatingContainer_ClassNames = "FileEditorRichTextTopStickyFloatingContainer";

type FileEditorRichTextTopStickyFloatingContainer_Props = {
	topStickyFloatingSlot: React.ReactNode;
};

const FileEditorRichTextTopStickyFloatingContainer = memo(function FileEditorRichTextTopStickyFloatingContainer(
	props: FileEditorRichTextTopStickyFloatingContainer_Props,
) {
	const { topStickyFloatingSlot } = props;

	return (
		<div
			className={cn(
				"FileEditorRichTextTopStickyFloatingContainer" satisfies FileEditorRichTextTopStickyFloatingContainer_ClassNames,
			)}
		>
			{topStickyFloatingSlot}
		</div>
	);
});
// #endregion top sticky floating container

// #region bubble content actions
type FileEditorRichTextBubbleContentActions_ClassNames =
	| "FileEditorRichTextBubbleContentActions"
	| "FileEditorRichTextBubbleContentActions-button"
	| "FileEditorRichTextBubbleContentActions-icon";

type FileEditorRichTextBubbleContentActions_Props = {
	editor: Editor;
	editable: boolean;
	nodeId: app_convex_Id<"files_nodes"> | null;
	/**
	 * See `FileEditorRichTextToolsComment_Props`; the bubble threads this straight down.
	 */
	commentCommit: FileEditorRichTextToolsComment_Props["commentCommit"];
	/**
	 * `null` hides the Ask AI action: the inline AI extension runs on Yjs.
	 */
	onClickAi: MyButton_Props["onClick"] | null;
};

const FileEditorRichTextBubbleContentActions = memo(function FileEditorRichTextBubbleContentActions(
	props: FileEditorRichTextBubbleContentActions_Props,
) {
	const { editor, editable, nodeId, commentCommit, onClickAi } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const file = useQuery(
		app_convex_api.files_tree.get_file_node_for_membership,
		nodeId ? { membershipId, fileNodeId: nodeId } : "skip",
	);
	const quote = (target: "agent" | "comments") => {
		const { from, to } = editor.state.selection;
		const selected = file_quotes_schema.safeParse({
			fileNodeId: nodeId,
			text: editor.state.doc.textBetween(from, to, "\n"),
		});
		if (!selected.success) {
			toast.error("Select at most 4,096 bytes of text");
			return;
		}
		global_custom_event_dispatch("files::quote_selection", { membershipId, target, quote: selected.data });
	};

	const handleActionMouseDown = useFn<MyButton_Props["onMouseDown"]>((event) => {
		// Keep the editor selection alive while the bubble action handles the click.
		event.preventDefault();
	});

	const handleActionPointerDown = useFn<MyButton_Props["onPointerDown"]>((event) => {
		// Keep the editor selection alive while the bubble action handles the click.
		event.preventDefault();
	});

	return (
		<div
			className={cn(
				"FileEditorRichTextBubbleContentActions" satisfies FileEditorRichTextBubbleContentActions_ClassNames,
			)}
		>
			{editable && onClickAi != null && (
				<MyButton
					variant="floating"
					className={cn(
						"FileEditorRichTextBubbleContentActions-button" satisfies FileEditorRichTextBubbleContentActions_ClassNames,
					)}
					onPointerDown={handleActionPointerDown}
					onMouseDown={handleActionMouseDown}
					onClick={onClickAi}
				>
					<MyButtonIcon
						className={cn(
							"FileEditorRichTextBubbleContentActions-icon" satisfies FileEditorRichTextBubbleContentActions_ClassNames,
						)}
					>
						<Sparkles />
					</MyButtonIcon>
					Ask AI
				</MyButton>
			)}
			{editable && (
				<>
					<FileEditorRichTextToolsNodeSelector editor={editor} buttonVariant="floating" />
					<FileEditorRichTextToolsLinkSetter editor={editor} buttonVariant="floating" />
					<FileEditorRichTextToolsMathToggle editor={editor} buttonVariant="floating" />
					<FileEditorRichTextToolsTextStyles editor={editor} buttonVariant="floating" />
					<FileEditorRichTextToolsColorSelector editor={editor} buttonVariant="floating" />
				</>
			)}
			{editable && nodeId && (
				<FileEditorRichTextToolsComment
					editor={editor}
					fileNodeId={nodeId}
					commentCommit={commentCommit}
					buttonVariant="floating"
				/>
			)}
			{nodeId && file?.archiveOperationId === null && (
				<>
					<MyButton
						variant="floating"
						onPointerDown={handleActionPointerDown}
						onMouseDown={handleActionMouseDown}
						onClick={() => quote("agent")}
					>
						Quote in Agent
					</MyButton>
					{file.writeBlockedReason !== "permission" && (
						<MyButton
							variant="floating"
							onPointerDown={handleActionPointerDown}
							onMouseDown={handleActionMouseDown}
							onClick={() => quote("comments")}
						>
							Quote in Comments
						</MyButton>
					)}
				</>
			)}
		</div>
	);
});
// #endregion bubble content actions

// #region bubble content
type FileEditorRichTextBubbleContent_ClassNames = "FileEditorRichTextBubbleContent";

type FileEditorRichTextBubbleContent_Props = {
	editor: Editor;
	editable: boolean;
	nodeId: app_convex_Id<"files_nodes"> | null;
	/**
	 * See `FileEditorRichTextToolsComment_Props`; the bubble threads this straight down.
	 */
	commentCommit: FileEditorRichTextToolsComment_Props["commentCommit"];
	openAi: boolean;
	portalElement: HTMLElement | null;
	onPortalRef: (inst: HTMLDivElement | null) => void;
	onClickAi: MyButton_Props["onClick"] | null;
	onDiscardAi: () => void;
};

const FileEditorRichTextBubbleContent = memo(function FileEditorRichTextBubbleContent(
	props: FileEditorRichTextBubbleContent_Props,
) {
	const { editor, editable, nodeId, commentCommit, openAi, portalElement, onPortalRef, onClickAi, onDiscardAi } = props;

	return (
		<MyFloatingSurface
			ref={onPortalRef}
			className={cn("FileEditorRichTextBubbleContent" satisfies FileEditorRichTextBubbleContent_ClassNames)}
		>
			{openAi && <FileEditorRichTextToolsInlineAi editor={editor} onDiscard={onDiscardAi} />}
			{!openAi && portalElement ? (
				<FileEditorRichTextBubbleContentActions
					editor={editor}
					editable={editable}
					nodeId={nodeId}
					commentCommit={commentCommit}
					onClickAi={onClickAi}
				/>
			) : null}
		</MyFloatingSurface>
	);
});
// #endregion bubble content

// #region bubble

// Derived from Liveblocks:
// liveblocks\examples\nextjs-tiptap-novel\src\components\editor\generative\generative-menu-switch.tsx

type FileEditorRichTextBubble_ClassNames = "FileEditorRichTextBubble" | "FileEditorRichTextBubble-rendered";

type FileEditorRichTextBubble_Props = {
	editor: Editor;
	editable: boolean;
	nodeId: app_convex_Id<"files_nodes"> | null;
	/**
	 * See `FileEditorRichTextToolsComment_Props`; the bubble threads this straight down.
	 */
	commentCommit: FileEditorRichTextToolsComment_Props["commentCommit"];
	/**
	 * Ask AI runs on the Yjs-backed inline AI extension, so the non-collaborative editor hides it.
	 */
	showAiAction: boolean;
};

/**
 * Bubble menu visibility rules (TipTap/Novel + local overrides).
 *
 * The bubble is configured to hide when:
 * - The user interacts outside the editor/bubble (global `pointerdown`)
 * - The current selection is collapsed / empty (TipTap/Novel `shouldShow`)
 * - The user presses Escape while no bubble popover is open (Escape handlers hide the bubble)
 * - A primary pointer selection gesture is still active on the editor (after `pointerdown` on the
 *   editor surface until `pointerup` / `pointercancel`, or until `window` `blur` clears the gate)
 *
 * It prevents the default behavior from closing when:
 * - Focus moves inside the bubble itself (TipTap `isChildOfMenu`)
 * - The user interacts with the link or comment popover (they have no portal and sit inside the bubble surface)
 * - The user presses Escape to close a popover in the bubble (popover closes, bubble stays visible)
 */
const FileEditorRichTextBubble = memo(function FileEditorRichTextBubble(props: FileEditorRichTextBubble_Props) {
	const { editor, editable, nodeId, commentCommit, showAiAction } = props;

	const bubbleSurfaceRef = useRef<HTMLDivElement>(null);
	const isShownRef = useRef(false);
	/**
	 * Keep this true until the current editor pointer gesture ends.
	 */
	const isPointerSelectingRef = useRef(false);

	const [portalElement, setPortalElement] = useState<HTMLElement | null>(null);
	/**
	 * A ref because the bubble listeners are registered once on mount and would
	 * otherwise keep reading the value captured on the first render.
	 */
	const [renderedRef, setRendered, rendered] = useStateRef(true);

	const [openAi, setOpenAi] = useState(false);

	const renderPromise = useRenderPromise();

	/**
	 * The container for the tiptap hoisted elements.
	 * Used by the bubble to allow it to close when clicking on
	 * focusable elements in the file because it checks for the parent
	 * element to contain the focus relatedTarget and if the bubble
	 * is hoisted in the body, the body will always contain the focus relatedTarget
	 * preventing the bubble from closing.
	 */
	const hoistingContainer = document.getElementById("app_tiptap_hoisting_container" satisfies AppElementId);

	const updateBubbleMenuPosition = useFn(() => {
		editor.view.dispatch(editor.state.tr.setMeta("bubbleMenu", "updatePosition"));
	});

	const shouldShow = useFn<NonNullable<EditorBubbleProps["shouldShow"]>>((params) => {
		// A disabled submit button can lose focus while its popover saves.
		if (
			bubbleSurfaceRef.current?.querySelector(
				`.${"MyPopoverContent" satisfies MyPopoverContent_ClassNames}[data-open], .${"MySelectPopover" satisfies MySelectPopover_ClassNames}[data-open]`,
			)
		) {
			return true;
		}

		// Close the bubble if nothing is focused.
		if (editable && document.activeElement === document.body) {
			return false;
		}

		// Leverage the fact that shouldShow is called only when the selection
		// changes in the editor (and when the bubble menui plugin is registered)
		// so if the focus moves into an element that
		// is "allowed" and should not cause the bubble to close, we keep it open.
		// Here we keep it open if the focus goes into an hoisted element or inside
		// the bubble itself.
		// We should not check if the focus is in the editor otherwise we end-up
		// showing the bubble everytime the selection is in the editor.
		if (
			check_element_is_in_allowed_areas(document.activeElement, {
				allowedAreas: [bubbleSurfaceRef.current],
				restrictionScope: document.getElementById("root" satisfies AppElementId),
			})
		) {
			return true;
		}

		// Keep the bubble hidden until pointerup ends the gesture.
		if (isPointerSelectingRef.current) {
			return false;
		}

		if (!editable) {
			const selection = params.state.selection;
			const selectedNode = document.getSelection()?.anchorNode;
			return (
				(params.view.hasFocus() ||
					(selectedNode !== null && selectedNode !== undefined && params.view.dom.contains(selectedNode))) &&
				isTextSelection(selection) &&
				!selection.empty &&
				!!params.state.doc.textBetween(params.from, params.to).trim()
			);
		}
		const novelResult = EditorBubble.novelShouldShowImpl(params);

		return novelResult;
	});

	const handleHide = useFn<NonNullable<EditorBubbleProps["options"]>["onHide"]>(() => {
		isShownRef.current = false;

		// Reset rendered state so it's already `true` on show
		setRendered(true);

		setOpenAi(false);

		FileEditorRichText.clearDecorationHighlightProperly(editor);
	});

	const handleShow = useFn<NonNullable<EditorBubbleProps["options"]>["onShow"]>(() => {
		isShownRef.current = true;

		editor.commands.setDecorationHighlight();
	});

	/**
	 * The link and comment popovers and the block format and color selects have no portal, so they sit
	 * inside the bubble surface. While one is open, it owns Escape and the bubble must stay. The layer's
	 * Escape can run before or after the bubble listeners (both listen on `window`), so check both signs:
	 * a layer already used the press, or a popover or a select list in the bubble is still open.
	 */
	const isEscapeForBubblePopover = (event: KeyboardEvent) =>
		event.defaultPrevented ||
		!!bubbleSurfaceRef.current?.querySelector(
			`.${"MyPopoverContent" satisfies MyPopoverContent_ClassNames}[data-open], .${"MySelectPopover" satisfies MySelectPopover_ClassNames}[data-open]`,
		);

	const handleClickAi = useFn<MyButton_Props["onClick"]>(() => {
		setOpenAi(true);

		// Recalculate the bubble menu position after the AI component is rendered
		renderPromise
			.wait()
			.then(() => {
				updateBubbleMenuPosition();
			})
			.catch((error) => {
				console.error("[FileEditorRichText.handleClickAi] Error updating bubble menu position", { error });
			});
	});

	const handleDiscardAi = useFn(() => {
		setOpenAi(false);
	});

	const handlePortalElementRef = useFn((inst: HTMLDivElement | null) => {
		setPortalElement(inst);
	});

	// Set up bubble-menu listeners on mount.
	useEffect(() => {
		// Mount once to avoid duplicate TipTap plugin setup.
		const mountTask = () => {
			const rootElement = document.getElementById("root" satisfies AppElementId);

			// Register Escape handling for the editor bubble.
			const bubbleEscPluginKey = new PluginKey("FileEditorRichTextBubble_escape_key_handler");
			// Pass the key to the plugin. The cleanup below removes the plugin by this key, and a
			// plugin without it stays in the editor after each unmount.
			const plugin = new Plugin({
				key: bubbleEscPluginKey,
				props: {
					handleKeyDown: (_view, event) => {
						if (event.key !== "Escape") {
							return false;
						}

						setRendered(false);
						editor.commands.focus();

						return true;
					},
				},
			});

			editor.registerPlugin(plugin);

			// Reapply the highlight when the bubble is shown.
			const handleSelectionUpdate = () => {
				// Skip while a pointer gesture is in flight. `isShownRef` stays true until the
				// bubble actually hides, so without this a double-click made while the bubble is
				// open re-decorates from inside ProseMirror's mousedown handling, mutating the DOM
				// under a live native selection. It buys nothing: the decoration only paints when
				// the editor is not focused, and `handleShow` reapplies it once the gesture ends.
				if (isPointerSelectingRef.current) {
					return;
				}

				if (
					isShownRef.current &&
					renderedRef.current &&
					!editor.state.selection.empty &&
					editor.state.selection.from !== editor.state.selection.to
				) {
					editor.chain().clearDecorationHighlight().setDecorationHighlight().run();
				}
			};
			editor.on("selectionUpdate", handleSelectionUpdate);

			// Clear the pointer gate on lift, cancel, or blur.
			const clearPointerSelectingEndListeners = global_event_listen_all({
				events: ["pointerup", "pointercancel", "blur"],
				handler: () => {
					const wasSelecting = isPointerSelectingRef.current;
					isPointerSelectingRef.current = false;

					// Re-check bubble visibility on pointerup so it can show after the gesture ends.
					if (wasSelecting) {
						bubbleMenuReevaluateVisibility(editor);
					}
				},
			});

			// Track editor pointer gestures.
			const clearEventListeners = global_event_listen_all({
				events: ["keydown", "pointerdown"],
				handler: (event) => {
					if (
						event.type === "pointerdown" &&
						event instanceof PointerEvent &&
						event.isPrimary &&
						(event.pointerType !== "mouse" || event.button === 0)
					) {
						const target = event.target;
						if (
							target instanceof Node &&
							editor.view.dom.contains(target) &&
							!bubbleSurfaceRef.current?.contains(target)
						) {
							isPointerSelectingRef.current = true;
						}
					}

					// Dismiss only while the bubble is visible.
					if (!isShownRef.current) {
						return;
					}

					const targetIsInManagedAreas = check_element_is_in_allowed_areas(event.target as HTMLElement, {
						allowedAreas: [bubbleSurfaceRef.current, editor.view.dom],
						restrictionScope: rootElement,
					});

					const activeElementIsInManagedAreasOnPointerDown =
						event instanceof PointerEvent
							? check_element_is_in_allowed_areas(document.activeElement, {
									allowedAreas: [bubbleSurfaceRef.current, editor.view.dom],
									restrictionScope: rootElement,
								})
							: undefined;

					const focusMovingOutOfManagedAreasOnPointerDown =
						event instanceof PointerEvent
							? activeElementIsInManagedAreasOnPointerDown === true && targetIsInManagedAreas === false
							: undefined;

					if (
						(event instanceof KeyboardEvent &&
							event.key === "Escape" &&
							targetIsInManagedAreas &&
							!isEscapeForBubblePopover(event)) ||
						(event instanceof PointerEvent && focusMovingOutOfManagedAreasOnPointerDown === true)
					) {
						setRendered(false);
						FileEditorRichText.clearDecorationHighlightProperly(editor);

						if (event instanceof KeyboardEvent) {
							event.preventDefault();
							// Escape on a bubble button hides the button that has the focus. Put the caret back in
							// the text, or the focus falls to the page body.
							editor.commands.focus();
						}
					}
				},
				options: { capture: true },
			});

			return () => {
				clearPointerSelectingEndListeners();

				editor.unregisterPlugin(bubbleEscPluginKey);
				editor.off("selectionUpdate", handleSelectionUpdate);
				clearEventListeners();
			};
		};
		let cleanup: ReturnType<typeof mountTask> | undefined = undefined;
		const timeoutId = setTimeout(() => {
			cleanup = mountTask();
		});

		return () => {
			clearTimeout(timeoutId);
			cleanup?.();
		};
	}, []);

	const bubbleOptions = {
		placement: "bottom-start",
		flip: false,
		shift: {
			padding: 8,
		},
		onHide: handleHide,
		onShow: handleShow,
	} satisfies NonNullable<EditorBubbleProps["options"]>;

	return hoistingContainer ? (
		<EditorBubble
			ref={bubbleSurfaceRef}
			// Match the key used by visibility and position requests above.
			pluginKey="bubbleMenu"
			className={cn(
				"FileEditorRichTextBubble" satisfies FileEditorRichTextBubble_ClassNames,
				rendered && ("FileEditorRichTextBubble-rendered" satisfies FileEditorRichTextBubble_ClassNames),
			)}
			appendTo={hoistingContainer}
			shouldShow={shouldShow}
			options={bubbleOptions}
		>
			<FileEditorRichTextBubbleContent
				editor={editor}
				editable={editable}
				nodeId={nodeId}
				commentCommit={commentCommit}
				openAi={openAi}
				portalElement={portalElement}
				onPortalRef={handlePortalElementRef}
				onClickAi={showAiAction ? handleClickAi : null}
				onDiscardAi={handleDiscardAi}
			/>
		</EditorBubble>
	) : null;
});
// #endregion bubble

// #region anchored comments layer
type FileEditorRichTextAnchoredCommentsLayer_Props = {
	editable: boolean;
	commentsPortalHost: HTMLElement | null;
	editor: Editor;
	fileNodeId: app_convex_Id<"files_nodes">;
	isEditorReady: boolean;
};

const FileEditorRichTextAnchoredCommentsLayer = memo(function FileEditorRichTextAnchoredCommentsLayer(
	props: FileEditorRichTextAnchoredCommentsLayer_Props,
) {
	const { commentsPortalHost, editor, fileNodeId, isEditorReady, editable } = props;

	const { membershipId } = AppTenantProvider.useContext();

	const threadIdsKey = useEditorState({
		editor,
		selector: ({ editor: currentEditor }) =>
			files_get_thread_ids_from_editor_state(currentEditor.state).toSorted().join("\n"),
	});

	const threadIds = useMemo(() => (threadIdsKey ? threadIdsKey.split("\n") : []), [threadIdsKey]);
	const channelId = useQuery(app_convex_api.channels.get_file_channel, { membershipId, fileNodeId });
	const queries = useMemo(
		() =>
			Object.fromEntries(
				threadIds.map((rootMessageId) => [
					rootMessageId,
					{
						query: app_convex_api.channels_messages.get_thread_by_root,
						args: { membershipId, rootMessageId },
					},
				]),
			),
		[threadIds, membershipId],
	);
	const results = useQueries(queries) as Record<
		string,
		app_convex_FunctionReturnType<typeof app_convex_api.channels_messages.get_thread_by_root> | Error | undefined
	>;
	const threads = Object.values(results).flatMap((result) =>
		result &&
		!(result instanceof Error) &&
		result.root.message.channelId === channelId &&
		!result.root.thread?.isResolved
			? [result.root]
			: [],
	);
	const openThreadIds = threads
		.map((thread) => thread.message._id)
		.toSorted()
		.join("\n");

	useEffect(() => {
		if (!isEditorReady) {
			return;
		}
		editor.commands.setCommentThreads(openThreadIds ? openThreadIds.split("\n") : []);
	}, [editor, isEditorReady, openThreadIds]);

	if (!commentsPortalHost) {
		return null;
	}

	return createPortal(
		<FileEditorCommentsSidebar
			key={fileNodeId}
			fileNodeId={fileNodeId}
			threadIds={threadIds}
			anchoredComments={{
				canAdd: editable,
				content: threads.length > 0 && <FileEditorRichTextAnchoredComments editor={editor} threads={threads} />,
			}}
		/>,
		commentsPortalHost,
	);
});
// #endregion anchored comments layer

// #region collaborative root
type FileEditorRichText_ClassNames =
	| "FileEditorRichText"
	| "FileEditorRichText-visible"
	| "FileEditorRichText-load-error"
	| "FileEditorRichText-push-refused"
	| "FileEditorRichText-editor-content-root"
	| "FileEditorRichText-editor-content-container"
	| "FileEditorRichText-editor-content";

type FileEditorRichTextInner_Props = {
	filesYjs: NonNullable<ReturnType<typeof useFilesYjs>>;
	nodeId: app_convex_Id<"files_nodes">;
	editable: boolean;
	presenceStore: files_PresenceStore;
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	topStickyFloatingSlot?: React.ReactNode;
};

function FileEditorRichTextInner(props: FileEditorRichTextInner_Props) {
	const { filesYjs, nodeId, editable, presenceStore, commentsPortalHost, toolbarPortalHost, topStickyFloatingSlot } =
		props;

	const { membershipId } = AppTenantProvider.useContext();

	const [editor, setEditor] = useState<Editor | null>(null);

	const isEditorReady = filesYjs.syncStatus === "synchronizing" || filesYjs.syncStatus === "synchronized";
	const handleCommitComment = useFn(
		() =>
			new Promise<boolean>((resolve) => {
				const provider = filesYjs.yjsProvider;
				let settled = false;
				const finish = (saved: boolean) => {
					if (settled) return;
					settled = true;
					clearTimeout(timeout);
					provider.off("status", check);
					provider.off("pushRefused", refused);
					resolve(saved);
				};
				const check = () => {
					if (provider.pushRefusedReason || !provider.args.editable) finish(false);
					else if (provider.getStatus() === "synchronized") {
						// A dropped batch reports its refusal after its status changes.
						queueMicrotask(() => {
							if (provider.getStatus() === "synchronized")
								finish(!provider.pushRefusedReason && provider.args.editable);
						});
					}
				};
				const refused = (reason: files_yjs_PushRefusalReason | null) => {
					if (reason) finish(false);
				};
				const timeout = setTimeout(() => finish(false), 30_000);
				provider.on("status", check);
				provider.on("pushRefused", refused);
				check();
			}),
	);
	const commentCommit = { disabledReason: null, commit: handleCommitComment };

	const liveblocks = useFileEditorRichTextExtension({
		field: files_YJS_DOC_KEYS.richText,
		presenceStore,
		yjsProvider: filesYjs.yjsProvider,
		ai: {
			name: AI_NAME,
			resolveContextualPrompt: async ({ prompt, context, previous, signal }: any) => {
				const result = await app_fetch_ai_docs_contextual_prompt({
					input: { prompt, context, previous, membershipId },
					signal,
				});

				if (result._yay) {
					return result._yay.payload;
				} else {
					throw new Error("[FileEditorRichText.resolveContextualPrompt] Failed to resolve contextual prompt", {
						cause: result._nay,
					});
				}
			},
		},
	});

	const sizeRef = useRef({ isOverCap: false });

	const getIsOverCap = useFn(() => sizeRef.current.isOverCap);

	const sizeLimit = file_editor_rich_text_SizeLimitExtension.configure({ getIsOverCap });

	const media = file_editor_rich_text_MediaExtension.configure({ membershipId });

	const imageUploadInputRef = useRef<HTMLInputElement>(null);
	const videoUploadInputRef = useRef<HTMLInputElement>(null);
	const [embedPickerAnchorRect, setEmbedPickerAnchorRect] = useState<{
		x: number;
		y: number;
		width: number;
		height: number;
	} | null>(null);

	// Click the input synchronously: the browser only opens a file dialog while the user
	// gesture that ran the slash command is still active.
	const pickMediaUploadFile = useFn((kind: "image" | "video") => {
		(kind === "image" ? imageUploadInputRef : videoUploadInputRef).current?.click();
	});

	const openEmbedExistingPicker = useFn(() => {
		if (!editor) {
			return;
		}

		// Anchor the picker to the caret; the slash item already deleted the "/..." text.
		const caretRect = editor.view.coordsAtPos(editor.state.selection.from);
		setEmbedPickerAnchorRect({
			x: caretRect.left,
			y: caretRect.top,
			width: 1,
			height: caretRect.bottom - caretRect.top,
		});
	});

	const handleEmbedPickerClose = useFn(() => {
		setEmbedPickerAnchorRect(null);
	});

	const handleMediaUploadInputChange = useFn((event: React.ChangeEvent<HTMLInputElement>) => {
		const files = Array.from(event.currentTarget.files ?? []);
		// Reset so picking the same file twice in a row still fires a change event.
		event.currentTarget.value = "";
		if (files.length === 0 || !editor || !editable) {
			return;
		}

		file_editor_rich_text_upload_media_files({
			view: editor.view,
			files,
			source: "file",
			membershipId,
			documentNodeId: nodeId,
		});
	});

	const mediaInsert = file_editor_rich_text_MediaInsertExtension.configure({
		pickUploadFile: pickMediaUploadFile,
		openEmbedExistingPicker,
	});

	const extensions = [
		...defaultExtensions,
		FileEditorRichTextToolsSlashCommand.slashCommand,
		liveblocks,
		sizeLimit,
		media,
		mediaInsert,
	];

	const handleCreate: EditorContentProps["onCreate"] = ({ editor }) => {
		setEditor(editor);
	};

	// Same pattern as the comments composer: the editor instance is created once, so a later answer
	// to "may this user write here" has to go through `setEditable`.
	useEffect(() => {
		if (editor) {
			editor.setEditable(editable, false);
		}
	}, [editor, editable]);

	useEffect(() => {
		if (editor) {
			return listen_selection_for_ai_chat(editor);
		}
	}, [editor]);

	/**
	 * Reject content that would push the document over the size cap. Every keystroke in this
	 * editor persists, so pasted and dropped content has to be checked before it lands.
	 * The size is measured exactly here rather than read from `sizeRef`, which is debounced:
	 * a paste is a one-off user action, so one serialization is affordable and never stale.
	 */
	const checkIncomingContentFitsSizeCap = useFn((incomingText: string) => {
		if (!editor || !incomingText) {
			return true;
		}

		const nextByteSize = files_get_utf8_byte_size(editor.getMarkdown()) + files_get_utf8_byte_size(incomingText);
		if (nextByteSize <= files_MAX_TEXT_CONTENT_BYTES) {
			return true;
		}

		toast.error(file_editor_get_size_error_message(nextByteSize));
		return false;
	});

	const pushRefusedMessage =
		filesYjs.pushRefusedReason === "read_only"
			? "This file became Read-only. Open Unsaved text in Files to copy or download your draft."
			: filesYjs.pushRefusedReason === "in_trash"
				? "This file is in Trash. Restore it to edit. Open Unsaved text in Files to copy or download your draft."
				: filesYjs.pushRefusedReason === "permission"
					? "You can no longer edit this file. Open Unsaved text in Files to copy or download your draft."
					: filesYjs.pushRefusedReason === "moving"
						? "This file is being moved. Your changes will save when the Move ends. Keep this tab open until then."
						: filesYjs.pushRefusedReason === "other"
							? "Your latest changes were not saved. The server refused the update. New edits will retry it. If this message stays, copy your changes and reload."
							: null;

	return (
		<>
			{/* Keep this outside the root div: the root stays display:none until the editor is
			    ready, and the load failure must also be visible over the loading skeleton. */}
			{filesYjs.loadFailed && (
				<div className={"FileEditorRichText-load-error" satisfies FileEditorRichText_ClassNames} role="alert">
					Can't load this document right now. Retrying — check your connection.
				</div>
			)}
			{/* Network and rate-limit errors keep retrying and do not reach this alert. Show the
			    final server refusal so the user knows why the edits stopped, and a Move wait while it retries. */}
			{!filesYjs.loadFailed && pushRefusedMessage && (
				<div className={"FileEditorRichText-push-refused" satisfies FileEditorRichText_ClassNames} role="alert">
					{pushRefusedMessage}
				</div>
			)}
			<div
				className={cn(
					"FileEditorRichText" satisfies FileEditorRichText_ClassNames,
					// Due to some weird combination of things, if the EditorContent component is not rendered
					// it results in it creating the TipTap Editor instance twice causing issues when
					// the server-owned Yjs state hydrates, therefore the component has to be rendered but
					// hidden via CSS to prevent incomplete content from showing while all the things are loading.
					isEditorReady && ("FileEditorRichText-visible" satisfies FileEditorRichText_ClassNames),
				)}
			>
				<input
					ref={imageUploadInputRef}
					type="file"
					accept="image/*"
					multiple
					aria-hidden="true"
					tabIndex={-1}
					style={{ display: "none" }}
					onChange={handleMediaUploadInputChange}
				/>
				<input
					ref={videoUploadInputRef}
					type="file"
					accept="video/*"
					multiple
					aria-hidden="true"
					tabIndex={-1}
					style={{ display: "none" }}
					onChange={handleMediaUploadInputChange}
				/>
				{editor && embedPickerAnchorRect && (
					<FileEditorRichTextMediaEmbedPicker
						editor={editor}
						anchorRect={embedPickerAnchorRect}
						onClose={handleEmbedPickerClose}
					/>
				)}
				{editor && (
					<FileEditorRichTextToolbarActions
						editor={editor}
						nodeId={nodeId}
						editable={editable}
						sessionId={presenceStore.localSessionId}
						sizeRef={sizeRef}
						syncChanged={filesYjs.syncChanged}
						syncStatus={filesYjs.syncStatus}
						toolbarPortalHost={toolbarPortalHost}
					/>
				)}
				<FileEditorRichTextTopStickyFloatingContainer topStickyFloatingSlot={topStickyFloatingSlot} />
				<EditorContent
					className={cn("FileEditorRichText-editor-content-root" satisfies FileEditorRichText_ClassNames)}
					injectCSS={false}
					editorContainerProps={{
						className: cn("FileEditorRichText-editor-content-container" satisfies FileEditorRichText_ClassNames),
					}}
					editorProps={{
						attributes: {
							class: cn(
								"app-doc" satisfies AppClassName,
								"FileEditorRichText-editor-content" satisfies FileEditorRichText_ClassNames,
							),
							role: "textbox",
							"aria-multiline": "true",
							"aria-label": "File text",
							"aria-readonly": String(!editable),
						},
						handleDOMEvents: {
							keydown: (_view, event) => handleCommandNavigation(event),
						},
						// ProseMirror treats true as handled. A settled read-only view skips these handlers on
						// its own, but the view's read-only gate lands one `setEditable` effect later than the
						// React render, so block a paste or drop that arrives in that window here and in
						// `handleDrop` below.
						handlePaste: (view, event) => {
							if (!editable) {
								return true;
							}
							if (checkIncomingContentFitsSizeCap(event.clipboardData?.getData("text/plain") ?? "") === false) {
								return true;
							}
							return file_editor_rich_text_handle_media_paste({ view, event, membershipId, documentNodeId: nodeId });
						},
						handleDrop: (view, event, _slice, moved) => {
							if (!editable) {
								return true;
							}
							// `moved` is an internal drag, so the content is only relocated, not added.
							if (
								!moved &&
								checkIncomingContentFitsSizeCap(event.dataTransfer?.getData("text/plain") ?? "") === false
							) {
								return true;
							}
							return file_editor_rich_text_handle_media_drop({
								view,
								event,
								moved,
								membershipId,
								documentNodeId: nodeId,
							});
						},
					}}
					extensions={extensions}
					editable={editable}
					immediatelyRender={false}
					onCreate={handleCreate}
					slotAfter={
						editor ? (
							<>
								{editable && (
									<>
										<ImageResizer />
										<FileEditorRichTextToolsSlashCommand />
										<FileEditorRichTextDragHandle editor={editor} />
									</>
								)}
								<FileEditorRichTextBubble
									editor={editor}
									editable={editable}
									nodeId={nodeId}
									commentCommit={commentCommit}
									showAiAction={true}
								/>
							</>
						) : null
					}
				></EditorContent>
			</div>
			{editor && (
				<FileEditorRichTextAnchoredCommentsLayer
					editable={editable}
					commentsPortalHost={commentsPortalHost}
					editor={editor}
					fileNodeId={nodeId}
					isEditorReady={isEditorReady}
				/>
			)}
			{!isEditorReady && <FileEditorRichTextSkeleton />}
		</>
	);
}

export type FileEditorRichText_CustomAttributes = {
	"data-app-set-decoration-highlight": "";
};

export type FileEditorRichText_BgColorCssVarKeys =
	| "--FileEditorRichText-text-color-bg-default"
	| "--FileEditorRichText-text-color-bg-purple"
	| "--FileEditorRichText-text-color-bg-red"
	| "--FileEditorRichText-text-color-bg-yellow"
	| "--FileEditorRichText-text-color-bg-blue"
	| "--FileEditorRichText-text-color-bg-green"
	| "--FileEditorRichText-text-color-bg-orange"
	| "--FileEditorRichText-text-color-bg-pink"
	| "--FileEditorRichText-text-color-bg-gray";

export type FileEditorRichText_FgColorCssVarKeys =
	| "--FileEditorRichText-text-color-fg-default"
	| "--FileEditorRichText-text-color-fg-purple"
	| "--FileEditorRichText-text-color-fg-red"
	| "--FileEditorRichText-text-color-fg-yellow"
	| "--FileEditorRichText-text-color-fg-blue"
	| "--FileEditorRichText-text-color-fg-green"
	| "--FileEditorRichText-text-color-fg-orange"
	| "--FileEditorRichText-text-color-fg-pink"
	| "--FileEditorRichText-text-color-fg-gray";

export type FileEditorRichText_Props = React.ComponentProps<"div"> & {
	nodeId: app_convex_Id<"files_nodes">;
	yjsLastSequenceId: app_convex_Id<"files_yjs_docs_last_sequences">;
	editable: boolean;
	editBlockReason: files_yjs_EditBlockReason | null;
	presenceStore: files_PresenceStore;
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	topStickyFloatingSlot?: React.ReactNode;
};

export function FileEditorRichText(props: FileEditorRichText_Props) {
	const {
		nodeId,
		yjsLastSequenceId,
		editable,
		editBlockReason,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		topStickyFloatingSlot,
		...rest
	} = props;

	const { membershipId, userId } = AppTenantProvider.useContext();

	const filesYjs = useFilesYjs({
		nodeId: nodeId,
		userId,
		rootKind: "rich_text",
		yjsLastSequenceId,
		membershipId,
		presenceStore,
		editable,
		editBlockReason,
	});

	return (
		// remount on provider ownership to prevent stale state on file changes
		<EditorRoot key={filesYjs?.providerNodeId ?? null}>
			{filesYjs ? (
				<FileEditorRichTextInner
					filesYjs={filesYjs}
					nodeId={nodeId}
					editable={editable}
					presenceStore={presenceStore}
					commentsPortalHost={commentsPortalHost}
					toolbarPortalHost={toolbarPortalHost}
					{...rest}
					topStickyFloatingSlot={topStickyFloatingSlot}
				/>
			) : (
				<FileEditorRichTextSkeleton />
			)}
		</EditorRoot>
	);
}

/**
 * Clear the fake selection highlight on the next turn.
 *
 * Leave the browser selection alone. Clearing it drops the selected word while the editor still has focus.
 *
 * Leave the editor focus alone. This timer can run while Link or block format is opening.
 * Moving focus into the editor closes that menu.
 *
 * @param editor - The TipTap editor instance
 * @param triggerElement - The button that opened the popover, when this clear comes from that button.
 */
FileEditorRichText.clearDecorationHighlightProperly = (editor: Editor, triggerElement?: HTMLElement | null) => {
	setTimeout(() => {
		// The bubble menu hides itself when the editor is destroyed, and its hide handler calls this.
		// So the editor can be gone when the timer runs, and `editor.view` would throw.
		if (editor.isDestroyed) {
			return;
		}

		const hasDecorationHighlight = editor.view.dom.querySelector("[data-decoration-highlight='true']");
		if (!hasDecorationHighlight) {
			return;
		}

		const activeElement = document.activeElement;
		const isTriggerActive = triggerElement && activeElement === triggerElement;
		const elementSetDecorationHighlight =
			activeElement?.getAttribute(
				"data-app-set-decoration-highlight" satisfies keyof FileEditorRichText_CustomAttributes,
			) == null;

		if (isTriggerActive || elementSetDecorationHighlight) {
			editor.commands.clearDecorationHighlight();
		}
	});
};
// #endregion collaborative root

// #region non-collaborative toolbar
type FileEditorRichTextNonCollabToolbarActions_ClassNames =
	| "FileEditorRichTextNonCollabToolbarActions"
	| "FileEditorRichTextNonCollabToolbarActions-button"
	| "FileEditorRichTextNonCollabToolbarActions-icon"
	| "FileEditorRichTextNonCollabToolbarActions-reformat-hint"
	| "FileEditorRichTextNonCollabToolbarActions-word-count-badge"
	| "FileEditorRichTextNonCollabToolbarActions-word-count-badge-hidden"
	| "FileEditorRichTextNonCollabToolbarActions-size-badge";

type FileEditorRichTextNonCollabToolbarActions_Props = {
	editor: Editor;
	nodeId: app_convex_Id<"files_nodes"> | null;
	editable: boolean;
	sessionId: string;
	byteSize: number;
	isSaveDisabled: boolean;
	isSaveDebouncing: boolean;
	/**
	 * The serializer's output differs from the stored bytes, so the first save reformats the file.
	 */
	showReformatHint: boolean;
	toolbarPortalHost: HTMLElement;
	getCurrentText: () => string;
	onApplySnapshotText: (text: string) => void;
	onClickSave: () => void;
};

const FileEditorRichTextNonCollabToolbarActions = memo(function FileEditorRichTextNonCollabToolbarActions(
	props: FileEditorRichTextNonCollabToolbarActions_Props,
) {
	const {
		editor,
		nodeId,
		editable,
		sessionId,
		byteSize,
		isSaveDisabled,
		isSaveDebouncing,
		showReformatHint,
		toolbarPortalHost,
		getCurrentText,
		onApplySnapshotText,
		onClickSave,
	} = props;

	const wordsCount = useEditorState({
		editor,
		selector: ({ editor: currentEditor }) => currentEditor.storage.characterCount.words(),
	});

	const sizeBadge = file_editor_get_size_badge_text(byteSize);

	return createPortal(
		<div
			role="group"
			aria-label="Rich text editor actions"
			className={cn(
				"FileEditorRichTextNonCollabToolbarActions" satisfies FileEditorRichTextNonCollabToolbarActions_ClassNames,
				// Intentional style reuse: same row layout as the collaborative toolbar in this file.
				"FileEditorRichTextToolbarActions" satisfies FileEditorRichTextToolbarActions_ClassNames,
			)}
		>
			<FileEditorRichTextToolbarTools editor={editor} editable={editable} />
			{/* No sync status here: the file has no live sync, so Save is the only way out. */}
			<MyButton
				variant="ghost-highlightable"
				className={cn(
					"FileEditorRichTextNonCollabToolbarActions-button" satisfies FileEditorRichTextNonCollabToolbarActions_ClassNames,
				)}
				disabled={isSaveDisabled}
				aria-busy={isSaveDebouncing}
				onClick={onClickSave}
			>
				<MyButtonIcon
					className={cn(
						"FileEditorRichTextNonCollabToolbarActions-icon" satisfies FileEditorRichTextNonCollabToolbarActions_ClassNames,
					)}
				>
					{isSaveDebouncing ? <MySpinner aria-label="Checking" /> : <Save />}
				</MyButtonIcon>
				Save
			</MyButton>
			{/* Required warning: the first save may rewrite lines the member never touched, and
			    this is the only notice they get before it. */}
			{showReformatHint && (
				<span
					className={cn(
						"FileEditorRichTextNonCollabToolbarActions-reformat-hint" satisfies FileEditorRichTextNonCollabToolbarActions_ClassNames,
					)}
				>
					Saving from the rich editor will reformat this file's Markdown.
				</span>
			)}
			<MyBadge
				variant="secondary"
				className={cn(
					// Intentional style reuse from the collaborative toolbar in this file, next to the
					// local identity class.
					wordsCount
						? cn(
								"FileEditorRichTextNonCollabToolbarActions-word-count-badge" satisfies FileEditorRichTextNonCollabToolbarActions_ClassNames,
								"FileEditorRichTextToolbarActions-word-count-badge" satisfies FileEditorRichTextToolbarActions_ClassNames,
							)
						: cn(
								"FileEditorRichTextNonCollabToolbarActions-word-count-badge-hidden" satisfies FileEditorRichTextNonCollabToolbarActions_ClassNames,
								"FileEditorRichTextToolbarActions-word-count-badge-hidden" satisfies FileEditorRichTextToolbarActions_ClassNames,
							),
				)}
			>
				{wordsCount} Words
			</MyBadge>
			{sizeBadge && (
				<MyBadge
					variant={sizeBadge.isOverCap ? "destructive" : "secondary"}
					className={cn(
						// Intentional style reuse from the collaborative toolbar in this file, next to
						// the local identity class.
						"FileEditorRichTextNonCollabToolbarActions-size-badge" satisfies FileEditorRichTextNonCollabToolbarActions_ClassNames,
						"FileEditorRichTextToolbarActions-size-badge" satisfies FileEditorRichTextToolbarActions_ClassNames,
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
// #endregion non-collaborative toolbar

// #region non-collaborative root
/**
 * The non-collaborative editor has its own class names, so the markup says which variant is
 * mounted. The two still look the same: the CSS file lists both selectors on every rule they
 * share, so there is one place to change those rules.
 */
type FileEditorRichTextNonCollab_ClassNames =
	| "FileEditorRichTextNonCollab"
	| "FileEditorRichTextNonCollab-visible"
	| "FileEditorRichTextNonCollab-refusal"
	| "FileEditorRichTextNonCollab-editor-content-root"
	| "FileEditorRichTextNonCollab-editor-content-container"
	| "FileEditorRichTextNonCollab-editor-content";

/**
 * Send the selected text to the chat screen info. Keep it after blur, because the user then clicks
 * the chat input.
 */
function listen_selection_for_ai_chat(editor: Editor) {
	const handleSelectionUpdate = () => {
		// Only a user selection counts. Remote edits and restores also move the selection.
		if (!editor.isFocused) return;
		const { from, to } = editor.state.selection;
		ai_chat_ui_context_set_selection(editor, {
			text: editor.state.doc.textBetween(from, to, "\n"),
			editor: "rich_text",
		});
	};
	editor.on("selectionUpdate", handleSelectionUpdate);
	return () => {
		editor.off("selectionUpdate", handleSelectionUpdate);
		ai_chat_ui_context_clear_selection(editor);
	};
}

/**
 * Serialize the mounted editor the way `files_yjs_doc_get_text` writes a file: non-empty content
 * ends with exactly one `\n`. The stored bytes of a non-collaborative file come from THIS
 * serializer, so the dirty baseline, Save, and the comment save must all go through it.
 */
function serialize_editor_markdown(editor: Editor) {
	const markdown = editor.getMarkdown();
	return markdown === "" || markdown.endsWith("\n") ? markdown : markdown + "\n";
}

/**
 * Replace the whole editor document from Markdown by swapping the editor state.
 *
 * `commands.setContent` fits the new blocks into the old document with a ProseMirror replace
 * step, and that fitting appends an empty trailing paragraph when the content ends in an atom
 * block (a trailing video embed, for example). Same rule as `headless_editor_replace_doc` in
 * `shared/files-tiptap.ts`, which is module-private.
 *
 * `EditorState.create` also clears the undo history when the member restores an old version.
 * Undoing back into the text that was replaced would not be useful.
 */
function replace_editor_document(mut_editor: Editor, markdown: string) {
	const json = files_tiptap_markdown_to_json({ markdown, extensions: nonCollaborativeExtensions });
	if (json._nay) {
		return json;
	}

	mut_editor.view.updateState(
		EditorState.create({ doc: mut_editor.schema.nodeFromJSON(json._yay), plugins: mut_editor.state.plugins }),
	);
	// `updateState` replaces the state without telling Tiptap, so nothing calls the editor's
	// `transaction` listeners. `useEditorState` reads a snapshot that only that event moves
	// forward, and the React Compiler keeps its selector identity stable across renders, so a
	// plain re-render does not refresh it either. Without this, the word count and the anchored
	// comments keep describing the replaced document until the member clicks or types. An empty
	// transaction fires the event without changing the text.
	mut_editor.view.dispatch(mut_editor.state.tr);
	return json;
}

type FileEditorRichTextNonCollabInner_Props = {
	target: files_PendingTarget;
	pendingUpdate: app_convex_Doc<"files_pending_updates"> | null;
	editable: boolean;
	privateRequiredParents: NonNullable<FileEditor_Props["privateRequiredParents"]>;
	editBlockReason?: "read_only" | "permission" | "in_trash" | null;
	/**
	 * The stored bytes the loader read; the mount-time baseline is re-serialized from them.
	 */
	initialText: string;
	/**
	 * Parsed from `initialText` against the mounted extension list, so the two cannot drift.
	 */
	initialJson: NonNullable<ReturnType<typeof files_tiptap_markdown_to_json>["_yay"]>;
	presenceStore: files_PresenceStore;
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	topStickyFloatingSlot?: React.ReactNode;
	onTargetChange?: (target: files_PendingTarget) => void;
};

const FileEditorRichTextNonCollabInner = memo(function FileEditorRichTextNonCollabInner(
	props: FileEditorRichTextNonCollabInner_Props,
) {
	const {
		target,
		pendingUpdate,
		editable,
		privateRequiredParents,
		initialText,
		initialJson,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		topStickyFloatingSlot,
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
				rootKind: "rich_text",
				text,
				reason,
			});
		},
	);

	const [editor, setEditor] = useState<Editor | null>(null);

	const sizeRef = useRef({ isOverCap: false });

	const getIsOverCap = useFn(() => sizeRef.current.isOverCap);

	const sizeLimit = file_editor_rich_text_SizeLimitExtension.configure({ getIsOverCap });

	const media = file_editor_rich_text_MediaExtension.configure({ membershipId });

	// Save state. The baseline is the mounted serializer's output, not the stored bytes: opening
	// and closing a file then never marks it dirty, and only the first save may reformat once
	// (`showReformatHint` warns about that).
	const baselineMarkdownRef = useRef<string>(initialText);
	const saveRequestRef = useRef<{ nodeId: string; text: string; requestId: string } | null>(null);
	// Only this editor's successful upsert can advance the revision used by retries.
	const reviewedRevisionRef = useRef(pendingUpdate?.revision ?? 0);
	const [dirtyCheckState, setDirtyCheckState] = useState<"clean" | "checking" | "dirty">("clean");
	const dirtyCheckTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const [isSaving, setIsSaving] = useState(false);
	const [byteSize, setByteSize] = useState(() => files_get_utf8_byte_size(initialText));
	const [showReformatHint, setShowReformatHint] = useState(false);

	const isSaveDebouncing = dirtyCheckState === "checking";
	const isSaveDisabled = !editable || isSaving || (target.kind === "saved" && dirtyCheckState !== "dirty");
	const canEdit = editable && !(target.kind === "private" && isSaving);

	const imageUploadInputRef = useRef<HTMLInputElement>(null);
	const videoUploadInputRef = useRef<HTMLInputElement>(null);
	const [embedPickerAnchorRect, setEmbedPickerAnchorRect] = useState<{
		x: number;
		y: number;
		width: number;
		height: number;
	} | null>(null);

	// Click the input synchronously: the browser only opens a file dialog while the user
	// gesture that ran the slash command is still active.
	const pickMediaUploadFile = useFn((kind: "image" | "video") => {
		if (!nodeId) {
			toast.error("Save this file before uploading media.");
			return;
		}
		(kind === "image" ? imageUploadInputRef : videoUploadInputRef).current?.click();
	});

	const openEmbedExistingPicker = useFn(() => {
		if (!editor) {
			return;
		}

		// Anchor the picker to the caret; the slash item already deleted the "/..." text.
		const caretRect = editor.view.coordsAtPos(editor.state.selection.from);
		setEmbedPickerAnchorRect({
			x: caretRect.left,
			y: caretRect.top,
			width: 1,
			height: caretRect.bottom - caretRect.top,
		});
	});

	const handleEmbedPickerClose = useFn(() => {
		setEmbedPickerAnchorRect(null);
	});

	const handleMediaUploadInputChange = useFn((event: React.ChangeEvent<HTMLInputElement>) => {
		const files = Array.from(event.currentTarget.files ?? []);
		// Reset so picking the same file twice in a row still fires a change event.
		event.currentTarget.value = "";
		if (files.length === 0 || !editor || !canEdit || !nodeId) {
			return;
		}

		file_editor_rich_text_upload_media_files({
			view: editor.view,
			files,
			source: "file",
			membershipId,
			documentNodeId: nodeId,
		});
	});

	const mediaInsert = file_editor_rich_text_MediaInsertExtension.configure({
		pickUploadFile: pickMediaUploadFile,
		openEmbedExistingPicker,
	});

	const extensions = [
		...nonCollaborativeExtensions,
		FileEditorRichTextToolsSlashCommand.slashCommand,
		sizeLimit,
		media,
		mediaInsert,
	];

	// Serialize once, refresh the size states, and compare against the baseline. Used by the
	// typing debounce and after every save-shaped operation, so there is exactly one dirty
	// computation (the comment gate reads the same state).
	const recomputeDirtyState = (currentEditor: Editor) => {
		const currentText = serialize_editor_markdown(currentEditor);
		const nextByteSize = files_get_utf8_byte_size(currentText);
		setByteSize(nextByteSize);
		sizeRef.current.isOverCap = nextByteSize > files_MAX_TEXT_CONTENT_BYTES;

		if (dirtyCheckTimeoutRef.current) {
			clearTimeout(dirtyCheckTimeoutRef.current);
			dirtyCheckTimeoutRef.current = undefined;
		}
		setDirtyCheckState(currentText !== baselineMarkdownRef.current ? "dirty" : "clean");
	};

	const handleCreate: EditorContentProps["onCreate"] = ({ editor: createdEditor }) => {
		// Serialize the freshly mounted document through the argument: the React `editor` state is
		// still null here because `setEditor` has not finished.
		const baseline = serialize_editor_markdown(createdEditor);
		baselineMarkdownRef.current = baseline;
		setByteSize(files_get_utf8_byte_size(baseline));
		sizeRef.current.isOverCap = files_get_utf8_byte_size(baseline) > files_MAX_TEXT_CONTENT_BYTES;
		setShowReformatHint(baseline !== initialText);
		setEditor(createdEditor);
	};

	/**
	 * Keep a copy of the refused text, then put the editor back on the saved text.
	 *
	 * Save sends the whole editor text. Without the reset, the next Save after a Restore or a new
	 * grant would send the refused text again together with the new edits. The collaborative
	 * editor does the same: it loads a new Y.Doc when access changes.
	 */
	const dropRefusedText = (reason: "read_only" | "permission" | "in_trash" | "closed") => {
		if (!editor || editor.isDestroyed) {
			return;
		}

		const currentText = serialize_editor_markdown(editor);
		if (currentText === baselineMarkdownRef.current) {
			return;
		}

		retainUnsavedText(currentText, reason);
		const replacedDoc = replace_editor_document(editor, baselineMarkdownRef.current);
		if (replacedDoc._nay) {
			console.error("[FileEditorRichTextNonCollab.dropRefusedText] Error while parsing the saved text", {
				nay: replacedDoc._nay,
			});
			return;
		}

		recomputeDirtyState(editor);
	};

	const getCurrentText = useFn(() => (editor ? serialize_editor_markdown(editor) : initialText));

	const handleClickSave = useFn(() => {
		if (!editable || !editor || isSaving || (target.kind === "saved" && dirtyCheckState !== "dirty")) return;

		setIsSaving(true);

		// Use an async IIFE because the React compiler has problems with try catch finally blocks
		(async (/* iife */) => {
			const textToSave = serialize_editor_markdown(editor);

			// Nothing is persisted until this point, so the cap is enforced here. The content
			// stays in the editor, so the member can trim it and save again.
			const savedByteSize = files_get_utf8_byte_size(textToSave);
			if (savedByteSize > files_MAX_TEXT_CONTENT_BYTES) {
				toast.error(file_editor_get_size_error_message(savedByteSize));
				return;
			}

			if (target.kind === "private" && pendingUpdate) {
				const saved = await files_save_private_file_pending_text({
					membershipId,
					target,
					pendingUpdateId: pendingUpdate._id,
					reviewedRevision: reviewedRevisionRef.current,
					requiredParents: privateRequiredParents,
					text: textToSave,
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
				baselineMarkdownRef.current = textToSave;
				setShowReformatHint(false);
				recomputeDirtyState(editor);
				if (saved._yay.target) onTargetChange?.(saved._yay.target);
				return;
			}
			if (!nodeId) return;

			// Save replaces the whole text with this editor's Markdown.
			if (saveRequestRef.current?.nodeId !== nodeId || saveRequestRef.current.text !== textToSave)
				saveRequestRef.current = { nodeId, text: textToSave, requestId: crypto.randomUUID() };
			const replaced = await app_convex.action(app_convex_api.files_nodes_content.replace_file_content, {
				membershipId,
				nodeId,
				text: textToSave,
				requestId: saveRequestRef.current.requestId,
			});
			if (replaced._nay) {
				if (
					replaced._nay.name === "read_only" ||
					replaced._nay.name === "in_trash" ||
					replaced._nay.message === "Permission denied"
				) {
					const reason =
						replaced._nay.name === "read_only" || replaced._nay.name === "in_trash" ? replaced._nay.name : "permission";
					if (editor.isDestroyed) {
						retainUnsavedText(textToSave, reason);
					} else {
						dropRefusedText(reason);
					}
				}
				if (replaced._nay.name === "save_expired") saveRequestRef.current = null;
				console.error("[FileEditorRichTextNonCollab.handleClickSave] Error while replacing the file content", {
					nay: replaced._nay,
				});
				toast.error(replaced._nay.message);
				return;
			}

			saveRequestRef.current = null;
			baselineMarkdownRef.current = textToSave;
			setShowReformatHint(false);
			// The member may have typed while the call was waiting. Recompute dirty against the
			// captured saved text instead of resetting to clean, so later typing never reads as saved.
			recomputeDirtyState(editor);
		})()
			.catch((err) => {
				console.error("[FileEditorRichTextNonCollab.handleClickSave] Save failed", err);
				toast.error(err instanceof Error ? err.message : "Failed to save");
			})
			.finally(() => {
				setIsSaving(false);
			});
	});

	// No `editable` guard here on purpose: this runs only after the backend already committed the
	// restore, so skipping the refresh when permission was removed mid-restore would leave the
	// editor showing stale content. The pre-action gate lives in the snapshots modal.
	const handleApplySnapshotText = useFn(() => {
		if (!nodeId) return;
		// Use an async IIFE because the React compiler has problems with try catch finally blocks
		(async (/* iife */) => {
			if (!editor) {
				return;
			}

			// Re-read the committed text after the restore.
			const restored = await app_convex.query(app_convex_api.files_nodes_content.get_non_collaborative_file_content, {
				membershipId,
				nodeId,
			});
			if (restored._nay) {
				console.error(
					"[FileEditorRichTextNonCollab.handleApplySnapshotText] Error while reading the restored content",
					{
						nay: restored._nay,
					},
				);
				toast.error("Failed to refresh the editor after the restore. Reload the file.");
				return;
			}

			const replacedDoc = replace_editor_document(editor, restored._yay.text);
			if (replacedDoc._nay) {
				console.error(
					"[FileEditorRichTextNonCollab.handleApplySnapshotText] Error while parsing the restored content",
					{
						nay: replacedDoc._nay,
					},
				);
				toast.error("Failed to refresh the editor after the restore. Reload the file.");
				return;
			}

			// Same rules as mount: the baseline is the serializer's output for the restored
			// document, and the hint returns when that output differs from the stored bytes.
			const baseline = serialize_editor_markdown(editor);
			baselineMarkdownRef.current = baseline;
			setShowReformatHint(baseline !== restored._yay.text);
			recomputeDirtyState(editor);
		})()
			.catch((err) => {
				console.error("[FileEditorRichTextNonCollab.handleApplySnapshotText] Failed to apply snapshot restore", err);
				toast.error(err instanceof Error ? err.message : "Failed to restore snapshot");
			})
			.finally(() => {});
	});

	/**
	 * The targeted comment save. The gate guarantees the editor was clean when the composer
	 * submitted, so the current document is the saved base plus only the new mark.
	 */
	const handleCommitComment = useFn(async (): Promise<boolean> => {
		if (!editor || !nodeId) {
			return false;
		}

		// Block Save while the comment saves to avoid a duplicate version and a second billed save.
		//
		// Use an async IIFE because the React compiler has problems with try catch finally blocks.
		setIsSaving(true);
		const commit = async (/* iife */) => {
			const textWithComment = serialize_editor_markdown(editor);

			const commentByteSize = files_get_utf8_byte_size(textWithComment);
			if (commentByteSize > files_MAX_TEXT_CONTENT_BYTES) {
				toast.error(file_editor_get_size_error_message(commentByteSize));
				return false;
			}

			if (saveRequestRef.current?.nodeId !== nodeId || saveRequestRef.current.text !== textWithComment)
				saveRequestRef.current = { nodeId, text: textWithComment, requestId: crypto.randomUUID() };
			const replaced = await app_convex.action(app_convex_api.files_nodes_content.replace_file_content, {
				membershipId,
				nodeId,
				text: textWithComment,
				requestId: saveRequestRef.current.requestId,
			});

			if (replaced._nay) {
				if (replaced._nay.name === "save_expired") saveRequestRef.current = null;
				console.error("[FileEditorRichTextNonCollab.handleCommitComment] Error while saving the comment", {
					nay: replaced._nay,
				});
				toast.error(replaced._nay.message);
				return false;
			}

			saveRequestRef.current = null;
			baselineMarkdownRef.current = textWithComment;
			setShowReformatHint(false);
			recomputeDirtyState(editor);
			return true;
		};

		return await commit().finally(() => {
			setIsSaving(false);
		});
	});

	// "checking" blocks too: typing happened moments ago, so unsaved edits may exist.
	const commentCommit = {
		disabledReason: dirtyCheckState === "clean" ? null : "Save your changes before adding a comment.",
		commit: handleCommitComment,
	};

	/**
	 * Keep a copy before this editor closes.
	 *
	 * Serialize the live document instead of reading the debounced dirty state. That state is up
	 * to 400 ms behind, so the last words typed would not count as a change.
	 */
	const warnIfUnsavedTextIsDropped = useFn(() => {
		if (!editor || editor.isDestroyed) {
			return;
		}

		const currentText = serialize_editor_markdown(editor);
		if (currentText === baselineMarkdownRef.current) {
			return;
		}

		retainUnsavedText(currentText, props.editBlockReason ?? "closed");
	});

	// Capture on unmount before the editor is disposed.
	useEffect(() => warnIfUnsavedTextIsDropped, [warnIfUnsavedTextIsDropped]);

	const handleWriteAccessLost = useFn(() => dropRefusedText(props.editBlockReason ?? "closed"));

	// When write access is lost, capture and go back to the saved text. Wait for a Save in flight:
	// if it lands, its text is the saved text and must stay in the editor.
	useEffect(() => {
		if (!editable && !isSaving) handleWriteAccessLost();
	}, [editable, isSaving, handleWriteAccessLost]);

	// Same pattern as the comments composer: the editor instance is created once, so a later answer
	// to "may this user write here" has to go through `setEditable`.
	useEffect(() => {
		if (editor) {
			editor.setEditable(canEdit, false);
		}
	}, [editor, canEdit]);

	// The dirty check serializes the whole document, so it runs on a typing pause, not on every
	// keystroke. Same cost profile the collaborative toolbar accepts for its size badge.
	useEffect(() => {
		if (!editor) {
			return;
		}

		const handleUpdate = () => {
			setDirtyCheckState("checking");
			if (dirtyCheckTimeoutRef.current) {
				clearTimeout(dirtyCheckTimeoutRef.current);
			}
			dirtyCheckTimeoutRef.current = setTimeout(() => {
				dirtyCheckTimeoutRef.current = undefined;
				recomputeDirtyState(editor);
			}, 400);
		};

		editor.on("update", handleUpdate);
		return () => {
			editor.off("update", handleUpdate);
			clearTimeout(dirtyCheckTimeoutRef.current);
			dirtyCheckTimeoutRef.current = undefined;
		};
	}, [editor]);

	useEffect(() => {
		if (editor) {
			return listen_selection_for_ai_chat(editor);
		}
	}, [editor]);

	/**
	 * Reject content that would push the document over the size cap. Every save persists the whole
	 * document, so pasted and dropped content has to be checked before it lands. The size is
	 * measured exactly here rather than read from the debounced state: a paste is a one-off user
	 * action, so one serialization is affordable and never stale.
	 */
	const checkIncomingContentFitsSizeCap = useFn((incomingText: string) => {
		if (!editor || !incomingText) {
			return true;
		}

		const nextByteSize = files_get_utf8_byte_size(editor.getMarkdown()) + files_get_utf8_byte_size(incomingText);
		if (nextByteSize <= files_MAX_TEXT_CONTENT_BYTES) {
			return true;
		}

		toast.error(file_editor_get_size_error_message(nextByteSize));
		return false;
	});

	// The non-collaborative editor has no sync status; "the Tiptap instance exists" is its
	// readiness, and the same visible-class mechanism keeps the layout identical.
	const isEditorReady = editor !== null;

	return (
		<>
			<div
				className={cn(
					"FileEditorRichTextNonCollab" satisfies FileEditorRichTextNonCollab_ClassNames,
					isEditorReady && ("FileEditorRichTextNonCollab-visible" satisfies FileEditorRichTextNonCollab_ClassNames),
				)}
			>
				<input
					ref={imageUploadInputRef}
					type="file"
					accept="image/*"
					multiple
					aria-hidden="true"
					tabIndex={-1}
					style={{ display: "none" }}
					onChange={handleMediaUploadInputChange}
				/>
				<input
					ref={videoUploadInputRef}
					type="file"
					accept="video/*"
					multiple
					aria-hidden="true"
					tabIndex={-1}
					style={{ display: "none" }}
					onChange={handleMediaUploadInputChange}
				/>
				{editor && embedPickerAnchorRect && (
					<FileEditorRichTextMediaEmbedPicker
						editor={editor}
						anchorRect={embedPickerAnchorRect}
						onClose={handleEmbedPickerClose}
					/>
				)}
				{editor && (
					<FileEditorRichTextNonCollabToolbarActions
						editor={editor}
						nodeId={nodeId}
						editable={canEdit}
						sessionId={presenceStore.localSessionId}
						byteSize={byteSize}
						isSaveDisabled={isSaveDisabled}
						isSaveDebouncing={isSaveDebouncing}
						showReformatHint={showReformatHint}
						toolbarPortalHost={toolbarPortalHost}
						getCurrentText={getCurrentText}
						onApplySnapshotText={handleApplySnapshotText}
						onClickSave={handleClickSave}
					/>
				)}
				<FileEditorRichTextTopStickyFloatingContainer topStickyFloatingSlot={topStickyFloatingSlot} />
				<EditorContent
					className={cn(
						"FileEditorRichTextNonCollab-editor-content-root" satisfies FileEditorRichTextNonCollab_ClassNames,
					)}
					injectCSS={false}
					initialContent={initialJson}
					editorContainerProps={{
						className: cn(
							"FileEditorRichTextNonCollab-editor-content-container" satisfies FileEditorRichTextNonCollab_ClassNames,
						),
					}}
					editorProps={{
						attributes: {
							class: cn(
								"app-doc" satisfies AppClassName,
								"FileEditorRichTextNonCollab-editor-content" satisfies FileEditorRichTextNonCollab_ClassNames,
							),
							role: "textbox",
							"aria-multiline": "true",
							"aria-label": "File text",
							"aria-readonly": String(!canEdit),
						},
						handleDOMEvents: {
							keydown: (_view, event) => handleCommandNavigation(event),
						},
						// ProseMirror treats true as handled. A settled read-only view skips these handlers on
						// its own, but the view's read-only gate lands one `setEditable` effect later than the
						// React render, so block a paste or drop that arrives in that window here and in
						// `handleDrop` below.
						handlePaste: (view, event) => {
							if (!canEdit) {
								return true;
							}
							if (checkIncomingContentFitsSizeCap(event.clipboardData?.getData("text/plain") ?? "") === false) {
								return true;
							}
							if (!nodeId) {
								if (!event.clipboardData?.files.length) return false;
								toast.error("Save this file before uploading media.");
								return true;
							}
							return file_editor_rich_text_handle_media_paste({ view, event, membershipId, documentNodeId: nodeId });
						},
						handleDrop: (view, event, _slice, moved) => {
							if (!canEdit) {
								return true;
							}
							// `moved` is an internal drag, so the content is only relocated, not added.
							if (
								!moved &&
								checkIncomingContentFitsSizeCap(event.dataTransfer?.getData("text/plain") ?? "") === false
							) {
								return true;
							}
							if (!nodeId) {
								if (moved || !event.dataTransfer?.files.length) return false;
								toast.error("Save this file before uploading media.");
								return true;
							}
							return file_editor_rich_text_handle_media_drop({
								view,
								event,
								moved,
								membershipId,
								documentNodeId: nodeId,
							});
						},
					}}
					extensions={extensions}
					editable={canEdit}
					immediatelyRender={false}
					onCreate={handleCreate}
					slotAfter={
						editor ? (
							<>
								{canEdit && (
									<>
										<ImageResizer />
										<FileEditorRichTextToolsSlashCommand />
										<FileEditorRichTextDragHandle editor={editor} />
									</>
								)}
								<FileEditorRichTextBubble
									editor={editor}
									editable={canEdit}
									nodeId={nodeId}
									commentCommit={commentCommit}
									showAiAction={false}
								/>
							</>
						) : null
					}
				></EditorContent>
			</div>
			{editor && nodeId && (
				<FileEditorRichTextAnchoredCommentsLayer
					editable={canEdit}
					commentsPortalHost={commentsPortalHost}
					editor={editor}
					fileNodeId={nodeId}
					isEditorReady={isEditorReady}
				/>
			)}
			{!isEditorReady && <FileEditorRichTextSkeleton />}
		</>
	);
});

export type FileEditorRichTextNonCollab_Props = {
	target: files_PendingTarget;
	editable: boolean;
	privateRequiredParents: NonNullable<FileEditor_Props["privateRequiredParents"]>;
	editBlockReason?: "read_only" | "permission" | "in_trash" | null;
	presenceStore: files_PresenceStore;
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	topStickyFloatingSlot?: React.ReactNode;
	onTargetChange?: (target: files_PendingTarget) => void;
};

/**
 * The rich editor for a file with collaboration turned off. A separate top-level component, not
 * a flag on `FileEditorRichText`: that component calls `useFilesYjs` unconditionally, and hook
 * rules forbid skipping the call, so a merged component would open a Yjs provider against a file
 * that has no Yjs document.
 */
export const FileEditorRichTextNonCollab = memo(function FileEditorRichTextNonCollab(
	props: FileEditorRichTextNonCollab_Props,
) {
	const {
		target,
		editable,
		privateRequiredParents,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		topStickyFloatingSlot,
		onTargetChange,
	} = props;

	const { membershipId } = AppTenantProvider.useContext();

	const fileContentDataPromise = useMemo(() => {
		const contentPromise =
			target.kind === "private"
				? files_fetch_private_file_pending_text({ membershipId, target: { kind: "private", id: target.id } })
				: app_convex.query(app_convex_api.files_nodes_content.get_non_collaborative_file_content, {
						membershipId,
						nodeId: target.id,
					});
		return contentPromise.then((result) => {
			if (result._nay) {
				console.error("[FileEditorRichTextNonCollab] Error while reading the file content", result._nay);
				return null;
			}

			// Parse against the list the editor mounts, so a document this editor cannot
			// represent is refused below before any editor exists.
			const json = files_tiptap_markdown_to_json({
				markdown: result._yay.text,
				extensions: nonCollaborativeExtensions,
			});
			if (json._nay) {
				console.error("[FileEditorRichTextNonCollab] Error while parsing the file content", json._nay);
				return null;
			}

			return {
				text: result._yay.text,
				initialJson: json._yay,
				pendingUpdate: "pendingUpdate" in result._yay ? result._yay.pendingUpdate : null,
			};
		});
	}, [membershipId, target.kind, target.id]);
	const fileContentData = usePromiseValue(fileContentDataPromise);

	// On a refused or missing read, never mount the editor over a stand-in document: a save from
	// it would overwrite the real content.
	return fileContentData === undefined ? (
		<FileEditorRichTextSkeleton />
	) : fileContentData === null ? (
		<div
			role="alert"
			className={"FileEditorRichTextNonCollab-refusal" satisfies FileEditorRichTextNonCollab_ClassNames}
		>
			This file's content could not be read safely, so the editor stays closed to protect it. Reload the file or contact
			support if this keeps happening.
		</div>
	) : (
		<EditorRoot key={`non_collaborative:${target.kind}:${target.id}`}>
			<FileEditorRichTextNonCollabInner
				target={target}
				pendingUpdate={fileContentData.pendingUpdate}
				editable={editable}
				privateRequiredParents={privateRequiredParents}
				editBlockReason={props.editBlockReason}
				initialText={fileContentData.text}
				initialJson={fileContentData.initialJson}
				presenceStore={presenceStore}
				commentsPortalHost={commentsPortalHost}
				toolbarPortalHost={toolbarPortalHost}
				topStickyFloatingSlot={topStickyFloatingSlot}
				onTargetChange={onTargetChange}
			/>
		</EditorRoot>
	);
});
// #endregion non-collaborative root

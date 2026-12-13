import "./file-editor.css";
import { FileEditorRichText, FileEditorRichTextNonCollab } from "./file-editor-rich-text/file-editor-rich-text.tsx";
import { FileEditorDiffSkeleton } from "./file-editor-diff/file-editor-diff-skeleton.tsx";
import React, { useState, useImperativeHandle, type Ref, useEffect, useRef } from "react";
import { FileEditorPlainText } from "./file-editor-plain-text/file-editor-plain-text.tsx";
import { FileEditorPlainTextSkeleton } from "./file-editor-plain-text/file-editor-plain-text-skeleton.tsx";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { cn, sx } from "@/lib/utils.ts";
import { FileEditorDiff, FileEditorDiffNonCollab } from "./file-editor-diff/file-editor-diff.tsx";
import { useMutation, useQuery } from "convex/react";
import { app_convex_api } from "@/lib/app-convex-client.ts";
import type { app_convex_Doc, app_convex_Id } from "@/lib/app-convex-client.ts";
import {
	files_create_room_id,
	files_PresenceStore,
	files_resolve_effective_editor_view,
	type files_EditorView,
	type files_PendingTarget,
	type files_YjsRootKind,
} from "@/lib/files.ts";
import { ChevronLeft, ChevronRight, Sparkles } from "lucide-react";
import { MyButton } from "../../my-button.tsx";
import { MyIcon } from "../../my-icon.tsx";
import { MyIconButton } from "../../my-icon-button.tsx";
import { FileEditorRichTextSkeleton } from "./file-editor-rich-text/file-editor-rich-text-skeleton.tsx";
import {
	usePresence,
	usePresenceEnabled,
	usePresenceList,
	usePresenceSessions,
	usePresenceSessionsData,
} from "@/hooks/presence-hooks.ts";
import { CatchBoundary } from "@tanstack/react-router";
import { FileEditorError } from "./file-editor-error.tsx";
import { useFn } from "@/hooks/utils-hooks.ts";
import type { files_yjs_EditBlockReason } from "@/lib/files-yjs-provider.ts";
import { files_yjs_has_preloaded_snapshot } from "@/lib/files-yjs-snapshot.ts";

// #region pending updates floating
type FileEditorPendingUpdatesFloating_ClassNames =
	| "FileEditorPendingUpdatesFloating"
	| "FileEditorPendingUpdatesFloating-icon"
	| "FileEditorPendingUpdatesFloating-review-button"
	| "FileEditorPendingUpdatesFloating-review-pager"
	| "FileEditorPendingUpdatesFloating-review-pager-button"
	| "FileEditorPendingUpdatesFloating-review-pager-label";

export type FileEditorPendingUpdatesFloating_Props = {
	updatedAt?: number;
	showReviewButton: boolean;
	reviewPagerLabel: string;
	canNavigate: boolean;
	showLoadMore: boolean;
	isLoadingMore: boolean;
	onReviewChanges: () => void;
	onNavigatePrevious: () => void;
	onNavigateNext: () => void;
	onLoadMore: () => void;
};

export function FileEditorPendingUpdatesFloating(props: FileEditorPendingUpdatesFloating_Props) {
	const {
		showReviewButton,
		reviewPagerLabel,
		canNavigate,
		showLoadMore,
		isLoadingMore,
		onReviewChanges,
		onNavigatePrevious,
		onNavigateNext,
		onLoadMore,
	} = props;

	const handleClickReviewChanges = useFn(() => {
		onReviewChanges();
	});

	return (
		<div
			className={cn("FileEditorPendingUpdatesFloating" satisfies FileEditorPendingUpdatesFloating_ClassNames)}
			data-testid="pending-edits-banner"
		>
			<MyIcon
				className={cn("FileEditorPendingUpdatesFloating-icon" satisfies FileEditorPendingUpdatesFloating_ClassNames)}
			>
				<Sparkles />
			</MyIcon>
			Pending changes
			{showReviewButton && (
				<MyButton
					variant="accent"
					data-testid="review-changes-button"
					className={cn(
						"FileEditorPendingUpdatesFloating-review-button" satisfies FileEditorPendingUpdatesFloating_ClassNames,
					)}
					onClick={handleClickReviewChanges}
				>
					Review changes
				</MyButton>
			)}
			<div
				className={cn(
					"FileEditorPendingUpdatesFloating-review-pager" satisfies FileEditorPendingUpdatesFloating_ClassNames,
				)}
			>
				<MyIconButton
					variant="ghost-highlightable-alt"
					tooltip="Previous pending change"
					className={cn(
						"FileEditorPendingUpdatesFloating-review-pager-button" satisfies FileEditorPendingUpdatesFloating_ClassNames,
					)}
					disabled={!canNavigate}
					onClick={onNavigatePrevious}
				>
					<ChevronLeft />
				</MyIconButton>
				<span
					className={cn(
						"FileEditorPendingUpdatesFloating-review-pager-label" satisfies FileEditorPendingUpdatesFloating_ClassNames,
					)}
				>
					{reviewPagerLabel}
				</span>
				<MyIconButton
					variant="ghost-highlightable-alt"
					tooltip="Next pending change"
					className={cn(
						"FileEditorPendingUpdatesFloating-review-pager-button" satisfies FileEditorPendingUpdatesFloating_ClassNames,
					)}
					disabled={!canNavigate}
					onClick={onNavigateNext}
				>
					<ChevronRight />
				</MyIconButton>
			</div>
			{showLoadMore ? (
				<MyButton variant="ghost" disabled={isLoadingMore} onClick={onLoadMore}>
					{isLoadingMore ? "Loading…" : "Load more"}
				</MyButton>
			) : null}
		</div>
	);
}
// #endregion pending updates floating

// #region presence supplier

export type FileEditor_OnlineUser = {
	userId: string;
	isSelf: boolean;
	anagraphic: { displayName: string; avatarUrl?: string };
	color: string;
};

export type FileEditorPresenceSupplier_Props = {
	userId: string | null | undefined;
	target: files_PendingTarget;

	children: (props: {
		presenceStore: files_PresenceStore | null;
		onlineUsers: FileEditor_OnlineUser[];
	}) => React.ReactNode;
};

function FileEditorPresenceSupplier_Enabled(
	props: Omit<FileEditorPresenceSupplier_Props, "target"> & { target: Extract<files_PendingTarget, { kind: "saved" }> },
) {
	const { userId, target, children } = props;

	const { organizationId, workspaceId } = AppTenantProvider.useContext();

	const roomId = files_create_room_id({ organizationId, workspaceId, nodeId: target.id });

	const presence = usePresence({
		roomId: roomId,
		userId: userId ?? "",
	});

	const presenceSessions = usePresenceSessions({
		roomToken: presence.roomToken,
		userId: userId,
	});

	const presenceSessionsData = usePresenceSessionsData({
		roomToken: presence.roomToken,
	});

	const presenceList = usePresenceList({
		roomToken: presence.roomToken,
		userId: userId,
	});

	const setSessionDataMutation = useMutation(app_convex_api.presence.setSessionData);
	const setSessionDataDebounce = useRef<ReturnType<typeof setTimeout>>(undefined);
	const setSessionDataPending = useRef<{
		localSessionToken: string;
		data: Parameters<ConstructorParameters<typeof files_PresenceStore>[0]["onSetSessionData"]>[0];
	} | null>(null);

	const [presenceStoreState, setPresenceStoreState] = useState<{
		roomId: string;
		sessionId: string;
		store: files_PresenceStore;
	} | null>(null);
	const presenceStore =
		presenceStoreState?.roomId === roomId && presenceStoreState.sessionId === presence.sessionId
			? presenceStoreState.store
			: null;

	// Compute onlineUsers from presenceList (user-level, online only, self first)
	// Map userId -> color via presenceSessions and presenceSessionsData
	const userIdToColorMap = new Map<string, string>();
	if (presenceSessions && presenceSessionsData) {
		for (const session of presenceSessions) {
			const sessionColor = presenceSessionsData[session.sessionId]?.color;
			if (sessionColor && !userIdToColorMap.has(session.userId)) {
				userIdToColorMap.set(session.userId, sessionColor);
			}
		}
	}

	const onlineUsers =
		presenceList?.users
			.filter((user) => user.online)
			.map((user) => {
				return {
					userId: user.userId,
					isSelf: user.userId === userId,
					anagraphic: user.anagraphic,
					color: userIdToColorMap.get(user.userId) ?? "var(--color-base-1-10)", // fallback to CSS var
				};
			}) ?? [];

	const getCurrentSessionToken = useFn(() => presence.sessionToken);

	useEffect(() => {
		if (setSessionDataDebounce.current) {
			clearTimeout(setSessionDataDebounce.current);
			setSessionDataDebounce.current = undefined;
		}
		setSessionDataPending.current = null;

		// Reset on explicit presence identity changes so editor integrations never retain old-room cursors.
		setPresenceStoreState((previous) => {
			previous?.store.dispose();
			return null;
		});
	}, [roomId, presence.sessionId]);

	useEffect(() => {
		if (
			presenceSessions &&
			presenceList &&
			presenceSessionsData &&
			presence.sessionId &&
			presence.roomToken &&
			presence.sessionToken
		) {
			const localSessionIsPresent = presenceSessions.some((session) => session.sessionId === presence.sessionId);
			if (!localSessionIsPresent) {
				// Wait for Convex subscriptions to catch up to the successful heartbeat before
				// creating a cursor store for this local session.
				return;
			}

			if (presenceStore) {
				presenceStore.sync({
					sessionToken: presence.sessionToken,
					sessions: presenceSessions,
					sessionsData: presenceSessionsData,
					usersAnagraphics: presenceList.usersAnagraphics,
				});
			} else {
				const nextPresenceStore = new files_PresenceStore({
					data: {
						sessionToken: presence.sessionToken,
						sessions: presenceSessions,
						sessionsData: presenceSessionsData,
						usersAnagraphics: presenceList.usersAnagraphics,
					},
					localSessionId: presence.sessionId,
					onSetSessionData: (data) => {
						setSessionDataPending.current = {
							localSessionToken: nextPresenceStore.localSessionToken,
							data,
						};

						if (setSessionDataDebounce.current) return;

						setSessionDataDebounce.current = setTimeout(() => {
							const pending = setSessionDataPending.current;
							setSessionDataDebounce.current = undefined;
							setSessionDataPending.current = null;

							if (!pending) return;

							// Old editor cleanups can still update their old store during a route transition.
							// Only the currently connected local session is allowed to publish presence data.
							if (getCurrentSessionToken() !== pending.localSessionToken) return;

							setSessionDataMutation({
								sessionToken: pending.localSessionToken,
								data: pending.data,
							}).catch((error) => {
								console.error(error);
							});
						}, 550);
					},
				});
				setPresenceStoreState({ roomId, sessionId: presence.sessionId, store: nextPresenceStore });
			}
		}
	}, [
		presenceSessions,
		presenceList,
		presenceSessionsData,
		presence.sessionId,
		presence.roomToken,
		presence.sessionToken,
		presenceStore,
		roomId,
		setSessionDataMutation,
	]);

	return children({ presenceStore, onlineUsers });
}

function FileEditorPresenceSupplier_Disabled(props: FileEditorPresenceSupplier_Props) {
	const { userId, children } = props;

	const [presenceStore] = useState(() => {
		const localSessionId = crypto.randomUUID();
		const localUserId = userId ?? "presence-disabled-user";

		type FileEditorPresenceSupplier_Disabled_PresenceStoreData = ConstructorParameters<
			typeof files_PresenceStore
		>[0]["data"];

		return new files_PresenceStore({
			data: {
				sessionToken: "presence-disabled-session-token",
				sessions: [{ sessionId: localSessionId, userId: localUserId }],
				sessionsData: {
					[localSessionId]: {
						color: "var(--color-base-1-10)",
					},
				},
				usersAnagraphics: {
					[localUserId]: {
						displayName: "Presence disabled",
						avatarUrl: undefined,
					} as FileEditorPresenceSupplier_Disabled_PresenceStoreData["usersAnagraphics"][string],
				},
			},
			localSessionId,
			onSetSessionData: () => {},
		});
	});

	useEffect(() => {
		return () => {
			presenceStore.dispose();
		};
	}, [presenceStore]);

	return children({ presenceStore, onlineUsers: [] });
}

export function FileEditorPresenceSupplier(props: FileEditorPresenceSupplier_Props) {
	const presenceEnabled = usePresenceEnabled();

	if (!presenceEnabled || props.target.kind === "private") {
		return <FileEditorPresenceSupplier_Disabled {...props} />;
	}

	return <FileEditorPresenceSupplier_Enabled {...props} target={props.target} />;
}

// #endregion presence supplier

// #region file editor render
type FileEditorRender_Props = {
	previewRef?: Ref<Pick<FileEditor_Ref, "getPreviewSnapshot">>;
	isActive: boolean;
	target: files_PendingTarget;
	pendingUpdateId?: app_convex_Id<"files_pending_updates">;
	/** The node's document shape, from the route-resolved node; the diff editor dispatches on it. */
	rootKind: files_YjsRootKind;
	/**
	 * Monaco language for the node, derived from its content type via `files_monaco_language_id_of_content_type`.
	 */
	monacoLanguageId: string;
	/**
	 * Collaboration is off for this node: no Yjs document; the editors edit the stored string.
	 */
	nonCollaborative: boolean;
	/**
	 * The node's current content asset, for a node with collaboration off. The diff editor compares
	 * it with the proposal's base to detect a stale proposal. `null` for a collaborative node.
	 */
	committedAssetId: app_convex_Id<"files_r2_assets"> | null;
	/**
	 * Whether the caller has loaded the pending list that decides `pendingUpdateId`. While it is
	 * loading, the diff view of a node with collaboration off shows a skeleton instead of mounting
	 * the local-edits view and swapping it for the proposal one frame later.
	 */
	pendingUpdatesLoaded: boolean;
	yjsLastSequenceId?: app_convex_Id<"files_yjs_docs_last_sequences">;
	editorMode: FileEditor_Mode;
	editable: boolean;
	privateRequiredParents: NonNullable<FileEditor_Props["privateRequiredParents"]>;
	editBlockReason: files_yjs_EditBlockReason | null;
	topSafeArea?: number;
	presenceStore: files_PresenceStore | null;
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	serverSequence?: number;
	onDiffExit: () => void;
	onPreviewSnapshotChange?: () => void;
	onTargetChange?: (target: files_PendingTarget, options?: { keepReview: boolean }) => void;
	topStickyFloatingSlot?: React.ReactNode;
	topViewZoneSlot?: React.ReactNode;
};

function FileEditorRender(props: FileEditorRender_Props) {
	const {
		previewRef,
		isActive,
		target,
		pendingUpdateId,
		rootKind,
		monacoLanguageId,
		nonCollaborative,
		committedAssetId,
		pendingUpdatesLoaded,
		yjsLastSequenceId,
		editorMode,
		editable,
		editBlockReason,
		privateRequiredParents,
		topSafeArea,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		serverSequence,
		onDiffExit,
		onPreviewSnapshotChange,
		onTargetChange,
		topStickyFloatingSlot,
		topViewZoneSlot,
	} = props;

	if (!presenceStore) {
		if (editorMode === "diff_editor") {
			return <FileEditorDiffSkeleton />;
		}

		if (editorMode === "plain_text_editor") {
			return <FileEditorPlainTextSkeleton />;
		}

		return <FileEditorRichTextSkeleton />;
	}

	if (editorMode === "rich_text_editor") {
		// A file with collaboration turned off never has a Yjs sequence id, so this branch must
		// come before the skeleton check below or that skeleton would show forever.
		if (target.kind === "private" || nonCollaborative) {
			return (
				<FileEditorRichTextNonCollab
					target={target}
					editable={editable}
					privateRequiredParents={privateRequiredParents}
					editBlockReason={editBlockReason}
					presenceStore={presenceStore}
					commentsPortalHost={commentsPortalHost}
					toolbarPortalHost={toolbarPortalHost}
					topStickyFloatingSlot={topStickyFloatingSlot}
					onTargetChange={onTargetChange}
				/>
			);
		}

		if (!yjsLastSequenceId) {
			return <FileEditorRichTextSkeleton />;
		}

		return (
			<FileEditorRichText
				nodeId={target.id}
				yjsLastSequenceId={yjsLastSequenceId}
				editable={editable}
				editBlockReason={editBlockReason}
				presenceStore={presenceStore}
				commentsPortalHost={commentsPortalHost}
				toolbarPortalHost={toolbarPortalHost}
				topStickyFloatingSlot={topStickyFloatingSlot}
			/>
		);
	}

	if (editorMode === "diff_editor") {
		// A file with collaboration off reviews the agent's proposal when it has one. Wait for the
		// pending list before choosing, so the first frame does not mount the local-edits view.
		if (nonCollaborative && !pendingUpdatesLoaded) {
			return <FileEditorDiffSkeleton />;
		}

		// With no proposal, a file with collaboration off has no shared document to diff, so its
		// diff view compares the committed text with the member's local edits instead.
		if (target.kind === "saved" && nonCollaborative && pendingUpdateId == null) {
			return (
				<FileEditorDiffNonCollab
					key={target.id}
					ref={previewRef}
					isActive={isActive}
					nodeId={target.id}
					editable={editable}
					editBlockReason={editBlockReason}
					monacoLanguageId={monacoLanguageId}
					presenceStore={presenceStore}
					commentsPortalHost={commentsPortalHost}
					toolbarPortalHost={toolbarPortalHost}
					topSafeArea={topSafeArea}
					topStickyFloatingSlot={topStickyFloatingSlot}
					topViewZoneSlot={topViewZoneSlot}
					onPreviewSnapshotChange={onPreviewSnapshotChange}
				/>
			);
		}

		return (
			<FileEditorDiff
				key={`${target.kind}:${target.id}`}
				ref={previewRef}
				isActive={isActive}
				target={target}
				editable={editable}
				editBlockReason={editBlockReason}
				privateRequiredParents={privateRequiredParents}
				rootKind={rootKind}
				monacoLanguageId={monacoLanguageId}
				pendingUpdateId={pendingUpdateId}
				nonCollaborative={nonCollaborative}
				committedAssetId={committedAssetId}
				yjsLastSequenceId={yjsLastSequenceId}
				presenceStore={presenceStore}
				commentsPortalHost={commentsPortalHost}
				toolbarPortalHost={toolbarPortalHost}
				serverSequence={serverSequence}
				topSafeArea={topSafeArea}
				onExit={onDiffExit}
				onPreviewSnapshotChange={onPreviewSnapshotChange}
				onTargetChange={onTargetChange}
				topStickyFloatingSlot={topStickyFloatingSlot}
				topViewZoneSlot={topViewZoneSlot}
			/>
		);
	}

	return (
		<FileEditorPlainText
			ref={previewRef}
			isActive={isActive}
			target={target}
			privateRequiredParents={privateRequiredParents}
			yjsLastSequenceId={yjsLastSequenceId}
			editable={editable}
			editBlockReason={editBlockReason}
			monacoLanguageId={monacoLanguageId}
			nonCollaborative={nonCollaborative}
			presenceStore={presenceStore}
			commentsPortalHost={commentsPortalHost}
			toolbarPortalHost={toolbarPortalHost}
			serverSequence={serverSequence}
			topSafeArea={topSafeArea}
			topStickyFloatingSlot={topStickyFloatingSlot}
			topViewZoneSlot={topViewZoneSlot}
			onPreviewSnapshotChange={onPreviewSnapshotChange}
			onTargetChange={onTargetChange}
		/>
	);
}
// #endregion file editor render

// #region root
export type FileEditor_Mode = files_EditorView;

export type FileEditor_ClassNames =
	| "FileEditor"
	| "FileEditor-layout-embedded"
	| "FileEditor-layout-route"
	| "FileEditor-mode-diff"
	| "FileEditor-mode-plain-text"
	| "FileEditor-mode-rich-text"
	| "FileEditor-editor-area";

type FileEditor_CssVars = {
	"--FileEditor-top-safe-area": string;
};

type FileEditorInner_Props = {
	previewRef?: Ref<Pick<FileEditor_Ref, "getPreviewSnapshot">>;
	isActive: boolean;
	target: files_PendingTarget;
	privateCanEdit?: boolean;
	privateRequiredParents?: FileEditor_Props["privateRequiredParents"];
	writeBlockedReason: files_yjs_EditBlockReason | null;
	pendingUpdateId?: app_convex_Id<"files_pending_updates">;
	rootKind: files_YjsRootKind;
	monacoLanguageId: string;
	/**
	 * Collaboration is off for this node: no Yjs document; the editors edit the stored string.
	 */
	nonCollaborative: boolean;
	/**
	 * The node's current content asset, for a node with collaboration off. The diff editor compares
	 * it with the proposal's base to detect a stale proposal. `null` for a collaborative node.
	 */
	committedAssetId: app_convex_Id<"files_r2_assets"> | null;
	/**
	 * Whether the caller has loaded the pending list that decides `pendingUpdateId`. While it is
	 * loading, the diff view of a node with collaboration off shows a skeleton instead of mounting
	 * the local-edits view and swapping it for the proposal one frame later.
	 */
	pendingUpdatesLoaded: boolean;
	yjsLastSequenceId?: app_convex_Id<"files_yjs_docs_last_sequences">;
	serverSequence?: number;
	editorMode: FileEditor_Mode;
	topSafeArea?: number;
	presenceStore: files_PresenceStore | null;
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	onEditorModeChange: (mode: FileEditor_Mode, options?: { replace?: boolean }) => void;
	onAutomaticEditorModeChange?: FileEditor_Props["onEditorModeChange"];
	onPreviewSnapshotChange?: () => void;
	onTargetChange?: (target: files_PendingTarget, options?: { keepReview: boolean }) => void;
	onDiffExit?: () => void;
	topStickyFloatingSlot?: React.ReactNode;
	topViewZoneSlot?: React.ReactNode;
};

function FileEditorInner(props: FileEditorInner_Props) {
	const {
		previewRef,
		isActive,
		target,
		privateCanEdit,
		privateRequiredParents,
		writeBlockedReason,
		pendingUpdateId,
		rootKind,
		monacoLanguageId,
		nonCollaborative,
		committedAssetId,
		pendingUpdatesLoaded,
		yjsLastSequenceId,
		serverSequence,
		editorMode,
		topSafeArea,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		onEditorModeChange,
		onAutomaticEditorModeChange,
		onPreviewSnapshotChange,
		onTargetChange,
		onDiffExit,
		topStickyFloatingSlot,
		topViewZoneSlot,
	} = props;

	// The route already clamps the view it puts in the URL, but a folder's README is opened by the
	// folder view with the folder's own mode. Clamp here too so no caller can mount the rich editor
	// on a document shape that has no rich text.
	const effectiveEditorMode = files_resolve_effective_editor_view({
		requestedView: editorMode,
		rootKind,
	});

	// Keep editing off while the current user's effective write permission loads.
	const { membershipId } = AppTenantProvider.useContext();
	const savedCanWrite = useQuery(
		app_convex_api.files_tree.get_current_user_file_write_permission,
		target.kind === "saved" ? { membershipId, nodeId: target.id } : "skip",
	);
	const canWrite = target.kind === "private" ? privateCanEdit : savedCanWrite;
	const editBlockReason = canWrite === false ? (writeBlockedReason ?? "permission") : null;
	const editable = canWrite === true;

	// A proposal on a file with collaboration off has no live-file view to fall back to. When its
	// doc goes away while the diff view shows it (Save or Discard in the toolbar, a pending row
	// action, another tab), leave the diff view instead of showing two equal panes with a Save
	// button. The rule lives here and not in `FileEditorDiff`: the chooser below unmounts that
	// component in the same render that drops the doc, before any effect of its own could run.
	// Remember the shown proposal in state (the "previous props" pattern `files-search-input.tsx`
	// uses too), so "no proposal yet" and "the proposal just went away" can be told apart.
	// The exit checks the mode and not `nonCollaborative`: turning collaboration on from the review
	// deletes the proposal and flips the flag in one update, and the view must leave then too.
	const inDiffView = effectiveEditorMode === "diff_editor";
	const targetKey = `${target.kind}:${target.id}`;
	const [shownProposal, setShownProposal] = useState<{
		targetKey: string;
		pendingUpdateId: app_convex_Id<"files_pending_updates">;
	} | null>(null);
	if (!inDiffView) {
		if (shownProposal !== null) {
			setShownProposal(null);
		}
	} else if (
		target.kind === "saved" &&
		nonCollaborative &&
		pendingUpdateId != null &&
		(shownProposal?.targetKey !== targetKey || shownProposal.pendingUpdateId !== pendingUpdateId)
	) {
		setShownProposal({ targetKey, pendingUpdateId });
	} else if (shownProposal !== null && shownProposal.targetKey !== targetKey) {
		// Another node with no proposal: the remembered proposal belongs to the node before it.
		// Forget it, or a later return to that node would exit its diff view as "went away".
		setShownProposal(null);
	}
	const proposalWentAway = inDiffView && pendingUpdateId == null && shownProposal?.targetKey === targetKey;
	const renderHostRef = useRef<HTMLDivElement>(null);

	const handleDiffExit = useFn(() => {
		// Leaving the diff goes back to the node's own default editor, not always the rich editor:
		// a plain-text node has no rich view.
		// Replace the review entry so Back cannot reopen a proposal that is gone.
		// A hidden editor can finish a review without selecting its tab again.
		(onAutomaticEditorModeChange ?? onEditorModeChange)(
			rootKind === "plain_text" ? "plain_text_editor" : "rich_text_editor",
			{ replace: true },
		);
		onDiffExit?.();
	});

	const handleCatchBoundaryError = useFn((err: unknown) => {
		console.error("[FileEditorInner]", err);
	});

	const getCatchBoundaryResetKey = useFn(() => 0);
	const hasTopSafeArea = topSafeArea != null && topSafeArea > 0;

	const renderHostStyle =
		effectiveEditorMode === "rich_text_editor"
			? !hasTopSafeArea
				? {
						flex: "0 0 auto",
						minHeight: 0,
						height: "max-content",
						/** required for sticky descendants to work */
						overflow: "visible",
					}
				: {
						flex: "1 0 auto",
						minHeight: "100%",
						height: "max-content",
						/** required for sticky descendants to work */
						overflow: "visible",
					}
			: {
					flex: "1 1 auto",
					minHeight: 0,
					height: "100%",
				};

	const editorModeClass =
		effectiveEditorMode === "rich_text_editor"
			? ("FileEditor-mode-rich-text" satisfies FileEditor_ClassNames)
			: effectiveEditorMode === "plain_text_editor"
				? ("FileEditor-mode-plain-text" satisfies FileEditor_ClassNames)
				: ("FileEditor-mode-diff" satisfies FileEditor_ClassNames);

	// Leave the diff view once the proposal is gone. `shownProposal` is cleared by the render block
	// above when the mode changes, not here: clearing it now would mount the local-edits view for
	// the render before the URL change lands.
	useEffect(() => {
		if (!proposalWentAway) return;

		handleDiffExit();
		// The toolbar button the member pressed went away with the view, so focus fell to the page
		// body. Take it to the editor host, so the next Tab reaches the editor that mounts next.
		if (isActive && document.activeElement === document.body) {
			renderHostRef.current?.focus();
		}
	}, [proposalWentAway, handleDiffExit, isActive]);

	return (
		<div
			className={cn(
				"FileEditor" satisfies FileEditor_ClassNames,
				hasTopSafeArea
					? ("FileEditor-layout-route" satisfies FileEditor_ClassNames)
					: ("FileEditor-layout-embedded" satisfies FileEditor_ClassNames),
				editorModeClass,
			)}
			style={sx({
				"--FileEditor-top-safe-area": `${topSafeArea ?? 0}px`,
			} satisfies Partial<FileEditor_CssVars>)}
			role="region"
			aria-label="File editor"
		>
			<div
				className={cn("FileEditor-editor-area" satisfies FileEditor_ClassNames)}
				style={effectiveEditorMode === "rich_text_editor" ? undefined : { overflowY: "visible" }}
			>
				<CatchBoundary
					getResetKey={getCatchBoundaryResetKey}
					errorComponent={FileEditorError}
					onCatch={handleCatchBoundaryError}
				>
					<div ref={renderHostRef} tabIndex={-1} style={renderHostStyle}>
						{/*
							Show the skeleton from the doc going away until the exit below lands, so the
							local-edits diff view never mounts in between.
							*/}
						{proposalWentAway ? (
							<FileEditorDiffSkeleton />
						) : target.kind === "saved" &&
						  !nonCollaborative &&
						  effectiveEditorMode === "rich_text_editor" &&
						  savedCanWrite === undefined &&
						  files_yjs_has_preloaded_snapshot({ membershipId, nodeId: target.id }) ? (
							// Wait for the access answer so startup does not replace a temporary read-only provider.
							<FileEditorRichTextSkeleton />
						) : (
							<FileEditorRender
								previewRef={previewRef}
								isActive={isActive}
								target={target}
								pendingUpdateId={pendingUpdateId}
								rootKind={rootKind}
								monacoLanguageId={monacoLanguageId}
								nonCollaborative={nonCollaborative}
								committedAssetId={committedAssetId}
								pendingUpdatesLoaded={pendingUpdatesLoaded}
								editorMode={effectiveEditorMode}
								editable={editable}
								editBlockReason={editBlockReason}
								// A saved file has no private parent folders.
								privateRequiredParents={privateRequiredParents ?? []}
								topSafeArea={topSafeArea}
								presenceStore={presenceStore}
								commentsPortalHost={commentsPortalHost}
								toolbarPortalHost={toolbarPortalHost}
								serverSequence={serverSequence}
								yjsLastSequenceId={yjsLastSequenceId}
								onDiffExit={handleDiffExit}
								onPreviewSnapshotChange={onPreviewSnapshotChange}
								onTargetChange={onTargetChange}
								topStickyFloatingSlot={topStickyFloatingSlot}
								topViewZoneSlot={topViewZoneSlot}
							/>
						)}
					</div>
				</CatchBoundary>
			</div>
		</div>
	);
}

export type FileEditor_PreviewSnapshot = {
	text: string;
	sourceKind: "editor_draft" | "proposed_changes";
	isDirty: boolean;
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	target: files_PendingTarget;
	rootKind: files_YjsRootKind;
	yjsLastSequenceId: app_convex_Id<"files_yjs_docs_last_sequences"> | null;
	pendingUpdate: Pick<app_convex_Doc<"files_pending_updates">, "_id" | "target" | "revision" | "content"> | null;
};

export type FileEditor_Ref = {
	getMode: () => FileEditor_Mode;
	getPreviewSnapshot: () => FileEditor_PreviewSnapshot | null;
};

export type FileEditor_Props = {
	ref?: Ref<FileEditor_Ref>;
	isActive?: boolean;
	target: files_PendingTarget | null | undefined;
	privateCanEdit?: boolean;
	/**
	 * The parent folder drafts the screen shows for a private file, root first. Save sends them, and the
	 * server refuses when they changed since. Leave it out for a saved file.
	 */
	privateRequiredParents?: Array<{ pendingUpdateId: app_convex_Id<"files_pending_updates">; reviewedRevision: number }>;
	writeBlockedReason: files_yjs_EditBlockReason | null;
	pendingUpdateId?: app_convex_Id<"files_pending_updates">;
	/** The node's document shape, from the route-resolved node the caller already holds. */
	rootKind: files_YjsRootKind;
	/**
	 * Monaco language for the node, derived from its content type via `files_monaco_language_id_of_content_type`.
	 */
	monacoLanguageId: string;
	/**
	 * Collaboration is off for this node: no Yjs document; the editors edit the stored string.
	 */
	nonCollaborative: boolean;
	/**
	 * The node's current content asset, for a node with collaboration off. The diff editor compares
	 * it with the proposal's base to detect a stale proposal. `null` for a collaborative node.
	 */
	committedAssetId: app_convex_Id<"files_r2_assets"> | null;
	/**
	 * Whether the caller has loaded the pending list that decides `pendingUpdateId`. While it is
	 * loading, the diff view of a node with collaboration off shows a skeleton instead of mounting
	 * the local-edits view and swapping it for the proposal one frame later.
	 */
	pendingUpdatesLoaded: boolean;
	yjsLastSequenceId?: app_convex_Id<"files_yjs_docs_last_sequences">;
	serverSequence?: number;
	editorMode: FileEditor_Mode;
	topSafeArea?: number;
	presenceStore: files_PresenceStore | null;
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	onEditorModeChange: (mode: FileEditor_Mode, options?: { replace?: boolean }) => void;
	onAutomaticEditorModeChange?: FileEditor_Props["onEditorModeChange"];
	onPreviewSnapshotChange?: () => void;
	onTargetChange?: (target: files_PendingTarget, options?: { keepReview: boolean }) => void;
	topStickyFloatingSlot?: React.ReactNode;
	topViewZoneSlot?: React.ReactNode;
};

export function FileEditor(props: FileEditor_Props) {
	const {
		ref,
		isActive = true,
		target,
		privateCanEdit,
		privateRequiredParents,
		writeBlockedReason,
		pendingUpdateId,
		rootKind,
		monacoLanguageId,
		nonCollaborative,
		committedAssetId,
		pendingUpdatesLoaded,
		yjsLastSequenceId,
		serverSequence,
		editorMode,
		topSafeArea,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		onEditorModeChange,
		onAutomaticEditorModeChange,
		onPreviewSnapshotChange,
		onTargetChange,
		topStickyFloatingSlot,
		topViewZoneSlot,
	} = props;

	const { membershipId } = AppTenantProvider.useContext();
	const previewRef = useRef<Pick<FileEditor_Ref, "getPreviewSnapshot"> | null>(null);
	const getPreviewSnapshot = useFn(() => {
		const snapshot = previewRef.current?.getPreviewSnapshot();
		return snapshot?.membershipId === membershipId &&
			snapshot.target.kind === target?.kind &&
			snapshot.target.id === target?.id &&
			snapshot.rootKind === rootKind
			? snapshot
			: null;
	});

	useImperativeHandle(
		ref,
		() => ({
			getMode: () => editorMode,
			getPreviewSnapshot,
		}),
		[editorMode, getPreviewSnapshot],
	);

	return target ? (
		<FileEditorInner
			key={`${membershipId}:${target.kind}:${target.id}`}
			previewRef={previewRef}
			isActive={isActive}
			target={target}
			privateCanEdit={privateCanEdit}
			privateRequiredParents={privateRequiredParents}
			writeBlockedReason={writeBlockedReason}
			pendingUpdateId={pendingUpdateId}
			rootKind={rootKind}
			monacoLanguageId={monacoLanguageId}
			nonCollaborative={nonCollaborative}
			committedAssetId={committedAssetId}
			pendingUpdatesLoaded={pendingUpdatesLoaded}
			serverSequence={serverSequence}
			yjsLastSequenceId={yjsLastSequenceId}
			editorMode={editorMode}
			topSafeArea={topSafeArea}
			presenceStore={presenceStore}
			commentsPortalHost={commentsPortalHost}
			toolbarPortalHost={toolbarPortalHost}
			onEditorModeChange={onEditorModeChange}
			onAutomaticEditorModeChange={onAutomaticEditorModeChange}
			onPreviewSnapshotChange={onPreviewSnapshotChange}
			onTargetChange={onTargetChange}
			topStickyFloatingSlot={topStickyFloatingSlot}
			topViewZoneSlot={topViewZoneSlot}
		/>
	) : (
		<div>No document selected</div>
	);
}
// #endregion root

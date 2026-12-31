import "./file-node-view.css";

import { AppAuthProvider } from "@/components/app-auth.tsx";
import { AppHotkeysProvider } from "@/components/app-hotkeys.tsx";
import { FileEditorSidebar } from "@/components/files/file-editor/file-editor-sidebar/file-editor-sidebar.tsx";
import { FileEditorPresence } from "@/components/files/file-editor/file-editor-presence.tsx";
import { FileEditorDiff } from "@/components/files/file-editor/file-editor-diff/file-editor-diff.tsx";
import { FileEditorDiffSkeleton } from "@/components/files/file-editor/file-editor-diff/file-editor-diff-skeleton.tsx";
import { FILE_EDITOR_SIDEBAR_TAB_ID_PENDING } from "@/components/files/file-editor/file-editor-sidebar/file-editor-sidebar-pending-strip.tsx";
import {
	FileEditor,
	FileEditorPendingUpdatesFloating,
	FileEditorPresenceSupplier,
	type FileEditor_Mode,
	type FileEditor_OnlineUser,
	type FileEditorPresenceSupplier_Props,
	type FileEditor_Props,
	type FileEditor_Ref,
} from "@/components/files/file-editor/file-editor.tsx";
import { FileHtmlPreview, type FileHtmlPreview_Source } from "./file-html-preview.tsx";
import { FileDraftRecovery } from "./file-draft-recovery.tsx";
import { FilePendingNotice, FileRestoreFolder } from "./file-pending-notice.tsx";
import { FileImagePreview } from "../file-image-preview.tsx";
import { FilesBrowser } from "./files-browser.tsx";
import {
	FileNodeViewFolderCreateNodeModal,
	type FileNodeViewFolderCreateNodeModal_Ref,
} from "./file-node-view-folder-create-node-modal.tsx";
import { FilesSidebarToggle } from "../files-sidebar-toggle.tsx";
import { FilesArchiveModal, type FilesArchiveModal_Node } from "../files-archive-modal.tsx";
import { FilesShareModal } from "../files-share-modal.tsx";
import { FilesPropertiesModal } from "../files-properties-modal.tsx";
import { FilesClipboardMenuItems, FilesClipboardProvider } from "../files-clipboard.tsx";
import { CopyPathIcon } from "@/components/copy-path-icon.tsx";
import { MainAppHeaderBillingIndicator } from "@/components/main-app-header-billing-indicator.tsx";
import { MainAppSidebarToggle } from "@/components/main-app-sidebar-toggle.tsx";
import { MyButton, MyButtonIcon } from "@/components/my-button.tsx";
import { MyCheckboxButton, MyCheckboxButtonContent, MyCheckboxButtonLabel } from "@/components/my-checkbox-button.tsx";
import { MyFloatingSurface } from "@/components/my-floating-surface.tsx";
import {
	MyGridTable,
	MyGridTableBody,
	MyGridTableCell,
	MyGridTableColumnHeader,
	MyGridTableHeader,
	MyGridTableRow,
} from "@/components/my-grid-table.tsx";
import { MyIconButton, MyIconButtonIcon } from "@/components/my-icon-button.tsx";
import { MyIcon } from "@/components/my-icon.tsx";
import { MyInput, MyInputArea, MyInputControl } from "@/components/my-input.tsx";
import { MyLink, MyLinkIcon } from "@/components/my-link.tsx";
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
import { TextMonospaceBlock } from "@/components/monospace-block/monospace-block-text.tsx";
import { MyPopover, MyPopoverContent, MyPopoverTrigger } from "@/components/my-popover.tsx";
import { MyTooltip, MyTooltipContent, MyTooltipTrigger } from "@/components/my-tooltip.tsx";
import {
	MyMenu,
	MyMenuItem,
	MyMenuItemContent,
	MyMenuItemContentIcon,
	MyMenuItemContentPrimary,
	MyMenuItemContentSecondary,
	MyMenuItemsGroup,
	MyMenuItemsGroupText,
	MyMenuPopover,
	MyMenuPopoverContent,
	MyMenuTrigger,
} from "@/components/my-menu.tsx";
import { MyPanel, MyPanelGroup, MyPanelResizeHandle } from "@/components/my-resizable-panel-group.tsx";
import {
	MySearchSelect,
	MySearchSelectItem,
	MySearchSelectList,
	MySearchSelectPopover,
	MySearchSelectPopoverContent,
	MySearchSelectPopoverScrollableArea,
	MySearchSelectSearch,
	MySearchSelectTrigger,
} from "@/components/my-search-select.tsx";
import { MySeparator } from "@/components/my-separator.tsx";
import { MySkeleton } from "@/components/my-skeleton.tsx";
import { MySpinner } from "@/components/my-spinner.tsx";
import { PluginsUiFrame, type PluginsUiFrame_Props, type PluginsUiFrame_Ref } from "@/components/plugins-ui-frame.tsx";
import {
	files_metadata_catalog_key_prefixes,
	files_metadata_catalog_MANUAL_FIELD_HINT_MESSAGE,
	files_metadata_catalog_typed_keys,
	useFilesMetadataFolderKeys,
} from "@/hooks/files-metadata-catalog-hooks.ts";
import { useDebounce, useFn } from "@/hooks/utils-hooks.ts";
import {
	useFilesSortedChildren,
	files_merge_sorted_streams,
	type useFilesSortedChildren_Wanted,
} from "@/hooks/files-search-hooks.ts";
import { useFilesSavedView } from "@/hooks/files-saved-view-hooks.ts";
import { useFilesPaginatedQuery } from "@/hooks/files-paginated-query-hooks.ts";
import { useFilesPendingUpdates } from "@/hooks/files-pending-list-hooks.ts";
import { useCachedQuery } from "@/hooks/convex-hooks.ts";
import { useFileNodeActivities } from "@/lib/activities.ts";
import { app_convex, app_convex_api, type app_convex_Doc, type app_convex_Id } from "@/lib/app-convex-client.ts";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { AppActivitiesProvider } from "@/lib/app-activities-context.tsx";
import { useAiChatUiContextPluginSource, useAiChatUiContextWrite } from "@/lib/ai-chat-ui-context.ts";
import { FilesTreeProvider } from "@/lib/files-tree-context.tsx";
import { format_relative_time } from "@/lib/date.ts";
import type { AppClassName, AppElementId } from "@/lib/dom-utils.ts";
import { file_editor_get_content_too_large_message } from "@/lib/file-editor.ts";
import { files_truncate_path_segments } from "@/lib/file-paths.ts";
import {
	files_ROOT_ID,
	files_FILE_NODE_DRAG_DATA_TRANSFER_TYPE,
	files_build_private_review_selection,
	files_can_move_node_between_restricted_scopes,
	files_collect_protected_descendant_ids,
	files_download_blob,
	files_editable_text_content_type_of,
	files_format_size,
	files_get_archive_disabled_reason,
	files_get_read_only_capabilities,
	files_get_read_only_row_labels,
	files_get_signed_download_serving,
	files_get_upload_pipeline_state,
	files_monaco_language_id_of_content_type,
	files_node_has_editable_text_content,
	files_PENDING_MOVE_ACCESS_NOTE,
	files_pending_update_has_content,
	files_resolve_effective_editor_view,
	type files_EditorView,
	type files_PendingTarget,
	type files_VisibleEntry,
	type files_SpecialFileName,
	type files_VisibleTreeNode,
	type files_YjsRootKind,
} from "@/lib/files.ts";
import { app_local_storage_set_value, useAppLocalStorageStateValue } from "@/lib/storage.ts";
import { global_custom_event_dispatch, useGlobalCustomEvent } from "@/lib/global-event.tsx";
import { APP_FONT_FAMILY } from "@/lib/ui.tsx";
import { url_path_file_by_node_id } from "@/lib/urls.ts";
import { cn, copy_to_clipboard, sx } from "@/lib/utils.ts";
import { combine } from "@atlaskit/pragmatic-drag-and-drop/combine";
import { draggable, dropTargetForElements } from "@atlaskit/pragmatic-drag-and-drop/element/adapter";
import { measureNaturalWidth, prepareWithSegments } from "@chenglou/pretext";
import { CatchBoundary, Link, type ErrorComponentProps } from "@tanstack/react-router";
import { useConvex, useQueries, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { compareValues } from "convex/values";
import {
	Archive,
	ArrowDownWideNarrow,
	ArrowUpNarrowWide,
	BookOpen,
	ChevronDown,
	CircleAlert,
	Columns3,
	Download,
	EllipsisVertical,
	ExternalLink,
	EyeOff,
	FileDigit,
	FilePlus,
	FileText,
	Folder,
	FolderOpen,
	FolderPlus,
	Hash,
	Home,
	Info,
	Link2,
	ListFilter,
	Lock,
	LockKeyhole,
	PanelLeftOpen,
	Users,
} from "lucide-react";
import React, { createContext, memo, use, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import { createPortal } from "react-dom";
import type { ImperativePanelHandle } from "react-resizable-panels";
import { z } from "zod";
import { toast } from "sonner";
import { FilesOpenTrashMenuItem } from "../files-sidebar-archive.tsx";
import { FilesSidebar } from "../files-sidebar.tsx";
import {
	FileNodeViewFolderFilterBar,
	type FileNodeViewFolderFilterBar_Props,
	type FileNodeViewFolderFilterBar_Ref,
} from "./file-node-view-folder-filter-bar.tsx";
import {
	files_metadata_catalog_lower,
	files_metadata_FRONTMATTER_FIELD_PREFIX,
	files_metadata_METADATA_FIELD_PREFIX,
} from "../../../../shared/files-metadata.ts";
import {
	files_folder_table_query_field_text,
	files_folder_table_query_format_text_value,
	files_folder_table_query_parse,
	files_folder_table_query_to_filter,
	files_folder_table_query_to_sort,
	files_folder_table_query_with_sort,
} from "../../../../shared/files-folder-table-query.ts";
import {
	files_sort_DEFAULT,
	files_sort_field_is_built_in,
	files_sort_field_is_valid,
	type files_sort_Clause,
	type files_sort_Sort,
} from "../../../../shared/files-sort.ts";
import {
	files_table_DEFAULT_COLUMNS,
	files_table_filter_order_field,
	files_table_MAX_COLUMNS,
	files_table_updated_by_text,
	type files_table_Filter,
} from "../../../../shared/files-table.ts";
import { plugins_list_file_view_matches } from "../../../../shared/plugins.ts";
import { users_SYSTEM_AUTHOR } from "../../../../shared/users.ts";

type FileNodeViewResolvedNode = NonNullable<
	FunctionReturnType<typeof app_convex_api.files_tree.get_file_node_for_membership>
>;

function get_breadcrumb_path(fileNodesList: files_VisibleTreeNode[] | undefined, nodeId: string | null | undefined) {
	if (!fileNodesList || !nodeId || nodeId === files_ROOT_ID) {
		return [];
	}

	const path: files_VisibleTreeNode[] = [];
	let currentId = nodeId;
	const nodesMap = new Map<string, files_VisibleTreeNode>();

	for (const node of fileNodesList) {
		nodesMap.set(node._id, node);
		if (node._id === nodeId) {
			currentId = node._id;
		}
	}

	while (currentId !== files_ROOT_ID) {
		const node = nodesMap.get(currentId);
		if (!node) {
			break;
		}

		path.unshift(node);
		currentId = node.parentId;
	}

	return path;
}

function can_move_file_node_to_parent(args: {
	fileNodesList: files_VisibleTreeNode[] | undefined;
	fileNodeId: app_convex_Id<"files_nodes">;
	targetParentId: app_convex_Doc<"files_nodes">["parentId"];
	canManageRestrictedScope: (scopeNodeId: app_convex_Id<"files_nodes">) => boolean;
}) {
	const fileNode = args.fileNodesList?.find((candidate) => candidate._id === args.fileNodeId);
	if (!fileNode || fileNode.archiveOperationId !== null) {
		return false;
	}
	if (fileNode._id === args.targetParentId || fileNode.parentId === args.targetParentId) {
		return false;
	}

	const targetParent =
		args.targetParentId === files_ROOT_ID
			? undefined
			: args.fileNodesList?.find((candidate) => candidate._id === args.targetParentId);
	if (
		!files_can_move_node_between_restricted_scopes({
			nodeId: fileNode._id,
			sourceRestrictedScopeNodeId: fileNode.restrictedScopeNodeId,
			targetRestrictedScopeNodeId: targetParent?.restrictedScopeNodeId ?? null,
			canManageRestrictedScope: args.canManageRestrictedScope,
		})
	) {
		return false;
	}

	let nextParentId = args.targetParentId;
	while (nextParentId !== files_ROOT_ID) {
		if (nextParentId === fileNode._id) {
			return false;
		}

		const nextParent = args.fileNodesList?.find((candidate) => candidate._id === nextParentId);
		if (!nextParent) {
			return false;
		}

		nextParentId = nextParent.parentId;
	}

	return true;
}

type FileNodeViewFolderExplorerDragData = Record<string, unknown> & {
	type: typeof files_FILE_NODE_DRAG_DATA_TRANSFER_TYPE;
	fileNodeId: app_convex_Id<"files_nodes">;
};

function is_file_node_view_folder_explorer_drag_data(
	data: Record<string | symbol, unknown>,
): data is FileNodeViewFolderExplorerDragData {
	return data.type === files_FILE_NODE_DRAG_DATA_TRANSFER_TYPE && typeof data.fileNodeId === "string";
}

const FILE_NODE_VIEW_TOOLBAR_EDITOR_ACTIONS_ID = "app_file_node_view_toolbar_editor_actions" satisfies AppElementId;
const FILE_NODE_VIEW_TOP_SAFE_AREA = 44;

// #region header
type FileNodeViewHeaderBreadcrumbPath_ClassNames =
	| "FileNodeViewHeaderBreadcrumbPath"
	| "FileNodeViewHeaderBreadcrumbPath-list"
	| "FileNodeViewHeaderBreadcrumbPath-segment"
	| "FileNodeViewHeaderBreadcrumbPath-current"
	| "FileNodeViewHeaderBreadcrumbPath-current-arrow"
	| "FileNodeViewHeaderBreadcrumbPath-current-tip-name"
	| "FileNodeViewHeaderBreadcrumbPath-current-tip-hint";

type FileNodeViewHeaderBreadcrumbPath_Crumb = {
	id: string;
	name: string;
	/**
	 * Which route param the crumb's link sets: `nodeId` for a saved node, `pendingNodeId` for a
	 * pending one.
	 */
	target: "saved" | "private";
};

type FileNodeViewHeaderBreadcrumbPath_Props = {
	/** Lands on the open file's crumb button, so the Archive dialog can give focus back to it. */
	currentRef: RefObject<HTMLButtonElement | null>;
	/** The path of the open file, root-first. The last crumb is the open file itself. */
	crumbs: FileNodeViewHeaderBreadcrumbPath_Crumb[];
	filesSidebarOpen: boolean;
	/** The `MyMenuPopover` of the open file's crumb. The header owns its actions. */
	currentMenu: ReactNode;
};

// Pretext measures with these values so resize work never calls `getComputedStyle`. Every crumb is
// a `MyButton` surface (the links through `MyLinkSurface`, the open file's crumb as the menu
// trigger), so one font covers them all: `.MyButton` in my-button.css sets weight 500 and size
// 0.875rem (14px). Keep these in sync with that rule.
const BREADCRUMB_FONT = `500 14px ${APP_FONT_FAMILY}`;
const BREADCRUMB_LETTER_SPACING = 0;
// Every crumb lands on 8px each side: `components` beats `common_components`, so the breadcrumb's
// `6px 8px` wins over the variant's `8px 12px`. Do not "correct" this to 24.
const BREADCRUMB_SEGMENT_PADDING_X = 16;
// The menu arrow after the open file's name: the 12px icon from
// `.FileNodeViewHeaderBreadcrumbPath-current-arrow` plus the crumb's 4px `gap`. Keep in sync with that CSS.
const BREADCRUMB_CURRENT_ARROW_WIDTH = 16;
// The `gap` of `.FileNodeViewHeader-start` and the `gap` of the two breadcrumb lists.
const BREADCRUMB_START_GAP = 8;
const BREADCRUMB_LIST_GAP = 4;

/**
 * The crumbs of the open file: the ancestors as links in one scrolling group, then the open file's
 * crumb as a menu trigger. One ladder call shortens every label so the row fits the header.
 */
const FileNodeViewHeaderBreadcrumbPath = memo(function FileNodeViewHeaderBreadcrumbPath(
	props: FileNodeViewHeaderBreadcrumbPath_Props,
) {
	const { currentRef, crumbs, filesSidebarOpen, currentMenu } = props;

	const { organizationName, workspaceName } = AppTenantProvider.useContext();

	const ancestors = crumbs.slice(0, -1);
	const current = crumbs[crumbs.length - 1];
	// One string, so the effect below depends on a primitive. File names never contain `/`.
	const path = crumbs.map((crumb) => crumb.name).join("/");

	const groupRef = useRef<HTMLLIElement>(null);
	const listRef = useRef<HTMLOListElement>(null);
	const currentItemRef = useRef<HTMLLIElement>(null);
	// The shortened label of each crumb, in `crumbs` order. Empty until the first measurement, so
	// every read falls back to the crumb's name. Right after a navigation it still holds the previous
	// path's labels for one render; the layout effect replaces them before paint.
	const [labels, setLabels] = useState<string[]>([]);
	const currentLabel = labels[ancestors.length] ?? current.name;

	// Tab focus scrolls a crumb into the group only when the crumb is fully hidden. A crumb cut at
	// the edge keeps its focus ring cut, so bring every focused crumb fully into the scroll port.
	const handleListFocus = (event: React.FocusEvent<HTMLOListElement>) => {
		event.target.scrollIntoView({ block: "nearest", inline: "nearest" });
	};

	useLayoutEffect(() => {
		const groupElement = groupRef.current;
		const listElement = listRef.current;
		const breadcrumbElement = groupElement?.parentElement;
		const startElement = breadcrumbElement?.closest<HTMLElement>(
			`.${"FileNodeViewHeader-start" satisfies FileNodeViewHeader_ClassNames}`,
		);
		if (!groupElement || !listElement || !breadcrumbElement || !startElement) {
			return;
		}

		let cancelled = false;

		const updateLabels = () => {
			const segments = path.split("/");
			let next = segments;

			// Skip the measurement while the header is not laid out (hidden, or the happy-dom tests).
			if (startElement.clientWidth > 0) {
				// Read a box with the DOM only when its width is set by the layout: the sidebar toggles,
				// the home link, the icon buttons and the `/` separators. A crumb box follows its label,
				// so reading it would feed the shortening back into its own input, and the row could
				// never grow back. Pretext measures the crumbs instead.
				let fixedWidth = BREADCRUMB_START_GAP * (startElement.children.length - 1);
				for (const child of startElement.children) {
					if (child !== breadcrumbElement) {
						fixedWidth += child.getBoundingClientRect().width;
					}
				}
				fixedWidth += BREADCRUMB_LIST_GAP * (breadcrumbElement.children.length - 1);
				for (const item of breadcrumbElement.children) {
					if (item !== groupElement && item !== currentItemRef.current) {
						fixedWidth += item.getBoundingClientRect().width;
					}
				}
				fixedWidth += BREADCRUMB_LIST_GAP * Math.max(0, listElement.children.length - 1);
				for (const item of listElement.children) {
					// The `/` separators between the ancestor crumbs.
					if (item.getAttribute("aria-hidden") === "true") {
						fixedWidth += item.getBoundingClientRect().width;
					}
				}
				// `clientWidth` is an integer while rects and Pretext widths are fractional. Erring
				// small only shortens one character early.
				const available = startElement.clientWidth - fixedWidth - 1;

				// Pretext caches canvas `measureText` per segment, but `prepareWithSegments` re-segments
				// on every call. `files_truncate_path_segments` measures unchanged labels many times in
				// one pass, so keep one map per pass. The map is dropped after the pass, so it needs no
				// eviction.
				const widths = new Map<string, number>();
				const measureLabelWidth = (label: string) => {
					const cached = widths.get(label);
					if (cached !== undefined) return cached;

					const width = measureNaturalWidth(
						prepareWithSegments(label, BREADCRUMB_FONT, {
							letterSpacing: BREADCRUMB_LETTER_SPACING,
							whiteSpace: "normal",
						}),
					);
					widths.set(label, width);
					return width;
				};

				// Measure only the crumb boxes. `fixedWidth` above already counts every gap and separator.
				next = files_truncate_path_segments({
					segments,
					collapse: "keep",
					fits: (candidateLabels) => {
						// Only the open file's crumb has the arrow, and it is always there.
						let used = BREADCRUMB_CURRENT_ARROW_WIDTH;
						for (const label of candidateLabels) {
							used += measureLabelWidth(label) + BREADCRUMB_SEGMENT_PADDING_X;
						}
						return used <= available;
					},
				});
			}

			if (cancelled) return;

			// Bail out when nothing changed, so a window drag does not re-render on every pixel.
			setLabels((previous) =>
				previous.length === next.length && previous.every((label, index) => label === next[index]) ? previous : next,
			);
		};

		updateLabels();

		// The width of `-start` changes when the header or the switch group changes (the billing
		// indicator appearing, presence avatars), never when the labels change, so the observer
		// cannot re-fire on its own output. Never observe the ancestors group or a crumb box.
		const resizeObserver =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(() => {
						updateLabels();
					});
		resizeObserver?.observe(startElement);
		void document.fonts?.ready.then(() => updateLabels());

		return () => {
			cancelled = true;
			resizeObserver?.disconnect();
		};
		// The sidebar toggle buttons sit inside `-start` and appear or disappear without `-start`
		// changing width, so the effect must also run on `filesSidebarOpen`.
	}, [path, filesSidebarOpen]);

	return (
		<>
			{/* Keep the ancestors in a nested list so they scroll as one group while the open file name
			    and the buttons stay put. Render the wrapper even with no ancestors, so the measurement
			    always has its element. */}
			<li
				ref={groupRef}
				className={cn("FileNodeViewHeaderBreadcrumbPath" satisfies FileNodeViewHeaderBreadcrumbPath_ClassNames)}
			>
				<ol
					ref={listRef}
					className={cn("FileNodeViewHeaderBreadcrumbPath-list" satisfies FileNodeViewHeaderBreadcrumbPath_ClassNames)}
					onFocus={handleListFocus}
				>
					{ancestors.map((crumb, index) => {
						const label = labels[index] ?? crumb.name;

						return (
							<React.Fragment key={crumb.id}>
								<li>
									{/* Keep this wrapper mounted even when the name fits. Adding it only after the
									    label shortens would remount the link and drop focus during a resize.
									    The tip repeats the name, so it only renders once the visible label is shorter.
									    Show it immediately. The pointer is already on the short label.
									    Force the tip closed while the name fits. The code that hides the tip lives in the
									    content, so once the content unmounts nothing else closes it. A tip opened by focus
									    would then show again by itself the next time the label shortens. */}
									<MyTooltip timeout={0} placement="bottom" open={label === crumb.name ? false : undefined}>
										<MyTooltipTrigger>
											<MyLink
												className={cn(
													"FileNodeViewHeaderBreadcrumbPath-segment" satisfies FileNodeViewHeaderBreadcrumbPath_ClassNames,
												)}
												to="/w/$organizationName/$workspaceName/files"
												params={{ organizationName, workspaceName }}
												// Keep `q` (functional form) so the URL stays in step with the sidebar search box.
												search={(prev) => ({
													...prev,
													// The table bar belongs to the node it was made for.
													filter: undefined,
													view_q: undefined,
													columns: undefined,
													nodeId: crumb.target === "saved" ? crumb.id : undefined,
													pendingNodeId: crumb.target === "private" ? crumb.id : undefined,
													view: undefined,
													fileView: undefined,
												})}
												variant="button-ghost-highlightable"
												// `aria-label` keeps the full name readable next to the shortened text.
												aria-label={crumb.name}
											>
												{label}
											</MyLink>
										</MyTooltipTrigger>
										{label !== crumb.name ? <MyTooltipContent unmountOnHide>{crumb.name}</MyTooltipContent> : null}
									</MyTooltip>
								</li>
								{index < ancestors.length - 1 && <li aria-hidden="true">/</li>}
							</React.Fragment>
						);
					})}
				</ol>
			</li>
			{/* Keep the separator before the open file outside the scroller so it never scrolls away. */}
			{ancestors.length > 0 && <li aria-hidden="true">/</li>}
			{/* Mark which crumb is the open file. Playwriter finds it by this attribute. */}
			<li ref={currentItemRef} aria-current="page">
				<MyMenu placement="bottom-end">
					{/* Unlike the ancestor crumbs, this tip always renders, because it also says what a click
					    does. A shortened label adds the full name above that hint and shows the tip at once,
					    since the pointer is already on the short label. A label that fits keeps the normal
					    tooltip delay.
					    The tip closes when the menu takes focus. Hover could still show it again if the
					    pointer leaves and comes back while the menu is open, so skip hover while the menu
					    button is expanded. */}
					<MyTooltip timeout={currentLabel === current.name ? undefined : 0} placement="bottom">
						<MyTooltipTrigger showOnHover={(event) => event.currentTarget.getAttribute("aria-expanded") !== "true"}>
							<MyMenuTrigger>
								<MyButton
									ref={currentRef}
									className={cn(
										"FileNodeViewHeaderBreadcrumbPath-current" satisfies FileNodeViewHeaderBreadcrumbPath_ClassNames,
									)}
									variant="ghost-highlightable"
									aria-label={current.name}
								>
									{currentLabel}
									<MyButtonIcon
										className={
											"FileNodeViewHeaderBreadcrumbPath-current-arrow" satisfies FileNodeViewHeaderBreadcrumbPath_ClassNames
										}
										aria-hidden
									>
										<ChevronDown />
									</MyButtonIcon>
								</MyButton>
							</MyMenuTrigger>
						</MyTooltipTrigger>
						<MyTooltipContent unmountOnHide>
							{currentLabel !== current.name ? (
								<span
									className={
										"FileNodeViewHeaderBreadcrumbPath-current-tip-name" satisfies FileNodeViewHeaderBreadcrumbPath_ClassNames
									}
								>
									{current.name}
								</span>
							) : null}
							<span
								className={
									"FileNodeViewHeaderBreadcrumbPath-current-tip-hint" satisfies FileNodeViewHeaderBreadcrumbPath_ClassNames
								}
							>
								Click for file actions
							</span>
						</MyTooltipContent>
					</MyTooltip>
					{currentMenu}
				</MyMenu>
			</li>
		</>
	);
});

type FileNodeViewHeader_ClassNames =
	| "FileNodeViewHeader"
	| "FileNodeViewHeader-start"
	| "FileNodeViewHeader-sidebars-actions"
	| "FileNodeViewHeader-breadcrumb"
	| "FileNodeViewHeader-breadcrumb-home"
	| "FileNodeViewHeader-breadcrumb-segment-current"
	| "FileNodeViewHeader-switch-group";

type FileNodeViewHeader_Props = {
	selectedNodeId: string | null | undefined;
	privateView?: FileNodeViewPrivateView;
	fileNodesList: files_VisibleTreeNode[] | undefined;
	protectedDescendantIds: ReadonlySet<app_convex_Id<"files_nodes">>;
	filesSidebarOpen: boolean;
	showFileControls: boolean;
	onlineUsers: FileEditor_OnlineUser[];
	onNavigateNode: (nodeId: typeof files_ROOT_ID | app_convex_Id<"files_nodes">) => void;
};

const FileNodeViewHeader = memo(function FileNodeViewHeader(props: FileNodeViewHeader_Props) {
	const {
		selectedNodeId,
		privateView,
		fileNodesList,
		protectedDescendantIds,
		filesSidebarOpen,
		showFileControls,
		onlineUsers,
		onNavigateNode,
	} = props;

	const { membershipId, organizationName, workspaceName } = AppTenantProvider.useContext();

	const breadcrumbPath = get_breadcrumb_path(fileNodesList, selectedNodeId);
	const crumbs: FileNodeViewHeaderBreadcrumbPath_Crumb[] = privateView
		? [
				// Saved folders above the pending chain, root-first. `get_breadcrumb_path` stops at the first
				// folder the user cannot read, exactly as it does for a saved node.
				...get_breadcrumb_path(fileNodesList, privateView.savedParentId).map((node) => ({
					id: node._id,
					name: node.name,
					target: "saved" as const,
				})),
				// The entry's own pending folders, root-first. Their name is the last path segment; `path`
				// starts with a slash.
				...privateView.requiredParents.map((parent) => ({
					id: parent.target.id,
					name: parent.path.slice(parent.path.lastIndexOf("/") + 1),
					target: "private" as const,
				})),
				{ id: privateView.entry.node._id, name: privateView.entry.node.name, target: "private" },
			]
		: breadcrumbPath.map((node) => ({ id: node._id, name: node.name, target: "saved" }));

	const currentNode = breadcrumbPath.at(-1);
	// Restricted anywhere at or above this node, so the button says "restricted" for a file inside a
	// restricted folder too. The dialog is what explains where the restriction comes from. `null` means
	// nothing restricts it, and the two other values say whether this node is the one carrying the
	// restriction or is only inside one.
	const restrictedState =
		currentNode?.restrictedScopeNodeId == null
			? null
			: currentNode.restrictedScopeNodeId === currentNode._id
				? "self"
				: "inherited";

	// Same gate as the sidebar row menu. `parentCanWrite` does not take part in `canArchiveOrRestore`,
	// so pass the node's own answer and the call reads like the row's.
	const canArchive =
		!!currentNode &&
		currentNode.archiveOperationId === null &&
		files_get_read_only_capabilities({
			canWrite: currentNode.canWrite,
			parentCanWrite: currentNode.canWrite,
			hasVisibleProtectedDescendant: protectedDescendantIds.has(currentNode._id),
		}).canArchiveOrRestore;

	const [shareNodeId, setShareNodeId] = useState<app_convex_Id<"files_nodes"> | null>(null);
	const [propertiesNodeId, setPropertiesNodeId] = useState<app_convex_Id<"files_nodes"> | null>(null);
	/** The node the Archive dialog is about, or `null` while it is closed. */
	const [archiveNode, setArchiveNode] = useState<FilesArchiveModal_Node | null>(null);
	const currentCrumbRef = useRef<HTMLButtonElement>(null);

	const handleShareClick = useFn(() => {
		if (currentNode) {
			setShareNodeId(currentNode._id);
		}
	});

	const handleShareModalClose = useFn(() => {
		setShareNodeId(null);
	});

	const handlePropertiesClick = useFn(() => {
		if (currentNode) {
			setPropertiesNodeId(currentNode._id);
		}
	});

	const handlePropertiesModalClose = useFn(() => {
		setPropertiesNodeId(null);
	});

	const handleRevealInSidebar = useFn(() => {
		if (!currentNode) return;
		global_custom_event_dispatch("files::reveal_node", { membershipId, nodeId: currentNode._id });
	});

	const handleDuplicateTab = useFn(() => {
		window.open(window.location.href, "_blank", "noopener");
	});

	const handleCopyPath = useFn(() => {
		const path = privateView ? privateView.entry.path : currentNode?.path;
		if (!path) return;
		copy_to_clipboard({ text: path }).catch((error) => {
			console.error("[FileNodeViewHeader.handleCopyPath] Failed to copy path", { error, path });
		});
	});

	const handleCopyLink = useFn(() => {
		// A pending entry has no saved node to link to, so copy the page URL that opens it.
		const link = privateView
			? window.location.href
			: currentNode
				? `${window.location.origin}${url_path_file_by_node_id({ organizationName, workspaceName, nodeId: currentNode._id })}`
				: null;
		if (!link) return;
		copy_to_clipboard({ text: link }).catch((error) => {
			console.error("[FileNodeViewHeader.handleCopyLink] Failed to copy link", { error, link });
		});
	});

	const handleCopyNodeId = useFn(() => {
		const nodeId = privateView ? privateView.entry.node._id : currentNode?._id;
		if (!nodeId) return;
		copy_to_clipboard({ text: nodeId }).catch((error) => {
			console.error("[FileNodeViewHeader.handleCopyNodeId] Failed to copy node id", { error, nodeId });
		});
	});

	const handleArchive = useFn(() => {
		if (!currentNode || !canArchive) return;
		setArchiveNode({ _id: currentNode._id, name: currentNode.name, path: currentNode.path, kind: currentNode.kind });
	});

	const handleArchiveModalClose = useFn(() => {
		setArchiveNode(null);
	});

	const handleArchived = useFn(() => {
		setArchiveNode(null);
		// The open node is gone. Leave the user on the root, as the sidebar's archive does.
		onNavigateNode(files_ROOT_ID);
	});

	// The menu of the open file's crumb. The crumb component renders the trigger; the actions live
	// here because the header already holds the node and its handlers.
	const currentMenu = (
		<MyMenuPopover>
			<MyMenuPopoverContent>
				<MyMenuItemsGroup>
					{/* A pending entry has no tree row, and an archived node's row is hidden from the tree, so
					    there is nothing to reveal. */}
					{!privateView && currentNode?.archiveOperationId === null && (
						<MyMenuItem hideOnClick onClick={handleRevealInSidebar}>
							<MyMenuItemContent>
								<MyMenuItemContentIcon>
									<PanelLeftOpen />
								</MyMenuItemContentIcon>
								<MyMenuItemContentPrimary>Reveal in sidebar</MyMenuItemContentPrimary>
							</MyMenuItemContent>
						</MyMenuItem>
					)}
					{!privateView && currentNode?.kind === "folder" && currentNode.archiveOperationId === null && (
						<FilesOpenTrashMenuItem folderId={currentNode._id} />
					)}
					{/* The browser's Duplicate tab: the page as it is now, in a new tab. Read the URL at
					    click time, so a `view` or `q` change that did not re-render the header still comes
					    along. Browsers allow `window.open` inside a click handler, so a popup blocker does
					    not stop it. */}
					<MyMenuItem hideOnClick onClick={handleDuplicateTab}>
						<MyMenuItemContent>
							<MyMenuItemContentIcon>
								<ExternalLink />
							</MyMenuItemContentIcon>
							<MyMenuItemContentPrimary>Duplicate tab</MyMenuItemContentPrimary>
						</MyMenuItemContent>
					</MyMenuItem>
				</MyMenuItemsGroup>
				<MyMenuItemsGroup separator>
					{/* A pending entry has no saved node to show properties for. */}
					{!privateView && (
						<MyMenuItem
							hideOnClick
							data-file-read-only={currentNode?.readOnly ?? undefined}
							onClick={handlePropertiesClick}
						>
							<MyMenuItemContent>
								<MyMenuItemContentIcon>
									<Info />
								</MyMenuItemContentIcon>
								<MyMenuItemContentPrimary>Properties</MyMenuItemContentPrimary>
							</MyMenuItemContent>
						</MyMenuItem>
					)}
					<MyMenuItem hideOnClick onClick={handleCopyPath}>
						<MyMenuItemContent>
							<MyMenuItemContentIcon>
								<CopyPathIcon />
							</MyMenuItemContentIcon>
							<MyMenuItemContentPrimary>Copy path</MyMenuItemContentPrimary>
						</MyMenuItemContent>
					</MyMenuItem>
					<MyMenuItem hideOnClick onClick={handleCopyLink}>
						<MyMenuItemContent>
							<MyMenuItemContentIcon>
								<Link2 />
							</MyMenuItemContentIcon>
							<MyMenuItemContentPrimary>Copy link</MyMenuItemContentPrimary>
						</MyMenuItemContent>
					</MyMenuItem>
					<MyMenuItem hideOnClick onClick={handleCopyNodeId}>
						<MyMenuItemContent>
							<MyMenuItemContentIcon>
								<Hash />
							</MyMenuItemContentIcon>
							<MyMenuItemContentPrimary>Copy node id</MyMenuItemContentPrimary>
						</MyMenuItemContent>
					</MyMenuItem>
				</MyMenuItemsGroup>
				{canArchive && (
					<MyMenuItemsGroup separator>
						<MyMenuItem variant="destructive" hideOnClick onClick={handleArchive}>
							<MyMenuItemContent>
								<MyMenuItemContentIcon>
									<Archive />
								</MyMenuItemContentIcon>
								<MyMenuItemContentPrimary>Move to Trash</MyMenuItemContentPrimary>
							</MyMenuItemContent>
						</MyMenuItem>
					</MyMenuItemsGroup>
				)}
			</MyMenuPopoverContent>
		</MyMenuPopover>
	);

	return (
		<div className={cn("FileNodeViewHeader" satisfies FileNodeViewHeader_ClassNames)}>
			<div className={cn("FileNodeViewHeader-start" satisfies FileNodeViewHeader_ClassNames)}>
				{!filesSidebarOpen && (
					<div className={cn("FileNodeViewHeader-sidebars-actions" satisfies FileNodeViewHeader_ClassNames)}>
						<MainAppSidebarToggle variant="ghost-highlightable" tooltip="Open app sidebar" />
						<FilesSidebarToggle variant="ghost-highlightable" tooltip="Open files sidebar" />
					</div>
				)}

				<ol className={cn("FileNodeViewHeader-breadcrumb" satisfies FileNodeViewHeader_ClassNames)}>
					{privateView ? (
						<>
							<li>
								<MyLink
									aria-label="Home"
									className={cn("FileNodeViewHeader-breadcrumb-home" satisfies FileNodeViewHeader_ClassNames)}
									to="/w/$organizationName/$workspaceName/files"
									params={{ organizationName, workspaceName }}
									search={(prev) => ({
										...prev,
										filter: undefined,
										view_q: undefined,
										columns: undefined,
										nodeId: files_ROOT_ID,
										pendingNodeId: undefined,
										view: undefined,
										fileView: undefined,
									})}
									variant="button-icon-ghost-highlightable"
									tooltip="Home"
								>
									<MyLinkIcon aria-hidden>
										<Home />
									</MyLinkIcon>
								</MyLink>
							</li>
							<li aria-hidden="true">/</li>
							<FileNodeViewHeaderBreadcrumbPath
								currentRef={currentCrumbRef}
								crumbs={crumbs}
								filesSidebarOpen={filesSidebarOpen}
								currentMenu={currentMenu}
							/>
						</>
					) : selectedNodeId && breadcrumbPath.length > 0 ? (
						<>
							<li>
								<MyLink
									aria-label="Home"
									className={cn("FileNodeViewHeader-breadcrumb-home" satisfies FileNodeViewHeader_ClassNames)}
									to="/w/$organizationName/$workspaceName/files"
									params={{ organizationName, workspaceName }}
									// Keep `q` so the URL stays in step with the still-filled sidebar search box.
									// Drop `view` so the target node opens on its own default editor.
									search={(prev) => ({
										...prev,
										filter: undefined,
										view_q: undefined,
										columns: undefined,
										nodeId: files_ROOT_ID,
										pendingNodeId: undefined,
										view: undefined,
										fileView: undefined,
									})}
									variant="button-icon-ghost-highlightable"
									tooltip="Home"
								>
									<MyLinkIcon aria-hidden>
										<Home />
									</MyLinkIcon>
								</MyLink>
							</li>
							{/* Separators are list items too: an `ol` may own only `li`, and a screen reader
							    should not read the slashes out. */}
							<li aria-hidden="true">/</li>
							<FileNodeViewHeaderBreadcrumbPath
								currentRef={currentCrumbRef}
								crumbs={crumbs}
								filesSidebarOpen={filesSidebarOpen}
								currentMenu={currentMenu}
							/>
							{/* One button with two faces: the lock says the answer at a glance, and opening it is
							    how you change the answer. `data-file-restricted` carries the same values the sidebar
							    row uses, except the sidebar only ever marks the node holding the restriction while
							    this also reports `"inherited"` for a file inside a restricted folder. */}
							<li>
								<MyIconButton
									variant="ghost-highlightable"
									tooltip={restrictedState ? "Restricted. Manage who can open this" : "Share"}
									aria-label={
										restrictedState ? `Sharing for ${currentNode?.name}, restricted` : `Share ${currentNode?.name}`
									}
									data-file-restricted={restrictedState ?? undefined}
									onClick={handleShareClick}
								>
									<MyIconButtonIcon>{restrictedState ? <Lock /> : <Users />}</MyIconButtonIcon>
								</MyIconButton>
							</li>
						</>
					) : (
						<li className={cn("FileNodeViewHeader-breadcrumb-segment-current" satisfies FileNodeViewHeader_ClassNames)}>
							<Home size={16} />
							<span>Home</span>
						</li>
					)}
				</ol>
			</div>

			<div className={cn("FileNodeViewHeader-switch-group" satisfies FileNodeViewHeader_ClassNames)}>
				{showFileControls && <FileEditorPresence users={onlineUsers} />}
				<MainAppHeaderBillingIndicator />
			</div>

			<FilesShareModal nodeId={shareNodeId} onClose={handleShareModalClose} />
			<FilesPropertiesModal
				nodeId={propertiesNodeId}
				nodeName={currentNode?.name ?? "file"}
				nodeKind={currentNode?.kind ?? "file"}
				returnFocusRef={currentCrumbRef}
				onClose={handlePropertiesModalClose}
			/>
			<FilesArchiveModal
				nodes={archiveNode ? [archiveNode] : null}
				returnFocusRef={currentCrumbRef}
				onClose={handleArchiveModalClose}
				onArchived={handleArchived}
			/>
		</div>
	);
});

type FileNodeViewHeaderPortal_Props = FileNodeViewHeader_Props;

const FileNodeViewHeaderPortal = memo(function FileNodeViewHeaderPortal(props: FileNodeViewHeaderPortal_Props) {
	const headerPortalElement = document.getElementById("app_main_header_content" satisfies AppElementId);

	return headerPortalElement ? createPortal(<FileNodeViewHeader {...props} />, headerPortalElement) : null;
});
// #endregion header

// #region top floating status
type FileNodeViewTopFloating_ClassNames =
	| "FileNodeViewTopFloating"
	| "FileNodeViewTopFloating-activity"
	| "FileNodeViewTopFloating-activity-icon"
	| "FileNodeViewTopFloating-activity-icon-failed"
	| "FileNodeViewTopFloating-activity-message"
	| "FileNodeViewTopFloating-content-too-large"
	| "FileNodeViewTopFloating-content-too-large-icon"
	| "FileNodeViewTopFloating-content-too-large-message"
	| "FileNodeViewTopFloating-read-only"
	| "FileNodeViewTopFloating-read-only-icon"
	| "FileNodeViewTopFloating-read-only-message";

type FileNodeViewTopFloating_Props = {
	nodeId: app_convex_Id<"files_nodes"> | null;
	spaceId: app_convex_Id<"files_nodes"> | null;
	/** Byte size recorded by `files_nodes.contentTooLargeByteSize`, or `null` while the content fits. */
	contentTooLargeByteSize: number | null;
	readOnlyMessage: string | null;
	pendingSlot: React.ReactNode;
};

// The single floating surface of the sticky row: the node's activity status, durable content
// warnings and the pending-updates controls, split by separators like the toolbar. Subscribes to
// one node's activities slice, so the parent view never re-renders on feed traffic.
const FileNodeViewTopFloating = memo(function FileNodeViewTopFloating(props: FileNodeViewTopFloating_Props) {
	const { nodeId, contentTooLargeByteSize, readOnlyMessage, pendingSlot } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const convex = useConvex();
	const activities = useFileNodeActivities({ membershipId, nodeId, spaceId: props.spaceId });
	// Show running work first. Finished plugin runs belong in Notifications.
	const activity =
		activities.find((item) => item.finishedAt === undefined) ??
		activities.find(
			(item) =>
				item.source.kind !== "plugin_run" &&
				(item.status === "failed" || item.status === "partial" || item.status === "timed_out"),
		) ??
		null;

	const handleDismiss = useFn((activityId: app_convex_Id<"activities">) => {
		if (!activity?.controls.canDismiss) return;

		convex
			.mutation(app_convex_api.activities.archive_activity, { membershipId, activityId })
			.then((result) => {
				if (result._nay) {
					console.error("[FileNodeViewTopFloating.handleDismiss] Failed to archive activity", { result });
				}
			})
			.catch((error) => {
				console.error("[FileNodeViewTopFloating.handleDismiss] Unexpected archive error", {
					error,
					activityId,
				});
			});
	});

	// Carries the measured size on purpose, unlike the editor toolbar live regions, which say the
	// same thing for every size so they do not speak on each keystroke. This size only changes when
	// a materialization run fails, which is at most every 30 seconds, and a user who is trimming
	// the file needs to hear whether the number is going down.
	const contentTooLargeMessage =
		contentTooLargeByteSize == null ? null : file_editor_get_content_too_large_message(contentTooLargeByteSize);

	if (!activity && !contentTooLargeMessage && !readOnlyMessage && !pendingSlot) {
		return null;
	}

	// "" means the producer set no per-target text; fall back to the activity title.
	const targetMessage = activity
		? activity.targets.find((target) => target.id === nodeId)?.message || undefined
		: undefined;
	const message = activity
		? activity.finishedAt === undefined
			? (targetMessage ?? activity.title)
			: activity.status === "timed_out"
				? "Timed out"
				: (activity.errorMessage ?? targetMessage ?? activity.title)
		: null;

	return (
		<MyFloatingSurface
			className={"FileNodeViewTopFloating" satisfies FileNodeViewTopFloating_ClassNames}
			role="status"
			aria-live="polite"
		>
			{readOnlyMessage ? (
				<div className={"FileNodeViewTopFloating-read-only" satisfies FileNodeViewTopFloating_ClassNames}>
					<MyIcon className={"FileNodeViewTopFloating-read-only-icon" satisfies FileNodeViewTopFloating_ClassNames}>
						<LockKeyhole aria-hidden />
					</MyIcon>
					<span className={"FileNodeViewTopFloating-read-only-message" satisfies FileNodeViewTopFloating_ClassNames}>
						{readOnlyMessage}
					</span>
				</div>
			) : null}
			{readOnlyMessage && activity ? <MySeparator orientation="vertical" /> : null}
			{activity ? (
				<div className={"FileNodeViewTopFloating-activity" satisfies FileNodeViewTopFloating_ClassNames}>
					{activity.finishedAt === undefined ? (
						<MySpinner
							className={"FileNodeViewTopFloating-activity-icon" satisfies FileNodeViewTopFloating_ClassNames}
							size="16px"
							aria-label="Running"
						/>
					) : (
						<MyIcon
							className={cn(
								"FileNodeViewTopFloating-activity-icon" satisfies FileNodeViewTopFloating_ClassNames,
								"FileNodeViewTopFloating-activity-icon-failed" satisfies FileNodeViewTopFloating_ClassNames,
							)}
						>
							<CircleAlert />
						</MyIcon>
					)}
					<span
						className={"FileNodeViewTopFloating-activity-message" satisfies FileNodeViewTopFloating_ClassNames}
						title={activity.title}
					>
						{message}
					</span>
					{activity.controls.canDismiss ? (
						<MyButton variant="ghost" onClick={() => handleDismiss(activity._id)}>
							Dismiss
						</MyButton>
					) : null}
				</div>
			) : null}
			{(readOnlyMessage || activity) && contentTooLargeMessage ? <MySeparator orientation="vertical" /> : null}
			{contentTooLargeMessage ? (
				<div className={"FileNodeViewTopFloating-content-too-large" satisfies FileNodeViewTopFloating_ClassNames}>
					<MyIcon
						className={"FileNodeViewTopFloating-content-too-large-icon" satisfies FileNodeViewTopFloating_ClassNames}
					>
						<CircleAlert />
					</MyIcon>
					<span
						className={"FileNodeViewTopFloating-content-too-large-message" satisfies FileNodeViewTopFloating_ClassNames}
						title={contentTooLargeMessage}
					>
						{contentTooLargeMessage}
					</span>
				</div>
			) : null}
			{(readOnlyMessage || activity || contentTooLargeMessage) && pendingSlot ? (
				<MySeparator orientation="vertical" />
			) : null}
			{pendingSlot}
		</MyFloatingSurface>
	);
});
// #endregion top floating status

// #region file editor
type FileNodeViewFileEditor_Props = {
	ref?: React.Ref<FileEditor_Ref>;
	isActive?: boolean;
	nodeId: app_convex_Id<"files_nodes">;
	writeBlockedReason: files_VisibleTreeNode["writeBlockedReason"];
	pendingUpdateId?: app_convex_Id<"files_pending_updates">;
	rootKind: FileEditor_Props["rootKind"];
	monacoLanguageId: FileEditor_Props["monacoLanguageId"];
	nonCollaborative: FileEditor_Props["nonCollaborative"];
	committedAssetId: FileEditor_Props["committedAssetId"];
	pendingUpdatesLoaded: FileEditor_Props["pendingUpdatesLoaded"];
	serverSequence?: number;
	yjsLastSequenceId?: app_convex_Id<"files_yjs_docs_last_sequences">;
	editorMode: FileEditor_Mode;
	topSafeArea?: number;
	presenceStore: FileEditor_Props["presenceStore"];
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	onEditorModeChange: (mode: FileEditor_Mode, options?: { replace?: boolean }) => void;
	onAutomaticEditorModeChange?: FileEditor_Props["onEditorModeChange"];
	onPreviewSnapshotChange?: () => void;
	topViewZoneSlot?: React.ReactNode;
};

const FileNodeViewFileEditor = memo(function FileNodeViewFileEditor(props: FileNodeViewFileEditor_Props) {
	const {
		ref,
		isActive,
		nodeId,
		writeBlockedReason,
		pendingUpdateId,
		rootKind,
		monacoLanguageId,
		nonCollaborative,
		committedAssetId,
		pendingUpdatesLoaded,
		serverSequence,
		yjsLastSequenceId,
		editorMode,
		topSafeArea,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		onEditorModeChange,
		onAutomaticEditorModeChange,
		onPreviewSnapshotChange,
		topViewZoneSlot,
	} = props;

	return (
		<FileEditor
			ref={ref}
			isActive={isActive}
			target={{ kind: "saved", id: nodeId }}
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
			topViewZoneSlot={topViewZoneSlot}
		/>
	);
});

// #endregion file editor

// #region view select
type FileNodeViewViewSelect_ClassNames =
	| "FileNodeViewViewSelect-trigger"
	| "FileNodeViewViewSelect-popover"
	| "FileNodeViewViewSelect-search"
	| "FileNodeViewViewSelect-item"
	| "FileNodeViewViewSelect-empty";

type FileNodeViewViewSelect_Props = {
	options: { value: string; label: string }[];
	value: string;
	onValueChange: (value: string) => void;
};

const FileNodeViewViewSelect = memo(function FileNodeViewViewSelect(props: FileNodeViewViewSelect_Props) {
	const { options, value, onValueChange } = props;

	const [searchText, setSearchText] = useState("");

	// Never crash on a stale value: the owner resets it on the next render.
	const selectedOption = options.find((option) => option.value === value) ?? { value, label: value };
	const normalizedSearchText = searchText.trim().toLowerCase();
	const shownOptions = options.filter((option) => option.label.toLowerCase().includes(normalizedSearchText));

	const handleOpenChange = useFn((open: boolean) => {
		if (!open) {
			setSearchText("");
		}
	});

	return (
		<MySearchSelect value={value} setValue={onValueChange} setOpen={handleOpenChange}>
			{/* Closed-trigger typeahead must not start a preview or plugin session. */}
			<MySearchSelectTrigger aria-label={`View: ${selectedOption.label}`} typeahead={false}>
				<MyButton
					type="button"
					variant="outline"
					className={"FileNodeViewViewSelect-trigger" satisfies FileNodeViewViewSelect_ClassNames}
				>
					<span>View: {selectedOption.label}</span>
				</MyButton>
			</MySearchSelectTrigger>
			<MySearchSelectPopover
				aria-label="File views"
				className={"FileNodeViewViewSelect-popover" satisfies FileNodeViewViewSelect_ClassNames}
			>
				<MySearchSelectPopoverScrollableArea>
					<MySearchSelectPopoverContent>
						<MySearchSelectSearch
							className={"FileNodeViewViewSelect-search" satisfies FileNodeViewViewSelect_ClassNames}
							aria-label="Search views"
							placeholder="Search views"
							value={searchText}
							onChange={(event) => setSearchText(event.currentTarget.value)}
						/>
						<MySearchSelectList aria-label="File views">
							{shownOptions.map((option) => (
								<MySearchSelectItem
									key={option.value}
									value={option.value}
									className={"FileNodeViewViewSelect-item" satisfies FileNodeViewViewSelect_ClassNames}
								>
									{option.label}
								</MySearchSelectItem>
							))}
						</MySearchSelectList>
						{shownOptions.length === 0 && (
							<div role="status" className={"FileNodeViewViewSelect-empty" satisfies FileNodeViewViewSelect_ClassNames}>
								No views found
							</div>
						)}
					</MySearchSelectPopoverContent>
				</MySearchSelectPopoverScrollableArea>
			</MySearchSelectPopover>
		</MySearchSelect>
	);
});

function get_editor_view_options(rootKind: files_YjsRootKind) {
	const options: { value: FileEditor_Mode; label: string }[] = [];
	if (rootKind === "rich_text") {
		options.push({ value: "rich_text_editor", label: "Rich text" });
	}

	options.push(
		{ value: "plain_text_editor", label: rootKind === "rich_text" ? "Markdown" : "Code" },
		{ value: "diff_editor", label: "Review changes" },
	);

	return options;
}
// #endregion view select

// #region file views
type FileNodeViewFile_ClassNames =
	| "FileNodeViewFile"
	| "FileNodeViewFile-rich-text"
	| "FileNodeViewFile-panel"
	| "FileNodeViewFile-split";

function file_view_id(match: { plugin: { pluginName: string }; fileView: { id: string } }) {
	return `plugin_${match.plugin.pluginName}_${match.fileView.id}`;
}

type FileNodeViewFile_Props = {
	node: FileNodeViewResolvedNode;
	selectedFileView: string;
	fileNodesList: FileNodeViewContent_Props["fileNodesList"];
	protectedDescendantIds: FileNodeViewHeader_Props["protectedDescendantIds"];
	pendingUpdateId?: app_convex_Id<"files_pending_updates">;
	retainedDraftRootKind?: files_YjsRootKind;
	committedAssetId: FileEditor_Props["committedAssetId"];
	pendingUpdatesLoaded: FileEditor_Props["pendingUpdatesLoaded"];
	serverSequence?: number;
	yjsLastSequenceId?: app_convex_Id<"files_yjs_docs_last_sequences">;
	topSafeArea: number;
	editorMode: FileEditor_Mode;
	filesSidebarOpen: boolean;
	presenceStore: FileEditor_Props["presenceStore"];
	onlineUsers: FileEditor_OnlineUser[];
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	viewSelectPortalHost: HTMLElement;
	onEditorModeChange: (mode: FileEditor_Mode, options?: { replace?: boolean }) => void;
	onAutomaticEditorModeChange: FileEditor_Props["onEditorModeChange"];
	onFileViewChange: (view: string, options?: { replace?: boolean }) => void;
	onNavigateNode: FileNodeViewHeader_Props["onNavigateNode"];
};

const FileNodeViewFile = memo(function FileNodeViewFile(props: FileNodeViewFile_Props) {
	const {
		node,
		selectedFileView,
		fileNodesList,
		protectedDescendantIds,
		pendingUpdateId,
		retainedDraftRootKind,
		committedAssetId,
		pendingUpdatesLoaded,
		serverSequence,
		yjsLastSequenceId,
		topSafeArea,
		editorMode,
		filesSidebarOpen,
		presenceStore,
		onlineUsers,
		commentsPortalHost,
		toolbarPortalHost,
		viewSelectPortalHost,
		onEditorModeChange,
		onAutomaticEditorModeChange,
		onFileViewChange,
		onNavigateNode,
	} = props;
	const { membershipId } = AppTenantProvider.useContext();
	const editorRef = useRef<FileEditor_Ref>(null);
	const primaryPanelRef = useRef<HTMLDivElement>(null);
	const [previewRevision, setPreviewRevision] = useState(0);
	const [previewSource, setPreviewSource] = useState<FileHtmlPreview_Source>();
	const asset = useQuery(app_convex_api.files_node_asset.get_asset_by_file_node_id, {
		membershipId,
		fileNodeId: node._id,
	});
	const fileViewPlugins = useQuery(app_convex_api.plugins_ui_installed.list_file_views, { membershipId });
	const isEditable = files_node_has_editable_text_content(node);
	const hasRetainedDraft = !isEditable && retainedDraftRootKind !== undefined && pendingUpdateId !== undefined;
	const hasHtmlPreview =
		isEditable && files_editable_text_content_type_of(node.contentType) === "text/html;charset=utf-8";
	const uploadState = files_get_upload_pipeline_state(asset);
	// Plugin views read stored bytes. Wait for an upload's final object before opening them.
	const fileViewMatches =
		isEditable || (asset !== undefined && (uploadState === "terminal" || uploadState === "not_applicable"))
			? plugins_list_file_view_matches(fileViewPlugins, node.contentType)
			: [];

	const selectedViewExists =
		selectedFileView === "default" ||
		selectedFileView === "details" ||
		(selectedFileView === "preview" && hasHtmlPreview) ||
		(selectedFileView === "code" && hasHtmlPreview) ||
		(selectedFileView === "review" && hasHtmlPreview) ||
		(selectedFileView === "browser" && hasHtmlPreview) ||
		(selectedFileView === "code_browser" && hasHtmlPreview) ||
		(selectedFileView === "review_browser" && hasHtmlPreview) ||
		fileViewMatches.some((match) => file_view_id(match) === selectedFileView);
	// Flat HTML views live in the URL `fileView`. No `fileView` ("default") opens Code.
	// A stored file has no editor: its main panel is File details, so "details" shows that panel.
	const activeFileView =
		hasHtmlPreview && selectedViewExists && selectedFileView === "default"
			? "code"
			: !isEditable && !hasRetainedDraft && selectedFileView === "details"
				? "default"
				: selectedViewExists
					? selectedFileView
					: "default";
	const isEditorActive = activeFileView === "default";
	const isFlatEditorVisible =
		!hasHtmlPreview ||
		activeFileView === "code" ||
		activeFileView === "review" ||
		activeFileView === "code_browser" ||
		activeFileView === "review_browser";
	const isFlatBrowserVisible =
		hasHtmlPreview &&
		(activeFileView === "browser" || activeFileView === "code_browser" || activeFileView === "review_browser");
	// Flat views ignore the URL editor mode. Code views use plain text, review views use diff.
	const flatEditorMode: FileEditor_Mode =
		activeFileView === "review" || activeFileView === "review_browser" ? "diff_editor" : "plain_text_editor";

	const editorOptions =
		isEditable && !hasHtmlPreview
			? get_editor_view_options(node.textKind)
			: hasRetainedDraft
				? [{ value: "diff_editor" as const, label: "Review changes" }]
				: [];
	const viewOptions = hasHtmlPreview
		? [
				{ value: "code", label: "Code" },
				{ value: "review", label: "Review changes" },
				{ value: "preview", label: "Preview" },
				{ value: "browser", label: "Browser" },
				{ value: "code_browser", label: "Code + Browser" },
				{ value: "review_browser", label: "Review changes + Browser" },
				{ value: "details", label: "File details" },
				...fileViewMatches.map((match) => ({ value: file_view_id(match), label: match.fileView.title })),
			]
		: [
				...editorOptions,
				{ value: "details", label: "File details" },
				...fileViewMatches.map((match) => ({ value: file_view_id(match), label: match.fileView.title })),
			];
	const activePluginView = fileViewMatches.find((match) => file_view_id(match) === activeFileView);
	const viewSelectValue = hasHtmlPreview
		? activeFileView
		: isEditorActive
			? isEditable || hasRetainedDraft
				? editorMode
				: "details"
			: activeFileView;

	const handleViewChange = useFn((value: string) => {
		if (hasHtmlPreview) {
			onFileViewChange(value);
			return;
		}
		const editorOption = editorOptions.find((option) => option.value === value);
		if (editorOption) {
			onEditorModeChange(editorOption.value);
		} else {
			onFileViewChange(value);
		}
	});

	const handlePreviewSnapshotChange = useFn(() => {
		setPreviewRevision((revision) => revision + 1);
	});

	const getPreviewSnapshot = useFn(() => editorRef.current?.getPreviewSnapshot() ?? null);

	const getBrowserDraftText = useFn(() => {
		const draft = editorRef.current?.getPreviewSnapshot() ?? null;
		if (
			!draft ||
			draft.sourceKind !== "editor_draft" ||
			!draft.isDirty ||
			draft.membershipId !== membershipId ||
			draft.target.kind !== "saved" ||
			draft.target.id !== node._id ||
			draft.rootKind !== node.textKind ||
			draft.yjsLastSequenceId !== yjsLastSequenceId
		) {
			return null;
		}
		return draft.text;
	});

	const getBrowserDraftRevision = useFn(() => previewRevision + 1);

	useEffect(() => {
		// A view from the URL can name a plugin view. Wait until the plugin views and the asset are
		// loaded before deciding that the view is gone.
		if (selectedViewExists || fileViewPlugins === undefined || (!isEditable && asset === undefined)) {
			return;
		}
		onFileViewChange("default", { replace: true });
		// Browser views are only wrong-file-type, not removed: fall back quietly.
		const isBrowserView =
			selectedFileView === "browser" || selectedFileView === "code_browser" || selectedFileView === "review_browser";
		if (!isBrowserView) {
			toast.info(`This file view is no longer available. Showing ${isEditable ? "the editor" : "file details"}.`);
		}
		if (document.activeElement === document.body) {
			primaryPanelRef.current?.focus();
		}
	}, [asset, fileViewPlugins, isEditable, onFileViewChange, selectedFileView, selectedViewExists]);

	// Tell the chat panel the shown view by the name the view picker shows.
	useAiChatUiContextWrite({
		view: viewOptions.find((option) => option.value === viewSelectValue)?.label ?? null,
		plugin: activePluginView
			? { pluginName: activePluginView.plugin.pluginName, title: activePluginView.fileView.title, kind: "file_view" }
			: null,
	});

	const editorContent = isEditable ? (
		<FileNodeViewFileEditor
			ref={editorRef}
			isActive={hasHtmlPreview ? isFlatEditorVisible : isEditorActive}
			nodeId={node._id}
			writeBlockedReason={node.writeBlockedReason}
			pendingUpdateId={pendingUpdateId}
			rootKind={node.textKind}
			monacoLanguageId={files_monaco_language_id_of_content_type(node.contentType)}
			nonCollaborative={node.collaborationEnabled === false}
			committedAssetId={committedAssetId}
			pendingUpdatesLoaded={pendingUpdatesLoaded}
			serverSequence={serverSequence}
			yjsLastSequenceId={yjsLastSequenceId}
			topSafeArea={topSafeArea}
			editorMode={hasHtmlPreview ? flatEditorMode : editorMode}
			presenceStore={presenceStore}
			commentsPortalHost={commentsPortalHost}
			toolbarPortalHost={toolbarPortalHost}
			onEditorModeChange={onEditorModeChange}
			onAutomaticEditorModeChange={onAutomaticEditorModeChange}
			onPreviewSnapshotChange={hasHtmlPreview ? handlePreviewSnapshotChange : undefined}
		/>
	) : hasRetainedDraft && editorMode === "diff_editor" ? (
		presenceStore ? (
			<FileEditorDiff
				key={pendingUpdateId}
				isActive={isEditorActive}
				target={{ kind: "saved", id: node._id }}
				editable={false}
				privateRequiredParents={[]}
				rootKind={retainedDraftRootKind}
				monacoLanguageId={retainedDraftRootKind === "rich_text" ? "markdown" : "plaintext"}
				pendingUpdateId={pendingUpdateId}
				nonCollaborative={true}
				committedAssetId={node.assetId}
				presenceStore={presenceStore}
				commentsPortalHost={commentsPortalHost}
				toolbarPortalHost={toolbarPortalHost}
				topSafeArea={topSafeArea}
				onExit={() => onFileViewChange("details", { replace: true })}
			/>
		) : (
			<FileEditorDiffSkeleton />
		)
	) : (
		<FileNodeViewStoredFile node={node} asset={asset} />
	);

	const browserContent = isFlatBrowserVisible ? (
		<FilesBrowser
			targetKind="saved"
			nodeId={node._id}
			path={node.path}
			host="docked"
			editorRevision={previewRevision}
			serverSequence={serverSequence ?? null}
			getDraftText={getBrowserDraftText}
			getDraftRevision={getBrowserDraftRevision}
		/>
	) : null;
	// Standalone views hide the whole split group instead of unmounting it, so the
	// editor keeps its local draft. The editor panel hides instead of unmounting
	// in browser-only view; the lone visible panel fills the width.
	const showStandaloneView =
		hasHtmlPreview && (activeFileView === "preview" || activeFileView === "details" || activePluginView != null);

	return (
		<>
			<FileNodeViewHeaderPortal
				selectedNodeId={node._id}
				fileNodesList={fileNodesList}
				protectedDescendantIds={protectedDescendantIds}
				filesSidebarOpen={filesSidebarOpen}
				showFileControls={isEditable}
				onlineUsers={onlineUsers}
				onNavigateNode={onNavigateNode}
			/>
			{createPortal(
				<FileNodeViewViewSelect options={viewOptions} value={viewSelectValue} onValueChange={handleViewChange} />,
				viewSelectPortalHost,
			)}
			<div
				className={cn(
					"FileNodeViewFile" satisfies FileNodeViewFile_ClassNames,
					!hasHtmlPreview &&
						isEditable &&
						isEditorActive &&
						editorMode === "rich_text_editor" &&
						("FileNodeViewFile-rich-text" satisfies FileNodeViewFile_ClassNames),
				)}
			>
				{/* The split group stays mounted across views so the editor keeps its
				    local draft. Standalone views hide it instead of unmounting it. */}
				{hasHtmlPreview ? (
					<div
						className={"FileNodeViewFile-split" satisfies FileNodeViewFile_ClassNames}
						hidden={showStandaloneView}
						inert={showStandaloneView}
					>
						<MyPanelGroup direction="horizontal">
							<MyPanel
								id="file-node-view-editor"
								order={1}
								defaultSize={isFlatBrowserVisible ? 55 : 100}
								minSize={30}
								isOpen={isFlatEditorVisible}
								closeBehavior="hidden"
							>
								<div
									ref={primaryPanelRef}
									className={"FileNodeViewFile-panel" satisfies FileNodeViewFile_ClassNames}
									role="region"
									aria-label="File editor"
									tabIndex={-1}
								>
									{editorContent}
								</div>
							</MyPanel>
							{isFlatBrowserVisible && (
								<>
									<MyPanelResizeHandle isOpen closeBehavior="unmount" aria-label="Resize editor and browser" />
									<MyPanel id="file-node-view-browser" order={2} defaultSize={45} minSize={30}>
										{browserContent}
									</MyPanel>
								</>
							)}
						</MyPanelGroup>
					</div>
				) : (
					<div
						ref={primaryPanelRef}
						className={"FileNodeViewFile-panel" satisfies FileNodeViewFile_ClassNames}
						role="region"
						aria-label={isEditable || hasRetainedDraft ? "File editor" : "Stored file"}
						tabIndex={-1}
						hidden={!isEditorActive}
						inert={!isEditorActive}
					>
						{editorContent}
					</div>
				)}
				{(isEditable || hasRetainedDraft) && activeFileView === "details" && (
					<div className={"FileNodeViewFile-panel" satisfies FileNodeViewFile_ClassNames}>
						<FileNodeViewStoredFile node={node} asset={asset} />
					</div>
				)}
				{hasHtmlPreview && activeFileView === "preview" && (
					<div className={"FileNodeViewFile-panel" satisfies FileNodeViewFile_ClassNames}>
						<FileHtmlPreview
							entry={{ kind: "saved", node, pendingUpdate: null, path: node.path }}
							getEditorSnapshot={getPreviewSnapshot}
							editorRevision={previewRevision}
							selectedSource={previewSource}
							onSourceChange={setPreviewSource}
						/>
					</div>
				)}
				{activePluginView && (
					<div
						className={cn(
							"FileNodeViewFile-panel" satisfies FileNodeViewFile_ClassNames,
							"app-scrollable" satisfies AppClassName,
						)}
					>
						<FileNodeViewPluginView
							key={file_view_id(activePluginView)}
							node={node}
							contentType={activePluginView.contentType}
							pluginName={activePluginView.plugin.pluginName}
							pluginVersionId={activePluginView.plugin.pluginVersionId}
							fileViewId={activePluginView.fileView.id}
							fileViewTitle={activePluginView.fileView.title}
							entry={activePluginView.fileView.entry}
							hasAgentViewContext={activePluginView.plugin.hasAgentViewContext}
						/>
					</div>
				)}
			</div>
		</>
	);
});
// #endregion file views

// #region private file views
type FileNodeViewPrivate_ClassNames =
	| "FileNodeViewPrivate-actions"
	| "FileNodeViewPrivate-status"
	| "FileNodeViewPrivate-parents"
	| "FileNodeViewPrivate-move-note"
	| "FileNodeViewPrivate-sticky"
	| "FileNodeViewPrivate-notes"
	| "FileNodeViewPrivate-body"
	| "FileNodeViewPrivate-media"
	| "FileNodeViewPrivate-table"
	| "FileNodeViewPrivate-name";

type FileNodeViewPrivateView = NonNullable<
	FunctionReturnType<typeof app_convex_api.files_pending_target.get_file_pending_target>
> & { entry: Extract<files_VisibleEntry, { kind: "private" }> };

const FileNodeViewPrivateActions = memo(function FileNodeViewPrivateActions(props: { view: FileNodeViewPrivateView }) {
	const { view } = props;
	const { startReview, isStartingReview } = AppActivitiesProvider.useContext();
	const [busy, setBusy] = useState<"save" | "discard" | null>(null);
	const actionsRef = useRef<HTMLDivElement>(null);
	const pendingUpdate = view.entry.pendingUpdate;

	// Save and Discard remove this whole row, so keyboard focus would fall to <body> and the user
	// would lose their place. Move it to the file content area instead. The cleanup must be a layout
	// effect: a passive effect runs after the paint, when the button is no longer the active element.
	useLayoutEffect(() => {
		const actions = actionsRef.current;
		return () => {
			if (!actions?.contains(document.activeElement)) return;
			const fileArea = actions.closest<HTMLElement>(".FileNodeView-editor-area");
			// Wait for button removal to finish. Keep any focus moved by the review dialog.
			queueMicrotask(() => {
				if (document.activeElement === document.body) fileArea?.focus();
			});
		};
	}, []);

	const handleSave = useFn(() => {
		if (busy || isStartingReview || !view.canAcceptWithParents || view.readiness !== "ready") return;
		setBusy("save");

		// The Activity dialog owns progress and errors, with or without pending parents.
		void startReview(
			files_build_private_review_selection({
				kind: "accept",
				pendingUpdate,
				requiredParents: view.requiredParents,
			}),
		)
			.catch((error: unknown) => {
				toast.error(error instanceof Error ? error.message : "The draft could not be saved. Try again.");
			})
			.finally(() => {
				setBusy(null);
			});
	});

	const handleDiscard = useFn(() => {
		if (busy || isStartingReview) return;
		setBusy("discard");
		void startReview(
			files_build_private_review_selection({
				kind: "discard",
				pendingUpdate,
				requiredParents: view.requiredParents,
			}),
		)
			.catch((error: unknown) => {
				toast.error(error instanceof Error ? error.message : "The draft could not be discarded. Try again.");
			})
			.finally(() => {
				setBusy(null);
			});
	});

	return (
		<div ref={actionsRef} className={"FileNodeViewPrivate-actions" satisfies FileNodeViewPrivate_ClassNames}>
			<span className={"FileNodeViewPrivate-status" satisfies FileNodeViewPrivate_ClassNames} role="status">
				{busy === "save"
					? "Saving…"
					: busy === "discard"
						? "Discarding…"
						: view.readiness === "preparing"
							? "Preparing…"
							: view.entry.node.kind === "folder"
								? "Added folder"
								: "Added file"}
			</span>
			{/* While a save or discard runs, both buttons use `aria-disabled` instead of `disabled`. A
			    real `disabled` button drops out of the tab order and loses focus, which throws a
			    keyboard user out of this row. The click handlers above already refuse while busy.
			    Save keeps a real `disabled` for the case where the draft cannot be accepted at all. */}
			{pendingUpdate.createIntent?.kind !== "text" && (
				<MyButton
					variant="outline"
					disabled={!view.canAcceptWithParents || view.readiness !== "ready"}
					aria-disabled={!!busy || isStartingReview}
					aria-busy={busy === "save"}
					onClick={handleSave}
				>
					Save
				</MyButton>
			)}
			<MyButton
				variant="outline"
				aria-disabled={!!busy || isStartingReview}
				aria-busy={busy === "discard"}
				onClick={handleDiscard}
			>
				Discard
			</MyButton>
		</div>
	);
});

/**
 * The lines under the toolbar that say what Save of a private draft also does.
 */
const FileNodeViewPrivateNotes = memo(function FileNodeViewPrivateNotes(props: {
	view: FileNodeViewPrivateView;
	floatingSlot: ReactNode;
}) {
	const { view, floatingSlot } = props;
	const showMoveNote =
		view.entry.pendingUpdate.pendingMove != null || view.requiredParents.some((parent) => parent.hasPendingMove);

	if (view.requiredParents.length === 0 && !showMoveNote) return floatingSlot;

	// Keep these lines out of the toolbar. The toolbar has a fixed height and hides a second row.
	// Pin them under the toolbar, so they stay on screen next to Save in a long draft. The floating
	// pills come after them in the same pinned block, so the pills never cover the notes.
	return (
		<div className={"FileNodeViewPrivate-sticky" satisfies FileNodeViewPrivate_ClassNames}>
			<div className={"FileNodeViewPrivate-notes" satisfies FileNodeViewPrivate_ClassNames}>
				{view.requiredParents.length > 0 && (
					<span className={"FileNodeViewPrivate-parents" satisfies FileNodeViewPrivate_ClassNames}>
						Save also creates: {view.requiredParents.map((parent) => parent.path).join(", ")}
					</span>
				)}
				{/* Every Save of this draft, also from a text editor, saves its parent folders too. So show the
			    note here once, for the draft's own move or replacement and for a parent folder's. */}
				{showMoveNote ? (
					<p className={"FileNodeViewPrivate-move-note" satisfies FileNodeViewPrivate_ClassNames}>
						{files_PENDING_MOVE_ACCESS_NOTE}
					</p>
				) : null}
			</div>
			{floatingSlot}
		</div>
	);
});

const FILE_NODE_VIEW_PRIVATE_FOLDER_PAGE_SIZE = 50;

const FileNodeViewPrivateFolder = memo(function FileNodeViewPrivateFolder(props: {
	folderId: app_convex_Id<"files_pending_nodes">;
	onNavigateTarget: (target: files_PendingTarget) => void;
}) {
	const { folderId, onNavigateTarget } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const view = useFilesSavedView(membershipId);
	const normal = useFilesPaginatedQuery(
		app_convex_api.files_visible.list_private_folder_children,
		view.normal ? { membershipId, folderId, savedStream: view.normal } : "skip",
		{ initialNumItems: FILE_NODE_VIEW_PRIVATE_FOLDER_PAGE_SIZE },
	);
	const cohort = useFilesPaginatedQuery(
		app_convex_api.files_visible.list_private_folder_children,
		view.cohort ? { membershipId, folderId, savedStream: view.cohort } : "skip",
		{ initialNumItems: FILE_NODE_VIEW_PRIVATE_FOLDER_PAGE_SIZE },
	);
	const streams = view.normal ? [normal, ...(view.cohort ? [cohort] : [])] : [];
	const merge = files_merge_sorted_streams({
		streams: streams.map((stream) => ({ rows: stream.results, isDone: stream.status === "Exhausted" })),
		compare: (a, b) =>
			compareValues([a.name, a.placeCreationTime, a.placeId], [b.name, b.placeCreationTime, b.placeId]),
		key: (entry) => `${entry.target.kind}:${entry.target.id}`,
	});
	const children = {
		results: merge.rows,
		status:
			view.loading || streams.some((stream) => stream.status === "LoadingFirstPage")
				? "LoadingFirstPage"
				: streams.some((stream) => stream.status === "LoadingMore")
					? "LoadingMore"
					: merge.blockingRank === null
						? "Exhausted"
						: "CanLoadMore",
		loadMore: (numItems: number) =>
			merge.blockingRank === null ? undefined : streams[merge.blockingRank]!.loadMore(numItems),
	};

	return children.status === "LoadingFirstPage" ? (
		<p role="status">Loading folder…</p>
	) : children.results.length === 0 && children.status === "Exhausted" ? (
		<p>This folder is empty.</p>
	) : (
		<>
			{children.results.length > 0 ? (
				<MyGridTable
					aria-label="Folder contents"
					className={"FileNodeViewPrivate-table" satisfies FileNodeViewPrivate_ClassNames}
				>
					<MyGridTableBody>
						{children.results.map((entry) => (
							<MyGridTableRow key={`${entry.target.kind}:${entry.target.id}`}>
								<MyGridTableCell>
									<MyButton
										variant="ghost"
										className={"FileNodeViewPrivate-name" satisfies FileNodeViewPrivate_ClassNames}
										onClick={() => onNavigateTarget(entry.target)}
									>
										<MyButtonIcon aria-hidden>{entry.kind === "folder" ? <Folder /> : <FileText />}</MyButtonIcon>
										{entry.name}
									</MyButton>
								</MyGridTableCell>
								<MyGridTableCell>
									{entry.preparing ? "Preparing…" : entry.target.kind === "private" ? "Added" : ""}
								</MyGridTableCell>
							</MyGridTableRow>
						))}
					</MyGridTableBody>
				</MyGridTable>
			) : (
				// The server leaves out rows the user cannot read any more, so a page can be empty while more
				// pages exist.
				<p role="status">No items on the loaded pages. Show more to keep looking.</p>
			)}
			{(children.status === "CanLoadMore" || children.status === "LoadingMore") && (
				<MyButton
					variant="ghost"
					// `aria-disabled`, not `disabled`, so focus stays on Show more while its page loads.
					aria-busy={children.status === "LoadingMore"}
					aria-disabled={children.status === "LoadingMore"}
					onClick={() => {
						if (children.status === "LoadingMore") {
							return;
						}
						children.loadMore(FILE_NODE_VIEW_PRIVATE_FOLDER_PAGE_SIZE);
					}}
				>
					Show more
				</MyButton>
			)}
		</>
	);
});

const FileNodeViewPrivateStoredFile = memo(function FileNodeViewPrivateStoredFile(props: {
	entry: Extract<files_VisibleEntry, { kind: "private" }>;
	intent: Extract<NonNullable<app_convex_Doc<"files_pending_updates">["createIntent"]>, { kind: "stored" }>;
}) {
	const { entry, intent } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const [previewUrl, setPreviewUrl] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const serving = files_get_signed_download_serving({ contentType: intent.contentType, fileName: entry.node.name });
	const canPreview = serving.responseContentDisposition.startsWith("inline");
	const isImage = serving.responseContentType.startsWith("image/");

	const handleRead = useFn((download: boolean) => {
		if (busy) return;
		setBusy(true);
		void app_convex
			.action(app_convex_api.files_pending_updates.create_private_pending_download_url, {
				membershipId,
				target: { kind: "private", id: entry.node._id },
				pendingUpdateId: entry.pendingUpdate._id,
				reviewedRevision: entry.pendingUpdate.revision,
				creationGeneration: entry.node.creationGeneration,
			})
			.then(async (result) => {
				if (result._nay) {
					toast.error(result._nay.message);
					return;
				}
				if (!download) {
					setPreviewUrl(result._yay.url);
					return;
				}
				const response = await fetch(result._yay.url);
				if (!response.ok) {
					toast.error("The file could not be downloaded. Try again.");
					return;
				}
				files_download_blob({ blob: await response.blob(), filename: entry.node.name });
			})
			.catch(() => {
				toast.error("The file could not be loaded. Try again.");
			})
			.finally(() => {
				setBusy(false);
			});
	});

	return (
		<>
			<h2>{entry.node.name}</h2>
			<p>
				{intent.contentType} · {files_format_size(intent.size)}
			</p>
			<div className={"FileNodeViewPrivate-actions" satisfies FileNodeViewPrivate_ClassNames}>
				{/* An image already loads below on its own, so Preview would add nothing for it. Only
				    images and video are served inline, so this button is left for video. */}
				{canPreview && !isImage && (
					<MyButton variant="outline" disabled={busy} onClick={() => handleRead(false)}>
						Preview
					</MyButton>
				)}
				<MyButton variant="outline" disabled={busy} onClick={() => handleRead(true)}>
					Download
				</MyButton>
			</div>
			{isImage && (
				<FileImagePreview
					target={{
						kind: "private",
						id: entry.node._id,
						pendingUpdateId: entry.pendingUpdate._id,
						reviewedRevision: entry.pendingUpdate.revision,
						creationGeneration: entry.node.creationGeneration,
					}}
					alt={entry.node.name}
				/>
			)}
			{previewUrl &&
				(serving.responseContentType.startsWith("video/") ? (
					<video
						className={"FileNodeViewPrivate-media" satisfies FileNodeViewPrivate_ClassNames}
						src={previewUrl}
						controls
						aria-label={entry.node.name}
					/>
				) : (
					<audio
						className={"FileNodeViewPrivate-media" satisfies FileNodeViewPrivate_ClassNames}
						src={previewUrl}
						controls
						aria-label={entry.node.name}
					/>
				))}
		</>
	);
});

const FileNodeViewPrivateContent = memo(function FileNodeViewPrivateContent(props: {
	view: FileNodeViewPrivateView;
	selectedFileView: string;
	editorMode: FileEditor_Mode;
	filesSidebarOpen: boolean;
	fileNodesList: FileNodeViewHeader_Props["fileNodesList"];
	protectedDescendantIds: FileNodeViewHeader_Props["protectedDescendantIds"];
	topSafeArea: number;
	toolbarPortalHost: HTMLElement;
	viewSelectPortalHost: HTMLElement;
	presenceStore: FileEditor_Props["presenceStore"];
	onEditorModeChange: FileEditor_Props["onEditorModeChange"];
	onAutomaticEditorModeChange: FileEditor_Props["onEditorModeChange"];
	onFileViewChange: (view: string, options?: { replace?: boolean }) => void;
	onTargetChange: NonNullable<FileEditor_Props["onTargetChange"]>;
	onNavigateTarget: (target: files_PendingTarget) => void;
	onNavigateNode: FileNodeViewHeader_Props["onNavigateNode"];
}) {
	const {
		view,
		selectedFileView,
		editorMode,
		filesSidebarOpen,
		fileNodesList,
		protectedDescendantIds,
		topSafeArea,
		toolbarPortalHost,
		viewSelectPortalHost,
		presenceStore,
		onEditorModeChange,
		onAutomaticEditorModeChange,
		onFileViewChange,
		onTargetChange,
		onNavigateTarget,
		onNavigateNode,
	} = props;
	const { entry } = view;
	const editorRef = useRef<FileEditor_Ref>(null);
	const [previewRevision, setPreviewRevision] = useState(0);
	const [previewSource, setPreviewSource] = useState<FileHtmlPreview_Source>();
	const intent = entry.pendingUpdate.createIntent;
	const textIntent = intent?.kind === "text" ? intent : null;
	const hasHtmlPreview =
		textIntent?.textKind === "plain_text" &&
		files_editable_text_content_type_of(textIntent.contentType) === "text/html;charset=utf-8";
	const isPreview = selectedFileView === "preview" && hasHtmlPreview;
	// Same guard as saved files: unknown views fall back instead of blanking.
	const privateSelectedViewExists =
		selectedFileView === "default" ||
		(hasHtmlPreview &&
			(selectedFileView === "code" ||
				selectedFileView === "review" ||
				selectedFileView === "preview" ||
				selectedFileView === "browser" ||
				selectedFileView === "code_browser" ||
				selectedFileView === "review_browser"));
	// Flat HTML views live in the URL `fileView`. No `fileView` ("default") opens Code.
	const activePrivateView =
		!privateSelectedViewExists || (hasHtmlPreview && selectedFileView === "default")
			? hasHtmlPreview
				? "code"
				: "default"
			: selectedFileView;
	const isPrivateBrowserView =
		hasHtmlPreview &&
		(activePrivateView === "browser" || activePrivateView === "code_browser" || activePrivateView === "review_browser");
	const isPrivateEditorVisible =
		!hasHtmlPreview ||
		activePrivateView === "default" ||
		activePrivateView === "code" ||
		activePrivateView === "review" ||
		activePrivateView === "code_browser" ||
		activePrivateView === "review_browser";
	const isPrivateBrowserVisible = isPrivateBrowserView;
	const flatPrivateEditorMode: FileEditor_Mode =
		activePrivateView === "review" || activePrivateView === "review_browser" ? "diff_editor" : "plain_text_editor";
	const editorOptions = textIntent && !hasHtmlPreview ? get_editor_view_options(textIntent.textKind) : [];
	const privateViewOptions = hasHtmlPreview
		? [
				{ value: "code", label: "Code" },
				{ value: "review", label: "Review changes" },
				{ value: "preview", label: "Preview" },
				{ value: "browser", label: "Browser" },
				{ value: "code_browser", label: "Code + Browser" },
				{ value: "review_browser", label: "Review changes + Browser" },
			]
		: [...editorOptions];
	const handleViewChange = useFn((value: string) => {
		if (hasHtmlPreview) {
			onFileViewChange(value);
			return;
		}
		const option = editorOptions.find((item) => item.value === value);
		if (option) onEditorModeChange(option.value);
		else onFileViewChange(value);
	});
	const privateViewSelectValue = hasHtmlPreview ? activePrivateView : isPreview ? "preview" : editorMode;

	// Tell the chat panel the shown view by the name the view picker shows, like the saved file view.
	useAiChatUiContextWrite({
		view: privateViewOptions.find((option) => option.value === privateViewSelectValue)?.label ?? null,
	});

	const handlePreviewSnapshotChange = useFn(() => setPreviewRevision((revision) => revision + 1));
	const getPreviewSnapshot = useFn(() => editorRef.current?.getPreviewSnapshot() ?? null);

	useEffect(() => {
		if (privateSelectedViewExists) {
			return;
		}
		onFileViewChange("default", { replace: true });
		// Browser views are only wrong-file-type, not removed: fall back quietly.
		const isBrowserView =
			selectedFileView === "browser" || selectedFileView === "code_browser" || selectedFileView === "review_browser";
		if (!isBrowserView) {
			toast.info("This file view is no longer available. Showing the editor.");
		}
	}, [onFileViewChange, privateSelectedViewExists, selectedFileView]);

	const editorContent = textIntent ? (
		<FileEditor
			ref={editorRef}
			isActive={hasHtmlPreview ? isPrivateEditorVisible : !isPreview}
			target={{ kind: "private", id: entry.node._id }}
			privateCanEdit={view.canEdit}
			privateRequiredParents={view.requiredParents}
			writeBlockedReason={null}
			pendingUpdateId={entry.pendingUpdate._id}
			rootKind={textIntent.textKind}
			monacoLanguageId={files_monaco_language_id_of_content_type(textIntent.contentType)}
			nonCollaborative
			committedAssetId={null}
			pendingUpdatesLoaded
			editorMode={hasHtmlPreview ? flatPrivateEditorMode : editorMode}
			topSafeArea={topSafeArea}
			presenceStore={presenceStore}
			commentsPortalHost={null}
			toolbarPortalHost={toolbarPortalHost}
			onEditorModeChange={onEditorModeChange}
			onAutomaticEditorModeChange={onAutomaticEditorModeChange}
			onPreviewSnapshotChange={handlePreviewSnapshotChange}
			onTargetChange={onTargetChange}
		/>
	) : null;

	const privateBrowserContent = isPrivateBrowserVisible ? (
		<FilesBrowser
			targetKind="private"
			nodeId={entry.node._id}
			path={entry.path}
			host="docked"
			editorRevision={previewRevision}
			serverSequence={null}
			getDraftText={null}
			getDraftRevision={null}
		/>
	) : null;
	// Same stable-group pattern as saved files: hide instead of unmount so the
	// editor keeps its local draft. The lone visible panel fills the width.

	return (
		<>
			<FileNodeViewHeaderPortal
				selectedNodeId={null}
				privateView={view}
				fileNodesList={fileNodesList}
				protectedDescendantIds={protectedDescendantIds}
				filesSidebarOpen={filesSidebarOpen}
				showFileControls={false}
				onlineUsers={[]}
				onNavigateNode={onNavigateNode}
			/>
			<FilePendingNotice recovery={view.recovery} copyDestination={view.copyDestination} />
			{view.recovery && textIntent ? (
				<FileDraftRecovery entry={entry} />
			) : view.readiness === "ready" && textIntent ? (
				<>
					{createPortal(
						<FileNodeViewViewSelect
							options={privateViewOptions}
							value={privateViewSelectValue}
							onValueChange={handleViewChange}
						/>,
						viewSelectPortalHost,
					)}
					<div
						className={cn(
							"FileNodeViewFile" satisfies FileNodeViewFile_ClassNames,
							!hasHtmlPreview &&
								!isPreview &&
								editorMode === "rich_text_editor" &&
								("FileNodeViewFile-rich-text" satisfies FileNodeViewFile_ClassNames),
						)}
					>
						{hasHtmlPreview ? (
							<div
								className={"FileNodeViewFile-split" satisfies FileNodeViewFile_ClassNames}
								hidden={isPreview}
								inert={isPreview}
							>
								<MyPanelGroup direction="horizontal">
									<MyPanel
										id="file-node-view-editor"
										order={1}
										defaultSize={isPrivateBrowserVisible ? 55 : 100}
										minSize={30}
										isOpen={isPrivateEditorVisible}
										closeBehavior="hidden"
									>
										<div
											className={"FileNodeViewFile-panel" satisfies FileNodeViewFile_ClassNames}
											role="region"
											aria-label="File editor"
										>
											{editorContent}
										</div>
									</MyPanel>
									{isPrivateBrowserVisible && (
										<>
											<MyPanelResizeHandle isOpen closeBehavior="unmount" aria-label="Resize editor and browser" />
											<MyPanel id="file-node-view-browser" order={2} defaultSize={45} minSize={30}>
												{privateBrowserContent}
											</MyPanel>
										</>
									)}
								</MyPanelGroup>
							</div>
						) : (
							<div
								className={"FileNodeViewFile-panel" satisfies FileNodeViewFile_ClassNames}
								role="region"
								aria-label="File editor"
								hidden={isPreview}
								inert={isPreview}
							>
								{editorContent}
							</div>
						)}
						{isPreview && (
							<div className={"FileNodeViewFile-panel" satisfies FileNodeViewFile_ClassNames}>
								<FileHtmlPreview
									entry={entry}
									getEditorSnapshot={getPreviewSnapshot}
									editorRevision={previewRevision}
									selectedSource={previewSource}
									onSourceChange={setPreviewSource}
								/>
							</div>
						)}
					</div>
				</>
			) : (
				<div className={"FileNodeViewPrivate-body" satisfies FileNodeViewPrivate_ClassNames}>
					{view.readiness === "preparing" ? (
						<p role="status">Preparing this {entry.node.kind}…</p>
					) : entry.node.kind === "folder" ? (
						view.recovery ? (
							<p>Open child drafts from Pending changes.</p>
						) : (
							<FileNodeViewPrivateFolder folderId={entry.node._id} onNavigateTarget={onNavigateTarget} />
						)
					) : intent?.kind === "stored" ? (
						<FileNodeViewPrivateStoredFile key={entry.pendingUpdate.revision} entry={entry} intent={intent} />
					) : null}
				</div>
			)}
		</>
	);
});
// #endregion private file views

// #region stored file
type FileNodeViewStoredFile_ClassNames =
	| "FileNodeViewStoredFile"
	| "FileNodeViewStoredFile-header"
	| "FileNodeViewStoredFile-icon"
	| "FileNodeViewStoredFile-title-group"
	| "FileNodeViewStoredFile-title"
	| "FileNodeViewStoredFile-metadata"
	| "FileNodeViewStoredFile-metadata-row"
	| "FileNodeViewStoredFile-metadata-label"
	| "FileNodeViewStoredFile-metadata-value"
	| "FileNodeViewStoredFile-metadata-skeleton";

const STORED_FILE_METADATA_SKELETON_ROW_COUNT = 8;

type FileNodeViewStoredFile_Props = {
	node: FileNodeViewResolvedNode;
	asset: FunctionReturnType<typeof app_convex_api.files_node_asset.get_asset_by_file_node_id> | undefined;
};

const FileNodeViewStoredFile = memo(function FileNodeViewStoredFile(props: FileNodeViewStoredFile_Props) {
	const { node, asset } = props;

	const createdByAnagraphic = useQuery(
		app_convex_api.users_anagraphics.get_anagraphic,
		node.createdBy === users_SYSTEM_AUTHOR ? "skip" : { userId: node.createdBy },
	);

	const updatedByAnagraphic = useQuery(
		app_convex_api.users_anagraphics.get_anagraphic,
		node.updatedBy === users_SYSTEM_AUTHOR ? "skip" : { userId: node.updatedBy },
	);

	const storedFileMetadataIsLoading = asset === undefined;

	const activeUploadStatusText = ((/* iife */) => {
		if (storedFileMetadataIsLoading) {
			return null;
		}

		switch (files_get_upload_pipeline_state(asset)) {
			case "waiting_for_upload":
				return "Waiting for upload";
			case "pending_processing":
				return "Pending processing";
			case "processing":
				return "Processing";
			case "terminal":
			case "not_applicable":
				return null;
		}
	})();

	const title = node.name;
	const storedFileSize = asset?.size;

	// undefined = still loading, hides the details list
	const createdByDisplayName = ((/* iife */) => {
		if (node.createdBy === users_SYSTEM_AUTHOR) {
			return "System";
		}
		if (createdByAnagraphic === undefined) {
			return undefined;
		}
		return createdByAnagraphic?.displayName ?? "Unknown";
	})();

	const updatedByDisplayName = ((/* iife */) => {
		if (node.updatedBy === users_SYSTEM_AUTHOR) {
			return "System";
		}
		if (updatedByAnagraphic === undefined) {
			return undefined;
		}
		return updatedByAnagraphic?.displayName ?? "Unknown";
	})();

	const location = node.path.slice(0, node.path.lastIndexOf("/")) || "/";
	const serving = files_get_signed_download_serving({ contentType: node.contentType, fileName: node.name });

	return (
		<section aria-label="File details" className={"FileNodeViewStoredFile" satisfies FileNodeViewStoredFile_ClassNames}>
			<header className={"FileNodeViewStoredFile-header" satisfies FileNodeViewStoredFile_ClassNames}>
				<MyIcon className={"FileNodeViewStoredFile-icon" satisfies FileNodeViewStoredFile_ClassNames}>
					<FileDigit />
				</MyIcon>
				<div className={"FileNodeViewStoredFile-title-group" satisfies FileNodeViewStoredFile_ClassNames}>
					<h1 className={"FileNodeViewStoredFile-title" satisfies FileNodeViewStoredFile_ClassNames}>{title}</h1>
				</div>
			</header>
			{/* Wait for `r2Key`: an asset that is still uploading has no bytes to sign a URL for. The
			    preview takes `assetId` so that replacing the file asks for a new URL. */}
			{asset?.r2Key && node.assetId && serving.responseContentType.startsWith("image/") && (
				<FileImagePreview target={{ kind: "saved", id: node._id, assetId: node.assetId }} alt={node.name} />
			)}

			{storedFileMetadataIsLoading || createdByDisplayName === undefined || updatedByDisplayName === undefined ? (
				<dl className={"FileNodeViewStoredFile-metadata" satisfies FileNodeViewStoredFile_ClassNames}>
					{Array.from({ length: STORED_FILE_METADATA_SKELETON_ROW_COUNT }, (_, index) => (
						<div
							key={index}
							className={"FileNodeViewStoredFile-metadata-row" satisfies FileNodeViewStoredFile_ClassNames}
						>
							<dt className={"FileNodeViewStoredFile-metadata-label" satisfies FileNodeViewStoredFile_ClassNames}>
								<MySkeleton
									className={"FileNodeViewStoredFile-metadata-skeleton" satisfies FileNodeViewStoredFile_ClassNames}
								/>
							</dt>
							<dd className={"FileNodeViewStoredFile-metadata-value" satisfies FileNodeViewStoredFile_ClassNames}>
								<MySkeleton
									className={"FileNodeViewStoredFile-metadata-skeleton" satisfies FileNodeViewStoredFile_ClassNames}
								/>
							</dd>
						</div>
					))}
				</dl>
			) : (
				<dl className={"FileNodeViewStoredFile-metadata" satisfies FileNodeViewStoredFile_ClassNames}>
					<div className={"FileNodeViewStoredFile-metadata-row" satisfies FileNodeViewStoredFile_ClassNames}>
						<dt className={"FileNodeViewStoredFile-metadata-label" satisfies FileNodeViewStoredFile_ClassNames}>
							Filename
						</dt>
						<dd className={"FileNodeViewStoredFile-metadata-value" satisfies FileNodeViewStoredFile_ClassNames}>
							{title}
						</dd>
					</div>
					{activeUploadStatusText ? (
						<div className={"FileNodeViewStoredFile-metadata-row" satisfies FileNodeViewStoredFile_ClassNames}>
							<dt className={"FileNodeViewStoredFile-metadata-label" satisfies FileNodeViewStoredFile_ClassNames}>
								Status
							</dt>
							<dd className={"FileNodeViewStoredFile-metadata-value" satisfies FileNodeViewStoredFile_ClassNames}>
								{activeUploadStatusText}
							</dd>
						</div>
					) : null}
					<div className={"FileNodeViewStoredFile-metadata-row" satisfies FileNodeViewStoredFile_ClassNames}>
						<dt className={"FileNodeViewStoredFile-metadata-label" satisfies FileNodeViewStoredFile_ClassNames}>
							Content type
						</dt>
						<dd className={"FileNodeViewStoredFile-metadata-value" satisfies FileNodeViewStoredFile_ClassNames}>
							{node.contentType ?? "Unknown"}
						</dd>
					</div>
					<div className={"FileNodeViewStoredFile-metadata-row" satisfies FileNodeViewStoredFile_ClassNames}>
						<dt className={"FileNodeViewStoredFile-metadata-label" satisfies FileNodeViewStoredFile_ClassNames}>
							Size
						</dt>
						<dd className={"FileNodeViewStoredFile-metadata-value" satisfies FileNodeViewStoredFile_ClassNames}>
							{files_format_size(storedFileSize)}
						</dd>
					</div>
					<div className={"FileNodeViewStoredFile-metadata-row" satisfies FileNodeViewStoredFile_ClassNames}>
						<dt className={"FileNodeViewStoredFile-metadata-label" satisfies FileNodeViewStoredFile_ClassNames}>
							Location
						</dt>
						<dd className={"FileNodeViewStoredFile-metadata-value" satisfies FileNodeViewStoredFile_ClassNames}>
							{location}
						</dd>
					</div>
					<div className={"FileNodeViewStoredFile-metadata-row" satisfies FileNodeViewStoredFile_ClassNames}>
						<dt className={"FileNodeViewStoredFile-metadata-label" satisfies FileNodeViewStoredFile_ClassNames}>
							Created
						</dt>
						<dd className={"FileNodeViewStoredFile-metadata-value" satisfies FileNodeViewStoredFile_ClassNames}>
							{format_relative_time(node._creationTime)}
						</dd>
					</div>
					<div className={"FileNodeViewStoredFile-metadata-row" satisfies FileNodeViewStoredFile_ClassNames}>
						<dt className={"FileNodeViewStoredFile-metadata-label" satisfies FileNodeViewStoredFile_ClassNames}>
							Created by
						</dt>
						<dd className={"FileNodeViewStoredFile-metadata-value" satisfies FileNodeViewStoredFile_ClassNames}>
							{createdByDisplayName}
						</dd>
					</div>
					<div className={"FileNodeViewStoredFile-metadata-row" satisfies FileNodeViewStoredFile_ClassNames}>
						<dt className={"FileNodeViewStoredFile-metadata-label" satisfies FileNodeViewStoredFile_ClassNames}>
							Last edited
						</dt>
						<dd className={"FileNodeViewStoredFile-metadata-value" satisfies FileNodeViewStoredFile_ClassNames}>
							{format_relative_time(node.updatedAt)}
						</dd>
					</div>
					<div className={"FileNodeViewStoredFile-metadata-row" satisfies FileNodeViewStoredFile_ClassNames}>
						<dt className={"FileNodeViewStoredFile-metadata-label" satisfies FileNodeViewStoredFile_ClassNames}>
							Last edited by
						</dt>
						<dd className={"FileNodeViewStoredFile-metadata-value" satisfies FileNodeViewStoredFile_ClassNames}>
							{updatedByDisplayName}
						</dd>
					</div>
				</dl>
			)}
		</section>
	);
});
// #endregion stored file

// #region plugin view
/**
 * May this view move focus right now?
 *
 * Yes when the member's focus is already inside the view. Yes too when focus sits on the document
 * body, because that is where the browser leaves it after the iframe holding it is removed, and yes
 * when the document reports no focused element at all. No while the member is working somewhere else
 * on the screen: this view is one content panel next to the files sidebar, and that sidebar cancels a
 * rename when its input loses focus. The moves below run on events the member never asked for.
 */
function can_take_focus(region: HTMLElement | null) {
	const focused = document.activeElement;
	return focused === null || focused === document.body || region?.contains(focused) === true;
}

type FileNodeViewPluginView_ClassNames = "FileNodeViewPluginView";

type FileNodeViewPluginView_Props = {
	node: FileNodeViewResolvedNode;
	/** The file's content type that matched the view's declared list. Sent to the plugin in bonobo:init. */
	contentType: string;
	pluginName: string;
	pluginVersionId: app_convex_Id<"plugins_versions">;
	fileViewId: string;
	fileViewTitle: string;
	entry: string;
	/**
	 * True when the installation accepted `agent.view-context`. The chat may then read what the view
	 * says it shows.
	 */
	hasAgentViewContext: boolean;
};

const FileNodeViewPluginView = memo(function FileNodeViewPluginView(props: FileNodeViewPluginView_Props) {
	const { node, contentType, pluginName, pluginVersionId, fileViewId, fileViewTitle, entry, hasAgentViewContext } =
		props;
	const { membershipId } = AppTenantProvider.useContext();
	const sectionRef = useRef<HTMLElement | null>(null);
	// Incremented by Retry. It is part of the frame key below, so each attempt gets a fresh frame.
	const [attempt, setAttempt] = useState(0);

	// Any tenant, version, view, file, or Retry change creates a new iframe and nonce. The key also
	// keys the child below, so React throws that child away and builds a new one for every new frame.
	// That remount is what keeps the child's error and its "started" flag honest: each belongs to one
	// frame and dies with it, so the child never has to ask which frame a message came from.
	const frameKey = `${membershipId}:${pluginVersionId}:${fileViewId}:${node._id}:${attempt}`;
	// The frame key the effect below has already handled. It is how that effect tells the first frame
	// apart from a frame that replaced a running one. A plain "first run" flag would not do: React can
	// run the effect again for the same frame (Fast Refresh does in development), so the second run would
	// read the flag as a replacement and steal focus the first time the member opens this view.
	const handledFrameKeyRef = useRef(frameKey);

	const handleRetry = useFn(() => {
		// The press is about to unmount this button, and focus would fall back to the document body:
		// a keyboard member would lose their place and have to tab from the top of the page. So take
		// focus to this view while the button is still there, and let the next Tab reach the frame.
		sectionRef.current?.focus();
		setAttempt((current) => current + 1);
	});

	// A new frame key throws the running iframe away. An admin upgrading the plugin does that while
	// nobody asked for it: the member can be reading the view with focus inside the iframe, and the
	// browser then leaves them on the document body. The new frame is covered and inert while it
	// starts, so there is nothing inside this view to tab to until the handshake finishes. Park focus
	// on this view instead. The first frame is skipped: opening the view took nobody's focus away.
	useEffect(() => {
		if (handledFrameKeyRef.current === frameKey) {
			return;
		}

		handledFrameKeyRef.current = frameKey;
		if (can_take_focus(sectionRef.current)) {
			sectionRef.current?.focus();
		}
	}, [frameKey]);

	return (
		// tabIndex -1 makes this view the target the focus moves above land on. It stays out of the tab
		// order, so nothing changes for a member whose frame never fails and never gets replaced. The
		// label is what turns the section into a named region, so a screen reader announces where the
		// focus landed.
		<section
			ref={sectionRef}
			tabIndex={-1}
			aria-label={fileViewTitle}
			className={"FileNodeViewPluginView" satisfies FileNodeViewPluginView_ClassNames}
		>
			<FileNodeViewPluginViewFrame
				key={frameKey}
				regionRef={sectionRef}
				node={node}
				contentType={contentType}
				pluginName={pluginName}
				pluginVersionId={pluginVersionId}
				fileViewId={fileViewId}
				fileViewTitle={fileViewTitle}
				entry={entry}
				hasAgentViewContext={hasAgentViewContext}
				onRetry={handleRetry}
			/>
		</section>
	);
});

type FileNodeViewPluginViewFrame_ClassNames =
	| "FileNodeViewPluginViewFrame"
	| "FileNodeViewPluginViewFrame-loading"
	| "FileNodeViewPluginViewFrame-error";

type FileNodeViewPluginViewFrame_Props = {
	/**
	 * The `<section>` the view above renders. The focus move below asks whether focus is still in it.
	 */
	regionRef: RefObject<HTMLElement | null>;
	node: FileNodeViewResolvedNode;
	/**
	 * The file's content type that matched the view's declared list. Sent to the plugin in bonobo:init.
	 */
	contentType: string;
	pluginName: string;
	pluginVersionId: app_convex_Id<"plugins_versions">;
	fileViewId: string;
	fileViewTitle: string;
	entry: string;
	hasAgentViewContext: boolean;
	onRetry: () => void;
};

/**
 * One plugin frame and the two things the member sees around it: the alert when the frame fails, and
 * the cover until the frame starts.
 *
 * The view above keys this component with the frame key, so all of its state belongs to exactly one
 * frame. A frame that goes away takes that state with it, and the frame replacing it starts clean.
 */
const FileNodeViewPluginViewFrame = memo(function FileNodeViewPluginViewFrame(
	props: FileNodeViewPluginViewFrame_Props,
) {
	const {
		regionRef,
		node,
		contentType,
		pluginName,
		pluginVersionId,
		fileViewId,
		fileViewTitle,
		entry,
		hasAgentViewContext,
		onRetry,
	} = props;
	const { membershipId, organizationId, workspaceId } = AppTenantProvider.useContext();
	const retryButtonRef = useRef<HTMLButtonElement | null>(null);
	const frameRef = useRef<PluginsUiFrame_Ref | null>(null);
	// Names the message inside the alert, so the Retry button can point at it and say what failed.
	const errorMessageId = `FileNodeViewPluginViewFrame-${useId()}-error`;
	const [sessionError, setSessionError] = useState<string | null>(null);
	const [isFrameStarted, setIsFrameStarted] = useState(false);
	// What the live region below says. It starts empty on purpose; the effect that fills it says why.
	const [statusMessage, setStatusMessage] = useState("");

	const loadingMessage = `Loading ${fileViewTitle}...`;
	const readyMessage = `${fileViewTitle} is ready.`;

	useAiChatUiContextPluginSource(
		hasAgentViewContext ? { pluginName, title: fileViewTitle, kind: "file_view" } : null,
		frameRef,
	);

	const mintSession = useFn(() =>
		app_convex.action(app_convex_api.plugins_ui.mint_file_view_session, {
			membershipId,
			pluginName,
			fileViewId,
			fileNodeId: node._id,
		}),
	);

	const getInitContext = useFn<PluginsUiFrame_Props["getInitContext"]>(() => ({
		kind: "file_view",
		pluginName,
		fileViewId,
		fileViewTitle,
		organizationId,
		workspaceId,
		file: {
			fileNodeId: node._id,
			name: node.name,
			path: node.path,
			contentType,
		},
	}));

	// The error replaces the iframe, and any focus that was inside it, so move focus to the one
	// available action. The move is not unconditional. The frame reports failures nobody is waiting
	// for: the mint refusing a session, the startup deadline running out, the plugin flooding the
	// bridge with ready messages, the frame loading a second document, or a renewal refused much
	// later. By then the member may be working elsewhere on the screen, so ask where focus is first.
	useEffect(() => {
		if (sessionError !== null && can_take_focus(regionRef.current)) {
			retryButtonRef.current?.focus();
		}
	}, [sessionError]);

	// A polite live region is read out when new text lands in a region the screen reader is already
	// watching. Inserting the region with its text already inside it is the one case that is not
	// reliably announced. So the region below is always in the DOM and starts empty, and this effect
	// writes the sentence one commit later. The same region also says when the wait is over. A start
	// that fails already tells the member: the alert speaks, and focus moves onto Retry. A start that
	// works moves no focus, and the cover is hidden from screen readers, so without this second
	// sentence the member would hear the wait begin and never hear it end.
	useEffect(() => {
		setStatusMessage(isFrameStarted ? readyMessage : loadingMessage);
	}, [isFrameStarted, loadingMessage, readyMessage]);

	if (sessionError !== null) {
		return (
			<div
				className={"FileNodeViewPluginViewFrame-error" satisfies FileNodeViewPluginViewFrame_ClassNames}
				role="alert"
			>
				{/* Focus moves onto Retry as this alert appears, and a screen reader then describes the
				    focused button. Its whole name is "Retry", so the member would hear nothing about what
				    failed. aria-describedby ties the message to the button and gives them the reason. */}
				<span id={errorMessageId}>{sessionError}</span>
				<MyButton ref={retryButtonRef} aria-describedby={errorMessageId} onClick={onRetry}>
					Retry
				</MyButton>
			</div>
		);
	}

	return (
		<>
			{/* What a screen reader announces. This region is always here and starts empty; the effect
			    above says why. */}
			<div className="sr-only" role="status" aria-live="polite">
				{statusMessage}
			</div>
			{/* The same sentence on screen, hidden from screen readers so it is not said twice. The
			    frame stays mounted under this cover: it is the frame that reports the handshake, so
			    unmounting it would remove the very thing being waited for. */}
			{isFrameStarted ? null : (
				<div
					className={"FileNodeViewPluginViewFrame-loading" satisfies FileNodeViewPluginViewFrame_ClassNames}
					aria-hidden
				>
					<MySpinner size="16px" />
					<span>{loadingMessage}</span>
				</div>
			)}
			{/* `inert` while the cover is up. The cover is opaque, but the iframe underneath still takes
			    clicks and still sits in the tab order. Without this a keyboard member can tab into a
			    frame this view just told them has not started, and land inside a cross-origin document
			    with nothing on screen. It goes on this wrapper because `PluginsUiFrame` renders the
			    iframe from its own fixed prop list and forwards nothing else. */}
			<div
				className={"FileNodeViewPluginViewFrame" satisfies FileNodeViewPluginViewFrame_ClassNames}
				inert={!isFrameStarted}
			>
				<PluginsUiFrame
					ref={frameRef}
					membershipId={membershipId}
					pluginName={pluginName}
					pluginVersionId={pluginVersionId}
					entry={entry}
					title={fileViewTitle}
					kindLabel="plugin view"
					hasAgentViewContext={hasAgentViewContext}
					mintSession={mintSession}
					getInitContext={getInitContext}
					onStarted={() => setIsFrameStarted(true)}
					// The state setter is the handler: the frame hands over the sentence and this component
					// shows it. A setter identity never changes, and the frame's bridge effect lists
					// `onError` in its dependencies, so a changing one would tear the frame down.
					onError={setSessionError}
				/>
			</div>
		</>
	);
});
// #endregion plugin view

// #region folder
const FILE_NODE_VIEW_FOLDER_INITIAL_VISIBLE_ITEMS_COUNT = 5;

type FileNodeViewFolder_ClassNames = "FileNodeViewFolder" | "FileNodeViewFolder-mode-monaco";

type FileNodeViewFolderRow = NonNullable<ReturnType<typeof useFilesSortedChildren>["rows"]>[number];

const FILE_NODE_VIEW_FOLDER_COLUMNS = ["name", "updated_by", "updated", "created", "extension", "size"];

function get_folder_columns(columns: readonly string[]) {
	return [
		...FILE_NODE_VIEW_FOLDER_COLUMNS.filter((field) => columns.includes(field)),
		...columns.filter((field) => !FILE_NODE_VIEW_FOLDER_COLUMNS.includes(field)).sort(),
	];
}

type FileNodeViewFolderFieldChain = {
	cursors: Array<string | null>;
	pageCount: number;
};

function get_folder_target_key(target: files_PendingTarget) {
	return `${target.kind}:${target.id}`;
}

type FileNodeViewFolderColumnValues = {
	state: "loading" | "ready" | "failed" | "refused";
	values: Record<string, string | number | boolean | null>;
	previews: Record<string, boolean>;
};

function useFolderColumnValues(args: {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	folderId: app_convex_Doc<"files_nodes">["parentId"];
	targets: files_PendingTarget[];
	fields: string[];
}) {
	const scope = JSON.stringify([args.membershipId, args.folderId, args.fields]);
	const targetsText = JSON.stringify(args.targets);
	const fieldsText = JSON.stringify(args.fields);
	const [pages, setPages] = useState({ scope, chains: {} as Record<string, FileNodeViewFolderFieldChain> });
	const [retrying, setRetrying] = useState<string[]>([]);
	const sources = useMemo(() => {
		if (fieldsText === "[]") return [];
		return (JSON.parse(targetsText) as files_PendingTarget[]).map((target) => ({
			key: get_folder_target_key(target),
			target,
			chain: (pages.scope === scope ? pages.chains[get_folder_target_key(target)] : undefined) ?? {
				cursors: [null],
				pageCount: 1,
			},
		}));
	}, [fieldsText, pages, scope, targetsText]);
	const queries = useMemo(() => {
		const fields = JSON.parse(fieldsText) as string[];
		return Object.fromEntries(
			sources.flatMap((source) =>
				retrying.includes(source.key)
					? []
					: source.chain.cursors.map((afterField, index) => [
							`${source.key}:${index}`,
							{
								query: app_convex_api.files_metadata.get_field_values,
								args: { membershipId: args.membershipId, target: source.target, fields, afterField },
							},
						]),
			),
		);
	}, [args.membershipId, fieldsText, retrying, sources]);
	const responses = useQueries(queries);
	const progress = useMemo(() => {
		const results: Record<string, FileNodeViewFolderColumnValues> = {};
		const chains: Record<string, FileNodeViewFolderFieldChain> = {};
		for (const source of sources) {
			let chain = source.chain;
			let state: FileNodeViewFolderColumnValues["state"] = "loading";
			let values: FileNodeViewFolderColumnValues["values"] = {};
			let previews: FileNodeViewFolderColumnValues["previews"] = {};
			for (const [index, afterField] of chain.cursors.entries()) {
				const response: FunctionReturnType<typeof app_convex_api.files_metadata.get_field_values> | Error | undefined =
					responses[`${source.key}:${index}`];
				if (response === undefined) break;
				if (response instanceof Error || response === null) {
					state = response === null ? "refused" : "failed";
					values = {};
					previews = {};
					chain = { ...chain, cursors: chain.cursors.slice(0, index + 1) };
					break;
				}
				for (const value of response.values) {
					values[value.field] = value.value;
					previews[value.field] = value.isPreview;
				}
				if (response.isDone) {
					state = "ready";
					chain = { ...chain, cursors: chain.cursors.slice(0, index + 1) };
					break;
				}
				if (
					response.values.length === 0 ||
					response.afterField === null ||
					response.afterField === afterField ||
					index + 1 >= args.fields.length
				) {
					state = "failed";
					values = {};
					previews = {};
					break;
				}
				if (response.afterField !== chain.cursors[index + 1]) {
					chain = { ...chain, cursors: [...chain.cursors.slice(0, index + 1), response.afterField] };
					break;
				}
			}
			results[source.key] = { state, values, previews };
			chains[source.key] = chain;
		}
		return { results, chains };
	}, [args.fields.length, responses, sources]);
	const chainsText = JSON.stringify(progress.chains);
	useEffect(() => {
		if (pages.scope === scope && JSON.stringify(pages.chains) === chainsText) return;
		setPages({ scope, chains: JSON.parse(chainsText) as typeof pages.chains });
	}, [chainsText, pages, scope]);
	useEffect(() => {
		if (retrying.length === 0) return;
		const timeout = setTimeout(() => setRetrying([]), 0);
		return () => clearTimeout(timeout);
	}, [retrying, scope]);
	const handleRetry = useFn((key: string) => {
		setRetrying((current) => [...current, key]);
		setPages((current) => ({
			scope,
			chains: {
				...(current.scope === scope ? current.chains : {}),
				[key]: { cursors: [null], pageCount: 1 },
			},
		}));
	});
	return { values: progress.results, queryCount: Object.keys(queries).length, onRetry: handleRetry };
}

/**
 * The table's Show more state. `FileNodeView` keeps it above the presence supplier, so it survives when
 * the folder view mounts again, for example when the folder README turns unreadable and readable. A
 * view of another membership or folder does not count.
 */
type FileNodeViewFolder_TableView = {
	scope: string;
	showAllItems: boolean;
	showAllFolders: boolean;
	wanted: useFilesSortedChildren_Wanted;
};

function get_folder_table_view(tableView: FileNodeViewFolder_TableView | null, scope: string) {
	return tableView?.scope === scope
		? tableView
		: { scope, showAllItems: false, showAllFolders: false, wanted: { main: null, folders: null } };
}

type FileNodeViewFolder_Props = {
	folderItemId: app_convex_Doc<"files_nodes">["parentId"];
	fileNodesList: FileNodeViewContent_Props["fileNodesList"];
	protectedDescendantIds: ReadonlySet<app_convex_Id<"files_nodes">>;
	pendingUpdateId?: app_convex_Id<"files_pending_updates">;
	committedAssetId: FileEditor_Props["committedAssetId"];
	pendingUpdatesLoaded: FileEditor_Props["pendingUpdatesLoaded"];
	serverSequence?: number;
	yjsLastSequenceId?: app_convex_Id<"files_yjs_docs_last_sequences">;
	topSafeArea: number;
	editorMode: FileEditor_Mode;
	presenceStore: FileEditor_Props["presenceStore"];
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	viewSelectPortalHost: HTMLElement;
	/**
	 * The committed filter and sort tokens of the table bar. They come from the URL `filter` param.
	 */
	committedQuery: string;
	/**
	 * The text typed in the table bar. It comes from the URL `view_q` param.
	 */
	viewQuery: string;
	/**
	 * The table columns, like `name,updated,metadata.stage`. They come from the URL `columns` param.
	 * Null shows the default columns.
	 */
	columnsParam: string | null;
	tableView: FileNodeViewFolder_TableView | null;
	setTableView: Dispatch<SetStateAction<FileNodeViewFolder_TableView | null>>;
	onQueryChange: FileNodeViewFolderFilterBar_Props["onChange"];
	onColumnsParamChange: (columnsParam: string | null) => void;
	onEditorModeChange: (mode: FileEditor_Mode, options?: { replace?: boolean }) => void;
};

const FileNodeViewFolder = memo(function FileNodeViewFolder(props: FileNodeViewFolder_Props) {
	const {
		folderItemId,
		fileNodesList,
		protectedDescendantIds,
		pendingUpdateId,
		committedAssetId,
		pendingUpdatesLoaded,
		serverSequence,
		yjsLastSequenceId,
		topSafeArea,
		editorMode,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		viewSelectPortalHost,
		committedQuery,
		viewQuery,
		columnsParam,
		tableView,
		setTableView,
		onQueryChange,
		onColumnsParamChange,
		onEditorModeChange,
	} = props;

	const { membershipId, organizationName, workspaceName } = AppTenantProvider.useContext();
	const convex = useConvex();
	const { move } = FilesClipboardProvider.useContext();

	// The table waits for the folder's saved sort, so it never loads by name first and then sorts again.
	// The folder's own queries use the query cache, so going back to a folder shows it at once. Row
	// queries stay uncached. The cache keeps at most 250 idle queries, and the rows of a big folder would
	// push out the folder's own queries.
	const folderSort = useCachedQuery(app_convex_api.files_folder_sorts.get_folder_sort, {
		membershipId,
		folderId: folderItemId,
	});
	const folderScope = JSON.stringify([membershipId, folderItemId]);
	const currentTableView = get_folder_table_view(tableView, folderScope);
	// Use an updater: one click can change the flags and the wanted counts in two calls.
	const updateTableView = (
		update: (view: FileNodeViewFolder_TableView) => Partial<Omit<FileNodeViewFolder_TableView, "scope">>,
	) => {
		setTableView((current) => {
			const view = get_folder_table_view(current, folderScope);
			return { ...view, ...update(view) };
		});
	};
	const columns = get_folder_columns(columnsParam?.split(",") ?? files_table_DEFAULT_COLUMNS);
	const [columnsOpen, setColumnsOpen] = useState({ scope: folderScope, open: false });
	const [activeTargets, setActiveTargets] = useState({ scope: folderScope, keys: [] as string[] });
	const [isSavingSort, setIsSavingSort] = useState(false);
	// The URL holds the filter and the sort tokens. The sort tokens win over the folder's saved sort,
	// so a viewer can sort without changing the folder for others.
	const parsedQuery = files_folder_table_query_parse(committedQuery);
	const urlSort = files_folder_table_query_to_sort(parsedQuery);
	const filter = files_folder_table_query_to_filter(parsedQuery.filter, get_folder_filter_day_bounds);
	const namePrefix = filter === null ? null : (parsedQuery.namePrefix?.value ?? null);
	// A filter picks the index, and the index fixes the order. The direction comes from the URL sort
	// token when it names that field, else A to Z. So a filter never changes the saved sort, and
	// removing the filter brings the saved sort back.
	const filterOrderField = filter === null ? null : files_table_filter_order_field(filter);
	const sort: files_sort_Sort | null =
		filterOrderField !== null
			? [
					{
						field: filterOrderField,
						direction: urlSort?.[0]?.field === filterOrderField ? urlSort[0].direction : "asc",
					},
				]
			: (urlSort ?? folderSort?.sort ?? null);
	const sortedChildren = useFilesSortedChildren({
		membershipId,
		folderId: folderItemId,
		sort,
		filter,
		namePrefix,
		sortRefused: folderSort?.refused === true,
		wanted: currentTableView.wanted,
		onWantedChange: (wanted) => updateTableView((view) => ({ wanted: { ...view.wanted, ...wanted } })),
	});
	const sortedFolders = sortedChildren.folders;
	const isFolderFailed = folderSort === null;
	const isShowingHeldRows = sortedChildren.isShowingHeldRows;
	// A table row can be on a page the tree store has not loaded, so the move checks read both lists.
	// A set keeps this linear: both lists can hold thousands of rows. A locked row cannot move or take
	// a drop, so it stays out.
	const treeNodeIds = new Set(fileNodesList?.map((node) => node._id));
	const savedNodesList = [
		...(fileNodesList ?? []),
		...[...(sortedChildren.rows ?? []), ...(sortedFolders?.rows ?? [])].flatMap((row) =>
			row.treeRow && !row.treeRow.locked && !treeNodeIds.has(row.treeRow._id) ? [row.treeRow] : [],
		),
	];
	const folderReadme = useCachedQuery(app_convex_api.files_tree.get_folder_readme, {
		membershipId,
		folderId: folderItemId,
	});
	const hasDrafts = useCachedQuery(app_convex_api.files_tree.has_drafts_in_folder, {
		membershipId,
		folderId: folderItemId,
	});

	const canWriteFolder = useCachedQuery(app_convex_api.files_tree.get_current_user_file_write_permission, {
		membershipId,
		nodeId: folderItemId,
	});
	// The archive answer is not part of the write permission. The create doors refuse an archived parent.
	const folderNode = savedNodesList.find((node) => node._id === folderItemId);
	const folderCanReceiveChildren =
		canWriteFolder === true && (folderItemId === files_ROOT_ID || folderNode?.archiveOperationId === null);

	// Moving a child out of a restricted folder needs Can manage on its source scope.
	// Keep manual `useMemo` in this group. Convex `useQueries` re-subscribes with a
	// render-phase setState whenever the queries object identity changes, and the React
	// Compiler leaves these hook arguments unmemoized (checked in the served compiled
	// output), so an inline object loops the render until React throws.
	// `restrictedScopeNodeIds` is memoized too because the query objects depend on its identity. The
	// table rows are new objects on every render, so memoize on the ids as text.
	const restrictedScopeNodeIdsText = JSON.stringify([
		...new Set(savedNodesList.flatMap((node) => (node.restrictedScopeNodeId ? [node.restrictedScopeNodeId] : []))),
	]);
	const restrictedScopeNodeIds = useMemo(
		() => JSON.parse(restrictedScopeNodeIdsText) as app_convex_Id<"files_nodes">[],
		[restrictedScopeNodeIdsText],
	);

	const restrictedScopeShareStates = useQueries(
		useMemo(
			() =>
				Object.fromEntries(
					restrictedScopeNodeIds.map((nodeId) => [
						nodeId,
						{
							query: app_convex_api.files_sharing.get_node_share_state,
							args: { membershipId, nodeId },
						},
					]),
				),
			[membershipId, restrictedScopeNodeIds],
		),
	);

	const canManageRestrictedScope = useFn((scopeNodeId: app_convex_Id<"files_nodes">) => {
		const shareState = restrictedScopeShareStates[scopeNodeId];
		return shareState != null && !(shareState instanceof Error) && shareState.canManage;
	});

	const { showAllItems, showAllFolders } = currentTableView;
	const [isCreatingReadme, setIsCreatingReadme] = useState(false);

	// The hook already sorts folders first, in the folder's sort. Pages that load later add rows at the end.
	// With a custom field, `childItems` holds the files, and the folders are a second list with their own
	// preview and Show more.
	const childItems = sortedChildren.rows ?? [];
	const visibleChildItems = showAllItems
		? childItems
		: childItems.slice(0, FILE_NODE_VIEW_FOLDER_INITIAL_VISIBLE_ITEMS_COUNT);
	const hiddenChildItemsCount = childItems.length - visibleChildItems.length;
	const folderItems = sortedFolders?.rows ?? [];
	const visibleFolderItems = showAllFolders
		? folderItems
		: folderItems.slice(0, FILE_NODE_VIEW_FOLDER_INITIAL_VISIBLE_ITEMS_COUNT);
	const hiddenFolderItemsCount = folderItems.length - visibleFolderItems.length;
	const valueTargets = [...visibleChildItems, ...visibleFolderItems].flatMap((row) =>
		activeTargets.scope === folderScope && activeTargets.keys.includes(get_folder_target_key(row.target))
			? [row.target]
			: [],
	);
	const columnValues = useFolderColumnValues({
		membershipId,
		folderId: folderItemId,
		targets: valueTargets,
		fields: columns
			.filter(
				(field) =>
					field.startsWith(files_metadata_METADATA_FIELD_PREFIX) ||
					field.startsWith(files_metadata_FRONTMATTER_FIELD_PREFIX),
			)
			.sort(),
	});
	const readmeNodeId = folderReadme?._id ?? null;
	const editorOptions =
		folderReadme && files_node_has_editable_text_content(folderReadme)
			? get_editor_view_options(folderReadme.textKind)
			: [];

	const handleViewChange = useFn((value: string) => {
		const editorOption = editorOptions.find((option) => option.value === value);
		if (editorOption) {
			onEditorModeChange(editorOption.value);
		}
	});

	const handleShowMoreClick = useFn(() => {
		if (isShowingHeldRows) return;
		updateTableView(() => ({ showAllItems: true }));
		// Every loaded row is already on screen, so ask the server for the next page.
		if (hiddenChildItemsCount === 0) {
			sortedChildren.loadMore();
		}
	});
	// The default columns drop the param, so Reset leaves no `columns` in the URL.
	const handleColumnsChange = useFn((nextColumns: string[]) => {
		const nextParam = get_folder_columns(nextColumns).join(",");
		onColumnsParamChange(nextParam === files_table_DEFAULT_COLUMNS.join(",") ? null : nextParam);
	});
	const handleColumnsOpenChange = useFn((open: boolean) => setColumnsOpen({ scope: folderScope, open }));
	const handleQueryChange = useFn<FileNodeViewFolderFilterBar_Props["onChange"]>((change) => {
		// A new filter or sort starts the table again from the first rows.
		if (change.committedQuery !== undefined) {
			updateTableView(() => ({ showAllItems: false, showAllFolders: false }));
		}
		onQueryChange(change);
	});
	const handleActiveTargetsChange = useFn((keys: string[]) => setActiveTargets({ scope: folderScope, keys }));

	// A sort from a column header or menu becomes sort tokens in the bar. It stays in this viewer's URL.
	const handleSortChange = useFn((nextSort: files_sort_Sort) => {
		handleQueryChange({ committedQuery: files_folder_table_query_with_sort(committedQuery, nextSort) });
	});

	// Only a writer can save. The tokens stay in the bar, so the viewer sees what was saved.
	const handleSaveSort = useFn(() => {
		if (urlSort === null) {
			return;
		}

		setIsSavingSort(true);
		convex
			.mutation(app_convex_api.files_folder_sorts.set_folder_sort, {
				membershipId,
				folderId: folderItemId,
				sort: urlSort,
			})
			.then((result) => {
				if (result._nay) {
					console.error("[FileNodeViewFolder.handleSaveSort] Failed to save the folder sort", {
						result,
						folderItemId,
					});
					toast.error("The sort could not be saved. Try again.");
					return;
				}

				toast.success("Sort saved for everyone.");
			})
			.catch((error) => {
				console.error("[FileNodeViewFolder.handleSaveSort] Error saving the folder sort", {
					error,
					folderItemId,
				});
				toast.error("The sort could not be saved. Try again.");
			})
			.finally(() => {
				setIsSavingSort(false);
			});
	});

	const handleShowLessClick = useFn(() => {
		updateTableView(() => ({ showAllItems: false }));
	});
	const handleShowMoreFoldersClick = useFn(() => {
		if (!sortedFolders || sortedFolders.isShowingHeldRows) return;
		updateTableView(() => ({ showAllFolders: true }));
		// Every loaded folder is already on screen, so ask the server for the next page.
		if (hiddenFolderItemsCount === 0) {
			sortedFolders.loadMore();
		}
	});
	const handleShowLessFoldersClick = useFn(() => {
		updateTableView(() => ({ showAllFolders: false }));
	});

	const handleCreateReadmeClick = useFn(() => {
		if (!folderCanReceiveChildren) {
			return;
		}

		setIsCreatingReadme(true);
		convex
			.action(app_convex_api.files_nodes_content.create_text_node, {
				membershipId,
				parentId: folderItemId,
				path: "README.md" satisfies files_SpecialFileName,
			})
			.then((result) => {
				if (result._nay) {
					console.error("[FileNodeViewFolder.handleCreateReadmeClick] Failed to create README", {
						result,
						folderItemId,
					});
				}
			})
			.catch((error) => {
				console.error("[FileNodeViewFolder.handleCreateReadmeClick] Error creating README", {
					error,
					folderItemId,
				});
			})
			.finally(() => {
				setIsCreatingReadme(false);
			});
	});

	/** The node the Archive dialog is about, or `null` while it is closed. */
	const [archiveNode, setArchiveNode] = useState<FilesArchiveModal_Node | null>(null);
	const archiveReturnFocusRef = useRef<HTMLElement | null>(null);

	const handleArchiveNode = useFn<FileNodeViewFolderExplorer_Props["onArchiveNode"]>((node, returnFocusElement) => {
		archiveReturnFocusRef.current = returnFocusElement;
		setArchiveNode({ _id: node._id, name: node.name, path: node.path, kind: node.kind });
	});

	const handleArchiveModalClose = useFn(() => {
		setArchiveNode(null);
	});

	// The archived row leaves through the live tree query, so there is nothing else to do here.
	const handleArchived = useFn(() => {
		setArchiveNode(null);
	});

	const handleCanMoveFileNodeToParent = useFn(
		(args: { fileNodeId: app_convex_Id<"files_nodes">; targetParentId: app_convex_Doc<"files_nodes">["parentId"] }) => {
			const sourceNode = savedNodesList.find((node) => node._id === args.fileNodeId);
			const targetNode = savedNodesList.find((node) => node._id === args.targetParentId);

			// Move needs the named item and its parent. Protected children keep their rules
			// and do not block the folder.
			if (
				!sourceNode ||
				!sourceNode.canWrite ||
				!folderCanReceiveChildren ||
				(args.targetParentId !== files_ROOT_ID && targetNode?.canWrite !== true)
			) {
				return false;
			}
			return can_move_file_node_to_parent({
				fileNodesList: savedNodesList,
				fileNodeId: args.fileNodeId,
				targetParentId: args.targetParentId,
				canManageRestrictedScope,
			});
		},
	);

	const handleMoveFileNodesToParent = useFn(
		(args: {
			fileNodeIds: app_convex_Id<"files_nodes">[];
			targetParentId: app_convex_Doc<"files_nodes">["parentId"];
		}) => {
			const movedFileNodeIds = args.fileNodeIds.filter((fileNodeId) => {
				return handleCanMoveFileNodeToParent({
					fileNodeId,
					targetParentId: args.targetParentId,
				});
			});
			if (movedFileNodeIds.length === 0) {
				return;
			}

			move(movedFileNodeIds, args.targetParentId);
		},
	);

	const folderBrowserContent = (
		<FileNodeViewFolderBody topSafeArea={topSafeArea}>
			{isFolderFailed ? <p role="alert">This folder could not be loaded.</p> : null}
			{!isFolderFailed && (
				<FileNodeViewFolderExplorer
					key={folderScope}
					visibleChildItems={visibleChildItems}
					hasMoreChildItems={hiddenChildItemsCount > 0 || (sortedChildren.rows !== undefined && !sortedChildren.isDone)}
					isDone={sortedChildren.isDone}
					folderId={folderItemId}
					columns={columns}
					columnsOpen={columnsOpen.scope === folderScope && columnsOpen.open}
					committedQuery={committedQuery}
					viewQuery={viewQuery}
					filter={filter}
					rowsFilter={sortedChildren.rowsFilter}
					namePrefix={namePrefix}
					rowsNamePrefix={sortedChildren.rowsNamePrefix}
					isShowingHeldRows={isShowingHeldRows}
					columnValues={columnValues.values}
					activeValueTargetCount={valueTargets.length}
					valueQueryCount={columnValues.queryCount}
					sort={sort ?? files_sort_DEFAULT}
					rowsSort={sortedChildren.rowsSort}
					// A filter fixes the order, so the URL sort is not the order on screen. So Save sort shows only when no filter is on.
					canSaveSort={folderSort?.canSave === true && urlSort !== null && filter === null}
					isSavingSort={isSavingSort}
					isSortBusy={sortedChildren.isBusy}
					fieldMode={sortedChildren.fieldMode}
					folderList={
						sortedFolders === null
							? null
							: {
									visibleItems: visibleFolderItems,
									hasMore: hiddenFolderItemsCount > 0 || (sortedFolders.rows !== undefined && !sortedFolders.isDone),
									isDone: sortedFolders.isDone,
									isBusy: sortedFolders.isBusy,
									isShowingHeldRows: sortedFolders.isShowingHeldRows,
									canShowLess: showAllFolders && folderItems.length > FILE_NODE_VIEW_FOLDER_INITIAL_VISIBLE_ITEMS_COUNT,
								}
					}
					hasDrafts={hasDrafts === true}
					organizationName={organizationName}
					workspaceName={workspaceName}
					protectedDescendantIds={protectedDescendantIds}
					canPasteIntoFolder={folderCanReceiveChildren}
					canMoveFileNodeToParent={handleCanMoveFileNodeToParent}
					onArchiveNode={handleArchiveNode}
					onMoveFileNodesToParent={handleMoveFileNodesToParent}
					onColumnsChange={handleColumnsChange}
					onColumnsOpenChange={handleColumnsOpenChange}
					onQueryChange={handleQueryChange}
					onSortChange={handleSortChange}
					onSaveSort={handleSaveSort}
					onActiveTargetsChange={handleActiveTargetsChange}
					onRetryValues={columnValues.onRetry}
					onShowMoreClick={handleShowMoreClick}
					canShowLess={showAllItems && childItems.length > FILE_NODE_VIEW_FOLDER_INITIAL_VISIBLE_ITEMS_COUNT}
					onShowLessClick={handleShowLessClick}
					onShowMoreFoldersClick={handleShowMoreFoldersClick}
					onShowLessFoldersClick={handleShowLessFoldersClick}
				/>
			)}
			<FileNodeViewFolderReadme
				readmeNodeId={readmeNodeId}
				isReadmeLoading={folderReadme === undefined}
				canWrite={folderCanReceiveChildren}
				isCreatingReadme={isCreatingReadme}
				onCreateReadmeClick={handleCreateReadmeClick}
			/>
		</FileNodeViewFolderBody>
	);

	const readmeEditor = readmeNodeId ? (
		<FileNodeViewFolderReadmeEditor
			readmeNodeId={readmeNodeId}
			writeBlockedReason={folderReadme?.writeBlockedReason ?? null}
			pendingUpdateId={pendingUpdateId}
			// The README node owns its shape: a README.md created by copying a plain text file is
			// plain text, and the embed must open it the same way the file view does.
			rootKind={folderReadme?.textKind ?? "rich_text"}
			monacoLanguageId={files_monaco_language_id_of_content_type(folderReadme?.contentType)}
			nonCollaborative={folderReadme?.collaborationEnabled === false}
			committedAssetId={committedAssetId}
			pendingUpdatesLoaded={pendingUpdatesLoaded}
			serverSequence={serverSequence}
			yjsLastSequenceId={yjsLastSequenceId}
			editorMode={editorMode}
			presenceStore={presenceStore}
			commentsPortalHost={commentsPortalHost}
			toolbarPortalHost={toolbarPortalHost}
			onEditorModeChange={onEditorModeChange}
			topViewZoneSlot={editorMode !== "rich_text_editor" ? folderBrowserContent : undefined}
		/>
	) : null;

	return (
		<div
			className={cn(
				"FileNodeViewFolder" satisfies FileNodeViewFolder_ClassNames,
				editorMode !== "rich_text_editor" &&
					readmeNodeId &&
					("FileNodeViewFolder-mode-monaco" satisfies FileNodeViewFolder_ClassNames),
			)}
		>
			{editorOptions.length > 0 &&
				createPortal(
					<FileNodeViewViewSelect options={editorOptions} value={editorMode} onValueChange={handleViewChange} />,
					viewSelectPortalHost,
				)}
			{editorMode !== "rich_text_editor" && readmeNodeId ? (
				readmeEditor
			) : (
				<>
					{folderBrowserContent}
					{readmeEditor}
				</>
			)}
			<FilesArchiveModal
				nodes={archiveNode ? [archiveNode] : null}
				returnFocusRef={archiveReturnFocusRef}
				onClose={handleArchiveModalClose}
				onArchived={handleArchived}
			/>
		</div>
	);
});
// #endregion folder

// #region toolbar
type FileNodeViewToolbarFolderActions_ClassNames =
	| "FileNodeViewToolbarFolderActions"
	| "FileNodeViewToolbarFolderActions-action"
	| "FileNodeViewToolbarFolderActions-action-icon";

type FileNodeViewToolbarFolderActions_Props = {
	disabled: boolean;
	folderItemId: app_convex_Doc<"files_nodes">["parentId"];
	onCreateNode: (kind: app_convex_Doc<"files_nodes">["kind"]) => void;
};

const FileNodeViewToolbarFolderActions = memo(function FileNodeViewToolbarFolderActions(
	props: FileNodeViewToolbarFolderActions_Props,
) {
	const { disabled, folderItemId, onCreateNode } = props;
	const actionsRef = useRef<HTMLDivElement | null>(null);
	FilesClipboardProvider.useHotkeys({
		target: actionsRef,
		getSourceIds: () => [],
		getTargetParentId: () => (disabled ? null : folderItemId),
	});

	return (
		<div
			ref={actionsRef}
			role="group"
			aria-label="Create files and folders"
			className={"FileNodeViewToolbarFolderActions" satisfies FileNodeViewToolbarFolderActions_ClassNames}
		>
			<MyIconButton
				className={"FileNodeViewToolbarFolderActions-action" satisfies FileNodeViewToolbarFolderActions_ClassNames}
				variant="ghost-highlightable"
				tooltip="New file"
				disabled={disabled}
				onClick={() => onCreateNode("file")}
			>
				<MyIconButtonIcon
					className={
						"FileNodeViewToolbarFolderActions-action-icon" satisfies FileNodeViewToolbarFolderActions_ClassNames
					}
				>
					<FilePlus />
				</MyIconButtonIcon>
			</MyIconButton>
			<MyIconButton
				className={"FileNodeViewToolbarFolderActions-action" satisfies FileNodeViewToolbarFolderActions_ClassNames}
				variant="ghost-highlightable"
				tooltip="New folder"
				disabled={disabled}
				onClick={() => onCreateNode("folder")}
			>
				<MyIconButtonIcon
					className={
						"FileNodeViewToolbarFolderActions-action-icon" satisfies FileNodeViewToolbarFolderActions_ClassNames
					}
				>
					<FolderPlus />
				</MyIconButtonIcon>
			</MyIconButton>
		</div>
	);
});

type FileNodeViewToolbarFileDownloadAction_ClassNames =
	| "FileNodeViewToolbarFileDownloadAction"
	| "FileNodeViewToolbarFileDownloadAction-button"
	| "FileNodeViewToolbarFileDownloadAction-button-icon";

type FileNodeViewToolbarFileDownloadAction_Props = {
	node: FileNodeViewResolvedNode | null | undefined;
};

const FileNodeViewToolbarFileDownloadAction = memo(function FileNodeViewToolbarFileDownloadAction(
	props: FileNodeViewToolbarFileDownloadAction_Props,
) {
	const { node } = props;

	const convex = useConvex();

	const { membershipId } = AppTenantProvider.useContext();

	const [isDownloading, setIsDownloading] = useState(false);

	const handleDownload = useFn(() => {
		if (node?.kind !== "file" || !node.assetId || isDownloading) {
			return;
		}

		const fileNodeId = node._id;
		const filename = node.name;

		setIsDownloading(true);
		void convex
			.action(app_convex_api.r2.create_signed_download_url, {
				membershipId,
				fileNodeId,
			})
			.then(async (signedDownloadUrl) => {
				if (signedDownloadUrl._nay) {
					console.error("[FileNodeViewToolbarFileDownloadAction.handleDownload] Failed to create download URL", {
						result: signedDownloadUrl,
						fileNodeId,
					});
					toast.error(signedDownloadUrl._nay.message ?? "Failed to create download URL");
					return;
				}

				const response = await fetch(signedDownloadUrl._yay.url);
				if (!response.ok) {
					console.error("[FileNodeViewToolbarFileDownloadAction.handleDownload] Failed to fetch download", {
						status: response.status,
						fileNodeId,
					});
					toast.error("Failed to download file");
					return;
				}

				const responseBlob = await response.blob();
				files_download_blob({
					blob: responseBlob,
					filename,
				});
			})
			.catch((error) => {
				console.error("[FileNodeViewToolbarFileDownloadAction.handleDownload] Error downloading file", {
					error,
					fileNodeId,
				});
				toast.error(error instanceof Error ? error.message : "Failed to download file");
			})
			.finally(() => {
				setIsDownloading(false);
			});
	});

	// Only an uploaded file has stored bytes to download.
	if (node?.kind !== "file" || !node.assetId) {
		return null;
	}

	return (
		<div className={"FileNodeViewToolbarFileDownloadAction" satisfies FileNodeViewToolbarFileDownloadAction_ClassNames}>
			<MyIconButton
				className={
					"FileNodeViewToolbarFileDownloadAction-button" satisfies FileNodeViewToolbarFileDownloadAction_ClassNames
				}
				variant="ghost-highlightable"
				tooltip="Download"
				// Keep the file name in the accessible name so the button stays identifiable in a page with several actions.
				aria-label={`Download ${node.name}`}
				disabled={isDownloading}
				aria-busy={isDownloading}
				onClick={handleDownload}
			>
				<MyIconButtonIcon
					className={
						"FileNodeViewToolbarFileDownloadAction-button-icon" satisfies FileNodeViewToolbarFileDownloadAction_ClassNames
					}
				>
					<Download />
				</MyIconButtonIcon>
			</MyIconButton>
		</div>
	);
});

type FileNodeViewToolbar_ClassNames =
	| "FileNodeViewToolbar"
	| "FileNodeViewToolbar-surface"
	| "FileNodeViewToolbar-view-select"
	| "FileNodeViewToolbar-editor-actions";

type FileNodeViewToolbar_Props = {
	editorActionsRef: React.Ref<HTMLDivElement>;
	viewSelectRef: React.Ref<HTMLDivElement>;
	showEditorActions: boolean;
	folderActionsSlot: React.ReactNode;
	fileActionsSlot: React.ReactNode;
};

const FileNodeViewToolbar = memo(function FileNodeViewToolbar(props: FileNodeViewToolbar_Props) {
	const { editorActionsRef, viewSelectRef, showEditorActions, folderActionsSlot, fileActionsSlot } = props;

	return (
		<div
			className={cn(
				"FileNodeViewToolbar" satisfies FileNodeViewToolbar_ClassNames,
				"app-scrollable" satisfies AppClassName,
			)}
		>
			<div
				role="toolbar"
				aria-label="File actions"
				className={"FileNodeViewToolbar-surface" satisfies FileNodeViewToolbar_ClassNames}
			>
				<div
					ref={viewSelectRef}
					className={"FileNodeViewToolbar-view-select" satisfies FileNodeViewToolbar_ClassNames}
				></div>
				{folderActionsSlot}
				{fileActionsSlot}
				<div
					id={FILE_NODE_VIEW_TOOLBAR_EDITOR_ACTIONS_ID}
					ref={editorActionsRef}
					hidden={!showEditorActions}
					inert={!showEditorActions}
					className={"FileNodeViewToolbar-editor-actions" satisfies FileNodeViewToolbar_ClassNames}
				></div>
			</div>
		</div>
	);
});
// #endregion toolbar

// #region folder create node modal
/**
 * The create dialog of the shown folder. The toolbar buttons and the empty folder state both open it.
 */
type FileNodeViewCreateNodeContextValue = {
	canCreate: boolean;
	isCreatingNode: boolean;
	/**
	 * Why the user cannot create here, or `null` when there is no reason to show.
	 */
	unavailableMessage: string | null;
	openCreateNode: (kind: app_convex_Doc<"files_nodes">["kind"]) => void;
};

const FileNodeViewCreateNodeContext = createContext<FileNodeViewCreateNodeContextValue | null>(null);

type FileNodeViewToolbarCreateNodeActions_Props = {
	children: (folderActionsSlot: FileNodeViewToolbar_Props["folderActionsSlot"]) => React.ReactNode;
	folderItemId: FileNodeViewFolder_Props["folderItemId"] | null;
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	fileNodesList: FileNodeViewFolder_Props["fileNodesList"];
};

const FileNodeViewToolbarCreateNodeActions = memo(function FileNodeViewToolbarCreateNodeActions(
	props: FileNodeViewToolbarCreateNodeActions_Props,
) {
	const { children, folderItemId, membershipId, fileNodesList } = props;

	const convex = useConvex();
	const canWrite = useQuery(
		app_convex_api.files_tree.get_current_user_file_write_permission,
		folderItemId ? { membershipId, nodeId: folderItemId } : "skip",
	);
	const folderNode = fileNodesList?.find((node) => node._id === folderItemId);
	const canReceiveChildren =
		canWrite === true && (folderItemId === files_ROOT_ID || folderNode?.archiveOperationId === null);
	const createUnavailableMessage =
		canWrite === false
			? folderNode?.writeBlockedReason === "read_only"
				? "A file policy blocks creating files here."
				: folderNode?.writeBlockedReason === "in_trash"
					? "This folder is in Trash. Restore it to create files here."
					: "You don't have permission to create files here."
			: null;

	const createNodeModalRef = useRef<FileNodeViewFolderCreateNodeModal_Ref | null>(null);
	const [isCreatingNode, setIsCreatingNode] = useState(false);

	const siblingNames =
		folderItemId && fileNodesList
			? fileNodesList
					.filter((item) => item.parentId === folderItemId && item.archiveOperationId === null)
					.map((child) => child.name)
			: [];

	const handleCreateNodeModalOpen = useFn((kind: app_convex_Doc<"files_nodes">["kind"]) => {
		if (!folderItemId || !canReceiveChildren) {
			return;
		}

		createNodeModalRef.current?.open(kind);
	});

	const handleCreateNodeSubmit = useFn((args: { kind: app_convex_Doc<"files_nodes">["kind"]; path: string }) => {
		const { kind, path } = args;
		if (!folderItemId) {
			return Promise.resolve("Select a folder before creating a node.");
		}
		if (canWrite !== true) {
			return Promise.resolve("You don't have permission to create files here.");
		}
		if (!canReceiveChildren) {
			return Promise.resolve("This folder is read-only.");
		}

		setIsCreatingNode(true);
		const createNodePromise =
			kind === "folder"
				? convex.mutation(app_convex_api.files_nodes.create_folder_node, {
						membershipId,
						parentId: folderItemId,
						path,
					})
				: convex.action(app_convex_api.files_nodes_content.create_text_node, {
						membershipId,
						parentId: folderItemId,
						path,
					});

		return createNodePromise
			.then((result) => {
				if (result._nay) {
					console.error("[FileNodeViewToolbarCreateNodeActions.handleCreateNodeSubmit] Failed to create node", {
						result,
						folderItemId,
						kind,
					});
					return result._nay.message;
				}

				return null;
			})
			.catch((error) => {
				console.error("[FileNodeViewToolbarCreateNodeActions.handleCreateNodeSubmit] Error creating node", {
					error,
					folderItemId,
					kind,
				});
				return `Failed to create ${kind}.`;
			})
			.finally(() => {
				setIsCreatingNode(false);
			});
	});

	const folderActionsSlot = folderItemId ? (
		<FileNodeViewToolbarFolderActions
			disabled={!canReceiveChildren || isCreatingNode}
			folderItemId={folderItemId}
			onCreateNode={handleCreateNodeModalOpen}
		/>
	) : null;

	return (
		<>
			{folderItemId && (
				<FileNodeViewFolderCreateNodeModal
					ref={createNodeModalRef}
					membershipId={membershipId}
					folderItemId={folderItemId}
					fileNodesList={fileNodesList}
					siblingNames={siblingNames}
					canWrite={canReceiveChildren}
					unavailableMessage={createUnavailableMessage}
					isCreatingNode={isCreatingNode}
					onCreateNode={handleCreateNodeSubmit}
				/>
			)}
			<FileNodeViewCreateNodeContext.Provider
				value={{
					canCreate: canReceiveChildren,
					isCreatingNode,
					unavailableMessage: createUnavailableMessage,
					openCreateNode: handleCreateNodeModalOpen,
				}}
			>
				{children(folderActionsSlot)}
			</FileNodeViewCreateNodeContext.Provider>
		</>
	);
});
// #endregion folder create node modal

// #region folder body
type FileNodeViewFolderBody_ClassNames = "FileNodeViewFolderBody";

type FileNodeViewFolderBody_CssVars = {
	"--FileNodeViewFolderBody-top-safe-area": string;
};

type FileNodeViewFolderBody_Props = {
	topSafeArea: number;
	children: React.ReactNode;
};

const FileNodeViewFolderBody = memo(function FileNodeViewFolderBody(props: FileNodeViewFolderBody_Props) {
	const { topSafeArea, children } = props;

	return (
		<div
			className={"FileNodeViewFolderBody" satisfies FileNodeViewFolderBody_ClassNames}
			style={sx({
				"--FileNodeViewFolderBody-top-safe-area": `${topSafeArea}px`,
			} satisfies Partial<FileNodeViewFolderBody_CssVars>)}
		>
			{children}
		</div>
	);
});
// #endregion folder body

// #region folder explorer row
const full_value_page_schema = z.object({
	values: z.array(
		z.object({ valueIndex: z.number().int().nonnegative(), field: z.string() }).and(
			z.union([
				z.object({ valueKind: z.literal("string"), value: z.string() }),
				z.object({ valueKind: z.literal("number"), value: z.number() }),
				z.object({ valueKind: z.literal("boolean"), value: z.boolean() }),
				z.object({ valueKind: z.literal("maybe_date"), value: z.iso.datetime() }),
				z.object({
					valueKind: z.literal("string"),
					fragment: z.string(),
					offset: z.number().int().nonnegative(),
					totalLength: z.number().int().nonnegative(),
				}),
			]),
		),
	),
	isDone: z.boolean(),
});

type FileNodeViewFolderFullValue = Extract<
	z.infer<typeof full_value_page_schema>["values"][number],
	{ value: unknown }
>;

type FileNodeViewFolderFullValueModal_ClassNames =
	| "FileNodeViewFolderFullValueModal"
	| "FileNodeViewFolderFullValueModal-value"
	| "FileNodeViewFolderFullValueModal-label"
	| "FileNodeViewFolderFullValueModal-error";

const FileNodeViewFolderFullValueModal = memo(function FileNodeViewFolderFullValueModal(props: {
	target: Extract<files_PendingTarget, { kind: "saved" }>;
	field: string;
	name: string;
	returnFocusRef: RefObject<HTMLButtonElement | null>;
	onClose: () => void;
}) {
	const { target, field, name, returnFocusRef, onClose } = props;
	const targetId = target.id;
	const { membershipId } = AppTenantProvider.useContext();
	const [values, setValues] = useState<FileNodeViewFolderFullValue[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const closeRef = useRef<HTMLButtonElement | null>(null);
	const handleClose = useFn(() => {
		onClose();
		queueMicrotask(() => returnFocusRef.current?.focus());
	});

	useEffect(() => {
		let cancelled = false;
		setValues(null);
		setError(null);
		const load = async () => {
			const complete = new Map<number, FileNodeViewFolderFullValue>();
			const fragments = new Map<number, { text: string; totalLength: number }>();
			let cursor: string | null = null;
			do {
				const result: FunctionReturnType<typeof app_convex_api.files_metadata_node.get_full_field_values> =
					await app_convex.action(app_convex_api.files_metadata_node.get_full_field_values, {
						membershipId,
						target: { kind: "saved", id: targetId },
						field,
						cursor,
					});
				if (cancelled) return;
				if (result._nay) {
					setError(result._nay.message);
					return;
				}
				const page = full_value_page_schema.parse(JSON.parse(result._yay.json));
				if (page.isDone !== result._yay.isDone || page.isDone !== (result._yay.cursor === null))
					throw new Error("Incomplete metadata page");
				for (const value of page.values) {
					if (value.field !== field) throw new Error("Unexpected metadata field");
					if ("fragment" in value) {
						const previous = fragments.get(value.valueIndex) ?? { text: "", totalLength: value.totalLength };
						if (value.offset !== previous.text.length || value.totalLength !== previous.totalLength)
							throw new Error("Incomplete metadata value");
						const text = previous.text + value.fragment;
						if (text.length > value.totalLength) throw new Error("Unexpected metadata value length");
						if (text.length === value.totalLength) {
							complete.set(value.valueIndex, { valueIndex: value.valueIndex, field, valueKind: "string", value: text });
							fragments.delete(value.valueIndex);
						} else fragments.set(value.valueIndex, { text, totalLength: value.totalLength });
					} else complete.set(value.valueIndex, value);
				}
				cursor = result._yay.cursor;
			} while (cursor !== null);
			if (fragments.size > 0) throw new Error("Incomplete metadata value");
			setValues([...complete.values()].sort((a, b) => a.valueIndex - b.valueIndex));
		};
		void load().catch((failure: unknown) => {
			if (cancelled) return;
			console.error("[FileNodeViewFolderFullValueModal] Failed to load full values", { failure, targetId, field });
			setError("Could not load full values. Close this dialog and try again.");
		});
		return () => {
			cancelled = true;
		};
	}, [field, membershipId, targetId]);

	return (
		<MyModal open setOpen={(open) => !open && handleClose()}>
			<MyModalPopover
				className={"FileNodeViewFolderFullValueModal" satisfies FileNodeViewFolderFullValueModal_ClassNames}
				initialFocus={closeRef}
			>
				<MyModalHeader>
					<MyModalHeading>Full values</MyModalHeading>
					<MyModalDescription>
						{field} on {name}
					</MyModalDescription>
				</MyModalHeader>
				<MyModalScrollableArea aria-busy={(values === null && error === null) || undefined}>
					{error ? (
						<p
							className={"FileNodeViewFolderFullValueModal-error" satisfies FileNodeViewFolderFullValueModal_ClassNames}
							role="alert"
						>
							{error}
						</p>
					) : values === null ? (
						<p role="status">Loading full values…</p>
					) : values.length === 0 ? (
						<p>No values are stored for this field.</p>
					) : (
						values.map((value, index) => (
							<div key={value.valueIndex}>
								<p
									className={
										"FileNodeViewFolderFullValueModal-label" satisfies FileNodeViewFolderFullValueModal_ClassNames
									}
								>
									{value.valueKind === "maybe_date" ? "Derived date" : `Value ${index + 1}`}
								</p>
								<TextMonospaceBlock
									className={
										"FileNodeViewFolderFullValueModal-value" satisfies FileNodeViewFolderFullValueModal_ClassNames
									}
									aria-label={`${field}, ${value.valueKind === "maybe_date" ? "derived date" : `value ${index + 1}`}`}
									text={JSON.stringify(value.value, null, 2)}
								/>
							</div>
						))
					)}
				</MyModalScrollableArea>
				<MyModalFooter>
					<MyButton ref={closeRef} variant="outline" onClick={handleClose}>
						Close
					</MyButton>
				</MyModalFooter>
				<MyModalCloseTrigger />
			</MyModalPopover>
		</MyModal>
	);
});

const FileNodeViewFolderExplorerFullValue = memo(function FileNodeViewFolderExplorerFullValue(props: {
	row: FileNodeViewFolderRow;
	field: string;
}) {
	const { row, field } = props;
	const [open, setOpen] = useState(false);
	const buttonRef = useRef<HTMLButtonElement | null>(null);
	const handleClose = useFn(() => setOpen(false));
	// Folder table rows are saved-only, even while their owner has a draft.
	if (row.target.kind !== "saved") return null;
	return (
		<>
			<MyButton
				ref={buttonRef}
				className={"FileNodeViewFolderExplorer-full-value" satisfies FileNodeViewFolderExplorerRow_ClassNames}
				variant="ghost"
				aria-label={`Show full ${field} values for ${row.name}`}
				aria-haspopup="dialog"
				onClick={() => setOpen(true)}
			>
				Full value
			</MyButton>
			{open && (
				<FileNodeViewFolderFullValueModal
					target={row.target}
					field={field}
					name={row.name}
					returnFocusRef={buttonRef}
					onClose={handleClose}
				/>
			)}
		</>
	);
});

const FileNodeViewFolderExplorerColumnCells = memo(function FileNodeViewFolderExplorerColumnCells(props: {
	row: FileNodeViewFolderRow;
	columns: string[];
	columnValues: FileNodeViewFolderColumnValues | undefined;
}) {
	const { row, columns, columnValues } = props;
	// Convex shares one subscription between rows with the same updater.
	const updatedByAnagraphic = useQuery(
		app_convex_api.users_anagraphics.get_anagraphic,
		columns.includes("updated_by") && row.updatedBy !== null ? { userId: row.updatedBy } : "skip",
	);
	return columns
		.filter((field) => field !== "name")
		.map((field) => {
			let value: string | number | boolean | null = null;
			let state: FileNodeViewFolderColumnValues["state"] | "deferred" = "ready";
			if (row.treeRow.locked && !["updated", "created", "size", "extension"].includes(field)) {
				// A locked row shows only its name, type, size and dates. Its other cells show "—".
			} else if (field === "updated_by") {
				if (updatedByAnagraphic === undefined) state = "loading";
				else value = files_table_updated_by_text(updatedByAnagraphic?.displayName ?? null);
			} else if (field === "updated") value = format_relative_time(row.updatedAt);
			else if (field === "created") value = format_relative_time(row.createdAt);
			else if (field === "size")
				value = row.kind === "file" && row.contentByteSize !== null ? files_format_size(row.contentByteSize) : null;
			else if (field === "extension") {
				// Keep the same leading/trailing-dot rule as the indexed file extension.
				const dotIndex = row.name.lastIndexOf(".");
				value =
					row.kind === "file" && dotIndex > 0 && dotIndex < row.name.length - 1
						? row.name.slice(dotIndex + 1).toLowerCase()
						: null;
			} else {
				state = columnValues?.state ?? "deferred";
				if ((state === "ready" || state === "loading") && columnValues && Object.hasOwn(columnValues.values, field)) {
					value = columnValues.values[field] ?? null;
					state = "ready";
				} else if (state === "ready") state = "loading";
			}
			const label =
				state === "deferred"
					? "Loads when row is visible"
					: state === "loading"
						? "Loading…"
						: state === "failed"
							? "Could not load"
							: state === "refused"
								? "Unavailable"
								: value === null
									? "—"
									: String(value);
			const isPreview = state === "ready" && columnValues?.previews[field] === true;
			return (
				<MyGridTableCell
					key={field}
					data-column-field={field}
					data-value-state={state}
					data-value-preview={isPreview || undefined}
					className={cn(
						"FileNodeViewFolderExplorer-cell" satisfies FileNodeViewFolderExplorerRow_ClassNames,
						"FileNodeViewFolderExplorer-cell-value" satisfies FileNodeViewFolderExplorerRow_ClassNames,
					)}
				>
					{/* A separate span lets a flex cell shorten long values with an ellipsis. */}
					<span className={"FileNodeViewFolderExplorer-value" satisfies FileNodeViewFolderExplorerRow_ClassNames}>
						{label}
						{isPreview && typeof value === "string" ? "…" : ""}
					</span>
					{isPreview && <FileNodeViewFolderExplorerFullValue row={row} field={field} />}
				</MyGridTableCell>
			);
		});
});

type FileNodeViewFolderExplorerRow_ClassNames =
	| "FileNodeViewFolderExplorer-row"
	| "FileNodeViewFolderExplorer-row-dragging"
	| "FileNodeViewFolderExplorer-row-cut"
	| "FileNodeViewFolderExplorer-row-locked"
	| "FileNodeViewFolderExplorer-row-drop-target"
	| "FileNodeViewFolderExplorer-row-action"
	| "FileNodeViewFolderExplorer-cell"
	| "FileNodeViewFolderExplorer-cell-name"
	| "FileNodeViewFolderExplorer-cell-value"
	| "FileNodeViewFolderExplorer-cell-actions"
	| "FileNodeViewFolderExplorer-link"
	| "FileNodeViewFolderExplorer-icon"
	| "FileNodeViewFolderExplorer-read-only"
	| "FileNodeViewFolderExplorer-value"
	| "FileNodeViewFolderExplorer-full-value"
	| "FileNodeViewFolderExplorer-more-action";

type FileNodeViewFolderExplorerRow_Props = {
	child: files_VisibleTreeNode;
	visibleName: string;
	columnCells: ReactNode;
	onRegisterRow: (key: string, element: HTMLElement) => () => void;
	onRetryValues?: () => void;
	hasVisibleProtectedDescendant: boolean;
	canPasteIntoFolder: boolean;
	organizationName: string;
	workspaceName: string;
	canMoveFileNodeToParent: (args: {
		fileNodeId: app_convex_Id<"files_nodes">;
		targetParentId: app_convex_Doc<"files_nodes">["parentId"];
	}) => boolean;
	/** The row hands over its node and its menu button, so the dialog can give focus back to it. */
	onArchiveNode: (node: files_VisibleTreeNode, returnFocusElement: HTMLElement | null) => void;
	onMoveFileNodesToParent: (args: {
		fileNodeIds: app_convex_Id<"files_nodes">[];
		targetParentId: app_convex_Doc<"files_nodes">["parentId"];
	}) => void;
};

const FileNodeViewFolderExplorerRow = memo(function FileNodeViewFolderExplorerRow(
	props: FileNodeViewFolderExplorerRow_Props,
) {
	const {
		child,
		visibleName,
		columnCells,
		onRegisterRow,
		onRetryValues,
		hasVisibleProtectedDescendant,
		canPasteIntoFolder,
		organizationName,
		workspaceName,
		canMoveFileNodeToParent,
		onArchiveNode,
		onMoveFileNodesToParent,
	} = props;
	// The list row carries a live `canWrite`, so the actions are ready with the row.
	const capabilities = files_get_read_only_capabilities({
		canWrite: child.canWrite,
		parentCanWrite: canPasteIntoFolder,
		hasVisibleProtectedDescendant,
	});
	const readOnlyLabels = files_get_read_only_row_labels({
		canWrite: child.canWrite,
		writeBlockedReason: child.writeBlockedReason,
		readOnly: child.readOnly,
	});
	const archiveDisabledReason = files_get_archive_disabled_reason({
		canWrite: child.canWrite,
		writeBlockedReason: child.writeBlockedReason,
		readOnly: child.readOnly,
		hasVisibleProtectedDescendant,
	});

	const rowRef = useRef<HTMLDivElement | null>(null);
	useLayoutEffect(() => {
		if (rowRef.current) return onRegisterRow(`saved:${child._id}`, rowRef.current);
	}, [child._id, onRegisterRow]);
	const appHoistingContainer = document.getElementById("app_hoisting_container" satisfies AppElementId);
	const { clipboard } = FilesClipboardProvider.useContext();
	const isCut = clipboard?.mode === "cut" && clipboard.sourceIds.includes(child._id);
	FilesClipboardProvider.useHotkeys({
		target: rowRef,
		enabled: true,
		getSourceIds: (_event, mode) => (mode === "cut" && !capabilities.canRelocateOrRename ? [] : [child._id]),
		getTargetParentId: () =>
			child.kind === "folder"
				? capabilities.canReceiveChildren
					? child._id
					: null
				: canPasteIntoFolder
					? child.parentId
					: null,
	});
	const [isDragging, setIsDragging] = useState(false);
	const [isDropTarget, setIsDropTarget] = useState(false);

	const moreActionsRef = useRef<HTMLButtonElement>(null);

	const handleArchiveClick = useFn(() => {
		if (capabilities.canArchiveOrRestore) {
			onArchiveNode(child, moreActionsRef.current);
		}
	});

	useEffect(() => {
		const element = rowRef.current;
		if (!element) {
			return;
		}

		const cleanupFns: Array<() => void> = [];

		if (capabilities.canRelocateOrRename) {
			cleanupFns.push(
				draggable({
					element,
					getInitialData: (): FileNodeViewFolderExplorerDragData => ({
						type: files_FILE_NODE_DRAG_DATA_TRANSFER_TYPE,
						fileNodeId: child._id,
					}),
					// Keep folder-table drags compatible with the Headless Tree sidebar foreign-drop path.
					getInitialDataForExternal: () => ({
						[files_FILE_NODE_DRAG_DATA_TRANSFER_TYPE]: child._id,
					}),
					onDragStart() {
						setIsDragging(true);
					},
					onDrop() {
						setIsDragging(false);
					},
				}),
			);
		}

		if (capabilities.canReceiveChildren && child.kind === "folder") {
			cleanupFns.push(
				dropTargetForElements({
					element,
					canDrop({ source }) {
						return (
							is_file_node_view_folder_explorer_drag_data(source.data) &&
							canMoveFileNodeToParent({
								fileNodeId: source.data.fileNodeId,
								targetParentId: child._id,
							})
						);
					},
					getDropEffect: () => "move",
					onDragEnter({ source }) {
						if (
							is_file_node_view_folder_explorer_drag_data(source.data) &&
							canMoveFileNodeToParent({
								fileNodeId: source.data.fileNodeId,
								targetParentId: child._id,
							})
						) {
							setIsDropTarget(true);
						}
					},
					onDragLeave() {
						setIsDropTarget(false);
					},
					onDrop({ source }) {
						setIsDropTarget(false);
						if (!is_file_node_view_folder_explorer_drag_data(source.data)) {
							return;
						}
						if (
							!canMoveFileNodeToParent({
								fileNodeId: source.data.fileNodeId,
								targetParentId: child._id,
							})
						) {
							return;
						}

						onMoveFileNodesToParent({
							fileNodeIds: [source.data.fileNodeId],
							targetParentId: child._id,
						});
					},
				}),
			);
		}

		if (cleanupFns.length === 0) {
			return;
		}

		return combine(...cleanupFns);
	}, [
		canMoveFileNodeToParent,
		capabilities.canReceiveChildren,
		capabilities.canRelocateOrRename,
		child._id,
		child.kind,
		onMoveFileNodesToParent,
	]);

	return (
		<MyGridTableRow
			ref={rowRef}
			className={cn(
				"FileNodeViewFolderExplorer-row" satisfies FileNodeViewFolderExplorerRow_ClassNames,
				isDragging && ("FileNodeViewFolderExplorer-row-dragging" satisfies FileNodeViewFolderExplorerRow_ClassNames),
				isCut && ("FileNodeViewFolderExplorer-row-cut" satisfies FileNodeViewFolderExplorerRow_ClassNames),
				isDropTarget &&
					("FileNodeViewFolderExplorer-row-drop-target" satisfies FileNodeViewFolderExplorerRow_ClassNames),
			)}
			data-file-node-id={child._id}
			aria-label={isCut ? `${visibleName}, ready to move` : undefined}
		>
			<MyGridTableCell
				data-column-field="name"
				className={cn(
					"FileNodeViewFolderExplorer-cell" satisfies FileNodeViewFolderExplorerRow_ClassNames,
					"FileNodeViewFolderExplorer-cell-name" satisfies FileNodeViewFolderExplorerRow_ClassNames,
				)}
			>
				{/* The row-wide open link lives inside the first cell, not next to the cells: a `role="row"`
				    may only own cells, and a link sitting directly under it is an invalid tree for a
				    screen reader. The CSS still stretches it across the whole row. */}
				<Link
					aria-label={`Open ${visibleName}${readOnlyLabels ? `, ${readOnlyLabels.description}` : ""}${isCut ? ", ready to move" : ""}`}
					className={"FileNodeViewFolderExplorer-row-action" satisfies FileNodeViewFolderExplorerRow_ClassNames}
					to="/w/$organizationName/$workspaceName/files"
					params={{ organizationName, workspaceName }}
					// Drop `view` so the target node opens on its own default editor.
					search={(prev) => ({
						...prev,
						filter: undefined,
						view_q: undefined,
						columns: undefined,
						nodeId: child._id,
						pendingNodeId: undefined,
						view: undefined,
						fileView: undefined,
					})}
					draggable={false}
				/>
				<MyIcon className={"FileNodeViewFolderExplorer-icon" satisfies FileNodeViewFolderExplorerRow_ClassNames}>
					{child.kind === "folder" ? <Folder /> : <FileText />}
				</MyIcon>
				<span className={"FileNodeViewFolderExplorer-link" satisfies FileNodeViewFolderExplorerRow_ClassNames}>
					{visibleName}
				</span>
				{readOnlyLabels ? (
					<MyIcon
						className={"FileNodeViewFolderExplorer-read-only" satisfies FileNodeViewFolderExplorerRow_ClassNames}
						title={readOnlyLabels.tooltip}
					>
						<LockKeyhole aria-hidden />
					</MyIcon>
				) : null}
			</MyGridTableCell>
			{columnCells}
			<MyGridTableCell
				data-column-field="actions"
				className={cn(
					"FileNodeViewFolderExplorer-cell" satisfies FileNodeViewFolderExplorerRow_ClassNames,
					"FileNodeViewFolderExplorer-cell-actions" satisfies FileNodeViewFolderExplorerRow_ClassNames,
				)}
			>
				{onRetryValues && (
					<MyButton variant="outline" onClick={onRetryValues}>
						Retry values
					</MyButton>
				)}
				<MyMenu placement="bottom-end">
					<MyMenuTrigger>
						<MyIconButton
							ref={moreActionsRef}
							className={"FileNodeViewFolderExplorer-more-action" satisfies FileNodeViewFolderExplorerRow_ClassNames}
							variant="ghost-highlightable"
							tooltip="More actions"
							aria-label={`More actions for ${visibleName}`}
						>
							<MyIconButtonIcon>
								<EllipsisVertical />
							</MyIconButtonIcon>
						</MyIconButton>
					</MyMenuTrigger>
					{/* Render the menu outside the row. The row reads clipboard keys with a native listener, which
					    would run before the menu and take Escape, Mod+C, Mod+X, and Mod+V from it. */}
					{appHoistingContainer &&
						createPortal(
							<MyMenuPopover unmountOnHide>
								<MyMenuPopoverContent>
									<FilesClipboardMenuItems
										sourceIds={[child._id]}
										canCut={capabilities.canRelocateOrRename}
										canCopy
										targetParentId={child.kind === "folder" ? child._id : null}
										targetName={child.kind === "folder" ? child.name : null}
										canPaste={capabilities.canReceiveChildren}
									/>
									{child.kind === "folder" && <FilesOpenTrashMenuItem folderId={child._id} />}
									<MyMenuItem
										variant="destructive"
										disabled={!capabilities.canArchiveOrRestore}
										tooltip={archiveDisabledReason ?? undefined}
										hideOnClick
										onClick={handleArchiveClick}
									>
										<MyMenuItemContent>
											<MyMenuItemContentIcon>
												<Archive />
											</MyMenuItemContentIcon>
											<MyMenuItemContentPrimary>Move to Trash</MyMenuItemContentPrimary>
										</MyMenuItemContent>
									</MyMenuItem>
								</MyMenuPopoverContent>
							</MyMenuPopover>,
							appHoistingContainer,
						)}
				</MyMenu>
			</MyGridTableCell>
		</MyGridTableRow>
	);
});

type FileNodeViewFolderExplorerLockedRow_Props = {
	child: Extract<FileNodeViewFolderRow["treeRow"], { locked: true }>;
	visibleName: string;
	columnCells: ReactNode;
	organizationName: string;
	workspaceName: string;
};

/**
 * A child the user cannot open. Its link opens the access screen. It has no actions: no drag, no drop
 * and no menu, and it reads no write access.
 */
const FileNodeViewFolderExplorerLockedRow = memo(function FileNodeViewFolderExplorerLockedRow(
	props: FileNodeViewFolderExplorerLockedRow_Props,
) {
	const { child, visibleName, columnCells, organizationName, workspaceName } = props;

	return (
		<MyGridTableRow
			className={cn(
				"FileNodeViewFolderExplorer-row" satisfies FileNodeViewFolderExplorerRow_ClassNames,
				"FileNodeViewFolderExplorer-row-locked" satisfies FileNodeViewFolderExplorerRow_ClassNames,
			)}
			data-file-node-id={child._id}
			data-file-locked="on"
		>
			<MyGridTableCell
				data-column-field="name"
				className={cn(
					"FileNodeViewFolderExplorer-cell" satisfies FileNodeViewFolderExplorerRow_ClassNames,
					"FileNodeViewFolderExplorer-cell-name" satisfies FileNodeViewFolderExplorerRow_ClassNames,
				)}
			>
				<Link
					aria-label={`Open ${visibleName}, you don't have access`}
					className={"FileNodeViewFolderExplorer-row-action" satisfies FileNodeViewFolderExplorerRow_ClassNames}
					to="/w/$organizationName/$workspaceName/files"
					params={{ organizationName, workspaceName }}
					search={(prev) => ({
						...prev,
						filter: undefined,
						view_q: undefined,
						columns: undefined,
						nodeId: child._id,
						pendingNodeId: undefined,
						view: undefined,
						fileView: undefined,
					})}
					draggable={false}
				/>
				<MyIcon
					className={"FileNodeViewFolderExplorer-icon" satisfies FileNodeViewFolderExplorerRow_ClassNames}
					title="You don't have access"
				>
					<Lock aria-hidden />
				</MyIcon>
				<span className={"FileNodeViewFolderExplorer-link" satisfies FileNodeViewFolderExplorerRow_ClassNames}>
					{visibleName}
				</span>
			</MyGridTableCell>
			{columnCells}
			<MyGridTableCell
				data-column-field="actions"
				className={cn(
					"FileNodeViewFolderExplorer-cell" satisfies FileNodeViewFolderExplorerRow_ClassNames,
					"FileNodeViewFolderExplorer-cell-actions" satisfies FileNodeViewFolderExplorerRow_ClassNames,
				)}
			/>
		</MyGridTableRow>
	);
});
// #endregion folder explorer row

// #region folder explorer columns
type FileNodeViewFolderExplorerColumns_ClassNames =
	| "FileNodeViewFolderExplorerColumns-popover"
	| "FileNodeViewFolderExplorerColumns-group"
	| "FileNodeViewFolderExplorerColumns-group-title"
	| "FileNodeViewFolderExplorerColumns-fields"
	| "FileNodeViewFolderExplorerColumns-field"
	| "FileNodeViewFolderExplorerColumns-fields-state"
	| "FileNodeViewFolderExplorerColumns-skeleton-row"
	| "FileNodeViewFolderExplorerColumns-skeleton-box"
	| "FileNodeViewFolderExplorerColumns-skeleton-label"
	| "FileNodeViewFolderExplorerColumns-actions";

/**
 * The Built-in group, for the error fallback. `CatchBoundary` gives its fallback only `error` and
 * `reset`, so the group reaches it here. A failed key read then keeps the built-in columns usable.
 */
const FileNodeViewFolderExplorerColumnsBuiltInContext = createContext<ReactNode>(null);

const FileNodeViewFolderExplorerColumnsGroup = memo(function FileNodeViewFolderExplorerColumnsGroup(props: {
	/**
	 * The shared name of the menu's checkboxes.
	 */
	name: string;
	title: string;
	fields: string[];
	columns: string[];
	disabled: boolean;
	onColumnsChange: (columns: string[]) => void;
}) {
	const { name, title, fields, columns, disabled, onColumnsChange } = props;

	return (
		<div
			role="group"
			aria-label={title}
			className={"FileNodeViewFolderExplorerColumns-group" satisfies FileNodeViewFolderExplorerColumns_ClassNames}
		>
			<p
				className={
					"FileNodeViewFolderExplorerColumns-group-title" satisfies FileNodeViewFolderExplorerColumns_ClassNames
				}
			>
				{title}
			</p>
			<div
				className={"FileNodeViewFolderExplorerColumns-fields" satisfies FileNodeViewFolderExplorerColumns_ClassNames}
			>
				{fields.map((field) => (
					<div
						key={field}
						data-column-field={field}
						className={"FileNodeViewFolderExplorerColumns-field" satisfies FileNodeViewFolderExplorerColumns_ClassNames}
					>
						<MyCheckboxButton
							name={name}
							variant="outline"
							checked={columns.includes(field)}
							disabled={
								disabled || field === "name" || (!columns.includes(field) && columns.length >= files_table_MAX_COLUMNS)
							}
							onCheckedChange={(checked) =>
								onColumnsChange(checked ? [...columns, field] : columns.filter((column) => column !== field))
							}
						>
							<MyCheckboxButtonContent>
								<MyCheckboxButtonLabel>{files_folder_table_query_field_text(field)}</MyCheckboxButtonLabel>
							</MyCheckboxButtonContent>
						</MyCheckboxButton>
					</div>
				))}
			</div>
		</div>
	);
});

const FileNodeViewFolderExplorerColumnsError = memo(function FileNodeViewFolderExplorerColumnsError(
	props: ErrorComponentProps,
) {
	const builtInGroup = use(FileNodeViewFolderExplorerColumnsBuiltInContext);

	return (
		<div
			data-fields-state="failed"
			className={
				"FileNodeViewFolderExplorerColumns-fields-state" satisfies FileNodeViewFolderExplorerColumns_ClassNames
			}
		>
			{builtInGroup}
			<p role="status">Fields could not be loaded</p>
			<MyButton variant="outline" onClick={props.reset}>
				Retry
			</MyButton>
		</div>
	);
});

/**
 * The column groups while the first page of keys loads: the real group titles, and one skeleton
 * row for each column the menu will surely list. The page can only add rows.
 */
const FileNodeViewFolderExplorerColumnsSkeleton = memo(function FileNodeViewFolderExplorerColumnsSkeleton(props: {
	groups: Array<{ title: string; rows: number }>;
}) {
	const { groups } = props;

	return (
		<div
			data-fields-state="loading"
			className={
				"FileNodeViewFolderExplorerColumns-fields-state" satisfies FileNodeViewFolderExplorerColumns_ClassNames
			}
		>
			{groups
				.filter((group) => group.rows > 0)
				.map((group) => (
					<div
						key={group.title}
						aria-hidden="true"
						className={"FileNodeViewFolderExplorerColumns-group" satisfies FileNodeViewFolderExplorerColumns_ClassNames}
					>
						<p
							className={
								"FileNodeViewFolderExplorerColumns-group-title" satisfies FileNodeViewFolderExplorerColumns_ClassNames
							}
						>
							{group.title}
						</p>
						<div
							className={
								"FileNodeViewFolderExplorerColumns-fields" satisfies FileNodeViewFolderExplorerColumns_ClassNames
							}
						>
							{Array.from({ length: group.rows }, (_, index) => (
								<div
									key={index}
									className={
										"FileNodeViewFolderExplorerColumns-skeleton-row" satisfies FileNodeViewFolderExplorerColumns_ClassNames
									}
								>
									<MySkeleton
										className={
											"FileNodeViewFolderExplorerColumns-skeleton-box" satisfies FileNodeViewFolderExplorerColumns_ClassNames
										}
									/>
									<MySkeleton
										className={
											"FileNodeViewFolderExplorerColumns-skeleton-label" satisfies FileNodeViewFolderExplorerColumns_ClassNames
										}
									/>
								</div>
							))}
						</div>
					</div>
				))}
		</div>
	);
});

/**
 * The column groups of the Columns menu. Built-in holds the fixed columns that match the search
 * text. Metadata holds the keys on the folder's children that start with the search text, in pages,
 * then the chosen metadata columns that match it. Rows from an older text stay, disabled, until the
 * new first page arrives. Only the owner gets the folder's keys. Everyone else gets the keys the
 * search text names, so they add a column by typing its field name.
 *
 * Until the first page arrives, skeleton rows stand in for every row, built-in ones too. So the
 * rows show all at once, and the menu keeps its size or grows.
 */
const FileNodeViewFolderExplorerColumnsFields = memo(function FileNodeViewFolderExplorerColumnsFields(props: {
	name: string;
	folderId: app_convex_Doc<"files_nodes">["parentId"];
	prefix: string;
	/**
	 * The search text is newer than `prefix`.
	 */
	stale: boolean;
	builtInRows: number;
	chosenFields: string[];
	columns: string[];
	onColumnsChange: (columns: string[]) => void;
}) {
	const { name, folderId, prefix, stale, builtInRows, chosenFields, columns, onColumnsChange } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const isOwner = FilesTreeProvider.useIsOwner();
	const builtInGroup = use(FileNodeViewFolderExplorerColumnsBuiltInContext);

	const keys = useFilesMetadataFolderKeys({ membershipId, folderId, prefix, isOwner });
	const isDisabled = stale || keys.updating;
	const fields = [
		...new Set([...(isOwner === false ? files_metadata_catalog_typed_keys(prefix) : keys.rows), ...chosenFields]),
	];

	if (keys.noRowsYet) {
		return (
			<FileNodeViewFolderExplorerColumnsSkeleton
				groups={[
					{ title: "Built-in", rows: builtInRows },
					{ title: "Metadata", rows: chosenFields.length },
				]}
			/>
		);
	}

	return (
		<div
			data-fields-state={isDisabled ? "loading" : "ready"}
			className={
				"FileNodeViewFolderExplorerColumns-fields-state" satisfies FileNodeViewFolderExplorerColumns_ClassNames
			}
		>
			{builtInGroup}
			{fields.length > 0 && (
				<FileNodeViewFolderExplorerColumnsGroup
					name={name}
					title="Metadata"
					fields={fields}
					columns={columns}
					disabled={isDisabled}
					onColumnsChange={onColumnsChange}
				/>
			)}
			{isOwner === false ? (
				<p role="status">{files_metadata_catalog_MANUAL_FIELD_HINT_MESSAGE}</p>
			) : (
				!isDisabled &&
				fields.length === 0 &&
				builtInRows === 0 &&
				keys.status === "Exhausted" && (
					<p role="status">{prefix === "" ? "No fields match" : `No fields start with ${prefix}`}</p>
				)
			)}
			{(keys.status === "CanLoadMore" || keys.status === "LoadingMore") && (
				<MyButton
					variant="outline"
					// `aria-disabled`, not `disabled`, so focus stays on Show more while its page loads.
					aria-busy={keys.status === "LoadingMore"}
					aria-disabled={isDisabled || keys.status === "LoadingMore"}
					onClick={() => {
						if (!isDisabled && keys.status === "CanLoadMore") {
							keys.loadMore();
						}
					}}
				>
					Show more fields
				</MyButton>
			)}
		</div>
	);
});

const FileNodeViewFolderExplorerColumns = memo(function FileNodeViewFolderExplorerColumns(props: {
	columns: string[];
	open: boolean;
	folderId: app_convex_Doc<"files_nodes">["parentId"];
	onColumnsChange: (columns: string[]) => void;
	onOpenChange: (open: boolean) => void;
}) {
	const { columns, open, folderId, onColumnsChange, onOpenChange } = props;
	const { membershipId } = AppTenantProvider.useContext();
	// Only the owner gets a list of folder keys. Everyone else adds a column by typing its name.
	const isOwner = FilesTreeProvider.useIsOwner();
	const id = `FileNodeViewFolderExplorerColumns-${useId()}`;
	const [searchText, setSearchText] = useState("");
	const [selectedAtOpen, setSelectedAtOpen] = useState<string[]>([]);
	const prefix = searchText.trim();
	const prefixDebounced = useDebounce(prefix, 150);
	const fields = get_folder_columns([...new Set([...FILE_NODE_VIEW_FOLDER_COLUMNS, ...columns, ...selectedAtOpen])]);
	// The built-in columns are a short fixed list, so they match here. Saved keys match on the server
	// by the start of the key without case, and a chosen key matches the same way.
	const keyPrefixes = files_metadata_catalog_key_prefixes(prefixDebounced).map(files_metadata_catalog_lower);
	const builtInFields = fields.filter(
		(field) =>
			FILE_NODE_VIEW_FOLDER_COLUMNS.includes(field) &&
			files_folder_table_query_field_text(field).toLowerCase().includes(prefix.toLowerCase()),
	);
	const chosenFields = fields.filter(
		(field) =>
			!FILE_NODE_VIEW_FOLDER_COLUMNS.includes(field) &&
			keyPrefixes.some((keyPrefix) => files_metadata_catalog_lower(field).startsWith(keyPrefix)),
	);
	const handleOpenChange = useFn((nextOpen: boolean) => {
		setSelectedAtOpen(nextOpen ? columns : []);
		setSearchText("");
		onOpenChange(nextOpen);
	});
	const handleKeysError = useFn((error: unknown) =>
		console.error("[FileNodeViewFolderExplorerColumns] Failed to load the folder keys", {
			error,
			membershipId,
			folderId,
		}),
	);

	return (
		<MyPopover placement="bottom-end" open={open} setOpen={handleOpenChange}>
			<MyPopoverTrigger>
				<MyIconButton variant="outline" tooltip="Columns">
					<MyIconButtonIcon>
						<Columns3 />
					</MyIconButtonIcon>
				</MyIconButton>
			</MyPopoverTrigger>
			<MyPopoverContent
				unmountOnHide
				aria-label="Columns"
				className={"FileNodeViewFolderExplorerColumns-popover" satisfies FileNodeViewFolderExplorerColumns_ClassNames}
			>
				<MyInput>
					<MyInputArea>
						<MyInputControl
							autoFocus
							aria-label="Search columns"
							placeholder={isOwner === false ? "Add a column by field name" : "Search columns"}
							value={searchText}
							onChange={(event) => setSearchText(event.currentTarget.value)}
						/>
					</MyInputArea>
				</MyInput>
				<FileNodeViewFolderExplorerColumnsBuiltInContext.Provider
					value={
						builtInFields.length > 0 && (
							<FileNodeViewFolderExplorerColumnsGroup
								name={id}
								title="Built-in"
								fields={builtInFields}
								columns={columns}
								disabled={false}
								onColumnsChange={onColumnsChange}
							/>
						)
					}
				>
					<CatchBoundary
						getResetKey={() => `${membershipId}\n${folderId}\n${prefixDebounced}`}
						onCatch={handleKeysError}
						errorComponent={FileNodeViewFolderExplorerColumnsError}
					>
						<FileNodeViewFolderExplorerColumnsFields
							name={id}
							folderId={folderId}
							prefix={prefixDebounced}
							stale={prefix !== prefixDebounced}
							builtInRows={builtInFields.length}
							chosenFields={chosenFields}
							columns={columns}
							onColumnsChange={onColumnsChange}
						/>
					</CatchBoundary>
				</FileNodeViewFolderExplorerColumnsBuiltInContext.Provider>
				{columns.length >= files_table_MAX_COLUMNS && <p>Show up to 8 columns. Hide one to add another.</p>}
				<div
					className={"FileNodeViewFolderExplorerColumns-actions" satisfies FileNodeViewFolderExplorerColumns_ClassNames}
				>
					<MyButton variant="outline" onClick={() => onColumnsChange([...files_table_DEFAULT_COLUMNS])}>
						Reset
					</MyButton>
					<MyButton variant="outline" onClick={() => handleOpenChange(false)}>
						Done
					</MyButton>
				</div>
			</MyPopoverContent>
		</MyPopover>
	);
});
// #endregion folder explorer columns

// #region folder explorer filter
function get_folder_filter_day_bounds(day: string) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
	const [year, month, date] = day.split("-").map(Number) as [number, number, number];
	if (year < 1) return null;
	// setFullYear keeps years 1–99. Adding a calendar day also keeps both DST day lengths.
	const start = new Date(0);
	start.setHours(0, 0, 0, 0);
	start.setFullYear(year, month - 1, date);
	if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== date) return null;
	const end = new Date(start);
	end.setDate(end.getDate() + 1);
	const span = end.getTime() - start.getTime();
	if (
		!Number.isFinite(start.getTime()) ||
		!Number.isFinite(end.getTime()) ||
		span < 23 * 60 * 60 * 1000 ||
		span > 25 * 60 * 60 * 1000
	)
		return null;
	return { start: start.getTime(), end: end.getTime() };
}

/**
 * The filter and its name prefix in words, for the note that names the filter of the rows on screen. A
 * date shows the local day the filter was made for.
 */
function get_folder_filter_label(filter: files_table_Filter | null, namePrefix: string | null) {
	if (filter === null) return "No filter";
	// Write a custom field's text value as it is typed in the bar, so the text "3" and the number 3 get
	// different labels.
	const value =
		filter.kind === "date"
			? new Date(filter.start).toLocaleDateString("en-CA")
			: filter.kind === "text" && filter.op === "is" && typeof filter.value === "string"
				? files_folder_table_query_format_text_value(filter.value)
				: "value" in filter
					? String(filter.value)
					: "";
	const label = `${files_folder_table_query_field_text(filter.field)} ${filter.op.replace("_", " ")}${value ? ` ${value}` : ""}`;
	return namePrefix === null
		? label
		: `${files_folder_table_query_field_text("name")} starts with ${namePrefix} and ${label}`;
}
// #endregion folder explorer filter

// #region folder explorer sort
function get_folder_sort_direction_label(sort: files_sort_Clause) {
	const [ascending, descending] =
		sort.field === "updated" || sort.field === "created"
			? ["Oldest first", "Newest first"]
			: sort.field === "size"
				? ["Smallest first", "Largest first"]
				: ["A to Z", "Z to A"];
	return sort.direction === "asc" ? ascending : descending;
}

function get_folder_sort_label(sort: files_sort_Sort) {
	return sort
		.map((clause) => `${files_folder_table_query_field_text(clause.field)} ${clause.direction === "asc" ? "↑" : "↓"}`)
		.join(", then ");
}
// #endregion folder explorer sort

// #region folder explorer column menu
type FileNodeViewFolderExplorerColumnMenu_ClassNames = "FileNodeViewFolderExplorerColumnMenu-trigger";

const FileNodeViewFolderExplorerColumnMenu = memo(function FileNodeViewFolderExplorerColumnMenu(props: {
	field: string;
	/**
	 * Why this column cannot sort now, or null when it can. A filter fixes the order.
	 */
	sortDisabledReason: string | null;
	onSortChange: (sort: files_sort_Sort) => void;
	onFilterField: (field: string) => void;
	onHide: (field: string) => void;
}) {
	const { field, sortDisabledReason, onSortChange, onFilterField, onHide } = props;
	const label = files_folder_table_query_field_text(field);
	// Some columns, such as file.updated_by, have no sort or filter. They only offer Hide column.
	const isSortable = files_sort_field_is_valid(field);
	const reasonId = `FileNodeViewFolderExplorerColumnMenu-${useId()}-reason`;

	return (
		<MyMenu placement="bottom-start">
			<MyMenuTrigger>
				<MyIconButton
					variant="ghost-highlightable"
					tooltip="Column options"
					aria-label={`Column options for ${label}`}
					className={
						"FileNodeViewFolderExplorerColumnMenu-trigger" satisfies FileNodeViewFolderExplorerColumnMenu_ClassNames
					}
				>
					<MyIconButtonIcon>
						<ChevronDown />
					</MyIconButtonIcon>
				</MyIconButton>
			</MyMenuTrigger>
			<MyMenuPopover unmountOnHide>
				<MyMenuPopoverContent>
					{isSortable && (
						<MyMenuItemsGroup>
							<MyMenuItemsGroupText>Sort</MyMenuItemsGroupText>
							{(["asc", "desc"] as const).map((direction) => (
								<MyMenuItem
									key={direction}
									// The keys still reach a disabled item, so a keyboard user can read the reason.
									disabled={sortDisabledReason !== null}
									accessibleWhenDisabled
									// The name is the direction only. The reason is the description, so it is read once.
									aria-label={get_folder_sort_direction_label({ field, direction })}
									aria-describedby={sortDisabledReason !== null ? `${reasonId}-${direction}` : undefined}
									hideOnClick
									onClick={() => onSortChange([{ field, direction }])}
								>
									<MyMenuItemContent>
										<MyMenuItemContentIcon>
											{direction === "asc" ? <ArrowUpNarrowWide /> : <ArrowDownWideNarrow />}
										</MyMenuItemContentIcon>
										<MyMenuItemContentPrimary>
											{get_folder_sort_direction_label({ field, direction })}
										</MyMenuItemContentPrimary>
										{sortDisabledReason !== null && (
											<MyMenuItemContentSecondary id={`${reasonId}-${direction}`}>
												{sortDisabledReason}
											</MyMenuItemContentSecondary>
										)}
									</MyMenuItemContent>
								</MyMenuItem>
							))}
						</MyMenuItemsGroup>
					)}
					<MyMenuItemsGroup separator={isSortable}>
						{isSortable && (
							<MyMenuItem hideOnClick onClick={() => onFilterField(field)}>
								<MyMenuItemContent>
									<MyMenuItemContentIcon>
										<ListFilter />
									</MyMenuItemContentIcon>
									<MyMenuItemContentPrimary>Filter by {label}</MyMenuItemContentPrimary>
								</MyMenuItemContent>
							</MyMenuItem>
						)}
						<MyMenuItem disabled={field === "name"} hideOnClick onClick={() => onHide(field)}>
							<MyMenuItemContent>
								<MyMenuItemContentIcon>
									<EyeOff />
								</MyMenuItemContentIcon>
								<MyMenuItemContentPrimary>Hide column</MyMenuItemContentPrimary>
							</MyMenuItemContent>
						</MyMenuItem>
					</MyMenuItemsGroup>
				</MyMenuPopoverContent>
			</MyMenuPopover>
		</MyMenu>
	);
});
// #endregion folder explorer column menu

// #region folder explorer empty folder
type FileNodeViewFolderExplorerEmptyFolder_ClassNames =
	| "FileNodeViewFolderExplorerEmptyFolder"
	| "FileNodeViewFolderExplorerEmptyFolder-cell"
	| "FileNodeViewFolderExplorerEmptyFolder-icon"
	| "FileNodeViewFolderExplorerEmptyFolder-title"
	| "FileNodeViewFolderExplorerEmptyFolder-hint"
	| "FileNodeViewFolderExplorerEmptyFolder-actions";

type FileNodeViewFolderExplorerEmptyFolder_Props = {
	columnCount: number;
};

/**
 * The table body of a folder with no items. It points the user to the create actions,
 * because there is nothing else to do in an empty folder.
 */
const FileNodeViewFolderExplorerEmptyFolder = memo(function FileNodeViewFolderExplorerEmptyFolder(
	props: FileNodeViewFolderExplorerEmptyFolder_Props,
) {
	const { columnCount } = props;

	const createNode = use(FileNodeViewCreateNodeContext);
	if (!createNode) {
		throw new Error("FileNodeViewFolderExplorerEmptyFolder must be used within FileNodeViewToolbarCreateNodeActions");
	}

	return (
		<MyGridTableRow
			className={"FileNodeViewFolderExplorerEmptyFolder" satisfies FileNodeViewFolderExplorerEmptyFolder_ClassNames}
		>
			<MyGridTableCell
				className={
					"FileNodeViewFolderExplorerEmptyFolder-cell" satisfies FileNodeViewFolderExplorerEmptyFolder_ClassNames
				}
				aria-colspan={columnCount}
			>
				<FolderOpen
					aria-hidden
					className={
						"FileNodeViewFolderExplorerEmptyFolder-icon" satisfies FileNodeViewFolderExplorerEmptyFolder_ClassNames
					}
				/>
				<p
					role="status"
					className={
						"FileNodeViewFolderExplorerEmptyFolder-title" satisfies FileNodeViewFolderExplorerEmptyFolder_ClassNames
					}
				>
					This folder is empty
				</p>
				{createNode.canCreate ? (
					<>
						<p
							className={
								"FileNodeViewFolderExplorerEmptyFolder-hint" satisfies FileNodeViewFolderExplorerEmptyFolder_ClassNames
							}
						>
							Create a file or folder to get started.
						</p>
						<div
							className={
								"FileNodeViewFolderExplorerEmptyFolder-actions" satisfies FileNodeViewFolderExplorerEmptyFolder_ClassNames
							}
						>
							<MyButton
								variant="outline"
								disabled={createNode.isCreatingNode}
								onClick={() => createNode.openCreateNode("file")}
							>
								<MyButtonIcon>
									<FilePlus />
								</MyButtonIcon>
								New file
							</MyButton>
							<MyButton
								variant="outline"
								disabled={createNode.isCreatingNode}
								onClick={() => createNode.openCreateNode("folder")}
							>
								<MyButtonIcon>
									<FolderPlus />
								</MyButtonIcon>
								New folder
							</MyButton>
						</div>
					</>
				) : (
					createNode.unavailableMessage !== null && (
						<p
							className={
								"FileNodeViewFolderExplorerEmptyFolder-hint" satisfies FileNodeViewFolderExplorerEmptyFolder_ClassNames
							}
						>
							{createNode.unavailableMessage}
						</p>
					)
				)}
			</MyGridTableCell>
		</MyGridTableRow>
	);
});
// #endregion folder explorer empty folder

// #region folder explorer
type FileNodeViewFolderExplorer_ClassNames =
	| "FileNodeViewFolderExplorer"
	| "FileNodeViewFolderExplorer-toolbar"
	| "FileNodeViewFolderExplorer-toolbar-actions"
	| "FileNodeViewFolderExplorer-notice"
	| "FileNodeViewFolderExplorer-actions"
	| "FileNodeViewFolderExplorer-table-scroll"
	| "FileNodeViewFolderExplorer-table"
	| "FileNodeViewFolderExplorer-header-row"
	| "FileNodeViewFolderExplorer-column-header"
	| "FileNodeViewFolderExplorer-column-header-actions"
	| "FileNodeViewFolderExplorer-sort-indicator"
	| "FileNodeViewFolderExplorer-skeleton-row"
	| "FileNodeViewFolderExplorer-skeleton-icon"
	| "FileNodeViewFolderExplorer-skeleton"
	| "FileNodeViewFolderExplorer-empty-row"
	| "FileNodeViewFolderExplorer-empty-cell"
	| "FileNodeViewFolderExplorer-group-row"
	| "FileNodeViewFolderExplorer-group-cell"
	| "FileNodeViewFolderExplorer-group-heading"
	| "FileNodeViewFolderExplorer-show-more"
	| "FileNodeViewFolderExplorer-show-more-skeleton"
	| "FileNodeViewFolderExplorer-show-less"
	| "FileNodeViewFolderExplorer-show-less-cover";

type FileNodeViewFolderExplorer_Props = {
	visibleChildItems: FileNodeViewFolderRow[];
	/**
	 * Rows are hidden behind "Show more", or the server has more pages.
	 */
	hasMoreChildItems: boolean;
	/**
	 * The sort the table asks for: the sort tokens of the bar, else the folder's saved sort.
	 */
	sort: files_sort_Sort;
	/**
	 * The sort of the shown rows, including held rows while a new sort loads. Null until the first result settles.
	 */
	rowsSort: files_sort_Sort | null;
	/**
	 * True when the viewer can save the bar's sort tokens as the folder's sort for everyone.
	 */
	canSaveSort: boolean;
	isSavingSort: boolean;
	isSortBusy: boolean;
	isDone: boolean;
	/**
	 * The folder of the table. Columns and the bar list the keys on its children.
	 */
	folderId: app_convex_Doc<"files_nodes">["parentId"];
	columns: string[];
	columnsOpen: boolean;
	/**
	 * The committed tokens of the bar, as the URL `filter` param holds them.
	 */
	committedQuery: string;
	/**
	 * The text the user is typing in the bar, as the URL `view_q` param holds it.
	 */
	viewQuery: string;
	filter: files_table_Filter | null;
	/**
	 * The filter of the shown rows, including held rows while a new filter loads.
	 */
	rowsFilter: files_table_Filter | null;
	/**
	 * The `file.name` prefix, like `report` for `file.name:report*`, that joins the filter.
	 */
	namePrefix: string | null;
	/**
	 * The name prefix of the shown rows, including held rows while a new prefix loads.
	 */
	rowsNamePrefix: string | null;
	isShowingHeldRows: boolean;
	columnValues: Record<string, FileNodeViewFolderColumnValues>;
	activeValueTargetCount: number;
	valueQueryCount: number;
	/**
	 * True when a custom field sorts or filters the table. It then sorts and filters the files only,
	 * and the folders follow as a second list by name.
	 */
	fieldMode: boolean;
	/**
	 * The folders list of field mode, or null. It has its own preview, Show more and Show less, so a
	 * matching file never waits behind the folders.
	 */
	folderList: {
		visibleItems: FileNodeViewFolderRow[];
		hasMore: boolean;
		isDone: boolean;
		isBusy: boolean;
		isShowingHeldRows: boolean;
		canShowLess: boolean;
	} | null;
	/**
	 * True when the user's own drafts add, move or remove items in this folder. The table shows saved
	 * rows only, so a note points to the Pending tab.
	 */
	hasDrafts: boolean;
	organizationName: string;
	workspaceName: string;
	protectedDescendantIds: ReadonlySet<app_convex_Id<"files_nodes">>;
	canPasteIntoFolder: boolean;
	canMoveFileNodeToParent: (args: {
		fileNodeId: app_convex_Id<"files_nodes">;
		targetParentId: app_convex_Doc<"files_nodes">["parentId"];
	}) => boolean;
	/**
	 * The dialog gives focus back to the row's menu button.
	 */
	onArchiveNode: (node: files_VisibleTreeNode, returnFocusElement: HTMLElement | null) => void;
	onMoveFileNodesToParent: (args: {
		fileNodeIds: app_convex_Id<"files_nodes">[];
		targetParentId: app_convex_Doc<"files_nodes">["parentId"];
	}) => void;
	onColumnsChange: (columns: string[]) => void;
	onColumnsOpenChange: (open: boolean) => void;
	onQueryChange: FileNodeViewFolderFilterBar_Props["onChange"];
	onSortChange: (sort: files_sort_Sort) => void;
	onSaveSort: () => void;
	onActiveTargetsChange: (keys: string[]) => void;
	onRetryValues: (key: string) => void;
	onShowMoreClick: () => void;
	canShowLess: boolean;
	onShowLessClick: () => void;
	onShowMoreFoldersClick: () => void;
	onShowLessFoldersClick: () => void;
};

const FileNodeViewFolderExplorer = memo(function FileNodeViewFolderExplorer(props: FileNodeViewFolderExplorer_Props) {
	const {
		visibleChildItems,
		hasMoreChildItems,
		sort,
		rowsSort,
		canSaveSort,
		isSavingSort,
		isSortBusy,
		isDone,
		folderId,
		columns,
		columnsOpen,
		committedQuery,
		viewQuery,
		filter,
		rowsFilter,
		namePrefix,
		rowsNamePrefix,
		isShowingHeldRows,
		columnValues,
		activeValueTargetCount,
		valueQueryCount,
		fieldMode,
		folderList,
		hasDrafts,
		organizationName,
		workspaceName,
		protectedDescendantIds,
		canPasteIntoFolder,
		canMoveFileNodeToParent,
		onArchiveNode,
		onMoveFileNodesToParent,
		onColumnsChange,
		onColumnsOpenChange,
		onQueryChange,
		onSortChange,
		onSaveSort,
		onActiveTargetsChange,
		onRetryValues,
		onShowMoreClick,
		canShowLess,
		onShowLessClick,
		onShowMoreFoldersClick,
		onShowLessFoldersClick,
	} = props;
	const hasFilter = filter !== null || rowsFilter !== null;
	const displayedSort = rowsSort ?? sort;
	const isApplyingSort = rowsSort === null || JSON.stringify(sort) !== JSON.stringify(rowsSort);
	const sortState = isApplyingSort ? "applying" : "ready";
	const filterState = isShowingHeldRows || (isSortBusy && hasFilter) ? "applying" : "ready";
	// No rows to keep on screen while rows load, so the table shows skeleton rows in their place.
	const isLoadingRows = visibleChildItems.length === 0 && isSortBusy;
	const isLoadingFolders = folderList !== null && folderList.visibleItems.length === 0 && folderList.isBusy;
	// In field mode the main list holds files only.
	const rowsWord = fieldMode ? "files" : "rows";
	const emptyMessage =
		visibleChildItems.length > 0 || isLoadingRows || filterState === "applying"
			? null
			: !isDone
				? // A stream has more pages, but the loaded ones hold no row to show yet.
					hasFilter
					? "No matches loaded yet. Show more to keep looking."
					: "No items on the loaded pages. Show more to keep looking."
				: hasFilter
					? `No ${rowsWord} match this filter`
					: files_sort_field_is_built_in(displayedSort[0]!.field)
						? "This folder is empty"
						: // A metadata sort hides the files without its key, so the folder can still have files.
							`No files have ${displayedSort[0]!.field}`;
	const folderEmptyMessage =
		folderList === null || folderList.visibleItems.length > 0 || isLoadingFolders || folderList.isShowingHeldRows
			? null
			: !folderList.isDone
				? "No folders on the loaded pages. Show more folders to keep looking."
				: namePrefix !== null
					? "No folders match this name"
					: "No folders";
	const isFolderEmpty = emptyMessage === "This folder is empty";
	// With nothing in the folder and nothing typed in the bar, there is nothing to filter or sort.
	// The bar stays enabled while it holds text or tokens, so the user can still clear them.
	const isFilterBarDisabled = isFolderEmpty && committedQuery === "" && viewQuery === "";
	// A filter picks the index, and the index fixes the order. Other columns cannot sort while it is on.
	const filterOrderField = filter === null ? null : files_table_filter_order_field(filter);
	const sortField = sort[0]!.field;
	// A metadata sort hides the rows without its key.
	const metadataKey = files_sort_field_is_built_in(sortField) ? null : sortField;
	const sortNoteId = `FileNodeViewFolderExplorer-${useId()}-sort-note`;
	const [tableElement, setTableElement] = useState<HTMLDivElement | null>(null);
	const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);
	const rowElements = useRef(new Map<string, HTMLElement>());
	const nearbyRows = useRef(new Set<HTMLElement>());
	const rowObserver = useRef<IntersectionObserver | null>(null);
	const activeKeysText = useRef("");
	const filterBarRef = useRef<FileNodeViewFolderFilterBar_Ref>(null);
	const hasMetadataColumns = columns.some((field) => !FILE_NODE_VIEW_FOLDER_COLUMNS.includes(field));

	useLayoutEffect(() => {
		setScrollRoot(tableElement?.closest<HTMLElement>(".FileNodeView-editor-area") ?? null);
	}, [tableElement]);

	const updateActiveTargets = useFn(() => {
		let keys: string[] = [];
		if (hasMetadataColumns && scrollRoot) {
			const rect = scrollRoot.getBoundingClientRect();
			const top = rect.top + scrollRoot.clientTop;
			const left = rect.left + scrollRoot.clientLeft;
			const bottom = top + scrollRoot.clientHeight;
			const right = left + scrollRoot.clientWidth;
			const orderedRows = [...visibleChildItems, ...(folderList?.visibleItems ?? [])].flatMap((row) => {
				const key = get_folder_target_key(row.target);
				const element = rowElements.current.get(key);
				return element ? [{ key, element }] : [];
			});
			const focused = orderedRows.filter(({ element }) => element.contains(document.activeElement));
			const nearby = orderedRows.filter(({ element }) => nearbyRows.current.has(element));
			const visible = nearby.filter(({ element }) => {
				const rowRect = element.getBoundingClientRect();
				return rowRect.bottom > top && rowRect.top < bottom && rowRect.right > left && rowRect.left < right;
			});
			keys = [...new Set([...focused, ...visible, ...nearby].map(({ key }) => key))].slice(0, 100);
		}
		const nextText = JSON.stringify(keys);
		if (activeKeysText.current === nextText) return;
		activeKeysText.current = nextText;
		onActiveTargetsChange(keys);
	});
	const registerRow = useFn((key: string, element: HTMLElement) => {
		rowElements.current.set(key, element);
		rowObserver.current?.observe(element);
		updateActiveTargets();
		return () => {
			rowObserver.current?.unobserve(element);
			nearbyRows.current.delete(element);
			rowElements.current.delete(key);
			updateActiveTargets();
		};
	});

	useEffect(() => {
		if (!scrollRoot || !hasMetadataColumns) {
			updateActiveTargets();
			return;
		}
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (entry.isIntersecting) nearbyRows.current.add(entry.target as HTMLElement);
					else nearbyRows.current.delete(entry.target as HTMLElement);
				}
				updateActiveTargets();
			},
			{ root: scrollRoot, rootMargin: "400px 0px" },
		);
		rowObserver.current = observer;
		for (const element of rowElements.current.values()) observer.observe(element);
		const resizeObserver = new ResizeObserver(updateActiveTargets);
		resizeObserver.observe(scrollRoot);
		scrollRoot.addEventListener("scroll", updateActiveTargets, { passive: true });
		updateActiveTargets();
		return () => {
			observer.disconnect();
			resizeObserver.disconnect();
			scrollRoot.removeEventListener("scroll", updateActiveTargets);
			rowObserver.current = null;
			nearbyRows.current.clear();
		};
	}, [hasMetadataColumns, scrollRoot, updateActiveTargets]);
	const rowsText = JSON.stringify(
		[...visibleChildItems, ...(folderList?.visibleItems ?? [])].map((row) => get_folder_target_key(row.target)),
	);
	useLayoutEffect(() => updateActiveTargets(), [rowsText, updateActiveTargets]);

	const handleFilterField = useFn((field: string) => {
		filterBarRef.current?.startFilter(field);
	});
	const handleHideColumn = useFn((field: string) => {
		onColumnsChange(columns.filter((column) => column !== field));
	});
	// Open the Pending tab the same way the pending strip's Review button does.
	const handleOpenPendingClick = useFn(() => {
		app_local_storage_set_value("app_state::files_last_tab", FILE_EDITOR_SIDEBAR_TAB_ID_PENDING);
		document.getElementById(FILE_EDITOR_SIDEBAR_TAB_ID_PENDING)?.focus();
	});
	const renderRow = (row: FileNodeViewFolderRow) => {
		const key = get_folder_target_key(row.target);
		const values = columnValues[key];
		const columnCells = <FileNodeViewFolderExplorerColumnCells row={row} columns={columns} columnValues={values} />;
		const retryValues = values?.state === "failed" ? () => onRetryValues(key) : undefined;
		const child = row.treeRow;
		if (child.locked) {
			return (
				<FileNodeViewFolderExplorerLockedRow
					key={key}
					child={child}
					visibleName={row.name}
					columnCells={columnCells}
					organizationName={organizationName}
					workspaceName={workspaceName}
				/>
			);
		}
		return (
			<FileNodeViewFolderExplorerRow
				key={key}
				child={child}
				visibleName={row.name}
				columnCells={columnCells}
				onRegisterRow={registerRow}
				onRetryValues={retryValues}
				hasVisibleProtectedDescendant={protectedDescendantIds.has(child._id)}
				canPasteIntoFolder={canPasteIntoFolder}
				organizationName={organizationName}
				workspaceName={workspaceName}
				canMoveFileNodeToParent={canMoveFileNodeToParent}
				onArchiveNode={onArchiveNode}
				onMoveFileNodesToParent={onMoveFileNodesToParent}
			/>
		);
	};
	// Show as many rows as the table shows at first, in the same columns, so the real rows replace them
	// without moving the page. The table's aria-busy tells that rows load.
	const skeletonRows = Array.from({ length: FILE_NODE_VIEW_FOLDER_INITIAL_VISIBLE_ITEMS_COUNT }, (_, index) => (
		<MyGridTableRow
			key={index}
			className={"FileNodeViewFolderExplorer-skeleton-row" satisfies FileNodeViewFolderExplorer_ClassNames}
			aria-hidden="true"
		>
			<MyGridTableCell
				className={cn(
					"FileNodeViewFolderExplorer-cell" satisfies FileNodeViewFolderExplorerRow_ClassNames,
					"FileNodeViewFolderExplorer-cell-name" satisfies FileNodeViewFolderExplorerRow_ClassNames,
				)}
			>
				<MySkeleton
					className={"FileNodeViewFolderExplorer-skeleton-icon" satisfies FileNodeViewFolderExplorer_ClassNames}
				/>
				<MySkeleton className={"FileNodeViewFolderExplorer-skeleton" satisfies FileNodeViewFolderExplorer_ClassNames} />
			</MyGridTableCell>
			{columns
				.filter((field) => field !== "name")
				.map((field) => (
					<MyGridTableCell
						key={field}
						className={"FileNodeViewFolderExplorer-cell" satisfies FileNodeViewFolderExplorerRow_ClassNames}
					>
						<MySkeleton
							className={"FileNodeViewFolderExplorer-skeleton" satisfies FileNodeViewFolderExplorer_ClassNames}
						/>
					</MyGridTableCell>
				))}
			<MyGridTableCell
				className={cn(
					"FileNodeViewFolderExplorer-cell" satisfies FileNodeViewFolderExplorerRow_ClassNames,
					"FileNodeViewFolderExplorer-cell-actions" satisfies FileNodeViewFolderExplorerRow_ClassNames,
				)}
			/>
		</MyGridTableRow>
	));
	const gridColumns = [
		...columns.map((field) => (field === "name" ? "minmax(12rem, 1fr)" : "minmax(8rem, 15rem)")),
		"max-content",
	].join(" ");

	return (
		<div
			data-sort-state={sortState}
			data-filter-state={hasFilter ? filterState : undefined}
			className={"FileNodeViewFolderExplorer" satisfies FileNodeViewFolderExplorer_ClassNames}
		>
			<div className={"FileNodeViewFolderExplorer-toolbar" satisfies FileNodeViewFolderExplorer_ClassNames}>
				<div className={"FileNodeViewFolderExplorer-toolbar-actions" satisfies FileNodeViewFolderExplorer_ClassNames}>
					<FileNodeViewFolderFilterBar
						ref={filterBarRef}
						committedQuery={committedQuery}
						viewQuery={viewQuery}
						folderId={folderId}
						disabled={isFilterBarDisabled}
						onChange={onQueryChange}
					/>
					<FileNodeViewFolderExplorerColumns
						columns={columns}
						open={columnsOpen}
						folderId={folderId}
						onColumnsChange={onColumnsChange}
						onOpenChange={onColumnsOpenChange}
					/>
				</div>
				{canSaveSort && (
					<MyButton variant="outline" disabled={isSavingSort} onClick={onSaveSort}>
						Save sort for everyone
					</MyButton>
				)}
			</div>
			{/* A sort change alone shows no notice. The header already shows the new sort, and the busy table
			    keeps the old rows until the new ones arrive. */}
			{isShowingHeldRows &&
				(JSON.stringify(rowsFilter) !== JSON.stringify(filter) || rowsNamePrefix !== namePrefix) && (
					<p className={"FileNodeViewFolderExplorer-notice" satisfies FileNodeViewFolderExplorer_ClassNames}>
						Showing: {get_folder_filter_label(rowsFilter, rowsNamePrefix)}. Sort: {get_folder_sort_label(displayedSort)}
						.
					</p>
				)}
			{filterState === "applying" && hasFilter && (
				<p
					role="status"
					className={"FileNodeViewFolderExplorer-notice" satisfies FileNodeViewFolderExplorer_ClassNames}
				>
					Applying filter…
				</p>
			)}
			{/* Steady states are static text, not live regions. */}
			{filterOrderField !== null && (
				<p
					id={sortNoteId}
					className={"FileNodeViewFolderExplorer-notice" satisfies FileNodeViewFolderExplorer_ClassNames}
				>
					Sorted by {files_folder_table_query_field_text(filterOrderField)} because of the filter
				</p>
			)}
			{filter === null && metadataKey !== null && (
				<p className={"FileNodeViewFolderExplorer-notice" satisfies FileNodeViewFolderExplorer_ClassNames}>
					Files without {metadataKey} are hidden
				</p>
			)}
			{/* The same rule for every reader: a custom field sorts and filters files only. */}
			{fieldMode && (
				<p className={"FileNodeViewFolderExplorer-notice" satisfies FileNodeViewFolderExplorer_ClassNames}>
					Folders are listed by name. Custom fields sort and filter files only.
				</p>
			)}
			{hasDrafts && (
				<div className={"FileNodeViewFolderExplorer-actions" satisfies FileNodeViewFolderExplorer_ClassNames}>
					<p>Your drafts add, move or remove items in this folder. Review them in the Pending changes tab.</p>
					<MyButton variant="outline" onClick={handleOpenPendingClick}>
						Open Pending changes
					</MyButton>
				</div>
			)}
			<div
				className={cn(
					"FileNodeViewFolderExplorer-table-scroll" satisfies FileNodeViewFolderExplorer_ClassNames,
					"app-scrollable" satisfies AppClassName,
				)}
			>
				<MyGridTable
					ref={setTableElement}
					aria-label="Folder contents"
					aria-describedby={filterOrderField !== null ? sortNoteId : undefined}
					aria-busy={isSortBusy || folderList?.isBusy === true}
					className={"FileNodeViewFolderExplorer-table" satisfies FileNodeViewFolderExplorer_ClassNames}
					style={{ gridTemplateColumns: gridColumns }}
					data-sort-fields={JSON.stringify(displayedSort)}
					data-value-target-count={activeValueTargetCount}
					data-value-page-count={valueQueryCount}
					onFocusCapture={updateActiveTargets}
					onBlurCapture={() => queueMicrotask(updateActiveTargets)}
				>
					<MyGridTableHeader>
						<MyGridTableRow
							className={"FileNodeViewFolderExplorer-header-row" satisfies FileNodeViewFolderExplorer_ClassNames}
						>
							{columns.map((field) => {
								// The header shows the sort the user asked for right away, even while the old rows stay.
								// Before the first rows, `sort` can still be the default while the saved sort loads, so
								// show no arrow yet. Otherwise the arrow could jump to another column.
								const direction = sortField === field && rowsSort !== null ? sort[0]!.direction : null;
								const sortDisabledReason =
									filterOrderField !== null && field !== filterOrderField
										? `Remove the filter to sort by ${files_folder_table_query_field_text(field)}`
										: null;
								return (
									<MyGridTableColumnHeader
										key={field}
										data-column-field={field}
										data-sort-direction={direction ?? undefined}
										className={
											"FileNodeViewFolderExplorer-column-header" satisfies FileNodeViewFolderExplorer_ClassNames
										}
										aria-sort={direction === null ? undefined : direction === "asc" ? "ascending" : "descending"}
									>
										{/* Plain text: only the options button is clickable, so every header works the same. */}
										<span>{files_folder_table_query_field_text(field)}</span>
										{direction !== null && (
											<span
												className={
													"FileNodeViewFolderExplorer-sort-indicator" satisfies FileNodeViewFolderExplorer_ClassNames
												}
											>
												{direction === "asc" ? "↑" : "↓"}
											</span>
										)}
										<FileNodeViewFolderExplorerColumnMenu
											field={field}
											sortDisabledReason={sortDisabledReason}
											onSortChange={onSortChange}
											onFilterField={handleFilterField}
											onHide={handleHideColumn}
										/>
									</MyGridTableColumnHeader>
								);
							})}
							{/* The row menus speak for themselves, so the header has no visible text, only its name. */}
							<MyGridTableColumnHeader
								data-column-field="actions"
								aria-label="Actions"
								className={cn(
									"FileNodeViewFolderExplorer-column-header" satisfies FileNodeViewFolderExplorer_ClassNames,
									"FileNodeViewFolderExplorer-column-header-actions" satisfies FileNodeViewFolderExplorer_ClassNames,
								)}
							/>
						</MyGridTableRow>
					</MyGridTableHeader>
					<MyGridTableBody>
						{visibleChildItems.map(renderRow)}
						{/* Show as many rows as the table shows at first, in the same columns, so the real rows
						    replace them without moving the page. The table's aria-busy tells that rows load. */}
						{isLoadingRows && skeletonRows}
						{isFolderEmpty ? (
							<FileNodeViewFolderExplorerEmptyFolder columnCount={columns.length + 1} />
						) : (
							// Show the other empty messages as a static row under the headers, like Windows Explorer
							// does. It is not an item, so it has no link, no hover and no drag.
							emptyMessage !== null && (
								<MyGridTableRow
									className={"FileNodeViewFolderExplorer-empty-row" satisfies FileNodeViewFolderExplorer_ClassNames}
								>
									<MyGridTableCell
										className={"FileNodeViewFolderExplorer-empty-cell" satisfies FileNodeViewFolderExplorer_ClassNames}
										aria-colspan={columns.length + 1}
									>
										<span role="status">{emptyMessage}</span>
									</MyGridTableCell>
								</MyGridTableRow>
							)
						)}
						{/* Field mode: the files' own Show more and Show less, then the folders by name. */}
						{folderList !== null && (hasMoreChildItems || canShowLess) && (
							<MyGridTableRow
								className={"FileNodeViewFolderExplorer-group-row" satisfies FileNodeViewFolderExplorer_ClassNames}
							>
								<MyGridTableCell
									className={"FileNodeViewFolderExplorer-group-cell" satisfies FileNodeViewFolderExplorer_ClassNames}
									aria-colspan={columns.length + 1}
								>
									{hasMoreChildItems && (
										<MyButton variant="ghost" disabled={isShowingHeldRows} onClick={onShowMoreClick}>
											Show more files
										</MyButton>
									)}
									{canShowLess && (
										<MyButton variant="ghost" onClick={onShowLessClick}>
											Show fewer files
										</MyButton>
									)}
								</MyGridTableCell>
							</MyGridTableRow>
						)}
						{folderList !== null && (
							<MyGridTableRow
								className={"FileNodeViewFolderExplorer-group-row" satisfies FileNodeViewFolderExplorer_ClassNames}
							>
								<MyGridTableCell
									className={cn(
										"FileNodeViewFolderExplorer-group-cell" satisfies FileNodeViewFolderExplorer_ClassNames,
										"FileNodeViewFolderExplorer-group-heading" satisfies FileNodeViewFolderExplorer_ClassNames,
									)}
									aria-colspan={columns.length + 1}
								>
									Folders
								</MyGridTableCell>
							</MyGridTableRow>
						)}
						{folderList?.visibleItems.map(renderRow)}
						{isLoadingFolders && skeletonRows}
						{folderEmptyMessage !== null && (
							<MyGridTableRow
								className={"FileNodeViewFolderExplorer-empty-row" satisfies FileNodeViewFolderExplorer_ClassNames}
							>
								<MyGridTableCell
									className={"FileNodeViewFolderExplorer-empty-cell" satisfies FileNodeViewFolderExplorer_ClassNames}
									aria-colspan={columns.length + 1}
								>
									<span role="status">{folderEmptyMessage}</span>
								</MyGridTableCell>
							</MyGridTableRow>
						)}
					</MyGridTableBody>
				</MyGridTable>
			</div>
			{folderList === null
				? hasMoreChildItems && (
						<MyButton
							className={"FileNodeViewFolderExplorer-show-more" satisfies FileNodeViewFolderExplorer_ClassNames}
							variant="ghost"
							disabled={isShowingHeldRows}
							onClick={onShowMoreClick}
						>
							Show more
						</MyButton>
					)
				: folderList.hasMore && (
						<MyButton
							className={"FileNodeViewFolderExplorer-show-more" satisfies FileNodeViewFolderExplorer_ClassNames}
							variant="ghost"
							disabled={folderList.isShowingHeldRows}
							onClick={onShowMoreFoldersClick}
						>
							Show more folders
						</MyButton>
					)}
			{/* Keep the Show more row's space while rows load. Then a folder with more rows than the table
			    shows at first does not push the page down when the button appears. */}
			{(folderList === null ? isLoadingRows : isLoadingFolders) && (
				<div
					className={"FileNodeViewFolderExplorer-show-more-skeleton" satisfies FileNodeViewFolderExplorer_ClassNames}
					aria-hidden="true"
				>
					<MySkeleton
						className={"FileNodeViewFolderExplorer-skeleton" satisfies FileNodeViewFolderExplorer_ClassNames}
					/>
				</div>
			)}
			{(folderList === null ? canShowLess : folderList.canShowLess) && (
				<>
					<MyButton
						className={"FileNodeViewFolderExplorer-show-less" satisfies FileNodeViewFolderExplorer_ClassNames}
						variant="ghost"
						onClick={folderList === null ? onShowLessClick : onShowLessFoldersClick}
					>
						{folderList === null ? "Show less" : "Show fewer folders"}
					</MyButton>
					{/* Hide rows in the gap below the sticky Show less button. */}
					<div
						className={"FileNodeViewFolderExplorer-show-less-cover" satisfies FileNodeViewFolderExplorer_ClassNames}
					/>
				</>
			)}
		</div>
	);
});
// #endregion folder explorer

// #region folder readme
type FileNodeViewFolderReadme_ClassNames =
	| "FileNodeViewFolderReadme"
	| "FileNodeViewFolderReadme-header"
	| "FileNodeViewFolderReadme-icon"
	| "FileNodeViewFolderReadme-title"
	| "FileNodeViewFolderReadme-empty"
	| "FileNodeViewFolderReadme-empty-icon"
	| "FileNodeViewFolderReadme-empty-title"
	| "FileNodeViewFolderReadme-empty-description"
	| "FileNodeViewFolderReadme-empty-action"
	| "FileNodeViewFolderReadme-empty-action-icon";

type FileNodeViewFolderReadme_Props = {
	readmeNodeId: app_convex_Id<"files_nodes"> | null;
	isReadmeLoading: boolean;
	canWrite: boolean;
	isCreatingReadme: boolean;
	onCreateReadmeClick: () => void;
};

const FileNodeViewFolderReadme = memo(function FileNodeViewFolderReadme(props: FileNodeViewFolderReadme_Props) {
	const { readmeNodeId, isReadmeLoading, canWrite, isCreatingReadme, onCreateReadmeClick } = props;

	// Show nothing until we know if the folder has a README. A skeleton would have to guess between the
	// README and the "No README.md" box, and a wrong guess changes shape twice.
	if (isReadmeLoading) {
		return null;
	}

	return (
		<section className={"FileNodeViewFolderReadme" satisfies FileNodeViewFolderReadme_ClassNames}>
			{readmeNodeId ? (
				<div className={"FileNodeViewFolderReadme-header" satisfies FileNodeViewFolderReadme_ClassNames}>
					<MyIcon className={"FileNodeViewFolderReadme-icon" satisfies FileNodeViewFolderReadme_ClassNames}>
						<BookOpen />
					</MyIcon>
					<h2 className={"FileNodeViewFolderReadme-title" satisfies FileNodeViewFolderReadme_ClassNames}>README.md</h2>
				</div>
			) : (
				<div className={"FileNodeViewFolderReadme-empty" satisfies FileNodeViewFolderReadme_ClassNames}>
					<MyIcon className={"FileNodeViewFolderReadme-empty-icon" satisfies FileNodeViewFolderReadme_ClassNames}>
						<BookOpen />
					</MyIcon>
					<h2 className={"FileNodeViewFolderReadme-empty-title" satisfies FileNodeViewFolderReadme_ClassNames}>
						No README.md
					</h2>
					<p className={"FileNodeViewFolderReadme-empty-description" satisfies FileNodeViewFolderReadme_ClassNames}>
						Creating a README.md file will show its content in this area.
					</p>
					<MyButton
						className={"FileNodeViewFolderReadme-empty-action" satisfies FileNodeViewFolderReadme_ClassNames}
						variant="outline"
						disabled={!canWrite || isCreatingReadme}
						aria-busy={isCreatingReadme}
						onClick={onCreateReadmeClick}
					>
						<MyButtonIcon
							className={"FileNodeViewFolderReadme-empty-action-icon" satisfies FileNodeViewFolderReadme_ClassNames}
						>
							<FilePlus />
						</MyButtonIcon>
						Create a README.md
					</MyButton>
				</div>
			)}
		</section>
	);
});
// #endregion folder readme

// #region folder readme editor
type FileNodeViewFolderReadmeEditor_ClassNames = "FileNodeViewFolderReadmeEditor";

type FileNodeViewFolderReadmeEditor_Props = {
	readmeNodeId: app_convex_Id<"files_nodes">;
	writeBlockedReason: files_VisibleTreeNode["writeBlockedReason"];
	pendingUpdateId?: app_convex_Id<"files_pending_updates">;
	rootKind: files_YjsRootKind;
	monacoLanguageId: string;
	nonCollaborative: FileEditor_Props["nonCollaborative"];
	committedAssetId: FileEditor_Props["committedAssetId"];
	pendingUpdatesLoaded: FileEditor_Props["pendingUpdatesLoaded"];
	serverSequence?: number;
	yjsLastSequenceId?: app_convex_Id<"files_yjs_docs_last_sequences">;
	editorMode: FileEditor_Mode;
	presenceStore: FileEditor_Props["presenceStore"];
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	onEditorModeChange: (mode: FileEditor_Mode, options?: { replace?: boolean }) => void;
	topViewZoneSlot?: React.ReactNode;
};

const FileNodeViewFolderReadmeEditor = memo(function FileNodeViewFolderReadmeEditor(
	props: FileNodeViewFolderReadmeEditor_Props,
) {
	const {
		readmeNodeId,
		writeBlockedReason,
		pendingUpdateId,
		rootKind,
		monacoLanguageId,
		nonCollaborative,
		committedAssetId,
		pendingUpdatesLoaded,
		serverSequence,
		yjsLastSequenceId,
		editorMode,
		presenceStore,
		commentsPortalHost,
		toolbarPortalHost,
		onEditorModeChange,
		topViewZoneSlot,
	} = props;

	return (
		<div className={"FileNodeViewFolderReadmeEditor" satisfies FileNodeViewFolderReadmeEditor_ClassNames}>
			<FileNodeViewFileEditor
				key={readmeNodeId}
				nodeId={readmeNodeId}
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
				presenceStore={presenceStore}
				commentsPortalHost={commentsPortalHost}
				toolbarPortalHost={toolbarPortalHost}
				onEditorModeChange={onEditorModeChange}
				topViewZoneSlot={topViewZoneSlot}
			/>
		</div>
	);
});
// #endregion folder readme editor

// #region content
type FileNodeViewContent_Props = {
	selectedFileView: string;
	selectedNodeId: string | null | undefined;
	node: FileNodeViewResolvedNode | null | undefined;
	fileNodesList: files_VisibleTreeNode[] | undefined;
	protectedDescendantIds: FileNodeViewHeader_Props["protectedDescendantIds"];
	pendingUpdateId?: app_convex_Id<"files_pending_updates">;
	retainedDraftRootKind?: files_YjsRootKind;
	committedAssetId: FileEditor_Props["committedAssetId"];
	pendingUpdatesLoaded: FileEditor_Props["pendingUpdatesLoaded"];
	serverSequence?: number;
	yjsLastSequenceId?: app_convex_Id<"files_yjs_docs_last_sequences">;
	topSafeArea: number;
	editorMode: FileEditor_Mode;
	filesSidebarOpen: boolean;
	presenceStore: FileEditor_Props["presenceStore"];
	onlineUsers: FileEditor_OnlineUser[];
	commentsPortalHost: HTMLElement | null;
	toolbarPortalHost: HTMLElement;
	viewSelectPortalHost: HTMLElement;
	onEditorModeChange: (mode: FileEditor_Mode, options?: { replace?: boolean }) => void;
	onAutomaticEditorModeChange: FileEditor_Props["onEditorModeChange"];
	onFileViewChange: (view: string, options?: { replace?: boolean }) => void;
	onNavigateNode: FileNodeViewHeader_Props["onNavigateNode"];
	committedQuery: FileNodeViewFolder_Props["committedQuery"];
	viewQuery: FileNodeViewFolder_Props["viewQuery"];
	onTableQueryChange: FileNodeViewFolder_Props["onQueryChange"];
	columnsParam: FileNodeViewFolder_Props["columnsParam"];
	onColumnsParamChange: FileNodeViewFolder_Props["onColumnsParamChange"];
	tableView: FileNodeViewFolder_Props["tableView"];
	setTableView: FileNodeViewFolder_Props["setTableView"];
};

const FileNodeViewContent = memo(function FileNodeViewContent(props: FileNodeViewContent_Props) {
	const {
		selectedFileView,
		selectedNodeId,
		node,
		fileNodesList,
		protectedDescendantIds,
		pendingUpdateId,
		retainedDraftRootKind,
		committedAssetId,
		pendingUpdatesLoaded,
		serverSequence,
		yjsLastSequenceId,
		topSafeArea,
		editorMode,
		filesSidebarOpen,
		presenceStore,
		onlineUsers,
		commentsPortalHost,
		toolbarPortalHost,
		viewSelectPortalHost,
		onEditorModeChange,
		onAutomaticEditorModeChange,
		onFileViewChange,
		onNavigateNode,
		committedQuery,
		viewQuery,
		onTableQueryChange,
		columnsParam,
		onColumnsParamChange,
		tableView,
		setTableView,
	} = props;

	if (selectedNodeId === files_ROOT_ID) {
		return (
			<>
				<FileNodeViewHeaderPortal
					selectedNodeId={files_ROOT_ID}
					fileNodesList={fileNodesList}
					protectedDescendantIds={protectedDescendantIds}
					filesSidebarOpen={filesSidebarOpen}
					showFileControls={true}
					onlineUsers={onlineUsers}
					onNavigateNode={onNavigateNode}
				/>
				<FileNodeViewFolder
					folderItemId={files_ROOT_ID}
					fileNodesList={fileNodesList}
					protectedDescendantIds={protectedDescendantIds}
					pendingUpdateId={pendingUpdateId}
					committedAssetId={committedAssetId}
					pendingUpdatesLoaded={pendingUpdatesLoaded}
					serverSequence={serverSequence}
					yjsLastSequenceId={yjsLastSequenceId}
					topSafeArea={topSafeArea}
					editorMode={editorMode}
					presenceStore={presenceStore}
					commentsPortalHost={commentsPortalHost}
					toolbarPortalHost={toolbarPortalHost}
					viewSelectPortalHost={viewSelectPortalHost}
					committedQuery={committedQuery}
					viewQuery={viewQuery}
					columnsParam={columnsParam}
					tableView={tableView}
					setTableView={setTableView}
					onQueryChange={onTableQueryChange}
					onColumnsParamChange={onColumnsParamChange}
					onEditorModeChange={onEditorModeChange}
				/>
			</>
		);
	}

	if (!node) {
		return null;
	}

	if (node.kind === "folder") {
		return (
			<>
				<FileNodeViewHeaderPortal
					selectedNodeId={node._id}
					fileNodesList={fileNodesList}
					protectedDescendantIds={protectedDescendantIds}
					filesSidebarOpen={filesSidebarOpen}
					showFileControls={true}
					onlineUsers={onlineUsers}
					onNavigateNode={onNavigateNode}
				/>
				{node.archiveOperationId !== null ? (
					<FileRestoreFolder folderId={node._id} />
				) : (
					<FileNodeViewFolder
						folderItemId={node._id}
						fileNodesList={fileNodesList}
						protectedDescendantIds={protectedDescendantIds}
						pendingUpdateId={pendingUpdateId}
						committedAssetId={committedAssetId}
						pendingUpdatesLoaded={pendingUpdatesLoaded}
						serverSequence={serverSequence}
						yjsLastSequenceId={yjsLastSequenceId}
						topSafeArea={topSafeArea}
						editorMode={editorMode}
						presenceStore={presenceStore}
						commentsPortalHost={commentsPortalHost}
						toolbarPortalHost={toolbarPortalHost}
						viewSelectPortalHost={viewSelectPortalHost}
						committedQuery={committedQuery}
						viewQuery={viewQuery}
						columnsParam={columnsParam}
						tableView={tableView}
						setTableView={setTableView}
						onQueryChange={onTableQueryChange}
						onColumnsParamChange={onColumnsParamChange}
						onEditorModeChange={onEditorModeChange}
					/>
				)}
			</>
		);
	}

	return (
		<FileNodeViewFile
			key={node._id}
			node={node}
			selectedFileView={selectedFileView}
			fileNodesList={fileNodesList}
			protectedDescendantIds={protectedDescendantIds}
			pendingUpdateId={pendingUpdateId}
			retainedDraftRootKind={retainedDraftRootKind}
			committedAssetId={committedAssetId}
			pendingUpdatesLoaded={pendingUpdatesLoaded}
			serverSequence={serverSequence}
			yjsLastSequenceId={yjsLastSequenceId}
			topSafeArea={topSafeArea}
			editorMode={editorMode}
			filesSidebarOpen={filesSidebarOpen}
			presenceStore={presenceStore}
			onlineUsers={onlineUsers}
			commentsPortalHost={commentsPortalHost}
			toolbarPortalHost={toolbarPortalHost}
			viewSelectPortalHost={viewSelectPortalHost}
			onEditorModeChange={onEditorModeChange}
			onAutomaticEditorModeChange={onAutomaticEditorModeChange}
			onFileViewChange={onFileViewChange}
			onNavigateNode={onNavigateNode}
		/>
	);
});
// #endregion content

// #region top sticky floating container
type FileNodeViewTopStickyFloatingContainer_ClassNames =
	| "FileNodeViewTopStickyFloatingContainer"
	| "FileNodeViewTopStickyFloatingContainer-mode-inner-scrollbar";

type FileNodeViewTopStickyFloatingContainer_Props = {
	/**
	 * The view under the row keeps a scrollbar at the content panel's right edge (a Monaco
	 * editor or a scrolling file panel): shift the controls left so they stay clear of it.
	 */
	innerScrollbar: boolean;
	children: React.ReactNode;
};

const FileNodeViewTopStickyFloatingContainer = memo(function FileNodeViewTopStickyFloatingContainer(
	props: FileNodeViewTopStickyFloatingContainer_Props,
) {
	const { innerScrollbar, children } = props;

	return (
		<div
			className={cn(
				"FileNodeViewTopStickyFloatingContainer" satisfies FileNodeViewTopStickyFloatingContainer_ClassNames,
				innerScrollbar &&
					("FileNodeViewTopStickyFloatingContainer-mode-inner-scrollbar" satisfies FileNodeViewTopStickyFloatingContainer_ClassNames),
			)}
		>
			{children}
		</div>
	);
});
// #endregion top sticky floating container

// #region locked
type FileNodeViewLocked_ClassNames =
	| "FileNodeViewLocked"
	| "FileNodeViewLocked-title"
	| "FileNodeViewLocked-description";

type FileNodeViewLocked_Props = {
	onGoHome: () => void;
};

/**
 * The node exists, but the user cannot open it. It names nothing: the node can be below a folder the
 * user cannot open.
 */
const FileNodeViewLocked = memo(function FileNodeViewLocked(props: FileNodeViewLocked_Props) {
	const { onGoHome } = props;

	return (
		<div className={"FileNodeViewLocked" satisfies FileNodeViewLocked_ClassNames}>
			<h1 className={"FileNodeViewLocked-title" satisfies FileNodeViewLocked_ClassNames}>
				<Lock aria-hidden /> You don't have access to this item
			</h1>
			<p className={"FileNodeViewLocked-description" satisfies FileNodeViewLocked_ClassNames}>
				Ask the owner, or someone who manages this folder, to share it with you.
			</p>
			<MyButton variant="outline" onClick={onGoHome}>
				Go to files home
			</MyButton>
		</div>
	);
});
// #endregion locked

// #region root
type FileNodeView_ClassNames =
	| "FileNodeView"
	| "FileNodeView-sidebar-panel"
	| "FileNodeView-main-panel"
	| "FileNodeView-editor-area"
	| "FileNodeView-content-group"
	| "FileNodeView-content-panel"
	| "FileNodeView-editor-sidebar-panel"
	| "FileNodeView-loading-text";

type FileNodeView_SidebarState = "closed" | "expanded";

const DEFAULT_PANEL_LAYOUT = [24, 76] satisfies [number, number];

/**
 * The narrowest files sidebar, in px. Below about 140px the top action row cuts More options in half.
 * VS Code uses the same minimum for its side bar.
 */
const FILES_SIDEBAR_MIN_WIDTH = 170;

const DEFAULT_EDITOR_PANEL_LAYOUT = [75, 25] satisfies [number, number];

export type FileNodeView_SearchParams = {
	nodeId?: string;
	pendingNodeId?: string;
	view?: files_EditorView;
	fileView?: string;
	q?: string;
	/**
	 * The committed filter and sort tokens of the folder table bar.
	 */
	filter?: string;
	/**
	 * The text typed in the folder table bar.
	 */
	view_q?: string;
	/**
	 * The folder table columns, like `name,updated,metadata.stage`.
	 */
	columns?: string;
};

export type FileNodeView_Props = {
	searchParams: FileNodeView_SearchParams;
	/** `
	 * replace` keeps the debounced search-query updates out of the history stack.
	 **/
	onNavigateSearch: (search: FileNodeView_SearchParams, options?: { replace?: boolean }) => void;
};

export const FileNodeView = memo(function FileNodeView(props: FileNodeView_Props) {
	const { searchParams, onNavigateSearch } = props;

	const { membershipId } = AppTenantProvider.useContext();
	const authenticated = AppAuthProvider.useAuthenticated();

	const [filesSidebarOpen, setFilesSidebarOpen] = useAppLocalStorageStateValue("app_state::sidebar::files_open");
	const [savedPanelLayout, setMainPanelLayout] = useAppLocalStorageStateValue("app_state::resizable_panel::main_panel");
	const [savedEditorPanelLayout, setEditorPanelLayout] = useAppLocalStorageStateValue(
		"app_state::resizable_panel::file_editor_panel",
	);
	const panelLayoutRef = useRef(savedPanelLayout ?? DEFAULT_PANEL_LAYOUT);
	const sidebarPanelRef = useRef<ImperativePanelHandle>(null);
	const editorPanelLayoutRef = useRef(savedEditorPanelLayout ?? DEFAULT_EDITOR_PANEL_LAYOUT);
	const filesSidebarState: FileNodeView_SidebarState = filesSidebarOpen ? "expanded" : "closed";
	const [commentsPortalHost, setCommentsPortalHost] = useState<HTMLElement | null>(null);
	const [toolbarPortalHost, setToolbarPortalHost] = useState<HTMLElement | null>(null);
	const [viewSelectPortalHost, setViewSelectPortalHost] = useState<HTMLElement | null>(null);
	const [panelGroupWidth, setPanelGroupWidth] = useState(0);
	// Keep the folder table's Show more state here. The content below mounts again when the presence
	// supplier around it changes, for example when the folder README turns unreadable and readable.
	const [folderTableView, setFolderTableView] = useState<FileNodeViewFolder_TableView | null>(null);

	const [lastOpenTarget, setLastOpenTarget] = useAppLocalStorageStateValue(
		`app_state::files_last_open_target::scope::${membershipId}`,
	);

	const searchPrivateNodeId = searchParams.pendingNodeId;
	const searchNodeId = searchPrivateNodeId ? undefined : searchParams.nodeId;
	const selectionKey = searchPrivateNodeId ? `private:${searchPrivateNodeId}` : `saved:${searchNodeId}`;

	const isRootNodeSelected = searchNodeId === files_ROOT_ID;

	// Use the query cache for the selected node and its folder README, so going back to a node shows it at once.
	const queriedNode = useCachedQuery(
		app_convex_api.files_tree.get_file_node_for_membership,
		searchNodeId && !isRootNodeSelected
			? {
					membershipId,
					fileNodeId: searchNodeId,
				}
			: "skip",
	);
	// Only after a miss: a locked node shows the access screen, a missing one goes Home.
	const queriedNodeAccess = useQuery(
		app_convex_api.files_tree.get_file_node_access_for_membership,
		searchNodeId && !isRootNodeSelected && queriedNode === null ? { membershipId, fileNodeId: searchNodeId } : "skip",
	);
	const selectedTargetView = useCachedQuery(
		app_convex_api.files_pending_target.get_file_pending_target,
		searchPrivateNodeId
			? { membershipId, target: { kind: "private", id: searchPrivateNodeId } }
			: searchNodeId && !isRootNodeSelected
				? { membershipId, target: { kind: "saved", id: searchNodeId } }
				: "skip",
	);
	const privateTargetView = searchPrivateNodeId ? selectedTargetView : undefined;
	const privateEntry = privateTargetView?.entry.kind === "private" ? privateTargetView.entry : null;
	const privateSourceKey = privateEntry
		? `${membershipId}:private:${privateEntry.node._id}:${privateEntry.node.userId}:${privateEntry.node.creationGeneration}`
		: null;
	const privateTextIntent =
		privateEntry?.pendingUpdate.createIntent?.kind === "text" ? privateEntry.pendingUpdate.createIntent : null;
	// Keep the last shown folder loaded while the next node's query starts. A row of the folder table is
	// then still in the loaded rows, and the view below can open it before its query answers.
	const [loadedFolderId, setLoadedFolderId] = useState<app_convex_Id<"files_nodes"> | null>(null);
	const nextLoadedFolderId =
		queriedNode === undefined ? loadedFolderId : queriedNode?.kind === "folder" ? queriedNode._id : null;
	if (nextLoadedFolderId !== loadedFolderId) {
		setLoadedFolderId(nextLoadedFolderId);
	}

	// Load the shown folder's rows, and the selected node with the folders above it for the breadcrumb.
	// A draft pins its saved parent instead, so its breadcrumb gets every saved folder above it.
	// The whole workspace can hold many thousands of nodes, so never load all of them here.
	const treeRows = FilesTreeProvider.useFolders({
		folderIds: loadedFolderId && !isRootNodeSelected ? [loadedFolderId] : [],
		pinnedNodeIds:
			searchNodeId && !isRootNodeSelected
				? [searchNodeId]
				: privateTargetView?.savedParentId
					? [privateTargetView.savedParentId]
					: [],
	}).rows;
	// The view reads only the rows the user can open. The folder table shows the locked rows itself.
	const fileNodesList = useMemo(() => treeRows?.filter((row) => !row.locked), [treeRows]);

	// Show the loaded tree node while the query starts. A row from any open folder counts, such as a
	// sidebar row in another expanded folder. A null answer must still clear the view. A locked row
	// has no content fields, so it waits for the query, which shows the locked screen.
	const loadedNode = FilesTreeProvider.useLoadedNode(searchNodeId && !isRootNodeSelected ? searchNodeId : undefined);
	const resolvedNode =
		queriedNode === undefined
			? (fileNodesList?.find((item) => item._id === searchNodeId) ??
				(loadedNode && !loadedNode.locked ? loadedNode : undefined))
			: queriedNode;
	const resolvedNodeId = isRootNodeSelected ? files_ROOT_ID : (resolvedNode?._id ?? null);
	// Keep create actions scoped to the visible folder/root selection; file views use this toolbar only for editor actions.
	const targetFolderId = isRootNodeSelected ? files_ROOT_ID : resolvedNode?.kind === "folder" ? resolvedNode._id : null;
	const resolvedNodeHasEditableTextContent = files_node_has_editable_text_content(resolvedNode);
	// The saved file keeps its type. Its owner's old text can still open in read-only Review.
	const retainedDraftRootKind =
		!resolvedNodeHasEditableTextContent &&
		selectedTargetView?.entry.kind === "saved" &&
		selectedTargetView.entry.node._id === resolvedNode?._id &&
		!selectedTargetView.entry.pendingUpdate?.preparation
			? selectedTargetView.entry.pendingUpdate?.content?.rootKind
			: undefined;

	// Only the rows on screen can show the protected mark. The archive door still refuses the rest.
	const protectedDescendantIds = useMemo(
		() => files_collect_protected_descendant_ids(fileNodesList ?? []),
		[fileNodesList],
	);
	const folderReadme = useCachedQuery(
		app_convex_api.files_tree.get_folder_readme,
		targetFolderId ? { membershipId, folderId: targetFolderId } : "skip",
	);

	// Treat a folder README as the active editor node so pending-update and sync subscriptions
	// have the same owner for selected files and folder README editors.
	const activeEditorNodeId =
		resolvedNode && resolvedNode.kind === "file"
			? resolvedNodeHasEditableTextContent || retainedDraftRootKind !== undefined
				? resolvedNode._id
				: null
			: targetFolderId
				? (folderReadme?._id ?? null)
				: null;
	const activeEditorNode =
		resolvedNode?.kind === "file" && (resolvedNodeHasEditableTextContent || retainedDraftRootKind !== undefined)
			? resolvedNode
			: (folderReadme ?? undefined);
	const activeEditorTarget: files_PendingTarget | null =
		privateEntry && privateTextIntent
			? { kind: "private", id: privateEntry.node._id }
			: activeEditorNodeId
				? { kind: "saved", id: activeEditorNodeId }
				: null;

	// Clamp against the actual editor node. For a selected folder that node is its README, not the
	// folder itself, so the header and layout must follow the README's document shape too.
	const requestedView: files_EditorView = searchParams.view ?? "rich_text_editor";
	const effectiveView = privateTextIntent
		? files_resolve_effective_editor_view({ requestedView, rootKind: privateTextIntent.textKind })
		: activeEditorNode && files_node_has_editable_text_content(activeEditorNode)
			? files_resolve_effective_editor_view({
					requestedView,
					rootKind: activeEditorNode.textKind,
				})
			: requestedView;
	// The editor node can be a folder's README instead of the selected node, so read its mode from
	// the tree. A file with collaboration turned off has no Yjs sequence to watch.
	const activeEditorNodeIsCollaborative = activeEditorNode?.collaborationEnabled === true;

	// Flat HTML views ignore the URL editor mode, so the root uses this for
	// review routing, scrollbar placement, and panel styles below.
	const isHtmlFile =
		(privateTextIntent?.textKind === "plain_text" &&
			files_editable_text_content_type_of(privateTextIntent.contentType) === "text/html;charset=utf-8") ||
		(resolvedNode != null &&
			files_node_has_editable_text_content(resolvedNode) &&
			files_editable_text_content_type_of(resolvedNode.contentType) === "text/html;charset=utf-8");

	// Keep the shown view in the URL, so a reload or a shared link opens the same view. The editor
	// mode goes in `view` while the editor shows. Any other view goes in `fileView`. Opening another
	// node drops both, and the effect below writes that node's default once its type is known.
	const defaultFileView = isHtmlFile
		? "code"
		: resolvedNode?.kind === "file" &&
			  !resolvedNodeHasEditableTextContent &&
			  !(requestedView === "diff_editor" && (retainedDraftRootKind !== undefined || selectedTargetView === undefined))
			? "details"
			: undefined;
	// Resolve the default here, not after the URL write, so the children get the same value before
	// and after that write and skip the extra render.
	const selectedFileView = searchParams.fileView ?? defaultFileView ?? "default";
	const get_view_search = (fileView: string | undefined) => ({
		...(searchPrivateNodeId ? { pendingNodeId: searchPrivateNodeId } : { nodeId: searchNodeId }),
		view: fileView === undefined && activeEditorTarget && !isHtmlFile ? effectiveView : searchParams.view,
		fileView,
		q: searchParams.q,
		filter: searchParams.filter,
		view_q: searchParams.view_q,
		columns: searchParams.columns,
	});
	const shownViewSearch = get_view_search(selectedFileView === "default" ? undefined : selectedFileView);

	// Flat HTML views keep the editor visible. "default" is the editor for other files.
	const isEditorActive =
		selectedFileView === "default" ||
		selectedFileView === "code" ||
		selectedFileView === "review" ||
		selectedFileView === "code_browser" ||
		selectedFileView === "review_browser";
	const handleFileViewChange = useFn((view: string, options?: { replace?: boolean }) => {
		onNavigateSearch(get_view_search(view === "default" ? defaultFileView : view), options);
	});

	useGlobalCustomEvent("files::open_browser", (event) => {
		if (event.detail.membershipId !== membershipId) return;
		const requestedSelectionKey = `${event.detail.targetKind}:${event.detail.nodeId}`;
		// Keep a view of the open file that already shows the browser, such as Code + Browser.
		if (
			requestedSelectionKey === selectionKey &&
			(selectedFileView === "browser" || selectedFileView === "code_browser" || selectedFileView === "review_browser")
		) {
			return;
		}
		onNavigateSearch({
			...(event.detail.targetKind === "private"
				? { pendingNodeId: event.detail.nodeId }
				: { nodeId: event.detail.nodeId }),
			fileView: "browser",
			q: searchParams.q,
		});
	});

	// Every pending change, newest first. The rows hold stored fields only.
	const {
		results: allPendingUpdatesResult,
		status: pendingListStatus,
		loadMore: loadMorePendingUpdates,
	} = useFilesPendingUpdates({ membershipId, listKey: "all" });
	const savedEditorPendingUpdate = useQuery(
		app_convex_api.files_pending_target.get_file_pending_update,
		activeEditorTarget?.kind === "saved" ? { membershipId, target: activeEditorTarget } : "skip",
	);
	// The open editor does not depend on which review pages have loaded.
	const editorPendingUpdate =
		activeEditorTarget?.kind === "private" ? privateTargetView?.entry.pendingUpdate : savedEditorPendingUpdate;
	const activeEditorServerSequenceData = useQuery(
		app_convex_api.files_yjs_load.get_file_last_yjs_sequence,
		activeEditorNodeId && activeEditorNodeIsCollaborative
			? {
					membershipId,
					nodeId: activeEditorNodeId,
				}
			: "skip",
	);

	// The filter bar writes through the router. Typing replaces the history entry, and a committed
	// token adds one, so Back undoes it. An empty value drops the param.
	const handleTableQueryChange = useFn<FileNodeViewContent_Props["onTableQueryChange"]>((change) => {
		onNavigateSearch(
			{
				...searchParams,
				...(change.committedQuery !== undefined && { filter: change.committedQuery || undefined }),
				...(change.viewQuery !== undefined && { view_q: change.viewQuery || undefined }),
			},
			{ replace: change.committedQuery === undefined },
		);
	});
	// Each column change adds a history entry, so Back undoes it, like a committed filter token.
	const handleTableColumnsChange = useFn<FileNodeViewContent_Props["onColumnsParamChange"]>((columnsParam) => {
		onNavigateSearch({ ...searchParams, columns: columnsParam ?? undefined });
	});

	/**
	 * Carry `q` through navigation.
	 * The sidebar keeps its filter when a result is opened, so the URL
	 * has to keep matching the search box instead of silently dropping the query.
	 * The current URL editor mode and file view are NOT carried to the next node: the URL gets
	 * only `nextEditorMode`, and the next node opens on its default file view. The view effect
	 * writes that default into the URL once the node's type is known.
	 */
	const navigateToNode = useFn((nodeId?: string, nextEditorMode: files_EditorView = "rich_text_editor") => {
		const view = nextEditorMode === "rich_text_editor" ? undefined : nextEditorMode;
		onNavigateSearch({ nodeId, view, q: searchParams.q });
	});
	const navigateToTarget = useFn((target: files_PendingTarget, nextEditorMode?: files_EditorView) => {
		const view = nextEditorMode === "rich_text_editor" ? undefined : nextEditorMode;
		// Paging through pending changes opens each file on its default editor. Leaving out
		// `fileView` does that.
		onNavigateSearch({
			...(target.kind === "private" ? { pendingNodeId: target.id } : { nodeId: target.id }),
			view,
			q: searchParams.q,
		});
	});
	const handleEditorTargetChange = useFn(
		(args: { sourceKey: string; target: files_PendingTarget; options?: { keepReview: boolean } }) => {
			const { sourceKey, target, options } = args;

			// A completed Save must not replace a different file opened while it was running.
			if (sourceKey !== `${membershipId}:${selectionKey}`) return;
			onNavigateSearch(
				{
					...(target.kind === "private" ? { pendingNodeId: target.id } : { nodeId: target.id }),
					view: searchParams.view === "diff_editor" && options?.keepReview === false ? undefined : searchParams.view,
					q: searchParams.q,
				},
				{ replace: true },
			);
		},
	);

	useEffect(() => {
		// A chat link may still name the private node after Save. Switch the editor to its saved target.
		// The query answers with the saved file the draft became: a publish receipt links the two ids.
		if (searchPrivateNodeId && privateTargetView?.entry.kind === "saved") {
			handleEditorTargetChange({
				sourceKey: `${membershipId}:private:${searchPrivateNodeId}`,
				target: { kind: "saved", id: privateTargetView.entry.node._id },
				options: { keepReview: false },
			});
		}
	}, [membershipId, searchPrivateNodeId, privateTargetView, handleEditorTargetChange]);

	// Tell the chat panel which node is open: the user's own private draft or a saved node. The server
	// drops an archived node, so it is not sent.
	useAiChatUiContextWrite({
		node: privateEntry
			? {
					fileNodeId: null,
					pendingNodeId: privateEntry.node._id,
					path: privateEntry.path,
					kind: privateEntry.node.kind,
				}
			: isRootNodeSelected
				? { fileNodeId: null, pendingNodeId: null, path: "/", kind: "folder" }
				: resolvedNode && resolvedNode.archiveOperationId === null
					? { fileNodeId: resolvedNode._id, pendingNodeId: null, path: resolvedNode.path, kind: resolvedNode.kind }
					: null,
	});

	// The search this component last asked the router to write. The router applies a navigation
	// later, so without it the effect below could ask for the same write twice.
	const pendingViewSearchKeyRef = useRef<string | null>(null);
	useEffect(() => {
		// Write the shown view into the URL once the node's type is known. `replace` keeps one
		// history entry per opened node. The URL then matches, so this runs once per node.
		if (shownViewSearch.view === searchParams.view && shownViewSearch.fileView === searchParams.fileView) {
			pendingViewSearchKeyRef.current = null;
			return;
		}

		const key = JSON.stringify(shownViewSearch);
		if (pendingViewSearchKeyRef.current === key) return;
		pendingViewSearchKeyRef.current = key;
		onNavigateSearch(shownViewSearch, { replace: true });
	}, [shownViewSearch, searchParams.view, searchParams.fileView, onNavigateSearch]);

	// Write the editor mode even when it is the default, so the URL already matches the shown view and
	// the effect above has nothing to write.
	const handleAutomaticEditorModeChange = useFn<FileNodeViewContent_Props["onEditorModeChange"]>(
		(nextView, options) => {
			onNavigateSearch(
				{
					...(searchPrivateNodeId ? { pendingNodeId: searchPrivateNodeId } : { nodeId: searchNodeId ?? files_ROOT_ID }),
					view: nextView,
					fileView: searchParams.fileView,
					q: searchParams.q,
					filter: searchParams.filter,
					view_q: searchParams.view_q,
					columns: searchParams.columns,
				},
				options,
			);
		},
	);
	// A user pick of an editor mode also leaves any other file view, so `fileView` is left out.
	const navigateToView = useFn<FileNodeViewContent_Props["onEditorModeChange"]>((nextView, options) => {
		onNavigateSearch(
			{
				...(searchPrivateNodeId ? { pendingNodeId: searchPrivateNodeId } : { nodeId: searchNodeId ?? files_ROOT_ID }),
				view: nextView,
				q: searchParams.q,
				filter: searchParams.filter,
				view_q: searchParams.view_q,
				columns: searchParams.columns,
			},
			options,
		);
	});

	/**
	 * Mirror the sidebar search box into the URL so a filtered view can be reloaded or shared.
	 *
	 * `FilesSidebarSearch` already debounces this callback, so no extra timer is needed here.
	 * `replace` keeps a whole typing session on one history entry, and an empty query drops the
	 * param instead of leaving `?q=` behind.
	 */
	const handleSearchQueryChange = useFn<React.ComponentProps<typeof FilesSidebar>["onSearchQueryChange"]>(
		(searchQuery) => {
			const q = searchQuery.trim().length > 0 ? searchQuery : undefined;
			if (q === searchParams.q) {
				return;
			}

			onNavigateSearch(
				{
					...(searchPrivateNodeId ? { pendingNodeId: searchPrivateNodeId } : { nodeId: searchNodeId }),
					view: searchParams.view,
					fileView: searchParams.fileView,
					q,
					filter: searchParams.filter,
					view_q: searchParams.view_q,
					columns: searchParams.columns,
				},
				{ replace: true },
			);
		},
	);

	// Set when a reveal arrives while the sidebar panel is closed. The panel unmounts while closed
	// (`closeBehavior="unmount"`), so the sidebar's listener was not there to hear that event.
	const pendingRevealNodeIdRef = useRef<app_convex_Id<"files_nodes"> | null>(null);
	const pendingTrashFolderRef = useRef<app_convex_Id<"files_nodes"> | null>(null);

	useGlobalCustomEvent("files::open_trash", (event) => {
		if (event.detail.membershipId !== membershipId) return;
		handleSearchQueryChange("");
		if (!filesSidebarOpen) {
			pendingTrashFolderRef.current = event.detail.folderId;
			setFilesSidebarOpen(true);
		}
	});

	useGlobalCustomEvent("files::reveal_node", (event) => {
		if (event.detail.membershipId !== membershipId) return;
		// A search hides rows. Clear it through the route, the same path the search box uses, so the
		// URL, the box and the tree agree. `handleSearchQueryChange` is a no-op when `q` is already gone.
		handleSearchQueryChange("");
		if (!filesSidebarOpen) {
			pendingRevealNodeIdRef.current = event.detail.nodeId;
			setFilesSidebarOpen(true);
		}
	});

	useEffect(() => {
		if (!filesSidebarOpen) return;
		if (pendingTrashFolderRef.current) {
			global_custom_event_dispatch("files::open_trash", { membershipId, folderId: pendingTrashFolderRef.current });
			pendingTrashFolderRef.current = null;
		}
		if (!pendingRevealNodeIdRef.current) return;
		// React runs a child's effects before its parent's in the same commit, and the panel mounts
		// its children in the commit that opens it. So the sidebar's listener is registered by the
		// time this runs, and sending the event again reaches it.
		global_custom_event_dispatch("files::reveal_node", { membershipId, nodeId: pendingRevealNodeIdRef.current });
		pendingRevealNodeIdRef.current = null;
	}, [filesSidebarOpen, membershipId]);

	const handleToolbarPortalHostChange = useFn((element: HTMLDivElement | null) => {
		setToolbarPortalHost(element);
	});

	const handleViewSelectPortalHostChange = useFn((element: HTMLDivElement | null) => {
		setViewSelectPortalHost(element);
	});

	// The pager/floating bar reviews diffs, so count only content-bearing rows; pure moves are
	// reviewed in the Pending panel only. The list rows check no access, so the count can include a
	// draft the user can no longer read.
	const pendingUpdates = allPendingUpdatesResult.flatMap((row) =>
		row.hasReadyContent ? [{ _id: row.pendingUpdateId, target: row.target }] : [],
	);
	const currentPendingUpdate =
		editorPendingUpdate && !editorPendingUpdate.preparation && files_pending_update_has_content(editorPendingUpdate)
			? editorPendingUpdate
			: null;
	if (currentPendingUpdate && !pendingUpdates.some((update) => update._id === currentPendingUpdate._id)) {
		pendingUpdates.push(currentPendingUpdate);
	}
	const hasMorePendingUpdates = pendingListStatus === "CanLoadMore" || pendingListStatus === "LoadingMore";
	const hasPendingUpdates = pendingUpdates.length > 0 || hasMorePendingUpdates;
	// 44px = 40px for the floating content area plus 4px of spacing.
	// Keep this reserve visible even without pending updates so folder and file content
	// start below the route toolbar with the same top breathing room.
	const topSafeArea = FILE_NODE_VIEW_TOP_SAFE_AREA;
	const currentPendingUpdateIndex = activeEditorTarget
		? pendingUpdates.findIndex(
				(pendingUpdate) =>
					pendingUpdate.target.kind === activeEditorTarget.kind && pendingUpdate.target.id === activeEditorTarget.id,
			)
		: -1;
	const hasCurrentPendingUpdates = currentPendingUpdate !== null;
	const activePendingUpdateIndex = hasCurrentPendingUpdates ? currentPendingUpdateIndex : 0;
	const canNavigatePendingUpdates =
		pendingUpdates.length > 1 || (pendingUpdates.length === 1 && !hasCurrentPendingUpdates);
	const reviewPagerLabel = hasCurrentPendingUpdates
		? `${activePendingUpdateIndex + 1} of ${pendingUpdates.length}${hasMorePendingUpdates ? "+" : ""}`
		: "Review";

	// A draft under an archived folder is read-only because of the archive, not because of permissions.
	const readOnlyMessage = privateEntry
		? privateTargetView?.recovery
			? "Restore the folder from Trash before saving this draft."
			: privateTargetView?.canEdit === false
				? "You don't have permission to save this draft here."
				: null
		: resolvedNode
			? resolvedNode.kind === "folder" && resolvedNode.archiveOperationId !== null
				? null
				: !resolvedNode.canWrite
					? resolvedNode.writeBlockedReason === "read_only"
						? resolvedNode.kind === "folder"
							? "Folder is read-only. Items keep their own protection."
							: "This file is read-only."
						: resolvedNode.writeBlockedReason === "in_trash"
							? "This file is in Trash. Restore it to edit."
							: `You don't have permission to edit this ${resolvedNode.kind}.`
					: null
			: null;

	const handleReviewPendingUpdates = useFn(() => {
		// Flat HTML views keep review in the URL `fileView`; other files use the URL editor mode.
		// From a browser view, keep the split: review beside the browser.
		if (isHtmlFile) {
			handleFileViewChange(
				selectedFileView === "browser" || selectedFileView === "code_browser" || selectedFileView === "review_browser"
					? "review_browser"
					: "review",
			);
			return;
		}
		navigateToView("diff_editor");
	});

	const handleNavigatePendingUpdates = useFn((args: { target: files_PendingTarget; forceDiffEditor: boolean }) => {
		// Carry only the diff view: paging inside a diff review stays in diff review. Any
		// other current view is dropped so each node opens on its own default editor —
		// carrying a plain node's view would force the next `.md` into Monaco.
		const nextView = args.forceDiffEditor || effectiveView === "diff_editor" ? "diff_editor" : undefined;
		navigateToTarget(args.target, nextView);
	});

	const handleNavigatePendingUpdatesDirection = useFn((direction: "prev" | "next") => {
		if (pendingUpdates.length <= 1) {
			if (!pendingUpdates[0] || hasCurrentPendingUpdates) {
				return;
			}

			handleNavigatePendingUpdates({
				target: pendingUpdates[0].target,
				forceDiffEditor: true,
			});
			return;
		}

		const nextIndex =
			direction === "prev"
				? (activePendingUpdateIndex - 1 + pendingUpdates.length) % pendingUpdates.length
				: (activePendingUpdateIndex + 1) % pendingUpdates.length;
		const nextPendingUpdate = pendingUpdates[nextIndex];
		if (!nextPendingUpdate) {
			return;
		}

		handleNavigatePendingUpdates({
			target: nextPendingUpdate.target,
			forceDiffEditor: !hasCurrentPendingUpdates,
		});
	});

	const handleNavigatePendingUpdatesPrevious = useFn(() => {
		handleNavigatePendingUpdatesDirection("prev");
	});

	const handleNavigatePendingUpdatesNext = useFn(() => {
		handleNavigatePendingUpdatesDirection("next");
	});

	// Monaco editors and the non-editor file panels keep a scrollbar at the content panel's
	// right edge; rich text and folder views scroll on the shared editor-area scroller, whose
	// bar sits outside the row. Flat HTML views never use rich text mode.
	const editorUsesRichText = !isHtmlFile && effectiveView === "rich_text_editor";
	const topFloatingInnerScrollbar = privateEntry
		? !privateTextIntent || !isEditorActive || !editorUsesRichText
		: resolvedNode?.kind === "file"
			? !resolvedNodeHasEditableTextContent || !isEditorActive || !editorUsesRichText
			: activeEditorNodeId != null && !editorUsesRichText;

	// One shared floating surface; the component hides itself when there is nothing to show.
	const topStickyFloatingSlot = (
		<FileNodeViewTopFloating
			nodeId={resolvedNode?.kind === "file" ? resolvedNode._id : null}
			spaceId={resolvedNode?.restrictedScopeNodeId ?? null}
			contentTooLargeByteSize={resolvedNode?.contentTooLargeByteSize ?? null}
			readOnlyMessage={readOnlyMessage}
			pendingSlot={
				hasPendingUpdates ? (
					<FileEditorPendingUpdatesFloating
						updatedAt={currentPendingUpdate?.updatedAt}
						showReviewButton={
							hasCurrentPendingUpdates &&
							(isHtmlFile
								? selectedFileView !== "review" && selectedFileView !== "review_browser"
								: !isEditorActive || effectiveView !== "diff_editor")
						}
						reviewPagerLabel={reviewPagerLabel}
						canNavigate={canNavigatePendingUpdates}
						showLoadMore={hasMorePendingUpdates}
						isLoadingMore={pendingListStatus === "LoadingMore"}
						onReviewChanges={handleReviewPendingUpdates}
						onNavigatePrevious={handleNavigatePendingUpdatesPrevious}
						onNavigateNext={handleNavigatePendingUpdatesNext}
						onLoadMore={() => loadMorePendingUpdates(20)}
					/>
				) : null
			}
		/>
	);
	const topStickyFloatingContainer = (
		<FileNodeViewTopStickyFloatingContainer innerScrollbar={topFloatingInnerScrollbar}>
			{topStickyFloatingSlot}
		</FileNodeViewTopStickyFloatingContainer>
	);

	const handleArchive = useFn<React.ComponentProps<typeof FilesSidebar>["onArchive"]>((itemId) => {
		// When the selected node is archived, leave the user on the root folder instead of a stale node id.
		if (searchNodeId === itemId) {
			navigateToNode(files_ROOT_ID);
		}
	});

	const handlePrimaryAction = useFn<React.ComponentProps<typeof FilesSidebar>["onPrimaryAction"]>((itemId) => {
		if (searchNodeId !== itemId) {
			navigateToNode(itemId);
		}
	});

	const handleCloseSidebar = useFn<React.ComponentProps<typeof FilesSidebar>["onClose"]>(() => {
		setFilesSidebarOpen(false);
	});

	const handlePanelLayout = useFn<NonNullable<React.ComponentProps<typeof MyPanelGroup>["onLayout"]>>((layout) => {
		panelLayoutRef.current = layout;
	});

	const handlePanelDragging = useFn<NonNullable<React.ComponentProps<typeof MyPanelResizeHandle>["onDragging"]>>(
		(isDragging) => {
			if (isDragging) {
				return;
			}

			setMainPanelLayout(panelLayoutRef.current);
		},
	);

	const handlePanelReset = useFn<NonNullable<React.ComponentProps<typeof MyPanelGroup>["onLayoutReset"]>>((layout) => {
		panelLayoutRef.current = layout;
		setMainPanelLayout(null);
	});

	const handleEditorPanelLayout = useFn<NonNullable<React.ComponentProps<typeof MyPanelGroup>["onLayout"]>>(
		(layout) => {
			editorPanelLayoutRef.current = layout;
		},
	);

	const handleEditorPanelDragging = useFn<NonNullable<React.ComponentProps<typeof MyPanelResizeHandle>["onDragging"]>>(
		(isDragging) => {
			if (isDragging) {
				return;
			}

			setEditorPanelLayout(editorPanelLayoutRef.current);
		},
	);

	const handleEditorPanelReset = useFn<NonNullable<React.ComponentProps<typeof MyPanelGroup>["onLayoutReset"]>>(
		(layout) => {
			editorPanelLayoutRef.current = layout;
			setEditorPanelLayout(null);
		},
	);

	// Jump straight to the files search so a copied path, id, or link can be pasted and opened
	// without reaching for the sidebar. `ignoreInputs: false` keeps it working while the editor
	// or another input has focus, which is where users are when they paste a reference.
	AppHotkeysProvider.useHotkey({
		hotkey: "Mod+K",
		callback: useFn(() => {
			setFilesSidebarOpen(true);

			// The sidebar panel unmounts while closed, so wait for the commit that mounts the input.
			requestAnimationFrame(() => {
				const searchInput = document
					.getElementById("app_files_sidebar_search" satisfies AppElementId)
					?.querySelector("input");

				searchInput?.focus();
				searchInput?.select();
			});
		}),
		options: { ignoreInputs: false },
	});

	// Restore the exact saved/private target only when the URL has no selection.
	useEffect(() => {
		if (searchNodeId || searchPrivateNodeId) {
			return;
		}

		if (lastOpenTarget?.kind === "private") {
			onNavigateSearch({ pendingNodeId: lastOpenTarget.id, q: searchParams.q }, { replace: true });
			return;
		}

		navigateToNode(lastOpenTarget?.kind === "saved" ? lastOpenTarget.id : files_ROOT_ID);
	}, [lastOpenTarget, navigateToNode, onNavigateSearch, searchNodeId, searchPrivateNodeId, searchParams.q]);

	// Keep private IDs tagged. A missing private draft must never fall through to saved-file lookup.
	useEffect(() => {
		if (searchPrivateNodeId) {
			if (privateTargetView === undefined) return;
			setLastOpenTarget(privateEntry ? { kind: "private", id: privateEntry.node._id } : null);
		} else if (searchNodeId) {
			setLastOpenTarget(searchNodeId === files_ROOT_ID ? { kind: "root" } : { kind: "saved", id: searchNodeId });
		}
	}, [searchNodeId, searchPrivateNodeId, privateTargetView, privateEntry, setLastOpenTarget]);

	// If a requested node id cannot be resolved, clear stale last-open and fall back to the root folder.
	// A locked node stays here and shows the access screen, but is not opened again on the next visit.
	useEffect(() => {
		if (!searchNodeId || resolvedNode !== null || queriedNodeAccess === undefined || queriedNodeAccess === "found") {
			return;
		}

		setLastOpenTarget(null);
		if (queriedNodeAccess === "missing") {
			navigateToNode(files_ROOT_ID);
		}
	}, [navigateToNode, queriedNodeAccess, resolvedNode, searchNodeId, setLastOpenTarget]);

	// The panel library takes sizes in percent of the group. Measure the group, so the sidebar's
	// minimum width in px can become a percent. Read the first width before the first paint, so a
	// saved narrow width does not show for one frame before it grows to the minimum.
	useLayoutEffect(() => {
		const element = document.getElementById("app_file_node_view_panel_group" satisfies AppElementId);
		if (!element) return;

		setPanelGroupWidth(element.getBoundingClientRect().width);
		const observer = new ResizeObserver(([entry]) => setPanelGroupWidth(entry!.contentRect.width));
		observer.observe(element);
		return () => observer.disconnect();
	}, []);

	// The percent counts the room left after the 2px resize handle. Cap it at 60%, so the main panel
	// keeps its 40% minimum in a very narrow window. Before the first measure there is no minimum.
	const sidebarMinSize =
		panelGroupWidth > 0 ? Math.min(60, (FILES_SIDEBAR_MIN_WIDTH / (panelGroupWidth - 2)) * 100) : 0;

	// When the window gets narrow, the library makes the sidebar bigger to meet the new minimum. It never
	// makes it smaller again when the window gets wide. So set it to the user's saved width, or the
	// minimum when that is bigger. Only a drag end saves a width, so the forced minimum is never saved.
	// Before the first measure there is no minimum, and the sidebar already opens at its saved width.
	useEffect(() => {
		if (sidebarMinSize === 0) return;

		sidebarPanelRef.current?.resize(Math.max(savedPanelLayout?.[0] ?? DEFAULT_PANEL_LAYOUT[0], sidebarMinSize));
	}, [savedPanelLayout, sidebarMinSize]);

	const contentPanelStyle =
		isEditorActive && editorUsesRichText
			? {
					minHeight: "100%",
					height: "max-content",
					overflow: "visible",
				}
			: undefined;

	const renderContent = (args: {
		presenceProps: Parameters<FileEditorPresenceSupplier_Props["children"]>[0];
		toolbarPortalHost: HTMLElement;
		viewSelectPortalHost: HTMLElement;
	}) => {
		const { presenceProps, toolbarPortalHost, viewSelectPortalHost } = args;

		if (searchPrivateNodeId) {
			return privateEntry && privateTargetView ? (
				<FileNodeViewPrivateContent
					key={privateSourceKey}
					view={{ ...privateTargetView, entry: privateEntry }}
					selectedFileView={selectedFileView}
					editorMode={effectiveView}
					filesSidebarOpen={filesSidebarOpen}
					fileNodesList={fileNodesList}
					protectedDescendantIds={protectedDescendantIds}
					topSafeArea={topSafeArea}
					toolbarPortalHost={toolbarPortalHost}
					viewSelectPortalHost={viewSelectPortalHost}
					presenceStore={presenceProps.presenceStore}
					onEditorModeChange={navigateToView}
					onAutomaticEditorModeChange={handleAutomaticEditorModeChange}
					onFileViewChange={handleFileViewChange}
					onTargetChange={(target, options) =>
						handleEditorTargetChange({ sourceKey: `${membershipId}:${selectionKey}`, target, options })
					}
					onNavigateTarget={navigateToTarget}
					onNavigateNode={navigateToNode}
				/>
			) : (
				// A saved entry here means the draft was already saved. The effect above is navigating to
				// the saved file, so say that instead of telling the user the draft is gone.
				<div className={"FileNodeView-loading-text" satisfies FileNodeView_ClassNames} role="status">
					{privateTargetView === undefined
						? "Loading draft…"
						: privateTargetView?.entry.kind === "saved"
							? "Opening saved file…"
							: "This draft is no longer available."}
				</div>
			);
		}

		return resolvedNodeId ? (
			<>
				<FilePendingNotice copyDestination={selectedTargetView?.copyDestination} />
				<FileNodeViewContent
					key={membershipId}
					selectedFileView={selectedFileView}
					selectedNodeId={searchNodeId}
					node={resolvedNode}
					fileNodesList={fileNodesList}
					protectedDescendantIds={protectedDescendantIds}
					pendingUpdateId={currentPendingUpdate?._id}
					retainedDraftRootKind={retainedDraftRootKind}
					committedAssetId={
						activeEditorNode?.collaborationEnabled === false ? (activeEditorNode.assetId ?? null) : null
					}
					pendingUpdatesLoaded={!activeEditorTarget || editorPendingUpdate !== undefined}
					serverSequence={activeEditorServerSequenceData?.lastSequence}
					yjsLastSequenceId={activeEditorServerSequenceData?.yjsLastSequenceId}
					topSafeArea={topSafeArea}
					editorMode={effectiveView}
					filesSidebarOpen={filesSidebarOpen}
					presenceStore={presenceProps.presenceStore}
					onlineUsers={presenceProps.onlineUsers}
					commentsPortalHost={commentsPortalHost}
					toolbarPortalHost={toolbarPortalHost}
					viewSelectPortalHost={viewSelectPortalHost}
					onEditorModeChange={navigateToView}
					onAutomaticEditorModeChange={handleAutomaticEditorModeChange}
					onFileViewChange={handleFileViewChange}
					onNavigateNode={navigateToNode}
					committedQuery={searchParams.filter ?? ""}
					viewQuery={searchParams.view_q ?? ""}
					onTableQueryChange={handleTableQueryChange}
					columnsParam={searchParams.columns ?? null}
					onColumnsParamChange={handleTableColumnsChange}
					tableView={folderTableView}
					setTableView={setFolderTableView}
				/>
			</>
		) : searchNodeId ? (
			resolvedNode === null && queriedNodeAccess === "locked" ? (
				<FileNodeViewLocked onGoHome={() => navigateToNode(files_ROOT_ID)} />
			) : (
				<div className={"FileNodeView-loading-text" satisfies FileNodeView_ClassNames}>Loading...</div>
			)
		) : null;
	};

	return (
		// The whole workspace area is this route's main landmark: the files sidebar, the resize
		// handle between the panels, and the editor. With main only on the editor area, the resize
		// handle sat outside every landmark, which axe flags (region). The editor keeps its own
		// named region landmark, and the files sidebar stays an aside inside main, which ARIA allows.
		<MyPanelGroup
			id={"app_file_node_view_panel_group" satisfies AppElementId}
			tagName="main"
			className={"FileNodeView" satisfies FileNodeView_ClassNames}
			defaultLayout={DEFAULT_PANEL_LAYOUT}
			direction="horizontal"
			onLayout={handlePanelLayout}
			onLayoutReset={handlePanelReset}
		>
			<MyPanel
				ref={sidebarPanelRef}
				defaultSize={savedPanelLayout?.[0] ?? DEFAULT_PANEL_LAYOUT[0]}
				minSize={sidebarMinSize}
				className={"FileNodeView-sidebar-panel" satisfies FileNodeView_ClassNames}
				isOpen={filesSidebarOpen}
				closeBehavior="unmount"
			>
				<FilesSidebar
					selectedNodeId={searchNodeId ?? null}
					view={effectiveView}
					initialSearchQuery={searchParams.q ?? ""}
					onClose={handleCloseSidebar}
					onArchive={handleArchive}
					onPrimaryAction={handlePrimaryAction}
					onSearchQueryChange={handleSearchQueryChange}
				/>
			</MyPanel>
			<MyPanelResizeHandle
				isOpen={filesSidebarOpen}
				closeBehavior="unmount"
				aria-label="Resize files sidebar"
				onDragging={handlePanelDragging}
			/>
			<MyPanel
				defaultSize={filesSidebarState === "closed" ? 100 : (savedPanelLayout?.[1] ?? DEFAULT_PANEL_LAYOUT[1])}
				minSize={40}
				className={"FileNodeView-main-panel" satisfies FileNodeView_ClassNames}
			>
				{/* `FileNodeViewPrivateActions` looks this area up by class name and moves focus here when
				    Save or Discard removes its buttons. `tabIndex={-1}` lets script focus it without
				    adding it to the tab order, and the label tells a screen reader where focus landed. */}
				<div
					tabIndex={-1}
					aria-label="File content"
					className={cn(
						"FileNodeView-editor-area" satisfies FileNodeView_ClassNames,
						"app-scrollable" satisfies AppClassName,
					)}
				>
					<MyPanelGroup
						className={"FileNodeView-content-group" satisfies FileNodeView_ClassNames}
						defaultLayout={DEFAULT_EDITOR_PANEL_LAYOUT}
						direction="horizontal"
						onLayout={handleEditorPanelLayout}
						onLayoutReset={handleEditorPanelReset}
						style={{
							height: "max-content",
							overflow: "visible",
						}}
					>
						<MyPanel
							defaultSize={savedEditorPanelLayout?.[0] ?? DEFAULT_EDITOR_PANEL_LAYOUT[0]}
							minSize={40}
							className={"FileNodeView-content-panel" satisfies FileNodeView_ClassNames}
							style={contentPanelStyle}
						>
							<FileNodeViewToolbarCreateNodeActions
								membershipId={membershipId}
								folderItemId={targetFolderId}
								fileNodesList={fileNodesList}
							>
								{/* The content is inside too, so the empty folder state can open the same create dialog. */}
								{(folderActionsSlot) => (
									<>
										<FileNodeViewToolbar
											editorActionsRef={handleToolbarPortalHostChange}
											viewSelectRef={handleViewSelectPortalHostChange}
											showEditorActions={
												isEditorActive &&
												(!searchPrivateNodeId || (!!privateTextIntent && privateTargetView?.readiness === "ready"))
											}
											folderActionsSlot={folderActionsSlot}
											fileActionsSlot={
												privateEntry && privateTargetView ? (
													<FileNodeViewPrivateActions
														key={privateSourceKey}
														view={{ ...privateTargetView, entry: privateEntry }}
													/>
												) : (
													<FileNodeViewToolbarFileDownloadAction node={resolvedNode} />
												)
											}
										/>
										{privateEntry && privateTargetView ? (
											<FileNodeViewPrivateNotes
												view={{ ...privateTargetView, entry: privateEntry }}
												floatingSlot={topStickyFloatingContainer}
											/>
										) : (
											topStickyFloatingContainer
										)}
										{/* Mount both toolbar hosts before the content that fills them. */}
										{toolbarPortalHost && viewSelectPortalHost && activeEditorTarget ? (
											<FileEditorPresenceSupplier
												key={`${membershipId}:${activeEditorTarget.kind}:${activeEditorTarget.id}`}
												userId={authenticated.userId}
												target={activeEditorTarget}
											>
												{(presenceProps) => renderContent({ presenceProps, toolbarPortalHost, viewSelectPortalHost })}
											</FileEditorPresenceSupplier>
										) : toolbarPortalHost && viewSelectPortalHost ? (
											renderContent({
												presenceProps: { presenceStore: null, onlineUsers: [] },
												toolbarPortalHost,
												viewSelectPortalHost,
											})
										) : null}
									</>
								)}
							</FileNodeViewToolbarCreateNodeActions>
						</MyPanel>
						<MyPanelResizeHandle
							aria-label="Resize comments and agent sidebar"
							onDragging={handleEditorPanelDragging}
						/>
						<MyPanel
							className={"FileNodeView-editor-sidebar-panel" satisfies FileNodeView_ClassNames}
							collapsible={false}
							defaultSize={savedEditorPanelLayout?.[1] ?? DEFAULT_EDITOR_PANEL_LAYOUT[1]}
							minSize={18}
							style={{
								overflow: "initial",
							}}
						>
							<FileEditorSidebar
								node={resolvedNode ?? null}
								isPrivate={!!searchPrivateNodeId}
								commentsContainerRef={setCommentsPortalHost}
							/>
						</MyPanel>
					</MyPanelGroup>
				</div>
			</MyPanel>
		</MyPanelGroup>
	);
});
// #endregion root

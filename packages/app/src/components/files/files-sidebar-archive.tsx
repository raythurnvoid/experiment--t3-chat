import "./files-sidebar-archive.css";

import { memo, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useQuery } from "convex/react";
import { global_custom_event_dispatch } from "@/lib/global-event.tsx";
import { ArchiveRestore, Archive, ArrowLeft, EllipsisVertical, FileText, Folder, Lock, Trash2 } from "lucide-react";

import { FilesPurgeModal, type FilesPurgeModal_Request } from "./files-purge-modal.tsx";
import { MyButton, MyButtonIcon } from "@/components/my-button.tsx";
import {
	MyContextMenu,
	MyContextMenuButtonTrigger,
	MyContextMenuPopover,
	MyContextMenuTrigger,
} from "@/components/my-context-menu.tsx";
import { MyIconButton, MyIconButtonIcon } from "@/components/my-icon-button.tsx";
import { MySkeleton } from "@/components/my-skeleton.tsx";
import {
	MyMenuItem,
	MyMenuItemContent,
	MyMenuItemContentIcon,
	MyMenuItemContentPrimary,
	MyMenuItemContentSecondary,
	MyMenuItemsGroup,
	MyMenuPopoverContent,
} from "@/components/my-menu.tsx";
import { useFilesPaginatedQuery } from "@/hooks/files-paginated-query-hooks.ts";
import { useFn } from "@/hooks/utils-hooks.ts";
import { app_convex_api, type app_convex_FunctionReturnType, type app_convex_Id } from "@/lib/app-convex-client.ts";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { format_time } from "@/lib/date.ts";
import type { AppClassName } from "@/lib/dom-utils.ts";
import { files_archive_operation_id_time, files_ROOT_ID } from "@/lib/files.ts";
import { cn } from "@/lib/utils.ts";

const FilesSidebarArchive_PAGE_SIZE = 50;

type FilesSidebarArchive_EntryRow =
	| app_convex_FunctionReturnType<typeof app_convex_api.files_tree.list_trash_entries>["page"][number]
	| app_convex_FunctionReturnType<typeof app_convex_api.files_tree.list_all_trash_entries>["page"][number];

type FilesOpenTrashMenuItem_Props = {
	folderId: app_convex_Id<"files_nodes">;
};

export const FilesOpenTrashMenuItem = memo(function FilesOpenTrashMenuItem(props: FilesOpenTrashMenuItem_Props) {
	const { folderId } = props;
	const { membershipId } = AppTenantProvider.useContext();

	return (
		<MyMenuItem
			hideOnClick
			onClick={() => global_custom_event_dispatch("files::open_trash", { membershipId, folderId })}
		>
			<MyMenuItemContent>
				<MyMenuItemContentIcon>
					<Archive />
				</MyMenuItemContentIcon>
				<MyMenuItemContentPrimary>Open Trash</MyMenuItemContentPrimary>
			</MyMenuItemContent>
		</MyMenuItem>
	);
});

// #region row
type FilesSidebarArchiveRow_ClassNames =
	| "FilesSidebarArchiveRow"
	| "FilesSidebarArchiveRow-locked"
	| "FilesSidebarArchiveRow-primary"
	| "FilesSidebarArchiveRow-text"
	| "FilesSidebarArchiveRow-name"
	| "FilesSidebarArchiveRow-details"
	| "FilesSidebarArchiveRow-restore-folder"
	| "FilesSidebarArchiveRow-actions";

type FilesSidebarArchiveRow_CustomAttributes = {
	"data-archive-row-id": string;
};

type FilesSidebarArchiveRow_Props = {
	row: FilesSidebarArchive_EntryRow;
	isCurrent: boolean;
	canManageFolder: boolean;
	onOpen: (nodeId: string, kind: string) => void;
	onRestore: (nodeId: string) => void;
	onDelete: (row: FilesSidebarArchive_EntryRow, returnFocusElement: HTMLElement | null) => void;
};

const FilesSidebarArchiveRow = memo(function FilesSidebarArchiveRow(props: FilesSidebarArchiveRow_Props) {
	const { row, isCurrent, canManageFolder, onOpen, onRestore, onDelete } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const menuButtonRef = useRef<HTMLButtonElement | null>(null);

	// Convex shares one subscription between the rows that ask for the same person or folder.
	const updatedBy = useQuery(
		app_convex_api.users_anagraphics.get_anagraphic,
		row.locked ? "skip" : { userId: row.updatedBy },
	);
	const updatedByName = updatedBy?.displayName.trim() || null;
	// Check Can manage on a restricted folder itself.
	const isRestrictedRoot = !row.locked && row.restrictedScopeNodeId === row._id;
	const ownShareState = useQuery(
		app_convex_api.files_sharing.get_node_share_state,
		isRestrictedRoot ? { membershipId, nodeId: row._id } : "skip",
	);
	const canDelete = !row.locked && (isRestrictedRoot ? ownShareState?.canManage === true : canManageFolder);
	const restoreFolder = "restoreFolder" in row ? row.restoreFolder : undefined;
	// Restore keeps the item's own flag. A read_only or in_trash reason means its ACL already allows
	// writing: every Trash item is read-only until it comes back. The server checks the parent folder.
	const canRestore =
		!row.locked && (row.canWrite || row.writeBlockedReason === "read_only" || row.writeBlockedReason === "in_trash");

	const archivedAt = files_archive_operation_id_time(row.archiveOperationId);
	const details = [
		...("archivedPath" in row ? [row.archivedPath] : []),
		...(row.locked
			? ["Locked", row.kind, ...(row.contentByteSize == null ? [] : [`${row.contentByteSize} bytes`])]
			: []),
		`Moved to Trash ${format_time(archivedAt)}`,
		...(updatedByName ? [`Changed by ${updatedByName}`] : []),
	].join(" · ");

	const handleOpenClick = useFn(() => {
		onOpen(row._id, row.kind);
	});

	const handleRestoreClick = useFn(() => {
		onRestore(row._id);
	});

	const handleDeleteClick = useFn(() => {
		onDelete(row, menuButtonRef.current);
	});

	const icon = row.locked ? <Lock /> : row.kind === "folder" ? <Folder /> : <FileText />;
	const text = (
		<span className={"FilesSidebarArchiveRow-text" satisfies FilesSidebarArchiveRow_ClassNames}>
			<span className={"FilesSidebarArchiveRow-name" satisfies FilesSidebarArchiveRow_ClassNames}>{row.name}</span>
			<span className={"FilesSidebarArchiveRow-details" satisfies FilesSidebarArchiveRow_ClassNames} title={details}>
				{details}
			</span>
		</span>
	);

	const primary = {
		className: "FilesSidebarArchiveRow-primary" satisfies FilesSidebarArchiveRow_ClassNames,
		"data-archive-row-id": row._id,
	} satisfies FilesSidebarArchiveRow_CustomAttributes & { className: string };
	if (row.locked) {
		return (
			<li
				className={cn(
					"FilesSidebarArchiveRow" satisfies FilesSidebarArchiveRow_ClassNames,
					"FilesSidebarArchiveRow-locked" satisfies FilesSidebarArchiveRow_ClassNames,
				)}
			>
				<span {...primary} tabIndex={-1}>
					<MyButtonIcon aria-hidden>{icon}</MyButtonIcon>
					{text}
				</span>
			</li>
		);
	}

	return (
		<li className={"FilesSidebarArchiveRow" satisfies FilesSidebarArchiveRow_ClassNames}>
			<MyContextMenu placement="bottom-end">
				<MyContextMenuTrigger>
					{row.kind === "folder" ? (
						<span {...primary} tabIndex={-1}>
							<MyButtonIcon aria-hidden>{icon}</MyButtonIcon>
							{text}
						</span>
					) : (
						<MyButton
							{...primary}
							type="button"
							variant="ghost-highlightable"
							aria-label={row.name}
							aria-current={isCurrent ? "page" : undefined}
							onClick={handleOpenClick}
						>
							<MyButtonIcon aria-hidden>{icon}</MyButtonIcon>
							{text}
						</MyButton>
					)}
				</MyContextMenuTrigger>
				<MyContextMenuButtonTrigger>
					<MyIconButton
						ref={menuButtonRef}
						className={"FilesSidebarArchiveRow-actions" satisfies FilesSidebarArchiveRow_ClassNames}
						variant="ghost-highlightable"
						tooltip="More actions"
						aria-label={`More actions for ${row.name}`}
					>
						<MyIconButtonIcon>
							<EllipsisVertical />
						</MyIconButtonIcon>
					</MyIconButton>
				</MyContextMenuButtonTrigger>
				<MyContextMenuPopover unmountOnHide>
					<MyMenuPopoverContent>
						<MyMenuItemsGroup>
							<MyMenuItem disabled={!canRestore || !!restoreFolder} hideOnClick onClick={handleRestoreClick}>
								<MyMenuItemContent>
									<MyMenuItemContentIcon>
										<ArchiveRestore />
									</MyMenuItemContentIcon>
									<MyMenuItemContentPrimary>Restore</MyMenuItemContentPrimary>
									{row.kind === "folder" && (
										<MyMenuItemContentSecondary>
											With the items inside it from the same delete
										</MyMenuItemContentSecondary>
									)}
								</MyMenuItemContent>
							</MyMenuItem>
							<MyMenuItem variant="destructive" disabled={!canDelete} hideOnClick onClick={handleDeleteClick}>
								<MyMenuItemContent>
									<MyMenuItemContentIcon>
										<Trash2 />
									</MyMenuItemContentIcon>
									<MyMenuItemContentPrimary>Delete permanently…</MyMenuItemContentPrimary>
								</MyMenuItemContent>
							</MyMenuItem>
						</MyMenuItemsGroup>
					</MyMenuPopoverContent>
				</MyContextMenuPopover>
			</MyContextMenu>
			{restoreFolder && (
				<div className={"FilesSidebarArchiveRow-restore-folder" satisfies FilesSidebarArchiveRow_ClassNames}>
					{restoreFolder.message}
					<MyButton
						type="button"
						variant="ghost"
						disabled={!canRestore}
						onClick={() => onRestore(restoreFolder.folderId)}
					>
						Restore folder
					</MyButton>
				</div>
			)}
		</li>
	);
});
// #endregion row

// #region skeleton
/**
 * Enough skeleton rows to fill a tall panel. The skeleton clips the rows that do not fit.
 */
const FilesSidebarArchiveSkeleton_ROW_COUNT = 16;

type FilesSidebarArchiveSkeleton_ClassNames =
	| "FilesSidebarArchiveSkeleton"
	| "FilesSidebarArchiveSkeleton-row"
	| "FilesSidebarArchiveSkeleton-icon"
	| "FilesSidebarArchiveSkeleton-text"
	| "FilesSidebarArchiveSkeleton-name"
	| "FilesSidebarArchiveSkeleton-details"
	| "FilesSidebarArchiveSkeleton-action";

/**
 * Skeleton rows with the parts and size of real Trash rows: the icon, the name and details lines,
 * and the More actions icon. So the real rows replace them without moving, like the tree skeleton.
 */
const FilesSidebarArchiveSkeleton = memo(function FilesSidebarArchiveSkeleton() {
	return (
		<div className={"FilesSidebarArchiveSkeleton" satisfies FilesSidebarArchiveSkeleton_ClassNames} aria-hidden="true">
			{Array.from({ length: FilesSidebarArchiveSkeleton_ROW_COUNT }, (_, index) => (
				<div key={index} className={"FilesSidebarArchiveSkeleton-row" satisfies FilesSidebarArchiveSkeleton_ClassNames}>
					<MySkeleton className={"FilesSidebarArchiveSkeleton-icon" satisfies FilesSidebarArchiveSkeleton_ClassNames} />
					<div className={"FilesSidebarArchiveSkeleton-text" satisfies FilesSidebarArchiveSkeleton_ClassNames}>
						<MySkeleton
							className={"FilesSidebarArchiveSkeleton-name" satisfies FilesSidebarArchiveSkeleton_ClassNames}
						/>
						<MySkeleton
							className={"FilesSidebarArchiveSkeleton-details" satisfies FilesSidebarArchiveSkeleton_ClassNames}
						/>
					</div>
					<MySkeleton
						className={"FilesSidebarArchiveSkeleton-action" satisfies FilesSidebarArchiveSkeleton_ClassNames}
					/>
				</div>
			))}
		</div>
	);
});
// #endregion skeleton

// #region root
type FilesSidebarArchive_ClassNames =
	| "FilesSidebarArchive"
	| "FilesSidebarArchive-header"
	| "FilesSidebarArchive-title-row"
	| "FilesSidebarArchive-title"
	| "FilesSidebarArchive-toolbar"
	| "FilesSidebarArchive-folder"
	| "FilesSidebarArchive-content"
	| "FilesSidebarArchive-state"
	| "FilesSidebarArchive-list"
	| "FilesSidebarArchive-space"
	| "FilesSidebarArchive-more";

type FilesSidebarArchive_Props = {
	folderId: app_convex_Id<"files_nodes"> | null;
	onFolderChange: (id: app_convex_Id<"files_nodes"> | null) => void;
	selectedNodeId: string | null;
	onOpen: (nodeId: string, kind: string) => void;
	onRestore: (nodeId: string) => void;
	/**
	 * The server took a Delete permanently of these items. It may still run as a background job.
	 */
	onDeleted: (nodeIds: string[]) => void;
	onExit: () => void;
};

export const FilesSidebarArchive = memo(function FilesSidebarArchive(props: FilesSidebarArchive_Props) {
	const { folderId, onFolderChange, selectedNodeId, onOpen, onRestore, onDeleted, onExit } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const rootRef = useRef<HTMLElement | null>(null);
	const backButtonRef = useRef<HTMLButtonElement | null>(null);
	const emptyButtonRef = useRef<HTMLButtonElement | null>(null);
	const purgeReturnFocusRef = useRef<HTMLElement | null>(null);

	const titleId = useId();

	const [view, setView] = useState<"folder" | "all" | "spaces" | { spaceId: app_convex_Id<"files_nodes"> | null }>(
		"folder",
	);
	const [purgeRequest, setPurgeRequest] = useState<FilesPurgeModal_Request | null>(null);
	// The row ids when Show more was clicked, until its page has loaded.
	const [loadMoreFromIds, setLoadMoreFromIds] = useState<Set<string> | null>(null);

	const options = { initialNumItems: FilesSidebarArchive_PAGE_SIZE };
	const entries = useFilesPaginatedQuery(
		app_convex_api.files_tree.list_trash_entries,
		view === "folder" ? { membershipId, folderId } : "skip",
		options,
	);
	const header = entries.firstPage;
	// Guests start with their spaces because they cannot read the workspace root.
	const choosing = view === "spaces" || (view === "folder" && !folderId && header?.status === "not_found");
	const spaces = useFilesPaginatedQuery(
		app_convex_api.files_tree.list_my_spaces,
		choosing ? { membershipId } : "skip",
		options,
	);
	const acrossFolders = view === "all" || typeof view === "object";
	const deleted = useFilesPaginatedQuery(
		app_convex_api.files_tree.list_all_trash_entries,
		acrossFolders ? { membershipId, spaceId: view === "all" ? undefined : view.spaceId } : "skip",
		options,
	);
	const entryRows = acrossFolders ? deleted.results : entries.results;
	const list = choosing ? spaces : acrossFolders ? deleted : entries;
	const { results: rows, status: entryPaginationStatus, loadMore: loadMoreEntriesPage } = list;
	useEffect(() => {
		backButtonRef.current?.focus();
	}, [view]);
	const folder = header?.folder;
	const up = folder?.up;
	const entryStatus =
		entryPaginationStatus === "LoadingFirstPage"
			? ("loading" as const)
			: entryPaginationStatus === "LoadingMore"
				? ("loading_more" as const)
				: entryPaginationStatus === "Exhausted"
					? ("done" as const)
					: ("more" as const);
	const loadMoreEntries = () => loadMoreEntriesPage(FilesSidebarArchive_PAGE_SIZE);

	const canManageWorkspace = useQuery(app_convex_api.access_control.get_current_user_workspace_permission, {
		membershipId,
		permission: "content.permissions.manage",
	});
	const shareState = useQuery(
		app_convex_api.files_sharing.get_node_share_state,
		view !== "folder" || !folderId ? "skip" : { membershipId, nodeId: folderId },
	);
	const canManageFolder = acrossFolders
		? deleted.firstPage?.canManage === true
		: folderId
			? shareState?.canManage === true
			: canManageWorkspace === true;

	const handleDelete = useFn<FilesSidebarArchiveRow_Props["onDelete"]>((row, returnFocusElement) => {
		if (row.locked) return;
		purgeReturnFocusRef.current = returnFocusElement;
		const path = "archivedPath" in row ? row.archivedPath : `${folder?.path ?? ""}/${row.name}`;
		setPurgeRequest({ kind: "items", nodes: [{ _id: row._id, name: row.name, path, kind: row.kind }] });
	});

	const handleEmptyArchiveClick = useFn(() => {
		purgeReturnFocusRef.current = emptyButtonRef.current;
		setPurgeRequest({ kind: "empty_archive", folderId, folderPath: folder?.path ?? "/" });
	});

	const handlePurgeClose = useFn(() => {
		setPurgeRequest(null);
	});

	const handlePurged = useFn(() => {
		// The deleted row can stay a moment while the job runs, so move focus off it now: to the next row,
		// the row before it, or Back to files.
		const rows = Array.from(
			rootRef.current?.querySelectorAll<HTMLElement>(
				`[${"data-archive-row-id" satisfies keyof FilesSidebarArchiveRow_CustomAttributes}]`,
			) ?? [],
		);
		const deletedNodeIds: string[] = purgeRequest?.kind === "items" ? purgeRequest.nodes.map((node) => node._id) : [];
		const deletedIds = new Set<string>(deletedNodeIds);
		const index = rows.findIndex((row) => deletedIds.has(row.getAttribute("data-archive-row-id")!));
		// Let the dialog move focus once the sidebar is no longer inert.
		purgeReturnFocusRef.current =
			index === -1 ? backButtonRef.current : (rows[index + 1] ?? rows[index - 1] ?? backButtonRef.current);
		setPurgeRequest(null);
		onDeleted(deletedNodeIds);
	});

	const handleLoadMoreClick = useFn(() => {
		if (entryStatus === "loading_more") return;
		setLoadMoreFromIds(new Set(rows.map((row) => row._id)));
		loadMoreEntries();
	});

	const handleKeyDown = useFn((event: KeyboardEvent<HTMLElement>) => {
		// Menus handle their own Escape first and mark it handled. They call
		// preventDefault on the native event, and React does not copy that to `event.defaultPrevented`
		// after it created the event, so read the native one. The dialog renders outside this element.
		if (
			event.key === "Escape" &&
			!event.nativeEvent.defaultPrevented &&
			event.currentTarget.contains(event.target as Node)
		) {
			event.preventDefault();
			onExit();
		}
	});

	// The same focus rules as Show more in the search list: once the page has loaded, focus its first
	// new row, unless the person has moved focus somewhere else meanwhile.
	useEffect(() => {
		if (
			loadMoreFromIds === null ||
			entryStatus === "loading_more" ||
			(entryStatus === "more" && rows.length <= loadMoreFromIds.size)
		) {
			return;
		}
		setLoadMoreFromIds(null);
		const activeElement = document.activeElement;
		if (entryStatus === "more" || (activeElement !== document.body && !rootRef.current?.contains(activeElement))) {
			return;
		}
		const firstNewRow = rows.find((row) => !loadMoreFromIds.has(row._id)) ?? rows.at(-1);
		if (firstNewRow) {
			rootRef.current
				?.querySelector<HTMLElement>(
					`[${"data-archive-row-id" satisfies keyof FilesSidebarArchiveRow_CustomAttributes}="${firstNewRow._id}"]`,
				)
				?.focus();
		}
	}, [rows, entryStatus, loadMoreFromIds]);

	const statusText = choosing
		? spaces.firstPage?.total === 0
			? "No spaces available."
			: null
		: header?.status === "folder_in_trash"
			? "This folder is in Trash. Restore it first."
			: header?.status === "not_found" || deleted.firstPage?.refused
				? "Permission denied"
				: entryRows.length === 0 && entryStatus === "done"
					? "Trash is empty."
					: null;

	return (
		<section
			ref={rootRef}
			aria-labelledby={titleId}
			className={"FilesSidebarArchive" satisfies FilesSidebarArchive_ClassNames}
			onKeyDown={handleKeyDown}
		>
			<div className={"FilesSidebarArchive-header" satisfies FilesSidebarArchive_ClassNames}>
				<div className={"FilesSidebarArchive-title-row" satisfies FilesSidebarArchive_ClassNames}>
					<MyButton ref={backButtonRef} type="button" variant="ghost" onClick={onExit}>
						<MyButtonIcon aria-hidden>
							<ArrowLeft />
						</MyButtonIcon>
						Back to files
					</MyButton>
					<h2 id={titleId} className={"FilesSidebarArchive-title" satisfies FilesSidebarArchive_ClassNames}>
						Trash
					</h2>
				</div>
				{choosing ? (
					<strong>Trash by space</strong>
				) : acrossFolders ? (
					<strong className={"FilesSidebarArchive-folder" satisfies FilesSidebarArchive_ClassNames}>
						{view === "all" ? "All deleted items" : deleted.firstPage?.spaceName}
					</strong>
				) : (
					header?.status === "ok" && (
						<div className={"FilesSidebarArchive-folder" satisfies FilesSidebarArchive_ClassNames}>
							<strong>{folder?.name ?? "Workspace"}</strong>
							<span>{folder?.path ?? "/"}</span>
						</div>
					)
				)}
				<div className={"FilesSidebarArchive-toolbar" satisfies FilesSidebarArchive_ClassNames}>
					{!choosing && (
						<MyButton variant="outline" onClick={() => setView("spaces")}>
							Trash by space
						</MyButton>
					)}
					{(view === "all" || (choosing && (folderId || spaces.firstPage?.general))) && (
						<MyButton variant="outline" onClick={() => setView("folder")}>
							Back to folder Trash
						</MyButton>
					)}
					{!choosing && !acrossFolders && (
						<>
							{up && (
								<MyButton variant="outline" onClick={() => onFolderChange(up === files_ROOT_ID ? null : up)}>
									Up
								</MyButton>
							)}
							{header?.status === "ok" && (
								<MyButton
									ref={emptyButtonRef}
									type="button"
									variant="outline_destructive"
									disabled={!canManageFolder || (entryStatus === "done" && entryRows.length === 0)}
									onClick={handleEmptyArchiveClick}
								>
									Empty Trash…
								</MyButton>
							)}
							{header?.isOwner && (
								<MyButton variant="outline" onClick={() => setView("all")}>
									All deleted items
								</MyButton>
							)}
						</>
					)}
				</div>
			</div>

			<div
				className={cn(
					"FilesSidebarArchive-content" satisfies FilesSidebarArchive_ClassNames,
					"app-scrollable" satisfies AppClassName,
				)}
				aria-busy={entryStatus === "loading" || undefined}
			>
				{/* aria-busy tells that the rows load, like the tree. */}
				{entryStatus === "loading" ? (
					<FilesSidebarArchiveSkeleton />
				) : statusText !== null ? (
					<p role="status" className={"FilesSidebarArchive-state" satisfies FilesSidebarArchive_ClassNames}>
						{statusText}
					</p>
				) : choosing ? (
					<ul className={"FilesSidebarArchive-list" satisfies FilesSidebarArchive_ClassNames}>
						{spaces.firstPage?.general && (
							<li>
								<MyButton
									className={"FilesSidebarArchive-space" satisfies FilesSidebarArchive_ClassNames}
									variant="ghost-highlightable"
									onClick={() => setView({ spaceId: null })}
								>
									General
								</MyButton>
							</li>
						)}
						{spaces.results.map((space) => (
							<li key={space._id}>
								<MyButton
									className={"FilesSidebarArchive-space" satisfies FilesSidebarArchive_ClassNames}
									{...({ "data-archive-row-id": space._id } satisfies FilesSidebarArchiveRow_CustomAttributes)}
									variant="ghost-highlightable"
									onClick={() => setView({ spaceId: space._id })}
								>
									{space.name}
									{space.archiveOperationId && " (in Trash)"}
								</MyButton>
							</li>
						))}
					</ul>
				) : (
					<ul className={"FilesSidebarArchive-list" satisfies FilesSidebarArchive_ClassNames}>
						{entryRows.map((row) => (
							<FilesSidebarArchiveRow
								key={row._id}
								row={row}
								isCurrent={row._id === selectedNodeId}
								canManageFolder={canManageFolder}
								onOpen={onOpen}
								onRestore={onRestore}
								onDelete={handleDelete}
							/>
						))}
					</ul>
				)}
				{entryStatus === "more" || entryStatus === "loading_more" ? (
					<MyButton
						type="button"
						variant="ghost"
						className={"FilesSidebarArchive-more" satisfies FilesSidebarArchive_ClassNames}
						// `aria-disabled`, not `disabled`, so focus stays on Show more while its page loads.
						aria-busy={entryStatus === "loading_more"}
						aria-disabled={entryStatus === "loading_more"}
						onClick={handleLoadMoreClick}
					>
						Show more
					</MyButton>
				) : null}
			</div>

			<FilesPurgeModal
				request={purgeRequest}
				returnFocusRef={purgeReturnFocusRef}
				onClose={handlePurgeClose}
				onDeleted={handlePurged}
			/>
		</section>
	);
});
// #endregion root

// The folder filter, file view, browser view and header breadcrumb tests are in file-node-view.views.test.tsx,
// so the two files can run at the same time.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getFunctionName, type FunctionReturnType } from "convex/server";
import { toast } from "sonner";
import { encodeStateAsUpdate } from "yjs";
import { files_yjs_doc_create_from_text } from "../../../../shared/files-tiptap.ts";
import { files_u8_to_array_buffer } from "../../../../shared/files.ts";
import { files_table_filter_matches, type files_table_Filter } from "../../../../shared/files-table.ts";
import {
	files_sort_compare,
	files_sort_key_of,
	files_sort_text_key,
	type files_sort_Sort,
} from "../../../../shared/files-sort.ts";

import type {
	FileEditor_Props,
	FileEditorPendingUpdatesFloating_Props,
	FileEditorPresenceSupplier_Props,
} from "../file-editor/file-editor.tsx";
import type { FileHtmlPreview } from "./file-html-preview.tsx";
import { FilesClipboardProvider } from "../files-clipboard.tsx";
import { AppActivitiesProvider } from "@/lib/app-activities-context.tsx";
import type { app_convex_Id, app_convex_api } from "@/lib/app-convex-client.ts";
import type { AppElementId } from "@/lib/dom-utils.ts";
import { files_PENDING_MOVE_ACCESS_NOTE, type files_VisibleEntry } from "@/lib/files.ts";
import type { useFilesSortedChildren } from "@/hooks/files-search-hooks.ts";
import { app_local_storage_get_value, app_local_storage_set_value } from "@/lib/storage.ts";

const {
	tenantContextMock,
	queryMock,
	querySetsMock,
	mutationMock,
	actionMock,
	queryPushListeners,
	editorRenderMock,
	editorMountMock,
	editorUnmountMock,
	pluginUnmountMock,
	loadMorePendingMock,
	sortedChildrenMock,
} = vi.hoisted(() => ({
	tenantContextMock: vi.fn(),
	queryMock: vi.fn(),
	querySetsMock: vi.fn<(id: string, queries: Record<string, { query: never; args: unknown }>) => void>(),
	mutationMock: vi.fn(),
	actionMock: vi.fn(),
	queryPushListeners: new Set<() => void>(),
	editorRenderMock: vi.fn<(props: FileEditor_Props) => void>(),
	editorMountMock: vi.fn(),
	editorUnmountMock: vi.fn(),
	pluginUnmountMock: vi.fn(),
	loadMorePendingMock: vi.fn(),
	sortedChildrenMock:
		vi.fn<(props: Parameters<typeof useFilesSortedChildren>[0]) => ReturnType<typeof useFilesSortedChildren>>(),
}));

// Most tests use the real hook. Filter state tests control its result and actions.
vi.mock("@/hooks/files-search-hooks.ts", async (importOriginal) => {
	const hooks = await importOriginal<typeof import("@/hooks/files-search-hooks.ts")>();
	const { useEffect, useState } = await import("react");
	return {
		...hooks,
		useFilesSortedChildren: (props: Parameters<typeof useFilesSortedChildren>[0]) => {
			const [, forceRender] = useState(0);
			useEffect(() => {
				const listener = () => forceRender((revision) => revision + 1);
				queryPushListeners.add(listener);
				return () => {
					queryPushListeners.delete(listener);
				};
			}, []);
			return sortedChildrenMock.getMockImplementation()
				? sortedChildrenMock(props)
				: hooks.useFilesSortedChildren(props);
		},
	};
});

// Push query changes into memoized children, as the live Convex subscriptions do.
// Keep the fixed pager results used by this component test.
vi.mock("@/hooks/files-paginated-query-hooks.ts", async () => {
	const { usePaginatedQuery } = await import("convex/react");
	return { useFilesPaginatedQuery: usePaginatedQuery };
});

// The cached hooks use the `convex/react` mock below.
vi.mock("@/hooks/convex-hooks.ts", async (importOriginal) => {
	const { useQueries, useQuery } = await import("convex/react");
	return {
		...(await importOriginal<typeof import("@/hooks/convex-hooks.ts")>()),
		useCachedQueries: useQueries,
		useCachedQuery: useQuery,
	};
});

vi.mock("convex/react", async () => {
	const { useEffect, useId, useMemo, useState } = await import("react");
	return {
		useConvex: () => ({
			query: (...args: unknown[]) => Promise.resolve(queryMock(...args)),
			mutation: mutationMock,
			action: actionMock,
		}),
		usePaginatedQuery: (query: never, args: unknown) => {
			const [, forceRender] = useState(0);
			useEffect(() => {
				const listener = () => forceRender((revision) => revision + 1);
				queryPushListeners.add(listener);
				return () => {
					queryPushListeners.delete(listener);
				};
			}, []);
			// A test can answer with its own page status. Otherwise every list uses `pendingListStatus`.
			const result = queryMock(query, args);
			const directoryView = args !== "skip" && (args as { stream?: string }).stream !== undefined ? null : undefined;
			return result !== undefined && !Array.isArray(result)
				? { ...result, directoryView, loadMore: loadMorePendingMock }
				: { results: result ?? [], status: pendingListStatus, directoryView, loadMore: loadMorePendingMock };
		},
		useQueries: (queries: Record<string, { query: never; args: unknown }>) => {
			querySetsMock(useId(), queries);
			const [revision, forceRender] = useState(0);
			useEffect(() => {
				const listener = () => forceRender((revision) => revision + 1);
				queryPushListeners.add(listener);
				return () => {
					queryPushListeners.delete(listener);
				};
			}, []);
			// Convex keeps the same result until the queries or a server answer change.
			return useMemo(
				() =>
					Object.fromEntries(
						Object.entries(queries).map(([key, request]) => [key, queryMock(request.query, request.args)]),
					),
				[queries, revision],
			);
		},
		useQuery: (...args: unknown[]) => {
			const [, forceRender] = useState(0);
			useEffect(() => {
				const listener = () => forceRender((revision) => revision + 1);
				queryPushListeners.add(listener);
				return () => {
					queryPushListeners.delete(listener);
				};
			}, []);
			return queryMock(...args);
		},
	};
});
vi.mock("@/lib/app-convex-client.ts", async () => {
	const { api } = await import("../../../../convex/_generated/api.js");
	return { app_convex_api: api, app_convex: { query: queryMock, mutation: mutationMock, action: actionMock } };
});
vi.mock("@/lib/app-tenant-context.tsx", () => ({
	AppTenantProvider: { useContext: () => tenantContextMock() },
}));
vi.mock("@/lib/files-tree-context.tsx", async () => {
	const { useQuery } = await import("convex/react");
	const { api } = await import("../../../../convex/_generated/api.js");
	return {
		// Serve every tree row at once. The store's paging has its own tests.
		FilesTreeProvider: {
			useFolders: (request: { pinnedNodeIds: string[] }) => {
				const membershipId = tenantContextMock().membershipId;
				// The query mock ignores these args and answers with every tree row as a plain array, not one folder page.
				const rows = useQuery(api.files_tree.list_tree_children, {
					membershipId,
					stream: "normal",
					parentId: "root",
					kind: "folder",
					restricted: false,
					paginationOpts: { numItems: 500, cursor: null },
				}) as unknown as Array<{ _id: string }> | undefined;
				// Like the store, add the pinned node and its ancestors. The file view pins at most one node.
				const pin = useQuery(
					api.files_tree.get_tree_ancestors,
					request.pinnedNodeIds[0] ? { membershipId, nodeId: request.pinnedNodeIds[0] } : "skip",
				);
				const pinRows = pin
					? [...pin.ancestors, pin.node].filter((row) => !rows?.some((item) => item._id === row._id))
					: [];
				return {
					rows: rows && [...rows, ...pinRows],
					statusByFolderId: new Map(),
					hoistedIds: new Set(),
					loadMore: () => {},
				};
			},
			// `useFolders` already serves every row.
			useLoadedNode: () => undefined,
			useIsOwner: () => isOwner,
		},
	};
});
vi.mock("@/components/app-auth.tsx", () => ({
	AppAuthProvider: { useAuthenticated: () => ({ userId: "user_1" }) },
}));
vi.mock("@/lib/files-move-intake.ts", () => ({
	files_move_intake_load: async () => null,
	files_move_intake_save: vi.fn(),
	files_move_intake_read_page: vi.fn(),
	files_move_intake_update: vi.fn(),
	files_move_intake_delete: vi.fn(),
}));
vi.mock("@/components/app-hotkeys.tsx", () => ({ AppHotkeysProvider: { useHotkey: () => {} } }));
vi.mock("@/lib/activities.ts", () => ({ useFileNodeActivities: () => [] }));
vi.mock("sonner", () => ({
	toast: { info: vi.fn(), error: vi.fn(), success: vi.fn(), loading: vi.fn(), dismiss: vi.fn(), warning: vi.fn() },
}));

// Monaco and the preview frame have separate tests. A local draft makes remounts visible here.
vi.mock("../file-editor/file-editor.tsx", async () => {
	const { useEffect, useImperativeHandle, useState } = await import("react");
	const { createPortal } = await import("react-dom");
	return {
		FileEditor: function FileEditor(props: FileEditor_Props) {
			editorRenderMock(props);
			const [text, setText] = useState("saved HTML");
			useEffect(() => {
				editorMountMock();
				return () => editorUnmountMock();
			}, []);
			useImperativeHandle(props.ref, () => ({
				getMode: () => props.editorMode,
				getPreviewSnapshot: () =>
					props.target
						? {
								text,
								sourceKind: "editor_draft",
								isDirty: text !== "saved HTML",
								membershipId: tenantContextMock().membershipId,
								target: props.target,
								rootKind: props.rootKind,
								yjsLastSequenceId: null,
								pendingUpdate: null,
							}
						: null,
			}));
			return (
				<div data-testid="editor" data-active={props.isActive} data-mode={props.editorMode}>
					<textarea aria-label="Code draft" value={text} onChange={(event) => setText(event.target.value)} />
					{createPortal(<button>Save draft</button>, props.toolbarPortalHost)}
				</div>
			);
		},
		FileEditorPresenceSupplier: (props: FileEditorPresenceSupplier_Props) =>
			props.children({ presenceStore: null, onlineUsers: [] }),
		FileEditorPendingUpdatesFloating: (props: FileEditorPendingUpdatesFloating_Props) => (
			<>
				{props.showReviewButton ? <button onClick={props.onReviewChanges}>Review changes</button> : null}
				{props.showLoadMore ? (
					<button disabled={props.isLoadingMore} onClick={props.onLoadMore}>
						Load more reviews
					</button>
				) : null}
			</>
		),
	};
});
vi.mock("./file-html-preview.tsx", () => ({
	FileHtmlPreview: (props: ComponentProps<typeof FileHtmlPreview>) => (
		<div data-testid="html-preview">{props.getEditorSnapshot()?.text}</div>
	),
}));
vi.mock("@/components/plugins-ui-frame.tsx", async () => {
	const { useEffect } = await import("react");
	return {
		PluginsUiFrame: (props: { pluginName: string }) => {
			useEffect(() => () => pluginUnmountMock(), []);
			return <div data-testid="plugin-frame" data-plugin={props.pluginName} />;
		},
	};
});

// These sibling surfaces own their own subscriptions and browser integrations.
vi.mock("../files-sidebar.tsx", () => ({ FilesSidebar: () => null }));
vi.mock("../file-editor/file-editor-sidebar/file-editor-sidebar.tsx", () => ({ FileEditorSidebar: () => null }));
vi.mock("../file-editor/file-editor-presence.tsx", () => ({ FileEditorPresence: () => null }));
vi.mock("../files-sidebar-toggle.tsx", () => ({ FilesSidebarToggle: () => null }));
vi.mock("../files-share-modal.tsx", () => ({ FilesShareModal: () => null }));
vi.mock("../files-properties-modal.tsx", () => ({ FilesPropertiesModal: () => null }));
vi.mock("@/components/main-app-header-billing-indicator.tsx", () => ({ MainAppHeaderBillingIndicator: () => null }));
vi.mock("@/components/main-app-sidebar-toggle.tsx", () => ({ MainAppSidebarToggle: () => null }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	Link: (props: { children?: ReactNode; "aria-label"?: string }) => (
		<a href="#" aria-label={props["aria-label"]}>
			{props.children}
		</a>
	),
}));
vi.mock("@/components/my-link.tsx", () => ({
	// Expose the link's search params, so a test can tell a saved crumb from a pending one. The
	// previous search holds a table filter and typed text, so a test can see a link drop them.
	MyLink: (props: {
		children?: ReactNode;
		"aria-label"?: string;
		search?: Record<string, unknown> | ((prev: Record<string, unknown>) => Record<string, unknown>);
	}) => {
		const search =
			typeof props.search === "function" ? props.search({ filter: "file.name:a*", view_q: "typed" }) : props.search;
		return (
			<a
				href="#"
				aria-label={props["aria-label"]}
				data-node-id={search?.nodeId as string | undefined}
				data-pending-node-id={search?.pendingNodeId as string | undefined}
				data-filter={search?.filter as string | undefined}
				data-view-q={search?.view_q as string | undefined}
			>
				{props.children}
			</a>
		);
	},
	MyLinkIcon: (props: { children?: ReactNode }) => <span>{props.children}</span>,
}));

import { FileNodeView, type FileNodeView_Props, type FileNodeView_SearchParams } from "./file-node-view.tsx";
import { FileEditorSidebarPending } from "../file-editor/file-editor-sidebar/file-editor-sidebar-pending.tsx";

const NODE = {
	_id: "node_html",
	_creationTime: 1,
	updatedAt: 1,
	parentId: "root",
	name: "page.html",
	path: "/page.html",
	kind: "file",
	contentType: "text/html",
	contentByteSize: null as number | null,
	assetId: "asset_1",
	textKind: "plain_text" as string | null,
	collaborationEnabled: false,
	yjsSnapshotId: null,
	yjsLastSequenceId: null,
	archiveOperationId: null as string | null,
	restrictedScopeNodeId: null,
	canWrite: true,
	writeBlockedReason: null,
	readOnly: false,
};
const PLUGIN = {
	pluginName: "file-viewer",
	pluginVersionId: "plugin_version_1",
	installationCreatedAt: 1,
	fileViews: [
		{ id: "file", title: "File viewer", contentTypes: ["text/html", "application/json"], entry: "index.html" },
	],
};

const PRIVATE_ENTRY = {
	kind: "private",
	node: {
		_id: "private_1" as app_convex_Id<"files_pending_nodes">,
		_creationTime: 1,
		organizationId: "organization_1" as app_convex_Id<"organizations">,
		workspaceId: "workspace_1" as app_convex_Id<"organizations_workspaces">,
		userId: "user_1" as app_convex_Id<"users">,
		kind: "file",
		name: "draft.html",
		parent: { kind: "root" },
		structuralRevision: 1,
		creationGeneration: 1,
		state: "active",
		closedAt: null,
	},
	pendingUpdate: {
		_id: "pending_private" as app_convex_Id<"files_pending_updates">,
		_creationTime: 1,
		organizationId: "organization_1" as app_convex_Id<"organizations">,
		workspaceId: "workspace_1" as app_convex_Id<"organizations_workspaces">,
		userId: "user_1" as app_convex_Id<"users">,
		size: 0,
		updatedAt: 1,
		expiresAt: 1,
		target: { kind: "private", id: "private_1" as app_convex_Id<"files_pending_nodes"> },
		revision: 3,
		createIntent: {
			kind: "text",
			contentType: "text/html;charset=utf-8",
			textKind: "plain_text",
			collaborationEnabled: true,
		},
		content: {
			base: { kind: "new" },
			baseStateId: "private_base" as app_convex_Id<"files_pending_update_yjs_states">,
			stagedStateId: "private_staged" as app_convex_Id<"files_pending_update_yjs_states">,
			unstagedStateId: "private_unstaged" as app_convex_Id<"files_pending_update_yjs_states">,
		},
	},
	path: "/draft.html",
} as Extract<files_VisibleEntry, { kind: "private" }>;

let node = NODE;
/** `locked`: the node query answers null and the access query says the node is locked. */
let nodeQueryStatus: "loading" | "ready" | "missing" | "locked";
let treeNodes: (typeof NODE)[] | undefined;
// Rows in folders the view has not loaded. They show only through a pinned node's ancestors.
let unloadedTreeNodes: (typeof NODE)[];
let plugins: (typeof PLUGIN)[] | undefined;
let pendingUpdates: unknown[];
type PendingViewFixture =
	| { kind: "restricted"; target: { kind: string; id: string }; pendingUpdateId: string; revision: number }
	| {
			kind: "entry";
			readiness: "ready" | "preparing";
			entry: {
				pendingUpdate: { _id: string; target: { kind: string; id: string }; revision: number; content?: unknown };
			};
	  };
let savedPendingUpdate: unknown;
let pendingListStatus: "CanLoadMore" | "LoadingMore" | "Exhausted";

/**
 * A page of folder keys: the keys that start with the request's prefix, without case.
 */
function test_folder_keys(fields: string[], args: unknown) {
	// Like the server for a member, the restricted twin is empty.
	if (args === "skip" || (args as { restricted: boolean }).restricted) return [];
	const prefix = (args as { prefix: string }).prefix.toLowerCase();
	return fields.filter((field) => field.toLowerCase().startsWith(prefix));
}
// Children this member cannot open. The restricted twin gives them as locked rows.
let lockedRows: (typeof NODE)[];
// What `has_drafts_in_folder` answers.
let hasDrafts: boolean;
// The caller's permissions in `workspace_1`, from `organizations_directory.list`.
let workspacePermissions: "all" | string[];
// What `FilesTreeProvider.useIsOwner` answers.
let isOwner: boolean | null;
let folderSort: unknown;
let privateView:
	| {
			entry: NonNullable<
				FunctionReturnType<typeof app_convex_api.files_pending_target.get_file_pending_target>
			>["entry"];
			readiness: "ready" | "preparing";
			canEdit: boolean;
			canAccept: boolean;
			canAcceptWithParents: boolean;
			requiredParents: Array<{
				target: { kind: "private"; id: app_convex_Id<"files_pending_nodes"> };
				path: string;
				pendingUpdateId: app_convex_Id<"files_pending_updates">;
				reviewedRevision: number;
				hasPendingMove: boolean;
			}>;
			savedParentId: app_convex_Id<"files_nodes"> | null;
			recovery?: { savedParentId: app_convex_Id<"files_nodes">; expiresAt: number };
			copyDestination?: { folderPath: string; personal: boolean; replacement: boolean };
	  }
	| null
	| undefined;
let pendingChildren: unknown[];
let header: HTMLDivElement;
let appHoistingContainer: HTMLDivElement;
let browserSession: unknown;
let anagraphic: unknown;

function pushQueryChanges() {
	act(() => queryPushListeners.forEach((listener) => listener()));
}

beforeEach(() => {
	node = NODE;
	nodeQueryStatus = "ready";
	treeNodes = undefined;
	unloadedTreeNodes = [];
	plugins = undefined;
	pendingUpdates = [];
	savedPendingUpdate = undefined;
	pendingListStatus = "Exhausted";
	loadMorePendingMock.mockReset();
	sortedChildrenMock.mockReset();
	privateView = {
		entry: PRIVATE_ENTRY,
		readiness: "ready",
		canEdit: true,
		canAccept: true,
		canAcceptWithParents: true,
		requiredParents: [],
		savedParentId: null,
	};
	pendingChildren = [];
	lockedRows = [];
	hasDrafts = false;
	workspacePermissions = "all";
	isOwner = true;
	folderSort = { sort: [{ field: "name", direction: "asc" }], canSave: true };
	browserSession = null;
	anagraphic = null;
	tenantContextMock.mockReturnValue({
		membershipId: "membership_1",
		organizationId: "organization_1",
		workspaceId: "workspace_1",
		organizationName: "team",
		workspaceName: "home",
	});
	queryMock.mockReset();
	querySetsMock.mockClear();
	queryMock.mockImplementation((reference: never, args: unknown) => {
		if (args === "skip") return undefined;
		switch (getFunctionName(reference)) {
			case "files_tree:get_workspace_move_view":
				return { cohortId: null, view: null, generation: 0, searchGeneration: 0 };
			case "files_tree:list_tree_children":
				return treeNodes ?? [node];
			case "files_tree:get_tree_ancestors": {
				const nodes = [...(treeNodes ?? [node]), ...unloadedTreeNodes];
				const chain: (typeof NODE)[] = [];
				let row = nodes.find((item) => item._id === (args as { nodeId: string }).nodeId);
				while (row) {
					chain.unshift(row);
					const parentId = row.parentId;
					row = nodes.find((item) => item._id === parentId);
				}
				return chain.length === 0 ? null : { node: chain.at(-1), ancestors: chain.slice(0, -1) };
			}
			case "files_tree:get_folder_readme": {
				const { folderId } = args as { folderId: string };
				return (
					(treeNodes ?? [node]).find(
						(item) =>
							item.parentId === folderId &&
							item.kind === "file" &&
							item.archiveOperationId === null &&
							item.name.toLowerCase() === "readme.md",
					) ?? null
				);
			}
			case "files_tree:get_file_node_for_membership":
				return nodeQueryStatus === "loading"
					? undefined
					: nodeQueryStatus === "missing" || nodeQueryStatus === "locked"
						? null
						: node;
			case "files_tree:get_file_node_access_for_membership":
				return nodeQueryStatus === "locked" ? "locked" : "missing";
			// Tests write owner views. The list returns only the stored fields of each row, and each row
			// loads its view with `get_file_pending_target`.
			case "files_pending_list:list_files_pending_updates":
				return (pendingUpdates as PendingViewFixture[]).map((view, index) => ({
					...(view.kind === "restricted"
						? {
								target: view.target,
								pendingUpdateId: view.pendingUpdateId,
								revision: view.revision,
								hasReadyContent: false,
							}
						: {
								target: view.entry.pendingUpdate.target,
								pendingUpdateId: view.entry.pendingUpdate._id,
								revision: view.entry.pendingUpdate.revision,
								hasReadyContent: view.readiness === "ready" && view.entry.pendingUpdate.content !== undefined,
							}),
					updatedAt: pendingUpdates.length - index,
					listRowCreationTime: index,
					listRowId: `pending_row_${index}`,
				}));
			case "files_pending_list:list_files_pending_sources":
				return pendingUpdates.length > 0
					? [{ listKey: "own", lastUpdatedAt: 1, keyCreationTime: 1, keyId: "own_key" }]
					: [];
			// The tests have no Trash requests.
			case "files_trash_requests_list:list_sources":
			case "files_trash_requests_list:list_requests":
				return [];
			case "files_pending_list:get_files_pending_updates_summary":
				return { count: pendingUpdates.length, truncated: false };
			case "files_pending_updates:get_pending_move_occupant":
				return null;
			case "files_pending_target:get_file_pending_update": {
				if (savedPendingUpdate !== undefined) return savedPendingUpdate;
				const target = (args as { target: { kind: string; id: string } }).target;
				const views = pendingUpdates as Array<{
					kind: string;
					entry: { pendingUpdate: { target: { kind: string; id: string } } };
				}>;
				return (
					views.find(
						(view) =>
							view.kind === "entry" &&
							view.entry.pendingUpdate.target.kind === target.kind &&
							view.entry.pendingUpdate.target.id === target.id,
					)?.entry.pendingUpdate ?? null
				);
			}
			case "files_pending_target:get_file_pending_target": {
				// A Pending row's view, or else the open draft's view.
				const target = (args as { target: { kind: string; id: string } }).target;
				const view = (pendingUpdates as PendingViewFixture[]).find((view) => {
					const viewTarget = view.kind === "restricted" ? view.target : view.entry.pendingUpdate.target;
					return viewTarget.kind === target.kind && viewTarget.id === target.id;
				});
				return view ? (view.kind === "restricted" ? null : view) : privateView;
			}
			case "files_visible:get_path":
				return node.path;
			case "files_folder_sorts:get_folder_sort":
				return folderSort;
			case "files_tree:list_tree_children_sorted":
			case "files_tree:list_tree_children_shared": {
				// Serve a whole segment at once. The hook's paging has its own tests. The tree rows are open, and
				// `lockedRows` come on the twin. This member has no share streams.
				const { parentId, kind, segment, sort, filter, restricted, principalIndex, stream } = args as {
					parentId: string;
					kind: string;
					segment: string;
					sort: files_sort_Sort;
					filter: files_table_Filter | null;
					restricted?: boolean;
					principalIndex?: number;
					stream: "normal" | "cohort";
				};
				if (stream === "cohort") return [];
				const source = principalIndex !== undefined ? [] : restricted ? lockedRows : (treeNodes ?? []);
				return segment === "missing"
					? []
					: source
							.filter((item) => item.parentId === parentId && item.kind === kind && item.archiveOperationId === null)
							.filter((item) => {
								if (filter === null) return true;
								const dot = item.name.lastIndexOf(".");
								return files_table_filter_matches({
									filter,
									facts: {
										name: item.name,
										createdAt: item._creationTime,
										updatedAt: item.updatedAt,
										extension:
											item.kind === "file" && dot > 0 && dot < item.name.length - 1
												? item.name.slice(dot + 1).toLowerCase()
												: null,
										contentByteSize: item.kind === "file" ? item.contentByteSize : null,
									},
									scalar: "Open",
								});
							})
							.map((item) => ({
								...item,
								...(restricted ? { locked: true } : {}),
								sortKey: files_sort_key_of({
									sort,
									facts: {
										kind: item.kind === "folder" ? "folder" : "file",
										name: item.name,
										createdAt: item._creationTime,
										updatedAt: item.updatedAt,
										extension: item.name.includes(".") ? item.name.split(".").at(-1)!.toLowerCase() : null,
										contentByteSize: item.contentByteSize,
									},
									// Like the server, a locked row has no custom-field value in its key.
									metadataParts: new Map(restricted ? [] : [["metadata.status", files_sort_text_key("Open")]]),
								}),
							}))
							.sort((a, b) => files_sort_compare({ a: a.sortKey, b: b.sortKey, sort }));
			}
			case "files_metadata:list_search_fields":
				return [{ fieldPath: "metadata.status", valueKinds: ["string"] }];
			case "files_metadata:list_folder_fields":
				return test_folder_keys(["metadata.status"], args);
			case "files_metadata:get_field_values": {
				const { fields } = args as { fields: string[] };
				return {
					values: fields.map((field) => ({
						field,
						value: field === "metadata.status" ? "Open" : null,
						isPreview: false,
					})),
					afterField: fields.at(-1),
					isDone: true,
				};
			}
			case "files_visible:list_private_folder_children":
				return pendingChildren;
			case "files_tree:has_drafts_in_folder":
				return hasDrafts;
			case "organizations_directory:list":
				return { workspaceIdsPermissionsDict: { workspace_1: workspacePermissions } };
			case "files_transfer_status:list_current":
				return [];
			case "files_transfer_status:get":
			case "files_pending_update_runs:get":
				return null;
			case "users_anagraphics:get_anagraphic":
				return anagraphic;
			case "plugins_ui_installed:list_file_views":
				return plugins;
			case "files_node_asset:get_asset_by_file_node_id":
				return null;
			case "files_browser:current_browser_session": {
				const { mode } = args as { mode: "file" | "web" };
				return browserSession && (browserSession as { mode: "file" | "web" }).mode === mode ? browserSession : null;
			}
			default:
				return true;
		}
	});
	mutationMock.mockReset();
	mutationMock.mockResolvedValue({ _yay: { runId: "clipboard_run" } });
	actionMock.mockReset();
	actionMock.mockResolvedValue({ _yay: { target: { kind: "saved", id: NODE._id }, newSequence: null } });
	editorMountMock.mockClear();
	editorRenderMock.mockClear();
	editorUnmountMock.mockClear();
	pluginUnmountMock.mockClear();
	vi.mocked(toast.info).mockClear();
	vi.mocked(toast.error).mockClear();
	vi.mocked(toast.success).mockClear();
	localStorage.clear();
	header = document.createElement("div");
	header.id = "app_main_header_content";
	document.body.append(header);
	// The folder explorer row menus render into this container through a React portal.
	appHoistingContainer = document.createElement("div");
	appHoistingContainer.id = "app_hoisting_container" satisfies AppElementId;
	document.body.append(appHoistingContainer);
});

afterEach(() => {
	cleanup();
	header.remove();
	appHoistingContainer.remove();
});

function renderFileView(searchParams: FileNodeView_SearchParams = { nodeId: NODE._id }) {
	// Follow navigation like the router does, so views kept in the URL render after a pick. A
	// navigation during the first render is applied right after that render.
	let rerender: ((ui: ReactNode) => void) | undefined;
	let firstRenderSearch: FileNodeView_SearchParams | undefined;
	let currentSearch = searchParams;
	// Every navigation except the `replace` writes that keep the same node and query and only put the
	// shown view into the URL. Tests that check "this action did not navigate" read this one.
	const otherNavigations = vi.fn();
	const onNavigateSearch = vi.fn((search: FileNodeView_SearchParams, options?: { replace?: boolean }) => {
		const isViewWrite =
			options?.replace === true &&
			search.nodeId === currentSearch.nodeId &&
			search.pendingNodeId === currentSearch.pendingNodeId &&
			search.q === currentSearch.q;
		if (!isViewWrite) otherNavigations(search, options);
		currentSearch = search;
		if (rerender) rerender(<FileNodeView searchParams={search} onNavigateSearch={onNavigateSearch} />);
		else firstRenderSearch = search;
	});
	const result = render(<FileNodeView searchParams={searchParams} onNavigateSearch={onNavigateSearch} />, {
		wrapper: ({ children }) => (
			<AppActivitiesProvider key={tenantContextMock().membershipId} membershipId={tenantContextMock().membershipId}>
				<FilesClipboardProvider
					key={tenantContextMock().membershipId}
					userId={"user_1" as app_convex_Id<"users">}
					membershipId={tenantContextMock().membershipId}
				>
					{children}
				</FilesClipboardProvider>
			</AppActivitiesProvider>
		),
	});
	rerender = result.rerender;
	if (firstRenderSearch) {
		result.rerender(<FileNodeView searchParams={firstRenderSearch} onNavigateSearch={onNavigateSearch} />);
	}
	return {
		...result,
		// Track the URL a test sets by hand too, so a later view write is compared with it.
		rerender: (ui: ReactElement<FileNodeView_Props>) => {
			currentSearch = ui.props.searchParams;
			result.rerender(ui);
		},
		onNavigateSearch,
		otherNavigations,
	};
}

async function openViewPicker() {
	fireEvent.click(await screen.findByRole("combobox", { name: /^View: / }));
	return await screen.findByRole<HTMLInputElement>("combobox", { name: "Search views" });
}

async function selectView(name: string) {
	await openViewPicker();
	fireEvent.click(await screen.findByRole("option", { name }));
	await waitFor(() => expect(screen.queryByRole("combobox", { name: "Search views" })).toBeNull());
}

describe("FileNodeView node loading", () => {
	test.each([null, "archive_1"])(
		"keeps a loaded file draft when its query answers (archive: %s)",
		async (archiveOperationId) => {
			node = { ...NODE, archiveOperationId };
			treeNodes = [node];
			nodeQueryStatus = "loading";
			renderFileView();
			const editor = await screen.findByRole("textbox", { name: "Code draft" });
			fireEvent.change(editor, { target: { value: "Local draft" } });
			expect(
				queryMock.mock.calls.some(
					([reference, args]) =>
						getFunctionName(reference) === "files_tree:get_file_node_for_membership" &&
						args.membershipId === "membership_1" &&
						args.fileNodeId === NODE._id,
				),
			).toBe(true);

			node = { ...node };
			nodeQueryStatus = "ready";
			pushQueryChanges();
			expect(screen.getByRole("textbox", { name: "Code draft" })).toBe(editor);
			expect(editor).toHaveProperty("value", "Local draft");
			expect(editorMountMock).toHaveBeenCalledTimes(1);
			expect(editorUnmountMock).not.toHaveBeenCalled();
		},
	);

	test("opens a loaded folder before its query answers", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", kind: "folder" };
		nodeQueryStatus = "loading";
		renderFileView({ nodeId: node._id });
		expect(await screen.findByRole("heading", { name: "No README.md" })).toBeTruthy();
		expect(
			within(screen.getByRole("group", { name: "Create files and folders" })).getByRole("button", { name: "New file" }),
		).toBeTruthy();
	});

	test("keeps a loaded folder README draft when the folder query answers", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, _id: "readme_1", parentId: node._id, name: "README.md" }];
		nodeQueryStatus = "loading";
		renderFileView({ nodeId: node._id });
		const editor = await screen.findByRole("textbox", { name: "Code draft" });
		fireEvent.change(editor, { target: { value: "README draft" } });

		node = { ...node };
		nodeQueryStatus = "ready";
		pushQueryChanges();
		expect(screen.getByRole("textbox", { name: "Code draft" })).toBe(editor);
		expect(editor).toHaveProperty("value", "README draft");
		expect(editorMountMock).toHaveBeenCalledTimes(1);
		expect(editorUnmountMock).not.toHaveBeenCalled();
	});

	test("uses the query's current shape and write access over an older tree node", async () => {
		treeNodes = [NODE];
		nodeQueryStatus = "loading";
		renderFileView();
		expect(await screen.findByRole("combobox", { name: "View: Code" })).toBeTruthy();

		node = { ...NODE, textKind: "rich_text", contentType: "text/markdown", canWrite: false };
		nodeQueryStatus = "ready";
		pushQueryChanges();
		expect(await screen.findByRole("combobox", { name: "View: Rich text" })).toBeTruthy();
		expect(screen.getByText("You don't have permission to edit this file.")).toBeTruthy();
	});

	test("removes a loaded file and returns Home when its query returns null", async () => {
		treeNodes = [NODE];
		nodeQueryStatus = "loading";
		const { onNavigateSearch } = renderFileView();
		await screen.findByRole("textbox", { name: "Code draft" });

		nodeQueryStatus = "missing";
		pushQueryChanges();
		await waitFor(() => expect(screen.queryByRole("textbox", { name: "Code draft" })).toBeNull());
		expect(editorUnmountMock).toHaveBeenCalledTimes(1);
		expect(onNavigateSearch).toHaveBeenCalledWith({ nodeId: "root", view: undefined, q: undefined });
	});

	test("a locked node shows the access screen and stays", async () => {
		treeNodes = [];
		nodeQueryStatus = "locked";
		const { onNavigateSearch } = renderFileView();

		expect(await screen.findByRole("heading", { name: "You don't have access to this item" })).toBeTruthy();
		expect(screen.queryByTestId("editor")).toBeNull();
		expect(onNavigateSearch).not.toHaveBeenCalled();

		fireEvent.click(screen.getByRole("button", { name: "Go to files home" }));
		expect(onNavigateSearch).toHaveBeenCalledWith({ nodeId: "root", view: undefined, q: undefined });
	});

	test.each(["ready", "missing"] as const)("waits for an absent tree node's query to become %s", async (status) => {
		treeNodes = [];
		nodeQueryStatus = "loading";
		const { onNavigateSearch, otherNavigations } = renderFileView();
		expect(await screen.findByText("Loading...")).toBeTruthy();
		expect(screen.queryByTestId("editor")).toBeNull();
		expect(onNavigateSearch).not.toHaveBeenCalled();

		nodeQueryStatus = status;
		pushQueryChanges();
		if (status === "ready") {
			expect(await screen.findByRole("textbox", { name: "Code draft" })).toBeTruthy();
			expect(otherNavigations).not.toHaveBeenCalled();
		} else {
			expect(screen.queryByTestId("editor")).toBeNull();
			expect(onNavigateSearch).toHaveBeenCalledWith({ nodeId: "root", view: undefined, q: undefined });
		}
	});

	test.each([true, false])("switching nodes never keeps the previous draft (next node loaded: %s)", async (loaded) => {
		const nextNode = { ...NODE, _id: "node_next", name: "next.html" };
		treeNodes = loaded ? [NODE, nextNode] : [NODE];
		nodeQueryStatus = "loading";
		const { rerender, onNavigateSearch, otherNavigations } = renderFileView();
		const editor = await screen.findByRole("textbox", { name: "Code draft" });
		fireEvent.change(editor, { target: { value: "First file draft" } });

		rerender(<FileNodeView searchParams={{ nodeId: nextNode._id }} onNavigateSearch={onNavigateSearch} />);
		if (!loaded) {
			expect(screen.queryByRole("textbox", { name: "Code draft" })).toBeNull();
			expect(screen.getByText("Loading...")).toBeTruthy();
			treeNodes = [NODE, nextNode];
			pushQueryChanges();
		}
		const nextEditor = await screen.findByRole("textbox", { name: "Code draft" });
		expect(nextEditor).not.toBe(editor);
		expect(nextEditor).toHaveProperty("value", "saved HTML");
		expect(editorRenderMock.mock.calls.at(-1)![0].target).toEqual({ kind: "saved", id: nextNode._id });
		expect(otherNavigations).not.toHaveBeenCalled();
	});

	test("opens Home while the selected-node query is skipped", async () => {
		treeNodes = [];
		const { onNavigateSearch } = renderFileView({ nodeId: "root" });
		expect(await screen.findByRole("heading", { name: "No README.md" })).toBeTruthy();
		expect(onNavigateSearch).not.toHaveBeenCalled();
	});
});

describe("FileEditorSidebarPending review focus", () => {
	test("shows replacement sharing rules even when the source is hidden", () => {
		pendingUpdates = [
			{
				...privateView,
				kind: "entry",
				entry: {
					kind: "saved",
					node: NODE,
					path: NODE.path,
					pendingUpdate: {
						...PRIVATE_ENTRY.pendingUpdate,
						target: { kind: "saved", id: NODE._id },
						createIntent: undefined,
						content: undefined,
						pendingReplacement: { assetId: "replacement", baseAssetId: "base", contentType: "image/png", size: 3 },
					},
				},
				copyDestination: { personal: false, replacement: true, folderPath: "/" },
			},
		];
		render(
			<AppActivitiesProvider membershipId={tenantContextMock().membershipId}>
				<FileEditorSidebarPending />
			</AppActivitiesProvider>,
		);
		expect(screen.getByText("This replaces content and keeps the destination file's sharing rules.")).toBeTruthy();
		expect(screen.queryByText("New copies use this folder's sharing rules. Source sharing is not copied.")).toBeNull();
		expect(screen.getByText("The destination organization owner can read saved copies.")).toBeTruthy();
	});

	test.each([true, false])("shows current Copy destination rules with no source path (personal %s)", (personal) => {
		pendingUpdates = [
			{
				...privateView,
				kind: "entry",
				copyDestination: { personal, replacement: false, folderPath: "/restricted/output" },
			},
		];
		render(
			<AppActivitiesProvider membershipId={tenantContextMock().membershipId}>
				<FileEditorSidebarPending />
			</AppActivitiesProvider>,
		);
		expect(screen.getByText("Destination: team/home · /restricted/output")).toBeTruthy();
		expect(screen.getByText("New copies use this folder's sharing rules. Source sharing is not copied.")).toBeTruthy();
		expect(
			screen.getByText(
				personal
					? "Saved copies here are private to you."
					: "The destination organization owner can read saved copies.",
			),
		).toBeTruthy();
		expect(mutationMock).not.toHaveBeenCalled();
	});

	test.each(["text", "folder", "stored"] as const)("shows recovery before opening a %s row", (kind) => {
		pendingUpdates = [
			{
				...privateView,
				kind: "entry",
				canAccept: false,
				canAcceptWithParents: false,
				recovery: { savedParentId: NODE._id, expiresAt: 2_000_000_000_000 },
				entry:
					kind === "text"
						? PRIVATE_ENTRY
						: {
								...PRIVATE_ENTRY,
								node: { ...PRIVATE_ENTRY.node, kind: kind === "folder" ? "folder" : "file" },
								pendingUpdate: {
									...PRIVATE_ENTRY.pendingUpdate,
									content: undefined,
									createIntent:
										kind === "folder"
											? { kind: "folder" }
											: {
													kind: "stored",
													contentType: "application/octet-stream",
													size: 4,
													assetId: "asset_private",
												},
								},
							},
			},
		];
		render(
			<AppActivitiesProvider membershipId={tenantContextMock().membershipId}>
				<FileEditorSidebarPending />
			</AppActivitiesProvider>,
		);
		expect(screen.getByText(/This draft's folder is in Trash/)).toBeTruthy();
		expect(screen.getByText(/Unsaved draft expires/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Accept all shown pending changes" }).matches(":disabled")).toBe(true);
		expect(mutationMock).not.toHaveBeenCalled();
	});

	test.each([
		{ kind: "text", action: "Accept changes to /draft.html" },
		{ kind: "text", action: "Discard changes to /draft.html" },
		{ kind: "folder", action: "Accept changes to /draft.html" },
		{ kind: "folder", action: "Discard changes to /draft.html" },
		{ kind: "text", action: "Accept all shown pending changes" },
		{ kind: "text", action: "Discard all shown pending changes" },
		{ kind: "restricted", action: "Discard unavailable draft" },
	])("keeps focus through delayed $action ($kind)", async ({ kind, action }) => {
		pendingUpdates = [
			kind === "restricted"
				? {
						kind: "restricted",
						target: PRIVATE_ENTRY.pendingUpdate.target,
						pendingUpdateId: "pending_private",
						revision: 3,
					}
				: {
						...privateView,
						kind: "entry",
						entry:
							kind === "folder"
								? {
										...PRIVATE_ENTRY,
										node: { ...PRIVATE_ENTRY.node, kind: "folder" },
										pendingUpdate: {
											...PRIVATE_ENTRY.pendingUpdate,
											content: undefined,
											createIntent: { kind: "folder" },
										},
									}
								: PRIVATE_ENTRY,
					},
		];
		const started = Promise.withResolvers<{ _yay: { runId: string } }>();
		mutationMock.mockImplementation((reference) =>
			getFunctionName(reference) === "files_pending_update_runs:start"
				? started.promise
				: Promise.resolve({ _yay: null }),
		);
		let completed = false;
		const previousQuery = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference, args) => {
			if (getFunctionName(reference) === "files_pending_update_runs:get")
				return {
					run: { kind: action.startsWith("Accept") ? "accept" : "discard", step: "applying" },
					activity: { status: completed ? "succeeded" : "running", finishedAt: completed ? 2 : undefined },
					controls: { canStop: false },
				};
			if (getFunctionName(reference) === "files_pending_update_runs:list_items") return { page: [], isDone: true };
			return previousQuery(reference, args);
		});
		render(
			<AppActivitiesProvider membershipId={tenantContextMock().membershipId}>
				<FileEditorSidebarPending />
			</AppActivitiesProvider>,
		);
		const opener = screen.getByRole("button", { name: action });
		opener.focus();
		fireEvent.click(opener);

		// The start reply has not arrived. Busy buttons must keep focus, so a keyboard user keeps their place.
		expect(opener.matches(":disabled")).toBe(false);
		expect(opener.getAttribute("aria-disabled")).toBe("true");
		expect(document.activeElement).toBe(opener);
		fireEvent.click(opener);
		expect(mutationMock).toHaveBeenCalledTimes(1);
		await act(async () => started.resolve({ _yay: { runId: "review_1" } }));
		expect(screen.queryByRole("dialog"), "the job shows a toast, not a dialog").toBeNull();

		pendingUpdates = [];
		completed = true;
		pushQueryChanges();
		await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("Pending changes"));
	});
});

describe("FileNodeView private targets", () => {
	test("shows Copy disclosure in the saved detail view too", async () => {
		privateView = {
			...privateView!,
			entry: {
				kind: "saved",
				node: {
					...NODE,
					_id: NODE._id as app_convex_Id<"files_nodes">,
					organizationId: PRIVATE_ENTRY.node.organizationId,
					workspaceId: PRIVATE_ENTRY.node.workspaceId,
					createdBy: PRIVATE_ENTRY.node.userId,
					updatedBy: PRIVATE_ENTRY.node.userId,
					parentId: "root",
					kind: "file",
					sortName: NODE.name,
					assetId: NODE.assetId as app_convex_Id<"files_r2_assets">,
					pendingContentVersion: 1,
					contentByteSize: null,
					isRestrictedScopeRoot: false,
					extendedScopeNodeId: null,
					textKind: "plain_text",
					treePath: `/${NODE._id}`,
					pathDepth: 1,
					lowercaseExtension: "html",
					statsId: null,
					contentTooLargeByteSize: null,
					contentShapeMismatchAt: null,
					contentYjsStateTooLargeByteSize: null,
				},
				path: NODE.path,
				pendingUpdate: null,
			},
			copyDestination: { personal: false, replacement: true, folderPath: "/" },
		};
		renderFileView({ nodeId: NODE._id });
		expect(
			await screen.findByText("This replaces content and keeps the destination file's sharing rules."),
		).toBeTruthy();
		expect(screen.getByText("Destination: team/home · /")).toBeTruthy();
	});

	test("shows Copy disclosure in the detail view without changing Save", async () => {
		privateView = { ...privateView!, copyDestination: { personal: true, replacement: false, folderPath: "/" } };
		renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id });
		expect(await screen.findByText("Saved copies here are private to you.")).toBeTruthy();
		expect(screen.getByText("Destination: team/home · /")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Save draft" })).toBeTruthy();
		expect(mutationMock).not.toHaveBeenCalled();
	});

	test.each([false, true])("recovery reads both branches and rechecks access (revoked %s)", async (revoked) => {
		privateView = {
			...privateView!,
			canEdit: false,
			canAccept: false,
			canAcceptWithParents: false,
			recovery: { savedParentId: NODE._id as app_convex_Id<"files_nodes">, expiresAt: 2_000_000_000_000 },
		};
		const previousQuery = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference, args) => {
			if (getFunctionName(reference) === "files_pending_updates:get_file_pending_update_state_page") {
				const text = args.stateId === "private_staged" ? "Accepted draft text" : "Proposed draft text";
				const doc = files_yjs_doc_create_from_text({ rootKind: "plain_text", text });
				if ("_nay" in doc) throw new Error(doc._nay.message);
				const bytes = files_u8_to_array_buffer(encodeStateAsUpdate(doc));
				doc.destroy();
				return { bytes, pageCount: 1, totalBytes: bytes.byteLength, digest: "test" };
			}
			if (getFunctionName(reference) === "files_pending_target:get_file_pending_update")
				return revoked ? null : PRIVATE_ENTRY.pendingUpdate;
			return previousQuery(reference, args);
		});
		renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id });
		if (revoked) {
			expect(await screen.findByRole("alert")).toHaveProperty(
				"textContent",
				"This draft changed or access ended. Reopen it to try again.",
			);
			expect(screen.queryByRole("textbox", { name: "Accepted text" })).toBeNull();
		} else {
			expect(await screen.findByRole("textbox", { name: "Accepted text" })).toHaveProperty(
				"value",
				"Accepted draft text",
			);
			expect(screen.getByRole("textbox", { name: "Proposed text" })).toHaveProperty("value", "Proposed draft text");
			expect(screen.getByRole("textbox", { name: "Proposed text" })).toHaveProperty("readOnly", true);
			expect(screen.getByRole("button", { name: "Copy accepted text" })).toBeTruthy();
			expect(screen.getByRole("button", { name: "Copy proposed text" })).toBeTruthy();
		}
		expect(mutationMock).not.toHaveBeenCalled();
		expect(actionMock).not.toHaveBeenCalled();
	});

	test("archived-parent recovery never mounts an editor or enables Save", async () => {
		privateView = {
			...privateView!,
			canEdit: false,
			canAccept: false,
			canAcceptWithParents: false,
			recovery: { savedParentId: NODE._id as app_convex_Id<"files_nodes">, expiresAt: 2_000_000_000_000 },
		};
		renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id });
		expect(
			await screen.findByText(
				"This draft's folder is in Trash. You can copy or download your draft. Restore the folder before saving here.",
			),
		).toBeTruthy();
		expect(screen.getByText(/Unsaved draft expires/)).toBeTruthy();
		expect(screen.getByRole("link", { name: "Open folder in Trash" }).getAttribute("data-node-id")).toBe(NODE._id);
		expect(screen.getByText("Restore the folder from Trash before saving this draft.")).toBeTruthy();
		expect(screen.queryByText("You don't have permission to save this draft here.")).toBeNull();
		expect(screen.queryByTestId("editor")).toBeNull();
		expect(screen.queryByTestId("html-preview")).toBeNull();
		expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();
		expect(mutationMock).not.toHaveBeenCalled();
		expect(actionMock).not.toHaveBeenCalled();
		privateView = null;
		pushQueryChanges();
		expect(await screen.findByText(/This draft is no longer available/)).toBeTruthy();
		expect(screen.queryByText(/Unsaved draft expires/)).toBeNull();
	});

	test("opens only the owner target and keeps the local draft through Preview", async () => {
		const { onNavigateSearch } = renderFileView({
			pendingNodeId: PRIVATE_ENTRY.node._id,
			nodeId: NODE._id,
			q: "draft",
		});
		const editor = await screen.findByRole("textbox", { name: "Code draft" });
		expect(screen.getByText("Added file")).toBeTruthy();
		expect(editorRenderMock.mock.calls.at(-1)![0]).toMatchObject({
			target: PRIVATE_ENTRY.pendingUpdate.target,
			privateCanEdit: true,
			pendingUpdateId: "pending_private",
			nonCollaborative: true,
		});
		expect(
			queryMock.mock.calls.filter(
				([reference, args]) =>
					args !== "skip" &&
					[
						"files_tree:get_file_node_for_membership",
						"files_yjs_load:get_file_last_yjs_sequence",
						"files_node_asset:get_asset_by_file_node_id",
					].includes(getFunctionName(reference)),
			),
		).toEqual([]);
		fireEvent.change(editor, { target: { value: "<p>Private local draft</p>" } });
		await selectView("Preview");
		expect(await screen.findByTestId("html-preview")).toHaveProperty("textContent", "<p>Private local draft</p>");
		expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();
		await selectView("Code");
		expect(onNavigateSearch.mock.calls.at(-1)?.[0]).toEqual({
			pendingNodeId: PRIVATE_ENTRY.node._id,
			fileView: "code",
			q: "draft",
		});
		expect(await screen.findByRole("textbox", { name: "Code draft" })).toBe(editor);
		expect(editorMountMock).toHaveBeenCalledOnce();
	});

	test.each([false, true])("the first Save moves to the saved target and keeps Review: %s", async (keepReview) => {
		const { onNavigateSearch, otherNavigations, rerender } = renderFileView({
			pendingNodeId: PRIVATE_ENTRY.node._id,
			view: "diff_editor",
			q: "draft",
		});
		const editor = await screen.findByRole("textbox", { name: "Code draft" });
		fireEvent.change(editor, { target: { value: "Private edits" } });
		const onTargetChange = editorRenderMock.mock.calls.at(-1)![0].onTargetChange;
		// Publication can close the owner query before its action returns.
		privateView = null;
		pushQueryChanges();
		act(() => onTargetChange?.({ kind: "saved", id: NODE._id as app_convex_Id<"files_nodes"> }, { keepReview }));
		const searchParams = { nodeId: NODE._id, view: keepReview ? ("diff_editor" as const) : undefined, q: "draft" };
		expect(otherNavigations).toHaveBeenLastCalledWith(searchParams, { replace: true });
		rerender(<FileNodeView searchParams={searchParams} onNavigateSearch={onNavigateSearch} />);
		expect(await screen.findByRole("textbox", { name: "Code draft" })).not.toBe(editor);
		expect(editorRenderMock.mock.calls.at(-1)![0].target).toEqual({ kind: "saved", id: NODE._id });
	});

	test("a completed Save does not leave a different file opened during the request", async () => {
		const { onNavigateSearch, otherNavigations, rerender } = renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id });
		await screen.findByRole("textbox", { name: "Code draft" });
		const onTargetChange = editorRenderMock.mock.calls.at(-1)![0].onTargetChange;
		rerender(<FileNodeView searchParams={{ nodeId: NODE._id }} onNavigateSearch={onNavigateSearch} />);
		const editor = await screen.findByRole("textbox", { name: "Code draft" });
		act(() => onTargetChange?.({ kind: "saved", id: "published_1" as app_convex_Id<"files_nodes"> }));
		expect(otherNavigations).not.toHaveBeenCalled();
		expect(screen.getByRole("textbox", { name: "Code draft" })).toBe(editor);
	});

	test("a new owner draft generation starts with a new editor", async () => {
		renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id });
		const editor = await screen.findByRole("textbox", { name: "Code draft" });
		fireEvent.change(editor, { target: { value: "Old generation draft" } });
		privateView = {
			...privateView!,
			entry: { ...PRIVATE_ENTRY, node: { ...PRIVATE_ENTRY.node, creationGeneration: 2 } },
		};
		pushQueryChanges();
		const nextEditor = await screen.findByRole("textbox", { name: "Code draft" });
		expect(nextEditor).not.toBe(editor);
		expect(nextEditor).toHaveProperty("value", "saved HTML");
	});

	test("preparation keeps Save disabled and still permits owner Discard", async () => {
		privateView = {
			...privateView!,
			readiness: "preparing",
			canAccept: false,
			canAcceptWithParents: false,
			entry: {
				...PRIVATE_ENTRY,
				pendingUpdate: {
					...PRIVATE_ENTRY.pendingUpdate,
					createIntent: undefined,
					content: undefined,
					preparation: {
						transferItemId: "transfer_item" as app_convex_Id<"files_transfer_items">,
						creationGeneration: 1,
					},
				},
			},
		};
		const { onNavigateSearch } = renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id });
		expect(await screen.findByText("Preparing this file…")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Save" }).matches(":disabled")).toBe(true);
		expect(screen.queryByTestId("editor")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Discard" }));
		await waitFor(() => expect(mutationMock).toHaveBeenCalledTimes(2));
		expect(onNavigateSearch).not.toHaveBeenCalled();
		expect(getFunctionName(mutationMock.mock.calls[0]![0])).toBe("files_pending_update_runs:start");
		expect(mutationMock.mock.calls[0]![1]).toEqual({
			membershipId: "membership_1",
			requestId: expect.any(String),
			kind: "discard",
			expectedItemCount: 1,
			items: [{ pendingUpdateId: "pending_private", reviewedRevision: 3, selectedContentStateId: null }],
		});
		expect(getFunctionName(mutationMock.mock.calls[1]![0])).toBe("files_pending_update_runs:seal");
	});

	test("write loss keeps the draft readable and read loss removes it", async () => {
		privateView = { ...privateView!, canEdit: false, canAccept: false, canAcceptWithParents: false };
		const { otherNavigations } = renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id });
		await screen.findByRole("textbox", { name: "Code draft" });
		expect(editorRenderMock.mock.calls.at(-1)![0].privateCanEdit).toBe(false);
		expect(screen.getByRole("button", { name: "Discard" }).matches(":disabled")).toBe(false);
		privateView = null;
		pushQueryChanges();
		expect(await screen.findByText(/This draft is no longer available/)).toBeTruthy();
		expect(screen.queryByTestId("editor")).toBeNull();
		expect(otherNavigations).not.toHaveBeenCalled();
	});

	test("opens private and saved children through their own target kinds", async () => {
		privateView = {
			...privateView!,
			entry: {
				...PRIVATE_ENTRY,
				node: { ...PRIVATE_ENTRY.node, kind: "folder", name: "Draft folder" },
				pendingUpdate: {
					...PRIVATE_ENTRY.pendingUpdate,
					content: undefined,
					createIntent: { kind: "folder" },
				},
			},
		};
		pendingChildren = [
			{
				target: { kind: "private", id: PRIVATE_ENTRY.node._id },
				name: PRIVATE_ENTRY.node.name,
				kind: "file",
				preparing: true,
			},
			{
				target: { kind: "saved", id: NODE._id },
				name: NODE.name,
				kind: "file",
				preparing: false,
			},
		];
		const { otherNavigations } = renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id });
		expect(await screen.findByText("Added folder")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "draft.html" }));
		expect(otherNavigations).toHaveBeenLastCalledWith(
			{ pendingNodeId: PRIVATE_ENTRY.node._id, view: undefined, q: undefined },
			undefined,
		);
		fireEvent.click(screen.getByRole("button", { name: "page.html" }));
		expect(otherNavigations).toHaveBeenLastCalledWith({ nodeId: NODE._id, view: undefined, q: undefined }, undefined);
	});

	test("a draft folder with an empty page and more pages says so and loads 50 more", async () => {
		privateView = {
			...privateView!,
			entry: {
				...PRIVATE_ENTRY,
				node: { ...PRIVATE_ENTRY.node, kind: "folder", name: "Draft folder" },
				pendingUpdate: {
					...PRIVATE_ENTRY.pendingUpdate,
					content: undefined,
					createIntent: { kind: "folder" },
				},
			},
		};
		const query = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference: never, args: unknown) =>
			getFunctionName(reference) === "files_visible:list_private_folder_children"
				? { results: [], status: "CanLoadMore" }
				: query(reference, args),
		);
		renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id });

		// The server leaves out rows the user cannot read, so the first page can be empty.
		expect(await screen.findByText("No items on the loaded pages. Show more to keep looking.")).toBeTruthy();
		expect(queryMock).toHaveBeenCalledWith(expect.anything(), {
			membershipId: "membership_1",
			folderId: PRIVATE_ENTRY.node._id,
			savedStream: { kind: "normal", generation: 0 },
		});
		fireEvent.click(screen.getByRole("button", { name: "Show more" }));
		expect(loadMorePendingMock).toHaveBeenCalledWith(50);
	});

	test("the media preview signs only the captured private asset", async () => {
		privateView = {
			...privateView!,
			entry: {
				...PRIVATE_ENTRY,
				node: { ...PRIVATE_ENTRY.node, name: "image.png" },
				pendingUpdate: {
					...PRIVATE_ENTRY.pendingUpdate,
					content: undefined,
					createIntent: {
						kind: "stored",
						contentType: "image/png",
						size: 18,
						assetId: "private_asset" as app_convex_Id<"files_r2_assets">,
					},
				},
			},
		};
		actionMock.mockResolvedValue({ _yay: { url: "https://assets.test/private.png" } });

		renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id });

		// An image draft shows its picture straight away. There is no Preview button to press first.
		expect(await screen.findByRole("img", { name: "image.png" })).toHaveProperty(
			"src",
			"https://assets.test/private.png",
		);

		expect(getFunctionName(actionMock.mock.calls[0]![0])).toBe(
			"files_pending_updates:create_private_pending_download_url",
		);
		expect(actionMock.mock.calls[0]![1]).toEqual({
			membershipId: "membership_1",
			target: PRIVATE_ENTRY.pendingUpdate.target,
			pendingUpdateId: "pending_private",
			reviewedRevision: 3,
			creationGeneration: 1,
		});
	});

	// This draft sits in a folder that is itself still a proposal, so it cannot be saved on its own.
	// Save creates the folder too, in one run, and each item carries the revision the user reviewed.
	test.each([false, true])("saves through Activity with required parents=%s", async (withParents) => {
		privateView = {
			...privateView!,
			canAccept: !withParents,
			requiredParents: withParents
				? [
						{
							target: { kind: "private", id: "parent_1" as app_convex_Id<"files_pending_nodes"> },
							path: "/captures",
							pendingUpdateId: "pending_parent" as app_convex_Id<"files_pending_updates">,
							reviewedRevision: 8,
							hasPendingMove: false,
						},
					]
				: [],
			entry: {
				...PRIVATE_ENTRY,
				pendingUpdate: {
					...PRIVATE_ENTRY.pendingUpdate,
					content: undefined,
					createIntent: {
						kind: "stored",
						contentType: "image/png",
						size: 18,
						assetId: "private_asset" as app_convex_Id<"files_r2_assets">,
					},
				},
			},
		};
		actionMock.mockResolvedValue({ _yay: { url: "https://assets.test/private.png" } });

		renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id });

		// The extra folder is named in the UI first, so Save never creates something the user did not see.
		if (withParents) expect(await screen.findByText("Save also creates: /captures")).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mutationMock).toHaveBeenCalledTimes(2));

		expect(mutationMock.mock.calls[0]![1]).toEqual({
			membershipId: "membership_1",
			requestId: expect.any(String),
			kind: "accept",
			expectedItemCount: withParents ? 2 : 1,
			items: [
				...(withParents
					? [{ pendingUpdateId: "pending_parent", reviewedRevision: 8, selectedContentStateId: null }]
					: []),
				{ pendingUpdateId: "pending_private", reviewedRevision: 3, selectedContentStateId: null },
			],
		});
		expect(
			actionMock.mock.calls.some(
				([reference]) => getFunctionName(reference) === "files_pending_updates:save_file_pending_update",
			),
		).toBe(false);
	});

	// Pending is closed here, so this bar is the only place that says what Save approves.
	test.each([
		{ name: "a stored draft that replaces a saved file", intent: "stored", ownMove: true, parentMove: null },
		{ name: "a folder draft that replaces a saved folder", intent: "folder", ownMove: true, parentMove: null },
		{ name: "a text draft in Code", intent: "plain_text_editor", ownMove: true, parentMove: null },
		{ name: "a text draft in Rich text", intent: "rich_text_editor", ownMove: true, parentMove: null },
		{ name: "a text draft in Review", intent: "diff_editor", ownMove: true, parentMove: null },
		{ name: "a hidden parent that replaces a saved folder", intent: "stored", ownMove: false, parentMove: true },
		{ name: "a hidden parent that only creates a folder", intent: "stored", ownMove: false, parentMove: false },
		{ name: "a plain new draft", intent: "plain_text_editor", ownMove: false, parentMove: null },
	] as const)("$name shows the move note before Save: $ownMove or $parentMove", async (testCase) => {
		const shows = testCase.ownMove || testCase.parentMove === true;
		const isText = testCase.intent.endsWith("_editor");
		privateView = {
			...privateView!,
			canAccept: testCase.parentMove === null,
			requiredParents:
				testCase.parentMove === null
					? []
					: [
							{
								target: { kind: "private", id: "parent_1" as app_convex_Id<"files_pending_nodes"> },
								path: "/captures",
								pendingUpdateId: "pending_parent" as app_convex_Id<"files_pending_updates">,
								reviewedRevision: 8,
								hasPendingMove: testCase.parentMove,
							},
						],
			entry: {
				...PRIVATE_ENTRY,
				pendingUpdate: {
					...PRIVATE_ENTRY.pendingUpdate,
					...(isText
						? testCase.intent === "rich_text_editor"
							? {
									createIntent: {
										kind: "text",
										contentType: "text/markdown;charset=utf-8",
										textKind: "rich_text",
										collaborationEnabled: true,
									},
								}
							: {}
						: {
								content: undefined,
								createIntent:
									testCase.intent === "folder"
										? { kind: "folder" }
										: {
												kind: "stored",
												contentType: "image/png",
												size: 18,
												assetId: "private_asset" as app_convex_Id<"files_r2_assets">,
											},
							}),
					...(testCase.ownMove
						? {
								pendingMove: {
									destParent: { kind: "saved", id: "folder_1" as app_convex_Id<"files_nodes"> },
									destName: "draft",
									fromPath: "/draft",
									replacesTarget: { kind: "saved", id: "saved_1" as app_convex_Id<"files_nodes"> },
								},
							}
						: {}),
				},
			},
		};
		actionMock.mockResolvedValue({ _yay: { url: "https://assets.test/private.png" } });

		renderFileView({
			pendingNodeId: PRIVATE_ENTRY.node._id,
			...(testCase.intent === "folder" || testCase.intent === "stored" ? {} : { view: testCase.intent }),
		});

		await screen.findByRole("button", { name: "Discard" });
		expect(screen.queryAllByText(files_PENDING_MOVE_ACCESS_NOTE)).toHaveLength(shows ? 1 : 0);
		if (isText) return;

		// The note was on screen first. Save then sends the revisions the user saw.
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mutationMock).toHaveBeenCalledTimes(2));
		expect(mutationMock.mock.calls[0]![1]).toMatchObject({
			items: [
				...(testCase.parentMove === null ? [] : [{ pendingUpdateId: "pending_parent", reviewedRevision: 8 }]),
				{ pendingUpdateId: "pending_private", reviewedRevision: 3 },
			],
		});
	});

	test("shows a toast while Save runs, and its failure keeps the draft", async () => {
		privateView = {
			...privateView!,
			entry: {
				...PRIVATE_ENTRY,
				pendingUpdate: {
					...PRIVATE_ENTRY.pendingUpdate,
					content: undefined,
					createIntent: {
						kind: "stored",
						contentType: "application/pdf",
						size: 18,
						assetId: "asset_pdf" as app_convex_Id<"files_r2_assets">,
					},
				},
			},
		};
		let failed = false;
		const previousQuery = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference, args) => {
			if (getFunctionName(reference) === "files_pending_update_runs:get")
				return {
					run: { kind: "accept", step: "running" },
					activity: {
						status: failed ? "failed" : "running",
						finishedAt: failed ? 2 : undefined,
						errorMessage: failed ? "The draft changed. Review it again." : undefined,
						progress: { total: 1, completed: 0, skipped: 0, failed: failed ? 1 : 0, blocked: 0, canceled: 0 },
					},
					controls: { canStop: false },
				};
			if (getFunctionName(reference) === "files_pending_update_runs:list_items") return { page: [], isDone: true };
			return previousQuery(reference, args);
		});
		renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id });
		fireEvent.click(await screen.findByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(toast.loading).toHaveBeenCalledWith("Saving 1 change…", expect.objectContaining({ id: "clipboard_run" })),
		);
		expect(screen.queryByRole("dialog")).toBeNull();
		failed = true;
		pushQueryChanges();
		await waitFor(() =>
			expect(toast.error).toHaveBeenCalledWith(
				"Could not save 1 change: The draft changed. Review it again.",
				expect.objectContaining({ id: "clipboard_run" }),
			),
		);
		expect(privateView?.entry.pendingUpdate?._id).toBe("pending_private");
	});

	test("restores focus when a focused private action disappears", async () => {
		renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id });
		const discard = await screen.findByRole("button", { name: "Discard" });
		discard.focus();

		// Somebody else saved or discarded this draft, so the focused button unmounts. Keyboard focus must
		// land on the file content instead of falling back to the page body.
		privateView = null;
		pushQueryChanges();

		await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("File content"));
		expect(screen.getByText("This draft is no longer available.")).toBeTruthy();
	});

	test("shows a saved image without a file viewer plugin", async () => {
		node = {
			...NODE,
			name: "capture.png",
			path: "/capture.png",
			contentType: "image/png",
			textKind: null,
			collaborationEnabled: false,
			yjsSnapshotId: null,
			yjsLastSequenceId: null,
		};
		// No plugin can open this file. The view must still show the picture itself.
		plugins = [];

		const query = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference: never, args: unknown) =>
			getFunctionName(reference) === "files_node_asset:get_asset_by_file_node_id"
				? { r2Key: "capture.png", size: 18 }
				: query(reference, args),
		);
		actionMock.mockResolvedValue({ _yay: { url: "https://assets.test/saved.png" } });

		renderFileView();

		expect(await screen.findByRole("img", { name: "capture.png" })).toHaveProperty(
			"src",
			"https://assets.test/saved.png",
		);
		expect(getFunctionName(actionMock.mock.calls[0]![0])).toBe("r2:create_signed_download_url");
		expect(screen.queryByTestId("plugin-frame")).toBeNull();
	});

	// A chat link still points at the private draft, but that draft was saved in the meantime. Files
	// answers with the saved node, and the route swaps to it without adding a history entry.
	test("follows a published private link to the authorized saved target", async () => {
		privateView = {
			...privateView!,
			entry: { kind: "saved", node: NODE, pendingUpdate: null, path: NODE.path } as unknown as files_VisibleEntry,
		};
		const { onNavigateSearch } = renderFileView({ pendingNodeId: PRIVATE_ENTRY.node._id, q: "capture" });
		await waitFor(() =>
			expect(onNavigateSearch).toHaveBeenCalledWith(
				{ nodeId: NODE._id, q: "capture", view: undefined },
				{ replace: true },
			),
		);
	});

	test("restores a tagged private selection and never falls back to saved lookup", async () => {
		app_local_storage_set_value("app_state::files_last_open_target::scope::membership_1", {
			kind: "private",
			id: "missing_private",
		});
		const { onNavigateSearch, rerender } = renderFileView({ q: "draft" });
		expect(onNavigateSearch).toHaveBeenCalledWith({ pendingNodeId: "missing_private", q: "draft" }, { replace: true });
		privateView = null;
		rerender(
			<FileNodeView
				searchParams={{ pendingNodeId: "missing_private", q: "draft" }}
				onNavigateSearch={onNavigateSearch}
			/>,
		);
		expect(await screen.findByText(/This draft is no longer available/)).toBeTruthy();
		expect(
			queryMock.mock.calls.some(
				([reference, args]) =>
					getFunctionName(reference) === "files_tree:get_file_node_for_membership" && args !== "skip",
			),
		).toBe(false);
	});
});

describe("FileNodeView folder clipboard", () => {
	test("shows the first page at once, merges locked rows in order, and loads the next page by itself", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		const children = ["a.html", "b.html", "c.html", "d.html", "e.html", "f.html"].map((name) => ({
			...NODE,
			_id: name,
			name,
			path: `/Docs/${name}`,
			parentId: node._id,
		}));
		treeNodes = [node, ...children];
		// Children this member cannot open. Their stream is done after one page.
		lockedRows = ["bb.html", "z.html"].map((name) => ({
			...NODE,
			_id: name,
			name,
			path: `/Docs/${name}`,
			parentId: node._id,
		}));
		let secondPageReady = false;
		const query = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference: never, args: { kind?: string; restricted?: boolean; stream?: string }) => {
			if (
				getFunctionName(reference) !== "files_tree:list_tree_children_sorted" ||
				args.kind !== "file" ||
				args.stream === "cohort" ||
				args.restricted
			) {
				return query(reference, args);
			}
			const page = children.map((child) => ({
				...child,
				sortKey: {
					parts: [[files_sort_text_key(child.name), child.name]],
					nameKey: [files_sort_text_key(child.name), child.name],
				},
			}));
			return secondPageReady
				? { results: page, status: "Exhausted" }
				: { results: page.slice(0, 3), status: "CanLoadMore" };
		});
		renderFileView({ nodeId: node._id });

		// The first page shows at once. A locked row shows where it sorts once the loaded rows reach it.
		expect(await screen.findByRole("link", { name: "Open c.html" })).toBeTruthy();
		expect(screen.getAllByRole("link", { name: /^Open / }).map((link) => link.getAttribute("aria-label"))).toEqual([
			"Open a.html",
			"Open b.html",
			"Open bb.html, you don't have access",
			"Open c.html",
		]);
		// The table wants a full page of rows, so it asks for the next page without a click.
		expect(loadMorePendingMock).toHaveBeenCalledWith(100);

		secondPageReady = true;
		pushQueryChanges();
		expect(await screen.findByRole("link", { name: "Open d.html" })).toBeTruthy();
		expect(screen.queryByRole("link", { name: "Open z.html, you don't have access" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: /Show more/ }));
		expect(screen.getAllByRole("link", { name: /^Open / }).map((link) => link.getAttribute("aria-label"))).toEqual([
			"Open a.html",
			"Open b.html",
			"Open bb.html, you don't have access",
			"Open c.html",
			"Open d.html",
			"Open e.html",
			"Open f.html",
			"Open z.html, you don't have access",
		]);
		expect(screen.queryByRole("button", { name: /Show more/ })).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: /Show less/ }));
		expect(screen.getByRole("link", { name: "Open d.html" })).toBeTruthy();
		expect(screen.queryByRole("link", { name: "Open e.html" })).toBeNull();
	});

	test("shows an archived folder's state and disables Create a README.md", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", kind: "folder", archiveOperationId: "qa-archive" };
		treeNodes = [node];
		renderFileView({ nodeId: node._id });
		expect(await screen.findByText("This folder is in Trash. Restore it before adding items.")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Create a README.md" }).matches(":disabled")).toBe(true);
	});

	test("copies a row and pastes into a folder from its menu", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", kind: "folder" };
		const child = { ...NODE, parentId: node._id };
		const target = { ...node, _id: "folder_2", name: "Target", parentId: node._id };
		treeNodes = [node, child, target];
		renderFileView({ nodeId: node._id });
		fireEvent.click(await screen.findByRole("button", { name: "More actions for page.html" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Copy$/ }));
		await waitFor(() => expect(screen.queryByRole("menuitem", { name: /^Copy$/ })).toBeNull());
		fireEvent.click(screen.getByRole("button", { name: "More actions for Target" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Paste$/ }));
		expect(getFunctionName(mutationMock.mock.calls[0]![0])).toBe("files_transfer:accept_input");
		expect(mutationMock.mock.calls[0]![1]).toMatchObject({
			kind: "copy",
			sourceIds: [child._id],
			targetParentId: target._id,
		});
		// A one-source paste opens no dialog. The paste would open it right after the start call.
		await act(async () => {
			await mutationMock.mock.results[0]!.value;
		});
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(screen.queryByRole("button", { name: "Paste files" })).toBeNull();
	});

	test("marks a cut row ready to move", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, parentId: node._id }];
		renderFileView({ nodeId: node._id });
		fireEvent.click(await screen.findByRole("button", { name: "More actions for page.html" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Cut$/ }));
		expect(screen.getByRole("row", { name: "page.html, ready to move" })).toBeTruthy();
		expect(screen.getByRole("link", { name: "Open page.html, ready to move" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Clear file clipboard" })).toBeNull();
		expect(mutationMock).not.toHaveBeenCalled();
	});
});

describe("FileNodeView folder draft hint", () => {
	test("points to the Pending tab only while the user's drafts change this folder", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, parentId: node._id }];
		renderFileView({ nodeId: node._id });
		expect(await screen.findByRole("link", { name: "Open page.html" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Open Pending changes" })).toBeNull();

		hasDrafts = true;
		pushQueryChanges();
		expect(
			screen.getByText("Your drafts add, move or remove items in this folder. Review them in the Pending changes tab."),
		).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Open Pending changes" }));
		expect(app_local_storage_get_value("app_state::files_last_tab")).toBe(
			"app_file_editor_sidebar_tabs_pending" satisfies AppElementId,
		);
	});
});

describe("FileNodeView folder sort", () => {
	test("keeps a saved sort applying while its first page is pending", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, parentId: node._id }];
		const sort: files_sort_Sort = [{ field: "updated", direction: "desc" }];
		folderSort = { sort, canSave: false };
		const query = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference, args) =>
			getFunctionName(reference) === "files_tree:list_tree_children_sorted"
				? { results: [], status: "LoadingFirstPage" }
				: query(reference, args),
		);
		expect(sortedChildrenMock.getMockImplementation()).toBeUndefined();
		renderFileView({ nodeId: node._id });
		const table = await screen.findByRole("table", { name: "Folder contents" });
		await waitFor(() =>
			expect(
				queryMock.mock.calls.some(
					([reference, args]) =>
						getFunctionName(reference) === "files_tree:list_tree_children_sorted" &&
						args !== "skip" &&
						JSON.stringify(args.sort) === JSON.stringify(sort),
				),
			).toBe(true),
		);
		expect(table.getAttribute("aria-busy")).toBe("true");
		expect(table.querySelectorAll(".FileNodeViewFolderExplorer-skeleton-row")).toHaveLength(5);
		expect(table.closest(".FileNodeViewFolderExplorer")!.getAttribute("data-sort-state")).toBe("applying");
	});

	test("a column menu sort writes sort tokens to the URL and saves nothing", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, _id: "a.html", name: "a.html", path: "/Docs/a.html", parentId: node._id }];
		const { onNavigateSearch } = renderFileView({ nodeId: node._id });

		const table = await screen.findByRole("table", { name: "Folder contents" });
		expect(
			within(table)
				.getByRole("columnheader", { name: /^file\.name/ })
				.getAttribute("aria-sort"),
		).toBe("ascending");

		fireEvent.click(within(table).getByRole("button", { name: "Column options for file.updated" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Newest first" }));
		expect(
			within(table)
				.getByRole("columnheader", { name: /^file\.updated ↓/ })
				.getAttribute("aria-sort"),
		).toBe("descending");
		expect(
			within(table)
				.getByRole("columnheader", { name: /^file\.name/ })
				.getAttribute("aria-sort"),
		).toBeNull();
		expect(table.getAttribute("data-sort-fields")).toBe(JSON.stringify([{ field: "updated", direction: "desc" }]));
		expect(onNavigateSearch).toHaveBeenLastCalledWith(
			expect.objectContaining({ filter: "sort_by:file.updated:desc" }),
			expect.anything(),
		);
		expect(mutationMock).not.toHaveBeenCalled();
	});

	test("a writer saves the sort from the URL for everyone, and a failed save says so", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, _id: "a.html", name: "a.html", path: "/Docs/a.html", parentId: node._id }];
		folderSort = { sort: [{ field: "name", direction: "asc" }], canSave: true };
		mutationMock
			.mockResolvedValueOnce({ _yay: null })
			.mockResolvedValueOnce({ _nay: { message: "Permission denied" } });
		renderFileView({ nodeId: node._id, filter: "sort_by:file.updated:desc" });

		await screen.findByRole("table", { name: "Folder contents" });
		fireEvent.click(screen.getByRole("button", { name: "Save sort for everyone" }));
		await waitFor(() =>
			expect(mutationMock).toHaveBeenCalledWith(expect.anything(), {
				membershipId: "membership_1",
				folderId: node._id,
				sort: [{ field: "updated", direction: "desc" }],
			}),
		);
		await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Sort saved for everyone."));

		fireEvent.click(screen.getByRole("button", { name: "Save sort for everyone" }));
		await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The sort could not be saved. Try again."));
	});

	test("the Save sort button is hidden while the URL has no sort", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, _id: "a.html", name: "a.html", path: "/Docs/a.html", parentId: node._id }];
		folderSort = { sort: [{ field: "name", direction: "asc" }], canSave: true };
		renderFileView({ nodeId: node._id });

		await screen.findByRole("table", { name: "Folder contents" });
		expect(screen.queryByRole("button", { name: "Save sort for everyone" })).toBeNull();
	});

	test("the Save sort button is hidden while a filter is on", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, _id: "a.html", name: "a.html", path: "/Docs/a.html", parentId: node._id }];
		folderSort = { sort: [{ field: "name", direction: "asc" }], canSave: true };
		// The sort token names the filter's own field, so it is the order on screen, but only for the filter.
		renderFileView({ nodeId: node._id, filter: "file.name:a* sort_by:file.name:desc" });

		await screen.findByRole("table", { name: "Folder contents" });
		expect(screen.queryByRole("button", { name: "Save sort for everyone" })).toBeNull();
	});

	test("a reader sorts only their own view", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, _id: "a.html", name: "a.html", path: "/Docs/a.html", parentId: node._id }];
		folderSort = { sort: [{ field: "name", direction: "asc" }], canSave: false };
		renderFileView({ nodeId: node._id });

		const table = await screen.findByRole("table", { name: "Folder contents" });
		fireEvent.click(within(table).getByRole("button", { name: "Column options for file.name" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Z to A" }));
		expect(
			within(table)
				.getByRole("columnheader", { name: /^file\.name/ })
				.getAttribute("aria-sort"),
		).toBe("descending");
		expect(screen.queryByRole("button", { name: "Save sort for everyone" })).toBeNull();
		expect(mutationMock.mock.calls.length).toBe(0);
	});

	test("the column menu sorts by its field, starts a filter on its field, and hides the column", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, _id: "a.html", name: "a.html", path: "/Docs/a.html", parentId: node._id }];
		folderSort = { sort: [{ field: "name", direction: "asc" }], canSave: false };
		renderFileView({ nodeId: node._id });

		const table = await screen.findByRole("table", { name: "Folder contents" });
		// Sortable or not, every column header has one button: the column options.
		expect(
			within(table)
				.getAllByRole("columnheader")
				.filter((cell) => cell.getAttribute("data-column-field") !== "actions")
				.map((cell) =>
					within(cell)
						.getAllByRole("button")
						.map((button) => button.getAttribute("aria-label")),
				),
		).toEqual([
			["Column options for file.name"],
			["Column options for file.updated_by"],
			["Column options for file.updated"],
		]);
		fireEvent.click(within(table).getByRole("button", { name: "Column options for file.updated" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Newest first" }));
		expect(table.getAttribute("data-sort-fields")).toBe(JSON.stringify([{ field: "updated", direction: "desc" }]));

		fireEvent.click(within(table).getByRole("button", { name: "Column options for file.updated" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Filter by file.updated" }));
		expect(screen.getByRole("combobox", { name: "Filter and sort this folder" })).toHaveProperty(
			"value",
			"file.updated:",
		);

		fireEvent.click(within(table).getByRole("button", { name: "Column options for file.updated" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Hide column" }));
		expect(
			within(table)
				.getAllByRole("columnheader")
				.map((cell) => cell.getAttribute("data-column-field")),
		).toEqual(["name", "updated_by", "actions"]);
	});

	test("sorting does not add a hidden column, and a chosen Size column reads row facts", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		const file = {
			...NODE,
			_id: "a.html",
			name: "a.html",
			path: "/Docs/a.html",
			parentId: node._id,
			contentByteSize: 2048,
		};
		const folder = { ...NODE, _id: "sub", name: "Sub", path: "/Docs/Sub", kind: "folder", parentId: node._id };
		treeNodes = [node, file, folder];
		folderSort = { sort: [{ field: "size", direction: "desc" }], canSave: true };
		const query = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference: never, args: { kind?: string; segment?: string; stream?: string }) => {
			if (
				getFunctionName(reference) !== "files_tree:list_tree_children_sorted" ||
				args.segment !== "value" ||
				args.stream === "cohort"
			) {
				return query(reference, args);
			}
			return args.kind === "file"
				? [{ ...file, sortKey: { parts: [[2048, "a.html", "a.html"]], nameKey: ["a.html", "a.html"] } }]
				: [{ ...folder, sortKey: { parts: [null], nameKey: ["sub", "Sub"] } }];
		});
		renderFileView({ nodeId: node._id });

		const table = await screen.findByRole("table", { name: "Folder contents" });
		expect(within(table).queryByRole("columnheader", { name: /^file\.size/ })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Columns" }));
		fireEvent.click(await screen.findByRole("checkbox", { name: "file.size" }));
		fireEvent.click(screen.getByRole("button", { name: "Done" }));
		expect(
			within(table)
				.getByRole("columnheader", { name: /^file\.size/ })
				.getAttribute("aria-sort"),
		).toBe("descending");
		const [folderRow, fileRow] = within(table).getAllByRole("row").slice(1);
		expect(
			within(folderRow!)
				.getAllByRole("cell")
				.map((cell) => cell.textContent),
		).toContain("—");
		expect(
			within(fileRow!)
				.getAllByRole("cell")
				.map((cell) => cell.textContent),
		).toContain("2.0 KB");
	});

	test("shows a dash for a row in the missing segment, even when its key starts with text", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		const file = { ...NODE, _id: "a.html", name: "a.html", path: "/Docs/a.html", parentId: node._id };
		const folder = { ...NODE, _id: "sub", name: "Sub", path: "/Docs/Sub", kind: "folder", parentId: node._id };
		treeNodes = [node, file, folder];
		folderSort = { sort: [{ field: "extension", direction: "asc" }], canSave: true };
		const query = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference: never, args: { kind?: string; segment?: string; stream?: string }) => {
			if (getFunctionName(reference) !== "files_tree:list_tree_children_sorted" || args.stream === "cohort") {
				return query(reference, args);
			}
			// Folders have no file.extension, so they are all in the missing segment, keyed by name.
			if (args.kind === "folder") {
				return args.segment === "missing" ? [{ ...folder, sortKey: { parts: [null], nameKey: ["sub", "Sub"] } }] : [];
			}
			return args.segment === "value"
				? [{ ...file, sortKey: { parts: [["html", "a.html", "a.html"]], nameKey: ["a.html", "a.html"] } }]
				: [];
		});
		renderFileView({ nodeId: node._id });

		const table = await screen.findByRole("table", { name: "Folder contents" });
		fireEvent.click(screen.getByRole("button", { name: "Columns" }));
		fireEvent.click(await screen.findByRole("checkbox", { name: "file.extension" }));
		fireEvent.click(screen.getByRole("button", { name: "Done" }));
		expect(within(table).getByRole("columnheader", { name: /^file\.extension/ })).toBeTruthy();
		await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(3));
		const [folderRow, fileRow] = within(table).getAllByRole("row").slice(1);
		expect(
			within(folderRow!)
				.getAllByRole("cell")
				.map((cell) => cell.textContent),
		).toContain("—");
		expect(
			within(fileRow!)
				.getAllByRole("cell")
				.map((cell) => cell.textContent),
		).toContain("html");
	});

	test("a custom-field sort lists a member's locked rows last, by name, and says so", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, _id: "b.html", name: "b.html", path: "/Docs/b.html", parentId: node._id }];
		lockedRows = ["c.html", "a.html"].map((name) => ({
			...NODE,
			_id: name,
			name,
			path: `/Docs/${name}`,
			parentId: node._id,
		}));
		folderSort = { sort: [{ field: "metadata.status", direction: "asc" }], canSave: false };
		renderFileView({ nodeId: node._id });

		expect(
			await screen.findByText("Restricted items are listed last, by name, when you sort by a custom field."),
		).toBeTruthy();
		expect(screen.getAllByRole("link", { name: /^Open / }).map((link) => link.getAttribute("aria-label"))).toEqual([
			"Open b.html",
			"Open a.html, you don't have access",
			"Open c.html, you don't have access",
		]);
	});

	test("the Columns menu reads the folder field list only, never the fields of a locked row", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, _id: "a.html", name: "a.html", path: "/Docs/a.html", parentId: node._id }];
		lockedRows = [{ ...NODE, _id: "locked.html", name: "locked.html", path: "/Docs/locked.html", parentId: node._id }];
		renderFileView({ nodeId: node._id });
		expect(await screen.findByRole("link", { name: "Open locked.html, you don't have access" })).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "Columns" }));
		const chooser = await screen.findByRole("dialog", { name: "Columns" });
		expect(await within(chooser).findByRole("checkbox", { name: "metadata.status" })).toBeTruthy();
		expect(
			queryMock.mock.calls.some(([reference]) => getFunctionName(reference) === "files_metadata:list_node_fields"),
		).toBe(false);
	});
});

describe("FileNodeView folder sort states", () => {
	let rows: NonNullable<ReturnType<typeof useFilesSortedChildren>["rows"]>;
	let result: Partial<ReturnType<typeof useFilesSortedChildren>>;

	beforeEach(() => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		const children = Array.from({ length: 7 }, (_, index) => ({
			...NODE,
			_id: `file_${index}`,
			name: `file-${index}.html`,
			path: `/Docs/file-${index}.html`,
			parentId: node._id,
		}));
		treeNodes = [node, ...children];
		rows = children.map((child) => ({
			target: { kind: "saved", id: child._id as app_convex_Id<"files_nodes"> },
			name: child.name,
			kind: "file",
			createdAt: child._creationTime,
			updatedAt: child.updatedAt,
			contentByteSize: child.contentByteSize,
			updatedBy: "user_1" as app_convex_Id<"users">,
			contentType: child.contentType,
			treeRow: child as NonNullable<(typeof rows)[number]["treeRow"]>,
			segment: "value",
			sortKey: {
				parts: [[files_sort_text_key(child.name), child.name]],
				nameKey: [files_sort_text_key(child.name), child.name],
			},
		}));
		folderSort = { sort: [{ field: "name", direction: "asc" }], canSave: false };
		result = {};
		sortedChildrenMock.mockImplementation((props) => ({
			rows,
			rowsSort: props.sort,
			rowsFilter: props.filter,
			rowsNamePrefix: props.namePrefix,
			isBusy: false,
			isDone: true,
			restrictedNote: null,
			loadMore: loadMorePendingMock,
			...result,
		}));
	});

	test("shows no aria-sort while the sorted column is hidden, and says rows without the key are hidden", async () => {
		const sort: files_sort_Sort = [{ field: "metadata.status", direction: "desc" }];
		folderSort = { sort, canSave: false };
		renderFileView({ nodeId: node._id });
		const table = await screen.findByRole("table", { name: "Folder contents" });
		expect(table.getAttribute("data-sort-fields")).toBe(JSON.stringify(sort));
		expect(table.querySelector('[data-column-field="metadata.status"]')).toBeNull();
		expect(table.querySelector("[aria-sort]")).toBeNull();
		expect(screen.getByText("Rows without metadata.status are hidden")).toBeTruthy();
		expect(
			queryMock.mock.calls.filter(([reference]) => getFunctionName(reference) === "files_metadata:get_field_values"),
		).toHaveLength(0);
		fireEvent.click(screen.getByRole("button", { name: "Columns" }));
		fireEvent.click(await screen.findByRole("checkbox", { name: "metadata.status" }));
		fireEvent.click(screen.getByRole("button", { name: "Done" }));
		expect(table.querySelectorAll("[aria-sort]")).toHaveLength(1);
		expect(
			within(table)
				.getByRole("columnheader", { name: /^metadata\.status ↓/ })
				.getAttribute("aria-sort"),
		).toBe("descending");
	});

	test("under a metadata sort with no rows, says no row has the key instead of an empty folder", async () => {
		folderSort = { sort: [{ field: "metadata.status", direction: "asc" }], canSave: false };
		result = { rows: [] };
		renderFileView({ nodeId: node._id });
		await screen.findByRole("table", { name: "Folder contents" });
		expect(screen.getByText("No rows have metadata.status")).toBeTruthy();
		expect(screen.queryByText("This folder is empty")).toBeNull();
	});

	test("keeps the held full list and shows the requested sort in the header during newer sort requests", async () => {
		const oldSort: files_sort_Sort = [{ field: "metadata.status", direction: "desc" }];
		folderSort = { sort: oldSort, canSave: false };
		renderFileView({ nodeId: node._id });
		const table = await screen.findByRole("table", { name: "Folder contents" });
		result = { rowsSort: oldSort, rows: [rows[0]!], isBusy: true, isDone: false };
		for (const [field, direction, arrow, ariaSort] of [
			["file.updated", "Newest first", "↓", "descending"],
			["file.name", "A to Z", "↑", "ascending"],
		] as const) {
			fireEvent.click(within(table).getByRole("button", { name: `Column options for ${field}` }));
			fireEvent.click(await screen.findByRole("menuitem", { name: direction }));
			expect(table.getAttribute("data-sort-fields")).toBe(JSON.stringify(oldSort));
			expect(table.closest(".FileNodeViewFolderExplorer")!.getAttribute("data-sort-state")).toBe("applying");
			// A sort change alone shows no notice.
			expect(screen.queryByText(/^Showing:/)).toBeNull();
			expect(screen.queryByText(/^Applying sort…/)).toBeNull();
			expect(table.querySelectorAll("[aria-sort]")).toHaveLength(1);
			expect(
				within(table)
					.getByRole("columnheader", { name: new RegExp(`^${field} ${arrow}`) })
					.getAttribute("aria-sort"),
			).toBe(ariaSort);
			expect(screen.getByRole("button", { name: "Show more" })).toHaveProperty("disabled", true);
		}
		result = {};
		pushQueryChanges();
		expect(table.closest(".FileNodeViewFolderExplorer")!.getAttribute("data-sort-state")).toBe("ready");
		expect(table.getAttribute("data-sort-fields")).toBe(JSON.stringify([{ field: "name", direction: "asc" }]));
	});
});

describe("FileNodeView folder columns", () => {
	let observers: FolderObserver[];
	let visibleNodeId: string | null;

	class FolderObserver implements IntersectionObserver {
		root: Element | Document | null;
		rootMargin: string;
		scrollMargin = "0px";
		thresholds = [0];
		targets = new Set<Element>();
		observe = vi.fn((target: Element) => this.targets.add(target));
		unobserve = vi.fn((target: Element) => this.targets.delete(target));
		disconnect = vi.fn(() => this.targets.clear());
		takeRecords = () => [];

		constructor(
			readonly callback: IntersectionObserverCallback,
			options?: IntersectionObserverInit,
		) {
			this.root = options?.root ?? null;
			this.rootMargin = options?.rootMargin ?? "0px";
			observers.push(this);
		}

		emit() {
			this.callback(
				[...this.targets].map((target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry),
				this,
			);
		}
	}

	beforeEach(() => {
		observers = [];
		visibleNodeId = null;
		vi.stubGlobal("IntersectionObserver", FolderObserver);
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
			return this.classList.contains("FileNodeView-editor-area") ? 600 : 0;
		});
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
			return this.classList.contains("FileNodeView-editor-area") ? 600 : 0;
		});
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this.classList.contains("FileNodeViewFolderExplorer-row")) {
				return new DOMRect(0, this.getAttribute("data-file-node-id") === visibleNodeId ? 0 : 650, 400, 20);
			}
			return this.classList.contains("FileNodeView-editor-area") ? new DOMRect(0, 0, 600, 600) : new DOMRect();
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	test("keeps the empty table and chooser, writes fixed column order to the URL, and restores defaults", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node];
		const previousQuery = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference, args) =>
			getFunctionName(reference) === "files_metadata:list_folder_fields"
				? test_folder_keys(["metadata.alpha", "metadata.beta", "metadata.zeta"], args)
				: previousQuery(reference, args),
		);
		const view = renderFileView({ nodeId: node._id });
		const table = await screen.findByRole("table", { name: "Folder contents" });
		expect(screen.getByText("This folder is empty")).toBeTruthy();
		expect(
			queryMock.mock.calls.some(([reference]) => getFunctionName(reference) === "files_metadata:list_folder_fields"),
		).toBe(false);
		const trigger = screen.getByRole("button", { name: "Columns" });
		fireEvent.click(trigger);
		const chooser = await screen.findByRole("dialog", { name: "Columns" });
		expect(within(chooser).getByRole("checkbox", { name: "file.name" })).toHaveProperty("disabled", true);
		expect(within(chooser).getByRole("checkbox", { name: "file.name" })).toHaveProperty("checked", true);
		for (const field of ["metadata.zeta", "file.size", "metadata.alpha", "file.extension", "file.created"]) {
			fireEvent.click(within(chooser).getByRole("checkbox", { name: field }));
		}
		expect(within(chooser).getByText("Show up to 8 columns. Hide one to add another.")).toBeTruthy();
		expect(within(chooser).getByRole("checkbox", { name: "metadata.beta" })).toHaveProperty("disabled", true);
		expect(
			within(table)
				.getAllByRole("columnheader")
				.map((cell) => cell.getAttribute("data-column-field")),
		).toEqual([
			"name",
			"updated_by",
			"updated",
			"created",
			"extension",
			"size",
			"metadata.alpha",
			"metadata.zeta",
			"actions",
		]);
		fireEvent.click(within(chooser).getByRole("button", { name: "Done" }));
		await waitFor(() => expect(document.activeElement).toBe(trigger));
		const columns = view.onNavigateSearch.mock.lastCall?.[0].columns;
		expect(columns).toBe("name,updated_by,updated,created,extension,size,metadata.alpha,metadata.zeta");
		view.unmount();
		const restoredView = renderFileView({ nodeId: node._id, columns });
		const restored = await screen.findByRole("table", { name: "Folder contents" });
		expect(
			within(restored)
				.getAllByRole("columnheader")
				.map((cell) => cell.getAttribute("data-column-field")),
		).toEqual([
			"name",
			"updated_by",
			"updated",
			"created",
			"extension",
			"size",
			"metadata.alpha",
			"metadata.zeta",
			"actions",
		]);
		fireEvent.click(screen.getByRole("button", { name: "Columns" }));
		fireEvent.click(await screen.findByRole("button", { name: "Reset" }));
		expect(
			within(restored)
				.getAllByRole("columnheader")
				.map((cell) => cell.getAttribute("data-column-field")),
		).toEqual(["name", "updated_by", "updated", "actions"]);
		expect(restoredView.onNavigateSearch.mock.lastCall?.[0].columns).toBeUndefined();
		expect(mutationMock).not.toHaveBeenCalled();
	});

	test("keeps a hidden selected field focusable and closes with Escape", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node];
		const previousQuery = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference, args) =>
			getFunctionName(reference) === "files_metadata:list_folder_fields" ? [] : previousQuery(reference, args),
		);
		renderFileView({ nodeId: node._id, columns: "name,metadata.old" });
		const trigger = await screen.findByRole("button", { name: "Columns" });
		fireEvent.click(trigger);
		const chooser = await screen.findByRole("dialog", { name: "Columns" });
		const field = within(chooser).getByRole("checkbox", { name: "metadata.old" });
		field.focus();
		fireEvent.click(field);
		expect(field).toHaveProperty("checked", false);
		expect(field.isConnected).toBe(true);
		expect(document.activeElement).toBe(field);
		fireEvent.keyDown(field, { key: "Escape", code: "Escape" });
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Columns" })).toBeNull());
		expect(document.activeElement).toBe(trigger);
	});

	test("Columns gives anyone but the owner the fields their text names, and reads no folder key", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node];
		isOwner = false;
		renderFileView({ nodeId: node._id });
		fireEvent.click(await screen.findByRole("button", { name: "Columns" }));
		const chooser = await screen.findByRole("dialog", { name: "Columns" });
		expect(within(chooser).getByRole("status").textContent).toBe("Type a field name, like metadata.status.");
		const search = within(chooser).getByLabelText("Search columns");
		expect(search.getAttribute("placeholder")).toBe("Add a column by field name");
		fireEvent.change(search, { target: { value: "status" } });
		fireEvent.click(await within(chooser).findByRole("checkbox", { name: "metadata.status" }));
		expect(within(chooser).getByRole("checkbox", { name: "frontmatter.status" })).toBeTruthy();
		expect(
			queryMock.mock.calls.filter(
				([reference, args]) => getFunctionName(reference) === "files_metadata:list_folder_fields" && args !== "skip",
			),
		).toHaveLength(0);
	});

	test("searches folder keys on the server, pages them on Show more fields, and retries a failed read", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node];
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		let failed = false;
		const prefixes: string[] = [];
		const previousQuery = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference, args) => {
			if (getFunctionName(reference) !== "files_metadata:list_folder_fields") return previousQuery(reference, args);
			if (args === "skip") return [];
			prefixes.push(args.prefix);
			if (failed) throw new Error("Read failed");
			const keys = test_folder_keys(["metadata.alpha", "metadata.beta"], args);
			return { results: keys.slice(0, 1), status: keys.length > 1 ? "CanLoadMore" : "Exhausted" };
		});
		renderFileView({ nodeId: node._id });
		fireEvent.click(await screen.findByRole("button", { name: "Columns" }));
		const chooser = await screen.findByRole("dialog", { name: "Columns" });
		expect(within(chooser).getByRole("checkbox", { name: "metadata.alpha" })).toBeTruthy();
		expect(within(chooser).queryByRole("checkbox", { name: "metadata.beta" })).toBeNull();
		fireEvent.click(within(chooser).getByRole("button", { name: "Show more fields" }));
		expect(loadMorePendingMock).toHaveBeenCalledWith(50);

		// The search asks the server, so a key after the loaded page shows at once.
		const search = within(chooser).getByRole("textbox", { name: "Search columns" });
		fireEvent.change(search, { target: { value: "BETA" } });
		expect(await within(chooser).findByRole("checkbox", { name: "metadata.beta" })).toBeTruthy();
		expect(within(chooser).queryByRole("checkbox", { name: "metadata.alpha" })).toBeNull();
		expect(prefixes).toContain("metadata.BETA");

		// New search text clears a failed read, without Retry.
		failed = true;
		fireEvent.change(search, { target: { value: "al" } });
		expect(await within(chooser).findByText("Fields could not be loaded")).toBeTruthy();
		failed = false;
		fireEvent.change(search, { target: { value: "alph" } });
		expect(await within(chooser).findByRole("checkbox", { name: "metadata.alpha" })).toBeTruthy();

		// A failed read stays in the menu and keeps the search text.
		failed = true;
		fireEvent.change(search, { target: { value: "alp" } });
		// Wait for the debounced text, so only Retry can bring the list back.
		await waitFor(() => expect(prefixes).toContain("frontmatter.alp"));
		expect(await within(chooser).findByText("Fields could not be loaded")).toBeTruthy();
		expect(search).toHaveProperty("value", "alp");
		failed = false;
		fireEvent.click(within(chooser).getByRole("button", { name: "Retry" }));
		expect(await within(chooser).findByRole("checkbox", { name: "metadata.alpha" })).toBeTruthy();
		expect(within(chooser).queryByText("Fields could not be loaded")).toBeNull();
		consoleError.mockRestore();
	});

	test("shows the updater's name, Loading… while it loads, and Unknown when no name is found", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, _id: "a.html", name: "a.html", parentId: node._id }];
		anagraphic = undefined;
		renderFileView({ nodeId: node._id });
		const table = await screen.findByRole("table", { name: "Folder contents" });
		const cell = () => within(table).getAllByRole("row")[1]!.querySelector('[data-column-field="updated_by"]');
		expect(cell()).toHaveProperty("textContent", "Loading…");
		expect(cell()?.getAttribute("data-value-state")).toBe("loading");
		anagraphic = { displayName: "Ada Lovelace" };
		pushQueryChanges();
		// The name replaces the raw user id.
		expect(cell()).toHaveProperty("textContent", "Ada Lovelace");
		expect(cell()?.getAttribute("data-value-state")).toBe("ready");
		anagraphic = null;
		pushQueryChanges();
		expect(cell()).toHaveProperty("textContent", "Unknown");
	});

	test("a locked row shows — in custom columns", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, _id: "a.html", name: "a.html", path: "/Docs/a.html", parentId: node._id }];
		lockedRows = [
			{
				...NODE,
				_id: "locked.html",
				name: "locked.html",
				path: "/Docs/locked.html",
				parentId: node._id,
				contentByteSize: 2048,
			},
		];
		anagraphic = { displayName: "Ada Lovelace" };
		const previousQuery = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference, args) =>
			getFunctionName(reference) === "files_metadata:get_field_values"
				? {
						values: [{ field: "metadata.status", value: "Open", isPreview: false }],
						afterField: "metadata.status",
						isDone: true,
					}
				: previousQuery(reference, args),
		);
		renderFileView({ nodeId: node._id, columns: "name,updated_by,size,metadata.status" });
		const table = await screen.findByRole("table", { name: "Folder contents" });
		act(() => observers[0]!.emit());
		pushQueryChanges();

		const [openRow, lockedRow] = within(table).getAllByRole("row").slice(1);
		const cell = (row: HTMLElement, field: string) => row.querySelector(`[data-column-field="${field}"]`)?.textContent;
		expect(cell(openRow!, "metadata.status")).toBe("Open");
		expect(cell(openRow!, "updated_by")).toBe("Ada Lovelace");
		expect(lockedRow!.getAttribute("data-file-locked")).toBe("on");
		expect(within(lockedRow!).getByRole("link", { name: "Open locked.html, you don't have access" })).toBeTruthy();
		expect(cell(lockedRow!, "size")).toBe("2.0 KB");
		expect(cell(lockedRow!, "metadata.status")).toBe("—");
		expect(cell(lockedRow!, "updated_by")).toBe("—");
		// Its custom fields are never read.
		expect(
			queryMock.mock.calls.some(
				([reference, args]) =>
					getFunctionName(reference) === "files_metadata:get_field_values" &&
					JSON.stringify(args).includes("locked.html"),
			),
		).toBe(false);
	});

	test("loads real scalar cells through the editor observer and puts Retry values in Actions", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, _id: "a.html", name: "a.html", parentId: node._id }];
		const fields = ["metadata.empty", "metadata.flag", "metadata.missing", "metadata.number"];
		let response: unknown;
		const ready = {
			values: [
				{ field: "metadata.empty", value: "", isPreview: false },
				{ field: "metadata.flag", value: false, isPreview: false },
				{ field: "metadata.missing", value: null, isPreview: false },
				{ field: "metadata.number", value: 0, isPreview: false },
			],
			afterField: "metadata.number",
			isDone: true,
		};
		const previousQuery = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference, args) =>
			getFunctionName(reference) === "files_metadata:get_field_values" ? response : previousQuery(reference, args),
		);
		renderFileView({ nodeId: node._id, columns: ["name", ...fields].join(",") });
		const table = await screen.findByRole("table", { name: "Folder contents" });
		const row = within(table).getAllByRole("row")[1]!;
		expect(row.querySelector('[data-column-field="metadata.number"]')).toHaveProperty(
			"textContent",
			"Loads when row is visible",
		);
		expect(
			queryMock.mock.calls.some(([reference]) => getFunctionName(reference) === "files_metadata:get_field_values"),
		).toBe(false);
		const observer = observers[0]!;
		expect(observer.root).toBe(table.closest(".FileNodeView-editor-area"));
		expect(observer.rootMargin).toBe("400px 0px");
		act(() => observer.emit());
		expect(row.querySelector('[data-column-field="metadata.number"]')).toHaveProperty("textContent", "Loading…");
		response = ready;
		pushQueryChanges();
		expect(row.querySelector('[data-column-field="metadata.number"]')).toHaveProperty("textContent", "0");
		expect(row.querySelector('[data-column-field="metadata.flag"]')).toHaveProperty("textContent", "false");
		expect(row.querySelector('[data-column-field="metadata.empty"]')).toHaveProperty("textContent", "");
		expect(row.querySelector('[data-column-field="metadata.empty"]')?.getAttribute("data-value-state")).toBe("ready");
		expect(row.querySelector('[data-column-field="metadata.missing"]')).toHaveProperty("textContent", "—");
		response = new Error("Read failed");
		pushQueryChanges();
		expect(row.querySelector('[data-column-field="metadata.number"]')).toHaveProperty("textContent", "Could not load");
		const actions = row.querySelector<HTMLElement>('[data-column-field="actions"]')!;
		const retry = within(actions).getByRole("button", { name: "Retry values" });
		const hookId = querySetsMock.mock.calls.findLast(([, queries]) =>
			Object.values(queries).some((query) => getFunctionName(query.query) === "files_metadata:get_field_values"),
		)![0];
		querySetsMock.mockClear();
		response = ready;
		fireEvent.click(retry);
		await waitFor(() =>
			expect(row.querySelector('[data-column-field="metadata.number"]')).toHaveProperty("textContent", "0"),
		);
		expect(querySetsMock.mock.calls.some(([id, queries]) => id === hookId && Object.keys(queries).length === 0)).toBe(
			true,
		);
		response = null;
		pushQueryChanges();
		expect(row.querySelector('[data-column-field="metadata.number"]')).toHaveProperty("textContent", "Unavailable");
		expect(within(actions).queryByRole("button", { name: "Retry values" })).toBeNull();
	});

	async function renderFullValueCell() {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		treeNodes = [node, { ...NODE, _id: "a.md", name: "a.md", parentId: node._id, contentType: "text/markdown" }];
		const previousQuery = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference, args) =>
			getFunctionName(reference) === "files_metadata:get_field_values"
				? {
						values: [{ field: "frontmatter.note", value: "preview", isPreview: true }],
						afterField: "frontmatter.note",
						isDone: true,
					}
				: previousQuery(reference, args),
		);
		const view = renderFileView({ nodeId: node._id, columns: "name,frontmatter.note" });
		const table = await screen.findByRole("table", { name: "Folder contents" });
		act(() => observers[0]!.emit());
		const button = await within(table).findByRole("button", { name: "Show full frontmatter.note values for a.md" });
		return { view, table, button };
	}

	test("loads full values on click, joins pages, and returns focus after Escape", async () => {
		const prefix = "a".repeat(1_000);
		let finish: ((value: unknown) => void) | undefined;
		actionMock
			.mockResolvedValueOnce({
				_yay: {
					json: JSON.stringify({
						values: [
							{
								valueIndex: 0,
								field: "frontmatter.note",
								valueKind: "string",
								fragment: prefix,
								offset: 0,
								totalLength: 1_008,
							},
						],
						isDone: false,
					}),
					cursor: "next-values",
					isDone: false,
				},
			})
			.mockReturnValueOnce(
				new Promise((resolve) => {
					finish = resolve;
				}),
			);
		const { table, button } = await renderFullValueCell();
		expect(actionMock).not.toHaveBeenCalled();
		expect(
			table
				.querySelector('[data-column-field="frontmatter.note"][data-value-state]')
				?.getAttribute("data-value-preview"),
		).toBe("true");
		act(() => button.focus());
		fireEvent.click(button);
		const dialog = await screen.findByRole("dialog", { name: "Full values" });
		await waitFor(() => expect(actionMock).toHaveBeenCalledTimes(2));
		expect(within(dialog).getByRole("status").textContent).toBe("Loading full values…");
		expect(within(dialog).queryByRole("textbox")).toBeNull();
		expect(actionMock.mock.calls.map(([, args]) => args)).toEqual([
			{ membershipId: "membership_1", target: { kind: "saved", id: "a.md" }, field: "frontmatter.note", cursor: null },
			{
				membershipId: "membership_1",
				target: { kind: "saved", id: "a.md" },
				field: "frontmatter.note",
				cursor: "next-values",
			},
		]);
		await act(async () =>
			finish!({
				_yay: {
					json: JSON.stringify({
						values: [
							{
								valueIndex: 0,
								field: "frontmatter.note",
								valueKind: "string",
								fragment: "TAIL-one",
								offset: 1_000,
								totalLength: 1_008,
							},
							{ valueIndex: 1, field: "frontmatter.note", valueKind: "string", value: prefix + "TAIL-two" },
							{ valueIndex: 2, field: "frontmatter.note", valueKind: "maybe_date", value: "2026-10-14T00:00:00.000Z" },
						],
						isDone: true,
					}),
					cursor: null,
					isDone: true,
				},
			}),
		);
		const values = await within(dialog).findAllByRole("textbox");
		expect(values.map((value) => value.textContent)).toEqual([
			JSON.stringify(prefix + "TAIL-one"),
			JSON.stringify(prefix + "TAIL-two"),
			JSON.stringify("2026-10-14T00:00:00.000Z"),
		]);
		expect(within(dialog).getByText("Derived date")).toBeTruthy();
		fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Full values" })).toBeNull());
		expect(document.activeElement).toBe(button);
		expect(screen.getByRole("table", { name: "Folder contents" })).toBe(table);
	});

	test("drops an unfinished read on close and starts fresh when reopened", async () => {
		let finish: ((value: unknown) => void) | undefined;
		actionMock
			.mockReturnValueOnce(
				new Promise((resolve) => {
					finish = resolve;
				}),
			)
			.mockResolvedValueOnce({
				_yay: {
					json: JSON.stringify({
						values: [{ valueIndex: 0, field: "frontmatter.note", valueKind: "string", value: "fresh" }],
						isDone: true,
					}),
					cursor: null,
					isDone: true,
				},
			});
		const { button } = await renderFullValueCell();
		fireEvent.click(button);
		const dialog = await screen.findByRole("dialog", { name: "Full values" });
		fireEvent.click(
			within(dialog.querySelector<HTMLElement>(".MyModalFooter")!).getByRole("button", { name: "Close" }),
		);
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Full values" })).toBeNull());
		await act(async () => finish!({ _yay: { json: "not read after close", cursor: "old-page", isDone: false } }));
		expect(actionMock).toHaveBeenCalledTimes(1);
		fireEvent.click(button);
		const reopened = await screen.findByRole("dialog", { name: "Full values" });
		expect((await within(reopened).findByRole("textbox")).textContent).toBe('"fresh"');
		expect(actionMock).toHaveBeenCalledTimes(2);
		expect(actionMock.mock.calls[1]![1].cursor).toBeNull();
	});

	test("shows a source-change refusal without showing partial fragments", async () => {
		actionMock
			.mockResolvedValueOnce({
				_yay: {
					json: JSON.stringify({
						values: [
							{
								valueIndex: 0,
								field: "frontmatter.note",
								valueKind: "string",
								fragment: "partial",
								offset: 0,
								totalLength: 20,
							},
						],
						isDone: false,
					}),
					cursor: "next-values",
					isDone: false,
				},
			})
			.mockResolvedValueOnce({ _nay: { message: "File changed. Start a new read." } });
		const { button } = await renderFullValueCell();
		fireEvent.click(button);
		const dialog = await screen.findByRole("dialog", { name: "Full values" });
		expect((await within(dialog).findByRole("alert")).textContent).toBe("File changed. Start a new read.");
		expect(within(dialog).queryByRole("textbox")).toBeNull();
	});

	test.each([
		{ valueKind: "string", value: 123 },
		{ valueKind: "maybe_date", value: 1_760_400_000_000 },
		{ valueKind: "maybe_date", value: "2026-10-14" },
	])("refuses invalid serialized $valueKind value $value", async ({ valueKind, value }) => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		actionMock.mockResolvedValueOnce({
			_yay: {
				json: JSON.stringify({
					values: [{ valueIndex: 0, field: "frontmatter.note", valueKind, value }],
					isDone: true,
				}),
				cursor: null,
				isDone: true,
			},
		});
		const { button } = await renderFullValueCell();
		fireEvent.click(button);
		const dialog = await screen.findByRole("dialog", { name: "Full values" });
		expect((await within(dialog).findByRole("alert")).textContent).toBe(
			"Could not load full values. Close this dialog and try again.",
		);
		expect(within(dialog).queryByRole("textbox")).toBeNull();
	});

	test("caps 120 rendered rows at 100 targets and 700 pages and updates visible and focused priority", async () => {
		node = { ...NODE, _id: "folder_1", name: "Docs", path: "/Docs", kind: "folder" };
		// 120 rows is just past the 100-target cap. Each render of many rows is slow here, so keep it small.
		const children = Array.from({ length: 120 }, (_, index) => ({
			...NODE,
			_id: `file_${index}`,
			name: `${String(index).padStart(4, "0")}.html`,
			parentId: node._id,
		}));
		treeNodes = [node, ...children];
		const fields = Array.from({ length: 7 }, (_, index) => `metadata.field${index}`);
		const previousQuery = queryMock.getMockImplementation()!;
		queryMock.mockImplementation((reference, args) => {
			if (getFunctionName(reference) !== "files_metadata:get_field_values") return previousQuery(reference, args);
			const index = args.afterField === null ? 0 : fields.indexOf(args.afterField) + 1;
			return {
				values: [{ field: fields[index], value: index, isPreview: false }],
				afterField: fields[index],
				isDone: index === 6,
			};
		});
		const view = renderFileView({ nodeId: node._id, columns: ["name", ...fields].join(",") });
		const table = await screen.findByRole("table", { name: "Folder contents" });
		fireEvent.click(screen.getByRole("button", { name: "Show more" }));
		expect(table.querySelectorAll(".FileNodeViewFolderExplorer-row")).toHaveLength(120);
		const observer = observers[0]!;
		act(() => observer.emit());
		await waitFor(() => expect(table.getAttribute("data-value-target-count")).toBe("100"));
		await waitFor(() => expect(table.getAttribute("data-value-page-count")).toBe("700"));
		const deferred = table.querySelector<HTMLElement>('[data-file-node-id="file_110"]')!;
		expect(deferred.querySelector('[data-column-field="metadata.field0"]')?.getAttribute("data-value-state")).toBe(
			"deferred",
		);
		visibleNodeId = "file_110";
		fireEvent.scroll(observer.root!);
		await waitFor(() =>
			expect(deferred.querySelector('[data-column-field="metadata.field6"]')).toHaveProperty("textContent", "6"),
		);
		expect(
			table
				.querySelector('[data-file-node-id="file_99"] [data-column-field="metadata.field0"]')
				?.getAttribute("data-value-state"),
		).toBe("deferred");
		const focused = table.querySelector<HTMLElement>('[data-file-node-id="file_115"]')!;
		act(() => within(focused).getByRole("link").focus());
		await waitFor(() =>
			expect(focused.querySelector('[data-column-field="metadata.field6"]')).toHaveProperty("textContent", "6"),
		);
		expect(table.getAttribute("data-value-target-count")).toBe("100");
		expect(table.getAttribute("data-value-page-count")).toBe("700");
		for (const [, queries] of querySetsMock.mock.calls) {
			const values = Object.values(queries).filter(
				(query) => getFunctionName(query.query) === "files_metadata:get_field_values",
			);
			expect(values.length).toBeLessThanOrEqual(700);
			expect(
				new Set(values.map((query) => JSON.stringify((query.args as { target: unknown }).target))).size,
			).toBeLessThanOrEqual(100);
		}
		view.unmount();
		expect(observer.disconnect).toHaveBeenCalledTimes(1);
		expect(observer.targets.size).toBe(0);
	}, 60_000);
});

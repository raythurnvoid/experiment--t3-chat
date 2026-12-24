---
name: files-explorer-tree
description: Practical guide for the current Files sidebar (`@headless-tree` + Convex) implementation. Use this when implementing or modifying sidebar behavior (search, selection, Cut/Copy/Paste, drag/drop, rename, move to Trash/restore, create file/folder, and root-drop-zone interactions).
---

# Source Of Truth Files

Primary:

- `../../../packages/app/src/components/files/files-sidebar.tsx`
- `../../../packages/app/src/components/files/files-sidebar.css`
- `../../../packages/app/src/components/files/files-name-input.tsx`
- `../../../packages/app/src/components/files/files-clipboard.tsx`
- `../../../packages/app/src/components/files/files-clipboard.css`
- `../../../packages/app/src/components/files/file-node-view/file-node-view.tsx`
- `../../../packages/app/src/components/files/file-node-view/file-node-view.css`
- `../../../packages/app/src/routes/w/$organizationName/$workspaceName/files/index.tsx`
- `../../../packages/app/convex/files_nodes.ts`
- `../../../packages/app/convex/files_tree.ts`
- `../../../packages/app/convex/files_tree_db.ts`
- `../../../packages/app/convex/files_visible_db.ts`
- `../../../packages/app/server/files-write-policy.ts`
- `../../../packages/app/convex/files_transfer.ts`
- `../../../packages/app/convex/files_transfer_status.ts`
- `../../../packages/app/convex/files_folder_sorts.ts`
- `../../../packages/app/shared/files-sort.ts`
- `../../../packages/app/src/hooks/files-search-hooks.ts`
- `../../../packages/app/convex/r2.ts`
- `../../../packages/app/convex/plugins_runtime.ts`
- `../../../packages/app/shared/files.ts`
- `../../../packages/app/src/lib/files.ts`
- `../../../packages/app/src/lib/files-tree-context.tsx`
- `../plugin-system/SKILL.md`
- `../../../plugins/bonobo-plugin-pdf/README.md`
- `../../../plugins/bonobo-plugin-image/README.md`
- `../../../plugins/bonobo-plugin-video/README.md`
- `../../../packages/app/vendor/headless-tree/packages/core/src/index.ts`
- `../../../packages/app/vendor/headless-tree/packages/react/src/index.ts`
- `../../../packages/app/vendor/headless-tree/packages/react/src/react-compiler/index.tsx`

# Architecture Overview

The Files sidebar is implemented in `files-sidebar.tsx` on top of `@headless-tree` with Convex-backed data.

- Tree engine: `@headless-tree/core` + `@headless-tree/react`
- Backend data: saved lists and file/folder headers in `files_tree`; writes and content operations in `files_nodes`.
- Primary data source: `files_tree.list_tree_children`, one open folder at a time (see Server-Driven Data)
- Tree, table and picker directory pages choose their Move view on the server. Normal pages start together,
  without waiting for `get_workspace_move_view`. Search and Shared with you still use that workspace
  view. Tree and table queries use `files_tree_db` for current access and public fields.
- `files_transfer_status` owns the four public Transfer read queries. Move and Copy writers stay in `files_transfer`. `files_visible_db` owns the shared draft reader. Read queries load its actual body, without loading the Visible list or file writers.
- Local state is UI-only (`expandedItems`, search/selection, busy/pending flags) plus derived indexes from query data
- Prefer Convex mutation `optimisticUpdate` over ad-hoc local mirrored tree state
- The client prepends `files_SYNTHETIC_ROOT_FOLDER` to the returned `files_nodes` docs.
- Root is identified by `files_ROOT_ID`; tree items use `kind: "folder" | "file"`.
- Placeholder rows are UI-only render artifacts
- Uploaded source files are normal visible nodes. Uploads with an editable text extension (all 20, see `../files-editable-text/SKILL.md`) convert into editable documents; other sources open their stored-file/status screen. Enabled upload plugins may create normal visible Markdown siblings.

# Data Model And Contracts

- `files_TreeItem`, `files_ROOT_ID`, `files_SYNTHETIC_ROOT_FOLDER`, and `files_create_tree_items_list_from_nodes` are defined in `../../../packages/app/shared/files.ts` and re-exported by `../../../packages/app/src/lib/files.ts`.
- Backend returns visible `files_nodes` docs; the client adds the synthetic root. Placeholder rows are client-rendered.
- Folder nodes can have children, expand/collapse, and receive drops.
- File nodes are leaves. Editable text files open in an editor: Markdown (including plugin outputs created through `files/write` or `files/touch`) in the rich text editor, the plain-text extensions in the Monaco "Code" editor. Uploaded non-editable source files open stored-file/status metadata.
- Clicking a folder opens its folder screen. `FileNodeView` decides whether the selected node renders the folder explorer or the file editor, and folder screens embed an editable child `README.md` when present.
- Editable file nodes have a non-null `assetId`, stored `contentType`, and `textKind`, plus exact text chunks, plain-text search chunks, and version snapshots. `collaborationEnabled: true` adds a live Yjs document; false keeps the text editable with null Yjs pointers. `assetId` points at the newest content snapshot asset (each materialization/restore re-points it), while committed current reads use the chunks. If an editable node came from an upload, R2 also retains the original upload object.
- User-created Markdown files and the auto-created home `README.md` are seeded by the Convex create action with `files_INITIAL_CONTENT`; the rich-text editor must not bootstrap initial Yjs content on the client.
- Uploaded source file nodes create an upload asset immediately. The signed PUT writes directly to
  its canonical asset key with signed `If-None-Match: *`, so a repeated PUT cannot overwrite it.
  The R2 event finalizer checks the stored object before publishing `r2Key`, size, and etag.
  The node keeps the content type it was
  created with: the caller's valid type, else the name's hint, else `application/octet-stream`.
- After publication, the finalizer reads that stored type. It converts editable text
  uploads into the normal editable shape: a Yjs snapshot in the node's `textKind`, chunks, and the
  first version snapshot. It then points the node at that version snapshot. The upload asset stays as
  the original upload record. Before conversion, it drops one leading BOM and changes CRLF or lone CR
  to LF.
- Uploads that stay stored blobs — non-editable types, and editable-text uploads whose conversion failed deterministically (over-cap, invalid UTF-8, NUL bytes) — are marked terminal and dispatch `files.upload.completed` to eligible enabled plugins; only a successful conversion suppresses the event. Plugins, not R2 event processing, create any sibling Markdown files.
- Assets are the single R2 object metadata record for source binaries, compacted Yjs snapshots, and version snapshot Markdown. Editable files keep no content-kind asset row: the node's `assetId` is the newest version snapshot asset, whose size doubles as the committed byte size for read caps. Owners point to assets; assets do not own relationships between source files and generated outputs.
- Source/conversion metadata stays in DB/R2 metadata, not visible generated Markdown.
- `files_get_upload_pipeline_state` returns `waiting_for_upload`, `pending_processing`, `processing`, or `terminal` for the source asset. Plugin-run progress is separate and is not represented by the source `processingWorkId`.
- R2 asset keys use `organizations/<organizationId>/workspaces/<workspaceId>/assets/<assetId>` for every asset kind. Convex uses `files_r2_assets.kind` to decide upload finalization behavior.
- Upload max is 2 GiB (`files_MAX_UPLOADS_BYTES`); converted text max is 900,000 bytes (`files_MAX_TEXT_CONTENT_BYTES`).

# Uploaded Source And Plugin-Generated Files

- Upload creates a visible source file node immediately.
- R2 completion reads the node's stored content type (the caller's valid type, else the name's hint, never the browser MIME on its own) and finalizes editable text uploads into editable Yjs, chunk, and snapshot state on the source node.
- Other uploads — and editable-text uploads whose conversion fell back to the stored blob — become terminal stored files, and the host emits `files.upload.completed` to each eligible enabled plugin installation subscribed to the exact content type.
- Plugin runs track their own queued, running, failed, and terminal state. They do not use the source asset's `processingWorkId`, and they do not create output placeholders before calling the host files API.
- The first-party PDF plugin writes `<source-name>.md`; the image plugin writes `<source-name>.description.md`; the video/audio plugin writes a transcript and, for video, a summary. Outputs exist only when the matching plugin is installed, enabled, configured with required secrets, and completes the relevant write.
- Plugin `files/write` or `files/touch` calls create ordinary Markdown sibling files. Image and video flows may touch an empty output before filling it.
- Rename, move, move to Trash, and restore treat source and output nodes independently. Plugin writes derive target paths from `source.path`; do not claim the host finalizes a pre-created output by node id.
- Moving a source upload to Trash should keep the original R2 object. Delete permanently (see "Trash view and Delete permanently") and the tenant purge delete the R2 object of every `files_r2_assets` row they remove.
- Browser-side source uploads try to compress static JPEG/PNG/WebP images before `files_nodes.create_upload_node` (`files_prepare_image_upload_file` in `packages/app/src/lib/files-image-compression.ts`, shared with the rich-text editor's paste/drop upload); keep the original file when compression fails or is not smaller. Animated GIFs must keep the original blob so animation is not destroyed, but still use the image-description generation path.
- If a plugin fails, the source stays. Outputs already touched or written also stay; a missing-secret failure before the first write creates no output.
- Manual plugin reruns are supported. Keep detailed plugin execution, permissions, services, and release behavior in `../plugin-system/SKILL.md` and the individual plugin README files.

Known gaps:

- Plugin-generated Markdown outputs use the same normal editable-file lifecycle as other Markdown files after creation.

# Main Components

Main component:

- `FilesSidebar` (name retained to avoid a large route/component rename)
- `FileNodeView` owns the files route shell, sidebar panel, app-header breadcrumb, folder explorer branch, and file editor branch.

Main sections:

- `FilesSidebarHeader`
- `FilesSearchInput`
- `FilesSidebarTree`

Tree-item components:

- `FilesSidebarTreeItem`
- `FilesSidebarTreeRow`
- `FilesSidebarTreeItemArrow`
- `FilesSidebarTreeItemTitle`
- `FilesSidebarTreeItemIcon`
- `FilesSidebarTreeItemPrimaryContent`
- `FilesSidebarTreeItemPrimaryAction`
- `FilesSidebarTreeItemActions`
- `FilesSidebarTreeItemSecondaryAction`
- `FilesSidebarTreeItemSecondaryActionCreateFile`
- `FilesSidebarTreeItemMoreAction`
- `FilesSidebarTreeItemTrack`
- `FilesSidebarTreeItemPlaceholder`

# State And Behavior Flows

## Server-Driven Data

- The sidebar loads only open folders. A workspace can hold tens of thousands of nodes, and the old
  whole-tree load took seconds before the first row showed. Keep the first rows within a few hundred
  milliseconds: never make the default sidebar wait for the whole tree again.
- `FilesTreeProvider` (`lib/files-tree-context.tsx`), mounted once inside `AppTenantProvider`, has these
  attached hooks:
  - `useFolders({ folderIds, archived, pinnedNodeIds })` loads the root and each listed folder. The
    sidebar passes only the expanded folders its rendered rows have needed (see "Virtual Rows"); the
    folder view passes the open folder. It returns `rows`
    (`undefined` until the root's pages answer), `statusByFolderId` (`loading`, `more`, `done`),
    `hoistedIds`, `loadMore(folderId)`, and `sharedRoots` (the "Shared with you" group below).
    The loaded rows are built apart from the pins, so a pin that adds no row keeps the same `rows`.
  - `usePickerFolder({ membershipId, folderId, withFiles, pageSize })` loads one folder for
    `FilesNodePicker` (`components/files/files-node-picker.tsx`) with the same streams, folders
    first, then files. At the root, a reader who is not the owner also gets the "Shared with you"
    streams as `shared`. Each list returns `rows`, `status` (`loading`, `more`, `done`), and `loadMore`.
    Every file picker uses `FilesNodePicker`: the AI chat `@` mention, the rich text media picker,
    the Channels `@` mention, Attach from workspace, Save to Files, and the web file chooser.
    Its options: `select: "folder"` lists folders only, and `folderRow` adds a pick row for the open
    folder (or the root). With `select: "folder"`, that row is disabled with "You cannot add files to
    this folder" when `get_current_user_file_write_permission` refuses the open folder (one query,
    never one per row). `pickableFilesQuery` asks a batch query, at most 50 ids per call, which shown files
    can be picked and disables the rest with its reason. `leadingRows` (people in Channels) show
    before the files at the root or in a whole-workspace search. Text with no `/` searches the open
    folder, or the whole workspace at the root. Name search reads the normal and selected Move streams
    with one view and search generation. Rows appear once per node id. Show more loads each stream
    that has another page. A disabled row stays reachable by keyboard, and Enter
    on it announces the reason; opening a folder announces "Opened <path>". A locked row (a browse row
    or a search hit with `locked: true`) shows the `Lock` icon and is disabled with "You don't have
    access to this folder." (or "this file."), so a locked folder does not open.
- Each open folder loads its subfolders and its files at once, in streams of 200 rows, like the
  folder table. Subfolders come from 2 streams: the open stream (`list_tree_children`,
  `restricted: false`) and the restricted twin (`restricted: true`). Files come from the open
  stream only, because a file is never its own restricted root. Everyone reads the same streams.
  The twin gives each subfolder that is its own restricted root: an open row when the reader can
  open it, else a locked row (`locked: true`, see "Locked rows" under "Data path"). `files_tree_stream_args` builds the args of both. Rename updates
  the saved rows when its group publishes. `files_merge_sorted_streams` merges each kind in the server
  order, and a node both streams hold for a moment shows once. `loadMore` loads the stream
  that holds the merge back, subfolders first. A pager reports rows only when every stream is
  settled, because a split page drops its rows for a moment. The provider keeps the old rows until
  then.
- The sidebar asks for the next page when the last loaded child of a `more` folder is rendered. The
  effect runs again after every settled page, because a page can add no row below that last child:
  the last subfolders page adds rows above the files, and an access-filtered page can be empty.
- `pinnedNodeIds` (the selected node, a reveal request, a renamed row) load through
  `get_tree_ancestors`, which returns the node and its readable folders from the top down. Those rows
  show before their folder's page reaches them. When the top readable folder is not at the root,
  its row is hoisted to the root level. Trash pins still serve preview breadcrumbs, but the sidebar
  leaves them out of the normal tree.
- `files_INVITATIONS_ENABLED` is on. Build a site with it only after the Read grants of its deployment
  have been reissued and checked. With it on, `FilesInvitations` replaces only the sidebar group and
  stops its old streams. The picker still uses the old reader. The tree, pins, Archive and global
  search keep their own results.
  - Personal starts selected. Roles lists the member's current roles by ID. Arrow keys, Home and End
    select a tab. Search invitations matches a prefix of the saved label within the selected subject.
  - Use the Files pager with a fresh session per membership, role set, tab, role or prefix. Drop old
    ranges, splits, menus and pending opens on a change. Hide the section for owners. Show more asks
    for 50 and focuses the first added row. Only `isDone` means the end. Keep the last complete rows
    during a required split in the same scope. On removal focus a neighbor or the search field.
    Retry returns focus to the row. A role reset inside the group returns focus to Personal.
  - Buttons carry the Read grant ID in `data-shared-row-id`. Show the stored label and date. Enter,
    Space and clicks use `open_invitation`. A menu checks that ID and subscribes to the current node
    only while open. Mount actions after both checks so Shift+F10 selects the first enabled action.
    Use the authorized node for actions. Never infer a path from the invitation. A newer open or
    tree selection cancels an older reply.
- Before cutover, the "Shared with you" group (`FilesSidebarSharedGroup`) sits above the tree and lists every share
  of a member: `list_tree_shared_roots`, 3 paginated streams by `principalIndex`, pages of 50, with a
  Show more button. A share inside a folder the member can open shows there too. The group is outside
  the tree (headless-tree needs one row per node id), so its rows carry `data-shared-row-id="shared:<id>"`
  and a click opens the node. The owner and a member with no shares see no group. It hides during a
  search, which lists every match itself. It lists live shares only.
  - Its own pager: `FilesTreeSharedRootsPager` reports into its own result state in the provider, not
    into the folder results, so a group update does not rebuild the tree rows. Once the role is known,
    the owner reads no group stream (the owner has no shares).
  - Row menu: the tree row menu, opened by right click, the ContextMenu key or Shift+F10. It acts on
    that row only, with the real node id: Copy path, Copy link, Copy node id, Share, Properties,
    Move to Trash, Copy, and Paste into a shared folder. Rename, create, Cut, and expand or
    collapse the subtree are disabled. Move to Trash and Paste need `canWrite`, and Copy and Paste need an
    active share. A row does not expand inline (its children would need tree ids that clash with the tree's
    own rows). Opening it reveals it in the tree.
  - Focus: after Share or a Move to Trash Cancel opened from a group row, focus goes back to that group row,
    not to the share's tree row. After a confirmed Move to Trash, focus goes to the next group row, then the
    row before it, then Show more. When the group is gone, the tree picks a row. Show more keeps focus
    while more pages remain. Once the last page loads, focus moves to the first new row by id, but
    only when focus is still in the group or on the page body.
  - A member with no tree rows sees "No files yet." only when the group is done and empty too.
- While the root rows load, the tree shows skeleton rows with `aria-busy="true"`. They have the
  shape of real root rows: folder rows first (chevron, icon, name, and three actions, or one action
  in a narrow tree), then file rows (icon, name, one action). Each part sits where the real row
  draws it, and the skeleton fills the panel without a scrollbar, so the real rows replace it
  without moving.
- Every folder has a chevron, because an unopened folder's children are unknown. An open empty folder
  shows "No files inside"; a loading one shows one skeleton file row
  (`.FilesSidebarTreeItemPlaceholder-skeleton`) and sets `aria-busy` on its row. The skeleton row reuses
  the root skeleton's parts and sits where the first child's icon, name and More action will be.
- A locked row (`data-file-locked="on"`, class `FilesSidebarTreeItem-content-locked`) shows the
  `Lock` icon (`LockKeyhole` stays the read-only mark), muted text, the tooltip "You don't have
  access", and ", you don't have access" in its name. A locked folder has no chevron, and the arrow
  keys do not open it (`isItemFolder` is false). Click or Enter opens its node route, which shows the
  access screen. It has no drag, no drop, no rename and no create. Its menu has only Copy path and
  Properties, and Properties shows only the facts the row carries (`lockedNode`) and reads nothing.
  The sidebar reads no share state or write permission for it. The client name checks skip locked
  siblings; the server checks every name. The "Shared with you" group never has locked rows.
- Children sort folders first, then by `(sortName, name)` (`sort_children`), the folder table's
  file.name A to Z order and the tree index
  `by_org_ws_parent_archive_restricted_kind_sortName_name`. So `file2` sorts before `file10`, case
  and accents are ignored, and the raw name breaks ties. This keeps loaded pages in place while later
  pages arrive.
- Normal Files lists show live items only. Use Open Trash for deleted items. The tree and shared
  group have no Trash pagers or mixed-view toggle. This avoids extra subscriptions per open folder.
- `FileNodeView` uses the matching loaded tree node while `get_file_node_for_membership` is loading.
  Keep that query running: its returned node or `null` always wins over the tree. A node absent from
  the loaded rows stays loading until the query answers. Keep the node query able to read Trash:
  it serves previews opened from Trash or old links. Switching from the tree to the query must keep
  the same editor and draft.
- Measure the first root rows and the first rows of a big folder separately. The Playwriter Files
  reference has the timing recipe.
- Tree collection maps/sets are derived from query results (`useMemo`) and rebuilt from server data.
  A row whose parent is not loaded is dropped unless it is in `hoistedIds`.
- Loading/empty states are derived from query presence and visible IDs.

## Search

### One search grammar

Design principle (decided 2026-10-23): every search input reads the one grammar of
`shared/files-search-query.ts`. The sidebar box (`q`), the search palette and the folder table bar
(`filter`) read each token with `files_search_query_read_token`, so a token means the same in each.
An input that cannot run a token shows it as a chip with a problem that names where it works. It
never gives the token another meaning. The rules are simple so users and agents can write links by
hand.

| Token | Sidebar and palette | Folder table |
|---|---|---|
| plain words | names (the palette adds a contents preview) | not parsed |
| `file.content:"words"` | contents, workspace-wide, no folder | problem |
| `file.path:/a/b.md` | that item, alone | problem |
| `file.path:/a/*`, `/a/**` | the folder's direct children, or all under it, next to words or one filter | problem |
| `file.link:public` | yes | problem |
| `file.name:Rec*` | problem ("Type the name as plain text") | yes |
| `file.extension`, `file.size`, `file.updated`, `file.created` | problem | yes |
| metadata `v`, `*` | yes | yes |
| metadata `v*` | yes, no folder | yes |
| metadata `>=v` and the other ranges | yes, no folder | problem |
| `!file.extension:*`, `!file.size:*` | problem | yes |
| `sort_by:` | free text | yes |

`*` and `**` work only at the end of a path, right after `/`. A glob alone gets "Add words or a
filter to search inside the folder". `/*` takes words only. Both input footers show their rows of
`files_search_query_SYNTAX_EXAMPLES`, and a test parses each example in each input that lists it.

### Search box

- Shared controls live in `components/files/files-search-input.tsx`, the text shape rules in `lib/files-search.ts`, and the search hook `useFilesSearchSaved` in `hooks/files-search-hooks.ts`. Both search surfaces use them.
- The search box is `FilesSearchInput`: a combobox (`MyCombobox`, from `native-popovers/combobox`) inside a `MyInput`, with the committed filters shown as chips (`FilesSearchInputFilterChip`, a `MyChip` inside a `MyChipRow`) above the input. The chips wrap within a scroll area capped at 96px. A query is whitespace-separated tokens: a `metadata.key:value`, `frontmatter.path:value`, or `file.field:value` token is a filter, everything else is free text (a bare `status:open` is free text). The language (parser, serializer, plans) lives in `packages/app/shared/files-search-query.ts`; the `file-metadata` skill describes it and the Convex doors under "Search Box".
- The input sets `autoCapitalize="none"`, `autoCorrect="off"` and `spellCheck={false}`: keys and metadata values are exact-case, so a phone keyboard must not capitalize `status` into `Status` or correct a value.
- Search input is debounced and consumed through a deferred query value.
- While a search is active, the sidebar shows a flat list of matches (`FilesSidebarSearchResults`, a `section` named "Search results") in place of the tree and the "Shared with you" group. The tree keeps its expanded folders for when the search closes.
  - Each row shows the name and the folder that holds it; its `aria-label` is "<name> in <folder>". A `file.content` match also shows a snippet of the text around the words (`FilesSidebarSearchResults-row-snippet`). A click opens the node. The row has the tree row menu, which acts on that row only, like a "Shared with you" row: no rename, create, drag, or multi-select. Its rows carry `data-search-row-id`, and a move to Trash keeps focus in the list the same way.
  - A hit with `locked: true` (a name or path match the user cannot open) shows the `Lock` icon, a muted name, the title "You don't have access", and ", you don't have access" in its name (class `FilesSidebarSearchResults-row-locked`). A click opens its node route. Its menu has only Copy path and Properties.
  - Show more loads the next 50 and moves focus like Show more in the "Shared with you" group.
  - Search reads live items only, like the normal tree.
  - Opening a match selects it. The selected node is pinned (`get_tree_ancestors`), so the tree shows it with its folders once the search closes. A `files::reveal_node` during a search waits until the search closes.
- The free text keeps its shape rules, so users paste what they copied without learning a prefix syntax. `detect_search_query_mode` decides: a pasted app link is unwrapped into the `nodeId` search param or the `/files/<path>` splat it carries; a long lowercase alphanumeric string is a node id; anything containing `/` matches `path`; everything else matches `name`. There is no `>`/`#` prefix syntax.
- Both surfaces read the server doors `files_nodes.search_saved` and `files_nodes.search_saved_metadata` through `useFilesSearchSaved`. The parser keeps one clause plus an optional `file.path` folder. The hook turns the query into at most 2 paginated queries (`usePaginatedQuery`, 50 rows a page) or at most 2 custom-field searches:
  - Plain text: a `name` query with the folder (`file.path:/a/**`, or `/a/*` with `childrenOnly`). The palette adds a `content` query with no folder as a preview (the sidebar does not search contents for plain text). With a folder, the palette shows a static text instead of contents.
  - A `file.content:"words"` chip: one `content` query, the only list (`contentText` holds the words). Its rows show a snippet in the sidebar and the palette, cut by `search_content_snippet` in `lib/files-search.ts`.
  - A path or a node id: one `path` query with no folder (`isExact`). An exact `file.path:/a/b.md` alone is a `path` query too. `file.path:/**` scopes nothing.
  - A metadata chip: one `search_saved_metadata` action call per plan (at most 2), merged into one list (`useFilesSearchSavedMetadata`). The action runs the walk of Bash `meta search`, so its rows are a snapshot, not reactive: it runs again when the query, folder or search view changes, and a late answer of an old search is dropped. Show more sends the action's cursor (a `value_store` id bound to the search view). An answer with `_nay` shows as the list's text. `file.link:public`: one `link` query.
  - A pasted draft link sends no query: `draftNodeId` holds its id, and Enter opens it.
  - Rows are kept once per node id. A problem row (`{ kind: "problem", message }`) is shown as the list's text. A finished list at 1,024 rows shows "Showing the top 1,024 matches. Add more words to narrow the search.", the most matches one search index read returns.
  - Other query errors throw in render. There is no "Search failed" state.
  - Every `search_saved` caller sends a `savedStream` from `useFilesSavedView`: the normal stream and, while a Move runs, the visible Move view too, merged once per node id. A call with no stream throws during a Move. The node picker search (`files_merge_search_lists`) and the `file.path` folder suggestions follow the same rule.
  - Saved pagers use `useFilesPaginatedQuery`. The `saved_move_view_changed` and
    `saved_search_view_changed` errors wait for new view args. They do not retry the same old
    view. Other cursor errors restart normally.
    Native page splits and end cursors stay supported. A waiting pager cannot load another page.
    Only a first page with no fixed view or cursor and the initial pagination ID uses the query cache
    (`useCachedQueries` from `src/hooks/convex-hooks.ts`, provider in `main.tsx`). It keeps that query subscribed for
    5 minutes after its last user unmounts, so a folder revisit can use its first page at once.
    A fixed `savedStream`, `pageView` (including null), continuation, end cursor or reset ID uses
    the plain live queries. Dropping that request releases its subscription after React commits.
    Old Move views must not keep adding idle subscriptions. A first page already in the cache
    can still stay there if it later fails or becomes a split parent. This is not general cache eviction.
    One exception, decided by the user: the metadata catalog menus (Columns, the folder filter bar,
    the search box) pass `cacheSavedStreamFirstPage` for the first page they open with, and for a
    later text once it stays the same for 1 second. So a menu opens again with its rows and no
    skeleton, also with text left in its box. Text typed quickly stays live: the cache stops keeping
    new idle queries once 250 are idle, and a page for every typed prefix would take the folder's
    place. An old Move view leaves only these few pages idle, for up to 5 minutes.
    An ordinary cursor error takes a new ID. The folder view reads its own queries (sort, README, drafts,
    write permission, selected node) through `useCachedQuery` too. Per-row queries stay on the
    plain `useQuery`: the cache keeps at most 250 idle queries, and the rows of a big folder would push
    out the folder's own queries.
- How the server answers: one clause plus an optional folder, one `.paginate()` per call, saved and active rows only, each row `{ kind, nodeId, path }`. `name` reads the `files_nodes.search_name` text index; a folder adds one `ancestor<folder depth>` equality from the folder's saved row, so it must be 12 levels deep or less. `childrenOnly` adds `ancestor<folder depth + 1>` equal to `undefined` (`ancestor1` at the root), so it keeps the direct children and needs a folder 11 levels deep or less. `content` reads committed chunks only and takes no folder. A custom-field plan goes to `search_saved_metadata` instead: `eq` and `exists` walk the folder area by area and never read under a locked folder; `prefix` and `range` take no folder and read the open area only for a member (the access-control skill, "The walk"). `path` is an exact, case-sensitive path or a node id. `link` pages `files_share_links` (at most 500 per workspace). The folder is resolved from its exact path on the server and checked with `files_tree_db_get_readable_node` in `files_tree_db.ts`; a missing or unreadable folder, or one deeper than 12 levels, comes back as the only row of a done page: `{ kind: "problem", message }`. A text search page that grew past 100 rows throws `convex_invalid_cursor_error`, and the hook starts again from page 1.
- Guests (members who cannot open the workspace root) search only inside a folder shared with them. A name search or a custom-field search with no folder comes back as a problem row, and the list shows its text: "Guests can search names only inside a folder shared with them. Open that folder, or add it to the search, like file.path:/tasks/**" or "Guests can search custom fields only inside a folder shared with them. Add the folder to the search, like file.path:/tasks/**". The node pickers show the same name text for a whole-workspace search, and a guest's `file.path` folder suggestions are empty, so they type the folder path. The rule and its reason are in "Guest search limits" in the `access-control` skill.
- While the first page loads, the list shows "Searching…". A finished empty list shows "No files match your search." in the sidebar and "No matching files" in the palette. A trashed node never matches.
- The free text loses its quotes before `detect_search_query_mode`, and a text of quotes alone matches nothing.
- The suggestion `useQueries` argument objects are wrapped in `useMemo` on purpose: `useQueries` resubscribes on object identity and calls setState during render, so a fresh object every render is "Too many re-renders".
- Suggestions: while the box is focused, the popover lists keys from `files_metadata.list_search_fields` (paged and subscribed through `useFilesMetadataCatalogPages`; each key row is one qualified key such as `metadata.status`, with a short value-kind hint; paging, held rows, Show more, no-match rows and Retry are in the `file-metadata` skill, "Suggestions"), the `file.*` fields from `files_search_query_FILE_FIELDS`, `file.path`, `file.content` and `file.link` (each row shows only its key, the same text the chip shows; there is no second label), and values from `list_search_values` (or `true`/`false` for a boolean key, `* (any value)`, `public` for `file.link`, and folder paths for `file.path`; folder paths come from `search_saved` with `{ kind: "name", nodeKind: "folder" }`, found by the words of the last part of the typed path, and a folder is listed when its path contains the typed text without the leading slash the filter adds, so `tasks` lists `/projects/tasks`; a picked folder writes `file.path:<folder>/**`). Picking a key writes `key:` into the input; picking a value commits the chip. The final token comes from `files_search_query_typing_token`, so a quoted value with spaces still gets value suggestions. Key rows match the start of the key, ignoring case: `st` asks for `frontmatter.st` and `metadata.st`, and `meta` lists every `metadata.` key. When a plain word starts no key, the list shows every key and a picked key is added after the words. A typed `file.path` value is read as a folder path (`tasks` lists `/tasks`). Any other `file.*` key is a chip with a problem, for example `file.name:x` gets "Type the name as plain text.". Metadata value rows match the typed prefix in exact case, the same rule as the server range, so a row never shows for a prefix the server will not confirm; `true` and `false` come from `get_search_field`, not from a page; file value rows ignore case, and a picked row writes the stored value. Only the organization owner gets metadata key and value suggestions. Anyone else gets the keys their typed text names (`status` gives `frontmatter.status` and `metadata.status`), `*`, `true` and `false` as values, and a hint: "Type a field name, like metadata.status, then a value." for keys, "Type the value to match, like open." for values; the browser calls no suggestion door for them. A plain word they type is never "unmatched" (only the catalog can tell), so the list offers the keys that word names, and picking one replaces the word. To keep a word and add a filter, they type a space after the word first (give-up, decided 2026-12-13) (`file-metadata` skill, "Suggestions"). The `file.*` rows still work for everyone. A short hint sits below the list. The expandable Filter syntax section shows the search rows of `files_search_query_SYNTAX_EXAMPLES`.
- Keyboard: Enter commits the typed filters, or opens the top match when only free text is typed. Space commits the complete filters typed so far, but only when the caret is at the end of the text, because the commit rewrites the whole text; a filter with a problem stays in the text next to the free text, so the user can fix it. An open quote is closed on commit: `metadata.assignee:"Denys` becomes the chip `metadata.assignee:"Denys"`. A key pressed while an IME composes text (`nativeEvent.isComposing`, or Safari's `keyCode` 229 on the key that ends a composition) is left to the composition. Removing a chip re-parses the chips left, so a chip that broke the one-clause rule becomes valid once the other clause is gone. Escape closes suggestions and keeps the text and chips. Ctrl+Space reopens suggestions without changing the text or selection. Plain typing and Space do not reopen a dismissed menu. Backspace on an empty input focuses the last chip's remove button; after a removal the chip row moves focus to the next chip, else the previous one, else back to the input. The chip row comes before the input in the Tab order. Tab from the input reaches Add search filter, then Clear. A filter the parser cannot run becomes a chip on Enter, with the `-invalid` class, a `title`, and an `aria-describedby` reason; it matches nothing.
- The sr-only `role="status"` line reads "Added filter …", "Removed filter …", or "Filter … cannot run. <reason>", followed by "Searching…" or "N matches". While more pages can load, it reads "N+ matches".
- Chips show a muted key and a separate value. A file field shows its key, such as `file.path` or `file.link`, with no short label. Negation, ranges, and quoted values stay visible; the raw token remains in the URL, hover title, and remove-button name.
- Suggestions use `MyComboboxPopover` with the shared `MyFloatingSurface` colors and border. Menu content padding belongs inside the scrolling list, so no padding sits to the right of its scrollbar. Rows and separators use the alternative base color scale.
- Both search inputs show fields on entry. Returning from chips, suggestions, or the global result list keeps the menu state. Add search filter and Ctrl+Space open the same suggestions. Opening the menu leaves the query unchanged. A matching field prefix is completed; otherwise choosing a field adds it after the plain search text. Choosing a key keeps the menu open for values; committing a filter closes it. The visible summary shows the match count or the loading state. Clear search removes the text and all chips, closes suggestions, and returns focus to the input. Invalid filters show their reason below the summary.
- The top section uses content height so wrapped chips cannot overlap the tree. Keep the chip area's height cap so a long query still leaves room for results.
- Sidebar Enter: a pasted link opens its target, and a typed path with no filters opens the path route at once, so it can resolve a private draft (keep the typed case for that exact lookup). Otherwise Enter opens the node an exact path or id names, or the only row of a finished search. While the input is ahead of the deferred query or the first page is loading, `onSubmit` returns false and the status line reads "Still searching. Press Enter again when the results are in". The tree's scoped rename `Enter` hotkey is separate and must keep working.
- `Mod+K` (registered in `FileNodeView`, `ignoreInputs: false`) opens the files sidebar if closed and focuses the search input through the global `app_files_sidebar_search` id on the `MyInput` wrapper. `MyComboboxInputControl` owns its own generated id for the combobox wiring (label and `aria-controls`), so the global id cannot live on the control.
- The files route's `q` search param mirrors the search box both ways. The router reads search params as JSON, so a hand-typed `?q=2026` arrives as a number; the route turns a number or a boolean back into text before the length cap. A pasted app link whose path holds a raw `%` (`50% off.md`) is plain text: `url_parse_file_link` answers null instead of throwing from `decodeURIComponent` inside the render. The box serializes the chips' raw tokens plus the text with `files_search_query_serialize`, so the URL holds exactly what the user typed and seeds the chips on mount. It seeds the box on mount (the path route's not-found panel uses that: its "Search for <name>" button searches the last name of the missing path), and the box writes back to it through `FilesSidebar_Props.onSearchQueryChange` → `FileNodeView.handleSearchQueryChange` → `onNavigateSearch(..., { replace: true })`. The write is already debounced by `FilesSearchInput`; do not add a second timer. `replace` keeps a whole typing session on one history entry, and an empty query drops the param instead of leaving `?q=`. The route caps `q` at 2000 characters (`.catch(undefined)` drops a longer one), and the parser runs one clause plus one folder, so a shared link cannot start more than 2 search queries.
- External route changes update the mounted sidebar and its input. The sidebar tracks the last route value. The input compares incoming queries with its debounced value, so its own URL writes do not reset text still being typed.
- Every link into the files route must preserve `q` with the functional form `search={(prev) => ({ ...prev, nodeId, view })}`. The sidebar stays mounted with its box filled across those navigations, so an object literal would silently desync the URL from what the user sees. This covers the sidebar header title, the breadcrumb's Home link and folder crumbs (saved and pending), folder-explorer rows, and the pending-changes panel.

## Global Search

- The header search and `Mod+Shift+F` open `FilesSearchPalette`. Chips wrap above the shared input.
- It reads `useFilesSearchSaved` with contents on (see "Search"). Saved and active rows only. An invalid chip blocks results.
- Plain text shows two lists, "Names" and "Contents". Each is a `role="group"` named by its label, with its own count ("N+ matches" until the list is done), problem text, and Show more (`FilesSearchPaletteGroup`). Show more keeps focus on itself while more pages remain, then moves it to the first new row. A content row shows a snippet around the first word.
- A locked hit (`locked: true`, class `FilesSearchPaletteGroup-item-locked`) shows the `Lock` icon, a muted name and the title "You don't have access". It has no snippet, and Enter or a click opens its node route.
- With a folder, "Contents" shows "Contents search does not work inside a folder. Remove the folder to search contents."
- A path, a node id, a `file.content` chip, a metadata chip, or `file.link:public` shows one list, "Matches". The rows of a `file.content` chip show a snippet. A pasted draft link shows "This is a link to a draft. Press Enter to open it."
- Enter opens the first "Names" row (or the one exact match), or the draft of a pasted draft link. It waits while the debounce runs or the names list loads.
- Suggestions open on entry, with the same Escape, Ctrl+Space, and filter-button behavior as the sidebar. After dismissing suggestions, ArrowDown from the input focuses results. ArrowUp from the first result returns to the input. Enter opens a result. Escape closes suggestions first, then the modal.
- “Use filters in sidebar” transfers chips into route `q` and opens the tree. Plain content text stays in global search because the sidebar matches names and paths.
- The result list scrolls separately from the input. Chips are capped at the smaller of 96px and 20% of viewport height. On short screens, the sidebar action replaces the keyboard hint. While a list has more pages, the footer reads "More matches may be available · Add more words to narrow the search".

## Path URLs And Copy Actions

- Saved URLs use `/w/:organizationName/:workspaceName/files?nodeId=<id>&view=<view>&fileView=<fileView>`. `view` is the editor mode; `fileView` is any other View pick, such as `details`, `browser`, or a plugin view. Links may leave both out: the file view writes the node's default into the URL with `replace` once the node's type is known. Private URLs use `pendingNodeId=<id>` instead. Links clear the other id, `view`, and `fileView`, and preserve `q`. Last-open storage keeps `{kind,id}` per membership; a missing private target never falls back to a saved lookup.
- `/w/:organizationName/:workspaceName/files/<path>` is an entry format only. The splat route `routes/w/$organizationName/$workspaceName/files/$.tsx` calls `files_nodes.get_visible_target_by_path`, then replaces the URL with the matching tagged id route. `view` and `q` ride along.
- Only a resolved `null` renders the not-found panel. `undefined` still means loading, so a cold pasted link must not flash not-found.
- Path lookup is exact and case-sensitive. `get_visible_target_by_path` first calls `get_visible_entry_by_path` with no overlay user: a readable saved row at that path wins. Only when there is none does it call it again in the owner's current view, which includes private entries and proposed moves. So after a draft move of `/a/x.md` to `/b/`, both `/files/a/x.md` (the saved row) and `/files/b/x.md` (the draft) open the file. An unreadable saved row does not open. Then the route asks `files_nodes.get_path_access_for_membership` (only after that `null`): `locked` (the item exists but the user cannot open it, or the path is below a folder they cannot open, whether the name exists there or not) shows "You don't have access to this item" with no search link; `missing` (nothing there, under a readable folder) shows "File not found". The node view does the same for a node id with `files_tree.get_file_node_access_for_membership`: a locked node shows the same access screen and stays, a missing one goes Home. Both answer only the status, never a name. The folder picker says "You don't have access to <path>." for a locked folder path. A hand-typed `/readme.md` for a stored `README.md` misses on purpose and recovers through the not-found panel's search link. Do not add a case-insensitive server fallback.
- Canonicalize a splat with `path_extract_segments_from`. Do not use `files_get_normalized_node_path_segments` for lookups: it is the create/rename normalizer and rewrites characters, which would resolve to a different file.
- `get_visible_target_by_path` uses the same owner, tenant, and read checks as direct target lookup. Private parent paths disappear when destination read access is lost.
- Three copy actions, all multi-select aware in the sidebar and joined with newlines: Copy path (sidebar row menu, breadcrumb menu, and the Share dialog) copies the plain path for pasting into search or an AI chat message; Copy link (same three places) copies the absolute `?nodeId=` URL built from `url_path_file_by_node_id`, so a shared link survives rename and move; Copy node id (sidebar row menu and the breadcrumb menu) copies the bare id. The breadcrumb has no copy buttons, only these menu items on the current crumb. A pending entry's crumb copies its pending path and the page URL. The Share dialog shows the exact path and link text in its "Path and link" section, with a copy button for each. Every Copy path action uses `CopyPathIcon` (`src/components/copy-path-icon.tsx`).
- Copy link deliberately does not emit the readable `/files/<path>` shape. That shape has no in-app producer: it exists so a hand-written or externally generated path can be opened, and the sidebar search still unwraps it when pasted.
- The open node's breadcrumb crumb is a menu button: Reveal in sidebar (sends `files::reveal_node`; the sidebar expands the folders above the row, scrolls to it and focuses it), Duplicate tab (`window.open` of the current URL), Copy node id, and Move to Trash (only when the node can be trashed). A trashed node's menu has no Reveal in sidebar, because its row is hidden from the tree. A pending entry's menu has Duplicate tab and Copy node id.
- A pending entry's breadcrumb links its saved parents by `nodeId` (from `get_file_pending_target`'s `savedParentId`) and its pending parents by `pendingNodeId` (from `requiredParents`), root-first, then the entry itself. Folder crumbs are shortened with `…` when the row is too narrow; `aria-label` keeps the full name.

## Saved-only lists

- The rule: the UI lists (folder table, sidebar, search box, pickers) show saved files only. The
  agent's bash tools also read the user's drafts. Drafts show to the user in the Pending tab, in the
  draft folder view, and when one draft is opened by its link.
- Why: a list page is one index range, and every member reads the same index. One shared index
  cannot leave out the rows one user moved or deleted in a draft, or add the rows that user created,
  without reading and dropping rows (a scan). Reading drafts on top of saved rows (the overlay) costs
  extra reads for each draft, so only the agent pays it.
- So a saved row with a draft move, rename, or delete on it looks normal in the folder table, and a
  draft create does not show there.
- The folder table and the sidebar (`list_tree_children`, `list_tree_children_sorted`,
  `list_tree_shared_roots`) follow this rule now. The search box and the global search palette read
  `files_nodes.search_saved`, and their key and value suggestions are saved-only too (see "Search"
  and "Global Search").
- One exception: the folder table's draft hint (`files_tree.has_drafts_in_folder`) asks whether
  the user has a place or a hide in the folder. It lists no draft (see "Table UI").
- The agent's depth listings (`tree -L N`, `find -maxdepth N`) open one folder at a time through the
  same draft-aware `children` listing as `ls`, so they show drafts and read nothing below the depth.
- Code that keeps a list saved-only says so in a short comment that points here, like
  `// Saved rows only: UI lists never show drafts.` in `list_tree_children_sorted`.

## Folder Contents

The home and saved-folder table (`FileNodeViewFolder`) is sorted and paged on the server, and it
shows saved rows only (see "Saved-only lists"). A private folder (`FileNodeViewPrivateFolder`, the
draft folder view) lists its children in raw name order (see "Draft folder view"). The agent's `ls`
and `find` also keep raw name order.

### Sort rules

- Sort by one field (`files_sort_MAX_CLAUSES` is 1): `file.name`, `file.updated`, `file.created`,
  `file.extension`, `file.size`, or any `metadata.*` / `frontmatter.*` key. A sort is still a list
  with one clause, so saved docs keep their shape. Each field has one name. The key, the column
  label, the sort label and the chip all show that same text. The extension field id is
  `extension`; the Convex column `lowercaseExtension` and its indexes keep their names. Folders
  always come first.
- There is no multi-sort. Each table stream reads one index range, and an index orders by one
  field. A second field would need a scan; it waits for the search engine.
- The row key ends with the name, so equal values sort by name in the same direction. Equal
  file.created times keep the index order.
- A file with no extension and a file with no known size have no value. In a file.extension or
  file.size sort they come last, by name A to Z, in both directions. Folders have no extension and
  no size: a file.extension sort puts them in that last group, and a file.size sort lists them by
  name A to Z.
- A metadata sort shows only the rows that have the key. The table says "Rows without <key> are
  hidden." Finding the rows without a key would need a scan.
- Metadata values sort by `files_sort_value_key` in `packages/app/shared/files-sort.ts`. The key
  keeps the type of the stored value: a stored number sorts as a number, a stored boolean as a
  boolean, and everything else as text. One field orders as numbers, `false`, `true`, then text;
  descending is the exact reverse. A quoted `"850"` is text and sorts with the text values. A list
  sorts by its first item. The raw name breaks ties, so the order is total. The full rule is in
  "Folder Table Sort Keys" of the `file-metadata` skill.
- Text values use `files_sort_text_key`: case and accents are ignored, and digit runs compare by
  value (`file2` before `file10`). Known limits of text sort: dates sort in time order only when
  they use the same format and time zone, and locale alphabets are not handled (Swedish `å` sorts
  with `a`, not after `z`).
- `file.extension` uses its raw lowercase extension. Dates and file sizes use numeric values.
- The column options menu sorts: each of its two Sort items sets one field and one direction. It
  writes the sort into the URL as a `sort_by:` token (see "Table filter and sort bar").
- While a filter is on, the filter fixes the order (see "Table filter and sort bar"). The table then
  sorts only in that order, in either direction.

### Saved sort

- Each folder, and the root, has one saved sort in `files_folder_sorts`, shared by every member.
  `files_folder_sorts.get_folder_sort` returns `{ sort, canSave }` with file.name, A to Z filled in when
  there is no sort doc, or null when the caller cannot read the folder. A grant-only member at the root
  gets file.name, A to Z and cannot save. Saving the file.name asc default deletes the sort doc.
  `set_folder_sort` refuses more or fewer than one clause with "Sort by one field." and a field
  that cannot be sorted with "This field cannot be sorted." The stored field for file.extension is
  `extension`.
- `get_folder_sort` reads the saved sort as it is and throws "Invalid saved sort." on a doc with
  more than one clause. Only `set_folder_sort` writes these docs, and it refuses more than one.
- A filter never writes the saved sort. Removing the filter brings the saved sort back.
- The table waits for the saved sort before it loads rows, so it never loads by name and then sorts
  again.
- A sort in the URL (a `sort_by:` token) wins over the saved sort. With no sort token the table uses
  the saved sort. A writer (`canSave: true`) sees "Save sort for everyone" while the URL has a sort.
  It calls `set_folder_sort` with the URL sort and shows the toast "Sort saved for everyone." The
  tokens stay in the bar after the save. A failed save shows "The sort could not be saved. Try
  again." Other members' tables follow the saved sort live.
- A reader (`canSave: false`) gets the same bar and column menus, but no Save button. The sort lives
  only in their URL. A different folder starts without it. Who may save is in the `access-control`
  skill.
- The sidebar always lists children in file.name A to Z order (`list_tree_children`). Its order is
  separate from the table's sort.

### Data path

- The two directory doors (`list_tree_children` and `list_tree_children_sorted`) take
  `stream: "normal" | "cohort"`. Each checks folder access,
  then reads one exact parent anchor in `files_saved_places`. A folder with no anchor never
  reads the workspace Move slot. A folder with an anchor reads the slot's selected side.
- Every directory page returns `directoryView`, null when idle, else `{ cohortId, view }`. A continuation
  or split child sends that tag as `pageView`, beside its unchanged native cursor.
- The tree, picker and ordinary folder table start the normal streams together. A first-page
  Move tag starts the cohort streams for the same kind and segment. Pin their first page to that
  tag too. Convex can replay old bounds on a live first page, so one subscription must keep the
  same index range. An idle folder needs no cohort request. Opening a folder during a Move
  needs one more round trip. Field mode keeps its parallel streams and its own index view.
- Both directory readers, `list_tree_shared_roots` and the two Pending lists accept
  `reportViewChange: true`. After checking access, they return `viewChanged: true` for a known
  stale view before paging. Custom-field pages use their own range view and skip this marker.
  Ignore the marker's rows and cursor. Wait for a new tag or generation
  on a pinned cohort or fixed stream. Restart a stale normal directory page without bounds.
  Keep real errors and refusals separate. Older callers still get the existing cursor errors.
- First deploy the server that accepts the flag and checks the first cohort tag on both directory
  readers. Then deploy the marker responses, then the UI. On rollback serve the old UI and keep
  the compatible server until new tabs close or reload. It sends the old typed errors for stale views.
  A server that rejects the flag breaks open new tabs.
- `useFilesPaginatedQuery` checks tags across pages and split children. A mismatch or native
  InvalidCursor starts a fresh pagination ID and refills the requested rows. Tree, table and picker
  streams merge only matching tags. They keep their last complete rows while new pages load.
  After a Move or deletion, Files lists may briefly show a name or location the user saw before,
  even if access changes. Once the work settles, lists must update automatically without a reload.
  The server must check access on every read and write and must not reveal new data after access is lost.
  Search, Shared roots and action cursors keep their existing global view rules.
- `files_tree.list_tree_children_sorted` pages one stream of one folder: one `kind` (folder or
  file), one `segment` (`value` or `missing`), and `restricted` (the open children, or the children
  that are their own restricted root). Each stream is one index range, read with one `.paginate()`
  and the client's `numItems` (at most 200). There is no scan, no work limit, no custom cursor, and
  no sort limit. It reads saved rows only, on purpose (see "Saved-only lists").
  - Args: `sort` is one clause, the filter's order when a filter is on, else the table sort.
    `filter` is one filter or null. `namePrefix` is the `name starts with` value next to an "is"
    filter, else null; a `name starts with` alone is the `filter`. A sort that is not the filter's
    order (`files_table_filter_order_field`), a `namePrefix` next to a filter that cannot take it,
    or a bad page size throws "Invalid table filter or page limit."
  - Both streams read only when the caller can read the folder (the root needs workspace read).
    No row is dropped after paging (except the custom-field case below), so a page is full.
  - The open stream (`restricted: false`) reads the rows with `isRestrictedScopeRoot: false`. A row
    whose scope pair (`restrictedScopeNodeId`, `extendedScopeNodeId`) equals the folder's, or that is
    its own extended root on top of the folder's pair, needs no check. Any other row (a scope job
    that has not reached it yet) is checked; the checker caches each scope, so each pair costs reads
    once.
  - The restricted twin (`restricted: true`) reads the children that are their own restricted root,
    for every reader. Each row is checked.
  - Locked rows. A row the caller cannot open comes back with `locked: true` and only `_id`,
    `_creationTime`, `parentId`, `name`, `path`, `kind`, `contentType`, `lowercaseExtension`,
    `contentByteSize`, `updatedAt` and `archiveOperationId` (`files_tree_locked_row_fields`). It has
    no metadata, no updater and no members. An open row has `locked: false` and the full row. This
    is the same for `list_tree_children` and `list_tree_children_sorted`
    (`files_tree_db_get_list_rows`). The tree queries always check as a person, never as a plugin.
  - Every row must match its stream: the reader's organization and workspace, right parent, active,
    and both `isRestrictedScopeRoot` and `restrictedScopeNodeId === _id` equal to `restricted`. A
    metadata row's field doc must also copy the node's `sortName`, `name` and kind. A mismatch
    throws `should_never_happen`, because a stale copy would put a row in the wrong stream or the
    wrong place.
  - Only a file.extension or file.size sort with no filter has a `missing` segment (rows with no
    value, by name A to Z). A file.size sort reads folders by name in the `value` segment. Any other
    `missing` request gets an empty, done page. A metadata sort has no `missing` segment.
  - Every row carries `sortKey: { parts: [key], nameKey }`. The key is the index suffix:
    `[value, sortName, name]`, `[_creationTime]` for file.created, `[sortName, name]` for
    file.name, and null for a row with no value or a folder in a file.size sort. Metadata cell
    values come from a separate checked query, not the sort payload. Name, size, dates and
    extension show on a locked row too, so a locked row sorts by them like any row.
  - A custom-field sort. Only the owner reads the restricted twin by value: the values decide the
    order, and other readers may not see them. Every other reader gets the twin in name order with
    `parts: [null]`, so these rows form a trailing group after every value row, by name A to Z. In
    the open stream, a row that comes back locked (scope job lag) is left out, because its value
    would give away its place.
  - A custom-field filter. A non-owner's twin is refused (an empty, done page). They read the share
    streams below instead, so a locked child's value never changes the rows, the page size or the
    cursor.
  - Indexes: file.name `by_org_ws_parent_archive_restricted_kind_sortName_name`, file.updated
    `..._kind_updatedAt_name`, file.created `by_org_ws_parent_archive_restricted_kind` (creation
    order), file.extension `..._kind_ext_sortName_name`, file.size `..._kind_size_sortName_name`. A
    metadata key reads committed field docs on `files_metadata_docs`
    `by_org_ws_source_archive_docKind_field_parent_restricted_sort` (4 MiB `maximumBytesRead`),
    then a saved node load per row, including its content head for a file.
  - Page guards. A reactive rerun has no row cap, so a page can grow far past `numItems`. A stream
    with reads per row returns no rows and `pageStatus: "SplitRequired"` (with Convex's
    `splitCursor`) when its page passes its guard, or when Convex already marked the page for a
    split. It does this only when Convex gave a `splitCursor`; without one it returns the page as
    read. `usePaginatedQuery` then splits the page. Guard = floor(3,000 / index ranges read by the worst
    row), or lower. An owner restricted row uses the cached owner check and checks its scope is live:
    1 read, with the conservative guard 1,000. A member's restricted row reads up to 16 ranges
    (shared with their second role, with an old plugin grant): guard 187
    (`TREE_RESTRICTED_MEMBER_SPLIT_GUARD`). An open row reads nothing when it has the folder's
    pair. A row the scope job has not reached gets the full check: up to 7 ranges (its own "Add
    people" root, read through a second role), or 8 for a file including its content head: guard 375
    (`TREE_OPEN_SPLIT_GUARD`). Move rows load their saved placement and content head too: at most
    18 reads, guard 166; an owner's restricted Move row costs 7, guard 428. These guards cover the
    tree and built-in table sorts.
  - Metadata sorts load the node separately from the access checker. An ordinary open file costs
    10 reads, and a published Move file costs 18: guard 166 (`TREE_METADATA_OPEN_SPLIT_GUARD`).
    Owner restricted metadata rows cost at most 7: guard 428. Both metadata streams use these Move
    costs, since normal field docs can still point to reserved nodes before Move copies them.
    `files_tree.budgets.test.ts` measures real queries with 1 and 6 files, then checks the full-page
    cost at the actual guard. Keep these tests small; they need no large folder fixture.
  - A guard shrinks by the ranges the call already used before the page (`db_shrink_split_guard`),
    plus one range for the page query itself. Choose the stream's base guard before shrinking it.
    An open stream first checks the folder's write access (`db_open_split_guard`): its rows reuse
    that answer, and the shrink counts it. Under
    a 500-deep chain, 200 such lagging rows come in pages of 59, each about 2,821 ranges.
  - One file checker serves the whole query (`reader.checker` from `files_nodes_db_get_tree_reader`,
    made by `access_control_create_file_checker`): the folder check, the locked-row checks and the
    write checks share its node and root reads. Under a 500-deep extended scope chain the open
    stream reads about 2,526 ranges (3,031 with a separate write checker); a test keeps it under
    3,000.
- `useFilesSortedChildren` in `packages/app/src/hooks/files-search-hooks.ts` merges it all:
  - Per segment, folders read two streams per source: the open stream and the restricted twin,
    each from the normal and the cohort source. Files read the open stream only: a file is never
    its own restricted root, so the client never asks for a file twin. Each stream uses
    `useFilesPaginatedQuery`, with pages of 100. Every reader reads the same streams; there are no
    per-reader share streams.
  - **Field mode** (a `metadata.*` or `frontmatter.*` sort or filter, detected with
    `files_table_metadata_field`, an "is" filter sorted by name included). A custom field sorts and
    filters files only, for every reader. The file segment reads the field order with the open
    stream only: a file is never its own restricted root, so there is no file twin, and the server
    refuses a folder or twin stream with a custom field ("Invalid table filter or page limit.").
    The folder segment reads every folder by name, A to Z, open and twin (locked folders show as
    locked rows), with the `file.name` prefix as a name filter. Its merge uses the name order, not
    the file order, so a descending field sort cannot reorder the folders.
  - **Two lists in field mode (decided 2026-12-14).** The hook returns the files in `rows` and the
    folders in `folders`, each with its own wanted count, held rows, `isBusy`, `isDone` and
    `loadMore`. The view shows the files first, with "Show more files" and "Show fewer files", then
    a "Folders" heading and the folders, with "Show more folders" and "Show fewer folders". Ordinary
    mode has "Show more" and "Show less". Each list has its own five-row preview. Why: the
    field applies only to files, so files are what the user looks for, and one match must never
    wait behind thousands of folders. Google Drive also shows folders and files in separate
    sections. Ordinary mode keeps one list, folders first.
  - **Field pagers read the range view.** A field pager's `directoryView` is the range view of its
    own field range (`files_saved_index_db_get_range_directory`), not the workspace view. A save or
    Move in another folder or field leaves it alone, so Show more keeps its rows. Only the cohort
    source checks the view; the normal source reads the same index range in every view.
  - **Pair rule.** Every active stream of one list must report exactly the same `directoryView`,
    null included, and a stream with no reply yet is not settled. A list holds either Move view
    reads or the two sources of one field range, never both, so the one rule covers both.
  - **Refusals.** A refused page answers `refused: true` (first page) or throws
    `listed_folder_refused` (a page with a cursor). `useFilesPaginatedQuery` then drops every later
    page and pending split and keeps one open first page; it also saves each page's end when it
    adds a page and resets when two pages do not join, so no row falls between pages after access
    comes back. The saved-end copy asks with the new page's `pageView`, `null` included, because
    the server refuses a page with an end but no view. The table, the tree folder pager and the
    picker clear that folder's rows at once on `refused`, and keep their wanted counts. At the root,
    `get_folder_sort` also answers `refused: true` to a member who cannot open the root. That
    answer can change the sort in the same update, before the new list requests answer, so the table
    clears on either signal. Held rows show only for the same list type: the mixed list of ordinary
    mode never stands in for the files list of field mode.
  - `files_merge_sorted_streams` merges the streams of one segment. A row shows only when every other
    stream that is not done has loaded strictly past it (`files_sort_compare`, then the stream
    order). Otherwise that stream's next page could still hold a row that sorts before it. The
    stream whose loaded rows end first loads next.
  - Segments show in order folders/value, folders/missing, files/value, files/missing. A later
    segment shows only after every earlier one is done, so the next folder page never pushes
    files down. A missing segment starts once both value streams of its kind are done, and stays
    started for that sort.
  - The hook loads pages until it has the rows the table wants. `loadMore()` asks for 100 more
    than the larger of the wanted count and the shown rows, so a click during a refill never
    shrinks the count. A Move view change keeps that requested count. A new folder, sort or filter starts one page.
  - A node in two streams (for a moment right after it became restricted, or in both sources
    during a Move) shows once.
  - While a new sort or a page loads, the last settled rows stay, with `aria-busy="true"` on the
    table. `rowsSort` and `rowsFilter` keep the sort and filter of the shown rows; the header
    arrows already show the requested sort. With no rows to keep (the first load of a folder), the
    table shows five skeleton rows at once, with no delay, and no header arrow until the first rows
    answer, because the saved sort may still be loading. `fieldMode` is true in field mode.
  - No draft enters the table: no private rows.

### Table UI

- Default columns are `file.name`, `file.updated_by`, `file.updated`, then Actions. The Actions
  header shows no text: its name lives only in `aria-label="Actions"`. Columns may show
  `file.created`, `file.extension`, `file.size`, and qualified `metadata.<key>` / `frontmatter.<path>`
  fields. `file.name` and Actions stay visible. A column shows its field name as its label, with no
  second label ("Date created", "Type" and "(metadata)" are gone). One shared helper,
  `files_folder_table_query_field_text`, gives that name.
  Allow at most eight data columns, including file.name. Actions is outside that count.
  Sorting a hidden field does not show it.
- The toolbar holds the filter and sort bar (`FileNodeViewFolderFilterBar`), then "Save sort for
  everyone" (writers, only while the URL has a sort), then the Columns icon button.
- The Columns popover uses visible labels and native checkboxes, grouped as Built-in and
  Metadata. For the organization owner, Metadata lists the saved keys on the direct children from
  `list_folder_fields`, which reads the catalog's `parent` family plus the restricted twin
  (`restricted: true`, the `parent_restricted` family) (`file-metadata` skill, "Folder Table Fields").
  Anyone else adds a column by hand: the search box says "Add a column by field name", Metadata lists
  the fields the typed text names (`status` gives `frontmatter.status` and `metadata.status`) as
  normal checkboxes, and a status line says "Type a field name, like metadata.status.". The browser
  calls no folder key door for them. For the owner, search sends the
  text as a key prefix
  to the server (start of the key, ignoring case, like the search box); the short Built-in list still
  matches locally, anywhere in the name. Show more fields loads the next page. Rows of an older text
  stay, disabled. With no rows to keep, the menu shows one skeleton row per Built-in row and per
  chosen key, then all real rows at once ("Loading skeletons are all or nothing" in the `ui-design`
  skill). A failed read keeps the Built-in rows and shows "Fields could not be loaded" and Retry. A chosen key that the page lacks stays listed and removable.
- Column choices live only in the URL `columns` param, like `name,updated,metadata.stage`, so a link
  or a reload shows the same columns. No param shows the default columns, and Reset drops it. Each
  change adds a history entry, so Back undoes it, like a committed filter token. Opening another node
  drops the param with `filter` and `view_q`, so every folder opens on the defaults. The route cleans
  a hand-edited value with `files_table_columns_param_clean`: unknown and repeated fields go, `name`
  is added, and at most eight stay.
- Cells read their own row facts or `files_metadata.get_field_values`. Every row is saved, so cells
  show committed values, also while the owner edits pending text. Lists show the first plain
  value. Only a checked missing value shows `—`. Loading, deferred, and failed reads have real text.
  Retry values belongs in Actions, so it does not open the row link.
- A `file.updated_by` cell reads `users_anagraphics.get_anagraphic` for the row's updater and shows
  `files_table_updated_by_text`: the name, or "Unknown" when no name is found. It shows
  "Loading…" with the `loading` state until the query answers, never the raw user id.
- `files_updated_by_docs` keeps one updater sort doc per file node with a real user updater: its
  parent, kind, name, Trash id, restricted-root flag and the updater's name key. Nothing reads
  it yet; the updater sort comes later. Every node write calls `files_updated_by_db_sync_node`
  after it: insert, move, move to Trash, restore, restrict, the member create door, the content writers
  in `files_nodes_content.ts` and the R2 text finalize. Hard delete removes the doc. A name change
  runs `internal.files_updated_by.drain_user_name`, which patches the user's stale keys in
  batches, so the key can lag behind the name a cell shows.
- Metadata display keeps at most 100 active targets and 700 value page descriptors. One observer
  uses the editor scroll box with a 400px vertical margin. Focused rows come first, then visible
  rows, then nearby rows. Scrolling and resizing update that order. Offscreen payloads are dropped.
  This bound covers cell display only; field discovery reads every loaded shared row.
- An empty readable folder keeps its toolbar and header, so the Columns menu can set it up before
  the first item. "This folder is empty" shows only after every stream is done without an error,
  with no filter and a built-in sort. It shows inside the table frame, centered, with New file and
  New folder buttons. They open the same create dialog as the page toolbar, through
  `FileNodeViewCreateNodeContext`. A user who cannot create sees the reason instead. In that state
  the filter bar is disabled ("Nothing to filter yet"), because there is nothing to filter or sort.
  It stays enabled while it holds typed text or tokens, so the user can clear them. Windows Explorer,
  Finder, Google Drive and Notion keep search enabled in an empty folder. We disable it on purpose,
  so the create actions are the only thing to do. With a filter, an empty done table says "No rows
  match this filter". While a stream has more pages but no row to show yet: "No matches loaded yet.
  Show more to keep looking." These messages are static rows under the headers, with no hover.
  Wide tables scroll horizontally inside the table region. The space for that scrollbar is always
  kept, painted invisible under a "no match" message, and the editor area always keeps its vertical
  scrollbar gutter, so a scrollbar that appears never moves the table or the README. Only the empty
  folder state drops that space, because its whole layout changes when the first item arrives. The first load also keeps a Show
  more slot. The README area shows nothing until `get_folder_readme` answers: a skeleton would have
  to guess between the README and the "No README.md" box. The files route starts that query on
  the router's `onBeforeNavigate`, about 200ms before the new view mounts, so a cold folder waits
  only a few frames and then shows the README header with its editor skeleton, or the empty box.
  It starts the view's other first queries there too, with the view's exact args so they share one
  subscription: the node, its pending target, the breadcrumb ancestors, the write permission, and for
  a folder the saved sort and the drafts hint. A left mouse press on a folder table link or a
  sidebar row starts them before the click. A cold folder then shows its rows about 160ms sooner
  (median 630ms to 468ms on dev, 2026-10-18). The sorted list still waits for the saved sort. A folder with fewer than five rows still shrinks
  when its rows arrive; its size is not known before then.
- The table carries `data-sort-fields` for the sort of the shown rows (`rowsSort`, held while a new
  sort loads). Headers follow the requested sort at once: the sorted header carries
  `data-sort-direction`, the arrow, and `aria-sort` for the new sort before its rows arrive. A sort
  change alone shows no notice; the table only sets `aria-busy` and `data-sort-state="applying"`.
  `Showing: …` appears only while the held rows belong to another filter.
- While a filter is on, the effective order is the filter's order. Its direction comes from the
  URL sort token when it names the filter's field, else A to Z. `aria-sort` and the arrow follow
  this order. The static text "Sorted by <column> because of the filter" is tied to the grid with
  `aria-describedby`. The column menus of other columns explain why they cannot sort (see below).
- A metadata sort with no filter shows the static text "Files without <key> are hidden". Field
  mode shows, for every reader, "Folders are listed by name. Custom fields sort and filter files
  only." Empty texts in field mode say "files"; the folders list says "No folders", "No folders
  match this name" or "No folders on the loaded pages. Show more folders to keep looking.".
- A locked row (class `FileNodeViewFolderExplorer-row-locked`, `data-file-locked="on"`) shows the
  `Lock` icon with the title "You don't have access" and a muted name, which links to its node
  route. It shows file.name, file.extension, file.size, file.created and file.updated, and "—" in
  every other column. It has no drag, no drop, no row menu and no write query, and `valueTargets`
  skip it, so its custom fields are never read. The table has active rows only, so it has no Restore.
- Every header works the same, sortable or not: the label and the sort arrow are plain text, and
  the only control is the column options button at the right edge. It keeps the regular 36px icon
  button size, so the header has no vertical padding. Clicking the label does nothing,
  and headers have no hover background. Decided 2026-10-19: a whole-cell sort button made sortable
  and non-sortable columns (`file.updated_by`) behave differently.
- Each header has a column menu. Sortable columns offer both directions (each sets the sort) and
  Filter by, which puts `file.<field>:` or the metadata key in the bar and opens its operations.
  Every column except file.name offers Hide column. While a filter is on, the Sort items of other
  columns stay in the menu, disabled with `aria-disabled` but reachable by keyboard, and show the
  reason "Remove the filter to sort by <column>".
- The table first shows 5 rows. Show more shows the rest of the loaded rows; when every loaded row
  is shown and the folder is not done, it asks for 100 more. Show less goes back to 5. The table's
  README comes from `files_tree.get_folder_readme`, not from the loaded rows.
- `FileNodeView` keeps the table's Show more state: the two "show all" flags (rows, and folders in
  field mode) and the wanted row counts of `useFilesSortedChildren`, keyed by membership and folder.
  The folder view can mount again while the folder stays open, because `FileEditorPresenceSupplier`
  wraps the content and is keyed by the editor target (the README). For example, a member loses and
  regains root read. The table then comes back with the same rows expanded. Opening another folder
  starts again from the preview. A new filter or sort collapses the table and starts from one page.
- The wanted counts change only on Show more. Page loads are the same for the same count, so a
  refill or a new mount loads the same rows again. Keep them out of render-time updates: the state
  lives in a parent, and a child must not set a parent's state while it renders.
- Row actions look up the saved row in one merged list: the tree rows from `FilesTreeProvider.useFolders` plus the table rows' `treeRow`. So a row on a page the tree has not loaded still works.
- Every table row is a saved row: row actions use the real saved document and its current
  permission data. Private folders (the draft folder view) use tagged children and owner review
  actions.
- Draft hint: when `files_tree.has_drafts_in_folder` is true, the table shows the static text
  "Your drafts add, move or remove items in this folder. Review them in the Pending changes tab." and an
  "Open Pending changes" button. The button selects the Pending tab the same way as the pending
  strip's Review button. The query reads only the caller's own drafts: one `.first()` on their
  visible places in this folder (`parent` saved, or root) and one on their hides here. A draft that
  only changes content makes neither, so it shows no hint. It uses the folder gate of
  `get_folder_readme` and answers false when the caller cannot read the folder. A draft that moves
  or deletes the folder itself gives no hint here, because its place and hide sit in the parent.

### Table filter and sort bar

- The bar (`file-node-view-folder-filter-bar.tsx`) is one input with chips, copied from
  `FilesSearchInput`. The URL owns the state. The `filter` search param holds the committed tokens,
  and `view_q` holds the text still being typed (debounced 300 ms, never parsed). The folder keeps no
  local filter or sort copy, so a refresh, a copied link, and Back all restore the table.
- The bar reads the search box grammar (see "One search grammar" above): a filter is
  `<field>:<value form>`, a sort is `sort_by:<field>:<asc|desc>`. Fields are `file.name`,
  `file.updated`, `file.created`, `file.extension`, `file.size`, `metadata.<key>`, and
  `frontmatter.<path>`. A metadata key never contains `:`. The forms and what they become in
  `files_table_Filter` (`shared/files-table.ts`, which the server reads unchanged):

  | Token | Table filter |
  |---|---|
  | `file.name:Rec*` | name starts with `Rec` |
  | `file.extension:md`, `!file.extension:*` | extension is, missing |
  | `file.size:1024`, `!file.size:*` | size is, missing |
  | `file.size:>=N`, `>N`, `<=N`, `<N` | at least N, N+1, at most N, N-1 |
  | `file.updated:D` (and `file.created`) | on day D |
  | `file.updated:<D`, `<=D`, `>D`, `>=D` | before D, D+1, after D, D-1 |
  | `metadata.x:v`, `v*`, `*` | is, starts with, present |

  Sizes are whole bytes and dates whole local days, so a strict bound moves to its neighbour
  exactly. `!field:*` is the only negation. Every other `!`, a metadata range, an exact name, and
  the search-only fields (`file.path`, `file.content`, `file.link`) get a problem that says where
  they work. The parser and the cleaner live in `shared/files-folder-table-query.ts`; the token
  reader is the shared `files_search_query_read_token`.
- Allow one filter, or a `file.name:Rec*` start plus one "is" filter, and one sort. The "is"
  filters are `file.extension` is or missing, `file.size` is or missing, and a metadata is. The
  index of an "is" filter keeps the name right after the value, so the name prefix is one more
  range on the same index; other pairs, free AND, and multi-sort wait for the search engine. The
  pair reaches the server as `filter` plus `namePrefix`.
- The filter picks the index, and the index fixes the order (`files_table_filter_order_field`):
  - `file.name` starts with, and every "is" filter: name order.
  - `file.updated` and `file.created` (on, before, after): that date.
  - `file.size` at least and at most: size. At most leaves out the rows with no size.
  - A metadata starts with or present: that key's value.
  Both directions work. While a filter is on, a `sort_by:` token for another field is refused with
  "Remove the filter to sort by <field>". The parser reads filters before sorts, so a filter
  always wins over a sort for another field.
- A typed token that breaks a rule stays in the input and the bar shows why (`role="alert"`): "Use
  one filter, or 'name starts with' plus one 'is' filter.", "Remove the filter to sort by
  <field>", or "The folder table sorts by one field". A URL that breaks a rule is cleaned:
  `validateSearch` in the files route keeps the first allowed filter (or pair) and the first
  allowed sort, drops the rest, and the router rewrites the address bar. So old links with word
  tokens (`file.name:starts_with:x`), a missing metadata value, or extra sorts open with those parts
  removed. There is no parser for the old word tokens. Bare words are not structure and are never
  parsed.
- Enter and Space commit whole tokens. Ctrl+Space or the slider button opens the menu. Menu groups:
  Sort, Filter by, Sort by, Direction, How to compare, Values. After `field:` the bar is at the value.
  How to compare lists the forms that add text, with a hint (`:>=bytes` at least, `!…:*` has no
  size), while the value is empty or a comparison (`<`, `>=`). A form that is just `field:` shows as
  a note instead, like "Type bytes for is". A chip shows the value as typed (`>=1024`, `rep*`).
  The footer has the same Filter syntax list as the search box, with the rows the table runs
  (`files_search_query_SYNTAX_EXAMPLES`). For the organization owner, Filter by and Sort by list the
  folder's keys from `files_metadata.list_folder_fields`, and value suggestions for metadata and
  frontmatter fields come from `files_metadata.list_search_values`. Both are paged with Show more and
  fail locally with Retry. Anyone else gets the keys their typed text names and the hint "Type a field
  name, like metadata.status, then a value."; for values they get `true` and `false`, picked as
  booleans (`metadata.done:true`, never quoted), `:*` under How to compare, and the hint "Type the value
  to match, like open." (`file-metadata` skill, "Suggestions"). Backspace on empty text focuses
  the last chip. The Clear button removes every token. Typing `sort` offers `sort_by` and a metadata
  key named `sort_by` side by side. The menu stops offering `sort_by` once the bar has a sort, and
  with a filter Sort by lists only the filter's order field. With a filter, Filter by lists only
  the fields that can join it (file.name next to an "is" filter, an "is" field next to a name
  prefix, with only its is and missing forms). When nothing can join, the menu says "Use one
  filter, or 'name starts with' plus one 'is' filter."
- Every same-node navigation (view, editor mode, `q`) carries `filter` and `view_q`. Every link to
  another node drops them, so a child folder opens clean and Back restores the bar. The `files::open_browser` event opens a file, which has no table, so it drops them too.
- Forms per field (`files_folder_table_query_forms`): `file.name` offers starts with.
  `file.extension` offers is and missing. Dates (`file.updated`, `file.created`) offer on, before,
  on or before, after, and on or after one local calendar day, written `2026-09-04`. `file.size`
  offers is, at least, at most, more than, less than, and missing. Metadata offers is, starts with,
  and present. An applied key can stay hidden as a column.
- A metadata `is` is strict by type. An unquoted `3` or `2.5` asks for the stored number, an
  unquoted `true` or `false` for the stored boolean, and a quoted value (`metadata.rooms:"3"`)
  always for text. A text that does not print back as the same number (`01234`, `850.0`) stays
  text. `starts with` matches text values only. See "Folder Table Filter" in the `file-metadata`
  skill. The "Filter syntax" list in the bar shows the quoted form.
- `is` and `starts with` on names and text values compare the stored sort key
  (`files_sort_text_key`): case and accents are ignored, and digit runs compare by value. The key
  writes a digit run with its length first (`2` is `012`, `10` is `0210`), so a `starts with` value
  cannot end in a digit: the bar says "'Starts with' cannot end with a number here. Remove the last
  digits, or use an exact value". The check reads the key, so a digit followed by an accent mark is refused
  too. A `starts with` range ends at `string_prefix_upper_bound` of the key.
  `file.extension` uses the lowercase extension. A leading dot is ordinary input and does not match
  an extension. Dates use checked half-open day bounds. Size is a nonnegative whole number;
  folders have no size.
- Search compares the stored metadata value in exact case, so `metadata.status:Open` can match in
  the table and not in search. This difference is known and accepted: equal results need a new
  index or the search engine.
- Known limit: "starts with" uses the sort key, so a few letters that change at the end of a word
  (Greek final sigma) can miss rows.
- A filter pages like the plain table: five rows first, then Show more and Show less.

### Draft folder view

- `files_visible.list_private_folder_children` pages one stream: the caller's `files_pending_places`
  with `isVisible: true` and `parent` = this private folder, on `by_org_ws_user_visible_parent_name`.
  So rows come in raw name order with folders mixed in: the folder's private children and the saved
  nodes the caller's drafts move here.
- It answers an empty, done page for a folder that is not the caller's own active private folder in
  this workspace, and for an inactive member.
- Each row checks access on its `accessNodeId` with the reader's `canRead` (cached per scope; null is
  the workspace scope). A row whose access node is gone, trashed or not readable is left out, so a
  page can be short or empty. The Trash check covers the few seconds before the overlay jobs fix
  the place.
- Page guard 250 (`PRIVATE_FOLDER_PAGE_MAX_ITEMS`, also the page size cap): the worst row (a moved-in
  saved node that is its own restricted scope, read by a member through their second role with an
  old plugin grant) reads 10 index ranges, floor(3,000 / 10) = 300, and 250 keeps a margin. A page
  over the guard, or a page Convex marked, returns `SplitRequired` before any row read.
- The view uses `usePaginatedQuery` from `convex/react` with pages of 50, and a Show more button
  while more pages exist (disabled while a page loads). An empty page with more pages says "No
  matches loaded yet. Show more to keep looking."

## File Cut, Copy, And Paste

- `FilesClipboardProvider` lives inside `AppTenantProvider`, keyed by membership. It keeps source
  node ids, mode, and a local revision in memory. Navigation keeps the clipboard; reload and
  workspace or account changes clear it. It does not write to the operating system clipboard.
- Sidebar row menus offer Cut and Copy. A selected row uses the full selection; an unselected row
  uses only that row. The top `More options` menu has no Cut, Copy, or Paste: use Mod+X, Mod+C,
  and Mod+V on the tree for the selection. Copy path, Copy link, and
  Copy node id keep their existing behavior. When a folder and its children are selected, all
  menu and keyboard entry points keep only the top-level selected items in the clipboard. Collapsing
  a folder keeps its selected children available to those clipboard actions.
- Folder row menus offer Paste into that folder. No menu pastes into the root folder. Like the VS
  Code explorer, a click on empty tree space focuses the `role="tree"` element itself (it has
  `tabIndex={-1}`, so it stays out of the Tab order), and Mod+V there pastes into the root. The
  scroll box draws a thin focus ring while the tree element has focus. File rows never act as
  folders. There is no Paste button in the sidebar or the folder toolbar, and no line that says
  how many files are ready to copy or move. The selection count already shows how many rows are
  selected.
- `FilesClipboardProvider.useHotkeys` scopes Mod+C, Mod+X, Mod+V, and Escape to file navigation.
  Sidebar Paste uses the focused folder, or the focused file's parent. When the key comes from the
  tree element itself (no row has DOM focus), it uses the root. Headless Tree still keeps a
  `focusedItem` then, so check the event target, not `getFocusedItem()`. Folder-table shortcuts use
  the focused row. The folder toolbar's New file and New folder group also accepts Mod+V for the
  open folder. That group refuses when the folder cannot take children, or while a create is still
  running. The table does not add multi-selection. Search, rename, editors, chat, and other
  editable controls keep normal text shortcuts. Copy and Cut also leave selected text alone.
- Cut requires source move access, including visible protected descendants. Copy only needs read
  access. Paste requires destination write access. The backend checks the full operation again.
  Nested restricted folders move along, active or trashed, and keep their own people. Moving an
  item out of a restricted folder still needs Can manage on that folder.
  Cut rows are muted and their accessible names say `ready to move`. Escape clears only an idle
  cut while file navigation has focus. Copy stays until the next Cut or Copy, or until the
  workspace changes. There is no Clear button.
- Paste calls `files_transfer.accept_input`, then `append_input` for later pages. Complete Move
  input starts in that transaction. Copy still calls `seal`. The provider keeps one request id after a lost response,
  and blocks another start while this member has an active run in the workspace. Run progress
  comes from `get` and `list_current`. Tree changes come from the live `list_tree_children` pages
  of the open folders.
- Every manual move asks first: a drag, a Paste after Cut, and a rename to a path with `/` open the
  "Move items?" box (`FilesMoveConfirmModal` in `files-clipboard.tsx`). It says that direct
  invitations stay, that other people may gain or lose access, and that public links end. Nothing starts before Move. Cancel or Escape keeps the Cut. While the box is
  open, `isPasting` is true, so a second Paste or drag waits. A double click on Move starts one
  move. Copy never asks. Focus starts on the box, not on a button: a path rename opens it from the
  Enter key, and that same key press would click a focused button. Before it starts, Move checks again that the membership, the busy state
  and, for a Cut, the clipboard are the same; a changed Cut says "The cut items changed. Cut them
  again, then paste." A path rename runs its checks again with the current tree. When the item
  moved, got another name or left meanwhile, it stops and says "Rename canceled. <name> changed
  while the box was open. Rename it again." When it became read-only or a locked row, it says
  "Rename canceled. You can no longer edit <name>." When the typed path is no longer valid, for
  example someone made it meanwhile, it shows "Rename canceled." and the reason. Rename mode is
  closed by then, so these are toasts.
  Decided 2026-12-13
  (sharing release 1).
- A Paste or drag Move shows a toast while it runs, `Moving 2 items…`, then its result. The
  progress dialog opens by itself only when the run needs a name conflict choice. View in the
  toast and the Activity card open it at any time (activities skill, "Job toasts").
- The progress dialog says `Paste files` until the saved run kind is available, then shows
  `Copy files` or `Move files`, counts, and 50-item pages from `list_items`. Previous/Next page
  follows the server cursor, even after an empty page. Each conflict shows its authorized source
  and destination paths. File name conflicts offer Keep both, Replace, or Skip. Replace
  refuses a file whose upload has not finished, because the late upload would be lost. It also refuses
  one whose upload expired: that file has no bytes to keep as a version. Copy folder conflicts
  offer Keep both or Skip: a pasted folder never merges into another folder. Move folder conflicts
  offer Keep both, Replace empty folder, or Skip. Replace sends the exact reviewed target and version.
  Move has no future-folder replace choice. The remaining-folder choice has no Replace or Merge.
  Changed or unavailable items offer only Skip or Stop. Remaining-file and remaining-folder
  choices start unset. Continue submits only the current page. Choices reset on each server revision.
  Finished items show their authorized output path and say Saved or Ready for review.
  Hide, X, and Escape close the
  dialog without stopping the run. After any copy is published, the stop button says
  `Stop and keep completed copies`; before that it says `Cancel`.
- Activity can reopen the dialog after navigation or reload and can stop an active run. Clipboard
  runs belong to their requester. Terminal runs can be dismissed without workspace write access.
  When the server allows it, Retry remaining files starts a new run and opens its progress.
  A lost retry response keeps the same request ID. Retry uses the original clipboard revision.
  It never restores a cleared Cut.
  Canceled runs say `Stopped` and use a neutral icon. Active runs cannot be dismissed.
- `AppActivitiesProvider` owns common Stop requests above the clipboard provider. The server
  returns controls and common progress through Activity. See the [Activity spec](../activities/SKILL.md).
- When the server confirms Stop, clear the matching Cut, even if some items already moved.
  Keep those moves. A Stop request alone does not clear the mark.
  [Microsoft](https://learn.microsoft.com/en-us/windows/win32/shell/datascenarios) says,
  “If the paste fails, the source application restores the selected data to its original appearance.”
  Microsoft describes failure. Bonobo Senate treats Stop as the end of this paste.
- Other finished Moves remove only the moved IDs from the matching Cut. Skipped items stay cut.
  Opening an older Activity dialog must not stop either update. A later Cut or Copy stays intact.
  Copy stays ready after completion so it can be pasted again.

### Why a Move stages two views

Design principle (2026-10-31). A saved Move, and a grouped pending Save from Review, must look like
it happened at once. Readers see the old places until one switch, then the new places.

- Each saved node stores its placement: `path`, `treePath`, `pathDepth`, `ancestor1..12`, its
  restricted scope and `archiveOperationId`. Most of these come from its parent. Restricted roots
  and trashed nodes can keep their own scope or Trash state. Metadata docs, share rows and pending
  overlays also store path fields, and plain-text search chunks cache paths. So a folder Move rewrites
  the placement of every node under the moved folder, and stages the side docs that depend on it.
- One Convex transaction writes at most 16,000 docs and 16 MiB, so a big Move runs over many
  transactions. `files_saved_places` holds placement records: `before` and `after` for each existing
  reserved node (anchors too), and only `after` for new allocated and derived nodes. A folder with
  staged child places reads the view that the workspace slot selects. Publication changes the cohort
  and the slot together, so one switch shows the whole Move (see "Data path" and
  [Files transfer runs](references/transfer.md)). This also keeps physical repair apart from
  publication.
- Do not replace this with parent links only, where a Move changes parent links and rewrites no
  paths below. Three decisions need the stored placement:
  - Name search in a folder and all its subfolders needs the ancestor fields, because Convex search
    filters allow `.eq` only. See the `ancestor1` comment in `convex/schema.ts`.
  - Recursive reads in path order read area-scoped `treePath` ranges and separate boundary streams
    (access-control skill, "The walk").
  - Access comes from the scope stored on each node, never from reading the parent folders. See
    [File sharing](../access-control/SKILL.md#file-sharing), from "Until a scope job writes a child".
- Do not let the stored paths lag behind a parent-link Move either. A caller can Move a folder and
  read inside it right away, for example a public API move and then a list. Missing files there are
  wrong results, not late ones.
- Keep the folder readable while its Move runs. Reservations still block competing writes. Past QA
  saw a Move view stay on for over an hour under machine load.

Proposal, not decided: one possible way to remove `files_saved_places` later, in this order.

1. An external search engine (Elasticsearch) takes over name search, and the ancestor fields are
   deleted.
2. Restricted areas also become path areas. Nodes store `treePath` relative to their area root, and a
   big folder starts its own area even when its access does not change. Moving an area root then
   rewrites only the root. The design must show that a smaller Move, with its side docs, fits the
   document and byte limits of one transaction.
3. Then a Move might need no staged views. The design must still keep scope changes and grouped
   pending Saves atomic. Recursive reads would need more walk frames, and the walk has a budget of 64
   stream calls, checked between batches. Every path-keyed table would need the new shape, including
   the pending overlay.

Backend rules, limits, billing, cleanup, and Activity privacy are in
[Files transfer runs](references/transfer.md).

## Selection And Primary Action

- Primary click implements single select, toggle-select, and shift-range.
- Ctrl+Space or Meta+Space on a tree row toggles it once, even if the modifier was down before
  focus entered the tree. Plain Space opens the row.
- A pointer down or focus outside the tree's selection areas (`FILES_SIDEBAR_SELECTION_CONTEXT_EVENTS`) drops the multi-selection and selects the open file's row again. The reset is skipped while a tree menu or the Move to Trash dialog is open, so a cancelled move of a selection to Trash keeps its selection.
- Non-modifier click runs primary action for node items.
- File primary action navigates to the file.
- Folder primary action navigates to the folder screen.
- The selection anchor drives active-track highlighting.
- Create lets the route update selection and its anchor. Do not select the new id before navigation:
  the tree query can refresh first and restore the previous route's selection.
- Create waits for both the new route and its visible tree row. A layout effect starts rename and
  ends the busy state together with route selection. Leaving the page or workspace cancels the
  pending navigation and rename; a server create already in progress still finishes.
- Keep normal navigation focus in a passive effect, after tree data resets. Moving it to a layout
  effect loses keyboard focus during live tree updates on the root page.
- The current route/navigated row uses a stable row-left accent rail instead of bold text. Keep row labels regular weight so selection does not change text metrics. The rail belongs only to navigated rows. The navigated row's fill is a neutral base gradient, not an accent tint: the rail alone carries the accent "current" signal. Internal Headless Tree focus and pointer hover are not selection and must not paint the selected row surface after pointer clicks; hover can brighten row text, while `:focus-visible` keeps the keyboard interaction surface. Idle non-selected rows use one quieter foreground shade and brighten to the navigated-row lightness on hover, selected, and navigated states. Keyboard focus must stay as the top visual layer: keep the focus ring continuous, keep the rail visible just inside it, and remove idle title input chrome so row names render as plain text outside rename mode. The disabled title input must inherit the row color; otherwise only icons dim while filenames remain too bright.
- The navigated row also has `aria-current="page"`, and the tree container has `data-agent-region="files_tree"`. The agent's screen snapshot (`view_snapshot`, see "UI calls and screen snapshots" in `../ai-chat-agent/SKILL.md`) reads both to show the open file. Keep them when the row or the container changes.
- Rows are single-line: only the icon, the name, and the inline `Processing` badge. The tree never marks pending-change state — that lives in the Pending changes panel only. The updated-when/by info lives in the row tooltip, not in the row itself.

## Create, Rename, Move to Trash, Restore

- Root actions create `New File` and `New Folder`.
- Folder row actions can create child files and folders.
- File rows do not show child-creation actions.
- Default generated names are sibling-aware: `new-file.md`, `new-file-1.md`, `new-file-2.md`, and the matching `new-folder`, `new-folder-1`, `new-folder-2` sequence.
- File and folder create support path-like names: missing parent folders are created first, then the final file/folder is created at that path.
- Limits: a name has at most 255 characters and a full path at most 1,024
  (`files_NAME_MAX_LENGTH`, `files_PATH_MAX_LENGTH`, checked by `files_check_name_and_path_length` in
  `shared/files.ts`). Every write that sets a new name or path checks them: create and upload
  (`files_nodes_db_create_node_recursively_at_path`, and the batch doors before their first write),
  drafts (`files_pending_nodes_db_create`, private create by path, draft moves), Move, Rename and Copy
  (`files_transfer` start and plan, and the Move header step for every node below a moved folder),
  and Restore. Copy, Move Keep both, and Restore Keep both cut the base name to fit. They use the
  first dot to keep compound file extensions. If that extension and the current counter leave no
  base character, they use the last dot instead. Restore still uses the allowed length from its path
  check. This keeps the final extension without refusing a name that fits. Refusals say `Names can have at
  most 255 characters.` or `Paths can have at most 1,024 characters.`. Lookups never check, and a
  node stored before the limits keeps its longer name until a write changes it.
- When a node's path changes (Move, Rename, agent Move), pass `oldPathLength` too. A path
  over 1,024 is then refused only when it gets longer, so an older long path can always get shorter.
  With `oldPathLength`, the refusal names the item and its length and says `Shorten a folder name or
  move it higher.`. Restore uses its Trash allowance, described below.
- A private folder rename checks only that folder's path. Its children's draft paths may then be
  over 1,024 characters. Save checks each node before publication, names the long child and its
  path length, and keeps that tree pending. Shorten a parent folder name or move it higher, then
  Save again.
- Restore checks paths before its first write. The check walk works out how much longer each item's
  path gets where it lands and refuses the whole restore when any path would pass its allowed length:
  `Can't restore. 3 items would have paths over 1,024 characters, like …/report.md (1,031). Shorten
  a folder name, then restore again.`. Keep both cuts the name so every path inside the folder stays
  inside the limit (the check keeps the longest path inside each top item). When no name fits, the
  clash asks again without Keep both (`canKeepBoth`).
- Move to Trash stores `archivedPathLength` only when its first trashed path is longer than 1,024.
  A missing value means the normal 1,024 limit. A trashed child keeps its value or absence when
  its folder moves or restores. Restore clears the field. A child trashed on its own keeps its
  delete-time path when its folder moves or comes back (see the Trash design principle in
  [Trash and Restore](../files-read-only/SKILL.md#trash-and-restore)), and its own Restore uses its
  original allowance. Move and Save select this allowance with the saved before or after placement.
- An item whose path gets too long while it lands, for example after it joins another restore,
  stays in Trash under `longPathOperationId`, not the Skip operation.
  The job ends `partial` and its end text (also on failed, stopped or timed out) says how many.
- Folder limits per create call (`shared/files.ts`), so one call stays under the 4,096 index reads
  of a mutation: one path adds at most `files_NEW_FOLDER_DEPTH_MAX` (32) new folders
  (`files_check_new_folder_count`, in the create helper and in each batch door's check pass; existing
  folders do not count, so a file can still go into an existing deeper folder), and one call names at
  most `files_REQUEST_FOLDER_PREFIXES_MAX` (64) distinct folders. `create_upload_nodes` counts the
  prefixes of its relative paths from the strings before any read
  (`files_check_request_folder_prefixes`). The API doors (upload-urls, service uploads, data import)
  share one `files_db_create_path_lookups` per call: it finds each path's deepest existing folder (from
  the bottom up without a Move, one walk from the root during a Move that the call shares). The doors
  check access on that folder first, then call its `check_folder_counts`, which counts the new folders
  plus the parents found (`files_check_request_folder_count`), so folders above a found parent never
  count and a locked folder does not reveal its names. All refuse the whole call with name `too_many_folders`. Batch doors
  look up and check each folder once per call, start the create helper at the found parent, and pass
  one `folders` map to every `files_nodes_db_create_node_recursively_at_path` call so later items
  reuse found and new folders. Single doors map the helper's `too_many_folders` to 400 (`write`,
  `touch`, plugin folder ensure).
  The Move busy check (`files_move_reservations_db_find_blocker`) reads the workspace Move slot
  first: a Move holds that slot while any of its reservations or slot claims exist, so a free slot
  means no parent walk. During a Move, each parent's answer is kept for the rest of the transaction
  and dropped when a reservation or a parent changes. Test fixtures that add reservations must hold
  the slot too (`test_db_hold_move_slot` in `convex/setup.test.ts`).
- Only an active folder takes new children. Every create door with a parent id answers `Not found`
  when the parent is a file or a trashed folder: `create_folder_node`, `create_text_node` (its
  preflight refuses before any R2 write), `create_upload_node(s)`, and the shared
  `files_nodes_db_create_node_recursively_at_path` that the copy and publish paths use. Paste
  (`files_transfer.accept_input`) answers `Destination changed`, moves answer `Not found`, and a draft whose
  saved parent is in Trash cannot be saved. A live child under a trashed parent would stay hidden
  until the folder is restored.
- The folder view of a trashed folder (reached from the draft recovery link `Open folder in Trash`)
  shows `This folder is in Trash. Restore it before adding items.` and disables New file, New
  folder, Paste, and Create a README.md. Its trashed children are not listed in the folder table.
- File create/rename input canonicalizes path segments in the frontend. Backend recursive creation trusts callers to pass a non-empty normalized path; do not claim it returns a normal empty-path validation result.
- Rename input filters draft typing/paste/composition through shared live-name normalization: files and folders allow lowercase letters, digits, `/`, `.`, `-`, `_`; adjacent separators are blocked while typing, except a leading dot can begin `.agents` or `.system`. Special file-name casing remains submit-time only.
- File and folder create/rename reject double-dot names; file names with a non-empty basename and a trailing dot are treated as missing the extension, while invalid extension text such as separators inside the final extension is rejected.
- Sidebar file CREATE makes a Markdown file with a default name (`create_text_node` stamps `text/markdown;charset=utf-8` and `rich_text`). The user renames it afterwards, and a rename never changes the type. Files of other text types enter through uploads, the agent's shell writes, and the public write routes, which take the type from the caller or the name's hint. The content type choice does not add an extension. See `../files-editable-text/SKILL.md`.
- File RENAME keeps the stored type: `rename_node` changes the name only, so `data.json` → `data.yaml` still opens as JSON and `notes.md` → `notes.txt` still opens in the rich text editor. Names follow `files_normalize_file_rename_name`; a stored upload still needs a real extension.
- R2 source file upload requires a real extension and uses the normal tree node as the visible processing/finalized item instead of a dedicated upload list.
- Uploading is closed to `Free`. `files_nodes.create_upload_node` (one file) and `files_nodes.create_upload_nodes` (a folder import) both call `billing_db_check_paid_plan` on the workspace payer right after the permission check, and refuse with `File uploads need a paid plan`. The payer is `billing_pick_billed_user_id`, so an owner-billed organization answers with the owner's plan, not the acting member's. The sidebar shows that message directly in its error toast, and the rich-text media upload returns it to its caller, so there is no separate UI copy to keep in sync. Creating and saving text files is NOT gated by plan — they answer to the credit gate instead. The same gate guards `/api/v1/files/upload-urls` and the plugin service route; see `../public-api/SKILL.md`.
- Uploaded names whose type hint is not Markdown are normalized with `files_normalize_upload_file_name`, which preserves the uploaded extension and uses only the last browser path segment. Names whose hint is Markdown follow normal Markdown file normalization.
- Normalized upload names must have a real extension: the dot cannot be the first or last character.
- Names still missing an extension after normalization open the rename upload modal.
- Upload path conflicts open the conflict modal; file conflicts support replace or renamed upload, while folder conflicts block replacement. The draft carries its `rootKind` (rich, plain, or null for a stored upload) for the modal's copy; its stored type was decided when the file was picked, so the rename field accepts any valid name and only refuses a stored upload without an extension.
- File name normalization uses conventional `README`, `AGENTS`, and `SKILL` basenames. A new bare `readme` becomes `README.md` in create, rename, upload, and import. Other rename and upload names keep the typed extension. The `.agents` and `.system` folders keep their leading dot (any casing becomes lowercase) and appear like any folder. The cloud browser saves downloads in `/.system/downloads/`. Existing stored names are not migrated, and file lookup stays exact.
- File rename selects the basename by default so `.md` is not included in the initial edit selection.
- Rename calls `files_nodes.rename_node` with a stable request ID and returns an accepted Move
  Activity. Names update when the group publishes. Missing parent folders are after-only outputs.
- Rename, Move and reviewed Save use `files_move_cohorts`. The worker stages descendants, search
  chunks, metadata, owner overlays and public-link changes in indexed pages. Old saved IDs and
  content stay visible until one group switch. Each step checks current access and local policy.
  Renaming an item in Trash keeps its Trash identity and can share an active path. A child that is its
  own restricted folder keeps its scope. Required physical repair finishes before holds release.
  Activity Stop keeps completed groups and cancels an unpublished group. Recovery resumes lost work.
  Unchanged saved plain-text chunks stay keyed by file ID. Text search resolves the selected
  node for its path and access. Their stored path is a cache, repaired after publication.
  Metadata still stages its path and sort fields before the switch.
  Like `mv`, a Move or Rename keeps each item's modified time (`updatedAt`, `updatedBy`). Only an
  Move to Trash or Restore through the group, or new content from a reviewed Save, sets the group's time.
- Cut/Paste and drag/drop use `FilesClipboardProvider.move` or `paste`, then the paged
  `files_transfer` job. Each selected root uses a `files_move_cohorts` worker. It stages the root,
  descendants and side docs in small transactions. Normal names keep the old saved IDs until one
  switch selects the complete after view. The same path serves one item and a large selection.
  The Move Activity waits for physical repair before the next root. Stop keeps completed roots;
  their repair still finishes. A later name conflict pauses the remaining roots.
  A root waits for its turn in the workspace publication queue (index runs, Moves and Reviews,
  `move_busy`). The wait keeps the Move's deadline alive while the queue moves. Each poll checks
  the ticket just before the Move's own ticket, and the deadline moves when it changed. At the
  deadline the Move also reads the first ticket, and asks whether the job that holds the queue did
  work: the job in the workspace slot,
  or the first index run while the slot is free. A new job there counts as work. An index run took
  a step, or a Move or Review group took a step that did not fail. One file or one group takes many
  steps, and a busy scheduler can run each step minutes late. A failed repair retry is not work.
  Only the Move's own poll runs this check. The Activity expiry job and its shared batch only
  schedule the poll, so a busy queue cannot make that batch lose its write conflicts. The rule is the same for
  every job at the front, also when it holds the slot. A long queue that keeps moving never stops a
  Move, and a long healthy Move ahead does not either. A first job that does no work for a whole
  deadline (30 minutes) stops it as timed out, after one or two deadlines: the first deadline check
  only records the step. An agent's fixed deadline never moves. Why: a large import can keep the
  queue busy for hours, and a Move must then wait, not fail. But a job ahead that only fails must
  not keep everyone waiting forever. The queue check in the poll reads neither the search
  generation nor the job at the front: every step writes them, so the poll mutation lost its write
  conflicts again and again under a busy queue and stopped polling (seen 2026-12-14). Only the
  deadline check reads the job at the front. A saved Move's poll still reads the workspace slot and
  the active Move group first, to see whether its own group runs.
  The start and the poll of a waiting Move never read the first ticket either. Each small file's
  one-step publish deletes the first ticket, so during a write burst a Move start that read it would
  lose its write conflicts again and again and never start. A Move reads only its own ticket and the
  one just before it. That ticket changes only when its own job ends. So in a long queue the poll
  sees no progress until the queue reaches the Move, and only the deadline check (once per 30
  minutes) sees the queue move. Late is fine; the Move still never passes a job ahead.
  The deadline check still reads the first ticket once per deadline. It can lose a conflict and
  retry, which only makes it late.
  A Move root commits a new ticket alone and reads nothing else of the queue in that transaction.
  It records its own ticket as the one seen before it, so the next look always records the wait, and
  polls again at once. That next poll shows the wait notice or starts the root. Why: during an import
  every written file adds an index ticket at the end of the queue, where a new Move ticket goes too.
  A Move start that read the range just below its new ticket lost its write conflict to each of those
  tickets, and the first click on Move failed.
  A later root takes its new ticket at the Move's old place, ahead of index tickets that came later.
  Starting it in the same transaction would also fail: index steps would not see the uncommitted
  ticket and would keep writing the search number that the start writes too.
  A Paste that has not joined the queue yet (no ticket) and waits for another Move keeps the older
  rule: its deadline moves on every poll, because that Move has its own deadline.
  Stop, failure, timeout and an automatic Skip of the item that holds the ticket give up the Move's
  ticket and wake the queue, so the next job does not wait for the recovery cron.
  A waiting Move has one poll chain (`waitPollId`). A wake starts a poll only when none is pending
  or running.
  A Move that gives way to another job (a Rename or Copy of the same person, a path repair, or a
  name choice) gives up its ticket, and takes a new one when it can run again. With a kept ticket,
  a Move and a later Rename waited for each other forever (found in review, 2026-12-14). A Move
  that already holds the slot finishes its root first.
  Each root takes its own ticket, but every ticket of one Move takes the place of its first root
  (`files_index_tickets.order`, kept in `files_transfer_runs.queueOrder`). So a Move with many
  roots waits behind the queue once, not once per root (O9, 2026-12-17). The Move keeps only its
  place, never a held ticket, so the rule above still holds. It keeps the place also over a long
  pause (a name choice, a Rename, a path repair), and then comes back ahead of the work queued in
  that time. That is by design: it goes ahead of waiting tickets, never of the job in the slot.
  Between two roots the Move holds no ticket, so jobs behind it can take their turn. Jobs that
  publish in one step never take the slot, so they do not delay the next root. When the next root
  comes back, it is ahead of every ticket that came after the Move, so it waits for one job at
  most: the one in the slot at that moment. Its own ticket is then first, and the wait notice and
  the deadline check follow the job in the slot. The check also remembers which job that is, and a
  new job in the slot counts as a move: the steps of two different jobs say nothing about each
  other. Product effect: index work for files saved during a long Move waits for the whole Move. A
  retried Move is a new run and takes a new place. A Review with many units keeps one place the
  same way (see `files-agent-pending-updates`).
  The dialog pages conflicts and completed receipts with `list_items`.
  The parent joins exact selection and planning work under the existing flushed transaction
  budget. Access is checked once per transaction, and joined steps share that check. Stop and
  the deadline are still read on every step. Selected folders queue their child ranges
  when selected. The final view switch ends its transaction, so physical repair starts after
  the new location can be read. A native page always ends its transaction.
  A new cohort starts ready exact work in the accepting transaction, using the same engine and
  checked budget. An empty folder can publish before that request returns. Normalize checks
  one input and at most 32 parent prefixes per unit through the exact `by_run_path` index.
  An unfinished walk saves its next prefix and keeps the input cursor fixed. Every resumed
  unit checks the current source path and access again. Normalize adds no selection or depth refusal.
- Before sending Move input, the browser saves its full selection in IndexedDB, in pages of 100.
  The key binds the user and membership. Accepted input replays after reload. Unstarted input
  asks for Resume. A new Cut or Copy has a new revision, so old receipts cannot clear it.
  Recovery looks up the exact server request before reading saved pages or showing Resume. A late tab can retire
  accepted input after another tab removes those pages. An unconfirmed Stop keeps its local header
  until the server confirms it, including after old run history is deleted.
  Unknown run IDs and failed receipt checks keep a visible Retry. A null receipt does not prove
  the server accepted nothing. `Forget saved selection` removes only local input and a matching Cut;
  accepted work may continue. A newer clipboard or request stays. Stop headers can keep an unknown
  run ID after another tab removed the pages. Completed Cut IDs use paged server receipts.
  A fresh request skips that recovery lookup only after this call saves its full selection.
  Retry and reload still check the exact server request first.
- While a move op exists in the workspace, a child can still carry its old stored path. The tree is
  right, because it lists children by `parentId`. `files_db_get_visible_node_by_path` in
  `server/files.ts` then walks names from the root instead of one path index read. The path picker
  query `files_nodes.get_authorized_by_path` uses that same walk, so a moved child resolves at its
  new path while its stored path still has the old prefix.
- Rename also opens a Move Activity. A path starts at the source's current parent. The immutable
  input pins its source and parent. Missing folders are created one segment per transaction as
  after-only candidates. They inherit the parent's child defaults. They appear with the renamed
  source at the same switch. Stop before that switch removes them and keeps the old source name.
- A Rename shows no dialog. Finder, Explorer, GNOME Files, Dropbox, Google Drive and OneDrive
  show none either, even for a big folder. The sidebar row shows the typed name and stays busy
  until the run ends (`FilesClipboardProvider.watchRun`). A toast says `Renaming "a" to "b"…`, then
  `Renamed "a" to "b".` The run dialog opens only when the run needs a name conflict choice; then it
  hides the counts, pages and bulk choices. When the run ends without renaming, the saved name comes
  back and the toast says `Could not rename "a" to "b": <reason>.`, with Details to open the dialog.
  The Activity card says Renaming and Renamed.
- Move and linked Pending Accept have no total selection, node, document or byte cap. Durable
  graph rows and native side-data pages keep each transaction small. The limits test checks the
  full wrapped steps, with the metadata catalog's writes. Existing per-file content
  and quota rules still apply. Cross-workspace Move remains unsupported.
  Metadata pages also use a 1 MiB source-byte threshold. Draining stages store no metadata-key
  cursor. Owner field joins use short identity/view cursors because their source docs stay in place.
- The selected file/folder path auto-expands in the sidebar after route changes and path-based create/rename moves so the focused row stays visible.
- Move to Trash/Restore uses `files_nodes.archive_nodes` / `files_nodes.unarchive_nodes`. Move to Trash always asks first in the shared `FilesArchiveModal` (`files-archive-modal.tsx`). The sidebar row menu, the toolbar Move selected items to Trash button, the folder explorer row menu and the breadcrumb menu open it with the nodes to move to Trash; the modal owns the mutation, shows a refusal inline in the dialog (`role="alert"`), and reports success to its host. The row menu of a row outside the selection enables Move to Trash from that row alone. On a selected row it acts on the whole selection, like the header Move selected items to Trash action: Move to Trash is enabled when at least one selected row is writable and has no visible protected descendant, even when the clicked row is read-only. The dialog lists every selected row, read-only ones too, one name per line in a read-only `TextMonospaceBlock` (`Items to move to Trash`). Ctrl+A in it selects only the names. It shows 6 lines. With more than 6 names, a Show more button (`aria-expanded`) grows it to 16 lines. A click in the list does not grow it, so the text does not move under a selection. The server refuses each selected item it cannot change, with everything inside it, and moves the rest to Trash. When the move to Trash ended in the request but refused items, the dialog closes with a warning toast whose View opens the job (`"<name>" was not moved to Trash: <reason>.` for one refused item, `N items were not moved to Trash. See Activity.` for several); the Activity card counts them in its result line ("Moved 45 of 46 items to Trash."), still as Completed, and the job dialog lists the trashed names under `Items moved to Trash` and the refused ones under "Not moved (N)" (see `../activities/SKILL.md` Feed cards). `onArchived` gets only the ids the server did not report as refused (`notArchivedNodeIds`) or still waiting for a stamp (`waitingNodeIds`). A background job can refuse more later. When the request's own check or its index reads refuse every item, the dialog shows the refusal inline and stays open. After a sidebar confirm, keyboard focus moves to the first row after the trashed rows, or to the last row before them. The sidebar picks that row while the trashed rows are still in the tree (Convex resolves the mutation in the same task as the tree update) and moves DOM focus from an effect once the dialog has closed, because the sidebar is inert while the dialog is open and the closing dialog first gives focus back to the button that opened it. A move of a selection to Trash also clears the selection. Cancel puts focus back on the first row of the request. Restore is still direct.
- A large move to Trash or restore goes on as a background job (rules in `../files-read-only/SKILL.md`). The job stamps every named item first: the request stamps at most 10 and a background step at most 30, so with more named items some stay in the tree until a later step. When the indexes cannot clear a named item, the whole move to Trash is checked first, and every named item stays in the tree until the check passes (`isChecking`). The Move to Trash dialog then says `Checking N items before moving them to Trash. They stay in the list until the check ends. See Activity.` (it names the item when there is one), closes, and passes the host only the ids the request stamped. Then it stamps the items inside them, the first named item's folder first. Restore follows [Trash and Restore](../files-read-only/SKILL.md#trash-and-restore). A name clash inside a restored folder asks like a clash of a top item. A copy during a restore copies only the items already back (see `references/transfer.md`). A blocked restore waits hidden and checks access again after promotion. The job dialog `FilesArchiveRunModal` shows Stop only when the server returns `controls.canStop`: ordinary moves to Trash never have it, forced API/plugin moves to Trash can have it, and a restore has it only while it waits for a name clash choice. A forced move to Trash keeps blocked items and their folders. Its Activity stays Partly completed and pages through current-access-filtered outcomes. This adds no app force control. A restore clash offers Keep both, Replace, or Skip, with no Merge.
- The Trash row menu uses `can_unarchive_item` to check the selected item and its loaded live
  parent. The normal tree has no deleted parents to walk. The backend checks the real landing,
  including missing or renamed parents, as defined in
  [Trash and Restore](../files-read-only/SKILL.md#trash-and-restore).

### Trash view and Delete permanently

The agent can propose Restore, Delete permanently, or Empty through Bash `trash`.
These are separate Pending rows. They leave the Trash and file view unchanged until
accepted. Request Restore keeps the original item and refuses a taken name, including
a folder; it never offers an automatic merge or replacement. Normal Trash UI choices
below stay unchanged. See [Trash requests](../files-agent-pending-updates/SKILL.md#trash-requests)
for review, order, Stop and outcomes, and [Bash Trash](../ai-chat-agent/SKILL.md#trash-command)
for command syntax.

**Files delete words.** Use "Trash", "Move to Trash", "in Trash", "Restore", "Delete permanently"
and "Empty Trash" in UI, agent output and API messages. Moving an item to Trash keeps it restorable
and keeps its storage. Archive stays for channels, chats and file versions. Code and stored fields
still use names such as `archiveOperationId`: a set value means "in Trash". This matches the familiar
Trash or Recycle Bin model. Do not promise automatic deletion after a time limit.

- A Trash operation id starts with its time: `t<15-digit ms>-<uuid>`
  (`files_archive_operation_id_new` in `shared/files.ts`). Every writer of `archiveOperationId` uses
  it. A Move cohort uses this Trash operation id: `t<operationTime>-<cohort._id>`. The time in the
  id is the sort key of the Trash list.
- Design principle: list deleted items only in Trash, apart from live Files. This keeps normal
  folder paging and shared lists simple. A selected Trash item may still open as a preview.
- The Trash view (`files-sidebar-archive.tsx`) replaces the tree. Open Trash in More shows the
  workspace root. Open Trash on a live folder in the tree, folder table or breadcrumb shows that
  folder. This needs workspace read and read on the folder. Guests have no Trash view.
  The sidebar holds the folder id. A search takes priority. Back to files and Escape close Trash.
  While the first page loads, the list shows skeleton rows with `aria-busy="true"`.
- The header shows the folder name and current path. Up opens the parent's Trash only when the
  parent is live and readable. Each page checks access again. Show Permission denied if the
  folder is missing or unreadable. A deleted folder has no child list. Old links and draft
  recovery show "This folder is in Trash. Restore it first." with Restore folder by id.
  Draft copy and download stay available.
- Items in Trash may share a name and a path, with each other and with an active item. Windows
  Recycle Bin, macOS Trash, Google Drive and Dropbox all allow this. So moving to Trash does not
  check names, and a Trash name clash is not a bug to fix. The name check happens at Restore, which
  asks Keep both, Replace or Skip. Decided 2026-11-08.
- `files_tree.list_trash_entries` reads one range of `files_trash_entries.by_org_ws_parent_order_path`
  by saved parent id (`"root"` at the workspace root). A move of the folder keeps its Trash with it.
  A new folder at the old path has its own Trash. Entries list newest delete first, then by old path.
  An item has its own entry when its parent was not deleted with it in the same delete.
- Only the organization owner as a person can open All deleted items. It uses
  `list_all_trash_entries` and `by_org_ws_order_path` and shows the old path on each row.
- A list shows an item once the step that puts it in Trash on its own writes the entry.
  Move cleanup and the end of Restore can write entries late. Until then those items are missing
  from the list. Skip a row when the current Move view already shows the node out of Trash.
  Never fill gaps by reading children. That would expose items still being restored with their folder.
- Design principle: **the step that decides an entry writes it.** An entry is a fact, never derived
  from a parent. Delete writes one for each named item; a forced delete writes one for each item it
  moved to Trash inside a folder it keeps; Restore Skip, a too-long path, and Replace write one for
  the item they put in Trash on its own; Move cleanup writes one for an item it moved to Trash; the
  archive helper of the plugin and service routes (`public_api_file_archives_db_archive`) writes one
  for each stamped item whose folder it kept. The write flush and Move cleanup only keep an entry
  true for its own node: delete it when the node leaves Trash or is deleted, and follow the node's
  delete id. An entry keeps its `parentId`: an item in Trash never changes its parent, so a parent
  change never needs a repair of its children, and an access change moves no entry. A restore or forced
  delete that ends early (Stop, timeout, a step that keeps failing, a lost membership, user
  deletion) first runs steps that give entries to the items it left in Trash (`run.ending`, Activity
  "stopping"), then ends the way it was ended. A restore first finishes the path repair it still owes
  (`../files-read-only/SKILL.md#trash-and-restore`). Reason: derived entries needed child repairs and a Trash
  pause after every parent change.
- Do not infer entries by skipping path ranges: different items in Trash may have matching or
  overlapping paths. Do not force unique names in Trash to serve a read.
- Folder Trash rows show name, delete date and Changed by. Paths stay in the header.
  A deleted folder has Restore and Delete permanently in its menu. Only files open a preview.
  A locked row has only name, type, size and dates. It has no actions or path.
- Restore follows the parent id after a rename or move. It brings back children of
  the same delete. Older deletes stay in Trash. All deleted items shows the server's
  reason and Restore folder when the parent is in Trash. Restore uses the folder id
  from the server even when the sidebar has no row for it. A refusal after a click
  offers the same action. See [Trash and Restore](../files-read-only/SKILL.md#trash-and-restore).
- Delete permanently in a row menu deletes one item. Empty Trash covers only the folder shown
  in the header. It needs Can manage on that folder or on the workspace for the root.
  The confirmation names the path and sends the folder id, or null for the root.
  The button is disabled without permission or when the list is empty. All deleted items has no Empty.
  The shared `FilesPurgeModal` asks first and shows a refusal inline.
- Delete permanently and Empty Trash run as a `files_archive_runs` job of kind "purge" (rules in `../data-deletion/SKILL.md`). A
  small delete ends in the request with a toast. A bigger one shows a job toast
  (`AppActivitiesProvider.watchArchiveRun`). After a delete in the Trash view, focus moves to the
  next row, the row before, or Back to files.
- Follow-ups: a retention purge some days after moving to Trash (like the 30-day trash of Google Drive,
  Dropbox and OneDrive; it can reuse the purge job), trashed search, and an agent tool.

## Content Type Checks

- Trust app-owned content-type strings to be lowercase.
- Take the upload's type from the file NAME first (`files_guess_content_type_from_name` in `shared/files.ts`); the browser MIME is only the fallback when the name has no hint — the sidebar's own upload prepare does this. The shape follows the type (`files_yjs_root_kind_of_content_type`).
- Use `"text/markdown;charset=utf-8" satisfies files_ContentType` when writing the canonical Markdown content type at an md-by-definition site.

## Read-Only Files And Folders

- Tree rows (`list_tree_children` and the other tree queries) carry `canWrite`,
  `writeBlockedReason` (`null`, `permission`, or `read_only`), and the local `readOnly` flag.
  They never carry the internal Read-only decision id. When the
  loaded rows change, derive one set of loaded ancestors that contain protected descendants, so
  Move to Trash can warn without scanning a subtree for every rendered row. The set only knows loaded
  rows. The server check on moving to Trash stays the authority for descendants that are not loaded.
- Keep locked rows selectable, openable, searchable, and expandable. Add the lock mark beside, not in
  place of, the restricted-access icon. Use the exact row descriptions and status text from
  `../files-read-only/SKILL.md`.
- Disable Rename, source drag, and locked-folder drop targets when the named item or its immediate
  parent is protected. A writable folder can be renamed or moved while it holds protected children.
  Move to Trash still looks at protected descendants, so Move to Trash/Restore stays disabled when a visible
  descendant is protected. An unlocked ancestor with a visible locked descendant may still receive a
  new sibling. A mixed selection is blocked when any affected node is blocked.
- A locked folder disables New file, New folder, Create README, Upload file, Import folder, and
  external drops. A drop over a locked file still resolves to its writable parent under the normal
  file-row rule. Upload conflicts keep rename-upload available while Replace is disabled for a locked
  occupant.
- The row menu and selected-node header open Files Properties. It has one Read-only checkbox,
  controlled by Can edit. Metadata saves before enabling the flag. An explicit clear saves first,
  then a pending metadata draft. A later refusal keeps earlier success and the remaining draft.
  Folders have separate Make contents Read-only and Clear Read-only from contents actions. Their
  confirm explains the live pass, new or moved items, hand-set flags, and no Undo. There are no
  folder defaults or selected writers. Share remains a separate control. Copies keep the flag.
- Trashed local locks stay marked and manageable. Restore remains blocked until that node's lock
  is removed.

## Public Link Mark

A file with a public link ("Anyone with the link can view", made in the Share dialog) has a mark in
the tree. The link rules live in the "Public file links" section of `../access-control/SKILL.md`.

- `FilesSidebar` reads `files_share_links.list_workspace_links({ membershipId })` and passes the
  node ids down as `publicLinkNodeIds`. The `file.link:public` search chip reads
  `search_saved` with the `link` clause instead. Do not add a second query or a provider.
- The list names only the files the member may read, and it never holds the token. So a member who
  cannot manage the file still sees the mark on a file they can read. Only a manager gets the token,
  from the Share dialog.
- While the list loads, or when it is refused (`null`), the set is empty and no row has a mark. The
  mark is only a hint.
- The mark is a small link badge over the corner of the leading icon
  (`FilesSidebarTreeItemIcon-public-link`), not a second icon. A file is never restricted, so a
  file row shows the plain file icon with the badge. The badge is decoration only: the icon is
  `aria-hidden`, and the badge has no tooltip or pointer target of its own.
- The row gets `data-file-public-link="on"`. Rows without a link have no such attribute. Browser
  tests read this attribute instead of a screenshot.
- The row's accessible name ends in ", public link", after every other suffix (restricted,
  read-only, trashed, ready to move, uploading).
- The row tooltip starts with "Anyone with the link can view." Then it shows the usual
  updated-when/by text. A restricted folder row keeps "Only chosen people and roles can open this".

## Drag And Drop

- In-tree DnD uses headless-tree `onDrop` -> `FilesClipboardProvider.move` -> `files_transfer`.
- `canDrag`, `canDrop`, and keyboard rename use the same per-node `content.write` answer as each row menu. Restricted scopes are queried once per scope, while unrestricted nodes and root share the workspace answer.
- `canDrop` also guards target kind, self-drop, descendant-drop, source write access, and destination write access.
- Moving a descendant out of its restricted scope also needs that scope's `content.permissions.manage` answer. The restricted folder itself carries its scope with it, so moving that folder does not need this extra check.
- Root and folders can receive drops.
- Files cannot receive drops.
- External OS file drops use headless-tree foreign DnD for tree targeting and `file-selector` for browser file extraction.
- Foreign file and node drops use the same destination write, source write, and cross-scope manage checks as in-tree drops.
- The folder table uses the same source write, destination write, and cross-scope manage checks for its row drag/drop.
- External drops over file rows resolve to the file's containing folder. Root, folder rows, empty-folder placeholders, and file-row parent resolution are accepted targets.
- A single bare-file drop keeps the per-file flow: `files_nodes.create_upload_node`, PUT to the signed R2 URL, then the R2 event flow, with the rename/conflict modals. The frontend takes the type from the file name's hint (after the `.markdown` → `.md` alias); the browser MIME is only the fallback for a name with no hint.
- Multi-file and folder drops run the folder import flow (see "Folder Import" below). The "Import folder" menu action feeds the same flow through a hidden `webkitdirectory` input.
- Keep external upload acceptance file-type neutral. Do not add MIME or extension allowlists beyond the existing non-Markdown uploaded-source requirement that a filename has a real extension. `.DS_Store` and `Thumbs.db` are the only always-filtered junk names.

## Upload Lifecycle

1. The Upload file menu action and a single bare-file drop receive one file. Folder drops, multi-file drops, and the Import folder picker run the folder import flow, which ends in the same per-file lifecycle below.
2. The client prepares static images, takes each file's type from its name's hint (or the browser type when the name has none), normalizes the path, and opens the draft/conflict modal when needed (single file) or the import conflict modal once for the whole batch (folder import).
3. `files_nodes.create_upload_node` (single) or `files_nodes.create_upload_nodes` (batch) checks paid plan, safe size through 2 GiB, and remaining `stored_file_bytes` before any allocation. A batch admits each accepted item that still fits, in order, and skips the rest as `storage_full`, even when no item fits. Its answer adds `freeBytes`, the free storage left after the admitted items. Skipped conflicts use no capacity. It then creates the upload asset plus visible source node. After batch validation, per-item problems are reported as skips, never whole-call failures. `create_upload_node` takes `onConflict: "replace" | "fail"`: `"replace"` (the sidebar's choice after the conflict modal) moves the existing file to Trash, `"fail"` answers `_nay` with the path-taken message so the caller can pick another name — the rich-text editor always uses `"fail"` because the existing file may be another document's embed.
4. The browser uploads directly to the fresh asset's canonical key through the signed R2 PUT URL.
   Send every returned header, including `If-None-Match: *`. A 412 means the attempt already has an
   object, not that this PUT's body matches it. Keep the node and wait for its normal server status.
5. The R2 event verifies the stored object and publishes its key, size, and optional ETag. If the
   node became read-only after step 3, this accepted upload still finishes and the node keeps its lock.
6. Editable text uploads (decided by the node's stored content type) run the host conversion, which creates the Yjs document in the type's shape, chunks, and a content snapshot on the uploaded node. Text above the conversion limit or undecodable text stays a stored file. An object above its declared upload size is refused before conversion.
7. Uploads that stay stored blobs — non-editable types and fallback-settled text — become terminal source files and dispatch eligible `files.upload.completed` plugin runs.
8. Installed first-party plugins own PDF, image, video, and audio-derived outputs plus their external provider calls.
9. Plugin-created outputs are ordinary Markdown files. No host-owned output placeholder exists before the plugin writes or touches the path.
10. Rich-text paste/drop/slash media uploads run this same lifecycle (`create_upload_node` with `onConflict: "fail"`, signed PUT, R2 event) from the editor, landing files in an `assets` folder next to the document. The editor-side flow is specified in `../files-rich-text-embeds/SKILL.md`.

## Folder Import

- Entry points: dropping multiple files or a folder onto root or a folder row, and the "Import folder" menu action (hidden `<input webkitdirectory>`; the attribute is spread raw because React's input typings omit it).
- The import runs in `run_folder_import` (`files-sidebar.tsx`) with progress in the module-level `useFilesImportStore`, so a sidebar remount re-attaches to a running import. Only one import runs at a time, and a workspace switch mid-import requests a cancel.
- While an import runs, the upload/import entry points and external file drops are disabled, but moving existing nodes in the tree stays enabled — an import can take minutes and node moves conflict with nothing in it. Only the short single-file upload blocks node moves.
- Client-side prepare: junk filter, image compression, segment normalization with the shared name normalizers (the `.markdown` → `.md` alias runs first, then the name's type hint picks the name rule), and first-wins dedupe of fully normalized target paths. Client skip reasons: `invalid_name`, `missing_extension`, `too_large`, `too_deep`, `duplicate_after_normalization`.
- A bundle containing `SKILL.md` has stricter path preflight in `build_import_plan`. Conventional SKILL.md and `.agents` casing is allowed, but resource paths must survive normalization unchanged. A changed, invalid, or colliding bundle path stops the whole import before upload and lists the paths to fix. The user must rename resources and update their references first. Ordinary uploads keep the normalization and dedupe behavior above. See the [workspace skills spec](../ai-chat-skills/SKILL.md).
- Caps: 1,000 files per import; 50 items and 1 GiB declared bytes per `create_upload_nodes` call; path depth 32; path length 1,024 characters; names 255 characters (a longer one is skipped as `invalid_name`, because the server refuses the whole call).
- `create_upload_nodes` charges `files_tree_write` once per call and the `files_bulk_import` bucket once per item; the client waits `_nay.data.retryAfterMs` and retries the chunk on "Rate limit exceeded".
- Server-side per-item skip reasons are only `conflict` (an existing file was kept, or a permission check refused — deliberately indistinguishable so the payload does not reveal restricted paths), `path_blocked` (a folder holds the target path, a file holds an ancestor segment, or another batch item collided), and `storage_full` (the file does not fit the `stored_file_bytes` left after the earlier files; a replaced file keeps its old version). `path_blocked` names the blocking node's kind, so it is only used when the caller can `content.read` that node; a locked blocker answers `conflict` instead.
- Storage works like Google Drive: the files that fit import, and each other file is listed as skipped with "Not enough storage". After each call the client keeps the answer's `freeBytes` and skips every later file over it without a call, in the same list and with the same words as the server's skips. The smaller files are still sent. When `freeBytes` is 0, every later file is skipped, so the import stops. The API doors stay all-or-nothing; see `../quotas/SKILL.md`.
- Before any write, the client asks `files_nodes.get_upload_conflicts` which target paths already exist and confirms replace/skip once in `FilesSidebarImportConflictModal`. The query filters by per-node `content.read`, so it reveals nothing the tree pages (`list_tree_children` and "Shared with you") would not show.
- Replace mode moves an existing file to Trash only after every existing folder on the item's path passed `content.write` (the pre-walk), so a refused item can never move a file to Trash without importing its replacement.
- A failed or cancelled PUT calls `files_nodes.discard_failed_upload_node`, which removes the placeholder node and deletes the R2 object. `removed: false` means the R2 event recorded the object first, and the client counts the file as imported.
- A PUT 412 never calls discard. The import summary counts it as awaiting confirmation, and the
  normal file status updates when the R2 event arrives. It does not count that response as an imported file.
- Import assets keep `processingWorkId` unset, so the standard R2 event finalizer runs text conversion and plugin dispatch exactly like single-file uploads. `data_import` differs: it suppresses processing with `processingWorkId: null`.

# Headless-Tree Configuration Highlights

`useTree<files_TreeItem>` configuration includes:

- `rootItemId: files_ROOT_ID`
- controlled `expandedItems` + `setExpandedItems`
- `canReorder: false`
- sync data loader + selection + hotkeys + DnD + renaming + expand-all + click behavior + prop memoization features
- node-and-write-permission `canDrag` and `canRename`
- folder-only `isItemFolder`
- guarded `canDrop`
- guarded `canDragForeignDragObjectOver` / `canDropForeignDragObject` for external file drops

Row guide lines use `ItemMeta.posInSet` (zero-based) and `setSize` to find the last sibling.
Do not call `parent.getChildren()` for this check in each row: it loads every sibling again per row.

## Row Layout

Design principle (decided 2026-11-01): rows keep a fixed 20px indent per level, at any depth. The
row buttons must always stay clickable. The user rejected an indent that shrinks with depth, and a
row whose indent is cut makes deep levels look like siblings.

- The tree is as wide as its deepest shown row needs: its indent, a 120px name, and its buttons
  (`--FilesSidebarTree-max-depth`, read from every shown row, not only the mounted ones). When the
  panel is narrower, `FilesSidebar-content` scrolls sideways, like the Windows Explorer navigation
  pane. A normal tree fits and does not scroll.
- The row buttons are `position: sticky; right: 0`, so they stay at the visible right edge at every
  scroll position. The empty third grid column keeps their room, so a name still ends with "…" before
  them. While the tree scrolls sideways (`FilesSidebarTree-scroll-x`), they paint the row surface color
  behind them, so a name under them is hidden.
- Focus on a row button never moves the sideways scroll. Focus on the row itself (arrow keys, a click
  on the row, a reveal) scrolls its icon into view only when the icon is out of view. Use the icon's
  `scroll-margin`, not `scroll-padding` on the scroll box: a sticky button always sits inside that
  padding, so focusing it would scroll the tree to the far right.
- Compact mode (under 300px) reads the scroll box width, not the tree width.

## Virtual Rows

- Headless Tree keeps the full visible item list and uses `buildProxiedInstance`. TanStack Virtual
  mounts only the viewport rows, five extra rows on each side, and active rows that must keep their DOM.
- The existing `FilesSidebar-content` is the scroll element. `scrollToItem` uses the virtualizer so
  keyboard navigation can reach rows that have not mounted yet. Opening a different node scrolls to
  its row after its ancestors expand; query updates and manual scrolling do not repeat that scroll.
- Each open folder loads through 4 to 10 live queries, and Expand subtree, Expand root folders and
  Ctrl+Shift+Plus can open thousands of loaded folders at once. So an expanded folder loads only after
  the tree renders its row or a row inside it (`FilesSidebarTree_Props.onShowFolders`, kept in
  `shownFolderIds`). Until then it stays expanded (`aria-expanded="true"`) and shows its skeleton row. Once it
  loads, it keeps loading until it closes, even when it scrolls away: dropping its rows would change the
  height above the screen and make the visible rows jump. Closing a folder forgets that it was shown.
- A closed folder keeps loading for 5 minutes, like the query cache in `main.tsx`
  (`FILES_TREE_CLOSED_FOLDER_KEEP_MS` in `files-tree-context.tsx`). Its rows stay live, so opening it
  again in that time shows every page it had at once, with no skeleton. The sidebar asks for such a
  folder (`FilesTreeProvider.useLiveFolderIds`) without waiting for its row. After 5 minutes its queries
  stop, and the next open loads again.
- A normal row is 45 px. An expanded empty folder owns its extra 45 px placeholder in the same
  virtual row. Keep the row keys tied to the row model so changed
  placeholders refresh heights even when they are offscreen. The tree has 2 px padding at each end.
- Keep the focused row (or first tab stop), rename row, open menu source, actual drag source, and
  Properties/Share source mounted. Do not pin every selected row. Dialog close restores the source's
  tree focus before clearing its pin so focus can return to the same DOM element.
- Focusing any row control also sets Headless Tree focus to that row. This keeps the More and folder
  arrow buttons mounted while they hold focus, including menu focus return after scrolling.
- Compare the live `focusedItem` id before setting it from a DOM focus event. Rename and keyboard
  navigation often set it first; writing the same id again rerenders the tree. Do not use `isFocused()`
  for this check: its first-row fallback can be true while the stored id is still null.
- Live node updates keep the current keyboard focus when its row is still visible. A changed route
  focuses its node; a removed or filtered row falls back to the visible route node or first row.
  Never focus the synthetic root: it has no rendered row and its Headless Tree index is -1.
- A reconnect that repeats the same rows on the same route keeps the current selection and anchor.
  Even after deselecting the last row, Shift still starts at that anchor.
  Never restore a saved selection over a newer choice. Changed rows or permissions reset selection
  to the route row and keep the keyboard target. Outside clicks and drag cleanup still reset focus.
- If a create action changes the route before its node reaches the tree query, keep valid keyboard
  focus while waiting and focus the new node when it arrives. Search filters do not make a known node new.
- Keep Headless Tree's ref and ARIA props on the inner `treeitem`. The absolute outer row has
  `role="presentation"`. Drop-zone height and target checks still use the full visible row list.
- `FilesSidebarTree` uses `use no memo` because the virtualizer returns a mutable instance. Its row
  components keep their normal memoization. Do not add per-row measurement: heights are fixed.
- `FilesSidebarTreeItem` reads the current tree values on every tree update. `FilesSidebarTreeRow`
  compares those snapshots before rendering the row UI. Compare every new render prop, callback,
  ARIA value, and guide-line set. Never compare old and new values by reading the same mutable tree.
- Read parent write access and the selection's Cut access with `useVal` in `FilesSidebarTreeItem`.
  Pass the answers to `FilesSidebarTreeRow`. A parent can change while the child's own data stays
  the same, so reading it inside the memoized row leaves Rename and Cut stale.
- Opening a file must render only the rows whose look changes. A set shared by every row is compared
  by the ids that row reads: `trackActiveFileIds` by the row's own track ids, `protectedDescendantIds`
  by value. `useFolders` keeps the same `rows` and `hoistedIds` when a new pin is already loaded, so
  pinning the opened row does not rebuild the tree. Count row renders after a change here: one click
  should render about the two rows that change, not every row.
- Only the active rename row receives rename input props. Idle titles must not receive the global
  rename value or a fresh rename props object on every keystroke.
- Global `isBusy` reaches only the row element, pointer hit-area, and native fieldsets through
  `FilesSidebarTreeBusyContext`. Keep the full row and its menus outside that subscription.
  The row's `isPending` prop covers only its own pending action. DOM controls combine both flags.
  Keep the focused row usable and the active rename input enabled while global work is pending.
- Arrow and action groups use native disabled fieldsets while pending. This keeps the child menu
  and tooltip components stable. Keep permission-specific disabling on each create button.
  Check native disabled state with `:disabled` or Playwright `isDisabled()`, not `button.disabled`.

# Architectural Invariants

1. Keep placeholder behavior client-only and non-mutable.
2. Keep tree record data server-driven from Convex query; do not introduce local mirror/fallback state.
3. Keep the search on `files_nodes.search_saved`: a paged flat list, never a client filter over the whole tree.
4. Preserve custom selection semantics and selection-anchor behavior.
5. Keep DnD safety guards (self/descendant/kind) and root-zone feedback behavior.
6. Keep pending state split (`isBusy` and `pendingActionNodeIds`) for correct UI gating.
7. Prefer Convex optimistic updates over manual local tree patching.
8. Do not let file nodes act as folders.
9. Keep external file drops on the same upload lifecycle as the Upload file menu action: signed R2 upload first, host Markdown finalization for Markdown MIME uploads, and plugin-event dispatch for other uploads.
10. Keep assets focused on R2 object metadata and file nodes focused on tree position, content pointers, snapshots, and Trash state.

# Verification Checklist

- Tree updates come from `files_tree.list_tree_children` pages of the open folders, plus pinned
  rows and shared roots. No query loads the whole workspace.
- The sidebar search shows a flat list with each row's folder, and the tree comes back with its expanded folders when the search closes.
- Search matches a name word, a path, a node id, and a pasted app link. Enter opens the exact match, or the only match of a finished search.
- `metadata.status:open`, `metadata.priority:>2`, and `file.path:/tasks/** metadata.status:open` list the files and folders whose own metadata matches, and `/tasks-archive` stays out of `file.path:/tasks/**`.
- A member with no read access on a restricted folder never sees its files in the results and cannot open them, while the owner sees them (second identity). Only the owner gets key and value suggestions and the Columns key list; a member or a guest gets the typed keys and the hint (`file-metadata` skill, "Suggestions").
- A file with a public link shows the badge and `data-file-public-link="on"` for the owner and for a second member who can read it. `file.link:public` lists it even inside a folder that is not expanded, and Enter right after typing the chip waits for the list.
- Breaking `search_saved_metadata` on purpose empties every metadata chip while free text keeps matching, which proves the browser runs the Convex working tree.
- `Mod+K` opens the files sidebar when closed, focuses the search input, and keeps the chips.
- Renaming a row commits on Enter only while its live write permission still allows it. Losing that permission cancels the active rename.
- A pasted path URL opens the file, settles on `?nodeId=`, adds one history entry, and never flashes the not-found panel on a cold load.
- An unknown, trashed, or wrong-case path URL shows the not-found panel with a working "Search for <name>" link that searches the last name of the path.
- Copy path yields the plain path; Copy link yields an absolute `?nodeId=` URL that reopens the same node; Copy node id yields the bare id. All three still work after the node is renamed or moved.
- File Cut/Copy survives navigation. Paste uses the stated destination. Stop clears the matching Cut.
  Other finishes clear only moved IDs. Check newer clipboards, row labels and normal text shortcuts.
- Conflict choices carry the current revision. Hide does not stop a run; Activity can reopen it.
  Stop keeps completed copies, reports an unconfirmed request, and waits for the server result.
- The folder table sorts by each built-in field and a metadata key in both directions, with folders first and missing values last; a metadata sort hides the rows without the key. Each filter orders the table by its own order in both directions, and other columns say "Remove the filter to sort by <column>". A writer's saved sort shows live for a second member; a sort in the URL stays with that URL and a different folder starts without it. The owner sees restricted children merged in order; a restricted child the member cannot read never shows, and Show more pages without repeats. Loaded rows stay in place when an earlier row changes. A draft create, move, rename, or delete does not change the table.
- Selection modes and anchor behavior are correct.
- A tree with thousands of visible rows mounts only the viewport plus active rows. Home/End and
  arrow keys scroll and focus correctly. Scrolling keeps an active rename, menu, drag, or dialog
  source mounted. Search toggles and folder changes leave no blank gaps or stale placeholder height.
- Root create can create a file and a folder.
- Root create, upload, and folder import controls stay disabled unless the destination is writable. The header "Move N selected items to Trash" action needs at least one writable selected row, like the row menu. The backend refuses each selected item that is unwritable or holds an unwritable item, lists a selected item that is gone as "Not found", and moves the rest to Trash, like `rm` with several files. The Move to Trash dialog shows the refusal inline and stays open only when the request's own check refuses every item.
- Folder create can create child files/folders.
- File rows do not show child creation actions and are not expandable.
- Rename guards are correct. Rename opens a Move Activity, and the new name shows when the Move publishes.
- Move to Trash/Restore and trashed filter/toggle behavior is correct.
- DnD allows legal moves, blocks drops onto files, and root-zone feedback works.
- A viewer cannot start keyboard rename or drag a row. Read-only root and folder screens disable create, README, upload, import, Move to Trash, and drop controls.
- With the matching plugin installed and enabled and its required secrets configured, verify PDF, image, video, and audio-derived outputs.
- Static image uploads are compressed in the browser only when the result is smaller and always keep a visible source node.
- Video and audio uploads remain visible as source nodes even when a plugin run fails.
- Markdown external file drops onto root/folders use the same signed R2 upload path, then finalize into ordinary Markdown file nodes.
- External file drops over a file row upload into that file's containing folder.
- A folder drop or Import folder pick recreates the nested structure; existing files surface once in the import conflict modal; cancelling mid-import leaves no `waiting_for_upload` phantom rows behind.
- Placeholder nodes are never sent to mutations.
- Normal tree/list/glob results expose uploaded sources and generated outputs as ordinary visible nodes.

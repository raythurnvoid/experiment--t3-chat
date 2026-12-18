# Files Route Playwriter Notes

Use this file as a quick testing map for `/files`. Keep it short and selector-oriented. If a check needs a large script, write a task-specific runner in the personal AI folder instead of pasting it here.

## Route Basics

- Route shape: `/w/:organizationName/:workspaceName/files?nodeId=<id>`.
- `nodeId=root` opens the root folder browser.
- Folder node ids open the folder browser; file node ids open the editor.
- Optional `view` values: `rich_text_editor`, `plain_text_editor`, `diff_editor`.
- There is also a path route, `/w/:organizationName/:workspaceName/files/<file path>`. It resolves the path and replaces the URL with `?nodeId=<id>`. Documents written by an import link to each other this way, so use it to open a file when you know its path but not its id. The rewrite drops other query
  params, so a `filter` added to the path URL is lost: open the path first, read `nodeId` from the
  rewritten URL, then go to `?nodeId=<id>&filter=...`.
- A link inside a mounted editor does not navigate on a plain click. The editor is editable, so the click only moves the caret. To follow a document link, read its `href` and `goto` it.

## First Checks

- Bind with `state.appPlaywriterHarness.bindOpenTab({ urlIncludes: "/files" })`.
- Confirm route/UI with `state.appPlaywriterHarness.observe({ search: /Files|Comments|Agent|Review|Toolbar/i })`.
- If the app is blank, read logs before retrying: `getLatestLogs({ page: state.page, search: /error|failed|not defined|syntax/i, count: 30 })`.
- Do not force-click editor/sidebar controls. If a click is blocked, inspect the target or hit-test the point.
- A GitHub Pages `/files` CORS error is the R2 bucket, not Pages or Convex. The editor `fetch()`es a signed snapshot URL on `*.r2.cloudflarestorage.com`. Convex `ALLOWED_ORIGINS` can already include `https://<owner>.github.io` while the bucket still allows only localhost. Apply `packages/r2-upload-finalizer/r2-files-cors.json` with `wrangler r2 bucket cors set`, then prove the file body loaded and a page-context `fetch` of the Resource Timing R2 URL returns `{ ok: true, type: "cors" }`. Do not redeploy Pages for this.

## Stable Selectors

### Layout And Scroll

- Files route scroll owner: `.FileNodeView-editor-area`.
- Content panel: `.FileNodeView-content-panel`.
- Sidebar panel: `.FileNodeView-editor-sidebar-panel`.
- Comments tab: `#app_file_editor_sidebar_tabs_comments`.
- Agent tab: `#app_file_editor_sidebar_tabs_agent`.
- Pending tab: `#app_file_editor_sidebar_tabs_pending`.
  In the owner's big `personal/home` workspace, a full `snapshot()` of `/files` does not finish inside
  the 5 s budget. Read the Pending panel with `page.evaluate` instead: take the tab's `aria-controls`
  id, then read that panel's buttons (row actions are named `Discard changes to <path>`). Verified
  2026-09-24.
- Pending row links can shorten their visible path with `…`. Read their `aria-label` for the
  full path before accepting a selected group. Do not match the shortened text.
- There is no Metadata tab. The key-value map moved into the Properties modal; see "File Properties Modal" below.

### File Node View

- Detailed editor-surface notes: [file-node-view.md](file-node-view.md).
- Rich text editable content: `.FileEditorRichText-editor-content` while collaboration is on.
  After Properties turns collaboration off, the Save path uses
  `.FileEditorRichTextNonCollab-editor-content` instead. **Never use bare `.ProseMirror` and never
  `main`.** The route mounts at least three ProseMirror editors — the file, the AI chat composer
  (`.AiChatComposer-editor-content`), and the comment composer
  (`.ChannelsComposerControl-editor`) — so `querySelector(".ProseMirror")` can answer
  with the composer, and `main.innerText` returns the file text glued to the whole agent panel
  transcript. Either way a `text.includes(marker)` check reads as a pass on content the file does
  not hold. Verified 2026-09-01 while proving a Chitchat transcript write; non-collab class checked
  2026-09-18.
- Comments region: `getByRole("complementary", { name: "Document comments" })`.
- View picker: `[aria-label^="View:"]` in the toolbar; options render in `.FileNodeViewViewSelect-popover`
  (labels like `Rich text`, `Markdown`, `Review changes`, `File details`). Scope clicks to that
  popover — bare `[role=option]` also matches the agent panel's listboxes.
- Diff editor root: `[aria-label="File diff editor"]`.
- A Monaco diff's DOM includes removed text as well as the new text. Read
  `window.__qa.monaco().diffModified.getModel().getValue()` for the proposed full content and
  `diffOriginal.getModel().getValue()` for the saved side. Do not treat `.view-lines` text as
  the proposed file.
- Review changes button: `[data-testid="review-changes-button"]`.
- Tables in the rich editor: plain `table`, `th`, `td` selectors inside `.FileEditorRichText-editor-content`.
- Table commands menu: toolbar `getByRole("button", { name: "Table commands" })`; items are `Add row above`, `Add row below`, `Add column left`, `Add column right`, `Delete row`, `Delete column`, `Toggle header row`, `Delete table` (disabled while the caret is outside a table).
- Properties in the breadcrumb: click the current crumb (the last one, `[aria-current="page"]`) to open its menu, then pick `getByRole("menuitem", { name: "Properties" })`. The menu item carries `data-file-read-only` when the node is locked. There is no separate Properties icon button in the breadcrumb any more.
- Breadcrumb crumbs: folder crumbs are links inside `ol.FileNodeViewHeaderBreadcrumbPath-list` whose `aria-label` holds the full name while the text may end with `…`. The open node's crumb is `[aria-current="page"] button` (named by the full file name, `aria-haspopup="menu"`); its menu items are `Reveal in sidebar`, `Duplicate tab`, `Copy node id`, `Move to Trash` (`Move to Trash` only when the node can be trashed; `Reveal in sidebar` is absent for a trashed node; a pending entry gets only `Duplicate tab` and `Copy node id`). Recipe under "Breadcrumb Menu And Reveal In Sidebar" below; layout notes in `app-map.md`.

### Sidebar And Folder Browser

- Sidebar tree rows: `.FilesSidebarTreeItem[data-file-id]`.
- Sidebar selected rows: `.FilesSidebarTreeItem[data-file-id][aria-selected="true"]`. The attribute sits on the row wrapper itself; `FilesSidebarTreeItemPrimaryAction` never carries it (the row strips it before passing props down).
- For one known row, use `[role="treeitem"][data-file-id="<id>"]`. Its inner drag handle has the same file ID, so a bare ID selector matches both. Read selection and Cut markers from the row wrapper.
- Sidebar row primary action: `.FilesSidebarTreeItemPrimaryAction`.
- Sidebar row more action: `.FilesSidebarTreeItemMoreAction`. The row buttons are sticky at the
  visible right edge, so they can be clicked on any row. A deep tree (22 levels,
  `/g4-u15/…/d20/keeper.txt`) scrolls sideways: `.FilesSidebarTree` then has the class
  `FilesSidebarTree-scroll-x`. A deep chevron or name may be out of view: set
  `.FilesSidebar-content` `scrollLeft`, or focus the row (focus scrolls its icon into view). At
  `scrollLeft` 0, `auditAccessibility` lists those deep `Collapse folder …` chevrons under
  `blockedHitTargets`, covered by their own row's sticky buttons. That is expected; re-audit after a
  sideways scroll before reporting one. To
  measure a narrow sidebar, set `Emulation.setDeviceMetricsOverride` in the same call as the
  measurement; the override was gone in the next call. Checked 2026-11-01.
- Sidebar search input: `#app_files_sidebar_search input` (combobox named `Search files by name, path, or one key:value filter`); filter chips `.FilesSearchInputFilterChip`; suggestions `.FilesSearchInput-popover [role=option]`; sr-only status `.FilesSidebarTopSection [role=status]`. Recipes under "Sidebar Search Box" below.
- Locked row accessible name: `getByRole("treeitem", { name: "<name>, Read-only" })` when the lock is on that node. A parent lock does not mark a child `read-only from /path`. A writable folder with locked children can say it contains read-only items. `/meetings` after a Council meeting upload is that last shape. Expand it with `getByRole("button", { name: "Expand folder <name>, contains read-only items" })`. The visible title is an input, so `.FilesSidebarTreeItemTitle` with `hasText: /^name$/` does not match (verified 2026-08-26; row suffix recased 2026-09-18).
- Sidebar context menu: `[data-files-sidebar-tree-context][role="menu"]`. The row menu renders in `.FilesSidebarTree-menus`, right after the tree and outside `role="tree"`. See the `MyMenu` entry in `known-hazards.md`.
- Move to Trash from any menu (sidebar row, toolbar Move selected items to Trash, folder explorer row, breadcrumb) opens `getByRole("dialog", { name: /^Move .* to Trash\?$/ })`; confirm with its `Move to Trash` button, cancel with `Cancel`. When every item is refused, the refusal is a `role=alert` inside the dialog and the dialog stays open. When some items are refused and the others are in Trash, the dialog closes with a warning toast, and the refused items stay in the tree: `"<name>" was not moved to Trash: <reason>.` for one refused item, `N items were not moved to Trash. See Activity.` for several. When a lock or restricted folder inside sends Trash to the background check, the dialog closes with `Checking "<name>" before moving it to Trash. It stays in the list until the check ends. See Activity.` (`Checking N items…` for several), and the rows stay until the check passes (verified 2026-10-20). A trashed node does not resolve through `files_nodes.get_authorized_by_path`; read its id from `data-archive-row-id` in the separate Trash list. From page context, match `.FilesArchiveModal` (it unmounts while closed) and read `.MyModalHeading` (the dialog has `aria-labelledby`, no `aria-label`). For one item the visible heading cuts a long name in the middle (`Move “plugin-works…ranscript.md” to Trash?`), so read the full text from the heading's `aria-label` or match the dialog by its accessible name; the textbox `Items to move to Trash` holds the full path for one item too (verified 2026-11-17). After a sidebar confirm, `document.activeElement` is the next tree row (or the previous one when the trashed row was last); it lands about 100 ms after the dialog has closed, after a brief stop on the button that opened the dialog, so poll for it instead of reading it the moment the dialog hides. Move a selection to Trash: hold Control and click each row's `.FilesSidebarTreeItemPrimaryAction` (a Control-click on the open file's row removes it from the selection), then the sidebar header `More options` menu item `Move N selected items to Trash` opens `Move N items to Trash?` with the names, one per line, in the read-only `textbox` named `Items to move to Trash` (read its `textContent`); after the confirm only the open file's row is selected again. Cancel keeps a multi-selection: the sidebar's click-outside selection reset is off while the dialog is open. Move to Trash with the mutation directly (see "Sidebar Create Then Rename By Id") when the dialog is not what you test.
- Open Trash from the live parent folder menu. Use the sidebar header for root Trash. See "Trash View, Delete Permanently, Empty Trash" below.
- Folder explorer root: `.FileNodeViewFolderExplorer`.
- The folder toolbar's `Create files and folders` group opens a New folder dialog. Use its
  `Name` textbox and `Create folder` button. The sidebar's New folder action uses inline Rename.
- Folder explorer rows: `.FileNodeViewFolderExplorer-row`.
- The folder table row menu has Cut, Copy, Paste, Open Trash and Move to Trash, but no Rename. Paste after Cut first opens the `Move items?` box (`.FilesMoveConfirmModal`, role `dialog`); click its `Move` button. Paste after Copy opens no box. The box is fixed-position, so its `offsetParent` is `null`: a visibility filter on `offsetParent` misses it and makes the Paste look like it did nothing. Use `element.checkVisibility()` instead. Seen 2026-12-15. Open the item, use its breadcrumb menu's `Reveal in sidebar`, then focus `[role="treeitem"][data-file-id="<id>"]` and press `F2`. The textbox is named `Rename <current name>`. Escape cancels; Enter saves.
- Folder table drop target state: `.FileNodeViewFolderExplorer-row-drop-target`.
- Folder table dragging state: `.FileNodeViewFolderExplorer-row-dragging`.
- Folder table sort state: `getByRole("table", { name: "Folder contents" })` carries
  `data-sort-fields`, a JSON list with the one `{ field, direction }` pair of the shown rows, and
  `aria-busy`. The table sorts by one field (`files_sort_MAX_CLAUSES` is 1).
  `.FileNodeViewFolderExplorer` carries `data-sort-state`: `applying`, `ready` or `failed`. Read both
  the state and real status text before checking settled rows.
- The sorted header carries `data-sort-direction` (`asc` / `desc`) and `aria-sort`, and its text ends
  with an arrow (`file.name ↑`). The label is plain text: sort through the column header menu below.
  While a filter is on, the menu's Sort items of the other columns are `aria-disabled` and say
  `Remove the filter to sort by <field>`.
- Column header menu: each header has an icon button named `Column options for <label>`. Pass
  `exact: true` to `getByRole`: `Column options for file.updated` also matches `...file.updated_by`. Its menu has
  a `Sort` group (`A to Z` / `Z to A`, or the field's own direction words; each replaces the sort),
  `Filter by <label>` (puts `file.<field>:` or the metadata key in the table bar), and `Hide column`
  (disabled for file.name). Columns that cannot sort, such as `file.updated_by`, show only `Hide column`.
  Every header, chooser row, sort label and chip shows the field name (`file.name`, `file.extension`,
  `metadata.<key>`), never a second label. A sort writes a `sort_by:` token into the URL. It saves nothing.
- Folder table bar: the combobox `Filter and sort this folder` (inside the group `Table filter and
  sort`) holds the typed text. Chips are the committed tokens. The menu is `Table filter and sort
  suggestions`. See "Folder Table Filter And Sort Bar".
- Folder table row names in order: the overlay links, `getAllByRole("link", { name: /^Open / })`.
- Folder columns: `getByRole("button", { name: "Columns", exact: true })` (an icon button at the end of
  the toolbar) opens the `Columns` dialog.
  Headers and cells carry `data-column-field`; value cells also carry `data-value-state`.
  A sort does not add its field as a visible column. Select it in Columns before checking its cells.
- Value query counts: the `Folder contents` table carries `data-value-target-count` and
  `data-value-page-count`. These attributes are on the table, not `.FileNodeViewFolderExplorer`.
- The table is a `div` grid, not a `<table>`. In page context use `[role=table][aria-label="Folder contents"]`,
  rows `.FileNodeViewFolderExplorer-row[role=row]`, and headers `[role=columnheader]`. `querySelector("table")`
  answers null.
- The table starts with **5** rows. Each stream first loads up to 100 rows (`useFilesSortedChildren`).
  The first `Show more` reveals all loaded rows. Once every loaded row shows, `Show more` asks for 100
  rows beyond the shown count. Five rows on a fresh load is the preview, not a short server page.

### Large And Virtual Trees

- The sidebar scroll owner is `.FilesSidebar-content`. Only viewport rows and active controls stay
  mounted. DOM row count is not the workspace file count. Use `[role="treeitem"][data-file-id="<id>"]`
  for a known row; the absolute outer wrapper is only presentation.
- Scroll with the pointer inside the sidebar, then locate the row again. An offscreen row can leave
  the DOM between observations. Do not reuse a saved box for drag start. Confirm both boxes in view
  immediately before mouse-down, and release mouse and Escape after a failed drag probe.
- Test keyboard focus on both root and file routes. Ctrl-click or Shift-click a row, let a live tree
  update arrive, then press ArrowDown. Check the exact focused row id separately from selection.
  The synthetic root has no DOM row. Also check rename cancel/re-entry/save and Properties/Share
  close, including focus again after 200–400 ms.
- The tree uses a roving tabindex: one row has `tabIndex 0`, the rest `-1`. A script `.focus()` on a
  `-1` row does not move the tree's own focused item, so the next ArrowDown looks dead. Reach the
  tree with real Tab presses (from the search input it took 7 on `qa-browser/home`), then use
  arrows. Checked 2026-09-25.
- `Failed to scroll to index ... after 10 attempts` is an unresolved scroll result. Record the
  focused id, scroll offset, row count, and build. A later wheel scroll does not prove End or drag
  auto-scroll passed. Test those actions separately.
- Narrow sidebar: the action row under the search box has five 36 px buttons, a gap and padding, about
  220 px. In a narrower pane the right group (Expand root folders, Collapse all, More options) wraps
  to a second line, aligned right (`.FilesSidebarTopSection-actions`, 2026-12-16). Before that, a
  pane of about 186 px cut More options in half. The right group alone still needs about 140 px.
  The sidebar panel stops at 170 px (`FILES_SIDEBAR_MIN_WIDTH` in `file-node-view.tsx`, turned into
  a percent of the measured panel group), so a drag or a narrow saved width cannot go below that.
  Before 2026-12-16 it had no minimum, and at 100 px More options was clipped. In multi-select mode the row
  stays one line and the "N items selected" label is cut with an ellipsis.
  Live check 2026-12-16: a drag stops at 170 px. In a 700 px viewport the sidebar is 170 px and the main
  panel 272 px. Below about 540 px the 60% cap wins (520 px viewport: sidebar 157 px, main 105 px). A
  saved `[5,95]` opens at 170 px after a reload, and the stored value stays `[5,95]` until the next drag.
  When the window gets wide again, the sidebar goes back to the saved width (or the default 24%), not the
  raised minimum (since 2026-12-17). A keyboard resize is not saved, so a window resize also undoes it.
  Read the width from the panel box, not from `aria-valuemin` on the separator: right after a load it
  still says 0 and only changes on the next layout change. Before a later 2026-12-16 fix, the header
  `Close` button at 170 px and the open file's row at the default width had their right corners under
  the `Resize files sidebar` handle (`blockedHitTargets`). Now the header title shrinks and clips, and
  the tree scroll box ends 3 px before the handle. The 24 px grip in the middle of the handle is a
  visual mark only (`pointer-events: none`), so it takes no clicks.
  Live check 2026-12-17 (frontend `969c21101`): drag to 29% at 1920 px, 520 px (60% cap), 1920 px again
  gives 29% back. A saved `[5,95]` paints 170 px from the first frame (an init-script rAF recorder saw no
  5% frame). The dev console then warns `Panel "..." has an invalid configuration: default size should
  not be less than min size`; that is the library's dev check on the saved size, not a bug. Since
  `ca30e9262` the `<a>` around the header title shrinks too: at 170 px the `Files` link ends 8 px before
  `Close`, its text clips, and the sidebar audit lists 0 blocked targets (checked live 2026-12-17; with
  the rule turned off in the page the link ran 5 px under Close again). The open file's `.FilesSidebarTreeItemPrimaryAction` box is wider than the pane
  (the scroll box clips it), so hit-test its sticky `More actions` button or the scroll box
  `clientWidth` edge, not the row's right edge. A Trash row `More actions` button 3 px under the grip
  box opened its menu on a real click there. For a narrow viewport use
  `getCDPSession({ page: state.page })`; `context.newCDPSession` fails in extension mode.
  Check control hit targets as well as document overflow. The QA profile can carry a narrow saved width (14% on 2026-09-20 hid `More options` under the
  editor). The panel sizes live in `localStorage["app_state::resizable_panel::main_panel"]` as
  `[sidebarPercent, mainPercent]`; write `[24,76]` (the default) and reload. Only a drag end
  persists a size, so a keyboard resize on the `Resize files sidebar` separator is lost on reload.
  To drag it, `mouse.down()` on the separator, `mouse.move(x ± dx, y, { steps: 4 })`, `mouse.up()`.
  In a background tab a 10-step move hit the 5 s timeout and left the button held: every hit test
  then landed on `.MyPanelGroup.FileNodeView`. Call `mouse.up()` before anything else, then read
  `aria-valuenow` (2026-12-16).
- Load time (verified 2026-09-23 on `sybill-demo/demo`, whose `/people` holds 9666 children): the
  sidebar loads open folders only, so time the root and a big folder separately. For the root, open
  the route in a fresh tab and poll `[role="tree"] [role="treeitem"]` every 100 ms until one exists.
  Count `files_tree:list_tree_children` in `page.on("websocket")` `framesent` payloads. For a
  folder, focus its row, press ArrowRight, and poll `[aria-level="2"]`. Expected on local dev: root
  rows about 300 ms after the first `list_tree_children` frame, `/people` children in about 400–500 ms.
  The first run after a Convex push or a Vite reload is slower; measure twice.
- Startup before the tree query: most of a page load happens before `list_tree_children` is sent
  (Clerk token, `resolve-user`, Convex sign-in, billing, membership). To see the chain, listen to CDP
  `Network.requestWillBeSent`/`responseReceived` and `Network.webSocketFrameSent`/`Received` on one
  clock (`e.timestamp`), then reload. Map `"queryId":N,"udfPath":"..."` from sent frames, so each
  received `Transition` can name the queries it answers. For the real first-row time, use
  `page.addInitScript` with a `MutationObserver` that records `performance.now()` when the first
  treeitem appears. A poll adds 300–500 ms. Measured on Pages, warm (2026-09-23): tree query sent at
  about 2.2 s, first row at about 2.65 s.
- Tree paging: each open folder loads 200 subfolders and 200 files per page. Scroll with
  `.FilesSidebar-content` `scrollTop = scrollHeight`, wait about 1.5 s, and read `aria-setsize` of the
  last `[aria-level="2"]` row: it should grow (`/people`: 403, 803, 1203, …) and stay still once you
  stop scrolling. Scrolling the last rendered row into view does not reach the end: rows are virtual,
  so that row is only the last one in the DOM. Frames on an already-open socket do not fire
  `page.on("websocket")`; use `getCDPSession` and `Network.webSocketFrameSent` for a live tab.
- A deep link `?nodeId=<id>` for a row past the first page shows that row selected under its expanded
  folder before the folder's pages reach it (`get_tree_ancestors`). Its `aria-posinset` changes as the
  pages arrive.
- A stored binary can be present and downloadable while its workspace has no matching enabled
  viewer plugin. Record that as a preview limit. Verify bytes, node/asset ids, and Properties
  separately; do not re-upload the file or install plugins just to make a preview check pass.

## Upload Fixtures

Deterministic assets in `.agents/skills/app-playwriter-harness/assets/files/`:

- `r2-upload-sample.pdf` — PDF source-to-shadow conversion checks.
- `r2-upload-markdown-sample.md` — Markdown upload checks; it must become a normal editable Markdown node instead of a source-conversion panel.
- `shapes.png` — image-plugin QA: a red circle, a blue square, a green triangle, and the text `BONOBO QA IMAGE` on a white background.
- `speakers.wav` — video-plugin QA (audio path, ~39s): two distinct TTS voices alternating scripted lines about the quarterly budget, a penguin research station, the marketing plan, and a solar bicycle.
- `speakers.mp4` — video-plugin QA (video path, exercises the Modal audio extractor): the same `speakers.wav` audio muxed over a solid-color video track.

Plain-text document QA fixtures (plain-text-docs §11.5). Upload them in the throwaway non-default org, not the user's workspace. Bytes are pinned — regenerate only with the recorded generator, never by hand:

| Fixture                            | Purpose                                                                                                                                                                                                       | Bytes | Lines | SHA-256                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ----- | ------------------------------------------------------------------ |
| `qa-plain.json`                    | Pretty JSON becomes an editable plain-text document; token `BONOBO_QA_PLAIN_JSON_2026`.                                                                                                                       | 106   | 6     | `983e9aed87de77edbe28410e7351ac063799d69da26bbb1d83022ccc9da8ac89` |
| `qa-plain.yaml`                    | Starts with `---` to prove plain-text YAML never enters frontmatter parsing; token `BONOBO_QA_PLAIN_YAML_2026`.                                                                                               | 88    | 7     | `197253fd06f6c2c9e26f30577acff0252c07d9edb3396ed12a55fa973b48909b` |
| `qa-plain.csv`                     | CSV upload conversion; token `BONOBO_QA_PLAIN_CSV_2026`.                                                                                                                                                      | 65    | 3     | `37493e05d743d87b8a3a3a8c079f54849935423a3b7499da488f19a8f13a9791` |
| `qa-plain.txt`                     | Plain `.txt` upload conversion; token `BONOBO_QA_PLAIN_TXT_2026`.                                                                                                                                             | 118   | 3     | `1f437490ce737b637202e432afb01f544ac6361b4d3a3c9fc21727b9fc2d2961` |
| `qa-plain-bom.csv`                 | UTF-8 BOM + CRLF bytes; the stored document must be LF text without the BOM; token `BONOBO_QA_PLAIN_BOM_CSV_2026`.                                                                                            | 54    | 2     | `d002e97a17daf90711b1aca0f9d092afd84e60c5772c8b590d4e148fc9956042` |
| `qa-plain-minified.json`           | One line, no trailing newline; token `BONOBO_QA_PLAIN_MINIFIED_JSON_2026`.                                                                                                                                    | 85    | 1     | `dbb7640688394098fbce3383fffe56de03ecb71b83f190a03507275262829fd7` |
| `qa-plain-invalid-utf8.txt`        | Carries one lone `0xFF` byte, so the upload conversion's fatal UTF-8 decode fails: the node keeps the stored blob (no editable conversion), and the fallback settle still dispatches the plugin upload event. | 15    | 1     | `cb1715d56c0e816cbca6f4299a0a3edadc3fc9bf96e337fe49f0f4092d515dca` |
| `qa-frontmatter-overcap.md`        | Markdown with 129 frontmatter keys — one over `files_metadata_MAX_FRONTMATTER_FIELDS` (128); token `BONOBO_QA_FRONTMATTER_OVERCAP_2026`.                                                                      | 2418  | 135   | `8cb33857771b68cee0dfce80ca73a28214ed3af89f134a0f24db429c28d4d599` |
| `qa-frontmatter-values-overcap.md` | Markdown with one `tags` array of 600 unique values — over `files_metadata_MAX_FRONTMATTER_INDEX_DOCUMENTS` (512); token `BONOBO_QA_FRONTMATTER_VALUES_OVERCAP_2026`.                                         | 7295  | 607   | `c3cd45983e3432693a91a9b9270f1a70e8add08c2e6a39948436db3ad3c855aa` |

Generator (records the exact bytes): `../experiment--t3-chat-+personal/+ai/plain-text-docs-2026-08-09/generate-qa-fixtures.mjs`.

`qa-plain-invalid-utf8.txt` is not in that generator. Regenerate it with this one-liner from the repo root (a Buffer write, because a text editor would replace the invalid byte):

```powershell
vp env exec node -e "require('node:fs').writeFileSync('.agents/skills/app-playwriter-harness/assets/files/qa-plain-invalid-utf8.txt', Buffer.from([0x69,0x6e,0x76,0x61,0x6c,0x69,0x64,0x20,0xff,0x20,0x62,0x79,0x74,0x65,0x0a]))"
```

Do not commit an over-cap text fixture. When a flow needs one, generate it into the personal scratch folder and delete it after the run:

```powershell
vp env exec node -e "require('node:fs').writeFileSync('../experiment--t3-chat-+personal/+ai/<task-folder>/qa-plain-overcap.txt', 'over-cap filler BONOBO_QA_OVERCAP_2026\n'.repeat(140000))"
```

That is ~5.4 MB. Any text upload over `files_MAX_TEXT_CONTENT_BYTES` (900,000 bytes) keeps the stored blob: the conversion checks the declared asset size before its GET, so it settles without fetching the bucket bytes at all.

The two frontmatter fixtures prove conversion, not refusal: an over-cap frontmatter `.md` still converts to an editable rich-text document, and the background index worker indexes all of its frontmatter in pages. `qa-frontmatter-overcap.md` trips the 128-field cap; `qa-frontmatter-values-overcap.md` trips the 512 index-document cap through one 600-value array. Uploading either requires the upload frontmatter preflight in `convex/r2.ts` (landed 2026-08-10) to be deployed. Without it the conversion throws in the infinite-retry workpool: the upload never publishes and every retry re-uploads both R2 objects. Check the deployment before uploading them.

### Shared Stored Upload Rules

Stored uploads require a paid workspace payer. The declared size must be a safe integer from zero
through 2 GiB. Admission reads the workspace's `stored_file_bytes` counter before creating a node,
asset, or quota doc. Valid publication counts real bytes and costs one cent per started 20 MiB,
with a one-cent minimum. Repeated events and recovery must not count or charge again.

Use a QA folder in `chitchat-qa`, where uploads do not start the user's upload plugins.
Drive `.FilesSidebar input[type=file]:not([webkitdirectory])` with one absolute file path per call.
In an empty workspace with no selected row, that input took the file but started no upload and showed
no error (seen 2026-12-02). The toolbar `More options` > `Upload file` chooser worked there.
Keep fixtures in the personal task folder. A large `setInputFiles` can exceed five seconds after it
has started the upload. The sidebar resizes a PNG, JPEG or WebP over 2048 px to fit 2048 px before
upload (`files-image-compression.ts`), so the stored file can be much smaller than the one you sent.
For a large image fixture, keep it at 2048 px or less and grow its bytes instead, for example with a
16-bit PNG (seen 2026-10-22). After a timeout, inspect the folder and backend before retrying.
A name that already exists in the folder uploads nothing until you choose: it opens the
`File already exists` dialog (`.FilesSidebarUploadConflictModal`, Rename or Replace), not a toast.
Look for that dialog before you report that an upload did nothing (seen 2026-10-21).

Read the published asset and counter, then use the bounded `billing.inspect_polar_billing_page`
operator door to check sandbox `file_upload` events and their amount and bytes. Follow the billing
skill's deployment, user, customer, and server guards. A completed queue may already be empty;
record that limit instead of claiming that a live queued payload was captured.

The exact 50 MiB price check needs 52,428,800 bytes, one event with amount 3, and a counter increase
of that many bytes. Reuse the catalog fixture for reads. To check publication again, use the same
folder and keep the real R2 size, asset id, counter and sandbox event in the receipt. Replay the
normal settlement door only on that published QA asset; follow `convex-admin-ops`. Require an
unchanged asset and counter, and the same single provider event after the replay.

For an oversized check, mint a normal QA target through the signed-in app, then PUT one extra byte
from the personal task folder. Keep its signed URL private. Assert that the node and asset disappear,
the exact-key deletion job keeps the signed PUT window, and the counter and provider events stay
unchanged. Use the recovery action tests for the lost-event case when the normal live event arrives.

### Upload Conversion Proof By Bytes

To prove an upload converted byte-exactly, hash the served content instead of reading editor panes (verified 2026-08-10 on `qa-plain.yaml`: hash match, leading `---` intact — which proves conversion, not frontmatter stripping):

```js
// Call 1 (page context): sign the download as the user, park the URL on state.
state.dl = await state.page.evaluate(async (nodeId) => {
	const m = await import("/src/lib/app-convex-client.ts");
	const membership = await m.app_convex.query(
		m.app_convex_api.organizations.get_membership_by_organization_workspace_name,
		{
			organizationName: "personal",
			workspaceName: "home",
		},
	);
	const r = await m.app_convex.action(m.app_convex_api.r2.create_signed_download_url, {
		membershipId: membership._id,
		fileNodeId: nodeId,
	});
	return r._yay ? r._yay.url : { err: r._nay.message };
}, state.nodeId);

// Call 2 (sandbox, so a page reload cannot kill it): fetch and hash.
const buf = Buffer.from(await (await fetch(state.dl)).arrayBuffer());
console.log(require("node:crypto").createHash("sha256").update(buf).digest("hex"));
```

Compare against the table's pinned SHA-256. Two caveats: the comparison holds only for fixtures already stored as LF without a BOM — `qa-plain-bom.csv` deliberately does not round-trip, because the stored document drops the BOM and stores LF. And since 2026-08-10 the signed GET serves editable text as an `attachment` with the name-derived type, so assert on bytes, never on the disposition or the URL string.

To find a saved file's id from its path, use `files_nodes.get_authorized_by_path({ membershipId, path })`
(`{ nodeId, name, kind, assetId }` or null; a trashed file reads null). Its metadata is
`files_metadata.get_entries({ membershipId, fileNodeId })`, an array of `{ key, value }`.

A private pending file (an agent-created file, the `pendingNodeId` in a tool card's `Open in Files`
link) needs another door. Read `files_pending_target.get_file_pending_target({ membershipId, target:
{ kind: "private", id } })` first, then call `create_private_pending_download_url` with `target`,
`pendingUpdateId: entry.pendingUpdate._id`, `reviewedRevision: entry.pendingUpdate.revision`, and
`creationGeneration: entry.node.creationGeneration`. All three are required; a missing one fails
with an `ArgumentValidationError`. To remove it afterwards, `discard_file_pending_update` takes the
same `target`, `pendingUpdateId`, and `reviewedRevision`. Verified 2026-09-23.

To test an agent delete without a chat turn, make the proposal with
`convex run files_pending_updates:upsert_file_pending_archive_in_db` and the args
`{ organizationId, workspaceId, userId, target: { kind: "saved", id } }` (all from the membership doc).
Run it from Git Bash: PowerShell 5.1 strips the JSON quotes. The Pending changes tab then shows
`Accept delete of /<path>` and `Discard delete of /<path>`. To check a lock refusal, set a child's
flag with `files_nodes.read_only_set({ membershipId, nodeId, readOnly: true })`
first. Accept then ends with "0 saved, 1 need review" and "This item is read-only.", and the folder
stays active. Clean up with Discard delete and `readOnly: false`. The new setter is a source contract
pending native QA; the earlier delete flow was verified 2026-10-19.

A delete the user asked to make despite Read-only (`rm --ignore-read-only`, or the same upsert with
`ignoreReadOnly: true`) shows the caption `Deleted · ignores Read-only`, carries
`data-ignores-read-only` on the row, and names its buttons `Accept delete of /<path>, ignoring Read-only`.
The row Accept moves it to Trash and the items keep their flag. `Accept all` first opens a dialog that
lists those paths, with `Cancel` (focused), `Skip them` and `Delete them too`. To restore, call
`files_nodes.unarchive_nodes({ membershipId, nodeIds })`, then `read_only_set(... readOnly: false)`.
Verified 2026-10-31 on `/u55` in `chitchat-qa/xfer-qa-0914`. Second-user check, same day: make
`qa.perm.member`'s proposal with the upsert above (its `userId`), then as owner `restrict_node` an item
inside and grant the member `read`. The member's Accept stays enabled, and the run then stops with
"Permission denied". After a `write` grant the same Accept succeeds.

A Move that replaces a Read-only file: the agent's `mv` refuses an existing destination name
("mv: The destination already exists"); `mv -f` drafts a Move that replaces it (`Replaced` caption).
The draft itself is refused while the destination is locked, so clear the flag, draft, then set it again.
The row's Accept is then disabled, because the Pending tab checks that the replaced file is writable.
To reach the server check, call `files_pending_update_runs.start` (`kind: "accept"`, the row's
`pendingUpdateId` and `revision` from `files_pending_target.get_file_pending_target`) and `seal` from page
context. The run ends "Some changes still need review."; `files_pending_update_runs.list_items` gives the
item text "The destination file is read-only. Unlock it, then try again." Fixture: the "Move that
replaces a Read-only file" row in the qa-data catalog. Verified 2026-11-01.

## Common Gotchas

- Editor mode radios are small native inputs. If a radio locator times out, click the matching `#app_main_header_content label`.
- Uploaded source files and generated `.md` siblings can share filename prefixes. Use exact role-name locators for per-node actions, such as `getByRole("button", { name: "More actions for qa.pdf", exact: true })`.
- The folder explorer and sidebar tree can expose duplicate action names. Scope to the owning tree row, folder row, or panel before clicking.
- Share modal: open it with `getByRole("button", { name: "Share <file name>" })` in the header. The add field is `getByRole("combobox", { name: "Person, role, or app to add" })` (also `[data-principal-picker-value]`). Click it or type into it to open the menu, then click `[data-principal-picker-option="user:<id>"]` or an option by name. The menu is a `.MyComboboxPopover`; scope option reads to `.PrincipalPicker-popover`, because a bare `[role=option]` first matches the hidden options of the file view select. See the share modal entry in `app-map.md`. Changed 2026-10-28.
- Inline create/rename inputs may stop matching by old value after `fill(...)`; re-locate by the new value or use `state.page.keyboard.press("Enter")` after confirming focus.
- Submitting an empty inline rename closes it without saving. To check visible validation, submit a duplicate sibling name; the input stays focused with an error. After Escape, wait for focus to return to the row before testing arrow keys or F2 again.
- When a folder is selected, `New file` and `New folder` exist twice: once in the sidebar toolbar and once in the folder view toolbar. `getByRole("button", { name: "New file" })` is then a strict-mode violation. Scope to the sidebar with `.FilesSidebarTopSection-actions-icon-button[aria-label="New file"]`.
- A folder-explorer row's visible name (`span.FileNodeViewFolderExplorer-link`) is covered by a full-row overlay link, so clicking the text reports `intercepts pointer events`. Click the overlay by its accessible name instead: `getByRole("link", { name: "Open <name>" })`. That error message is also the quickest way to read a fixture's `nodeId`, because the overlay's `href` carries it.
- The sidebar toolbar `New file` / `New folder` buttons create at root with a generated `new-file*.md` / `new-folder*` name. After saving, they select the new node, navigate to it, and open inline rename. Wait for `input[aria-label="Rename <current name>"]` before typing. There is no create dialog. A slash path such as `qa-root/docs/api.md` moves the node and creates missing folders.
- The folder view toolbar has a different create flow: scope to `toolbar "File actions"`, choose
  `New folder`, fill the dialog's `Name` input, and press Enter. This creates inside the open folder.
- Pending row controls inherit disabled state from their fieldsets. Use `locator.isDisabled()` or `element.matches(":disabled")`; `button.disabled` only reads the button's own attribute. Check focus after a focused action becomes pending, then check menu and arrow access again after it finishes.
- To restore an item, open its parent folder's Trash. Use the row menu and choose `Restore`. A folder's menu item includes a note about the items inside it. Match it with `getByRole("menuitem", { name: /^Restore\b/ })`.
- Rename the live parent. The folder Trash header should show the new path. The owner can check the old path under `All deleted items`.
- A folder's Trash in the UI lists saved items only. To see draft deletes, run `trash ls <folder>` in the agent's bash. On the local self-hosted backend you can run bash without an AI chat: create an empty thread with `ai_chat.thread_create`, read `membershipLifetime` from `internal.ai_chat_workspaces.capture`, then call `internal.bash.run` with `convex run --env-file .env.self-hosted.local` (`wakeAgent`, `output` and `run` set to `null`). `rm <path>` makes a draft delete, and `trash restore --id <nodeId>:pending` undoes it. Pass the JSON args with `execFileSync`, not through a shell. Used 2026-12-15.
- To check access, move a test file to Trash. Restrict its live parent to the owner. Check that the other account loses access to the folder's Trash and the file's direct link. The owner should still see the file under the same folder id. Remove the restriction and restore the file.
- For sharing after a restricted folder is deleted, reuse the kept `shared` Trash fixture in the
  `qa-data` catalog. Its own Can view share lets `qa.perm.member` open the direct Files link in a
  scratch browser, even though its restricted folder is gone. The owner is not a refusal check.
  Compare Share's base-access text with the person's actual access; a missing folder must not look
  like open workspace access or imply that its own added people lost access.
- To check last-share or last-consent cleanup, start with a live empty folder. Add the share or
  plugin choice, wait for it to apply, then confirm Move to Trash. Read both extended-scope pointers
  before and after native Remove. Distinguish an absent parent pointer from null. Keep the archive
  ID and path in the readback too. Removing the last access from a root in Trash must not rewrite
  its pointers.
  To prove plugin access ends, choose an item inside a restricted folder with no other applied
  choice covering it. Do not choose the restricted root itself: it needs no extended anchor.
- A plugin's live file picker clears a selection when it enters Trash, so an online stale form
  cannot reach the server's Save refusal. Use page-only offline mode on the owned QA form tab
  (`getCDPSession` and `Network.emulateNetworkConditions`), then click the real Save button.
  Confirm Save stays pending and no permission write lands. Move the item to Trash in another
  online QA tab. Save a data baseline after Trash completes, then bring the form tab online.
  Require a real socket reconnect, the Restore-first refusal, and unchanged pair, consent and
  node fields. A timeout can finish later; inspect the page before retrying. Always restore
  online mode, call `Network.disable`, and remove temporary handles. Never take the shared
  browser context offline. Verified 2026-11-11.
- A restricted folder's row button also gains a suffix: `More actions for <name> restricted`. So an `exact: true` locator stops matching right after you restrict it. Use a prefix regex such as `/^More actions for copy-4( |$)/`, scoped to `getByRole("tree", { name: "Files" })`, because the folder explorer shows the same button name.
- Use real drag gestures for drag/drop checks. Do not use `dispatchEvent`, DOM `element.click()`, or forced clicks.

## High-Value Recipes

- Full action timing checklist and replay rules: [files-profiling.md](files-profiling.md).

### Folder Jobs: Move, Move to Trash, Restore, Restrict, Copy Queue

Move and Copy use Transfer runs. Move uses paged cohorts. Copy uses Transfer discovery and
workers, with a subtree-op waiter for overlapping jobs. Move to Trash,
Restore and Restrict have their own job paths. See the `files-explorer-tree` skill. Use a folder
with more than 75 items, so it needs several steps. Existing QA folders include `copy-2` (104
items), `copy-3` (208 items), and `copy-4` (416 items). Check the QA catalog before using them.

- Drive the action from the tree row menus: Cut or Copy on one row, then `Paste` on the target row.
  For root Paste, focus the Files tree container and press Control+V. A one-source paste
  opens no dialog. A headless scratch Chrome opens a small window that hides the sidebar `More
  options` button, so call `page.setViewportSize({ width: 1500, height: 950 })` first. Keep the click
  and the Activity sampling in separate calls. If one call times out while it samples, the paste has
  already run. Read the job state before you paste again. After a cut paste the clipboard is empty,
  so `Paste` stays disabled.
- Sample Activities from page context while the job runs. Import
  `/src/lib/app-convex-client.ts` and poll `activities_feed.list_page` with `section: "active"`. Read
  `source.kind`, `title`, `status`, `feedVisible`, and `controls.canStop`. A cut paste shows the
  single Transfer Activity with progress and Stop. Its cohort work has no second card. A restrict
  shows no card at all: its Activity has `feedVisible: false`, so the active list stays empty. Read it
  with `convex data activities --limit 3` instead.
- For Trash and restore, `files_nodes.archive_nodes` and `unarchive_nodes` take `{ membershipId,
  nodeIds }` from the same page context. The ids of trashed roots stay the same. Move to Trash only. Never delete catalog folders.
- `files_nodes.rename_node` cannot move a file to another folder. Its `path` is relative to the
  node's parent, and a leading `/` does not change that (see `known-hazards.md`). Move with the
  row menus `Cut` and `Paste` instead.
- A copy that overlaps a running job waits. `convex data files_subtree_ops` shows it `queued` with
  `blockedByOpId` set. When the blocker ends, it becomes `running` and its card shows Stop.
- For Move and Copy, use `files_transfer_status.get` and `list_items`. For repair, Move to Trash, Restore and
  Restrict work, read `files_subtree_ops`, `files_subtree_op_walks` (the step
  number), and `files_subtree_op_nodes` (the folder queue). All three are empty when no job runs. Read
  each step's result with `convex data _scheduled_functions --limit 60` and look for
  `files_subtree_ops.js:advance`. A failed step shows `state.kind: "failed"` with the error.
- A Move can show its new placement before it repairs the stored `files_nodes` headers. Keep that
  visible frame as the UI timing. Before checking raw headers, wait for that exact Move's cohort
  to be `complete` with the `after` view and its Activity to be `succeeded`. Then check final paths,
  metadata, access and released claims. A wrong final header still fails the check.
- Check a Move path refusal as a member who cannot open a nested folder. Use the catalog's
  `c2-move-limit` fixture. The error may name the selected source and the 1,024-character limit,
  but must not name the hidden leaf or its new path length. Read back the original paths after refusal.
- Check a guest root table with and without a custom metadata filter. Both must stay empty;
  `Shared with you` must still open shared roots. Restore the member's role and metadata after testing.
  The sidebar search box answers a guest differently: see "Guest search limits" under "Sidebar Search Box".
- Check stored paths with `convex run files_nodes:search_paths` and `{ organizationId, workspaceId,
  visibilityUserId, pathQuery, numItems: 1000, cursor }`. Page with `continueCursor` until
  `isDone`. After a move, no hit may keep the old path prefix. `pathQuery` is a search index text
  query: an empty one returns 0 hits. To count every item under a folder, run "Walk The Files Tree
  From Page Context" in `snippets.md` with `startId` set to the folder id, and count the rows. It
  starts without `await` and parks the result, because a big folder takes longer than 5 s.
- Check stored scope the same way, with a plain member as `visibilityUserId` (`qa.perm.viewer`).
  The owner sees everything, so an owner readback proves nothing. After a restrict of a folder the
  member cannot open, the member must see 0 items under it. After unrestrict, all of them again.
- A UI list while a Move runs (search box, `file.path` suggestions, `@` picker): open the list and
  type first, then accept the complete Move from page context (`files_transfer.accept_input`
  through `app_convex`), so focus stays in the list. Read `files_tree.get_workspace_move_view`:
  `cohortId` is set while the Move view is on. Read the rows in the same call. A list that reads
  only one stream throws or goes empty in that window. `chitchat-qa/xfer-qa-0914:/g4-many` (about
  60 files) into `/u16` and back works. Its Move view stayed on from seconds to over an hour on
  2026-10-10, depending on machine load. To move it back without a browser, run
  `files_transfer:accept_input` with `convex run --identity` (the identity needs `email`, see
  `snippets.md`).
- A Move started while the index queue is busy (a write burst in the same workspace) can fail to
  start. Seen 2026-12-17 on `f897ed22d` at high machine load: `files_transfer:accept_input` lost
  every write-conflict retry to `files_index:advance` on `files_index_tickets`. The page then logs
  `WebSocket closed with code 1013: OptimisticConcurrencyControlFailure`, shows a `Loading…` toast,
  keeps the cut marks and disables `Paste`. After a reload, a `role=alert` says `A Move selection is
  saved in this browser. Resume only if you still want to move these items.` with `Resume Move` and
  `Discard saved Move`. The dev-only `Open TanStack Router Devtools` button covers these buttons, so
  focus `Resume Move` and press Enter. Read `convex data activities` to see whether a Move started.
  A Move that did start can also sit for minutes between roots: its next `files_transfer:advance`
  stays `pending` in `_scheduled_functions` until the index queue is empty, with no wait notice.
- Open `Notifications` to check a Move's wait reason. The toast can still say `Moving 3 items…`
  while the active `Move files` card says `Waiting for search indexing in this workspace to finish.`
  Check the Move's place in `files_index_tickets` too. A Move can be first and still wait for
  the scheduler. Compare the job's `scheduledTime` in milliseconds with the first matching
  `Scheduler` log's `executionTimestamp` in seconds times 1,000. Include the first try if it retried.
- A plain Move from page context, when the UI or a `press-api` key cannot do it: call
  `files_transfer.accept_input` with `{ membershipId, requestId: crypto.randomUUID(), kind: "move",
  expectedSourceCount: sourceIds.length, sourceIds, targetParentId }`. `_yay.runId` names the run;
  read the new paths back after it ends. This is the same call the Cut and Paste flow makes
  (`files-clipboard.tsx`). Used 2026-11-18 when the API `mv` was refused as "sharing".
- Move access while another job runs: accept complete public Move input. Check its
  accepted wait, then change the actor's access before the next root starts. Read `get` and
  `list_items` until the run ends. The next worker must check fresh access. Completed roots stay
  moved; a denied root keeps its old placement. Check every path and the error. Use a separate
  positive run after access is restored. The old synchronous Move race recipe is retired.
  A request accepted before a job ends does not prove when its worker checked access. Record
  the blocker and worker states too. Read the run before retrying a timed-out input call.
- Owner search while a Trash job runs (verified 2026-09-27 with a search door since removed):
  move the catalog file `/two-roots-qa-0921.txt` (text `TEAM_QA_0921`) to
  `/copy-4/copy-3/copy-2/copy-1/seed/f49/`, move `copy-4` to Trash, and poll
  `files_nodes.search_saved({ membershipId, clause: { kind: "content", text: "TEAM_QA_0921" },
  paginationOpts: { numItems: 50, cursor: null } })` together with `files_archive_runs.get` every
  50 ms. `search_saved` checks only the file's own `archiveOperationId`. The owner reader's rule for
  a stamped folder (`files_search_db_create_reader`) now serves only the agent's `search` (the
  internal `files_nodes:text_search_files`), which a page-context poll cannot reach.
  `archive_nodes` returns the `runId` in `_yay.runId`. A folder with no lock inside is in Trash when
  the request returns, but the file must still be a hit. It must be gone once the job ends. When you
  read `archiveOperationId`, compare it with `null`. Do not use `?? fallback`, which also replaces a
  real `null`. Restore `copy-4` and move the file back to the root afterwards. The pending-delete
  recipe further down polls search the same way.
- New folder at the path of a folder still moving to Trash (verified 2026-11-08 as `qa.perm.member`
  with `chitchat-qa/xfer-qa-0914:/u55`, 23 subfolders): in ONE page-context call, run
  `archive_nodes` for the folder, then at once `files_nodes.create_folder_node({ membershipId,
  parentId: "root", path: "u55" })`. The request puts only the top item in Trash, so the first create
  must refuse with `path_busy` and `"/u55" is still being updated. Wait for it to finish, or use another
  name.` For the API, call `POST /api/v1/files/mkdir` with `{ paths: ["/u55"] }` from the same call
  with a member key (`files:write`) held in `state`: it answers 409 with the same message. Stop at the
  first `path_busy`, because a create after the job ends makes a real folder. When
  `/u55/c22/sibling.md` no longer resolves, `unarchive_nodes` brings `/u55` back with the same ids.

### Shared Cloud Browser End To End

Needs `AI_CHAT_BROWSER_ENABLED=true` on the dev deployment and an HTML file (search `.html` in the sidebar; dismiss the suggestions dialog with Escape before clicking a row or the click times out behind it).

- Open the HTML file, choose `Code + Browser` from the `View` combobox, then click `Start shared browser`. Wait for the `Watching. Take control to click and type.` text (up to 120 s for the first provider boot).
- The live viewer is `role=application` named `Shared browser page. Type and click to drive it; Tab goes to the page, Escape leaves it.` (view-only when input is off, with `tabIndex=-1`); status, source hash, countdown, and controls live in `.FilesBrowser`.
- `Take control` → wait for `You have control` + `Resume agent` before sending input. Clicking and wheeling in the same call as Take can arrive before control changes. Resume returns to `Live`.
- Agent run: sidebar Agent tab, select a `New chat` tab, fill `.AiChatComposer-editor-content`, wait for `[data-testid="ai-chat-send-button"]` to enable, send. The snippet receives `page, frame, expect, emitFile`; name that scope in the prompt. Wait for Stop to appear first, then waitIdle per `agent-panel.md`.
- A `Browser run` card shows a short status such as `Browser succeeded.`. Each output file adds an `Open in Files` link in both chat surfaces. The card has no image preview or raw tool text. The browser panel has no Results list. Follow the screenshot recipe below to review the files.
- Reload, Focus/Exit focus (editor collapses but stays mounted; focus returns to it), `End browser` (start card returns, no session left).
- Popout: `Pop out` opens `/files/browser?session=…`. If its first Playwriter handle hangs, bind the same existing URL in a second owned session (see known-hazards). Click `Focus popout` in the opener before retrying native popup controls. Switch the opener to Code or another file, then click `Dock in Files` in the popout. Require the popup to close and the opener to return to the live Browser view. With human control active, require a real page click to work. To see whether the opener received the handoff, add a probe in the opener before `Pop out`: a `message` listener that pushes `e.data.kind` for kinds starting with `browser-` onto a window array. A good run logs `browser-takeover`, then `browser-dock-request`. When the popout tab's CDP input or snapshot hangs, press `Dock in Files` from `state.child.evaluate` with a DOM `click()` on `.FilesBrowser button[aria-label="Dock in Files"]`, wrapped in a 3 s `Promise.race`; it runs the same React handler. For the counter, map page coordinates onto the contained viewer image (`scale = min(w/1280, h/800)`, centered). In `01-stateful-app.html`, `Click me` is near page `(79, 229)`. Verified 2026-09-27: the opener docked within 2 s, and after Take control one click showed `Clicks 1` on the same page.
- Pointer check: use an HTML fixture with a click counter, double-click counter, text input, range slider, and a tall page. Compute pointer positions from the contained image rectangle, excluding black margins. Check JPEG dimensions match the hello viewport. Confirm values through a read-only `browser run` in the same chat after Resume.
- Create that fixture with sidebar `More options` → `Upload file`, using a `.html` file with MIME type `text/html`. Renaming a new Markdown file to `.html` keeps its Markdown content type and does not add the Browser view.
- For two viewers, first open the same HTML file in two owned tabs and select `Browser` or `Code + Browser` in both. Start once. Require both images to show the same counter. Only the viewer that took control may change it; a click in the other viewer must leave it unchanged. Check the actual counter, not only the control label: both tabs can currently say `You have control`, even though the runner refuses the other viewer's input. Close the extra tab before measuring latency.
- To resume into a new chat, send its first message and wait for the saved chat tab. An empty optimistic `New chat` tab does not yet enable `Resume agent`. For screenshot and tracing QA, use `expect(frame.locator(...))`, start `page.context().tracing` with screenshots, pass `page.screenshot()` bytes to `emitFile` with a canonical Files path, and stop tracing in `finally`. After the agent finishes, take control again; a native click must update the live image. Opening a screenshot in Files keeps the browser session running; come back to the HTML file to see it again.
- For a reported dead click, test the same button before and after Take control. View-only mode must send no input. With control, check `mouse.down` and `mouse.up` plus their `input-ack` replies, then require the page counter to change. An accepted input alone does not prove the page script worked. Read agent-made fixture code too: missing counter elements can throw inside a click handler and look like a viewer failure. Keep socket logs limited to input, acknowledgements, control, and viewport messages; do not log grants or URLs.
- For slow clicks, load `perf-profiling` and use one fresh measurement tab. Time native pointer input and the changed counter image inside the page; use CDP timestamps for each input and `input-ack`. An image load proves the changed image is ready, not that it was painted. Compare at least five samples per variant and use at least 20 for the final result. Report median, p95, and maximum; aim toward 100 ms, with p95 at or below 500 ms. Keep permission checks active. Recompute the contained image rectangle before every click: changing the view or panel width invalidates saved coordinates. Keep extra human clicks and missed targets separate from controlled samples. Remove socket wrappers and exact listeners, then close the measurement tab after saving results.
- Keep human control for more than 40 seconds while changing focus or editing the source. This checks two grant renewals; a quick click alone misses a timer reset that drops control after Take.
- Source check: edit and Save while the browser stays open. Updates must appear without changing the live page. Reload must advance the source version and load generation, then clear Updates.
- Idle is 5 minutes and watching does not extend it. Leave the viewer open without input or Keep open. After expiry, require the Start card and `current_browser_session` to return null, then start again. Check expiry before the next renewal too: a session-ended socket close must retire the app session, not strand a Time expired panel. For an expiry during a run, inspect its safe status and reason alongside the countdown. A failed card alone does not prove a transport fault.
- Session persistence: use `chitchat-qa/xfer-qa-0914:/browser-persistence-demo` (see the `qa-data` catalog). Start on `01-stateful-app.html` and read its `Page id`. Switch the view to `Code` and back, then open `02-second-page.html`, `notes.txt`, and the folder with sidebar clicks, and come back to `01`. When returning to `01`, require `View: Browser`, the live viewer with no Start card, and the same `Page id`. A new id means the session restarted. On `02` in `Browser` view, require `A browser is open on 01-stateful-app.html.` with `Open 01-stateful-app.html` and `End it`. For access loss, move `01` to Trash while you are on `02`. The card then turns into the Start card, because `current_browser_session` hides a session whose file is gone. `Start shared browser` on `02` must succeed without `Browser busy`. In `convex data files_browser_sessions --limit 3`, `01`'s doc must be `closed` with a `closedAt` just before the new doc's `createdAt`. The doc stores no close reason; the runner logs it as `access_lost`. Restore `01` afterwards: sidebar `More options` → `Open Trash`, then its entry's `More actions for 01-stateful-app.html` → `Restore`, then `Back to files`.
- Draft Reload after navigation: choose `Code + Browser` on `01` and change its editor text without saving. Focus the `File content editor` textbox before typing; clicking its small Monaco edit context can time out. Choose `Source: Editor draft` and Start. A clean editor cannot supply a draft. Open `02` and return to `01`. The old unsaved editor text is gone, so make a new unsaved edit before clicking `Reload from current source`. Require the source hash to change, then leave and return again to discard the edit. Check that Save is disabled. End the browser.
- Narrow layout: at a 1280 px viewport, keep editor, browser, and agent panels open. Take control so the wider Resume button appears. Require every browser action to fit; the row may wrap. Check Focus at a smaller viewport too.
- Binding regression: only the first message of a new chat used to bind. After any transport change, send TWO messages in one thread and require a `Browser run` card in both answers — a follow-up with no card means the runtime body dropped `browserSessionId`. Verified 2026-09-19.
- Boundary regression: first prove a normal `expect`, click, and screenshot succeeds. Then try provider CDP methods through the agent and return booleans only; never print provider IDs or control links. Raw CDP attachment must fail while normal page tools keep working.
- Delayed page actions need a separate check after the tool returns. Schedule a main-page navigation several seconds later; require the session to end. For a popup, save the returned window on the page, then read `created` and `closed` booleans in a later command. Both must be true, with one assigned page still usable. Also test tracing and resize before taking human control again.
- A model may repeat an earlier tool error without making a new call. Check for a new `Browser run` card and its status. If it only repeats the old answer, use a fresh QA chat so the retry actually reaches the tool.
- For a screenshot-only check, use `emitFile({ workspace: "personal", path: "/qa-browser-RUN/page.png", bytes: await page.screenshot({ type: "png" }), contentType: "image/png" }); return "captured";`. Replace `RUN` with a unique id. Pass the code with `browser run -e` or a quoted heredoc. Do not add a locator for an unchecked element: its timeout fails the whole call and can end the browser session.

### Browser Screenshots And Image Reads

- In Agent mode, ask for one `browser run` that emits two screenshots. Use `emitFile({ workspace: "personal", path: "/qa-browser-RUN/page.png", bytes: await page.screenshot({ type: "png" }), contentType: "image/png" })`. Repeat with `workspace: "current"`, `page.jpg`, screenshot type `jpeg`, and `image/jpeg` to cover both destinations and formats. Each file requires its own workspace selector; it does not inherit the browser page's workspace.
- Each screenshot is capped at 2 MiB, 8192 pixels per edge, and 16 million pixels before the snippet receives it. File output allows eight files and 8 MiB total. Paths are explicit canonical Files paths. There is no default destination folder. A collision adds a name suffix. Check the returned target's actual path. Bash `/tmp` is separate scratch storage.
- Check both the Files sidebar chat and the chat page. The tool card must show two file paths, their current state, and two `Open in Files` links. It must stay text-only while streaming and after reload. Raw observations, image bytes, and signed download URLs must not appear in the card. A run without files has only its safe status and reason.
- Stored file results have `metadata: { status, reason, files }`. Status is `succeeded`, `partial`, `errored`, `cancelled`, or `timed_out`. Successful results normally have `reason: null`. Check partial file output too: earlier completed files must remain after a later failure or Stop.
- Open Pending and expand each image. Require a preview, size, creator, and source chat link. The row's path link and the chat's `Open in Files` must open the same private preview. PNG/JPEG previews must work without an image-viewer plugin.
- When parent folders are still private, require the private-file view's `Save also creates:` and the Pending row link's accessible name (`/<path>, also adds <folders>`) to list the exact folders. Accept one image from its Pending row, or Save it from the private-file view. Both use a review Activity, even without pending parents. Wait for that Activity to finish; the row's `Started accepting` and the view's `Started saving` messages only confirm that it began. Require those folders and that image to become saved while the second image stays pending. Discard must leave unused parents and siblings alone.
- A private image can have two `.FileNodeViewPrivate-actions` containers. Use `allInnerTexts()` to inspect them, then locate the visible Save or Discard button by its role and name. Do not assume that class matches one element. Text drafts put Save in the editor toolbar.
- Keep the first image's original `pendingNodeId` URL. After Save, reopen it and require the saved preview and saved URL. Rename or move the saved image, then reload the chat: its path must update and its link must still open the file. Discard the second image and require its chat row and old private URL to show an unavailable state. Missing, trashed, or denied files must not retain an active chat link or preview.
- Keep a separate image pending for image-read checks. While the shared browser is live, switch to Ask mode and request a new screenshot proposal. Require no new pending files and the stored result `status: "errored", reason: "agent_required"`. The model's answer alone is not evidence. Ask may still inspect the page and return private text observations.
- Then end the shared browser. In both Ask and Agent mode, call `view_image({ workspace: "personal", path: "/qa-browser-RUN/page.png" })` for a private image and a saved image. Resolve an old id or Files URL with Bash first when the path is unknown. Use the canonical Files path, not the Bash mount path. Ask about a visible detail to confirm that the model received the image. The tool card must show only safe status and one Files link, including after reload. This read needs neither a live browser nor the image's creation chat.
- `view_image` accepts PNG, JPEG, WEBP, and GIF. It allows 8 MiB per turn, 8192 pixels per edge, and 16 million canvas pixels. Header checks do not prove that all compressed pixels are valid. A later turn must read the image again. Stored chat keeps no pixels or browser observations.
- Test non-image output separately with the [arbitrary-file and byte-transform recipes](agent-panel.md#deterministic-arbitrary-file-check). The same `emitFile` helper supports every byte type. Editable UTF-8 becomes a normal private text draft. Invalid, unsupported, or over-limit text remains stored bytes. Use Bash for text and `execute_code` with `/api/v1/files/read` for binary transforms.
- Use Tab and Enter or Space to expand Pending images and reach Save/Discard. During a review, require a progress message and no duplicate action. When a focused row disappears, focus must stay in the Pending panel or file view. Check preview loading, a failed load with `Retry image`, stale review errors, and denied Save. A late preview response must not replace the newly selected image.
- Save and Discard leave their Activity dialog open after completion. Close `Save reviewed changes` or `Discard reviewed changes` before acting behind it. Use the scoped footer `Close` recipe below; the icon has the same accessible name.
- Check a narrow viewport and 200% zoom. Long file paths truncate on the row and wrap in the private-file view, image previews must fit, and the row's Accept/Discard must remain reachable. At 360px, close the Files tree and widen Pending with its resize handle. The tab strip scrolls horizontally. This checks screenshot controls; the wider Files layout still needs manual panel sizing. Return to the HTML file and start a new browser session before continuing live browser checks.

### Personal Draft After Leaving Its Source Team

Create a personal draft from an owned team chat. First check that its source label opens that chat. Remove only the fixture user's team membership through the normal member-removal flow. In personal/home, require the draft to remain ready and reviewable, while `get_pending_source_summary` returns null. Open its `pendingNodeId` Files URL and Save with the keyboard. Read back the saved target and require the URL to switch to `nodeId`. Leaving the team must not remove saved home files or block the user's review of an existing home draft. Do not remove a real user's pre-existing membership for this check.

### Check Row Controls While Creating

Use an owned tab and an empty test folder. To hold the busy state, wrap that tab's
`app_convex.mutation`: await the real create result, then wait on a promise before returning it.
Click the normal sidebar `New folder` button. Check native button disabling and the row's
`aria-disabled` and pointer hit-area's `data-disabled`; the focused row stays usable.
Release the promise and restore the original method in `finally`. Check automatic rename focus
and enabled controls, then move the unchanged empty test folder to Trash. Keep this delay out of timings.

### Insert A Table

In an editable collaborative `.md` file, type `/table` in an empty paragraph and pick the
`Table` item in the slash popover (`.FileEditorRichTextToolsSlashCommand-item`). A 3x3 table
with a header row appears and the caret lands in the first cell. Tab moves to the next cell;
Tab in the last cell adds a row. Switching the same file to the Markdown (Code) view must show
a GFM pipe table (`| ... |` rows with a `| --- |` delimiter row).

### Sticky Comments Filter

Use this after changing rich-text comments layout.

- Select `#app_file_editor_sidebar_tabs_comments`.
- Read `getBoundingClientRect().y` for `getByRole("searchbox", { name: "Search document comments" })` scoped within `getByRole("complementary", { name: "Document comments" })`.
- Set `.FileNodeView-editor-area.scrollTop` to a larger value.
- Verify the filter `y` stays stable while `.FileEditorRichTextAnchoredComments-thread-container` moves.
- Verify the filter has an opaque background so comments do not show underneath it.

### File Channel Comments

Use the existing comment fixtures in the `qa-data` catalog. Comments now use file channels.
The saved mark stores the root message id in `data-lb-thread-id`.

- Open `Comments`. General posts have the `Comment filters` menu (switch `Show resolved`), New
  comment, the file bell, and Open in Messages. Stored files such as PDF have the same panel.
  Pending private files do not.
- Use `Join file comments` to list the file in Messages. Members get a `Notifications` button
  with `Leave file comments`. Posting does not join. In `More thread actions` choose
  `Get notified about new replies` or `Turn off notifications for replies`. Only a click turns
  them back on. Mentions and quotes still reach Activity. The reply box is the textbox `Thread reply`
  (placeholder `Reply to thread…`), sent with `Send (Enter)`. Each message has a
  `Reply in thread` button.
- A selection comment whose mark is still in the text is not in the post list. Click its mark
  (`[data-lb-thread-id]`) in the editor. The thread opens in a popover beside the text
  (`.FileEditorRichTextAnchoredComments-thread-container`), with the same header and menu.
- For a general post, choose New comment, fill the textbox named `New comment`, then press
  `Send comment (Enter)`. It opens the shared thread pane. Reply, resolve and reopen there.
- For two first comments, pick a saved QA file whose `channels.get_file_channel` is null. Open
  Comments in two owned tabs, fill different New comment drafts, then start both native sends.
  Read `get_file_channel` again and `channels_messages.list_posts`. Require one channel id,
  both roots, and sequences 1 and 2. Both Open in Messages links must name that same channel.
  Save the ids in the QA catalog. An existing file channel cannot prove first creation again.
- For an anchor, click the real `[contenteditable=true]` inside the `File editor` region. Use
  Control+Home and Shift+End to select the first line. Read `window.getSelection().toString()`.
  Choose Add comment, fill `Add comment to selection`, and choose Submit comment.
- Collaborative rich text has no textbox role on its file editor. The snapshot's synthetic
  textbox label is not a Playwright role selector. The shared comment composer has a real role.
- Wait for the saved mark and confirmed thread. Read `channels_messages.get_thread_by_root`
  with `rootMessageId`, not `rootId`. Reload and require the same root id and selected text.
- Resolve must set `data-hidden` on the mark and leave the saved Yjs sequence unchanged.
  The mark stays in the document. Reopen clears `data-hidden`. General posts and comments whose
  marks are gone appear in the post list; the latter show their saved excerpt.
- An unsaved anchor is hidden from other people. A save refusal removes only the new mark,
  discards that root, and keeps the composer and draft. Do not count a free-account content-save
  refusal as a successful anchor check.
  Check again after Retry. Send becomes disabled during the save and can drop focus to the page;
  the outer selection menu must keep the open comment popover.
  The public activity head must stay unchanged until confirmation, then advance once.
- A closed Comments tab must mark nothing read. A visible list captures its entry sequence once.
  New replies during that visit stay unread. Opening a thread marks its own replies read.
- For a narrow check, close the file tree and widen Comments with the resize handle. Use a pointer
  y inside the viewport; this handle's tall box can put its center outside the window.

Verified 2026-10-03: native general comments on plain text and PDF; a second account read and
resolved the plain comment; anchors saved and survived reload in both rich text modes; resolve
left the collaborative sequence at 2 and hid the mark; reopen restored it. A locked-file general
comment and resolve left the saved text unchanged. In Code view, a closed Comments tab kept a new
post unread; opening it cleared the badge but kept New for that visit. A slow save refusal and Retry
kept the selection popover and draft.

### Sticky Agent Panel

Use this after changing the right sidebar, tabs, panel group, or chat layout.

- On `Comments`, `.FileNodeView-editor-sidebar-panel` should be `position: static` and move with `.FileNodeView-editor-area` page scroll.
- On `Agent`, `.FileNodeView-editor-sidebar-panel` should be `position: sticky` and keep a stable `y` during page scroll.
- Verify `.AiChatComposer` remains visible near the bottom of the viewport after scrolling.

### Create File Or Folder

- For dev rendering experiments, use the profiling skill's one-tab variant recipe. Time the same starting view, keep the mounted row count fixed, and retain the normal create/rename checks before treating an experiment as a fix.
- Bind one `/files` tab and use a unique `aaa-pw-qa-*` temporary folder.
- Create a folder from root; verify the route selects the new node and its default name is selected in the inline rename input.
- Inside the temp folder, create a file and verify the basename selection for `new-file.md`.
- Try duplicate deep paths: duplicate file should show `This file already exists.`, duplicate folder should show `This folder already exists.`.
- Move the temp folder to Trash when done: its row menu `Move to Trash` opens the confirm dialog (see the sidebar bullet under "Stable Selectors"), or call the mutation directly.

### Breadcrumb Menu And Reveal In Sidebar

Use this after changing the file header, `files::reveal_node`, or the sidebar's expand/focus effects.

- Open a file at least two folders deep. Read the crumbs with `[...document.querySelectorAll(".FileNodeViewHeaderBreadcrumbPath-segment")].map((el) => ({ shown: el.textContent.trim(), full: el.closest("a").getAttribute("aria-label") }))`; `shown !== full` means the ladder shortened that crumb.
- Open the menu: `page.getByRole("button", { name: "<file name>", exact: true })` inside `[aria-current="page"]`, then `page.getByRole("menu")`. Read the item names before clicking one; the menu unmounts when it closes.
- Reveal in sidebar: collapse the parent folder by hand first (the route's own auto-expand runs once per selected path, so it will not undo that), then click `Reveal in sidebar`. Assert the folder row's `aria-expanded === "true"` and `document.activeElement` is `.FilesSidebarTreeItem[data-file-id="<id>"]`. Repeat with the files panel closed (`Close` in the sidebar header): the panel opens and the same row ends focused. With a search query in the box, the reveal drops `?q=` and the full tree comes back first.
- Duplicate tab: `const [tab] = await Promise.all([context.waitForEvent("page"), item.click()])`; the new tab's URL equals the current one, `view` and `q` included. Close only that tab.
- Move to Trash: opens the confirm dialog; see the sidebar bullet under "Stable Selectors". Confirming from the breadcrumb navigates to Home.
- Crumb tips: a folder crumb shows a tip with its full name only while its label is shortened, below the crumb, with no delay. A folder crumb that fits shows no tip. The open-file crumb always has a tip and a small down arrow after its name. Shortened, the tip shows the full name with a dim `Click for file actions` line under it, with no delay. When the name fits, the tip is only `Click for file actions`, after the normal tooltip delay (500ms), so a read right after the hover finds no tooltip. The arrow is an `svg` with no text, so the crumb's `textContent` is still just the label. Hide the Playwriter toolbars first (see `known-hazards.md`), or the pointer lands on them instead of the crumb. Change the width with `page.setViewportSize(...)` and clear it at the end with `Emulation.clearDeviceMetricsOverride` over `getCDPSession`. At a narrow width the ancestor crumbs sit in their own scrolling group, and a crumb's middle can lie under the open-file crumb; `elementFromPoint` then names `.FileNodeViewHeaderBreadcrumbPath-current`, and the tip you see is the open file's. Pick a width where the ancestor box ends left of the open-file box. Menu case: click the open-file crumb, check the tip is gone and `aria-expanded="true"`, then move the pointer off and back on; the tip must stay hidden until the menu closes. Stale-tip case: keyboard-focus a shortened crumb (see the `:focus-visible` tooltip entry in `known-hazards.md`), widen until the name fits, `Tab` away, narrow again: no tip may come back on the crumb you left.

### Sidebar Create Then Rename By Id

The sidebar `New file` button saves a generated `new-file*.md` name, navigates to the new node, and opens inline rename. Read its id from the new route. The older DOM-diff recipe below also works in small trees:

For create latency, load the `perf-profiling` skill and use a separate tab. Start at `nodeId=root`
with its README loaded. Time the sidebar click inside the page, then match the
`files_nodes_content:create_text_node` WebSocket action and response by `requestId`. Record the
new row, enabled rename input, rename focus, and loaded editor text as separate times. The root
README is already an editor, so an editor selector alone does not prove the new file loaded:
require a different editor element with the initial text. Match the exact created row id in a
virtual tree. Keep Playwriter command time out of the results.

To time the sidebar `New folder` button, use the selector
`.FilesSidebarTopSection-actions-icon-button[aria-label="New folder"]`, because the root view has the
same button. Match the returned node id and the enabled rename input.

For module comparisons, run at least five calls per variant through the signed-in app client.
Match CDP requests to backend execution logs and exclude cached queries. Report the first
folder call separately: mutations can reuse a loaded module, while file actions load it each
time. An empty temporary action in each module can compare that load cost without database or
R2 work. Remove those probes after capture. Report server time and browser round-trip time
separately; changing network or local CPU load can hide a small server gain.

Use this DOM-diff recipe only in a small tree where every row is mounted. In a virtual tree, scrolling
also changes that set. Prefer the new `nodeId` in the route after creation, then confirm the exact row.

```js
// Call 1: snapshot ids, click New file.
state.beforeIds = await state.page.evaluate(() =>
	Array.from(document.querySelectorAll("[role=treeitem][data-file-id]")).map((t) => t.getAttribute("data-file-id")),
);
await state.page.locator('.FilesSidebarTopSection-actions-icon-button[aria-label="New file"]').click();

// Call 2 (poll): the fresh id is the one not in the snapshot.
const created = await state.page.evaluate((prev) => {
	const fresh = Array.from(document.querySelectorAll("[role=treeitem][data-file-id]")).find(
		(t) => !prev.includes(t.getAttribute("data-file-id")),
	);
	return fresh ? { id: fresh.getAttribute("data-file-id"), label: fresh.getAttribute("aria-label") } : null;
}, state.beforeIds);
```

Wait for the new row's rename input, click it, fill it, and press `Enter`. If rename has already closed, focus `[role="treeitem"][data-file-id="<id>"]`, press `F2`, and wait for the focused rename input before typing.

Do not press `F2` while the new file's editor is still mounting. The create-then-rename race crashed `FileEditorInner` (`NotFoundError: removeChild`, caught by the route error boundary) twice in ~12 editor mount transitions on 2026-08-10 — a filed app follow-up, not a harness bug. Wait for the editor surface first (`.FileEditorRichText-editor-content` or `.monaco-editor`); if the boundary appears, `Try again` recovers.

When the check does not care about the sidebar itself, skip the id diff and the rename: create the file with its final name from page context, the same door the sidebar button calls (verified 2026-09-05). The result carries the node id, so open it straight away with `?nodeId=<id>&view=rich_text_editor`.

```js
const r = await state.page.evaluate(
	async (name) => {
		const m = await import("/src/lib/app-convex-client.ts");
		const membership = await m.app_convex.query(
			m.app_convex_api.organizations.get_membership_by_organization_workspace_name,
			{ organizationName: "personal", workspaceName: "home" },
		);
		const created = await m.app_convex.action(m.app_convex_api.files_nodes_content.create_text_node, {
			membershipId: membership._id,
			parentId: "root",
			path: name,
		});
		return { membershipId: membership._id, nodeId: created._yay?.nodeId ?? null, nay: created._nay ?? null };
	},
	"qa-" + Date.now().toString(36) + ".md",
);
```

Move it to Trash the same way at the end: `m.app_convex.mutation(m.app_convex_api.files_nodes.archive_nodes, { membershipId, nodeIds: [nodeId] })`.

### Sidebar Selection Context

Use this when changing tree focus, context menus, selection, or route sync.

- Ensure URL has a non-root `nodeId`; if needed, click a visible `.FilesSidebarTreeItemPrimaryAction`.
- Control-click a second row and verify selected rows include both ids.
- Click Search files or empty tree whitespace; selection should reconcile to `[nodeId]`.
- Open a row menu and the top more-options menu; multi-selection should remain visible while each menu is open.
- On `nodeId=root`, outside interactions should clear temporary multi-selection to `[]`.
- Do not click Move to Trash/delete menu items during this check.

### File Cut, Copy, And Paste

- Every move (drag, Paste after Cut, rename to a path with `/`) opens the "Move items?" dialog.
  Click `Move` (exact name) or `Cancel` inside `getByRole("dialog", { name: "Move items?" })`.
  Playwright `dragTo` between two Files tree rows opens it. For a path rename, press the real Enter
  key (`page.keyboard.press`), not only a `keydown` event: the bug where the same key press clicked
  Cancel showed only with the real key. To choose a row-menu item with the keyboard, focus the
  `More actions for <name>` button, press Enter, then ArrowDown until the item has
  `data-active-item`. A `menuitem.focus()` does nothing: the menu reads keys only on its own focus
  owner.
- To see the pending-move access note without the agent, seed a move draft on the self-hosted
  backend: `convex run --env-file .env.self-hosted.local files_pending_updates:upsert_file_pending_move_in_db`
  with `organizationId`, `workspaceId`, `userId`, `target: { kind: "saved", id }`,
  `destParent: { kind: "saved", id }` and `destName`. The Pending tab shows the note on the header
  and the row. Review (`view=diff_editor`) shows it in the status line above the editor
  (`.FileEditorDiff-move-note`). A private draft shows it once in the row under the toolbar
  (`.FileNodeViewPrivate-notes`, with `.FileNodeViewPrivate-move-note`) in every view. The toolbar
  has a fixed height and hides a second row, so text that wraps inside it is not visible. Clean up with `Discard all`.
- Use a new QA folder with a source file and two destination folders. Scope duplicate row actions
  to the Files tree or folder table. Open `More actions for <name>` and choose the exact `Copy` or
  `Cut` item; `Copy path`, `Copy link`, and `Copy node id` are separate actions.
- Control-click two sidebar rows, Copy from either selected row, then navigate elsewhere.
  Copy from an unselected row must keep only that row. There is no "ready to copy" status.
- Select a folder and its child. Cut and Copy from a row menu, top menu, or keyboard must keep
  only the parent in the clipboard. A completed Cut must clear that parent from the clipboard.
- Select files under separate folders, then collapse one parent without changing the selection.
  Keyboard, selected-row menu, and top-menu Cut/Copy must all keep both selected files.
- Folder-row `Paste` targets that folder. `Paste into root folder` targets root. Do not click that
  root item on a real home tree. There is no Paste button in the sidebar or the folder toolbar.
  Control+V pastes into the focused folder, or into the focused file's parent. In the folder
  table, focus `Open <name>` before the shortcut. Check the resulting parent ids with Convex.
  Focusing the Files tree container itself makes Control+V target root, even when the open view
  shows a deeper folder. Use the destination folder's row menu for a folder paste.
- Clear a path search with the `Clear search` button after Cut. It closes suggestions and keeps
  the clipboard. Escape can cancel an idle Cut, so dismiss suggestions before cutting.
- A one-item name clash can first appear in Notifications. `Resolve` opens the job dialog.
  Escape closes that dialog but can leave Notifications open. Close the popover too before
  clicking folder-table actions. Read `:popover-open` if an action is covered.
- Sidebar Control+C / Control+X copy the **selected** rows, not the focused row. Arrow keys move
  focus only. After clicking a folder, ArrowDown onto a child and Control+C still copies the folder.
  A selected row's accessible name can end with `ready to move` after Control+X. Escape clears an
  idle cut. There is no Clear button. Repeat shortcuts in Search files, rename, Monaco, rich text,
  and chat: they must keep normal text behavior.
- Escape in an open row menu must close only the menu. Cut a row with Control+X, right-click
  another row, press Escape: the menu closes and `.FilesSidebarTreeItem-content-cut` stays. A
  second Escape on the tree cancels the cut. The row menu renders outside `role="tree"` (see
  the menu note in `known-hazards.md`), so the tree does not see the menu's keys. Never paste in
  this check. Verified 2026-09-25.
- Open a trashed QA folder from `More options` → `Open Trash` with a non-empty clipboard.
  Focus its preview before pressing Control+V; it must not paste into that folder.
  The normal tree no longer has deleted destination rows.
  In the same view, `New file`, `New folder` and `Create a README.md` inside
  `[aria-label="File content"]` must be disabled, and the top `role=status` surface must say
  `This folder is in Trash. Restore it before adding items.` Read `button.disabled` from page
  context; the snapshot does not show disabled state. To prove the deployed create doors refuse
  too, run `convex run files_nodes_create_preflight:get_create_file_node_write_preflight` with the trashed
  folder as `parentId`: it prints nothing (null) for a trashed parent and an object for root.
- While a submitted New folder action is pending, Control+V on the New file / New folder group
  must not start a paste. A Cut/Paste dialog can briefly say `Paste files` while loading, then `Move files`; it must never
  show `Copy files` for that run. A MutationObserver installed before Paste can record this transition.
- Closing the files sidebar unmounts the tree. Reopen with `Open files sidebar` before any
  treeitem work. `.FilesTransferRunModal` has two `Close` buttons; scope the footer ghost
  button or use `.nth()`.
- Repeat Copy into the same destination to reach `.FilesTransferRunModal`. Each conflict is a
  fieldset named after its full source path. Check same-name files from two folders have distinct
  fieldset names. Click the visible radio label for `Keep both` or `Skip`.
  `Apply to remaining name conflicts` starts at `Ask each time`. Continue stays disabled until
  every visible conflict has a choice or a valid apply-to-remaining choice.
- Hide the dialog and reopen it from Activity with `Resolve` or `View progress`. Reload
  while a run is waiting: local clipboard marks disappear, but Activity must still reopen it.
  A changed source offers Skip or Stop and must not expose Keep both.
- After opening from Activity, scope choices and Stop to `.FilesTransferRunModal`: the Activity
  popover may still contain a second Stop button. Radio `press("Space")` and button `press("Enter")`
  exercise the keyboard flow. Keep both targets in the page; do not choose an unscoped first match.
- Once at least one copy is published, stop with `Stop and keep completed copies` and read back both the run
  and copied nodes. Completed copies stay. Canceled Activity says `Stopped`; only terminal runs
  offer Dismiss. A failed Stop request must show an error without claiming the run stopped.
- For offline Stop, create a QA name conflict and reload while it waits. Open Notifications with
  focus + Enter if the Playwriter toolbar covers it. Use `getCDPSession({ page: state.page })`,
  `Network.enable`, then `Network.emulateNetworkConditions` with `{ offline: true, latency: 0,
downloadThroughput: -1, uploadThroughput: -1 }`. This affects only the owned QA tab.
  Click Cancel in Activity. It must say `Stop requested. Waiting for the server…` and disable Cancel.
  Open Resolve for the first time while offline: the dialog must keep that message even
  before its run query loads. Hide and reopen both views; the message must stay. Restore the same
  network settings with `offline: false`, then verify the saved result and final status. Do not
  treat a click as server confirmation or use browser-context offline mode on a shared profile.
- Check Activity with enough history to scroll. Each card must keep its full height, with readable
  status and clickable progress/Stop controls. Flex shrinking previously clipped cards to a few
  pixels; `.AppNotificationsActivityItem` now keeps its size while the list scrolls.
- Read progress through `files_transfer_status.get({ membershipId, runId })` and enumerate all tree pages
  after completion. Assert ids and parent ids for moves; new ids, names, and saved content for
  copies. Clipboard readiness alone does not prove a successful paste.
- For folder Cut permissions, use a [second member](second-user-fixtures.md). As owner, restrict a
  child folder inside an ordinary source folder. With no child grant, member Cut/Paste of the parent
  must succeed. The locked child moves with it and keeps its own scope and people. Check the new
  paths and unchanged scope and grants as owner. The member must still be unable to open the child.
- **Where `Upload file` actually is** (upload checked 2026-09-15; menu checked in source 2026-09-29):
  the sidebar toolbar's `More options` button. With no multi-selection, the menu offers
  `Upload file`, `Import folder`, then a separator group with `Open Trash`.
  Clear a multi-selection first. It uploads into the **currently selected** folder,
  so select the target node first (open
  `/files?nodeId=<folder id>`). Drive it with
  `state.page.waitForEvent("filechooser")` started before the click, then
  `chooser.setFiles("C:/absolute/path")`; under a Windows relay a Windows path works. A 14 KB PNG
  needs ~20 s before the node appears. It is **not** on a row's `More actions` menu (that menu is
  Cut/Copy/Paste/Copy path/Copy link/Copy node id/Rename/Expand subtree/Collapse subtree/Share/
  Properties/Move to Trash). Do not go looking for it behind the row's `Add file to <folder>` button or
  the toolbar's `New file` button: neither opens a menu, both immediately create a `new-file.md`
  node in inline-rename mode, so probing them litters the tree with files you then have to move to Trash.
- To check a row's `Add file to <folder>` / `Add folder to <folder>` on a big folder (verified
  2026-09-24 on `sybill-demo/demo` `/people`, about 9,700 children): hover
  `getByRole("treeitem", { name: /^people/ })`, click the button, then poll the URL until `nodeId` is
  a new id. Compare against the `nodeId` the tab had BEFORE the click, not only the folder id: a tab
  left on the last created file matches at once and you read that old file again. The folder has no
  Read-only flag, so the click creates `new-file.md` / `new-folder` at once and opens it (about
  3-5 s on dev). Move it to Trash with `files_nodes.archive_nodes` through a fresh `ConvexHttpClient` (see
  "`app_convex.query(...)` in page context" in `known-hazards.md`). A cold localhost load of `/people`
  can take more than 30 s before `data-app-ready`; wait up to 60 s.
- Properties checkbox verified natively 2026-10-29; see "File And Folder Read-only" for the tested
  subset. Open the folder, open its breadcrumb menu and pick `Properties`,
  and scope to `.FilesPropertiesModalReadOnly`. There is one `Read-only` checkbox, no writer picker
  and no new-item default. Read `files_nodes.read_only_get({ membershipId, nodeId })` for
  `readOnly` and `canEdit`; this reads only the folder. Use the footer `Save` for a flag change.
- For a small stored-file check, choose `Upload file` in an isolated folder and give its file chooser
  a known `application/octet-stream` buffer named with a `.bin` extension. Copy it through the menu.
  Sign both downloads, compare every byte, and check the copied file has a different asset id.
- To check an unfinished upload, hold only that chooser upload's signed R2 PUT with a Playwright
  route. Copy its parent into an empty QA destination while the PUT waits. Progress and Activity
  must show `The source file is still saving. Try again.`; the completed parent folder stays.
  Always release the held request, remove the route, and wait for the source upload to finish.
- Check a long source path in the conflict dialog at a 390px viewport. Its legend must wrap, the
  footer must fit, and radio labels must remain usable. The radio input itself is 18px; its label
  supplies the 36px hit target. Restore the viewport before continuing.

### Folder Table Drag And Drop

- Create or reuse a folder with two child folders and at least one Markdown file.
- Drag a file row onto a folder row; verify it leaves the source table and appears in the target folder.
- Drag a folder row onto another folder row; verify the moved folder appears inside the target.
- Drag onto a file row; verify no move and no `.FileNodeViewFolderExplorer-row-drop-target`.
- While a move is running, rows can still drag and their more-actions button stays enabled. Drop a
  row onto a folder; verify no second move starts and the toast says
  `Wait for the current file operation to finish.`

### Folder Table Filter And Sort Bar

Verified 2026-10-01 as `qa.perm.owner` on `/qa-browser/home:/qa-sort-0924` (restored from Trash
for the run, trashed again after). The bar replaced the old Sort and Filter popovers. The table
runs one filter (or a `file.name:j*` start plus one "is" filter) and one sort. The filter picks the
index, and the index fixes the order (`files_table_filter_order_field`).

- **State is in the URL.** `filter` holds the committed tokens (`file.name:j*
  sort_by:file.name:desc`). `view_q` holds the text still typed (debounced 300 ms). Read
  `decodeURIComponent(page.url())` after each step. A messy `filter` is cleaned on load
  (`files_folder_table_query_clean`): bad tokens, a second filter, a second sort and a sort the filter
  does not allow are dropped, and the address bar is rewritten.
- **Controls.** Type a token and press Enter (or Space) to commit it. `Control+Space` or the button
  `Add filter or sort` opens the menu. Backspace on empty text focuses the last chip. `Clear filter and
  sort` removes every token. A refused token stays in the input and `role="alert"` says why (for
  example `Use one filter, or 'name starts with' plus one 'is' filter.`, `The folder table sorts by one
  field`, or `Remove the filter to sort by <field>`). Chips carry `Remove <token>` buttons.
- **Menu rows.** Typing `sort` lists `sort_by` and any metadata key named `sort_by`. After `sort_by:`
  pick a field, then a direction. After `file.size:` the `How to compare` group lists the forms
  that add text (`:>=bytes`, `!…:*`), and a note names the plain one (`Type bytes for is`); after
  `file.size:<` only `:<=bytes` is left. For `metadata.*` and `frontmatter.*` the values come from
  `list_search_values`. An old word token (`file.name:starts_with:j`) is refused with a problem.
  Filter by and Sort by list the folder's keys from `list_folder_fields`. Both lists page with `Show more keys` / `Show more values`. Wait
  about 300 ms after typing before reading options, or the list still shows the old rows (disabled)
  or no rows yet.
- **Save for everyone.** The button `Save sort for everyone` shows only for a writer and only while the
  URL has a sort. After the click, read the toast `Sort saved for everyone.`, then read the doc with the
  page's Convex client (`files_folder_sorts.get_folder_sort`). A one-clause file.name asc sort deletes the
  doc, so that is also the cleanup. A reader never sees the button.
- **Navigation.** Click a child folder row: the new URL has no `filter` or `view_q`. Press Back: the bar
  comes back. A sidebar `q` change keeps `filter` and `view_q`.
- **Chips in the sidebar box.** `fill("")` on the sidebar search clears only the typed text. A committed
  chip stays, and so does `q`. Press Backspace twice to remove the chip. A bare `rank:10` stays free text;
  `metadata.rank:10` becomes a chip.
- **Scratch browser.** If the Edge extension shows "not connected", start a scratch Chrome with
  `--remote-debugging-port` and its own profile in the task's `+ai` folder, and create the session with
  `playwriter session new --direct 127.0.0.1:<port>` (see `second-user-fixtures.md`). Delete the profile and the session at the end.
- **Accessibility screen.** `auditAccessibility({ selector: ".FileNodeViewFolderExplorer" })` found no
  unlabeled controls, blocked targets or small targets. It lists the chip remove button with a negative
  tabIndex as a review item. That is expected in a chip row.

### Folder Table Sort

> Superseded for the controls on 2026-10-01: the Sort popover is gone. Use the bar above.

Verified 2026-09-29 with the existing owner and reader accounts. Read the current
[QA inventory](../../qa-data/references/inventory.md) and [account guide](clerk-test-accounts.md)
first. Check membership, grants and Trash state; then back up the exact fixture facts, saved arrays
and personal preference entries. Restore only approved roots through normal Files doors. The checked
run reused `/qa-sort-0924` and `/qa-sort-0924-r` without new files, metadata, moves or grants.

- **Saved and local.** A sort from a header, the column menu or the bar is one `sort_by:` token in the URL and
  writes nothing. The writer sees `Save sort for everyone` while the URL has a sort; the reader never
  does. Count `files_folder_sorts:set_folder_sort` mutations before actions: they stay zero until Save.
  After Save, check both users' saved sort. Compare the field and the direction, not JSON
  property order. Require fresh `canSave: false` on a real read-only dataset; `/people` may return
  true despite the QA policy.
- **Order and labels.** Read `data-sort-fields`, ordered row ids and the sorted header's direction.
  During an uncached change, held rows keep their old `data-sort-fields` while the header already
  shows the requested sort. A sort change alone shows no notice. Check both directions of
  file.extension and metadata.rank against an order derived independently from bounded fixture facts.
  Also check file.extension and file.size with folders, and file.created with unique times. The checked
  fixture has tied file.updated values, so file.updated cannot prove its direction there. A metadata
  sort hides the files without the key and says `Files without <key> are hidden`. Field mode puts
  the files first ("Show more files", "Show fewer files"), then a "Folders" heading row and the
  folders by name ("Show more folders", "Show fewer folders"), and shows `Folders are listed by name. Custom fields sort and filter files only.`
- **Live refusal (self-hosted only).** To take a folder away from the signed-in member while they
  watch it, run the owner's door from the CLI with an owner identity, then put it back:
  `convex run --env-file .env.self-hosted.local --identity '{"issuer":"https://cli.local","subject":"cli-owner","external_id":"<owner user id>","email":"owner@example.invalid"}' files_sharing:restrict_node '{"membershipId":"<owner membership id>","nodeId":"<folder id>"}'`,
  and `files_sharing:unrestrict_node` with the same args. `--identity` needs the deployment's admin
  key, and the app reads any identity with an `external_id` and an email as that signed-in user. Expand the folder in the sidebar first (open one of
  its files by path): its row turns locked and its children leave the tree; after the unrestrict they
  come back. An open folder view switches to "You don't have access to this item" instead of the table.
  To take away workspace read at the root, give the member a temporary role without `content.read`
  (`access_control:set_user_role` as the owner), then give the old role back and delete the temporary
  role. Do this only in the local QA organization. The root table clears and shows "This folder is
  empty". Check zero rows while refused. After the restore, the root comes back with the same rows
  expanded, also when the root README turned unreadable and readable again (the folder view mounts
  again, and `FileNodeView` keeps the Show more state). Before 2026-12-15 it came back as the five-row
  preview. Compare the ids, once each, in order. Do not expect a collapse on a saved sort change.
- **Actual query work.** Each kind (folders, then files) reads the open stream and the restricted
  twin of `list_tree_children_sorted`, from the normal and the cohort source, each one `.paginate()`
  over one index range. In field mode the files read the open stream only. `useFilesSortedChildren`
  merges them by `sortKey`. Inspect active descriptors and settled responses with
  `watchQuery(...).localQueryResult()`; do not add subscriptions just to count them. A file.extension or file.size sort with no filter also reads a `missing` segment,
  only after the value segment is done. A page too big for its per-row reads comes back empty with
  `pageStatus: "SplitRequired"` (the split guard), and the hook splits it. Two components or a Fast
  Refresh can leave duplicate subscriptions with the same args, so group descriptors by exact args first.
  `useFilesSortedChildren` shows a node held by two streams once, so check raw page responses too.
- **Filter and preview.** Combine a file.name filter with its sort. Check preview five, Show more, Show
  less and exact ordered ids. The first Show more reveals all loaded rows; once all show, Show more asks
  for 100 more. Show less returns to five with no new query.
- **Cleanup.** Reset both approved fixtures to file.name through normal controls and require no saved-sort
  docs. Move their roots to Trash again and compare all child ids, parents, paths, Trash flags and raw
  grants with the backup. Restore only touched personal entries and viewport/sidebar settings. Detach
  owned observers and CDP listeners, remove exact HTTP routes, and close owned scratch pages to retire
  page-scoped WebSocket routes. Keep the normal signed-in profile and existing servers unchanged.

### Folder Table Columns

Verified 2026-09-29. Use the current QA inventory. A large real folder can stay read-only: column choices
live only in the URL. Do not write file metadata or shared sorts for this check.

- **Controls.** `Columns` opens a dialog named `Columns`, anchored at the trigger's right edge; its input is
  `Search columns`. Fields sit in groups named `Built-in` and `Metadata`. file.name is checked and locked;
  its checkbox name is `file.name`. Actions is always shown. Up to eight columns may be selected, including
  file.name; Actions does not count. The order is fixed: built-ins first, then full qualified field keys.
  Choose fields in a different click order and check the same order after reload. `Reset` restores
  file.name, file.updated_by and file.updated. Column changes must keep row ids, row order and paging unchanged.
- **URL.** The `columns` param holds the choice, like `columns=name,updated_by,updated,size` (the router
  writes the commas as `%2C`). Each change adds a history entry. Reset and the default columns drop the
  param. Opening another node drops it too, so every folder opens on the default columns. A hand-typed
  value is cleaned: unknown and repeated fields go, `name` is added, at most eight stay. Verified
  2026-10-23: `columns=size,bogus,created,size,file.name` became `columns=name,size,created`.
- **Checkboxes.** The native input is visually hidden and does not take pointer clicks. Click the visible
  label inside `.FileNodeViewFolderExplorerColumns-field[data-column-field="<field>"]`, or focus its
  checkbox and press Space. Do not force-click the input. Tab scrolls clipped fields into view.
- **Catalog.** Opening Columns starts `files_metadata:list_folder_fields({ membershipId, savedStream?,
  parentId, restricted, prefix, paginationOpts })`: one stream for normal rows, and one more while a
  Move view is visible. The owner reads each stream again with `restricted: true`. The search text
  goes to the server as a key prefix (start of the key, no case) after 150 ms; Built-in rows match
  locally. `Show more fields` asks every unfinished stream for 50 more; it has `aria-busy` while it
  loads. Read `data-fields-state` on the status child, not the dialog: `loading`
  (older rows stay, disabled, or with none the whole list is `.FileNodeViewFolderExplorerColumns-skeleton-row`
  rows, one per Built-in row and chosen key), `ready` and `failed`. An empty
  finished list says `No fields match` or `No fields start with <text>`. On failure the menu says
  `Fields could not be loaded`; `Retry` restarts page 1. A new key shows only after the catalog
  compactor runs (about 5 to 15 seconds). Keys of restricted children show to the owner only, also
  when a child is shared with the member (`file-metadata` skill, "Folder Table Fields").
- **Cells.** Scope to `[role="table"][aria-label="Folder contents"]`, then the row and
  `[data-column-field="<field>"]`. `data-value-state` is `deferred`, `loading`, `preparing`, `ready`,
  `failed` or `refused`. The text is respectively `Loads when row is visible`, `Loading…`, `Preparing`,
  the scalar value, `Could not load` or `Unavailable`. A ready missing value is `—`; zero, false and
  an empty string keep their own values. `Retry values` belongs in that row's Actions cell.
  A refused target must keep no old value or hidden field name. Use unit coverage or a real owned failure
  path for error states; do not add fake results to the DOM.
- **Scalar check.** First read one bounded catalog page. Pick a key that exists now, then read at most a few
  accessible targets with `get_field_values`. Compare one ready cell with that API and `get_entries`.
  Record the value type and equality without printing private values. Main table preview rows may be folders
  with no value; open a readable child folder through its normal link to reach files. That link drops the
  `columns` param, so pick the columns again there.
- **Actual subscriptions.** DOM counters alone do not prove the caps. Import the exact
  `/src/lib/app-convex-client.ts` URL already present in Resource Timing; do not import a second client URL.
  Increase the Resource Timing buffer in an init script before reload if that entry was evicted.
  In the current Convex client, read `app_convex.cachedSync.state.querySet` and require a `Map`.
  Each active descriptor has `numSubscribers > 0` and `canonicalizedUdfPath`.
  Count only `files_metadata:get_field_values`: descriptors are pages; distinct serialized `args.target`
  values are targets. Ignore cached entries with zero subscribers. Fail clearly if the installed shape changes.
  Compare both counts with the table's attributes. Do not print the complete query arguments.
- **Caps and priority.** Load about 150 rows with `Show more`, then use a tall viewport on only your own tab.
  In the verified run, 1280×6000 produced 100 real value targets and 100 pages. Require at most 100 targets
  and 700 pages. Focus a deferred row's normal overlay link: it must become active, replace a nearby target,
  and stay within both caps. Clear that focus, scroll the editor to another deferred row, and check visible
  priority too. One-page scalar values do not prove the 700-page worst case; use the focused cap unit test
  for that case and report the actual live counts.
- **Editor preload.** The observer root must be the containing `.FileNodeView-editor-area`, with
  `rootMargin: "400px 0px"`. At scrollTop 0, choose an unfocused mounted row below the editor's bottom by
  more than 0 and less than 400 px, with horizontal overlap. The same target must have an active value query
  before it enters view. You may wrap the native IntersectionObserver constructor to record its options;
  forward its real callback and leave its behavior unchanged.
  Name this assertion `editor_preload`. For the red proof, coordinate a small served-source switch from
  `root: scrollRoot` to `root: null`, keeping the margin. Reload only your tab, fetch the exact loaded view
  module to prove the switch is served, then run the same target and geometry assertion. It must fail because
  that target has no active value query. Restore the source, prove the fresh module and rerun it to pass.
- **Keyboard and fit.** Search gets focus on open. Tab skips locked Name. Space toggles a focused checkbox.
  Done and Escape close the dialog and return focus to Columns. Check the visible focus outline and the
  label hit area; an automated 1 px input warning is not the visible label's size. At a 320 px layout width,
  require the chooser inside the viewport with no horizontal overflow. Read `documentElement.clientWidth`:
  a scrollbar can make a 320 px device viewport narrower. Reach the vertically scrolled Done button by Tab
  and check its hit target. A 640×450 viewport is a 200% reflow check for 1280×900, not proof of real browser
  zoom. State that limit. Also record whole-page overflow separately; the existing Files header/panel layout
  overflowed at 320 px in this run while the chooser fit. Reduced motion must leave the chooser animation off.
- **Restore.** Columns are not stored anywhere but the URL, so `Reset` or a URL without `columns` restores
  them. Restore viewport and media overrides. For screenshots, bring only your owned tab to the front
  if background capture times out; do not raise the timeout.

### Folder Table Filter

> Superseded for the controls on 2026-10-01: the Filter popover is gone. Use the bar above. Each filter
> is one index range now, so there is no scan, work limit or paused state.

Verified 2026-09-29 on a read-only `/people` folder. Use its current bounded field catalog and readable
scalar sample. Do not assume a Status field exists. No new fixture is needed for the normal flow.

- **Native fields.** Compare shown rows with their actual cached row facts. file.name offers only
  a start (`file.name:rep*`), which folds case and accents. file.extension submits lowercase and keeps
  a typed dot literal. `!file.extension:*` and `!file.size:*` include folders. file.size compares whole
  byte counts, so `>1024` is `>=1025`. A date uses local midnight and the next calendar day. Test
  `file.updated:D`, `<D`, `<=D`, `>D` and `>=D`, around midnight. In Europe/London, the 2026 spring
  and fall change days have 23 and 25 hours. No matching timestamp is needed to check those bounds.
- **Hidden metadata.** Pick a qualified field that exists now. `metadata.x:v` and `metadata.x:v*` use
  its plain scalar; `metadata.x:*` needs no value. Lists use the first plain value. Leave that field
  hidden as a column. Check at most a few shown targets with independent `get_field_values` reads. After those reads
  settle, require zero displayed-value subscriptions and unchanged columns. Count real active descriptors
  as in the Columns recipe. A hidden filter must not add displayed-value queries.
- **State.** The explorer has `data-filter-state`: `applying`, `ready` or `failed`. It is absent on a
  normal unfiltered table. The `Clear filter and sort` icon button in the bar clears the filter and the
  sort. Read the real empty and status text: `Applying filter…` while it loads, `No rows match this
  filter` once every stream is done, and `No matches loaded yet. Show more to keep looking.` while a
  stream has more pages but the loaded ones hold no row to show. Read settled page results through
  `watchQuery(...).localQueryResult()` without adding a subscription.
- **Preview and reset.** A new filter shows five matches. The first Show more reveals all loaded rows;
  once all show, Show more asks for 100 more. Show less returns to five with no new query. A failed
  load shows `Filter could not be applied` and a `Retry` button, which keeps the filter. Folder and
  membership changes clear the filter; use unit coverage for a membership switch when live QA must
  keep the current sign-in.
- **Held label.** During a new uncached filter, old rows keep their old filter and sort label in `Showing:`.
  Commit a 1,024-character Name value first. A passive MutationObserver can capture that real old notice
  during the next commit. Require that it was seen and that `scrollWidth <= clientWidth + 1` with
  `overflow-wrap:anywhere`. A missed transient is a setup limit, not a pass. Do not insert fake notices.
- **Named source proof.** Choose a readable target beyond the first 100 ordinary name rows. Commit a
  `file.name:<start>*` value for it and first assert that exact target appears. Name this check
  `server_filter_beyond_first_page`. Then require every shown row to match. For the red proof,
  coordinate a switch only in `files-search-hooks.ts`: `sortedArgs` in `useFilesSortedChildrenSegment`
  passes `filter: null` instead of the chosen filter. Reload the owned tab and fetch its exact loaded
  hook URL. Prove the switch is served and the active `list_tree_children_sorted` query uses null. The
  same target assertion must fail after the table settles. Restore the full source hash, prove the
  fresh module and rerun green.
- **Limits and cleanup.** Keep access changes and split pages in registered tests unless existing
  data supplies a live case.
  Do not write files, metadata, grants or shared sorts to manufacture it. Clear and reload after QA.
  Restore only column entries changed by QA; if none changed, verify the backed-up entries instead.
  Preserve unrelated preferences. Require original sort/columns, five rows, zero value targets/pages and
  zero Files writes. Remove owned capture/observer hooks and restore the viewport and media overrides.

### Sidebar Drop Zone Visuals

- Use a nested tree such as `new-folder/drop-child/drop-grandchild/test.md`.
- Drag over root empty space and folders at multiple depths.
- Valid folder/root drops should show the orange dotted enclosure; invalid file-row drops should not.
- The drop indicator should be `aria-hidden`; accessibility snapshots should still expose only the normal `files_nodes` tree and treeitems.

### Sidebar Row Surface Visuals

- Inspect `.FilesSidebarTreeItemPrimaryAction`.
- Idle unselected rows should have no elevated selected surface.
- Selected and focus-visible rows should use the elevated surface.
- Hover should brighten text without applying the selected surface.
- Active/pressed rows should use the darker pressed surface and inset-only shadow.
- Secondary action buttons should keep button styling and not inherit row-surface styles.

### Restricted Folder Move to Trash / Restore

Use this after changing `files_nodes.unarchive_nodes`, `authorize_leaving_restricted_scope`, or anything about restricted scopes.

- Build the fixture so the two cases differ: the folder must carry its **own** restriction (`restrictedScopeNodeId === its own _id`, which the restore loop deliberately skips) and the child must **inherit** it (`restrictedScopeNodeId === the folder's _id`). Only the inheriting child exercises the leaving check. Read both with `files_tree.get_file_node_for_membership({ membershipId, fileNodeId })` — the sidebar shows neither.
- Restrict through the row menu `Share` → the `Who can open this` select in General access → `Only people added` (no confirm box; toast `Access restricted`), then `Done`.
- Move to Trash from the row menu opens the confirm dialog first (`getByRole("dialog", { name: /^Move .* to Trash\?$/ })`); confirm with its `Move to Trash` button. Restore is still direct.
- A restore never creates a folder. An item whose folder is in Trash is refused with `Restore the folder "<path>" first.` (the path only when the caller can open the folder). When that folder sits inside another deleted folder, its own `Restore folder` shows a toast that names the outer folder, with a `Restore folder` action. The toast closes after about 4 seconds, so press its action in the same call. Ground truth is the item's `path` and `parentId`: a restore keeps the `parentId` and takes the parent's current path.
- In a test folder delete one item, rename the parent and make a new folder at the old path. Restore from the renamed folder's Trash. Check the same parent id and new path. The replacement folder stays empty.
- Open Trash on the live parent and follow `Show more` until the entry appears. Items deleted with a folder stay grouped under it. A direct link to that folder shows `This folder is in Trash. Restore it first.` and `Restore folder`. Check that it lists no children. Reopen Trash after a reload.
- Restoring a folder that carries its own restriction must bring it back still restricted (`restrictedScopeNodeId` unchanged, row label keeps ` restricted`).
- Delete a child first. Then delete the parent with a different child inside it. In All deleted items, check the reason on the first child and click Restore folder. Only the second child comes back with the folder. Restore the first from its folder's Trash.
- Repeat as a member with Can edit. The owner list is hidden. Call `unarchive_nodes` on the first child while its parent is in Trash. Expect `parent_in_trash` and the folder id for a readable parent. Restore the parent first. Check each node id and clean up only your own items.

### Trash View, Delete Permanently, Empty Trash

Use this after changes to `files-sidebar-archive.tsx`, `files-purge-modal.tsx`, `files_nodes.purge_nodes`, `files_nodes.empty_archive`, `files_tree.list_trash_entries` or `files_tree.list_all_trash_entries`. See the Files explorer and data deletion skills.

- For root Trash, use the sidebar header `More options` → `Open Trash`. For a live folder, hover its tree row. Scope `More actions for <name>` to that tree item. The folder table may have a second button with the same name. Choose `Open Trash`. Check the folder name and current path in `section.FilesSidebarArchive`.
- Check focus on `Back to files`. In a folder, press Tab then Enter on `Up`. Check the parent path and rows. At the root the path is `/` and there is no Up button. Escape should return focus to the tree. Wait for the focused tree item after the list closes.
- While the first page loads, `.FilesSidebarArchive-content` has `aria-busy="true"` and holds `.FilesSidebarArchiveSkeleton` rows. Closing and opening the view again within a few seconds reuses the loaded page, so no skeleton shows. To see it, reload the tab, wait for `More options`, then open Trash, and record the skeleton with a `MutationObserver` set up before the click: it is gone before the next CLI call. Verified 2026-11-17.
- Match rows by `[data-archive-row-id]`, newest first. A file has a preview button named after the file. A folder has a span. Scope `More actions for <name>` to the surrounding list item. The menu has `Restore` and `Delete permanently…`. A locked row has no menu, path or preview.
- Check `All deleted items` as the organization owner. It shows saved paths and has no Empty button. Use `Back to folder Trash` to return. Check the actual role before a refusal test. A seeded member can own another workspace's organization.
- For a member without Can manage, use a folder with at least one Trash row. Check that Empty is disabled, All is absent and `files_tree.list_all_trash_entries` returns no rows. Compare row ids with `files_tree.list_trash_entries`. Several deleted items can have the same name.
- A locked tree row has no Open Trash action. To check a request after access ends, use the app event from `/src/lib/global-event.tsx` with that member and folder id. Call `global_custom_event_dispatch("files::open_trash", { membershipId, folderId })` in the page. The folder query returns `not_found`. Check for `Permission denied` and no rows in the sidebar. Record this as an event check, separate from a menu click.
- For Empty, use two new folders. Move a test item in each to Trash. Call `files_tree.list_trash_entries` with `membershipId`, `folderId` and `paginationOpts`. Use `null` for the root. Check `status`, the path, every page through `isDone` and the contents of any deleted folder. List the exact ids to delete before you confirm. Leave other people's items alone.
- `Empty Trash…` opens `Empty Trash?`. Check the path before clicking `getByRole("button", { name: /^Empty Trash$/i })` inside the dialog. After the last row goes away, check `Trash is empty.` and the disabled Empty button. Check that the other folder kept its item. Items deleted after the click also stay.
- After the dialog closes, wait for focus on `Back to files`. Check `document.activeElement` before touching another control. Press Escape and check that the tree returns. A click or a call to `focus()` before Escape can hide lost focus.
- For a longer job, follow its `files_archive_runs` row by id. Check `emptyArchive.parentId` and `cutoff`. Wait for `active` to be false before you check counts. Look up kept items by run id in `files_archive_run_items`.
- Check freed bytes with the `stored_file_bytes` row in `convex data quotas` before and after. Only assets with `storedFileBytes` give bytes back, so old uploads may free nothing.
- Check R2 with `vp env exec pnpx wrangler r2 object get "bonobo-senate-press-files/<r2Key>" --remote --file <personal folder path>`: a deleted key fails with `The specified key does not exist.` Probe a live key from `convex data files_r2_assets` too, so a broken probe cannot pass. Read deleted keys from `convex data files_r2_object_deletion_jobs` (reason `permanent_delete`) right after the job. Those rows stay after the first delete, until the hourly cron (minute 50, 50 jobs per run) deletes again after the late-upload window, so a row left over does not mean the file is still in R2.
- Restore Skip, owner run (passed 2026-11-02 in `chitchat-qa/xfer-qa-0914`): write `/trash-skip-check.md`, move it to Trash, write the same path again, then Restore the Trash row. The job waits for a choice: Notifications shows `Restore files`, `Action needed` and `Resolve`. In the dialog, click the `Skip` label in the group named `/trash-skip-check.md`, then `Continue`; it ends with `Restored 0 items.`. The row stays in the view, and `files/trash/list` shows the same node with a new `archiveOperationId` (the time of the Skip). Clean up both test files by id.
- When clicks on the Trash rows stall at `performing click action`, open the row menu by keyboard: focus `More actions for <name>`, press `Enter`, check `[role=menuitem][data-active-item]` (`Home` moves to `Restore`), and press `Enter`. Call `bringToFront()` before you open a menu, because it closes an open one. A stalled click can still have acted: a second Restore of the same item answers `These items are being restored. Wait for it to finish.` Read `files_archive_runs` before you try again.
- Before a 2026-12-16 fix, in a window about 1030px wide, the `Resize files sidebar` grip covered the corners of some Trash row `More actions` buttons at mid-height: the 24px `.MyPanelResizeHandleGrip` box reached about 11px into the sidebar and took the pointer. `click()` then waited with `subtree intercepts pointer events`, and the audit listed them as `blockedHitTargets`. The grip now has `pointer-events: none`, and only the 8px control takes the pointer (3px into each panel). If a row is still listed, use the keyboard path above. The sidebar header `More options` button is no longer covered or clipped at that width: since the action row wraps (see "Narrow sidebar" above), it sits on the second line, away from the grip, and a normal click opens its menu (checked 2026-12-16 at 186px).
- Delete permanently cannot be undone. Remove only your own test items by id unless the user asked for a wider cleanup.

### Agent Trash Requests In Pending

Use an existing QA chat and a saved QA file or folder. Save its id and content before
moving it to Trash. Ask the agent to find it and bring it back. A saved restore creates
one request; it does not make a file draft or restore the file before approval.

- Open `Pending changes`. Request rows have `data-trash-request-id` and
  `data-trash-request-status` (`waiting`, `queued`, `running`, `finished`). Read the
  visible path and result text. Buttons are named `Accept restore /<path>`,
  `Discard restore /<path>`, `Open job for restore /<path>` and `Dismiss restore /<path>`.
  Purge uses `delete permanently`; Empty uses `empty trash`.
- The source combobox name starts with `Pending changes source:`. A chat with only
  Trash requests must still appear there and in the chat's pending strip.
- Before Accept, confirm the item is still in the app Trash and public `trash` list.
  After Accept, wait for `finished`, open its job, then read the saved file again.
  Restore must keep the original id and content. For a folder, check its children too.
- For mixed review, ask for one ordinary file draft and one restore. `Accept all`
  must save the draft and then restore the original item. Bulk actions cover shown
  requests only. Queued and running requests keep their own Discard or Stop actions.
- Discard a waiting restore and check the same item remains in Trash. Keyboard
  Discard returns focus to the Pending panel. `trash cancel REQUEST_ID` also removes
  a waiting request. Neither changes the saved file.
- Use only task-created files for Purge. For Empty, first read every page of the
  chosen area's Trash and require only task-created items. Never empty workspace
  Trash just to clean up one test file.
- On a phone, use the touch setup in [agent-panel.md](agent-panel.md#phone-chat-layout).
  The chat strip opens `.AiChatPendingReview` with these same rows. Check wrapping,
  keyboard actions and focus at 360px. Dismissing the last result closes the modal.

### File And Folder Read-only

Native subset verified 2026-10-29 with the signed-in owner and an authorized isolated member.
Use existing QA data. You may sign in or out in the QA Edge profile when a check needs another account. Clerk allows one session per profile, so signing in replaces the current session. A scratch browser also works.

- On `/u23p/my-file.md`, the checkbox saved both directions, including keyboard toggling, and the
  owner editor locked. A second tab's flag change captured the local draft. Recovery kept the exact
  final character and emoji. Copy text and the downloaded file matched the draft. Canceling a real
  reload warning kept it too. Discard confirmation focused `Keep text`, app navigation kept the
  capture, and unlocking did not replay it. Saved text, metadata and flag were
  restored afterward. This does not cover every editor or permission-loss case.
- A member with Can edit and without file-management rights saved the flag both ways through
  Properties. A native rich-text failure proof disabled only the draft-retention call: the late
  lock then produced zero captures and failed the complete-draft assertion. Restoring the call
  passed the same check. Served source maps proved which code ran; saved text stayed unchanged.
- Changing General access to `Everyone in this workspace can view` kept the member's full draft
  with the permission reason. Both flag setters refused, and Properties disabled its checkbox
  with the Can edit explanation. Changing to `Only people added` then removed read access:
  recovery stayed reachable under `Unavailable file` and hid the old name. Restoring access did
  not replay the draft. Original sharing, text, metadata and flag were restored.
- SPA navigation to an existing workspace the member cannot open kept the exact capture in the
  `Organization access denied` alert's recovery dialog, with no reload. This does not test actual
  membership removal. Return through the typed app route too; an absolute external-style `href`
  can reload and lose tab-local text, as the recovery warning says.
- Markdown, Code, local Review and proposal Review kept each complete draft on a late lock.
  Save and input refused; proposal Accept refused too. Pending row Discard still worked while
  locked and its exact job finished. A clean collaborative Rich editor also locked and refused
  input. All saved bytes and Yjs sequences stayed unchanged. This does not prove a queued
  collaborative-write race.
- A metadata draft made while writable survived another tab locking the file. Explicitly clearing
  the flag and saving wrote the draft. The test key was then removed. Typing into an already locked
  metadata editor, a failed metadata save while enabling the flag, and partial-save failures remain unverified.
- In `chitchat-qa/home`, `Make contents Read-only` completed 2/2 descendants with no failures while
  the selected folder stayed writable. `Clear Read-only from contents` later completed 2/2 copied
  descendants with no failures while their selected copied folder stayed Read-only. Both native
  buttons and their Activity results passed. Partial results, Stop and timing races remain untested.
- After the folder itself was locked, clipboard Copy completed 3/3 items: the folder, an empty folder and a
  collaborative rich-text file. Fresh readback proved all three copies were Read-only with new
  decision IDs, matching folder receipts and no pending proposals. A separate native Copy kept
  text, number and boolean metadata in order. Clearing the source flag left the copy Read-only.
  The original metadata and flag were restored. The file had independent content and Yjs IDs, and
  its saved text matched the source after the actual comment-removal and Yjs Copy round-trip.
- Sidebar Restore of `/restore-qa-1021` passed after the Restore UI gates were fixed. The same four
  IDs and paths returned, with the root still Read-only and its three children writable. After the
  root flag was cleared, normal Move to Trash returned all four to Trash with all flags false under one
  new operation. This checks node Restore, not history-version restore.
- Native Cut/Paste moved the writable A folder into B and back to root. Both jobs finished 1/1.
  Its two Read-only children kept their IDs and flags; all original paths returned. Ordinary
  Move to Trash then refused the Read-only child by name and trashed none of the original items.
  All original flags were cleared afterward. Only the three new copied items were moved to Trash.
- A real member key with explicit force trashed the allowed sibling of a restricted folder.
  The denied branch and parent stayed active. API and Activity showed partial completion;
  denied paths were null, and the private child was neither named nor counted. Ordinary Restore
  brought back the exact allowed node with its Read-only flag. Missing force scope returned 403;
  omitting force still refused the flag. Temporary grants and keys were cleaned up.
- After that completed job, removing read access to its disposable root hid the old paths in
  both public result queries and the native Activity dialog. Outcome order and count stayed the
  same. Restoring the original sharing brought the paths back under the same membership lifetime.
- A Read-only folder allowed native Code Save in a writable direct child. Direct child creation
  and Rename stayed disabled. Exact original bytes, metadata and flags were restored.
- Rename refusal text under a Read-only folder (2026-11-01, `d20` and `keeper.txt` from the
  qa-data "Deep folder with a Read-only item inside" row). The sidebar never sends this rename:
  after a fresh load the child's row menu has `Rename` and `Cut` with `aria-disabled="true"`, and
  F2 opens no input. So the server text `Its folder is read-only. Unlock it, then try again.`
  never shows in the UI. To read it, call `files_nodes.rename_node` from page context with the
  item's current name as `path`. The parent check runs before the same-name no-op, so this call
  cannot rename anything even if the check breaks. A `_nay` result also means no Activity run.
- Fixed child row menu updates (2026-11-01): parent write access and the selection's Cut access
  now pass through the tree wrapper's `useVal` snapshots into the row comparison. Toggle a folder's
  Read-only flag in Properties, Save, and close Properties. Without reloading, its child's `Rename`
  and `Cut` must have `aria-disabled="true"` while the folder is locked, then no disabled attribute
  after clearing it. Removing the fix made both stay disabled after clearing the folder, while
  `item.canRename()` and fresh node queries allowed writes. The focused component test also fails
  without the fix. Use Shift+F10 on a deep tree row when its More button is outside the pane.
- To check Cut across parents, keep the child selected and Ctrl-click an independent row's
  `.FilesSidebarTreeItemPrimaryAction`. Confirm both rows have `aria-selected="true"`, then open
  the other row's menu. Its Rename stays enabled; Cut must follow the child's parent flag too.
- Properties Save keeps the dialog open. Close it with the visible footer text `Close` before
  opening a row menu. The dialog also has an icon button named Close, so use
  `getByRole("dialog").getByText("Close", { exact: true })`. The Read-only input is a hidden 1px
  control: focus its checkbox role and press Space, or click its visible label, then Save.
- A create-only public upload was accepted before its file became Read-only. One signed PUT then
  completed normal conversion with the flag still set and exact saved bytes. The ordinary key had
  no force scope and was revoked. The unused first placeholder was removed without sending a PUT.
- A real Agent `cp -R` made five ready private Copy nodes. Saving only one leaf published its
  copied root and protected parent first, then the leaf. Both unselected sibling folders stayed
  private and were discarded. The saved leaf's exact bytes matched the source. Later parent
  decision changes still have controlled-test coverage; this native check did not force that race.
- At a 640 × 900 viewport, Properties fit without horizontal overflow. Its checkbox, bulk buttons
  and footer stayed inside the view. The viewport override was removed afterward. This checks
  narrow layout, not real browser zoom.
- Native Chrome Page zoom at 200% doubled the app's device-pixel ratio and halved layout width
  with the same outer window size. Properties had no horizontal overflow, Save stayed in view,
  and its checkbox could be scrolled into view and focused. The original zoom was restored.
  This was a DOM check; screenshot capture failed, and the whole Files route was not checked.
- At actual 200% zoom, a narrow Files pane clipped the old recovery button behind the editor.
  Recovery now has its own wrapping row. Turning only that placement fix off failed the button's
  hit-test and pane-fit assertion; restoring it passed with a normal click. The dialog fit without
  horizontal overflow. Tab reached Copy, Download and Discard; confirmation focused Keep text.
  A screenshot and exact draft check passed. Restore native zoom and window bounds afterward.
- At the same native zoom, both folder bulk confirmations fit and began on Cancel. Tab reached
  Start; Enter on Cancel and Escape closed them without starting work. The completed member
  Move to Trash Activity dialog also fit with scrolling, and its footer Close worked by keyboard.

Bulk partial/Stop outcomes and a queued collaborative-write race still need native checks.
The cases below remain the full recipe.

- Fixtures: one Read-only file, one Read-only folder with editable descendants, an editable folder
  with a Read-only child and an editable sibling, and a pending proposal created before the flag.
- Open Properties and scope to `.FilesPropertiesModalReadOnly`. Use the visible label of the single
  `Read-only` checkbox and the footer `Save`. Can edit controls both turning it on and clearing it.
  There is no writer picker or folder default.
- Read `files_nodes.read_only_get({ membershipId, nodeId })` for `readOnly` and `canEdit`.
  Read the public node query for `readOnly`, `canWrite`, and `writeBlockedReason`.
  Internal decision ids are never a public readback field.
- A folder flag protects that folder and its direct item list. Existing descendants keep their
  own flags. Test create, rename, move, move to Trash, restore, upload, and paste at each affected parent.
  Read back nodes after refusals; a toast alone does not prove no write.
- Copy a Read-only source with exact `Copy`, then `Paste` in an editable destination.
  Read back `readOnly: true` on the copy. The UI uses `data-file-read-only="true"`.
  The copy must have its own internal decision, checked by backend tests or an exact internal
  readback; the public UI does not expose it.
- With metadata dirty, enable Read-only and Save: metadata must save first. If metadata fails,
  the flag stays unchanged. If a late flag leaves a metadata draft, explicitly clear Read-only
  and Save: clear first, then save the draft. A later failure keeps the draft and reports partial
  success. No rollback or force is automatic.
- Folder buttons are `Make contents Read-only` and `Clear Read-only from contents`.
  Their confirm dialogs use `Start` and `Cancel`. The dialog says that items you cannot edit are
  skipped, items added later are not changed, and there is no Undo. Clearing says it also clears
  items made Read-only one by one. The folder's own checkbox is separate.
  Read the Activity and the reached children. Stop keeps changes already made.
- Type unsaved text in rich text, plain text, and diff editors. Change Read-only or edit access
  from an authorized second session before Save. Check the cause text and the Files header
  `Unsaved text (N)` entry. Close the file, then open that entry and verify exact text, Copy,
  Download, and confirmed Discard. The entry remains if the file becomes unreadable; its name
  then comes from current access or says `Unavailable file`.
- Remove workspace access in the second session. The denied-workspace screen must still offer
  `Unsaved text (N)` with the exact local text and a generic file name. Also check another Files
  workspace: the same user can still recover the text. Name reads use each copy's own membership.
- Distinct drafts must stay separate. Repeated reports of the same draft must not duplicate it.
  In Review, type draft A, trigger preparation, then type draft B in both panes and trigger it
  again. Close Review. Unsaved text must keep draft A and both changed panes from draft B.
  Each copy says the file changed while editing. Nothing is replayed to the server.
  Recovery is memory-only in this tab for the current user. It never auto-saves or replays.
  Check the tab unload warning, and clear copies before ending QA. Auth changes clear copies.
- For an accepted-upload race, mint the target before setting Read-only, then finish the first
  accepted PUT. Read back the stored bytes and unchanged flag. A later replacement is a new
  write and must pass the current rule. Do not infer replacement authority from a pending target.
- Check Space on the checkbox, Tab order, Escape/focus return, visible errors, 200% zoom, and
  the accessibility harness. Use native inputs and normal clicks. Record screenshots only after
  hiding any key reveal.

### Service Account Key And Read-only

Source contract as of 2026-10-28; native UI and HTTP QA remains pending. Reuse an approved QA
account and folder. New accounts and keys are data writes and need task authorization.

1. Grant account A Can edit at the QA destination. Create a key with only needed file scopes.
   `files:read-only` is `Manage Read-only`, and starts unchecked. It is separate from
   `files:permissions` (`Manage file sharing`).
2. Keep the key in memory only. Close the reveal before snapshots. Set a QA file's flag with
   Properties or `POST /api/v1/files/read-only/set` using `{ nodeId, readOnly: true }`.
   The HTTP setter needs `files:read-only` and Can edit.
3. A normal write to that file must refuse. A write with explicit `force: true` and the new
   scope can succeed while preserving the flag. A second key without the new scope must fail
   even if it can edit normally. Can view must fail even with the new scope and force.
4. Read `/api/v1/files/read-only/get` and the stored bytes after each step. Restore the QA flag
   explicitly. A key rotation keeps scopes; the old key must refuse. A revoked account must
   refuse, while the file's flag stays unchanged.
5. Clear only authorized QA state and revoke newly created keys/accounts. Keep QA tabs open.
   Never print secrets, key reveal text, or private file bodies into logs.

### Service Account Key And Trash

Done 2026-11-04 in `chitchat-qa/xfer-qa-0914` (catalog entry in `qa-data`). A revoked service
account cannot come back, so each run makes a new one.

1. Setup as the owner, without the UI: `files_sharing:restrict_node`,
   `access_control:create_service_account` and `access_control:set_service_account_grant`
   through `convex run --identity` (the shape is in `snippets.md`). Give the account one grant
   on one restricted folder. Move one file inside it and one file outside it to Trash.
2. Make the key in the UI: pick the account in the Identity combobox (`api-keys.md`). Run every
   check in the one PowerShell call that moves the key from the clipboard into `T3_API_KEY`.
3. Expect: `trash/list` of the root is 403; `trash/list` with that folder's `folderNodeId` lists
   the inside file; restore of the outside file is refused with `Permission denied` and
   `path: null`; restore of the inside file works.
4. Revoke the key and the account, move the fixture to Trash, and add a catalog line.

### Non-Collaborative File Fixture

Use this when a check needs a file with collaboration turned off (a Council-note-shaped file). Build your own; never edit or delete the read-only Council meeting notes under `/meetings/`, they are shared QA fixtures.

For a **read-only** check you do not need to build anything: list the ones the dev deployment already
has. Use `--format jsonLines` and filter on `collaborationEnabled`, which is required and null for
non-text nodes. Read named fields instead of relying on the table's column order.

```powershell
vp env exec pnpm --dir packages/app exec convex data files_nodes --limit 1000 --format jsonLines
```

Keep the docs where `"collaborationEnabled": false`, then open one straight from its id with
`/w/<org>/<workspace>/files?nodeId=<_id>`. On 2026-09-04 that returned two docs, both Chitchat
transcripts (`/chitchat/general.md` and `/chitchat/park.md`), with rich text shape and read-only,
which is enough to check how the non-collaborative rich editor renders but not to type in it.

To build a writable one, follow the UI steps below.

1. Create a `.md` file from the sidebar. A new file is collaborative.
2. Open it, switch to the **Markdown** view, and give it a body that carries a real Markdown escape, for example a line holding `2026\-08\-30`. Save.
3. Open the breadcrumb Properties dialog (see "File Properties Modal" below for its two click hazards) and uncheck `Collaboration` by clicking its label, `.FilesPropertiesModalCollaboration-checkbox`. Focusing the 1px input and pressing Space does NOT toggle it (tried 2026-08-31: the input stayed `checked`), so use the label. The confirmation is not a separate dialog — it appears INSIDE the properties modal as a `Turn collaboration off` / `Cancel` pair, so do not wait for a new `[role=dialog]` to show up.
4. In `.FilesPropertiesModalReadOnly`, tick the `Read-only` checkbox, then click the dialog footer `Save`. To unlock, clear the same checkbox and click `Save`. Both directions passed on the existing non-collaborative fixture on 2026-10-29.
5. Reopen the dialog and read both states back before you start the checks.

The rich view must then render the content un-escaped (`2026-08-30`) while the Markdown view shows the raw bytes. Selectors and behaviors of the non-collaborative rich and diff editors are in `file-node-view.md` under "Non-Collaborative Editors (No Yjs)".

For a plain-text fixture, upload a small `.txt` file with `text/plain` content type, then turn
collaboration off. Confirm the stored `textKind` is `plain_text`. The sidebar's `create_text_node`
door creates Markdown, even with a `.txt` name; a rename does not change the stored type or shape.

### Folder Import

Use this after changing the bulk import flow (`run_folder_import` in `files-sidebar.tsx`, `files_nodes.create_upload_nodes`).

- The two upload entry points call **different** mutations: `Import folder` → `files_nodes.create_upload_nodes` (plural), single `Upload file` → `files_nodes.create_upload_node` (singular). Check which one your change touches before designing the browser check.
- `create_upload_node`'s intermediate-path walk is **not reachable from the sidebar**: `uploadBrowserFile` normalizes the name first (`files_normalize_upload_file_name` keeps only the leaf segment, `files_normalize_markdown_name` turns separators into `-`), so the filename always arrives without slashes and the walk loop never runs. It is a public mutation, so drive it directly through `app_convex.mutation(...)` with a real multi-segment `filename` when you need to exercise that walk.
- To prove an "answer before anything is written" fix, count the asset docs rather than reading the message — a pre-write and a post-write refusal can return the identical string. `convex data files_r2_assets --limit 400 --order desc --format jsonLines`, filtered to `"kind": "upload"`, is a read-only ground truth; the editor's own `content_snapshot`/`yjs_snapshot` rows churn constantly, so never use "newest row unchanged" without filtering by kind. An orphan asset left by a refused upload is reaped by the hourly `cleanup expired unfinalized assets` cron, so it needs no manual cleanup.

- Entry points: `More options` menu → `Import folder` (hidden `input[type=file][webkitdirectory]`), and multi-file/folder drops. The OS dialog cannot be fed in extension mode — use the constructed-File recipe in `known-hazards.md` ("File uploads cannot go through the OS file dialog"): predefine `path` on each `File`, assign `input.files`, dispatch a bubbling `change` event on the directory input.
- First import of a nested fixture should recreate the folder structure; `readme.md` (markdown MIME) lands as `README.md`, `*.markdown` lands as `*.md`, `.DS_Store`/`Thumbs.db` and extension-less files never appear. Verify with "Walk The Files Tree From Page Context" in `snippets.md`, started at the imported folder; check its row paths, not the sidebar alone.
- Re-importing the same fixture opens `.FilesSidebarImportConflictModal` listing the existing paths, with buttons `Cancel import`, `Skip existing`, `Replace existing`; `Escape` cancels. Replace moves the old node to Trash: its id gains `archiveOperationId`, and a new id appears at the same path. `list_tree_children` returns only the live replacement. Check the old id through `get_file_node_for_membership` or the Trash list.
- The progress toast (`Preparing files to import...` / `Uploading N of M files...`) carries a `Cancel` action; after a cancel, files under the import prefix must equal the summary's imported count (no phantom "waiting for upload" rows). The summary toast (`Import finished/cancelled: N imported, ...`) auto-dismisses in ~4s — read it in the same execute call or from `latestLogs` (`[FilesSidebar.runFolderImport] Skipped files`).
- Row UI during upload (the `Uploading` pill) only renders for visible rows: the tree is virtualized, so expand the destination folder (click the row, then `ArrowRight`) and scroll it into view before asserting. A missing pill on a collapsed or below-fold row proves nothing. Verified 2026-09-18.
- Markdown finalization proof: open an imported `.md` node and assert its token text in `.FileEditorRichText-editor-content` (needs a few seconds for the R2 event + finalizer).
- Clean up by moving the fixture root folders to Trash through `app_convex.mutation(app_convex_api.files_nodes.archive_nodes, ...)`.

### R2 Upload And PDF Siblings

- Fixture: `.agents/skills/app-playwriter-harness/assets/files/r2-upload-sample.pdf`.
- Before the check, confirm the PDF plugin is installed for the workspace and its required conversion service settings are configured. Otherwise conversion cannot produce the Markdown sibling.
- Select the target folder before uploading; file-selected uploads may target root. `Upload file` is a menu item under the sidebar `More options` button, not a standalone toolbar button.
- After upload prep, the source PDF should appear as a normal tree node.
- During processing, the source file panel should show pending/processing metadata, not converted Markdown.
- Same-folder duplicate upload should show the `File already exists` modal (`.FilesSidebarUploadConflictModal`) with a `Filename` input plus `Cancel` and `Replace`/`Upload`; to upload renamed, edit the filename and submit `Upload`.
- After conversion, folder explorer should show visible regular siblings in order: `<name>.pdf`, `<name>.pdf.md`.
- Opening `<name>.pdf.md` should mount the normal rich editor with converted content.

### File Agent Bash Search Read Edit

- Put or find a unique token in the selected Markdown file.
- Open `Agent` and ask it to search for the token, read the file, and make a small edit.
- Verify a `Bash` disclosure appears for search/read steps, using commands such as `search --limit N <token>` and `cat /home/cloud-usr/w/personal/home/<known-md-path>`.
- Verify the edit step uses `Edit file` or a Bash write and leaves reviewable pending content.
- Review/apply via `[data-testid="review-changes-button"]`.
- In Agent mode, ask Bash to `mv` a file to a new path and verify the Pending tab shows a move proposal before acceptance. Test both a rename and a move between folders.
- Ask Bash to `cp` a file to a new path and to an occupied path. Verify the Pending tab shows the copy or replacement proposal and that committed files stay unchanged until acceptance.
- For a mixed move plus content proposal, accept it and verify the move is applied before the updated content is saved.
- In Agent mode, shell writes ARE supported. `cat > path <<'EOF' ... EOF`, `>`, `>>`, and app-to-app `cp` create reviewable pending content in both collaboration modes (changed 2026-09-06; before that a target with collaboration off saved immediately). App-to-app `mv` and `rm` stay pending structural proposals (`rm` moves items to Trash on acceptance). Verified 2026-08-21; the older "writes are unsupported" note here was stale. Links are still not shell operations, and app-to-`/tmp` copy stays immediate thread scratch.
- Whole-file `cp` (verified 2026-09-05, after the content type policy landed): a copy carries the source's content, content type, and document shape onto the destination, whatever the destination's name says, so `cp a.md b.txt` makes `b.txt` a Markdown file that opens in the rich text editor, and `cp a.md shapes.png` turns the image node into a Markdown file. A new text destination inherits the source's collaboration mode; an existing text destination keeps its own mode. Build the fixtures without typing: `files_nodes.create_folder_node` from page context (`{ membershipId, parentId: "root", path: "<folder>" }`), select the folder row, then `setInputFiles` on the sidebar input for `r2-upload-markdown-sample.md`, `qa-plain.txt`, and `shapes.png` (one call each, ~3 s apart; the text nodes get their `textKind` a few seconds later). Ask the agent for exact commands with the prompt prefix from "Indexed Frontmatter Metadata" below, and use workspace-relative paths (`cp qa-x/a.md qa-x/b.txt`): the shell's cwd is the workspace root, and a leading `/` answers `cannot stat`. Expected stdout: `pending copy created: /qa-x/a.md -> /qa-x/b.txt — replaces the existing file's content and type when accepted; review in Files` for an existing destination (`— review in Files` for a new one), in both collaboration modes (since 2026-09-06). Accept it in the Pending tab with `getByRole("button", { name: "Accept changes to /qa-x/b.txt" })`. Read with `files_tree.get_file_node_for_membership({ membershipId, fileNodeId })`, the destination keeps its `_id` and `yjsSnapshotId` (the lineage is swapped in place), while `contentType` and `textKind` become the source's. Its `assetId` points at the copied content asset, which may be rebuilt when Markdown is normalized. Restore proves the other direction: `Open file snapshots` on the destination lists the replaced content as a version (`3m ago`, with the plain token in its preview), `Confirm` brings back `text/plain;charset=utf-8` and the Code editor with no reload (poll `[aria-label="Text editor actions"]` and `window.__qa.monaco().plainText.getValue()`). A rich text document that embeds the replaced image (`![x](bonobo-file://<nodeId>)` in an uploaded `.md`) shows `File is not an image or video anymore` in the node view after the accept.

### Indexed Frontmatter Metadata Through The Agent

Use this to verify backend changes to `files_metadata` (extraction, `meta search`, `meta get`) from the running app without touching the user's own files. Verified 2026-08-03.

- Drive the checks by asking the agent to run exact Bash commands: prefix the prompt with "Run exactly these Bash commands, one per Bash call, in this order. Do not modify them. Show the raw stdout and stderr of each. Do not summarize." Without that, the agent rewrites commands or reports a summary instead of output.
- Read results from `[aria-label="Bash terminal output"]` via `textContent`, not the assistant's prose.
- Create the fixture with a heredoc write (`cat > qa-<topic>/a.md <<'EOF' ... EOF`) instead of editing real files. The write is a pending proposal, and pending metadata docs are indexed and overlaid for the acting user, so `meta search` and `meta get` already see them — no acceptance needed for a read-path check.
- Copy the real frontmatter shape you care about. Imported meeting files quote their dates: `realStartTime: "2026-07-29T19:00:00.000Z"`.
- Clean up the private fixture through the Pending tab. Select its folder and all its child proposals, then use Discard. A ready child outside that selection must require review. Discarding only a child leaves its private parent proposal. Check that the fixture disappears from owner reads, then verify private cleanup releases its node and storage holds. No saved folder should need moving to Trash unless the fixture was saved first.
- Metadata changes live in `convex/`, which `pnpm dev` does NOT push (that script is Vite only). Run `vp env exec pnpm exec convex dev --once` from `packages/app` after each edit (only while every uncommitted change in `git status` is yours: `convex-admin-ops` "Push Only A Pushed Commit"), and reload the route afterwards using the blanked-tab recipe in `agent-panel.md`.

### File Agent Just Bash

Use this after changing the AI bash tool, tool rendering, or agent file-access configuration.

- Bind one `/files` tab and navigate to `/w/personal/home/files` if needed.
- Open `#app_file_editor_sidebar_tabs_agent`.
- Start a new chat from the sidebar chat controls.
- Pace sequential sends and handle `429` responses by waiting for `retryAfterMs` and using the visible `Retry` button.
- Send a broad file-listing prompt such as `List all files in the system using bash`; verify the assistant uses a Bash disclosure and lists the mounted app file tree through `ls --limit N` or `find <path> --limit N`.
- Send prompts that force separate bash tool calls for `pwd`, `ls --limit 5 /home/cloud-usr/w/personal/home`, `find /home/cloud-usr/w/personal/home --limit 5`, `cat /home/cloud-usr/w/personal/home/<known-md-path>`, `search --limit 5 <known-token>`, and `grep -Rn <known-token> /home/cloud-usr/w/personal/home`.
- Ask for files by extension and verify the assistant uses `find -name '*.md' --limit N` or `find -iname '*.MD' --limit N`, not shell glob operands such as `ls *.md`.
- Ask for files by path prefix and verify the assistant uses `find --prefix <prefix> --limit N`.
- Ask for only the top-level entries under a folder and verify the assistant uses `find <path> -maxdepth 1`; ask for only the deeper descendants and verify it uses `find <path> -mindepth 2`. `-print` is accepted as a no-op, so `find <path> -print` must not error.
- Ask it to read many files at once (more than 20 app files or agent-only external mount files in one `cat`/`head`/`tail`/`wc`); verify the bash result reports `db-backed file reads are limited to 20 files per command` and the assistant either splits the reads across calls or switches to `search`, instead of batching one giant read.
- For search regressions, use a token known to appear in several Markdown files and verify the result includes every expected path up to the requested limit, not just the top indexed search hit.
- Send `cd /home/cloud-usr/w/personal/home/<known-folder>` and then a second prompt asking for `pwd`; verify the second bash result uses the persisted cwd.
- In Agent mode, ask it to create a timestamped folder with `mkdir /home/cloud-usr/w/personal/home/playwriter-ai-chat-qa-<timestamp>`; verify the new turn shows a Bash disclosure and does not show a `create_folder` tool.
- In Ask mode, ask it to try `mkdir /home/cloud-usr/w/personal/home/playwriter-ai-chat-ask-denied-<timestamp>`; verify bash reports that durable folder creation belongs in Agent mode and no folder appears.
- In Agent mode, ask it to run `echo draft > /home/cloud-usr/w/personal/home/<unique-qa-name>.md`; verify a private proposal appears and `cat` reads it before Save. In Ask mode, the same write must fail without creating a proposal.
- Ask it to make one real Markdown edit; verify the new turn uses `edit_file` or Bash and leaves the change pending.
- **`sed -i` does not work on app files.** The db-backed tree exposes a fixed command set, and `sed` is not in it: `sed -i 's/a/b/' u39/target.md` answers `sed: u39/target.md: No such file or directory` plus `Native Just Bash /tmp commands cannot access app files directly`. To make a content proposal with an exact text, ask the agent for `printf '<the whole new file>' > <path>` instead — that writes the file the tool does know about and produces one proposal per file. Verified 2026-09-15.
- **Pick fixture names that no name rule rewrites.** The Bash writer leaves an existing occupant's path alone, but a **missing** target is normalized before the file is created (`server/bash-utils.ts:600-660`), and `readme` in any casing becomes `README.md` (`shared/files.test.ts:937-940`). So `mv u05/readme.md u05/guide.md ; echo new > u05/readme.md` puts the new private node at `/u05/README.md`, not at the path you vacated, and the case you were testing quietly stops being the case you meant. `create_text_node` called directly does **not** normalize, so a door-built fixture and a Bash-written file can sit at two different paths for the same requested name. Use a neutral name such as `notes.md`. Verified 2026-09-15. Keep fixture names lowercase too: `mkdir -p qa-bugA-0923` exits 1 with `mkdir: cannot create directory 'qa-bugA-0923': Invalid file path`, while `qa-buga-0923` works. Verified 2026-09-23.
- **The two writers answer that name rule differently, so pick your check deliberately.** A redirect refuses: `echo hello > 'my other.md'` exits 1 with `cannot write '<path>/my other.md': app file names are normalized; write to '<path>/my-other.md' instead`. A `cp` renames silently and still reports `1 ready for review`: `my copy.md` lands at `my-copy.md`, `café 🎉-copy.md` at `cafe-copy.md`, `-weird-copy.md` at `weird-copy.md`. The transfer's success line never names the output path, so always read the destination back instead of trusting the command's own output: ask the agent for `ls` on the folder, or read the Pending rows (`files_pending_list.list_files_pending_updates`, then `files_visible.get_path({ membershipId, target: row.target })` for each path). Verified 2026-09-15.
- `cd` works in the agent shell, the terminal footer reports it (`exit 0 · cwd changed: /home/cloud-usr/w/<org>/<ws> -> /home/cloud-usr/w/<org>/<ws>/u10`), and the new cwd **persists into later turns of the same chat**. A runner that sends workspace-relative paths after an earlier `cd` will address the wrong folder, so either `cd` back or keep every command anchored at the workspace root. Verified 2026-09-15.
- After a `cp -R`, the rows of `files_pending_list.list_files_pending_updates` can lag the agent turn. A read 8 s after the agent turn finished showed 5 of 8 rows; a re-read showed all 8. Poll the pending list until its count stops changing before asserting a missing row. Verified 2026-09-15.
- **`sha256sum` and `cmp` are not in that command set either**, so you cannot checksum or diff two app files from inside the agent's shell — both answer `No such file or directory` followed by the same `Native Just Bash /tmp commands cannot access app files directly` note. To compare content, use `stat` for size and `cat` for text, or read the nodes through Convex in page context. There is no digest to read on the server side either: `files_r2_assets` (`convex/schema.ts:1660`) stores `size`, `r2Key` and `kind`, but no hash column. Verified 2026-09-15.
- Inspect the latest assistant tool parts and verify new turns do not show legacy `Read file`, `List files`, `Glob files`, `Grep files`, or `Search files` disclosures unless they came from older transcript history.

### Pending Copy Onto A Collaborative File

Use this after changing bash `cp`, `pendingReplacement` accept, or the version rows a replacement writes. Verified 2026-09-06. Copy output and draft preservation rechecked 2026-10-24.

- Fixture: create an `aaa-pw-qa-*` folder with `files_nodes.create_folder_node` from page context, open it, and upload `qa-plain.json` (the source) and `r2-upload-markdown-sample.md` (a collaborative Markdown target) through `.FilesSidebar input[type=file]:not([webkitdirectory])`. For a second Markdown target call `files_nodes_content.create_text_node({ membershipId, parentId: <folderId>, path: "/target-b.md" })` — the `path` is relative to `parentId` (see the hazard in `known-hazards.md`).
- Copy through the Agent chat with the "Run exactly these Bash commands" prompt and one `cp /home/cloud-usr/w/personal/home/<folder>/qa-plain.json /home/cloud-usr/w/personal/home/<folder>/<target>.md`. Require `Transfer <id>: 1 ready for review, 0 skipped, 0 failed.` and exit 0. This line also serves new copies. To prove replacement, require the Pending row's `Replaced` label and its saved target id to match the existing destination.
- Preserve another member's draft: make their draft on the target first, then record its raw header and full Yjs states/pages, including IDs, bytes, revision and expiry. Keep their Review closed. Accept the copy through the native `Accept changes to /<path>` button. Require `Changes saved.`, `1 saved` and `0 failed`. Read the other member's draft back before opening Review; every recorded value must stay exact. Only then open their Review and require the kept draft text.
- Write refusal: a following `echo edited > <same target>` must exit 1 with `This file has a pending copy. Accept or discard the copy in Files before writing to the file.`, and the Pending tab row keeps `Replaced`.
- Versions: read `files_nodes.get_file_snapshots_list({ membershipId, nodeId, showArchived: false })` before and after. Each snapshot has required `contentType`, nullable `yjsRootKind`, and positive `collaborationEnabled`; stored-byte snapshots use `null` and `false`. Use the returned order to match UI rows; an unarchived version can lead the list. Accepting the copy on a file with no unsaved edit adds exactly one row (the copy); with an unsaved edit it adds two (a Markdown row for the edit, then the copy). `files_nodes.create_file_snapshot_content_url({ membershipId, nodeId, snapshotId })` returns a URL that `fetch` reads from page context, which is how to prove the backup row holds the typed text.
- Unsaved-edit timing: `cp` first, then type in `.FileEditorRichText-editor-content`, wait about 3 s for the push, and click `Accept changes to <path>` in the Pending tab within 30 s of the last keystroke. The materializer runs 30 s after the last update and moves the file's asset, after which the accept refuses with `The file changed after this copy was proposed. Discard the copy and copy again.` — discard, `cp` again, type again.
- Break on purpose: an early `return Result({ _nay: { name: "nay", message: "PROBE-<runid>" } })` at the top of `files_nodes_reconstruct_latest_file_content_from_materialization_state` (`convex/files_nodes_reconstruct_content.ts`) makes the unsaved-edit accept fail with that toast and leaves the row pending. Read the toast from `[data-sonner-toast]` in the same call. Revert, wait for the watcher push, and repeat the accept with a fresh copy.

### Pending Proposal Under A Lock

Use this to check the desktop rule on pending proposals: Save and Accept must read the live lock,
keep the proposal, and accept the retry after unlock. Verified 2026-09-18 through the real editor
and review UI (not page-context doors).

- Create a throwaway `aaa-*-qa-*.md` with the sidebar `New file` button, then rename. Collaboration
  starts ON. Turn it OFF in Properties (click `.FilesPropertiesModalCollaboration-checkbox`, then
  keyboard-confirm `Turn collaboration off`) so the real `Save` button exists. Type in
  `.FileEditorRichTextNonCollab-editor-content` and click `Save`.
- Create the proposal from the Agent tab: new chat, then the "Run exactly these Bash commands"
  prompt and one `printf` / `echo` write to that path. Wait until
  `.FileEditorSidebarPendingTabBadge` shows a count.
- Lock the **file itself** (not a parent). Open the current crumb menu and pick `Properties`. Scope to
  `[data-files-properties-modal][data-open="true"]`. In the current source, check the single
  `Read-only` checkbox, then footer `Save`. This changed control needs native QA.
- Open `#app_file_editor_sidebar_tabs_pending`. The row button is
  `Accept changes to /<path>` (leading slash). While locked it stays **disabled**, the editor
  `contenteditable` is `false`, and `Save` stays disabled. The proposal row remains. Do not use
  `{ force: true }`.
- Clear `Read-only` and click `Save`. The same Accept button enables. Click it. The review
  dialog says `Changes saved.` / `1 saved`. The badge and Accept row go away. Close the dialog
  with `[role=dialog][data-open=true] button[data-dialog-dismiss]` (the dialog has two `Close`
  buttons).
- A parent lock does not block this file. Locks are local.

Page-context helpers (`files_upsert_file_pending_update`, `read_only_set`, review-run
`start`/`seal`) still exist for runners, but they are not the UI proof.

### Saved Snapshot Fields And History

Verified 2026-09-07 with rich and plain text in both collaboration modes, plus PNG and invalid UTF-8 uploads.

- Open history with `getByRole("button", { name: "Open file snapshots", exact: true })`. Scope to `.FileEditorSnapshotsModal`. It and its preview unmount while closed. Match `.FileEditorSnapshotsModalListItem` by the current query order, then activate its `.FileEditorSnapshotsModalListItem-primary-button`. Wait for preview loading to finish before asserting content or whether `Confirm` is enabled.
- Preview scope is `.FileEditorSnapshotsModalPreviewModal:visible`. `Newer` and `Older` move through the current list. It is a word diff: recover the selected text by joining `.FileEditorSnapshotsModalPreviewModalDiffBlock-word:not(.FileEditorSnapshotsModalPreviewModalDiffBlock-removed)` text, not the whole modal text. `Cancel` or Escape returns focus to the selected row; closing the list returns focus to the history trigger.
- `Show archived` is a switch; use Space and read `isChecked()`. `showArchived: true` returns only archived versions. The row's `Restore` button unarchives the version; preview `Confirm` restores its content. Archive and unarchive must leave the current asset and text unchanged. A read-only file still allows preview and download, while archive, unarchive, and content restore are disabled.
- `create_file_snapshot_content_url` returns nullable `{ url, snapshotId, _creationTime }`, not a Result. Fetch that URL without printing it. Compare the response MIME, byte count, and SHA-256 to the saved version, even when the current node has another MIME with the same text shape. `r2.create_signed_download_url` instead returns a Result with `_yay.url` for the current file.
- Create stored backups through actual upload, then accepted `cp` replacement. For API-only byte restore, use `files_nodes_content.restore_snapshot_r2({ membershipId, nodeId, snapshotId, sessionId })`; `sessionId` is a run-owned UUID. An ON text destination refuses stored bytes until collaboration is turned OFF in Properties. Restored stored bytes keep their exact bytes and MIME; the node has null text kind and mode, and its snapshot has null root and false collaboration.
- Restoring text onto an editable destination keeps its current mode. Restoring text onto a stored destination uses the saved mode. For both shapes, save an ON and an OFF version, restore each into the opposite current mode, and compare text and Yjs pointer behavior. For saved MIME, copy JSON over a plain text node, then restore its older TXT version: the MIME returns to TXT while its current ON mode and live Yjs pointers stay unchanged.
- Audit the visible list and preview separately using their class selectors without `:visible` in `auditAccessibility` (that helper uses native CSS). Preview controls passed at desktop and 512×384; narrow content scrolls while Cancel and Confirm remain visible. The timestamp button's 21px height is a quick-screen warning; also inspect the larger clickable row before reporting a target-size failure. Follow the viewport-cache and hidden-radio recipes in `known-hazards.md`.

### Yjs Snapshot Load Paths

Verified 2026-10-18 on `personal/home:/about.md`, a collaborative Markdown file. All three paths call `files_yjs_fetch_snapshot` in `src/lib/files-yjs-snapshot.ts`.

- Rich text: click the sidebar row. The click starts the preload, and the Yjs provider takes it. Check that `.ProseMirror` holds the file text.
- Plain text: open the same node with `view=plain_text_editor`. A collaborative file loads through `files_fetch_file_yjs_state_and_text` in `src/lib/files.ts`. Check `.monaco-editor .view-lines`.
- To count the R2 snapshot reads, add a named `page.on("response", handler)` before a `reload()` that you do not await. Keep only URLs that contain `r2.cloudflarestorage.com`, then remove the handler with `page.off`. Do not use `performance.getEntriesByType("resource")` after a reload: Vite modules fill the buffer, so the R2 entry is missing.

### File Agent Corpus Generation

Use this when creating many QA files through the app agent.

- Use fresh chats for each small batch so model context stays clean.
- Keep each prompt to 3-4 `edit_file` paths. Larger batches can make the assistant claim success before every file is actually persisted.
- After clicking `New chat`, verify `[aria-label="Open chats"] [role="tab"][aria-selected="true"]` has an id that starts with `ai_thread-` before sending. If it immediately reverts to an older persisted id, debug the optimistic tab cleanup before continuing.
- Include a unique batch token in every requested file, but treat the Convex file-node query as the source of truth for count and paths.
- Count the files from Convex after every batch: saved files with "Walk The Files Tree From Page Context" in `snippets.md` (start at the batch folder), and drafts with `files_pending_list.list_files_pending_updates({ membershipId, listKey: "all", paginationOpts })`, following `continueCursor` until `isDone`. Do not rely on assistant summary text or visible tool previews for the final count.
- Repair missing files in separate one-file chats instead of resending a large batch.

### AI Chat Parent Id Race

Use this after changing chat send, stop, branch, pending-message, or parent-id logic.

- Bind one `/files` tab, open `#app_file_editor_sidebar_tabs_agent`, and capture `/api/chat` requests with `state.page.route("**/api/chat", ...)`.
- If a New chat tab id starts with `ai_thread-*` after reload/HMR, first verify it still has an optimistic session. A stored optimistic tab must be rehydrated, dropped, or upgraded before sending; `/api/chat` should receive `clientGeneratedThreadId` for an optimistic chat, never `threadId: "ai_thread-..."`.
- When a visible user bubble shows `Message failed to send.`, clicking `Retry` should create a new `/api/chat` request for the same text. If no request is captured and the console logs `target-message-not-persisted`, the retry path is treating the failed client-only user message as a persisted branch target instead of replacing it from its original parent.
- Start a fresh chat with `getByRole("button", { name: "New chat", exact: true })`; the open chat drag handle can otherwise match the same text.
- Send a prompt that starts with a unique marker and produces a long visible answer, for example `Start with <marker>, then write 80 numbered lines. Do not use tools.`
- Wait until the marker appears, click `Stop generating`, immediately type a follow-up, and inspect `getByRole("button", { name: "Send message" })`.
- Expected immediate state: Send is disabled and no second `/api/chat` request is created while the parent is still unsafe.
- Expected recovery state: a restored blank optimistic tab can send its first message with `clientGeneratedThreadId`; follow-up sends after a message exists remain blocked until the live query swaps the UI to the persisted Convex thread and parent message.
- For parent recovery checks, inspect the captured `/api/chat` body: once the live query catches up, the follow-up request should use the persisted `parentId` produced from normalized `metadata.convexId`, not a client-only message id.
- The UI must not create a follow-up request before that recovery state. After recovery, the follow-up request should use a persisted parent id and must not return `409` with `Parent message is not available yet`.
- A `429` is the chat rate limiter, not this race. Wait for the retry window and rerun or retry the same message; do not count it as a parent-id failure.

### Presence Stress

- Make sure presence is enabled in the left sidebar.
- Click between two sibling file treeitems 10+ times.
- Wait 8-10 seconds for presence heartbeats/disconnects.
- Check logs for `presence:disconnect`, `presence:heartbeat`, `Rate limit exceeded`, `should_never_happen`, and `currentPresenceData`.

### Sidebar Search Box

Selectors and a proven flow for the sidebar search box with metadata filters (verified 2026-09-05).

- `Add search filter` opens the suggestions and focuses the input. Pick the `metadata.status` option, then `open`; check that the chip appears and `.FilesSearchInput-summary` shows the match count. `Clear search` clears both text and chips, removes `q` after the debounce, and returns focus to the input.
- Check wrapping by temporarily setting `.FilesSearchInput` to `width: 240px` through `locator.evaluate`. Add three filters (the extra ones become invalid chips under the one-clause rule; that is fine here) and confirm they wrap without horizontal overflow. Restore the inline width afterward. The chip area stops growing at 96px and scrolls vertically for long queries; keyboard arrows still reach every remove button.
- Invalid filters show a visible reason in `.FilesSearchInput-error`. The existing sr-only status still announces changes. The filter popover is a dialog named `Search filters`; its `Filter syntax` disclosure must open by keyboard and keep the examples reachable in short viewports.

- Input: `#app_files_sidebar_search input` (role `combobox`, name `Search files by name, path, or one key:value filter`). Focus it with `page.mouse.move(400, 400)` then `input.focus()`. After a keyboard chip removal the focused remove button's tooltip can sit over the input, and `locator.click()` then fails with `subtree intercepts pointer events`.
- Chips: `.FilesSearchInputFilterChip` (label in `.MyChipLabel`, remove button named `Remove filter <raw>`). An invalid one adds `.FilesSearchInputFilterChip-invalid`, and its remove button's `aria-describedby` carries the reason. The chip row is a list named `Search filters`. Labels show the full key and the value, such as `file.path /tasks/**`. An invalid chip's reason sits in an sr-only span next to the label, so the chip's `innerText` has it on a second line. Raw tokens stay in the hover title and remove-button name.
- Suggestions: `.FilesSearchInput-popover [role=option]` grouped under `Properties`, `File details`, and `Values for <key>`; the listbox is named `Search suggestions`; the short hint and expandable `Filter syntax` section sit outside it. Key rows read like `priority number`; their hover title includes the metadata kind. A `file.path` value lists folders only after a word: `file.path:/` lists nothing, `file.path:task` lists `/tasks` and `/tasks-archive`. Click a row with `getByRole("option", { name: "/tasks", exact: true })`; a `hasText: /^\/tasks$/` filter matches nothing because the row holds more text. The pick writes `file.path:/tasks/**` (verified 2026-10-23).
- Status: `.FilesSidebarTopSection [role=status]` (sr-only) reads `Added filter metadata.status:open. 4 matches`, `Searching…`, or `Filter x cannot run. <reason>`.
- Results: while a search is active, the tree is replaced by a flat list, the `section` named `Search results` (`.FilesSidebarSearchResults`). Each row is a button with `data-search-row-id="<nodeId>"` and the `aria-label` `<name> in <folder>` (`/` for a root item). `.FilesSidebarSearchResults-state` shows `Searching…` while the first page loads, `No files match your search.` when it is empty, `Fix or remove the invalid filter to search.` for an invalid chip, or the server's problem (`Folder not found`, or the too-deep folder text). There is no "Search failed" state: a query that throws throws in render. `Show more` loads the next 50.
- One clause plus an optional folder: free text or one filter, and one `file.path`. A second filter becomes an invalid chip with `Search for words or one filter, not both. You can also add a folder, like file.path:/tasks/**`, and a negated chip with `Search has no NOT. …`. `file.name:x` is an invalid chip with `Type the name as plain text`. `file.path:/tasks` alone is an exact path query: it lists the `/tasks` folder itself. Search inside it with `file.path:/tasks/**` (any depth) or `file.path:/tasks/*` (direct children, words only) next to free text or one filter; a glob alone is an invalid chip. `file.content:"words"` searches contents and its rows show `.FilesSidebarSearchResults-row-snippet`.
- An open quote commits as a closed chip: `metadata.assignee:"Denys` + Enter makes the chip `metadata.assignee:"Denys"`, and a chip typed after it stays separate. `"raw-media"` as free text stays in the box and in `?q=` with its quotes, and matches the name without them.
- Type `metadata.status:open` and press `Enter` to commit a chip; the debounced `q` param follows in ~300 ms. Read the results as the `aria-label` of each `[data-search-row-id]` row, about 1 s after the commit.
- After typing a file name into sidebar search, press Escape to close suggestions **before** clicking a row. A click while the suggestion popover is open can commit a `metadata.due:` filter (`?q=…+metadata.due%3A`) and empty the results. Clear that with Control+A, Backspace in the search input (verified 2026-09-18).
- Clear every chip from the keyboard: focus the empty input, `Backspace` (focuses the last chip's remove button), `Enter`, repeat until `.FilesSearchInputFilterChip` counts 0. Escape closes suggestions and keeps text and chips. Use Clear search to clear everything.
- Space commits only the complete filters in the text, and only with the caret at the end. `metadata.priority:>high metadata.status:open` plus Space leaves `metadata.priority:>high ` in the input and makes one `metadata.status:open` chip; Enter commits the broken one as an invalid chip. With the caret in the middle, Space just types a space (`input.setSelectionRange(n, n)` before `keyboard.press("Space")`).
- Enter inside the 300 ms debounce: remove the last chip with `.FilesSearchInputFilterChip button` `.last().click()`, `focus()` the input, press Enter at once. While the input is ahead of the search or the first page loads, the status reads "Still searching. Press Enter again when the results are in" and `?nodeId=` stays. Once the list is done, Enter opens the only row, or the node an exact path names (`?nodeId=` becomes its id). A typed path with no chips opens through the path route at once. The `/tasks` folder in the dev workspace holds the fixture files (`/tasks-archive` holds one): search inside it with `file.path:/tasks/** metadata.status:open` and read the row labels. To tell `/*` from `/**` at the root, open `?q=calendar file.path:/*` (0 matches) and `?q=calendar file.path:/**` (1 match, `/tasks/2026-08-21-calendar-sync-duplicates.md`); this also proves the deployment runs the server's `childrenOnly` scope (verified 2026-10-23).
- IME guard: a key pressed while a composition is active commits nothing. Drive it over CDP through the harness global `getCDPSession({ page })` (never `page.context().newCDPSession`, see known-hazards): `Input.imeSetComposition({ text: "こん", selectionStart: 2, selectionEnd: 2 })` shows the composing text in the input, then a keyCode-229 key (`Input.dispatchKeyEvent({ type: "keyDown", key: "Process", code: "Space", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 })` plus its `keyUp`) for Space and for Enter leaves 0 chips and the text unchanged. Chrome has no `Input.imeCommitComposition`; `Input.insertText` ends a composition. Positive control: End + Space outside the composition commits the chip (verified 2026-09-05).
- Page-context doors for a positive control or a second identity, with `m = await import("/src/lib/app-convex-client.ts")` and `q = await import("/shared/files-search-query.ts")`: `m.app_convex.action(m.app_convex_api.files_nodes.search_saved_metadata, { membershipId, plan: q.files_search_query_to_plans(q.files_search_query_parse("metadata.status:open").filters[0])[0], folderPath: "/tasks", numItems: 50, cursor: null })` (`_yay.page` rows `{ kind, nodeId, path, contentType, locked }`; a filter with two plans is two calls; follow `_yay.cursor` until `isDone`), `files_metadata.list_search_fields({ membershipId, prefix: "metadata.", paginationOpts: { numItems: 50, cursor: null } })`, `files_metadata.get_search_field({ membershipId, fieldPath: "metadata.done" })`, and `files_metadata.list_search_values({ membershipId, fieldPath: "metadata.assignee", prefix: "", paginationOpts: { numItems: 50, cursor: null } })`. The three suggestion doors read the metadata catalog; follow `continueCursor` until `isDone` to page. A new key or value shows only after the catalog compactor runs (about 5 to 15 seconds), so poll before you call a missing row a bug.
- Suggestion paging: key and value lists end with `Show more keys` / `Show more values` while the server has more. While a newer prefix loads, the old rows stay disabled. With no old rows, the group shows no rows until the page arrives; there is no loading row. A word that starts no key (`zzz`, also `metadata.zzz` before its colon) lists every key, so a pick adds a filter after the words; `No keys start with <text>` shows only while a file field also matches (`pa` next to `file.path`). A value prefix with no match says `No saved values start with <text>`; values match in exact case. A failed read shows `Could not load suggestions.` and a `Retry` option; the typed text stays. Keyboard check: ArrowUp from the input reaches `Show more keys`, Enter loads the next page and focus stays in the input (verified 2026-10-10).
- Paging fixture without new files: `files_metadata.set_entries` on an existing file with 55 metadata keys (`qa-k01: v1` …) gives two key pages, and `metadataYaml: ""` restores a file that had none. Metadata takes no lists (`Metadata key "x" must have a text, number, or true/false value`), so more than 50 values of one key need 51 files or a frontmatter list. A new key reached the doors within about 16 s in a live check.
- Metadata fixture without the Properties modal: `files_metadata.set_entries({ membershipId, fileNodeId, metadataYaml: "status: open\n" })` from page context, the same door the modal calls.
- Working-tree proof: put `return Result({ _yay: { page: [], cursor: null, isDone: true } });` at the top of the `search_saved_metadata` handler, poll the page-context door until it answers 0 (the Convex watcher pushes in ~10 s; run it only while every uncommitted change in `git status` is yours), check that `metadata.status:open` shows `No files match your search.` while free text still matches, remove the line, and poll until the door answers again. Read `git status --short` after.
- Restricted-folder check needs a second identity (`second-user-fixtures.md`). The owner creates `tasks/public-task.md` and `private/secret-task.md` with the same `status` key, restricts `private`, and sees both files and both values. The member must see only the public file in the tree and in `search_saved`, and must not open the secret file. Only the owner gets key and value suggestions. A member or a guest sees the keys their typed text names (`stat` gives `frontmatter.stat` and `metadata.stat`), `*`, `true` and `false` as values, and the row `Type a field name, like metadata.status, then a value.`; the browser sends no `list_search_*` request for them (`file-metadata` skill, "Suggestions"). In Columns they type a field name in "Search columns" and tick it. Search results and opening a file stay permission-checked.
- Guest search limits (verified 2026-11-20). Fixture: the `qa-data` catalog row "Guest search". Make the seeded member a guest for the check: as the owner, `access_control.create_role({ organizationId, name, description, permissions: ["workspace.mcp.use"] })`, then `access_control.set_user_role({ organizationId, workspaceId: <the organization's default workspace>, userId, role: roleId })`. The role on the default workspace is the organization role, so it applies in every workspace. In the member's scratch browser, `access_control.get_current_user_workspace_permission({ membershipId, permission: "content.read" })` must answer `false`. Then, as the guest:
  - Words or a filter with no folder (`?q=kept`, `?q=metadata.qa-guest-search:shared`, also `:*`): no rows, and `.FilesSidebarSearchResults-state` reads `Guests can search names only inside a folder shared with them. …` or `Guests can search custom fields only inside a folder shared with them. …`. The sr-only status still reads `0 matches`.
  - The same search plus `file.path:/u34-dst-a/u34a/sub/**`: one row, `kept.md in /u34-dst-a/u34a/sub`.
  - `metadata.x:sha*` plus a folder is an invalid chip for everyone (`A folder works with words, exact values and any value. …`), so a guest cannot run a prefix or range search anywhere in the box.
  - Bash `meta search` (verified 2026-11-20): the agent's Bash runs only inside a paid chat, so call the deployed `bash:run` internal action from the CLI instead, with the member's `userId`, `membershipId`, `membershipLifetime` (from `organizations_membership_lifetimes`), one of their existing threads in the workspace, a new `toolCallId` per call, and `wakeAgent`, `output` and `run` set to `null`. Write the command with single quotes around `--where`, and escape them as `\'` inside the JSON5 string. Run each command as `member` first, so a refusal later means the guest role and not empty data. Custom-field `prefix` and `range` read the open area only, so point them at open files (`/qa-flats`: `frontmatter.status` prefix `sa` gives 5 rows, `frontmatter.rentWarm` 700 to 899 gives 4). As the guest, `prefix` and `range` at the root and with `--path u34-dst-a/u34a/sub` exit 1 with `meta search: Permission denied: prefix and range read the whole workspace, …`; `eq` at the root exits 1 with `Pass --path <a folder shared with you>.`; `eq` with that `--path` lists `kept.md`.
  - Restore after: `set_user_role` with `role: "member"`, read the role back, then `delete_role({ roleId })`. A `delete_role` right after `set_user_role` can print nothing and leave the role (probably the `roles_write` rate limit, not proven); read `access_control_roles` back and run it again. A custom-field result is an action answer, not a subscription: it keeps the old text after the role change until the search runs again (reload). Scope the accessibility screen to `.FilesSidebarTopSection`; on the whole sidebar it ran past the 5 s limit.

### Global Search Palette

- Open the header button named `Search files (Ctrl+Shift+F)` with focus + Enter, or use `Control+Shift+F`. The dialog is `.FilesSearchPalette`, named `Search files`.
- Use separate words in a content-search test marker. A string of at least 20 lowercase letters or digits is treated as a node ID. To search that exact string as content, use `file.content:<marker>`.
- The shared suggestion popover has `MyFloatingSurface`. Check alternative base colors and a scrollbar flush with the inner right border in both searches. With `inspectElement`, pass `computedStyles: [{ name: "surface", properties: ["backgroundImage", "borderColor", "padding"] }]`; plain property strings give empty style results. Option rows are not included in the quick accessibility screen's control count, so check their labels, keyboard focus, and target size separately.
- After `Control+K`, wait for a field option or the sidebar input's `aria-expanded="true"` before typing. The shortcut focuses and selects the input on the next animation frame; typing sooner can race that selection.
- The combobox is named `Search files by name, contents, or one key:value filter`. Fields appear as soon as the modal opens. Both searches use the same menu rules: Escape dismisses it without changing text or chips; typing and Space keep it closed; `Control+Space` and Add search filter reopen it. Check that Ctrl+Space keeps the text and caret position, including inside a word. Choosing a field after ordinary text appends a filter; choosing its value commits a chip and closes the menu.
- Fill `file.path:/tasks/** metadata.status:open`, then Enter. Check two chips above the input and matching paths in the one list, `Matches`. Then clear the search and type a plain word with no folder: check the `Names` and `Contents` lists and the snippets. Contents do not work with a folder: with a `file.path` chip, `Contents` shows `Contents search does not work inside a folder. Remove the folder to search contents.`
- Results are buttons in the list named `Search results`. Read `.FilesSearchPaletteGroup-item-path` and `.FilesSearchPaletteGroup-item-snippet`. After dismissing suggestions, ArrowDown from the input focuses the first result; ArrowUp there returns to the input with suggestions still closed. Enter opens a row and preserves the sidebar's `q`.
- “Use filters in sidebar” applies only chips. Test with another sidebar query already present. Verify the mounted sidebar updates its chips, count, and URL. Back/forward must restore the query.
- Escape closes filter suggestions before the modal. A second Escape closes the modal and resets its query. The leave animation takes about 500ms. Repeat the menu checks in the sidebar through `Control+K`; returning from chips keeps dismissal, while entering from outside search shows fields again. Ctrl+Space during IME composition must do nothing.
- Both lists read `files_nodes.search_saved({ membershipId, clause, folderPath?, paginationOpts })`. Names send `{ kind: "name", text }` with the folder; contents send `{ kind: "content", text }` with no folder. A `content` clause with a folder gets an empty page. Rows are saved, active nodes the caller may read; a content row adds `textChunk` and `lineStart`.
- Check narrow width and short height: chips scroll vertically after 96px (less in a short viewport), the input stays visible, and results scroll inside the modal. At 390 × 320 with 12 chips, the chip area is 64px and a result row remains visible.

### Rich Text Image And Video Embeds

Selectors and a proven flow for the media embeds in the rich text editor (verified 2026-08-08).

- Every embed's node view root is `span.FileEditorRichTextMedia` inside `.FileEditorRichText-editor-content`. The media element is its `img` or `video` child; while there is nothing to show, a state class sits on the root (`FileEditorRichTextMedia-state-uploading|processing|failed|missing|broken`) and `.FileEditorRichTextMedia-placeholder` holds text like `Processing…: <alt>` or `File not available: <alt>`.
- The `Uploading…`/`Processing…` placeholders are collaborator-only since 2026-08-08: the tab that pasted keeps the file in memory and shows it immediately as a dimmed blob preview (`-local-preview` class, `img[src^="blob:"]`), then swaps to the signed url (`-has-media` class, `src^="http"`). Assert upload placeholders in a second tab, not in the uploader's own tab. A failed PUT in the uploader tab keeps the embed as `Upload failed` with `-retryable` on the root and a visible `.FileEditorRichTextMedia-retry` button that re-runs the upload; simulate the failure by aborting `PUT` requests whose url contains `X-Amz-` via `page.route`.
- A document embeds a workspace file as `![alt](bonobo-file://<fileNodeId>)` or `<video src="bonobo-file://<fileNodeId>"></video>`. The node view resolves that to a 15-minute signed R2 url, so assert on `img.naturalWidth > 0` / `video.readyState >= 1`, never on the url string.
- Build the whole fixture set without any editor typing: upload the media files with `setInputFiles` on the sidebar's hidden input (see known-hazards), read their node ids from the folder-explorer overlay links (`a[aria-label="Open <name>"]`, the `href` carries `nodeId`), write a `.md` referencing those ids, and upload it too — markdown uploads become normal editable documents server-side.
- To prove the reactive swap: `create_upload_node` from page context gives `{ nodeId, url, headers }`; reference the node in an uploaded doc (shows `Processing…`), then `fetch(url, { method: "PUT", headers, body })` with bytes whose length matches the declared `size`. The open document swaps the placeholder to the rendered image without a reload when the R2 event lands (~8s in dev).
- Novel's `ImageResizer` never attaches to these embeds (it expects the selected node's DOM to be the `img` itself, not a wrapper span). The embeds own their controls instead (since 2026-08-08): clicking one selects it (`ProseMirror-selectednode` on the span) and, while real media is showing, a corner `.FileEditorRichTextMedia-resize-handle` (pointer drag commits `width`, double-click resets to natural size) and a `.FileEditorRichTextMedia-controls` button row appear — `Align: left|center|right` (cycles on click), `Caption`, and on images `Alt`. The caption/alt buttons open `.FileEditorRichTextMedia-caption-input`/`-alt-input` (Enter commits, Escape cancels, blur commits); a committed caption renders in `.FileEditorRichTextMedia-caption` under the media and rides in the node's `title` attr. A sized/aligned/captioned image serializes to markdown as a raw `<img src alt title width align>` tag instead of `![...]`; the video form is `<video src title width align>`. Commits re-select the node, so the controls stay up after each one.
- Keyboard paths on a selected embed (since 2026-08-09): `Alt+ArrowLeft/Right` nudges width ±64px (clamped 80–4096, starts from the rendered size when no width is stored), `Alt+Shift+A` cycles alignment, `Alt+Enter` opens the alt editor (images), `Alt+Shift+Enter` opens the caption editor (images and videos). Drive them with `page.keyboard.press("Alt+ArrowLeft")` etc. after clicking the media.
- An abandoned upload placeholder no longer lingers forever (since 2026-08-09): a src-less `Uploading…` embed with no local registry entry (collaborator view, or the uploader's tab after a reload) flips to a non-retryable `Upload failed` after 2 minutes. Repro: abort the PUT via `page.route`, reload the tab, wait ~2min.
- The Markdown view shows the server-materialized markdown, which lags rich-text edits by up to ~30s. An attribute missing right after a commit is usually this lag, not a serialization bug — poll the Markdown view for the expected substring instead of reading it once, or read the live node attrs via `el.pmViewDesc.node.attrs` in the Rich view.
- Paste and drop uploads can be driven synthetically: build a real `DataTransfer`, `dt.items.add(new File([bytes], "name.png", { type: "image/png" }))`, then dispatch `new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })` (or `new DragEvent("drop", { dataTransfer: dt, ... })` with `clientX/clientY` over the editor) on `.FileEditorRichText-editor-content`. This is the exception to the no-`dispatchEvent` rule: it exercises the app's own `editorProps.handlePaste`/`handleDrop`, the same code a real gesture reaches. `dispatchEvent` returns synchronously after the handler ran, so counting `.FileEditorRichTextMedia-state-uploading` in the same `evaluate` proves the placeholder is inserted before any network I/O.
- Uploads land in an `assets` folder created next to the document (fall back to the document's folder); clipboard pastes are named `pasted-image-YYYYMMDD-HHMMSS.png`, dropped/picked files keep their name with ` 2`, ` 3`... suffixes on collision. Assert final names from the `assets` folder's rows (`files_tree.list_tree_children` with `parentId` set to the folder id, `kind: "file"`, `restricted: false`, once for each `stream: "normal"` and `stream: "cohort"`), not the toast.
- The image node is **inline** (`isInline: true`), so a shape dump that maps only `doc.content.content` never lists it — a dropped image "disappears" into its paragraph. Find media nodes with `doc.descendants((n) => ...)` instead. A drop lands at the pointer (`posAtCoords`), not at the caret; prove placement by parking the caret with `Ctrl+Home` and dropping onto a specific paragraph, then resolving the found node's parent (verified 2026-08-09).
- The signed-url grant is per membership: `r2.create_signed_download_url` with the caller's own valid membership plus a file node from another workspace answers `_nay "Not found"`, and an invited member's browser renders the embed from the R2 origin with no extra step (verified 2026-08-09 with the `second-user-fixtures.md` flow).
- `list_tree_children` pages one kind of live child of one folder: `{ membershipId, parentId, kind, restricted, stream, paginationOpts: { numItems, cursor } }`, with `parentId` `"root"` or a folder id, `kind` `"folder"` or `"file"`, `stream` `"normal"` or `"cohort"`, and `numItems` capped at 200. It returns `{ page, isDone, continueCursor }`. Read both streams and both `restricted` values. The restricted stream shows unreadable children as locked rows. Follow each cursor until `isDone`; a page can be empty. To read many folders, use "Walk The Files Tree From Page Context" in `snippets.md`. A node has `kind`, not `type`; use `kind`, `lowercaseExtension`, or `contentType`.
- **Tree rows are saved nodes only; drafts are not in them.** Read drafts from the Pending tab door `files_pending_list.list_files_pending_updates({ membershipId, listKey: "all", paginationOpts })`, whose rows carry `target: { kind, id }` (see `file-node-view.md`, "Reading the pending rows from the page"), or ask the agent for `ls`/`find`. `target.kind` tells you which read door to use: `"saved"` is a real `files_nodes` row, `"private"` is a `files_pending_nodes` row that only the proposal's owner can see. Passing a private id to `files_nodes_content.get_non_collaborative_file_content` fails the validator with `Found ID ... from table files_pending_nodes, which does not match ... v.id("files_nodes")`. Read a private one with `files_fetch_private_file_pending_text({ membershipId, target })` from `/src/lib/files.ts` instead. An agent `cp`/`touch`/`>` into a new path always produces a private item, so a listing right after an agent write mixes both kinds. Verified 2026-09-15.
- `files_tree.get_file_node_for_membership` takes **`fileNodeId`**, not `nodeId`. It returns public node fields plus `canWrite`, so read `assetId`, `collaborationEnabled`, `textKind`, and `readOnly` directly. The internal decision id is omitted. The new field shape is a source contract pending native QA.
- To decode a pending branch by hand in page context, the two helpers live in different modules: `files_yjs_doc_create_from_array_buffer_update` is in `/shared/files-yjs.ts` and `files_yjs_doc_get_text` is in `/shared/files-tiptap.ts`. Pair either with `files_fetch_file_pending_update_yjs_state({ membershipId, target, stateId })` from `/src/lib/files.ts` to read the base, staged or unstaged text of a saved-target proposal. Verified 2026-09-15.
- A copy is **not** byte-identical to its source for a `rich_text` file. The copy runs the text through a headless Tiptap editor to drop comment marks, and that markdown round-trip removes a single trailing newline (`"a\nb\n"` becomes `"a\nb"`; a trailing blank line, `"a\n\nb\n\n"`, survives) and writes a fresh asset. A file written straight through `replace_file_content` keeps whatever bytes you passed, so a fixture built that way and then copied shows a one-byte diff that is the serializer, not the transfer. Compare content after the same round-trip, or assert without the trailing newline. Verified 2026-09-15.
- **`create_text_node` and `create_folder_node` take `path` relative to `parentId`.** `create_text_node({ parentId: <the /u39 folder>, path: "/u39/target.md" })` silently makes `/u39/u39/target.md`. The failure shows up much later and looks like something else: the agent's Bash then answers `ls: No such file or directory` for the path you think you created, and a `>` write there creates a _new private draft_ (`Added` row, `target.kind: "private"`) instead of a content proposal on your file. Pass the leaf name (`path: "target.md"`) when `parentId` is a folder; pass the full path only with `parentId: "root"`. Verified 2026-09-15.
- To sign a URL without opening a document, query `r2.get_media_by_reference({ membershipId, src })` first. When it returns non-null `media`, call `files_media_get_signed_url({ membershipId, media })` from `/src/lib/files-media-src.ts`. Saved media caches by membership, file, and asset; private media always signs its exact review version again. Agent output uses normal Files preview and download doors.
- Stable private links: create an image draft through Agent `execute_code` and a Markdown draft that embeds `bonobo-file://private/<image pendingNodeId>`. Open the document with `pendingNodeId`, not `nodeId`. Require `.FileEditorRichTextMedia img` to have a positive `naturalWidth`. In Pending, expand the image and save only that image. The document must keep rendering, and `get_media_by_reference` must now return a saved target. Accept the document, reload, and read its saved text with `files_fetch_file_yjs_state_and_text`; `text` is a Result, so check `_nay` before reading `_yay`. Require the original private reference, not a signed URL or rewritten ID. A second account must get null using either its own membership or the first account's membership. The team-owner-before-Save and team-reader-after-Save cases also have focused backend tests.
- Slash-menu drive (current, verified 2026-08-08 — supersedes the historical `rich-text-slash-command-keyboard.md`): type `/image` into the editor, wait for `.FileEditorRichTextToolsSlashCommand-item`, ArrowDown until `[aria-selected="true"]`'s `-item-title` matches, then Enter. Start each drive from a fresh paragraph (press Enter first): a refused URL prompt leaves the `/query` text in the doc, and typing another `/` right after it does not reopen the menu.
- `Image`/`Video` open a real file chooser from the hidden inputs — intercept with `state.page.waitForEvent("filechooser")` started before the Enter, then `chooser.setFiles("C:/absolute/path")`. Works under a Windows relay.
- `Embed file` opens `.FileEditorRichTextMediaEmbedPicker` (a `MySearchSelect` anchored to the caret): type to filter by path, Enter inserts the highlighted row's `bonobo-file://` reference, Escape closes and refocuses the editor. Rows are `-item-name` / `-item-path` spans.
- `Image from URL` / `Video from URL` use `window.prompt` — stub it in `evaluate` (`window.prompt = () => url`) before triggering the item; a non-http(s) answer must produce the alert (stub `window.alert` to capture) and insert nothing.

### File Properties Modal

One dialog holding the file's facts, its Read-only flag, and the flat key-value map edited as YAML.
The native subset is recorded under "File And Folder Read-only" above; untested cases remain
requirements. Spec: `.agents/skills/file-metadata/SKILL.md` and
`.agents/skills/files-read-only/SKILL.md`. It replaced both the sidebar `Metadata` tab and the old
`Read-only settings` modal, so a recipe that clicks either of those is out of date.

- Two ways in: right-click a sidebar row (or click its ⋮ button, `getByRole("button", { name: "More actions for <name>" })`)
  and pick `Properties`, or open the current crumb menu in the breadcrumb and pick `Properties`.
- When the folder browser shows the same node, its row repeats the sidebar's action button name.
  Scope the sidebar button to `getByRole("tree", { name: "Files", exact: true })` before opening its menu.
- The sidebar and the file view each own a Properties dialog. Both unmount while closed
  (`unmountOnHide`), so only the open one is in the DOM. `[data-files-properties-modal][data-open="true"]`
  still works as a scope.
- The dialog holds four sections, reachable by their region names: `General` (read-only Monaco facts),
  `Protection` (the Read-only flag), `Collaboration` (the collaborative-editing checkbox), and
  `Metadata` (the YAML editor). A folder gets General, Protection, and Metadata.
  `Collaboration` renders only for an editable text file, so an image also shows three sections
  and no empty strip.
- Its two Monaco editors (the read-only facts block named `Properties` and `Metadata YAML`) show
  their whole right-click menu, even past the dialog edge. Check it with the "Right-click menu"
  recipe under "API Keys Route" in `app-map.md`, with the dialog scope
  `[data-files-properties-modal][data-open="true"]`. The footer `Close` button may ignore
  `locator.click()`; focus it and press Enter (seen 2026-10-22).
- The `Collaboration` checkbox is a `MyCheckboxButton` with a covered 1px input:
  click its label, `.FilesPropertiesModalCollaboration-checkbox`.
  Turning it ON writes at once. Turning it OFF opens a confirm dialog
  (`getByRole("dialog", { name: "Turn collaboration off?" })`) with `Cancel` and
  `getByRole("button", { name: "Turn collaboration off" })`. Nothing is written until that button is
  clicked. Focus starts on Cancel and returns to the checkbox when the dialog closes. The tick keeps its old
  state until the write lands, so do not read "still checked" as a missed click. The confirm's
  `locator.click()` can also land nowhere: on 2026-09-05 the description stayed unchanged and no
  toast appeared after it, while `confirm.focus()` + `keyboard.press("Enter")` toggled both
  directions every time. Use the keyboard for the confirm button. The description text is the same
  in every state, so read the state from the checkbox (`isChecked()`) after the write lands.
- The Read-only box has a `?` help button centered on its right side, `About Read-only`. Hover, focus,
  or a click opens its tooltip. A click does not toggle the checkbox. The tooltip stays in the DOM
  while hidden; read it through the button's `aria-describedby` id. It holds the disabled reason
  ("You need Can edit permission to change this.") and the plugin note.
- The Collaborative editing box has no help button. While it is blocked, hovering the box shows the
  reason ("Turn off Read-only to change this." or "You need Can edit permission to change this.").
  The box lists that tooltip in its `aria-describedby`. Verified 2026-10-31.
- While another agent edits many files, hot reload can leave the page busy or on the "Something went
  wrong" screen (`AppTenantProvider.useContext` from the header). Locator clicks then hang in
  "performing click action". Reload, poll until the tree has rows, and use `el.click()` through
  `evaluate` for menu items and the footer `Save` (seen 2026-10-31).
- Read-only checkbox verified natively 2026-10-29: scope to `.FilesPropertiesModalReadOnly`.
  The single checkbox is `Read-only`; click its visible label and footer `Save`.
  `files_nodes.read_only_get({ membershipId, nodeId })` returns `readOnly` and `canEdit`.
  Both flag directions need Can edit. Saving metadata plus enabling the flag saves metadata first;
  explicitly clearing a late flag clears it before saving a kept metadata draft. A later failure
  keeps the remaining draft and reports that only part was saved.
  Escape did not close the dialog after the checkbox click (2026-10-31); use the footer `Close`.
  `Save` keeps the dialog open. After `Save`, Escape closed it (2026-11-01). Two buttons are named
  `Close` (footer and icon), so `getByRole("button", { name: "Close", exact: true })` is ambiguous.
- Both folder bulk buttons verified natively 2026-10-29 on two descendants: choose
  `Make contents Read-only` or
  `Clear Read-only from contents`, then `Start` in its confirm dialog. No folder default is saved.
  The folder's own checkbox is separate. The dialog says items you cannot edit are skipped, items
  added later are not changed, and there is no Undo. Clearing also clears flags set one by one. Poll the Activity by its new run id or start time, then read reached children.
  Do not restore the fixture by changing only the parent flag; each child keeps its own flag.
- Recovery source contract (only the flag-change subset above is verified): after a late flag or
  permission refusal, verify
  `Unsaved text (N)` in Files. It keeps exact text in this tab after route close or file access loss.
  After workspace access ends, the denied-workspace screen keeps the same entry. Each name read
  uses the copy's original membership; unavailable files have generic names.
  Copy and Download need no write access. Discard asks again. Reload/close loses it and warns;
  signing out clears it. It never writes the text back automatically.
- Move to Trash and restore jobs (verified 2026-09-25). Call `archive_nodes` / `unarchive_nodes` through the
  page-context `app_convex` client, or use the Move to Trash dialog and the separate Trash list's `Restore`.
  Open that list with the top `More options` → `Open Trash`. With several live rows selected, the row menu's
  plain `Move to Trash` item moves the whole selection to Trash (`Move N items to Trash?`). On 2026-09-29 locator clicks
  on the row `More actions for <name>` button, its items, and the top `More options` button hung or did
  not land. That old tree-menu workaround no longer applies to Restore. Use the Trash entry menu.
  The Trash view is local state, so closing the tab resets it. A move to Trash job
  returns `{ runId, activityId, isDone, notArchivedNodeIds, refusedItems }` (a restore returns
  `{ runId, activityId }`). With one refused item the toast reads `"<name>" was not moved to Trash: <reason>`,
  with more it reads `N items were not moved to Trash. See Activity.`
  The Activity card shows a bar and `Moving 12 of 46 items to Trash…` while it runs, then one line:
  `Moved 46 items to Trash.`, or `Moved 45 of 46 items to Trash.` when Trash refused named items. A
  refusal alone in the old normal Trash path still reads `Completed`. New forced delete runs read
  `Partly completed` and page refused items and retained folders through `files_archive_runs.list_outcomes`.
  Hidden results say `Permission denied` without a path. No app force action is added. This new outcome
  contract needs native QA. The button is `View progress` while it runs and `Open` after.
  A delete sent with an API key (`/api/v1/files/delete`) shows the same card and dialog for the key's
  person, also when the job ended inside the request (checked 2026-11-13).
  The job dialog lists the trashed full paths in the read-only `textbox` `Items moved to Trash` and the refused
  ones under the region `Not moved (N)`, one `textbox` per reason named `Not moved: <reason>`.
  Its heading holds the job's `[data-activity-status-icon]`. The `Open` button can sit below the visible part of the popover list:
  call `scrollIntoView` on it before the mouse click, or the click lands outside and closes the popover.
  Only forced moves to Trash and restore jobs expose Stop; normal moves to Trash retain their accepted-work behavior. To test a name clash, move a folder to Trash, create an empty folder with the same
  name, then Restore: the card says `Action needed` and `1 name conflict needs your choice.`, the bell
  count goes up by one, and `Resolve` opens a dialog with
  a group named by the path (`/seed`) holding `Keep both`, `Replace empty folder` (`Replace` for a
  file), and `Skip`, then `Continue`. Replace shows only when `files_archive_runs.get` returns
  `conflict.canReplace: true`; put an item inside the folder in the way and it disappears. Scope radio
  lookups to that group, because the Apply to remaining groups repeat the same names. With the
  Notifications popover still open, `getByRole("dialog", { name: "Restore files" }).waitFor()` timed out
  (2026-09-25); `page.locator("[role=dialog]", { hasText: "Choose how to handle this name." })` found it.
  At job end, run "Walk The Files Tree From Page Context" in `snippets.md`. It reads live nodes
  only. Read each known non-root parent id with `get_file_node_for_membership` and check it is
  live too. The old runners in `archive-job-2026-09-24` used mixed tree reads; update their query
  arguments before reuse.
  Mid-job checks (verified 2026-09-25, runners in `archive-job-followups-2026-09-25`): start the job with one
  `app_convex.mutation` call, poll `files_archive_runs.get` every 200 ms until `activity.progress.completed > 0`,
  then act in the same `page.evaluate`. A second CLI call is too slow: a move to Trash step stamps up to 30 items per
  step. In the current source use `read_only_set` with `readOnly: true` on the deepest active folder.
  This setter change is pending native QA. The old normal-job check ended the job
  `failed` with `Stopped partway: This item is read-only.`, and the locked folder and its parents stay active.
  A folder created with `create_folder_node` during the check phase or after the first apply step gets the
  job's operation. Its `path` argument is relative to `parentId`, not a full path. An agent delete
  (`rm -r` in chat) does not use this job: the Pending tab `Accept delete of <path>` moves it to Trash through
  the review run's Save cohort worker. To check search during a job, poll `files_nodes.search_saved` with
  `clause: { kind: "content", text }` for a word from one text file inside the tree. That file must go from
  present to absent once (move to Trash) or from absent to present once (restore), and never back.
- For screenshots and hit-target checks, scroll the Read-only block into view first. Tabbing to footer
  controls can leave the checkbox above the scroll area. At 512×768 the dialog scrolls and keeps its footer
  visible. The quick audit counts small checkbox inputs; inspect their clickable labels before treating
  these size warnings as accessibility failures. Escape returns focus to the Properties trigger.
  With unsaved changes, Escape inside the Metadata editor does nothing; Tab out first, then Escape
  closes the dialog (see the Monaco Escape entry in `known-hazards.md`).
- The editor is Monaco. `.fill()` can leave its model unchanged. Set the text through the editor
  handle from page context:
  `monaco.editor.getEditors().find((e) => e.getRawOptions().ariaLabel === "Metadata YAML").setValue(yaml)`.
  After opening Properties, wait for the textbox named `Metadata YAML` before reading the handle;
  the dialog can appear before Monaco mounts, so an immediate lookup can return `undefined`.
  Get `monaco` with `await import("/@id/monaco-editor")` — the bare specifier `"monaco-editor"` does not
  resolve in page context under the Vite dev server, it throws `Failed to resolve module specifier`.
  In a published build, import the exact loaded editor module instead. Its export names can change:

  ```js
  const editorUrl = performance.getEntriesByType("resource")
    .map((entry) => entry.name)
    .find((url) => /\/assets\/editor\.api-[^/]+\.js/.test(url));
  const editorModule = await import(editorUrl);
  const editorApi = Object.values(editorModule)
    .find((value) => value && typeof value.getEditors === "function");
  editorApi.getEditors()
    .find((editor) => editor.getRawOptions().ariaLabel === "Metadata YAML")
    .setValue(yaml);
  ```

  Open Properties first. If resource timing lost the module URL, install the larger timing buffer
  from the profiling skill before loading a fresh owned tab. Do not guess the asset name.
  This checks the editor model and Save. It does not prove normal keyboard typing.
- The editors in this dialog are `MyModalMonacoEditor`s. Their popups live in a top-layer box inside
  the dialog, not in `#app_monaco_hoisting_container` — see "A Monaco editor inside a dialog must be
  a `MyModalMonacoEditor`" in `known-hazards.md`. Pick an editor with `.monaco-editor[role="code"]`;
  a bare `.monaco-editor` also matches each editor's empty popup node.
- The Properties footer `Save` uses the native `disabled` property. Read that property or use
  `isEnabled()` before pressing it. The status line explains a refused metadata write.
- Saving metadata leaves Properties open. Reuse the visible dialog for the next edit, or close it
  before opening the breadcrumb menu again.
- The footer `Save` stays disabled until a section differs from its saved state, so a `setValue` with
  the same text leaves the button disabled — that is correct, not a broken run.
- The status line is one element: `role="status"` for `Metadata saved`, `role="alert"` for a
  refusal or a conflict. Read it by role, not by text position.
- A refusal to check: `owner:\n  name: nested\n` is refused in the dialog before any mutation runs,
  so the network stays quiet.
- Closing throws an unsaved draft away. The footer shows `Unsaved changes will be lost.` while a
  draft is dirty; there is no confirm step.
- Read the stored map back from Convex instead of trusting the dialog:
  `app_convex.query(app_convex_api.files_metadata.get_entries, { membershipId, fileNodeId })` from
  page context returns the entries in stored order.
- Properties work on uploads and folders. Folder Metadata uses the same save and lock states;
  Collaboration stays file-only. Save a folder label, search it in the sidebar and global palette,
  then rename/move/move to Trash/restore the folder and read back its current metadata and search path.
- Agent side: ask the chat agent to run `meta get <path>` and to call `set_file_metadata`. The tool
  takes bare keys (`status`), and the model tends to paste the bash mount path — both are covered by
  the tool description now, but a run that fails with `Not found` is usually the path, not permissions.

### Non-collaborative editors

All three
views — Rich (`FileEditorRichTextNonCollab`), Markdown (`FileEditorPlainText`) and Diff
(`FileEditorDiffNonCollab`, now folded into `file-editor-diff.tsx`) — save the whole text through
`replace_file_content`. There is no Yjs document, so nothing syncs between tabs. Each tab keeps
its own text, and the last save to commit wins. Saves carry no base-asset token. One exception:
when the member has an agent proposal on the file, the Diff view reviews that proposal in
`FileEditorDiff` (root `.FileEditorDiff`) and Save calls `save_file_pending_update`; see "Diff view
with a pending proposal" in `file-node-view.md`.

Drive the editors through the dev QA hook instead of typing into Monaco. `window.__qa.monaco()`
returns `{ plainText }` in the Markdown view and `{ diffOriginal, diffModified }` in the Diff view.
`model.setValue(...)` fires the same change event as typing, so the dirty debounce runs normally.
The Rich view has no Monaco: click `.FileEditorRichTextNonCollab-editor-content`, press `Control+End`, then
`keyboard.type(...)`.

Watch the button you assert on. `[aria-label="Rich text editor actions"] button` picks Undo, not
Save. Scope it: `locator('[aria-label="Rich text editor actions"] button', { hasText: "Save" })`,
`.FileEditorPlainTextToolbarActions-button` with `hasText: "Save"`, or
`.FileEditorDiffNonCollabToolbarActions-button`. A second `Save` button lives in an always-mounted
modal footer, so an unscoped `getByRole("button", { name: "Save" })` can match the wrong one.

**"Save is disabled" does not mean "the save finished".** `isSaveDisabled` is `isSaving || dirty
state !== "dirty"`, so the button disables on the click itself, before the server answers (measured
2026-09-04: disabled ~0.5 s after the click, `replace_file_content` answered ~1.8 s). A runner that
waits for `disabled` and then switches view unmounts the editor while the save is still in flight —
and gets the `Your unsaved changes to this file were discarded.` toast even though that save lands.
For a clean-state check, wait for the recorder's `replace_file_content` result (install the
page-side recorder from `snippets.md`, "Watch Convex Mutations On The Wire", patching `action` too),
then switch. Verified 2026-09-04: with the result awaited, Markdown → Diff → Rich shows no toast.

Fixture typing in the Rich view: `Control+a` then `keyboard.type(...)` replaced only the block under
the caret in this session, not the whole document, so word-count fixtures came out as 20/11/13
words instead of 12/3/5. That is fine for a "clearly different counts" check; to control the whole
text, set it in the Markdown view (`window.__qa.monaco().plainText.getModel().setValue(...)`) and Save.

**Two-tab last write wins.** Open the same file in two tabs before either saves. Type different
text in each. Save A and await its action result, then save B. Both succeed with `_yay: null` and
no stale-save toast. Reload and read the committed text: B wins. Use `Open file snapshots` and inspect both
saved texts. Repeat with plain text and Markdown, including the Markdown and Diff views.

**Comment from older text.** Only the Rich view can add a comment, and only while it is clean —
the button carries `title="Save your changes before adding a comment."` while it is not. Load B,
then save different text in A. In B, select text, use `getByRole("button", { name: "Add comment" })`,
fill `getByRole("form", { name: "New document comment" })`, and submit. B saves its older text plus the comment mark
in one call. It does not re-read or merge A's text. Reload and reopen the comment to verify it
persisted; A's text remains in File Snapshots.

**Restore from an older tab.** Load B, save different text in A, then restore an older version
from B's File Snapshots dialog. The restore succeeds and its text is committed. The replaced text stays
in File Snapshots. Collaboration must remain off until the restore commits.

**Typed while the comment save was waiting.** The real save is too fast to type into, so slow it
down from page context. Vite serves the app modules, so the live Convex client is reachable:

```js
await state.tab1.evaluate(async () => {
	const m = await import("/src/lib/app-convex-client.ts");
	const orig = m.app_convex.action.bind(m.app_convex);
	m.app_convex.action = async (ref, args) => {
		await new Promise((r) => setTimeout(r, 6000));
		return orig(ref, args);
	};
});
```

Submit the comment, then type into `.FileEditorRichTextNonCollab-editor-content` during the wait.
The save commits the text it captured, and the later typing stays dirty for the next Save. The same patch proves the plain editor keeps
Save armed for text typed while a save was in flight. Match the delay on the args (`typeof
args.text === "string" && args.nodeId && args.membershipId`), not on the function reference — the generated `api`
builds a new proxy on every access, so `ref === api.files_nodes_content.replace_file_content` is
never true. Expected readings: Save `disabled: true` while the save
waits; typing during the wait flips `aria-busy` to `"true"` for the dirty debounce; once the delayed
call resolves, Save is `disabled: false` and `aria-busy="false"`; the second Save sends the longer
text without a base-asset token; a reload shows both edits.

Recorder tip: also record `query` calls that carry `nodeId`. A comment commit makes one
`replace_file_content` call with `_yay: null`, with no content re-read or retry. Restore still
re-reads the committed text to refresh the editor.

**Unsaved-text warning.** Every non-collaborative editor warns when it goes away with text it never
saved: switch view, reload, or close the file. The toast is `Your unsaved changes to this file were
discarded.` with a `Copy text` action. After a clean save there is no toast.

Assert the clipboard through a `writeText` spy, not through `navigator.clipboard.readText()` alone:
the read worked in one session and answered empty in another (see `known-hazards.md`), so an empty
read is inconclusive. When it does answer, it hands back CRLF line endings, so compare with
`includes(sentence)`, not with equality. The toast's `Copy text` button clicks fine with a plain
`locator("[data-sonner-toast] button", { hasText: "Copy text" }).first().click()`; with several
warning toasts stacked, `first()` was the newest one. The spy:

```js
await state.tab1.evaluate(() => {
	window.__clipSpy = [];
	const orig = navigator.clipboard.writeText.bind(navigator.clipboard);
	navigator.clipboard.writeText = (t) => (window.__clipSpy.push(t), orig(t));
});
```

**Snapshot restore.** The list button is the timestamp (`55m ago`); clicking it opens a second
dialog, `.FileEditorSnapshotsModalPreviewModal`, whose `Confirm` performs the restore. Scope every
follow-up click to that preview modal — the list dialog stays mounted underneath and intercepts
clicks. On reopening, `useStableQuery` can briefly show the previous list. After opening, query
`files_nodes.get_file_snapshots_list({ membershipId, nodeId, showArchived: false })` through the
app client, then wait until `.FileEditorSnapshotsModalListItem:visible` has that result's
`snapshots.length` items. Do this while no new saves are running. Versions saved seconds apart all
read `Just now`, newest first, so pick by index (`nth(i)`) only after that wait. Always prove which
version you opened from the preview's diff block: it is `diffWordsWithSpace(current, snapshot)`, so the snapshot text is every
`.FileEditorSnapshotsModalPreviewModalDiffBlock-word` without the
`.FileEditorSnapshotsModalPreviewModalDiffBlock-removed` class, joined. Compare this text with the
expected snapshot before clicking `Confirm`. After `Confirm`
the Rich view must refresh with no further interaction: the word badge
(`.FileEditorRichTextNonCollabToolbarActions-word-count-badge`), the `span.lb-tiptap-thread-mark`
elements, and the anchored-comments Convex subscription all follow the restored document. Poll the
badge from the click without touching the page; on 2026-09-04 it moved from the old count to the
restored one in the same poll in which the preview closed (~3.5 s, the restore action plus the
re-read), never later. Read the subscription without a click:

```js
window.__qa.convexSubscriptions().filter((s) => JSON.stringify(s.args).includes("threadIds"));
```

For a non-empty snapshot, wait for `.FileEditorSnapshotsModalPreviewModalDiffBlock-word` before
reading the preview text. The diff container can mount while its content is still loading; reading
the container alone can report an empty snapshot too early.

### Restore mode and failure checks

Use one new Markdown file in a temporary QA folder. Keep its initial version, turn collaboration
off through Properties, then save different text. Open `Open file snapshots`, preview the initial
version, and confirm. The old text must return while collaboration stays off. Read it through
`get_non_collaborative_file_content` and compare with the signed download body.

To check a thrown restore failure, temporarily throw in `restore_snapshot_r2` for only that QA
node id. Confirm in the preview and verify the error toast and enabled retry button. Remove the
temporary branch, wait for the dev watcher to deploy, and confirm again. The preview must close
and the restored text must appear. This also proves the browser reaches the working tree.
Snapshot and log reads can run before the action ends; observe again before calling it a failure.
Do not keep the temporary branch or the QA node id in committed code.

Use `convex/files_nodes_content.restore.test.ts` for the exact overlapping R2 PUT order. Browser request
interception cannot pause those server-side uploads. The tests hold each PUT and cover stale
materialization, same-counter workers, restore after an edit, and OFF/ON during materialization.

### Keep another member's draft through Restore

Use two signed-in QA members and one reused file. Create a draft through the second member's
Review editor, then navigate that member away from Review. Record the draft's full header and
state hashes, IDs, revision and expiry before the owner restores a saved version.

After Restore, compare those values before opening the second member's Review again. Opening
Review can prepare that member's draft and change its state family. Restore itself must keep the
other member's draft exact and advance only the saved file's content version. Repeat with the same
saved text to cover a Restore that changes no visible text. Then open Review and check the draft
text is still there. Discard only the draft made for this check.

### Copy, paste and answer a transfer name conflict

Build the fixture through the deployed doors, not the UI. `files_nodes:create_folder_node` joins its
`path` under `parentId`, so an absolute path creates a nested duplicate such as
`/run/run/a`. Pass a plain relative name.

A fixture that produces every conflict shape in one paste: `/<run>/a/report`, `/<run>/b/report` and
an empty `/<run>/target`. Copying both `report` folders into `target` makes the first item a free
name and the second a same-paste name claim, which has no destination document.

Drive it from the tree. For row-menu Copy, click the exact `Copy` menu item. Focusing the item and
pressing Enter does not set the menu's active item.

```js
const rowFor = (id) => page.locator(`[data-file-id="${id}"][role="treeitem"]`).first();
await rowFor(ids.aReport).click();
await rowFor(ids.bReport).click({ modifiers: ["Control"] });
await page.keyboard.press("Control+c");
await rowFor(ids.targetId).click(); // focus follows the click, and Control+V uses that row
await page.keyboard.press("Control+v");
```

Filter the tree first with `#app_files_sidebar_search input`, then press `Escape` — see the
suggestions-popover hazard. Scope the modal to `.FilesTransferRunModal`; `getByRole("dialog")`
matches the always-mounted organization switcher instead.

The modal has two buttons named `Close`. Click its footer text with
`await modal.getByText("Close", { exact: true }).click({ timeout: 4000 });`.

Dismiss search suggestions before Cut. An Escape after Cut can clear the Files clipboard.
For root Paste, focus the `Files` tree and press Control+V. Keep the page loaded between Cut and Paste.

Answer the conflicts by fieldset legend (they are `group`, not `radiogroup`):

```js
const modal = page.locator(".FilesTransferRunModal").first();
const set = modal.locator("fieldset").filter({ hasText: "Apply to remaining folder name conflicts" }).first();
await set
	.locator("label")
	.filter({ hasText: /^Keep both$/ })
	.first()
	.click();
await modal.getByRole("button", { name: "Continue" }).first().click();
```

The modal holds **two kinds** of fieldset, and they carry the same choice words. Each open conflict
has its own set whose legend is the **source path** (`/run/src/skipme.md`, labels
`Keep both | Replace | Skip`), and below them sit the two `Apply to remaining ... name conflicts`
sets. A bare `modal.getByText("Skip", { exact: true }).first()` picks an apply-to-remaining radio,
which answers nothing, so `Continue` stays disabled and the run never moves. Always filter by the
legend text of the conflict you mean:

```js
await modal
	.locator("fieldset")
	.filter({ hasText: "/run/src/skipme.md" })
	.getByText("Skip", { exact: true })
	.first()
	.click();
```

The Files clipboard lives in the page, not on the server, so **a full page load clears it**. After a
Copy, do not `goto` the destination: the Paste button is there but disabled. Walk to the destination
inside the app instead, through the folder table's `a[aria-label="Open <name>"]` link.

To make one copy fail **for real** without touching the billing plan, create the source with
`files_nodes:create_upload_node` and never send the signed PUT. The node stays unfilled, and its
copy fails with `The source file is still saving. Try again.` while its siblings copy normally.
That is the cheap way to stage a partial run and then press `Retry remaining files`.

Read the result back from the server, not from the modal text alone:
`files_transfer_status:list_items` with `{ membershipId, runId, paginationOpts }` gives each item's
`state`, `outcome`, resolved `source` and `output` paths, and `conflictKind`. List the destination
folder with `files_tree:list_tree_children` (`parentId` set to the folder id, once with
`kind: "folder"` and once with `kind: "file"`, `restricted: false`, and both saved streams).

A run that ends blocked stays reachable. Reopen it from the notifications bell (focus + Enter; the
Playwriter toolbar covers it) and click "Resolve" inside `.AppNotifications-popover`.
Pasting the same sources again is the way to check that duplicate names keep a stable order: the
counter must continue past the existing siblings, in source order.

### Reading A Reservation That Is Still "Preparing"

A private node the transfer created but has not filled yet reports `readiness: "preparing"` on
`files_pending_target.get_file_pending_target({ membershipId, target })`. Inside a draft folder,
`files_visible.list_private_folder_children({ membershipId, folderId, paginationOpts })` (the draft
folder view) reports `preparing: true` on its row. Catching one is harder than it looks.

- `cp`/`mv` in the foreground block until the run ends, so the chained commands after them always
  see finished nodes. The background form is a job: `cp -R <sources> <dest> &` prints
  `bash: started job N in shell default. ...` on stderr and returns at once. `jobs`, `wait N` and
  `kill N` drive it afterwards, and the Notifications panel shows the job with its Stop button.
- To make the agent run a job in a **named** shell, say so in the prompt: "Set the Bash tool's
  shell field to release-prep". The model then passes `shell` and the launch line names it. Do not
  ask for a 32-character name even though the tool's pattern allows 32: asked for a 32-letter name
  on 2026-09-15, the model answered that the tool rejects it and ran nothing. Any name from 9
  characters up already removes every padding space, which is enough to check the `jobs` columns.
- Even in the background the window is about one poll sample wide. Polling a folder listing
  (`files_visible.list`, since removed) every 120 ms during a 10-node `cp -R` caught one preparing
  node out of 38 samples. Chained Bash
  readers reliably miss it: they either run before any reservation exists (everything answers
  `No such file or directory`) or after the node is ready.
- `sleep` **is** available in the sandbox, so `cp -R ... <dest> & sleep 5; ls <dest>` samples a
  live run. With the old foreground-started `transfer start` verb, at t+5 s a 8-child copy listed
  3 rows, at t+6 s 4 rows, at t+7 s all 8; a job adds its queue wait before the copy starts, so
  re-measure.
- A job Stop (`kill N` or the Notifications panel) does not freeze a reservation. `db_cancel_items`
  (`convex/files_transfer.ts:369-395`) calls `files_pending_nodes_db_discard` for every item with
  a `preparation`, so stopping **deletes** the unfilled ones.
- The reliable way to get a **stable** preparing node is a write that dies mid-preparation.
  `seq 1 300000 > <path>` no longer does it — checked 2026-09-15, that write now succeeds and
  produces 588,902 bytes. `seq 1 2000000 > <path>` does, and leaves the reservation behind for as
  long as you need it. It can die two ways, and either is fine: the 1 s Convex mutation limit
  (`Uncaught Error: Function execution timed out (maximum duration: 1s)`), or a write conflict with
  another transfer running at the same time (`Documents read from or written to the
"files_pending_review_versions" table changed while this mutation was being run ... A call to
"files_nodes_content.js:finalize_transfer_file_copy" changed the document`). Discard it when you
  are done.

What the readers say about one of these is not uniform, so do not assert "the file is missing" or
"the file is binary" from a single command:

| reader                        | answer                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `ls` / `find` / `tree`        | a plain row, no marker of any kind                                                                                 |
| `stat`                        | `Size: (content size not tracked for this file)`, `Type: regular file`                                             |
| `cat` / `tail -n` / `head -n` | `content is not available from materialized chunks`                                                                |
| `head -c`                     | `No such file or directory`                                                                                        |
| `wc -c`                       | the binary/media `[ADVISORY]`, even for `text/markdown`                                                            |
| `grep`                        | silent                                                                                                             |
| `meta get`                    | `item not found`                                                                                                   |
| `edit_file`                   | `Cannot edit <path>: this draft is still preparing`                                                                |
| `cp <preparing> <dest>`       | **rc 1**, `cp: draft '<path>' is still preparing` — the clearest of them all                                       |
| review-run Accept             | `blocked`, run `failed`, `Pending changes changed during review. Review them again.` (misleading: nothing changed) |

Only the writers name the state. Use `edit_file`, or a redirect write, when you need a command
that actually tells you a target is preparing.

Two of those answers are wrong about the reason, so do not quote them to a user. `cat` on a
preparing **plain text** draft prints the binary/media advisory and claims its
`text/plain;charset=utf-8` type "is not readable as text"; the type is fine, the draft is just not
filled yet. And the Accept refusal blames a concurrent change that did not happen. `cp` and
`edit_file` are the two that name the real state.

A preparing private draft cannot be opened with `/files?nodeId=<id>` either — that id belongs to
`files_pending_nodes`, so the route falls back to the root folder view.

### Clearing Many Pending Proposals

`Discard all shown pending changes` in the sidebar is **chat-scoped** — the strip says "N pending
file changes from this chat" — so it will not clear proposals made by earlier chats or earlier
runs, and clicking it repeatedly changes nothing. For test cleanup, go through the Convex doors
instead and page until the list is empty:

```js
const rows = /* page files_pending_list.list_files_pending_updates with listKey and paginationOpts */;
for (const row of rows) {
	const door = row.target.kind === "private"
		? api.files_pending_updates.discard_file_pending_structural
		: api.files_pending_updates.discard_file_pending_update;
	await convex.mutation(door, {
		membershipId,
		target: row.target,
		pendingUpdateId: row.pendingUpdateId,
		reviewedRevision: row.revision,
	});
}
```

Discarding a private node the page is currently viewing navigates the route, which kills a running
`page.evaluate` with `Execution context was destroyed`. Park the tab on `/chat` first.

Two things make that loop wrong if you write it from memory. The list door caps its page at five
rows no matter what `numItems` says, so you must follow `continueCursor` until `isDone` — see
`known-hazards.md`. And a row has only stored fields, `{ target, pendingUpdateId, revision,
threadIds?, hasReadyContent }`: there is no `entry` and no path.

One review run clears everything in a single pass and is faster than the per-row loop. Collect
every row first, then `files_pending_update_runs.start({membershipId, requestId, kind: "discard",
expectedItemCount, items})`, `append_items` for anything past the first 100, `seal`, and poll `get`
until `step === "finished"`. The run refuses a partial selection on purpose, so it only works after
full paging.

### Public File API From The Browser

`/api/v1/files/read` and `list` take **paths**. `download-urls` is the public
file door that takes ids (`fileNodeIds`), and it needs scope `files:download` — a key without it
answers `403 Permission denied` for every id, valid or not. Always send a known-good saved node in
the same check, or a refusal proves nothing about the id you care about.

A private (agent-created) target is refused everywhere public: `read` returns 404,
`list` omits it, and `download-urls` returns
`{fileNodeId, message: "Not found"}` while a saved id in the same batch still returns its signed
URL. The public doors also serve committed state only — a saved file with a pending replacement
reads back at its saved size and body.

### Accepting A Pending Proposal From A Runner

Do not call `files_pending_updates.save_file_pending_update` to accept an agent's proposal on a
**saved** file. The agent's writer stages only the unstaged branch, and that action publishes only
what is on the staged branch. With nothing staged it returns the success shape
(`{"_yay":{"newSequence":null,"pendingUpdateRevision":<unchanged revision>,...}}`), writes nothing,
and leaves the pending row in place. There is no `_nay` to notice.

The sidebar Accept goes through a review run and names the branch explicitly, so copy that:

```js
const started = await m.app_convex.mutation(m.app_convex_api.files_pending_update_runs.start, {
	membershipId,
	requestId: crypto.randomUUID(),
	kind: "accept", // or "discard"
	expectedItemCount: rows.length,
	items: rows.map((r) => ({
		pendingUpdateId: r.entry.pendingUpdate._id,
		reviewedRevision: r.entry.pendingUpdate.revision,
		// A content proposal publishes its unstaged branch. Archives and replacements take null.
		selectedContentStateId:
			r.entry.pendingUpdate.pendingArchive || r.entry.pendingUpdate.pendingReplacement
				? null
				: (r.entry.pendingUpdate.content?.unstagedStateId ?? null),
	})),
});
const runId = started._yay.runId;
await m.app_convex.mutation(m.app_convex_api.files_pending_update_runs.seal, { membershipId, runId });
```

The run is asynchronous. Poll `files_pending_update_runs.get({membershipId, runId})` until
`run.step === "finished"`, then read per-item outcomes with
`files_pending_update_runs.list_items({membershipId, runId, paginationOpts})` — each row is
`queued | running | completed | needs_review | failed | canceled` with an optional `message`.
`start` takes at most 100 items; append the rest with `append_items({membershipId, runId, offset,
items})` before sealing.

Pending Move and pending delete use the reviewed, paged Accept run above. There is no direct
apply mutation for either.

### Reading And Restoring A Collaboration-Off File's Text

`files_nodes_content.get_non_collaborative_file_content` returns a `Result`, so the text is at
`result._yay.text`, not `result.text`. Reading `result.text` answers `undefined`. That matters more
than a wrong log line: a runner that builds the new text from the old one then writes `""` plus its
own line and silently wipes the file. Read the value back after every write.

To undo such a mistake, the file's version list is the source. `files_nodes.get_file_snapshots_list`
takes `{membershipId, nodeId, showArchived}` and takes **no** `paginationOpts` — it returns
`{snapshots: [...]}` newest first. Each snapshot's bytes come from a signed URL:

```js
const link = await m.app_convex.action(m.app_convex_api.files_nodes.create_file_snapshot_content_url, {
	membershipId,
	nodeId,
	snapshotId,
});
const text = await (await fetch(link.url)).text();
```

Then write `text` back with `files_nodes_content.replace_file_content`. There is no restore
mutation. Note the newest snapshot is taken **after** the save that created it, so the text you want
is usually the second row, not the first — check each one's `_creationTime` against the save.

### Listing And Draining Pending Rows From A Runner

`files_pending_list.list_files_pending_updates` requires `listKey` (`"all"`, `"own"` or a chat id)
and `paginationOpts`. Each row has only stored fields: `{target, pendingUpdateId, revision, threadIds?,
hasReadyContent}`. There is no path; read it with `get_file_pending_target({membershipId, target})`.

Draining every row for a clean fixture needs **more than one pass**. A folder draft that still holds
a draft is not listed at all, so it shows up only after its children are discarded. A page holds at
most 5 rows, and a page can be empty while `isDone` is false, so follow the cursor to the end. Loop
until a full walk finds nothing:

```js
for (let pass = 0; pass < 5; pass++) {
	const rows = [];
	let cursor = null;
	for (;;) {
		const page = await m.app_convex.query(m.app_convex_api.files_pending_list.list_files_pending_updates, {
			membershipId,
			listKey: "all",
			paginationOpts: { cursor, numItems: 5 },
		});
		rows.push(...page.page);
		if (page.isDone) break;
		cursor = page.continueCursor;
	}
	if (rows.length === 0) break;
	for (const r of rows) {
		await m.app_convex.mutation(m.app_convex_api.files_pending_updates.discard_file_pending_update, {
			membershipId,
			target: r.target,
			pendingUpdateId: r.pendingUpdateId,
			reviewedRevision: r.revision,
		});
	}
}
```

Each single discard of a private draft took about 5 s in a 250-row fixture. For more than a few dozen
rows, load every page in the Pending panel and use `Discard all shown pending changes` instead. One
review run took 3,781 items (verified 2026-09-24). After a folder is discarded, its drafts still show
as `restricted` rows, and the badge still counts them, until cleanup reaches them. Cleanup handled
about 16 rows per pass: 193 rows took about 12 minutes. Wait for the count to reach 0 before you build
the next fixture.

### Catching A Toast That Auto-Dismisses

`Accept all shown pending changes` fires its `toast.warning` at click time, and sonner removes the
node a few seconds later. Polling `[data-sonner-toast]` after the click therefore misses it while
the slower run-progress toasts are still on screen. Record instead: install a `MutationObserver`
over `document.body` **before** the click and collect every `[data-sonner-toast]` text it sees.

Save and Discard leave their progress dialog open when they finish. Its backdrop can block the
chat mode picker or another control behind it. The footer and icon both have the accessible name
`Close`. Scope to the named dialog and select the footer text:

```js
await state.page.getByRole("dialog", { name: "Save reviewed changes", exact: true })
	.getByText("Close", { exact: true }).click({ timeout: 4000 });
```

Use `Discard reviewed changes` for a Discard run. Read the page again after closing.

Check keyboard focus after Close in a separate call. If the action removed its button, focus
returns to the Pending panel or the file view. Cover plain-text rows, stored-file rows, file
details, and bulk actions. Busy action buttons keep focus with `aria-disabled`; readiness and
permission refusals still use `disabled`.

Pending starts with one page. Press `Load more pending changes` before counting all rows. The file
view has its own `Load more` button for the same list, so match the name exactly. A server page holds up to 5 rows, and the tab badge already counts them all. A
hidden folder draft is skipped before paging, so it uses no slot. The server reads only the list
key of the selected source (`listKey`: `"all"`, `"own"` or a chat id), so every row on a page
belongs to that source. A page is short when it is the last one, when a row's proposal just went
away, or when the page is split (`SplitRequired` from the split guard; `isDone` is still false). The
source picker reads `list_files_pending_sources` 20 chats at a time, newest change first, and its
`Load more chats` option loads the next 20. Switching to another sidebar tab and back remounts the
list on one page again. A mouse click on `Load more` can wait forever for the button to be
"stable"; focus it and press Enter. The button reads `Loading more…` while a page loads, so a loop
that presses it must wait several seconds before it decides the list is done. To
clean up a QA run, select its chat in `Pending changes source`, load every page, and check the
shown paths before using Discard all. Do not discard unrelated pending work.

### A Member's Concurrent Save Making An Owner's Proposal Stale

The full shape, proven end to end with a second identity (see `second-user-fixtures.md`):

1. The owner's agent proposes content on a **collaboration-off** file (`printf ... > <path>`).
   `replace_file_content` only works on collaboration-off files. Its Save preparation returns
   `{"_nay":{"message":"Not found"}}` when `collaborationEnabled !== false`.
2. The member calls `files_nodes_content.replace_file_content` on that same node with a new
   `requestId`. Reuse that ID only when retrying the same text. The committed text
   moves; the proposal is untouched and `contentNeedsRebase` stays `null` (an ordinary save's
   staleness is derived from the base asset, not from that flag).
3. The owner's row caption becomes `<path>, review to update`.
4. `Accept changes to <path>` toasts `This file changed. Open Review to update the proposal, or
discard it.` and writes nothing — same proposal id, revision and state ids afterwards.
5. `Accept all shown pending changes` toasts `Changes waiting for review are skipped. Open Review to
update them.`, saves the fresh rows and leaves the stale one alone.

### Source-Scoped Accept With A Hidden Row

Proves that a chat-filtered Accept cannot settle another chat's row. Verified 2026-09-23.

1. Build a saved fixture from page context: `files_nodes.create_folder_node({ membershipId, parentId:
   "root", path: "qa-x" })`, then `files_nodes_content.create_text_node({ membershipId, parentId:
   <folderId>, path: "a.md" })`. Nothing is pending yet.
2. Make two chats with `ai_chat:thread_create` (see `agent-panel.md`). Chat B runs
   `echo "edited" > qa-x/a.md` FIRST. Chat A then runs `rm -r qa-x`. The other order does not work:
   after the `rm`, the folder is gone from this user's reads, so chat B cannot write under it.
3. In `Pending changes source`, pick chat A. Only the `Deleted` row shows. Press
   `Accept delete of /qa-x` (or `Accept all shown pending changes`).
4. Expected: the `Save reviewed changes` dialog says `0 saved, 1 need review` and
   `This action also affects unselected changes. Review them together.` No toast. Both rows keep their
   id and revision, and `get_authorized_by_path` still finds the folder and the file.
5. The dialog's `Review remaining changes` link switches the source back to `All changes`. Its
   Playwright `click()` can hang at "performing click action" even though the click landed (the link
   points at the current route). Read the source combobox label and the dialog's `data-open` before
   retrying.

### Saving A Private Text Draft From The File View

Verified 2026-09-23. A text draft (`createIntent.kind === "text"`) has no Save in the
`.FileNodeViewPrivate-actions` header, only `Discard`. The `Save` in the toolbar belongs to the
editor (`.FileEditorRichTextNonCollabToolbarActions-button`), and it mounts a few seconds after the
header. It saves a draft at root in about 3 s with no toast: the URL changes from `?pendingNodeId=`
to `?nodeId=`. For a draft under a new folder (the header reads `Save also creates: /<folder>`),
the same Save opens the `Save reviewed changes` dialog instead. It saves the folders and the file in
one run (`2 saved` for one folder), and the URL then moves to `?nodeId=` too.

A folder draft's own view has `Save` and `Discard` in the header. Its Save creates only the empty
folder (`1 saved`). The drafts inside stay pending, and their row link names lose `also adds`.

Close the review dialog by focusing its footer `Close` and pressing Enter. A mouse click on it can
hang at "performing click action" while the dialog stays open.

### Added Folders Hide Behind The Drafts Inside Them

Verified 2026-09-23. In an owned Agent-mode chat, run `mkdir -p <home>/qa-x/empty/inner` and
`echo hi > <home>/qa-x/note.md`. Pending then draws two rows: `/qa-x/empty/inner` (`Added folder`)
and `/qa-x/note.md` (`Added file`). Each row has inline Accept and Discard. Only the row link's
tooltip and accessible name list the hidden folders (`/qa-x/note.md, also adds /qa-x`). The badge,
the source counts, and `files_pending_updates:get_chat_pending_updates_summary` all count 2 for
this chat. Discard `note.md`, then `inner`: `/qa-x/empty` shows as its own row (link name `…, also
adds /qa-x`). Accepting it saves both folders (`2 saved`).

When the agent chat cannot run, make the same folder drafts with the internal mutation
`files_nodes:create_private_node_by_path` (args: `organizationId`, `workspaceId`, `userId`, `path`,
`kind: 'folder'`, `threadId`). Pass the args as JSON5 with single quotes, because PowerShell breaks
escaped double quotes. Verified 2026-09-24. To check the server list, page through
`files_pending_list:list_files_pending_updates` from page context: a folder that holds a draft
never appears, and each draft row's `requiredParents` carry the folders' `threadIds`. Pass function
names as strings: importing `/convex/_generated/api.js` in the page can take longer than the 5 s step
timeout.

To give such a draft an agent move without a chat, call `files_transfer:start_for_agent` (args:
`membershipId`, `sourceWorkspace: 'current'`, `destinationWorkspace: 'current'`, `threadId`,
`requestId`, `kind: 'move'`, `sources: [{ kind: 'private', id }]`, `targetParent`, `targetPath`,
`targetName`, `missingParentNames: []`, `conflictPolicy`). Then call `files_transfer:seal_for_agent`
with `{ membershipId, threadId, runId }`. Without the seal the run stays at step `uploading` and its
activity stays `queued`, so no move reaches the draft. Verified 2026-12-13 on the self-hosted backend.

To check private Discard cleanup, make `/qa-cleanup-wake/child` this way. Then use the Pending
rows, not the folder view: the parent's `Discard` returns `need review` because the child is not
selected, and a row's Discard removes only that row, not the folders it `also adds`. Discard
`/qa-cleanup-wake/child`, then `/qa-cleanup-wake`. Each Discard must leave one
`cleanup_discarded_node` job with `{ privateNodeId }` in `_scheduled_functions` (read the newest 60
rows; a bigger `--limit` times out). The job must succeed, and the `files_pending_node_cleanup_tasks`
row and the node must be gone within seconds. Verified 2026-09-24.

To check that a finished child wakes its waiting parent, discard both drafts in one run. The UI
cannot do that, so call the review door from page context with `import("/src/lib/app-convex-client.ts")`.
Read each proposal with `files_pending_target.get_file_pending_target({ membershipId, target: {
kind: "private", id } })` (`entry.pendingUpdate._id` and `.revision`). Then call
`files_pending_update_runs.start` with `kind: "discard"`, a new `requestId`, `expectedItemCount: 2`,
and `items: [{ pendingUpdateId, reviewedRevision, selectedContentStateId: null }, ...]`, and then
`seal` with the returned `runId`. The two calls can take longer than the 5 s step while they still
land. Read `files_pending_update_runs` before you retry, or a retry starts a second run. Expected jobs:
the parent's first job starts the child's cleanup and schedules a run 15 minutes later. The child's
job then cancels that run, and a new parent job runs at once. Both nodes and tasks are gone within
seconds. If the child finishes before the parent's first job, the parent never waits; run it again.
Verified 2026-09-24.

The `Save reviewed changes` / `Discard reviewed changes` dialog does close. Reopen a finished run
without new data from `Notifications` > `View review progress`. A mouse click on its footer `Close`
or its X takes about 2 s in Playwriter and can time out at `performing click action`. Poll
`.FilesPendingReviewModal` visibility instead of trusting the click result. `Escape` closes one
layer at a time: an open X tooltip first, then the dialog, then the Notifications popover.
Verified 2026-09-24.

To check that hidden folders use no page slot, make one deep chain and five siblings
(`/qa-x/a/b/c/d/e/f` and `/qa-x/x1` to `/qa-x/x5`), then page the list with `numItems: 5`. Every
page that is not the last holds 5 rows (verified 2026-09-24: pages `5, 1`). With the filter moved
after `.paginate()`, the same fixture gave `3, 2, 1`, which also proves the watcher runs your tree.
`Discard all` on those 6 rows sends 12 items: the rows plus the 6 hidden folders from
`requiredParents`.

To reach the 100-read limit, build long chains. One `create_private_node_by_path` call adds at most
32 missing folders (`Create the parent folders in smaller groups`), so grow a chain 32 folders at a
time. A path about 96 deep fails with `Create path lookup exceeded its read limit`; 64 works. Each
chain of 64 gives 63 hidden folders and 1 row. Ids are random, so the rows land at random places in
the index. 15 chains gave server pages `1s 1s 4s 1s 3s 0s 3s 0s 2s 0!` (verified 2026-09-24; `s`
means `pageStatus: "SplitRequired"`), and the UI still showed all 15 rows once. Each list query took
1–3 s on this fixture, so a runner that walks many pages needs a longer timeout or must run in the
background and be polled.

To check a loaded page that grows past 100 rows: load every page in the UI, then add many more
chains without reloading. The hook has already split each early-stopped page into halves of about 50
rows. So the new rows must more than double the fixture before a half passes 100 rows. With 30
chains loaded, 30 more chains worked: the fix showed 60 of 60. Adding only 15 to 15 was not enough.
With the server break `maximumRowsRead: 100` (no `endCursor` exception), 7 rows stayed missing even
after every page was loaded. Check the push first: ask for a range with an `endCursor` that spans two early-stopped pages.
With the fix it returns that `endCursor` as its `continueCursor`.

## Cross-Workspace Copy

Only Copy crosses workspaces. Spec: `files-explorer-tree/references/transfer.md` (Workspace boundary). Verified 2026-09-22 with three identities: the org owner (paid, in the QA Edge profile) and two anonymous members from `second-user-fixtures.md`, each in a headless session. Use only owned QA files in a throwaway team workspace. Drive Bash through the native composer with a one-command prompt ("Run exactly this one Bash command, once, with no changes. Then reply with only the word DONE."). Read the stored `tool-bash` part (`output.metadata.exitCode`, `output.output`), not the model reply. In Bash, the team is `/home/cloud-usr/w/<org>/<ws>` and the home is `/home/cloud-usr/w/personal/home`.

1. Move refusal: `mv $H/x $T/y` and `mv $T/x $H/y` must each exit 1 with `mv: Moves between workspaces are not allowed. Use cp to copy files instead, or cp -R for a folder. The originals will stay in place.` `ls` shows both originals, and no draft exists at the target. Same-workspace `mv` still makes a move proposal.
2. Copy both ways with `cp -R`. The tool output says `Transfer <id>: N ready for review`. Transfer completion is not Save. The copies are private drafts of the copier. Another member and the org owner get null from `get_visible_target_by_path` and `get_file_pending_target` for them. Use the copier's own personal membership id to probe their home.
3. Locked child: restrict one saved child with no grant for the copier. `cp -R` of its folder must copy the other children, print `cp: cannot open '<path>' for reading: Permission denied` for a locked file (`cp: cannot access '<path>': Permission denied` for a locked folder), and exit 1. The locked child gets no draft. A human Paste of the same folder copies the rest and counts the locked child as skipped. (This changed in October 2026 and was not checked in the browser again.)
4. Disclosure: the Pending row and the pending file view show `.FilePendingNotice[data-copy-destination]`. Team destination: `Destination: <org>/<ws> · <folder>`, `New copies use this folder's sharing rules. Source sharing is not copied.`, and `The destination organization owner can read saved copies.` Personal home: `Saved copies here are private to you.`
5. Save: `Accept all shown pending changes` loads only 5 rows, so click `Load more pending changes` until the required parents are loaded. Keyboard works: focus the button, press Enter, then Escape closes the dialog and focus returns to the `Pending changes` tab. After Save, the other identities can read team copies under the destination sharing rules.
6. Source access loss: after the owner restricts a copied source, the copier's `get_file_pending_target` and `list_files_pending_updates` drop `copiedFrom` for that row only. The copy still saves.
7. Media (owner, paid plan): build fixtures with `create_upload_node` plus a `fetch` PUT for both `shapes.png` and a `.md` that embeds `bonobo-file://<image id>`. Read the PNG bytes in the sandbox with `require("node:fs")`; bare `fs` is not defined there. `cp` of the doc alone succeeds and keeps its image link unchanged (since October 2026; not checked in the browser again). `cp -R` of the folder makes 3 drafts, and the doc embeds `bonobo-file://private/<image pendingNodeId>`. The doc's Accept stays disabled until its folder is saved. Accepting the doc alone saves it, and its link to the unsaved image stays as a link. Accept all saves both. (The doc-alone Save changed in October 2026 and was not checked in the browser again.) The saved doc keeps the private reference by design. `r2.get_media_by_reference` resolves it to the saved image with a new destination asset, and the image renders (`naturalWidth > 0`).
8. Background cp: `cp -R $T/src/sub $H/bg1 & { cp -R $T/src/sub $H/bg2; sleep 240; echo late; } &`. Both copies land as drafts. During the sleep, job 2 shows `Queued` with the rest of its script stored; that is a normal pause. `Stop Background command 2` in Notifications settles it as `Stopped`. After a reload, `jobs` is empty and `late` never ran.

### Parent-in-Trash draft recovery

Use two identities: a member who owns an unsaved draft under a saved folder, and the org owner, who moves that folder to Trash.

1. The member creates the draft with a native agent `printf`. It must be ready with `canAccept=true`.
2. Move the folder to Trash with `files_nodes.archive_nodes`. The tree row menu needs hover, which fails in a backgrounded tab.
3. As the member: path lookup returns null. `get_file_pending_target` by id returns `recovery: { expiresAt, savedParentId }` with `canAccept`, `canEdit`, and `canAcceptWithParents` all false. The org owner gets null.
4. Open `files?pendingNodeId=<id>`. Require `.FilePendingNotice[data-recovery="archived-parent"]`, `Unsaved draft expires <date>.`, the `Open folder in Trash` link (keyboard Enter opens the folder), the read-only accepted and proposed text with Copy buttons, and the toolbar text `Restore the folder from Trash before saving this draft.` No draft editor mounts. The chat composer and the zero-height shared Monaco container still match editor selectors, so check the size and parent.
5. `unarchive_nodes` brings back `canAccept`, `canEdit`, and `readiness: "ready"`.
6. Cleanup: restore parents before cleaning up drafts. Discard only owned drafts, move only owned saved folders to Trash, and remove only the memberships added for this run.

The app's hidden Monaco hoisting container also matches `.monaco-editor`. Read the mounted editor with `.monaco-editor[data-uri]`, and scope further when a diff has two models.

## Shared file mentions and selection quotes

Messages and Files Comments use the same `ChannelsComposer`. Its textbox names are New comment,
Thread reply, Message, or Edit message. Type `@` to open People and files. Pick a saved file by
its full option name, which includes the path. Enter picks a row before it sends. A restored draft
shows the current file name. Sent file references use neutral Markdown positions. Check a people
chip followed by a file chip in the same draft; the browser may insert a non-breaking space.

Select rich file text, wait for Quote in Agent or Quote in Comments, and click one. The target
tab opens. The quote appends to the current draft. Comments can open its first post composer;
Agent can start its first chat. Read-only rich text shows only the quote actions. Code view has
no selection menu. Private pending files have no quote action.

Check `.FileQuote[data-file-quote-state]`, its visible text, and its link. Readable quotes have a
current file name and file link. Unreadable quotes keep only selected text. Test message edit,
draft reload, a failed send, first-chat creation, and a queued edit that keeps the quote pending.
After access loss, also check the full backend message, reply preview, and agent output for ids,
names, and paths. A hidden link alone does not prove a safe response.

Rich editor landmarks can be nested. Scope the selection to `.FileEditor .ProseMirror` after
reading the live DOM. Bring the browser to the front before a native selection. On a read-only
file, double-click actual text rather than the center of a wide heading. A native selection
lost to another window is not a successful quote check. Keep the target window focused until the
picker or selection action finishes; a blur closes the mention popup.

## Script Pattern

File comments share the upload recipe in [Messages](app-map.md#messages-route). Test the post
composer and a thread reply. Anchored comments also need a saved mark before another reader can
download their uploads. A failed mark save must keep local files for Retry with fresh upload ids.

For anything longer than a one-liner, keep the runner in a dated personal AI folder:

```powershell
$runDirectory = "../experiment--t3-chat-+personal/+ai/files-qa-$(Get-Date -Format 'yyyy-MM-dd-HHmmss')"
New-Item -ItemType Directory -Force -Path $runDirectory | Out-Null
$scriptPath = Join-Path $runDirectory "playwriter-files-check.js"
# Create this runner with the agent's targeted edit tool. Do not write it with a shell rewrite.
vp env exec pnpx playwriter -s $session -f $scriptPath --timeout 90000
```

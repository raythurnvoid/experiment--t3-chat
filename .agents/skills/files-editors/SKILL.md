---
name: files-editors
description: Map and debugging guide for the Files rich text, Monaco text, and diff editors, their Convex-backed Yjs provider, comment anchors, and portal containers. Use when changing editor UI or tracing sync, stale content, comment placement, or diff widget problems.
---

# Start With The Owning Files

Paths below are relative to the repository root. Open the files for the affected surface first.

| Area | Files |
| --- | --- |
| Editor selection and shared slots | `packages/app/src/components/files/file-editor/file-editor.tsx` |
| Rich text | `packages/app/src/components/files/file-editor/file-editor-rich-text/file-editor-rich-text.tsx` |
| Monaco text | `packages/app/src/components/files/file-editor/file-editor-plain-text/file-editor-plain-text.tsx` |
| Diff review and hunk widgets | `packages/app/src/components/files/file-editor/file-editor-diff/file-editor-diff.tsx` and its paired CSS |
| Client loading, rebasing, Monaco models, and presence | `packages/app/src/lib/files.ts` |
| Yjs provider and its hook | `packages/app/src/lib/files-yjs-provider.ts`, `packages/app/src/lib/files-yjs-doc.ts`, `packages/app/src/lib/files-yjs-awareness.ts`, `packages/app/src/hooks/files-hooks.ts` |
| Snapshot read and preload | `packages/app/src/lib/files-yjs-snapshot.ts`, the creation handlers in `packages/app/src/components/files/files-sidebar.tsx`, and the open preload in `packages/app/src/routes/w/$organizationName/$workspaceName/files/index.tsx` |
| Text conversion and Yjs updates | `packages/app/shared/files-tiptap.ts`, `packages/app/shared/files-yjs.ts` |
| Proposal text merge | `packages/app/shared/files-pending-text-merge.ts` |
| Live updates and stored content | `packages/app/convex/files_nodes.ts`, `packages/app/convex/files_nodes_content.ts`, `packages/app/convex/schema.ts` |
| Reads that a file open waits on (snapshot, update log, sequence) | `packages/app/convex/files_yjs_load.ts`, kept small on purpose |
| Proposal persistence | `packages/app/convex/files_pending_updates.ts` |

Read the existing specs when the task touches their rules:

- [Editable text](../files-editable-text/SKILL.md): document shapes, collaboration mode, write checks, size limits, and stored content.
- [Pending updates](../files-agent-pending-updates/SKILL.md): proposal branches, Accept, Discard, Save, and Sync.
- [Rich text embeds](../files-rich-text-embeds/SKILL.md): image and video nodes, uploads, and shared extension sets.
- [Read-only files](../files-read-only/SKILL.md): file locks and how they affect writes.
- [Convex](../convex/SKILL.md): backend changes.
- [Browser QA](../app-playwriter-harness/SKILL.md): live editor checks. Its [file view notes](../app-playwriter-harness/references/file-node-view.md) cover selectors and sidebar flows.

# Tiptap Fork

The fork uses stable v3.32.0. Its packages export source files, and `@tiptap/y-tiptap`
comes from the same workspace (3.0.10). Keep the fork's worker HTML parser, bubble visibility
request, block-lexer state, emphasis spacing around marked atoms, and EditorContent unmount
patches.

Also keep the Markdown save patches:

- A code block's fence is longer than any backtick run in its code.
- Ordered-list continuation lines strip the full `1. ` width.
- `escapeBlockStarts` adds a backslash before `#`, `-`, `+`, `1.`, `1)`, a `===` line, or a table divider
  row when one starts a line of paragraph text, or a line of an underlined heading.
- A line break inside a `#` heading saves as `<br>`, because a `#` heading is one line.
- A level 1 or 2 heading with more lines saves underlined (`===` or `---`). A level 3 to 6 heading
  joins its lines with a space.
- Bullet, task and ordered lists keep a `*`, `+` or `)` marker in their `bullet` and `delimiter` attributes.
  An ordered list with `sameNumber: true` writes its start number on every item. An empty item writes
  its marker with no space after it. The ordered list tokenizer reads an empty `2.` item after the first.
- A list item's `indent` keeps how far the file indented its nested list (`indentWidth` in
  `renderNestedMarkdownContent`), while that still nests and does not make a code block.
- A list with `loose: true` puts a blank line between its items. A list or task item with `loose: true` puts one
  before each block inside it but a list (`blankLineBeforeBlocks` in `renderNestedMarkdownContent`). A
  `---` line inside an item always gets one, so it never turns the text above into a heading. Empty lines
  inside an item get no indent. The ordered list tokenizer adds a `space` token for the blank line before
  an item's blocks, like Marked does for a bullet item.
- A horizontal rule keeps a style like `***` or `- - -` in `markdownSource` and writes it back while it
  is still a rule.
- A code block keeps its opening fence (`~~~`, 4 backticks, a space before the language) or `indented`
  in `markdownFence`. An indented block falls back to a ``` fence where the indented form would not read
  back the same: in a list item, with a language, after a list, or with a blank first or last line.
- A heading keeps closing marks in `markdownClosing` and an underline in `markdownUnderline`. An
  underlined level 1 or 2 heading escapes its line starts like a paragraph (`isUnderlinedHeading`).
- A mark can write the text it covers with `markdownOptions.renderText`. The HTML entity and backslash
  escape marks use it. It also gets the whole text of the mark run, and a mark's `renderMarkdown` gets
  `meta.markTextNodes`, the number of text nodes in that run. `meta.markWordBefore` and
  `meta.markWordAfter` say whether a letter, a digit or another node touches the run from outside.
- A link keeps how Markdown wrote an auto link in `markdownAutolink` (`bare` or `angle`) and saves it
  that way while its text still gives the same address.
- Bold, italic, strike and code keep their source syntax (`__`, `_`, `~`, or a tag like `<b>`) in
  `markdownSyntax`, read from `data-markdown-syntax`. Core's `getMarkDelimiters` picks the delimiters:
  a tag always, `_` and `~` only while they still parse, else the default. Code keeps a `<code>` tag
  only around plain text. The app's highlight mark uses the same attribute and helper. A link keeps its
  whole `<a …>` tag there and writes it back while its `href` and `title` still match the tag.
- The server `generateJSON` (`@tiptap/html/server`) lower-cases attribute names. Linkedom keeps `HREF`
  as written, so the parse missed the address and `<A HREF="u">x</A>` lost its link.
- The writer opens a `code: true` mark innermost, and `splitCodeMarkRuns` gives each code run a number
  that changes where another mark starts or ends. So a mark inside a code span closes and reopens the
  span (`` `a`**`b`**`c` ``). This matters only when code shares marks, like the app's code mark.
- y-tiptap's `hashOfJSON` encodes with `btoa`, not lib0's `toBase64`, which uses Node's `Buffer` outside
  a browser. Convex has no `Buffer`, so a server write with a comment mark failed. The hash value is the same.
- An inline atom with `markdownOptions.staysInsideMarks` is written inside the marks around it, like
  text. The app's hidden HTML tag and image set it. Other atoms close the marks before them.
- `escapeHtml` escapes `&` and `<` only where they would read as an entity, a tag or an autolink, and
  `escapeBlockStarts` escapes a `>` that starts a line. So `R&D` and `a < b` save as written.
- `escapeMarkdownSyntax` escapes `*`, `_`, `~`, `=` and `\` only where they would read as Markdown, so
  `snake_case` and `C:\Users` save as written. The rules are in the
  [editable text spec](../files-editable-text/SKILL.md).
- A paragraph or heading is written again with those characters, `` ` ``, `[`, `]` and `<` bare
  (`escapeMode: 'relaxed'`). `readsTheSame` lexes both versions, and the writer keeps the bare one when the
  tokens match.
- A hard break saves with its `markdownSource` (two spaces or `<br>`). A new break saves as `\`.
- A `#` run at the end of a `#` heading saves escaped (`\#`), so it does not read as closing marks.

Without them a save can break a code block open, grow its indent on every save, turn text such as
`\# not a heading` into a heading, or split a heading in two when the file opens again.

`y-tiptap` keeps the marks of an inline node, like a link on an image, in the element attribute
`ymarks`. Upstream y-prosemirror drops them, so a linked image lost its link in every Yjs round trip.
Server writes (`files_yjs_doc_update_from_tiptap_editor` in `shared/files-yjs.ts`) use `y-tiptap`'s
`updateYFragment` too, so the server and the live editor store marks the same way.

The app's own marked `code` renderer in `shared/files-tiptap.ts` drops the `\n` that marked writes
before `</code>`, so a code block keeps its text exactly and gains no empty line before its closing
fence. Frontmatter that is not the first block, or that holds a `---` line, is saved as
`<pre data-frontmatter>` HTML (`files_frontmatter_node`). The frontmatter tokenizer has no `start`,
because a `start` made marked split `\---` into a lone `\` and a divider.

Users add front matter in the rich editor with the `/Front matter` slash command. Typing `---` makes a
divider, not front matter. The command always puts the block first, because only the first block saves
as a `---` fence. If the file already has front matter, the command moves the caret to its end instead.

Upstream now owns the drag-handle portal fix. The rich editor sets `pluginKey="bubbleMenu"`
to match its visibility and position requests; upstream otherwise creates a key per instance.
React node views flush when they are created. Shared-page content updates run in a cancellable
microtask after React commits, so an effect does not call `flushSync` during React's own work.

# Keep The Browser Schema A Superset Of The Shared One

Add every mark and node of the shared set (`files_get_tiptap_shared_extensions`) to the browser
lists in `file-editor-rich-text/extensions.ts`. Convex writes the Yjs doc with the shared schema.
When the browser opens it, y-prosemirror deletes each element its schema cannot build, and syncs
that delete back to the server. So a missing mark deletes file text. `extensions.test.ts` checks it.

Ship the browser first. GitHub Pages builds from the `deploy` branch, Cloudflare from `cf-deploy`,
and Convex is pushed by hand. So after a new mark or node, update both site branches, wait for both
builds, then push Convex.

# Keep Editor View And File Mode Separate

`textKind` chooses the document shape. Markdown uses rich text; other editable text uses `Y.Text`. `collaborationEnabled` separately decides whether the file has a live Yjs document. Both node fields are null for stored blobs and folders. See the editable-text spec for the full mode rules.

The collaborative rich editor sends edits through the provider as the user types. Monaco text edits stay local until Save. Its Sync merges remote changes into the local text while keeping undo history. This prevents incomplete Markdown edits from reaching the rich editor on each keystroke.

Diff review has its own pending branches. Accepting a hunk changes the staged branch; Save commits it. Do not treat an accepted hunk as a saved file. Follow the pending-updates spec for partial saves and rebasing.

Proposal content lives in one optional `content` object. It holds `baseStateId`, `stagedStateId`, and `unstagedStateId`, plus a tagged `base`: `new`, `yjs` with `sequence` and `lineageGeneration`, or `asset` with `assetId`. Structural-only rows omit `content`. Use the shared content guards and narrow `base.kind` before reading base fields. Diff and HTML preview use this same object; do not read the removed top-level fields. Saved Yjs transport arguments such as rebase `baseYjsSequence` keep their existing names.

Every proposal has a `target`: `saved` points to `files_nodes`, and `private` points to the owner's `files_pending_nodes`. The editors, review pager, preview, and pending rows use this tag. Narrow `target.kind` before using its id. Private ids never enter saved-file permissions, presence, comments, snapshots, or Yjs reads. Proposal requests carry `target` and `reviewedRevision`. Ordinary saved-file doors keep `nodeId`. Cache ordering and preview identity use the integer `revision`; compare it only within the same proposal id. After Save, a retained proposal waits for `pendingUpdateRevision` in the query cache.

Private text opens from its ready, owned unstaged branch through `files_fetch_private_file_pending_text`. This checks the proposal id and revision again after loading. Preparing or failed reads must not produce an empty editor. Private Code and Rich text use the non-collaborative editor until publication, even when the captured create intent enables collaboration. Ordinary Save stages the current whole text and calls the common pending Save door through `files_save_private_file_pending_text`. Review keeps separate staged and unstaged branches and can publish a ready empty file. When Save returns a different target, navigate to it and rebuild the editor/provider key from its kind and id. Rich-text media uploads require a saved destination; private drafts can still display existing embeds.

Private Save can stage text successfully and then refuse publication. The helper reports its own successful upsert revision through `onUpserted` before publication. Each ordinary editor keeps that revision for retry without reloading or losing local text. It must not adopt a newer query revision from another edit; that stale retry still refuses.

The pending panel and floating review pager use `list_files_pending_updates` through `usePaginatedQuery`. Load more keeps short or empty continuing pages available. Bulk actions apply only to loaded, shown rows and carry each proposal id and revision. The open saved editor uses an exact `get_file_pending_update` query; the private editor reuses its exact owner view. Neither depends on its row being in a loaded list page. The chat strip and tab badge use `get_files_pending_updates_summary`; an incomplete count has a `+` suffix. A new chat with a null thread id skips that summary query.

Preparation, proposal Sync, and Save share the same line merge. Accepted changed lines win over saved overlaps, and unrelated saved text stays. Proposed text is merged separately, so a partial Save keeps unaccepted work. Build staged from the current base and unstaged from staged. Do not replay old branch delete sets into newer live text. Exact unique section moves keep their new position; accepted text in deleted sections keeps its paragraph breaks. If a rewritten saved block has extra lines and its target is unclear, refuse while keeping the proposal. Shared words can appear in an unrelated note, so they are not enough to choose a target.

Review prepares stale branches before allowing edits. Agent edit and shell-write tools also prepare automatically before reading fresh text; opening Review is not a prerequisite for agent work. Draft persistence, Sync, and Save carry the loaded proposal's id and `reviewedRevision`, so an old pane cannot accept a newer version.

If replacement leaves a saved file without editable text, its owner's retained text still opens in Review. That view uses the draft's own shape and forces the existing Diff editor read-only. Copy and Discard remain available. It cannot prepare or Save text onto the binary file. File details and the saved MIME stay unchanged. When the proposal is gone, the view returns to File details.

Restore keeps every owner's proposals. For an editable saved file, the open diff view waits for preparation and reloads both prepared branches; it must not fill both panes with restored text. Retained branches use their own `content.rootKind`. Keep unsubmitted local text available for copying while replacing panes. Restoring stored bytes keeps text proposals in the read-only Review view described above.

Files with collaboration off still support the views allowed by their shape. Their ordinary editors save the whole text through `replace_file_content`; proposal review uses the pending-update save path. Do not send these files through live Yjs loading.

Ordinary Save keeps one request ID for the submitted text until it succeeds or the text changes.
A lost reply retries that same request. Text typed while Save runs stays dirty after its reply.
Saved confirms the durable source; search indexing runs silently afterward. Do not add an indexing
label, toast or Activity. See [Save and background indexing](../files-editable-text/SKILL.md#save-and-background-indexing).

# File View Dropdown And HTML Preview

`FileNodeViewFile` owns the searchable `View: <label>` dropdown at the start of the content toolbar. It uses `MySearchSelect` with one search field and one flat list of plain names. Keep the trigger visible even for one option and while an alternate view is open. Do not add icons, plugin names, groups, badges, or default-view controls.

The stored shape decides the editor options: rich text offers Rich text, Markdown, and Review changes; plain text offers Code and Review changes. Editable HTML also offers Preview. All files offer File details, then matching plugin views follow in installation order. Plugin titles are display names; plugin name plus view id keeps each option distinct, including duplicate titles. Folders and Home use the same picker for an editable README's actual shape, with editor options only. A folder without an editable README has no picker.

Alternate view selection stays local to membership and node. The URL `view` still uses only `rich_text_editor`, `plain_text_editor`, and `diff_editor`. Review always returns to the editor, even when the URL already says `diff_editor`. Automatic editor mode changes update the URL without leaving the active alternate view. Opening, searching, hovering, and arrow-key movement must not activate a view or mint a plugin session. Click or Enter selects the view. Search trims whitespace and matches part of a name, ignoring case; closing clears it. Keep the current selection based on the full list while filtering.

The editor stays mounted in a named region, hidden and inert outside its editor view. A late plugin query must not replace it or lose a draft. Hidden editors keep queued writes but do not prepare stale reviews or take focus. Preview and plugin frames unmount when inactive; changing plugins mounts a frame with the selected view's key. If the active view disappears, return to the default with a notice and recover focus only when it has fallen to the page body. The picker has its own toolbar portal host, separate from the editor-actions host that is hidden outside the editor. Rich text keeps the route's scroll surface.

`FileHtmlPreview` reads a frozen snapshot from Saved, Editor draft, or Proposed changes. First activation prefers a dirty current editor model, then the member's proposal, then Saved. Refresh reloads the chosen source. New edits show Updates available; they do not rerun scripts while the member uses the preview. A changed document identity or unavailable source clears the snapshot. Recovery requires Refresh, including after a collaboration toggle or proposal sync. Code reads its current model directly. Proposal Diff reads the modified pane and compares it with the confirmed unstaged text. It must not use the staged pane or Diff's save-dirty flag as the local-draft check.

Private HTML offers Editor draft and Proposed changes only. Its identity includes the private target, creation generation, proposal id, and revision. Private stored media uses `create_private_pending_download_url` with those same guards and the captured asset. It never looks up an asset by a saved node id. `get_file_pending_target` controls ordinary visibility and edit access; losing read access removes the editor and preview. The owner's pending panel still allows exact whole-proposal Discard after destination access is lost.

The HTML runtime lives in `packages/file-preview`, on a separate origin with no app credentials. The app never inserts HTML into its DOM. See that package's README for local setup, `VITE_FILE_PREVIEW_URL`, the frame protocol, browser security tests, and deployment headers. Old HTML blobs and plain-text files named `.html` keep their stored type and do not gain Preview through a rename.

HTML Monaco uses syntax coloring only, like the other code files. `app-monaco-config.ts` disables its worker-backed language services because the app loads only the base editor worker. Keep this mode rule when adding a mapped language; otherwise folding, symbols, or links can call methods the worker does not provide.

# Trace Live Sync

The provider is app code adapted from Liveblocks. Convex stores and streams updates; R2 stores the snapshot bytes. The source comments name the read-only upstream reference files.

- `FilesConvexYjsStream` watches `files_yjs_load.yjs_get_incremental_updates` and sends merged local batches through `files_nodes.yjs_push_update`. The idle debounce is 500 ms. Failed batches stay ahead of newer edits. The files route can load the update log before the stream subscribes, and Convex `onUpdate` fires only for later changes, so the stream also reads the current answer once when it starts.
- While a Move holds the file, `yjs_push_update` answers a `move_busy` `_nay`. The stream keeps the batch, shows the "moving" message, and retries every 5 seconds. Unsent batches live only in memory, so `beforeunload` asks before the tab closes while any wait.
- After the document has loaded, a `USER_EDIT` packet with the same `sessionId` is not applied again. Other origins are applied as remote edits (`onRemoteUpdate`).
- The first sync must include matching-session updates too: a fresh provider has not applied them yet.
- `sync()` merges the snapshot with later updates, applies the merged state, and advances `appliedSeq`. The backend returns updates in descending order; reconstruction applies them in ascending order and skips sequences already covered by the snapshot.
- Snapshot, update, and sequence reads must agree on `yjsLastSequenceId`. Numeric sequence values alone cannot identify a document after collaboration is toggled or its history is rebuilt.

A rich editor view refresh must not write new Yjs data when its document has not changed. The
Tiptap fork applies each structural position plan once, beside its content write. Keep pending
plans through appended transactions until that write happens. Save-status renders can refresh
the same editor state, so testing only text input or provider batching does not cover this rule.

The sidebar starts the normal snapshot action and R2 byte fetch after New file succeeds, before navigation, when it will open Rich text. This covers inline creation. Folder, Code, and Review creation do not preload. The file-view toolbar's name modal does not open the new file, so it does not preload either.

The files route also preloads when a navigation opens another node, and once when the route mounts. It starts the snapshot action, the R2 byte fetch, and a warm-up of the update log. When a loaded tree row (`FilesTreeProvider.useGetLoadedNode`) shows the node, the route preloads only a collaborative Rich text file. When no row shows it, as on a page load or a link from elsewhere, the route preloads anyway; a folder then costs one action that answers null. The route skips private drafts, a `fileView`, and a non-rich `view`. It compares each navigation with the previous navigation's `nodeId`, not `fromLocation`: the router's `fromLocation` is the last finished navigation, and the view writes its `view` param before the click's navigation finishes. A folder's README gets no preload, because its id is unknown at click time. The app does not use `StrictMode`, so the mount preload runs once in development too.

The route also starts this preload on a left mouse press, before the click (the release comes about 100ms later). It reads the node from a link to the same files page (the folder table) or from a sidebar row's `data-file-id`, with the same checks as a navigation. It skips touch, modifier keys, buttons, inputs and the open file. The click's navigation then finds the pending read for the same node and does not start it again, because a second start would cancel the first. A press that turns into a drag wastes one preload; the next preload replaces it. The same press and navigation also start the view's first queries, including the write permission that the editor waits for (see "Table UI" in the `files-explorer-tree` skill).

The preload holds one pending read for an exact membership and node. The next provider takes it once and still creates its own document. Sidebar cleanup cancels an unclaimed read after leaving the expected route, changing membership, closing the sidebar, or failed navigation. The route cancels its unclaimed read when it unmounts. After the provider takes it, the provider owns cleanup. A later provider or sync uses a fresh action.

Saved collaborative Rich text with a matching pending preload waits for the existing write-permission query to answer before mounting its provider. The read-only preload accessor checks membership and node; render never takes the slot. Use the current rich-text skeleton while that answer is unknown. A known false answer still opens a read-only provider. Without this wait, startup can create a temporary read-only provider, cancel its claimed preload, and start a second snapshot read when write access loads. Later real access changes keep the unsaved text before replacing the provider and dropping queued edits. Opens without a matching preload, other views, private drafts, and stored text keep their current loading paths.

An early snapshot can become stale when materialization deletes covered update packets. Before applying a preload, the provider reads the existing separate `get_file_last_yjs_sequence` query and checks the latest update log. It requires a full sequence from the snapshot through that head. A gap or an old preloaded document id starts a fresh snapshot read. A null preloaded answer starts one too: the route can preload while the user has no access, and the editor mounts only after access comes back. Only a null answer from a fresh read means the read was refused. Ordinary snapshot reads keep their existing path. Measure this extra sequence wait when checking the preload's gain; do not assume that starting earlier makes the editor ready earlier.

For a one-time client read, start at `files_fetch_file_yjs_state_and_text` in `packages/app/src/lib/files.ts`. It checks the document ids across the three reads, fetches the R2 snapshot, applies later updates, and extracts text using the stored shape. The updates must continue the snapshot without a gap, up to the newer head of the update and sequence queries. If they do not, it reads all three again, at most three times in total, and then throws. It returns the sequence the loaded document ends at, which can be newer than both queries when a save lands just before the snapshot read.

When opening file B shows file A's text, compare the route's `nodeId`, the hook's `providerNodeId`, and the rendered editor content. Inspect `useFilesYjs` and the caller's provider checks. Test repeated A/B switches after the fix.

## Live updates and recovery

A save (materialization or a public API fill) moves the snapshot forward and then deletes the update docs it covers. An open editor may not have applied those updates yet. So:

- `yjs_get_incremental_updates` reads from `snapshot.sequence - 1` and returns `lastSequence`, so its answer stays small however many covered docs wait for cleanup. Reconstruction reads start after `snapshot.sequence`.
- The stream applies only the next sequence (`appliedSeq + 1`). On a gap, or when `appliedSeq < lastSequence`, it stops and runs `sync()`. A ready document merges the snapshot through `onRemoteUpdate`, like any remote update. It must not call `onSync()`, which would reset the count of sent edits and send the document's diff again. Yjs updates merge in any order, so local edits (queued or sent) are kept and are not held back during recovery.
- A sent batch counts as saved (`onOutgoingUpdateAcked`) when the server accepted its sequence and the document has applied every update up to it (`acceptedSequences`). It does not wait for its own update packet, because a save can delete that packet first.
- The first load checks for a gap too. A non-preload load that finds one waits and reads again.

# Unsaved Text Recovery

Keep unsaved text in memory before a late Read-only or permission refusal drops a queue, resets
a document, or closes an editor. A save response and an access subscription both reach this path.
Do not replay dropped updates when access returns. Capture plain text or Markdown from the live
document before disposal, including text typed after a Save click. After the capture, the editor
goes back to the saved text, so a later Save sends only new edits (see "Race Rules" in
[Read-only files](../files-read-only/SKILL.md)).

`src/lib/files-unsaved-text.ts` owns the tab's copies. Their identity includes user, membership,
target, document, and exact text. Duplicate refusal/cleanup reports share one copy; distinct drafts
stay separate. Auth changes clear copies and reject late callbacks from the old user.

Review captures each changed pane before preparation or history changes replace its model or inline
recovery copy. Repeated resets keep every distinct draft, including accepted and proposed text.
These copies say that the file changed while editing. Closing Review does not remove them.

The Files header and workspace access-denied or login screen have an Unsaved text entry for the current
user's copies in this tab. It needs no current workspace membership, so it stays usable after the
file closes or workspace access ends. Each name read uses the copy's own membership and current
access; an unreadable file uses a generic name. Text can be selected, copied, or downloaded.
Discard asks first. Reloading or closing the tab loses these copies. The store keeps its own unload
warning after provider queues have been cleared. It does not use storage, uploads, new workspace
files, or automatic replay.

# Presence And Cursors

Presence uses the vendored `@convex-dev/presence` component (`packages/app/vendor/presence`) through `packages/app/convex/presence.ts`. The sidebar joins one global room, and each open file has its own room. `FileEditorPresenceSupplier_Enabled` in `file-editor.tsx` builds a `files_PresenceStore`. `files_yjs_Awareness` turns the store's session data into Yjs awareness states, and Tiptap's `CollaborationCaret` draws the other people's cursors from them.

- Another tab draws a cursor only when that session's data has both `yjs_clientId` and `yjs_data.cursor`. `getStates()` skips a session with no `yjs_clientId`.
- Each tab owns the Yjs fields of its own session. `files_PresenceStore.sync()` takes `color` from the server, but keeps the local `yjs_clientId` and `yjs_data`. Each write waits in a 550 ms debounce, so the server copy can be older. When sync took the server copy, it dropped the id on every file open, and no cursor showed for anyone (fixed 2026-10-26).
- Rate limits must fit how often the client sends. `setSessionData` sends at most once per 550 ms per tab, about 110 calls a minute, and has its own `presence_session_data` limit. A refused write is not sent again, so the others see the cursor stuck at an old place. Heartbeats are limited per user and shared by all tabs. Each tab has two sessions that beat every 10 seconds, and opening a file adds one more. Keep `presence_heartbeat` high enough for about ten tabs.
- A cursor that points at text the other tab has not received yet is not drawn there. So when the server refuses a user's edits (for example `Insufficient funds`), their cursor can also disappear for the others.

# Separate Live State, Stored Text, And Version History

`files_yjs_docs_last_sequences.lastSequence` tracks live updates. `files_yjs_snapshots` points to a compacted R2 Yjs state; `files_yjs_updates` holds later packets. User-facing history uses `files_snapshots` and content assets.

`materialize_file_content` and `finalize_file_content_materialization` in `files_nodes_content.ts` publish derived text and snapshots. If search or agent reads seem stale, trace this job and its refusal markers, then inspect the reader's choice of committed or pending content. Use the editable-text and pending-updates specs for those contracts. Stored text may lag live typing; reconstruct Yjs when the caller needs live state.

# Comment Anchors

Comment marks hold `channels_messages` root ids inside rich text. Comment content and state use file channels. The shared extension is `packages/app/shared/files-tiptap-comments.ts`. The Comments sidebar uses the same composer, message renderer, and thread pane as Messages.

The rich editor reads root ids from editor state and calls `channels_messages.get_thread_by_root` per mark. Monaco and diff keep reading mark ids through `files_get_comment_thread_ids_from_markdown` for anchor information. Their list comes from `channels_messages.list_posts`, including general comments. Saved plain text, code, and stored files all have comments. Private pending files do not.

Anchored roots start hidden from other people. They do not advance public read positions. Add the returned root id as a mark, wait for Yjs to save it or save a non-collaborative file, then confirm the anchor. Confirmation assigns the next public sequence. A failed mark is removed and the hidden root is discarded. Non-collaborative anchors still require a clean editor before send. General comments ignore the local read-only policy, but still require content-write permission.

Keep the selection menu while its comment popover is open. Disabling Send can drop focus to the page during a slow save. That must not close the composer or lose its draft.

Comments use the shared Messages attachment controls too: existing Files, Upload files, paste
and drop. Pending or failed uploads block Send and Enter. Attachment-only comments are allowed.
Anchored uploads stay author-only until the mark is saved and confirmed. If saving the mark
fails, discard the hidden root and reset the upload targets and message retry id. Keep the local
files for Retry. The discarded upload ids cannot be attached again.

People mentions in Comments and Messages use the same typed data and `channels_inbox` producer.
They appear in the bell and Messages Activity through the same checked preview. Opening a file
channel does not clear a post-root mention; opening its post does. Lost file access hides the
whole comment item. The bell's dismiss action only archives jobs and invites.

The rich selection menu also has Quote in Agent and Quote in Comments. Both use the shared quote
shape, view, and Tiptap extension from `shared/file-quotes.ts` and `src/components/file-quotes`.
They carry only a saved file id and selected plain text, at most 4,096 UTF-8 bytes. Names and links
come from the current file query. Lost file access keeps the sent text and hides file details.

`files::quote_selection` carries membership, target, and quote. The sidebar selects Agent or
Comments. Each target keeps the request until its normal composer is ready, then appends it once
without replacing the draft. A first AI chat must exist before its composer accepts the quote.
Message edits and queued AI edits keep the quote pending for the normal draft.

Every editor (both rich text editors, Monaco, and both diff panes) also writes its focused selection
to the agent chat screen info, without a button. Rich text uses `listen_selection_for_ai_chat`;
Monaco uses `files_monaco_listen_selection_for_ai_chat` (`src/lib/files-monaco.ts`), which sends the
primary selection only. Each editor clears only its own selection when it unmounts. Test stubs of
the Monaco editor need `onDidChangeCursorSelection`. Rules: the `ai-chat-agent` skill, Screen info.

Read-only rich editors show a quote-only selection menu. Quote in Comments still needs file
content-write permission, even when a local read-only policy blocks text edits. Write actions
remain hidden. Private pending files have no quote action. Code view has no selection bubble,
so it does not add a quote toolbar.

Resolve and reopen never write file content. `setCommentThreads` changes plugin metadata to show only open marks. The document has no orphan attribute. Missing confirmed marks appear in the list with their saved excerpt. The old comment table and doors are removed.

For missing or misplaced rich-text comments, read:

- `packages/app/src/lib/file-editor-rich-text-anchored-threads.tsx` for measured thread positions.
- `packages/app/src/components/files/file-editor/file-editor-rich-text/file-editor-rich-text-comments.tsx` for filtering and document order.
- Its paired CSS for the transform using `--lb-tiptap-anchored-threads-top`.
- `file-editor-rich-text-tools-comment.tsx` in the same folder for comment creation.

Check the thread list, document marks, scroll container, and CSS transform together.

# Diff Widgets And Portals

Diff hunk controls are Monaco content widgets. The editor CSS sets `anchor-name` from `--FileEditorDiff-anchor-name`; each widget sets `position-anchor` and uses `anchor(left)`. Monaco's EXACT overflow position is relative to the editor, so `afterRender` adds `anchor(top)` to `coordinate.top`. This follows the toolbar and status rows above the editor without a fixed header offset. Hidden editors remove the portalled hunk buttons through `isActive`. For misplaced controls, check both ends of that anchor link, the widget's current hunk position, and browser support before changing offsets.

`packages/app/src/routes/__root.tsx` owns `app_tiptap_hoisting_container` and `app_monaco_hoisting_container`. Editors use these DOM containers for menus and overflow widgets. A Monaco editor inside a dialog cannot use them, because the open dialog makes them inert and paints over them. Use `MyModalMonacoEditor` there: it keeps the popups in a top-layer box inside the dialog. For focus or outside-click bugs, trace the portal target and event handling as well as the visible editor.

Keep the drag-handle menu in `app_tiptap_hoisting_container`. `EditorContent` moves its children on unmount, so using the editor's parent as a portal target can break React's menu cleanup.

Mounted Tiptap editors use `injectCSS: false`. Keep their styles in app-owned CSS layers. Headless conversion editors keep `element: null`. Follow the editor CSS rules in `AGENTS.md`.

The Files rich editor uses warm neutral styles in `file-editor-rich-text.css`, shared by both editor variants. Body text uses `fg-11` and headings use `fg-12`. Quotes and code blocks use `base-1-03` with `base-1-07` borders. Tables use `base-1-05` headers and alternate `base-1-02` / `base-1-03` rows. Only links use the accent color; code syntax and default highlights stay neutral. Explicit colors saved in text and highlight marks still apply.

Focus outlines use the shared 4px radius from `app.css`, after Tailwind's reset. Use `fg-12` for non-link focus outlines, matching shared buttons and inputs; links keep the accent color. Native task checkboxes ignore corner radii, so their existing labels draw the rounded outline with `:has(input:focus-visible)`. Keep the input's own outline hidden only while that label outline is shown.

Keep document styles scoped to the two rich editor content classes. The global `.ProseMirror` / `.app-doc` rules also serve other editors and chat. Task-list and horizontal-rule spacing belongs in the Files CSS, without competing utility classes in the browser extension list. Code blocks expose their existing language as `data-language` for a CSS label; this adds no document text and does not change Markdown serialization. Code and frontmatter labels use `::before`, so the node selection fill uses `::after`.

The app surface stays dark with either the `light` or `dark` theme class. Check both classes and both rich editor variants when changing these styles.

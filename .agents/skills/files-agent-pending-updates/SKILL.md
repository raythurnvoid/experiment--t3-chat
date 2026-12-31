---
name: files-agent-pending-updates
description: "Current /files pending changes: private file and folder creates, per-user content branches, moves, copies, replacement, deletes, review, Save, Discard, search, and expiry. Use when changing pending state, agent Files tools, review actions, or cleanup."
---

# Content And Structural Proposal States

Cross-workspace rule: only Copy may cross workspace boundaries. Copy current content,
metadata, and allowed write rules. Leave originals, old versions, and comments at the source.
Cross-workspace `mv` returns `cross_workspace_move` and suggests `cp` or `cp -R`.
Never turn this refusal into automatic Copy plus Move to Trash or delete.
TODO: revisit transferring file versions and comments across workspaces in a future change.
The boundary and Copy lifecycle are in
[Files transfer runs](../files-explorer-tree/references/transfer.md#workspace-boundary).

For the Move design reasons, retained changes, rejected speed trials and evidence,
read [Move design and experiment record](references/move-design-and-experiments.md).

Each `files_pending_updates` doc belongs to one user and one saved or private target. It may contain a content proposal, a structural proposal, or both. Saved Files doors still accept a saved `nodeId` and build the tagged target at their boundary.

Bash reads the caller's pending view. Its `file` command reads that view's stored content type without loading content. Public Files APIs, including the short grants used by `execute_code`, read saved files only. A pending create is missing there until Save; pending replacements, moves, and deletes do not change those API reads.

Pending updates work for both document shapes: a Markdown file's `rich_text` (ProseMirror) Yjs document and every other editable text file's `plain_text` (`Y.Text`) document. The node's `textKind` decides the current shape. Each content family stores its own `rootKind`, so its old branches stay readable after Restore changes the file's shape. Both shapes use the same three branches and text merge.

Restore and Copy replacement keep other users' drafts untouched. They advance the saved file's
`pendingContentVersion`; an older draft becomes stale by comparison. Preparation updates only its
owner's draft. Never scan, mark, or delete all owners' content drafts during publication. The
structural overlay does not copy `updatedAt` into hides, so Save and Restore never touch other
users' hides. Copied dates and metadata on private places refresh in background jobs. Saved content
is current at once, and the refresh never changes anyone's draft (see "Saved place refresh").
Version-history Restore stays in its current request flow. It does not need a new background job
to handle drafts. Restore uses its existing job and is a separate operation.
Delete permanently of a trashed node discards every user's drafts on it, not only the caller's.
Private draft nodes under it are discarded like expired ones (`files_pending_nodes_db_discard`), and
saved targets through `files_pending_updates_db_discard_saved`. Both free the owners' private
storage. A pending hold keeps the node until it ends (`../data-deletion/SKILL.md`).

Saved content belongs to `files_saved_content_heads`. The file points to its current head.
Review prepares a separate head, even when it accepts unchanged text. Publication selects that
head. Before publication, an explicit After read already uses the head of a sealed candidate, so
Review validation (for example media proof) checks the content it will publish. Ordinary Save
keeps the public Yjs sequence ID, so open editors stay connected.
Text and Yjs reads use the selected head. Search chunks and `frontmatter.*` docs also use the
selected location view, because Move and Move to Trash copy them. Pending docs and user-written
`metadata.*` keep their own owners.

The content write wrapper assigns owners when docs are created. Existing committed docs must
already have one. It updates only the content fields a write changes. Location cleanup cannot
copy an old content header over the current head. Review captures the exact draft states and
assets it consumes before publication. Cleanup retires those resources, not a later draft family.
Preparing and current heads keep their assets alive until their owner retires.

Restore has permission to write only its exact saved file's content while Move holds it. Access,
write policies, content-version checks and Yjs lineage checks still apply. A plain Move of this file
keeps going and keeps the restored content. If this file is an unpublished Move's replacement
destination, Restore stops that Move so its old replacement consent cannot discard the restored text.
A successful Restore aborts the affected unpublished Review group
with `needs_review`; independent groups continue. A refused Restore or an uploaded stage alone
does not abort Review. Published Review cleanup keeps the current content head and retained drafts.
This permission does not allow structural or proposal changes. Copy and ordinary edits keep their
existing reservation checks.

A content proposal stores one `content` object. Its `base` is `{ kind: "yjs", sequence, lineageGeneration, pendingContentVersion }` for a collaborative file, `{ kind: "asset", assetId, pendingContentVersion }` for a file with collaboration off, or `{ kind: "new" }` for private new content. Its `rootKind` describes all three sealed states:

- `base`: the live file state the pending update was built from.
- `staged`: the branch that save will persist.
- `unstaged`: the unresolved/proposed branch shown on the modified side of the diff editor.

That separation enables per-hunk accept/discard, `Accept all` without saving, partial saves that keep unresolved edits pending, and sync/rebase against newer live file state.

Structural state uses:

- `pendingMove` for move or rename intent. Accepting a move can change who can open the item, so
  the Pending tab row, the sticky Accept all header (when a ready move is in the list) and the diff
  view's status line show `files_PENDING_MOVE_ACCESS_NOTE` from `src/lib/files.ts`. Stale Pending
  rows do not, because nothing there can accept them. The note reads `pendingMove` on the doc, not
  the row kind: a replacement with a move, and a private draft that replaces a saved file, show it
  too. Saving a draft also saves its hidden parent folder drafts, so a parent's move counts: each
  `requiredParents` entry of `get_file_pending_target` carries `hasPendingMove`. A private draft shows
  the note once in the row under the toolbar, in every view. That row stays pinned under the toolbar
  while a long draft scrolls. The diff view of a saved file shows it whenever the doc has a move,
  also before the editor has loaded the text. If the draft write of a Save brings back a move the
  screen did not show at the click, Save stops, keeps the text, shows the note and waits for a new
  click. Every text Save of a private draft (Code, Rich text, Review) sends the parent folder drafts
  the screen showed at the click, with their revisions (`reviewedParents`, an empty list too).
  `start_single_save_review` compares them with the parents it would save and refuses with
  `needs_review` when they differ, so a parent moved or replaced after the screen loaded is never
  saved unseen. The text stays a draft, and the view shows the new parents for the next click.

  Decided (2026-12-13): a saved parent folder is not compared. If someone moves the saved folder
  that holds a draft (a normal, confirmed move) and the owner then saves or accepts the draft, the
  new file is created in that folder at its new place. A new file takes its folder's access
  (restricted and workspace scope, `files_move_cohorts.ts`) and has no link of its own. So it gets
  exactly the access its siblings in the folder already have, and it can end no link. The mover saw
  the move box for that folder. Dropbox and Google Drive behave the same way: a file saved into a
  folder goes where the folder is now. The private parent check above exists because private
  parents are created by this Save and their moves are proposals that nobody has confirmed yet.
- `copiedFrom` for copy or replace provenance.
- `pendingArchive` for delete intent (bash `rm`): accepting moves the node to Trash; moving a folder to Trash includes its whole subtree, computed at accept time. Setting it clears `pendingMove` — a delete supersedes a move. Setting Delete keeps the content branches for Undo. Accept removes the whole proposal without saving its draft text. Discard restores the content branches as a Modified row. `rm --ignore-read-only` also sets `pendingArchive.ignoreReadOnly`; a later plain `rm` replaces it. See "Read-only" below.
- `createIntent` for a private file or folder. Missing agent write and copy targets stay private until Save. Removing an owned private create discards that private identity and its approved pending work.

Copy Keep both names put `-copy-N` before the first dot and cut the base to fit 255 characters.
They keep compound file extensions. If that extension and the current counter leave no base
character, they use the last dot instead. Move Keep both uses the same transfer rule.

Same-workspace Copy keeps exact image/video links. It does not read linked media or import its
bytes. Missing, hidden, or unready media never blocks this Copy. Readers still check current access.
Cross-workspace Copy maps image/video links through a sealed, paged set owned by the Copy item.
The set only rewrites the copied text, and it retires when the Copy finishes. The proposal keeps no
media set. Only selected, readable media is copied to the other workspace. Any other link stays
unchanged as a kept-link row, and it grants no access.
Move keeps its media proofs on cohort content. Review headers and proposal remainders keep no media set.
A copied document saves like any other document. A missing or changed image stays as a link and
never blocks Save, like Notion and Google Docs. We chose this because blocking a whole Save for one
image surprised users, and readers already check access on every view.
Bulk Review still joins a document with the media selected in the same Review (see Review runs).

There is no separate source-removal review. Saving a Copy never changes its original.
Completed proposals need current destination access for human Review and Save, not access to the
old source chat. New copies use destination read access; replacements keep destination access.

Move-only docs have no `content` object and use `size: 0`. Private creates and proposals with a move or delete may remain when the three content states match.

# Trash Requests

**Keep Trash requests separate from file drafts.** A request asks to act on the original
saved item after approval. It does not create a draft copy, reserve a path, change Bash
reads, or make normal writes depend on approval. This keeps Restore and later edits
independent. `rm` never silently cancels a request; the agent uses `trash cancel ID`.

`files_trash_requests` holds Restore, Delete permanently and Empty requests. Each has
one Pending row. Restore and Purge pin the node and its exact delete. Restore keeps
the node ID, history, comments and links. If it is live, gone, deleted again, or its
name is taken, approval does nothing and records the reason. Folders do not merge or
replace. Normal Trash UI restore choices stay unchanged.

Waiting rows offer Accept and Discard. Accepted rows show queued/running state and
their Activity. Running rows offer Stop. Stop keeps completed work and waits for
repair before the result is final. Finished rows keep the outcome until Dismiss or
idle expiry. Another attempt needs a new request; accepting twice cannot repeat it.
Discard affects only the request. Actual Purge still removes old drafts through the
normal purge job. Lost source access hides its path and outcome details.

Requests have a separate paged stream and one exact count per owner/list key. Combined
Pending counts include requests in Files, chat and phone views. Content counts still
have their existing 500-row bound; the display adds the exact request count before
the `+`. Source choices merge and deduplicate the request and ordinary draft streams.

Bulk review acts on loaded eligible rows. An approval batch claims request IDs in
bounded pages. For a mixed selection, its Seal seals the ordinary review in the same
transaction. It waits for that review's Activity to finish, then runs Restore, Purge,
and Empty in that order, by request creation within each group. A draft save or Restore
that does not fully succeed blocks later destructive requests in that batch. Other
restores can still finish. A queued Restore that finds nothing left is a no-op, not
successful recovery. Empty pins one live folder by id. Null means the workspace root.
Pending shows the current folder path. The job checks the folder and Can manage again.
Only direct deletes already in that folder's Trash at approval count. Entries added
later stay there, even when their delete started before approval.

`convex/files_trash_requests.ts` owns intake, fresh permissions, execution, summaries,
cancel, recovery and cleanup. Jobs reuse `files_archive_runs`; a request's optional
link keeps even an immediate job result until it is copied into the outcome. A
stopped ordinary review is not done until its Activity ends. Append receipts remain
until the batch ends, so canceled requests cannot change the meaning of a retry.
Recovered intake that was never sealed refuses replay. The UI starts a new intake
after that refusal; a lost network reply keeps the same ID while work is uncertain.

Idle expiry waits four hours after both the last change and the owner's visible
activity, like file drafts. A running child is stopped and settled, never deleted
under its queue. Abandoned intake releases claims in pages. Both account cleanup
paths and workspace cleanup drain requests, batches and summaries. Workspace cleanup
does so before Trash jobs. The [deletion spec](../data-deletion/SKILL.md) owns retained
archive completion proof for a delayed, approved Empty.

# Data Model

Saved file facts stay shared. Owner rows represent real pending changes and their effects; do not create a copy of every saved file for each user. For a new derived view, follow "Reads must scale: no scans" in the root `AGENTS.md`, including its storage and write-cost checks. A single pending folder change can affect many descendants, so count those effects explicitly.

Main table in `packages/app/convex/schema.ts`:

- `files_pending_updates`
  - `organizationId`
  - `workspaceId`
  - `userId`
  - `target`: exactly `{ kind: "saved", id: Id<"files_nodes"> }` or `{ kind: "private", id: Id<"files_pending_nodes"> }`
  - `revision`: advances whenever reviewed content or intent changes; `updatedAt` records the last proposal edit
  - optional `content` object:
    - `base`: exactly one of the `new`, `yjs`, or `asset` variants above.
    - `rootKind`: the stored branches' `plain_text` or `rich_text` shape.
    - `baseStateId` / `stagedStateId` / `unstagedStateId`, each pointing at one sealed `files_pending_update_yjs_states` doc whose pages hold that branch's full Yjs state. Branch bytes never live on the pending update doc itself.
  - optional `pendingMove`
  - optional `copiedFrom`
  - optional `pendingArchive` (`fromPath` display metadata only; the node id is authoritative; optional `ignoreReadOnly: true` is the agent's request to delete Read-only items). `at` is when the delete was asked for. `parentId` is the saved parent, so the draft lists in that folder's Trash. The index `by_org_ws_user_pendingArchive_parent_at` serves the agent's `trash ls <folder>`. `parentId` follows the node: Move cleanup updates it after a Move. Only a Move changes the saved parent of a live item, so the overlay flush has nothing to do here. `trash restore` removes the delete the same way Discard does.
  - optional `createIntent` for private text, stored content, or folders
    Full metadata is owned by proposal ID in `files_metadata_maps`. It stays out of create intents,
    review headers, and cohort proposal headers. Save clones it to the allocated saved owner.
  - optional `threadIds` (contributor set: the chat threads that touched this doc, deduped; agent writes append their thread id, client-driven writes leave the field out of their patches so it survives, and it dies with the doc; unset for client-only docs and rows older than the field)
  - `size` (UTF-8 byte size of the current `unstaged` text, or `0` for a structural-only doc)
  - `updatedAt`
  - `expiresAt`: the earliest time expiry may look at this draft. See "Cleanup And Expiry Model".

Private lifetime and cleanup (`packages/app/convex/files_pending_nodes.ts`):

- Every private node has one proposal. Its owner, parent, creation generation, and structural revision stay on the node. Its create intent, content, contributors, and idle expiry stay on the proposal.
- Direct Discard checks the exact proposal ID and revision before any writes. A ready child or another chat's child outside the reviewed set returns `needs_review`. A pending move into the folder also needs review. The direct transaction checks up to 256 private nodes; larger sets use bulk review.
- Closing the generation hides the approved subtree at once. Each node gets a durable `files_pending_node_cleanup_tasks` doc. Cleanup removes the proposal indexes, retires its states, hands assets to the deletion ledger, and expires its batches. It keeps the node until its batches, states, and discarded children are gone. Node slots release only after node deletion.
- Each cleanup task owns exactly one scheduled job. The task stores `scheduledFunctionId` and `nextAttemptAt`, and the job takes only `privateNodeId`. A job exits when the task is gone or when `nextAttemptAt` is still in the future, because a newer job then owns the task. A job that reschedules itself never cancels its own id: Convex would then also cancel the job it schedules next. Code that moves a task from outside its job cancels the old job first.
- A node waiting on a batch, a state, or a preparing transfer item polls every 60 seconds. A node waiting only on discarded children schedules a 15-minute safety-net run. When the last discarded child is deleted, the child's job wakes the parent task at once, so a deep folder chain clears in one job per level instead of one delay per level. A node with 16 or more hidden active children closes the next 16 in a new job at once.
- A 15-minute cron restarts tasks whose `nextAttemptAt` is more than 15 minutes in the past. It cancels the old job before it schedules a new one, so a busy scheduler can never collect duplicate jobs.
- Expiry removes private leaves first. A private folder with a live child, or with another draft
  moving into it, gets `needs_review` from Discard. The expiry job then retries it every 60 seconds
  until the child is gone. No whole-tree scan is needed.
- `files_pending_holds` keeps exact proposals alive for active Copy and review jobs. Roles separate
  source, destination parent, preparing output, ready output, and review. Private identities also
  pin their creation generation. Holds delay expiry only; they grant no access or write permission.
  A selected source folder protects its private descendants during discovery. A retry's later
  manifest pages stay protected until their new holds are installed.
- Retry pins each completed output's exact proposal ID, private creation generation (or null),
  and replacement asset (or null). Later edits or renames of that proposal keep its hold.
  A different proposal or replacement at the same target does not inherit it. Completed retry
  items keep this pin; an item selected for a fresh attempt clears it.
- Ready output and retained review work get four hours from producer completion. The producer
  stores that fixed deadline once. Release pages move the draft's `expiresAt` to it before removing
  holds, and never move `expiresAt` earlier. History retains the producer until release ends.
  While a Move owns the workspace view, release keeps the exact hold and resumes through
  `files_move_waiters` after repair. Expiry retries that workspace after 60 seconds.
- A published parent resolves through its owner-scoped saved receipt; Discard does not remove that saved identity. Daily receipt cleanup keeps the private identity for seven days and while any child, proposal, copy source, state, batch, review item, transfer item or parent, or a Bash shell's cwd still refers to it. It pages past retained identities so they cannot block later cleanup. Removing the unused private identity and receipt never removes the saved file.
- Every private Save records `files_nodes.publishedFromPrivateNodeId`. Read-only target lookup can use this indexed origin after private cleanup, then checks the saved file's current ACL. Private mutation lookup remains strict. Old chat links therefore survive Save, rename and move without granting access.
- Copied-folder receipts can carry `copiedReadOnlyDecisionId` and `copiedPath`. Only Save may use this proof
  to finish a child under its unchanged copied parent. Check owner, private generation, structural
  revision, saved origin, frozen path, exact decision ID, and current ACL. Normal editing and new-child
  creation inside the saved folder still obey its Read-only flag.
- A new draft under a trashed saved parent has a narrow recovery read. It requires the owner,
  live membership, and current read access to that saved ancestor. Pending and the private detail
  view expose Copy/Download, the expiry date, and an `Open folder in Trash` link. A user who may
  restore the folder does it there. Save stays blocked, and the toolbar says to restore the folder.
  Missing, purging, or unreadable ancestry does not become export access. Normal path/search,
  agent traversal, editing, and media signing do not use this recovery exception.
- Producer outputs use `files_ingestion.prepare_file`, `finalize_file`, and `abort_file`. Each file is its own commit. The trusted writer accepts at most eight files and 8 MiB per call, including empty files. It uses canonical Files paths such as `/reports/output.bin`. It checks strict paths, access, policies, depth, and node quota before allocating content. Stored finalization repeats the path check and uses bounded suffixes to avoid saved and private occupants.
- `files_ingestion_receipts` binds one actor, tenant, and request ID to the path, MIME, byte count, SHA-256 digest, and text shape. A 30-minute preparing receipt owns one attempt token and its asset or initial text batch. The same attempt can recover a lost prepare reply. Another attempt gets `in_progress` and no resource IDs. Finalize adopts the content and completes the receipt in one mutation. Completed and aborted receipts stay for 24 hours. Indexed cleanup handles at most eight receipts per pass. Completed receipt expiry never deletes its file.
- Stored content uploads before finalization. Valid editable text uses the normal initial private batch and sealed state family. It stays Preparing until the text and receipt commit together. The writer chooses its text shape from resolved MIME before creating the draft. Unsupported, invalid, or over-limit text stays as exact stored bytes. Generated Markdown with over-cap frontmatter also stays stored; normal uploads instead convert, and the index worker indexes all of their frontmatter.
- Stored producer output checks paid plan, declared size, and `stored_file_bytes` before allocation. Copy preparation checks the captured source's size before creating a private placeholder. Save uses the pinned payer, counts actual published bytes once, and emits `file_upload`. Text Save keeps `file_save` and works when the stored-file cap is full. Discard adds no upload charge.
- Agent downloads from a web browser command use the same writer. A cloud `browser run` turns each download of a successful run into a file at `/.system/downloads/<name>` in the current workspace, with the name from `files_normalize_browser_download_name` (special names get `-download`, for example `agents-download.md`). They join the emitted files in one call, inside the same eight-file/8-MiB limit, and become normal pending creates with bounded suffixes. The command checks each download first and drops only a bad one, because the writer refuses the whole list for one bad path. Ask mode refuses them like emitted files. A human download saved from the viewer is not a proposal: it is a normal upload node (see the `cloud-browser` skill).
- Generic ingestion checks current user, membership, plan, destination access, policy, and byte holds. Chat doors add Agent mode and current thread access. Browser doors add source and lease checks. These checks run again inside fresh finalization. Completed retries check current file access and return the current target without rerunning a producer gate. Abort skips completed work. It retires only its own unchanged draft and unused parents. New edits or dependent children survive. Asset holds remain until exact-key deletion settles after the last possible PUT.
- `files_nodes_content.get_file_read_data` resolves the caller's pending view. Stored replacements use their held asset; pending deletes and preparing content are unavailable. It pins the target, asset, MIME, path, proposal ID/revision, and private generation. Old private links follow Save and then use current saved-file access. Ready private downloads require a cleared `unfinalizedExpiresAt`, a held byte reservation, and the exact active proposal. All outputs keep normal four-hour expiry and Save billing.
- `get_file_pending_target` and pending rows return `requiredParents` in root-first order plus `canAcceptWithParents`, and `savedParentId`: the saved folder the pending chain hangs from, `null` at the root. The header breadcrumb builds its saved crumbs from it. UI shows those folder paths before connected Save and submits their exact proposal IDs/revisions with the file. It never silently selects siblings.
- A private folder draft that holds at least one active child draft is not a change of its own, like in Git: saving the child creates the folder too. `files_pending_overlay_db_pending_update_is_listed` (`server/files-pending-overlay.ts`) decides which proposals are listed. It checks that the private draft is still active, and that a folder draft holds no active draft (one indexed read on `files_pending_nodes.by_organization_workspace_user_parent_state_name`). The overlay flush writes one `files_pending_list_rows` doc per listed proposal and list key: `"all"`, plus `"own"` (no `threadIds`) or each chat id in `threadIds`. It also keeps one `files_pending_list_keys` doc per list key for the chat dropdown. The Pending list, its count, the tab badge, and the chat strip counts all read these rows, so they always agree. The folder stays hidden under every source, even when its child came from another chat. When its last child draft is saved or discarded, the folder shows as its own row again.
- `list_files_pending_updates` pages the rows of one list key, newest change first, at most 5 rows per page. A row has only stored fields (`target`, `pendingUpdateId`, `revision`, `threadIds`, `hasReadyContent`) from one `db.get` of the proposal. It never resolves a path or checks access. Why: one row's path and access can cost about 1,300 reads (a trashed draft 255 folders deep), so 5 rows would not fit in one query. Each shown row loads its own details with `get_file_pending_target`, so each row has its own read budget. A row past that budget throws its read-limit error, and only that row shows `This change is too deep to load here. Open it from its folder.` A row whose view is null shows `Draft unavailable`. The query asks for a split before any proposal read when a page holds more than 3,000 rows (a reactive rerun has no row cap). A bad list key gives an empty, done page. Page both Pending lists with `useFilesPaginatedQuery` and `reportViewChange: true`. On `viewChanged`, wait for the next workspace Move view. See [saved pagers](../files-explorer-tree/SKILL.md#data-path). `get_files_pending_updates_summary` reads at most 501 rows, so the count shows `500+` past 500. `list_files_pending_sources` pages the dropdown's list keys, newest change first, without `"all"`.

Bulk review (`packages/app/convex/files_pending_update_runs.ts`):

- One review lane runs per user/workspace, separate from transfer admission. A different busy request returns the active run and Activity IDs. Preparation uses the same two-worker Workpool component as transfers. Each unit keeps its Workpool ID so Stop and retries cancel queued work after fencing publication.
- The run stores reviewed proposal IDs, revisions, source placement and selected content state IDs
  in pages of 100. Accept has no total selection cap. Bulk Discard still accepts at most 10,000 changes.
- Intake also pins the saved destination parent's path. Planning keeps that original path.
  Header preparation checks the parent's saved BEFORE path, even when that parent moves in the
  same group. An outside parent move needs a new review.
- `files_pending_update_plan_producer.ts` builds the Accept graph in native indexed pages.
  Accept units use `cohort`. Discard units use `atomic`. Only Discard uses the run's small
  `plan` state. It has no Copy phase or per-item dependency cursor.
  The Accept producer uses the frozen review input, exact path facts, private parents, moved parents, replacements
  and prepared media links. A changed proposal needs a new review. An unselected affected proposal
  is reported, never added to the selection. Connected cycles form one publication group.
  Independent groups run in dependency order. No group must fit in one Convex transaction.
  In non-final walks, an ordinary private item links to its selected ordinary private parent.
  Both stay in one publication group. The parent's own source walk checks the remaining ancestors
  and errors for both. Copy walks keep all their ancestor links. Final walks always check the full
  final parent chain for folder cycles.
  Planning waits for running saved-path repairs. An unrelated Copy awaiting a conflict does not
  block it. Exact unselected proposal IDs stay in the existing review hint after a later failure.
- Every Accept group uses `files_move_cohorts.ts`. The worker reserves inputs and names, stages
  saved headers, content, search chunks and every owner's pending overlay in small transactions.
  One transaction joins small exact work after flushing derived writes and checking its budget.
  A new group starts that work in the accepting transaction. A ready empty folder can publish
  before the request returns. Only initial cohort work uses a one-quarter join budget.
  Nested joins use the same budget as their outer call.
  Background calls keep the one-sixteenth budget.
  Both check all seven metrics after flushing. Tests include the final flush and keep 25% free.
  Owner work probes exact empty ranges before paging. Private-child, list-row and list-key ranges
  with at most eight small docs can finish without a native page. A ninth doc sends the whole
  range through native paging. Resumed pages also stay native. Other non-empty owner ranges keep
  native paging, with byte limits for metadata and fields. These small steps join only while the
  shared budget allows it. Ordinary native pages run through the lean `files_move_pages` queries.
  Each child has one page journal and shares the parent's transaction, writes and seven budgets.
  The parent keeps all writes and flushes. It checks the shared budget after each page unit.
  A private `paged` result ends the local unit. Parent pages and unfinished owner facts end
  the transaction. Review-input pages and media validation still use that parent boundary.
  The facts resolver reports only pages run in the current call. Full facts that finish without
  a page can join. Unfinished facts save their progress and wait for a new transaction.
  No page call uses a stale snapshot. Null-cursor drains see earlier parent tags and deletes.
  Heavy text preparation keeps its own step. `files_move_run.run` loads the content or media
  preparation helper with a literal `import()` only when needed. It calls the action helper
  locally, without another remote action call.
  Prepared content uses `files_move_content.advance_stage`, a wrapped internal mutation.
  It passes the real stage helper into `files_move_cohorts_db_advance`. The same engine checks
  the current step, run generation, actor access, parent run, pins, reservations, node access
  and policy in the stage transaction. It also checks the content ID, cohort fence, attempt fence
  and preparation fence. A stale or stopped request cannot stage content.
  Ordinary saved Move adds no stage mutation call. The ordinary advance and heavy stage call share
  the five-second and 128-call bounds. The worker checks them before another stage call and
  between advances, then hands off. One helper or mutation can take longer.
  These bounds never refuse a selection.
  Before publication, all normal names still resolve to the old saved IDs and content. One small
  transaction selects the complete after view. Physical cleanup then finishes in pages.
  This also serves one change. It never exposes a temporary folder or parking name.
  Saved plain-text chunks stay in their normal ID range when content and Trash identity stay
  the same. Both views read them. Search returns the current node's path and checks its current
  access. Search rows have no path to update during cleanup.
  Unselected owners' pending plain-text chunks and metadata use the same before/after scope.
  They stage in indexed pages before publication. Their proposal headers stay unselected.
  Exact proposal reservations select the content view until cleanup restores normal indexes.
  Exact source reservation reads share a Promise within one mutation. Reservation writes clear
  it before and after the write. Each new step still checks current access and capability fences.
  Existing parent folders that keep their placement do not collect unrelated drafts. Changed
  sources still collect affected owners, including drafts inside a moved folder.
  Ordinary writes stay allowed until Move captures that exact saved item. Restore has the exact
  content permission described above. Capturing a saved folder
  closes only its direct child and proposal membership. It does not lock its saved descendants.
  Content edits to an existing, uncaptured draft can continue. Creating, removing, or moving a
  proposal checks its physical parent and its old and new destination claims before any write.
  This includes Save, Discard, expiry, Copy replacement, and account cleanup. A busy result keeps
  the proposal and its children intact. Private folder holds still cover their private subtree;
  that check stops when it reaches a saved parent.
  Before owner collection finishes for a moved saved folder, the worker closes each saved folder
  below it in indexed pages, including trashed folders. It uses the existing work queue and
  source holds. A short page is not the end unless the database says it is done. Stop and repair
  drain those holds through the normal cohort cleanup.
  One node's empty owner ranges share a step through exact `first()` checks. Empty child ranges
  and empty metadata or plain-text side ranges use the same rule. Each step uses
  at most one paginated query. Any paginated page ends the step, including an empty cursor tail,
  even when those owners are already known. Receipt pages keep their own step too.
  Owner cleanup also shares empty table and view ranges through exact probes. It ends the step
  after every paginated page or unfinished abort-range completion.
- Saved metadata side steps read at most 64 docs with a 1 MiB source-byte page. The write guards
  reread old docs, so the count alone is not a byte bound. Tagging, finish and abort drain exact
  view ranges without storing metadata-key cursors. Owner field joins stay at eight docs and keep their source docs.
  They use the metadata identity/view indexes without `fieldPath`, so even a large key gives
  a short stored cursor. Before joins and owner cleanup use the same byte page.
- Private direct Save uses this same review flow. Its immutable parent-chain input is saved with
  the run. A worker appends one reviewed item per transaction, then seals. A lost browser reply
  or interrupted upload can resume. The UI opens the existing Save Activity for a queued reply.
  The first request points to its latest attempt. Active and successful replies reuse that attempt.
  A new Save after a terminal refusal starts another attempt, with one point read and no history scan.
  A partial private Save leaves its remaining proposal on the new saved identity. The AFTER overlay
  uses that saved target. The old private identity stays only as a publish receipt alias.
  Exact path reads treat that alias and the saved slot as one node, even before cleanup closes the private node.
- A Discard item can carry `onlyIfEmpty: true`. It is for a hidden parent folder that Pending `Discard all` sends with the shown drafts. An unselected draft inside it does not block the run. Planning puts these folders after the other Discard roots, deepest first. `commit_unit` discards the unit's saved proposals first, then removes such a folder only when it has no active child draft and no draft move into it; otherwise it keeps the folder.
- `files_pending_review_versions` is the owner's pending-change clock. The normal path seals each unit against the run's current clock. An outside edit enables `revalidateRemaining` for the rest of the run. Every later unit then checks its original IDs, revisions, content states, paths, and dependency scope in pages, even after an earlier unit's own commit advances the run clock.
- `files_pending_review_fact_state.structureRevision` is the workspace's saved-tree clock for review
  plans. The plan producer pins it for 10 minutes (`files_pending_review_facts_db_pin_structure`) and
  renews the pin only when 5 minutes or less are left. The plan restarts when the clock moved. A
  saved-tree change advances it only while a pin is live, so parallel saves with no review plan do
  not all write this doc. A pin after a lapse, or a renewal within 60 seconds of the end, advances
  the clock first, because changes may have skipped it. `files_pending_review_versions` still
  advances on every proposal write.
- `files_pending_review_fact_state.pendingJobCount` counts the workspace's overlay jobs with
  `reviewFactsPending` (every kind except `place_fields`, `saved_scope` and `saved_places`). The job insert adds 1,
  and `files_pending_overlay_db_delete_job` subtracts 1. While it is above 0, the plan producer
  waits and polls. A counter-only wait can expire. Move and subtree waits renew the deadline,
  so do not promise a fixed timeout. Data deletion uses the same job delete helper to keep the
  count correct.
- Every preparation step checks current membership, its lifetime, the parent run and access clocks
  in its own transaction. The final switch checks the same proof. Changed access or input aborts
  unpublished candidates and returns `needs_review`. Completed groups stay saved.
  Move joins exact selection, normalization and planning work while the flushed transaction
  metrics allow it. Each joined step repeats the current checks. Copy keeps its existing step
  boundaries. One joined cohort call reads its five actor facts once, after admission. The
  actor checks still run at every step. A new transaction, including `advance_stage`, reads
  those facts again. Node access, policy, receipts, clocks, parent progress and Stop checks
  keep their current reads.
  An empty indexed restricted-root range needs no native page. Ordinary child pages can share
  a transaction while its budget allows. Selected item, child and replacement producers queue their
  saved subtree ranges directly. The publication step commits the after view and next repair
  step together, then returns. Physical repair starts in a fresh transaction and keeps the slot.
  A saved Move or Rename keeps content unchanged. After owner discovery finishes, it stages
  its one transfer item and goes straight to side indexes. Review and Save still prepare
  selected content and media before side indexes. Both paths keep final validation.
- Private subtree Discard checks the selected descendants in pages, then fences the approved roots in one small transaction. The unchanged unit clock protects that checked set. Activity counts the full unit when the roots close; cleanup continues after Stop. Discard's other final transactions count their reads, writes, bytes, and query ranges and roll back as `review_too_large` before exceeding the supported budget.
- Before the switch, each Save group checks its full cost for the pinned payer. Folders, moves,
  unchanged text and replaced occupants add no charge. Private quota changes settle once at the
  switch, even above the cap, so a partial Save still works when private storage is full.
  Candidates have separate storage owners and do not consume the ordinary one-Save
  preparation headroom as one huge request. Abort keeps the original private resources.
- A replaced occupant's own selected change only settles. Cleanup drops its draft text and
  releases a staged whole-file copy to the deletion ledger, like Discard.
- Every selected content candidate seals before the group's media proof starts. This keeps a
  selected replacement's final asset available even when its document was prepared first.
  Media proof comes from the exact prepared text. Ordinary embeds join and prove only media
  selected in the same Review. Other ordinary links stay text, even when broken or not saved.
  Readers still check each media file's current access. A one-item ordinary Review skips media
  parsing. A larger Review selects refs through exact run-target and private-alias indexes,
  in pages of eight, before creating the proof set. This also checks live links added after planning.
  A copied document follows the same rule. Its selected media saves first, in its own unit,
  and other links stay text. Each page checks current access and the exact asset version. Selected private media uses its exact after
  receipt. Private embed URLs keep their existing form after Save. The switch checks sealed proof
  for the current text digest, proposal revision, selection and group attempt. A proof whose
  accepted text has no embeds needs no version check.
- Real planning and preparation progress refresh the idle deadline. Waiting for another Move or a
  folder-wide job (Restrict, folder protection, Move to Trash) refreshes it too, because that job can run
  longer than the deadline. Other waits do not. Repair after the switch and abort repair also keep
  the Activity alive, but never move an agent's fixed deadline. A deadline that already passed is
  never moved, except while waiting for a Move or a moving publication queue.
- A Review group waiting in the workspace publication queue stores the ticket just before its own
  in `queueWait`, and its first look always records the wait. A unit that takes a new ticket commits
  it alone, like a Move root (see `files-explorer-tree`): it records its own ticket in `queueWait`
  and schedules its `advance`, which looks at the queue. It never reads the first ticket on a
  poll, because each index publish deletes that ticket (see the Move queue rule in
  `files-explorer-tree`). Before timing out, its own `advance` reads the first ticket (the expiry
  crons only schedule that `advance`) and asks whether the job that holds the queue did work: the
  job in the workspace slot, or the first index run while the slot is free. An index run took a
  step, or a Move or Review group took a step that did not fail (a failed repair retry is not
  work). A new ticket, a new job in the slot, or such work renews both the Activity and unit
  deadlines. The rule is the same for every job at the front, as for a waiting Move (see
  `files-explorer-tree`). The first check on the same ticket records its step. If the job that holds
  the queue does no work for another 30 minutes, the Review times out. The notice says
  `waiting_for_index` for an index run and `waiting_for_move` for a Move or Review: the job in the
  slot, or else the job of the ticket just before its own. When the Review's own ticket is first
  and the slot is free, it shows no wait notice. Queue wakes, Move releases and recovery share one scheduled advance.
  Every unit of one Review takes its ticket at the place of the first unit (`queueOrder` on the
  run), so a Review with many units waits behind the queue once, not once per unit. Index work for
  files saved during a long Review waits for the whole Review.
  A Review gives up its ticket while a folder repair runs and takes a new one afterward, at its old
  place. Once admitted, the group keeps its ticket through its own repair.
- A review that waits for another Move does not poll. It parks in `files_move_waiters` with its
  fence, and the Move's release wakes it once. For a Review without a ticket, the Activity sweep
  moves its deadline while it is parked instead of stopping it, review recover neither restarts it
  nor counts a planning attempt, and the wake moves the deadline again. A Review with a ticket
  follows the queue rule above, also while parked: it times out when the job at the front does no
  work for a whole deadline. If the wake
  was lost, recover resumes the review, and the Activity sweep resumes a parked run whose Move
  already ended. Folder protection waits for a Move the same way. Waits for a folder-wide job or
  for overlay jobs still poll: 100 ms first, doubling to 5 s while nothing changes.
- Each group stores its current scheduled run ID, step and generation. Each delivery checks that
  generation before changing a step or resuming preparation. The generation changes at handoff or
  replacement. Review kicks leave a pending or running owner alone. The existing ten-minute Move
  group recovery cron visits idle groups in full indexed pages. It checks the exact scheduled job before
  restarting a dead owner. A recovery kick does not renew deadlines or restart healthy preparation.
  A failed repair step waits for its delayed try (30 s, doubling up to 1 h); "Try again now" starts a
  new generation.
- Stop aborts an unpublished group. A published group keeps its after view and completes physical
  repair before releasing reservations. Recovery resumes the exact fenced step. User and workspace
  purge wait for that repair before removing the run or its holds.
- A failed repair step (after the switch, or abort repair) keeps the slot. It tries again after
  30 s, and the wait doubles up to 1 h. A good step resets it. Other wakes do not try it early,
  and the group and Activity deadlines cover the wait. The group keeps `repairFailureCount`,
  `repairNextRetryAt` and `repairLastError`. After 8 failures in a row it logs `Move repair stuck`
  once. A payer doc deleted after the switch does not block repair: the item gets billing state
  `payer_missing` and no billing event.
- After 3 failures in a row of a published group, the starter's Activity gets `errorCode: "move_repair_stuck"` and a
  fixed message, and loses Stop. `Try again now` clears the wait and runs the same fenced step.
  Stop on a review whose group already switched keeps the Activity `stopping` until repair ends,
  then finishes it as `canceled` and releases its proposal holds.
  Review recovery rebinds the exact current graph to the new attempt fence. It keeps all saved
  input, media, walk and graph cursors. Old input replies still fail their attempt check.
- Activity owns the seven-day review history. Child graph docs drain before the plan. Completed
  group docs stay until their parent history is gone and delayed storage resources have settled.
  Deleting the parent run starts cleanup for its groups. The group recover cron also pages through
  every due completed group. An Activity history cleanup pass that deleted nothing ends its chain.
  The daily cron starts the next one.

Paged pending-state storage (`packages/app/convex/schema.ts`; shared helpers in `packages/app/server/files.ts`):

- `files_pending_update_yjs_states` — metadata for one branch state (one role: `base`, `staged`, or `unstaged`), with the same tagged `target`. A full Yjs state can be larger than one Convex value, so it never travels or stores as a single value. The `owner` union says who deletes the family: `active` states belong to a pending update, `temporary` states to an operation batch, `transfer_capture` states to a Copy input, `cohort` states to a staged Move or Save candidate, and `retired` states to a cleanup task. Temporary states expire. Cohort states stay until the group finishes or aborts. Each state records `lineageGeneration` (unset for a file with collaboration off), `sealed`, `pageCount`, `totalBytes`, and `digest`.
- `files_pending_update_yjs_state_pages` — the bytes, in non-empty pages of at most `files_MAX_YJS_WIRE_BYTES` (930,000 bytes), contiguous by `pageIndex` from 0. A state holds at most 5 pages, which covers the 4 MiB state cap.
- `files_pending_update_state_cleanup_tasks` — durable cleanup task for a retired family. A commit re-owns the previous states to a task doc instead of deleting pages inline; a bounded scheduled continuation drains pages, states, then the task.
- `files_pending_update_operation_batches` — one in-flight upsert or rebase per user and tagged target. It captures the expected proposal ID and revision, or null when no proposal exists. Saved targets carry `expectedPendingContentVersion` from the original input read, including when batch creation happens later. Private targets use null and capture creation generation and structural revision. Staging, sealing, and adoption refuse changed targets. A batch expires after 30 minutes, and a new create by the same user takes over a batch idle past 2 minutes (`lastActivityAt`, refreshed by page staging, text-input staging, and the seal).
- Agent text batches also store `agentSource`: the chat, creator, source membership, and captured membership lifetime. Batch reads and final adoption recheck that source and its allowed destination. Bash text/folder creation and `edit_file` carry this source. A finished proposal is independent: human Save creates its own batch and does not need the old chat. Non-agent batches have no `agentSource`; this is a caller distinction, not an old-schema fallback.
- Agent Trash proposals and Added-draft removal carry the same `agentSource` into their writing transaction. Removal refuses an ended source membership, including after re-invite. This check does not attach a lasting source-access rule to finished proposals.
- Agent preparation and proposal readback carry `agentSource` too. A rebase creates its own source-bound batch, so revocation during preparation cannot update a home proposal. Human Review and Save keep their own destination checks and do not depend on the source chat.
- `files_pending_update_text_inputs` — one staged text value (role `staged` or `unstaged`) per batch, with its batch's tagged target, so no registered call carries two large values at once.
- `files_yjs_trusted_update_stages` — one server-built Yjs update staged ahead of its commit (pending accept, public fill, snapshot restore), so the commit call carries only ids and one bounded text. 30-minute TTL, except `public_fill`: 5 minutes. A `public_fill` stage holds no private storage bytes (it lives under a second), so every delete path (consume, replace, retire, expiry sweep) skips the release for it by `stage.kind`. The other kinds keep their holds, and releasing a deleted stage without a hold throws.

The digest is two FNV-1a 32-bit passes joined as hex (`files_pending_update_yjs_state_digest` in `packages/app/server/files.ts`). It is not cryptographic; it only detects a torn or mixed page family when a state is reassembled.

Unified exact text chunk table:

Five tables serve these reads. Saved files and drafts share `files_text_chunks` for exact text. Each has a separate table for full-text search and a separate table for metadata. Saved docs require `fileNodeId` and may carry `yjsSequence`. Draft docs require tenant IDs, `target`, `userId`, `pendingUpdateId`, and `proposalRevision`. Move and cleanup helpers use the saved file index and the draft target index. The caller can read retained draft entries while access and the indexed revision still match. Review replaces those entries when it prepares the draft.

- `files_text_chunks`
  - `organizationId`
  - `workspaceId`
  - committed `fileNodeId` or pending `target`
  - `sourceKind: "committed" | "pending"`
  - required `userId`, `pendingUpdateId`, and `proposalRevision` for pending docs
  - optional `yjsSequence` for committed docs
  - `chunkIndex`
  - `textId` points to the original text in `files_text_bodies`. Each body holds at most 16,000 UTF-16 units.
  - `startIndex` / `endIndex` / `lineStart` / `lineEnd` / `chunkFlags`
  - committed yjs-sequence indexes and pending-update indexes for exact reads and regex scans

Saved and draft full-text search tables:

- `files_plain_text_chunks` for saved rows and `files_pending_plain_text_chunks` for draft rows
  - `organizationId`
  - `workspaceId`
  - committed `fileNodeId` or pending `target`
  - `sourceKind: "committed" | "pending"`
  - required `userId`, `pendingUpdateId`, and `proposalRevision` for pending docs
  - optional `yjsSequence` for committed docs
  - optional `archiveOperationId`
  - `chunkIndex`
  - `plainTextChunk`
  - `startIndex` / `endIndex` / `lineStart` / `lineEnd` / `chunkFlags`
  - `hasChunkBelow`. Search returns `hasChunkAbove` when `chunkIndex` is greater than zero.
  - each search index filters by tenant, Move view, archive state and the requested space. Draft search also filters by user.
  - committed replacement, pending replacement, and scope patching indexes

Saved and draft searches each rank their own rows. Each space has a separate 1,024-hit window for each stream. Warn at the raw limit even when only one file remains visible. Exact relevance order can change. Search checks access and visibility first. It gets the path from the file or draft. It reads the original Markdown between the hit's start and end offsets, including text on the next page when needed. Saved hits use their saved content head. Draft hits use the proposal, its effective revision and the visible Move view. Plain-text regex search reads line numbers from its saved or draft search table.

**Known limit.** After an edit to a draft over about 150 KB, stale rows can fill the draft search window and hide a current hit for a few seconds while cleanup runs.

Markdown frontmatter metadata docs:

- `files_metadata_docs` for saved fields and `files_pending_metadata_docs` for draft fields
  - field docs use `docKind: "field"` and support existence search, including fields whose value is an object, array, unsupported value, or otherwise only searchable by existence
  - value docs use `docKind: "value"` and support one searchable primitive value per field value
  - `organizationId`
  - `workspaceId`
  - committed `fileNodeId` or pending `target`
  - `sourceKind: "committed" | "pending"`
  - required `userId`, `pendingUpdateId`, and `proposalRevision` for pending docs
  - optional `yjsSequence` for committed docs
  - `treePath` for search. The visible node or draft place supplies the display path.
  - optional `archiveOperationId`
  - `fieldPath`, currently `frontmatter.*`
  - optional `valueKind: "string" | "number" | "boolean" | "maybe_date"` for value docs
  - one `searchValue` with the type named by `valueKind`. A `maybe_date` value stores milliseconds since the Unix epoch.
  - a date-like string value is indexed twice: the normal string value doc plus one `maybe_date` companion doc
  - committed replacement, pending replacement, and scope patching indexes
  - saved metadata uses `by_org_ws_source_archive_docKind_field_value_tree` for workspace reads and `by_org_ws_source_archive_docKind_field_scope_value_tree` for reads within one access area. Both keep dates separate from numbers.

Frontmatter caps: there are two, both in `packages/app/shared/files-metadata.ts` — `files_metadata_MAX_FRONTMATTER_FIELDS` (128 distinct fields) and `files_metadata_MAX_FRONTMATTER_INDEX_DOCUMENTS` (512 index documents; fields plus values, `maybe_date` companions included). The pure preflight `files_metadata_preflight_frontmatter` counts both. All three pending commit mutations (upsert, rebase, save-partial) run `files_pending_update_check_frontmatter_caps` BEFORE any canonical write and return the visible `Too many frontmatter fields` `_nay`; the calling actions answer it by retiring the staged batch. The throws inside the metadata insert helpers in `packages/app/convex/files_metadata.ts` stay as impossible backstops only. The caps exist because each field becomes one or two metadata doc inserts in the same transaction, and the 900 KB content cap alone would allow thousands. Frontmatter indexing is `rich_text`-only: a pending `.yaml` file that starts with `---` is never frontmatter-indexed.

Date-like frontmatter strings: a string shaped like an ISO date (`YYYY-MM-DD`, optionally with a time) also gets a `maybe_date` value doc holding its epoch-milliseconds timestamp, so the agent can range-filter dates that YAML keeps as strings. The shared recognizer is `files_metadata_parse_maybe_date` in `packages/app/shared/files-metadata.ts`. Extraction and `meta search` range-bound parsing must use that same recognizer, or a query bound could ask for timestamps the index never wrote. Only files saved after this feature landed have the companion docs; there is no backfill, so an older file stays string-only until its next save.

Value docs are bounded by the 512 index-document cap above: array items add one value doc per distinct item, and a date-like string adds a second `maybe_date` doc, so one field with a long array can blow the cap on its own. Committed materialization must not throw inside the workpool (`maxParallelism: 1`, infinite retries — a throw would retry forever and block every other file). So it saves over-cap frontmatter like any other text, and the background index worker indexes all of it in pages. See the `file-metadata` skill.

Saved-sequence marker table:

- `files_pending_updates_last_sequence_saved`
  - `organizationId`
  - `workspaceId`
  - `userId`
  - `fileNodeId`
  - `lastSequenceSaved`
  - `updatedAt`

Expiry tables:

- `files_pending_update_expiry_checks`: one doc per organization, workspace, and user that has drafts.
  - `organizationId`, `workspaceId`, `userId`
  - `nextCheckAt`: when the one scheduled expiry job runs
  - `scheduledFunctionId`
- `users_last_active`: one doc per user, written by the presence heartbeat.
  - `userId`
  - `lastActiveAt`

The authoritative identity is per user and per file node. Two users can each have independent pending updates on the same file.

# Editable-Text File Scope

Pending updates attach to editable text `files_nodes` docs (`files_node_has_editable_text_content`), in either shape and in both collaboration modes.

Node keys are required. `textKind` records the text shape, including when `collaborationEnabled` is false and live Yjs pointers are null. Blobs and folders have null text and collaboration settings. Pending replacements keep optional `yjsRootKind` and `nonCollaborative`; map those fields explicitly when publishing a node. Snapshots require their saved content type, nullable `yjsRootKind`, and boolean `collaborationEnabled`. Stored snapshots use null shape and false collaboration; stored nodes use null for both. Node Trash markers use null while pending metadata and plain-text chunks keep an absent Trash marker for active content.

- Editable Markdown files (`rich_text`) and plain-text files such as `.json` or `.yaml` (`plain_text`) participate directly in pending review/edit flows.
- Plugin-generated Markdown outputs are ordinary files, so they can participate in pending review/edit flows after the plugin creates them.
- Raw uploaded source file nodes without Yjs ids (stored blobs) do not directly participate in pending content edits today.
- A text file with collaboration turned off has no Yjs document, but it takes part in pending review the same way: the agent's write builds the three branches from the saved text (see "Files with collaboration turned off" below). A move or delete proposal on such a file works normally, because those docs carry no branches. The diff view shows the proposal when the member has one (`FileEditorDiff` with `nonCollaborative`), and otherwise the member's own unsaved edits against the committed text (`FileEditorDiffNonCollab`; see the `files-editable-text` skill).
- Uploaded source paths do not alias to generated outputs; pending edits attach to the exact file node being edited.
- Move-only and delete-only docs can represent folders and non-content file nodes. Those docs do not carry Yjs branches.

# End-To-End Flow

HTML Preview can read the member's retained `unstaged` branch before Accept or Save, even after the saved content changes. It never calls review preparation or writes proposal content. The saved file must still support HTML Preview, and the retained branch must use `plain_text`. A plain-text branch alone does not prove it was HTML. A local modified Diff pane is also Proposed changes; the staged pane is not Saved. Preview keeps its selected source and frozen text until Refresh. If that source disappears, it stops the frame and asks for another source instead of silently showing Saved. See [files-editors](../files-editors/SKILL.md#file-view-dropdown-and-html-preview) for the editor lifetime and draft getter rules.

Workspace AGENTS.md and skills use the same current-user pending content and paths as ordinary file reads. Startup discovers skill metadata and root rules. Bash loads whole skills and returns rules for the paths it uses. There is no separate saved-only view or activation state. New reads check current access; earlier tool results remain in chat history. See the [workspace skills spec](../ai-chat-skills/SKILL.md).

1. Ordinary file tools in `packages/app/server/server-ai-tools.ts` translate visible paths to committed paths through the current user's pending structural overlay, then read file content through `internal.files_nodes_content.get_file_last_available_text_content_by_path`, an internal action that can fetch committed Markdown from R2. `edit_file.pendingUpdateId` is only a model-provided lookup hint. The tool normalizes it through Convex and treats an invalid value as absent, so the user-and-file lookup can still find the current pending update.
2. That read path overlays the current user's pending `unstaged` branch when content exists. Pending destinations are visible, vacated or replaced paths are hidden, and descendants follow a pending folder move. A move whose path goes through a folder the user can no longer read hides the node, like a pending delete (see "Pending Overlay").
3. `edit_file` and Agent-mode bash shell writes (`bash_DbFilesFs.writeFile`/`appendFile` in `packages/app/server/bash-utils.ts`, reached by `>`/`>>` redirects, heredocs, `tee`, and `touch` on a new path — `touch` on an existing app file is a no-op) go through `files_agent_write_file_text` in `bash-utils.ts`: create an operation batch, stage the one proposed text, then call the ids-only `internal.files_pending_updates.upsert_file_pending_update_internal_action`. Every staged text crosses `db_stage_operation_batch_text_input`, which drops one leading BOM and normalizes CRLF and lone CR to LF (`files_normalize_text_document_input`) before the byte count, so the branch document, the pending chunks, and the stored size all see the same string. A staging refusal retires the batch first so the user is not locked out. The branch is built under the TARGET file's `textKind`, so a shell write or `edit_file` is always a text edit in the file's own shape. A `cp` never gets a branch: it is staged as a whole-file copy that keeps the source's content type and shape (step 2 below), and `mv -f` is a structural replace-move, so neither one parses the text.
4. Agent calls stage no `staged` text, so the backend preserves the current `staged` branch and updates only `unstaged`.
5. `files_pending_updates` creates or updates a doc for the user and tagged saved or private target. A missing agent write target is created in `files_pending_nodes`. Its initial text batch must seal before the draft is ready.

Before reading text for an edit or shell write, the tool calls `prepare_file_pending_update_for_agent` with the acting user's scope and node id. This uses the same preparation as Review, with active membership and file-write checks. It runs before the write batch and needs no owner to open Review. Targeted edits and appends then read the prepared proposal and compute fresh output. Their write carries the base state id from that read. If the base changes before commit, they prepare, read, and recompute once; they never resend old whole-file output. A shell overwrite still replaces the proposed text with the supplied bytes. Preparation failure keeps the old proposal and stops the write.

**Files with collaboration turned off use an asset base.** The pending doc stores `content.base: { kind: "asset", assetId, pendingContentVersion }`. The first upsert builds base and staged from committed text in the file's shape; the agent's text becomes unstaged. A member save makes the proposal stale when `content.base.assetId !== node.assetId`. Ordinary reads and searches still show the owner's retained proposal. Direct stale upserts and Save refuse with `files_PENDING_UPDATE_STALE_BASE_MESSAGE`; tool entrypoints prepare before calling them. Discard removes the content and keeps any move or delete.

Save dispatches to `action_save_file_pending_update_non_collaborative` and `save_file_pending_update_non_collaborative_in_db`. It publishes staged text, stores a version snapshot, and bills one `file_save`. A partial save keeps unstaged work and advances `content.base.assetId`. Text normalization is unchanged: one leading BOM is removed, line endings become LF, and rich text uses its Markdown serialization. Ordinary saves, collaboration toggles, Restore, and accepted whole-file copies preserve other owners' proposals. `mv -f` on a committed file remains a structural replace-move: it moves the target to Trash and moves the source with its own mode and history. A private source uses `pendingMove` only to keep an exact saved replacement claim until Save.

In the UI, a proposal on a file with collaboration off opens in `FileEditorDiff` with `nonCollaborative` and `committedAssetId` (the `assetId` of the editor node `FileNodeView` chose for the route: the selected file, or a folder's README): the editor loads only the proposal's branches, so there is no live-file fetch, no Sync, and no versions button. Save calls the same `save_file_pending_update` and shows "Changes saved". The action result carries `pendingUpdateUpdatedAt` (the doc's `updatedAt` after the save, or null when the save deleted the doc), and the view stays busy until its doc query shows that doc, because the query can deliver the save later than the action result and the reconcile effect would otherwise reload state pages the save deleted. The view exits once the doc is gone (a full save, a Discard, a row action, another tab). These exits replace the current browser history entry, so Back does not reopen the finished review. A failed ordinary branch reload shows "Failed to load the updated proposal. Open it again." and exits. A failed preparation reload keeps the old panes and offers Retry; Retry loads the pages again without preparing an already current proposal. An asset-stale proposal uses the same preparation flow as a marked proposal. The pending row says "Review to update" in its caption and accessible name. Accept explains that Review is needed and sends nothing. "Accept all" skips unprepared content with one explanation.
Saving in the normal editor has no warning about making a proposal stale. The Pending caption and Review status after Save give that feedback.

**Proposals kept across content resets.** Every Restore, Copy replacement, collaboration toggle, and history repair advances the saved file's `pendingContentVersion`. Even a same-shape Restore with no Yjs update advances it. Other owners' proposal ids, revisions, branch states, chunks, contributor threads, move/delete intent, timestamps and expiry stay exact. Ordinary typing, Save, materialization, and Move keep the version. New saved nodes start at 1. Saved-sequence markers carry this version and read as absent after it changes; there is no all-owner marker deletion.

Stale content still counts in Pending. Normal reads and text/frontmatter search use the owner's retained proposal without preparing it. Other people see saved content. Direct upsert, Sync, Save, and their final commits check the original file version, even when no operation batch is needed. Agent edit and shell-write entrypoints prepare first. Diff also watches the current file version when the Yjs head and sequence stay equal. Pending deletes can still be accepted. Discard proposal removes text changes and keeps any pending move or delete. A restore to stored bytes also retains text proposals. Their read-only Review view supports Copy and Discard; saving text onto the stored-byte file is not implemented.

When Review needs fresh branches, it calls `prepare_file_pending_update_for_review` for the current user's exact proposal. Preparation handles a changed asset, live sequence or lineage, collaboration mode, and restore. It reads old branches with the captured source shape, then merges base-to-staged and base-to-unstaged changes onto current text separately. Preparation, client Sync, and collaborative Save share `files_pending_text_merge` in `packages/app/shared/files-pending-text-merge.ts`. Proposed changed lines win overlap; saved text outside those ranges survives. Thus accepted `150` stays `150` over saved `120` or `200`, while unaccepted `170` stays separate. Identical edits appear once. Exact unique moved lines keep their new position; accepted text in a deleted section is restored with its paragraph breaks. An ambiguous mapping, diff-budget, size, shape, or frontmatter failure keeps the old proposal untouched.

Successful preparation builds base from the current target, clones staged from base, then clones unstaged from staged. It projects each merged text into that shared history, seals the pages, and commits only if the source proposal and target still match. The guards include the source revision and three state ids, current access/lock/shape, the original file version, and the exact live sequence-doc id/counter/generation or current asset. The commit retires old state ownership before activating the replacement in one transaction. It stores the current root and base version, updates indexes, and refreshes normal expiry. A no-change result settles under the same checks. Preparation neither saves file text nor bills a file save.

An expanded saved replacement may mix rewritten text with unrelated notes. If the current block has more lines than its old range and the target is unclear, merging refuses. Exact unique old ranges and already-applied proposal text remain usable. Shared letters or words do not prove a target: a note can quote the old text. The refusal leaves saved text and every stored proposal branch unchanged.

The review UI blocks typing, hunk actions, Save, Sync, and delayed draft writes while preparation or a history change loads new branches. It handles mode changes, restores, and another member Save in the same mounted editor. A restore reloads the prepared proposal; it never replaces both proposal panes with restored text. Prepared pages must reach the panes before writes resume, even if an older draft response is still pending. Draft writes, Sync, and Save carry the `reviewedRevision` of the loaded proposal, so they cannot accept a newer version the user has not reviewed. A preparation failure keeps the old text available with Retry, Discard, Copy accepted text, and Copy proposed text. Unsent local typing is kept for copying when panes must be replaced. If Review unmounts, separate accepted/proposed copy warnings keep that text available for 30 seconds. Cleanup also reads live panes, because proposal removal may arrive before the preparation status. Clean or confirmed text needs no warning. Bulk Accept skips unprepared content and explains why.

`get_file_pending_update` returns `currentYjsLastSequenceId` and `currentPendingContentVersion` beside the proposal fields. It reads the selected node and proposal together; these fields are query metadata, not stored proposal data. Private targets have a null file version. Loaded branches use these values instead of separately delivered node props. Review waits until both agree. Live fetches also check their returned document id and file version before Sync merges text or a late Save/Sync refresh replaces the file text in the UI.

An ordinary draft refresh within the same history keeps local typing enabled while persistence, hunk actions, Save, and Sync wait for the branches. Compare local text with the newest confirmed draft; an older query result must not replay its edits. Ending content retires that version, not its doc id: a pending move can keep the same doc and later gain new content.

Public `upsert_file_pending_update` returns `{ pendingUpdate, currentYjsLastSequenceId }` inside `_yay`. Commit, refresh, and no-change mutations return their exact saved result; a remaining structural doc has no content, and a deleted doc is null. Stale final writes refuse. The internal agent action keeps its null success result. The editor loads the returned state ids directly. `ConvexReactClient.query` may return cached content from before the write, so it cannot confirm that write. If the acknowledged branches cannot be read, or a reviewed write refuses because the proposal changed, keep both local texts for copying and stop writes until Review is reopened. Do not retry old full text or treat a cached null as fresh proof that the proposal ended. Normal input validation errors remain editable.

6. `FileNodeView` queries `list_files_pending_updates` with list key `"all"`, keeps the rows with `hasReadyContent` as the diff queue, and passes that queue to `FileEditor`, which renders the floating banner and pager.
7. `Review changes` switches the `/files` route to `view=diff_editor`.
8. `FileEditorDiff` bootstraps from the pending update doc if present, otherwise from live file Yjs state. With collaboration off it loads only the proposal's branches.
9. In the diff editor, original side is `staged` and modified side is `unstaged`.
10. Local Monaco edits debounce back into `upsert_file_pending_update`.
11. `Accept all` copies unstaged content into staged content.
12. `Discard all` copies staged content into unstaged content.
13. `Save` flushes pending upserts, then calls `save_file_pending_update`.
14. `save_file_pending_update` writes only the `staged` diff into the live file Yjs stream through `files_db_yjs_push_update`. With collaboration off it dispatches to `action_save_file_pending_update_non_collaborative`, which commits the staged text as the file's new version instead.
15. The Yjs push records the transactional update immediately and enqueues the content materialization workpool to compact the latest Markdown/Yjs state, refresh the committed chunks (the read source for current content — editable files keep no current-content object in R2), write the Yjs snapshot to R2, and create a version snapshot.
16. The saved-sequence marker is upserted even when the live file already matched the staged branch and no new Yjs packet was inserted.
17. If `unstaged` now matches the saved live file state, the doc is deleted.
18. If unresolved edits remain, the doc stays alive with `base` and `staged` advanced to saved live content.
19. `Sync` rebases both branches on top of the latest live Yjs state through `persist_file_pending_update_rebased_state`.

Folder replacement waits for saved children, private children and the user's incoming Moves.
Check the first incoming proposal without scanning the rest. If its saved source has a matching
failed upload removal record and the node is gone, say “Cleanup in progress. Try again.”
Keep the refusal until the proposal clears. Retry checks all blockers again. A new file at the
old path never takes over the proposal. Pending counts and folder hints may lag during cleanup.

The failed upload worker takes one proposal at a time. It waits for Review, Move and
transfer holds. It removes list rows in pages and updates each list key. While removal proof
exists for a missing node, overlay repair leaves those lists to the worker. If Discard or expiry
deletes a proposal first, `files_failed_upload_lists` keeps its ID until the last list page is gone.
Normal Discard still advances the review version and hands off replacement bytes and draft states.
Cleanup gives its claim and place field lists separate job keys so it never scans full jobs.
The saved-node overlay job repairs places, hides, counts and claims.

`files_failed_upload_removals_db_remove` starts this cleanup. In one transaction it checks every
upload in the call, then deletes the node and the asset, queues the storage delete, and writes the
removal record. One bad upload refuses the whole call and changes nothing. It refuses a finished
file, a changed asset, a workspace that is being deleted, and a file that a Move holds by itself, by
its folder or by its name. The flush reads one hide and one place of the file. The saved-node job
deletes the others in pages. A later Move of a folder skips a dead draft that points into it. No
route, cron or service calls the producer or the worker yet. Real failed uploads still use the old
full delete.

Structural review follows a parallel path:

1. Agent-mode Bash `mv` uses a durable transfer run. A saved source gets `pendingMove`; its saved path does not change until Accept. Moving a private source updates its private parent and name. Its proposal, content states, and contributing chat threads follow that private identity. A forced file replacement supports every saved/private source and occupant pair. Replacing an owned private occupant retires it only after readiness, type, access, policy, and empty-folder checks. Its contributing threads join the surviving source proposal. If that private occupant already claimed a saved replacement, the source inherits the exact saved target and version. A saved occupant stays unchanged until moving to Trash and publishing the source commit together on Save. Discard, expiry, and moving away release the claim without changing the saved occupant.
2. Agent-mode app-to-app `cp` captures content through a durable transfer run. A new destination gets a private node and `createIntent`; replacing a saved destination stores `pendingReplacement` with its exact saved content version. Both keep `copiedFrom`. A text copy over saved text keeps the destination's collaboration mode. A new private copy or a text copy over stored content inherits the source's mode. No-clobber skips an occupied path. A saved child the user cannot open is skipped too: discovery stores its item as `skipped` with `skipReason: "permission_denied"`, creates nothing for it, and does not read inside a locked folder; the rest of the folder is copied. Copied text has pending search chunks; stored content does not. Accept preserves a saved destination's id, name, permissions, metadata, and history, then installs the captured content. Replacing collaborative text with stored content requires turning collaboration off in Properties first. A changed saved content version refuses Accept. Edits past the snapshot are saved as a version before replacement; an unreadable document refuses that step. Failed Accept uploads enter the deletion ledger while the captured copy remains pending. A later text write cannot overwrite a pending whole-file copy; the user must accept or discard it first.
   - If the saved file is an upload without a published R2 key, refuse Accept before allocating replacement assets. The bytes may have arrived without a completion event. Check again at direct commit and in the last step of a Review before publication, under the Move reservation. An earlier check is not enough, because a deploy can add this rule while a group waits between steps. Keep the original and the proposal. Once publication finishes, the user can try Accept again under the usual access and version checks. That works for a stored file, because it keeps its asset ID. An editable text upload is converted after it finishes and gets a new version, so its old copy is refused and the user must copy again. The refusal message covers both cases.
   - A service upload can stay pending after recovery stops. When the original attempt expires, tell the user that the copy cannot replace it. A new attempt changes the asset ID, so the old proposal fails the version check. There is no automatic Accept. Canceling an unfinished upload removes its placeholder and pending changes, including the proposed copy. Discarding just the proposal leaves the upload alone.
3. Agent-mode Bash `rm` stores `pendingArchive` for saved nodes. Review Accept checks the node and descendants through the shared group worker. It stages their headers and side docs in pages, then makes the move to Trash visible at one switch. Stop before the switch keeps the saved files and proposals. Stop after it keeps the completed move to Trash and finishes repair. The proposal-time check reads indexes only (the move to Trash fast check): the item, its parent folder, and Read-only items inside. When it cannot decide, Accept's worker checks every item. Removing an owned private create discards it without creating a saved node. Normal flags still apply: folders need `-r`, and `-f` silences missing paths.
4. Bash and legacy file reads/listings/searches apply the proposing user's pending path overlay. A pending-deleted node reads as gone (a deleted folder hides its whole subtree). Other users continue to see the committed tree, and the sidebar file tree shows no delete indicator until accept. Bash `resolve` checks access by node ID and projects its saved path through a fresh overlay for that same user. It follows file and ancestor moves. A move whose path goes through a folder the user can no longer read hides the node. It also hides pending deletes and replaced targets, and does not fall back to the saved path when projection returns null. A path URL first finds its saved node, so a pending path swap still follows the original file. The next reader applies the normal pending content view.
5. The Pending changes tab shows content, moves, copies and deletes. Save sends reviewed proposals to the durable review job and shows a toast while it runs (activities skill, "Job toasts"). Independent groups can finish in parts. Linked changes share one group switch. Discard uses the matching review job or the single-proposal discard door.

# Backend Responsibilities

Main modules:

- `packages/app/convex/files_pending_updates.ts`
- `packages/app/convex/files_pending_list.ts`: stored Pending change/source pages and summary, without editor code.
- `packages/app/convex/files_pending_target.ts`: saved and private target views, current access, recovery, and copy-source redaction.
- `packages/app/convex/files_pending_nodes_db.ts`: private identity, ancestry, and copied-parent Save proofs.
- `packages/app/convex/files_visible_db.ts`: the shared request-local draft reader.

Public and internal functions, grouped by role:

- Staging pipeline: `create_file_pending_update_operation_batch` (+`_internal`), `stage_file_pending_update_state_page` (+`_internal`), `seal_file_pending_update_state` (+`_internal`), `stage_file_pending_update_text_input` (+`_internal`), `retire_file_pending_update_operation_batch`, `stage_trusted_yjs_update`
- Paged reads: `get_file_pending_update_state_page` (+`_internal`), `get_file_pending_update_text_input_internal`, `get_data_for_pending_content_operation`
- Upsert and rebase: `upsert_file_pending_update` (action), `upsert_file_pending_update_internal_action`, `commit_file_pending_update_upsert_in_db`, `persist_file_pending_update_rebased_state` (action), `prepare_file_pending_update_for_review` (action), `prepare_file_pending_update_for_agent` (internal action), `commit_file_pending_update_rebase_in_db`, `settle_file_pending_update_no_change_in_db`, `refresh_file_pending_update_in_db`
- Structural: `upsert_file_pending_move_in_db`, `upsert_file_pending_archive_in_db`, `discard_file_pending_structural`, `discard_file_pending_content`. Save applies reviewed moves and deletes through the durable review job.
- Save: `save_file_pending_update` (action), `save_file_pending_update_in_db`, `save_file_pending_update_non_collaborative_in_db`
- Reads: `get_file_pending_update`, `get_file_pending_update_internal`, `get_by_file_node`, `get_pending_path_overlay_data`, `get_file_pending_update_last_sequence_saved`
- Stored lists: `files_pending_list.list_files_pending_updates`, `files_pending_list.list_files_pending_sources`, and `files_pending_list.get_files_pending_updates_summary`. They keep the same membership, selected-view, index and native cursor checks. Source details stay in `files_pending_updates`.
- Target view: `files_pending_target.get_file_pending_target`. It keeps the same saved/private access, copied-parent Save exception, trashed recovery, blocked moves, and source redaction. Its actual read helpers and the stored list queries do not load content writers or editors.
- Cleanup: `expire_file_pending_updates` (one scheduled job per user and workspace), `recover_file_pending_update_expiry_checks` (15-minute cron), `cleanup_expired_pending_state_rows` (15-minute cron)

Important behavior:

- Every large value moves through the staged pipeline; registered calls carry one page or one text plus ids and scalars. The order is: create a batch (ONE active 30-minute batch per user/node; a second create refuses with a visible "already in progress" `_nay` unless the existing batch is the same user's and idle past 2 minutes, which takes it over), stage pages (each checked non-empty and at most 930,000 bytes BEFORE insert, in order, at most 5 per state, with per-phase envelopes of 3 states and 12 MiB total), then seal each state.
- The seal is door 2 and the only step that may mark a state valid: it reassembles the pages, checks the whole state (non-empty, at most `files_MAX_YJS_RECONSTRUCTED_STATE_BYTES` = 4 MiB, v1 encoding), reconstructs the document and runs the per-`rootKind` shape rule (plain: parity plus empty root `_map`; rich: the share-name test; one branch, never both), checks the visible projection is at most 900,000 bytes, then records the FNV-1a digest and the current lineage generation.
- The final commit mutations take sealed state ids plus digests (and at most one bounded `unstagedText`), re-check the digests, and atomically swap the canonical ids on the pending update doc. The previous family is retired into a durable cleanup task instead of being deleted inline; a bounded continuation drains it. Commits never reload pages.
- Every refusal terminal retires the batch immediately (staging refusals, commit `_nay`s, and thrown commits), so a refused flow does not block the user for the batch TTL. The 15-minute sweeper (`cleanup_expired_pending_state_rows`) drains expired batches, text inputs, temporary states, trusted stages, and retired cleanup tasks. Each pass walks the tables in order and hands a cursor to the next self-scheduled pass. It skips docs in a workspace with a running Move (their writes would throw `move_busy`) and moves the cursor past them, so busy docs never block other workspaces. A pass handles at most 32 docs, to stay under the write limits. Skipped docs do not count toward that, and skipped small docs cost no large-value budget. The next cron run starts from the top and deletes them after the Move ends. The TTL sweep must bound `by_owner_expiresAt` from below (`gte(0)`) because docs without the field sort before every number.
- Node `content.write` is enforced at batch creation and re-enforced at every commit that swaps sealed states canonical. Page staging, text-input staging, and the seal check batch ownership only — any future path that commits sealed states MUST re-check `content.write`.
- Upsert reconstructs existing branches or clones the saved base, applies the incoming unstaged text, and changes staged text only when supplied. When both branches match base, it removes saved content proposals while keeping a move or delete. Private creates keep their sealed branches, including empty text.
- The base reconstruction reads the materialization header plus one update row per query call. A walk that ends before the frozen target sequence (covered-row cleanup deleted rows mid-walk) is treated as stale and refused with `Failed to load file state` instead of returning a partial base labeled complete — a partial base would let Accept commit duplicated content.
- Content Accept, draft persistence, Sync, and Save use `reviewedRevision`. The diff editor and sidebar pass the revision they loaded. Each flow refuses a changed proposal; final `expectedRevision` checks also catch changes during the action. Agent writes use the prepared base state id for read-dependent edits.
- The agent pending read keeps the owner's retained text visible after its file version, Yjs lineage, or saved asset changes. It decodes that family's own stored shape. The next agent write prepares the retained family before reading fresh text. Operator Yjs repair advances both the lineage and the file version.
- Rebase persistence rejects stale live bases and only accepts rebased state built from the current live file snapshot.
- Rebase persistence is update-only and patches only the exact doc id the client synced. When that doc was discarded, fully accepted, or replaced by a newer proposal while the sync was in flight, it returns a benign `Not found` and never recreates or overwrites anything.
- Two more rebase guards. A sync whose captured base is older than the doc's current base returns a benign `Stale save` (a tab that saved meanwhile wins). A sync against a doc that degraded to move-only returns `Not found` (in-flight syncs cannot resurrect reverted content).
- Structural Accept and Discard name the exact tagged target, proposal ID, and reviewed revision. A changed proposal refuses. Removing one structural part keeps the same proposal when other pending parts remain.
- Connected moves, folder cycles, content, and replacement occupants must appear in the explicit server review selection. Accepting one member never silently selects another member. Each connected Accept unit stages its changes in pages and publishes them with one group switch.
- Folder Move replaces only an empty folder. Bash requires the explicit `mv -T -f` form. Active saved children, private children, and the owner's pending moves into that folder count as contents. The final Save checks again, so a late saved child keeps its folder. A file never replaces a folder, and a folder never replaces a file. Move never merges nonempty folders.
- Move Accept uses `files_move_cohorts.ts`. It stages saved headers and changed indexed side docs in pages. Before the switch, readers keep the old IDs, names and content. After it, they read the final group while the worker finishes physical writes and releases holds. Both placements also carry the Trash path allowance. A missing allowance means the normal path limit; moving a trashed item keeps its allowance or absence. See "Create, Rename, Move to Trash, Restore" in the [explorer spec](../files-explorer-tree/SKILL.md).
- A private folder rename checks that folder's new path, not every child's path. Renaming parents
  can therefore leave a child's draft path over 1,024 characters. Save checks each node's full path
  before publication. It names the child and its path length in the refusal and keeps that tree
  pending. Shorten a parent folder name or move it higher, then Save again.
- A replacement pins the saved occupant ID and content version at proposal time. A later occupant or changed version requires a new review; Save never adopts either automatically. The occupant's own pending changes must be selected too, even when another chat contributed them. Accept moves that occupant to Trash and removes its whole proposal without saving its draft text or charging another Save.
- Accepting Delete or replacement retires the consumed proposal's three content states. Background cleanup removes their pages before releasing the held bytes. Removing the proposal alone must not leave those states active.
- If that proposal also owns an unused Copy asset, cleanup queues its exact R2 key and deletes its asset doc. Its byte hold stays until R2 deletion finishes. A normal Save keeps the asset adopted by its content step.
- The only stale literal the client treats as benign is `Stale save` (plus `Not found` on in-flight syncs); both come from multi-second ACTIONS, not from panel clicks.
- One documented cross-tab edge (accepted editing model): an OPEN diff editor owns a live local draft, and a dead doc id with no replacement doc deliberately falls through to the create path — so a diff tab left open on a file can recreate a proposal that was discarded in another tab. The recreated content is pending only (never committed or billed) and shows up in the panel like any proposal. Making Discard authoritative across tabs would need a separate draft-cancellation design.
- Every proposal edit refreshes the 4-hour expiry, including identical-content upsert and sync. An identical rewrite still bumps `updatedAt`, moves `expiresAt` later, and records new structural intent. Toggle and restore marking leave both timestamps unchanged. Successful preparation refreshes them normally.
- Collaborative Save merges both branches against current text with the shared line rule, builds them on current history, and publishes only staged text. It writes the saved-sequence marker, enqueues R2 materialization, and keeps unresolved unstaged work on partial save. It does not replay old branch delete sets onto current content. A branch may contain another Yjs root accepted by the state seal; Save projects only the file's own text shape.
- Background Save writes text in pages of eight chunks. Markdown pages convert only their own chunks to plain text. They keep the full source's chunk count, positions and flags. The remaining draft uses the same page rule.
- Save guards the target node before any write: a missing, out-of-scope, or non-file target returns `Not found` and the doc survives. A target in Trash refuses the save with `in_trash` (`"<name>" is in Trash. Restore it first.`) and the doc survives, so the user can save it after a Restore. A new draft or a change of a draft on a file in Trash is refused the same way. Discard still works. The sidebar marks those rows `· In Trash`. See [Trash and Restore](../files-read-only/SKILL.md#trash-and-restore).
- A save whose action-read base sequence no longer matches the file's CURRENT committed last sequence returns `Stale save` before any write or billing. This one check covers two races: a second tab replaying an old save (no double billing), and another user committing between the action's read and the mutation (the doc's new base can never silently hide that commit).
- A replace-move Accept moves the reviewed saved occupant to Trash and moves or publishes the source into its place. A saved source keeps its saved ID, type, and history; a private source keeps its private identity until it receives its one saved receipt. A partial private Save clears the replacement claim and keeps unresolved content on the same proposal, now targeting the saved source. It does not merge the occupant's content.
- Review Accept is the only way to accept a delete (`pendingArchive`). It stages Trash headers, affected owners and side docs through the cohort worker. A folder's subtree follows stored `parentId` links at accept time, so nodes added after the proposal are in Trash too, while a trashed tree that reuses the path stays separate. Each item inside, trashed ones too, must pass its own lock and access check; one locked item refuses the whole delete and keeps the proposal. The whole delete gets one `archiveOperationId`. Restore brings back each selected item and the items inside it that were moved to Trash with it; see [Trash and Restore](../files-read-only/SKILL.md#trash-and-restore). The group switch makes the move to Trash visible; cleanup finishes in pages. Other users' docs stay. A later content accept onto the trashed node is refused until a Restore. Accepting a delete never runs the mv‑f replace-source chain.
- Save on a doc with `pendingArchive` is rejected with `File has a pending delete` (discard the delete first). Discarding a delete only clears `pendingArchive`: a doc that still has content or copy provenance survives as a content row; a delete-only doc is removed.
- Public file links (`files_share_links`, "Anyone with the link can view") end when accepted work takes a file out of its place, and stay when it only changes the content:
  - A saved Move Accept into another folder ends the links on the moved items and everything below them. A rename in the same folder keeps them.
  - A replace-move Accept ends the links of the occupant it moves to Trash.
  - Review Accept ends a delete's links at the group switch. The Files Move to Trash action ends each file's link in the apply step that stamps it, after its job finishes checking.
  - A content Save, with collaboration on or off, keeps the link. So does a copy accepted onto a saved file, because `db_install_file_content_replacement` keeps the node id. The link page then shows the new committed text.
  - Private drafts have no links. A private Save creates a new saved node, and that node has no link.
  - Review Accept stages links that must end through the exact `by_organization_workspace_node` index. The group switch ends those links, and cleanup removes the old tagged docs in pages. The Files Move to Trash action uses `files_share_links_db_delete_for_node` once per stamped node.
  - The saved-origin and publication contract does not change. `publishedFromPrivateNodeId` still resolves an old `bonobo-file://private/<id>` reference to its saved file, and the link page uses only that saved file, never the draft (see `../files-rich-text-embeds/SKILL.md`).
- Keep each public endpoint's current auth, membership, and rate-limit order. Do not infer one shared order: content upsert validates membership before its rate limit, while structural accept/discard and save perform the rate-limit check earlier.
- Saves that push a live Yjs diff must pass the billing credit gate and emit one `file_save` usage event. The billing event name is intentionally unchanged for now to avoid a separate billing taxonomy migration.
- Content writes store the exact source in 16,000-unit pages. Each header owns one text body. Search chunks use the Markdown chunker for `rich_text` and the plain-text chunker for `plain_text`. Only rich text has YAML frontmatter. Replacing unstaged text rebuilds the affected rows. A staged-only change reuses them.
  - The current docs carry `files_pending_update_index_revision(proposal)`, not always `revision`. A bump that keeps the text (`files_pending_update_db_update_index_revision`) only sets `indexRevision: { docs, proposal }` on the proposal; any other bump makes it stale by itself. Every reader and writer that compares or sets a pending doc's `proposalRevision` uses that helper.
  - `files_pending_update_db_delete_chunks` deletes at most eight exact pages and 128 search chunks inline. It removes all metadata docs within the field limits. The rest waits for `drain_pending_update_docs`, which deletes docs whose proposal is gone or whose revision is not the current one, up to 16 exact pages per call. Deleting an exact page also reads its body. Every caller deletes the proposal or bumps its revision in the same mutation, so readers skip the rest at once. Per-file draft reads seek directly to the proposal, Move view and effective indexed revision before the chunk number, line or character offset. The same revision key selects the draft's ordered plain-text rows. A Move tags old docs but does not copy them, and the drain waits only while a Move holds that proposal, so a Stop cannot leave them behind. Other proposals drain at once. Structural-only docs own no pending indexed docs. If content collapses while `pendingMove` or `pendingArchive` remains, remove the pending indexed docs and retain the structural doc.
- Saved materialization writes exact pages and their text bodies. It queues the index worker to build search chunks and metadata for the saved head. The worker publishes the new index before cleaning up the old docs.
- If committed chunk replacement fails, the materialization finalizer throws so Convex rolls back the node, snapshot, update, job, and chunk writes together. Returning `_nay` from that branch would commit a partial materialization.
- Moving to Trash and restoring update `archiveOperationId` on `files_plain_text_chunks`. Metadata docs keep their tree path and Trash marker in sync with the file. They store no display path: the visible node or draft place supplies it.
- Pending update doc writes also store `size` from the same current `unstaged` text whenever the unstaged branch is created or replaced. Staged-only changes preserve the existing size.
- A chunking failure never fails the pending update doc write: the stale pending Markdown/plain-text chunk docs are already deleted, the failure is logged, and search just misses that file until the next upsert (its committed chunks stay hidden for that user).

# Client Responsibilities

`packages/app/src/components/files/file-editor/file-editor.tsx` owns:

- floating banner for "Pending changes"
- `Review changes` CTA
- previous/next pager across content-bearing pending files for the current user

`packages/app/src/components/files/file-editor/file-editor-diff/file-editor-diff.tsx` owns:

- bootstrapping from pending update doc or live file state
- Monaco diff editor state
- debounced pending update doc upserts
- per-hunk accept/discard widgets
- `Save`
- `Sync`
- `Accept all`
- `Accept all + save`
- `Discard all`

`packages/app/src/components/files/file-editor/file-editor-sidebar/file-editor-sidebar-pending.tsx` owns:

- the Pending changes tab content
- the source selector: `All changes`, then `Your edits` and every chat with pending changes, newest change first, from `list_files_pending_sources` (20 per page, then `Load more chats`). `Your edits` means docs with no `threadIds`. A source with no changes is not listed. The trigger shows the selected source's count from `get_files_pending_updates_summary`; the options show no count. Thread options and stored-file contributor links use `files_pending_updates.get_pending_source_summary`. It checks the destination membership, chat creator, and current source membership plus `content.read`. It returns only the title, dates, archive flag, and real source organization/workspace route. Archived chats remain readable. An unavailable source shows no title or route, but stays selectable while it has changes. Human review needs only destination access, not the old source chat
- the server filters by source: the list query reads the selected list key. A doc with multiple `threadIds` appears with its same combined pending content under every linked chat, and source counts can overlap. The UI never tries to split one doc's changes by chat
- bulk Accept/Discard over only the rows shown by the selected source. The client has no hidden-row guard. The review run finds hidden rows the action would settle or invalidate through its dependency graph (see "Planning and later checks use the same dependency graph" above), for example a folder delete with a hidden descendant edit. It returns `needs_review` with `This action also affects unselected changes. Review them together.` and writes nothing. The result dialog then lists the blocked row, and its `Review remaining changes` link (and each row's `Review <path>` link) switches the selector back to `All changes`. If a selected chat stops contributing, the selector returns to `All changes`; a zero-row source disables both bulk actions
- content-only, move-only, copy, content-plus-move, and delete row rendering; the "Deleted" caption wins over every other caption
- editable Markdown delete rows prefetch committed Markdown and expand to an inline fully-removed diff; binary and folder delete rows are plain rows without a disclosure control
- binary structural replacements query both asset sizes while the row is mounted, then expand to removed and added size lines or `Size unchanged`
- delete and binary-replacement links open the file, never the diff editor
- per-row Accept/Discard actions. A row Accept that would affect a hidden source gets the same server `needs_review` refusal and the same way back to `All changes`. Accept is enabled only when the row's view says `canEdit`; Discard stays available for a readable own draft after write access is removed
- bulk Accept is enabled only when every shown row has loaded its view and can be accepted: a saved row has `canEdit`, and a draft row is ready with `canAcceptWithParents`. A move also needs its source parent, destination folder, and replaced node to be writable; the row reads each one with `get_file_node_for_membership` (a parent the user cannot read counts as writable, and the server checks it again). A row that is loading, unavailable, or too deep blocks Accept all. The client does not check protected descendants, because that needs the whole tree. The backend checks them, and the destination, replacement, and subtree permissions, when Accept runs
- content-plus-move Accept stages content and placement together. Both become visible at the group switch. The row caption stays `Modified · Moved`
- a delete row whose proposal has `ignoreReadOnly` shows `Deleted · ignores Read-only`, carries `data-ignores-read-only`, and its row Accept sends `ignoreReadOnly: true` (the caption makes that click the approval). When only Read-only blocks it, its view reports `canAccept` while `canEdit` stays false. Accept all opens a dialog when a shown row is such a delete: Cancel, Skip them (they stay pending), or Delete them too. A TODO in `handleAcceptAll` asks whether a smarter Accept all can drop the dialog
- delete rows run as their own trailing bulk phase (accepting a folder delete first would move descendants to Trash and fail sibling accepts)
- private create discard without deleting saved files
- a folder draft that holds a draft is never listed, so it is neither drawn nor counted. A hidden folder goes with the drafts inside it. `Accept all` sends each shown draft's `requiredParents` first, like row Accept. `Discard all` sends every loaded row, and each shown draft's `requiredParents` with `onlyIfEmpty: true`. The list may not show every draft inside a folder (another chat's draft, or a draft on a page that is not loaded yet). So the server removes such a folder only when nothing is left inside, deepest folder first. Each `requiredParents` entry carries its `threadIds`, so a source-scoped Discard all sends only the folders of the selected source (every folder under `All changes`). It never sends a folder of another source, nor any folder above it. A row that is still loading or too deep has no `requiredParents` yet, so Discard all does not send its folders: they show again as their own rows after the draft goes, and a second Discard clears them. Restricted views carry no `requiredParents`, so a hidden restricted folder is never sent; it shows again as its own `Draft unavailable` row after its drafts are discarded
- a draft row's Accept sends its `requiredParents` first, root-first, then the draft. It is enabled when the draft is ready and `canAcceptWithParents` is true. The row looks like any new file: its caption is `Added file`, and only the row link's tooltip and accessible name add `, also adds <paths>`. Row Discard sends only the draft
- every readable row, including a new folder and a stored draft, uses `FileEditorSidebarPendingItem` with inline Accept and Discard. A new folder shows `Added folder` and has nothing to open. A ready stored draft (a screenshot, an image, or other bytes) opens to show its file details: an image preview for safe images, type and size, creator, source chats, and Download. A preparing draft shows `Preparing…` in the same `<details>` row, with no chevron, and cannot open. It keeps the same row when it becomes ready, so keyboard focus on its link or buttons is not lost

`FileNodeViewPrivateActions` uses
`files_build_private_review_selection` in `src/lib/files.ts`. It sends the exact
proposal revisions shown in the UI. Save selects required parents in root-first
order, followed by the file. Discard selects only the file. Both locations use
`AppActivitiesProvider.startReview`, even when no parent is pending. The Activity
dialog shows progress and keeps failures visible. The detail view follows the
published target through its normal live Files query.

The helper sends a null `selectedContentStateId` for every item. That is right only
for stored files and folders, which have no `content`: the review run refuses an
accept item with `content` and a null state id. So `FileNodeViewPrivateActions`
shows its Save only when `createIntent.kind !== "text"`. Saving a folder from its
own view creates only that folder and its pending parents; its child drafts stay
pending.

A private text draft saves through its editor's own Save
(`files_save_private_file_pending_text`). After the upsert, it calls
`save_file_pending_update` with the exact proposal ID and revision. The server
captures the required parents in root-first order and the file's staged state.
It saves that input with the review run and returns a queued Activity. A worker
appends one input per transaction, then seals the run. Readiness and access
failures return before that intake starts. The editor stays on the draft, and
the detail view follows the saved file when the run ends.

Images preview only inside Files. Other binary types show file details and
Download. Preparing files cannot preview, download, or be accepted; owner Discard stays
available. Removing the focused row or action returns focus to its panel. Signed
private image URLs stay local to the preview component and are never shared in a
cache or chat result.

`packages/app/src/components/files/file-editor/file-editor-sidebar/file-editor-sidebar-pending-strip.tsx` owns:

- the pending-changes strip above the Agent-tab chat composer (rendered through `AiChatThread`'s `composerTopSlot`): one row per destination, hidden at 0, never dismissable. With a persisted `threadId`, `get_chat_pending_updates_summary` counts this creator's contributing proposals separately in the current workspace and their own personal/home. It resolves home from the user's saved default pointers and collapses matching roots. Each root reads at most 500 list rows of the chat plus one extra row to detect overflow; incomplete counts show `+`. It checks current chat read access and each destination's access. New and optimistic chats skip the query. Without the prop, the strip keeps the user's current-workspace count
- the amber count badge inside the "Pending changes" sidebar tab label, hidden at 0 (always the workspace-wide count)
- both the strip and the badge count only what the Pending list draws: they read the same list rows, which skip a folder draft that holds a draft (`files_pending_overlay_db_pending_update_is_listed` above)
- chat rows link to the destination's existing Files route and select Pending changes through `app_state::files_last_tab`. The workspace-wide strip only switches the current sidebar tab. The badge is display-only. No combined Files view or cross-workspace bulk Save is added
- below a 320px chat-container width, each strip wraps its label above the count and Review action so the destination stays readable. Wider strips keep the compact 42px row
- the phone chat passes `onReview`, because a phone has no Files page. Then the strip shows only the current-workspace row (not the personal home row), and its Review button calls `onReview` instead of linking. `AiChatPendingReview` (`src/components/ai-chat/ai-chat-pending-review.tsx`) opens `FileEditorSidebarPending` in a full-screen modal with `initialThreadId` set to the chat, so the source selector starts on that chat and Accept all does not touch other chats. Row path links are not tappable in the modal. A row that needs the diff editor still needs a desktop
- the shared `FILE_EDITOR_SIDEBAR_TAB_ID_PENDING` constant (moved here so the sidebar tabs, the strip, and the agent panel import it without a cycle)

# Read-only

Read-only protects both proposal creation and commit. Ordinary app, agent, and Bash proposals
use the human actor and never force. Destination, occupant, and direct-parent checks apply.
The full contract lives in
`../files-read-only/SKILL.md`.

- New content checks the destination folder. Move checks the named item and direct source and
  destination parents, and carries descendant flags. Delete checks active descendants; older Trash
  keeps its stamp and does not block it. Copy may read a Read-only source, but its destination and
  replacement occupant must be writable.
- Proposal creation, rebase, Save, and Accept check ACL and Read-only before action work. The final
  mutation checks again before its first write. It checks the destination,
  replacement occupant, and the occupant a replace-move moves to Trash.
- A proposal created before a flag change stays visible. Accept and Save refuse while an affected
  item is Read-only. Clearing it may allow the save. UI write controls use actual `canWrite`.
- Copy preserves the source flag on a new saved copy, with a fresh internal decision ID. A copied
  parent's receipt allows its original children only while that exact ID and the existing creator,
  generation, and copied path still match. A sibling can save later. Merging into an existing folder
  grants no exception. True-to-true keeps the ID; clear and re-lock invalidates the receipt.
- Move snapshots never overwrite a newer flag. Public Pending views omit decision IDs.
- A replace flow also stores the ordered source node ids. This is not policy history. It stops Accept
  from changing different files from the ones the user reviewed.
- Whole-proposal Discard and Discard all stay available. They delete only the caller's pending docs.
  Diff hunk discard and editor-level discard that rewrite the pending Yjs model remain blocked.
- Private Discard retires only the owner's approved private nodes and proposals. Saved files and folders stay intact.
- One exception: `rm --ignore-read-only` stores `pendingArchive.ignoreReadOnly`. Accept then needs
  `ignoreReadOnly: true` on the review item, and the review run refuses a mismatch with
  `needs_review`. Only that item's own delete skips the flag. ACL, purge, and every other item in
  the group still check it. See "Human-approved delete exception" in `../files-read-only/SKILL.md`.

# Cleanup And Expiry Model

- Private cleanup hands captured assets to durable exact-key deletion jobs before removing their records. Physical storage reservations remain until deletion is confirmed.
- Old proposal chunks and metadata drain through `drain_pending_update_docs` even after the user
  doc is gone. The drain needs only the proposal ID. It waits only while a Move holds that proposal,
  retries every 60 seconds from the first table, and continues after the Move releases the proposal.
  User cleanup finds children through proposals that still exist. Workspace cleanup also reaches
  children whose proposal is already gone through their workspace indexes.

A draft is removed 4 hours after both its last edit and its owner's last visible app tab. A hidden
tab does not count: the vendored presence hook stops its heartbeat while the page is hidden. Only the
load of a hidden tab counts once, because the file editor needs that first heartbeat to load. The
code lives in `files_db_insert_pending_update`,
`files_db_patch_pending_update`, and `files_db_ensure_pending_update_expiry_check` in
`packages/app/server/files.ts`, and in `expire_file_pending_updates` in `files_pending_updates.ts`.

- `files_db_insert_pending_update` and `files_db_patch_pending_update` own `expiresAt`. An edit that
  sets `updatedAt` moves `expiresAt` to `updatedAt + 4h`, and never earlier. Callers never write
  `expiresAt` themselves. Toggle and restore marking do not set `updatedAt`, so the deadline stays.
- Each organization, workspace, and user with drafts has one `files_pending_update_expiry_checks`
  doc and one scheduled job. A new draft only moves that job earlier. Edits do not reschedule it:
  the job reads `expiresAt` again when it runs. Removing a draft does not touch the check either.
- The presence heartbeat writes `users_last_active`: on every new session, and otherwise at most
  once per 5 minutes. It never reads or schedules drafts, so its cost does not grow with the number
  of drafts. Disconnect leaves `lastActiveAt` alone, so closing the app does not shorten the lifetime.
- `expire_file_pending_updates` first checks the owner. While the owner was active in the last 4
  hours and still has an active membership, it only moves the check's `nextCheckAt` to 4 hours after
  the last heartbeat. It writes no draft.
- Otherwise it reads up to 8 due drafts by `expiresAt`. It stops early after about one full-size
  draft (900,000 bytes of `size`), because chunk deletes grow with the draft size. A full or cut
  batch continues at once in a new job.
- A due draft that a producer still holds, that another job fenced, or that Discard refuses (for
  example a private folder with a live child) moves to `now + 60s`, or to the hold's deadline if
  that is later, and is tried again then. This retry is a raw patch of `expiresAt` only, so the
  proposal `revision` and the owner's review clock do not change.
- Expiry deletes saved-target proposals and their pending indexes without touching the saved target.
  Private drafts go through Discard with reason `expired`, so private cleanup runs normally.
- A full batch runs again at once. Otherwise the job reschedules at the next draft's `expiresAt`, and
  deletes its check doc when the user has no drafts left in that workspace.
- If a job fails, a 15-minute cron (`recover_file_pending_update_expiry_checks`) finds checks more than
  15 minutes overdue, cancels their old job, and schedules a new one.
- The recovery notice shows `max(expiresAt, lastActiveAt + 4h)`, the earliest time expiry can remove
  the draft.

# Pending Overlay

The pending overlay is a set of derived tables. They copy what each user's drafts change, so agent reads and draft views can page them with indexes. Code: `packages/app/server/files-pending-overlay.ts` (the flush) and `packages/app/convex/files_pending_overlay.ts` (jobs, `check_user`, `repair_user`).

- `files_pending_hides`: one doc per user and saved node that the user's drafts hide (a draft delete, a move away, a private draft that claims the name). It copies the saved node's name and path index fields, not `updatedAt`.
- `files_pending_places`: one doc per active private node and per saved node with `pendingMove`. It holds where the owner sees the draft (`parent`, `name`, `ownerTreePath`), `isVisible`, `isPathless` (no resolved structural path), and `accessNodeId`: the saved node whose access decides if the owner may see the draft. It also holds `destinationAccessNodeIds`: one saved node or `null` for General per draft move that `ownerTreePath` goes through, the nearest first (a move into a private folder uses that folder's nearest saved ancestor). Every read of a place checks access on all of them, because access can change after the place was written.
- `files_pending_places` and `files_pending_plain_text_chunks` keep `restrictedScopeNodeId` for search. General leaves it absent. Use the saved source for a saved item and the nearest saved parent for a private item. A saved Move stages the new space with the new view. After a private move the place job updates the draft chunks by pending update and space. Losing read access hides the draft and blocks Save. Keep its bytes until the owner discards it or can read it again.
  - When the owner can no longer read a move destination (for example the folder was restricted, or moved under a restricted folder), the path never names it. Path reads hide the node, like a node moved away: `files_visible.get_path`, agent `cat`, `resolve` and `stat`, and full-text `search` find nothing, at the destination or at the saved place. This spreads to everything whose path goes through that move: the saved children of a moved folder, drafts created inside it, and drafts moved into it. The reader (`files_visible_resolve_db_create`) keeps these blocked keys, and `isBlocked(target)` reports them. It is the same rule that drops a place in listings: both check the same destination access nodes. Agent listings (`ls`, `ls -t`, `find`, `tree`, `find -name`, `meta search`) leave the node out: the place is dropped and the hide stays. They also leave out the saved children of a moved folder. The saved path is free in the owner's draft view, so an agent write there makes a new draft. `files_nodes.get_visible_target_by_path` looks up saved rows first, so a path URL still opens the saved node at its saved place, like the Files tree. The Pending tab still lists the move: `get_file_pending_target` returns the saved row with its saved path, `moveDestinationUnreadable: true` (from the reader's blocked state, so also when the destination folder is itself blocked) and `canAccept: false`, so the row says "Moved to a folder you can't open" and Accept is off. A private draft inside such a folder has no view, so its row shows "Draft unavailable" with Discard only. Discard works; the server still refuses Accept on the destination's write check. Accept of other drafts still works when they only link to the hidden node or live inside its moved folder: media checks use the saved node at its saved place (`resolveTargetForSave`). A full listing (`requireComplete`, for example `cp -r` discovery) that meets such a draft stops with a message that names no folder and asks the user to discard that move. This covers the moved node's saved row in its saved parent (its own draft still hides it, and its place is dropped, so skipping it would give an incomplete copy) and any draft under a folder with such a move.
- `files_pending_place_fields`: the metadata of places, for `meta search`.
- `files_pending_type_entries`: one doc for each private file create, saved replacement, or saved move. Creates and replacements store their explicit MIME. A move-only doc stores no MIME; the reader joins the shared saved index. Stationary replacements still store their current owner path. `isVisible` means the structural view includes the entry; it does not grant access. Hidden and pathless entries keep parent and path dependencies so later writes can restore them. A move is a search source only when the resolver actually applies it.
- `files_pending_list_rows` and `files_pending_list_keys`: the Pending tab list and its chat choices.
- `files_pending_overlay_jobs`: one task doc per job, with one scheduled run. A 15-minute cron restarts late tasks.
- `files_pending_overlay_resolve_work`: unfinished resolver frames for one target and owner view. The existing counted job owns this work until it resolves and clears its frames. It never stores a copy of an owner's saved files.

**The flush rule.** Every mutation imports `mutation` or `internalMutation` from `convex/functions.ts`. That wrapper captures writes to the source tables (`files_nodes`, `files_pending_updates`, `files_pending_nodes`, `files_pending_node_publish_receipts`, `files_metadata_docs`, `files_pending_metadata_docs`, `access_control_permission_grants`) and flushes once at the end, in the same transaction. The same flush keeps the share rows (`files_share_rows`) true: only file grants and scope roots (restricted or extended) change them (see "Share rows" in `../access-control/SKILL.md`). Every flush call also inserts the metadata catalog's deltas for the committed metadata writes since the last call, tagged Move docs included, and clears them (see "Catalog" in `../file-metadata/SKILL.md`). Derived writes are diffed, so an unchanged doc is not written. The flush, its jobs, data deletion and fenced cohort staging write derived tables. Cohort workers build both owner views before publication. Owner path work uses a bounded inline step and jobs; job-updated docs can lag a few seconds. In tests, `t.run` is raw: seed drafts with `test_run_with_flush` from `convex/setup.test.ts`.

**Saved place refresh.** Content-only Save, version Restore and saved metadata writes queue one `saved_places` job per saved file. They do not collect or invalidate every owner's private place. Copied dates used by the moving user's agent `ls -t`, `ls -l` and `find -mmin` / `-mtime`, and copied values used by metadata search, may lag until that job runs. The normal Files directory's Modified sort reads saved docs directly.

Each pass walks `files_pending_places.by_target` up to the last creation time it saw when it began. Later writes keep its page cursor and request one more pass. Date-only pages read no metadata. Normal creation copies the current header and queues its fields. Saved-target field jobs and repair use the same saved-place refresh.

Metadata work builds one place's new fields in small native pages. Its old published fields stay searchable during the build. Each copy carries a `fieldsRefreshId`; one final patch selects the complete copy on the place. Readers require that ID and `fieldsVersion` to match, then check current paths and access. A changed metadata revision or structural version discards the unfinished copy and advances to the next owner. The next pass tries again, so steady writes cannot keep one pass stuck at its first owner. Cleanup removes unused copies in pages. It keeps at most two copies, including after retries.

Jobs park while Move holds their saved target. Move stages its own complete fields and preserves the selected copy when it finishes or aborts. Both paths request a refresh when they promote a kept place. Jobs resume through the existing Move wake-up and recovery cron.

**Remaining saved-index cost.** A saved-node move, rename, move to Trash or restore still refreshes hide and place headers in the same transaction. Hide keys must match saved name and path indexes for hidden-row subtraction. Claim jobs can give one node more hides than the 32-document admission cap. Structural jobs and Accept/Discard also skip that cap, so it is not a hard owner limit. Content-only Save and version Restore read and write no hide. Hides do not copy `updatedAt`; `ls -t` checks each saved node's hide through `by_savedNode_user`. Do not delay paths or access checks with the copied dates and metadata.

**Extension listings.** Name-ordered direct-child listings by extension (`ls DIR/*.ext`, `find DIR -maxdepth 1 --extension ext`) use extension bounds for saved docs, active Move copies, and visible draft places. The draft index uses the owner, Move view, parent, kind, extension, and name. It adds one index entry per stored place, including each Move copy while it exists. Existing places already store `lowercaseExtension`. Convex fills the new index from those rows when it deploys.

**Known limit: hidden rows in children listings (to review).** The agent's children listings (`ls`, `tree -L`, `find -maxdepth`) read the user's draft view. `internal_list_children_saved` in `convex/files_visible.ts` still reads each saved child that the same user's own drafts hide (a draft move out, a draft delete), then drops it; the hide window of each page says which rows to drop. `internal_list_children_places` also drops a draft place after its access checks (its access node is in Trash or locked, or a move destination is unreadable). So a folder where the user drafted away many children costs many reads for few printed rows. The cost grows with that user's own pending changes in the folder, not with other users' data, and no write limit bounds it.

A read budget does not fix it: the page just ends short with a cursor. The idea to check: let the saved stream skip hidden rows as a range, through a per-user index of hidden saved children, instead of reading them one by one. Accepted for now (user decision, 2026-10-31); see the "review later" entry in the root `AGENTS.md` "Reads must scale".

**Known limit: Bash draft frontmatter search.** Bash `meta search` checks the user's own text drafts of saved files for `frontmatter.*`. Even an exact search inside one folder can read every such draft when the value is missing. The cost grows with the user's own saved-file drafts. Other files in the workspace and other users' drafts add no work to this scan. TODO: Index draft frontmatter values in `files_pending_metadata_docs`.

**Known limit: folder bounds found after page one.** Search checks each readable folder it finds while building page one. A private Move, a restricted child or another folder first found later can have a long index key. Search then finishes and may read extra docs whose keys share the first 2,500 bytes. Every result still needs access, and the walk stops at locked folders. TODO: Index these bounds so page one can check them all.

**Known limit: long values at the workspace root.** A root search can also read extra docs when their values share the first 2,500 key bytes. Each result still passes the usual access check.

**Saved node ancestors.** The same flush writes `files_nodes.ancestor1..ancestor11`: the folders above a node, top-level folder first, so "under folder G" is one equality `ancestor<G.pathDepth> = G` in the `files_nodes.search_name` search index. For every saved node the round inserted or whose parent or `treePath` changed, parents first (shorter `treePath`), it copies the parent's ancestors plus the parent. A node more than 11 folders deep keeps the top 11, so a folder deeper than 11 levels cannot scope a name search. Ordinary creates, restores and path repair use this flush. Move, Rename and Accept also build the AFTER place's ancestors in their fenced cohort stage. Outside fenced cohort materialization, a `files_nodes` patch that writes only ancestor fields marks nothing; a patch that mixes them with other fields throws. `files_pending_overlay:check_ancestors` (`cursor: null`, call again until the cursor is null) reports nodes whose ancestors drifted, for example after a dashboard edit.

Physical Move cleanup writes all twelve ancestor fields from the selected place. It clears the
unused fields when a node moves to a shallower folder or root.

**Derived docs are discovery, not facts.** The flush computes each derived doc from the source docs and the owner's reader. It reads derived docs only to learn what to recompute or delete. A read that uses a derived doc still checks what can change after the write, for example access on `accessNodeId` and `destinationAccessNodeIds`. Never decide a write from a derived doc alone.

**Typed path maintenance.** The existing target, parent, old-path-prefix and pathless jobs also visit typed entries. Move owner collection follows their parent and path ranges, including stationary replacements. Staging builds both typed views; staging and cleanup change the search generation even when no ordinary place changes. Cleanup promotes the selected typed docs and deletes all resolver work for both Move views.

Folder Copy lists saved children and, for a draft source, the owner’s visible draft children. Each page checks its source folder and resumes after its last directory key in the current Move view. A child moved behind that key can be missed. An unattended Copy records a listed child that moved away and continues with its siblings. An interactive changed-source choice still belongs to its item.

**Unfinished resolution.** A read budget ends one worker step, not the target's result. The worker saves its resolver frames and keeps the overlay job counted. It resumes against the same source and selected-view pins; a changed pin clears old work in pages before restarting. It publishes structural docs only after resolution completes. The path-free Pending list stays immediate. A saved MIME change advances the shared source pin while leased, without creating work for each owner.

Full inline path resolution checks all seven transaction metrics before each source read. A selected-view
helper can read several docs, so a logical read count alone is not enough. It leaves 25% free
to save unfinished work and its counted follow-up. The short claim check keeps 256 index ranges
free and leaves 25% free for the other metrics. Durable steps keep their own small step limits.

Closed private nodes need no path lookup. The flush removes their derived docs from their
source state. Their existing counted jobs clear any stored resolver frames before search is ready.

A saved node without a pending move or replacement needs only a claim check to update its hide.
It must not wait for an unused path. If a folder hide changes, the targets job keeps `ownerPathPending` until
it resolves the parent path and queues the child-path work. Removing the hide must not lose that work.

**Sealed private parents.** Owner staging uses the After view after every saved header is sealed.
For a private parent, its checked receipt must name that same cohort and After. The reader then
uses the exact new saved folder header, including its path, Trash state and inherited scope.
The planner has included and consumed ancestor Moves. This avoids walking the new saved parent
chain again for an unselected private child. Normal receipts and Before readers still resolve
the owner's drafts. A receipt grants no access; read-side and per-step permission checks remain.
Ordinary content-only saved proposals do not resolve an unused owner path. Whole-file replacements resolve it for typed discovery.

**Drift.** A Convex dashboard edit or `convex import` writes without the wrapper, so derived docs drift. After one, run `files_pending_overlay:check_user` for each affected user (organization, workspace, user, `cursor: null`; call again with the returned cursor until it is null). It returns the differences and `moveInProgress`. If that flag is true, wait for the workspace Move to finish, then start the audit again with `cursor: null`. An empty differences list with that flag is not a clean audit. Cohort staging uses its exact work proofs instead of this normal-doc audit. `files_pending_overlay:repair_user` with `cursor: null` starts one counted repair job. It advances the source pin, recomputes the user's actual proposals and derived docs in pages, and deletes orphans. It stays counted across all pages and follow-up target work; a workspace Move parks it until the Move ends. QA steps are in `../app-playwriter-harness/references/pending-path-overlay.md`.

**Which reads use drafts.** The agent's bash and file tools read the user's drafts. The Pending tab, the draft folder view, and a draft opened by its link show drafts too. The draft folder view (`files_visible.list_private_folder_children`) reads the user's places, and the Pending tab list and counts read `files_pending_list_rows` and `files_pending_list_keys`. The other reads compute drafts from proposals. The UI lists (folder table, sidebar, search box, pickers) show saved files only and never list hides or places (see "Saved-only lists" in `../files-explorer-tree/SKILL.md`). The one exception is the folder table's draft hint (`files_tree.has_drafts_in_folder`): it only asks whether the user has a place or hide in the folder, and shows an "Open Pending changes" button.

**Limits.**

- Human Move, Rename, agent `mv` and Accept use durable jobs. There is no total Move or Accept cap.
  One selected root or a linked review group uses the same cohort worker. A descendant step reads
  one native child page, up to 32 items or 128 KiB. It reserves every returned child before yielding.
  Other steps handle one node, metadata page or chunk page. The limits test measures every wrapped transaction, with the
  metadata catalog's delta writes and its compactor runs. Page sizes limit transaction work, never the selection.
- Move prepares pending metadata, plain-text scope and owner overlays before selecting the after
  view. Existing Move to Trash and Restore `saved_node` jobs still page their exact target indexes.
- A workspace slot is either idle, with no view fields, or active, with both view fields required.
  Search cursors use only `files_move_search_generations`, indexed by workspace. A missing counter
  means zero; its first change writes one. Tree view reads use the slot and do not read the busy cohort.
  Global saved browser pagers wait for new view args on `saved_move_view_changed` or
  `saved_search_view_changed`. Saved content and metadata also use `saved_index_view_changed`.
  They keep native page splits and stop loadMore while waiting.
  Directory pages choose their view from an exact parent anchor instead. They carry that view
  beside native cursors. A stale [pinned cohort](../files-explorer-tree/SKILL.md#data-path)
  waits for the normal page's new tag. A stale normal page or a native InvalidCursor restarts
  locally and refills the requested rows. The tree, folder table and picker keep their last
  complete rows until the views agree.
  Pending keeps the selected chat while source pages load. It falls back to All changes
  only when the exact source summary is empty. A chat outside the loaded source pages
  keeps its selected option and title.
  Other cursor errors still restart normally.
- Bash `meta get` merges the normal and selected exact file or proposal ranges. An unselected
  pending branch finds its staged scope through its source reservation. Cleanup keeps all fields visible.
- A user's own draft write may add a hide or place of a saved node only while other users hold fewer than 32 of them. Past that, the flush refuses it with a clean error. Without this cap, one move or rename of a saved node would update every user's copies inline, and one content Save would update every mover's place. The user's own draft write is refused, also when it moves or creates a draft onto the name of a crowded saved node (the claim adds a hide). Folder side effects (a broken move cycle, a folder move), jobs and the user who accepts or discards never refuse, so a node can pass the cap, for example when a saved file moves onto a name that many users' drafts already hold. Discard, Accept and data deletion never fail on the cap.
- Data deletion deletes derived docs in a last pass, after the drafts and files (see `../data-deletion/SKILL.md`).

Saved search indexes have a separate published view from exact source and live Yjs. Save can finish
while search still shows a complete older version. Move and Review share the index publication queue.
A Review content side reserves its revision before publication, then records the selected index
before releasing the slot. An old detached index build cannot overwrite it. A later source Save
keeps its pending index request through Review cleanup. Index work never changes another member's
proposal or its branches. See [Save and background indexing](../files-editable-text/SKILL.md#save-and-background-indexing).

# Architectural Invariants

## Indexed MIME discovery

`find --content-type` merges shared saved MIME indexes with the caller's sparse
`files_pending_type_entries`. Pending creates and replacements own their explicit MIME.
A moved saved file or folder keeps a reference; it does not copy unchanged descendants
or their MIME into a per-user catalog. Public API discovery stays saved-only.

`files_type_queries` holds one requested search. Child stream docs keep source positions
and bounded page buffers. Saved streams read indexed MIME matches only before the next
restricted root in path order, then enter or skip that folder. This also works while a
scope job leaves children in different areas. Pending streams keep their type indexes.
Saved normal and selected Move sources share one transaction and advance only to their
common full path key, including byte-limited pages. Pending sources retain their ordered
native reads. The existing work docs keep path cursors and unfinished
resolver frames. There is no total stream, folder or depth cap.

A search stops at a locked folder and reports it once, even without MIME matches.
The error uses one page slot and is saved for page replay. Draft and moved candidates
check each folder from the authorized search start. Checks resume across requests and
reuse checked parents under the same source and access pins. An exact start inside a
deep share does not check access above that start.

The MIME and folder predicates are indexed. Current access and pending visibility are
checked on those candidates. This is the approved narrow exception to the no-scan rule:
a page may be short or empty and still unfinished. Keep its continuation. Total work
can grow with matching candidates hidden by access or pending changes.

Before the first result, preparation may join newer pending work. Once paging starts,
relevant source or authority changes require a fresh search. Page receipts are replayable
only under current authority and source pins. Query state expires after 24 hours and is
removed in bounded batches, also during account/workspace deletion. It is not a file copy.

Mounted sources keep their exact version for the search. Every slice and replay checks
that version's lifetime. A retired volume generation remains readable until it expires.
A GitHub commit switch requires a fresh search. Plugin source needs its current enabled
installation and must not have a registry deletion fence.
The isolated plugin reviewer instead supplies its exact temporary root. MIME pages and
replay require that root to stay active; cleanup moves it to Trash before deleting children.

- Pending updates are per-user docs keyed by organization, workspace, user, and tagged target.
- A saved content-only doc normally exists while staged or unstaged differs from base. Private creates and structural proposals may persist when content branches match.
- Preparation, Sync, and Save merge text with `files_pending_text_merge`, then build base → staged → unstaged on current history. State-vector diffs publish only this rebuilt family. Never diff an independent fresh `Y.Doc` against live state: Yjs compares structs and client clocks, not visible text, so that can duplicate content.
- Use the shape-aware dispatchers (`files_yjs_doc_get_text` / `files_yjs_doc_update_from_text`). Read retained branches with `content.rootKind`, then write in the current node shape. ProseMirror-specific work belongs inside the rich-text dispatcher.
- AI reads use the current user's retained `unstaged` branch, even after Save, Restore, replacement, or a history change makes its base stale. Reads use its own `content.rootKind` and do not prepare it. Current file access still applies. Review or the next agent write must prepare it before stale content can be saved.
- Only content-bearing docs own pending exact-text chunks, plain-text search chunks, and metadata docs. Content insert, `unstaged` text replacement, deletion, save, and expiry keep those docs in sync with the pending update doc; staged-only changes reuse them.
- For a folder word search, read the visible folder's access node and the user's saved Moves under its destination path. A private file uses its nearest saved parent's space. A moved saved file or folder keeps its source space in the index. Only the first Move from each source opens a search. On later pages, look up the first matching place by source in the normal view and then the published Move view. The cursor holds one index position and the unfinished streams of the current round. Check both ends again before returning a path.
- Bash `search` (`text_search_files`) pages the saved and draft full-text indexes separately. `spaceId` selects a space, `null` selects General and leaving it out keeps the existing workspace search. The same choice applies to `savedOnly`. It checks file access and draft visibility before reading the exact text for each snippet. Draft hits must belong to the acting user and the current proposal revision. A ready content draft hides saved text for that owner, even when its base is stale. Relevance order can change.
- Bash `meta search` runs `files_pending_overlay_list` in its metadata mode. It merges several indexed streams into one page: saved metadata docs, the user's draft places, the frontmatter of the user's text drafts, and, under a folder, folders moved in by a draft. It filters pending metadata to the acting user. A ready content draft supplies that owner's frontmatter even when stale; user-written `metadata.*` stays saved. Multi-predicate AND/OR is intentionally outside the command and should be composed by shell tools over path output.
  `exists` and `eq` merge by the owner's path. Before seeking a saved range, turn that path back into
  the saved folder's path. Keep the later matches visible while a Move owns the workspace view.
- Metadata search hides saved frontmatter only for ready docs that carry pending chunks (`files_pending_update_has_pending_chunks`), as full-text search does. A move-only doc has no text of its own and does not mask saved frontmatter.
- The owner search reader (`files_search_db_create_reader` in `files_search.ts`, used by the agent's `text_search_files`) drops a saved hit that the owner's view does not resolve. One case is kept: a Trash job stamps the named folder first and the items inside in later steps. A committed hit whose own `archiveOperationId` is empty, under a stamped folder, stays in the results with its stored path and the plain read check, until the job stamps it too.
- `Review changes` must switch into diff mode.
- In the diff editor, `Accept all` only copies unstaged content into staged content; it does not save by itself. In the Pending changes tab, bulk Accept applies or saves every row shown by the selected source, with the pending folders those rows need.
- In the diff editor, `Discard all` copies staged content into unstaged content without a special clear mutation. The Pending changes tab uses backend discard mutations for its rows. Its content mutation copies staged into unstaged and may waive only a missing `content.write` permission for the caller's exact existing doc; it never weakens general pending upserts.
- Discard of a stale text proposal uses that proposal's stored shape, even when the saved file is now binary. It removes only the owner's text proposal and keeps any move or Trash proposal. The saved file stays unchanged.
- `Save` can partially resolve a pending update and keep the unresolved branch alive.
- `Sync` must rebase on top of the latest live file state before persisting.
- Stale rebases must be rejected.
- Live rich-text Yjs sync must serialize outgoing local update batches and retain/retry failed batches ahead of newer edits.

# Verification Checklist

- Toggle and restore both ways with plain-text and Markdown proposals. Keep all owners' proposal ids, state ids, source shape, and expiry until preparation replaces the family.
- Verify partial acceptance, a separate live edit, and another save. Assert exact text without lost or duplicated edits.
- Verify accepted `150` wins over saved `120` and `200`, proposed `170` stays separate, and unrelated saved edits survive. Cover real shared-history section moves and deletes, including paragraph breaks.
- Verify late action results, locks, multiple owners, and mode changes while review stays open. A failed preparation keeps the old proposal readable; an old reviewed revision cannot Save a newer proposal.
- Verify retained content stays readable and searchable to its owner after saved content changes. Passive reads must preserve exact draft states and expiry. Check current access loss and shape changes. The next agent edit or append prepares and recomputes without opening Review; a raced write recomputes once. Direct stale upsert still refuses. Bulk Accept skips unprepared content; pending deletes still work.
- Trigger an AI proposal and confirm the floating pending banner appears.
- Confirm `Review changes` enters diff mode for the current file.
- Confirm previous/next navigation can move across the pending queue.
- In diff mode, verify per-hunk accept/discard updates the correct side.
- `Accept all` should stage everything without saving.
- `Discard all` should revert unstaged content back to staged content.
- `Save` should persist only the staged branch and keep the pending update doc if unresolved unstaged content remains.
- `Accept all + save` should clear the pending update doc when no unresolved changes remain.
- `Sync` should preserve local intent while rebasing on newer live file state.
- Verify the Pending changes tab renders and sorts content-only, move-only, copy, content-plus-move, and delete rows.
- Verify the source selector shows All changes, threadless Your edits, archived chats, and contributing chats newest first. A shared pending doc should appear as the same complete row under every linked chat.
- Verify a home proposal links to its chat's real team route. Another creator and an organization owner receive no chat details. Leave or source deletion hides the source title and link without blocking destination review. Verify current/home strip counts, separate Pending links, same-home deduplication, and `+` for capped counts.
- Verify an added folder with a draft inside shows only the draft row, captioned `Added file` with `also adds <folder>` in its link name, and that the tab badge, source counts, and chat strip agree. Accepting the draft (row Accept or editor Save) also saves the folder. Discarding the draft keeps the folder, which then shows as its own row. Saving the folder alone creates an empty folder and keeps the draft pending.
- Verify source-scoped bulk actions touch only shown rows and the hidden folders that hold them. Empty sources, including Your edits, disappear; a selected source falls back to All changes after its last row settles.
- Verify source-scoped accept (row and bulk) never settles hidden move-chain/cycle members, hidden folder descendants, hidden replacement occupants, or hidden delete-source rows: the run ends `needs_review`, every row and saved node stays unchanged, and `Review remaining changes` switches the selector to All changes.
- Verify editable Markdown delete rows start fetching committed content before expansion and render it as fully removed.
- Verify binary and folder delete rows have no disclosure control and do not fetch committed Markdown.
- Verify binary replacements prefetch both asset sizes and show removed and added size lines, or `Size unchanged` when the sizes match.
- Verify bash `rm` hides the path from the proposer's reads, accept moves to Trash (folder cascade, one operation id), and discard restores visibility without touching the node.
- Verify another member's content Save or version Restore of a file your draft deletes or moves keeps your draft and its hide unchanged. Your agent `ls -lt` still leaves the saved row out, and a moved copy shows the new saved date.
- Verify pure moves do not enter the diff pager.
- Verify Accept publishes content and placement together for content-plus-move rows. Verify Discard keeps saved paths and content unchanged.
- Verify private discard and expiry leave saved files intact.
- Verify expiry keeps drafts while the owner has a visible tab and removes them 4 hours after the last heartbeat. A heartbeat must not read drafts, even with thousands of them.
- Verify the proposing user sees the pending structural path overlay while another user sees the committed tree.

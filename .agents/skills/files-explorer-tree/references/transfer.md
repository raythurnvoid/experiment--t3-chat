# Files transfer runs

`packages/app/convex/files_transfer.ts` owns human Cut/Copy/Paste, agent Bash `cp` and `mv` runs
(in a call or in a background job), and public API `files/move` and `files/copy` runs.
`files_nodes_content.ts` captures and publishes copied content. Agent output uses the same producer
with private proposals. `files_pending_updates.ts` and
`files_pending_update_runs.ts` own later Save and Discard.

## Scope and saved state

- Runs use `files_transfer_runs.kind: move|copy`. Items live in `files_transfer_items`.
  The browser clipboard keeps `mode: cut|copy`; Paste translates Cut into Move at `accept_input`.
- Human and API runs read saved content and publish saved output. Agent runs read the owner's current
  saved/private view and publish proposals. Each run stores `sourceView`, `publication`, and its
  immutable origin. It never changes modes during Retry.
- An API run (`origin.kind: "api"`) never waits for an answer: a conflict it would ask about stops
  the run, and so does a revoked key. It makes no missing parent folders. See the public-api skill,
  "Organize routes".
- Activity owns status, progress, result, deadlines, and membership lifetime. A run keeps only
  immutable intent and executor state such as selection, discovery, planning, retry cursors, revision, and worker count.
- Agent runs may use the current workspace and the actor's own personal home. Each file scope
  stores its exact membership and lifetime. Activity and the Bash receipt keep the chat's scope.
  Recheck all three scopes before later reads and writes. A leave and re-invite cannot revive a run.

- The in-memory clipboard lasts for the current tab and workspace. Paste saves a run, which can
  continue after navigation or reload. Copy and Move share one active bulk run per user and
  chat workspace. Rename has its own queue and is accepted while that bulk run is active.
- Human Copy and Move input use `accept_input` and `append_input`, with at most 100 sources per page
  (`files_TRANSFER_SELECTION_PAGE_SIZE` in `shared/files.ts`; Paste and Bash use the same constant).
  The expected count includes duplicate entries. Page replay must match the accepted page exactly.
  Complete human Move input starts in the accepting transaction. Copy still needs `seal`.
  Bash keeps its checked input and explicit readiness doors. Incomplete input cannot start work.
  After input closes, indexed selection docs remove
  duplicates and children covered by a selected ancestor, including an ancestor on a later page.
  Normalize checks one input and at most 32 exact `by_run_path` prefixes per unit. An unfinished
  walk keeps the completed input cursor and saves its next prefix in `normalizingParentPath`.
  A resumed unit checks the current source path and access before continuing. Completion clears
  the prefix and advances once. Copy uses the same input normalization.
  There is no total selection cap. Sources and destination parents use tagged saved/private
  IDs. The destination path, parent, optional target name, and missing Copy parents are fixed at
  acceptance. A repeated request ID returns its original run; changed intent or expired membership refuses.
- Copy discovers active descendants in pages of 50 before creating output. It keeps its place when
  files move, so an item moved behind its current page may be missed. An unattended Copy reports a
  listed child that vanished or moved and continues with the other items.
- Retry uses the completed file list. If a folder disappeared before Copy finished listing it,
  Activity `progress.total` stays null and Retry is unavailable. Start a new Copy to check that
  folder again. Every publication checks source identity and destination placement. Copy into
  a descendant is allowed when it cannot replace or merge into a captured source. It never discovers
  its own output. Move into a descendant is refused.
- Full-folder Copy checks every included saved child. A child the actor cannot open is locked:
  discovery stores its item as `skipped` with `skipReason: "permission_denied"`, creates nothing
  for it, and does not read inside a locked folder. The rest is copied, and the run still succeeds
  with the locked items counted in `progress.skipped`. Bash `cp` reads the first 100 of these items
  (`files_transfer.list_denied_for_agent`), prints one GNU-style `Permission denied` line for each
  and one `more items were not copied` line for the rest, and exits 1. Apply the actor's pending paths and deletes first.
  Other users' private drafts are not part of that view. Folder lists show the same children as
  locked rows. A draft Move can also bring an item in from a private space the actor has left. Copy
  skips that item the same way. It gives only the name and place from the actor's own draft.
- Move does not discover children, so it does not check them. A folder Move moves the items the
  actor cannot open with it, at Accept too, like a GNU `mv` rename.
- Two file workers may prepare bytes at once. The item records its attempt, assets, payer, and
  completed node. A repeated callback cannot create another copy or bill it again. Reserving
  cross-workspace output IDs does not spend one of the three content-worker attempts.
- Cut and drag/drop queue one selected root at a time. The browser saves all input pages in
  IndexedDB before acceptance. Accepted input replays with the same request ID after reload. Unstarted
  input asks for Resume after the exact receipt check. Storage keys bind the exact user and membership.
  `get_move_acceptance` reads the exact owner/workspace/request index. A late tab can retire accepted
  input after another tab removes its pages. Stop keeps a local header until the server confirms it.
  A lost reply may hide the run ID. A null receipt does not prove no Move was accepted. Keep input
  and Retry. Unknown Stop also keeps its header after reload. Explicit `Forget saved selection`
  removes only browser input and its matching Cut. An accepted Move may continue. It sends no Stop
  and preserves a newer clipboard or request. Completed Cut IDs come from paged receipts.
  The public Transfer Stop door treats missing and unowned runs as a no-op after checking current
  auth and active owned membership. This lets recovery finish after history cleanup. Auth and
  membership failures still refuse. Other Stop doors keep their own rules.
- Saved Move and reviewed pending Save use `files_move_cohorts.ts`. Its indexed work docs stage
  headers, descendants, content, metadata, search chunks and owner overlays in separate transactions.
  Normal names keep their old IDs and content until one small switch selects the complete group.
  Physical repair then drains before the next transfer item. A folder uses the same path.
  Existing Move, scope, Move to Trash and Restore repairs must finish before a new Move starts.
  Review repeats this check after planning, before it selects a new saved view. A repair keeps
  Review waiting with a one-second retry and fresh deadlines. Once repair ends, Review resumes.
  Saved path requests pin that view and use exact normal and selected-path indexes. Missing
  parents use binary path probes during Move. Outside Move, Move to Trash repair keeps the backwards
  lookup because an active child can still have a trashed parent.
  Complete human Move input can join the real parent body after derived writes flush and the budget
  passes. The body ends at the Move root's new queue ticket: that ticket commits alone, because
  every written file adds an index ticket at the end of the queue, and a long click that read the
  queue there lost write conflicts during an import. The first Transfer step after acceptance
  (scheduled at 0 ms) starts the cohort and its ready exact work in the same transaction. Empty
  folders can publish in that step. Only initial cohort work uses the one-quarter budget and
  stops at its first native page. Background calls and nested helpers keep one sixteenth.
  Both check all seven metrics after the overlay flush. Tests keep 25% free after the final flush.
  Owner work probes exact empty ranges before paging. Only private-child, list-row and list-key
  ranges with at most eight small docs can finish directly. The probe reads at most nine docs
  before writes. Larger ranges and resumed pages stay native. Metadata, fields and other growing
  docs keep native pages. Owner sub-steps use the shared budget, with no fixed eight-step stop.
  Every native page ends that transaction. Heavy content work keeps its own step. One action carries
  several committed transactions through `files_move_run.run`. Content and media helpers load only
  for their own steps. Between advances it checks five seconds or 128 advance calls
  and hands off. A content action can take longer. Every selection size uses this worker.
  A scheduled job ID and generation fence late replies.
  The existing 10-minute recovery cron pages every idle group and restarts only a dead owner.
  It leaves running preparation alone and never renews a deadline just to retry.
  A Move or Paste that waits for another Move's group checks every second and keeps its Activity
  deadline fresh. Its Activity has `errorCode: "waiting_for_move"`. If a fixed deadline ends that
  wait, the message is `Another Move in this workspace did not finish in time. Try again later.`,
  with ` Nothing was moved.` before `Try again later.` when no item finished. A failing repair keeps
  the slot and tries again after 30 s, doubling up to 1 h. Stuck repair runbook: see the
  troubleshooting skill (`Move repair stuck`).
- Each preparation transaction checks current membership lifetime, source and destination access,
  local write rules and version pins. A moved folder carries protected children unchanged.
  Replacement checks every removed descendant.
  Source, subtree and name reservations block competing writes. The guard checks each write's file once
  per mutation and drops those answers when a reservation or a parent changes, so a bulk metadata or
  chunk write of one file stays cheap while any Move runs. Security changes can revoke access;
  their clocks prevent a later publication from using stale permission. New files elsewhere in the
  workspace do not stop a Move. Restrict, folder protection and Move to Trash wait while a Move holds
  the workspace, so they never skip the nodes it holds.
- Name and path limits (255 and 1,024 characters): `files_transfer` start checks the new names and
  the destination path. Copy plan checks every item, so a folder copied deeper stops the run before
  any write. The Move header step visits every node, so a folder moved deeper aborts the Move when a
  path below it would pass 1,024. No extra scan runs for this. A Move keeps a name stored before the
  limits. A path already over 1,024 is refused only when it gets longer, so moving it higher works.
  For a descendant, the refusal names the item and its length only when its original parent is
  readable. Below a locked folder, it names the selected source folder and the limit instead. It says
  `Shorten a folder name or move it higher.`.
- Move and Accept have no total selection cap. The limits test measures native worker transactions
  with room for future catalog work. Transaction page sizes never refuse a large selection.
  These path moves stay within one workspace. Cross-workspace Move is refused before output.
  OS links, ownership bits, timestamps, and subtree replacement are not supported.
- Rename starts the same Move Activity. Parent segments use the fixed relative path and source
  pins. Missing folders are after-only candidates, created one at a time. Trashed Rename keeps
  its Trash identity and does not claim a normal active file's name.
- Ready Renames run in order before the next bulk group. The active Move group finishes repair
  first. In-flight Copy workers finish and dispose their callbacks first; progress alone does
  not prove that they have stopped. New Copy workers wait. The two user/workspace/kind/inFlight
  indexes cover source and destination workspaces, including Copy started in another chat.
  All queue reads use exact indexed ranges. A Rename waiting for a conflict answer gives way;
  its pins and access are checked again when it resumes. Stop can cancel a queued Rename alone.
  `list_current` and agent busy polling return bulk first, then an active Rename. A Rename waiting
  for a conflict answer is left out, so it does not block a new Copy or Move. The Activity
  feed and returned run ID expose every queued Rename. Waiting extends the idle deadline;
  fixed Bash deadlines keep their original time.

## Conflicts and concurrent changes

- Check selected-root names after discovery. Check names again in each publication transaction.
  Root claims stay in argument order across planning pages, conflict replies, and worker completion.
  Two selected sources with the same target name conflict even when both would merge into one existing
  folder. Bash `-n` keeps the first claim and skips later branches, while existing folders still merge.
- Keep both allocates `report-copy-1.md`, then `report-copy-2.md`, preserving the extension.
  Publication keeps each planned name. A later outside collision chooses another name while keeping
  the other roots' planned names reserved.
  For Move, Keep both tries 100 counter names per step and saves its next counter. Later steps
  continue until a free name is found. Exact name claims keep other roots' planned names reserved.
  Copy still refuses when its existing name-search attempt limit is reached.
  Copy also supports file replacement. Only Bash `cp` merges a
  folder into an existing one; merge keeps the destination folder ID, metadata, and unrelated
  children. A paste has no Merge: `resolve_conflicts` refuses `merge` ("A pasted folder cannot merge
  into another folder"), and a folder Replace is only for a Move run. File replacement names
  the exact reviewed occupant and content version. Move replaces only an empty folder, never merges
  a nonempty one. A child that another running Move holds counts too. Bash requires `mv -T -f` for exact empty-folder replacement. A file cannot replace
  a folder or a folder replace a file.
- A blocked item has two different shapes, and the review UI must keep them apart. A **name
  conflict** is stored with `conflictKind: "name_conflict"`. It can have a destination document,
  when something already occupies the name, or none at all, when another source in the same paste
  claimed a free name first. A name that another tab or an API write takes after planning is a name
  conflict too, with that item as its destination document, like Explorer and Finder, which check
  names when they reach each item. It asks even when the run already has Replace for remaining
  conflicts, because nobody reviewed that item. An API or agent job cannot ask, so it stops with
  `Destination changed`. An **unavailable item** is one whose source moved, was moved to Trash, or is
  no longer readable, or whose destination folder or reviewed destination changed
  (`conflictKind: "destination_changed"`). The dialog says which side changed.
  The public door returns `conflictKind` next to `conflict` for exactly this reason: `conflict` is
  the destination document and is null in the same-paste case, so it cannot be used to tell the two
  apart. Offer Keep both and Skip for every name conflict. Offer Replace only when a destination
  document exists, because only Replace acts on one, and only for a file or a Move folder. Offer only
  Skip for an unavailable item.
- A Move checks the name twice: just before the item starts its cohort, and again when the cohort
  places the item. If the cohort finds an item nobody reviewed at the name, it refuses with
  `name_taken`. Only a transfer gets this name. A review keeps `destination_changed`, because its
  readers expect that name. `settle_cohort` turns `name_taken` into the same name conflict as above,
  with the item now at that name as the destination document. When the user cannot open that item,
  the item offers only Skip and says `An item named "<name>" is already in "<folder>", and you cannot
  open it. Skip this item or stop.` The check before the cohort stops the whole run with
  `Permission denied` in the same case; the late check keeps the rest of the Move going instead.
- A Rename never offers Keep both or Replace, like Finder. When its name is taken, it offers only
  Skip and says `An item named "<name>" is already in "<folder>". Choose another name.` The dialog
  shows that text instead of the general one.
- Skip creates nothing for that item. Skipping a folder also skips its descendants.
- Source or destination moves, renames, deletion, or lost access pause or refuse the affected work.
  Do not silently use a new path. Recheck membership, ACL, write policy, and workspace purge state.
- Conflict answers include the current run revision and, for replacement, the exact target and
  version shown in that conflict. A new unresolved conflict pauses every later
  publication. Already completed files stay. Replace checks its current destination again.
  Discovery and confirmation must use the same `sourceView`: a human Replace checks saved content,
  even when that person has a draft on the destination. A draft change is not a saved-file change.
- Copy, Move, and Rename results are private job history. Check access when the job reads or writes
  an item, then show its recorded source path, output path, and result. Later moves, renames, or lost
  file access do not rewrite that history. A skipped locked child keeps the path visible when its
  parent was listed; Copy never reads inside that child. The result door still requires a live user,
  active membership, and the same run owner and workspace.
  Saved warnings and errors follow this same [Activity history rule](../../activities/SKILL.md#historical-messages-and-live-data),
  which applies to every file operation.
- Result pages use the stored transfer items and existing cursors. Do not rebuild current source or
  output paths for display. Show full paths as text and explain that locations may have changed.
  New reads, Retry, Continue, and Replace still use current access checks. Historical text grants
  no file access.

## Copied content

- Pin each file's version, snapshot or sealed pending-state recipe, and custom metadata at its first
  successful preparation. Include saved Yjs updates only through that version's sequence. Agent
  reads use the owner's current proposed content. A captured pending branch has its own paged state
  owned by the transfer item. Later edits and metadata changes never refresh the capture. Keep
  content type, text shape, and collaboration mode.
- Prepare independent assets under the attempt, then seal them under `item.capture.artifact` and
  clear their unfinished-asset check deadline in one mutation. Keep `putMayArriveUntil` on the asset.
  Retries reuse sealed content and the same fresh Yjs
  snapshot. Before sealing, missing pinned bytes fail the item instead of copying newer content.
- Recheck the source's identity, type, shape, collaboration mode, and Yjs history at each write.
  Ordinary edits may advance its asset or sequence. Current membership, read access, destination,
  write policy, Stop, Activity deadline, attempt, and work id still control publication.
- New saved output gets new node, content, Yjs, asset, and version docs. Rebuild frontmatter and search docs.
  Remove comment marks. Do not copy comment threads, history, pending proposals, grants, or runs.
- Replacing a saved file keeps other owners' drafts. Advance `pendingContentVersion` once and
  keep it through selected saved views and cleanup. An ordinary Save or Move keeps the version.
  A partial accepted draft uses the published version. Retries reuse the same prepared result.
- Same-workspace Copy keeps exact image/video links. It does not resolve them or import their bytes.
  Missing, hidden, or unready media never blocks this Copy. Copying a media file itself still needs
  read access. Readers check current media access; a copied link grants none.
  Cross-workspace copies rewrite real image and video embeds to destination IDs. Only media the
  user selected with the document, directly or inside a selected folder, is copied. Never copy an
  unselected asset. Plain links and text inside code are not embeds.
  A missing, locked, or unselected link, or one whose media item failed, was skipped, or was
  canceled, stays unchanged. It is stored as a `keptLink` row, copies no bytes, and grants no access.
  A media item still copying and a reader past its read limit still refuse the document.
  Reserve all private output IDs first, copy media before documents, and pin the mapping for retries.
  A completed image/video item keeps its exact output asset ID, without owning the asset. The first
  document mapping must still match that ID. Saving unchanged media is allowed; replacing it is not.
  A copied document saves like any other document. A missing or changed image stays as a link
  and never blocks Save. Large Copy review saves selected media before its dependent documents.
  See the pending spec.
- Cross-workspace media mappings live in `files_media_dependency_sets` and indexed
  `files_media_dependencies` docs.
  In Copy, a sealed set belongs to a transfer capture or cleanup. Publication retires the capture set in
  the same transaction; the proposal keeps no set. Cleanup deletes mapping docs in pages and never
  owns their assets. Capture proofs pin the exact text, set generation, attempt, and organization,
  workspace, and owner-proposal validation versions. A changed version invalidates the proof.
  Copy retries validation and final publication together, with at most three attempts. A change
  that can break a checked embed can still advance the version after the last validation page. A
  document with no embeds skips the version check. Same-workspace Copy needs no media set or proof.
  Each retry keeps the captured bytes and mappings. Lost access still refuses publication.
  Final publication still checks direct access. Before you remove or narrow a validation writer,
  check all four pinned readers: Copy, pending Save, folder Move check, and the Move cohort.
- Stored files get new R2 assets through server-side object copy. Never share asset ownership.
  Copies do not dispatch upload-completed plugin events. Empty copied folders are normal output.
- A file whose upload is still saving can fail after its parent folder was copied. Keep completed
  output and show the first item failure reason in progress and Activity. Item failure messages
  for this case use fixed app text. Other saved warnings and errors may keep names and paths under
  the Activity history rule above. Do not show raw internal or provider errors.
- Save one payer at the first successful billing check and keep it through retries. Stored copies
  check paid plan and `stored_file_bytes` before any private placeholder or asset allocation.
  Recheck that payer's live credits before publication. Stored files emit one `file_upload` and
  count real bytes once. Text files emit one `file_save`. Private preparation, Cut, and folders
  emit no file event.

## Private publication and review

- A new agent Copy target gets an owner-only private node. A file says Preparing until its content
  and create intent are sealed. Preparing files cannot be edited, moved, copied, or saved. A failed
  or stopped preparation retires only that private generation and its owned assets.
- Copy over a saved file creates `pendingReplacement`, bound to its exact saved content version.
  Accept keeps the saved destination ID, permissions, metadata, and history. Text over text keeps
  the destination collaboration mode. Text over stored content uses the source's mode. Replacing
  collaborative text with stored content requires turning collaboration off first.
- Same-workspace agent Move changes a private source's parent and name immediately. A saved source gets a move
  proposal. Its saved name and parent stay unchanged until Save. Both keep the source content type.
- Forced file Move supports every saved/private source and occupant pair. A private occupant must
  be ready and, for a folder, empty. Current access and policies are checked before it is retired.
  The surviving source keeps both proposals' contributing chats. A private occupant's saved
  replacement claim follows the source with the same saved ID and content version.
  A saved occupant with its own pending Move must be saved or discarded before it can be replaced.
- A saved occupant stays intact while a private source claims its name. Single Save and bulk Save
  move that exact occupant to Trash and publish the source at one group switch. Active saved children,
  private children, pending moves into the folder, changed content, a new occupant, or lost access
  refuse the affected Save. Discard, expiry, and moving away keep the saved occupant unchanged.
- Bulk review stores the selected proposal IDs, revisions, and content states. Independent Copy
  outputs save in small units. Indexed prerequisites put copied parents and selected media first.
  A failed unit blocks its dependents, not unrelated copies. Completed saves remain after Stop
  or a later failure. Connected Move, content and replacement work uses the same paged group
  worker, with no total item cap. An unselected affected proposal,
  including another chat's proposal on the occupant, requires a new selection. The worker never
  silently includes it. A partial private Save keeps unresolved text on the same proposal, retargets
  it to the saved source, and removes the completed create and move claims.
  If Move holds a saved proposal when Discard commits, that unit keeps all its changes. It waits
  for release and retries without spending an attempt or counting the proposal as discarded.
- Private destination parents keep their identity through Save using their owner-scoped publication
  receipt. Retry keeps that same parent. A moved or discarded parent pauses instead of adopting
  whichever folder now owns the old path. See the [pending spec](../../files-agent-pending-updates/SKILL.md).

## Workspace boundary

- Compare resolved workspace IDs, not `current` and `personal` selector text. Two selectors can
  name the same home workspace. Same-workspace Move remains supported.
- Both the shell adapter and transfer backend refuse cross-workspace Move with
  `cross_workspace_move`: “Moves between workspaces are not allowed. Use cp to copy files instead,
  or cp -R for a folder. The originals will stay in place.” Bash prefixes `mv:` and exits 1.
- The refusal creates no transfer, proposal, asset hold, charge, or source change. Do not turn
  it into automatic Copy plus Move to Trash or delete. Source cleanup needs a separate user request.
- New copies use destination read access. Replacements keep the destination identity and access.
  Never copy grants, invite source readers, or transfer ownership. Personal home stays owner-private.
  The destination payer pays for storage; agent-run billing is unchanged.
- Copy current content, metadata, and supported write rules. Keep history, comments, and chats
  at the source. TODO: revisit copying versions and comments in a future change.
- A large same-workspace Move works through the transfer job. It has no total selection cap.

## Stop, Activity, and cleanup

- A paste Copy (saved publication) inserts a `copy` op in `files_subtree_ops` at `seal` and at
  `retry_remaining`. A Retry of a Cut (move) paste takes no op, like the first move run. Its busy
  paths are the target folder and the source folders of the same workspace. Source ids come from the
  client, so a node of another workspace adds no path. A file path holds no other path, so a file
  `/a.md` never overlaps a folder `/a.md-old/`. When it overlaps an
  earlier op, like a move or restore still writing there, the op is `queued`: no step runs and the
  Activity has `feedVisible: false`. When the earlier op ends, `files_transfer_db_promote` marks the op
  running, shows the card, resets the deadline, and schedules `advance`. Every copy finish deletes the
  op, so the ops that wait for it can start. A Bash `cp` (proposal publication) takes no op and never
  waits.
- A copy copies the items that are active when discovery reads them. When a restore still runs over
  the source, the items it has not brought back yet are not copied. This holds across workspaces: a
  copy into another workspace takes no op in the source workspace, so it never waits for that restore.
  Tested in `files_transfer.test.ts` ("a copy to another workspace during a restore ...").
- Stop keeps completed copies. It first saves the stopping state, then cancels this run's queued
  work. It drains at most 50 unfinished items per mutation and moves blocked counts to canceled.
  It keeps worker IDs until callbacks or upload leases settle. Publication after Stop is refused.
- A Move racing Stop may commit its current root. Completed roots stay moved. Remaining roots
  stop, and child repair for committed folders still finishes.
- While Stop awaits confirmation, the dialog and Activity say `Stop requested. Waiting for the
  server…`. Track the pending Stop request in `AppActivitiesProvider` so hiding or reopening either
  view does not lose it. Show it even before run details load. A saved stopping or final result takes
  priority. A failed request clears the waiting message and shows the error without claiming the
  run stopped.
- Hide, X, and Escape close the dialog without stopping work. Activity reopens progress or conflicts.
- Transfer Activities are private to the requester, including against other workspace owners.
  Current membership is still required. A folder guest can view, stop, and dismiss their own run.
  Active and history pages are separate, so an old running job stays reachable. Dismiss is per
  viewer. See the [Activity spec](../../activities/SKILL.md) for statuses, counts, and controls.
- Activity sources use `source.kind` (`files_transfer_run` or `plugin_run`). File targets use
  `targets[].kind: file_node`. The source id links the Activity to its run. A transfer source stores
  `transferKind: move|copy` because its `kind` already identifies the producer.
- Attempts expire after 10 minutes. Running file attempts retry while their attempt number is below
  three. Conflict pauses may resume later. Progress refreshes the 30-minute Activity deadline;
  conflict choices expire after 24 hours. Finished history lasts seven days. The transfer cron
  releases expired attempts; common Activity recovery stops overdue jobs and owns history cleanup.
  A queued paste is not stopped at its deadline: recovery moves the deadline and checks its op again.
- Ordinary Bash transfers share the durable invocation's fixed deadline and command-number receipt.
  Replaying a completed tool call does not start the transfer twice. A `cp` or `mv` inside a
  background job (`&`) runs under the job's deadline: `start_for_agent` takes the job's invocation,
  hides the run's Activity from the feed (`feedVisible: false`; the job Activity is what the user
  sees), refuses a stopping job, and on the bounded path a job waits up to 60 seconds for a busy
  lane instead of failing (`get_current_activity_for_agent`). A job Stop stops only that job's own runs. A shell success means its
  requested saved or proposal work completed; waiting, refusal, Stop, and deadline results keep their
  actual exit status.
- Supported plain background `cp` statements can suspend the Bash worker while Copy continues.
  Store expanded arguments, source pages, command number, and shell state before dispatch.
  Start, append, and seal use the same job work-ID fence and exact saved intent. Waiting polls do
  not renew the transfer deadline. Terminal delivery resumes the next statement at most once;
  uncertain delivery fails safely instead of replaying later shell writes. A final admission
  refusal (for example a changed destination) is delivered once as the failed `cp` result:
  `cp: <message>` with exit 1, or exit 124 when admission timed out. Errexit or the next
  statement then applies, and no transfer starts. While another transfer holds the lane, the
  worker waits through `get_current_activity_for_agent`, which does not charge the Files write
  rate limit. A lane waiting for input refuses the `cp`. Losing access while the job is requeued
  ends it as canceled. `save_bash_job_copy_checkpoint` sets the 10-minute admission deadline from
  the server clock, so host clock drift cannot move it. After that deadline the whole job ends.
  Loops, pipelines, redirections, substitutions, and other compound forms keep bounded execution.
- Verified Copy waiting time is excluded from the general 24-hour Bash compute/sleep age.
  Worker generations reject stale queued actions. Stop fences the linked Copy before clearing
  its checkpoint. The Bash job and its Activity remain the visible owner of background work.
- Active Copy, proposal Move and review jobs hold their exact proposals against idle expiry. Source folders
  also protect their not-yet-discovered private children. Retry protects later manifest pages
  before their new holds are installed. Holds grant no read or write access.
- If Move closes proposal membership before an accepted Copy publishes, Copy keeps its captured
  content and shows `waiting_for_move`. Its existing worker callback returns the item to the queue.
  The run waits for Move to finish before trying again, with the same access and deadline checks.
- Retry renews holds on its existing private destination and prepared parents at admission.
  Completed output pins the proposal ID, private creation generation (or null), and replacement
  asset (or null). Keep that pin across completed-item clones, but clear it for a fresh attempt.
  Edits and renames of the same proposal keep retention; a new replacement at the same target does not.
- Completed output gets a fixed four-hour review window from producer completion. Release pages
  install that deadline before deleting holds; repeated release never starts another window.
  An active workspace view parks the exact hold release until repair wakes it. Expiry leaves
  that workspace's proposals alone and retries its check after 60 seconds.
  Cleanup callbacks check the current cleanup-task ID, generation, deadline, and holds.
- Failed or expired attempts hand unfinished upload staging to the exact-key deletion ledger,
  including the asset's `putMayArriveUntil`. Allocation sets it to 25 minutes later: two ten-minute
  action windows for the worker and nested R2 copy, plus the existing five-minute upload margin.
  Cleanup copies this deadline without adding the margin again. It must not use the attempt's
  enqueue time, because a queued worker may start near attempt expiry. An automatic retry keeps sealed capture assets. A name
  conflict also keeps them for Keep both. Skip, Stop, source/destination conflicts, permanent failure,
  and run deletion release unused capture assets, including assets that already have R2 keys.
- Publishing the file, its content and version docs, billing event, receipt, and capture ownership
  handoff is one mutation. The item then has no asset ownership. A lost response or later run
  deletion cannot remove saved output or bill it twice.
- A private text completion creates fresh states for the exact destination proposal, then releases
  the capture states and transport assets. A stored-file completion hands retained asset holds to
  that proposal. Transfer cleanup cannot reclaim those holds after handoff. Save later moves them
  to the saved file; Discard gives them to durable cleanup.
- User and tenant purge stop runs before draining their items and Activity viewer state in batches of 50.
  Private run cleanup never deletes completed files retained in a shared workspace.
- Purge finds runs by source, destination, or chat workspace. It fences workers before draining
  their items, holds, mapping sets, and Activity. Account cleanup also uses their user indexes.
  Keep completed output in a surviving workspace. Missing work items prevent late publication.
  A drain can need another pass while deleting zero docs. Keep its unfinished result through
  user cleanup; do not remove user or membership records until the producer drain finishes.

## Verification

- `convex/files_transfer*.test.ts`: ownership, discovery, names, Stop, retries, expiry, and receipts.
- `convex/files_nodes_content*.test.ts`: saved content, new assets, comments, billing, and races.
- `convex/files_transfer_selection.test.ts` and `convex/files_transfer_holds.test.ts`: paged intake,
  large discovery, exact replay, long-running output, and retry retention.
- `convex/files_transfer_media*.test.ts` and `convex/files_pending_media_save*.test.ts`: selected media,
  exact versions, partial Save, and linked review units.
- `convex/files_nodes.move_nodes.test.ts`: public Move and Rename permissions, scope and names.
- `convex/files_move_cohorts.test.ts`: linked cycles, one group switch, Stop and cleanup.
- `convex/files_pending_overlay_limits*.test.ts`: full transaction costs and catalog reserve.
- `convex/files_pending_updates.structural.test.ts`: all saved/private Move pairs, exact replacements,
  contributor review, empty folders, late edits and children, partial Save, Discard, and expiry.
- `convex/files_pending_update_runs*.test.ts`: selected connected units, transaction bounds,
  preparation, retry, Stop, and cleanup.
- The normal test commands omit only seven checks: "saves 1,000 Copy outputs beside one ordinary
  edit", "plans 10,001 unrelated saved Move proposals as 10,001 units", the 2,001-descendant Move
  scale check, the 16-owner overlay budget check, the Copy that copies 101 media files (the
  normal run lowers the media page from 50 to 3 and copies 4), the Move of 201 selected files (the
  normal run lowers the view's 200 moved roots to 20 and the input page from 100 to 10, and moves 21)
  and the review that saves 101 Copy media before their document (the normal run lowers the review
  page from 100 to 10 and saves 11). They carry the `full-size` tag, and
  `vitest.config.ts` filters that tag out, so `-t` cannot pick them by accident.
  `vitest.full-size.config.ts` flips the filter. Run them with
  `vp env exec pnpm --dir packages/app run test:files:full-size`.
  This command keeps every input and assertion. It runs the files one at a time.
  These checks write a lot of docs, so they can take hours. The Copy and
  planner checks have no test time limit. All other checks keep their time limits.
- `server/bash*.test.ts`: foreground and background-job transfer commands, invocation replay, cwd identity,
  mixed operations, exit status, and deadlines.
- `convex/activities.test.ts` and `convex/data_deletion.test.ts`: private controls and bounded cleanup.
- Browser steps: [Files Cut, Copy, And Paste](../../app-playwriter-harness/references/files.md#file-cut-copy-and-paste).

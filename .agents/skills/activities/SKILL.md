---
name: activities
description: Activity job status, progress, controls, visibility, plugin opt-in, deadlines, recovery, and history cleanup. Use when changing the shared job record, its feed or file badges, or a producer's Activity adapter.
---

# Ownership

[activities_db.ts](../../../packages/app/convex/activities_db.ts) owns the shared state helpers.
[activities_feed.ts](../../../packages/app/convex/activities_feed.ts) owns feed pages and their visibility checks.
[activities.ts](../../../packages/app/convex/activities.ts) owns controls and producer dispatch.
Feed reads do not load producer or editor handlers. Both dismiss mutations use the same feed helpers.
The producer owns its files, credentials, attempts, conflicts, and result receipts. Update both
in one mutation. Workpool delivers work; it does not decide whether a job succeeded.

- Every transfer, pending review, plugin run, Bash background job, "Apply to contents" protection job,
  Trash or restore job, and move or scope job (`files_subtree_ops`) has one Activity, created with
  the run or op. Moving a few files and empty folders to Trash, or a small restore, move, or scope
  change, that finishes inside its request makes no run, no op, and no Activity. Moving a folder with
  items inside to Trash always has a job, because the request stamps only the named items. A
  move to Trash that refused or could not find some named items keeps its run and Activity, even when it finished inside the request, so the person can see what
  was not moved to Trash (`progress.blocked`). When the request's own check refuses every named item, the
  request answers with the error and makes no run and no Activity. Each refused named item counts
  once in `total`, so the counts still add up.
  Items the Trash check counted that somebody else moved to Trash, deleted, or moved out before the
  apply reached them count as `skipped` when the job ends.
- Trash can stay in Checking while covered-path records catch up. Its Activity remains running.
  When the records are complete, the job repeats its access and safety checks before stamping.
  This wait is not a failed step. Path-record work has its own recovery, since cleanup can outlive
  the original op and Activity.
- A move to Trash or restore job started by the public API `files/delete` or `files/restore` stores the
  key in `files_archive_runs.credentialId`. Its background steps treat a revoked key like a lost
  membership, with their own message. The person still sees the job card in the app. Through the API,
  only that key reads the job with `files/jobs/get` (public-api skill, "Organize routes").
- A restore started by a plugin run through `files/restore` stores the plugin's pins in
  `files_archive_runs.plugin` instead of a key. Each step checks them, and a failed check stops the
  job with its own message, like a lost key. The person still sees the job card. Through the API,
  runs and pages of the same installation and pair read it with `files/jobs/get` (public-api skill,
  "Plugin job status").
- The in-app agent reads the user's own Trash jobs with `jobs --activity ID`
  (`files_transfer_status.get_activity_for_agent`), like Move and Copy. Another user's Trash job is
  unavailable. `trash ls` shows the Activity id next to an item while the user's own job runs.
- A restore started by `files/restore` keeps its run and Activity even when it ends inside the
  request, so a retry with the same request id can find it. Nobody can answer a clash question for it,
  so it fails with the reason where an app restore would wait for a choice.
- A transfer job started by `files/move` or `files/copy` stores the key in its run origin
  (`files_transfer_runs.origin.credentialId`) and follows the same rules.
- `source.id` and `activities.by_source_id` are the only link. Do not add a backlink to the run.
- Activity owns requester, status, progress, result kind, safe errors, and common times.
  Producer copies of tenant and user IDs exist only for immutable indexes.
- Transfer `step` describes executor work. It is not a second lifecycle status.
- A human Move or Rename uses one transfer Activity even for one root. Cohort preparation and
  physical repair use that Activity. Progress counts a root once at its publication switch.
  Stop keeps published groups and lets repair finish. Move waits for repair before the next root.
  Private direct Save shows its queued review job as a toast (see "Job toasts"). Accept counts every item in a linked group
  once at the switch, before physical repair ends.
- Rename is accepted during the requester's Copy or Move. Ready Renames run in order at the
  next free group boundary. Copy workers drain before Rename starts. A Rename that needs a
  conflict answer gives way. Each later step checks its saved pins and captured membership again.
  Transfer Activities store `source.isRename` so queue reads never scan job history.
- Human Files jobs save membership ID and lifetime. Workers require that same active lifetime.
  Account-deletion plugin events keep their service checks and can run after their actor leaves.
- A missing Activity for an existing run is an invariant failure. Do not add a second status
  field or an old-record fallback to hide it.
- Producers import only `activities_db.ts`. That module must not import producers or public
  handlers. This keeps static dispatch imports from forming a cycle during module setup.
  Do not use dynamic imports in queries or mutations: the deployed Convex runtime rejects them.

# Lifecycle and progress

Active statuses are `queued`, `running`, `awaiting_input`, and `stopping`. Finished statuses are
`succeeded`, `partial`, `failed`, `canceled`, and `timed_out`.

A Bash background job is the one producer that moves an Activity backwards. A job that pauses goes
from `running` back to `queued` while it waits for its next run, and `startedAt` keeps the first
start. Read a paused job as still alive, not as one that never started.

A plain background MIME `find` uses this same Bash Activity while its search prepares.
Its phase is available through an explicit job status read. Stored stdout/stderr contains
only actual command output. Stop cancels the search, not shared pending-path jobs.
Move/Copy status reads report Activity completion and current indexed-search readiness
as separate facts. A finished transfer can have later path work; a ready search does not
mean proposed changes were saved.

`activities_db_finish` accepts only active work. A late callback cannot change a finished result
or extend its retention. Transfer, review, and protection producers use `activities_get_result_status` for
natural completion, with counts from their item receipts:

- Natural completion with no failed, blocked, or canceled items succeeds, including all-skipped work.
- Natural completion with completed items and unsuccessful items is partial.
- Failed or blocked items without completed items fail. Canceled items without completed,
  failed, or blocked items settle as canceled, including a discarded Preparing file.
- User Stop settles as canceled; an execution deadline settles as timed out. Completed outputs stay.
- `resultKind` distinguishes saved work, proposals ready for review, discarded proposals, plugin
  results, and Bash job results (`bash_result`). A proposal preparation job does not claim that the proposed file was saved.

Progress has one unit and counts discovered, completed, skipped, failed, blocked, and canceled
items. A retry does not add another item. `total` stays null while discovery is incomplete. A
terminal job stopped during discovery keeps that null.
Such a job offers no Retry (`canRetry` needs a known total), because its item list is incomplete.
The user starts a new Copy instead.
When the total is known, terminal outcome counts sum to it. Conflict choices move items out of
blocked; Stop marks only unfinished discovered items canceled.

Activity keeps creation time, `updatedAt`, optional `startedAt`, `stopRequestedAt`, `finishedAt`,
and `expiresAt`, plus `deadlineAt`. Attempts keep their own upload leases. Pending proposals keep
their own expiry. These clocks serve different owners.

# Historical messages and live data

Activities are like notifications: saved warnings and errors record what happened. They may keep
names and paths the requester could read when the message was made, even after a rename, move, or
loss of file access. That alone is not a bug. Choose which fields need live data case by case;
do not require every Activity field to refresh or hide old text after access changes.

This applies to every file operation: Move, Copy, Rename, Trash, Restore, Delete permanently,
uploads, Save, Discard, and others. Their saved warnings, errors, and recorded names and paths may
stay unchanged in Activity logs, run details, and job API responses. Trash refusals are one example,
not an exception. Keep the existing rules for who may read the job. This history gives no permission
to open a file or take a new action. Live file details, actions, and shared plugin Activities keep
their current access checks below.

# Visibility and controls

`activities_feed.list_page` returns separate active and history pages, each capped at 50 scanned Activities.
The bell starts in My jobs. Omitting `spaceId` selects jobs by `startedByUserId`.
This includes private jobs and visible plugin jobs the person started by upload, a click or an authenticated manual run.
Automatic work and admin commands without an identity have no starter. The starter gains no rights.
If a target moves or becomes unreadable, My jobs keeps a status and time with “An item you cannot open”.
The bell counts a job waiting for input once from My jobs, even if it is also in a space.
Null selects General. A space ID selects shared jobs published there. The first target fixes the space.
Recheck the plugin and its person before publishing. Recheck space membership on every page.
Hidden outputs or dismissed entries can consume a page. Keep the raw
continuation and follow `isDone`; an empty visible page does not prove the feed ended.

- Transfer, review, Bash job, protection job, Trash job, and move or scope job Activities are private
  to their requester, including against other workspace owners. Their standard titles contain no source
  names or paths; saved warnings and errors follow the history rule above. Move to Trash jobs are titled
  "Move files to Trash" or "Restore files". A Move to Trash that ends inside the request with nothing
  refused leaves no job and no card, unless an API key started it: a key's delete or restore always
  keeps its job, so a retry with the same request id finds it. A move job (source kind
  `files_subtree_op`) is titled "Move files" and shows in the feed. A scope job (the
  access update after a Move to another space) is titled "Update file access" and has `feedVisible: false`: it exists only so the recover
  cron finds the op. A protection job, a Trash job, and a move or scope job have no targets at all.
  Live file paths in details recheck access separately from saved messages.
- Shared plugin Activities require current access to every target. A missing target or a changed
  target path or source space hides the Activity from the space feed. My jobs keeps its status and time.
  A shared Activity with no target requires workspace read.
- The server returns allowed controls after visibility checks. UI code uses those controls.
- `request_stop` accepts an Activity ID, checks scope and requester, and dispatches through an
  exhaustive source switch. A folder guest may stop their own work without workspace write.
  Repeated Stop is harmless. Plugin Stop stays unavailable until its producer supports it.
  `activities_get_controls` gives no Stop to a move or scope job, to an ordinary Trash job, or to a restore
  job unless it is `awaiting_input` on a name clash, or to a Move whose repair is stuck
  (`errorCode: "move_repair_stuck"`). `request_stop` refuses when `canStop` is false.
- Forced moves to Trash have Stop. They visit children before their parent and keep denied branches active.
  Stop, a revoked key, or a lost Read-only grant keeps completed changes and leaves unfinished parents
  active. Their paged results keep a generic row when current access no longer allows the item's path.
- Delete permanently (`files_archive_runs` with `archiveKind: "purge"`, title `Delete files permanently` or
  `Empty Trash`) has Stop. It stops between nodes: a node it started deleting always finishes, and
  what it did not reach stays in Trash. A purge that kept items (Read-only, no manage, busy) ends
  `Partly completed`, not `Completed`, and its job dialog lists them under `Not deleted (N)`.
- Dismiss applies only to finished work. `activities_user_states` stores one dismissal per viewer
  and Activity. It does not change another viewer's feed or stop execution. Bulk dismiss pages only the selected list.
- `AppActivitiesProvider` keeps pending Stop requests across dialog and bell changes. Different
  jobs can await Stop at once. Server stopping or final status takes priority over the pending label.

Active pages use latest update. The bell keeps running cards in creation order so Stop stays in place.
History sorts by finish time. The bell can load older pages.
File badges combine the first pages of My jobs and the file's space, once per job.
An output can miss its badge if another person started the job in a different space.
See [activities.ts](../../../packages/app/src/lib/activities.ts).
An open file shows running jobs first. It can also show a failure, partial result, or timeout
from a finished non-plugin job. Finished plugin runs appear in Notifications or plugin run history.

# Feed cards

[app-notifications.tsx](../../../packages/app/src/components/app-notifications.tsx) shows every job with
progress (transfer, review, protection, moving to Trash, and restore) the same way:

- While it runs: a `MyProgressBar` and `Copying 4 of 10 files…`. The bar counts every finished outcome.
  While `total` is null, the bar has no value and moves, and the line is only `Copying…`.
- When it ends: one line, `Copied 12 files.`. Failed and blocked items make it `Copied 10 of 12 files.`.
  Skipped items are left out: they were already in place, or the person chose Skip. The meta line says
  `Completed`, `Partly completed`, `Failed`, `Stopped`, or `Timed out`.
- One status icon, [activity-status-icon.tsx](../../../packages/app/src/components/activity-status-icon.tsx),
  shows on the card and in the job dialog heading. It reads `data-activity-status-icon`: `running` (accent
  circle, it spins only while the status is `running`), `action_needed` (yellow warning triangle),
  `succeeded` (green check), `partial` (lime dashed circle with a check), `failed` (red x, also timed
  out), `canceled` (gray minus). Icons never have a background. An invitation card shows a gray mail
  icon in the same column.
- A refused item, like a read-only file, is expected. So an ordinary move to Trash (not a restore) or a protection
  job that is `partial` only because of blocked items shows as `Completed` with a green icon. The
  "N of M" count still includes the refused items, and the Trash job dialog lists them under
  `Not moved (N)`, grouped by their reason. Items the person cannot open are only counted. The job dialog also lists the named items it trashed (`files_archive_runs.get`
  returns `archived`).
- Forced moves to Trash keep the shared `partial` status and warning icon when they leave any branch behind.
- `awaiting_input` (only a transfer or a restore name clash) shows `Action needed`, the line
  `N name conflicts need your choice.`, and a `Resolve` button. It shows no bar.
- The button is `View progress` while the job runs and `Open` when it ends, both `ghost-highlightable`.
  A protection job has no dialog, so it has no button.
- A published Move whose repair failed 3 times in a row keeps status `running` with `errorCode:
  "move_repair_stuck"`. The card shows `Needs help`, the error message, no bar, no Stop, and a
  `Try again now` button (`activities.retry_move_repair`, starter only, rate limited). The Move
  dialog says `Files moved. Cleanup needs help.` A later good step clears the code. An abort that
  never published gets no notice, and a Stop's `canceled` or `timed_out` code is never replaced.
- A Move or Paste that waits for another Move has `errorCode: "waiting_for_move"`. The card line and
  the dialog say `Waiting for another Move in this workspace to finish.` They never name the other
  Move or its files. A Move that already waits in the publication queue and has a Move or Review
  ahead follows the queue rule below: it times out with `Another Move in this workspace did not
  finish in time.` when that job does no work for a whole deadline. A Paste without a ticket waits
  for the other Move with no such limit.
- A Move or Paste that waits for search indexing in its workspace (an index run holds the
  publication slot, or the slot is free and the ticket just before its own is an index run) has
  `errorCode: "waiting_for_index"`. The card line and the dialog say
  `Waiting for search indexing in this workspace to finish.` It is a pause, not an error: the deadline
  moves while the queue moves (the ticket just before its own changes, the first ticket changes, or
  the job at the front does work: an index
  step, or a Move or Review step that did not fail). Only a queue whose first job does no work for a
  whole deadline times it out, after one or two deadlines,
  with `Search indexing in this workspace stopped making progress. Try again later.` (plus
  `Nothing was moved.` when no root moved yet).
- The bell count adds each active Activity in `awaiting_input` to the unread notifications. It drops
  when the person answers the clash or the job ends.

# Job toasts

Design principle: a job the person starts shows a toast, not a dialog. Its dialog opens by itself
only when the job needs an answer, like a name conflict choice. Finder, Explorer, Google Drive and
Dropbox show no dialog for work that needs nothing from the person.

- [activity-job-toast.tsx](../../../packages/app/src/components/activity-job-toast.tsx) shows one toast per job
  and replaces it when the job ends: `Moving 2 items…`, then `Moved 2 items.`, `Moved 1 of 2 items.`,
  `Nothing was moved.`, `Stopped moving 2 items.`, or `Could not move 2 items: <reason>.` View or Details
  opens the job dialog. The Activity card still opens it at any time.
- Rename, Paste and drag Move use it through `FilesClipboardProvider.watchRun`. When the run starts
  to wait for a conflict choice, the toast goes away and the dialog opens.
- Save and Discard reviews use it through `AppActivitiesProvider.watchReviewRun`. They never ask, so
  their dialog never opens by itself.
- Delete permanently and Empty Trash use it through `AppActivitiesProvider.watchArchiveRun`, with
  `Deleting` / `Deleted` (or `Emptying` / `Emptied`). A delete that ends inside the request shows a
  plain toast instead.
- When a job's buttons go away with the rows they acted on, give focus to the panel, so a keyboard
  user keeps their place. The dialog no longer does this.

# Plugin opt-in and clocks

Plugin Activities start with `feedVisible: false`. `start_run_activity` reveals that existing
Activity, sets the title and source target, and keeps prior output targets within the 20-target
cap. It still requires a source file. A second opt-in returns the existing refusal.

Plugin `timeoutMs` predicts duration. It sets `expectedFinishAt` and may show Overdue. It never
stops execution. The server deadline is separate. Recovery clears the token and fences output
before finishing as timed out. The cached principal carries the earlier of token expiry and
Activity deadline; its consumer checks the clock after reading the cache.

The existing plugin run-history query still returns `queued`, `running`, `succeeded`, or `failed`.
It derives that response from Activity; canceled and timed-out outcomes map to failed there.
The paged `plugins.list_run_history` query reports the full status and original actor/chain pins.
Scheduled runs stay hidden and cannot opt into the feed. Terminal paths clear tokens and temporary
state. Plugin history stays thirty days, and scheduled history six intervals when that is longer.
See the [plugin runtime spec](../plugin-system/SKILL.md).

# Recovery and deletion

- `activities.recover_expired` scans at most 50 expired jobs and dispatches to each producer.
  It reads its page before changing statuses. Stopping-only pages wait for the next cron, so an
  upload lease cannot cause an immediate retry loop.
- A Move or Review that waits in the index queue (`queueWait`) checks the queue at its deadline in
  its own step. `recover_expired` and the review recovery cron only schedule that step (the Move's
  poll or the Review's `advance`) and do not count it as processed. Why: the check reads the first
  ticket, which every index step deletes. In a shared batch it would lose write conflicts to one busy
  workspace, and every other expired job would wait too.
- A protection job (`files_write_policy_runs`) has no worker. Stop and the deadline finish its Activity
  at once, and a step that was already scheduled then does nothing. Its progress, `updatedAt`, and `deadlineAt`
  move only when 50 more items are counted or the job ends, so the deadline works as an idle limit. See the
  [read-only spec](../files-read-only/SKILL.md#apply-to-contents).
- A move to Trash or restore job (`files_archive_runs`) is not stopped by its 30-minute idle deadline.
  Recovery moves the deadline and schedules the step again (`files_subtree_ops_db_recover`). A restore
  that waits on a name clash is `awaiting_input` until `resolve_conflicts`, with a 24-hour deadline
  like a paused paste. The clash can be of a top item or of an item inside a restored folder. Only that wait can time out (`timed_out`) or be stopped. Its Stop ends the whole
  Restore request, with the queued restore jobs of that request. A restore or forced move to Trash
  that already changed items and then ends early (Stop, timeout, a failing step, a lost membership)
  shows `stopping` first. Its steps give Trash entries to the items it left in Trash, then it ends
  with the stored status. See the Trash entries principle in the
  [Files explorer spec](../files-explorer-tree/SKILL.md#trash-view-and-delete-permanently). The done
  part stays in Trash or restored. The restore jobs of one Restore request run one at a time: the
  ones after the first start as `queued`, with `feedVisible: false`, a 24-hour deadline, and no
  scheduled step. A restore
  also waits as `queued` while it overlaps another subtree op. A move to Trash or restore op marks at most
  64 paths busy, so one with many top items can mark a whole shared folder, or `/`, busy. When an op ends,
  `files_subtree_ops_db_delete` starts each waiter that overlaps nothing any more: promote marks it
  `running`, shows its card, and schedules its first step. Each waiter's check reads every op of the
  workspace, so the delete stops near the transaction limits and `files_subtree_ops.release_waiters`
  goes on with the rest. A queued job whose deadline passes gets 24 more hours.
- One workspace has at most 1,000 live subtree ops. This keeps those workspace reads small. A new
  move to Trash, restore or purge that would pass the limit is refused with "Too many file jobs are
  running in this workspace. Wait until some finish, then try again."
  (`files_subtree_ops_db_check_live_limit`). A Restore request needs one op per delete operation, and
  it starts none of them when they do not all fit. Scope and copy ops count, but they are never
  refused: a scope op comes from a sharing change, and a person runs one copy at a time. The count
  does not bound bytes: a few hundred large ops (long paths, or 500 named items) can still pass the
  read limit. The user accepted this on 2026-11-13.
- A copy that runs during a restore copies the items that are active when it reads them. Items the
  restore has not brought back yet are not copied. This holds for a copy into another workspace too,
  which never waits for an op of the source workspace.
- A move or scope job (`files_subtree_ops`, source kind `files_subtree_op`) has a 5-minute deadline
  (`files_subtree_ops_RECOVER_AFTER_MS`). `recover_expired` never stops it. It moves the deadline and
  schedules the step again. Each scheduled step carries a step number, so an old step that still runs
  does nothing. A successful scheduling mutation also creates one retry for that step 60 seconds
  later. If the first step worked, the retry does nothing; if it failed, the retry runs the same step.
  A queued paste Copy recovers the same way instead of stopping. The last step deletes
  the op and finishes the Activity as `succeeded`.
- A step that throws saves nothing, so the deadline checks count it. `files_subtree_ops_db_count_recover`
  saves the step number on the walk (`recoverStep`, `recoverCount`). The first check only saves it. When
  the next 3 checks in a row find the same step, and no Move holds the workspace slot, it logs
  `Subtree op step keeps failing` and sets `errorCode: "subtree_op_stuck"` with a short message. A later
  check that finds a new step clears it. A move or scope job and a move to Trash or restore apply keep
  trying, because ending halfway would leave old access inside. A move to Trash check or a restore
  discover or check changed nothing yet, so it ends as `failed`. A step that fails on every try is
  then always logged, but an ordinary move to Trash apply or scope step still needs a code fix to finish.
  Forced moves to Trash can end safely after repeated failed steps and keep completed changes. Delete
  permanently ends the same way, but only between files, and its message says that items it already
  deleted stay deleted. A scope job's
  Activity is hidden from the feed, so only the log shows its notice.
- `files_transfer.recover_expired_attempts` only releases expired transfer attempts. Do not put
  a second job deadline or history scan back in that module.
- `files_pending_update_runs.recover` checks interrupted selection uploads, planning leases, and
  active units every five minutes. It retries planning at most three times and checks the Activity
  deadline before resuming work. It does not scan finished history.
- `activities.cleanup_history` owns retention: seven days after transfer, review, Bash job, protection job, Trash job, or move or scope job finish and thirty days
  after plugin finish. Scheduled plugin history stays six intervals when that is longer than thirty days. A move or scope op is already deleted when its walk ends, so cleanup deletes only its Activity. A Bash job row can hold a 700 KiB result, so a pass reads at most eight job rows and reschedules for the rest; the job row is deleted with its Activity, while the foreground Bash call row beside it stays until thread purge. It stops a pass after a bounded child cleanup page. Each producer deletes
  its own receipts. Transfer and review producers also release their proposal holds first. Dismissal docs drain first. The Activity and its producer are then deleted together.
- Expiry means history is old enough for a cleanup attempt. It does not bypass the producer's safety
  checks. Cleanup reads at most 50 due Activities across its status ranges. A blocked Activity uses
  a batch slot too. Ready history in the same batch can still be removed.
- A producer that returns `done: false` with zero deletes is waiting for other work. Cleanup keeps
  its expiry unchanged. A pass with no deletes stops the immediate chain; the daily cron tries
  again. Once the block clears, cleanup can delete that history and continue. A pass that deletes
  docs makes progress and schedules another pass while work remains.
- A Retry can briefly keep an old finished transfer alive while it copies the old item list.
  The block ends when that copying step ends; it does not wait for the whole Retry to finish.
  Ordinary unfinished Transfer Moves normally stay active until repair ends, so they have not
  entered expired-history cleanup yet.
- A whole batch of blocked history can delay ready history beyond that batch. High volume alone
  does not prove a lasting backlog. Moving expiry into the future would change batch selection,
  not deletion safety, and would also need a continuation after a pass that deletes nothing. Keep the
  current daily policy unless a real sustained backlog justifies a new cleanup design.
- Deleting history does not delete saved files or pending proposals. Asset deletion jobs retain
  exact R2 keys and late-upload deadlines independently of Activity history.
- A history pass stops after a Review producer deletes a child page. Its graph cleanup uses bounded
  index ranges with `take`. The next transaction continues child cleanup before later history.
- Transfer and review history cleanup wait for active cohort repair before releasing holds.
  Completed cohort docs stay after their parent is gone only while delayed storage resources or
  parked workers still need them. Their own indexed cleanup drains child docs, then the cohort.
- User deletion drains that user's dismissal docs. Tenant purge drains all dismissal docs for each
  Activity. Follow the [data deletion spec](../data-deletion/SKILL.md).

# Verification

Use `convex/activities.test.ts` for feed privacy, pagination, controls, deadline dispatch, and
retention. Producer tests cover final publication, late callbacks, tokens, and saved outputs.
`convex/files_pending_update_runs.test.ts` also checks review recovery and shared history cleanup.
`convex/files_write_policy_runs.test.ts` checks the protection job steps, Stop, deadlines, and cleanup.
`convex/files_archive_runs*.test.ts` check Trash and restore job steps, Stop, clashes, and cleanup.
`convex/files_subtree_ops.test.ts` checks op overlap and how waiting ops start. `convex/files_nodes.move_nodes.test.ts`
checks the move and scope job Activities and walks.
`src/components/app-notifications.test.tsx` and `src/components/files/files-clipboard.test.tsx`
cover shared Stop state and the visible results. Verify reachable flows in the running app too.

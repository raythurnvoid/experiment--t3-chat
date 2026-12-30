---
name: data-deletion
description: Data deletion, account deletion, admin user data reset, delayed purge queues, R2 asset cleanup, and Workpool deletion orchestration. Use when changing `packages/app/convex/data_deletion.ts`, `data_deletion_requests`, `users.delete_current_user_account`, `users.hard_delete_user_now`, organization/workspace delete purge behavior, or tests for deletion retention and cleanup.
---

# Required Companion Rules

Load each companion skill that owns the affected boundary:

- `../convex/SKILL.md` before changing Convex functions, validators, schema, or tests.
- `../auth-system/SKILL.md` for user-facing account deletion, deleted-account recovery, Clerk cleanup, anonymous auth, and billing cancellation behavior.
- `../organizations-tenancy/SKILL.md` for organization/workspace ownership, memberships, default tenant rules, and tenant purge semantics.
- `../quotas/SKILL.md` when quota docs or usage counters are touched.
- `../access-control/SKILL.md` when role assignments or permission grants are touched.

# Mental Model

- `packages/app/convex/data_deletion.ts` owns delayed and destructive cleanup.
- `data_deletion_requests` is the shared queue. `scope` is `"user"`, `"organization"`, or `"workspace"`. `eligibleAt` gates retention/delay.
- User deletion is two-phase: phase 1 tombstones and deactivates access, phase 2 finalizes after retention.
- Organization/workspace deletion is also split: UI-facing mutations remove structure/access immediately where needed, then the data deletion worker purges heavy tenant content in batches.
- Admin data reset is not account deletion. It preserves the account and default tenant while deleting reset-owned content.
- Large deletes must remain retryable, bounded, and idempotent. Keep limited indexed reads and leave queue docs in place while work remains.
- Keep `files_space_members` in Trash. Permanent deletion drains the space's members before
  removing its folder. Workspace purge drains the tenant index. User cleanup drains the principal
  index before finalizing the account.
- Personal plugin file consents drain before their pair, installation or saved
  root. Pair cleanup reads `plugins_file_consents.by_pair` in batches. User,
  installation and workspace cleanup select pairs through `by_user`,
  `by_installation_user_lifetime` and `by_organization_workspace`. Saved-root
  purge uses the `by_rootNode_open(rootNodeId)` prefix, including ended consents.
  The purge marker refuses new selections while it drains. Cleanup queues one
  empty-root check per affected node; ordinary shares or other open consents
  keep that root alive. Uninstall and user cleanup preserve saved Files.
  Workspace cleanup removes grant jobs and authority clocks after pairs. The
  organization-wide job and clock go beside the organization doc. Late workers
  stop on the missing tenant or workspace purge marker.
- Subtree op deletion also removes its covered-path records. Large sets leave a path cleanup job.
  Workspace purge drains these jobs after the ops, including their saved input chunks. Cleanup must
  finish even when the original Activity is gone. Never delete only the job marker: incomplete
  records would then look safe to the Trash fast check.
- Human Messages personal state belongs to an exact workspace membership. User and organization
  member cleanup drain its joins, reads, followers, inbox receipts, summaries and member jobs.
  Cleanup subtracts stamped count contributions before deleting sources and never creates new
  summaries. Workspace purge drains all Messages content, jobs and clocks
  through exact tenant indexes. It runs again before each workspace structure batch, because later
  membership or grant deletion can advance a clock. The organization-wide Messages clock and
  dispatch job have a null workspace id; delete them beside the organization doc in the final
  transaction. Capture sees the deleted tenant and cannot recreate those rows on flush.
- Node deletion removes its current content head. Existing paged cohort cleanup removes prior
  and candidate heads. Old history must never select or delete the current content owner.
  Preparing and current heads retain their content and Yjs snapshot assets until they retire.
- The daily history cleanup (`files_nodes.cleanup_old_snapshots`) deletes only old text versions
  (asset kind `content_snapshot`). It keeps every old version of a stored file (`upload` and
  `content`). A Replace writes the version of the old bytes together with the version of the new
  ones, so the time slots would always drop the original after one day. How long to keep old stored
  versions, and if their deletion gives storage back, is an open product decision. The text backup
  that a Replace or a Restore saves is a `content_snapshot`, so the time slots still drop it after one
  day. That is part of the same open decision. A file that a Move holds waits for a later run.
- MIME search cleanup deletes stream, page-receipt and resolver-work docs before `files_type_queries`. Account and workspace purge also drain sparse pending type entries and pending resolver work. The expiry cron retries partial search cleanup; each search lives at most 24 hours before cleanup becomes eligible.
- Private storage counters survive deletion while held resources still await cleanup. `quotas_db_delete` marks them retired; cleanup indexes skip those counters. Final resource settlement releases by quota ID and deletes the last retired counter. R2 outages must neither erase accounting nor block account or tenant deletion. See the quotas spec for recovery and zero-byte holds.
- Tenant, workspace, and account purge are named file-policy exceptions. These flows delete the whole
  lifecycle scope, so they do not call normal writable guards. They delete protected subtrees like other
  content. See [files-read-only](../files-read-only/SKILL.md).
- Only these flows and Delete permanently (below) hard-delete a member's real file. Everywhere else
  "delete a file" means move to Trash: the UI delete, the agent, and the Council delete-meeting workflow,
  which moves the meeting folder to Trash through `/api/v1/files/service-uploads/archive-destination`
  instead of removing its files. `files_nodes_db_hard_delete_node` outside these purges only ever
  removes a node that never became real content — a rejected agent create proposal, or an upload
  placeholder that was canceled or never finished. A trashed file keeps its R2 object and its quota
  bytes, so moving to Trash frees no storage. Follow the [Files delete words](../files-explorer-tree/SKILL.md#trash-view-and-delete-permanently).
- A member deletes one of their own MCP servers with `mcp_custom_servers.remove`. It deletes the
  server and its secrets at once, revokes the member's sign-in for it through
  `plugins_mcp_db_revoke_grant`, deletes its running sign-ins, and schedules `drain_removed_server`,
  which deletes its `plugins_mcp_calls` docs 100 per run.
- A member ends their own MCP sign-in with `plugins_mcp_oauth.disconnect`. It deletes the grant through
  `plugins_mcp_db_revoke_grant` and deletes their pending sign-ins for that target in the same transaction.
  A claimed doc stays until exchange ends, so Disconnect can also cancel an exchange in progress.
  That helper, and every path that marks a grant `needs_reconnect`,
  copies the encrypted token into a `plugins_mcp_oauth_revocations` doc and schedules `revoke_one`,
  when the sign-in server has a revocation endpoint. `revoke_one`
  asks the sign-in server to revoke the token once, best effort, and deletes the doc whatever the
  answer. A daily cron deletes revocation docs older than a day, and another deletes expired
  `plugins_mcp_oauth_pending` sign-ins (each lives 10 minutes). No tenant or user deletion finds a
  revocation doc, but its `additionalData` holds the target and user ids as text. So a deleted user's id
  can stay there for up to about 2 days, until the cron deletes the doc.
- `plugins_mcp_oauth_clients` is not deleted on any path. Each doc is a client that one sign-in
  server registered for Bonobo Senate (DCR), keyed by issuer. It holds no member data, and every member
  reuses it.
- `ai_model_call_receipts` are billing records. No user, organization, workspace, or thread deletion path touches them. Their only deletion path is the daily retention cron, which deletes a receipt 396 days after admission once its usage is final and no charge is `queued`. A deleted user's id stays in those docs until then.
- `billing_usage_event_outbox` and its one `billing_usage_event_outbox_drainers` marker are billing records on their way to Polar, like the jobs in the usage pool. No user, organization, or workspace deletion path touches them: deleting them would drop charges for saves that already happened. The drainer sends each doc within seconds and then deletes it. The docs hold ids and amounts only, no names or paths.
- `access_control_changes` (the access feed) is not deleted by any user or tenant path. Its feed
  docs hold ids, permission flags, and display names. The daily `delete_old_changes` cron deletes
  feed docs older than 30 days, but only once the notice dispatcher passed them. So a display name in
  a `member` feed doc stays about 30 days after the source change while the dispatcher keeps up. If
  the dispatcher stalls, the cron keeps the docs it has not passed. `access_control_change_state`,
  `access_control_change_retention`, and `plugins_service_event_dispatcher` are one-doc markers.
- `access_control_change_scope_heads` docs are deleted with their entity: the installation in its
  purge step and in the registry hard delete, the service account before the service accounts, the
  workspace at the end of its purge, the organization before its doc, and the plugin with its
  registration. No live installation reads the key of a deleted entity, so this hides no change.
- `plugins_service_event_receivers` is a self-ending outbox, like `files_browser_profile_wipes`. A
  doc holds ids, a URL, and retry state, no member data. Uninstall and tenant deletion write a
  `revoked` feed doc, and the receiver deletes itself after that last notice, or after 3 days of
  failed tries. A paused receiver is deleted at once. The registry hard delete deletes it directly,
  because that path writes no `revoked` feed doc.
- `billing_usage_event_rejected` holds usage events Polar refused (422), with Polar's trimmed error text. No deletion path touches it either, for the same reason: each doc is a charge for work that already happened and waits for a resend after a fix. Unlike the outbox, a doc can stay until an operator acts, but it still holds only ids, amounts, and Polar's validation message, no names, paths, or content. So no purge pass is needed; the operator resends or deletes the docs.

# Delete Permanently (Items in Trash)

A person deletes trashed items for good from the Files UI (`files_nodes.purge_nodes` for named
items, `files_nodes.empty_archive` for one folder). The UI is in
`../files-explorer-tree/SKILL.md` ("Trash view and Delete permanently"). The agent can ask for either action in
[Files Pending](../files-agent-pending-updates/SKILL.md#trash-requests). A person must approve it.
There is no public API or plugin door for permanent deletion.

- Only trashed items. The caller needs `content.permissions.manage` on the workspace for the open
  part, or on the restricted folder. The request refuses the whole list when one named item is
  missing, not in Trash, not allowed, or still in a running Trash operation, like Restore.
- It runs as a `files_archive_runs` job of kind "purge", with its own new operation id. Its busy
  paths are the named items' paths, so a Move, scope change or Restore on the same paths waits
  behind it, and it waits behind them (`files_subtree_ops_db_find_blocker`). The first step runs in
  the request. A small delete ends there; the result `runId` is then null.
- The walk visits children before their parent, like a forced move to Trash. It reads children with
  `files_subtree_ops_db_next_children`, because trashed siblings can share a name.
- Each node is deleted by `files_purge_db_drain_node_batch` in `convex/files_purge_db.ts`, one small
  batch of one family per call: content heads (the last call retires older heads and schedules their
  discard), Yjs states, chunks, versions, metadata, grants, share links, the comment channel
  (`channels_db_purge_channel_batch`), every user's drafts on the node
  (discarded like an expired draft, which frees their private storage), and the R2 assets (one R2
  delete job per asset, after the PUT may-arrive margin). The node doc goes last, only when no child
  is left.
- The first drain call sets `files_nodes.purgeRunId`. From then on every write refuses the node with
  "This item is being deleted." (`files_write_policy`), even a forced one. A started node always
  finishes: Stop, a lost membership or the deadline end the job only between nodes. A later run takes
  over a `purgeRunId` left by an ended run. A new index run cannot start on that node. Purge asks an
  unpublished index run to cancel and lets a published run finish. It keeps exact pages until the
  worker releases the file, then deletes up to eight saved pages and eight draft pages per drain call.
- Kept, never deleted: a Read-only item, an item the person may no longer manage, and an item still
  busy before its first delete (a running Move, a pending hold, a save request, a plugin storage
  target). A kept item keeps its folders too. The job ends "Partly completed" and the
  dialog lists the kept names under "Not deleted (N)".
- Deleting a stored asset takes its `storedFileBytes` off the workspace `stored_file_bytes` counter.
  Assets settled before that field existed give nothing back. Credits are never refunded.
- A stopped Restore gives each branch left on its own a fresh delete id. Its ending
  steps follow parent ids and the old delete id. Wait for them before deleting the job.
  An older delete in a deleted folder still allows Delete permanently. Restore needs
  the folder to come back first.
- Empty Trash needs Can manage on one live folder or on the workspace for the root.
  It reads only direct Trash entries by saved parent id. Another folder at the same path
  has a different Trash. The job still checks every item it walks.
- The cutoff is the time of the request or the agent request's approval. The worker pages
  `by_org_ws_parent_order_path` by parent and `order > files_trash_entries_order(cutoff)`.
  Keep deletes from the same millisecond or later and archives that were still running at the cutoff.
  Also keep entries created after the cutoff, even under an older delete id. A stopped Restore can
  write one late. This background job can check creation time after reading each page.
  It saves only counts and the native index cursor, empty before the first page and `done` at the end.
  Only one Empty Trash runs per workspace. It refuses while a Move view is selected. Its worker
  waits for Move cleanup before advancing its cursor.
- Before switching from areas to folders, clear every active batch with `hasEmpty`, including uploads.
  Clear every unfinished Empty request and active Empty job. Check that all three counts are zero.
  Old area approvals and cursors cannot select a folder.
- Workspace deletion force-finishes a running purge job. A member's account drain skips it; the job
  ends by itself on the lost membership.

# Primary Files

- `packages/app/convex/data_deletion.ts`: phase 1/2 user deletion, organization/workspace purge batches, admin data reset, Workpool actions.
- `packages/app/convex/data_deletion_requests.ts`: `data_deletion_db_request`, the queue helper the modules above call to enqueue a request.
- `packages/app/convex/users.ts`: `delete_current_user_account`, deleted-user recovery in `resolve_user`, `hard_delete_user_now`, `purge_deleted_user_tombstone`.
- `packages/app/convex/organizations.ts`: `delete_workspace` and `delete_organization` phase-1 behavior.
- `packages/app/convex/schema.ts`: `data_deletion_requests` and indexes.
- `packages/app/convex/crons.ts`: daily enqueue of `data_deletion.enqueue_deletion_requests_processing`; hourly `cleanup expired browser docs`; 5-minute `settle browser usage` and `process browser profile wipes`; daily `cleanup old model call receipts`.
- `packages/app/convex/data_deletion.test.ts`: main behavioral coverage.

# Function Map

- `data_deletion_db_request`: creates or reuses exactly one queue doc for the requested user, organization, or workspace scope.
- `db_prepare_user_for_deletion`: phase 1 for a user. It tombstones the user, deactivates memberships, and removes presence.
- `db_drain_user_transfer_runs_batch`: stops and removes one user-owned Paste run in bounded calls before deleting memberships. Completed files stay in retained workspaces.
  Keep its `done: false` result even when `deletedCount` is zero, for example while a retry
  manifest is being copied. All user-deletion paths wait before removing memberships or the user.
- Transfer cleanup drains selection pages and items before its holds and Activity. Completed
  copies in retained workspaces stay.
- `db_drain_user_archive_runs_batch`: deletes the user's Trash and restore jobs one at a time. It
  leaves an ordinary move to Trash that stamps items and a Delete permanently job to end by
  themselves. It stops a restore or forced move to Trash that already changed items and leaves it
  too: the job first gives Trash entries to the items it left in Trash, then ends.
- Move and Save cleanup first wait for their active cohort. Unpublished work aborts; published
  work finishes physical repair. Only then may cleanup release parent holds or delete history.
  Completed cohort docs stay until parent history is gone and delayed storage resources settle.
  `files_move_cohorts.cleanup` drains indexed child docs, then the cohort. It also removes the
  empty workspace slot and its saved search number when the workspace is gone. Completed files and drafts are not history.
- `db_drain_user_bash_jobs_batch`: stops and deletes one background Bash job the user started (its receipts, Activity and row, at most `batchSize` docs per pass) before deleting memberships. Both user-deletion paths run it right after transfer runs.
- `db_drain_user_pending_review_runs_batch`: fences one review run before deleting its prepared content and at most eight item rows per pass. Units, Activity viewer state, Activity, and the run follow. Completed saves stay in retained workspaces. Both user deletion paths drain reviews before memberships and proposals.
  A present review still returns `done: false` when its Move abort or repair deletes nothing.
  Both user paths wait. Zero deleted docs never means that this review family is empty.
- `db_drain_user_write_policy_runs_batch`: stops and deletes one "Apply to contents" protection job the user started, with its Activity. Items it already updated keep their new rule. Both user-deletion paths run it right after review runs.
- `db_drain_user_archive_runs_batch`: stops and deletes one Trash or restore job the user started, with its Activity. Items it already trashed or restored stay that way. Both user-deletion paths run it right after protection jobs.
- The user's move and scope jobs, and an ordinary move to Trash that already stamps items, do not hold the user deletion. They have no Stop, and their steps do not need the user: an ordinary move to Trash stamp still reads the user row, but works when it is gone. They keep running and end on their own. Forced moves to Trash visit children before their parent and can stop safely; user deletion stops and drains them, keeping completed changes. A move to Trash check stops once the user is gone, before it changes anything; a restore stops at its next step. The expired Activity deletes a finished job later.
- Delete chat (`ai_chat.thread_delete`): sets `deletingAt`, stops the live run (`ai_chat_runs_db_stop`), aborts at most 50 branch copies that read from the chat, and schedules `drain_deleting_thread`. Each pass does one wait check (`db_wait_deleting_thread`) or one delete step (`db_drain_thread_batch`), then runs again: at once after progress, after 30 seconds while it waits. It waits for `running` and `stopping` runs whose lease has not passed (a run past its lease is ended by the `end expired chat runs` cron), stops the transfers the chat started and waits until they end, waits for a running foreground command before its deadline, and waits for browser calls that are still resolving. Every chat door treats `deletingAt` as not found meanwhile.
- `db_drain_thread_batch` is the one delete step for a chat, shared by Delete chat and account deletion. The order is: Bash calls (a job through `ai_chat_files_db_delete_job_batch`, transfer links before the call), chat-bound `public_api_grants`, `ai_chat_code_read_budgets`, preparing ingestion receipts and operation batches (aborted, not deleted), scratch bytes, scratch files, `ai_chat_output_owners`, unattached `ai_chat_output_objects` (`reserved` or `uploading`), `ai_chat_runs`, branch copies that target the chat (pages, then the copy doc), `plugins_mcp_calls`, `ai_chat_ui_calls`, `ai_chat_run_steps` (at most 8 per pass, because a step can be close to 1 MiB), `ai_chat_run_inbox`, `ai_chat_tool_receipts`, `ai_chat_compactions`, messages, transcripts, shells, and the thread last. Removing an output's last owner queues its R2 deletion job, and that job gives the quota back after the thread is gone.
- `db_drain_user_chat_threads_batch`: uses `ai_chat_threads.by_createdBy` to drain one private chat at a time, including chats in surviving team workspaces. It first deletes the user's `public_api_grants` and `ai_chat_code_read_budgets`, then runs `db_drain_thread_batch` on each chat, in the order above. It needs no live user or membership. The shared user-finalization path reaches it after jobs, transfers, reviews, browser records, proposals, and public API grants are gone.
- `db_drain_user_plugin_ui_sessions_batch`: deletes one bounded batch of a user's `plugins_ui_sessions` docs via `by_user`. Both user-deletion paths drain these to zero before `db_finalize_deleted_user`, which therefore never reads them.
- `db_drain_user_plugin_publisher_docs_batch`: drains one bounded user-owned publisher phase in child-first order: repository secrets, repository docs, then version reviews. It deletes an unreferenced review. If a global plugin version or another publisher's `lastPublishAttempt` still points at the review, it keeps the immutable decision and clears `createdBy` instead. Replacing that attempt, deleting its repository, or cleaning a failed source snapshot then deletes the anonymized review only after the last version and publish-attempt link is gone. Fresh review persistence, version preparation, and ready finalization recheck the user tombstone and exact repository ownership in their write transactions. A provider call, cached review, or upload that finishes after this drain cannot recreate or expose publisher data. Both user-deletion paths repeat this phase until the deleted user's index is empty before `db_finalize_deleted_user`.
- `db_drain_user_notifications_batch`: deletes one bounded batch of notifications where the deleted user is the recipient, via `by_user`. Both user-deletion paths drain these to zero before `db_finalize_deleted_user`. The per-user cap sweep in `notifications.cleanup_extra_notifications` walks the `users` table, so without this drain a purged user record would leave its notifications unreachable forever. Notifications that only name the deleted user as `actorUserId` stay in the recipient's inbox with the deleted user's name (product decision 2026-08-09: keep the name, do not anonymize).
- `db_drain_user_direct_permission_grants_batch`: deletes one bounded indexed batch of every direct user grant, including file and plugin-scope grants. It schedules the existing stranded-scope cleanup for the plugin scopes named by that batch. Both user-deletion paths drain this index to zero before finalization.
- `db_drain_user_plugin_service_grants_batch`: deletes one bounded `by_actorUser` batch before membership deletion. This prevents same-email recovery and a later invite from making an old service token valid again.
- `prepare_user_for_hard_deletion`: tombstones the user, sets the cross-transaction finalization fence, and drains bounded plugin UI session, publisher-doc, recipient-notification, and direct-permission-grant batches before the admin action performs external provider writes. The action reads the current Polar subscription before calling this mutation.
- `db_drain_user_finalization_batch`: deletes the first non-empty indexed user family in a fixed order. Membership decisions happen while the bounded membership batch still holds its organization ids. Pending-update children stay before parents, and Yjs pages stay before state parents.
  Pending-update cleanup checks Move holds before deleting any child. It waits when the proposal,
  its target, its physical parent, or an old destination claim is held. A zero-delete wait is not
  an empty family: the user stays queued until the Move releases the proposal.
- `db_finalize_deleted_user`: the small final phase-2 transaction. Growing user families are already empty. It deletes the one-row `users_last_active` record, and the one-row anonymous-token and billing-snapshot records when requested. Retained tombstone modes clear tenant pointers and the recovery fence; auth pointers are cleared only with `deleteUserAuth`. Full user-record purge deletes the anagraphic and user in this same transaction.
- `db_purge_organization_workspace_content_batch`: deletes tenant content for one `(organizationId, workspaceId)` in bounded batches, then deletes the workspace-level public and service upload budget docs after every target, asset, and file is gone.
- `db_delete_workspace_structure_batch`: deletes workspace notifications, memberships, scoped quota docs, access-control docs, and then the workspace doc after content is gone. Private quota docs with live cleanup holds are retired instead of deleted.
- `db_delete_workspace_batch`: full workspace deletion used by organization deletion and admin reset flows where the workspace doc may still exist.
- `db_delete_organization_batch`: drains queued workspace content, deletes remaining workspaces, deletes organization structure, then deletes the organization doc.
- `process_user_deletion_request`, `process_organization_deletion_request`, and `process_workspace_deletion_request`: own one queued request at a time and leave the queue doc in place while covered work remains.
- `run_deletion_request_batches`: Workpool action body that processes due requests in priority order within a fixed mutation-step budget.

# Queue Semantics

- Create requests through `data_deletion_db_request`, not direct inserts, unless a test is intentionally seeding a specific queue shape.
- User requests dedupe by `(userId, scope: "user")`.
- Organization requests dedupe by `(organizationId, scope: "organization")`.
- Workspace requests dedupe by `(organizationId, workspaceId, scope: "workspace")`.
- Repeated requests keep the earliest `eligibleAt`.
- User requests normally use the retention window. Organization/workspace requests use the same helper and may be immediate when an admin/finalization path passes `eligibleAt: now`.
- Do not delete a queue doc until the owning processor has finished all covered work, except invalid request docs that cannot target anything.

# User Deletion

## User-facing account deletion

`users.delete_current_user_account` is the UI-facing action.

- Resolve the current user and return `Unauthenticated` when no app user doc exists.
- Rate-limit before starting local deletion, Clerk cleanup, or billing cleanup.
- Block deletion while the user owns non-personal organizations not already queued for organization deletion.
- Call `internal.data_deletion.init_user_deletion` to apply local phase 1 before attempting external cleanup.
- Treat Clerk delete as best-effort after local deletion; do not fail local deletion because Clerk cleanup failed.
- Schedule Polar subscription period-end cancellation as deletion cleanup. Keep local Polar mirror docs Polar-owned.

## Phase 1

Chitchat has a separate database. The local account tombstone also advances its membership lifetimes and saves removal events in the same Bonobo Senate mutation. Tenant deletion and the first workspace purge save terminal events; automatic ownership transfer saves a permission refresh. These operations do not wait for the remote backend. Its remaining access is bounded by a 30-second lease. Keep lifetime and connection markers so ordered removal, later recovery, and terminal event delivery remain possible. See [auth-system](../auth-system/SKILL.md#chitchat-in-its-own-backend).

`init_user_deletion`:

- Internal/admin callers may still reach this with owned non-default organizations. Queue those organizations first through `db_queue_organization_deletion_for_owner_account_deletion`. It deletes role docs, memberships and every grant that is not a file grant at once. File grants share one budget of 1,000 for the whole account deletion (`OWNER_ACCOUNT_DELETION_FILE_GRANT_BATCH_SIZE`), across all owned organizations, because the flush reads and deletes a share row with each file grant. In each organization, public and service account file grants go first, since they need no membership. The order is per organization, so a budget used up by an earlier organization can leave any kind of file grant in a later one. A grant left behind gives no access: user and role grants need the deleted memberships, service account paths refuse the workspace once `pluginDataPurgeStartedAt` is set, and no read path passes `allowPublic` today. The queued organization purge deletes them.
- `db_prepare_user_for_deletion` sets `users.deletedAt`, marks memberships inactive, and removes presence docs.
- In the same tombstone branch it calls `files_browser_db_schedule_user_deletion`. That schedules a close without saving for each live browser of the user, and `files_browser.delete_user_profiles_batch`. The batch deletes up to 50 saved browser profiles and schedules itself again until none is left. Saved logins are deleted at the request, not after retention, so a recovered account does not get them back.
- In the same tombstone branch it schedules `plugins_mcp.drain_user_mcp_docs`. Account delete does not purge organizations the user does not own, so this job deletes the user's MCP docs everywhere by `by_user`, 100 per batch: `mcp_custom_servers` first (so tools stop loading), then `mcp_custom_server_secrets`, `plugins_mcp_oauth_grants` (each revoked through `plugins_mcp_db_revoke_grant`), `plugins_mcp_oauth_pending`, and `plugins_mcp_calls`. `db_drain_user_finalization_batch` runs the same passes as a backstop.
- Phase 1 keeps the user doc, anagraphic, auth pointers, billing state, tenant docs, files, and queue docs needed for recovery.
- Phase 1 creates or reuses one user-scope `data_deletion_requests` doc.

## Recovery Around Retention

Deleted-account recovery is handled in `users.resolve_user`.

- Recovery is same normalized verified-email only.
- Recovery may run before destructive phase 2 starts or after phase 2 fully succeeds. While bounded finalization is active, `users.deletionFinalizationStartedAt` blocks recovery so a partially deleted account cannot become live. The processor sets this fence in the same transaction as the first destructive batch. Successful retained-tombstone finalization clears it; full user-record purge removes the identity instead.
- Reclaim the same Convex `users` doc, clear `deletedAt`, relink the new Clerk id, reactivate ordinary inactive memberships, remove only the user-scope deletion request, and mark the auth response so billing bootstrap can restore a deletion-triggered Polar period-end cancellation when possible. Do not reactivate or recreate roles for memberships marked `pendingOrganizationRemoval`; the separate bounded organization-removal continuation still owns them.
- Do not remove resource-scope organization/workspace requests during account recovery.
- Do not backfill missing anagraphic email as part of deletion recovery.

## Phase 2

`process_user_deletion_request` runs after `eligibleAt`.

- It only owns user-scope request docs.
- If the user doc is already gone, keep the request through the same bounded user-owned drain order: plugin UI sessions, publisher docs, notifications, direct grants, then `db_drain_user_finalization_batch`. Membership draining still queues an empty personal organization before deleting its last membership. After those families are empty, delete any remaining anonymous-token and billing-snapshot docs left by an older tombstone purge. Then remove the stale request.
- A non-tombstoned user request should make no destructive progress and should log.
- Before the small final transaction it drains one indexed family per pass. The order is plugin UI sessions, publisher docs, notifications, direct grants, transfer runs, background Bash jobs and their note cursors, plugin service grants, memberships, role assignments, draft expiry checks, pending-update children and parents, last-sequence docs, pending Yjs pages and states, pending text inputs, operation batches, trusted stages, pending references and private identities, the pending overlay's derived docs (by `by_user`, a last pass for the same reason as in the workspace purge), deleted-append replay receipts, plugin member usage, quota docs, API key usage docs (`api_credentials_last_used`), API credentials, public API grants, and stored values such as search cursors (`value_store.by_user`, because a cursor can hold a file path). The admin path drains transfer runs and Bash jobs before plugin UI sessions. Receipt deletion returns the installation tombstone slot and the exact old member-counter slot before that counter doc is removed. The queued path returns `done: false` after each non-empty batch, so its request doc stays in place.
- Share rows (`files_share_rows`) have no user pass: the flush deletes each row with its direct grant.
- Phase 2 sets `users.deletionFinalizationStartedAt` before its first destructive batch. `users.resolve_user` refuses recovery while this field is set. The fence stays through every bounded continuation and is cleared only in the successful finalization transaction, so recovery cannot land between drain batches.
- The admin `internal.data_deletion.finalize_user_deletion_data` entrypoint runs only after provider deletion succeeds. It advances the same finalization families in bounded passes. It then uses `data_deletion_requests.by_user_eligibleAt` to make retained tenant requests immediate in bounded passes. Already-eligible rows do not block that range. Its boolean result says whether local finalization is complete.
- Membership batches queue an immediate organization request before deleting the last member. For a shared non-default organization owned by the deleted user, the chosen successor's role assignments are collected and deleted in the same transaction that transfers `ownerUserId`, changes `billingMode` to `user`, and moves the quota charge. That organization-scoped collect is bounded by the six-workspace product limit. The same transaction gives the successor a membership in every workspace they were not in (`access_control_db_ensure_owner_memberships`), because the owner must be a member of every workspace. The user-wide membership scan still uses `.take(batchSize)`. This keeps empty-tenant and ownership decisions durable without an unbounded affected-organization loop or a successor-choice race.
- The member-usage table names the user, so its bounded `by_user` pass reaches every workspace, not only those for which a membership still exists. The plugin documents those rows counted stay because they belong to the workspace. Publishing is user-owned — there is no publisher account table. Normal finalization retains the tombstoned `users` doc and its anagraphic, so kept `plugins_versions.createdBy` still resolves and the marketplace can still show that retained display name. The reference becomes dangling, and the display becomes null, only after `purge_deleted_user_tombstone` removes both retained docs. Whether deleted publishers should remain named is an unresolved privacy rule; do not claim that normal finalization anonymizes them.
- Keep `billing_usage_snapshots` whenever the `users` doc is retained. The full user-record purge passes `deleteBillingState` to remove them.
- Retained-tombstone finalization removes auth pointers and anonymous tokens only when the caller passes `deleteUserAuth`.
- `users.purge_deleted_user_tombstone` removes the one anonymous-token doc and billing snapshot in the same transaction as the anagraphic and user. It leaves queued tenant cleanup in place. The normal finalizer and missing-user drain share this auth/billing cleanup helper.
- Removing a saved-target proposal leaves its saved node in place. Private cleanup fences the draft and drains its owned content before releasing its node slot. Stored create and replacement assets go through exact-key cleanup; existing upload jobs keep their generation and arrival guards.
- Old proposal chunks and metadata may remain after the proposal is deleted. Its scheduled
  `drain_pending_update_docs` job needs no user doc. It waits only while a Move holds that proposal,
  retries every 60 seconds, and continues after the Move releases it. User cleanup finds children
  through proposals that still exist. Workspace cleanup also removes children whose proposal is
  gone through their workspace indexes.
- Final user deletion schedules `purge_user_private_assets` for held asset reservations left by interrupted preparation. It pages the existing user/settlement/resource index with a cutoff from before finalization. It queues each exact R2 key and keeps the byte hold until deletion is confirmed. This also reaches browser captures that never attached to a proposal, without touching later uploads after account recovery.
- Final account deletion removes the creator's active and archived private chats in every workspace, including surviving teams. The queued, missing-user, and auth-removing admin paths share this bounded cleanup. Keep the normal waiting period and recovery fence. Other creators' chats and saved team files stay. Data-only reset keeps its existing tenant-based rules; it does not use this creator-wide chat drain.

# Organization And Workspace Deletion

## Workspace Delete

`organizations.delete_workspace`:

- Rejects default workspaces.
- Queues a workspace-scope request.
- Releases one `extra_workspaces` quota unit.
- Removes workspace invite notifications, memberships, active API credential quota docs, role assignments, then deletes the workspace doc. The worker drains permission grants in bounded batches. The missing workspace and memberships block access while those grant docs remain. It keeps the workspace upload budgets during retention so late accepted R2 events can still settle.
- The queued workspace request later purges heavy content for the deleted workspace id, even though the workspace doc is already gone.

`process_workspace_deletion_request`:

- Only owns workspace-scope request docs.
- Requires both `organizationId` and `workspaceId`; invalid docs are removed.
- Calls `db_purge_organization_workspace_content_batch`. After service targets, assets, and files are gone, that content purge deletes the `stored_file_bytes` quota doc. This ordering keeps upload settlement valid during retention and resets a preserved admin-data-reset workspace to a fresh stored-file budget.
- Keeps the queue doc while content remains.
- Does not delete the remaining workspace structure. The UI-facing `organizations.delete_workspace` path already removed memberships, role assignments, active API credential quota docs, released one `extra_workspaces` usage unit, and deleted the workspace doc during phase 1. The content purge itself removes the stored-file budget doc last. Use `db_delete_workspace_batch` only from flows that still need full content-plus-structure workspace deletion.

## Organization Delete

`organizations.delete_organization`:

- Rejects the default organization and requires `organizations.ownerUserId` ownership.
- Queues one organization-scope request.
- Sets `pluginDataPurgeStartedAt` on every retained workspace doc before returning, so plugin
  sessions, services, runs, and store calls stop during retention.
- Removes organization notifications, role assignments, custom roles, and all workspace memberships.
- Leaves permission grant docs for the worker's bounded purge. Missing memberships and the workspace plugin fence revoke access during retention.
- Releases one owner `extra_organizations` quota unit.
- Ensures affected users still have a default tenant.
- Defers organization/workspace docs, quota docs, and heavy content to the worker.

`process_organization_deletion_request`:

- Only owns organization-scope request docs.
- Processes queued workspace requests in that organization first, including workspace ids whose workspace docs were already removed.
- Then deletes remaining workspace docs through `db_delete_workspace_batch`.
- Then deletes organization notifications, access-control docs, organization quota docs, and the organization doc.
- Keeps the queue doc while structure or content remains.

# Workspace Content Purge Coverage

User inbox cleanup drains `activities_user_states` before notification docs. This removes only
that user's dismissals; shared Activities and other viewers' dismissals remain until their own cleanup.

`db_purge_organization_workspace_content_batch` is the tenant-content purge order. When adding a tenant-scoped table with workspace data, update this function and add a narrow index or a parent-doc batching strategy.

Current purge coverage includes:

- Trash request batches, requests and summaries before Trash jobs. Drain by owner in
  both account cleanup paths and by tenant in workspace cleanup. Stop and settle a
  running child before removing its request. Requests own no file bytes or quota holds.
  Cancel/Discard never remove unrelated file drafts.
- A sealed Empty request retains archive completion proof while it waits. History and
  account cleanup keep the terminal archive run and Activity when an active approved
  Empty in the same workspace has an approval time at or before that run's finish.
  This includes an Empty owned by another user. The lookup is indexed, and a held
  record must not prevent other history cleanup. Workspace purge drains the batches
  first, so it can then remove all proof. After the batch ends, normal history expiry
  can remove the held proof. This prevents a delayed Empty from deleting an item whose
  move to Trash completed after approval.
- Pending review runs before pending-state payloads. Stop invalidates active workers; retire prepared bytes before deleting item rows. Review units and the paired Activity follow. Delete the owner's review clock only after all proposals, private nodes, and runs are gone.
- `files_write_policy_runs` (protection jobs) right after review runs, one job per pass through `files_write_policy_runs_db_delete_run_batch`. It stops the job first, so a scheduled step writes nothing.
- `files_archive_runs` (Trash and restore jobs) right after protection jobs, one job per pass through `files_archive_runs_db_delete_run_batch`. It stops the job first, so a scheduled step writes nothing. Then it deletes the job's `files_archive_run_items` rows (API Restore changes and forced delete refusals), 50 per pass, before the Activity and the run. Workspace deletion can stop any job because its files are being purged too. People can stop forced moves to Trash; ordinary moves to Trash have no Stop. Stopping a restore job also ends the queued jobs of the same Restore request. Ending a job deletes its `files_subtree_ops` op, which can start another waiting op; a later pass stops and deletes that one too.
- `files_subtree_ops` of kind `move` or `scope` right after the Trash runs, one op per pass. These ops have no run doc, so the purge deletes the op's Activity and then the op with `files_subtree_ops_db_delete`. The files it walks go away with the workspace. Move to Trash, restore, and copy ops are deleted with their runs.
- `files_trash_entries` after the last `files_share_rows` pass. The write flush deletes each entry with its node; this pass deletes the rest.
- `files_browser_sessions` with their `files_browser_download_saves` docs. Every session delete, in every path, goes through the private `browser_db_delete_session` helper in `files_browser.ts`, which deletes the session's download saves first (at most 20 per session). The saved download files are ordinary Files nodes and follow Files deletion, not the session.
- `files_browser_profiles` (saved browser logins) after browser sessions. Every delete, here and in every other path, goes through `files_browser_db_delete_profile`. It writes a `files_browser_profile_wipes` doc in the same transaction, and the wipe job asks the runner to delete the stored cookie bytes. Wipe docs outlive user and workspace deletion on purpose: they hold only ids and retry state, and they leave when the runner confirms the wipe. User finalization and the data-only reset (`hard_delete_user_data`) drain the user's profiles the same way through `files_browser_db_delete_user_batch`.
  - The wipe job is `files_browser.process_browser_profile_wipes` (20 wipes per run). Each deletion schedules it at once, and the `process browser profile wipes` cron runs it every 5 minutes. A failed wipe retries after 1 minute, doubling up to 6 hours, with no attempt limit (`finish_browser_profile_wipe`). The hourly `cleanup_expired_browser_docs` also deletes profiles unused for 90 days. As a backstop, the runner deletes stored profile bytes by itself 100 days after the last save.
  - `files_browser_db_delete_user_batch` (user finalization, admin hard delete, data-only reset) drains, in order: sessions (with download saves), `files_browser_draft_captures` with their Convex storage blobs, `files_browser_user_daily_use`, then profiles.
  - The workspace purge (`files_browser_db_purge_workspace_batch`) deletes only sessions and profiles. It leaves draft captures (5-minute expiry) and the workspace's `files_browser_daily_use` docs to the hourly sweep, which deletes day docs older than 2 days.
- `files_ingestion_receipts` before pending-state payloads and private targets. User and workspace purge retire at most eight receipts per pass. A preparing receipt owns its exact asset key or initial text batch. Cleanup expires that batch and discards only unchanged private creates and unused parents. Newer drafts and dependent children survive this receipt cleanup; the wider purge removes them through their normal owners. Stored cleanup carries the late-PUT deadline into the deletion job. Completed receipts own no file cleanup. The 15-minute ingestion cron expires unfinished work after 30 minutes and drops terminal receipts after 24 hours.
- Transfer runs before other file docs. Stop each run, hand unpublished assets to exact-key
  deletion jobs, and delete at most 50 item docs per call. Delete its Activity and run docs after
  its items are gone. Late workers cannot publish. Private run cleanup keeps completed files;
  tenant content purge removes them later. See [Files transfer runs](../files-explorer-tree/references/transfer.md#stop-activity-and-cleanup).
- Find transfer runs by all three scopes: source, destination, and chat workspace. Stop fences
  publication before bounded item cleanup. Once items are gone, finish the Activity and install
  retained output deadlines before draining holds. Cleanup does not wait forever for canceled
  worker callbacks. Never delete a destination copy just because its source or chat workspace is purged.
- Drain `files_pending_holds`, then `files_media_dependencies` in pages of 50 before their
  `files_media_dependency_sets` header. These docs own references, not assets. Normal producer
  and proposal owners handle assets first. Both user and workspace finalization reach this drain.
- Relevant access changes advance the organization or workspace media-validation version in the
  same transaction. The workspace purge fence invalidates earlier proofs. Delete its version doc
  only after content and quotas are gone, together with its `files_content_versions` doc and its
  `files_pending_review_fact_state` doc; final organization deletion also removes its version doc.
- `files_pending_update_yjs_state_pages`, `files_pending_update_yjs_states`, `files_pending_update_state_cleanup_tasks`, `files_pending_update_text_inputs`, `files_pending_update_operation_batches`, `files_yjs_trusted_update_stages` — the paged pending-state family and its operation scaffolding, child docs first (pages before states, text inputs before batches), all before the pending-update docs they belong to
- `files_pending_update_expiry_checks`, then `files_pending_updates`. Delete the checks first, so no
  expiry job works on drafts during the purge. A job whose check is gone does nothing.
- `files_pending_updates_last_sequence_saved`
- The pending overlay's derived docs, through `db_drain_pending_overlay_docs_batch`: `files_pending_overlay_jobs`,
  `files_pending_place_fields`, `files_pending_places`, `files_pending_hides`, `files_pending_list_rows`, then
  `files_pending_list_keys`. This is a last pass, after the drafts, private nodes, receipts and `files_nodes` are
  gone. Purge mutations run through the wrapper, so the flush recomputes derived docs from the source docs still
  left; an earlier pass could see them written again. The flush deletes most of them by itself; the pass removes
  the rest. A deleted job task needs no scheduler cancel: its run exits when the task is gone. Delete jobs
  with `files_pending_overlay_db_delete_job`, never a raw delete: it also lowers the workspace's review
  job count, and the review plan producer waits while that count is above 0. A data reset keeps the
  workspace, and user deletion drains jobs in shared workspaces, so a leaked count would stop every later
  Accept there.
- `files_share_rows`, right after the overlay docs and for the same reason. The flush deletes a row with
  its grant or node; this pass deletes rows no flush reaches again, for example after a dashboard edit.
  The organization purge reaches it through each workspace purge.
- The metadata catalog, right after the share rows: `files_metadata_catalog_compactors`, then
  `files_metadata_catalog_deltas`, then `files_metadata_catalog`. The metadata docs are gone by then, so no
  flush adds deltas. The marker goes first: a scheduled compactor or rebuild job gets the marker by id and
  does nothing when it is gone (`server/files-metadata-catalog.ts`). The rows pass also deletes the audit's
  `check_*` shadow rows.
- `ai_chat_bash_invocation_transfers` before `ai_chat_bash_invocations`, both before the thread. Results expire after seven days; the small terminal call identity stays until this purge. Delete at most eight invocation docs per pass because retained results can use 700 KiB each. A job row (one with a `job` field) owns an Activity and receipts, so a pass that finds one deletes that job through `ai_chat_files_db_delete_job_batch` instead of the plain batch. Missing records make late deadline and expiry callbacks no-ops.
- `ai_chat_files_content`, `ai_chat_files`
- `ai_chat_run_steps` (at most 8 per pass, because a step can be close to 1 MiB), `ai_chat_run_inbox`, `ai_chat_tool_receipts`, `ai_chat_compactions`, after the chat files and before the messages
- `ai_chat_threads_messages_aisdk_5` (the `aisdk_5` in that name is stored data and does not track the AI SDK major version), `ai_chat_bash_shell_transcripts`, `ai_chat_bash_shells`, `ai_chat_threads`
- Chat runs and stored outputs, before the thread: `ai_chat_output_owners`, unattached `ai_chat_output_objects` (a `deleting` object is left to its R2 job), `ai_chat_thread_copies` with their `ai_chat_thread_copy_pages`, then `ai_chat_runs`. The R2 deletion jobs can outlive the purge. The quota step retires chat output counters that still have holds, and the last settle deletes them.
- `api_credentials_last_used` (key usage times), then `api_credentials`
- `public_api_grants`
- External file writer cleanup drains operation receipts, writers, and service-grant request
  receipts. These are bounded workspace passes after the plugin fence. Ordinary uninstall keeps the
  files and their Files grants.
- `public_api_file_write_stages` via `public_api_db_cleanup_file_write_stage`, before the calls/runs/assets passes: stage cleanup derives the R2 keys and durably enqueues deletion jobs before removing the asset docs
- Before the first bounded content step, the purge sets `organizations_workspaces.pluginDataPurgeStartedAt`. Before `plugins_event_run_calls`, it changes enabled plugin installations to `disabled` in bounded indexed passes. Then it drains `plugins_event_run_calls`, `plugins_event_runs` with `plugins_runtime_workpool` run cancellation (plugin event runs execute on that dedicated component; R2 asset `processingWorkId` jobs stay on `files_upload_conversion_workpool`), `plugins_workspace_event_handlers`, `plugins_workspace_installation_secrets`, the plugin document store, and finally `plugins_workspace_installations` one installation per pass: its `plugins_ui_sessions` (via `by_installation`) drain one bounded batch per transaction, and the installation doc is deleted only once no sessions remain
- MCP docs after the plugin secrets pass, one table per pass: `plugins_mcp_servers`, then `mcp_custom_servers`, `mcp_custom_server_secrets`, `plugins_mcp_oauth_pending`, `plugins_mcp_calls`, `ai_chat_ui_calls`, and `plugins_mcp_oauth_grants`. Uninstall and member removal do not drain `ai_chat_ui_calls`: each call doc is short-lived, and a scheduled `delete_call` removes it 120 seconds after it was written (a screenshot call later, after the chat tool's last possible wait). Each grant goes through `plugins_mcp_db_revoke_grant`, which writes a `plugins_mcp_oauth_revocations` doc for a later best-effort revoke. Uninstall and registry hard delete drain one installation's MCP docs through `plugins_mcp_db_drain_installation_batch`. Member removal drains the member's MCP docs in both `remove_user_from_organization` and its continuation through `plugins_mcp_db_drain_member_batch`. Organization delete removes the `organizations_integration_policies` doc in `db_delete_organization_batch`.
- The plugin document store goes through `plugins_data_db_drain_batch` with `installationId: null`, which covers every installation in the workspace. The durable workspace fence makes `plugins.install_version` refuse new installs and re-enables. Every central plugin UI, store, service, and runtime gate also requires the workspace doc to exist with no fence. The later disabled status is a second guard while live scope rows and released fences drain. Both guards stay until the later session and installation passes remove the records. A data-only reset clears the fence only when the full reset finishes; a deleted workspace removes it with the workspace doc, and the missing doc itself keeps the gates closed. The store drain order is: reservations, deleted-append replay receipts, revision tombstones, documents, service grants, `plugins_file_access_bindings` rows, `plugin_scope` grants, live scope rows, then scope lifecycle rows (identity markers plus real released-range fences). Grants go before scope docs so a partial drain fails closed, and released fences go last so stale writers stay refused until both the documents and their live scope docs are gone. The binding drain deletes only the binding rows and leaves the mirrored file `content.read` grants: the bound files belong to the workspace and outlive the plugin, and member removal and workspace purge find those grants through their own tenant indexes. It then drains member usage and the accounting doc. The accounting doc goes last so it is never the survivor. Plugin store rows go before the installation pass; service upload records stay until the later file purge finishes. An installation-scoped drain writes to no `files_nodes` row and deletes no service destination fence, storage target, attempt receipt, or mirrored private-folder `file` grant: files a plugin created belong to the workspace and stay, uploaded and plugin-door-written alike. A `plugin_scope` grant whose `resourceId` is `"<installationId>:<scopeId>"` does leave with its live store row; a `file` grant naming a bound folder stays because the file stays. A placeholder whose upload never finished stays as an empty file a member can delete.
- Each plugin run drains its Activity dismissal docs before the Activity and run leave together.
  `activities_db_delete` removes at most 50 dismissal docs per pass. Transfer cleanup uses the
  same helper after its items are gone. Shared recovery can run between purge passes, so no pass
  may leave an Activity pointing to a deleted run. See the [Activity spec](../activities/SKILL.md).
- Human channel delivery jobs, reactions, reaction counts, inbox items, thread followers, upload links, threads, messages,
  read states, members, activity, then channels. File purge also drains delivery first. `channels_db_purge_workspace_batch` deletes one
  bounded table batch per call. User finalization drains members, reads, followers, and inbox through
  `channels_db_drain_member_batch` before removing memberships. Messages, reactions and uploads remain in
  surviving workspaces. Account retention does not run this drain; restore keeps the membership pin.
- Saved index runs before their source tables. The workspace purge fence stops new publication.
  Drain each run's `files_index_candidates` in pages, then its input, owned workspace slot and run.
  Drain `files_index_states`, `files_index_tickets` and `files_content_save_requests` by workspace.
  Late worker callbacks see the fence or missing run and write nothing. Ordinary moves to Trash, restore
  and history cleanup keep committed Save receipts; only file-lifetime cleanup removes them.
- `files_metadata_docs` and `files_pending_metadata_docs`
- `files_metadata_maps`, including saved, pending, and capture owners. Physical owner deletes
  remove their map through the mutation wrapper. Tenant purge also drains exact scope leftovers.
  It deletes one map before reading the next and checks the existing transaction reserve. A later
  worker pass continues the same scope. Large maps never need a second pagination call or a full batch read.
- `files_plain_text_chunks`, `files_pending_plain_text_chunks`, and `files_text_chunks`. Each exact page header owns one `files_text_bodies` doc. The mutation wrapper deletes the body with its header, including tenant, user and volume cleanup. It also deletes the mark for each tagged exact page, saved search chunk or saved metadata doc.
- `files_yjs_snapshots`, `files_yjs_updates`, `files_yjs_docs_last_sequences`
- `files_snapshots`, `file_stats`
- `files_saved_content_heads`, after their source docs and before generic assets and nodes.
- `files_folder_sorts` (the saved sort of each folder's table). The workspace purge is the only
  delete path, and organization deletion reaches it through that purge. No per-folder delete is
  needed: user folders are in Trash, never hard-deleted, and a row keyed by a trashed folder id
  comes back with the folder on restore. The GLOBAL GitHub and plugin trees that `delete_subtree_batch`
  removes belong to no membership, so no member can save a sort there.
- `files_updated_by_docs` (updater sort docs: the folder table's copy of each node's updater
  name). The workspace purge deletes them through the tenant prefix of
  `by_org_ws_archive_parent_restricted_kind_sort`.
  `files_nodes_db_hard_delete_node` deletes the node's doc. `delete_subtree_batch` and the volume
  drain need no pass: their SYSTEM-authored nodes have no doc. The retained rebrand reset lists the
  table before `files_nodes`.
- `files_content_materialization_jobs` with Workpool job cancellation
- `files_yjs_cleanup_tasks` in bounded batches before the generic asset pass. Hand each task to `files_nodes_db_handoff_yjs_cleanup_task`, which preserves its exact asset key and `putMayArriveUntil` in the deletion ledger before removing the task. The asset doc stays for the generic pass. Drain both pending-history and asset-only tasks.
- `files_r2_assets` with upload-conversion job cancellation and durable exact-key R2 cleanup.
  Agent output uses ordinary `content` assets owned by Files. Pending output keeps its private
  storage hold until Save or confirmed deletion. Unattached assets keep their
  `unfinalizedExpiresAt` deadline for `cleanup_expired_unfinalized_assets`.
  Channel upload settlement keeps this deadline until a message attaches it. Message delete,
  failed anchor discard and stale-anchor cleanup restore an immediate deadline. Normal asset
  cleanup also removes the upload link. Workspace asset purge still owns the exact R2 deletion.
  A referenced upload retries for at most eight days after its latest signed
  URL. The terminal action checks the object once more before removing an ordinary failed
  placeholder and handing its canonical key to the deletion ledger. A pending plugin service upload
  keeps its empty placeholder, asset doc, and
  target. It sets `uploadRetiredAt` and hands its canonical key to the ledger in one transaction.
  A late event cannot publish that retired attempt. Pending remint and create replay mint a fresh
  asset and switch both owner pointers together; the same transaction queues the previous key before
  deleting the old asset. They do not wait for cleanup. If the placeholder is read-only, cleanup defers that handoff and both
  retry doors stay open so the accepted upload can still finish.
  Before deleting an asset doc, create a deletion job for the stored live key or its deterministic live key.
  Every external upload uses a signed create-only PUT to its canonical key. Its job keeps
  `putMayArriveUntil` through `uploadUrlExpiresAt` plus the normal margin. An early delete makes
  the signed URL usable again, so this guard remains necessary.
- `files_failed_upload_lists` and then `files_failed_upload_removals` after pending updates and
  metadata fields. The workspace purge fence stops the worker. If the workspace is already gone,
  its queued deletion must match both the organization and workspace IDs. In either case, a late
  step or recovery clears the retry deadline and leaves the record for the tenant drain.
  A callback after the drain does nothing.
  Each removal identifies the old node and asset in one workspace. It owns no bytes. Only test
  fixtures create these records today. Keep them through cleanup of all old fields and writers.
- `files_share_links` (public "Anyone with the link" docs) after the asset pass and before file
  grants and `files_nodes`, because each doc points at a file node by id. This pass also runs for
  data-only reset. Visitors lose access earlier: an organization or workspace deletion request, or
  the workspace purge fence, already makes the public page answer "does not work". A single node
  purge deletes its link too: `files_nodes_db_hard_delete_node` calls
  `files_share_links_db_delete_for_node` before it deletes the node's other docs.
- `access_control_permission_grants` before their file scope nodes. This purge step also runs for data-only reset, where the preserved home workspace never reaches structure deletion.
- `files_nodes` after their assets and grants
- Service destinations, `plugin_service_storage_attempts`, and targets after files and assets, through
  `public_api_service_uploads_db_drain_batch`. Keep receipts while any upload asset exists, so a late
  service event cannot become an ordinary upload after its attribution was removed. This drain belongs to workspace content cleanup,
  not `plugins_data_db_drain_batch`; uninstall leaves service records and files alone.
- `plugins_service_account_bindings` after service records, then `access_control_service_accounts`.
  Each family uses its tenant index and a bounded batch. Keep account identities until their files,
  credentials, grants, installations, and accepted service work are gone. Upload budget docs drain
  last. A data-only reset removes these workspace-owned accounts too, while preserving the human's
  default tenant and auth state. Uninstall alone keeps the account and its trusted binding.

The exact-key jobs are the durable handoff. The purge deletes the asset docs after it writes the
jobs; the scheduled job action then retries R2 independently. An R2 outage must not roll the Convex
purge back or keep tenant data alive.

**Accepted residue: R2 credentials at rest outside this purge.** The installed Convex version can
declare typed component environment values with `defineComponent(..., { env })`, and a parent can
bind them with `app.use(..., { env })`. The current R2 component does not declare that environment,
so its client passes R2 credentials as retrier arguments and the retrier stores them for about one
week. This workspace purge no longer uses that client path. Other `r2.deleteObject` call sites still
do, so moving the component to declared environment values is separate follow-up work.

Keep existing job docs and advance them through the normal exact-key helper. The processor does not need
tenant or asset docs. Each job stays until its processor confirms the R2 file is absent after the
signed URL can no longer be used. The job's final confirm (`settle_object_deletion_job`) is also where a
plugin service upload target is retired: deleting its current canonical `assets/<assetId>` object
marks a committed target released. The target and its attempt receipts remain for replay and accounting
until workspace purge. Deleting an older losing attempt cannot release the current target. Nothing is refunded.
`stored_file_bytes` only grows. Workspace purge removes it after upload targets, assets, and files.

An R2 event can arrive after an attempt was superseded, canceled, or discarded. Its retained receipt prevents it from becoming a normal upload. `record_untracked_asset_event` queues only exact-key deletion. It never changes the counter or emits a billing event.
Missing-asset events refresh a conservative upload window on the cleanup job.
After workspace purge removes receipts and targets, such events may create cleanup jobs but never
recreate accounting or tenant docs. Queue failures still need dead-letter inspection; the arrival
margin is an operational bound, not a promise of infallible event delivery.

During the retention window, tombstoning an anonymous user also does not revoke every anonymous access path. See the current security gap in [auth-system](../auth-system/SKILL.md#anonymous-deletion-closed-and-remaining-gaps).

Uninstalling one plugin does not go through this purge. `plugins.uninstall_version` deletes the installation, mount claims, and volume usage doc in one transaction. It marks every volume for deletion. The installation has at most 128 volume docs, including old deletion tails. A newly marked doc gets lease `0`; an existing lease stays unchanged. This lets GC recover if the uninstall job stops. Removing the installation blocks every UI, store, and volume door at once. It keeps ordinary run, call, and Activity history.

Uninstall schedules `plugins_data.drain_uninstalled_installation` with the tenant and installation id it still holds. The job drains UI sessions, exact installation management and run-as grants, and the store tables. It then drains volume files. Each step schedules its next step until it finishes. Removing exact role grants also frees their plugin access-list slots. Registry hard delete first disables matching installations in bounded passes. It drains the same data and volume scopes before removing each installation. Workspace, organization, and data-only reset use the workspace-scoped drains. The later installation pass removes mount claims and volume usage before the installation.

`plugins_volumes_db_drain_batch` deletes at most 200 docs per step. It returns the real `deletedCount`; callers keep retrying while `done` is false. It drains nodes and their children, unlinked R2 assets, and leftovers in all six scope tables: `files_nodes`, `files_text_chunks`, `files_plain_text_chunks`, `files_metadata_docs`, `file_stats`, and `files_r2_assets`. It deletes generations before the volume. R2 keys are deleted before their asset docs. Keep the volume doc until every scope table is empty. Do not log file paths on these jobs.

Retiring a staging or published generation releases its usage once. Retired copies keep their files for ten minutes. Expired staging copies have already waited 26 hours and drain at once. Workers carry their exact ten-minute lease, renew it while draining, and refuse a replaced lease. The five-minute GC reads at most 50 items: 20 expired volume leases, 15 expired staging copies, and 15 expired retired leases. Lease and expiry indexes select due work before the bounded read. Live leases cannot hide expired jobs. Disabled installations keep their published trees.

Plugin publish source trees live in the virtual global tenant (GLOBAL organization / PLUGINS workspace) under version-keyed roots `/<pluginVersionId>/...`, not in any user tenant, so no user or tenant purge reaches them. `plugins.hard_delete_plugin_from_registry` sweeps each version's tree (via `files_nodes_db_delete_subtree_batch`) before deleting the version doc, so registry hard deletes leave no source-tree file-node or R2 orphans. Activities cannot exist in these reserved tenants: their `organizationId`/`workspaceId` fields are strict ids, while the GLOBAL sentinels are plain strings. `plugins.delete_plugin_source_tree_batch` drains a single version's tree if one was ever orphaned. GitHub mirror trees follow the same shape under GLOBAL/GITHUB commit-keyed roots `/<name>/<commitSha>/...`: `github_mounts.clear_pending_root_batch` and `github_mounts.gc_sweep_mount_roots` drive `files_nodes_db_delete_subtree_batch`, the shared child-before-parent deleter both flows rely on.

Use limited `.take(batchSize)` reads for growing tables. Do not reintroduce tenant-sized `.collect()` reads in content purge paths.

When adding a new purge target:

- Add or reuse an index that starts with `organizationId` and `workspaceId`, unless the table is reached safely through a bounded parent doc.
- Put child docs before parent docs.
- Put a derived table (one the pending overlay flush writes) after every source table it is computed from.
- Cancel external or Workpool-owned work before deleting the tracking doc.
- Enqueue durable exact-key deletion jobs before deleting the Convex doc that stores the object key.
- Add focused coverage in `packages/app/convex/data_deletion.test.ts` so the new table is proven to be removed.

# Admin Paths

`users.hard_delete_user_now` has three modes:

- `"data"`: data-only reset. Preserve `users`, auth ids, anonymous auth, anagraphic/profile, billing state, default `personal` organization, and default `home` workspace. Clear the user-scope deletion request. Purge content and file permission grants from the preserved home workspace and reset its active API credential quota counter. Force queued personal-workspace purges and delete extra personal workspaces. Delete personal custom roles only after every home and extra-workspace file grant is gone. Force queue-only workspace purges in every other reviewed organization because a phase-1 delete may have already removed the workspace doc. Delete non-default organizations/workspaces only when the reset user is the only active participant in that tenant scope.
- `"data_and_auth"`: tombstone locally, drain user sessions, schedule period-end subscription cancellation, delete Clerk auth, finalize local user data/auth, keep the tombstone and `billing_usage_snapshots`, then hand queued tenant purge requests to the Workpool.
- `"data_auth_and_user_record"`: tombstone locally, drain user sessions, revoke the paid subscription, delete the Polar customer, delete Clerk auth, finalize local data/auth/billing state, durably schedule queued tenant purge requests, and atomically delete the anagraphic and user record.

Both auth-removing modes read the current Polar subscription, then call `prepare_user_for_hard_deletion` before any external provider write. The initial Polar lookup can fail before the tombstone exists. After preparation starts, the action sets `users.deletionFinalizationStartedAt`, repeats bounded session, publisher-doc, notification, and direct-grant batches, and schedules the same user and mode when needed. The fence stays set across those continuations and provider failures. After provider writes succeed, the action advances bounded local finalization and tenant-request eligibility passes. If more remain, it schedules the same action; supported provider deletes are idempotent on that retry. Retained-tombstone finalization clears the fence. Full user-record finalization schedules any remaining tenant worker in the same transaction that deletes the anagraphic and user, so an action crash after that commit cannot lose the handoff or reopen same-email recovery.

Before it schedules the next round, the action asks `data_deletion.has_transfer_run_for_user`. While the user still has a Paste run (`files_transfer_runs`), the next round starts after 30 seconds and logs `Hard delete waits for a Paste run`, because a retry can block the drain for a while. Otherwise it starts at once. A review run whose stop deletes nothing still retries at once.

Because this admin path is immediate, finalization removes its user-scope request and makes every existing organization/workspace request created by that user eligible immediately. The ordinary deletion worker then drains those resource requests without waiting for their original retention date. Requests created by other users are not changed.

The action returns `null`; completion is not a caller-driven batching contract. One successful invocation per user is enough: it schedules the same user and mode when bounded user-local work remains. If an external provider makes the invocation fail, fix the provider problem and retry the same user and mode. After finalization, the action asks the existing Workpool to process any tenant requests; it never runs the global queue inline. Reset automation must finish the scheduled-action, queue, and table readback gates before it starts reseeding.

For a disposable development-data reset, enumerate every user and inspect `clerkUserId` before choosing the mode. Process all Clerk-backed users first, followed by users without Clerk ids, so a preserved member is reset before a local-only owner is removed. A non-null `clerkUserId` always requires `"data"`: never delete that `users` doc, because it is the stable local identity that keeps Clerk and Polar customer/billing state connected. Use `"data_auth_and_user_record"` for users without a Clerk id. The ordinary deletion logic decides tenant cleanup: it deletes an organization only when no active user remains and preserves it when another user still belongs to it. If the removed user owned that surviving organization, finalization patches `ownerUserId` to a remaining active default-workspace member, deletes that member's assignments across every workspace in the organization, forces `billingMode: "user"`, and moves the quota charge. Do not add a special deployment-wide organization delete. See `../dev-data-reset/SKILL.md` for the full wipe and plugin reseed procedure.

For data-only reset, treat missing or inconsistent default tenant state as an invariant error. Do not recreate default pointers as a silent repair path unless the product rule changes.

# Worker Orchestration

- The daily cron enqueues `data_deletion.enqueue_deletion_requests_processing`.
- `process_deletion_requests` runs through `data_deletion_workpool` with `maxParallelism: 1`.
- Each worker run has a limited mutation-step budget.
- Processing order is user requests, then organization requests, then workspace requests.
- Each request is attempted independently; one failure should be logged and should not stop the whole batch.
- A failed organization/workspace request moves to the back of the already-due queue before the next Workpool pass. It stays eligible and retryable, while later tenant cleanup can continue.
- If work remains, enqueue another Workpool action instead of letting one action run unbounded.
- Tests may pass `_test_now`, `_test_batchSize`, and `_test_disableReschedule`; do not use those in production flows.

# Batching Boundaries

- Workspace content purge, workspace structure deletion, organization deletion, and the Workpool loop are explicitly bounded and retryable.
- Plugin UI session deletion is bounded in workspace purge, public uninstall, and both account-deletion paths: per-installation batches in workspace purge, installation-scoped batches after public uninstall, per-pass `by_user` batches in the queued user path, and repeated `prepare_user_for_hard_deletion` batches in the direct admin action. Public uninstall revokes sessions immediately by deleting the installation, then the generic drain removes their rows. Direct permission grants use the same queued/direct split through their user-first index, and plugin-scope batches schedule their ACL cleanup after the grant deletes commit. Account finalization also drains service grants through `plugin_service_grants.by_actorUser` before it deletes memberships.
- Plugin document-store deletion is bounded on all three paths through the one `plugins_data_db_drain_batch` helper: workspace-scoped inside the content purge, installation-scoped and self-rescheduling after uninstall, installation-scoped inside the registry hard delete. The registry hard delete also drains the plugin's `plugins_service_registrations` row: the registration is name-scoped and dies with the name, so no tenant path touches it. The stored documents have no user-scoped path, because they belong to an installation and not to the member who wrote them. User-linked grants, receipts, and counters have narrower cleanup paths:

  - `plugin_service_grants` names an `actorUserId`. Organization removal ranges `by_organization_workspace_actorUser`; account finalization ranges `by_actorUser`. Interactive grants live 24 hours and sealed processing grants live up to six days, so both drains finish before memberships disappear or can be recreated.
  - `plugins_data_append_replay_receipts` names `createdBy`. Account finalization ranges `by_createdBy`, releases its held installation and exact old member slots, and deletes it before member usage. Installation and workspace deletion remove it through the central store drain.
  - `plugins_data_member_usage` names a `userId`, ranged on `by_organization_workspace_user`. Map it over the memberships the mutation already collected, one per workspace: that mutation removes the user from **every** workspace in the organization, so a single-workspace prune would leave the member's rows behind everywhere else with nothing left to reach them. Re-inviting the same person then starts them from a zeroed share, which is intended — the row is a counter, not an entitlement.

  Organization removal prunes member counters and service grants; append receipts leave with account cleanup, tenant cleanup, or expiry. A bounded scheduled continuation (`cleanup_stranded_scopes`) then deletes any live plugin scope whose last principal disappeared, and clears the scope's file-access bindings and their mirrored file `content.read` grants when a deleted account or organization empties the scope — the whole fix lives inside `plugins_data_db_keep_scope_managed`, so `data_deletion.ts` and `organizations.ts` need NO change of their own: both already schedule `cleanup_stranded_scopes`. Do not add a second binding-sync call in the deletion modules. The bound node stays restricted after the grants go, so nothing widens. The scope's documents stay because they belong to the installation; released-range fences keep them private. A deleted user's raw id keeps sitting in every document's `createdBy` and `updatedBy`, in `chargedTo`, and inside any key a plugin chose to build from a user id, in every workspace that has the plugin, permanently. Nothing sweeps those opaque plugin values. `db_prepare_user_for_deletion` instead schedules the `users.account.deleted` plugin event from its tombstone branch, once per subscribed installation in each workspace the user belonged to. That event only tells the plugin the id no longer resolves to a person, so it can render them as deleted; it deletes nothing on its own. It also fires at tombstone time, so a `users.resolve_user` recovery during retention returns a user the subscribed plugins were already told was gone — the same accepted exposure as the drains above. Any new table added under the plugin store follows the drain contract: add a bounded pass inside `plugins_data_db_drain_batch` before the accounting doc. When a store row has an access-control grant, delete that exact grant before its row; when a file merely bound by the store outlives the plugin, keep its file grant for the normal file/member/workspace cleanup paths.

- Publisher repository secrets, repository docs, and version reviews are bounded on both user-deletion paths. Delete secrets first, then repository parents, then reviews.
- Recipient notifications are bounded on both user-deletion paths through `db_drain_user_notifications_batch`, after the publisher docs.
- `process_workspace_deletion_request` deletes content only; `db_delete_workspace_batch` deletes content and structure.
- Every growing user-finalization family uses an indexed `.take(batchSize)` pass, except the chosen successor's organization roles: those are bounded to six by the workspace limit and stay atomic with ownership transfer. Pending-update expiry checks are deleted first. Exact chunks, plain chunks, and metadata are deleted before their pending-update parent. Pending Yjs pages are deleted before their state parent. The one-row anonymous-token, billing-snapshot, and `users_last_active` invariants stay in the small final transaction. An early tombstone purge and the missing-user request branch also delete `users_last_active`, and a heartbeat from a deleted user's open tab does not write it again.
- Private cleanup removes stored create-intent assets and failed Save output assets through the deletion ledger. It deletes private child identities before parents, then releases the remaining DB storage holds after checking their payloads are gone. Remote asset holds stay until confirmed deletion. A private publication receipt never gives this cleanup authority to delete its saved file. Workspace purge carries upload and unfinished-output deadlines into each exact-key job.
- Delete permanently drains private exact pages, search text and metadata before the saved file or folder disappears. For a published file it follows the original private ID. For a folder it pages through discarded children. Ordinary Discard cleanup drains the same data before removing a child's ID.
- Account deletion drains private data by user, including discarded drafts in shared workspaces. Workspace deletion drains private data for all users in that workspace.
- Pending state pages, text inputs, and trusted Yjs stages use at most eight rows per purge pass. Each row can approach 1 MiB, so the usual 100-row batch would exceed the read budget. Both user and workspace purges use this smaller payload batch.
- Creator-owned chat cleanup removes one foreground invocation per pass and at most `batchSize` of its transfer links first. Scratch bytes, messages, and transcripts use at most eight docs per pass; shells use at most 32. Every child family drains before its thread. The user deletion request stays queued until all creator-owned threads are gone.

# Guardrails

- Keep deletion idempotent. Missing docs are usually already-deleted state, not failure.
- Do not mask broken invariants with fallback repair code unless the relevant producer path is identified and the product rule explicitly wants repair.
- Preserve child-before-parent deletion ordering.
- Cancel Workpool jobs before deleting their tracking docs when a purge owns that job lifecycle.
- Hand every possible R2 key to the durable deletion ledger before deleting `files_r2_assets`. Use `r2Key` when set; otherwise derive the deterministic canonical key. External uploads keep their signed-URL arrival window on this job.
- Never delete a `files_r2_object_deletion_jobs` doc during purge. Only its processor may remove it.
  The processor first confirms deletion after the signed URL expires.
- Do not add read-only checks to tenant, workspace, or account purge. These deletion lifecycles are
  named bypasses.
- Keep queue docs scoped; user restore removes only user-scope requests.
- Keep billing snapshot deletion tied to full user-record purge, not normal account deletion or data reset.
- Keep public/user-facing mutations responsible for phase-1 permissions, rate limits, quota release, and immediate access removal.
- Keep heavy content deletion in `data_deletion.ts`, not inside UI-facing organization/user mutations.

# Validation

Use focused tests when behavior changes. The usual target is:

```powershell
vp env exec pnpm --dir packages/app exec vitest run convex/data_deletion.test.ts
```

Also consider:

- `convex/users.test.ts` when deleted-account recovery, Clerk cleanup, auth pointers, or `hard_delete_user_now` behavior changes.
- `convex/organizations.test.ts` when organization/workspace delete phase-1 behavior changes.
- Quota tests when quota counters or quota doc cleanup changes.

Do not run lint/typecheck/full test suites unless the user asked for broad verification.

For a live purge check on the dev deployment, two CLI levers avoid waiting out the grace window:

- Seed a purge fixture row with `vp env exec pnpx convex import --table <table> --append --yes <file.jsonl>`. Id fields only need to decode for the right table, so referencing an existing doc from another tenant is fine for purge proofs.
- Process one queued request early with `vp env exec pnpx convex run data_deletion:process_organization_deletion_request '{"requestId":"..."}'` (or the workspace/user variant) in a loop until `done: true`. This targets a single request by id, so other queued requests keep their undo window. Do not force the whole queue early with `process_deletion_requests` and `_test_now`.

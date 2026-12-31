---
name: access-control
description: Backend access-control model for organizations, workspaces, system and custom roles, role assignment, ACL grants, permission checks, role display queries, ownership transfer, and access-control doc cleanup. Use when changing `packages/app/convex/access_control.ts`, `packages/app/shared/access-control.ts`, access-control schema tables, organization/workspace permission checks, ownership transfer, role assignment, or permission lifecycle behavior.
---

# Mental model

Membership says where you are. Access control says what you may do there.

- `organizations_workspaces_users` is membership. Access control is authority. Both are required: the
  permission check never proves membership, so every caller proves it first.
- Authority comes from three places, checked in this order:
  1. **Owner** — `organizations.ownerUserId`. The owner may do everything, and every check answers
     ordinary ACL ownership before it reads any assignment. Plugin run-as consent has no owner
     shortcut. There is no `owner` role, and owners hold **no
     assignment doc** — you may rely on that. Both writers enforce it:
     `invite_user_to_organization_workspace` skips the assignment when the invitee is the owner, and
     ownership transfer deletes the new owner's assignments everywhere. The invite guard is
     load-bearing rather than defensive: its membership insert is conditional while the assignment
     write is not, so inviting the owner into a workspace they are not in would otherwise leave a
     stray `member` row on the default workspace and quietly falsify this invariant.
  2. **Role** — one `access_control_role_assignments` doc per `(organizationId, workspaceId, userId)`.
  3. **Direct access** comes from `files_space_members` for private spaces and
     `access_control_permission_grants` for General service accounts and plugin permissions.
- **One rule for every caller.** Each Files rule (restore, Trash, access, moves, limits) is defined
  once and works the same for people in the app, the public API, plugins, service accounts and the
  agent. A caller's own permissions may differ: a plugin reaches only what it was given. The rule
  itself has no exception for one kind of caller. So a rule stays easy to explain and to test once.
  User decision, 2026-12-13.
- Grants are allow-only. There are no deny grants.
- Read-only is separate from ACL. Check the request's subject first, then the node's local flag.
  Owners do not bypass it. Explicit machine force needs the current Manage Read-only grant and
  still checks ACL and resource scope. See `../files-read-only/SKILL.md`.
- Setting or clearing Read-only needs `content.write` on the target only. Sharing still needs
  `content.permissions.manage`. A folder's flag guards its direct child list, not deeper content.
- A role change can remove General access while a private space membership remains active.
  Leaving the workspace ends that membership. Rejoining starts a new lifetime.

## Access changes for external services

`access_control_changes.ts` owns the ordered access ledger and its head. Role changes, ownership
transfer, service account changes, member changes, session revocation, installation changes, and
tenant deletion append scoped facts in the same transaction as their source writes. Calls from one
mutation must be sequential so they share one ordered counter. Bonobo Senate has no named plugin consumer
or remote wait in this path.

Each feed doc has one scope: a plugin (by name), an organization, a workspace, an installation, or a
service account. `access_control_changes_scope_key` turns it into `scopeKey`, and the
`by_scopeKey_revision` index serves one installation's feed as a merge of its five ranges. There is
no per-user scope. A display-name change starts `record_display_name_change`, which pages the user's
membership lifetimes 50 at a time and writes one workspace `member` feed doc for each active one.

The writer also keeps `access_control_change_scope_heads` (the newest revision of each scope key) and
wakes the notice dispatcher (`plugins_service_events.dispatch`). The head doc
`access_control_change_state` holds only the revision. `access_control_change_retention` holds
`oldestRevision` and `scopeHeadsFromRevision`; a pull or snapshot creates it at the head when it is
missing, so a stale cursor takes one new snapshot. A daily cron deletes feed docs older than 30 days,
500 per transaction, and keeps every doc the dispatcher has not passed yet. Deleting an entity deletes
its scope heads. That is safe, because no live installation reads the key of a deleted entity.

The public member and access-change APIs use `plugins_service_connections`. A live connection needs
the exact registration, installation version, service account, and accepted member capability.
An old or removed connection gets control events only. Another plugin's secret never authenticates
that connection. A valid page identity exchange is the only way to update its pins.
It checks the page's original personal pair and membership lifetime first. Account
recovery cannot revive an old page or let it create a new identity lease.

Plugin backends apply these facts and enforce their own access lease, which lasts at most 30 seconds.
They own their private groups and live queries. Bonobo Senate owns workspace membership, Files grants,
and `organizations_membership_lifetimes`. See [external plugin identity](../auth-system/SKILL.md#identity-for-external-plugin-backends).

## Paged media validation

Long Files reads also use `files_access_versions`. The mutation wrapper captures permission changes
through `server/files-access-version.ts`. Organization clocks cover owner changes, custom role
permissions, and role assignments. Workspace clocks cover human read grants, membership lifetimes,
active membership, and saved scope pointers. Each mutation bumps a changed scope once. Profile,
content, metadata, unchanged patches, and independent service-account grants do not bump it.
The clocks have no per-user file copies and do not depend on an external service lease.

A resumed Files resolver pins both clock identity and revision. It also pins the saved view, saved
structure, and the owner's pending revision. The caller checks live user, membership, chat, source,
and installation authority on each step and before returning a page. A changed pin invalidates old
permission answers. Workspace and organization purge remove these clocks. The wrapper
never recreates them after the tenant is gone.

`files_media_validation.ts` keeps small organization and workspace version docs. Copy and Save
pin both doc identity and revision, plus the owner's pending version. These are validation tokens,
not permission caches. Final publication still checks current access.

- Organization role assignments, custom permission changes, role deletion, and ownership changes
  advance the organization version in the same transaction.
- Space membership, workspace membership lifetime, saved media, placement and write
  policy changes advance the workspace version. Unchanged or refused writes do not advance it.
- Plugin data store changes do not advance it. They change no file access.
- Removing or lowering a live account's space level or General access advances the
  workspace version. A Move started by its key then needs review. Adding or raising access
  does not advance this version. Every Move step checks that the account is still active.
- Replaced content advances a separate content version (`files_content_versions`), not the
  workspace version. Copy and Save pin it too. A Move group pins only the organization, workspace
  and review versions. Data deletion removes it with the workspace.
- For a plain file with no pending replacement, `files_nodes_db_archive_nodes` skips the workspace
  version and `db_install_file_content_replacement` skips the content version. A plain file is not a
  stored image or video. Creating a node advances neither. Move cohorts, Trash runs and subtree jobs
  always advance.
- A Copy or Save proof with no media refs skips the version check. The folder Move check and the
  Move cohort keep their pins, because the same pins catch write policy and access changes.
- Purge fencing invalidates proofs before docs are removed. A removed version doc also invalidates
  its proof. Never recreate a missing doc while checking an old proof.

Advance only for a change that can turn a passing proof into a failing one. Check all four readers:
Copy, pending Save, folder Move check, and Move cohort. See the pending and transfer specs.

## Messages authority

Delivery checks current channel and file access for each pinned workspace membership.
Mute and reply settings never grant access. A file thread needs no file channel membership.

Messages totals use their own `channels_authority_versions` organization and workspace clocks.
The summary pins both document IDs and revisions. A changed pin hides totals until its member's
bounded repair finishes. Ordinary queued messages keep the same delayed-count notice. They must
not reveal hidden work through an Updating state.

`server/files-access-version.ts` captures access changes beside the existing Files clocks, in the
same mutation. Each change takes the smallest reset that stays correct (decided 2026-11-14):

- A changed file rechecks only its comment channel (`channels_access_jobs`).
- Changing space membership repairs only that person's totals in that workspace. A service
  account has no personal totals. A returning member also gets a personal repair.
- A role assignment repairs that user. An organization role can affect every workspace
  (`channels_member_authority_jobs`).
- Changes to a role's permissions, the owner or the tenant advance the corresponding clock.
- Past 100 changed files and members in one mutation, each further change resets its workspace
  or organization instead. This keeps big batches inside the Convex limits.

For files, Messages compares existence, tenant, kind and space.
Names, paths, Trash state, content, sizes and dates do not reset Messages totals. New file identities have
no old conversation to invalidate. Inserting or deleting saved Move places is preparation or
cleanup, not an access change.

A held physical file is not the current access source. A sharing write to its selected saved
place resets Messages totals at once. A Move does not reset them when it publishes. Its cleanup sends each published
item through the same rules, right after it writes the final node (`db_cleanup_nodes` in
`files_move_cohorts.ts`). So totals can be late for a short time after a Move. A short lag is
accepted. Rename-only Move, staging and abort reset nothing.

The small `server/channels-notifications.ts` leaf owns clock changes and durable dispatch. It must
not import registered Convex handlers. Private channel member changes use that member's own
authority revision. Live membership and channel/file access checks remain required; clocks never
grant access. See the channels spec for counts, restore work and exact membership lifetime pins.

## Personal plugin file grants

All installations use personal consent. Their runs, frame sessions and service
grants pin one `filePairId` when created. Never give an old token a new pair
or copy account grants into personal consent.
**My file permissions** is the user name for these `plugins_file_consents` docs.
Each doc records consent for a saved item or General. A plugin needs both the applied level
and the person's current access. Neither one alone grants access.

`plugins_file_pairs` binds one person, installation and exact membership lifetime.
`plugins_file_consents` stores each target, requested View/Edit level,
applied level and open/ended state. A new selection starts
pending with no applied access. A fresh selection after removal gets a new doc.
One pair can have at most 100 open selections (`plugins_file_grants_MAX_OPEN_CONSENTS`,
checked in `grant_file_access_as_me`). Changing the level of an open selection is not a new
one. The refusal tells the person to remove one or choose a folder above or the whole
workspace. The file check reads all open selections at once per checker, so this limit keeps
each checker bounded.
App platforms we compared (Microsoft Graph, GitHub Apps, Android) cap at 128 or more and
offer the same wider choice.
The personal doors in `plugins_access.ts` resolve the signed-in person; managers
cannot select files for somebody else. Lists use `by_pair` pages, including ended
and unreadable selections, so a person can still remove them.
Ended choices and choices a person can no longer open return no current path or kind.
The row stays removable. Show the lower of the applied level and the person's current access.
`rootNodeId: null` means Whole workspace; an ID means one saved file or folder.
The target never changes on an existing consent. Whole workspace includes the root
and current and future saved items in the open area. Restricted folders need their
own consent, even for an owner's plugin. It adds no private-draft access.
The person must have workspace Read, and Write for Edit, when choosing this scope.
Its exact lookup uses `by_pair_rootNode_open(pairId, null, true)`; it creates no
file anchor or per-file grants. Ended workspace consent still identifies its scope.
New consent checks Read before reporting file state. A denied check must not
reveal a current path inside a locked folder.
Choosing an item in Trash is refused before writing a pair or consent. Restore
it first. A choice saved while the item was live keeps working after it goes to Trash;
its applied level still follows the person's access. Removing that choice stays allowed.

**Check the person on every use.** Check the pair and the person's current permission
for the saved item's space before checking applied consent. This includes items in Trash
and the workspace root. Losing access takes effect on the next check even if the worker
has not yet updated the applied level. New access must still wait for consent to apply.
Publication of a plugin Activity checks the current pair and source before writing.

Accepted file stages and upload targets keep the credential's pair ID. Publication
must match that ID and check its applied access. Missing or null pairs give no live
authority. Retained null-pair history cannot adopt a current pair or account.
Stored UI sessions require a pair ID. Runs, grants and upload targets store an ID
or explicit null; they cannot omit the field.
Non-Files permissions keep their own live human checks.

Upload targets also pin their service account. Background conversion requires both
original pins and checks the live trusted binding before adding file references.
Revocation or replacement keeps the accepted upload as a stored file; account
grants never expand personal consent.

The exclusive `{ kind: "plugin_pair", pairId }` file subject reads only open
consents for that pair. It has no owner, role, account, public or workspace fallback,
and never grants permission management. A selected file grants only that file.
A selected folder covers its live descendants in the same space. The checker reads open
choices once per pair and matches live tree paths within that space. Removing a choice
ends its access immediately. A personal choice never changes the space or its members.

A selected folder matches live items by path (`pair_choice_allows` in `access_control.ts`).
Live paths are unique: creates and Restores keep them unique while a Trash or Move job is
halfway (see "Trash and Restore" in the `files-read-only` skill). A selected folder in Trash
gives no live item access, so a new item created at its old path stays locked.

An item in Trash follows its live folder by id, not its path (`pair_trash_allows`):

1. A choice of the item itself gives its own level.
2. Otherwise the item takes the pair's answer for its live parent, or for the workspace root at
   the top. That answer can come from a choice of the parent or of any folder above it.
3. A parent in Trash gives nothing. An item in another space needs its own choice.

So a rename or a Move of the chosen folder keeps its Trash items with it. An older folder in
Trash with the same name, and its items, stay locked: a top folder choice cannot restore that
other folder at the workspace root, where the plugin has no Edit. The check reads the item's
parent and the pair's few choices, so it costs the same for a deep tree as for a flat one.

A Restore also checks the items it carries. An item inside a folder it already brought back is
checked against that folder when both have the same restricted area. Keep both may have renamed
the folder. While a selected folder is skipped and stays in Trash, its items take the answer of
the selected folder (`top` in `db_check_writable_nodes`, `files_archive_runs.ts`).

Design principle (decided 2026-12-15, replaces the path rule of 2026-11-10): plugin access to
Trash follows the live parent by id, like people's access. Read one parent per item, never a
chain of deletes. The old path rule let a new folder at the old path reach the Trash items of a
moved folder. The id rule does not, and it still costs a fixed number of reads per item.
Restore stays an ordinary file operation: do not lock items while a Restore runs.

The selections load once per checker, up to 100 roots. A loop over many items must share
one checker (`access_control_create_file_checker`), not call
`access_control_db_can_act_on_file_node` per item, or each item loads them again.

`server/files-access-version.ts` captures human read/write/manage, membership,
role, owner and saved scope changes in its existing mutation wrapper. It also
captures selected Move publication, Trash state and requested consent changes.
Account grants and applied-only updates do not request a new pass.
`plugins_file_authority_versions` pins each source scope. The worker in
`plugins_file_grants.ts` pages open consents, then checks Read, checks Edit when
needed, and applies the result in separate transactions. It checks source pins
and consent revision before applying. These pins order work; readers do not wait
for them. Lost Edit lowers applied access to View while keeping requested Edit.
Lost View ends consent. Later access does not reopen it or create child consent.
Finished jobs are deleted; `recover_due` retries failed callbacks by `by_dueAt`.

Cleanup drains consents before their pair or saved root. User, installation and
workspace drains use their pair indexes. Consent needs no extra
sharing root. See the [deletion spec](../data-deletion/SKILL.md).

## Service accounts

Service accounts are workspace identities for software. They are not users and have no roles,
owner rights, billing rights, public fallback, or private plugin-data scope rights. Their
`createdBy` field is audit data, not authority.

- Every file check acts as one **subject** (`access_control_Subject`).
  - A person (UI, Bash, chat, jobs): `{ kind: "user", userId, plugin: null }`.
  - A plugin run, page or service grant: `{ kind: "plugin_pair", pairId }`,
    from its stored pin. It needs applied consent and current access for that person.
  - An account-bound API key: `{ kind: "service_account", serviceAccountId }`. The key acts as the
    account. Its sponsor's own access does not matter. So a person who may manage service accounts
    can act as any account through a key. A delete, move, copy, or restore job the key starts acts
    as the account at every step. The job reads the account from the
    key it stores (`public_api_credentials_db_get_write_context`), because a key never changes its
    account. Activity, billing, and the one-transfer-at-a-time slot still belong to the person.
    The key also lists the Trash (`files/trash/list`) as the account: it lists the Trash of a
    folder the account can open.
- `access_control_db_has_permission` accepts either the existing user/public input or an exclusive
  `serviceAccountId`. The account branch runs before the human owner shortcut. It requires an
  active same-tenant account and its own content grant.
- Workspace grants cover General only. Each private space uses a `files_space_members`
  row for the account. Only a live top-level private folder accepts a space grant.
- Personal plugin file consent is separate from service-account sharing. Select saved files or
  folders in **My file permissions**. Account grants never expand a personal plugin subject.
  The account still identifies the installation and must pass its live trusted-binding check.
- Plugins have no other file access. A folder a plugin creates is a regular folder with its
  parent's access, and the plugin cannot choose its readers. Billing does not change: the paying
  user pays, and when the balance is out neither the person nor the plugin can write.
- A create or replace checks the folder where the item lands with the full subject. A folder above
  it passes when the actor or the full subject can write it (the recursive create, used by
  `ensure_writer` and app creates, and the public API replace). The public API create starts at
  the nearest existing folder, so it walks no folder above it.
- A personal upload run needs applied Read on its source before receiving file metadata.
  Creating a sibling also needs applied Edit on the parent. File-only consent cannot grant that.
  Added `bonobo-file://` references need applied Read, including on accepted writes.
- Credentials, capabilities, source limits, and write policies remain separate limits. Do not
  require workspace-wide account access before a file check: an account may have only one
  private space.
- `access_control_db_filter_readable_file_nodes` and `access_control_db_can_act_on_file_node` take
  `subject`. Their loaded node inputs include `_id`; a plugin subject reads `treePath` when it is
  missing. Internal read queries also keep `visibilityUserId`: it picks personal rows, pins, and
  drafts only. Drafts are read only when `access_control_subject_reads_drafts(subject)`.
- Any active workspace member may list/get active account labels for pickers. Revoked accounts
  and grant pages require `workspace.service_accounts.manage`. This permission is in the existing
  catalog and admin role. Personal/default workspaces support accounts.
- Create, rename, revoke, account binding, and grant management require that permission. Names
  are trimmed, nonempty, and at most `access_control_MAX_SERVICE_ACCOUNT_NAME_LENGTH` (80).
  Creating an account gives no grants or credentials.
- Accounts have no role. Only their own grants and space memberships apply.
- Grant edits also require the actor's `content.permissions.manage` on the actual resource.
  The actor must hold every permission they give. Can manage on a private space is enough
  for that space. A space in Trash is read-only here until Restore.
- Account controls, the service-account sharing branch, and explicit plugin setup reuse
  `access_control_db_authorize_service_account_grant` and
  `access_control_db_set_service_account_grant`. These edit the account's workspace
  permissions for General or its one member row for a private space.
- Account grant pages use the workspace and account index on space members.
  The first page also checks General. Hide names and paths the manager cannot read.
- Revoke is idempotent and retains the account, grants, policies, and plugin bindings. Every live
  authorization refuses the revoked account. There is no restore or delete door. Tenant purge
  drains grants, bindings, then accounts through the existing bounded cleanup passes.

An allowed plugin installer may create an empty identity for a fresh trusted tuple. It gives no
file grants. Choosing an account, adding grants, or reusing a retained binding after uninstall
still needs account management. Install and update do not accept account grants. Edit account
grants through ordinary account sharing. Updates, ensure calls, and reinstall never recreate grants
or reactivate an account. Explicit installation rebind changes only its trusted tuple binding and
installation pin. It does not move policies, copy grants, or rewrite old run/session/grant pins.
`plugins_db_get_live_service_account` checks the active account, saved pin, current version, and
exact publisher/source tuple without repairing them.

## Where a role binds

Two names, used everywhere in this subsystem. Nothing else should be called "extra" or "elevation".

- An assignment on `organization.defaultWorkspaceId` is the **organization role**. It reaches every
  workspace the user is an active member of.
- An assignment on any other workspace is a **workspace role**. It works in that workspace only, and
  it can only add: a weaker workspace role cannot take anything away. `set_user_role` refuses one
  that would change nothing, and takes `role: null` to remove the workspace role instead. Without
  that revoke the two guards deadlock: no weaker role is accepted, and `delete_role` refuses while
  it is held.
- A permission's `scope` in the catalog decides how far it reaches:
  - `scope: "organization"` binds only from the default-workspace assignment.
  - `scope: "workspace"` binds at the workspace the assignment sits on. The checker does not test
    membership there — the caller already proved it. Membership **is** tested when a workspace-scoped
    permission arrives from the organization role, because that role reaches workspaces the user
    may not belong to.

## Roles

- **System roles** are `admin`, `member`, `viewer`. They live in code in
  `access_control_SYSTEM_ROLE_MATRIX`, not in the database. No seeding, no migration when the matrix
  changes, and nobody can edit them.
  - `admin` — all catalog permissions except `organization.billing.manage` and
    `organization.integrations_policy.manage`. Plugin setup and management use exact access lists.
  - `member` — `workspace.create`, `workspace.update`, `content.read`, `content.write`,
    `workspace.browser.use`, `workspace.mcp.use`.
  - `viewer` — `content.read` only.
- **Custom roles** are `access_control_roles` docs, organization-wide, capped per organization by
  `MAX_CUSTOM_ROLES` in `convex/access_control.ts`. Users compose them from the fixed permission
  catalog; they can never invent a permission.
- **Edit includes view.** A custom role with `content.write` or `content.permissions.manage` must
  also have `content.read`. `validate_role_permissions` refuses any other list, for both
  `create_role` and `update_role`, with `"<label>" needs "View workspace content"`. Why: somebody
  who can edit but not read could put an open file they cannot read into a document that has a
  public link, and the link would show that file (see "Public file links"). The role editor keeps
  its checkboxes in a valid state: checking Edit or Manage file sharing also checks View, and
  unchecking View also unchecks both. The server rule is the real guard. System roles and file
  share levels already follow this rule. A custom role without Edit or Manage may still leave out
  View.
- An assignment's `role` field is either a system role key or a custom role doc id.

# Tables

## `access_control_roles`

Custom roles only. `createdBy` is kept after that user is deleted, because the role belongs to the
organization. UI must tolerate a missing author.

Index: `by_organization_normalizedName` — `normalizedName` is the trimmed lowercase name, unique per
organization, and never a system role key or `owner`.

## `access_control_role_assignments`

Fields: `organizationId`, `workspaceId`, `userId`, `role`, `createdAt`, `updatedAt`.

`role` is deliberately **not** part of the primary key: one assignment per
`(organizationId, workspaceId, userId)`, so changing a role patches the doc instead of inserting a
second one.

Indexes:

- `by_organization_workspace_user` — the caller's role at one workspace.
- `by_organization_user_workspace` — every assignment a user holds in one organization.
- `by_user_organization_workspace` — every assignment a user holds anywhere (account deletion).
- `by_organization_role_workspace_user` — who holds one role (`list_roles`, `delete_role`).

## `access_control_permission_grants`

Fields include `organizationId`, `workspaceId`, `resourceKind`, `resourceId`,
`principalKind`, optional `userId`, optional `role`, optional
`serviceAccountId`, `permission`, `createdAt`, `updatedAt`. A run-as grant also pins the user's
membership id, lifetime and API scopes in `runAs`.

Private file access lives in `files_space_members`. The workspace grant for a service
account covers General. Plugin management uses its exact workspace or installation.

Plugin private scopes (`plugin_scope` grants) cover plugin-store records only, never files. Plugins
never name users — the only principal input is a scope id.

`plugins_data.user_manage_scope` writes the `plugin_scope` grants. `resourceId` is
`"<installationId>:<scopeId>"` — the installation is part of it because two installations may mint the
same scope id, and a grant must never cross from one to the other. Two levels, one doc per permission:
`member` gets `content.read` and `content.write`, `manage` adds `content.permissions.manage`.
Any principal may leave. The same mutation ignores deleted and inactive members, then promotes the
remaining active user with the lowest stable ID when no active manager would remain. If no active user
remains, it releases the scope. Bounded member-removal cleanup applies the same repair after each grant
batch. This keeps the scope repairable without blocking a member from leaving.

`plugins_data.watch_my_scopes` reads those grants back the other way, so a member can find the private
ranges they are in. It walks the caller's own grants on `by_user_organization_workspace_resource_permission`,
keeps the ones whose `resourceId` starts with this installation's id, and folds the per-permission docs
back into one level per scope, with `manage` winning. It is the only listing, and it follows the grant
rather than the workspace: the organization owner may read every scope through the owner short-circuit,
but an owner who holds no grant is listed nothing.

**Private plugin-scope grants name users, never roles.** A role would give its private data to
everyone holding that role. Plugin management lists may name roles. Role deletion refuses while
a plugin management grant names the role. Check plugin lists when editing or assigning roles.

Pick the index that matches the principal kind:

- `by_organization_workspace_resource_role_permission`
- `by_organization_workspace_resource_user_permission`
- `by_organization_workspace_resource_public_permission`
- `by_organization_user_workspace_resource_permission`
- `by_user_organization_workspace_resource_permission`
- `by_user_org_workspace_kind_principal_permission_resource` — count one `content.read` doc per private scope for the member cap.
- `by_organization_role_workspace_resource` — every grant that names one role (`delete_role`).

## Plugin setup and management

`plugins_access.ts` owns access settings. New workspaces start Owner only. New installations use
Selected; a non-owner installer gets a direct grant to that installation. The owner always manages
it without a redundant grant. `installedBy` is history and gives no access.

- Owner only (`owner`): clear management grants; only the organization owner manages.
- Selected (`selected`): the owner plus named active users and roles manage.
- Everybody (`workspace`): every active workspace member manages. Removing a name from its
  retained list does not exclude that person.

Only the owner changes workspace setup access. An exact installation manager changes that
installation's management list. Both doors prove a live user, owned membership, real tenant and
no workspace purge fence. Validate the whole list before writes. Cap each list at 50 principals
and each role at 50 distinct plugin lists in the organization.

Adding or assigning a role must respect plugin management limits. Everybody lists
add no extra authority to a current member. Management edits preserve run-as grants.

The public catalog returns safe version facts to active members and separate `canInstall` and
`canManage` flags. `canInstall` means a fresh install is allowed. `list_installations` returns only
exactly managed installations. YAML, secrets, health, storage and run details stay behind that
installation's management check. `organizations.list` is role display data and must not gate
these plugin lists.

# Permission catalog

Plugin setup and management use `workspace.plugins.manage` as a grant-only permission. It is absent
from the role editor. Exact plugin access modes and grants decide it. Broad roles cannot bypass them.

`plugin.run_as` is a grant-only permission. It is absent from the role editor. The checker accepts
only the exact user's direct installation grant with its live membership id and lifetime. An owner
or role cannot grant another person's consent.

`plugins_access.grant_run_as_me` validates all proposed scopes before replacing the caller's grant.
Files scope consent needs a readable workspace or saved file/folder; the proof grants no extra Files
access. Other scopes check the caller's live workspace or exact installation rights. Selection uses
only a live direct grant. Every scheduled operation intersects that consent with accepted capabilities
and the user's current access. A membership removal or authority change cancels active chains in the
same transaction, even before the external change feed starts. Rejoin needs fresh consent.

`packages/app/shared/access-control.ts` holds ordinary role permissions with their `label`, `description`,
`group` and `scope`. The checker and role editor use it for role permissions. Grant-only consent
uses the separate check above.

| Permission | Scope |
| --- | --- |
| `organization.update` | organization |
| `organization.members.manage` | organization |
| `organization.roles.manage` | organization |
| `organization.billing.manage` | organization |
| `organization.integrations_policy.manage` | organization |
| `workspace.create` | organization |
| `workspace.update` | workspace |
| `workspace.delete` | workspace |
| `workspace.members.manage` | workspace |
| `content.read` | workspace |
| `content.write` | workspace |
| `content.permissions.manage` | workspace |
| `workspace.browser.use` | workspace |
| `workspace.mcp.use` | workspace |

`workspace.browser.use` ("Use the web browser") lets a member open the cloud browser in web mode,
where it can visit any public address. `admin` and `member` have it. `viewer` does not. File mode
(showing a workspace file) does not need it; file mode only needs file access.
`browser_db_authorize_web_use` in `convex/files_browser.ts` checks it. That helper first checks the
`AI_CHAT_BROWSER_ENABLED` flag and returns `Browser unavailable` when the flag is off. The check runs
at start, in `authorize_live_browser_session` (reload, keep open, viewer grant and renew, take
control, resume, agent access, save download, file-chooser fill, upload grant), in the agent's
`check_browser_session_access`, in `current_browser_session`, `web_browser_available`,
`set_browser_agent_blocked_hosts`, on every agent file output from a web session, and in the
5-minute cron `close_web_browser_sessions_without_access`. The saved-data doors
(`list_browser_profile_sites`, `clear_browser_profile_site`, `clear_browser_profile`) do not need
it: a user may always see and delete their own data. If a live session loses the permission, the
server closes it with `end_browser_session_internal` and does not save the browser profile.

`workspace.mcp.use` ("Use MCP servers") lets the member's agent chats in this workspace call the tools
of MCP servers. `admin` and `member` have it. `viewer` does not. The chat route checks it before it
loads any MCP tool for a turn (`/api/chat` in `convex/ai_chat.ts`), and `plugins_mcp.recheck_call`
checks it again right before each tool call, so a member who loses it mid-reply is refused with
"You cannot use MCP servers in this workspace." Both checks also need `content.read`: MCP tools are
not files, so a guest (a member without workspace read) gets none. Ask mode never loads MCP tools,
whatever the role.
The "MCP servers" page (`convex/mcp_custom_servers.ts`) needs it to add, edit, test, or turn on the
member's own servers. Starting an MCP sign-in (`plugins_mcp_oauth.start`) needs it too, and the
check runs again before the pending sign-in and the grant are written, because the sign-in waits on
outside servers between steps. Like the web browser's saved data, a member who lost it can still list, turn off,
and delete their own servers and disconnect their own sign-ins (`plugins_mcp_oauth.disconnect`). Each
member sees only their own servers; another member's server id answers "Not found".

`organization.integrations_policy.manage` ("Manage plugins and MCP servers") lets a holder change
which plugins and member-added MCP servers the organization allows. No system role has it, like
`organization.billing.manage`: the owner holds it by ownership and can give it through a custom role.
`organizations_integration_policy.update_policy`, `get_policy` (full view), and the two candidate
lists check it at the organization's default workspace, after checking an active membership there. See `../organizations-tenancy/SKILL.md`,
"Plugins and MCP servers policy".

Inviting someone as `member` also hands out `workspace.browser.use` and `workspace.mcp.use`. The invite ceiling still
applies: an inviter who lacks it cannot invite someone as `member`.

Rule: **every permission in the catalog must be enforced somewhere**, or be marked
`enforcedBy: "file-sharing"`. A permission the role editor offers that nothing checks is a switch
that silently does nothing. `access_control_ENFORCED_PERMISSIONS` filters the marked ones out, and
`create_role` / `update_role` refuse them. **Nothing carries the mark today**:
`content.permissions.manage` was the last one, and file sharing now enforces it on every share
change. A test asserts the two lists are equal, so adding a mark without an enforcement fails.

To add a permission: add the literal to `access_control_permission_validator` in
`packages/app/convex/schema.ts`, add the catalog entry, then add the check that enforces it.

# Permission checks

## The retrofit helper

Most handlers should use `access_control_db_authorize_membership(ctx, { userAuth, membership,
permission, fileNode? })`. It takes the **already-loaded** membership doc (loading it inside would
create an import cycle with `organizations.ts`), loads the organization, and returns
`Result<{ organization }, { message }>` with `"Unauthenticated"`, `"Unauthorized"` or
`"Permission denied"`. It also returns `"Unauthenticated"` when the caller's `users` doc is missing or
tombstoned — any caller, anonymous or signed in — so that gap is closed once instead of in every
handler.

Pass the loaded `fileNode` when the operation targets one; the helper derives the scope tuple. Never
build a `file` resource by hand.

**Every handler that names a node passes it now.** The snapshot family, the structural mutations, the
pending-update family and the yjs handlers all ask about the node. Three shapes are in use, and a new
handler should copy whichever fits:

- `access_control_db_authorize_membership(..., { fileNode })` when the node is already loaded.
- `access_control_db_authorize_node(..., { nodeId })` when it is not — it loads and checks in one call.
  It loads the selected saved placement. History and snapshot URL reads use the published folder
  scope at the group switch, before physical header cleanup.
- `access_control_db_authorize_file_write(ctx, { nodeId })` in `access_control.ts` for a **write target**, where `nodeId`
  is the node itself for a change to an existing node, or the parent folder for a new node or a move
  destination. `files_ROOT_ID` falls back to the workspace. An action cannot read the database, so
  actions ask the same question through `files_tree.get_current_user_file_write_permission`.

Rules that are easy to miss, all of which were real holes:

- **Moving out of a private space changes the audience.** Check the source and destination,
  and require Manage to take a saved item out of a private space. This includes Move, a rename
  that changes parent, and restoring an item into another space. A private root stays at the
  top. Use the published Move placement in the fast checks and recheck at publication.
- **A mutation an action calls proves its own permission.** Only a check inside the writing mutation
  runs in the same transaction as the write; a check in the action is advisory, because a role taken
  away in between still lands the write. So an internal mutation reached from an action asks again,
  in itself — `create_file_node` and `create_folder_node_by_path` both do. A mutation called by
  another mutation does not: it already runs inside the caller's transaction. Watch the brand-new
  path in particular: the node walk only checks nodes that already exist, so when nothing is there
  yet the workspace is the only thing left to ask.
- **A cascade is not covered by the node you named.** Move to Trash checks every removed descendant.
  Move checks saved child ranges in background transactions. A private space cannot move
  inside another folder. Ordinary children keep their write policies and take the new space.
  Replacement checks every descendant it hides. Access changes advance the clocks checked
  by each group. Folder protection and Move to Trash wait while a Move holds the workspace. Their walk reads
  only nodes no Move holds, so waiting is how it reaches every node. They do not poll: the Move's
  release wakes them. The Move to Trash fast check runs before that wait. The node doc keeps its old
  parent until the Move's physical cleanup, so that check does not use the node doc. It reads the
  item and its folder from their saved place, which already shows the new folder. So people added
  to the new folder are not refused.
  A rename in the same parent keeps the space. A change of parent uses the Move rules above.
- **Preparation grants no later access.** Every unpublished cohort transaction checks the active
  membership and its original lifetime, current run, purge state and access clocks. Final publication
  uses the same proof. Reserved sources and names reject competing content writes. Security writes
  may still revoke access. Stop or revoked access aborts unpublished work. A published group only
  finishes its already approved physical repair; it cannot add files or grant new access.
- **A paged Move proves access again.** `files_transfer.advance` loads the exact active membership
  lifetime once per transaction. Joined steps share that check. Stop and the deadline are still read
  on every step. `advance` waits for running path/scope repairs. The final root mutation checks
  the access-version pins and direct source/destination access. A leave and re-invite cannot
  revive the old run.
  Stop or lost access keeps completed roots and ends the remaining work.
- **Every refusal comes before the first write.** A Convex mutation that returns normally commits, so
  a `Result({ _nay })` after a write keeps that write and reports failure at the same time. Ask every
  question first. `create_upload_node` shows the shape: a filename may carry path segments, so it
  walks the folders between `parentId` and the file before it moves the old file to Trash or inserts the
  asset doc, because the create below it would otherwise refuse after both writes landed. When the
  failing step is an internal invariant rather than a question the caller can answer — Markdown that
  will not chunk, a Yjs doc that will not serialize — `throw should_never_happen(...)` instead, so the
  transaction rolls back. `restore_snapshot` (`files_nodes_content.ts`) and
  `save_file_pending_update_in_db` (`files_pending_updates.ts`) both do this; returning
  there left a file with no committed text, or content published and billed with the pending doc still
  showing unsaved changes.

For listings, use `access_control_db_filter_readable_file_nodes`. For **file content and exact
statistics**, the check lives inside the five readers that resolve a node and then answer from it:
`read_file_content_from_chunks`, `get_file_text_content_db_state_by_path`,
`db_resolve_committed_chunk_source`, `match_text_file_lines`, and
`match_plain_text_file_lines`. The stats reader returns no text, but exact line, word and byte counts
still reveal a file. Every bash command, AI tool and public API read route that answers with text or
stats reaches one of these readers, sometimes through a second function: `/api/v1/files/read` calls
`get_file_last_available_text_content_by_path`, which asks `get_file_text_content_db_state_by_path`. A
check in each of those callers would be a check waiting to be forgotten. Asset bytes are the one
exception, and they touch none of the five. `/api/v1/files/download-urls` signs an R2 URL through
`get_data_for_public_download_url` (`convex/r2.ts`), and that query asks
`access_control_db_filter_readable_file_nodes` about each node itself. Copy that shape for a new route
that answers with bytes. Keep `visibilityUserId` a required argument, so a later caller cannot forget
to pass it. Count the readers before you trust this list: a sixth one added later is a sixth door.

**The public link reader is separate on purpose.** `db_prepare_share_link_view` in
`convex/files_share_links.ts` reads a linked file's committed chunks and media assets for a visitor
with no account. It uses none of the five readers above, because there is no user to check. Its
authority is the link token plus the live checks in "Public file links" below. Both
`get_share_link_view` and the signer `create_share_link_download_urls` go through it. Do not call it
from a member-facing door, and do not add a member reader that skips the five.

**Plugin activities answer to the files they name.** `activities_feed_db_filter_visible` in `convex/activities_feed.ts`
is the one rule, used by `activities_feed.list_page`, `archive_activity` and `archive_all_activities`. One
unreadable target hides the whole activity, because the title usually carries the file's name. A
target whose current path differs from its stored activity path also hides the whole activity: the
stored path, title, target message, and error belong to the old location and cannot be made safe by
current access alone. Both dismiss mutations use the same rule as the feed. Dismissals live in
`activities_user_states`, one per viewer and Activity. A viewer can dismiss a visible finished
Activity without workspace write access. Another viewer's feed is unchanged. Bulk dismiss follows
bounded history pages and must never reach hidden Activities. See the [Activity spec](../activities/SKILL.md).

Clipboard Activity is private to the requester, even from other workspace owners. Current
membership is required. A folder guest can view and stop their own run, and dismiss it after it
finishes, without workspace-wide write permission. Their standard titles and summary counts do not name files.
The detail dialog shows the source and output paths recorded by the job. These private results
remain history after a move, rename, or loss of file access. Result reads require a live user and
active membership. New actions still check current file access; Replace also checks the exact
current destination and reviewed version. See
[Files transfer runs](../files-explorer-tree/references/transfer.md#stop-activity-and-cleanup).

Saved warnings and errors in private job history may keep names and paths the requester could read
when they were made. Later loss of file access does not make those old messages a bug. This applies
to Move, Copy, Rename, Trash, and every other file operation. See the
[Activity history rule](../activities/SKILL.md#historical-messages-and-live-data).
Live fields and new actions still need their own current access checks.

**Comments answer to their file channel.** `channels_db_get_access` checks the channel's saved file:
`content.write` starts a post, replies, or resolves; `content.read` lists or gets comments. Current
file shares apply to every read. General comments and resolve ignore the file's write policy.
New text anchors also require permission to change the file. A hidden anchor becomes public only
after its mark is saved. File editors read each marked root and check that it belongs to this file.
See the [Channels spec](../channels/SKILL.md).

## The raw checker

`access_control_db_has_permission(ctx, { organizationId, workspaceId, defaultWorkspaceId,
organizationOwnerUserId, resource, permission, userId?, allowPublic? })` is for callers that already
hold the organization doc. It does not fetch anything to validate scope, and it does not prove
membership.

Order, short-circuiting on the first pass:

Before this ordinary ACL order, service accounts use their own grants. Plugin management uses
the exact workspace/installation mode and live membership. Run-as consent uses the direct human
grant and its membership pin. These branches never fall through to ordinary role permissions.

1. owner
2. A private space checks its own membership. A plugin scope also requires its exact user
   grant. For example, without the plugin scope check both
   `member` and `viewer` hold `content.read` — so it would answer `true` for every member and a
   "private" channel would be readable by the whole workspace. Adding the resource kind without the
   branch is worse than adding nothing, because it looks like a check.
3. exact direct user grant
4. exact public grant, only when `allowPublic` is passed
5. role at the target workspace — skipped for an `organization`-scoped permission unless that
   workspace *is* the default one
6. role from the default workspace — an `organization`-scoped permission binds outright; a
   `workspace`-scoped one only if the user is an active member of the target workspace

Use `access_control_create_file_checker` for Files. It reads General access on an open item.
In a private space the owner has Manage. Otherwise check the exact space member and, for
a person, their current workspace lifetime. No role or General grant opens a private space.


## Effective permissions

`access_control_db_resolve_effective_permissions` returns the whole set (or `"all"` for the owner).
Use it when one handler needs several answers, such as comparing what a caller may hand out.

This reads roles only. Use the actual space permission when checking a change to the member list.

## Conventions

- Rate limit first, permission second, in new handlers. A denied call still costs a token, so
  permission probing is not free. Two sets of exceptions exist, both deliberate:
  the internal `ai_chat.thread_run_begin`, which charges only for request messages it has not
  saved yet, so its cost depends on a prior read; and the older
  `organizations.ts` handlers (`remove_user_from_organization`, `edit_organization`,
  `edit_workspace`, `delete_workspace`, `delete_organization`), which resolve authorization first.
  Match the local order when editing those; do not reorder them for tidiness.
- Charge the bucket once per operation. An action whose inner mutation already takes a token must not
  take one too, or the user's real budget halves. `files_pending_updates.save_file_pending_update` and
  `persist_file_pending_update_rebased_state` are the two that would.
- Role mutations use the `roles_write` bucket; `transfer_organization_ownership` stays on
  `organizations_write`.
- Return `Result({ _nay: { message: "Permission denied" } })` for a resolved user who lacks access.
- Frontend gates are convenience. The backend write is the authority.
- Discarding the caller's exact existing pending draft is a deliberate write exception. It gives
  nobody access, so content and structural discard remain available after `content.write` is taken
  away. General pending upserts and every accept/save path still require current write access.
- A draft move into a folder the user can no longer read never shows that folder in the user's
  paths. See `destinationAccessNodeIds` under "Pending Overlay" in
  `../files-agent-pending-updates/SKILL.md`.
- Nobody may hand out more than they hold. `create_role`, `update_role`, `delete_role`,
  `set_user_role` and `invite_user_to_organization_workspace` all compare the target role's
  permissions against the caller's own set. Without this an admin mints a custom role above itself.
  The rule forbids **escalation, not destruction**. Revoking takes no ceiling: it hands out nothing,
  and it can only return the target to their organization role, so it never reaches past the
  caller's own level and never drops anyone below the floor every member stands on. Nor do
  `set_user_role` demoting someone out of a strong role, or
  `organizations.remove_user_from_organization`, which has no ceiling at all — an admin can strip a
  billing-only role from its holder even though `delete_role` refuses to delete that role. Not a
  contradiction: `delete_role`'s ceiling protects the role **definition**, which nobody can restore
  once it is gone, while a demotion or removal is undone by the owner in a click. Do not read the
  `delete_role` refusal as "this authority cannot be taken away".
  Check the relevant plugin management lists when giving a role. No role admits a person
  to a private space.
  Only `set_user_role` reads its ceiling at the target workspace, which the caller need not belong to;
  the other four read it at the default workspace. Note the ceiling is the caller's organization-wide
  role's *full* permission list, so at a workspace they do not belong to it can be slightly wider than
  what they could exercise there — bounded by the role they hold, and not exploitable, so do not
  "fix" it.
- One action does not always map to one permission. `edit_workspace` accepts `workspace.update` **or**
  `organization.update`, and the frontend mirrors the same pair. Only custom roles make the disjunction
  matter, because every system role that has one has the other.
- `organization.members.manage` and `workspace.members.manage` are not the same capability at two
  scopes. The organization one gates invite, remove and role changes. The workspace one gates only
  role changes inside one workspace — its holder cannot invite or remove anyone. The catalog label
  says so; the key does not.
- Human Messages channels use `channels_db_get_access` in `convex/channels.ts`. Public channels use
  workspace read/write access. Private and direct channels also pin each participant to their current
  workspace membership doc id. The owner can read both, but can post in a direct channel only as a
  participant. File channels check the live file ACL; their comments ignore the file write policy.
- `workspace.channels.manage` lets a holder rename, archive, and moderate public channels. It is in
  the admin role. It gives no extra private, direct, or file access. Role and invite ceilings compare
  the full list, so an admin-like custom role also needs this permission before it can grant admin.
- Chat threads are private to their creator. Every read and change also needs a current active
  membership (`permission: null` in `ai_chat.ts`), not workspace `content.read`: a
  guest can chat, and each file door checks the node. Team owners, admins, and writers have no
  override. Lists and branch title numbering use a creator-filtered index. Direct reads return
  null for another creator's thread. Mark-read changes only the creator's private read cursor.
  A viewer can manage its own chats; file writes still need their separate file permissions.

## Known gaps

These are real and confirmed against the code. None is an oversight to patch quietly: each needs a
product decision, so record the answer here before changing the behaviour. An entry that starts with
**Decided** already has its answer. Do not report it again as a finding.

- **Fixed: the public API serves a grant-only person.** The file scopes (`files:list`, `files:read`,
  `files:write`, `files:download`) no longer map to a workspace permission in
  `REQUIRED_APP_PERMISSION_BY_SCOPE`. Every file read and write checks the node for the person, so a
  guest's key uses the grants the UI honours. A person's write checks the target, or the deepest
  folder that exists on the way.
- A change of owner changes who has automatic Manage. The outgoing owner needs a current
  private space membership for continued access to that space.
- **Decided: moving a restricted folder to Trash stays at `content.write`.** A `write` grantee can move
  the restricted folder itself to Trash, not only what is inside it, and that is intentional. They could
  already move every child to Trash one by one — `archive_nodes` checks `content.write` per node on purpose
  — so refusing them the folder would mean "you may empty the room but not close the door". Moving to Trash
  discloses nothing and changes nobody's read set. Leaving a restricted scope is the separate
  question, and `content.permissions.manage` guards that in Move and `unarchive_nodes`.
  The separate Trash view lists recoverable entries through `list_trash_entries` and offers
  Restore. Normal tree and shared-item lists show live items only. A readable Trash item still
  opens as a preview. Its access follows its folder; see
  [Trash and Restore](../files-read-only/SKILL.md#trash-and-restore).
- **Decided: Delete permanently needs `content.permissions.manage`.** Moving to Trash can be undone, so it
  stays at `content.write`. A permanent delete cannot, so it needs manage: on the workspace for the
  open part, or on the restricted folder the item sits in (or is). OpenViking asks for manage too.
  The job checks it again for each node, and keeps a node the person can no longer manage. A guest
  with an explicit Can manage share passes this node check. Guests have no Trash list or its menu
  actions, even for shared items. See `../data-deletion/SKILL.md`.
- **Removing a member drains direct grants in bounded passes.** `remove_user_from_organization`
  deletes the first indexed batch and writes `pendingOrganizationRemoval: true` while making the
  member's memberships inactive when more grants remain. A scheduled continuation drains the rest
  before deleting only those marked memberships. A repeated self-leave reads this marker before its
  active-membership guard and restarts the continuation. Invite does the same but refuses while the
  marker remains, so a lost job or quick re-invite cannot restore grants that have not been deleted yet.
  The other member cleanup stays in the first mutation and is bounded by existing tenant and token caps.
- **A batch download re-checks the bearer, not every file.** `/api/v1/files/download-urls` reads each
  node through `get_data_for_public_download_url`, which filters per node, then materializes, then
  re-resolves the principal before signing. The re-resolve is a workspace question, and only the nodes
  that were materialized are read again. A per-file grant revoked during a slow materialization is
  therefore still signed for the other files in the same batch.
- **A plugin file-view token is not restricted to its displayed file.** It uses its original
  pair's applied file consent and accepted read capability. The saved file-view node ID does not
  itself limit other reads. The 2026-08-02 browser result predates personal consent and does not
  prove the current access rule.
- **`github_mounts` never checks that a mounted repo is public.** `github_fetch_repo_head` parses only
  `default_branch` and never `private`/`visibility`, while `github_headers` attaches
  `GITHUB_TOKEN_IMPORT` to every request including codeload. Mount content lands in the reserved
  `GLOBAL`/`GITHUB` scope, which every user with the bash tool reads at `/.mounts/<name>` with no
  per-user check, so the only thing keeping private source out of a world-readable scope is how that
  token happens to be scoped. `upsert_mount` is an internal mutation reached by `convex run`, so no
  user can trigger it and this is not a user-reachable hole. Whether to refuse a `private` repo
  outright is undecided.
- **Search checks the space first.** Name and content searches use one stream per readable space.
  A locked top-level space can appear by name in General. Its contents stay in its own stream.
- **Closed 2026-11-20: the agent's `meta search` with `prefix` or `range` gave a guest the same
  signal.** Bash `meta search` (`server/bash-meta-command.ts`) did not pass `requireRoot`, so a
  guest's agent read the open area by value and dropped the rows. With 280 hidden matches and a page
  of 1, the answer was no rows and a next page (probe of 2026-11-20). It now passes `requireRoot`
  for `prefix` and `range`, like the search box, and a guest gets "Permission denied" (see "Guest
  search limits").

# Endpoints

## Roles

- `list_roles({ organizationId })` — any member with an active membership on the **default**
  workspace; `[]` when not one. `assignmentCount` counts assignment **docs, not people** — UI copy has
  to say "assignments". It saturates at `MAX_ROLE_ASSIGNMENT_COUNT`, includes holders in retention, and
  counts a workspace role separately, so it can exceed the number of people who actually
  have to be moved before a delete.
- `create_role`, `update_role`, `delete_role` — need `organization.roles.manage`. `delete_role` refuses
  while any holder with an active membership still has the role, and refuses above the assignment cap
  rather than deleting a partial page. An assignment whose holder has no active membership **at that
  assignment's own workspace** is the exception, and is demoted instead: default-workspace rows drop to
  `viewer`, workspace role rows are deleted. That demotion is a role hand-out like any other, so it
  takes the same ceiling — the delete is refused when the caller cannot hand out what `viewer` grants,
  which is reachable because a role without Edit or Manage may leave out `content.read`. Full reasoning
  lives in the code comment above the demotion.

## Assignment

- `set_user_role({ organizationId, workspaceId, userId, role })` — needs
  `organization.members.manage`, or `workspace.members.manage` **plus** the caller's own active
  membership at that workspace and a workspace that is not the default one. Three refusals fire before
  that disjunction, and each is a state the UI has to render: the caller needs an active membership on
  the **default** workspace whatever their permissions; the target may never be the owner; and the
  target needs an active membership at the workspace being changed. `role: null` revokes a
  workspace role; at the default workspace it is refused, because every member needs an
  organization role and weakening it says the same thing readably. No single handler *checks* that
  invariant; the write paths below establish, preserve and repair it between them.
- `organization.roles.manage` reaches member authority indirectly: editing a role's permissions
  changes what everyone holding it can do, without `organization.members.manage`. The ceiling still
  caps it at the editor's own level, so it is not an escalation, but it is a wider capability than
  the label suggests.
- `transfer_organization_ownership({ organizationId, newOwnerUserId })` — only the current owner;
  never the default `personal` organization; the new owner must be an active member of the default
  workspace and have an `extra_organizations` quota slot. It patches `ownerUserId`, moves one quota
  unit, deletes **all** of the new owner's assignments in that organization, and gives the old owner
  `member`. It also gives the new owner a membership in every workspace they were not in, through
  `access_control_db_ensure_owner_memberships`. The owner must be a member of every workspace (see
  `../organizations-tenancy/SKILL.md#owner-is-a-member-of-every-workspace`).

## Display and gating queries

- `get_current_user_role`, `get_organization_workspace_user_role` — return `null` or
  `{ kind: "owner" }` / `{ kind: "system", role }` / `{ kind: "custom", roleId, name }`. Both load the
  organization and answer `owner` before reading assignments, or the owner renders as "Member".
- `get_current_user_organization_permission`, `get_current_user_workspace_permission` — booleans for
  UI gating. Use the workspace one for content gating; the organization one always resolves at the
  default workspace.
- `organizations.list` also returns `workspaceIdsPermissionsDict`, so the tenant switcher can gate
  every row without one query per row.
- `users_anagraphics.get_anagraphic` is not permission-gated — any signed-in caller resolves any `users` id to a
  display name and avatar, because those render next to file edits, snapshots and notifications where
  the caller often shares no tenant with the person named. It carries **one** rule: `email` comes back
  only when you ask for yourself, and is `""` for everyone else. That is not cosmetic. The argument is
  a bare `users` id, and ids are handed out in bulk by presence rosters, so without it anyone who
  could call at all could walk a roster into an address book. `""` is the value anonymous users
  already carry, so every reader already has a no-email branch — do not "fix" one by widening the
  query. Same-workspace callers use `users_anagraphics.get_workspace_member_anagraphic`, which
  proves both people are active members of that workspace before it returns the address. The Users
  page is the current caller.

## Locked, not hidden (decided 2026-10-17)

Files work like a file system. Everyone who can open a folder sees all of its items. An item they
cannot open is a **locked row**: name, type, size and created/updated dates only. Opening it answers
403 / "Permission denied". Inside a locked folder every path answers the same 403, whether it exists
or not. Recursive reads (`ls -R`, `find`, `tree`, API `recursive: true`) stop at locked folders and
say "Permission denied". Each request uses one subject: a user, a service account, or a personal
plugin pair. Plugins use their pair's applied consent. All checks use index lookups.

**Why hiding was removed. Do not bring it back.**

- A full page under hiding needs rows per reader: the list can only skip what the reader cannot see if
  an index already holds "what this reader can see". That multiplies by files × readers, and every
  share change rewrites it. Reading a page and dropping rows instead gives short or empty pages and
  cursors that show where hidden rows are.
- With locked rows, a folder list reads one index range for everyone. A recursive read only has to
  check the restricted folders on its way, not every row.

**What other systems do.**

- Windows: with "bypass traverse checking" (on by default) you can open a path below a folder you
  cannot list. A folder list shows all names; "access-based enumeration" (hiding) is an opt-in server
  feature that Microsoft documents as costly for large folders.
- POSIX / GNU: `ls` on a folder shows every name; opening an item you cannot read fails with
  `EACCES` ("Permission denied"); `find` prints `find: '<path>': Permission denied` and goes on. Samba
  has `hide unreadable`, off by default.
- Linux Landlock: a sandboxed process gets a set of allowed folders on top of its user's rights.
  Personal plugin consent here also names allowed files and folders. Human access changes reach
  applied consent through the worker (see "Personal plugin file grants").
- Do not add a hide switch (access-based enumeration) to Files. It brings back every problem above.

**The leak rule.** A locked row is visible; its content, custom fields and members are not. Any output
that changes with a locked row's custom field or content leaks it, including which rows show, page
size, empty pages, cursors and reactive reruns.

**Locked or missing.** The path and id lookups still answer `null` for both, so a caller that does
not ask fails closed. After a `null`, a surface that must say "Permission denied" asks
`files_db_get_path_access` (`server/files.ts`; internal query `get_path_access` in `convex/files_nodes.ts`, page
query `get_path_access_for_membership`) or, by id, `files_tree.get_file_node_access_for_membership`.
`locked` means the item exists and the subject cannot open it, or the path is below a folder they
cannot open (a missing name there is locked too). `missing` means nothing is there and the nearest
folder is readable. The path helper sends the node only when its parent is readable.

**The search rule.** A private root name can match in General as a locked row.
Read file names and text by space. Only search content when the caller can read the space.
See the Files Explorer skill for search limits and continuation rules. Public field queries
never return a locked item.

The same rule holds for every caller: a list ordered or filtered by a custom field (the folder
table's field sort and filter, and `files/query` in both modes) leaves out a row the caller cannot
open. Its place in the value order, or its match, would tell the value. A row that loses access
during a `files/query` page is left out the same way: before the answer, the route checks the start
folder and every item again, one query per batch of 10 items. A custom field sorts and filters
files only, for every reader: the field-mode table lists the folders by name, locked ones too, in
their own list (see "A custom field is never read for a locked row" below).

The folder mode only reads again when background work tags docs of its own field range (the
"range view" in "Field queries"). Two accepted residuals come with it. Both are the same class as
the content search exception: the page shape can show that some file the caller cannot open is
changing, never which one, and no row is lost or repeated.

- **Move.** A Move tags many files, so the range view does not check each one. A stale doc of a
  file the caller cannot open can cause one extra round. The row itself stays hidden.
- **Locked save.** While the index run of a file the caller cannot open runs, the range view stays
  idle, so the round reads only the normal docs. The run has moved that file's doc out of them, so a
  short page can hold one more readable row than it would without the save. Before this release,
  every save anywhere in the workspace changed the view of every page, so a caller could already
  tell that someone saved something.

Its search mode reads by restricted area. A `prefix` or `range` search reads the whole open area
by value, so the route allows it only for a caller who can open the workspace root. That check runs
inside the saved query, in the same transaction as the read (`requireRoot`). It asks about the
workspace root, also when the search starts in a folder. A guest's key, a
service-bound key without root access, and a plugin without Whole workspace consent get 403
`Permission denied: /`.

**Guest search limits.** A guest cannot search General. These guards apply to a direct root query.

- Custom fields (`files_nodes.search_saved_metadata`): all four operations (`eq`, `exists`,
  `prefix`, `range`). The start query (`get_search_saved_metadata_start`) answers a problem row.
  The read checks again in its own transaction: the walk's start refuses a locked root for `eq`
  and `exists`, and `requireRoot` does for `prefix` and `range`.
- A name query without a folder asks for General. The UI and file picker use separate queries
  for the guest’s spaces and skip General.

Reason: a search from a root the caller cannot open reads rows of files they cannot see and drops
them. The page size and the cursor then leak hidden names and values (an empty page that still
says "more"). A page of 1 row made this exact: a guest could learn that a name word or a field
value exists, and find a hidden number by trying ranges.

A guest still searches names and `eq` / `exists` custom fields inside a folder shared with them
(`file.path:/folder/**`, or the open folder of a picker). `prefix` and `range` take no folder, so a
guest cannot run them. A path, a node id, contents and public links are unchanged.

The agent's Bash `meta search` allows `prefix` and `range` only at a workspace root.
Folders and mounted sources, including their roots, support `eq` and `exists`.
It passes `requireRoot` there, so a guest gets "Permission denied" and a hint to use
`eq` or `exists` with `--path <a folder shared with you>`. `eq` and
`exists` walk the folder, so they work inside a shared folder and answer "Permission denied" at
the root, with a hint to pass `--path`. Test: "a guest's meta search with prefix or range is
refused" in `server/bash.files.test.ts`.

**Guests.** A guest is an active member without General Read. My spaces shows their
private spaces. They can open those spaces and use their Trash. A name or content search
across spaces skips General for a guest. Directly asking the saved query to search General
still returns the guest problem. The agent checks saved and draft hits in the same spaces.
See `server/bash.spaces.test.ts` and `convex/files_nodes.search_box.test.ts`.
Their agent's `meta search` refuses `prefix` and `range` everywhere,
and `eq` and `exists` at the root. Their
agent can `cp` and `mv`: each item checks read on its source and write on its destination. Chat, the agent's file tools
and the public API file routes need only the active membership; each file door checks the node.
Plugins stay closed to guests: MCP tools, volume mounts (`list_bash_volume_mounts`,
`files_db_authorize_volume_read`), `/.plugins` source mounts (`list_bash_source_mounts`), plugin
skills in chat, plugin pages, plugin data and backend invoke still need workspace read or write.
`/.mounts/t3-chat` stays open.

Sources:

- NTFS rights: https://learn.microsoft.com/en-us/windows/win32/fileio/file-access-rights-constants
- Folder rights, traverse, list: https://learn.microsoft.com/en-us/previous-versions/windows/it-pro/windows-server-2003/cc787794(v=ws.10)
- File security: https://learn.microsoft.com/en-us/windows/win32/fileio/file-security-and-access-rights
- Bypass traverse checking: https://learn.microsoft.com/en-us/previous-versions/windows/it-pro/windows-10/security/threat-protection/security-policy-settings/bypass-traverse-checking
- Raymond Chen on bypass traverse: https://devblogs.microsoft.com/oldnewthing/20200113-00/?p=103322
- ABE concepts and cost: https://learn.microsoft.com/en-us/archive/blogs/askds/access-based-enumeration-abe-concepts-part-1-of-2 ,
  https://learn.microsoft.com/en-us/previous-versions/windows/it-pro/windows-server-2003/cc784710(v=ws.10) ,
  https://support.microsoft.com/kb/2732618
- Samba `hide unreadable`: https://www.samba.org/samba/docs/current/man-html/smb.conf.5.html
- POSIX / GNU: https://www.gnu.org/software/coreutils/manual/html_node/Mode-Structure.html ,
  https://man7.org/linux/man-pages/man7/path_resolution.7.html ,
  https://pubs.opengroup.org/onlinepubs/9799919799/functions/open.html ,
  https://man7.org/linux/man-pages/man1/ls.1.html , https://man7.org/linux/man-pages/man1/find.1.html
- Linux Landlock: https://docs.kernel.org/userspace-api/landlock.html
- Google Drive limited access: https://developers.google.com/workspace/drive/api/guides/limited-expansive-access

## Files tree reads

The sidebar loads the tree one open folder at a time through the `files_nodes` queries below. All of
them resolve the reader with `files_nodes_db_get_tree_reader`. A node the caller cannot
`content.read` shows only as a locked row (see below). `files_share_links.list_workspace_links` resolves its reader with the same helper.

- `files_nodes_db_get_tree_reader` requires a live `users` doc before reading membership. Missing auth or a
  missing user throws `Unauthenticated`. An anonymous user with `deletedAt` does too, even when
  the supplied membership is inactive. The helper keeps the caller's auth kind.
  It returns `null` for an inactive or foreign membership and for every refusal
  except "Permission denied". "Permission denied" means the member has no workspace-wide read, so the
  queries continue in grant-only mode and show only what was shared with them.
- `list_tree_children` pages one kind of child of one folder, with the same open stream and
  restricted twin as `list_tree_children_sorted` below. A missing or foreign parent, or one the
  caller cannot open, gets the same empty, done page as any other refusal. That page only means
  "cannot open": a locked folder still shows as a locked row in its parent. A grant-only member gets
  nothing for the root: their root rows come from `list_tree_shared_roots`. The public `files/list` route answers
  instead: a missing or trashed folder gets 404 `Folder not found: <path>`, and a locked folder gets
  403 `Permission denied: <path>` (see the public-api skill). A member who can read only
  `/Clients/Acme` gets that 403 for `/Clients`.
- `get_tree_ancestors` takes a raw id string, so a bad `?nodeId=` returns `null` instead of an argument
  error. It returns ancestors of a readable node. A guest without General access can
  enter a shared space through `list_my_spaces`.
- `list_tree_children_sorted` (the sorted Files table) uses the same folder gate, and a grant-only
  member gets nothing for the root. It reads saved rows only (see the `files-explorer-tree` skill,
  "Saved-only lists"). Each stream is one kind and either the open or the restricted children:
  - Every row a stream reads is returned, open or locked. No row is filtered after paging, so a page
    is full. A row the caller cannot `content.read` comes back as a locked row: `locked: true` and
    only its name, path, parent, kind, type, size and dates (`files_tree_locked_row_fields`). No
    metadata, updater or members. An open row has `locked: false`. `files_tree_db_get_list_rows`
    builds both, for `list_tree_children` and `list_tree_children_sorted`.
  - The open stream reads rows with `isRestrictedScopeRoot: false`. Inside a private
    space they have the same audience as their folder.
  - The restricted twin reads the rows with `isRestrictedScopeRoot: true`, for every reader, and
    checks each row. The tree queries always check as a person, never as a plugin.
  - Every returned row must match its stream: the reader's organization and workspace, right
    parent, active, and both `isRestrictedScopeRoot` and `restrictedScopeNodeId === _id` equal to
    the stream's `restricted`.
    A mismatch throws `should_never_happen`, because a stale flag would put a row in the wrong stream.
  - Name, size, dates and extension show on a locked row, so built-in sorts and filters read the
    twin like the open stream.
  - A custom field is never read for a locked row. A custom field sorts and filters files only,
    the same for every reader, owner included. A file is never its own restricted root, so the
    field-mode file page reads one open field range, and every live file in it is readable by
    anybody who can read the folder. Folders in field mode are read by name, open and twin, so a
    locked folder shows as a locked row. A folder or twin stream asked with a custom field answers
    "Invalid table filter or page limit.". In the open stream a custom-field page leaves out a row
    that comes back locked (job lag), so its value never places it.
  - Every access refusal of `list_tree_children` and `list_tree_children_sorted` (no reader, no
    workspace read at the root, a folder the reader cannot open, a missing folder) gives one
    answer: a page without a cursor answers an empty, done page with `refused: true`; a page with
    a cursor throws InvalidCursor (`listed_folder_refused`). The backend keeps a page's end only
    when the query reads the index, so the client then drops its later pages, clears the rows it
    shows, and starts again from one first page (`useFilesPaginatedQuery`). Locked, other-workspace
    and missing folders still look the same.
- A folder that the caller can read but that is in Trash gets empty pages, not a refusal, so the
  table shows no error there.
- `isRestrictedScopeRoot` on `files_nodes` is a stored copy of `restrictedScopeNodeId === _id`, and
  committed metadata field docs carry the same flag. Create a private space at the top level.
  Move publishes ordinary descendants with the space of the destination. Check the tenant,
  parent and current placement before returning a row.
- **Metadata suggestions are owner-only (decided 2026-12-13).** `list_search_fields`,
  `get_search_field`, `list_search_values` and `list_folder_fields` read the metadata catalog, which
  counts saved keys and values without access data. Only the organization owner can
  open every file. Everyone else, admins included, gets the
  same empty answer whatever the workspace holds, and types field names by hand. A grant change
  writes no catalog row. See the `file-metadata` skill, "Suggestions".
- `files_metadata.list_node_fields` and `get_field_values` check the node on every call: they load
  the saved node, check tenant and active state, then `access_control_db_authorize_membership(...,
  { fileNode })` with `content.read`. A private target or a refusal returns null, including after a
  grant is revoked. A prior shared row never grants access. They read committed docs only; a doc of
  another node or tenant throws instead of becoming a key name or a value. These queries keep
  whole-query byte and call budgets, and throw when no field can finish. They do not scan hidden
  child partitions to decide a catalog cap. Columns are personal browser preferences; choosing a
  key does not publish its name as shared folder settings.
- `files_folder_sorts.get_folder_sort` returns null unless the caller can `content.read` the folder
  (or the workspace, at the root). A grant-only member at the root gets Name, A to Z with
  `canSave: false`, not the saved root sort: a saved metadata sort would name a key they may not see. `canSave` and `set_folder_sort` need what a metadata write needs:
  `content.write` on the folder and a folder whose write policy lets the user write. At the root only
  the workspace permission applies. The saved sort is shared by every member; a reader's own sort is
  never stored.
- No query returns `files_updated_by_docs` (updater sort docs) yet. Their name keys can lag behind a
  name change until `drain_user_name` reaches them; that delay is accepted, because cells read the
  live name.
- `get_folder_readme` uses the same folder gate as `list_tree_children`. Known limit: it reads at most
  50 active files per case variant of the prefix `rea`, so a folder with 50+ names like `reaction-*.md`
  before `README.md` shows no README in the Files table.
- Every folder row shows a chevron, even an empty one. A chevron only on folders with children would
  tell a reader that a folder holds files they cannot see. A child they cannot open shows as a
  locked row instead (see `list_tree_children` above).

## File sharing

### Spaces

The Files app uses one tree. General has a null `restrictedScopeNodeId`. Each private space is a
top-level folder that names itself in this field. Create it with `create_folder_node` and
`privateSpace: true`. It can be renamed but cannot move below a folder. Moving an ordinary folder
changes its live contents at publication. Older Trash items follow in the Move repair job and keep
their old readers until updated. Restore checks the current parent.

`files_space_members` grants read, write or manage on a whole space. The organization owner can
always manage. Check the person's active workspace lifetime on every use. The Share window
applies to the entire space, even when opened from a file. Managers use `list_space_members`
and `set_space_member`. Leave removes the caller's row. Keep a live manager on the list unless
the owner is leaving. The owner keeps access even after leaving the list. When a manager
leaves, check the owner's own row or the other manager named by the caller in the same write.
Use the loaded member list to find that person. Never scan past members in the write.

The person page shows the spaces the viewer can manage and the person's level in each.
New space from this creates a private root and moves the item into it. Access and public links
change when the Move publishes. Wait for the run to confirm that it moved the item before
offering the new member list. An access change during staging can pause the Move.
A public link gives View on one file. List links only for
readable scopes the caller manages. Never send tokens in this list.

`list_my_spaces` reads the current lifetime's member index. The owner reads the workspace's
private roots directly. Update the totals alongside membership and root changes. Start a new
lifetime at zero. Include archived roots for Trash. General counts only with workspace Read.
Names and text use one query per space and stream. The name index uses the parent's space
(`nameSpaceId`), so the root stays visible in General even when locked. Content uses the
file's own space. Check access again on every page. See the Files Explorer skill for search
rounds, text limits and the exact filename index.

### The walk

A recursive saved list merges rows in General with private roots in path order.
Read a private space only after checking its root. A locked root can produce one locked row
and a permission error. Never read its children. Inside a space there is no second boundary.
On each page check the starting folder and any saved space in the cursor again. A lost
membership, rename or Move can invalidate the cursor. Keep Move read views separate.
See `server/files-tree-walk.ts`, `server/files-saved-list.ts` and `convex/files_nodes.ts`.

A plugin still needs a current choice and the person's own access. A choice of a
subfolder narrows the plugin only. It never gives a person a separate share.


## Public file links

"Anyone with the link can view" publishes one saved file to people with no account. The code:
`convex/files_share_links.ts` (public view, signer, `list_workspace_links`, `set_node_share_link`,
the live file check), `server/files-share-links.ts` (scope and workspace checks, shared with the
public flag), `convex/files_share_links_db.ts` (lifecycle delete helpers), `get_node_share_state` in
`convex/files_sharing.ts`, and `shared/files-share-rich-text.ts` (safe
content). The share page is `/share/<token>`; the auth skill describes its public boundary.

### The link doc and its token

- A link is one `files_share_links` doc. A file has at most one. The doc holds a random `token`:
  32 random bytes as lowercase hex, from `crypto_random_hex`.
- The token is the only authority. A file id is not a secret and opens nothing. Ids appear in
  URLs, embeds, tree rows, API answers, and logs, and former members keep them.
- The public doors find the doc by exact token on `by_token`. They never take a node id. A token
  that is not 64 lowercase hex characters makes the view return null and the signer return
  `Not found`. Both stop before any read.
- Turning the link off deletes the doc. Turning it on again makes a new token, so an old link never
  works again. Turning it on while a link exists keeps the first token.
- The token is stored as plain text, so a manager can copy the link again. Never log it. The
  signer's rate limit key is the doc `_id`, never the token.
- A link grants public View of one file. It creates no space membership.
- The doc also stores `restrictedScopeNodeId`, the file's stored scope when the link was turned on.
  `by_organization_workspace_scope` finds every link of one area. The field never leaves the server.
- `createdBy` and `createdAt` are display data. The link does not depend on the creator's
  membership, role, or account.
- A workspace has at most 500 links (`files_share_links_MAX_PER_WORKSPACE`). This is a code bound
  on query and cleanup cost, not a quota.

### Turning it on and off

`files_share_links.set_node_share_link({ membershipId, nodeId, enabled })` returns a Result.

- It charges `files_sharing_write` first.
- Both On and Off need an active membership and `content.permissions.manage` on the file's
  current space. Use the published placement while a Move is being cleaned up.
- On also needs all of these:
  - a signed-in user, not an anonymous one ("Sign in to create a public link"). So an anonymous
    upgrade never has to find and secure links;
  - `content.read` on the stored scope. Nobody publishes what they cannot read;
  - every check in `db_check_live_file` (`files_share_links.ts`): the node is a file, not a folder, and is
    not in Trash; the organization and workspace are live (see check 4 below); the scope node is
    live (`files_share_links_db_check_scope`, below); a finished asset; and a supported text shape;
  - fewer than 500 links in the workspace;
  - no Move mark on the file itself (`moveCohortId`), else `move_busy`. A file the Move has not
    reached yet can get a link: Move link staging reads every held file's link after all captures,
    so the switch still ends it. This check reads no folder above the file.
- `files_share_links_db_check_scope` (`server/files-share-links.ts`) reads the stored scope node, one doc. `dead`
  means the node is gone, in another tenant, or no longer its own restricted root, and On refuses
  with "Wait until the access change of a folder above finishes". A null scope is always fine.
- Off needs only the manage permission. It skips On's file checks, so a manager can turn a link off
  while a job runs. A missing link is a success. Both refuse a file in Trash with `in_trash`, like
  every sharing change; moving the file to Trash already deleted its link.
- Agents, bash tools, API keys, and `/api/v1` never reach this mutation.
- `get_node_share_state` returns `link: { token, createdBy, createdAt } | null`. Only a caller with
  `content.permissions.manage` on the stored scope gets the link. Every other reader gets
  `link: null`.

### What the public view checks on every read

`files_share_links.get_share_link_view({ token })` never reads `ctx.auth`. Every refusal answers
`null`, so a wrong token, a turned-off link, a trashed file, and a deleted workspace look the
same. **A link checks only the file's stored state and its scope node, with a fixed number of exact
reads and no folder walk. It ends when a job writes the file, or at once for its whole area when its
scope node changes.** So every read checks:

1. The doc exists. Its node exists, is a file of the doc's organization and workspace, and is not
   trashed.
2. The file's stored `restrictedScopeNodeId` equals the doc's.
3. `files_share_links_db_check_scope` answers `ok`: the scope is null, or the scope node is a live restricted root of
   the same tenant.
4. The organization and workspace exist, the workspace has no `pluginDataPurgeStartedAt`, and
   `data_deletion_requests` has no doc for the organization and no doc for this workspace. Both
   are exact lookups: a deletion of another workspace in the organization does not hide the file.
5. The file's asset belongs to the same tenant, has an `r2Key`, and has no
   `unfinalizedExpiresAt`. The stored text shape matches the content type. A stored blob with an
   editable text type and `textKind: null` cannot be shared.
6. The whole view stays inside a read budget (1,500 calls, 16,000 docs, 8 MiB) and returns at most
   1,000,000 bytes. Past a budget the view refuses, or the rest of the embeds show as unavailable.

Trash ends each file's link when it stamps that file. A published Move switches placement
and link visibility together. An image URL signed earlier lasts up to 15 minutes.

The query is reactive. A change to the doc, the file, its scope node, an embed, or an embed's public
root runs it again, and an open page clears when the answer turns `null`.

### What the visitor sees

The view returns only the file name, `textKind`, `contentType`, size, the content, at most 50 embed
descriptors, and an opaque `revision`. The revision is a SHA-256 hash, so it shows no ids. The
content is one of:

- `{ kind: "rich_text", json }`: JSON for a small fixed schema. The browser never gets HTML or
  Markdown.
- `{ kind: "plain_text", text, formattingFallback }`: text only. A rich file with too much
  formatting falls back to its visible text, with `formattingFallback: true` and no embeds.
- `{ kind: "binary" }`: no bytes. The page asks the signer below.

Rules for that content:

- The view reads only committed chunks. It never reads a pending draft, a branch, or the live Yjs
  head. So visitors see saved changes, usually a few seconds behind live edits.
- The server removes comment marks. It replaces visible `bonobo-file://` references with
  `[file reference]` and literal `data-lb-thread-id` text with `[comment reference]`.
- The view never returns the path, parent or folder ids or names, organization or workspace ids or
  names, people, metadata docs, version history, comments, presence, or pending changes.
- Frontmatter and body text are shown. The author chose them. The server does not try to find ids
  or secrets typed as ordinary text.
- Editable text is never downloaded. The visitor sees only the safe content.

### Signed URLs

`create_share_link_download_urls({ token, revision, targets })` is a public action. A target is
`{ kind: "file" }` (the shared file) or `{ kind: "embed", index }` (one embed of the page). The
visitor never sends a node id, an asset id, or a file name.

- It takes 1 to 50 unique targets. An embed index is an integer from 0 to 49.
- It charges the `files_share_link_download` bucket (200 per minute) once per target, before the
  costly preparation. The key is the link doc id, so all visitors of one link share it.
- Then `prepare_share_link_download` prepares the whole view again, with every check above. A
  revision that differs from the page's answers `stale` with no URLs. A rate-limited call answers
  `_nay` with `retryAfterMs`. Every other refusal answers the same `Not found`.
- A text file's bytes are never signed. Other files download their original bytes through
  `files_get_signed_download_serving`, as attachments unless they are inline-safe media.
- Embeds are signed under a neutral name such as `image.png`, because the media file's own name
  can be private.
- Signed URLs work for 15 minutes. Turning the link off, or any lifecycle event below, stops new
  URLs at once. A URL that was already issued keeps working until it expires, for up to 15
  minutes after the link ends. The same is true when an embed stops being available.
- The R2 key in a signed URL shows the organization, workspace, and asset ids, the R2 endpoint,
  and the signing access key ID. These are not secrets and give no access alone. The secret access
  key never leaves the server.

### Images and videos in a shared document

An embed E inside the shared document D shows only when all of these hold. Otherwise the page
shows a gray box, and the descriptor is `{ index, available: false }`, which tells nothing about E.

1. E is a real image or video source in D's committed content. One server preparation builds the
   media map. Text, code, frontmatter, and ordinary links never become embeds.
2. E is a saved file in D's organization and workspace. `bonobo-file://<id>` is normalized as a
   `files_nodes` id. `bonobo-file://private/<id>` shows only through the saved file it was
   published as (`files_pending_nodes_db_resolve_read_target` answers `kind: "saved"`), never
   through a draft.
3. E's content type is an inline-safe image or video type (`files_is_inline_media_content_type`),
   and it matches the node: an image node needs an image file, a video node needs a video file.
4. E is not in Trash and has a finished asset.
5. E is public: `E.isPublic` is `true` ("The public flag", below).
6. `files_share_links_db_check_scope` on E's **own** restricted area answers `ok`: not dead.

E may sit in any restricted area. D's area does not matter. Code: `db_check_media_node` in
`files_share_links.ts`. Every read is reserved in the view budget.

**Edits publish nothing.** A successful in-place edit keeps D's link and token. Human saves, API
writes, and plugin writes keep every media reference as text. A reference to an image that is not
public stays gray on the public page. It never blocks Save. Credential download scopes do not
change this: a key without `files:download` can add a reference, and visitors see the image only if
it is public. Only the link and upload doors in "The public flag" below set the flag. A save reads
no images, so it stays fast.

A plugin write that adds a new `bonobo-file://` ref needs applied Read on the
referenced file. A denied ref gets 403 `file_reference_denied`, and more than 50 new
refs get 400 `file_reference_limit` (`files_media_refs_db_check_plugin_added`). Refs
the file already had stay, including a ref to the triggering upload. A write that
keeps old refs is refused with 409 when the file changed after the route read them.
A plugin service upload of Markdown with such a ref stays a stored file. The check
reads the plugin's text and that text after one rebuild from the document, because
the rebuild is not always the same text (a code block that held a fence once broke
open). Later rebuilds, such as a person saving the file, can still change it. A
newly exposed reference still shows only a public image.

Private API download scopes do not change. A file id alone never opens a file, and a public image
gets no link of its own. See the
[media embed spec](../files-rich-text-embeds/SKILL.md#the-public-flag) for the UI rules.

### The public flag

The public flag lets public pages show an image or video file as an embed. Like Notion, an image
shows on a public page only when the image itself is public. It never opens a file by id: a visitor
still needs a link token, and the file is then only an embed of that page. Only files have the
flag. Folders never do, so nothing is public by inheritance.

- The field is `files_nodes.isPublic: true` (also in `files_saved_placement_fields` for Move
  places). Missing means not public. The field never leaves the server: tree rows strip it
  (`files_tree_db_get_public_node_fields`). It is not a public grant.
- Changing the flag needs `content.write` on the file. A person who can edit an image could
  already upload a copy of it into a linked document, so edit is the right bar. It also keeps an
  editor from showing an image they cannot edit. On also needs `content.read`, and a signed-in
  user, not an anonymous one ("Sign in to make files public").
- Three doors set the flag on:
  - `files_sharing.set_node_public({ membershipId, nodeId, enabled })`, the `Inside public
    documents` select in the image's own Sharing. The public API (`POST /api/v1/files/public/set`,
    see `../public-api/SKILL.md`) shares `files_sharing_db_set_node_public` with it.
  - Turning a link on (`set_node_share_link`). It flags each image and video of the linked file that
    the caller can edit and read (`db_list_media_nodes`, one page preparation). A
    refusal for one image leaves only that image gray.
  - An upload into a document with a live link. `create_upload_node` takes the document's id
    (`documentNodeId`) from the rich text editor. When the document has a selected link and the
    caller can read it, the new image or video starts public. The uploader can edit the new file.
- A save never sets the flag. Images that a save adds later (not uploads) stay gray until an editor
  of each image sets `Inside public documents` to `Shown` in that image's Sharing.
- `files_sharing_db_set_node_public` refuses a folder (`not_a_file`). Repeating On or Off writes
  nothing. It charges `files_sharing_write` first (app and API).
- On also needs: a file that is not in Trash and a live workspace; no Move mark on the file and no
  Move reservation for it (`move_busy`); no running subtree op on the file or a folder above it
  (`not_ready`); and `files_share_links_db_check_scope` `ok` (not dead). The move to Trash,
  workspace and scope checks are `files_share_links_db_check_live_node` in `server/files-share-links.ts`.
- Off works during a Move: `files_nodes_db_set_public` patches both Move views too, so the Move end
  does not write the old value back.
- `get_node_share_state` returns `public: null` for a folder and for a file that is not an image or
  video. Otherwise it returns `{ isPublic, canChange, mediaKind }`, where `canChange` is the edit
  check above.

**Writers.** A new node starts private to its audience, including a copy. The public media
flag follows the stored space. See the Move worker and the Restore path.
- A Move keeps the flag only when the area stays the same.
- Restore uses the same rule. Restore to the same place, or into the same area, keeps the flag.
- Ending a link changes no public flag. The flag belongs to the file, not to a link, so other linked
  pages still show the image.
- A URL signed before Off still works for up to 15 minutes.

**Cost.** A save does no extra work. Turning a link on costs one page preparation, the same reads
as one visitor, plus two permission checks per embedded image. An upload into a linked document
adds about two reads and one permission check.

**Accepted limits.**

- A version restore of a public image changes the bytes visitors see.
- Restore to the same place keeps a file public.

The old media approval table `files_share_link_media` was removed on 2026-10-21. It was empty.

### Lifecycle: what ends a link

A link publishes one file in its current place. When the file's access situation changes, the
lifecycle helper deletes the link doc for good. Turning it on again is a new decision with a new
token. `files_share_links_db_delete_for_node` in `files_share_links_db.ts` removes one
file's link. A Move publishes its link changes with its placement.

| Event | Where the delete runs |
| --- | --- |
| Turn the link off | `set_node_share_link` with `enabled: false` |
| Move to another folder, including replacement and a new parent created by the same Move | The cohort worker stages link revocation for reparented roots and replaced occupants in pages. The group switch ends their links, including a link turned on before the Move reached the file. Rename in the same folder keeps links. Move ends a link even when the new folder has the same audience |
| Move to Trash | `files_nodes_db_archive_node`, once per stamped node. `files_nodes_db_archive_nodes` stamps only the nodes it is given, so a caller names a folder with all its active descendants, or uses the Trash job. The Trash job ends each file's link in the apply step that stamps it, and the apply has no stop: user deletion leaves it running to its end (`db_drain_user_archive_runs_batch`). A queued, refused, or stopped check keeps the links |
| Restore from Trash | `files_nodes_db_restore_node`. A restored file comes back with no link |
| Move to Trash and create replacement | The Trash helpers above. This covers a replacing upload (`create_upload_node`, `create_upload_nodes`, `/api/v1/files/upload-urls`, `data_import`), `/api/v1/files/write` over a stored file, and plugin and service paths that move to Trash and recreate. The new file has no link |
| Remove a failed file creation | `files_nodes_db_hard_delete_node` |
| Workspace or organization purge | The `data_deletion.ts` content purge drains `files_share_links` in batches, before grants and file nodes. The deletion request, or `pluginDataPurgeStartedAt` for a preserved-home data reset, already hides every link before the purge starts |

Every manual move in Files asks first. The "Move items?" box says that a move to another folder ends
the file's public link, and that a folder move ends the links inside it. See the "Every manual move
asks first" rule in [files-explorer-tree](../files-explorer-tree/SKILL.md). The box is advice only:
the server rules above still apply to every client.

What keeps a link:

- In-place content edits: human saves, `/api/v1/files/write` fills of an editable file
  (`publish_file_fill`), and plugin fills (`db_install_file_content_replacement`). Failed or
  skipped writes keep it too. A write staged before the link was turned on and published after it
  keeps the new token.
- A rename that keeps the parent, and a rename of a folder above.
- Metadata and write-policy edits.
- Changes to membership, roles and service-account access. These affect signed-in access.
- The creator leaving, losing rights, or deleting their account.
- Copies. A copy is a new file with no link.

A file node that is gone or trashed without a hook still shows nothing, because the view reads
the file on every read.

### Seeing links inside Files

`files_share_links.list_workspace_links({ membershipId })` returns
`{ nodeId, createdBy, createdAt }[]` for the linked files the caller can read. It feeds the link
mark in the Files tree and the `file.link:public` search filter.

- Missing current-user auth throws `Unauthenticated`. A bad membership or tenant answers `null`.
- A member with only file grants (no workspace `content.read`) is allowed, like the tree reader:
  it filters with the person subject, and an open node needs the workspace permission, so a guest
  keeps only its granted files.
- It filters the docs with `access_control_db_filter_readable_file_nodes`, using the scope stored
  on each link. It does not load the nodes: the hooks that change a file's scope delete its link
  in the same write.
- It never returns the token or names. Only a manager gets the token, from `get_node_share_state`.

# Write paths that create an assignment

An assignment supplies role permissions. Space membership and plugin grants can add
specific access. These are the assignment writers.

- `organizations.invite_user_to_organization_workspace` — one `member` assignment on the default
  workspace. That one doc is the organization role, so no second doc for the invited workspace.
- `access_control.set_user_role` — the only handler whose *purpose* is changing or revoking a role.
  Three other paths rewrite assignments as a side effect: the two below, and `delete_role` (demote to
  `viewer`, delete workspace roles).
- `access_control.transfer_organization_ownership` — deletes **all** of the new owner's assignments in
  the organization, and gives the old owner `member`.
- the ownership handoff in `data_deletion.ts` — when a deleted user owns a non-default organization
  that still has members, ownership moves to whichever member the index returns first, that member's
  assignments across every workspace are deleted, and `billingMode` is forced to `"user"`. Unconsented,
  and a second ownership-establishing path next to `transfer_organization_ownership`.

Paths that deliberately write **none**:

- `organizations_db_create` and every personal-organization creation in `data_deletion.ts` — the
  creator becomes the owner, and owners hold no assignment.
- `organizations_db_create_workspace` — the creator's organization role already reaches the new
  workspace.
- `users.resolve_user` — reclaiming a deleted account reactivates its ordinary inactive memberships,
  but skips memberships marked `pendingOrganizationRemoval` because that separate drain still owns
  them. The assignments survived retention, because `delete_role` lowers an inactive holder instead
  of deleting it.

`access_control_db_ensure_role_assignment` inserts when absent, so a repeat call is a no-op.
`db_set_role_assignment` patches or inserts on the unique key — use it when changing an existing
role. It is module-private to `access_control.ts`: role writes go through the mutations there, not
through a shared helper.

# Access-doc deletion

Cleanup belongs to the lifecycle mutation that removes the user, workspace, or organization:

- `organizations.remove_user_from_organization` — that user's assignments and direct grants in the
  organization.
- `organizations.delete_workspace` — memberships and assignments scoped to the workspace. It
  requires `workspace.delete`, and it refuses the **default** workspace. That refusal is what protects
  the every-member-needs-an-organization-role invariant: deleting the default workspace would delete
  every member's organization-wide assignment at once. It keys off `organization.defaultWorkspaceId`,
  not the workspace's own `default` flag.
- `organizations.delete_organization` — memberships, assignments, and custom roles for the organization,
  plus the quota release. It also fences retained workspaces against plugin authority.
- Both public tenant delete mutations leave permission grant docs to the worker's bounded purge.
  Missing memberships block user access. A deleted workspace or its plugin fence blocks plugin access.
- `data_deletion.init_user_deletion`, `process_organization_deletion_request`,
  `process_user_deletion_request` — the remaining docs. Idempotent with the immediate cleanup above.

`delete_organization` and the data-deletion paths also delete the organization's `access_control_roles`
docs.

# Not enforced yet

Be explicit about this when planning work; do not assume the subsystem is complete.

- **AI tools and the bash shell** keep the original chat separate from the file workspace.
  `/api/chat` and background jobs need only the active source membership in both modes, so a guest
  can chat. A team viewer can use Agent mode in their own home. Each file door checks the selected workspace, the current
  node permission and its write policy. Original membership lifetime checks prevent an old run
  from returning private data or writing after leave/re-invite. Reads check again after external I/O.
  Ask mode removes write tools from the `tools` registry, not only from advisory `activeTools`.
  `allowDbFilesMkdir: false` refuses all app-file writes while leaving thread `/tmp` writable.
  Code execution uses separate current/home read grants with one shared byte budget. The public
  API checks each grant and its original source again. New internal callers must keep these checks.
- **Plugin runs use their pair's applied consent.** Source metadata needs Can view. Creating a
  sibling needs Can edit on the parent; a file-only choice does not grant it. The write transaction
  checks the run, installation, original pair and account, membership, destination, and file write
  policy again.
- **The global presence roster is readable by any account, and the `listRoom` gate does not change
  that.** Read this bullet as one fact, not two: `listRoom` refuses a caller with no identity and
  refuses `app_presence_GLOBAL_ROOM_ID` outright, and **that closes one door of two**. The other door
  is open and the app itself uses it — `MainAppSidebarPresenceControl` heartbeats the global room,
  takes the room token `heartbeat` mints for any id, and passes it to `list`, which authorizes
  nothing beyond "some account resolved" — `server_convex_get_user_fallback_to_anonymous`, then
  `throw convex_error({ message: "Unauthenticated" })` when it answers null (`presence.ts`).
  Anonymous accounts satisfy that, and one unauthenticated POST
  mints an anonymous account. Reproduced live against `grand-finch-267`: `listRoom` on the global room
  answered `Unauthorized` while `heartbeat` + `list` returned 104 users with `displayName` and
  `avatarUrl` to the *same* anonymous caller. So the `listRoom` special case buys close to zero
  marginal protection today; it is kept because it is the handler that takes a raw `roomId`, and the
  real fix is binding a room to its tenant. Presence projects `displayName` and `avatarUrl` only,
  never `email`. `listRoom` also still authorizes no *other* room, so any signed-in user can name
  everyone in any room id they derive, and room ids are derivable client-side. `listRoom` is the
  entry, not the whole surface: `list`, `listSessions`, `getSessionsData`, `setSessionData`,
  `removeSessionData` and `disconnect` authorize nothing beyond that room token. The sidebar's
  presence toggle is **not** an opt-out from this room:
  `MainAppSidebarPresenceControl` calls `usePresence` on the global room *before* the
  enabled/disabled branch, so a user who clicked Disable still sends a heartbeat every 10s and still
  comes back from `listRoom` as online — verified on the wire. The flag does gate per-file presence
  (`FileEditorPresenceSupplier`), which disconnects properly; only the global room is unconditional.
- **Plugin runs still expose one content field.** `plugins.list_recent_runs` now drops a run's file
  name, path, content type and size unless the caller also holds `content.read`, so a member with
  exact plugin management access can see run status without file identity. The plugin document store is the other
  content-checked plugin surface: `db_authorize` in `plugins_data.ts` asks for `content.read` or
  `content.write` on the workspace for the acting member, on every principal kind including
  `plugin_run` and the `plugin_service` grant, in the same transaction as the read or write. The
  page-facing doors do the same from a plugin-session JWT: `db_authorize_page_write` resolves the
  member from the session doc (deleted session = revoked identity) and checks `content.write`
  through `access_control_db_has_permission` in the same transaction.
- **A restricted path is still an existence oracle.** A path holds one active node, so creating a
  file where a restricted one already sits has to fail, and the refusal tells the caller something is
  there. `files_nodes_db_create_node_recursively_at_path` answers `"This file already exists."`, and
  the public write route answers `"Permission denied"`. Neither hands over the name, the content or
  the author, and hiding it would need two nodes on one path. Accepted, not overlooked.
- **Plugin-owned private paths have the same name-probing risk.** Under a locked parent,
  `create_folder_node` can answer `"Permission denied"` for an unreadable existing child and
  `"This item is read-only."` for a free name. Plugin authors should avoid guessable private paths.
  Their folder layout belongs in their repository; Bonobo Senate does not recognize their private groups.
  If the different answers become a product concern, collapse them as `create_upload_nodes` does.
- **The folder import widens that oracle's budget, on purpose.** `files_nodes.create_upload_nodes`
  reports per-item skips, and a skip is the same class of probe. The payload never says why: a
  permission refusal and a user-chosen skip both answer the one literal `"conflict"`. Each item is
  charged one `files_bulk_import` token (rate 100/min, capacity 300, per user), so the burst budget
  is 6× the single-file create oracle and sustained is 2×. The companion query
  `files_nodes.get_upload_conflicts` cannot be rate-limited (queries cannot charge the limiter), so
  it filters by per-node `content.read` and answers "no conflict" for anything the caller cannot
  read — it must never reveal more than the tree pages (`list_tree_children` and "Shared with
  you") do. The other skip reason, `"path_blocked"`,
  says what kind of node blocks the path, so the mutation only answers it when the caller can
  `content.read` the blocking node; a locked folder at the target and a locked file at an ancestor
  both fall back to `"conflict"`.
- **The public API batch writes widen it again, faster.** `/api/v1/files/write-many` answers the same
  literal `"Permission denied"` per item, charged up front on `public_api_files_write_bulk` (rate
  600/min, capacity 100, per API key), and `/api/v1/files/upload-urls` refuses its whole batch at the
  first restricted path it hits. The caller already holds workspace `content.write`, and the payload
  still never says why beyond the literal. Accepted at this speed; if it ever matters, lower the
  bucket rather than blurring the per-item errors, which importers need.
- **Service-upload delete checks the live file.** `/api/v1/files/service-uploads/delete` starts
  from a sealed destination and target key, but a member may have moved or restricted a matching file
  since upload. The mutation loads every bounded live match before its first write, drops nodes now
  outside the seal, and asks `content.write` on each remaining node. Workspace permission from the
  processing grant never opens a restricted file by itself. It moves committed files to Trash and
  hard-deletes only unfinished placeholders.
- **Service-upload target retries check the live file too.** Exact create replay, remint, and
  finalize bind the target to its original destination seal, then check its active current path and
  the presenting actor's `content.write` access. This prevents another grant in the installation,
  or a grant whose placeholder was moved or restricted, from extending the signed PUT window.
- **Nothing proves a shared tenant before naming a user.** `users_anagraphics.get_anagraphic` requires an
  identity and hides other people's email, but any signed-in caller still turns any `users` id into a
  display name and avatar. Closing that needs a relationship check the query has no argument for
  today, and the same rule would have to reach `presence.listRoom`. Email is already gated:
  same-workspace callers use `users_anagraphics.get_workspace_member_anagraphic`.

# Public access

Public grant docs are capability-like access, not membership.

- Check them only on flows that intentionally support link or public access.
- `allowPublic` must be explicit at the call site. Never default public write on.
- For an anonymous user, prefer `principalKind: "user"` with their Convex `users` id over `public`.
- "Anyone with the link can view" does not use public grants. It uses a token doc in
  `files_share_links`; see "Public file links".
- The public flag of an image does not use public grants either. It uses `files_nodes.isPublic`;
  see "The public flag" under "Public file links".

Anonymous upgrade semantics live in `../auth-system/SKILL.md`.

# UI surfaces

Two routes reach the whole model. Both are gated by queries, not by route guards, like `users/` and
`api-keys/` next to them; a member who types the URL gets a read-only page, not a redirect.

- **`/w/:org/:workspace/roles`** authors custom roles. System roles render read-only from
  `access_control_SYSTEM_ROLE_MATRIX`; custom roles come from `list_roles`. The permission picker
  offers exactly `access_control_ENFORCED_PERMISSIONS`, grouped by the catalog's `group` in
  `access_control_PERMISSION_GROUPS` order.
- **`/w/:org/:workspace/users`** assigns them, through a role select in each member row.

Both mirror the server's ceiling client-side from
`organizations.list().workspaceIdsPermissionsDict`, which is built by
`access_control_db_resolve_effective_permissions` with the same arguments the server uses. **The two
routes read it at different workspaces, on purpose, because the server does:**

- Role CRUD measures the ceiling at the **default** workspace (`authorize_role_management`), so the
  roles page reads `workspaceIdsPermissionsDict[organization.defaultWorkspaceId]`.
- `set_user_role` measures it at **`args.workspaceId`**, so the users page reads
  `workspaceIdsPermissionsDict[workspaceId]`.

Consequences the UI has to carry, each of which is a server rule and not a style choice:

- A role holding a permission the caller lacks **keeps** its Edit and Delete buttons, but they carry
  `aria-disabled="true"` (never the `disabled` attribute, so they stay focusable and hoverable) and
  an `aria-describedby` reason naming the missing permission. `update_role` and `delete_role` both
  refuse that role, so the click does nothing — but a button that silently vanishes teaches nobody
  the ceiling rule, and this is the rule users hit without warning. The buttons are gone entirely
  only when the caller may not manage roles at all; the header's `New role` tooltip covers that case.
- The users-page select lists only roles the caller could hand out, for the same reason.
- Outside the default workspace the select adds a **`No workspace role`** option that sends
  `role: null`. Without it a workspace role is permanent: every weaker role is refused by
  the "adds nothing" rule, and `delete_role` then refuses forever because somebody still holds it.
- Outside the default workspace the select also appears for `workspace.members.manage`, which
  `set_user_role` accepts there. Invite and Remove stay on `organization.members.manage`, so those
  two flags must not be merged into one.
- The delete dialog must not promise that members are demoted. `delete_role` **refuses** while an
  active member holds the role; it only demotes holders with no active membership.

# Load the skill that owns each adjacent rule

- `../organizations-tenancy/SKILL.md` — membership, invitations, tenant deletion lifecycle.
- `../quotas/SKILL.md` — `extra_organizations` quota on create, delete, and ownership transfer.
- `../auth-system/SKILL.md` — identity, anonymous upgrade, account deletion.
- `../convex/SKILL.md` — handler, validator, `Result`, and testing conventions.

# Implementation files

- `packages/app/convex/access_control.ts`
- `packages/app/shared/access-control.ts`
- `packages/app/convex/schema.ts`
- `packages/app/convex/organizations.ts`
- `packages/app/convex/data_deletion.ts`
- `packages/app/convex/files_share_links.ts`, `packages/app/convex/files_share_links_db.ts`, `packages/app/server/files-share-links.ts` (+ `files_share_links*.test.ts`)
- `packages/app/convex/files_sharing.ts`, `packages/app/convex/files_sharing_db.ts`, `packages/app/convex/files_subtree_ops_rebuild.ts`
- `packages/app/convex/access_control.test.ts`
- `packages/app/convex/organizations.test.ts`
- `packages/app/convex/data_deletion.test.ts`
- `packages/app/src/routes/w/$organizationName/$workspaceName/roles/index.tsx` (+ `index.css`, `index.test.tsx`)
- `packages/app/src/routes/w/$organizationName/$workspaceName/users/index.tsx` (+ `index.test.tsx`)

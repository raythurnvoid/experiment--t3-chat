---
name: convex-admin-ops
description: Run live Convex admin/operational CLI tasks safely in this repo, especially destructive internal functions, one-off data cleanup, user hard deletion, environment/deployment checks, export/import recovery snapshots, and targeted readback verification. Use for `convex run`, `convex data`, `convex logs`, `convex export`, `convex import`, or similar commands against the configured dev deployment. Explicit preview or production work requires a separately confirmed target.
---

# Load The Owning Domain Rules

Before a live Convex operation, load the domain skill that owns the behavior being invoked, such as `convex`, `auth-system`, `organizations-tenancy`, or `billing-system`.

# Safety Workflow

For laptop setup, a local restore or a manual cloud snapshot refresh, use the [self-hosted laptops skill](../self-hosted-laptops/SKILL.md). It covers the shared local Clerk accounts, one Polar organization per PC, per-laptop targets and the plugin-volume blocker.

1. Identify the target deployment before running a write.
   - In this repo, deployment env lives under `packages/app`.
   - Read only `CONVEX_DEPLOYMENT`, `VITE_CONVEX_URL`, and `VITE_CONVEX_HTTP_URL` from `packages/app/.env.local`. Never print the whole file; it also contains secrets.
   - Treat every command example below as targeting the dev deployment configured in `packages/app/.env.local`.
   - The self-hosted backend in Docker is a second deployment. A command reaches it only with `--env-file .env.self-hosted.local` (run from `packages/app`). Say which of the two a write targets. Its runbook is [packages/app/convex-self-hosted/README.md](../../../packages/app/convex-self-hosted/README.md).
   - If the user explicitly requests another deployment, confirm its exact identifier and check the installed CLI's help for that command before proceeding. Current commands that support an explicit deployment use `--deployment <deployment-name>`, not `--deployment-name` or `--preview-name`. Do not infer a production or preview target from memory.
2. Confirm the function signature from source before constructing args.
   - Prefer `rg` first, then read the function registration and nearby tests.
   - For destructive account operations, read the relevant auth/data-deletion skill sections.
3. State the function, deployment, and destructive mode before the write.
4. Run the smallest targeted command.
5. Verify durable state with a readback command after the write.
   - Truncated CLI output is not a complete audit, even when its remaining JSON parses. Use bounded pages or a read-only inline query that returns counts and selected ids. Check the final page before claiming a table-wide count.

# Windows CLI Invocation

Run Convex commands from `packages/app` through Vite Plus and the installed Node CLI. Check JSON argument handling with a read-only call first:

```powershell
Push-Location "$(git rev-parse --show-toplevel)\packages\app"
vp env exec node node_modules/convex/bin/main.js run --typecheck disable --codegen disable "<module:function>" '<json args>'
Pop-Location
```

Do not route JSON args through `pnpm.CMD`, `convex.ps1`, or a nested `powershell -Command`; those paths have stripped JSON quotes on this machine. If Convex reports unquoted keys or values, the function did not run. Fix the direct Node argument and verify it with a read-only function before retrying a write.

PowerShell 5.1 can also lose quotes when `vp env exec` forwards that string. Then use a scratch
Node script that calls `spawnSync(process.execPath, [cliPath, "run", ..., JSON.stringify(args)])`
with `cwd` set to `packages/app` and no shell. Run the script through `vp env exec node`.
This keeps the JSON as one argument. Seen 2026-11-11 with a migration status read.

`--inline-query` takes a handler **body** that uses `ctx` and ends in `return`, for example `const s = await ctx.db.query("x").first(); return s?.revision;`. Do not pass a function like `async (ctx) => ...`: the CLI then returns the function itself, which fails with `AsyncFunction "[Function]" is not a supported Convex type`, or prints nothing and exits 0. A multi-line body also fails through `pnpm exec` with `batch file arguments are invalid`; pass it with the direct-node form above, for example from a small Node runner that reads the body from a file and calls `spawnSync(process.execPath, [".../convex/bin/main.js", "run", "--inline-query", body])`. Seen 2026-10-25.

A long `--inline-query` can fail with `ENAMETOOLONG` before Windows starts the CLI. Embed only the saved fields the query uses. Keep full baseline validation and source checks in the outside runner. Check the quoted command size for both before and after reads, then require a successful native dev read. Do not dump raw child output to diagnose this limit.

The direct-node form is required only for commands that pass JSON arguments (`run`). Commands without JSON args (`data`, `logs`, `function-spec`) may use the troubleshooting skill's `vp env exec pnpm --dir packages/app exec convex ...` form, which works from the repo root. The direct-node form must run from `packages\app` — from the repo root it fails with `MODULE_NOT_FOUND`.

Do not use `npm`, `npx`, Bun, or `bunx`. If a one-off Convex package executable is needed outside an installed workspace binary, use it through Vite Plus: `vp env exec pnpx <package> ...`.

For operational calls that do not depend on local code changes, use:

```text
--typecheck disable --codegen disable
```

Use `--push` only when you intentionally need to deploy local Convex source changes before running the function.

`convex run` uses automatic function dispatch and cannot call dashboard-only system mutations such
as `_system/frontend/clearTablePage`. A missing-function error makes no changes. For an approved
one-time table erase, use a bounded internal mutation in the owning module when no existing cleanup
door fits. Fix the table name in its code, verify the empty table, then remove the temporary function.

To call a public app door as a member (for example `files_nodes:purge_nodes` when the QA browser is
signed out), pass `run --identity '<json>'` with `external_id` set to the member's `users` id and their
`email`. A runner should read both from the database itself, pass them in memory, and print neither.
`server_convex_get_user_fallback_to_anonymous` treats any issuer other than the two custom ones as Clerk.
The door then runs every check it runs for the app. Print a write's whole answer the first time: running
the write again only to read its output is a second write. Seen 2026-11-09.

For read-only system queries such as `_system/frontend/getSchemas` and
`_system/frontend/indexes`, use `run --watch`, read one valid result, then close only that
owned subscription. Plain `run` cannot dispatch these queries. The root app's index query
needs `{ tableName: "<table>", tableNamespace: null }`; without a table name it returns null.
Use the installed bundled CLI. Importing its unbundled files can fail on absent CLI-only packages.

For a one-shot push in this repo, run `convex dev --once` with `--typecheck disable` after the normal repo lint/type check has passed. There is no `convex/tsconfig.json`; `--typecheck enable` prints that it skipped type checking and can exit successfully before it pushes anything. Require the final `Convex functions ready!` message, then verify the new schema or function with a readback.

In PowerShell 5.1, do not combine `$ErrorActionPreference = 'Stop'` with `2>&1` when
running the deploy script. Git writes normal progress to stderr, which PowerShell
can treat as `NativeCommandError` and hide the real result. Run it directly, or use
Node to save both streams and check the child exit code. Seen 2026-11-13.

# Push Only A Pushed Commit

`convex dev --once` and the `convex dev` watcher push the whole working tree, not a commit. In the shared checkout that includes other agents' uncommitted work. On 2026-10-10 a push from the shared checkout shipped another agent's half-done change. It put a new index reader live before its backfill, so Gallery showed "No images or videos yet". A later backfill then broke public node reads (`get_folder_readme` failed with "Unexpected field") until a fixed push landed.

- Push only from a tree that equals a pushed commit: `git status` is clean, and after `git fetch`, `HEAD` equals `origin/main` or the pushed branch you mean.
- One exception, for local QA of your own edits (a one-shot push or the watcher): every uncommitted change in `git status` must be yours. Check before each push, and stop the watcher as soon as another agent's change shows up.
- A new worktree has no `packages/app/.env.local`. Then `CONVEX_DEPLOYMENT=dev:grand-finch-267 vp env exec pnpm --dir packages/app exec convex dev --once --typecheck disable` still pushes to the right deployment, but it also writes `.env.local` and creates an untracked `packages/app/.gitignore` (seen 2026-10-31). Delete that `.gitignore` after the push. The root `.gitignore` already ignores `.env.local`.
- Never push while another agent has uncommitted work in the same checkout. To push `origin/main` anyway, run `vp env exec node .agents/skills/convex-admin-ops/scripts/deploy-pushed-commit.mjs <personal task folder>/deploy-wt --push`. It builds a clean worktree outside the repo, clones the workspace submodules from the local git dirs (no network), installs, checks that `origin/main` did not move meanwhile, pushes to `dev:grand-finch-267` and removes the worktree. Exit 1 means it failed or main moved: run it again. Exit 2 means the push output names deletions: follow the next rule. Without `--push` it only builds and cleans up. Checked 2026-10-31.
- A file can hold your hunks and another agent's hunks. Stage only your hunks (save them as a patch in the personal task folder, then `git apply --cached <patch>`), and read `git diff --cached` before the commit. The type check in the shared checkout also saw the other agent's hunks, so it did not check your commit. Add `--typecheck` to the script above: it runs `lint:tsc` in the clean worktree and stops before the push when it fails. Before you stage, run `git fetch` and compare `HEAD` with `origin/main`: another agent may have committed and pushed while you worked. Seen 2026-11-15.
- Read the push output. Stop on unexpected `Deleted table indexes`. The output never names deleted functions (read in the source of CLI 1.51 on 2026-12-23). To find them, compare the output of `convex function-spec` from before and after the push. Check the active and prepared schemas, actual indexes and finished deployment audit before saying what changed. Convex CLI 1.47 can print a prepared index diff even when the finished push changed no active index. A different branch may also be live: on 2026-10-21 a QA push from `main` removed two indexes another agent had just deployed. Before the next push, find the source with `git log --all -S <index name>` and agree on who pushes.
- `convex codegen` talks to the deployment too. In Convex 1.47 it sends the working-tree schema in a `start_push` request (`runCodegen` in `convex/src/cli/lib/components.ts`) and stops before `finish_push`. Its help says it does not change the running code, but a new index in that schema can still reach the deployment. On 2026-11-01 a codegen run on uncommitted work added an index, and the next push from a clean commit listed that index under `Deleted table indexes`. Run codegen only when the schema you have locally is the one you will push. If a push then names an index that no commit has, look for an earlier codegen run before you suspect another agent.
- Plain `convex codegen` targets the deployment in `packages/app/.env.local`, which is the cloud. To refresh `_generated` for the self-hosted backend, run `convex deploy --env-file .env.self-hosted.local --typecheck disable -y` (it runs codegen too), or edit `_generated` by hand for a new module. Never run a bare codegen when the task must not touch the cloud. Seen 2026-12-13.
- A submodule line in `git status` counts too. ` M packages/app/vendor/tiptap` with no changes inside the submodule means its checkout is on another commit than `HEAD` records. The app imports the tiptap fork from source, so a push then ships the old fork. On 2026-10-21 the checkout was still on the fork commit before that day's Markdown save fix, and a push would have undone the fix on the server. Run `git submodule update <path>` (it fetches the recorded commit) and check that the line is gone before you push.
- Check the live migration phase before each push. A clean pushed commit can still predate a live migration from another task. Keep that phase's schema and writers in the source you push. If an index or migration export would disappear without a planned cutover, stop and agree on one source pin with the owner. Preserve its data and durable cursors.
- Source bundle hashes do not prove which schema and indexes are active. Read `_system/frontend/getSchemas` and `_system/frontend/indexes` too. `getSchemas.inProgress` can hold a validated prepared schema even when `schemaValidationProgress` is null.
- During a read-only audit, normal coding, tests and app QA may continue when current writers use the new form. Reserve only the audit's test data. Coordinate backend pushes with the rollout owner. Compatible pushes must keep active audit functions, indexes and schema. Limit any pause in app writes to the exact check that needs it.
- When a schema change adds a field that a return validator must accept or strip, the validator or strip fix must be live before any backfill writes that field. Otherwise every read that returns those docs fails with "Unexpected field".
- Run a backfill of new fields only after the code that reads or strips them is live. A reader whose results depend on the backfilled data (for example a new index query) goes live only after the backfill has finished, or it shows empty results.

Other agents push to the same deployment, and their push removes functions your push added. On 2026-10-20 a read-only check ran 20 of 94 pages, then failed with "Could not find function" because another agent pushed main 25 seconds later. For a read-only check of new code, prefer `run --inline-query` with the handler body (types stripped), generated from the committed source: it deploys nothing and cannot be removed mid-run. Prove it with a positive control (counts of what it checked) and one run with the rule broken on purpose.

When proving deployed source bytes, follow the installed CLI's real push path. A function bundle omits the separate `schema.js` and `convex.config.js` inputs. Convex 1.47 builds those with `bundleSchema` and `componentGraph` / `bundleDefinitions`. Since 1.47, `bundleSchema` and `bundleAuthConfig` return `{ modules, metafile }`, not a module array. `configFromProjectConfig` alone does not prove the whole main app's default runtime. Build expected bytes from the clean pushed source. Compare the exact path set, environments and raw source hashes. Refuse missing, extra or duplicate modules. Say separately whether Node, auth and child-component output are checked.

# Fresh Read Timing

Convex and the local machine can have different clocks. For a short read-before-write guard,
measure elapsed time on the local machine from before the read until just before the write.
Include browser imports and auth checks in that budget. Do not compare a server `checkedAt`
with the local clock; a fresh read can appear to come from the future. Use server timestamps
only when comparing dates produced by the same server clock, such as database update times.

# Failed Deployment Lookup

If `convex dev --once` fails before upload at `team_and_project` with HTTP 500, the installed CLI
may still resolve `--deployment <team>:<project>:dev` through its supported `run` command. Use the
known team and project, then run a read-only inline query returning only `process.env.CONVEX_CLOUD_URL`.
Require that URL to match the already approved development deployment before any push.

After required checks, the same `run` command can use `--push --codegen enable` and the same final
readback. Do not reconfigure the project or switch to the production-default `convex deploy`.
This host has no `convex/tsconfig.json`, so its TypeScript gate is the full app lint; use
`--typecheck disable` for that CLI push only after that gate passes. Do not use it to hide a real
TypeScript failure. Verify the installed CLI supports these options before using this recovery.

# JSON Args Pattern

For generated args, pass a PowerShell string variable as the final argument:

```powershell
$argsJson = @{
	userId = "m579b05e4rkd8n5af1qmjsee9x860cm5"
	purgeUserMod = "data"
} | ConvertTo-Json -Compress

vp env exec node node_modules/convex/bin/main.js run --typecheck disable --codegen disable users:hard_delete_user_now $argsJson
```

If Convex reports a JSON parse error such as unquoted keys or values, stop and fix argument passing before retrying. A parse error means the function did not run.

# User Hard Deletion

The direct admin entrypoint is:

```powershell
users:hard_delete_user_now
```

Arguments:

```json
{
	"userId": "<users id>",
	"purgeUserMod": "data"
}
```

`purgeUserMod` behavior:

- `"data"`: reset data owned by this user while keeping the account live; preserve shared tenant content, the `users` doc, Clerk and anonymous auth state, profile, billing/customer state, and a usable default tenant.
- `"data_and_auth"`: finalize user-scoped data and auth state, queue cleanup for tenants that become empty, preserve shared tenant content, attempt Clerk deletion, remove anonymous auth tokens, keep the final tombstoned `users` doc, and schedule period-end subscription cancellation when applicable. This is true cleanup cancellation, not the normal billing-panel cancellation flow that downgrades a live user to `Free`.
- `"data_auth_and_user_record"`: finalize user-scoped data and auth state, queue cleanup for tenants that become empty, preserve shared tenant content, revoke/delete billing state immediately, and purge the final local `users` doc. This is the only routine admin path that should immediately revoke/delete billing instead of preserving or downgrading the account.

Tenant purge drains each producer's Activity and dismissal docs. Account finalization drains the user's dismissals and notifications. Notifications in another recipient's inbox that only name the deleted actor remain by design. See [data-deletion](../data-deletion/SKILL.md#workspace-content-purge-coverage) for the full cleanup scope.

Use `"data"` when the user wants to wipe app data while keeping the account usable. Use `"data_and_auth"` for account deletion that keeps the final tombstone. Use `"data_auth_and_user_record"` only when the user explicitly wants the final user record purged too.

The action returns `null`. One successful invocation per user is enough: it schedules the same user and mode when bounded user-local work remains, and it hands queued organization/workspace cleanup to the existing Workpool. If the invocation fails on Clerk, Polar, or another external dependency, correct that problem and retry the same user and mode. Record the reset start time and each successful user/mode invocation. Before writing replacement data, inspect only `hard_delete_user_now` scheduled docs created since that start time. Require no `pending` or `inProgress` doc. A failed doc remains unresolved unless a later explicit invocation for the same user and mode succeeded and left no later pending or running continuation. Scheduled history persists for seven days, so an older or superseded failed doc does not fail the new reset. Verify `data_deletion_requests` is empty and confirm the target tables are still empty on a second readback.

# Selective Development User Cleanup

Use this workflow when the user chooses an explicit keep/delete split instead of the full `dev-data-reset` behavior:

1. Record the exact keep, delete, migrate, and untouched scopes. If the request is unclear, stop before any write and ask the user; do not infer a keep set from who appears active.
2. Resolve accounts through live `users` and `users_anagraphics` readbacks. Email or display name may find a candidate, but the exact `users` id is the destructive boundary. Require a unique match for every kept account.
3. Decide with the user whether the operation needs a recovery export. If approved, complete the export workflow below before deletion. A Convex export cannot restore deleted R2 objects or external Clerk/Polar state.
4. If kept data also needs a schema migration, migrate and audit that keep scope before removing its old representation. Load `convex-migrations` for the phase order.
5. Preview every account as `{ userId, displayName/email summary, clerkUserId present, purgeUserMod }`. Build the delete list as exact ids after subtracting the exact keep ids. Do not add or call a deployment-wide `delete_all_except` mutation.
6. Invoke `users:hard_delete_user_now` once per previewed delete id with the approved mode. Track each success and failure explicitly; a failed call does not prove that the user was deleted.
7. Wait for bounded continuations and tenant deletion work as described above. Do not create replacement or migrated data while a continuation can still delete the same scope.
8. Read back `users`, `users_anagraphics`, memberships, deletion requests, and the kept data invariants. Require every remaining membership to belong to a kept user. Report kept-user deletion requests instead of deleting or cancelling them without separate approval.

# File Content Refusal Markers And Yjs Repair

Load `../files-editable-text/SKILL.md` first; it owns the marker and door model. This section is the operator view.

Symptoms map to durable marker fields on the `files_nodes` doc:

- The agent or a reader reports a marker-qualified message (shape mismatch, state too large, content too large) instead of "the file does not exist". Check the node doc for `contentShapeMismatchAt`, `contentYjsStateTooLargeByteSize`, and the settle marker `contentTooLargeByteSize`.
- Saves refuse with the repair message while `contentShapeMismatchAt` or `contentYjsStateTooLargeByteSize` is set, and also when an update-budget trip hits a settle-marked file (a settled materialization cannot shrink the counters, so "retry in a moment" would be a lie).

The ONLY recovery for the durable markers is the operator repair:

```powershell
$argsJson = @{
	organizationId = "<organizations id>"
	workspaceId = "<workspaces id>"
	nodeId = "<files_nodes id>"
	authorUserId = "<users id>"
} | ConvertTo-Json -Compress

vp env exec node node_modules/convex/bin/main.js run --typecheck disable --codegen disable files_nodes_content:repair_file_yjs_state_from_visible_text $argsJson
```

Rules the action enforces (do not fight them):

- Exact author: `authorUserId` must be an active member of the node's tenant. It is recorded as the author of the repair's new version; an outside id would forge history.
- The default `source: "latest_state"` requires a durable marker on the node (`contentShapeMismatchAt` or `contentYjsStateTooLargeByteSize`; `contentTooLargeByteSize` deliberately does NOT qualify — its visible text is over the cap). It reconstructs the current document under the repair-only 16 MiB cap (`files_MAX_YJS_REPAIR_RECONSTRUCTED_STATE_BYTES`), with a pre-GET size refusal on the snapshot asset before any download.
- `source: "last_committed"` discards unmaterialized updates and rebuilds from the committed content. It requires `acknowledgeDiscardUnmaterialized: true` and never happens automatically. Export the Yjs snapshot/update assets first when the discarded edits may matter.
- The finalize mutation is staleness-gated: any concurrent write or lineage change between the action's read and the commit makes the repair stale instead of merging onto it. Rerun on a stale refusal.

What a successful repair does: replaces the whole Yjs history with one fresh compact document built from the visible text, swaps every committed representation atomically, clears the markers, resets the update counters, and increments `lineageGeneration` — pending proposals built against the old history become visibly stale instead of merging. The OLD content asset stays under normal snapshot retention (its `files_snapshots` history doc still owns it); only the superseded Yjs snapshot asset is removed, by a bounded continuation.

After the repair, editors that had the file open must CLOSE or RELOAD the file before writes resume — their in-memory document belongs to the replaced lineage. Readback: confirm the repaired marker fields are null on the node doc and `lineageGeneration` increased on the `files_yjs_docs_last_sequences` doc.

# Remove A Registered Plugin

Workspace members can uninstall a plugin from its plugin detail page (`plugins.uninstall_version`): that deletes the workspace's event handlers, installation secrets, and installation doc, and keeps event runs/run calls as version-owned history. Registry-level removal remains the internal-only admin flow in `packages/app/convex/plugins.ts`. It targets one plugin name and hard-deletes its versions, reviews (including rejected first publishes with no version), interrupted-upload cleanup attempts and keys, per-version source trees (`/<pluginVersionId>/...` in GLOBAL/PLUGINS), workspace installations and children, version-owned run history, repository claims backing registered versions, and exact R2 artifact objects. Preview includes related Activities. Deletion drains their dismissal docs in bounded passes, then deletes each run and Activity together.

Run preview → delete → preview readback from `packages/app`:

```powershell
Push-Location "$(git rev-parse --show-toplevel)\packages\app"
vp env exec node node_modules/convex/bin/main.js run --typecheck disable --codegen disable plugins:preview_hard_delete_registered_plugin '{"pluginName":"<name>"}'
vp env exec node node_modules/convex/bin/main.js run --typecheck disable --codegen disable plugins:hard_delete_plugin_from_registry '{"pluginName":"<name>"}'
vp env exec node node_modules/convex/bin/main.js run --typecheck disable --codegen disable plugins:preview_hard_delete_registered_plugin '{"pluginName":"<name>"}'
Pop-Location
```

The delete command performs one bounded pass. Repeat it until `done: true`, then read the preview again. `{ done: false, deleted: 0 }` can mean an active run or publish lease is finishing; wait and retry. The preview reports per-table counts and known R2 keys. Mount counts include claims, volumes, generations, usage, volume nodes and assets, and exact installation grants. Every count is exact only while `previewTruncated` is false. A truncated preview gives lower bounds, so continue bounded delete passes and read again. Expect zero after deletion.

The preview also counts `runActivities`, but it finds them through run docs. Read the Activity table too; a zero preview alone cannot prove there are no orphan Activities. Claim and secret counts cover only claims this name may delete. Shared claims and another user's reclaimed claim stay. An R2 deletion failure leaves its owner row retryable. Volumes from a prior ordinary uninstall follow their marked GC jobs; the name preview follows current installations. Ordinary uninstall keeps run history. Registry deletion removes it.

A claim can exist before its manifest reveals a plugin name. After all name-scoped previews are zero, delete each remaining exported claim id with:

```powershell
vp env exec node node_modules/convex/bin/main.js run --typecheck disable --codegen disable plugins:hard_delete_publisher_repository_now '{"repositoryId":"<id>"}'
```

This idempotent mutation deletes that claim and its publisher secrets only. Do not run it before name-scoped cleanup.

# Bulk File Import (`data_import`)

For imports with many files, interrupted batches, binary reuse, or cleanup of an older import, first read [Large file imports and recovery](references/large-file-imports.md). It includes the failure modes found during a full workspace import and the evidence needed to resume safely.

`packages/app/convex/data_import.ts` is an internal operator module for bulk-importing files into one workspace. Imports now go through the public API with a write-scoped API key: text files through `/api/v1/files/write` or `/api/v1/files/write-many` (`overwrite: "replace"` for idempotent re-runs, `skipIfUnchanged: true` so re-runs do not mint new versions), and binary files through `/api/v1/files/upload-urls` (presigned PUT urls; pass `skipProcessing: true` for import-style uploads that must skip conversion and plugin dispatch). Ordinary user folder imports do not need any of this: the Files sidebar has a browser bulk import (`files_nodes.create_upload_nodes`, see the [files-explorer-tree skill](../files-explorer-tree/SKILL.md)) that runs the full processing pipeline. What remains here is mostly operator diagnostics:

- `data_import:create_upload_targets` (internalMutation): mints file nodes plus presigned R2 PUT urls for binary files. It inserts assets with `processingWorkId: null`, so the R2 event finalizer records the object without starting conversion or plugin dispatch. Args: `organizationId`, `workspaceId`, `createdBy` (a `users` id), `items` as `[{ path, contentType, size }]`. Re-running a failed path moves its half-created node to Trash and replaces it. Superseded by `/api/v1/files/upload-urls`, which adds quota and per-path ACL checks; this mutation stays only until the import CLI moves to the public route, then it gets deleted.
- `data_import:verify_run` (query): returns node counts, asset counts, and `pluginEventRuns` for the workspace. Use `assets.unfinalizedActive` (unfinalized assets referenced by an active node) to judge an import: crashed create attempts and move to Trash and replace leave unfinalized rows that no active file references, and those are harmless.
- `data_import:list_unfinalized` (query): for each unfinalized asset, lists the active node paths and paths in Trash and snapshot references that point at it. Use it to prove an asset has zero references before deleting it with `files_nodes_content:cleanup_file_node_creation_assets` (args need the computed R2 keys `organizations/<org>/workspaces/<ws>/assets/<assetId>`).
- `data_import:verify_metadata` (query): for each given path, counts committed frontmatter metadata docs (`null` when no active node exists). Use it to prove frontmatter indexing after a text import.

For large imports:

- Use `nonCollaborative: true` when creating text records that must keep their source Markdown exactly. This flag does not change an existing file's collaboration mode.
- Save each batch's paths before sending it, then save every returned node id. A failed `write-many` request can have committed some files. Drain other requests and read those paths before retrying with `overwrite: "fail"`; do not replace an uncertain result blindly. `overwrite: "replace"` is only for a planned replacement whose scope the user approved.
- `read-many` returns at most 128,000 bytes per file and 384,000 bytes across the response. For larger text, resolve its node id with paginated listing, then use `download-urls` and compare the full bytes or SHA-256 hash. Check `truncated` and every error.
- Keep the accepted upload target for retries. Minting another target spends the cumulative upload-byte quota again. A timed-out PUT or HTTP 412 needs object readback before recovery. Send the returned headers unchanged; `Content-MD5` can also verify the source bytes on R2 upload.
- The old `verify_run` and `list_unfinalized` diagnostics collect whole workspace tables. Use paginated readbacks for workspaces with many files, and require the final page before reporting counts.
- Pages that also read each file's asset and versions can hit `SystemTimeoutError` below the row and index limits. For a read-only scan, retry that same cursor with a smaller page only for the confirmed timeout. Keep a completed-scan marker, row hash, and input hashes so recovery can reuse a complete scan without treating a partial scan as proof.
- Before replacing old content, back it up and compare it with its source. Reuse binaries only after checking source identity and bytes. Move their existing nodes through the normal move/rename doors so their metadata and comments stay attached.

R2 events can arrive several minutes late through Cloudflare queue retries, so wait on `unfinalizedActive`, not raw `unfinalized`. A crashed create attempt can leave an unfinished asset. The hourly cleanup checks unreferenced assets after 24 hours. For a pending upload with a node, recovery checks the actual R2 object before retirement. After eight days, a missing ordinary upload can lose its unlocked placeholder; a service upload keeps a retired placeholder for a fresh attempt. A saved or trashed file with confirmed content stays. Never remove an asset alone while a node or snapshot still uses it.

The import CLI that drives this module lives in the separate private repo `bonobo-senate-press-cli` (owned by the repo owner's GitHub account).

Run these functions with the direct-node JSON form from the Windows CLI Invocation section.

# Dev Reset Preserving Clerk Users

## Messages-only reset

A Messages reset needs its own approved erase scope. Never use an account or tenant purge for it.
Keep AI chats, ordinary Files, saved copies, document history, drafts, users, memberships, grants and billing.
The [channels spec](../channels/SKILL.md) owns Messages state and access rules.

Use an old-schema reset revision before deploying strict new Messages fields:

1. Pin the source and live schema. Save a database snapshot and a preservation audit outside the repo.
2. Fence Messages writes, including file comments, upload targets and scheduled Messages workers.
   The final upload settlement mutation must check the fence before publishing or charging.
3. Build the manifest after the fence. Page every file channel, including empty ones, and every exact
   `channel_upload` asset. A linked ordinary file is outside this erase scope.
4. Hand each upload to its exact-key R2 deletion job before removing its asset/link. Keep the latest
   PUT deadline: URL expiry plus the normal margin, asset deadline, or existing job deadline.
   Use `advance` when that deadline grows; `ensure` does not extend an existing job. Keep byte holds.
5. Remove current comment marks only in manifest documents. Preserve text, other marks, media and
   history. Use the current Yjs lineage or the normal non-collaborative content commit path, with
   stale-head and Move checks. Wait for materialization before marking a file done.
6. Drain Messages children before parents in bounded batches. Keep the fence through the empty-table
   audit. Confirm R2 deletion after each late-PUT window; empty upload tables alone do not prove it.
7. Compare preserved IDs, counts and hashes. Then deploy the strict schema and new producers. New
   authority clocks or Messages jobs are valid derived work; check that old source IDs do not return.
8. Remove the temporary reset functions, tables and indexes after the audit. Save receipts outside
   the repo. Clear only Messages draft/last-open browser keys in owned QA tabs.

Deletion does not refund `stored_file_bytes` or erase prior charges. Never recalculate that counter
from remaining files. Old comment IDs may remain in preserved history, drafts or offline editors;
they cannot restore erased messages. Rewriting that history needs separate approval.

## Full dev reset

For a dev-environment reset where signed-in accounts should keep auth and Polar billing:

1. Confirm the target deployment is not production.
2. Record the reset start time. Enumerate every `users` doc with `data users --format jsonArray --limit 1000`. If the result contains exactly 1000 docs, double the limit until the returned count is below it. Do not infer user ids from auth provider ids. Record the completion time of each successful user/mode invocation.
3. First, for every user with a non-null `clerkUserId`, successfully invoke `users:hard_delete_user_now` with `purgeUserMod: "data"`.
4. Then, for every user without a `clerkUserId`, successfully invoke it with `purgeUserMod: "data_auth_and_user_record"`.
5. Poll `data_deletion_requests` until it is empty. The successful auth-removing calls already enqueue the Workpool. Do not enqueue a second worker while one is queued or running. A manual `data_deletion:enqueue_deletion_requests_processing` call is recovery only after logs and repeated readback show that the queue has stopped and no worker remains.
6. Inspect `hard_delete_user_now` scheduled docs created since the reset started and require no `pending` or `inProgress` continuation. Investigate and retry a failed user/mode pair; a later successful explicit retry resolves that failure when it leaves no later pending or running continuation. Ignore older or superseded failed history. Then verify Clerk-backed user docs and their Clerk/Polar links remain while non-Clerk user docs are gone.

The existing user deletion logic deletes an organization only after its last active user is removed. It preserves shared organizations that still have an active user. Do not add a separate all-users or shared-organization deletion function. Follow `../dev-data-reset/SKILL.md` for plugin cleanup, the current `activities` and notification blockers, and reseeding.

# Data Readback Via `convex data`

`convex data <table> --limit N` can hide ids and long fields when it truncates columns to the terminal width. Prefer `--format jsonArray` for exact values. The command returns at most the requested limit and JSON output does not warn when more docs exist, so increase the limit whenever the returned count equals it. For sensitive tables, prefer a read-only inline query that returns only needed ids, counts, status fields, or redacted data. Never paste PII, decrypted values, or secret material into a report. Pass CLI help through Vite Plus with `vp env exec -- node node_modules/convex/bin/main.js "<command>" --help`; replace the quoted placeholder first. The separator prevents Vite Plus from consuming the child CLI's `--help` flag.

Convex limits returned arrays to 8,192 items. Do not keep increasing `--limit` past that point. Use a paginated audit query for larger tables and require its final `isDone` page before claiming a full count.

# Export And Import Recovery Snapshots

Use an export only when the user or operator has approved the snapshot and confirmed the exact deployment. Store it in a dated folder under `../experiment--t3-chat-+personal/+ai/`, never in the repository. Treat the ZIP as sensitive user data: do not commit it, paste its contents into reports, or upload it elsewhere.

From `packages/app`, export to a new path and name the operation in the file:

```powershell
$deployment = "<confirmed-deployment>"
$snapshotDirectory = "$(git rev-parse --show-toplevel)-+personal\+ai\convex-recovery-<YYYY-MM-DD>"
$snapshotPath = Join-Path $snapshotDirectory "before-<operation>.zip"

New-Item -ItemType Directory -Force -Path $snapshotDirectory | Out-Null
vp env exec node node_modules/convex/bin/main.js export --deployment $deployment --path $snapshotPath
Get-Item -LiteralPath $snapshotPath | Select-Object FullName, Length
Get-FileHash -LiteralPath $snapshotPath -Algorithm SHA256
```

- Replace every placeholder before running the command. The export path must not already exist.
- Add `--include-file-storage` only when recovery must include Convex file storage. A database-only migration normally needs only database docs.
- Record the deployment, path, size, and SHA-256 hash without reading or printing snapshot contents.
- Do not treat a successful export as permission to start the destructive operation. Confirm that operation separately.

Import only as an explicitly approved recovery action. Confirm the deployment, snapshot path, and import mode immediately before running it. The safe default requires the imported tables to be empty:

```powershell
$deployment = "<confirmed-deployment>"
$snapshotPath = "$(git rev-parse --show-toplevel)-+personal\+ai\convex-recovery-<YYYY-MM-DD>\before-<operation>.zip"

Get-Item -LiteralPath $snapshotPath | Select-Object FullName, Length
Get-FileHash -LiteralPath $snapshotPath -Algorithm SHA256
vp env exec node node_modules/convex/bin/main.js import $snapshotPath --deployment $deployment
```

Choose a destructive mode only when the user explicitly approves its exact effect:

- `--replace` replaces data in tables present in the snapshot.
- `--replace-all` also deletes or clears tables absent from the snapshot. Reserve it for an approved full-deployment restore.
- `--append` is not a normal snapshot-recovery mode because it can duplicate data or conflict with existing ids.
- Do not add `--yes` unless the user has approved the exact deployment, snapshot, and destructive mode and non-interactive execution is required.

After import, run targeted readbacks for the repaired tables and the original failing flow. Keep the snapshot until the user confirms recovery is complete; do not delete it automatically.

# Verification

Use the smallest readback that proves the requested state:

```powershell
$argsJson = @{ userId = "<users id>" } | ConvertTo-Json -Compress
vp env exec node node_modules/convex/bin/main.js run --typecheck disable --codegen disable users:get $argsJson
```

Interpret readback carefully:

- A printed user object means the `users` doc still exists.
- No printed result object with exit code `0` means the function returned `null`; for `users:get`, that means the user doc is missing. Unrelated warnings may still appear.
- Nonzero exit code means the verification failed, not that the doc is missing.

For bulk operations, track successes and failures explicitly, then perform a separate readback pass. Treat already-missing docs as idempotent only if the source function does so.

# R2 Object Readback

For an actual bucket inventory, use a bounded internal Node action with the configured `r2.client`. Keep credentials on Convex. Fix the deployment and bucket in the action; fix the prefix or derive it from checked scope ids, never a free-form caller prefix. Return only needed hashes, sizes and safe target ids. Follow every page until `IsTruncated` is false. Separate page reads are not an atomic snapshot or a recovery backup.

`r2_inventory:list_deleted_workspace_objects` reads one page of at most 500 objects for an absent workspace on `grand-finch-267`. It takes exact organization/workspace ids and an optional native cursor, refuses a live workspace on every page, and returns key hashes, sizes and canonical asset-id suffixes. Noncanonical objects remain in the page with a null asset id. The operator must bind every pair to its frozen cleanup manifest and exclude kept ids. Follow all pages; a failed or partial scan proves no empty prefix. Live Clerk default workspaces whose data was reset need separate current-reference classification and are not covered by this action. The older GLOBAL/GITHUB cutover reader does not cover tenant cleanup.

`r2_inventory:list_live_default_workspace_objects` is a separate read for a live Clerk owner's exact default tenant. Pass the checked owner, organization and workspace ids. Every page checks the current Clerk owner, both user default pointers, organization ownership/default pointer, and workspace parent/default flags. The operator must bind those triples to the approved reset manifest and exclude kept scopes. It returns the same safe object page. An empty complete prefix needs no further object check. If objects exist, classify their current references separately; this reader does not call them orphans or delete them. The absent-workspace action still refuses all live workspaces.

The SDK's browser XML parser needs `DOMParser`, which the default Convex runtime does not provide. Put XML-reading SDK actions in a separate `"use node"` module, like `plugins_review.ts`. Keep queries and mutations in the default runtime. Tests that mock `send` miss this parser. Also check real SDK parsing with fake credentials and a stubbed transport, then use a native dev readback.

# Environment And Logs

For related Cloudflare checks, set `WRANGLER_WRITE_LOGS=false` before running Wrangler.
Wrangler 4.127.1 writes `auth token --json` output to its debug file even with log sanitization.
Keep token output in memory and save only the safe fields needed for the check. Set an absolute
scratch `WRANGLER_LOG_PATH` too, so any later enabled logging stays outside the repo.

For a provider billing audit, use `billing:inspect_polar_billing_page`. Supply the checked app `userId`, mapped `expectedCustomerId`, exact `expectedCloudUrl` and `expectedSiteUrl`, and `expectedPolarServer`. Omit `events` for a customer-only read, or supply `{ page, metadata? }` for one event page. Metadata filters accept an app event name, organization id, workspace id or asset id. Page is 1–5; the fixed page size is 100. Follow the returned provider pagination in the outside runner; a short or empty page alone does not prove completion. The action keeps the Polar token on Convex and returns only checked billing fields and safe target/HTTP values. It does not write or refresh billing state. Check the selected payer, event links and any task-specific counts in the runner. Separate calls are not an atomic snapshot or proof of a meter, invoice or payment.

Read only the needed non-secret deployment URLs and ids from `packages/app/.env.local`; never dump the whole file. Use `convex env list --names-only` only when the task must confirm that an exact remote variable exists. Never use `convex env get` for a secret, and never copy a secret value into a command, captured output, or report. Confirm required secret values through an approved operator channel without retrieving them from Convex, a browser page, or logs.

Logs remain available through the local CLI:

```powershell
vp env exec node node_modules/convex/bin/main.js logs --history 100 --success
```

When reporting results, summarize which deployment and function were used. Do not paste secrets into the final answer.

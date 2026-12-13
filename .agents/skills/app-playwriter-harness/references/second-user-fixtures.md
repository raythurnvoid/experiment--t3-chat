# Second User In The Browser

Use this when a check needs two identities at once: permission refusals, share grants, presence, or anything where the signed-in owner would bypass the code under test.

The org owner passes every permission check, so an owner-only run proves **no over-refusal** and never proves a refusal works. Do not report a permission fix as verified from owner flows alone.

Use the [QA-data account table](../../qa-data/SKILL.md#pick-an-account) for normal two-user checks. The QA Edge account and existing `chitchat-qa` members were kept. Read each member's current role, grants and billing first. `ray-test-1+clerk_test@gmail.com` is one kept member of `chitchat-qa/home` (see `clerk-test-accounts.md`). The old `qa-browser/home` setup was erased in the 2026-10-28 cleanup. The app mints an anonymous user for any visitor with no Clerk session; use that path only when the check needs it.

## When a check needs a specific Clerk account

The dev database holds signable `qa.perm.owner` / `admin` / `member` / `viewer` accounts (`+clerk_test` addresses, fixed public test code `424242`). Login and logout with them is a supported autonomous flow — read `clerk-test-accounts.md` for the account list, the sign-in/sign-out recipes, and the hard rules (dev `pk_test_` instance only, `+clerk_test` fixtures only, never a real credential).

Two constraints shape the choice, both checked on 2026-08-02:

- You may sign in or out in the QA Edge profile when a check needs another account. Clerk allows one session per profile, so signing in replaces the current session. A scratch browser also works. Use separate profiles for two accounts at once.
- Prefer a seeded Clerk test account, even when the check only needs "some non-owner member". Every new anonymous visitor adds a user, a personal org, a workspace, and quota rows. Its token can be lost with the headless profile. The 2026-10-28 cleanup tombstoned approved old anonymous accounts but preserved four members of kept workspaces and their data. Do not delete those four as leftovers. Use the anonymous identity below only when the check is about anonymous users, or when no seeded account fits. The [qa-data](../../qa-data/SKILL.md) catalog lists the accounts and which workspaces each one reaches.

Hand the work back to the user only when a check needs a **real** account: the user's own data, a real credential, or an invite-by-email flow that needs a real address. That is the single step to ask a human for; everything around it you can still drive yourself.

## 1. Isolated browser for the second identity

Two accounts need separate profiles only if you use them at the same time. To keep the current QA Edge session, start an isolated headless browser:

```powershell
vp env exec pnpx playwriter session new --browser headless
```

That command worked on 2026-09-05 (Chrome headless, `state.page = await context.newPage()` then `goto`). The Playwriter docs say headless sessions may share one headless Chrome, so do not count on two of them keeping two signed-in accounts apart. For two accounts at once, use two Chrome for Testing browsers with separate `--user-data-dir` profiles (below); that worked on 2026-10-27.

If headless startup is unavailable on the machine, launch the installed Chrome for Testing yourself and attach over direct CDP. Put the profile in the task's personal AI folder (see AGENTS.md), never in the repo or `$env:TEMP`:

```powershell
$prof = "<personal AI folder>\<topic>-<YYYY-MM-DD>\qa-anon-profile"
$chrome = "$env:USERPROFILE\.playwriter\browsers\chrome-<version>\chrome-win64\chrome.exe"
Start-Process $chrome -ArgumentList @("--remote-debugging-port=9223", "--user-data-dir=$prof", "--no-first-run", "--no-default-browser-check", "http://localhost:5173/")
```

```powershell
vp env exec pnpx playwriter session new --direct 127.0.0.1:9223
```

Notes:

- `browser install` reports the exact installed path and version. Use that path; do not guess.
- The first page in that context starts at `about:blank`, where `localStorage` throws `SecurityError`. `goto` the app before reading any storage.
- This scratch browser is yours, so `bringToFront()` and screenshots are free. Never foreground or navigate the user's own tabs.

## 2. Let the app mint the anonymous user

Load `http://localhost:5173/`, wait a few seconds, then read the identity:

- `localStorage["app::auth::anonymous_token_user_id"]` is the `users` id.
- `window.Clerk?.user` stays `null`, which is the proof the context is really isolated.
- The app gives the new user its own default `personal` organization, so the app shell renders normally.

## 2b. The anonymous user is also the Free-plan fixture

A freshly minted anonymous user is a real non-paying payer, so it is the cheapest way to test any door that is closed to `Free`. Its auto-seeded snapshot carries the real Free product id in `subscription.productId` (`billing_db_ensure_anonymous_user_usage_snapshot`), so `billing_db_check_paid_plan` refuses it through the same `product.name === "Free"` comparison a signed-in Free user hits. It is the Free case, not the "payer with no billing state" case — do not use it to test that branch. It acts in its OWN default `personal`/`home` workspace, so no invite step is needed.

Do not try the other route — patching the signed-in account's `billing_usage_snapshots` row. It bricks the app; see the entry in `known-hazards.md`.

Upload plan gate, verified 2026-08-21 (both browser doors refuse with `File uploads need a paid plan`):

```js
const m = await import("/src/lib/app-convex-client.ts");
const membership = await m.app_convex.query(
	m.app_convex_api.organizations.get_membership_by_organization_workspace_name,
	{ organizationName: "personal", workspaceName: "home" },
);
// single upload
await m.app_convex.mutation(m.app_convex_api.files_nodes.create_upload_node, {
	membershipId: membership._id,
	parentId: "root",
	filename: "x.txt",
	contentType: "text/plain",
	size: 25,
});
// folder import
await m.app_convex.mutation(m.app_convex_api.files_nodes.create_upload_nodes, {
	membershipId: membership._id,
	parentId: "root",
	onConflict: "skip",
	items: [{ relativePath: "f/a.txt", contentType: "text/plain", size: 10 }],
});
```

The sidebar shows the same string in a sonner toast, but that toast is short-lived: one `allInnerTexts()` after a fixed wait misses it. Poll in a loop (40 × 250ms) and collect into a `Set`. Text writes are NOT plan-gated — `files_nodes_content.create_text_node` still succeeds for this user, which is the control that proves the refusal came from the upload gate and not from the identity.

## 3. Invite it into a workspace

For a normal owner-and-member check, use the QA Edge account and an existing member from the QA-data table. Check each membership before the test; no invite is needed.

The following `qa-browser` invite example is historical: that workspace was erased. Do not run it or replace its organization with a kept one just to follow this recipe. A task that needs a new anonymous member must first choose its exact allowed scope. The default `personal` organization refuses invites (`Cannot add user to default organization`). Historical owner-side call:

```js
const membership = await cx.query(api.organizations.get_membership_by_organization_workspace_name, {
	organizationName: "qa-browser",
	workspaceName: "home",
});
await cx.mutation(api.organizations.invite_user_to_organization_workspace, {
	organizationId: membership.organizationId,
	workspaceId: membership.workspaceId,
	userIdToAdd: "<anonymous users id>",
});
```

- The invitee lands with the `member` system role: `content.read` and `content.write`, and **no** `content.permissions.manage`. That is exactly the shape most permission refusals need.
- Each side reads its own membership with `organizations.get_membership_by_organization_workspace_name({ organizationName, workspaceName })`.
- Confirm the granted level per permission with `access_control.get_current_user_workspace_permission({ membershipId, permission })` — it takes the membership id, not org/workspace ids.
- The role display query has different args: `access_control.get_current_user_role({ organizationId, workspaceId })`. Passing `membershipId` there fails argument validation.

## 4. Content the second user can act on

A freshly minted anonymous user now gets an auto-seeded `billing_usage_snapshots` row (balance 1000, Free product, null Polar ids), so its **content** writes work with no unblock step — verified 2026-08-03: `files_pending_updates.upsert_file_pending_update` drafts succeed for the invited anonymous member. Still create committed fixture files as the signed-in owner; that stays the simplest path, and metadata work (create, rename, move, move to Trash, restore, share) was never credit-gated anyway.

Owner-side fixture calls:

- `files_nodes.create_folder_node({ membershipId, parentId: "root", path })`
- `files_nodes_content.create_text_node({ membershipId, parentId, path })` (an action, not a mutation). It makes an empty file. `replace_file_content` answers `Not found` on a collaborative file, so to give a fixture one line of text, turn collaboration off for that file first (seen 2026-10-10).
- `files_sharing.restrict_node({ membershipId, nodeId })` — folders only. A file answers "Only folders can have their own access limits..." A file is private when it sits in a restricted folder.
- `files_sharing.set_node_workspace_view({ membershipId, nodeId, enabled })` — "Everyone in this workspace can view". `enabled: true` works on folders only, and on an open folder it restricts it first. `enabled: false` still works on an old private file. A member whose role reads open files can then view it, and a guest cannot.
- `files_sharing.set_node_share_grant({ membershipId, nodeId, principal: { kind: "user", userId }, level: "read" | "write" | "manage" })` — `nodeId` must be the restricted node itself
- `files_transfer.accept_input({ membershipId, requestId, kind: "move", expectedSourceCount, sourceIds, targetParentId })` — append further input pages with `append_input`. Complete Move input starts in that transaction. Wait for `get` to report the final Activity and read the item results with `list_items`.

Live demotion recipe: `restrict_node` + `set_node_share_grant(level: "read")` on a folder the member could write demotes everything in it, and it applies reactively. To demote one file, put it in its own folder and demote that folder. If the folder is already restricted and the member has a direct grant on it, only lower that grant with `set_node_share_grant(level: "read")` on the folder: that is one mutation, with no window without access. A member who has access through their role keeps it. The demotion applies — run it as the owner WHILE the second user holds an open rename input, a drag source, or a writable diff tab to test permission-reactive UI (rename aborts itself, folder-view rows de-register as drag sources without a reload, editors flip read-only). Two gotchas, both verified 2026-08-03: the window between the two mutations has NO access, so the second user's open tab can fall back to `?nodeId=root` (see the demotion entry in `known-hazards.md`), and restricting renames the sidebar row to `<name> restricted`, which breaks name-based locators.

## 5. Clean up

- If you created an anonymous user for this check, delete that exact user from its own session with `app_convex.action(app_convex_api.users.delete_current_user_account, {})` — it is a Convex action, not a mutation. This also deactivates its memberships. Never apply this step to an existing kept member.
- Close the scratch sessions. If you launched Chrome for Testing yourself, close it and remove its `--user-data-dir` folder.
- Close only the tab you opened in the user's browser. Snapshot `context.pages()` URLs before opening it and compare after closing.

# Plugin Marketplace QA (install / uninstall / update)

The `qa-browser` and `f5-repro-org` fixtures used below were erased in the 2026-10-28 cleanup.
Those steps are historical recipes. Pick a kept fixture from [QA-data](../../qa-data/SKILL.md)
and read its exact permissions and plugin setup before running a step. Do not recreate the old tenant.

Recipes for driving the Plugins catalog and plugin detail pages. Selectors and behavior verified 2026-08-01 on the dev deployment.

## Naming trap

- `video` is the transcription plugin (auto-runs on video uploads, needs publisher secrets). `video-player` is the file-view player plugin. The catalog card titles ("Video" vs "Video Player") look alike — confirm the route name before installing. When unsure, read `name` in the plugin repo's `bonobo.plugin.json`.
- Detail page route: `/w/<org>/<workspace>/plugins/<pluginName>`.

## Page readiness

After `goto`, the SPA renders a bootstrap shell ("Preparing organization") first. Wait for real content, not a fixed timeout:

```js
await state.page.goto("http://localhost:5173/w/personal/home/plugins/video-player", {
	waitUntil: "domcontentloaded",
	timeout: 45000,
});
await state.page.getByText(/^Version \d+\.\d+\.\d+$/).waitFor({ timeout: 30000 });
```

Wait for the version **line**, not for the word. The bootstrap shell can already contain the string `Version` before the detail page renders, so `innerText.includes("Version")` resolves early and the reads that follow answer `null`. Hit again 2026-09-03 with a fixed 2500 ms wait, which fails the same way for the same reason.

These in-script waits exceed the CLI's default 10s execute timeout. Size the CLI flag above the longest in-script wait (for example `--timeout 50000`), or split the `goto` and the readiness poll into separate short calls.

Read install state from the page text: the detail page shows `Installed` plus a `Version x.y.z` line, and the action button is `Install`, `Update`, or `Uninstall`.

## Plugin setup and management access

The Plugins catalog has a `Plugin setup access` region for the organization owner. This includes
the default personal/home workspace, which has no Edit workspace action. Use the visible
`Who can install plugins` control. Its choices are `Owner only`, `Selected people and roles`, and
`Everybody in this workspace`. `Save plugin access` stays disabled until the draft changes.
With `Selected people and roles`, the add field is the shared picker `Person or role to add`
(`role="combobox"`, the same `PrincipalPicker` as the Share dialog, without apps): click it or type to
open the menu, pick a person or role, then press `Add to access list`. People come from the server
search, 20 per page. The owner shows as a disabled `Owner` row and listed principals as `Added`.

An installed plugin's detail page has a separate `Plugin management access` region for its
managers. Its control is `Who can manage this plugin`. The owner always keeps access. Workspace
setup access and one installation's management access are separate settings.

For an ordinary member, check the real catalog and detail page in a separate seeded-account
browser. The owner bypasses these checks. The public catalog can stay visible while Install,
configuration, secrets, and history remain hidden. `get_workspace_install_access` returns only
that member's install result; its private mode is null and its principal list is empty.

Locate the catalog with `.RoutePlugins`, its search by `Search plugins`, and the setup panel with
`getByRole("region", { name: "Plugin setup access", exact: true })`. Check the visible owner and
member states, then run the route accessibility screen. Read stored settings after a save; a DOM
change alone does not prove it saved. Use an existing fixture and record its original settings.

Install dialogs can also contain configuration YAML, Mount folders, and Run as controls. Read the
current version's visible consent fields. The older simple-dialog recipe below is not a control
count for every plugin.

## Personal file permissions

An installed plugin's detail page has a `My file permissions` region. Use
`getByRole("region", { name: "My file permissions", exact: true })` to scope the flow.
Read the person's current consent with `plugins_access.list_my_file_grants` before changing it.
Reuse a saved item from the QA catalog. New installations and installations switched to personal
access use these choices. Older installations still show the note that these choices are not in use.

- With `File or folder`, fill `File or folder path`. Save stays disabled until `Use this file: <path>` or
  `Use this folder: <path>` is clicked. An unknown path shows a visible error after blur.
- With `Whole workspace`, the path field disappears and Save needs no saved item.
  The help says future open files are included and restricted folders need separate permission.
  Read back `rootNodeId: null`. Do not treat a saved folder named `/` as workspace consent.
- Choose `Can view` or `Can edit`, then Save.
  Wait for `Your file permission was saved. The change is pending.` before reading the stored result.
  The feedback receives focus.
  Wait for `Current: Can view` or `Current: Can edit` to prove the worker applied the choice.
- Find Remove by its full name, `Remove permission for <path>`. After removal, the feedback
  receives focus and the history row shows `Unavailable item`, `Current: No access`, and its
  end reason. Read back `open: false`, `appliedLevel: null`, and null path/kind. Keep this history.
  Workspace history keeps `Whole workspace` and path `/`; its Remove name is
  `Remove permission for whole workspace`.
- Check the chosen item's scope fields return to their starting state after removing a new
  test consent. Do not remove a permission that existed before the test.
- On a narrow screen, use `Minimize sidebar`, then restore it with `Expand sidebar` afterward.
  The accessibility screen flags each radio's hidden 1px input. Check the enclosing
  `label.MyRadioButton` instead: it owns the visible click target. Also test keyboard Space.

Verified with Save, Edit, Remove, persisted readback, and a 390px viewport on 2026-11-05.
The workspace choice also passed keyboard Space, Tab into the level group, ArrowRight
to Can edit, and the 390px layout check on 2026-11-05. The two radio groups stay separate.

Whole workspace Save, View/Edit readback and Remove passed on 2026-11-06 in
`chitchat-qa/xfer-qa-0914`. Check a folder created after consent too. Workspace
Trash returns the real null area; follow its cursor even after a full one-row page.
Restricted rows stay locked, and entry stays 403. Removing consent keeps the
Whole workspace history label and makes dependent Files and Trash reads refuse.

After an installation switches to personal access, open a fresh plugin frame. Its old token must
refuse new Files work with 403 because it lost its Files scopes. Revoking the session gives 401.
Check these as separate cases. Keep captured tokens only in Playwriter memory and remove capture listeners.
Use `path` for ordinary `files/list`, and `folderNodeId` for `files/trash/list` folder mode.
A folder selected while already in Trash uses folder mode. To check a positive area list, select an
active restricted folder. Area eligibility follows the background worker; see the
[Trash areas spec](../../public-api/SKILL.md#trash-areas).

After removing test consent, use the same token again: reads that depended on that consent refuse,
while `files/trash/areas` still returns 200. Expect no areas only when no other eligible consent
remains. That control proves the refusal came from lost access. Revoke only the test sessions
afterward, check 401, clear captured tokens, and leave the QA tab open.

Verified on 2026-11-05 with Gallery in `chitchat-qa/xfer-qa-0914`.

If a request listener misses the frame token, the signed-in app can call
`plugins_ui.mint_page_session({membershipId,pluginName})` for a separate test session.
Keep its token only in Playwriter memory. Revoke that exact `sessionId` through
`plugins_ui.revoke_ui_session`, verify 401, then clear the token. This does not
replace checking that the real plugin page loads. Verified on 2026-11-06.

For root upload consent, read the saved output as well as the Activity result.
Check the run's personal pair and call records. A succeeded Activity alone does
not prove that the outside service or saved text is correct. Use
`r2.create_signed_download_url` for collaborative output text; keep the URL in
page memory. Reuse the [upload fixtures](../../qa-data/references/inventory.md#plugin-output-read-only)
for read checks. Creating fresh uploads starts paid work.

For Video Player, the Files view picker is a combobox named `View: File details`.
Choose its `Video player` option, then check the fresh frame's video ready state,
duration and error. Test Space on the native video control and verify time moves.
Restore any temporary mute. Gallery lazy media may need the tab in front before
checking loaded image sizes. Verified on 2026-11-06.

## Install / update / uninstall

- **Read the installed version before you QA anything.** Publishing a version does not upgrade an
  installation — nothing does, until someone clicks `Update`. On 2026-09-01 the QA org still ran
  council 0.2.2 a day after 0.2.3 became `isLatest`, so a Council check there was measuring the old
  plugin and reading as a pass. The detail page shows `Installed version x.y.z` under the version
  heading whenever the two differ; from the CLI, compare `plugins_workspace_installations
.pluginVersionId` with the `isLatest` row for that name. The consent modal on the update names what
  changed — for 0.2.3 it flagged `https://council.bonobo-senate.com` as a new UI outbound origin.
- Install: click `Install` (`exact: true`), then the consent modal's `Accept and install`.
- Update: click `Update` (`exact: true`), then `Accept and update`. Match `/Accept and (install|update)/` when the flow may be either.
- Uninstall: `Uninstall` (`exact: true`) applies immediately — there is no confirm dialog.
- The `plugins_manage` rate limiter is a token bucket (capacity 2, ~6/min). Space install/uninstall/update mutations ~15 seconds apart, or the next mutation fails.
- Before clicking, check that no open dialog backdrop covers the page. The org/workspace switcher is a frequent blocker — close it with its own `Cancel`. Do not treat `querySelector('[role="dialog"]')` as proof a dialog is open (see `known-hazards.md`: many dialogs stay mounted while closed).
- **Post-update tell (verified 2026-08-25):** the `Installed version x.y.z` line renders only while the installed version differs from the latest. After a successful update it DISAPPEARS — a poll waiting for `Installed version <new>` never resolves and reads like a hung update. Assert instead on the consent modal closing plus the `Update` button being gone (only `Uninstall` remains), then confirm from the CLI: the workspace's `plugins_workspace_installations` row flips `pluginVersionId` to the new version id, and the plugin frame's URL / `.PluginsUiFrame` src carry that id (`/plugins-ui/<versionId>/...`).
- **Consent modal audit anchors (verified 2026-08-25):** the dialog is `.RoutePluginsPluginConsentModal` (audit by that class, never `[role=dialog]`). Accessible name comes from the `MyModalHeading` via `aria-labelledby` — `"<Install|Update> <displayName>"` — and the description from `MyModalDescription` (`<name>@<version> · <publisher>`). Its 3 controls are `Cancel`, `Accept and <install|update>`, and `Close`. Initial focus lands on `Cancel`; `Escape` closes and returns focus to the page's `Install`/`Update` trigger. The capabilities list always shows the FULL grant surface; the consent diff renders only as `new` badges on added rows (`consentDiff` in `$pluginName.tsx`), so for an update with no new grants the pass condition is zero badges in `.RoutePluginsPluginConsentModal-item` — there is no "no new permissions" sentence. Each capability row keeps the raw manifest id in its `title` attribute.
- **`Accept and install` / `Accept and update` stay disabled for a plugin with `plugin.schedule.run` until the run-as box is ticked.** Click the label text `Allow this plugin to run as me while I am signed out.`; its 1px input is covered. Seen on install too (T3 Code 0.1.0, 2026-11-21), not only on update.
- **A new version or a new plugin needs the organization policy first.** The hero `header.RoutePluginsPluginHero[data-organization-policy]` reads `needs_approval` (Update disabled, "Needs your organization owner's approval.") or `blocked` (Install disabled, "Your organization does not allow this plugin."). Allow it in the policy modal (`app-map.md`). After you close the policy modal with Escape, the org switcher is still open behind it and its backdrop eats the next click on `Update`; close the switcher with its own `Cancel` first.
- **Access change notices row (verified 2026-10-25, Chitchat 0.8.11 to 0.8.12):** a version that declares `workspace.access.changed` shows an `Access change notices` heading in the consent modal with `Bonobo Senate will notify <origin> when workspace access changes. The notice holds no member data.` An update that adds or changes that origin marks the row `new`. The audit of the modal reported 7 controls and no findings. After the update, read the receiver doc (see the access-notice recipe in `chitchat.md`).

## Publisher pages

After a successful publish, the publisher card turns into a link to the plugin detail page. The `Publish` button for a republish lives on the detail page, not on the card.

The claim form's submit button is named `Claim` (`exact: true`) — there is no button named "Claim repository".

**A timed-out click on `Publish reviewed commit` or `Accept and update` usually landed (verified 2026-10-22, image 0.3.5 and video 0.3.6).** Playwright's `locator.click` reported a 3 s timeout on both buttons, but the publish and the update had already started. Do not click again. Read back first: `lastPublishAttempt` on the repository row for a publish, and `Version x.y.z` on the detail page for an update. A plain DOM `button.click()` from `page.evaluate` returns at once and avoids the timeout. Both publishes took under 10 seconds, not the 60–120 s noted below.

**Publish from the detail page when the QA Edge profile IS signed in as the claim owner (verified 2026-09-09, Council 0.2.14).** Open `/w/<org>/<ws>/plugins/<name>` on an owned tab and wait until the page lists versions (the hidden `Publish reviewed commit` button of the mounted-while-closed dialog shows up first; wait for `Publish <owner>/<repo>` and `Uninstall`). Click `Publish <owner>/<repo>` (regex, not `exact`), wait until the dialog text carries `Current default-branch HEAD<sha>`, fill the `Reviewed commit SHA` textbox with that exact SHA, click `Publish reviewed commit`. The dialog shows `Publishing...` for about two minutes while the review runs and then closes with no toast; prove the publish with a registry readback (`plugins_versions` row for the new version: `sourceStatus ready`, `reviewStatus passed`, `sourceCommitSha`), then the detail page shows `Update`. The update consent modal lists the FULL capability set and a service-account grant picker (`Workspace`, `Can view`, `Add reviewed grant`); an ordinary update needs no grant, so leave the picker alone and click `Accept and update`.

**Read-only needs its own plugin grant and Can edit.** Creating a Read-only file, changing its flag, or using `force: true` needs the accepted `workspace.files.manage-read-only` capability and current Can edit at each affected item or direct parent. Can manage alone does not grant this capability. Check the plugin version, consent and current file access before testing these calls. Force keeps the flag and never bypasses Share.

**Publish when the QA Edge profile is signed out of Clerk (verified 2026-08-25).** Only the claim owner sees `Publish` on the detail page. An anonymous tab minted in that profile cannot publish. Do not sign the user into Clerk there. Use the Convex CLI recipe in `snippets.md` with `--identity` whose `external_id` is the claim's `ownerUserId`. First read the candidate HEAD. Check that exact SHA through an independent source, then pass it to `plugins:publish_version` as `expectedSourceCommitSha`. That path still reviews, uploads to R2, and marks the version `ready` / `passed`. After it returns a `pluginVersionId`, wait until `sourceStatus` is `ready` and `reviewStatus` is `passed` before installing. A publisher-rate-limit wait is not needed when the installer is a different user than the publisher.

A CLI `install_version` does not refresh an already-open plugin frame. Reload the plugin page tab, then wait for `/plugins-ui/` again. Verified 2026-08-27 on Council after upgrading `0.2.0` to `0.2.1`.

**Publish confirmation dialog anchors (fresh build, verified 2026-08-30 on the redeployed Pages host).** The detail-page Publish button's accessible name is `Publish <owner>/<repo>` (aria-label), so `getByRole("button", { name: "Publish", exact: true })` matches nothing — use the full name or a non-exact match. Clicking it opens `.PluginsPublishSessionProvider` (the dialog is rendered by the session provider in `src/components/plugins-publish-session.tsx`, so the class carries the provider's name, not the button's): heading `Publish <owner>/<repo>`, a read-only "Current default-branch HEAD" SHA (from `get_publish_candidate_head`), a `Reviewed commit SHA` textbox, `Cancel`, and `Publish reviewed commit`. The modal is MOUNTED WHILE CLOSED, so its `Publish reviewed commit` button appears (hidden) in DOM dumps before any click — check visibility before concluding the dialog is open. `Cancel` closes it without any mutation; the preflight HEAD read is safe. **The QA Edge profile cannot reach this button at all**: it is signed in anonymously, and the publisher route answers anonymous visitors with the `.RoutePluginsPublisherSignIn` gate, so there are no repository cards. Every claim in the dev database belongs to the user's own Clerk account, which an agent must not sign into. To drive the dialog, sign in as a `+clerk_test` account in a scratch browser (`clerk-test-accounts.md`), claim any unclaimed public repository URL — `claim_repository` checks no GitHub ownership — drive the dialog, then Remove the claim. Space the claim and the remove about 15 s apart for the `plugins_manage` bucket. Also: on the Pages host every deep-link document request logs `Failed to load resource ... 404` in the console — that is GitHub Pages' 404.html SPA fallback booting the app, not an app error.

**The GitHub Pages host can serve a frontend older than the deployed backend, and its Publish button then cannot publish at all.** Verified 2026-08-30: the deployed bundle predated the SHA-confirmation dialog, so `Publish` called `plugins:publish_version` with only `{repositoryId}` and the backend refused with `ArgumentValidationError: missing expectedSourceCommitSha` — no dialog ever opens, the page shows nothing (the error is only in the console), and the click itself LANDS, so a focus+Enter "retry" just logs a second refused attempt. Arg validation runs before the handler, so these refused attempts publish nothing. Recovery: the signed-in CLI recipe above (`plugins:get_publish_candidate_head` → verify the SHA independently, e.g. `git ls-remote` → `plugins:publish_version` with `--identity` on the claim's `ownerUserId`). The update/consent flow on that same stale frontend works fine.

**Checking where keyboard focus lands after a publisher card disappears (verified 2026-09-04, dev host, `qa.perm.owner+clerk_test` in a scratch Chrome).** Two flows, both provable without publishing anything real.

_Removal._ Tab from `Publish <owner>/<repo>` to `Remove claim on <owner>/<repo>`, press Enter, then wait for the card node itself instead of a label: `waitForSelector(".RoutePluginsPublisherUnpublishedCard", { state: "detached" })`. Read `document.activeElement` right after — it must be the claim field (`input[placeholder="https://github.com/owner/plugin-repo"]`). For the "do not steal" case, park focus on the `Claim` button while the removal is still in flight (the button needs a non-empty URL to be enabled); focus must stay there. The route now repairs this from a ref cleanup on the card, so it works even though the Convex subscription, not the click, removes the card.

_Publish replacing the card while the dialog is open._ A bogus repository URL is useless here: `get_publish_candidate_head` fails, the app toasts and CLOSES the session, so no dialog stays open. Claim a real unclaimed public repository instead (`https://github.com/octocat/Hello-World`, `.../Spoon-Knife`), open `Publish <owner>/<repo>` and let it reach the `Reviewed commit SHA` step, then flip the card from the CLI with the fixture recipe below — `plugins:upsert_plugin` while the dialog is already open, then `plugins:finalize_plugin_version`. Only `sourceStatus: "ready"` decides `readyVersions`, so `reviewId: null` with `reviewStatus: "passed"` is enough and no review row is needed. The card behind the dialog turns into a gallery card; press `Escape` and read `document.activeElement`. It must be the claim field. If it is the `qa-browser/home workspace content` region instead, the route lost its `setRouteFocusTarget` registration — that region is the workspace-level fallback in `plugins-publish-session.tsx`.

Cleanup for both: `plugins:hard_delete_plugin_from_registry` until `done: true` (it also removes the publisher claim), then `plugins:clear_plugin_registry_deletion_fence` per name — the hard delete leaves the fence row behind on purpose and a leftover fence blocks that plugin name forever. Check `plugins_publisher_repositories` and `plugins_registry_deletion_fences` are back to their pre-run rows.

## Publishing a QA fixture plugin without GitHub

When a check needs a plugin with an arbitrary manifest (for example specific `secrets[]` declarations), publishing through GitHub is overkill. Claim a fake repository URL through the publisher UI as the signed-in user, then register the version with the operator-invokable internal mutations from the CLI (see the CLI recipe in `snippets.md` for the command wrapper and the JSON5 args syntax):

1. In the browser, claim a unique URL like `https://github.com/<user>/qa-health-<date>` with the `Claim` button.
2. Read the new claim's `_id` and `ownerUserId` back with `convex data plugins_publisher_repositories` — do not trust an older seeded claim, the owner differs.
3. Run `plugins:upsert_plugin` with the manifest fields (pass `createdBy` = the claim's `ownerUserId` so publisher-tier rules match), then `plugins:finalize_plugin_version` to flip it `ready`.
4. Cleanup: uninstall from every workspace, then run `plugins:hard_delete_plugin_from_registry "{pluginName:'<name>'}"` repeatedly until it returns `done: true`, and check the claim is gone from `plugins_publisher_repositories`.

## Checking an UNPUBLISHED plugin build in the real frame

Verified 2026-08-24 on Chitchat. Publishing is gated, so a working-tree build has to reach the
browser some other way. There are two doors: the app's dev override (simplest; needs one Convex
variable to give the page working data) and swapping the served bytes at the published URL (exact
production CSP and headers).

**The app's own dev override gives the page working data by itself since SDK 0.11.0.**
`VITE_PLUGIN_UI_DEV_VERSION_ID` + `VITE_PLUGIN_UI_DEV_ORIGIN` in `packages/app/.env.local` really do
point one plugin's frame at a local dev server, and the bridge hands that frame its session token
together with its plugin-session JWT, so the frame's own Convex client authenticates from the init
message. A frame on an SDK older than 0.11.0 exchanges the token at the **asset** origin's
`/plugins-ui/session-jwt` instead, which is same-origin only for a published bundle. From a dev
origin that POST is cross-origin, and the route refuses it on purpose (`plugins_ui.ts`: it must
never gain CORS headers). Such a frame loads and shows its access-ended state: fine for markup, CSS
and layout, not for anything that reads plugin data.

For that older SDK, set the matching Convex env var once per dev deployment:
`convex env set PLUGINS_UI_DEV_EXCHANGE_ORIGIN http://localhost:5174` (the same bare origin as
`VITE_PLUGIN_UI_DEV_ORIGIN`). The exchange then accepts exactly that origin, answers its preflight,
and the frame's own Convex client authenticates. Unset the variable to return to production
behavior. The published-URL swap below still matters when you need the real CSP or want to check
the page under production's exact response headers.

**Swap the bytes at the published URL instead.** The frame keeps the asset origin, so the exchange,
the capability consent, the version binding and session revocation all behave exactly as in
production — only the body of the frame's own navigation response changes.

That last word matters: `page.route` sees the frame's navigation request and **nothing else**. The
`assets/index.js` and `assets/index.css` requests the frame makes next are subresources of an
out-of-process iframe and never reach the handler, so serving a working-tree `index.html` leaves
the published bundle running behind it, silently (`known-hazards.md`). Inline both assets into the
served HTML instead.

1. Build the plugin, then serve `dist/frontend` with a plain static `node:http` script. Do **not**
   use the plugin's Vite dev server: it transforms those files (see `known-hazards.md`).
2. Read the published response headers once with `curl -D -` and copy the `content-security-policy`
   verbatim into the runner, so the frame runs under the real policy. Add one thing to it: the
   `sha256-` of the inline script, hashed over the exact bytes placed between the tags. Do not add
   `'unsafe-inline'`, which would run the frame under rules the real one does not have.
3. Install `page.route` on `/plugins-ui/<versionId>/` **before** the tab ever opens the plugin page
   — once the out-of-process frame is attached, `page.route` fails and only `session reset` clears
   it (`known-hazards.md`). Fetch the bodies into memory first and `route.fulfill` from there;
   never `route.fetch()`. Record every request the handler saw in `state`, so a swap that was never
   asked for is visible instead of being read as a load that went fine.
4. Prove the swap took, rather than assuming it: pick a string that exists in the working-tree
   bundle and not in the published one, and read it back **from the browser**, not from disk. A CSS
   selector is the cheapest proof, because the CSSOM answers directly:
   `[...document.styleSheets].flatMap((s) => [...s.cssRules]).map((r) => r.selectorText)`.

When inserting asset text with `String.replace`, use a callback: `() => scriptTag`.
A replacement string treats dollar sequences in the bundle as instructions and can
change its bytes. Normalize script line endings to LF before hashing and inserting;
HTML parsing also normalizes them. Check the frame's console for CSP refusals before
testing its controls. Verified 2026-11-06.

**The same route can shrink a cap so a limit is reachable.** A "you are seeing only the first N"
notice normally needs N+1 documents. Patching the served bytes — `limit: 100` to `limit: 3` —
reaches the same code path with five. Assert on the anchor being unique before replacing it, and say
in the report that the cap was patched. The same trick gives a real break-on-purpose: serve the
bundle again with the fix's own line reverted and watch the notice disappear while the data is
unchanged.

The old `chitchat-slack-planning-2026-08-23/runners/swap-plugin-bundle-v3.js` scratch
runner is no longer available. Save a new runner in the current personal task folder
and follow the steps above.

## Manage secrets dialog

Two ways in. An **installed** plugin that declares `plugin.secrets.read` (`video` does,
`video-player` does not) gets the `Workspace secrets` panel. The plugin's **publisher** always gets
the section and a usable `Plugin secrets` panel, with no installation and no `plugin.secrets.read` at
all — and since the QA account publishes the first-party plugins, that is the common case here. When
both apply the dialog grows a `Secret scope` tab list, and the per-row delete reads
`Delete plugin secret <NAME>` on the publisher tab. The panel is `.RoutePluginsPluginSecrets`; open
the dialog with the `Manage secrets` button.

Inside the dialog the Name field is `input[placeholder=OPENAI_API_KEY]` — the placeholder is a
literal example, not the stored secret. Scope with `locator(".RoutePluginsPluginSecretsModal")`, then
`getByRole("tabpanel", { name: "Workspace secrets" })` when both scopes show; many dialogs stay
mounted while closed on this route.

Every change is staged until **Save** (like the Convex dashboard's environment variables page). `Add`
and a `.env` paste add rows that read `Will be added when you save`. `Delete workspace secret <NAME>`
only marks the row (`Will be deleted when you save`, name struck through), and its button becomes
`Keep workspace secret <NAME>`. `Change the value of <NAME>` fills Name and focuses the Value field;
type a value and press `Add` to stage a replacement (`Keep the current value of <NAME>` undoes it).
The footer shows `N unsaved changes`, `Discard`, and `Save`; match those two with `exact: true`,
because a plain `name: "Discard"` matched 3 buttons. Discard moves focus to the panel. Closing
the dialog drops staged changes, so close and reopen to prove nothing was stored. Real secrets live in
`personal/home` (PDF plugin): stage a delete of one only to undo it, and save only `QA_*` names.

To drive the `.env` paste, dispatch a synthetic paste on the Name field. It reaches the app's own
`onPaste` handler, and it avoids the clipboard, which `page.evaluate` cannot write (see
known-hazards):

```js
await panel.getByRole("textbox", { name: "Name" }).evaluate((input) => {
	const data = new DataTransfer();
	data.setData("text", "QA_STAGED_A=one\nQA_STAGED_B=two\n");
	input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
});
```

Save reports `Workspace secrets saved` only as a toast. Read `[data-sonner-toast]` in the **same**
execute call as the click, and keep that call's waits well under the 5 s timeout.

## Minting a plugin_ui token for API checks

A file view's `plu_` token never appears in main-frame network traffic — `page.on("request")` on the
host page captures nothing, because the host mints the token over the Convex websocket and hands it
to the sandboxed iframe. To exercise the token directly, mint one through the app's own authenticated
client (this runs as the signed-in user, so it is a user path, not a bypass):

```js
const { app_convex, app_convex_api } = await import("/src/lib/app-convex-client.ts");
const { app_fetch_main_api_url } = await import("/src/lib/fetch.ts");
const membership = await app_convex.query(app_convex_api.organizations.get_membership_by_organization_workspace_name, {
	organizationName: "personal",
	workspaceName: "home",
});
const views = await app_convex.query(app_convex_api.plugins_ui_installed.list_file_views, {
	membershipId: membership._id,
});
// An action since 2026-09-02: the mint signs the plugin-session JWT, which a mutation cannot do.
const minted = await app_convex.action(app_convex_api.plugins_ui.mint_file_view_session, {
	membershipId: membership._id,
	pluginName: views[0].pluginName,
	fileViewId: views[0].fileViews[0].id,
	fileNodeId: "<a node whose contentType the view declares>",
});
```

`membershipId` is not readable from the DOM; this query is the way to get it. `/api/v1/files/read`
takes a **path**, not a node id, so a cross-file check is `body: { path: "/README.md" }`.

## Driving `/api/v1/plugin-data/*` with a user API key

The plugin-data routes are the cheapest way to check plugin-data behaviour end to end, because a user
API key reaches them without a plugin run. Mint one on the API-keys route with the scopes `plugin_data:read` and
`plugin_data:write` (see `app-map.md`), then call the route from page context so the request comes
from the app origin:

```js
state.convexHttp = "https://<deployment>.convex.site"; // VITE_CONVEX_HTTP_URL in packages/app/.env.local
state.pdWrite = async (key, body) =>
	await state.page.evaluate(
		async (a) => {
			const r = await fetch(a.origin + "/api/v1/plugin-data/write", {
				method: "POST",
				headers: { Authorization: "Bearer " + a.key, "Content-Type": "application/json" },
				body: JSON.stringify(a.body),
			});
			return { status: r.status, body: await r.json() };
		},
		{ origin: state.convexHttp, key, body },
	);
```

What a user API key can and cannot reach, so a check is not designed around an impossible refusal:

- The body **must** name `installationId` for a user API key, and the installation must have accepted
  the matching `plugin.data.*` capability. Omitting it is a 400 `installationId is required for an API
key`; the plugin token kinds carry their own installation and are refused for naming a second.
- Read the installation id on the plugin's page from `[data-installation-id]` (the "Installation ID"
  row under the header). Without a browser, use `vp env exec pnpx convex data
  plugins_workspace_installations`.
- Ordered writes (`/write-versioned`, `/delete-versioned`) and reservations (`/reserve`) require a
  `plugin_service` principal. A user key gets 403 `Permission denied`, never a conflict, so a 409
  check cannot be built from user keys alone: plain `/write` does not enforce writer ownership between
  two keys, and the conflicts that do exist need a document a service wrote first. A service grant
  needs the installation to declare `plugin.service.connect`.
- Revoking the key on the page takes effect immediately — the next call is 401 `Unauthenticated`.

Uninstalling the plugin drains its `plugins_data` and `plugins_data_usage` rows, which is the cleanup
step after this kind of check. Confirm with the dual-control counting rule below.

Checking tenant isolation and the uninstall drain needs a **second installation you own**, and the
signed-in account is the organization owner, so an owner-only run proves nothing about a refusal that
a permission check would have produced anyway. Build the second installation in a scratch workspace
instead of touching a pre-existing one, and never uninstall an installation you did not create:

1. Open the org switcher, `Create workspace`, name it (the submit-button collision in
   `known-hazards.md` applies). Read its id from `convex data organizations_workspaces`.
2. Go to `/w/<org>/<scratch>/plugins/<plugin>`, `Install`, `Accept and install`. Read the new
   installation id from `[data-installation-id]` on that page, or from
   `convex data plugins_workspace_installations` (the newest row).
3. Mint a second API key on `/w/<org>/<scratch>/api-keys`. Keys are per workspace, so this one cannot
   reach the first workspace's installation.
4. Cross-name the installations. Both directions answer `404 Not found` on read, write and list. The
   owner passes every permission check, so that 404 can only come from the installation-tenant check.
5. Write a few documents under the scratch installation, snapshot the row counts, then `Uninstall` it
   from its plugin page. The drain finishes in seconds: poll until the scratch installation has zero
   rows in all eleven installation-scoped tables the drain walks — `plugins_ui_sessions`,
   `plugins_data_reservations`, `plugins_data_append_replay_receipts`,
   `plugins_data_revision_tombstones`, `plugins_data`, `plugin_service_grants`,
   `access_control_permission_grants` (`resourceKind:
"plugin_scope"`), `plugins_data_scopes`, `plugins_data_released_scope_ranges`,
   `plugins_data_member_usage`, `plugins_data_usage` — and confirm the other installation's rows are
   untouched. Counting a subset passes while scopes, grants, or receipts survive.
6. Clean up: delete any QA documents under an installation you will keep, revoke both keys, and delete
   the scratch workspace through the switcher's `More actions for workspace: <name>` -> `Delete` (it
   deletes immediately, with no confirmation step). Do not call `/delete` for the scratch installation
   after uninstall; that installation and its plugin data are already gone.

The first accepted write **creates** a `plugins_data_usage` row for that installation, and deleting the
last document only zeroes it. A pre-existing installation may therefore keep one zeroed accounting row;
this is expected. Never call `drain_uninstalled_installation` to remove it from an installed or
pre-existing installation. That mutation does not check uninstall state. It deletes all twelve
installation-scoped tables listed above, including live `plugin_service_grants` and the plugin's
private scopes and their member grants. For QA that needs a zero-table
readback, create a scratch installation and uninstall it through the product flow.
Verified 2026-08-15.

## Upload fixtures for file-view QA

The sandbox cannot read repo or personal-folder files, so an upload runner must embed its payload. Generate the runner from a fixture with PowerShell, then run it with `-f`:

```powershell
$b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes("path/to/fixture.mp4"))
Set-Content runner.js ("const FILE_B64 = `"$b64`";`n" + (Get-Content -Raw upload-template.js))
```

In the runner, target the hidden file input on the `/files` route:

```js
const input = state.page.locator('input[type="file"][aria-hidden="true"]');
await input.setInputFiles({ name: "fixture.mp4", mimeType: "video/mp4", buffer: Buffer.from(FILE_B64, "base64") });
```

## Publishing a plugin from a repository, end to end

The publisher route is `/w/<org>/<workspace>/plugins/publisher`. Claiming and publishing are separate
steps. Claim the repository, then open the reviewed-commit dialog:

```js
await state.page.getByRole("textbox", { name: /GitHub repository URL/i }).fill(repoUrl);
await state.page.getByRole("button", { name: "Claim", exact: true }).click();
// The button's accessible name includes the repository, for example `Publish octo/new-plugin`.
await state.page
	.getByRole("button", { name: /^Publish / })
	.first()
	.click();
```

The app reads the candidate default-branch HEAD before it opens `Publish <owner>/<repo>`. Initial
focus is on `Cancel`. Paste the exact lowercase 40-character SHA shown under `Current default-branch
HEAD`. A wrong SHA shows an alert and keeps `Publish reviewed commit` disabled. The exact SHA enables
it.

Opening and filling the dialog is read-only. Do not click `Publish reviewed commit` in a live QA run
unless the release is approved. A safe routed-bundle fixture may hold the publish call open to check
the pending state. While it is pending, `Cancel`, `Close`, the SHA field, and the publish action must
be disabled. `Escape` and an outside click must not close the dialog, and keyboard focus must stay
inside it. On the plugin detail page, that pending publish must also disable Install/Update,
Uninstall, and Remove claim. A pending install or uninstall must disable Publish and Remove claim;
the active action's own control stays enabled so focus is not lost.

When a real release is approved, keep the final click in its own short eval and return immediately. A
publish takes 60–120 seconds, and an eval that polls for the result inside the browser crashes the
relay (see `known-hazards.md`). Read the outcome from the CLI instead — `lastPublishAttempt` on the
repository row carries `status`, `message`, `commitSha`, `artifactHash` and `reviewId`:

```powershell
vp env exec pnpx convex data plugins_publisher_repositories --limit 5
```

The plugin detail page shows the same thing in the release history, including the review verdict, for
example `data-probe@0.1.0 · published Aug 14, 10:32 AM · e0e7d066 · reviewed by gpt-5.4-mini · passed`.

**A publish that fails with a bare `Error` is often just the review timing out, and the retry works.**
Verified 2026-09-01 on Chitchat 0.6.1: the CLI `plugins:publish_version` printed only `Error`, and the
reason was on the repository row's `lastPublishAttempt` — `"Plugin review did not finish within its
time limit; try again"`. Re-running the exact same call published the version. So read
`lastPublishAttempt.status` and `.message` before concluding anything about the build, and do not
change the manifest or the commit between attempts. This is a different case from the rejection below,
which is deterministic per commit and must not be retried.

A rejection can land in ~5 seconds instead of the usual 60–120s publish: the mechanical dist gate
(`plugins_dist_review_mechanical_findings` in `packages/app/shared/plugins.ts`) runs before the AI
review, and its rejecting findings (dense escapes, huge base64 literal, `Function` constructor) use
the same `Plugin review rejected this version: ...` message shape on the card. The attempt row then
has `status: "rejected"` with `commitSha: null`. This is deterministic per commit — do not retry the
same HEAD. Known real-world trigger: a bundled dependency's `new Function("")` feature-detection
(Zod v4 `allowsEval`) trips the case-sensitive `\bFunction\s*\(` check. When reproducing a finding
against the repo's dist yourself, remember PowerShell `-match` is case-insensitive by default and
over-reports lowercase `function (` lines.

## Wildcard origins: consent, publish refusal, and checks (verified 2026-11-21)

Fixtures: Data Probe 0.6.0 (`outboundOrigins: ["https://*.ray-thurne-void.workers.dev"]`) and T3 Code
0.1.0 (`uiOutboundOrigins: ["https://*.t3coderelay.com"]`), both installed in `chitchat-qa/copy-qa-0922`.

- **Consent and Access anchors.** A pattern row is `li[data-origin-wildcard]` (empty value) with the
  entry text and a note span `Any subdomain of <base host>` (`.RoutePluginsPluginConsentModal-itemNote`
  in the modal). An exact origin row has no attribute and no note. A list with a pattern is followed
  by one `<p>`: "An entry that starts with *. covers every subdomain. Anyone who controls a subdomain
  there can receive these requests." The Access section uses `li.RoutePluginsPluginAccess-item` under
  the headings `Backend network access` and `Page and file view network access` with the same words.
  On an update, the pattern row gets a `new` badge when its exact string was not accepted before.
  Read the stored strings in `acceptedOutboundOrigins` / `acceptedUiOutboundOrigins`.
- **A bad pattern is refused in about 1 second, before review.** Publish shows the message in
  `p.PluginsPublishSessionProvider-error[role=alert]` inside the dialog, and the card shows `failed`
  with the same text. `lastPublishAttempt` has `status: "failed"`, `commitSha: null`, `reviewId: null`,
  and no `plugins_versions` row is made. Example message: "Wildcard origin https://*.amazonaws.com must
  be under a domain you control, not a public suffix or an unknown top-level domain." To test it live,
  push a commit that changes only the origin line in `dist/bonobo.plugin.json`, publish it, then
  `git revert` and publish the revert. Work in a scratch clone so a shared plugin checkout is not moved.
- **A private plugin repo publishes.** The import token read `raythurnvoid/bonobo-plugin-t3code` while
  private: the dialog showed its HEAD and the full publish passed.
- **Backend check (Data Probe page).** In the frame set `#outbound-url`, click `#run-outbound`, and
  read `pre#outbound-result[data-state]`: `done` with `output.status` (a number) when the origin is
  allowed, `refused` with `output.error: "Plugin fetch origin is not allowed"` when not. In
  `plugins_event_runs`, an allowed run has `apiCallCount 1` and a refused one `apiCallCount 0`. The
  fixture answers 404 to a GET on `/modern-basic`; that is still a numeric status.
- **Frame CSP check (any page frame).** In one `frame.evaluate`, add a `securitypolicyviolation`
  listener, `fetch` each URL with `AbortSignal.timeout(1200)`, record the new violations per URL, then
  remove the listener. An allowed host fails only as a network error (an unknown subdomain gives
  `ERR_NAME_NOT_RESOLVED` in the console) and adds no violation. The apex and other hosts add one with
  `violatedDirective: "connect-src"`. Read the frame's CSP with a same-origin
  `fetch(location.href.split("#")[0])` and `headers.get("content-security-policy")`, or `curl -D -`.
- **Installation ID row.** `code[data-installation-id]` holds the id and the button is named
  `Copy installation ID`. After a click its `aria-label` is `Copied` for a while, so a second locator by
  the old name finds nothing. `navigator.clipboard.readText()` works from the host page in the QA Edge
  tab and returns the id.

## T3 Code page (verified 2026-11-21, 0.1.1)

T3 Code 0.1.1 is installed in `chitchat-qa/copy-qa-0922`. Page:
`/w/chitchat-qa/copy-qa-0922/plugins/t3code/pages/t3code`. The fixtures (a fake target, two runs,
`/t3code/inbox`) are in the [qa-data catalog](../../qa-data/references/inventory.md).

- **State.** The page root has `data-t3code-state`: `needs-setup` (a `Set up` button), `blocked` (the
  member's key range is taken), `loading`, `ready`. Tabs are `role=tab` `Send`, `Runs`, `Automations`.
  The gear button `Setup` toggles the Setup panel; while it is open the tabs' content is gone, so press
  `Setup` again before you read run rows.
- **Run rows.** `li.run[data-run-status]` (`sending`, `sent`, `queued`, `unknown`, `failed`, `done`),
  chip `.chip`, result `.run-result`. A `<details>` row says where the run came from:
  `Sent from this page`, `File upload`, or a schedule.
- **Clicks in this frame can stall** on "waiting for element to be stable". Focus the control from
  `frame.evaluate` and press Enter (`keyboard.press` reaches the focused frame). Use `selectOption` and
  `fill` for form fields; they work.
- **The plugin client.** To call `plugins_data` doors as the member, walk the Preact tree from
  `#root._children` (or the React `__reactContainer$` key) to a node whose `props.client.context`
  exists. Then `client.convex.query(client.api.plugins_data.watch_documents, {...})`, or
  `client.fetchJson("/api/v1/plugin-backend/invoke", { endpoint, input })`.
- **A fake target fails cleanly.** `https://relay.t3.codes/v1/hooks/<16 digits>/<task>/<token>` with
  made-up parts: the relay answers `404 {"error":"hook_not_found"}` and the run ends `failed` with
  "T3 does not know this webhook. Copy the URL again." No desktop is needed for send, upload, schedule
  or results checks. Write a result with a personal API key (`plugin_data:write`) at the run's key in
  `results`; revoke the key after.
- **Upload runs need My file permissions.** Choosing an upload target in Setup is not enough. Without
  Can view on the upload folder, the event run has no `pluginStatus`, no run row appears, and only its
  Activity says "The plugin cannot read <path>. Choose this file or its folder in My file permissions."
  Allow about 10 s after the upload.
- **Schedule.** `Run now` on the plugin detail page queues a `schedule.interval.elapsed` run (event
  run `serializationKey "schedule"`). With nothing due it ends 204 with `apiCallCount 4` and writes
  nothing. An automation's first due time is its save time plus its interval (at least 15 minutes),
  and `automation_state` is not user-writable, so a due automation needs that wait.
- **Page tools.** In the page's agent panel (Agent mode), ask for `draft_prompt` with a target name.
  The chat shows `Page tool: T3 Code: draft_prompt`; the frame switches to `Send` with the target and
  prompt filled. Nothing is sent: check that no `send` event run and no new `runs` doc appear.
- **Prove a frame fix before publishing.** Build the changed page in a scratch copy with the plugin's
  own Vite config, then answer the published frame URL with `page.route` and the published CSP, adding
  only the sha256 of the new inline script. Check that the route saw the frame request and that the
  frame has the new script. Then the published bundle is the fix-off case and the swapped one the
  fix-on case. A route stays for the whole session; delete the session to drop it.

## MCP fixture plugin (Data Probe 0.3.0)

Data Probe 0.3.0 (`plugins/bonobo-plugin-data-probe`) declares one MCP server, `fixture`, and one
skill, `mcp-echo`. The server is the public fixture Worker
`https://bonobo-senate-mcp-fixture.<account>.workers.dev/modern-basic` (source in
`packages/mcp-fixture-worker`). It has the tools `echo` and `picture` and no sign-in. Convex dev runs
in the cloud, so a server on a laptop cannot be used for live MCP checks. Use this one.

Where it lives (verified 2026-10-11): published as `data-probe@0.4.1` and installed only in
`chitchat-qa/copy-qa-0922`. The `chitchat-qa` plugin policy allows `data-probe` up to 0.4.1. `personal/home`
stays on 0.2.1 on purpose, because every chat in a workspace with the plugin gets the fixture tools.
Reuse that installation. Do not install it in another workspace.

- **A new version needs the policy first.** The `chitchat-qa` policy allows each plugin only up to an
  approved version. A version that adds capabilities (0.4.1 added `workspace.files.read` and
  `plugin.schedule.run`) cannot be installed or updated until the org owner approves it in the
  policy dialog. This is an owner action, so log it in the qa-data inventory. Verified 2026-10-11.
- **Its service account needs workspace read to list a folder.** `files/list` on an unrestricted
  folder checks workspace read for a service account. A grant on that folder alone was not enough
  for the probe's list check. Give the `Data Probe` account a temporary workspace read grant for the
  check, then remove it. Verified 2026-10-11.

To set it up again (for example after a data reset):

1. Publish from the plugin detail page with the flow in the section above. Paste the submodule's
   pushed HEAD SHA. The publish takes about 2 minutes.
2. If the organization has a plugin policy, allow `data-probe` in the policy dialog first. A plugin
   the policy does not allow shows no `Install` button.
3. Click `Install` on the plugin hero. `locator.click` timed out there without landing. Clicking the
   button's bounding-box center with `page.mouse.click(x, y)` worked. The consent modal must list the
   `MCP fixture` server as "no sign-in", the outside-service warning, and the `mcp-echo` skill. Then
   click `Accept and install`. This modal is taller than the screen, so it scrolls inside; scroll
   `Accept and install` into view before the click. The `Service account` combobox can reuse the
   existing `Data Probe` account after an uninstall, so a reinstall adds no new account
   (verified 2026-09-28).
4. Read back from the CLI: the installation is `enabled` with `agent.mcp.connect` and
   `agent.skills.contribute` in `acceptedCapabilities`, and `plugins_mcp_servers` has one doc with
   `serverId: "fixture"` for that installation.

```powershell
vp env exec pnpm --dir packages/app exec convex data plugins_workspace_installations --limit 20
vp env exec pnpm --dir packages/app exec convex data plugins_mcp_servers --limit 20
```

Chat check for the skill: in a new chat in that workspace, ask the agent to read
`/.plugins/data-probe/dist/skills/mcp-echo/SKILL.md` with Bash. The reply must quote the skill body.

Chat check for the tools: ask the agent to call the fixture `echo` tool once with a run id and reply
with only what it returned. The reply shows an `MCP tool` card labeled
`data-probe · MCP fixture: echo` with the run id, and there is no approval step. A failed call card
shows the raw name `mcp__fixture__echo` instead of the label, because error parts carry no label.
That is expected. After an uninstall and a reinstall in the same thread, the model can repeat its
earlier "the tool is not available" answer. Say in the prompt that tools change between turns, and
it calls the tool again.

## Restore fixture plugin (Data Probe 0.5.x)

Data Probe 0.5.0 adds plugin Restore checks. It asks for `workspace.files.write` and
`workspace.files.restore`. 0.5.1 changes only the version number, so you can upgrade between two
Restore versions. Both live in `chitchat-qa/copy-qa-0922`. Fixtures: the qa-data inventory.

Page ids inside the frame (`/plugins-ui/<versionId>/dist/frontend/index.html`):

- Restore form: `#restore-node-id`, `#restore-archive-operation-id` (the delete stamp),
  `#restore-path`, `#restore-request-id`, `#restore-on-conflict`, `#restore-dry-run`, `#restore-force`,
  `#restore-wait-ms`. Buttons `#run-restore` and `#run-restore-after-wait`. Result in
  `#restore-result[data-state]`, job ids in `#restore-jobs [data-job-id]`.
- Job form: `#job-id`, `#job-cursor`. `#read-job-page` reads with the page token, `#read-job-backend`
  through a backend run. Result in `#job-result[data-state][data-job-status]`.

Setting a field with `el.value = ...` from `frame.evaluate` is enough; the page reads the fields on click.

Update steps that cost time (verified 2026-11-10):

- **A publish that fails at "could not measure its input" is a bad OpenAI key, not the plugin.** The
  review counts tokens first with `${OPENAI_BASE_URL}/responses/input_tokens` (`plugins.ts`). When the
  deployment's `OPENAI_API_KEY` answers 401, every publish fails the same way. Call that endpoint once
  with a tiny input and print only the status. Ask the user for a new key; never print it.
- **`Update` stays disabled until the policy allows the new version.** The hero's
  `data-organization-policy` reads `needs_approval`. Allow it in the organization policy modal first
  (see `app-map.md`).
- **`Accept and update` stays disabled until the run-as box is ticked again.** Its input is covered by
  `.PluginsRunConsent`, so a click on the input does not land. Click the label text instead.

### Queue a plugin Restore behind a person (no timing race)

Use the app's own Restore name-clash wait. It waits for a person, so the plugin job stays `queued`
as long as you need:

1. Owner moves the child to Trash (stamp D1), then its parent (stamp D2).
2. Owner makes an empty folder at the parent's old path.
3. Owner restores the parent with `files_nodes.unarchive_nodes`. With no clash choice, its run waits:
   `files_archive_runs.get` shows Activity `awaiting_input`.
4. The plugin restores the child by node id and D1. It answers 200, `isDone: false`, and one job id.
   `files/jobs/get` reads `queued`. Check that the plugin run ended before you go on.
5. Change what you want to test (a file choice, the installed version).
6. Owner answers with `files_archive_runs.resolve_conflicts` (`keep_both`). Read the job again.

A restored item comes back at its Trash path. That is the parent of its `archivedPath`. A parent
that was renamed or moved after the delete does not count. So after Keep both, the child lands in
the new empty folder, not in the renamed old parent. Put that empty folder **inside** a folder the
plugin may edit. If it sits at the root, the job fails with "Permission denied" for the right reason
and proves nothing about the queue.

Results on 2026-11-10: with no change the job succeeds 1 of 1. After the folder choice was removed
(Current: No access), it fails with "Permission denied" and the child stays in the Trash. A failed
job's read names the item that stayed in the Trash ("This item is still in the Trash..."). The path
shows only while the plugin can still read the item. A Whole workspace Can view choice is enough,
so remove that choice too when you check that names are hidden.

When the installation was updated to 0.5.1 while the job waited (step 5), the job failed with
errorCode `stopped`. Sending the same request id again from 0.5.1 returns the same job, already done.

### Refuse a plugin Restore for a member

The owner passes every check, so a refusal needs a second person: `qa.perm.member` in a scratch
browser ([second-user-fixtures.md](second-user-fixtures.md)). Use `/restore-refusal-qa` (qa-data).

- A file choice cannot be higher than the person's own level. With a read share, picking Can edit
  fails with "You cannot edit X. Ask for Can edit access first." So raise the share to write, let the
  member pick Can edit, then lower the share to read.
- After the share drops to read, the member's applied choice drops by itself to `Current: Can view`.
  The member's plugin Restore then answers "Permission denied" and makes no job.
- Control: raise the share to write again. The same Restore succeeds. Remove the member's test
  choices and set the share back to read after.

## Page agent tools fixture (Gmail 0.3.5 Mail page)

The Gmail plugin's Mail page is the fixture for page agent tools (`agent.page-tools`). It replaced the
separate Mail plugin, which was uninstalled and removed from this repo on 2026-10-19 (its registry
entry and GitHub repo stay). The page lists the `/emails` files the Gmail sync writes and registers five
tools: `open_email`, `list_drafts`, `create_draft`, `update_draft`, `delete_draft`. Since 0.5.0 it has
no `get_view` tool: the page sends what it shows with each chat message (`agent.view-context`, see
"View sharing check" below). Drafts are real Gmail drafts. No tool can send; only the member's
**Send** click does.

Where it lives (verified 2026-10-20): `gmail@0.3.5` is installed in `personal/home`. Pages:
`/w/personal/home/plugins/gmail/pages/gmail` (connection) and
`/w/personal/home/plugins/gmail/pages/mail` (Mail).

- **Drafts need "Allow drafts and Send" first.** The Gmail page shows `Drafts and Send: on/off`
  (`data-gmail-compose-status`). The button opens a Google link; finish it like Connect. On the
  callback page the finish code is `textarea#finish` (64 hex characters). The two 32-character `code`
  elements are the organization and workspace IDs. Copy the code into the Bonobo Senate frame in one script
  and never print it. Google shows "Google hasn't verified this app" (Testing mode): use **Advanced**,
  then **Go to … (unsafe)**. The consent line for the new scope reads "Manage drafts and send emails".
- **Clicks in this frame can hang.** `locator.click()` and `mouse.click()` sometimes stall at
  "performing click action". Click from page context instead:
  `frame.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.innerText.trim() === "Send").click())`.
  `locator.fill()` on the editor inputs works.
- **Send only to the user's own addresses**: `<synced account>` (the account the plugin syncs) and
  `<second account>` (the user's second account, also signed in to Gmail in this Edge profile;
  the user allowed it on 2026-10-20). The real addresses are not written in this repo; ask the user. Ask the agent for a reply with exactly that `to`. Check Gmail in
  a new tab: `https://mail.google.com/mail/u/?authuser=<synced account>#drafts` (and
  `#sent`). A reply draft shows in the same conversation.
- **Mail from another sender**: open
  `https://mail.google.com/mail/?authuser=<second account>&view=cm&fs=1&to=<synced account>&su=<subject>&body=<text>`
  and click Send from page context. To leave that compose page, set `location.href` in the page;
  `page.goto` to a `#search/...` URL stayed on the compose view.
- **New mail shows without a reload (0.3.2+).** The Mail page reads the sync status every 15 seconds.
  Since 0.3.4 it reads the newest folder again only when the status field `newestEmailAt` (the Gmail
  time of the newest saved email) grows, so backfill of older mail does not re-read the list. New rows
  go at the top. Inside one day, rows are in Gmail id order (newest first), not subject order.
- **List calls (0.3.5+).** Count them with a `page.on("request")` listener on `/api/v1/files/list`
  (read `postData()`), and remove it after. A fresh load makes three calls: the account and year
  folders (`kind: "folder"`) and one page of the newest month (`kind: "file"`, `order: "desc"`).
  Show more reads more pages of that month, or the next older month.
- **Locked emails and folders (0.3.4+).** A locked email row has `data-locked` and a `Locked` badge,
  and opening it shows a "locked in Files" message without a read. Skipped folders are listed in the
  note with `data-mail-locked-folders`; when the account folder itself is locked, that note is a
  `role="alert"`. Testing it live needs a second member and a restricted folder (see
  `second-user-fixtures.md`); the owner can open everything.
- **Read drafts back from the plugin backend**, not from Bonobo Senate: run
  `vp env exec pnpm exec convex data gmail_drafts` from `plugins/bonobo-plugin-gmail`. A row holds the
  subject and recipients only; the text lives in Gmail. A sent draft's row is deleted.
- **After Update, keep the Gmail or Mail page open.** An update makes Bonobo Senate refuse the sync's grant,
  but sync notices only at its next email write, which can be minutes later. It then waits with
  `press_reconnect_needed` (`next null`) until an open page renews the grant. Both pages check status
  while open (Gmail every 5 seconds, Mail every 15) and renew once per connection. To test the late
  case (0.3.3), open the page right after Update while sync is still `live`, then send an email from
  the second account: `gmail_accounts` goes `blocked` and back to `live` within about 20 seconds.
- **Something closes `localhost:5173` QA tabs in this Edge profile** (seen twice on 2026-10-20, not
  the Gmail tabs). A watch loop then reads a closed page and never finds its row. Check
  `context.pages()` when a watch ends without a result, and open a new tab.
- **The sent email syncs late.** The sync first skips the draft as `deleted_before_fetch`. The sent
  reply can take about 10 minutes to reach `/emails/…` (one retry pause). Read `messages_ledger` in the
  plugin backend to see it, without printing `gmail_accounts` token fields.
- **429s in the console are normal.** The list reads each email file to get its header, so it hits
  the files read bucket. `mail-retry.ts` waits and tries again. A row whose read still failed shows its
  file name (`2026-10-01 security alert …`) instead of sender and subject.
- **Big email fixture: `/emails/qa-mail-big-email-2026-10-19.md` (220,514 bytes).** Every real
  email in the mailbox is under 30 KB (94 emails on 2026-10-19), so this upload is the only email
  over the old 128 KB read cap. It sits at the `/emails` root, so the list does not show it. Open it
  through the agent: "Use the Mail page tool open_email with the path
  /emails/qa-mail-big-email-2026-10-19.md". The reader then shows `Paragraph 1800.` and
  `END-OF-BIG-EMAIL-MARKER`. Upload note: the Files sidebar input uploads into the selected folder,
  and `/files` reopens the last folder (`?nodeId=`), so check where the file landed.
- **Find file sizes from the page.** The Files folder table has no size column. Listen to
  `page.on("response")` for `/api/v1/files/list` while the Mail page loads: each item has `size`.
  Press `Show more` until it is gone to load the whole mailbox. Remove the listener after.
- **Long runners: use `playwriter -f <file>`.** `-e` with a multi-line script fails through
  `pnpx.cmd` ("batch file arguments are invalid"), and cmd strips double quotes from a joined line.
- **The composer is Tiptap, not a textarea.** `fill` on `textarea` finds nothing. Focus
  `.AiChatComposer-editor-content` from page context, then `page.keyboard.insertText(text)`.

Chat check (Agent mode, in the page's right panel): open an email, then ask the agent to create a
reply draft. The chat shows a `Page tool: Mail: create_draft` card.
Open **Drafts**: the row has an `Agent` mark, and the open draft shows `Edited by the agent`. Its
inputs hold the values the agent sent (read `input,textarea` values with `frame.evaluate`;
`innerText` does not show them). `ai_chat_ui_calls` in Bonobo Senate is empty again about 2 minutes
after the run: each call doc deletes itself 120 seconds after it is created. That is expected.

### View sharing check (Gmail 0.5.0, verified 2026-11-15)

1. Open the Mail page and open one email from page context. The chat shows no chip for this (removed
   2026-11-17), so the request body in step 3 is the only proof.
2. Start a new chat in the page's right panel (the panel opens the last chat, which may be the
   user's), then pick `Ask` in the `Chat mode:` combobox.
3. Add `state.page.on("request", ...)` for `POST` requests to `/api/chat` and keep `postData()`.
   The body field `pluginContext` holds `{ pluginName, kind, content }`. Remove the listener after.
4. Ask something only the view knows, for example "Without using any tool: which Gmail account and
   which folder is Mail showing, and can it write drafts?". The reply names them with no tool card.
   A question about the sender can still make the model `cat` the path it read from the view; that
   path in the Bash card is also proof that the view arrived.
5. Read back what was stored: export `ai_chat_threads_messages_aisdk_5`, `ai_chat_run_steps` and
   `ai_chat_threads` with `convex data ... --limit 60` into the task folder, and count strings that only
   the view text has (`Start of the email`, `Gmail account:`). Expect 0. The email body itself may be
   in a Bash card's output when the agent read the file, so do not search for body text.

## Triggering a plugin backend

Plugin backends run on `files.upload.completed`, and **a text upload does not trigger one**. An upload
whose name has a recognized editable-text extension (`.txt`, `.md`, `.json`, …) is converted into an
editable document, and `r2.ts` suppresses the plugin event on that path — only a stored blob dispatches,
and a blob a plugin service stored (a `plugin_service_storage_targets` row owns its asset) never does.
Use an image instead. A 1×1 PNG is enough and needs no fixture file:

```js
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const input = state.page.locator('input[type="file"][aria-hidden="true"]').first();
await input.setInputFiles({
	name: `probe-${Date.now()}.png`,
	mimeType: "image/png",
	buffer: Buffer.from(PNG_B64, "base64"),
});
```

Allow about 30 seconds after the upload: the R2 event, the conversion pass and the plugin dispatch are
all asynchronous. Then read `plugins_event_runs` to see whether the run happened and what it settled as.

`<owner>/bonobo-plugin-data-probe` is the fixture plugin for plugin-data QA — its backend writes one
document per upload and its page lists them. Its page still runs a hand-vendored pre-0.8.0 bridge
(`fetchJson` reads, none of the SDK data wrappers that 0.13.0 later deleted), and it works on the direct-Convex host — verified 2026-08-18
on 0.1.0 (`/w/personal/home/plugins/data-probe/pages/data-probe` renders "Recorded uploads (N)"). Do
not chase a "data-probe page hangs" report without re-checking it live.

## Council page smoke (page → Worker → Convex exchange)

The Council plugin page (`/w/<org>/<workspace>/plugins/council/pages/council`) proves the whole
service-connect auth chain: on load it POSTs to the Council Worker
(`https://council.bonobo-senate.com/api/meetings/list` since plugin 0.2.3), and the Worker trades
the page token for a service grant at Convex `/api/v1/plugins/service-grants/exchange`
(`plugins_service.ts`). An empty meetings list with no `role="alert"` is the pass signal.

- Capture the iframe's Worker calls with plain `state.page.on("request"/"response")` listeners on the
  HOST page, installed before navigating — Playwright page listeners see subframe fetches, including the
  sandboxed cross-origin plugin frame. No CDP session needed.
- The frame renders errors as a `role="alert"` with a `Retry` button. Read it with `frame.evaluate`
  (anchor the frame per the Gallery playbook).
- A first-open alert saying `Rate limit exceeded` is usually the host's `plugins_ui_session_mint`
  bucket (STRICT_WRITE: capacity 2, 12/min, keyed per user — the user's own open plugin tabs share it).
  Retry recovers in seconds; it is not a Worker or exchange fault.
- An alert naming the exchange (`Convex /api/v1/plugins/service-grants/exchange returned HTTP
401`) means the Worker reached Convex and Convex refused. The exchange 401s for: a Worker-side
  `COUNCIL_SERVICE_EXCHANGE_SECRET` that does not hash-match the publisher's service registration, a
  bad bearer, or a dead page token. Since the registration migration there is NO Convex env var to
  check: `plugins_service_registrations` stores only the SHA-256 hash of the registered secret, and
  the old `convex env get COUNCIL_SERVICE_EXCHANGE_SECRET` shape probe is gone with the env var. A
  value with an embedded or trailing newline can never match — HTTP headers cannot carry raw
  newlines and the presented value is hashed untrimmed — so on a stubborn 401, re-run
  `wrangler secret put` for the Worker secret rather than probing Convex (the 2026-08-15 incident
  was exactly a 2-line value: 43 chars + trailing `\n`).

## Council page: driving meeting creation

Drive the whole meeting loop with plain frame-handle clicks. Council 0.1.2+ renders every action as a
`type="button"` with an onClick handler, and the host added `allow-forms` to the plugin sandbox on
2026-08-16, so the dispatched-submit workaround in `known-hazards.md` ("Plugin UI frames: forms submit
in JS only") is needed only for an older plugin build served by a pre-fix host. Reach for it after a
click provably does nothing, not before.

- The create form's title field carries a React `useId` id (`P0-0`), not a stable `#meeting-title`. A
  guessed id selector never resolves and `fill()` burns the whole CLI timeout, which reads like a frozen
  frame. Use the label instead: `frame.getByRole("textbox", { name: /Meeting title/i })`. Enumerate
  `document.querySelectorAll("input")` ids before trusting any id-based selector in this frame.
  Verified 2026-08-16: even after that locator **resolves** to `#P0-0`, `fill()` can still hang on
  actionability inside the Convex `plugins-ui` iframe. Click the input, `Control+A`, then
  `pressSequentially` the title. Do not `{ force: true }`.
  The submit control's accessible name is `Create meeting`, not `Create`.
  `getByRole("button", { name: /^Create$/ })` never matches and hangs until the CLI timeout.
  Use `/Create meeting/i`. Verified 2026-08-27.
- Prefer `page.frameLocator(".PluginsUiFrame")` over `frames().filter(...).evaluate(...)` for later
  Council clicks. A plugin-frame `evaluate` during a remount dies with `Execution context was destroyed`
  and can take the CLI down with the libuv assertion. `Get host room link` itself is a locator click; give
  it 10–15s, not 800ms retries that miss the remount window.
- The create response is the ONLY place the join code and guest link exist (`{meeting, joinCode, guestUrl}`;
  the service stores only hashes). Capture it with a host-page `state.page.on("response")` listener filtered
  on `/api/meetings/create`, park the values on `state`, and never print them — the meeting id is the one
  reportable field. Read success from the captured body, not the panel alone.
- The one-time join code is only in `section.created-panel`. `li.meeting` rebuilds the guest link and
  never has the code. Reading the row first looks like the invite is gone. Verified 2026-08-27.
- On the GitHub Pages app origin, `navigator.clipboard.writeText` from `page.evaluate` can hang until
  the CLI timeout (it does not always reject). Copy with a host-page textarea and
  `document.execCommand("copy")`. Scratch Chrome only _reads_ the clipboard, on the Worker origin.
  Verified 2026-08-27.
- Clicks inside the Council frame time out at the 5 s CLI budget when the QA tab is not the front
  tab (seen 2026-09-10: the create click hung at "performing click action" and `state.out` stayed
  null). Call `await state.page.bringToFront()` first, and run the fill-and-click chain detached
  (an async IIFE that writes `state.out` and `state.done`, not awaited by the runner), then poll
  `state.out` with a second runner. The same shape works for the two-step delete below.
- Delete is a two-step inline confirm: `Delete` renders a `Confirm delete` / `Cancel` panel below the
  row while the original `Delete` button stays in place, so scope the second click by exact name. The
  row's `Delete` button carries `aria-label="Delete <title>"`, so `getByRole("button", { name: /^Delete$/ })`
  matches nothing and times out; locate the first click with `/^Delete/` (or the full `Delete <title>`)
  and the second with `Confirm delete` (verified 2026-09-09). After
  confirming, a body-text check can race the follow-up
  `meetings/list` refresh — re-read the list a moment later before asserting the row survived. A
  no-recording meeting settles `Created → Open → Ready` within ~10 seconds of Close and writes no
  files, so it leaves no `/meetings/<id>` folder to clean up (verified 2026-08-16 from a real
  signed-in session).
- Council 0.1.6 accessibility anchors (verified 2026-08-16). The page keeps one permanently mounted live
  region as the last child of `.council`: `div.council-announcer.visually-hidden[role=status][aria-live=polite]`,
  empty on first load by design. It is written only when a list refresh sees a change, as
  `Meeting <title> is now <Status>`, `Meeting <title> was added`, or `Meeting <title> was deleted`.
  Capture its text with the MutationObserver recipe in
  `snippets.md` — a single poll misses it, since a refresh with no change writes `""` back. The delete
  confirmation moves focus to `Confirm delete`, which carries `aria-describedby` pointing at the warning
  paragraph, and `Cancel` returns focus to the row's `Delete` button; read `activeElement` in a **separate**
  execute call from the click, or the focus-moving effect has not run yet. The only other `[role=status]`
  in the frame is the transient copy-confirmation inside the join-code panel — the empty state
  (`.council-status`, "No meetings yet.") deliberately carries no role, matching the Gallery plugin.
- Deleting a meeting that never opened is the cheapest way to exercise both announcer branches
  (`is now Deleting`, then `was deleted`) and it self-cleans: no pipeline ran, so no `/meetings/<id>` folder
  is written, and D1 shows `status: "deleted_tombstone"` with `title` scrubbed within ~15 seconds.
- Guest join checks (verified 2026-08-16 on the status-specific guest-session messages): the guest link
  is `https://<council-worker>/room?m=<meetingId>` — a plain query param, no fragment — and the guest
  types the join code manually. The page is public (no app auth) and is NOT sandboxed, so normal fills
  and clicks work: `#guest-code`, `#guest-name` (email optional), `#guest-submit`, and refusals render
  inline in `#guest-error` (assert `textContent` + computed visibility, not a screenshot). After create,
  the row shows a one-time join-code panel that hides the status line — dismiss it with the
  `Done, I saved the invite` button. Right after clicking `Delete`, a row-scoped `allTextContents` can
  transiently report both `Delete` and `Confirm delete` — just click `Confirm delete`.
- The list always polls every 5 s (`setInterval(refresh, 5000)` in `app.tsx`). Waiting for polling to
  stop never ends. A delete or a close settles in the open page with no reload because the next poll
  picks it up. A D1 `UPDATE` on a settled row also appears within one poll interval. Corrected 2026-08-16
  — earlier notes said the list does not poll, then that it polls only while transitional; both were wrong.
- The meeting row does NOT render the meeting id, so you cannot pick a row by id from the DOM. It shows
  only the title, the status label, and the action buttons (`Details` adds artifact `fileNodeId`s, still
  not the meeting id). To bind a row to an id, capture the `/api/meetings/list` response with a host-page
  `state.page.on("response")` listener and keep only `{id, title, status}` — that response also carries
  fields you must not store. Then match the row by its title. Verified 2026-08-16. The `create` response
  goes through the same listener, but its `res.json()` resolves after a short runner has already
  returned, so a `state.created` filled from it can still be empty when the next runner reads it. Take
  the new id from the next `/api/meetings/list` body instead; the created row is in it within one poll
  (verified 2026-09-09).
  Details lists each artifact as `name` plus a `.meeting-artifact-id` span whose text is ` · <fileNodeId>`.
  Strip the leading `·` and spaces before using that text as `?nodeId=`. Passing the raw span text
  navigates to `?nodeId=root` instead of the file. Verified 2026-08-16.
- Delete end state: `POST /api/meetings/delete` answers `200 {"status":"deleting"}`. That 200 means the
  delete was enqueued, not that the meeting is gone — do not treat Confirm delete as `was deleted`,
  and do not expect a `role="alert"` on that 200. The status label flips to `Deleting`. A happy-path
  meeting drops out of the list once D1 is `deleted_tombstone` (title scrubbed). A locked child file
  must fail visibly without unlocking: keep the lock, wait ~5 s, and assert the row is `Delete failed`
  with the failure reason on the row (`role="status"`). Unlocking first would hide the hang that Round
  2 found. Read-only ground truth: `vp env exec pnpx wrangler d1 execute bonobo-council --remote --json
--command "SELECT id, status, title, failure_reason FROM meetings WHERE id = '<id>'"`. There is no
  `deleted_at` column — selecting one fails the whole query with `SQLITE_ERROR 7500`. Verified
  2026-08-16 on a `ready` meeting with a real recorded transcript.
- Recorded-meeting host-only E2E (verified 2026-08-16): create/open via the page UI, then join the room
  in a scratch Chrome launched with `--use-fake-ui-for-media-capture --use-fake-device-for-media-capture
--use-file-for-fake-audio-capture=<wav> --autoplay-policy=no-user-gesture-required` plus a scratch
  `--user-data-dir` and `--remote-debugging-port=9223` (`session new --direct 127.0.0.1:9223`). Mint the
  room ticket only AFTER that browser is up (2-minute TTL). Two verified handoffs (2026-08-16): a fresh
  direct-CDP session can list the launched tab as one page with an EMPTY url (`context.pages()` →
  `[""]`) — bind `pages()[0]` and `goto` the target instead of matching by URL. And to move the
  single-use host room link across browsers without printing or storing it: in the Edge frame click
  `Get host room link`, read the `.meeting-room-link input` value, `navigator.clipboard.writeText(value)`
  from the HOST page (extension mode allows the write); in the scratch session
  `grantPermissions(["clipboard-read"], { origin })` (works in direct CDP), park the scratch tab on
  `/room?m=<id>` first
  (real origin for the grant, and the query makes the later hash-carrying `location.assign` a full
  document load that consumes the ticket), then read the clipboard in-page and `location.assign` it;
  clear the clipboard afterwards. The link never appears in CLI output or on disk.
  Direct-CDP `grantPermissions(["clipboard-read"])` works on the Worker origin; `clipboard.writeText` there throws `NotAllowedError`. Copy join codes and room links from the app host page (extension mode), then only _read_ them in the scratch session. Clear the clipboard from the host page afterwards.
  Do not Join from the Edge QA profile: `grantPermissions` cannot grant the microphone there, the
  permission prompt wedges `getUserMedia`, Join stays disabled, and later Council iframe CDP calls
  hang. Keep Edge on the Council page only. Join in the scratch Chrome.
- Hashchange after Join (Round 3 L4-H1, verified 2026-08-16): park-then-assign **before** Join does
  not cover this. Join until `#view-call` is visible, mint a **fresh** host ticket from Council, copy
  it from the app host page, then `location.assign` that URL on the **same** scratch-Chrome room tab.
  Do not hop `about:blank` first — that hides the bug. Success is `#view-lobby` visible, `#view-ended`
  hidden, `#join-button` enabled, role Host, hash erased. Join again on that lobby to prove the button
  was re-armed.
  Chrome 151 on this machine still lists the real microphones when launched with `--use-fake-device-for-media-capture` and a 48 kHz stereo fake-audio WAV. `getUserMedia` then captures the default hardware device, not the file. Call `context.grantPermissions(["microphone"], { origin })` before Join or Unmute, or `getUserMedia` returns `NotAllowedError`. Treat a missing spoken phrase after that as an environment/provider blocker, not as proof Join failed. Composite transcripts label every line `Meeting`. They do not use the typed lobby names.
- Live share smoke on Chrome 151 (verified 2026-08-27). `sdk.self.enableScreenShare()` follows the
  desktop-capture picker. `--auto-select-tab-capture-source-by-title=<fixture-title>` did not pick
  the tab. `--auto-select-desktop-capture-source` is a substring match; when nothing matches, this
  machine captured DISPLAY1 (`1680x1050` at `X=-1680`). Do not set both flags. After Share is
  pressed, read host `#share-video` `videoWidth`/`videoHeight`. If that size is a monitor, move the
  fixture Chrome onto that monitor and pin it topmost (`HWND_TOPMOST`) so the live share shows the
  fixture text. Unpin when the meeting ends. Prove the host stage shows the fixture _before_
  recording. Chrome's floating Stop sharing bar ends the capture without clicking Share. After that
  stop, `#share-button` must have `aria-pressed="false"` even though `toggleScreenShare` did not
  run. A failed in-app stop must not say to check the screen-share permission. `assets/files/speakers.wav` is documented but may be absent; generate a short speech
  WAV into `../experiment--t3-chat-+personal/+ai/` with Windows SAPI. Files toolbar Download of `recording.mp4`
  lands in the QA Edge Downloads folder. Playwriter `download.saveAs` fails here because the relay
  artifact path is already gone. Do not call `window.getScreenDetails()` from the fixture; it opens
  a "Manage windows on all your displays" prompt on the captured screen.
- `auditAccessibility({ frame })` needs a Playwright `Frame` from `page.frames()`. See the
  FrameLocator hazard in `known-hazards.md`. Re-hit 2026-08-27 on Council.
  ~30 seconds of looping speech WAV produces a real `transcript.md`. Processing can take ~5 minutes when the best-effort provider-transcript polling
  runs its sleeps, and `provider-transcript.json` may legitimately never appear — poll the D1
  `meetings.status` (read-only `wrangler d1 execute bonobo-council --remote`) instead of trusting a
  3-minute budget. The list always polls every 5 s, including after a D1 `UPDATE` on a settled row —
  see the polling hazards bullet above. Do not reload the host page to pick up that change.
- Since the 2026-08-16 upload-conversion change, the pipeline's `transcript.md` becomes a normal
  editable rich text document (`textKind: "rich_text"`, chunk-readable) and a produced
  `provider-transcript.json` becomes an editable plain-text document; the recording files stay
  stored blobs. Deleting a meeting moves the whole `/meetings/<meetingId>` folder to Trash through the
  service `archive-destination` door and tombstones the D1 row. Check it by reading the file nodes,
  not the tree alone: the folder and every file in it get ONE shared `archiveOperationId`, so they
  leave the active tree together and a member can restore them. Their bytes stay charged, and the R2
  objects stay — that is Trash working, not failed QA cleanup.
- A create failure renders only as a `role="alert"` inside the frame with the Worker's generic message.
  Since the plugin-data cleanup Worker, create books no storage: it checks the member's live write
  permission first (403 `You do not have permission to create meetings in this workspace...` for a
  `viewer`; 503 `Council is reloading its credentials` inside the cached minute after a Worker secret
  rotation; 502 `Council could not check your access` when `verify-live` itself failed; 401 `Council is
not authorized for this workspace` when the host refused the grant or the plugin), then seals the
  processing grant (502 `Council could not prepare storage for this meeting`), then creates the provider
  meeting. Open, the host room link, close, and delete answer the same `viewer` case with 403 and
  `You do not have permission to open/host/close/delete meetings in this workspace...`; every other
  grant refusal on those routes stays 409 `The meeting's authority is no longer live`. `convex_post` in `packages/council/src/convex-api.ts` collapses every non-401/402/403/404/409/429
  status to `refused` and neither side logs the underlying reason — `wrangler tail` shows `logs: []` and
  `convex logs` shows nothing — so diagnose a 502 by replaying the seal against the host rules in
  `plugins_service.ts` (installation enabled, same version, `plugin.service.connect` accepted,
  `content.write`) instead of retrying. The old `Failed to reserve storage for the meeting` message
  belonged to the removed `plugin-data/reserve` call and cannot appear any more.

## Colleague recording on the live Worker

Use this when a person wants a real call with guests and files in `/meetings/<id>/`. It is not the
fake-audio scratch-Chrome loop above.

- **Paid plan first.** Service uploads refuse Free and anonymous users (`File uploads need a paid
plan`). Only `Pay As You Go` and `Pro` store recording files. Prove it
  from the signed-in account: `app_convex.query(app_convex_api.billing.get_current_user_subscription)`
  is null for anonymous, and that session is treated as Free. Do not start a recorded call on the QA
  Edge anonymous tab and expect Files to fill.
- **Guests do not need app accounts.** Share the one-time join code plus the guest link
  (`https://<council-worker>/room?m=<meetingId>`). The default `personal` org cannot Invite members
  (`Users` → Invite is `aria-disabled`). If colleagues must also open the files in the app, create a
  non-personal organization, invite them there, install Council, and run the meeting in that
  workspace.
- **Save the join code before `Done, I saved the invite`, and before Open if you are driving the
  page from Playwriter.** The service stores only the hash. The open meeting card can rebuild the
  guest link, never the code. The yellow panel is React state in the plugin frame, so a frame
  remount (Retry, session lost, or a later Open click) wipes it. Copy join code to the clipboard
  and a note first. Then the member clicks Open.
- **Mint the host room link only when the host is ready to open it.** It is single-use and lasts two
  minutes. After create, the list card only has `Open meeting` and `Delete`. `Get host room link`
  appears only after `Open meeting`. Click `Get host room link`, copy it from the card, and open it
  in a **new tab**. Do not Join from the QA Edge profile (mic permission wedges `getUserMedia`). The
  human host may Join in their own browser; an agent Join still belongs in scratch Chrome.
- **A leftover host cookie must not open the wrong meeting.** One `__Host-council_session` cookie
  covers the whole Worker origin. The room page must name `?m=` on resume so a cookie from another
  meeting is refused and the guest form appears. If the served `council-room-revision` lags the tree,
  the page posts `{}` and the leftover host lobby comes back (Host + old title; Join says the old
  meeting ended). Re-measured 2026-08-26 after deploying this package: leftover cookie + live guest
  URL → `{ meetingId }` → 401 → `#view-guest`. The marker is build-derived since the 2026-08-31
  room refactor — compare the served marker with the value the deploying build printed (there is
  no constant to read any more) before trusting the live Worker. Do not Join from the
  QA Edge profile (mic permission). Colleagues should open the guest link in their own browser.
- **Start recording in the room.** Close without that click settles `ready` with no recording files.
  The Council Worker writes `/meetings/<meetingId>/meeting.md` through its sealed service grant; the
  host copies nothing. After Close, the card moves `processing → ready` (often a few minutes). Recordings land
  under `/meetings/<meetingId>/`: `recording.mp4`, `recording-audio.m4a`, `transcript.md`,
  `summary.md`, and maybe `provider-transcript.json`. Composite transcript lines are labeled
  `Meeting`. Those blob uploads need a paid plan; the meeting note does not.
- **`Saved to /meetings/<id>` on the card is still a planned recording path.** The service writes
  `destinationPath` at create time. Recordings appear in Files only on the first successful upload.
  Installed Council 0.2.0 still prints `Saved to` on every card even when `artifactCount` is 0.
  Current plugin source hides the path unless `artifacts.length > 0` and says `Council saved no
files for this meeting.` instead. The Files tree can still show `meeting.md`, written by the
  Council Worker itself, for that same meeting. The card label next to it is `Ended` (close time),
  not a Files destination.
- **Meeting note Files tree (no Join).** The Council Worker writes each meeting's note to
  `/meetings/<meetingId>/meeting.md` through its sealed service grant on `/api/v1/files/write` —
  the host copies nothing any more. The Worker writes the note at create and on every later state
  change, and its `*/15` sweep retries a note that is behind (D1 `meetings.note_written_revision <
note_revision` since migration `0011`; the columns were named `file_projection_*` before). To
  check: open
  `/w/personal/home/files?nodeId=root` in an owned tab. Root shows
  `meetings, contains read-only items` (not `meetings, read-only`). `Add file` / `Add folder` on
  that row stay enabled; the same actions on `chitchat, read-only` stay disabled. Expand
  `meetings` → the uuid folders → `meeting.md, read-only`. Open it and read
  `.FileNodeView-content-panel`: title, `Status:`, `Meeting id:`, and either artifact file names
  or `Council stored no recording files for this meeting.` A leftover uuid folder with no D1 row
  stays without `meeting.md` (delete moves the note to Trash and leaves the folder). Do not Join from QA
  Edge for this check.
- **A Failed card is not enough.** The page always shows the same save-failed sentence. D1
  `failure_reason` is the operator text, but a Durable Object reset mid-run can write that column
  first (`Durable Object reset because its code was updated.`) and then the catch cannot overwrite
  it because the row is already `failed`. The real step error lives on the Workflow instance:
  `vp env exec -- pnpx wrangler workflows instances describe bonobo-council-workflow council-process_meeting-<meetingId>-g<generation> --config packages/council/wrangler.jsonc`
  (the workflow becomes `bonobo-senate-council-workflow` at the pending Worker cutover).
  Also read artifacts (`kind, file_name, status`, never `upload_body`) and the outbox generation.
  Do not run `wrangler tail` on `bonobo-council-service` while a meeting is `processing`: enabling
  tail or dashboard logs can reset the Workflow Durable Object. Hourly cron redrives after one
  hour if the sealed grant still lives. Convex will only show the service-grant exchange and
  `meeting.md` writes until create-target runs. Do not Join from QA Edge for this. QA Edge is not signed into the
  Cloudflare or Convex dashboards — use Wrangler and `convex logs`, and do not sign in.
  If the Workflow error is `The provider never published the recording's track files`, ask
  RealtimeKit live (Cloudflare API MCP `GET .../recordings/{id}`, or list today's recordings).
  Print only `status`, `recording_duration`, whether `download_url` exists, and `err_message`.
  Through the Cloudflare API MCP, RealtimeKit list calls return `{ success, data, paging }`,
  not `result`. Filter with `search` set to the meeting title so you do not need the
  meeting id. Never print `access_token` from the apps list.
  Never print recording ids or download URLs. A real upload-in-progress still looks like
  `UPLOADING`, but a hang looks like `UPLOADING` plus `recording_duration: 0`, no `download_url`,
  and a null `err_message` long after `stopped_time`. That same shape was still live on a
  2026-08-16 track recording ten days later.

  **Close order (deployed 2026-08-26, Worker `39a33ead`).** `council_close_meeting`
  now stops the recording while the session is still live, then kicks everyone. Room
  End meeting, dashboard Close, and the deadline cron all use this one function. A
  refused first stop still kicks and still hands the meeting to processing. Do not
  wait for `UPLOADED` inside close — the room has a 30 second budget.

  **Live proof failed (verified 2026-08-27).** Stop-then-kick did not fix the hang.
  Title `Stop first 27 Aug`, same flow: host records alone, guest joins about two
  minutes later, stay ~13 minutes (791 s), End meeting, no Stop. RealtimeKit was
  `UPLOADING`, `recording_duration: 0`, no `download_url`, null `err_message`, no
  file size at 67 s after `stopped_time`, and still the same at 343 s. D1 stayed
  `processing` generation 1 with 2 participants. The kick-order guess is wrong.
  Next RK-only step was the start path: composite `POST /recordings` instead of
  track.

  **Live proof passed (verified 2026-08-27).** Title `Composite first 27 Aug`,
  same long flow (~14 minutes 37 seconds, no Stop). RealtimeKit was `UPLOADED`
  with duration above 0, a string `download_url`, and an `audio_download_url`.
  Council discovered `recording.mp4` and `recording-audio.m4a`. The hang is gone
  on composite start. The first save failed because QA Edge `personal/home` was
  anonymous/`Free` (`403` plugin service file storage). After that billed user's
  snapshot was moved to `Pay As You Go`, generation 2 finished `ready` with
  finalized `recording.mp4`, `recording-audio.m4a`, `transcript.md`,
  `summary.md`, and `provider-transcript.json`. The Council card then showed
  Ready, Recording, Transcript, Summary, and Saved to. Do not invent files for
  meetings that already hung — there is no retry-upload API. Do not Join from QA Edge. Use two scratch Chromes. Copy the
  guest URL immediately before the scratch clipboard read. Drive Council clicks
  through `state.appPlaywriterHarness.page`. Installed Open is named
  `Open meeting` only. Scope it with `li.meeting` plus the title text. A bound
  Council tab can show the plugin iframe in the DOM while `page.frames()` still
  lists only the host — open an owned tab so the frame attaches. Do not
  snapshot the plugin iframe.

  **Live hang before the fix (verified 2026-08-26).** The hang is not only the old TEST
  meeting. A new ~13 minute call that copied that flow reproduced it on the first try
  with kick-then-stop. RealtimeKit went to `UPLOADING` with `recording_duration: 0`,
  no `download_url`, null `err_message`, and null `file_size` as soon as
  `stopped_time` was set. Five minutes later it had not moved. A short older row in
  the same list was `UPLOADED` with a real duration, so this is not "every recording
  looks like this while files copy."
  After the full poll, Council still finishes `ready`
  from the provider transcript when it sees that hang (`duration === 0`). A slow upload with
  no duration still fails so a later redrive can pick up files. RealtimeKit's only recording
  actions are `stop` / `pause` / `resume`. There is no retry-upload API. A leftover provider
  meeting can stay `ACTIVE` after the session ended; marking it `INACTIVE` did not finish a
  hung upload. A Durable Object reset can write D1 `failed` while the Workflow instance is
  still polling. If that happens, set the row back to `processing` on the same generation so a
  later `UPLOADED` can still write `ready`. A Workflow that stays `Running` on one sleep step
  for far longer than 30 seconds may be paused: `wrangler workflows instances resume
bonobo-council-workflow <instanceId> --config packages/council/wrangler.jsonc`
  unstuck generation 2 of the 2026-08-26 TEST meeting. Do not start `wrangler tail` to watch
  this. The hung-upload recovery is deployed. Generation 3 of that TEST meeting finished
  `ready` from the provider transcript after every poll stayed `UPLOADING` with
  `recordingDuration: 0` and no files. A hang-recovered card shows three artifact badges
  (`Transcript`, `Summary`, `Provider transcript`) and `Saved to`, not a `Recording` badge
  and not the failed-save sentence. The leftover D1 `failure_reason` stays on a `ready` row
  and the page hides it. QA Edge `personal/home` is the anonymous install and will not list
  another account's TEST meeting. Do not sign in to reach it. Confirm on the owner's Council
  page, or from D1 (`status=ready`) plus the Files folder names (`transcript.md`,
  `summary.md`, `provider-transcript.json`, `meeting.md`). Do not start a new generation on a
  meeting that is already `ready`: a redrive skips a finalized `transcript.md`.

## Chitchat page smoke (channels + messages)

The Chitchat plugin page (`/w/<org>/<workspace>/plugins/chitchat/pages/chat`) drives cleanly with
plain `page.frameLocator(".PluginsUiFrame")` clicks — no dispatched-submit workarounds needed.
Chitchat 0.1.5 (published 2026-08-18) changed no page behavior — it repointed the SDK pin to 0.9.1
(transient-retry JWT exchange) and rewrote stale source comments — so the 0.1.4 recipes below hold.
Verified 2026-08-17 on chitchat@0.1.0:

- Empty state body text: `No channels yet — create the first one.`
- `Create channel` opens an inline dialog (`Channel name` text input, `Cancel` / `Create`); the new
  channel renders as `#<name>` in the list and opens itself.
- The composer is a `textarea` with `aria-label="Message #<channel>"`; `pressSequentially` the text
  and press `Enter` to send (`Enter sends · Shift+Enter for a new line`). The sent message renders
  with author display name and a locale timestamp.
- **Capabilities are shown as friendly labels in both places, not as raw ids.** The install consent
  dialog and the detail page's Capabilities section both render `format_capability_label(capability)`
  (`$pluginName.tsx`), and both keep the raw manifest id reachable as the `title` tooltip on the same
  row. So `plugin.data.read` reads as `Plugin Data Read` on screen. Three ids do not follow that
  title-case rule at all — they have written-out labels: `workspace.files.create-read-only` →
  `Create read-only workspace files`, `plugin.data.user-write` →
  `Write its plugin data as the acting member, from its pages and file views`, and `ui.outbound.fetch`
  → `Call allowed outside origins from its pages and file views`. Never locate a capability row by its
  raw id text; match the label, or read the `title` attribute.
  (Corrected 2026-08-23 by reading `$pluginName.tsx`. Source-read only — not re-driven in a browser,
  because no server in this tree serves the app.)

Threads (verified 2026-08-17 on chitchat@0.1.2):

- Message rows are `li.message`; their action buttons (`Reply in thread`, `Add reaction`, `Edit`,
  `Delete`) are hover-revealed — a direct click fails with "`li.message` intercepts pointer events".
  Park the pointer away, `row.hover()`, then click the button scoped to that row.
- Once a message's thread has replies, `Reply in thread` is REPLACED by an `N replies` button — a
  locator on the old name waits forever. Enumerate the row's buttons when a name stops matching.
- The thread panel's composer (`textarea[aria-label="Reply in thread"]`) comes BEFORE the channel
  composer (`Message #<channel>`) in DOM order, so `locator("textarea").last()` posts to the CHANNEL.
  Target by aria-label. Deleting a mis-sent message is a two-step confirm (`Delete` → dialog
  `Delete message`) and leaves a "Message deleted" placeholder row.

Windows and CAS (verified 2026-08-17, two-user E2E on 0.1.3):

- Reads are reactive document windows since 0.1.3: opening a 200+ message channel renders exactly
  the newest 100 rows with a `Load older` button; each click adds up to 100 older rows (`fetchJson`
  is not involved — the HTTP paging path is gone), and the button disappears at full history. A
  remote arrival appends without collapsing loaded history. Since 0.1.4 the windows run inside the
  page on the SDK's own Convex client — there is no data bridge to observe (see below). Since
  Chitchat 0.7.0 the page reads `watch_documents_page` through `usePaginatedQuery`, so the `Load
older` button is that hook's `loadMore` (see `chitchat.md`).
- Channel rename/archive are hover-revealed row actions: `li.channel-item` holds
  `aria-label="Rename #<name>"` / `"Archive #<name>"` buttons. Rename is compare-and-set: save from
  a dialog opened before someone else's rename keeps the dialog open with a `role="alert"` reading
  `Someone else changed this channel while the dialog was open. Close it and try again.` The winner's
  name stays in the list.
- A reply badge reads `1 reply` / `N replies` (the `1 replies` wording was fixed in 0.1.4 —
  verified live). Reactions and reply counts on rows deep beyond the newest-100 update live on both
  sides once each side has extended its own window with `Load older`.
- The hidden polite announcer (`.chitchat-announcer`) makes `getByText("<message text>")` resolve to
  TWO elements right after a remote arrival (the row and the announcer) — scope text asserts to
  `li.message` or `.message-text`.
- Reaching the plugin iframe: use
  `state.page.frames().filter(f => f.url().includes("/plugins-ui/")).pop()`. Take the LAST match —
  stale Playwright frame references linger after the host remounts the iframe (a `.first()` frame
  can hang every locator call until the execute timeout). One `<iframe>` element in the DOM with two
  reported frames is that artifact, not a leaked node.
- Since 0.1.4 there are no `bonobo:data-*` messages, so the old crafted-message bridge recipe is
  gone; window payloads are not observable via postMessage in either direction. SDK 0.13.0 deleted
  the watch wrappers and every death reason with them (`capacity`, `invalid`, `denied`,
  `session_expired`, `unavailable`), so do not look for those words in a current frame. A page now
  reads a refused door as the door's own answer: `null`, or the empty final page for
  `watch_documents_page`. What the SDK still owns is in its suite
  (`packages/bonobo-plugin-sdk/frontend.test.ts`). To prove bridge absence: install a top-window
  `message` listener recording `event.data.type` (in `page.evaluate` — a `page.goto` wipes it, so
  remount the frame with SPA sidebar navigation instead), then drive sends and deliveries; expect
  `bonobo:ready` (positive control: the handshake still uses postMessage) and zero
  `bonobo:data-*` entries. Verified 2026-08-18 on 0.1.4.
- Session revocation break-test (verified 2026-08-18): list `plugins_ui_sessions` for the newest
  session, find the member's `organizations_workspaces_users` id, then call the host's own
  revocation door through the app's authed client from the HOST page context —
  `state.page.evaluate` with `const { app_convex } = await import("/src/lib/app-convex-client.ts")`
  and `const { api } = await import("/convex/_generated/api.js")`, then
  `app_convex.mutation(api.plugins_ui.revoke_ui_session, { membershipId, sessionId })` (Vite serves
  the same module singletons the app runs). Within seconds the revoked tab renders the plugin's
  dead-data screen (Chitchat 0.6.3: "Chitchat can no longer read its data. Reload the page to try
  again." with the composer unmounted; older builds said "Access to this plugin's data ended…")
  while other tabs stay live (one session per mount, 1:1 — verified). That read is dead and does
  not recover in place; a reload mints a fresh session and recovers. A revoke while the page is
  ONLINE is not the sleep path: the doors answer null at once, so the page sees an empty read and
  says so. Since SDK 0.13.0 there is no reason word to read here — the plugin decides what an empty
  read means, and `client.session.expiresAt()` is what tells it a session simply ran out.
  Re-verified 2026-09-02 on SDK 0.11.0 with the JWT delivered in init: same nonce, zero exchange
  requests.

  A page kept offline while its session disappears is different. When its Convex client later
  needs a JWT, the refresh chain hits the gone session and the host gets "Unauthorized". Since the
  host's re-mint change (2026-09-02), it mints a new session for the SAME frame and answers that
  refresh with `bonobo:token`: the iframe `src` and its `nonce` do not change, the composer draft
  survives, and exactly one new `plugins_ui_sessions` doc appears. To watch this, poll the table for
  the new doc and read the iframe `src` fragment; a `nonce` change now means a remount, which is a
  regression. Use the offline recipe below. Verified again 2026-09-02 on SDK 0.11.0 with the JWT
  delivered over the bridge: after a proven 80-second renderer suspension with the network back
  2.6 s after resume, the host saw one `bonobo:token-refresh-request` 1.5 s after resume and
  minted S2 4.9 s after resume; the frame kept its nonce, its draft, an enabled composer, and zero
  exchange requests. The frame's client first logged `Failed to authenticate: … Token expired 9
seconds ago` for the old JWT, then authenticated with the delivered one, and a message sent from
  a second tab arrived in the first frame.

Offline session re-mint recipe (Windows, updated 2026-09-02):

1. Use a dedicated Playwriter session and install any plugin-bundle swap route before opening the
   plugin page. Confirm the served bundle has the current SDK and read a bundle-only marker from the
   frame. Keep one app tab as the owned primary page.
2. Temporarily set `SESSION_TTL_MS` in `plugins_ui.ts` to 90 seconds (the JWT expires with the
   session, so this is the only clock), push with
   `vp env exec pnpm --dir packages/app exec convex dev --once`, and require `Convex functions
ready`. Restore 30 minutes and push again as soon as the run ends.
3. Navigate to the plugin page, record T0 after the host document loads, wait 10 seconds, and record
   the frame nonce, one unsent draft, and the one `plugins_ui_sessions` doc S1. A stale doc makes the
   result ambiguous; navigate away and revoke it before restarting.
4. Find the renderer process ids for THIS load. Take a three-second idle baseline of
   `Get-CimInstance Win32_Process` CPU time for `msedge.exe` (read the `--type=` value from each
   command line) and drop every process that was busy in it. Then run a three-second busy loop in
   the host and take the largest delta among the remaining `--type=renderer` processes. Repeat for
   the last `/plugins-ui/` frame; the host and the OOPIF normally name two different pids. On
   2026-09-02 a renderer burning 4 s of CPU per window at idle won "largest delta" for both probes,
   and the tab was never suspended. Reloading invalidates the ids. Suspend each proven pid with
   its own `suspend-process.ps1` call: the script takes `[int[]]`, and both `-Pids "a,b"` and
   `-Pids a,b` fail to bind through `pwsh -File`. Prove the suspension without CDP: every thread
   in `(Get-Process -Id <pid>).Threads` reports `WaitReason` `Suspended`. A CDP command sent to a
   suspended renderer (an evaluate, or `setOffline` itself) wedges the extension for every session
   on that profile until Edge is restarted (see `known-hazards.md`).
5. Before T0 +45 seconds, call `context.setOffline(true)`, prove both documents report offline, then
   suspend the proven renderer ids with `suspend-process.ps1`. Revoke S1 through
   `plugins_ui:revoke_ui_session` and require the session-table readback to be empty. Close every
   other tab of the Playwriter session before this step (the dead tabs of an earlier run):
   `setOffline` sends one CDP command per attached target and waits 30 seconds for each one that
   does not answer, which is what made the online step take 31–34 s in the runs of 2026-09-02.
6. Wait until at least T0 +100 seconds. Resume each renderer first (one script call per pid), then
   call `context.setOffline(false)` at once and require it to finish. The network must be back
   within the SDK's 10-second refresh deadline: otherwise the refresh the frame sends on wake times
   out, its two retries get "Another session refresh is in progress", the auth callback answers
   null, and the page dies unauthenticated while the host still re-mints a session nobody
   uses (seen 2026-09-02 in three awake-offline runs; that deadline is unchanged since SDK 0.10.0).
   Wait 15 seconds.
7. Require the same nonce, the exact draft, the bundle marker, no host alert, and exactly one new
   session doc S2 for the same user. Open one owned second page with its own swap route, send a
   unique Chitchat message, and require the first frame to receive it. This proves the old live
   subscriptions were not replaced with a dead document.
8. Navigate owned pages away before cleanup, revoke every remaining test doc, require the table to
   be empty, delete the Playwriter session, and stop any scratch static server.

The SDK's one-second wake poll is part of this proof. A wall-clock gap of 30 seconds calls
`setAuth` on the SDK's Convex client again (a `ConvexReactClient` since SDK 0.13.0) before the old
socket can reconnect. Without it, the host can create S2
but the old identity can still deliver a permanent null first and kill the page.

Plugin-session JWT startup check (added 2026-09-02 with SDK 0.11.0). A frame on the current host
and SDK must start with ZERO `POST /plugins-ui/session-jwt` requests, because the host delivers the
JWT inside `bonobo:init`. Open the plugin page in an owned tab, wait about 12 seconds so the client
has confirmed its auth, then read the frame's own resource timing from inside the OOPIF with
`frame.evaluate` (never `snapshot()` inside a plugin frame):

```js
const frame = page.frames().findLast((f) => f.url().includes("/plugins-ui/"));
await frame.evaluate(() =>
	performance
		.getEntriesByType("resource")
		.filter((entry) => entry.name.includes("/plugins-ui/session-jwt"))
		.map((entry) => Math.round(entry.startTime)),
);
```

The old-code baseline (Chitchat 0.6.2 on SDK 0.10.0, host before the mint change) answered two
entries at about 1.8 and 2.8 seconds: the initial exchange and the client's forced refetch right
after it confirmed the first. An older-SDK bundle against the new host still shows those two —
that is the fallback working, not a regression. Observed 2026-09-02 on the dev host: the 0.6.2
frame on the new host answered 1598 and 2312 ms; the Chitchat 0.6.3, Council 0.2.5, Gallery
0.1.14, and Video Player 0.1.3 (file view on `/meetings/<id>/recording.mp4`) frames on SDK 0.11.0
answered an empty list with no host alert, and so did Chitchat 0.6.3 on the Pages host
(`chitchat-qa/home`, deploy of `af9d0968`). Pair the empty list with the composer being enabled and
the channel list rendered (or the `<video>` element carrying a source), so an empty list cannot
come from a frame that never authenticated at all.

- The composer swallows Enter while a send is in flight and keeps the unsent text in place. For
  scripted sends, wait for the composer to empty between messages; a single composer maxes out
  around 3 sends per 10 seconds, below the write bucket's refill, so UI-driven sending cannot trip
  the `plugins_data_page_user_write` bucket.

Deeper driving anchors (verified 2026-08-17, two-user E2E on 0.1.0):

- Message rows are `li.message[data-key]`; per-row actions (`Reply in thread` / `Add reaction` /
  `Edit` / `Delete`) live in `.message-actions`, which is `display:none` until the row is hovered
  or contains focus — `row.hover()` before clicking, or focus a reaction chip. Keyboard-only:
  in 0.1.0 a plain row had zero focusable children (actions Tab-unreachable); fixed in 0.1.1
  (`opacity:0`/`pointer-events:none` keeps the buttons in the tab order — Shift+Tab from the
  composer lands on the newest row's Delete first).
- Reaction palette: `role="group"` `aria-label="Choose a reaction"`, items
  `.reaction-palette-item`; arrows rove, Escape returns focus to `Add reaction`. Chips are
  `button.reaction-chip[aria-pressed]` labeled `"<Token>, N reaction(s)"`.
- Delete dialog: `role="dialog" aria-modal="true"`, initial focus on Cancel, Tab trap holds,
  Escape returns focus to the row's Delete button.
- 0.1.0-only bug (fixed in 0.1.1, re-verified 2/2): ANY remote arrival (or reconnect) rebuilt the
  message store and collapsed `Load older` history back to the newest-100 window. On 0.1.0
  fixtures, do pagination assertions before generating new traffic; 0.1.1+ accumulates correctly.
- Removing the second user from the org kills the HOST route reactively ("You do not have access
  to this organization/workspace.") and unmounts `.PluginsUiFrame` entirely — the plugin-level
  dead state (since 0.1.4 a watch dying to null on the page's own Convex client) never renders for
  org-membership revocation. Use the session revocation break-test above for a narrower kill.

## Reading the host theme inside any plugin frame

Since SDK 0.10.0 the host sends the frame the app's nine numbered colour scales (104 custom
properties, `--color-base-1-01` … `--color-red-12`) plus `mode`, and the SDK writes them onto the
frame's `document.documentElement.style` and toggles a root `light` / `dark` class. This holds for a
plugin page and for a file view alike, and for plugins that never read the theme themselves (Gallery,
Video Player, Council). Verified 2026-09-02 on the dev host in all four frames (Gallery page, Council
page, Video Player file view, Chitchat page) and on the Pages host (Chitchat page in `chitchat-qa`).

Read it with a real `Frame` handle (never `snapshot()`, see `known-hazards.md`), and compare against
the host's computed value in the same call:

```js
const frame = state.page
	.frames()
	.filter((f) => f.url().includes("/plugins-ui/"))
	.at(-1);
const inFrame = await frame.evaluate(() => {
	const r = document.documentElement;
	return {
		cls: r.className, // "dark" or "light" — from the surface lightness, NOT the host class
		scales: [...r.style].filter((n) => n.startsWith("--color-")).length, // 104
		base: r.style.getPropertyValue("--color-base-1-01"),
	};
});
const hostBase = await state.page.evaluate(() =>
	getComputedStyle(document.documentElement).getPropertyValue("--color-base-1-01").trim(),
);
// pass: inFrame.scales === 104 && inFrame.base === hostBase
```

`mode` is read from the lightness of `--color-base-1-01`, not from the host class. Since 2026-11-19
(the Palazzo redesign) the `.dark` block swaps every scale, so a member on the light theme gets
light scales and `light` in every frame.

Two things that look wrong and are not:

- A frame that has been open for a while can read `scales: 104` from a theme message that arrived
  after init. The count is the same either way; read `base` to know which theme is applied.
- The host's frame observer watches the root `class` attribute only. Changing a scale value on the host
  root sends nothing until the class also changes. To push a change live, set the property, then
  toggle `light` and `dark` on the root; the frame receives one `bonobo:theme` and the SDK repaints.

Break-on-purpose: set `--color-green-12` to `initial` on the host root (its computed value becomes
empty) and toggle the class. The SDK writes the empty string, which removes the property, so the frame
count drops to 103. Remove the override and toggle again to get 104 back. Chitchat's own readback is
`frame.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--cc-surface").trim())`, which must equal
`hostBase` — the recipe with the light-surface fixture lives in `chitchat.md`.

## Calling the plugin doors from inside a frame

Since SDK 0.12.0 the SDK client carries `convex` (the frame's own authenticated Convex client) and
`api` (references to the plugin doors). Since SDK 0.13.0 that client is a **`ConvexReactClient`**,
because the plugin's own tree runs `convex/react` hooks on it, and the client also carries
`session` (`expiresAt()` and `fetchJwt`). A plugin never puts the client on `window`, so reach it
through the plugin's React root: Chitchat renders `<App client={client} />`, and the `client` prop
sits on the first fiber below the container. Verified 2026-09-02 on Chitchat 0.6.4 (dev host); the
same walk on 0.6.3 found the client with `convex` and `api` both `undefined`, which is the negative
control for "this frame really runs the 0.12.0 SDK".

Re-verified 2026-09-02 on Chitchat 0.7.0 / SDK 0.13.0 (dev host, QA workspace). `Object.keys(client)`
answered `api, apiOrigin, backend, context, convex, fetchJson, getToken, refreshToken, session,
theme` — so the fastest live check for a 0.13.0 frame is that `data`, `members` and `scopes` are all
**absent**. In the same call `client.session.expiresAt()` sat 27 minutes ahead of `Date.now()`,
`client.convex.query(client.api.plugins_data.list_members, { limit: 5 })` answered the one QA member,
and `client.convex.query(client.api.plugins_data.watch_documents_page, { collection: "channels",
paginationOpts: { numItems: 3, cursor: null } })` answered 3 documents with `isDone: false`. The
runner is `experiment--t3-chat-+personal/+ai/plugin-infra-primitives-2026-09-02/probe-frame.js`.

```js
const frame = state.page
	.frames()
	.filter((f) => f.url().includes("/plugins-ui/"))
	.at(-1);
const out = await frame.evaluate(async () => {
	const container = document.getElementById("root");
	const key = Object.keys(container).find((k) => k.startsWith("__reactContainer$"));
	const queue = [container[key]];
	let client = null;
	while (queue.length && !client) {
		const f = queue.shift();
		if (f?.memoizedProps?.client?.context) client = f.memoizedProps.client;
		if (f?.child) queue.push(f.child);
		if (f?.sibling) queue.push(f.sibling);
	}
	const page = await client.convex.query(client.api.plugins_data.list_members, { limit: 5 });
	// A door outside `api`: a string "file:function" is a valid function reference at run time.
	const anagraphic = await client.convex.query("users_anagraphics:get_anagraphic", { userId: client.context.userId });
	return { hasConvex: !!client.convex, members: page?.members?.length, anagraphic };
});
```

- `Object.keys(client.api.plugins_data)` is `[]`: the runtime object is Convex's `anyApi` proxy, and
  only the types are generated. Read a door's name with `ref[Symbol.for("functionName")]`
  (`"plugins_data:list_members"`), not by enumerating.
- The roster call answers the real members (the QA workspace has one, the anonymous QA user). The
  `users_anagraphics:get_anagraphic` call answers `null` and `ai_chat:thread_create` answers
  `{ _nay: { message: "Unauthenticated" } }`, because the plugin-session JWT resolves to a member only
  inside the doors. Pair every refusal with a positive control from the host tab as the same user:
  `await state.page.evaluate(async () => (await import("/src/lib/app-convex-client.ts")).app_convex.query("users_anagraphics:get_anagraphic", { userId }))`
  returned the anagraphic row on 2026-09-02, so the frame's `null` is a refusal and not an absent row.
  Read `ai_chat_threads` back after the mutation attempt (0 rows with the probe title).
- Gallery is Preact, not React: the `__reactContainer$` key does not exist there. The client is
  still reachable, so do not fall back to judging that frame by its `.gallery-grid` render. Preact
  hangs its vnode on the container as `_children`, and a component keeps the client on `props`
  rather than `memoizedProps`. One walk covers both runtimes: start at
  `container[reactKey] ?? container._children`, accept `node.memoizedProps?.client ?? node.props?.client`,
  and push `child`, `sibling`, `_children` (an array) and `_component`. Keep a `Set` of visited nodes,
  because `_component` points back up. Verified 2026-09-03 on Gallery 0.1.22.

Since SDK 0.17.0 the client also carries `authorize` and no longer carries `backend`, and `fetchJson`
takes the request body as its own second argument and resolves the route's own `{ status, body }`
answer. Since 0.18.0 it resolves **every** answer, so a body that is not JSON comes back as `null`
instead of throwing. The same walk gives five probes that no earlier SDK can pass:

```js
const answers = { clientKeys: Object.keys(client).sort() };
// The new two-argument call. On 0.16.0 the body went inside init, so this call sent none.
const list = await client.fetchJson("/api/v1/plugin-data/list", { collection: "channels", limit: 1 });
answers.list = { status: list.status, bodyKeys: Object.keys(list.body ?? {}).sort() };
// A refusal a frame token cannot avoid. It must RESOLVE; on 0.16.0 it threw.
const write = await client.fetchJson("/api/v1/files/write", { path: "/never.md", content: "" });
answers.write = { status: write.status, message: write.body?.message };
// Read the bearer as a boolean. Never print the token.
const headers = await client.authorize();
answers.bearerOk = (headers.get("authorization") ?? "").startsWith("Bearer plu_");
// SDK 0.18.0 and later: an unrouted path. Convex's router answers plain text, which 0.17.0
// threw ("the body was not JSON"). Now it resolves with a null body.
const unrouted = await client.fetchJson("/api/v1/nope", {});
answers.unrouted = { status: unrouted.status, bodyIsNull: unrouted.body === null };
```

- **`plugin-data/list` only works in a frame that consented to `plugin.data.read`.** Gallery and
  Video Player both declare `workspace.files.read` alone, so in their frames that probe answers 403
  and proves nothing about the body shape. Swap it for `client.fetchJson("/api/v1/files/list", {
limit: 3, kind: "file" })`, whose 200 body carries `items`, `cursor` and `isDone`.
- The `files/write` probe is the one with teeth, and it needs a path no plugin owns (`/never.md`):
  the route answers 403 `Permission denied` before it looks at anything, and the point is that the
  answer arrives as a resolved value. Verified 2026-09-03 on Chitchat 0.7.5, on the dev host and on
  the Pages host. It still logs a browser-level `Failed to load resource: … 403` in the console,
  because a resolved refusal is still a 403 response — do not read that log line as a bug.
- `authorize(headers)` merges: pass a `Headers` with your own entry and check that both it and the
  bearer survive. The token itself must never reach a log, a report, or a file.
- The unrouted-path probe is the 0.18.0 release check, and it is the only probe here that
  separates 0.18.0 from 0.17.0. Wrap it in a `try/catch` and report which branch ran: on 0.17.0 it
  throws, on 0.18.0 it resolves `{ status: 404, body: null }`. TypeScript refuses `"/api/v1/nope"`
  in real plugin code, which is the point of the type, so a probe script casts the path away.

### Running the release probe when the plugin you usually drive is behind

The probes need a frame on the SDK you are releasing. Chitchat is the usual host for them, but it
stayed on `0.7.5` in the 0.18.0 round, so the probes moved to the frames that did ship:

- **Dev host**: the **Video Player file view**. Open the video node directly
  (`/w/personal/home/files?nodeId=<id>`), then click the `Video player` tab — the frame does not
  mount until you do (see `file-node-view.md`). Find a video node without hunting the tree:
  "Walk The Files Tree From Page Context" in `snippets.md`, filtered on `contentType.startsWith("video/")`.
- **Pages host, as `qa.perm.owner`**: that account owns no workspace with a 0.18.0 plugin. Install
  **Gallery** into `qa-browser/home` from the catalog, run the probes on
  `/w/qa-browser/home/plugins/gallery/pages/gallery`, then uninstall it. A page needs no fixture
  file, which a file view would.

**A plugin left behind is a free negative control, so use it.** With Chitchat still on 0.7.5 the same
deployment serves a live 0.17.0 frame, and the release probe run there is the other half of the A/B.
On 2026-09-03 the identical probe answered `{ threw: true, message: "/api/v1/nope responded 404: the
body was not JSON" }` in the Chitchat frame and `{ threw: false, status: 404, body: null }` in the
Video Player frame, minutes apart, against the same host. That pair is the evidence; either half
alone is not.

## Proving a page really pages over Convex, not over HTTP

A plugin that grows a history with `usePaginatedQuery` must load the next page over the Convex
websocket. The claim to check is that pressing the page's "load more" control sends **no** request to
`/api/v1/plugin-data/list`. `page.route` never sees a plugin frame's subresource requests, so read
the frame's own resource timeline instead:

```js
await frame.evaluate(
	() => performance.getEntriesByType("resource").filter((e) => e.name.includes("/api/v1/plugin-data/list")).length,
);
```

Take the count before and after the press. **Watch it not change; do not expect zero** — a page can
use that route for other reads at the same time (Chitchat's reaction and reply companion lists do).

Published versions as of 2026-09-03 (SDK 0.18.0 round): Gallery `0.1.22` / `hn7napdaqxwg04vrfy23ftfwhs8dqkyh`, Video Player `0.1.11` / `hn7qe8w0q99rkdbnsxy0n4sf7d8dpczd`. **Two plugins did not move in that round, for two different reasons.** Chitchat `0.7.6` came back `review_flagged` on `plugin.data.user-write` and `workspace.members.read`, and the flag is WRONG: both are used through the frame Convex client, not over HTTP, and the built bundle carries `plugins_data.user_put_owned_document` at bytes 748032, 752159 and 763873 and `plugins_data.list_members` at 499209. Its latest published version is still `0.7.5` / `hn7gxq6w16ytjfeckn5gwm8xt98dpytt`. Council `0.2.13` was never submitted, because its 0.2.12 flag from the round before is still unsettled and that flag is CORRECT; its latest published version is still `0.2.11` / `hn7x1fyv5hrbqm43wtdmpk0p0s8dpks4`. Read both entries in `plugin-system/SKILL.md` before republishing either. The round before it (SDK 0.17.0, earlier the same day) was Chitchat `0.7.5` / `hn7gxq6w16ytjfeckn5gwm8xt98dpytt`, Gallery `0.1.21` / `hn7vtsyrqem8rmzcrky3mj4t5h8dpefe`, Video Player `0.1.10` / `hn7vpc9tdb8j68zpfkr3zmtc0s8dpx2x`. The version id is the fastest check that a frame runs the release you think it does: it is the `/plugins-ui/<versionId>/` segment of the frame URL.

Keeping the previous round's ids is worth the two lines. The old bundles stay served at `/plugins-ui/<old id>/dist/frontend/assets/index.js`, so a plain `curl` of both gives a release check that can come back false: grep the new bytes for the symbol the release removed and the old bytes for the same symbol. If both answer the same, the check is not measuring anything. Used on 2026-09-03 for the `BonoboUi*` rename — Gallery, Video Player and Council each answered 6 hits on `0.1.17`/`0.1.6`/`0.2.8` and 0 on the new ones. Chitchat's build minifies, so its bundle answers 0 either way and proves nothing.

A types-only SDK release (the 0.15.0 round removed a type alias and changed no runtime byte) has no
symbol to grep for, so the served-bytes check above measures nothing there. The check that fits is
that the registry serves exactly the bytes you built: `curl` the served
`/plugins-ui/<versionId>/dist/frontend/assets/index.js` from `VITE_CONVEX_HTTP_URL` and compare its
sha256 with the plugin's own `dist/frontend/assets/index.js`. Used 2026-09-03 on all four plugins:
every served hash equalled the local one, at the byte sizes the release chain records. A mismatch
means the published version was built from a different tree than the one you tested.

The live subscriptions are readable too, on `client.convex.sync.state.querySet` (a Map). Each value
carries `canonicalizedUdfPath` (not `udfPath`) and `args`, and `args` is the **args object**, not a
positional array — indexing `args[0]` answers `undefined` for every field, so the probe reports rows
that look empty instead of failing, and the run reads as "the door was never called". Do not turn a
subscription count into a press count: Convex splits a loaded page in two when the server flags
`SplitRecommended` or `SplitRequired` (`convex/dist/esm/react/use_paginated_query.js:160`), which the
`watch_documents_page` door invites by pinning `maximumRowsRead: 100`.

Measured 2026-09-02 on Chitchat 0.7.0, a 103-message channel: one press moved the list from 100 to
103 rows, removed the "Load older" button, left the `/plugin-data/list` count at 4, and left three
live `plugins_data:watch_documents_page` subscriptions on the same collection and `keyPrefix`
(`numItems: 100`, one at `cursor: null`, two at stored cursors). Runners: `load-older.js` and
`query-set.js` in `experiment--t3-chat-+personal/+ai/plugin-infra-primitives-2026-09-02/`.

## Reading a table count without fooling yourself

`convex data <table>` prints "There are no documents in this table" for a table that does not exist, so
a misspelled name reads exactly like a clean zero. Count rows by the quoted id at line start, and run
**two** controls in the same pass: one table name that cannot exist (must be 0) and one you know is
populated (must not be 0).

```bash
for t in plugins_data plugins_data_usage totally_bogus_table_xyz plugins_workspace_installations; do
	printf "%-36s " "$t"; vp env exec pnpx convex data "$t" --limit 200 2>&1 | grep -c '^"'
done
```

## Proving the registry serves the bytes you built, for every plugin at once

After a release round, check that each published version's served bundle is the file the plugin's
local `dist` holds. One plugin frame is enough for all of them: the asset host is the Convex site
origin, the frame's CSP allows `connect-src 'self'`, and every version's assets live on that same
origin — so from inside **one** open frame you can fetch any other version's bundle by id. No second
page load, no session per plugin.

```js
const frame = state.page
	.frames()
	.filter((f) => f.url().includes("/plugins-ui/"))
	.at(-1);
const rows = await frame.evaluate(
	async (versions) => {
		const out = {};
		for (const [name, id] of Object.entries(versions)) {
			const resp = await fetch(`/plugins-ui/${id}/dist/frontend/assets/index.js`);
			if (!resp.ok) {
				out[name] = { status: resp.status };
				continue;
			}
			const buf = await resp.arrayBuffer();
			const digest = await crypto.subtle.digest("SHA-256", buf);
			out[name] = {
				bytes: buf.byteLength,
				sha256: Array.from(new Uint8Array(digest))
					.map((b) => b.toString(16).padStart(2, "0"))
					.join(""),
			};
		}
		return out;
	},
	{ chitchat: "<versionId>", gallery: "<versionId>" /* … */ },
);
```

Compare against `sha256sum plugins/<plugin>/dist/frontend/assets/index.js` and `wc -c` on the same
file. Compare **both** the hash and the byte count: a length that matches while the hash does not is
a different failure (a rebuilt bundle of the same size) from a short read. Verified 2026-09-03 across
all four first-party plugins in the SDK 0.16.0 round; all four matched on both numbers.

A release that changes no runtime code has an extra use for this, but the obvious version of the
check is wrong. The SDK 0.16.0 round was types only, so no frontend bundle should have gained a byte
— and none did, all four kept their exact 0.15.0 byte count. Only Chitchat's **hash** matched the
previous round. Gallery, Video Player and Council each changed by exactly one line: the
`//#region node_modules/.pnpm/bonobo-plugin-sdk@https+++c_<hash>/…` comment naming the pnpm store
path, whose hash the SDK re-pin changes. One hex hash is the same length as another, so the file
comes out the same size with a different sha256.

So compare sizes against the previous round, not hashes. When a size matches but the hash does not,
fold both files to a fixed width and diff them (`diff <(fold -w 200 old.js) <(fold -w 200 new.js)`)
before concluding anything — a one-line store-path comment and a real code change look identical
from the hash alone.

## Drain the session-mint bucket to see a rate-limited refresh (verified 2026-09-04)

`plugins_ui_session_mint` is a token bucket of capacity 2, refilling at 12 per minute, keyed by the
user. A page mint charges it, and so does every session rotation, for both frame kinds. A file-view
mint does not: it charges `plugins_ui_file_view_session_mint`, its own bucket of capacity 8 refilling
at 30 per minute. So budget by frame kind — on a file view only the rotations drain this bucket. To
reach the refusal, ask the frame's own SDK client to rotate several times in a row from inside the
iframe.

The client is not on a global. Walk the frame's React tree for a prop named `client` that has a
`context` field, then call `client.refreshToken()` in a loop:

```js
const frame = state.page.frames().findLast((f) => f.url().includes("/plugins-ui/"));
const out = await frame.evaluate(async () => {
	const container = document.getElementById("root") ?? document.body.firstElementChild;
	const reactKey = Object.keys(container).find((k) => k.startsWith("__reactContainer$"));
	const seen = new Set();
	const queue = [container[reactKey] ?? container._children];
	let client = null;
	while (queue.length && !client) {
		const node = queue.shift();
		if (!node || typeof node !== "object" || seen.has(node)) continue;
		seen.add(node);
		const candidate = node.memoizedProps?.client ?? node.props?.client;
		if (candidate?.context) {
			client = candidate;
			break;
		}
		for (const next of [
			node.child,
			node.sibling,
			node._component,
			...(Array.isArray(node._children) ? node._children : []),
		]) {
			if (next) queue.push(next);
		}
	}
	const attempts = [];
	for (let i = 0; i < 5; i += 1) {
		const startedAt = Date.now();
		try {
			await client.refreshToken();
			attempts.push({ i, ms: Date.now() - startedAt, outcome: "ok" });
		} catch (error) {
			attempts.push({ i, ms: Date.now() - startedAt, outcome: String(error?.message ?? error) });
		}
	}
	return attempts;
});
```

Read the host side with the Convex call recorder from `snippets.md` ("Watch Convex Mutations On The
Wire"). On a page, one token is already gone to the page's mint (see `known-hazards.md`), so the
first refusal comes one rotation sooner than the bucket size suggests. A file view's mint spends the
other bucket, so its first rotations still find tokens here. The attempt numbers below were measured
when the app still ran in `StrictMode` and each page minted twice, so expect the refusals one attempt
later now.

- Before the retry fix, at commit `c8bc76f3`: attempts 3-5 returned `Rate limit exceeded` in about
  330 ms each, the recorder showed `refresh_ui_session -> _nay "Rate limit exceeded"` with no
  `data`, and the host raised **no** alert. That is the silent death — the SDK gives up, its auth
  callback answers null, and the page stops working with nothing on screen.
- After the fix: every attempt returns `ok`. Attempts 2-4 take 4.7-5.1 s because the host waits the
  server's `retryAfterMs` and rotates once more; the recorder shows refuse-then-ok pairs carrying
  `data: { retryAfterMs: ~4100-4300 }`.

The `retryAfterMs` field is also the cheapest proof that the browser is running YOUR Convex working
tree: it cannot appear in a recorded `_nay` unless the watcher pushed your `plugins_ui.ts`.

## A file view is keyed by node id, so switching files swaps the session (verified 2026-09-04)

Open one file a plugin file view renders, then click a second file of the same kind, clicking the
plugin's tab each time. With the recorder installed the calls read, in order: one `mint_file_view_session`
for the first file, then one `revoke_ui_session` when the first file's frame unmounts, then one
mint for the second file. (Before the app dropped `StrictMode`, each mount minted twice and revoked
one at once.) The table then holds no row at all for the first file's `fileNodeId`.

Two traps cost a run each on 2026-09-04:

- The fixture videos live inside `meetings/<uuid>/` folders. A collapsed tree exposes no `.mp4`
  treeitem, and any `goto` re-collapses it — so a runner that navigates first and expands second
  finds nothing. Expand inside the same runner, after the last navigation.
- The treeitem accessible names carry a suffix: `recording.mp4, read-only`. A locator anchored with
  `/\.mp4$/` matches zero rows. Use `/\.mp4/`.

Install the recorder exactly once per document. Re-running an installer that wraps
`app_convex.mutation` without an installed-already guard stacks wrappers, and every later call is
recorded once per layer — a switch that made three calls reports twelve.

## Raise the host's error alert on demand

The frame's own bridge messages are the switch. From inside the iframe, post more than
`MAX_READY_MESSAGES` (64) ready messages with the frame's real nonce:

```js
await frame.evaluate(() => {
	const nonce = new URLSearchParams(location.hash.slice(1)).get("nonce");
	for (let i = 0; i < 70; i += 1) parent.postMessage({ type: "bonobo:ready", nonce }, "*");
});
```

Within about 3 s the host revokes the session, unmounts the iframe (`frames: 0`) and renders
`The plugin page flooded the bridge and was stopped` with a `Retry`. Verified 2026-09-04. Use it to
screen the error UI without breaking a plugin or editing the server. `Retry` restores the frame in
about 12 s and mints a new session.

## Getting a shared Activity card without any plugin secret

Files transfers and pending-update runs always write `visibility: "requester"` activities, so an
owner-only workspace can never produce a **shared** card. Only a plugin run can
(`plugins_runtime.ts`), and the card starts `feedVisible: false` — the plugin's backend has to call
`POST /api/v1/activities/start` before anyone sees it.

The cheapest fixture is the **Image** plugin with no secret configured. Verified 2026-09-15 on
`image@0.3.4` in `chitchat-qa / xfer-qa-0914`: install it, upload any PNG through
`files_nodes.create_upload_node` plus the signed R2 PUT, and within seconds the feed holds

```text
title "Describing shapes.png"  status failed  visibility "shared"  feedVisible true
source.kind "plugin_run"  source.pluginName "image"  controls { canDismiss: true }
errorMessage "OPENAI_API_KEY secret is not configured"
```

The plugin opts into the feed **before** it reads the secret, so the missing key costs nothing: the
card is a real shared card with a real dismiss control. Read both viewers with
`activities_feed.list_page({membershipId, section: "active" | "history", paginationOpts})` — the two
sections are disjoint index ranges (`finishedAt === undefined` vs `finishedAt > undefined`), so a
finished card is only ever in `history`.

Per-viewer dismiss then checks cleanly with a second identity: a member sees this one shared card
and **none** of the owner's `requester` cards; `Dismiss Describing shapes.png` in the owner's
Activity popover removes it from the owner's feed while the member's still lists it; and
`activities_user_states` holds exactly one row for that `activityId`, carrying the owner's `userId`.

Uninstall the plugin afterwards — the installation is what mounts `/.plugins/image` and what makes
every later image upload start another failing run.

## Apartments page with real flats (0.2.0, verified 2026-11-21)

Page: `/w/personal/home/plugins/apartments/pages/flats`. The flat radar writes the real flats to
`/flats`. They are personal data: read counts and column shapes, and do not copy titles, addresses
or messages into this repo.

- **The folder field can start on `/qa-flats`.** All plugin frames share one origin, so the folder the
  page saved during the old QA install comes back. That folder does not exist here, so the page shows
  "Choose the flats folder in My file permissions." Type `/flats` and press Show.
- **A flat with photos:** the first ideal flats have only `messages.md`. Find one with photos through
  the API (list each flat folder) instead of clicking rows. Each photo also has a
  `<photo>.description.md` from the image plugin; the page does not show those files.
- **The chat panel** is on the right because the installation accepted `agent.view-context`. For the
  check, start a new chat, pick Ask, and read `pluginContext` from the `/api/chat` request body (text
  bytes and the first words only). The Gallery page is the control: it has no panel.
- **Phone width:** other pages keep the desktop layout on a phone (`ui-design` skill), so 390 px of
  viewport leaves the frame about 90 px. To check the plugin's own layout, make the frame 390 px wide
  instead: a viewport of 815 px with the panel open.

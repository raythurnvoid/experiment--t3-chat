# Gallery Plugin Page Playbook

Reusable recipes for driving the Gallery plugin page (`/w/:organizationName/:workspaceName/plugins/gallery/pages/gallery`) with Playwriter. The SPA runs inside the sandboxed iframe `.PluginsUiFrame` on the Convex asset/API origin. That origin differs from the app, so app-level locators do not reach it.

## Reaching the SPA document

`contentDocument` is null from the app document because the app and iframe use different origins. Use the Playwright frame handle instead (CDP attaches per frame regardless of origin):

```js
const frame = state.page.frames().find((f) => f.url().includes("/plugins-ui/"));
const tiles = await frame.evaluate(() => document.querySelectorAll(".tile").length);
```

- The tab is often backgrounded: prefer `frame.evaluate()` DOM reads (`textContent`, `getComputedStyle`, counts) over snapshots/screenshots.
- Handshake completion signal: the SPA replaces the boot screen (`role="status"` "Connecting…") with the `.gallery` grid or an error (`role="alert"`).
- Public API requests are same-origin inside the frame. A normal JSON request with `Authorization` must produce one `POST` and no CORS `OPTIONS` request.

## Gallery DOM map

- Grid: `.gallery-grid` containing `.tile` wrappers; each tile has an `<a class="tile-link" href="#/file/<nodeId>">` and reveals `.tile-name` on hover or `:focus-visible`.
- Failed tile: `.tile-placeholder.is-failed` plus a sibling real button `.tile-retry` (aria-label `Retry <name>`).
- Locked tile (0.1.26+): `.tile.is-locked[data-locked]` with text `Locked<name>`, no link, and no `download-urls` request for its id.
- Load more: `.button` with text `Load more`. It stays visible while buffered/pending work remains — including after a short page that found nothing yet, which only the access check can cause (no false empty state).
- Item count: text `N items`; empty state text `No images or videos yet.` appears only at visible completion.
- Detail view (`#/file/<nodeId>`): `.viewer` with `.viewer-back` link, full-size `<img>` or `<video>`, `role="alert"` error + Retry button on media failure.
- Loading regions use `role="status"` / `aria-live="polite"`; all errors use `role="alert"`.

## Behavior contracts to verify after changes

- One "Load more" click exposes at most 12 new unique tiles; a dense 100-item source page buffers the overflow and later clicks drain the buffer without network calls (watch the network log for `/api/v1/files/list`).
- List requests send `limit: 100`, `kind: "file"`, `contentTypePrefixes: ["image/", "video/"]`; a 429 retries the same cursor after 3 s / 6 s.
- Initial media URLs coalesce into `/api/v1/files/download-urls` batches of at most 12 items. Batches and single-item renewals share one four-request queue and same-item in-flight deduplication.
- Media URLs renew once automatically per failure episode (expired signed URL → one silent renewal); repeated failure shows a Retry button; video renewal restores playback position and paused/playing state.
- Reduced motion: emulate `prefers-reduced-motion: reduce` and confirm the tile-pulse animation and hover transitions are off.
- Keyboard: tile links and buttons show a visible focus ring; tile labels appear on focus. Buttons keep a 44px minimum height.
- Narrow layout: check 360px and 390px viewports plus 200% zoom. The grid must not create required horizontal scrolling.

## Live check of the dead-cursor restart

Gallery 0.1.23 starts the scan again, once per click, when `/api/v1/files/list` answers 400 `errorCode: "invalid_cursor"`. `personal/home` has fewer than 100 media files, so with the real page size the first page is the last one and no cursor is ever kept. To get real cursors, shrink only the page size in your own tab before you open the page:

```js
await page.route("**/api/v1/files/list", async (route) => {
	const body = JSON.parse(route.request().postData() ?? "{}");
	body.limit = 5;
	await route.continue({ postData: JSON.stringify(body) });
});
```

Then wait for 12 tiles and `Load more`, rename an empty QA folder in the same workspace (`files_nodes:rename_node` with the CLI `--identity`; `path` is the new name, relative to the parent), and wait until the list shows the new name. Press `Load more` (focus plus Enter). Expected: one request with the old cursor gets 400 `invalid_cursor`, the next request sends `cursor: null`, and the grid grows to 24 unique tiles with no alert. Further clicks reach the full media count with no repeats and no `Load more`. Rename the folder back afterwards. Verified 2026-10-11 with 29 media files and `/qa/qa-cmp-empty-0924`.

## Live check of locked tiles (second user)

Gallery is installed in `chitchat-qa/xfer-qa-0914`. There, `/g4-media/shapes-private/shapes.png` and `/g4-media/speakers-private/speakers.mp4` sit in owner-only restricted folders that `qa.perm.member` cannot open, while `/g4-media` stays readable. Sharing release 3 moved them there on 2026-12-15 (same file ids). Sign this second user in (QA Edge or the scratch browser from `clerk-test-accounts.md`). Before opening Gallery, save Whole workspace Can view in that person's **My file permissions** and wait for `Current: Can view`. Remove it afterwards if it was not there before. Register `request`/`response` listeners on `state.page` for `/api/v1/files/`, then open `/w/chitchat-qa/xfer-qa-0914/plugins/gallery/pages/gallery`.

Expected since release 3: Gallery shows no tile for either file, not even a locked one, and sends no download request for their IDs. Its recursive `files/list` (`kind: "file"`) stops at the two locked folders, and a folder is never a tile. A member's recursive `files/list` of `/g4-media` without a kind filter answers 8 rows: `media-note.md`, `speakers.wav`, `r3f-local/` with three locked `media-note-private*` folders, and `shapes-private` and `speakers-private` as `locked: true` folders. `files/list` of `/g4-media/shapes-private` answers 403 `Permission denied`. Seen 2026-12-16 on the self-hosted backend: 8 tiles in the whole workspace, none from `/g4-media`. Files can no longer be restricted on their own, so this fixture shows no `.tile.is-locked`. The owner can read both files directly, but Gallery needs that owner's separate consent for each restricted folder. Whole workspace consent does not cross restricted boundaries.

## Live check of the list end

Register a `response` listener on `state.page` for `/api/v1/files/list` before you open the page, and keep only `status`, item count, `isDone`, and whether `cursor` is `null`, an empty string, or a string. Never store the cursor value. In `xfer-qa-0914` (fewer than 100 media files) Gallery sends one list request. Expected since 2026-11-01: 200, `isDone: true`, `cursor: null`, no `role="alert"`. Remove the listener with `state.page.off("response", handler)` and leave the tab open.

## Known hazards

- Installation gives Gallery no personal file consent. Without applied Whole workspace Can view, its root list answers 403 `Permission denied: /`. Save that choice in **My file permissions** and wait for it to apply. Account grants add no plugin access; see the `install_version` note in `snippets.md`.

- `fetch()` from the plugin page to R2 fails by design because CSP limits `connect-src` to the Convex origin. Probe media via element `readyState`/`naturalWidth`, not fetch.
- The extension relay does not support `Emulation.*` CDP methods: `page.emulateMedia()` and `page.unrouteAll()` fail. To restore real network after `page.route()` interception, register a later route with the same pattern that calls `route.continue()` (last-registered wins).
- Routes added after the plugin iframe exists can intercept its later API fetches, but cached immutable plugin assets may bypass them. Do not rewrite the iframe document with `context.route()` plus `route.fetch()` / `route.fulfill()` to force a different asset: this killed the Windows relay and lost the session in two separate runs. Test a candidate bundle in a local top-level preview, or publish a new plugin version for a real iframe comparison.
- Frame handles detach when the host startup deadline, Retry, or client navigation re-keys the iframe; `frame.evaluate` then throws "Execution context was destroyed". Re-find the frame each call. Stale entries linger in `page.frames()`, so after navigation use `page.frames().filter((frame) => frame.url().includes("/plugins-ui/")).at(-1)` instead of `find(...)`, which returns the oldest stale frame.
- Current SDK pages read the canonical host origin and fresh frame nonce from the URL fragment, then send nonce-bound ready immediately and every 500ms until init or page unload. The asset query stays empty, and the fragment is not sent in the asset request or referrer. The host alone owns the 15s startup deadline; Retry re-keys the iframe with a fresh fragment nonce and session.
- Canonical assets use `/plugins-ui/<versionId>/<path>`. Responses are immutable for the published plugin version, so any asset or header-policy change requires a plugin version bump and republish.
- A second iframe load disables the bridge and replaces the frame with a Retry error. Always re-find the frame after this state change; an already-started request cannot be inferred from DOM state alone.
- Cold scratch-profile Edge can starve media loads during the first ~60 s (extension sync); let the profile settle before judging thumbnail readyState.

## Testing a plugin API boundary with a real session token

Use this when a check needs a genuine plugin credential. A forged `plu_`/`plr_` token only ever proves
the 401 path, so it cannot tell "no credential" apart from "valid credential, capability not granted".

The SDK keeps its token in module scope, so it is not on `window` and cannot be read out of the frame.
Capture the host's `bonobo:init` message instead. The init script has to be installed before the frame
loads, so add it and then reload:

```js
await state.page.addInitScript(() => {
	window.__capturedInit = null;
	window.addEventListener("message", (event) => {
		const data = event.data;
		if (data && typeof data === "object" && data.type === "bonobo:init") {
			window.__capturedInit = data;
		}
	});
});
await state.page.reload({ waitUntil: "domcontentloaded" });
```

Then call the API from inside the frame. The frame is same-origin with `/api/v1/*`, so the request goes
out without a preflight, exactly as the plugin's own code would send it:

```js
const frame = state.page.frames().filter((f) => f.url().includes("/plugins-ui/")).at(-1);
const result = await frame.evaluate(async () => {
	const token = window.__capturedInit.token;
	const response = await fetch("/api/v1/plugin-data/write", {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
		body: JSON.stringify({ collection: "probe", key: "probe", value: {} }),
	});
	return { status: response.status, body: (await response.text()).slice(0, 140) };
});
```

Rules:

- Never print the token, and never write it to a file. Return the status and body only. `token.slice(0, 4)`
  is enough to confirm you captured a `plu_` and not something else.
- Always pair a refusal with a positive control in the same frame and the same moment: call a route the
  installation did consent to and show it returns 200. Without it, a 403 could equally be an expired
  session or a bad route, and the check proves nothing about the capability gate.
- Finish by reading the target tables back through `convex data`. "Refused" and "wrote nothing" are two
  separate claims, and only the readback settles the second one.
- Observed 2026-08-14 against the Gallery installation, which consents to `workspace.files.read` only:
  `/api/v1/files/list` returned 200 while all four `/api/v1/plugin-data/*` routes returned 403
  `Permission denied` for the same token.

## Checking plugin access to Trash items

Passed 2026-11-08 in `chitchat-qa/xfer-qa-0914`. The QA Edge profile was signed out, so it ran as the
seeded `qa.perm.member` in a scratch Chrome (`clerk-test-accounts.md`). The same steps work as the owner.

- The init script above also runs inside the plugin frame. Read `window.__capturedInit` with
  `frame.evaluate`, not on the host page.
- A member gets `[]` from `plugins.list_installations`. Read the installation id on the plugin's
  page from `[data-installation-id]` (the "Installation ID" row, shown to every member). Without a
  browser, use `convex data plugins_workspace_installations` and match the `workspaceId`.
- Save and remove choices from the signed-in tab with `plugins_access.grant_file_access_as_me`
  (`{ membershipId, installationId, rootNodeId, level: "read" }`) and `revoke_file_access_as_me`.
  Read `list_my_file_grants` until the choice shows `state: "applied"`. On a small folder it took
  under 6 s.

Steps, with empty folders only (passed 2026-12-15 on the local self-hosted backend, as the owner):

1. Make `/p5l-<id>/a/sub` and `/p5l-<id>/a/s2`. Choose `/p5l-<id>/a` (read) and wait for `applied`.
   `list_my_file_grants` also needs `paginationOpts`.
2. Move `sub` to Trash. As the plugin: `files/trash/list` with `{ folderNodeId: a }` answers 200 with `sub`
   unlocked. The root list `{}` answers 403 (the positive and negative control).
3. Rename `a` (`files_nodes.rename_node` needs a `requestId`). The same list still answers 200 with `sub`
   unlocked, and its row keeps the delete-time path. A Trash item follows its live folder by id, not its path.
4. Remove the choice. The same list answers 403. Move the test folder to Trash.

Not reachable here: a list of a deleted folder answers 409 `folder_in_trash`, so the rule "a Trash item
whose folder is in Trash needs its own choice" is only covered by the unit tests. A frame token cannot
restore (`files/restore` needs a plugin run).

Get the frame token without an init script: register a `request` listener on `state.page` before you open
the page, keep the `Authorization` header of the frame's first `/api/v1/` request in `state` (never print
it), then remove the listener with `state.page.off`. Clear the token from `state` when you are done.

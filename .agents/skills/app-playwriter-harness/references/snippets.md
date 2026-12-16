# Playwriter Snippets

Use these snippets from the repo root.

## Call An App HTTP Route As The Signed-In User, From The Sandbox

Use this when the check is about the route's own answer (status code, error body) rather than the UI. Running the request from the sandbox means an app reload cannot destroy it — see the navigation hazard in `known-hazards.md`.

```js
// Call 1: lift the credentials out of the page and park them on `state`.
state.craft = await state.page.evaluate(async () => {
	const { app_convex } = await import("/src/lib/app-convex-client.ts");
	const { api } = await import("/convex/_generated/api.js");
	const { app_fetch_main_api_url } = await import("/src/lib/fetch.ts");
	const membership = await app_convex.query(api.organizations.get_membership_by_organization_workspace_name, {
		organizationName: "<org>",
		workspaceName: "<workspace>",
	});
	return {
		membershipId: membership?._id ?? null,
		token: await window.Clerk.session.getToken({ template: "convex" }),
		url: app_fetch_main_api_url("/api/chat"),
	};
});

// Call 2 (and later): one request per run, from the sandbox.
const response = await fetch(state.craft.url, {
	method: "POST",
	headers: { "Content-Type": "application/json", Authorization: `Bearer ${state.craft.token}` },
	body: JSON.stringify({ /* ... */ membershipId: state.craft.membershipId }),
});
console.log(JSON.stringify({ status: response.status, body: (await response.text()).slice(0, 160) }));
```

The Convex client is exported as `app_convex`, not `app_convex_client`. `/api/chat` allows about one request per 15s (`ai_chat_http`, capacity 1), so send one request per run and do other work in between instead of sleeping inside the runner; a `429` answers with `retryAfterMs`.

## Drive The Plugin Service Upload Routes With A Minted Grant

The `/api/v1/files/service-uploads/*` routes only answer a sealed **processing-phase** plugin service grant, which the plugin runtime normally mints during an event run. For QA, mint one yourself against an installation that already accepted `plugin.service.connect` and `workspace.files.write`, then drive the routes from Node — no browser involved.

```bash
# 1. Mint the grant. Send the output to a scratch file: the response contains a live token.
cd packages/app
vp env exec node node_modules/convex/bin/main.js run --typecheck disable --codegen disable \
  public_api:create_plugin_service_grant \
  "{\"organizationId\":\"<org>\",\"workspaceId\":\"<ws>\",\"installationId\":\"<installation>\",\"actorUserId\":\"<user>\",\"requestedScopes\":[\"files:write\"],\"destinationPathPrefix\":\"/meetings/qa-<run-id>\",\"phase\":\"processing\",\"now\":$(date +%s000)}" \
  > "$SCRATCH/grant.json"
```

```js
// 2. Read the token out of the file inside the runner and never print it.
const raw = fs.readFileSync(grantFile, "utf8");
const token = JSON.parse(raw.slice(raw.indexOf("{")))._yay.token; // `convex run` prints a banner first
// create-target -> signed PUT -> finalize, all with { idempotencyKey, targetKey }.
// create-target's body is strict and every field is required:
// { idempotencyKey, targetKey, path, contentType, size, readOnly, nonCollaborative }
```

What cost time on the first run:

- `create-target` is closed to `Free`. Every dev account starts on `Free`, so the first call answers `403 File uploads need a paid plan` and nothing else runs. The honest fix is to buy a paid plan in the sandbox — see "Move The QA Account To A Paid Plan Through Polar Checkout" below. When you only need the paid state for one check and want it reverted exactly, patch the snapshot instead: export `billing_usage_snapshots` with `data --format jsonLines`, copy the file, change only that user's `subscription.productId` to the `Pay As You Go` product id (read the ids with `data products --component polar`), `import --table billing_usage_snapshots --replace --yes --format jsonLines <file>`, run the check, then import the untouched export back and diff the readback against it. `import --replace` keeps `_id` and `_creationTime`, so the restore is byte-identical. The payer is the billed user, so in an owner-billed organization it is the owner's row, not the acting member's. Only `create-target` is gated: `remint`, `finalize`, `delete`, and `archive-destination` keep answering on `Free`.
- `convex run` prints a deployment banner before the JSON, so `JSON.parse` needs `raw.slice(raw.indexOf("{"))`.
- The grant's `destinationPathPrefix` is the fence. `create-target` creates the destination folder itself, so the path does not have to exist.
- Current source contract, pending native QA: `create-target` requires `readOnly` and `nonCollaborative` booleans. `readOnly: true` needs accepted `workspace.files.manage-read-only` plus Can edit. Optional `force: true` needs the same capability and skips only Read-only checks. It never skips file permissions. `nonCollaborative: true` is allowed only for editable text. Keep the exact body on an upload-target retry.
- `finalize` answers `200` with `state: "pending"` and `actualBytes: null` while the R2 event has not arrived yet. Call it again a few seconds later to see `committed`. The R2 queue decides when, not the route.
- Current source contract, pending native QA: the accepted upload target and its first PUT may finish after a later Read-only change. A new create/remint attempt is a new byte write: it rechecks the current flag or explicit authorized force. Keep the exact target identity and current attempt; never silently retarget a replacement. Finalize polls the accepted attempt without adding force. The bounded delete door uses force only when explicitly supplied by a capable caller; it still checks current file permissions.
- To prove where the quota is charged, declare a size that is deliberately wrong (for example declare 1 byte and PUT 4096) and read the `quotas` doc between `create-target` and the PUT. `create-target` must leave `usedCount` unchanged; the R2 settlement then adds exactly the stored size. Read it with `convex data quotas --limit 200 --format jsonLines` and pick the row with `quotaName: "plugin_service_storage_bytes"` for the workspace. The final total alone cannot tell the two models apart, because charging the guess plus the difference lands on the same number.
- Choose one cleanup door. Use `delete` for one target key across upload runs, or `archive-destination` for the sealed folder. Current source contract, pending native QA: archive-destination requires `requestId`; force is explicit and needs `workspace.files.manage-read-only`. Keep the request id after a lost reply. A partial reply returns `complete: false`, moved count, and safe refusals. Keep that result, then use a new request id with `previousRequestId` for another pass on the exact same folder. Refused children and their parent folders remain. A complete reply alone means the move of a folder to Trash finished. Read paths only while authorized, and never persist hidden blocker names.

## Move The QA Account To A Paid Plan Through Polar Checkout

Dev runs on the Polar **sandbox** (`convex env get POLAR_SERVER` says `sandbox`, and the checkout host is `sandbox.polar.sh`), so no real money moves. Check that before touching billing. Every dev account starts on `Free`, and `Free` cannot open a plugin service upload, so this is the recipe when a check needs a paying workspace.

The account modal is behind `Account: <name>` → `Manage account` → the `Billing` tab. `Select plan` calls `billing.generate_checkout_link` and then `window.open`, and that tab is invisible to the run (see `known-hazards.md`). Do the same call yourself and open the link in a page the run owns:

```js
state.checkoutUrl = await state.page.evaluate(async () => {
	const m = await import("/src/lib/app-convex-client.ts");
	// `Free -> paid` must carry the current subscription id, or Polar adds a SECOND active
	// subscription and the app treats that as an impossible billing state.
	const sub = await m.app_convex.query(m.app_convex_api.billing.get_current_user_subscription, {});
	const r = await m.app_convex.action(m.app_convex_api.billing.generate_checkout_link, {
		productId: "<Pay As You Go product id>",
		origin: window.location.origin,
		successUrl: window.location.href,
		subscriptionId: sub.id,
	});
	return r._yay.url;
});
state.checkoutPage = await context.newPage();
await state.checkoutPage.goto(state.checkoutUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
```

Read the product ids with `convex data products --component polar --format jsonLines`. On the checkout page: email and cardholder name are prefilled, pick a `Country` from the combobox, then type the sandbox card blind into the Stripe iframe (that recipe is in `known-hazards.md`), then click `Subscribe now`. Success redirects back to `successUrl` with a `customer_session_token` query parameter — that redirect is the confirmation, because the Stripe frame shows you nothing.

The `customer.state_changed` webhook updates `billing_usage_snapshots` within a few seconds. Confirm with `convex data billing_usage_snapshots --format jsonLines`: `subscription.productId` moves to the new plan on the **same** `subscription.id`, and the plan's monthly credit lands on the meter balance. The billing panel shows the new plan after a reload, and the other plan cards switch from `Select plan` to `Upgrade` / `Downgrade at renewal`.

## Create Session

```powershell
vp env exec pnpx playwriter browser list
$browserKey = "<exact KEY from browser list>"
$sessionOutput = vp env exec pnpx playwriter session new --browser $browserKey
$session = ($sessionOutput | Select-String -Pattern "Session (\d+) created").Matches.Groups[1].Value
if (-not $session) { $session = ($sessionOutput | Select-Object -Last 1).Trim() }
```

When Playwriter reports multiple browsers, create the session with the exact full browser key:

```powershell
vp env exec pnpx playwriter browser list
$browserKey = "<exact KEY from browser list>"
vp env exec pnpx playwriter session new --browser $browserKey
```

## Recover Missing Extension Connection

Use this when the Playwriter extension looks active in the browser but `vp env exec pnpx playwriter browser list` says `No browsers detected` or `Extension did not connect within timeout`.

`--replace` kills the old relay and every session on it, so ask first when other agents have sessions (`session list`).

```powershell
$vpExecutable = (Get-Command vp -ErrorAction Stop).Source
Start-Process -FilePath $vpExecutable -ArgumentList @(
	"env", "exec", "pnpx", "playwriter", "serve", "--host", "127.0.0.1", "--replace"
) -WorkingDirectory (Get-Location) -WindowStyle Hidden
Start-Sleep -Seconds 8
netstat -ano | Select-String ":19988" | Select-String "LISTENING"
vp env exec pnpx playwriter browser list
```

Use `127.0.0.1`, not `localhost`. On this machine `--host localhost` binds only `[::1]`, and the extension connects over IPv4, so the extension never connects. Verified 2026-10-01: `localhost` showed no Edge, and the same command with `127.0.0.1` listed it in about 8 seconds. The `netstat` line must show `127.0.0.1:19988`. If an old `[::1]:19988` relay is still listening, stop its process. Then no `--host` flag is needed on later commands.

If no extension is still detected and Edge must be restarted, load `%USERPROFILE%/.cursor/skills/edge-remote-debugging-mcp/SKILL.md` and follow its profile validation and bundled-script workflow. Do not invent a profile path or Edge launch command here.

## Install Harness

```powershell
vp env exec pnpx playwriter -s $session --% -e "const fs = require('node:fs'); const code = fs.readFileSync('.agents/skills/app-playwriter-harness/scripts/install-harness.js', 'utf8'); await eval(code);"
```

## Bind Existing Files Tab

```powershell
vp env exec pnpx playwriter -s $session --% -e "await state.appPlaywriterHarness.bindOpenTab({ urlIncludes: '/w/personal/home/files' });"
```

## Observe

```powershell
vp env exec pnpx playwriter -s $session --% -e "await state.appPlaywriterHarness.observe({ label: 'files route', search: /Files|Chat|Review|Toolbar/i });"
```

## Startup Redirect QA

Use this after installing the harness. Keep binding, navigation, and observation in separate calls. `latestLogs({ sinceLastCall: true })` reads the action's built-in Playwriter logs, including logs emitted during navigation.

```powershell
vp env exec pnpx playwriter -s $session --% -e "await state.appPlaywriterHarness.bindOpenTab({ urlIncludes: 'localhost:5173' });"
vp env exec pnpx playwriter -s $session --% -e "await state.page.goto('http://localhost:5173/', { waitUntil: 'domcontentloaded' });"
vp env exec pnpx playwriter -s $session --% -e "await state.appPlaywriterHarness.latestLogs({ search: /IndexRedirect|Missing default|Unauthenticated|organization|error/i, sinceLastCall: true });"
vp env exec pnpx playwriter -s $session --% -e "await state.appPlaywriterHarness.waitForUrlIncludes({ urlIncludes: '/w/personal/home/files', timeout: 15000 }); await state.appPlaywriterHarness.observeRoute({ label: 'post-reset startup', search: /Files|Open organization|Preparing organization|Redirecting/i }); await state.appPlaywriterHarness.authSummary();"
```

## Read Logs Since The Last Check

```powershell
vp env exec pnpx playwriter -s $session --% -e "await state.appPlaywriterHarness.latestLogs({ count: 50, sinceLastCall: true });"
```

## Inspect Main Left Nav

```powershell
vp env exec pnpx playwriter -s $session --% -e "await state.appPlaywriterHarness.inspectElement({ selector: '[aria-label]', attribute: { name: 'aria-label', value: 'Main navigation' }, actionSelector: 'a, button, [role=link], [role=button]', localStorageKeys: ['app_state::sidebar::main_app_open', 'app_state::sidebar::main_app_collapsed'] });"
```

## Inspect Organization Switcher Lists

Open the header switcher by its accessible name, then inspect the workspace list scroll metrics.

```powershell
vp env exec pnpx playwriter -s $session --% -e "await state.appPlaywriterHarness.bindOpenTab({ urlIncludes: '/w/' }); await state.page.getByRole('button', { name: /Open organization and workspace switcher/i }).click(); await state.appPlaywriterHarness.observe({ label: 'organization switcher', search: /Organizations and workspaces|Create organization|Create workspace/i }); await state.appPlaywriterHarness.inspectElement({ selector: '.MainAppHeaderOrganizationSwitcherModalSelectPane[aria-label=\"Workspaces\"]', actionSelector: 'button, [role=button]', computedStyles: [{ name: 'workspace list', selector: '.MainAppHeaderOrganizationSwitcherModalSelectList', properties: ['maxHeight', 'overflowY', 'scrollbarGutter'] }] });"
```

## Close Organization Switcher

Use the specific close label so the file sidebar and nested modal close buttons do not make the locator ambiguous.

```powershell
vp env exec pnpx playwriter -s $session --% -e "await state.page.getByRole('button', { name: 'Close organization switcher' }).click(); await state.appPlaywriterHarness.observe({ label: 'after closing organization switcher', search: /Open organization and workspace switcher/i });"
```

## Files Folder Create QA

See the Files Folder Create QA recipe in `references/files.md`. Keep the full flow there because it is route-specific.

## Long Playwriter Script From Personal AI Folder

Use one runner in a dated personal AI folder for generated PDF sibling QA or any flow with many assertions. This avoids PowerShell quote parsing issues, especially with selectors containing quotes or JavaScript regexes.

```powershell
$runDirectory = "../experiment--t3-chat-+personal/+ai/generated-pdf-qa-$(Get-Date -Format 'yyyy-MM-dd-HHmmss')"
New-Item -ItemType Directory -Force -Path $runDirectory | Out-Null
$scriptPath = Join-Path $runDirectory "playwriter-generated-pdf-qa.js"
# Create this runner with the agent's targeted edit tool. Do not write it with a shell rewrite.
vp env exec pnpx playwriter -s $session -f $scriptPath --timeout 180000
```

For generated PDF sibling QA, see `references/files.md` and use fixture `.agents/skills/app-playwriter-harness/assets/files/r2-upload-sample.pdf`.

## Inspect Files Resize Handle

Checks the files-sidebar splitter geometry, grip icon contrast, and cursor at the grip center. The grip has `pointer-events: none` (since 2026-12-16), so the hit at its center is the 8px separator control, not the grip.

```powershell
vp env exec pnpx playwriter -s $session --% -e "await state.appPlaywriterHarness.bindOpenTab({ urlIncludes: '/w/personal/home/files' }); await state.appPlaywriterHarness.inspectElement({ selector: '.MyPanelResizeHandle', attribute: { name: 'aria-label', value: 'Resize files sidebar' }, computedStyles: [{ name: 'pill', selector: '.MyPanelResizeHandleGrip-pill', properties: ['backgroundColor', 'outlineColor', 'outlineWidth'] }, { name: 'icon', selector: '.MyPanelResizeHandleGrip-icon', properties: ['stroke', 'color', 'zIndex'] }], hitTargets: [{ name: 'grip center', selector: '.MyPanelResizeHandleGrip' }] });"
```

## Check Whether A Value Is Truncated Or Just Cut Off

Use this for any "this text should end with …" report. It separates the three states that look alike on screen: fitting, ellipsized, and hard-clipped. `overflowing` is `scrollWidth > clientWidth`; a clipped element with `textOverflow: "clip"` is the bug, `"ellipsis"` on the *overflowing* element is the fix.

```js
const read = (el) => {
	if (!el) return null;
	const cs = getComputedStyle(el);
	return {
		text: (el.textContent || "").trim(),
		display: cs.display,
		overflow: cs.overflow,
		textOverflow: cs.textOverflow,
		whiteSpace: cs.whiteSpace,
		clientWidth: el.clientWidth,
		scrollWidth: el.scrollWidth,
		overflowing: el.scrollWidth > el.clientWidth,
		childElementCount: el.childElementCount,
	};
};
```

Read `display` and `childElementCount` together, because they name the most common cause. `text-overflow` only works on a block box whose text is a direct child. A bare text node inside a flex or grid container becomes an anonymous item that the container's own `text-overflow` never reaches, so the value is cut off with no `…` while every computed style still reads `ellipsis` — `display: "flex"` plus `childElementCount: 0` is that trap (found 2026-08-11 on the `/files` folder table's "updated by" column). The fix is to give the text its own element; on that element `overflow: hidden` alone is enough, because it already zeroes a flex item's automatic minimum size — `min-width: 0` next to it is dead code (verified by turning it off and re-measuring).

Prove a fix this way rather than by screenshot alone: flip `text-overflow` to `clip` in the CSS, screenshot the same region, and confirm the `…` disappears and comes back. A screenshot on its own cannot tell a working ellipsis from a stale frame.

After changing a flex property on such a text element (for example `flex: 1 1 auto` → `0 1 auto`), the visible rows often all fit, so nothing on screen proves truncation still works. Squeeze one row in the page and put it back in the same call, instead of resizing the window or the user's panels:

```js
const before = read(text);
row.style.width = "150px"; // row = the flex container
const squeezed = read(text);
row.style.width = "";
const after = read(text);
```

`squeezed.overflowing` must be `true`, and any sibling that must stay readable (a status word, a badge) must keep its full width and stay inside the row's right edge. Compare `before` and `after` to confirm the probe left nothing behind.

## Emulate A Narrower Viewport

Use this when the layout under test depends on the page width itself (a media query, a header that measures its own row), not on one element. Squeezing one element (above) stays the cheaper move otherwise. Capture the original size first; without it, the restore pins a size the tab never had.

```js
state.cdp = await getCDPSession({ page: state.page });
state.originalViewport = state.page.viewportSize();
state.originalLayout = (await state.cdp.send("Page.getLayoutMetrics")).cssVisualViewport;
state.setWidth = async (width, height = 1024) => {
	// All four parameters are required by CDP.
	await state.cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
	await state.page.waitForTimeout(400); // let ResizeObserver and the React commit land
	return await state.page.evaluate(() => ({ innerWidth: window.innerWidth, clientWidth: document.documentElement.clientWidth }));
};
console.log(JSON.stringify(await state.setWidth(768)));
```

Check `clientWidth`, not `innerWidth`: a classic vertical scrollbar takes ~15px, so a 768px device can give a 753px layout viewport. Raise the device width until `clientWidth` reads the target, and record what you used.

Restore in this order, then verify: `page.setViewportSize(state.originalViewport)` when it was not `null`, `Emulation.clearDeviceMetricsOverride`, `Emulation.resetPageScaleFactor`, then re-read `page.viewportSize()` and `Page.getLayoutMetrics().cssVisualViewport` and compare them with the captured values, and look at a fresh screenshot. The hazards for this (stale Playwright viewport cache, a magnified page that still reports scale 1) are in `known-hazards.md`.

## Read Real Pixels Out Of A Screenshot

Use this when the thing under test has no computed style to read: a scrollbar track or thumb, a canvas, a shadow, a blend. Take one clipped screenshot with the fix on and one with it off (flip it with an inline style in the page), then compare the same pixels in PowerShell.

```powershell
Add-Type -AssemblyName System.Drawing
$b = [System.Drawing.Bitmap]::FromFile("C:/.../after.png")
foreach ($y in 48..70) { $p = $b.GetPixel(200, $y); "y=$y : $($p.R),$($p.G),$($p.B)" }
$b.Dispose()
```

Sample a whole column, not one point: one pixel cannot tell you which band you landed in, and a control's own background inside a bar reads nothing like the bar. Map image coordinates from the clip (`imageY = pageY - clip.y`) and from `getBoundingClientRect()` of the element, and remember `page.screenshot({ scale: "css" })` plus `bringToFront()` (a backgrounded tab returns a stale frame).

## Measure Visible Gaps Between Elements

Use this when the question is "are these two gaps equal": for example panel border → handle → text. DOM rects are not enough here. A panel border can belong to another element, a hover box can paint wider than its rect, and a text block's left edge is not where the first glyph starts. Screenshot only the rows the elements cover, decode the image in the page, and group the columns that differ from the background into runs. The gaps are the empty columns between runs.

```js
// Clip only the rows inside the target (here the drag handle box), so nothing above or below is counted.
// Keep the target away from the vertical middle of a panel: the resize grip sits there.
const buf = await p.screenshot({ clip: { x: x0, y: Math.ceil(box.top) + 2, width: 140, height: Math.floor(box.height) - 4 }, scale: "css", timeout: 3000 });
const runs = await p.evaluate(async (b64) => {
	const img = new Image();
	img.src = "data:image/png;base64," + b64;
	await img.decode();
	const c = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height });
	const ctx = c.getContext("2d");
	ctx.drawImage(img, 0, 0);
	const d = ctx.getImageData(0, 0, c.width, c.height).data;
	const lum = (x, y) => { const i = (y * c.width + x) * 4; return 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2]; };
	const counts = {};
	for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) counts[Math.round(lum(x, y))] = (counts[Math.round(lum(x, y))] ?? 0) + 1;
	const bg = +Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
	const runs = [];
	for (let x = 0; x < c.width; x++) {
		let on = false;
		for (let y = 0; y < c.height && !on; y++) on = Math.abs(lum(x, y) - bg) >= 4;
		if (on && runs.at(-1)?.[1] === x - 1) runs.at(-1)[1] = x;
		else if (on) runs.push([x, x]);
	}
	return runs;
}, buf.toString("base64"));
// Add x0 to get page columns. Gap = next run start - previous run end - 1.
```

Prove the tool sees the change: run it once before the edit and once after, and check that the gap moved by the amount you changed. The `data:` image load worked on the app origin on 2026-09-29. On a CSP-locked frame see the pixel hazard in `known-hazards.md`.

## Read Open Menus

`MyMenu` and `MyContextMenu` keep DOM focus on the `role="menu"` element, so `document.activeElement` never names the active item. This read gives, for each open menu level (outer first): its accessible name, whether it has focus, the active item from `aria-activedescendant`, and `aria-expanded` on each element that controls it.

```js
state.readMenus = () =>
	state.page.evaluate(() => {
		const nameOf = (id) => {
			const el = document.getElementById(id);
			return el?.getAttribute("aria-label") ?? el?.textContent?.trim().slice(0, 40) ?? null;
		};
		return [...document.querySelectorAll("[role=menu]")]
			.filter((m) => m.checkVisibility())
			.map((m) => ({
				name: m.getAttribute("aria-label") ?? (m.getAttribute("aria-labelledby") ?? "").split(" ").filter(Boolean).map(nameOf).join(" "),
				focused: document.activeElement === m,
				active: document.getElementById(m.getAttribute("aria-activedescendant") ?? "")?.textContent?.trim() ?? null,
				expanded: [...document.querySelectorAll(`[aria-controls="${CSS.escape(m.id)}"]`)].map(
					(b) => `${b.getAttribute("aria-label") ?? b.textContent.trim()}=${b.getAttribute("aria-expanded")}`,
				),
			}));
	});
console.log(JSON.stringify(await state.readMenus()));
```

Expected on the files tree (verified 2026-09-25): a right click on a row and ArrowDown gives `{"name":"More actions for <row>","focused":true,"active":"Cut","expanded":["More actions for <row>=false"]}`. The button stays `false` because only the element that opened the menu is expanded, like Ariakit. A click on the row ⋮ button gives `active: null` and `=true`. A submenu is a DOM child of its parent menu, so read items by role, not by the parent's `textContent`. Right-click a row that is really on screen: a row scrolled under `.FilesSidebarTopSection` still has a box, and the click lands on the header and opens nothing.

## Prove Which native-popovers Code The Dev Server Serves

After a change in `packages/native-popovers`, read the file the dev server sends and search for one line of your change. Vite serves the package source through `/@fs/` plus the absolute path of the checkout. Do not look for it in `performance.getEntriesByType("resource")`: the resource buffer fills with other modules first, so the entry is often missing.

```js
const res = await state.page.evaluate(async () => {
	const r = await fetch("/@fs/<absolute repo path>/packages/native-popovers/src/menu/menu-controller.ts");
	return { status: r.status, hasLine: (await r.text()).includes("<one line of your change>") };
});
console.log(JSON.stringify(res));
```

`hasLine: true` proves only the served source. Reload the tab too, because an open tab keeps running the module it loaded before the change.

## Run A Real axe-core Audit

`auditAccessibility(...)` is only a screen. For rule-level findings, inject axe-core. The dev server sets no CSP that blocks it, so `addScriptTag` works (verified 2026-07-26, axe-core 4.12.1, 572KB).

Install axe-core outside the repo first, so no `node_modules` appears in `git status`:

```powershell
$axeDir = Join-Path $env:TEMP "axe-install"
New-Item -ItemType Directory -Force $axeDir | Out-Null
Set-Location $axeDir
if (-not (Test-Path "$axeDir/package.json")) { '{"name":"axe-tmp","private":true}' | Set-Content "$axeDir/package.json" }
vp env exec pnpm add axe-core@4.12.1
```

Pin the version. Unpinned, this line installs whatever is latest, and the audit results recorded above
were measured against 4.12.1. A run that quietly used a newer axe would report a different rule set and
look like a regression in the app.

Run `pnpm add` **unconditionally**, every time. The `Test-Path` guard above covers only the throwaway
`package.json`; do not extend it over the install. Observed 2026-08-22: a reviewer wrapped the whole
block in `if (-not (Test-Path ...))`, so a cached install from an earlier session was reused and the run
used **axe 4.13.0** against this recipe's 4.12.1 pin. A pinned version you skip installing is not a pin.

Then read the version back before you trust a single result. The `AXE:` line the injector logs below is
the only proof of what actually ran — put it in the evidence file next to the findings. If it does not
say the pinned version, the audit is measuring a different rule set than the one recorded here.

Then in a runner: hand Playwright the **path** and let it read the file itself, then run with the fire-and-forget pattern from `known-hazards.md` so each CLI call stays under 5000ms.

```js
// runner 1: inject — Playwright reads the file on the relay host, so the sandbox `fs` is not involved
await state.page.addScriptTag({ path: process.env.TEMP + "/axe-install/node_modules/axe-core/axe.min.js" });
console.log("AXE:", await state.page.evaluate(() => window.axe && window.axe.version));

// runner 2: start (scope to a selector to keep it fast, e.g. ".MainAppHeaderOrganizationSwitcherModal")
state.axeDone = false;
state.page.evaluate(async () => {
	const r = await window.axe.run(document);
	const map = (a) => a.map((v) => ({ id: v.id, impact: v.impact, n: v.nodes.length, t: v.nodes.slice(0, 3).map((x) => x.target.join(" ")) }));
	return { violations: map(r.violations), incomplete: map(r.incomplete) };
}).then((r) => { state.axe = r; state.axeDone = true; }).catch((e) => { state.axe = { err: e.message }; state.axeDone = true; });
console.log("STARTED");

// runner 3: read state.axeDone / state.axe
```

Run each of those three blocks with `-f` and a runner file, not with `-e`. **`vp env exec` hands the
CLI only the FIRST line of a multi-line `-e` argument and drops the rest**, without any error.
Verified 2026-08-23: a two-line `-e` printed `LINE-ONE` and never `LINE-TWO`, and the same script with
a silent first line printed `Code executed successfully (no output)` and exited 0 — which reads
exactly like a script that ran and had nothing to say.

Do not reach for the sandbox `fs` here, and be careful copying only part of runner 1. The older form
of this recipe read the bytes itself with `const fs = require("node:fs"), os = require("node:os")`
before injecting them, and that form does still work. But copy its `addScriptTag` line without the
`require` line above it and you get `ReferenceError: fs is not defined`, because **`fs` and `os` are
not globals in the sandbox** — only `require` is. The obvious repair is worse than the bug: `await
import("node:fs")` throws `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`, and uncaught it takes the CLI
client down with the libuv assertion that looks exactly like a dead relay. Do not restart the relay
over it — see `known-hazards.md`. The `{ path }` form above avoids the whole area.

Always report `incomplete` too — the app's ARIA-on-`<span>` badges and gradient backgrounds land there, not in `violations`. `window.axe` is lost on every reload and `goto`, so re-inject after each navigation.

Scope traps that silently change the result:

- Close every tooltip before a document-scope run, so the run checks the page and not a tip your pointer opened. (Before 2026-09-24, an open Ariakit tooltip portaled a bare `<div>` onto `<body>` and produced a `region` violation. The native tooltip stays next to its trigger, so that case is gone.)
- With an Ariakit modal open the app shell goes `inert`, so axe skips it and a document-scope run audits **only the modal**. App-shell rules then come back `PASS` or `INAPPLICABLE` for a reason that has nothing to do with the app shell. `#root` itself does **not** carry the attribute — probe `document.querySelector("header.MainAppHeader").closest("[inert]")`, not `#root.hasAttribute("inert")`, or you will conclude the shell is in scope when it is not. Confirm scope from the result: read the checked nodes of `landmark-no-duplicate-banner`; if `.MainAppHeader` is absent, the PASS only covers modal content.

## Prove A Live Region Actually Announces

A `role="status"` / `aria-live` element is only half the claim. The other half is that text really lands in it, and a live region is usually written and then cleared again a moment later, so a single poll after the action reads `""` and looks like the feature is dead. Record every change instead, with a `MutationObserver` installed **before** the action:

```js
await frame.evaluate(() => {
	const region = document.querySelector(".council-announcer");
	window.__annLog = [{ t: Date.now(), text: region.textContent, note: "baseline" }];
	window.__annObserver = new MutationObserver(() => {
		const text = region.textContent;
		if (window.__annLog[window.__annLog.length - 1].text !== text) {
			window.__annLog.push({ t: Date.now(), text });
		}
	});
	window.__annObserver.observe(region, { childList: true, characterData: true, subtree: true });
});
```

Then drive the action and read `window.__annLog` in a later call. An interleaved `""` between two messages is normal for the common "recompute the message on every refresh" shape — a refresh that finds no change writes the empty string back. Assert on the sequence of non-empty entries, not on the current text.

Two things that make such a region correct and are worth asserting together with the text: it must be **permanently mounted** (a region that appears together with its first message is announced unreliably), and it must be hidden without leaving the accessibility tree — `position: absolute` with a 1x1 rect and `clip-path: inset(50%)` is right, `display: none` or `visibility: hidden` is not. Read those from `getComputedStyle`, not from the class name.

## A React focus-management effect loses a same-call read

`document.activeElement` read in the **same** execute call as the click that opens a panel reports the element the click focused, not the one the component's `useEffect` moves focus to. The effect has not run yet at that point, so a correct focus-management implementation reads as broken. Split it: click in one call, read `activeElement` in the next. Confirmed 2026-08-16 on the Council delete confirmation, where the same-call read said `Delete` and the next call said `Confirm delete`.

For a control inside a cross-origin plugin iframe, check both sides: the frame's own `document.activeElement` is the button, and the **host** page's `document.activeElement` is the `IFRAME` element. Reading only the host page makes every in-frame focus move look like it failed.

## Read The Chrome Accessibility Tree

Use this when the DOM and assistive tech disagree — `aria-describedby` can be present while the AX `description` is null, and `aria-disabled` shows up as AX `disabled` with `focusable: true`.

The sandbox global is `getCDPSession({ page })`. Passing the page directly (`getCDPSession(state.page)`) throws `Cannot read properties of undefined (reading 'isClosed')` and can take the Node host down with a libuv assertion.

```js
// runner 1: install once per session
state.cdp = await getCDPSession({ page: state.page });
await state.cdp.send("DOM.enable");
await state.cdp.send("Accessibility.enable");
state.axFor = async function (selector) {
	const doc = await state.cdp.send("DOM.getDocument", { depth: 1 });
	const q = await state.cdp.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector });
	if (!q.nodeId) return { selector, found: false };
	const ax = await state.cdp.send("Accessibility.queryAXTree", { nodeId: q.nodeId });
	return ax.nodes.filter((n) => !n.ignored).map((n) => {
		const props = Object.fromEntries((n.properties || []).map((p) => [p.name, p.value && p.value.value]));
		return { role: n.role?.value, name: n.name?.value ?? null, description: n.description?.value ?? null, focusable: props.focusable, disabled: props.disabled };
	});
};

// later runners: log from the CALLER, never from inside the state function
console.log(JSON.stringify(await state.axFor("button.Something")));
```

`depth: 1` is enough — `DOM.querySelector` pushes the matched node itself. The CDP session survives `page.reload()`, so `state.axFor` keeps working after a navigation.

**Never run two of these helpers concurrently.** Each one calls `DOM.getDocument`, which invalidates the node ids handed out by the previous call, so `Promise.all([axFor(a), axFor(b)])` fails with `Protocol error (DOM.querySelector): Could not find node with given id`. Await them in sequence inside one async IIFE and park the result on `state`.

**`axFor` against a large open modal can wedge the renderer for the rest of the session.** Verified 2026-08-02: one `axFor(".MainAppAccountManagement")` on the open account-management modal left every later `page.evaluate`/`page.title` on that tab timing out (renderer alive enough for `bringToFront`, dead for CDP evaluate), and the `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` libuv message printed in the same run. Recovery then made it worse: `context.newPage()` on the poisoned context threw `Extension request timeout … forwardCDPCommand` and `Extension disconnected`, stranded `about:blank` tabs in the user's Edge, and eventually forced a relay restart that dropped every session. So for modal-heavy or otherwise huge DOMs, get accessible names from the DOM instead of the AX tree — resolve `aria-label` / `aria-labelledby` (`getElementById(id).textContent`) / `element.labels[0].textContent`, and prove tab→panel wiring with `document.getElementById(tab.getAttribute("aria-controls"))`. That is enough to confirm a name reaches AT for buttons/tabs/dialogs, and it never touches CDP. Reserve `axFor` for the roles whose name genuinely cannot come from content (`combobox`/`listbox`/`textbox`/etc.), and run it on the smallest possible selector. If a tab does wedge, do NOT `newPage` to escape it — rebind to a different already-open app tab from a clean session and continue there.

To count landmarks for a whole page, query `"html"` and filter roles — `Accessibility.queryAXTree` returns the full subtree (~2900 nodes on `/files`), and the non-ignored subset is small enough to scan for `banner` / `contentinfo` / `region` duplicates. This is the ground truth when axe's scope is in doubt.

## Measure Contrast Yourself When axe Says INCOMPLETE

This app writes colours as `oklch(...)` and paints panels and controls with `linear-gradient`. Since the Palazzo redesign (2026-11-19), `body` and `.app-marble` surfaces (header, main sidebar) also paint a stone wash gradient over a marble tile. Two consequences:

- axe cannot resolve a gradient or image background and reports `color-contrast` as `incomplete` ("background color could not be determined"), so those elements are neither pass nor fail until you measure them. On a marble surface, measure against its stone colour (`--color-base-1-01` for `body`, `--app-marble-stone` for `.app-marble`): the wash covers 55-62% and the tile is faint.
- `getComputedStyle(el).color` returns the literal `oklch(...)`, so any `rgba?\(...\)` regex parser returns null. Resolve colours through a 1x1 canvas instead, which accepts every CSS colour syntax.

```js
const cv = document.createElement("canvas"); cv.width = cv.height = 1;
const ctx = cv.getContext("2d", { willReadFrequently: true });
const toRgb = (css) => { ctx.globalCompositeOperation = "copy"; ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1);
	ctx.globalCompositeOperation = "source-over"; const d = ctx.getImageData(0, 0, 1, 1).data;
	return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 }; };
```

Then walk ancestors for the background: stop at the first opaque `backgroundColor`, but also read `backgroundImage` on the way up and pull its colour stops out with `/oklch\([^)]*\)|rgba?\([^)]*\)|#[0-9a-f]{3,8}/gi`. Compose against the **lightest** stop for light-on-dark text — that is the worst case and matches what axe reports when it can measure. A plain ancestor walk that ignores `backgroundImage` runs straight past `.MyModalPopover` / `.MainAppHeader` to `<body>` and reports a contrast ratio that is too generous.

Cross-check a single element without trusting your own maths by asking axe for just that node:

```js
await window.axe.run({ include: [[".Some-selector"]] }, { runOnly: { type: "rule", values: ["color-contrast"] } });
```

Its `passes[0].nodes[0].any[0].data` carries `fgColor`, `bgColor`, `contrastRatio`, `fontSize`, and `expectedContrastRatio`.

To measure a component that is hard to open (the inline AI preview needs a model reply), append a probe element with its classes to `body`, read the computed colours, and remove it. First check that the component's CSS is loaded, by a property it sets (`getComputedStyle(probe).paddingTop`). A route that never imported the component has no such rule, and the probe then measures inherited defaults. Run it in both themes. Seen 2026-11-19.

`Page.captureScreenshot` is not a usable fallback here: it hangs indefinitely whenever the browser window is occluded, even though `evaluate` keeps working.

## Find Who Moved A React Node (`removeChild` crash)

Use this when the route error boundary shows `Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node`. React only fails that way when something moved a node React rendered into a different DOM parent. React's own stack names no component (only `The above error occurred in the <div> component`), so patch the DOM call and let it name the node itself.

```js
await state.page.evaluate(() => {
	const w = window;
	if (w.__rcPatched) return;
	w.__rcPatched = true;
	w.__rcFails = [];
	const orig = Node.prototype.removeChild;
	const describe = (n) =>
		!n ? String(n) : n.nodeType === 1 ? `<${n.tagName.toLowerCase()} class="${n.getAttribute("class") || ""}">` : "#text";
	const chain = (n, max) => {
		const out = [];
		for (let cur = n; cur && out.length < max; cur = cur.parentNode) out.push(describe(cur));
		return out;
	};
	Node.prototype.removeChild = function (child) {
		if (child && child.parentNode !== this) {
			w.__rcFails.push({
				expectedParent: chain(this, 6), // where React thinks the node lives
				child: describe(child),
				actualParent: chain(child.parentNode, 8), // where the node really is
			});
		}
		return orig.call(this, child);
	};
});
```

Then reproduce and read `window.__rcFails`. `child` is the moved node, and comparing the two chains tells you which library moved it. Read `expectedParent` carefully: if that chain still reaches a long-lived container, React was deleting only part of the subtree, so the trigger is a conditional render inside a component that stayed mounted — not the whole editor unmounting.

`__rcFails.length` also makes a good pass/fail assertion: it is `0` on a healthy run, so it catches the mismatch even when the error boundary happens not to fire.

This found the 2026-08-13 `/files` editor crash: tiptap's `DragHandle` rendered its element in the React tree while `DragHandlePlugin` moved that element into a wrapper of its own inside the editor DOM.

## Watch Convex Mutations On The Wire

Use this to prove a feature is or is not still talking to the server (heartbeats, background writes) instead of guessing from the UI. Convex sends every mutation as a WebSocket frame, so one CDP listener catches them all.

```js
// runner 1: install
state.cdp = await getCDPSession({ page: state.page });
await state.cdp.send("Network.enable");
state.frames = [];
state.cdp.on("Network.webSocketFrameSent", (e) => {
	const p = e.response && e.response.payloadData;
	if (typeof p === "string" && p.indexOf("presence:") !== -1) state.frames.push({ t: Date.now(), p: p.slice(0, 260) });
});

// later runners: group by udfPath, and print the age of each frame
// {"type":"Mutation","requestId":168,"udfPath":"presence:heartbeat","args":[{...}]}
```

Frames carry the real arguments, so they double as an identity probe (a `presence:heartbeat` frame contains `roomId` and `userId`). Filter with `indexOf` on the udf prefix, not a broad regex — `ModifyQuerySet` subscription frames mention the same paths.

Clean up with `await state.cdp.send("Network.disable")`. The session object has **no** `removeAllListeners` (it is a thin proxy, only `_playwrightSession` is enumerable); use `state.cdp.off(event, handler)` if you kept the handler reference.

Page-side alternative, when you also need the **answer** of each call (`_nay` message, thrown error) or the args carry a binary body that makes wire frames huge (`files_nodes:yjs_push_update` sends the Yjs `update` as an `ArrayBuffer`): patch the app's own client. Vite dev serves the same module instance the app uses, so the patch sees every call the app makes (verified 2026-09-04).

```js
await state.page.evaluate(async () => {
	const m = await import("/src/lib/app-convex-client.ts");
	const { getFunctionName } = await import("/@id/convex/server");
	window.__pwCalls = [];
	for (const kind of ["mutation", "action"]) {
		const orig = m.app_convex[kind].bind(m.app_convex);
		m.app_convex[kind] = (fn, ...rest) => {
			const args = rest[0];
			// Keep the fields you assert on; `args.update` is an ArrayBuffer and does not JSON-stringify.
			const entry = { kind, name: getFunctionName(fn), nodeId: args?.nodeId ?? null, expectedYjsLastSequenceId: args?.expectedYjsLastSequenceId ?? null, result: null };
			window.__pwCalls.push(entry);
			const p = orig(fn, ...rest);
			p.then((r) => { entry.result = r && r._nay ? { _nay: r._nay.message } : "ok"; }, (e) => { entry.result = { threw: String(e) }; });
			return p;
		};
	}
});
// later: window.__pwCalls.filter((c) => c.name === "files_nodes:yjs_push_update")
```

`getFunctionName` works across module instances because the name lives under `Symbol.for("functionName")`. The patch lives on the page, so a `reload()` removes it — install it again after every reload.

## Query Convex Directly From Outside The Page

To read server state with no browser involved, run a query from the CLI. `pnpm exec convex` is not linked in this repo, so go through the binary:

```powershell
cd packages/app
$raw = vp env exec node node_modules/convex/bin/main.js run users:get '{"userId":"<id>"}' 2>&1 | Out-String
$json = $raw.Substring($raw.IndexOf('{')) | ConvertFrom-Json
$json._id
```

The CLI prints progress text before the JSON, so slice from the first `{` before `ConvertFrom-Json`. A function returning null prints **empty** stdout — treat that as null instead of parsing it. Long results are worse to filter in PowerShell than in the query: pass the query's own filter args when it has them.

Args survive `vp env exec` best as JSON5 with single-quoted strings inside one double-quoted PowerShell string: `"{pluginName:'media',userId:'<id>'}"`. Backslash-escaped double quotes get mangled on the way through and the CLI fails with `JSON5: invalid character '\"'`.

⚠ `convex run` carries an **admin key, not a user identity**, so `ctx.auth.getUserIdentity()` is null by default and any handler that resolves a current user refuses it. There is no single `require_identity` helper to grep for — the shape is `server_convex_get_user_fallback_to_anonymous(ctx)` (from `server/server-utils.ts`) followed by a `throw convex_error({ message: "Unauthenticated" })` when it answers null. Grep for that helper name to find the gated handlers. Pass `--identity '<json>'` to supply a fake identity when you need one; the admin key still authorizes the call, so this reaches internal functions too.

To act as a real app user, pass `external_id` as that user's Convex `users` `_id`. Dummy `subject` / `email` values are enough — the helper keys signed-in users on `external_id`, not on the email string. `email` still has to be present, or the helper throws `Email required for signed-in users`. Use a Clerk-like issuer (not the anonymous JWT issuer), or `create_organization` and other signed-in-only doors answer `Unauthenticated`. Do not `gh auth switch` to "fix" this, and do not print a real email. From `packages/app`, JSON5 args, Git Bash, first read the candidate HEAD:

```bash
vp env exec -- node node_modules/convex/bin/main.js run --typecheck disable --codegen disable \
  plugins:get_publish_candidate_head "{repositoryId:'<plugins_publisher_repositories id>'}" \
  --identity "{subject:'cli-publisher',issuer:'https://clerk.example',email:'qa-publisher@example.com',external_id:'<users id>'}"
```

Check the returned 40-character SHA against the repository HEAD with an independent source. Do not reuse a SHA you read only from this Convex result. After that review, publish that exact SHA:

```bash
vp env exec -- node node_modules/convex/bin/main.js run --typecheck disable --codegen disable \
  plugins:publish_version "{repositoryId:'<plugins_publisher_repositories id>',expectedSourceCommitSha:'<reviewed 40-character SHA>'}" \
  --identity "{subject:'cli-publisher',issuer:'https://clerk.example',email:'qa-publisher@example.com',external_id:'<users id>'}"
```

The same `--identity` shape works for `organizations:create_organization`, `organizations:invite_user_to_organization_workspace`, and `plugins:install_version`. `install_version` needs every consent field, also when it is empty: `acceptedCapabilities`, `acceptedOutboundOrigins`, `acceptedUiOutboundOrigins`, `acceptedSkillNames`, and `acceptedMcpServersFingerprint` copied from the version's `mcpServersFingerprint` in `plugins_versions` (a plugin with no MCP servers still has one). The CLI can also choose the folder: `plugins_access:grant_file_access_as_me` `{membershipId, installationId, rootNodeId, level:'read'}`. Seen 2026-11-21. Install and update do not accept account grants. After install, each person chooses files in **My file permissions** and waits for applied consent. A root-reading plugin such as Gallery needs Whole workspace Can view; restricted folders need separate choices. Account grants add no plugin access. In an org with a plugin allowlist, add the plugin first with `organizations_integration_policy:update_policy` `{kind:'allow_plugin',pluginVersionId}`, or the install answers "Your organization does not allow this plugin". Read the claim's `ownerUserId` from `plugins_publisher_repositories` — the QA Edge profile can be signed out of Clerk, and then the detail page has no Publish button.

Presence is no longer usable as the "is the client registered" probe from here. All eight exported handlers in `presence.ts` require an identity — seven throw the plain `Unauthenticated`, and `heartbeat` throws its own `"Presence heartbeat requires an authenticated user"` — and `listRoom` refuses `app_presence_global` outright even *with* one, so it is not a `convex run` workaround either. Check presence registration from **inside the page** instead, where the app's own identity is live: `presence:heartbeat` for the room, then `presence:list` with the returned room token.

## Prove A Public Convex Query Needs No Auth (truly anonymous)

`convex run` reaches the deployment with an admin key, so it proves the *handler* ignores identity but is not a faithful "attacker with no account". For an unauthenticated-access repro, POST to the public HTTP query endpoint with **no `Authorization` header** from the sandbox's Node `fetch`. Node `fetch` runs in the relay process, not the page, so it carries no browser cookies and no Clerk/anonymous token — a genuine no-account request. Get the public deployment URL from the live page module, never from `.env`:

```js
// runner: get URL (public value shipped to every client), park on state
state.convexUrl = await state.page.evaluate(async () => (await import("/src/lib/app-convex-client.ts")).app_convex_deployment_url);

// runner: unauthenticated query
const resp = await fetch(state.convexUrl + "/api/query", {
	method: "POST",
	headers: { "Content-Type": "application/json" }, // no Authorization = unauthenticated
	body: JSON.stringify({ path: "presence:listRoom", args: { roomId: "app_presence_global" }, format: "json" }),
});
const json = await resp.json(); // { status: "success" | "error", value | errorMessage }
```

HTTP `200` + `{ status: "success" }` proves the query executed with no identity. Both `presence:listRoom` and `users_anagraphics:get_anagraphic({ userId })` used to answer unauthenticated, and chaining them walked a room roster into an address book. Both are gated now — `listRoom` throws `Unauthenticated`, `get_anagraphic` returns `null` — so this probe is the **regression check**, not a live repro.

Run it a second time **signed in**. `listRoom` must still refuse, now with `Unauthorized`: the global room is refused for any caller, because an identity is not a tenant and an anonymous account costs one unauthenticated POST. A `200` with a user list from a signed-in session is the regression this second probe exists to catch.

Do **not** read either result as "the roster is protected". It is not. `presence:heartbeat` mints the global room's token for any caller and `presence:list` then answers with the same roster — verified against `grand-finch-267`, where one anonymous identity got `Unauthorized` from `listRoom` and 104 users from `heartbeat` + `list` in the same session. These two probes guard the `listRoom` door only.

⚠ A source fix is not a deployed fix. These handlers live in Convex, so an edit in the working tree changes nothing until someone pushes it. A verification run once reported this leak as still open when the fix was already written and its tests passing: no `convex dev` was running, and the deployment was serving an *intermediate* version whose `returns` validator already matched the new shape while the handler did not. Check the deployment before concluding, and never read a matching validator as proof the whole file shipped.

`users_anagraphics.email` is a required field on the returned doc: a real address for signed-in (Clerk) users, `""` for anonymous ones — and `""` for anyone the caller is not, which is exactly what the fix does. When reproducing an email leak, redact in the report — log `{ present, length, hasAt }`, never the value. To chain many ids for a blast-radius count, use `Promise.all` over the presence ids with the fire-and-forget pattern (stays under the 5000ms CLI budget).

## Call Any Convex Door As The Signed-In User, From Inside The Page

The sibling recipe above posts from the relay's Node `fetch`, which carries no session on purpose.
When you need the **opposite** — the signed-in owner's own identity, with no `convex run --identity`
juggling and no admin key — post from the page instead. The browser already holds a Clerk session, so
one `getToken({ template: "convex" })` gives a bearer the deployment accepts.

Install it once per session and park it on `state`:

```js
// runner file, loaded with -f
const p = state.page;
state.convexUrl = await p.evaluate(async () => (await import("/src/lib/app-convex-client.ts")).app_convex_deployment_url);
state.qaCall = async (kind, path, args) => {
	return await p.evaluate(
		async ([kind, path, args, url]) => {
			const token = await window.Clerk.session.getToken({ template: "convex" });
			const res = await fetch(url + "/api/" + kind, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
				body: JSON.stringify({ path, args, format: "json" }),
			});
			return { status: res.status, body: await res.json() };
		},
		[kind, path, args, state.convexUrl],
	);
};
```

Then `await state.qaCall("query", "organizations:get_membership_by_organization_workspace_name", {
organizationName: "personal", workspaceName: "home" })` returns the membership doc, and its `_id` is
the `membershipId` nearly every Files door wants. `kind` is `"query"` or `"mutation"`.

Read the door's real validator before guessing its args. HTTP `200` with
`body.status === "error"` and an `ArgumentValidationError` prints the whole `v.object({...})`, which
is faster than reading the source: that is how `files_visible:list` (a door since removed) turned out to need
`membershipId`, `folderPath`, `mode` and `numItems`, not the `organizationName`/`parentPath` pair
that reads naturally. A door that answers `{ status: "success", value: { _nay: ... } }` executed fine
and returned a Result refusal — that is the app's answer, not a transport failure.

Do **not** build the URL from `import.meta.env` inside the runner. The CLI parses the whole runner
file with `node:vm` before any of it reaches the page, so the token `import.meta` is a `SyntaxError`
even when it sits inside a `page.evaluate` callback that would have been legal in the browser. The
page-module read above avoids it; a value pasted from `packages/app/.env.local` also works but goes
stale.

### Break-on-purpose in one probe

This caller makes the once-per-session "the browser runs my working tree" proof cheap, because a
refusal message is a string you can watch change. Build the smallest fixture the refusal needs, call
the door, and read `_nay.message`:

```js
// /qa-<run> and /qa-<run>/child, then move the parent into its own child
await state.qaCall("mutation", "files_transfer:accept_input", {
	membershipId: state.qaMembershipId,
	requestId: "probe-" + Date.now(),
	kind: "move",
	sourceIds: [parentId],
	targetParentId: childId,
});
// -> { _nay: { message: "A folder cannot be transferred inside itself" } }
```

Append a marker to that literal in `convex/files_transfer.ts`, wait for the watcher, and the same
probe returns the marked string; remove it and the original comes back. Poll for each flip rather
than sleeping a fixed time — `while <probe prints marker>; do sleep 5; done` — because the watcher
push is not instant and a single re-run right after the edit usually still shows the old message.
Verified 2026-09-14.

## Walk The Files Tree From Page Context

No query returns the whole tree. The sidebar loads one folder at a time, and so does this walk. It
reads the same streams as the sidebar (`useFilesTreeKindStreams` in `src/lib/files-tree-context.tsx`):
for each folder and each kind, `list_tree_children` with `stream: "normal"` and `stream: "cohort"`
(the required `stream` arg; a call without it fails with `ArgumentValidationError`), each with the
open children (`restricted: false`) and the restricted twin (`restricted: true`). The twin gives a
member each child they cannot open as a locked row (`locked: true`, name, path and size only). A
folder the reader cannot open answers an empty first page with `refused: true`, and a page with a
cursor throws `listed_folder_refused`. A member with no workspace read gets no
root rows from the open stream, so the walk also reads `list_tree_shared_roots` when it starts at
the root.

Rows are saved nodes only, never drafts. Each open row has `_id`, `kind`, `name`, `path`, `parentId`,
`archiveOperationId`, `restrictedScopeNodeId`, `contentType`, `canWrite`, `writeBlockedReason`, and
`readOnly`. The internal decision id is not public. This field change is a source contract pending
native QA. This walk reads live nodes only. Use the Trash view for deleted entries.
Each folder costs about 8 calls, so start at the smallest folder that holds your fixture.
A big walk takes longer than 5 s, so start it in one call and read it in later calls:

```js
// Call 1: start the walk and park it on `window`. It returns at once.
await state.page.evaluate(
	({ membershipId, startId }) => {
		window.__qaTreeWalk = (async () => {
			const { app_convex, app_convex_api: api } = await import("/src/lib/app-convex-client.ts");
			// Read every page of one stream. Only `isDone` ends it: a page can be empty.
			const readAll = async (query, args) => {
				const rows = [];
				let cursor = null;
				for (;;) {
					const res = await app_convex.query(query, { ...args, paginationOpts: { numItems: 100, cursor } });
					// The server sent no rows for this page. Read the same cursor with a smaller numItems.
					if (res.pageStatus === "SplitRequired") throw new Error("SplitRequired: use a smaller numItems");
					rows.push(...res.page);
					if (res.isDone) return rows;
					cursor = res.continueCursor;
				}
			};
			const byId = new Map();
			const folders = [startId];
			const add = (rows) => {
				for (const row of rows) {
					// A member can get one node from two streams.
					if (byId.has(row._id)) continue;
					byId.set(row._id, row);
					if (row.kind === "folder") folders.push(row._id);
				}
			};
			if (startId === "root") {
				const view = await app_convex.query(api.files_tree.get_workspace_move_view, { membershipId });
				if (!view) throw new Error("Cannot read this workspace");
				const savedStreams = [{ kind: "normal", generation: view.generation }];
				if (view.cohortId !== null && view.view !== null) {
					savedStreams.push({ kind: "cohort", cohortId: view.cohortId, view: view.view, generation: view.generation });
				}
				for (const savedStream of savedStreams) {
					for (const principalIndex of [0, 1, 2]) {
						add(await readAll(api.files_tree.list_tree_shared_roots, { membershipId, savedStream, principalIndex }));
					}
				}
			}
			while (folders.length > 0) {
				const parentId = folders.shift();
				for (const kind of ["folder", "file"]) {
					const args = { membershipId, parentId, kind };
					const pages = await Promise.all(
						["normal", "cohort"].flatMap((stream) =>
							[false, true].map((restricted) =>
								readAll(api.files_tree.list_tree_children, { ...args, stream, restricted }),
							),
						),
					);
					add(pages.flat());
				}
			}
			return [...byId.values()];
		})();
	},
	{ membershipId: "<membershipId>", startId: "root" },
);

// Call 2 (and later): wait up to 4 s. `null` means the walk is still running.
await state.page.evaluate(async () => {
	const nodes = await Promise.race([window.__qaTreeWalk, new Promise((resolve) => setTimeout(() => resolve(null), 4000))]);
	return nodes && nodes.map((node) => node.path).sort();
});
```

`startId` is `"root"` or a folder id. For one node, skip the walk:
`files_tree.get_file_node_for_membership({ membershipId, fileNodeId })` returns the same row fields
(`null` when the caller cannot read it), and `files_nodes.get_visible_target_by_path({ membershipId,
path })` returns `{ target: { kind, id }, kind }` for the active saved node at a path, or for your
own draft there. To list drafts, use the Pending tab door
`files_pending_list.list_files_pending_updates` (see `file-node-view.md`, "Reading the pending
rows from the page") or the agent's `ls` and `find`.

## Prove A Cross-Origin Iframe Permissions-Policy Grant Without The Host App

You do not need the real host to test what an `<iframe>`'s `allow` attribute grants.
`http://localhost:<port>` and `http://[::1]:<port>` are the same server on two different origins, so
any local page can embed another one cross-origin with the host's exact `sandbox` list.

Build the frame both ways and read the answer **from inside the child** — the parent's own
`allowsFeature(feature, childOrigin)` reports the parent's policy, not the delegation, and answers
`false` either way. Then drive the app's real button, because `page.evaluate` carries no user
activation and its `writeText` rejects in both frames.

```js
// inside the child frame
const allowed = document.featurePolicy.allowsFeature("clipboard-write");
const allowlist = document.featurePolicy.getAllowlistForFeature("clipboard-write");
```

| frame | `allowed` | `allowlist` | real `locator.click()` | `document.execCommand("copy")` |
| --- | --- | --- | --- | --- |
| with `allow="clipboard-write"` | `true` | `["http://localhost:5199"]` | resolves | `true` |
| without `allow` | `false` | `[]` | rejects `NotAllowedError` | `true` |

Read the status the app itself renders after the click. That is the only reading that covers the
policy and the gesture at the same time.

## Prove A Popover Never Shrinks While It Loads

A popover shows skeleton rows first and must never shrink when its data arrives (see "Loading
skeletons are all or nothing" in the `ui-design` skill). A first page often lands in under 200 ms, so
a later read misses a skeleton that came and went. Start a per-frame sampler before the click, in the
same `-f` runner:

```js
await state.page.bringToFront();
const sampling = state.page.evaluate((selector) => new Promise((resolve) => {
	const heights = [];
	const start = performance.now();
	const tick = () => {
		const el = document.querySelector(selector);
		const h = el && el.checkVisibility() ? Math.round(el.getBoundingClientRect().height) : 0;
		if (heights.length === 0 || heights.at(-1).h !== h) heights.push({ t: Math.round(performance.now() - start), h });
		if (performance.now() - start < 2500) requestAnimationFrame(tick);
		else resolve(heights);
	};
	tick();
}), ".FileNodeViewFolderExplorerColumns-popover");
await state.page.getByRole("button", { name: "Columns" }).click({ timeout: 2000 });
const heights = await sampling;
console.log(JSON.stringify(heights)); // each nonzero height must be >= the one before it
```

Other popover selectors: `.FileNodeViewFolderFilterBar-popover` (open it by clicking the
`Filter and sort this folder` combobox) and `.FilesSearchInput-popover` (the `Search files…` combobox).
Their skeleton rows are `.FileNodeViewFolderExplorerColumns-skeleton-row`,
`.FileNodeViewFolderFilterBar-suggestions-skeleton-row` and `.FilesSearchInput-suggestions-skeleton-row`;
count them in each frame too, to check the all-or-nothing swap. The sampler stops by itself, so
nothing stays installed in the page.

## Check A Page-Load Skeleton That Shows Too Briefly To Screenshot

The Files sidebar tree skeleton (`.FilesSidebarTree-skeleton`) shows for about 0.5 s on a warm load,
and a CLI call takes longer than that, so polling for it and then taking a screenshot misses it.

1. In your own tab, add an init script with a `MutationObserver` before the load. When the skeleton
   appears, record what you need: row count, the tree's `aria-busy`, and the scroll box's
   `scrollHeight` against `clientHeight` (the skeleton must not add a scrollbar). Record again when it
   goes away. Then reload without awaiting, and read the record in the next call.
2. For the look, wait until the real rows load. Hide them with an injected
   `<style>.FilesSidebarTree-row { visibility: hidden; }</style>`, prepend a copy of the skeleton
   markup to `.FilesSidebarTree`, and take the screenshot. The copy sits in the same container and
   CSS as the real skeleton. Compare its icon `x` and row height with the real rows before you hide
   them. Reload afterwards so the injected nodes are gone.

A folder's skeleton row (`.FilesSidebarTreeItemPlaceholder-skeleton`) shows for about 150 ms after
Expand, and only on the first open in 5 minutes. Install the `MutationObserver` on `[role=tree]` before
the click. When the skeleton appears, clone the whole `[role=tree]`, remove `role` from the copy, and
insert it right after the tree. React does not own the copy, so it keeps that frame. Then hide the real
tree with `display: none` and take the screenshot, and compare the skeleton's icon, name and action rects
with a real file row one level down. Reload afterwards. Do not copy only the placeholder over the first
real row: hiding that row also hides its piece of the guide rail, and the copy ends its rail at mid-row
like a last row, so the screenshot shows a rail gap the app never draws. For fine details such as the
rail, take the screenshot with CDP `Page.captureScreenshot` and `clip.scale: 4`.

## Propose A Durable Memory

```powershell
vp env exec pnpx playwriter -s $session --% -e "state.appPlaywriterHarness.proposeMemory({ file: 'known-hazards.md', title: 'Short reusable lesson', body: 'What future agents should remember.' });"
```

Re-read the returned target file, check that the entry is reusable and does not duplicate existing guidance or expose private data, then add it with the agent's targeted edit tool.

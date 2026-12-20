# Known Browser Hazards

The `qa-browser` and `f5-repro-org` fixtures used below were erased in the 2026-10-28 cleanup.
Those steps are historical recipes. Pick a kept fixture from [QA-data](../../qa-data/SKILL.md)
and read its exact permissions and content before running a step. Do not recreate the old tenant.

Use this file for reusable problems that affect app browser QA.

An owned blank tab may change while QA waits. Check its URL before navigation.
If it changed to an unrelated page without your action, leave it alone. The user or
another task may now own it. Create a new owned tab and navigate it to the intended
route. Do not navigate or close the unrelated page.

In an owned scratch headless Edge tab, call `await page.bringToFront()` before clicks and screenshots.
An inactive tab can still answer DOM reads while a click stalls at "performing click action" and a
screenshot times out. Bringing the same tab forward fixed both on 2026-10-03. Do not use this on
the user's tab unless the task allows changing its focus. The same happens in an owned tab of the
extension Edge (opened with `context.newPage()`): on 2026-10-19 a click and a `focus()` on a sidebar
tab timed out with `waiting for locator(...)` while `page.evaluate` found the element, and
`bringToFront()` fixed it. The page's own reads do not show this state: on 2026-11-01 a click and a
screenshot both stalled while `document.visibilityState` was `visible` and `document.hasFocus()` was
`true`. Another window had taken OS focus. `bringToFront()` fixed it again.

In the user's own Edge window, `bringToFront()` also moves the OS keyboard focus to the QA tab. If the
user is typing in another window at that moment, their keys land in the QA editor and are saved to the
file. On 2026-10-23 a `keyboard.type(" edited")` in the rich editor saved as ` edaitednd `, and text
kept appearing between runs while no script typed. `keyboard.type`, `keyboard.press`, and DOM reads work
in a background tab, so never call `bringToFront()` before typing into an editor in the user's browser.
Read the result from the DOM instead of a screenshot, or take the screenshot in a separate call after
the typing is checked.

A mouse click on a button can stall the same way in a background tab of the user's Edge window. To
press the button without `bringToFront()`, focus it from page code and press Enter with the real
keyboard: `await page.evaluate(...)` calls `button.focus()` and checks `document.activeElement`, then
`await page.keyboard.press("Enter")`. On 2026-11-13 a click on a job card's `Open` button in the
Notifications popover timed out while a hit test found the button on top; focus plus Enter opened
the job dialog.

A timed-out key press can still land. On 2026-12-01, in owned background tabs on the hosted app,
`locator.press("Enter")` and an awaited `page.keyboard.press("Enter")` both timed out, but the search
hit opened, the sort applied, and the chat message was sent. Read the URL or the DOM before you press
again, or you send the action twice. After such a timeout, later `locator.focus()` and `locator.click()`
calls in the same session can wait on `waiting for getByRole(...)` while the element is in the DOM.
`page.evaluate` reads still work. So focus the control from page code, start the key press without
`await` (`page.keyboard.press("Enter").catch(...)`), end the call, and read the result in the next call.

Before the first attempt at a new interaction type (upload, download, screenshot, toast, tooltip, hovercard, dialog, navigation, sign-in), search this file for that word — the recipe often already exists, and finding it before the attempt is much cheaper than after the failure. Routing hints:

- **File upload / folder import** — try `setInputFiles` under a Windows relay first; use the fallback under Playwriter Availability only after an actual failure.
- **Screenshots / downloads** — check the relay host first. Absolute Windows paths work with a Windows relay; use the Buffer transfer recipe under Playwriter Availability for a WSL relay.
- **Screen sharing (`getDisplayMedia`)** — needs a scratch Chrome with an auto-answer flag and the occlusion flags; see "Tab capture in a scratch Chrome".
- **Toasts** — bottom-edge action buttons need an offset click, and a toast must be read in the same execute call as the click that causes it (Playwriter Availability, Interaction Discipline).
- **Tooltips / hovercards / selects** — tooltips, `MyPopover`, `MyMenu`, the hovercard, `MySelect`, `MySearchSelect`, and `MyCombobox` are all native (`native-popovers`); see their entries under Interaction Discipline.
- **Dialogs** — many stay mounted while closed; never trust the first `[role=dialog]` match (Interaction Discipline).
- **Navigation** — `goto`/`reload` need per-call timeouts, and an evaluate during an in-flight navigation dies while its side effects may still land (Playwriter Availability).
- **Editors** — Monaco and the ProseMirror surfaces have their own sections below.
- **Anything inside an iframe** — `snapshot()` answers about the wrong surface, sometimes without an
  error; see the plugin-frame section. This holds for same-origin frames too, so read it before your
  first frame check, not after a confusing result.
- **"The server looks down"** — before restarting anything, check how you probed it. Different local
  servers in this repo bind different hosts, and one of them refuses the IPv4 literal outright; search
  this file for the port. Restarting a server the user is already using is the expensive mistake here.

## Playwriter Availability

- **The Vite dev server can stop answering while its port still listens.** Seen 2026-09-27: after about three days of uptime the Vite process held 2.1 GB, used 0 CPU over 5 seconds, and `curl http://[::1]:5173/` timed out. Every headless page then hung before `window.Clerk` existed, and `page.evaluate` timed out too, which looks like a Playwriter problem. Probe Vite with `curl` before debugging the browser. It is the user's server: ask before you restart it. A restart (stop the `vite.js` process and its `pnpm run dev` parent, then `vp env exec pnpm --dir packages/app run dev`) answered again in about 10 seconds.
- **Under heavy machine load, Vite can stall on some paths only.** Seen 2026-10-10 at 100% CPU while other agents ran Vitest: `/` answered fast, but `/w/<org>/<workspace>/files` got no answer in 8 s, then answered in 0.04 s on the next try, and app tabs stayed on the plain loading page. A fast `/` does not prove the app route loads. Probe the exact app route with `curl` before you open or blame a tab.
- **A Vite server that an agent started in the background stops when the tool's time limit ends.** Seen 2026-11-10 in Claude Code: the background task stopped after its limit (30 minutes by default), and every app tab then failed to load. Check that port 5173 is free, then start it again with the longest allowed limit (`timeout` 7200000). That limit is 2 hours, and the server stops then too, so start it right before the live check, not at the start of a long task. A server the user started is not affected.

- **The owner profile can show as `(not signed in)` in `browser list`, under a new key.** Seen 2026-10-08: the QA Edge profile was listed only as `install:Edge:<new id>` with profile `(not signed in)`, while old sessions in `session list` still showed the real profile name with the old key, and `session new` on the old key failed with `Browser not found`. The app tab in that browser was still signed in as the owner. The opposite also happens: on 2026-11-11 `browser list` showed only a logged-out Edge (`(not signed in)`, the app said "Log in to continue"), while `session new --browser <key from session list>` on the unlisted old key reached the QA profile, signed in. So try both keys. Confirm the owner with a read-only check of the signed-in account in the app tab (its membership or email), not by the profile column. If no listed browser holds the owner tab, check the [extension recovery steps](#closing-the-last-enabled-tab-disconnects-the-whole-extension-browser) before asking the user to enable it.
- **Many sessions of other tasks on the QA profile can make it unusable for QA.** Seen 2026-11-20 while six scan sessions of another project drove the same Edge profile. Its key switched between two ids every few minutes (once to `(not signed in)`), `context.pages()` stayed empty in a new session, and `context.newPage()` timed out after 15 s on both keys. A session reset did not help. Check `session list` for other tasks' sessions on the same profile before you start. If there are many, do the checks that need no browser first and come back to the browser later. Do not restart the relay or Edge: the other sessions would end too. The same day the profile worked again a few hours later, with no restart, while about 20 other sessions were still listed: the old session and `newPage()` both worked. The first navigation of a new tab failed once and worked on the retry.
- **When Edge closes all its windows, wait for the normal keys to come back.** Seen 2026-11-10: every Edge window closed during a run, and the extension logged close code 1001 several times. Opening a blank page in another profile gave only a temporary `(not signed in)` key, and `session new` on it failed with `extension_not_connected`. A few minutes later both profiles showed again under their normal keys. The old session still existed but had no tabs: `state.page = await context.newPage()` in that session fixed it, and the QA tab stayed signed in. Do not create a new session or restart the relay for this.
- **When every Edge tab times out with `tab may be frozen/hibernated`, use a headless scratch Chrome.** Seen 2026-12-17 at 87% machine CPU with the user away. The QA profile's key was gone from `browser list`, the other Edge key's tabs answered no CDP call (`relay-server.log`: `CDP command timed out after 10000ms ... (tab may be frozen/hibernated)`), and a new tab stayed on `about:blank`. A headed Chrome for Testing also hung on locator waits, even with the occlusion flags from "Tab capture in a scratch Chrome". A `--headless=new` Chrome for Testing on a free port with `session new --direct` worked at once. Sign in there with the scratch sign-in page in `clerk-test-accounts.md`. For the self-hosted app, read `VITE_CLERK_PUBLISHABLE_KEY` from `.env.self-hosted.local` and use the Vite port you started (5174). Do not restart the relay or Edge for this.
- The first `browser list` call after the relay starts can wait from about 60 s to more than 3 minutes on `Waiting for extension to connect...`; later calls take a few seconds (seen 2026-10-08 and 2026-10-10). Wait for it instead of restarting the relay. On 2026-10-10 it hung for more than 10 minutes; `session list` already showed the owner's Edge key in another agent's session, and `session new --browser <that key>` worked at once. Try that before a long wait.
- **Under heavy machine load, the Playwriter 0.8.0 CLI can kill a slow but live relay, which ends every agent's sessions.** Seen 2026-10-10 at 100% CPU: the relay missed its health check, and the next CLI call printed `Port 19988 is already in use ... Stopping it` and started a new relay. This happened 3 times in one run and killed other agents' sessions too. Later the relay could not start at all (`Failed to start CDP relay server within 5133ms`). Before every CLI call, run `curl -m 3 http://127.0.0.1:19988/version`. If the port listens but the probe times out, do not run the CLI; wait and probe again until the load drops. If nothing listens on the port, one CLI call may start a new relay.
- Playwriter accepts `--timeout 5000` on code execution calls, but rejects it on metadata commands such as `skill`, `browser list`, `session new`, and `session list`. Run those without the flag; keep the explicit timeout on every `-e` or `-f` call.
- `playwriter session reset <id>` clears `state`. Run `install-harness.js` again, then bind the page before using `state.appPlaywriterHarness`. A successful reconnect does not restore the helper namespace.
- After a tab closes, `bindOpenTab` may still see the old tabs while `context.pages()` sees the new tab. Run `install-harness.js` again in the same session, then bind. This keeps the other saved `state` values.
- Vitest 4.1.10 ignores the unsupported `--browser.screenshotFailures=false` CLI option and can still write failure images into the repo. For expected failures, use a temporary config in the personal task folder that imports the app config and sets `test.browser.screenshotFailures: false` on the browser project. Set its `root` to `packages/app` and pass its absolute path with `--config`. This prevented screenshots during a failing check. Capture needed images with Playwriter; a screenshot directory outside the repo can be refused by Vite's file allowlist.
- Give a temporary Vitest config outside the repo the `.mts` extension. A `.ts` file outside the app's `type: module` package can load as CommonJS and fail on Tailwind's default import with `default is not a function`. Using `.mts` keeps the imported app config in ESM mode.
- A first Vitest browser run can reload while Vite optimizes a new dependency, then fail to import a test. Record that run as failed. One full rerun after the cache settles can confirm recovery; do not ignore a repeated failure. This occurred for `react-dom/server` and passed on the next run.
- Vitest 4.1.10 browser tests can hang before the first case when the checkout path contains `+`, including the personal `+ai` folder. Its orchestrator puts the raw test path into `iframeId`; URLSearchParams changes each `+` to a space, so the ready event never matches. Diagnose one small suite with `DEBUG=vitest:browser*`, `VITEST_PW_DEBUG=1`, and `VITEST_BROWSER_DEBUG=1`, plus a short outer timeout. A temporary provider can intercept only the local orchestrator script response and replace the single `&iframeId=${iframeId}` expression with `&iframeId=${iframeId.replaceAll("+", "%2B")}`. Require exactly one match and recheck the installed version. Do not redirect the iframe: Vitest rejects a changed final URL. Keep the provider outside the repo, set an explicit app root and unused test port, disable failure screenshots, and set browser file parallelism to false. Check transformed app paths to prove the intended checkout ran. No app or installed dependency edits are needed.
- A locator-scoped Playwriter snapshot can return empty text for the visible transfer dialog. Check the page snapshot with a text search before treating that as an empty dialog. Keep action locators scoped to `.FilesTransferRunModal`.
- A finished transfer dialog has two buttons named `Close`: the footer button and the icon. Use the footer's exact text or press Escape. A role/name locator alone is ambiguous, even when scoped to `.FilesTransferRunModal`.
- The Vitest browser project loads the app's Tailwind Vite plugin so style tests include generated utilities. Import `app.css` before component styles to establish the app's CSS layer order. When a regression depends on a library utility, verify that the test fails with the relevant fix removed; also check the live app. The happy-dom `src` project and the browser project both run the React Compiler with the app's settings (see `packages/app/vitest.config.ts`), so a bug that only happens in compiled code, like a list the compiler keeps stale, shows up in the main tests too. A compiled parent keeps its output when its props do not change, so `rerender` with the same props does not reach a child: let a mocked hook subscribe with `useSyncExternalStore` and notify it inside `act` (see the thread query mock in `src/hooks/ai-chat-controller.browser.test.tsx`). The snapshot value has to be part of the value the component reads. An unused counter lets the compiler keep the old return.
- A Files screenshot can time out after reporting `fonts loaded`, even when the page is still usable. Check the current URL and scroll position, then retry the capture in a separate call. This worked after navigation and scrolling on 2026-09-12. Check that the output file exists before calling the capture complete.
- If a Files screenshot jumps back to the focused editor block or checkbox, focus a header control first, then scroll and capture. `Copy path` can receive focus without activating it.
- To capture a keyboard focus outline on a native checkbox, pass `caret: "initial"` to `page.screenshot`. The default caret-hiding step can blur the checkbox and remove its outline before capture. Check `document.activeElement` and `:focus-visible` before and after the screenshot. Verified on 2026-09-12.
- **A new headless session may have a separate browser context.** After compaction, first list sessions and inspect the exact owned fixture's current account and workspace. Do not assume a fresh headless session shares its anonymous account. A surviving owned fixture can be reused after that check; delete only an unused session you just created. Keep fixture IDs in the task notes so cleanup cannot target another account.
- **Large console values can be truncated before the shell saves them.** Redirecting CLI output to a file does not make a large JSON log complete. For preservation checks, print bounded pages or a compact ID/path/hash list and verify its entry count. A truncated full-row log is not a complete baseline. The CLI cuts printed output at 10,000 characters, and in a trace the cut drops the lines at the end, which are usually the ones you wanted. Filter inside the runner (for example, skip the dev server's module requests) instead of filtering the saved output.
- **Assertions in runners:** Playwriter 0.5.0 allows `require("assert")` but refuses the `node:assert/strict` subpath. Also, `deepStrictEqual` can reject equal arrays returned by `page.evaluate` because the sandbox and browser results have different prototypes. For a fixed JSON result, compare `JSON.stringify` values with `strictEqual`, or assert each scalar field. Neither harness failure counts as a failed product assertion. Fix the assertion and rerun the check.
- The global `playwriter` command may not exist on this machine. Run it through Vite Plus: `vp env exec pnpx playwriter`.
- Create sessions and run CLI calls from the task's personal `+ai` folder so generated scratch files stay outside the repository. Load repo helpers through absolute `-f` paths; the CLI reads them before sandbox execution. Check `session list` before trusting sandbox paths. Propose documentation memories through the harness, then edit them with the agent's targeted edit tool.
- In this repo, run Playwriter through Vite Plus, for example `vp env exec pnpx playwriter browser list`.
- **`pnpx playwriter` fails with `ERR_PNPM_NO_IMPORTER_MANIFEST_FOUND` (`No package.json ... dlx\<hash>\<id>\node_modules\playwriter`) after it adds ~196 packages.** The cause is the Claude desktop app, not Playwriter. It is a Microsoft Store (MSIX) app, so its processes get a private copy of `AppData\Local` under `AppData\Local\Packages\Claude_<id>\LocalCache\Local`. pnpm 10 links dlx packages with junctions that hold the absolute real `AppData` path. Node follows the junction to the real folder, which is empty, and gets `ENOENT`. pnpm 12 makes relative symlinks, so it works. Since 2026-10-21 the repo pins pnpm 12, so this happens only in a checkout that still pins pnpm 10. Fix there: keep the pnpm cache outside `AppData`. On this machine `%USERPROFILE%\.npmrc` sets `cache-dir` to `.pnpm-cache` in the user profile folder (pnpm 12 does not read it). Check with `vp env exec pnpm config get cache-dir`. Verified 2026-10-17 with pnpm 10.33.0 and playwriter 0.8.0, and 2026-10-21 with pnpm 12.14.0.
  - pnpm 12 (outside the repo, for example in the personal `+ai` folder) does not read `cache-dir` from `.npmrc`. `pnpm config get cache-dir` prints `undefined`, the cache lands in `AppData\Local\pnpm-cache`, and `pnpx playwriter` fails with `ERR_PNPM_CLI_DLX_READ_MANIFEST` (`Failed to read the installed manifest ... The system cannot find the path specified`). Set the env var in the same shell call first: `$env:pnpm_config_cache_dir = "$env:USERPROFILE\.pnpm-cache"`. Then `config get cache-dir` prints that path and `pnpx playwriter` works. Verified 2026-10-19 with pnpm 12.14.0.
- When a nested CLI's `--help` shows Vite Plus help, pass the command after `vp env exec -- ... --help`. Check the printed command name before treating that output as the nested tool's documentation.
- Do not use Vite Plus package-filtered execution for Playwriter; it changes the cwd to `packages/app`. Keep the personal task folder as cwd and pass absolute helper paths.
- Use extension mode by default. Use direct CDP only when the user asks or when the documented Edge/Playwriter recovery flow requires it. Load the Edge remote-debugging skill before that recovery.
- This repo forbids Bun and `bunx`; translate any Playwriter docs that mention `npx`/`bunx` to `vp env exec pnpx playwriter`.
- In PowerShell, do not use the `--%` stop-parsing token with `vp env exec pnpx playwriter` — `vp env exec` consumes the token and the CLI then misreads the JavaScript as a command name (`Unknown command: ...`; observed twice, latest 2026-08-01). For short snippets use PowerShell single quotes around `-e` with double quotes inside the JavaScript; for anything longer use `-f`. Windows PowerShell 5.1 (the agent's default `powershell.exe`) strips those inner double quotes when it calls a native program, so `"nested"` reaches the CLI as the bare name `nested` (`ReferenceError`, or `SyntaxError` on `"\n"`; seen 2026-10-17). There, put every snippet in a `-f` file in the task's personal folder.
- When `--%` is not usable, keep `-e` snippets very small and verify a trivial string command first, for example `console.log('hello')`.
- Through `vp env exec ... pnpx.CMD playwriter`, `--% -e` can still misparse JavaScript with object literals or arrow functions. Use `-f` runner files for any nontrivial probe, even when the script is only a few lines.
- Avoid JavaScript template literals in PowerShell `-e` snippets. PowerShell treats backticks as escapes, so use string concatenation or put the script in a file/here-string before passing it to Playwriter.
- **Runner code is plain JavaScript, not TypeScript.** The executor compiles the snippet with `node:vm`, so any TypeScript syntax is a parse error: `el as HTMLElement`, `(x as any)`, and parameter or return type annotations all fail with `SyntaxError: Unexpected identifier 'as'`, and the CLI then exits 9 with the libuv `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`. The relay is fine — read the `SyntaxError` above the assertion instead of starting recovery. This bites hardest when copying a snippet out of repo `.ts` source. Drop the casts; inside `page.evaluate` the DOM values are already untyped. `import.meta` is unavailable there too, so read Vite env values from `packages/app/.env.local` instead of the page. Verified 2026-08-14.
- **`fs` and `os` are not globals in the sandbox, and `await import(...)` is a trap.** Only `require` is there. Verified 2026-08-23: bare `fs.readFileSync(...)` throws `ReferenceError: fs is not defined`, while `require("node:fs")` and `require("node:os")` both work and `os.tmpdir()` answers the real `%TEMP%` under a Windows relay. The repair everyone reaches for next is the dangerous one: the executor compiles with `node:vm`, so `await import("node:fs")` throws `TypeError [ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING]`, and left uncaught it takes the CLI client down with the same libuv `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` (exit 9) as the entries above. **That exit looks exactly like a dead relay, and it is not one.** Do not restart the relay for it — other agents share it and a restart destroys every session in every repo. Wrap the call in `try/catch` if you want to see the error cleanly, or just use `require`. Better still, when the goal is only to get a file onto the page, skip the sandbox filesystem and pass `addScriptTag({ path })` so Playwright reads the file itself.
- **`vp env exec` passes only the FIRST line of a multi-line `-e` argument.** Everything after the first newline is dropped with no error, and this one cause explains every confusing `-e` failure below it. Verified 2026-08-23, four measurements: a two-line `-e` printed `LINE-ONE` and never `LINE-TWO`; the same shape with a silent first line printed `Code executed successfully (no output)` and exited 0, which reads exactly like a script that ran and had nothing to report; a `//` comment on the first line left the executor's own wrapper commented out, so the run died with `SyntaxError: Unexpected end of input` on the rendered source `(async () => { // a note })()` and the CLI exited with the libuv assertion; and a single-line `-e` with a trailing `//` comment ran fine, so the comment is not the problem — the newline is. Put any multi-line script in a `-f` runner file.
- **A helper's own `console.log` is dropped when a later call invokes it.** Each `-e`/`-f` call compiles a fresh `node:vm` script, and a function parked on `state` keeps the `console` of the call that installed it. Verified 2026-08-23: a logger installed in call 1 printed normally in call 1, and in call 2 it still ran and still returned its value while its log line never reached the CLI. So `sweep()` in `overlay-blocking-helpers.js` and the trailing `console.log` in `auditAccessibility` print only when the sweep or audit runs in the same call that installed the file. Read the **returned** value in your own call instead of expecting a helper to narrate, and do not read a silent helper as a helper that did nothing.
- **Write runner and generator files with the editor's file-write tool, not with a shell heredoc from the agent's Bash tool.** Verified 2026-09-06 in Claude Code: a `cat > gen.mjs <<'EOF'` heredoc whose JS template literal held `\\n` landed on disk as `\n`, so the file it generated carried a real newline inside a string and failed to parse with `Unterminated string`. The quoted heredoc is not at fault; the agent tool rewrote the backslashes before bash saw the command, and a `grep 'foo\\n'` from the same tool matched nothing for the same reason. Keep heredocs for text without backslashes.
- **Do not use `window.__qa` for your own values.** It is the app's dev QA hook (`packages/app/src/lib/app-qa.ts`). A runner that stored a call result in `window.__qa` broke the hook until the next reload, and later read `{}` instead of its result, because the app wrote the hook again. Give page-side scratch values a name of your own, such as `window.__qaTrashCheck`, and delete them when the check ends. Seen 2026-11-15.
- **Put "set the input" and "run the write" in one runner file.** A Playwriter CLI call can fail before it runs any code, for example with `EBUSY: resource busy or locked, open '...\.pnpm-cache\dlx\...'` when two calls start close together. If one call saves the next action in `state` and a second call runs it, a failed first call makes the second one run the older saved action again. Build one file that sets the input and starts the write, and check its own log line before you read the result. Seen 2026-11-15.
- **Git Bash rewrites an argument that looks like a path.** `node script.mjs path=/g4-x` reaches Node as `path=C:/Program Files/Git/g4-x`, so a lookup by that path finds nothing and looks like missing data. Pass node ids instead of app paths, or set `MSYS_NO_PATHCONV=1` for that command. Seen 2026-11-15.
- `vp env exec pnpx playwriter session new --browser $browserKey` can print status text plus the session id. Parse the `Session <id> created` line instead of using the whole trimmed output as the id.
- Never pipe `playwriter session list` to `head`, `Select-Object -First`, or any other early-close consumer. The CLI then waits on a half-closed pipe and the process hangs until it is killed. Read the full `session list` output. Verified 2026-08-16.
- If multiple browsers are reported, do not use auto-selection. Run `vp env exec pnpx playwriter browser list`, identify the browser that exposes the target app tab, and pass its exact full reported key to `--browser`. Current keys can look like `install:Edge:<id>`; do not add a `profile:` prefix or copy an old key from this file.
- A connected Edge install can have a missing profile label. App account and profile metadata alone do not prove the active profile. First use supported browser/profile reads. If those fail, check the installed Playwriter source for its profile-local install-ID key and relay ID format. A bounded read of only that key and its immediate value in the chosen real profile's Playwriter extension log can link the profile to the connected install. Live files may need `.NET File.Open` with read access and `FileShare.ReadWrite | FileShare.Delete`. Check the exact key/value pair and its stored length; print only match booleans, count and freshness. Save the method and personal paths only in the run's personal notes. Never dump other extension values, browser history or credentials. Verified with Playwriter 0.8.0 on 2026-10-09; recheck the installed source before reuse.
- Extension mode can be connected and able to create/control its own blank tab while `bindOpenTab({ urlIncludes: 'localhost:5173' })` still fails because the existing app tab was not Playwriter-enabled. If CDP `http://127.0.0.1:9222/json/list` shows the target tab and extension binding cannot see it, either enable Playwriter on that tab or use direct CDP as the documented fallback; when the dev server is down, the same tab may appear to Playwright as `chrome-error://chromewebdata/` with title `localhost`.
- The cheapest answer to that failure is usually **not** enabling the extension on the user's tab: open your own with `state.page = await context.newPage()`, set `state.appPlaywriterHarness.page` to it as well, and `goto` the route. A tab Playwriter created is enabled by construction, and the run then owns the tab, which the "the human can drive your bound tab" entry below recommends anyway. Verified 2026-08-13 after `bindOpenTab` found nothing while `context.pages()` listed only an unrelated app. Two follow-ups: `goto` on `/files` does not finish inside the CLI budget (use the fire-and-forget + poll pattern below), and `data-app-ready` can read `false` for a few seconds after the URL is already correct.
- An awaited `context.newPage()` can take longer than the 5 s budget in extension mode. The call times out, but the tab still opens, so a retry leaves two `about:blank` tabs. Start it without `await`, end the call, then take `context.pages().at(-1)` in the next call and close any extra blank tab you made. Verified 2026-10-01. Check that the tab you take reads `about:blank` before you navigate it: the new tab can still be missing in the next call, and `at(-1)` is then one of the user's tabs. On 2026-11-17 a `goto` sent that way replaced the user's open search page. Pick it with `context.pages().findLast((p) => p.url() === "about:blank")`, and stop when there is none. A `goto` started on a new tab that stays in the background can do nothing: the URL stays `about:blank`. Call `await page.bringToFront()` first, then start the `goto`. Seen 2026-11-17 on playwriter 0.11.0.
- A **strict-mode ambiguous locator click can crash the CLI the same way instead of reporting the violation.** Verified 2026-08-24: `frameLocator(...).getByRole("button", { name: /^#design-review/ }).click()` matched two buttons (a channel link and a Threads-view summary whose text starts with the channel name), and instead of Playwright's strict-mode error the CLI died with the libuv `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` (exit 9). The session survived. Treat an assertion exit right after a `click()` as a possible ambiguity: re-run a `count()` on the same locator before retrying, and prefer a class-scoped locator with `hasText`.
- A **throwing harness helper** (for example `bindOpenTab` with no match) kills the CLI client with the same libuv assertion as the out-of-CWD `fs` read below (`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`, exit 9). The stack above it is the real error — read it first, do not start relay recovery on the assertion alone. The relay usually survives, but not always: on 2026-08-21 one of these crashes was followed by `session list` printing `No active sessions`, so a long-lived session and everything on its `state` were gone (and the app tab it had been driving was closed). Keep the values a run depends on — ids, paths, keys — in the runner file or in your own notes, not only on `state`, and re-check `session list` after any assertion exit before assuming your session is still there.
- For long or assertion-heavy flows, keep the runner under `../experiment--t3-chat-+personal/+ai/<topic>-YYYY-MM-DD/` and run `vp env exec pnpx playwriter -s $session -f $scriptPath --timeout <ms>`. The CLI reads the `-f` file before sandboxed code runs, so the sibling-directory path works. Embed dynamic input in the runner or assign it to `state` in a short separate call. Do not put runners, prompts, or output in the repository or OS temp directory.
- **The sandbox `fs` runs inside the relay server process, and the relay can live on Windows or in WSL.** The CLI always runs on Windows here, but the executor runs wherever the relay was started: whichever side runs Playwriter first after a reboot spawns the relay and owns port 19988, and WSL2 forwards that port to Windows, so the Windows CLI silently talks to a WSL relay. Confirmed 2026-08-02: the relay was a WSL process from 2026-07-31 to 2026-08-02 (spawned under the Cursor WSL remote agent), which made the sandbox report `process.platform === "linux"` and a POSIX `/tmp`. It is back on Windows since 2026-08-02, and a logon Scheduled Task (`playwriter-relay-windows`) now triggers a Windows relay spawn at every logon so Windows wins the port race after reboots. Upstream bug report: https://github.com/remorses/playwriter/issues/107. Detection: run `vp env exec pnpx playwriter session list` — a CWD column like `/home/<user>/C:\Users\...` means a WSL relay. Root cause in playwriter 0.4.0 (latest, same code on main): the CLI sends its Windows cwd, and the Linux relay joins it naively with `path.resolve` (`dist/executor.js:259`, `dist/scoped-fs.js:19,41`). There is no option or env var to set the allowed dirs. Also `playwriter logfile` always prints the Windows log paths, but a WSL relay writes to WSL `~/.playwriter/relay-server.log` — read that one through `wsl -d Ubuntu`.
- To move the relay back to Windows: coordinate with any other agent using Playwriter first (killing the relay destroys ALL sessions, including the other repo's), then `wsl -d Ubuntu -- pkill -f playwriter-ws-server`, then run any Playwriter command from PowerShell — the CLI spawns a Windows relay itself. After that, sandbox fs writes reach the real Windows disk again and `--browser headless` works. A later WSL-side Playwriter run spawns its own second relay inside WSL without stealing the Windows port; the race only restarts at the next reboot, and the `playwriter-relay-windows` logon task exists to win it. Verified 2026-08-02: this recovery worked end to end (sandbox reports `win32`, a tmpdir write landed in `%USERPROFILE%\AppData\Local\Temp`, repo-relative reads work, headless session creation works). Do not use `playwriter serve --host localhost` for this: it can bind only IPv6 `::1`, which the CLI's IPv4 `/version` check never sees.
- **Starting a relay by hand on playwriter 0.5.0 needs `--host 127.0.0.1`, and "already running" can be true while Windows sees no listener.** Bare `playwriter serve` now refuses with `Authentication token is required when binding to a public host` — it treats the default bind as public and wants `--token`. With `--host 127.0.0.1` you get one of two answers, and both are informative: `Playwriter server is already running on port 19988`, or a `net` listen error. Check `netstat -ano | grep 19988` before believing either. **A WSL relay owns the port without appearing as a Windows LISTENING socket** — you see only client sockets in `TIME_WAIT`/`ESTABLISHED` — so "already running" plus no Windows listener means WSL has it, the same state the CWD column reports. That is not a broken relay and not something to fix; it is somebody else's relay. Observed repeatedly on 2026-09-04, when the relay changed owner five times in one session.
- **Relay churn destroys sessions mid-run, so write runners that do not depend on a stored `state.page`.** When the relay is replaced, `session list` restarts its ids and your session is gone with everything on its `state`. Your old id can then belong to another agent: on 2026-10-10 `-s 1` pointed at another repo's session after a restart. Check the CWD and GROUP columns before you reuse an id; the next command fails with `Session N not found`, `fetch failed`, or a hang. The cheap defence is to open each runner with `const page = context.pages().find((p) => p.url().includes("localhost:5173")) ?? (await context.newPage()); state.page = page;` — then recovery is `session new` plus a re-run, with no re-binding step and nothing lost. This is the same lesson as the `state`-survival note above, applied to the runner rather than to your notes.
- **A new Playwriter version restarts the relay by itself.** `pnpx playwriter` takes the newest version. When it is newer than the running relay, the first call prints `CDP relay server version mismatch (server: 0.10.0, client: 0.12.0), restarting...`, and every session in every repo ends. Seen 2026-11-21. After it, the tabs you opened are still in Edge but no session sees them: a new session's `context.pages()` held only another agent's tab. Do not drive that tab. Open your own with `context.newPage()`.
- Which sandbox paths work depends on where the relay runs. Under a **Windows** relay, relative output paths such as `page.screenshot({ path })` resolve against a non-repo CWD (observed `%USERPROFILE%`), and `fs.readFileSync` rejects absolute repo paths with "access outside allowed directories" while repo-root-relative read paths work. Under a **WSL** relay (the state from 2026-07-31 to 2026-08-02), no repo path works at all: repo-relative, absolute `C:/...`, and session-cwd-relative paths all fail with ENOENT on the joined `/home/<user>/C:\...` path, and only sandbox `/tmp` (= WSL `/tmp`) reaches a real disk. Either way, install helpers with `-f` and an absolute path so the CLI reads the file from the real Windows disk before the sandbox starts.
- With a Windows relay (the state since 2026-08-02), absolute Windows output paths and `os.tmpdir()` writes work normally; everything below applies while the relay is in WSL (check `session list` first, see the relay-topology entry). `page.screenshot({ path })` never reaches the real Windows disk while the relay runs in WSL, not even with an absolute `C:/...` path. The sandbox fs is the relay host's real filesystem, and on POSIX a `C:/Users/...` path is not absolute, so it is joined under the session's mangled base dir inside WSL instead of the Windows disk. The old temp-dir route is dead too (re-verified 2026-08-02 on playwriter 0.4.0): `os.tmpdir()` resolves to WSL `/tmp`, and a session-cwd write fails with the joined-path ENOENT (`/home/<user>/C:\Users\...`), so no sandbox `fs` write reaches the Windows disk at all. **Working route: write the Buffer to sandbox `/tmp`, then copy it out with WSL.** The sandbox `/tmp` IS WSL Ubuntu's `/tmp` (verified 2026-08-02: a file written by the sandbox shows up in `wsl -d Ubuntu -- ls /tmp`), so `wsl -d Ubuntu -- cp /tmp/shot.png "/mnt/c/Users/<user>/...target..."` lands the real file. The reverse direction works too: `wsl -d Ubuntu -- cp /mnt/c/...source... /tmp/ref.png` stages files the sandbox can read (for example upload references). Fallback if WSL copy is ever unavailable: print `buf.toString("base64")` in `CHUNK:`-prefixed slices of ~2500 chars (the executor caps one call's total output at 10000 characters — `dist/executor.js:1314`, no flag to raise it — and strings nested inside logged objects are cut at 1000 by `util.inspect`; a string logged directly is only subject to the 10000 total, so park the string on `state` and print the remainder in later calls), then collect in PowerShell (`Select-String -Pattern "CHUNK:([A-Za-z0-9+/=]+)"`, join, `[Convert]::FromBase64String`). Use the browser-download trick below only if that write is rejected: `await page.bringToFront()` (a backgrounded tab makes `Page.captureScreenshot` time out), `const buffer = await page.screenshot({ scale: "css" })`, then open `context.newPage()`, `setContent` a `data:image/png;base64,...` anchor with a `download` attribute, click it through Playwright so it counts as a user gesture, and close the tab. Move the file out of `~/Downloads` afterwards with a normal shell command. Use a fresh tab every time: Chromium blocks repeated automatic downloads from the same origin after the second one, and `Page.setDownloadBehavior` over CDP does not lift that block.
- In extension mode, `download.saveAs(<path>)` fails with `ENOENT` on a relay artifact path, but the download itself succeeds and lands in the real `~/Downloads` folder under `download.suggestedFilename()`. Read or hash it there with a normal shell command, then delete the copy. Verified 2026-08-01 with a PDF download from `/files`.
- `resizeImageForAgent` does **not** put the picture in front of the agent, even though the Playwriter docs say the resized image is included in the response. It returns `{ buffer, mimeType, path }` and nothing renders. To actually look at a screenshot, save it with `page.screenshot({ path: <absolute Windows path>, scale: "css" })` and then open that file with the agent's own file-read tool. Verified 2026-08-12 in Claude Code.
- `context.newCDPSession(state.page)` fails in extension mode (`Protocol error (Target.attachToBrowserTarget): No tab found`) and takes the CLI client down with the libuv `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` (exit 9). The relay is fine — do not run relay recovery. **Amended 2026-08-23: the CDP conclusion on this line was wrong, the rest of it is not.** `newCDPSession` really does fail this way, and "the relay is fine — do not run relay recovery" really does hold; relay recovery kills every Playwriter session in every repo. But `Emulation.setDeviceMetricsOverride` IS reachable, through `context.newCDPSession(state.page)` in the non-extension session shape and through `SKILL.md:59`'s route, so you CAN narrow the viewport. Squeezing the container in the page (`el.style.maxWidth = "560px"`, screenshot, then clear the inline style — the truncation recipe in `snippets.md`) is still the cheaper move when you only need one element narrow, because it changes no page-level media queries. Reach for real emulation when the layout you are chasing depends on a media query. Verified 2026-08-13, amended 2026-08-23. Verified again 2026-09-05: `getCDPSession({ page })` also carries `Input.*` (IME composition and keyCode-229 key events), and `Input.imeCommitComposition` does not exist in this Chrome — end a composition with `Input.insertText`.
- **Viewport, media, and zoom emulation.** `page.setViewportSize` and CDP `Emulation.setDeviceMetricsOverride` work. `Emulation.setPageScaleFactor` can return success without changing layout; check the actual dimensions. `page.emulateMedia` failed in extension mode on 2026-08-23, but direct CDP works through `const cdp = await getCDPSession({ page })` (verified 2026-09-12). Call `cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })`, then check `matchMedia("(prefers-reduced-motion: reduce)").matches` and the affected computed styles. Clear it with `{ features: [] }`. `page.keyboard.press("Control++")` did not change `innerWidth`, `innerHeight`, or `devicePixelRatio`; do not report that as browser zoom. A smaller viewport checks reflow, but does not prove real zoom. Emulate a width with the four-parameter form `Emulation.setDeviceMetricsOverride({ width, height, deviceScaleFactor: 1, mobile: false })` — CDP requires all four. Capture `page.viewportSize()` and `Page.getLayoutMetrics().cssVisualViewport` before the first override, wait ~400ms after each call so ResizeObserver and the React commit land, and verify with `document.documentElement.clientWidth` rather than `innerWidth` (a classic scrollbar takes ~15px). Restore in this order: `page.setViewportSize(original)` when it was not `null`, `Emulation.clearDeviceMetricsOverride`, `Emulation.resetPageScaleFactor`, then re-read both values and a screenshot. The full recipe is "Emulate A Narrower Viewport" in `snippets.md`.
- **Native zoom in an isolated Chrome browser.** On 2026-10-29, `chrome://settings/appearance` exposed the native `Page zoom` combobox. Save its original value, select `200%`, then verify that app `devicePixelRatio` doubles and layout width halves while the outer window stays the same size. The native value changed from `1` to `2`; no CSS or CDP zoom was used. Restore the original setting and window bounds afterward. DOM checks prove only the controls they reach; a failed screenshot is not visual evidence. Keep this test in the owned scratch profile.
- **Clearing CDP device metrics leaves Playwright's viewport cache unchanged.** Verified 2026-09-07: after `Emulation.clearDeviceMetricsOverride`, `page.viewportSize()` still returned 512×384 while `Page.getLayoutMetrics().cssVisualViewport` was 2312×1300. Calling `setViewportSize({ width: 512, height: 384 })` again did nothing, and a screenshot cropped the desktop page to the stale size. Compare both values before trusting a resize. To restore, call `page.setViewportSize(originalSize)` before clearing the CDP override. If they already disagree, set explicit CDP metrics for the test size, then restore both. Inspect the saved screenshot too.
- **A magnified page can still report scale 1.** On 2026-09-20, the user and a screenshot showed a cropped, enlarged page while `visualViewport.scale`, CSS zoom, and `Page.getLayoutMetrics` all reported 1. With `page.viewportSize()` already null, `Emulation.clearDeviceMetricsOverride` followed by `Emulation.resetPageScaleFactor` restored the full view. Use `getCDPSession({ page })`, then inspect a fresh screenshot and check toolbar hit targets. The metrics alone did not prove the view was correct.
- **The sandbox `fs` cannot write into the personal `+ai` folder**, even with a Windows relay and an absolute path: ScopedFS allows only the session's own directories, and the folder is outside every one of them. The write fails with "access outside allowed directories", which reads like a permissions problem with the folder and is not. Write to `os.tmpdir()` from inside the sandbox, then move the file with a normal shell command. Runners passed with `-f` are unaffected — the CLI reads those from the real disk before the sandbox starts — so a runner may live in `+ai` while its OUTPUT may not be written there directly. Exception: a session created with `session new` from that `+ai` folder (or a parent of it) can write there, because the folder is then inside the session CWD. Use forward slashes in the path: backslashes inside an `-e` string get eaten, and the broken path fails with the same EPERM. Verified 2026-09-23 saving frames from a session created in the task folder.
- **A plugin frame is narrower than the layout viewport, and the difference is not a constant.** The host chrome around the frame takes width, so a frame inside a 1440px viewport is not 1440px wide. Measured 2026-08-23: **−40px from 720 up to 1440, and −55px at 390** — so a value derived by subtracting a fixed number from the viewport is wrong at one end or the other. Never compute the frame width from the viewport. Read it from inside the frame (`window.innerWidth` in frame context, or the frame element's own `getBoundingClientRect().width`) before asserting anything about a breakpoint, or a reflow check lands on the wrong side of one.
- **Local worker lists do not prove native worker state.** In Playwriter 0.7.0, `Target.getTargets` reads the relay's cache. The relay keeps page and iframe targets and drops workers. An empty `page.workers()` or worker-filtered target list does not prove creation failed or that a worker is paused. Use fixed page markers for creation, message, and error, or a saved remote attachment trace. Do not resume a worker based on an empty list. See the pinned [target filter](https://github.com/remorses/playwriter/blob/33d5c5a2c5ebf702e387d94d609e038c98e0acec/playwriter/src/cdp-relay.ts#L60) and [cached target reply](https://github.com/remorses/playwriter/blob/33d5c5a2c5ebf702e387d94d609e038c98e0acec/playwriter/src/cdp-relay.ts#L757).
- Playwriter execute snippets do not automatically provide Playwright Test's `expect`. Use manual polling or import only the small assertion utility you need.
- The CLI's cwd is not always the repo root even without `--filter`: after any earlier `pnpm --filter <pkg> exec` in the same shell it can be `packages/app`, and `-f .agents/skills/...` then fails with `File not found: packages\app\.agents\...`. Pass the harness script as an absolute path instead of a repo-relative one.
- Assigning `state.page = await context.newPage()` does **not** move the harness. `getHarnessPage()` prefers `state.appPlaywriterHarness.page`, pinned when the harness was installed, so `observe()` and `auditAccessibility()` keep reporting the **old** tab while every raw `snapshot({ page: state.page })` shows the new one — the two disagree in silence and the run looks merely confusing rather than wrong. Harness 0.6.1 logs `[harness] state.page … is not the bound tab` when they differ and skips closed tabs. Call `bindOpenTab(...)` (it sets both) or assign `state.appPlaywriterHarness.page` yourself. The pin also survives across sessions on the same relay: on 2026-08-18 it still pointed at another app (`http://127.0.0.1:7373/#/grid`) from an earlier run, and `auditAccessibility` did not report the wrong tab — it just timed out. Read `state.appPlaywriterHarness.page.url()` before debugging a harness call that hangs. `auditAccessibility` takes a `frame` argument and uses it instead of the pinned tab, so `auditAccessibility({ selector, frame: state.page })` is the one-line fix when your runner navigated `state.page` itself (verified 2026-09-15: the pin was still on `/chat` while `state.page` held `/files?view=diff_editor`, and the audit timed out on a selector that was plainly on screen).
- **The Playwriter default `page` global is not the bound tab.** After `bindOpenTab`, `state.page` and `state.appPlaywriterHarness.page` point at Council, but a runner that uses the injected `page` still drives the session's first tab. Verified 2026-08-26: that first tab was another local app, so `page.frameLocator(".PluginsUiFrame")` found 0 meetings, `Get host room link` timed out, and a card dump looked like the Council list had vanished. Use `state.appPlaywriterHarness.page` (or `state.page` after a proven bind) in every Council click and read. Print only whether the URL contains `/plugins/council/`, never the full URL if it can carry ids.
- **The human can also CLOSE the bound tab while you run**, and that failure does not look like a closed tab. The call prints `[WARNING] Page closed (url: …) for state.page`, then `page.evaluate: Target page, context or browser has been closed`, and ends with the same libuv `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` (exit 9) as the out-of-CWD `fs` read below. The relay is fine and `state` survives. Do not run relay recovery or `session reset`: print `context.pages().map((p) => p.url())`, then either open your own tab (`context.newPage()`, set both `state.page` and `state.appPlaywriterHarness.page`) or re-`bindOpenTab(...)`. Verified 2026-08-13. A runner that rebinds with `state.page ??= …` keeps the closed page, because a closed page is still an object. Check `!state.page || state.page.isClosed()` instead (seen 2026-09-30).
- **A rerun of a runner that does `state.handler = …; page.on(event, state.handler)` leaks the first listener.** The second run replaces the reference, so `page.off(event, state.handler)` removes only the newest one, and counts double. Remove the old handler at the top of the runner before you add the new one. To clean up a lost handler, match it by its own code: `page.listeners("response").filter((fn) => String(fn).includes("<unique text>"))`, then `page.off` each match. Do not call `removeAllListeners`. Seen 2026-10-18.
- **Closing a page that is stored in `state` prints its full URL.** `await state.x.close()` makes the CLI print `[WARNING] Page closed (url: …) for state.x`, even when your own code closed it on purpose. On a `/share/<token>` page that line holds the live token. Navigate the page to `about:blank` first, or turn the link off before you close the tab. Seen 2026-09-30.
- **`context.grantPermissions(["clipboard-read", ...])` fails in the extension browser** with `Protocol error (Browser.grantPermissions): No tab found`. So `navigator.clipboard.readText()` cannot read what a Copy button wrote. To get the share URL from `Copy link`, swap `navigator.clipboard.writeText` for a spy before the click, keep the text in `state` without printing it (it holds the token), then put the original back. The spy recipe is in `files.md` ("Assert the clipboard through a `writeText` spy"). Seen 2026-10-23.
- **Accessibility audit results include the full page URL.** Run the audit in a later CLI call than the harness install: its own log can print the URL in the install call (see the helper-log entry above). Before printing the returned result on a public share page, remove its `url` field. Print only the fields needed for the check. A whole-result dump can expose the live token. If that happens, turn that task link off at once and use a new link for later checks. Seen 2026-10-01.
- **The human can drive the bound tab while you run.** It is their browser: a tab bound to `/files` can be on `/chat` by the next call, and every probe then reports the new route's DOM as if the old one had broken (0 treeitems, `controlCount: 0`). Print `state.page.url()` alongside any surprising empty result before debugging the app. For anything long or blocking, work in a tab the run owns — `context.newPage()`, set **both** `state.page` and `state.appPlaywriterHarness.page`, then close only that tab at the end and reassign both back.
- **Playwriter injects its own toolbar over the app header's top-right corner, and it blocks clicks there.** `<div data-playwriter-toolbar="1">` is appended to `<html>` (not `<body>`, so a `document.body.children` dump never shows it) at `position: fixed; top: 12px; right: 12px; z-index: 2147483647`, covering roughly a 65×32 box. Despite its inline `pointer-events: none`, both `document.elementFromPoint` and Playwright's actionability check return it, so `locator.click()` on a header icon button fails with `<div data-playwriter-toolbar="1"></div> intercepts pointer events`, and `auditAccessibility` lists those buttons under `blockedHitTargets` with a class-less `div` as `topAtCenter`. On `/files` that is `Search file contents (Ctrl+Shift+F)` and `Notifications`. It is a Playwriter artifact — a real user without the extension attached is unaffected — so do not report it as an app bug and do not chase the app's z-index. Activate the button with `locator.focus()` + `keyboard.press("Enter")` instead (verified 2026-08-11: the search palette opened, `Escape` closed it). Tell it apart from app elements by reading its attributes (`data-playwriter-toolbar`), not its class. The toolbar also takes **keyboard** focus: it is a shadow host with focusable children, and because it sits on `<html>` Ariakit's modal `inert` marking never covers it, so a focus-trap Tab walk on any open MyModal dialog records two out-of-dialog stops on `[data-playwriter-toolbar]` (then one transient `BODY` stop) before wrapping back into the dialog. That reads exactly like a trap leak and is the harness, not the app — check `activeElement.closest("[data-playwriter-toolbar]")` before reporting one (verified 2026-08-25 on the plugin update-consent dialog).
- **On `/files`, `auditAccessibility` lists most of the sidebar tree as `blockedHitTargets`, and almost none of it is a bug.** A body-wide audit of that route reported 341 controls with **zero** unlabeled, but around thirty entries under `blockedHitTargets`: `Expand folder <name>`, `Add file to <name>`, `Add folder to <name>` and `More actions for <name>`, repeated for every folder. Their `topAtCenter` is `FilesSidebarTopSection` or `MyInputArea FilesSearchInput-area`. Those two are the sidebar's sticky top bar and its search box, and the listed rows are simply scrolled up underneath them. The audit hit-tests an element's geometric centre wherever it currently sits, so any row above the visible area of a scrolling list reports as covered. Scroll the row into view first (`computer scroll_to`, or the `.FilesSidebar-content.app-scrollable` container) and re-audit before believing a single one of them, and do not report them as app defects. The same route also reports three `smallTargets`: the two 8px splitters (`Resize files sidebar`, `Resize comments and agent sidebar`) and `Open TanStack Router Devtools`, which ships only in dev. Verified 2026-09-14.
  Re-checked 2026-09-25 on `/w/qa-browser/home/files?nodeId=root` at 1440x900 (86 controls). Harness 0.6.6 no longer reports clipped toolbar buttons or sr-only disclosures (see the half-scrolled entry below), so blocked went from 15 to 8. All 8 left are by design. The splitters are `8x9999` on purpose: the control is 9999px tall, overlaps its neighbours by about 3px, and so covers one edge of the tree row, the editor, and the sidebar tab panel. The splitter is a real control: Tab reaches it, arrow keys change `aria-valuenow`, and its hover grip is 24x52. Each folder explorer `Open <name>` overlay link has its right corners under the actions cell. That is the row pattern in `AGENTS.md`: the actions column sits above the primary action. `click({ trial: true })` passes on all of them.
- `auditAccessibility({ selector })` resolves with `document.querySelector`, so it audits exactly **one** element. A comma-separated list like `"main, aside, [role=tree]"` silently audits only the first match and reports a small `controlCount` that looks like a clean route. It also returns `controlCount: 0` with all-empty finding lists when it runs against a blank/reloading tab, which reads identically to "no problems found". Use the default `"body"`, and sanity-check `controlCount` against `document.querySelectorAll("button").length` before believing a clean result.
- `auditAccessibility` also returns `controlCount: 0` for a region behind an open modal. Ariakit marks `.RootLayout` `inert` while a modal is open, and the audit skips inert controls. So the audit is right, but it looks like a clean region. A review modal can stay open after you start a Discard or Save: `.FilesPendingReviewModal` stays up while the run waits in its queue. Check `el.closest("[inert]")` on your region first. Then either audit the modal by its class, or close it (`Hide` does not stop the run) and audit again. Verified 2026-09-24 on the Pending panel: 0 controls with the modal open, 8 after `Hide`.
- A plugin frame in a background tab can stay on its loading text, so a frame audit finds 0 controls and no findings. The Gmail page stays on "Loading Gmail status…" until the tab is in front, and the frame can go back to that text when the user switches tabs. Call `bringToFront()`, wait for a control you expect (`frame.waitForSelector("select")`), and only then audit. Seen 2026-11-15: an off-switch check of the "Old mail to save" select read `smallTargets: []` both with and without the fix, because the select was not on the page.
- `latestLogs()` without a prior `bindOpenTab(...)` reads whatever tab the harness defaulted to, which may be a completely different app. Symptom: logs full of third-party SDK noise (Intercom, FullStory, Churnkey) that the app under test does not use. Always `bindOpenTab({ urlIncludes: 'localhost:5173' })` before trusting a log read, and note that passing `{ page: state.page }` alone does not fix it.
- `latestLogs()` returns an array of **preformatted strings** (`"[error] Sending form data..."`), not `{ type, text }` objects. A filter that reads `l.type` / `l.text` sees empty fields and reports zero matches, which looks like the log never happened. Match with a regex over the whole string. Verified 2026-08-16.
- `latestLogs({ sinceLastCall: true })` can return `[]` right after a new line arrived. Seen 2026-09-05: a Convex mutation `console.log` (forwarded to the browser as `[CONVEX M(files_nodes:yjs_push_update)] [LOG] ...`) was missing from the "since last call" read, and `getLatestLogs({ page: state.page, search: /<marker>/ })` over the whole buffer then listed it. An empty "since" read is not proof that nothing happened. To assert a specific line, put a unique marker in it and search the whole buffer for that marker.
- If the user says the extension is active but `vp env exec pnpx playwriter browser list` reports `No browsers detected`, use the background relay-restart recipe in `snippets.md`, then check again. If Edge itself must be restarted or direct CDP is required, load `%USERPROFILE%/.cursor/skills/edge-remote-debugging-mcp/SKILL.md` and follow its profile validation and bundled-script workflow. Do not invent an Edge profile path or launch command here.
- After restarting the relay with `--host localhost`, include `--host localhost` on subsequent `playwriter` commands. For direct CDP sessions through that relay, auto-discovery is treated as remote; read `http://127.0.0.1:9222/json/version` and pass the explicit `webSocketDebuggerUrl` to `session new --direct`.
- Edge can relaunch itself after an OS/Edge upgrade (`--os-upgraded-session` on the main process), dropping the profile window and Playwriter extension (`not connected`, exit 9); active sessions die. Load the Edge remote-debugging skill named above and use its verified bundled-script workflow. Then confirm `vp env exec pnpx playwriter browser list` reports the needed browser, pass its exact full key to `--browser`, re-bind the app tab, and re-install helpers.
- Fresh Playwriter sessions start with an empty `state` (`{}`); executor scripts receive a bare global `context` (the Playwright BrowserContext), not `state.context`. Bind with `context.pages()` / `context.newPage()` and assign `state.page` yourself before relying on it.
- An empty `context.pages()` does not prove the connected extension is unusable. In Playwriter 0.8.0,
  an owned `context.newPage()` recovered this state. The first call timed out at 5 s, but the next
  small inventory found the new blank tab. Inspect pages and state before retrying; do not raise
  the timeout after a failure. Check the app account before writes when the browser label is missing.
  Keep existing profiles, accounts, relay sessions and tabs intact. Start `goto` without awaiting it,
  then poll the real app state with short calls.
- An unawaited `state.page.reload().catch(() => {})` alone in one call can still time out that call
  (seen 2026-11-17, Playwriter 0.12.0). The reload still ran. Treat the timeout as harmless and poll
  for the page content in the next call.
- **A route handler outlives the runner that installed it.** A failed runner can leave its request delay in place, so the next navigation times out. Keep the exact handler reference and remove only your own route with `page.unroute(pattern, handler)` (or the matching context method). Use page-scoped routes in an owned tab when other tasks share the browser. Clean up in `finally`; do not remove every route from the shared context. Observed while holding plugin asset responses on 2026-09-04.
- **Request interception can stay on after `page.unroute`.** Seen 2026-10-18 in an Edge extension tab after a `page.route("**/*")` runner timed out. `unroute` returned and the handler never ran again, but every later request of that tab, to any origin, waited about 850 ms before the network started it. After `session reset` the same requests never finished. Other tabs were fine. The symptom looks like a slow app: CDP shows the request sent long before its `response.timing.requestTime`. Check with a cross-origin `fetch(..., { cache: "no-store" })` in the page. Fix it with `const cdp = await getCDPSession({ page }); await cdp.send("Fetch.disable"); await cdp.detach();`. Throw away timings taken while it was on. Page routes also did not see the app's document navigation there, so a route cannot add a response header to the page.
- **A route handler that throws can crash the whole relay.** Every session in every repo is then gone, and the next call starts a new relay and fails with `Session N not found`. Seen twice on 2026-09-30: a page route called `decodeURIComponent` on `/share/%ZZ`, which throws `URIError` on a broken escape. Wrap the whole handler body in `try/catch` and answer with `route.fulfill(...)` in the catch. Do not decode a request path you only need to match.
- **Mouse clicks can hang while keys still work.** On 2026-09-30 every `locator.click()` stopped at `performing click action` until its timeout, in the Edge extension tab, in direct-CDP scratch Chrome, and on a clean hit test. `locator.focus()` followed by `keyboard.press("Enter")` worked every time, and so did typing. When a click hangs on a target that `hitTest` shows on top, switch to focus plus keys instead of raising the timeout. Clerk's sign-in form submits with Enter in `#identifier-field`.
- **A second tab can hang on the app's Convex client import.** `await import("/src/lib/app-convex-client.ts")` from a second tab in the same context sometimes waits past 5 s (seen twice on 2026-09-30). Race it against a 3 s timer, or read DOM state, or run the call from the first tab.
- Editing a runner does not replace a route callback already stored on `state`. Remove the old handler and register the edited one. A variant marker can read the new label from `state` while the old callback still serves baseline code. Check the actual served change too. Observed in a Files performance comparison on 2026-09-13.
- **An edit made from WSL may not reach the Windows Vite server.** Vite runs on Windows, and its file watcher can miss a write made through `/mnt/c` (for example `sed -i` while you turn a fix off and on). The browser then keeps the old code with no `[vite] hot updated` log. After such a write, touch the file from Windows: `powershell.exe -NoProfile -Command "(Get-Item '<windows path>').LastWriteTime = Get-Date"`. Then check the served code: `fetch("/src/<file>")` from page context, with a timeout above 5 s for a fresh transform. The React Compiler rewrites the code, so search for a string literal you added (a temporary marker), not for a code shape like `[...items].map(`. Seen 2026-10-31. A Windows `git apply` on `src/app.css` can miss the hot update too: no log, and the old CSS stays until a reload. Read a computed value after the reload, not before. Seen 2026-11-19.
- The CLI's `--timeout` defaults to 10000ms per execute, and a timed-out runner KEEPS RUNNING to completion inside the relay (the CLI just stops waiting). Always pass `--timeout <ms>` sized to the runner, and never assume a timed-out run performed no actions — verify state before re-running, or the retry doubles clicks/mutations. Pointer moves count too: a timed-out `page.mouse.move(x, y, { steps })` keeps moving the pointer. On its way it can hover a submenu open again after your next Escape, so a menu looks like it needs an extra Escape (seen 2026-09-25 on the block Color menu). Keep a stepped move in its own short call, and read the state after it finished. A cleanup step at the end of a timed-out call runs late too: a closing `await page.close()` shut the tab in the middle of the next call (seen 2026-09-29). Keep `page.close()` in its own call. The next call can also start while the timed-out one still runs, and the two then overlap. On 2026-10-10 an overlap doubled a page of results and skipped probes. Guard a runner that may outlive its call with a busy flag on `state`: at the start, `if (state.busy) { console.log("BUSY"); return; } state.busy = true;`, and clear it when the work ends, also when it throws. Refuse to start while it is set.
- To run work that genuinely takes longer than the 5000ms budget (an axe scan, a Tab-order sweep, a poll for a slow state change), do not raise `--timeout`. Start the work without `await`, park the result on `state`, and read it in a later call: `state.done = false; state.page.evaluate(...).then(r => { state.out = r; state.done = true }).catch(e => { state.out = { err: e.message }; state.done = true }); console.log("STARTED")`, then a second runner prints `state.done` / `state.out`. The relay keeps the runner alive after the CLI returns, so this is reliable and each call stays well under budget.
- A `-f` runner, or a `-e` script with more than one statement, prints `Code executed successfully (no output)` even when its last line is an expression. Only a one-expression `-e` prints `[return value] …`. Park the result on `state` (`state.out = out`) and read it with a one-expression `-e "JSON.stringify(state.out)"` afterwards. Verified 2026-09-05 on playwriter 0.5.0.
- A fire-and-forget runner's **wall-clock** numbers are worthless. Once the CLI stops waiting, the relay keeps running it but the many small CDP round trips it makes are starved: the same 95-step `mouse.move` sweep took 672ms in the foreground call and 55s after the CLI returned. Measure with `performance.now()` **inside** `page.evaluate` (per-event or per-loop timings stay valid), and never derive an event rate from the runner's own elapsed time. Verified 2026-08-13 while timing a `pointerover` handler.
- Keep `--timeout` under 5000ms. A step that needs more is almost always a wrong selector, a page that is not ready, or a script that does too much in one call — not a slow app. Do not raise the timeout to make a step pass: split the runner into smaller steps and observe between them (`state.page.url()`, `snapshot(...)`, `getLatestLogs({ sinceLastCall: true })`). Long timeouts hide the real failure and burn minutes per retry. Keep in-script waits (`waitFor`, `waitForSelector`, `click({ timeout })`) shorter than the CLI timeout, or the CLI returns while the runner keeps mutating the page.
- The CLI timeout and the page navigation timeout are separate. Keep both short. A compiled Files page can reach `domcontentloaded` after five seconds and still load correctly. Start navigation with `waitUntil: "commit"`, then check real app readiness in short calls. See [Keep navigation and app readiness separate](#keep-navigation-and-app-readiness-separate). Keep a failed navigation record; do not clear it to pass a timing check.
- `playwriter session reset <id>` (the recovery for "Frame has been detached" / `Target.createTarget` extension timeouts after the bound tab is closed) clears every `state.*` key except `page` — the installed harness is gone afterwards. Re-run `install-harness.js` and `bindOpenTab(...)` before the next helper call. Also, a `goto` inside a CLI-timed-out call can still land: probe `state.page.url()` before assuming the navigation failed and re-running it.
- **When an Edge profile has no Playwriter-enabled tab left, its extension stops answering and every session on it fails the same way**, including a brand-new one: `browserContext.newPage: Protocol error (Target.createTarget): Extension request timeout after 30000ms: forwardCDPCommand`, thrown from `ensurePageForContext` before your code runs. `browser list` still lists the install, so the browser looks connected and the failure reads like a dead relay. Confirm the relay is fine with `session new --browser headless` (it works), then give the profile a tab again from PowerShell: `Start-Process msedge.exe -ArgumentList @('--profile-directory=Default', '--new-window', '<url>')`. Pass only those switches — Edge is already running with the default user-data-dir, so omitting `--user-data-dir` avoids the `User Data` quoting trap entirely. Do **not** run the Edge remote-debugging skill's scripts for this: they kill every `msedge.exe`, which also kills the other agent's work-profile sessions. Verified 2026-08-13.
- **A QA tab in its own Edge window gets discarded once it loses focus**, and the symptom is not obviously a discard: `locator.click()` on a normal button hangs to its timeout ("performing click action" and nothing after), the next call dies with `Execution context was destroyed`, and the one after that reports the page closed with no pages remaining. It looks exactly like the app crashing on the action you just clicked — reproduce in the `headless` browser before filing an app bug. (The New Chat click that "crashed" Edge three times looked clean headless on 2026-08-13, but see the next entry: it is a real app bug and headless reproduces it too.)
- **The full-page `New Chat` URL loop was fixed on 2026-09-28.** Two effects kept copying an old URL into selection and the new selection into the URL. `AiChatContent` now applies each loaded URL once and lets its selection effect write later URL changes. Local clicks also take over while the old thread query is loading. The regression tests are in `src/components/ai-chat/ai-chat-navigation.test.tsx`; the live recipe is in `agent-panel.md`. If this returns, record same-document navigation events before clicking. Close only the owned stuck tab; do not kill a shared renderer or restart the user's browser. Closing the last enabled tab can also break the extension connection (see the recovery entries below).
- The CDP relay can die silently between runs, taking all sessions with it. The next CLI call restarts the relay and waits minutes for the extension to reconnect before failing with `Session <id> not found`; if a runner seems hung, check `vp env exec pnpx playwriter session list` for a relay restart (state keys reset to `-`) instead of waiting, then create/rebind a session (`state.page` from `context.pages()`). A direct-CDP session dies with the relay too, but the scratch browser it was attached to keeps running — recreate with `session new --direct 127.0.0.1:9223` and rebind; no browser restart needed (verified 2026-08-02 mid sign-in flow).
- After the extension reconnects, an old session can still be listed with its state keys while `context.pages()` is empty and `state.page` reports the page closed. Observed 2026-10-24 on playwriter 0.9.0. Do not wait or retry: create a new session with `session new --browser <key>`, install the harness, and open or bind the tab again.
- Installing the harness by having the runner `readFileSync` it can fail in a way neither the absolute-path nor the repo-relative advice above fixes. Observed 2026-08-01: the sandbox resolved **both** forms against a joined POSIX+Windows root (`/home/<user>/C:\Users\<user>\…\t3-chat/…`) and returned ENOENT either way (cause confirmed 2026-08-02: WSL relay, see the relay-topology entry above), and `--% -e` was unusable because `vp env exec` consumed the stop-parsing token. What always works: build a **self-contained** runner — concatenate `install-harness.js` itself into the `-f` file (`$h = Get-Content -Raw …\install-harness.js`, then `Set-Content $runner ($h + $check)`) — because the CLI reads the `-f` file from the real disk before the sandbox exists. After that, plain `-e '…'` with PowerShell **single** quotes works fine for the rest of the session.
- **Sandbox `fs` reads of a path outside the session CWD crash the CLI client** with `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` (libuv, exit code 9) instead of a clean EPERM. Verified 2026-08-08 under a Windows relay: `require("node:fs").readFileSync("<personal-AI-folder path>")` from a session whose CWD is the repo root crashed twice; the same data embedded in a `-f` runner worked. The crash looks like a dead relay but is not one: `session list` still shows every session with its state keys, and the very next command works. Do not start relay recovery for it — just re-run with the data embedded in the runner.
- **A `frame.evaluate` into an OOPIF plugin frame that calls `.focus()`/`.click()` on a hover-revealed control can crash the CLI client** with the same `UV_HANDLE_CLOSING` assertion (exit 9), reproducibly — twice in a row on 2026-08-24 against Chitchat's "Reply in thread" button, over a direct-CDP session. The session and `state` survived; only the CLI invocation died, and the click never landed. Do not retry the same call shape: drive the interaction through locators instead — `frameLocator(...).locator("li.message").last().hover()` then `getByRole("button", { name: ... }).click()` worked first try. Plain read-only `frame.evaluate` calls in the same session were unaffected.
- Sandbox `fs` **writes** outside the session CWD fail with a clean `EPERM: ... access outside allowed directories` (no crash, unlike the read case above). The session CWD is whatever directory the shell was in when `session new` ran, so a session created from a repo subfolder cannot write to the personal `+ai` folder even under a Windows relay. Recovery that works: write the buffer to `require("node:os").tmpdir()` (real Windows temp under a Windows relay), then `Move-Item` it to the artifact folder from PowerShell. Verified 2026-08-15 saving a screenshot. Cheaper than the recovery, when the run is going to write a lot of artifacts: run `session new` from `<workspace>`, the parent of both `experiment--t3-chat` and `experiment--t3-chat-+personal`. Both then sit under the session CWD, and `page.screenshot({ path })` writes straight into the personal `+ai` folder with no move step. Harness install still works, because `-f` with an absolute path is read from the real disk before the sandbox starts, and `vp env exec` resolves the pinned Node from that directory too. Verified 2026-08-24 writing five screenshots.
- A React render loop can overwhelm the Playwriter relay and make the tab appear frozen. Check `getLatestLogs({ search: /Maximum update depth|too much recursion|render/i })` and the relay/CDP logs before retrying. After fixing the app loop, close only the stuck localhost renderer tab, use the background relay-restart recipe in `snippets.md`, recreate/bind a session with `--host localhost`, and reload the `/files` route.
- A render loop inside a plugin page frame looks different: there is no error log. Under the Preact alias it does not stop with "Too many re-renders". Every `frame.evaluate` and screenshot times out, and one Edge renderer uses a full CPU core. Navigate the tab away to stop it. A known cause is a new object passed to Convex `useQueries` on each render (T3 Code 0.1.0, fixed in 0.1.1). See the T3 Code section in `plugin-marketplace.md`.
- **A `reload()` in a tab you typed in can freeze that tab.** Seen 2026-10-03 on `/files`: after typing in the filter bar, `page.reload()` left the tab silent. `title()`, `evaluate`, screenshots and CDP calls all timed out, the log held an earlier "beforeunload confirmation" notice, and the Vite log showed nothing wrong. A `beforeunload` dialog is the likely cause, but it was not proven. Do not wait for it. Open a new tab (`context.newPage()` with a 15 s timeout, it is slow), `goto` the route there, then close only the frozen tab you made. Prefer `goto` of the same URL over `reload()` after you have typed in the page.
- **A menu item can ignore both `click()` and `focus()` while the machine is busy, and a plain DOM click still works.** Seen 2026-10-03 on the folder table's `Column options` menu while the full test suite ran. The item resolved and was visible, but Playwright stalled at "scrolling into view". `page.evaluate(() => [...document.querySelectorAll("[role=menuitem]")].find((e) => e.innerText.trim() === "Z to A").click())` picked the item right away. Use it only after the usual hit test and keyboard route fail. Read the URL or the table afterwards to prove the pick landed.
- **Vite and `convex dev` can be down when you start QA, and Vite answers slowly while a test run is busy.** Seen 2026-10-03. Check both first (`AGENTS.md` lists the commands) and start the missing one in the background. After a cold start `curl http://localhost:5173/` can time out for minutes while `vitest` runs, so do not open the tab until it answers `200`.

- **`setInputFiles` works under a Windows relay — try it first for uploads.** Verified 2026-08-08: `locator(".FilesSidebar input[type=file]:not([webkitdirectory])").setInputFiles("C:/absolute/windows/path")` uploaded files through the sidebar's hidden input, no dialog, no menu click — select the target folder row first, since the handler uploads into the selected folder. That input has no `multiple` attribute, so `setInputFiles([a, b])` fails with `Non-multiple file input can only accept single file`: pass one path per call and wait ~2.5 s for the row before the next (10 files this way on 2026-09-05). The 2026-08-02 finding that this is impossible (`Protocol error (DOM.setFileInputFiles): Not allowed`, plus WSL path ENOENTs) was recorded while the relay ran in WSL; do not treat it as a property of extension mode. If `setInputFiles` does fail, check `session list` for a WSL relay before switching recipes, and only then fall back to the DataTransfer route: construct `File` objects in `page.evaluate`, `Object.defineProperty(file, "path", { value: "folder/name.ext" })` (file-selector's `toFileWithPath` keeps a pre-set `path`), put them in a `DataTransfer`, assign `input.files = dt.files`, and dispatch a bubbling `change` event on the real input. Verified 2026-08-02 on the Files sidebar folder import.
- **A 50 MiB file can exceed the tool's remote upload limit even with a Windows relay.** `setInputFiles` refused an exact 52,428,800-byte file with `Cannot transfer files larger than 50Mb to a browser not co-located with the server`. Direct `DOM.setFileInputFiles` also returned `Not allowed`. Check that no upload was created before retrying. For a size/price fixture, construct `new File([new Uint8Array(50 * 1024 * 1024)], "upload-50mib.bin", { type: "application/octet-stream" })` in the page. Use the DataTransfer route above through the same Files sidebar input. Verify the real published size, counter and provider event. Record this as a browser File check, not an OS file-picker check.
- **`Import folder` cannot take a folder path, even under a Windows relay.** `filechooser.setFiles("C:/.../some-folder")` on the `webkitdirectory` chooser fails with `Protocol error (DOM.setFileInputFiles): Not allowed`, while a single file on the plain upload input still works. Go straight to the DataTransfer route above: set `path` to `"<folder>/<name>"` on each `File` and dispatch `change` on `.FilesSidebar input[type=file][webkitdirectory]` with the root or the target folder selected. Read the file text with `require("node:fs")` in the runner and pass it into `page.evaluate`. Verified 2026-09-27: 5 files landed under one new folder and the toast said `Import finished: 5 imported.`
- **`locator.click()` on the Files view picker can stall at `performing click action`** (the trigger and its options, 2026-09-27). The picker itself works: a real `page.mouse.click` at the element's box center opens it and picks an option, and a real `mouse.move` over an option moves the search box's `aria-activedescendant` to that option. Pick views with the mouse at the box center, or type the view name into `Search views` and press Enter. After a pick, the hidden search box stays in the DOM, so check the trigger's `aria-expanded="false"` or `checkVisibility()` instead of counting `Search views` nodes.
- **The same `performing click action` stall hits the files sidebar's `More options` button and the tree row menus** (2026-09-29, while other sessions drove the same Edge). A `page.mouse.click` at the box center opens the menu. But a row-menu item low on the screen could still miss: `elementFromPoint` at the item's center returned the rich text editor, and the click never reached the menu. Use the keyboard instead: `focus()` the menu button, press `Enter`, move with `End` or the arrow keys, read the item that has `data-active-item`, then press `Enter`. For a Ctrl multi-select, `click({ modifiers: ["Control"] })` once left the row unselected. `keyboard.down("Control")`, a click, then `keyboard.up("Control")` worked. Read `aria-selected` after each click.
- **`locator('.FilesBrowser').screenshot()` can time out at `waiting for element to be stable`** while the live viewer streams. Use `page.screenshot({ clip: await locator.boundingBox() })`.
- **When the agent's shell tool hangs (even `echo`), the Playwriter MCP `execute` tool can still drive the browser.** It cannot run tests: its sandbox refuses `node:child_process`. The Convex MCP `status` call also timed out then, so read state through the app UI instead. Vite binds IPv6 only here, so probe `http://[::1]:5173/@vite/client`; IPv4 returns ECONNREFUSED even when Vite is healthy. Verified 2026-09-27.
- A sonner toast action button sitting at the bottom edge of the viewport (progress toasts on `/files`) can have its center below the viewport bottom; `locator.click()` then reports the click blocked by `.AiChatThread-composer` even though the toaster's z-index (999999999) is on top and a real user clicks it fine. Click the visible part instead: `locator("[data-sonner-toast] button[data-action]").click({ position: { x: 26, y: 6 } })`. Verified 2026-08-02.
- **A tab the app opens with `window.open` never appears in `context.pages()`.** The extension only sees tabs it is attached to, so a `window.open(url, "_blank", "noopener,noreferrer")` (the billing `Select plan` button does exactly this) lands a real tab in the user's Edge that your run cannot read, and the click looks like it did nothing: same URL, no new page, no console log, no snapshot change. Do not retry the click — you are just piling up tabs the user has to close. Get the URL yourself and open it in a page the run owns: `await state.page.evaluate(async () => { const m = await import("/src/lib/app-convex-client.ts"); ... })` reaches any app module through the Vite dev server, so you can call the same Convex action the button calls and then `context.newPage()` + `goto` it. Read the button's source first and pass every argument it passes — the billing checkout button sends `subscriptionId` on a `Free -> paid` upgrade, and omitting it makes Polar create a _second_ active subscription, which the app treats as an impossible state. Verified 2026-08-21.
- **A relocated popup can leave a stale Playwriter handle.** A Files browser popup appeared in `context.pages()`, but `snapshot` on the first session's popup handle timed out. Rebinding the exact existing popup URL through a second owned Playwriter session worked: locators read the live panel and clicked Resume normally. If a locator reads the control but `click` stalls while waiting for stability, click the app's `Focus popout` button in the opener, then retry the native popup control. This restored a native `Dock in Files` click and kept human input working after docking. The popup still had the plain `Press` title from `index.html`, which did not mean the app failed to load. Try these steps before opening a replacement tab or testing synthetic transfer messages. Verified 2026-09-19. Do not close another task's tabs or reset the shared relay.
- **Stripe's payment iframe answers nothing through the relay.** On the Polar checkout page, `frameLocator('iframe[title="Secure payment input frame"]').locator("input")`, `frame.evaluate(...)`, the iframe element screenshot, and even a full-page `screenshot()` of that tab all hang until the CLI timeout with no error. `snapshot()` works but shows the frame as one opaque `iframepresentational` node. Type blind instead: read the iframe's `boundingBox()`, `mouse.click(box.x + 200, box.y + 30)` for the card number field, then `keyboard.type` the number, the expiry, and the CVC in three calls — Stripe advances between its own fields. Verify by submitting, not by reading the frame. Verified 2026-08-21 with the sandbox card `4242 4242 4242 4242`, `12/30`, `123`.
- A `page.evaluate` fired while a previous call's fire-and-forget `goto`/`reload` is still in flight dies with `Execution context was destroyed, most likely because of a navigation`, and its DOM side effects may still have landed. Poll for the route's content (non-zero `[role="treeitem"]` count on `/files`) before the next evaluate, and after this error re-read state instead of blindly re-running a dispatch.
- Keep editor-transition waits in the Playwriter runner, outside `page.evaluate`. Awaiting an 800 ms page-context timer killed the tab twice during diff checks. Use short runner-side waits between separate reads instead, for example `await new Promise((resolve) => setTimeout(resolve, 250))`. Re-read state after a lost evaluate result; a save or discard may already have landed.
- **The QA Edge profile is a different user on each origin, so `/w/personal/home` is a different workspace on each host.** Sessions live per origin: on `http://localhost:5173` the profile is the anonymous QA user (org owner of the QA `personal/home` where Chitchat and Council are installed), while on `https://<owner>.github.io` the same profile holds the Clerk user's session, whose `personal/home` is another org with its own installs. A plugin page that works on the dev host answers `This plugin page is not available.` on the Pages host, and the sidebar lists different plugins. It is not a deploy regression: read the sidebar's plugin list (or `plugins_workspace_installations` for that org) and open the workspace that has the install — the Clerk user owns `chitchat-qa/home` for Chitchat. Verified 2026-09-02.
- **The Pages host needs its base path, and the identity there can be anonymous.** Two follow-ups to the entry above, both hit 2026-09-02 in the afternoon. The deployed app lives under `https://<owner>.github.io/experiment--t3-chat/` (the workflow builds with `--base /experiment--t3-chat/`), so a URL without that segment answers GitHub's own "There isn't a GitHub Pages site here" 404 page, which looks like a failed deploy and is not one. And the profile's Clerk session on that origin can be gone: the same afternoon the app there rendered `Anonymous user m5759db9…` and `You do not have access to this organization/workspace.` for `chitchat-qa/home`. Read the sidebar's user line first and plan the check around the identity you actually have.
- **Check the account on the Pages host.** You may sign in or out in the QA Edge profile when a check needs another account. Clerk allows one session per profile, so signing in replaces the current session. A scratch browser also works. Follow `clerk-test-accounts.md` and check for `pk_test_` before using a seeded account.
- **Every QA tab on localhost says "You are logged out".** On 2026-11-01 all `localhost:5173` tabs in the QA Edge profile showed "Log in to continue", and page-context Convex reads answered `Unauthenticated` or `null` for paths that exist. A reload does not fix it. Sign in with a seeded account as above, then reload and wait for the route content before the next `page.evaluate` call. A `null` from `get_authorized_by_path` there does not mean the file is gone.

- **A tab whose URL reads `""` is not a usable blank tab: open a new one.** `bindOpenTab` answers `No matching Playwriter-enabled tab found` when the profile has no app tab, which is the normal state after the user closes their tabs. `context.pages()` can still list entries whose `url()` is the empty string, and reusing one fails the first `goto` with `page.goto: Frame has been detached`, followed by a relay-side `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`. Do not treat that as a broken relay or retry the same page. Call `await context.newPage()` and `goto` the route on the fresh page. Verified 2026-09-16.
- **`context.newPage()` fails with `Target.createTarget): No current window` when the QA profile has no open window.** The extension still connects, and `context.pages()` answers `[]`. Open one window for that profile, then call `newPage()` again. Find the profile folder in `%LOCALAPPDATA%\Microsoft\Edge\User Data\Local State` (`profile.info_cache`, matched by the account), then run `Start-Process msedge.exe -ArgumentList '--profile-directory=<folder>','--new-window','about:blank'`. This does not sign in or out. Seen 2026-11-04 after a relay restart.
- **An existing session can be on the wrong Edge profile while its CWD looks right.** After the machine restarts, `session list` can show a session whose CWD is this repo and whose PROFILE is another agent's work profile. Reusing it drives QA in the wrong browser and the wrong signed-in identity, and nothing in the output says so. Read the PROFILE column of `session list` against the profile column of `browser list` before reusing a session, not the CWD or the session number, and create a new session on the right key instead of reusing a wrong one. Verified 2026-09-16.

## Interaction Discipline

- Always bind `state.page` to the target tab before acting.
- Playwriter sessions in the same browser profile share the foreground tab. Coordinate native clicks, because switching tabs can dismiss another session's open menu.
- Observe with `snapshot()` before clicking.
- Do not use `{ force: true }`, `dispatchEvent`, or DOM `element.click()` to bypass blockers.
- **A latency throttle does not slow Convex reads.** `Network.emulateNetworkConditions` with `latency: 3000` left a Convex query page as fast as before, because the app reads over a WebSocket that was open before the throttle (seen 2026-10-23). To prove a short loading state (a skeleton, `data-*="loading"`), install a `MutationObserver` in the page before the action, record what appeared, read it after, and disconnect it. A first page often loads in under 200 ms, so a later DOM read alone misses it.
- For clickability bugs, use `hitTest(...)` or `inspectElement(...)` to identify the topmost element instead of retrying alternate selectors.
- A `locator.click` that fails with `Timeout … - performing click action` has often **already landed** — the post-click actionability check is what timed out. Seen repeatedly on the organization switcher trigger, its row ⋮ buttons, and its menu items. Also seen on the Files `Create folder` modal submit and the row menu `Move to Trash` item: the dev mutation took 5–8 seconds, so a whole `-e` call with a 5000 ms `--timeout` died while the write still landed. Put the click alone in its call, then poll for the result in the next call. Re-read state (modal open? menu items present? row gone?) before retrying, or the retry double-applies a mutation. Parking the pointer away first (`mouse.move(1400, 500)`) makes the next click more likely to return cleanly. The organization switcher's row menu items (`Manage billing`, `Manage plugins and MCP servers`) are the exception: on 2026-09-28 `locator.click` timed out and did **not** land, since the menu stayed open and no modal opened. `item.focus()` plus `Enter` does nothing either, because a native menu keeps DOM focus on the `role="menu"` element. Click the item's center with `page.mouse.click(x, y)` from its `boundingBox()`; that opens the modal at once.
- With Playwriter 0.7.0, an `-e` script that starts with a newline runs nothing. It prints nothing and exits 0, so it looks like a quiet success (2026-09-25, from Git Bash). Start the script on the same line as `-e`, or put it in a file and pass `-f <file>`. When a call prints no `Console output:` at all, suspect this before you suspect the page.
- On Windows PowerShell, piping `playwriter` output into `Select-Object -Last N` can crash the CLI with `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` before later steps run (2026-09-24). Redirect to a file (`> out.txt 2>&1`), then read the file.
- `locator(".FileEditorSidebarPending").screenshot()` can hang on "waiting for element to be stable" (Pending panel, 2026-09-24). The organization switcher pane header (`.MainAppHeaderOrganizationSwitcherModalSelectHead`) does the same (2026-09-29). Read the element's `boundingBox()` and pass it as `clip` to `page.screenshot({ clip, animations: "disabled" })` instead.
- A `locator.click`/`locator.focus` that times out on a selector you just read successfully usually means the tab blanked mid-run, not that the selector is wrong. Check `document.getElementById("root").children.length` before rewriting the locator: `0` means the HMR blank described below, and only a reload fixes it.
- Submit buttons in the org-switcher's nested form dialogs (`Create workspace`, and the plugin Install/consent buttons on the Plugins pages) can refuse every pointer path: `locator.click` times out **without landing** (re-read state to confirm — the workspace list stays unchanged), and `focus()` + `keyboard.press("Enter")` can silently do nothing too. What works: for a dialog with a text field, focus the field and press `Enter` (native form submit); for the plugin Install/consent buttons, `focus()` + `Enter` on the button itself does work, and so does `page.mouse.click` at the button's bounding-box center (plugin hero `Install`, 2026-09-28). Verified 2026-08-01 on `Create workspace` (only the in-input Enter submitted) after both button paths failed. Before trying those fallbacks, check the locator itself: `getByRole("dialog").getByRole("button", { name: "Create workspace" })` is a strict-mode violation with **three** matches, because the section's opener icon button, the submit button, and the close button (`Close create workspace dialog`) all carry that name. `page.locator("button[type=submit]", { hasText: "Create workspace" }).click()` submitted on the first try (verified 2026-08-15). The same collision hits `Create API key` on `/api-keys`.
- `MyCheckboxButton` (for example the roles route's permission list, `my-checkbox-button.tsx`) is the same visually-hidden-input pattern as `MyButtonGroupItem` above: a 1x1 `input.MyCheckboxButton-control` plus a visible `<label>`. `getByRole("checkbox", …).check()` waits for the input to become visible and burns the whole CLI timeout with no error text, which reads like a hung page. `isChecked()` and `focus()` work (no actionability wait), so a probe that only reads state looks fine right before the toggle hangs. Click the label text instead: `dialog.getByText("<row label>", { exact: true }).click()`. The inputs are keyboard focusable and `Space` toggles them, so the 1x1 size in `auditAccessibility` is by design, not a finding. Verified 2026-08-15.
- `MyTooltip` is the native tooltip from `native-popovers`, not Ariakit. The open tip is `[role="tooltip"].np-Tooltip.MyTooltipContent` inside a `.np-TooltipPositioner` with `popover="manual"`. There is no portal: the positioner stays next to its trigger in the DOM, and the browser shows it in the top layer. A closed tip is removed from the DOM. A plain `mouse.move` onto the trigger opens it after the delay (500ms by default, 2000ms on sidebar tree rows); no 3px nudge is needed.
- App tooltips are not interactive: `MyTooltipContent` defaults to `interactive={false}`, so the tip and its positioner have `pointer-events: none`. An open tip never covers the control under it. If `elementFromPoint(...)` at a button center names a tooltip, a call site passed `interactive`, or `my-tooltip.tsx` changed. Check that before working around it in Playwriter. Verified 2026-09-24: 15 hit-test points over an open tree-row tip all reached the page.
- `MyPopover` (notifications, chat jobs, rich text link and comment) is the native popover from `native-popovers`, not Ariakit. The content is `[role="dialog"].np-Popover.MyPopoverContent` inside a `.np-PopoverPositioner` with `popover="manual"`, and it has `data-open` while open. There is no portal: the positioner stays next to its trigger in the DOM, and the browser shows it in the top layer. Closed content stays in the DOM unless the call site passes `unmountOnHide`, so find the open one with `.MyPopoverContent[data-open]`, not by presence. Each dialog has a name: `getByRole("dialog", { name: "Notifications" })`, and likewise `"Background jobs"`, `"Link"`, and `"Comment"`. Notifications and Background jobs take the name from their visible heading (`aria-labelledby`). The Comment popover opens from the selection bubble menu, not the toolbar. Escape in its composer closes it, focus goes back to `Add comment`, and the bubble stays; a second Escape hides the bubble. ProseMirror calls `preventDefault` on every Escape it gets, so the composer (`file-editor-comments-composer.tsx`) skips Escape in `handleDOMEvents.keydown`. Any other ProseMirror editor inside a popover or dialog has the same trap. Verified 2026-09-27.
- `MyMenu` and `MyContextMenu` are the native menu from `native-popovers`, not Ariakit. The open menu is `[role="menu"].np-Menu.MyMenuPopover` inside a `.np-MenuPositioner` with `popover="manual"`. `MyMenuPopover` adds no portal: the positioner stays where it renders in the DOM, and the browser shows it in the top layer. A closed menu is removed from the DOM. DOM focus stays on the `role="menu"` element. The active item is the one named by its `aria-activedescendant`, and it also has `data-active-item`, so read that, not `document.activeElement`. The menu takes its name from the element that opened it: the button (`More actions for <name>`), or a context menu trigger that has an id, like a chat tab. So `getByRole("menu", { name })` finds it. A submenu is a DOM child of its parent menu. Arrow keys skip hidden items (the tree menu's `Add file` and `Add folder` are `display: none` unless the tree is compact). Four menus use a React portal, so do not look for them next to their trigger. The files tree row menu renders into `.FilesSidebarTree-menus` right after the tree, not inside `role="tree"`, because a tree may own only its items and Headless Tree reads keys on the tree element. The agent chat tab menu and the folder explorer row menu render into `#app_hoisting_container`: a tablist may own only tabs, and the folder row reads clipboard keys with a native listener that would run before the menu. The rich text block menu renders into the editor's parent element, outside the draggable drag handle. Its `Color` and `Turn into` items are `menuitemradio`, not `menuitem`, and `aria-checked` marks the current one. The Color submenu has two groups, `Color` and `Background`, and both have a `Purple`, so scope the item to its group: `getByRole("group", { name: "Color", exact: true }).getByRole("menuitemradio", { name: "Purple", exact: true })`. The sample "A" before each color name is `aria-hidden`, so it is not part of the name, and typeahead skips it: `p` reaches `Purple`. The Color menu stays open after a click. A `Turn into` click puts the caret back in the text, and the menu closes because focus left it. In a background tab this takes about 2 s, because the browser runs animation frames slowly there. So read the new check right after the click, and reopen the menu on the changed block to put it back. The account menu is one group named by the status and the user name, like `Signed in <name>` or `Not logged in <name>` (verified 2026-09-25).
- `MySelect`, `MySearchSelect`, and `MyCombobox` are native (`native-popovers/select` and `/combobox`), not Ariakit. There is no portal: the popup's positioner (`.np-SelectPositioner` or `.np-ComboboxPositioner`, `popover="manual"`) stays next to its trigger in the DOM, and the browser shows it in the top layer. A closed popup stays in the DOM with the `hidden` attribute unless the call site passes `unmountOnHide`, so find the open one with `[data-open]`, not by presence. `[data-open]` sits on the popup itself (`.np-Select` or `.np-Combobox`), not on the positioner. The select trigger is `role="combobox"` (not a button), so find it with `getByRole("combobox", { name })`. Focus is virtual: in a plain select, DOM focus sits on the `role="listbox"` popup; in a search select and in `MyCombobox`, it stays in the search input. A select with `autoFocusOnShow={false}` (the rich text Text color select) keeps DOM focus on its trigger until the first ArrowDown. When a `MyCombobox` popup holds a list plus other content (the Files search), the input has `aria-haspopup="dialog"` and its `aria-controls` names the bordered `dialog` (`.np-Combobox`), like Ariakit. The options sit in the inner `listbox` (`.np-ComboboxList`). The active option has `data-active-item` and is named by the focus owner's `aria-activedescendant`, so read that, not `document.activeElement`. Arrow keys only move the active option; Enter or a click picks it. Do not call `focus()` on an option: it moves DOM focus off the focus owner, and the arrow keys then do nothing (seen 2026-10-25). Letter keys on a closed select trigger pick the next matching option at once, like a native `<select>`, unless the trigger passes `typeahead={false}`, so put the value back after a typeahead check. Verified 2026-09-27.
- When an Ariakit modal opens from inside an open `MyPopover` (notifications → `Open` or `View progress` on a review card), the popover stays open under the modal: the trigger keeps `aria-expanded="true"`, and the popover is inert and `visibility: hidden` until the modal closes. `checkVisibility()` ignores `visibility` unless you pass `{ visibilityProperty: true }`, so the bare call still reports the hidden popover as visible. Verified 2026-09-24.
- A sidebar file row is `<div role="treeitem" aria-label="<name>" data-file-id="…" class="FilesSidebarTreeItem">`, and the click target is a **separate** `div.FilesSidebarTreeItemPrimaryAction` inside it (also `aria-hidden` and carrying the same `data-file-id`). So `getByRole("button", { name: "README.md" })` never matches it, and neither does the old `button.FilesSidebarTreeItemPrimaryAction[aria-label="<name>"]` — that selector returns an empty list, which reads like an empty sidebar (corrected 2026-08-13; the row was a single `<button role="treeitem">` before). Click `[role=treeitem][data-file-id=<id>] .FilesSidebarTreeItemPrimaryAction`, and read the name from the row's own `aria-label`. If the click hangs at `performing click action` even on a visible, focused tab, stop retrying and open the node by URL (`?nodeId=<id>`) instead.
- Folder-explorer rows (the file list shown when a folder is selected) are **links**, not buttons: `role=link[name="Open <name>"]`. The list is virtualized, so rows deep in a large folder are not in the DOM and every locator wait on them times out. Do not scroll-hunt: resolve the target's `nodeId` (via the public `/api/v1/files/list` route or the sidebar row's `data-file-id`) and navigate to `?nodeId=<id>` directly. Verified 2026-08-01 on a 750+ file workspace.
- The folder explorer also **shows only the first 5 children by design** (`FILE_NODE_VIEW_FOLDER_INITIAL_VISIBLE_ITEMS_COUNT` in `file-node-view.tsx`), name-sorted, with a `Show more` button below the list. A 6th file that Convex and the sidebar both have is simply behind that button, and scrolling does not reveal it — so "the server has the file but the folder view does not list it" reads like a projection/visibility bug and is not one. Click `Show more` (or count against the sidebar tree) before filing a missing-file finding. Cost a wrong-lead investigation 2026-08-30 on a 6-file Council meeting folder whose `transcript.md` sorted last.
- `input.FilesSidebarTreeItemTitle-input` is **always** in the DOM and visible for every sidebar row — it is the row title, not a rename state. It survives a full reload. Two traps: its presence proves nothing about whether a rename is in progress, and `locator.fill()` on it never resolves (it is `tabindex="-1"`), so a runner that fills it burns the whole CLI timeout and looks like a hung page. Type with `page.keyboard` after clicking the real target instead. Verified 2026-07-28.
- After `F2`, the `Rename <name>` input shows before its focus settles: it refocuses once more in a `setTimeout(0)`. Keys typed at once can miss the input, so the file got the name without its first letters (`ze-limit-…` instead of `qa-size-limit-…`). Wait about 150 ms after the input appears, then `Control+a` and type, and read the submitted name back. Seen 2026-10-30.
- The sidebar's `New file` and `New folder` actions have **no draft row and no dialog**. They call the mutation straight away with a generated default name (`files-sidebar.tsx`, `handleCreateNodeClick`), and the row appears only after the server accepts. A refusal therefore shows up as a toast and nothing else, so a probe that only looks for a new tree row or an open dialog reports "nothing happened" and reads like a silent failure when it is not. Always read `[data-sonner-toast]` in the **same** execute call as the click.
- `getByRole("button", { name: "Close" }).first()` on `/files` closes the **files sidebar**, not the dialog you meant — the sidebar header owns a `Close` button too. The tree then disappears, every `[role=treeitem]` lookup returns 0, and it survives reloads because the state persists in `app_state::sidebar::files_open` (`"1"`/`"0"`). Close a dialog with its own scoped control (`modal.getByRole("button", { name: "Done" })`) and restore the sidebar by setting that key back to `"1"`.
- Closing the files sidebar **unmounts** it (`closeBehavior="unmount"`). After that, `[role=treeitem]` count is 0 even on `/files`, and sidebar clicks hang. Reopen with focus+Enter on `Open files sidebar` before any tree work.
- `.FilesTransferRunModal` has two controls named `Close`: the footer ghost button and the header dismiss. Scope `button.MyButton-variant-ghost` with `hasText: /^Close$/`, or use `.nth()`. A bare `getByRole("button", { name: "Close" })` inside the modal is a strict-mode violation.
- Sidebar Cut/Copy hotkeys read **selected** rows, not the focused row. Arrow keys move focus only. A focused child with a selected parent copies the parent. The folder table uses the focused row instead. Do not treat "focus a tree row, Control+X" as a source-id proof.
- The top more-options clipboard item is always `Paste into root folder`. Do not click it on a real home tree. Toolbar Paste targets the open folder or file's parent; hidden trashed destinations stay disabled and keep their folder name.
- `.ProseMirror` matches three elements on `/files`: the file editor, the AI chat composer, and the comment composer. Scope to `.FileEditorRichText-editor-content` or a strict-mode violation ends the run.
- **A sidebar row's `aria-label` carries its state, so a remembered name can go stale.** Restricting a folder through `Share` changes the name to `<name> restricted`. Its buttons follow: `More actions for <name> restricted` and `Expand folder <name> restricted`. Resolve the row by `data-file-id`, read its current `aria-label`, and build `More actions for <label>` from that. Moving it to Trash removes the row. Find the deleted entry by `data-archive-row-id` in Open Trash instead.
- `New file` and `New folder` each match **two** buttons on `/files` — the sidebar header (`.FilesSidebarTopSection-actions-icon-button`) and the main-view `toolbar[name="File actions"]` — so `getByRole("button", { name: "New folder", exact: true })` is a strict-mode violation, not a missing control. They also behave differently (sidebar creates immediately at root, toolbar opens a modal for the current folder). Scope with `getByRole("complementary", { name: "Files" })`.
- The row's inline `Add file to <folder>` button creates a committed `new-file.md` inside that folder immediately, but it does **not** enter rename mode (`document.activeElement` stays `BODY`) and it does **not** expand the folder, so no new treeitem appears and a probe that waits for one reports a silent failure. Confirm the child with `files_tree.list_tree_children({ membershipId, parentId: <folderId>, kind: "file", stream: "normal", restricted: false, paginationOpts })` and the matching `stream: "cohort"` call, then rename it with `F2` on the row located by `data-file-id`.
- A replaced file can leave a trashed twin at the same path. `files_tree.list_tree_children` and the tree walk in `snippets.md` return only live items. Check the old id through `get_file_node_for_membership` or the separate Trash list. Keep the ids from before and after Replace; a path alone cannot tell the two items apart.
- `More actions for <name>` matches BOTH the sidebar tree row button and the folder-explorer child-row button, and their menus differ (the folder-view file menu is Cut/Copy/Paste/Move to Trash, and Move to Trash there opens the confirm dialog; the sidebar file menu has Copy path/Rename/Run &lt;plugin&gt;/Move to Trash). Scope with `state.page.getByRole("tree").first().getByRole("button", ...)` for the sidebar one. Sidebar rows only exist for expanded ancestors — expand via the chevron `button[aria-label="Expand folder <name>"]` / `Collapse folder <name>` (locatable and working, but the click routinely times out at `performing click action` while still landing — verify `aria-expanded` instead of trusting the click result; verified 2026-08-12), or via the folder's sidebar menu item `Expand subtree` (row clicks select without expanding). A chevron click can leave that trigger's focus ring painted, and its tip open while focus stays there; `document.activeElement.blur()` plus a pointer move clears both before a screenshot. A plain `locator.click()` on the sidebar row `More actions` button opens its menu. With the old Ariakit menu that click hung (2026-09-05); with the native menu it works (verified 2026-09-25).
- The folder-explorer row's `More actions` menu items take a plain `locator.click()`: `Move to Trash` opens its confirm dialog (verified 2026-09-25 with the native menu; with the old Ariakit menu every click timed out). To move items to Trash without the UI, go through the page-context authenticated Convex client instead (`const { app_convex, app_convex_api } = await import("/src/lib/app-convex-client.ts")`, then `app_convex.mutation(app_convex_api.files_nodes.archive_nodes, { membershipId, nodeIds })`). The exports are `app_convex` and `app_convex_api` — there is no `app_convex_client` export, and importing `/convex/_generated/api.js` directly is unnecessary (verified 2026-08-02). This runs as the signed-in user, so it is a legitimate user-path mutation, not a bypass. Verified 2026-08-01.
- On the Plugins page, installs go through the catalog consent flow (there is no GitHub import form). Manage an installed plugin's secrets on its detail page through `.RoutePluginsPluginSecrets` and the `Manage secrets` dialog. Catalog cards are links and do not contain secret forms.
- `MyHovercardAction` (`my-hovercard.tsx`) renders two nodes with the same accessible name **by design**: a non-focusable visible `div` anchor that opens the card on pointer hover, plus an `sr-only` `HovercardDisclosure` button (from `native-popovers/hovercard`) that is the single tab stop and opens the card by keyboard. This is not an app bug. It does mean `getByRole("button", { name: <label> })` resolves to the `sr-only` disclosure, which the visible anchor covers, so clicking it fails with "intercepts pointer events". Keyboard check: Tab to the disclosure (the anchor shows the focus ring), `Enter` opens the card with focus inside and sets `aria-expanded="true"` on the disclosure, `Escape` closes it and focus must land back on the disclosure. Verified 2026-09-27.
- The hovercard is the native one from `native-popovers`, not Ariakit. The open card is `[role="dialog"].np-Hovercard.MyHoverCardContent` inside a `.np-HovercardPositioner` with `popover="manual"`. There is no portal: the positioner stays next to its anchor in the DOM, and the browser shows it in the top layer. A closed card is removed from the DOM. A pointer move on the anchor starts the show delay (0 ms on the presence card); a press, a key, or a scroll during the wait cancels it. After `Escape` closes a hovered card, it stays closed until the pointer leaves the anchor and comes back. So park the pointer elsewhere first (`page.mouse.move(900, 500)`), then `locator.hover()`. The card closes about 500 ms after the pointer leaves both the anchor and the card; the gap between them counts as the card. Verified 2026-09-27.
- Read hovercard contents through the card itself, not a bare button locator. The same action often exists a second time inside a `hidden` div (the presence `Disable` button is rendered in both branches of `sidebarCollapsed`). A `.first()` over `button:has-text("Disable")` can pick the hidden copy and report `visible: false` even though the card is open. Scope to the card: `.MainAppSidebarPresenceControl-hovercard .MainAppSidebarPresenceControl-disable`. Verified 2026-09-27.
- Concretely for presence: enabling is a plain button (`Enable presence`); once enabled the control becomes a `MyHovercardAction` and `Disable` (`.MainAppSidebarPresenceControl-disable`) only exists inside `.MainAppSidebarPresenceControl-hovercard`. The state is one global localStorage key, `app_state::presence::enabled` (`"1"`/`"0"`) — read it rather than inferring the state from the rendered control, and restore it if a run changed it. With the main sidebar collapsed the enable button is a `MyTooltipTrigger` and `locator.click()` hangs at `performing click action` **without landing**; `locator.focus()` + `keyboard.press("Enter")` activates it cleanly.
- The presence toggle is **not** an opt-out for the global room, but it is not purely cosmetic either (verified in-browser 2026-07-26). `MainAppSidebarPresenceControl` calls `usePresence(app_presence_GLOBAL_ROOM_ID)` **before** the enabled/disabled branch, so with the toggle off the tab still sends `presence:heartbeat` for `app_presence_global` every 10s and `presence:list` (with the room token that heartbeat mints) still returns that user as `online: true`. Check it through `list`, not `listRoom` — `listRoom` refuses the global room outright now, which says nothing about whether the user is still registered. Never treat `Disable` as "this user is no longer visible" when checking a presence leak. What the flag _does_ gate is `FileEditorPresenceSupplier` (`file-editor.tsx`), which swaps to `_Disabled`: on Disable the tab sends one `presence:disconnect` and stops all `files_nodes::<org>::<workspace>::<nodeId>` heartbeats, so per-file collaboration presence really is off.
- A `Tab` press is keyboard input, so the element it lands on shows its tip when it is a `MyTooltipTrigger`. After `evaluate(el.focus())` + `Tab`, expect the next trigger's tip (for example `Home`), not a stuck tip on the element you left. The old Ariakit stuck-open case is gone (checked 2026-09-24). Still assert the visible `[role="tooltip"]` count before a screenshot or an axe run.
- Comment text is not in `document.body.innerText` until `#app_file_editor_sidebar_tabs_comments` is the active tab, even though `.FileEditorRichTextAnchoredComments-thread-container` already exists. Assert on `.FileEditorCommentsThread-summary` after opening the Comments tab, or the check reports a false failure.
- A tooltip opens on focus only when the trigger matches `:focus-visible`. After a mouse click, a programmatic `locator.focus()` gives focus without `:focus-visible`, so no tip appears and the check looks like a missing tooltip. Reach the trigger with `Tab`, or hover it. The reverse also happens: when the trigger was focus-visible before, a later programmatic focus (a modal giving focus back) can open its tip. Ariakit did the same.
- Pick the open tip with `[...document.querySelectorAll("[role=tooltip]")].find((t) => t.checkVisibility())`. A closed native tip is removed from the DOM, but a call site can pass `unmountOnHide={false}`, and a probe must not read a hidden one.
- Escape closes the top open layer first. With a tip open inside a popover (for example `Apply link` in the rich-text link setter), the first `Escape` closes only the tip and the second closes the popover (checked 2026-09-24).
- A native tip stays in its trigger's DOM parent, so it inherits text styles from there. `.MyTooltipContent` resets font, weight, and `white-space` for this. If a tip inside Monaco or a bold badge shows the wrong font or does not wrap, compare its computed text styles with a `div` of the same classes on `<body>`.
- To read one element's name and description, use CDP `Accessibility.getPartialAXTree` with `fetchRelatives: false` on that node (get the node id with `DOM.querySelector`). A runner that hovered once and ran three document-wide `Accessibility.queryAXTree` calls on `/files` took more than 5 s, which is over the usual `--timeout 5000` (seen 2026-09-24).
- `document.querySelector("[role=dialog]")` is almost never the dialog you just opened. This app keeps many dialogs mounted at once (organization switcher, New file, billing, snapshots, share), so the first match is usually the org switcher and a probe reads its text as if the share modal had failed. Enumerate them — `Array.from(document.querySelectorAll("[role=dialog]")).map(d => d.innerText.slice(0,300))` — and pick by content. For the same reason, `Boolean(querySelector("[role=dialog]"))` is not "a modal is open": mounted-closed dialogs match too, so a close-the-modal probe can report `stillOpen: true` forever while nothing is visible. Check visibility (rect size, backdrop presence) before concluding a dialog blocks the page. `auditAccessibility({ selector: "[role=dialog]" })` hits the same trap and reports a clean `controlCount: 0` for a closed dialog. Audit the owner class instead — `.MainAppAccountManagement` for the account modal — after listing the mounted dialogs with their `getComputedStyle(d).display` to see which one is really open. On 2026-08-21 the account modal was the eleventh `[role=dialog]` on the page.
- The files `Share` modal is an exception to that rule: it unmounts while closed (`unmountOnHide`, since 2026-10-18), so `.FilesShareModal` is in the DOM only while open. `.FilesShareModal[data-open="true"]` still works. Restricting and unrestricting are the General access select `Who can open this` (`Only people added`, `Everyone in this workspace`, or `Everyone in this workspace can view`); a choice that costs something asks first in `[data-share-confirm]` inside that section. Other controls: `Person, role, or app to add`, `Access level for the new person, role, or app` (all three `role="combobox"`), `Add`, and `Done`. It always lists the org owner as a fixed row named `You` when you are the owner, which is the quickest in-app confirmation that the signed-in user is the owner and therefore bypasses every permission check.
- `el.className` is an `SVGAnimatedString`, not a string, on any SVG element, so a sweep like `document.querySelectorAll("[class*=Foo]")` that calls `.className.split(" ")` dies with `split is not a function` as soon as it reaches an icon. Use `el.getAttribute("class") || ""`.
- After the Clerk OTP is accepted, `window.Clerk.user` still reads `undefined` for several seconds while the session settles — a check right after typing the code reports `anonymous` and looks like a failed sign-in. Re-read it in a **later** execute call before concluding anything; `window.Clerk.session` flips first.
- `MyButtonGroupItem` (the editor view switcher) is a visually hidden radio plus a `<label>`, which is the real pointer target — correct a11y, same shape as `MyHovercardAction` above, not an app bug. `getByRole("radio").click()` fails with "intercepts pointer events"; click the `<label>` (`.MyButtonGroupItem-button`) instead. The already-selected item also has `pointer-events: none` (`my-button-group.css`), so clicking the active view times out by design. Since 2026-08-10 the items depend on the node: a Markdown node shows `Rich` / `Markdown` / `Diff`, a plain-text node (`.json`, `.yaml`, ...) shows `Code` / `Diff` with no Rich, and a stored file shows no editor switcher. Each node opens on its extension's own default view (`.md` rich, the 19 plain-text extensions plain, anything else the stored card): the `?view` param no longer carries forward between files (verified 2026-08-10 with an explicit `view=diff_editor` leak trap), and a stale `?view=rich_text_editor` on a plain-text node is clamped to the plain editor. Switching views by URL (`?view=rich_text_editor` / `plain_text_editor` / `diff_editor`) is still the most reliable route for a view the node supports.

## Playwriter logs every value you type, so never type a secret through it

Playwriter writes each CDP message to `%USERPROFILE%\.playwriter\cdp.jsonl`, including the text of `fill` and `type` calls. On 2026-10-22 an agent typed the Gmail push URL, with its secret token, into the Google Cloud Console, and the token then sat in that file in plain text. The file is recreated when the relay restarts, but until then any reader of the file has the secret. Do not type a token, key or password through Playwriter. Let the user paste it, or set it through a CLI that reads it from a file. If a secret was typed anyway, rotate it.

A secret can reach the log even when you never send it. Reading a field back (`inputValue`, an `evaluate` that returns the text) puts it in the reply. And while Playwriter is attached, it records the page's own requests (`Network.requestWillBeSent`) with their bodies, so a form that saves a secret logs it too. On 2026-10-22 the push token was rotated safely like this: put the value on the Windows clipboard from a file (with the `ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory` = 0 and `CanUploadToCloudClipboard` = 0 formats, so clipboard history does not keep it), press `Control+A` and `Control+V` in the field (key presses carry no text), compare a SHA-256 hash computed inside the page with a local hash, and clear the clipboard. The save request still logged the token twice. Overwrite those bytes in place with the same number of `x` characters (open the file `r+` and write at each offset), so the file length does not change while the relay keeps appending. Then count the token in the file again; it must be 0. The scripts are in the personal folder under `gmail-token-rotation-2026-10-22/`.

Two more Google Cloud Console traps from the same run: in a background tab its clicks and screenshots can hang ("performing click action") until you call `bringToFront()`, and its cookie bar at the bottom can cover the **Create** button, so click **OK, got it** first. A click on **Update** right after the edit page loads can do nothing; wait for the page to settle, and treat the save as done only when "Subscription edited successfully" shows and the page moves to `/detail/`.

## Plugin UI frames: forms submit in JS only

Fixed 2026-08-16: the plugin iframe sandbox now includes `allow-forms` (`packages/app/src/components/plugins-ui-frame.tsx`), so clicking a `type=submit` button fires the `submit` event and React `onSubmit` handlers run normally. The asset CSP keeps `form-action 'none'`, so a page whose handler forgets `preventDefault` gets a CSP violation in the console instead of a real HTTP submission — a plugin form can never navigate or POST natively. Before the fix, the sandbox blocked the submit event itself (console tell: `Blocked form submission to '' ... 'allow-forms' permission is not set`) and submit buttons read as dead; a frame served by a host built before the fix still behaves that way.

Two facts that stay true for driving frames:

- Playwright locator clicks **inside** the sandboxed cross-origin frame land fine — a console error appearing right after the click proves the click reached the button. Do not rewrite the locator.
- On a pre-fix frame, run the handler without any native submission by dispatching the event from `frame.evaluate`: `form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))`.
- Verified live 2026-08-16 (Council page frame): a submit-listener form fires normally on a real button click, and a no-`preventDefault` form with a real `action` never navigates — the frame logs `[error] Sending form data to '<url>' violates the following Content Security Policy directive: "form-action 'none'". The request has been blocked.` The deterministic assert is a frame-document `securitypolicyviolation` listener (`violatedDirective: "form-action"`, `disposition: "enforce"`) plus an unchanged `frame.url()`; the console string also reaches Playwright's console capture, so `latestLogs` sees it (as a plain string — see the `latestLogs` shape entry above).

## Plugin UI frames and iframes: driving them without wedging the session

Verified 2026-08-17 while driving the Chitchat page frame through the extension relay, except where a
bullet gives its own date. The `snapshot()` bullet applies to **every** iframe, same-origin ones
included; the rest are about the cross-origin plugin frame:

- `snapshot({ locator })` can also return another tab for a top-level locator. Verified with Playwriter 0.5.0 on the Files route on 2026-09-09. Use `snapshot({ page: state.page })` for the page and `getCleanHTML({ locator })` for a scoped region. Confirm the URL before trusting either result.

- `state.page.locator(".PluginsUiFrame").contentFrame()` returns a **FrameLocator**, and `snapshot({ frame })` with a FrameLocator silently falls back to the shared default `page` — the snapshot renders a DIFFERENT TAB and nothing errors. Get a real Frame handle instead: `state.page.frames().filter((f) => f.url().includes("/plugins-ui/")).at(-1)`. Even then, `snapshot({ frame })` on the plugin frame fails with `Frame with the given frameId is not found` because the cross-origin frame is an out-of-process iframe whose AX tree lives in another CDP target. Read the frame with `frame.evaluate` DOM reads and drive it with `frameLocator` clicks; do not snapshot it.
- **`snapshot()` reads the wrong surface for ANY iframe, not just the cross-origin one — and one form of it does so silently.** Verified 2026-08-22 on playwriter 0.4.0 against a **same-origin** iframe, so this is not about process isolation: `snapshot({ frame })` throws `Frame with the given frameId is not found` for a real `Frame` handle **and** for a FrameLocator, while `snapshot({ locator: page.frameLocator(sel).locator(inner) })` returns a tree byte-identical to `snapshot({ page })` of the shared default `page` — a different tab entirely, with no error. That answer is a complete, plausible accessibility tree of a surface you are not testing, so it reads as a successful check. The locator is not the problem: the same locator with a selector the frame does not contain waits and times out against the frame, correctly. Only `snapshot()` misreads it. Inside any frame, use `getCleanHTML({ locator: frameLocator(sel).locator(inner) })` for structure (it reads the right frame), `frame.evaluate` for exact values, and `frameLocator` for clicks and role queries. Note this run put the silent fallback on `snapshot({ locator })` and got a throw from `snapshot({ frame })`, where the 2026-08-17 bullet above puts the silent fallback on `snapshot({ frame })` with a FrameLocator. Both were observed; which one you hit is not worth predicting. The safe rule covers both: do not call `snapshot()` for anything inside a frame. Verified 2026-08-27 on the Council plugin iframe: `snapshot({ locator: page.frameLocator(".PluginsUiFrame").locator("body") })` hung until the 30 s CLI timeout with no tree. Same rule — do not snapshot that frame.
- A normal top-level `page.screenshot()` can also hang while that OOPIF is visible, even though the host page and frame still answer DOM reads. Capture the composed top-level pixels through CDP instead: `const cdp = await getCDPSession({ page: state.page }); const shot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false }); require("node:fs").writeFileSync(<absolute-path>, Buffer.from(shot.data, "base64"));`. This includes the plugin frame without attaching to its separate target. Verified 2026-08-22 on the Council page.
- **`Page.captureScreenshot` loses the clip's `x`/`y` when `scale` is not 1.** Through the Playwriter extension bridge, `clip: { x: 1339, y: 73, width: 98, height: 96, scale: 4 }` returned a 392x384 image of the page's **top-left corner** at 1x — the size scaled, the offset did not, and the answer looks like a valid screenshot of the wrong element. The same call with `scale: 1` clipped correctly. So never pass a scale on a clipped capture: take the clip at `scale: 1`, and if you need it bigger, enlarge the PNG afterwards or zoom the element in the page first. Verified 2026-08-22.
- After `playwriter session reset`, the fresh connection has NO plugin frame: `frames()` lists only the host page and frameLocator fails with `Failed to find frame for selector ".PluginsUiFrame >> internal:control=enter-frame"`. The relay adopts the OOPIF only when it attaches, so reload the tab once after every reset before touching the frame.
- **A tab you bound with `bindOpenTab` can show a Chitchat `<iframe title="Chitchat">` in the host DOM while `page.frames()` still lists only the host.** `page.frameLocator('iframe[title="Chitchat"]')` then fails with `Failed to find frame for selector "iframe[title=\"Chitchat\"] >> internal:control=enter-frame"` and the CLI exits 9. A tab the run owns with `context.newPage()` (set both `state.page` and `state.appPlaywriterHarness.page`, then fire-and-forget `goto`) attaches the OOPIF: `frames()` includes the `/plugins-ui/` URL and Frame-handle locators work. Verified 2026-08-26. Do not retry `frameLocator` on the bound tab — open an owned tab.
- **Leaving a plugin page tab for another app route can hang.** On 2026-11-15 an awaited `goto` from the Data Probe page to `/api-keys` timed out, and each later locator wait on that tab timed out too, while `page.url()` and short `page.evaluate` reads still answered. Open the next route in a new owned tab (`context.newPage()` plus a `goto` you do not await) instead of navigating the plugin tab away. Keep the old tab open.
- A long `page.evaluate` (30 s+) through the **extension** relay can die with `Execution context was destroyed, most likely because of a navigation` while the in-page loop KEEPS RUNNING — its writes still land, only the result is lost. Direct-CDP sessions do not suffer this. Put long in-page loops in the direct-CDP scratch session, or split them into short batches; recount server-side instead of trusting the lost return value.
- A scratch-browser anonymous user's page-context Convex calls start throwing `Unauthenticated` after the tab idles a few minutes. The UI recovers on its own auth loop, but `page.evaluate` callers should reload the tab and wait ~5 s to re-mint before retrying.
- Uninstalling a plugin while its page route is open never reaches the plugin's own in-frame dead-state UI: the host route reacts first, unmounts the frame, and shows `This plugin page is not available.`. The same is true for org-membership removal (route-level kill). Today no revocation flavor exercises the in-frame dead-read path end to end; it stays unit-covered. Since SDK 0.13.0 that path is the door's own answer, not an SDK watch update: a refused read is a bare `null`, or the empty final page for `watch_documents_page`. The teardown also fired a host pageerror `useAppAuth must be used within AppAuthProvider` followed by a recovery reload — a host-app bug, not a plugin bug; do not chase it as a plugin regression.
- **A file-view tab clicked in a freshly opened background tab can miss the host's 15 s startup deadline once.** On 2026-09-02 the `Video player` tab on `files?nodeId=<recording.mp4 id>`, clicked 14 s after a `context.newPage()` + `goto`, ended in the host alert `The plugin view did not start in time` with a `Retry` button and no iframe left in the DOM, so `frames()` listed the host only. One click on `Retry` attached the `/plugins-ui/` frame within 5 s and the `<video>` reached `readyState` 4 at 12 s. The plugin had not changed (Video Player 0.1.4 is a pin-only release of 0.1.3, which passed the same check earlier that day). Click `Retry` once and re-read `frames()` before reporting a file view as broken; report it only when the retry fails too.
- **A plugin frame mints one session per mount. Two mints then one revoke means the frame mounted twice.** The app does not use React `StrictMode`, so dev and production both mint once. A Fast Refresh of the frame module, a Retry, or a quick unmount can still make a second mint. Then the stale-frame branch in `plugins-ui-frame.tsx` revokes the late one: its mint answers into a frame that is already cancelled, so the branch revokes the session it just minted. The effect cleanup cannot do this, because it runs before the mint answers and holds no session id yet. Do not weaken that branch. The table settles on exactly one live doc per open frame. Which rate-limit bucket a mint charges depends on the frame kind, so budget against the right one or the refusal will not reproduce. A page mints on `plugins_ui_session_mint`, a token bucket of capacity 2 keyed by user, refilling at 12/min, so a page frame has one token left for its next rotation or Retry. A file view mints on `plugins_ui_file_view_session_mint` instead, capacity 8 refilling at 30/min. But every session rotation, page or file view, charges `plugins_ui_session_mint`, so a file view reaches the same `Rate limit exceeded` refusal after a few rotations. That is why the rate-limit retry in `plugins-ui-frame.tsx` matters.
- **A full browser reload leaks the frame's session doc until its TTL.** A reload destroys the document without running React effect cleanups, so the revoke never fires and the row sits in `plugins_ui_sessions` for the rest of its 30 minutes. Expected, and the expiry job clears it. It matters only when you assert on the table: after a few reloads a "one live doc per open view" check reads several rows for the same view. Assert that the row for the view you CLOSED is gone, or revoke the strays before you start.

## A plugin frame keeps its last hover after the pointer leaves it, and the OS cursor lands in the screenshot

Both verified 2026-08-24 on a direct-CDP scratch Chrome while shooting Chitchat baselines. They bite
any element screenshot of `.PluginsUiFrame`.

- **Moving the host pointer off the iframe does not clear hover inside it.** The cross-origin frame
  only restyles on events it receives, so after `mouse.move(3, 3)` the channel row the pointer had
  left still matched `:hover` and still showed its hover-revealed actions. A "resting state"
  screenshot taken that way quietly contains a hover state.
- **`mouse.move` with `steps` re-hovers everything on the way out, and the last in-frame sample
  wins.** Leaving diagonally across the channel rail parked the hover on a channel row the pointer
  only passed over.
- **The screenshot paints the OS cursor.** An arrow appears in the PNG wherever the pointer sits
  inside the element box, so a shot taken with the pointer over the message log shows both a cursor
  and that row's hover highlight.

Park the pointer like this before any frame screenshot: move onto a neutral element inside the frame,
then leave straight out sideways so the exit path crosses nothing, ending well outside the element
box so no cursor pixels land in the shot.

```js
const box = await state.page.locator(".PluginsUiFrame").boundingBox();
await state.page.mouse.move(box.x + 90, box.y + box.height - 30, { steps: 4 }); // neutral, in-frame
await state.page.mouse.move(box.x - 110, box.y + box.height - 30); // straight out, cursor off-frame
await state.frame.evaluate(() => document.activeElement?.blur?.());
```

Assert it instead of trusting it: the count of `li.message` rows matching `:hover`, and the same over
`.channel-item`, must both be 0 before you shoot.

The same quirk is also a tool. To photograph a hover state with no cursor in the frame, hover the
target and then leave straight out sideways: the frame keeps the hover, the cursor is gone, and the
shot shows the hovered state cleanly.

## `page.route` needs a session with no plugin frame attached, and one form of it kills the relay

Hit 2026-08-24 while swapping a plugin bundle. Two separate failures, one recovery.

- **`route.fetch()` on the plugin frame's own navigation request took the whole relay down.** Not
  the session — the relay: `playwriter session list` then answered `No active sessions`, so every
  agent's session in every repo was gone, and the log's first line was `CDP relay server started`
  again. Do not refetch an out-of-process frame's request through the extension bridge. Fetch the
  bytes you want to serve yourself (a plain `fetch` inside the runner to a local static server is
  fine) and `route.fulfill` from memory, so the handler touches no browser network path.
  The same relay loss happened during an R2 PUT replay using `route.fetch()` on Playwriter 0.5.0
  (2026-09-07). Avoid this method for upload probes too. A separate signed PUT can check storage
  behavior; focused client tests cover 412 handling. After reconnecting, read the database before
  repeating a write: both folder replacements had completed despite the lost session.
- **`page.route` itself fails once the plugin OOPIF is attached**, with
  `Protocol error (Network.setCacheDisabled): No tab found for method Network.setCacheDisabled
sessionId: <hex>`. Playwright turns the cache off on every attached session and the extension
  relay cannot address the separate plugin target. **Navigating away does not fix it** — the
  connection still tracks the dead session and the next `page.route` fails with the same session
  id. Only `playwriter session reset <id>` clears it. So the working order is: reset, reinstall the
  harness, `bindOpenTab`, install the route, and only then navigate to the plugin page. A fresh
  session that has never opened a plugin page can install the route straight away.
- **`page.unrouteAll()` and `page.context().newCDPSession(page)` kill the session the same way**,
  measured 2026-08-24 on playwriter 0.4.0. Both go through the same cache-disabling step, so both
  print the `Network.setCacheDisabled ... No tab found` error, and every later call in that session
  then fails with a hono stack ending in
  `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`. `playwriter session delete <id>`
  followed by `session new` recovers just as well as `session reset` and is what these notes were
  written from.
- So install the route **once**, right after `bindOpenTab`, and never touch `route`, `unrouteAll`,
  or `newCDPSession` again in that session. To take a swap back off, delete the session — that
  drops its handler — then make a new one and navigate the tab so the frame reloads the real
  published bundle.

## Active plugin tabs cannot be frozen through Playwriter CDP

Verified 2026-09-02 while testing plugin-session recovery:

- Do not call `context.newCDPSession(page)` on a tab with an attached plugin OOPIF. It crashed the
  Playwriter CLI with `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` twice. The browser
  tab survived, but the CLI call did not. This is stricter than the cache-disable failure above.
- `getCDPSession({ page })` on such a tab may be just as unsafe. On 2026-10-22 the relay itself
  crashed at the moment CDP calls went to two Gmail plugin tabs. That ended every Playwriter
  session, including other agents' sessions, and the old tabs were not controlled again after the
  restart. The cause is not proven. Warn other agents before you try it, because a relay crash
  stops their sessions too.
- `Page.setWebLifecycleState({ state: "frozen" })` is not a sleep emulator for the active tab. The
  command answered successfully while timers kept running.
- `context.setOffline(true)` followed by `context.setOffline(false)` is safe while the tab is
  active. When its renderer is suspended, the online call can wait for the OOPIF. Start it first,
  leave the Playwriter command pending, resume the renderer, then wait for the command to finish.
- Attribute renderer processes after every reload. Snapshot each `msedge` process's
  `TotalProcessorTime`, run a three-second busy loop first in the host and then in the LAST
  `/plugins-ui/` frame, and take the largest delta after each loop. Pids are valid only for that
  load. If both loops name one pid, repeat the measurement; suspend each distinct proven pid once.
  Suspending or resuming one guessed pid twice can make the renderer exit and invalidates the run.

## `page.route` never sees a plugin frame's subresource requests

Hit 2026-08-24 while serving a working-tree plugin build at the published asset URL. Through the
extension relay, a `page.route` on the asset prefix is called **exactly once per load** — for the
frame's own navigation request. The frame is an out-of-process iframe, and the requests it then
makes for `assets/index.js` and `assets/index.css` never reach the handler at all.

Nothing reports this. The handler serves a working-tree `index.html`, the two script and link tags
in it load the **published** bundle, and the page comes up looking swapped. Two runs of QA were
recorded against the published code before a CSSOM read of a rule that only exists in the working
tree showed the swap had never happened.

So make the route handler record what it was asked for, and read that back after every load:

```js
state.seen = [];
await state.page.route(
	(url) => url.pathname.startsWith(prefix),
	async (route) => {
		state.seen.push(new URL(route.request().url()).pathname.slice(prefix.length));
		// …
	},
);
```

`state.seen` holding one entry means the subresources went around you. And prove the swap itself
with something only the new build has — a CSSOM rule, a new string, a changed constant — not with
"the page loaded".

The fix is to inline the assets into the one response the route really controls: read the JS and
CSS yourself (a plain `fetch` in the runner to a local static server), and emit them as a `<style>`
and an inline `<script type="module">` inside the served HTML.

That needs a CSP source, because the asset policy is `script-src 'self'` with no `'unsafe-inline'`.
Do not add `'unsafe-inline'` — the frame would then run under rules the real one does not have.
Compute the script's own `sha256-` and add just that, copying the rest of the policy verbatim from
the published response:

```js
const scriptInner = "\n" + script + "\n";
const hash = crypto.createHash("sha256").update(scriptInner, "utf8").digest("base64");
const csp = "default-src 'none'; script-src 'self' 'sha256-" + hash + "'; …";
```

**Hash the exact bytes that go between the tags.** CSP hashes the element's text content, so
hashing `script` and then writing `"\n" + script + "\n"` produces a hash the browser refuses. The
console names the hash it wanted, which is the fastest way to notice.

The old scratch runner is no longer available. Follow the
[bundle-swap recipe](plugin-marketplace.md#checking-an-unpublished-plugin-build-in-the-real-frame)
and save a new runner in the current personal task folder.

### To change or reuse a frame's API calls, patch `fetch` inside the frame

Seen 2026-11-20 on the Apartments page. `context.route` on `**/api/v1/files/query` and a later
`context.unroute` both hung until the CLI timeout, and the frame's requests went out unchanged.

Patch `window.fetch` in the frame instead, with `frame.evaluate` on the real `Frame` handle. Keep
the original as `window.__qaOrigFetch` and put it back when the check ends; a frame reload also
removes the patch.

- **Test Load more with a small page.** Rewrite the JSON body's `limit` (for example to 7) for the
  route URL. The server pages for real, so cursors and `isDone` are the real ones.
- **Call a route straight from the frame.** Save the URL and `new Headers(init.headers)` of one
  real frame request in window variables, then call `window.__qaOrigFetch` with them and new bodies.
  The token stays inside the frame; return only status, error code and short results. Delete the
  variables when done.
- `context().on("response", …)` does see the frame's API answers, so use it to read status and
  JSON. Remove the listener with `off` when done.

A click inside this frame also stalled at "waiting for element to be visible, enabled and stable"
while the tab was in front. Focus the button with `frame.evaluate` and press Enter with
`page.keyboard.press`, as for a background tab above.

## A fulfilled body outlives the session that produced it, and the handler still says it fulfilled

Measured 2026-08-24 on playwriter 0.4.0, swapping the Chitchat bundle at the published asset URL.

A brand new session installed a handler, logged the body it had built, and `state.seen` recorded
the navigation request. The frame ran a **different** body — one built by a handler two deleted
sessions earlier. Nothing in the session reports this: the log line, `state.seen`, and
`state.swapped` all describe the body you meant to serve.

The browser cache is not the cause. Every response carries `cache-control: no-store`, and the
frame's navigation timing entry reported a real transfer, not a cache hit.

Two things made it visible, and both are worth keeping:

- **Read `encodedBodySize` from the frame** and compare it with the byte length of the body you
  built. It matched an older variant exactly, which is what turned a vague suspicion into a fact:

  ```js
  await frame.evaluate(() => performance.getEntriesByType("navigation")[0].encodedBodySize);
  ```

- **Tag the served HTML.** `swap-plugin-bundle-v3.js` now writes
  `<meta name="cc-swap" content="<variant>|<hash12>" />` into every body it serves, so the frame can
  say which body arrived. The tag was absent, which named the stale body without any arithmetic.

`page.reload()` kept handing back the old body over several tries. What finally delivered a newer
one was a top-level `page.goto` to another app route and back — the plugin frame is then built from
scratch. It still arrived one body behind, so read the tag again after the navigation instead of
assuming the second attempt worked.

The CLI timeout does not change the page's navigation timeout. Use the short
navigation start and readiness checks in
[Keep navigation and app readiness separate](#keep-navigation-and-app-readiness-separate).

## A Vite dev server does not serve a `dist/` file as written

Do not point a QA check at `http://localhost:<vite>/dist/…` expecting the built bytes. Vite serves
files under its root through its transform pipeline: measured 2026-08-24 on the Chitchat build, the
dev server answered 200 for all three files but with **1,380,727 bytes for a 431,488-byte
`index.js`** and 612 for a 361-byte `index.html` (an HMR client injected into the head). The
status code and the path both look right, which is what makes it dangerous — the check runs against
a different program. Serve a build with a plain static server (a ten-line `node:http` script) when
the bytes have to be the built ones.

## `packages/app/dist` still holds an August plugin-frame bundle, and it is not your code

`packages/app/dist/assets/plugins-ui-frame-DkMuVHW8.js` is dated 30 August. It is untracked:
`git ls-files packages/app/dist` returns nothing and `.gitignore` ignores `**/dist`. Being ignored
does not mean nothing rewrites the folder. `packages/app/package.json:9` is `"build": "vite build"`,
and `packages/app/vite.config.ts` sets neither `outDir` nor `emptyOutDir`, so Vite's defaults write
`packages/app/dist` and empty it first. The folder is stale only because nobody has run that build
since August. A QA step that served `packages/app/dist` instead of the dev server would drive that
old bridge, and every plugin-frame check would pass for the wrong reason.

The served bundle's own vocabulary is the tell. That file writes `bridgeNonce` where the current
bridge writes `nonce` (renamed in the commit that shipped SDK 0.10.0), it carries an `onSessionLost`
prop the component no longer has, it sends the theme as named tokens (`surface`, `surfaceRaised`,
`textMuted`, `accentHover`) where the current frame sends the numbered `base-1` / `fg` / `accent`
scales, and it puts no `jwt` in its init message. So grep the file you are about to serve for
`bridgeNonce` and for `jwt`. A hit on the first, or a miss on the second, means you are not looking
at the working tree. The fix is to run `vp env exec pnpm --dir packages/app run build` first: it
empties `packages/app/dist` and writes your working tree there. Checked 2026-09-04.

## An action button that is `pointer-events: none` until hover reads as an overlay bug

Chitchat's message rows keep their actions at `opacity: 0; pointer-events: none` until
`.message:hover` or `:focus-within`. A plain `click()` on one times out with
`<li class="message"> intercepts pointer events`, which reads like an overlay covering the button —
it is not, and hit-testing it will not explain it. Hover the row first, wait a moment, then click:

```js
const row = fl.locator("[role=log] li").filter({ hasText: "second message" });
await row.hover();
await state.page.waitForTimeout(400);
await row.getByRole("button", { name: "Add reaction" }).click({ timeout: 15000 });
```

Before filing a finding like this, check the owning stylesheet for a hover-revealed actions block.
Keyboard users reach these through `:focus-within`, so the pattern is not an accessibility defect
by itself.

## A `matchMedia` component in a plugin frame lags a viewport change by more than a second

Two findings were filed and withdrawn on 2026-08-24 for this. After `setViewportSize` and again
after `Emulation.clearDeviceMetricsOverride`, the Chitchat frame still reported the previous
breakpoint's UI **1.5 s later**: the back button read `Close thread` where the narrow layout wants
`Back to messages`, and the drawer's `inert` attribute still described the wide layout. Both were
correct components; the read was early. The frame is out of process, so the resize has to reach
another renderer, run its `matchMedia` listener, and finish a React commit before any of it is
observable.

Wait ~2.5 s after any viewport change before reading breakpoint-driven state in a plugin frame, or
poll the value you expect rather than sampling once. And before filing a responsive-layout finding,
re-read it once more after a further wait — a component that "does not react to the breakpoint" is
usually one that reacted after you looked.

## Injecting axe into a plugin frame: it has to ride in with the bundle

The plugin asset CSP is `script-src 'self'` with **no** `'unsafe-inline'`, so
`addScriptTag({ path })` — which injects the file's contents inline — is refused inside the frame,
unlike the Council room and the dev server described above.

`addScriptTag({ url })` pointing at the plugin's own asset prefix does not rescue it either, even
when a run already swaps the bundle through `page.route`. That URL is a frame **subresource**, and
the route handler never sees those (see the subresource entry above), so the request goes to the
real asset server and 404s. This entry recommended exactly that until 2026-08-24; it never worked.

What works is serving axe inside the same navigation response as the swapped bundle: read its bytes
in the runner, emit it as a classic `<script>` before the module script, and give it its own
`sha256-` source in the CSP. Read the bytes over HTTP from a small local server rather than off
disk — `readFileSync` on the OS temp folder killed the whole CLI invocation here (see the sandbox
`fs` entries under Playwriter Availability). Then:

```js
const report = await frame.evaluate(async () => await window.axe.run(document, { resultTypes: ["violations"] }));
```

Read `window.axe.version` back and put it in the evidence — see the pinning entry above.

## Rich text editor (ProseMirror): read the right editor, and read its schema

- **`document.querySelector(".ProseMirror")` on `/files` usually does NOT return the file editor.** The route mounts the file editor (`.FileEditorRichText-editor-content`), the AI chat composer (`.AiChatComposer-editor-content`), and the shared comment composer (`.ChannelsComposerControl-editor`). Which one comes first changes with mount timing. The composers have smaller schemas, so a probe can report an editor feature missing. Verified 2026-08-04: this caused a false failure through two reloads. Always scope to the file editor and check a node only it has (`youtube`). Comment selector updated for file channels in October 2026.
- **Reading the live ProseMirror schema is the cheapest proof that the browser runs your working tree**, and it needs no document edit and no writable workspace. ProseMirror parks its view description on the DOM node:

```js
const el = document.querySelector(".FileEditorRichText-editor-content");
const schema = el && el.pmViewDesc && el.pmViewDesc.node.type.schema;
Object.keys(schema.nodes); // registered node names
schema.nodes.image?.isInline; // and per-node spec facts
```

Poll it: the editor mounts a few seconds after `domcontentloaded`, and until then `pmViewDesc` is undefined, which reads the same as "the node is missing".

- **One file opens as a single empty paragraph while other files load: compare the schemas before waiting longer.** If Convex wrote the file with a mark or node the browser list lacks, y-prosemirror deletes that content and syncs the delete back. It is not a slow load. Seen 2026-10-24 after a new shared mark was missing from `file-editor-rich-text/extensions.ts`. Read `Object.keys(editor.schema.marks)` from the file editor and look for the new name. Rewrite the fixture after the fix, because its stored Yjs content may be gone.

- **Editing a rich-text editor module and letting HMR apply it crashes the app tree** with `useAppAuth must be used within AppAuthProvider` (a pageerror, followed by a `ConvexProviderWithAuth` error-boundary warning) and leaves no `.ProseMirror` mounted at all. Verified 2026-08-04 after a hot update of `file-editor-rich-text.tsx`. Do a full `reload(...)` after touching editor modules instead of trusting the hot update, and do not read the post-HMR blank state as a fault in the change. A hot update of `src/components/ai-chat/ai-chat.tsx` does the same (seen 2026-10-21). So do hot updates of `src/components/files/files-share-modal.tsx` and `src/lib/files.ts` (seen 2026-10-26), including another agent's edit in the shared checkout. It hits every open app tab, the headless second-user tab too, so reload each one before reading any result. So a break-on-purpose edit there costs a reload of every open app tab. Prefer a proof you can run inside the page when one exists.
- **A CSS-only edit can stay unapplied in an open tab.** On 2026-09-29 the rich text editor's computed `padding-right` still read the old value about a second after a save to `file-editor-rich-text.css` and several reads later, and a `reload()` showed the new one. Before measuring a CSS change, read the edited property with `getComputedStyle` and check that it matches the file. Reload when it does not. Tell the user to reload too when they say a change "does not move".
- **Editing a route module (`src/routes/**`) makes the next navigation in an open tab log `Cannot access 'rootRouteImport' before initialization`and`Cannot read properties of undefined (reading 'routesById')`page errors** (TanStack Router's generated route tree hot update; seen 2026-09-05 after an edit to the files route's`validateSearch`). The page still renders, and a fresh `goto` afterwards shows no error. Reload once before reading results, and do not report these as a fault in the change.
- That crash's damage outlives the blank screen: the dead React tree took the Convex auth refresh loop with it, so on that same page a later `page.evaluate` Convex action answers `Unauthenticated` even though the user is signed in and a fresh tab works fine. Always `goto`/`reload` first and wait for the route content, then run evaluate-driven Convex calls. Hit twice on `create_text_node` 2026-08-08.
- Copying backend files into place (for example an A/B run that swaps `convex/` or `server/` files before each `convex dev --once`) has the same effect: Vite reloads modules in the open tab, and its next `page.evaluate` Convex calls answer `Unauthenticated`. After each swap, reload the tab and wait until a membership query succeeds before the next call. Hit 2026-10-21.
- The sidebar `New file` / `New folder` buttons being disabled on every cold page load was an app bug, found 2026-08-04 and fixed 2026-08-08: `files-sidebar.tsx` called the `canWriteParentId` useFn during render, so the React Compiler cached the first render's answer from before the write-permission query resolved. If a permission-gated control looks wrongly disabled again, run this differential first — it separates a real permission refusal from a frozen render value in one minute: (1) probe the backend answer directly from page context (`app_convex.query(app_convex_api.access_control.get_current_user_workspace_permission, { membershipId, permission: "content.write" })`); (2) client-navigate away and back (two link clicks, no reload). Backend true + enabled-after-remount means a useFn (or other stable-identity function) is being called during render and the compiler memoized it.
- Creating fixtures through the app's own Convex client from page context (`await import("/src/lib/app-convex-client.ts")`) works for any mutation the signed-in user may call, and is the fastest route when UI would need many steps. Get the membershipId with `organizations.get_membership_by_organization_workspace_name({ organizationName, workspaceName })`.

## Monaco (plain text and diff editors)

- **Never wait on a bare `.monaco-editor`.** The app always mounts `div.monaco-editor#app_monaco_hoisting_container`, and it is hidden. `waitForSelector` keeps resolving to that hidden node and then times out, even on a route that has no Monaco at all. This bites hardest in an `a, b` selector: the hidden container matches `.monaco-editor` while the editor you actually wanted is still mounting, so the wait fails for the wrong reason. Wait on the concrete editor class instead, such as `.FileEditorRichTextNonCollab-editor-content` for the Rich view. An editor inside a dialog also owns a second, empty `.monaco-editor` node for its popups (see "A Monaco editor inside a dialog must be a `MyModalMonacoEditor`"), so pick the editor itself with `.monaco-editor[role="code"]`.
- **Native input reaches Monaco, but typed text gets changed. Paste is exact.** Verified 2026-10-21 on `monaco-editor` 0.57 in Edge 155 extension mode and headless Chrome, on the dev server and the GitHub Pages build, with Monaco's `editContext` option on (the default) and off. A click on `.view-lines` focuses the editor (the input target is `div.native-edit-context`, `role="textbox"`), and `keyboard.insertText`, `keyboard.type`, `Control+A` and `Control+V` all reach the model.
  - Keyboard input goes through Monaco's auto-close, auto-indent and auto-surround one character at a time, even for one `insertText` call. Multi-line text gets extra indentation and an extra `}`. Typing `{` or `"` over a selection wraps the selection, so `Control+A` then `insertText('{"a": 1}')` leaves `{"a": 1}"}`.
  - Paste skips those features (`autoIndentOnPaste` is off by default), so it lands exactly.
  - Multi-line text: `page.evaluate((t) => navigator.clipboard.writeText(t), text)`, click the editor, `Control+A`, `Control+V`. This overwrites the user's system clipboard, so say so in your report.
  - One line of text: click the editor, `Control+A`, `Delete`, then `keyboard.insertText(text)`.
  - Do not `focus()` the hidden `.monaco-editor textarea` to get keyboard focus. `ed.hasTextFocus()` stays false, so keys go nowhere and selection listeners (such as the agent chat's screen info) ignore the change. Click a `.view-line` first. Seen 2026-11-15.
  - Read the text back with the handle below on the dev server, or with the sorted `.view-line` recipe below on a build without `/@id/`.
  - Notes from 2026-08-03 to 2026-08-31 said input never lands. That was not reproduced on 2026-10-21; older Edge builds or a window without OS focus are possible causes. If input does nothing, check `ed.hasTextFocus()` and whether the browser window has focus before you switch to the handle route. Do not read "typing does nothing" as a read-only editor — probe `aria-readonly` and the toolbar instead.
- **A Monaco pane's hidden `<textarea>` reports `readOnly: true` even when the editor is editable.**
  Reading `.monaco-editor textarea` and finding `readOnly` set proves nothing, and it will send you
  looking for a permissions bug that does not exist. Ask the editor instead:
  `window.__qa.monaco().diffModified.getRawOptions().readOnly`. On a writable file that answers
  `false` for the modified pane and `true` for the original one, which is the intended split.
- **Use the app's exact Monaco module URL for model access.** The dev-only accessor `window.__qa.monaco()` returns `{ plainText?, diffOriginal?, diffModified? }`. For other editors, fetch the served `/src/lib/app-monaco-config.ts` as text and import its exact versioned `monaco-editor.js?v=...` URL, keeping the query string. Then use `editor.getEditors()` and match the editor's `ariaLabel`. Do not guess the version or import `/@id/monaco-editor`.
  - Verified 2026-10-29: the `/@id/` import shared the app's editor API but created different JSON defaults. Its diagnostics, colors, document symbols and folding services were enabled; the app's were disabled. Opening the API-key JSON editor then caused `Missing requestHandler or method: doValidation`, `findDocumentColors`, `findDocumentSymbols` and `getFoldingRanges` errors in the base editor worker.
  - This was a QA-created second set of JSON providers, not a Read-only regression. A working editor handle does not prove both imports share the same language defaults. Compare `json.jsonDefaults` identity and `modeConfiguration` if this happens. Avoid changing worker routing to hide it.
- To CHANGE local editor content through the app's own command pipeline, use the handle: `ed.trigger("keyboard", "type", { text })` runs the same command path as typing (change events, dirty check, undo stack), and `ed.executeEdits("qa", [{ range: ed.getModel().getFullModelRange(), text }])` replaces the document without auto-indent/auto-closing interference. Position the caret first with `ed.setSelection(...)` / `ed.setPosition(...)`; undo with `ed.trigger("keyboard", "undo", null)`. Honesty line for reports: `trigger` proves the editor→model pipeline, not the browser→Monaco input path (`native-edit-context`), so it cannot prove a real-user typing regression. Use native input or paste (bullet above) for that.
- To READ the language, read `data-mode-id` from the editor root (`document.querySelector(".FileEditorPlainText .monaco-editor").getAttribute("data-mode-id")`) or `ed.getModel().getLanguageId()` — `json` for a `.json` node, and so on. Verified 2026-08-10; pair it with the distinct `mtk*` token classes under `.view-lines` to prove tokenization actually ran.
- To create a pending draft as server state instead of a local edit, use the client helper recipe in `file-node-view.md` (`files_upsert_file_pending_update` from `/src/lib/files.ts`). The old direct `upsert_file_pending_update({ unstagedMarkdown })` action shape is gone since the 2026-08-10 paged staging flow.
- To READ pane text, do not trust `.view-lines` `innerText`: the line divs are not in document order. Collect `.view-line` nodes and sort them by `style.top`:

```js
const lines = Array.from(vl.querySelectorAll(".view-line"))
	.map((l) => ({ top: parseFloat(l.style.top || "0"), text: l.textContent.replace(new RegExp("\\u00a0", "g"), " ") }))
	.sort((a, b) => a.top - b.top)
	.map((l) => l.text);
```

Two caveats: only rendered lines exist in the DOM (fine for short fixtures, wrong for the tail of a long document), and a soft-wrapped long line produces several `.view-line` entries that join without a separator — prefer short lines in fixtures.

- Monaco can take well over 20s to mount on the `/files` route. A check at ~9s reports `monaco visible: false` for an editor that is merely still loading. Do NOT raise `--timeout` to cover this (keep it under 5000ms per the rule above) — poll `.monaco-editor` across several short execute calls and observe between them.
- `context.grantPermissions([...], { origin })` fails in extension mode with `No tab found for method Browser.grantPermissions`, but `navigator.clipboard.writeText` from `page.evaluate` still succeeds. In a headless direct-CDP session `grantPermissions` works, and `clipboard.readText` needs it. In extension mode `clipboard.readText` from `page.evaluate` hangs until the call times out (seen 2026-10-21). To check what a copy button put on the clipboard, read the OS clipboard instead (`Get-Clipboard -Raw` in PowerShell), and test only its shape when it holds a secret.
- Monaco applies an app-driven `executeEdits` write slightly after the call returns, so a pane read in the same execute call can still show the old text. Assert the new text in the next observe step instead of treating the first read as a failure.
- **Rich-text Save can add a final newline.** The Markdown view still saves through the rich-text serializer when the file has `textKind: "rich_text"`. `files_yjs_doc_get_text` in `shared/files-tiptap.ts` adds that newline. Before a QA edit that needs exact byte restoration, compare the saved download with the editor text and keep both hashes. Restoring the same editor text may keep the words while changing the saved bytes. Check the fresh download and record any accepted difference; do not report an exact restore when the hashes differ.
- `auditAccessibility` always flags Monaco's own input host. `div.native-edit-context` (role `textbox`) is reported as a small target (measured 436x19 for a 220px-tall editor) and as covered by the `.view-line` above it. Both are Monaco internals, not app bugs: the real hit target is the editor box around them. Discount them the same way as `.MyCheckboxButton-control`, and read `controlCount` to check the audit found the panel at all (verified 2026-08-18 on the Properties modal's Metadata section: controlCount 2, no unlabeled controls).
- `auditAccessibility` does not reach Monaco **content widgets** or a **portalled toolbar**, so it under-reports any Monaco route. On the diff review route it returned `controlCount: 1` for `.FileEditor` while the page really held four hunk buttons plus four toolbar buttons: the hunk widgets live in Monaco's overlay layer and `FileEditorDiffToolbarActions` is rendered with `createPortal` into `#app_hoisting_container`. A low `controlCount` there is the audit's blind spot, not a clean route — read the buttons directly (`button[aria-label="Accept change"]`, `[aria-label="Diff editor actions"] button`) and check each one's box and `tabIndex` yourself. Verified 2026-09-15: all four hunk buttons are 24×24 with `tabIndex 0` and real names.
- **To check whether a page loaded Monaco, do not trust resource timing alone.** The browser keeps only 250 resource entries by default, and the dev app fills them before Monaco loads, so a page with a mounted editor still reported 0 Monaco entries (the larger-buffer recipe is in the perf-profiling skill). On the Vite dev server, count `document.querySelectorAll('style[data-vite-dev-id*="monaco-editor"]').length` after a full page load instead. It read 100 on a `/files` page with the plain editor open and 0 on `/chat`. Verified 2026-10-21.
- **Monaco traps Tab by default, which is a keyboard trap in any small embedded editor.** A user who tabs into the editor can never tab out to the Save button. The fix is `tabFocusMode: true` in the editor options (the Properties modal's Metadata editor sets it; verified 2026-08-18). Include a Tab-out check whenever a route embeds Monaco next to other controls. The plugin configuration YAML editor also sets it; native Tab-out was verified on 2026-09-28.
- **Escape inside Monaco closes the Ariakit modal around it.** In Chromium, Monaco's EditContext input does not stop the key, so Ariakit closes the dialog and any typed draft is lost. A modal that holds an editable Monaco editor passes `hideOnEscape` to `MyModalPopover` and returns `false` while it has unsaved changes and `event.target` is inside `.monaco-editor`; the user presses Tab first, then Escape. The API-keys create dialog and the file Properties dialog do this. Check it with the keyboard: `focus()` the editor's `[role="textbox"][aria-label="<ariaLabel>"]` (no click needed), `insertText`, press Escape, and read `[data-open="true"]` on the dialog. Then check that Tab + Escape still closes it, and that Escape in an unchanged editor closes it too. Verified 2026-10-21 in Edge 155.

## Diff editor

- **The two panes are inverted from the usual diff mental model.** `.FileEditorDiff .editor.original` is the **staged** side and is read-only in the UI (`originalEditable: false`); `.FileEditorDiff .editor.modified` is the **unstaged** side and is where typing lands. Save publishes the **staged** side, so a test that puts content into `.modified` and clicks Save changes nothing until it also accepts. Native input and paste reach the modified pane (see the Monaco section above). For exact controlled edits use the keyed handles (`window.__qa.monaco().diffModified`), or create/update the unstaged draft with the `files_upsert_file_pending_update` client helper from page context (recipe in `file-node-view.md`).
- **Toolbar `aria-label`s do not match the visible text.** `getByRole("button", { name: "Accept all + save" })` finds nothing. The real names are `Save staged changes`, `Sync with live file`, `Accept all pending changes in this file`, `Accept all pending changes and save`, `Discard all pending changes in this file`, `Open file snapshots`. Read the labels with `.FileEditorDiffToolbarActions button` + `getAttribute("aria-label")` before guessing.
- Switch views without a page load (which costs an auth-token refresh) by clicking the view switcher label: `.MyButtonGroupItem-button` filtered by text `Rich` / `Markdown` / `Diff` on a Markdown node, `Code` / `Diff` on a plain-text node.
- The content-size cap surfaces as `.FileEditorDiffToolbarActions-size-badge` (`MyBadge-variant-secondary` near the cap, `-destructive` over it) plus an `sr-only` `role="status"` live region. The badge tracks `max(staged, unstaged)`, so after an accept it can stay red even though the pane you were typing in looks small — the staged side is the one still over the cap. The same badge/live-region pair exists in the rich text and plain text editors.
- Draft edits sync through a 250ms debounce and failures there are `console.error` only, never a toast. To assert a draft sync did or did not happen, use `getLatestLogs({ search: /Failed to sync pending updates/i })` rather than looking for UI.
- A content discard keeps accepted hunks. To reset a disposable collaboration-off fixture completely, read its committed text, save that same text through `files_nodes_content.replace_file_content`, then call `discard_file_pending_content` with the current proposal id. The save gives the file a new asset id, so the stale discard removes all its content branches. A move or delete on that row still needs its own Discard action.
- Over-cap content blocks `Save`, `Accept all pending changes in this file`, and `Accept all pending changes and save`. All three show the same `toast.error` and change nothing: the staged pane keeps its old text and the accept buttons stay enabled. Read the toast in the **same** execute call as the click — sonner auto-dismisses in ~4s and a second CLI round trip is already too slow, so a separate observe step reports `toasts: []` and looks like no toast fired.
- Nothing over-cap ever persists, so a reload is the cheapest way to reset a wedged over-cap draft back to committed content.
- Monaco applies programmatic edits asynchronously enough that a pane read in the same execute call still shows the old text. Assert the new text in the next observe step instead of treating the first read as a failure.

## Backgrounded Tabs

- On a backgrounded localhost tab, `snapshot()`, `screenshot()`, and `innerText` are unreliable. Read state via `evaluate()` with `textContent`, `getComputedStyle`, and `getBoundingClientRect`.
- `getComputedStyle` is reliable on a backgrounded tab **except while a CSS transition is running on the property you are reading**. A backgrounded tab does not run animation frames, so a transition you just started freezes on its first frame, and the value you read back is the start value serialized in the transition's own interpolation space. Measured 2026-08-23 on the Council dashboard preview: toggling `aria-busy="true"` on a `.button` should have computed `background-color` to `color(srgb 0.33 0.38 0.91 / 0.55)`, and returned an opaque `oklab(...)` instead. That reads exactly like `color-mix()` failing to resolve, so the first guess is a broken stylesheet or a stale file being served, and both are wrong. Waiting longer does not help either, because the frames never arrive. Set `el.style.transition = "none"` before the change you want to read, or front the tab.
- A screenshot of a backgrounded tab can return a STALE frame: the capture succeeds and the file looks valid, but it shows the page as it was before your last change (observed 2026-08-02: a theme switch to light returned the previous dark frame; the new file was nearly byte-identical to the prior capture). Near-identical file size to the previous screenshot is the signature. Call `state.page.bringToFront()` before any screenshot you intend to trust, or verify the change with `getComputedStyle` readbacks instead. A backgrounded tab can also make `page.screenshot` hang until its timeout. A click queued later in the same failed call can still land after the call reports the failure. So after such a timeout, read the toggle state again before you click a toggle again (seen 2026-09-24 with the main sidebar's expand/minimize button).
- A Playwriter tab stays "visible" in the background until you turn off focus emulation. On 2026-09-23 a tab from `context.newPage()` still read `document.visibilityState === "visible"` and `document.hasFocus() === true` after a second owned tab was opened and `bringToFront()` was called on it, so its timers were not throttled. Playwright's focus emulation causes this. To really hide a background tab, send `Emulation.setFocusEmulationEnabled` with `{ enabled: false }` on that tab's CDP session (`getCDPSession({ page })`), as `web-browser.md` does. On 2026-10-22 a background Mail page then read `"hidden"` and made no polling calls. The setting goes away when the relay restarts. Read `visibilityState` before you claim a background-tab result, and say in the report when the tab stayed visible. See the next section before you open a CDP session on a plugin page tab.
- The opposite also happens: a tab can read `visibilityState === "visible"` and `hasFocus() === true` while it paints only about one frame per 500 ms, probably because the Edge window is covered. Then every `locator.click()` takes about 2 s, because Playwright waits for frames before it clicks, and a 1000 ms click timeout fails although nothing blocks the button. Measure it: `await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))` should take about 33 ms, not about 1000 ms. When it is slow, give each click a 3-4 s timeout and keep one or two clicks per call, or use `keyboard.press("Enter")` on a focused control, which needs no frames. Seen 2026-10-22 in the secrets dialog.
- In a tab that paints no frames on its own, app code that waits for a frame runs only when a CDP call forces one. So focus that the app moves in `requestAnimationFrame`, and layout that follows a `ResizeObserver`, read as old state right after the action: focus "lost" to `BODY`, or a `data-layout` one viewport step behind. Seen 2026-11-15 in Messages: Back seemed to drop focus, but the opener got it as soon as the next call ran. Read focus and layout in a later call, or run `await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)))` first.
- In such a tab, `locator.waitFor()` and `locator.click()` can time out even after `bringToFront()` in the same call, while `locator.count()` already finds the element. Seen 2026-11-15 in Messages for the thread pane and the panel tabs. Read `count()` instead of waiting, and act with `locator.focus()` plus `keyboard.press(...)` (Enter, or ArrowRight on a tab), which needs no frames.
- Page listeners you add for a probe stay until the page reloads. Deleting the array they push to makes them throw `Cannot read properties of undefined (reading 'push')` page errors in later calls, which look like app errors. Keep a reference and remove each listener, or reload when you are done.
- `react-resizable-panels` handle controls report a `boundingBox()` about 9999 px tall. Clicking at its middle lands far below the viewport and does nothing. Use the box's x with a y inside the viewport.
- `locator.click()` on popover triggers can hang on a backgrounded tab. Prefer foregrounding the tab; if that is not possible, DOM `el.click()` is the documented exception to the no-`element.click()` rule (see `agent-panel.md`).
- Real wheel input (`mouse.wheel`) is silently dropped on a backgrounded tab: `scrollLeft`/`scrollTop` stays 0 with no error. To prove a wheel handler works, dispatch a synthetic `WheelEvent` with `evaluate()` (`el.dispatchEvent(new WheelEvent("wheel", { deltaY: 220, bubbles: true }))`) and read the scroll position after. A zero from a real wheel on a backgrounded tab is a delivery artifact, not proof the handler is broken.
- Convex deploy (`convex dev --once`) and Vite HMR can blank a backgrounded tab entirely (empty body, all selectors gone). Recover with the reload recipe in `agent-panel.md` before the next interaction.
- The route error boundary is `#root > div.AppRouteError.AppRouteError-layout-fullscreen` (body text `Something went wrong`). Check that class before anything else when a probe returns zero landmarks — it is cheaper than a snapshot and unambiguous. It can appear with **no** `pageerror` in `latestLogs` at all (only `[vite] hot updated: /src/app.css` lines), so absence of an error log is not evidence the app is healthy. Only `page.reload()` recovers; `Try again` does not, and one reload is sometimes not enough while sources are still being saved.
- A `/files` reload does not finish inside the 5000 ms CLI budget. Start it with the fire-and-forget pattern, then poll `document.querySelectorAll("main").length` and `[role="treeitem"]` count in **separate** short calls until both are non-zero — a single in-runner poll loop just burns the whole budget and reports a timeout.
- Someone editing app sources while you drive the browser will blank the tab repeatedly. The signature in `latestLogs`: `[vite] hot updated: <file>`, then `[pageerror] useAppAuth must be used within AppAuthProvider` plus an `<ConvexProviderWithAuth>` error-boundary warning, and `#root` drops to 0 children with an empty body. Editing a TanStack route file adds `Could not Fast Refresh ("Route" export is incompatible)`, `failed to apply HMR as it's within a circular import`, and `ReferenceError: Cannot access 'rootRouteImport' before initialization` from `routeTree.gen.ts`; that combination forces a full reload. Only `page.reload()` recovers — the error boundary's `Try again` does not. If this keeps happening, say so in the report: findings taken across those reloads are against a moving build and need re-verification on a settled one. The provider in the message varies with the file that was hot-updated: `AppTenantProvider.useContext must be used within AppTenantProvider` at `MainAppHeaderOrganizationControls` is the same signature (seen 2026-09-25 after another agent edited `app-tenant-context.tsx`), and one reload fixed it.
- Hidden hoisted modals keep `aria-busy="true"` while closed (0x0 rect). Busy/idle checks must count only visible `aria-busy` elements or they will report busy forever.
- Edge gives all `localhost:5173` tabs one shared renderer process. Killing a wedged renderer PID therefore crashes **every** localhost tab, including the user's own. Observed 2026-08-02: a `New chat` click wedged the renderer at full CPU; killing the PID took down the user's other app tabs, which then had to be reopened by URL. Before considering a process kill, record every localhost tab URL (`context.pages().map((p) => p.url())`), try closing only the stuck tab or replacing it with a fresh one (next entry), and treat the PID kill as a last resort that needs tab-restore work afterwards.
- To photograph a UI state that lasts under a second (a flash, a spinner blip): `Page.startScreencast` looks like the obvious tool but is a trap when the browser window is occluded on the user's desktop — the compositor stops painting, so every screencast frame is the same stale image (byte-identical files are the signature; hash them). `Page.captureScreenshot` over `getCDPSession(...)` DOES force a fresh paint even while occluded and takes ~70-100 ms per shot. The recipe that worked (2026-08-08, ~130-600 ms flash): set a `window` flag from a MutationObserver when the target state appears, `waitForFunction` on that flag with `{ polling: 15 }`, then fire 4 `Page.captureScreenshot` calls back to back and pick the good frame afterwards. Two extra gotchas: the state must be inside the viewport (scroll the target element into view first — an off-screen flash produces identical screenshots of an unchanged viewport), and JS/MutationObservers keep running normally while occluded, so DOM-level logs stay trustworthy even when pixels are stale.
- An occluded window also breaks timing checks. On 2026-09-24 the page painted at about 3 fps while the Edge window was covered, and `visibilityState` still read `"visible"`. So `requestAnimationFrame` timing was wrong, and tooltip open delays measured far too long. What worked: `bringToFront()`, keep a `Page.startScreencast` running during the measurement (ack every frame with `Page.screencastFrameAck`), and time the state change with a MutationObserver, not rAF. It also delays any code that waits for a frame, like Tiptap's `editor.commands.focus()`. On 2026-09-27 frames came 1000 ms apart while `document.hasFocus()` was true. Log a few `requestAnimationFrame` times before any focus or timing check.
- Because of that delay, keys typed right after `editor.commands.focus()` can reach the element that still has focus. On 2026-10-23 focus was on a rich-text details toggle button: the typed space pressed the button and closed the block, and the text read `Seconddited`. Before typing, wait with `page.waitForFunction(() => document.activeElement?.matches('.ProseMirror[aria-label="File text"]'), null, { polling: 200, timeout: 2000 })`.
- Pass `{ polling: 200 }` to every `page.waitForFunction` on a background tab. Its default polls on animation frames, and a tab with no frames never checks again. On 2026-10-24 a wait for editor text timed out twice, while a plain `evaluate()` read the same text at once.
- An element screenshot of a `MyModal` dialog can fail. On 2026-09-30 `locator.screenshot()` on the Move to Trash dialog waited on "element to be stable" until it timed out. A `page.screenshot({ clip })` of its bounding box saved a stale frame without the dialog, and a CDP `Page.captureScreenshot` call went past 5 s. For a dialog, check sizes and text from the DOM (`getBoundingClientRect`, `textContent`) instead of a screenshot.
- The HMR blank can also survive a full reload and a `goto`. The stack then names `app-auth.tsx?t=<stamp>`: the dev server serves two copies of `app-auth.tsx` with different `?t=` stamps, so every fresh load breaks the same way. On 2026-09-30, `touch packages/app/src/main.tsx` (mtime only, no content change) made Vite rebuild `main.tsx` with matching imports and reload every open app tab, and the next load worked. It does not restart the dev server, but it does reload other agents' app tabs.
- A sonner toast measured right after it appears reads `top: -17` or so, because it is still sliding in. Wait about a second before reading `getBoundingClientRect()`. Toasts sit at the top right, 56px from the top, below the 48px header (`app-toaster.tsx`). To check a toast without a real flow, fire one through the app's own module: read the `sonner.js?v=...` URL from `performance.getEntriesByType("resource")`, then `(await import(url)).toast("text", { duration: 30000 })`. A `page.screenshot` while a toast animates timed out at 4 s. `animations: "disabled"` fixed it. Verified 2026-09-30.
- A tab that has been open for many hours can wedge in a way reloads do not fix: a `[pageerror] Failed to execute 'measure' on 'Performance': Data cannot be cloned, out of memory` appears, and then **every** navigation or reload lands in the route error boundary with the HMR-blank signature (`useAppAuth must be used within AppAuthProvider`), even though the dev server and React Compiler are fine (`curl localhost:5173/src/components/my-button.tsx | grep -c '_c('` is non-zero). Stop reloading: open a fresh tab (`context.newPage()` + `goto`), point the harness at it (`state.page = p; state.appPlaywriterHarness.page = p`), and close the old tab. The fresh tab loads the same routes cleanly. Verified 2026-08-02.

## Ariakit wrappers must never re-forward `id`

Tab `aria-controls` resolves correctly again (fixed 2026-07-26): on `/files` all three `[aria-label="Sidebar tabs"]` tabs, the selected `[aria-label="Open chats"]` tab, and all three account-modal `[aria-label="Account sections"]` tabs point at a real panel whose `aria-labelledby` points back at the tab. `document.getElementById(tab.getAttribute("aria-controls"))` is a valid probe now, and `[role="tabpanel"][aria-labelledby="<tab id>"]` remains valid as a cross-check.

Keep the failure mode in mind, because any Ariakit wrapper can reintroduce it:

- A wrapper that destructures `id` and re-passes `id={id}` hands Ariakit an explicit `id: undefined` when no caller passed one. `useTabPanel` builds `props = { id: <generated A>, …, ...props }`, the spread overwrites `A` with `undefined`, `useFocusable` drops the key via `removeUndefinedValues`, and `useDisclosureContent` stamps a fresh id `B` on the DOM — while the store still registers `A`. The tab then advertises an `aria-controls` that matches nothing (axe `aria-valid-attr-value`, critical), and a probe reads it as an unmounted panel when the panel is right there.
- The fix is to let `id` ride in `...rest`. `packages/app/src/components/my-tabs.tsx` does this for `MyTabsTab`, `MyTabsTabPrimaryAction`, `MyTabsPanel`, and `MyTabsList`.
- Chat tabs in `[aria-label="Open chats"]` legitimately carry **no** `aria-controls` (they own no panel); only the selected one does. Absent is not dangling — do not report it.
- Popup triggers (`MyModalTrigger`, `Past chats`, `Chat mode: …`, `Chat model: …`, the rich-text link setter) keep `aria-controls` pointing at an `unmountOnHide` popover. axe reports these as `aria-valid-attr-value` **incomplete** ("Unable to determine … while using aria-haspopup"), which is the expected result for that pattern, not a defect.

## Finding `axe.min.js`, and why the obvious way to load it fails

There is **no `axe-core` in this repo's own `node_modules`**, so a runner that reaches for a repo path
finds nothing. Two copies exist on this machine:

- The pinned **4.12.1** used for the room reviews, once under
  `experiment--t3-chat-+personal/+ai/council-production-room-2026-08-22/axe-install/`. That folder is gone
  (checked 2026-09-25). Install 4.12.1 again with the `snippets.md` recipe when a result has to line
  up with an earlier run. The recipe installs into `$env:TEMP\axe-install`. To keep scratch files in
  your task's `+ai` folder, set `$axeDir` to that folder and pass the same path to `addScriptTag`.
- An unrelated **4.10.3** inside `references-submodules/assistant-ui/node_modules/`. It belongs to that
  submodule, not to us — do not audit this app with it and assume the rule set matches.

`snippets.md` owns the install recipe and puts a fresh copy in the OS temp folder. That recipe **is**
version-pinned — it runs `pnpm add axe-core@4.12.1`. The way runs still drift apart is skipping the
install, not missing the pin: on 2026-08-22 a reviewer wrapped the whole install block in a
`Test-Path` guard, so an earlier session's cached **4.13.0** was reused and the audit ran a different
rule set under the pinned recipe's name. A pinned version you skip installing is not a pin. So read
`window.axe.version` back in the page before you compare findings across runs, and put that line in
the evidence next to the results.

Load it with `page.addScriptTag({ path })` and an **absolute** path. Playwright reads that file itself
rather than through the runner's sandboxed `fs`, so the sandbox's path restriction never applies — use
an absolute literal because a relative one resolves against the relay's working directory, not yours
(see the `path.resolve` entry below). Reading the bytes yourself first is the way that fails:
`require("node:fs").readFileSync(...)` on a path outside the session cwd is refused, and under a
Windows relay it takes the CLI down with it rather than returning a clean error (see the sandbox
`fs` entries under Playwriter Availability). **The OS temp folder is not the safe harbour this
entry used to promise.** Verified 2026-08-24: a `readFileSync` of a 573 KB file the shell had just
written under `%TEMP%` killed the CLI invocation with the same libuv
`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`, from a session whose cwd was the repo
root. So if you genuinely need the bytes inside the runner, do not read them — serve them over
HTTP from a small local `node:http` server and `fetch` them, or embed them in the `-f` runner.

Two reviewers hit this from opposite directions in the same round on 2026-08-22. CSP is not the
obstacle it looks like. `addScriptTag({ path })` injects the file's contents as an inline script, and
the Council room builds `script-src 'self' 'unsafe-inline' <SDK origins>` (`room-page.ts`), so the
injection is allowed there; the dev server sets nothing that blocks it either.

## axe `color-contrast` INCOMPLETE hides real failures in this app

`incomplete` is not "probably fine". Always resolve the whole incomplete list with the canvas recipe in `snippets.md` before calling a route clean, and check the **token**, not just the one element axe happened to resolve.

Token reference on these dark surfaces (measured 2026-07-26): `--color-fg-04` (`oklch(0.405 0.008 81)`, `#4b4944`) lands at **2.1:1** and fails AA badly; `--color-fg-06` (`oklch(0.541 0.011 81)`, `#726e68`) lands at **3.57–3.72:1** and fails AA at normal weight; `--color-fg-07` (`#87827b`) measures **4.74–4.95:1** and clears AA; `--color-fg-09`/`-10`/`-11` measure 5.9–12.1:1. So a gradient-undetermined node is not automatically a defect, but any `--color-fg-04` or `--color-fg-06` body text is.

Current state after the `--color-fg-06` → `--color-fg-07` and `--color-fg-04` → `--color-fg-07` sweeps finished (2026-07-26): `/files` (`nodeId=root` and nested) resolves 50–52 incomplete nodes with **0** app-code failures, `/users` resolves 5 with **0**, an open modal resolves 5 with **0**, and a chat thread measures 28 disclosure labels with **0**. `.AiChatMarkdown-code-header` now measures **4.74:1** on `#171614` and passes. The only remaining "failure" on every route is `.go1561890071`, the TanStack Router devtools badge — dev-tools overlay, not app code, always exclude it.

`.AiChatMessagePartDisclosureButton` / `.AiChatMessagePartThinking-text-only` (`packages/app/src/components/ai-chat/ai-chat-message.css`, the `#region part disclosure button` block) used to set `color: var(--color-fg-04)` at `font-size: 0.875rem` — **2.1:1**, repeated once per tool part, so a thread with many `bash` calls resolved ~29 real failures at once. Fixed to `--color-fg-07` (2026-07-26) = **4.95:1** on `#121111`; a 14-disclosure thread now measures 28 labels with 0 failures. When re-checking, measure a chat route explicitly: none of these nodes exist on `/files` or `/users`, so a clean sweep there says nothing about them. Check the ancestor `opacity`/`filter`/`mix-blend-mode` chain before filing a low ratio — here every ancestor is `opacity: 1`, so the number is real.

The streaming label shimmer (`.AiChatMessagePartThinking-streaming`) paints through `background-clip: text` with `color: transparent`, so `getComputedStyle(el).color` reads `rgba(0,0,0,0)` and the canvas recipe cannot score it. Read `backgroundImage` instead and score its **stops**: they are now `fg-07 → fg-10` (4.95:1 → 10.54:1), i.e. the wave starts at the settled colour and only brightens. It previously ran `fg-04 → fg-07`, dipping below AA for most of each cycle. To render it without spending a model call, add the `AiChatMessagePartThinking-streaming` class to an existing `.AiChatMessagePartDisclosure` and remove it after; `animationPlayState: paused` + a negative `animationDelay` freezes any phase, and `backgroundPosition` sweeps 91% → -50% across the cycle.

axe targets the code-fence label through its `[data-streamdown="list-item"]` ancestor, so it reads as a "markdown list item" in a report, and reports it as `incomplete` with `messageKey: "bgOverlap"` rather than a ratio — always resolve the real element before naming the rule.

`.go1561890071` (`TanStack Router` devtools badge, 1.03:1) shows up on every route. It is the dev-tools overlay, not app code — exclude it. axe classifies it inconsistently: it lands in `violations` on some runs and in `incomplete` on others, which alone moves the `/files` distinct-violation count between 3 and 2. **Do not regression-test on the violation count** — compare rule ids and node targets (expected `/files` baseline since 2026-08-08: `nested-interactive` on the chat tabs, accepted by design; the 2026-07-26 `aria-required-children` and `region` violations are fixed), and resolve the contrast question separately with the canvas recipe.

The 2026-08-10 plain-text QA runs extended the same baseline to the Monaco surfaces without replacing it. On the plain editor route (a `.json` node, default plain view) and the diff route: no new rule ids or node targets beyond the baseline above; the `auditAccessibility` screen reported **0 unlabeled controls and 0 negative-tabindex problems** on both runs. Monaco's focus target (`div.native-edit-context`, role `textbox`) is labeled `File content editor`, and each diff pane carries its own aria label. Two rows to know when comparing:

- `Open file snapshots` can be reported as a blocked hit target on the editor toolbar (harness 0.6.5 and older; 0.6.6 skips points the toolbar clips). That is toolbar **overflow**, not an overlay: check `scrollWidth > clientWidth` on `.FileNodeViewToolbar` before filing it — with a narrow panel the trailing buttons clip under the Comments tab strip (a recorded design question, not a broken control). The rich text `Add link` and `Comment` buttons clip the same way: at 1440x900 with the file sidebar open, `Add link` sits at x≈813, past the toolbar's right edge (x≈796), and a mouse click at its box opens a sidebar tab. Call `button.scrollIntoView({ inline: "nearest" })` first, then click its new box. Verified 2026-09-24. Re-checked 2026-09-27: nothing covers the button. `elementFromPoint` returns the tab only because that point is outside the toolbar's scroll box (`overflow-x: auto`, 424px visible, 1120px content). It happens when the saved editor layout keeps the content panel at its 40% minimum. With the default 75/25 split, `Add link` sits at x≈549 and fits. After `scrollIntoView`, a real mouse click opens the link popover.
- Hit-testing a file toolbar control at the panel edge, next to a resize handle: since 2026-12-16 the toolbar has a 3 px transparent border on each side, so no control sits under a handle. Two traps make a plain hit test look wrong. First, the handle box starts at a fractional x (867.56 at a 1030 px viewport), but its hit area snaps to whole pixels (866.5 to 874.5). A point 1 px inside a control scrolled flush to the scroll edge can still hit the handle. Second, the 1 px corner points of a rounded button hit its parent. Test mid-edge points 2 px in, and trust `auditAccessibility`, which skips points the toolbar clips. With the old CSS put back inline (`border-inline: 0`), the audit lists `Block format` with its right corners under `Resize comments and agent sidebar`; with the fix it lists nothing. Verified 2026-12-16.
- The `Rich` / `Markdown` / `Diff` small-target rows in the pre-slice baseline read `Code` / `Diff` on plain-text nodes — same 1×1 visually-hidden radios, same accepted pattern, only the labels differ.

## Reading real painted pixels: a `data:` fetch is CSP-blocked, and a rounded box leaks its backdrop

`getComputedStyle` reports the declared colour, not the pixel that was painted, so it cannot score a `backdrop-filter`, an opacity-composited group, or an outline drawn over moving video. The only way to score those is to capture the composed frame with CDP `Page.captureScreenshot` and sample it. Two things bite while doing that:

- **`fetch("data:image/png;base64,…")` is refused on a page with a strict `connect-src`.** The usual decode step — fetch the data URL, take the blob, draw it — dies with `TypeError: Failed to fetch`, which reads as a broken page rather than a policy refusal. `data:` is not covered by `'self'` and has to be listed on its own, and the Council room's policy (`packages/council/src/room-page.ts`) is `default-src 'none'` with `connect-src 'self' <provider origins>`. Decode without the network instead: `atob` -> `Uint8Array` -> `new Blob([bytes])` -> `createImageBitmap(blob)` -> draw to a canvas -> `getImageData`. That path asks no directive for permission. An `<img src="data:…">` also loads on the room, because its `img-src` does list `data:`, but the blob route works on any page and skips the image load wait.
- **Sampling a rounded box by its bounding rect reads the backdrop through the corners.** The rect covers the corner squares that the border radius cut away, so those samples are whatever sits behind the element. In a pixel histogram they show up as false extremes — a near-black sample on a light chip — and they move the worst-case number the whole measurement is about. Inset every sample past the border radius before reading it.

Measured 2026-08-22 on the Council room. Related: keep `scale: 1` on a clipped capture, see the `Page.captureScreenshot` clip entry above.

## A canvas hands an `oklch()` colour straight back, so a contrast probe scores every pair at 1.0

The usual way to normalise a CSS colour is to assign it to `ctx.fillStyle` and read the property
back, because the canvas answers `#rrggbb` for anything it understands. Chrome understands
`oklch()` and answers the **same `oklch(...)` string**. A probe that then scrapes numbers out of
that string reads lightness, chroma, and hue as if they were red, green, and blue.

This app is written entirely in `oklch()` — the whole `--color-base-*` / `--color-fg-*` palette and
everything a plugin frame inherits from it — so this hits every contrast probe here. Measured
2026-08-24 in the Chitchat frame: pairs that really run from 5.2:1 to 17.2:1 all scored between
1.00 and 1.08. That reads as a page with no contrast at all, which is alarming enough to send you
hunting for a styling bug that does not exist.

Convert through real pixels instead. Paint the colour on a 1×1 canvas and read it back:

```js
const cv = document.createElement("canvas");
cv.width = 1;
cv.height = 1;
const ctx = cv.getContext("2d");
const rgb = (color) => {
	ctx.fillStyle = "#000"; // A colour the canvas refuses leaves the previous value in place.
	ctx.fillStyle = color;
	ctx.fillRect(0, 0, 1, 1);
	const d = ctx.getImageData(0, 0, 1, 1).data;
	return [d[0], d[1], d[2]];
};
```

`getComputedStyle(el).backgroundColor` is `rgba(0, 0, 0, 0)` on most elements, so walk up to the
first ancestor that paints one before scoring the pair.

## axe `aria-required-children` ignores `aria-owns` — restructure the DOM instead

Proven in-page 2026-08-08 while fixing the `/files` tree: an element that a `role="treeitem"` claims with `aria-owns` still counts as a direct child of its DOM-ancestor `role="tree"` for axe's `aria-required-children`, so the rule keeps failing. The old tree already used `aria-owns` for the chevron and axe flagged it anyway, and injecting `aria-owns` for every stray child changed nothing. Do not try to satisfy this rule with ARIA attributes — move the flagged elements inside an allowed-role element (the VS Code shape: everything row-related inside the `treeitem`). Note the trade documented in `app-map.md`: putting focusable controls inside a children-presentational role (`tab`) then triggers `nested-interactive` instead; `treeitem` is not children-presentational, so tree rows stay clean.

## axe findings that are by design — do not report

- `autocomplete-valid` (WCAG 1.3.5) on the Search-chats input (`ai-chat-threads.tsx`): the input sets `autocomplete="off=<timestamp>"` from `ui_create_auto_complete_off_value()` (`src/lib/utils.ts`) because Chromium ignores a plain `off` and would autofill the field. The invalid token is deliberate and the axe failure is a user-accepted trade-off — skip it in audits and do not "fix" it.
- `nested-interactive` (serious) on every `.FileEditorSidebarAgentHeaderTabs` chat tab since 2026-08-08: the `Close tab` button lives inside the `role="tab"` element. Accepted deliberately — see the tab bullet in `app-map.md` for the full rationale. Report it only if the flagged nodes are something other than these tabs.
- `auditAccessibility` `smallTargets` on every `input.MyCheckboxButton-control`: the real `<input type=checkbox>` is a 1×1 `position: absolute` element with `pointer-events: none`, wrapped by a `<label>` that carries the whole visible row (448×54 on the old API-keys scope list). The label is the hit target and it is far above the 24px minimum, so the finding is a false positive of the size heuristic, which measures the input. It also makes `locator.click()` on the checkbox role fail with `<li>…</li> intercepts pointer events` — click the label instead (see `app-map.md`). Keyboard access is fine: `focus()` lands on the input and `Space` toggles it. Verified 2026-08-14.

## A control can look named in the DOM and still reach a screen reader with no name

`combobox`, `listbox`, `textbox`, `searchbox`, `spinbutton`, `slider` and `progressbar` never take their accessible name from their own content. A select trigger (`role="combobox"`) rendering `<span>home</span>` therefore computes `name=""`, even though the DOM plainly shows text.

`auditAccessibility` used to miss exactly this: its `accessibleName()` fell back to `textContent` for every role, so a value-showing combobox counted as labeled. Harness 0.6.1 stops that fallback for the roles above. Found this way on the invite dialog's workspace picker (`.RouteUsersInviteModal-workspace-trigger`, 2026-08-01), which chose which workspace an invite writes a membership in and announced nothing; fixed with `aria-label`.

The audit also over-flagged in the other direction until harness 0.6.2 (2026-08-08): the control selector includes `[tabindex]`, so every role-less `tabindex="-1"` div (tooltip anchors like the sidebar's `FilesSidebarTreeItemTitle` wrapper) counted as an unlabeled control — one false positive per sidebar row, while assistive tech announces nothing for such a div. 0.6.2 skips elements that matched only through a negative tabindex, and stops reporting negative tabindex on items inside composite widgets (`[role=tree]`, menus, listboxes, ...) where roving tabindex is the correct pattern. If an unlabeled-control report is dominated by one repeated wrapper class, check what the browser's own accessibility tree says before editing the app.

In a Playwright `snapshot()` the tell is a bare `- role=combobox:` with the value hanging under it as a child `- text:` line, instead of `role=combobox[name="…"]`. Confirm against the browser's own tree rather than DOM attributes:

```js
const client = await getCDPSession({ page: state.page });
const { root } = await client.send("DOM.getDocument", { depth: -1, pierce: true });
const { nodeId } = await client.send("DOM.querySelector", { nodeId: root.nodeId, selector: "<selector>" });
const { nodes } = await client.send("Accessibility.queryAXTree", { nodeId });
```

The `textContent` fallback can also hide a missing name. It reads text inside `inert` or `aria-hidden` children too, which assistive tech skips. So whether the audit flags a role-less focusable div can depend on what it holds right now. On 2026-12-16 the file view presence div (`.FileEditorPresence`, a tooltip anchor with `tabIndex 0`) passed the audit with its role and label removed, because its avatar showed the inert fallback initials `M5`. The browser's tree read a focusable `generic` with an empty name. To prove a name fix, read the node with `Accessibility.getPartialAXTree` (role, name, `focusable`) with the fix on and off.

## A per-row action button is named after its row, so its visible text alone finds nothing

On `/api-keys` the row buttons read `Rotate` and `Revoke`, but their accessible names are `Rotate <key name>` and `Revoke <key name>`. That is correct — several key rows would otherwise offer several identically named buttons — but `getByRole("button", { name: "Revoke", exact: true })` matches **zero** elements. Playwright's `.click()` then waits for actionability on a locator that will never resolve and the whole execute call dies on the CLI timeout, which reads like a covered or disabled button rather than a locator miss (verified 2026-08-15).

Check `await locator.count()` before clicking anything whose name you guessed from the screen. When the count is 0 but `document.querySelectorAll("button")` finds the text, read `aria-label` — do not switch to a text selector or a forced click. Use the substring form (`name: "Revoke qa-key"`, no `exact`) or pass the full row-scoped name.

The confirm step is a separate dialog whose own button is `Revoke key` (`exact: true`) next to `Cancel`. Expect the same row-scoped naming on other per-item action lists.

## `auditAccessibility({ selector: "[role=dialog]" })` audits the wrong dialog and reports a clean pass

`auditAccessibility` scopes with `document.querySelector(selector)`, which returns the FIRST match in the DOM. Ariakit dialogs here stay mounted while closed, so a route can hold many of them at once: on `/api-keys` with the create dialog open there were eight `[role=dialog]` nodes, and only index 1 was the open one. The audit picked index 0 (`MainAppHeaderOrganizationSwitcherModal`, `hidden`, `display: none`), skipped all of its controls as invisible, and returned `controlCount: 0` with every finding list empty. That reads exactly like a passing audit of the dialog you meant (verified 2026-08-14).

The dialog's own component class or data attribute is not enough on its own when the route can hold two instances of the SAME dialog: `[data-files-properties-modal]` matched a closed one first and returned `controlCount: 0` again (hit 2026-08-21). Add the open flag — `[data-files-properties-modal][data-open="true"]`. The Properties dialog now unmounts while closed (since 2026-10-18), but the open flag is still the safe scope for any dialog that can have two instances.

Scope the audit by the dialog's own component class instead — `.RouteApiKeysCreateModal`, not `[role=dialog]`. Playwright's `getByRole("dialog")` filters by visibility and does find the open one, so a `getByRole` probe agreeing with your expectation does not mean the audit looked at the same node. Always read `controlCount`: a zero there on a dialog that visibly has buttons means the selector missed, not that the dialog is clean.

Then discount `smallTargets` on `.MyCheckboxButton-control`. That pattern is a visually-hidden 1x1 `<input type=checkbox>` inside a `<label>`, so the heuristic flags every row while the real hit target is the label — measured 448x54 for the old API-key permission rows. Measure `input.closest("label").getBoundingClientRect()` before treating one of these as a finding. The same shape is why `getByRole("checkbox", { name: ... }).check()` times out; click the visible label text instead.

## Always-mounted dialogs also own generic button names, so `Save` and `Create organization` click the wrong thing

The same closed-but-mounted dialogs break plain clicks too, not only the audit above. Those dialogs
carry buttons with the most ordinary names in the app, so an unscoped locator resolves to a hidden one
and Playwright waits the full 60 s for it to become visible before failing. Two hit on 2026-09-01:

- `page.locator('button[type="submit"]')` matched the org switcher's hidden **Create organization**
  button while the target was a comment form's submit.
- `page.locator("button").filter({ hasText: /^Save$/ })` matched
  `MainAppHeaderOrganizationSwitcherModalEditModal`'s hidden **Save** while the target was the file
  toolbar's Save. The call log names the offender — read the `locator resolved to <button disabled …
form="MainAppHeaderOrganizationSwitcherModal…">` line before assuming the button is missing.

Scope every such click to the owning region: `.FileNodeViewToolbar button` for the file Save,
`form[aria-label="New document comment"] button[type="submit"]` for the comment submit.

The same trap makes a **presence probe** lie: `[...document.querySelectorAll("button")].find((b) =>
b.textContent.trim() === "Save")` answered `true` on a file that had no Save button at all, because it
found the org switcher's. Query inside the owning container, not the document.

## `convex logs` prints nothing when you redirect it, and `--history` only prints a header

`convex logs` follows the deployment and buffers when stdout is not a TTY, so
`convex logs > out.txt` leaves a **0-byte file** no matter how long it runs, and backgrounding it
gives you nothing to read. `convex logs --history 300` is accepted but printed only the three-line
deployment header before switching to watch mode, so it is not a way to fetch past logs either
(both observed 2026-09-01).

Exception: `convex logs --jsonl` does write to a redirected file. On 2026-09-23 a backgrounded
`vp env exec pnpm --dir packages/app exec convex logs --jsonl > <scratch>/convex-logs.jsonl 2>&1`
held 24 KB within seconds, one JSON object per function call (`identifier`, `udfType`, `timestamp`
in seconds, `logLines`, `error`). Start it BEFORE the step you may need to explain; it never shows
past calls. Stop it when done.

Without `--jsonl`, do not plan a check around reading Convex logs from a file. Read durable state instead — the tables
that record what you want to prove (`plugins_event_runs` and `plugins_event_run_calls` for plugin
work, the domain table for everything else) — or run the function directly with `convex run` and read
its returned value and its inline `[CONVEX …] [ERROR]` output, which the CLI does print.

## The Files sidebar tree reads back empty in the DOM — read the tree queries instead

`.FilesSidebarTreeItem` rows exist in the DOM but their `textContent` and `innerText` both come back
as `""`, and only the currently-open file's row is present at all, so a DOM scan of the sidebar reports
an almost-empty tree on a workspace that has dozens of files (observed 2026-09-01 on
`qa-browser/home`, which really held `/chitchat` with nine descendants). A `[data-file-id]` sweep has
the same problem: it answered with two id-only entries.

Read the visible tree through the app's own queries instead. They are the exact surface a visibility
check wants, because they return what THIS membership may see. No query returns the whole tree: walk
it folder by folder with "Walk The Files Tree From Page Context" in `snippets.md`. Get the
`membershipId` from `organizations:get_membership_by_organization_workspace_name({ organizationName,
workspaceName })` (its `_id`).

For a restriction check, run the walk once per identity and compare the two path lists. That is far more
reliable than expanding folders in the sidebar, and it is not fooled by the `Show more` cap.

## A flat `sheet.cssRules` scan misses everything inside `@layer`, so "no rule matches" is a false negative

`[...document.styleSheets].flatMap((s) => [...s.cssRules])` only reaches TOP-LEVEL rules. A rule inside
`@layer components { … }` lives in that block's own `cssRules`, one level down, and this app puts
nearly all of its CSS in layers. A scan written this way reported that no stylesheet mentioned
`gapcursor` while three such rules were live in `app.css` and visibly applying (2026-09-01).

Recurse into `CSSLayerBlockRule`, `CSSMediaRule`, and `CSSSupportsRule` before concluding a selector is
absent — or skip the sheet scan and read `getComputedStyle` on the element itself, which is what the
question usually means anyway.

## `auditAccessibility` sees nothing inside a plugin frame unless you hand it the frame

A cross-origin plugin frame runs in its own process, so an audit evaluated on the top page cannot read
one node inside it. Before harness 0.6.4 the call had no way to say otherwise, and it answered for the
host page instead: a clean report about a route nobody screened. Pass the frame:

```js
const frame = state.page
	.frames()
	.filter((f) => f.url().includes("/plugins-ui/"))
	.at(-1);
await state.appPlaywriterHarness.auditAccessibility({ frame, selector: "body" });
```

`frame` accepts any Playwright `Frame`; it takes the same `waitForSelector` and `evaluate` calls as a
page, so everything else about the audit is unchanged. Read `url` in the result to confirm which
document was screened. Added 2026-08-24 while screening Chitchat. `page.frameLocator(...)` is not a
`Frame`. Passing it throws `target.waitForSelector is not a function` and the CLI dies with the libuv
assertion (exit 9). Use `page.frames()` as above. Verified 2026-08-26. Re-hit 2026-08-27 on Council
`.PluginsUiFrame`.

## A `try` / `catch` inside `playwriter -e` can become a SyntaxError and kill the CLI

The CLI wraps `-e` in `(async () => { ... })()`. A `try {` you paste there can lose its `catch`,
throw `Missing catch or finally after try`, then die with the same libuv assertion (exit 9). Put
the script in a `-f` file instead. Re-hit 2026-08-27 while auditing the Council room control bar.

## Browser globals such as `CSS` do not exist in the sandbox

Playwriter code runs in Node. Only code inside `page.evaluate` runs in the page. `CSS.escape(id)`
outside `page.evaluate` throws `ReferenceError: CSS is not defined`, and the CLI then died with the
same libuv assertion (seen 2026-11-11). React ids such as `_r_1m_` need no escape: select them with
`[id="_r_1m_"]`.

## A blocked hit target on a hover-revealed action is the resting state, not a bug

`auditAccessibility` measures where the pointer lands right now. A row action or message action that is
`opacity: 0` or `display: none` until its row is hovered therefore reports as blocked by the text behind
it, every time. That is the pattern working, not a finding — but only if the same rule fires on
`:focus-within` as well as `:hover`, or the control is unreachable by keyboard. Check the CSS for both,
then walk the real Tab order (focus the row's primary control, press Tab, read `document.activeElement`)
before writing it off. In Chitchat the actions are `display: none` at rest and Tab reaches People, Rename
and Archive in order once the row holds focus.

## A plugin run can fail with "Plugin left API calls unfinished" while every request answered 200

Authorizing a plugin request opens a call slot on the run, and the route has to close it again. If a
route forgets, the request still answers 200 and the plugin still does its work, so the page looks
fine — but the run is failed at the end, and every later run of that plugin fails the same way. The
error names no route, so it reads like a runtime problem rather than one specific door.

To find the door, read `plugins_event_run_calls --limit 20 --order desc`, group the rows by `runId`,
and look for the one row whose `status` is still `"started"` while its `responseStatus` is 200. Its
`route` column is the door that did not settle. Fixed for `/api/v1/files/read` on 2026-08-31; the
`fail` helper plus a settle on the success path in `convex/public_api.ts` is the shape every route
follows.

## The wrong query param on `/files` opens the last file you had open, and looks like a content bug

The route reads `nodeId`. Any other name — `fileId` is the easy slip — is ignored, and the route then
restores whatever node the session had open before. The page loads fine and shows a real file, so the
mistake does not look like a mistake: it looks like the file you asked for has the wrong content, and
you go hunting for a backend bug that is not there. Read the breadcrumb and confirm it names the file
you meant before drawing any conclusion from the content. Also check the URL after the navigation —
the route rewrites it to the node it actually opened, so the rewritten `?nodeId=` is the honest answer
about which file you are looking at.

## Reading a file's RAW text: the browser cannot give it to you, so ask Convex

A `.md` file opens in the **rich text** editor (`.ProseMirror`, `FileEditor-mode-rich-text`), not in
Monaco, so `.view-line` is empty and `window.monaco` does not exist. Three routes that all look
right and all fail, measured 2026-09-01:

- `monaco.editor.getModels()` after `await import("monaco-editor")` — the specifier does not resolve
  in page context. Importing `/node_modules/.vite/deps/monaco-editor.js` **does** resolve and answers
  `models: 0`, because Vite serves the app's copy with a `?v=<hash>` and a different URL is a
  different module instance. Importing the hashed URL out of `performance.getEntriesByType("resource")`
  still answers `0` here, because the file is not in Monaco at all.
- `.ProseMirror.innerText` gives the rendered text, which is fine for "does the file contain X" but
  silently drops anything the editor does not render — HTML comments most of all.
- `files_nodes_content:get_non_collaborative_file_content` answers `_nay: "Not found"` for a
  collaborative file. The message names neither the reason nor the four conditions it covers, so it
  reads like a missing file.

What works is the internal query, run through the Convex CLI with the ids read off the page
(`organizations.get_membership_by_organization_workspace_name` returns `organizationId`,
`workspaceId` and `userId`):

```powershell
$j = '{"organizationId":"...","workspaceId":"...","userId":"...","subject":{"kind":"user","userId":"...","plugin":null},"path":"/chitchat/delta.md"}'
# Windows PowerShell 5.1 strips inner double quotes when it calls a native program, so escape them.
vp env exec node node_modules/convex/bin/main.js run --typecheck disable --codegen disable `
  files_nodes_content:get_file_text_content_db_state_by_path $j.Replace('"', '\"')
```

Run it from `packages/app`. Without the escape, the CLI gets broken JSON and fails to parse the args. It returns the exact stored bytes in `content`, which is the only way to
assert on markers, trailing newlines, or anything else the editor does not paint.

## A stubbed plugin-backend invoke must carry the full envelope, or it reads as "the app shows no error"

To fake a refusal from `/api/v1/plugin-backend/invoke`, the body must have all four fields the SDK
checks — `runId`, `pluginStatus`, `output`, `outputTruncated` (`bonobo-plugin-sdk/frontend.js:158`).
Miss one and `read_backend_invoke_success` returns `undefined`, the SDK maps it to `unavailable`, and
a caller that replays on `unavailable` (Chitchat's send does) retries in a loop. Measured 2026-09-01:
a three-field stub produced four send attempts and no visible error, which reads exactly like an app
that swallows failures. With the full envelope and `pluginStatus: 400` the same send failed once and
the row showed `Not sent … Retry sending message`.

Two follow-ups. Refusals surface **in the message row** (`li.message.is-failed`), not as
`role="alert"`, so an alert-only probe reports a clean page over a visibly failed send — match on
`document.body.innerText` instead. And read the outcome later than you think: at 4 s the send was
still retrying, and the failed state only appeared after the backoff gave up.

## A relay restart kills every session, and takes your `page.route` bundle swap with it

Sessions do not survive the Playwriter relay restarting; `playwriter session list` then shows fewer
sessions than you created and commands answer `No active sessions`. Scratch browsers survive, so the app
looks fine — and that is the trap. A `page.route` handler lives in the session, so a bundle swap dies
silently with it and **the frame serves the published bundle again on its next navigation**. Every later
reading then describes released code while you believe you are testing your working tree. After any
`No active sessions`, re-create the session, re-install the harness, re-install the route, and reload
before trusting one more result. Hit 2026-08-24.

**Somebody else's restart looks different, and worse.** When another agent restarts the relay while
your sessions are alive, your next call answers `404 {"text":"Session N not found. Run 'playwriter
session new' first."}` and exits 9 with the libuv assertion, while `session list` shows the _other_
repo's sessions sitting there — so it reads as "my session id is wrong", not as "the relay was
replaced". Do not run relay recovery for this and do not touch the other repo's rows. Create a new
session on the same browser key, re-install the harness, and re-open your own tabs; the tabs you had
opened in that browser are still there, so `context.pages()` finds them. Hit 2026-09-02, mid-run.

**Your own runner can crash the relay too.** An error thrown inside a CDP event handler
(`cdp.on("Network.webSocketCreated", ...)` and the like) is not caught by the runner. It kills the relay
process, and the CLI only prints `Error: fetch failed`. Then every session is gone. The sandbox has no
`performance` global, so `performance.now()` inside a handler is enough to do it. Keep handlers to
plain reads, and take timestamps from the CDP event (`e.timestamp`). Hit 2026-09-23.

## A CDP-attached scratch browser is invisible to `browser list`

`playwriter browser list` shows extension-connected browsers and `headless`. A Chrome you started
yourself with `--remote-debugging-port` is not in it, and there is no `--cdp` flag:

```powershell
vp env exec pnpx playwriter session new --direct 127.0.0.1:9223
```

`--direct` also accepts a `ws://`/`wss://` endpoint, or `1` to auto-discover Chrome on 9222. Screen
recording is unavailable in this mode. Probe `http://127.0.0.1:<port>/json/version` first to confirm the
browser is still up, since a dead scratch browser and a wrong flag fail the same way.

## Tab capture in a scratch Chrome: a covered window sends no frames

Checked 2026-11-16 on Chrome for Testing 155 (`~/.playwriter/browsers/chrome-155.*`) for the chat screenshot card.

- `--auto-accept-this-tab-capture` answers the `getDisplayMedia` prompt with the current tab; `--auto-reject-this-tab-capture` refuses it (`NotAllowedError`). Without one of them the prompt waits for a real click and the check hangs.
- Chrome stops painting a window that other windows cover, and a tab capture then gets no frames at all: the video never fires `requestVideoFrameCallback`, while DOM reads and `visibilityState` still look normal. Start the scratch Chrome with `--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-features=CalculateNativeWinOcclusion` so frames keep flowing behind the user's windows. Do not bring the window forward on the user's desktop to fix it.
- Region Capture's `cropTo` lives on `BrowserCaptureMediaStreamTrack.prototype`, not on `MediaStreamTrack.prototype`, in Chrome 155 and Edge 157. A support probe that checks `MediaStreamTrack` says "unsupported" in every browser.
- To see a covered scratch window, use Win32 `PrintWindow` with flag 2 (`PW_RENDERFULLCONTENT`) on its window handle. Do not use `Graphics.CopyFromScreen`: it copies whatever is on top at those pixels, which can be another app with the user's private content. Delete any such capture at once.

## App State

- Right after `goto`, routes render a bootstrap shell first — `Preparing organization` / `Redirecting to organization` with an otherwise empty page. A DOM probe at that moment sees 0 treeitems or no buttons and looks like access denied or missing data. Since 2026-08-08 the app stamps `data-app-ready` on `<html>` the moment auth, organization access, and billing bootstrap are all done: `waitForFunction(() => document.documentElement.hasAttribute("data-app-ready"))` first, then wait for route content (a non-zero `[role="treeitem"]` count for `/files`, `document.body.innerText.includes("Version")` for plugin detail pages). The attribute value is `""`, not `"true"`. A locator `[data-app-ready="true"]` stays at 0 on a ready page, including GitHub Pages. Verified 2026-08-26.
- **You cannot put the signed-in account on `Free` by patching `billing_usage_snapshots` alone.** `__root.tsx` holds the whole app behind a check that the snapshot subscription and the Polar subscription mirror agree (`billingUsageSnapshot.subscription.productId !== subscription.productId` → keep showing `Preparing organization`). Rewrite only the snapshot and every route goes blank until you put it back, so nothing about the plan can be observed. For any check that needs a non-paying identity — the upload plan gate, credit refusals — use the anonymous visitor in `second-user-fixtures.md` instead: it is a real Free payer with no data surgery. Verified 2026-08-21.
- A `Workspace log in` screen on `/w/<org>/...` means the browser is anonymous (the Clerk session ended). An `Organization access denied` alert on `/w/<org>/...` usually means the signed-in user changed, not that the route broke. The browser profile's signed-in account can change between sessions (a human uses the same Edge). Read the sidebar account button (`Account: <name>`) before debugging the route, and re-plan QA around the account that is actually signed in.
- A live demotion (`files_sharing.restrict_node` on a folder, then `set_node_share_grant`) has a no-access window between the two mutations. Only folders can be restricted; to demote one file, demote a folder that holds only that file. A tab that is open on that node can silently fall back to `?nodeId=root` during the window. Every later `page.reload()` then re-mounts the WRONG file — often `README.md`, whose template content looks exactly like a fresh fixture — and probes read like "the pending draft is not loading" (verified 2026-08-03; it cost a false FAIL verdict). After any demotion, navigate with a full `goto(<fixture URL>)` instead of `reload()`. When a mount looks wrong, verify what the editor is really subscribed to with the dev-only QA hook (installed 2026-08-08): `window.__qa.filesYjs()` lists each live Yjs provider's `nodeId`, sync `status`, and `loadFailed`, and `window.__qa.convexSubscriptions()` lists every active Convex subscription as `{ udfPath, args }` — the `nodeId` in there is the truth, not the URL. (Note the two can legitimately differ: opening a folder keeps the folder id in the URL while the editor below the explorer holds a child document.) The old fallback — importing `/src/lib/app-convex-client.ts` in page context and parsing `app_convex.listeners` keys — is only needed if `__qa` is ever missing.
- Theme QA: since 2026-11-19 the light theme is the default (`:root`) and the `.dark` block in `app.css` swaps every numbered scale, so the whole app, editors included, follows the theme. The Theme button cycles system → light → dark → system and stores the mode in `localStorage["ai-chat-theme-mode"]`. On a dark OS, "system" and "dark" look the same, so one click can seem to do nothing; read the root class instead of trusting the picture. Note the user's mode before QA and click back to it afterwards. Monaco editors repaint through an observer on the root class; read the editor background (`.monaco-editor .monaco-editor-background`) after a switch, not only the page.
- Theme QA: the app stamps `.light`/`.dark` on `<html>` from a `matchMedia` listener whenever the stored mode (localStorage `ai-chat-theme-mode`) is `system`. `page.emulateMedia({ colorScheme })` therefore makes the app re-stamp the class asynchronously, silently overwriting a manual `classList` flip made in the same runner call. To probe a class+media combination the app would never produce itself (for example `.dark` class with light media), emulate the media first, let the effect settle, then flip the class in a later call. Restore by clearing the emulation (`emulateMedia({ colorScheme: null })`) — the app re-stamps the correct class on its own. Class flips and media emulation are per-tab; localStorage is shared across tabs, so never write the theme key during probes.
- Viewport and sidebar state may persist between sessions through browser storage.
- Main sidebar open/collapsed state is persisted in localStorage keys documented in `app-map.md`.
- Agent `New chat` creates a client-only `ai_thread-*` tab before Convex persists the real thread. If cleanup removes that optimistic tab too early, sends land in an older chat or the tab appears to vanish. If reload restores it, verify the tab still has an optimistic session and the first `/api/chat` request uses `clientGeneratedThreadId`.
- **A selected-but-not-open sidebar chat id can bounce back to the old thread, and the writer is a peer app tab.** All `/files` tabs share the `app_state::file_editor_sidebar_*::scope::<membershipId>` keys. When `selected_tab` was written before `open_tabs` gained the new id, a peer tab rendered between the two storage events, saw a selected id missing from its stale `open_tabs`, fell back to its own controller selection, and its storage-sync effect wrote the OLD id back — which this tab then applied (fixed 2026-09-12: `open_tabs` is now published before `selected_tab` in `file-editor-sidebar-agent.tsx`, verified with six consecutive `New chat` clicks). The debugging lesson generalizes: wrapping `localStorage.setItem` only sees writes made IN this tab. A cross-tab `storage` event mutates this tab's storage cache without any local `setItem`, so instrument `window.addEventListener("storage", e => ...)` (filter on `e.key`) alongside the `setItem` wrapper, and check `state.page.context().pages()` for sibling `/files` tabs before blaming in-tab React scheduling.
- `nodeId=root` is the synthetic root folder, not a stored file node. Its editor renders and accepts a comment, but never use it for a reload-persistence check — a fixture created there cannot be re-resolved after a load. Always create a real file first and assert on its own `nodeId`.
- Before blaming the editor for "my content disappeared", read the app logs for `[CONVEX Q(files_tree:list_tree_children)] ... ReturnsValidationError`. A broken returns validator in `files_tree.ts` empties the tree and makes every reload fall back to `nodeId=root`, which looks exactly like a collaboration/persistence regression but is a backend validator problem.
- The cause side of that error was fixed 2026-07-26 (commit `1b3c46e6`): `list_tree` (removed since) then spread `doc(app_convex_schema, "files_nodes").fields`, so new schema fields flowed through automatically. Today `files_tree_db.ts` owns the tree's `files_node_public_doc_fields` validator and `files_tree_db_get_public_node_fields` mapper. A new `files_nodes` field must be added to the validator or left out by the mapper. Otherwise every tree page fails the same way. A returns-validation error in a query the route needs empties the UI or opens `Something went wrong`. `Technical details` can be empty. Tests miss it when they never call the query. Attach `page.on("console")` and `pageerror` before reloading; earlier logs are gone.
- `convex dev --once` can report `Convex functions ready!` while the deployment still serves the previous validator for a function. Before concluding the client is at fault, dump the deployed contract with `vp env exec pnpm exec convex function-spec` (from `packages/app`) and check the field is in the function you expect; pushing again fixed it in one observed run.
- **A big `convex data` read can overload the self-hosted backend while you test.** On 2026-12-13, `convex data files_nodes --limit 3` against the self-hosted backend did not end within 60 s. During that minute, scheduled jobs failed with `Function execution timed out (maximum duration: 2s)` and `Transient error while executing action`. The browser WebSocket closed with code 1011 (`InternalServerError`), and `/files` showed `Something went wrong` from a failed `files_tree:list_tree_children`. A reload fixed the page, and the recovery cron finished the stuck review run within 5 minutes. Do not read `files_nodes` (or another big table) with `convex data` during a live check. Use a read-only `convex run` on the one row you need. If the backend was slowed, read `_scheduled_functions` for failed jobs before you blame the change under test.
- Renaming a field breaks the next push, not the current one: schema validation rejects existing documents that still carry the old field (`Object contains extra field …`). Clearing them needs a push, and the push is what is blocked. Break the cycle by temporarily widening the schema (`oldField: v.optional(v.any())`) together with a throwaway `internalMutation` that patches the field to `undefined`, push, run it, then revert both and push again.
- Reload-persistence checks used to be unreliable while anonymous auth churned: one run produced four distinct `app::auth::anonymous_token_user_id` values across four page loads, each a fresh empty tenant. Fixed 2026-07-26, see the anonymous-rotation note below. Still prefer client-side view switches (`.MyButtonGroupItem-button` filtered by `Rich`/`Markdown`/`Diff`, or `Code`/`Diff` on a plain-text node) over `goto`, which costs a load every time.
- Multi-file agent setup prompts can overstate success. For corpus generation or bulk QA data, keep batches small and verify persisted file nodes through the app Convex client after each batch.
- Rapid AI chat sends can hit the `/api/chat` rate limiter and produce a recoverable `429` response with `retryAfterMs`. The chat transport waits and retries the same request automatically. Do not send a duplicate prompt while that request is still running.
- The chat stop control is labelled `Stop generating`. Playwriter waits that look for `Stop generation` will miss the running state and can send the next prompt too early, producing avoidable `429` failures or branched transcript confusion.
- Keep AI chat Playwriter scripts short when exercising multiple LLM turns. Long monolithic execute calls can lose the Playwriter relay connection with `fetch failed`; prefer one prompt per execute or a small batch with clear idle waits.
- Rapid files-tree create/move/move to Trash sequences can hit the `files_tree_write` rate limiter. If a create dialog stays open with `Rate limit exceeded`, wait for the retry window, keep the dialog open, and submit the same draft again instead of restarting the flow.
- `unarchive_nodes` finishes up to 10 stamped nodes (and 100 checked nodes) inside the request and returns `_yay: null`. `archive_nodes` returns `_yay: null` only for up to 10 files and empty folders, because its request stamps only the named items (since 2026-10-21); a folder with anything inside always returns a job. Any other move to Trash, or a bigger restore, returns `_yay: { runId, activityId }` and goes on as a Trash job (Activity titled `Move files to Trash` / `Restore files`). Poll it with `files_archive_runs.get({ membershipId, runId })` until the Activity status is final or `awaiting_input`. A 1,311-node move to Trash took about 18 s and its restore about 29 s on dev (2026-09-25). A restore of several operations in one call runs its jobs one at a time: the first is `running` and the rest are `queued` until the one before ends (since 2026-09-25; 10 operations / 1,311 nodes took about 36 s with no `willRetry: true` in Convex logs). Poll every job until it is final, not only the first. Separate Trash calls still run at once. Restore brings back one Trash operation only; items trashed earlier on their own stay in Trash.
- The old `files_nodes.move_nodes` door had a total selection cap (seen 2026-09-25). It is removed.
  Cut/Paste and drag/drop now use `files_transfer.accept_input` and paged `append_input`.
  Complete Move input starts in that transaction. Copy still needs `seal`.
  Poll the transfer Activity and page its conflicts and receipts through `list_items`.
  Stop keeps completed roots. Linked Pending Save uses the same paged cohort worker and one group switch.
- The `Restoring in the background. See Activity.` / `Moving to Trash in the background. See Activity.` toast closes after about 4 s, so a separate CLI call that clicks its `View` button usually misses it. Open `Notifications` and use the card button (`View progress`, or `Review conflicts` while a restore waits on a name clash) instead.
- The sidebar tree is virtualized: live rows far down do not exist until scrolled. `mouse.wheel` only scrolls the tree while no menu is open and the pointer is over the tree. Close the More options menu with Escape first. Deleted entries are in the separate Trash list; use its `Show more` button for later pages.
- After a Clerk `signOut()` in a headless scratch session, the app mints a new anonymous user within a few seconds. Delete it with the anonymous-user delete flow before deleting the session. Wait for `[data-app-ready]` and for `localStorage["app::auth::anonymous_token_user_id"]` first: a delete that runs earlier answers `Unauthenticated` and deletes nothing.
- If using a temporary localhost tab, save `app::auth::anonymous_token` and `app::auth::anonymous_token_user_id` before clearing them to mint a fresh anonymous QA session. Restore both keys before closing the QA tab. Since the 2026-08-09 token split, `app::auth::anonymous_token` holds the long-lived refresh JWT (aud `"anonymous-refresh"`), not a token Convex accepts; the short-lived access token lives only in memory.
- Anonymous QA sessions no longer rotate on reload (fixed 2026-07-26). Validating the stored token is charged to `auth_http_refresh` (capacity 10) instead of the strict `auth_http` bucket, and the client clears storage only when `/api/auth/anonymous` answers `401` or `400`. On a `429`, a `5xx` or a network failure the client keeps the stored refresh token and retries with backoff until the server answers, so the identity survives — but the app stays in its loading state during that retry window instead of rendering with a cached token. Still assert `app::auth::anonymous_token_user_id` after a load when a run depends on tenant identity: a `401` (dev data reset, deleted user row) does still mint a new anonymous user with its own empty `personal`/`home`, and the UI reports nothing.
- For anonymous-vs-signed-in QA, prefer a fresh headless browser over mutating the user's real Edge auth state: run `vp env exec pnpx playwriter browser install` once, then `vp env exec pnpx playwriter session new --browser headless`. The fresh profile mints a new anonymous app user on first load, the user's signed-in tabs stay untouched, and headless pages are foregrounded so screenshots, `waitForSelector`, and layout APIs work. Delete the session when done. **Broken 2026-08-01 while the relay ran in WSL; fixed 2026-08-02 by moving the relay back to Windows (verified: `session new --browser headless` creates a session again).** The failure mode: `session new --browser headless` fails with `No Chrome browser found` even though `browser install` reports Chrome already installed at `%USERPROFILE%\.playwriter\browsers\...` — `browser install` ran on the Windows CLI and installed Chrome under the Windows profile, but a WSL relay looks for Chrome on the WSL filesystem, so it cannot see or launch the Windows Chrome. If this error ever returns, check for a WSL relay first (see the relay-topology entry) instead of reinstalling browsers.
- Clerk sign-up may be blocked in **headless** browsers because its Turnstile challenge does not finish. It is **not** blocked in the user's real Edge through extension mode: four `+clerk_test` accounts were created there by automation on 2026-07-28 and Turnstile never appeared. So do not skip a two-user test on the assumption that no second account can be made — try the real browser first. Do not retrieve Clerk secrets from Convex, browser pages, or logs to bypass any of this.
- Making a throwaway app user, verified 2026-07-28 on the `direct-bass-17` development instance (`pk_test_`, read the prefix from `window.Clerk.publishableKey` — the publishable key is public, unlike the secret key). Any address containing `+clerk_test` skips real email delivery and always accepts the code `424242`. Drive it with `window.Clerk.openSignUp()` / `openSignIn()`, fill `#emailAddress-field` (sign-up) or `#identifier-field` (sign-in), click `Continue` scoped to `.cl-rootBox, .cl-modalContent`, then type the code into `.cl-otpCodeField input`. Sign out with `window.Clerk.signOut()`. One browser holds one signed-in user, so cycle users through a profile rather than expecting two at once. The Convex `users` id is the `external_id` claim of `Clerk.session.getToken({ template: "convex" })`. For signing in as the seeded QA accounts (with the isolated-browser rule and the code-before-send race), read `clerk-test-accounts.md`.
- **`getByRole("button", { name: "Continue" })` in the Clerk modal matches `Continue with Google` first and opens a real Google account chooser listing the machine's actual Google logins.** Nothing about the failure looks like a mis-click — the modal simply becomes a Google page. Always pass `exact: true`. The sign-in modal's controls are, in DOM order: `Close modal`, `Continue with Google`, an unnamed button, `#identifier-field`, then the real `Continue`. If a Google chooser does appear, navigate back to `localhost:5173` and start over; do not click an account.
- The Clerk sign-up **modal UI can stall**: the email field turns disabled, no OTP field appears, and `Clerk.client.signUp.status` stays `null`. When that happens, `page.reload()` first, then drive the Clerk JS API directly — it works where the modal does not. Sign-up: `const su = await window.Clerk.client.signUp.create({ emailAddress })`, `await su.prepareEmailAddressVerification({ strategy: "email_code" })`, `const done = await su.attemptEmailAddressVerification({ code: "424242" })`, `await window.Clerk.setActive({ session: done.createdSessionId })`. Sign-in: `const si = await window.Clerk.client.signIn.create({ identifier })`, find the `email_code` factor in `si.supportedFirstFactors`, `prepareFirstFactor` with its `emailAddressId`, `attemptFirstFactor({ strategy: "email_code", code: "424242" })`, then `setActive`. Only for `+clerk_test` addresses on the dev instance. Verified 2026-08-01.
- Re-signing-in the user's own Google account: `window.Clerk.openSignIn()`, click `Continue with Google` (accessible name is `Sign in with Google Continue with Google`), then click the user's address on the Google account chooser. The chooser reuses the profile's active Google session, so no password is ever typed — if Google asks for a password instead, stop and hand back to the user. The chooser click often reports a Playwright timeout while it **has** landed (the page moves to the Clerk handshake URL); re-read `window.Clerk.user` in a later call before retrying. Verified 2026-08-01.
- **Check that the owner's Edge is signed in before the first app load.** On 2026-10-11 the profile was signed out of the dev Clerk instance (cookie `__client_uat=0`), and the first app tab quietly minted an anonymous user in the user's own profile. Read the `__client_uat` cookie for `localhost` with `context.cookies()` first; `0` or missing means signed out. When the user has said to sign the owner in yourself (they did on 2026-10-11), this order worked: delete the minted anonymous user from its own tab with `users.delete_current_user_account` (not the app's delete button, which mints a new one), then use the Google re-sign-in recipe above. Match the exact full owner address in Google's chooser; it lists near-copies of it. If the Edge window is minimized (0x0), clicks fail with "outside of the viewport" and the sidebar tree shows 0 rows; focus the button and press Enter instead.
- `await window.Clerk.signOut()` reloads the page and destroys the execution context, so a runner that calls it and then does anything else dies with an `evalmachine`/`UtilityScript` stack and no useful message. Sign out in its own call, then sign in in the next one. Splitting the identifier step from the OTP step is worth it too: each is one short call that can be observed.
- After a sign-in or sign-up the app needs a few seconds before `Clerk.user` and the Convex identity are both readable; a probe run immediately after the code is entered reports `email: null` and looks like a failure. Read it again instead of retrying the sign-in.
- Close only the localhost tabs created for QA. Leave unrelated user tabs open.
- Do not hand-launch Edge or infer CDP readiness from the presence of `--remote-debugging-port`. When direct CDP is required, load the Edge remote-debugging skill, run its bundled Node script through `vp env exec node`, and verify the process arguments and `/json/version` endpoint.
- On this Windows machine, multi-line code passed to `vp env exec pnpx playwriter -e "..."` is truncated at the first newline — only the first statement runs, and it still reports `Code executed successfully`. With pnpm 12 a Git Bash heredoc `-e "$(cat <<'EOF' ...)"` fails before it runs, with `ERR_PNPM_CLI_DLX_SPAWN ... batch file arguments are invalid` (checked 2026-10-23). Always use `-f <script.js>` for multi-statement code. A one-line `-e` from Git Bash keeps its inner double quotes, so it can set inputs such as `state.q = "..."` before a `-f` runner reads them.
- The CLI wait timeout defaults to 10 seconds; it is not a sandbox cap. Pass a suitable `--timeout`. A CLI timeout does not cancel the runner, so verify app state before retrying. Keep interactive calls short, and poll durable state from outside through `convex data` or read-only `convex run` calls.
- In multi-statement scripts, only `console.log(...)` output is printed; a bare trailing expression is not echoed (single-expression `-e` calls do echo their value as `[return value]`). A `console.log` after an in-call navigation can also be lost — split navigation and observation into separate calls.
- A long-running `page.evaluate(...)` parked on `state` (the "start work, read it later" pattern above) dies with `Execution context was destroyed, most likely because of a navigation` whenever the app reloads mid-run — an HMR full reload or the route's own navigation is enough, and on this app that happens often. The whole run is lost, including work it already did. Keep page-side async work to a few seconds. When the work is a series of HTTP calls rather than DOM interaction, run it from the **sandbox** instead: read the auth token and any ids out of the page in one short call, park them on `state`, then `fetch(...)` from the runner itself. Sandbox `fetch` works and no navigation can kill it. Verified 2026-08-02 against `/api/chat`.
- Two Playwright accessibility APIs are unavailable through the relay: `context.newCDPSession(page)` fails with `Target.attachToBrowserTarget: No tab found`, and `page.accessibility` is `undefined`. To settle what name assistive tech actually receives, count locators instead: `await page.getByRole("searchbox", { name: "Search" }).count()`. Playwright resolves the accessible name by the accname spec, so a wrapping `<label>` or `aria-labelledby` is honoured — which a hand-rolled DOM check reading only `aria-label`/`title`/`textContent` is not. Such a check reports every correctly labelled text input as unnamed. Verified 2026-08-06.
- When the app under test is a **built bundle** served by a local server rather than a dev server, a plain `page.goto`/`reload` can keep running the previous build: the browser serves `index.html` from its own cache, and that document still points at the old hashed asset. The server is fine — `curl` shows the new hash while the tab shows the old one. Prove which build the tab is running before trusting any result: `await page.evaluate(() => [...document.querySelectorAll("script")].map((s) => s.src))`, and compare it against the hash the build printed. A cache-busting query (`/?cb=<random>#/route`) reliably forces the new document. Verified 2026-08-06.
- **`page.addInitScript` is effectively permanent — treat it as a last resort on the user's own tab.** It is the only way to observe the first frames after a reload (mount-order races, loading flicker), but nothing removes it afterwards: `session delete`, `session reset` (checked again 2026-12-17), `resetPlaywright()`, and CDP `Page.removeScriptToEvaluateOnNewDocument` from a fresh `getCDPSession` all leave it installed, because the relay keeps its own Playwright/CDP attachment to that tab. Verified 2026-07-26. The only clean removal is to replace the tab: `context.newPage()`, `goto` the same URL, confirm your marker global is `undefined` there, then `old.close()`. A fresh page does not inherit a page-level init script. Keep the script cheap and self-terminating (clear its own timers) in case cleanup fails, and always verify removal instead of assuming it.
- In extension mode, a later `page.addInitScript` on an otherwise working owned tab can fail with `Page.addScriptToEvaluateOnNewDocument: No tab found` and the CLI can then print a libuv assertion. The tab, relay, and session may still be healthy. Check `session list` and the page URL before recovery. For the current document, use `page.evaluate` with buffered performance entries. When first-navigation instrumentation is required, replace the owned tab and install the one needed init script before navigating. Do not retry this on the user's tab because init scripts remain attached as described above. Observed 2026-08-11 with Playwriter 0.4.0.

## A stale dev server silently disables the React Compiler

Observed 2026-07-26: every route rendered `Something went wrong`, with `Too many re-renders` thrown from `MainAppHeaderOrganizationControls` — a component nobody had touched in 100 commits. The cause was not the component. The running Vite dev server was serving **uncompiled** modules: the React Compiler was applied to nothing under `src/`.

- This repo relies on compiler memoization for correctness, not just speed. `AGENTS.md > Memoization` forbids `useMemo`/`useCallback` for identity stabilization because the compiler supplies it. So when the compiler stops, most components only get slower, but any component whose contract needs a stable identity breaks outright.
- The one that breaks first is `main-app-header.tsx`: it passes an inline `Object.fromEntries(...)` to Convex `useQueries`, which memoizes its subscription on `[observer, queries]`, and Convex's `useSubscription` runs a render-phase `setState` whenever that identity changes. New object every render → `setState` every render → render loop.
- Check whether the compiler is live by reading a module straight off the dev server: `curl -s localhost:5173/src/components/my-button.tsx | grep -c '_c('`. Greater than zero means compiled. Zero, plus no `react/compiler-runtime` import and no memoization comments (`enableMemoizationComments: true` is set in `vite.config.ts`), means it is not running.
- The fix is restarting the dev server; touching `vite.config.ts` forces it. No source change. Root cause of the staleness was not identified — a poisoned transform cache from the Vite 8 upgrade is the suspect, on timing alone.
- Do not "fix" the render loop by adding `useMemo` to the component. That contradicts the repo guideline and hides a dead compiler that is also silently costing every other component its memoization.
- The same loop can also be a source-level bug while the compiler is fully live: the compiler memoizes arguments flowing into hook calls in some shapes but not others. Observed 2026-08-03 after a cleanup removed the `useMemo` wrappers around the `useQueries` arguments in `files-sidebar.tsx` and `file-node-view.tsx` — the served output had cache slots on neighboring values but none on the queries objects, and every `/files` load crashed with the same `Too many re-renders`. Tell the two cases apart with the probe above: `_c(` slots present but the suspect hook argument unmemoized means a source bug (restore the `useMemo` with a comment, like `app-notifications.tsx` does), zero slots means a dead compiler (restart the dev server).

## `useAppAuth must be used within AppAuthProvider` after an HMR update is dev noise, not an app error

Editing a source file while a tab is open logs `[vite] hot updated: <file>` and then
`[pageerror] useAppAuth must be used within AppAuthProvider`, followed by a React warning about
`<ConvexProviderWithAuth>`. HMR replaces the module while the provider tree is being rebuilt, and the
consumer renders for one frame without its provider. The app recovers on its own and a plain reload
logs none of it.

Two things follow. Do not chase it as a live auth bug — reload the tab and read the log again before
believing it. And remember `latestLogs({ sinceLastCall: true })` hands back the whole accumulated
buffer, so these lines keep reappearing long after the HMR update that caused them; take a baseline
call, act, then read, and judge only the new lines. Verified 2026-09-04.

The recovery is not guaranteed. On 2026-09-06 an HMR update of `file-editor.tsx` printed the same
lines and left the `/files` tab with no editor until a reload. After the reload, run
`scripts/install-harness.js` and `scripts/agent-chat-helpers.js` again before the next runner:
`state.appPlaywriterHarness` and `state.qa` live on the Node side and survive, but anything you
put on `window` (a fresh-read helper, counters) is gone.

A generated module that many files import (for example `generate:app-colors` rewriting
`src/assets/ts/app-colors-css-vars.ts`) can leave the whole tab blank: `#root` is empty and
`auditAccessibility` reports `controlCount: 0`, which reads like a clean route. Count the page's
buttons before you trust an audit, and reload first. Seen 2026-11-19.

Page-context Convex calls break too. On 2026-09-22, parallel fix agents edited many source files
while QA tabs stayed open. After each hot update, `await import("/src/lib/app-convex-client.ts")`
calls from `page.evaluate` answered `Unauthenticated`, and the view showed "Something went wrong"
with an `AppTenantProvider.useContext must be used within ...` error from `?t=` module copies. The
hot update loads a second copy of the module, and that copy has no auth. A fresh `page.goto` of the
route, then a 15-25 s wait, fixed it every time. When another agent may edit source during your
run, do a fresh `goto` before any step whose result you will trust.

Do not read the auth token through `await import("/src/components/app-auth.tsx")`. Even right after
a fresh `goto`, that call gave a copy of the module that the app never set up:
`AppAuthProvider.getToken_sync()` returned `undefined` and `getToken()` never settled, so the run
hung until the CLI timeout. Read the token from Clerk instead:
`await state.page.evaluate(() => window.Clerk.session.getToken({ template: "convex" }))`. Then send
the HTTP call from the sandbox with `Authorization: Bearer <token>`. Verified 2026-09-30 against
`/api/files/contextual-prompt`.

A bare `await import("/src/lib/<module>.ts")` can also give an empty copy of a store after the file
was edited, even on a fresh page load: Vite then writes `?t=<stamp>` into every import of that file.
On 2026-11-17 `ai_chat_ui_context_get_shown()` read `null` from the bare path while the app's copy
held the open file. Take the exact URL from an importer's served source instead:
`(await (await fetch("/src/hooks/ai-chat-controller.tsx")).text()).match(/["'](\/src\/lib\/ai-chat-ui-context\.ts[^"']*)["']/)[1]`,
then `import()` that URL.

## A long-lived dev server can serve ONE file's old transform, and the app crashes on code you already fixed

Observed 2026-09-04. The editor route rendered `Editor failed to load.` with `ReferenceError: disabledReason is not defined` pointing at `file-editor-rich-text-tools-comment.tsx`. That name had been renamed to `commentCommit` hours earlier, the type check passed, and the whole test suite passed. A page reload did not help.

The dev server was serving the file as it looked **before** the rename, while every other file it served was current. So this is not the dead-compiler case above: the compiler was live and the rest of the app was fresh. Only one module's transform was stale, and the app crashed on code that no longer exists on disk.

- Suspect this whenever a browser error names a symbol your working tree does not contain any more. The stack line carries an HMR query (`?t=1788516059594`), which is a hint that the module came from the HMR graph rather than a fresh transform.
- Confirm it by reading the module the browser reads, with a cache buster so nothing between you and Vite can answer instead:

```js
await state.page.evaluate(async () => {
	const r = await fetch("/src/path/to/file.tsx?probe=" + Date.now());
	return (await r.text()).includes("theSymbolYouExpect");
});
```

- Fix it by rewriting the file so the watcher fires again. `perl -i -pe '' <file>` rewrites the same bytes with a new mtime and leaves the content and the line endings alone; do not use a PowerShell `Get-Content`/`Set-Content` round trip, which rewrites every line ending. Restarting the dev server also works but is the user's server, so try the rewrite first.
- Do the same cache-busted fetch when you need to prove the browser runs your working tree at all. A deleted module is a clean signal there: Vite falls back to the SPA `index.html`, so the response is `200` with `content-type: text/html`, not a 404. Check the content type, not the status.

## A backtick inside the room's CSS wedges the whole local Worker, for every agent using it

**FIXED by the 2026-08-31 room refactor**: the CSS is a real file now (`packages/council/room-client/room.css`), not a JS template literal, so a backtick in a CSS comment is just a character. The entry stays as history and for the shared-blast-radius lesson.

The string era: `ROOM_CSS` in the old `src/room/page.ts` was a JS template literal, so a backtick anywhere inside it — **including inside a CSS comment** — closed the string early and turned the rest of the stylesheet into JavaScript. Observed 2026-08-22: writing `` `aspect-ratio: 1` `` in a CSS comment stopped `127.0.0.1:8787` answering **any** request. The port stayed `LISTENING` and connections sat in `CLOSE_WAIT`, so the symptom read as a dead or hung Worker, not as a syntax error, and the instinct was to restart a server that was fine.

- The lasting lesson is the shared blast radius: one agent's syntax error can take the local Worker away from every other agent driving the room and abort unrelated test suites that import the broken module. If the Worker goes silent while you did not touch the room code, check whether someone else is mid-edit before restarting anything. The typecheck names a syntax error instantly: `vp env exec pnpm --dir packages/council run typecheck`.

## Check the dev server before a browser pass

The browser and relay can work while nothing listens on 5173. Check the app separately.
The current `AGENTS.md` allows starting a missing dev server for implementation or QA. The older
rule that made this a user-only blocker no longer applies.

- Probe the app before you spend a call on Playwriter: `Invoke-WebRequest http://[::1]:5173/
-TimeoutSec 20 -UseBasicParsing`, or list the listening ports
  (`Get-NetTCPConnection -State Listen | Where-Object LocalPort -in 5173,4173,3000,8787`). A refused
  connection means no server, which is a different problem from the wrong-checkout one below.
  Vite binds IPv6 only here, and a healthy root page can take about 5 s to answer, so a 5 s probe of
  `localhost` can time out while the server is fine (seen 2026-10-08).
- `netstat -ano` can leave out the `LISTENING` row of a running Vite. On 2026-10-31 it showed only
  `ESTABLISHED` rows for `[::1]:5173`, a grep for `LISTEN` found nothing, and a second Vite started on
  5174. `Get-NetTCPConnection -State Listen` showed the listener. Use it, or treat any `:5173` row as a
  running server.
- A Vite on 5174 cannot run the app. The Convex auth route allows only `http://localhost:5173`, so on
  5174 the anonymous token request fails CORS and the page stays on "Preparing organization" for good.
  Seen 2026-11-01 with only a 5174 server left running. Reading the logs shows `blocked by CORS policy`
  for `/api/auth/anonymous`. When 5173 is free, start Vite there with
  `vp env exec pnpm --dir packages/app run dev -- --port 5173 --strictPort` and leave the 5174 process
  alone.
- Port 5173 can belong to another project's dev server. Read the process command line, not only the
  port. Seen 2026-12-14: another app's Vite held `[::1]:5173`, so the QA tab showed "Preparing
  organization" forever. Do not stop that server. Against the self-hosted backend you may run ours on
  5174 and add `http://localhost:5174` to the local `ALLOWED_ORIGINS` (`convex env set --env-file
  .env.self-hosted.local`). Save the old value first and set it back when the check ends.
- On 5174 the local R2 bucket still allows only 5173, so a collaborative file shows "Can't load this
  document right now" and the logs show `blocked by CORS policy` for `r2.cloudflarestorage.com`.
  For a local check, add a context route that fetches the R2 request and adds
  `access-control-allow-origin: http://localhost:5174` (answer `OPTIONS` with 204), then reload.
  Remove the route with `context().unroute(...)` when the check ends. Seen 2026-12-15.
  In the route, fetch with the sandbox's Node `fetch` (drop the `origin`, `referer`, `host` and
  `sec-*` headers) and answer with `route.fulfill(...)`. Do not use `route.fetch()`: it can kill the
  relay. Install the route before you open any plugin page in that tab. Worked for a whole session
  on 2026-12-16. In a headless scratch Chrome attached with `session new --direct` (no relay),
  `route.fetch()` worked for an edit, a search and two moves on 2026-12-18.
- A static preview on another localhost port (for example `vite preview` of a build on 5178) hits
  the same R2 limit. Opening a file starts a download from `r2.cloudflarestorage.com`, and the logs
  show `blocked by CORS policy` and `net::ERR_FAILED`. R2 does not allow that origin. This is an
  environment limit, not an app bug. Skip file-open checks on that port, or run them on the normal
  dev origin (5173). Seen 2026-12-20 on 5178.
- The self-hosted backend can be slow on its first calls after an idle time. On 2026-12-16 the first
  `files_nodes_content.create_text_node` failed with `Function execution timed out (maximum duration:
  2s)` while the folder it created was already saved, and a 120-item `files/write-many` timed out
  in the sandbox after 30 s but wrote every item. Read the result back (`files/list`, the tree)
  before you retry, so a retry does not make a second copy.
- Do not `import("/@id/yjs")` in an app page to build a test update. It loads a second Yjs copy
  ("Yjs was already imported"), and the open editor then stops saving until a reload. Reload the tab
  before any edit you want to trust. Seen 2026-12-15.
- Check both ports and process command lines. Reuse a running server. Do not stop it or start a
  second copy on another port. When no server is running, use
  `vp env exec pnpm --dir packages/app run dev`. Follow `AGENTS.md` for the Convex dev target too.
- The relay and the browser being healthy proves nothing about the app. `browser list` answers from
  the Edge extension, not from the dev server.
- If startup fails, record the error and which browser checks remain open. Do not count unit
  tests as running-app evidence.

## A dev server on the usual port can serve a completely different checkout

**Run this check before your first assertion, not after your first surprise.** Two reviewers on
2026-08-22 read this entry only once the page had already contradicted the source. One lost a full pass
of browser evidence; the other reported a defect measured against a two-commit-old tree. The check
below costs one call. Make it the first thing a browser run does, and name the server you used when you
report evidence.

The pull toward the wrong port is structural, not carelessness: repo `CLAUDE.md` documents
`http://localhost:5173/` as _the_ dev address, so an agent told nothing else goes there by default. If
your task brief names a different port, the brief wins.

Observed 2026-08-22: `localhost:5173` was a healthy Vite dev server — react-refresh live, `/@vite/client` served, every route rendering — and it was rooted at **another copy of the repo**, at `experiment--t3-chat-+personal/+ai/council-production-room-2026-08-22/final-maintenance/packages/app/`. An agent verifying a frontend edit there saw its change missing from the DOM and had no reason to suspect the server rather than the edit.

- This is the frontend twin of the `convex dev` rule in `AGENTS.md`. That rule says a browser result about `convex/` code means nothing unless `convex dev` is pushing your tree. The same is true of `src/`: a dev server you did not start is not necessarily serving the checkout you are editing.
- Check it in one call. The path in `_jsxFileName` is the real Vite root:

```bash
curl -s 'http://localhost:5173/src/main.tsx' | grep -o '_jsxFileName = "[^"]*"'
```

- A second checkout is a normal thing to find on this machine — a release or maintenance copy under `+ai/` is a working pattern, not a mistake. Do not delete it, do not restart the server, and do not assume it is stale. Just prove which root you are looking at before trusting a browser result, and say which server you used when you report evidence.
- Combine this with the React Compiler probe above. `grep -c '_c('` tells you whether the compiler is live; `_jsxFileName` tells you whose files it compiled. A run can pass the first check and fail the second.
- To serve your own checkout next to the shared one, use port 4173: `vp env exec pnpm exec vite --port 4173 --strictPort` from its `packages/app`. The dev deployment's `ALLOWED_ORIGINS` lists only `http://localhost:5173` and `http://localhost:4173` (plus the hosted sites). On any other port the anonymous token call fails with `Failed to fetch` and the app never leaves the loading screen. Seen 2026-10-18, when the shared checkout's front end sent an argument the deployment did not know yet and `/files` crashed.

## The Playwriter CLI's default `--timeout` is 10 s, and it kills a runner mid-wait

Any runner that waits on a real product deadline needs `--timeout` sized above that deadline — the Council room's join timeout alone is 30 s, so a runner watching it needs `--timeout 180000` or more. The default kill looks like a hung script rather than a timeout, so the usual reaction is to rewrite a runner that was correct. Note this is the opposite of the guidance in `collab-yjs-comments-regression.md`, which caps the timeout at 5 s on purpose: there, a step that cannot finish in 5 s really is a broken script. Size the timeout to what the step legitimately waits for.

The failure prints `Code execution timed out` and nothing else, which reads as a hung page rather than as the CLI killing your script. Even a plain room script that navigates, fills the guest form, submits, and waits for the answer runs past 10 s, so `--timeout 90000` is the floor there, not an unusual precaution.

PowerShell has no heredoc, so a multi-line `-e` script is not viable on this machine. Write the runner to a file and pass `-f "<absolute path>"`.

Both `-e` failures reported on 2026-08-22 — a `//` comment "anywhere" breaking the run, and an
invocation that swallowed every `console.log` and reported `Code executed successfully (no output)` —
turned out to be one cause, measured on 2026-08-23: **`vp env exec` keeps only the first line of the
`-e` argument.** See the first-line bullet under Playwriter Availability for the four measurements. A
trailing `//` comment on a genuinely single-line `-e` is fine; a `//` on the first line of a
multi-line one is not. If a probe reports no output, suspect the invocation before you believe the
result.

## Vite Plus eats a `--flag` meant for the wrapped command

`vp env exec pnpx playwriter --help` prints **Vite Plus's** help, not Playwriter's: `vp` parses the flag as its own before it hands the rest over, and there is no error to notice. The same swallows any leading `--flag` you meant for the wrapped tool. Put `--` after `exec` so `vp` stops parsing:

```bash
vp env exec -- pnpx playwriter --help
```

A flag that comes after a subcommand (`vp env exec pnpx playwriter -s $session -e '…'`) is not affected, because `vp` stops at the first non-flag word. Only a flag in the leading position is taken. Verified 2026-08-22.

## The local Worker cannot answer the guest form until the request carries a client IP

`handle_guest_session` (`packages/council/src/routes-room.ts`) reads `CF-Connecting-IP` **before** it reads the body, and answers `400 Missing client address` when the header is absent. Cloudflare's edge sets that header in production; `wrangler dev` does not. So on the local Worker the guest form looks broken — submit answers 400 with a message about an address the form never asked for.

The workaround that keeps the production code path is a route handler that adds the header:

```js
await page.route("**/room/api/**", (route) =>
	route.continue({ headers: { ...route.request().headers(), "cf-connecting-ip": "198.51.100.61" } }),
);
```

Prefer this over the escape hatch, because it also lets you choose the rate-limit key. The guest bucket is **50 attempts per 10 minutes per IP** (`council_RATE_LIMITS.guest_join_ip` in `packages/council/src/db.ts:144`). That number has been raised before, so read the constant rather than trusting this line. A second run from the same address starts partly spent, so varying the last octet keeps runs apart. It does not buy a clean slate, though: `guest_join_code` (in `council_RATE_LIMITS`, also 50 per 10 minutes) is keyed on the hash of the code you present, so every run against the same meeting spends the same bucket whatever address it comes from. `COUNCIL_ALLOW_MISSING_CLIENT_IP=true` also exists and makes the Worker use the literal key `loopback`, but then every run shares one bucket and the header path is never exercised.

## A Vite preview can bind IPv6 only, so the `127.0.0.1` literal looks like a dead server

The Council plugin preview (`vite --port 5199 --strictPort`) answers `http://localhost:5199/` and `http://[::1]:5199/` with `200` but **refuses** `http://127.0.0.1:5199/` — curl exits `7` with no status. Vite binds the `localhost` host name, and on this machine that resolves to `::1` only, so the IPv4 literal reaches nothing. An agent that hardcodes `127.0.0.1` concludes the server is down and restarts a server the user is already using. Always probe the `localhost` name, and try `[::1]` before deciding a preview is dead. Verified 2026-08-22. Note that this is per server: the Council Worker's `wrangler dev` binds `127.0.0.1:8787` instead.

The app's own dev server does the same: `pnpm --dir packages/app run dev` answers `http://localhost:5173/` and `http://[::1]:5173/` and refuses `http://127.0.0.1:5173/`. One extra trap follows from it. When the shared tab is sitting on a `chrome-error://` page — which is where it lands after a crash, or after a `goto` to the IPv4 literal — the next `goto("http://localhost:5173/")` can fail with `net::ERR_ABORTED` even though the server is up. Load `http://[::1]:5173/` first and then the `localhost` URL; both then work. Verified 2026-09-16 after a machine crash.

## Reading accessible names: `page.accessibility` is missing, and a hand-rolled check invents gaps

`state.page.accessibility` does not exist through the relay (`TypeError: Cannot read properties of undefined (reading 'snapshot')` on playwriter 0.6.0), so the Playwright accessibility-tree API is not the way to screen a route here.

Do not replace it with your own `aria-label` / `aria-labelledby` / `title` / text walk either. That misses the two commonest ways a control gets its name — a `<label for=...>` and a wrapping `<label>` — so it reports named controls as nameless. A 2026-09-16 screen of the chat route flagged `.AiChatThreadsArchivedToggle-input` as unnamed; it is named "Show archived" by its `label[for]`.

Two things that do work:

- `await state.page.locator(sel).first().ariaSnapshot()` returns the real role and name, e.g. `- textbox "Send a message...":`.
- For a form control, `el.labels?.[0]?.textContent` inside `evaluate` settles the label question directly.

Keep a hand-rolled DOM sweep only as a way to pick candidates, and confirm every candidate with one of those two before reporting it.

## `ariaSnapshot({ mode: "ai" })` is accepted but ignored, and a snapshot covers the whole DOM, not the screen

Seen 2026-10-29 on playwriter 0.9.0. `locator.ariaSnapshot({ mode: "ai" })` throws no error, but it returns the same text as the default mode: no `[ref=…]` refs. For refs, use Playwriter's `snapshot()` (it adds a locator per line, and costs about 1.5 s instead of about 0.1 s).

Both snapshots include everything in the DOM, even text scrolled far out of view. On `chitchat-qa/home:/qa-long-scroll.md` the whole 50 KB document is in the ProseMirror DOM, so the snapshot is about 59,000 characters while the screen shows about 5,000. To measure only what is on screen, walk the text nodes and keep the parts inside the window and every scrolling ancestor. That file is one 49,000-character paragraph, so cut long text nodes to their visible characters too: binary-search the character offsets with a one-character `Range` and keep the characters whose rect is inside the box.

## Grep output can misrender comment lines

Grep/`rg` tool output can render a source line's leading `//` as `\ `. It looks like a stray backslash at line start — a syntax error the dev server would never accept. It is a rendering artifact, not file content: open the file at that line before diagnosing (observed 2026-08-03 on comment lines in `files_pending_updates.ts` and `file-editor-diff.tsx`; both files were clean on disk).

## Driving the public HTTP API (`/api/v1/…`) from a QA session

- Do **not** use `state.page.request` (Playwright's `APIRequestContext`). Through the Playwriter CDP relay it dies immediately with `Protocol error (Storage.getCookies): No tab found for method Storage.getCookies`, and the CLI prints a long hono stack that looks like a relay crash. Send the request from page context instead: `state.page.evaluate(async ({ origin, key, body }) => { const res = await fetch(...); return res.status + " " + await res.text(); }, {...})`. The Convex site origin allows `http://localhost:5173` through the app's CORS router, so this works for every `/api/v1/…` route. Verified 2026-08-15. `context.clearCookies(...)` can fail through the same route. For an owned QA cookie, use page-scoped CDP: `const cdp = await getCDPSession({ page }); await cdp.send("Network.deleteCookies", { name, url });`. Pass the exact cookie name and test origin; never clear the whole profile. Verified 2026-10-31.
- A Convex HTTP action that **throws** answers 500 without CORS headers, so a page-context `fetch` reports `TypeError: Failed to fetch` and you cannot see the status or the message. That is not a network problem and not a broken key. Read the real error with `vp env exec pnpm --dir packages/app exec convex logs --history 12` — it prints `Uncaught Error: …` with the source line. This is also the fastest break-on-purpose signal for a route: a working refusal answers a JSON status, an unhandled defect answers `Failed to fetch`.
- An API key is `pk_<32 hex>.<64 hex>` — **it contains a dot**. A capture regex like `/pk_[A-Za-z0-9_\-]+/` silently grabs only the key id, and every call then answers `401 Unauthenticated`, which reads like a scope or permission bug. Match `/pk_[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+/` and sanity-check the length (100). Keep the secret in `state`, pass it into `page.evaluate` as an argument, and print only its length — never the value, and mask `pk_[\w.\-]+` before printing any page text.
- The **Bash tool on this machine has no outbound network**: `curl` exits 43 and reports HTTP `000` for every host, which reads exactly like a dead server or a blocked route. Send the request from PowerShell instead, and use `-SkipHttpErrorCheck` so a 4xx comes back as a value rather than a throw: `$r = Invoke-WebRequest -UseBasicParsing -SkipHttpErrorCheck -Method POST -Uri "$origin/api/v1/auth/verify" -Headers @{ Authorization = "Bearer $key" }; $r.StatusCode; $r.Content`. Do not reach for `$_.Exception.Response.GetResponseStream()` on failure — PowerShell 7 hands back an `HttpResponseMessage`, which has no such method, and the recovery attempt fails with a second, unrelated error. Hit 2026-08-24. This depends on the agent's sandbox: on 2026-11-01 the `press-api` helper reached the API from the Claude Code Bash tool. Probe once before you switch shells.
- The reveal dialog after `Create API key` stays mounted with its `MyModalBackdrop`, which intercepts pointer events on the key list underneath, so the next click fails with `<div class="MyModalBackdrop"> … intercepts pointer events`. That backdrop is also the signal the secret is **still on screen**: if a capture regex missed it, re-read it from the open dialog instead of rotating the key.
- **An anonymous session cannot create an API key, and the refusal looks exactly like the stuck-submit-button hazard above.** The reserved QA Edge profile is not always signed in to Clerk — on 2026-09-01 it held an anonymous user (`Anonymous user <id>` in the account menu). `Create API key` then submits, the mutation answers `Unauthenticated`, and the dialog stays open with the word `Unauthenticated` in a `role="alert"` div at its end. There is no toast, the button is not disabled, and both submit paths (the `button[type=submit]` click and `Enter` in the name field) behave identically, so it reads as "the submit button does not work" and sends you into the line-99 fallbacks for nothing. Read the LAST ~300 characters of the dialog's `innerText` after any submit that seems to do nothing — the error is there. You may sign in or out in the QA Edge profile when a check needs another account. Clerk allows one session per profile, so signing in replaces the current session. A scratch browser also works. Check the account menu button text first if a run needs a signed-in identity.
- For calls from a terminal, use the `press-api` skill helper (`scripts/api.mjs`) instead of raw `Invoke-WebRequest`. In Windows PowerShell 5.1, pass the JSON body on stdin (`call <route> -`), because 5.1 strips the double quotes inside a native argument. A PowerShell pipe or `>` redirect also adds a UTF-8 BOM; the helper strips it, but your own Node script that reads such a file must strip the BOM character (U+FEFF) before `JSON.parse`. Seen 2026-10-21.
- **A 413 check with a real oversized body cannot use `fetch` or `node:https`.** The route answers `413 request_too_large` from `Content-Length` and closes the socket while the body is still uploading. `fetch` then throws `TypeError: terminated` and exits 9, and `https.request` never fires `response`. Write the request on a raw `tls.connect` socket (`ALPNProtocols: ["http/1.1"]`, `Connection: close`), ignore write errors, and read the status line and body from the data you got when the socket closes. Seen 2026-11-15 on `files/write-many` with an 8.1 MB body.
- **`files/delete` checks the whole folder for Read-only items before it starts a job.** A Read-only file at any depth refuses the folder with `errorCode: "read_only"` and `jobId: null`, so no job is saved. To see a refusal saved in a job (`jobs/get` and the same-`requestId` retry), delete one real file together with one missing path: the job saves the `not_found` refusal. Seen 2026-11-15.
- The public-API file doors cannot be driven from the browser at all in that state, since every `/api/v1/*` call needs a key. Reaching a backend route then means the Convex CLI (`convex run <module>:<function> '<json>'`, module path without an `internal.` prefix — `internal.public_api:can_write_file_node` fails with `Function name has too few parts`), which runs against the dev deployment and is not a browser check. Say which one you did.

## A `route` handler that just returns does not hold the request open

Playwright treats a `page.route` handler that ends without calling `route.fulfill`, `route.abort`, `route.continue`, or `route.fallback` as "not handled": the request falls through to the next handler, or to the real server. So a handler written to model "no answer ever arrives" quietly becomes "the real server answered", and the check passes for the wrong reason while proving nothing about the stalled state. To really hold a request open, never resolve the handler: `await page.route(url, async () => { await new Promise(() => {}); })`. Verified 2026-08-22 while modelling a stalled `POST /room/api/host/close`.

## R2 Upload Observability

- Browser R2 uploads can record both a `200` response and a `requestfailed` entry with `net::ERR_ABORTED` for the same signed `PUT`. Treat durable Convex state and generated file visibility as the source of truth when the `200` completed and conversion finalized.
- For generated PDF output QA, capture Cloudflare request metadata by filtering network entries whose origin contains `cloudflarestorage`; record method, origin, pathname, response status, and failure text without logging signed query strings.
- Conversion can finish quickly. To verify the pending generated output screen, poll for `<source>.pdf.md` every ~100ms immediately after upload and click it as soon as it appears. If content finalizes before the click, record that the pending state was too fast to observe and rely on backend tests for that state.

## Closed main sidebar must actually leave layout

If the main sidebar looks visible but its links are not clickable, inspect `.MainAppSidebar` and `.MySidebar-state-closed` together. A component-layer display rule can override the shared closed-state display: none, leaving visible inert links whose hit-test target is RootLayout instead of the link.

## Clicking the rich-text editor on a long document

`locator.click()` on `.ProseMirror.FileEditorRichText-editor-content` (the class sits on the `.ProseMirror` element itself, so a descendant selector finds nothing) can burn the whole CLI timeout on a long document: the element is thousands of pixels tall, and Playwright's scroll-into-view plus actionability check on it stalls. To focus the editor, `mouse.click(x, y)` on a visible point inside the document column instead (compute the point from `.FileNodeView-editor-area` and the agent panel rects). Verified 2026-08-02. Related: the chat thread's auto-scroll can revert `scrollIntoView()` on a message element right after it runs — set `thread.scrollTop` directly and re-read the rect before hovering.

## A click into the rich editor in a background tab can leave the caret at the document start

On 2026-10-31 a `click()` on a paragraph of `.FileEditorRichText-editor-content` in a background tab put the
caret at the start of the first heading, and `keyboard.press("End")` did not move it. So `Enter` and the typed
text landed above the heading. To place the caret, use the Tiptap editor that sits on the DOM node:
`document.querySelector(".FileEditorRichText-editor-content").editor.commands.focus("end")`. Then type with
`keyboard.type`. Read `editor.state.doc` and `editor.getMarkdown()` to check the result.

## Node's stack limit is not the Convex runtime's

A fixture sized to blow the JS stack in a unit test can parse fine in a deployed Convex function.
Measured 2026-08-18 with flow-style YAML frontmatter (`a: {b: {b: …`): Node throws
`RangeError: Maximum call stack size exceeded` at about 1000 nesting levels, and so does
convex-test, because it runs on Node. The real deployment read 1000 levels without complaining and
only threw somewhere before 5000. The upload published and recorded 1001 frontmatter fields, which looks like a passing check but
proves the opposite of what the run was meant to prove.

So when a browser check needs a deployed function to hit a recursion limit, escalate the depth
against the deployment and read the durable state, instead of reusing the depth that failed in the
test. Reading the stored data with `convex data` separated the two outcomes here; the
`convex logs` warning line named the exact code path.

## `create_text_node` takes a path relative to `parentId`, so a full path nests a copy of the folder

Hit 2026-09-06. `files_nodes_content.create_text_node({ membershipId, parentId: <folderId>, path: "/<folder>/target-b.md" })`
does not create `/<folder>/target-b.md`. It creates the missing folder chain under the parent and the
file lands at `/<folder>/<folder>/target-b.md`. Nothing fails, so a later bash `cp` onto the path you
meant creates a new file (`pending copy created … — review in Files`, Pending row `Added`) instead of a
replacement, and every readback on the id you hold answers for the nested file. Pass only the name
(`path: "/target-b.md"`) and read the created node's `path` back with
`files_tree:get_file_node_for_membership({ membershipId, fileNodeId })` before you build on it.

`files_nodes.rename_node` reads `path` the same way, relative to the node's parent. On 2026-09-30 a
rename of `/g4-media/shapes.png` with `path: "/g4-media/qa-hidden-shapes.png"` created the folder
`/g4-media/g4-media` and moved the image into it. Pass only the new name (`"/qa-hidden-shapes.png"`).

## A pending copy on a collaborative file cannot be accepted once the materializer has run

The accept checks the destination's asset against the one the copy was proposed on. The materializer
runs 30 s after the last document update and moves that asset, so an accept after that answers `The
file changed after this copy was proposed. Discard the copy and copy again.` — even though nobody
saved and the editor shows the same text. Measured 2026-09-06. For an unsaved-edit check: `cp`, type,
wait about 3 s, accept, all inside 30 s. For a saved-file check: let the editor go quiet for more than
30 s BEFORE the `cp`, then accept whenever.

## A Monaco editor inside a dialog must be a `MyModalMonacoEditor`

`MyModalPopover` is an Ariakit dialog with `modal` and `portal`, and it sets `contain: content`. Paint
containment cuts off anything past the dialog edge, so a plain Monaco editor there loses the far part of
its suggest list, hover, and right-click menu.

The app-wide `#app_monaco_hoisting_container` cannot hold them either. It is outside the dialog, so
Ariakit marks it inert while the dialog is open, and it paints below the dialog (proven live
2026-10-22).

`MyModalMonacoEditor` (`packages/app/src/components/my-modal-monaco-editor.tsx`) solves both. It puts an
empty `popover="manual"` box inside the dialog, shows it in the browser's top layer, and pins it to the
editor's top-left corner with CSS anchor positioning. Monaco's `overflowWidgetsDomNode` is an inner
`.monaco-editor` node in that box, with `fixedOverflowWidgets: false`. The top layer paints above the
dialog and ignores its containment, and the box is still inside the dialog, so its menus take clicks.
Do not turn on `fixedOverflowWidgets` there: Monaco then puts the right-click menu back inside the
editor. Do not turn off the dialog's containment per route either.

To check it, right-click near the editor's right edge, read the menu box from the
`.MyModalMonacoEditor-overflow .shadow-root-host` shadow root, and hit-test its far right point with
`document.elementFromPoint`. It must hit the `.shadow-root-host`, not `MyModalBackdrop`. With
`overflowWidgetsDomNode` removed, the same check hits `MyModalBackdrop` (proven 2026-10-22).

## chatgpt.com composer: the image-mode selectors in the skill are stale

Hit 2026-08-18 while driving the `chatgpt-image-generator` skill. Three of its documented signals no
longer exist, and the guard built on them blocks sends that would have worked:

- The plus-menu entries carry **no ARIA role at all**, so `getByRole('menuitemradio', { name: 'Create image' })`
  matches nothing. Use `page.locator("div.__menu-item").filter({ hasText: "Create image" }).first()`.
  There is no `[role=menu]` either — probe `[data-testid=composer-plus-btn]`'s `aria-expanded` to
  tell whether the menu opened.
- Image mode shows as **text inside the contenteditable**, at the very end, not as a composer chip
  button. Check `/Create image/.test(contenteditable.innerText)`. The skill's three confirmations
  (chip button, `Describe or edit an image` placeholder, aspect-ratio control) all read as absent
  while image mode is genuinely on.
- `fill()` wipes that inline chip. Fill the prompt **first**, then open the plus menu and pick
  `Create image`, which appends the chip at the end.
- There is no aspect-ratio control any more. Ask for the ratio in the prompt text; a 16:9 request
  came back as 1672x941.
- `snapshot()` first is expensive there: the conversation sidebar floods any button enumeration with
  dozens of `Pin <conversation>` entries. Scope probes to `document.querySelector("form")`.

## `download.saveAs()` fails in extension mode even under a Windows relay

Extends the download entry above. `saveAs` throws `ENOENT … copyfile 'C:\…\Temp\playwright-artifacts-…\<uuid>' -> <dest>`,
and writing into `os.tmpdir()` first does not help, because the missing file is the _source_
artifact, not the destination. The download itself does succeed and lands in `%USERPROFILE%\Downloads\<suggestedFilename>`
(verified byte-exact against `blob.size` twice, 2026-08-18). The reliable recipe is a page-context
Blob download followed by `Move-Item` from `~/Downloads`.

## Harness helpers follow `bindOpenTab`, not a hand-assigned `state.page`

A runner that picks its own tab with `state.page = context.pages().find(...)` drives Playwright
fine, but every `state.appPlaywriterHarness.*` helper still targets whatever tab was bound last.
`auditAccessibility` then fails with `page.waitForSelector: Timeout 15000ms exceeded` on a selector
that is plainly on screen — and it fails the same way on `.FilesSidebar`, so the message points at
the selector while the real cause is the binding. Hit 2026-08-18.

Worse: the timeout is the _loud_ version. Until harness 0.6.5, `install-harness.js` seeded its
pinned page from the global `page` when `state.page` did not exist yet, so installing the harness
before you opened your tab pinned whatever unrelated app the shared browser already had open.
Every helper then answered about that tab without failing — `auditAccessibility` returned a clean
report for another product and `latestLogs` returned `[]`, which reads as "no console errors on my
route". Hit 2026-08-20, where an
audit of the files route came back describing another repo's widgets. Hit again
2026-08-23: a session that never called `bindOpenTab` ran `auditAccessibility(...)` with its page
held only in its own `state`, and the report silently described a peer agent's dashboard-preview
tab on `localhost:5199` — a surface from this same repo, so nothing about the numbers looked wrong.

Harness 0.6.5 removes that `|| page` fallback, so a fresh install pins nothing and the helpers
resolve `state.page` at call time — the tab you opened yourself. Hit once more on 2026-09-03 on
0.6.4, where an `auditAccessibility` of a file-view route answered about the user's own Chitchat tab
on the Pages host. The install-order trap is gone; the two binding traps below are not.

The helpers also take no `page` option. `auditAccessibility({ selector, minTargetSize, frame })` is
the whole signature, so a call written as `auditAccessibility({ page: state.tab2, selector })` drops
the `page` silently and audits `state.page` instead. With two tabs open this reads exactly like the
binding trap above: the audit times out on a selector you can see in the other tab's screenshot. Hit
2026-09-04 driving a two-tab collaboration check. Point `state.page` at the tab you mean, or bind it.

Call `await state.appPlaywriterHarness.bindOpenTab({ urlIncludes: "/files" })` first; it sets
`state.page` too, so the hand assignment is not needed. The audit also tells you which tab it
answered about: its report carries a `url` field for exactly this, so reading that field before
believing the report is the check — the peer-tab and `about:blank` entries below rely on the same
field. When a helper times out on a selector you
can see in a screenshot, re-probe it against a selector that certainly exists (`.FilesSidebar`)
before editing the selector — a helper that fails on both is not a selector problem.

## An installed harness helper cannot print anything, so its own warnings never reach you

Every `playwriter -e` / `-f` call runs in a fresh sandbox with a fresh `console`. A function stored
on `state` in an earlier call keeps the `console` of the call that created it, and that one is dead:
the text goes nowhere and no error is raised. Proven 2026-09-03 by storing `state.f = () => {
console.log("x") }` in one call and invoking it in the next — no output. `globalThis.console` behaves
the same, because the sandbox does not re-point a shared global. Passing the live `console` in as an
argument is the only thing that works.

Two consequences:

- Every `console.log(JSON.stringify(result, null, 2))` inside `install-harness.js` is dead code after
  the install call. Print the value the helper **returns**; do not wait for the helper to print it.
- `getHarnessPage` has a guard that is supposed to say "state.page is not the bound tab; using the
  bound tab". It has never printed. That is why the pinned-tab trap above is silent, and why reading
  the `url` field on the returned report is the only check that actually works.

## `bindOpenTab` can bind you to another agent's tab

Several agents often drive the same origin at the same time in this repo. `urlIncludes` matches the
first tab whose URL contains the string, and it does not know which tab is yours. Binding on the
route alone therefore lands on whichever agent got there first. Hit 2026-08-23: a bind on
`"8787/room"` matched a peer fixer's room tab, and the audit that followed described that agent's
half-finished experiment.

This one does not announce itself. The bind succeeds, the helper answers, and the numbers look real
— they are simply about someone else's work. It is worse than binding to an unrelated app, because
an unrelated product looks obviously wrong while a peer's tab shows the same route you expected.

So bind on something that identifies **your** tab, not the route: a query parameter you chose
yourself (`urlIncludes: "m=probe"`), or the page object you opened. Read the `url` field that
`auditAccessibility` returns before you believe its report, and treat any finding taken from a tab
you did not open as an observation to confirm on a clean page — never as a defect. If it does turn
out to be real, route it to the agent that owns that surface instead of filing it yourself.

A subagent you start can do the same to you. On 2026-10-28 a delegated agent drove the parent's tab,
which moved to `/messages/search` in the middle of the parent's check. The parent's next calls then
timed out on selectors that had worked a moment before. When you hand browser QA to a subagent, tell
it to open its own tab, and read `state.page.url()` again after any unexpected timeout.

## `getLatestLogs({ page })` returns console errors from other tabs, not only yours

Passing `page` does not scope the buffer to that page. The browser is shared, so the lines you read
back can belong to any tab open in it — and this repo leaves a lot of them open. Hit 2026-08-22: a
freshly created Council room page had **all-200 responses**, proved with a `page.on("response")`
listener on that page, while the log buffer for the same call showed `401`, `502`, `503` and
`ERR_FAILED` lines. They came from roughly 45 leftover sessions still holding room tabs against
`127.0.0.1:8787`. Such a tab is not idle: one left inside a call polls meeting state every 10 s
(`startPolling` in `packages/council/room-client/src/lifecycle.ts`, stopped only by `teardownCall`
in the same file), so it keeps generating traffic
and failures by itself long after the run that opened it ended.

This reads exactly like a broken route mock, and it sent a reviewer hunting for a fixture bug that did
not exist. Before you believe any status you saw in the log buffer, confirm it on your own page:

```js
state.seen = [];
state.page.on("response", (r) => state.seen.push([r.status(), r.url()]));
```

The failure direction is the dangerous one — it invents problems rather than hiding them, so the cost
is a whole run spent debugging someone else's tab. The reverse case, a helper pinned to the wrong tab
answering `[]`, is the section above. Closing your own stale tabs at the end of a run is what keeps
this from growing.

## `path.resolve` in a runner resolves against the relay's repo, not yours

The relay process is shared across repositories, and whichever one started it owns its working
directory. A runner that builds a fixture path with `path.resolve(".agents/skills/...")` then points
at the _other_ repo — hit 2026-08-18 as
`ENOENT … '<other repo>\.agents\skills\…'` while
running from `t3-chat`. Write fixture paths as absolute literals. This is the same relay-ownership
root cause as the WSL entry above, in a form that survives a Windows-only relay, so `session list`
showing a clean Windows CWD does not rule it out.

## Turning a CSS declaration off in the live page only proves anything if the content still fits

Toggling `element.style.*` inside `page.evaluate` is the fastest way to find which declaration
actually fixes a layout, but the content you measure with decides the answer. Hit 2026-08-18 on the
file Properties dialog: the probe replaced the checkbox description with a long sentence so it would
wrap, then reported that removing `justify-content`, `flex: 1` and `width: 100%` all changed nothing.
That was true and useless — a text block wider than the row clamps to the row in every variant, so
free space on the line is zero and there is nothing left for the alignment properties to do.

Measure alignment with the content the user really sees, and only swap in longer text for the
wrapping question. Re-run with the short string and the same probe separated the three declarations
immediately: `width: 100%` was dead, `justify-content: start` was redundant, and `flex: 1` on the
text was the whole fix. Toggle one declaration at a time and include an all-off variant — if the
all-off variant does not reproduce the original bug, the probe is not measuring the bug.

## A half-scrolled item inside a scroll container is reported as a blocked hit target

`auditAccessibility` hit-tests an element at five points — its centre and its four inset corners.
When a scroll container has scrolled an item half out of view, those points land below the container,
and whatever is painted there — usually the next pinned control — is reported as the blocker. Hit
2026-08-20 in a 550px-tall window: the last main-nav plugin link came back "blocked by Theme", which
reads like a click-through bug.

The out-of-window skip does not save you here. These points are still inside the window; it is the
scroll container, not the viewport, that clipped the item, so a real element answers at each one.

Before reporting one, walk the element's ancestors and compare its rect with the nearest
`overflow-y: auto` ancestor's rect. When the item extends past the scroll area's bottom, it is clipped,
not covered, and the finding is noise. A real overlap has the blocker inside or above the same
container.

Harness 0.6.6 (2026-09-25) does this check for you. Hit testing respects overflow clipping, so at a
clipped point the control is missing from `document.elementsFromPoint(x, y)`. The audit now skips
those points. This removed six rich text toolbar buttons (`Underline` to `Table commands`) that
`.FileNodeViewToolbar` scrolls past its right edge on `/files`. Two things it still reports, on
purpose: a row scrolled up under a sticky header inside the same scroller (the row is still in the
point's stack), and any control with `pointer-events: none`, which is never in the stack. The same
version also skips the size and hit tests for a visually hidden control (`clip-path: inset(50%)` or
`clip: rect(0 0 0 0)`, the `sr-only` pattern), because its pointer target is a visible twin. It
still counts toward `unlabeled`. A temporary overlay over `Bold (Ctrl+B)` and `New folder` was still
reported as blocked at all five points, so real covers are not hidden.

## A rect read while the layout is still moving reports a blocked hit target that does not exist

`boundingBox()` and the audit's hit test both read the rect the page has right now. A sidebar that is
still animating, or an HMR update that has just landed, gives you a rect the element will not keep.
The audit then names a neighbour as the blocker and the finding looks real.

Hit 2026-09-04 on the files route while another agent's HMR was updating `file-editor-rich-text.tsx`:
the toolbar's `Open file snapshots` button read `x: 1515.9` and came back blocked at all five points
by the `Comments` tab. Once the layout settled the same button read `x: 1413.9`, nowhere near the tab,
and the audit was clean. A second run of the same audit named two different buttons instead, which is
the tell — a real overlap does not move between runs.

Run two cheap checks before reporting one. `click({ trial: true })` runs Playwright's own actionability
against the live layout, and a clipped screenshot of that corner shows what is actually painted. If
both say the control is reachable while the audit says blocked, the audit read a stale rect. Wait for
the layout to settle and audit again instead of editing app CSS.

## Playwriter's own toolbar covers the top-right header controls

Playwriter injects `<div data-playwriter-toolbar="1">` as a direct child of `<html>`, fixed at the
top right with `z-index: 2147483647`. It sits over the header buttons in that corner. On the files
route, `auditAccessibility` then lists "Search file contents" and "Notifications" in
`blockedHitTargets` with an unnamed `div` as the blocker, and a real `click()` on them fails with
"<div data-playwriter-toolbar="1"> intercepts pointer events". Hit 2026-08-21 at a 1432px viewport.

It is not always a small corner box. On 2026-09-24, at a 1150px emulated viewport, it was 408×34 at
x 371, over the file header breadcrumbs. A real `mouse.move` onto a crumb hit the toolbar, so the
crumb's tooltip never opened. Hide it for the run with the snippet below, and put it back after.

The blocker is the tool, not the app. Its `name` is empty and its parent is `html`, so any blocked
finding whose blocker is an unnamed element outside `body` is noise. To confirm, hide it, re-run the
audit, and put it back:

```js
await state.page.evaluate(() => {
	document.querySelector("[data-playwriter-toolbar]").style.display = "none";
});
const report = await state.appPlaywriterHarness.auditAccessibility({});
await state.page.evaluate(() => {
	document.querySelector("[data-playwriter-toolbar]").style.display = "";
});
```

The toolbar's own "Close Playwriter toolbar" button is not clickable through Playwright: it lives in
the same overlay, so `getByRole` waits forever. Hide it from the page instead.

## `auditAccessibility` returns `blockedHitTargets`, and a summary script reading another name reports "none"

The result keys are `unlabeled`, `blockedHitTargets`, `unreachableTargets` (since 0.6.8),
`smallTargets` and `negativeTabIndex`. A
wrapper that reads `audit.blocked` or `audit.blockedTargets` gets `undefined`, and a
`?? []` fallback next to it then prints an empty list. The run looks clean and nothing warns you,
because reading a key that does not exist is not an error in JavaScript. Hit 2026-08-19: a summary
runner reported "no blocked hit targets" for the file Properties dialog while the raw result held
one entry.

Return the raw audit object, or read the four names above exactly. Also expect two benign entries on
any dialog holding a Monaco editor: Monaco's `div.native-edit-context` appears in `smallTargets` and
in `blockedHitTargets`, covered by its own `div.view-line`.

Since `000a5781f` (2026-12-16) the hidden input of `MyCheckboxButton` and `MyRadioButton` fills the
whole button, so the audit no longer lists it as a 1px small target. To prove a check catches a
regression, set the input to `width: 1px; height: 1px` inline: the audit then lists it again. The
visible label text sits above the input, so `check()` or `click()` on the input waits with
`MyRadioButtonLabel ... intercepts pointer events`. Click the label instead, for example
`locator("label.MyRadioButton", { hasText: "Whole workspace" })`, then read `isChecked()` on the
input (seen 2026-12-16 in a plugin's My file permissions).

## Disabling a focused control mid-action throws keyboard focus to `<body>`

A control that disables itself while its own async work runs looks correct and tests green, but the
browser blurs a focused element the moment it becomes disabled, and nothing restores focus when it
is re-enabled. In a modal that is a focus-trap escape: the next Tab restarts from the top of the
document. Found 2026-08-19 on the write-policy control in the file Properties dialog, on the happy
path, not only on a refusal.

jsdom does not reproduce the blur, so a unit test asserting focus passes while the real app fails.
Catch it in the browser by recording the trail rather than sampling the end state — add `focusin` /
`focusout` listeners plus a `MutationObserver` on the control's `disabled` attribute, then read them
after the action:

```
focusout input.MyCheckboxButton-control
checkbox disabled=true  active=body   ← the write disables it
checkbox disabled=false active=body   ← re-enabled, focus never returns
```

The fix is the pattern the repo already uses for a blocked Save: keep the element focusable, report
the transient state with `aria-busy`, and let the click handler ignore the repeat press. Reserve the
real `disabled` property for static reasons that are already true before the control can be focused.

**Headless Chromium gets this timing wrong too, in the opposite direction, so it produces false
findings.** jsdom misses the blur entirely (above), but headless does something worse: it reports
the blur late. Measured 2026-08-22, disabling a focused button in headless left `document.activeElement`
on that button until the _second_ `requestAnimationFrame`, while the user's real Edge blurred it
**synchronously** (`["focus","leave-button"],["sync","BODY"]`). A reviewer used the headless result to
conclude that an `activeElement === document.body` guard was unreachable and the comment beside it
was factually wrong — a P2 report that was about to be filed against correct code. The headless
result was an artifact of an unfocused window.

So: never write down a finding about focus loss, `activeElement === body` guards, or
`:focus-visible` from a headless measurement. Confirm it in the attached browser first. Headless is
fine for finding the flow; it is not evidence about focus.

**This warning was not enough, and it is worth knowing why.** On 2026-08-23, one day after the entry
above was written, a reviewer measured this in headless anyway, filed the same P2 against the same
kind of guard, and the fix shipped — with the false claim copied into a comment in
`room/client.ts` and into a test comment. Re-measured in attached Edge on the live Worker
(`council-room-r22`, `document.hasFocus()` true), the trail is
`sync: BODY, focusoutFired=true` — synchronous, exactly as this entry says.

The reason it survived review is the part to remember: **the unit test agreed with headless.**
happy-dom does not blur on disable either, so after the control disables, the test still reports the
button, the body-only guard finds nothing, and adding a `disabled` check makes the test pass. Red
before the fix, green after — the whole ritual ran perfectly. Two checks confirmed each other and
both were wrong in the same direction, because both model the same missing browser behaviour.

A green test proves the code matches the model the test encodes. It never proves the model matches
the browser. When the subject is focus, the model is happy-dom or headless, and neither is a
browser. Breaking the fix on purpose does not rescue you here — it only shows the test notices the
change, not that the scenario exists. **Measure focus in the attached browser first, then write the
test to match what you measured**, and say in the comment which browser produced the number.

## A page that patches `window.fetch` answers your own network probe

The Council plugin preview replaces `window.fetch` with a mock router. A
`page.evaluate(() => fetch("/some/path"))` probe meant to ask "is the dev server up?" is then answered
by the page's own stub, not by the network. Found 2026-08-22: a probe came back `404` from the plugin's
mock while the server was serving normally.

Any page under test may do this. Do not ask the page whether a server is reachable. Ask from outside
the page — `page.request.get(url)` uses Playwright's own network stack and ignores the page's patched
`fetch` — or check the server from the shell.

## `featurePolicy.allowsFeature` must be read from inside the frame you are asking about

Reading `document.featurePolicy.allowsFeature("clipboard-write", childOrigin)` from the **parent** page
returns the parent's own policy for that origin, not the `allow` delegation the parent gave that
`<iframe>`. It answered `false` both with and without `allow="clipboard-write"` on the frame, which
looks like proof the grant does not work.

Read it from inside the child instead. There the answer is exact, and
`document.featurePolicy.getAllowlistForFeature("clipboard-write")` shows the delegated origin:

| frame                          | `allowsFeature` inside the child | allowlist                   |
| ------------------------------ | -------------------------------- | --------------------------- |
| with `allow="clipboard-write"` | `true`                           | `["http://localhost:5199"]` |
| without `allow`                | `false`                          | `[]`                        |

You do not need the real host app to test this. `http://localhost:<port>` and `http://[::1]:<port>` are
the same server on two different origins, so any local page can embed another cross-origin with the
host's exact `sandbox` list. Verified 2026-08-22 against the plugin frame's
`sandbox="allow-scripts allow-same-origin allow-forms"`.

## `navigator.clipboard.writeText` from `page.evaluate` always fails, but a real click works

`page.evaluate(() => navigator.clipboard.writeText("x"))` rejects with `NotAllowedError` whether or not
the frame holds `clipboard-write`, because an evaluate call carries no transient user activation. A
Playwright `locator.click()` on a button whose handler calls `writeText` does grant activation, and
then the permissions policy is what decides.

So a bare evaluate cannot distinguish "the policy denies this" from "there was no gesture", and the
blanket advice to avoid `navigator.clipboard.writeText` in a QA session is wrong for the click case.
Drive the app's own button and read the status the app renders. Verified 2026-08-22 on the Council
plugin's Copy control.

Reading the clipboard back is a separate problem. `navigator.clipboard.readText()` returns an empty
string in this extension-driven session even right after a real click whose handler wrote to it, and
even with `context.grantPermissions(["clipboard-read", "clipboard-write"])`. So an empty read proves
nothing about the app. When the app renders no status of its own, wrap `writeText` before the click
and assert on what the handler passed it:

```js
await state.page.evaluate(() => {
	window.__clipSpy = [];
	const orig = navigator.clipboard.writeText.bind(navigator.clipboard);
	navigator.clipboard.writeText = (t) => (window.__clipSpy.push(t), orig(t));
});
```

The wrapper still calls through, so the real permission behaviour is unchanged and a rejection still
shows up. Verified 2026-09-04 on the non-collaborative editors' `Copy text` toast action.

The empty read is not deterministic. In a second extension-mode session the same day, on the
top-level `localhost:5173` page, `navigator.clipboard.readText()` from a plain `page.evaluate`
returned the copied text every time (5/5), with and without a focus click first, on a backgrounded
tab — and a plain-evaluate `writeText` succeeded there too. The `NotAllowedError` above was measured
inside the Council plugin frame, not on the top-level page. Do not read that as a permissions-policy
difference: the host gives every plugin frame `allow="clipboard-write"` (`plugins-ui-frame.tsx`), so
the policy grants the feature in both places. Why the top-level evaluate wrote and the in-frame one
did not was not established here. Two rules follow: treat an empty read as inconclusive rather than
as proof of anything, and when it does answer, expect CRLF line endings (`\r\n`) in place of the
`\n` the app wrote, so compare with `includes`, not equality.
The `writeText` spy stays the assertion that works in both cases.

## `auditAccessibility` on `about:blank` looks exactly like a clean audit

`install-harness.js` builds the object its installer returns (the one carrying `auditAccessibility`)
with the `page: … || state.page || page` fallback chain evaluated **once, at install time**. A page
you create afterwards with `context.newPage()` is never picked up, so the helpers keep pointing at
whatever page existed when you installed them.

The failure is silent and reads as a pass:

```
{ url: "about:blank", controlCount: 0, unlabeled: [], blockedHitTargets: [], smallTargets: [] }
```

Empty finding lists with a zero control count is not a clean surface, it is the wrong page. Always read
`url` and `controlCount` before believing an audit, and sanity-check the count against the number of
controls you can see. Install the harness after the page you mean to drive exists, or re-install once it
does. The real fix at the source is to make that field a getter, or read `state.page` at call time.
Found 2026-08-22; it cost one silently-wrong audit.

## `locator("#id[hidden]").waitFor()` can never resolve

`waitFor` defaults to `state: "visible"`, so waiting on a selector that matches only while the element
is hidden burns the whole timeout and then throws, logging lines like
`N x locator resolved to hidden <div hidden …>` on the way.

Wait on the property instead:

```js
await page.waitForFunction(() => document.getElementById("host-confirm").hidden === true);
```

Or pass `waitFor({ state: "hidden" })` on a selector that matches the element in both states.

## A screenshot's pixels are not CSS pixels, so geometry read off the image is scaled

A saved screenshot can come back at a different scale than the viewport you set. If you then measure
something in an image editor, or compute a ratio from the image's width, every number is off by that
scale and the error is invisible: the picture looks right, and the arithmetic is self-consistent.

Ask the page what its own width is and compare:

```js
const cssWidth = await page.evaluate(() => window.innerWidth);
// Divide the image's pixel width by this to learn the real scale before trusting any measurement.
```

Prefer measuring in the page with `getBoundingClientRect()` and `elementFromPoint`, and keep the
screenshot as the thing a person looks at rather than the thing you measure. A blocked-control list
read from the live DOM cannot drift out of scale; a pixel counted on an image can.

## A backgrounded tab can screenshot stale or blank, so bring it to front first

A tab that is not the frontmost one may not composite new frames. `Page.captureScreenshot` against it
can return the last painted frame or an empty one, so a shot taken right after a viewport change or a
state change shows the state _before_ it — which reads as "the fix did nothing".

Call `bringToFront()` on the page before capturing, and re-check that the content you expect is in the
DOM at capture time rather than trusting the image alone. This matters most in a sweep across several
viewports, where every shot after the first is taken on a page nothing has touched in the foreground.

**Fronting the tab is not always enough on the extension transport.** Measured 2026-08-22:
`Page.captureScreenshot` / `page.screenshot` through the extension bridge timed out on a fronted tab
(`Extension request timeout after 30000ms: forwardCDPCommand`), and on the attempts that did return,
the sampled pixels were internally inconsistent with the element box measured in the same page.

Screenshots on that transport are still flaky on a fronted tab (seen again 2026-10-10). Give the
screenshot call alone a longer timeout of about 15 s, because the capture itself is the slow step.
Retry once. Never delete an older good screenshot to make room for a retry that may fail.

So do not try to prove a colour claim with a screenshot on that transport. Read `getComputedStyle`
values out of the page and do the compositing arithmetic yourself — that is reproducible and a
reviewer can check it. Keep screenshots for the things a person looks at. Two arithmetic traps when
you do: the sRGB divisor is **1.055, not 2.055**, and a contrast ratio must be computed against the
**composited** background, not against the translucent layer's own colour. A reviewer this round
reported a wrong ratio by compositing text over an already-composited background; redoing it
correctly reproduced the source comment exactly.

Group `opacity` is a third trap, and this one turns a failure into a pass. When a rule fades a whole
control — `.button[aria-busy="true"] { opacity: 0.55 }` — the browser paints that element into one
layer and then composites the finished layer over the backdrop. The label never lands on top of the
faded fill. Fill and glyph each composite over the **same** backdrop at the **same** alpha, so both
slide toward the backdrop together and the contrast between them collapses. Compositing the glyph over
the already-faded fill is the intuitive model and it is wrong: on the Council room's join button it
answered 4.10:1 where the painted pixels give 3.19:1, so a WCAG 1.4.3 failure scored as a pass.
Measured 2026-08-23.

Calibrate the probe in both directions before you trust any number it prints. Send it a known-good
sample (the resting control, no opacity) and a known-bad one (the same two colours at the group alpha).
If the known-bad sample does not come back below the threshold, the arithmetic is wrong and the page is
fine — which is the opposite of what the report would have said.

## Proving an overlay blocks a control needs a hit test, not a screenshot

An overlay that visually covers a button is a picture; whether a person can still press the button is
a hit test. `document.elementFromPoint` answers the second question, because it is the same test the
browser runs for a real press.

**Sample five points per control, never the centre alone**, and read `blockedPoints`. A control can
have its centre clear and its edge covered, and then a press aimed at the covered edge lands on the
overlay. Proven on a fixture at 512x384 on 2026-08-23: a button whose top 20px sat under an overlay
answered with its own id at the centre, so a centre-only probe called it reachable, while a real
`mouse.click` on that top strip was received by the overlay. Note what this case is not: Playwright's
own `locator.click()` aims at the centre, so it **resolved** on that button — only a fully covered
control gets the `… subtree intercepts pointer events` refusal. A partly covered control passes every
click you make through Playwright and still has a dead strip for a person.

Also **skip a sample that falls outside the window; never count it as clear.** `elementFromPoint`
answers `null` there, and reading that `null` as "nothing is covering it" reports a control that is
scrolled or clipped out of view as reachable. The zoom viewports below are exactly the sizes where a
stage scrolls its lower rows away, so this used to hide the case at the helper's own defaults.

A sample that has scrolled out of a **clipping container** fails the other way, and reports blocked.
`elementFromPoint` answers with whatever paints at that screen position, so a control scrolled above its
own `overflow-y: auto` container answers with an ancestor — and the audit then names that ancestor as
the blocker. A reviewer this round reported two `button.participant-pin` blocked at all five points by
`#room-header`, which is `position: static` with `z-index: auto` and cannot cover anything. Compare the
control's `rect.top` with the scroll container's `top` before believing a blocker: above it means
clipped, not covered. Scroll the control into view and re-check. Measured 2026-08-23 on
`council-room-r22`.

`scripts/overlay-blocking-helpers.js` installs `state.qa.overlay` with `blocked()`, `sweep()` and a
`ZOOM_VIEWPORTS` list, and it applies both rules above — same sampler as `auditAccessibility` in
`install-harness.js`, which was corrected the same way. It returns `blocked` (any point covered),
`outOfView` (no point could be sampled — a scroll finding, not a pass), and per control `sampled`
plus `blockedPoints`, so a fully covered control reads differently from a partly covered one and a
zero-blocked result can be trusted. Two more things it handles that a hand-written probe usually gets
wrong: it reports a missing selector as an error instead of as "nothing blocked" — those have the
same shape otherwise — and it treats a hit on any DESCENDANT of the overlay as blocked, because
`elementFromPoint` answers with the deepest node, so an overlay with inner markup never matches its
own id.

The narrow viewports in that list are not phones. They are ordinary desktop displays at 200% and 250%
browser zoom, which WCAG 1.4.4 requires to keep working, and they land in media blocks authors wrote
for phones and never tested at zoom. 512x384 is a 1024x768 display at 200%.

## Your page can be closed by another agent sharing the same Edge browser

Several agents drive the same Edge install at once in this repo, and a page one of them closes is
gone for everyone. The symptom names your own state key, so it reads as your bug: `The current page
in state.dashPage was closed`. It happened twice in one session on 2026-08-22.

Do not assume your own script closed it, and do not start hunting for the call that did. Recover
with `context.newPage()` and re-run whatever boot runner set your state up, then carry on.

This is the same shared blast radius as the Worker entry above: check whether another agent is
working before you treat a disappearance as evidence about the app.

## `auditAccessibility` cannot see a focus-trap leak, so a clean audit on a dialog proves nothing about it

Measured 2026-08-22 on the Council room: `auditAccessibility` came back clean on `#view-call` with
eight controls and clean again on the open `#host-confirm` dialog — no unlabeled controls, no blocked
hit targets, no small targets, no negative tabindex. The dialog was leaking keyboard focus onto a
button behind it the whole time, and pressing Enter there took a destructive action the dialog was
asking about.

The audit reports labelling, target size and hit-blocking. A focus trap is none of those — it is
focus ORDER, and nothing in the audit walks it. `aria-modal="true"` is likewise a promise in markup,
not a behaviour the audit verifies.

So when a dialog is in scope, walk it explicitly: click a non-button inside the dialog (the backdrop,
the heading, its own text) so focus lands on `<body>`, then press Tab and Shift+Tab and assert the
active element is still inside the dialog. A trap written as `activeElement === firstButton ||
activeElement === lastButton` passes every audit and fails this walk.

Also note a clean pointer result says nothing here: `elementFromPoint` correctly reported the overlay
at every control centre, so the mouse was properly sealed. The overlay sealing the pointer is exactly
what makes a keyboard leak survive review — the dialog looks sealed.

Two non-findings to expect when walking a MyModal (Ariakit) dialog in this app (verified 2026-08-25 on
the plugin update-consent dialog): the CDP `Accessibility.queryAXTree` node reports `modal: false`
because Ariakit sets no `aria-modal` — it confines by stamping `inert` on everything outside instead
(the `RootLayout` div, the hoisting containers, and every other mounted-closed modal all carry `inert`
while the dialog is open), which removes background content from both keyboard and AT, so the missing
attribute is not a gap. And the Tab walk's only out-of-dialog stops are Playwriter's own injected
toolbar plus one transient `BODY` stop before the cycle returns to the first dialog control — see the
toolbar entry under Playwriter Availability.

## An injected stylesheet outlives the runner that injected it

`page.addStyleTag` stays on the page for every later probe in the same session. So a runner that
verifies a CSS fix by injecting it leaves that fix live, and the next runner measures the **fixed**
layout while believing it is reading shipped CSS.

Observed 2026-08-22: a reviewer proved a header-overlap defect at 683x384, injected a candidate fix to
check it, and then re-measured the same viewport in a fresh `-f` runner. It came back clean. The defect
was real and already proven; the second measurement was reading the injected rule.

- A new `-f` runner does not start from a clean page. Only a navigation or a reload clears injected
  nodes.
- Before re-measuring shipped CSS after any injection, remove the injected nodes and **assert they are
  gone** — count `document.querySelectorAll("style")` and compare against what the page ships, or
  reload and re-establish state.
- This is worse than an ordinary flake, because it fails in the direction of "no problem here". A
  defect you have already measured turning clean is the signature; treat it as evidence of your own
  injection, not of a fix landing somewhere else.

## `document.body.focus()` does not reset Chromium's sequential focus starting point

A focus-order walk that begins with `document.body.focus()` skips its first stop, so the reported tab
order is wrong from the very first entry — and it looks like a real finding about the page.

`<body>` is not focusable by default, so the call is a no-op and the sequential focus navigation
starting point stays wherever it was. Click a non-focusable element at the top of the document instead
(`#meeting-title` in the room, `.council-header h1` on the dashboard), then start pressing Tab.

Verified 2026-08-22 while walking both Council surfaces in real Edge.

## A wrong `vp.exe` path makes every mutation read as KILLED, so the package looks perfectly tested

`vp.exe` is at `%USERPROFILE%/.vite-plus/bin/vp.exe`. It is **not** under `WindowsApps`. A mutation
runner that spawns the wrong path gets `ENOENT`, `execFileSync` throws on every single mutation, and the
harness scores each throw as "the suite failed, so the mutation was killed".

Observed 2026-08-22: a reviewer's first campaign reported **116 killed, 0 survived** across
`packages/council/src`. That is not a suspicious number — it reads as a very well-tested
package, which is exactly why nobody questions it. The corrected run gave 88 killed, **57 survived**.

- Run two controls before believing any campaign result, and state both outcomes in the report:
  a **negative control** (a comment-only mutation that must SURVIVE) and a **positive control** (a real
  change that must KILL a test you can name).
- If the negative control reports "killed", your runner is broken, not the package.
- Like the injected-stylesheet hazard above, this fails in the direction of good news. A campaign that
  finds nothing is the one to distrust first.

## In Chrome, `CSSStyleRule.cssRules` is a truthy empty list, so a selector sweep reports zero selectors

Chrome supports nested CSS, so **every** `CSSStyleRule` carries a `cssRules` property. On a plain rule
it is an empty `CSSRuleList` — and an empty `CSSRuleList` is truthy.

So the natural recursion skips every plain style rule:

```js
// wrong: takes the branch for every rule, so no selectorText is ever read
if (rule.cssRules) { walk(rule.cssRules); continue; }
```

The sweep then reports `totalSelectors: 0` while `document.styleSheets` is plainly readable, which looks
like a permissions or cross-origin problem rather than a logic bug.

Read `rule.selectorText` first, and recurse only on `rule.cssRules.length > 0`.

Verified 2026-08-22 while matching all 113 room CSS selectors against a live DOM.

## `--reporter=basic` no longer exists in vitest 4, and the failure reads like a broken config

Vitest 4 removed the `basic` reporter. Passing it does not print "unknown reporter". Vitest treats any
name it does not know as a module to import, fails to resolve it, and dies before a single test runs:

```
⎯⎯⎯ Startup Error ⎯⎯⎯
Error: Failed to load custom Reporter from basic
    at loadCustomReporterModule (.../vitest/dist/chunks/cli-api.*.js)
  [cause]: Error: Failed to load url basic (resolved id: basic). Does the file exist?
```

The stack is all `vite`/`vitest` internals, so it reads as a broken vitest config or a bad install, and
you can lose a run chasing that instead of the flag. Reproduced 2026-08-23 on vitest 4.1.10 with
`vp env exec pnpm --dir packages/council run test --reporter=basic` (exit 1, zero tests run).

The reason anyone reaches for it is per-file test counts, and **the default reporter does not print
them** — it lists only the files that failed, then one summary line. To get counts per file, write a
JSON report and read it:

```sh
vp env exec pnpm --dir packages/council run test --reporter=json --outputFile="$SP/base.json"
```

Then sum `assertionResults.length` per entry in `testResults`. A ready script is
`per-file.mjs` under `experiment--t3-chat-+personal/+ai/fixer-bk-2026-08-23/`. It printed 22 files / 537 tests for
`packages/council` when it was written; the same suite is 26 files / 648 tests as of 2026-08-31, so
read the current summary line rather than these numbers, and check that the two agree — a JSON
report written by a crashed run still parses.

## A dependency update can reload a running Vitest browser test

After a lockfile change, Vite can find another dependency while a browser test is loading. The log
says `optimized dependencies changed. reloading`, followed by `Vite unexpectedly reloaded a test`.
A test file may then fail to import and report zero tests, even while the other suites pass.

Check that sequence before treating the import error as an app failure. Let optimization finish,
then rerun that exact file with `--project browser` and a path relative to `packages/app`. Read its
test count. Report the failed full run and the separate rerun; do not call the full run a pass.
Only change `optimizeDeps.include` if the reload keeps recurring. Verified 2026-09-10 with
`react-dom/server`: the affected file passed both tests on its next run.

## Vitest browser tests hang when the checkout path contains `+`

Verified 2026-09-08 with Vitest 4.1.10 and Vite 8.1.5. The browser runner puts the raw test path
into the `iframeId` query parameter. The test frame reads it with `URL.searchParams`, which changes
`+` to a space. Its ready message then has the wrong ID, so the runner waits without starting tests.
This affects checkout paths such as `+personal/+ai`. The last normal log can say "bundling
dependencies" even though bundling finished. A fresh cache does not fix the ID mismatch.

Run **one browser test file per process** with `--no-isolate`. This uses a fixed frame ID. Separate
processes keep the files isolated from each other:

```powershell
vp env exec pnpm --dir packages/app run test:once --project browser src/lib/my-focus.browser.test.ts --no-isolate
vp env exec pnpm --dir packages/app run test:once --project browser src/hooks/ai-chat-controller.browser.test.tsx --no-isolate
```

Do not apply `--no-isolate` to the whole browser project. Keep the normal isolation setting in
unaffected checkout paths. Supply the test environment values too: the chat suite needs both
`VITE_CONVEX_URL` and `VITE_CONVEX_HTTP_URL` even though it mocks network calls. Do not change app
source or patch the installed Vitest package for this workaround.

## A script `focus()` never matches `:focus-visible`, so every ring probe reads `none`

`:focus-visible` follows the last input modality. When a probe focuses an element from
`page.evaluate` and no real key has been pressed in that tab, Chromium does not mark it focus-visible,
and a rule written as `:focus-visible { outline: ... }` never applies. The probe then reports
`outline-style: none` and a default `outline-color`, which looks exactly like "this element is missing
from the focus rule".

This fails in the direction of a finding, so it invents accessibility bugs rather than hiding them.
Measured 2026-08-23 in the attached Edge on the Council room, on a `<p>` in the room header that was
given `tabindex="-1"` at runtime so it could take focus at all:

| how focus was given                                   | `matches(":focus-visible")` | computed outline               |
| ----------------------------------------------------- | --------------------------- | ------------------------------ |
| `el.focus()` from `page.evaluate`, no prior key press | `false`                     | `none 3px rgb(244, 245, 247)`  |
| real `Tab` presses first, then the same `el.focus()`  | `true`                      | `solid 3px rgb(142, 171, 255)` |

Same element, same page, opposite conclusions. So: **reach the control with real
`page.keyboard.press("Tab")` before reading any ring**, and calibrate on a control you know is styled —
if a real button under real keyboard focus reads `none`, the probe is measuring the browser, not the
page. Note this is the reverse of the headless trap above: there the browser was wrong, here the probe
was.

## The relay refuses `file:///` navigation, so a local-fixture page needs `page.route` instead

`page.goto("file:///C:/...")` (and `setContent` pointed at local resources) fails through the relay:
the browser process never gets a usable `file://` origin, and the error reads like a bad path even when
the file exists. Observed 2026-08-23 while trying to serve a scratch HTML fixture to the attached Edge.

Do not fight it and do not start a throwaway web server for one fixture. Intercept a normal `http://`
URL and answer it with the fixture body from the runner:

```js
await state.page.route("http://qa-fixture.localhost/**", (route) =>
	route.fulfill({ contentType: "text/html", body: state.fixtureHtml }),
);
await state.page.goto("http://qa-fixture.localhost/");
```

Read the fixture file on the CLI side (`-f` runner embedding the string, or assign it to `state` in a
separate call) — the sandbox `fs` cannot reliably read repo paths, and the relay may not even run on
the Windows side (see the relay-topology entry above). A `page.route` fixture also keeps the page on a
real secure-ish origin, so cookies and `fetch` behave like a normal tab, which `file://` never does.

## Moving the pointer out of a plugin iframe leaves its `:hover` stuck on

The plugin UI runs in an out-of-process iframe. When `page.mouse.move(...)` takes the pointer to a
host coordinate outside that iframe's box, the iframe never receives the matching leave event, so the
last row the pointer touched keeps matching `:hover`. Every screenshot taken afterwards shows that
row's hover affordance — in Chitchat, a channel row that answers a click by covering its own name with
Rename and Archive. It looks exactly like a CSS bug in the app. Measured 2026-08-24: with the pointer
parked at host `y = 40` and the frame starting at `y = 48`, the row reported `opacity: 1`; with the
pointer parked inside the frame the same row reported `opacity: 0`.

Park the pointer **inside** the frame, on a strip that has no hover affordance of its own — the
channel header works, an empty area of the message log does not, because message rows reveal their own
actions and the cursor is painted into the screenshot.

```js
const box = await state.page.locator(".PluginsUiFrame").boundingBox();
await state.page.mouse.move(box.x + box.width - 60, box.y + 18); // channel header strip
await state.page.waitForTimeout(600);
```

Before believing any hover-looking finding, read the state instead of the picture:

```js
row.matches(":hover"); // stale-hover tells you here, the screenshot never will
```

## Windows backslash paths inside `-e` JavaScript are eaten before Node sees them

`-e 'await ...setInputFiles(["C:\Users\<user>\AppData\..."])'` arrives at the executor as
`C:Users<user>AppData...`: the shell collapses `\` to `\`, and JavaScript then reads `\U` as `U`, and a
folder name that starts with `r`, `n` or `t` becomes a control character. The path is no longer absolute, so the relay resolves it against its own
CWD and the error reads `ENOENT ... 'C:\...\t3-chat\Users<user>AppData...'`, which looks like a missing
file rather than a mangled string. Observed 2026-08-24.

Use forward slashes in every path you pass through `-e`. Node and Playwright accept them on Windows:

```js
setInputFiles(["C:/Users/<user>/AppData/Local/Temp/cc-verify/A-reference-mockup.png"]);
```

A `-f` runner written with a quoted heredoc (`<<'EOF'`) keeps `\` intact and is safe either way, but
forward slashes work there too and remove the question.

## `page.screenshot({ path })` writes anywhere, but the sandbox `fs` that reads it back does not

The two filesystems in a runner are not the same one. Playwright's own output APIs run in the relay
process with normal file access, so `page.screenshot({ path })` happily writes to the personal `+ai`
folder. `require("node:fs")` inside the same runner is the **scoped** sandbox, allowed only in the
session's CWD, `C:\tmp`, and `%TEMP%`. Reading a screenshot back to log its size therefore throws
`EPERM: operation not permitted, access outside allowed directories` — after the file was already
written. The runner aborts on that line, so every later step is skipped and the whole run reads as a
failed screenshot when the screenshot is sitting on disk. Observed 2026-08-24.

The allowed CWD is the session's: the folder where `session new` ran, which `playwriter session list`
prints per session. The sandbox-write bullets near the top of this file give the fixes. A write that
fails this way can come after the runner's page action already ran, so check the app state before you
run the runner again. Observed 2026-09-30 with Playwriter 0.7.0: a link turned on, then saving its URL
failed.

So: write screenshots straight to their final path, and check the size from the shell instead of
`statSync`. When a runner genuinely needs to read bytes back, stage the file under `%TEMP%` first.

## Park the pointer INSIDE the plugin frame before a screenshot, never outside it

This is the screenshot-side consequence of the stale-hover entry above. Moving the pointer out of the
frame to keep it out of the picture leaves the last `:hover` latched, so the shot shows a revealed
hover cluster on whatever row the pointer last crossed — and the run reports a clean state, because
the DOM agrees with the paint. Park on dead space inside the frame instead (the empty sidebar below
the channel list works), then assert it:

```js
await state.page.mouse.move(box.x + 60, box.y + box.height - 60, { steps: 6 });
// 0, or the shot has a hover state in it
[...document.querySelectorAll(".channel-item")].filter((r) => r.matches(":hover")).length;
```

The pointer is captured in the image, so pick a corner where an arrow costs nothing. Note that a
mouse-driven `click()` also leaves the pointer where it landed: blurring focus is not enough on its
own, the pointer has to be moved as well.

## A CSS bug can exist only in the production build, because layer order differs from dev

`pnpm run dev` serves CSS as `<style>` tags that Vite injects in module-graph order. `vite build`
splits CSS per chunk and links one file per chunk. A cascade layer's position is fixed by the **first**
declaration the browser sees, and a later `@layer a, b, c;` statement cannot reorder layers that
already exist. So the two modes can establish two different orders from the same source, and only the
production one is broken.

That is what happened on 2026-08-24. `src/app.css` declares the order, its chunk was linked **last**,
and the browser ended up with `common_components, components, properties, external, theme, normalize,
base, utilities, top_layer`. Tailwind preflight sits in `@layer base` and resets `padding`, `margin`
and `border` on every element, so it won against both component layers. The whole app lost its
padding, its buttons and its tabs. The `app-css-layer-order` plugin in `vite.config.ts` now copies the statement app.css
declares onto the top of every stylesheet, in dev and in the build, so whichever one loads first
establishes the right order and the rest are no-ops. app.css stays the only place a person edits it.

Two rules follow. First, **QA visual changes against `vite build` + `vite preview`, not only the dev
server** — a dev-only check cannot see this class of bug at all. Second, when a page looks unstyled or
flatly spaced, read the order the browser actually built before suspecting the components:

```js
const order = [];
const walk = (rules) => {
	for (const rule of rules) {
		const kind = rule.constructor?.name ?? "";
		if (kind === "CSSLayerStatementRule") {
			for (const n of rule.nameList) if (!order.includes(n)) order.push(n);
		} else if (kind === "CSSLayerBlockRule") {
			if (rule.name && !order.includes(rule.name)) order.push(rule.name);
			walk(rule.cssRules);
		} else if (kind === "CSSMediaRule" || kind === "CSSSupportsRule") walk(rule.cssRules);
	}
};
for (const sheet of document.styleSheets) {
	try {
		walk(sheet.cssRules);
	} catch {
		/* cross-origin */
	}
}
```

To measure the damage rather than infer it, walk the same sheets for rules inside `components` /
`common_components` that declare padding, `querySelector` each one, and compare the declared value
with `getComputedStyle`. Anything computing to `0px 0px 0px 0px` is being overridden. Two selectors
legitimately compute to zero (`.MyPopoverContent` under the link setter, and the chat composer's
`--AiChatComposer-editor-content-padding: 0px`), so a nonzero result is not automatically a bug —
check the source before reporting one.

## A CDP command sent to a suspended renderer wedges the Playwriter extension for the whole Edge profile

During the offline re-mint recipe (2026-09-02) a `page.evaluate` control ran while the tab's renderer was suspended with `suspend-process.ps1`, then `context.setOffline(false)` ran right after resume. From then on every command in that session, and in a brand-new session on the same profile, failed with `browserType.connectOverCDP: Timeout 30000ms exceeded`; `playwriter session reset <id>` crashed the CLI with a libuv assertion; ending the tab's renderers did not help; `playwriter browser list` still showed the extension as connected. The other profile's sessions kept working. Recovery needs the Playwriter extension reloaded in that profile or Edge restarted — coordinate first, because the relay and the Edge instance are shared with other agents. Prove a suspension from thread states (`(Get-Process -Id <pid>).Threads` all `WaitReason` `Suspended`) instead, and send no CDP command until every renderer is resumed.

## Playwright clicks and key presses on the diff review toolbar can wedge the tab

Hit twice on 2026-09-06 on `/files?view=diff_editor` with a pending proposal: `locator.click()` on
`Accept all pending changes in this file`, and later `keyboard.press("Enter")` with a toolbar button
focused, left the tab's renderer at 100 % CPU, every later `page.evaluate` timed out, and Playwriter
could not close the tab. The app was fine: the same route idled 120 s alive in a new tab, and clicks
from page context worked. The relay has no `newCDPSession` (`No tab found for method
Target.attachToBrowserTarget`), so the wedged renderer cannot be paused or inspected.

What works on that toolbar: click from page context
(`document.querySelector('[aria-label="Accept all pending changes in this file"]').click()`), or
drive `page.mouse.move` / `down` / `up` on the button's rect. This is the one place where a DOM
`click()` is the recipe rather than a bypass, and only because the Playwright paths wedge; read the
result (toast, `list_files_pending_updates`, the view class) in the same call so you know the click
landed. The breadcrumb Properties dialog, the sidebar tabs, and the Pending rows still take
`locator.click()`. If a tab wedges, bind `state.page` to `await context.newPage()` and go on; do not
retry on the wedged tab.

## A `MutationObserver` can miss a toast — poll `[data-sonner-toast]` every 100 ms

On 2026-09-06 a `MutationObserver` on `body` (`childList`, `subtree`) never reported the
`Proposal discarded` toast, while a 100 ms `setInterval` that reads every `[data-sonner-toast]`
`textContent` caught it 1.4 s after the click. Start the poll before the click, collect distinct
texts, and stop it after the readback. The same poll is what makes `Changes saved` reliable on the
review Save.

## Drive the agent from a second tab when the check is about focus

The Agent panel sits in the same tab as the review, so `state.qa.send(...)` clicks the composer and
moves focus off the toolbar. A "focus moved to X when the proposal changed" check then measures your
own click. Open the same node in a second tab (`state.agentPage = await context.newPage()`), run the
agent turn there, and read `document.activeElement` in the review tab. On 2026-09-06 the
stale-to-fresh focus check only meant something once the agent turn came from the second tab.

## `app_convex.query(...)` in page context can answer from the subscription cache

`ConvexReactClient.query()` returns the current value of a query the page already subscribes to, so a
readback right after an action can show the state from before the write. For a fresh read, build a
`ConvexHttpClient` with the Clerk token and keep it on `window`:

```js
const m = await import("/src/lib/app-convex-client.ts");
const { ConvexHttpClient } = await import("/@id/convex/browser");
window.__fresh = async (ref, args) => {
	const c = new ConvexHttpClient(m.app_convex.url);
	c.setAuth(await window.Clerk.session.getToken({ template: "convex" }));
	return c.query(ref, args);
};
```

It reads as the signed-in user. It is gone after a reload, so reinstall it with the harness scripts.

The app does not import `convex/browser` itself, so Vite may not have it in its dependency cache. Then
the first `import("/@id/convex/browser")` makes Vite build it, rewrite `.vite/deps/_metadata.json`,
and fully reload every open app tab, including the user's own tabs. On 2026-10-27 the reloaded tabs
stayed blank until one more manual reload. Run the import once in a scratch tab before a check that
must keep its page state, and tell the user their tabs may have reloaded.

On 2026-10-05 `window.Clerk` was `undefined` in the QA profile's Files tab, so this recipe threw
before it sent a query. `m.app_convex.query(...)` still worked, and is fine for a read whose query
the page does not subscribe to. Also, the first page-context query right after a Convex push
answered `Unauthenticated` once, and the same call passed on retry. Retry once before you treat it
as an auth bug.

## Close only the owned stuck tab

If `page.close()` hangs, a CDP target close can still work. Get the target id from the owned page with `getCDPSession({ page })` and `Target.getTargetInfo`, then send `Target.closeTarget` with that exact id. The command may time out before the next call reports that the page closed. Check `context.pages()` before retrying. Open a fresh tab and rebind the harness. Do not kill the shared localhost renderer or restart the browser: that closes other people's tabs too. This recovered a full-page `New Chat` hang on 2026-09-07.

After replacing a closed tab, the installed harness may still hold the older browser context.
If raw `context.pages()` lists the new tab but `bindOpenTab` says there is no match, reinstall
`install-harness.js` in the same session, then bind again. This recovered the mismatch on
2026-09-21. Do not open more tabs to work around stale helper state.

## Streamdown link prompts can log HTML nesting warnings

Opening a link in an assistant Markdown paragraph can log `<div>` and `<p>` inside `<p>` warnings with the installed Streamdown 2.5.0 build. Its default prompt still opens, shows the destination, and closes. This was observed on 2026-09-12 without replacing the library's link or paragraph renderer. Check the installed package when tracing this warning; the reference checkout can contain newer fixes. Keep link checks enabled during style work.

## The Files sidebar search suggestions popover covers the tree and steals every click

Typing into `#app_files_sidebar_search input` opens the suggestions popover (`MyCombobox`) on top
of the tree. A later click on a `[role="treeitem"]` then fails actionability with
`<div class="MyComboboxItem FilesSearchInput-suggestion ..."> intercepts pointer events`. The
popover does not close on its own while the input keeps focus.

Press `Escape` once after typing. That closes the popover and keeps both the typed text and the
search chips, so the filtered tree stays as you set it:

```js
await input.fill("report file.path:/my-fixture/**");
await page.waitForTimeout(2500);
await page.keyboard.press("Escape");
await page.waitForTimeout(600);
```

Do not use a forced click instead. The popover is a real overlay, and a real user hits it too.

## The Playwriter toolbar covers the top of the page, so header buttons are unclickable

The relay injects `<div data-playwriter-toolbar="1">` over the top strip of the page. Clicking a
button that sits under it fails with `<div data-playwriter-toolbar="1"> intercepts pointer events`.
This hits the app header: the notifications bell, the organization switcher, and the route tabs.
On 2026-09-20 there were two of them at once, and one covered the whole viewport, so a hit test on
the file header breadcrumb and on the sidebar rows reported the overlay as the blocker. The relay
injects them again after every navigation. Hide every one (`querySelectorAll`) with
`style.display = "none"` at the start of each runner, and put them back at the end of the task.

Focus the control and press Enter instead of clicking it:

```js
const bell = page.getByRole("button", { name: "Notifications" }).first();
await bell.focus();
await page.keyboard.press("Enter");
```

This is a harness artifact, not an app bug. Do not report it as one, and do not scroll the page to
move the button out from under the toolbar: the header is sticky, so it does not move.

## Transfer conflict choices are `fieldset` / `legend`, so `getByRole("radiogroup")` finds nothing

Each conflicting item in `.FilesTransferRunModal`, and each "Apply to remaining ..." block, is a
`<fieldset>` with a `<legend>`. That maps to role `group`, not `radiogroup`, so a
`getByRole("radiogroup", { name: /folder name conflicts/i })` lookup times out. Filter the fieldset
by its legend text and click the option's `<label>`:

```js
const set = modal.locator("fieldset").filter({ hasText: "Apply to remaining folder name conflicts" }).first();
await set.locator("label").filter({ hasText: /^Keep both$/ }).first().click();
```

The per-item fieldsets use the source path as their legend, so
`filter({ hasText: "/a/report" })` selects one item's choices.

## `auditAccessibility` `smallTargets` measures the `<input>`, not the label you actually click

A radio or checkbox wrapped in its own `<label>` is reported as an 18x18 small target, because the
audit measures the control element. The pointer target is the whole label. The transfer modal's
`label.FilesTransferRunModal-choice` measures 99x36, well over the 24px floor, so every one of those
reports was a false positive (checked 2026-09-14).

Measure the wrapping label before reporting a target-size gap:

```js
await page.locator("label.SomeChoice").evaluateAll((els) =>
	els.map((e) => { const r = e.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; }),
);
```

The same wrapping label is also what gives those inputs their accessible name. Do not report
"radios have no accessible name" from a DOM attribute scan: an implicit label carries no `for` and
no `aria-label`, and the browser's own tree shows the name anyway. `Accessibility.queryAXTree` on
the transfer modal returned `radio "Keep both"`, `radio "Skip"` (plus `radio "Replace"` for a file) and
named each `fieldset` after its `<legend>`. A paste has no Merge choice any more.

## A Sonner toast is gone before a normal `waitForTimeout`, so a refusal reads as silent

Error toasts here expire in about four seconds. A runner that clicks, waits 7 seconds and then reads
`[data-sonner-toast]` finds nothing — and the refusal looks like a silent failure with no modal, no
toast and no console log. That is a false report waiting to happen.

Read the toast within about two seconds, and sample more than once:

```js
await button.click();
const shots = [];
for (const wait of [400, 700, 1200, 2000]) {
	await page.waitForTimeout(wait);
	shots.push(((await page.locator("[data-sonner-toast]").allTextContents().catch(() => [])) || []).join(" | "));
}
```

Confirm against the door itself before calling any refusal silent: call the same mutation from page
context and compare `_nay.message` with what the toast showed.

## Files paste has no toolbar button

There is no `Paste files` button and no "ready to copy" status. Paste with Control+V on the focused
row, or with Paste in a row menu. Do not look for `FilesClipboardToolbar`. A progress dialog can
still be headed `Paste files` while a run is loading.

## The Files sidebar tree is virtualized and keeps its scroll offset across a filter change

Only about 30 `[role="treeitem"]` rows exist in the DOM at once. Two failures follow from this:

1. After you change the search filter, the tree keeps the previous scroll position. The new first
   rows are unmounted, so `rowFor(id).scrollIntoViewIfNeeded()` waits 60 seconds on an element that
   does not exist and the run dies on the CLI timeout. Reset the scroll after every filter change:
   The scroll container is `.FilesSidebar-content.app-scrollable`, NOT `[role="tree"]` — resetting the
   tree element's own `scrollTop` is a silent no-op:
   `await page.locator('.FilesSidebar-content').first().evaluate((el) => { el.scrollTop = 0; });`
2. A folder with many children pushes its own siblings out of the rendered window. Filtering on
   the folder `/run/big` (old syntax; today `<words> file.path:/run/big/**`) matched 61 nodes (the
   folder plus 60 children) and never rendered the sibling `big-dst` at all — the folder filter does
   not prefix-match `big-dst` either. Give the
   destination its own filter, or pick a destination that is not buried under a large folder.

Do not try to fix this with `page.goto("...?nodeId=<id>")`. The file clipboard is React state: a
full reload clears it, and the Paste button then renders **disabled**, which reads like a
permission problem instead of an empty clipboard.

## An answered transfer conflict keeps its `fieldset` and legend, so filtering by legend hangs

`.FilesTransferRunModal` renders one `<fieldset>` per item and keeps it after the item is answered.
An answered one holds only `<p>Skipped</p>`; a waiting one holds the question and the choice labels.
Several items can share a legend — every vanished source is legended "Unavailable item", not its
path, because the path is gone.

So `filter({ hasText: "Unavailable item" }).first()` usually selects an item that has already been
answered, and the follow-up `label` click waits out the full timeout on an element that does not
exist. Filter on the question text instead:

```js
const asking = modal.locator("fieldset").filter({ hasText: "Skip it or stop." }).first();
await asking.locator("label").filter({ hasText: /^Skip$/ }).first().click();
```

A run blocks on one item at a time, so answering is a loop: choose, Continue, wait, look again.

## Closing the last enabled tab disconnects the whole extension browser

The documented recovery for a wedged tab — `Target.closeTarget` on the owned page — has a trap.
Closing the last enabled tab can remove the browser from `playwriter browser list` and make
`context.newPage()` fail with "The Playwriter Chrome extension is not connected". That error alone
does not prove Edge exited or that a human click is the only recovery.

Before closing a tab, check `context.pages().length`. If it is 1, do not close it. Try in this
order instead:

1. Start navigation to a known good route, then check readiness in short calls.
   Follow [Keep navigation and app readiness separate](#keep-navigation-and-app-readiness-separate).
2. Inspect the current URL and logs before trying a reload. Keep its timeout explicit too.
3. Ask the user to open a second tab and enable Playwriter on it, then close the stuck one.

The wedge that triggered this: pressing `New Chat` on the full-page `/chat` route left an optimistic
`?threadId=ai_thread-...` in the URL, and after that `Page.navigate` failed with
`Extension request timeout after 30000ms: forwardCDPCommand`. See the optimistic-tab entry above —
prefer the sidebar chat, or send into the thread the route already opened.

After a disconnect with code `1001`, check the Edge and relay processes before restarting anything.
One verified recovery worked while both were alive, port 9222 had no listener, and computer-use
tools exposed no browser. Read the installed `edge-remote-debugging-mcp` skill first. Verify the real
QA profile folder and its owner from private machine rules.

Open one uniquely tagged `about:blank` URL in that profile with the skill's Node launch pattern for
an existing browser. Pass each switch as one argument, without embedded quotes. Add no debug flags
and do not restart Edge or the relay. Re-list browsers and verify the QA key. In this case the same
key reconnected.

If the tagged blank window does not reconnect, open the local Bonobo Senate URL in a new window of the verified QA profile. Pass the profile switch, `--new-window`, and the URL as separate arguments. Run `browser list` again and select the key that shows the QA profile. This restored the connection on 2026-12-02 without an extension click.

The blank tab opened through the OS was not Playwriter-enabled. `context.newPage()` then made an
owned enabled tab. This does not prove the disconnect's cause or whether old physical tabs closed.
Preserve any pending-write evidence; reconnecting is not permission to replay a write.

A disconnect can also come back as a new browser key whose profile column reads `(not signed in)`,
while Edge and the relay keep running. On 2026-10-24 this happened after a hot reload broke the app
tab. The old tabs were no longer enabled, so the new key listed only another agent's tab. It was still
the QA profile: only one profile folder existed on disk.

What worked: create a session on the new key, then open the app with `context.newPage()`. That tab is
enabled. Confirm the account from the signed-in app header before you trust the key. Leave the other
agent's tabs alone.

It happened twice the same day, each time after editing `shared/files-tiptap.ts` while the QA tab was
the only enabled tab. The hot update broke the tab with `useAppAuth` errors, the tab closed, and the
extension came back under a new key. So after a source edit, expect this and run the recovery above.

## The agent chat has a per-reply tool budget

A Bash-heavy message can stop part way with, in the terminal card,
"Tool budget reached. This call was not run. Finish this reply and continue in a new message." The
commands after that point never run, and their cards still render with the command text, so a
runner that reads the terminals gets plausible-looking output for commands that never executed.

Parallel calls that do not fit at once get a softer refusal: "Too many tool calls at once. This call
was not run. Try it again in the next step; ...". The model usually runs that call again in its next
step, so read the later card for the real result.

Check each terminal body for both sentences before recording a result. Keep a QA message to a few
Bash calls, and start a fresh chat when a thread has already spent its budget.

## Most `[role="dialog"]` nodes on `/files` are mounted but closed

The route keeps several `MyModalPopover` elements in the DOM all the time, for example the
organization-switcher modals and `FilesPendingReviewModal`. The Share, Properties, Move to Trash, new
file or folder, and file snapshots dialogs are the exception: they pass `unmountOnHide`, because the
file view mounts again on every file open (since 2026-10-18). So `document.querySelector('[role="dialog"]')` almost never returns the
dialog you just opened. It returns whichever one happens to come first in the DOM, and its
`innerText` reads like a real open dialog.

Two things follow. Pick the dialog by its own class, not by role, for example
`.FilesPendingReviewModal`. Then check `data-open="true"` on it, because the element exists even
while the dialog is closed.

```js
const modal = document.querySelector(".FilesPendingReviewModal[data-open='true']");
```

The same mistake in reverse also bites. If a real modal is open and you did not notice, every later
click fails with `<div class="MyModalBackdrop"> ... intercepts pointer events`. The organization
switcher is the easy one to open by accident. Press `Escape` at the start of a runner that is about
to click, and confirm nothing is open with
`document.querySelector(".MyModalBackdrop[data-open='true'])`.

A review run opens one of these by itself. Every Accept or Discard in the pending sidebar ends with
a result dialog, and a run that could not finish leaves it up. So the Escape loop belongs at the
**start** of the next runner, not only at the end of the one that clicked — a runner that only
escapes afterwards still dies on its own first click 60 s later. Verified 2026-09-15: a refused
single Accept left the dialog open and the following `Accept all shown pending changes` click timed
out on the backdrop.

## The file editor sidebar has two nested tablists

`getByRole("tab", { name: ... })` is ambiguous on `/files`. The right sidebar has a panel tablist
(`.FileEditorSidebar-tabs-list`, holding Comments / Agent / Pending changes) and, inside the Agent
panel, a second tablist of chat threads (`.FileEditorSidebarAgentHeaderTabs`), where every thread is
a tab named after its first message. A thread whose title happens to contain "Agent" or "Pending"
will win the match.

Always scope to the panel list:

```js
await page.locator('.FileEditorSidebar-tabs-list [role="tab"]', { hasText: "Agent" }).first().click();
```

Switching the panel to Pending changes unmounts the chat composer. A later `state.qa.send(...)` then
fails with `waitForSelector: .AiChatComposer-editor-content` resolving to a hidden element, because
the panel that holds it has `hidden` and `display: none`. Click the Agent tab first and wait for the
composer to be visible before sending.

## An agent Bash write is not visible the moment `state.qa.send` returns

`state.qa.send` resolves when the reply is done, but an agent `cp`, `mv`, or `rm` finishes by
starting a transfer run, and that run writes the pending update a little later. A readback of
`files_pending_list:list_files_pending_updates` in the same runner comes back empty, which looks
exactly like "the agent did nothing".

The reply text says which one happened. A real transfer prints
`Transfer <id>: 1 ready for review, 0 skipped, 0 failed.` Read the reply with `state.qa.dump()`
first, and poll the pending list instead of reading it once.

## A Convex write inside `page.evaluate` can navigate the SPA and kill the evaluate

A long `page.evaluate` that loops over writes is not safe just because it never touches the DOM.
If a write changes what the current route is showing — discarding the pending node the file editor
has open, moving the selected folder to Trash — TanStack Router navigates, the execution context is torn
down, and the call fails with:

```
page.evaluate: Execution context was destroyed, most likely because of a navigation.
```

The writes already committed still stand, so a retry sees a partly-done job rather than a clean
slate. Park the tab on a route that does not render the thing you are about to change (`/chat`
works for anything under `/files`) before running the loop.

## `Get-ChildItem -Recurse` follows directory junctions, so a worktree cleanup can delete the main checkout's `node_modules`

This is a host-side hazard, not a browser one, but it costs a reinstall. A pnpm worktree on Windows
fills `node_modules` with junctions pointing into the main checkout.
`Get-ChildItem -Recurse -Directory -Attributes ReparsePoint` does **not** stop at a junction: it
descends through nested ones and returns entries that live in the *target*. Deleting that list
removes the main checkout's package links. Observed on a `git worktree remove` cleanup: of 251
links enumerated under the worktree, 157 were the main repo's own links under
`packages/app/vendor/{polar,presence,r2,rate-limiter,mastra}`, and deleting them broke the root
`node_modules/.bin` so `pnpm run lint` failed with `'tsc-silent' is not recognized`.

Enumerate one level at a time and check each parent for the ReparsePoint attribute before
descending. If it already happened, `pnpm install --force --frozen-lockfile` rebuilds every link
without touching the lockfile.

## A dev push from the shared working tree also ships other agents' unfinished Convex edits

Several agents share one checkout and one dev deployment. `convex dev --once` pushes the whole
working tree, so a break-on-purpose push also deploys another agent's half-done `convex/` edits. A
push from a clean HEAD worktree is not safe either: it rolls back whatever that agent already
pushed, for example a new schema index its code now reads.

The push rule now lives in
[Push Only A Pushed Commit](../../convex-admin-ops/SKILL.md#push-only-a-pushed-commit), and it
wins over the recipe below. Step 4 ships another agent's unfinished files, so do not use this recipe
while that agent still has uncommitted Convex work. A 2026-10-10 push of such work broke Gallery and
public node reads.

When `git status` shows someone else's `packages/app/convex` edits, push from a worktree outside the
repo instead (verified 2026-09-24):

1. `git worktree add --detach <plan folder>/scratch/wt-head HEAD`.
2. Link `node_modules`, `packages/app/node_modules`, and every empty `packages/app/vendor/*` folder to
   the main checkout with `New-Item -ItemType Junction`. The vendor submodules are empty in a new
   worktree, and the bundle fails with `Could not resolve "../vendor/polar/..."`.
3. Write a `packages/app/.env.local` holding only the `CONVEX_DEPLOYMENT=` line. Do not copy the
   whole file, because it holds secrets.
4. Copy the other agent's changed `convex/` files in (`git diff --name-only -- packages/app/convex`),
   then add your one-line break. The deployment then differs from their push by your line only.
5. For the restore push, copy their files again, since they may have changed, without the break.
6. Clean up: delete each junction on its own with `(Get-Item <path>).Delete()`, check that the main
   `node_modules` still exists, then `git worktree remove --force`. See the junction hazard above.

`Schema was overwritten by another push` means another push landed during yours. The CLI still exits
0, so read the output for `Convex functions ready!` every time.

## A live `convex dev` process is not proof that your Convex edits are on the deployment

`Get-CimInstance Win32_Process ... -match 'convex'` showed a `convex ... dev` watcher running, and
it had been running all session. It was not pushing. A Convex fix that was green in vitest kept
failing in the browser with the *old* error, three runs in a row, which looks exactly like "my fix
is wrong" and sends you back into the code.

Prove the push, do not infer it. The cheapest proof is a marker: add one `console.error("QA_<marker>", ...)`
on the line you changed, re-run the flow, and read `convex logs`. No marker means the deployment is
stale, whatever the process list says.

```powershell
vp env exec pnpm --dir packages/app exec convex dev --once
```

pushes the working tree once and exits, and it is safe next to a running watcher. Do that, then
re-run. Remove the marker and push again when you are done. Observed 2026-09-15 on the files review
worker.

## Another agent editing the same tree ruins live background-job QA, and your test runs too

The `convex dev` watcher pushes the working tree, not your commit. So while a review subagent is
doing its own break-on-purpose pass on `packages/app/server/**` or `packages/app/convex/**`, the
deployment is serving that half-broken state, and every push restarts the deployment and kills the
`bash_run_job` action that is mid-flight.

The symptom does not look like a race. A stopped job answers `bash: jobs: no stored output for
job N; read the shell transcript` and exits 1, because the worker died before `finish_bash_job`
could store a result. That reads as "my fix broke result storage", and the same flow had worked
minutes earlier. Two break-proof runs were burned this way on 2026-09-16 before the cause was clear.

Anything under `packages/app/vendor/just-bash` counts too: the app imports the built bundle, so the
watcher re-pushes when that tree changes even though you never rebuilt it.

Run new source break proofs in a separate scratch copy when a watcher is running. Copy the tested
source and config, and link the installed dependencies. Give Vitest a scratch cache path and a dummy
`VITE_CONVEX_URL` for mocked frontend tests. Never copy deployment secrets into that test copy. The
share-link break runner accepts `SHARE_BREAK_APP` and `SHARE_BREAK_CONFIG` for this use.

A peer Claude session does the same damage, and it is harder to see coming than a subagent, because
you did not start it and it does not report to you. A task chip spun off with `spawn_task` becomes a
full session in the same working tree. On 2026-09-16 one of those was rewriting
`packages/app/server/bash-delegate.ts` while a full `server/bash.test.ts` run was in flight, and the
run reported 9 unrelated failures, one of them `du: native_just_bash_tmp_command_app_hint_path is not
defined` — a ReferenceError from a file that was consistent again 30 seconds later. Nothing in the
output says another agent is typing.

Check before you believe a broad run or a browser result: `ListAgents` shows peer sessions on this
machine with busy or idle, and the `LastWriteTime` of the files under test says whether one of them
changed during your run. When a peer is live, message it, split file ownership by name, and ask it to
tell you when it is done. Do not revert its file to unbreak your own run.

Sequence the work instead. Either finish the live QA before spawning agents that edit app files, or
wait for them to report and confirm `git status --short` is clean before the browser run. A job
takes 5–10 seconds to reach its Stop, and one push inside that window is enough.

## `files_tree.get_file_node_for_membership` returns the node fields at the top level

Its args are `{ membershipId, fileNodeId }`, not `{ membershipId, nodeId }`.

It returns `v.union(v.object(files_node_public_doc_fields), v.null())` — **not** a `Result`. So
`result._yay.node.readOnly` is `undefined` and every field silently reads as missing. Read `node.path`,
`node.collaborationEnabled`, and `node.readOnly` directly off the returned object.

The current source exposes the local `readOnly` boolean, `canWrite`, and `writeBlockedReason`.
It has no writer list, folder default, or public `readOnlyDecisionId`. The checkbox query is
`files_nodes.read_only_get({ membershipId, nodeId })`, returning `{ nodeId, readOnly, canEdit } | null`.
These new shapes are source contracts pending native QA. There is also no
`updatedAt`-adjacent `metadata`; read metadata with `files_metadata.get_entries({membershipId,
fileNodeId})`. When a readback comes back all-`undefined`, print `Object.keys(...)` once before
assuming the data is missing.

## `list_files_pending_updates` never returns more than five rows

`files_pending_list.list_files_pending_updates` clamps the page size itself:
`numItems: Math.min(args.paginationOpts.numItems, PENDING_LIST_PAGE_MAX_ITEMS)` (5) in its `paginate` call.
Asking for 50 or 100 still gives you 5. Nothing in the result says it was clamped. A page can also
hold fewer rows with `isDone: false` (a row whose proposal just went away is skipped, and a split
page is empty), so always follow the cursor.

This is dangerous for Accept-all and Discard-all runners, because a review run refuses a partial
selection. Building the item list from one page selects 5 of, say, 10 proposals, and the run ends
`failed` with `blocked: 5` and the message `This action also affects unselected changes. Review them
together.` The refusal is correct; the selection was short. Page until `isDone`:

```js
const rows = [];
let cursor = null;
for (let i = 0; i < 40; i++) {
	const page = await app_convex.query(app_convex_api.files_pending_list.list_files_pending_updates, {
		membershipId,
		listKey: "all", // or "own", or a chat id
		paginationOpts: { numItems: 5, cursor },
	});
	rows.push(...(page?.page ?? []));
	if (page?.isDone || !page?.continueCursor) break;
	cursor = page.continueCursor;
}
```

Two more things to handle in that loop. A row has only stored fields, so read ids as
`row.pendingUpdateId` and `row.revision`; its path comes from `get_file_pending_target`. And a
review run takes at most 100 items in `start`; send the rest with
`files_pending_update_runs.append_items({membershipId, runId, offset, items})` before `seal`. A ready-made runner lives in the task folder as `qa-discard-all.js`;
the recipe is in `files.md`.

## A full page can say `isDone: false`, so a check must follow the cursor

A Convex page that holds exactly `numItems` rows can answer `isDone: false` even when no rows are
left. The next page is then empty with `isDone: true`. A check that fails on `isDone: false` after
one full page reports a bug that is not there. Follow `continueCursor` until `isDone` (the loop
above), then check the total. Hit 2026-10-10.

## `activities_feed.list_page` requires `section`

It is not optional. Calling it with only `{membershipId, paginationOpts}` throws
`ArgumentValidationError: Object is missing the required field 'section'`. Pass
`section: "active"` for running work and `section: "history"` for finished rows — a run that just
ended is in `history`, not `active`, so a poll that only reads `active` reports the row as gone
instead of finished.

## `files_pending_update_runs.list_items` requires `paginationOpts`

`get` takes `{membershipId, runId}`, so `list_items` looks like it should too. It does not: it
throws `ArgumentValidationError: Object is missing the required field 'paginationOpts'`. The bad
part is the timing — in a runner that starts, seals and polls a review run, the throw lands *after*
the run already committed, so the Accept or Discard really happened while your runner reports a
failure. Do not restart the run. Read it again by its id:

```js
await convex.query(api.files_pending_update_runs.list_items, {
	membershipId,
	runId,
	paginationOpts: { numItems: 100, cursor: null },
});
```

## Checking whether the editor bubble is shown

`.FileEditorRichTextBubbleContentActions` has `display: contents`, so `checkVisibility()` is always
`false` on it, even while the bubble is on screen. Check the surface `.FileEditorRichTextBubbleContent`
instead. Verified 2026-09-24.

Escape removes the class `FileEditorRichTextBubble-rendered`, so the bubble stays hidden for the same
selection. Press `ArrowRight` to drop the selection, then select the word again. Escape on a bubble
button puts focus back in the editor, but Tiptap's `focus()` waits one animation frame. Until then
`document.activeElement` is `body`. In a covered QA window a frame can take a whole second, so an early
read looks like a focus bug. Measure the frame gap first. Then read focus after it. Verified
2026-09-27: frames came 1000 ms apart, and after 1.5 s focus was in the editor with the word selected.

Do not press Enter while that selection is in the editor. Enter deletes the selected word. Focus the
bubble button with `button.focus()`, then press Enter. `locator.click()` on the bubble `Add link`
button can wait at "performing click action" and never open the popover.

The fake highlight is `[data-decoration-highlight='true']` inside `.FileEditorRichText-editor-content`.
It paints only while the editor is not focused. After the bubble closes, the attribute is gone within
about 150 ms. It stays while the bubble stays open and the editor is not focused. That is the fake
selection, not a stuck highlight. Verified 2026-09-27.

## Typing right after submitting a comment eats the comment

The bubble comment flow leaves the commented word selected in ProseMirror. The next `keyboard.type`
replaces that selection, so the text *and* its `span.lb-tiptap-thread-mark` disappear, and the
editor still looks fine. Click somewhere else first.

`Control+End` does not move the ProseMirror caret either — it is not bound, so the typing lands
wherever the selection already is. To append at the end, click the bottom-right corner of the
editor box and press `End`:

```js
const box = await editor.boundingBox();
await page.mouse.click(box.x + box.width - 12, box.y + box.height - 12);
await page.keyboard.press("End");
await page.keyboard.type(" appended text");
```

## `files_transfer_queries.list_current` hides the status one level down, and returns an array

It returns a plain `v.array(run_view_validator)` — not an object with a `runs` field. And the run
view has only `_id`, `kind`, `publication`, `step`, `revision`, `activity`, `controls`, `conflicts`
and `movedNodeIds`. The status, the progress counters and the **activity id you need for
`activities.request_stop`** all live inside `run.activity`:

```js
const cur = await convex.query(api.files_transfer_queries.list_current, { membershipId });
const run = (Array.isArray(cur) ? cur : [])[0];
run?.activity?.status;        // "queued" | "running" | "succeeded" | ...
run?.activity?.progress?.completed;
run?.activity?._id;           // pass this to activities.request_stop
run?.controls;                // { canStop, canRetry, canDismiss }
```

Reading `run.status` gives `undefined`, so a poll loop that waits for a completed count never fires
and the transfer finishes before you can stop it. Poll every ~400 ms; a 25-file copy is over in
under a minute.

Two more shapes in the same module: `files_transfer.retry_remaining` needs a `requestId` (its
sibling queries do not), and it does **not** resume the stopped run — it creates a new run with its
own `Retry remaining files` activity, while the old run keeps its `canceled` counters forever. Read
`list_current` after a retry, not the old run id.

## A `Draft unavailable` pending row is transient, not stuck

A list row's `get_file_pending_target` returns null (the Pending tab shows `Draft unavailable`) when
the visible-files reader cannot resolve the row's target. That happens routinely
while a transfer is creating or cleaning up its private nodes, so a cleanup runner can see several
of them. A discard run built only from them ends `failed` with
`Some changes still need review.` — which reads like a stuck list. Wait a minute and re-list; they
resolve themselves. Use `get_files_pending_updates_summary({membershipId})` for a cheap, honest
count instead of trusting one paging pass taken while a transfer is in flight.

The partial-selection refusal itself is safe. Selecting one private folder row and leaving its two
children out ends `failed`, `blocked: 1`, `This action also affects unselected changes. Review them
together.`, and every row and the whole private subtree survive untouched.

## A review run keeps going after your runner dies

`page.evaluate` that starts a review run and then hits `Execution context was destroyed` does not
cancel the run — the server already has it. The next `files_pending_update_runs.start` answers
`A review is already running in this workspace.`, and the pending list fills with `restricted` rows
that are the run's own private nodes mid-cleanup. Do not retry in a loop and do not conclude the
list is stuck. Wait for the workspace to settle first:

```js
// Empty active list AND a pending count that stops moving.
const a = await convex.query(api.activities_feed.list_page, { membershipId, section: "active", paginationOpts: { numItems: 5, cursor: null } });
const sum = await convex.query(api.files_pending_list.get_files_pending_updates_summary, { membershipId });
```

Poll until `a.page` is empty and `sum.count` repeats three times, then start the next run.

## Run Convex queries from their own tab, not the chat tab

The chat route re-navigates on its own while a thread streams or a transfer activity changes, which
kills any `page.evaluate` running on it — repeatedly, in the middle of long readback runners. Keep
the chat tab for `state.qa` only and open one extra tab parked on a quiet route for every Convex
call:

```js
const ctx = state.page.context();
state.apiPage = await ctx.newPage();
await state.apiPage.goto("http://localhost:5173/w/<org>/<ws>/api-keys", { waitUntil: "domcontentloaded" });
await state.apiPage.waitForTimeout(8000); // let the Convex client authenticate
```

Then write runners as `await (state.apiPage ?? state.page).evaluate(...)`. The API keys route
holds still, so long multi-step runners survive.

## Keep navigation and app readiness separate

The CLI timeout and the page's navigation timeout are separate. By default,
set both to 5000 ms or less. Start navigation without waiting for the whole page to load:

```js
state.navigationFailed = false;
state.page.goto(url, { waitUntil: "commit", timeout: 5000 })
	.catch(() => { state.navigationFailed = true; });
```

Use this once on a fresh owned Page. Read the navigation result and poll the
app's real readiness in later short calls. A committed document is not a ready
app. Before timing, also prove the expected account, visible Files controls
and actual loaded code. Keep any failed attempt and use a fresh Page for the
next attempt. Never clear a navigation failure to make a proof pass.

Seen on a compiled Files page: the document arrived quickly, but
`domcontentloaded` took more than five seconds. The old wait reported failure
even though Files later mounted. The same five-second `commit` wait passed,
then the separate readiness and loaded-byte checks passed. This fixes setup;
it is not an app speed gain.

Dependency scanning after a lockfile change can take several minutes. During that scan even
`/@vite/client` may not answer yet. Read the Vite terminal before treating the server as stuck.
After bundling, Vite may reload more than once as it finds more dependencies. If the page stays
blank with `504 (Outdated Optimize Dep)`, reload once after bundling settles, then poll readiness
in short calls. Do not restart a live server just because the first navigation timed out.

If a normal reload still shows the 504, the tab is reusing a cached old dependency URL. Turn the
tab cache off, reload, and turn it back on after the page works:
`const cdp = await getCDPSession({ page: state.page }); await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });`
Seen 2026-10-21 on `/files`.

## Never put a mutation inside a retry-on-navigation wrapper

The wrapper that re-runs a lost `page.evaluate` after `Execution context was destroyed` is right
for reads and wrong for writes. A lost evaluate that already started a review run leaves the run
executing on the server; the retry then re-lists, finds nothing left to select, and returns
`Send between 1 and 100 different reviewed changes.` — so the runner reports a refusal for a run
that is at that moment committing 25 items. The readback afterwards shows work nobody appears to
have started, which is easy to misread as the app saving things by itself.

Split every write flow into its own call: one call starts and seals the run and prints the run id,
a second call polls it, a third reads back. Then a navigation can only cost you a poll. When you do
see unexplained state, read `activities_feed.list_page({ section: "history" })` before believing it —
the run you lost is in there with its own timestamps.

## A private subtree is one review unit, so `progress.completed` cannot be caught mid-way

`build_review_dependencies` joins every selected private child to its selected private ancestor, so
a 62-file `cp -R` subtree is **one** unit that commits atomically. `progress.completed` goes from 0
to 62 in a single step and a 250 ms poll trying to Stop the run mid-way always arrives after the
commit. Read `run.unitCount` and `run.finishedUnitCount` from the run doc instead — that is the
honest shape of the work. To get several units, make several independent roots: copying single
files into an already-saved folder (`for i in 1 2 3; do cp README.md x-$i.md; done`) gives one unit
per file, and units run in the order of the `items` array you submitted.

## `files_transfer.accept_input` uses the literal `"root"`, and a name clash parks the run

`targetParentId` is `v.union(v.id("files_nodes"), v.literal("root"))`. Any other spelling comes back
as an `ArgumentValidationError` from the server, not a client-side type error.

If the copy's name already exists at the destination, the activity sits in
`status: "awaiting_input"` and stays there. It is active, so every "wait until the workspace is
quiet" loop waits forever. Call `activities.request_stop` on it, and expect the stop to leave
`restricted` rows behind for a minute or two while it sweeps.

## A red/green switch in a TSX file needs a full navigation, not an HMR wait

Every save of a `.tsx` file the open route imports blanks the tab (the HMR crash above). Waiting
for `[vite] hot updated` never brings the page back. After each switch, send `page.goto(<route>)`
fire-and-forget, then poll for a landmark in separate short calls (the `/files` reload pattern
above). Budget about 10 s per switch. Hit 2026-09-20 on `file-node-view.tsx`,
`files-archive-modal.tsx` and `files-sidebar.tsx`.

A switch in a shared primitive can take much longer. On 2026-09-25 each switch of `my-hovercard.tsx`
needed 40-60 s before the reloaded `/files` tab answered, and every `evaluate` in between timed out
at 5 s. The timed-out calls queue up in the session, so a later call waits behind them too. Sleep
about 30 s in the shell, then read one small status value. Before trusting the switch, fetch the
module with a cache buster and check that your change is in or out (the stale-transform entry above).

A switch in a `.css` file does not blank the tab, but the update can still land late (about 7 s on
2026-11-19). A probe that runs before it reads the old rule, so the broken run looks like a pass.
Poll the page's own style tag until it holds your change, then probe:
`[...document.querySelectorAll("style[data-vite-dev-id]")].find((s) => s.dataset.viteDevId.includes("<file>.css")).textContent.includes("<a line of the switch>")`.

## Locator clicks time out while `page.evaluate` still answers: click by coordinates from page context

On 2026-09-20 every `locator.click()` and `page.hover()` on the files route burned the full 5 s
while `page.evaluate` answered at once. The frames were stalled, not the page. What worked: read the
element's box in page context (`scrollIntoView` first, then `getBoundingClientRect`, then
`document.elementFromPoint` on the centre to confirm nothing covers it), then `page.mouse.click(x, y)`.
Keep at most three such clicks per runner, or the 5 s budget runs out. A menu item below the fold
of a 300 px tall row menu reports "blocked by DIV" until it is scrolled into view, so do the
`scrollIntoView` every time.

## `files_nodes_content.create_text_node` costs about one second each

Four calls fit in one 5 s runner; five do not. Create fixtures in batches of at most four per call,
and look the ids up again when a batch timed out after the server had already created the files:
`files_nodes:get_visible_target_by_path({ membershipId, path })` for one file, or the parent
folder's pages of `files_tree:list_tree_children` (`numItems` up to 200) for many.

## An Ariakit modal has `aria-labelledby`, not `aria-label`, so a `[aria-label^=...]` selector never matches

`MyModal` names the dialog from its `MyModalHeading`. `getByRole("dialog", { name })` works. A CSS
probe from page context must match the owner class instead, for example `.FilesArchiveModal`, and
read the name from `.MyModalHeading`. The Move to Trash dialog unmounts while closed. A dialog without
`unmountOnHide` stays mounted with `hidden`, so for those add `:not([hidden])` or you read the closed one.

## A displayed image can fail a later fetch through the browser cache

For an image byte audit, use `fetch(signedUrl, { cache: "no-store" })`. A copied image decoded normally, but a later default fetch of the same signed URL failed with a missing CORS header; the no-store fetch returned the exact expected bytes. Do not change bucket CORS settings based only on that cached response. Never print the signed URL in the audit log.

## Focus after a modal confirm lands after the dialog has closed, so trace it, do not read it once

While a `MyModal` dialog is open, the rest of the page is `inert`, so nothing outside it can take
focus, and `document.activeElement` is `BODY`. When the dialog closes, Ariakit first gives focus back
to the button that opened it. Whatever the app focuses next (the sidebar move to Trash moves focus to the
row after the trashed rows) lands one or two frames later. A probe that stops at the first sample
where the dialog is hidden reports `BODY` or that button and looks like a bug. Sample
`document.activeElement` every 100 ms for about 2 s after the confirm click and report when it landed.

## `page.route` on Clerk requests can leave Clerk stuck in `loading`

To fake a failing auth call, do not intercept Clerk's own requests (`*.clerk.accounts.dev/v1/...`)
with `page.route`. Even when the handler only aborts the sign-out and continues everything else,
Clerk can stay in `loading` and the app never leaves the loading screen. Recover with
`page.unrouteAll()` and a reload. To test a sign-in failure, add a temporary, marked switch in the
app code instead (for example a `localStorage` flag read next to the call), keep the real sign-out
skipped while the switch is on, and remove it after the run. Hit 2026-09-23 on `resolve-user`.

## Local startup takes about 10 s, so a timed fake failure can land before the app shows

On the local dev server the signed-in app can take 4-11 s to leave the loading screen (Vite serves
unbundled modules). A fake failure that answers after a fixed delay then lands while the loading
screen is still up, and a "does the app show before the failure" check proves nothing. Time a normal
reload first (the `data-app-ready` attribute on `<html>`), and make the fake delay clearly longer.
Hit 2026-09-23: a 6 s fake `resolve-user` failure showed no app; a 25 s one did.

## A temporary fake-failure switch from another agent can break your run in a shared app

Other agents edit the same working tree. A temporary repro switch (for example a
`QA_TEMP_RESOLVE_FAIL` block in `app-auth.tsx`, turned on by a `localStorage` key) and its HMR
updates can blank your tab or stop it at the loading screen, even when your own checks never touched
that code. Before a long run, search the tree for `QA_TEMP` and list the `localStorage` keys of your
tab. Do not remove another agent's switch. Reload the route after its HMR update and check
`data-app-ready` on `<html>` before the next step. Hit 2026-09-23 on the web browser route.

## The app stops at "Preparing organization" when the host cannot reach Clerk or Convex, or the CPU is overloaded

When the host network to Cloudflare-hosted services is slow, the app can stay on the loading screen
with `failed_to_load_clerk_js_timeout` in the console. This is not an app bug. Check the host first:
`Invoke-WebRequest` to the Convex and Clerk hosts from `packages/app/.env.local` (do not print keys).
Wait until they answer, then reload. The same outage makes `vp env exec pnpx ...` fail with
`ENOTFOUND registry.npmjs.org`; setting `npm_config_offline=true` does not stop that lookup, so wait
and retry instead. Hit 2026-09-23.

Heavy CPU load gives the same symptoms. When other agents run big test suites, the app can fail to
boot: `failed_to_load_clerk_js_timeout`, the loading screen stuck on "Preparing organization" even
after Clerk has loaded, and a plugin page that says "The plugin page did not start in time". This is
not an app bug either. Check the CPU with `Get-CimInstance Win32_Processor | Select-Object
LoadPercentage`, wait until it is below about 70 %, then reload. Hit 2026-10-10.

Under that load, a page read during boot can hang until the CLI timeout. Race each read against a
short timer, so the call still answers:

```js
const ready = await Promise.race([
	page.evaluate(() => document.documentElement.hasAttribute("data-app-ready")),
	new Promise((resolve) => setTimeout(() => resolve("TIMEOUT"), 3000)),
]);
```

`"TIMEOUT"` means the page is still busy, not that the value is missing. The lost read keeps running
in the page, so race only reads, never writes.

## The `convex dev` watcher can hang at "Preparing Convex functions"

The watcher's TypeScript check can hang for more than 18 minutes with no error, so your edits never
reach the deployment and every browser check runs old server code. A second agent's
`convex dev --once` that is stuck at the same step makes it worse. Check the watcher output for a
new `Convex functions ready!` line after each edit. If it does not come, stop only your own watcher
and start it with `vp env exec pnpm --dir packages/app exec convex dev --typecheck disable`. That
push took about 4 minutes the first time and 12-30 s after that. Run `lint:tsc` yourself, because
the watcher no longer checks types. Then prove once that the browser runs your code: break one
check on purpose and watch the app change. Hit 2026-09-23.

## Shared load can delay a folder job step

The dev deployment is shared. During a big `github_mounts` import, a folder move step failed with
`Your request timed out performing too many system operations`. Before the 2026-09-27 retry change,
two failed steps resumed only after 9m31s and 9m50s. Thirteen nearby successful steps took
0.79–4.90s, read 540–3,164 docs, and wrote 306–828 docs. The limit is elapsed time spent in
system operations; the transaction metrics check tracks document, byte, and query counts instead.
Convex freezes `Date.now()` inside a mutation, and a failed mutation rolls back any schedule it made.
Each successful step scheduling call now schedules both the next step and one retry for that step
60 seconds later. A completed step makes the retry a no-op. Move and Trash steps now write at most
75 items instead of 150 (Trash steps write at most 30 since 2026-10-19).
The five-minute recover deadline and cron remain as a fallback. Read
`convex data _scheduled_functions --limit 60` for failed `files_subtree_ops.js:advance` calls,
then check `convex logs` for other load. After the change, two live moves of the 416-item
`copy-4` fixture had ten successful scheduled steps: 0.24–2.21s per step, 197–2,210 docs read,
and 153–612 docs written. Both moves finished and returned the fixture to its old path. This run
did not reproduce shared-load failure, so it measured step size but not the retry delay after a
failure. Hit 2026-09-27.

## The wait between folder job steps is the jobs the step scheduled

The next `files_subtree_ops:advance` runs with `runAfter(0)`, but the scheduler first runs the other
functions the step scheduled with `runAfter(0)`. In `convex logs` the next step starts right when the
last of them ends. Move to Trash and Restore used to schedule a saved scope job for every item, and each job
ran twice (`files_pending_overlay:run_job`), so a 30-item step queued 60 runs and the next step waited
0.7–0.9 s. Now small items copy their scope inside the step (`files_pending_overlay_db_follow_saved_scope`)
and the wait is about 0.2 s. It is not commit time. To check it, count the `run_job` executions between
two steps, and sort the `advance` executions by `executionTimestamp` and subtract the end of the step
before (`executionTimestamp + executionTime`). Skip the 60 s retries: they write 0 docs. Single runs
on dev change a lot (one copy-2 restore step took 4.85 s instead of about 1.3 s), so compare medians of
3 or more runs. Time phases with `console.time` inside the step. In Trash steps, about half of the
time is the per-item `files_subtree_ops_db_is_near_limits` call, because its overlay flush does the
derived work of the item stamped before. Hit 2026-10-20, cause found 2026-10-21.

The Restrict scope op copies the area of small items inside its steps too. Measure these walks on
items with metadata. Each step then writes metadata catalog deltas and reads the workspace's compactor
marker, and a fixture without metadata hides that cost. On 2026-10-21 a compactor run deleted the
marker between two steps, so every step conflicted once and did all its work again (an `advance` with
`occInfo` on `files_metadata_catalog_compactors` in `convex logs`). The compactor now keeps the marker
for one more run, and the steps no longer conflict. On `/copy-4` with metadata on 200 folders, the copy
inside the step cut a Restrict from about 210 `run_job` executions to none. The walk still takes about
16 s, as before.

## A headless scratch Chrome opens a tiny window, and the filter bar list covers the sidebar

A `chrome.exe --headless=new` scratch browser attached with `session new --direct` has a 764x429
window and `page.viewportSize()` is null. On a folder page the folder filter bar's suggestion list
(`.np-ComboboxPositioner`, `:popover-open`) can stay open and cover the sidebar `More options`
button. `click()` then waits until the call times out, and a mouse click lands on a suggestion. Call
`page.setViewportSize({ width: 1400, height: 900 })` and press Escape before clicking. Check with
`document.elementFromPoint(x, y)` when a click does nothing. Hit 2026-10-21.

An owned tab in the existing Edge profile can also report a 0×0 viewport while its DOM is loaded.
Controls then have negative coordinates and clicks time out. Set the owned tab's viewport size,
then observe again before retrying: the timed-out click may finish after the resize. This worked
without `bringToFront()` or a browser restart on 2026-10-26. Close only the owned tab when done.

## A combobox closed with Escape does not open again on click

After Escape closes the folder filter bar or the files search list, the input keeps focus. A
`click()` on that focused input does not open the list again, so a sampler that opens it twice sees
height 0 on the second run and looks like a broken popover. Call
`document.activeElement?.blur()` and wait about 300 ms before the click. Hit 2026-10-23.

## `click()` waits forever on an `aria-disabled` button

Playwright treats `aria-disabled="true"` as not enabled, so `locator.click()` retries until the call
times out. The app keeps some disabled controls focusable on purpose, so they can say why they are
disabled (for example a folder table header while a filter fixes the order). To test what a user
gets, focus the control and press Enter: `await button.focus(); await page.keyboard.press("Enter")`.
Do not use `{ force: true }`. Hit 2026-10-06.

## A second `WebSocket.prototype.send` patch looks like a subscription storm

A hand-written rig that saves the original as `window.__orig = WebSocket.prototype.send` and runs
twice in one page load saves its own patch the second time. `send` then calls itself until
`RangeError: Maximum call stack size exceeded`. The Convex client logs "Failed to send message on
WebSocket, reconnecting" and subscribes to every query again on each reconnect. So the rig counts
thousands of `ModifyQuerySet` adds and the page shows no rows, which looks like an app loop. Restoring
`send` from the saved value then leaves the patch in place, and the tab fails with `Cannot read
properties of undefined (reading 'call')` until a reload. Install the patch only once (return early
when the saved original already exists), and only after the step that can fail, such as finding the
row to click. Hit 2026-10-18.

## `import("/@id/<package>")` can reload every app tab

If Vite has not bundled that exact entry yet (for example `convex/browser` while the app only imports
`convex/react`), the import makes Vite bundle it, log "optimized dependencies changed. reloading", and
reload every open app tab. Other agents' tabs reload too, and your next `page.evaluate` fails with
"Execution context was destroyed". Also, `convex/browser` has no `version` export. To check which
version of a package Vite serves, search the cache on disk instead:
`Select-String -Path packages/app/node_modules/.vite/deps/*.js -Pattern 'version = "1\.\d+\.\d+"' -List`.
Hit 2026-10-21.

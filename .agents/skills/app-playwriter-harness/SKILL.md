---
name: app-playwriter-harness
description: Use Playwriter to inspect, debug, test, and learn this browser app through the user's existing Chrome tabs. Use when working on localhost app flows, /files editor behavior, sidebar/navigation clickability, browser QA, app-specific Playwriter helpers, or durable Markdown memories for repeated browser actions.
---

# Keep The Installed Harness Generic

Use Playwriter directly, add only reusable primitives to the installed harness, and save task-specific workflows as Markdown recipes.

- Keep `scripts/install-harness.js` limited to generic browser QA primitives: tab binding, observation, logs, hit testing, generic element inspection, and memory-entry proposals.
- Do not add feature-specific helpers or one-off QA flows to the installed harness. If a helper name contains a feature, component, route, or bug name, it probably belongs in `references/*.md` instead.
- Put reusable feature recipes in the nearest reference doc, such as `references/files.md` for `/files` behavior or `references/snippets.md` for short copyable commands.
- Prefer composing generic helpers from docs over growing the helper namespace. Promote a recipe into the harness only when it is broadly reusable across routes and components.

# Start

Run this section again after a context compaction or when resuming an old conversation. Do not assume an old session is still usable. List sessions and tabs again; every new session starts with an empty `state` (`{}`). Prefer a fresh session. An owned session may survive compaction, and an isolated account fixture can belong to its browser context. Reuse that fixture only after checking its current tab, account, and workspace. Leftover runners may target a different surface. Before the first Playwriter command, read the start of `references/known-hazards.md` (its routing hints) and its "Playwriter Availability" section — they answer most first failures (empty `state`, bare `context` global, the 10s default `--timeout`, the sandbox filesystem, always-mounted dialogs). The file is too big to read whole, so search the rest by keyword before each new kind of step.

1. Read the installed `playwriter` skill. Before the first Playwriter command in this session, run the CLI documentation through Vite Plus and read its full output. Do not truncate it:

```powershell
vp env exec pnpx playwriter skill
```

2. List connected browsers, copy the exact reported key for the browser that exposes the target app tab, and create an isolated session from the task's personal `+ai` folder. Run later CLI calls from that folder too, so generated scratch files stay outside the repository. Load repo helpers with absolute `-f` paths as shown in step 3:

```powershell
vp env exec pnpx playwriter browser list
$browserKey = "<exact KEY from browser list>"
$sessionOutput = vp env exec pnpx playwriter session new --browser $browserKey
$session = ($sessionOutput | Select-String -Pattern "Session (\d+) created").Matches.Groups[1].Value
if (-not $session) { $session = ($sessionOutput | Select-Object -Last 1).Trim() }
```

For this project, use the Edge install whose profile the user reserved for QA. The profile name is personal, so it is deliberately not written in this repo — read it from the user's private global agent rules (`~/.claude/CLAUDE.md`), and never copy it into a committed file. Match it by the profile column in `browser list`, not by a remembered key — key ids change. You may sign in or out in the QA Edge profile when a check needs another account. Clerk allows one session per profile, so signing in replaces the current session. A scratch browser also works. If the profile choice is ever unclear, no command lists tabs per browser before a session exists: create a session on the most likely key and probe `context.pages().map((p) => p.url())`; if the target tab is not there, create a session on the next key and delete the wrong one with `session delete <id>`. If your shell does not keep variables between calls, inline the printed session id into later commands. After creating the session, run `vp env exec pnpx playwriter session list` and check the CWD column: `/home/<user>/C:\...` means the relay is running in WSL and no sandbox `fs` path will reach the Windows disk — follow the relay-topology recovery in `references/known-hazards.md` before continuing.

3. Install the helper namespace in that session. Pass the script with `-f` and an absolute path — the CLI reads the file from the real disk before the sandbox starts. Do not use `-e` with `fs.readFileSync`: the sandbox filesystem cannot read repo files reliably (see `references/known-hazards.md`). Code execution calls need `--timeout 5000` or less. Metadata commands above do not accept that flag. See the user's timeout rules for known slow steps.

```powershell
vp env exec pnpx playwriter -s $session --timeout 5000 -f "<absolute repo root>/.agents/skills/app-playwriter-harness/scripts/install-harness.js"
```

4. Bind to the target app tab before acting. Use PowerShell single quotes around `-e` with double quotes inside the JavaScript — the `--%` stop-parsing token does not survive `vp env exec`, and the CLI then misreads the JavaScript as a command name. Windows PowerShell 5.1 (`powershell.exe`) strips those inner double quotes, so there put the snippet in a `-f` file instead (see `references/known-hazards.md`):

```powershell
vp env exec pnpx playwriter -s $session --timeout 5000 -e 'await state.appPlaywriterHarness.bindOpenTab({ urlIncludes: "/w/personal/home/files" });'
```

Keep `-e` for one line. Put code with more than one line in a `-f` file with an absolute path. A multi-line `-e` runs only its first line, and `-e "$(cat file.js)"` fails with `batch file arguments are invalid`.

# Workflow

- Before a run creates any data (files, drafts, uploads, chats, users, workspaces), load the `qa-data` skill and test with the existing files in its catalog. Create new data only when nothing fits, and add it to the catalog.
- When paging or branch selection matters, use a fixture that crosses the page limit and has another branch. A short history cannot prove that older parents and saved siblings stay linked. The chat recipe is in `references/agent-panel.md`.
- Observe before acting: print the URL and call `state.appPlaywriterHarness.observe(...)` or raw `snapshot({ page: state.page })`.
- Prefer Playwriter accessibility locators and normal clicks. Do not use `{ force: true }`, `dispatchEvent`, or `element.click()` to bypass blockers.
- Use `state.appPlaywriterHarness.inspectElement(...)` or `hitTest(...)` for layout and clickability bugs before trying alternate clicks.
- After every navigation, click, submit, or other state-changing action, call `state.appPlaywriterHarness.latestLogs({ sinceLastCall: true })`. This catches logs from the action without installing page listeners. Also check logs when the app looks blank or an action fails.
- Use `state.appPlaywriterHarness.hitTest({ x, y })` only for layout or clickability bugs where a visible element may be covered.
- Use `state.appPlaywriterHarness.hoverCard({ anchor, card })` to open an Ariakit hovercard (`MyHovercardAction`). It parks the pointer before hovering, which these cards require — a plain `hover()` onto coordinates the pointer already occupies never opens them. Pass `card` and scope follow-up clicks to it, because the content is portalled and the same action is often rendered a second time outside the portal inside a `hidden` container.
- Use `state.appPlaywriterHarness.auditAccessibility({ selector, minTargetSize, frame })` as a quick accessibility screen for a route or region. Pass `frame` to screen inside an iframe — a cross-origin plugin frame runs in its own process, so without it the audit reads the host page and reports a clean route it never looked at. It skips controls hidden by an ancestor or a closed disclosure, skips the pointer checks for visually hidden (`sr-only`) controls and for points a scroll box clips (a scroll brings them back), then reports unlabeled controls, hit targets blocked by overlapping elements, `unreachableTargets` (controls clipped by an ancestor that cannot scroll, such as `overflow: hidden` or a `content-visibility: auto` row, so a click there lands on something else), targets smaller than `minTargetSize` (default 24px, measured over the control and its child elements, because a click on a child also activates it), and controls with negative `tabIndex` that need review. It is not a full accessibility audit. Also check keyboard access, focus order and management, semantics, labels and errors, contrast, zoom and responsive fit, target size, and reduced motion. For rule-level findings, inject axe-core with the recipe in `references/snippets.md`; for what assistive tech actually receives (accessible name, description, `focusable`/`disabled` state), read the browser's own tree with `Accessibility.queryAXTree` over `getCDPSession(...)` rather than trusting DOM attributes. Project rule: automation first. Report screen-reader-only gaps; fix them only when the user asks.
- For route-specific checks, read the relevant reference recipe and run it with generic helpers instead of adding a new helper function.
- Keep each execute call focused on one observation or one action, then observe again.
- After a timeout or failed assertion, stop the dependent steps. Read the live URL and a small DOM result before acting again: the timed-out action may have completed. A setup or selector failure does not prove a product bug.
- Prefer small observe-act-observe scripts over bundled multi-step runners during interactive debugging and eval inspection. Batch only when the user explicitly asks for a runner or the flow is already stable and repeatable.
- For stateful UI such as drag/drop, resize, or inline rename, test success, cancellation, and re-entry. Check cleanup immediately and again after 200-400 ms, then try nearby keyboard and pointer controls. A delayed callback can bring back a mode that appeared to close correctly.
- During drag/drop, check that target indicators stay stable while hovering, clear after leaving or cancelling, and do not trigger hover tooltips. Check selection at drag start separately from the final drop result.
- When a fix needs temporary runtime logs or forced test values, give them one searchable marker. Keep them through the verification run, then remove them and search the touched files for the marker. Save reusable lessons in the skill references and run-specific evidence in the task's artifact folder.

# Leave The Process Better Than You Found It

Improving the harness and its docs is part of every browser QA task, not a separate request. The user should never need to ask for it.

Before ending any task that used Playwriter, work through this checklist. Report findings and changes when there are any:

1. Friction log. Did any command, selector, or documented step fail or mislead you? Fix the doc in the same session: add or correct the entry in `references/known-hazards.md`, the route reference, or this SKILL.md. Follow the Memories rules below — reusable knowledge only, no run diaries.
2. Accessibility. QA friction is often an accessibility bug: a control that cannot be located by role and accessible name is also broken for assistive tech. Run `state.appPlaywriterHarness.auditAccessibility(...)` on the main route you drove; skip it only for pure data-readback tasks. Fix small app-side gaps (missing accessible name, wrong role, missing label) in the same session when they sit in or next to code the task already touches; for bigger findings, report them or spawn a follow-up task instead of derailing the current one. Project rule: automation first. Report screen-reader-only gaps; fix them only when the user asks.
3. Recipes. If you had to invent a working multi-step sequence for a flow no reference documents, record it in the nearest route reference so the next agent does not re-invent it.

# Run Playbooks Step By Step

Use the playbooks in `references/` for manual but repeatable QA when changing live data makes a stable `@playwright/test` setup impractical.

1. Read the routed reference docs and the playbook for the target flow.
2. Bind to the user's existing app tab or open the exact route required by the playbook.
3. Run each Playwriter snippet as a separate step and inspect the result before continuing.
4. Record pass, fail, skipped steps, and the evidence that supports each result.
5. Perform the playbook's cleanup only when it requests cleanup.

- Use dynamic run ids in temporary comment, folder, and file names.
- Prefer accessible locators and normal clicks. If actionability fails, inspect and hit-test the blocker; do not use forced clicks or DOM-dispatched clicks.
- Reopen comment threads after refresh before asserting that replies are missing.
- Keep snippets small and debuggable. Write runners and output only under `../experiment--t3-chat-+personal/+ai/<topic>-YYYY-MM-DD/`.
- Treat `references/r2-file-content-regression.md` as the currently maintained deep regression playbook. Treat the other playbooks as historical recipes until a focused task revalidates their routes, selectors, and command wrappers.

# Output Artifacts

Write every runner script, screenshot, CPU profile artifact, and scratch file to `../experiment--t3-chat-+personal/+ai/` under a descriptive `<topic>-YYYY-MM-DD` folder. The Playwriter CLI reads an `-f` runner before sandboxed code runs, so the runner may stay in the personal AI folder even though sandboxed `fs` cannot read sibling paths. Embed dynamic input in that runner or assign it to `state` in a short separate call. Do not create a second input file in the repository or OS temp directory. Use absolute personal-AI paths for Playwright output APIs. If the host cannot write to the personal AI folder, request approval. Promote a runner into `scripts/` only when it becomes a broadly reusable primitive.

# Memories

Use `state.appPlaywriterHarness.proposeMemory({ file, title, body })` only for reusable knowledge, such as stable selectors, route behavior, recurring blockers, or proven snippets. The helper returns a proposed Markdown entry; it does not write the file. Re-read the target reference, check for duplicates and private data, then add the entry with the agent's targeted edit tool.

Allowed memory files:

- `app-map.md`
- `agent-panel.md`
- `files.md`
- `known-hazards.md`
- `snippets.md`

Do not store secrets, cookies, tokens, user-private payloads, run diaries, raw coordinates, or one-off app state.

# References

- Read `references/app-map.md` for stable app routes, landmarks, and selectors.
- Read `references/agent-panel.md` for AI chat / agent panel selectors, the ProseMirror composer recipe, doneness polling, and backgrounded-tab recovery (`scripts/agent-chat-helpers.js` installs `state.qa`).
- Read `references/files.md` for `/files` route and file/sidebar basics.
- Read `references/web-browser.md` for the workspace web browser route (`/browser`): driving the live panel, blocked addresses, popups, saved logins and Manage saved data, downloads and file uploads, the agent and two-chat checks, billing readback, and the viewer-role and no-plan fixtures.
- Read `references/second-user-fixtures.md` before testing any permission refusal, share grant, or other flow the org owner would bypass. It shows how to get a second identity in the browser; prefer a seeded account over a new anonymous user.
- Read `references/clerk-test-accounts.md` for seeded `+clerk_test` accounts and sign-in steps for QA Edge or a scratch browser.
- Read `references/api-keys.md` when the user asks you to create an API key in the app and save it for the `press-api` PC helper (upload from this PC), without the key ever reaching chat or a file.
- Read `references/plugin-gallery.md` for driving the Gallery plugin page inside its sandboxed iframe.
- Read `references/plugin-marketplace.md` for installing, updating, and uninstalling plugins from the catalog and detail pages, and for embedding upload fixtures in runners.
- Read `references/plugin-backend-execution.md` for complete response limits, empty events, saved writes after failure, and live runner/Convex checks.
- Read `references/plugin-configuration.md` for saving upload-folder YAML and proving matched and unmatched automatic runs.
- Read `references/chitchat.md` for driving the Chitchat plugin page: its selectors, seeding history, loading older messages through the paginated Convex door, injecting axe past the frame CSP, the private-channel checks that need a second identity, and the public and private transcript files the plugin's backend writes under `/chitchat` in Files. It also carries the break-on-purpose recipe that proves the browser runs your Convex working tree.
- Read `references/council-room.md` for driving the Council meeting room on the local Worker and the Council dashboard preview.
- Read `references/file-node-view.md` for selected-file editor surfaces, comments, diff, and right-sidebar workflows.
- Read `references/collab-yjs-comments-regression.md` before changing the integrated collaboration code (`files-yjs-*.ts`, `file-editor-rich-text-*.ts`) or upgrading `@liveblocks/core`.
- Read `references/known-hazards.md` before debugging browser interaction failures.
- Read `references/snippets.md` for short Playwriter commands.
- Read `references/r2-file-content-regression.md` for deep R2-backed files, uploads, comments, and agent regression QA.
- Read `references/bash-tool-agent-eval.md` for the Bash agent fixture, scenario matrix, scoring, and acceptance loop.
- Read `references/bash-cursor-value-store-plan.md` for the current cursor store, expiry, invalidation, and live checks.
- Read `references/files-sidebar-smoke.md` for a historical files-sidebar smoke recipe.
- Read `references/comment-thread-persistence.md` for a historical comment persistence recipe.
- Read `references/rich-text-slash-command-keyboard.md` for a historical rich-text slash-menu keyboard recipe.
- Read `references/image-plugin-description.md` for a historical image-plugin upload and generated-description recipe.
- Read `references/video-plugin-transcription.md` for a historical audio/video transcription recipe.

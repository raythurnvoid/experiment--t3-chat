# Product name

The app's display and product name is **Bonobo Senate**. Use it in UI, docs, skill descriptions, and agent answers. Keep technical identifiers, external service names, historical quotes, and the verb `press` unchanged unless a task explicitly renames them.

# Terminal and Tooling Constraints

- Package manager: this repository uses `pnpm`; do not use `npm`.
- VERY IMPORTANT Node runtime rule: run every command that executes Node.js through Vite Plus so commands use the repo-pinned Node version from `.node-version` instead of Cursor's bundled Node. Do not run bare `node`, `pnpm`, `pnpx`, `tsx`, `vite`, `vitest`, `convex`, or package scripts directly from the Cursor shell.
- Use `vp env exec ...` for Node-backed commands. Examples: `vp env exec node -v`, `vp env exec pnpm --dir packages/app run test:once`, `vp env exec pnpm --dir packages/app exec vitest run --project src src/path/to/test.tsx`, `vp env exec pnpx wrangler ...`.
- `node_modules` belongs to Windows. From WSL, run repo commands through `powershell.exe` (`Set-Location` to the repo, then `vp env exec pnpm ...`), never with the WSL `pnpm`. The WSL `pnpm` sees a different store, empties `node_modules` and starts a Linux install, which breaks the Windows dev server and tests. If that happens, run `vp env exec pnpm install --frozen-lockfile --config.confirmModulesPurge=false` on Windows. Seen 2026-10-30 with pnpm 12.14.0.
- Give each worktree its own `node_modules`. A `pnpm exec` test can run an install before the test starts. If the worktree links to another checkout's dependencies, that install can break the other checkout even when the test passes. Seen 2026-12-02. To repair the affected checkout, run `vp env exec pnpm install --frozen-lockfile --config.confirmModulesPurge=false` from its Windows root.
- A targeted vitest path must be relative to `packages/app`, because `--dir packages/app` makes that the vitest root. Write `convex/foo.test.ts`, not `packages/app/convex/foo.test.ts`. A repo-root path matches no file, and vitest then prints `No test files found, exiting with code 0`. That looks exactly like a passing run, so read the reported test count before believing a targeted run.
- Vitest runs with `silent: "passed-only"` (`packages/app/vitest.config.ts`), so `console.log` and `console.info` from a passing test never print, even with `--silent=false` on the command line. To read a value from a passing test, put it in an assertion message or make the test fail on purpose.
- Do not read a verification command's exit code through a pipe. `cmd 2>&1 | tail -20` reports `tail`'s status, not the command's, so a failing gate is announced as exit 0 while the error text scrolls past above the lines you kept. Observed on `build:verify`, which ended in `ELIFECYCLE Command failed with exit code 1` and was reported as success. Either run the command bare, or redirect to a file and read the status on the next line: `cmd > "$TEMP/out.txt" 2>&1; echo "EXIT: $?"`. Then read the command's own summary line too, because a tool can report failure in its output while still exiting 0.
- Do not rewrite a whole source file through PowerShell. `Get-Content` without `-Raw` returns an array of lines, and `Set-Content` rejoins them with CRLF, so the file silently changes every line ending. Git normalizes it back on commit, which hides the damage from the diff, but until then the file no longer matches the rest of the repo. Use the agent's targeted edit tool for source edits.
- Do not format whole files you touched with `oxfmt`. Some files already have lines the formatter would change, so a whole-file run puts other people's lines in your diff. Run `oxfmt --check` on your files, then fix only the lines your change added. To see which lines it would change, print the formatted text and compare, from `packages/app`: `vp env exec pnpm exec oxfmt --stdin-filepath <file> < <file> | diff <file> -`. Seen 2026-10-31 in `convex/ai_chat.ts`, `convex/files_visible.ts`, `convex/schema.ts` and `server/bash.files.test.ts`. The whole app was formatted on 2026-11-16 (`cac23e8b`), but later commits can add unformatted lines again, so keep this rule.
- When you format many files on purpose, never format generated files. `packages/bonobo-plugin-sdk/convex-api.d.ts` and `http-api.d.ts` are compared byte for byte by `check:plugin-sdk-types`, so the app `lint` fails after a format. `src/routeTree.gen.ts` and `packages/browser-runner/src/child-bundle.gen.ts` are rewritten by their generators. Packages outside `packages/app` have no oxfmt config: pass `-c packages/app/.oxfmtrc.json`, or oxfmt uses its own defaults (spaces). Run `oxfmt --check` again after `--write`: one pass does not always settle a file. Seen 2026-11-16.
- Dev servers: check whether one is already running before you start anything, and never start a second copy on another port. The user runs these themselves sometimes, so a duplicate on port 5174 or a second Convex watcher is the real mistake here, not starting one at all.
  - Check the ports and processes: `netstat -ano | grep -E ":5173|:3210"` for Vite, and `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'convex|vite' }` for what is actually running. Read the command line, not just the port — `convex mcp start` matches `convex` and is NOT the watcher.
  - The user's own Cursor terminals are readable at `%USERPROFILE%\.cursor\projects\<workspace-path-slug>-t3-chat\terminals\*.txt`. Use it to see which commands the user started; it shows their integrated terminals only, so a server started anywhere else does not appear there. Port and process inspection is the authority.
  - If it is already running, use it. If it is NOT running and you need it, start it — `vp env exec pnpm --dir packages/app run dev` for Vite, `vp env exec pnpm --dir packages/app exec convex dev` for the Convex watcher (background it; only while every uncommitted change in `git status` is yours, see the push rule below). For the self-hosted backend, use `run dev:self-hosted` and `run convex:self-hosted` instead; the backend itself runs in Docker (see its [runbook](packages/app/convex-self-hosted/README.md)). Do not ask permission for the dev deployment and do not skip a verification step because a server was down.
  - `convex dev --once` pushes the working tree once and exits. Use it for a one-shot push; use the watcher when you are about to iterate against the browser. Both push the whole working tree, including other agents' uncommitted edits: follow [Push Only A Pushed Commit](.agents/skills/convex-admin-ops/SKILL.md#push-only-a-pushed-commit) first.
  - Never run `convex dev` (with or without `--once`) with `--env-file .env.self-hosted.local` directly. With a self-hosted URL the CLI removes `CONVEX_DEPLOYMENT` from `.env.local` and writes the local URL there, so plain commands stop reaching the cloud. The `convex:self-hosted` script puts the file back. For a one-shot push to the self-hosted backend, use `convex deploy --env-file .env.self-hosted.local --typecheck disable -y`, which leaves `.env.local` alone. Seen 2026-12-02.
- When full app lint is needed, use `vp env exec pnpm --dir packages/app run lint`. The root package does not have a `lint` script, and `pnpm --dir packages/app lint:tsc` is only the TypeScript check, not the full Oxlint check.
- Regular TypeScript lint skips standalone tests, type tests, benchmarks, and test stubs. Run `vp env exec pnpm --dir packages/app run lint:tsc:full` when changing tests or types they use. The editor still checks tests.
- Plugin SDK types: `packages/bonobo-plugin-sdk/convex-api.d.ts` is generated from the app's plugin doors. After changing a public function in `packages/app/convex/plugins_data.ts`, run `vp env exec pnpm --dir packages/app run generate:plugin-sdk-types` and include the generated file in the change. The app `lint` runs `check:plugin-sdk-types`, which fails while that file is stale. The check reads the working tree, and no CI runs `lint`, so keep `convex-api.d.ts` in sync with the door change. The generator is [packages/app/scripts/generate-plugin-sdk-types.ts](packages/app/scripts/generate-plugin-sdk-types.ts).
- Built-in skills: `packages/app/server/ai-chat-builtin-skills.ts` is generated from `packages/bonobo-senate-skills/skills` and serves the app agent's read-only `/skills` folder. After moving the skills submodule to a new commit, stage the gitlink (`git add packages/bonobo-senate-skills`), run `vp env exec pnpm --dir packages/app run generate:builtin-skills`, and include the generated file in the same commit. The script reads the skill files from the staged submodule commit, not from the submodule folder. The app `lint` runs `check:builtin-skills`, which fails while that file is stale.
- When full app tests are needed, use `vp env exec pnpm --dir packages/app run test:once` for a one-shot test run.
- In a worktree under the personal `+ai` folder, `test:once` never ends: the browser tests wait forever (the `iframeId` note in [tests.md](.agents/skills/codebase-uniformity/references/tests.md)). A worktree without the plugin submodules also fails three `shared/plugins.test.ts` tests with `ENOENT` on `plugins/bonobo-plugin-*/dist`. For a backend change there, run `vitest run --project convex`. If more tests fail, run the same files on the parent commit and compare the failing test names. Only names that fail on your commit and not on the parent are yours (on 2026-10-31, 149 tests already failed on `main`).
- Full app lint and test commands can take up to 20 minutes to complete. Use a long enough timeout when running them through tooling.

## Modal CLI

Use the Docker-wrapped Modal CLI script instead of installing Python or the Modal Python package on the Windows host:

```powershell
.\packages\app\scripts\modal-cli.ps1 <modal args>
```

The script builds and runs the `t3-chat-modal-cli:1.4.2` Docker image from [packages/app/modal/Dockerfile.cli](packages/app/modal/Dockerfile.cli), mounts the repo at `/workspace`, and stores Modal credentials outside the repo at `%USERPROFILE%\.modal-cli\.modal.toml`.

Examples:

```powershell
.\packages\app\scripts\modal-cli.ps1 token new
.\packages\app\scripts\modal-cli.ps1 secret create BONOBO_SENATE_PRESS BONOBO_SENATE_PRESS=replace-with-random-token
.\packages\app\scripts\modal-cli.ps1 deploy packages/app/modal/files_markitdown.py
```

Prefer non-interactive Modal CLI commands and flags when available so Codex does not block on prompts.

## Cloudflare / Wrangler CLI

Use Wrangler through Vite Plus + `pnpx` only. Do not install Wrangler globally, and do not use `npx wrangler`.

Examples:

```powershell
vp env exec pnpx wrangler login
vp env exec pnpx wrangler queues create bonobo-senate-press-r2-upload-events
vp env exec pnpx wrangler queues create bonobo-senate-press-r2-upload-events-dlq
vp env exec pnpx wrangler deploy --config packages/r2-upload-finalizer/wrangler.jsonc
vp env exec pnpx wrangler secret put EVENTS_SECRET --config packages/r2-upload-finalizer/wrangler.jsonc
vp env exec pnpx wrangler r2 bucket notification create bonobo-senate-press-files --event-type object-create --queue bonobo-senate-press-r2-upload-events --prefix "organizations/"
vp env exec pnpx wrangler r2 bucket notification list bonobo-senate-press-files
vp env exec pnpx wrangler tail bonobo-senate-r2-upload-finalizer
```

The R2 upload finalizer Worker is documented in [packages/r2-upload-finalizer/README.md](packages/r2-upload-finalizer/README.md).

# Application Architecture

This project uses [Convex](https://convex.dev) as its backend.

When working on Convex code, follow the project Convex skill:

- **Skill:** [.agents/skills/convex/SKILL.md](.agents/skills/convex/SKILL.md) (base Convex usage)
- **Codebase-specific guidelines:** [.agents/skills/convex/references/additional-guidelines.md](.agents/skills/convex/references/additional-guidelines.md) (linked from the skill)

They override what you may have learned about Convex from training data.

## Backend Architecture

[packages/app/convex/](packages/app/convex):

- [ai_chat.ts](packages/app/convex/ai_chat.ts) - Main AI chat functionality with streaming and tool calling
- [schema.ts](packages/app/convex/schema.ts) - Application database schema
- [auth.config.ts](packages/app/convex/auth.config.ts) - Clerk, anonymous JWT, and plugin-session JWT authentication providers
- [users.ts](packages/app/convex/users.ts) - User lifecycle and anonymous authentication routes
- [http.ts](packages/app/convex/http.ts) - HTTP routing for API endpoints

The Convex backend handles:

- AI chat streaming with OpenAI integration
- Thread and message management
- Tool calling (file and shell tools, code execution, and web search)
- Authentication token generation
- CORS handling

## Backend current-user auth

Backend handlers that require a current app user should return or throw `Unauthenticated` when Convex auth has no usable identity or when the resolved id has no matching `users` doc. Keep detailed examples and exceptions in the auth system skill: [.agents/skills/auth-system/SKILL.md](.agents/skills/auth-system/SKILL.md).

For recoverable auth and permission failures, follow the Convex skill's handler-boundary rules: public queries usually throw only for missing current-user auth and otherwise return their nullable/empty shape, while actions and mutations should return a `_nay` Result.

## Runtime Boundaries

- Treat `packages/app/src/` modules as browser-only SPA code unless a file is explicitly designed otherwise.
- Do not add defensive `typeof document` / `typeof window` guards in frontend-only modules just to handle hypothetical SSR.
- Treat `packages/app/shared/` as the default isomorphic boundary; keep shared modules portable across browser and server runtimes.

## Plugin Boundaries

- Plugin product code belongs in the plugin's repository and backend. Bonobo Senate owns identity, tenancy, permissions, installation, and Files.
- Plugins use supported public APIs. Do not add product-specific tables, routes, environment variables, callbacks, or branches to Bonobo Senate. Moving a special route under `/api/v1` does not make it a public platform contract.
- When a capability is missing, add a small general API. Define its caller, consent, permissions, limits, retry rules, and SDK types. Prove that an unrelated plugin can use it without another Bonobo Senate change.
- Boundary changes need independent boundary and security reviews. Preserve current data and pending operations through an audited migration. Remove temporary compatibility code after cutover.

## Key Technologies

- Convex - Real-time backend, HTTP actions, persistence
- Clerk - Authentication
- Yjs - Convex-backed collaborative editing. The provider and editor extensions are app code adapted from Liveblocks. `@liveblocks/core` is still used as a published npm package.
- Novel + Tiptap - Rich text/Markdown editor
- Monaco Editor - Code and Diff editor
- TanStack Router - File-based routing
- Zustand - State management
- CSS - Styling and components
- React 19 - Frontend framework
- Headless Tree - File explorer
- Vite - Dev/build tool
- Playwright - Test APIs
- Playwriter - Live browser QA
- AI SDK + OpenAI - AI integration and streaming

## Application Structure

The app runs at http://localhost:5173/ during development.

- Placement: `packages/app/src/routes/` holds route modules, their paired CSS, and their tests. Shared route UI goes to `packages/app/src/components/`. Do not keep a non-route module under `src/routes/` behind TanStack Router's `-` ignore prefix.
- Frontend shell: `packages/app/src/main.tsx` mounts the app-wide providers. `packages/app/src/routes/__root.tsx` waits for auth and billing bootstrap, renders the route outlet, and owns the shared Tiptap, Monaco, and app portal containers.
- Chat: The workspace chat route at `packages/app/src/routes/w/$organizationName/$workspaceName/chat/index.tsx` renders the UI from `packages/app/src/components/ai-chat/`. It sends messages to Convex HTTP actions (`packages/app/convex/http.ts`, `packages/app/convex/ai_chat.ts`). Responses stream token-by-token and may call tools. Tool calls and their outputs render inside the message UI.
- Agent file access: Server-side tools in `packages/app/server/server-ai-tools.ts` let the agent read files and propose file changes as pending updates. Users review those changes before saving them. The tools run in Node and are called from the chat flow. Bash command changes must follow the [Bash design principles](.agents/skills/ai-chat-agent/SKILL.md#bash-design-principles).
- Files: The workspace files route at `packages/app/src/routes/w/$organizationName/$workspaceName/files/index.tsx` combines the file tree with editors under `packages/app/src/components/files/`. Novel/Tiptap handles rich text. Monaco handles plain text and diffs.
- Collaboration: Yjs collaboration and presence are backed by Convex. Convex stores Yjs snapshots and incremental updates. The editor integration is app code adapted from Liveblocks: the Yjs provider in `packages/app/src/lib/files-yjs-provider.ts` (with `files-yjs-doc.ts` and `files-yjs-awareness.ts`), the rich text Tiptap extensions in `packages/app/src/lib/file-editor-rich-text-extension.ts` and `file-editor-rich-text-ai-extension.ts`, and the comments extension in `packages/app/shared/files-tiptap-comments.ts` (isomorphic, so Convex can reuse it, and the plain text and diff editors read thread ids from it too). Each of those files names its Liveblocks source file at the top. The source lives in the read-only reference submodule `references-submodules/liveblocks`, which tracks upstream latest; our code was adapted from Liveblocks 3.11.0 (fork base `18ed1ccd`), so expect drift when comparing.

## Tiptap / Novel / Rich Text Editors

Treat Tiptap and Novel as source-level infrastructure that must follow the app's CSS layers.

- Mounted editors, including direct `useEditor(...)` / `new Editor(...)` calls and wrappers such as Novel's `EditorContent`, must use `injectCSS: false` unless the reviewed override below applies. Otherwise Tiptap adds `style[data-tiptap-style]`, which bypasses the app's CSS layer order.
- If a shared wrapper owns editor creation, make `injectCSS: false` its default so callers cannot accidentally use Tiptap's `true` default. Allow an override only when a caller explicitly needs Tiptap's runtime styles and its CSS-layer impact has been reviewed.
- For parsing or serialization editors that remain headless (`element: null`), CSS injection is not a styling concern because Tiptap injects its styles only while mounting a view. Keep `element: null` explicit, and apply the mounted-editor rule if the editor is mounted later.
- Keep editor base and state styles, including `.ProseMirror-selectednode`, decoration highlights, and placeholders, in `packages/app/src/app.css` or the component's paired CSS file.
- Check app-owned layered CSS before changing vendored editor code. Do not solve layer-order problems by increasing selector specificity.

# Project Structure and Key Directories

## Monorepo Structure

- [package.json](package.json) - Root package configuration
- [pnpm-workspace.yaml](pnpm-workspace.yaml) - Workspace configuration for the monorepo
- [pnpm-lock.yaml](pnpm-lock.yaml) - Lockfile for all dependencies

## Folder organization

- [packages/app/](packages/app) - MAIN APPLICATION ROOT

  - [src/](packages/app/src) - React frontend application code
    - [src/components/](packages/app/src/components) - React components organized by feature
    - [src/routes/](packages/app/src/routes) - TanStack Router route definitions
    - [src/lib/](packages/app/src/lib) - Shared utilities and helpers
    - [src/hooks/](packages/app/src/hooks) - Custom React hooks
    - [src/app.css](packages/app/src/app.css) - Main app CSS file
  - [convex/](packages/app/convex) - Convex backend code and functions
  - [shared/](packages/app/shared) - Shared code between frontend and backend
  - [vendor/](packages/app/vendor) - Vendored source dependencies listed in `pnpm-workspace.yaml`

- [references-submodules/](references-submodules) - Read-only repositories for docs, examples, and source inspection

- [../experiment--t3-chat-+personal/](../experiment--t3-chat-+personal) - DOCUMENTATION & RESEARCH FOLDER
  - [../experiment--t3-chat-+personal/+ai/](../experiment--t3-chat-+personal/+ai) - Writable subfolder for AI-generated content and scratch artifacts. Write ALL throwaway output here — temp/runner scripts, ideation screenshots, eval output, scratch plans — grouped under a descriptive `<topic>-YYYY-MM-DD` subfolder.
  - Do not write scratch files to the repo or the OS temp directory. If the sandbox cannot write to the personal AI folder, request approval instead of silently using another location. Reusable browser-QA helpers or recipes belong in the Playwriter harness ([.agents/skills/app-playwriter-harness/](.agents/skills/app-playwriter-harness)).
  - [../experiment--t3-chat-+personal/sources/](../experiment--t3-chat-+personal/sources) - Read-only third-party code and docs. Read its [README](../experiment--t3-chat-+personal/sources/README.md) first. Modify it only when the user explicitly asks.
  - Do not modify any other path under `../experiment--t3-chat-+personal/` unless the user explicitly asks.

## Vendored and reference repositories

Use [.gitmodules](.gitmodules) and `git submodule status` to inspect registered submodules. Do not maintain a second exhaustive inventory here.

Use [references-submodules/README.md](references-submodules/README.md) as the maintained routing guide for registered research repositories. [.gitmodules](.gitmodules) remains the authoritative inventory and remote configuration. Update the routing guide when a repository is added or when its purpose or best starting path changes.

- Repositories under `packages/app/vendor/` are source dependencies only when `pnpm-workspace.yaml` lists their packages. Import their declared package entrypoints, not arbitrary source paths, unless an existing integration requires a source import.
- Repositories under `references-submodules/` are read-only research sources. Do not import them into app runtime code or add them to the workspace.
- When you update a direct dependency, and a local checkout of that package already exists under `references-submodules/` or in the personal sources folder, move that checkout to the git commit that published the same version. Do not leave the local source on an older or newer commit than the package you installed.
- `references-submodules/assistant-ui/` is research-only. The app does not use `@assistant-ui/*` packages at runtime.
- The app uses the published `file-selector` and `@atlaskit/pragmatic-drag-and-drop` packages. Their repositories under `references-submodules/` are source references only.
- `packages/council` is a first-party app submodule (the Council Worker, repo `<owner>/bonobo-senate-council`) — neither a vendored dependency nor a research reference. It sits outside the pnpm workspace on purpose and carries its own lockfile, tools, and `pnpm-workspace.yaml`; run `vp env exec pnpm --dir packages/council install` after a submodule update before using its scripts. Do not add `--ignore-workspace`: pnpm 12 then skips that file and its `allowBuilds`.
- `packages/native-popovers` is a first-party submodule (repo `<owner>/react-native-popovers`) and a pnpm workspace package. `MyTooltip`, `MyPopover`, `MyMenu`, `MyContextMenu`, `MyHoverCard`, `MySelect`, `MySearchSelect`, and `MyCombobox` are built on its `native-popovers/tooltip`, `/popover`, `/menu`, `/hovercard`, `/select`, and `/combobox` entries, and the React Compiler also compiles its `src/`. Its CSS layer `native_popovers` must stay after `base` in the `app.css` layer order. Change it in its own repo and update the gitlink here to point to the new submodule commit. If pushing both repos, push the submodule first.
- `packages/bonobo-senate-skills` is a first-party submodule (public repo `<owner>/bonobo-senate-skills`) that holds the shareable agent skills, today `press-api`. It is not a pnpm package. `.agents/skills/press-api` is a committed symlink into it, so project agents and the skill test read the submodule files. Edit the skill in the submodule, commit and push there first, then update the gitlink here. The repo README lists the install and update steps for other people.

## Third-party documentation research

When users ask about 3rd party libraries or request implementations using external dependencies, conduct thorough documentation research for accurate responses.

Use sources in this order:

1. Read [../experiment--t3-chat-+personal/sources/README.md](../experiment--t3-chat-+personal/sources/README.md) before using the local source mirror.
2. Use the vendored or reference repository when it contains the relevant version and docs.
3. Use official web documentation when local material is missing or version-sensitive.

Inside each repository, read its README, documentation, and examples before inspecting implementation source. Use source code when the documented behavior remains unclear.

For version-sensitive work, compare the local source or submodule version with `pnpm-lock.yaml` or the installed package before relying on it. Read enough docs and examples to implement without guessing, and report any material uncertainty that remains.

## Task Start Documentation And Quality Check

At the start of every implementation, review, or investigation task, decide whether the task should also update durable project knowledge or verification surfaces. This is a required evaluation step, not a requirement to add churn to every diff.

**Maintain design principles when needed.** A design principle is a lasting rule that guides future choices in one part of the app. When a user decision or a repeated design problem reveals such a rule, record it without waiting for the user to ask again. Do this occasionally, when it would prevent future mistakes or settle a recurring design choice. Routine fixes do not need a new principle.

- State the general rule, where it applies, and a short reason. Describe the boundary future changes must respect, not the story of one bug or the steps of its fix.
- Put it beside the relevant behavior in the owning skill or README. Update an existing principle when possible. Link to it from entry points or review guidance when needed; keep one source of truth.
- Base it on agreed product decisions and verified system needs. Keep proposals labeled as proposals. Do not turn one special case into a rule for the whole app.
- Keep the set small. When a principle changes, replace or remove the old guidance instead of adding conflicting rules.

For substantial implementations across schema, backend, UI, or repository boundaries, load the user-level `goal-driven-planning-execution` skill by default. It is not in this repo: it lives in the user's skills folder (`~/.agents/skills`). The user does not need to repeat the workflow request. Keep its closing checks in the task plan: live Playwriter checks for affected app flows, independent correctness review, separate codebase-uniformity reviews, required checks, and updated docs. Create a goal only when the user explicitly asks for one. Small, clear edits do not need the full workflow.

Consider whether the work needs:

- Skill or README updates: update relevant `.agents/skills/**/SKILL.md`, skill references, `packages/**/README.md`, or playbooks when behavior, architecture, commands, workflows, integration details, or agent-facing guidance changes.
- New skills: create a focused skill when a new or newly important app area has repeatable workflows, business rules, tooling, or gotchas that future agents should load on demand. Prefer updating an existing skill when it already owns the domain.
- Tests: add or update the smallest focused unit test for changed business logic, serialization, validation, permissions, data transforms, or regression-prone edge cases when there is a natural public entrypoint. Use integration or browser coverage when the behavior only exists across modules or UI flows.
- Playwriter harness/docs: put broadly reusable browser primitives in `.agents/skills/app-playwriter-harness/scripts/`, route-specific workflows and selectors in `.agents/skills/app-playwriter-harness/references/`, and deterministic upload fixtures in `.agents/skills/app-playwriter-harness/assets/files/`. Do not create a separate app-level playbooks folder.
- Accessibility: for UI work, check keyboard access, focus order and management, semantic controls, accessible names and descriptions, form labels and errors, contrast, zoom/responsive fit, target size, and reduced-motion expectations. Fix obvious regressions in the same pass; see the automation-first bullet below for what is deferred by default.
- Automation first: UI work must make the state readable by Playwriter before anything else. Put the real text in the DOM (no text that only exists in CSS or in a screen-reader-only span), keep one stable attribute per state (`aria-current`, `aria-expanded`, `aria-label` with the full name, `data-*` for app states), and keep keyboard access. Do not add screen-reader-only structures (`sr-only` spans, `aria-describedby` chains, label-in-name work) unless the user asks for them. The accessibility bullet above still applies to what a screen reader shares with automation: roles, names, keyboard, focus.
- Observability and operations: update runbooks, log or metric expectations, environment variable docs, migration notes, or rollback guidance when deployment, background jobs, external services, or data repair workflows change.
- Security and privacy: document or test auth, authorization, secret handling, tenant isolation, user data exposure, and webhook or external-boundary behavior when those surfaces are touched.

In the final response, report the relevant docs and verification work. Mention a skipped category only when it was relevant to the task.

For a large Files import or cleanup, read the [import and recovery guide](.agents/skills/convex-admin-ops/references/large-file-imports.md) before writing a runner. It covers partial writes, byte checks, billing queues, safe trashes, and audit time limits. Keep the run's paths, hashes, receipts, current process state, and next command in one handoff file in the personal task folder. On resume, read that file first and verify its live assumptions. Do not restart completed uploads or weaken a failed check to make progress.

## System Spec Skills

Treat the core business-logic skill files under `.agents/skills/` as maintained system-spec documents for the product behavior they describe.

Current spec-style skills include:

- `.agents/skills/auth-system/SKILL.md`
- `.agents/skills/billing-system/SKILL.md`
- `.agents/skills/access-control/SKILL.md`
- `.agents/skills/organizations-tenancy/SKILL.md`
- `.agents/skills/quotas/SKILL.md`
- `.agents/skills/data-deletion/SKILL.md`
- `.agents/skills/ai-chat-agent/SKILL.md`
- `.agents/skills/channels/SKILL.md`
- `.agents/skills/files-agent-pending-updates/SKILL.md`
- `.agents/skills/files-editable-text/SKILL.md`
- `.agents/skills/public-api/SKILL.md`

When product requirements or business logic change, update the relevant spec skills in the same pass as the implementation so those files stay accurate.

- Do not leave a skill file describing stale behavior after you change the code or the intended product rules.
- If a change affects multiple domains, update every relevant spec skill, not just the first file you touched.
- Treat these skill files as the maintained description of how the system is supposed to work, not as optional follow-up documentation.

## Configuration Files

- [packages/app/convex.json](packages/app/convex.json) - Convex configuration
- [packages/app/tsconfig.json](packages/app/tsconfig.json) - TypeScript configuration for the app
- [packages/app/index.html](packages/app/index.html) - HTML entry point for Vite
- [packages/app/vite.config.ts](packages/app/vite.config.ts) - Vite development server configuration

# Product UX Principles

Files should feel like apps people already know. When an edge case has more than one sane behavior, look at what these apps do first:

- **Windows Explorer, macOS Finder, Linux file managers (GNOME Files):** the file tree, names, rename, copy and move, name clashes, path limits.
- **Dropbox, Google Drive:** uploads, sync, sharing, trash, storage limits, work that resumes after a restart.
- **Notion (and Google Docs):** documents, pages, embeds, comments.
- **OpenViking** (a file system for AI agents, source in `references-submodules/openviking`): read, write and manage permissions, restricted folders, name-only rows for denied items, and what an agent may delete.
- **Cloudflare Computer** (agent file system in Durable Object SQLite, source in `references-submodules/cloudflare-computer`): the agent's file tree, rename and move, folder listing order, read-only mounts.
- **agent-fs** (database and object store, source in `references-submodules/agent-fs`): roles per operation, share links, file versions with diff and revert.
- **grover** (database file system, source in `references-submodules/grover-vfs`): grants per folder path, versions, trash and restore.
- **TigerFS** (Postgres as files, source in `references-submodules/tigerfs`): file history and undo per user.
- **Mirage** (one shell over many services, source in `references-submodules/mirage`): which commands an agent may run, must ask for, or is denied. It hides denied paths; we do not (see "Locked, not hidden").

If they agree, do the same. If they disagree, pick the behavior most of them share, or the one that fits our product best, and write down the choice and the reason in the owning spec skill.

Rules for edge cases:

- **Keep what worked.** A partial failure must not throw away the parts that worked. A folder upload sends the files that fit and names each file that failed, with its reason (like Google Drive).
- **Do not block a whole action for one small broken part** when the reference apps do not. A copied document with a missing image still saves, and the image stays a link (like Notion and Google Docs).
- **Every refusal names the item and says how to fix it,** in plain words. Example: "…/leaf would have a path of 4,853 characters. Paths can have at most 1,024 characters. Shorten a folder name or move it higher."
- **Late is fine, wrong is not.** If an early check would have to read a whole folder (a scan, see "Reads must scale" below), accept the action and refuse later, at the step that already visits each item, naming the item. Linux `rename()` and the Dropbox desktop app work the same way.
- **Background work shows as a pause, not an error.** After a deploy or a restart, work resumes on its own (like Dropbox and Google Drive after an update).
- **One simple rule beats an exact patch.** Prefer a rule that users and code can both follow over a workaround for a short window. Example: a file is restricted once the background job has reached it. Until then it keeps its old access, for reads and writes. We accept this window and do not patch it by reading parent folders.
- **Locked, not hidden.** Everyone who can open a folder sees all of its items. An item they cannot open is a locked row: name, type, size and dates only. Opening it answers 403 / "Permission denied". Inside a locked folder every path answers the same 403, whether it exists or not. Recursive reads stop at locked folders and say "Permission denied". Do not bring hiding back: hiding made every full page need a per-reader index, and made service accounts need a per-row "user AND account" check. See "Locked, not hidden" in the `access-control` skill. Decided.
- **All-or-nothing only where callers expect it.** Each public batch route states its commit rule. `write-many` checks the whole body first; then each file saves on its own, a failed file fails alone, and the response lists every item. Routes that promise one atomic batch keep that promise. App flows keep what works.
- **Limits follow common systems and are explained.** Names have at most 255 characters, like every common file system. Paths have at most 1,024 characters, like macOS. A refusal states the limit.

Before you build user-facing behavior for an edge case, check the reference apps and say what each one does (with a source when you can). If the choice changes what users see, ask the user.

# Code guidelines and patterns

You must not use `any` to bypass TypeScript errors unless the user asks for it.

## Clean-slate development

This product is not in production. Build the current design directly instead of preserving obsolete behavior in the final code.

- For each breaking data or schema change, the user decides whether to erase existing data, migrate it, or mix both choices across explicit scopes. If the request does not decide and the outcomes materially differ, ask before coding. Do not infer that data is disposable only because the deployment is not production.
- Do not leave backward-compatibility branches, legacy parsers, dual reads or writes, optional old fields, version adapters, migration shims, or fallback routes in the final code unless the user explicitly requires ongoing rollout continuity.
- When the user chooses erasure, delete only the approved scope and regenerate current derived data instead of carrying compatibility code. When the user chooses migration, temporary compatibility code may exist only for the migration phases and should be removed after the migrated data is audited and the strict schema is deployed, unless the user asks to keep a replayable migration.
- A migration task ends with the schema and code as if the migration never happened: no field kept optional only for old docs, no migration definitions, runners or tests, no lenient reads, and no comments about the backfill. Clean up in the same task, right after the audit. Do not leave it as a follow-up. A field may stay optional only when a missing value has a real meaning in the final design, and its schema comment must say that meaning.
- There are two Convex deployments, and neither is production. `grand-finch-267` (cloud) is pre-production: the published site (GitHub Pages and Cloudflare) uses it, and plain `convex` commands and `pnpm run dev` target it through `packages/app/.env.local`. The self-hosted backend on this PC (Docker) is for day-to-day development. Reach it with `--env-file .env.self-hosted.local` or the `dev:self-hosted` and `convex:self-hosted` scripts. Runbook: [packages/app/convex-self-hosted/README.md](packages/app/convex-self-hosted/README.md). So "wait until prod runs the migration" is never a reason to keep compatibility code: once the migration has run and passed its audit on both deployments, it has run everywhere. Importing a fresh cloud export into the self-hosted backend also counts.
- For a full development reset that preserves every Clerk-backed account, load `dev-data-reset` and every supporting skill it requires. For selective keep/delete user scopes, load `convex-admin-ops` plus the owning domain skills. For plugin-only recovery, load `plugin-system`. Follow their readback gates rather than improvising deletion order.
- During the full `dev-data-reset` workflow, never delete a `users` doc whose `clerkUserId` is non-null. Use the data-only purge mode so the Clerk identity, profile, Polar customer/billing state, and default tenant remain attached to the same user doc. A selective cleanup may delete an explicitly named Clerk-backed user only when the user requests that exact scope and the admin/data-deletion rules are followed. Anonymous or non-Clerk users may be fully deleted.
- Rebuild plugin registry data from the current source repositories and trusted deployment secrets. Never scrape, print, log, or copy provider tokens from browser pages; use existing deployment environment values, provider-supported credential issuance, or explicit user-provided values.

## Trust application invariants

This app enforces many invariants in its public queries, mutations, routes, and other supported entrypoints, even when the schema allows other states.

- Before adding fallback or repair logic, name the real path that can break the producer/consumer contract: the mutation, query, route, background job, migration, or user action. Fix that producer.
- A state allowed by the schema alone does not justify repair code.
- Do not silently recreate pointers, memberships, or related records to mask a suspected violation unless the user asks for a repair or migration and there is a concrete product reason.

## Reads must scale: no scans

Design every read for 500k items in one folder and millions in one workspace. A read that a user or the agent waits on must cost about the same for a small folder and a huge one. Its cost may grow with the rows it returns, never with the size of the folder, workspace, channel, or a user's history.

Use at most 64 nested folders in Files tests and manual probes. Count the full path from the workspace root. This is the agreed test scope, not a new limit on users' files. Reduce older depth fixtures before running them. Do not block a feature or redesign access only for deeper synthetic trees. Keep large-folder and multi-page tests: folder depth and item count are separate concerns.

A scan reads rows only to drop them. These are all scans:

- `.filter()` or `filterWith` after an index range;
- a JS check after a read, or `take(N)` and then a check;
- a walk with a read budget;
- `.collect()` on a range that grows with user data;
- loading a whole list into the browser to search, sort, filter, or pick from it.

Rules:

- Keep shared facts in shared rows. Do not copy a whole shared catalog for every user to simplify filtering, pagination, or access checks. Per-user rows should represent actual user state, such as pending changes, explicit grants, or read positions. A pending view combines shared saved data with that user's changes.
- Before adding a derived index, state how its row count and update work grow with files, users, grants, and pending changes. Small references or counts can still multiply by files times users. Count the affected owners and descendants too; do not move an unbounded scan from reads into one write transaction.
- Before you build a read, name the index range that serves it. Put it in the plan. If the read shows drafts (the agent's bash tools, the Pending tab, the draft views), private pending nodes and pending moves must come from an index too.
- Do not fetch a page and drop rows to implement a filter, pending view, or access list. Fetching more pages until enough rows survive is the same scan, as is `.filter()` before pagination. The cases below are the only exceptions; a page-size limit alone does not make the candidate set small. Keep authorization checks; fix the query design rather than removing them.
- If no index can serve the read, stop before you write code. Tell the user the root problem and offer real options: add an index, cut the feature to what an index can serve, or move it to a search engine.
- Caps do not fix a scan. `maximumRowsRead`, `take(1001)`, read budgets, `truncated` flags, and "too broad" errors turn a slow read into wrong or missing results. Do not ship them as a stopgap.
- A scan is fine only when a limit enforced on write bounds the range (for example a per-role share limit), when the range is one small owned record (one file's version history), or in a background job no user waits on. Write that bound in a comment next to the read.
- Narrow approved exception: `find --content-type` may check current pending state and access after native candidate pages. MIME and folder predicates still use indexes. Keep every unfinished source and return a continuation even for an empty page. Total work can grow with matching candidates the caller cannot open; a page limit bounds one call, not the whole search. This does not permit saved catalog scans or per-user copies of shared files.
- Accepted exception: `find -mmin/-mtime` reads each readable restricted area by update time, newest first. With `-N` or `N` it may read and drop recent rows of the area outside the start folder; that work is bounded by recent writes, not by size. With only `+N` it reads by time only an area the start folder holds whole (an area inside it, or its own area when the start is that area's top), so it reads only matching rows; a start in the middle of an area walks that area in path order with a time check. A start folder opened only through Add people, or for a plugin whose account has a grant only inside an area, walks its folders instead, so it reads no row the caller cannot open. A guest gets Permission denied at the workspace root.
- Accepted exception: content (text) search filters after the search index. Its page shape can show only that some file the caller cannot open matches, never which one. Search returns a locked item only for a name or path match.
- Accepted exception: a list ordered or filtered by a custom field (the folder table's field sort and filter, and `files/query` in both modes) leaves out a row the caller cannot open, for every caller. Its place in the value order, or its match, would tell the value. A row that loses access during the page is left out the same way. Folders in a field-mode table are listed by name, locked ones too; custom fields sort and filter files only. See "Locked, not hidden" in the `access-control` skill.
- Accepted for now, review later: children listings in draft views (`ls`, `tree -L`, `find -maxdepth`) still read saved rows that the same user's own drafts hide (draft moves out, draft deletes), and draft places that their access checks drop. The cost grows with that user's pending changes in the folder, and no write limit bounds it. Check whether the saved stream can skip hidden rows as a range (a per-user index of hidden saved children) instead of reading them one by one. Details: "Known limit: hidden rows in children listings" in `.agents/skills/files-agent-pending-updates/SKILL.md`.
- Accepted for now, review later: Bash `meta search` can read every saved-file draft the user owns to check frontmatter, even for an exact search inside one folder. See "Known limit: Bash draft frontmatter search" in `.agents/skills/files-agent-pending-updates/SKILL.md`.
- Access never filters a list. Some lists still drop rows today; change each one when you touch it. A list returns locked rows instead of dropping them, and a recursive read stops at locked folders. One subject per request: never check two principals per row. Plugins use their personal pair's applied consent (see "Locked, not hidden" in the `access-control` skill).
- Prove it with a test. Put more non-matching rows inside the range than one page or read limit, and assert that the first page is full and correct. The test must fail on the scan version.
- UI lists (the folder table, the sidebar tree, the search box and the search palette, the pickers) show saved files only. Only the agent's bash tools, the Pending tab and the draft views read a user's drafts. See "Saved-only lists" in the `files-explorer-tree` skill.

The Convex guidelines explain the query mechanics: [.agents/skills/convex/references/additional-guidelines.md](.agents/skills/convex/references/additional-guidelines.md).

## TypeScript return types: prefer inference

Prefer inferred return types for ordinary local functions.

Exceptions (add an explicit return type when it helps):

- An interface or framework contract requires it.
- It breaks a TypeScript inference cycle.
- A public boundary benefits from a stable return contract.
- Inference is unstable or too wide and an annotation prevents regressions.

## TypeScript exports: export only public API

Use `export` only when a symbol is intentionally part of the module's public API because another module imports it now or is expected to import it soon.

- Keep helpers, types, constants, and other implementation details module-private when they are only used inside the same file.
- Do not export symbols "just in case" or to make local file organization feel cleaner.
- When in doubt, start module-private and add `export` later once there is a real cross-module use.

## External data validation

Treat data from outside the application process as `unknown`. Runtime-validate every consumed field before use; a TypeScript cast is not validation.

- Prefer Zod for structured HTTP responses, third-party callbacks, reused schemas, and shapes with several fields.
- Exception: code that `convex/files_yjs_load.ts` imports, which includes `convex/schema.ts` and `convex/functions.ts`, must not import Zod. That is the file open path. Removing Zod there cut the snapshot action from about 58ms to 27ms. Use a Convex validator with `validate` from `convex-helpers/validators` there. `scripts/convex-open-path-imports.test.ts` checks it. See "keep hot function modules' import graphs small" in the Convex guidelines.
- A small explicit local check is acceptable for a simple shape with one or two primitive fields.
- Validate that every field the application uses is present and has the expected runtime type.
- For verified vendor webhooks in Convex, keep the boundary validator loose as described in the Convex skill. Then validate every consumed field with Zod or a focused local check.
- Prefer `safeParse` when malformed input is a recoverable error.

## Convex function argument types

When a helper needs a Convex args object type, keep the type surface as small and local as the code needs.

- Prefer an inline object type when the helper only consumes a small body shape or a one-off subset.
- If a helper intentionally mirrors a generated registered function's full args shape (`api.foo.bar` or `internal.foo.bar`), use `FunctionArgs<typeof internal.foo.bar>`.
- If you need the result type from a same-file registered mutation, infer its awaited return type from `RegisteredMutation` instead of reaching into `_handler`.
- For same-file Convex calls that would otherwise trigger generated API circularity, keep the generated reference direct and cast only the awaited result. Follow the current pattern in `packages/app/convex/files_nodes_content.ts`.
- Do not use implementation details such as `_handler`, do not extract a separate validator just to get a type, and do not create a named args type unless a production API genuinely needs it.

Current same-file result pattern:

```ts
import type { RegisteredMutation } from "convex/server";

type finalize_file_content_materialization_Result =
	typeof finalize_file_content_materialization extends RegisteredMutation<
		infer _Visibility,
		infer _Args,
		infer ReturnValue
	>
		? Awaited<ReturnValue>
		: never;

const finalizationResult = (await ctx.runMutation(internal.files_nodes_content.finalize_file_content_materialization, {
	organizationId: args.organizationId,
	workspaceId: args.workspaceId,
	nodeId: args.nodeId,
	userId: args.userId,
	expectedYjsSnapshotId: header.yjsSnapshotDoc._id,
	expectedYjsLastSequenceId: header.yjsLastSequenceDoc._id,
	sequence,
	targetSequence: args.targetSequence,
	text: extractedText._yay,
	versionSnapshotAssetId,
	textSize: markdownByteSize,
	yjsSnapshotSize: snapshotUpdate.byteLength,
})) as finalize_file_content_materialization_Result;
```

## Test organization

Follow the existing test file's layout. When adding a new related group or reorganizing a section, use `describe("<function_name>")` blocks. Do not rewrap unrelated existing tests.

- Use one `describe(...)` per primary function or behavior under test.
- Keep individual `test(...)` names specific, but avoid repeating grouping that already belongs in the enclosing `describe(...)`.
- Follow nearby test names and grouping before introducing a different layout.
- Do not make regular runtime tests depend on Convex migration functions or `packages/app/convex/migrations.ts` entrypoints.
- If you need to verify a migration, add a focused migration-specific test for that migration instead of routing normal feature tests through migration APIs.

## When to add a test

Add a test only when it protects behavior that can break silently. Every new test is code to maintain.

A test is not a normal last step of a change. The default is no new test. Do not add one because a test file is nearby or because the change feels finished. Before you write one, name in one sentence the wrong behavior that could ship unnoticed. If you cannot name it, do not add the test.

- Add one for business rules, permissions, data transforms, validation, race conditions, and bugs you fixed (the test must fail with the fix off).
- Do not add one for text, labels, layout, class names, or a prop that is only passed through and shown.
- Add at most one test per new behavior. Do not test each branch of a simple condition.
- When a change renames or moves UI, update the existing tests that break. Do not add new ones for the same thing.
- When you edit a test file, delete the tests that fail these rules: text, label, or layout checks, repeats of another test, and tests that only exercise a mock.
- If you are unsure, do not add the test, and say in the final answer what you left untested.

## Test design

Avoid test-induced design damage. Do not reshape production code primarily to satisfy a testing style when that reshape makes the code less natural, more fragmented, or expands the module's public surface without a real product need.

- Do not extract a helper, create a new module, add dependency injection, or export a symbol only so a test can reach it in isolation.
- Let production design drive the test strategy. If a few lines of logic belong inline inside a single function or module, keep them there unless extracting them improves the production code on its own merits.
- Prefer testing through the public entrypoint or observable behavior of the owning module/component instead of reaching into implementation details.
- Use focused unit tests when the logic is already naturally separable, stable, and meaningfully reusable. Do not force separability just because a testing pattern prefers it.
- When isolated unit coverage would require unnatural seams, prefer a broader integration-style test that exercises the real code path.
- Treat exports as public API, not as test hooks. Keep implementation details private unless another production module genuinely needs them.
- Extract or modularize only when it improves readability, reuse, ownership boundaries, or domain clarity in the production code even if no test existed.

## In-source tests

When adding or editing an in-source test, use this guard:

```ts
if (process.env.NODE_ENV === "test" && import.meta.vitest) {
	const { describe, expect, test } = import.meta.vitest;
	// tests...
}
```

- The `process.env.NODE_ENV === "test"` check must come first. Vite statically replaces `process.env.NODE_ENV`, so production builds strip the whole block. Checking only `import.meta.vitest` is not enough: the test code would ship as dead weight in frontend bundles, and in `convex/` and `server/` code esbuild must erase the block before Convex analyzes the bundle.
- `includeSource` in [packages/app/vitest.config.ts](packages/app/vitest.config.ts) controls which files are scanned for in-source tests: `src/**`, `convex/**`, and `server/bash.ts`.

Use tab indentation for `.ts`, `.tsx` and `.css` files.

## Comments that explain code

Before finishing a code change, you MUST evaluate whether comments would help the next reader. Use short comments to explain requirements, edge cases, constraints, or design choices that are hard to infer from the code. A change may need no new comments. Make this judgment without waiting for the user to ask, and update stale comments in the changed code.

A comment is often useful when the code:

- Encodes a **product/business rule** not obvious from names (precedence, ordering, lifecycle, plan/role gating, quotas, tenancy).
- Has a **non-obvious "why"** — a trade-off, a deliberate choice over the obvious alternative, or a constraint from an external system (Convex, Clerk, Polar, Liveblocks, Yjs, browser).
- Relies on a **cross-module/cross-runtime contract** not visible locally (producer/consumer invariant, SSR/browser boundary, Convex action contract).
- Has a **framework gotcha** (React Compiler memoization, `try/catch/finally` lowering, Tiptap CSS injection, Yjs lifecycles, race/idempotency ordering).
- Is a **migration shim or two-phase rollout** that should be removed later — say so.
- Has **business-rule branches** in a long function — add short branch-boundary comments instead of narrating every line.
- Intentionally **skips an obvious defensive check** because of a trusted invariant (see "Trust application invariants").

Skip comments that restate the code, narrate trivial flow, or document self-evident functions.

Place comments for control-flow branches and loops immediately before the `if`, `else if`, `else`, `for`, or `while` block they explain, rather than as the first line inside the block, so the comment remains visible when the block is collapsed in the IDE.

Preserve and update existing product-requirement comments when refactoring; a stale comment is worse than none.

Use imperative second-person voice ("Keep...", "Use...", "Guard...") rather than descriptive narration ("Keeps...", "Uses...", "Guards..."). Skip this for doc-style prose where it would be unnatural.

```ts
// ✅ Good
// Keep one cleanup task per file and replace the older scheduled run whenever the file changes.

// ❌ Bad
// Keeps one cleanup task per file and replaces the older scheduled run whenever the file changes.
```

### Comment wording: plain language

Write comments and JSDoc for a reader who is not an eloquent native English speaker and does not have the whole module context in mind. Keep commenting the "why" (see above), but say it in plain language.

- Use short sentences with a plain subject-verb-object shape. Split a multi-fact sentence into separate sentences instead of chaining facts with semicolons, colons, or em-dashes.
- Use simple everyday words: "delete" over "reclaim"/"drain"/"sweep", "files" over "objects", "never happened" over "was lost" — unless the technical term is the precise domain term the code also uses.
- Name the actor and the action instead of a compressed noun phrase: "the publish records the keys it is about to write", not "durably record the exact keys".
- Spell out cause and effect as a small story: "If X crashes between A and B, Y would happen. So we do Z." The reader should not have to reconstruct the failure scenario from one packed clause.
- Do not invent shorthand or metaphors ("crash-shaped exit", "yanked out from under", "the overflow rides the continuation").
- Do not assume the reader knows what a referenced mechanism does; give one short clause of context ("the cron fallback picks this attempt up again after the deadline").
- Plain does not mean longer. Keep comments concise by dropping asides that are already explained at the site where they matter, not by compressing sentences.
- Split a comment of more than about three lines into short paragraphs, one idea each, with an empty comment line between them. A long comment without breaks reads as an unreadable block of text. The same applies to doc and skill paragraphs.

```ts
// ✅ Good
// If the publish crashes between the uploads below and registration, the uploaded files must
// not stay in the bucket forever. So before the first upload, one mutation records the exact
// keys and schedules their cleanup.

// ❌ Bad
// A crash between the uploads below and registration must not orphan bucket objects: durably
// record the exact keys and schedule their cleanup in one mutation before the first put.
```

### JSDoc layout

Use multi-line JSDoc by default, even when the text is one sentence. The extra space makes the documented symbol easier to find and review.

```ts
/**
 * Explain the symbol in plain language.
 */
```

Use a single-line JSDoc only when it is a very short label and the compact form makes a tight group of small symbols easier to scan. Do not use a single line for a reason, lifecycle, constraint, warning, or any text that may wrap. When unsure, use the multi-line form.

### Vertical spacing and code chunks

Use one empty line between different logical chunks of code. Examples of chunks are configuration, validation, reads, calculations, writes, and the final result.

Keep statements together when they complete one small step. For example, keep an environment-variable guard with the constant it validates. Do not add an empty line after every statement.

Before finishing an edit, read each changed area with its nearby code. Check that empty lines make the steps easy to see and that no dense block hides a change of purpose. A formatter cannot make this judgment for you.

## Global DOM ids: `AppElementId` + `satisfies`

When selecting a DOM element by a global static id (non-dynamic id), the id must be declared in `AppElementId` and used with `satisfies AppElementId` at the call site.

- Add every global static id to `packages/app/src/lib/dom-utils.ts` in `AppElementId`.
- Use `"some_id" satisfies AppElementId` when calling DOM APIs (for example `document.getElementById(...)`).
- Do not use raw string literals for global static ids without `satisfies`.
- Dynamic/runtime-generated ids are excluded from this rule.
- For component-owned `data-*` attributes, model the keys with a dedicated `ComponentName_CustomAttributes` type and validate key usage with `satisfies keyof`.

```ts
// ✅ correct
const rootElement = document.getElementById("root" satisfies AppElementId);

// ❌ incorrect
const rootElement = document.getElementById("root");
```

## Errors as values (`Result`) pattern

Use `Result` from `packages/common/src/errors-as-values-utils.ts` for recoverable errors.

```ts
return Result({ _yay: value });
return Result({
	_nay: {
		name: "nay",
		message: "Error while doing something",
		cause: error,
	},
});
```

Internal and server-only Results may keep diagnostic `cause` values. At a public Convex boundary, `_nay` must match the function's `returns` validator. With `v_result(...)`, do not return an arbitrary `cause`; put API-safe cause details in validated `_nay.data`. A custom validator may expose a validated API-safe `cause` shape when the public contract needs it. Keep server-only details in logs or internal Results.

Handle both branches. Bubble `_nay` at the same abstraction layer when possible. If the boundary cannot bubble it, show a documented user-facing message or log it with context. Never ignore it.

```ts
const result = await doStep();
if (result._nay) return result;

const value = result._yay;
```

Bubble the Result itself, as above. Do not rebuild it with `Result({ _nay: result._nay })`: the new Result can lose the literal names in `_nay.name`, so a caller's check for a refusal name such as `read_only` looks unreachable to TypeScript while it still runs.

### Full-run concurrent Result aggregation (`Result_all` + `Promise.all`)

Use `Result_all(await Promise.all(...))` when expected failures are fulfilled `Result` values and all concurrent tasks may finish before their results are combined. An `_nay` value does not end `Promise.all` early or cancel other tasks. If a task rejects unexpectedly, `Promise.all` rejects early, but the other started tasks keep running. Do not add a shared `nayResult` variable inside concurrent tasks and call it fail-fast; all tasks have already started, and the guard neither ends `Promise.all` early nor cancels work.

```ts
const results = Result_all(
	await Promise.all(
		items.map(async (item) => {
			const value = await findItem(item);
			if (value === null) {
				return Result({ _nay: { name: "nay", message: "Item not found" } });
			}

			return Result({ _yay: value });
		}),
	),
);

if (results._nay) return results;

const values = results._yay;
```

### Throwing at exception boundaries

Outside Convex, when a boundary must throw, use a stable operation message and pass `_nay` as `cause`. In Convex code, follow the `convex_error` rules in the Convex skill.

Do not throw raw `_nay.message` merely to preserve diagnostic details. Throw it directly only when the producer defines it as API-safe and user-facing, and the receiving interface intentionally uses `Error.message` as its public command or adapter contract.

```ts
if (result._nay) {
	throw new Error("Failed to create file", {
		cause: result._nay,
	});
}
```

### Message and log string format

Keep expected domain/API messages such as `Unauthenticated`, `Unauthorized`, `Not found`, and `Permission denied` stable. Use `Failed to ...` or `Error while ...` for operation-wrapper messages. Do not put `[OwnerSymbol.operation]` in `_nay.message` or thrown error messages. Put volatile details in `cause` or structured metadata.

Prefix non-Convex log messages with `[OwnerSymbol.operation]`. Convex already adds function/runtime context, so do not add owner tags there. Keep log text stable, put errors and ids in structured metadata, and do not use `.catch(console.error)`.

### Promise error-handling style

In UI promise handlers, handle expected `_nay` values with user feedback or contextual logging, then return. Reserve `.catch(...)` for unexpected rejections:

```ts
someAsyncOperation()
	.then((result) => {
		if (result._nay) {
			console.error("[OwnerSymbol.operation] Failed to perform operation", {
				error: result._nay,
				...context,
			});
			return;
		}

		// success path
	})
	.catch((error: unknown) => {
		console.error("[OwnerSymbol.operation] Unexpected async error", {
			error,
			...context,
		});
	});
```

Show `_nay.message` only when the producing boundary defines it as user-facing or API-safe; otherwise show a stable fallback and keep details in contextual logs.

## Consistency requirement (same-author rule)

Match the local file and nearby modules. Changes should look like the same person wrote the surrounding code. Use the conventions below only when local code does not already decide the style. Do not introduce a new pattern unless the user requests it or correctness requires it.

### Owner colocation

Keep each component's `*_ClassNames`, `*_Ref` when present, `*_Props`, component, and paired selectors together. Keep sibling and extracted component contracts with their exact owner; do not centralize several owners in a shared types or CSS-contract block.

When extracting or renaming an owner, rename its `*_ClassNames`, `*_Ref`, `*_Props`, region label, and paired selectors together.

Example when the file already uses regions:

```tsx
// #region item selected
type FooItemSelected_ClassNames = "FooItemSelected" | "FooItemSelected-label" | "FooItemSelected-description";

type FooItemSelected_Props = {
	label: string;
	description: string;
};

const FooItemSelected = memo(function FooItemSelected(props: FooItemSelected_Props) {
	const { label, description } = props;

	return (
		<div className={cn("FooItemSelected" satisfies FooItemSelected_ClassNames)}>
			<span className={cn("FooItemSelected-label" satisfies FooItemSelected_ClassNames)}>{label}</span>
			<span className={cn("FooItemSelected-description" satisfies FooItemSelected_ClassNames)}>{description}</span>
		</div>
	);
});
// #endregion item selected

// #region item selectable
type FooItemSelectable_ClassNames = "FooItemSelectable" | "FooItemSelectable-label" | "FooItemSelectable-description";

type FooItemSelectable_Props = {
	label: string;
	description: string;
	onSelect: () => void;
};

const FooItemSelectable = memo(function FooItemSelectable(props: FooItemSelectable_Props) {
	const { label, description, onSelect } = props;

	return (
		<button type="button" className={cn("FooItemSelectable" satisfies FooItemSelectable_ClassNames)} onClick={onSelect}>
			<span className={cn("FooItemSelectable-label" satisfies FooItemSelectable_ClassNames)}>{label}</span>
			<span className={cn("FooItemSelectable-description" satisfies FooItemSelectable_ClassNames)}>{description}</span>
		</button>
	);
});
// #endregion item selectable

// #region item
type FooItem_Props = {
	item: {
		label: string;
		description: string;
		isCurrent: boolean;
		onSelect: () => void;
	};
};

const FooItem = memo(function FooItem(props: FooItem_Props) {
	const { item } = props;

	return item.isCurrent ? (
		<FooItemSelected label={item.label} description={item.description} />
	) : (
		<FooItemSelectable label={item.label} description={item.description} onSelect={item.onSelect} />
	);
});
// #endregion item
```

```css
@layer components {
	/* #region item selected */
	.FooItemSelected {
		display: grid;
		gap: 4px;
	}

	.FooItemSelected-label {
		font-weight: 600;
	}

	.FooItemSelected-description {
		opacity: 0.8;
	}
	/* #endregion item selected */

	/* #region item selectable */
	.FooItemSelectable {
		display: grid;
		gap: 4px;
	}

	.FooItemSelectable-label {
		font-weight: 600;
	}

	.FooItemSelectable-description {
		opacity: 0.8;
	}
	/* #endregion item selectable */
}
```

`FooItem` owns no DOM node, so it has no `FooItem_ClassNames` or paired CSS selectors.

### Region organization

Use regions only when the user requests them or the file already uses them.

- Preserve existing region markers, casing, and ordering. Put new code in the nearest relevant region. Leave existing nested regions unchanged unless the task reorganizes them, but do not create a nested region. Do not duplicate labels. When local style does not decide, use a concise lowercase label.
- Keep each component owner's `*_ClassNames`, `*_Ref` when present, `*_Props`, component, and paired CSS selectors together. Do not create catch-all helpers, types, constants, or components regions; keep supporting code with the nearest concrete owner.
- Matching TSX and CSS sections must use the same label. A label does not need to exist in both files when there is no corresponding code or CSS.
- Use plain comments for small groupings inside a component instead of adding regions.

### Effect placement inside components

When local style does not already decide placement, keep `useEffect` hooks below local functions/handlers and above the JSX return.

- Prefer ordering as: state/derived values -> local functions/handlers -> `useEffect` hooks -> `return (...)`.
- Avoid scattering `useEffect` between unrelated declarations unless the user explicitly requests that layout.

### Pure helpers outside components

Declare a helper at module level when it reads nothing from the component: no props, state, refs, context, or other hook values. Keep a function inside the component only when it needs that scope.

- A module-level helper needs no `useFn`, `useCallback`, or `useMemo`, and the React Compiler has no work to do for it. A function declared inside the component is re-created and re-checked on every render even when nothing about it can change.
- Place it with its owner: inside the owner's region when the file uses regions, otherwise at module level above the component that uses it.
- Do not move a function out when the only way to do it is to pass the component scope back in as several arguments. That trades one cheap closure for a wider signature at every call site.

## React Compiler: avoid try/catch/finally blocks

In code compiled as a React component or hook, the React Compiler can have issues lowering `try { ... } catch { ... } finally { ... }`, especially with `finally`. Prefer the existing pattern:

- Use an `async (/* iife */) => { ... }` IIFE when async component or hook logic needs chained error handling or cleanup.
- Do not add `void` automatically to an unawaited Promise. If local style uses `void` to mark a deliberately discarded Promise value, use it only for that purpose. Never use it when returning, awaiting, or yielding the Promise. `void` does not handle rejection or change Promise execution.
- Handle errors with `.catch(...)` and cleanup or state resets with `.finally(...)`.

## Casing

Match the file's established names first. Use these defaults only when local code does not decide:

- Root-level value symbols use `snake_case`. File constants may use `SCREAMING_SNAKE_CASE` when nearby constants do. React context objects use PascalCase.
- Public values may add a short `snake_case` namespace when it improves import-site clarity, for example `ai_chat_MODEL_IDS` or `files_parse_markdown_to_html`. Do not repeat the feature path in private names.
- Classes, interfaces, type aliases, and enums use PascalCase for the type-like part. A public type may add a `snake_case` namespace, for example `ai_chat_ModelId`.
- Declarations owned by one component, hook, class, or utility may use `OwnerSymbol_Descriptor`, for example `FileEditorDiff_Props` or `useAutoScroll_Props`. Use this only when the owner link helps.
- Keep the owner itself as one PascalCase or hook name. Put `_Descriptor` after the complete owner: `FileEditorDiffInner` and `FileEditorDiffInner_Props`, not `FileEditorDiff_Inner`.
- React components and React context objects use PascalCase. Hooks use `useXxx`; the first character after `use` must be uppercase for React tooling.
- Function-local names should match nearby code. Use camelCase when there is no local pattern.
- Preserve established external API names such as `randomUUID` and browser methods.

```ts
const cache_by_storage_key = new Map<string, unknown>();
type OpenTabRecord = { id: string; title: string };

export const ai_chat_MODEL_IDS = ["gpt-5.4-nano", "gpt-5.4-mini", "gpt-5.6-luna", "gpt-5.6-terra"] as const;
export type ai_chat_ModelId = (typeof ai_chat_MODEL_IDS)[number];

type FileEditorDiff_Props = { fileId: string };
type useAutoScroll_Props = { enabled: boolean };
function useAutoScroll(props: useAutoScroll_Props) {
	return props.enabled;
}

function example() {
	const processedResult = processData();
	const handleSelect = () => processedResult;
	return handleSelect();
}
```

## Names and vocabulary

Name each symbol for what it holds or does now, not for what it held before. Use concrete nouns; do not invent umbrella terms like `data`, `state`, `handler`, `manager`, or `thing` when listing the real nouns is clearer. Do not keep two names for one thing (a local alias that only renames a prop or a value).

- When a change alters what a parameter, field, or variable holds, rename it in the same diff. A `parentId` that becomes a search anchor is now `finishMessageId`; a `fresh` list of message docs is now `finishedMessages`.
- When a change alters behavior, sweep the touched modules for words that describe the old behavior: symbol names, comments, JSDoc, schema notes, tool prompts, user-facing strings, and test names. A flag that no longer gates anything must not keep a doc that says it does.
- User-facing and model-facing strings are behavior. Changing what the code does means updating those strings and their tests in the same diff.
- Keep names that match a cited external source (a borrowed pattern keeps its published terms) and names that mirror their owning API (a boolean for `thread_run_begin` reads as `begun`). Consistency with the cited source or owner beats local synonyms.

## IIFE

Mark new IIFEs with an `/* iife */` comment so readers can spot them.

```ts
const next_id = ((/* iife */) => {
	let currentId = 0;

	return function next_id() {
		currentId += 1;
		return currentId;
	};
})();
```

## Lazy singletons

Use an IIFE that returns a getter when a singleton must be created only on first use.

The IIFE can return a named function with the same name as the assigned symbol to improve the debugging experience.

```ts
const get_singleton = ((/* iife */) => {
	function value() {
		return { someValue: "someValue" };
	}

	let cache: ReturnType<typeof value> | undefined;

	return function get_singleton() {
		return (cache ??= value());
	};
})();
```

### Parameterized functions with memoization

For functions that take parameters and you want to memoize results based on those parameters, use a `Map` to cache results keyed by the input parameters.

The pattern follows the same structure as lazy singletons, but uses a `Map` for caching multiple results:

```ts
type DocumentKind = "markdown" | "plain-text";

const get_document_parser = ((/* iife */) => {
	function value(kind: DocumentKind) {
		return create_document_parser(kind);
	}

	const cache = new Map<Parameters<typeof value>[0], ReturnType<typeof value>>();

	return function get_document_parser(kind: DocumentKind) {
		if (cache.has(kind)) {
			return cache.get(kind)!;
		}

		const result = value(kind);
		cache.set(kind, result);
		return result;
	};
})();
```

**Key points:**

- The `value` function accepts the same parameters as the returned function
- For new memoization caches, prefer naturally bounded keys or add cleanup/eviction. Do not copy an existing unbounded cache without checking its input lifetime and growth. A literal union is an ideal bounded key. For multiple primitive inputs, use nested maps or a stable serialized key. Object and tuple keys compare by reference, so use them only when callers reuse the same object identity.
- Cache type uses `ReturnType<typeof value>` for type safety
- Check cache membership, not value truthiness, so cached falsy values still work

## Zustand stores

This repo uses Zustand for client-side state.

When you create or update a Zustand store, match the nearest existing store:

- Complex stores may use an IIFE to keep the raw store private and attach actions with `Object.assign(store, { actions: { ... } })`.
- Tiny stores may export `create(...)` directly and use `useXxx.setState(...)` at call sites.
- A store IIFE runs immediately. Do not describe it as lazy unless it returns a getter that creates the value on first use.

Before implementing a new store, read these examples and match their local style:

- [packages/app/src/lib/app-global-store.ts](packages/app/src/lib/app-global-store.ts) for a tiny direct store
- [packages/app/src/hooks/ai-chat-controller.tsx](packages/app/src/hooks/ai-chat-controller.tsx) for an IIFE store with attached actions

```ts
// Tiny store
export const usePanelStore = create(() => ({ isOpen: false }));
usePanelStore.setState({ isOpen: true });

// Store with an owned action API
export const useSelectionStore = ((/* iife */) => {
	const store = create<{ selectedId: string | null }>(() => ({ selectedId: null }));

	return Object.assign(store, {
		actions: {
			clear() {
				store.setState({ selectedId: null });
			},
		},
	});
})();
```

## No index barrels

- Do not create app-owned `index.ts`, `index.tsx`, or `index.js` files whose purpose is re-exporting other modules.
- Always import from concrete files and export from the component file directly.
- Prefer named exports. Do not add `export default` unless a framework, runtime API, or build tool strictly requires it.
- Treat default exports as banned by default. If you use one for a technical reason, keep the reason explicit and local to that integration point.
- TanStack Router may require route files named `index.tsx`; these are route modules, not barrels. Keep their required named `Route` export instead of adding a default export.
- Example: import from "./components/ui/button.tsx" or export from "./button.tsx"; do not add a directory-level index.
- Existing runtime-boundary bridge modules are allowed when they expose a deliberate cross-runtime API.

# React components

## React Compiler

Vite runs the React Compiler over app source. The compiler may reuse values and functions when their inputs are unchanged. Keep render logic pure and idempotent; do not rely on a value being recomputed or on its identity changing on every render.

### Memoization

- Do not add `useMemo` or `useCallback` only to reduce recomputation or stabilize identities.
- Add them only for a concrete semantic contract, such as a non-React API that stores an identity. Leave a short comment explaining the contract.
- In a closure, do not reach a value that can be `undefined` with a non-null assertion (`shareState!.callerUserId`). The `!` disappears in JavaScript, and the compiler reads that path on every render to check its cache, so the render throws while a query is still loading. Pass the loaded value in as an argument instead. Tests that always mock loaded data do not catch this.
- Do not read or mutate `ref.current` during ordinary component render. Keep audited infrastructure exceptions such as `useLiveRef` local; do not copy that pattern into feature components. Use state when a change must rerender. Use module-level keyed storage only for non-reactive values with complete scope keys and a clear cleanup policy.

### Component declaration style

For new or edited app-owned components, use a memoized named function expression. Export the component only when it is part of the module's public API:

```tsx
export const MyComponent = memo(function MyComponent(props: MyComponent_Props) {
	const { className, ...rest } = props;
	return <div className={className} {...rest} />;
});
```

Use `const` instead of `export const` for a module-private component. Propsless components omit the parameter. Components with attached static exports use the `Object.assign(memo(function Component(...) { ... }), { ... })` pattern described below. Preserve framework, vendor, or established local component patterns when they require another shape.

### Effects

This repo disables `react-hooks/exhaustive-deps` and enables the React Compiler's `automatic-effect-dependencies` rule. That is not permission to accept stale closures:

- Make every effect react to each semantic value it reads. Do not omit a value only to suppress reruns.
- Evaluate dependencies with React Compiler semantics. Prefer the derived semantic value the effect reads over adding all of that value's upstream inputs.
- Do not add object or function identity dependencies only as stability guards. Add one when a concrete external API stores or compares that identity.
- Do not use an effect to keep derived state in sync. Compute derived values during render.
- Use effects for real external work: subscriptions, timers, imperative DOM APIs, and bridges to non-React code.
- Question every new `useEffect`, `useMemo`, and `useCallback` during review.

### Error boundaries

Prefer TanStack Router's `CatchBoundary` for app UI subtrees. Follow `packages/app/src/components/ai-chat/ai-chat.tsx`: provide `errorComponent`, `onCatch`, and `getResetKey`, and keep the fallback local to the feature.

Make `getResetKey` change when the subtree's owning identity changes, such as the selected thread or branch anchor, so the boundary can recover for the new subtree.

## Event-driven, centralized UI logic

- Update state from explicit user or system events instead of sync effects.
- Keep data fetching, mutations, and integration work in a stable route, container, or controller owner. Keep leaf components mostly presentational.
- Prefer `useConvex()` for one-off imperative writes. Match an existing `useMutation` or `useAction` pattern when a stable hook result belongs to the component or controller lifecycle.
- Pass children the data and callbacks they need. Do not pass query arguments or recreate owner contexts in leaves.
- Reset local state with a key/remount or an explicit initial value instead of a store-to-leaf sync effect.

## Props pattern

- Accept one `props` parameter and destructure it on the first line. Do not destructure in the signature.
- Omit the parameter and props type for a propsless component.
- Match the local style. Prefer arrow functions for new local helpers and handlers.
- Do not use `React.FC` or anonymous top-level component functions.
- Match the owner's existing prop order. For a new API with no local pattern, prefer `ref`, `id`, `className`, `style`, other data, callbacks, named slots, and `children` last. Keep `...rest` last.
- Use `on*` for event notifications. Use imperative names such as `set*` or `create*` when a callback represents a command. Render functions and getters may use `render*` or `get*` names.
- Prefer structured data and callback props for feature-local components. Use broad `ReactNode` slots only when caller-controlled composition is the goal.

### Strict props by default

Props are required unless omission is part of the intended behavior. Do not add optional props or silent defaults for convenience, compatibility, or speculative use.

Model intended absence explicitly with `T | null` or a discriminated union. Low-level reusable primitives may use optional props when they have clear defaults and a small stable API.

## Component styles

For font sizes and text colors, follow the design principles in [.agents/skills/ui-design/SKILL.md](.agents/skills/ui-design/SKILL.md). Readability comes first: main text is 16px, no sentence below 15px, nothing below 13px, and only the main text is bright.

### Class contracts and ownership

- Give each rendered component one `<ComponentName>_ClassNames` union for every class string it owns.
- Include a root class equal to the component name. Slot and modifier suffixes use kebab-case, for example `MyButton-icon-wrap` and `MyButton-variant-default`.
- Validate component-owned class literals at the use site with `satisfies ComponentName_ClassNames`.
- Keep each owner's declarations in this order: `*_ClassNames`, `*_Ref` when present, `*_Props`, then the component.
- A chooser and each rendered variant are separate owners. A chooser with no DOM node may omit `*_ClassNames`.
- When extracting JSX, rename the classes and matching selectors to the new owner in the same change.
- Use another owner's class only for intentional style reuse or cross-component targeting. For style reuse, apply both the local identity class and the reused class and validate both contracts.
- When reusing another owner's class contract, confirm that owner's CSS is loaded. If it is not, make that dependency explicit or move the shared rules to a shared stylesheet.

### TSX and CSS pairing

A component module that uses vanilla CSS owns a paired file with the same base name and imports it directly. When extracting a component to a new module, move its selectors to the new paired CSS file.

- Do not import an unrelated component's CSS file to style a new component.
- Put intentionally shared/global styles in an explicit shared or global stylesheet.
- When paired TSX and CSS sections use regions for the same owner, use the same label. Do not add empty matching regions when one side has no content.
- Keep selectors with the component that owns the DOM. Do not leave extracted child selectors in the old root region.

### CSS layers and selectors

- Use `@layer components` for feature and route styles.
- Use `@layer common_components` for reusable `My*` primitives and other shared UI components.
- Keep one component's selectors together: base, owned slots, modifiers/states, then contextual overrides.
- Prefer modern nesting for owned pseudo-classes, slots, states, and modifiers. Flatten selectors for shared/global rules or intentional cross-component relationships.
- Keep specificity low. Do not fix layer problems by escalating selectors.

### CSS properties and units

- Group related properties with empty lines: box model, layout, spacing, typography, visuals, then transitions/animations.
- Prefer logical alignment keywords `start` and `end` over `flex-start` and `flex-end`.
- For new styles when local code does not decide, prefer `px` for component sizing and spacing and `rem` for typography. Avoid new `rem` or `em` sizing and spacing unless the local module or the user requires it.
- Add layout or paint containment only for a measured need and after checking clipping, portals, sticky elements, and subgrid behavior.

### CSS comment layout

Write the same "why" comments the TypeScript rules above ask for, in one layout. Start the text on the `/*` line, align every later line three spaces past the indent so it sits under that text, and close with ` */` at the end of the last line. Keep the whole comment inside the 120-column print width; a comment that outgrows it gets one more wrapped line, never a longer one.

```css
/* Keep the text on the opening line. Later lines line up under it, and the comment
   closes on the last line of text. */
```

Do not put `/*` or `*/` alone on its own line, and do not prefix the lines with `*`. A one-line comment stays on one line.

### Color and themes

The custom `--color-base-*`, `--color-fg-*`, `--color-accent-*`, `--color-green-*`, and `--color-red-*` scales are complete `oklch()` values in `packages/app/src/app.css`. Use them directly with `var(...)`; do not wrap them in `hsl()`.

The base and accent families also have `-alt-` scales. Check `packages/app/src/app.css` for exact names and ranges before choosing one.

The app theme provider supports `light`, `dark`, and `system` and applies a root `.light` or `.dark` class. For new or edited app-owned component theme behavior, use class-scoped overrides such as nested `.dark &`. Do not add `@media (prefers-color-scheme: dark)` because it ignores an explicit user theme. When touching an existing media-query override, migrate it when that rule is in scope.

The app uses the Palazzo style. The light theme is the default (`:root`), and the dark theme is the `.dark` block. The `.dark` block swaps every step of the numbered palette, and each step keeps its role in both themes: low `base-1` numbers are the page, higher numbers are hover, selected, and lines. Foreground scales move from dim to strong, and fg-11 is the main text. So a component written with the scale needs no theme override. Check existing nearby use before adding a shade.

Write a rule for the light theme first. When a value must differ in the dark theme (a gradient, a bevel line, a shadow color), repeat only that property in a nested `:where(.dark) & { … }` block. Do not add an `--app-*` variable only to switch a value between themes. The one exception is the `--app-shadow-*` tokens: a shadow used by more than one component is a token, and each token is one exact shadow. The Palazzo rules (fonts, rounded corners, gradients, bevels, shadows, marble, ornaments) live in "Palazzo style" in [.agents/skills/ui-design/SKILL.md](.agents/skills/ui-design/SKILL.md).

### Interaction states and child elements

- Use nested `:disabled`, `:focus-visible`, `:hover`, and `:active` states.
- Keep keyboard focus visible. Do not remove outlines without an equivalent focus affordance.
- Use low-specificity semantic child selectors. Prefer owned slot classes when the child has a stable role.
- Respect reduced-motion expectations for non-essential animation.

### Scrollbars

The app has one scrollbar standard: every scrollbar is dim by default, and a tagged scroll container's scrollbar brightens while the pointer hovers the container or focus is inside it. The tokens are `--app-scrollbar-thumb` and `--app-scrollbar-thumb-active`, and the shared rules live in `@layer base`, both in `packages/app/src/app.css`. Keep the referenced scale entries in sync with the Monaco `scrollbarSlider.*` colors in `packages/app/src/lib/app-monaco-config.ts`; that static theme cannot read the `var()` tokens.

- Tagging is manual. Tag every scroll container that the user hovers on its own (a page or panel, a code block, a table wrapper, a toolbar, a list in a card) with `"app-scrollable" satisfies AppClassName` inside `cn(...)`. The union lives in `packages/app/src/lib/dom-utils.ts`.
- Symptom of a missing tag: the bar copies its tagged parent. It brightens while the pointer is anywhere in the parent, and stays dim while the pointer is on the container itself. The other cause is a component-layer `scrollbar-color` that overrides the shared rules (see the last bullet).
- Do not tag small scroll containers that are not a hover target (composer inputs, small transient lists). The innermost tagged scroll container wins, so tagging a small one inside a chat panel or page would keep the scrollbar the user actually cares about dim while it does overflow. A toolbar or tab strip whose overflow scrollbar the user can reach (for example `.FileNodeViewToolbar`) may be tagged.
- A tagged container only takes the highlight while it really overflows. `app_scrollbar_install` in `packages/app/src/lib/app-scrollbar.ts` adds `app-scrollable-fits` to a hovered or focused container whose content fits, and the app.css guards skip marked containers. So a bar-less card in the chat no longer dims the chat panel scrollbar under the pointer. Only the install adds that class. Component code never adds it, and only a container with its own `scrollbar-color` (see the last bullet) reads it in CSS.
- An untagged scroll container follows the current color of its nearest tagged ancestor: dim by default, bright while that ancestor is highlighted. This is intended — the chat composer's own scrollbar brightens together with the chat panel while typing there. Pin a bar with `scrollbar-color: var(--app-scrollbar-thumb) transparent` when it must stay dim even then. `scrollbar-width: none` stays the opt-out for a surface that must hide its scrollbar.
- Do not write another per-component `scrollbar-color`, with one exception: a tagged container that needs a painted track (see `.FileNodeViewToolbar`). A component-layer `scrollbar-color` beats the shared rules in `@layer base`, so that container repeats the hover and focus-within rules with its own track color and skips `.app-scrollable-fits`.

### Read-only text blocks

A read-only block that takes focus (`role="textbox"`, `aria-readonly`, for example `TextMonospaceBlock` and `DiffMonospaceBlock`) shows a dim focus ring on any focus, mouse or keyboard. The ring tells the user that Select All stays inside the block. Keep the standard 2px ring size and only set `outline-color: var(--app-readonly-focus-ring)` (token in `packages/app/src/app.css`). Do not use the bright editable-input ring, because it makes the block look editable. When the block scrolls inside a wrapper, put the ring on the wrapper.

### Component CSS variables

Model component-owned custom properties with `<ComponentName>_CssVars`. Merge defaults before the caller's `style` so the caller can override them. Match the custom-property spelling already used by the component.

Prefer class variants over custom positioning. Add a CSS variable only when runtime values genuinely need to cross from TSX into CSS.

```tsx
type Progress_ClassNames = "Progress";

type Progress_CssVars = {
	"--Progress-value": number;
};

const Progress_CssVars_DEFAULTS: Progress_CssVars = {
	"--Progress-value": 0,
};

type Progress_Props = {
	style?: React.CSSProperties & Partial<Progress_CssVars>;
	value: number;
};

const Progress = memo(function Progress(props: Progress_Props) {
	const { style, value } = props;

	return (
		<div
			className={"Progress" satisfies Progress_ClassNames}
			style={sx({
				...Progress_CssVars_DEFAULTS,
				"--Progress-value": value,
				...style,
			} satisfies React.CSSProperties & Partial<Progress_CssVars>)}
		/>
	);
});
```

### `className` and `style` utilities

Use `cn` from `@/lib/utils.ts` to merge class names and `sx` for typed style objects. For one static class with no merge, use a plain string with `satisfies`; do not churn existing `cn("SingleClass")` calls only for this preference.

For app-owned vanilla-CSS modules, use component CSS instead of Tailwind utilities. Existing imported or generated Tailwind modules may keep their established style. The whitelist for new app-owned utility use is:

- `sr-only` for content that must remain available to screen readers.

Add another utility only for a clear cross-cutting accessibility or layout need that would not benefit from owned CSS.

## List rows with primary and secondary actions

For the current sidebar-row pattern, inspect both `packages/app/src/components/ai-chat/ai-chat-threads.tsx`/`ai-chat-threads.css` and the `MySidebarListItem*` primitives in `packages/app/src/components/my-sidebar.tsx`/`my-sidebar.css`. Feature CSS owns grid and subgrid placement. The shared primitives own title truncation and common selected, hover, and focus styles.

- Keep the primary action as the full-row action and place secondary actions in a separate actions column.
- Do not add layout or paint containment to an ancestor that must participate in subgrid.
- Use `MySidebarListItemTitle` for shared truncation instead of copying those declarations into each feature.
- Keep the actions column above the primary action so blank space between icon buttons does not trigger the row.
- Verify selected, hover, `:focus-visible`/`:focus-within`, keyboard order, and clicks across the full actions column.
- Use the shared icon-button primitive for secondary actions.

```css
.Row {
	display: grid;
	grid-template-columns: minmax(0, 1fr) auto;
	align-items: center;
}

.Row-primary {
	display: grid;
	grid-template-columns: subgrid;
	align-items: center;

	grid-column: 1 / -1;
	grid-row: 1;

	/* Keep size/style containment only. Layout or paint containment breaks subgrid. */
	contain: size style;
}

.Row-title {
	grid-column: 1;
}

.Row-actions {
	grid-column: 2;
	grid-row: 1;

	display: flex;
	pointer-events: auto;
}
```

## Select rows with inline row actions

When a `MySearchSelectItem` row contains secondary buttons, use the wiring below. A plain `MySelect` has no row actions today. If one needs them, attach `SelectItem.useActive` on `MySelect` the same way `MySearchSelect.useSelectItemActive` does. `packages/app/src/components/files/file-editor/file-editor-sidebar/file-editor-sidebar-agent.tsx` shows it in the Past chats picker. The selects come from `native-popovers/select`, with virtual focus: DOM focus stays on the listbox or the search input, and the active option has `data-active-item`.

- Keep the option as the primary action.
- Mark secondary buttons with a typed component-owned `data-*` attribute. Gate `hideOnClick` and `setValueOnClick` with a callback typed from the item prop contract.
- Prevent action `mousedown` from moving focus out of the list.
- Keep action buttons out of the tab order unless their row is the active option. Read that with `MySearchSelect.useSelectItemActive(value)`: it renders the row again only when its answer changes. The library's own parts never subscribe like this.
- For a toggle, expose its pressed state and use a dynamic action label. Do not use `aria-pressed` for one-shot or paired commands that do not expose a persistent pressed state.
- Enter and Space on a focused action button run the button, not the option: the list reads keys only on its own focus owner.
- A select never picks an option by itself. Pin `value=""` only when no option should ever show as chosen (an action list such as the web browser file chooser).

```tsx
type ThreadRow_Props = {
	rowValue: string;
	starred: boolean;
	onStarredChange: (starred: boolean) => void;
};

type ThreadRow_CustomAttributes = {
	"data-thread-row-action": "";
};

const ThreadRow = memo(function ThreadRow(props: ThreadRow_Props) {
	const { rowValue, starred, onStarredChange } = props;
	const starButtonLabel = starred ? "Remove from favorites" : "Add to favorites";

	const isActiveItem = MySearchSelect.useSelectItemActive(rowValue);

	const handleItemClickBehavior: NonNullable<MySearchSelectItem_Props["setValueOnClick"]> = (event) => {
		const target = event.target;
		if (!(target instanceof Element)) {
			return true;
		}

		return !target.closest(`[${"data-thread-row-action" satisfies keyof ThreadRow_CustomAttributes}]`);
	};

	const handleActionMouseDown = (event: MouseEvent<HTMLButtonElement>) => {
		event.preventDefault();
		event.stopPropagation();
	};

	const handleToggleStar = (event: MouseEvent<HTMLButtonElement>) => {
		event.stopPropagation();
		onStarredChange(!starred);
	};

	return (
		<MySearchSelectItem
			value={rowValue}
			hideOnClick={handleItemClickBehavior}
			setValueOnClick={handleItemClickBehavior}
		>
			<MyIconButton
				{...({ "data-thread-row-action": "" } satisfies Partial<ThreadRow_CustomAttributes>)}
				tabIndex={isActiveItem ? 0 : -1}
				aria-pressed={starred}
				tooltip={starButtonLabel}
				onMouseDown={handleActionMouseDown}
				onClick={handleToggleStar}
			>
				<MyIconButtonIcon>
					<Star fill={starred ? "currentColor" : "none"} />
				</MyIconButtonIcon>
			</MyIconButton>
		</MySearchSelectItem>
	);
});
```

## React context

For new app-owned context consumers, prefer React 19's `use(Context)`. Existing integrations may keep `useContext` when local code or a third-party API owns that pattern.

Expose an app-owned context through its provider's attached hook when the provider owns the public API, for example `AppTenantProvider.useContext()`. The attached hook should call React `use(Context)`, validate the provider, and return the context value.

```tsx
type SearchContextValue = {
	query: string;
	setQuery: (query: string) => void;
};

const SearchContext = createContext<SearchContextValue | null>(null);

type SearchProvider_Props = {
	children: ReactNode;
};

const SearchProvider = Object.assign(
	memo(function SearchProvider(props: SearchProvider_Props) {
		const { children } = props;
		const [query, setQuery] = useState("");

		return <SearchContext.Provider value={{ query, setQuery }}>{children}</SearchContext.Provider>;
	}),
	{
		useContext: function useContext() {
			const value = use(SearchContext);
			if (!value) {
				throw new Error("SearchProvider.useContext must be used within SearchProvider");
			}
			return value;
		},
	},
);

export { SearchProvider };
```

## Refs

React 19 passes `ref` as a regular prop. Do not add `forwardRef` for new app-owned components.

- Use a concrete ref type such as `Ref<HTMLButtonElement>` or `ComponentPropsWithRef<"button">`. Do not use `any` in ref examples or APIs.
- Keep `ref` first in the props type, destructuring, and JSX props.
- When one callback ref updates several targets, type the instance and clear every object ref, callback ref, or state setter when the node detaches. Do not return a ref cleanup callback unless it performs that full cleanup.

```tsx
type MyButton_ClassNames = "MyButton";
type MyButton_Props = ComponentPropsWithRef<"button">;

const MyButton = memo(function MyButton(props: MyButton_Props) {
	const { ref, className, ...rest } = props;

	return <button ref={ref} className={cn("MyButton" satisfies MyButton_ClassNames, className)} {...rest} />;
});
```

Existing modules use `forward_ref` from `packages/app/src/lib/utils.ts`. Do not return `forward_ref(...)` from a React callback ref when any target is an object ref or state setter: the helper's returned cleanup only runs cleanup functions returned by callback refs, so those other targets stay attached. In that case, either forward both the node and the later `null` value without returning the helper cleanup, or fix the helper so its returned cleanup clears every target. Keep the node and ref types concrete.

### Imperative handles

Use `useImperativeHandle` only when a parent needs a small imperative API that cannot be expressed with normal props. Keep the handle type next to the component, expose the smallest surface, and include every reactive value used to create the handle.

```tsx
type SearchInput_Ref = {
	focus: () => void;
};

type SearchInput_Props = {
	ref?: Ref<SearchInput_Ref>;
	value: string;
	onValueChange: (value: string) => void;
};

const SearchInput = memo(function SearchInput(props: SearchInput_Props) {
	const { ref, value, onValueChange } = props;
	const inputRef = useRef<HTMLInputElement>(null);

	useImperativeHandle(
		ref,
		() => ({
			focus: () => inputRef.current?.focus(),
		}),
		[],
	);

	return <input ref={inputRef} value={value} onChange={(event) => onValueChange(event.currentTarget.value)} />;
});
```

## Stable callbacks with `useFn`

Use `useFn` from `packages/app/src/hooks/utils-hooks.ts` for the repo's stable-identity, latest-value callback pattern. Common cases are callbacks passed to memoized children, non-React subscriptions, and APIs that store the callback.

Prefer `useFn` over `useCallback` for this pattern. Use a plain closure when stable identity is not useful.

```tsx
const handleClick = useFn<MyIconButton_Props["onClick"]>(() => {
	doSomethingWithLatestValue(value);
});

return <MyIconButton onClick={handleClick} />;
```

```tsx
const handleMessage = useFn((event: MessageEvent) => {
	onMessage(event.data);
});

useEffect(() => {
	target.addEventListener("message", handleMessage);
	return () => target.removeEventListener("message", handleMessage);
}, [target, handleMessage]);
```

## Component attached exports (Fast Refresh / HMR-friendly)

Keep stable hooks or constants on their owning component with `Object.assign(...)`, then export that one component symbol. This avoids separate non-component runtime exports and keeps the module compatible with Fast Refresh. For a component declared in the module, use `Object.assign(memo(function Component(...) { ... }), { ... })`. If a framework or factory already returns the component, attach to that stable component directly.

For a new or edited memoized component with attached exports, declare the `Object.assign(...)` symbol first, then export it with a separate `export { Component };` line. Preserve established direct or factory-based exports when nearby code uses them.

- Attach only stable APIs conceptually owned by the component.
- Do not attach subcomponents only to create a compound namespace.
- Prefer a provider's attached context hook over a separate ownerless context hook.

The `SearchProvider` example above is the canonical attached-hook pattern.

# Convex environment variables

- `VITE_CONVEX_URL`: Convex deployment URL used by `ConvexReactClient`.
- `VITE_CONVEX_HTTP_URL`: Convex HTTP/site origin used for app HTTP routes and the authentication issuer/JWKS.
- For browser calls to app-owned HTTP routes, use helpers in `packages/app/src/lib/fetch.ts`, including `app_fetch_main_api_url(...)` when building an app URL.
- Third-party services use their own documented base URLs and clients. Never use `VITE_CONVEX_HTTP_URL` as a third-party origin.
- `LIST_CURSOR_SECRET` (Convex env, required on every deployment): seals the public files list cursor. It is read at module load, so a deploy without it, or with fewer than 32 characters, fails. Use 32 random bytes as hex, a new value per deployment. Rotation and details: `.agents/skills/public-api/SKILL.md`.
- `GITHUB_MOUNTS_SYNC_CRON` (Convex env, optional): the cron expression, in UTC, for the copy of the app's GitHub repo under `/.mounts`. Example: `0 3 * * 1` is Mondays at 03:00. Missing, empty, or `0 0 0 0 0` means off. Convex reads it only during a deploy, so deploy again after you change it. A wrong expression makes the deploy fail. The cron copies only when a user, also an anonymous one, had the app open since the last copy started. Robots do not count (`db_get_last_user_activity` in `github_mounts.ts`).
- `PLUGIN_VERSIONS_KEEP_COUNT` (Convex env, optional): how many of the newest versions of each plugin keep their source files for the chat, the current one included. A whole number from 1 to 100. Missing, `0` or a wrong value keeps all. An installed version always keeps them. Details: `.agents/skills/plugin-system/SKILL.md`.

# Verifying a fix or a review report

A flow that runs without an error only proves the code did not crash. It does not prove the reported problem is gone. Never report a fix as verified on that basis.

- Prove the problem is real before fixing it. Read the claim against the actual code, and say plainly when a claim is wrong or bigger than the code supports. Show the code that settles it.
- Before you change a check, find the tests that assert the behaviour it has today. A guard with a passing test and a comment next to it is a decision somebody made, not something they forgot. Argue with the reason before you change the code, and if you still think it is wrong, say why the existing test is wrong too. Reading the code only proves the report describes it correctly; it does not prove the behaviour is a mistake.
- Do not delete a branch only because TypeScript says it cannot run. A type can be narrower than the real value (for example a rebuilt Result that lost its refusal names). Prove it with a test that tries to reach the branch.
- Check the exact thing the report describes, in the place it describes. A nearby check that looks similar is not the same check.
- Say which checks ran, which passed, and what you could not verify.
- A missing local tool is not a reason to leave a check unverified. Run browser tests on Playwriter's Chrome for Testing (see [tests.md](.agents/skills/codebase-uniformity/references/tests.md)). Run a refusal check as a seeded second account in QA Edge or a scratch browser (see "Browser QA" below).

# Browser QA

For live browser inspection or UI QA, use Playwriter and load `.agents/skills/app-playwriter-harness/SKILL.md`. Use another browser tool only when Playwriter cannot perform the task or the user requests it.

Every browser QA task ends with the harness skill's "Leave The Process Better Than You Found It" checklist: fix the docs for any friction you hit, screen the driven route for accessibility gaps, and record invented recipes — in the same session, without the user asking.

Dev data costs money, and the dev deployment already holds thousands of test files. Before any task creates data there (QA, evals, fixtures, uploads, second users, new orgs or workspaces), load `.agents/skills/qa-data/SKILL.md` and test with the existing files in its catalog. Create new data only when nothing fits, and add it to the catalog.

Run a Playwriter check for every change the running app can reach, not only for UI work. Backend-only changes count: tests run against their own harness, so they cannot show that the real app still reaches the changed code. Drive the flow that the change affects, and follow the verification rules above — walking a happy path is not a check. Say so explicitly when a change genuinely cannot be reached from the app.

Use a second account for permission refusals, share grants and presence. The organization owner passes every permission check. You may sign in or out in the QA Edge profile when a check needs another account. Clerk allows one session per profile, so signing in replaces the current session. A scratch browser also works.

Read `.agents/skills/app-playwriter-harness/references/second-user-fixtures.md` and `.agents/skills/app-playwriter-harness/references/clerk-test-accounts.md`. Prefer seeded `+clerk_test` accounts. You may sign in with their public test code `424242`. Use a fresh anonymous user only for anonymous checks. Each one leaves a user, a personal org and a workspace in the database. An invite by `userIdToAdd` makes it a non-owner member.

Before trusting any browser result about Convex code, check that the browser runs your working tree. `pnpm run dev` starts Vite only; the app then talks to the deployment already in `packages/app/.env.local`, so edits under `convex/` reach the browser only while `convex dev` is pushing them. If no watcher is running, start one — see the dev-server rules above. A missing watcher is never a reason to skip the check or to fall back to CLI-only evidence. Confirm the watcher pushed your edits before trusting the browser result.

A package upgrade has the same problem on the frontend side. Vite pre-bundles dependencies once into `packages/app/node_modules/.vite/deps`, and a dev server that was already running when you ran `pnpm install` keeps serving the old build of that package. The browser then runs the old library while the source files are yours, and every check looks green for the wrong reason. Compare the mtime of `node_modules/.vite/deps/_metadata.json` with `packages/app/package.json`, and read the served exports from page context with `await import("/@id/<package>")`. If the cache is older, ask the user to restart the dev server before believing any browser result about that package.

# Temporary debug logging

- Add temporary structured logs only to test a concrete debugging hypothesis.
- Do not log secrets, tokens, or private user payloads.
- Do not send Convex debug logs to localhost or browser-only ingestion endpoints because Convex runs remotely. Use temporary structured `console.log` calls, then read them with the Convex CLI or an already-running Cursor terminal transcript. Run every Convex CLI command through Vite Plus.
- Load `.agents/skills/troubleshooting/SKILL.md` for service diagnostics, CLI commands, and transcript locations.
- Remove temporary logs after verification.

# Git push on this machine

We work directly on `main`. Commit on `main` and push straight to `origin main`, with no pull request. Plan the work so it ends with that push.

The `gh` CLI holds two accounts. Another agent works on a different repository as a second GitHub account and switches the active account whenever it needs to, so the active account can flip at any moment — this is expected and will not change. A plain `git push` from this repo then fails with `403 ... denied to <second account>`. Do not "fix" the active account with `gh auth switch` (it can flip back mid-session and it disturbs the other agent); always push with the command below, which pins the account per invocation. It reads the token into an environment variable so the token is never printed; keep it that way.

Run it in PowerShell only (the backtick before `$GH_TOKEN_RV` is a PowerShell escape; in Git Bash the line breaks). Run all lines in the same shell call so the variable reaches git — with a separate call the push silently sends an empty password.

In the push command below, and where repo docs name this repo's GitHub account, `<owner>` is the account that owns this repo: the owner in `git remote get-url origin`. Put the real name in when you run a command.

```powershell
$env:GH_TOKEN_RV = (gh auth token --user <owner>)
git -c credential.helper= -c "credential.helper=!f() { echo username=<owner>; echo password=`$GH_TOKEN_RV; }; f" push origin main
Remove-Item Env:GH_TOKEN_RV
```

The account flip also affects `gh` write commands (`gh issue create`, comments): they run as whatever account is active at that moment. Pin those per invocation too, in one shell call, without printing the token:

```powershell
$env:GH_TOKEN = (gh auth token --user <owner>)
gh issue create -R <owner>/<repo> --title "..." --body-file <path>
Remove-Item Env:GH_TOKEN
```

`GH_TOKEN` overrides the active `gh` account for that command only. Verified 2026-08-02 (filed remorses/playwriter#107 this way).

# Git commit messages

A commit message must start with one short, clear, lowercase line using simple words. Say what changed.

- Use only that line by default.
- Do not use tags, type prefixes such as `feat:`, `fix:`, or `style:`, or scopes in parentheses. Do not use Conventional Commits.
- When a commit includes several changes, an optional bullet list may follow after one blank line. Keep each bullet short, clear, and lowercase, using simple words.

Example with an optional list:

```text
improve plugin setup

- group plugin tables
- clarify field names
```

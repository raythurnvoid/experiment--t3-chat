# File Node View Playwriter Notes

Use this for the selected-file editor surface under `/files?nodeId=<file-id>`. Keep `files.md` for route/sidebar basics; use this file for editor, comments, diff, and right-sidebar workflows.

## Route And Layout

- Editor route shape: `/w/:organizationName/:workspaceName/files?nodeId=<id>`.
- Editor mode query values: `view=rich_text_editor`, `view=plain_text_editor`, `view=diff_editor`.
- Every other View pick is in `fileView`: `details`, the HTML views (`code`, `review`, `preview`, `browser`, `code_browser`, `review_browser`), or a plugin view `plugin_<pluginName>_<fileViewId>`. A reload, a shared link, and browser Back restore it. Opening another node drops it. An unknown value falls back to the default view, shows "This file view is no longer available", and is replaced in the URL. A plugin value waits for the plugin list to load first.
- The URL always names the shown view. Once a node's type is known, `FileNodeView` writes its default with one `replace` navigation (no extra history entry): `view=rich_text_editor` or `view=plain_text_editor` for editable text and folder READMEs, `fileView=code` for HTML, and `fileView=details` for stored files. So after opening a node, wait for that write (`waitForURL(/view=|fileView=/)`) before reading the URL. Measured 2026-09-29 with a React `Profiler`: the write adds one route render and one commit of about 2 ms, because the children receive the same props and skip rendering. A URL that already names the view adds nothing.
- The View dropdown replaces the header mode radios and file-view tabs. Locate its trigger with `getByRole("combobox", { name: /^View: / })`, its search input with `getByRole("combobox", { name: "Search views", exact: true })`, and its list with `getByRole("listbox", { name: "File views", exact: true })`. Choose a row with `getByRole("option", { name: "Markdown", exact: true })`. Check the resulting editor and route before typing.
- Plugin file views (Video Player and any plugin whose manifest declares a `fileViews` match for the content type) follow built-in options, named only by the view title, such as `getByRole("option", { name: "Video player", exact: true })`. They are never the default and have no `view=` query value; they use `fileView=`. Selecting a plugin view mints the frame session and mounts `.PluginsUiFrame` inside `.FileNodeViewPluginView`. Observe until ready, then inspect the frame from `page.frames()` as for a plugin page. A stored video starts on File details with no viewer iframe. Switching away must unmount the frame and end its session.
- A file with `collaborationEnabled: false` (service uploads like Council `/meetings/<id>/transcript.md` and `summary.md`) supports every view its document shape supports. `files_resolve_effective_editor_view` (`packages/app/src/lib/files.ts`) takes only `requestedView` and `rootKind`; its one clamp is `plain_text` shape + `rich_text_editor` request. A non-collaborative `rich_text` file opens Rich text in `FileEditorRichTextNonCollab` and Review changes in `FileEditorDiffNonCollab`.
- Scroll owner: `.FileNodeView-editor-area`.
- Toolbar: `.FileNodeViewToolbar` scrolls horizontally and reserves scrollbar space. `.FileNodeViewToolbar-surface` paints only the 44px button row and its 1px bottom border. The native scrollbar track uses the same background to cover text scrolling underneath. With no scrollbar, the reserved space stays transparent. Check wide and narrow panels, horizontal scrolling, and text passing under the toolbar; the toolbar height must stay the same.
- Native scrollbars can be absent from Playwriter screenshots even when the toolbar overflows and scrolling works. Check `inspectElement` for `canScrollX`, the reserved height, and computed `scrollbarColor`. A capture without the native bar cannot prove its visible track is painted correctly.
- Content panel: `.FileNodeView-content-panel`.
- Folder table controls: `.FileNodeViewFolderExplorer-toolbar-actions` keeps `Filter and sort this folder` and the `Columns` button on one row. Check toolbar widths of 240px, 320px, and 700px, then clear the temporary width. Use `filter=sort_by:file.updated:desc` on an owned folder to show `Save sort for everyone`; that button may wrap below the controls. Check that Columns stays inside the toolbar and opens by keyboard. To prove the row check catches the old bug, temporarily set the controls to `flex-wrap: wrap` and the filter to `flex: 1 1 320px`, then restore both styles.
- Right sidebar panel: `.FileNodeView-editor-sidebar-panel`.
- Comments tab: `#app_file_editor_sidebar_tabs_comments`.
- Agent tab: `#app_file_editor_sidebar_tabs_agent`.
- Details tab: `#app_file_editor_sidebar_tabs_details`. Rows are `.FileEditorSidebarDetails-row` with `-label` / `-value` slots. Saved files have Comments. Plain text and non-collaborative Markdown also have Details. Private pending files have no Comments.
- Download control: `.FileNodeViewToolbarFileDownloadAction-button`, an icon button with the tooltip `Download` and the accessible name `Download <file name>` (since 2026-08-13 it no longer shows the file name as visible text). It renders for any node that has an uploaded asset, in every node view. Locate it with `getByRole("button", { name: "Download <file name>" })`, and read the result with `page.waitForEvent("download")` — the file lands in the real `~/Downloads` folder (see `known-hazards.md`). A file whose stored asset is gone answers with a `Not found` toast, so read `[data-sonner-toast]` in the same execute call as the click.

## Selected Node Loading QA

- Use an owned folder and the page-scoped Vite variant recipe in the perf-profiling skill. Keep the real selected-node query running, but hold its exposed value at `undefined` with a temporary React state gate in that tab. Record the actual query state separately and release the gate with its state setter.
- Wait for the full tree. An empty folder must show `No README.md` while the gate is held. Removing only the tree fallback must leave `Loading...` until release. This is a behavior check; do not use the delayed run as a timing sample.
- Create an owned README, open Markdown, and make a local draft while the folder query is held. Store the editor and model references from `window.__qa.monaco().plainText`. Release the gate and check that both references, exact text, undo, and redo survive.
- Remove the exact request route, reload, and check that the proof marker is gone. Check normal creation and direct links, then move only the recorded fixture nodes to Trash after checking all child pages.

## View Dropdown QA

These are required checks, not a record of a completed live run. Use disposable files and record each result in the personal task folder.

- Check built-in option order against the stored shape: rich text has Rich text, Markdown, Review changes, File details; plain text has Code, Review changes, File details; editable HTML adds Preview before File details. Stored files offer File details. Matching plugin titles follow in installation order. Keep duplicate titles as separate rows with separate values.
- Check Folder and Home with an editable README of each shape. Offer only its editor options. A folder with no editable README has no picker. Renaming a plain-text file to `.md` must keep Code; renaming stored bytes to `.html` must not add Preview.
- The picker stays before Download and stays available in every file view, even with only one option. The popup is a dialog named `File views`. It contains one search field and one flat list of names. Check that it has no icons, provider names, groups, badges, or extra actions.
- Opening focuses Search views. Search trims whitespace and matches part of a name, ignoring case. A miss shows `No views found`. Filtering out the selected row must not change the current view or its trigger label. Clearing search restores every option; closing and reopening starts with empty search.
- Mouse click and Enter select and close. Opening, typing, hovering, arrows, and Escape must leave the active view and plugin-session count unchanged. Test closed-trigger ArrowUp, ArrowDown, and letter keys too, including after closing a filtered list. Escape and selection return focus to the trigger. An outside click keeps normal browser focus.
- Keep a local Markdown or Code draft, then visit File details, Preview when available, and a plugin view. Return to the same editor mode and read exact model text and undo history. The editor must remain mounted, hidden and inert while inactive. A late plugin response must not replace it. Plugin and preview frames must unmount when inactive.
- Check Review changes and the separate pending Review shortcut from every alternate view, including when the URL already says `diff_editor`. Automatic editor-mode changes must keep the alternate view selected. Opening another node or membership resets local selection. Removing the active plugin should restore the default with a notice; focus recovery must not interrupt another focused control.
- Check keyboard access, focus outlines, narrow width, real 200% browser zoom, and reduced motion. The popup must clear toolbar clipping and status controls. Check its warm stone gradients, selected and active rows, text contrast, and long names. The other sidebar tabs remain in place.

## HTML Preview And Meeting Brief Demo

- Editable files open in their effective editor mode; stored files open on File details. HTML text adds Preview to the View dropdown. Preview and plugin selections stay local while editor modes use the existing URL values. Stored content type and text shape decide the options; renaming an old text or blob file to `.html` does not convert it.
- Start the built runtime with the commands in `packages/file-preview/README.md`. Reuse Bonobo Senate on port 5173 and the preview runtime on port 5175. Development uses the local runtime by default; production needs `VITE_FILE_PREVIEW_URL` and the runtime's exact parent allowlist.
- Upload `assets/files/qa-meeting-brief.html` through the Files UI. Open it after processing finishes. Check the Code, Review changes, Preview, and File details options. Choose Preview, wait for “Chart ready”, click “Mark reviewed”, and check “Reviewed 1 time”. The chart uses a real pinned esm.sh import.
- In Code, make a local edit, then immediately select Preview. It should choose Editor draft. Return to Code and check the text and undo history. Save remains a separate action. Preview hides editor actions but keeps the View picker, Download, and pending panel available.
- An agent proposal should be visible through Proposed changes before Accept or Save. A retained plain-text proposal stays available after Save or Restore changes its base, while the saved file still supports HTML. Refresh reloads only the selected source. Changes while a preview runs show Updates available. A removed source asks for another source; it must not quietly show Saved. Review changes opens the Diff editor even when the URL already has `view=diff_editor`.
- Keep the runtime frame and its inner document separate. The inner frame's URL can appear as `about:srcdoc` or an empty string in Playwriter. Use `page.frameLocator('iframe[title^="HTML preview:"]').frameLocator('iframe[title="HTML preview document"]')` for stable chart and button checks. Parent-page DOM tests alone do not prove the preview ran.
- Native input worked in the HTML Code editor: locate the textbox named `File content editor`, press `Control+End`, then use `page.keyboard.insertText(...)`. Read the model through `window.__qa.monaco().plainText.getModel().getValue()` to prove the edit landed. `Control+z` and `Control+y` also worked across a Preview round trip. Older Monaco recipes below describe failures in other editor surfaces; check native input before using a model helper.
- HTML uses Monaco tokenization only, like CSS and JSON. If HTML logs missing `findDocumentLinks`, `findDocumentSymbols`, or `getFoldingRanges` worker handlers, check `app-monaco-config.ts`: all HTML language-service mode flags must stay disabled with the generic worker.
- Dropdown arrows move the active row only; Enter selects the view. Check keyboard entry into the frame and focus after Retry or a plugin option disappears. Check narrow width with a pending proposal: the status row must not cover the picker or popup. Preview should unmount its frames when another view or file opens.
- To check a collaboration toggle, open Properties while Saved Preview runs. The collaboration checkbox uses a 1px native input inside `.FilesPropertiesModalCollaboration-checkbox`; click that visible label, then the confirmation button. After the toggle finishes, the frame must be gone until Refresh. Test only an owned QA file because turning collaboration off removes its shared edit history.
- Review controls live outside Monaco's DOM. With a proposed HTML file open, check that hunk buttons sit beside their lines and never cover the View picker or popup. Leaving the editor must remove the hunk buttons. The widget uses the editor's CSS anchor and Monaco's relative line offset; see the files-editors skill before changing its position.
- From Refresh, a native Tab should enter the document's first control. Check that Enter activates it inside the inner frame. For a narrow view, open and close Source, then check the inner document's scroll width as well as the host controls.

For the meeting demo, create `assets/files/agent-skills/.agents/skills/meeting-brief/SKILL.md` at `/.agents/skills/meeting-brief/SKILL.md` in the app workspace. Enable workspace instructions for catalog discovery. Ask the agent to use meeting-brief, read the chosen Council transcript and summary, and draft the follow-up email plus HTML brief. The agent reads the skill with Bash and sees its own pending edits. Check source-grounded facts, preview the proposed HTML, request one focused revision, Refresh, then review and save. Email remains a draft.

Verify successful file-tool results before looking for the outputs. If a turn reaches its step limit while finding sources, continue the same chat with the known paths. A message claiming that files were created is not write evidence. When opening a path from Pending changes, scope the exact path text to `.FileEditorSidebarPending`; the same path may also appear in hidden chat content.

## Read-Only Selected Node

- The selected-node header has a separate lock control; Share remains separate. Exercise all five
  states: writable, direct, direct below an outer lock, inherited with a visible source, and inherited
  with a protected source. On mutation failure the modal stays open and shows the server message.
  Escape closes, focus returns to the trigger, and a pending submit cannot run twice.
- The top floating status says exactly `This file is read-only.`, `Read-only because /docs is locked.`,
  or `This folder contains read-only items. It cannot be renamed, moved, or moved to Trash.` as applicable.
- Rich text must expose `contenteditable=false`. Plain and diff Monaco models must report read-only.
  Keep selection, copy, search, mode changes, snapshots browse/download, and existing-comment replies.
  Disable Save, Sync where it would write, Accept, anchored comment create/resolve, media insert/upload,
  and diff hunk/model discard. The Pending panel's dedicated whole-proposal Discard stays enabled.
- To prove stale Yjs work is gone, queue a local rich-text edit, lock and unlock from the other
  identity, wait for the persistent unsaved-changes warning and committed resync, then make one fresh
  edit. The old text must never appear after the fresh edit or a reload.
- Start an upload, lock its node or parent from another session, then finish the PUT. Assert the
  normal waiting/processing state becomes ready, Download works, and the file keeps its direct or
  inherited read-only state. A reused signed URL must not replace the immutable live bytes.

## Rich Text Editor

- Toolbar: `[role="group"][aria-label="Rich text editor actions"]` (class `.FileEditorRichTextToolbarActions`). The only `role="toolbar"` in the app is the page-level `[aria-label="File actions"]`.
- Content root: `.FileEditorRichText-editor-content-root`.
- Editable content: `.FileEditorRichText-editor-content`. Like the non-collaborative editor, it is a multiline
  textbox named `File text`, and its `aria-readonly` follows the file's edit permission.
- Just after navigation, the editable content can be attached and `contenteditable="true"` while its text is still empty. Poll its `innerText` until the expected text shows; one empty read is not an empty file (hit in the 2026-11-01 write-safety run).
- To check that an API write reaches an open editor, keep the file open, send `/api/v1/files/write` (or `edit` / `append`) from Node with the press-api helper's key (`~/.config/bonobo-senate/credentials.json`, saved by `api.mjs login`, see `api-keys.md`; read it into a variable, never print it), then poll the editor text for a few seconds. Do not reload: a reload would hide a broken live update.
- Block drag handle: `.FileEditorRichTextDragHandle` renders only while the pointer is over a block, so hover a paragraph first (move the mouse twice, because a move to the same point fires no event). Floating UI places it 8px left of the block (`offset` `mainAxis: 8` in `file-editor-rich-text-drag-handle.tsx`), so the editor's left padding alone decides the gap between the panel border and the handle. Right padding never moves it. Its painted hover box is about 2px wider than its DOM rect, so measure visible gaps from pixels (`snippets.md`, "Measure Visible Gaps Between Elements").
- Run the destructive typing example below only in a disposable QA file. If the file already has suitable text, select that text instead of replacing the document.
- A sidebar-created `new-file*.md` opens with template content, and a click into the editor can land the caret mid-word. Select all (`Control+A`) or press `Control+End` before typing a fixture token, or the token lands inside the template text and substring assertions match confusingly (hit in the 2026-08-10 QA run).
- Typed text goes through the editor's input rules. `5 * 3` becomes `5 × 3` (Typography), `*a*` becomes italic, and `==a==` becomes a highlight. To check how save escapes Markdown characters, type ones no rule changes, like `x_y` or `[z]`, or write the text with `editor.commands.insertContent` (hit in the 2026-10-24 escapes QA run).
- Split a select from the destructive key that follows it: run `Control+A` and the delete/replacement typing in separate execute calls with an observe between them. Combined in one call, the destructive step can run against a selection that has not landed yet (hit in the 2026-08-10 QA run).
- To expose the bubble **Comment** button, keep a non-empty selection. Typing after `Control+A` collapses the selection, so reselect text before clicking **Comment**:

```js
const editor = state.page.locator(".FileEditorRichText-editor-content").first();
await editor.click();
await state.page.keyboard.press("Control+A");
await state.page.keyboard.type("Playwriter comment anchor text.");
await state.page.keyboard.press("Shift+Home");
await state.page.getByRole("button", { name: "Comment" }).click();
await state.page.getByRole("form", { name: "New document comment" }).waitFor({ state: "visible" });
```

- Open a bubble control from the keyboard when a pointer click hangs. Focus the button inside `.FileEditorRichTextBubble-rendered`, then press Enter. If Escape just hid the bubble, press `ArrowRight` and select the word again before looking for the button.

```js
const opened = await state.page.evaluate(() => {
	const bubble = document.querySelector(".FileEditorRichTextBubble-rendered");
	const button = [...(bubble?.querySelectorAll("button") ?? [])].find(
		(el) => el.getAttribute("aria-label") === "Add link",
	);
	button?.focus();
	return document.activeElement === button;
});
await state.page.keyboard.press("Enter");
await state.page.getByRole("dialog", { name: "Link" }).waitFor({ state: "visible" });
```

## Rich Text Comments

Use role locators for forms and buttons. For TipTap contenteditable editors, use a scoped semantic selector with `contenteditable` and `aria-label`; Playwright's role textbox locator may not resolve these editors consistently even though snapshots show them as textboxes.

| Context | Form | Editor | Submit button |
|---|---|---|---|
| Rich text inline comment | `getByRole("form", { name: "New document comment" })` | `locator('[contenteditable="true"][aria-label="Add comment to selection"]')` | `getByRole("button", { name: "Submit comment" })` |
| Sidebar thread reply | `getByRole("complementary", { name: "File comments" })` | `getByRole("textbox", { name: "Thread reply" })` | `getByRole("button", { name: "Send (Enter)" })` |

```js
const newCommentForm = state.page.getByRole("form", { name: "New document comment" });
await newCommentForm.locator('[contenteditable="true"][aria-label="Add comment to selection"]').fill(text);
await newCommentForm.getByRole("button", { name: "Submit comment" }).click();
```

```js
const comments = state.page.getByRole("complementary", { name: "File comments" });
await comments.getByRole("textbox", { name: "Thread reply" }).fill(text);
await comments.getByRole("button", { name: "Send (Enter)" }).click();
```

- Commented text in the document is wrapped in `span.lb-tiptap-thread-mark` (class from `packages/app/shared/files-tiptap-comments.ts`); its `data-lb-thread-id` attribute carries the thread id. Use it to assert a comment mark survived a save or a reload.

## Comments Sidebar

- File comments region: `getByRole("complementary", { name: "File comments" })`. Before the first comment, look for New comment. Once the file has a channel, the toolbar shows Comment, Follow, Open in Messages and Comment filters.
- Open Comment filters to reach `getByRole("switch", { name: "Show resolved" })`. Escape closes the popover.
- For an existing thread, choose Reply or the reply count. In rich text, open passage threads appear under `getByRole("complementary", { name: "Document comments" })` with either switch setting.
- Comments filter: `getByRole("searchbox", { name: "Search document comments" })` scoped within the comments region.
- Anchored comment item: `.FileEditorRichTextAnchoredComments-thread-container`.
- Thread summary: `.FileEditorCommentsThread-summary`.

```js
await state.page.locator("#app_file_editor_sidebar_tabs_comments").click();
await state.page.locator(".FileEditorCommentsThread-summary").filter({ hasText: threadRootText }).first().click();
await state.page.getByRole("textbox", { name: "Thread reply" }).waitFor({ state: "visible", timeout: 4000 });
```

## Plain Text Editor

- Since 2026-08-10 this is a primary editor surface, not just the Markdown source view: every plain-text file (`.json`, `.yaml`, `.csv`, `.txt`, `.ts`, `.js`, `.css`, and any name whose stored type is not Markdown) opens in it by default, with Monaco language tokenization derived from the stored content type (`files_monaco_language_id_of_content_type`), so a renamed file keeps its language. A rich-text document reaches this surface through the **Markdown** option in the View dropdown. A plain-text document uses **Code** and has no **Rich text** option, even when renamed to `.md`.
- Root: `.FileEditorPlainText`, holding a real Monaco editor (`.monaco-editor`), not a textarea. Drive and read it with the Monaco recipes in `known-hazards.md`: the keyed handle (`window.__qa.monaco().plainText`), `trigger`-typing, `executeEdits`, the sorted `.view-line` readback, and the `data-mode-id` language read.
- Toolbar: `[aria-label="Text editor actions"]` (renamed from `Markdown editor actions` on 2026-08-10), holding `Save`, `Sync`, the size badge, and `Open file snapshots`.
- For keyboard entry, focus `Open file snapshots`, press Tab, and require the focused control to be named `File content editor`. Then `Control+End` and `page.keyboard.insertText(...)` work; read the model to confirm. A direct click on Monaco's native editing proxy can stall because the visible text sits above it.
- Dirty tracking is debounced: after an edit, `Save` shows a `Checking` spinner before it enables. Poll `save.isEnabled()` for a few 300ms rounds instead of clicking right away.
- Save and Sync refusals surface as toasts; push refusals show the server `_nay` message verbatim, including the "This change is too large to compare safely" diff-budget message. Read `[data-sonner-toast]` in the same execute call as the click.
- A refused content read renders a closed-editor alert instead of a fabricated empty document. Do not read a missing `.monaco-editor` as "still loading" without checking for that alert.
- The plain text editor does not live-collaborate. Edits stay local until `Save`, and `Sync` is disabled while `workingYjsDocSequence === serverSequence` — that is, until somebody else moves the server forward.
- Live check of the one-time loader (`files_fetch_file_yjs_state_and_text`): open a file with `view=plain_text_editor`, then append through `/api/v1/files/append`. `Sync` turns on within a few seconds. Click it: the model shows the append and `Sync` turns off again. If `Sync` stays on, the loader returned an older sequence than the document it loaded. For a rich-text file the Markdown view always ends with a newline, even when the saved bytes do not. `Save` stays off, so that alone writes nothing. Read the text with `window.__qa.monaco().plainText.getModel().getValue()`. Verified 2026-11-01.

### Non-Collaborative Save Retry QA

Use an existing collaboration-off QA file. Save its exact text and version count before editing.

1. Make a small edit, click Save, read the stored text, then reload and check the editor. Save must become disabled after success. Check content and frontmatter searches separately; indexing shows no status in the editor.
2. In the owned tab, wrap `app_convex.action` only for `files_nodes_content:replace_file_content`. Record its request ID and result. For one call, let the real action finish with `_yay`, then throw a test error to simulate a lost reply. Keep the original client method for cleanup.
3. Edit again and click Save. After the test error, retry without changing the text. Both calls must send the same request ID and return the same content revision. `get_file_snapshots_list` must show only one added version. Read stored text too; a disabled Save button alone is not proof.
4. For the fix-off proof, intercept only the plain editor module in that tab. Disable the `saveRequestRef` reuse condition after requiring one exact match in the served code. Reload and confirm that the changed module ran. The same retry check must fail at the request-ID assertion, after both actions succeed. Do not edit or deploy the shared backend for this check.
5. Remove that route, reload, and repeat the proof with normal code. Restore the client method and disconnect test observers. Restore the file through Save, check its exact stored text after reload, and check that its temporary metadata and text no longer match search. Keep existing history.

### Large Non-Collaborative Save QA

1. Reuse a collaboration-off QA file and keep its exact original text. Use the dense frontmatter fixture from `convex/files_nodes_content.save.test.ts`; check its UTF-8 byte count against the current editable-text limit.
2. Prepare the large text with Monaco's `executeEdits`, then click the real Save button. This tests large Save, not native large paste. After Save, compare the full stored text and editor text with the input. Record byte counts and hashes instead of printing the document.
3. Reload and wait for the Monaco handle before reading the model. An empty handle just after navigation can mean the editor is still loading. Check alerts too. Make a short edit through the keyboard, Save again, and repeat the exact readback after reload.
4. Check content and a late frontmatter field through Search. Quote values with spaces, press Enter to commit the filter, and wait until `Searching…` ends. Use the button named `Clear search` between filters. Assert the target path and snippet; content search can also return partial word matches.
5. Restore the original text through Save. Reload, check its exact bytes, and confirm the test text and frontmatter no longer match this file. An empty search says `No matching files`. Keep existing versions and close only the owned tab.

For Save timing, measure the real action call with `performance.now()` inside the page. Record tab visibility and follow the profiling skill. A few dev runs are observations, not a speed benchmark.

### Sync And Undo QA

Use this after changing how the plain editor writes content into its Monaco model. It proves that a sync keeps the user's undo history instead of resetting it. This recipe uses the editor handle to make each undo step explicit.

1. Create a disposable `.md` file and open it with `view=plain_text_editor` (step 4 needs the rich editor, so a plain-text node cannot carry this flow).
2. Make several local edits, each its own undo step. `ed.trigger("keyboard", "type", ...)` runs the same command path as typing, including the undo stack, and a cursor move ends the current Monaco undo group:

```js
await page.evaluate(() => {
	const ed = window.__qa.monaco().plainText;
	for (const chunk of ["\nlocal-one", "\nlocal-two", "\nlocal-three"]) {
		const end = ed.getModel().getFullModelRange().getEndPosition();
		ed.setPosition(end); // the cursor move also closes the previous undo group
		ed.trigger("keyboard", "type", { text: chunk });
	}
});
```

3. Assert `Save` is enabled and `Sync` is still disabled. `Save` enables after a debounced dirty check, so poll it.
4. Move the server forward from a second tab on the same `nodeId` with `view=rich_text_editor`, which does sync live. Type anything there. `Control+End` does not reach the document end in TipTap, so expect the text wherever the caret happened to be — the point is only that the sequence advances.
5. Back in the plain-editor tab, `Sync` is now enabled. Click it and confirm the content merges: the remote change and every local edit are present together.
6. Run the undos through the handle **in the same execute call**, capturing `ed.getModel().getValue()` after each `ed.trigger("keyboard", "undo", null)`. The first undo must revert the sync alone and leave all local edits in place; each later undo must remove one local edit. If the first undo jumps straight to the server content and the second does nothing, the editor is replacing its model instead of editing it.
7. Check `getLatestLogs` is clean, then close both QA tabs.

## Diff Editor

- Diff editor root: `[aria-label="File diff editor"]`.
- Diff editor toolbar: `[aria-label="Diff editor actions"]`.
- Pending updates banner: `[data-testid="pending-edits-banner"]`.
- Review changes button: `[data-testid="review-changes-button"]`.
- Save staged changes: `getByRole("button", { name: "Save staged changes" })`.
- Accept all: `getByRole("button", { name: "Accept all pending changes in this file" })`.
- Accept all and save: `getByRole("button", { name: "Accept all pending changes and save" })`.
- Hunk buttons: `button[aria-label="Accept change"]` / `button[aria-label="Discard change"]`. They are Monaco content widgets. Monaco hides them (`display: none`) while their line is outside the editor view, for example after a viewport resize, and `hover()` or `scrollIntoViewIfNeeded()` then waits for the whole timeout. Reveal the line first: `window.__qa.monaco().diffModified.revealLineInCenter(line)` (seen 2026-09-24).
- Native input and paste reach the modified pane, but typed multi-line text gets changed by auto-indent and auto-close (see the Monaco section in `known-hazards.md`). For exact local pane edits, use the keyed editor handle route (`window.__qa.monaco().diffModified` + `trigger`/`executeEdits`, see the Monaco section in `known-hazards.md`). To create the draft as server state instead, write it through the client helper the editor's own flows use — it runs the whole staged-page pipeline (operation batch, text inputs, ids-only action), which replaced the old `upsert_file_pending_update({ unstagedMarkdown })` action shape on 2026-08-10. From page context as the user who owns the draft:

```js
const m = await import("/src/lib/app-convex-client.ts");
const f = await import("/src/lib/files.ts");
const membership = await m.app_convex.query(m.app_convex_api.organizations.get_membership_by_organization_workspace_name, {
	organizationName,
	workspaceName,
});
const result = await f.files_upsert_file_pending_update({
	membershipId: membership._id,
	target: { kind: "saved", id: nodeId }, // a private draft is { kind: "private", id: pendingNodeId }
	unstagedText, // the full proposed content; staged stays at the committed base when stagedText is omitted
});
// result._nay carries the refusal (over-cap, active batch, frontmatter caps, ...); handle it.
```

  A fresh diff mount then shows the draft in the modified pane with hunk widgets, and the pending sidebar gets a `Modified` row. A draft equal to the committed content self-cancels and creates no row. Read pane text back with the sorted `.view-line` readback from `known-hazards.md`. One batch per user/node is active at a time: a refused flow retires its batch immediately, but a crashed runner's batch can block the same user's next draft for up to ~2 minutes (idle takeover) — retry rather than debugging the app.

### Content Size Cap QA

**Runnable again since 2026-08-10** through the keyed editor handle: `window.__qa.monaco().diffModified` (or `.plainText` in the plain editor) plus `executeEdits` puts over-cap content into the local pane — see the Monaco section in `known-hazards.md`. Build the over-cap text by repeating a short line until the total passes 900,000 bytes (`files_MAX_TEXT_CONTENT_BYTES`). Paste would also work, but it puts 900 KB on the user's system clipboard. The pending-draft helper cannot stand in because the backend rejects an over-cap draft.

What the flow verifies: with over-cap text in the unstaged pane, `.FileEditorDiffToolbarActions-size-badge` reads `Over limit`, the `role="status"` live region reads `File is over the size limit. Remove content to save.`, the blocked draft sync stays silent, each of `Save staged changes` / `Accept all pending changes in this file` / `Accept all pending changes and save` toasts `This file would be … over the … limit …` without changing `.editor.original`, and a reload returns both panes to the committed content (nothing over-cap ever persists). The durable server-side over-cap state has its own runnable flow below (`Content Too Large Banner QA`).

### Content Too Large Banner QA

Checks the durable server state: when materialization rebuilds Markdown over the cap it stops committing and sets `files_nodes.contentTooLargeByteSize`. The banner lives in the shared top floating surface (`.FileNodeViewTopFloating-content-too-large-message`, inside the existing `role="status" aria-live="polite"` surface).

The editors block over-cap content before it is pushed, so the UI cannot produce this state. Drive it from the CLI instead, in `packages/app`:

1. Open any Markdown file and read its `data-file-id` from the sidebar row. Look up its org and workspace ids with `vp env exec pnpm exec convex data files_nodes --limit 1000 --order asc`, filtered on that id (there is no per-id filter, so pipe through `Select-String`).
2. Read the current sequence with `vp env exec pnpm exec convex run files_nodes:get_file_content_materialization_state '{"organizationId":…,"workspaceId":…,"nodeId":…}'`. `mark_file_content_too_large` only applies when `sequence` equals both `yjsLastSequenceDoc.lastSequence` and `targetSequence`, so pass that one number for both.
3. Prove the banner arrives reactively, without a reload: start a runner that waits on the selector, then run the mutation while it waits.

```powershell
Start-Job -ScriptBlock { vp env exec pnpx playwriter -s 13 -f <wait-runner> --timeout 30000 } -Name banner | Out-Null
Start-Sleep -Seconds 3
vp env exec pnpm exec convex run files_nodes_content:mark_file_content_too_large '{…,"sequence":4,"targetSequence":4,"byteSize":987654}'
Receive-Job -Name banner -Wait
```

The wait runner reads the message before and after `waitForSelector`, and logs `performance.now()` so the report can show the DOM changed mid-session rather than on a load.

4. Assert the message names the size, the limit and how much to remove, that it is ellipsized with the full text in `title`, and that the icon uses the red token. Do not screenshot it: the floating surface never settles for Playwright's stability check and both page and element screenshots time out.
5. Clear it the real way: type a few characters in the editor, then wait for `waitForSelector(…, { state: "detached" })`. Materialization runs through the workpool, so allow up to ~90s; it cleared in ~14s in practice. Remove the typed characters afterwards if the file is not disposable.

### Over-Cap Frontmatter Upload QA

Upload `assets/files/qa-frontmatter-overcap.md` through the sidebar. After conversion, the rich editor stays editable and the shared top status shows no frontmatter warning: the background index worker indexes all 129 fields. The node must not show the stored-file card or enter a conversion retry loop. Move the fixture to Trash after the check.

### Monaco Model Leak QA

Use this to check that the plain-text and diff editors leave no Monaco models behind (verified 2026-10-21).

- Count models from page context: `const m = await import("/@id/monaco-editor"); m.editor.getModels()`. Each model has `getValueLength()`; `m.editor.getEditors()` and `getDiffEditors()` count the live editors. After leaving every editor, the count must be 0.
- To see what an open creates, call `m.editor.onDidCreateModel(...)` before you navigate and record each model's length. Since 2026-10-21 a diff open creates `[0, 0, len, len]`: the `@monaco-editor/react` wrapper first makes two empty models, then `onMount` swaps in ours. A plain-text open creates `[0, len]`.
- To leave before Monaco mounts, start the navigation with `app_router().navigate(...)` (see "move between files without a reload" above) and leave from a `MutationObserver` as soon as `.FileEditorPlainText` is in the DOM. React adds that node at commit, before the wrapper mounts the editor. Do not await the router `navigate` calls in one execute call: they can pass the 5 s timeout. Arm the run in one call and read `window` results in the next.
- A page error `TextModel got disposed before DiffEditorWidget model got reset` on leaving a diff view means a model was disposed while the diff editor still showed it.
- An editor stuck on its loading skeleton with `ERR_CONNECTION_TIMED_OUT` in the logs is usually the R2 content download (`*.r2.cloudflarestorage.com`, check `page.on("requestfailed")`), not an editor bug. A collaboration-off file reads its text through Convex, so it still opens then.

## Non-Collaborative Editors (No Yjs)

Since 2026-08-31 a file with collaboration turned off supports every view its document shape supports: the rich and diff views are backed by the stored string instead of a Yjs document. The view-switcher buttons are functional; asserting the mounted editor changed is the real check.

Rich view (`FileEditorRichTextNonCollab`, only for `rich_text` shape):

- Since 2026-09-04 this editor owns its own class names, so the collaborative selectors do NOT match it: use `.FileEditorRichTextNonCollab-editor-content` and `.FileEditorRichTextNonCollab-editor-content-root` (root `.FileEditorRichTextNonCollab`, shown state `.FileEditorRichTextNonCollab-visible`). The element structure is the same, so the existing typing recipes work once the class prefix is swapped. The CSS still shares the rules by listing both selectors, so the two variants look identical.
- The editor is a multiline textbox named `File text`; use `getByRole("textbox", { name: "File text" })`. Its `aria-readonly` follows the file's edit permission.
- Toolbar: `[role="group"][aria-label="Rich text editor actions"]` with class `.FileEditorRichTextNonCollabToolbarActions`, holding `Save` (with the `Checking` spinner while the dirty check debounces), the word/size badges, and `Open file snapshots`. No Sync.
- A crowded rich toolbar can put the snapshots button under the Comments sidebar tab. Hit-test a failed pointer click. Keyboard access still works: focus `Open file snapshots`, then press Enter; Escape closes the dialog and returns focus. Save can drop focus to the page body when it becomes disabled. These are known layout and focus issues.
- Reformat hint: `.FileEditorRichTextNonCollabToolbarActions-reformat-hint` reads "Saving from the rich editor will reformat this file's Markdown." It shows only while the loaded Markdown differs from what the editor would serialize, and it goes away after the first save.
- The bubble **Comment** button is disabled while unsaved edits exist. The disabled button carries `title` and `aria-label` `Add comment — save your changes first`. After a save it enables, and submitting a comment saves the file again at once (the mark must live in a committed version).
- A refused content read renders `.FileEditorRichTextNonCollab-refusal` (`role="alert"`) instead of the editor.
- Last write wins. A tab with older text can save that text, and the previous saves stay in File Snapshots. Adding a comment also saves the tab's whole text plus its mark, without merging another tab's edits.

Diff view (`FileEditorDiffNonCollab`, both shapes):

- Same root and toolbar labels as the collaborative diff editor: `[aria-label="File diff editor"]`, `[aria-label="Diff editor actions"]`. Tell them apart by class: the non-collaborative root is `.FileEditorDiffNonCollab` and its toolbar holds only `Save`, `Discard all` (`aria-label="Discard all changes in this file"`), the size badge, and the snapshots button — no Sync, no Accept all.
- The original pane is the committed text, the modified pane is the member's local edits. Monaco's per-hunk revert arrow in the margin restores the committed text for one hunk; there are no accept/discard widgets.
- Both panes register the usual keyed handles: `window.__qa.monaco().diffOriginal` / `.diffModified`.
- A refused content read renders `.FileEditorDiffNonCollab-refusal` (`role="alert"`).

Diff view with a pending proposal (since 2026-09-06, `FileEditorDiff` in its collaboration-off mode): when the signed-in member has an agent proposal on the file, `view=diff_editor` reviews it instead.

- The root is `.FileEditorDiff` (not `.FileEditorDiffNonCollab`), the original pane is the staged branch (the committed text, re-serialized for a Markdown file, until a hunk is accepted) and the modified pane is the unstaged branch (the proposal), the hunk widgets and `Save staged changes` / `Accept all` / `Discard all` work as for a collaborative file, and the toolbar has no `Sync with live file` and no `Open file snapshots`.
- Save shows the toast `Changes saved` and the view exits to the default editor once the doc is gone.
- Opening a stale proposal (a member saved the file after the agent made it) starts Review preparation. A `role="status"` line `.FileEditorDiff-stale` says `Updating this proposal for the file's current text…`, then `Loading the updated proposal…`, then goes empty.
- **The proposal's own owner can still save the file through the normal editor while holding that proposal.** The "refuse the write and say open Review or discard" rule covers the *agent's* text write, not the user's Save button. So an owner-only run can make its own proposal stale: edit far away through `window.__qa.monaco().plainText` + `executeEdits`, click Save in `[aria-label="Text editor actions"]`, and the proposal keeps its `_id`, `revision`, `updatedAt` and all three state ids while the committed file moves on. `contentNeedsRebase` stays `null` — an ordinary save makes a proposal stale through the base-asset comparison, and that stored flag is only for the collaboration toggle. Verified 2026-09-15.
- **Which state id each Accept pins.** The diff editor's `Save staged changes` calls `files_pending_updates.save_file_pending_update` and sends **no** `selectedContentStateId`; the server defaults it to `content.stagedStateId`, so a partial save publishes exactly the staged hunks and leaves the rest pending on the same proposal. The pending sidebar's row Accept and `Accept all` send `selectedContentStateId: content.unstagedStateId`, so they take the whole proposal. To prove which one a click really sent, wrap `app_convex.action` / `app_convex.mutation` from page context before the click and record the args — the arg shape alone identifies the door. Verified 2026-09-15.
- Both panes stay read-only until the merged branches load.
- Conflicts keep the old text and offer `Copy accepted text`, `Copy proposed text`, Retry, and `Discard proposal`. Preparation never saves file text.
- While the pending list is still loading the view shows `FileEditorDiffSkeleton` (`role="status"`, sr-only `Loading changes…`).
- The pending row of a stale proposal shows the caption `Review to update`, its link name ends with `, review to update`, and its Accept button stays enabled with the refusal message in `title`.
- Bulk Accept skips stale content and explains that it needs Review.
- Save keeps `Save staged changes` disabled until the view's doc query shows the save, which can land about a second after the action result, so assert on the toast and the exit rather than a fixed delay.
- `mv -f <src> <dst>` onto a file with collaboration off is a replace proposal, not a content one: the row caption is `Replaced`, its buttons are `Accept move of <src> to <dst>` / `Discard move of <src> to <dst>` (not `Accept changes to`), and Accept moves the source node onto the path with its own asset and moves the old node to Trash under the same id, so resolve the id again afterwards with `files_nodes.get_visible_target_by_path({ membershipId, path })` (`target.id`).
- Collaboration changes use the preservation and preparation flow below.
- The `.FileEditorDiff-stale` status line is always rendered, so assert its text, not its presence.
- `list_files_pending_updates` rows hold the node under `target` (`{ kind: "saved" | "private", id }`), next to `pendingUpdateId` and `revision`.
- To move between files without a reload (the chooser in `FileEditorInner` keeps state across nodes, which only an in-app move can exercise), navigate from page context: `const { app_router } = await import("/src/lib/app-router.ts"); await app_router().navigate({ to: "/w/$organizationName/$workspaceName/files", params: { organizationName: "personal", workspaceName: "home" }, search: (prev) => ({ ...prev, nodeId, view: "diff_editor" }) })`.
- Every such move between diff views logs `[pageerror] no diff result available`; that is Monaco's own (see `collab-yjs-comments-regression.md`), not an app fault.

Review exit checks:

- At a 1156px viewport with both sidebars open, check that preparation and conflict status text starts below the floating Pending bar. Copy, Retry, and Discard proposal must stay clear. The page must not overflow sideways. An empty status line must take no space.
- The assembled toolbar scrolls horizontally. Before treating a failed hit test as an overlap, check its clipping bounds and scroll position. Tab must bring each button fully into view; then test its center again. A clipped button's unscrolled center can land on a sidebar tab even though the visible controls work correctly.
- Accept all + save, content discard, and an ordinary failed branch reload return to the file's default editor with history replacement. A failed preparation reload keeps the old panes and offers Retry instead. Read `history.length` before and after an exit; it must not grow. Then use Back and assert the empty `.FileEditorDiffNonCollab` view does not mount.
- To check a mixed delete proposal, have the agent write the file and then run `rm` on the same path. Open its content review and use `Discard all pending changes in this file`. The toast says `Text change discarded. The delete is still pending.` The Pending list must still show `Deleted`, and a fresh row read must keep `pendingArchive` with no content base. Discard the delete row separately when resetting the fixture.
- To check a thrown branch reload, create two text hunks, accept one, and Save. Temporarily make the page client's `get_file_pending_update_state_page` query throw for only that fixture node during the reload. Expect `Failed to load the updated proposal. Open it again.` and an exit to the default editor. Restore the original query method immediately, then reopen the proposal to confirm it still loads. This checks the client failure path; it does not emulate a real server outage.

Fixture recipe: see "Non-Collaborative File Fixture" in `files.md`. Resolve active nodes by id or skip `archiveOperationId` when finding them by path. Inspect stale branches before opening Review, since Review now prepares them immediately.

### Pending Proposals After a Member Save

Use a collaboration-off file and the branch readback steps in the toggle recipe below. Give the accepted and proposed branches separate edits, then save a third edit far away through the normal editor. Before Review, check that the old proposal and all three branch texts are unchanged. The owner's agent reads and text search must return the retained draft. The next agent edit or shell write prepares the draft first. A direct stale upsert still refuses.

Repeat the passive read check after Restore. Wait for the saved content version to advance before checking the result; the Confirm click starts an asynchronous action. Before opening Review, compare the exact proposal, expiry, state IDs, state pages, and draft chunks with the baseline. Read and search must leave them unchanged. Opening Review may prepare the draft, so its later changes are expected.

For a saved file replaced by an image, check the retained text in Review, Copy, read-only typing, and Discard. Discard must leave the saved image unchanged. Use a fixture with collaboration off. If you turn it off while Review is open, preparation can still finish after the dialog closes. Leave Review and wait for that work before recording the Copy baseline.

Open Review and check the preparation status, read-only panes, and final branch texts. Both branches must include the member's edit while keeping accepted and proposed edits separate. Preparation must leave the saved file unchanged. Save accepted text, then save the remaining proposal; check exact saved text after each action. Repeat with Review mounted during another member Save.

Use overlapping edits to check conflict, Copy accepted text, Copy proposed text, Retry, and Discard. Retained unsent pane text must remain available to copy. If preparation settles and closes Review, only panes with unsent text should show a 30-second Copy toast. Closing a clean or confirmed draft must not warn about unsaved text. Hold an old draft response while preparation finishes and check that it cannot restore old panes. Record simulated races separately from normal browser checks.

Before Review, check single Accept refusal and bulk Accept skipping stale content. A pending delete keeps its own action. After successful Review, have the agent read again and confirm a fresh text write succeeds. Also check Markdown/frontmatter, saved-text search and metadata, keyboard access, and narrow layout.

### Pending Proposals Across Collaboration Changes

Run this recipe with matching backend and frontend code. Record the checks that ran and any limits before claiming a pass.

Use disposable files and a unique run id. Follow "Non-Collaborative File Fixture" in `files.md` for Markdown and real plain-text shapes. A `.txt` name passed to `create_text_node` still creates Markdown. Read `second-user-fixtures.md` before any check with a second member; keep the primary browser's login.

1. Save the file, then create a proposal through the client helper in "Diff Editor" above. Supply `stagedText` and `unstagedText` with separate edits to test partially accepted changes. Finish any pending new-file decision first.
2. Record the proposal id, `updatedAt`, three state ids, branch texts, and exact committed text. Use fresh authenticated HTTP queries for `get_file_pending_update` and `list_files_pending_updates`; the React client's subscription cache can return the state before a write. Fetch all three branches with `files_fetch_file_pending_update_yjs_state` and decode them with `contentRebaseRootKind ?? node.textKind`. Use a signed download for saved non-collaborative text. `files_fetch_file_yjs_state_and_text` returns null for those files; for collaborative files its `text` is a Result, so read `text._yay` after checking `_nay`.
3. Open Properties. Scope to `[data-files-properties-modal][data-open="true"]`, click `.FilesPropertiesModalCollaboration-checkbox`, and confirm with `Turn collaboration off`. Check the warning names the deleted edit history and comments. Check the confirm dialog opens with focus on Cancel.
4. Before opening Review, read the stored proposal again. Its id, old branch ids, text, and `updatedAt` must be unchanged, with `contentNeedsRebase: true`. `get_file_pending_update` also returns `currentYjsLastSequenceId` from the current file. That field is not stored on the proposal and changes across the switch. The Pending count must still include it and the row must say `Review to update`.
5. Try single and bulk content Accept before Review. They must keep marked content pending and explain why it needs review. Ordinary agent reads return committed text. An agent append or edit prepares its proposal automatically, then computes the write from the fresh proposed text. Run the read and write separately. Assert the old proposed edit and unrelated saved text survive, the new edit appears once, and saved content stays unchanged. Use separate fixtures for agent preparation and the Review preparation check below. A pending delete keeps its own action. A marked content-plus-move row's combined Accept still refuses. To test its separate move, use Diff's `Discard proposal` to remove only content, then accept the remaining move-only row. The Pending row's Discard removes both parts.
6. Open Review. Check the status `Updating this proposal for the file's current text…`. Typing, hunk actions, Save, Sync, and delayed draft writes must stay blocked until the prepared proposal and all three new states load. While preparation is held, try keyboard input and read both the visible panes and stored branch text again. Monaco's accessibility tree may report `readonly: false` even for its always-read-only original pane, so also inspect each editor's `readOnly` option and its actual response to input. Read the final proposal: the flag is gone, its base matches the current mode, and both branches keep their expected edits.
7. Save the staged edits. Read exact committed text and remaining proposal text, then save the remaining proposal. While ON, also test a separate live edit between the two saves. Confirm no duplicated accepted text and no lost edits. While OFF, an ordinary separate save makes the remaining proposal stale; opening Review prepares it against that saved text. A toast or screenshot alone does not prove a save.
8. Create a proposal while OFF and repeat by clicking the checkbox to turn it on (no confirm step). Check Markdown formatting against the actual new document text. Run both directions for `.md` and `.txt`, then repeat with Review already open in a second tab. Preserve unsent pane text for copying and check that late results cannot replace the current panes.
9. Before toggling, save a newer edit far from the proposal's edit. Switch modes and open Review; both edits must survive. Repeat with proposed `150` over saved `120` and `200`: accepting that line must save `150`. If saved text adds lines inside a rewritten section and the target cannot be matched, preparation must refuse while keeping both stored branches. Check `Copy accepted text`, `Copy proposed text`, Retry, and Discard for that refusal. Windows clipboard reads can use CRLF; normalize line endings before comparing.
10. With two authorized members on a non-default QA workspace, create one proposal per owner. The switch must keep both. Each member must see and prepare only their own proposal. Also check a proposal with a pending move and one with a pending delete. Create their content proposals first, wait for readback, then ask for one exact Bash move/delete command; a model can otherwise run its setup tools in parallel.
11. Check keyboard review, confirmation, Retry, and copy actions; status announcements; focus after loading; 200% zoom; and narrow layout. A smaller viewport is a reflow check, not proof of actual browser zoom. Screen the open Properties dialog, Pending panel, and the separate File actions toolbar with `auditAccessibility`, read `controlCount`, and inspect any reported overlap. If toolbar text is clipped, check whether Tab brings each control into view. Use the browser accessibility tree for names and states when needed.
12. Read `latestLogs({ sinceLastCall: true })` after every action. Save exact before/after text, proposal ids, assertions, logs, and relevant screenshots in the personal task folder. Record races that were observed separately from races covered only by tests. Move to Trash only the disposable fixtures after the final readback.

The toggle itself keeps proposal expiry unchanged. Opening Review may prepare immediately, so inspect the retained ids from another tab before opening it. Preparation writes no committed file text. OFF still removes the shared Yjs history and comment anchors; ON may change Markdown formatting. Existing stale proposals caused by an ordinary OFF save keep the behavior described above.

Also check ordinary draft typing in both modes after each change to the save path. Append six different text chunks 350 ms apart with Monaco `trigger("keyboard", "type")`. This tests the editor command and save path, not the browser's native keyboard input path. Record `getRawOptions().readOnly` before each command and the exact text after it. Let the writes settle, read the saved proposal through fresh HTTP queries, then reopen Review. Every added chunk must appear once. The pane must stay editable during its own ordinary draft save. Repeat after a full Save to check that new typing starts a new proposal. Do not count a run interrupted by HMR; reload after the source is frozen and start a fresh fixture.

### Collaborative section moves and deletions

For a collaborative move/delete check, create a pending paragraph edit, then use the Markdown editor's `executeEdits` and real Save button to move or delete that paragraph. Record `yjsLastSequenceId` before and after Save: it must stay the same while the sequence increases. Open Review and click `Sync with live file`. Read both visible panes and the stored staged/unstaged states. A unique moved paragraph keeps its new position; a deleted proposed paragraph returns in the proposed pane with its paragraph breaks. Save stays separate from Sync.

## Agent Sidebar

- Switch with `#app_file_editor_sidebar_tabs_agent`.
- On the **Agent** tab, `.FileNodeView-editor-sidebar-panel` should stay sticky during `.FileNodeView-editor-area` scroll.
- Verify `.AiChatComposer` remains visible near the bottom of the viewport after scrolling.

## Pending Changes Sidebar

- Switch with `#app_file_editor_sidebar_tabs_pending`.
- Panel region: `getByRole("region", { name: "Pending changes" })` (class `.FileEditorSidebarPending`); empty state is `.FileEditorSidebarPending-empty` ("No pending changes"). Since 2026-08-12 the empty state carries the `.FileEditorSidebarPending` root class too, so that class alone does not tell the two states apart — only the populated branch has `role="region"`.
- The panel is pinned to the viewport like the Agent tab: `.FileNodeView-editor-sidebar-panel` turns sticky and `.FileEditorSidebarPending` is `calc(100dvh - 92px)` tall at `top: 92`, with its own scroller. So on a long page (a folder after `Show more`) the panel height must stay near the viewport height, not the document height — a measured 4000+ px panel means the pinning rule stopped matching. The Comments tab is deliberately NOT pinned; it stays on the shared editor scroll surface for anchored comments.
- Source selector: `getByRole("combobox", { name: /^Pending changes source:/ })`. It contains `All changes`, `Your edits`, and one option per contributing persisted agent chat, newest change first, 20 at a time with a `Load more chats` option at the end. `Your edits` is the threadless group. Only `All changes` stays visible at count 0; every other source, `Your edits` included, is filtered out when it has no rows. Archived chats remain available and say `Archived` in their option detail.
- One pending doc can list several contributor chat ids. The same complete row must appear in each matching chat view. Counts overlap by design and do not need to add up to the All count.
- The server filters by source: the list reads the selected source's list key, so each source loads its own pages. A move row's `Replaced` caption comes from its own occupant query, so it stays correct when the occupant belongs to a different source.
- `Accept all` and `Discard all` act only on the currently shown rows and on the hidden folder drafts that hold them. `Accept all` saves each shown draft's pending parent folders first. `Discard all` sends the hidden folders of the selected source with `onlyIfEmpty`, so the server removes such a folder only when nothing else is left inside. Their accessible names are `Accept all shown pending changes` and `Discard all shown pending changes`; both are disabled when the selected source has no rows. If accepting a shown row would also settle or invalidate a hidden row, the app asks the user to switch to `All changes`.
- If the selected chat stops contributing after an accept, discard, expiry, or another live update, the selector returns to `All changes`.
- A single-row Accept can be refused because another row has to be saved first, and the refusal is silent unless you read the run's own result. After `mv A B` plus a new file created at the vacated `A`, `Accept changes to A` alone reports `Review could not finish. Check the remaining changes.` with `0 saved, 1 need review, 0 failed, 0 skipped, 0 stopped. 0 remaining.`, writes nothing, and leaves both proposals at their current revisions; `Accept all shown pending changes` on the same pair then reports `2 saved`. So read the numeric result line, not just whether a toast appeared, and expect a result dialog to stay open afterwards (see the `MyModalBackdrop` entry in `known-hazards.md`). Verified 2026-09-15.
- Items are listed newest change first. Captions are `Modified`, `Added`, `Moved`, `Replaced`, or `Deleted`.
- Move-only rows without a binary replacement are plain `.FileEditorSidebarPending-item-move` rows. Their path links open the moved node without `view=diff_editor`.
- A move proposal, including a mixed content-and-move proposal, uses an expandable size preview when it replaces a file and either file has no editable Yjs state. The preview shows removed and added size lines when the sizes differ, or `Size unchanged` when they match. Its path link opens the moved node without `view=diff_editor`.
- Content edits, copies, and mixed moves use `<details class="FileEditorSidebarPending-item">`. Their path links use `view=diff_editor` unless the row uses the size-only preview.
- For pointer QA, scope the row by its path link and click the first button inside its `summary`. Do not click the middle of `.FileEditorSidebarPending-item-summary`; the nested path link or action buttons may receive that click.
- For keyboard QA, focus the row's native `summary` and press `Enter`, then `Space`, in separate observe-act-observe steps. Verify each key toggles the preview, the path link and `Accept` / `Discard` buttons keep their accessible names, and the browser logs stay clean.
- Editable Markdown delete rows use the same expandable preview and prefetch their committed content. Binary and folder delete rows are plain rows with no chevron because there is no text diff to show.
- Per-item actions, scoped to the row, are `Accept` and `Discard`. `Accept` applies a pure move directly; content rows save the accepted content; copy rows install the whole-file replacement (content, type, shape, and collaboration mode); mixed rows apply the move before saving content. The same `All changes` guard protects hidden dependent rows.
- `Discard` removes the proposal or restores the committed path/content as required by its kind. Assert the reactive `list_files_pending_updates` result through list membership rather than a fixed index.
- Bulk actions are `Accept all` and `Discard all`.

### Accept / Discard Round Trip, With Readback

The per-row buttons are addressable by accessible name, so no DOM archaeology is needed. The name is
built from the row's kind and path (`file-editor-sidebar-pending.tsx`):

- content edit -> `Accept changes to <path>` / `Discard changes to <path>`
- delete -> `Accept delete of <path>` / `Discard delete of <path>`
- move or mixed -> `Accept move of <path> to <destinationPath>` / `Discard move of ...`

Dumping every action name in one call is the fastest way to see what a row really offers:

```js
await state.page.evaluate(() =>
	[...document.querySelectorAll('[role="region"][aria-label="Pending changes"] button[aria-label]')].map((b) =>
		b.getAttribute("aria-label"),
	),
);
// -> ["Pending changes source: All changes, 1 change", "Accept all shown pending changes",
//     "Discard all shown pending changes", "Accept changes to /qa/notes.md", "Discard changes to /qa/notes.md"]
```

**Getting a proposal in the first place.** Asking the agent to "create a file" is not enough: it
reaches for Bash, which writes the file directly and produces **no** pending row. Only the write
tools (`edit_file`, `set_file_metadata`, listed in `ai_chat_WRITE_TOOL_NAMES`) land in the review
lane. Name the tool in the prompt — "Use the edit_file tool (not Bash) on `<path>` and change X to Y.
Use edit_file only." — and the panel then shows "N pending file change(s) from this chat".

**Reading the committed text back.** Do not use `files_nodes_content:get_non_collaborative_file_content`
for this. A file the agent edited usually has collaboration on, and that door answers
`{ _nay: { message: "Not found" } }` for it, which reads like a missing file rather than a wrong door.
Open the node instead and read its editor: `?nodeId=<id>` then `.ProseMirror` `textContent` (rich
text) or `.monaco-editor .view-lines` (plain text). Get the id from its path with
`files_nodes.get_visible_target_by_path({ membershipId, path })`: it is `target.id`, and
`target.kind` is `"saved"`. Wait with `waitForSelector(".ProseMirror")`, not a fixed
`waitForTimeout` — nine seconds after the navigation the node was still null, and it resolved on a
later read.

Run both halves, because only the pair proves anything. Accept must change the committed text and
drop the row; Discard must drop the row and leave the text alone. Verified 2026-09-14 on a rich-text
Markdown file: 1 pending -> Accept -> 0 pending and the text moved from "first line" to "second
line"; a second proposal -> Discard -> 0 pending and the text stayed "second line". Check the row
count through `files_pending_list:list_files_pending_updates` as well as the panel, so a stale
render cannot pass for a settled proposal.

### Pending Source Selector QA

Use disposable files and a unique run id. Keep each browser action in its own observe-act-observe step and read the new page logs after every action.

1. Start with at least one threadless pending file, one file touched by chat A, one file touched by chat B, and one file touched by both chats. Reuse the same file from chat B after chat A so the stored pending doc gains both thread ids; do not expect separate per-chat diffs.
2. Open the Pending changes tab and assert that `All changes` shows every pending doc once. The options show no count. Select each source in turn and record the trigger's count (`.FileEditorSidebarPendingSourceSelect-count`, also in the trigger's name `Pending changes source: <label>, N changes`; `500+` past 500).
3. Select `Your edits`. Assert that only docs with an empty or unset `threadIds` field remain and that bulk actions are enabled only when this view has rows.
4. Select chat A, then chat B. Assert that the shared file appears in both views with identical path, caption, and preview. Also assert that each chat-only file appears only in its own view.
5. In a disposable source with at least two rows, accept or discard one per-row action. Assert that the count and list react without changing the selected source while that chat still contributes.
6. On disposable data, run a bulk action from one chat view. Confirm only its shown rows and their hidden parent folder drafts settle; rows that belong only to another chat or `Your edits` remain. A shared row settles for every source because it is one pending doc.
7. Create a cross-source move chain or swap, or a folder delete with a hidden descendant row. Try its source-scoped Accept and Accept all actions. Confirm both ask for `All changes` and no pending row settles.
8. Select a chat whose last row will settle. After that action, assert that the trigger falls back to `All changes`, not an empty missing-chat selection.
9. Refresh the page. Assert that the default source is `All changes`, thread titles resolve again without a visible error, and archived contributor chats remain in the list.
10. Keyboard: focus the combobox, press `Enter`, move with `ArrowDown`/`ArrowUp`, choose with `Enter`, reopen, and close with `Escape`. Check focus returns to the trigger and the selected option is announced by its label.
11. Narrow the editor sidebar and test browser zoom at 200%. The trigger label may truncate, but its count, chevron, bulk buttons, and row actions must remain reachable without horizontal page scrolling.
12. Run `state.appPlaywriterHarness.auditAccessibility({ selector: ".FileEditorSidebarPending", minTargetSize: 24 })`. Review its quick findings, then separately check focus order, semantic names, contrast, zoom fit, target size, and reduced-motion behavior.

The generic harness already has the needed primitives (`observe`, `latestLogs`, `auditAccessibility`, and normal Playwright locators). Keep this flow here unless a new helper is useful across unrelated routes.

## Helper Recipes

```js
async function writeInlineComment(page, text) {
	const form = page.getByRole("form", { name: "New document comment" });
	await form.locator('[contenteditable="true"][aria-label="Add comment to selection"]').fill(text);
	await form.getByRole("button", { name: "Submit comment" }).click();
}

async function replyInSidebarThread(page, threadRootText, replyText) {
	await page.locator("#app_file_editor_sidebar_tabs_comments").click();
	await page.locator(".FileEditorCommentsThread-summary").filter({ hasText: threadRootText }).first().click();
	const form = page.getByRole("form", { name: "Reply to comment" });
	await form.locator('[contenteditable="true"][aria-label="Reply to comment"]').fill(replyText);
	await form.getByRole("button", { name: "Reply to comment" }).click();
}
```

## Known Gotchas

- Do not use `{ force: true }`, `dispatchEvent`, or DOM `element.click()` to bypass editor/sidebar blockers.
- For native Monaco input, use the keyboard entry recipe above and check focus before typing. For controlled edits and undo steps, use `window.__qa.monaco()` plus `trigger("keyboard", "type", …)` / `executeEdits`, then read `getModel().getValue()`. Rich-text (TipTap) typing works normally. The Diff Editor section has the recipe for creating a draft as server state.
- The rich-text comment button depends on a live selection. If it is missing, reselect text and snapshot the toolbar/bubble controls.
- Contenteditable TipTap editors may appear as textboxes in snapshots but still fail `getByRole("textbox")`; use the scoped `contenteditable` + `aria-label` selector above.
- Right-sidebar content changes with the selected tab. Scope locators to comments or agent contexts after switching tabs.

## The Pending Changes Review Lane

The third right-sidebar panel lists the proposals waiting for review. Open it with the panel
tablist, not a bare role match (see the nested-tablist entry in `known-hazards.md`):

```js
await page.locator('.FileEditorSidebar-tabs-list [role="tab"]', { hasText: "Pending changes" }).first().click();
```

### Which agent action produces which proposal

The agent's tools do not all behave the same way, and picking the wrong one wastes a whole fixture:

- `edit_file` only edits a file that already exists. Asked to create one it answers
  `Error File not found: <path>`. It also cannot move a file.
- Bash `printf > file` on a new path creates a **pending file**, not a saved one: a private node with
  a `text` create intent and no `copiedFrom`. It only becomes saved when someone accepts it. A file
  that looks saved right after a Bash write is a file whose proposal you already accepted.
- Bash `cp` creates **pending nodes**: a pending folder for each missing parent plus a pending file.
  This is the only easy way to get a private (not yet saved) parent folder.
- Bash `mv` creates a **pending move** on the saved node. The node itself does not move yet.
- Bash `rm -r` creates a **pending delete** on the node.

`mv` then `rm` on the same file replaces the move, because a delete supersedes it. So build a
two-proposal fixture on two different nodes, or the second command quietly erases the first.

A copy only copies what is already saved. `cp -r` of a folder whose children are all still pending
gives you one pending folder and no children at all, which reads like the copy failed. To build a
fixture of saved files, write them, accept them, and read the pending list back to 0 before copying.

When you read a pending row, `copiedFrom` tells the two apart. A copied node has it set and points at
its source; a node the agent wrote from scratch has `copiedFrom: null`. Do not use the row `path` for
this, because a pending child of a pending folder is easy to misread as a copy sitting in the wrong
place.

### Row accessible names

Each row's buttons are named from the action and the path, so they are stable locators:

```text
Accept all shown pending changes      Discard all shown pending changes
Accept delete of <path>               Discard delete of <path>
Accept move of <path> to <dest>       Discard move of <path> to <dest>
Accept changes to <path>              Discard changes to <path>
```

`<dest>` is the projected destination. When the destination folder itself has a pending delete the
projection falls back to the source, so the label reads `Accept move of /a/x.md to /a/x.md`. That is
the app telling you the destination is going away, not a broken label.

### Reading the outcome of an Accept or Discard

Clicking Accept or Discard does not call a single door. It starts a review run
(`files_pending_update_runs.start` / `append_items` / `seal`) and opens `FilesPendingReviewModal`,
which reports progress and any refusal:

```js
const modal = document.querySelector(".FilesPendingReviewModal[data-open='true']");
modal.innerText.replace(/\s+/g, " ").trim();
// "Discard reviewed changes Review stopped. Check the remaining changes. 0 discarded, 1 need review,
//  0 failed, 0 skipped, 0 stopped. 0 remaining. Some linked changes were not selected. Open pending
//  changes to review them together. This action also affects unselected changes. Review them together."
```

The modal names only the row you selected. The rows it is waiting on are ids on the run, not text on
screen. To read them, find the run through the activity list and fetch it:

```js
const acts = await call("query", "activities_feed:list_page", {
	membershipId, section: "history", paginationOpts: { numItems: 6, cursor: null },
});
// Each activity's `source.id` is the run id. `files_pending_update_runs:get` returns null for the
// ids that belong to some other kind of run, so just try them in order.
const run = await call("query", "files_pending_update_runs:get", { membershipId, runId: act.source.id });
run.body.value.run.needsReviewIds;      // the proposals that had to be reviewed together
run.body.value.activity.errorMessage;   // the same sentence the modal shows
```

### Building a cross-chat dependency

Two proposals become one review unit when one is an ancestor of the other. Use two chats so the rows
carry different `threadIds`, and keep the two targets separate so neither command overwrites the
other's proposal. Both of these refuse with
`This action also affects unselected changes. Review them together.`

- **Saved parent, Accept.** Chat A: `mv <file> <otherFolder>/<file>`. Chat B: `rm -r <otherFolder>`.
  Accept the move row alone. The run refuses and `needsReviewIds` holds chat B's delete row.
- **Private parent, Discard.** Chat A: `cp -r <folder> <newName>`, which creates the pending folder
  and a pending child. Chat B: `cp <file> <newName>/<other>.md`, adding a second pending child from a
  different thread. Discard the folder row alone. `needsReviewIds` holds both children.

### Reading the pending rows from the page

`files_pending_list:list_files_pending_updates({ membershipId, listKey: "all", paginationOpts })`
returns short rows: `{ target, pendingUpdateId, revision, threadIds, hasReadyContent }`. `listKey` is
`"all"`, `"own"`, or a chat id. Load each row's view with
`files_pending_target:get_file_pending_target({ membershipId, target: row.target })`. The view holds
the document at `entry.pendingUpdate` and the saved or private node at `entry.node`:

```js
const view = res.body.value; // one get_file_pending_target answer, or null
({
	path: view?.entry.path, // projected path, moves and archives applied
	readiness: view?.readiness,
	canAccept: view?.canAccept,
	puId: view?.entry.pendingUpdate?._id,
	revision: view?.entry.pendingUpdate?.revision,
	move: view?.entry.pendingUpdate?.pendingMove ?? null,
	archive: view?.entry.pendingUpdate?.pendingArchive ?? null,
	threadIds: view?.entry.pendingUpdate?.threadIds ?? null,
});
```

`entry.path` is the projected path and `entry.node.path` is where the saved node still is. The
agent's `ls` shows a pending move at its new path too, so an `ls` readback alone cannot tell an
applied move from a proposed one. The tree rows are saved only and keep the old path until Accept.
Check that the pending list is empty before believing it.

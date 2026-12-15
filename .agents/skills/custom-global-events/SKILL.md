---
name: custom-global-events
description: Use when adding or changing app-wide custom events, or when subscribing to native window events through global-event.tsx. Covers the typed global_custom_event_* API, useGlobalCustomEvent, and the separate global_event_* native DOM listener helpers.
---

# Keep App And Native Events Separate

The module has two separate APIs. Do not mix them.

# App Custom Events

Declare each app custom event in the map owned by `global_custom_event_Event` in [global-event.tsx](../../../packages/app/src/lib/global-event.tsx).

`files::review_all_pending` carries `membershipId`. The review job dialog sends it when opening remaining changes. The matching workspace's pending sidebar resets its chat-source filter to All changes. A newly mounted sidebar already starts at All changes.

`files::open_browser` carries the membership and file target. A browser result link sends it to the Files view, which opens the browser panel even when that same file is already selected. It keeps the mounted editor and its draft.

`files::quote_selection` carries membership, `target: agent | comments`, and the shared file quote.
The rich editor sends it after a text selection. The matching saved-file sidebar selects the
target tab. Agent and Comments keep the request until the normal composer accepts it once.
It appends to the draft and waits through first-chat creation or message editing.

`files::open_trash` carries the membership and folder id. The folder menu sends it. The Files view opens a closed sidebar and sends it again after mount. The matching sidebar opens that folder's Trash.

`files::reveal_node` carries `membershipId` and `nodeId`. The open file's crumb menu (Reveal in sidebar) sends it. Two listeners handle it, in no fixed order. The file view clears the sidebar search through the route and, when the files panel is closed, opens the panel and sends the event again once the panel has mounted (the panel unmounts while closed, so the sidebar's listener was not there). The sidebar expands every folder above the row, waits until the row is visible, then scrolls to it and focuses it. During a search it also adds those folders to the expansion snapshot that comes back when the search closes, so a folder the user collapsed by hand stays open for the reveal.

This is a template, not a registered current event:

```ts
export class global_custom_event_Event extends XCustomEvent<{
	"feature::changed": {
		id: string;
	};
}> {}
```

Use these helpers for app custom events:

- `global_custom_event_dispatch`
- `global_custom_event_listen`
- `useGlobalCustomEvent`

Handlers receive the typed event object. Read the payload from `event.detail`.

```ts
global_custom_event_dispatch("feature::changed", { id: "example" });

useGlobalCustomEvent("feature::changed", (event) => {
	console.info(event.detail.id);
});
```

For non-React lifecycle control:

```ts
const controller = new AbortController();

const cleanup = global_custom_event_listen(
	"feature::changed",
	(event) => {
		console.info(event.detail.id);
	},
	{ signal: controller.signal },
);

controller.abort();
cleanup();
```

Keep custom keys centralized in `global_custom_event_Event`. Do not dispatch ad hoc `CustomEvent` strings elsewhere.

For a new typed custom event, use `module::event_name` unless the user defines another convention for that feature.

# Native Window Events

Use the non-custom helpers only for built-in DOM events typed by `GlobalEventHandlersEventMap`:

- `global_event_listen`
- `global_event_listen_all`
- `useGlobalEvent`
- `useGlobalEventList`

```ts
useGlobalEvent("keydown", (event) => {
	console.info(event.key);
});

useGlobalEventList(["pointerdown", "focusin"], (event) => {
	console.info(event.type);
});
```

Current native-event consumers include:

- [files-sidebar.tsx](../../../packages/app/src/components/files/files-sidebar.tsx)
- [file-editor-comments-sidebar.tsx](../../../packages/app/src/components/files/file-editor/file-editor-comments-sidebar.tsx)
- [file-editor-rich-text.tsx](../../../packages/app/src/components/files/file-editor/file-editor-rich-text/file-editor-rich-text.tsx)

# Implementation References

- Typed event base: `XCustomEvent` in [utils.ts](../../../packages/app/src/lib/utils.ts)
- Stale-closure-safe hook helper: `useLiveRef` in [utils-hooks.ts](../../../packages/app/src/hooks/utils-hooks.ts)

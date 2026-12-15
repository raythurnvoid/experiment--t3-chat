/*
Global custom events are used for cross-component communication without React context dependencies,
allowing for simple function calls to trigger events across different parts of the application.

They can be used also to listen and dispatch events outside of React components.
*/

import { useEffect } from "react";
import type { app_convex_Id } from "./app-convex-client.ts";
import { useLiveRef } from "../hooks/utils-hooks.ts";
import { XCustomEvent } from "./utils.ts";
import type { file_quotes_Quote } from "../../shared/file-quotes.ts";

// #region custom events
export class global_custom_event_Event extends XCustomEvent<{
	"files::review_all_pending": { membershipId: app_convex_Id<"organizations_workspaces_users"> };
	"files::quote_selection": {
		membershipId: app_convex_Id<"organizations_workspaces_users">;
		target: "agent" | "comments";
		quote: file_quotes_Quote;
	};
	"files::open_browser": {
		membershipId: app_convex_Id<"organizations_workspaces_users">;
		nodeId: string;
		targetKind: "saved" | "private";
	};
	"files::open_trash": {
		membershipId: app_convex_Id<"organizations_workspaces_users">;
		folderId: app_convex_Id<"files_nodes">;
	};
	"files::reveal_node": {
		membershipId: app_convex_Id<"organizations_workspaces_users">;
		nodeId: app_convex_Id<"files_nodes">;
	};
}> {}

declare global {
	interface Window {
		addEventListener<K extends keyof global_custom_event_Event["__map"]>(
			event: K,
			listener: (event: global_custom_event_Event["__map"][K]) => void,
			options?: AddEventListenerOptions,
		): void;

		removeEventListener<K extends keyof global_custom_event_Event["__map"]>(
			event: K,
			listener: (event: global_custom_event_Event["__map"][K]) => void,
			options?: EventListenerOptions,
		): void;
	}
}

export function global_custom_event_dispatch<K extends keyof global_custom_event_Event["__map"]>(
	event: K,
	payload: global_custom_event_Event["__map"][K]["detail"],
) {
	window.dispatchEvent(new global_custom_event_Event(event, { detail: payload }));
}

export function global_custom_event_listen<K extends keyof global_custom_event_Event["__map"]>(args: {
	event: K;
	handler: (event: global_custom_event_Event["__map"][K]) => void;
	options?: { signal?: AbortSignal };
}) {
	const { event, handler, options } = args;

	window.addEventListener(event, handler, options);

	return function cleanup() {
		window.removeEventListener(event, handler);
	};
}

export function useGlobalCustomEvent<K extends keyof global_custom_event_Event["__map"]>(
	name: K,
	handler: (event: global_custom_event_Event["__map"][K]) => void,
) {
	const handlerRef = useLiveRef(handler);

	useEffect(() => {
		return global_custom_event_listen({ event: name, handler: (event) => handlerRef.current(event) });
	}, [name]);
}
// #endregion custom events

// #region global events
export function global_event_listen<K extends keyof GlobalEventHandlersEventMap>(args: {
	event: K;
	handler: (event: GlobalEventHandlersEventMap[K]) => void;
	options?: AddEventListenerOptions;
}) {
	const { event, handler, options } = args;

	window.addEventListener(event, handler, options);

	return function cleanup() {
		window.removeEventListener(event, handler, options);
	};
}

export function global_event_listen_all<K extends keyof GlobalEventHandlersEventMap>(args: {
	events: K[];
	handler: (event: GlobalEventHandlersEventMap[K]) => void;
	options?: AddEventListenerOptions;
}) {
	const { events, handler, options } = args;

	events.forEach((event) => {
		window.addEventListener(event, handler, options);
	});

	return function cleanup() {
		events.forEach((event) => {
			window.removeEventListener(event, handler, options);
		});
	};
}

export function useGlobalEvent<K extends keyof GlobalEventHandlersEventMap>(args: {
	event: K;
	handler: (event: GlobalEventHandlersEventMap[K]) => void;
	options?: AddEventListenerOptions;
}) {
	const { event, handler, options } = args;

	const handlerRef = useLiveRef(handler);

	useEffect(() => {
		return global_event_listen({ event, handler: (e) => handlerRef.current(e), options });
	}, [event]);
}

export function useGlobalEventList<K extends keyof GlobalEventHandlersEventMap>(args: {
	events: K[];
	handler: (event: GlobalEventHandlersEventMap[K]) => void;
	options?: AddEventListenerOptions;
}) {
	const { events, handler, options } = args;

	const handlerRef = useLiveRef(handler);

	useEffect(() => {
		return global_event_listen_all({ events, handler: (e) => handlerRef.current(e), options });
	}, [events]);
}
// #endregion global events

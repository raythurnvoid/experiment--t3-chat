import { Chat, useChat } from "@ai-sdk/react";
import { DefaultChatTransport, isFileUIPart, type ChatOnFinishCallback, type FileUIPart } from "ai";
import {
	createContext,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { useAction, useMutation, usePaginatedQuery, useQueries, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { create } from "zustand";

import type { api_schemas_Main } from "@/lib/api-schemas.ts";
import { AppAuthProvider } from "@/components/app-auth.tsx";
import { app_fetch_main_api_url } from "@/lib/fetch.ts";
import { app_convex, app_convex_api, type app_convex_Id } from "@/lib/app-convex-client.ts";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { objects_equal_deep } from "@/lib/object.ts";
import { app_local_storage_get_value, app_local_storage_set_value, type storage_local_Key } from "@/lib/storage.ts";
import { should_never_happen } from "@/lib/utils.ts";
import { generate_id, get_id_generator } from "../../shared/generated-ids.ts";
import { browser_intent_schema, type browser_Intent } from "../../shared/browser-intent.ts";
import { file_quotes_parse_draft } from "../../shared/file-quotes.ts";
import type { ai_chat_UiContext } from "../../shared/ai-chat-ui-context.ts";
import { ai_chat_ui_context_get_shown, ai_chat_ui_context_read_plugin_context } from "@/lib/ai-chat-ui-context.ts";
import { ai_chat_ui_instance_get_id } from "@/lib/ai-chat-ui-instance.ts";
import { useFn, useLiveRef } from "./utils-hooks.ts";
import {
	type ai_chat_UiMessage,
	ai_chat_DEFAULT_MODEL_ID,
	ai_chat_DEFAULT_MODE_ID,
	ai_chat_get_message_draft,
	ai_chat_is_model_id,
	ai_chat_is_mode_id,
	ai_chat_is_optimistic_thread_id,
	ai_chat_thread_is_unread,
	type ai_chat_ModelId,
	type ai_chat_ModeId,
	type ai_chat_OptimisticThreadId,
	type ai_chat_Thread,
} from "@/lib/ai-chat.ts";

type ThreadChatArgs = {
	chatId: string | null;
	initialMessages?: ai_chat_UiMessage[] | undefined;
	prepareSendMessagesRequest: NonNullable<DefaultChatTransport<ai_chat_UiMessage>["prepareSendMessagesRequest"]>;
	onFinish?: (options: ThreadChatOnFinish) => void;
};

export type AiChatQueuedUserMessage = {
	id: ReturnType<typeof generate_id<"ai_message">>;
	text: string;
	attachments: readonly FileUIPart[];
	selectedModelId: ai_chat_ModelId;
	selectedModeId: ai_chat_ModeId;
	browserIntent: browser_Intent;
	/**
	 * The screen info when the user queued the message. The message is sent later, maybe from another
	 * screen.
	 */
	uiContext: ai_chat_UiContext | null;
};

type ThreadSession = {
	chat: Chat<ai_chat_UiMessage> | null;
	composerId: string;
	draftComposerText: string;
	draftComposerAttachments: readonly FileUIPart[];
	selectedModelId?: ai_chat_ModelId;
	selectedModeId?: ai_chat_ModeId;
	queuedUserMessages: readonly AiChatQueuedUserMessage[];
	queuedUserMessageEdit: AiChatQueuedUserMessage | null;
	isQueueReordering: boolean;
	queuePauseReason: "error" | "stop" | null;
	claimedQueuedUserMessageId: AiChatQueuedUserMessage["id"] | null;
	activeRequestToken: symbol | null;
	isArchivePending: boolean;
	/**
	 * Optional branch anchor (Convex message id).
	 *
	 * This should point at the selected assistant-variant root message id.
	 * - `undefined`: default to the latest Convex message in the thread
	 * - `null`: use the root branch
	 */
	anchorId: string | null | undefined;
	/**
	 * Where each loaded older page of the shown branch starts, oldest last. Empty shows only the
	 * newest page.
	 */
	historyFromIds: readonly string[];
	streamingTitle?: string;
};

type ThreadChatOnFinish = Parameters<ChatOnFinishCallback<ai_chat_UiMessage>>[0] & {
	chatId: string;
};

type UseChatResult = ReturnType<typeof useChat<ai_chat_UiMessage>>;

export type AiChatOptimisticThreadId = ai_chat_OptimisticThreadId;

type StoreState = {
	membershipId: string | null;
	draftSelectedModelId: ai_chat_ModelId;
	draftSelectedModeId: ai_chat_ModeId;
	threadById: Map<string, ThreadSession>;
	messageById: Map<string, ai_chat_UiMessage>;
	activeMessageIdsByThreadId: Map<string, readonly string[]>;
	branchSiblingIdsByMessageId: Map<string, readonly string[]>;
	failedSendUserMessageIdByThreadId: Map<string, string | null>;
	failedSendErrorMessageByThreadId: Map<string, string | null>;
	editingMessageIdByThreadId: Map<string, string | null>;
};

const DERIVED_CACHE_CLEAR_INTERVAL_MS = 60 * 60 * 1000;
const QUEUED_USER_MESSAGE_LIMIT = 10;
const EMPTY_QUEUED_USER_MESSAGES: readonly AiChatQueuedUserMessage[] = [];

type AiChatLiveThreadJob = FunctionReturnType<typeof app_convex_api.ai_chat_files_view.list_live_thread_jobs>[number];
const EMPTY_LIVE_THREAD_JOBS: readonly AiChatLiveThreadJob[] = [];

type BranchPage = FunctionReturnType<typeof app_convex_api.ai_chat_runs.branch_page>;
const EMPTY_HISTORY_FROM_IDS: readonly string[] = [];

/**
 * After Stop, the server ends the stream itself once it saved the partial reply. The browser
 * aborts the request only if the stream is still open after this long.
 */
const STOP_ABORT_AFTER_MS = 8_000;

/**
 * Cache persisted Convex messages by their message id so query refreshes do not recreate old UIMessage objects.
 * A reply node changes while its run saves steps, and every change raises its `version`.
 */
const persistedUiMessageById = new Map<string, { version: number; uiMessage: ai_chat_UiMessage }>();
// `chat.id` changes as soon as the stream returns the persisted thread id. Keep
// Zustand's current thread id separate because the session moves after Convex syncs.
const threadIdByChat = new WeakMap<Chat<ai_chat_UiMessage>, string>();

async function ai_chat_fetch(input: RequestInfo | URL, init?: RequestInit) {
	let response = await fetch(input, init);

	while (response.status === 429 || response.status === 409) {
		const body: unknown = await response
			.clone()
			.json()
			.catch(() => null);
		const retryAfterMs = typeof body === "object" && body !== null && "retryAfterMs" in body ? body.retryAfterMs : null;
		if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
			return response;
		}
		// A 409 means another run holds the chat (another tab, or a job wake run). The server saved
		// nothing, so the same request can go again. Cap each wait so a long run re-checks.
		const waitMs = response.status === 409 ? Math.min(retryAfterMs, 30_000) : retryAfterMs;

		// Keep the same AI SDK request active while the server asks us to wait: the chat
		// bucket refills on 429, the other run ends on 409.
		// Stop aborts this wait through the request signal.
		await new Promise<void>((resolve, reject) => {
			const signal = init?.signal;
			if (signal?.aborted) {
				reject(signal.reason);
				return;
			}

			const timeoutId = setTimeout(() => {
				signal?.removeEventListener("abort", handleAbort);
				resolve();
			}, waitMs);
			const handleAbort = () => {
				clearTimeout(timeoutId);
				reject(signal?.reason);
			};
			signal?.addEventListener("abort", handleAbort, { once: true });
		});

		response = await fetch(input, init);
	}

	return response;
}

/**
 * Share one cache cleanup interval across every mounted chat controller.
 */
let cacheClearIntervalId: ReturnType<typeof setInterval> | undefined;
let cacheClearIntervalConsumerCount = 0;

/**
 * Normalize identity once so send/retry logic can trust `metadata.convexId`
 * instead of re-resolving client-generated ids at every call site.
 */
function mutate_message_metadata(
	mut_message: ai_chat_UiMessage,
	args: {
		convexId: string;
		convexParentId: string | null;
		parentClientGeneratedId: string | null;
	},
) {
	mut_message.metadata ??= {
		parentClientGeneratedId: args.parentClientGeneratedId,
	} satisfies NonNullable<ai_chat_UiMessage["metadata"]>;
	mut_message.metadata.convexId = args.convexId;
	mut_message.metadata.convexParentId = args.convexParentId;
	mut_message.metadata.parentClientGeneratedId = args.parentClientGeneratedId;
}

export type AiChatRuntimeActions = {
	addToolOutput: UseChatResult["addToolOutput"];
	resumeStream: UseChatResult["resumeStream"];
	stop: () => void;
	setSelectedModelId: (modelId: ai_chat_ModelId) => void;
	setSelectedModeId: (modeId: ai_chat_ModeId) => void;
	sendUserText: (args: {
		threadId: string;
		value: string;
		options?: { messageId?: string; attachments?: FileUIPart[] };
	}) => boolean;
	regenerate: (threadId: string, messageId: string) => void;
	branchChat: (threadId: string, messageId?: string) => void;
	selectBranchAnchor: (threadId: string, anchorId: string | null) => void;
	setEditingMessageId: (threadId: string, messageId: string | null) => void;
};

type FullPageStorageKey = Extract<storage_local_Key, `app_state::ai_chat_last_open::scope::${string}`>;

type SidebarSelectedTabStorageKey = Extract<
	storage_local_Key,
	`app_state::file_editor_sidebar_agent_selected_tab::scope::${string}`
>;

type SidebarOpenTabsStorageKey = Extract<
	storage_local_Key,
	`app_state::file_editor_sidebar_open_tabs::scope::${string}`
>;

export type AiChatControllerStorageKey = FullPageStorageKey | SidebarSelectedTabStorageKey;

type SelectionSetOptions = {
	persist?: boolean;
};

type SelectionNext = string | null | ((previousThreadId: string | null) => string | null);

type SelectionContextValue = {
	browserIntent: browser_Intent | null | undefined;
	pluginPage: AiChatController_Props["pluginPage"];
	selectedThreadId: string | null;
	setSelectedThreadId: (next: SelectionNext, options?: SelectionSetOptions) => void;
	removeThreadSelection: (threadId: string) => void;
};

const SelectionContext = createContext<SelectionContextValue | null>(null);

export type AiChatController_Props = {
	storageKey: AiChatControllerStorageKey;
	/**
	 * The plugin page open next to this chat. Every send names it, so the agent gets that page's tools.
	 * Null when the chat is not beside a plugin page.
	 */
	pluginPage: { pluginName: string; pageId: string } | null;
	initialSelectedThreadId?: string | null;
	children?: ReactNode;
};

const SIDEBAR_SELECTED_TAB_STORAGE_KEY_PREFIX = "app_state::file_editor_sidebar_agent_selected_tab::scope::";
const SIDEBAR_OPEN_TABS_STORAGE_KEY_PREFIX = "app_state::file_editor_sidebar_open_tabs::scope::";

function is_sidebar_selected_tab_storage_key(
	storageKey: AiChatControllerStorageKey,
): storageKey is SidebarSelectedTabStorageKey {
	return storageKey.startsWith(SIDEBAR_SELECTED_TAB_STORAGE_KEY_PREFIX);
}

function get_sidebar_open_tabs_storage_key(storageKey: SidebarSelectedTabStorageKey): SidebarOpenTabsStorageKey {
	return storageKey.replace(
		SIDEBAR_SELECTED_TAB_STORAGE_KEY_PREFIX,
		SIDEBAR_OPEN_TABS_STORAGE_KEY_PREFIX,
	) as SidebarOpenTabsStorageKey;
}

function get_initial_selected_thread_id(
	storageKey: AiChatControllerStorageKey,
	initialSelectedThreadId?: string | null,
) {
	if (initialSelectedThreadId !== undefined) {
		return initialSelectedThreadId;
	}

	const selectedThreadId = app_local_storage_get_value(storageKey);
	if (!is_sidebar_selected_tab_storage_key(storageKey)) {
		return selectedThreadId;
	}

	const openTabs = app_local_storage_get_value(get_sidebar_open_tabs_storage_key(storageKey));
	const selectedOpenTab = openTabs.find((tab) => tab.id === selectedThreadId);
	return selectedOpenTab?.id ?? openTabs.at(-1)?.id ?? null;
}

function ControllerProvider(props: AiChatController_Props) {
	const { storageKey, pluginPage, initialSelectedThreadId, children } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const preferences = useQuery(app_convex_api.files_browser_preferences.current_browser_preferences, { membershipId });
	const browserIntent = preferences
		? ({ policyRevision: preferences.policyRevision } satisfies browser_Intent)
		: preferences;

	const [selectedThreadId, setSelectedThreadIdState] = useState(() =>
		get_initial_selected_thread_id(storageKey, initialSelectedThreadId),
	);
	const selectedThreadIdRef = useRef(selectedThreadId);

	const setSelectedThreadId = useFn<SelectionContextValue["setSelectedThreadId"]>((next, options) => {
		const previousThreadId = selectedThreadIdRef.current;
		const nextThreadId = typeof next === "function" ? next(previousThreadId) : next;
		if (nextThreadId === previousThreadId) {
			return;
		}

		// Keep the latest selected id available synchronously for optimistic-id upgrade races.
		selectedThreadIdRef.current = nextThreadId;
		if (options?.persist === true && nextThreadId) {
			app_local_storage_set_value(storageKey, nextThreadId);
		}
		setSelectedThreadIdState(nextThreadId);
	});

	const removeThreadSelection = useFn((threadId: string) => {
		// Sidebar storage restores selection, so close the tab before clearing it.
		let nextThreadId: string | null = null;
		if (is_sidebar_selected_tab_storage_key(storageKey)) {
			const openTabsStorageKey = get_sidebar_open_tabs_storage_key(storageKey);
			const openTabs = app_local_storage_get_value(openTabsStorageKey);
			const closedTabIndex = openTabs.findIndex((tab) => tab.id === threadId);
			const nextOpenTabs = openTabs.filter((tab) => tab.id !== threadId);
			nextThreadId = (nextOpenTabs[closedTabIndex - 1] ?? nextOpenTabs[closedTabIndex] ?? nextOpenTabs[0])?.id ?? null;
			app_local_storage_set_value(openTabsStorageKey, nextOpenTabs);
		}
		if (app_local_storage_get_value(storageKey) === threadId) {
			app_local_storage_set_value(storageKey, nextThreadId);
		}
		setSelectedThreadId((current) => (current === threadId ? nextThreadId : current), { persist: false });
	});

	// Clear the shared store even on surfaces that mount only the runtime hook.
	// Hooks hide the old membership's sessions before this layout effect runs.
	useLayoutEffect(() => {
		if (useStore.getState().membershipId === membershipId) {
			return;
		}
		for (const threadId of useStore.getState().threadById.keys()) {
			stop_and_delete_thread_session(threadId);
		}
		useStore.actions.clearRenderState();
		persistedUiMessageById.clear();
		optimisticThreadListItemByKey.clear();
		useStore.setState({ membershipId, threadById: new Map() });
	}, [membershipId]);

	const value = {
		browserIntent,
		pluginPage,
		selectedThreadId,
		setSelectedThreadId,
		removeThreadSelection,
	} satisfies SelectionContextValue;

	return <SelectionContext.Provider value={value}>{children}</SelectionContext.Provider>;
}

function useControllerSelection() {
	const selection = useContext(SelectionContext);
	if (!selection) {
		throw new Error("AiChatController hooks must be used inside AiChatController");
	}

	return selection;
}

function readonly_string_arrays_equal(a: readonly string[] | undefined, b: readonly string[]) {
	if (!a || a.length !== b.length) {
		return false;
	}

	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) {
			return false;
		}
	}

	return true;
}

const EMPTY_MESSAGE_METADATA: Record<string, unknown> = {};

// AI SDK can return fresh UIMessage objects for the same persisted tool result.
// Compare the render-relevant fields so no-op syncs keep the existing message reference.
function ui_messages_have_equal_render_content(a: ai_chat_UiMessage, b: ai_chat_UiMessage) {
	if (a === b) {
		return true;
	}
	if (a.id !== b.id || a.role !== b.role) {
		return false;
	}

	return (
		objects_equal_deep(a.parts, b.parts) &&
		objects_equal_deep(a.metadata ?? EMPTY_MESSAGE_METADATA, b.metadata ?? EMPTY_MESSAGE_METADATA)
	);
}

function create_optimistic_thread(tenant: {
	organizationId: string;
	workspaceId: string;
	threadId: AiChatOptimisticThreadId;
}): ai_chat_Thread {
	const now = Date.now();
	return {
		_id: tenant.threadId as app_convex_Id<"ai_chat_threads">,
		_creationTime: now,
		organizationId: tenant.organizationId,
		workspaceId: tenant.workspaceId,
		clientGeneratedId: tenant.threadId,
		title: null,
		archived: false,
		starred: false,
		runtime: "aisdk_5",
		createdBy: "" as app_convex_Id<"users">,
		updatedBy: "" as app_convex_Id<"users">,
		updatedAt: now,
		lastMessageAt: now,
		readAt: now,
		newestNodeId: null,
	};
}

const optimisticThreadListItemByKey = new Map<string, ai_chat_Thread>();
function get_optimistic_thread_list_item(tenant: {
	organizationId: string;
	workspaceId: string;
	threadId: AiChatOptimisticThreadId;
}) {
	const key = `${tenant.organizationId}:${tenant.workspaceId}:${tenant.threadId}`;
	let optimisticThread = optimisticThreadListItemByKey.get(key);
	if (!optimisticThread) {
		// Build fake list items once per client id so restored blank tabs do not flicker on every render.
		optimisticThread = create_optimistic_thread(tenant);
		optimisticThreadListItemByKey.set(key, optimisticThread);
	}
	return optimisticThread;
}

/**
 * The screen info goes first, so the model reads it before the question.
 */
function get_ui_context_parts(uiContext: ai_chat_UiContext | null) {
	return uiContext ? [{ type: "data-ui-context" as const, data: uiContext }] : [];
}

/**
 * The plugin text for this request. It goes in the request body, never in the message parts, so it
 * reaches the model for this turn only and is not saved in the chat.
 */
async function get_request_plugin_context(messages: ai_chat_UiMessage[]) {
	// A send ends with the new user message. A regenerate ends with the stored user message it answers
	// again. Edit and retry keep the screen info of the message they replace.
	const triggerMessage = messages.at(-1)?.role === "user" ? messages.at(-1) : undefined;
	const uiContext = triggerMessage?.parts.find((part) => part.type === "data-ui-context")?.data ?? null;
	const context = await ai_chat_ui_context_read_plugin_context(uiContext);
	return context && uiContext?.plugin
		? { pluginName: uiContext.plugin.pluginName, kind: uiContext.plugin.kind, ...context }
		: null;
}

function message_has_visible_parts(message: ai_chat_UiMessage) {
	return message.parts.some((part) => {
		if ((part.type.startsWith("data-") && part.type !== "data-file-quote") || part.type === "step-start") {
			return false;
		}

		if ("text" in part) {
			return part.text.trim().length > 0;
		}

		return true;
	});
}

function get_message_selected_model_id(message?: ai_chat_UiMessage | null) {
	const selectedModelId = message?.metadata?.selectedModelId;
	if (!selectedModelId || !ai_chat_is_model_id(selectedModelId)) {
		return undefined;
	}

	return selectedModelId;
}

function get_message_selected_mode_id(message?: ai_chat_UiMessage | null) {
	const selectedModeId =
		message?.metadata?.selectedModeId ?? (message?.metadata as { selectedMode?: string } | undefined)?.selectedMode;
	if (!selectedModeId || !ai_chat_is_mode_id(selectedModeId)) {
		return undefined;
	}

	return selectedModeId;
}

function get_message_parent(args: {
	message: ai_chat_UiMessage;
	pendingMessagesById: Map<string, ai_chat_UiMessage>;
	persistedMessagesById: Map<string, ai_chat_UiMessage> | undefined;
}) {
	const convexParentId = args.message.metadata?.convexParentId;
	// An older edit can keep saved parents in the SDK outside the loaded page.
	if (convexParentId) {
		const parent = args.pendingMessagesById.get(convexParentId) ?? args.persistedMessagesById?.get(convexParentId);
		if (parent) return parent;
	}

	// The saved parent may not have arrived through the query yet.
	const parentClientGeneratedId = args.message.metadata?.parentClientGeneratedId;
	return parentClientGeneratedId ? args.pendingMessagesById.get(parentClientGeneratedId) : undefined;
}

const thread_session_create = (args?: {
	chat?: Chat<ai_chat_UiMessage> | null;
	chatArgs?: ThreadChatArgs | undefined;
	selectedModelId?: ai_chat_ModelId;
	selectedModeId?: ai_chat_ModeId;
}) => {
	return {
		chat: args?.chat ?? (args?.chatArgs ? create_chat_instance(args.chatArgs) : null),
		composerId: crypto.randomUUID(),
		draftComposerText: "",
		draftComposerAttachments: [],
		selectedModelId: args?.selectedModelId,
		selectedModeId: args?.selectedModeId,
		queuedUserMessages: [],
		queuedUserMessageEdit: null,
		isQueueReordering: false,
		queuePauseReason: null,
		claimedQueuedUserMessageId: null,
		activeRequestToken: null,
		isArchivePending: false,
		anchorId: undefined,
		historyFromIds: [],
		streamingTitle: undefined,
	} satisfies ThreadSession;
};

/**
 * The `branch_page` args of each loaded page of the shown branch, newest page first. The newest
 * page ends where the first older page starts, so a new message never opens a gap between them.
 */
function get_branch_page_args(args: {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	threadId: string;
	anchorId: string | null;
	historyFromIds: readonly string[];
}) {
	const { membershipId, threadId, anchorId, historyFromIds } = args;
	return [
		{ membershipId, threadId, anchorId, fromId: null, stopId: historyFromIds[0] ?? null },
		...historyFromIds.map((fromId, index) => ({
			membershipId,
			threadId,
			anchorId: null,
			fromId,
			stopId: historyFromIds[index + 1] ?? null,
		})),
	] as const;
}

function create_chat_instance(args: ThreadChatArgs) {
	const chat = new Chat<ai_chat_UiMessage>({
		id: args.chatId ?? generate_id("ai_thread"),
		generateId: get_id_generator("ai_message"),
		...(args.initialMessages ? { messages: args.initialMessages } : {}),
		transport: new DefaultChatTransport({
			api: app_fetch_main_api_url("/api/chat"),
			fetch: ai_chat_fetch,
			prepareSendMessagesRequest: async (options) => {
				if (!threadIdByChat.has(chat)) {
					throw new Error("Chat is no longer available");
				}
				const request = await args.prepareSendMessagesRequest(options);
				// Access can be refused while the auth token is loading.
				if (!threadIdByChat.has(chat)) {
					throw new Error("Chat is no longer available");
				}
				return request;
			},
		}),
		onData: (part) => {
			if (!part.type?.startsWith("data-")) {
				return;
			}

			switch (part.type) {
				case "data-thread-id": {
					// The server emits `data-thread-id` *during the stream* when it created a new thread.
					//
					// We start in an "optimistic thread" (client-generated id) to let the UI show a New Chat entry instantly.
					// Once the server returns the real Convex thread id, we:
					// - create / update a "persisted session" keyed by the real id
					// - keep the optimistic session selected while streaming (avoid mid-stream `Chat` recreation)
					// - schedule a "selection swap" to the real thread after streaming ends
					//
					// Sidebar dedupe (see below) ensures we don't show BOTH optimistic + persisted entries.

					// @ts-expect-error: Overwrite the readonly chat id to the persisted thread id.
					chat.id = part.data.threadId;

					return;
				}
				case "data-chat-title": {
					useStore.actions.setSession(chat.id, (prev) => {
						if (!prev) {
							return;
						}

						return {
							...prev,
							streamingTitle: part.data.title,
						};
					});
					return;
				}
				default: {
					return;
				}
			}
		},
		onFinish: (options) => {
			// A privacy cleanup drops the local messages of the aborted private reply.
			if (!threadIdByChat.has(chat)) {
				chat.messages = [];
				return;
			}
			args.onFinish?.({ ...options, chatId: chat.id });
		},
	});

	return chat;
}

const useStore = ((/* iife */) => {
	const store = create<StoreState>(() => ({
		membershipId: null,
		draftSelectedModelId: ai_chat_DEFAULT_MODEL_ID,
		draftSelectedModeId: ai_chat_DEFAULT_MODE_ID,
		threadById: new Map(),
		messageById: new Map(),
		activeMessageIdsByThreadId: new Map(),
		branchSiblingIdsByMessageId: new Map(),
		failedSendUserMessageIdByThreadId: new Map(),
		failedSendErrorMessageByThreadId: new Map(),
		editingMessageIdByThreadId: new Map(),
	}));

	return Object.assign(store, {
		actions: {
			getSession(threadId: string) {
				return store.getState().threadById.get(threadId) ?? null;
			},
			setSession<T extends ThreadSession | void>(threadId: string, session: (prev: ThreadSession | null) => T) {
				const prev = store.getState().threadById.get(threadId) ?? null;
				const next = session(prev);

				if (next === undefined) {
					return next;
				}

				if (prev?.chat && prev.chat !== next.chat && threadIdByChat.get(prev.chat) === threadId) {
					threadIdByChat.delete(prev.chat);
				}
				if (next.chat) {
					threadIdByChat.set(next.chat, threadId);
				}
				store.setState((state) => {
					return { threadById: new Map(state.threadById.set(threadId, next)) };
				});

				return next;
			},
			deleteSession(threadId: string) {
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					if (!session) {
						return state;
					}

					if (session.chat && threadIdByChat.get(session.chat) === threadId) {
						threadIdByChat.delete(session.chat);
					}
					const threadById = new Map(state.threadById);
					threadById.delete(threadId);
					return { threadById };
				});
			},
			enqueueQueuedUserMessage(threadId: string, message: AiChatQueuedUserMessage) {
				let didEnqueue = false;
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					if (!session || session.queuedUserMessages.length >= QUEUED_USER_MESSAGE_LIMIT) {
						return state;
					}

					const threadById = new Map(state.threadById);
					threadById.set(threadId, {
						...session,
						queuedUserMessages: [...session.queuedUserMessages, message],
					});
					didEnqueue = true;
					return { threadById };
				});

				return didEnqueue;
			},
			startQueuedUserMessageEdit(threadId: string, messageId: AiChatQueuedUserMessage["id"]) {
				let didStart = false;
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					const message = session?.queuedUserMessages.find((queuedMessage) => queuedMessage.id === messageId);
					if (!session || !message) {
						return state;
					}

					didStart = true;
					if (session.queuedUserMessageEdit?.id === messageId) {
						return state;
					}

					const threadById = new Map(state.threadById);
					threadById.set(threadId, {
						...session,
						queuedUserMessageEdit: { ...message },
					});
					return { threadById };
				});

				return didStart;
			},
			updateQueuedUserMessageEdit(threadId: string, message: AiChatQueuedUserMessage) {
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					const edit = session?.queuedUserMessageEdit;
					if (
						!session ||
						!edit ||
						edit.id !== message.id ||
						(edit.text === message.text &&
							edit.attachments === message.attachments &&
							edit.selectedModelId === message.selectedModelId &&
							edit.selectedModeId === message.selectedModeId)
					) {
						return state;
					}

					const threadById = new Map(state.threadById);
					threadById.set(threadId, {
						...session,
						queuedUserMessageEdit: message,
					});
					return { threadById };
				});
			},
			saveQueuedUserMessageEdit(args: { threadId: string; messageId: AiChatQueuedUserMessage["id"]; text: string }) {
				const { threadId, messageId, text } = args;

				let didSave = false;
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					const edit = session?.queuedUserMessageEdit;
					const messageIndex = session?.queuedUserMessages.findIndex((message) => message.id === messageId) ?? -1;
					// An image-only queued message legitimately has empty text, so refuse the
					// save only when both the text and the edit's attachments are empty.
					if (
						!session ||
						!edit ||
						edit.id !== messageId ||
						messageIndex < 0 ||
						(!text.trim() && edit.attachments.length === 0)
					) {
						return state;
					}

					const queuedUserMessages = [...session.queuedUserMessages];
					queuedUserMessages[messageIndex] = { ...edit, text };

					const threadById = new Map(state.threadById);
					threadById.set(threadId, {
						...session,
						queuedUserMessages,
						queuedUserMessageEdit: null,
					});
					didSave = true;
					return { threadById };
				});

				return didSave;
			},
			cancelQueuedUserMessageEdit(threadId: string, messageId: AiChatQueuedUserMessage["id"]) {
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					if (!session || session.queuedUserMessageEdit?.id !== messageId) {
						return state;
					}

					const threadById = new Map(state.threadById);
					threadById.set(threadId, {
						...session,
						queuedUserMessageEdit: null,
					});
					return { threadById };
				});
			},
			setQueuedUserMessagesReordering(threadId: string, isQueueReordering: boolean) {
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					if (!session || session.isQueueReordering === isQueueReordering) {
						return state;
					}

					const threadById = new Map(state.threadById);
					threadById.set(threadId, {
						...session,
						isQueueReordering,
					});
					return { threadById };
				});
			},
			reorderQueuedUserMessages(threadId: string, orderedMessageIds: readonly AiChatQueuedUserMessage["id"][]) {
				let didReorder = false;
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					if (!session || session.queuedUserMessages.length < 2) {
						return state;
					}

					const messageById = new Map(session.queuedUserMessages.map((message) => [message.id, message]));
					const queuedUserMessages: AiChatQueuedUserMessage[] = [];
					// A claim or another mounted chat can change the queue during a drag.
					// Keep the submitted id order, then append messages that appeared meanwhile.
					for (const messageId of orderedMessageIds) {
						const message = messageById.get(messageId);
						if (!message) {
							continue;
						}
						queuedUserMessages.push(message);
						messageById.delete(messageId);
					}
					queuedUserMessages.push(...messageById.values());

					if (queuedUserMessages.every((message, index) => message === session.queuedUserMessages[index])) {
						return state;
					}

					const threadById = new Map(state.threadById);
					threadById.set(threadId, {
						...session,
						queuedUserMessages,
					});
					didReorder = true;
					return { threadById };
				});

				return didReorder;
			},
			removeQueuedUserMessage(threadId: string, messageId: AiChatQueuedUserMessage["id"]) {
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					if (!session || !session.queuedUserMessages.some((message) => message.id === messageId)) {
						return state;
					}

					const queuedUserMessages = session.queuedUserMessages.filter((message) => message.id !== messageId);
					const threadById = new Map(state.threadById);
					threadById.set(threadId, {
						...session,
						queuedUserMessages,
						queuedUserMessageEdit:
							session.queuedUserMessageEdit?.id === messageId ? null : session.queuedUserMessageEdit,
						isQueueReordering: queuedUserMessages.length > 1 && session.isQueueReordering,
						queuePauseReason: queuedUserMessages.length > 0 ? session.queuePauseReason : null,
					});
					return { threadById };
				});
			},
			clearQueuedUserMessages(threadId: string) {
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					if (!session || (session.queuedUserMessages.length === 0 && !session.queuePauseReason)) {
						return state;
					}

					const threadById = new Map(state.threadById);
					threadById.set(threadId, {
						...session,
						queuedUserMessages: [],
						queuedUserMessageEdit: null,
						isQueueReordering: false,
						queuePauseReason: null,
					});
					return { threadById };
				});
			},
			pauseQueuedUserMessages(threadId: string) {
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					if (!session || session.queuePauseReason === "stop") {
						return state;
					}

					const threadById = new Map(state.threadById);
					threadById.set(threadId, {
						...session,
						queuePauseReason: "stop",
					});
					return { threadById };
				});
			},
			resumeQueuedUserMessages(threadId: string, browserIntent: browser_Intent) {
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					if (!session?.queuePauseReason) {
						return state;
					}

					const threadById = new Map(state.threadById);
					threadById.set(threadId, {
						...session,
						queuePauseReason: null,
						queuedUserMessages: session.queuedUserMessages.map((message) => ({ ...message, browserIntent })),
					});
					return { threadById };
				});
			},
			claimNextQueuedUserMessage(threadId: string): AiChatQueuedUserMessage | null {
				let claimedMessage: AiChatQueuedUserMessage | null = null;
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					const nextMessage = session?.queuedUserMessages[0];
					// Let earlier messages keep draining, but never start the item being edited.
					if (
						!session ||
						session.queuePauseReason ||
						session.activeRequestToken ||
						session.claimedQueuedUserMessageId ||
						!nextMessage ||
						session.queuedUserMessageEdit?.id === nextMessage.id ||
						session.isQueueReordering
					) {
						return state;
					}

					claimedMessage = nextMessage;

					const threadById = new Map(state.threadById);
					threadById.set(threadId, {
						...session,
						queuedUserMessages: session.queuedUserMessages.slice(1),
						claimedQueuedUserMessageId: claimedMessage.id,
					});
					return { threadById };
				});

				return claimedMessage;
			},
			restoreClaimedQueuedUserMessage(threadId: string, message: AiChatQueuedUserMessage) {
				store.setState((state) => {
					const session = state.threadById.get(threadId);
					if (!session || session.claimedQueuedUserMessageId !== message.id) {
						return state;
					}

					const threadById = new Map(state.threadById);
					threadById.set(threadId, {
						...session,
						queuedUserMessages: [message, ...session.queuedUserMessages],
						claimedQueuedUserMessageId: null,
					});
					return { threadById };
				});
			},
			setEditingMessageId(threadId: string, messageId: string | null) {
				store.setState((state) => {
					if ((state.editingMessageIdByThreadId.get(threadId) ?? null) === messageId) {
						return state;
					}

					const editingMessageIdByThreadId = new Map(state.editingMessageIdByThreadId);
					editingMessageIdByThreadId.set(threadId, messageId);
					return { editingMessageIdByThreadId };
				});
			},
			clearRenderState() {
				store.setState({
					messageById: new Map(),
					activeMessageIdsByThreadId: new Map(),
					branchSiblingIdsByMessageId: new Map(),
					failedSendUserMessageIdByThreadId: new Map(),
					failedSendErrorMessageByThreadId: new Map(),
					editingMessageIdByThreadId: new Map(),
				});
			},
			clearThreadRenderState(threadId: string) {
				store.setState((state) => {
					const activeMessageIdsByThreadId = new Map(state.activeMessageIdsByThreadId);
					activeMessageIdsByThreadId.delete(threadId);
					// Keep other open chats, but drop old branches that no chat is showing.
					const keptMessageIds = new Set([...activeMessageIdsByThreadId.values()].flat());
					for (const messageId of [...keptMessageIds]) {
						for (const siblingId of state.branchSiblingIdsByMessageId.get(messageId) ?? []) {
							keptMessageIds.add(siblingId);
						}
					}
					const failedSendUserMessageIdByThreadId = new Map(state.failedSendUserMessageIdByThreadId);
					const failedSendErrorMessageByThreadId = new Map(state.failedSendErrorMessageByThreadId);
					const editingMessageIdByThreadId = new Map(state.editingMessageIdByThreadId);
					failedSendUserMessageIdByThreadId.delete(threadId);
					failedSendErrorMessageByThreadId.delete(threadId);
					editingMessageIdByThreadId.delete(threadId);
					return {
						activeMessageIdsByThreadId,
						messageById: new Map([...state.messageById].filter(([id]) => keptMessageIds.has(id))),
						branchSiblingIdsByMessageId: new Map(
							[...state.branchSiblingIdsByMessageId].filter(([id]) => keptMessageIds.has(id)),
						),
						failedSendUserMessageIdByThreadId,
						failedSendErrorMessageByThreadId,
						editingMessageIdByThreadId,
					};
				});
			},
			syncThreadRenderState(args: {
				threadId: string | null;
				messages: readonly ai_chat_UiMessage[];
				branchSiblingIdsByParentId: Map<string | null, readonly string[]>;
				isRunning: boolean;
				errorMessage: string | null;
			}) {
				const { threadId } = args;
				if (!threadId) {
					return;
				}

				store.setState((state) => {
					let changed = false;

					let messageById = state.messageById;
					for (const message of args.messages) {
						const storedMessage = messageById.get(message.id);
						// Equal cloned messages should not churn the message map or remount message UI.
						if (storedMessage && ui_messages_have_equal_render_content(storedMessage, message)) {
							continue;
						}

						if (messageById === state.messageById) {
							messageById = new Map(messageById);
						}
						messageById.set(message.id, message);
						changed = true;
					}

					const nextActiveMessageIds = args.messages.map((message) => message.id);
					let activeMessageIdsByThreadId = state.activeMessageIdsByThreadId;
					if (!readonly_string_arrays_equal(activeMessageIdsByThreadId.get(threadId), nextActiveMessageIds)) {
						activeMessageIdsByThreadId = new Map(activeMessageIdsByThreadId);
						activeMessageIdsByThreadId.set(threadId, nextActiveMessageIds);
						changed = true;
					}

					let branchSiblingIdsByMessageId = state.branchSiblingIdsByMessageId;
					for (const siblingIds of args.branchSiblingIdsByParentId.values()) {
						const stableSiblingIds =
							siblingIds.find((messageId) =>
								readonly_string_arrays_equal(branchSiblingIdsByMessageId.get(messageId), siblingIds),
							) ?? null;
						const nextSiblingIds = stableSiblingIds
							? (branchSiblingIdsByMessageId.get(stableSiblingIds) ?? siblingIds)
							: siblingIds;

						for (const messageId of siblingIds) {
							if (branchSiblingIdsByMessageId.get(messageId) === nextSiblingIds) {
								continue;
							}

							if (branchSiblingIdsByMessageId === state.branchSiblingIdsByMessageId) {
								branchSiblingIdsByMessageId = new Map(branchSiblingIdsByMessageId);
							}
							branchSiblingIdsByMessageId.set(messageId, nextSiblingIds);
							changed = true;
						}
					}

					// The backend can persist the user before its assistant stream fails.
					// Keep the failed turn tied to that user even after Convex assigns its id.
					const failedSendUserMessage =
						args.errorMessage !== null && !args.isRunning
							? args.messages.findLast((message) => message.role === "user")
							: undefined;
					const failedSendUserMessageId = failedSendUserMessage?.id ?? null;
					let failedSendUserMessageIdByThreadId = state.failedSendUserMessageIdByThreadId;
					if ((failedSendUserMessageIdByThreadId.get(threadId) ?? null) !== failedSendUserMessageId) {
						failedSendUserMessageIdByThreadId = new Map(failedSendUserMessageIdByThreadId);
						failedSendUserMessageIdByThreadId.set(threadId, failedSendUserMessageId);
						changed = true;
					}

					// Keep the raw message here because AI SDK can clear its Error before the failed turn leaves the UI.
					const failedSendErrorMessage = failedSendUserMessage ? args.errorMessage : null;
					let failedSendErrorMessageByThreadId = state.failedSendErrorMessageByThreadId;
					if ((failedSendErrorMessageByThreadId.get(threadId) ?? null) !== failedSendErrorMessage) {
						failedSendErrorMessageByThreadId = new Map(failedSendErrorMessageByThreadId);
						failedSendErrorMessageByThreadId.set(threadId, failedSendErrorMessage);
						changed = true;
					}

					if (!changed) {
						return state;
					}

					return {
						messageById,
						activeMessageIdsByThreadId,
						branchSiblingIdsByMessageId,
						failedSendUserMessageIdByThreadId,
						failedSendErrorMessageByThreadId,
					};
				});
			},
		},
	});
})();

/**
 * Track the exact AI SDK request until it settles.
 *
 * AI SDK clears its internal active response after `onFinish`, so the next
 * queued message must wait for this separate request token.
 */
function track_chat_request(args: {
	chat: Chat<ai_chat_UiMessage>;
	request: Promise<void>;
	claimedQueuedUserMessageId?: AiChatQueuedUserMessage["id"] | null;
}) {
	const { chat, request, claimedQueuedUserMessageId = null } = args;

	const requestToken = Symbol();
	const threadId = threadIdByChat.get(chat);
	if (!threadId) {
		should_never_happen("[AiChatController.track_chat_request] Missing thread id", {
			chatId: chat.id,
		});
		return;
	}

	useStore.actions.setSession(threadId, (prev) => {
		if (!prev || prev.chat !== chat) {
			return;
		}

		return {
			...prev,
			activeRequestToken: requestToken,
			claimedQueuedUserMessageId,
		};
	});

	const settle = (didFail: boolean) => {
		const currentThreadId = threadIdByChat.get(chat);
		if (!currentThreadId) {
			return;
		}

		useStore.actions.setSession(currentThreadId, (prev) => {
			if (!prev || prev.chat !== chat || prev.activeRequestToken !== requestToken) {
				return;
			}

			let queuePauseReason = prev.queuePauseReason;
			if (prev.queuedUserMessages.length === 0) {
				queuePauseReason = null;
			} else if (didFail && (prev.queuePauseReason !== "stop" || chat.error)) {
				// Stop can reject the request without showing an error. Keep that Stop-owned pause.
				// A visible request error takes ownership of the pause.
				queuePauseReason = "error";
			}

			return {
				...prev,
				activeRequestToken: null,
				claimedQueuedUserMessageId: null,
				queuePauseReason,
			};
		});
	};

	void request.then(
		() => settle(Boolean(chat.error)),
		() => settle(true),
	);
}

function stop_thread_session(threadId: string) {
	const session = useStore.actions.getSession(threadId);
	useStore.actions.clearQueuedUserMessages(threadId);
	session?.chat?.stop().catch((error: unknown) => {
		console.error("[AiChatController.stop_thread_session] Failed to stop chat", {
			error,
			threadId,
		});
	});
}

function stop_and_delete_thread_session(threadId: string) {
	const chat = useStore.actions.getSession(threadId)?.chat;
	stop_thread_session(threadId);
	useStore.actions.deleteSession(threadId);
	if (chat) {
		chat.messages = [];
	}
}

function set_thread_archive_pending(threadId: string, isArchivePending: boolean) {
	useStore.actions.setSession(threadId, (session) => {
		if (!session || session.isArchivePending === isArchivePending) {
			return;
		}
		return { ...session, isArchivePending };
	});
}

type useThreadList_Props = {
	includeArchived?: boolean;
};

const useThreadList = (props?: useThreadList_Props) => {
	const includeArchived = props?.includeArchived ?? true;

	const { membershipId, organizationId, workspaceId } = AppTenantProvider.useContext();
	const { selectedThreadId, setSelectedThreadId, browserIntent, pluginPage } = useControllerSelection();

	const draftSelectedModelId = useStore((state) => state.draftSelectedModelId);
	const draftSelectedModeId = useStore((state) => state.draftSelectedModeId);
	const threadById = useStore((state) => (state.membershipId === membershipId ? state.threadById : null));
	const session = useStore((state) =>
		state.membershipId === membershipId && selectedThreadId ? (state.threadById.get(selectedThreadId) ?? null) : null,
	);

	const threads = usePaginatedQuery(
		app_convex_api.ai_chat_thread_list.threads_list,
		{ membershipId, archived: false },
		{ initialNumItems: 100 },
	);

	const archivedThreads = usePaginatedQuery(
		app_convex_api.ai_chat_thread_list.threads_list,
		includeArchived ? { membershipId, archived: true } : "skip",
		{ initialNumItems: 100 },
	);

	const updateThread = useMutation(app_convex_api.ai_chat_threads.thread_update);
	const deleteThreadMutation = useMutation(app_convex_api.ai_chat.thread_delete);
	const branchThread = useAction(app_convex_api.ai_chat.thread_branch);
	const markThreadReadMutation = useMutation(app_convex_api.ai_chat_threads.thread_mark_read);

	const selectedModelId = selectedThreadId ? (session?.selectedModelId ?? draftSelectedModelId) : draftSelectedModelId;
	const selectedModeId = selectedThreadId ? (session?.selectedModeId ?? draftSelectedModeId) : draftSelectedModeId;

	/** Necessary to manage optimistic threads and their switch to persisted threads. */
	const persistedThreadIdByClientGeneratedId = useMemo<ReadonlyMap<string, string>>(() => {
		const result = new Map<string, string>();
		for (const thread of threads.results) {
			if (thread.clientGeneratedId && thread.clientGeneratedId !== thread._id) {
				result.set(thread.clientGeneratedId, thread._id);
			}
		}
		return result;
	}, [threads.results]);

	// The react compiler cannot memoize a value built from a hook result (`threadById` comes from the
	// store hook), so this one is by hand.
	const optimisticThreads = useMemo(() => {
		const result: Array<ai_chat_Thread> = [];

		for (const threadId of threadById?.keys() ?? []) {
			if (!ai_chat_is_optimistic_thread_id(threadId) || persistedThreadIdByClientGeneratedId.has(threadId)) {
				continue;
			}

			result.push(get_optimistic_thread_list_item({ organizationId, workspaceId, threadId }));
		}

		return result;
	}, [workspaceId, threadById, persistedThreadIdByClientGeneratedId, organizationId]);

	const persistedSelectedThreadId = selectedThreadId
		? persistedThreadIdByClientGeneratedId.get(selectedThreadId)
		: undefined;

	const currentThreadsWithOptimistic = ((/* iife */) => {
		const unarchived = {
			...threads,
			results: [...optimisticThreads, ...threads.results],
		};

		const archived = includeArchived ? archivedThreads : null;

		return {
			unarchived,
			archived,
		} as const;
	})();

	// The react compiler cannot memoize a value built from a hook result (`threadById` comes from the
	// store hook), so this one is by hand. Sidebar tab-sync effects also depend on this identity.
	const streamingTitleByThreadId = useMemo(() => {
		const result: Record<string, string | undefined> = {};
		for (const [threadId, session] of threadById?.entries() ?? []) {
			if (session.streamingTitle) {
				result[threadId] = session.streamingTitle;
			}
		}
		return result;
	}, [threadById]);

	const prepareSendMessagesRequest = useLiveRef<
		NonNullable<DefaultChatTransport<ai_chat_UiMessage>["prepareSendMessagesRequest"]>
	>(async (options) => {
		return (async (/* iife */) => {
			const headers = new Headers(options.headers);
			headers.set("Accept", "text/event-stream");

			const token = await AppAuthProvider.getToken();
			if (token) {
				headers.set("Authorization", `Bearer ${token}`);
			}

			const lastMessage = options.messages.at(-1);
			const messagesToAppend =
				options.trigger === "submit-message" && lastMessage?.role === "user" ? [lastMessage] : [];
			const parentId =
				options.trigger === "regenerate-message"
					? options.messages.at(-1)?.id
					: (messagesToAppend.at(-1)?.metadata?.convexParentId ?? null);
			const isOptimisticThread = ai_chat_is_optimistic_thread_id(options.id);
			const storeState = useStore.getState();
			const requestSession = storeState.threadById.get(options.id);
			const requestSelectedModelId = requestSession?.selectedModelId;
			const requestSelectedModeId = requestSession?.selectedModeId;
			const requestUserMessage = messagesToAppend.at(-1);
			const messageSelectedModelId = get_message_selected_model_id(requestUserMessage);
			const messageSelectedModeId = get_message_selected_mode_id(requestUserMessage);
			const requestBrowserIntent = browser_intent_schema.parse(
				requestUserMessage ? requestUserMessage.metadata?.browserIntent : options.body?.browserIntent,
			);
			const modelForRequest =
				messageSelectedModelId ??
				(requestSelectedModelId && ai_chat_is_model_id(requestSelectedModelId)
					? requestSelectedModelId
					: storeState.draftSelectedModelId);
			const modeForRequest =
				messageSelectedModeId ??
				(requestSelectedModeId && ai_chat_is_mode_id(requestSelectedModeId)
					? requestSelectedModeId
					: storeState.draftSelectedModeId);

			const requestBody = {
				...options.body,
				model: modelForRequest,
				mode: modeForRequest,
				threadId: isOptimisticThread ? undefined : options.id,
				clientGeneratedThreadId: isOptimisticThread ? options.id : undefined,
				messages: messagesToAppend,
				trigger: options.trigger,
				parentId,
				membershipId,
				browserIntent: requestBrowserIntent,
				// Read it from the send call, not from this hook. A thread keeps the Chat of the panel that
				// opened it first, so this hook can be another panel than the one that sends.
				pluginPage: (options.body?.pluginPage ?? null) as AiChatController_Props["pluginPage"],
				uiInstanceId: ai_chat_ui_instance_get_id(),
				pluginContext: await get_request_plugin_context(options.messages),
			} satisfies api_schemas_Main["/api/chat"]["POST"]["body"];

			return {
				api: options.api,
				body: requestBody,
				credentials: "omit" satisfies RequestCredentials,
				headers,
			} as const;
		})().catch((error) =>
			Promise.reject(
				should_never_happen("Failed to prepare send messages request", {
					error,
					options,
				}),
			),
		);
	});

	const markThreadRead = useFn((threadId: string) => {
		if (ai_chat_is_optimistic_thread_id(threadId)) {
			return;
		}

		// No `.catch()`: a throw here should surface as an unhandled rejection instead of being swallowed.
		markThreadReadMutation({ membershipId, threadId }).then((result) => {
			if (result._nay) {
				console.error("[AiChatController.useThreadList.markThreadRead] Failed to move the read cursor", {
					result,
					threadId,
				});
			}
		});
	});

	const handleChatFinish = useLiveRef<(options: ThreadChatOnFinish) => void>((options) => {
		// The stream runs in exactly one tab, so this cannot double-write across tabs.
		// `visibilityState` is read once here, not observed, so a hidden tab simply stays unread.
		if (options.chatId === selectedThreadId && document.visibilityState === "visible") {
			markThreadRead(options.chatId);
		}
	});

	/** Skips the write when there is nothing to clear, so entering/leaving read chats is free. */
	const markThreadReadIfUnread = useFn((threadId: string | null) => {
		if (!threadId) {
			return;
		}

		const thread = threads.results.find((thread) => thread._id === threadId);
		if (!thread || !ai_chat_thread_is_unread(thread)) {
			return;
		}

		markThreadRead(threadId);
	});

	const createThreadChat = (chatId: string | null) => {
		return create_chat_instance({
			chatId,
			prepareSendMessagesRequest: (options) => prepareSendMessagesRequest.current(options),
			onFinish: (options) => handleChatFinish.current(options),
		});
	};

	const startNewChat = useFn((message?: string, attachments?: FileUIPart[]) => {
		if ((message?.trim() || attachments?.length) && !browserIntent) {
			return;
		}
		const nextSelectedModelId = selectedModelId;
		const nextSelectedModeId = selectedModeId;
		const threadId = generate_id("ai_thread");
		const optimisticChat = createThreadChat(threadId);
		useStore.actions.setSession(threadId, () => {
			return thread_session_create({
				chat: optimisticChat,
				selectedModelId: nextSelectedModelId,
				selectedModeId: nextSelectedModeId,
			});
		});
		useStore.setState(() => ({
			draftSelectedModelId: nextSelectedModelId,
			draftSelectedModeId: nextSelectedModeId,
		}));
		markThreadReadIfUnread(selectedThreadId);
		setSelectedThreadId(threadId, { persist: false });

		if (message?.trim() || attachments?.length) {
			const request = optimisticChat.sendMessage(
				{
					role: "user",
					// Image parts go before the text so the transcript shows the images above it.
					parts: [
						...get_ui_context_parts(ai_chat_ui_context_get_shown()),
						...(attachments ?? []),
						...file_quotes_parse_draft(message ?? ""),
					],
					metadata: {
						convexParentId: null,
						parentClientGeneratedId: null,
						selectedModelId: nextSelectedModelId,
						selectedModeId: nextSelectedModeId,
						browserIntent: browserIntent ?? undefined,
					} satisfies NonNullable<ai_chat_UiMessage["metadata"]>,
				},
				{ body: { browserIntent, pluginPage } },
			);
			track_chat_request({ chat: optimisticChat, request });
		}

		return threadId;
	});

	const selectThread = useFn((threadId: string) => {
		let session = useStore.actions.getSession(threadId);
		if (!session) {
			session = useStore.actions.setSession(threadId, () => {
				return thread_session_create();
			});
		}

		if (!session?.chat) {
			const threadChat = createThreadChat(threadId);
			useStore.actions.setSession(threadId, (prev) => {
				const base = prev ?? thread_session_create();
				return { ...base, ...prev, chat: threadChat };
			});
		}

		// Leaving and entering are the moments the user is verifiably done reading.
		// Leaving covers answers that landed while they sat in the chat.
		markThreadReadIfUnread(selectedThreadId);
		markThreadReadIfUnread(threadId);

		setSelectedThreadId(threadId, { persist: !ai_chat_is_optimistic_thread_id(threadId) });
	});

	const branchChat = useFn((threadId: string, messageId?: string) => {
		branchThread({ membershipId, threadId, ...(messageId ? { messageId } : {}) })
			.then((result) => {
				if (result._nay) {
					console.error("[AiChatController.useThreadList.branchChat] Branch failed", { result, threadId, messageId });
					return;
				}

				selectThread(result._yay.threadId);
			})
			.catch((error) => {
				console.error("[AiChatController.useThreadList.branchChat] Error branching chat", {
					error,
					threadId,
					messageId,
				});
			});
	});

	const clearSelectedThread = useFn(() => {
		setSelectedThreadId(null, { persist: false });
	});

	const setThreadStarred = useFn((threadId: string, starred: boolean) => {
		void updateThread({ threadId, membershipId, starred })
			.then((result) => {
				if (result._nay) {
					console.error("[AiChatController.useThreadList.setThreadStarred] Failed to update thread star", {
						result,
						threadId,
						starred,
					});
				}
			})
			.catch((error: unknown) => {
				console.error("[AiChatController.useThreadList.setThreadStarred] Unexpected error updating thread star", {
					error,
					threadId,
					starred,
				});
			});
	});

	const archiveThread = useFn((threadId: string, isArchived: boolean) => {
		if (ai_chat_is_optimistic_thread_id(threadId)) {
			if (!isArchived) {
				return;
			}
			setSelectedThreadId((currentThreadId) => (currentThreadId === threadId ? null : currentThreadId), {
				persist: false,
			});
			stop_and_delete_thread_session(threadId);
			return;
		}

		if (isArchived) {
			// Block sends and queue draining until the mutation succeeds. If it
			// fails, keep the active request and queued messages so the user can continue.
			set_thread_archive_pending(threadId, true);
		}
		void updateThread({ membershipId, threadId, isArchived })
			.then((result) => {
				if (result._nay) {
					set_thread_archive_pending(threadId, false);
					console.error("[AiChatController.useThreadList.archiveThread] Failed to update archive status", {
						result,
						threadId,
						isArchived,
					});
					return;
				}

				if (isArchived) {
					setSelectedThreadId((currentThreadId) => (currentThreadId === threadId ? null : currentThreadId), {
						persist: false,
					});
					stop_and_delete_thread_session(threadId);
				}
			})
			.catch((error: unknown) => {
				set_thread_archive_pending(threadId, false);
				console.error("[AiChatController.useThreadList.archiveThread] Unexpected error updating archive status", {
					error,
					threadId,
					isArchived,
				});
			});
	});

	const deleteThread = useFn((threadId: app_convex_Id<"ai_chat_threads">) => {
		// Block sends and queue draining like Archive does, until the mutation answers.
		set_thread_archive_pending(threadId, true);
		void deleteThreadMutation({ membershipId, threadId })
			.then((result) => {
				if (result._nay) {
					set_thread_archive_pending(threadId, false);
					console.error("[AiChatController.useThreadList.deleteThread] Failed to delete the chat", {
						result,
						threadId,
					});
					return;
				}

				setSelectedThreadId((currentThreadId) => (currentThreadId === threadId ? null : currentThreadId), {
					persist: false,
				});
				stop_and_delete_thread_session(threadId);
			})
			.catch((error: unknown) => {
				set_thread_archive_pending(threadId, false);
				console.error("[AiChatController.useThreadList.deleteThread] Unexpected error deleting the chat", {
					error,
					threadId,
				});
			});
	});

	const removeOptimisticThread = useFn((threadId: string) => {
		if (!ai_chat_is_optimistic_thread_id(threadId)) {
			return;
		}
		setSelectedThreadId((currentThreadId) => (currentThreadId === threadId ? null : currentThreadId), {
			persist: false,
		});
		stop_and_delete_thread_session(threadId);
	});

	useEffect(() => {
		if (!ai_chat_is_optimistic_thread_id(selectedThreadId)) {
			return;
		}

		selectThread(selectedThreadId);
	}, [selectThread, selectedThreadId]);

	// Upgrade stale optimistic selections so tab synchronization does not
	// re-add a client-generated id after the real thread has appeared.
	useEffect(() => {
		if (!selectedThreadId || !persistedSelectedThreadId || persistedSelectedThreadId === selectedThreadId) {
			return;
		}

		setSelectedThreadId(
			(currentThreadId) => {
				// The user may have selected another thread before this effect runs.
				// Keep that newer selection instead of replacing it with this stale optimistic upgrade.
				if (currentThreadId !== selectedThreadId) {
					return currentThreadId;
				}

				return persistedSelectedThreadId;
			},
			{ persist: true },
		);
	}, [persistedSelectedThreadId, selectedThreadId, setSelectedThreadId]);

	useEffect(() => {
		cacheClearIntervalConsumerCount += 1;
		if (!cacheClearIntervalId) {
			cacheClearIntervalId = setInterval(() => {
				// Clear process-local persisted-message cache periodically so long-lived tabs don't retain every visited row forever.
				persistedUiMessageById.clear();
			}, DERIVED_CACHE_CLEAR_INTERVAL_MS);
		}

		return () => {
			cacheClearIntervalConsumerCount -= 1;
			if (cacheClearIntervalConsumerCount === 0 && cacheClearIntervalId) {
				clearInterval(cacheClearIntervalId);
				cacheClearIntervalId = undefined;
			}
		};
	}, []);

	useEffect(() => {
		for (const [optimisticThreadId] of threadById?.entries() ?? []) {
			if (!ai_chat_is_optimistic_thread_id(optimisticThreadId)) continue;

			const threadId = persistedThreadIdByClientGeneratedId.get(optimisticThreadId);
			if (threadId) {
				// Another mounted chat surface may have moved this session after this
				// effect rendered. Read it again so the queued messages move only once.
				const session = useStore.actions.getSession(optimisticThreadId);
				if (!session) {
					continue;
				}

				if (session.chat) {
					// @ts-expect-error: Overwrite the readonly chat id to the persisted thread id.
					session.chat.id = threadId;
				}

				useStore.actions.setSession(threadId, (persistedSession) => {
					if (!persistedSession) {
						return session.chat ? { ...session } : undefined;
					}

					// Keep the optimistic Chat and request state. They own the live
					// stream that caused this thread id upgrade.
					return {
						...persistedSession,
						chat: session.chat ?? persistedSession.chat,
						composerId: session.composerId,
						draftComposerText: session.draftComposerText,
						draftComposerAttachments: session.draftComposerAttachments,
						selectedModelId: session.selectedModelId ?? persistedSession.selectedModelId,
						selectedModeId: session.selectedModeId ?? persistedSession.selectedModeId,
						queuedUserMessages: [...session.queuedUserMessages, ...persistedSession.queuedUserMessages],
						queuedUserMessageEdit: session.queuedUserMessageEdit ?? persistedSession.queuedUserMessageEdit,
						isQueueReordering: session.isQueueReordering || persistedSession.isQueueReordering,
						queuePauseReason: session.queuePauseReason ?? persistedSession.queuePauseReason,
						claimedQueuedUserMessageId:
							session.claimedQueuedUserMessageId ?? persistedSession.claimedQueuedUserMessageId,
						activeRequestToken: session.activeRequestToken ?? persistedSession.activeRequestToken,
						isArchivePending: session.isArchivePending || persistedSession.isArchivePending,
						anchorId: session.anchorId,
						streamingTitle: session.streamingTitle ?? persistedSession.streamingTitle,
					};
				});
				useStore.actions.deleteSession(optimisticThreadId);

				setSelectedThreadId(
					(currentThreadId) => {
						if (currentThreadId === optimisticThreadId) {
							return threadId;
						}

						return currentThreadId;
					},
					{ persist: true },
				);
			}
		}
	}, [setSelectedThreadId, threadById, persistedThreadIdByClientGeneratedId]);

	return {
		selectedThreadId,
		selectedModelId,
		selectedModeId,
		session,
		currentThreadsWithOptimistic,
		persistedThreadIdByClientGeneratedId,
		streamingTitleByThreadId,
		startNewChat,
		branchChat,
		selectThread,
		clearSelectedThread,
		setThreadStarred,
		archiveThread,
		deleteThread,
		removeOptimisticThread,
	};
};

export type AiChatThreadListController = ReturnType<typeof useThreadList>;

const useThreadRuntimeController = () => {
	const { membershipId } = AppTenantProvider.useContext();
	const {
		selectedThreadId: requestedThreadId,
		setSelectedThreadId,
		removeThreadSelection,
		browserIntent,
		pluginPage,
	} = useControllerSelection();
	const selectedThreadIsOptimistic = ai_chat_is_optimistic_thread_id(requestedThreadId);
	const isCurrentMembership = useStore((state) => state.membershipId === membershipId);

	const draftSelectedModelId = useStore((state) => state.draftSelectedModelId);
	const draftSelectedModeId = useStore((state) => state.draftSelectedModeId);

	const updateThread = useMutation(app_convex_api.ai_chat_threads.thread_update);
	const branchThread = useAction(app_convex_api.ai_chat.thread_branch);
	const markThreadReadMutation = useMutation(app_convex_api.ai_chat_threads.thread_mark_read);
	const stopRun = useMutation(app_convex_api.ai_chat_runs.stop);

	const branchAnchorId = useStore((state) =>
		requestedThreadId ? (state.threadById.get(requestedThreadId)?.anchorId ?? null) : null,
	);
	const historyFromIds = useStore((state) =>
		requestedThreadId
			? (state.threadById.get(requestedThreadId)?.historyFromIds ?? EMPTY_HISTORY_FROM_IDS)
			: EMPTY_HISTORY_FROM_IDS,
	);
	const branchPage = useQuery(
		app_convex_api.ai_chat_runs.branch_page,
		requestedThreadId && !selectedThreadIsOptimistic
			? get_branch_page_args({ membershipId, threadId: requestedThreadId, anchorId: branchAnchorId, historyFromIds })[0]
			: "skip",
	);
	const olderBranchPages: Record<string, BranchPage | Error | undefined> = useQueries(
		// Memoized because useQueries re-subscribes with a render-phase setState whenever the
		// queries object identity changes; an inline object here re-render-loops the component.
		useMemo(() => {
			if (!requestedThreadId || selectedThreadIsOptimistic) {
				return {};
			}

			const [, ...olderPageArgs] = get_branch_page_args({
				membershipId,
				threadId: requestedThreadId,
				anchorId: null,
				historyFromIds,
			});
			return Object.fromEntries(
				olderPageArgs.map((args) => [args.fromId, { query: app_convex_api.ai_chat_runs.branch_page, args }] as const),
			);
		}, [historyFromIds, membershipId, requestedThreadId, selectedThreadIsOptimistic]),
	);
	const isThreadDenied = Boolean(requestedThreadId && !selectedThreadIsOptimistic && branchPage === null);
	const selectedThreadId = isCurrentMembership && !isThreadDenied ? requestedThreadId : null;
	const session = useStore((state) => (selectedThreadId ? (state.threadById.get(selectedThreadId) ?? null) : null));
	const selectedThreadFailedSendUserMessageId = useStore((state) =>
		selectedThreadId ? (state.failedSendUserMessageIdByThreadId.get(selectedThreadId) ?? null) : null,
	);

	const liveJobs =
		useQuery(
			app_convex_api.ai_chat_files_view.list_live_thread_jobs,
			selectedThreadId && !selectedThreadIsOptimistic
				? {
						membershipId,
						threadId: selectedThreadId,
					}
				: "skip",
		) ?? EMPTY_LIVE_THREAD_JOBS;

	/**
	 * The loaded nodes of the shown branch, newest first. An older page counts only while it starts
	 * where the page before it ends. After the view jumps to another branch, the older pages drop.
	 */
	const branchNodes = ((/* iife */) => {
		if (!branchPage) return undefined;

		const nodes = [...branchPage.nodes];
		let nextId = branchPage.nextId;
		let olderPageCount = 0;
		for (const fromId of historyFromIds) {
			const page = olderBranchPages[fromId];
			if (nextId !== fromId || !page || page instanceof Error) break;
			nodes.push(...page.nodes);
			nextId = page.nextId;
			olderPageCount += 1;
		}
		return { nodes, nextId, olderPageCount };
	})();

	const persistedMessagesLookup = ((/* iife */) => {
		if (!selectedThreadId || !branchNodes) return undefined;

		const result = {
			mapById: new Map<string, ai_chat_UiMessage>(),
			mapByClientGeneratedId: new Map<string, ai_chat_UiMessage>(),
			childrenByParentId: new Map<string | null, ai_chat_UiMessage[]>(),
			siblingIdsByParentId: new Map<string | null, readonly string[]>(),
			streamingIds: new Set<string>(),
			list: [] as ai_chat_UiMessage[],
		};

		for (const message of branchNodes.nodes) {
			// Convert DB message to AI SDK UI message
			const dbMessageContent = message.content as ai_chat_UiMessage;
			const metadata = {
				convexId: message._id,
				convexParentId: message.parentId ?? null,
				parentClientGeneratedId: dbMessageContent.metadata?.parentClientGeneratedId ?? null,
			};
			const cachedUiMessage = persistedUiMessageById.get(message._id);
			const uiMessage =
				cachedUiMessage?.version === message.version
					? cachedUiMessage.uiMessage
					: ({
							id: message._id,
							role: dbMessageContent.role,
							parts: dbMessageContent.parts,
							metadata: {
								...(dbMessageContent.metadata ?? {}),
								...metadata,
								// Keep the row's client-generated id on the UI message. The message UI keys
								// content by it, so an open tool output does not remount and close when this
								// persisted row replaces the streamed message that used the client id as its id.
								clientGeneratedId: message.clientGeneratedMessageId,
								...(message.status === "failed"
									? { status: "errored" as const }
									: message.status === "stopped"
										? { status: "aborted" as const }
										: {}),
							} satisfies NonNullable<ai_chat_UiMessage["metadata"]>,
						} satisfies ai_chat_UiMessage);
			mutate_message_metadata(uiMessage, metadata);

			if (cachedUiMessage?.uiMessage !== uiMessage) {
				persistedUiMessageById.set(message._id, { version: message.version, uiMessage });
			}

			if (message.status === "streaming") {
				result.streamingIds.add(message._id);
			}
			result.siblingIdsByParentId.set(message.parentId, message.siblingIds);

			result.mapById.set(message._id, uiMessage);

			const parentIdOrRoot = message.parentId ?? null;
			if (result.childrenByParentId.has(parentIdOrRoot)) {
				result.childrenByParentId.get(parentIdOrRoot)?.push(uiMessage);
			} else {
				result.childrenByParentId.set(parentIdOrRoot, [uiMessage]);
			}

			if (message.clientGeneratedMessageId) {
				result.mapByClientGeneratedId.set(message.clientGeneratedMessageId, uiMessage);
			}

			result.list.push(uiMessage);
		}

		return result;
	})();

	const persistedSelectedModelId = ((/* iife */) => {
		if (!persistedMessagesLookup) {
			return undefined;
		}

		for (const message of persistedMessagesLookup.list) {
			if (message.role !== "user") {
				continue;
			}

			const selectedModelId = get_message_selected_model_id(message);
			if (selectedModelId) {
				return selectedModelId;
			}
		}

		return undefined;
	})();

	const persistedSelectedModeId = ((/* iife */) => {
		if (!persistedMessagesLookup) {
			return undefined;
		}

		for (const message of persistedMessagesLookup.list) {
			if (message.role !== "user") {
				continue;
			}

			const selectedModeId = get_message_selected_mode_id(message);
			if (selectedModeId) {
				return selectedModeId;
			}
		}

		return undefined;
	})();

	const selectedModelId = selectedThreadId
		? (session?.selectedModelId ?? persistedSelectedModelId ?? ai_chat_DEFAULT_MODEL_ID)
		: draftSelectedModelId;

	const selectedModeId = selectedThreadId
		? (session?.selectedModeId ?? persistedSelectedModeId ?? ai_chat_DEFAULT_MODE_ID)
		: draftSelectedModeId;

	const prepareSendMessagesRequest = useLiveRef<
		NonNullable<DefaultChatTransport<ai_chat_UiMessage>["prepareSendMessagesRequest"]>
	>(async (options) => {
		return (async (/* iife */) => {
			const headers = new Headers(options.headers);
			headers.set("Accept", "text/event-stream");

			const token = await AppAuthProvider.getToken();
			if (token) {
				headers.set("Authorization", `Bearer ${token}`);
			}

			// Only submit requests append the optimistic user message. Regenerate and
			// edit requests are anchored to existing persisted messages instead.
			const lastMessage = options.messages.at(-1);
			const messagesToAppend =
				options.trigger === "submit-message" && lastMessage?.role === "user" ? [lastMessage] : [];

			// Keep submit-message requests anchored to the persisted parent chosen during `sendUserText`.
			// After `stop`, `options.messages.at(-2)?.id` can still be the optimistic assistant id,
			// which creates a bogus sibling branch or a reconstruction failure.
			const parentId =
				options.trigger === "regenerate-message"
					? options.messages.at(-1)?.id
					: (messagesToAppend.at(-1)?.metadata?.convexParentId ?? null);

			const isOptimisticThread = ai_chat_is_optimistic_thread_id(options.id);

			const requestUserMessage = messagesToAppend.at(-1);
			const messageSelectedModelId = get_message_selected_model_id(requestUserMessage);
			const messageSelectedModeId = get_message_selected_mode_id(requestUserMessage);
			const requestBrowserIntent = browser_intent_schema.parse(
				requestUserMessage ? requestUserMessage.metadata?.browserIntent : options.body?.browserIntent,
			);
			const modelForRequest =
				messageSelectedModelId ?? (ai_chat_is_model_id(selectedModelId) ? selectedModelId : ai_chat_DEFAULT_MODEL_ID);
			const modeForRequest =
				messageSelectedModeId ?? (ai_chat_is_mode_id(selectedModeId) ? selectedModeId : ai_chat_DEFAULT_MODE_ID);

			const requestBody = {
				...options.body,
				model: modelForRequest,
				mode: modeForRequest,
				threadId: isOptimisticThread ? undefined : options.id,
				clientGeneratedThreadId: isOptimisticThread ? options.id : undefined,

				messages: messagesToAppend,
				trigger: options.trigger,
				parentId,
				membershipId,
				browserIntent: requestBrowserIntent,
				// Read it from the send call, not from this hook. A thread keeps the Chat of the panel that
				// opened it first, so this hook can be another panel than the one that sends.
				pluginPage: (options.body?.pluginPage ?? null) as AiChatController_Props["pluginPage"],
				uiInstanceId: ai_chat_ui_instance_get_id(),
				pluginContext: await get_request_plugin_context(options.messages),
			} satisfies api_schemas_Main["/api/chat"]["POST"]["body"];

			return {
				api: options.api,
				body: requestBody,
				credentials: "omit" satisfies RequestCredentials,
				headers,
			} as const;
		})().catch((error) =>
			Promise.reject(
				should_never_happen("Failed to prepare send messages request", {
					error,
					options,
				}),
			),
		);
	});

	const markThreadRead = useFn((threadId: string) => {
		if (ai_chat_is_optimistic_thread_id(threadId)) {
			return;
		}

		// No `.catch()`: a throw here should surface as an unhandled rejection instead of being swallowed.
		markThreadReadMutation({ membershipId, threadId }).then((result) => {
			if (result._nay) {
				console.error("[AiChatController.useThreadRuntime.markThreadRead] Failed to move the read cursor", {
					result,
					threadId,
				});
			}
		});
	});

	const handleChatFinish = useLiveRef<(options: ThreadChatOnFinish) => void>((options) => {
		// The stream runs in exactly one tab, so this cannot double-write across tabs.
		// `visibilityState` is read once here, not observed, so a hidden tab simply stays unread.
		if (options.chatId === selectedThreadId && document.visibilityState === "visible") {
			markThreadRead(options.chatId);
		}
	});

	// Keep this as a direct expression: React Compiler memoizes the Chat instance for stable deps,
	// and `useChat` recreates its subscription when the Chat object identity changes.
	const unselectedChatInstance = create_chat_instance({
		chatId: null,
		prepareSendMessagesRequest: (options) => prepareSendMessagesRequest.current(options),
		onFinish: (options) => handleChatFinish.current(options),
	});
	const selectedChatInstance =
		selectedThreadId && !session?.chat
			? create_chat_instance({
					chatId: selectedThreadId,
					prepareSendMessagesRequest: (options) => prepareSendMessagesRequest.current(options),
					onFinish: (options) => handleChatFinish.current(options),
				})
			: null;

	const activeChatInstance = selectedThreadId
		? (session?.chat ?? selectedChatInstance ?? unselectedChatInstance)
		: unselectedChatInstance;

	const chat = useChat<ai_chat_UiMessage>({ chat: activeChatInstance });

	const pendingMessagesLookup = ((/* iife */) => {
		const result = {
			list: [] as ai_chat_UiMessage[],
			mapById: new Map<string, ai_chat_UiMessage>(),
			/**
			 * The key can be either a convex id or a client-generated id.
			 */
			childrenByParentId: new Map<string | null, ai_chat_UiMessage[]>(),
			/**
			 * This tab's live stream of a saved reply whose run still streams, by the reply's Convex id.
			 */
			liveReplyByConvexId: new Map<string, ai_chat_UiMessage>(),
		};

		// Read messages from the newest to the oldest.
		for (const message of chat.messages.toReversed()) {
			const persistedMessage =
				persistedMessagesLookup?.mapById.get(message.id) ??
				persistedMessagesLookup?.mapByClientGeneratedId.get(message.id);

			if (persistedMessage?.metadata?.convexId) {
				mutate_message_metadata(message, {
					convexId: persistedMessage.metadata.convexId,
					convexParentId: persistedMessage.metadata.convexParentId ?? null,
					parentClientGeneratedId: persistedMessage.metadata.parentClientGeneratedId ?? null,
				});
				// While the run streams, the saved reply holds only its finished steps. Show this tab's
				// live stream in its place until the run ends.
				if (persistedMessagesLookup?.streamingIds.has(persistedMessage.metadata.convexId)) {
					result.liveReplyByConvexId.set(persistedMessage.metadata.convexId, message);
				}
				continue;
			}

			// A live message's own id is its client-generated id. Stamp it into metadata so
			// every rendered message carries the stable id in `metadata.clientGeneratedId`
			// and the UI can key by that field alone, without a fallback on `message.id`.
			if (!message.metadata) {
				message.metadata = {
					parentClientGeneratedId: null,
				} satisfies NonNullable<ai_chat_UiMessage["metadata"]>;
			}
			message.metadata.clientGeneratedId = message.id;

			result.list.push(message);

			result.mapById.set(message.id, message);
		}

		// Build the full map first because children come before their parents.
		for (const message of result.list) {
			const parentIdOrRoot =
				get_message_parent({
					message,
					pendingMessagesById: result.mapById,
					persistedMessagesById: persistedMessagesLookup?.mapById,
				})?.id ??
				message.metadata?.parentClientGeneratedId ??
				null;

			if (result.childrenByParentId.has(parentIdOrRoot)) {
				result.childrenByParentId.get(parentIdOrRoot)?.push(message);
			} else {
				result.childrenByParentId.set(parentIdOrRoot, [message]);
			}
		}

		return result;
	})();

	const anchorMessage = persistedMessagesLookup
		? session?.anchorId
			? (persistedMessagesLookup.mapById.get(session.anchorId) ?? null)
			: (pendingMessagesLookup.list.at(0) ?? persistedMessagesLookup.list.at(0) ?? null)
		: null;

	const activeBranchMessages = ((/* iife */) => {
		const tail = [];
		const head = [];
		const mapById = new Map<string, ai_chat_UiMessage>();

		// Find tail messages from persisted messages.
		if (persistedMessagesLookup) {
			// Since we move upward and messages are ordered from newest to oldest
			// we should start from the newest (0).
			let current = anchorMessage ?? persistedMessagesLookup.list.at(0);
			while (current) {
				mapById.set(current.id, current);
				tail.push(current);
				current = get_message_parent({
					message: current,
					pendingMessagesById: pendingMessagesLookup.mapById,
					persistedMessagesById: persistedMessagesLookup.mapById,
				});
			}
		}

		// find head messages from pending or persisted messages.
		{
			// Since we move downward and messages are ordered from newest to oldest
			// we should start from the oldest (-1).
			let current = anchorMessage ?? pendingMessagesLookup.list.at(-1);
			while (current) {
				// The anchor is already included in the tail
				if (current !== anchorMessage) {
					mapById.set(current.id, current);
					head.push(current);
				}

				// Find the most recent child message.
				current =
					pendingMessagesLookup.childrenByParentId.get(current.id)?.at(0) ??
					persistedMessagesLookup?.childrenByParentId.get(current.id)?.at(0);
			}
		}

		return {
			// The live stream keeps the saved reply's id, so branch actions on a running reply send an id the server knows.
			list: [...tail.toReversed(), ...head].map((message) => {
				const liveReply = pendingMessagesLookup.liveReplyByConvexId.get(message.id);
				return liveReply ? { ...liveReply, id: message.id } : message;
			}),
			mapById,
			anchorId: session ? session.anchorId : undefined,
		};
	})();

	const messageChildIdsByParentId = ((/* iife */) => {
		const result = new Map<string | null, string[]>();

		if (persistedMessagesLookup) {
			for (const [parentId, siblingIds] of persistedMessagesLookup.siblingIdsByParentId.entries()) {
				result.set(parentId, [...siblingIds]);
			}
		}

		for (const [parentId, children] of pendingMessagesLookup.childrenByParentId.entries()) {
			// Saved SDK ancestors can already be listed among another branch's siblings.
			result.set(parentId, [
				...new Set([...(result.get(parentId) ?? []), ...children.toReversed().map((child) => child.id)]),
			]);
		}

		return result;
	})();

	const startNewChat = useFn((message?: string, attachments?: FileUIPart[]) => {
		if ((message?.trim() || attachments?.length) && !browserIntent) {
			return;
		}
		const nextSelectedModelId = selectedModelId;
		const nextSelectedModeId = selectedModeId;
		const threadId = generate_id("ai_thread");
		const optimisticChat = create_chat_instance({
			chatId: threadId,
			prepareSendMessagesRequest: (options) => prepareSendMessagesRequest.current(options),
			onFinish: (options) => handleChatFinish.current(options),
		});
		useStore.actions.setSession(threadId, () => {
			return thread_session_create({
				chat: optimisticChat,
				selectedModelId: nextSelectedModelId,
				selectedModeId: nextSelectedModeId,
			});
		});
		useStore.setState(() => ({
			draftSelectedModelId: nextSelectedModelId,
			draftSelectedModeId: nextSelectedModeId,
		}));
		setSelectedThreadId(threadId, { persist: false });

		if (message?.trim() || attachments?.length) {
			const request = optimisticChat.sendMessage(
				{
					role: "user",
					// Image parts go before the text so the transcript shows the images above it.
					parts: [
						...get_ui_context_parts(ai_chat_ui_context_get_shown()),
						...(attachments ?? []),
						...file_quotes_parse_draft(message ?? ""),
					],
					metadata: {
						convexParentId: null,
						parentClientGeneratedId: null,
						selectedModelId: nextSelectedModelId,
						selectedModeId: nextSelectedModeId,
						browserIntent: browserIntent ?? undefined,
					} satisfies NonNullable<ai_chat_UiMessage["metadata"]>,
				},
				{ body: { browserIntent, pluginPage } },
			);
			track_chat_request({ chat: optimisticChat, request });
		}

		return threadId;
	});

	const selectThread = useFn((threadId: string) => {
		let session = useStore.actions.getSession(threadId);
		if (!session) {
			session = useStore.actions.setSession(threadId, () => {
				return thread_session_create();
			});
		}

		if (!session?.chat) {
			const threadChat = create_chat_instance({
				chatId: threadId,
				prepareSendMessagesRequest: (options) => prepareSendMessagesRequest.current(options),
				onFinish: (options) => handleChatFinish.current(options),
			});
			useStore.actions.setSession(threadId, (prev) => {
				const base = prev ?? thread_session_create();
				return { ...base, ...prev, chat: threadChat };
			});
		}

		setSelectedThreadId(threadId, { persist: !ai_chat_is_optimistic_thread_id(threadId) });
	});

	const branchChat = useFn((threadId: string, messageId?: string) => {
		branchThread({ membershipId, threadId, ...(messageId ? { messageId } : {}) })
			.then((result) => {
				if (result._nay) {
					console.error("[AiChatController.useThreadRuntime.branchChat] Branch failed", {
						result,
						threadId,
						messageId,
					});
					return;
				}

				selectThread(result._yay.threadId);
			})
			.catch((error) => {
				console.error("[AiChatController.useThreadRuntime.branchChat] Error branching chat", {
					error,
					threadId,
					messageId,
				});
			});
	});

	const selectBranchAnchor = useFn((threadId: string, anchorId: string | null) => {
		// Queued messages belong to the branch that was active when they were added.
		// Clear them before changing that branch.
		useStore.actions.clearQueuedUserMessages(threadId);
		useStore.actions.setSession(threadId, (prev) => {
			const base = prev ?? thread_session_create();

			return { ...base, anchorId, historyFromIds: [] };
		});
	});

	const loadOlderMessages = useFn(() => {
		const fromId = branchNodes?.nextId;
		if (!selectedThreadId || selectedThreadIsOptimistic || !branchNodes || !fromId) {
			return;
		}

		const threadId = selectedThreadId;
		const anchorId = branchAnchorId;
		const nextHistoryFromIds = [...historyFromIds.slice(0, branchNodes.olderPageCount), fromId];
		const pageArgs = get_branch_page_args({ membershipId, threadId, anchorId, historyFromIds: nextHistoryFromIds });

		// Load the new pages before the view asks for them. Changed query args would otherwise show a
		// loading state for a moment, and the whole list would flash.
		Promise.all(
			pageArgs.map((args) => {
				app_convex.prewarmQuery({
					query: app_convex_api.ai_chat_runs.branch_page,
					args,
					extendSubscriptionFor: 10_000,
				});
				return app_convex.query(app_convex_api.ai_chat_runs.branch_page, args);
			}),
		)
			.then(() => {
				useStore.actions.setSession(threadId, (prev) => {
					// The user switched branch meanwhile. These pages belong to the old branch.
					if (!prev || (prev.anchorId ?? null) !== anchorId) {
						return;
					}

					return { ...prev, historyFromIds: nextHistoryFromIds };
				});
			})
			.catch((error: unknown) => {
				console.error("[AiChatController.useThreadRuntime.loadOlderMessages] Failed to load older messages", {
					error,
					threadId,
				});
			});
	});

	const setThreadStarred = useFn((threadId: string, starred: boolean) => {
		void updateThread({ threadId, membershipId, starred })
			.then((result) => {
				if (result._nay) {
					console.error("[AiChatController.useThreadRuntime.setThreadStarred] Failed to update thread star", {
						result,
						threadId,
						starred,
					});
				}
			})
			.catch((error: unknown) => {
				console.error("[AiChatController.useThreadRuntime.setThreadStarred] Unexpected error updating thread star", {
					error,
					threadId,
					starred,
				});
			});
	});

	const archiveThread = useFn((threadId: string, isArchived: boolean) => {
		// Optimistic threads exist only on the client; "archiving" them just removes the optimistic session.
		if (ai_chat_is_optimistic_thread_id(threadId)) {
			if (!isArchived) {
				return;
			}
			setSelectedThreadId((currentThreadId) => (currentThreadId === threadId ? null : currentThreadId), {
				persist: false,
			});
			stop_and_delete_thread_session(threadId);
			return;
		}

		if (isArchived) {
			// Block sends and queue draining until the mutation succeeds. If it
			// fails, keep the active request and queued messages so the user can continue.
			set_thread_archive_pending(threadId, true);
		}
		void updateThread({ membershipId, threadId, isArchived })
			.then((result) => {
				if (result._nay) {
					set_thread_archive_pending(threadId, false);
					console.error("[AiChatController.useThreadRuntime.archiveThread] Failed to update archive status", {
						result,
						threadId,
						isArchived,
					});
					return;
				}

				if (isArchived) {
					setSelectedThreadId((currentThreadId) => (currentThreadId === threadId ? null : currentThreadId), {
						persist: false,
					});
					stop_and_delete_thread_session(threadId);
				}
			})
			.catch((error: unknown) => {
				set_thread_archive_pending(threadId, false);
				console.error("[AiChatController.useThreadRuntime.archiveThread] Unexpected error updating archive status", {
					error,
					threadId,
					isArchived,
				});
			});
	});

	const removeOptimisticThread = useFn((threadId: string) => {
		if (!ai_chat_is_optimistic_thread_id(threadId)) {
			return;
		}
		setSelectedThreadId((currentThreadId) => (currentThreadId === threadId ? null : currentThreadId), {
			persist: false,
		});
		stop_and_delete_thread_session(threadId);
	});

	const regenerate = useFn((threadId: string, messageId: string) => {
		if (threadId !== selectedThreadId || !browserIntent) {
			return;
		}
		const session = useStore.getState().threadById.get(threadId);
		const chat = session?.chat;

		if (!session || !chat) {
			should_never_happen("[AiChatController.useThreadRuntime.regenerate] Missing deps", {
				threadId,
				messageId,
				session,
			});
			return;
		}

		const messageToRegenerate = persistedMessagesLookup?.mapById.get(messageId) ?? null;
		if (!messageToRegenerate) {
			should_never_happen("[AiChatController.useThreadRuntime.regenerate] Missing Convex message", {
				threadId,
				messageId,
			});
			return;
		}

		// Hydrate the chat with the exact branch that contains the target message id,
		// so AI SDK can slice correctly for regenerate.
		useStore.actions.clearQueuedUserMessages(threadId);
		chat.messages = activeBranchMessages.list;
		const request = chat.regenerate({
			messageId,
			body: { browserIntent, pluginPage },
		});
		track_chat_request({ chat, request });
		request.catch((error: unknown) => {
			console.error("[AiChatController.useThreadRuntime.regenerate] Error regenerating message", {
				error,
				threadId,
				messageId,
			});
		});

		useStore.actions.setSession(threadId, (prev) => {
			if (!prev) {
				should_never_happen("[AiChatController.useThreadRuntime.regenerate] Missing session", {
					threadId,
				});
				return;
			}

			return {
				...prev,
				anchorId: null,
			};
		});
	});

	const setComposerValue = useFn((chat: Chat<ai_chat_UiMessage>, message: string) => {
		const threadId = threadIdByChat.get(chat);
		if (!threadId) {
			return;
		}
		useStore.actions.setSession(threadId, (prev) => {
			const base = prev ?? thread_session_create();
			if (base.draftComposerText === message) {
				return base;
			}
			return { ...base, draftComposerText: message };
		});
	});

	const setComposerAttachments = useFn((chat: Chat<ai_chat_UiMessage>, attachments: FileUIPart[]) => {
		const threadId = threadIdByChat.get(chat);
		if (!threadId) {
			return;
		}
		useStore.actions.setSession(threadId, (prev) => {
			const base = prev ?? thread_session_create();
			// Repeated clears are the common case; keep the session identity stable for them.
			if (base.draftComposerAttachments.length === 0 && attachments.length === 0) {
				return base;
			}
			return { ...base, draftComposerAttachments: attachments };
		});
	});

	const failedSendUserMessage = selectedThreadFailedSendUserMessageId
		? activeBranchMessages.mapById.get(selectedThreadFailedSendUserMessageId)
		: undefined;

	const sendUserTextNow = useFn(
		(args: {
			threadId: string;
			value: string;
			options?: {
				messageId?: string;
				queuedMessage?: AiChatQueuedUserMessage;
				attachments?: FileUIPart[];
			};
		}) => {
			const { threadId, value, options } = args;

			if (threadId !== selectedThreadId) {
				return false;
			}
			// An explicit attachments option wins even when empty: it means the user
			// removed every image while editing. `undefined` falls back to the queued
			// item's attachments or, for a retry/edit target, to the file parts
			// already on that message. The empty-content guard runs after that
			// resolution so an image-only retry with empty text still sends.
			const explicitAttachments = options?.attachments ?? options?.queuedMessage?.attachments;
			if (!value.trim() && !explicitAttachments?.length && !options?.messageId) {
				return false;
			}

			const session = useStore.actions.getSession(threadId);
			const chat = session?.chat;

			if (!session || !chat) {
				should_never_happen("[AiChatController.useThreadRuntime.sendUserText] Missing deps", {
					threadId,
					value,
				});
				return false;
			}

			const targetMessage = options?.messageId ? activeBranchMessages?.mapById.get(options.messageId) : null;
			const targetMessageIndex = targetMessage ? activeBranchMessages.list.indexOf(targetMessage) : undefined;
			const latestMessage = activeBranchMessages.list.at(-1);

			const attachmentParts =
				explicitAttachments ?? (targetMessage ? targetMessage.parts.filter((part) => isFileUIPart(part)) : []);
			// A queued message keeps the screen info of its queue time. A retry or an edit keeps the screen
			// info of the message it replaces.
			const uiContext = options?.queuedMessage
				? options.queuedMessage.uiContext
				: targetMessage
					? (targetMessage.parts.flatMap((part) => (part.type === "data-ui-context" ? [part.data] : []))[0] ?? null)
					: ai_chat_ui_context_get_shown();
			if (!value.trim() && attachmentParts.length === 0) {
				return false;
			}

			const targetMessageIsFailedUserMessage = Boolean(
				targetMessage?.role === "user" && failedSendUserMessage?.id === targetMessage.id,
			);
			const targetMessageIsFailedOptimisticUserMessage = Boolean(
				targetMessageIsFailedUserMessage && !targetMessage?.metadata?.convexId,
			);
			const failedSendUserMessageIndex =
				failedSendUserMessage?.role === "user" ? activeBranchMessages.list.indexOf(failedSendUserMessage) : -1;
			const shouldReplaceFailedSend = !targetMessage && failedSendUserMessageIndex >= 0;
			const threadSelectedModelId =
				options?.queuedMessage?.selectedModelId ??
				(targetMessageIsFailedOptimisticUserMessage ? get_message_selected_model_id(targetMessage) : undefined) ??
				session.selectedModelId ??
				selectedModelId;
			const threadSelectedModeId =
				options?.queuedMessage?.selectedModeId ??
				(targetMessageIsFailedOptimisticUserMessage ? get_message_selected_mode_id(targetMessage) : undefined) ??
				session.selectedModeId ??
				selectedModeId;
			// Automatic queue sends retain intent. Human sends, edits, and retries capture it again.
			const threadBrowserIntent = options?.queuedMessage?.browserIntent ?? browserIntent;
			if (!threadBrowserIntent) return false;

			if (
				ai_chat_is_optimistic_thread_id(threadId) &&
				latestMessage &&
				!targetMessageIsFailedOptimisticUserMessage &&
				!shouldReplaceFailedSend
			) {
				// Keep follow-up sends blocked until the live query has replaced the
				// optimistic thread with the persisted Convex thread id.
				console.warn(
					"[AiChatController.useThreadRuntime.sendUserText] Blocked send until optimistic thread is persisted",
					{
						threadId,
						messageId: latestMessage.id,
						role: latestMessage.role,
					},
				);
				return false;
			}

			// A request that ends before the server saves its reply leaves a client-only assistant.
			// Drop it before the next turn so it does not stay beside the new request.
			const shouldDropOptimisticAssistant = Boolean(
				!targetMessage && latestMessage?.role === "assistant" && !latestMessage.metadata?.convexId,
			);
			let nextChatMessages = activeBranchMessages.list;
			if (targetMessageIndex !== undefined && targetMessageIndex >= 0) {
				nextChatMessages = activeBranchMessages.list.slice(0, targetMessageIndex);
			} else if (shouldReplaceFailedSend) {
				nextChatMessages = activeBranchMessages.list.slice(0, failedSendUserMessageIndex);
			} else if (shouldDropOptimisticAssistant) {
				nextChatMessages = activeBranchMessages.list.slice(0, -1);
			}

			const parentMessageIds = ((/* iife */) => {
				const blockUntilParentPersists = (message: ai_chat_UiMessage, reason: string) => {
					console.warn(
						"[AiChatController.useThreadRuntime.sendUserText] Blocked send until parent message is persisted",
						{
							threadId,
							reason,
							messageId: message.id,
							role: message.role,
						},
					);
					return null;
				};

				// Retry passes the failed message id; replace that client-only message
				// from its original parent instead of treating it as the persisted target.
				if (targetMessageIsFailedOptimisticUserMessage) {
					return {
						convexParentId: targetMessage?.metadata?.convexParentId ?? null,
						parentClientGeneratedId: targetMessage?.metadata?.parentClientGeneratedId ?? null,
					};
				}

				if (targetMessage) {
					if (!targetMessage.metadata?.convexId) {
						return blockUntilParentPersists(targetMessage, "target-message-not-persisted");
					}

					return {
						convexParentId: targetMessage.metadata?.convexParentId ?? null,
						parentClientGeneratedId: targetMessage.metadata?.parentClientGeneratedId ?? null,
					};
				}

				// A new turn replaces the failed turn. Use its parent even when the
				// backend persisted the failed user before the assistant stream broke.
				if (shouldReplaceFailedSend) {
					return {
						convexParentId: failedSendUserMessage?.metadata?.convexParentId ?? null,
						parentClientGeneratedId: failedSendUserMessage?.metadata?.parentClientGeneratedId ?? null,
					};
				}

				const parentMessage = shouldDropOptimisticAssistant ? nextChatMessages.at(-1) : latestMessage;

				if (!parentMessage) {
					return {
						convexParentId: null,
						parentClientGeneratedId: null,
					};
				}

				const parentId = parentMessage.metadata?.convexId ?? null;
				if (!parentId) {
					return blockUntilParentPersists(parentMessage, "latest-message-not-persisted");
				}

				const parentClientGeneratedId =
					parentId === parentMessage.id ? (parentMessage.metadata?.parentClientGeneratedId ?? null) : parentMessage.id;

				return {
					convexParentId: parentId,
					parentClientGeneratedId,
				};
			})();

			if (!parentMessageIds) {
				return false;
			}

			chat.messages = nextChatMessages;

			const request = chat.sendMessage(
				{
					...(options?.queuedMessage ? { id: options.queuedMessage.id } : {}),
					role: "user",
					// Image parts go before the text so the transcript shows the images above it.
					parts: [...get_ui_context_parts(uiContext), ...attachmentParts, ...file_quotes_parse_draft(value)],
					metadata: {
						convexParentId: parentMessageIds.convexParentId,
						parentClientGeneratedId: parentMessageIds.parentClientGeneratedId,
						selectedModelId: threadSelectedModelId,
						selectedModeId: threadSelectedModeId,
						browserIntent: threadBrowserIntent,
					} satisfies NonNullable<ai_chat_UiMessage["metadata"]>,
				},
				{ body: { browserIntent: threadBrowserIntent, pluginPage } },
			);
			track_chat_request({ chat, request, claimedQueuedUserMessageId: options?.queuedMessage?.id ?? null });

			useStore.actions.setSession(threadId, (prev) => {
				if (!prev) {
					should_never_happen("[AiChatController.useThreadRuntime.sendUserTextNow] Missing session", {
						threadId,
					});
					return;
				}

				// Keep the branch anchor. The new turn goes below the shown branch, and the server follows
				// the newest children from the anchor, so the same anchor still shows it. A changed anchor
				// would load the branch again and flash an empty list.
				return {
					...prev,
					// Retrying the failed turn resumes its followers. Another failure pauses them again.
					queuePauseReason: targetMessageIsFailedUserMessage ? null : prev.queuePauseReason,
				};
			});

			return true;
		},
	);

	const sendUserText = useFn(
		(args: { threadId: string; value: string; options?: { messageId?: string; attachments?: FileUIPart[] } }) => {
			const { threadId, value, options } = args;

			if (threadId !== selectedThreadId || !browserIntent) {
				return false;
			}
			// A retry/edit target may be an image-only message with empty text;
			// `sendUserTextNow` resolves its file parts before deciding.
			if (!value.trim() && !options?.attachments?.length && !options?.messageId) {
				return false;
			}

			const session = useStore.actions.getSession(threadId);
			const chat = session?.chat;
			if (!session || !chat) {
				should_never_happen("[AiChatController.useThreadRuntime.sendUserText] Missing deps", {
					threadId,
					value,
				});
				return false;
			}
			if (session.isArchivePending) {
				return false;
			}

			// A normal send after Stop starts a new turn without consuming the paused queue.
			// Resume remains the only action that continues those older queued messages.
			const shouldQueue =
				!options?.messageId &&
				(Boolean(session.activeRequestToken) ||
					Boolean(session.claimedQueuedUserMessageId) ||
					(session.queuedUserMessages.length > 0 && session.queuePauseReason !== "stop") ||
					chat.status === "submitted" ||
					chat.status === "streaming");

			if (shouldQueue) {
				const didEnqueue = useStore.actions.enqueueQueuedUserMessage(threadId, {
					id: generate_id("ai_message"),
					text: value,
					attachments: options?.attachments ?? [],
					selectedModelId: session.selectedModelId ?? selectedModelId,
					selectedModeId: session.selectedModeId ?? selectedModeId,
					browserIntent,
					uiContext: ai_chat_ui_context_get_shown(),
				});
				if (didEnqueue) {
					setComposerValue(chat, "");
					setComposerAttachments(chat, []);
				}
				return didEnqueue;
			}

			const didSend = sendUserTextNow({ threadId, value, options });
			if (didSend) {
				setComposerValue(chat, "");
				setComposerAttachments(chat, []);
			}
			return didSend;
		},
	);

	const setSelectedModelId = useFn((modelId: ai_chat_ModelId) => {
		if (!selectedThreadId) {
			useStore.setState(() => ({ draftSelectedModelId: modelId }));
			return;
		}

		useStore.setState(() => ({ draftSelectedModelId: modelId }));

		useStore.actions.setSession(selectedThreadId, (prev) => {
			const base = prev ?? thread_session_create();
			if (base.selectedModelId === modelId) {
				return base;
			}

			return {
				...base,
				selectedModelId: modelId,
			};
		});
	});

	const setSelectedModeId = useFn((mode: ai_chat_ModeId) => {
		if (!selectedThreadId) {
			useStore.setState(() => ({ draftSelectedModeId: mode }));
			return;
		}

		useStore.setState(() => ({ draftSelectedModeId: mode }));

		useStore.actions.setSession(selectedThreadId, (prev) => {
			const base = prev ?? thread_session_create();
			if (base.selectedModeId === mode) {
				return base;
			}

			return {
				...base,
				selectedModeId: mode,
			};
		});
	});

	const startQueuedUserMessageEdit = useFn((messageId: AiChatQueuedUserMessage["id"]) => {
		if (!selectedThreadId) {
			return false;
		}
		return useStore.actions.startQueuedUserMessageEdit(selectedThreadId, messageId);
	});

	const setQueuedUserMessageEditText = useFn(
		(args: { chat: Chat<ai_chat_UiMessage>; messageId: AiChatQueuedUserMessage["id"]; text: string }) => {
			const { chat, messageId, text } = args;

			const threadId = threadIdByChat.get(chat);
			if (!threadId) {
				return;
			}
			const edit = useStore.actions.getSession(threadId)?.queuedUserMessageEdit;
			if (!edit || edit.id !== messageId) {
				return;
			}
			useStore.actions.updateQueuedUserMessageEdit(threadId, { ...edit, text });
		},
	);

	const setQueuedUserMessageEditAttachments = useFn(
		(args: { chat: Chat<ai_chat_UiMessage>; messageId: AiChatQueuedUserMessage["id"]; attachments: FileUIPart[] }) => {
			const { chat, messageId, attachments } = args;

			const threadId = threadIdByChat.get(chat);
			if (!threadId) {
				return;
			}
			const edit = useStore.actions.getSession(threadId)?.queuedUserMessageEdit;
			if (!edit || edit.id !== messageId) {
				return;
			}
			useStore.actions.updateQueuedUserMessageEdit(threadId, { ...edit, attachments });
		},
	);

	const setQueuedUserMessageEditModelId = useFn(
		(args: {
			chat: Chat<ai_chat_UiMessage>;
			messageId: AiChatQueuedUserMessage["id"];
			selectedModelId: ai_chat_ModelId;
		}) => {
			const { chat, messageId, selectedModelId } = args;

			const threadId = threadIdByChat.get(chat);
			if (!threadId) {
				return;
			}
			const edit = useStore.actions.getSession(threadId)?.queuedUserMessageEdit;
			if (!edit || edit.id !== messageId) {
				return;
			}
			useStore.actions.updateQueuedUserMessageEdit(threadId, { ...edit, selectedModelId });
		},
	);

	const setQueuedUserMessageEditModeId = useFn(
		(args: {
			chat: Chat<ai_chat_UiMessage>;
			messageId: AiChatQueuedUserMessage["id"];
			selectedModeId: ai_chat_ModeId;
		}) => {
			const { chat, messageId, selectedModeId } = args;

			const threadId = threadIdByChat.get(chat);
			if (!threadId) {
				return;
			}
			const edit = useStore.actions.getSession(threadId)?.queuedUserMessageEdit;
			if (!edit || edit.id !== messageId) {
				return;
			}
			useStore.actions.updateQueuedUserMessageEdit(threadId, { ...edit, selectedModeId });
		},
	);

	const setQueuedUserMessagesReordering = useFn((chat: Chat<ai_chat_UiMessage>, isQueueReordering: boolean) => {
		const threadId = threadIdByChat.get(chat);
		if (!threadId) {
			return;
		}
		useStore.actions.setQueuedUserMessagesReordering(threadId, isQueueReordering);
	});

	const saveQueuedUserMessageEdit = useFn((messageId: AiChatQueuedUserMessage["id"], text: string) => {
		if (!selectedThreadId || !browserIntent) {
			return false;
		}
		const edit = useStore.actions.getSession(selectedThreadId)?.queuedUserMessageEdit;
		if (edit) useStore.actions.updateQueuedUserMessageEdit(selectedThreadId, { ...edit, browserIntent });
		return useStore.actions.saveQueuedUserMessageEdit({ threadId: selectedThreadId, messageId, text });
	});

	const cancelQueuedUserMessageEdit = useFn((messageId: AiChatQueuedUserMessage["id"]) => {
		if (!selectedThreadId) {
			return;
		}
		useStore.actions.cancelQueuedUserMessageEdit(selectedThreadId, messageId);
	});

	const reorderQueuedUserMessages = useFn((orderedMessageIds: readonly AiChatQueuedUserMessage["id"][]) => {
		if (!selectedThreadId) {
			return false;
		}
		return useStore.actions.reorderQueuedUserMessages(selectedThreadId, orderedMessageIds);
	});

	const removeQueuedUserMessage = useFn((messageId: AiChatQueuedUserMessage["id"]) => {
		if (!selectedThreadId) {
			return;
		}
		useStore.actions.removeQueuedUserMessage(selectedThreadId, messageId);
	});

	const resumeQueuedUserMessages = useFn(() => {
		if (!selectedThreadId || !browserIntent) {
			return;
		}
		useStore.actions.resumeQueuedUserMessages(selectedThreadId, browserIntent);

		// Resume an error-paused queue by retrying its visible failed turn first.
		if (failedSendUserMessage?.role === "user") {
			sendUserTextNow({
				threadId: selectedThreadId,
				value: ai_chat_get_message_draft(failedSendUserMessage),
				options: {
					messageId: failedSendUserMessage.id,
				},
			});
			return;
		}
	});

	const abortChatRequest = (stoppingChat: Chat<ai_chat_UiMessage>) => {
		stoppingChat.stop().catch((error) => {
			console.error("[AiChatController.useThreadRuntime.stop] Failed to stop chat", {
				error,
				chatId: stoppingChat.id,
			});
		});
	};

	const stop = useFn(() => {
		if (selectedThreadId) {
			// Stop the active turn, but keep later messages until the user resumes the queue.
			useStore.actions.pauseQueuedUserMessages(selectedThreadId);
		}

		const stoppingChat = activeChatInstance;
		// A request that has not started streaming has saved nothing yet, so abort it at once.
		if (chat.status === "submitted") {
			abortChatRequest(stoppingChat);
		}
		// Before the stream names the saved thread, only the request itself can stop the run.
		if (ai_chat_is_optimistic_thread_id(stoppingChat.id)) {
			abortChatRequest(stoppingChat);
			return;
		}

		// Stop the run on the server, from this tab or any other. The run saves its partial reply and
		// ends its own stream.
		const threadId = stoppingChat.id as app_convex_Id<"ai_chat_threads">;
		// Name the reply the user sees streaming, so a late Stop never stops a later run. Before the
		// reply node shows, any live run is this request's.
		const replyId = branchNodes?.nodes[0]?.status === "streaming" ? branchNodes.nodes[0]._id : null;
		stopRun({ membershipId, threadId, replyId })
			.then((result) => {
				if (result._nay) {
					console.error("[AiChatController.useThreadRuntime.stop] Failed to stop the run", { result, threadId });
				}
			})
			.catch((error: unknown) => {
				console.error("[AiChatController.useThreadRuntime.stop] Unexpected error stopping the run", {
					error,
					threadId,
				});
			});

		if (chat.status !== "streaming") {
			return;
		}

		// Abort the request only if the same stream is still open after the wait.
		const sessionThreadId = threadIdByChat.get(stoppingChat);
		const requestToken = sessionThreadId ? useStore.actions.getSession(sessionThreadId)?.activeRequestToken : null;
		setTimeout(() => {
			const currentThreadId = threadIdByChat.get(stoppingChat);
			if (
				requestToken &&
				currentThreadId &&
				useStore.actions.getSession(currentThreadId)?.activeRequestToken === requestToken
			) {
				abortChatRequest(stoppingChat);
			}
		}, STOP_ABORT_AFTER_MS);
	});

	// A run can stream without this tab's request: a job wake run, or a turn sent from another tab.
	// Its reply node stays "streaming" until the run ends.
	const isBranchLeafStreaming = branchNodes?.nodes[0]?.status === "streaming";
	const isRunning = chat.status === "submitted" || chat.status === "streaming" || isBranchLeafStreaming;

	const canSendUserText = ((/* iife */) => {
		if (!browserIntent) return false;
		if (!selectedThreadId) {
			return true;
		}
		if (session?.isArchivePending) {
			return false;
		}

		const latestMessage = activeBranchMessages.list.at(-1);
		if (!latestMessage) {
			return true;
		}

		const latestMessageHasPersistedId = Boolean(latestMessage.metadata?.convexId);
		if (latestMessageHasPersistedId) {
			return true;
		}

		// Allow retrying a client-only failed user message because its replacement
		// is anchored to the last persisted parent, not to the failed optimistic id.
		if (latestMessage.role === "user" && selectedThreadFailedSendUserMessageId === latestMessage.id) {
			return true;
		}

		if (selectedThreadIsOptimistic) {
			return false;
		}

		if (latestMessage.role === "assistant") {
			const parentMessage = activeBranchMessages.list.at(-2);
			// An assistant stays client-only when the request ends before the server saves
			// its reply. Let the next send drop it only after the previous parent has
			// refreshed from Convex with a persisted id.
			return Boolean(parentMessage?.metadata?.convexId);
		}

		return false;
	})();

	const queuedUserMessages = session?.queuedUserMessages ?? EMPTY_QUEUED_USER_MESSAGES;
	const queuedUserMessageEdit = session?.queuedUserMessageEdit ?? null;
	const isQueueingUserText =
		isRunning ||
		Boolean(session?.activeRequestToken) ||
		Boolean(session?.claimedQueuedUserMessageId) ||
		Boolean(session?.isArchivePending) ||
		(queuedUserMessages.length > 0 && session?.queuePauseReason !== "stop");
	const canQueueUserText =
		Boolean(browserIntent) &&
		Boolean(selectedThreadId) &&
		!session?.isArchivePending &&
		queuedUserMessages.length < QUEUED_USER_MESSAGE_LIMIT;
	const isMessageQueueFull = queuedUserMessages.length >= QUEUED_USER_MESSAGE_LIMIT;
	const isMessageQueuePaused = Boolean(session?.queuePauseReason);

	const status = ((/* iife */) => {
		if (!selectedThreadId) {
			return "idle" as const;
		}
		if (selectedThreadIsOptimistic) {
			return "loaded" as const;
		}
		if (branchPage === undefined) {
			return "loading" as const;
		}
		return "loaded" as const;
	})();

	const setEditingMessageId = useFn((threadId: string, messageId: string | null) => {
		useStore.actions.setEditingMessageId(threadId, messageId);
	});

	const syncRenderState = useFn(() => {
		useStore.actions.syncThreadRenderState({
			threadId: selectedThreadId,
			messages: activeBranchMessages.list,
			branchSiblingIdsByParentId: messageChildIdsByParentId,
			isRunning,
			errorMessage: chat.error?.message ?? null,
		});
	});

	useLayoutEffect(() => {
		if (!isThreadDenied || !requestedThreadId || !isCurrentMembership) {
			return;
		}
		stop_and_delete_thread_session(requestedThreadId);
		useStore.actions.clearThreadRenderState(requestedThreadId);
		persistedUiMessageById.clear();
		removeThreadSelection(requestedThreadId);
	}, [isCurrentMembership, isThreadDenied, requestedThreadId, removeThreadSelection]);

	useEffect(() => {
		if (!selectedThreadId || !session || session.selectedModelId !== undefined) {
			return;
		}

		useStore.actions.setSession(selectedThreadId, (prev) => {
			if (!prev || prev.selectedModelId !== undefined) {
				return;
			}

			return {
				...prev,
				selectedModelId: persistedSelectedModelId ?? ai_chat_DEFAULT_MODEL_ID,
			};
		});
	}, [persistedSelectedModelId, selectedThreadId, session]);

	useEffect(() => {
		if (!selectedThreadId || !session || session.selectedModeId !== undefined) {
			return;
		}

		useStore.actions.setSession(selectedThreadId, (prev) => {
			if (!prev || prev.selectedModeId !== undefined) {
				return;
			}

			return {
				...prev,
				selectedModeId: persistedSelectedModeId ?? ai_chat_DEFAULT_MODE_ID,
			};
		});
	}, [persistedSelectedModeId, selectedThreadId, session]);

	useEffect(() => {
		const latestMessage = activeBranchMessages.list.at(-1);
		const latestMessageParent = activeBranchMessages.list.at(-2);
		// A request that ends before the server saves its reply leaves an empty client-only
		// assistant. Drop it only after its parent is persisted, so the queued follower has a safe anchor.
		const canDropClientOnlyAssistant = Boolean(
			latestMessage?.role === "assistant" &&
			!latestMessage.metadata?.convexId &&
			!message_has_visible_parts(latestMessage) &&
			latestMessageParent?.metadata?.convexId,
		);
		// A failed turn can be replaced from its parent, including when Convex
		// persisted the user before its assistant stream failed.
		if (
			!selectedThreadId ||
			(selectedThreadIsOptimistic && !failedSendUserMessage) ||
			!session?.chat ||
			session.chat !== activeChatInstance ||
			session.queuePauseReason ||
			session.activeRequestToken ||
			session.claimedQueuedUserMessageId ||
			session.isQueueReordering ||
			session.isArchivePending ||
			session.queuedUserMessages.length === 0 ||
			isRunning ||
			(branchPage === undefined && !failedSendUserMessage) ||
			(latestMessage && !latestMessage.metadata?.convexId && !failedSendUserMessage && !canDropClientOnlyAssistant)
		) {
			return;
		}

		let cancelled = false;
		queueMicrotask(() => {
			if (cancelled) {
				return;
			}

			const currentSession = useStore.actions.getSession(selectedThreadId);
			if (
				!currentSession ||
				currentSession.chat !== activeChatInstance ||
				currentSession.queuePauseReason ||
				currentSession.activeRequestToken ||
				currentSession.claimedQueuedUserMessageId ||
				currentSession.isQueueReordering
			) {
				return;
			}

			const queuedMessage = useStore.actions.claimNextQueuedUserMessage(selectedThreadId);
			if (!queuedMessage) {
				return;
			}

			try {
				const didSend = sendUserTextNow({
					threadId: selectedThreadId,
					value: queuedMessage.text,
					options: { queuedMessage },
				});
				if (!didSend) {
					useStore.actions.restoreClaimedQueuedUserMessage(selectedThreadId, queuedMessage);
				}
			} catch (error: unknown) {
				useStore.actions.restoreClaimedQueuedUserMessage(selectedThreadId, queuedMessage);
				console.error("[AiChatController.useThreadRuntime] Failed to start queued message", {
					error,
					threadId: selectedThreadId,
					messageId: queuedMessage.id,
				});
			}
		});

		return () => {
			cancelled = true;
		};
	}, [
		activeBranchMessages.list,
		activeChatInstance,
		failedSendUserMessage,
		isRunning,
		branchPage,
		selectedThreadId,
		selectedThreadIsOptimistic,
		sendUserTextNow,
		session,
	]);

	// Attach the render-created Chat instance to the selected session once React has produced it.
	// Restored `ai_thread-*` tabs use the same session shape as persisted tabs; the id prefix
	// controls request routing later.
	useEffect(() => {
		if (!selectedThreadId || !selectedChatInstance) {
			return;
		}

		useStore.actions.setSession(selectedThreadId, (prev) => {
			const base = prev ?? thread_session_create();
			if (base.chat) {
				return base;
			}

			return { ...base, chat: selectedChatInstance };
		});
	}, [selectedChatInstance, selectedThreadId]);

	useLayoutEffect(() => {
		// Sync after every committed runtime render: AI SDK chat state can update through mutable Chat internals,
		// so dependency identity is not a reliable signal for every message/topology change.
		useStore.actions.syncThreadRenderState({
			threadId: selectedThreadId,
			messages: activeBranchMessages.list,
			branchSiblingIdsByParentId: messageChildIdsByParentId,
			isRunning,
			errorMessage: chat.error?.message ?? null,
		});
	});

	useEffect(() => {
		cacheClearIntervalConsumerCount += 1;
		if (!cacheClearIntervalId) {
			cacheClearIntervalId = setInterval(() => {
				// Clear process-local derived caches periodically so long-lived tabs don't retain every visited message forever.
				persistedUiMessageById.clear();
			}, DERIVED_CACHE_CLEAR_INTERVAL_MS);
		}

		return () => {
			cacheClearIntervalConsumerCount -= 1;
			if (cacheClearIntervalConsumerCount === 0 && cacheClearIntervalId) {
				clearInterval(cacheClearIntervalId);
				cacheClearIntervalId = undefined;
			}
		};
	}, []);

	return {
		selectedThreadId,
		selectedModelId,
		selectedModeId,
		session,

		status,
		isRunning,
		canSendUserText,
		queuedUserMessages,
		queuedUserMessageEdit,
		queuedUserMessageLimit: QUEUED_USER_MESSAGE_LIMIT,
		canQueueUserText,
		isQueueingUserText,
		isMessageQueueFull,
		isMessageQueuePaused,
		error: chat.error,
		activeBranchMessages,
		messageChildIdsByParentId,
		hasOlderMessages: Boolean(branchNodes?.nextId),
		liveJobs,

		startNewChat,
		branchChat,
		selectThread,
		selectBranchAnchor,
		loadOlderMessages,
		setThreadStarred,
		archiveThread,
		removeOptimisticThread,

		setComposerValue,
		setComposerAttachments,
		setSelectedModelId,
		setSelectedModeId,
		setEditingMessageId,
		startQueuedUserMessageEdit,
		setQueuedUserMessageEditText,
		setQueuedUserMessageEditAttachments,
		setQueuedUserMessageEditModelId,
		setQueuedUserMessageEditModeId,
		saveQueuedUserMessageEdit,
		cancelQueuedUserMessageEdit,
		setQueuedUserMessagesReordering,
		reorderQueuedUserMessages,
		sendUserText,
		removeQueuedUserMessage,
		resumeQueuedUserMessages,
		regenerate,
		stop,
		resumeStream: chat.resumeStream,
		addToolOutput: chat.addToolOutput,
		setMessages: chat.setMessages,
		syncRenderState,
	};
};

const useThreadRuntime = () => useThreadRuntimeController();
export type AiChatThreadRuntime = ReturnType<typeof useThreadRuntime>;

const AiChatController = Object.assign(ControllerProvider, {
	useStore,
	useThreadList,
	useThreadRuntime,
});

export { AiChatController };

if (process.env.NODE_ENV === "test" && import.meta.vitest) {
	const { describe, expect, test, vi } = import.meta.vitest;

	describe("ai_chat_fetch", () => {
		test("re-sends the same request after a 409 wait", async () => {
			const bodies: Array<BodyInit | null | undefined> = [];
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
				bodies.push(init?.body ?? null);
				if (bodies.length === 1) {
					return new Response(JSON.stringify({ message: "busy", retryAfterMs: 5 }), { status: 409 });
				}
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			});
			try {
				const response = await ai_chat_fetch("https://chat.test/api/chat", {
					method: "POST",
					body: JSON.stringify({ messages: [{ id: "user-1" }] }),
				});
				expect(response.status).toBe(200);
				// Same body twice: the retry reuses the stored ids, so the persist dedupes.
				expect(bodies).toHaveLength(2);
				expect(bodies[0]).toBe(bodies[1]);
			} finally {
				fetchSpy.mockRestore();
			}
		});

		test("re-sends at once when a 409 wait is zero", async () => {
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
				if (fetchSpy.mock.calls.length === 1) {
					return new Response(JSON.stringify({ message: "busy", retryAfterMs: 0 }), { status: 409 });
				}
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			});
			try {
				const response = await ai_chat_fetch("https://chat.test/api/chat", { method: "POST" });
				expect(response.status).toBe(200);
				expect(fetchSpy).toHaveBeenCalledTimes(2);
			} finally {
				fetchSpy.mockRestore();
			}
		});

		test("returns the 409 response when it names no wait", async () => {
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
				return new Response(JSON.stringify({ message: "busy" }), { status: 409 });
			});
			try {
				const response = await ai_chat_fetch("https://chat.test/api/chat", { method: "POST" });
				expect(response.status).toBe(409);
				expect(fetchSpy).toHaveBeenCalledTimes(1);
			} finally {
				fetchSpy.mockRestore();
			}
		});
	});
}

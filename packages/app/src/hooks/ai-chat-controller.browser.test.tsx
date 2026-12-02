// Unlike `ai-chat-controller.test.tsx`, this module runs the real `Chat`, `useChat`, and
// `DefaultChatTransport`. It fakes only Convex, auth, the tenant context, and the HTTP response.
// A mocked SDK cannot show that an SDK upgrade changed behavior.

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { userEvent } from "vitest/browser";

import type { ai_chat_UiMessage, ai_chat_Thread } from "@/lib/ai-chat.ts";

const hookMocks = vi.hoisted(() => ({
	tenant: {
		membershipId: "membership_test",
		organizationId: "organization_test",
		workspaceId: "workspace_test",
	},
	threads: [] as Array<{ archived: boolean; [key: string]: unknown }>,
	threadMessages: [] as Array<{
		_id: string;
		parentId: string | null;
		clientGeneratedMessageId?: string | null;
		content: ai_chat_UiMessage;
	}>,
	messagesDenied: false,
	// The mocked `useQuery` subscribes here. Like a real Convex query update, a change re-renders the
	// component that called it. A parent rerender does not, because the React Compiler keeps its output.
	messagesDeniedListeners: new Set<() => void>(),
	mutation: vi.fn((): Promise<{ _yay: { threadId: string } }> => Promise.resolve({ _yay: { threadId: "thread_new" } })),
	// One scripted response per chat request, shifted in order. A test that scripts two responses
	// is asserting that the app made two requests.
	responses: [] as Array<() => Response>,
	requestBodies: [] as unknown[],
}));

vi.mock("convex/react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("convex/react")>();
	const { useSyncExternalStore } = await import("react");
	// Answer `branch_page` like the server: start at the anchor or the newest node, walk down to
	// the newest leaf, then up to the root. Newer nodes come later in `threadMessages`.
	const branch_page = (args: { anchorId: string | null }) => {
		const messages = hookMocks.threadMessages;
		const children = (parentId: string | null) => messages.filter((message) => message.parentId === parentId);
		let node = messages.find((message) => message._id === args.anchorId) ?? messages.at(-1);
		while (node && children(node._id).length > 0) node = children(node._id).at(-1);
		const nodes = [];
		while (node) {
			nodes.push({
				...node,
				status: "done",
				version: 1,
				siblingIds: children(node.parentId).map((message) => message._id),
			});
			const parentId = node.parentId;
			node = messages.find((message) => message._id === parentId);
		}
		return { nodes, nextId: null };
	};

	return {
		...actual,
		usePaginatedQuery: (_query: unknown, args: { archived?: boolean } | "skip") => {
			if (args === "skip") {
				return { results: [], status: "Exhausted", loadMore: vi.fn() };
			}

			return {
				results: hookMocks.threads.filter((thread) => thread.archived === args.archived),
				status: "Exhausted",
				loadMore: vi.fn(),
			};
		},
		useMutation: () => hookMocks.mutation,
		useAction: () => hookMocks.mutation,
		useQueries: () => ({}),
		useQuery: (query: never, args: unknown) => {
			const messagesDenied = useSyncExternalStore(
				(listener) => {
					hookMocks.messagesDeniedListeners.add(listener);
					return () => {
						hookMocks.messagesDeniedListeners.delete(listener);
					};
				},
				() => hookMocks.messagesDenied,
			);

			if (getFunctionName(query) === "files_browser_preferences:current_browser_preferences")
				return { policyRevision: 0 };
			if (args !== "skip" && messagesDenied) return null;
			return getFunctionName(query) === "ai_chat_runs:branch_page"
				? branch_page(args as { anchorId: string | null })
				: undefined;
		},
	};
});

vi.mock("@/components/app-auth.tsx", () => ({
	AppAuthProvider: {
		getToken: vi.fn(() => Promise.resolve(null)),
	},
}));

vi.mock("@/lib/app-tenant-context.tsx", () => ({
	AppTenantProvider: {
		useContext: () => hookMocks.tenant,
	},
}));

import { AiChatController, type AiChatControllerStorageKey } from "./ai-chat-controller.tsx";
import { AppAuthProvider } from "@/components/app-auth.tsx";

/**
 * Build the SSE body the AI SDK transport expects: one `data:` line per UI message chunk,
 * closed by the `[DONE]` sentinel.
 */
function sseResponse(chunks: Array<Record<string, unknown>>) {
	const lines = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");

	return new Response(`${lines}data: [DONE]\n\n`, {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

/**
 * This helper uses the same body format. The stream stays open until the test closes it.
 * Use it when the test has to act while the chat is still streaming.
 */
function openSseResponse() {
	const encoder = new TextEncoder();
	let streamController!: ReadableStreamDefaultController<Uint8Array>;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			streamController = controller;
		},
	});

	return {
		response: new Response(stream, {
			status: 200,
			headers: { "Content-Type": "text/event-stream" },
		}),
		write(chunk: Record<string, unknown>) {
			streamController.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
		},
		close() {
			streamController.enqueue(encoder.encode("data: [DONE]\n\n"));
			streamController.close();
		},
	};
}

function createThread(id: string) {
	return {
		_id: id,
		_creationTime: 1,
		organizationId: hookMocks.tenant.organizationId,
		workspaceId: hookMocks.tenant.workspaceId,
		clientGeneratedId: `client_${id}`,
		title: "Persisted",
		archived: false,
		starred: false,
		runtime: "aisdk_5",
		createdBy: "user_test",
		updatedBy: "user_test",
		updatedAt: 1,
		lastMessageAt: 1,
	} as ai_chat_Thread;
}

function RuntimeStreamProbe() {
	const controller = AiChatController.useThreadRuntime();
	const selectedThreadId = controller.selectedThreadId;
	const assistantMessage = controller.activeBranchMessages.list.findLast((message) => message.role === "assistant");
	const toolParts = (assistantMessage?.parts ?? []).filter((part) => part.type.startsWith("tool-"));

	return (
		<div>
			<div data-testid="chat-id">{controller.session?.chat?.id ?? "null"}</div>
			<div data-testid="running">{controller.isRunning ? "yes" : "no"}</div>
			<div data-testid="error">{controller.error?.message ?? "null"}</div>
			<div data-testid="queue-paused">{controller.isMessageQueuePaused ? "yes" : "no"}</div>
			<div data-testid="queued">{controller.queuedUserMessages.length}</div>
			<div data-testid="assistant-text">
				{(assistantMessage?.parts ?? []).map((part) => (part.type === "text" ? part.text : "")).join("")}
			</div>
			<div data-testid="tool-parts">
				{toolParts.map((part) => `${part.type}:${"state" in part ? part.state : ""}`).join("|")}
			</div>
			<div data-testid="tool-output">
				{toolParts.map((part) => ("output" in part && part.output ? JSON.stringify(part.output) : "")).join("|")}
			</div>
			<button type="button" onClick={() => controller.startNewChat()}>
				new chat
			</button>
			<button type="button" onClick={() => controller.selectThread("thread_persisted")}>
				select persisted
			</button>
			<button
				type="button"
				onClick={() => {
					if (selectedThreadId) {
						controller.sendUserText({ threadId: selectedThreadId, value: "Hi" });
					}
				}}
			>
				send
			</button>
			<button
				type="button"
				onClick={() => {
					if (selectedThreadId) {
						controller.sendUserText({ threadId: selectedThreadId, value: "Queued" });
					}
				}}
			>
				queue
			</button>
			<button type="button" onClick={() => controller.stop()}>
				stop
			</button>
		</div>
	);
}

function RuntimeSurface() {
	const storageKey: AiChatControllerStorageKey = `app_state::ai_chat_last_open::scope::${hookMocks.tenant.membershipId}`;

	return (
		<AiChatController key={storageKey} storageKey={storageKey} pluginPage={null}>
			<RuntimeStreamProbe />
		</AiChatController>
	);
}

function renderRuntime() {
	return render(<RuntimeSurface />);
}

/**
 * Make the thread messages query refuse access, then re-render every component that reads it.
 * `act` flushes that render and its layout effects before the test goes on.
 */
function denyThreadMessages() {
	act(() => {
		hookMocks.messagesDenied = true;
		for (const listener of hookMocks.messagesDeniedListeners) {
			listener();
		}
	});
}

describe("AiChatController streaming against the real AI SDK", () => {
	beforeEach(() => {
		hookMocks.tenant.membershipId = `membership_${crypto.randomUUID()}`;
		hookMocks.threads = [];
		hookMocks.threadMessages = [];
		hookMocks.messagesDenied = false;
		hookMocks.responses = [];
		hookMocks.requestBodies = [];
		hookMocks.mutation.mockReset().mockResolvedValue({ _yay: { threadId: "thread_new" } });

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				hookMocks.requestBodies.push(JSON.parse(String(init?.body ?? "null")));
				const next = hookMocks.responses.shift();
				if (!next) {
					throw new Error("The test did not script a response for this chat request");
				}

				return next();
			}),
		);
	});

	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	// The first browser click can be slow on Windows.
	test("streams text deltas into one assistant message and returns to ready", async () => {
		hookMocks.responses.push(() =>
			sseResponse([
				{ type: "start" },
				{ type: "start-step" },
				{ type: "text-start", id: "t1" },
				{ type: "text-delta", id: "t1", delta: "Hello" },
				{ type: "text-delta", id: "t1", delta: " world" },
				{ type: "text-end", id: "t1" },
				{ type: "finish-step" },
				{ type: "finish" },
			]),
		);

		renderRuntime();
		await userEvent.click(screen.getByRole("button", { name: "new chat" }));
		await userEvent.click(screen.getByRole("button", { name: "send" }));

		await waitFor(() => {
			expect(screen.getByTestId("running").textContent).toBe("no");
		});
		expect(screen.getByTestId("assistant-text").textContent).toBe("Hello world");
		expect(screen.getByTestId("error").textContent).toBe("null");
	}, 60_000);

	test("sends a new message without skill selections through the real transport", async () => {
		hookMocks.responses.push(() => sseResponse([{ type: "start" }, { type: "finish" }]));
		renderRuntime();
		await userEvent.click(screen.getByRole("button", { name: "new chat" }));
		await userEvent.click(screen.getByRole("button", { name: "send" }));
		await waitFor(() => expect(hookMocks.requestBodies).toHaveLength(1));
		expect(hookMocks.requestBodies[0]).not.toHaveProperty("skillIds");
		expect(hookMocks.requestBodies[0]).not.toHaveProperty("messages.0.metadata.skillIds");
	});

	test("moves a tool part from input-streaming to output-available", async () => {
		hookMocks.responses.push(() =>
			sseResponse([
				{ type: "start" },
				{ type: "start-step" },
				{ type: "tool-input-start", toolCallId: "call_1", toolName: "bash" },
				{ type: "tool-input-delta", toolCallId: "call_1", inputTextDelta: '{"command":"ls"}' },
				{ type: "tool-input-available", toolCallId: "call_1", toolName: "bash", input: { command: "ls" } },
				{ type: "tool-output-available", toolCallId: "call_1", output: { output: "notes.md" } },
				{ type: "finish-step" },
				{ type: "finish" },
			]),
		);

		renderRuntime();
		await userEvent.click(screen.getByRole("button", { name: "new chat" }));
		await userEvent.click(screen.getByRole("button", { name: "send" }));

		await waitFor(() => {
			expect(screen.getByTestId("running").textContent).toBe("no");
		});
		expect(screen.getByTestId("tool-parts").textContent).toBe("tool-bash:output-available");
		expect(screen.getByTestId("tool-output").textContent).toBe('{"output":"notes.md"}');
	});

	test("shows the error text the server sent instead of a generic message", async () => {
		hookMocks.responses.push(() =>
			sseResponse([
				{ type: "start" },
				{ type: "start-step" },
				{ type: "error", errorText: "The model refused the request" },
			]),
		);

		renderRuntime();
		await userEvent.click(screen.getByRole("button", { name: "new chat" }));
		await userEvent.click(screen.getByRole("button", { name: "send" }));

		await waitFor(() => {
			expect(screen.getByTestId("error").textContent).toBe("The model refused the request");
		});
	});

	test("shows a storage refusal sent after the finish chunk", async () => {
		const errorText = "This reply is too large and was not saved. Start a new message with smaller file pages.";
		hookMocks.responses.push(() =>
			sseResponse([
				{ type: "start" },
				{ type: "text-start", id: "t1" },
				{ type: "text-delta", id: "t1", delta: "The streamed answer" },
				{ type: "text-end", id: "t1" },
				{ type: "finish" },
				{ type: "error", errorText },
			]),
		);
		renderRuntime();
		await userEvent.click(screen.getByRole("button", { name: "new chat" }));
		await userEvent.click(screen.getByRole("button", { name: "send" }));
		await waitFor(() => expect(screen.getByTestId("error").textContent).toBe(errorText));
		expect(screen.getByTestId("assistant-text").textContent).toBe("The streamed answer");
	});

	test("overwrites the chat id when the server sends the persisted thread id", async () => {
		hookMocks.responses.push(() =>
			sseResponse([
				{ type: "start" },
				{ type: "data-thread-id", data: { threadId: "thread_persisted" }, transient: true },
				{ type: "start-step" },
				{ type: "text-start", id: "t1" },
				{ type: "text-delta", id: "t1", delta: "ok" },
				{ type: "text-end", id: "t1" },
				{ type: "finish-step" },
				{ type: "finish" },
			]),
		);

		renderRuntime();
		await userEvent.click(screen.getByRole("button", { name: "new chat" }));
		expect(screen.getByTestId("chat-id").textContent).toMatch(/^ai_thread-/u);

		await userEvent.click(screen.getByRole("button", { name: "send" }));

		await waitFor(() => {
			expect(screen.getByTestId("chat-id").textContent).toBe("thread_persisted");
		});
	});

	test("waits out a 429 inside the same request and keeps one assistant turn", async () => {
		hookMocks.responses.push(
			() =>
				new Response(JSON.stringify({ retryAfterMs: 10 }), {
					status: 429,
					headers: { "Content-Type": "application/json" },
				}),
		);
		hookMocks.responses.push(() =>
			sseResponse([
				{ type: "start" },
				{ type: "start-step" },
				{ type: "text-start", id: "t1" },
				{ type: "text-delta", id: "t1", delta: "after the wait" },
				{ type: "text-end", id: "t1" },
				{ type: "finish-step" },
				{ type: "finish" },
			]),
		);

		renderRuntime();
		await userEvent.click(screen.getByRole("button", { name: "new chat" }));
		await userEvent.click(screen.getByRole("button", { name: "send" }));

		await waitFor(() => {
			expect(screen.getByTestId("running").textContent).toBe("no");
		});
		expect(hookMocks.requestBodies).toHaveLength(2);
		expect(screen.getByTestId("assistant-text").textContent).toBe("after the wait");
		expect(screen.getByTestId("error").textContent).toBe("null");
	});

	test("ignores Stop while the chat is idle", async () => {
		renderRuntime();
		await userEvent.click(screen.getByRole("button", { name: "new chat" }));

		await userEvent.click(screen.getByRole("button", { name: "stop" }));

		expect(screen.getByTestId("running").textContent).toBe("no");
		expect(screen.getByTestId("error").textContent).toBe("null");
		// No request was scripted, so a Stop that reached the transport would have thrown.
		expect(hookMocks.requestBodies).toHaveLength(0);
	});

	test("drops private streaming bytes and queued sends when the thread query refuses access", async () => {
		const live = openSseResponse();
		hookMocks.responses.push(() => live.response);
		renderRuntime();
		await userEvent.click(screen.getByRole("button", { name: "select persisted" }));
		await userEvent.click(screen.getByRole("button", { name: "send" }));
		live.write({ type: "start" });
		live.write({ type: "text-start", id: "private_text" });
		live.write({ type: "text-delta", id: "private_text", delta: "Private live reply" });
		await waitFor(() => expect(screen.getByTestId("assistant-text").textContent).toBe("Private live reply"));
		await userEvent.click(screen.getByRole("button", { name: "queue" }));
		expect(screen.getByTestId("queued").textContent).toBe("1");
		const chat = AiChatController.useStore.actions.getSession("thread_persisted")!.chat!;

		hookMocks.mutation.mockClear();
		denyThreadMessages();
		await waitFor(() => expect(screen.getByTestId("chat-id").textContent).toBe("null"));
		expect(screen.getByTestId("assistant-text").textContent).toBe("");
		expect(screen.getByTestId("queued").textContent).toBe("0");
		await waitFor(() => expect(chat.status).toBe("ready"));
		expect(chat.messages).toEqual([]);
		expect(hookMocks.mutation).not.toHaveBeenCalled();
		expect(hookMocks.requestBodies).toHaveLength(1);
		expect(AiChatController.useStore.actions.getSession("thread_persisted")).toBeNull();
		expect(AiChatController.useStore.getState().messageById.size).toBe(0);
	});

	test("does not send private messages when access is refused during token loading", async () => {
		let resolveToken!: (value: null) => void;
		vi.spyOn(AppAuthProvider, "getToken").mockReturnValueOnce(
			new Promise((resolve) => {
				resolveToken = resolve;
			}),
		);
		renderRuntime();
		await userEvent.click(screen.getByRole("button", { name: "select persisted" }));
		await userEvent.click(screen.getByRole("button", { name: "send" }));
		const chat = AiChatController.useStore.actions.getSession("thread_persisted")!.chat!;
		denyThreadMessages();
		resolveToken(null);
		await waitFor(() => expect(chat.status).not.toBe("submitted"));
		expect(hookMocks.requestBodies).toHaveLength(0);
		expect(screen.getByTestId("chat-id").textContent).toBe("null");
		expect(AiChatController.useStore.actions.getSession("thread_persisted")).toBeNull();
	});

	test("fails the request when the finish callback throws", async () => {
		hookMocks.threads = [createThread("thread_persisted")];
		const live = openSseResponse();
		hookMocks.responses.push(() => live.response);
		// If this request finished cleanly, the queued message would start and find no scripted
		// response. That failure would look like the one this test wants. So script a second turn.
		hookMocks.responses.push(() => sseResponse([{ type: "start" }, { type: "finish" }]));

		renderRuntime();
		await userEvent.click(screen.getByRole("button", { name: "select persisted" }));
		await userEvent.click(screen.getByRole("button", { name: "send" }));
		live.write({ type: "start" });
		live.write({ type: "start-step" });
		live.write({ type: "text-start", id: "t1" });
		live.write({ type: "text-delta", id: "t1", delta: "streamed" });
		await waitFor(() => {
			expect(screen.getByTestId("running").textContent).toBe("yes");
		});

		await userEvent.click(screen.getByRole("button", { name: "queue" }));
		await waitFor(() => {
			expect(screen.getByTestId("queued").textContent).toBe("1");
		});

		// `markThreadRead` runs inside the controller's `onFinish` for the selected persisted thread.
		// Make that mutation throw only now, so the earlier mutations in this flow still succeed.
		// AI SDK 5 swallowed a throw from `onFinish`. AI SDK 6 lets that throw reject the request.
		// A rejected request pauses the queue.
		hookMocks.mutation.mockImplementation(() => {
			throw new Error("mark read failed");
		});
		live.write({ type: "text-end", id: "t1" });
		live.write({ type: "finish-step" });
		live.write({ type: "finish" });
		live.close();

		await waitFor(() => {
			expect(screen.getByTestId("queue-paused").textContent).toBe("yes");
		});
		// The streamed text survives the throw. Only the request is marked failed.
		expect(screen.getByTestId("assistant-text").textContent).toBe("streamed");
	});
});

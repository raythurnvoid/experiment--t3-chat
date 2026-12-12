import "@/app.css";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState, type ComponentProps } from "react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ChannelsConversation } from "./channels-conversation.tsx";
import { ChannelsNotifications } from "./channels-notifications.tsx";
import { ChannelsLayoutContext } from "./channels-layout-context.ts";
import type { ChannelsSearch } from "./channels.tsx";
import type { ChannelsMessage } from "./channels-message-window.ts";
import { app_local_storage_set_value } from "@/lib/storage.ts";
import { app_convex_api, type app_convex_Id } from "@/lib/app-convex-client.ts";
import { ai_chat_ui_context_get_shown } from "@/lib/ai-chat-ui-context.ts";
import { ai_chat_ui_context_validate_parts } from "../../../shared/ai-chat-ui-context.ts";

// The saved title of the open thread. Undefined means the root has no thread doc.
let threadTitle: string | null | undefined;

vi.mock("convex/react", async (importOriginal) => ({
	...(await importOriginal<typeof import("convex/react")>()),
	useQuery: (query: FunctionReference<"query">, args: unknown) => {
		if (args === "skip") return undefined;
		const name = getFunctionName(query);
		if (name.endsWith("get_thread_by_root"))
			return {
				root: {
					...message(1),
					thread:
						threadTitle === undefined
							? null
							: {
									_id: "thread" as app_convex_Id<"channels_threads">,
									_creationTime: 1,
									channelId: "channel" as app_convex_Id<"channels">,
									organizationId: "org" as app_convex_Id<"organizations">,
									workspaceId: "workspace" as app_convex_Id<"organizations_workspaces">,
									rootMessageId: message(1).message._id,
									title: threadTitle,
									anchor: null,
									lastReplySequence: 2,
									lastActivitySequence: 2,
									replyCount: 2,
									recentReplierUserIds: [],
									lastActivityAt: 1,
									isResolved: false,
									resolvedAt: null,
									resolvedBy: null,
								},
				},
			};
		if (name.endsWith("get_thread_state")) return { follower: null, canNotify: true, unreadReplies: false };
		if (name.endsWith("list_message_reactions")) return [];
		return { displayName: "Ana", avatarUrl: null };
	},
	usePaginatedQuery: () => ({ results: [], status: "Exhausted", isLoading: false, loadMore: vi.fn() }),
	useConvexConnectionState: () => ({ isWebSocketConnected: true }),
}));
const mutation = vi.hoisted(() => vi.fn(async () => ({ _yay: null })));
vi.mock("@/lib/app-convex-client.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/app-convex-client.ts")>()),
	app_convex: { mutation },
}));
vi.mock("@/components/app-auth.tsx", () => ({ AppAuthProvider: { useAuthenticated: () => ({ userId: "author" }) } }));
vi.mock("@/lib/app-tenant-context.tsx", () => ({
	AppTenantProvider: {
		useContext: () => ({
			membershipId: "membership",
			organizationId: "org",
			workspaceId: "workspace",
			organizationName: "qa",
			workspaceName: "home",
		}),
	},
}));
vi.mock("./channels-people.ts", () => ({ useChannelsDirectName: () => "Ana", useChannelsProfiles: () => [] }));
vi.mock("./channels-message-window.ts", () => ({
	useChannelsMessageWindow: (props: { target: { rootMessageId?: string } }) => {
		const [editingMessage, setEditingMessage] = useState<ChannelsMessage | null>(null);
		return {
			rows: props.target.rootMessageId ? replies : rows,
			loading: false,
			error: null,
			atLatest: true,
			hasOlder: false,
			hasNewer: false,
			newCount: 0,
			editingMessage,
			setEditingMessage,
			older: vi.fn(),
			newer: vi.fn(),
			latest: vi.fn(),
			jump: vi.fn(),
		};
	},
}));

function message(sequence: number, reply = false): ChannelsMessage {
	return {
		message: {
			_id: `message-${sequence}` as app_convex_Id<"channels_messages">,
			_creationTime: new Date(2026, 9, 4, 10, 42).getTime() + sequence * 1000,
			channelId: "channel" as app_convex_Id<"channels">,
			organizationId: "org" as app_convex_Id<"organizations">,
			workspaceId: "workspace" as app_convex_Id<"organizations_workspaces">,
			authorUserId: "author" as app_convex_Id<"users">,
			channelSequence: sequence,
			mainSequence: reply ? null : sequence,
			threadSequence: reply ? sequence : null,
			threadRootId: reply ? ("message-1" as app_convex_Id<"channels_messages">) : null,
			replyTo: null,
			body: `Saved message ${sequence}. ${"A longer line of text. ".repeat(6)}`,
			mentionUserIds: [],
			fileMentionIds: [],
			fileQuotes: [],
			attachments: [],
			hasAttachments: false,
			clientMessageId: String(sequence),
			revision: 1,
			editedAt: null,
			deletedAt: null,
			listed: true,
		},
		authorName: "Ana",
		mentionNames: [],
		fileMentions: [],
		attachments: [],
		replyPreview: null,
		thread: null,
	};
}
const rows = Array.from({ length: 50 }, (_, index) => message(index + 1));
const replies = [message(51, true), message(52, true)];

function fixture(): Pick<ComponentProps<typeof ChannelsConversation>, "channel" | "state"> {
	return {
		channel: {
			channel: {
				_id: "channel" as app_convex_Id<"channels">,
				_creationTime: 1,
				organizationId: "org" as app_convex_Id<"organizations">,
				workspaceId: "workspace" as app_convex_Id<"organizations_workspaces">,
				kind: "public",
				name: "general",
				topic: "Topic in details",
				layout: "messages",
				resolvableThreads: true,
				createdBy: "author" as app_convex_Id<"users">,
				createdAt: 1,
				archivedAt: null,
				archived: false,
			},
			canPost: true,
			canManage: true,
			postRefusal: null,
			file: null,
		},
		state: {
			activity: {
				_id: "activity" as app_convex_Id<"channels_activity">,
				_creationTime: 1,
				channelId: "channel" as app_convex_Id<"channels">,
				organizationId: "org" as app_convex_Id<"organizations">,
				workspaceId: "workspace" as app_convex_Id<"organizations_workspaces">,
				lastChannelSequence: 50,
				lastMainSequence: 50,
				lastMessageAt: 1,
				lastMainMessageAt: 1,
				memberCount: 1,
			},
			member: null,
			readSequence: 50,
			unread: false,
			mentionCount: 0,
			mainUnread: false,
			directCount: 0,
		},
	};
}

// Stand in for the Messages shell: a Thread tab host beside the conversation, which covers the
// conversation when narrow.
function Conversation(props: { width: number; narrow: boolean; initialSearch?: ChannelsSearch }) {
	const [search, setSearch] = useState<ChannelsSearch>(props.initialSearch ?? {});
	const [threadHost, setThreadHost] = useState<HTMLDivElement | null>(null);
	const panelOpener = useRef<HTMLElement | null>(null);
	const covered = props.narrow && !!search.thread;
	return (
		<ChannelsLayoutContext
			value={{
				sidebarVisible: true,
				drawerOpen: false,
				openSidebar: () => {},
				narrow: props.narrow,
				threadHost,
				openPanel: null,
				panelOpener,
				showThread: () => {},
			}}
		>
			<div style={{ display: "flex", width: props.width, height: 700 }}>
				<div style={{ display: covered ? "none" : "flex", flexDirection: "column", flex: 1, minWidth: 0 }}>
					<ChannelsConversation
						{...fixture()}
						search={search}
						onNavigate={(_id, search) => setSearch(search ?? {})}
						onDialog={() => {}}
					/>
				</div>
				<div
					ref={setThreadHost}
					style={{ display: search.thread ? "flex" : "none", flexDirection: "column", width: covered ? "100%" : 380 }}
				/>
			</div>
		</ChannelsLayoutContext>
	);
}

afterEach(() => {
	cleanup();
	mutation.mockClear();
	threadTitle = undefined;
});

describe("ChannelsConversation", () => {
	test("notification choices target the current channel and one-to-one DMs only offer mute", async () => {
		const { channel } = fixture().channel;
		const member = {
			_id: "member" as app_convex_Id<"channels_members">,
			userId: channel.createdBy,
			level: "member" as const,
			notify: "mentions" as const,
			muted: false,
			starred: false,
			hidden: false,
			visibilityRevision: 0,
		};
		const view = render(<ChannelsNotifications channel={channel} member={member} />);
		await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
		expect(screen.getByRole("menuitemradio", { checked: true }).textContent).toContain("Just mentions");
		await userEvent.click(screen.getByRole("menuitemradio", { checked: false }));
		expect(mutation).toHaveBeenCalledWith(app_convex_api.channels.set_channel_notify, {
			membershipId: "membership",
			channelId: channel._id,
			notify: "all",
		});
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("menuitemradio", { checked: true })).toBeNull());
		const direct = {
			...channel,
			kind: "direct" as const,
			directKey: "a:b",
			participantUserIds: [channel.createdBy, "b" as app_convex_Id<"users">],
		};
		view.rerender(<ChannelsNotifications channel={direct} member={{ ...member, notify: "all" }} />);
		await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
		expect(screen.queryByRole("menuitemradio")).toBeNull();
		await userEvent.click(screen.getByRole("menuitem", { name: "Mute and hide" }));
		expect(mutation).toHaveBeenCalledWith(app_convex_api.channels.set_channel_muted, {
			membershipId: "membership",
			channelId: channel._id,
			muted: true,
		});
	});

	test("message actions stay beside the row and opening More does not add height", async () => {
		await page.viewport(390, 844);
		const view = render(<Conversation width={340} narrow={true} />);
		await screen.findByRole("textbox", { name: "Message" });
		const row = view.container.querySelector<HTMLElement>("article")!;
		const actions = row.querySelector<HTMLElement>(".ChannelsMessage-actions")!;
		expect(
			actions.getBoundingClientRect().top - row.getBoundingClientRect().top,
			"message actions must share the top row on touch too",
		).toBeLessThanOrEqual(8);
		const height = row.getBoundingClientRect().height;
		await userEvent.click(screen.getAllByRole("button", { name: "More message actions" })[0]!);
		await screen.findByRole("menuitem", { name: "Quote reply" });
		expect(row.getBoundingClientRect().height).toBe(height);
		await userEvent.keyboard("{Escape}");
	});

	test("cancelling an edit restores an empty draft with Send disabled", async () => {
		await page.viewport(1000, 900);
		app_local_storage_set_value("app_state::channels_drafts::scope::membership", {});
		render(<Conversation width={900} narrow={false} />);
		const editor = await screen.findByRole("textbox", { name: "Message" });
		expect(editor.textContent).toBe("");
		await userEvent.click(screen.getAllByRole("article")[0]!);
		await userEvent.keyboard("e");
		const edit = await screen.findByRole("textbox", { name: "Edit message" });
		await waitFor(() => expect(edit.textContent).toContain("Saved message 1"));
		await waitFor(() =>
			expect(screen.getByRole("button", { name: "Save edit (Enter)" }).hasAttribute("disabled")).toBe(false),
		);
		await userEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
		const draft = await screen.findByRole("textbox", { name: "Message" });
		expect(draft.textContent).toBe("");
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: "Send (Enter)" }).hasAttribute("disabled"),
				"an empty draft must disable Send after cancelling an edit",
			).toBe(true),
		);
	});

	test("More keeps the reaction picker open and quote reply moves focus into the editor", async () => {
		await page.viewport(1000, 900);
		const view = render(<Conversation width={900} narrow={false} />);
		const editor = await screen.findByRole("textbox", { name: "Message" });
		await userEvent.click(screen.getAllByRole("button", { name: "More message actions" })[0]!);
		await userEvent.click(screen.getByRole("menuitem", { name: "Add reaction" }));
		await waitFor(() => {
			const picker = view.container.querySelector<HTMLElement>('[aria-label="Choose a reaction"]')!;
			expect(picker.parentElement?.matches(":popover-open")).toBe(true);
			expect(picker.getBoundingClientRect().width).toBeGreaterThan(0);
		});
		await userEvent.keyboard("{Escape}");
		await userEvent.click(screen.getAllByRole("button", { name: "More message actions" })[0]!);
		await userEvent.click(screen.getByRole("menuitem", { name: "Quote reply" }));
		await screen.findByRole("button", { name: "Cancel reply" });
		await waitFor(() => expect(editor.contains(document.activeElement)).toBe(true));
	});

	test("opening a thread keeps the channel draft and scroll, with one thread scroll area", async () => {
		await page.viewport(1600, 900);
		app_local_storage_set_value("app_state::channels_drafts::scope::membership", {});
		const view = render(<Conversation width={1200} narrow={false} />);
		const editor = await screen.findByRole("textbox", { name: "Message" });
		await userEvent.fill(editor, "Keep this draft");
		const list = screen.getByRole("log", { name: "Messages in #general" });
		list.scrollTop = 140;
		const anchor = Array.from(list.querySelectorAll<HTMLElement>("article")).find(
			(row) => row.getBoundingClientRect().bottom > list.getBoundingClientRect().top,
		)!;
		const savedOffset = anchor.getBoundingClientRect().top - list.getBoundingClientRect().top;
		const threadAction = list.querySelectorAll<HTMLElement>("article")[5]!;
		threadAction.focus({ preventScroll: true });
		await userEvent.keyboard("t");
		await screen.findByRole("textbox", { name: "Thread reply" });
		expect(screen.getByRole("textbox", { name: "Message" })).toBe(editor);
		expect(editor.textContent).toBe("Keep this draft");
		expect(
			anchor.getBoundingClientRect().top - list.getBoundingClientRect().top,
			"opening a thread must keep the visible message in place",
		).toBe(savedOffset);
		const thread = view.container.querySelector<HTMLElement>('[data-pane="thread"]')!;
		expect(thread.closest("section"), "the thread must render in the panel host, not in the conversation").toBeNull();
		const root = thread.querySelector<HTMLElement>("[data-thread-root]")!;
		expect(screen.getByRole("log", { name: "Thread replies" }).contains(root)).toBe(true);
		expect(getComputedStyle(root).overflowY, "the root must share the reply scroll").toBe("visible");
		view.rerender(<Conversation width={500} narrow={true} />);
		await waitFor(() => expect(thread.getBoundingClientRect().width).toBe(500));
		expect(view.container.contains(editor), "a narrow thread must keep the channel draft mounted").toBe(true);
		await userEvent.click(screen.getByRole("button", { name: "Back to channel" }));
		await waitFor(() => expect(editor.getBoundingClientRect().width).toBeGreaterThan(400));
		await waitFor(() => expect(document.activeElement, "Back must return focus to its opener").toBe(threadAction));
		expect(editor.textContent).toBe("Keep this draft");
		expect(
			Math.abs(anchor.getBoundingClientRect().top - list.getBoundingClientRect().top - savedOffset),
			"Back must restore the channel's visible message after narrow reflow",
		).toBeLessThan(2);
	});

	test("closing a thread that a link opened focuses its root message", async () => {
		await page.viewport(1600, 900);
		render(<Conversation width={1200} narrow={false} initialSearch={{ thread: "message-1" }} />);
		await screen.findByRole("textbox", { name: "Thread reply" });
		await userEvent.click(screen.getByRole("button", { name: "Close thread" }));
		const root = screen
			.getByRole("log", { name: "Messages in #general" })
			.querySelector<HTMLElement>('article[data-message-id="message-1"]');
		await waitFor(() => expect(document.activeElement, "with no opener, Back must focus the root message").toBe(root));
	});

	test("an open thread with an empty saved title still sends valid screen info", async () => {
		threadTitle = "";
		await page.viewport(1600, 900);
		render(<Conversation width={1200} narrow={false} />);
		const list = await screen.findByRole("log", { name: "Messages in #general" });
		list.querySelectorAll<HTMLElement>("article")[0]!.focus({ preventScroll: true });
		await userEvent.keyboard("t");
		await screen.findByRole("textbox", { name: "Thread reply" });
		await waitFor(() => expect(ai_chat_ui_context_get_shown()?.channel?.threadRootId).toBeTruthy());
		const parts = [{ type: "data-ui-context", data: ai_chat_ui_context_get_shown() }];
		expect(
			ai_chat_ui_context_validate_parts(parts)._nay,
			"the server refuses the whole message when its screen info is invalid",
		).toBeUndefined();
	});
});

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ComponentProps } from "react";
import type { app_convex_Id } from "@/lib/app-convex-client.ts";
import { ChannelsPosts } from "./channels-posts.tsx";

const { mutation, listPosts } = vi.hoisted(() => ({
	listPosts: vi.fn(() => ({ page: [], isDone: true, continueCursor: "" })),
	mutation: vi.fn(async (_query: unknown, _args: unknown) => ({ _yay: null })),
}));
vi.mock("@/lib/app-convex-client.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/app-convex-client.ts")>()),
	app_convex: { mutation },
}));
vi.mock("convex/react", async (importOriginal) => ({
	...(await importOriginal<typeof import("convex/react")>()),
	useQuery: listPosts,
	useConvexConnectionState: () => ({ isWebSocketConnected: true }),
}));
vi.mock("@/lib/app-tenant-context.tsx", () => ({
	AppTenantProvider: { useContext: () => ({ membershipId: "membership" }) },
}));

const observers: PostsObserver[] = [];
class PostsObserver implements IntersectionObserver {
	root = null;
	rootMargin = "0px";
	scrollMargin = "0px";
	thresholds = [0];
	observe = vi.fn();
	unobserve = vi.fn();
	disconnect = vi.fn();
	takeRecords = () => [];
	constructor(readonly callback: IntersectionObserverCallback) {
		observers.push(this);
	}
	emit(isIntersecting: boolean) {
		this.callback([{ isIntersecting } as IntersectionObserverEntry], this);
	}
}

function fixture(): ComponentProps<typeof ChannelsPosts> {
	return {
		channelId: "channel" as app_convex_Id<"channels">,
		canPost: false,
		onThread: vi.fn(),
		state: {
			activity: {
				_id: "activity" as app_convex_Id<"channels_activity">,
				_creationTime: 1,
				channelId: "channel" as app_convex_Id<"channels">,
				organizationId: "organization" as app_convex_Id<"organizations">,
				workspaceId: "workspace" as app_convex_Id<"organizations_workspaces">,
				lastChannelSequence: 4,
				lastMainSequence: 0,
				lastMessageAt: 1,
				lastMainMessageAt: 1,
				memberCount: 1,
			},
			member: null,
			readSequence: 2,
			unread: false,
			mentionCount: 0,
			mainUnread: false,
			directCount: 0,
		},
	};
}

beforeEach(() => {
	observers.length = 0;
	mutation.mockClear();
	vi.stubGlobal("IntersectionObserver", PostsObserver);
	vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("ChannelsPosts", () => {
	test("before the first comment there is only one action", () => {
		const view = render(<ChannelsPosts {...fixture()} channelId={null} canPost />);
		expect(view.getAllByRole("button")).toHaveLength(1);
		expect(view.getByRole("button", { name: /new comment/i })).toBeTruthy();
		expect(view.getByText("No comments yet")).toBeTruthy();
	});

	test("Show resolved switches between open and all comments", () => {
		const view = render(<ChannelsPosts {...fixture()} canPost />);
		expect(view.getByRole("button", { name: "Comment" })).toBeTruthy();
		expect(view.queryByRole("switch")).toBeNull();
		fireEvent.click(view.getByRole("button", { name: "Comment filters" }));
		const toggle = view.getByRole("switch", { name: "Show resolved", checked: false });
		expect(view.getByText("No open comments")).toBeTruthy();
		fireEvent.click(toggle);
		expect(listPosts).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ filter: "all" }));
		expect(view.getByText("No comments yet")).toBeTruthy();
		fireEvent.click(toggle);
		expect(listPosts).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ filter: "open" }));
	});

	test("open passage comments stay visible when showing resolved comments", () => {
		const view = render(<ChannelsPosts {...fixture()} anchoredComments={{ canAdd: true, content: "Passage" }} />);
		expect(view.queryByText("No open comments")).toBeNull();
		expect(view.getByText("Passage")).toBeTruthy();
		fireEvent.click(view.getByRole("button", { name: "Comment filters" }));
		fireEvent.click(view.getByRole("switch", { name: "Show resolved" }));
		expect(view.getByText("Passage")).toBeTruthy();
		expect(view.queryByText("No comments yet")).toBeNull();
	});

	test("a closed comments list marks nothing read", async () => {
		render(<ChannelsPosts {...fixture()} />);
		await act(async () => observers[0]!.emit(false));
		expect(mutation, "a hidden Comments tab must not mark posts read").not.toHaveBeenCalled();
	});
	test("a visit captures its head once and a later visit gets a new head", async () => {
		const props = fixture();
		const view = render(<ChannelsPosts {...props} />);
		await act(async () => observers[0]!.emit(true));
		expect(mutation.mock.calls[0]?.[1], "the visit must mark only its captured head").toEqual({
			membershipId: "membership",
			channelId: "channel",
			sequence: 4,
		});
		view.rerender(
			<ChannelsPosts
				{...props}
				state={{ ...props.state!, activity: { ...props.state!.activity, lastChannelSequence: 5 }, readSequence: 4 }}
			/>,
		);
		expect(mutation, "new activity during a visit must stay unread").toHaveBeenCalledTimes(1);
		await act(async () => observers[0]!.emit(false));
		await act(async () => observers[0]!.emit(true));
		expect(mutation.mock.calls[1]?.[1]).toEqual({ membershipId: "membership", channelId: "channel", sequence: 5 });
	});
});

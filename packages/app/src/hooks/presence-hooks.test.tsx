import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { usePresence } from "@/hooks/presence-hooks.ts";

const hookMocks = vi.hoisted(() => ({
	mutation: vi.fn(() => Promise.resolve({ roomToken: "room", sessionToken: "session" })),
}));

vi.mock("convex/react", async (importOriginal) => ({
	...(await importOriginal<typeof import("convex/react")>()),
	useConvex: () => ({ url: "https://test.convex.cloud" }),
	useMutation: () => hookMocks.mutation,
}));

function set_hidden(hidden: boolean) {
	vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
	document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
	hookMocks.mutation.mockClear();
});

describe("usePresence", () => {
	test("sends one heartbeat from a tab that loads hidden, and goes on when the user shows it", async () => {
		set_hidden(true);
		renderHook(() =>
			usePresence({ roomId: "room", userId: "user", interval: 10_000, disconnectOnDocumentHidden: false }),
		);

		// The first heartbeat gives the page its room token.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(hookMocks.mutation).toHaveBeenCalledTimes(1);

		set_hidden(false);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(hookMocks.mutation).toHaveBeenCalledTimes(5);
	});
});

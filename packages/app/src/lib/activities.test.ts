import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useFileNodeActivities } from "./activities.ts";
import type { app_convex_Id } from "./app-convex-client.ts";

const watchQuery = vi.hoisted(() => vi.fn());
vi.mock("@/lib/app-convex-client.ts", () => ({
	app_convex: { watchQuery },
	app_convex_api: { activities_feed: { list_page: "activities_feed.list_page" } },
}));

afterEach(cleanup);

test("a badge combines the open space and My jobs once and ignores unavailable items", () => {
	const nodeId = "report" as app_convex_Id<"files_nodes">;
	const membershipId = "member" as app_convex_Id<"organizations_workspaces_users">;
	const job = { _id: "upload", targets: [{ id: nodeId, kind: "file_node" }], updatedAt: 1 };
	const shared = { ...job, _id: "shared", updatedAt: 2 };
	const mine = { ...job, _id: "mine", updatedAt: 3 };
	watchQuery.mockImplementation((_query, { section, spaceId }) => ({
		onUpdate: () => () => {},
		localQueryResult: () => ({
			page: section === "history" ? [] : spaceId === null ? [shared, job] : [mine, job, { _id: "lost" }],
		}),
	}));
	const { result } = renderHook(() => useFileNodeActivities({ membershipId, nodeId, spaceId: null }));
	expect(result.current.map((row) => row._id)).toEqual(["mine", "shared", "upload"]);
});

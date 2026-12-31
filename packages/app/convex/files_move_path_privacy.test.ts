import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { measure_move } from "./files_move_scale.setup.test.ts";
import { add_member, create_folder_fixture, mock_transfer_storage } from "./files_transfer.setup.test.ts";
import { test_create_space, test_move_nodes, test_seed_folder_chain } from "./setup.test.ts";

beforeEach(mock_transfer_storage);

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("move path privacy", () => {
	test("checks space access before a deep path refusal within the transaction limits", async () => {
		const destination = `/${"d".repeat(18)}`;
		const fixture = await create_folder_fixture(["/s", "/s/r"]);
		const { t, db, folders } = fixture;
		const member = await add_member(fixture);
		const space = await test_create_space(t, db, destination.slice(1));
		const leaf = await test_seed_folder_chain(t, {
			scope: db,
			createdBy: db.userId,
			parentId: folders.get("/s/r")!,
			parentPath: "/s/r",
			startDepth: 3,
			depth: 503,
			restrictedScopeNodeId: null,
		});
		expect(leaf.path.length).toBe(1006);
		expect(`${destination}${leaf.path}`.length).toBe(1025);
		expect(`${destination}${leaf.path.slice(0, -2)}`.length).toBe(1023);

		const move = () =>
			test_move_nodes(t, member.asUser, {
				membershipId: member.membershipId,
				itemIds: [folders.get("/s")!],
				targetParentId: space.nodeId,
			});
		expect((await move())._nay?.message).toBe("Destination changed");
		await space.set(member.userId, "write");
		const peaks = measure_move();
		const result = await move();
		expect(result._nay?.name).toBe("path_too_long");
		expect(result._nay?.message).toContain("…/a would have a path of 1,025 characters");
		const leafId = leaf.id;
		if (leafId === "root") throw new Error("Expected a saved folder chain");
		expect((await t.run((ctx) => ctx.db.get("files_nodes", leafId)))?.path).toBe(leaf.path);
		const headers = peaks.get("cohort/headers")!;
		expect(headers.calls).toBeGreaterThan(0);
	}, 120_000);
});

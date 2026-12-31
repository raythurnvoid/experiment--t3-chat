import { Workpool } from "@convex-dev/workpool";
import { R2 } from "@convex-dev/r2";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { FunctionReturnType } from "convex/server";
import { api } from "./_generated/api.js";
import { test_create_space, test_seed_folder_chain, test_convex, test_run_with_flush } from "./setup.test.ts";
import type { Doc, Id } from "./_generated/dataModel.js";
import { insert_tree_node, seed_tree_access_fixture, seed_folder_table } from "./files_nodes.setup.test.ts";

beforeEach(() => {
	vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("work_file_test_billing_event" as never);
	vi.spyOn(Workpool.prototype, "cancel").mockResolvedValue(undefined as never);
	vi.spyOn(R2.prototype, "generateUploadUrl").mockResolvedValue({
		key: "test-upload-key",
		url: "https://r2.test/upload",
	});
	vi.spyOn(R2.prototype, "syncMetadata").mockResolvedValue(undefined);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(null, { status: 200 })),
	);
});

afterEach(() => {
	vi.restoreAllMocks();
});

type Seeded = Awaited<ReturnType<typeof seed_folder_table>>;
type Member = Awaited<ReturnType<Seeded["add_member"]>>;
type TreePage = FunctionReturnType<typeof api.files_tree.list_tree_children>;

const BY_NAME = { field: "name", direction: "asc" } as const;

/** One page of the Files tree list of `/table` (or `parentId`) for a member. */
function read_tree(
	seeded: Seeded,
	member: Member,
	args: {
		kind: "file" | "folder";
		restricted: boolean;
		numItems?: number;
		cursor?: string | null;
		parentId?: Id<"files_nodes">;
	},
) {
	return member.as.query(api.files_tree.list_tree_children, {
		stream: "normal" as const,
		pageView: null,
		membershipId: member.membershipId,
		parentId: args.parentId ?? seeded.parentId,
		kind: args.kind,
		restricted: args.restricted,
		paginationOpts: { numItems: args.numItems ?? 50, cursor: args.cursor ?? null },
	});
}

/** Every page of one Files tree stream, in order. */
async function read_tree_pages(seeded: Seeded, member: Member, args: Parameters<typeof read_tree>[2]) {
	const pages: TreePage["page"][] = [];
	let cursor: string | null = null;
	for (let index = 0; index < 100; index++) {
		const result: TreePage = await read_tree(seeded, member, { ...args, cursor });
		pages.push(result.page);
		if (result.isDone) return pages;
		cursor = result.continueCursor;
	}
	throw new Error("Expected the stream to end");
}

/** The fields a locked row shows, read from the node. */
async function locked_row_of(seeded: Seeded, nodeId: Id<"files_nodes">) {
	const node = (await seeded.t.run((ctx) => ctx.db.get("files_nodes", nodeId))) as Doc<"files_nodes">;
	return {
		_id: node._id,
		_creationTime: node._creationTime,
		parentId: node.parentId,
		name: node.name,
		path: node.path,
		kind: node.kind,
		contentType: node.contentType,
		lowercaseExtension: node.lowercaseExtension,
		contentByteSize: node.contentByteSize,
		updatedAt: node.updatedAt,
		archiveOperationId: node.archiveOperationId,
		locked: true,
	};
}

describe("locked rows in folder lists", () => {
	test("a member sees a restricted child as a locked row with only name, type, size and dates", async () => {
		const seeded = await seed_folder_table({}, true);
		const [, secretId, sharedId] = await seeded.insert_children([
			{ name: "notes.md", kind: "file", updatedAt: 1, lowercaseExtension: "md", contentByteSize: 2 },
			{ name: "secret", kind: "folder", updatedAt: 2, contentByteSize: 8, restricted: true },
			{ name: "shared", kind: "folder", updatedAt: 3, restricted: true },
		]);
		const member = await seeded.add_member("clerk_locked_member", "member");
		expect(
			await seeded.asOwner.mutation(api.files_sharing.set_space_member, {
				membershipId: seeded.db.membershipId,
				nodeId: sharedId!,
				userId: member.userId,
				level: "read",
			}),
		).toEqual({ _yay: null });

		const open = await read_tree(seeded, member, { kind: "file", restricted: false });
		expect(open.page.map((row) => [row.name, row.locked])).toEqual([["notes.md", false]]);
		const rows = (await read_tree(seeded, member, { kind: "folder", restricted: true })).page;
		expect(rows.map((row) => row.name)).toContain("secret");
		expect(rows.map((row) => [row.name, row.locked])).toEqual([
			["secret", true],
			["shared", false],
		]);
		expect(rows[0]).toEqual(await locked_row_of(seeded, secretId!));
		// The folder table shows the same rows.
		expect(await seeded.read_table(BY_NAME, { member })).toEqual(["secret", "shared", "notes.md"]);
	});

	test("a locked row has no metadata, updatedBy or members", async () => {
		const seeded = await seed_folder_table({}, true);
		const [secretId] = await seeded.insert_children([
			{ name: "secret", kind: "folder", updatedAt: 2, restricted: true },
		]);
		await seeded.set_metadata([[secretId!, [{ key: "status", value: "Done" }]]]);
		const member = await seeded.add_member("clerk_locked_fields", "member");

		const [row] = (await read_tree(seeded, member, { kind: "folder", restricted: true })).page;
		expect(Object.keys(row!).sort()).toEqual(Object.keys(await locked_row_of(seeded, secretId!)).sort());
		expect(row).not.toHaveProperty("updatedBy");
		expect(row).not.toHaveProperty("createdBy");
		expect(row).not.toHaveProperty("canWrite");
	});

	// More locked rows than one page: a list that dropped them would give short pages.
	test("a page is full with 600 locked and 600 open children", { timeout: 120_000 }, async () => {
		const seeded = await seed_folder_table({}, true);
		await seeded.insert_children(
			Array.from({ length: 1200 }, (_, index) => ({
				name: `f-${String(index).padStart(4, "0")}.md`,
				// Only a folder can be restricted.
				kind: index % 2 === 0 ? ("folder" as const) : ("file" as const),
				updatedAt: index,
				restricted: index % 2 === 0,
			})),
		);
		const member = await seeded.add_member("clerk_locked_full_page", "member");

		const twin = await read_tree_pages(seeded, member, { kind: "folder", restricted: true, numItems: 150 });
		expect(twin.map((page) => page.length)).toEqual([150, 150, 150, 150]);
		expect(twin.flat().every((row) => row.locked)).toBe(true);
		const open = await read_tree_pages(seeded, member, { kind: "file", restricted: false, numItems: 150 });
		expect(open.flat()).toHaveLength(600);
		expect(open.flat().every((row) => !row.locked)).toBe(true);
	});

	test.each([
		{ field: "updated", direction: "desc" },
		{ field: "size", direction: "asc" },
		{ field: "created", direction: "asc" },
	] as const)("the $field sort mixes locked and open rows like the owner's table", async (sort) => {
		const seeded = await seed_folder_table({}, true);
		await seeded.insert_children(
			Array.from({ length: 12 }, (_, index) => ({
				name: `f-${String(index).padStart(2, "0")}`,
				// Only a folder can be restricted, so the folders mix open and locked rows.
				kind: "folder" as const,
				// 5 and 12 share no factor, so every file has its own time and size.
				updatedAt: (index * 5) % 12,
				contentByteSize: ((index * 7) % 12) * 10,
				restricted: index % 3 !== 0,
			})),
		);
		const member = await seeded.add_member("clerk_locked_sort", "member");

		const owner = await seeded.read_table(sort);
		expect(owner).toHaveLength(12);
		expect(await seeded.read_table(sort, { member, numItems: 3 })).toEqual(owner);
	});

	test("a guest lists a folder shared with them", async () => {
		const seeded = await seed_folder_table();
		const notesId = await seeded.insert_child({ name: "notes.md", kind: "file", updatedAt: 1 });
		const guest = await seeded.add_member("clerk_locked_guest", null);
		await seeded.t.run(async (ctx) => {
			const tableId = seeded.parentId;
			await ctx.db.patch("files_nodes", tableId, {
				restrictedScopeNodeId: tableId,
				isRestrictedScopeRoot: true,
			});
			await ctx.db.patch("files_nodes", notesId!, { restrictedScopeNodeId: tableId });
		});
		expect(
			await seeded.asOwner.mutation(api.files_sharing.set_space_member, {
				membershipId: seeded.db.membershipId,
				nodeId: seeded.parentId,
				userId: guest.userId,
				level: "read",
			}),
		).toEqual({ _yay: null });

		const open = await read_tree(seeded, guest, { kind: "file", restricted: false });
		expect(open.page.map((row) => [row._id, row.locked])).toEqual([[notesId, false]]);
		const twin = await read_tree(seeded, guest, { kind: "folder", restricted: true });
		expect(twin.page).toEqual([]);
		// The root list stays refused: the guest reads no open node.
		expect(
			await guest.as.query(api.files_tree.list_tree_children, {
				stream: "normal" as const,
				membershipId: guest.membershipId,
				parentId: "root",
				kind: "folder",
				restricted: true,
				paginationOpts: { numItems: 10, cursor: null },
			}),
		).toEqual({ page: [], isDone: true, continueCursor: "", directoryView: null, refused: true });
	});

	test.each([{ grant: "none" }, { grant: "user" }] as const)(
		"the restricted page guard fits the measured reads of the worst row (grant $grant)",
		async ({ grant }) => {
			const t = test_convex();
			const f = await seed_tree_access_fixture(t);
			await test_run_with_flush(t, async (ctx) => {
				for (let index = 0; index < 6; index++) {
					const nodeId = await insert_tree_node({
						ctx,
						owner: f.owner,
						parentId: "root",
						path: `/a-${index}`,
						kind: "folder",
						scope: "self",
					});
					if (grant === "user")
						await ctx.db.insert("files_space_members", {
							organizationId: f.owner.organizationId,
							workspaceId: f.owner.workspaceId,
							spaceId: nodeId,
							principal: { kind: "user", id: f.admin.userId, lifetime: 2 },
							level: "read",
						});
				}
			});
			const read_cost = (numItems: number) =>
				f.asAdmin.run(async (ctx) => {
					const before = await ctx.meta.getTransactionMetrics();
					const result = await ctx.runQuery(api.files_tree.list_tree_children, {
						stream: "normal" as const,
						membershipId: f.admin.membershipId,
						parentId: "root",
						kind: "folder",
						restricted: true,
						paginationOpts: { numItems, cursor: null },
					});
					const after = await ctx.meta.getTransactionMetrics();
					return { result, ranges: after.databaseQueries.used - before.databaseQueries.used };
				});

			// The page cost minus the cost of a one-row page is what the other rows read.
			const one = await read_cost(1);
			const six = await read_cost(6);
			expect(six.result.page.map((row) => row.locked)).toEqual(Array(6).fill(grant === "none"));
			const perRow = (six.ranges - one.ranges) / 5;
			expect(perRow).toBeGreaterThan(0);
			expect(187).toBeLessThanOrEqual(Math.floor(3000 / perRow));
		},
	);

	test("a folder list 64 levels into a space stays under the limits", async () => {
		const seeded = await seed_folder_table();
		const { t, db } = seeded;
		const member = await seeded.add_member("clerk_locked_deep", "member");
		const space = await test_create_space(t, db, "deep");
		await space.set(member.userId, "read");
		const parent = await test_seed_folder_chain(t, {
			scope: db,
			createdBy: db.userId,
			parentId: space.nodeId,
			parentPath: "/deep",
			startDepth: 2,
			depth: 64,
			restrictedScopeNodeId: space.nodeId,
		});
		const ids = await t.run(async (ctx) => {
			const ids = [];
			for (let index = 0; index < 5; index++) {
				ids.push(
					await insert_tree_node({
						ctx,
						owner: db,
						parentId: parent.id,
						path: `${parent.path}/f-${index}.md`,
						kind: "file",
						scope: space.nodeId,
					}),
				);
			}
			return ids;
		});
		for (const restricted of [false, true]) {
			await member.as.run(async (ctx) => {
				const result = await ctx.runQuery(api.files_tree.list_tree_children, {
					stream: "normal",
					membershipId: member.membershipId,
					parentId: parent.id,
					kind: "file",
					restricted,
					paginationOpts: { numItems: 50, cursor: null },
				});
				expect(result.page.map((row) => [row._id, row.locked])).toEqual(restricted ? [] : ids.map((id) => [id, false]));
				expect((await ctx.meta.getTransactionMetrics()).databaseQueries.used).toBeLessThan(3_000);
			});
		}
	});
});

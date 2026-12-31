import { files_subtree_ops_db_find_repair } from "./files_subtree_ops_db.ts";
import { Workpool } from "@convex-dev/workpool";
import type { FunctionReturnType } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { test_move_nodes, test_run_with_flush } from "./setup.test.ts";
import { insert_tree_node, seed_folder_table } from "./files_nodes.setup.test.ts";
import {
	add_member,
	archive,
	fixture,
	folder,
	read_node,
	run_to_end,
	seed_tree,
	type Fixture,
} from "./files_archive_runs.setup.test.ts";
import * as trashEntries from "../server/files-trash-entries.ts";
import { files_trash_entries_db_insert } from "../server/files-trash-entries.ts";
import { files_archive_operation_id_new } from "../shared/files.ts";

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("work_file_test_billing_event" as never);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/**
 * Give Trash entries to seeded items, like the step that moves an item to Trash on its own does.
 */
async function insert_entries(ctx: MutationCtx, nodeIds: Array<Id<"files_nodes">>) {
	for (const nodeId of nodeIds) {
		const node = (await ctx.db.get("files_nodes", nodeId))!;
		await files_trash_entries_db_insert(ctx, node);
	}
}

async function seed_archive() {
	const f = await seed_folder_table();
	const owner = { organizationId: f.db.organizationId, workspaceId: f.db.workspaceId, userId: f.db.userId };
	const opNew = files_archive_operation_id_new(3000);
	const opOld = files_archive_operation_id_new(2000);
	const opOldest = files_archive_operation_id_new(1000);

	const ids = await test_run_with_flush(f.t, async (ctx) => {
		const insert = (args: Omit<Parameters<typeof insert_tree_node>[0], "ctx" | "owner">) =>
			insert_tree_node({ ctx, owner, ...args });
		// An active folder at the same path as an archived one. Only its archived file lists.
		const active = await insert({ parentId: "root", path: "/big", kind: "folder" });
		const inActive = await insert({ parentId: active, path: "/big/inner.md", kind: "file", archiveOperationId: opOld });
		const big = await insert({ parentId: "root", path: "/big", kind: "folder", archiveOperationId: opNew });
		// More items than a page, archived with their folder.
		for (let index = 0; index < 60; index++) {
			await insert({ parentId: big, path: `/big/f${index}.md`, kind: "file", archiveOperationId: opNew });
		}
		const locked = await insert({
			parentId: "root",
			path: "/locked",
			kind: "folder",
			scope: "self",
			archiveOperationId: opNew,
		});
		const old = await insert({ parentId: "root", path: "/old.md", kind: "file", archiveOperationId: opOld });
		const oldest = await insert({ parentId: "root", path: "/oldest.md", kind: "file", archiveOperationId: opOldest });
		await insert_entries(ctx, [big, locked, inActive, old, oldest]);
		return { active, big, locked, inActive, old, oldest };
	});

	const read = (
		as: typeof f.asOwner,
		membershipId: Id<"organizations_workspaces_users">,
		folderId: Id<"files_nodes"> | null,
		paginationOpts: { numItems: number; cursor: string | null; endCursor?: string },
	) => as.query(api.files_tree.list_trash_entries, { membershipId, folderId, paginationOpts });

	return { ...f, owner, ids, read };
}

async function create_space(f: Fixture) {
	const created = await f.asOwner.mutation(api.files_nodes.create_folder_node, {
		membershipId: f.db.membershipId,
		parentId: "root",
		path: "Launch",
		privateSpace: true,
	});
	if (created._nay) throw new Error(created._nay.message);
	return created._yay.nodeId;
}

describe("list_trash_entries", () => {
	test("lists each entry once, newest operation first, without reading archived children", async () => {
		const f = await seed_archive();

		const pages = [];
		let cursor: string | null = null;
		for (let index = 0; index < 10; index++) {
			const result: Awaited<ReturnType<typeof f.read>> = await f.read(f.asOwner, f.db.membershipId, null, {
				numItems: 2,
				cursor,
			});
			pages.push(result.page.map((row) => row._id));
			if (result.isDone) break;
			cursor = result.continueCursor;
		}
		expect(pages, "newest operation first, then by path").toEqual([
			[f.ids.big, f.ids.locked],
			[f.ids.old, f.ids.oldest],
		]);

		const ranges = await f.asOwner.run(async (ctx) => {
			const before = await ctx.meta.getTransactionMetrics();
			await ctx.runQuery(api.files_tree.list_trash_entries, {
				membershipId: f.db.membershipId,
				folderId: null,
				paginationOpts: { numItems: 2, cursor: null },
			});
			return (await ctx.meta.getTransactionMetrics()).databaseQueries.used - before.databaseQueries.used;
		});
		expect(ranges, "the 60 archived items inside /big cost no read each").toBeLessThan(40);

		expect(await f.read(f.asOwner, f.db.membershipId, f.ids.locked, { numItems: 10, cursor: null })).toMatchObject({
			status: "folder_in_trash",
			page: [],
		});
	});

	test("keeps a deleted child with the moved folder when another folder takes its path", async () => {
		const f = await fixture();
		const a = await folder(f, "/A");
		const createMay = () =>
			test_run_with_flush(f.t, (ctx) =>
				insert_tree_node({ ctx, owner: f.db, kind: "folder", parentId: a, path: "/A/May" }),
			);
		const may = await createMay();
		const x = await test_run_with_flush(f.t, (ctx) =>
			insert_tree_node({ ctx, owner: f.db, kind: "folder", parentId: may, path: "/A/May/x" }),
		);
		const b = await folder(f, "/B");
		expect(await archive(f, [x])).toEqual({ _yay: null });
		const membershipId = f.db.membershipId;
		expect(await test_move_nodes(f.t, f.asOwner, { membershipId, itemIds: [may], targetParentId: b })).toEqual({
			_yay: null,
		});
		const other = await createMay();
		const paginationOpts = { numItems: 50, cursor: null };
		const list = (folderId: Id<"files_nodes">) =>
			f.asOwner.query(api.files_tree.list_trash_entries, { membershipId, folderId, paginationOpts });
		expect((await list(other)).page, "the new May's Trash is empty").toEqual([]);
		const moved = await list(may);
		expect(moved.folder).toEqual({ name: "may", path: "/B/may", up: b });
		expect(moved.page.map((row) => row._id)).toEqual([x]);
		expect(moved.page[0]).not.toHaveProperty("path");
		const all = await f.asOwner.query(api.files_tree.list_all_trash_entries, { membershipId, paginationOpts });
		expect(all.page).toMatchObject([{ _id: x, archivedPath: "/A/May/x" }]);
		const member = await add_member(f);
		const denied = await member.asUser.query(api.files_tree.list_all_trash_entries, {
			membershipId: member.membershipId,
			paginationOpts,
		});
		expect(denied.page, "member gets nothing").toEqual([]);
		expect(await f.asOwner.mutation(api.files_nodes.unarchive_nodes, { membershipId, nodeIds: [x] })).toEqual({
			_yay: null,
		});
		expect(await read_node(f, x)).toMatchObject({ parentId: may, path: "/B/may/x", archiveOperationId: null });
		expect((await list(other)).page).toEqual([]);
	});

	test("reads 50 entries for 50 rows with or without unrelated deletes and live siblings", async () => {
		const f = await fixture();
		const folderId = await folder(f, "/wanted");
		const other = await folder(f, "/other");
		const insert = async (count: number, noise: boolean) => {
			for (let start = 0; start < count; start += 50) {
				await test_run_with_flush(f.t, async (ctx) => {
					const ids = [];
					for (let i = start; i < Math.min(start + 50, count); i++) {
						const base = { ctx, owner: f.db, kind: "file" as const };
						if (noise) await insert_tree_node({ ...base, parentId: folderId, path: `/wanted/live${i}` });
						ids.push(
							await insert_tree_node({
								...base,
								parentId: noise ? other : folderId,
								path: `${noise ? "/other" : "/wanted"}/f${i}`,
								archiveOperationId: files_archive_operation_id_new((noise ? 2000 : 1000) + i),
							}),
						);
					}
					await insert_entries(ctx, ids);
				});
			}
		};
		let entriesRead = 0;
		const range = trashEntries.files_trash_entries_db_range;
		vi.spyOn(trashEntries, "files_trash_entries_db_range").mockImplementation((ctx, scope, parentId) => {
			const query = range(ctx, scope, parentId);
			const paginate = query.paginate.bind(query);
			vi.spyOn(query, "paginate").mockImplementation(async (opts) => {
				const before = await ctx.meta.getTransactionMetrics();
				const result = await paginate(opts);
				entriesRead += (await ctx.meta.getTransactionMetrics()).documentsRead.used - before.documentsRead.used;
				return result;
			});
			return query;
		});
		const measure = async () => {
			entriesRead = 0;
			const { names, total } = await f.asOwner.run(async (ctx) => {
				const before = await ctx.meta.getTransactionMetrics();
				const result = await ctx.runQuery(api.files_tree.list_trash_entries, {
					membershipId: f.db.membershipId,
					folderId,
					paginationOpts: { cursor: null, numItems: 50 },
				});
				return {
					names: result.page.map((row) => row.name),
					total: (await ctx.meta.getTransactionMetrics()).documentsRead.used - before.documentsRead.used,
				};
			});
			expect(names).toEqual(Array.from({ length: 50 }, (_, i) => `f${119 - i}`));
			expect(entriesRead).toBe(50);
			expect(total).toBeGreaterThanOrEqual(100);
			expect(total).toBeLessThan(120);
			return total;
		};
		await insert(120, false);
		const baseline = await measure();
		await insert(300, true);
		expect(await measure()).toBe(baseline);
	});

	test("pages equal paths in the owner list", async () => {
		const f = await seed_archive();
		const nested = await folder(f, "/big/nested");
		expect(await archive(f, [nested])).toEqual({ _yay: null });
		const files = [];
		for (let index = 0; index < 3; index++) {
			vi.advanceTimersByTime(1);
			const id = await folder(f, "/same");
			expect(await archive(f, [id])).toEqual({ _yay: null });
			files.unshift(id);
		}
		const listed: Array<Id<"files_nodes">> = [];
		let cursor: string | null = null;
		for (let index = 0; index < 12; index++) {
			const page: FunctionReturnType<typeof api.files_tree.list_all_trash_entries> = await f.asOwner.query(
				api.files_tree.list_all_trash_entries,
				{
					membershipId: f.db.membershipId,
					paginationOpts: { numItems: 1, cursor },
				},
			);
			listed.push(...page.page.map((row) => row._id));
			if (page.isDone) break;
			cursor = page.continueCursor;
		}
		expect(listed, "overlapping paths and equal paths keep every distinct entry").toEqual([
			...files,
			nested,
			f.ids.big,
			f.ids.locked,
			f.ids.inActive,
			f.ids.old,
			f.ids.oldest,
		]);
	});

	test("Restore Skip keeps both equal-path folders as entries and hides their same-delete children", async () => {
		const f = await seed_archive();
		const other = f.ids.active;
		const deleted = await archive(f, [other]);
		if (deleted._yay) await run_to_end(f, deleted._yay);
		await folder(f, "/big");
		vi.advanceTimersByTime(1);
		const started = await f.asOwner.mutation(api.files_nodes.unarchive_nodes, {
			membershipId: f.db.membershipId,
			nodeIds: [f.ids.big],
		});
		expect(started._nay).toBeUndefined();
		const job = started._yay!;
		expect((await run_to_end(f, job)).activity.status).toBe("awaiting_input");
		const run = (await f.t.run((ctx) => ctx.db.get("files_archive_runs", job.runId)))!;
		expect(
			await f.asOwner.mutation(api.files_archive_runs.resolve_conflicts, {
				membershipId: f.db.membershipId,
				runId: job.runId,
				revision: run.revision,
				choice: "skip",
				applyToRemaining: { file: "skip", folder: "skip" },
			}),
		).toEqual({ _yay: null });
		expect((await run_to_end(f, job)).activity.status).toBe("succeeded");
		const skipId = (await read_node(f, f.ids.big)).archiveOperationId;
		expect(skipId).not.toBe((await read_node(f, other)).archiveOperationId);
		const children = await f.t.run(async (ctx) =>
			(await ctx.db.query("files_nodes").collect()).filter((node) => node.parentId === f.ids.big),
		);
		expect(children.every((node) => node.archiveOperationId === skipId)).toBe(true);
		const entry = await f.t.run((ctx) =>
			ctx.db
				.query("files_trash_entries")
				.withIndex("by_node", (q) => q.eq("nodeId", f.ids.big))
				.unique(),
		);
		expect(entry?.archiveOperationId, "the overlay flush updates the entry after Skip").toBe(skipId);
		const page = await f.read(f.asOwner, f.db.membershipId, null, { numItems: 50, cursor: null });
		expect(
			page.page.slice(0, 2).map((row) => row._id),
			"Skip leaves both equal-path folders reachable",
		).toEqual([f.ids.big, other]);
		expect(
			page.page.filter((row) => !row.locked && row.parentId === f.ids.big),
			"children of the same delete stay inside their folder",
		).toEqual([]);
	});

	test("a guest pages only their space and loses both lists when removed", async () => {
		const f = await seed_archive();
		const guest = await f.add_member("clerk_trash_guest", null);
		const membershipId = guest.membershipId;
		const spaceId = await create_space(f);
		const setLevel = async (level: "read" | "manage" | null) =>
			expect(
				await f.asOwner.mutation(api.files_sharing.set_space_member, {
					membershipId: f.db.membershipId,
					nodeId: spaceId,
					userId: guest.userId,
					level,
				}),
			).toEqual({ _yay: null });
		await setLevel("read");
		const [a, b] = await test_run_with_flush(f.t, async (ctx) => {
			const insert = (name: string) =>
				insert_tree_node({
					ctx,
					owner: f.db,
					parentId: spaceId,
					path: `/Launch/${name}`,
					kind: "file",
					scope: spaceId,
				});
			return [await insert("a"), await insert("b")] as const;
		});
		expect(await archive(f, [a, b])).toEqual({ _yay: null });
		const paginationOpts = { numItems: 10, cursor: null };
		const page = (cursor: string | null) =>
			guest.as.query(api.files_tree.list_all_trash_entries, {
				membershipId,
				spaceId,
				paginationOpts: { cursor, numItems: 1 },
			});
		const first = await page(null);
		expect(first).toMatchObject({
			spaceName: "Launch",
			canManage: false,
			page: [{ _id: a, archivedPath: "/Launch/a", writeBlockedReason: "permission" }],
		});
		expect((await page(first.continueCursor)).page.map((row) => row._id)).toEqual([b]);
		expect(await f.read(guest.as, membershipId, spaceId, paginationOpts)).toMatchObject({
			status: "ok",
			folder: { up: null },
			page: [{ _id: a }, { _id: b }],
		});
		for (const other of [null, f.ids.locked, a, undefined]) {
			expect(
				await guest.as.query(api.files_tree.list_all_trash_entries, { membershipId, spaceId: other, paginationOpts }),
			).toMatchObject({ refused: true, page: [], spaceName: null });
		}
		expect(
			(await guest.as.mutation(api.files_nodes.unarchive_nodes, { membershipId, nodeIds: [a] }))._nay,
		).toBeDefined();
		await setLevel("manage");
		expect((await page(null)).canManage).toBe(true);
		expect(await guest.as.mutation(api.files_nodes.unarchive_nodes, { membershipId, nodeIds: [a] })).toEqual({
			_yay: null,
		});
		expect((await page(null)).page.map((row) => row._id)).toEqual([b]);
		await setLevel(null);
		expect(await page(first.continueCursor)).toMatchObject({ refused: true, page: [], spaceName: null });
		expect(await f.read(guest.as, membershipId, spaceId, paginationOpts)).toMatchObject({
			status: "not_found",
			page: [],
		});
	});

	test("a scope job gives Trash items the scope of their folder and keeps their path", async () => {
		const f = await fixture();
		const member = await add_member(f);
		const tree = await seed_tree(f, { name: "a", folderCount: 1, filesPerFolder: 2 });
		const target = await seed_tree(f, { name: "b", folderCount: 0, filesPerFolder: 0 });
		const folderId = tree.folderIds[0]!;
		const [earlyId, lateId] = [tree.fileIds[0]!, tree.fileIds[1]!];
		const spaceId = await create_space(f);
		const spaceRows = async (id: Id<"files_nodes"> | null) =>
			(
				await f.asOwner.query(api.files_tree.list_all_trash_entries, {
					membershipId: f.db.membershipId,
					spaceId: id,
					paginationOpts: { numItems: 10, cursor: null },
				})
			).page
				.map((row) => row._id)
				.toSorted();
		let checkedOldReaders = false;
		const move = async (targetParentId: Id<"files_nodes">) =>
			expect(
				await test_move_nodes(f.t, f.asOwner, {
					membershipId: f.db.membershipId,
					itemIds: [folderId],
					targetParentId,
					onStep: async () => {
						if (targetParentId !== spaceId || checkedOldReaders) return;
						const parent = await read_node(f, folderId);
						if (parent.moveCohortId) return;
						if ((await f.t.run((ctx) => files_subtree_ops_db_find_repair(ctx, f.db)))?.kind !== "scope") return;
						const old = await member.asUser.query(api.files_tree.list_all_trash_entries, {
							membershipId: member.membershipId,
							spaceId: null,
							paginationOpts: { numItems: 10, cursor: null },
						});
						expect(old.page.map((row) => row._id)).toEqual([earlyId]);
						expect(await spaceRows(spaceId)).toEqual([]);
						checkedOldReaders = true;
					},
				}),
			).toEqual({ _yay: null });
		// Rows in the saved folder. Both deletes can share a time, so sort the rows.
		const member_rows = async (folderId: Id<"files_nodes"> | null) =>
			(
				await member.asUser.query(api.files_tree.list_trash_entries, {
					membershipId: member.membershipId,
					folderId,
					paginationOpts: { numItems: 10, cursor: null },
				})
			).page
				.map((row) => `${row._id}:${row.locked ? "locked" : "open"}`)
				.toSorted();

		// Delete one file in General, then move its folder within General and into Launch.
		expect(await archive(f, [earlyId])).toEqual({ _yay: null });
		const early = await read_node(f, earlyId);
		await move(target.topId);
		expect(
			await f.t.run(async (ctx) =>
				(await ctx.db.query("activities").collect()).filter((activity) => activity.source.kind === "files_subtree_op"),
			),
			"a Move that keeps the folder's scope starts no scope job",
		).toEqual([]);
		expect(
			(
				await f.t.run((ctx) =>
					ctx.db
						.query("files_trash_entries")
						.withIndex("by_node", (q) => q.eq("nodeId", earlyId))
						.unique(),
				)
			)?.parentId,
			"the Trash item keeps its parent by id after its folder moved",
		).toBe(folderId);
		expect(await spaceRows(null)).toEqual([earlyId]);
		await move(spaceId);
		expect(checkedOldReaders).toBe(true);
		expect(await spaceRows(null)).toEqual([]);
		expect(await spaceRows(spaceId)).toEqual([earlyId]);
		expect(await read_node(f, earlyId), "the Trash item keeps its path and gets the folder's scope").toEqual({
			...early,
			restrictedScopeNodeId: spaceId,
			nameSpaceId: spaceId,
		});
		expect(await member_rows(folderId), "the member cannot open the restricted folder").toEqual([]);

		// Delete the other file while the folder is restricted. It lists in the folder's Trash.
		expect(await archive(f, [lateId])).toEqual({ _yay: null });
		const late = await read_node(f, lateId);
		expect(late).toMatchObject({ path: "/Launch/d0/f001.md", restrictedScopeNodeId: spaceId });
		expect(await member_rows(folderId)).toEqual([]);

		await move(target.topId);
		expect(await spaceRows(spaceId)).toEqual([]);
		expect(await spaceRows(null)).toEqual([earlyId, lateId].toSorted());
		expect(await read_node(f, earlyId), "the Trash item is as it was at delete time").toEqual(early);
		expect(await read_node(f, lateId), "the Trash item keeps its path and gets the scope above").toEqual({
			...late,
			restrictedScopeNodeId: early.restrictedScopeNodeId,
			nameSpaceId: undefined,
		});
		const backInGeneral = [`${earlyId}:open`, `${lateId}:open`].toSorted();
		expect(await member_rows(folderId), "the member can open the same folder again").toEqual(backInGeneral);

		// A later write of the Trash item, like a purge mark, keeps its entry in the folder's Trash.
		await test_run_with_flush(f.t, (ctx) => ctx.db.patch("files_nodes", lateId, { updatedAt: late.updatedAt + 1 }));
		expect(await member_rows(folderId), "a later write does not move the entry back").toEqual(backInGeneral);
	});

	test("an entry goes away when its item is restored or deleted for good", async () => {
		const f = await seed_archive();
		// One file comes back inside the request.
		expect(
			await f.asOwner.mutation(api.files_nodes.unarchive_nodes, {
				membershipId: f.db.membershipId,
				nodeIds: [f.ids.old],
			}),
		).toEqual({ _yay: null });
		await test_run_with_flush(f.t, (ctx) => ctx.db.delete("files_nodes", f.ids.oldest));

		const entryNodeIds = await f.t.run(async (ctx) =>
			(await ctx.db.query("files_trash_entries").collect()).map((entry) => entry.nodeId),
		);
		expect(entryNodeIds.toSorted()).toEqual([f.ids.big, f.ids.locked, f.ids.inActive].toSorted());
	});

	test("a deleted space stays in its guest's Trash and is locked at the workspace root", async () => {
		const f = await seed_archive();
		const member = await f.add_member("clerk_archived_member", "member");
		const guest = await f.add_member("clerk_archived_guest", null);
		const spaceId = await create_space(f);
		expect(
			await f.asOwner.mutation(api.files_sharing.set_space_member, {
				membershipId: f.db.membershipId,
				nodeId: spaceId,
				userId: guest.userId,
				level: "read",
			}),
		).toEqual({ _yay: null });
		expect(await archive(f, [spaceId])).toEqual({ _yay: null });
		expect(
			await guest.as.query(api.files_tree.list_all_trash_entries, {
				membershipId: guest.membershipId,
				spaceId,
				paginationOpts: { numItems: 10, cursor: null },
			}),
		).toMatchObject({ page: [{ _id: spaceId, archivedPath: "/Launch" }] });
		expect(
			await guest.as.query(api.files_tree.get_tree_ancestors, {
				membershipId: guest.membershipId,
				nodeId: spaceId,
			}),
			"a guest can still preview a readable deleted share by its old link",
		).toMatchObject({ node: { _id: spaceId, path: "/Launch" } });

		const page = await f.read(member.as, member.membershipId, null, { numItems: 10, cursor: null });
		expect(page.page.map((row) => [row._id, row.locked])).toEqual([
			[spaceId, true],
			[f.ids.big, false],
			[f.ids.locked, true],
			[f.ids.old, false],
			[f.ids.oldest, false],
		]);
		const paginationOpts = { numItems: 10, cursor: null };
		expect(await f.read(member.as, member.membershipId, f.ids.locked, paginationOpts)).toMatchObject({
			status: "not_found",
			page: [],
		});
		expect(
			await f.asOwner.query(api.files_tree.list_tree_children, {
				membershipId: f.db.membershipId,
				parentId: f.ids.big,
				stream: "normal",
				kind: "file",
				restricted: false,
				paginationOpts,
			}),
		).toMatchObject({ refused: true, page: [] });
		expect(page.page[0]).not.toHaveProperty("path");
		expect(page.page[0]).not.toHaveProperty("updatedBy");
		expect(
			await f.read(guest.as, guest.membershipId, null, { numItems: 10, cursor: null }),
			"a readable deleted space does not give a guest workspace root Trash",
		).toMatchObject({
			page: [],
			isDone: true,
		});
	});

	test("a page with an end cursor keeps its end when a newer item is archived", async () => {
		const f = await seed_archive();
		const first = await f.read(f.asOwner, f.db.membershipId, null, { numItems: 2, cursor: null });

		const newer = await test_run_with_flush(f.t, async (ctx) => {
			const nodeId = await insert_tree_node({
				ctx,
				owner: f.owner,
				parentId: "root",
				path: "/new.md",
				kind: "file",
				archiveOperationId: files_archive_operation_id_new(4000),
			});
			await insert_entries(ctx, [nodeId]);
			return nodeId;
		});

		const again = await f.read(f.asOwner, f.db.membershipId, null, {
			numItems: 2,
			cursor: null,
			endCursor: first.continueCursor,
		});
		expect(
			again.page.map((row) => row._id),
			"the page grows instead of pushing a row to the next page",
		).toEqual([newer, f.ids.big, f.ids.locked]);
		expect(again.continueCursor).toBe(first.continueCursor);
		const second = await f.read(f.asOwner, f.db.membershipId, null, { numItems: 2, cursor: first.continueCursor });
		expect(second.page.map((row) => row._id)).toEqual([f.ids.old, f.ids.oldest]);
	});
});

// The later unarchive_nodes tests, from job order to read-only folders, are in
// files_archive_runs.unarchive_queue.test.ts, so the two files can run at the same time.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import { test_finish_transfer_run, test_rename_node } from "./setup.test.ts";
import { files_subtree_ops_db_delete, files_subtree_ops_db_insert } from "./files_subtree_ops_db.ts";
import {
	fixture,
	seed_tree,
	read_state,
	expect_consistent,
	read_activity,
	step,
	run_to_end,
	archive,
	restore,
	folder,
	read_node,
	archive_to_end,
} from "./files_archive_runs.setup.test.ts";

// A check step reads at most 100 nodes here instead of 500, and a request at most 50 instead of 100, so
// small trees cross them. The mock puts this file in the isolated "Convex" project.
vi.mock("../server/files-archive-runs.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../server/files-archive-runs.ts")>()),
	files_archive_runs_CHECK_STEP_MAX_NODES: 100,
	files_archive_runs_REQUEST_MAX_CHECK_NODES: 50,
}));

// Scheduled steps never run on their own under fake timers. Each test drives the op's steps itself.
beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("unarchive_nodes", () => {
	test("a restore reserves the real destination of its second root", async () => {
		const f = await fixture();
		const first = await seed_tree(f, { name: "a", folderCount: 1, filesPerFolder: 1 });
		const second = await seed_tree(f, { name: "b", folderCount: 1, filesPerFolder: 1 });
		expect(await archive(f, [first.fileIds[0]!, second.fileIds[0]!])).toEqual({ _yay: null });
		await test_rename_node(f.t, f.asOwner, { membershipId: f.db.membershipId, nodeId: second.topId, path: "/new" });
		const blockerId = await f.t.run((ctx) =>
			files_subtree_ops_db_insert(ctx, {
				op: {
					kind: "scope",
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					userId: f.db.userId,
					status: "running",
					blockedByOpId: null,
					rootNodeIds: [second.topId],
					treePaths: ["/new/"],
				},
				now: Date.now(),
			}),
		);

		const restored = await restore(f, [first.fileIds[0]!, second.fileIds[0]!]);
		expect(restored._nay).toBeUndefined();
		expect(restored._yay).not.toBeNull();
		const op = await f.t.run((ctx) =>
			ctx.db
				.query("files_subtree_ops")
				.withIndex("by_archiveRun", (q) => q.eq("archiveRunId", restored._yay!.runId))
				.unique(),
		);
		expect(op?.treePaths, "the moved destination is reserved").toContain("/new/d0/f000.md");
		expect(op).toMatchObject({ kind: "restore", status: "queued", blockedByOpId: blockerId });
		expect((await read_activity(f, restored._yay!.activityId)).feedVisible).toBe(false);
		expect((await read_node(f, first.fileIds[0]!)).archiveOperationId).not.toBeNull();
		expect((await read_node(f, second.fileIds[0]!)).archiveOperationId).not.toBeNull();

		await f.t.run((ctx) => files_subtree_ops_db_delete(ctx, { opId: blockerId, now: Date.now() }));
		const ended = await run_to_end(f, restored._yay!);
		expect(ended.activity.status).toBe("succeeded");
		expect((await read_node(f, first.fileIds[0]!)).archiveOperationId).toBeNull();
		expect((await read_node(f, second.fileIds[0]!)).archiveOperationId).toBeNull();
	});

	test("a big restore runs as a job, and no node is ever active inside an archived folder", async () => {
		const f = await fixture();
		// 127 items: more than one check step of 100 and one apply step of 30.
		const tree = await seed_tree(f, { name: "back", folderCount: 6, filesPerFolder: 20 });
		await archive_to_end(f, tree.topId);

		const restored = await restore(f, [tree.topId]);
		expect(restored._nay).toBeUndefined();
		const ended = await run_to_end(f, restored._yay!);

		expect(ended.activity).toMatchObject({ status: "succeeded", title: "Restore files" });
		expect(ended.activity.progress).toMatchObject({ total: 127, completed: 127 });
		const state = await read_state(f);
		expect(state.nodes.every((node) => node.archiveOperationId === null)).toBe(true);
		expect((await read_node(f, tree.fileIds[0]!)).path).toBe("/back/d0/f000.md");
	}, 60_000);

	test("a job reads the parent again before it writes a top item", async () => {
		const f = await fixture();
		// The 100 files inside `/big/d0` take more than one apply step, so `/small/d0/f000.md` lands later.
		const big = await seed_tree(f, { name: "big", folderCount: 1, filesPerFolder: 100 });
		const small = await seed_tree(f, { name: "small", folderCount: 1, filesPerFolder: 1 });
		const itemId = small.fileIds[0]!;
		const archived = await archive(f, [big.folderIds[0]!, itemId]);
		if (archived._yay) await run_to_end(f, archived._yay);
		const original = (await read_node(f, itemId)).archiveOperationId;
		const job = (await restore(f, [big.folderIds[0]!, itemId]))._yay!;
		for (let count = 0; count < 30 && (await read_node(f, big.folderIds[0]!)).archiveOperationId !== null; count++) {
			await step(f, job.runId);
		}
		expect((await read_node(f, itemId)).archiveOperationId, "the second item is still waiting").toBe(original);

		// The check is done. The item's folder holds no active item, so its delete ends inside the request.
		expect(await archive(f, [small.folderIds[0]!])).toEqual({ _yay: null });
		await run_to_end(f, job);
		expect((await read_node(f, itemId)).archiveOperationId, "the item keeps its own delete id").toBe(original);
		const run = await f.t.run((ctx) => ctx.db.get("files_archive_runs", job.runId));
		expect(run?.refusedItems).toMatchObject([
			{ nodeId: itemId, parentId: small.folderIds[0], refusal: { name: "parent_in_trash" } },
		]);
	}, 60_000);

	test("a public Move waits for Restore and then moves every child", async () => {
		const f = await fixture();
		const tree = await seed_tree(f, { name: "moving", folderCount: 2, filesPerFolder: 40 });
		await archive_to_end(f, tree.topId);
		const target = await folder(f, "/target");

		const restored = await restore(f, [tree.topId]);
		const job = restored._yay!;
		for (let count = 0; count < 30 && (await read_node(f, tree.topId)).archiveOperationId !== null; count++) {
			await step(f, job.runId);
		}
		expect((await read_node(f, tree.topId)).archiveOperationId).toBeNull();
		const moved = await f.asOwner.mutation(api.files_transfer.accept_input, {
			membershipId: f.db.membershipId,
			requestId: crypto.randomUUID(),
			kind: "move",
			sourceIds: [tree.topId],
			expectedSourceCount: 1,
			targetParentId: target,
		});
		expect(moved._nay).toBeUndefined();
		expect(
			await f.asOwner.mutation(api.files_transfer.seal, {
				membershipId: f.db.membershipId,
				runId: moved._yay!.runId,
			}),
		).toEqual({ _yay: null });
		for (let count = 0; count < 3; count++) {
			await f.t.mutation(internal.files_transfer.advance, { runId: moved._yay!.runId });
		}
		expect((await read_node(f, tree.topId)).path, "Move keeps the old name while Restore runs").toBe("/moving");
		expect((await f.t.run((ctx) => ctx.db.get("activities", moved._yay!.activityId)))?.progress?.completed).toBe(0);

		const ended = await run_to_end(f, job);
		expect(ended.activity.status).toBe("succeeded");
		await test_finish_transfer_run(f.asOwner, moved._yay!.runId);
		expect((await f.t.run((ctx) => ctx.db.get("activities", moved._yay!.activityId)))?.status).toBe("succeeded");
		expect((await read_node(f, tree.fileIds.at(-1)!)).path).toBe("/target/moving/d1/f039.md");
	}, 120_000);

	test("public Rename waits for Restore", async () => {
		const f = await fixture();
		const tree = await seed_tree(f, { name: "rename-wait", folderCount: 2, filesPerFolder: 40 });
		await archive_to_end(f, tree.topId);
		const restored = await restore(f, [tree.topId]);
		expect(restored._nay).toBeUndefined();
		// A Rename in Trash is refused, so rename the folder once it is back and its items still come back.
		for (let count = 0; count < 30 && (await read_node(f, tree.topId)).archiveOperationId !== null; count++) {
			await step(f, restored._yay!.runId);
		}
		const renamed = await f.asOwner.mutation(api.files_nodes.rename_node, {
			membershipId: f.db.membershipId,
			requestId: crypto.randomUUID(),
			nodeId: tree.topId,
			path: "renamed",
		});
		expect(renamed._nay).toBeUndefined();
		expect(renamed._yay).not.toBeNull();
		for (let count = 0; count < 3; count++) {
			await f.t.mutation(internal.files_transfer.advance, { runId: renamed._yay!.runId });
		}
		expect((await read_node(f, tree.topId)).path, "Rename keeps the old name while Restore runs").toBe("/rename-wait");
		expect((await f.t.run((ctx) => ctx.db.get("activities", renamed._yay!.activityId)))?.progress?.completed).toBe(0);
		expect((await run_to_end(f, restored._yay!)).activity.status).toBe("succeeded");
		await test_finish_transfer_run(f.asOwner, renamed._yay!.runId);
		expect((await f.t.run((ctx) => ctx.db.get("activities", renamed._yay!.activityId)))?.status).toBe("succeeded");
		expect((await read_node(f, tree.fileIds.at(-1)!)).path).toBe("/renamed/d1/f039.md");
	});

	test("refuses to restore an operation that a job is still restoring", async () => {
		const f = await fixture();
		// 76 items: the archive is a job because the folder has items, and the restore is a job because 76
		// is more than its 10 stamps.
		const tree = await seed_tree(f, { name: "twice", folderCount: 1, filesPerFolder: 74 });
		await archive_to_end(f, tree.topId);

		const restored = await restore(f, [tree.topId]);
		expect(restored._yay).not.toBeNull();
		const again = await restore(f, [tree.topId]);
		expect(again._nay?.name).toBe("busy");
	});

	test("restoring several big operations runs one job at a time, and a queued job has no card and no Stop", async () => {
		const f = await fixture();
		const trees = [];
		for (const name of ["q1", "q2", "q3"]) {
			// 76 items: each archive is a job because the folder has items, and each restore is a job
			// because 76 is more than its 10 stamps.
			const tree = await seed_tree(f, { name, folderCount: 1, filesPerFolder: 74 });
			await archive_to_end(f, tree.topId);
			trees.push(tree);
		}
		const read_restore_jobs = async () =>
			(await f.t.run((ctx) => ctx.db.query("activities").collect())).flatMap((activity) =>
				activity.source.kind === "files_archive_run" && activity.source.archiveKind === "restore"
					? [{ runId: activity.source.id, activityId: activity._id, status: activity.status }]
					: [],
			);
		const read_statuses = async () => (await read_restore_jobs()).map((job) => job.status);

		const restored = await restore(
			f,
			trees.map((tree) => tree.topId),
		);
		expect(restored._nay).toBeUndefined();
		expect(await read_statuses()).toEqual(["running", "queued", "queued"]);
		const [first, second, third] = await read_restore_jobs();
		expect((await read_activity(f, third!.activityId)).feedVisible).toBe(false);

		const stop = await f.asOwner.mutation(api.activities.request_stop, {
			membershipId: f.db.membershipId,
			activityId: third!.activityId,
		});
		expect(stop._nay).toBeDefined();
		expect(await read_statuses()).toEqual(["running", "queued", "queued"]);

		expect((await run_to_end(f, first!)).activity.status).toBe("succeeded");
		expect((await run_to_end(f, second!)).activity).toMatchObject({ status: "succeeded", feedVisible: true });
		expect((await run_to_end(f, third!)).activity.status).toBe("succeeded");

		const state = await expect_consistent(f);
		expect(state.nodes.filter((node) => node.archiveOperationId !== null)).toEqual([]);
	});
});

// The public API `files/restore` tests. The route starts the same restore job as Restore in the app.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { files_archive_runs_db_delete_run_batch, files_archive_runs_db_request_stop } from "./files_archive_runs.ts";
import { restore_items } from "./public_api_files_organize.ts";
import { quotas_db_ensure } from "./quotas.ts";
import {
	test_db_hold_move_slot,
	test_finish_saved_scope_jobs,
	test_mocks,
	test_rename_node,
	test_spy_handler,
} from "./setup.test.ts";
import { files_archive_operation_id_new, files_is_ancestor_field } from "../shared/files.ts";
import { files_sort_text_key } from "../shared/files-sort.ts";
import { crypto_sha256_hex } from "../server/crypto-utils.ts";
import { files_trash_entries_db_insert } from "../server/files-trash-entries.ts";
import { test_run_with_flush } from "./setup.test.ts";
import {
	fixture,
	add_member,
	seed_tree,
	seed_same_path,
	expect_consistent,
	read_activity,
	step,
	run_to_end,
	archive,
	archive_to_end,
	folder,
	lock,
	read_node,
	restore,
	type Fixture,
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

async function create_key(args: { asUser: Fixture["asOwner"]; membershipId: Id<"organizations_workspaces_users"> }) {
	// Key creation has a small rate bucket. Let it refill first.
	vi.advanceTimersByTime(60_000);
	const created = await args.asUser.mutation(api.public_api.api_credential_create, {
		serviceAccountId: null,
		membershipId: args.membershipId,
		name: "Restore key",
		scopes: ["files:list", "files:write"],
	});
	if (created._nay) throw new Error(created._nay.message);
	return created._yay;
}

async function create_owner_key(f: Fixture) {
	// Only a Clerk account can make a key.
	await f.t.run((ctx) => ctx.db.patch("users", f.db.userId, { clerkUserId: "clerk-restore-key-owner" }));
	return await create_key({ asUser: f.asOwner, membershipId: f.db.membershipId });
}

async function create_space(f: Fixture, name: string) {
	const created = await f.asOwner.mutation(api.files_nodes.create_folder_node, {
		membershipId: f.db.membershipId,
		parentId: "root",
		path: name,
		privateSpace: true,
	});
	if (created._nay) throw new Error(created._nay.message);
	return created._yay.nodeId;
}

/**
 * A key bound to a new service account that is in one private space. The owner makes it.
 */
async function create_account_key(f: Fixture, spaceId: Id<"files_nodes">, level: "read" | "write") {
	await f.t.run((ctx) => ctx.db.patch("users", f.db.userId, { clerkUserId: "clerk-restore-key-owner" }));
	const account = await f.asOwner.mutation(api.access_control.create_service_account, {
		membershipId: f.db.membershipId,
		name: "Trash bot",
	});
	if (account._nay) throw new Error(account._nay.message);
	expect(
		await f.asOwner.mutation(api.access_control.set_service_account_grant, {
			membershipId: f.db.membershipId,
			serviceAccountId: account._yay.serviceAccountId,
			resource: { kind: "file", nodeId: spaceId },
			level,
		}),
	).toEqual({ _yay: null });
	// Key creation has a small rate bucket. Let it refill first.
	vi.advanceTimersByTime(60_000);
	const created = await f.asOwner.mutation(api.public_api.api_credential_create, {
		membershipId: f.db.membershipId,
		serviceAccountId: account._yay.serviceAccountId,
		name: "Trash bot",
		scopes: ["files:list", "files:write"],
	});
	if (created._nay) throw new Error(created._nay.message);
	return created._yay;
}

async function post(f: Fixture, route: string, credential: string, body: unknown) {
	const response = await f.t.fetch(route, {
		method: "POST",
		headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function insert_root_file(f: Fixture, args: { name: string; archiveOperationId: string | null }) {
	return await test_run_with_flush(f.t, (ctx) =>
		ctx.db.insert("files_nodes", {
			...test_mocks.files.base(),
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			createdBy: f.db.userId,
			updatedBy: f.db.userId,
			parentId: "root",
			name: args.name,
			sortName: files_sort_text_key(args.name),
			kind: "file",
			path: `/${args.name}`,
			treePath: `/${args.name}`,
			pathDepth: 1,
			archiveOperationId: args.archiveOperationId,
			...(args.archiveOperationId !== null ? { archivedPath: `/${args.name}` } : {}),
		}),
	);
}

describe("files/restore", () => {
	test.each(["app", "paths", "nodes"] as const)("%s restores only the selected file from one delete", async (mode) => {
		const f = await fixture();
		const key = mode === "app" ? null : await create_owner_key(f);
		const ids = [];
		for (const name of ["a.md", "b.md", "c.md"]) {
			ids.push(await insert_root_file(f, { name, archiveOperationId: null }));
		}
		expect(await archive(f, ids)).toEqual({ _yay: null });
		const operationId = (await read_node(f, ids[1]!)).archiveOperationId!;
		const body = {
			...(mode === "nodes" ? { nodes: [{ nodeId: ids[1], archiveOperationId: operationId }] } : { paths: ["/b.md"] }),
			requestId: "one-file",
		};
		const result = key ? await post(f, "/api/v1/files/restore", key.credential, body) : null;
		if (!key) await restore(f, [ids[1]!]);

		expect(
			await Promise.all(ids.map(async (id) => (await read_node(f, id)).archiveOperationId)),
			"only the selected file comes back",
		).toEqual([operationId, null, operationId]);
		if (key && result) {
			expect(await post(f, "/api/v1/files/restore", key.credential, body)).toEqual(result);
			expect(
				await post(f, "/api/v1/files/jobs/get", key.credential, { jobId: (result.body.jobIds as string[])[0] }),
			).toMatchObject({
				status: 200,
				body: { status: "succeeded", progress: { completed: 1 }, refused: [] },
			});
		}
	});

	test.each(["app", "paths", "nodes"] as const)(
		"%s restores only the selected folder and merges overlapping roots",
		async (mode) => {
			const f = await fixture();
			const key = mode === "app" ? null : await create_owner_key(f);
			const tree = await seed_tree(f, { name: "selected", folderCount: 2, filesPerFolder: 55 });
			expect(await archive(f, [tree.fileIds[0]!])).toEqual({ _yay: null });
			const olderOperation = (await read_node(f, tree.fileIds[0]!)).archiveOperationId;
			await run_to_end(f, (await archive(f, tree.folderIds))._yay!);
			const operationId = (await read_node(f, tree.folderIds[0]!)).archiveOperationId!;
			const selectedIds = [tree.fileIds[1]!, tree.folderIds[0]!];
			let job: { runId: Id<"files_archive_runs">; activityId: Id<"activities"> };
			if (key) {
				const body = {
					...(mode === "nodes"
						? { nodes: selectedIds.map((nodeId) => ({ nodeId, archiveOperationId: operationId })) }
						: { paths: ["/selected/d0/f001.md", "/selected/d0"] }),
					requestId: "one-folder",
				};
				const response = await post(f, "/api/v1/files/restore", key.credential, body);
				expect(response).toMatchObject({ status: 200, body: { isDone: false, refused: [] } });
				expect(await post(f, "/api/v1/files/restore", key.credential, body)).toEqual(response);
				const activityId = (response.body.jobIds as Array<Id<"activities">>)[0]!;
				job = { runId: (await read_activity(f, activityId)).source.id as Id<"files_archive_runs">, activityId };
			} else {
				const response = await restore(f, selectedIds);
				expect(response._nay).toBeUndefined();
				job = response._yay!;
			}
			const ended = await run_to_end(f, job);
			expect((await read_node(f, tree.topId)).archiveOperationId).toBeNull();
			expect((await read_node(f, tree.folderIds[1]!)).archiveOperationId).toBe(operationId);
			expect((await read_node(f, tree.fileIds.at(-1)!)).archiveOperationId).toBe(operationId);
			const restored = await read_node(f, tree.folderIds[0]!);
			expect(restored).toMatchObject({ archiveOperationId: null, path: "/selected/d0" });
			expect(restored.parentId).toBe(tree.topId);
			expect((await read_node(f, tree.fileIds[0]!)).archiveOperationId).toBe(olderOperation);
			expect((await read_node(f, tree.fileIds[54]!)).archiveOperationId).toBeNull();
			expect(ended.activity.progress).toMatchObject({ total: 55, completed: 55 });
		},
	);

	test.each([false, true])("equal-path folder selections keep their root ids (both: %s)", async (both) => {
		const f = await fixture();
		const key = await create_owner_key(f);
		const trees = [];
		for (let index = 0; index < 2; index++) {
			const tree = await seed_tree(f, { name: "same", folderCount: 1, filesPerFolder: 1 });
			await archive_to_end(f, tree.topId);
			trees.push(tree);
		}
		const nodes = [];
		for (const { topId } of trees.slice(0, both ? 2 : 1))
			nodes.push({ nodeId: topId, archiveOperationId: (await read_node(f, topId)).archiveOperationId! });
		const response = await post(f, "/api/v1/files/restore", key.credential, { nodes, requestId: "equal-folders" });
		expect(response.body.refused).toEqual([]);
		for (const [index, tree] of trees.entries()) {
			const selected = index === 0 || both;
			expect((await read_node(f, tree.topId)).archiveOperationId === null).toBe(selected);
			expect((await read_node(f, tree.fileIds[0]!)).archiveOperationId === null).toBe(selected);
		}
	});

	test.each(["paths", "nodes"] as const)("%s previews only the selected item", async (mode) => {
		const f = await fixture();
		const key = await create_owner_key(f);
		const operationId = crypto.randomUUID();
		const selectedId = await insert_root_file(f, { name: "a.md", archiveOperationId: operationId });
		await insert_root_file(f, { name: "b.md", archiveOperationId: operationId });
		const selection =
			mode === "nodes" ? { nodes: [{ nodeId: selectedId, archiveOperationId: operationId }] } : { paths: ["/a.md"] };
		const preview = await post(f, "/api/v1/files/restore", key.credential, { ...selection, dryRun: true });
		expect(preview, "the preview counts only the selected item").toMatchObject({
			status: 200,
			body: {
				dryRun: true,
				complete: true,
				jobs: [
					expect.objectContaining({
						status: "succeeded",
						progress: expect.objectContaining({ total: 1, completed: 1 }),
					}),
				],
			},
		});
	});

	test.each(["succeeded", "failed"] as const)(
		"a %s restore does not report an unselected item after later renames",
		async (status) => {
			const f = await fixture();
			const key = await create_owner_key(f);
			const selected = await seed_tree(f, { name: "old", folderCount: 1, filesPerFolder: 1 });
			const other = await seed_tree(f, { name: "other", folderCount: 1, filesPerFolder: 1 });
			const archived = await archive(f, [selected.folderIds[0]!, other.fileIds[0]!]);
			if (archived._yay) await run_to_end(f, archived._yay);
			const restored = await post(f, "/api/v1/files/restore", key.credential, {
				paths: ["/old/d0"],
				requestId: "renamed-selection",
			});
			const jobId = (restored.body.jobIds as Array<Id<"activities">>)[0]!;
			if (status === "failed") {
				// A stopped job can already have restored its selected folder.
				await f.t.run((ctx) => ctx.db.patch("activities", jobId, { status }));
			}
			for (const [nodeId, path] of [
				[selected.folderIds[0]!, "/done"],
				[other.topId, "/old/d0"],
			] as const) {
				expect(
					(await test_rename_node(f.t, f.asOwner, { membershipId: f.db.membershipId, nodeId, path }))._nay,
				).toBeUndefined();
			}
			// Trash items keep their delete-time path, so a later Rename never gives one the selected path.
			expect((await read_node(f, other.fileIds[0]!)).path).toBe("/other/d0/f000.md");
			expect(
				await post(f, "/api/v1/files/jobs/get", key.credential, { jobId }),
				"later renames never add an unselected item to the job",
			).toMatchObject({ status: 200, body: { status, refused: [] } });
		},
	);

	test("jobs/get finds an unfinished selected child in the published Move view", async () => {
		const f = await fixture();
		const key = await create_owner_key(f);
		const tree = await seed_tree(f, { name: "old", folderCount: 1, filesPerFolder: 1 });
		await archive_to_end(f, tree.folderIds[0]!);
		const archiveOperationId = (await read_node(f, tree.folderIds[0]!)).archiveOperationId!;
		const restored = await post(f, "/api/v1/files/restore", key.credential, {
			paths: ["/old/d0"],
			requestId: "moved-recovery",
		});
		const jobId = (restored.body.jobIds as Array<Id<"activities">>)[0]!;
		// Keep a child in Trash, as when a job stops after landing its folder.
		await test_run_with_flush(f.t, async (ctx) => {
			await ctx.db.patch("activities", jobId, { status: "failed" });
			await ctx.db.patch("files_nodes", tree.fileIds[0]!, { archiveOperationId, archivedPath: "/old/d0/f000.md" });
		});
		await f.t.run(async (ctx) => {
			const cohortId = await test_db_hold_move_slot(ctx, f.db);
			for (const nodeId of [tree.folderIds[0]!, tree.fileIds[0]!]) {
				const {
					_id,
					_creationTime,
					createdBy: _createdBy,
					readOnly: _readOnly,
					readOnlyDecisionId: _readOnlyDecisionId,
					moveCohortId: _moveCohortId,
					scopeOpId: _scopeOpId,
					...header
				} = (await ctx.db.get("files_nodes", nodeId))!;
				const place = {
					...header,
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					cohortId,
					nodeId,
					nodeCreationTime: _creationTime,
					contentId: null,
				};
				await ctx.db.insert("files_saved_places", { ...place, view: "before" });
				await ctx.db.insert("files_saved_places", {
					...place,
					view: "after",
					path: header.path.replace("/d0", "/done"),
					treePath: header.treePath.replace("/d0/", "/done/"),
					name: header.kind === "folder" ? "done" : header.name,
					sortName: files_sort_text_key(header.kind === "folder" ? "done" : header.name),
				});
				await ctx.db.patch("files_nodes", nodeId, { moveCohortId: cohortId });
			}
			await ctx.db.patch("files_move_cohorts", cohortId, { visibleView: "after", publishedAt: Date.now() });
			const slot = (await ctx.db
				.query("files_move_workspace_slots")
				.withIndex("by_workspace", (q) =>
					q.eq("organizationId", f.db.organizationId).eq("workspaceId", f.db.workspaceId),
				)
				.unique())!;
			await ctx.db.patch("files_move_workspace_slots", slot._id, { visibleView: "after" });
		});
		expect(
			await post(f, "/api/v1/files/jobs/get", key.credential, { jobId }),
			"recovery names the selected child at its published Move path",
		).toMatchObject({ status: 200, body: { status: "failed", refused: [{ path: "/old/done/f000.md" }] } });
	});

	test.each([false, true])("a mixed API restore refuses just the earlier delete (reverse %s)", async (reverse) => {
		const f = await fixture();
		const key = await create_owner_key(f);
		const tree = await seed_tree(f, { name: "mixed", folderCount: 2, filesPerFolder: 1 });
		await archive_to_end(f, tree.folderIds[0]!);
		await archive_to_end(f, tree.topId);
		const paths = ["/mixed", "/mixed/d0", "/mixed/d1/f000.md"];
		if (reverse) paths.reverse();
		const body = { paths, requestId: "mixed" };
		const preview = await post(f, "/api/v1/files/restore", key.credential, { paths, dryRun: true });
		const first = await post(f, "/api/v1/files/restore", key.credential, body);
		const jobId = (first.body.jobIds as string[])[0]!;
		for (const response of [
			preview,
			first,
			await post(f, "/api/v1/files/restore", key.credential, body),
			await post(f, "/api/v1/files/jobs/get", key.credential, { jobId }),
		]) {
			expect(response.body.refused).toEqual([
				{ path: "/mixed/d0", message: 'Restore the folder "/mixed" first.', errorCode: "parent_in_trash" },
			]);
		}
		expect((await read_node(f, tree.folderIds[0]!)).archiveOperationId).not.toBeNull();
		expect((await read_node(f, tree.fileIds[1]!)).archiveOperationId).toBeNull();
	});

	test("restores what it can and refuses each bad path alone", async () => {
		const f = await fixture();
		const ownerKey = await create_owner_key(f);
		const kept = await seed_tree(f, { name: "kept", folderCount: 1, filesPerFolder: 1 });
		await archive_to_end(f, kept.topId);
		const soloId = await insert_root_file(f, { name: "solo.md", archiveOperationId: crypto.randomUUID() });
		// Two deleted files with the same path, each from its own delete.
		await seed_same_path(f, { name: "twice", count: 2, archiveOperationId: null });
		await folder(f, "/active");

		expect(
			await post(f, "/api/v1/files/restore", ownerKey.credential, {
				paths: ["/kept/d0/f000.md", "/kept", "/solo.md", "/twice/same.md", "/active", "/missing.md"],
				requestId: "refusals",
			}),
		).toEqual({
			status: 200,
			body: {
				// One job per delete. The first two paths are from one delete, so one job brings back the folder.
				jobIds: [expect.any(String), expect.any(String)],
				isDone: true,
				refused: [
					{
						path: "/twice/same.md",
						message:
							"Several deleted items have this path. Find the one you want in files/trash/list and restore it by nodes.",
						errorCode: "conflict",
					},
					{ path: "/active", message: "Not in the Trash", errorCode: "not_found" },
					{ path: "/missing.md", message: "Not found", errorCode: "not_found" },
				],
			},
		});
		expect((await read_node(f, kept.topId)).archiveOperationId).toBeNull();
		expect((await read_node(f, kept.fileIds[0]!)).archiveOperationId).toBeNull();
		expect((await read_node(f, soloId)).archiveOperationId).toBeNull();

		// Restricted folders that a member cannot open are locked for the member's key. There are two, so a
		// locked path must not tell that several deleted items have it.
		for (let index = 0; index < 2; index++) {
			const lockedId = await insert_root_file(f, { name: "hidden.md", archiveOperationId: crypto.randomUUID() });
			// Only a folder can be restricted.
			await f.t.run((ctx) =>
				ctx.db.patch("files_nodes", lockedId, {
					kind: "folder",
					treePath: "/hidden.md/",
					restrictedScopeNodeId: lockedId,
					isRestrictedScopeRoot: true,
					parentScopeNodeId: null,
				}),
			);
		}
		const member = await add_member(f);
		await f.t.run((ctx) =>
			quotas_db_ensure(ctx, {
				quotaName: "active_api_credentials",
				userId: member.userId,
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				now: Date.now(),
			}),
		);
		const memberKey = await create_key({ asUser: member.asUser, membershipId: member.membershipId });
		expect(
			await post(f, "/api/v1/files/restore", memberKey.credential, { paths: ["/hidden.md"], requestId: "locked" }),
		).toEqual({
			status: 200,
			body: {
				jobIds: [],
				isDone: true,
				refused: [{ path: "/hidden.md", message: "Permission denied", errorCode: "permission_denied" }],
			},
		});

		// Control: the owner passes every check, so the owner's key sees both items.
		expect(
			await post(f, "/api/v1/files/restore", ownerKey.credential, { paths: ["/hidden.md"], requestId: "owner" }),
		).toMatchObject({
			status: 200,
			body: {
				refused: [
					{
						path: "/hidden.md",
						message:
							"Several deleted items have this path. Find the one you want in files/trash/list and restore it by nodes.",
						errorCode: "conflict",
					},
				],
			},
		});
	});

	test("a retry with the same requestId answers the same jobs and restores nothing again", async () => {
		const f = await fixture();
		const ownerKey = await create_owner_key(f);
		await f.t.run((ctx) =>
			ctx.db.patch("api_credentials", ownerKey.credentialId, {
				scopes: ["files:list", "files:write", "files:read-only"],
			}),
		);
		const tree = await seed_tree(f, { name: "again", folderCount: 1, filesPerFolder: 1 });
		await archive_to_end(f, tree.topId);
		const body = { paths: ["/again"], requestId: "retry" };

		const first = await post(f, "/api/v1/files/restore", ownerKey.credential, body);
		expect(first).toEqual({ status: 200, body: { jobIds: [expect.any(String)], isDone: true, refused: [] } });
		const run = await f.t.run((ctx) =>
			ctx.db
				.query("files_archive_runs")
				.withIndex("by_user_workspace_apiRequest", (q) =>
					q
						.eq("userId", f.db.userId)
						.eq("workspaceId", f.db.workspaceId)
						.eq("apiRequest.requestId", `api:${ownerKey.credentialId}:retry`),
				)
				.unique(),
		);
		expect(run?.apiRequest?.inputHash).toBe(await crypto_sha256_hex(JSON.stringify([body.paths, "keep_both"])));
		expect((await read_node(f, tree.topId)).archiveOperationId).toBeNull();

		// Delete the folder again. A late retry must not bring it back a second time.
		await archive_to_end(f, tree.topId);
		expect(await post(f, "/api/v1/files/restore", ownerKey.credential, body)).toEqual(first);
		expect(await post(f, "/api/v1/files/restore", ownerKey.credential, { ...body, force: false })).toEqual(first);
		expect(await post(f, "/api/v1/files/restore", ownerKey.credential, { ...body, force: true })).toEqual({
			status: 409,
			body: {
				message: "This requestId was already used for another request. Send a new requestId.",
				errorCode: "request_id_reused",
			},
		});
		expect((await read_node(f, tree.topId)).archiveOperationId).not.toBeNull();
		expect(await post(f, "/api/v1/files/restore", ownerKey.credential, { ...body, onConflict: "skip" })).toEqual({
			status: 409,
			body: {
				message: "This requestId was already used for another request. Send a new requestId.",
				errorCode: "request_id_reused",
			},
		});

		const jobId = (first.body.jobIds as string[])[0];
		expect(await post(f, "/api/v1/files/jobs/get", ownerKey.credential, { jobId })).toMatchObject({
			status: 200,
			body: { jobId, kind: "restore", status: "succeeded", refused: [] },
		});
	});

	test("a restore job stops at its next step once its key is revoked", async () => {
		const f = await fixture();
		const ownerKey = await create_owner_key(f);
		// More nodes than the request checks, so the job goes on in the background.
		const tree = await seed_tree(f, { name: "big", folderCount: 2, filesPerFolder: 48 });
		await archive_to_end(f, tree.topId);

		const response = await post(f, "/api/v1/files/restore", ownerKey.credential, {
			paths: ["/big"],
			requestId: "revoke",
		});
		expect(response).toMatchObject({ status: 200, body: { isDone: false, refused: [] } });
		const jobId = (response.body.jobIds as Array<Id<"activities">>)[0]!;
		const activity = await read_activity(f, jobId);
		// While the job runs, the items it has not reached yet are not left behind, so no path is named.
		expect(await post(f, "/api/v1/files/jobs/get", ownerKey.credential, { jobId })).toMatchObject({
			status: 200,
			body: { status: "running", refused: [] },
		});

		// Revoke stamps `revokedAt`. The key mutations allow only two changes in a row, so stamp it here.
		await f.t.run((ctx) => ctx.db.patch("api_credentials", ownerKey.credentialId, { revokedAt: Date.now() }));
		const ended = await run_to_end(f, { runId: activity.source.id as Id<"files_archive_runs">, activityId: jobId });

		// The owner still writes everything, so only the revoked key stops the job.
		expect(ended.activity).toMatchObject({
			status: "failed",
			errorMessage: "The API key that started this job was revoked or lost a required file scope.",
		});
		expect((await read_node(f, tree.topId)).archiveOperationId).not.toBeNull();
	});

	test("a restore stops with the reason where the app would ask about a name clash", async () => {
		const f = await fixture();
		const ownerKey = await create_owner_key(f);
		const archivedId = await insert_root_file(f, { name: "clash.md", archiveOperationId: crypto.randomUUID() });
		// The name and every name Keep both tries are taken.
		await insert_root_file(f, { name: "clash.md", archiveOperationId: null });
		for (let counter = 2; counter <= 100; counter++) {
			await insert_root_file(f, { name: `clash-${counter}.md`, archiveOperationId: null });
		}

		expect(
			await post(f, "/api/v1/files/restore", ownerKey.credential, { paths: ["/clash.md"], requestId: "clash" }),
		).toEqual({
			status: 200,
			body: {
				jobIds: [],
				isDone: true,
				refused: [
					{
						path: "/clash.md",
						message:
							'"clash.md" clashes with an item in the folder it comes back to, and Keep both found no name that fits. Rename or move that item, then restore again.',
						errorCode: "conflict",
					},
				],
			},
		});
		expect((await read_node(f, archivedId)).archiveOperationId).not.toBeNull();
	});

	test("jobs/get names each item that Keep both renamed or Skip left in the Trash", async () => {
		const f = await fixture();
		const ownerKey = await create_owner_key(f);
		// A full jobs/get page still needs its final empty continuation.
		const archiveOperationId = crypto.randomUUID();
		const paths = [];
		for (let index = 0; index < 100; index++) {
			const name = `c${String(index).padStart(3, "0")}.md`;
			await insert_root_file(f, { name, archiveOperationId });
			await insert_root_file(f, { name, archiveOperationId: null });
			paths.push(`/${name}`);
		}

		const response = await post(f, "/api/v1/files/restore", ownerKey.credential, {
			paths,
			requestId: "renamed",
		});
		const jobId = (response.body.jobIds as Array<Id<"activities">>)[0]!;
		const runId = (await read_activity(f, jobId)).source.id as Id<"files_archive_runs">;
		await run_to_end(f, { runId, activityId: jobId });

		const firstPage = await post(f, "/api/v1/files/jobs/get", ownerKey.credential, { jobId });
		expect(firstPage).toMatchObject({
			status: 200,
			body: { status: "succeeded", refused: [], refusedCursor: expect.any(String) },
		});
		expect(firstPage.body.renamed).toHaveLength(100);
		const secondPage = await post(f, "/api/v1/files/jobs/get", ownerKey.credential, {
			jobId,
			cursor: firstPage.body.refusedCursor,
		});
		expect(secondPage).toMatchObject({ status: 200, body: { refused: [], refusedCursor: null } });
		const renamed = [...(firstPage.body.renamed as unknown[]), ...(secondPage.body.renamed as unknown[])];
		expect(renamed).toHaveLength(100);
		expect(new Set(renamed.map((item) => JSON.stringify(item))).size).toBe(100);
		expect(renamed).toContainEqual({ path: "/c099.md", newPath: "/c099-2.md" });

		const skippedId = await insert_root_file(f, { name: "kept.md", archiveOperationId: crypto.randomUUID() });
		await insert_root_file(f, { name: "kept.md", archiveOperationId: null });
		const skipped = await post(f, "/api/v1/files/restore", ownerKey.credential, {
			paths: ["/kept.md"],
			onConflict: "skip",
			requestId: "skipped",
		});
		expect(skipped).toMatchObject({ status: 200, body: { isDone: true, refused: [] } });
		expect(
			await post(f, "/api/v1/files/jobs/get", ownerKey.credential, {
				jobId: (skipped.body.jobIds as string[])[0],
			}),
		).toMatchObject({
			status: 200,
			body: {
				refused: [
					{
						path: "/kept.md",
						message: "An item with this name is already there, so this item stays in the Trash.",
					},
				],
				renamed: [],
			},
		});
		expect((await read_node(f, skippedId)).archiveOperationId).not.toBeNull();

		// History cleanup deletes the listed items together with the job.
		await f.t.run(async (ctx) => {
			while (!(await files_archive_runs_db_delete_run_batch(ctx, { runId })).done);
		});
		expect(
			await f.t.run((ctx) =>
				ctx.db
					.query("files_archive_run_items")
					.withIndex("by_run_order", (q) => q.eq("runId", runId))
					.collect(),
			),
		).toEqual([]);
	});

	test("a restore that stops partway returns its job, and the job names a path that brings back the rest", async () => {
		const f = await fixture();
		const ownerKey = await create_owner_key(f);
		// One delete with two files. `a.md` comes back first. `clash.md` clashes, and every name Keep both
		// tries is taken, so the job stops partway inside the request.
		const archiveOperationId = crypto.randomUUID();
		const restoredId = await insert_root_file(f, { name: "a.md", archiveOperationId });
		const leftId = await insert_root_file(f, { name: "clash.md", archiveOperationId });
		await insert_root_file(f, { name: "clash.md", archiveOperationId: null });
		// The job never reaches `z.md`. Job history names it too, not only the first item left.
		const unreachedId = await insert_root_file(f, { name: "z.md", archiveOperationId });
		const takenIds: Array<Id<"files_nodes">> = [];
		for (let counter = 2; counter <= 100; counter++) {
			takenIds.push(await insert_root_file(f, { name: `clash-${counter}.md`, archiveOperationId: null }));
		}

		const body = { paths: ["/a.md", "/clash.md", "/z.md"], requestId: "partway" };
		const response = await post(f, "/api/v1/files/restore", ownerKey.credential, body);
		expect(response).toMatchObject({
			status: 200,
			body: {
				jobIds: [expect.any(String)],
				// The job still gives `clash.md` its Trash entry.
				isDone: false,
				refused: body.paths.map((path) => ({ path, message: expect.stringMatching(/^Stopped partway: /u) })),
			},
		});
		expect((await read_node(f, restoredId)).archiveOperationId).toBeNull();
		// The stopped job holds the request, so a retry answers the same and restores nothing again.
		expect(await post(f, "/api/v1/files/restore", ownerKey.credential, body)).toEqual(response);

		const jobId = (response.body.jobIds as string[])[0] as Id<"activities">;
		const activity = await read_activity(f, jobId);
		expect(activity.status).toBe("stopping");
		await run_to_end(f, { runId: activity.source.id as Id<"files_archive_runs">, activityId: jobId });
		expect(
			await f.t.run(async (ctx) => (await ctx.db.query("files_trash_entries").collect()).map((entry) => entry.nodeId)),
		).toEqual([leftId, unreachedId]);
		expect(await post(f, "/api/v1/files/jobs/get", ownerKey.credential, { jobId })).toMatchObject({
			status: 200,
			body: {
				status: "failed",
				refused: [
					{ path: "/a.md", message: expect.stringMatching(/^Stopped partway: /u) },
					{ path: "/clash.md", message: expect.stringMatching(/^Stopped partway: /u) },
					{ path: "/z.md", message: expect.stringMatching(/^Stopped partway: /u) },
					...["/clash.md", "/z.md"].map((path) => ({
						path,
						message:
							"This item is still in the Trash. Restore it to bring it back with the items inside it that were moved to Trash with it.",
					})),
				],
			},
		});

		// Once a name is free, that path brings back the rest.
		await f.t.run((ctx) => ctx.db.delete("files_nodes", takenIds[0]!));
		expect(
			await post(f, "/api/v1/files/restore", ownerKey.credential, { paths: ["/clash.md"], requestId: "rest" }),
		).toMatchObject({ status: 200, body: { isDone: true, refused: [] } });
		expect(await read_node(f, leftId)).toMatchObject({ archiveOperationId: null, name: "clash-2.md" });
	});

	async function stop_keep_both() {
		const f = await fixture();
		const key = await create_owner_key(f);
		const tree = await seed_tree(f, { name: "top", folderCount: 50, filesPerFolder: 1 });
		const other = await folder(f, "/top-2");
		const child = await folder(f, "/top-2/d1");
		await run_to_end(f, (await archive(f, [tree.topId, child]))._yay!);
		const deleteId = (await read_node(f, tree.topId)).archiveOperationId;
		await test_rename_node(f.t, f.asOwner, { membershipId: f.db.membershipId, nodeId: other, path: "/old" });
		expect((await read_node(f, other)).path).toBe("/old");
		await folder(f, "/top");

		const response = await post(f, "/api/v1/files/restore", key.credential, {
			paths: ["/top"],
			requestId: "keep-both",
		});
		const activityId = (response.body.jobIds as Array<Id<"activities">>)[0]!;
		const runId = (await read_activity(f, activityId)).source.id as Id<"files_archive_runs">;
		for (let count = 0; (await read_node(f, tree.topId)).archiveOperationId !== null; count++) {
			if (count === 5) throw new Error("The folder did not come back");
			await step(f, runId);
		}
		expect((await read_node(f, tree.topId)).path).toBe("/top-2");
		// Lock the live folder before the last children come back. Unlock it once the job stops.
		await lock({ f, nodeId: tree.topId, locked: true });
		for (let count = 0; (await read_activity(f, activityId)).status !== "stopping"; count++) {
			if (count === 5) throw new Error("The restore did not stop");
			await step(f, runId);
		}
		await lock({ f, nodeId: tree.topId, locked: false });
		await step(f, runId);
		return { f, key, tree, child, deleteId, job: { activityId, runId } };
	}

	const LEFT_MESSAGE =
		"The job stopped before this item came back, so it was left in the Trash. If it is still there, restore it to bring it back with the items inside it.";

	/**
	 * Read every page of a job's history. Return the paths it names as left in Trash by the stop.
	 */
	async function read_left_paths(f: Fixture, credential: string, jobId: Id<"activities">) {
		const paths = [];
		let cursor = null;
		for (let count = 0; count < 10; count++) {
			const page = await post(f, "/api/v1/files/jobs/get", credential, { jobId, ...(cursor && { cursor }) });
			const refused = page.body.refused as Array<{ path: string | null; message: string }>;
			paths.push(...refused.flatMap((item) => (item.message === LEFT_MESSAGE ? [item.path] : [])));
			cursor = page.body.refusedCursor as string | null;
			if (cursor === null) return paths.sort();
		}
		throw new Error("jobs/get did not end");
	}

	/**
	 * Each item that is in Trash on its own in a live folder, outside the delete ids in `skip`.
	 */
	async function read_detached(f: Fixture, skip: Array<string | null>) {
		return await f.t.run(async (ctx) => {
			const nodes = await ctx.db.query("files_nodes").collect();
			const nodeById = new Map(nodes.map((node) => [node._id, node]));
			return nodes.filter(
				(node) =>
					!skip.includes(node.archiveOperationId) &&
					node.parentId !== "root" &&
					nodeById.get(node.parentId)!.archiveOperationId === null,
			);
		});
	}

	test("a second restore waits for repair under the Keep both name", async () => {
		const { f, tree, job, deleteId } = await stop_keep_both();
		// d9 sorts last. Repair has given it a new delete id, but its file still has the old one.
		const branch = await read_node(f, tree.folderIds[9]!);
		expect(branch.path).toBe("/top-2/d9");
		expect(branch.archiveOperationId).not.toBeNull();
		expect(branch.archiveOperationId).not.toBe(deleteId);
		expect((await read_node(f, tree.fileIds[9]!)).archiveOperationId).toBe(deleteId);
		const second = await restore(f, [branch._id]);
		expect(second._nay).toBeUndefined();
		await run_to_end(f, job);
		if (second._yay) await run_to_end(f, second._yay);
		expect((await read_node(f, branch._id)).archiveOperationId).toBeNull();
		expect((await read_node(f, tree.fileIds[9]!)).archiveOperationId, "the file comes back with d9").toBeNull();
	});

	test("jobs/get names every branch a stopped restore left, and no item of an unrelated folder", async () => {
		const { f, key, job, child, deleteId } = await stop_keep_both();
		expect((await run_to_end(f, job)).activity.status).toBe("failed");
		// The child of `/old` keeps the old delete id. It is in Trash on its own, but this job never had it.
		const detached = await read_detached(f, [null, deleteId]);
		expect(detached.length, "the stop leaves many branches, each with its own delete id").toBeGreaterThan(10);
		expect(new Set(detached.map((node) => node.archiveOperationId)).size).toBe(detached.length);
		expect(
			await read_left_paths(f, key.credential, job.activityId),
			"job history names each branch once, and not the child of /old",
		).toEqual(detached.map((node) => node.path).sort());

		const recovered = await restore(f, [detached[0]!._id]);
		if (recovered._yay) await run_to_end(f, recovered._yay);
		expect((await read_node(f, detached[0]!._id)).archiveOperationId).toBeNull();
		expect(await read_node(f, child)).toMatchObject({ path: "/top-2/d1", archiveOperationId: deleteId });
	});

	test("jobs/get names the branches of a later selected item when the first one was refused", async () => {
		const f = await fixture();
		const key = await create_owner_key(f);
		const parentId = await folder(f, "/p");
		const firstId = await folder(f, "/p/a");
		// A selected folder sorts after the items above it, so put both at the same depth.
		const topId = await folder(f, "/q/top");
		for (let index = 0; index < 50; index++) await folder(f, `/q/top/d${index}`);
		await run_to_end(f, (await archive(f, [firstId, topId]))._yay!);
		const deleteId = (await read_node(f, topId)).archiveOperationId;

		const response = await post(f, "/api/v1/files/restore", key.credential, {
			nodes: [firstId, topId].map((nodeId) => ({ nodeId, archiveOperationId: deleteId })),
			requestId: "first-refused",
		});
		const activityId = (response.body.jobIds as Array<Id<"activities">>)[0]!;
		const runId = (await read_activity(f, activityId)).source.id as Id<"files_archive_runs">;
		expect((await f.t.run((ctx) => ctx.db.get("files_archive_runs", runId)))!.restoreRoots[0]!.nodeId).toBe(firstId);
		// The folder of the first item goes to Trash after the request checked it, so the job refuses it.
		await test_run_with_flush(f.t, async (ctx) => {
			await ctx.db.patch("files_nodes", parentId, {
				archiveOperationId: files_archive_operation_id_new(Date.now()),
				archivedPath: "/p",
			});
			await files_trash_entries_db_insert(ctx, (await ctx.db.get("files_nodes", parentId))!);
		});
		for (let count = 0; (await read_node(f, topId)).archiveOperationId !== null; count++) {
			if (count === 5) throw new Error("The folder did not come back");
			await step(f, runId);
		}
		// Lock the live folder before the last children come back, so the job stops.
		await lock({ f, nodeId: topId, locked: true });
		for (let count = 0; (await read_activity(f, activityId)).status !== "stopping"; count++) {
			if (count === 5) throw new Error("The restore did not stop");
			await step(f, runId);
		}
		await lock({ f, nodeId: topId, locked: false });
		expect((await run_to_end(f, { runId, activityId })).activity.status).toBe("failed");

		const run = (await f.t.run((ctx) => ctx.db.get("files_archive_runs", runId)))!;
		expect(run.refusedItems.map((item) => item.refusal.name)).toEqual(["parent_in_trash"]);
		const detached = await read_detached(f, [null, deleteId]);
		expect(detached.length, "the stop leaves branches of the second item").toBeGreaterThan(10);
		expect(await read_left_paths(f, key.credential, activityId)).toEqual(detached.map((node) => node.path).sort());
	});

	const repairs = [
		{ mode: "app", other: "empty" },
		{ mode: "key", other: "child" },
		{ mode: "app", other: "equal" },
	];
	test.each(repairs)(
		"$mode restore that stops partway keeps the $other branch separate when paths overlap after Keep both",
		async ({ mode, other }) => {
			const f = await fixture();
			const member = await add_member(f);
			// 40 folders with a file each, more than one apply step changes. The member edits the restricted
			// `d1` through a share.
			const tree = await seed_tree(f, { name: "top", folderCount: 40, filesPerFolder: 1 });
			const restrictedId = tree.folderIds[1]!;
			await f.asOwner.mutation(api.files_sharing.restrict_node, {
				membershipId: f.db.membershipId,
				nodeId: restrictedId,
			});
			await test_finish_saved_scope_jobs(f.t);
			expect(
				(
					await f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
						membershipId: f.db.membershipId,
						nodeId: restrictedId,
						principal: { kind: "user", userId: member.userId },
						level: "write",
					})
				)._nay,
			).toBeUndefined();
			// Older deletes inside: a file, and a folder with its file. They keep their own stamps.
			for (const nodeId of [tree.fileIds[5]!, tree.folderIds[7]!]) {
				const archived = await archive(f, [nodeId]);
				if (archived._yay) await run_to_end(f, archived._yay);
			}
			const otherTop = await folder(f, "/top-2");
			const otherChild = other === "empty" ? null : await folder(f, "/top-2/d1");
			const archived = await archive(f, [tree.topId, other === "equal" ? otherChild! : otherTop]);
			await run_to_end(f, archived._yay!);
			if (other === "equal") {
				await test_rename_node(f.t, f.asOwner, { membershipId: f.db.membershipId, nodeId: otherTop, path: "/old" });
			}
			const topOperationId = (await read_node(f, tree.topId)).archiveOperationId;
			// A new `/top` makes the restore bring the old one back as `/top-2`.
			await folder(f, "/top");

			let job: { runId: Id<"files_archive_runs">; activityId: Id<"activities"> };
			let credential = null;
			if (mode === "app") {
				job = (
					await member.asUser.mutation(api.files_nodes.unarchive_nodes, {
						membershipId: member.membershipId,
						nodeIds: [tree.topId],
					})
				)._yay!;
			} else {
				await f.t.run((ctx) =>
					quotas_db_ensure(ctx, {
						quotaName: "active_api_credentials",
						userId: member.userId,
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						now: Date.now(),
					}),
				);
				const key = await create_key({ asUser: member.asUser, membershipId: member.membershipId });
				credential = key.credential;
				const response = await post(f, "/api/v1/files/restore", key.credential, {
					paths: ["/top"],
					requestId: "repair",
				});
				const activityId = (response.body.jobIds as Array<Id<"activities">>)[0]!;
				job = { runId: (await read_activity(f, activityId)).source.id as Id<"files_archive_runs">, activityId };
			}
			// The request checked `d1`. Now the member loses its share, so the apply brings back `d0` and then
			// refuses `d1` in the same page.
			await f.t.run(async (ctx) => {
				for (const grant of await ctx.db.query("access_control_permission_grants").collect()) {
					if (grant.resourceId === String(restrictedId) && grant.userId === member.userId)
						await ctx.db.delete("access_control_permission_grants", grant._id);
				}
			});
			for (let count = 0; (await read_activity(f, job.activityId)).status !== "stopping"; count++) {
				if (count === 5) throw new Error("The restore did not stop");
				if ((await read_activity(f, job.activityId)).status === "awaiting_input") {
					const run = (await f.t.run((ctx) => ctx.db.get("files_archive_runs", job.runId)))!;
					expect(
						await member.asUser.mutation(api.files_archive_runs.resolve_conflicts, {
							membershipId: member.membershipId,
							runId: job.runId,
							revision: run.revision,
							choice: "keep_both",
							applyToRemaining: { file: null, folder: null },
						}),
					).toEqual({ _yay: null });
				}
				await step(f, job.runId);
			}
			expect(await read_node(f, tree.folderIds[0]!)).toMatchObject({ archiveOperationId: null, path: "/top-2/d0" });
			expect((await read_node(f, restrictedId)).archiveOperationId).not.toBeNull();

			const read_all = () =>
				f.t.run(async (ctx) => ({
					nodes: await ctx.db.query("files_nodes").collect(),
					entryNodeIds: (await ctx.db.query("files_trash_entries").collect()).map((entry) => entry.nodeId),
					op: await ctx.db
						.query("files_subtree_ops")
						.withIndex("by_archiveRun", (q) => q.eq("archiveRunId", job.runId))
						.unique(),
					mediaRevision: (await ctx.db.query("files_media_validation_versions").first())?.revision ?? 0,
				}));
			const atStop = { ...(await read_all()), progress: (await read_activity(f, job.activityId)).progress };

			// The repair has more items than one step changes. The job keeps its op, so queued jobs still wait.
			await step(f, job.runId);
			expect((await read_all()).op, "the op stays until the repair ends").not.toBeNull();
			// Stop again, as a person and as the deadline. The job goes on with its repair.
			expect(
				await member.asUser.mutation(api.activities.request_stop, {
					membershipId: member.membershipId,
					activityId: job.activityId,
				}),
			).toEqual({ _yay: null });
			await f.t.run((ctx) =>
				files_archive_runs_db_request_stop(ctx, { runId: job.runId, reason: "timeout", now: Date.now() }),
			);
			for (let count = 0; (await read_activity(f, job.activityId)).status === "stopping"; count++) {
				if (count === 10) throw new Error("The ending did not finish");
				await step(f, job.runId);
			}
			const ended = await read_activity(f, job.activityId);
			expect(ended.status).toBe("failed");
			await test_finish_saved_scope_jobs(f.t);
			const atEnd = await read_all();
			expect(atEnd.op).toBeNull();

			const nodeById = new Map(atEnd.nodes.map((node) => [node._id, node]));
			const parent_of = (node: (typeof atEnd.nodes)[number]) =>
				node.parentId === "root" ? null : nodeById.get(node.parentId)!;
			const isOlderDelete = (node: (typeof atEnd.nodes)[number]) =>
				node.archiveOperationId !== null &&
				atStop.nodes.find((old) => old._id === node._id)?.archiveOperationId !== topOperationId;
			expect(
				atEnd.nodes
					.filter(isOlderDelete)
					.map((node) => node.path)
					.sort(),
				"older deletes keep their delete-time paths",
			).toEqual(["/top/d5/f000.md", "/top/d7", "/top/d7/f000.md"]);
			expect(
				atEnd.nodes.flatMap((node) => {
					if (isOlderDelete(node) || node._id === otherChild) return [];
					const parent = parent_of(node);
					const scopeId = node.isRestrictedScopeRoot ? node._id : (parent?.restrictedScopeNodeId ?? null);
					return node.path === `${parent?.path ?? ""}/${node.name}` && node.restrictedScopeNodeId === scopeId
						? []
						: [node.path];
				}),
				"every item gets the path and area of its folder",
			).toEqual([]);
			expect(
				atEnd.nodes.flatMap((node) => {
					if (node.archiveOperationId === null) return [];
					const parent = parent_of(node);
					const isAlone = parent?.archiveOperationId !== node.archiveOperationId;
					return atEnd.entryNodeIds.includes(node._id) === isAlone ? [] : [node.path];
				}),
				"each item left in Trash has a Trash entry only when it is alone",
			).toEqual([]);
			// Paths and areas are derived from the folder, and so are the `ancestor1..12` path fields.
			const derivedFields = new Set([
				"archiveOperationId",
				"path",
				"treePath",
				"pathDepth",
				"restrictedScopeNodeId",
				"parentScopeNodeId",
				"extendedScopeNodeId",
				"parentExtendedScopeNodeId",
				"isPublic",
			]);
			const without_derived = (nodes: typeof atEnd.nodes) =>
				nodes.map((node) =>
					Object.fromEntries(
						Object.entries(node).filter(([field]) => !derivedFields.has(field) && !files_is_ancestor_field(field)),
					),
				);
			expect(without_derived(atEnd.nodes), "the repair changes only delete ids, paths and areas").toEqual(
				without_derived(atStop.nodes),
			);
			expect(ended.progress, "nothing more comes back after the stop").toEqual(atStop.progress);
			expect(atEnd.mediaRevision, "the repair moves the media validation version").toBeGreaterThan(
				atStop.mediaRevision,
			);
			await expect_consistent(f);
			if (credential) {
				const branches = atEnd.nodes.filter(
					(node) =>
						node.archiveOperationId !== null &&
						!isOlderDelete(node) &&
						node._id !== otherChild &&
						parent_of(node)?.archiveOperationId === null,
				);
				// The member cannot open `d1` any more, so its row has no path.
				expect(
					await read_left_paths(f, credential, job.activityId),
					"job history names each branch once, also the two at overlapping paths",
				).toEqual(branches.map((node) => (node._id === restrictedId ? null : node.path)).sort());
			}
			const detached = nodeById.get(restrictedId)!;
			expect(detached.archiveOperationId, "the detached branch has its own delete id").not.toBe(topOperationId);
			expect(nodeById.get(tree.fileIds[1]!)!.archiveOperationId).toBe(detached.archiveOperationId);
			expect(detached.treePath).toBe("/top-2/d1/");
			const sibling = await restore(f, [other === "equal" ? otherChild! : otherTop]);
			if (sibling._yay) {
				const run = (await f.t.run((ctx) => ctx.db.get("files_archive_runs", sibling._yay!.runId)))!;
				await f.asOwner.mutation(api.files_archive_runs.resolve_conflicts, {
					membershipId: f.db.membershipId,
					runId: run._id,
					revision: run.revision,
					choice: "keep_both",
					applyToRemaining: { file: null, folder: null },
				});
				await run_to_end(f, sibling._yay);
			}
			expect((await read_node(f, otherChild ?? otherTop)).archiveOperationId).toBeNull();
			expect(
				(await read_node(f, restrictedId)).archiveOperationId,
				"the other restore leaves d1 in Trash",
			).not.toBeNull();
			const own = await restore(f, [restrictedId]);
			if (own._yay) await run_to_end(f, own._yay);
			expect(await read_node(f, restrictedId)).toMatchObject({ parentId: tree.topId, archiveOperationId: null });
			if (otherChild) expect((await read_node(f, otherChild)).parentId).toBe(otherTop);
		},
	);

	test("a retry answers the same jobs after history cleanup deleted the first job", async () => {
		const f = await fixture();
		const ownerKey = await create_owner_key(f);
		await insert_root_file(f, { name: "x.md", archiveOperationId: crypto.randomUUID() });
		await insert_root_file(f, { name: "y.md", archiveOperationId: crypto.randomUUID() });
		const body = { paths: ["/x.md", "/y.md"], requestId: "two-jobs" };

		const first = await post(f, "/api/v1/files/restore", ownerKey.credential, body);
		expect(first).toEqual({
			status: 200,
			body: { jobIds: [expect.any(String), expect.any(String)], isDone: true, refused: [] },
		});

		// History cleanup deletes each job 7 days after it ends. The jobs run one after another, so the
		// first one can be deleted while the last one still runs.
		const firstJobId = (first.body.jobIds as Array<Id<"activities">>)[0]!;
		const firstRunId = (await read_activity(f, firstJobId)).source.id as Id<"files_archive_runs">;
		await f.t.run(async (ctx) => {
			while (!(await files_archive_runs_db_delete_run_batch(ctx, { runId: firstRunId })).done);
		});
		expect(await post(f, "/api/v1/files/restore", ownerKey.credential, body)).toEqual(first);
	});

	test("the most paths from separate deletes stay well inside the transaction limits", async () => {
		const f = await fixture();
		// A member pays for the access checks the owner skips.
		const member = await add_member(f);
		await f.t.run((ctx) =>
			quotas_db_ensure(ctx, {
				quotaName: "active_api_credentials",
				userId: member.userId,
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				now: Date.now(),
			}),
		);
		const memberKey = await create_key({ asUser: member.asUser, membershipId: member.membershipId });
		// Each path comes from its own delete, so each one starts its own job.
		const paths = [];
		for (let index = 0; index < 101; index++) {
			const name = `m${String(index).padStart(3, "0")}.md`;
			await insert_root_file(f, { name, archiveOperationId: crypto.randomUUID() });
			paths.push(`/${name}`);
		}

		expect(await post(f, "/api/v1/files/restore", memberKey.credential, { paths, requestId: "too-many" })).toEqual({
			status: 400,
			body: {
				message: "Restore at most 100 items at once. Split the list into several calls.",
				errorCode: "invalid_input",
			},
		});

		let databaseQueries = 0;
		test_spy_handler(restore_items, async (handler, ctx, args) => {
			const result = await handler(ctx, args);
			databaseQueries = (await ctx.meta.getTransactionMetrics()).databaseQueries.used;
			return result;
		});
		const response = await post(f, "/api/v1/files/restore", memberKey.credential, {
			paths: paths.slice(0, 100),
			requestId: "most",
		});
		vi.restoreAllMocks();
		expect(response).toMatchObject({ status: 200, body: { refused: [] } });
		expect(response.body.jobIds).toHaveLength(100);
		// Restricted folders cost more access reads per path, so keep half of the 4,096 query limit free.
		expect(databaseQueries).toBeGreaterThan(0);
		expect(databaseQueries).toBeLessThan(4096 / 2);
	});

	test("restores one of several deleted items at one path by its node id", async () => {
		const f = await fixture();
		const ownerKey = await create_owner_key(f);
		const firstDelete = crypto.randomUUID();
		const secondDelete = crypto.randomUUID();
		const firstId = await insert_root_file(f, { name: "same.md", archiveOperationId: firstDelete });
		const secondId = await insert_root_file(f, { name: "same.md", archiveOperationId: secondDelete });
		const siblingId = await insert_root_file(f, { name: "same.md", archiveOperationId: firstDelete });

		expect(
			await post(f, "/api/v1/files/restore", ownerKey.credential, {
				nodes: [
					{ nodeId: firstId, archiveOperationId: firstDelete },
					// Listed before a later delete or restore changed it.
					{ nodeId: secondId, archiveOperationId: firstDelete },
					{ nodeId: "missing", archiveOperationId: firstDelete },
				],
				requestId: "by-id",
			}),
		).toEqual({
			status: 200,
			body: {
				jobIds: [expect.any(String)],
				isDone: true,
				refused: [
					{
						nodeId: secondId,
						path: "/same.md",
						message: "This Trash item changed. List the Trash and pick it again.",
						errorCode: "conflict",
					},
					{ nodeId: "missing", path: null, message: "Not found", errorCode: "not_found" },
				],
			},
		});
		expect((await read_node(f, firstId)).archiveOperationId).toBeNull();
		expect((await read_node(f, secondId)).archiveOperationId).toBe(secondDelete);
		expect(
			(await read_node(f, siblingId)).archiveOperationId,
			"an equal-path sibling from the same delete stays in Trash",
		).toBe(firstDelete);

		const nodes = [{ nodeId: secondId, archiveOperationId: secondDelete }];
		expect(
			await post(f, "/api/v1/files/restore", ownerKey.credential, { nodes: [...nodes, ...nodes], requestId: "twice" }),
		).toEqual({
			status: 400,
			body: { message: "Duplicate node in batch", errorCode: "invalid_input", nodeId: secondId },
		});
		expect(
			await post(f, "/api/v1/files/restore", ownerKey.credential, { paths: ["/same.md"], nodes, requestId: "both" }),
		).toEqual({ status: 400, body: { message: "Send either paths or nodes.", errorCode: "invalid_input" } });
	});

	test("a locked node answers Permission denied whether its Trash stamp changed or not", async () => {
		const f = await fixture();
		const archiveOperationId = crypto.randomUUID();
		const lockedIds = [];
		for (const name of ["a.md", "b.md"]) {
			const lockedId = await insert_root_file(f, { name, archiveOperationId });
			// Only a folder can be restricted.
			await f.t.run((ctx) =>
				ctx.db.patch("files_nodes", lockedId, {
					kind: "folder",
					treePath: `/${name}/`,
					restrictedScopeNodeId: lockedId,
					isRestrictedScopeRoot: true,
					parentScopeNodeId: null,
				}),
			);
			lockedIds.push(lockedId);
		}
		const member = await add_member(f);
		await f.t.run((ctx) =>
			quotas_db_ensure(ctx, {
				quotaName: "active_api_credentials",
				userId: member.userId,
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				now: Date.now(),
			}),
		);
		const memberKey = await create_key({ asUser: member.asUser, membershipId: member.membershipId });

		expect(
			await post(f, "/api/v1/files/restore", memberKey.credential, {
				nodes: [
					{ nodeId: lockedIds[0], archiveOperationId },
					{ nodeId: lockedIds[1], archiveOperationId: "stale" },
				],
				dryRun: true,
			}),
		).toMatchObject({
			status: 200,
			body: {
				refused: [
					{ nodeId: lockedIds[0], path: null, message: "Permission denied" },
					{ nodeId: lockedIds[1], path: null, message: "Permission denied" },
				],
				jobs: [],
			},
		});
	});

	test("an account key follows its private space after a rename", async () => {
		const f = await fixture();
		const ownerKey = await create_owner_key(f);
		const sharedId = await create_space(f, "shared");
		const accountKey = await create_account_key(f, sharedId, "write");
		const itemId = await folder(f, "/shared/item");
		expect(await archive(f, [itemId])).toEqual({ _yay: null });
		expect(
			(await test_rename_node(f.t, f.asOwner, { membershipId: f.db.membershipId, nodeId: sharedId, path: "/renamed" }))
				._nay,
		).toBeUndefined();
		await folder(f, "/shared");
		const body = {
			nodes: [{ nodeId: itemId, archiveOperationId: (await read_node(f, itemId)).archiveOperationId! }],
			dryRun: true,
		};

		expect(await post(f, "/api/v1/files/restore", accountKey.credential, body)).toMatchObject({
			status: 200,
			body: { refused: [] },
		});
		expect(
			await post(f, "/api/v1/files/restore", ownerKey.credential, body),
			"the person can write there",
		).toMatchObject({ status: 200, body: { refused: [] } });
	});

	test("a dry run says what the restore would do and saves nothing", async () => {
		const f = await fixture();
		const ownerKey = await create_owner_key(f);
		const archivedId = await insert_root_file(f, { name: "clash.md", archiveOperationId: crypto.randomUUID() });
		await insert_root_file(f, { name: "clash.md", archiveOperationId: null });
		const count_saved = () =>
			f.t.run(async (ctx) => ({
				runs: (await ctx.db.query("files_archive_runs").collect()).length,
				activities: (await ctx.db.query("activities").collect()).length,
			}));
		const before = await count_saved();

		const preview = await post(f, "/api/v1/files/restore", ownerKey.credential, {
			paths: ["/clash.md", "/gone.md"],
			dryRun: true,
		});
		expect(await read_node(f, archivedId)).toMatchObject({ name: "clash.md", archiveOperationId: expect.any(String) });
		expect(await count_saved()).toEqual(before);
		expect(preview).toEqual({
			status: 200,
			body: {
				dryRun: true,
				complete: true,
				refused: [{ path: "/gone.md", message: "Not found", errorCode: "not_found" }],
				jobs: [
					expect.objectContaining({
						kind: "restore",
						status: "succeeded",
						renamed: [{ path: "/clash.md", newPath: "/clash-2.md" }],
						hasMoreItems: false,
					}),
				],
			},
		});

		expect(
			await post(f, "/api/v1/files/restore", ownerKey.credential, {
				paths: ["/clash.md"],
				dryRun: true,
				requestId: "preview",
			}),
		).toEqual({ status: 400, body: { message: "A dry run takes no requestId.", errorCode: "invalid_input" } });
		expect(await post(f, "/api/v1/files/restore", ownerKey.credential, { paths: ["/clash.md"] })).toEqual({
			status: 400,
			body: { message: "requestId is required.", errorCode: "invalid_input" },
		});
	});
});

describe("files/trash/list", () => {
	/**
	 * Give Trash entries to seeded items, like the step that moves an item to Trash on its own does.
	 */
	async function insert_entries(f: Fixture, nodeIds: Array<Id<"files_nodes">>) {
		await f.t.run(async (ctx) => {
			for (const nodeId of nodeIds) {
				const node = (await ctx.db.get("files_nodes", nodeId))!;
				await files_trash_entries_db_insert(ctx, node);
			}
		});
	}

	/**
	 * `/team` is a restricted folder in Trash, with its entry, and `/team/inside.md` from the same delete.
	 */
	async function insert_restricted_team(f: Fixture, archiveOperationId: string) {
		const teamId = await insert_root_file(f, { name: "team", archiveOperationId });
		await f.t.run(async (ctx) => {
			await ctx.db.patch("files_nodes", teamId, {
				kind: "folder",
				treePath: "/team/",
				restrictedScopeNodeId: teamId,
				isRestrictedScopeRoot: true,
				parentScopeNodeId: null,
			});
			const team = (await ctx.db.get("files_nodes", teamId))!;
			await files_trash_entries_db_insert(ctx, team);
			await ctx.db.insert("files_nodes", {
				...test_mocks.files.base(),
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				createdBy: f.db.userId,
				updatedBy: f.db.userId,
				parentId: teamId,
				name: "inside.md",
				sortName: files_sort_text_key("inside.md"),
				kind: "file",
				path: "/team/inside.md",
				treePath: "/team/inside.md",
				pathDepth: 2,
				restrictedScopeNodeId: teamId,
				archiveOperationId,
				archivedPath: "/team/inside.md",
			});
		});
		return teamId;
	}

	test("lists the root Trash entries, newest delete first, and ends with a null cursor", async () => {
		const f = await fixture();
		const ownerKey = await create_owner_key(f);
		const olderDelete = files_archive_operation_id_new(1_000);
		const newerDelete = files_archive_operation_id_new(2_000);
		const oldId = await insert_root_file(f, { name: "old.md", archiveOperationId: olderDelete });
		// Two items of one delete at one path.
		const firstSameId = await insert_root_file(f, { name: "same.md", archiveOperationId: newerDelete });
		const secondSameId = await insert_root_file(f, { name: "same.md", archiveOperationId: newerDelete });
		await insert_entries(f, [oldId, firstSameId, secondSameId]);
		const teamId = await insert_restricted_team(f, newerDelete);
		// Active files are in the same index, but outside the Trash range.
		for (const name of ["a.md", "b.md", "c.md"]) await insert_root_file(f, { name, archiveOperationId: null });

		const pages = [];
		let cursor: unknown = null;
		do {
			const response = await post(f, "/api/v1/files/trash/list", ownerKey.credential, { limit: 2, cursor });
			expect(response.status).toBe(200);
			pages.push(response.body);
			cursor = response.body.cursor;
		} while (pages.at(-1)!.isDone === false);

		expect(pages[0]!.items).toHaveLength(2);
		expect(pages.slice(0, -1).every((page) => typeof page.cursor === "string" && page.cursor !== "")).toBe(true);
		expect(pages.at(-1)!.cursor).toBeNull();
		expect(pages.flatMap((page) => page.items as Array<Record<string, unknown>>)).toEqual([
			// Inside one delete, items come by path. Two items with the same path come in the order they
			// were made, and a page break between them skips neither.
			expect.objectContaining({
				path: "/same.md",
				nodeId: firstSameId,
				archiveOperationId: newerDelete,
				operationAt: 2_000,
				changedBy: f.db.userId,
				top: true,
			}),
			expect.objectContaining({ path: "/same.md", nodeId: secondSameId, archiveOperationId: newerDelete, top: true }),
			// The restricted folder lists in the root.
			expect.objectContaining({ path: "/team", kind: "folder", locked: false, top: true, nodeId: teamId }),
			expect.objectContaining({ path: "/old.md", archiveOperationId: olderDelete, operationAt: 1_000 }),
		]);

		expect(await post(f, "/api/v1/files/trash/list", ownerKey.credential, { folderNodeId: teamId })).toEqual({
			status: 409,
			body: { message: "This folder is in Trash. Restore it first.", errorCode: "folder_in_trash" },
		});
		const all = await post(f, "/api/v1/files/trash/list", ownerKey.credential, { all: true });
		expect(all.body.items).toHaveLength(4);
		for (const body of [
			{ cursor: "" },
			{ cursor: pages[0]!.cursor, folderNodeId: teamId },
			{ cursor: pages[0]!.cursor, all: true },
		]) {
			expect(await post(f, "/api/v1/files/trash/list", ownerKey.credential, body)).toEqual({
				status: 400,
				body: { message: "This Trash cursor changed. Start a new page.", errorCode: "invalid_cursor" },
			});
		}
		const message = "areaNodeId was removed. Use folderNodeId.";
		expect(await post(f, "/api/v1/files/trash/list", ownerKey.credential, { areaNodeId: null })).toEqual({
			status: 400,
			body: { message, errorCode: "invalid_input" },
		});
		expect(await post(f, "/api/v1/files/trash/areas", ownerKey.credential, {})).toMatchObject({
			status: 410,
			body: { message },
		});
	});

	test("a published Move shows its new place and Trash stamp before cleanup, and restore by node accepts it", async () => {
		const f = await fixture();
		const ownerKey = await create_owner_key(f);
		const oldDelete = files_archive_operation_id_new(1_000);
		const newDelete = files_archive_operation_id_new(2_000);
		const nodeId = await insert_root_file(f, { name: "old.md", archiveOperationId: oldDelete });
		await insert_entries(f, [nodeId]);
		// The Move's after view has a new path and Trash stamp. Its cleanup has not rewritten the node doc yet.
		await f.t.run(async (ctx) => {
			const cohortId = await test_db_hold_move_slot(ctx, f.db);
			const {
				_id,
				_creationTime,
				createdBy: _createdBy,
				readOnly: _readOnly,
				readOnlyDecisionId: _readOnlyDecisionId,
				moveCohortId: _moveCohortId,
				scopeOpId: _scopeOpId,
				...header
			} = (await ctx.db.get("files_nodes", nodeId))!;
			const place = {
				...header,
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				cohortId,
				nodeId,
				nodeCreationTime: _creationTime,
				contentId: null,
			};
			await ctx.db.insert("files_saved_places", { ...place, view: "before" });
			await ctx.db.insert("files_saved_places", {
				...place,
				view: "after",
				name: "moved.md",
				sortName: files_sort_text_key("moved.md"),
				path: "/moved.md",
				treePath: "/moved.md",
				archiveOperationId: newDelete,
			});
			await ctx.db.patch("files_nodes", nodeId, { moveCohortId: cohortId });
			await ctx.db.patch("files_move_cohorts", cohortId, { visibleView: "after", publishedAt: Date.now() });
			const slot = (await ctx.db
				.query("files_move_workspace_slots")
				.withIndex("by_workspace", (q) =>
					q.eq("organizationId", f.db.organizationId).eq("workspaceId", f.db.workspaceId),
				)
				.unique())!;
			await ctx.db.patch("files_move_workspace_slots", slot._id, { visibleView: "after" });
		});

		expect(await post(f, "/api/v1/files/trash/list", ownerKey.credential, {})).toMatchObject({
			status: 200,
			body: { items: [expect.objectContaining({ nodeId, path: "/moved.md", archiveOperationId: newDelete })] },
		});
		expect(
			await post(f, "/api/v1/files/restore", ownerKey.credential, {
				nodes: [{ nodeId, archiveOperationId: newDelete }],
				dryRun: true,
			}),
		).toMatchObject({ status: 200, body: { refused: [] } });
	});

	test("a guest key lists a readable space's Trash until removal, without General or all", async () => {
		const f = await fixture();
		const folderNodeId = await create_space(f, "shared");
		const item = await folder(f, "/shared/deleted");
		expect(await archive(f, [item])).toEqual({ _yay: null });
		const member = await add_member(f);
		const { organizationId, workspaceId } = f.db;
		const { userId } = member;
		await f.t.run((ctx) =>
			quotas_db_ensure(ctx, {
				quotaName: "active_api_credentials",
				userId,
				organizationId,
				workspaceId,
				now: Date.now(),
			}),
		);
		const key = await create_key(member);
		expect(
			await f.asOwner.mutation(api.access_control.set_user_role, { organizationId, workspaceId, userId, role: null }),
		).toEqual({ _yay: null });
		const set = (level: "read" | null) =>
			f.asOwner.mutation(api.files_sharing.set_space_member, {
				membershipId: f.db.membershipId,
				nodeId: folderNodeId,
				userId,
				level,
			});
		const list = (body: { folderNodeId?: string; all?: boolean }) =>
			post(f, "/api/v1/files/trash/list", key.credential, body);
		expect(await set("read")).toEqual({ _yay: null });
		expect((await list({})).status).toBe(403);
		expect((await list({ all: true })).status).toBe(403);
		expect(await list({ folderNodeId })).toMatchObject({
			status: 200,
			body: { items: [{ nodeId: item, path: "/shared/deleted" }] },
		});
		expect(await set(null)).toEqual({ _yay: null });
		expect((await list({ folderNodeId })).status).toBe(403);
	});

	test("an account key in one private space lists that space's Trash, and gets 403 for root and all", async () => {
		const f = await fixture();
		const sharedId = await create_space(f, "shared");
		const otherId = await folder(f, "/other");
		const accountKey = await create_account_key(f, sharedId, "read");
		// Five deletes directly inside the space. More items in Trash outside it and more active items inside
		// it than one page, and an item in Trash one level down.
		const itemIds = [];
		for (const name of ["a", "b", "c", "d", "e"]) itemIds.push(await folder(f, `/shared/${name}`));
		for (const name of ["x", "y", "z"]) await folder(f, `/shared/live-${name}`);
		const elsewhereIds = [await folder(f, "/shared/sub/deeper")];
		for (const name of ["o1", "o2", "o3"]) elsewhereIds.push(await folder(f, `/other/${name}`));
		for (const nodeId of [...itemIds, ...elsewhereIds]) {
			// Each delete gets a later time and room in the rate bucket.
			vi.advanceTimersByTime(60_000);
			expect(await archive(f, [nodeId])).toEqual({ _yay: null });
		}

		for (const body of [{}, { all: true }]) {
			expect(await post(f, "/api/v1/files/trash/list", accountKey.credential, body)).toEqual({
				status: 403,
				body: { message: "Permission denied", errorCode: "permission_denied" },
			});
		}
		const pages = [];
		let cursor: unknown = null;
		do {
			const response = await post(f, "/api/v1/files/trash/list", accountKey.credential, {
				folderNodeId: sharedId,
				limit: 2,
				cursor,
			});
			expect(response.status).toBe(200);
			pages.push(response.body);
			cursor = response.body.cursor;
		} while (pages.at(-1)!.isDone === false);
		const [a, b, c, d, e] = itemIds;
		expect(
			pages.map((page) => (page.items as Array<{ nodeId: string }>).map((item) => item.nodeId)),
			"full pages, newest delete first, and only the items directly inside the folder",
		).toEqual([[e, d], [c, b], [a]]);
		expect(pages[0]!.items, "the account sees who changed the item, like a person").toEqual(
			expect.arrayContaining([
				expect.objectContaining({ path: "/shared/e", locked: false, top: true, changedBy: f.db.userId }),
			]),
		);
		expect(await post(f, "/api/v1/files/trash/list", accountKey.credential, { folderNodeId: otherId })).toEqual({
			status: 403,
			body: { message: "Permission denied", errorCode: "permission_denied" },
		});
	});

	test("shows a restricted folder the member cannot open as a locked row", async () => {
		const f = await fixture();
		const teamId = await insert_restricted_team(f, files_archive_operation_id_new(1_000));
		const member = await add_member(f);
		await f.t.run((ctx) =>
			quotas_db_ensure(ctx, {
				quotaName: "active_api_credentials",
				userId: member.userId,
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				now: Date.now(),
			}),
		);
		const memberKey = await create_key({ asUser: member.asUser, membershipId: member.membershipId });

		expect(await post(f, "/api/v1/files/trash/list", memberKey.credential, {})).toMatchObject({
			status: 200,
			body: {
				items: [expect.objectContaining({ path: null, name: "team", locked: true, changedBy: null })],
				cursor: null,
				isDone: true,
			},
		});
		expect(await post(f, "/api/v1/files/trash/list", memberKey.credential, { folderNodeId: teamId })).toEqual({
			status: 403,
			body: { message: "Permission denied", errorCode: "permission_denied" },
		});
	});

	test("after an unrestrict, Trash items stay in their folder", async () => {
		const f = await fixture();
		const ownerKey = await create_owner_key(f);
		const restrictedId = await folder(f, "/r");
		const set_restricted = async (restricted: boolean) =>
			expect(
				await f.asOwner.mutation(restricted ? api.files_sharing.restrict_node : api.files_sharing.unrestrict_node, {
					membershipId: f.db.membershipId,
					nodeId: restrictedId,
				}),
			).toEqual({ _yay: null });
		const listed = async (folderNodeId: Id<"files_nodes"> | null) => {
			const response = await post(
				f,
				"/api/v1/files/trash/list",
				ownerKey.credential,
				folderNodeId ? { folderNodeId } : {},
			);
			expect(response.status).toBe(200);
			return (response.body.items as Array<{ path: string }>).map((item) => item.path);
		};
		await set_restricted(true);
		const itemId = await folder(f, "/r/x");
		expect(await archive(f, [itemId])).toEqual({ _yay: null });
		expect(await listed(restrictedId)).toEqual(["/r/x"]);

		await set_restricted(false);
		expect((await read_node(f, itemId)).restrictedScopeNodeId).toBeNull();
		expect(await listed(null)).toEqual([]);
		expect(await listed(restrictedId)).toEqual(["/r/x"]);
	});
});

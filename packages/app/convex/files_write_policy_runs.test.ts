import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { access_control_db_ensure_role_assignment } from "./access_control.ts";
import { activities_is_active } from "./activities_db.ts";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import {
	test_convex,
	test_rename_node,
	test_mocks,
	test_mocks_fill_db_with,
	test_run_with_flush,
} from "./setup.test.ts";

// Scheduled steps never run on their own under fake timers. Each test drives `advance` itself.
// Move the clock with `vi.setSystemTime`. `vi.advanceTimersByTime` would also run the scheduled step.
beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

async function fixture(transactionLimits: NonNullable<Parameters<typeof test_convex>[0]>["transactionLimits"] = true) {
	const t = test_convex({ transactionLimits });
	const db = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
	const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
	const member = await t.run(async (ctx) => {
		const userId = await ctx.db.insert("users", { clerkUserId: "policy-run-member" });
		const membershipId = await ctx.db.insert("organizations_workspaces_users", {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId,
			active: true,
			pendingOrganizationRemoval: false,
			updatedAt: Date.now(),
			displayName: "",
			sortDisplayName: "",
		});
		await access_control_db_ensure_role_assignment(ctx, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId,
			role: "admin",
			now: Date.now(),
		});
		return { userId, membershipId };
	});
	const asMember = t.withIdentity({ issuer: "https://clerk.test", external_id: member.userId });
	return { t, db, asOwner, member, asMember };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function folder(f: Fixture, path: string) {
	const created = await f.t.mutation(internal.files_nodes.create_folder_node_by_path, {
		organizationId: f.db.organizationId,
		workspaceId: f.db.workspaceId,
		userId: f.db.userId,
		path,
	});
	if (created._nay) throw new Error(created._nay.message);
	return created._yay.nodeId;
}

async function demote_to_viewer(f: Fixture) {
	expect(
		await f.asOwner.mutation(api.access_control.set_user_role, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			userId: f.member.userId,
			role: "viewer",
		}),
	).toEqual({ _yay: null });
}

async function start_as_member(f: Fixture, nodeId: Id<"files_nodes">) {
	const started = await f.asMember.mutation(api.files_write_policy_runs.start, {
		membershipId: f.member.membershipId,
		nodeId,
		targetReadOnly: true,
	});
	if (started._nay) throw new Error(started._nay.message);
	return started._yay.activityId;
}

async function read_activity(f: Fixture, activityId: Id<"activities">) {
	const activity = await f.t.run((ctx) => ctx.db.get("activities", activityId));
	if (activity?.source.kind !== "files_write_policy_run") throw new Error("Missing protection activity");
	return { ...activity, source: activity.source };
}

async function step(f: Fixture, activityId: Id<"activities">) {
	const activity = await read_activity(f, activityId);
	await f.t.mutation(internal.files_write_policy_runs.advance, { runId: activity.source.id });
	return await read_activity(f, activityId);
}

async function run_to_end(f: Fixture, activityId: Id<"activities">) {
	for (let count = 0; count < 100; count++) {
		const activity = await step(f, activityId);
		if (!activities_is_active(activity.status)) return activity;
	}
	throw new Error("The protection job did not finish");
}

async function read_only(f: Fixture, nodeId: Id<"files_nodes">) {
	return (await f.t.run((ctx) => ctx.db.get("files_nodes", nodeId)))?.readOnly;
}

function progress_of(activity: Doc<"activities">) {
	const { completed, skipped, blocked, discovered, total } = activity.progress!;
	return { completed, skipped, blocked, discovered, total };
}

describe("start", () => {
	test("queues one private job with no names, then the first step marks it running", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		await folder(f, "/box/a");

		const activityId = await start_as_member(f, box);
		const queued = await read_activity(f, activityId);
		expect(queued).toMatchObject({
			status: "queued",
			visibility: "requester",
			feedVisible: true,
			title: "Make folder contents Read-only",
			targets: [],
			resultKind: "saved",
			userId: f.member.userId,
			membershipId: f.member.membershipId,
		});
		expect(queued.startedAt).toBeUndefined();

		expect(await f.t.run((ctx) => ctx.db.get("files_write_policy_runs", queued.source.id))).toMatchObject({
			folderId: box,
			folderTreePath: "/box/",
			cursor: null,
		});

		vi.setSystemTime(Date.now() + 1000);
		const finished = await step(f, activityId);
		expect(finished.startedAt).toBe(Date.now());
		expect(finished.status).toBe("succeeded");
	});

	test("refuses a second job while the first is still running", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		const other = await folder(f, "/other");
		await start_as_member(f, box);

		const second = await f.asMember.mutation(api.files_write_policy_runs.start, {
			membershipId: f.member.membershipId,
			nodeId: other,
			targetReadOnly: false,
		});
		expect(second._nay?.message).toBe("Another protection update is still running.");
	});

	test("refuses a person who cannot edit the folder and writes nothing", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		await demote_to_viewer(f);

		const refused = await f.asMember.mutation(api.files_write_policy_runs.start, {
			membershipId: f.member.membershipId,
			nodeId: box,
			targetReadOnly: true,
		});
		expect(refused._nay?.message).toBe("Permission denied");
		expect(await f.t.run((ctx) => ctx.db.query("files_write_policy_runs").collect())).toEqual([]);
	});

	test("refuses a new job while a data reset deletes the workspace files", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		await f.t.run((ctx) =>
			ctx.db.patch("organizations_workspaces", f.db.workspaceId, { pluginDataPurgeStartedAt: Date.now() }),
		);

		const refused = await f.asMember.mutation(api.files_write_policy_runs.start, {
			membershipId: f.member.membershipId,
			nodeId: box,
			targetReadOnly: true,
		});
		expect(refused._nay?.message).toBe("Permission denied");
		expect(await f.t.run((ctx) => ctx.db.query("files_write_policy_runs").collect())).toEqual([]);
	});
});

describe("advance", () => {
	test("updates 120 items in three steps of 50 and leaves archived items and the folder alone", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		const ids: Id<"files_nodes">[] = [];
		for (let index = 0; index < 120; index++) ids.push(await folder(f, `/box/c${String(index).padStart(3, "0")}`));
		const archived = await folder(f, "/box/zz-archived");
		expect(
			await f.asOwner.mutation(api.files_nodes.archive_nodes, { membershipId: f.db.membershipId, nodeIds: [archived] }),
		).toEqual({ _yay: null });
		// One item already has the rule. It is counted as skipped.
		expect(
			await f.asOwner.mutation(api.files_nodes.read_only_set, {
				membershipId: f.db.membershipId,
				nodeId: ids[7]!,
				readOnly: true,
			}),
		).toEqual({ _yay: null });

		const activityId = await start_as_member(f, box);
		expect(progress_of(await step(f, activityId))).toEqual({
			completed: 49,
			skipped: 1,
			blocked: 0,
			discovered: 50,
			total: null,
		});
		expect(progress_of(await step(f, activityId))).toMatchObject({ discovered: 100, total: null });
		const finished = await step(f, activityId);
		expect(finished.status).toBe("succeeded");
		expect(progress_of(finished)).toEqual({ completed: 119, skipped: 1, blocked: 0, discovered: 120, total: 120 });

		for (const id of ids) expect(await read_only(f, id)).toBe(true);
		expect(await read_only(f, archived)).toBe(false);
		expect(await read_only(f, box)).toBe(false);
	});

	test("unlocking contents clears each child's own rule", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		const first = await folder(f, "/box/first");
		const second = await folder(f, "/box/second");
		for (const nodeId of [first, second])
			expect(
				await f.asOwner.mutation(api.files_nodes.read_only_set, {
					membershipId: f.db.membershipId,
					nodeId,
					readOnly: true,
				}),
			).toEqual({ _yay: null });

		const started = await f.asOwner.mutation(api.files_write_policy_runs.start, {
			membershipId: f.db.membershipId,
			nodeId: box,
			targetReadOnly: false,
		});
		if (started._nay) throw new Error(started._nay.message);
		expect((await run_to_end(f, started._yay.activityId)).status).toBe("succeeded");
		expect(await read_only(f, first)).toBe(false);
		expect(await read_only(f, second)).toBe(false);
	});

	test("updates a file whose path is the first path after a page of folders", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		for (let index = 0; index < 49; index++) await folder(f, `/box/a${String(index).padStart(3, "0")}`);
		await folder(f, "/box/b");
		const boundFile = await test_run_with_flush(f.t, (ctx) =>
			ctx.db.insert("files_nodes", {
				...test_mocks.files.base(),
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				createdBy: f.db.userId,
				updatedBy: f.db.userId,
				parentId: box,
				name: "b0",
				kind: "file",
				path: "/box/b0",
				treePath: "/box/b0",
				pathDepth: 2,
			}),
		);

		const finished = await run_to_end(f, await start_as_member(f, box));
		expect(progress_of(finished)).toEqual({ completed: 51, skipped: 0, blocked: 0, discovered: 51, total: 51 });
		expect(await read_only(f, boundFile)).toBe(true);
	});

	test("stops at the next step when the person loses edit access to the folder", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		const ids: Id<"files_nodes">[] = [];
		for (let index = 0; index < 60; index++) ids.push(await folder(f, `/box/c${String(index).padStart(3, "0")}`));

		const activityId = await start_as_member(f, box);
		await step(f, activityId);
		await demote_to_viewer(f);

		const failed = await step(f, activityId);
		expect(failed).toMatchObject({
			status: "failed",
			errorMessage: "You can no longer change this folder's protection.",
		});
		expect(progress_of(failed)).toMatchObject({ completed: 50 });
		expect(await read_only(f, ids[49]!)).toBe(true);
		expect(await read_only(f, ids[50]!)).toBe(false);
	});

	test("stops at the next step after a leave and re-join", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		const ids: Id<"files_nodes">[] = [];
		for (let index = 0; index < 60; index++) ids.push(await folder(f, `/box/c${String(index).padStart(3, "0")}`));

		const activityId = await start_as_member(f, box);
		await step(f, activityId);
		// A new membership doc replaces the old one, like a leave and a new invite.
		await f.t.run(async (ctx) => {
			await ctx.db.patch("organizations_workspaces_users", f.member.membershipId, { active: false });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				userId: f.member.userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await organizations_membership_lifetimes_db_ensure(
				ctx,
				(await ctx.db.get("organizations_workspaces_users", membershipId))!,
			);
		});

		const failed = await step(f, activityId);
		expect(failed).toMatchObject({
			status: "failed",
			errorMessage: "You can no longer change this folder's protection.",
		});
		expect(await read_only(f, ids[50]!)).toBe(false);
	});

	test("stops when the folder moves during the job", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		const ids: Id<"files_nodes">[] = [];
		for (let index = 0; index < 60; index++) ids.push(await folder(f, `/box/c${String(index).padStart(3, "0")}`));

		const activityId = await start_as_member(f, box);
		await step(f, activityId);
		expect(
			await test_rename_node(f.t, f.asOwner, {
				membershipId: f.db.membershipId,
				nodeId: box,
				path: "moved",
			}),
		).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });

		expect(await step(f, activityId)).toMatchObject({
			status: "failed",
			errorMessage: "The folder moved or went to Trash during the update. Run it again.",
		});
		expect(await read_only(f, ids[50]!)).toBe(false);
	});

	test("stops when the folder is archived during the job", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		for (let index = 0; index < 60; index++) await folder(f, `/box/c${String(index).padStart(3, "0")}`);

		// Use the Editable rule. Read-only children would block the archive itself.
		const started = await f.asMember.mutation(api.files_write_policy_runs.start, {
			membershipId: f.member.membershipId,
			nodeId: box,
			targetReadOnly: false,
		});
		if (started._nay) throw new Error(started._nay.message);
		const activityId = started._yay.activityId;
		expect(progress_of(await step(f, activityId))).toMatchObject({ skipped: 50 });
		expect(
			await f.asOwner.mutation(api.files_nodes.archive_nodes, { membershipId: f.db.membershipId, nodeIds: [box] }),
		).toMatchObject({ _yay: { waitingNodeIds: [] } });

		const failed = await step(f, activityId);
		expect(failed).toMatchObject({
			status: "failed",
			errorMessage: "The folder moved or went to Trash during the update. Run it again.",
		});
		expect(progress_of(failed)).toMatchObject({ skipped: 50, total: null });
	});

	test("Stop cancels the job and later steps write nothing", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		const ids: Id<"files_nodes">[] = [];
		for (let index = 0; index < 60; index++) ids.push(await folder(f, `/box/c${String(index).padStart(3, "0")}`));

		const activityId = await start_as_member(f, box);
		await step(f, activityId);
		expect(
			await f.asMember.mutation(api.activities.request_stop, { membershipId: f.member.membershipId, activityId }),
		).toEqual({ _yay: null });

		const stopped = await step(f, activityId);
		expect(stopped).toMatchObject({ status: "canceled", errorMessage: null });
		expect(progress_of(stopped)).toMatchObject({ completed: 50, total: null });
		expect(await read_only(f, ids[49]!)).toBe(true);
		expect(await read_only(f, ids[50]!)).toBe(false);
	});

	test("a job that keeps making progress may run longer than the idle limit", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		for (let index = 0; index < 120; index++) await folder(f, `/box/c${String(index).padStart(3, "0")}`);

		const activityId = await start_as_member(f, box);
		for (let count = 0; count < 2; count++) {
			await step(f, activityId);
			vi.setSystemTime(Date.now() + 20 * 60 * 1000);
		}
		expect((await step(f, activityId)).status).toBe("succeeded");
	});

	test("times out when no step ran for 30 minutes", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		for (let index = 0; index < 60; index++) await folder(f, `/box/c${String(index).padStart(3, "0")}`);

		const activityId = await start_as_member(f, box);
		await step(f, activityId);
		vi.setSystemTime(Date.now() + 30 * 60 * 1000);
		expect(await step(f, activityId)).toMatchObject({
			status: "timed_out",
			errorMessage: "The protection update reached its time limit.",
		});
	});

	test("the deadline cron times out a job whose step never ran", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		const child = await folder(f, "/box/a");

		const activityId = await start_as_member(f, box);
		await f.t.mutation(internal.activities.recover_expired, {
			_test_now: Date.now() + 30 * 60 * 1000,
			_test_disableReschedule: true,
		});
		expect(await read_activity(f, activityId)).toMatchObject({
			status: "timed_out",
			errorMessage: "The protection update reached its time limit.",
		});
		expect((await step(f, activityId)).status).toBe("timed_out");
		expect(await read_only(f, child)).toBe(false);
	});
});

describe("files_write_policy_runs_db_delete_run_batch", () => {
	test("history cleanup deletes the run with its Activity", async () => {
		const f = await fixture();
		const box = await folder(f, "/box");
		const activityId = await start_as_member(f, box);
		const finished = await run_to_end(f, activityId);

		await f.t.mutation(internal.activities.cleanup_history, {
			_test_now: finished.expiresAt! + 1,
			_test_disableReschedule: true,
		});
		expect(await f.t.run((ctx) => ctx.db.get("activities", activityId))).toBeNull();
		expect(await f.t.run((ctx) => ctx.db.get("files_write_policy_runs", finished.source.id))).toBeNull();
	});
});

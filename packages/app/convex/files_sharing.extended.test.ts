import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { test_create_saved_text_file, test_create_space, test_move_nodes, test_spy_handler } from "./setup.test.ts";
import { run as run_move } from "./files_move_run.ts";
import { accept_through_review_run } from "./files_nodes_content.setup.test.ts";
import {
	access_control_db_can_act_on_file_node,
	access_control_db_has_permission,
	type access_control_Subject,
} from "./access_control.ts";
import {
	fixture,
	link_on,
	mock_share_storage,
	read_links,
	reset_rate_limits,
	type Fixture,
} from "./files_share_links.setup.test.ts";

beforeEach(mock_share_storage);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function get_node(f: Fixture, nodeId: Id<"files_nodes">) {
	return f.t.run(async (ctx) => (await ctx.db.get("files_nodes", nodeId))!);
}

/** Make the folder at `path` with one file in it, and return the folder id. */
async function seed_folder(f: Fixture, path: string) {
	const fileId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: `${path}/x.md` });
	return (await get_node(f, fileId)).parentId as Id<"files_nodes">;
}

async function create_account(f: Fixture) {
	await reset_rate_limits(f.t, [f.db.userId]);
	const created = await f.asOwner.mutation(api.access_control.create_service_account, {
		membershipId: f.db.membershipId,
		name: "Writer",
	});
	return created._yay!.serviceAccountId;
}

async function share_with_account(
	f: Fixture,
	nodeId: Id<"files_nodes">,
	serviceAccountId: Id<"access_control_service_accounts">,
	level: "read" | "write" | "manage",
) {
	await reset_rate_limits(f.t, [f.db.userId]);
	return await f.asOwner.mutation(api.access_control.set_service_account_grant, {
		membershipId: f.db.membershipId,
		resource: { kind: "file", nodeId },
		serviceAccountId,
		level,
	});
}

function can(
	f: Fixture,
	subject: access_control_Subject,
	nodeId: Id<"files_nodes">,
	permission: "content.read" | "content.write" = "content.read",
) {
	return f.t.run(async (ctx) =>
		access_control_db_can_act_on_file_node(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			subject,
			fileNode: (await ctx.db.get("files_nodes", nodeId))!,
			permission,
		}),
	);
}

const member = (f: Fixture) => ({ kind: "user", userId: f.memberId, plugin: null }) as const;

test("lowering a member to Can view stops their Review in its last step and keeps the draft", async () => {
	const f = await fixture();
	const space = await test_create_space(f.t, f.db, "r");
	await space.set(f.memberId, "write");
	const db = { ...f.db, userId: f.memberId, membershipId: f.memberMembershipId };
	const created = await f.t.mutation(internal.files_nodes.create_private_node_by_path, {
		organizationId: db.organizationId,
		workspaceId: db.workspaceId,
		userId: db.userId,
		path: "/r/new",
		kind: "folder",
	});
	const draft = (await f.t.run((ctx) => ctx.db.get("files_pending_updates", created._yay!.pendingUpdateId!)))!;
	let lowered = false;
	test_spy_handler(run_move, async (handler, ctx, args) => {
		const { cohortId } = args as { cohortId: Id<"files_move_cohorts"> };
		const cohort = await f.t.run((ctx) => ctx.db.get("files_move_cohorts", cohortId));
		if (cohort?.workPhase === "publish" && !lowered) {
			lowered = true;
			await space.set(f.memberId, "read");
		}
		return await handler(ctx, { ...(args as object), mode: "step" });
	});
	await accept_through_review_run({ asUser: f.asMember, db }, draft);
	expect(lowered, "the group passed every earlier check").toBe(true);
	expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", draft._id))).toEqual(draft);
	const saved = await f.t.run((ctx) => ctx.db.query("files_nodes").collect());
	expect(saved.filter((node) => node.path === "/r/new")).toEqual([]);
});

test("a public link survives adding people", async () => {
	const f = await fixture();
	const space = await test_create_space(f.t, f.db, "r");
	const nodeId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/r/x.md" });
	const link = await link_on(f, nodeId);
	const direct = await f.asOwner.mutation(api.files_sharing.set_space_member, {
		membershipId: f.db.membershipId,
		nodeId,
		userId: f.memberId,
		level: "read",
	});
	expect(direct._nay?.message).toBe("Choose a live private space.");
	expect(await can(f, member(f), nodeId)).toBe(false);
	await space.set(f.memberId, "read");
	expect(await can(f, member(f), nodeId)).toBe(true);
	expect((await read_links(f.t, nodeId)).map((doc) => doc._id)).toEqual([link._id]);
});

test("an account grant on a private space reaches the items inside", async () => {
	const f = await fixture();
	const space = await test_create_space(f.t, f.db, "a");
	const folderId = space.nodeId;
	await space.set(f.memberId, "write");
	const fileId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/a/x.md" });
	const serviceAccountId = await create_account(f);
	const subject = { kind: "service_account", serviceAccountId } as const;

	expect((await share_with_account(f, folderId, serviceAccountId, "read"))._nay).toBeUndefined();

	expect(await can(f, member(f), fileId, "content.write")).toBe(true);
	expect(await can(f, subject, folderId)).toBe(true);
	expect(await can(f, subject, fileId)).toBe(true);
	expect(await can(f, subject, f.nodeId)).toBe(false);
	// The single-node check answers the same.
	expect(
		await f.t.run(async (ctx) => {
			const organization = (await ctx.db.get("organizations", f.db.organizationId))!;
			return await access_control_db_has_permission(ctx, {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				defaultWorkspaceId: organization.defaultWorkspaceId!,
				organizationOwnerUserId: organization.ownerUserId,
				serviceAccountId,
				resource: { kind: "file", id: fileId, restrictedScopeNodeId: folderId },
				permission: "content.read",
			});
		}),
	).toBe(true);
});

test("restoring an item from a private space points at the area where it lands", async () => {
	const f = await fixture();
	const { nodeId: parentId } = await test_create_space(f.t, f.db, "p");
	const childId = await seed_folder(f, "/p/c");
	const serviceAccountId = await create_account(f);
	expect((await share_with_account(f, parentId, serviceAccountId, "read"))._nay).toBeUndefined();
	expect((await get_node(f, childId)).restrictedScopeNodeId).toBe(parentId);

	for (const nodeId of [childId, parentId]) {
		await reset_rate_limits(f.t, [f.db.userId]);
		const archived = await f.asOwner.mutation(api.files_nodes.archive_nodes, {
			membershipId: f.db.membershipId,
			nodeIds: [String(nodeId)],
		});
		expect(archived._nay).toBeUndefined();
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	}

	await reset_rate_limits(f.t, [f.db.userId]);
	await f.asOwner.mutation(api.files_nodes.unarchive_nodes, { membershipId: f.db.membershipId, nodeIds: [parentId] });
	await reset_rate_limits(f.t, [f.db.userId]);
	const restored = await f.asOwner.mutation(api.files_nodes.unarchive_nodes, {
		membershipId: f.db.membershipId,
		nodeIds: [String(childId)],
	});
	expect(restored._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	const node = await get_node(f, childId);
	expect(node).toMatchObject({ path: "/p/c" });
	expect(node.parentId).toBe(parentId);
	expect(node.restrictedScopeNodeId).toBe(parentId);
});

test("an item in Trash refuses every sharing change", async () => {
	const f = await fixture();
	const space = await test_create_space(f.t, f.db, "r");
	const restrictedId = space.nodeId;
	const fileId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/r/x.md" });
	const openId = await seed_folder(f, "/open");
	const serviceAccountId = await create_account(f);
	// Add the person and the account while the folder is live. In Trash the list cannot change.
	await space.set(f.memberId, "write");
	expect(await share_with_account(f, restrictedId, serviceAccountId, "read")).toEqual({ _yay: null });
	const share_state = (nodeId: Id<"files_nodes">) =>
		f.asOwner.query(api.files_sharing.get_node_share_state, { membershipId: f.db.membershipId, nodeId });
	expect(await share_state(openId)).toMatchObject({ canCreateSpace: true, inTrash: false });
	for (const nodeId of [restrictedId, openId]) {
		await reset_rate_limits(f.t, [f.db.userId]);
		const archived = await f.asOwner.mutation(api.files_nodes.archive_nodes, {
			membershipId: f.db.membershipId,
			nodeIds: [String(nodeId)],
		});
		expect(archived._nay).toBeUndefined();
	}
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const in_trash = (name: string) => ({
		_nay: { name: "in_trash", message: `"${name}" is in Trash. Restore it first.` },
	});
	expect(await share_state(openId)).toMatchObject({ canCreateSpace: false, inTrash: true });
	expect(await share_state(restrictedId)).toMatchObject({ canManage: true, inTrash: true });
	const grantsBefore = await f.t.run((ctx) => ctx.db.query("files_space_members").collect());
	for (const level of ["read", "manage", null] as const) {
		await reset_rate_limits(f.t, [f.db.userId]);
		const result = await f.asOwner.mutation(api.files_sharing.set_space_member, {
			membershipId: f.db.membershipId,
			nodeId: restrictedId,
			userId: f.memberId,
			level,
		});
		expect(result._nay?.message).toBe("Choose a live private space.");
	}

	const args = (nodeId: Id<"files_nodes">) => ({ membershipId: f.db.membershipId, nodeId });
	const changes = [
		["account change", "r", () => share_with_account(f, restrictedId, serviceAccountId, "write")],
		[
			"a removed account on the accounts page",
			"r",
			() =>
				f.asOwner.mutation(api.access_control.remove_service_account_grant, {
					membershipId: f.db.membershipId,
					serviceAccountId,
					resource: { kind: "file", nodeId: restrictedId },
				}),
		],
		[
			"public on",
			"x.md",
			() => f.asOwner.mutation(api.files_sharing.set_node_public, { ...args(fileId), enabled: true }),
		],
		[
			"public off",
			"x.md",
			() => f.asOwner.mutation(api.files_sharing.set_node_public, { ...args(fileId), enabled: false }),
		],
		[
			"share link on",
			"x.md",
			() => f.asOwner.mutation(api.files_share_links.set_node_share_link, { ...args(fileId), enabled: true }),
		],
		[
			"share link off",
			"x.md",
			() => f.asOwner.mutation(api.files_share_links.set_node_share_link, { ...args(fileId), enabled: false }),
		],
	] as const;
	for (const [label, name, change] of changes) {
		await reset_rate_limits(f.t, [f.db.userId]);
		expect(await change(), label).toEqual(in_trash(name));
	}
	expect(await f.t.run((ctx) => ctx.db.query("files_space_members").collect())).toEqual(grantsBefore);
	expect(await get_node(f, openId)).toMatchObject({ restrictedScopeNodeId: null });
});

async function archive_file(f: Fixture, path: string) {
	const fileId = (await f.t.run((ctx) =>
		ctx.db
			.query("files_nodes")
			.filter((q) => q.eq(q.field("path"), path))
			.first(),
	))!._id;
	await reset_rate_limits(f.t, [f.db.userId]);
	const archived = await f.asOwner.mutation(api.files_nodes.archive_nodes, {
		membershipId: f.db.membershipId,
		nodeIds: [String(fileId)],
	});
	expect(archived._nay).toBeUndefined();
	return fileId;
}

test("a space member still reads a Trash item after its folder moves within the space", async () => {
	const f = await fixture();
	const space = await test_create_space(f.t, f.db, "r");
	await space.set(f.memberId, "read");
	const folderId = await seed_folder(f, "/r/d");
	const targetId = await seed_folder(f, "/r/t");
	const fileId = await archive_file(f, "/r/d/x.md");
	await reset_rate_limits(f.t, [f.db.userId]);
	const moved = await test_move_nodes(f.t, f.asOwner, {
		membershipId: f.db.membershipId,
		itemIds: [folderId],
		targetParentId: targetId,
	});
	expect(moved._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect(await get_node(f, folderId)).toMatchObject({ treePath: "/r/t/d/" });
	expect(await get_node(f, fileId)).toMatchObject({ treePath: "/r/d/x.md", restrictedScopeNodeId: space.nodeId });
	expect(await can(f, member(f), fileId)).toBe(true);
});

test("a Trash item follows its folder when a Move takes the folder into a restricted folder", async () => {
	const f = await fixture();
	const space = await test_create_space(f.t, f.db, "r");
	const restrictedId = space.nodeId;
	const folderId = await seed_folder(f, "/open");
	const fileId = await archive_file(f, "/open/x.md");
	expect(await can(f, member(f), fileId)).toBe(true);
	const innerId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/open/sub/y.md" });
	const subId = await archive_file(f, "/open/sub");
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	await reset_rate_limits(f.t, [f.db.userId]);
	const moved = await test_move_nodes(f.t, f.asOwner, {
		membershipId: f.db.membershipId,
		itemIds: [folderId],
		targetParentId: restrictedId,
	});
	expect(moved._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	expect(await get_node(f, fileId), "the Trash item keeps its path").toMatchObject({
		treePath: "/open/x.md",
		restrictedScopeNodeId: restrictedId,
	});
	expect(await can(f, member(f), fileId), "the member cannot open the folder now").toBe(false);
	expect(await get_node(f, innerId)).toMatchObject({ treePath: "/open/sub/y.md", restrictedScopeNodeId: restrictedId });
	expect(
		await f.t.run(async (ctx) => (await ctx.db.query("files_trash_entries").collect()).map((entry) => entry.nodeId)),
	).toEqual([fileId, subId]);
	await space.set(f.memberId, "read");
	expect(await can(f, member(f), fileId)).toBe(true);
	await space.set(f.memberId, null);
	expect(await can(f, member(f), fileId)).toBe(false);
});

test("older Trash items stay with their folder when a restricted folder takes its name", async () => {
	const f = await fixture();
	const oldParentId = await seed_folder(f, "/p");
	const folderId = await seed_folder(f, "/p/d");
	const awayId = await seed_folder(f, "/away");

	// Two deletes: the file first, then its folder.
	const fileId = await archive_file(f, "/p/d/x.md");
	await reset_rate_limits(f.t, [f.db.userId]);
	const archived = await f.asOwner.mutation(api.files_nodes.archive_nodes, {
		membershipId: f.db.membershipId,
		nodeIds: [String(folderId)],
	});
	expect(archived._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	// The old parent moves away, and a new restricted folder takes its path.
	await reset_rate_limits(f.t, [f.db.userId]);
	const moved = await test_move_nodes(f.t, f.asOwner, {
		membershipId: f.db.membershipId,
		itemIds: [oldParentId],
		targetParentId: awayId,
	});
	expect(moved._nay).toBeUndefined();
	await test_create_space(f.t, f.db, "p");
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect(await can(f, member(f), fileId)).toBe(true);

	await reset_rate_limits(f.t, [f.db.userId]);
	const restored = await f.asOwner.mutation(api.files_nodes.unarchive_nodes, {
		membershipId: f.db.membershipId,
		nodeIds: [folderId],
	});
	expect(restored._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	expect(await get_node(f, folderId)).toMatchObject({
		parentId: oldParentId,
		archiveOperationId: null,
		restrictedScopeNodeId: null,
	});
	expect(await can(f, member(f), fileId), "the member still has access").toBe(true);
});

test("Can edit lets a space member create inside the item, and Can view does not", async () => {
	const f = await fixture();
	const space = await test_create_space(f.t, f.db, "r");
	const folderId = await seed_folder(f, "/r/d");
	const create = (path: string) =>
		f.asMember.mutation(api.files_nodes.create_folder_node, {
			membershipId: f.memberMembershipId,
			parentId: folderId,
			path,
		});

	await space.set(f.memberId, "read");
	expect((await create("viewer-made"))._nay).toBeDefined();

	await space.set(f.memberId, "write");
	expect((await create("editor-made"))._nay).toBeUndefined();
});

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import {
	test_create_saved_text_file,
	test_db_hold_move_slot,
	test_finish_file_index,
	test_move_nodes,
	test_restrict_old_file,
	test_run_with_flush,
	test_spy_handler,
} from "./setup.test.ts";
import { get_node_share_state, restrict_node, set_node_workspace_view } from "./files_sharing.ts";
import { check_restricted_file_retire } from "./files_pending_overlay.ts";
import { files_metadata_db_write_entries } from "./files_metadata_db.ts";
import { expect_under_convex_limits, transaction_cost } from "./files_pending_overlay_limits.setup.test.ts";
import { access_control_ADDED_PEOPLE_LEVEL_MESSAGE } from "../shared/access-control.ts";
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
	return await f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
		membershipId: f.db.membershipId,
		nodeId,
		principal: { kind: "service_account", serviceAccountId },
		level,
	});
}

async function set_restricted(f: Fixture, nodeId: Id<"files_nodes">, restricted: boolean) {
	await reset_rate_limits(f.t, [f.db.userId]);
	const result = await f.asOwner.mutation(
		restricted ? api.files_sharing.restrict_node : api.files_sharing.unrestrict_node,
		{ membershipId: f.db.membershipId, nodeId },
	);
	expect(result._nay).toBeUndefined();
}

function account_levels(f: Fixture, nodeId: Id<"files_nodes">) {
	return f.t.run(async (ctx) =>
		(
			await ctx.db
				.query("access_control_permission_grants")
				.filter((q) => q.and(q.eq(q.field("resourceId"), nodeId), q.eq(q.field("principalKind"), "service_account")))
				.collect()
		)
			.map((grant) => grant.permission)
			.sort(),
	);
}

function member_levels(f: Fixture, nodeId: Id<"files_nodes">) {
	return f.t.run(async (ctx) =>
		(
			await ctx.db
				.query("access_control_permission_grants")
				.filter((q) => q.and(q.eq(q.field("resourceId"), nodeId), q.eq(q.field("userId"), f.memberId)))
				.collect()
		)
			.map((grant) => grant.permission)
			.sort(),
	);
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

/** The owner adds the member, or the member role, with one level. */
async function share_with(
	f: Fixture,
	nodeId: Id<"files_nodes">,
	level: "read" | "write" | "manage",
	principal: { kind: "user"; userId: Id<"users"> } | { kind: "role"; role: "member" } = {
		kind: "user",
		userId: f.memberId,
	},
) {
	await reset_rate_limits(f.t, [f.db.userId]);
	return await f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
		membershipId: f.db.membershipId,
		nodeId,
		principal,
		level,
	});
}

async function unshare(
	f: Fixture,
	nodeId: Id<"files_nodes">,
	principal:
		| { kind: "user"; userId: Id<"users"> }
		| { kind: "service_account"; serviceAccountId: Id<"access_control_service_accounts"> },
) {
	await reset_rate_limits(f.t, [f.db.userId]);
	const result = await f.asOwner.mutation(api.files_sharing.remove_node_share_grant, {
		membershipId: f.db.membershipId,
		nodeId,
		principal,
	});
	expect(result._nay).toBeUndefined();
}

/** `/r` restricted by the owner, so the member reads nothing in it, and the file `/r/d/x.md`. */
async function seed_restricted(f: Fixture) {
	const restrictedId = await seed_folder(f, "/r");
	const folderId = await seed_folder(f, "/r/d");
	const fileId = (await f.t.run((ctx) =>
		ctx.db
			.query("files_nodes")
			.filter((q) => q.eq(q.field("path"), "/r/d/x.md"))
			.first(),
	))!._id;
	const otherId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/r/other.md" });
	await set_restricted(f, restrictedId, true);
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	return { restrictedId, folderId, fileId, otherId };
}

const member = (f: Fixture) => ({ kind: "user", userId: f.memberId, plugin: null }) as const;

test("adding a person to a folder inside a restricted folder lets them read everything inside it", async () => {
	const f = await fixture();
	const { restrictedId, folderId, fileId, otherId } = await seed_restricted(f);
	expect(await can(f, member(f), fileId)).toBe(false);

	expect((await share_with(f, folderId, "read"))._nay).toBeUndefined();

	expect(await can(f, member(f), folderId)).toBe(true);
	expect(await can(f, member(f), fileId)).toBe(true);
	expect(await can(f, member(f), fileId, "content.write")).toBe(false);
	expect(await can(f, member(f), restrictedId)).toBe(false);
	expect(await can(f, member(f), otherId)).toBe(false);
});

test("adding a role to a file inside a restricted folder lets it read only that file", async () => {
	const f = await fixture();
	const { fileId, otherId } = await seed_restricted(f);

	expect((await share_with(f, otherId, "write", { kind: "role", role: "member" }))._nay).toBeUndefined();

	expect(await get_node(f, otherId)).toMatchObject({ extendedScopeNodeId: otherId, parentExtendedScopeNodeId: null });
	expect(await can(f, member(f), otherId, "content.write")).toBe(true);
	expect(await can(f, member(f), fileId)).toBe(false);
});

test("a restricted folder inside an extended folder stops the added person", async () => {
	const f = await fixture();
	const { folderId } = await seed_restricted(f);
	const innerId = await seed_folder(f, "/r/d/s");
	const innerFileId = (await f.t.run((ctx) =>
		ctx.db
			.query("files_nodes")
			.filter((q) => q.eq(q.field("path"), "/r/d/s/x.md"))
			.first(),
	))!._id;
	await set_restricted(f, innerId, true);

	expect((await share_with(f, folderId, "read"))._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	expect(await can(f, member(f), innerId)).toBe(false);
	expect(await can(f, member(f), innerFileId)).toBe(false);
});

test("Add people offers view and edit only; manage is refused on an Add-people item", async () => {
	const f = await fixture();
	const { folderId } = await seed_restricted(f);

	const refused = await share_with(f, folderId, "manage");

	expect(refused._nay?.message).toBe(access_control_ADDED_PEOPLE_LEVEL_MESSAGE);
	// Refused before any write, so no extended root is left behind.
	expect((await get_node(f, folderId)).parentExtendedScopeNodeId).toBeUndefined();
	expect(await can(f, member(f), folderId)).toBe(false);
});

test("adding a person keeps everyone who had access before", async () => {
	const f = await fixture();
	const folderId = await seed_folder(f, "/open");
	const serviceAccountId = await create_account(f);

	expect((await share_with_account(f, folderId, serviceAccountId, "read"))._nay).toBeUndefined();

	// The member reads open content through their role, and still does.
	expect(await can(f, member(f), folderId, "content.write")).toBe(true);
});

test("removing the last added person un-extends the folder after the job", async () => {
	const f = await fixture();
	const { folderId, fileId } = await seed_restricted(f);
	const serviceAccountId = await create_account(f);
	expect((await share_with(f, folderId, "read"))._nay).toBeUndefined();
	expect((await share_with_account(f, folderId, serviceAccountId, "read"))._nay).toBeUndefined();

	await unshare(f, folderId, { kind: "user", userId: f.memberId });
	// The account is still added here.
	expect((await get_node(f, folderId)).parentExtendedScopeNodeId).toBe(null);
	expect(await can(f, member(f), fileId)).toBe(false);

	await unshare(f, folderId, { kind: "service_account", serviceAccountId });
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	const folder = await get_node(f, folderId);
	expect(folder.parentExtendedScopeNodeId).toBeUndefined();
	expect(folder.extendedScopeNodeId).toBe(null);
	expect((await get_node(f, fileId)).extendedScopeNodeId).toBe(null);
});

test.each(["user", "service_account"] as const)("removing the last %s grant keeps Trash frozen", async (kind) => {
	const f = await fixture();
	const { folderId, fileId } = await seed_restricted(f);
	const principal =
		kind === "user"
			? ({ kind, userId: f.memberId } as const)
			: ({ kind, serviceAccountId: await create_account(f) } as const);
	const shared =
		principal.kind === "user"
			? await share_with(f, folderId, "read")
			: await share_with_account(f, folderId, principal.serviceAccountId, "read");
	expect(shared._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	await reset_rate_limits(f.t, [f.db.userId]);
	const archived = await f.asOwner.mutation(api.files_nodes.archive_nodes, {
		membershipId: f.db.membershipId,
		nodeIds: [String(folderId)],
	});
	expect(archived._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const subject = principal.kind === "user" ? member(f) : principal;
	expect(await can(f, subject, fileId)).toBe(true);
	const before = [await get_node(f, folderId), await get_node(f, fileId)];

	await unshare(f, folderId, principal);
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	expect(await can(f, subject, folderId), "the removed grant must give no folder access").toBe(false);
	expect(await can(f, subject, fileId), "the removed grant must give no child access").toBe(false);
	expect(
		[await get_node(f, folderId), await get_node(f, fileId)],
		"removing the last grant must keep every frozen Trash field",
	).toEqual(before);
});

test("restricting an extended folder keeps its people and apps", async () => {
	const f = await fixture();
	const folderId = await seed_folder(f, "/open");
	const serviceAccountId = await create_account(f);
	expect((await share_with(f, folderId, "write"))._nay).toBeUndefined();
	expect((await share_with_account(f, folderId, serviceAccountId, "write"))._nay).toBeUndefined();

	await set_restricted(f, folderId, true);

	expect(await get_node(f, folderId)).toMatchObject({ restrictedScopeNodeId: folderId, extendedScopeNodeId: null });
	expect(await can(f, member(f), folderId, "content.write")).toBe(true);
	expect(await can(f, { kind: "service_account", serviceAccountId }, folderId, "content.write")).toBe(true);
	expect(await account_levels(f, folderId)).toEqual(["content.read", "content.write"]);
});

test("an admin who is already listed restricts and gets each manage permission once", async () => {
	const f = await fixture({ memberRole: "admin" });
	const folderId = await seed_folder(f, "/open");
	expect((await share_with(f, folderId, "write"))._nay).toBeUndefined();

	await reset_rate_limits(f.t, [f.memberId]);
	const restricted = await f.asMember.mutation(api.files_sharing.restrict_node, {
		membershipId: f.memberMembershipId,
		nodeId: folderId,
	});

	expect(restricted._nay).toBeUndefined();
	expect(await member_levels(f, folderId)).toEqual(["content.permissions.manage", "content.read", "content.write"]);
});

test("an extended folder appears in Shared with you for the added person, and follows its changes", async () => {
	const f = await fixture();
	const { folderId } = await seed_restricted(f);
	expect((await share_with(f, folderId, "read"))._nay).toBeUndefined();
	const shared = async () =>
		(
			await f.asMember.query(api.files_tree.list_tree_shared_roots, {
				membershipId: f.memberMembershipId,
				principalIndex: 0,
				paginationOpts: { numItems: 50, cursor: null },
			})
		).page.map((node) => node.path);

	expect(await shared()).toEqual(["/r/d"]);

	await reset_rate_limits(f.t, [f.db.userId]);
	const renamed = await f.asOwner.mutation(api.files_nodes.rename_node, {
		membershipId: f.db.membershipId,
		requestId: crypto.randomUUID(),
		nodeId: folderId,
		path: "e",
	});
	expect(renamed._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	expect(await shared()).toEqual(["/r/e"]);

	// A direct write to a copied field, like a content save, syncs the row too. A stale copy is dropped.
	await test_run_with_flush(f.t, (ctx) => ctx.db.patch("files_nodes", folderId, { updatedAt: 42 }));
	expect(await shared()).toEqual(["/r/e"]);
});

test("the share dialog says where access comes from", async () => {
	const f = await fixture();
	const { restrictedId, folderId, fileId } = await seed_restricted(f);
	expect((await share_with(f, folderId, "read"))._nay).toBeUndefined();
	const state = (as: typeof f.asOwner, membershipId: Id<"organizations_workspaces_users">, nodeId: Id<"files_nodes">) =>
		as.query(api.files_sharing.get_node_share_state, { membershipId, nodeId });

	const onFolder = await state(f.asOwner, f.db.membershipId, folderId);
	expect(onFolder).toMatchObject({ access: "extended_root", canAddPeople: true });
	expect(onFolder?.entries.map((entry) => entry.principal)).toEqual([{ kind: "user", userId: f.memberId }]);
	expect(onFolder?.inheritedFrom).toEqual({
		restricted: { nodeId: restrictedId, name: "r", path: "/r", entries: [], workspaceView: false },
		extended: [],
	});

	const onFile = await state(f.asOwner, f.db.membershipId, fileId);
	expect(onFile).toMatchObject({ access: "inherits", entries: [] });
	expect(onFile?.inheritedFrom.extended.map((line) => [line.path, line.entries?.length])).toEqual([["/r/d", 1]]);

	// The member reads the file only through its added people, so the lines carry no names.
	const asMember = await state(f.asMember, f.memberMembershipId, fileId);
	expect(asMember).toMatchObject({ canAddPeople: false });
	expect(asMember?.inheritedFrom.restricted?.entries).toBe(null);
	expect(asMember?.inheritedFrom.extended.map((line) => line.entries)).toEqual([null]);
	expect(asMember?.baseScope?.workspaceView).toBe(null);

	// A reader of the whole restricted folder sees the names, as before.
	expect((await share_with(f, restrictedId, "read"))._nay).toBeUndefined();
	const asReader = await state(f.asMember, f.memberMembershipId, fileId);
	expect(asReader).toMatchObject({ canAddPeople: false });
	expect(asReader?.inheritedFrom.restricted?.entries?.map((entry) => entry.principal)).toEqual([
		{ kind: "user", userId: f.memberId },
	]);
	expect(asReader?.inheritedFrom.extended.map((line) => line.entries?.length)).toEqual([1]);
	expect(asReader?.baseScope?.workspaceView).toBe(false);
});

test("a manager of a restricted folder inside another one learns no levels from the outer list", async () => {
	const f = await fixture();
	const { restrictedId, folderId } = await seed_restricted(f);
	await set_restricted(f, folderId, true);
	expect((await share_with(f, folderId, "manage"))._nay).toBeUndefined();
	for (const nodeId of [restrictedId, folderId]) {
		await reset_rate_limits(f.t, [f.db.userId]);
		const shared = await f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
			membershipId: f.db.membershipId,
			nodeId,
			principal: { kind: "role", role: "admin" },
			level: "read",
		});
		expect(shared._nay).toBeUndefined();
	}
	const state = (as: typeof f.asOwner, membershipId: Id<"organizations_workspaces_users">) =>
		as.query(api.files_sharing.get_node_share_state, { membershipId, nodeId: folderId });
	const admin_base = async (as: typeof f.asOwner, membershipId: Id<"organizations_workspaces_users">) =>
		(await state(as, membershipId))?.entries.find((entry) => entry.principal.kind === "role")?.coverage?.base;

	// The owner reads `/r`, so the admin row shows its level there.
	expect(await admin_base(f.asOwner, f.db.membershipId)).toBe("read");
	expect((await state(f.asOwner, f.db.membershipId))?.baseScope?.workspaceView).toBe(false);
	// The member manages `/r/d` but cannot open `/r`, so they learn nothing about it, not even its
	// "can view" setting.
	expect(await admin_base(f.asMember, f.memberMembershipId)).toBe(null);
	expect((await state(f.asMember, f.memberMembershipId))?.baseScope?.workspaceView).toBe(null);
});

test("a public link survives adding people", async () => {
	const f = await fixture();
	const link = await link_on(f, f.nodeId);

	expect((await share_with(f, f.nodeId, "read"))._nay).toBeUndefined();

	expect((await read_links(f.t, f.nodeId)).map((doc) => doc._id)).toEqual([link._id]);
});

test("the extended chain stops after 8 dead hops", async () => {
	const f = await fixture();
	const { folderId } = await seed_restricted(f);
	// Nine folders inside the extended folder. Each is a dead root: it points on to the next one up.
	const dead: Id<"files_nodes">[] = [];
	let path = "/r/d";
	for (let index = 0; index < 9; index++) {
		path += `/${index}`;
		dead.unshift(await seed_folder(f, path));
	}
	expect((await share_with(f, folderId, "read"))._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const deepFileId = await f.t.run(async (ctx) => {
		for (const [index, nodeId] of dead.entries()) {
			await ctx.db.patch("files_nodes", nodeId, { extendedScopeNodeId: dead[index + 1] ?? folderId });
		}
		const deepFile = await ctx.db
			.query("files_nodes")
			.filter((q) => q.eq(q.field("path"), `${path}/x.md`))
			.first();
		await ctx.db.patch("files_nodes", deepFile!._id, { extendedScopeNodeId: dead[0] });
		return deepFile!._id;
	});

	// The file inside the deepest folder walks 9 dead hops, the folder itself 8.
	expect(await can(f, member(f), deepFileId)).toBe(false);
	expect(await can(f, member(f), dead[0]!)).toBe(true);
});

/**
 * The member added on `/r/d`, and 62 folders nested under it: 64 levels in all. Each has one user
 * grant and two role grants that do not name the member. Inserted directly: the access check reads
 * only these fields. Returns the deepest folder.
 */
async function seed_deep_chain(f: Fixture) {
	const { folderId } = await seed_restricted(f);
	expect((await share_with(f, folderId, "read"))._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	return await f.t.run(async (ctx) => {
		const { _id, _creationTime, ...template } = (await ctx.db.get("files_nodes", folderId))!;
		const strangerId = await ctx.db.insert("users", { clerkUserId: null });
		const grant = { organizationId: f.db.organizationId, workspaceId: f.db.workspaceId, resourceKind: "file" as const };
		let parent = { _id, path: template.path };
		for (let depth = 2; depth < 64; depth++) {
			const path = `${parent.path}/a`;
			const nodeId = await ctx.db.insert("files_nodes", {
				...template,
				parentId: parent._id,
				path,
				treePath: `${path}/`,
				parentExtendedScopeNodeId: parent._id,
			});
			await ctx.db.patch("files_nodes", nodeId, { extendedScopeNodeId: nodeId });
			for (const principal of [
				{ principalKind: "user" as const, userId: strangerId },
				{ principalKind: "role" as const, role: "admin" as const },
			]) {
				for (const permission of ["content.read", "content.write"] as const) {
					if (principal.principalKind === "user" && permission === "content.write") continue;
					await ctx.db.insert("access_control_permission_grants", {
						...grant,
						resourceId: String(nodeId),
						...principal,
						permission,
						createdAt: 1,
						updatedAt: 1,
					});
				}
			}
			parent = { _id: nodeId, path };
		}
		return parent._id;
	});
}

// These two cost checks guard platform limits, not a fixed number of reads per folder.
test("the chain check stays under the limits at 64 levels", async () => {
	const f = await fixture();
	const deepestId = await seed_deep_chain(f);

	const { allowed, cost } = await f.t.run(async (ctx) => {
		const fileNode = (await ctx.db.get("files_nodes", deepestId))!;
		const before = await ctx.meta.getTransactionMetrics();
		const allowed = await access_control_db_can_act_on_file_node(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			subject: member(f),
			fileNode,
			permission: "content.read",
		});
		const after = await ctx.meta.getTransactionMetrics();
		return { allowed, cost: transaction_cost(before, after) };
	});
	console.info("Chain check at 64 levels", cost);

	// Only the top root names the member, so the check walks the whole chain.
	expect(allowed).toBe(true);
	expect_under_convex_limits(cost);
	expect(cost.documentsRead).toBeGreaterThan(62);
	expect(cost.databaseQueries).toBeLessThan(3_000);
}, 120_000);

test("the share dialog stays under the limits at 64 levels", async () => {
	const f = await fixture();
	const deepestId = await seed_deep_chain(f);

	let cost: ReturnType<typeof transaction_cost> | null = null;
	test_spy_handler(get_node_share_state, async (handler, ctx, args) => {
		const before = await ctx.meta.getTransactionMetrics();
		const result = await handler(ctx, args);
		cost = transaction_cost(before, await ctx.meta.getTransactionMetrics());
		return result;
	});
	const state = await f.asMember.query(api.files_sharing.get_node_share_state, {
		membershipId: f.memberMembershipId,
		nodeId: deepestId,
	});
	console.info("Share dialog at 64 levels", cost);
	expect(state?.inheritedFrom.extended).toHaveLength(62);
	expect_under_convex_limits(cost!);
	expect(cost!.databaseQueries).toBeLessThan(3_000);

	// The owner manages every level, so the dialog also loads each level's list.
	const asOwner = await f.asOwner.query(api.files_sharing.get_node_share_state, {
		membershipId: f.db.membershipId,
		nodeId: deepestId,
	});
	console.info("Share dialog at 64 levels, as the owner", cost);
	expect(asOwner?.inheritedFrom.extended.filter((line) => line.entries?.length === 2)).toHaveLength(61);
	expect_under_convex_limits(cost!);
}, 120_000);

test("an account grant on a plain open folder makes it an extended root at once", async () => {
	const f = await fixture();
	const folderId = await seed_folder(f, "/a");
	const innerId = await seed_folder(f, "/a/b");
	const serviceAccountId = await create_account(f);

	expect((await share_with_account(f, folderId, serviceAccountId, "write"))._nay).toBeUndefined();

	const root = await get_node(f, folderId);
	expect(root.parentExtendedScopeNodeId).toBe(null);
	expect(root.extendedScopeNodeId).toBe(folderId);
	// The small folder's op ends in the same call, so the items inside already point at the root.
	expect((await get_node(f, innerId)).extendedScopeNodeId).toBe(folderId);
});

test("an account grant on an open folder reaches the items inside", async () => {
	const f = await fixture();
	const fileId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/a/x.md" });
	const folderId = (await get_node(f, fileId)).parentId as Id<"files_nodes">;
	const serviceAccountId = await create_account(f);
	const subject = { kind: "service_account", serviceAccountId } as const;

	expect((await share_with_account(f, folderId, serviceAccountId, "read"))._nay).toBeUndefined();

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
				resource: { kind: "file", id: fileId, restrictedScopeNodeId: null },
				permission: "content.read",
			});
		}),
	).toBe(true);
});

test("an account grant on an item inside a restricted folder makes it an extended root", async () => {
	const f = await fixture();
	const { folderId, fileId, otherId } = await seed_restricted(f);
	const serviceAccountId = await create_account(f);
	const subject = { kind: "service_account", serviceAccountId } as const;

	expect((await share_with_account(f, folderId, serviceAccountId, "read"))._nay).toBeUndefined();

	expect((await get_node(f, folderId)).parentExtendedScopeNodeId).toBe(null);
	expect(await can(f, subject, fileId)).toBe(true);
	expect(await can(f, subject, otherId)).toBe(false);
});

test("manage is refused for an account on an Add-people item", async () => {
	const f = await fixture();
	const folderId = await seed_folder(f, "/a");
	const serviceAccountId = await create_account(f);

	const refused = await share_with_account(f, folderId, serviceAccountId, "manage");

	expect(refused._nay?.message).toBe(access_control_ADDED_PEOPLE_LEVEL_MESSAGE);
	const node = await get_node(f, folderId);
	expect(node.parentExtendedScopeNodeId).toBeUndefined();
	expect(node.extendedScopeNodeId).toBe(null);
	expect(node.scopeOpId).toBeUndefined();
	expect(await account_levels(f, folderId)).toEqual([]);
});

test("unrestrict keeps service account grants as an extended root", async () => {
	const f = await fixture();
	const folderId = await seed_folder(f, "/a");
	const innerId = await seed_folder(f, "/a/b");
	const serviceAccountId = await create_account(f);
	await set_restricted(f, folderId, true);
	expect((await share_with_account(f, folderId, serviceAccountId, "read"))._nay).toBeUndefined();

	await set_restricted(f, folderId, false);

	const root = await get_node(f, folderId);
	expect(root.isRestrictedScopeRoot).toBe(false);
	expect(root.restrictedScopeNodeId).toBe(null);
	expect(root.parentExtendedScopeNodeId).toBe(null);
	expect(root.extendedScopeNodeId).toBe(folderId);
	expect(await get_node(f, innerId)).toMatchObject({ restrictedScopeNodeId: null, extendedScopeNodeId: folderId });
	expect(await account_levels(f, folderId)).toEqual(["content.read"]);
});

test("unrestrict keeps people and lowers every kept manage grant to edit", async () => {
	const f = await fixture();
	const folderId = await seed_folder(f, "/a");
	const serviceAccountId = await create_account(f);
	await set_restricted(f, folderId, true);
	expect((await share_with_account(f, folderId, serviceAccountId, "manage"))._nay).toBeUndefined();
	expect((await share_with(f, folderId, "manage"))._nay).toBeUndefined();

	await set_restricted(f, folderId, false);

	expect(await account_levels(f, folderId)).toEqual(["content.read", "content.write"]);
	expect(await member_levels(f, folderId)).toEqual(["content.read", "content.write"]);
	expect((await get_node(f, folderId)).parentExtendedScopeNodeId).toBe(null);
});

test("unrestrict with no account grants makes no extended root", async () => {
	const f = await fixture();
	const folderId = await seed_folder(f, "/a");
	await set_restricted(f, folderId, true);

	await set_restricted(f, folderId, false);

	const node = await get_node(f, folderId);
	expect(node.parentExtendedScopeNodeId).toBeUndefined();
	expect(node.extendedScopeNodeId).toBe(null);
});

test("the scope job does not walk into restricted children", async () => {
	const f = await fixture();
	const folderId = await seed_folder(f, "/a");
	const restrictedId = await seed_folder(f, "/a/r");
	const deepId = await seed_folder(f, "/a/r/deep");
	await set_restricted(f, restrictedId, true);
	// Put a wrong chain on an item inside the restricted folder. A walk that reached it would fix it.
	await f.t.run((ctx) => ctx.db.patch("files_nodes", deepId, { extendedScopeNodeId: restrictedId }));
	const serviceAccountId = await create_account(f);

	expect((await share_with_account(f, folderId, serviceAccountId, "write"))._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	// The restricted root itself is a child of the folder, so the job rebuilds it, but not its items.
	expect((await get_node(f, restrictedId)).extendedScopeNodeId).toBe(null);
	expect((await get_node(f, deepId)).extendedScopeNodeId).toBe(restrictedId);
});

test("restoring an item from an extended folder points at the area where it lands", async () => {
	const f = await fixture();
	const parentId = await seed_folder(f, "/p");
	const childId = await seed_folder(f, "/p/c");
	const serviceAccountId = await create_account(f);
	expect((await share_with_account(f, parentId, serviceAccountId, "read"))._nay).toBeUndefined();
	expect((await get_node(f, childId)).extendedScopeNodeId).toBe(parentId);

	// Archive the child first, so it can come back alone. Its parent stays archived, so it lands at its
	// Trash path in a new `/p` that is shared with nobody.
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
	const restored = await f.asOwner.mutation(api.files_nodes.unarchive_nodes, {
		membershipId: f.db.membershipId,
		nodeIds: [String(childId)],
	});
	expect(restored._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	const node = await get_node(f, childId);
	expect(node).toMatchObject({ path: "/p/c" });
	expect(node.parentId).not.toBe(parentId);
	expect(node.extendedScopeNodeId).toBe(null);
});

test.each([
	{ from: "an open folder", extendedPath: "/e" },
	{ from: "the same restricted folder", extendedPath: "/r/e" },
])("a published Move into a restricted folder from $from drops the added people at once", async ({ extendedPath }) => {
	const f = await fixture();
	const restrictedId = await seed_folder(f, "/r");
	await set_restricted(f, restrictedId, true);
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const extendedId = await seed_folder(f, extendedPath);
	const subId = await seed_folder(f, `${extendedPath}/sub`);
	// Enough children that the Move repairs their stored fields in later steps.
	const childId = await f.t.run(async (ctx) => {
		const { _id, _creationTime, ...sub } = (await ctx.db.get("files_nodes", subId))!;
		let lastId: Id<"files_nodes"> | null = null;
		for (let index = 0; index < 150; index += 1) {
			lastId = await ctx.db.insert("files_nodes", {
				...sub,
				parentId: subId,
				name: `child-${index}`,
				sortName: `child-${index}`,
				path: `${sub.path}/child-${index}`,
				treePath: `${sub.treePath}child-${index}/`,
				pathDepth: sub.pathDepth + 1,
			});
		}
		return lastId!;
	});
	expect((await share_with(f, extendedId, "read"))._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const read_child = () =>
		f.asMember.query(api.files_tree.get_file_node_for_membership, {
			membershipId: f.memberMembershipId,
			fileNodeId: String(childId),
		});
	expect(await read_child()).not.toBeNull();

	let observed = false;
	await reset_rate_limits(f.t, [f.db.userId]);
	const moved = await test_move_nodes(f.t, f.asOwner, {
		membershipId: f.db.membershipId,
		itemIds: [subId],
		targetParentId: restrictedId,
		onStep: async () => {
			if (observed) return;
			const stored = await get_node(f, childId);
			const cohort = stored.moveCohortId
				? await f.t.run((ctx) => ctx.db.get("files_move_cohorts", stored.moveCohortId!))
				: null;
			if (!cohort || cohort.publishedAt === null || !stored.treePath.startsWith(`${extendedPath}/`)) return;
			observed = true;
			expect(await read_child(), "The stored node still points at the old extended folder").toBeNull();
			// A caller that passes only the id and the scope makes the checker read the node itself.
			expect(
				await f.t.run((ctx) =>
					access_control_db_can_act_on_file_node(ctx, {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						subject: member(f),
						fileNode: { _id: childId, restrictedScopeNodeId: restrictedId },
						permission: "content.read",
					}),
				),
				"The checker reads the node as the Move shows it",
			).toBe(false);
		},
	});

	expect(moved._nay).toBeUndefined();
	expect(observed, "The test sees the Move published before the child is repaired").toBe(true);
	expect(await read_child()).toBeNull();
});

test("restricting a folder above keeps the added people of an item inside it", async () => {
	const f = await fixture();
	const parentId = await seed_folder(f, "/p");
	const childId = await seed_folder(f, "/p/c");
	const ownerFileId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/p/y.md" });
	expect((await share_with(f, childId, "read"))._nay).toBeUndefined();

	await set_restricted(f, parentId, true);
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	expect(await get_node(f, childId)).toMatchObject({ restrictedScopeNodeId: parentId, extendedScopeNodeId: childId });
	expect(await can(f, member(f), childId)).toBe(true);
	expect(await can(f, member(f), ownerFileId)).toBe(false);
});

test("an item in Trash refuses restrict, unrestrict and a first added person, and keeps a live people list", async () => {
	const f = await fixture();
	const { restrictedId, folderId } = await seed_restricted(f);
	const openId = await seed_folder(f, "/open");
	const serviceAccountId = await create_account(f);
	const share_state = (nodeId: Id<"files_nodes">) =>
		f.asOwner.query(api.files_sharing.get_node_share_state, { membershipId: f.db.membershipId, nodeId });
	expect(await share_state(openId)).toMatchObject({ canRestrict: true, canAddPeople: true, trash: null });
	for (const nodeId of [restrictedId, openId]) {
		await reset_rate_limits(f.t, [f.db.userId]);
		const archived = await f.asOwner.mutation(api.files_nodes.archive_nodes, {
			membershipId: f.db.membershipId,
			nodeIds: [String(nodeId)],
		});
		expect(archived._nay).toBeUndefined();
	}
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const refusal = { _nay: { message: "This item is in Trash. Restore it before you change who can open it." } };
	expect(await share_state(openId), "the Trash dialog must disable restrict and first added people").toMatchObject({
		canRestrict: false,
		canAddPeople: false,
		trash: { restrictedFolderDeleted: false },
	});
	expect(await share_state(restrictedId), "a restricted Trash folder must keep its people list editable").toMatchObject(
		{
			canRestrict: false,
			canAddPeople: true,
			trash: { restrictedFolderDeleted: false },
		},
	);
	const call = async (restricted: boolean, nodeId: Id<"files_nodes">) => {
		await reset_rate_limits(f.t, [f.db.userId]);
		const args = { membershipId: f.db.membershipId, nodeId };
		return restricted
			? await f.asOwner.mutation(api.files_sharing.restrict_node, args)
			: await f.asOwner.mutation(api.files_sharing.unrestrict_node, args);
	};

	expect(await call(true, openId), "a restrict of an open Trash item").toEqual(refusal);
	expect(await call(false, restrictedId), "an unrestrict of a Trash folder").toEqual(refusal);
	expect(await share_with(f, openId, "read"), "a first added person on an open Trash item").toEqual(refusal);
	expect(
		await share_with_account(f, folderId, serviceAccountId, "read"),
		"a first service account on an open Trash item",
	).toEqual(refusal);
	expect(await get_node(f, openId)).toMatchObject({ restrictedScopeNodeId: null, extendedScopeNodeId: null });

	// The list of a restricted Trash folder changes no access fields, so it stays live.
	expect(await share_with(f, restrictedId, "read")).toEqual({ _yay: null });
	await unshare(f, restrictedId, { kind: "user", userId: f.memberId });
});

test("an added person still reads a Trash item after its folder moved", async () => {
	const f = await fixture();
	const { folderId, fileId } = await seed_restricted(f);
	expect((await share_with(f, folderId, "read"))._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const targetId = await seed_folder(f, "/r/t");

	// Delete the file alone, then move its folder inside the same restricted folder. The file keeps its
	// delete-time path and its "Add people" pointer at the folder.
	await reset_rate_limits(f.t, [f.db.userId]);
	const archived = await f.asOwner.mutation(api.files_nodes.archive_nodes, {
		membershipId: f.db.membershipId,
		nodeIds: [String(fileId)],
	});
	expect(archived._nay).toBeUndefined();
	await reset_rate_limits(f.t, [f.db.userId]);
	const moved = await test_move_nodes(f.t, f.asOwner, {
		membershipId: f.db.membershipId,
		itemIds: [folderId],
		targetParentId: targetId,
	});
	expect(moved._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect(await get_node(f, folderId)).toMatchObject({ treePath: "/r/t/d/" });
	expect(await get_node(f, fileId)).toMatchObject({ treePath: "/r/d/x.md", extendedScopeNodeId: folderId });

	expect(await can(f, member(f), fileId), "the Trash item keeps the added people of its delete time").toBe(true);
});

test("an added person still reads a Trash item after the restricted folder above it is opened", async () => {
	const f = await fixture();
	const outerId = await seed_folder(f, "/p");
	const restrictedId = await seed_folder(f, "/p/r");
	const folderId = await seed_folder(f, "/p/r/d");
	await set_restricted(f, outerId, true);
	await set_restricted(f, restrictedId, true);
	expect((await share_with(f, folderId, "read"))._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const fileId = (await f.t.run((ctx) =>
		ctx.db
			.query("files_nodes")
			.filter((q) => q.eq(q.field("path"), "/p/r/d/x.md"))
			.first(),
	))!._id;
	await reset_rate_limits(f.t, [f.db.userId]);
	const archived = await f.asOwner.mutation(api.files_nodes.archive_nodes, {
		membershipId: f.db.membershipId,
		nodeIds: [String(fileId)],
	});
	expect(archived._nay).toBeUndefined();

	// The live folder and its Trash file move to the outer area.
	await set_restricted(f, restrictedId, false);
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect(await get_node(f, folderId)).toMatchObject({ restrictedScopeNodeId: outerId });
	expect(await get_node(f, fileId)).toMatchObject({
		restrictedScopeNodeId: outerId,
		extendedScopeNodeId: folderId,
	});

	expect(await can(f, member(f), fileId), "the Trash item keeps its added people in the new area").toBe(true);
});

/** Move the file or folder at `path` to Trash on its own, and return its id. */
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

test("a Trash item follows its folder when the folder is restricted, shared and opened again", async () => {
	const f = await fixture();
	const outerId = await seed_folder(f, "/p");
	const folderId = await seed_folder(f, "/p/d");
	const fileId = await archive_file(f, "/p/d/x.md");
	expect(await can(f, member(f), fileId)).toBe(true);
	// A deleted folder takes its file to Trash with it. Only the folder has a Trash entry.
	const innerId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/p/d/sub/y.md" });
	const subId = await archive_file(f, "/p/d/sub");
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	// Each scope job below also writes the Trash file, because its parent is still `/p/d`.
	await set_restricted(f, outerId, true);
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect(await can(f, member(f), fileId), "a restrict locks the Trash items inside the folder").toBe(false);
	expect(await get_node(f, innerId), "the job goes into a deleted folder and keeps the paths inside").toMatchObject({
		treePath: "/p/d/sub/y.md",
		restrictedScopeNodeId: outerId,
	});
	expect(
		await f.t.run(async (ctx) => (await ctx.db.query("files_trash_entries").collect()).map((entry) => entry.nodeId)),
		"an item that went to Trash with its folder gets no Trash entry",
	).toEqual([fileId, subId]);

	expect((await share_with(f, folderId, "read"))._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect(await get_node(f, fileId), "the Trash item keeps its path").toMatchObject({
		treePath: "/p/d/x.md",
		restrictedScopeNodeId: outerId,
		extendedScopeNodeId: folderId,
	});
	expect(await can(f, member(f), fileId), "an added person reads the Trash items inside the folder").toBe(true);

	await unshare(f, folderId, { kind: "user", userId: f.memberId });
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect(await can(f, member(f), fileId), "a removed person loses the Trash items too").toBe(false);

	await set_restricted(f, outerId, false);
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect(await can(f, member(f), fileId), "opening the folder opens its Trash items").toBe(true);
});

test("a Trash item follows its folder when a Move takes the folder into a restricted folder", async () => {
	const f = await fixture();
	const { restrictedId } = await seed_restricted(f);
	const folderId = await seed_folder(f, "/open");
	const fileId = await archive_file(f, "/open/x.md");
	expect(await can(f, member(f), fileId)).toBe(true);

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
});

test("older Trash items follow a folder that a Restore lands in a restricted folder", async () => {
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
	const newParentId = await seed_folder(f, "/p");
	await set_restricted(f, newParentId, true);
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect(await can(f, member(f), fileId)).toBe(true);

	// The folder comes back at its Trash path, so it lands in the new restricted folder.
	await reset_rate_limits(f.t, [f.db.userId]);
	const restored = await f.asOwner.mutation(api.files_nodes.unarchive_nodes, {
		membershipId: f.db.membershipId,
		nodeIds: [folderId],
	});
	expect(restored._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	expect(await get_node(f, folderId)).toMatchObject({
		parentId: newParentId,
		archiveOperationId: null,
		restrictedScopeNodeId: newParentId,
	});
	expect(await can(f, member(f), fileId), "the member cannot open the folder now").toBe(false);
});

test("Can edit lets an added person create inside the item, and Can view does not", async () => {
	const f = await fixture();
	const { folderId } = await seed_restricted(f);
	const create = (path: string) =>
		f.asMember.mutation(api.files_nodes.create_folder_node, {
			membershipId: f.memberMembershipId,
			parentId: folderId,
			path,
		});

	expect((await share_with(f, folderId, "read"))._nay).toBeUndefined();
	expect((await create("viewer-made"))._nay).toBeDefined();

	expect((await share_with(f, folderId, "write"))._nay).toBeUndefined();
	expect((await create("editor-made"))._nay).toBeUndefined();
});

test("a chain whose roots point at each other stops instead of looping", async () => {
	const f = await fixture();
	const { folderId } = await seed_restricted(f);
	const innerId = await seed_folder(f, "/r/d/s");
	// Two roots that name each other as the next one up. Only a bad write could leave this.
	await f.t.run(async (ctx) => {
		await ctx.db.patch("files_nodes", folderId, { extendedScopeNodeId: folderId, parentExtendedScopeNodeId: innerId });
		await ctx.db.patch("files_nodes", innerId, { extendedScopeNodeId: innerId, parentExtendedScopeNodeId: folderId });
	});

	expect(await can(f, member(f), innerId)).toBe(false);
	const { restrictedScopeNodeId } = await get_node(f, innerId);
	expect(
		await f.t.run(async (ctx) =>
			access_control_db_has_permission(ctx, {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				defaultWorkspaceId: f.db.workspaceId,
				organizationOwnerUserId: f.db.userId,
				userId: f.memberId,
				resource: { kind: "file", id: innerId, restrictedScopeNodeId },
				permission: "content.read",
			}),
		),
	).toBe(false);
});

async function set_workspace_view(f: Fixture, nodeId: Id<"files_nodes">, enabled: boolean) {
	await reset_rate_limits(f.t, [f.db.userId]);
	return await f.asOwner.mutation(api.files_sharing.set_node_workspace_view, {
		membershipId: f.db.membershipId,
		nodeId,
		enabled,
	});
}

/** The member's own access through `access_control_db_has_permission`, the path most doors use. */
function member_has(
	f: Fixture,
	nodeId: Id<"files_nodes">,
	permission: "content.read" | "content.write" = "content.read",
) {
	return f.t.run(async (ctx) =>
		access_control_db_has_permission(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			defaultWorkspaceId: f.db.workspaceId,
			organizationOwnerUserId: f.db.userId,
			userId: f.memberId,
			resource: {
				kind: "file",
				id: nodeId,
				restrictedScopeNodeId: (await ctx.db.get("files_nodes", nodeId))!.restrictedScopeNodeId,
			},
			permission,
		}),
	);
}

/**
 * Give the member a new role with only these permissions. The role door refuses this fixture's
 * member, whose role is also their organization role, so the test sets it in the database.
 */
async function set_member_permissions(
	f: Fixture,
	permissions: ("content.read" | "content.permissions.manage" | "workspace.create")[],
) {
	await reset_rate_limits(f.t, [f.db.userId]);
	const role = await f.asOwner.mutation(api.access_control.create_role, {
		organizationId: f.db.organizationId,
		name: permissions.length === 1 ? "Guest" : "Curator",
		description: "",
		permissions,
	});
	expect(role._nay).toBeUndefined();
	await f.t.run(async (ctx) => {
		const assignment = await ctx.db
			.query("access_control_role_assignments")
			.filter((q) => q.eq(q.field("userId"), f.memberId))
			.unique();
		await ctx.db.patch("access_control_role_assignments", assignment!._id, { role: role._yay!.roleId });
	});
}

function workspace_grants(f: Fixture, nodeId: Id<"files_nodes">) {
	return f.t.run((ctx) =>
		ctx.db
			.query("access_control_permission_grants")
			.filter((q) => q.and(q.eq(q.field("resourceId"), nodeId), q.eq(q.field("principalKind"), "workspace")))
			.collect(),
	);
}

test("Everyone in this workspace can view lets members read but not edit, and lets no guest in", async () => {
	const f = await fixture();
	const folderId = await seed_folder(f, "/v");
	const fileId = (await f.t.run((ctx) =>
		ctx.db
			.query("files_nodes")
			.filter((q) => q.eq(q.field("path"), "/v/x.md"))
			.first(),
	))!._id;

	expect(await set_workspace_view(f, folderId, true)).toEqual({ _yay: null });
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	// It restricted the open folder in the same call.
	expect((await get_node(f, folderId)).restrictedScopeNodeId).toBe(folderId);
	expect(await can(f, member(f), fileId)).toBe(true);
	expect(await member_has(f, fileId)).toBe(true);
	expect(await can(f, member(f), fileId, "content.write")).toBe(false);
	expect(await member_has(f, fileId, "content.write")).toBe(false);

	// A guest's own role reads nothing in an open folder, so "everyone" does not cover them.
	await set_member_permissions(f, ["workspace.create"]);
	expect(await can(f, member(f), fileId)).toBe(false);
	expect(await member_has(f, fileId)).toBe(false);

	// A person added on top gets their own level.
	expect((await share_with(f, folderId, "write"))._nay).toBeUndefined();
	expect(await can(f, member(f), fileId, "content.write")).toBe(true);
	expect(await member_has(f, fileId, "content.write")).toBe(true);
});

test("an item everyone can view shows in a member's filtered table, and not in a guest's", async () => {
	const f = await fixture();
	const folderId = await seed_folder(f, "/v");
	const fileId = (await f.t.run((ctx) =>
		ctx.db
			.query("files_nodes")
			.filter((q) => q.eq(q.field("path"), "/v/x.md"))
			.first(),
	))!._id;
	// New files cannot restrict themselves any more. Old private files from before can still exist.
	expect(
		await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: fileId, workspaceView: true }),
	).toEqual({ _yay: null });
	// Write the metadata after the restrict: the field docs copy the node's flag.
	await f.t.run(async (ctx) =>
		files_metadata_db_write_entries(ctx, {
			fileNode: (await ctx.db.get("files_nodes", fileId))!,
			entries: [{ key: "status", value: "open" }],
		}),
	);
	// The field docs build in the background. Finish them so the filtered table can see them.
	await test_finish_file_index(f.t, fileId);
	// The share rows serve only custom-field filters.
	const read = async () =>
		(
			await f.asMember.query(api.files_tree.list_tree_children_shared, {
				stream: "normal",
				membershipId: f.memberMembershipId,
				parentId: folderId,
				kind: "file",
				principalIndex: 3,
				sort: [{ field: "metadata.status", direction: "asc" }],
				filter: { kind: "text", field: "metadata.status", op: "present" },
				namePrefix: null,
				segment: "value",
				paginationOpts: { numItems: 10, cursor: null },
			})
		).page.map((row) => row.name);

	expect(await read()).toEqual(["x.md"]);

	// Add the guest to /v by name, so the read gets past the parent check and reaches the stream.
	expect((await share_with(f, folderId, "read"))._nay).toBeUndefined();
	await set_member_permissions(f, ["workspace.create"]);
	expect(await can(f, member(f), folderId)).toBe(true);
	expect(await read()).toEqual([]);
});

test("turning Everyone can view off, or opening the item, removes the grant for good", async () => {
	const f = await fixture();
	const folderId = await seed_folder(f, "/v");

	expect(await set_workspace_view(f, folderId, true)).toEqual({ _yay: null });
	expect(await set_workspace_view(f, folderId, false)).toEqual({ _yay: null });

	// Off keeps the folder restricted to the people added.
	expect((await get_node(f, folderId)).restrictedScopeNodeId).toBe(folderId);
	expect(await can(f, member(f), folderId)).toBe(false);
	expect(await workspace_grants(f, folderId)).toEqual([]);

	// Opening the folder deletes the grant, so the next restrict does not bring it back.
	expect(await set_workspace_view(f, folderId, true)).toEqual({ _yay: null });
	await set_restricted(f, folderId, false);
	expect(await workspace_grants(f, folderId)).toEqual([]);
	await set_restricted(f, folderId, true);
	expect(await can(f, member(f), folderId)).toBe(false);
});

test("Everyone can view inside a restricted folder needs that folder to have it too, and refuses before any write", async () => {
	const f = await fixture();
	const { restrictedId, folderId } = await seed_restricted(f);

	const refused = await set_workspace_view(f, folderId, true);

	expect(refused._nay?.message).toBe(
		"This is inside a restricted folder, so it cannot be opened to the whole workspace. Add people or roles instead.",
	);
	expect((await get_node(f, folderId)).restrictedScopeNodeId).toBe(restrictedId);
	expect(await workspace_grants(f, folderId)).toEqual([]);

	// A restricted folder that the whole workspace can view lets it in, so the item inside may say the same.
	expect(await set_workspace_view(f, restrictedId, true)).toEqual({ _yay: null });
	const before = await f.asOwner.query(api.files_sharing.get_node_share_state, {
		membershipId: f.db.membershipId,
		nodeId: folderId,
	});
	expect(before?.baseScope?.workspaceView).toBe(true);
	expect(before?.inheritedFrom.restricted?.workspaceView).toBe(true);
	expect(await set_workspace_view(f, folderId, true)).toEqual({ _yay: null });
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect((await get_node(f, folderId)).restrictedScopeNodeId).toBe(folderId);
	expect(await can(f, member(f), folderId)).toBe(true);
});

test("Everyone can view does not hand the caller a write level they never had", async () => {
	const f = await fixture();
	const folderId = await seed_folder(f, "/v");
	await set_member_permissions(f, ["content.read", "content.permissions.manage"]);

	await reset_rate_limits(f.t, [f.memberId]);
	const refused = await f.asMember.mutation(api.files_sharing.set_node_workspace_view, {
		membershipId: f.memberMembershipId,
		nodeId: folderId,
		enabled: true,
	});

	// The restrict inside would give the caller "Can manage", which carries edit.
	expect(refused._nay?.message).toBe(
		'You cannot give "Can manage" here: you do not have "Edit workspace content" on it',
	);
	expect((await get_node(f, folderId)).restrictedScopeNodeId).toBeNull();
	expect(await workspace_grants(f, folderId)).toEqual([]);
});

const FILE_RESTRICT_REFUSAL = "Only folders can have their own access limits. Move the file to a private folder.";
const FILE_VIEW_REFUSAL =
	"You can no longer turn on workspace view for one file. Share it with people or roles instead.";

function file_at(f: Fixture, path: string) {
	return f.t.run(
		async (ctx) =>
			(await ctx.db
				.query("files_nodes")
				.filter((q) => q.eq(q.field("path"), path))
				.first())!._id,
	);
}

async function restrict_as_owner(f: Fixture, nodeId: Id<"files_nodes">) {
	await reset_rate_limits(f.t, [f.db.userId]);
	return await f.asOwner.mutation(api.files_sharing.restrict_node, { membershipId: f.db.membershipId, nodeId });
}

test("a file cannot start its own restriction or workspace view, and the refusal writes nothing", async () => {
	const f = await fixture();
	await seed_folder(f, "/v");
	const fileId = await file_at(f, "/v/x.md");
	expect((await share_with(f, fileId, "read"))._nay).toBeUndefined();
	await link_on(f, fileId);
	const file_state = () =>
		f.t.run(async (ctx) => ({
			node: await ctx.db.get("files_nodes", fileId),
			grants: await ctx.db
				.query("access_control_permission_grants")
				.filter((q) => q.eq(q.field("resourceId"), fileId))
				.collect(),
			links: await ctx.db
				.query("files_share_links")
				.filter((q) => q.eq(q.field("nodeId"), fileId))
				.collect(),
			jobs: (await ctx.db.system.query("_scheduled_functions").collect()).length,
		}));
	// A reader tries both doors first. The permission check answers before the file rule.
	await set_member_permissions(f, ["content.read"]);
	const before = await file_state();
	expect(before.grants).not.toEqual([]);
	expect(before.links).toHaveLength(1);
	await reset_rate_limits(f.t, [f.memberId]);
	const memberRestrict = await f.asMember.mutation(api.files_sharing.restrict_node, {
		membershipId: f.memberMembershipId,
		nodeId: fileId,
	});
	expect(memberRestrict._nay?.message).toBe("Permission denied");
	expect(await file_state()).toEqual(before);
	await reset_rate_limits(f.t, [f.memberId]);
	const memberView = await f.asMember.mutation(api.files_sharing.set_node_workspace_view, {
		membershipId: f.memberMembershipId,
		nodeId: fileId,
		enabled: true,
	});
	expect(memberView._nay?.message).toBe("Permission denied");
	expect(await file_state()).toEqual(before);

	// A manager gets the file refusals, and the invitation and the link stay as they were.
	expect((await restrict_as_owner(f, fileId))._nay?.message).toBe(FILE_RESTRICT_REFUSAL);
	expect(await file_state()).toEqual(before);
	expect((await set_workspace_view(f, fileId, true))._nay?.message).toBe(FILE_VIEW_REFUSAL);
	expect(await file_state()).toEqual(before);

	const state = await f.asOwner.query(api.files_sharing.get_node_share_state, {
		membershipId: f.db.membershipId,
		nodeId: fileId,
	});
	expect(state?.canManage).toBe(true);
	expect(state?.canRestrict).toBe(false);
});

test("a file in Trash: Restrict names Trash, View names the file rule, and an old file can still turn View off", async () => {
	const f = await fixture();
	await seed_folder(f, "/v");
	const fileId = await file_at(f, "/v/x.md");
	const oldId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/old.md" });
	expect(
		await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: oldId, workspaceView: true }),
	).toEqual({ _yay: null });
	await archive_file(f, "/v/x.md");
	await archive_file(f, "/v/old.md");
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	// Restrict checks Trash before the file rule. View checks the file rule right after "already so",
	// before it looks at the folder, like the release 1 plan says.
	expect((await restrict_as_owner(f, fileId))._nay?.message).toBe(
		"This item is in Trash. Restore it before you change who can open it.",
	);
	expect((await set_workspace_view(f, fileId, true))._nay?.message).toBe(FILE_VIEW_REFUSAL);

	expect(await set_workspace_view(f, oldId, false)).toEqual({ _yay: null });
	expect(await workspace_grants(f, oldId)).toEqual([]);
	expect((await get_node(f, oldId)).restrictedScopeNodeId).toBe(oldId);
});

test("the file refusals cost the same with 300 sibling files as with none, and schedule nothing", async () => {
	const f = await fixture();
	await seed_folder(f, "/v");
	const fileId = await file_at(f, "/v/x.md");

	const costs: Array<ReturnType<typeof transaction_cost>> = [];
	for (const registered of [restrict_node, set_node_workspace_view]) {
		test_spy_handler(registered, async (handler, ctx, args) => {
			const before = await ctx.meta.getTransactionMetrics();
			const result = await handler(ctx, args);
			costs.push(transaction_cost(before, await ctx.meta.getTransactionMetrics()));
			return result;
		});
	}
	const refuse_both = async () => {
		expect((await restrict_as_owner(f, fileId))._nay?.message).toBe(FILE_RESTRICT_REFUSAL);
		expect((await set_workspace_view(f, fileId, true))._nay?.message).toBe(FILE_VIEW_REFUSAL);
	};

	await refuse_both();
	await f.t.run(async (ctx) => {
		const { _id, _creationTime, ...file } = (await ctx.db.get("files_nodes", fileId))!;
		for (let i = 0; i < 300; i++) {
			await ctx.db.insert("files_nodes", {
				...file,
				name: `s${i}.md`,
				path: `/v/s${i}.md`,
				treePath: `/v/s${i}.md`,
			});
		}
	});
	await refuse_both();

	const [restrictSmall, viewSmall, restrictBig, viewBig] = costs;
	expect(restrictBig!.documentsRead).toBe(restrictSmall!.documentsRead);
	expect(viewBig!.documentsRead).toBe(viewSmall!.documentsRead);
	expect(restrictBig!.databaseQueries).toBe(restrictSmall!.databaseQueries);
	expect(viewBig!.databaseQueries).toBe(viewSmall!.databaseQueries);
	expect(costs.map((cost) => cost.functionsScheduled)).toEqual([0, 0, 0, 0]);
});

test("an old private file can turn workspace view off and drop its restriction, but cannot get either back", async () => {
	const f = await fixture();
	await seed_folder(f, "/v");
	const fileId = await file_at(f, "/v/x.md");
	expect(
		await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: fileId, workspaceView: true }),
	).toEqual({ _yay: null });
	expect(await can(f, member(f), fileId)).toBe(true);

	expect(await set_workspace_view(f, fileId, false)).toEqual({ _yay: null });
	expect((await get_node(f, fileId)).restrictedScopeNodeId).toBe(fileId);
	expect(await workspace_grants(f, fileId)).toEqual([]);
	expect(await can(f, member(f), fileId)).toBe(false);
	expect((await set_workspace_view(f, fileId, true))._nay?.message).toBe(FILE_VIEW_REFUSAL);

	// It is still restricted, so a repeat answers yes, like a double click.
	expect(await restrict_as_owner(f, fileId)).toEqual({ _yay: null });

	await set_restricted(f, fileId, false);
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect((await get_node(f, fileId)).restrictedScopeNodeId).toBeNull();
	expect(await can(f, member(f), fileId)).toBe(true);
	expect((await restrict_as_owner(f, fileId))._nay?.message).toBe(FILE_RESTRICT_REFUSAL);
});

test("an old file everyone can view keeps that and its direct invitations when it moves into a restricted folder", async () => {
	const f = await fixture();
	const { restrictedId } = await seed_restricted(f);
	// `/r` already holds an `x.md`, so use another name.
	const fileId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/y.md" });
	expect(
		await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: fileId, workspaceView: true }),
	).toEqual({ _yay: null });
	expect((await share_with(f, fileId, "write"))._nay).toBeUndefined();

	await reset_rate_limits(f.t, [f.db.userId]);
	const moved = await test_move_nodes(f.t, f.asOwner, {
		membershipId: f.db.membershipId,
		itemIds: [fileId],
		targetParentId: restrictedId,
	});
	expect(moved._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	expect(await get_node(f, fileId)).toMatchObject({ treePath: "/r/y.md", restrictedScopeNodeId: fileId });
	expect(await member_levels(f, fileId)).toEqual(["content.read", "content.write"]);
	expect(await can(f, member(f), fileId, "content.write")).toBe(true);

	// Without the invitation, workspace view alone still lets the member read it inside /r.
	await unshare(f, fileId, { kind: "user", userId: f.memberId });
	expect(await workspace_grants(f, fileId)).not.toEqual([]);
	expect(await can(f, member(f), fileId)).toBe(true);
	expect(await can(f, member(f), fileId, "content.write")).toBe(false);
});

// Temporary: the release 3 checks. Remove these tests with the release 3 cleanup.

/** Page `check_restricted_files` to the end. */
async function check_restricted_files(f: Fixture) {
	const differences: string[] = [];
	const busyWorkspaceIds: string[] = [];
	let cursor: string | null = null;
	do {
		const page: { differences: string[]; busyWorkspaceIds: string[]; cursor: string | null } = await f.t.query(
			internal.files_pending_overlay.check_restricted_files,
			{ cursor },
		);
		differences.push(...page.differences);
		busyWorkspaceIds.push(...page.busyWorkspaceIds);
		cursor = page.cursor;
	} while (cursor !== null);
	return { differences, busyWorkspaceIds };
}

test("the release 3 gate lists every restricted file: live, in Trash, staged in a Move and with a stale flag", async () => {
	const f = await fixture();
	// Neither a restricted folder nor a file with added people counts.
	await seed_restricted(f);
	const sharedId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/shared.md" });
	expect((await share_with(f, sharedId, "read"))._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect(await check_restricted_files(f)).toEqual({ differences: [], busyWorkspaceIds: [] });

	const oldId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/old.md" });
	await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: oldId });
	const goneId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/gone.md" });
	await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: goneId });
	await archive_file(f, "/v/gone.md");
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	// More ordinary rows than one page, then a file whose flag says open but whose pointer is itself.
	const staleId = await f.t.run(async (ctx) => {
		const { _id, _creationTime, ...file } = (await ctx.db.get("files_nodes", sharedId))!;
		for (let i = 0; i < 250; i++) {
			await ctx.db.insert("files_nodes", { ...file, name: `s${i}.md`, path: `/v/s${i}.md`, treePath: `/v/s${i}.md` });
		}
		const id = await ctx.db.insert("files_nodes", {
			...file,
			name: "stale.md",
			path: "/v/stale.md",
			treePath: "/v/stale.md",
		});
		await ctx.db.patch("files_nodes", id, { restrictedScopeNodeId: id, isRestrictedScopeRoot: false });
		return id;
	});

	// A Move that stages the old file somewhere else.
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
		} = (await ctx.db.get("files_nodes", oldId))!;
		await ctx.db.insert("files_saved_places", {
			...header,
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			cohortId,
			nodeId: oldId,
			nodeCreationTime: _creationTime,
			contentId: null,
			view: "after",
		});
	});

	const found = await check_restricted_files(f);
	expect(found.differences.filter((line) => line.startsWith("restricted file"))).toEqual([
		expect.stringContaining(`restricted file ${oldId} (live)`),
		expect.stringContaining(`restricted file ${goneId} (in Trash)`),
		expect.stringContaining(`restricted file ${staleId} (live)`),
		expect.stringContaining(`restricted file ${oldId} staged in Move`),
	]);
	expect(found.differences).toHaveLength(4);
	expect(new Set(found.busyWorkspaceIds)).toEqual(new Set([f.db.workspaceId]));
});

test("the release 3 retire check passes a right copy and names each difference", async () => {
	const f = await fixture();
	const oldId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/old.md" });
	await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: oldId });
	expect((await share_with(f, oldId, "read"))._nay).toBeUndefined();

	// The copy in an owner-only restricted folder next to the old file, with the member added to the file.
	const newId = await test_create_saved_text_file(f.t, {
		membershipId: f.db.membershipId,
		path: "/v/old-private/old.md",
	});
	const folderId = (await get_node(f, newId)).parentId as Id<"files_nodes">;
	expect(await restrict_as_owner(f, folderId)).toEqual({ _yay: null });
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect((await share_with(f, newId, "read"))._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	const retire = async () =>
		(
			await f.t.query(internal.files_pending_overlay.check_restricted_file_retire, {
				oldFileId: oldId,
				newFileId: newId,
			})
		).differences;
	expect(await retire()).toEqual([]);

	// A higher level on the copy.
	expect((await share_with(f, newId, "write"))._nay).toBeUndefined();
	expect(await retire()).toEqual([`new file has extra user:${f.memberId}:content.write`]);
	expect((await share_with(f, newId, "read"))._nay).toBeUndefined();

	// The member on the folder would get the folder and every later file in it.
	expect((await share_with(f, folderId, "read"))._nay).toBeUndefined();
	expect(await retire()).toEqual([`new folder has people: user:${f.memberId}:content.read`]);
	await unshare(f, folderId, { kind: "user", userId: f.memberId });
	expect(await retire()).toEqual([]);

	// Another file in the folder.
	await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/old-private/other.md" });
	expect(await retire()).toEqual(["new folder holds something other than the copy"]);
});

test("the release 3 retire check costs the same with 300 sibling files as with none", async () => {
	const f = await fixture();
	const plainId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/plain.md" });
	const oldId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/old.md" });
	await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: oldId });
	const newId = await test_create_saved_text_file(f.t, {
		membershipId: f.db.membershipId,
		path: "/v/old-private/old.md",
	});
	const folderId = (await get_node(f, newId)).parentId as Id<"files_nodes">;
	expect(await restrict_as_owner(f, folderId)).toEqual({ _yay: null });
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	const costs: Array<ReturnType<typeof transaction_cost>> = [];
	test_spy_handler(check_restricted_file_retire, async (handler, ctx, args) => {
		const before = await ctx.meta.getTransactionMetrics();
		const result = await handler(ctx, args);
		costs.push(transaction_cost(before, await ctx.meta.getTransactionMetrics()));
		return result;
	});
	const retire = () =>
		f.t.query(internal.files_pending_overlay.check_restricted_file_retire, { oldFileId: oldId, newFileId: newId });

	expect((await retire()).differences).toEqual([]);
	await f.t.run(async (ctx) => {
		// Siblings of the old file and of the new folder, in /v.
		const { _id, _creationTime, ...file } = (await ctx.db.get("files_nodes", plainId))!;
		for (let i = 0; i < 300; i++) {
			await ctx.db.insert("files_nodes", { ...file, name: `s${i}.md`, path: `/v/s${i}.md`, treePath: `/v/s${i}.md` });
		}
	});
	expect((await retire()).differences).toEqual([]);

	const [small, big] = costs;
	expect(big!.documentsRead).toBe(small!.documentsRead);
	expect(big!.databaseQueries).toBe(small!.databaseQueries);
});

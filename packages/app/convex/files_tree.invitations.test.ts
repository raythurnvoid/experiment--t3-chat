import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { files_sort_invitation_key } from "../server/server-utils.ts";
import { files_sort_text_key } from "../shared/files-sort.ts";
import { access_control_db_ensure_role_assignment } from "./access_control.ts";
import { transaction_cost } from "./files_pending_overlay_limits.setup.test.ts";
import {
	test_create_saved_text_file,
	test_db_hold_move_slot,
	test_mocks,
	test_mocks_fill_db_with,
	test_rename_node,
} from "./setup.test.ts";
import { fixture, mock_share_storage, reset_rate_limits, type Fixture } from "./files_share_links.setup.test.ts";

beforeEach(mock_share_storage);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function list(
	f: Fixture,
	prefix = "",
	role: "member" | "admin" | null = null,
	cursor: string | null = null,
	numItems = 50,
) {
	return f.asMember.query(api.files_tree.list_invitations, {
		membershipId: f.memberMembershipId,
		role,
		prefix,
		paginationOpts: { cursor, numItems },
	});
}

function open(f: Fixture, grantId: Id<"access_control_permission_grants">, role: "member" | null = null) {
	return f.asMember.query(api.files_tree.open_invitation, { membershipId: f.memberMembershipId, role, grantId });
}

test("a confirmed invitation keeps its name and date, but a new grant cannot revive its ID", async () => {
	const f = await fixture();
	const target = { membershipId: f.db.membershipId, nodeId: f.nodeId };
	const state = (await f.asOwner.query(api.files_sharing.get_node_share_state, target))!;
	const grant = { ...target, principal: { kind: "user", userId: f.memberId } as const };
	const shared = await f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
		...grant,
		level: "read",
		acknowledgedInvitationName: { name: state.nodeName, updatedAt: state.nodeUpdatedAt },
	});
	expect(shared._nay).toBeUndefined();
	const first = (await list(f, "DOC")).page;
	expect(first).toEqual([{ id: expect.any(String), label: "doc.md", date: Date.now() }]);
	const { id } = first[0];
	expect(await open(f, id)).toEqual({ nodeId: f.nodeId, kind: "file" });

	vi.advanceTimersByTime(10);
	const renamed = await test_rename_node(f.t, f.asOwner, { ...target, path: "changed.md" });
	expect(renamed._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	await reset_rate_limits(f.t, [f.db.userId]);
	expect(
		(await f.asOwner.mutation(api.files_sharing.set_node_share_grant, { ...grant, level: "write" }))._nay,
	).toBeUndefined();
	expect((await list(f, "doc")).page).toEqual(first);
	expect((await list(f, "changed")).page).toEqual([]);
	expect(await open(f, id)).toEqual({ nodeId: f.nodeId, kind: "file" });
	const grants = await f.t.run((ctx) => ctx.db.query("access_control_permission_grants").collect());
	expect(grants.filter((g) => g.invitedAt !== undefined).map((g) => g._id)).toEqual([id]);
	const current = await f.asOwner.query(api.files_sharing.get_node_share_state, target);
	expect(current?.nodeName).toBe("changed.md");
	expect(JSON.stringify(current)).not.toContain("doc.md");

	await reset_rate_limits(f.t, [f.db.userId]);
	expect((await f.asOwner.mutation(api.files_sharing.remove_node_share_grant, grant))._nay).toBeUndefined();
	expect((await list(f)).page).toEqual([]);
	expect(await open(f, id)).toBeNull();
	await reset_rate_limits(f.t, [f.db.userId]);
	expect(
		(await f.asOwner.mutation(api.files_sharing.set_node_share_grant, { ...grant, level: "read" }))._nay,
	).toBeUndefined();
	const replacement = (await list(f)).page[0];
	expect(replacement.label).toBe("Shared item");
	expect(replacement.id).not.toBe(id);
	expect(replacement.date).toBeGreaterThan(first[0].date);
	expect(await open(f, id)).toBeNull();
});

test.each(["name", "version"])("a stale %s does not stamp a private name", async (stale) => {
	const f = await fixture();
	const target = { membershipId: f.db.membershipId, nodeId: f.nodeId };
	const state = (await f.asOwner.query(api.files_sharing.get_node_share_state, target))!;
	const result = await f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
		...target,
		principal: { kind: "user", userId: f.memberId },
		level: "read",
		acknowledgedInvitationName: {
			name: stale === "name" ? "/hidden/doc.md" : state.nodeName,
			updatedAt: stale === "version" ? state.nodeUpdatedAt - 1 : state.nodeUpdatedAt,
		},
	});
	expect(result._nay).toBeUndefined();
	expect((await list(f)).page.map((x) => x.label)).toEqual(["Shared item"]);
});

test("role pages and opens follow current assignments, separate from a personal invitation", async () => {
	const f = await fixture();
	const other = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/second.md" });
	for (const nodeId of [f.nodeId, other]) {
		await reset_rate_limits(f.t, [f.db.userId]);
		const target = { membershipId: f.db.membershipId, nodeId };
		const state = (await f.asOwner.query(api.files_sharing.get_node_share_state, target))!;
		const result = await f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
			...target,
			level: "read",
			principal: { kind: "role", role: "member" },
			acknowledgedInvitationName: { name: state.nodeName, updatedAt: state.nodeUpdatedAt },
		});
		expect(result._nay).toBeUndefined();
	}
	await reset_rate_limits(f.t, [f.db.userId]);
	await f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
		membershipId: f.db.membershipId,
		nodeId: f.nodeId,
		level: "read",
		principal: { kind: "user", userId: f.memberId },
	});
	const personal = (await list(f)).page[0];
	const first = await list(f, "sh", "member", null, 1);
	const second = await list(f, "sh", "member", first.continueCursor, 1);
	expect([...first.page, ...second.page].map((x) => x.label)).toEqual(["Shared item", "Shared item"]);
	expect((await list(f, "doc", "member")).page).toEqual([]);
	expect((await list(f, "member", "member")).page).toEqual([]);
	expect(await open(f, personal.id, "member")).toBeNull();
	expect(await open(f, first.page[0].id)).toBeNull();
	expect(await open(f, first.page[0].id, "member")).toEqual({ nodeId: f.nodeId, kind: "file" });
	const assign = (role: "member" | "admin") =>
		f.t.run(async (ctx) => {
			const assignment = await ctx.db
				.query("access_control_role_assignments")
				.withIndex("by_organization_workspace_user", (q) =>
					q.eq("organizationId", f.db.organizationId).eq("workspaceId", f.db.workspaceId).eq("userId", f.memberId),
				)
				.unique();
			await ctx.db.patch("access_control_role_assignments", assignment!._id, { role });
		});
	await assign("admin");
	expect((await list(f, "sh", "member")).page).toEqual([]);
	await expect(list(f, "sh", "member", first.continueCursor, 1)).rejects.toThrow("InvalidCursor");
	expect(await open(f, first.page[0].id, "member")).toBeNull();
	expect(await open(f, personal.id)).toEqual({ nodeId: f.nodeId, kind: "file" });
	// The same role now comes from the default workspace, in addition to the local admin role.
	await f.t.run(async (ctx) => {
		const org = (await ctx.db.get("organizations", f.db.organizationId))!;
		await access_control_db_ensure_role_assignment(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: org.defaultWorkspaceId!,
			userId: f.memberId,
			role: "member",
			now: Date.now(),
		});
	});
	expect((await list(f, "sh", "member")).page).toEqual([...first.page, ...second.page]);
	expect(await open(f, first.page[0].id, "member")).toEqual({ nodeId: f.nodeId, kind: "file" });
});

test("owner, wrong membership, other tenant and unstamped grants cannot open an invitation", async () => {
	const f = await fixture();
	const result = await f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
		membershipId: f.db.membershipId,
		nodeId: f.nodeId,
		principal: { kind: "user", userId: f.memberId },
		level: "write",
	});
	expect(result._nay).toBeUndefined();
	const grantId = (await list(f)).page[0].id;
	const request = { membershipId: f.db.membershipId, role: null };
	for (const actor of [f.asOwner, f.asMember]) {
		const page = await actor.query(api.files_tree.list_invitations, {
			...request,
			prefix: "",
			paginationOpts: { cursor: null, numItems: 50 },
		});
		expect(page.page).toEqual([]);
		expect(await actor.query(api.files_tree.open_invitation, { ...request, grantId })).toBeNull();
	}
	await f.t.run((ctx) => ctx.db.patch("organizations", f.db.organizationId, { ownerUserId: f.memberId }));
	expect((await list(f)).page).toEqual([]);
	expect(await open(f, grantId)).toBeNull();
	await f.t.run((ctx) => ctx.db.patch("organizations", f.db.organizationId, { ownerUserId: f.db.userId }));
	expect(await open(f, grantId)).toEqual({ nodeId: f.nodeId, kind: "file" });

	const other = await f.t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "other-tenant" }));
	for (const change of [
		{ workspaceId: other.workspaceId },
		{ organizationId: other.organizationId },
		{ userId: other.userId },
		{ invitedAt: undefined, invitationLabel: undefined, invitationKey: undefined },
	]) {
		await f.t.run((ctx) =>
			ctx.db.patch("access_control_permission_grants", grantId, {
				workspaceId: f.db.workspaceId,
				organizationId: f.db.organizationId,
				userId: f.memberId,
				...change,
			}),
		);
		expect((await list(f)).page).toEqual([]);
		expect((await list(f, "sh")).page).toEqual([]);
		expect(await open(f, grantId)).toBeNull();
	}
});

test("opening follows the published Move placement and refuses a retired extended root", async () => {
	const f = await fixture();
	const result = await f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
		membershipId: f.db.membershipId,
		nodeId: f.nodeId,
		principal: { kind: "user", userId: f.memberId },
		level: "read",
	});
	expect(result._nay).toBeUndefined();
	const invitation = (await list(f)).page[0];
	const { cohortId, afterId } = await f.t.run(async (ctx) => {
		const cohortId = await test_db_hold_move_slot(ctx, f.db);
		const {
			_id,
			_creationTime,
			createdBy: _createdBy,
			readOnly: _readOnly,
			readOnlyDecisionId: _decision,
			moveCohortId: _move,
			scopeOpId: _scope,
			...header
		} = (await ctx.db.get("files_nodes", f.nodeId))!;
		const place = {
			...header,
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			cohortId,
			nodeId: _id,
			nodeCreationTime: _creationTime,
			contentId: null,
		};
		await ctx.db.insert("files_saved_places", { ...place, view: "before" });
		const afterId = await ctx.db.insert("files_saved_places", {
			...place,
			view: "after",
			archiveOperationId: "deleted",
		});
		await ctx.db.patch("files_nodes", f.nodeId, { moveCohortId: cohortId });
		return { cohortId, afterId };
	});
	expect(await open(f, invitation.id)).toEqual({ nodeId: f.nodeId, kind: "file" });
	await f.t.run(async (ctx) => {
		await ctx.db.patch("files_move_cohorts", cohortId, { visibleView: "after", publishedAt: Date.now() });
		const slot = await ctx.db.query("files_move_workspace_slots").unique();
		await ctx.db.patch("files_move_workspace_slots", slot!._id, { visibleView: "after" });
	});
	expect(await open(f, invitation.id)).toBeNull();
	await f.t.run((ctx) =>
		ctx.db.patch("files_saved_places", afterId, {
			archiveOperationId: null,
			parentExtendedScopeNodeId: undefined,
		}),
	);
	expect(await open(f, invitation.id)).toBeNull();
	expect((await list(f)).page).toEqual([invitation]);
});

async function seed_invitations(f: Fixture, labels: string[], date: number) {
	return f.t.run(async (ctx) => {
		const result = [];
		const scope = { organizationId: f.db.organizationId, workspaceId: f.db.workspaceId };
		for (const [i, label] of labels.entries()) {
			const name = "renamed" + date + "-" + i;
			const nodeId = await ctx.db.insert("files_nodes", {
				...test_mocks.files.base(),
				...scope,
				createdBy: f.db.userId,
				updatedBy: f.db.userId,
				parentId: "root",
				name,
				sortName: files_sort_text_key(name),
				kind: "folder",
				path: "/" + name,
				treePath: "/" + name + "/",
				pathDepth: 1,
			});
			await ctx.db.patch("files_nodes", nodeId, { extendedScopeNodeId: nodeId, parentExtendedScopeNodeId: null });
			result.push(
				await ctx.db.insert("access_control_permission_grants", {
					...scope,
					resourceKind: "file",
					resourceId: nodeId,
					principalKind: "user",
					userId: f.memberId,
					permission: "content.read",
					createdAt: date,
					updatedAt: date,
					invitedAt: i === 0 ? date + 1 : date,
					invitationLabel: label,
					invitationKey: files_sort_invitation_key(label),
				}),
			);
		}
		return result;
	});
}

test.each(["", "file"])("a growing invitation page splits without losing IDs for prefix '%s'", async (prefix) => {
	const f = await fixture();
	const ids = await seed_invitations(f, Array<string>(51).fill("File10"), 1);
	const first = await list(f, prefix);
	expect(first.page).toHaveLength(50);
	const added = await seed_invitations(f, ["File01", "File02"], 3);
	const refresh = (cursor: string | null, endCursor: string) =>
		f.asMember.query(api.files_tree.list_invitations, {
			membershipId: f.memberMembershipId,
			role: null,
			prefix,
			paginationOpts: { cursor, endCursor, numItems: 50 },
		});
	const grown = await refresh(null, first.continueCursor);
	expect(grown.pageStatus, `refreshed page returned ${grown.page.length} invitations`).toBe("SplitRequired");
	expect(grown.page).toEqual([]);
	expect(grown.continueCursor).toBe(first.continueCursor);
	expect(grown.splitCursor).toBeTruthy();
	const left = await refresh(null, grown.splitCursor!);
	const right = await refresh(grown.splitCursor!, grown.continueCursor);
	const last = await list(f, prefix, null, grown.continueCursor);
	expect(last.isDone).toBe(true);
	const original = prefix ? ids : [ids[0], ...ids.slice(1).reverse()];
	expect([...left.page, ...right.page, ...last.page].map((x) => x.id)).toEqual([...added, ...original]);
});

test("date and prefix pages keep every tie and distinguish digits, accents and Unicode boundaries", async () => {
	const f = await fixture();
	const max = String.fromCodePoint(0x10ffff);
	const long = "q".repeat(254);
	const labels = [
		...Array<string>(50).fill("File10"),
		"File11",
		"File01",
		"Café",
		"Cafe" + String.fromCodePoint(769),
		"ΟΣ",
		"ΟΣΑ",
		"😀after",
		"x" + max,
		"y",
		max + "top",
		long + "a",
		long + "b",
		"z😀",
		"z" + String.fromCodePoint(0xffff),
		...Array<string>(50).fill("tied"),
	];
	const ids = await seed_invitations(f, labels, 1);
	const matches = async (prefix: string) => {
		const found = [];
		let cursor: string | null = null;
		for (let i = 0; i < 10; i++) {
			const page: Awaited<ReturnType<typeof list>> = await list(f, prefix, null, cursor, 100);
			expect(page.page.length).toBeLessThanOrEqual(50);
			found.push(...page.page.map((x) => x.id));
			if (page.isDone) return found;
			cursor = page.continueCursor;
		}
		throw new Error("Invitation pages did not finish");
	};
	expect(await matches("renamed")).toEqual([]);
	expect(await matches("file10")).toEqual(ids.slice(0, 50));
	expect(await matches("file1")).toEqual(ids.slice(0, 51));
	expect(await matches("file01")).toEqual([ids[51]]);
	expect(await matches("CAFE")).toEqual([ids[52], ids[53]]);
	expect(await matches("cafe" + String.fromCodePoint(769))).toEqual([ids[52], ids[53]]);
	expect(await matches("ΟΣ")).toEqual([ids[54], ids[55]]);
	expect(await matches("😀")).toEqual([ids[56]]);
	expect(await matches("x" + max)).toEqual([ids[57]]);
	expect(await matches(max)).toEqual([ids[59]]);
	expect(await matches(long + "b")).toEqual([ids[61]]);
	expect(await matches("z")).toEqual([ids[63], ids[62]]);
	const newest = [ids[0], ...ids.slice(1).reverse()];
	expect(await matches("")).toEqual(newest);
	expect(await matches(String.fromCodePoint(769))).toEqual(newest);
});

test("a late invitation prefix reads only the matching grant", async () => {
	const f = await fixture();
	const ids = await seed_invitations(f, [...Array<string>(50).fill("File10"), "Zebra"], 1);
	// The last match adds only its own document to the membership checks.
	const read = (prefix: string) =>
		f.asMember.run(async (ctx) => {
			const before = await ctx.meta.getTransactionMetrics();
			const result = await ctx.runQuery(api.files_tree.list_invitations, {
				membershipId: f.memberMembershipId,
				role: null,
				prefix,
				// A scan would spend this test budget before reaching the last label.
				paginationOpts: { cursor: null, numItems: 50, maximumRowsRead: 2 },
			});
			return { page: result.page, cost: transaction_cost(before, await ctx.meta.getTransactionMetrics()) };
		});
	const empty = await read("absent");
	const late = await read("z");
	expect(late.page.map((x) => x.id)).toEqual([ids[50]]);
	expect(late.cost.documentsRead).toBe(empty.cost.documentsRead + 1);
	expect(late.cost.documentsRead).toBeLessThan(12);
	expect(late.cost.databaseQueries).toBe(empty.cost.databaseQueries);
	expect(late.cost.documentsWritten + late.cost.functionsScheduled).toBe(0);
});

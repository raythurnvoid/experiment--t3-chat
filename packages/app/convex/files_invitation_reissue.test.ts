import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { FunctionArgs } from "convex/server";
import { api, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { files_sort_invitation_key } from "../server/server-utils.ts";
import { quotas_db_ensure } from "./quotas.ts";
import { test_create_saved_text_file, test_mocks_fill_db_with } from "./setup.test.ts";
import { fixture, mock_share_storage, reset_rate_limits, type Fixture } from "./files_share_links.setup.test.ts";

beforeEach(mock_share_storage);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

type Principal = FunctionArgs<typeof internal.files_invitation_reissue.reissue>["approved"]["principal"];
type GrantId = Id<"access_control_permission_grants">;

const undated = { invitedAt: undefined, invitationLabel: undefined, invitationKey: undefined };

function read_grants(f: Fixture) {
	return f.t.run((ctx) => ctx.db.query("access_control_permission_grants").collect());
}

async function share(f: Fixture, principal: Principal, level: "read" | "write") {
	await reset_rate_limits(f.t, [f.db.userId]);
	const result = await f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
		membershipId: f.db.membershipId,
		nodeId: f.nodeId,
		principal,
		level,
	});
	expect(result._nay).toBeUndefined();
}

async function unshare(f: Fixture, principal: Principal) {
	await reset_rate_limits(f.t, [f.db.userId]);
	const result = await f.asOwner.mutation(api.files_sharing.remove_node_share_grant, {
		membershipId: f.db.membershipId,
		nodeId: f.nodeId,
		principal,
	});
	expect(result._nay).toBeUndefined();
}

/**
 * Share the fixture file with Can edit, then remove the invitation, like a grant from before invitations.
 */
async function older_grant(f: Fixture, principal: Principal = { kind: "user", userId: f.memberId }) {
	await share(f, principal, "write");
	const grant = (await read_grants(f)).find((grant) => grant.invitedAt !== undefined)!;
	await f.t.run((ctx) => ctx.db.patch("access_control_permission_grants", grant._id, undated));
	// Finish the jobs of the share. This also moves the clock, so a changed old time would show.
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	vi.advanceTimersByTime(1000);
	return {
		grantId: grant._id,
		approved: {
			organizationId: f.db.organizationId,
			ownerUserId: f.db.userId,
			workspaceId: f.db.workspaceId,
			nodeId: f.nodeId,
			root: "added_people" as const,
			principal,
			permissions: ["content.write" as const, "content.read" as const],
		},
	};
}

type Request = Awaited<ReturnType<typeof older_grant>>;

function reissue(f: Fixture, request: FunctionArgs<typeof internal.files_invitation_reissue.reissue>) {
	return f.t.mutation(internal.files_invitation_reissue.reissue, request);
}

function audit(f: Fixture, principalKind: "user" | "role", cursor: string | null = null) {
	return f.t.query(internal.files_invitation_reissue.audit, { principalKind, cursor });
}

function list(f: Fixture) {
	return f.asMember.query(api.files_tree.list_invitations, {
		membershipId: f.memberMembershipId,
		role: null,
		prefix: "",
		paginationOpts: { cursor: null, numItems: 50 },
	});
}

/**
 * Read everything a reissue could change by accident.
 */
function read_state(f: Fixture) {
	return f.t.run(async (ctx) => ({
		grants: await ctx.db.query("access_control_permission_grants").collect(),
		roles: await ctx.db.query("access_control_role_assignments").collect(),
		versions: await ctx.db.query("files_media_validation_versions").collect(),
		nodes: await ctx.db.query("files_nodes").collect(),
		links: await ctx.db.query("files_share_links").collect(),
		scheduled: await ctx.db.system.query("_scheduled_functions").collect(),
	}));
}

async function expect_refused(f: Fixture, request: Request, message: string) {
	const before = await read_state(f);
	expect(await reissue(f, request), message).toEqual({ _nay: { message } });
	expect(await read_state(f), "a refusal writes nothing").toEqual(before);
}

describe("reissue", () => {
	test("adds only the date, the neutral label and its key, and a retry keeps the date", async () => {
		const f = await fixture();
		const request = await older_grant(f);
		const before = await read_state(f);
		expect((await list(f)).page).toEqual([]);

		const invitedAt = Date.now();
		expect(await reissue(f, request)).toEqual({ _yay: { invitedAt } });
		const after = await read_state(f);
		expect(after).toEqual({
			...before,
			grants: before.grants.map((grant) =>
				grant._id === request.grantId
					? { ...grant, invitedAt, invitationLabel: "Shared item", invitationKey: "shared item" }
					: grant,
			),
		});
		expect((await list(f)).page).toEqual([{ id: request.grantId, label: "Shared item", date: invitedAt }]);

		// The first reply was lost, so the operator sends the same request again.
		vi.advanceTimersByTime(1000);
		expect(await reissue(f, request), "a retry returns the saved date").toEqual({ _yay: { invitedAt } });
		expect(await read_state(f), "a retry writes nothing").toEqual(after);
	});

	test("refuses an incomplete invitation", async () => {
		const f = await fixture();
		const request = await older_grant(f);
		await f.t.run((ctx) => ctx.db.patch("access_control_permission_grants", request.grantId, { invitedAt: 1 }));
		await expect_refused(f, request, "This invitation is incomplete");
	});

	test("refuses each fact that differs from the approval", async () => {
		const f = await fixture();
		const request = await older_grant(f);
		const other = await f.t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "other-tenant" }));
		const { approved } = request;
		const cases: [Partial<Request["approved"]>, string][] = [
			[{ organizationId: other.organizationId }, "This grant is in another workspace"],
			[{ workspaceId: other.workspaceId }, "This grant is in another workspace"],
			[{ principal: { kind: "user", userId: f.db.userId } }, "This grant is for another person or role"],
			[{ principal: { kind: "role", role: "member" } }, "This grant is for another person or role"],
		];
		for (const [change, message] of cases)
			await expect_refused(f, { ...request, approved: { ...approved, ...change } }, message);
		const writeGrant = (await read_grants(f)).find((grant) => grant.permission === "content.write")!;
		await expect_refused(f, { ...request, grantId: writeGrant._id }, "This grant is not a Read grant");
	});

	test("refuses a service account, which has no invitations", async () => {
		const f = await fixture();
		const request = await older_grant(f);
		await f.t.run((ctx) =>
			ctx.db.patch("access_control_permission_grants", request.grantId, { principalKind: "service_account" }),
		);
		await expect_refused(f, request, "This grant is for another person or role");
	});

	test("refuses another item and a changed role", async () => {
		const f = await fixture();
		const request = await older_grant(f, { kind: "role", role: "member" });
		const patch_grant = (value: Partial<Doc<"access_control_permission_grants">>) =>
			f.t.run((ctx) => ctx.db.patch("access_control_permission_grants", request.grantId, value));
		await patch_grant({ resourceId: f.db.workspaceId });
		await expect_refused(f, request, "This grant is for another item");
		await patch_grant({ resourceId: f.nodeId, resourceKind: "workspace" });
		await expect_refused(f, request, "This grant is for another item");
		await patch_grant({ resourceKind: "file", role: "admin" });
		await expect_refused(f, request, "This grant is for another person or role");
		await patch_grant({ role: "member" });
		expect((await reissue(f, request))._nay).toBeUndefined();
	});

	test("refuses an item of another workspace or organization", async () => {
		const f = await fixture();
		const request = await older_grant(f, { kind: "role", role: "member" });
		const other = await f.t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "other-tenant" }));
		// The grants name another tenant than their item, and the approval repeats the wrong tenant.
		const patch_grants = (value: Partial<Doc<"access_control_permission_grants">>) =>
			f.t.run(async (ctx) => {
				for (const grant of await ctx.db.query("access_control_permission_grants").collect())
					await ctx.db.patch("access_control_permission_grants", grant._id, value);
			});
		await patch_grants({ workspaceId: other.workspaceId });
		const inWorkspace = { ...request.approved, workspaceId: other.workspaceId };
		await expect_refused(f, { ...request, approved: inWorkspace }, "This item no longer exists");
		await patch_grants({ workspaceId: f.db.workspaceId, organizationId: other.organizationId });
		const inOrganization = {
			...request.approved,
			organizationId: other.organizationId,
			ownerUserId: other.userId,
		};
		await expect_refused(f, { ...request, approved: inOrganization }, "This item no longer exists");
	});

	test("a revoked grant stays revoked, before and after the reissue", async () => {
		const f = await fixture();
		const principal = { kind: "user", userId: f.memberId } as const;
		const request = await older_grant(f);
		await unshare(f, principal);
		await share(f, principal, "write");
		await expect_refused(f, request, "This grant was revoked");

		const other = await fixture();
		const reissued = await older_grant(other);
		expect((await reissue(other, reissued))._nay).toBeUndefined();
		await unshare(other, { kind: "user", userId: other.memberId });
		await expect_refused(other, reissued, "This grant was revoked");
		expect((await list(other)).page).toEqual([]);
	});

	test("a level change refuses the reissue, or keeps a finished one", async () => {
		const f = await fixture();
		const principal = { kind: "user", userId: f.memberId } as const;
		const request = await older_grant(f);
		await share(f, principal, "read");
		await expect_refused(f, request, "The access level changed");
		const lowered = { ...request, approved: { ...request.approved, permissions: ["content.read" as const] } };
		const invitedAt = (await reissue(f, lowered))._yay!.invitedAt;
		vi.advanceTimersByTime(1000);
		await share(f, principal, "write");
		expect((await list(f)).page).toEqual([{ id: request.grantId, label: "Shared item", date: invitedAt }]);
	});

	test("a restriction after the approval needs a new approval", async () => {
		const base = await fixture();
		await test_create_saved_text_file(base.t, { membershipId: base.db.membershipId, path: "/r/x.md" });
		const nodes = await base.t.run((ctx) => ctx.db.query("files_nodes").collect());
		const f = { ...base, nodeId: nodes.find((node) => node.path === "/r")!._id };
		const request = await older_grant(f);
		await reset_rate_limits(f.t, [f.db.userId]);
		const target = { membershipId: f.db.membershipId, nodeId: f.nodeId };
		expect((await f.asOwner.mutation(api.files_sharing.restrict_node, target))._nay).toBeUndefined();
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
		await expect_refused(f, request, "The sharing of this item changed");
		const approved = { ...request.approved, root: "restricted" as const };
		expect((await reissue(f, { ...request, approved }))._nay).toBeUndefined();
		expect((await list(f)).page).toMatchObject([{ id: request.grantId, label: "Shared item" }]);
	});

	test("an owner change needs a new approval, and an owner's own Read keeps its invitation", async () => {
		const f = await fixture();
		const request = await older_grant(f);
		const transfer = (from: Fixture["asOwner"], newOwnerUserId: Id<"users">) =>
			from.mutation(api.access_control.transfer_organization_ownership, {
				organizationId: f.db.organizationId,
				newOwnerUserId,
			});
		await f.t.run(async (ctx) => {
			const organization = (await ctx.db.get("organizations", f.db.organizationId))!;
			// A new owner must be a member of the default workspace.
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: organization._id,
				workspaceId: organization.defaultWorkspaceId!,
				userId: f.memberId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			for (const userId of [f.memberId, f.db.userId])
				await quotas_db_ensure(ctx, { quotaName: "extra_organizations", userId, now: Date.now() });
		});
		expect(await transfer(f.asOwner, f.memberId)).toEqual({ _yay: null });
		await expect_refused(f, request, "The organization owner changed");

		const approved = { ...request.approved, ownerUserId: f.memberId };
		const reissued = await reissue(f, { ...request, approved });
		expect(reissued._nay).toBeUndefined();
		expect((await list(f)).page, "an owner has no invitation list").toEqual([]);
		await reset_rate_limits(f.t, [f.memberId]);
		expect(await transfer(f.asMember, f.db.userId)).toEqual({ _yay: null });
		expect((await list(f)).page, "the same invitation is back after the transfer").toEqual([
			{ id: request.grantId, label: "Shared item", date: reissued._yay!.invitedAt },
		]);
	});

	test("refuses an inactive member", async () => {
		const f = await fixture();
		const request = await older_grant(f);
		await f.t.run((ctx) => ctx.db.patch("organizations_workspaces_users", f.memberMembershipId, { active: false }));
		await expect_refused(f, request, "This person is not an active member");
	});

	test("reissues a role without holders, and refuses a role that is gone", async () => {
		const f = await fixture();
		const roleId = await f.t.run((ctx) =>
			ctx.db.insert("access_control_roles", {
				organizationId: f.db.organizationId,
				name: "Readers",
				normalizedName: "readers",
				description: "",
				permissions: [],
				createdBy: f.db.userId,
				createdAt: Date.now(),
				updatedAt: Date.now(),
			}),
		);
		const request = await older_grant(f, { kind: "role", role: roleId });
		const role = (await f.t.run((ctx) => ctx.db.get("access_control_roles", roleId)))!;
		await f.t.run((ctx) => ctx.db.delete("access_control_roles", roleId));
		await expect_refused(f, request, "This role no longer exists");
		const { _id, _creationTime, ...fields } = role;
		const otherId = await f.t.run((ctx) => ctx.db.insert("access_control_roles", fields));
		await f.t.run(async (ctx) => {
			for (const grant of await ctx.db.query("access_control_permission_grants").collect())
				await ctx.db.patch("access_control_permission_grants", grant._id, { role: otherId });
		});
		const approved = { ...request.approved, principal: { kind: "role" as const, role: otherId } };
		expect((await reissue(f, { ...request, approved }))._nay).toBeUndefined();
	});

	test("reissues a file in the Trash unless it is being deleted for good, and Restore shows the invitation again", async () => {
		const f = await fixture();
		const request = await older_grant(f);
		const target = { membershipId: f.db.membershipId, nodeIds: [String(f.nodeId)] };
		expect((await f.asOwner.mutation(api.files_nodes.archive_nodes, target))._nay).toBeUndefined();
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
		// The guard reads only the run ID on the file, so any run doc works here.
		await f.t.run(async (ctx) => {
			const purgeRunId = await ctx.db.insert("files_archive_runs", {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				userId: f.db.userId,
				force: false,
				kind: "purge",
				archiveOperationId: "purge",
				rootNodeIds: [],
				restoreRoots: [],
				phase: "apply",
				checkCursor: { rootIndex: 0, treePath: "" },
				discoverTreePaths: [],
				applyRootIndex: 0,
				active: false,
				skipOperationId: null,
				conflict: null,
				choice: null,
				applyToRemaining: { file: null, folder: null },
				revision: 0,
				requestFirstRunId: null,
				checkNamedItem: null,
				refusedItems: [],
			});
			await ctx.db.patch("files_nodes", f.nodeId, { purgeRunId });
		});
		await expect_refused(f, request, "This item no longer exists");
		await f.t.run((ctx) => ctx.db.patch("files_nodes", f.nodeId, { purgeRunId: undefined }));
		expect((await reissue(f, request))._nay).toBeUndefined();
		const open = () =>
			f.asMember.query(api.files_tree.open_invitation, {
				membershipId: f.memberMembershipId,
				role: null,
				grantId: request.grantId,
			});
		expect(await open()).toBeNull();
		await reset_rate_limits(f.t, [f.db.userId]);
		expect((await f.asOwner.mutation(api.files_nodes.unarchive_nodes, target))._nay).toBeUndefined();
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
		expect(await open()).toEqual({ nodeId: f.nodeId, kind: "file" });
	});
});

describe("audit", () => {
	/**
	 * Insert file Reads directly. The audit reads only the grant docs.
	 */
	function insert_grants(f: Fixture, values: Partial<Doc<"access_control_permission_grants">>[]) {
		return f.t.run(async (ctx) => {
			const ids: GrantId[] = [];
			for (const [index, value] of values.entries())
				ids.push(
					await ctx.db.insert("access_control_permission_grants", {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						resourceKind: "file",
						resourceId: `item-${index}`,
						principalKind: "user",
						userId: f.memberId,
						permission: "content.read",
						invitedAt: 1,
						invitationLabel: "Doc",
						invitationKey: files_sort_invitation_key("Doc"),
						createdAt: 1,
						updatedAt: 1,
						...value,
					}),
				);
			return ids;
		});
	}

	test("names each missing, partial and invalid invitation, and returns no label", async () => {
		const f = await fixture();
		const [missing, noLabel, noKey, noDate, badDate, badKey, noText] = await insert_grants(f, [
			undated,
			{ invitationLabel: undefined },
			{ invitationKey: undefined },
			{ invitedAt: undefined },
			{ invitedAt: -1 },
			{ invitationKey: "Doc" },
			{ invitationLabel: "", invitationKey: "" },
			{},
		]);
		const [role] = await insert_grants(f, [{ ...undated, principalKind: "role", userId: undefined, role: "member" }]);
		const people = await audit(f, "user");
		expect(people).toEqual({
			checkedCount: 8,
			missingGrantIds: [missing],
			partialGrantIds: [noDate, noLabel, noKey],
			invalidGrantIds: [badDate, badKey, noText],
			undatedGrantId: missing,
			cursor: null,
		});
		expect(JSON.stringify(people)).not.toMatch(/doc/i);
		expect(await audit(f, "role")).toMatchObject({ checkedCount: 1, missingGrantIds: [role], cursor: null });
	});

	test("the last page finds a grant that an older request added behind the cursor", async () => {
		const f = await fixture();
		await insert_grants(
			f,
			Array.from({ length: 201 }, () => ({})),
		);
		const first = await audit(f, "user");
		expect(first).toMatchObject({ checkedCount: 200, missingGrantIds: [], undatedGrantId: null });
		const [late] = await insert_grants(f, [undated]);
		expect(await audit(f, "user", first.cursor)).toEqual({
			checkedCount: 1,
			missingGrantIds: [],
			partialGrantIds: [],
			invalidGrantIds: [],
			undatedGrantId: late,
			cursor: null,
		});
	});

	test("visits no grant of another kind", async () => {
		const f = await fixture();
		const noise = { ...undated, resourceId: "noise" };
		const noiseCount = 900;
		await insert_grants(f, [
			...Array.from({ length: noiseCount / 3 }, () => ({ ...noise, permission: "content.write" as const })),
			...Array.from({ length: noiseCount / 3 }, () => ({
				...noise,
				principalKind: "service_account" as const,
				userId: undefined,
			})),
			...Array.from({ length: noiseCount / 3 }, () => ({ ...noise, resourceKind: "workspace" as const })),
			{},
		]);
		await audit(f, "user");
		// The metrics count returned docs only. Count field reads on the other docs too.
		const getPrototypeOf = Object.getPrototypeOf;
		let noiseVisits = 0;
		vi.spyOn(Object, "getPrototypeOf").mockImplementation((value: unknown) => {
			if (value !== null && typeof value === "object" && "resourceId" in value && value.resourceId === "noise")
				noiseVisits++;
			return getPrototypeOf(value);
		});
		expect(await audit(f, "user")).toMatchObject({ checkedCount: 1, undatedGrantId: null, cursor: null });
		expect(noiseVisits, "the index serves the whole range").toBeLessThan(noiseCount / 10);
	});
});

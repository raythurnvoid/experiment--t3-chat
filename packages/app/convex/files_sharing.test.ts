import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { PaginationOptions } from "convex/server";
import { ConvexError } from "convex/values";
import { api } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { access_control_db_ensure_role_assignment } from "./access_control.ts";
import { organizations_membership_lifetimes_db_record } from "./organizations_membership_lifetimes.ts";
import {
	fixture,
	insert_installation,
	link_on,
	mock_share_storage,
	read_links,
	reset_rate_limits,
	seed_big_folder,
	type Fixture,
} from "./files_share_links.setup.test.ts";
import { test_create_saved_text_file, test_finish_transfer_run } from "./setup.test.ts";

beforeEach(() => {
	mock_share_storage();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

type Person = {
	userId: Id<"users">;
	membershipId: Id<"organizations_workspaces_users">;
	asUser: Fixture["asOwner"];
};

async function add_person(f: Fixture, displayName: string): Promise<Person> {
	const person = await f.t.run(async (ctx) => {
		const now = Date.now();
		const userId = await ctx.db.insert("users", { clerkUserId: null });
		const membershipId = await ctx.db.insert("organizations_workspaces_users", {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			userId,
			active: true,
			pendingOrganizationRemoval: false,
			updatedAt: now,
			displayName,
			sortDisplayName: displayName,
		});
		await access_control_db_ensure_role_assignment(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			userId,
			role: "member",
			now,
		});
		return { userId, membershipId };
	});
	return { ...person, asUser: f.t.withIdentity({ issuer: "https://clerk.test", external_id: person.userId }) };
}

async function create_space(person: Person, name: string) {
	const created = await person.asUser.mutation(api.files_nodes.create_folder_node, {
		membershipId: person.membershipId,
		parentId: "root",
		path: name,
		privateSpace: true,
	});
	if (created._nay) throw new Error(created._nay.message);
	return created._yay.nodeId;
}

async function set_level(
	by: Person,
	spaceId: Id<"files_nodes">,
	person: Person,
	level: "read" | "write" | "manage" | null,
) {
	expect(
		await by.asUser.mutation(api.files_sharing.set_space_member, {
			membershipId: by.membershipId,
			nodeId: spaceId,
			userId: person.userId,
			level,
		}),
	).toEqual({ _yay: null });
}

const leave = (person: Person, nodeId: Id<"files_nodes">, otherManager: Person | null = null) =>
	person.asUser.mutation(api.files_sharing.leave_space, {
		membershipId: person.membershipId,
		nodeId,
		otherManagerUserId: otherManager && otherManager.userId,
	});

const share_state = (person: Person, nodeId: Id<"files_nodes">) =>
	person.asUser.query(api.files_sharing.get_node_share_state, { membershipId: person.membershipId, nodeId });

const list_members = async (person: Person, nodeId: Id<"files_nodes">) =>
	(
		await person.asUser.query(api.files_sharing.list_space_members, {
			membershipId: person.membershipId,
			nodeId,
			paginationOpts: { cursor: null, numItems: 25 },
		})
	).page;

/**
 * Take a person out of the workspace, and bring them back when `returns` is true.
 */
async function end_membership(f: Fixture, person: Person, args: { returns: boolean }) {
	for (const active of args.returns ? [false, true] : [false]) {
		await f.t.run(async (ctx) => {
			await ctx.db.patch("organizations_workspaces_users", person.membershipId, { active });
			const membership = (await ctx.db.get("organizations_workspaces_users", person.membershipId))!;
			await organizations_membership_lifetimes_db_record(ctx, [{ membership, active }]);
		});
	}
}

/**
 * Read a list as one grown page. A live page keeps its end when rows are added inside it, so it can hold
 * more rows than one read may look up.
 */
async function read_grown_page<Page extends { continueCursor: string }>(
	read: (paginationOpts: PaginationOptions) => Promise<Page>,
) {
	const first = await read({ cursor: null, numItems: 25 });
	const second = await read({ cursor: first.continueCursor, numItems: 25 });
	return await read({ cursor: null, numItems: 25, endCursor: second.continueCursor });
}
const SPLIT_PAGE = { page: [], pageStatus: "SplitRequired", splitCursor: expect.any(String) };

async function people(f: Fixture) {
	const owner: Person = { userId: f.db.userId, membershipId: f.db.membershipId, asUser: f.asOwner };
	return { owner, ana: await add_person(f, "Ana"), ben: await add_person(f, "Ben") };
}

describe("leave_space", () => {
	test("refuses the last live manager, also when another manager has a row from an older membership", async () => {
		const f = await fixture();
		const { ana, ben } = await people(f);
		const spaceId = await create_space(ana, "plans");
		await set_level(ana, spaceId, ben, "manage");
		await end_membership(f, ben, { returns: true });

		const refusal = "Another person with Can manage must stay in this space. Add one, then leave.";
		for (const named of [null, ana, ben]) expect((await leave(ana, spaceId, named))._nay?.message).toBe(refusal);
		expect(await share_state(ana, spaceId)).toMatchObject({
			canManage: true,
			space: { callerLevel: "manage", leaveNeedsManager: true },
		});

		// Ben is back in the workspace. Can edit is not enough, and once Ben can manage, Ana can leave.
		await set_level(ana, spaceId, ben, "write");
		expect((await leave(ana, spaceId, ben))._nay?.message).toBe(refusal);
		await set_level(ana, spaceId, ben, "manage");
		expect(await leave(ana, spaceId, ben)).toEqual({ _yay: null });
		expect(await share_state(ana, spaceId)).toBeNull();
		expect(await share_state(ben, spaceId)).toMatchObject({ canManage: true });
	});

	test("lets only one of two managers leave", async () => {
		const f = await fixture();
		const { ana, ben } = await people(f);
		const spaceId = await create_space(ana, "plans");
		await set_level(ana, spaceId, ben, "manage");

		const results = await Promise.all([leave(ana, spaceId, ben), leave(ben, spaceId, ana)]);
		expect(results.filter((result) => result._nay)).toHaveLength(1);
	});

	test("reads the same number of rows with many managers who left the workspace", async () => {
		const count_queries = async (staleCount: number) => {
			const f = await fixture();
			const { ana, ben } = await people(f);
			const spaceId = await create_space(ana, "plans");
			await f.t.run(async (ctx) => {
				for (let index = 0; index < staleCount; index++) {
					await ctx.db.insert("files_space_members", {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						spaceId,
						principal: { kind: "user", id: await ctx.db.insert("users", { clerkUserId: null }), lifetime: 1 },
						level: "manage",
					});
				}
			});
			await set_level(ana, spaceId, ben, "manage");
			return await ana.asUser.run(async (ctx) => {
				const before = await ctx.meta.getTransactionMetrics();
				const left = await ctx.runMutation(api.files_sharing.leave_space, {
					membershipId: ana.membershipId,
					nodeId: spaceId,
					otherManagerUserId: ben.userId,
				});
				expect(left).toEqual({ _yay: null });
				const after = await ctx.meta.getTransactionMetrics();
				return after.databaseQueries.used - before.databaseQueries.used;
			});
		};
		expect(await count_queries(40)).toBe(await count_queries(0));
	});

	test("the organization owner on the list counts as the manager who stays", async () => {
		const f = await fixture();
		const { owner, ana } = await people(f);
		const spaceId = await create_space(owner, "plans");
		await set_level(owner, spaceId, ana, "manage");

		expect(await share_state(ana, spaceId)).toMatchObject({ space: { leaveNeedsManager: false } });
		expect(await leave(ana, spaceId)).toEqual({ _yay: null });
	});

	test("lets a viewer leave, and the owner leave their own space and keep access", async () => {
		const f = await fixture();
		const { owner, ana } = await people(f);
		const spaceId = await create_space(owner, "plans");
		await set_level(owner, spaceId, ana, "read");

		expect(await leave(ana, spaceId)).toEqual({ _yay: null });
		expect(await share_state(ana, spaceId)).toBeNull();
		expect(await leave(owner, spaceId)).toEqual({ _yay: null });
		expect(await share_state(owner, spaceId)).toMatchObject({ canManage: true, space: { callerLevel: null } });
		expect((await leave(owner, spaceId))._nay?.message).toBe("You are not on the member list of this space.");
	});
});

describe("list_space_members", () => {
	test("keeps a person who left the workspace as a row a manager can remove", async () => {
		const f = await fixture();
		const { owner, ana, ben } = await people(f);
		const spaceId = await create_space(ana, "plans");
		await set_level(ana, spaceId, ben, "write");
		await end_membership(f, ben, { returns: false });

		expect(await list_members(owner, spaceId)).toEqual([
			{ userId: ana.userId, name: "Ana", level: "manage" },
			{ userId: ben.userId, name: null, level: "write" },
		]);
		await set_level(ana, spaceId, ben, null);
		expect(await list_members(owner, spaceId)).toHaveLength(1);
	});

	test("shows the space list for a file inside, and nothing to a person who only reads", async () => {
		const f = await fixture();
		const { ana, ben } = await people(f);
		const spaceId = await create_space(ana, "plans");
		await set_level(ana, spaceId, ben, "read");
		const fileId = await test_create_saved_text_file(f.t, {
			membershipId: f.db.membershipId,
			path: "/plans/note.md",
			textContent: "Hi",
		});

		expect(await share_state(ana, fileId)).toMatchObject({ space: { nodeId: spaceId, name: "plans" } });
		expect(await share_state(ben, fileId)).toMatchObject({ canManage: false, space: { callerLevel: "read" } });
		expect(await list_members(ana, spaceId)).toHaveLength(2);
		expect(await list_members(ben, spaceId)).toEqual([]);
	});
});

describe("list_space_members", () => {
	test("shows service accounts with their level, and no name once an account is revoked", async () => {
		const f = await fixture();
		const { owner, ana } = await people(f);
		const spaceId = await create_space(ana, "plans");
		const created = await owner.asUser.mutation(api.access_control.create_service_account, {
			membershipId: owner.membershipId,
			name: "Build bot",
		});
		if (created._nay) throw new Error(created._nay.message);
		const { serviceAccountId } = created._yay;
		expect(
			await owner.asUser.mutation(api.access_control.set_service_account_grant, {
				membershipId: owner.membershipId,
				serviceAccountId,
				resource: { kind: "file", nodeId: spaceId },
				level: "write",
			}),
		).toEqual({ _yay: null });
		const accounts = async () => (await list_members(ana, spaceId)).filter((entry) => "serviceAccountId" in entry);
		expect(await accounts()).toEqual([{ serviceAccountId, name: "Build bot", pluginName: null, level: "write" }]);

		await f.t.run((ctx) =>
			ctx.db.patch("access_control_service_accounts", serviceAccountId, { revokedAt: Date.now() }),
		);
		expect(await accounts()).toEqual([{ serviceAccountId, name: null, pluginName: null, level: "write" }]);
	});

	test("names the plugin that uses a service account", async () => {
		const f = await fixture();
		const { owner, ana } = await people(f);
		const spaceId = await create_space(ana, "plans");
		const installationId = await insert_installation(f);
		const { serviceAccountId } = (await f.t.run((ctx) =>
			ctx.db.get("plugins_workspace_installations", installationId),
		))!;
		await f.t.run((ctx) => ctx.db.patch("access_control_service_accounts", serviceAccountId, { name: "Build bot" }));
		expect(
			await owner.asUser.mutation(api.access_control.set_service_account_grant, {
				membershipId: owner.membershipId,
				serviceAccountId,
				resource: { kind: "file", nodeId: spaceId },
				level: "read",
			}),
		).toEqual({ _yay: null });
		expect(await list_members(ana, spaceId)).toContainEqual({
			serviceAccountId,
			name: "Build bot",
			pluginName: "Chat",
			level: "read",
		});
	});
});

describe("list_service_account_grants", () => {
	test("a private space in Trash is read-only until it is restored", async () => {
		vi.useFakeTimers();
		const f = await fixture();
		const { owner } = await people(f);
		const spaceId = await create_space(owner, "plans");
		const created = await owner.asUser.mutation(api.access_control.create_service_account, {
			membershipId: owner.membershipId,
			name: "Build bot",
		});
		if (created._nay) throw new Error(created._nay.message);
		const { serviceAccountId } = created._yay;
		const account = { membershipId: owner.membershipId, serviceAccountId };
		const resource = { kind: "file" as const, nodeId: spaceId };
		const set_grant = (level: "read" | "write") =>
			owner.asUser.mutation(api.access_control.set_service_account_grant, { ...account, resource, level });
		const read_entries = async () => {
			const listed = await owner.asUser.query(api.access_control.list_service_account_grants, {
				...account,
				paginationOpts: { cursor: null, numItems: 10 },
			});
			const single = await owner.asUser.query(api.access_control.get_service_account_grant_management_state, {
				...account,
				resource,
			});
			return [listed.page[0], single];
		};
		expect(await set_grant("write")).toEqual({ _yay: null });

		expect(
			(
				await owner.asUser.mutation(api.files_nodes.archive_nodes, {
					membershipId: owner.membershipId,
					nodeIds: [spaceId],
				})
			)._nay,
		).toBeUndefined();
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
		const inTrash = { level: "write", file: { inTrash: true }, canManage: false, grantableLevels: [] };
		expect(await read_entries(), "a space in Trash offers no change").toMatchObject([inTrash, inTrash]);
		expect((await set_grant("read"))._nay?.message).toBe('"plans" is in Trash. Restore it first.');

		expect(
			(
				await owner.asUser.mutation(api.files_nodes.unarchive_nodes, {
					membershipId: owner.membershipId,
					nodeIds: [spaceId],
				})
			)._nay,
		).toBeUndefined();
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
		const live = {
			level: "write",
			file: { inTrash: false },
			canManage: true,
			grantableLevels: ["read", "write", "manage"],
		};
		expect(await read_entries(), "Restore brings the controls back").toMatchObject([live, live]);
		expect(await set_grant("read")).toEqual({ _yay: null });
	});
});

describe("a page that grew", () => {
	test("splits before it looks up members, spaces or links", async () => {
		const f = await fixture();
		const { owner, ana } = await people(f);
		const spaceId = await create_space(ana, "plans");
		await f.t.run(async (ctx) => {
			const own = (await ctx.db
				.query("files_space_members")
				.withIndex("by_space_principal", (q) => q.eq("spaceId", spaceId))
				.first())!;
			const { _id, _creationTime, ...member } = own;
			for (let index = 0; index < 60; index++) {
				const userId = await ctx.db.insert("users", { clerkUserId: null });
				await ctx.db.insert("files_space_members", {
					...member,
					principal: { kind: "user", id: userId, lifetime: 1 },
				});
				// The split comes before the lookups, so these rows can point at the same space and file.
				await ctx.db.insert("files_space_members", member);
				await ctx.db.insert("files_share_links", {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					nodeId: f.nodeId,
					restrictedScopeNodeId: null,
					token: `token-${index}`,
					createdBy: f.db.userId,
					createdAt: Date.now(),
				});
			}
		});

		const at = { membershipId: owner.membershipId };
		expect(
			await read_grown_page((paginationOpts) =>
				owner.asUser.query(api.files_sharing.list_space_members, { ...at, nodeId: spaceId, paginationOpts }),
			),
		).toMatchObject(SPLIT_PAGE);
		expect(
			await read_grown_page((paginationOpts) =>
				owner.asUser.query(api.files_sharing.list_person_spaces, { ...at, userId: ana.userId, paginationOpts }),
			),
		).toMatchObject(SPLIT_PAGE);
		expect(
			await read_grown_page((paginationOpts) =>
				owner.asUser.query(api.files_share_links.list_space_links, { ...at, spaceId: null, paginationOpts }),
			),
		).toMatchObject(SPLIT_PAGE);
	});
});

describe("create_space_from_node", () => {
	const create_from = (person: Person, nodeId: Id<"files_nodes">, name: string) =>
		person.asUser.mutation(api.files_sharing.create_space_from_node, {
			membershipId: person.membershipId,
			nodeId,
			name,
			requestId: crypto.randomUUID(),
		});
	const read_paths = (f: Fixture) =>
		f.t.run(async (ctx) => (await ctx.db.query("files_nodes").collect()).map((node) => node.path).sort());

	test("moves the file into a new space that only its creator and the owner can open", async () => {
		const f = await fixture();
		const { ana, ben } = await people(f);
		const link = await f.asOwner.mutation(api.files_share_links.set_node_share_link, {
			membershipId: f.db.membershipId,
			nodeId: f.nodeId,
			enabled: true,
		});
		expect(link).toHaveProperty("_yay");

		const created = await create_from(ana, f.nodeId, "Doc Space");
		if (created._nay) throw new Error(created._nay.message);
		// Until the Move ends, the file keeps its old place and its old readers.
		expect(await share_state(ben, f.nodeId)).toMatchObject({ nodePath: "/doc.md", space: null });
		await test_finish_transfer_run(ana.asUser, created._yay.runId);

		expect(await share_state(ana, f.nodeId)).toMatchObject({
			nodePath: "/doc-space/doc.md",
			canManage: true,
			space: { nodeId: created._yay.spaceId, name: "doc-space", callerLevel: "manage" },
			link: null,
		});
		expect(await share_state(ben, f.nodeId)).toBeNull();
	});

	// The Share window offers the new member list only after `movedNodeIds` names the item. This is why.
	test.each(["staging", "published"] as const)(
		"a member added while the Move is %s stops it only if it is not published yet",
		async (addDuring) => {
			const f = await fixture();
			const { ana, ben } = await people(f);
			const { nodeId, folderId } = await seed_big_folder(f, 20);
			await link_on(f, nodeId);
			const created = await create_from(ana, folderId, "big-space");
			if (created._nay) throw new Error(created._nay.message);
			const { spaceId, runId } = created._yay;
			const read_run = async () =>
				(await ana.asUser.query(api.files_transfer_status.get, { membershipId: ana.membershipId, runId }))!;

			let movedWhenAdded: number | null = null;
			await test_finish_transfer_run(ana.asUser, runId, async () => {
				if (movedWhenAdded !== null) return;
				const cohort = await f.t.run((ctx) =>
					ctx.db
						.query("files_move_cohorts")
						.withIndex("by_origin_run", (q) => q.eq("origin.kind", "transfer").eq("origin.runId", runId))
						.order("desc")
						.first(),
				);
				if (cohort?.phase !== addDuring) return;
				movedWhenAdded = (await read_run()).movedNodeIds.length;
				await set_level(ana, spaceId, ben, "read");
			});

			const run = await read_run();
			if (addDuring === "staging") {
				expect(movedWhenAdded).toBe(0);
				expect(run).toMatchObject({
					activity: { status: "awaiting_input" },
					movedNodeIds: [],
					conflicts: [{ kind: "source_changed" }],
				});
				// The old place, the old readers and the public link all stay.
				expect(await share_state(ben, nodeId)).toMatchObject({ nodePath: "/big/zz.md", space: null });
				expect(await read_links(f.t, nodeId)).toHaveLength(1);
			} else {
				expect(movedWhenAdded).toBe(1);
				expect(run).toMatchObject({ activity: { status: "succeeded" }, movedNodeIds: [folderId] });
				expect(await share_state(ben, nodeId)).toMatchObject({ nodePath: "/big-space/big/zz.md" });
			}
		},
	);

	test("refuses a used name, a bad name, and an item in Trash, and leaves no new folder", async () => {
		const f = await fixture();
		const { owner, ana } = await people(f);
		await create_space(owner, "taken");
		const before = await read_paths(f);

		expect((await create_from(ana, f.nodeId, "taken"))._nay).toBeDefined();
		expect((await create_from(ana, f.nodeId, "a..b"))._nay).toBeDefined();
		await f.t.run((ctx) => ctx.db.patch("files_nodes", f.nodeId, { archiveOperationId: "op" }));
		expect((await create_from(ana, f.nodeId, "fresh"))._nay).toBeDefined();
		expect(await read_paths(f)).toEqual(before);
	});

	test("removes the new space again when the Move cannot start", async () => {
		const f = await fixture();
		const { ana } = await people(f);
		const otherId = await test_create_saved_text_file(f.t, {
			membershipId: f.db.membershipId,
			path: "/other.md",
			textContent: "Hi",
		});
		// One person runs one transfer at a time.
		expect(await create_from(ana, otherId, "first")).toHaveProperty("_yay");
		const before = await read_paths(f);

		await expect(create_from(ana, f.nodeId, "second")).rejects.toBeInstanceOf(ConvexError);
		expect(await read_paths(f)).toEqual(before);
	});

	test("refuses to take an item out of a space without Can manage there", async () => {
		const f = await fixture();
		const { ana, ben } = await people(f);
		const spaceId = await create_space(ana, "plans");
		await set_level(ana, spaceId, ben, "write");
		const fileId = await test_create_saved_text_file(f.t, {
			membershipId: f.db.membershipId,
			path: "/plans/note.md",
			textContent: "Hi",
		});

		expect(await share_state(ben, fileId)).toMatchObject({ canCreateSpace: false });
		expect((await create_from(ben, fileId, "mine"))._nay?.message).toBe(
			"You need Can manage on this space to move an item out of it.",
		);
		expect(await share_state(ana, fileId)).toMatchObject({ canCreateSpace: true });
	});
});

describe("list_person_spaces", () => {
	const list_spaces = async (person: Person, userId: Id<"users">) =>
		(
			await person.asUser.query(api.files_sharing.list_person_spaces, {
				membershipId: person.membershipId,
				userId,
				paginationOpts: { cursor: null, numItems: 25 },
			})
		).page
			.map((space) => `${space.name}:${space.level}`)
			.sort();
	const view = async (person: Person) =>
		(
			await person.asUser.query(api.files_sharing.get_people_view, {
				membershipId: person.membershipId,
				person: null,
			})
		)?.kind ?? null;

	test("gives the person id only for text that is a user id", async () => {
		const f = await fixture();
		const { owner, ana } = await people(f);
		const read_person = async (person: string) =>
			(await owner.asUser.query(api.files_sharing.get_people_view, { membershipId: owner.membershipId, person }))
				?.personUserId;

		expect(await read_person(ana.userId)).toBe(ana.userId);
		expect(await read_person("unknown")).toBeNull();
		expect(await read_person(f.nodeId)).toBeNull();
	});

	test("shows the owner every space, a manager only their own spaces, and other people nothing", async () => {
		const f = await fixture();
		const { owner, ana, ben } = await people(f);
		const cleo = await add_person(f, "Cleo");
		const anaSpace = await create_space(ana, "ana-space");
		await create_space(ana, "ana-other");
		const benSpace = await create_space(ben, "ben-space");
		await set_level(ana, anaSpace, cleo, "read");
		await set_level(ben, benSpace, cleo, "write");

		expect([await view(owner), await view(ana), await view(cleo)]).toEqual(["all", "managed", null]);
		expect(await list_spaces(owner, cleo.userId)).toEqual(["ana-space:read", "ben-space:write"]);
		// Ana sees no name of Ben's space. Where Cleo is not on the list, the level is null.
		expect(await list_spaces(ana, cleo.userId)).toEqual(["ana-other:null", "ana-space:read"]);
		expect(await list_spaces(cleo, ana.userId)).toEqual([]);

		// An older membership gives nothing on either side.
		await end_membership(f, cleo, { returns: true });
		expect(await list_spaces(owner, cleo.userId)).toEqual([]);
		expect(await list_spaces(ana, cleo.userId)).toEqual(["ana-other:null", "ana-space:null"]);
		await end_membership(f, ana, { returns: true });
		expect(await view(ana)).toBeNull();
		expect(await list_spaces(ana, cleo.userId)).toEqual([]);
	});
});

describe("list_space_links", () => {
	test("lists the links of one space or of General to the people who can turn them off", async () => {
		const f = await fixture();
		const { owner, ana, ben } = await people(f);
		const spaceId = await create_space(ana, "plans");
		await set_level(ana, spaceId, ben, "write");
		const fileId = await test_create_saved_text_file(f.t, {
			membershipId: f.db.membershipId,
			path: "/plans/note.md",
			textContent: "Hi",
		});
		const set_link = (person: Person, nodeId: Id<"files_nodes">, enabled: boolean) =>
			person.asUser.mutation(api.files_share_links.set_node_share_link, {
				membershipId: person.membershipId,
				nodeId,
				enabled,
			});
		expect(await set_link(ana, fileId, true)).toHaveProperty("_yay");
		expect(await set_link(owner, f.nodeId, true)).toHaveProperty("_yay");
		await reset_rate_limits(f.t, [ana.userId, owner.userId]);
		const list = async (person: Person, listed: Id<"files_nodes"> | null) =>
			(
				await person.asUser.query(api.files_share_links.list_space_links, {
					membershipId: person.membershipId,
					spaceId: listed,
					paginationOpts: { cursor: null, numItems: 25 },
				})
			).page;

		expect(await list(ana, spaceId)).toEqual([
			{
				nodeId: fileId,
				name: "note.md",
				path: "/plans/note.md",
				createdBy: ana.userId,
				createdAt: expect.any(Number),
			},
		]);
		expect((await list(owner, null)).map((link) => link.path)).toEqual(["/doc.md"]);
		// An editor of the space cannot turn links off, so the list is empty. The same holds for General.
		expect(await list(ben, spaceId)).toEqual([]);
		expect(await list(ben, null)).toEqual([]);
		// A folder that is not a space must not answer as General.
		expect(await list(owner, f.nodeId)).toEqual([]);

		expect(await set_link(ana, fileId, false)).toHaveProperty("_yay");
		expect(await list(ana, spaceId)).toEqual([]);
	});
});

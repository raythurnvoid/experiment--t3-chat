// Temporary (sharing release 3). Remove this file with `files_restricted_retire.ts` in the release 3 cleanup.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { access_control_db_can_act_on_file_node } from "./access_control.ts";
import { check_restricted_file_retire } from "./files_restricted_retire.ts";
import { transaction_cost } from "./files_pending_overlay_limits.setup.test.ts";
import {
	fixture,
	insert_installation,
	insert_link,
	mock_share_storage,
	reset_rate_limits,
	type Fixture,
} from "./files_share_links.setup.test.ts";
import {
	test_create_saved_text_file,
	test_db_hold_move_slot,
	test_move_nodes,
	test_restrict_old_file,
	test_mocks_fill_db_with,
	test_spy_handler,
} from "./setup.test.ts";

beforeEach(mock_share_storage);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function get_node(f: Fixture, nodeId: Id<"files_nodes">) {
	return f.t.run(async (ctx) => (await ctx.db.get("files_nodes", nodeId))!);
}

/** The owner adds a person, a role or an account to an item with one level. */
async function share(
	f: Fixture,
	nodeId: Id<"files_nodes">,
	level: "read" | "write" | "manage",
	principal:
		| { kind: "user"; userId: Id<"users"> }
		| { kind: "role"; role: "member" }
		| { kind: "service_account"; serviceAccountId: Id<"access_control_service_accounts"> } = {
		kind: "user",
		userId: f.memberId,
	},
) {
	await reset_rate_limits(f.t, [f.db.userId]);
	const result = await f.asOwner.mutation(api.files_sharing.set_node_share_grant, {
		membershipId: f.db.membershipId,
		nodeId,
		principal,
		level,
	});
	expect(result._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
}

function can_read(f: Fixture, userId: Id<"users">, nodeId: Id<"files_nodes">) {
	return f.t.run(async (ctx) =>
		access_control_db_can_act_on_file_node(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			subject: { kind: "user", userId, plugin: null },
			fileNode: (await ctx.db.get("files_nodes", nodeId))!,
			permission: "content.read",
		}),
	);
}

/** An old restricted file `/v/old.md` that the member can view. */
async function seed_old_file(f: Fixture, options: { workspaceView?: boolean } = {}) {
	const oldId = await test_create_saved_text_file(f.t, {
		membershipId: f.db.membershipId,
		path: "/v/old.md",
		textContent: "Old text",
	});
	await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: oldId, ...options });
	await share(f, oldId, "read");
	return { oldId, parentId: (await get_node(f, oldId)).parentId as Id<"files_nodes"> };
}

/** The empty owner-only folder `/v/old-private`, made and restricted through the app doors. */
async function make_folder(f: Fixture, name = "old-private") {
	await reset_rate_limits(f.t, [f.db.userId]);
	const created = await f.asOwner.mutation(api.files_nodes.create_folder_node, {
		membershipId: f.db.membershipId,
		parentId: "root",
		path: `/v/${name}`,
	});
	if (created._nay) throw new Error(created._nay.message);
	await reset_rate_limits(f.t, [f.db.userId]);
	const restricted = await f.asOwner.mutation(api.files_sharing.restrict_node, {
		membershipId: f.db.membershipId,
		nodeId: created._yay.nodeId,
	});
	expect(restricted._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	return created._yay.nodeId;
}

function check(f: Fixture, args: { fileId: Id<"files_nodes">; newFolderId?: Id<"files_nodes"> }) {
	return f.t.query(internal.files_restricted_retire.check_restricted_file_retire, args);
}

/** An open plugin choice of the owner on one item. */
async function insert_choice(f: Fixture, rootNodeId: Id<"files_nodes">) {
	const installationId = await insert_installation(f);
	await f.t.run(async (ctx) => {
		const pairId = await ctx.db.insert("plugins_file_pairs", {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			installationId,
			userId: f.db.userId,
			membershipId: f.db.membershipId,
			membershipLifetime: 0,
			createdAt: Date.now(),
		});
		await ctx.db.insert("plugins_file_consents", {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			pairId,
			rootNodeId,
			requestedLevel: "read",
			appliedLevel: null,
			areaEligible: false,
			open: true,
			revision: 1,
			state: "pending",
			endedReason: null,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		});
	});
}

describe("check_restricted_files", () => {
	/** Page `check_restricted_files` to the end. `onPage` runs after each page. */
	async function walk(f: Fixture, onPage?: (page: number) => Promise<void>) {
		const differences: string[] = [];
		const busyWorkspaceIds: string[] = [];
		let cursor: string | null = null;
		let page = 0;
		do {
			const result: { differences: string[]; busyWorkspaceIds: string[]; cursor: string | null } = await f.t.query(
				internal.files_restricted_retire.check_restricted_files,
				{ cursor },
			);
			differences.push(...result.differences);
			busyWorkspaceIds.push(...result.busyWorkspaceIds);
			cursor = result.cursor;
			await onPage?.(page++);
		} while (cursor !== null);
		return { differences, busyWorkspaceIds };
	}

	test("lists every restricted file: live, in Trash, tagged, staged and with either stale sign", async () => {
		const f = await fixture();
		// Neither a restricted folder nor a file with added people counts.
		const sharedId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/shared.md" });
		await share(f, sharedId, "read");
		const { oldId } = await seed_old_file(f);
		await make_folder(f);
		const goneId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/gone.md" });
		await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: goneId });
		await reset_rate_limits(f.t, [f.db.userId]);
		expect(
			(await f.asOwner.mutation(api.files_nodes.archive_nodes, { membershipId: f.db.membershipId, nodeIds: [goneId] }))
				._nay,
		).toBeUndefined();
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);

		const { cohortId, flagOnlyId, pointerOnlyId, taggedId } = await f.t.run(async (ctx) => {
			const { _id, _creationTime, ...file } = (await ctx.db.get("files_nodes", sharedId))!;
			// More ordinary rows than one page before the stale ones.
			for (let i = 0; i < 250; i++) {
				await ctx.db.insert("files_nodes", { ...file, name: `s${i}.md`, path: `/v/s${i}.md`, treePath: `/v/s${i}.md` });
			}
			const insert = (name: string) =>
				ctx.db.insert("files_nodes", { ...file, name, path: `/v/${name}`, treePath: `/v/${name}` });
			// Flag on, pointer elsewhere. Then flag off, pointer itself.
			const flagOnlyId = await insert("flag-only.md");
			await ctx.db.patch("files_nodes", flagOnlyId, { isRestrictedScopeRoot: true });
			const pointerOnlyId = await insert("pointer-only.md");
			await ctx.db.patch("files_nodes", pointerOnlyId, { restrictedScopeNodeId: pointerOnlyId });

			// A Move that tags one restricted file and stages the old file after a full page of other places.
			const cohortId = await test_db_hold_move_slot(ctx, f.db);
			const taggedId = await insert("tagged.md");
			await ctx.db.patch("files_nodes", taggedId, {
				isRestrictedScopeRoot: true,
				restrictedScopeNodeId: taggedId,
				moveCohortId: cohortId,
			});
			const place = async (nodeId: Id<"files_nodes">) => {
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
				await ctx.db.insert("files_saved_places", {
					...header,
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					cohortId,
					nodeId,
					nodeCreationTime: _creationTime,
					contentId: null,
					view: "after",
				});
			};
			for (let i = 0; i < 120; i++) await place(sharedId);
			await place(oldId);
			return { cohortId, flagOnlyId, pointerOnlyId, taggedId };
		});

		const found = await walk(f);
		expect(found.differences).toEqual([
			expect.stringContaining(`restricted file ${oldId} (live)`),
			expect.stringContaining(`restricted file ${goneId} (in Trash)`),
			expect.stringContaining(`restricted file ${flagOnlyId} (live)`),
			expect.stringContaining(`restricted file ${pointerOnlyId} (live)`),
			expect.stringContaining(`restricted file ${taggedId} (live, Move ${cohortId})`),
			expect.stringContaining(`restricted file ${oldId} staged in Move ${cohortId}`),
		]);
		expect(found.busyWorkspaceIds).toEqual([f.db.workspaceId]);
	});

	test("lists a busy workspace with no file left, and a job that starts during the walk", async () => {
		const f = await fixture();
		const other = await f.t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "other-org" }));
		await f.t.run(async (ctx) => {
			await test_db_hold_move_slot(ctx, other);
		});
		expect(
			await f.t.run((ctx) =>
				ctx.db
					.query("files_nodes")
					.withIndex("by_organization_workspace_parent_name", (q) =>
						q.eq("organizationId", other.organizationId).eq("workspaceId", other.workspaceId),
					)
					.first(),
			),
		).toBeNull();

		// The fixture's own workspace gets a Move after the first page.
		const found = await walk(f, async (page) => {
			if (page === 0) await f.t.run(async (ctx) => void (await test_db_hold_move_slot(ctx, f.db)));
		});
		expect(found.differences).toEqual([]);
		expect(new Set(found.busyWorkspaceIds)).toEqual(new Set([other.workspaceId, f.db.workspaceId]));
	});
});

describe("check_restricted_file_retire", () => {
	type Case = {
		name: string;
		setup: (f: Fixture, ids: { oldId: Id<"files_nodes">; parentId: Id<"files_nodes"> }) => Promise<void>;
		differences?: string[];
		losses?: string[];
		workspaceView?: boolean;
	};

	// Checks of the restricted file alone, before anything is made.
	const fileCases: Case[] = [
		{ name: "a quiet file", setup: async () => {} },
		{
			name: "a file in Trash",
			setup: async (f, { oldId }) => {
				await reset_rate_limits(f.t, [f.db.userId]);
				const archived = await f.asOwner.mutation(api.files_nodes.archive_nodes, {
					membershipId: f.db.membershipId,
					nodeIds: [oldId],
				});
				expect(archived._nay).toBeUndefined();
				await f.t.finishAllScheduledFunctions(vi.runAllTimers);
			},
			differences: ["file is in Trash"],
		},
		{
			name: "a flag without the pointer",
			setup: async (f, { oldId }) =>
				void (await f.t.run((ctx) => ctx.db.patch("files_nodes", oldId, { restrictedScopeNodeId: null }))),
			differences: ["stale restriction: flag true, pointer null"],
		},
		{
			name: "a pointer without the flag",
			setup: async (f, { oldId }) =>
				void (await f.t.run((ctx) => ctx.db.patch("files_nodes", oldId, { isRestrictedScopeRoot: false }))),
			differences: [`stale restriction: flag false, pointer`],
		},
		{
			name: "a public link",
			setup: async (f, { oldId }) => void (await insert_link(f, oldId)),
			losses: ["public_link"],
		},
		{
			name: "a file shown on a public page",
			setup: async (f, { oldId }) =>
				void (await f.t.run((ctx) => ctx.db.patch("files_nodes", oldId, { isPublic: true }))),
			losses: ["public_embed"],
		},
		{ name: "workspace View", setup: async () => {}, workspaceView: true, losses: ["workspace_view"] },
		{
			name: "a manager",
			setup: async (f, { oldId }) => await share(f, oldId, "manage"),
			losses: ["manager"],
		},
	];

	test.each(fileCases)("file: $name", async ({ setup, differences = [], losses = [], workspaceView }) => {
		const f = await fixture();
		const ids = await seed_old_file(f, { workspaceView });
		await setup(f, ids);

		const result = await check(f, { fileId: ids.oldId });
		expect(result.differences).toEqual(differences.map((text) => expect.stringContaining(text)));
		expect(result.losses.map((loss) => loss.kind)).toEqual(losses);
		expect(result.people).toContain(`user:${f.memberId}:content.read`);
	});

	// Checks of the new folder before the Move.
	const folderCases: Array<{
		name: string;
		setup: (f: Fixture, folderId: Id<"files_nodes">) => Promise<void>;
		differences: string[];
	}> = [
		{ name: "a right folder", setup: async () => {}, differences: [] },
		{
			name: "a person on the folder",
			setup: async (f, folderId) => await share(f, folderId, "read"),
			differences: ["new folder has people"],
		},
		{
			name: "a plugin choice on the folder",
			setup: async (f, folderId) => await insert_choice(f, folderId),
			differences: ["new folder has a plugin choice"],
		},
		{
			name: "a file in the folder",
			setup: async (f) =>
				void (await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/old-private/x.md" })),
			differences: ["new folder is not empty"],
		},
	];

	test.each(folderCases)("folder: $name", async ({ setup, differences }) => {
		const f = await fixture();
		const { oldId } = await seed_old_file(f);
		const folderId = await make_folder(f);
		await setup(f, folderId);

		expect((await check(f, { fileId: oldId, newFolderId: folderId })).differences).toEqual(
			differences.map((text) => expect.stringContaining(text)),
		);
	});

	test("folder: a folder with a wrong name or not restricted", async () => {
		const f = await fixture();
		const { oldId } = await seed_old_file(f);
		const folderId = await make_folder(f, "other");
		expect((await check(f, { fileId: oldId, newFolderId: folderId })).differences).toEqual([
			"new folder is named other, not old-private",
		]);
		await reset_rate_limits(f.t, [f.db.userId]);
		await f.asOwner.mutation(api.files_sharing.unrestrict_node, { membershipId: f.db.membershipId, nodeId: folderId });
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
		expect((await check(f, { fileId: oldId, newFolderId: folderId })).differences).toContain(
			"new folder is not a live restricted folder in the same workspace",
		);
	});

	test("costs the same with 300 sibling files as with none", async () => {
		const f = await fixture();
		const { oldId } = await seed_old_file(f);
		const folderId = await make_folder(f);

		const costs: Array<ReturnType<typeof transaction_cost>> = [];
		test_spy_handler(check_restricted_file_retire, async (handler, ctx, args) => {
			const before = await ctx.meta.getTransactionMetrics();
			const result = await handler(ctx, args);
			costs.push(transaction_cost(before, await ctx.meta.getTransactionMetrics()));
			return result;
		});

		expect((await check(f, { fileId: oldId, newFolderId: folderId })).differences).toEqual([]);
		await f.t.run(async (ctx) => {
			// Siblings of the file and of the new folder.
			const { _id, _creationTime, ...file } = (await ctx.db.get("files_nodes", oldId))!;
			for (let i = 0; i < 300; i++) {
				await ctx.db.insert("files_nodes", {
					...file,
					isRestrictedScopeRoot: false,
					restrictedScopeNodeId: null,
					name: `s${i}.md`,
					path: `/v/s${i}.md`,
					treePath: `/v/s${i}.md`,
				});
			}
		});
		expect((await check(f, { fileId: oldId, newFolderId: folderId })).differences).toEqual([]);

		const [small, big] = costs;
		expect(big!.documentsRead).toBe(small!.documentsRead);
		expect(big!.databaseQueries).toBe(small!.databaseQueries);
	});
});

describe("retire in place", () => {
	/** The runbook through the app doors: the owner-only folder, the Move, then `unrestrict_node`. */
	async function retire(f: Fixture, oldId: Id<"files_nodes">) {
		const folderId = await make_folder(f);
		expect((await check(f, { fileId: oldId, newFolderId: folderId })).differences).toEqual([]);

		await reset_rate_limits(f.t, [f.db.userId]);
		const moved = await test_move_nodes(f.t, f.asOwner, {
			membershipId: f.db.membershipId,
			itemIds: [oldId],
			targetParentId: folderId,
		});
		expect(moved._nay).toBeUndefined();
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);

		// Between the two doors the file is still its own restricted root, now inside the folder. So
		// its people keep it, and nobody else gains it.
		const between = await check(f, { fileId: oldId, newFolderId: folderId });
		expect([between.retired, between.differences]).toEqual([false, []]);
		expect(await can_read(f, f.memberId, oldId)).toBe(true);
		expect(await can_read(f, f.memberId, folderId)).toBe(false);

		await reset_rate_limits(f.t, [f.db.userId]);
		const unrestricted = await f.asOwner.mutation(api.files_sharing.unrestrict_node, {
			membershipId: f.db.membershipId,
			nodeId: oldId,
		});
		expect(unrestricted._nay).toBeUndefined();
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
		return folderId;
	}

	test("keeps the file's id, content and people, and opens it to nobody else", async () => {
		const f = await fixture();
		const { oldId } = await seed_old_file(f);
		const before = await get_node(f, oldId);
		const people = (await check(f, { fileId: oldId })).people;

		const folderId = await retire(f, oldId);

		const after = await get_node(f, oldId);
		expect({
			parent: after.parentId,
			flag: after.isRestrictedScopeRoot,
			pointer: after.restrictedScopeNodeId,
			extended: after.extendedScopeNodeId,
			parentExtended: after.parentExtendedScopeNodeId,
			content: after.yjsLastSequenceId,
		}).toEqual({
			parent: folderId,
			flag: false,
			pointer: folderId,
			extended: oldId,
			parentExtended: null,
			content: before.yjsLastSequenceId,
		});
		const result = await check(f, { fileId: oldId, newFolderId: folderId });
		expect([result.retired, result.differences, result.people]).toEqual([true, [], people]);
		expect(await can_read(f, f.memberId, oldId)).toBe(true);
		expect(await can_read(f, f.memberId, folderId)).toBe(false);
	});

	test("ends workspace View and lowers a manager to Can edit, as listed before", async () => {
		const f = await fixture();
		const { oldId } = await seed_old_file(f, { workspaceView: true });
		await share(f, oldId, "manage");
		expect((await check(f, { fileId: oldId })).losses.map((loss) => loss.kind)).toEqual(["workspace_view", "manager"]);

		const folderId = await retire(f, oldId);

		const result = await check(f, { fileId: oldId, newFolderId: folderId });
		expect([result.differences, result.losses]).toEqual([[], []]);
		expect(result.people.some((key) => key.startsWith("workspace:"))).toBe(false);
		expect(result.people).not.toContain(`user:${f.memberId}:content.permissions.manage`);
		expect(result.people).toContain(`user:${f.memberId}:content.write`);
	});

	test("finds a wrong result after the doors", async () => {
		const f = await fixture();
		const { oldId } = await seed_old_file(f);
		const folderId = await retire(f, oldId);

		await f.t.run((ctx) => ctx.db.patch("files_nodes", oldId, { extendedScopeNodeId: null }));
		await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/old-private/x.md" });
		expect((await check(f, { fileId: oldId, newFolderId: folderId })).differences).toEqual([
			"new folder holds something other than the file",
			"file's people do not reach it: its added-people pointers are wrong",
		]);
		expect((await check(f, { fileId: oldId })).differences).toEqual([
			"file is not restricted: pass newFolderId to check the result",
		]);
	});
});

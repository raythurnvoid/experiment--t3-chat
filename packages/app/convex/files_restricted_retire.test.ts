// Temporary (sharing release 3). Remove this file with `files_restricted_retire.ts` in the release 3 cleanup.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { FunctionArgs } from "convex/server";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { access_control_db_can_act_on_file_node } from "./access_control.ts";
import { check_restricted_file_retire } from "./files_restricted_retire.ts";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import { plugins_file_grants_db_ensure_pair } from "../server/plugins-file-grants.ts";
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

/** The owner adds a person or an account to an item with one level. */
async function share(
	f: Fixture,
	nodeId: Id<"files_nodes">,
	level: "read" | "write" | "manage",
	principal:
		| { kind: "user"; userId: Id<"users"> }
		| { kind: "service_account"; serviceAccountId: Id<"access_control_service_accounts"> }
		| { kind: "role"; role: "member" } = {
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
async function make_folder(f: Fixture, name = "old-private", parentPath = "/v") {
	await reset_rate_limits(f.t, [f.db.userId]);
	const created = await f.asOwner.mutation(api.files_nodes.create_folder_node, {
		membershipId: f.db.membershipId,
		parentId: "root",
		path: `${parentPath}/${name}`,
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

function check(f: Fixture, args: FunctionArgs<typeof internal.files_restricted_retire.check_restricted_file_retire>) {
	return f.t.query(internal.files_restricted_retire.check_restricted_file_retire, args);
}

function count_nodes(f: Fixture) {
	return f.t.run(async (ctx) => (await ctx.db.query("files_nodes").collect()).length);
}

type PrepareArgs = Omit<
	FunctionArgs<typeof internal.files_restricted_retire.retire_restricted_file_prepare>,
	"membershipId"
>;

/** Runbook step 2 as the owner: the guarded owner-only folder. */
async function prepare_folder(f: Fixture, args: PrepareArgs) {
	await reset_rate_limits(f.t, [f.db.userId]);
	const result = await f.t.mutation(internal.files_restricted_retire.retire_restricted_file_prepare, {
		membershipId: f.db.membershipId,
		...args,
	});
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	return result;
}

/** An active service account of the workspace. */
function insert_account(f: Fixture) {
	return f.t.run((ctx) =>
		ctx.db.insert("access_control_service_accounts", {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			name: "Robot",
			createdBy: f.db.userId,
			createdAt: Date.now(),
			updatedAt: Date.now(),
			revokedAt: null,
		}),
	);
}

/** An open plugin choice of the owner on one item. */
async function insert_choice(f: Fixture, rootNodeId: Id<"files_nodes">) {
	const installationId = await insert_installation(f);
	await f.t.run(async (ctx) => {
		// A real pair, so the background grant job keeps the choice open.
		const membership = (await ctx.db.get("organizations_workspaces_users", f.db.membershipId))!;
		const installation = (await ctx.db.get("plugins_workspace_installations", installationId))!;
		const membershipLifetime = await organizations_membership_lifetimes_db_ensure(ctx, membership);
		const pair = await plugins_file_grants_db_ensure_pair(ctx, { installation, membership, membershipLifetime });
		await ctx.db.insert("plugins_file_consents", {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			pairId: pair._id,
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
		{
			name: "a Read-only file",
			setup: async (f, { oldId }) =>
				void (await f.t.run((ctx) => ctx.db.patch("files_nodes", oldId, { readOnly: true }))),
			differences: ["file is Read-only"],
		},
		{
			name: "a Read-only folder",
			setup: async (f, { parentId }) =>
				void (await f.t.run((ctx) => ctx.db.patch("files_nodes", parentId, { readOnly: true }))),
			differences: ["the file's folder is Read-only"],
		},
		{ name: "workspace View", setup: async () => {}, workspaceView: true, losses: ["workspace_view"] },
		{
			name: "workspace View and a plugin choice on the file",
			setup: async (f, { oldId }) => await insert_choice(f, oldId),
			workspaceView: true,
			losses: ["workspace_view", "plugin_choice"],
		},
		{
			name: "a manager",
			setup: async (f, { oldId }) => await share(f, oldId, "manage"),
			losses: ["manager"],
		},
		{
			name: "a revoked service account with Can manage",
			setup: async (f, { oldId }) => {
				const accountId = await insert_account(f);
				await share(f, oldId, "manage", { kind: "service_account", serviceAccountId: accountId });
				await f.t.run((ctx) => ctx.db.patch("access_control_service_accounts", accountId, { revokedAt: Date.now() }));
			},
		},
		{
			name: "a workspace that is being deleted",
			setup: async (f) =>
				void (await f.t.run((ctx) =>
					ctx.db.patch("organizations_workspaces", f.db.workspaceId, { pluginDataPurgeStartedAt: Date.now() }),
				)),
			differences: ["workspace is busy with its deletion"],
		},
	];

	test.each(fileCases)("file: $name", async ({ setup, differences = [], losses = [], workspaceView }) => {
		const f = await fixture();
		const ids = await seed_old_file(f, { workspaceView });
		await setup(f, ids);

		const result = await check(f, { fileId: ids.oldId, originalParentId: ids.parentId, stage: "before_move" });
		expect(result.differences).toEqual(differences.map((text) => expect.stringContaining(text)));
		// Every file loses the right of its editors to Move it out.
		expect(result.losses.map((loss) => loss.kind)).toEqual([...losses, "move_out"]);
		expect(result.approval.people).toContain(`user:${f.memberId}:content.read`);
	});

	test("file: a revoked account is marked in the people list", async () => {
		const f = await fixture();
		const { oldId, parentId } = await seed_old_file(f);
		const accountId = await insert_account(f);
		await share(f, oldId, "manage", { kind: "service_account", serviceAccountId: accountId });
		await f.t.run((ctx) => ctx.db.patch("access_control_service_accounts", accountId, { revokedAt: Date.now() }));

		const { people } = (await check(f, { fileId: oldId, originalParentId: parentId, stage: "before_move" })).approval;
		expect(people).toContain(`service_account:${accountId}:content.permissions.manage:revoked`);
	});

	test("file: a name that gives a folder name or path over the limits", async () => {
		const f = await fixture();
		const oldId = await test_create_saved_text_file(f.t, {
			membershipId: f.db.membershipId,
			path: `/v/${"a".repeat(248)}.md`,
		});
		await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: oldId });
		const { parentId } = await get_node(f, oldId);

		expect((await check(f, { fileId: oldId, originalParentId: parentId, stage: "before_move" })).differences).toEqual([
			expect.stringContaining("Names can have at most 255 characters."),
		]);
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
		const { oldId, parentId } = await seed_old_file(f);
		const folderId = await make_folder(f);
		await setup(f, folderId);

		expect(
			(await check(f, { fileId: oldId, newFolderId: folderId, originalParentId: parentId, stage: "before_move" }))
				.differences,
		).toEqual(differences.map((text) => expect.stringContaining(text)));
	});

	test("folder: a wrong name, another place, or not restricted", async () => {
		const f = await fixture();
		const { oldId, parentId } = await seed_old_file(f);
		const folderId = await make_folder(f, "other");
		const args = { fileId: oldId, newFolderId: folderId, originalParentId: parentId, stage: "before_move" as const };
		expect((await check(f, args)).differences).toEqual(["new folder is named other, not old-private"]);

		await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/w/keep.md" });
		const elsewhereId = await make_folder(f, "old-private", "/w");
		expect((await check(f, { ...args, newFolderId: elsewhereId })).differences).toEqual([
			"new folder is not in the file's original folder",
		]);

		await reset_rate_limits(f.t, [f.db.userId]);
		await f.asOwner.mutation(api.files_sharing.unrestrict_node, { membershipId: f.db.membershipId, nodeId: folderId });
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
		expect((await check(f, args)).differences).toContain(
			"new folder is not a live restricted folder in the same workspace",
		);
	});

	test("the after-Move check fails before the Move", async () => {
		const f = await fixture();
		const { oldId, parentId } = await seed_old_file(f);
		const folderId = await make_folder(f);

		expect(
			(await check(f, { fileId: oldId, newFolderId: folderId, originalParentId: parentId, stage: "after_move" }))
				.differences,
		).toEqual(["file is not in the new folder", "new folder holds something other than the file"]);
	});

	test("costs the same with 300 sibling files as with none", async () => {
		const f = await fixture();
		const { oldId, parentId } = await seed_old_file(f);
		const folderId = await make_folder(f);
		const args = { fileId: oldId, newFolderId: folderId, originalParentId: parentId, stage: "before_move" as const };

		const costs: Array<ReturnType<typeof transaction_cost>> = [];
		test_spy_handler(check_restricted_file_retire, async (handler, ctx, args) => {
			const before = await ctx.meta.getTransactionMetrics();
			const result = await handler(ctx, args);
			costs.push(transaction_cost(before, await ctx.meta.getTransactionMetrics()));
			return result;
		});

		expect((await check(f, args)).differences).toEqual([]);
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
		expect((await check(f, args)).differences).toEqual([]);

		const [small, big] = costs;
		expect(big!.documentsRead).toBe(small!.documentsRead);
		expect(big!.databaseQueries).toBe(small!.databaseQueries);
	});
});

describe("retire_restricted_file_prepare", () => {
	// Each case changes something after the approval. The step must refuse and make no folder.
	const refusals: Array<{
		name: string;
		change: (f: Fixture, args: PrepareArgs, parentId: Id<"files_nodes">) => Promise<PrepareArgs>;
		message: string;
	}> = [
		{
			name: "a person was added",
			change: async (f, args) => {
				await share(f, args.fileId, "write");
				return args;
			},
			message: "people differ from the approval",
		},
		{
			name: "a public link was made",
			change: async (f, args) => {
				await insert_link(f, args.fileId);
				return args;
			},
			message: "file has a public link that was not approved",
		},
		{
			name: "an approved link was removed",
			change: async (f, args) => {
				await insert_link(f, args.fileId);
				const linkId = await f.t.run(async (ctx) => {
					const link = await ctx.db
						.query("files_share_links")
						.withIndex("by_organization_workspace_node", (q) =>
							q.eq("organizationId", f.db.organizationId).eq("workspaceId", f.db.workspaceId).eq("nodeId", args.fileId),
						)
						.unique();
					await ctx.db.delete("files_share_links", link!._id);
					return link!._id;
				});
				return { ...args, approval: { ...args.approval, links: [linkId] } };
			},
			message: "an approved public link is gone",
		},
		{
			name: "the approval is for another file",
			change: async (_f, args, parentId) => ({ ...args, approval: { ...args.approval, fileId: parentId } }),
			message: "the approval is for another file",
		},
		{
			name: "the name is not the file's",
			change: async (_f, args) => ({ ...args, folderName: "other" }),
			message: "the folder name must be old-private",
		},
		{
			name: "the name is taken",
			change: async (f, args) => {
				await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/old-private/x.md" });
				return args;
			},
			message: "old-private is taken",
		},
	];

	test.each(refusals)("refuses when $name", async ({ change, message }) => {
		const f = await fixture();
		const { oldId, parentId } = await seed_old_file(f);
		const { approval } = await check(f, { fileId: oldId, originalParentId: parentId, stage: "before_move" });
		const args = await change(
			f,
			{ fileId: oldId, originalParentId: parentId, folderName: "old-private", approval },
			parentId,
		);
		const before = await count_nodes(f);

		expect((await prepare_folder(f, args))._nay?.message).toContain(message);
		expect(await count_nodes(f)).toBe(before);
	});

	test("refuses a taken-name suffix that makes the moved path too long", async () => {
		const f = await fixture();
		// 1,009 characters. With `f-private` the moved path is exactly 1,024, the limit. With `-2` it is 1,026.
		const dir = `/${"a".repeat(250)}/${"b".repeat(250)}/${"c".repeat(250)}/${"d".repeat(255)}`;
		const oldId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: `${dir}/f.md` });
		await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: oldId });
		await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: `${dir}/f-private/x.md` });
		const { parentId } = await get_node(f, oldId);
		const { approval, differences } = await check(f, {
			fileId: oldId,
			originalParentId: parentId,
			stage: "before_move",
		});
		expect(differences).toEqual([]);
		const before = await count_nodes(f);

		const prepared = await prepare_folder(f, {
			fileId: oldId,
			originalParentId: parentId,
			folderName: "f-private-2",
			approval,
		});
		expect(prepared._nay?.message).toContain("1,024");
		expect(await count_nodes(f)).toBe(before);
	});
});

describe("retire steps: who may run them", () => {
	// Both steps act only as the organization owner's active membership in the file's workspace.
	const memberships: Array<{
		name: string;
		membership: (f: Fixture) => Promise<Id<"organizations_workspaces_users">>;
	}> = [
		{
			name: "an inactive owner membership",
			membership: async (f) => {
				await f.t.run((ctx) => ctx.db.patch("organizations_workspaces_users", f.db.membershipId, { active: false }));
				return f.db.membershipId;
			},
		},
		{ name: "an admin who is not the owner", membership: async (f) => f.memberMembershipId },
		{
			name: "the owner's membership of another workspace",
			membership: (f) =>
				f.t.run(async (ctx) => {
					const { _id, _creationTime, ...workspace } = (await ctx.db.get(
						"organizations_workspaces",
						f.db.workspaceId,
					))!;
					const otherId = await ctx.db.insert("organizations_workspaces", { ...workspace, name: "other" });
					const {
						_id: _membershipId,
						_creationTime: _time,
						...membership
					} = (await ctx.db.get("organizations_workspaces_users", f.db.membershipId))!;
					return await ctx.db.insert("organizations_workspaces_users", { ...membership, workspaceId: otherId });
				}),
		},
	];

	test.each(memberships)("both steps refuse $name and make nothing", async ({ membership }) => {
		// An admin who would pass the app's own checks. The file sits at the top, where a membership of
		// another workspace would make the folder in that workspace.
		const f = await fixture({ memberRole: "admin" });
		const oldId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/old.md" });
		await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: oldId });
		const { approval } = await check(f, { fileId: oldId, originalParentId: "root", stage: "before_move" });
		const membershipId = await membership(f);
		const before = await count_nodes(f);

		await reset_rate_limits(f.t, [f.db.userId, f.memberId]);
		const prepared = await f.t.mutation(internal.files_restricted_retire.retire_restricted_file_prepare, {
			membershipId,
			fileId: oldId,
			originalParentId: "root",
			folderName: "old-private",
			approval,
		});
		const finished = await f.t.mutation(internal.files_restricted_retire.retire_restricted_file_finish, {
			membershipId,
			fileId: oldId,
			folderId: f.nodeId,
			originalParentId: "root",
			approval,
		});
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
		expect([prepared._nay?.message, finished._nay?.message]).toEqual(["Unauthorized", "Unauthorized"]);
		expect(await count_nodes(f)).toBe(before);
		expect((await get_node(f, oldId)).isRestrictedScopeRoot).toBe(true);
	});
});

describe("retire_restricted_file_finish", () => {
	/** Runbook steps 1 to 3: approval, guarded owner-only folder, Move through the app door. */
	async function prepare(f: Fixture, ids: { oldId: Id<"files_nodes">; parentId: Id<"files_nodes"> }) {
		const { oldId, parentId } = ids;
		const { approval } = await check(f, { fileId: oldId, originalParentId: parentId, stage: "before_move" });
		const prepared = await prepare_folder(f, {
			fileId: oldId,
			originalParentId: parentId,
			folderName: "old-private",
			approval,
		});
		if (prepared._nay) throw new Error(prepared._nay.message);
		const { folderId } = prepared._yay;
		expect(
			(
				await check(f, {
					fileId: oldId,
					newFolderId: folderId,
					originalParentId: parentId,
					stage: "before_move",
					approval,
				})
			).differences,
		).toEqual([]);

		await reset_rate_limits(f.t, [f.db.userId]);
		expect(
			(
				await test_move_nodes(f.t, f.asOwner, {
					membershipId: f.db.membershipId,
					itemIds: [oldId],
					targetParentId: folderId,
				})
			)._nay,
		).toBeUndefined();
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);

		// Between the Move and the finish the file is still its own restricted root, now inside the
		// folder. So its people keep it, and nobody else gains it.
		const between = await check(f, {
			fileId: oldId,
			newFolderId: folderId,
			originalParentId: parentId,
			stage: "after_move",
			approval,
		});
		expect([between.retired, between.differences]).toEqual([false, []]);
		return {
			folderId,
			approval,
			finishArgs: { fileId: oldId, folderId, originalParentId: parentId, approval },
			afterArgs: {
				fileId: oldId,
				newFolderId: folderId,
				originalParentId: parentId,
				approval,
				stage: "after_retire" as const,
			},
		};
	}

	async function finish(f: Fixture, args: Awaited<ReturnType<typeof prepare>>["finishArgs"]) {
		await reset_rate_limits(f.t, [f.db.userId]);
		const result = await f.t.mutation(internal.files_restricted_retire.retire_restricted_file_finish, {
			membershipId: f.db.membershipId,
			...args,
		});
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
		return result;
	}

	test("keeps the file's id, content and people, and opens it to nobody else", async () => {
		const f = await fixture();
		const ids = await seed_old_file(f);
		await share(f, ids.oldId, "read", { kind: "role", role: "member" });
		const before = await get_node(f, ids.oldId);

		const { folderId, approval, finishArgs, afterArgs } = await prepare(f, ids);
		expect(approval.people).toContain("role:member:content.read");
		expect(await can_read(f, f.memberId, ids.oldId)).toBe(true);
		expect(await can_read(f, f.memberId, folderId)).toBe(false);
		expect((await finish(f, finishArgs))._nay).toBeUndefined();

		const after = await get_node(f, ids.oldId);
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
			extended: ids.oldId,
			parentExtended: null,
			content: before.yjsLastSequenceId,
		});
		const result = await check(f, afterArgs);
		expect([result.retired, result.differences, result.approval.people]).toEqual([true, [], approval.people]);
		expect(await can_read(f, f.memberId, ids.oldId)).toBe(true);
		expect(await can_read(f, f.memberId, folderId)).toBe(false);
	});

	test("ends workspace View, lowers managers to Can edit and drops a revoked manager account, as approved", async () => {
		const f = await fixture();
		const ids = await seed_old_file(f, { workspaceView: true });
		await share(f, ids.oldId, "manage");
		const [revokedManagerId, revokedViewerId, activeManagerId] = [
			await insert_account(f),
			await insert_account(f),
			await insert_account(f),
		];
		await share(f, ids.oldId, "manage", { kind: "service_account", serviceAccountId: revokedManagerId });
		await share(f, ids.oldId, "read", { kind: "service_account", serviceAccountId: revokedViewerId });
		await share(f, ids.oldId, "manage", { kind: "service_account", serviceAccountId: activeManagerId });
		await f.t.run(async (ctx) => {
			for (const accountId of [revokedManagerId, revokedViewerId])
				await ctx.db.patch("access_control_service_accounts", accountId, { revokedAt: Date.now() });
		});

		const { finishArgs, afterArgs } = await prepare(f, ids);
		expect((await finish(f, finishArgs))._nay).toBeUndefined();

		// A revoked account without Can manage keeps its rows, like it does in the app.
		const result = await check(f, afterArgs);
		expect([result.differences, result.losses]).toEqual([[], []]);
		const { people } = result.approval;
		expect(people).toContain(`user:${f.memberId}:content.write`);
		expect(people).toContain(`service_account:${activeManagerId}:content.write`);
		expect(people).toContain(`service_account:${revokedViewerId}:content.read:revoked`);
		expect(people.some((key) => key.startsWith("workspace:") || key.includes(revokedManagerId))).toBe(false);
	});

	test("lets only the owner Move the file out afterwards", async () => {
		const f = await fixture();
		const ids = await seed_old_file(f);
		await share(f, ids.oldId, "write");
		const { finishArgs } = await prepare(f, ids);
		expect((await finish(f, finishArgs))._nay).toBeUndefined();

		await reset_rate_limits(f.t, [f.memberId]);
		const moved = await test_move_nodes(f.t, f.asMember, {
			membershipId: f.memberMembershipId,
			itemIds: [ids.oldId],
			targetParentId: ids.parentId,
		});
		expect(moved._nay?.message).toBe("You need Can manage on the shared folder to move this out of it.");
		expect((await get_node(f, ids.oldId)).parentId).toBe(finishArgs.folderId);
	});

	test("finds a wrong result after the finish", async () => {
		const f = await fixture();
		const ids = await seed_old_file(f);
		const { finishArgs, afterArgs } = await prepare(f, ids);
		expect((await finish(f, finishArgs))._nay).toBeUndefined();

		await f.t.run((ctx) => ctx.db.patch("files_nodes", ids.oldId, { extendedScopeNodeId: null }));
		await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/old-private/x.md" });
		expect((await check(f, afterArgs)).differences).toEqual([
			"new folder holds something other than the file",
			"file's people do not reach it: its added-people pointers are wrong",
		]);
	});

	test("checks the added-people pointers of a file kept only by a plugin choice", async () => {
		const f = await fixture();
		const oldId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/old.md" });
		await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: oldId });
		await insert_choice(f, oldId);
		const { parentId } = await get_node(f, oldId);
		const { finishArgs, afterArgs } = await prepare(f, { oldId, parentId: parentId as Id<"files_nodes"> });
		expect((await finish(f, finishArgs))._nay).toBeUndefined();
		expect((await check(f, afterArgs)).differences).toEqual([]);

		await f.t.run((ctx) => ctx.db.patch("files_nodes", oldId, { extendedScopeNodeId: null }));
		expect((await check(f, afterArgs)).differences).toEqual([
			"file's people do not reach it: its added-people pointers are wrong",
		]);
	});

	// Each case changes something after the Move. The finish must refuse and change nothing.
	const refusals: Array<{
		name: string;
		change: (
			f: Fixture,
			ids: { oldId: Id<"files_nodes">; parentId: Id<"files_nodes">; folderId: Id<"files_nodes"> },
		) => Promise<void>;
		message: string;
	}> = [
		{
			name: "the file was moved back",
			change: async (f, { oldId, parentId }) => {
				await reset_rate_limits(f.t, [f.db.userId]);
				const moved = await test_move_nodes(f.t, f.asOwner, {
					membershipId: f.db.membershipId,
					itemIds: [oldId],
					targetParentId: parentId,
				});
				expect(moved._nay).toBeUndefined();
				await f.t.finishAllScheduledFunctions(vi.runAllTimers);
			},
			message: "file is not in the new folder",
		},
		{
			name: "the folder was moved",
			change: async (f, { folderId }) => {
				await reset_rate_limits(f.t, [f.db.userId]);
				const moved = await test_move_nodes(f.t, f.asOwner, {
					membershipId: f.db.membershipId,
					itemIds: [folderId],
					targetParentId: "root",
				});
				expect(moved._nay).toBeUndefined();
				await f.t.finishAllScheduledFunctions(vi.runAllTimers);
			},
			message: "new folder is not in the file's original folder",
		},
		{
			name: "a Move is running",
			change: async (f) => void (await f.t.run((ctx) => test_db_hold_move_slot(ctx, f.db))),
			message: "workspace is busy with a Move",
		},
		{
			name: "the workspace is being deleted",
			change: async (f) =>
				void (await f.t.run((ctx) =>
					ctx.db.patch("organizations_workspaces", f.db.workspaceId, { pluginDataPurgeStartedAt: Date.now() }),
				)),
			message: "workspace is busy with its deletion",
		},
		{
			name: "a person was added",
			change: async (f, { oldId }) => await share(f, oldId, "write"),
			message: "people differ from the approval",
		},
		{
			name: "a public link was made",
			change: async (f, { oldId }) => void (await insert_link(f, oldId)),
			message: "file has a public link that was not approved",
		},
		{
			name: "a plugin choice was made",
			change: async (f, { oldId }) => await insert_choice(f, oldId),
			message: "plugin choices on the file differ from the approval",
		},
		{
			name: "workspace View was added to the folder",
			change: async (f, { folderId }) =>
				void (await f.t.run((ctx) =>
					ctx.db.insert("access_control_permission_grants", {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						resourceKind: "file",
						resourceId: String(folderId),
						principalKind: "workspace",
						permission: "content.read",
						createdAt: Date.now(),
						updatedAt: Date.now(),
					}),
				)),
			message: "new folder has people",
		},
		{
			name: "a plugin choice was made on the folder",
			change: async (f, { folderId }) => await insert_choice(f, folderId),
			message: "new folder has a plugin choice",
		},
		{
			name: "a draft was made in the folder",
			change: async (f) => {
				const created = await f.t.mutation(internal.files_nodes.create_private_node_by_path, {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					userId: f.db.userId,
					path: "/v/old-private/draft.md",
					kind: "file",
				});
				expect(created._nay).toBeUndefined();
			},
			message: "new folder has a draft in it",
		},
		{
			name: "a Move into the folder was drafted",
			change: async (f, { folderId }) => {
				const moved = await f.t.mutation(internal.files_pending_updates.upsert_file_pending_move_in_db, {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					userId: f.db.userId,
					target: { kind: "saved", id: f.nodeId },
					destParent: { kind: "saved", id: folderId },
					destName: "doc.md",
				});
				expect(moved._nay).toBeUndefined();
			},
			message: "new folder has a draft in it",
		},
		{
			name: "workspace View was added",
			change: async (f, { oldId }) =>
				await f.t.run(async (ctx) => {
					await ctx.db.insert("access_control_permission_grants", {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						resourceKind: "file",
						resourceId: String(oldId),
						principalKind: "workspace",
						permission: "content.read",
						createdAt: Date.now(),
						updatedAt: Date.now(),
					});
				}),
			message: "people differ from the approval",
		},
	];

	test.each(refusals)("refuses when $name", async ({ change, message }) => {
		const f = await fixture();
		const ids = await seed_old_file(f);
		const { folderId, finishArgs } = await prepare(f, ids);
		await change(f, { ...ids, folderId });
		const before = await get_node(f, ids.oldId);

		const result = await finish(f, finishArgs);
		expect(result._nay?.message).toContain(message);
		const after = await get_node(f, ids.oldId);
		expect([after.isRestrictedScopeRoot, after.restrictedScopeNodeId, after.parentId]).toEqual([
			true,
			ids.oldId,
			before.parentId,
		]);
	});
});

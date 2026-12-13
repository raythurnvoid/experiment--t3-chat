// Temporary (sharing release 3). Remove this file with `files_restricted_retire.ts` in the release 3 cleanup.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { access_control_db_can_act_on_file_node } from "./access_control.ts";
import { check_restricted_file_retire } from "./files_restricted_retire.ts";
import { transaction_cost } from "./files_pending_overlay_limits.setup.test.ts";
import { mock_transfer_storage } from "./files_transfer.setup.test.ts";
import { propose_move_for_test } from "./files_nodes.setup.test.ts";
import { create_private_text_for_test } from "./files_pending_updates.setup.test.ts";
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
	test_finish_transfer_run,
	test_push_empty_yjs_update,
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

/** The copy, made by hand. The main flow test uses a real Copy. */
function make_copy(f: Fixture) {
	return test_create_saved_text_file(f.t, {
		membershipId: f.db.membershipId,
		path: "/v/old-private/old.md",
		textContent: "Old text",
	});
}

function check(
	f: Fixture,
	args: { oldFileId: Id<"files_nodes">; newFolderId?: Id<"files_nodes">; newFileId?: Id<"files_nodes"> },
) {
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

	// Checks of the old file alone, before anything is made.
	const oldFileCases: Case[] = [
		{ name: "a quiet old file", setup: async () => {} },
		{
			name: "a draft on the old file",
			setup: async (f, { oldId }) => {
				await propose_move_for_test(f.t, {
					...f.db,
					nodeId: oldId,
					destParent: { kind: "root" },
					destName: "moved.md",
				});
			},
			differences: ["old file has a draft of user"],
		},
		{
			name: "a saved file that a draft moves over the old file",
			setup: async (f, { parentId }) => {
				const otherId = await test_create_saved_text_file(f.t, {
					membershipId: f.db.membershipId,
					path: "/v/other.md",
				});
				await propose_move_for_test(f.t, {
					...f.db,
					nodeId: otherId,
					destParent: { kind: "saved", id: parentId },
					destName: "old.md",
					replace: true,
				});
			},
			differences: ["replaces the old file"],
		},
		{
			name: "a private draft file that moves over the old file",
			setup: async (f, { parentId }) => {
				const draft = await create_private_text_for_test(
					{ path: "/v/draft.md", staged: "Draft" },
					{ t: f.t, membershipId: f.db.membershipId },
				);
				const moved = await f.t.mutation(internal.files_pending_updates.upsert_file_pending_move_in_db, {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					userId: f.db.userId,
					target: draft.target,
					destParent: { kind: "saved", id: parentId },
					destName: "old.md",
					replace: true,
				});
				expect(moved._nay).toBeUndefined();
			},
			differences: ["replaces the old file"],
		},
		{
			name: "a draft that copies the old file",
			setup: async (f, { oldId }) => {
				const draft = await create_private_text_for_test(
					{ path: "/v/copied.md", staged: "Copy" },
					{ t: f.t, membershipId: f.db.membershipId },
				);
				await f.t.run((ctx) =>
					ctx.db.patch("files_pending_updates", draft.pendingUpdateId, {
						copiedFrom: { target: { kind: "saved", id: oldId }, path: "/v/old.md" },
					}),
				);
			},
			differences: ["copies the old file"],
		},
		{
			name: "edits that wait for the background save",
			setup: async (f, { oldId }) => {
				await test_push_empty_yjs_update(f.t, { ...f.db, nodeId: oldId });
			},
			differences: ["old file has edits that wait for the background save"],
		},
		{
			name: "a running Move",
			setup: async (f) => {
				await f.t.run(async (ctx) => void (await test_db_hold_move_slot(ctx, f.db)));
			},
			differences: ["workspace is busy with a Move"],
		},
		{
			name: "an old file held by a Move",
			setup: async (f, { oldId }) => {
				await f.t.run(async (ctx) => {
					const cohortId = await test_db_hold_move_slot(ctx, f.db);
					await ctx.db.patch("files_nodes", oldId, { moveCohortId: cohortId });
				});
			},
			differences: ["old file is held by Move", "workspace is busy with a Move"],
		},
		{
			name: "a member who left",
			setup: async (f) => {
				await f.t.run(async (ctx) => {
					const membership = (await ctx.db.get("organizations_workspaces_users", f.memberMembershipId))!;
					await ctx.db.patch("organizations_workspaces_users", membership._id, { active: false });
				});
			},
			differences: ["but that user is not an active member"],
		},
		{
			name: "a revoked service account",
			setup: async (f, { oldId }) => {
				await reset_rate_limits(f.t, [f.db.userId]);
				const created = await f.asOwner.mutation(api.access_control.create_service_account, {
					membershipId: f.db.membershipId,
					name: "Reader",
				});
				const serviceAccountId = created._yay!.serviceAccountId;
				await share(f, oldId, "read", { kind: "service_account", serviceAccountId });
				await f.t.run((ctx) => ctx.db.patch("access_control_service_accounts", serviceAccountId, { revokedAt: 1 }));
			},
			differences: ["but that service account is revoked or gone"],
		},
		{
			name: "comments",
			setup: async (f, { oldId }) => {
				await f.t.run((ctx) =>
					ctx.db.insert("channels", {
						kind: "file",
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						fileNodeId: oldId,
						createdBy: f.db.userId,
						createdAt: Date.now(),
					}),
				);
			},
			losses: ["comments"],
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
			name: "a plugin choice",
			setup: async (f, { oldId }) => await insert_choice(f, oldId),
			losses: ["plugin_choice"],
		},
		{ name: "workspace View", setup: async () => {}, workspaceView: true, losses: ["workspace_view"] },
		{
			name: "a manager",
			setup: async (f, { oldId }) => await share(f, oldId, "manage"),
			losses: ["manager"],
		},
	];

	test.each(oldFileCases)("old file: $name", async ({ setup, differences = [], losses = [], workspaceView }) => {
		const f = await fixture();
		const ids = await seed_old_file(f, { workspaceView });
		await setup(f, ids);

		const result = await check(f, { oldFileId: ids.oldId });
		expect(result.differences).toEqual(differences.map((text) => expect.stringContaining(text)));
		expect(result.losses.map((loss) => loss.kind)).toEqual(losses);
		expect(result.people).toContain(`user:${f.memberId}:content.read`);
	});

	test("old file: a draft that moves over an old file at the root", async () => {
		const f = await fixture();
		const oldId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/old.md" });
		await test_restrict_old_file(f.asOwner, { membershipId: f.db.membershipId, nodeId: oldId });
		const otherId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/other.md" });
		await propose_move_for_test(f.t, {
			...f.db,
			nodeId: otherId,
			destParent: { kind: "root" },
			destName: "old.md",
			replace: true,
		});

		expect((await check(f, { oldFileId: oldId })).differences).toEqual([
			expect.stringContaining("replaces the old file"),
		]);
	});

	// Checks of the new folder and the copy while the old file is still live.
	const madeCases: Array<{
		name: string;
		setup: (f: Fixture, ids: { folderId: Id<"files_nodes">; newId: Id<"files_nodes"> }) => Promise<void>;
		differences: string[];
	}> = [
		{ name: "a right folder and copy", setup: async () => {}, differences: [] },
		{
			name: "a person on the folder",
			setup: async (f, { folderId }) => await share(f, folderId, "read"),
			differences: ["new folder has people"],
		},
		{
			name: "a plugin choice on the folder",
			setup: async (f, { folderId }) => await insert_choice(f, folderId),
			differences: ["new folder has a plugin choice"],
		},
		{
			name: "another file in the folder",
			setup: async (f) =>
				void (await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/v/old-private/x.md" })),
			differences: ["new folder holds something other than the copy"],
		},
		{
			name: "a person on the copy before the old file is in Trash",
			setup: async (f, { newId }) => await share(f, newId, "read"),
			differences: ["new file has people before the old file is in Trash"],
		},
		{
			name: "a public link on the copy",
			setup: async (f, { newId }) => void (await insert_link(f, newId)),
			differences: ["new file has a public link"],
		},
		{
			name: "a plugin choice on the copy",
			setup: async (f, { newId }) => await insert_choice(f, newId),
			differences: ["new file has a plugin choice"],
		},
		{
			name: "a copy that is its own restricted root",
			setup: async (f, { newId }) =>
				void (await f.t.run((ctx) =>
					ctx.db.patch("files_nodes", newId, { isRestrictedScopeRoot: true, restrictedScopeNodeId: newId }),
				)),
			differences: ["new file does not take its access from its folder"],
		},
	];

	test.each(madeCases)("folder and copy: $name", async ({ setup, differences }) => {
		const f = await fixture();
		const { oldId } = await seed_old_file(f);
		const folderId = await make_folder(f);
		expect((await check(f, { oldFileId: oldId, newFolderId: folderId })).differences).toEqual([]);
		const newId = await make_copy(f);
		await setup(f, { folderId, newId });

		expect((await check(f, { oldFileId: oldId, newFileId: newId })).differences).toEqual(
			differences.map((text) => expect.stringContaining(text)),
		);
	});

	test("folder: a folder with a wrong name or not restricted", async () => {
		const f = await fixture();
		const { oldId } = await seed_old_file(f);
		const folderId = await make_folder(f, "other");
		expect((await check(f, { oldFileId: oldId, newFolderId: folderId })).differences).toEqual([
			"new folder is named other, not old-private",
		]);
		await reset_rate_limits(f.t, [f.db.userId]);
		await f.asOwner.mutation(api.files_sharing.unrestrict_node, { membershipId: f.db.membershipId, nodeId: folderId });
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
		expect((await check(f, { oldFileId: oldId, newFolderId: folderId })).differences).toContain(
			"new folder is not a live restricted folder in the same workspace",
		);
	});

	test("costs the same with 300 sibling files as with none", async () => {
		const f = await fixture();
		const { oldId } = await seed_old_file(f);
		await make_folder(f);
		const newId = await make_copy(f);

		const costs: Array<ReturnType<typeof transaction_cost>> = [];
		test_spy_handler(check_restricted_file_retire, async (handler, ctx, args) => {
			const before = await ctx.meta.getTransactionMetrics();
			const result = await handler(ctx, args);
			costs.push(transaction_cost(before, await ctx.meta.getTransactionMetrics()));
			return result;
		});

		expect((await check(f, { oldFileId: oldId, newFileId: newId })).differences).toEqual([]);
		await f.t.run(async (ctx) => {
			// Siblings of the old file and of the new folder, and siblings of the copy's folder name.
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
		expect((await check(f, { oldFileId: oldId, newFileId: newId })).differences).toEqual([]);

		const [small, big] = costs;
		expect(big!.documentsRead).toBe(small!.documentsRead);
		expect(big!.databaseQueries).toBe(small!.databaseQueries);
	});
});

describe("retire_restricted_file", () => {
	test("retires an old file through a real Copy and gives the copy its people after the move to Trash", async () => {
		// Copy writes the content through a work queue and R2. Use the Transfer test storage.
		mock_transfer_storage();
		const f = await fixture();
		const { oldId } = await seed_old_file(f);
		// A role grant and a service account grant move to the copy too.
		await share(f, oldId, "write", { kind: "role", role: "member" });
		await reset_rate_limits(f.t, [f.db.userId]);
		const account = await f.asOwner.mutation(api.access_control.create_service_account, {
			membershipId: f.db.membershipId,
			name: "Reader",
		});
		const serviceAccountId = account._yay!.serviceAccountId;
		await share(f, oldId, "read", { kind: "service_account", serviceAccountId });

		const before = await check(f, { oldFileId: oldId });
		expect(before.differences).toEqual([]);
		expect(before.people).toEqual(
			[
				`role:member:content.read`,
				`role:member:content.write`,
				`service_account:${serviceAccountId}:content.read`,
				`user:${f.memberId}:content.read`,
			].sort(),
		);

		// A real Copy into the new folder.
		const folderId = await make_folder(f);
		await reset_rate_limits(f.t, [f.db.userId]);
		const started = await f.asOwner.mutation(api.files_transfer.accept_input, {
			membershipId: f.db.membershipId,
			requestId: "retire-copy",
			kind: "copy",
			expectedSourceCount: 1,
			sourceIds: [oldId],
			targetParentId: folderId,
		});
		if (started._nay) throw new Error(started._nay.message);
		const runId = started._yay.runId;
		expect(await f.asOwner.mutation(api.files_transfer.seal, { membershipId: f.db.membershipId, runId })).toEqual({
			_yay: null,
		});
		// The file step runs on the mocked work queue, so run it and its callback here.
		await test_finish_transfer_run(f.asOwner, runId).catch(() => {});
		const worker = await f.t.run(async (ctx) =>
			ctx.db
				.query("files_transfer_items")
				.withIndex("by_run_state_order", (q) => q.eq("runId", runId).eq("state", "copying"))
				.unique(),
		);
		await f.t.action(internal.files_nodes_content.copy_transfer_file, {
			itemId: worker!._id,
			attempt: worker!.attempt,
		});
		await f.t.mutation(internal.files_transfer.handle_copy_complete, {
			workId: worker!.workId!,
			context: { itemId: worker!._id, attempt: worker!.attempt },
			result: { kind: "success", returnValue: null },
		});
		await test_finish_transfer_run(f.asOwner, runId);
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
		const newId = await f.t.run(
			async (ctx) =>
				(await ctx.db
					.query("files_nodes")
					.withIndex("by_organization_workspace_parent_name", (q) =>
						q
							.eq("organizationId", f.db.organizationId)
							.eq("workspaceId", f.db.workspaceId)
							.eq("moveCohortId", undefined)
							.eq("parentId", folderId),
					)
					.unique())!._id,
		);

		const made = await check(f, { oldFileId: oldId, newFileId: newId });
		expect(made.differences).toEqual([]);
		// Only the owner can open the copy while both files are live.
		expect(await can_read(f, f.memberId, newId)).toBe(false);

		const retired = await f.t.mutation(internal.files_restricted_retire.retire_restricted_file, {
			oldFileId: oldId,
			newFileId: newId,
			oldContentVersion: before.oldContentVersion!,
			newContentVersion: made.newContentVersion!,
			acceptLosses: [],
		});
		expect(retired.differences).toEqual([]);
		expect((await get_node(f, oldId)).archiveOperationId).not.toBeNull();

		// The copy now needs exactly the old file's people.
		const missing = await check(f, { oldFileId: oldId, newFileId: newId });
		expect(missing.oldFileArchived).toBe(true);
		expect(missing.differences).toEqual(before.people.map((key) => `new file is missing ${key}`));

		await share(f, newId, "read");
		await share(f, newId, "write", { kind: "role", role: "member" });
		await share(f, newId, "read", { kind: "service_account", serviceAccountId });
		expect((await check(f, { oldFileId: oldId, newFileId: newId })).differences).toEqual([]);
		expect(await can_read(f, f.memberId, newId)).toBe(true);
		expect(await can_read(f, f.memberId, folderId)).toBe(false);

		// A wrong person or a missing pointer shows.
		await share(f, newId, "write");
		expect((await check(f, { oldFileId: oldId, newFileId: newId })).differences).toEqual([
			`new file has extra user:${f.memberId}:content.write`,
		]);
		await share(f, newId, "read");
		await f.t.run((ctx) => ctx.db.patch("files_nodes", newId, { extendedScopeNodeId: null }));
		expect((await check(f, { oldFileId: oldId, newFileId: newId })).differences).toEqual([
			"new file's people do not reach it: its added-people pointer is not itself",
		]);

		// The purge checks the same things, then deletes the old file for good.
		const purge = () =>
			f.t.mutation(internal.files_restricted_retire.purge_retired_file, {
				oldFileId: oldId,
				newFileId: newId,
				oldContentVersion: before.oldContentVersion!,
			});
		expect((await purge()).differences).toEqual([
			"new file's people do not reach it: its added-people pointer is not itself",
		]);
		await f.t.run((ctx) => ctx.db.patch("files_nodes", newId, { extendedScopeNodeId: newId }));
		expect(await purge()).toEqual({ differences: [] });
		expect(await f.t.run((ctx) => ctx.db.get("files_nodes", oldId))).toBeNull();
		expect(await can_read(f, f.memberId, newId)).toBe(true);
	});

	test("refuses an edit made after the check, before the background save", async () => {
		const f = await fixture();
		const { oldId } = await seed_old_file(f);
		await make_folder(f);
		const newId = await make_copy(f);
		const made = await check(f, { oldFileId: oldId, newFileId: newId });
		expect(made.differences).toEqual([]);

		// An editor types. The background save would run 30 seconds later.
		await test_push_empty_yjs_update(f.t, { ...f.db, nodeId: oldId });
		const retired = await f.t.mutation(internal.files_restricted_retire.retire_restricted_file, {
			oldFileId: oldId,
			newFileId: newId,
			oldContentVersion: made.oldContentVersion!,
			newContentVersion: made.newContentVersion!,
			acceptLosses: [],
		});
		expect(retired).toEqual({
			differences: [
				"old file has edits that wait for the background save: wait and check again",
				"old file changed since the check before the Copy: start again",
			],
			runId: null,
		});
		expect((await get_node(f, oldId)).archiveOperationId).toBeNull();
	});

	test("refuses a loss the owner did not accept, and retires once it is accepted", async () => {
		const f = await fixture();
		const { oldId } = await seed_old_file(f);
		await insert_link(f, oldId);
		await make_folder(f);
		const newId = await make_copy(f);
		const made = await check(f, { oldFileId: oldId, newFileId: newId });
		const retire = (acceptLosses: Array<"public_link" | "comments">) =>
			f.t.mutation(internal.files_restricted_retire.retire_restricted_file, {
				oldFileId: oldId,
				newFileId: newId,
				oldContentVersion: made.oldContentVersion!,
				newContentVersion: made.newContentVersion!,
				acceptLosses,
			});

		expect(await retire(["comments"])).toEqual({
			differences: ["not accepted by the owner: old file has a public link: it stops working"],
			runId: null,
		});
		expect((await retire(["public_link"])).differences).toEqual([]);
		expect((await get_node(f, oldId)).archiveOperationId).not.toBeNull();

		// The member gets the copy. Then an editor that still has the old file open types in Trash: the
		// app takes that edit, so the purge must refuse.
		await share(f, newId, "read");
		const pushed = await f.asOwner.mutation(api.files_nodes.yjs_push_update, {
			membershipId: f.db.membershipId,
			nodeId: oldId,
			update: new Uint8Array([0, 0]).buffer,
			sessionId: "trash-edit",
			expectedYjsLastSequenceId: (await get_node(f, oldId)).yjsLastSequenceId!,
		});
		expect(pushed._nay).toBeUndefined();
		expect(
			await f.t.mutation(internal.files_restricted_retire.purge_retired_file, {
				oldFileId: oldId,
				newFileId: newId,
				oldContentVersion: made.oldContentVersion!,
			}),
		).toEqual({
			differences: [
				"old file has edits that wait for the background save: wait and check again",
				"old file changed in Trash: restore it and start again",
			],
		});
		expect(await f.t.run((ctx) => ctx.db.get("files_nodes", oldId))).not.toBeNull();
	});
});

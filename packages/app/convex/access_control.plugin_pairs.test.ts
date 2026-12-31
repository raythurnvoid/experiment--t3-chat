import { R2 } from "@convex-dev/r2";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { access_control_create_file_checker, access_control_db_ensure_role_assignment } from "./access_control.ts";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import {
	test_create_saved_text_file,
	test_mocks,
	test_mocks_fill_db_with,
	test_move_nodes,
	test_rename_node,
	test_spy_handler,
} from "./setup.test.ts";
import { rename_node } from "./files_nodes.ts";
import { advance as advance_cohort, resume, handoff, wake_waiters } from "./files_move_cohorts.ts";
import { advance_stage } from "./files_move_content.ts";
import { accept_input, seal, advance as advance_transfer, settle_cohort } from "./files_transfer.ts";
import { run_job as run_overlay_job } from "./files_pending_overlay.ts";
import { expect_under_convex_limits, transaction_cost } from "./files_pending_overlay_limits.setup.test.ts";
import { files_saved_placement_db_get_node } from "../server/files-saved-placement.ts";
import { public_api_file_archives_db_archive } from "./public_api_file_archives.ts";
import { files_archive_operation_id_new } from "../shared/files.ts";
import { crypto_sha256_hex } from "../server/crypto-utils.ts";
import { insert_plugin_run } from "./plugins.setup.test.ts";
import {
	create_space,
	fixture,
	insert_installation,
	mock_share_storage,
	reset_rate_limits,
	type Fixture,
} from "./files_share_links.setup.test.ts";

beforeEach(mock_share_storage);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function pair(
	f: Fixture,
	membershipId = f.db.membershipId,
	installationId?: Id<"plugins_workspace_installations">,
) {
	const installedId = installationId ?? (await insert_installation(f));
	return await f.t.run(async (ctx) => {
		const membership = (await ctx.db.get("organizations_workspaces_users", membershipId))!;
		return await ctx.db.insert("plugins_file_pairs", {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			installationId: installedId,
			userId: membership.userId,
			membershipId,
			membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, membership),
			createdAt: Date.now(),
		});
	});
}

async function consent(
	f: Fixture,
	pairId: Id<"plugins_file_pairs">,
	rootNodeId: Id<"files_nodes"> | null,
	appliedLevel: "read" | "write" | null,
) {
	return await f.t.run((ctx) =>
		ctx.db.insert("plugins_file_consents", {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			pairId,
			rootNodeId,
			requestedLevel: appliedLevel ?? "write",
			appliedLevel,
			open: true,
			revision: 1,
			state: appliedLevel === null ? "pending" : "applied",
			endedReason: null,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		}),
	);
}

async function levels(f: Fixture, pairId: Id<"plugins_file_pairs">, nodeId: Id<"files_nodes"> | null) {
	return await f.t.run(async (ctx) => {
		const checker = access_control_create_file_checker(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			subject: { kind: "plugin_pair", pairId },
		});
		const node = nodeId ? (await ctx.db.get("files_nodes", nodeId))! : null;
		return {
			read: await checker.can(node, "content.read"),
			write: await checker.can(node, "content.write"),
			manage: await checker.can(node, "content.permissions.manage"),
		};
	});
}

async function folder(f: Fixture, path: string) {
	const fileId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: `${path}/doc.md` });
	const node = await f.t.run((ctx) => ctx.db.get("files_nodes", fileId));
	return { folderId: node!.parentId as Id<"files_nodes">, fileId };
}

async function set_member_level(f: Fixture, spaceId: Id<"files_nodes">, level: "read" | "write" | null) {
	await reset_rate_limits(f.t, [f.db.userId]);
	expect(
		await f.asOwner.mutation(api.files_sharing.set_space_member, {
			membershipId: f.db.membershipId,
			nodeId: spaceId,
			userId: f.memberId,
			level,
		}),
	).toEqual({ _yay: null });
}

async function archive(f: Fixture, nodeId: Id<"files_nodes">) {
	await reset_rate_limits(f.t, [f.db.userId]);
	const result = await f.asOwner.mutation(api.files_nodes.archive_nodes, {
		membershipId: f.db.membershipId,
		nodeIds: [nodeId],
	});
	expect(result._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
}

const denied = { read: false, write: false, manage: false };
const read = { read: true, write: false, manage: false };
const write = { read: true, write: true, manage: false };

test("an owner's plugin has no owner or open-workspace bypass", async () => {
	const f = await fixture();
	const pairId = await pair(f);
	expect(await levels(f, pairId, f.nodeId), "the owner's plugin needs its own selection").toEqual(denied);
	expect(await levels(f, pairId, null), "a pair has no workspace-root grant").toEqual(denied);
});

test.each(["read", "write", null] as const)(
	"workspace %s consent covers the root and future saved files",
	async (level) => {
		const f = await fixture();
		const pairId = await pair(f);
		await consent(f, pairId, null, level);
		const expected = level === "write" ? write : level === "read" ? read : denied;
		expect(await levels(f, pairId, null), "the workspace root uses applied View or Edit, never Manage").toEqual(
			expected,
		);
		expect(await levels(f, pairId, f.nodeId), "existing open files use workspace consent").toEqual(expected);
		const future = await folder(f, "/future");
		const topFileId = await test_create_saved_text_file(f.t, {
			membershipId: f.db.membershipId,
			path: "/future.md",
		});
		for (const nodeId of [future.folderId, future.fileId, topFileId]) {
			expect(await levels(f, pairId, nodeId), "future saved files need no new consent").toEqual(expected);
		}
	},
);

test("workspace consent stops at private spaces", async () => {
	const f = await fixture();
	const pairId = await pair(f);
	await consent(f, pairId, null, "write");
	const space = await create_space(f, "/private");
	const other = await create_space(f, "/other");
	expect(await levels(f, pairId, f.nodeId), "General keeps workspace access").toEqual(write);
	for (const nodeId of [space.folderId, space.fileId, other.folderId, other.fileId]) {
		expect(await levels(f, pairId, nodeId), "workspace consent opens General only").toEqual(denied);
	}
	await consent(f, pairId, space.folderId, "read");
	expect(await levels(f, pairId, space.fileId), "a space needs its own choice").toEqual(read);
	expect(await levels(f, pairId, other.fileId), "a choice of one space opens no other space").toEqual(denied);
});

test("a choice of one folder in a space does not open the rest of the space", async () => {
	const f = await fixture();
	const pairId = await pair(f);
	const space = await create_space(f, "/private");
	const chosen = await folder(f, "/private/docs");
	await consent(f, pairId, chosen.folderId, "write");
	expect(await levels(f, pairId, chosen.fileId), "the chosen folder in a space").toEqual(write);
	for (const nodeId of [space.folderId, space.fileId, f.nodeId]) {
		expect(await levels(f, pairId, nodeId), "a narrow choice stays narrow").toEqual(denied);
	}
});

test("a plugin loses a space item as soon as its person does, before the worker runs", async () => {
	const f = await fixture();
	const { folderId, fileId } = await create_space(f, "/private");
	const goneId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/private/gone.md" });
	await archive(f, goneId);
	await set_member_level(f, folderId, "write");
	const granted = await f.asMember.mutation(api.plugins_access.grant_file_access_as_me, {
		membershipId: f.memberMembershipId,
		installationId: await insert_installation(f),
		rootNodeId: folderId,
		level: "write",
	});
	if (granted._nay) throw new Error(granted._nay.message);
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const stored = () => f.t.run(async (ctx) => (await ctx.db.get("plugins_file_consents", granted._yay.consentId))!);
	const { pairId, appliedLevel } = await stored();
	expect(appliedLevel, "the worker applied the choice").toBe("write");
	for (const nodeId of [fileId, goneId]) {
		expect(await levels(f, pairId, nodeId), "the plugin has what its person has").toEqual(write);
	}

	await set_member_level(f, folderId, "read");
	expect((await stored()).appliedLevel, "the worker did not run yet").toBe("write");
	for (const nodeId of [fileId, goneId]) {
		expect(await levels(f, pairId, nodeId), "the plugin cannot edit what its person can only view").toEqual(read);
	}

	await set_member_level(f, folderId, null);
	expect((await stored()).appliedLevel, "the worker still did not run").toBe("write");
	for (const nodeId of [fileId, goneId]) {
		expect(await levels(f, pairId, nodeId), "the plugin cannot open what its person cannot open").toEqual(denied);
	}

	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	await set_member_level(f, folderId, "write");
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect(await levels(f, pairId, fileId), "a choice that ended does not come back with the person").toEqual(denied);
});

test("a plugin loses General as soon as its person does, before the worker runs", async () => {
	const f = await fixture();
	const pairId = await pair(f, f.memberMembershipId);
	await consent(f, pairId, null, "write");
	for (const nodeId of [null, f.nodeId]) {
		expect(await levels(f, pairId, nodeId), "the member role opens General").toEqual(write);
	}
	await f.t.run(async (ctx) => {
		const assignments = await ctx.db.query("access_control_role_assignments").collect();
		for (const assignment of assignments.filter((entry) => entry.userId === f.memberId)) {
			await ctx.db.delete("access_control_role_assignments", assignment._id);
		}
	});
	for (const nodeId of [null, f.nodeId]) {
		expect(await levels(f, pairId, nodeId), "the applied choice alone opens nothing").toEqual(denied);
	}
});

test("a running plugin cannot download its source file after its person loses the space", async () => {
	const f = await fixture();
	const getUrl = vi.spyOn(R2.prototype, "getUrl").mockResolvedValue("https://r2.test/object");
	const { folderId, fileId } = await create_space(f, "/private");
	await set_member_level(f, folderId, "read");
	const installationId = await insert_installation(f);
	const pairId = await pair(f, f.memberMembershipId, installationId);
	const consentId = await consent(f, pairId, folderId, "read");
	const apiToken = `plr_${"a".repeat(64)}`;
	await f.t.run(async (ctx) => {
		const installation = (await ctx.db.get("plugins_workspace_installations", installationId))!;
		const version = (await ctx.db.get("plugins_versions", installation.pluginVersionId))!;
		await ctx.db.insert("plugins_service_account_bindings", {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			pluginName: version.name,
			publisherUserId: version.createdBy,
			sourceRepositoryUrl: version.sourceRepositoryUrl,
			serviceAccountId: installation.serviceAccountId,
		});
		await insert_plugin_run(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			serviceAccountId: installation.serviceAccountId,
			filePairId: pairId,
			assetId: (await ctx.db.get("files_nodes", fileId))!.assetId!,
			fileNodeId: fileId,
			actorUserId: f.memberId,
			installationId,
			pluginVersionId: installation.pluginVersionId,
			event: "files.upload.completed",
			eventId: "plugin:lost-space",
			apiTokenHash: await crypto_sha256_hex(apiToken),
			apiTokenExpiresAt: Date.now() + 30 * 60 * 1000,
			status: "running",
			acceptedCapabilities: [],
			deadlineAt: Date.now() + 30 * 60 * 1000,
			apiCallCount: 0,
			outputWriteCount: 0,
			errorMessage: null,
			updatedAt: Date.now(),
		});
	});
	const download = () =>
		f.t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
			body: JSON.stringify({ fileNodeIds: [fileId], savedOnly: true }),
		});
	const allowed = await download();
	expect(allowed.status, await allowed.clone().text()).toBe(200);
	expect(await allowed.json()).toMatchObject({ items: [{ fileNodeId: fileId }], errors: [] });

	getUrl.mockClear();
	await set_member_level(f, folderId, null);
	expect((await f.t.run((ctx) => ctx.db.get("plugins_file_consents", consentId)))?.appliedLevel).toBe("read");
	const refused = await download();
	expect(refused.status, "the run is still live, but its person cannot open the file").toBe(404);
	expect(await refused.json()).toEqual({ message: "Not found", errorCode: "not_found" });
	expect(getUrl, "nothing is signed").not.toHaveBeenCalled();
});

test("workspace consent stays with its pair, tenant and membership lifetime", async () => {
	const f = await fixture();
	const pairId = await pair(f);
	await consent(f, pairId, null, "write");
	expect(await levels(f, pairId, null), "the selected pair opens its workspace root").toEqual(write);
	const otherPairId = await pair(f, f.memberMembershipId);
	expect(await levels(f, otherPairId, null), "another pair has no workspace consent").toEqual(denied);
	const foreign = await f.t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "foreign" }));
	const foreignAllowed = await f.t.run((ctx) =>
		access_control_create_file_checker(ctx, {
			organizationId: foreign.organizationId,
			workspaceId: foreign.workspaceId,
			subject: { kind: "plugin_pair", pairId },
		}).can(null, "content.read"),
	);
	expect(foreignAllowed, "workspace consent cannot open another tenant root").toBe(false);
	await f.t.run(async (ctx) => {
		const lifetime = (await ctx.db
			.query("organizations_membership_lifetimes")
			.withIndex("by_workspace_user", (q) => q.eq("workspaceId", f.db.workspaceId).eq("userId", f.db.userId))
			.first())!;
		await ctx.db.patch("organizations_membership_lifetimes", lifetime._id, { lifetime: lifetime.lifetime + 1 });
	});
	expect(await levels(f, pairId, null), "old workspace consent cannot survive leaving and rejoining").toEqual(denied);
	expect(await levels(f, pairId, f.nodeId), "old workspace consent cannot read saved files").toEqual(denied);
});

test("workspace consent does not expose private drafts", async () => {
	const f = await fixture();
	const pairId = await pair(f);
	await consent(f, pairId, null, "write");
	const created = await f.t.mutation(internal.files_nodes.create_private_node_by_path, {
		organizationId: f.db.organizationId,
		workspaceId: f.db.workspaceId,
		userId: f.db.userId,
		path: "/draft.md",
		kind: "file",
	});
	expect(created._nay).toBeUndefined();
	const readArgs = {
		organizationId: f.db.organizationId,
		workspaceId: f.db.workspaceId,
		visibilityUserId: f.db.userId,
		overlayUserId: f.db.userId,
		subject: { kind: "plugin_pair", pairId } as const,
	};
	expect(
		await f.t.query(internal.files_nodes.get_visible_entry_by_path, {
			...readArgs,
			path: "/draft.md",
			subject: { kind: "user", userId: f.db.userId, plugin: null },
		}),
		"the person can read their private draft",
	).toMatchObject({ kind: "private", path: "/draft.md" });
	expect(
		await f.t.query(internal.files_nodes.get_visible_entry_by_path, { ...readArgs, path: "/doc.md" }),
		"workspace consent reads saved files",
	).not.toBeNull();
	expect(
		await f.t.query(internal.files_nodes.get_visible_entry_by_path, { ...readArgs, path: "/draft.md" }),
		"workspace consent still excludes private drafts",
	).toBeNull();
});

test.each(["workspace", "folder"] as const)("removing %s consent keeps overlapping selections", async (removed) => {
	const f = await fixture();
	const pairId = await pair(f);
	const workspaceConsent = await consent(f, pairId, null, "read");
	const selected = await folder(f, "/selected");
	const folderConsent = await consent(f, pairId, selected.folderId, "write");
	const space = await create_space(f, "/private");
	await consent(f, pairId, space.folderId, "read");
	expect(await levels(f, pairId, selected.fileId), "folder Edit adds to workspace View").toEqual(write);
	await f.t.run((ctx) =>
		ctx.db.patch("plugins_file_consents", removed === "workspace" ? workspaceConsent : folderConsent, {
			open: false,
			appliedLevel: null,
			state: "ended",
		}),
	);
	expect(await levels(f, pairId, selected.fileId), "the remaining selection keeps its own level").toEqual(
		removed === "workspace" ? write : read,
	);
	expect(await levels(f, pairId, null), "only workspace consent opens the root").toEqual(
		removed === "workspace" ? denied : read,
	);
	expect(await levels(f, pairId, space.fileId), "the separate choice of a space stays open").toEqual(read);
});

test.each(["read", "write", null] as const)(
	"a %s applied grant controls a selected folder and its child",
	async (level) => {
		const f = await fixture();
		const pairId = await pair(f);
		const { folderId, fileId } = await folder(f, "/selected");
		await consent(f, pairId, folderId, level);
		const expected = level === "write" ? write : level === "read" ? read : denied;
		expect(await levels(f, pairId, folderId), "the exact selection uses applied access only").toEqual(expected);
		expect(await levels(f, pairId, fileId), "the child inherits the selected folder's applied access").toEqual(
			expected,
		);
		expect(await levels(f, pairId, f.nodeId), "a selection gives no sibling access").toEqual(denied);
	},
);

test("a file selection gives no access to its parent or siblings", async () => {
	const f = await fixture();
	const pairId = await pair(f);
	const { folderId, fileId } = await folder(f, "/selected");
	await consent(f, pairId, fileId, "write");
	expect(await levels(f, pairId, fileId), "the selected file can be edited").toEqual(write);
	expect(await levels(f, pairId, folderId), "selecting a file does not allow creating a sibling").toEqual(denied);
	expect(await levels(f, pairId, f.nodeId)).toEqual(denied);
});

test("a Trash item follows its live folder by id, not its path", async () => {
	const f = await fixture();
	const pairId = await pair(f);
	const chosen = await folder(f, "/docs");
	const goneId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/docs/gone.md" });
	await consent(f, pairId, chosen.folderId, "write");
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	await archive(f, goneId);
	expect(await levels(f, pairId, goneId), "a file moved to Trash inside the chosen folder").toEqual(write);
	await reset_rate_limits(f.t, [f.db.userId]);
	const renamed = await test_rename_node(f.t, f.asOwner, {
		membershipId: f.db.membershipId,
		nodeId: chosen.folderId,
		path: "papers",
	});
	expect(renamed._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect(await levels(f, pairId, goneId), "the Trash file stays in the renamed folder").toEqual(write);

	// An old folder with the same name is not the chosen one, and neither are the items in it.
	const older = await folder(f, "/notes");
	await archive(f, older.folderId);
	const fresh = await folder(f, "/notes");
	await consent(f, pairId, fresh.folderId, "write");
	expect(await levels(f, pairId, older.fileId), "an item of an older folder with the chosen path").toEqual(denied);
	expect(await levels(f, pairId, older.folderId), "the older folder with the chosen path").toEqual(denied);

	// A chosen folder in Trash opens only itself. The plugin restores it first.
	await archive(f, chosen.folderId);
	expect(await levels(f, pairId, chosen.folderId), "the chosen folder in Trash").toEqual(write);
	expect(await levels(f, pairId, chosen.fileId), "a file of the chosen folder in Trash").toEqual(denied);
	expect(await levels(f, pairId, goneId), "a file deleted earlier inside the chosen folder").toEqual(denied);
	const newId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/papers/secret.md" });
	expect(await levels(f, pairId, newId), "a new item at a chosen folder's Trash path stays denied").toEqual(denied);
});

test("a Trash item takes its folder's answer, but a private space in Trash needs its own choice", async () => {
	const f = await fixture();
	const pairId = await pair(f);
	await consent(f, pairId, null, "write");
	const topId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/top.md" });
	const open = await folder(f, "/open");
	const space = await create_space(f, "/private");
	const other = await create_space(f, "/other");
	await consent(f, pairId, space.folderId, "read");
	for (const nodeId of [topId, open.fileId, space.fileId, other.folderId]) await archive(f, nodeId);

	expect(await levels(f, pairId, topId), "an item at the root takes the workspace choice").toEqual(write);
	expect(await levels(f, pairId, open.fileId), "an item in an open folder takes the workspace choice").toEqual(write);
	expect(await levels(f, pairId, space.fileId), "an item in a chosen space").toEqual(read);
	expect(await levels(f, pairId, other.folderId), "a space in Trash, without its own choice").toEqual(denied);
	expect(await levels(f, pairId, other.fileId), "an item whose folder is in Trash").toEqual(denied);
	await consent(f, pairId, other.folderId, "write");
	expect(await levels(f, pairId, other.folderId), "its own choice opens the space in Trash").toEqual(write);
});

test("a chosen folder keeps its Trash items after a Move into a private space", async () => {
	const f = await fixture();
	const pairId = await pair(f);
	const chosen = await folder(f, "/docs");
	const target = await create_space(f, "/private");
	const goneId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/docs/gone.md" });
	await consent(f, pairId, chosen.folderId, "write");
	await archive(f, goneId);

	// The Move does not take the Trash file along. It keeps its delete-time path and its folder.
	await reset_rate_limits(f.t, [f.db.userId]);
	const moved = await test_move_nodes(f.t, f.asOwner, {
		membershipId: f.db.membershipId,
		itemIds: [chosen.folderId],
		targetParentId: target.folderId,
	});
	expect(moved._nay).toBeUndefined();
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	expect(await f.t.run((ctx) => ctx.db.get("files_nodes", goneId))).toMatchObject({
		path: "/docs/gone.md",
		restrictedScopeNodeId: target.folderId,
	});

	expect(await levels(f, pairId, goneId), "the Trash file follows its moved folder").toEqual(write);
});

test("a separately selected child survives ended parent consent", async () => {
	const f = await fixture();
	const pairId = await pair(f);
	const { folderId, fileId } = await folder(f, "/selected");
	const parentConsentId = await consent(f, pairId, folderId, "write");
	await consent(f, pairId, fileId, "read");
	await f.t.run((ctx) =>
		ctx.db.patch("plugins_file_consents", parentConsentId, {
			open: false,
			appliedLevel: null,
			state: "ended",
			endedReason: "removed",
		}),
	);
	expect(await levels(f, pairId, folderId)).toEqual(denied);
	expect(await levels(f, pairId, fileId), "the child's own selection remains usable").toEqual(read);
});

test.each(["person", "installation"] as const)("a plugin pair cannot use another %s's consent", async (other) => {
	const f = await fixture();
	const installationId = await insert_installation(f);
	const ownerPairId = await pair(f, f.db.membershipId, installationId);
	const memberPairId = await pair(f, f.memberMembershipId, installationId);
	const otherPairId = await pair(f);
	await consent(f, ownerPairId, f.nodeId, "write");
	expect(await levels(f, ownerPairId, f.nodeId)).toEqual(write);
	expect(
		await levels(f, other === "person" ? memberPairId : otherPairId, f.nodeId),
		"the other pair has no grant",
	).toEqual(denied);
});

test("an ended membership lifetime refuses even a stored applied grant", async () => {
	const f = await fixture();
	const pairId = await pair(f);
	await consent(f, pairId, f.nodeId, "write");
	expect(await levels(f, pairId, f.nodeId)).toEqual(write);
	await f.t.run(async (ctx) => {
		const lifetime = (await ctx.db
			.query("organizations_membership_lifetimes")
			.withIndex("by_workspace_user", (q) => q.eq("workspaceId", f.db.workspaceId).eq("userId", f.db.userId))
			.first())!;
		await ctx.db.patch("organizations_membership_lifetimes", lifetime._id, { lifetime: lifetime.lifetime + 1 });
	});
	expect(await levels(f, pairId, f.nodeId), "old pair consent does not survive leaving and rejoining").toEqual(denied);
});

test("a pair uses the published Move placement while physical cleanup is pending", async () => {
	const f = await fixture();
	const pairId = await pair(f);
	const selected = await folder(f, "/selected");
	const moved = await folder(f, "/selected/moved");
	const destination = await folder(f, "/destination");
	await consent(f, pairId, selected.folderId, "read");
	expect(await levels(f, pairId, moved.fileId)).toEqual(read);
	let checkedPublishedPlacement = false;
	await reset_rate_limits(f.t, [f.db.userId]);
	const result = await test_move_nodes(f.t, f.asOwner, {
		membershipId: f.db.membershipId,
		itemIds: [moved.folderId],
		targetParentId: destination.folderId,
		onStep: async () => {
			const placements = await f.t.run(async (ctx) => ({
				physical: await ctx.db.get("files_nodes", moved.fileId),
				saved: await files_saved_placement_db_get_node(ctx.db, moved.fileId),
			}));
			if (
				placements.physical?.path === "/selected/moved/doc.md" &&
				placements.saved?.path === "/destination/moved/doc.md"
			) {
				checkedPublishedPlacement = true;
				expect(
					await levels(f, pairId, moved.fileId),
					"published Move removes access inherited from the old parent",
				).toEqual(denied);
			}
		},
	});
	expect(result._nay).toBeUndefined();
	expect(checkedPublishedPlacement, "the real Move reached publication before physical cleanup").toBe(true);
	expect(await levels(f, pairId, moved.fileId)).toEqual(denied);
});

test.each(["into", "out of"] as const)("workspace consent follows a Move %s a private space", async (direction) => {
	const f = await fixture();
	const pairId = await pair(f);
	const open = await folder(f, "/open");
	const space = await create_space(f, "/private");
	const sourcePath = direction === "into" ? "/open/moved" : "/private/moved";
	const targetPath = direction === "into" ? "/private/moved" : "/open/moved";
	const moved = await folder(f, sourcePath);
	await consent(f, pairId, null, "read");
	expect(await levels(f, pairId, moved.fileId)).toEqual(direction === "into" ? read : denied);
	let checked = false;
	await reset_rate_limits(f.t, [f.db.userId]);
	const result = await test_move_nodes(f.t, f.asOwner, {
		membershipId: f.db.membershipId,
		itemIds: [moved.folderId],
		targetParentId: direction === "into" ? space.folderId : open.folderId,
		onStep: async () => {
			const placements = await f.t.run(async (ctx) => ({
				physical: await ctx.db.get("files_nodes", moved.fileId),
				saved: await files_saved_placement_db_get_node(ctx.db, moved.fileId),
			}));
			if (placements.physical?.path !== `${sourcePath}/doc.md` || placements.saved?.path !== `${targetPath}/doc.md`)
				return;
			checked = true;
			expect(await levels(f, pairId, moved.fileId), "workspace consent uses the published space").toEqual(
				direction === "into" ? denied : read,
			);
		},
	});
	expect(result._nay).toBeUndefined();
	expect(checked, "the real Move reached publication before physical cleanup").toBe(true);
	expect(await levels(f, pairId, moved.fileId)).toEqual(direction === "into" ? denied : read);
});

test.each(["rename", "move"] as const)(
	"%s work stays flat with 64 pairs selecting one folder",
	async (operation) => {
		const measurements: Array<{ count: number; calls: number; queries: number; reads: number; writes: number }> = [];
		let current = { count: 0, calls: 0, queries: 0, reads: 0, writes: 0 };
		let measuring = false;
		let nested = 0;
		for (const registered of [
			rename_node,
			accept_input,
			seal,
			advance_transfer,
			settle_cohort,
			advance_cohort,
			resume,
			handoff,
			wake_waiters,
			advance_stage,
			run_overlay_job,
		]) {
			test_spy_handler(registered, async (handler, ctx, args) => {
				// Registered handlers include the flush. Nested calls already count in their parent.
				const outer = nested++ === 0;
				const before = await ctx.meta.getTransactionMetrics();
				try {
					const result = await handler(ctx, args);
					if (measuring && outer) {
						const cost = transaction_cost(before, await ctx.meta.getTransactionMetrics());
						expect_under_convex_limits(cost);
						current.calls++;
						current.queries += cost.databaseQueries;
						current.reads += cost.documentsRead;
						current.writes += cost.documentsWritten;
					}
					return result;
				} finally {
					nested--;
				}
			});
		}
		for (const count of [1, 64]) {
			const f = await fixture();
			const installationId = await insert_installation(f);
			const firstPairId = await pair(f, f.db.membershipId, installationId);
			const selected = await folder(f, "/selected");
			const destination = await folder(f, "/destination");
			const firstConsentId = await consent(f, firstPairId, selected.folderId, "read");
			await f.t.run(async (ctx) => {
				const { _id, _creationTime, ...template } = (await ctx.db.get("plugins_file_consents", firstConsentId))!;
				for (let index = 1; index < count; index++) {
					const userId = await ctx.db.insert("users", { clerkUserId: null });
					const membershipId = await ctx.db.insert("organizations_workspaces_users", {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						userId,
						active: true,
						pendingOrganizationRemoval: false,
						updatedAt: Date.now(),
						displayName: "",
						sortDisplayName: "",
					});
					await access_control_db_ensure_role_assignment(ctx, {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						userId,
						role: "member",
						now: Date.now(),
					});
					const membership = (await ctx.db.get("organizations_workspaces_users", membershipId))!;
					const pairId = await ctx.db.insert("plugins_file_pairs", {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						installationId,
						userId,
						membershipId,
						membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, membership),
						createdAt: Date.now(),
					});
					await ctx.db.insert("plugins_file_consents", { ...template, pairId });
				}
			});
			const selections = () =>
				f.t.run((ctx) =>
					ctx.db
						.query("plugins_file_consents")
						.withIndex("by_rootNode_open", (q) => q.eq("rootNodeId", selected.folderId).eq("open", true))
						.collect(),
				);
			const before = await selections();
			expect(new Set(before.map((entry) => entry.pairId)).size).toBe(count);
			await reset_rate_limits(f.t, [f.db.userId]);
			current = { count, calls: 0, queries: 0, reads: 0, writes: 0 };
			measuring = true;
			const result =
				operation === "rename"
					? await test_rename_node(f.t, f.asOwner, {
							membershipId: f.db.membershipId,
							nodeId: selected.folderId,
							path: "renamed",
						})
					: await test_move_nodes(f.t, f.asOwner, {
							membershipId: f.db.membershipId,
							itemIds: [selected.folderId],
							targetParentId: destination.folderId,
						});
			measuring = false;
			expect(result._nay).toBeUndefined();
			measurements.push(current);
			const saved = await f.t.run((ctx) => files_saved_placement_db_get_node(ctx.db, selected.folderId));
			expect(saved?.path).toBe(operation === "rename" ? "/renamed" : "/destination/selected");
			expect(await selections(), "Rename and Move do not copy paths into every consent").toEqual(before);
			expect(
				await levels(f, before.at(-1)!.pairId, selected.fileId),
				"the last pair still reads the selected folder's child",
			).toEqual(read);
		}
		expect(measurements[1]!.calls).toBeGreaterThan(1);
		expect(
			{ ...measurements[1], count: 1 },
			"Rename and Move work does not grow with the number of plugin selections",
		).toEqual(measurements[0]);
	},
	120_000,
);

test("100 checks on separate deep chains of chosen folders fit one transaction", async () => {
	const f = await fixture();
	const installationId = await insert_installation(f);
	const pairId = await pair(f, f.memberMembershipId, installationId);
	const otherPairId = await pair(f, f.db.membershipId, installationId);
	const leaves: Array<Id<"files_nodes">> = [];
	const tops: Array<Id<"files_nodes">> = [];
	for (let chain = 0; chain < 100; chain++) {
		const made = await f.t.run(async (ctx) => {
			const base = {
				...test_mocks.files.base(),
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				createdBy: f.db.userId,
				updatedBy: f.db.userId,
				kind: "folder" as const,
				restrictedScopeNodeId: null,
			};
			let parentId: Id<"files_nodes"> | "root" = "root";
			let path = "";
			let topId: Id<"files_nodes"> | null = null;
			// 64 levels, each chosen by another pair. That pair's choices give this pair nothing.
			for (let depth = 0; depth < 64; depth++) {
				const name = depth === 0 ? `c${chain}` : "x";
				path += `/${name}`;
				const nodeId: Id<"files_nodes"> = await ctx.db.insert("files_nodes", {
					...base,
					parentId,
					name,
					sortName: name,
					path,
					treePath: `${path}/`,
					pathDepth: depth + 1,
				});
				await ctx.db.insert("plugins_file_consents", {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					pairId: otherPairId,
					rootNodeId: nodeId,
					requestedLevel: "read",
					appliedLevel: "read",
					open: true,
					revision: 1,
					state: "applied",
					endedReason: null,
					createdAt: Date.now(),
					updatedAt: Date.now(),
				});
				topId ??= nodeId;
				parentId = nodeId;
			}
			const leafId = await ctx.db.insert("files_nodes", {
				...base,
				parentId,
				name: "leaf",
				sortName: "leaf",
				path: `${path}/leaf`,
				treePath: `${path}/leaf/`,
				pathDepth: 65,
			});
			return { topId: topId!, leafId };
		});
		tops.push(made.topId);
		leaves.push(made.leafId);
	}
	await consent(f, pairId, tops[0]!, "read");

	const result = await f.t.run(async (ctx) => {
		const before = await ctx.meta.getTransactionMetrics();
		const checker = access_control_create_file_checker(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			subject: { kind: "plugin_pair", pairId },
		});
		const allowed: boolean[] = [];
		for (const leafId of leaves) {
			allowed.push(await checker.can((await files_saved_placement_db_get_node(ctx.db, leafId))!, "content.read"));
		}
		return { allowed, cost: transaction_cost(before, await ctx.meta.getTransactionMetrics()) };
	});
	expect(result.allowed[0], "the chosen top folder reaches its item 64 levels down").toBe(true);
	expect(result.allowed.slice(1).filter(Boolean), "the other 99 chains give this pair nothing").toEqual([]);
	expect(result.cost.databaseQueries, "100 plugin checks fit the 4,096-query transaction limit").toBeLessThan(4096);
}, 120_000);

test("100 checks on deep Trash items cost the same at depth 4 and 64", async () => {
	const run = async (levels: number) => {
		const f = await fixture();
		const pairId = await pair(f);
		const chosen = await folder(f, "/c");
		await consent(f, pairId, chosen.folderId, "read");
		const archiveOperationId = files_archive_operation_id_new(Date.now());
		const base = {
			...test_mocks.files.base(),
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			createdBy: f.db.userId,
			updatedBy: f.db.userId,
			kind: "folder" as const,
			restrictedScopeNodeId: null,
			archiveOperationId,
		};
		// One delete of /c/d, with everything below it.
		const topId = await f.t.run((ctx) =>
			ctx.db.insert("files_nodes", {
				...base,
				parentId: chosen.folderId,
				name: "d",
				sortName: "d",
				path: "/c/d",
				treePath: "/c/d/",
				pathDepth: 2,
			}),
		);
		const leaves: Array<Id<"files_nodes">> = [];
		for (let branch = 0; branch < 100; branch++) {
			leaves.push(
				await f.t.run(async (ctx) => {
					let parentId = topId;
					let path = "/c/d";
					// With 61 levels, /c, /c/d and the leaf make 64 nested folders.
					for (let depth = 0; depth < levels; depth++) {
						const name = depth === 0 ? `b${branch}` : "x";
						path += `/${name}`;
						const nodeId: Id<"files_nodes"> = await ctx.db.insert("files_nodes", {
							...base,
							parentId,
							name,
							sortName: name,
							path,
							treePath: `${path}/`,
							pathDepth: depth + 3,
						});
						parentId = nodeId;
					}
					return await ctx.db.insert("files_nodes", {
						...base,
						parentId,
						name: `leaf${branch}`,
						sortName: `leaf${branch}`,
						path: `${path}/leaf${branch}`,
						treePath: `${path}/leaf${branch}/`,
						pathDepth: levels + 3,
					});
				}),
			);
		}

		return await f.t.run(async (ctx) => {
			const before = await ctx.meta.getTransactionMetrics();
			const checker = access_control_create_file_checker(ctx, {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				subject: { kind: "plugin_pair", pairId },
			});
			let allowed = 0;
			for (const leafId of leaves) {
				if (await checker.can((await files_saved_placement_db_get_node(ctx.db, leafId))!, "content.read")) allowed++;
			}
			return { allowed, cost: transaction_cost(before, await ctx.meta.getTransactionMetrics()) };
		});
	};

	// Give each leaf its own folder in both runs, so neither run shares a cached folder read.
	const shallow = await run(1);
	const deep = await run(61);
	expect(shallow.allowed, "a Trash item whose folder is in Trash follows no folder choice").toBe(0);
	expect(deep.allowed, "the same at depth 64").toBe(0);
	expect(deep.cost.databaseQueries, "a deep item costs the same as a shallow one").toBe(shallow.cost.databaseQueries);
}, 120_000);

test("a plugin delete loads the pair's choices once, not once per item", async () => {
	const costs: number[] = [];
	for (const choices of [1, 100]) {
		const f = await fixture();
		const pairId = await pair(f);
		const deletedId = await f.t.run(async (ctx) => {
			const base = {
				...test_mocks.files.base(),
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				createdBy: f.db.userId,
				updatedBy: f.db.userId,
				kind: "folder" as const,
				restrictedScopeNodeId: null,
			};
			let folderId: Id<"files_nodes"> | null = null;
			for (let index = 0; index < choices; index++) {
				const name = `r${index}`;
				const rootId = await ctx.db.insert("files_nodes", {
					...base,
					parentId: "root",
					name,
					sortName: name,
					path: `/${name}`,
					treePath: `/${name}/`,
					pathDepth: 1,
				});
				await ctx.db.insert("plugins_file_consents", {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					pairId,
					rootNodeId: rootId,
					requestedLevel: "write",
					appliedLevel: "write",
					open: true,
					revision: 1,
					state: "applied",
					endedReason: null,
					createdAt: Date.now(),
					updatedAt: Date.now(),
				});
				if (index > 0) continue;
				// A 30-item folder inside the first chosen folder. Each item is checked on its own.
				folderId = await ctx.db.insert("files_nodes", {
					...base,
					parentId: rootId,
					name: "del",
					sortName: "del",
					path: "/r0/del",
					treePath: "/r0/del/",
					pathDepth: 2,
				});
				for (let child = 0; child < 29; child++) {
					const childName = `k${child}`;
					await ctx.db.insert("files_nodes", {
						...base,
						parentId: folderId,
						name: childName,
						sortName: childName,
						path: `/r0/del/${childName}`,
						treePath: `/r0/del/${childName}/`,
						pathDepth: 3,
					});
				}
			}
			return folderId!;
		});

		const result = await f.t.run(async (ctx) => {
			const root = (await files_saved_placement_db_get_node(ctx.db, deletedId))!;
			const before = await ctx.meta.getTransactionMetrics();
			const archived = await public_api_file_archives_db_archive(ctx, {
				root,
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				writeContext: {
					subject: { kind: "plugin_pair", pairId },
					force: false,
					actorUserId: f.db.userId,
					resourceScope: { kind: "workspace" },
				},
				maxNodes: 256,
				accept: async () => null,
			});
			return { archived, cost: transaction_cost(before, await ctx.meta.getTransactionMetrics()) };
		});
		expect(result.archived._yay?.archivedNodes, "the whole folder moved to Trash").toBe(30);
		costs.push(result.cost.databaseQueries);
	}
	// One load reads at most 100 roots and their consent range. A load per item would cost thousands.
	expect(costs[1]! - costs[0]!, "100 choices add one load, not one load per item").toBeLessThan(400);
}, 120_000);

test("a chosen folder in Trash is read once per checker, not once per check", async () => {
	const f = await fixture();
	const pairId = await pair(f);
	const chosen = await folder(f, "/chosen");
	await consent(f, pairId, chosen.folderId, "write");
	await archive(f, chosen.folderId);
	const fileIds: Array<Id<"files_nodes">> = [];
	for (let index = 0; index < 5; index++) {
		fileIds.push(
			await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: `/other/f${index}.md` }),
		);
	}

	const reads = await f.t.run(async (ctx) => {
		const checker = access_control_create_file_checker(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			subject: { kind: "plugin_pair", pairId },
		});
		const nodes = await Promise.all(fileIds.map(async (fileId) => (await ctx.db.get("files_nodes", fileId))!));
		const get = vi.spyOn(ctx.db, "get");
		for (const node of nodes) {
			// Each check reaches the folder choices, and the chosen folder in Trash gives nothing.
			expect(await checker.can(node, "content.read")).toBe(false);
		}
		return get.mock.calls.filter((call) => call.some((arg) => arg === chosen.folderId)).length;
	});
	expect(reads, "5 checks read the chosen folder in Trash once").toBe(1);
});

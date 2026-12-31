import test from "node:test";
import assert from "node:assert/strict";
import { prepare, review, fingerprint } from "./plan.mjs";
import { convert_node, start, step, finish } from "./migration.ts";

function fixture() {
	const node = {
		kind: "folder",
		archiveOperationId: null,
		organizationId: "org",
		workspaceId: "ws",
		restrictedScopeNodeId: null,
		isRestrictedScopeRoot: false,
		extendedScopeNodeId: null,
	};
	const root = { ...node, _id: "a", parentId: "root", name: "a", path: "/a", pathDepth: 1 };
	const folder = {
		...node,
		_id: "b",
		parentId: "a",
		ancestor1: "a",
		name: "b",
		path: "/a/b",
		treePath: "/a/b/",
		pathDepth: 2,
		restrictedScopeNodeId: "b",
		isRestrictedScopeRoot: true,
	};
	const file = {
		...node,
		_id: "c",
		kind: "file",
		parentId: "b",
		name: "c",
		path: "/a/b/c",
		treePath: "/a/b/c/",
		ancestor1: "a",
		ancestor2: "b",
		pathDepth: 3,
		restrictedScopeNodeId: "b",
	};
	const data = {
		files_nodes: [root, folder, file],
		activities: [],
		files_write_policy_runs: [],
		files_trash_requests: [],
		access_control_service_accounts: [],
		access_control_permission_grants: [],
		organizations_workspaces_users: [],
		organizations_membership_lifetimes: [],
		organizations: [{ _id: "org", ownerUserId: "owner" }],
		users: [],
		files_access_versions: [],
	};
	return { data, root, folder, file };
}

function choices(data, extra = {}) {
	const d = { review: review(data), order: ["b"], private: [], dropFileShares: [], losses: [], url: "test", ...extra };
	return { ...d, approval: fingerprint(d) };
}

test("recover a private folder and fix the descendant without exposing the old path", () => {
	const { data, folder, file } = fixture();
	const plan = prepare(data, choices(data));
	const top = convert_node(folder, plan);
	assert.equal(top.path, "/Recovered 01");
	assert.equal(top.parentId, "root");
	assert.equal(top.nameSpaceId, undefined);
	const child = convert_node(file, plan);
	assert.equal(child.path, "/Recovered 01/c");
	assert.equal(child.ancestor1, "b");
	assert.equal(child.ancestor2, undefined);
	assert.equal(child.nameSpaceId, "b");
	assert.equal(child.restrictedScopeNodeId, "b");
	assert.equal("extendedScopeNodeId" in child, false);
});

test("reject a changed choice and a new grant before writing", () => {
	const { data } = fixture();
	const d = choices(data);
	assert.throws(() => prepare(data, { ...d, url: "other" }), /Changed approved choices/);
	data.access_control_permission_grants.push({ resourceKind: "file", resourceId: "b" });
	assert.throws(() => prepare(data, d), /Review changed access/);
	assert.throws(() => prepare(data, choices(data)), /Unknown file grant/);
});

test("open work, bad parents, changed scope and unknown roots stop the run", () => {
	const { data, file } = fixture();
	data.activities.push({ finishedAt: null });
	assert.throws(() => prepare(data, choices(data)), /Finish activities/);
	data.activities.pop();
	file.moveCohortId = "moving";
	assert.throws(() => prepare(data, choices(data)), /Finish Move/);
	delete file.moveCohortId;
	assert.throws(() => prepare(data, choices(data, { order: [] })), /Unreviewed sharing/);
	file.parentId = "gone";
	assert.throws(() => prepare(data, choices(data)), /Broken parent/);
	file.parentId = "b";
	file.restrictedScopeNodeId = null;
	assert.throws(() => prepare(data, choices(data)), /Unexpected change/);
});

test("do not restore a grant from a previous lifetime or a revoked account", () => {
	const { data } = fixture();
	data.users.push({ _id: "u" });
	data.organizations_workspaces_users.push({
		_id: "m",
		workspaceId: "ws",
		userId: "u",
		active: true,
		_creationTime: 10,
	});
	data.organizations_membership_lifetimes.push({
		_id: "l",
		workspaceId: "ws",
		userId: "u",
		membershipId: "m",
		lifetime: 2,
		active: true,
	});
	data.access_control_service_accounts.push({ _id: "s", workspaceId: "ws", revokedAt: 4 });
	const grant = {
		workspaceId: "ws",
		organizationId: "org",
		resourceKind: "file",
		resourceId: "b",
		permission: "content.read",
	};
	data.access_control_permission_grants.push(
		{ ...grant, _id: "g1", principalKind: "user", userId: "u", _creationTime: 9 },
		{ ...grant, _id: "g2", principalKind: "service_account", serviceAccountId: "s" },
	);
	assert.deepEqual(prepare(data, choices(data)).members, []);
	data.access_control_permission_grants[0]._creationTime = 11;
	const plan = prepare(data, choices(data));
	assert.equal(plan.members.length, 1);
	assert.equal(plan.members[0].principal.lifetime, 2);
	assert.equal(plan.counts.l, 1);
});

test("refuse a stale step and early cleanup without writing", async () => {
	const row = { seq: 4, run: "x", phase: "activities" };
	const ctx = { db: { query: () => ({ unique: async () => row }) } };
	await assert.rejects(step._handler(ctx, { seq: 3, run: "x", size: 10 }), /Stale migration step/);
	await assert.rejects(step._handler(ctx, { seq: 4, run: "x", size: 0 }), /Invalid batch size/);
	await assert.rejects(finish._handler(ctx, { seq: 4, run: "x" }), /Migration not finished/);
});

test("stop before writes on pending work and live public links", async () => {
	for (const table of ["files_pending_places", "files_share_links", "plugins_file_grant_jobs"]) {
		const ctx = { db: { query: (name) => ({ first: async () => (name === table ? {} : null) }) } };
		await assert.rejects(start._handler(ctx, {}), new RegExp("Inspect " + table));
	}
});

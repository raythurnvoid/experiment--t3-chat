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
		files_trash_entries: [],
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

test("follow the current parent of Trash even when the old path points into a private folder", () => {
	const { data, root, folder, file } = fixture();
	root.extendedScopeNodeId = "a";
	file.archiveOperationId = "trash";
	file.parentId = "root";
	file.restrictedScopeNodeId = null;
	const plan = prepare(data, choices(data, { order: ["a", folder._id], private: [{ nodeId: "a", members: [] }] }));
	assert.equal(convert_node(file, plan).restrictedScopeNodeId, null);
});

test("remove public media access when a file enters a private space", () => {
	const { data, root, folder, file } = fixture();
	root.extendedScopeNodeId = "a";
	folder.isRestrictedScopeRoot = false;
	folder.restrictedScopeNodeId = file.restrictedScopeNodeId = null;
	file.isPublic = true;
	const plan = prepare(data, choices(data, { order: ["a"], private: [{ nodeId: "a", members: [] }] }));
	assert.equal(convert_node(file, plan).isPublic, undefined);
});

test("reuse the Trash entry of a directly deleted private folder", async () => {
	const { data, folder } = fixture();
	data.files_nodes.pop();
	folder.archiveOperationId = "trash";
	data.files_trash_entries = [{ nodeId: "b" }];
	const plan = prepare(data, choices(data));
	const state = { seq: 0, run: "x", phase: "files_nodes", pending: [], plan };
	const inserted = [];
	const db = {
		query: () => ({ unique: async () => state, paginate: async () => ({ page: [folder], isDone: true }) }),
		replace: async () => {},
		patch: async () => {},
		insert: async (table) => inserted.push(table),
	};
	await step._handler({ db, meta: { getTransactionMetrics: async () => ({}) } }, { run: "x", seq: 0, size: 2 });
	assert.deepEqual(inserted, []);
});

test("stop before writes on an unlisted loss", () => {
	const { data, root } = fixture();
	root.extendedScopeNodeId = "a";
	data.access_control_permission_grants.push({
		_id: "g",
		workspaceId: "ws",
		organizationId: "org",
		resourceKind: "file",
		resourceId: "a",
		permission: "content.read",
		principalKind: "user",
		userId: "u",
	});
	assert.throws(() => prepare(data, choices(data, { order: ["a", "b"] })), /Unlisted dropped grant/);
});

test("stop before writes when Trash points at a missing node", () => {
	const { data } = fixture();
	data.files_trash_entries = [{ nodeId: "missing" }];
	assert.throws(() => prepare(data, choices(data)), /Missing Trash node/);
	data.files_trash_entries = [{ nodeId: "b" }, { nodeId: "b" }];
	assert.throws(() => prepare(data, choices(data)), /Duplicate Trash entry/);
});

test("block unfinished Trash, policy runs and unreviewed roles", () => {
	const { data } = fixture();
	data.files_trash_requests.push({ status: "running" });
	assert.throws(() => prepare(data, choices(data)), /Finish activities and Trash/);
	data.files_trash_requests.pop();
	data.files_write_policy_runs.push({ _id: "p" });
	assert.throws(() => prepare(data, choices(data)), /Unmatched protection run/);
	data.files_write_policy_runs.pop();
	data.access_control_service_accounts.push({ role: "unknown" });
	assert.throws(() => prepare(data, choices(data)), /Resolve service account role/);
});

test("reject invalid private choices, single-file decisions and losses", () => {
	const { data } = fixture();
	const choice = { nodeId: "b", members: [] };
	assert.throws(() => prepare(data, choices(data, { private: [choice, choice] })), /Duplicate private folder/);
	assert.throws(() => prepare(data, choices(data, { private: [choice] })), /Invalid private folder/);
	assert.throws(() => prepare(data, choices(data, { dropFileShares: ["b"] })), /Unknown single-file loss/);
	assert.throws(() => prepare(data, choices(data, { losses: [{ kind: "user", root: "b" }] })), /Unapproved loss/);
});

test("reject duplicate paths and mismatched tree data", () => {
	const { data, root, file } = fixture();
	data.files_nodes.push({ ...root, _id: "duplicate" });
	assert.throws(() => prepare(data, choices(data)), /Duplicate live path/);
	data.files_nodes.pop();
	file.name = "different";
	assert.throws(() => prepare(data, choices(data)), /Wrong parent path/);
	file.name = "c";
	file.pathDepth = 1;
	assert.throws(() => prepare(data, choices(data)), /Invalid live path/);
	file.pathDepth = 3;
	file.treePath = "/elsewhere/c/";
	assert.throws(() => prepare(data, choices(data)), /inconsistent path/);
});

test("reject inactive or repeated choices before creating a member", () => {
	const { data, root, folder } = fixture();
	root.extendedScopeNodeId = "a";
	folder.parentId = "root";
	folder.path = "/b";
	folder.pathDepth = 1;
	data.files_nodes.pop();
	const members = [{ id: "s", kind: "service_account", level: "read" }];
	const plan = () => prepare(data, choices(data, { order: ["a", "b"], private: [{ nodeId: "a", members }] }));
	assert.throws(plan, /Chosen account is inactive/);
	data.access_control_service_accounts.push({ _id: "s", workspaceId: "ws", revokedAt: null });
	members.push(members[0]);
	assert.throws(plan, /Duplicate or invalid member/);
	members.pop();
	members.push({ id: "u", kind: "user", level: "read" });
	assert.throws(plan, /Chosen person is inactive/);
});

test("stop a batch before advancing past bad data", async () => {
	const row = { seq: 4, run: "x", phase: "files_nodes", pending: [], plan: {}, offset: 0 };
	const db = {
		query: (table) => ({
			unique: async () => (table === "spaces_migration" ? row : {}),
			paginate: async () => ({ page: [{}], isDone: true }),
			withIndex: () => ({ unique: async () => ({}), paginate: async () => ({ page: [{ moveView: {} }] }) }),
		}),
		get: async () => null,
	};
	const batch = () => step._handler({ db }, { seq: 4, run: "x", size: 2 });
	await assert.rejects(batch, /Unexpected converted node/);
	row.phase = "files_trash_entries";
	await assert.rejects(batch, /Missing Trash node/);
	row.phase = "members";
	row.plan.members = [{}];
	await assert.rejects(batch, /Unexpected duplicate member/);
	row.phase = "files_nodes";
	row.pending = ["c"];
	row.kind = 2;
	await assert.rejects(batch, /Missing file/);
	db.get = async () => ({ _id: "c", restrictedScopeNodeId: "b" });
	await assert.rejects(batch, /Unfinished Move index/);
	assert.equal(row.seq, 4);
});

test("refuse a stale step and early cleanup without writing", async () => {
	const row = { seq: 4, run: "x", phase: "activities" };
	const ctx = { db: { query: () => ({ unique: async () => row }) } };
	await assert.rejects(step._handler(ctx, { seq: 3, run: "x", size: 10 }), /Stale migration step/);
	await assert.rejects(step._handler(ctx, { seq: 4, run: "x", size: 0 }), /Invalid batch size/);
	await assert.rejects(finish._handler(ctx, { seq: 4, run: "x" }), /Migration not finished/);
});

test("stop before writes on pending work and live public links", async () => {
	for (const table of ["spaces_migration", "files_pending_places", "files_share_links", "plugins_file_grant_jobs"]) {
		const ctx = { db: { query: (name) => ({ first: async () => (name === table ? {} : null) }) } };
		const reason = table === "spaces_migration" ? /Resume the saved run/ : new RegExp("Inspect " + table);
		await assert.rejects(start._handler(ctx, {}), reason);
	}
});

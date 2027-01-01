import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { prepare, review, fingerprint, packets } from "./plan.mjs";
import { is_allowed_timer } from "./queues.mjs";
import { convert_node, start, load, seal, step, finish, inventory } from "./migration.ts";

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

test("move 1,100 files across a restart without oversized checkpoint fields", async () => {
	const { data, file } = fixture();
	data.files_nodes.pop();
	for (let i = 0; i < 1100; i++) {
		const name = "f" + i;
		data.files_nodes.push({ ...file, _id: name, name, path: "/a/b/" + name, treePath: "/a/b/" + name + "/" });
	}
	// The first file went to Trash before the folder above it moved.
	Object.assign(data.files_nodes[2], {
		archiveOperationId: "t",
		path: "/older/b/f0",
		treePath: "/older/b/f0",
		archivedPath: "/older/b/f0",
	});
	const plan = prepare(data, choices(data));
	assert.ok(Object.keys(plan.chains).length <= 1024, "Convex rejects objects with more than 1024 keys");
	assert.deepEqual(plan.chains, {});
	// Force multiple load and cleanup pages with unrelated jobs.
	for (let i = 0; i < 101; i++) plan.jobs["j" + i] = "b";
	const { header, pages } = packets(data, plan);
	const records = new Map(),
		nodes = new Map(data.files_nodes.map((n) => [n._id, n]));
	let saved;
	const ctx = {
		meta: { getTransactionMetrics: async () => ({ bytesRead: { used: 0 } }) },
		db: {
			insert: async (table, value) => {
				if (table === "spaces_migration") saved = value;
				else records.set(value.key, { ...value, _id: value.key });
			},
			patch: async (table, id, fields) => {
				assert.equal(table, "spaces_migration");
				Object.assign(saved, fields);
			},
			replace: async (table, id, fields) => {
				assert.equal(table, "files_nodes");
				nodes.set(id, { ...fields, _id: id });
			},
			delete: async (table, id) => {
				if (table === "spaces_plan") records.delete(id);
				else saved = null;
			},
			query: (table) => ({
				first: async () => null,
				unique: async () => structuredClone(saved),
				withIndex: (_, filter) => ({
					first: async () => null,
					unique: async () => records.get(filter({ eq: (_, key) => key })),
					paginate: async () => ({ page: [], isDone: true }),
					take: async (n) => [...records.values()].slice(0, n),
				}),
				paginate: async ({ cursor, numItems }) => {
					const rows = table === "files_nodes" ? data.files_nodes : [];
					const end = Number(cursor) + numItems;
					return { page: rows.slice(Number(cursor), end), continueCursor: String(end), isDone: end >= rows.length };
				},
			}),
			get: async (_, id) => nodes.get(id),
		},
	};
	const next = () => ({ run: "x", seq: saved.seq });
	await start._handler(ctx, { run: "x", header });
	await assert.rejects(step._handler(ctx, { ...next(), size: 100 }), /Stale migration step/);
	await assert.rejects(load._handler(ctx, { ...next(), packet: pages[0] + " " }), /Changed plan page/);
	await load._handler(ctx, { ...next(), packet: pages[0] });
	saved = JSON.parse(JSON.stringify(saved));
	await assert.rejects(load._handler(ctx, { ...next(), seq: 0, packet: pages[0] }), /Stale plan page/);
	await assert.rejects(seal._handler(ctx, next()), /Incomplete plan/);
	for (const packet of packets(data, plan).pages.slice(saved.seq)) await load._handler(ctx, { ...next(), packet });
	await seal._handler(ctx, next());
	let restarted = false;
	while (saved.phase !== "done") {
		await step._handler(ctx, { ...next(), size: 100 });
		if (!restarted && saved.phase === "files_nodes" && saved.cursor === "500") {
			saved = JSON.parse(JSON.stringify(saved));
			restarted = true;
		}
	}
	assert.ok(restarted);
	for (const f of data.files_nodes.slice(2)) {
		const n = nodes.get(f._id);
		assert.equal(n.path, "/Recovered 01/" + f.name);
		assert.equal(n.ancestor1, "b");
		assert.equal(n.nameSpaceId, "b");
	}
	await finish._handler(ctx, next());
	assert.ok(saved);
	await finish._handler(ctx, next());
	assert.equal(records.size, 0);
	assert.equal(saved, null);
});

test("recover nested private roots and fill missing deep ancestors from the old parents", () => {
	const { data, folder } = fixture();
	data.files_nodes.pop();
	let parent = folder;
	const ancestors = ["a", "b"];
	for (let i = 3; i <= 16; i++) {
		const name = "p" + i;
		const path = parent.path + "/" + name;
		const child = {
			...folder,
			_id: name,
			name,
			parentId: parent._id,
			path,
			treePath: path + "/",
			pathDepth: i,
			isRestrictedScopeRoot: i === 4,
			restrictedScopeNodeId: i < 4 ? "b" : "p4",
		};
		ancestors.slice(0, 11).forEach((id, j) => (child["ancestor" + (j + 1)] = id));
		data.files_nodes.push(child);
		parent = child;
		ancestors.push(name);
	}
	const plan = prepare(data, choices(data, { order: ["b", "p4"] }));
	const result = convert_node(parent, plan);
	assert.equal(result.ancestor1, "p4");
	assert.equal(result.ancestor11, "p14");
	assert.equal(result.pathDepth, 13);
	assert.equal(result.nameSpaceId, "p4");
	assert.ok(result.path.startsWith("/Recovered 02/p5/"));
});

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
	folder.archivedPath = folder.path;
	data.files_trash_entries = [{ nodeId: "b" }];
	const plan = prepare(data, choices(data));
	assert.equal(convert_node(folder, plan).archivedPath, "/Recovered 01");
	const state = { seq: 0, run: "x", phase: "files_nodes", pending: [], sizes: { moves: 1 } };
	const inserted = [];
	const db = {
		query: () => ({
			unique: async () => state,
			withIndex: () => ({ unique: async () => ({ value: plan.moves.b }) }),
			paginate: async () => ({ page: [folder], isDone: true }),
		}),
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
	const row = { seq: 4, run: "x", phase: "files_nodes", pending: [], sizes: {}, offset: 0 };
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
	row.sizes.members = 1;
	const query = db.query;
	db.query = (table) => (table === "spaces_plan" ? { withIndex: () => ({ unique: async () => null }) } : query(table));
	await assert.rejects(batch, /Missing plan row/);
	db.query = query;
	await assert.rejects(batch, /Unexpected duplicate member/);
	row.phase = "files_nodes";
	row.pending = ["c"];
	row.kind = 2;
	await assert.rejects(batch, /Missing file/);
	db.get = async () => ({ _id: "c", restrictedScopeNodeId: null });
	await assert.rejects(batch, /Missing file space/);
	db.get = async () => ({ _id: "c", restrictedScopeNodeId: "b" });
	await assert.rejects(batch, /Unfinished Move index/);
	row.kind = 0;
	db.query = (table) =>
		table === "files_metadata_docs"
			? {
					withIndex: () => ({
						paginate: async () => ({ page: [{ docKind: "field", fieldPath: "a", parentId: "old" }], isDone: true }),
					}),
				}
			: table === "files_metadata_catalog"
				? { withIndex: () => ({ unique: async () => null }) }
				: query(table);
	await assert.rejects(batch, /Missing metadata count/);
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
	await assert.rejects(inventory._handler({}, { table: "unknown" }), /Unknown inventory table/);
	const db = { query: () => ({ first: async () => null, withIndex: () => ({ first: async () => ({}) }) }) };
	await assert.rejects(start._handler({ db }, {}), /Unexpected saved plan/);
	for (const table of ["spaces_migration", "files_pending_places", "files_share_links", "plugins_file_grant_jobs"]) {
		const ctx = { db: { query: (name) => ({ first: async () => (name === table ? {} : null) }) } };
		const reason = table === "spaces_migration" ? /Resume the saved run/ : new RegExp("Inspect " + table);
		await assert.rejects(start._handler(ctx, {}), reason);
	}
});

test("cut the ancestors of Trash at its private folder after a folder above moved", () => {
	const { data, root, folder, file } = fixture();
	const x = {
		...root,
		_id: "x",
		parentId: "a",
		ancestor1: "a",
		name: "x",
		path: "/a/x",
		treePath: "/a/x/",
		pathDepth: 2,
	};
	const trash = { archiveOperationId: "t" };
	// The private folder went to Trash as /x/b. Then x moved into /a.
	Object.assign(folder, trash, {
		parentId: "x",
		ancestor1: "x",
		path: "/x/b",
		treePath: "/x/b/",
		archivedPath: "/x/b",
	});
	Object.assign(file, trash, { ancestor1: "x", path: "/x/b/c", treePath: "/x/b/c", archivedPath: "/x/b/c" });
	data.files_nodes.push(x);
	let plan = prepare(data, choices(data));
	assert.equal(convert_node(folder, plan).ancestor1, undefined);
	assert.equal(convert_node(file, plan).ancestor1, "b");
	assert.equal(convert_node(file, plan).ancestor2, undefined);

	// The other way round. It went to Trash as /a/x/b, then x moved to the root.
	Object.assign(x, { parentId: "root", ancestor1: undefined, path: "/x", treePath: "/x/", pathDepth: 1 });
	Object.assign(folder, {
		ancestor1: "a",
		ancestor2: "x",
		path: "/a/x/b",
		treePath: "/a/x/b/",
		archivedPath: "/a/x/b",
		pathDepth: 3,
	});
	const inner = {
		...folder,
		_id: "d",
		parentId: "b",
		name: "d",
		path: "/a/x/b/d",
		treePath: "/a/x/b/d/",
		archivedPath: "/a/x/b/d",
		ancestor3: "b",
		pathDepth: 4,
		isRestrictedScopeRoot: false,
	};
	Object.assign(file, {
		parentId: "d",
		ancestor1: "a",
		ancestor2: "x",
		ancestor3: "b",
		ancestor4: "d",
		path: "/a/x/b/d/c",
		treePath: "/a/x/b/d/c",
		archivedPath: "/a/x/b/d/c",
		pathDepth: 5,
	});
	data.files_nodes.push(inner);
	plan = prepare(data, choices(data));
	assert.equal(convert_node(file, plan).ancestor1, "b");
	assert.equal(convert_node(file, plan).ancestor2, "d");
	assert.equal(convert_node(file, plan).ancestor3, undefined);
});

test("give Trash with an older path the place its current parents give it", () => {
	const { data, root, folder, file } = fixture();
	// c went to Trash in /x/b. Then x moved to /a, so b is now /a/b and c still says /x/b/c.
	const before = {
		archiveOperationId: "t",
		path: "/x/b/c",
		treePath: "/x/b/c",
		archivedPath: "/x/b/c",
		ancestor1: "x",
		pathDepth: 3,
	};
	Object.assign(file, before);
	const plan = prepare(data, choices(data));
	const next = convert_node(file, plan);
	assert.equal(next.path, "/Recovered 01/c");
	assert.equal(next.treePath, "/Recovered 01/c");
	assert.equal(next.archivedPath, "/Recovered 01/c");
	assert.equal(next.pathDepth, 2);
	assert.equal(next.ancestor1, "b");
	assert.equal(next.ancestor2, undefined);
});

test("name the item when the tree is wrong", () => {
	const { data, file } = fixture();
	file.name = "different";
	assert.throws(() => prepare(data, choices(data)), /Wrong parent path: c$/);
});

test("accept every kind of approved loss and its lower grants", () => {
	const { data, root } = fixture();
	root.extendedScopeNodeId = "a";
	const grant = {
		workspaceId: "ws",
		organizationId: "org",
		resourceKind: "file",
		resourceId: "a",
		principalKind: "service_account",
		serviceAccountId: "s",
	};
	data.access_control_permission_grants.push(
		{ ...grant, _id: "g1", permission: "content.read" },
		{ ...grant, _id: "g2", permission: "content.write" },
	);
	const loss = { kind: "service_account", root: "a", who: createHash("sha256").update("s").digest("hex").slice(0, 10) };
	const plan = (level) => prepare(data, choices(data, { order: ["a", "b"], losses: [{ ...loss, level }] }));
	assert.throws(() => plan("View"), /Unlisted dropped grant/);
	assert.doesNotThrow(() => plan("Edit"));
});

test("do not save parents that the stored ancestors already give", async () => {
	const { data } = fixture();
	const db = { query: () => ({ paginate: async () => ({ page: data.files_nodes, isDone: true }) }) };
	const ctx = { db, meta: { getTransactionMetrics: async () => ({}) } };
	data.files_nodes = (await inventory._handler(ctx, { table: "files_nodes", cursor: null })).rows;
	assert.deepEqual(prepare(data, choices(data)).chains, {});
});

test("only the two waiting cleanup timers may stay open during the switch", () => {
	const allowed = (component, udfPath, type) => is_allowed_timer(component, { udfPath, state: { type } });
	assert.equal(allowed("", "ai_chat_files.js:expire_bash_invocation_result", "pending"), true);
	assert.equal(allowed("", "ai_chat_files.js:expire_bash_invocation_result", "inProgress"), false);
	assert.equal(allowed("", "plugins_service_grant_requests.js:cleanup", "pending"), true);
	assert.equal(allowed("", "plugins_service_grant_requests.js:cleanup", "inProgress"), false);
	assert.equal(allowed("", "ai_chat_files.js:expire_browser_invocation_result", "pending"), false);
	assert.equal(allowed("r2", "ai_chat_files.js:expire_bash_invocation_result", "pending"), false);
});

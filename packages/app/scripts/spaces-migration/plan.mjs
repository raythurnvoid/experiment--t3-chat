// The operator reads only placement and access data from the closed deployment.
// Keep this independent of the export converter used in the rehearsal.
import { createHash } from "node:crypto";

export const tables = [
	"files_nodes",
	"organizations",
	"organizations_workspaces_users",
	"organizations_membership_lifetimes",
	"access_control_service_accounts",
	"access_control_permission_grants",
	"users",
	"activities",
	"files_access_versions",
	"files_write_policy_runs",
	"files_trash_entries",
	"files_trash_requests",
];

export function check(ok, reason, id) {
	if (!ok) throw Error(id ? reason + ": " + id : reason);
}

export function fingerprint(value) {
	return createHash("sha256")
		.update(
			JSON.stringify(value, (_, v) =>
				v && typeof v === "object" && !Array.isArray(v)
					? Object.fromEntries(
							Object.keys(v)
								.sort()
								.map((k) => [k, v[k]]),
						)
					: v,
			),
		)
		.digest("hex");
}

export function review(data) {
	const boundaries = data.files_nodes.filter((n) => n.isRestrictedScopeRoot || n.extendedScopeNodeId === n._id);
	const grants = data.access_control_permission_grants.filter((g) => g.resourceKind === "file");
	const sort = (rows) => rows.slice().sort((a, b) => (a._id < b._id ? -1 : a._id === b._id ? 0 : 1));
	return fingerprint([
		sort(boundaries),
		sort(grants),
		sort(data.access_control_service_accounts),
		sort(data.organizations_membership_lifetimes),
		sort(data.organizations_workspaces_users),
		sort(data.organizations),
		sort(data.users),
	]);
}

export function prepare(data, decisions) {
	const index = (rows) => new Map(rows.map((row) => [row._id, row]));
	const nodes = index(data.files_nodes);
	const trashed = new Set();
	for (const { nodeId } of data.files_trash_entries) {
		check(nodes.has(nodeId), "Missing Trash node", nodeId);
		check(!trashed.has(nodeId), "Duplicate Trash entry", nodeId);
		trashed.add(nodeId);
	}
	const active = data.activities.filter((a) => a.finishedAt == null);
	check(
		!active.length && data.files_trash_requests.every((r) => r.status === "finished"),
		"Finish activities and Trash first",
	);
	const policy = new Set(
		data.activities.filter((a) => a.source.kind === "files_write_policy_run").map((a) => a.source.id),
	);
	check(
		data.files_write_policy_runs.every((r) => policy.has(r._id)),
		"Unmatched protection run",
	);
	check(!data.access_control_service_accounts.some((a) => a.role !== undefined), "Resolve service account role");
	check(decisions.review === review(data), "Review changed access or sharing decisions");
	const roots = data.files_nodes.filter((n) => n.isRestrictedScopeRoot || n.extendedScopeNodeId === n._id);
	check(
		decisions.approval ===
			fingerprint({
				review: decisions.review,
				order: decisions.order,
				private: decisions.private,
				dropFileShares: decisions.dropFileShares,
				losses: decisions.losses,
				redundantGrants: decisions.redundantGrants,
				url: decisions.url,
			}),
		"Changed approved choices",
	);
	check(
		roots.length === decisions.order.length &&
			new Set(decisions.order).size === roots.length &&
			roots.every((n) => decisions.order.includes(n._id)),
		"Unreviewed sharing boundary",
	);
	const chosen = new Map(decisions.private.map((d) => [d.nodeId, d.members]));
	check(chosen.size === decisions.private.length, "Duplicate private folder");
	for (const id of chosen.keys()) {
		const n = nodes.get(id);
		check(
			n &&
				n.parentId === "root" &&
				n.kind === "folder" &&
				n.archiveOperationId === null &&
				!n.isRestrictedScopeRoot &&
				n.extendedScopeNodeId === id,
			"Invalid private folder choice",
		);
	}
	for (const id of decisions.dropFileShares) {
		const n = nodes.get(id);
		check(
			n?.kind === "file" &&
				n.extendedScopeNodeId === id &&
				decisions.losses.some((loss) => loss.root === id && loss.kind !== "plugin_pair"),
			"Unknown single-file loss",
		);
	}
	for (const loss of decisions.losses) {
		// A folder that is private today keeps its people. Only added people and plugin choices can go.
		check(
			loss.kind === "plugin_pair"
				? chosen.has(loss.root)
				: ["user", "service_account"].includes(loss.kind) &&
						decisions.order.includes(loss.root) &&
						!nodes.get(loss.root).isRestrictedScopeRoot,
			"Unapproved loss",
			loss.root,
		);
	}
	const paths = new Set();
	const moves = {};
	const spaces = {};
	for (const n of nodes.values()) {
		check(!n.moveCohortId && !n.scopeOpId, "Finish Move or sharing job", n._id);
		if (n.archiveOperationId !== null) continue;
		const key = n.workspaceId + n.path;
		check(!paths.has(key), "Duplicate live path", n._id);
		paths.add(key);
	}
	for (const [i, id] of decisions.order.entries()) {
		const n = nodes.get(id);
		if (!n.isRestrictedScopeRoot && !chosen.has(id)) continue;
		check(n.kind === "folder", "Private file needs a decision", id);
		spaces[n.workspaceId] = (spaces[n.workspaceId] ?? 0) + 1;
		if (n.parentId === "root") continue;
		const label = "Recovered " + String(i + 1).padStart(2, "0");
		let name = label;
		for (let suffix = 2; paths.has(n.workspaceId + "/" + name); suffix++) name = label + "-" + suffix;
		paths.add(n.workspaceId + "/" + name);
		moves[id] = {
			name,
			tree: n.treePath,
			depth: n.pathDepth,
			archived: n.archivedPath ?? n.path,
			hasEntry: trashed.has(id),
		};
	}

	// Walk parent IDs even for Trash. Path prefixes alone can match an unrelated deleted tree.
	const promoted = [];
	const chains = {};
	const places = {};
	const targets = new Map();
	const seen = new Set();
	for (const n of nodes.values()) {
		let p = n;
		let space = null;
		const chain = [];
		let depth = 1;
		while (true) {
			if (!space && (p.isRestrictedScopeRoot || chosen.has(p._id))) space = p._id;
			if (p.parentId === "root") break;
			const parent = nodes.get(p.parentId);
			check(
				parent &&
					parent.workspaceId === n.workspaceId &&
					parent.organizationId === n.organizationId &&
					parent.kind === "folder" &&
					!chain.includes(parent._id),
				"Broken parent chain",
				n._id,
			);
			chain.push(parent._id);
			depth++;
			if (n.archiveOperationId === null) check(p.path === parent.path + "/" + p.name, "Wrong parent path", p._id);
			p = parent;
		}
		if (n.archiveOperationId === null)
			check(depth === n.pathDepth && p.path === "/" + p.name, "Invalid live path", n._id);
		if (space !== n.restrictedScopeNodeId) {
			check(chosen.has(space) && n.restrictedScopeNodeId === null, "Unexpected change of scope", n._id);
		}
		// Trash can keep the old ancestor even after its parent moved.
		if (n.restrictedScopeNodeId === null && n._id !== space && (chosen.has(n.ancestor1) ? n.ancestor1 : null) !== space)
			promoted.push([n._id, space]);
		const move = moves[space];
		if (move) {
			// Start at the private folder. Trash can have more or fewer folders above it than its old path says.
			const inside = space === n._id ? [] : chain.reverse().slice(chain.indexOf(space));
			if (!n.treePath.startsWith(move.tree)) {
				check(n.archiveOperationId !== null, "Moved branch has an inconsistent path", n._id);
				// Trash keeps its old path when a folder above it moves. Use the folders that hold it now.
				const names = [...inside.slice(1), n._id].map((id) => nodes.get(id).name);
				places[n._id] = ["", move.name, ...names].join("/");
			}
			if (n.ancestor1 || n.archiveOperationId === null) {
				const parents = inside.slice(0, 11);
				// Only deep paths and stale Trash ancestors need extra parent IDs.
				if (Array.from({ length: 11 }, (_, i) => n["ancestor" + (move.depth + i)]).some((id, i) => id !== parents[i]))
					chains[n._id] = parents;
			}
		}
		if (n.archiveOperationId === null) {
			const path = move ? "/" + move.name + (space === n._id ? "" : "/" + n.path.slice(move.tree.length)) : n.path;
			check(!seen.has(n.workspaceId + path), "Recovered path collision", n._id);
			seen.add(n.workspaceId + path);
		}
		targets.set(n._id, space);
	}
	const jobs = {};
	for (const a of data.activities) {
		if (!a.feedVisible || a.visibility !== "shared" || !a.targets.length) continue;
		const space = targets.get(a.targets[0].id);
		if (space !== undefined && a.targets.every((t) => nodes.get(t.id)?.path === t.path && targets.get(t.id) === space))
			jobs[a._id] = space;
	}

	const owners = index(data.organizations);
	const accounts = index(data.access_control_service_accounts);
	const users = index(data.users);
	const memberships = index(data.organizations_workspaces_users);
	const lives = new Map(
		data.organizations_membership_lifetimes.filter((l) => l.active).map((l) => [l.workspaceId + l.userId, l]),
	);
	const members = [];
	const counts = {};
	const levels = ["read", "write", "manage"];
	const permissions = ["content.read", "content.write", "content.permissions.manage"];
	const grants = Map.groupBy(
		data.access_control_permission_grants.filter((g) => g.resourceKind === "file"),
		(g) => g.resourceId,
	);
	for (const [id, rows] of grants) {
		const root = nodes.get(id);
		check(
			decisions.order.includes(id) &&
				rows.every(
					(g) =>
						g.workspaceId === root.workspaceId &&
						g.organizationId === root.organizationId &&
						["user", "service_account"].includes(g.principalKind) &&
						permissions.includes(g.permission),
				),
			"Unknown file grant",
			id,
		);
	}
	for (const root of roots) {
		const { organizationId, workspaceId, _id: spaceId } = root;
		const explicit = chosen.get(spaceId);
		if (!root.isRestrictedScopeRoot) {
			for (const grant of grants.get(spaceId) ?? []) {
				const id = grant.userId ?? grant.serviceAccountId;
				if (id === owners.get(organizationId)?.ownerUserId) continue;
				const level = permissions.indexOf(grant.permission);
				if (explicit?.some((m) => m.id === id && levels.indexOf(m.level) >= level)) continue;
				const who = createHash("sha256").update(id).digest("hex").slice(0, 10);
				check(
					decisions.redundantGrants?.includes(grant._id) ||
						decisions.losses.some(
							(l) =>
								l.root === spaceId &&
								l.kind === grant.principalKind &&
								l.who === who &&
								// One loss also covers the lower grants of the same person or account.
								["View", "Edit", "Manage"].indexOf(l.level) >= level,
						),
					"Unlisted dropped grant",
					grant._id,
				);
			}
		}
		if (!explicit && !root.isRestrictedScopeRoot) continue;
		const groups = Map.groupBy(grants.get(spaceId) ?? [], (g) => g.userId ?? g.serviceAccountId);
		const candidates =
			explicit ??
			Array.from(groups, ([id, rows]) => {
				const level = Math.max(...rows.map((g) => permissions.indexOf(g.permission)));
				const complete = permissions.slice(0, level + 1).every((p) => rows.some((g) => g.permission === p));
				return { id, kind: rows[0].principalKind, level: complete ? levels[level] : null };
			});
		const added = new Set();
		for (const { id, kind, level } of candidates) {
			if (id === owners.get(organizationId)?.ownerUserId || !level) continue;
			check(!added.has(id) && levels.includes(level), "Duplicate or invalid member");
			added.add(id);
			const principal = { kind, id };
			if (kind === "user") {
				const l = lives.get(workspaceId + id);
				const m = memberships.get(l?.membershipId);
				if (
					!m?.active ||
					m.pendingOrganizationRemoval ||
					m.userId !== id ||
					m.workspaceId !== workspaceId ||
					!users.has(id) ||
					users.get(id).deletedAt != null ||
					(!explicit && l.lifetime > 1 && groups.get(id).some((g) => g._creationTime <= m._creationTime))
				) {
					check(!explicit, "Chosen person is inactive");
					continue;
				}
				principal.lifetime = l.lifetime;
				counts[l._id] = (counts[l._id] ?? 0) + 1;
			} else {
				const a = accounts.get(id);
				if (kind !== "service_account" || a?.workspaceId !== workspaceId || a.revokedAt !== null) {
					check(!explicit, "Chosen account is inactive");
					continue;
				}
			}
			members.push({ organizationId, workspaceId, spaceId, principal, level });
		}
	}
	const missing = Object.keys(spaces)
		.filter((w) => !data.files_access_versions.some((v) => v.workspaceId === w))
		.map((workspaceId) => ({
			workspaceId,
			organizationId: roots.find((n) => n.workspaceId === workspaceId).organizationId,
			revision: 2,
			spaceCount: spaces[workspaceId],
		}));
	return {
		moves,
		chains,
		places,
		chosen: [...chosen.keys()],
		promoted: Object.fromEntries(promoted),
		members,
		counts,
		spaces,
		missing,
		jobs,
	};
}

// Each packet authenticates the next one. A restarted operator can reproduce all
// packets from the still frozen input until the last packet seals the plan.
export function packets(data, plan) {
	const rows = [];
	for (const [kind, values] of Object.entries(plan)) {
		if (kind === "chosen") {
			for (const id of values) rows.push(["chosen:" + id, true]);
		} else {
			for (const [id, value] of Object.entries(values)) rows.push([kind + ":" + id, value]);
		}
	}
	const input = fingerprint(data);
	const pages = [];
	let hash = input;
	for (let end = rows.length; end > 0; end -= 100) {
		const packet = JSON.stringify({ rows: rows.slice(Math.max(0, end - 100), end), next: hash });
		pages.unshift(packet);
		hash = createHash("sha256").update(packet).digest("hex");
	}
	return { header: { input, hash, count: rows.length }, pages };
}

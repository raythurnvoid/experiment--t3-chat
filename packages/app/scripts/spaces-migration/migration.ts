// Only the closed deployment registers this module. Never run the app's normal write
// hooks on these rows. They rebuild overlays and advance the access clocks again.
import { internalMutationGeneric as mutation, internalQueryGeneric as query } from "convex/server";
import type { GenericDataModel, GenericMutationCtx, GenericDatabaseReader } from "convex/server";
import type { DataModel } from "../../convex/_generated/dataModel.js";
import { v } from "convex/values";
import { files_sort_text_key } from "../../shared/files-sort.ts";
import { files_metadata_catalog_lower } from "../../shared/files-metadata.ts";

type Context = GenericMutationCtx<GenericDataModel>;
// This deployment accepts both generations of each row. Neither app model alone fits.
type Row = Record<string, any>;
type Reader = GenericDatabaseReader<DataModel>;
const empty = [
	"files_saved_places",
	"files_pending_places",
	"files_pending_plain_text_chunks",
	"files_subtree_ops",
	"files_subtree_op_nodes",
	"files_subtree_op_path_jobs",
	"files_index_runs",
	"files_index_tickets",
	"files_index_candidates",
	"files_move_slot_claims",
	"files_metadata_catalog_deltas",
	"files_metadata_catalog_compactors",
	"files_pending_overlay_jobs",
	"plugins_file_grant_jobs",
	"files_transfer_moves",
	"files_share_links",
	"files_space_members",
];
const fields: Record<string, string> = {
	files_nodes:
		"organizationId workspaceId kind parentId name path treePath archivedPath archiveOperationId pathDepth ancestor1 ancestor2 ancestor3 ancestor4 ancestor5 ancestor6 ancestor7 ancestor8 ancestor9 ancestor10 ancestor11 ancestor12 restrictedScopeNodeId isRestrictedScopeRoot extendedScopeNodeId moveCohortId scopeOpId",
	organizations: "ownerUserId",
	organizations_workspaces_users: "organizationId workspaceId userId active pendingOrganizationRemoval",
	organizations_membership_lifetimes: "organizationId workspaceId userId active membershipId lifetime",
	access_control_service_accounts: "organizationId workspaceId revokedAt role",
	access_control_permission_grants:
		"organizationId workspaceId resourceKind resourceId principalKind role userId serviceAccountId permission",
	users: "deletedAt",
	activities: "finishedAt targets feedVisible visibility source",
	files_access_versions: "organizationId workspaceId revision",
	files_write_policy_runs: "cursor",
	files_trash_entries: "nodeId",
	files_trash_requests: "status",
};

export const inventory = query({
	args: { table: v.string(), cursor: v.union(v.null(), v.string()) },
	handler: async (ctx, { table, cursor }) => {
		if (!Object.hasOwn(fields, table)) throw Error("Unknown inventory table");
		const keys = ["_id", "_creationTime", ...fields[table]!.split(" ")];
		const page = await ctx.db.query(table).paginate({ cursor, numItems: 1000, maximumBytesRead: 4 << 20 });
		const rows = page.page.map((row) =>
			Object.fromEntries(keys.filter((k) => row[k] !== undefined).map((k) => [k, row[k]])),
		);
		return { rows, next: page.isDone ? null : page.continueCursor, metrics: await ctx.meta.getTransactionMetrics() };
	},
});

export const status = query({
	args: {},
	handler: async (ctx) => {
		const run = await ctx.db.query("spaces_migration").unique();
		if (!run) return null;
		return { run: run.run, seq: run.seq, phase: run.phase, header: run.header };
	},
});

const phases = [
	"activities",
	"files_write_policy_runs",
	"files_nodes",
	"files_trash_entries",
	"members",
	"organizations_membership_lifetimes",
	"files_access_versions",
	"missing",
	"access_control_permission_grants",
	"files_share_rows",
];

const runArgs = { run: v.string(), seq: v.number() };
export const start = mutation({
	args: { run: v.string(), header: v.object({ input: v.string(), hash: v.string(), count: v.number() }) },
	handler: async (ctx, { run, header }) => {
		if (await ctx.db.query("spaces_migration").first()) throw Error("Resume the saved run");
		for (const table of empty) if (await ctx.db.query(table).first()) throw Error("Inspect " + table);
		if (await ctx.db.query("spaces_plan").withIndex("by_key").first()) throw Error("Unexpected saved plan");
		await ctx.db.insert("spaces_migration", {
			run,
			header,
			next: header.hash,
			loaded: 0,
			sizes: {},
			seq: 0,
			phase: "load",
			cursor: null,
			pending: [],
			offset: 0,
		});
	},
});

export const load = mutation({
	args: { ...runArgs, packet: v.string() },
	handler: async (ctx, { run, seq, packet }) => {
		const s = await ctx.db.query("spaces_migration").unique();
		if (!s || s.run !== run || s.seq !== seq || s.phase !== "load") throw Error("Stale plan page");
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(packet));
		const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
		if (hash !== s.next) throw Error("Changed plan page");
		const { rows, next } = JSON.parse(packet);
		for (const [key, value] of rows) {
			const kind = key.split(":")[0];
			s.sizes[kind] = (s.sizes[kind] ?? 0) + 1;
			await ctx.db.insert("spaces_plan", { key, value });
		}
		await ctx.db.patch("spaces_migration", s._id, {
			seq: seq + 1,
			loaded: s.loaded + rows.length,
			sizes: s.sizes,
			next,
		});
		return { seq: seq + 1, metrics: await ctx.meta.getTransactionMetrics() };
	},
});

export const seal = mutation({
	args: runArgs,
	handler: async (ctx, { run, seq }) => {
		const s = await ctx.db.query("spaces_migration").unique();
		if (
			!s ||
			s.run !== run ||
			s.seq !== seq ||
			s.phase !== "load" ||
			s.loaded !== s.header.count ||
			s.next !== s.header.input
		)
			throw Error("Incomplete plan");
		await ctx.db.patch("spaces_migration", s._id, { seq: seq + 1, phase: phases[0] });
	},
});

// Only fetch the keys used by this transaction.
async function readPlan(ctx: Context, s: Row, rows: Row[]) {
	const plan: Row = { chosen: [], moves: {}, promoted: {}, chains: {}, places: {}, counts: {}, spaces: {}, jobs: {} };
	const keys = new Map<string, [string, string]>();
	function want(kind: string, id: string) {
		if (id && s.sizes[kind]) keys.set(kind + ":" + id, [kind, id]);
	}
	for (const n of rows) {
		if (s.phase === "files_nodes") {
			want("moves", n.restrictedScopeNodeId);
			if (!n.restrictedScopeNodeId) want("chosen", n.ancestor1 ?? n._id);
			want("promoted", n._id);
			want("chains", n._id);
			want("places", n._id);
		} else if (s.phase === "activities") want("jobs", n._id);
		else if (s.phase === "files_trash_entries") want("moves", n.nodeId);
		else if (s.phase === "organizations_membership_lifetimes") want("counts", n._id);
		else if (s.phase === "files_access_versions") want("spaces", n.workspaceId);
	}
	await Promise.all(
		Array.from(keys, async ([key, [kind, id]]) => {
			const row = await entry(ctx, key);
			if (!row) return;
			if (kind === "chosen") plan.chosen.push(id);
			else plan[kind][id] = row.value;
		}),
	);
	return plan;
}

function entry(ctx: Context, key: string) {
	return ctx.db
		.query("spaces_plan")
		.withIndex("by_key", (q) => q.eq("key", key))
		.unique();
}

function scope(n: Row, plan: Row) {
	if (Object.hasOwn(plan.promoted, n._id)) return plan.promoted[n._id];
	if (plan.chosen.includes(n._id)) return n._id;
	if (plan.chosen.includes(n.ancestor1) && n.restrictedScopeNodeId === null) return n.ancestor1;
	return n.restrictedScopeNodeId;
}

export function convert_node(n: Row, plan: Row) {
	const space = scope(n, plan);
	const root = n._id === space;
	const next = { ...n, isRestrictedScopeRoot: root, restrictedScopeNodeId: space } as Row;
	if (space !== n.restrictedScopeNodeId) delete next.isPublic;
	if (space && !root) next.nameSpaceId = space;
	const move = plan.moves[space];
	if (move) {
		const prefix = "/" + move.name;
		const place = plan.places[n._id];
		next.pathDepth -= move.depth - 1;
		if (place) {
			// This item in Trash has an old path from outside the folder. The plan has its present place.
			next.path = place;
			next.treePath = n.kind === "folder" ? place + "/" : place;
			next.pathDepth = place.split("/").length - 1;
			if (n.archivedPath !== undefined) next.archivedPath = place;
		} else if (root) {
			next.name = move.name;
			next.sortName = files_sort_text_key(move.name);
			next.parentId = "root";
			next.path = prefix;
			next.treePath = prefix + "/";
			if (n.archivedPath !== undefined) next.archivedPath = prefix;
		} else {
			next.path = prefix + "/" + n.path.slice(move.tree.length);
			next.treePath = prefix + "/" + n.treePath.slice(move.tree.length);
			if (n.archivedPath?.startsWith(move.archived + "/"))
				next.archivedPath = prefix + n.archivedPath.slice(move.archived.length);
		}
		if (n.ancestor1 || n.archiveOperationId === null) {
			for (let i = 1; i <= 11; i++) {
				const chain = plan.chains[n._id];
				const ancestor = chain ? chain[i - 1] : n["ancestor" + (i + move.depth - 1)];
				if (ancestor) next["ancestor" + i] = ancestor;
				else delete next["ancestor" + i];
			}
		}
	}
	for (const key of [
		"ancestor12",
		"parentScopeNodeId",
		"scopeOpId",
		"extendedScopeNodeId",
		"parentExtendedScopeNodeId",
	])
		delete next[key];
	return next;
}

async function adjust(ctx: Context, doc: Row, delta: number) {
	const { organizationId, workspaceId, parentId, fieldPath } = doc;
	const family = doc.isRestrictedScopeRoot ? "parent_restricted" : "parent";
	const fieldPathLower = files_metadata_catalog_lower(fieldPath);
	const table = "files_metadata_catalog";
	const current = await (ctx.db as Reader)
		.query(table)
		.withIndex("by_org_ws_family_parent_lower_field_value", (q) =>
			q
				.eq("organizationId", organizationId)
				.eq("workspaceId", workspaceId)
				.eq("moveView.cohortId", undefined)
				.eq("moveView.view", undefined)
				.eq("family", family)
				.eq("parentId", parentId)
				.eq("fieldPathLower", fieldPathLower)
				.eq("fieldPath", fieldPath)
				.eq("stringValue", undefined),
		)
		.unique();
	const count = (current?.count ?? 0) + delta;
	if (count < 0) throw Error("Missing metadata count");
	if (!current)
		await ctx.db.insert(table, { organizationId, workspaceId, parentId, fieldPath, fieldPathLower, family, count });
	else if (!count) await ctx.db.delete(table, current._id);
	else await ctx.db.patch(table, current._id, { count });
}

async function patch(ctx: Context, table: string, row: Row, changes: Row) {
	if (Object.keys(changes).some((key) => changes[key] !== row[key])) await ctx.db.patch(table, row._id, changes);
}

const indexes = ["files_metadata_docs", "files_updated_by_docs", "files_plain_text_chunks"] as const;

// A file can span many transactions. Keep its three stable index ranges in the same checkpoint.
async function copies(ctx: Context, state: Row, budget: number) {
	const roots = new Map<string, { moved: boolean; chosen: boolean }>();
	for (let files = 0; state.pending.length && budget > 0 && files < 20; files++) {
		const n = await (ctx.db as Reader).get("files_nodes", state.pending[0]);
		if (!n) throw Error("Missing file");
		const {
			organizationId,
			workspaceId,
			parentId,
			isRestrictedScopeRoot,
			name,
			sortName,
			treePath,
			restrictedScopeNodeId,
		} = n;
		const place = { parentId, isRestrictedScopeRoot, name, sortName };
		if (!restrictedScopeNodeId) throw Error("Missing file space");
		let root = roots.get(restrictedScopeNodeId);
		if (!root) {
			const moved = !!(await entry(ctx, "moves:" + restrictedScopeNodeId));
			root = { moved, chosen: !moved && !!(await entry(ctx, "chosen:" + restrictedScopeNodeId)) };
			roots.set(restrictedScopeNodeId, root);
		}
		for (; state.kind < indexes.length; state.kind++) {
			const table = indexes[state.kind]!;
			if (state.kind < 2 && !root.moved && !root.chosen) continue;
			if (state.kind === 1 && !root.moved && !isRestrictedScopeRoot) continue;
			const reader = ctx.db as Reader;
			const range =
				table === "files_updated_by_docs"
					? reader.query(table).withIndex("by_fileNode", (q) => q.eq("fileNodeId", n._id))
					: table === "files_metadata_docs"
						? reader
								.query(table)
								.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
									q
										.eq("organizationId", organizationId)
										.eq("workspaceId", workspaceId)
										.eq("sourceKind", "committed")
										.eq("fileNodeId", n._id),
								)
						: reader
								.query(table)
								.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
									q
										.eq("organizationId", organizationId)
										.eq("workspaceId", workspaceId)
										.eq("sourceKind", "committed")
										.eq("fileNodeId", n._id),
								);
			const result = await range.paginate({ cursor: state.inner, numItems: budget, maximumBytesRead: 4 << 20 });
			const writes: Promise<void>[] = [];
			for (const d of result.page as Row[]) {
				if (d.moveView) throw Error("Unfinished Move index");
				const changes: Row =
					state.kind === 0 ? { treePath, restrictedScopeNodeId } : state.kind === 1 ? place : { restrictedScopeNodeId };
				if (state.kind === 0 && (d.docKind === "field" || d.sortName !== undefined)) {
					Object.assign(changes, place);
					if (
						d.docKind === "field" &&
						d.archiveOperationId == null &&
						(d.parentId !== parentId || d.isRestrictedScopeRoot !== isRestrictedScopeRoot)
					) {
						await adjust(ctx, d, -1);
						await adjust(ctx, { ...d, ...place }, 1);
					}
				}
				writes.push(patch(ctx, table, d, changes));
			}
			await Promise.all(writes);
			state.inner = result.isDone ? null : result.continueCursor;
			budget -= result.page.length;
			if (!result.isDone) return;
			if (budget <= 0 || (await ctx.meta.getTransactionMetrics()).bytesRead.used > 6 << 20) {
				state.kind++;
				return;
			}
		}
		state.pending.shift();
		state.kind = 0;
	}
}

async function apply(ctx: Context, table: string, row: Row, plan: Row) {
	const id = row._id;
	switch (table) {
		case "activities": {
			const changes: Row = {};
			if (row.source.kind !== "plugin_run" || row.source.event === "files.upload.completed")
				changes.startedByUserId = row.userId;
			if (Object.hasOwn(plan.jobs, id)) changes.spaceId = plan.jobs[id];
			return patch(ctx, table, row, changes);
		}
		case "files_write_policy_runs":
			return patch(ctx, table, row, { cursor: null, unpublishedProgress: undefined });
		case "files_nodes": {
			if (row.extendedScopeNodeId === undefined) throw Error("Unexpected converted node");
			const updated = convert_node(row, plan);
			delete updated._id;
			delete updated._creationTime;
			await ctx.db.replace(table, id, updated);
			if (plan.moves[id] && !plan.moves[id].hasEntry && row.archiveOperationId !== null) {
				const { organizationId, workspaceId, archiveOperationId } = row;
				const order = Array.from(String(archiveOperationId), (c) => String.fromCharCode(127 - c.charCodeAt(0))).join(
					"",
				);
				await ctx.db.insert("files_trash_entries", {
					organizationId,
					workspaceId,
					archiveOperationId,
					order,
					nodeId: id,
					parentId: "root",
					archivedPath: updated.path,
					spaceId: id,
				});
			}
			return;
		}
		case "files_trash_entries": {
			const n = await (ctx.db as Reader).get("files_nodes", row.nodeId);
			if (!n) throw Error("Missing Trash node");
			const changes: Row = { spaceId: n.restrictedScopeNodeId };
			if (plan.moves[n._id]) changes.parentId = "root";
			if (n.restrictedScopeNodeId && (plan.moves[n._id] || (await entry(ctx, "moves:" + n.restrictedScopeNodeId))))
				changes.archivedPath = n.archivedPath ?? n.path;
			return patch(ctx, table, row, changes);
		}
		case "organizations_membership_lifetimes":
			if (plan.counts[id]) await patch(ctx, table, row, { spaceCount: plan.counts[id] });
			return;
		case "files_access_versions": {
			const changes: Row = { revision: row.revision + 1 };
			if (plan.spaces[row.workspaceId]) changes.spaceCount = plan.spaces[row.workspaceId];
			return patch(ctx, table, row, changes);
		}
		case "access_control_permission_grants":
			if (row.resourceKind !== "file")
				return patch(ctx, table, row, { invitedAt: undefined, invitationKey: undefined, invitationLabel: undefined });
			break;
		case "files_share_rows":
			break;
		default:
			throw Error("Unknown phase");
	}
	await ctx.db.delete(table, id);
}

export const step = mutation({
	args: { ...runArgs, size: v.number() },
	handler: async (ctx, { run, seq, size }) => {
		const s = await ctx.db.query("spaces_migration").unique();
		if (!s || s.run !== run || s.seq !== seq || !phases.includes(s.phase)) throw Error("Stale migration step");
		if (!Number.isInteger(size) || size < 1 || size > 1000) throw Error("Invalid batch size");
		const table = s.phase;
		let done = false;
		if (s.pending.length) {
			await copies(ctx, s, size);
			done = !s.pending.length && s.cursor === null;
		} else if (table === "members" || table === "missing") {
			const total = s.sizes[table] ?? 0;
			const end = Math.min(total, s.offset + size);
			for (; s.offset < end; s.offset++) {
				const record = await entry(ctx, table + ":" + s.offset);
				if (!record) throw Error("Missing plan row");
				if (table === "missing") {
					await ctx.db.insert("files_access_versions", record.value as Row);
					continue;
				}
				const member = record.value as Row;
				const existing = await (ctx.db as Reader)
					.query("files_space_members")
					.withIndex("by_space_principal", (q) =>
						q.eq("spaceId", member.spaceId).eq("principal.id", member.principal.id),
					)
					.unique();
				if (existing) throw Error("Unexpected duplicate member");
				await ctx.db.insert("files_space_members", member);
			}
			done = s.offset === total;
			if (done) s.offset = 0;
		} else {
			const page = await ctx.db.query(table).paginate({ cursor: s.cursor, numItems: size, maximumBytesRead: 4 << 20 });
			const plan = await readPlan(ctx, s, page.page);
			await Promise.all(page.page.map((row) => apply(ctx, table, row, plan)));
			if (table === "files_nodes") {
				s.pending = page.page.filter((n) => scope(n, plan)).map((n) => n._id);
				s.kind = 0;
				s.inner = null;
			}
			s.cursor = page.isDone ? null : page.continueCursor;
			done = page.isDone && !s.pending.length;
		}
		if (done) s.phase = phases[phases.indexOf(table) + 1] ?? "done";
		s.seq++;
		await ctx.db.patch("spaces_migration", s._id, {
			phase: s.phase,
			seq: s.seq,
			cursor: s.cursor,
			pending: s.pending,
			kind: s.kind,
			inner: s.inner,
			offset: s.offset,
		});
		return { phase: s.phase, seq: s.seq, metrics: await ctx.meta.getTransactionMetrics() };
	},
});

export const finish = mutation({
	args: runArgs,
	handler: async (ctx, { run, seq }) => {
		const s = await ctx.db.query("spaces_migration").unique();
		if (!s || s.run !== run || s.seq !== seq || s.phase !== "done") throw Error("Migration not finished");
		const rows = await ctx.db.query("spaces_plan").withIndex("by_key").take(100);
		for (const row of rows) await ctx.db.delete("spaces_plan", row._id);
		if (rows.length === 100) await ctx.db.patch("spaces_migration", s._id, { seq: seq + 1 });
		else await ctx.db.delete("spaces_migration", s._id);
		return { more: rows.length === 100, seq: seq + 1, metrics: await ctx.meta.getTransactionMetrics() };
	},
});

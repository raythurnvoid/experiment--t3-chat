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
		"organizationId workspaceId kind parentId name path treePath archivedPath archiveOperationId pathDepth ancestor1 restrictedScopeNodeId isRestrictedScopeRoot extendedScopeNodeId moveCohortId scopeOpId",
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
		return { run: run.run, seq: run.seq, phase: run.phase };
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
	"access_control_permission_grants",
	"files_share_rows",
];

export const start = mutation({
	args: { run: v.string(), plan: v.any() },
	handler: async (ctx, { run, plan }) => {
		if (await ctx.db.query("spaces_migration").first()) throw Error("Resume the saved run");
		for (const table of empty) if (await ctx.db.query(table).first()) throw Error("Inspect " + table);
		await ctx.db.insert("spaces_migration", {
			run,
			plan,
			seq: 0,
			phase: phases[0],
			cursor: null,
			pending: [],
			offset: 0,
		});
	},
});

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
		if (root) {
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
		next.pathDepth -= move.depth - 1;
		if (plan.chains[n._id]) {
			for (let i = 1; i <= 11; i++) {
				const ancestor = plan.chains[n._id][i - 1];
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
		for (; state.kind < indexes.length; state.kind++) {
			const table = indexes[state.kind]!;
			if (
				state.kind < 2 &&
				!state.plan.moves[restrictedScopeNodeId!] &&
				!state.plan.chosen.includes(restrictedScopeNodeId)
			)
				continue;
			if (state.kind === 1 && !state.plan.moves[restrictedScopeNodeId!] && !isRestrictedScopeRoot) continue;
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
			if (n.restrictedScopeNodeId && plan.moves[n.restrictedScopeNodeId])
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

const runArgs = { run: v.string(), seq: v.number() };
export const step = mutation({
	args: { ...runArgs, size: v.number() },
	handler: async (ctx, { run, seq, size }) => {
		const s = await ctx.db.query("spaces_migration").unique();
		if (!s || s.run !== run || s.seq !== seq || s.phase === "done") throw Error("Stale migration step");
		if (!Number.isInteger(size) || size < 1 || size > 1000) throw Error("Invalid batch size");
		const table = s.phase;
		let done = false;
		if (s.pending.length) {
			await copies(ctx, s, size);
			done = !s.pending.length && s.cursor === null;
		} else if (table === "members") {
			const batch = s.plan.members.slice(s.offset, s.offset + size);
			for (const member of batch) {
				const existing = await (ctx.db as Reader)
					.query("files_space_members")
					.withIndex("by_space_principal", (q) =>
						q.eq("spaceId", member.spaceId).eq("principal.id", member.principal.id),
					)
					.unique();
				if (existing) throw Error("Unexpected duplicate member");
				await ctx.db.insert("files_space_members", member);
			}
			s.offset += batch.length;
			done = s.offset === s.plan.members.length;
		} else {
			const page = await ctx.db.query(table).paginate({ cursor: s.cursor, numItems: size, maximumBytesRead: 4 << 20 });
			await Promise.all(page.page.map((row) => apply(ctx, table, row, s.plan)));
			if (table === "files_nodes") {
				s.pending = page.page.filter((n) => scope(n, s.plan)).map((n) => n._id);
				s.kind = 0;
				s.inner = null;
			}
			s.cursor = page.isDone ? null : page.continueCursor;
			done = page.isDone && !s.pending.length;
			if (done && table === "files_access_versions") for (const row of s.plan.missing) await ctx.db.insert(table, row);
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
		await ctx.db.delete("spaces_migration", s._id);
	},
});

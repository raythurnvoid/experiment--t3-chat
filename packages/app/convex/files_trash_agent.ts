// The agent's `trash` command (`server/bash-trash-command.ts`). Each function checks that the chat still
// reaches the workspace, then reads as the chat's user, with the same rows and access checks as the app's
// Trash view. Guests have no Trash view, so each function refuses them with a message, not an empty page.

import { internalQuery, type QueryCtx } from "./_generated/server.js";
import { internalMutation } from "./functions.ts";
import type { Id } from "./_generated/dataModel.js";
import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v, type Infer } from "convex/values";
import { Result } from "common/errors-as-values-utils.ts";
import { convex_error, v_result } from "../server/convex-utils.ts";
import { files_db_get_path_access, files_db_get_pending_update } from "../server/files.ts";
import { files_saved_placement_db_get_node } from "../server/files-saved-placement.ts";
import { files_visible_resolve_db_create } from "../server/files-visible-resolve.ts";
import { files_move_reservations_db_check_node_write } from "../server/files-move-reservations.ts";
import { doc } from "convex-helpers/validators";
import app_convex_schema, { ai_chat_workspaces_source_validator } from "./schema.ts";
import { ai_chat_workspaces_db_authorize_file_scope } from "./ai_chat_workspaces.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { activities_db_get_by_source_id } from "./activities_db.ts";
import { rate_limiter_limit_by_key } from "./rate_limiter.ts";
import {
	files_nodes_db_get_tree_reader_for_user,
	files_tree_db_get_list_rows,
	files_tree_db_get_readable_node,
	type files_tree_db_Reader,
} from "./files_tree_db.ts";
import { files_tree_db_list_trash_entries } from "./files_tree.ts";
import { files_pending_update_db_settle_archive_row } from "./files_pending_updates.ts";
import { db_get_file_content_materialization_header } from "./files_nodes_db.ts";
import {
	files_READ_RANGE_MAX_LINES,
	files_read_forward_line_range_from_ordered_chunks,
	files_read_prefix_from_ordered_chunks,
} from "./files_nodes.ts";
import { files_saved_content_db_text_chunks } from "../server/files-saved-content.ts";
import { files_node_has_editable_text_content, files_node_has_editable_yjs_state } from "../shared/files.ts";

/**
 * The page size of every list here, like the app's Trash view (`TRASH_ENTRIES_PAGE_MAX_ITEMS`).
 */
const PAGE_MAX_ITEMS = 50;
const TEXT_MAX_BYTES = 64 * 1024;

const GUEST_MESSAGE =
	"Permission denied. Guests have no Trash view. A workspace member can do this, or ask for workspace access.";

const agent_args = {
	userId: v.id("users"),
	membershipId: v.id("organizations_workspaces_users"),
	agentSource: ai_chat_workspaces_source_validator,
};

const kind_validator = doc(app_convex_schema, "files_nodes").fields.kind;

/**
 * One row of a saved Trash list. A locked row has no id and no name of who deleted it, like the Trash
 * view. `job` names a running job of the row's delete. Its Activity id is set only for the user's own job.
 */
const item_validator = v.union(
	v.object({
		locked: v.literal(false),
		nodeId: v.id("files_nodes"),
		kind: kind_validator,
		path: v.string(),
		archiveOperationId: v.union(v.string(), v.null()),
		changedBy: v.string(),
		job: v.union(
			v.null(),
			v.object({
				kind: app_convex_schema.tables.files_archive_runs.validator.fields.kind,
				activityId: v.union(v.id("activities"), v.null()),
			}),
		),
	}),
	v.object({
		locked: v.literal(true),
		kind: kind_validator,
		name: v.string(),
		archiveOperationId: v.union(v.string(), v.null()),
	}),
);

/**
 * One of the user's own draft deletes (`rm`). `path` is the saved path: `get_pending_delete_path` gives
 * the path of the agent's view. `at` is when the agent asked for it. `inTrash` is true when a saved
 * delete (a Save of this draft, or another user's delete) already moved the item to Trash.
 */
const pending_item_validator = v.union(
	v.object({
		locked: v.literal(false),
		nodeId: v.id("files_nodes"),
		pendingUpdateId: v.id("files_pending_updates"),
		kind: kind_validator,
		path: v.string(),
		at: v.number(),
		inTrash: v.boolean(),
	}),
	v.object({
		locked: v.literal(true),
		pendingUpdateId: v.id("files_pending_updates"),
		kind: kind_validator,
		name: v.string(),
		at: v.number(),
		inTrash: v.boolean(),
	}),
);

export async function files_trash_agent_db_get_reader(
	ctx: QueryCtx,
	args: {
		userId: Id<"users">;
		membershipId: Id<"organizations_workspaces_users">;
		agentSource: Infer<typeof ai_chat_workspaces_source_validator>;
	},
) {
	const membership = await organizations_db_get_membership(ctx, args);
	if (!membership) return Result({ _nay: { message: "Not found" } });
	const source = await ai_chat_workspaces_db_authorize_file_scope(ctx, {
		...membership,
		agentSource: args.agentSource,
	});
	if (source._nay) return source;

	const reader = await files_nodes_db_get_tree_reader_for_user(ctx, {
		userAuth: { id: args.userId },
		membershipId: args.membershipId,
	});
	if (!reader) return Result({ _nay: { message: "Not found" } });
	if (!reader.hasWorkspaceRead) return Result({ _nay: { name: "guest", message: GUEST_MESSAGE } });
	return Result({ _yay: reader });
}

/**
 * Check that `area` is a Trash area the reader can open: the open part of the workspace (null) or an
 * active restricted folder. A folder inside an area names the area it lists in, or null when the reader
 * cannot open that area.
 */
export async function files_trash_agent_db_check_area(
	ctx: QueryCtx,
	args: { reader: files_tree_db_Reader; area: Id<"files_nodes"> | null },
) {
	const { reader, area } = args;
	if (area === null) return Result({ _yay: null });

	const node = await files_saved_placement_db_get_node(ctx.db, area);
	if (
		!node ||
		node.organizationId !== reader.membership.organizationId ||
		node.workspaceId !== reader.membership.workspaceId ||
		node.archiveOperationId !== null
	)
		return Result({ _nay: { message: "No such file or directory" } });
	if (!(await reader.checker.can(node, "content.read"))) return Result({ _nay: { message: "Permission denied" } });
	if (node.kind !== "folder") return Result({ _nay: { name: "not_a_folder", message: "Not a directory" } });
	if (node.restrictedScopeNodeId === node._id) return Result({ _yay: null });

	const outer = node.restrictedScopeNodeId
		? await files_saved_placement_db_get_node(ctx.db, node.restrictedScopeNodeId)
		: null;
	const areaPath =
		node.restrictedScopeNodeId === null
			? "/"
			: outer && (await reader.checker.can(outer, "content.read"))
				? outer.path
				: null;
	return Result({ _nay: { name: "not_an_area", message: "Not a Trash area", data: { areaPath } } });
}

/**
 * Build the agent rows of a saved Trash list. Names and running jobs are read once per page.
 */
async function db_get_items(
	ctx: QueryCtx,
	args: {
		reader: files_tree_db_Reader;
		rows: Awaited<ReturnType<typeof files_tree_db_get_list_rows>>;
	},
) {
	const { reader } = args;
	const get_name = async (userId: Id<"users">) => {
		if (userId === reader.userAuth.id) return "you";
		const user = await ctx.db.get("users", userId);
		if (!user || user.deletedAt != null) return "Deleted user";
		const profile = user.anagraphic ? await ctx.db.get("users_anagraphics", user.anagraphic) : null;
		return profile?.displayName ?? "User";
	};
	const get_job = async (archiveOperationId: string) => {
		const run = await ctx.db
			.query("files_archive_runs")
			.withIndex("by_organization_workspace_archiveOperation_active", (q) =>
				q
					.eq("organizationId", reader.membership.organizationId)
					.eq("workspaceId", reader.membership.workspaceId)
					.eq("archiveOperationId", archiveOperationId)
					.eq("active", true),
			)
			.first();
		if (!run) return null;
		// `jobs --activity` reads only the user's own Activities.
		const activity = run.userId === reader.userAuth.id ? await activities_db_get_by_source_id(ctx, run._id) : null;
		return { kind: run.kind, activityId: activity?._id ?? null };
	};
	const names = new Map<Id<"users">, ReturnType<typeof get_name>>();
	const jobs = new Map<string, ReturnType<typeof get_job>>();

	return await Promise.all(
		args.rows.map(async (row) => {
			if (row.locked)
				return { locked: true as const, kind: row.kind, name: row.name, archiveOperationId: row.archiveOperationId };

			let name = names.get(row.updatedBy);
			if (!name) names.set(row.updatedBy, (name = get_name(row.updatedBy)));
			let job = null;
			if (row.archiveOperationId !== null) {
				let read = jobs.get(row.archiveOperationId);
				if (!read) jobs.set(row.archiveOperationId, (read = get_job(row.archiveOperationId)));
				job = await read;
			}
			return {
				locked: false as const,
				nodeId: row._id,
				kind: row.kind,
				path: row.path,
				archiveOperationId: row.archiveOperationId,
				changedBy: await name,
				job,
			};
		}),
	);
}

async function db_get_folder(ctx: QueryCtx, reader: files_tree_db_Reader, folderId: Id<"files_nodes"> | null) {
	const folder = folderId ? await files_tree_db_get_readable_node(ctx, { reader, nodeId: folderId }) : null;
	if (folderId && folder?.kind !== "folder") return Result({ _nay: { message: "Permission denied" } });
	if (folder?.archiveOperationId) return Result({ _nay: { message: "This folder is in Trash. Restore it first." } });
	return Result({ _yay: folder });
}

export const list_entries = internalQuery({
	args: {
		...agent_args,
		folderId: v.union(v.null(), v.id("files_nodes")),
		all: v.boolean(),
		paginationOpts: paginationOptsValidator,
	},
	returns: v_result({ _yay: paginationResultValidator(item_validator) }),
	handler: async (ctx, args) => {
		const reader = await files_trash_agent_db_get_reader(ctx, args);
		if (reader._nay) return reader;
		if (args.all && !reader._yay.isOwner) return Result({ _nay: { message: "Permission denied" } });
		const folder = await db_get_folder(ctx, reader._yay, args.folderId);
		if (folder._nay) return folder;

		const result = await files_tree_db_list_trash_entries(ctx, {
			reader: reader._yay,
			folder: args.all ? "all" : folder._yay,
			paginationOpts: args.paginationOpts,
		});
		return Result({
			_yay: { ...result, page: await db_get_items(ctx, { reader: reader._yay, rows: result.page }) },
		});
	},
});

export const list_pending_deletes = internalQuery({
	args: {
		...agent_args,
		folderId: v.union(v.null(), v.id("files_nodes")),
		paginationOpts: paginationOptsValidator,
	},
	returns: v_result({ _yay: paginationResultValidator(pending_item_validator) }),
	handler: async (ctx, args) => {
		const reader = await files_trash_agent_db_get_reader(ctx, args);
		if (reader._nay) return reader;
		const folder = await db_get_folder(ctx, reader._yay, args.folderId);
		if (folder._nay) return folder;
		const { membership, checker } = reader._yay;

		const result = await ctx.db
			.query("files_pending_updates")
			.withIndex("by_org_ws_user_pendingArchive_parent_at", (q) =>
				q
					.eq("organizationId", membership.organizationId)
					.eq("workspaceId", membership.workspaceId)
					.eq("userId", args.userId)
					.eq("pendingArchive.parentId", args.folderId ?? "root"),
			)
			.order("desc")
			.paginate({ ...args.paginationOpts, numItems: Math.min(args.paginationOpts.numItems, PAGE_MAX_ITEMS) });

		const items = [];
		for (const pendingUpdate of result.page) {
			const node =
				pendingUpdate.target.kind === "saved"
					? await files_saved_placement_db_get_node(ctx.db, pendingUpdate.target.id)
					: null;
			if (!node || !pendingUpdate.pendingArchive) continue;

			const pendingUpdateId = pendingUpdate._id;
			const at = pendingUpdate.pendingArchive.at;
			// Keep a draft whose item a saved delete moved to Trash, like the "In Trash" row of the Pending
			// tab. Dropping it would make each later page read it again.
			const inTrash = node.archiveOperationId !== null;
			// Access can be taken away after the delete was asked for. Keep the row, locked.
			items.push(
				(await checker.can(node, "content.read"))
					? { locked: false as const, nodeId: node._id, pendingUpdateId, kind: node.kind, path: node.path, at, inTrash }
					: { locked: true as const, pendingUpdateId, kind: node.kind, name: node.name, at, inTrash },
			);
		}
		return Result({ _yay: { ...result, page: items } });
	},
});

/**
 * `trash ls`: the path of one draft delete in the agent's view, or null when the draft is gone or the
 * view has no place for it (a draft move cycle). It differs from the saved path after a draft move of a folder, and
 * `trash restore PATH` looks the item up in that view.
 *
 * The path walk can cost about 1,300 reads for an item 255 folders deep. A page of such rows would not
 * fit in one query, so each row gets its own query, like the Pending tab (`get_file_pending_target`).
 */
export const get_pending_delete_path = internalQuery({
	args: { ...agent_args, pendingUpdateId: v.id("files_pending_updates") },
	returns: v_result({ _yay: v.union(v.string(), v.null()) }),
	handler: async (ctx, args) => {
		const reader = await files_trash_agent_db_get_reader(ctx, args);
		if (reader._nay) return reader;
		const { membership } = reader._yay;

		const pendingUpdate = await ctx.db.get("files_pending_updates", args.pendingUpdateId);
		// A restore can remove the draft after the list read it. The agent sees its saved path then.
		if (
			!pendingUpdate?.pendingArchive ||
			pendingUpdate.userId !== args.userId ||
			pendingUpdate.organizationId !== membership.organizationId ||
			pendingUpdate.workspaceId !== membership.workspaceId ||
			pendingUpdate.target.kind !== "saved"
		)
			return Result({ _yay: null });

		const resolver = files_visible_resolve_db_create(ctx.db, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			userId: args.userId,
			includeHidden: true,
			readLimit: 2048,
		});
		const resolved = await resolver.resolve(pendingUpdate.target);
		if (resolver.exhausted) throw convex_error({ message: "File path lookup exceeded its read limit." });
		return Result({ _yay: resolved?.entry.path ?? null });
	},
});

/**
 * `trash cat`: read the saved text of one pinned Trash item. Older content drafts never take part.
 */
export const read_text = internalQuery({
	args: {
		...agent_args,
		nodeId: v.string(),
		archiveOperationId: v.string(),
		startLine: v.optional(v.number()),
	},
	returns: v_result({
		_yay: v.object({ content: v.string(), nextLine: v.union(v.number(), v.null()) }),
	}),
	handler: async (ctx, args) => {
		const reader = await files_trash_agent_db_get_reader(ctx, args);
		if (reader._nay) return reader;
		const { membership, checker } = reader._yay;
		const nodeId = ctx.db.normalizeId("files_nodes", args.nodeId);
		const node = nodeId ? await files_saved_placement_db_get_node(ctx.db, nodeId) : null;
		if (!node || node.organizationId !== membership.organizationId || node.workspaceId !== membership.workspaceId)
			return Result({ _nay: { name: "not_found", message: "No Trash item" } });
		if (!(await checker.can(node, "content.read"))) return Result({ _nay: { message: "Permission denied" } });
		if (node.archiveOperationId !== args.archiveOperationId)
			return Result({ _nay: { name: "changed", message: "This Trash item changed. Run trash ls and pick it again." } });
		if (node.kind !== "file") return Result({ _nay: { message: "Is a directory" } });
		if (args.startLine !== undefined && (!Number.isSafeInteger(args.startLine) || args.startLine < 1))
			return Result({ _nay: { message: "Start line must be a positive integer" } });
		if (!files_node_has_editable_text_content(node) && !node.contentType?.startsWith("text/plain"))
			return Result({ _nay: { message: "This file has no readable text. Restore it before opening it." } });

		const scope = { organizationId: membership.organizationId, workspaceId: membership.workspaceId, nodeId: node._id };
		const unavailable = {
			name: "content_unavailable",
			message: "Text is not available from the saved chunks. Restore the file before reading it.",
		};
		let byteSize: number;
		if (files_node_has_editable_yjs_state(node)) {
			// Read only the header. A pending materialization can have a large update log.
			const header = await db_get_file_content_materialization_header(ctx, scope);
			if (!header || header.yjsLastSequenceDoc.lastSequence > header.yjsSnapshotDoc.sequence)
				return Result({ _nay: unavailable });
			byteSize = header.asset.size;
		} else {
			const asset = node.assetId ? await ctx.db.get("files_r2_assets", node.assetId) : null;
			if (!asset || asset.organizationId !== membership.organizationId || asset.workspaceId !== membership.workspaceId)
				return Result({ _nay: unavailable });
			byteSize = asset.size;
		}

		if (args.startLine === undefined && byteSize <= TEXT_MAX_BYTES) {
			const text = await files_read_prefix_from_ordered_chunks(
				files_saved_content_db_text_chunks(ctx.db, scope),
				TEXT_MAX_BYTES,
			);
			if (!text || (!text.hasChunks && byteSize > 0)) return Result({ _nay: unavailable });
			if (!text.moreLines) return Result({ _yay: { content: text.content, nextLine: null } });
		}

		const startLine = args.startLine ?? 1;
		let scanTooLong = false;
		const page = await files_read_forward_line_range_from_ordered_chunks(
			files_saved_content_db_text_chunks(ctx.db, { ...scope, startLine }),
			{ startLine, maxLines: files_READ_RANGE_MAX_LINES, onScanLimit: () => (scanTooLong = true) },
		);
		if (scanTooLong)
			return Result({ _nay: { message: "This line is too long to read here. Restore the file before reading it." } });
		if (!page) return Result({ _nay: unavailable });
		if (!page.hasChunks && byteSize > 0) {
			const { value: firstChunk } = await files_saved_content_db_text_chunks(ctx.db, scope).next();
			if (!firstChunk) return Result({ _nay: unavailable });
		}
		const linesReturned = page.content.split("\n").length - 1;
		return Result({
			_yay: { content: page.content, nextLine: page.moreLines ? startLine + linesReturned : null },
		});
	},
});

/**
 * `trash restore`: undo the user's own draft delete (`rm`) of one item. Like Discard of the delete in
 * the Pending tab, it leaves no Pending row: a doc with only the delete goes away.
 *
 * Pass `path` (the path the agent removed) or `nodeId`.
 */
export const restore_pending_delete = internalMutation({
	args: {
		...agent_args,
		item: v.union(v.object({ path: v.string() }), v.object({ nodeId: v.string() })),
	},
	returns: v_result({ _yay: v.object({ path: v.string(), kind: kind_validator }) }),
	handler: async (ctx, args) => {
		const reader = await files_trash_agent_db_get_reader(ctx, args);
		if (reader._nay) return reader;
		const { membership, checker } = reader._yay;

		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: args.userId });
		if (rateLimit) return Result({ _nay: { message: rateLimit.message } });

		const scope = {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			userId: args.userId,
		};
		// The agent's view hides its own deletes, so find the item with hidden entries too.
		const hiddenResolver = files_visible_resolve_db_create(ctx.db, { ...scope, includeHidden: true });
		let nodeId: Id<"files_nodes"> | null;
		if ("path" in args.item) {
			// Inside a locked folder every path answers Permission denied, whether it exists or not, like `cat`.
			const access = await files_db_get_path_access(ctx, {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				subject: { kind: "user", userId: args.userId, plugin: null },
				path: args.item.path,
			});
			if (access.status === "locked") return Result({ _nay: { message: "Permission denied" } });
			const found = await hiddenResolver.findPath(args.item.path);
			// A draft move can put a locked item at a path the check above does not know. Answer for it
			// as for a missing item, so the answer does not tell that it exists. `cat` does the same.
			if (!found || (found.accessNode && !(await checker.can(found.accessNode, "content.read"))))
				return Result({ _nay: { name: "not_found", message: "No such file or directory" } });
			if (!found.hidden) return Result({ _nay: { name: "not_deleted", message: "Not in Trash" } });
			nodeId = found.entry.kind === "saved" ? found.entry.node._id : null;
		} else nodeId = ctx.db.normalizeId("files_nodes", args.item.nodeId);
		const node = nodeId ? await ctx.db.get("files_nodes", nodeId) : null;
		if (!node || node.organizationId !== membership.organizationId || node.workspaceId !== membership.workspaceId)
			return Result({ _nay: { name: "not_found", message: "No Trash item" } });
		if (!(await checker.can(node, "content.read"))) return Result({ _nay: { message: "Permission denied" } });

		// A saved delete moved the item to Trash already, or a Save is moving it there now.
		if (node.archiveOperationId !== null) return Result({ _nay: { name: "in_trash", message: "In Trash" } });

		// The item comes back where the agent's view had it before `rm`. Check its folder before its own
		// delete: after `rm -r folder`, a file inside it has no delete of its own, and the agent must
		// restore the folder.
		const target = { kind: "saved" as const, id: node._id };
		const resolved = await hiddenResolver.resolve(target);
		const parent = await hiddenResolver.resolveParent(
			node.parentId === "root" ? { kind: "root" } : { kind: "saved", id: node.parentId },
		);
		if (!resolved || !parent || parent.hidden)
			return Result({ _nay: { name: "parent_hidden", message: "Its folder is deleted too" } });
		const pendingUpdate = await files_db_get_pending_update(ctx, { ...scope, target });
		if (!pendingUpdate?.pendingArchive)
			return Result({ _nay: { name: "no_pending_delete", message: "No pending delete" } });

		// Refuse when another item took its path since.
		const occupant = await files_visible_resolve_db_create(ctx.db, scope).findPath(resolved.entry.path);
		if (occupant) return Result({ _nay: { name: "exists", message: "File exists" } });

		const writable = await files_move_reservations_db_check_node_write(ctx.db, {
			target,
			pendingUpdate,
			membership: true,
		});
		if (writable._nay) return writable;

		await files_pending_update_db_settle_archive_row(ctx, { pendingUpdate });
		return Result({ _yay: { path: resolved.entry.path, kind: node.kind } });
	},
});

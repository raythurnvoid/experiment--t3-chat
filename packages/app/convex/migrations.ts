import { Migrations } from "@convex-dev/migrations";
import { v } from "convex/values";
import { components, internal } from "./_generated/api.js";
import { files_pending_overlay_db_schedule_saved_scope } from "../server/files-pending-overlay.ts";
import { files_archive_operation_id_new } from "../shared/files.ts";
import { should_never_happen } from "../shared/shared-utils.ts";
import type { Doc } from "./_generated/dataModel.js";
import { internalQuery, type MutationCtx } from "./_generated/server.js";
import { channels_member_notifications } from "./channels.ts";
import { channels_db_upgrade_receipt } from "./channels_notifications.ts";
import { channels_inbox_db_has_unread_replies } from "./channels_inbox.ts";
import { channels_notifications_db_apply } from "../server/channels-notifications.ts";
import { crypto_sha256_hex } from "../server/crypto-utils.ts";
import { internalMutation } from "./functions.ts";
import app_convex_schema from "./schema.ts";

// The schema lets a migration read through an index with `customRange`.
const app_migrations = new Migrations(components.migrations, {
	internalMutation,
	schema: app_convex_schema,
});

/**
 * Run from packages/app: `vp env exec pnpm exec convex run migrations:run_<migration_name>`.
 */
export const run = app_migrations.runner();

export const fill_channel_members = app_migrations.define({
	table: "channels_members",
	batchSize: 50,
	migrateOne: async (ctx, member) => {
		if (member.muted !== undefined && member.deliveryAfterChannelSequence !== undefined && member.notify !== "none")
			return;
		const channel = await ctx.db.get("channels", member.channelId);
		const activity = await ctx.db
			.query("channels_activity")
			.withIndex("by_channel", (q) => q.eq("channelId", member.channelId))
			.unique();
		// The old code never queued delivery. Keep every job queued since the deploy eligible.
		const pending = await ctx.db
			.query("channels_delivery_jobs")
			.withIndex("by_channel", (q) => q.eq("channelId", member.channelId))
			.first();
		return {
			...channels_member_notifications(member, channel),
			deliveryAfterChannelSequence:
				member.deliveryAfterChannelSequence ?? (pending ? 0 : (activity?.lastChannelSequence ?? 0)),
		};
	},
});

export const fill_channel_followers = app_migrations.define({
	table: "channels_thread_followers",
	batchSize: 10,
	migrateOne: async (ctx, follower) => {
		if (follower.optedOut !== undefined && follower.deliveryAfterReplySequence !== undefined) return;
		// Old read-only rows and explicit unfollows look the same. Never turn either back on.
		const fields = {
			optedOut: follower.optedOut ?? !follower.following,
			deliveryAfterReplySequence: follower.deliveryAfterReplySequence ?? 0,
		};
		await ctx.db.patch("channels_thread_followers", follower._id, fields);
		// Deleted replies used to count as unread. Recheck against the live replies.
		if (
			follower.countedUnread &&
			!follower.pendingRootMention &&
			!(await channels_inbox_db_has_unread_replies(ctx, follower.rootMessageId, { ...follower, ...fields }))
		)
			await channels_notifications_db_apply(ctx, follower, false);
	},
});

export const fill_channel_inbox = app_migrations.define({
	table: "channels_inbox",
	batchSize: 50,
	migrateOne: async (ctx, item) => {
		if (item.reasons !== undefined && item.postSequence !== undefined) return;
		await channels_db_upgrade_receipt(ctx, item.messageId, item.workspaceMembershipId);
	},
});

export const run_fill_messages = app_migrations.runner([
	internal.migrations.fill_channel_members,
	internal.migrations.fill_channel_followers,
	internal.migrations.fill_channel_inbox,
]);

// Operator audit. Walk each table to the end and compare the preserved fields before and after.
export const audit_messages = internalQuery({
	args: {
		table: v.union(v.literal("channels_members"), v.literal("channels_thread_followers"), v.literal("channels_inbox")),
		cursor: v.union(v.string(), v.null()),
	},
	handler: async (ctx, { table, cursor }) => {
		const page = await ctx.db.query(table).paginate({ numItems: 500, cursor });
		const missing = {
			muted: 0,
			deliveryAfterChannelSequence: 0,
			notifyNone: 0,
			optedOut: 0,
			deliveryAfterReplySequence: 0,
			reasons: 0,
			postSequence: 0,
		};
		const preserved = page.page.map((row) => {
			if ("notify" in row) {
				if (row.muted === undefined) missing.muted++;
				if (row.deliveryAfterChannelSequence === undefined) missing.deliveryAfterChannelSequence++;
				if (row.notify === "none") missing.notifyNone++;
				const { muted: _muted, deliveryAfterChannelSequence: _after, notify: _level, ...rest } = row;
				return rest;
			}
			if ("following" in row) {
				if (row.optedOut === undefined) missing.optedOut++;
				if (row.deliveryAfterReplySequence === undefined) missing.deliveryAfterReplySequence++;
				const {
					optedOut: _off,
					deliveryAfterReplySequence: _after,
					countGeneration: _generation,
					countSummaryId: _summary,
					countedUnread: _unread,
					...rest
				} = row;
				return rest;
			}
			if (row.reasons === undefined) missing.reasons++;
			if (row.postSequence === undefined) missing.postSequence++;
			const {
				reasons: _reasons,
				postSequence: _post,
				mainSequence: _main,
				kind: _kind,
				retired: _retired,
				...rest
			} = row;
			return rest;
		});
		return {
			checked: page.page.length,
			missing,
			hash: await crypto_sha256_hex(JSON.stringify(preserved)),
			cursor: page.isDone ? null : page.continueCursor,
		};
	},
});

// Release 2 made the metadata catalog owner-only, so nothing reads the `area_*` families any more.
// Delete their rows and the deltas that still wait for the compactor. Run both after the deploy that
// stopped writing them, then remove these runners and the families from the schema.
const AREA_FAMILIES = new Set(["area_key", "area_value", "check_area_key", "check_area_value"]);

export const delete_area_catalog_rows = app_migrations.define({
	table: "files_metadata_catalog",
	migrateOne: async (ctx, row) => {
		if (AREA_FAMILIES.has(row.family)) await ctx.db.delete("files_metadata_catalog", row._id);
	},
});

export const delete_area_catalog_deltas = app_migrations.define({
	table: "files_metadata_catalog_deltas",
	migrateOne: async (ctx, delta) => {
		if (AREA_FAMILIES.has(delta.family)) await ctx.db.delete("files_metadata_catalog_deltas", delta._id);
	},
});

export const run_delete_area_catalog_rows = app_migrations.runner([
	internal.migrations.delete_area_catalog_deltas,
	internal.migrations.delete_area_catalog_rows,
]);

// Release 5 lists Trash by parent folder id, not by restricted area. Fill `parentId` from the node, by
// id, and remove the area copies from every stored doc, finished ones too. Remove this after it has run
// on both deployments and the schema is tight.
export const remove_trash_entry_areas = app_migrations.define({
	table: "files_trash_entries",
	migrateOne: async (ctx, entry) => {
		const node = await ctx.db.get("files_nodes", entry.nodeId);
		// Purge deletes the entry with its node, so an entry always has its node.
		if (!node) throw should_never_happen("Trash entry has no node", { entryId: entry._id });
		if (entry.parentId !== node.parentId || entry.area !== undefined)
			return { parentId: node.parentId, area: undefined };
	},
});

/**
 * The draft delete with the saved parent and without the area. A frozen copy can outlive its node.
 * Nothing acts on such a copy again, so it gets the root.
 */
async function db_draft_delete_without_area(
	ctx: MutationCtx,
	header: {
		target: Doc<"files_pending_updates">["target"];
		pendingArchive?: Doc<"files_pending_updates">["pendingArchive"];
	},
) {
	if (!header.pendingArchive) return null;
	const node = header.target.kind === "saved" ? await ctx.db.get("files_nodes", header.target.id) : null;
	const parentId = node?.parentId ?? "root";
	if (header.pendingArchive.parentId === parentId && header.pendingArchive.area === undefined) return null;

	const { area: _area, ...pendingArchive } = header.pendingArchive;
	return { ...pendingArchive, parentId };
}

export const remove_trash_draft_areas = app_migrations.define({
	table: "files_pending_updates",
	migrateOne: async (ctx, draft) => {
		const pendingArchive = await db_draft_delete_without_area(ctx, draft);
		if (pendingArchive) return { pendingArchive };
	},
});

export const remove_trash_cohort_item_areas = app_migrations.define({
	table: "files_move_cohort_items",
	migrateOne: async (ctx, item) => {
		if (!item.afterProposal) return;
		const pendingArchive = await db_draft_delete_without_area(ctx, item.afterProposal);
		if (pendingArchive) return { afterProposal: { ...item.afterProposal, pendingArchive } };
	},
});

export const remove_trash_run_item_areas = app_migrations.define({
	table: "files_pending_update_run_items",
	migrateOne: async (ctx, item) => {
		if (!item.reviewHeader) return;
		const pendingArchive = await db_draft_delete_without_area(ctx, item.reviewHeader);
		if (pendingArchive) return { reviewHeader: { ...item.reviewHeader, pendingArchive } };
	},
});

// An old Empty covered one area. Its history now names the area's top folder, or the root.
export const remove_trash_empty_run_areas = app_migrations.define({
	table: "files_archive_runs",
	migrateOne: async (_ctx, run) => {
		if (!run.emptyArchive || run.emptyArchive.area === undefined) return;
		const { area, ...emptyArchive } = run.emptyArchive;
		return { emptyArchive: { ...emptyArchive, parentId: emptyArchive.parentId ?? area ?? "root" } };
	},
});

export const remove_trash_request_areas = app_migrations.define({
	table: "files_trash_requests",
	migrateOne: async (_ctx, request) => {
		if (request.source.kind === "area") return { source: { kind: "folder" as const, folderId: request.source.area } };
	},
});

export const remove_trash_consent_areas = app_migrations.define({
	table: "plugins_file_consents",
	migrateOne: async (_ctx, consent) => {
		if (consent.areaEligible !== undefined) return { areaEligible: undefined };
	},
});

export const run_remove_trash_areas = app_migrations.runner([
	internal.migrations.remove_trash_entry_areas,
	internal.migrations.remove_trash_draft_areas,
	internal.migrations.remove_trash_cohort_item_areas,
	internal.migrations.remove_trash_run_item_areas,
	internal.migrations.remove_trash_empty_run_areas,
	internal.migrations.remove_trash_request_areas,
	internal.migrations.remove_trash_consent_areas,
]);

// Run once for each inner entry from the delete path audit, with Files writes stopped.
// Pass the old id too. A retry after the branch has changed must do nothing.
export const split_trash_branch = internalMutation({
	args: { nodeId: v.id("files_nodes"), archiveOperationId: v.string() },
	handler: async (ctx, args) => {
		const entry = await ctx.db
			.query("files_trash_entries")
			.withIndex("by_node", (q) => q.eq("nodeId", args.nodeId))
			.unique();
		if (entry?.archiveOperationId !== args.archiveOperationId) return;
		const node = (await ctx.db.get("files_nodes", args.nodeId))!;
		const archiveOperationId = files_archive_operation_id_new(Date.now());
		await ctx.db.patch("files_nodes", node._id, { archiveOperationId });
		await files_pending_overlay_db_schedule_saved_scope(ctx, node);
		if (node.kind === "folder") {
			await ctx.scheduler.runAfter(0, internal.migrations.split_trash_children, args);
		}
	},
});

// Each changed child leaves the index range. Queue every folder, even if only its id changed.
export const split_trash_children = internalMutation({
	args: { nodeId: v.id("files_nodes"), archiveOperationId: v.string() },
	handler: async (ctx, args) => {
		const folder = (await ctx.db.get("files_nodes", args.nodeId))!;
		const archiveOperationId = folder.archiveOperationId!;
		const children = await ctx.db
			.query("files_nodes")
			.withIndex("by_organization_workspace_parent_archiveOperation_name", (q) =>
				q
					.eq("organizationId", folder.organizationId)
					.eq("workspaceId", folder.workspaceId)
					.eq("moveCohortId", undefined)
					.eq("parentId", folder._id)
					.eq("archiveOperationId", args.archiveOperationId),
			)
			.take(50);
		for (const child of children) {
			await ctx.db.patch("files_nodes", child._id, { archiveOperationId });
			await files_pending_overlay_db_schedule_saved_scope(ctx, child);
			if (child.kind === "folder") {
				await ctx.scheduler.runAfter(0, internal.migrations.split_trash_children, { ...args, nodeId: child._id });
			}
		}
		if (children.length === 50) await ctx.scheduler.runAfter(0, internal.migrations.split_trash_children, args);
	},
});

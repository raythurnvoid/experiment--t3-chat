import { Migrations } from "@convex-dev/migrations";
import { paginationResultValidator } from "convex/server";
import { convexToJson, type Infer, v } from "convex/values";
import { internalAction, internalQuery } from "./_generated/server.js";
import { components, internal } from "./_generated/api.js";
import { internalMutation } from "./functions.ts";
import { crypto_sha256_hex } from "../server/crypto-utils.ts";
import app_convex_schema from "./schema.ts";
import { files_s9_db_delete_proposal_receipt_batch } from "../server/files-s9-draft-receipts.ts";
import {
	migrations_s9_db_audit,
	migrations_s9_db_begin,
	migrations_s9_db_cleanup,
	migrations_s9_db_check_saved,
	migrations_s9_db_idle,
	migrations_s9_db_prepare,
	migrations_s9_db_properties_version,
	migrations_s9_db_publish,
	migrations_s9_db_saved,
} from "./migrations_s9_db.ts";

// The schema lets a migration read through an index with `customRange`.
const app_migrations = new Migrations(components.migrations, {
	internalMutation,
	schema: app_convex_schema,
});

/**
 * Run from packages/app: `vp env exec pnpm exec convex run migrations:run_<migration_name>`.
 */
export const run = app_migrations.runner();

const draftJob = { workId: v.id("files_s9_draft_rebuilds") };
const draftPhase = app_convex_schema.tables.files_s9_draft_rebuilds.validator.fields.phase;
const draftAudit = v.object({ rows: v.number(), sourceHash: v.string() });
const propertiesVersion = v.union(v.string(), v.null());
const savedAudit = v.object({
	hash: v.string(),
	legacy: v.boolean(),
	headId: v.id("files_saved_content_heads"),
	propertiesVersion,
});
export const s9_begin = internalMutation({
	args: {
		proposalId: v.id("files_pending_updates"),
		replaces: v.optional(v.id("files_s9_draft_rebuilds")),
		resumeInitial: v.optional(v.literal(true)),
	},
	returns: v.union(v.id("files_s9_draft_rebuilds"), v.null()),
	handler: (ctx, a) => migrations_s9_db_begin(ctx, a.proposalId, a.replaces, a.resumeInitial),
});
export const s9_cleanup_deleted = internalMutation({
	args: { proposalId: v.id("files_pending_updates") },
	returns: v.null(),
	handler: async (ctx, args) => {
		if (await ctx.db.get("files_pending_updates", args.proposalId)) return null;
		if (await files_s9_db_delete_proposal_receipt_batch(ctx, args.proposalId)) {
			await ctx.scheduler.runAfter(0, internal.migrations.s9_cleanup_deleted, args);
		}
		return null;
	},
});
export const s9_prepare = internalMutation({
	args: draftJob,
	returns: draftPhase,
	handler: (ctx, a) => migrations_s9_db_prepare(ctx, a.workId),
});
export const s9_publish = internalMutation({
	args: draftJob,
	returns: v.object({ rebuilt: v.number() }),
	handler: (ctx, a) => migrations_s9_db_publish(ctx, a.workId),
});
export const s9_audit = internalMutation({
	args: draftJob,
	returns: draftAudit,
	handler: (ctx, a) => migrations_s9_db_audit(ctx, a.workId),
});
export const s9_cleanup = internalMutation({
	args: { ...draftJob, replacementId: v.optional(v.id("files_s9_draft_rebuilds")) },
	returns: v.null(),
	handler: (ctx, a) => migrations_s9_db_cleanup(ctx, a.workId, a.replacementId),
});
export const s9_saved = internalMutation({
	args: { nodeId: v.id("files_nodes"), hash: v.string() },
	returns: v.union(
		v.object({ hash: v.string(), alreadyCurrent: v.boolean() }),
		v.object({
			hash: v.string(),
			changed: v.boolean(),
			chunks: v.optional(v.number()),
			rebuilt: v.optional(v.number()),
		}),
		v.object({ hash: v.string(), contentRevision: v.number(), indexRevision: v.number() }),
	),
	handler: (ctx, a) => migrations_s9_db_saved(ctx, a.nodeId, a.hash),
});
export const s9_saved_before = internalQuery({
	args: { nodeId: v.id("files_nodes") },
	returns: savedAudit,
	handler: (ctx, a) => migrations_s9_db_check_saved(ctx, a.nodeId),
});
export const s9_saved_audit = internalQuery({
	args: { nodeId: v.id("files_nodes"), hash: v.string() },
	returns: savedAudit,
	handler: (ctx, a) => migrations_s9_db_check_saved(ctx, a.nodeId, a.hash),
});

const metadataPage = {
	nodeId: v.id("files_nodes"),
	propertiesVersion,
	cutoff: v.union(v.number(), v.null()),
	cursor: v.union(v.string(), v.null()),
	digest: v.string(),
};
const metadataResult = v.object({
	cutoff: v.number(),
	cursor: v.string(),
	digest: v.string(),
	count: v.number(),
	done: v.boolean(),
});
type MetadataPage = Infer<typeof metadataResult>;
export const s9_metadata_page = internalQuery({
	args: metadataPage,
	returns: metadataResult,
	handler: async (ctx, args): Promise<MetadataPage> => {
		await migrations_s9_db_idle(ctx);
		const node = await ctx.db.get("files_nodes", args.nodeId);
		if (!node || node.kind !== "file" || node.moveCohortId) throw new Error("File metadata owner changed");
		if ((await migrations_s9_db_properties_version(ctx, node)) !== args.propertiesVersion)
			throw new Error("File Properties changed after its before audit");
		const rows = (cutoff: number | null, after = false) =>
			ctx.db.query("files_metadata_docs").withIndex("by_organization_workspace_source_fileNode", (q) => {
				const file = q
					.eq("organizationId", node.organizationId)
					.eq("workspaceId", node.workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", node._id)
					.eq("moveView.cohortId", undefined)
					.eq("moveView.view", undefined);
				return cutoff === null ? file : after ? file.gt("_creationTime", cutoff) : file.lte("_creationTime", cutoff);
			});
		const cutoff = args.cutoff ?? (await rows(null).order("desc").first())?._creationTime ?? 0;
		const page = await rows(cutoff).paginate({ cursor: args.cursor, numItems: 128, maximumBytesRead: 192 * 1024 });
		let digest = args.digest;
		// Hash only the fields that S9 could change. Sharing, Trash, restore and renames patch the place
		// and access copies on these rows in place. Those normal writes must not stop S9 for good.
		for (const row of page.page) {
			const content = {
				_id: row._id,
				_creationTime: row._creationTime,
				contentHeadId: row.contentHeadId,
				yjsSequence: row.yjsSequence,
				fieldPath: row.fieldPath,
				entryIndex: row.entryIndex,
				docKind: row.docKind,
				valueKind: row.valueKind,
				searchValue: row.searchValue,
				sortValue: row.sortValue,
				sortDisplayValue: row.sortDisplayValue,
				sortDisplayValueIsPreview: row.sortDisplayValueIsPreview,
			};
			digest = await crypto_sha256_hex(JSON.stringify([digest, convexToJson(content)]));
		}
		if (page.isDone && (await rows(cutoff, true).first())) throw new Error("File metadata changed after its cutoff");
		return { cutoff, cursor: page.continueCursor, digest, count: page.page.length, done: page.isDone };
	},
});
export const s9_metadata_digest = internalAction({
	args: metadataPage,
	returns: metadataResult,
	handler: async (ctx, args): Promise<MetadataPage> => {
		let count = 0;
		for (let pageIndex = 0; ; pageIndex++) {
			const page: MetadataPage = await ctx.runQuery(internal.migrations.s9_metadata_page, args);
			count += page.count;
			if (page.done || pageIndex === 15) return { ...page, count };
			args = { ...args, cutoff: page.cutoff, digest: page.digest, cursor: page.cursor };
		}
	},
});

const inventory = { cutoff: v.number(), cursor: v.union(v.string(), v.null()) };
// The external runner checkpoints the work ID before starting this one-owner action.
export const s9_finish_draft = internalAction({
	args: draftJob,
	returns: draftAudit,
	handler: async (ctx, args): Promise<{ rows: number; sourceHash: string }> => {
		let phase = await ctx.runMutation(internal.migrations.s9_prepare, args);
		while (phase === "prepare") phase = await ctx.runMutation(internal.migrations.s9_prepare, args);
		await ctx.runMutation(internal.migrations.s9_publish, args);
		return await ctx.runMutation(internal.migrations.s9_audit, args);
	},
});
export const s9_cutoff = internalQuery({
	args: {},
	returns: v.number(),
	handler: async (ctx) => {
		await migrations_s9_db_idle(ctx);
		return Date.now();
	},
});
export const s9_receipts = internalQuery({
	args: {},
	returns: v.object({
		work: v.union(
			v.null(),
			v.object({ id: v.id("files_s9_draft_rebuilds"), proposalId: v.id("files_pending_updates"), phase: draftPhase }),
		),
		page: v.union(v.id("files_s9_draft_pages"), v.null()),
	}),
	handler: async (ctx) => {
		await migrations_s9_db_idle(ctx);
		const job = await ctx.db.query("files_s9_draft_rebuilds").first();
		return {
			work: job ? { id: job._id, proposalId: job.proposalId, phase: job.phase } : null,
			page: (await ctx.db.query("files_s9_draft_pages").first())?._id ?? null,
		};
	},
});
const savedFields = app_convex_schema.tables.files_plain_text_chunks.validator.fields;
export const s9_owners = internalQuery({
	args: { ...inventory, kind: v.union(v.literal("saved"), v.literal("draft")) },
	returns: paginationResultValidator(
		v.union(
			v.id("files_pending_updates"),
			v.object({
				id: v.id("files_nodes"),
				organizationId: savedFields.organizationId,
				workspaceId: savedFields.workspaceId,
			}),
		),
	),
	handler: async (ctx, args) => {
		await migrations_s9_db_idle(ctx);
		const opts = { cursor: args.cursor, numItems: 96, maximumBytesRead: 192 * 1024 };
		if (args.kind === "draft") {
			const page = await ctx.db
				.query("files_pending_updates")
				.withIndex("by_creation_time", (q) => q.lte("_creationTime", args.cutoff))
				.paginate(opts);
			return {
				...page,
				page: page.page.filter((p) => p.content || p.pendingReplacement?.yjsRootKind).map((p) => p._id),
			};
		}
		const page = await ctx.db
			.query("files_nodes")
			.withIndex("by_creation_time", (q) => q.lte("_creationTime", args.cutoff))
			.paginate(opts);
		return {
			...page,
			page: page.page
				.filter((n) => n.kind === "file" && n.contentHeadId)
				.map((n) => ({ id: n._id, organizationId: n.organizationId, workspaceId: n.workspaceId })),
		};
	},
});
// Keep the original tenant in the census. A deleted file can no longer supply its index prefix.
export const s9_owner_drained = internalQuery({
	returns: v.boolean(),
	args: {
		owner: v.union(
			v.object({
				kind: v.literal("saved"),
				id: v.id("files_nodes"),
				organizationId: savedFields.organizationId,
				workspaceId: savedFields.workspaceId,
			}),
			v.object({ kind: v.literal("draft"), id: v.id("files_pending_updates") }),
		),
	},
	handler: async (ctx, { owner }) => {
		await migrations_s9_db_idle(ctx);
		if (owner.kind === "draft") {
			const p = await ctx.db.get("files_pending_updates", owner.id);
			return (
				!(p?.content || p?.pendingReplacement?.yjsRootKind) &&
				!(await ctx.db
					.query("files_pending_plain_text_chunks")
					.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", owner.id))
					.first())
			);
		}
		if (await ctx.db.get("files_nodes", owner.id)) return false;
		const [search, metadata] = await Promise.all([
			ctx.db
				.query("files_plain_text_chunks")
				.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
					q
						.eq("organizationId", owner.organizationId)
						.eq("workspaceId", owner.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", owner.id),
				)
				.first(),
			ctx.db
				.query("files_metadata_docs")
				.withIndex("by_organization_workspace_source_fileNode", (q) =>
					q
						.eq("organizationId", owner.organizationId)
						.eq("workspaceId", owner.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", owner.id),
				)
				.first(),
		]);
		return !search && !metadata;
	},
});
const scan = {
	...inventory,
	table: v.union(v.literal("files_plain_text_chunks"), v.literal("files_pending_plain_text_chunks")),
	after: v.optional(v.number()),
};
export const s9_next_window = internalQuery({
	args: { cutoff: v.number() },
	returns: v.union(v.number(), v.null()),
	handler: async (ctx, args) => {
		await migrations_s9_db_idle(ctx);
		const pages = await Promise.all(
			(["files_plain_text_chunks", "files_pending_plain_text_chunks"] as const).map((table) =>
				ctx.db
					.query(table)
					.withIndex("by_creation_time", (q) => q.gt("_creationTime", args.cutoff))
					.first(),
			),
		);
		return pages.some(Boolean) ? Math.max(Date.now(), ...pages.map((row) => row?._creationTime ?? 0)) : null;
	},
});
const rowsAudit = v.object({
	cursor: v.string(),
	done: v.boolean(),
	count: v.number(),
	legacyId: v.union(v.id("files_plain_text_chunks"), v.id("files_pending_plain_text_chunks"), v.null()),
	ownerId: v.union(v.id("files_pending_updates"), v.id("files_nodes"), v.null()),
});
export const s9_rows_audit = internalQuery({
	args: scan,
	returns: rowsAudit,
	handler: async (ctx, args) => {
		await migrations_s9_db_idle(ctx);
		const rows = await ctx.db
			.query(args.table)
			.withIndex("by_creation_time", (q) =>
				args.after === undefined
					? q.lte("_creationTime", args.cutoff)
					: q.gt("_creationTime", args.after).lte("_creationTime", args.cutoff),
			)
			.paginate({ cursor: args.cursor, numItems: 192, maximumBytesRead: 256 * 1024 });
		const legacy = rows.page.find((row) => row.hasChunkAbove !== undefined);
		return {
			cursor: rows.continueCursor,
			done: rows.isDone,
			count: rows.page.length,
			legacyId: legacy?._id ?? null,
			ownerId: legacy?.sourceKind === "pending" ? legacy.pendingUpdateId : (legacy?.fileNodeId ?? null),
		};
	},
});

// Group small read-only pages so a full audit can reuse one CLI call.
type AuditPage = Infer<typeof rowsAudit>;
export const s9_scan_rows = internalAction({
	args: scan,
	returns: rowsAudit,
	handler: async (ctx, args): Promise<AuditPage> => {
		let total = 0;
		let cursor = args.cursor;
		for (let i = 0; ; i++) {
			const page: AuditPage = await ctx.runQuery(internal.migrations.s9_rows_audit, { ...args, cursor });
			total += page.count;
			if (page.done || page.legacyId || i === 15) return { ...page, count: total };
			cursor = page.cursor;
		}
	},
});

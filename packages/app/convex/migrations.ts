import { Migrations } from "@convex-dev/migrations";
import { components } from "./_generated/api.js";
import { convexToJson, getDocumentSize, v } from "convex/values";
import { internalQuery, type QueryCtx } from "./_generated/server.js";
import { crypto_sha256_hex } from "../server/crypto-utils.ts";
import { internalMutation, metadataMigrationMutation } from "./functions.ts";
import type { Doc, Id } from "./_generated/dataModel.js";
import app_convex_schema from "./schema.ts";
import { files_metadata_FIELD_PATH_MAX_LENGTH } from "../shared/files-metadata.ts";

// The schema lets a migration read through an index with `customRange`.
const app_migrations = new Migrations(components.migrations, {
	internalMutation,
	schema: app_convex_schema,
});

/**
 * Run from packages/app: `vp env exec pnpm exec convex run migrations:run_<migration_name>`.
 */
export const run = app_migrations.runner();

async function check_idle(ctx: Pick<QueryCtx, "db">) {
	const moves = await Promise.all([
		// A queued Move can exist before its cohort.
		...(["queued", "running", "awaiting_input", "stopping"] as const).map((status) =>
			ctx.db
				.query("activities")
				.withIndex("by_transferKind_status", (q) => q.eq("source.transferKind", "move").eq("status", status))
				.first(),
		),
		ctx.db
			.query("files_move_cohorts")
			.withIndex("by_deadline", (q) => q.lt("phase", "complete"))
			.first(),
		ctx.db
			.query("files_move_cohorts")
			.withIndex("by_deadline", (q) => q.gt("phase", "complete"))
			.first(),
	]);
	if (moves.some(Boolean)) throw new Error("Wait for active Moves before migrating metadata.");
	if (await ctx.db.query("files_index_runs").first())
		throw new Error("Wait for active index runs before migrating metadata.");
}

export const strip_metadata_paths = metadataMigrationMutation({
	args: {
		table: v.union(
			v.literal("files_metadata_docs"),
			v.literal("files_pending_metadata_docs"),
			v.literal("files_index_candidates"),
		),
		cursor: v.union(v.string(), v.null()),
		cutoff: v.number(),
		preview: v.boolean(),
	},
	handler: async (ctx, args) => {
		await check_idle(ctx);
		const page = await ctx.db
			.query(args.table)
			.withIndex("by_creation_time", (q) => q.lte("_creationTime", args.cutoff))
			.paginate({ cursor: args.cursor, numItems: 32, maximumBytesRead: 256 * 1024 });
		let changed = 0;
		for (const row of page.page) {
			let expected;
			if ("kind" in row) {
				if (row.kind !== "metadata" || row.value.path === undefined) continue;
				const { path: _path, ...value } = row.value;
				await ctx.db.patch("files_index_candidates", row._id, { value });
				expected = { ...row, value };
			} else {
				if (row.path === undefined) continue;
				if (row.sourceKind === "pending")
					await ctx.db.patch("files_pending_metadata_docs", row._id, { path: undefined });
				else await ctx.db.patch("files_metadata_docs", row._id, { path: undefined });
				const { path: _path, ...retained } = row;
				expected = retained;
			}
			// A mismatch aborts the whole page before any changed row can commit.
			const stored = await ctx.db.get(args.table, row._id);
			if (JSON.stringify(convexToJson(stored)) !== JSON.stringify(convexToJson(expected)))
				throw new Error("The path strip changed another field. The page was rolled back.");
			changed++;
		}
		const metrics = await ctx.meta.getTransactionMetrics();
		const costs = {
			rows: page.page.length,
			changed,
			bytesRead: metrics.bytesRead.used,
			bytesWritten: metrics.bytesWritten.used,
		};
		const receipt = { ...costs, done: page.isDone, cursor: page.continueCursor };
		if (args.preview) throw new Error("S10 strip preview rolled back " + JSON.stringify(receipt));
		return receipt;
	},
});

function saved_key_bytes(
	row: Extract<Doc<"files_metadata_docs">, { sourceKind: "committed" }>,
	index: "short" | "field",
) {
	const fields: (string | undefined)[] = [
		row.organizationId,
		row.workspaceId,
		row.sourceKind,
		row.fileNodeId,
		row.moveView?.cohortId,
		row.moveView?.view,
	];
	if (index === "field") fields.push(row.fieldPath);
	fields.push(row._id);
	// Count string tags, terminators and escaped NUL bytes. Include the implicit creation time.
	const encoder = new TextEncoder();
	const bytes = fields.reduce<number>(
		(n, s) => n + (s === undefined ? 1 : 2 + encoder.encode(s.replaceAll("\0", "\0\0")).length),
		9,
	);
	if (bytes >= 2500) throw new Error("Metadata key exceeds the native ordered prefix.");
	return bytes;
}

export const audit_metadata_paths = internalQuery({
	args: {
		table: v.union(
			v.literal("files_metadata_docs"),
			v.literal("files_pending_metadata_docs"),
			v.literal("files_index_candidates"),
		),
		cutoff: v.number(),
		after: v.optional(v.number()),
		cursor: v.union(v.string(), v.null()),
		digest: v.string(),
		savedWitness: v.optional(v.boolean()),
	},
	returns: v.object({
		cursor: v.string(),
		done: v.boolean(),
		rows: v.number(),
		legacy: v.number(),
		digest: v.string(),
		maxFieldBytes: v.number(),
		maxSavedKeyBytes: v.number(),
		maxRowBytes: v.number(),
		witness: v.optional(v.array(v.array(v.string()))),
	}),
	handler: async (ctx, args) => {
		await check_idle(ctx);
		const page = await ctx.db
			.query(args.table)
			.withIndex("by_creation_time", (q) =>
				args.after === undefined
					? q.lte("_creationTime", args.cutoff)
					: q.gt("_creationTime", args.after).lte("_creationTime", args.cutoff),
			)
			.paginate({ cursor: args.cursor, numItems: 512, maximumBytesRead: 256 * 1024 });
		let digest = args.digest;
		let legacy = 0;
		let maxFieldBytes = 0;
		let maxSavedKeyBytes = 0;
		let maxRowBytes = 0;
		const witness: string[][] | undefined = args.savedWitness ? [] : undefined;
		const encoder = new TextEncoder();
		function field_bytes(field: string) {
			const bytes = encoder.encode(field).length;
			const maxUnits = field.startsWith("metadata.") ? "metadata.".length + 128 : files_metadata_FIELD_PATH_MAX_LENGTH;
			if (field.length > maxUnits) throw new Error("Stored metadata field exceeds the measured key size.");
			return bytes;
		}
		for (const row of page.page) {
			maxRowBytes = Math.max(maxRowBytes, getDocumentSize(row));
			if ("kind" in row) {
				if (row.kind !== "metadata") {
					digest = await crypto_sha256_hex(JSON.stringify([digest, convexToJson(row)]));
					continue;
				}
				const { path, ...value } = row.value;
				if (path !== undefined) legacy++;
				maxFieldBytes = Math.max(maxFieldBytes, field_bytes(value.fieldPath));
				digest = await crypto_sha256_hex(JSON.stringify([digest, convexToJson({ ...row, value })]));
			} else {
				const { path, ...value } = row;
				if (path !== undefined) legacy++;
				maxFieldBytes = Math.max(maxFieldBytes, field_bytes(row.fieldPath));
				if (row.sourceKind === "committed")
					maxSavedKeyBytes = Math.max(maxSavedKeyBytes, saved_key_bytes(row, "field"));
				const retained = convexToJson(value);
				digest = await crypto_sha256_hex(JSON.stringify([digest, retained]));
				if (witness && row.sourceKind === "committed") {
					// Store hashes only. Row identity matters outside a legitimately rebuilt file.
					const { _id, _creationTime, ...logical } = value;
					witness.push([
						row.fileNodeId,
						_id,
						await crypto_sha256_hex(JSON.stringify(retained)),
						await crypto_sha256_hex(JSON.stringify(convexToJson(logical))),
					]);
				}
			}
		}
		return {
			cursor: page.continueCursor,
			done: page.isDone,
			rows: page.page.length,
			legacy,
			digest,
			maxFieldBytes,
			maxSavedKeyBytes,
			maxRowBytes,
			...(witness ? { witness } : {}),
		};
	},
});

export const metadata_path_cutoff = internalQuery({
	args: {},
	returns: v.number(),
	handler: async (ctx) => {
		await check_idle(ctx);
		return Date.now() - 1;
	},
});

const probe_args = {
	fileNodeId: v.id("files_nodes"),
	cohortId: v.id("files_move_cohorts"),
	view: v.union(v.literal("normal"), v.literal("before"), v.literal("after")),
	index: v.union(v.literal("short"), v.literal("field")),
};

async function measure_page(
	ctx: QueryCtx,
	node: Doc<"files_nodes">,
	fileNodeId: Id<"files_nodes">,
	moveView: { cohortId: Id<"files_move_cohorts">; view: "before" | "after" } | undefined,
	index: "short" | "field",
) {
	const before = await ctx.meta.getTransactionMetrics();
	const page = await ctx.db
		.query("files_metadata_docs")
		.withIndex(
			index === "short"
				? "by_organization_workspace_source_fileNode"
				: "by_organization_workspace_source_fileNode_fieldPath",
			(q) =>
				q
					.eq("organizationId", node.organizationId)
					.eq("workspaceId", node.workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", fileNodeId)
					.eq("moveView.cohortId", moveView?.cohortId)
					.eq("moveView.view", moveView?.view),
		)
		.paginate({ cursor: null, numItems: 1 });
	const after = await ctx.meta.getTransactionMetrics();
	const row = page.page[0];
	if (
		row &&
		(row.sourceKind !== "committed" ||
			row.fileNodeId !== fileNodeId ||
			row.organizationId !== node.organizationId ||
			row.workspaceId !== node.workspaceId ||
			row.moveView?.cohortId !== moveView?.cohortId ||
			row.moveView?.view !== moveView?.view)
	)
		throw new Error("Native metadata range returned a different file, tenant or Move view.");
	const size = (s: string) => new TextEncoder().encode(s).length;
	const keyBytes = row ? saved_key_bytes(row, index) : null;
	return {
		rows: page.page.length,
		more: !page.isDone,
		keyBytes,
		fieldBytes: row ? size(row.fieldPath) : null,
		cursorBytes: page.isDone ? null : size(page.continueCursor),
		documentsRead: after.documentsRead.used - before.documentsRead.used,
		bytesRead: after.bytesRead.used - before.bytesRead.used,
	};
}

export const sample_metadata_page = internalQuery({
	args: probe_args,
	handler: async (ctx, args) => {
		await check_idle(ctx);
		const node = await ctx.db.get("files_nodes", args.fileNodeId);
		if (!node) throw new Error("Choose an existing QA file with saved metadata.");
		return measure_page(
			ctx,
			node,
			node._id,
			args.view === "normal" ? undefined : { cohortId: args.cohortId, view: args.view },
			args.index,
		);
	},
});

export const preview_metadata_cursor = metadataMigrationMutation({
	args: { ...probe_args, key: v.union(v.literal("ascii"), v.literal("unicode"), v.literal("frontmatter")) },
	handler: async (ctx, args) => {
		await check_idle(ctx);
		const node = await ctx.db.get("files_nodes", args.fileNodeId);
		if (!node) throw new Error("Choose an existing QA file with saved metadata.");
		const { _id, _creationTime, ...header } = node;
		const fileNodeId = await ctx.db.insert("files_nodes", header);
		const fieldPath =
			args.key === "unicode"
				? "metadata." + "界".repeat(128)
				: "frontmatter." + (args.key === "ascii" ? "z" : "界").repeat(148);
		const moveView = args.view === "normal" ? undefined : { cohortId: args.cohortId, view: args.view };
		const fields = {
			organizationId: node.organizationId,
			workspaceId: node.workspaceId,
			fileNodeId,
			sourceKind: "committed" as const,
			restrictedScopeNodeId: null,
			treePath: node.treePath,
			docKind: "field" as const,
			fieldPath,
			moveView,
		};
		// A sibling and a different view must be outside the physical page.
		await ctx.db.insert("files_metadata_docs", { ...fields, fileNodeId: _id, fieldPath: "metadata.a" });
		await ctx.db.insert("files_metadata_docs", {
			...fields,
			moveView: moveView ? undefined : { cohortId: args.cohortId, view: "before" },
			fieldPath: "metadata.a",
		});
		await ctx.db.insert("files_metadata_docs", fields);
		await ctx.db.insert("files_metadata_docs", fields);
		const proof = await measure_page(ctx, node, fileNodeId, moveView, args.index);
		if (
			!proof.more ||
			proof.rows !== 1 ||
			proof.fieldBytes !== { ascii: 160, unicode: 393, frontmatter: 456 }[args.key] ||
			!proof.cursorBytes
		)
			throw new Error("Metadata probe did not reach the expected native continuation.");
		throw new Error("S10 native preview rolled back " + JSON.stringify(proof));
	},
});

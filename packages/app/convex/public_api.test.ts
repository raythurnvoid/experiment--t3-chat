import { R2 } from "@convex-dev/r2";
import { Workpool } from "@convex-dev/workpool";
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import { getFunctionName, type FunctionArgs } from "convex/server";
import type { Id, TableNames } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server.js";
import {
	test_add_people_before_scope_job,
	test_convex,
	test_db_hold_move_source,
	test_drain_billing_usage_event_outbox,
	test_fill_saved_file_with_max_chunks,
	test_finish_archive_jobs,
	test_finish_index_queue,
	test_finish_transfer_run,
	test_run_with_flush,
	test_finish_file_index,
	test_folder_chain_path,
	test_get_file_yjs_pointers,
	test_LIMITS_AT_75_PERCENT,
	test_mocks,
	test_mocks_fill_db_with,
	test_rename_node,
	test_seed_folder_chain,
	test_push_empty_yjs_update,
	test_spy_handler,
	test_move_nodes,
	test_paged_index_entries,
} from "./setup.test.ts";
import { files_ROOT_ID, files_u8_to_array_buffer } from "../server/files.ts";
import { files_content_heads_db_wrap } from "../server/files-content-heads.ts";
import { files_yjs_doc_create_from_array_buffer_update } from "../shared/files-yjs.ts";
import {
	files_yjs_doc_create_from_text,
	files_yjs_doc_get_text,
	files_yjs_doc_update_from_text,
} from "../shared/files-tiptap.ts";
import { r2_confirmed_object_delete, r2_server_side_copy } from "./r2_client.ts";
import { r2_create_asset_key, r2_PUT_MAY_ARRIVE_MARGIN_MS } from "./r2_assets.ts";
import { access_control_db_ensure_role_assignment } from "./access_control.ts";
import { create_file_upload_targets, prepare_file_write } from "./public_api.ts";
import {
	get_by_path,
	get_file_content_materialization_state,
	read_file_content_from_chunks,
	resolve_new_node_path,
} from "./files_nodes.ts";
import { db_insert_file_text_content } from "./files_nodes_create.ts";
import { stage_trusted_yjs_update } from "./files_pending_updates.ts";
import { delete_paths, get_paths, transfer_paths } from "./public_api_files_organize.ts";
import { public_api_files_query_http } from "./public_api_files_query.ts";
import { files_nodes_db_create_node_recursively_at_path } from "./files_nodes_create_db.ts";
import { files_metadata_db_write_entries } from "./files_metadata_db.ts";
import { mock_transfer_storage } from "./files_transfer.setup.test.ts";
import { grant_plugin_file_access } from "./plugins.setup.test.ts";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import { organizations_db_create_workspace } from "./organizations.ts";
import { crypto_random_hex, crypto_seal_cursor, crypto_sha256_hex } from "../server/crypto-utils.ts";
import {
	files_metadata_MAX_FRONTMATTER_FIELDS,
	files_metadata_MAX_STRING_VALUE_BYTES,
	files_metadata_validate_entries,
} from "../shared/files-metadata.ts";
import { plugins_file_grants_db_ensure_pair } from "../server/plugins-file-grants.ts";
import {
	files_get_utf8_byte_size,
	files_INVALID_CONTENT_TYPE_MESSAGE,
	files_MAX_UNMATERIALIZED_YJS_UPDATE_BYTES,
	files_MAX_UNMATERIALIZED_YJS_UPDATE_COUNT,
	files_NAME_MAX_LENGTH,
	files_NEW_FOLDER_DEPTH_MAX,
	files_PATH_MAX_LENGTH,
	files_REQUEST_FOLDER_PREFIXES_MAX,
	files_STORED_PATH_MAX_LENGTH,
} from "../shared/files.ts";
import {
	organizations_GLOBAL_GITHUB_WORKSPACE_ID,
	organizations_GLOBAL_ORGANIZATION_ID,
} from "../shared/organizations.ts";
import type { api_schemas_Main } from "../shared/api-schemas.ts";
import type { plugins_Capability } from "../shared/plugins.ts";
import { quotas_db_ensure, quotas_db_get } from "./quotas.ts";
import { rate_limiter_check_by_key, rate_limiter_limit_by_key } from "./rate_limiter.ts";
import { Doc as YDoc, encodeStateAsUpdate } from "yjs";
import { files_sort_text_key } from "../shared/files-sort.ts";

const r2Objects = new Map<string, string | ArrayBuffer>();
const r2ObjectMetadata = new Map<string, { size: number; etag: string }>();

function install_r2_object_reads() {
	r2Objects.clear();
	r2ObjectMetadata.clear();
	vi.spyOn(R2.prototype, "generateUploadUrl").mockImplementation(async (customKey?: string) => {
		const key = customKey ?? "test-upload-key";
		return { key, url: `https://r2.test/upload?key=${encodeURIComponent(key)}` };
	});
	vi.spyOn(R2.prototype, "getUrl").mockImplementation(
		async (key: string) => `https://r2.test/object?key=${encodeURIComponent(key)}`,
	);
	vi.spyOn(R2.prototype, "syncMetadata").mockResolvedValue(undefined);
	vi.spyOn(r2_confirmed_object_delete, "delete_object").mockImplementation(async (_ctx, key) => {
		r2Objects.delete(key);
		r2ObjectMetadata.delete(key);
	});
	// Copy inside the in-memory R2 map instead of calling the component's real S3 client. Mirror the
	// real action: verify the source against the expected identity before copying.
	vi.spyOn(r2_server_side_copy, "copy_object").mockImplementation(async (_ctx, args) => {
		const body = r2Objects.get(args.sourceKey);
		const metadata = r2ObjectMetadata.get(args.sourceKey);
		if (body === undefined && metadata === undefined) {
			return { outcome: "source_missing" as const };
		}
		const size = metadata?.size ?? (typeof body === "string" ? body.length : (body?.byteLength ?? 0));
		const etag = metadata?.etag;
		if (
			(args.expectedSize !== undefined && size !== args.expectedSize) ||
			(args.expectedEtag !== undefined && (etag === undefined || etag !== args.expectedEtag))
		) {
			return { outcome: "source_changed" as const };
		}
		r2Objects.set(args.destinationKey, body ?? "");
		if (metadata !== undefined) {
			r2ObjectMetadata.set(args.destinationKey, metadata);
		}
		return { outcome: "copied" as const, size, etag };
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			const urlString = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
			if (urlString.startsWith("https://r2.test/upload?key=") && init?.method === "PUT") {
				const key = decodeURIComponent(urlString.slice("https://r2.test/upload?key=".length));
				r2Objects.set(
					key,
					init.body instanceof ArrayBuffer || typeof init.body === "string"
						? init.body
						: init.body
							? await new Response(init.body).arrayBuffer()
							: "",
				);
				return new Response(null, { status: 200 });
			}
			if (!urlString.startsWith("https://r2.test/object?key=")) {
				return new Response(null, { status: 404 });
			}

			const key = decodeURIComponent(urlString.slice("https://r2.test/object?key=".length));
			const body = r2Objects.get(key);
			const metadata = r2ObjectMetadata.get(key);
			const headers = new Headers(init?.headers);
			const range = headers.get("Range")?.match(/^bytes=(\d+)-(\d+)$/u);
			if (body !== undefined && range) {
				const bytes = typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body);
				const etag = metadata?.etag ?? `"${await crypto_sha256_hex(bytes)}"`;
				if (headers.has("If-Match") && headers.get("If-Match") !== etag) return new Response(null, { status: 412 });
				const start = Number(range[1]);
				if (start >= bytes.byteLength) return new Response(null, { status: 416 });
				const end = Math.min(Number(range[2]), bytes.byteLength - 1);
				return new Response(bytes.slice(start, end + 1), {
					status: 206,
					headers: {
						"Content-Range": `bytes ${start}-${end}/${bytes.byteLength}`,
						ETag: etag,
					},
				});
			}
			return body === undefined
				? new Response(null, { status: 404 })
				: new Response(body, {
						status: 200,
						headers:
							metadata === undefined ? undefined : { "Content-Length": String(metadata.size), ETag: metadata.etag },
					});
		}),
	);
}

function defer_download_url() {
	let markStarted: (() => void) | null = null;
	let release: (() => void) | null = null;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const signerExpiresIn: number[] = [];
	vi.spyOn(R2.prototype, "getUrl").mockImplementation(async (key: string, options?: { expiresIn?: number }) => {
		signerExpiresIn.push(options?.expiresIn ?? 900);
		markStarted?.();
		await gate;
		return `https://r2.test/object?key=${encodeURIComponent(key)}`;
	});
	return { started, release: () => release?.(), signerExpiresIn };
}

function auth_headers(token: string) {
	return {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
	};
}

async function seed_signed_in_membership(args: { t: ReturnType<typeof test_convex>; clerkUserId: string }) {
	return await args.t.run(async (ctx) => {
		const userId = await ctx.db.insert("users", {
			clerkUserId: args.clerkUserId,
		});
		return await test_mocks_fill_db_with.membership(ctx, { userId });
	});
}

async function seed_public_file_write_stage(args: {
	t: ReturnType<typeof test_convex>;
	db: Awaited<ReturnType<typeof seed_signed_in_membership>>;
	path: string;
	expiresAt: number;
}) {
	return await args.t.run(async (ctx) => {
		const now = Date.now();
		const insert_asset = async (kind: "yjs_snapshot" | "content_snapshot") =>
			await ctx.db.insert("files_r2_assets", {
				organizationId: args.db.organizationId,
				workspaceId: args.db.workspaceId,
				kind,
				r2Bucket: "test-bucket",
				size: 1,
				createdBy: args.db.userId,
				unfinalizedExpiresAt: args.expiresAt,
				updatedAt: now,
			});
		const yjsSnapshotAssetId = await insert_asset("yjs_snapshot");
		const contentSnapshotAssetId = await insert_asset("content_snapshot");
		const stageId = await ctx.db.insert("public_api_file_write_stages", {
			force: false,
			requestReadOnly: false,
			organizationId: args.db.organizationId,
			workspaceId: args.db.workspaceId,
			userId: args.db.userId,
			path: args.path,
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			yjsSnapshotAssetId,
			contentSnapshotAssetId,
			expiresAt: args.expiresAt,
			updatedAt: now,
		});
		const keys = [yjsSnapshotAssetId, contentSnapshotAssetId].map((assetId) =>
			r2_create_asset_key({
				organizationId: args.db.organizationId,
				workspaceId: args.db.workspaceId,
				assetId,
			}),
		);
		return { stageId, yjsSnapshotAssetId, contentSnapshotAssetId, keys };
	});
}

async function seed_public_api_grant(args: {
	t: ReturnType<typeof test_convex>;
	organizationId: Id<"organizations">;
	workspaceId: Id<"organizations_workspaces">;
	userId: Id<"users">;
	token: string;
	scopes?: Array<"files:list" | "files:read" | "files:download">;
}) {
	await args.t.mutation(internal.public_api.create_grant, {
		organizationId: args.organizationId,
		workspaceId: args.workspaceId,
		userId: args.userId,
		threadId: null,
		principalKey: "grant_public_test",
		tokenHash: await crypto_sha256_hex(args.token),
		scopes: args.scopes ?? ["files:list", "files:read"],
		pathPrefix: null,
		now: Date.now(),
	});
}

async function seed_markdown_file(args: {
	t: ReturnType<typeof test_convex>;
	organizationId: Id<"organizations">;
	workspaceId: Id<"organizations_workspaces">;
	userId: Id<"users">;
	path: string;
	committedMarkdown: string;
	pendingMarkdown?: string;
}) {
	const nodeId = await test_run_with_flush(args.t, async (ctx) => {
		const now = Date.now();
		const name = args.path.split("/").at(-1);
		if (!name) {
			throw new Error("Expected a file path");
		}
		const parentPath = args.path.slice(0, args.path.lastIndexOf("/")) || "/";
		let parentId: Id<"files_nodes"> | typeof files_ROOT_ID = files_ROOT_ID;
		if (parentPath !== "/") {
			const existingParent = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", parentPath)
						.eq("archiveOperationId", null),
				)
				.first();
			if (existingParent) {
				parentId = existingParent._id;
			} else {
				const parentName = parentPath.split("/").at(-1);
				if (!parentName) {
					throw new Error("Expected a parent folder path");
				}
				parentId = await ctx.db.insert("files_nodes", {
					readOnly: false,
					readOnlyDecisionId: null,
					organizationId: args.organizationId,
					workspaceId: args.workspaceId,
					path: parentPath,
					treePath: `${parentPath}/`,
					pathDepth: parentPath.split("/").filter(Boolean).length,
					lowercaseExtension: null,
					name: parentName,
					sortName: files_sort_text_key(parentName),
					kind: "folder",
					parentId: files_ROOT_ID,
					createdBy: args.userId,
					updatedBy: args.userId,
					updatedAt: now,
					contentType: null,
					assetId: null,
					pendingContentVersion: 1,
					contentByteSize: null,
					textKind: null,
					collaborationEnabled: null,
					yjsSnapshotId: null,
					yjsLastSequenceId: null,
					statsId: null,
					contentTooLargeByteSize: null,
					contentShapeMismatchAt: null,
					contentYjsStateTooLargeByteSize: null,
					restrictedScopeNodeId: null,
					extendedScopeNodeId: null,
					isRestrictedScopeRoot: false,
					archiveOperationId: null,
				});
			}
		}

		const baseYjsDoc = new YDoc();
		// A `.md` fixture builds a rich text document by definition.
		const baseYjsDocFromMarkdown = files_yjs_doc_update_from_text({
			mut_yjsDoc: baseYjsDoc,
			text: args.committedMarkdown,
			rootKind: "rich_text",
		});
		if (baseYjsDocFromMarkdown._nay) {
			throw new Error(baseYjsDocFromMarkdown._nay.message);
		}
		const baseMarkdownResult = files_yjs_doc_get_text({
			yjsDoc: baseYjsDoc,
			rootKind: "rich_text",
		});
		if (baseMarkdownResult._nay) {
			throw new Error(baseMarkdownResult._nay.message);
		}

		const markdownAssetId = await ctx.db.insert("files_r2_assets", {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			kind: "content",
			r2Bucket: "test-bucket",
			size: files_get_utf8_byte_size(baseMarkdownResult._yay),
			createdBy: args.userId,
			updatedAt: now,
		});
		const markdownAssetKey = r2_create_asset_key({
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			assetId: markdownAssetId,
		});
		await ctx.db.patch("files_r2_assets", markdownAssetId, {
			r2Key: markdownAssetKey,
		});
		r2Objects.set(markdownAssetKey, baseMarkdownResult._yay);

		const yjsSnapshotUpdate = files_u8_to_array_buffer(encodeStateAsUpdate(baseYjsDoc));
		baseYjsDoc.destroy();
		const yjsSnapshotAssetId = await ctx.db.insert("files_r2_assets", {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			kind: "yjs_snapshot",
			r2Bucket: "test-bucket",
			size: yjsSnapshotUpdate.byteLength,
			createdBy: args.userId,
			updatedAt: now,
		});
		const yjsSnapshotAssetKey = r2_create_asset_key({
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			assetId: yjsSnapshotAssetId,
		});
		await ctx.db.patch("files_r2_assets", yjsSnapshotAssetId, {
			r2Key: yjsSnapshotAssetKey,
		});
		r2Objects.set(yjsSnapshotAssetKey, yjsSnapshotUpdate);

		const fileNodeId = await ctx.db.insert("files_nodes", {
			readOnly: false,
			readOnlyDecisionId: null,
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			path: args.path,
			treePath: args.path,
			pathDepth: args.path.split("/").filter(Boolean).length,
			lowercaseExtension: name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : null,
			name,
			sortName: files_sort_text_key(name),
			kind: "file",
			contentType: "text/markdown;charset=utf-8",
			assetId: markdownAssetId,
			pendingContentVersion: 1,
			contentByteSize: null,
			textKind: "rich_text",
			parentId,
			createdBy: args.userId,
			updatedBy: args.userId,
			updatedAt: now,
			collaborationEnabled: true,
			yjsSnapshotId: null,
			yjsLastSequenceId: null,
			statsId: null,
			contentTooLargeByteSize: null,
			contentShapeMismatchAt: null,
			contentYjsStateTooLargeByteSize: null,
			restrictedScopeNodeId: null,
			extendedScopeNodeId: null,
			isRestrictedScopeRoot: false,
			archiveOperationId: null,
		});
		const yjsSnapshotId = await ctx.db.insert("files_yjs_snapshots", {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			fileNodeId,
			sequence: 0,
			assetId: yjsSnapshotAssetId,
			createdBy: args.userId,
			updatedBy: args.userId,
			updatedAt: now,
		});
		const yjsLastSequenceId = await ctx.db.insert("files_yjs_docs_last_sequences", {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			fileNodeId,
			lastSequence: 0,
			unmaterializedUpdateCount: 0,
			unmaterializedUpdateBytes: 0,
			lineageGeneration: 0,
		});
		await ctx.db.patch("files_nodes", fileNodeId, {
			yjsSnapshotId,
			yjsLastSequenceId,
		});
		return fileNodeId;
	});

	if (args.pendingMarkdown != null) {
		// Mirror the agent flow: stage the text under a server-side batch, then run the finishing
		// action that carries only ids; the action reconstructs the base from the seeded snapshot.
		const batch = await args.t.mutation(
			internal.files_pending_updates.create_file_pending_update_operation_batch_internal,
			{
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				userId: args.userId,
				target: { kind: "saved", id: nodeId },
				expectedPendingContentVersion: (await args.t.run((ctx) => ctx.db.get("files_nodes", nodeId)))!
					.pendingContentVersion,
			},
		);
		if (batch._nay) {
			throw new Error(batch._nay.message);
		}
		const staged = await args.t.mutation(internal.files_pending_updates.stage_file_pending_update_text_input_internal, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			userId: args.userId,
			operationBatchId: batch._yay.operationBatchId,
			role: "unstaged",
			text: args.pendingMarkdown,
		});
		if (staged._nay) {
			throw new Error(staged._nay.message);
		}
		const pending = await args.t.action(internal.files_pending_updates.upsert_file_pending_update_internal_action, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			userId: args.userId,
			target: { kind: "saved", id: nodeId },
			operationBatchId: batch._yay.operationBatchId,
		});
		if (pending._nay) {
			throw new Error(pending._nay.message);
		}
	}

	return nodeId;
}

async function finish_saved_file_content(t: ReturnType<typeof test_convex>, nodeId: Id<"files_nodes">) {
	await t.finishInProgressScheduledFunctions();
	const node = await t.run((ctx) => ctx.db.get("files_nodes", nodeId));
	if (!node) throw new Error("Expected the saved file");
	// These fixtures are member-owned workspace files.
	const scope = {
		organizationId: node.organizationId as Id<"organizations">,
		workspaceId: node.workspaceId as Id<"organizations_workspaces">,
		nodeId,
	};
	const state = await t.query(internal.files_nodes.get_file_content_materialization_state, scope);
	if (!state || state.yjsLastSequenceDoc.lastSequence === state.yjsSnapshotDoc.sequence) return;
	expect(
		await t.action(internal.files_nodes_content.materialize_file_content, {
			...scope,
			userId: node.createdBy as Id<"users">,
			targetSequence: state.yjsLastSequenceDoc.lastSequence,
		}),
	).toEqual({ _yay: null });
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("public files content search", () => {
	test("returns only saved matches in the key's workspace and folder, with the account's own access", async () => {
		vi.useFakeTimers();
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-search" });
		const other = await t.run((ctx) =>
			organizations_db_create_workspace(ctx, {
				...db,
				name: "other",
				description: "",
				now: Date.now(),
			}),
		);
		if (other._nay) throw new Error(other._nay.message);
		const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const seed = async (
			workspaceId: Id<"organizations_workspaces">,
			path: string,
			committedMarkdown: string,
			pendingMarkdown?: string,
		) => {
			const scope = { ...db, workspaceId };
			const nodeId = await seed_markdown_file({ t, ...scope, path, committedMarkdown, pendingMarkdown });
			await test_run_with_flush(t, async (ctx) => {
				const result = await db_insert_file_text_content(ctx, {
					...scope,
					nodeId,
					rootKind: "rich_text",
					textContent: committedMarkdown,
				});
				if (result._nay) throw new Error(result._nay.message);
			});
			return nodeId;
		};
		const sharedId = await seed(db.workspaceId, "/notes/one.md", "a searchable sentence", "unpublished proposal");
		await seed(db.workspaceId, "/notes-old/two.md", "searchable sponsor only");
		await seed(other._yay.workspaceId, "/notes/foreign.md", "searchable foreign file");
		const staleId = await seed(db.workspaceId, "/notes/stale.md", "searchable stale snippet");
		await test_run_with_flush(t, async (ctx) => {
			const node = (await ctx.db.get("files_nodes", staleId))!;
			const hit = await ctx.db
				.query("files_plain_text_chunks")
				.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
					q
						.eq("organizationId", db.organizationId)
						.eq("workspaceId", db.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", staleId),
				)
				.unique();
			expect(hit, "the retained hit still belongs to the current file").toMatchObject({
				contentHeadId: node.contentHeadId,
				plainTextChunk: expect.stringContaining("searchable stale"),
			});
			const exact = await ctx.db
				.query("files_text_chunks")
				.withIndex("by_contentHead_yjsSeq_chunk", (q) => q.eq("contentHeadId", node.contentHeadId))
				.unique();
			await ctx.db.delete("files_text_chunks", exact!._id);
		});
		const account = await asOwner.mutation(api.access_control.create_service_account, {
			membershipId: db.membershipId,
			name: "Search reader",
		});
		if (account._nay) throw new Error(account._nay.message);
		const serviceAccountId = account._yay.serviceAccountId;
		expect(
			await asOwner.mutation(api.access_control.set_service_account_grant, {
				membershipId: db.membershipId,
				serviceAccountId,
				resource: { kind: "file", nodeId: sharedId },
				level: "read",
			}),
		).toEqual({ _yay: null });

		for (const binding of [null, serviceAccountId]) {
			const created = await asOwner.mutation(api.public_api.api_credential_create, {
				membershipId: db.membershipId,
				serviceAccountId: binding,
				name: "Search",
				scopes: ["files:list", "files:read"],
			});
			if (created._nay) throw new Error(created._nay.message);
			const search = async (query: string, folderPath?: string) => {
				const response = await t.fetch("/api/v1/files/search", {
					method: "POST",
					headers: auth_headers(created._yay.credential),
					body: JSON.stringify({ query, folderPath }),
				});
				expect(response.status).toBe(200);
				return await response.json();
			};
			const shared = {
				path: "/notes/one.md",
				snippet: expect.stringContaining("a searchable sentence"),
				lineStart: 1,
			};
			const sponsor = {
				path: "/notes-old/two.md",
				snippet: expect.stringContaining("searchable sponsor only"),
				lineStart: 1,
			};
			const all = await search("searchable");
			const matches = binding === null ? [shared, sponsor] : [shared];
			expect(all.items).toHaveLength(matches.length);
			expect(all.items).toEqual(expect.arrayContaining(matches));
			expect(await search("searchable", "/notes")).toEqual({ items: [shared], nextCursor: null, searchedTop: false });
			expect(await search("unpublished")).toEqual({ items: [], nextCursor: null, searchedTop: false });
		}
	});

	test("pages through saved chunks and binds the cursor to the key and search", async () => {
		vi.useFakeTimers();
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-search-pages" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const create_key = async (name: string) => {
			const created = await asUser.mutation(api.public_api.api_credential_create, {
				membershipId: db.membershipId,
				serviceAccountId: null,
				name,
				scopes: ["files:list", "files:read", "files:write"],
			});
			if (created._nay) throw new Error(created._nay.message);
			return created._yay.credential;
		};
		const key = await create_key("Page reader");
		const otherKey = await create_key("Another reader");
		// Two of these lines cannot fit in one indexed chunk.
		const content = Array.from({ length: 34 }, (_, i) => `ledger ${i} ${"x".repeat(680)}\n`).join("");
		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(key),
			body: JSON.stringify({ path: "/pages.txt", content, nonCollaborative: true }),
		});
		expect(written.status).toBe(200);
		await test_finish_file_index(t, ((await written.json()) as { nodeId: Id<"files_nodes"> }).nodeId);
		const page = (body: Record<string, unknown> = {}, credential = key) =>
			t.fetch("/api/v1/files/search", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify({ query: "ledger", ...body }),
			});
		const first = await page();
		expect(first.status).toBe(200);
		const { items, nextCursor } = await first.json();
		expect(nextCursor).toEqual(expect.any(String));
		for (const [body, credential] of [
			[{ cursor: "invalid" }, key],
			[{ cursor: nextCursor, query: "other" }, key],
			[{ cursor: nextCursor, folderPath: "/elsewhere" }, key],
			[{ cursor: nextCursor }, otherKey],
		] as const) {
			const invalid = await page(body, credential);
			expect(invalid.status).toBe(400);
			expect(await invalid.json()).toMatchObject({ errorCode: "invalid_cursor" });
		}
		const second = await page({ cursor: nextCursor });
		expect(second.status).toBe(200);
		const last = await second.json();
		expect(last.nextCursor).toBeNull();
		const lines = [...items, ...last.items].map((item) => item.lineStart).sort((a, b) => a - b);
		expect(lines).toEqual(Array.from({ length: 34 }, (_, i) => i + 1));
	});

	test("requires both list and read scopes and a workspace API key", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-search-scope" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const grant = crypto_random_hex(32);
		await seed_public_api_grant({ t, ...db, token: grant });
		const credentials = [grant];
		for (const scope of ["files:list", "files:read"] as const) {
			const key = await asUser.mutation(api.public_api.api_credential_create, {
				membershipId: db.membershipId,
				serviceAccountId: null,
				name: "Single scope",
				scopes: [scope],
			});
			if (key._nay) throw new Error(key._nay.message);
			credentials.push(key._yay.credential);
		}
		for (const credential of credentials) {
			const response = await t.fetch("/api/v1/files/search", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify({ query: "searchable" }),
			});
			expect(response.status).toBe(403);
		}
	});
});

describe("public_api_http_read_file", () => {
	async function create_fixture(size = 6) {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-byte-reader" });
		const token = crypto_random_hex(32);
		await seed_public_api_grant({ t, ...db, token, scopes: ["files:read", "files:download"] });
		const nodeId = await seed_markdown_file({ t, ...db, path: "/data.bin", committedMarkdown: "unused\n" });
		const data = Uint8Array.from({ length: size }, (_, index) => [0, 255, 128, 10, 13, 1][index % 6]!);
		let r2Key = "";
		await test_run_with_flush(t, async (ctx) => {
			const node = await ctx.db.get("files_nodes", nodeId);
			const asset = node?.assetId && (await ctx.db.get("files_r2_assets", node.assetId));
			if (!asset?.r2Key) throw new Error("Missing fixture asset");
			r2Key = asset.r2Key;
			await ctx.db.patch("files_nodes", nodeId, {
				textKind: null,
				collaborationEnabled: null,
				yjsSnapshotId: null,
				yjsLastSequenceId: null,
				contentType: "application/octet-stream",
			});
			await ctx.db.patch("files_r2_assets", asset._id, { size: data.byteLength });
			r2Objects.set(r2Key, data.buffer);
		});
		const read = (body: Record<string, unknown> = {}, credential = token) =>
			t.fetch("/api/v1/files/read", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify({ path: "/data.bin", ...body }),
			});
		return { t, db, token, nodeId, data, read, r2Key };
	}

	test("returns raw pages and repeats a cursor without mixing bytes", async () => {
		const { read, data } = await create_fixture(1024 * 1024 + 6);
		const first = await read();
		expect(first.status).toBe(200);
		expect(new Uint8Array(await first.arrayBuffer())).toEqual(data.slice(0, 1024 * 1024));
		expect(first.headers.get("Content-Type")).toBe("application/octet-stream");
		expect(first.headers.get("Cache-Control")).toBe("no-store");
		expect(first.headers.get("X-File-Size")).toBe(String(data.byteLength));
		expect(first.headers.get("X-File-Offset")).toBeNull();
		expect(first.headers.get("X-File-Content-Type")).toBe("application/octet-stream");
		const revision = first.headers.get("X-File-Revision");
		expect(revision).toMatch(/^[0-9a-f]{64}$/u);
		const cursor = first.headers.get("X-File-Next-Cursor");
		expect(cursor).toMatch(/^c1\./u);
		for (let replay = 0; replay < 2; replay++) {
			const next = await read({ cursor });
			expect(next.status).toBe(200);
			expect(new Uint8Array(await next.arrayBuffer())).toEqual(data.slice(1024 * 1024));
			expect(next.headers.get("X-File-Revision")).toBe(revision);
			expect(next.headers.get("X-File-Next-Cursor")).toBeNull();
		}
		type ResponseSpec = api_schemas_Main["/api/v1/files/read"]["POST"]["response"];
		expectTypeOf<ResponseSpec[200]["body"]>().toEqualTypeOf<Uint8Array<ArrayBuffer>>();
		expectTypeOf<ResponseSpec[400]["body"] | ResponseSpec[409]["body"]>().toMatchTypeOf<{
			message: string;
			errorCode: string;
		}>();
	});

	test("returns an empty file without spending its byte budget", async () => {
		const { t, read } = await create_fixture(0);
		const response = await read();
		expect(response.status).toBe(200);
		expect((await response.arrayBuffer()).byteLength).toBe(0);
		expect(response.headers.get("X-File-Next-Cursor")).toBeNull();
		expect(response.headers.get("X-File-Size")).toBe("0");
		expect((await t.run((ctx) => ctx.db.query("public_api_grants").first()))?.remainingReadBytes).toBe(8 * 1024 * 1024);
	});

	test("exposes every read header to an allowed browser origin", async () => {
		const { t, token } = await create_fixture(1024 * 1024 + 1);
		const origin = new URL(process.env.ALLOWED_ORIGINS!.split(",")[0]).origin;
		const response = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: { ...auth_headers(token), Origin: origin },
			body: JSON.stringify({ path: "/data.bin" }),
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
		const exposed = response.headers.get("Access-Control-Expose-Headers")?.toLowerCase();
		for (const header of ["x-file-content-type", "x-file-revision", "x-file-size", "x-file-next-cursor"])
			expect(exposed).toContain(header);
	});

	test.each([
		{ path: "data.bin" },
		{ path: "/" },
		{ path: "/a/../data.bin" },
		{ path: "/a//data.bin" },
		{ path: "/a\\data.bin" },
		{ path: "/data*" },
		{ path: "/data.bin " },
		{ path: "/data\u0000.bin" },
		{ offset: 0 },
		{ length: 800 },
		{ revision: null },
		{ maxBytes: 800 },
		{ pageBytes: 800 },
		{ cursor: "" },
		{ cursor: "x".repeat(16 * 1024 + 1) },
	])("refuses invalid paths and unsupported fields %j before fetching bytes", async (body) => {
		const { read } = await create_fixture();
		vi.mocked(fetch).mockClear();
		const response = await read(body);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ errorCode: "invalid_input" });
		expect(fetch).not.toHaveBeenCalled();
	});

	test("binds cursors to one path and credential and refuses tampering", async () => {
		const { t, db, read } = await create_fixture(1024 * 1024 + 1);
		const first = await read();
		const cursor = first.headers.get("X-File-Next-Cursor")!;
		const otherToken = crypto_random_hex(32);
		await seed_public_api_grant({ t, ...db, token: otherToken, scopes: ["files:read", "files:download"] });
		for (const response of [
			await read({ cursor, path: "/other.bin" }),
			await read({ cursor }, otherToken),
			await read({ cursor: cursor.slice(0, -8) }),
			await read({ cursor: cursor.slice(0, 10) + "!" + cursor.slice(11) }),
		]) {
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ errorCode: "invalid_cursor" });
		}
	});

	test("refuses an overwritten object even when its saved size and asset stay unchanged", async () => {
		const { read, data, r2Key } = await create_fixture(1024 * 1024 + 1);
		const first = await read();
		const cursor = first.headers.get("X-File-Next-Cursor");
		r2Objects.set(r2Key, new Uint8Array(data.length).fill(42).buffer);
		const changed = await read({ cursor });
		expect(changed.status).toBe(409);
		expect(await changed.json()).toMatchObject({ errorCode: "file_changed" });
		const restart = await read();
		expect(restart.status).toBe(200);
		// The revision names the saved version in the database, so a write can return it. Caller upload
		// URLs are create-only, so the saved bytes of one asset do not change outside this test.
		expect(restart.headers.get("X-File-Revision")).toBe(first.headers.get("X-File-Revision"));
	});

	test.each([2 * 1024 * 1024, 1])("returns file_changed when the stored object changes to %i bytes", async (size) => {
		const { read, data, r2Key } = await create_fixture(1024 * 1024 + 6);
		const first = await read();
		expect(first.status).toBe(200);
		const cursor = first.headers.get("X-File-Next-Cursor");
		r2Objects.set(r2Key, new Uint8Array(size).fill(42).buffer);
		const changed = await read({ cursor });
		expect(changed.status).toBe(409);
		expect(await changed.json()).toMatchObject({ errorCode: "file_changed" });
		const headers = new Headers(vi.mocked(fetch).mock.calls.at(-1)?.[1]?.headers);
		expect(headers.get("If-Match")).toBe(`"${await crypto_sha256_hex(data)}"`);
	});

	test("atomically spends actual page bytes across concurrent dual-scope reads", async () => {
		const { t, read } = await create_fixture(1024 * 1024);
		const responses = await Promise.all(Array.from({ length: 9 }, () => read()));
		expect(responses.filter((response) => response.status === 200)).toHaveLength(8);
		expect(responses.filter((response) => response.status === 429)).toHaveLength(1);
		const grants = await t.run((ctx) => ctx.db.query("public_api_grants").collect());
		expect(grants[0]?.remainingReadBytes).toBe(0);
	});

	test.each(["source", "grant", "membership", "user"] as const)(
		"refuses a changed %s after fetching",
		async (change) => {
			const { t, db, nodeId, read } = await create_fixture();
			const gate = defer_download_url();
			const response = read();
			await gate.started;
			await test_run_with_flush(t, async (ctx) => {
				if (change === "source") await ctx.db.patch("files_nodes", nodeId, { contentType: "application/pdf" });
				if (change === "user") await ctx.db.patch("users", db.userId, { deletedAt: Date.now() });
				if (change === "membership")
					await ctx.db.patch("organizations_workspaces_users", db.membershipId, { active: false });
				if (change === "grant") {
					const grant = await ctx.db.query("public_api_grants").first();
					await ctx.db.patch("public_api_grants", grant!._id, { expiresAt: 0 });
				}
			});
			gate.release();
			expect((await response).status).toBe(change === "source" ? 409 : 404);
		},
	);

	test("refuses ignored ranges, oversized bodies and missing ETags and keeps the charge", async () => {
		const { t, read } = await create_fixture(1024 * 1024 + 6);
		vi.mocked(fetch).mockResolvedValueOnce(new Response(new Uint8Array(6)));
		expect((await read()).status).toBe(503);
		vi.mocked(fetch).mockResolvedValueOnce(
			new Response(new Uint8Array(1024 * 1024 + 1), {
				status: 206,
				headers: { "Content-Range": "bytes 0-1048575/1048582", ETag: '"valid"' },
			}),
		);
		expect((await read()).status).toBe(503);
		vi.mocked(fetch).mockResolvedValueOnce(
			new Response(new Uint8Array(1024 * 1024), {
				status: 206,
				headers: { "Content-Range": "bytes 0-1048575/1048582" },
			}),
		);
		expect((await read()).status).toBe(503);
		const grant = await t.run((ctx) => ctx.db.query("public_api_grants").first());
		expect(grant?.remainingReadBytes).toBe(5 * 1024 * 1024);
	});

	test("requires download scope for stored files, honors prefixes and denies signed URLs to grants", async () => {
		const { t, nodeId, token, read } = await create_fixture();
		const download = await t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: auth_headers(token),
			body: JSON.stringify({ fileNodeIds: [nodeId] }),
		});
		expect(download.status).toBe(403);
		await t.run(async (ctx) => {
			const grant = await ctx.db.query("public_api_grants").first();
			await ctx.db.patch("public_api_grants", grant!._id, { pathPrefix: "/other" });
		});
		expect((await read()).status).toBe(403);
		await t.run(async (ctx) => {
			const grant = await ctx.db.query("public_api_grants").first();
			await ctx.db.patch("public_api_grants", grant!._id, { pathPrefix: null, scopes: ["files:read"] });
		});
		expect((await read()).status).toBe(403);
	});

	test("reads text with read-only grants and with download-only keys", async () => {
		const { t, db, read, token } = await create_fixture();
		await seed_markdown_file({
			t,
			...db,
			path: "/saved.md",
			committedMarkdown: "Saved text\n",
			pendingMarkdown: "Private draft\n",
		});
		await t.run(async (ctx) => {
			const grant = await ctx.db.query("public_api_grants").first();
			await ctx.db.patch("public_api_grants", grant!._id, { scopes: ["files:read"], remainingReadBytes: 0 });
		});
		const text = await read({ path: "/saved.md" }, token);
		expect(text.status).toBe(200);
		expect(await text.text()).toBe("Saved text\n");
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const key = await asUser.mutation(api.public_api.api_credential_create, {
			membershipId: db.membershipId,
			serviceAccountId: null,
			name: "Downloader",
			scopes: ["files:download"],
		});
		if (key._nay) throw new Error(key._nay.message);
		const downloaded = await read({ path: "/saved.md" }, key._yay.credential);
		expect(downloaded.status).toBe(200);
		expect(await downloaded.text()).toBe("Saved text\n");
	});

	test("uses a service account's saved text and checks its file grant after reading", async () => {
		const { t, db, read } = await create_fixture();
		const nodeId = await seed_markdown_file({
			t,
			...db,
			path: "/saved.md",
			committedMarkdown: "Saved text\n",
			pendingMarkdown: "Private draft\n",
		});
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const account = await asUser.mutation(api.access_control.create_service_account, {
			membershipId: db.membershipId,
			name: "Byte reader",
		});
		if (account._nay) throw new Error(account._nay.message);
		const serviceAccountId = account._yay.serviceAccountId;
		const granted = await asUser.mutation(api.access_control.set_service_account_grant, {
			membershipId: db.membershipId,
			serviceAccountId,
			resource: { kind: "file", nodeId },
			level: "read",
		});
		if (granted._nay) throw new Error(granted._nay.message);
		const key = await asUser.mutation(api.public_api.api_credential_create, {
			membershipId: db.membershipId,
			serviceAccountId,
			name: "Byte reader",
			scopes: ["files:download"],
		});
		if (key._nay) throw new Error(key._nay.message);
		const saved = await read({ path: "/saved.md" }, key._yay.credential);
		expect(saved.status).toBe(200);
		expect(await saved.text()).toBe("Saved text\n");
		const gate = defer_download_url();
		const pending = read({ path: "/saved.md" }, key._yay.credential);
		await gate.started;
		const removed = await asUser.mutation(api.access_control.remove_service_account_grant, {
			membershipId: db.membershipId,
			serviceAccountId,
			resource: { kind: "file", nodeId },
		});
		if (removed._nay) throw new Error(removed._nay.message);
		gate.release();
		expect((await pending).status).toBe(403);
	});

	test("does not refund an aborted read", async () => {
		const { t, token } = await create_fixture();
		const gate = defer_download_url();
		const abort = new AbortController();
		const pending = t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(token),
			signal: abort.signal,
			body: JSON.stringify({ path: "/data.bin" }),
		});
		await gate.started;
		abort.abort();
		gate.release();
		expect((await pending).status).toBe(503);
		const grant = await t.run((ctx) => ctx.db.query("public_api_grants").first());
		expect(grant?.remainingReadBytes).toBe(8 * 1024 * 1024 - 6);
	});

	test("keeps private text unavailable for grants and keys", async () => {
		const { t, db, read } = await create_fixture();
		vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("work_private_text" as never);
		const scope = { organizationId: db.organizationId, workspaceId: db.workspaceId, userId: db.userId };
		const created = await t.mutation(internal.files_nodes.create_private_node_by_path, {
			...scope,
			path: "/draft.txt",
			kind: "file",
		});
		if (created._nay || !created._yay.operationBatchId) throw new Error("Private text create failed");
		const { target, operationBatchId } = created._yay;
		const staged = await t.mutation(internal.files_pending_updates.stage_file_pending_update_text_input_internal, {
			...scope,
			operationBatchId,
			role: "unstaged",
			text: "café\n",
		});
		if (staged._nay) throw new Error(staged._nay.message);
		const ready = await t.action(internal.files_pending_updates.upsert_file_pending_update_internal_action, {
			...scope,
			target,
			operationBatchId,
		});
		if (ready._nay) throw new Error(ready._nay.message);
		const single = await read({ path: "/draft.txt" });
		expect(single.status).toBe(404);
		expect(await single.json()).toMatchObject({ errorCode: "not_found" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const key = await asUser.mutation(api.public_api.api_credential_create, {
			membershipId: db.membershipId,
			serviceAccountId: null,
			name: "Saved reader",
			scopes: ["files:download"],
		});
		if (key._nay) throw new Error(key._nay.message);
		expect((await read({ path: "/draft.txt" }, key._yay.credential)).status).toBe(404);
	});
});

describe("file Read-only API", () => {
	test("a writer can change Read-only without managing sharing", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-policy-owner" });
		const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const folder = await asOwner.mutation(api.files_nodes.create_folder_node, {
			membershipId: db.membershipId,
			parentId: files_ROOT_ID,
			path: "managed",
		});
		if (folder._nay) {
			throw new Error(folder._nay.message);
		}
		const nodeId = folder._yay.nodeId;
		expect(await asOwner.mutation(api.files_sharing.restrict_node, { membershipId: db.membershipId, nodeId })).toEqual({
			_yay: null,
		});
		const manager = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-policy-manager" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await quotas_db_ensure(ctx, {
				quotaName: "active_api_credentials",
				userId,
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				now: Date.now(),
			});
			const grantId = await ctx.db.insert("access_control_permission_grants", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				resourceKind: "file",
				resourceId: nodeId,
				principalKind: "user",
				userId,
				permission: "content.write",
				createdAt: 1,
				updatedAt: 1,
			});
			return { userId, membershipId, grantId };
		});
		const asManager = t.withIdentity({ issuer: "https://clerk.test", external_id: manager.userId });
		const key = await asManager.mutation(api.public_api.api_credential_create, {
			membershipId: manager.membershipId,
			serviceAccountId: null,
			name: "Policy only",
			scopes: ["files:read-only"],
		});
		if (key._nay) {
			throw new Error(key._nay.message);
		}
		expect(
			await asManager.mutation(api.files_nodes.read_only_set, {
				membershipId: manager.membershipId,
				nodeId,
				readOnly: true,
			}),
		).toEqual({ _yay: null });
		const request = (target: { nodeId: string } | { path: string } = { nodeId }) =>
			t.fetch("/api/v1/files/read-only/set", {
				method: "POST",
				headers: auth_headers(key._yay.credential),
				body: JSON.stringify({ ...target, readOnly: false }),
			});
		expect((await request()).status).toBe(200);
		expect((await request({ path: "/managed" })).status, "path setter needs only content.write").toBe(200);
		const before = await t.run((ctx) => ctx.db.get("files_nodes", nodeId));
		expect(before?.readOnly).toBe(false);
		await t.run((ctx) => ctx.db.delete("access_control_permission_grants", manager.grantId));
		expect((await request()).status).toBe(404);
		expect((await request({ path: "/managed" })).status).toBe(403);
		expect(await t.run((ctx) => ctx.db.get("files_nodes", nodeId))).toEqual(before);
	});

	test("a forced replacement preserves the replaced file's Read-only flag", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-policy-replace" });
		const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const key = await asOwner.mutation(api.public_api.api_credential_create, {
			membershipId: db.membershipId,
			serviceAccountId: null,
			name: "Writer",
			scopes: ["files:read", "files:write", "files:read-only"],
		});
		if (key._nay) {
			throw new Error(key._nay.message);
		}
		// A stored (non-editable) file keeps the write on the archive-and-recreate door.
		const occupant = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: db.membershipId,
			parentId: "root",
			filename: "notes.md",
			contentType: "text/markdown;charset=utf-8",
			size: 3,
		});
		if (occupant._nay) {
			throw new Error(occupant._nay.message);
		}
		const nodeId = occupant._yay.nodeId;

		expect(
			await asOwner.mutation(api.files_nodes.read_only_set, {
				membershipId: db.membershipId,
				nodeId,
				readOnly: true,
			}),
		).toEqual({ _yay: null });

		const replaced = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(key._yay.credential),
			body: JSON.stringify({ path: "/notes.md", content: "# Notes\n", overwrite: "replace", force: true }),
		});
		expect(await replaced.clone().json()).not.toHaveProperty("message");
		expect(replaced.status).toBe(200);
		const replacedBody = (await replaced.json()) as { nodeId: Id<"files_nodes"> };
		expect(replacedBody.nodeId).not.toBe(nodeId);
		expect(await t.run((ctx) => ctx.db.get("files_nodes", replacedBody.nodeId))).toMatchObject({ readOnly: true });
	});
});

describe("service-bound API credentials", () => {
	test("maintains protected logs through a key without plugin records", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-script-logs" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const folder = await asUser.mutation(api.files_nodes.create_folder_node, {
			membershipId: db.membershipId,
			parentId: files_ROOT_ID,
			path: "logs",
		});
		if (folder._nay) {
			throw new Error(folder._nay.message);
		}
		const nodeId = folder._yay.nodeId;
		expect(
			(await asUser.mutation(api.files_sharing.restrict_node, { membershipId: db.membershipId, nodeId }))._nay,
		).toBeUndefined();
		const account = await asUser.mutation(api.access_control.create_service_account, {
			membershipId: db.membershipId,
			name: "Log writer",
		});
		if (account._nay) {
			throw new Error(account._nay.message);
		}
		const serviceAccountId = account._yay.serviceAccountId;
		expect(
			(
				await asUser.mutation(api.access_control.set_service_account_grant, {
					membershipId: db.membershipId,
					serviceAccountId,
					resource: { kind: "file", nodeId },
					level: "manage",
				})
			)._nay,
		).toBeUndefined();
		const key = await asUser.mutation(api.public_api.api_credential_create, {
			membershipId: db.membershipId,
			serviceAccountId,
			name: "Logs",
			scopes: ["files:read", "files:write", "files:read-only"],
		});
		if (key._nay) {
			throw new Error(key._nay.message);
		}
		const headers = auth_headers(key._yay.credential);

		const policy = await t.fetch("/api/v1/files/read-only/set", {
			method: "POST",
			headers,
			body: JSON.stringify({ nodeId, readOnly: true }),
		});
		expect(policy.status).toBe(200);
		for (const content of ["First run\n", "Second run\n"]) {
			const written = await t.fetch("/api/v1/files/write", {
				method: "POST",
				headers,
				body: JSON.stringify({ path: "/logs/run.md", content, force: true }),
			});
			expect(written.status).toBe(200);
		}
		const read = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers,
			body: JSON.stringify({ path: "/logs/run.md" }),
		});
		expect(read.status).toBe(200);
		expect(await read.text()).toEqual(expect.stringContaining("Second run"));

		const personal = await asUser.mutation(api.public_api.api_credential_create, {
			membershipId: db.membershipId,
			serviceAccountId: null,
			name: "Human",
			scopes: ["files:write"],
		});
		if (personal._nay) {
			throw new Error(personal._nay.message);
		}
		// The folder lock does not protect this file. Only the file's own lock can refuse the write.
		const humanWrite = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(personal._yay.credential),
			body: JSON.stringify({ path: "/logs/run.md", content: "Human overwrite" }),
		});
		expect(humanWrite.status).toBe(200);
		const humanRead = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers,
			body: JSON.stringify({ path: "/logs/run.md" }),
		});
		expect(humanRead.status).toBe(200);
		expect(await humanRead.text()).toEqual(expect.stringContaining("Human overwrite"));

		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
		const writeOnly = await asUser.mutation(api.public_api.api_credential_create, {
			membershipId: db.membershipId,
			serviceAccountId,
			name: "Write only",
			scopes: ["files:write"],
		});
		if (writeOnly._nay) {
			throw new Error(writeOnly._nay.message);
		}
		const refusedPolicy = await t.fetch("/api/v1/files/read-only/set", {
			method: "POST",
			headers: auth_headers(writeOnly._yay.credential),
			body: JSON.stringify({ nodeId, readOnly: false }),
		});
		expect(refusedPolicy.status).toBe(403);

		expect(
			(
				await t.fetch("/api/v1/files/read-only/set", {
					method: "POST",
					headers,
					body: JSON.stringify({ nodeId, readOnly: true }),
				})
			).status,
		).toBe(200);
		const folderLockedWrite = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers,
			body: JSON.stringify({ path: "/logs/run.md", content: "Folder lock overwrite" }),
		});
		expect(folderLockedWrite.status).toBe(200);

		const stored = await t.run(async (ctx) => ({
			node: await ctx.db.get("files_nodes", nodeId),
			installations: await ctx.db.query("plugins_workspace_installations").collect(),
			runs: await ctx.db.query("plugins_event_runs").collect(),
			targets: await ctx.db.query("plugin_service_storage_targets").collect(),
		}));
		expect(stored.node?.readOnly).toBe(true);
		expect(stored.installations).toEqual([]);
		expect(stored.runs).toEqual([]);
		expect(stored.targets).toEqual([]);
	});

	test("does not return a signed URL after its account file grant is removed", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-download" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const nodeId = await seed_markdown_file({ t, ...db, path: "/download.md", committedMarkdown: "Private download" });
		const account = await asUser.mutation(api.access_control.create_service_account, {
			membershipId: db.membershipId,
			name: "Downloader",
		});
		if (account._nay) {
			throw new Error(account._nay.message);
		}
		const serviceAccountId = account._yay.serviceAccountId;
		expect(
			(
				await asUser.mutation(api.access_control.set_service_account_grant, {
					membershipId: db.membershipId,
					serviceAccountId,
					resource: { kind: "file", nodeId },
					level: "read",
				})
			)._nay,
		).toBeUndefined();
		const key = await asUser.mutation(api.public_api.api_credential_create, {
			membershipId: db.membershipId,
			serviceAccountId,
			name: "Download",
			scopes: ["files:download"],
		});
		if (key._nay) {
			throw new Error(key._nay.message);
		}
		const request = () =>
			t.fetch("/api/v1/files/download-urls", {
				method: "POST",
				headers: auth_headers(key._yay.credential),
				body: JSON.stringify({ fileNodeIds: [nodeId] }),
			});
		const allowed = await request();
		expect(allowed.status).toBe(200);
		expect(await allowed.json()).toMatchObject({ items: [{ fileNodeId: nodeId, url: expect.any(String) }] });
		const signing = defer_download_url();
		const pending = request();
		await signing.started;
		expect(
			(
				await asUser.mutation(api.access_control.remove_service_account_grant, {
					membershipId: db.membershipId,
					serviceAccountId,
					resource: { kind: "file", nodeId },
				})
			)._nay,
		).toBeUndefined();
		signing.release();
		const refused = await pending;
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
	});

	test("an account-bound key acts as the account, not as its sponsor", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-account-acts" });
		const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const vaultFileId = await seed_markdown_file({ t, ...db, path: "/vault/v.md", committedMarkdown: "Vault text" });
		await seed_markdown_file({ t, ...db, path: "/open.md", committedMarkdown: "Open text" });
		const vaultId = await t.run(
			async (ctx) => (await ctx.db.get("files_nodes", vaultFileId))!.parentId as Id<"files_nodes">,
		);
		expect(
			(await asOwner.mutation(api.files_sharing.restrict_node, { membershipId: db.membershipId, nodeId: vaultId }))
				._nay,
		).toBeUndefined();
		const account = await asOwner.mutation(api.access_control.create_service_account, {
			membershipId: db.membershipId,
			name: "Vault reader",
		});
		if (account._nay) {
			throw new Error(account._nay.message);
		}
		const serviceAccountId = account._yay.serviceAccountId;
		expect(
			(
				await asOwner.mutation(api.access_control.set_service_account_grant, {
					membershipId: db.membershipId,
					serviceAccountId,
					resource: { kind: "file", nodeId: vaultId },
					level: "read",
				})
			)._nay,
		).toBeUndefined();
		// The sponsor is an admin who is not in the restricted folder.
		const admin = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-account-acts-admin" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await access_control_db_ensure_role_assignment(ctx, { ...db, userId, role: "admin", now: Date.now() });
			await quotas_db_ensure(ctx, { ...db, quotaName: "active_api_credentials", userId, now: Date.now() });
			return { userId, membershipId };
		});
		const key = await t
			.withIdentity({ issuer: "https://clerk.test", external_id: admin.userId })
			.mutation(api.public_api.api_credential_create, {
				membershipId: admin.membershipId,
				serviceAccountId,
				name: "Vault",
				scopes: ["files:read"],
			});
		if (key._nay) {
			throw new Error(key._nay.message);
		}
		const read = (path: string) =>
			t.fetch("/api/v1/files/read", {
				method: "POST",
				headers: auth_headers(key._yay.credential),
				body: JSON.stringify({ path }),
			});

		// The account's grant is enough, though the sponsor cannot open the folder.
		const vault = await read("/vault/v.md");
		expect(vault.status).toBe(200);
		expect(await vault.text()).toEqual(expect.stringContaining("Vault text"));
		// The sponsor can read the open file, but the account has no grant there, so it is locked.
		expect((await read("/open.md")).status).toBe(403);
	});

	test("a key bound to an account with a role reads role shares", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-account-role-key" });
		const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const teamFileId = await seed_markdown_file({ t, ...db, path: "/team/t.md", committedMarkdown: "Team text" });
		const teamId = await t.run(
			async (ctx) => (await ctx.db.get("files_nodes", teamFileId))!.parentId as Id<"files_nodes">,
		);
		expect(
			(await asOwner.mutation(api.files_sharing.restrict_node, { membershipId: db.membershipId, nodeId: teamId }))._nay,
		).toBeUndefined();
		expect(
			(
				await asOwner.mutation(api.files_sharing.set_node_share_grant, {
					membershipId: db.membershipId,
					nodeId: teamId,
					principal: { kind: "role", role: "member" },
					level: "read",
				})
			)._nay,
		).toBeUndefined();
		const account = await asOwner.mutation(api.access_control.create_service_account, {
			membershipId: db.membershipId,
			name: "Team reader",
		});
		if (account._nay) {
			throw new Error(account._nay.message);
		}
		// The account holds no grant of its own, only the role.
		expect(
			await asOwner.mutation(api.access_control.set_service_account_role, {
				membershipId: db.membershipId,
				serviceAccountId: account._yay.serviceAccountId,
				role: "member",
			}),
		).toEqual({ _yay: null });
		const key = await asOwner.mutation(api.public_api.api_credential_create, {
			membershipId: db.membershipId,
			serviceAccountId: account._yay.serviceAccountId,
			name: "Team",
			scopes: ["files:read"],
		});
		if (key._nay) {
			throw new Error(key._nay.message);
		}

		const read = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(key._yay.credential),
			body: JSON.stringify({ path: "/team/t.md" }),
		});
		expect(read.status, await read.clone().text()).toBe(200);
		expect(await read.text()).toEqual(expect.stringContaining("Team text"));
	});

	test("an account key replaces a stored file inside its grant on a nested restricted folder", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-account-nested-replace" });
		const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const folder = await asOwner.mutation(api.files_nodes.create_folder_node, {
			membershipId: db.membershipId,
			parentId: files_ROOT_ID,
			path: "a/b",
		});
		if (folder._nay) {
			throw new Error(folder._nay.message);
		}
		const folderId = await t.run(
			async (ctx) => (await ctx.db.query("files_nodes").collect()).find((node) => node.path === "/a/b")!._id,
		);
		expect(
			(await asOwner.mutation(api.files_sharing.restrict_node, { membershipId: db.membershipId, nodeId: folderId }))
				._nay,
		).toBeUndefined();
		// A stored (non-editable) file keeps the write on the archive-and-recreate door.
		const occupant = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: db.membershipId,
			parentId: folderId,
			filename: "f.md",
			contentType: "text/markdown;charset=utf-8",
			size: 3,
		});
		if (occupant._nay) {
			throw new Error(occupant._nay.message);
		}
		const account = await asOwner.mutation(api.access_control.create_service_account, {
			membershipId: db.membershipId,
			name: "Nested writer",
		});
		if (account._nay) {
			throw new Error(account._nay.message);
		}
		// The account can write only in `/a/b`, not in the open `/a` above it.
		expect(
			(
				await asOwner.mutation(api.access_control.set_service_account_grant, {
					membershipId: db.membershipId,
					serviceAccountId: account._yay.serviceAccountId,
					resource: { kind: "file", nodeId: folderId },
					level: "write",
				})
			)._nay,
		).toBeUndefined();
		const key = await asOwner.mutation(api.public_api.api_credential_create, {
			membershipId: db.membershipId,
			serviceAccountId: account._yay.serviceAccountId,
			name: "Nested",
			scopes: ["files:read", "files:write"],
		});
		if (key._nay) {
			throw new Error(key._nay.message);
		}

		const replaced = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(key._yay.credential),
			body: JSON.stringify({ path: "/a/b/f.md", content: "# New\n", overwrite: "replace" }),
		});
		expect(replaced.status, await replaced.clone().text()).toBe(200);
		expect(((await replaced.json()) as { nodeId: string }).nodeId).not.toBe(occupant._yay.nodeId);
	});

	test("an account key replaces a file below a folder only the account can write", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-account-above" });
		const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const folder = await asOwner.mutation(api.files_nodes.create_folder_node, {
			membershipId: db.membershipId,
			parentId: files_ROOT_ID,
			path: "a/b",
		});
		if (folder._nay) {
			throw new Error(folder._nay.message);
		}
		const aId = await t.run(
			async (ctx) => (await ctx.db.query("files_nodes").collect()).find((node) => node.path === "/a")!._id,
		);
		expect(
			(await asOwner.mutation(api.files_sharing.restrict_node, { membershipId: db.membershipId, nodeId: aId }))._nay,
		).toBeUndefined();
		const bId = await t.run(
			async (ctx) => (await ctx.db.query("files_nodes").collect()).find((node) => node.path === "/a/b")!._id,
		);
		// A stored (non-editable) file keeps the write on the archive-and-recreate door.
		const occupant = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: db.membershipId,
			parentId: bId,
			filename: "f.md",
			contentType: "text/markdown;charset=utf-8",
			size: 3,
		});
		if (occupant._nay) {
			throw new Error(occupant._nay.message);
		}
		const account = await asOwner.mutation(api.access_control.create_service_account, {
			membershipId: db.membershipId,
			name: "Area writer",
		});
		if (account._nay) {
			throw new Error(account._nay.message);
		}
		expect(
			(
				await asOwner.mutation(api.access_control.set_service_account_grant, {
					membershipId: db.membershipId,
					serviceAccountId: account._yay.serviceAccountId,
					resource: { kind: "file", nodeId: aId },
					level: "write",
				})
			)._nay,
		).toBeUndefined();
		// The sponsor is an admin who is not in the restricted `/a`.
		const admin = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-account-above-admin" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await access_control_db_ensure_role_assignment(ctx, { ...db, userId, role: "admin", now: Date.now() });
			await quotas_db_ensure(ctx, { ...db, quotaName: "active_api_credentials", userId, now: Date.now() });
			// A write costs credits, and the sponsor pays.
			await test_mocks_fill_db_with.plan(ctx, { userId, plan: "Pro" });
			return { userId, membershipId };
		});
		const key = await t
			.withIdentity({ issuer: "https://clerk.test", external_id: admin.userId })
			.mutation(api.public_api.api_credential_create, {
				membershipId: admin.membershipId,
				serviceAccountId: account._yay.serviceAccountId,
				name: "Area",
				scopes: ["files:read", "files:write"],
			});
		if (key._nay) {
			throw new Error(key._nay.message);
		}

		// The replace walks through `/a`, which the sponsor cannot write but the account can.
		const replaced = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(key._yay.credential),
			body: JSON.stringify({ path: "/a/b/f.md", content: "# New\n", overwrite: "replace" }),
		});
		expect(replaced.status, await replaced.clone().text()).toBe(200);
	});

	test("keeps the account and sponsor when rotating, then refuses a revoked account", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-key" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const account = await asUser.mutation(api.access_control.create_service_account, {
			membershipId: db.membershipId,
			name: "Log writer",
		});
		if (account._nay) {
			throw new Error(account._nay.message);
		}
		const serviceAccountId = account._yay.serviceAccountId;
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			membershipId: db.membershipId,
			serviceAccountId,
			name: "Logs",
			scopes: ["files:read", "files:permissions"],
		});
		if (created._nay) {
			throw new Error(created._nay.message);
		}
		const inspected = await t.fetch("/api/v1/auth/verify", {
			method: "POST",
			headers: auth_headers(created._yay.credential),
		});
		expect(inspected.status).toBe(200);
		// The key acts as the account. File scopes are checked on each file, so the key keeps them even
		// though the account holds no grant yet.
		expect(await inspected.json()).toMatchObject({
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			organizationName: "test-organization",
			workspaceName: "test-workspace",
			serviceAccountId,
			sponsorUserId: db.userId,
			scopes: ["files:read", "files:permissions"],
		});
		const rotated = await asUser.mutation(api.public_api.api_credential_rotate, {
			membershipId: db.membershipId,
			credentialId: created._yay.credentialId,
		});
		if (rotated._nay) {
			throw new Error(rotated._nay.message);
		}
		const listed = await asUser.query(api.public_api.api_credentials_list, { membershipId: db.membershipId });
		expect(listed._yay).toHaveLength(2);
		for (const key of listed._yay!) {
			expect(key).toMatchObject({ serviceAccountId, serviceAccountName: "Log writer", sponsorUserId: db.userId });
		}
		const stored = await t.run(async (ctx) => ({
			oldKey: await ctx.db.get("api_credentials", created._yay.credentialId),
			newKey: await ctx.db.get("api_credentials", rotated._yay.credentialId),
			grants: await ctx.db.query("access_control_permission_grants").collect(),
		}));
		expect(stored.oldKey?.revokedAt).not.toBeNull();
		expect(stored.newKey).toMatchObject({ serviceAccountId, userId: db.userId, revokedAt: null });
		expect(stored.grants.filter((grant) => grant.serviceAccountId === serviceAccountId)).toEqual([]);
		expect(
			(await t.query(internal.public_api.resolve_principal, { presented: created._yay.credential }))._nay?.message,
		).toBe("Unauthenticated");
		expect(
			(await t.query(internal.public_api.resolve_principal, { presented: rotated._yay.credential }))._yay,
		).toMatchObject({ serviceAccountId });
		const revoked = await asUser.mutation(api.access_control.revoke_service_account, {
			membershipId: db.membershipId,
			serviceAccountId,
		});
		expect(revoked._nay).toBeUndefined();
		expect(
			(await t.query(internal.public_api.resolve_principal, { presented: rotated._yay.credential }))._nay?.message,
		).toBe("Unauthenticated");
		const failedRotation = await asUser.mutation(api.public_api.api_credential_rotate, {
			membershipId: db.membershipId,
			credentialId: rotated._yay.credentialId,
		});
		expect(failedRotation._nay).toBeDefined();
		expect(await t.run(async (ctx) => await ctx.db.get("api_credentials", rotated._yay.credentialId))).toEqual(
			stored.newKey,
		);
	});

	test.each(["ai_chat:read", "plugin_data:read", "plugin_data:write"] as const)(
		"refuses %s at creation, authentication, and rotation",
		async (scope) => {
			const t = test_convex();
			const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-key-scopes" });
			const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
			const account = await asUser.mutation(api.access_control.create_service_account, {
				membershipId: db.membershipId,
				name: "Files only",
			});
			if (account._nay) {
				throw new Error(account._nay.message);
			}
			const serviceAccountId = account._yay.serviceAccountId;
			const refused = await asUser.mutation(api.public_api.api_credential_create, {
				membershipId: db.membershipId,
				serviceAccountId,
				name: "Bad scopes",
				scopes: [scope],
			});
			expect(refused._nay?.message).toBe("Choose an active service account and file scopes only");
			expect(await t.run(async (ctx) => await ctx.db.query("api_credentials").collect())).toEqual([]);
			const personal = await asUser.mutation(api.public_api.api_credential_create, {
				membershipId: db.membershipId,
				serviceAccountId: null,
				name: "Personal",
				scopes: [scope],
			});
			if (personal._nay) {
				throw new Error(personal._nay.message);
			}
			expect(
				(await t.query(internal.public_api.resolve_principal, { presented: personal._yay.credential }))._yay?.scopes,
			).toContain(scope);
			// An account key cannot use these scopes, even when already stored.
			await t.run(
				async (ctx) => await ctx.db.patch("api_credentials", personal._yay.credentialId, { serviceAccountId }),
			);
			const before = await t.run(async (ctx) => await ctx.db.query("api_credentials").collect());
			expect(
				(await t.query(internal.public_api.resolve_principal, { presented: personal._yay.credential }))._nay?.message,
			).toBe("Unauthenticated");
			expect(
				(
					await asUser.mutation(api.public_api.api_credential_rotate, {
						membershipId: db.membershipId,
						credentialId: personal._yay.credentialId,
					})
				)._nay,
			).toBeDefined();
			expect(await t.run(async (ctx) => await ctx.db.query("api_credentials").collect())).toEqual(before);
		},
	);

	test("requires account management and refuses a foreign account", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-key-owner" });
		const foreign = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-service-key-foreign" });
			return await test_mocks_fill_db_with.membership(ctx, { userId, organizationName: "foreign-keys" });
		});
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const asForeign = t.withIdentity({ issuer: "https://clerk.test", external_id: foreign.userId });
		const account = await asUser.mutation(api.access_control.create_service_account, {
			membershipId: db.membershipId,
			name: "Private writer",
		});
		if (account._nay) {
			throw new Error(account._nay.message);
		}
		const member = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-service-key-member" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			return { userId, membershipId };
		});
		const asMember = t.withIdentity({ issuer: "https://clerk.test", external_id: member.userId });
		expect(
			(
				await asMember.mutation(api.public_api.api_credential_create, {
					membershipId: member.membershipId,
					serviceAccountId: account._yay.serviceAccountId,
					name: "No management",
					scopes: ["files:read"],
				})
			)._nay?.message,
		).toBe("Permission denied");
		expect(
			(
				await asForeign.mutation(api.public_api.api_credential_create, {
					membershipId: foreign.membershipId,
					serviceAccountId: account._yay.serviceAccountId,
					name: "Foreign",
					scopes: ["files:read"],
				})
			)._nay,
		).toBeDefined();
		expect(await t.run(async (ctx) => await ctx.db.query("api_credentials").collect())).toEqual([]);
	});
});

describe("mark_credential_used", () => {
	test("updates usage at most once per minute and ignores older request times", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-key-usage" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			membershipId: db.membershipId,
			serviceAccountId: null,
			name: "Usage key",
			scopes: ["files:read"],
		});
		if (created._nay) throw new Error(created._nay.message);
		const credentialId = created._yay.credentialId;
		const now = Date.now();
		const credentialBefore = await t.run(async (ctx) => await ctx.db.get("api_credentials", credentialId));
		const usedAt = async () =>
			(
				await t.run(async (ctx) =>
					ctx.db
						.query("api_credentials_last_used")
						.withIndex("by_credential", (q) => q.eq("credentialId", credentialId))
						.first(),
				)
			)?.lastUsedAt;

		await t.mutation(internal.public_api_credential_usage.mark_credential_used, { credentialId, now });
		expect(await usedAt()).toBe(now);

		await t.mutation(internal.public_api_credential_usage.mark_credential_used, { credentialId, now: now + 59_999 });
		expect(await usedAt()).toBe(now);

		await t.mutation(internal.public_api_credential_usage.mark_credential_used, { credentialId, now: now + 60_000 });
		expect(await usedAt()).toBe(now + 60_000);

		await t.mutation(internal.public_api_credential_usage.mark_credential_used, { credentialId, now: now + 30_000 });
		expect(await usedAt()).toBe(now + 60_000);

		// Every file publish reads the credential doc, so marking use must never write it.
		expect(await t.run(async (ctx) => await ctx.db.get("api_credentials", credentialId))).toEqual(credentialBefore);
	});

	test("the key list shows the usage time and falls back to the old field", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-key-usage-list" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const create = async (name: string) => {
			const created = await asUser.mutation(api.public_api.api_credential_create, {
				membershipId: db.membershipId,
				serviceAccountId: null,
				name,
				scopes: ["files:read"],
			});
			if (created._nay) throw new Error(created._nay.message);
			return created._yay.credentialId;
		};
		const usedId = await create("Used");
		const legacyId = await create("Legacy");
		await t.run((ctx) => ctx.db.patch("api_credentials", legacyId, { lastUsedAt: 1_000 }));
		await t.mutation(internal.public_api_credential_usage.mark_credential_used, { credentialId: usedId, now: 2_000 });

		const listed = await asUser.query(api.public_api.api_credentials_list, { membershipId: db.membershipId });
		if (listed._nay) throw new Error(listed._nay.message);
		expect(
			Object.fromEntries(listed._yay.map((credential) => [credential.credentialId, credential.lastUsedAt])),
		).toEqual({ [usedId]: 2_000, [legacyId]: 1_000 });
	});
});

describe("public files API", () => {
	test("download-urls charges its own bulk bucket, even for one file", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-download-urls-charge" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			membershipId: db.membershipId,
			serviceAccountId: null,
			name: "Downloader",
			scopes: ["files:download"],
		});
		if (created._nay) throw new Error(created._nay.message);

		// Freeze the limiter clock, so the drained bucket does not refill on a slow machine.
		vi.spyOn(Date, "now").mockReturnValue(Date.now());
		const drained = await t.run(async (ctx) =>
			rate_limiter_limit_by_key(ctx, {
				name: "public_api_files_download_bulk",
				key: `user_api_key:${created._yay.credential.split(".")[0]}`,
				count: 20,
			}),
		);
		expect(drained).toBeNull();

		const response = await t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: auth_headers(created._yay.credential),
			body: JSON.stringify({ fileNodeIds: ["missing"] }),
		});
		expect(response.status).toBe(429);
	});

	test.each(["😀", "\uffff"])("lists %s descendants and content type suffixes", async (suffix) => {
		const t = test_convex();
		install_r2_object_reads();
		vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("work_prefix_test" as never);
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-prefix" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const folder = await asUser.mutation(api.files_nodes.create_folder_node, {
			membershipId: db.membershipId,
			parentId: files_ROOT_ID,
			path: `scope/${suffix}folder`,
		});
		if (folder._nay) throw new Error(folder._nay.message);
		const contentType = `image/png;charset=${suffix}`;
		const upload = await asUser.mutation(api.files_nodes.create_upload_node, {
			membershipId: db.membershipId,
			parentId: folder._yay.nodeId,
			filename: "needle.png",
			contentType,
			size: 1,
		});
		if (upload._nay) throw new Error(upload._nay.message);
		const key = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Prefix reader",
			scopes: ["files:list"],
		});
		if (key._nay) throw new Error(key._nay.message);
		expect(
			await t.query(internal.public_api.get_file_read_membership, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: db.userId,
			}),
		).not.toBeNull();
		for (const path of ["/", "/scope", `/scope/${suffix}folder`]) {
			for (const contentTypePrefixes of [undefined, ["image/"], ["image/png"]]) {
				const response = await t.fetch("/api/v1/files/list", {
					method: "POST",
					headers: auth_headers(key._yay.credential),
					body: JSON.stringify({ path, recursive: true, kind: "file", contentTypePrefixes }),
				});
				expect(response.status).toBe(200);
				expect(await response.json()).toMatchObject({
					items: [{ path: `/scope/${suffix}folder/needle.png`, contentType }],
				});
			}
		}
	});

	test("returns only the public validation message for malformed request bodies", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-validation" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-validation",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Validation key",
			scopes: ["files:list", "files:read", "files:write", "files:download"],
		});
		if (created._nay) {
			throw new Error(created._nay.message);
		}

		for (const [path, body] of [
			["/api/v1/files/list", { limit: 0 }],
			["/api/v1/files/list", { scanLimit: 0 }],
			["/api/v1/files/list", { contentTypePrefixes: [] }],
			["/api/v1/files/read", { path: "/file.md", cursor: 42 }],
			["/api/v1/files/write", { path: 42, content: "" }],
			["/api/v1/files/write-many", { files: 42 }],
			["/api/v1/files/download-urls", { fileNodeIds: [] }],
		] as const) {
			const response = await t.fetch(path, {
				method: "POST",
				headers: auth_headers(created._yay.credential),
				body: JSON.stringify(body),
			});
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				message: "Request body validation failed",
				errorCode: "invalid_input",
			});
		}

		const invalidJson = await t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: auth_headers(created._yay.credential),
			body: "{",
		});
		expect(invalidJson.status).toBe(400);
		expect(await invalidJson.json()).toEqual({
			message: "Failed to parse request body as JSON",
			errorCode: "invalid_input",
		});

		// A misspelled field must not be dropped in silence. The message names it and where it sits.
		for (const [path, body, message] of [
			[
				"/api/v1/files/write",
				{ path: "/a.md", content: "a", expectedRevison: "r" },
				'Unknown request field "expectedRevison". Remove it.',
			],
			[
				"/api/v1/files/write",
				{ path: "/a.md", content: "a", access: { readOnly: true, writable: true } },
				'Unknown request field "writable" in "access". Remove it.',
			],
			[
				"/api/v1/files/write-many",
				{
					files: [
						{ path: "/a.md", content: "a" },
						{ path: "/b.md", content: "b", overwrit: "fail" },
					],
				},
				'Unknown request field "overwrit" in "files.1". Remove it.',
			],
			["/api/v1/files/list", { path: "/", recursiv: true }, 'Unknown request field "recursiv". Remove it.'],
			[
				"/api/v1/files/query",
				{ mode: "folder", field: "metadata.status", match: { eq: "open", prefx: "o" } },
				'Unknown request field "prefx" in "match". Remove it.',
			],
			[
				"/api/v1/files/query",
				{ mode: "folder", field: "metadata.status", kind: "file" },
				'Unknown request field "kind". Remove it.',
			],
			[
				"/api/v1/files/query",
				{ mode: "search", field: "metadata.status", match: { exists: true }, kind: "folder" },
				'Unknown request field "kind". Remove it.',
			],
		] as const) {
			const response = await t.fetch(path, {
				method: "POST",
				headers: auth_headers(created._yay.credential),
				body: JSON.stringify(body),
			});
			expect(response.status).toBe(400);
			expect(((await response.json()) as { message: string }).message).toBe(message);
		}

		type PublicValidationError =
			| api_schemas_Main["/api/v1/files/list"]["POST"]["response"][400]["body"]
			| api_schemas_Main["/api/v1/files/read"]["POST"]["response"][400]["body"]
			| api_schemas_Main["/api/v1/files/write"]["POST"]["response"][400]["body"]
			| api_schemas_Main["/api/v1/files/download-urls"]["POST"]["response"][400]["body"];
		expectTypeOf<PublicValidationError>().toMatchTypeOf<{ message: string }>();
	});

	test("refuses content type filters that no index range serves", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-content-types" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Content type key",
			scopes: ["files:list"],
		});
		if (created._nay) throw new Error(created._nay.message);

		const badValue = 'contentTypePrefixes takes whole families like "image/" or exact types like "image/png".';
		const badShape = "contentTypePrefixes needs recursive: true and no extension.";
		for (const [body, message] of [
			[{ recursive: true, contentTypePrefixes: ["image"] }, badValue],
			[{ contentTypePrefixes: ["image/"] }, badShape],
		] as const) {
			const response = await t.fetch("/api/v1/files/list", {
				method: "POST",
				headers: auth_headers(created._yay.credential),
				body: JSON.stringify(body),
			});
			expect(response.status, JSON.stringify(body)).toBe(400);
			expect(await response.json()).toEqual({ message, errorCode: "invalid_input" });
		}
	});

	test("creates an API credential, reads files, updates usage, and revokes access", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-files" });
		await seed_markdown_file({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			path: "/payments/payment-001.md",
			committedMarkdown: "---\namount: 12.50\n---\nPayment one\n",
			pendingMarkdown: "---\namount: 999.00\n---\nPending private draft\n",
		});

		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-files",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Files reader",
			scopes: ["files:list", "files:read"],
		});
		expect(created._nay).toBeUndefined();
		const credential = created._yay!.credential;

		const listResponse = await t.fetch("/api/v1/files/list", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/payments", recursive: true, kind: "file", extension: "md" }),
		});
		expect(listResponse.status).toBe(200);
		// Check usage here, before another route can update it.
		expect(
			await t.run((ctx) =>
				ctx.db
					.query("api_credentials_last_used")
					.withIndex("by_credential", (q) => q.eq("credentialId", created._yay!.credentialId))
					.first(),
			),
		).toMatchObject({ credentialId: created._yay!.credentialId, lastUsedAt: expect.any(Number) });
		const listBody = (await listResponse.json()) as { items: Array<{ path: string }> };
		expect(listBody.items.map((item) => item.path)).toEqual(["/payments/payment-001.md"]);

		const readResponse = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/payments/payment-001.md" }),
		});
		expect(readResponse.status).toBe(200);
		const readBody = await readResponse.text();
		expect(readBody).toContain("amount: 12.50");
		expect(readBody).not.toContain("amount: 999.00");

		const afterUse = await t.run(async (ctx) => {
			return await ctx.db.get("api_credentials", created._yay!.credentialId);
		});
		expect(afterUse?.serviceAccountId).toBeNull();

		const listed = await asUser.query(api.public_api.api_credentials_list, {
			membershipId: db.membershipId,
		});
		expect(listed._nay).toBeUndefined();
		expect(listed._yay).toEqual([
			expect.objectContaining({
				credentialId: created._yay!.credentialId,
				name: "Files reader",
				keyId: created._yay!.keyId,
				obfuscatedValue: expect.stringContaining("****"),
				scopes: ["files:list", "files:read"],
				lastUsedAt: expect.any(Number),
			}),
		]);

		const revoked = await asUser.mutation(api.public_api.api_credential_revoke, {
			membershipId: db.membershipId,
			credentialId: created._yay!.credentialId,
		});
		expect(revoked._nay).toBeUndefined();
		const quotaAfterRevoke = await asUser.query(api.quotas.get, {
			quotaName: "active_api_credentials",
			membershipId: db.membershipId,
		});
		expect(quotaAfterRevoke?.usedCount).toBe(0);

		const afterRevoke = await t.fetch("/api/v1/files/list", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/" }),
		});
		expect(afterRevoke.status).toBe(401);
	});

	test("writes Markdown files and issues download URLs with a user API key", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-write" });

		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-write",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Files writer",
			scopes: ["files:list", "files:read", "files:write", "files:download"],
		});
		expect(created._nay).toBeUndefined();
		const credential = created._yay!.credential;

		for (const body of [
			{ path: "notes/report.md", content: "# Report" },
			{ path: "/", content: "# Report" },
			{ path: "/notes/Bad Report.txt", content: "# Report" },
			{ path: "/notes/report.md", content: "" },
		]) {
			const response = await t.fetch("/api/v1/files/write", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify(body),
			});
			expect(response.status).toBe(400);
		}

		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/notes/report.md", content: "# Report\n\nWritten via the public API\n" }),
		});
		expect(written.status).toBe(200);
		const writtenBody = (await written.json()) as { path: string; nodeId: string; contentType: string };
		expect(writtenBody).toEqual({
			path: "/notes/report.md",
			nodeId: expect.any(String),
			contentType: "text/markdown;charset=utf-8",
			revision: expect.any(String),
			size: expect.any(Number),
			contentChanged: false,
			normalizations: [],
			usedEditorText: false,
		});

		const listResponse = await t.fetch("/api/v1/files/list", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/notes" }),
		});
		expect(listResponse.status).toBe(200);
		const listBody = (await listResponse.json()) as { items: Array<{ path: string; nodeId: string }> };
		expect(listBody.items).toEqual([expect.objectContaining({ path: "/notes/report.md", nodeId: writtenBody.nodeId })]);

		const readResponse = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/notes/report.md" }),
		});
		expect(readResponse.status).toBe(200);
		expect(await readResponse.text()).toContain("Written via the public API");

		const conflict = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/notes/report.md", content: "# Replacement", overwrite: "fail" }),
		});
		expect(conflict.status).toBe(409);
		expect(((await conflict.json()) as { message: string }).message).toBe("A file already exists at this path");

		// Overwriting an editable Markdown file replaces its content in place: the nodeId stays
		// stable so open editors and links keep working.
		const replaced = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/notes/report.md", content: "# Replacement\n\nReplaced via the public API\n" }),
		});
		expect(replaced.status).toBe(200);
		const replacedBody = (await replaced.json()) as { nodeId: string };
		expect(replacedBody.nodeId).toBe(writtenBody.nodeId);

		const download = await t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ fileNodeIds: [replacedBody.nodeId], expiresInSeconds: 60 }),
		});
		expect(download.status).toBe(200);
		const downloadBody = (await download.json()) as {
			items: Array<{ fileNodeId: string; url: string; expiresAt: number }>;
		};
		expect(downloadBody.items[0]?.fileNodeId).toBe(replacedBody.nodeId);
		expect(downloadBody.items[0]?.expiresAt).toBeGreaterThan(Date.now());
		const downloaded = await fetch(downloadBody.items[0]!.url);
		expect(downloaded.status).toBe(200);
		expect(await downloaded.text()).toContain("Replaced via the public API");

		// Every published write consumed its stage; nothing is left for the cleanup cron.
		const stages = await t.run(async (ctx) => await ctx.db.query("public_api_file_write_stages").collect());
		expect(stages).toEqual([]);
	});

	test.each(
		[
			{ path: "/brief.html", contentType: undefined, storedType: "text/html;charset=utf-8" },
			{ path: "/brief.htm", contentType: undefined, storedType: "text/html;charset=utf-8" },
			{ path: "/brief.txt", contentType: "text/html", storedType: "text/html;charset=utf-8" },
			{ path: "/brief.html", contentType: "text/plain", storedType: "text/plain;charset=utf-8" },
		].flatMap((file) => [false, true].map((nonCollaborative) => ({ ...file, nonCollaborative }))),
	)(
		"writes and downloads $path ($storedType, nonCollaborative: $nonCollaborative)",
		async ({ path, contentType, storedType, nonCollaborative }) => {
			vi.useFakeTimers();
			const t = test_convex();
			install_r2_object_reads();
			const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-html" });
			const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
			const created = await asUser.mutation(api.public_api.api_credential_create, {
				serviceAccountId: null,
				membershipId: db.membershipId,
				name: "HTML writer",
				scopes: ["files:read", "files:write", "files:download"],
			});
			if (created._nay) throw new Error(created._nay.message);
			const headers = auth_headers(created._yay.credential);
			const content = "<!doctype html>\n<html><head><title>Brief</title></head><body><p>First</p></body></html>\n";
			const written = await t.fetch("/api/v1/files/write", {
				method: "POST",
				headers,
				body: JSON.stringify({ path, contentType, content, nonCollaborative }),
			});
			expect(written.status).toBe(200);
			const writtenBody = (await written.json()) as { nodeId: Id<"files_nodes">; contentType: string };
			expect(writtenBody.contentType).toBe(storedType);
			const fileNode = await t.run((ctx) => ctx.db.get("files_nodes", writtenBody.nodeId));
			expect(fileNode).toMatchObject({
				contentType: storedType,
				textKind: "plain_text",
				collaborationEnabled: !nonCollaborative,
			});
			expect(fileNode?.yjsSnapshotId !== null).toBe(!nonCollaborative);

			// A later write keeps the stored type, including older plain text named .html.
			const nextContent = content.replace("First", "Saved");
			const replaced = await t.fetch("/api/v1/files/write", {
				method: "POST",
				headers,
				body: JSON.stringify({ path, content: nextContent }),
			});
			expect(replaced.status).toBe(200);
			expect(await replaced.json()).toMatchObject({ nodeId: writtenBody.nodeId, contentType: storedType });
			await finish_saved_file_content(t, writtenBody.nodeId);
			const read = await t.fetch("/api/v1/files/read", { method: "POST", headers, body: JSON.stringify({ path }) });
			expect(read.status).toBe(200);
			expect(await read.text()).toEqual(nextContent);

			const getUrl = vi.spyOn(R2.prototype, "getUrl");
			getUrl.mockClear();
			const download = await t.fetch("/api/v1/files/download-urls", {
				method: "POST",
				headers,
				body: JSON.stringify({ fileNodeIds: [writtenBody.nodeId] }),
			});
			expect(download.status).toBe(200);
			expect(getUrl).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					responseContentType: storedType,
					responseContentDisposition: `attachment; filename*=UTF-8''${path.slice(1)}`,
				}),
			);
		},
	);

	test("the write route creates a non-collaborative file with no Yjs docs", async () => {
		vi.useFakeTimers();
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-non-collaborative" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-non-collaborative",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Files writer",
			scopes: ["files:list", "files:read", "files:write"],
		});
		expect(created._nay).toBeUndefined();
		const credential = created._yay!.credential;

		const content = "---\ntitle: Imported\nowner: ada\n---\n\n# Imported\n\nno collaboration here\n";
		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/imported/report.md", content, nonCollaborative: true }),
		});
		expect(written.status).toBe(200);
		const writtenBody = (await written.json()) as { nodeId: string };
		await test_finish_file_index(t, writtenBody.nodeId as Id<"files_nodes">);

		const stored = await t.run(async (ctx) => {
			const node = await ctx.db.get("files_nodes", writtenBody.nodeId as Id<"files_nodes">);
			return {
				collaborationEnabled: node?.collaborationEnabled,
				textKind: node?.textKind,
				hasPointers: node?.yjsSnapshotId !== null || node?.yjsLastSequenceId !== null,
				yjsSnapshots: (await ctx.db.query("files_yjs_snapshots").collect()).length,
				yjsLastSequences: (await ctx.db.query("files_yjs_docs_last_sequences").collect()).length,
				yjsUpdates: (await ctx.db.query("files_yjs_updates").collect()).length,
				assetKinds: (await ctx.db.query("files_r2_assets").collect()).map((asset) => asset.kind),
				metadataFields: (await ctx.db.query("files_metadata_docs").collect()).map((entry) => entry.fieldPath).sort(),
				stages: (await ctx.db.query("public_api_file_write_stages").collect()).length,
			};
		});

		// The file is editable text — it keeps its shape — but it has no collaborative document at
		// all, and no leftover Yjs snapshot asset from the staging step.
		expect(stored.collaborationEnabled).toBe(false);
		expect(stored.textKind).toBe("rich_text");
		expect(stored.hasPointers).toBe(false);
		expect(stored.yjsSnapshots).toBe(0);
		expect(stored.yjsLastSequences).toBe(0);
		expect(stored.yjsUpdates).toBe(0);
		expect(stored.assetKinds).toEqual(["content_snapshot"]);
		expect(stored.stages).toBe(0);

		// Frontmatter indexing still runs, so these files stay findable by metadata search. Each key
		// produces a field doc and a value doc, and the route adds its own `source: api` key.
		expect(stored.metadataFields).toEqual([
			"frontmatter.owner",
			"frontmatter.owner",
			"frontmatter.title",
			"frontmatter.title",
			"metadata.source",
			"metadata.source",
		]);

		// The read route serves the committed content, so a caller cannot tell the difference.
		const readResponse = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/imported/report.md" }),
		});
		expect(readResponse.status).toBe(200);
		expect(await readResponse.text()).toContain("no collaboration here");

		// Without the flag the same route still creates a normal collaborative file. Without this
		// the checks above could pass because the route ignores the flag and never builds a
		// document at all.
		const collaborative = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/imported/normal.md", content: "# Normal\n\nbody\n" }),
		});
		expect(collaborative.status).toBe(200);
		const collaborativeNodeId = ((await collaborative.clone().json()) as { nodeId: string }).nodeId;
		const collaborativeNode = await t.run(async (ctx) => {
			const node = await ctx.db.get("files_nodes", collaborativeNodeId as Id<"files_nodes">);
			return {
				collaborationEnabled: node?.collaborationEnabled,
				hasPointers: node?.yjsSnapshotId !== null && node?.yjsLastSequenceId !== null,
			};
		});
		expect(collaborativeNode.collaborationEnabled).toBe(true);
		expect(collaborativeNode.hasPointers).toBe(true);

		// The flag is read only when the write creates the file. Sending it over the collaborative
		// file keeps that file collaborative: turning collaboration off deletes the edit history,
		// and only the Properties dialog asks the user about that. An importer that always sends
		// the flag must not flip a file behind their back.
		const flagOnExisting = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				path: "/imported/normal.md",
				content: "# Normal\n\nsecond body\n",
				nonCollaborative: true,
			}),
		});
		expect(flagOnExisting.status).toBe(200);
		expect(((await flagOnExisting.clone().json()) as { nodeId: string }).nodeId).toBe(collaborativeNodeId);
		const afterFlagOnExisting = await t.run(async (ctx) => {
			const node = await ctx.db.get("files_nodes", collaborativeNodeId as Id<"files_nodes">);
			return {
				collaborationEnabled: node?.collaborationEnabled,
				hasPointers: node?.yjsSnapshotId !== null && node?.yjsLastSequenceId !== null,
				versions: (await ctx.db.query("files_snapshots").collect()).filter(
					(snapshot) => snapshot.fileNodeId === (collaborativeNodeId as Id<"files_nodes">),
				).length,
			};
		});
		expect(afterFlagOnExisting.collaborationEnabled).toBe(true);
		expect(afterFlagOnExisting.hasPointers).toBe(true);
		expect(afterFlagOnExisting.versions).toBe(2);
		await finish_saved_file_content(t, collaborativeNodeId as Id<"files_nodes">);
		const readAfterFlag = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/imported/normal.md" }),
		});
		expect(readAfterFlag.status).toBe(200);
		expect(await readAfterFlag.text()).toBe("# Normal\n\nsecond body\n");

		// Writing again over the non-collaborative file replaces its text in place. Without this the
		// write would archive the file and create a new one, so a repeated import would change the
		// nodeId every run.
		const replaced = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				path: "/imported/report.md",
				content: "# Imported\n\nsecond import\n",
			}),
		});
		expect(replaced.status).toBe(200);
		expect(((await replaced.json()) as { nodeId: string }).nodeId).toBe(writtenBody.nodeId);

		const afterReplace = await t.run(async (ctx) => {
			const node = await ctx.db.get("files_nodes", writtenBody.nodeId as Id<"files_nodes">);
			return {
				collaborationEnabled: node?.collaborationEnabled,
				archived: node?.archiveOperationId !== null,
				yjsSnapshots: (await ctx.db.query("files_yjs_snapshots").collect()).length,
				// One version per write on this file, plus the one the collaborative file created.
				versions: (await ctx.db.query("files_snapshots").collect()).filter(
					(snapshot) => snapshot.fileNodeId === (writtenBody.nodeId as Id<"files_nodes">),
				).length,
			};
		});
		expect(afterReplace.collaborationEnabled).toBe(false);
		expect(afterReplace.archived).toBe(false);
		// The collaborative file made the only Yjs snapshot in the workspace; the replace made none.
		expect(afterReplace.yjsSnapshots).toBe(1);
		expect(afterReplace.versions).toBe(2);

		const readAgain = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/imported/report.md" }),
		});
		expect(await readAgain.text()).toContain("second import");

		// A re-import of the same text mints no new version.
		const unchanged = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				path: "/imported/report.md",
				content: "# Imported\n\nsecond import\n",
				skipIfUnchanged: true,
			}),
		});
		expect(unchanged.status).toBe(200);
		expect((await unchanged.json()) as { unchanged?: boolean }).toMatchObject({ unchanged: true });
		expect(
			await t.run(
				async (ctx) =>
					(await ctx.db.query("files_snapshots").collect()).filter(
						(snapshot) => snapshot.fileNodeId === (writtenBody.nodeId as Id<"files_nodes">),
					).length,
			),
		).toBe(2);
	});

	test("ordinary cleanup ledgers orphaned keys after the stage already vanished", async () => {
		const t = test_convex();
		vi.spyOn(r2_confirmed_object_delete, "delete_object").mockRejectedValue(new Error("keep jobs pending"));
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-orphaned-stage" });
		const staged = await seed_public_file_write_stage({
			t,
			db,
			path: "/orphaned.md",
			expiresAt: Date.now() + 60_000,
		});

		// A plugin run may finish and remove the stage while its R2 writes are still running. The
		// action must still create deletion jobs for the exact keys after those writes finish.
		await t.run(async (ctx) => {
			await ctx.db.delete("files_r2_assets", staged.yjsSnapshotAssetId);
			await ctx.db.delete("files_r2_assets", staged.contentSnapshotAssetId);
			await ctx.db.delete("public_api_file_write_stages", staged.stageId);
		});
		await t.mutation(internal.public_api.cleanup_file_write_stage, {
			stageId: staged.stageId,
			orphanedKeys: staged.keys,
			orphanedScope: { organizationId: db.organizationId, workspaceId: db.workspaceId },
		});

		const jobs = await t.run(async (ctx) => ctx.db.query("files_r2_object_deletion_jobs").collect());
		expect(jobs.map((job) => job.r2Key).sort()).toEqual([...staged.keys].sort());
		expect(jobs.every((job) => job.reason === "failed_create")).toBe(true);
		// This fallback runs after the action's R2 writes finish. It must not shorten a later delete
		// time already saved by earlier cleanup.
		expect(jobs.every((job) => job.putMayArriveUntil === undefined)).toBe(true);
	});

	test("stage cleanup keeps a tombstone through a late action PUT after the action crashes", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-late-stage-put" });
		const now = Date.now();
		const expiresAt = now + 60_000;
		const staged = await seed_public_file_write_stage({
			t,
			db,
			path: "/late-stage-put.md",
			expiresAt,
		});
		const [key] = staged.keys;
		if (!key) {
			throw new Error("Expected a staged R2 key");
		}

		// Plugin or tenant cleanup may run while the request still writes to R2. Simulate cleanup
		// finishing before that late write arrives.
		await t.mutation(internal.public_api.cleanup_file_write_stage, { stageId: staged.stageId });
		const job = await t.run(async (ctx) =>
			ctx.db
				.query("files_r2_object_deletion_jobs")
				.withIndex("by_r2_key", (q) => q.eq("r2Key", key))
				.first(),
		);
		if (!job) {
			throw new Error("Expected a deletion job");
		}
		const putMayArriveUntil = expiresAt + r2_PUT_MAY_ARRIVE_MARGIN_MS;
		expect(job.putMayArriveUntil).toBe(putMayArriveUntil);
		r2Objects.delete(key);
		await t.mutation(internal.r2_client.settle_object_deletion_job, {
			jobId: job._id,
			generation: job.generation,
			deletedAt: now,
		});
		expect(await t.run(async (ctx) => ctx.db.get("files_r2_object_deletion_jobs", job._id))).toMatchObject({
			nextAttemptAt: putMayArriveUntil,
		});

		// The R2 write then arrives and the action crashes. The saved job must delete once more after
		// no later write can arrive.
		r2Objects.set(key, "late bytes");
		vi.spyOn(Date, "now").mockReturnValue(putMayArriveUntil + 1);
		await t.action(internal.r2_client.process_object_deletion_job, {
			jobId: job._id,
			generation: job.generation,
		});
		expect(r2Objects.has(key)).toBe(false);
		expect(await t.run(async (ctx) => ctx.db.get("files_r2_object_deletion_jobs", job._id))).toBeNull();
	});

	test("expired public file write stages hand every exact key to the deletion ledger", async () => {
		const t = test_convex();
		vi.spyOn(r2_confirmed_object_delete, "delete_object").mockRejectedValue(new Error("keep jobs pending"));
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-expired-stage" });
		const now = Date.now();
		const staged = await seed_public_file_write_stage({
			t,
			db,
			path: "/expired.md",
			expiresAt: now - 1,
		});

		const cleaned = await t.mutation(internal.public_api.cleanup_expired_file_write_stages, {
			_test_now: now,
			batchSize: 10,
			_test_disableReschedule: true,
		});
		expect(cleaned).toEqual({ deletedCount: 1, done: true });

		await t.run(async (ctx) => {
			const jobs = await ctx.db.query("files_r2_object_deletion_jobs").collect();
			expect(jobs.map((job) => job.r2Key).sort()).toEqual([...staged.keys].sort());
			expect(jobs.every((job) => job.reason === "failed_create")).toBe(true);
			expect(jobs.every((job) => job.putMayArriveUntil === now - 1 + r2_PUT_MAY_ARRIVE_MARGIN_MS)).toBe(true);
			expect(await ctx.db.get("files_r2_assets", staged.yjsSnapshotAssetId)).toBeNull();
			expect(await ctx.db.get("files_r2_assets", staged.contentSnapshotAssetId)).toBeNull();
			expect(await ctx.db.get("public_api_file_write_stages", staged.stageId)).toBeNull();
		});
	});

	// A file the public API creates says so, so a member can tell API-written files from what
	// somebody uploaded or the agent wrote.
	test("POST /api/v1/files/write stamps the api source on a file it creates", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-stamp" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-stamp",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Stamp writer",
			scopes: ["files:read", "files:write"],
		});
		expect(created._nay).toBeUndefined();
		const credential = created._yay!.credential;

		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/api-stamped/report.md", content: "# Title\n" }),
		});
		expect(written.status).toBe(200);
		await test_finish_file_index(t, ((await written.json()) as { nodeId: Id<"files_nodes"> }).nodeId);

		const metadataDocs = await t.run(async (ctx) => {
			const node = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", db.organizationId)
						.eq("workspaceId", db.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/api-stamped/report.md")
						.eq("archiveOperationId", null),
				)
				.first();
			if (!node) {
				throw new Error("Expected the written file node");
			}
			return await ctx.db
				.query("files_metadata_docs")
				.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
					q
						.eq("organizationId", db.organizationId)
						.eq("workspaceId", db.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", node._id),
				)
				.collect();
		});
		expect(
			Object.fromEntries(
				metadataDocs.filter((doc) => doc.docKind === "value").map((doc) => [doc.fieldPath, doc.searchValue]),
			),
		).toEqual({ "metadata.source": "api" });
	});

	test("public write, write-many, touch and uploads normalize special names", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-special-names" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Special names",
			scopes: ["files:read", "files:write"],
		});
		expect(created._nay).toBeUndefined();
		const headers = auth_headers(created._yay!.credential);
		for (const [route, body] of [
			["/api/v1/files/write", { path: "/.AGENTS/agents.md", content: "# Instructions\n" }],
			["/api/v1/files/write-many", { files: [{ path: "/.agents/skills/one/skill.md", content: "# Skill\n" }] }],
			["/api/v1/files/touch", { paths: ["/.agents/readme.md"] }],
			["/api/v1/files/upload-urls", { files: [{ path: "/uploads/agents.md", contentType: "text/markdown", size: 1 }] }],
			["/api/v1/files/write", { path: "/single/readme", content: "# Readme\n" }],
			["/api/v1/files/write-many", { files: [{ path: "/batch/readme", content: "# Readme\n" }] }],
			["/api/v1/files/touch", { paths: ["/empty/readme"] }],
			["/api/v1/files/upload-urls", { files: [{ path: "/uploads/readme", contentType: "text/markdown", size: 1 }] }],
		] as const) {
			const response = await t.fetch(route, { method: "POST", headers, body: JSON.stringify(body) });
			expect(response.status, `${route}: ${await response.text()}`).toBe(200);
		}
		const paths = await t.run(async (ctx) => (await ctx.db.query("files_nodes").collect()).map((node) => node.path));
		expect(paths).toEqual(
			expect.arrayContaining([
				"/.agents/AGENTS.md",
				"/.agents/skills/one/SKILL.md",
				"/.agents/README.md",
				"/uploads/AGENTS.md",
				"/single/README.md",
				"/batch/README.md",
				"/empty/README.md",
				"/uploads/README.md",
			]),
		);
		const invalid = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers,
			body: JSON.stringify({ path: "/Bad Folder/agents.md", content: "text" }),
		});
		expect(invalid.status).toBe(400);
	});

	test.each([
		["write", "agents.md", "AGENTS.md"],
		["write-many", "skill.md", "SKILL.md"],
		["touch", "readme.md", "README.md"],
		["write", "readme", "README.md"],
		["write-many", "readme", "README.md"],
		["touch", "readme", "README.md"],
	] as const)("%s preserves an existing literal special-name target", async (door, literalName, canonicalName) => {
		vi.useFakeTimers();
		for (const withCanonicalSibling of [false, true]) {
			const t = test_convex();
			install_r2_object_reads();
			const db = await seed_signed_in_membership({ t, clerkUserId: `clerk-literal-${door}` });
			const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
			const credential = await asUser.mutation(api.public_api.api_credential_create, {
				serviceAccountId: null,
				membershipId: db.membershipId,
				name: "Literal writer",
				scopes: ["files:read", "files:write"],
			});
			expect(credential._nay).toBeUndefined();
			const headers = auth_headers(credential._yay!.credential);
			const literalPath = `/${literalName}`;
			const canonicalPath = `/${canonicalName}`;
			// Lowercase names were valid before special casing was added. Keep that saved node.
			const literalId = await seed_markdown_file({ t, ...db, path: literalPath, committedMarkdown: "Legacy text\n" });
			const canonicalId = withCanonicalSibling
				? await seed_markdown_file({ t, ...db, path: canonicalPath, committedMarkdown: "Canonical text\n" })
				: null;
			const content = "Updated legacy text\n";
			const body =
				door === "touch"
					? { paths: [literalPath] }
					: door === "write-many"
						? { files: [{ path: literalPath, content }] }
						: { path: literalPath, content };
			const response = await t.fetch(`/api/v1/files/${door}`, { method: "POST", headers, body: JSON.stringify(body) });
			expect(response.status).toBe(200);
			const result: unknown = await response.json();
			const expected = { path: literalPath, nodeId: literalId };
			expect(result).toMatchObject(
				door === "touch"
					? { files: [{ ...expected, created: false }] }
					: door === "write-many"
						? { written: [expected], errors: [] }
						: expected,
			);
			await finish_saved_file_content(t, literalId);
			const read = await t.fetch("/api/v1/files/read", {
				method: "POST",
				headers,
				body: JSON.stringify({ path: literalPath }),
			});
			expect(await read.text()).toEqual(door === "touch" ? "Legacy text\n" : content);
			const nodes = await t.run(async (ctx) =>
				(await ctx.db.query("files_nodes").collect()).filter((node) => node.archiveOperationId === null),
			);
			expect(nodes.find((node) => node.path === literalPath)?._id).toBe(literalId);
			expect(nodes.find((node) => node.path === canonicalPath)?._id ?? null).toBe(canonicalId);
			if (canonicalId) {
				const readCanonical = await t.fetch("/api/v1/files/read", {
					method: "POST",
					headers,
					body: JSON.stringify({ path: canonicalPath }),
				});
				expect(await readCanonical.text()).toEqual("Canonical text\n");
			}
		}
	});

	test("POST /api/v1/files/write with CRLF content stores LF everywhere", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-lf" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-lf",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "LF writer",
			scopes: ["files:read", "files:write", "files:download"],
		});
		expect(created._nay).toBeUndefined();
		const credential = created._yay!.credential;

		// One leading BOM plus CRLF and a lone CR: the request boundary normalizes all of them
		// BEFORE the byte count and the fan-out, so the document, the R2 snapshot, the chunks and
		// the stored size all agree on one LF string.
		const crlfContent = "\uFEFF# Title\r\n\r\nline one\r\nline two\rline three\n";
		const normalizedContent = "# Title\n\nline one\nline two\nline three\n";

		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/lf/report.md", content: crlfContent }),
		});
		expect(written.status).toBe(200);
		const writtenBody = (await written.json()) as { nodeId: string };

		// Chunks (the read route serves committed chunks) agree on LF.
		const readResponse = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/lf/report.md" }),
		});
		expect(readResponse.status).toBe(200);
		expect(await readResponse.text()).toBe(normalizedContent);

		// The R2 content snapshot holds the same LF bytes.
		const download = await t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ fileNodeIds: [writtenBody.nodeId], expiresInSeconds: 60 }),
		});
		expect(download.status).toBe(200);
		const downloadBody = (await download.json()) as {
			items: Array<{ url: string; fileNodeId: string; name: string; contentType: string }>;
		};
		expect(downloadBody.items[0]).toMatchObject({
			fileNodeId: writtenBody.nodeId,
			name: "report.md",
			contentType: "text/markdown;charset=utf-8",
		});
		const downloaded = await fetch(downloadBody.items[0]!.url);
		expect(await downloaded.text()).toBe(normalizedContent);

		// The stored size is the normalized byte count.
		const assetSize = await t.run(async (ctx) => {
			const node = await ctx.db.get("files_nodes", writtenBody.nodeId as Id<"files_nodes">);
			const asset = node?.assetId ? await ctx.db.get("files_r2_assets", node.assetId) : null;
			return asset?.size;
		});
		expect(assetSize).toBe(files_get_utf8_byte_size(normalizedContent));

		// The document holds the LF text. Re-sending the normalized string with skipIfUnchanged
		// writes it into the reconstructed document, and only an already-LF document makes that
		// write a no-op.
		const unchanged = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/lf/report.md", content: normalizedContent, skipIfUnchanged: true }),
		});
		expect(unchanged.status).toBe(200);
		expect((await unchanged.json()) as object).toMatchObject({ nodeId: writtenBody.nodeId, unchanged: true });
	});

	test("signed download URLs pin the name-derived type and serve non-media as attachments", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-attachment" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-attachment",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Attachment checker",
			scopes: ["files:write", "files:download"],
		});
		expect(created._nay).toBeUndefined();
		const credential = created._yay!.credential;

		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/attach/report.md", content: "# Attachment check\n" }),
		});
		expect(written.status).toBe(200);
		const writtenBody = (await written.json()) as { nodeId: string };

		const getUrlSpy = vi.spyOn(R2.prototype, "getUrl");
		getUrlSpy.mockClear();
		const download = await t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ fileNodeIds: [writtenBody.nodeId], expiresInSeconds: 60 }),
		});
		expect(download.status).toBe(200);

		// The pinned type and disposition are the whole defense because a presigned R2 GET carries no
		// nosniff/CSP). Editable text derives its type from the NAME and never serves inline.
		const signingCall = getUrlSpy.mock.calls.find(([, options]) => options?.responseContentType !== undefined);
		expect(signingCall?.[1]).toMatchObject({
			responseContentType: "text/markdown;charset=utf-8",
			responseContentDisposition: "attachment; filename*=UTF-8''report.md",
		});
	});

	test("an error the route does not catch answers 500 internal_error without its text", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-uncaught" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-uncaught",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Uncaught error checker",
			scopes: ["files:write", "files:download"],
		});
		if (created._nay) throw new Error(created._nay.message);
		const credential = created._yay.credential;
		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/uncaught/report.md", content: "# Report\n" }),
		});
		expect(written.status).toBe(200);
		const writtenBody = (await written.json()) as { nodeId: string };

		vi.spyOn(R2.prototype, "getUrl").mockRejectedValueOnce(new Error("secret signing detail"));
		const download = await t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ fileNodeIds: [writtenBody.nodeId] }),
		});
		expect(download.status).toBe(500);
		expect(await download.json()).toEqual({ message: "Internal error", errorCode: "internal_error" });
	});

	test("skipIfUnchanged compares against the saved text, not the caller's own proposal", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-skip-proposal" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-skip-proposal",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Skip writer",
			scopes: ["files:read", "files:write"],
		});
		expect(created._nay).toBeUndefined();
		const credential = created._yay!.credential;

		const content = "# Report\n\nSaved content\n";
		const first = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/skip/proposal.md", content, nonCollaborative: true }),
		});
		expect(first.status).toBe(200);
		const nodeId = ((await first.json()) as { nodeId: string }).nodeId as Id<"files_nodes">;

		// The agent proposed a change to this user. The proposal's text is not the file.
		const proposalContent = "# Report\n\nProposed content\n";
		const batch = await t.mutation(internal.files_pending_updates.create_file_pending_update_operation_batch_internal, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			target: { kind: "saved", id: nodeId },
			expectedPendingContentVersion: (await t.run((ctx) => ctx.db.get("files_nodes", nodeId)))!.pendingContentVersion,
		});
		if (batch._nay) {
			throw new Error(batch._nay.message);
		}
		const staged = await t.mutation(internal.files_pending_updates.stage_file_pending_update_text_input_internal, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			operationBatchId: batch._yay.operationBatchId,
			role: "unstaged",
			text: proposalContent,
		});
		if (staged._nay) {
			throw new Error(staged._nay.message);
		}
		const pending = await t.action(internal.files_pending_updates.upsert_file_pending_update_internal_action, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			target: { kind: "saved", id: nodeId },
			operationBatchId: batch._yay.operationBatchId,
		});
		if (pending._nay) {
			throw new Error(pending._nay.message);
		}
		const before = await t.run(async (ctx) => ctx.db.get("files_nodes", nodeId));

		// Writing the proposal's text with the flag is a real save, not a no-op.
		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/skip/proposal.md", content: proposalContent, skipIfUnchanged: true }),
		});
		expect(written.status).toBe(200);
		expect(await written.json()).not.toHaveProperty("unchanged");
		const after = await t.run(async (ctx) => ctx.db.get("files_nodes", nodeId));
		expect(after?.assetId).not.toBe(before?.assetId);
	});

	test("skipIfUnchanged skips staging when the content did not change", async () => {
		vi.useFakeTimers();
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-skip-unchanged" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-skip-unchanged",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Skip writer",
			scopes: ["files:read", "files:write"],
		});
		expect(created._nay).toBeUndefined();
		const credential = created._yay!.credential;

		const content = "# Report\n\nStable content\n";
		const first = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/skip/report.md", content }),
		});
		expect(first.status).toBe(200);
		const firstBody = (await first.json()) as { nodeId: string };

		const before = await t.run(async (ctx) => ({
			snapshots: (await ctx.db.query("files_snapshots").collect()).length,
			assets: (await ctx.db.query("files_r2_assets").collect()).length,
		}));

		// Same content again with the flag: no new version snapshot, no new asset docs.
		const unchanged = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/skip/report.md", content, skipIfUnchanged: true }),
		});
		expect(unchanged.status).toBe(200);
		expect(await unchanged.json()).toEqual({
			path: "/skip/report.md",
			nodeId: firstBody.nodeId,
			contentType: "text/markdown;charset=utf-8",
			revision: expect.any(String),
			size: expect.any(Number),
			contentChanged: false,
			normalizations: [],
			usedEditorText: false,
			unchanged: true,
		});
		const after = await t.run(async (ctx) => ({
			snapshots: (await ctx.db.query("files_snapshots").collect()).length,
			assets: (await ctx.db.query("files_r2_assets").collect()).length,
		}));
		expect(after).toEqual(before);

		// Changed content with the flag writes normally.
		const changed = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/skip/report.md", content: "# Report\n\nNew content\n", skipIfUnchanged: true }),
		});
		expect(changed.status).toBe(200);
		const changedBody = (await changed.json()) as { nodeId: string };
		expect(changedBody.nodeId).toBe(firstBody.nodeId);
		expect(changedBody).not.toHaveProperty("unchanged");

		await finish_saved_file_content(t, changedBody.nodeId as Id<"files_nodes">);
		const readResponse = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/skip/report.md" }),
		});
		expect(readResponse.status).toBe(200);
		expect(await readResponse.text()).toContain("New content");
	});

	test("a fill keeps the exact bytes, and no later background save rewrites them", async () => {
		vi.useFakeTimers();
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-exact-fill" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Exact writer",
			scopes: ["files:read", "files:write"],
		});
		if (created._nay) throw new Error(created._nay.message);
		const write = (body: Record<string, unknown>) =>
			t.fetch("/api/v1/files/write", {
				method: "POST",
				headers: auth_headers(created._yay.credential),
				body: JSON.stringify({ path: "/exact/notes.md", ...body }),
			});
		const read = async () => {
			const response = await t.fetch("/api/v1/files/read", {
				method: "POST",
				headers: auth_headers(created._yay.credential),
				body: JSON.stringify({ path: "/exact/notes.md" }),
			});
			expect(response.status).toBe(200);
			return await response.text();
		};

		const first = await write({ content: "# Title\n\nBody text\n" });
		expect(first.status).toBe(200);
		const nodeId = ((await first.json()) as { nodeId: Id<"files_nodes"> }).nodeId;
		await finish_saved_file_content(t, nodeId);
		const count_versions = () =>
			t.run(
				async (ctx) =>
					(await ctx.db.query("files_snapshots").collect()).filter((doc) => doc.fileNodeId === nodeId).length,
			);
		const versionsBefore = await count_versions();

		// Extra blank lines keep the same document, so the editor update is empty, but the bytes
		// change: the write is saved, and stays saved byte for byte.
		const reformatted = "# Title\n\n\n\nBody text\n";
		const saved = await write({ content: reformatted, skipIfUnchanged: true });
		expect(saved.status).toBe(200);
		expect(await saved.json()).not.toHaveProperty("unchanged");
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		expect(await read()).toBe(reformatted);

		// The editor would save this differently, with one blank line instead of three.
		const content = "# Notes\n\n\n\nOther text\n";
		expect((await write({ content })).status).toBe(200);
		const state = await t.query(internal.files_nodes.get_file_content_materialization_state, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			nodeId,
		});
		expect(state?.yjsSnapshotDoc.sequence, "the fill installs its own snapshot").toBe(
			state?.yjsLastSequenceDoc.lastSequence,
		);
		expect(state?.yjsLastSequenceDoc.unmaterializedUpdateCount).toBe(0);
		expect(await read()).toBe(content);

		// Neither the scheduled cleanup nor a job started later for the same sequence (a resume, a
		// download) may rewrite the text in editor style.
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		expect(
			await t.action(internal.files_nodes_content.materialize_file_content, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				nodeId,
				userId: db.userId,
				targetSequence: state!.yjsLastSequenceDoc.lastSequence,
			}),
		).toEqual({ _yay: null });
		expect(await read()).toBe(content);
		expect(await count_versions(), "one version for each write").toBe(versionsBefore + 2);
	});

	test("a replace needs write on the file and its folder only, not on a locked folder above", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-nested-scope-owner" });

		// /outer and /outer/inner are each restricted on their own. The writer holds the inner scope
		// and nothing on the outer one, which is what nested scopes are for.
		const seeded = await t.run(async (ctx) => {
			const now = Date.now();
			const outerId = await ctx.db.insert("files_nodes", {
				readOnly: false,
				readOnlyDecisionId: null,
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				parentId: files_ROOT_ID,
				name: "outer",
				sortName: files_sort_text_key("outer"),
				path: "/outer",
				treePath: "/outer/",
				pathDepth: 1,
				kind: "folder",
				lowercaseExtension: null,
				createdBy: db.userId,
				updatedBy: db.userId,
				updatedAt: now,
				contentType: null,
				assetId: null,
				pendingContentVersion: 1,
				contentByteSize: null,
				textKind: null,
				collaborationEnabled: null,
				yjsSnapshotId: null,
				yjsLastSequenceId: null,
				statsId: null,
				contentTooLargeByteSize: null,
				contentShapeMismatchAt: null,
				contentYjsStateTooLargeByteSize: null,
				restrictedScopeNodeId: null,
				extendedScopeNodeId: null,
				isRestrictedScopeRoot: false,
				archiveOperationId: null,
			});
			const innerId = await ctx.db.insert("files_nodes", {
				readOnly: false,
				readOnlyDecisionId: null,
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				parentId: outerId,
				name: "inner",
				sortName: files_sort_text_key("inner"),
				path: "/outer/inner",
				treePath: "/outer/inner/",
				pathDepth: 2,
				kind: "folder",
				lowercaseExtension: null,
				createdBy: db.userId,
				updatedBy: db.userId,
				updatedAt: now,
				contentType: null,
				assetId: null,
				pendingContentVersion: 1,
				contentByteSize: null,
				textKind: null,
				collaborationEnabled: null,
				yjsSnapshotId: null,
				yjsLastSequenceId: null,
				statsId: null,
				contentTooLargeByteSize: null,
				contentShapeMismatchAt: null,
				contentYjsStateTooLargeByteSize: null,
				restrictedScopeNodeId: null,
				extendedScopeNodeId: null,
				isRestrictedScopeRoot: false,
				archiveOperationId: null,
			});
			await ctx.db.patch("files_nodes", outerId, { restrictedScopeNodeId: outerId });
			await ctx.db.patch("files_nodes", innerId, { restrictedScopeNodeId: innerId });

			const writerId = await ctx.db.insert("users", { clerkUserId: "clerk-nested-scope-writer" });
			const writerMembershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: writerId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: now,
				displayName: "",
				sortDisplayName: "",
			});
			await access_control_db_ensure_role_assignment(ctx, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: writerId,
				role: "member",
				now,
			});
			for (const permission of ["content.read", "content.write"] as const) {
				await ctx.db.insert("access_control_permission_grants", {
					organizationId: db.organizationId,
					workspaceId: db.workspaceId,
					resourceKind: "file",
					resourceId: String(innerId),
					principalKind: "user",
					userId: writerId,
					permission,
					createdAt: now,
					updatedAt: now,
				});
			}

			return { outerId, innerId, writerId, writerMembershipId };
		});

		const targetNodeId = await seed_markdown_file({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			path: "/outer/inner/report.md",
			committedMarkdown: "# Original",
		});

		const stageId = await t.run(async (ctx) => {
			const now = Date.now();
			// Inserted rather than created through `api_credential_create`: publication only reads the
			// doc's owner and revocation, and the real mutation drags in the credential quota.
			const credentialId = await ctx.db.insert("api_credentials", {
				serviceAccountId: null,
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: seeded.writerId,
				name: "Nested writer",
				keyId: "key-nested-writer",
				obfuscatedValue: "sk_...aaaa",
				secretHash: "hash",
				scopes: ["files:read", "files:write"],
				createdAt: now,
				revokedAt: null,
				lastUsedAt: null,
			});
			const asset = async (kind: "yjs_snapshot" | "content_snapshot") =>
				await ctx.db.insert("files_r2_assets", {
					organizationId: db.organizationId,
					workspaceId: db.workspaceId,
					kind,
					r2Bucket: "test",
					size: 1,
					createdBy: seeded.writerId,
					updatedAt: now,
				});
			return await ctx.db.insert("public_api_file_write_stages", {
				force: false,
				requestReadOnly: false,
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: seeded.writerId,
				credentialId,
				path: "/outer/inner/report.md",
				overwrite: "replace",
				contentType: "text/markdown",
				yjsRootKind: "rich_text",
				yjsSnapshotAssetId: await asset("yjs_snapshot"),
				contentSnapshotAssetId: await asset("content_snapshot"),
				expiresAt: now + 60_000,
				updatedAt: now,
			});
		});

		// The writer cannot write /outer, but the recreate starts at /outer/inner, so the replace works. A
		// recreate that fails still throws, so the old file is never lost.
		const published = await t.mutation(internal.public_api.publish_file_write, {
			stageId,
			content: "# Replacement",
			// This is the file that `prepare_file_write` would remember.
			targetAnchor: { kind: "existing", nodeId: targetNodeId },
		});
		expect(published._nay).toBeUndefined();
		await t.run(async (ctx) => {
			const live = (await ctx.db.query("files_nodes").collect()).filter(
				(node) => node.path === "/outer/inner/report.md" && node.archiveOperationId === null,
			);
			expect(live.map((node) => node._id)).toEqual([published._yay!.nodeId]);
		});
	});

	test("the public API write routes refuse a file the caller may read but not write", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const owner = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-sharee-owner" });

		// /shared is restricted, so inside it only a grant counts. That is the one shape where the
		// workspace-level check every write route already makes says yes and the node-level checks
		// are the only thing left to say no.
		const sharedId = await t.run(async (ctx) => {
			const now = Date.now();
			const folderId = await ctx.db.insert("files_nodes", {
				readOnly: false,
				readOnlyDecisionId: null,
				organizationId: owner.organizationId,
				workspaceId: owner.workspaceId,
				parentId: files_ROOT_ID,
				name: "shared",
				sortName: files_sort_text_key("shared"),
				path: "/shared",
				treePath: "/shared/",
				pathDepth: 1,
				kind: "folder",
				lowercaseExtension: null,
				createdBy: owner.userId,
				updatedBy: owner.userId,
				updatedAt: now,
				contentType: null,
				assetId: null,
				pendingContentVersion: 1,
				contentByteSize: null,
				textKind: null,
				collaborationEnabled: null,
				yjsSnapshotId: null,
				yjsLastSequenceId: null,
				statsId: null,
				contentTooLargeByteSize: null,
				contentShapeMismatchAt: null,
				contentYjsStateTooLargeByteSize: null,
				restrictedScopeNodeId: null,
				extendedScopeNodeId: null,
				isRestrictedScopeRoot: false,
				archiveOperationId: null,
			});
			await ctx.db.patch("files_nodes", folderId, { restrictedScopeNodeId: folderId });
			return folderId;
		});

		const notesId = await seed_markdown_file({
			t,
			organizationId: owner.organizationId,
			workspaceId: owner.workspaceId,
			userId: owner.userId,
			path: "/shared/notes.md",
			committedMarkdown: "# Owner only",
		});
		// Every node in the subtree carries the scope, the way `restrict_node` stamps it.
		await t.run(async (ctx) => await ctx.db.patch("files_nodes", notesId, { restrictedScopeNodeId: sharedId }));

		const { boxId, legacyId } = await test_run_with_flush(t, async (ctx) => {
			const now = Date.now();
			const shared = (await ctx.db.get("files_nodes", sharedId))!;
			const { _id, _creationTime, ...folderFields } = shared;
			const boxId = await ctx.db.insert("files_nodes", {
				...folderFields,
				parentId: sharedId,
				name: "box",
				sortName: files_sort_text_key("box"),
				path: "/shared/box",
				treePath: "/shared/box/",
				pathDepth: 2,
				isRestrictedScopeRoot: false,
				parentScopeNodeId: undefined,
			});
			// No Yjs pointers: a stored upload rather than an editable doc, which is what sends /write
			// down the archive-and-recreate path instead of the fill-in-place one. The reader is added
			// on `/shared/box` with edit below, so the ancestor walk lets the write through and the
			// file's own check is the only gate.
			const nodeId = await ctx.db.insert("files_nodes", {
				readOnly: false,
				readOnlyDecisionId: null,
				organizationId: owner.organizationId,
				workspaceId: owner.workspaceId,
				parentId: boxId,
				name: "legacy.md",
				sortName: files_sort_text_key("legacy.md"),
				path: "/shared/box/legacy.md",
				treePath: "/shared/box/legacy.md",
				pathDepth: 3,
				kind: "file",
				lowercaseExtension: "md",
				contentType: "text/markdown;charset=utf-8",
				createdBy: owner.userId,
				updatedBy: owner.userId,
				updatedAt: now,
				assetId: null,
				pendingContentVersion: 1,
				contentByteSize: null,
				textKind: null,
				collaborationEnabled: null,
				yjsSnapshotId: null,
				yjsLastSequenceId: null,
				statsId: null,
				contentTooLargeByteSize: null,
				contentShapeMismatchAt: null,
				contentYjsStateTooLargeByteSize: null,
				restrictedScopeNodeId: null,
				extendedScopeNodeId: null,
				isRestrictedScopeRoot: false,
				archiveOperationId: null,
			});
			await ctx.db.patch("files_nodes", nodeId, { restrictedScopeNodeId: sharedId });
			return { boxId, legacyId: nodeId };
		});

		const seed_member_key = async (args: {
			clerkUserId: string;
			subject: string;
			readGrantNodeIds: Array<Id<"files_nodes">>;
		}) => {
			const member = await t.run(async (ctx) => {
				const now = Date.now();
				const userId = await ctx.db.insert("users", { clerkUserId: args.clerkUserId });
				// The write route's credit gate bills the acting member, so the fixture pays.
				await test_mocks_fill_db_with.plan(ctx, { userId, plan: "Pay As You Go" });
				const organization = await ctx.db.get("organizations", owner.organizationId);
				const defaultWorkspaceId = organization!.defaultWorkspaceId!;

				for (const workspaceId of [defaultWorkspaceId, owner.workspaceId]) {
					await ctx.db.insert("organizations_workspaces_users", {
						organizationId: owner.organizationId,
						workspaceId,
						userId,
						active: true,
						pendingOrganizationRemoval: false,
						updatedAt: now,
						displayName: "",
						sortDisplayName: "",
					});
				}
				// "member" carries workspace-level content.write, so no refusal below can come from the
				// route's own workspace check. The organization role lives on the default workspace, the
				// same way an invite writes it.
				await access_control_db_ensure_role_assignment(ctx, {
					organizationId: owner.organizationId,
					workspaceId: defaultWorkspaceId,
					userId,
					role: "member",
					now,
				});
				for (const nodeId of args.readGrantNodeIds) {
					await ctx.db.insert("access_control_permission_grants", {
						organizationId: owner.organizationId,
						workspaceId: owner.workspaceId,
						resourceKind: "file",
						resourceId: String(nodeId),
						principalKind: "user",
						userId,
						permission: "content.read",
						createdAt: now,
						updatedAt: now,
					});
				}
				await quotas_db_ensure(ctx, {
					quotaName: "active_api_credentials",
					userId,
					organizationId: owner.organizationId,
					workspaceId: owner.workspaceId,
					now,
				});

				const membershipId = await ctx.db
					.query("organizations_workspaces_users")
					.withIndex("by_workspace_user_active", (q) => q.eq("workspaceId", owner.workspaceId).eq("userId", userId))
					.first()
					.then((membership) => membership!._id);

				return { userId, membershipId } as const;
			});

			const created = await t
				.withIdentity({ issuer: "https://clerk.test", subject: args.subject, external_id: member.userId })
				.mutation(api.public_api.api_credential_create, {
					serviceAccountId: null,
					membershipId: member.membershipId,
					name: args.subject,
					scopes: ["files:read", "files:write"],
				});
			expect(created._nay).toBeUndefined();
			return { credential: created._yay!.credential, userId: member.userId };
		};

		const { credential: readerKey, userId: readerUserId } = await seed_member_key({
			clerkUserId: "clerk-public-api-sharee-reader",
			subject: "public-api-sharee-reader",
			readGrantNodeIds: [sharedId],
		});
		// The scope job has not reached `legacy.md` yet. It keeps the area's view only, so the reader
		// may read it but not write it.
		await test_add_people_before_scope_job(t, {
			folderId: boxId,
			principal: { principalKind: "user", userId: readerUserId },
			level: "write",
			reachedIds: [],
		});

		// Control: outside the restricted folder this same key creates files. Without it every 403
		// below could just as well be a broken key, a missing scope or a missing membership.
		const ownFile = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(readerKey),
			body: JSON.stringify({ paths: ["/reader-notes.md"] }),
		});
		expect(ownFile.status).toBe(200);

		// The other half of the control: the reader really can see the restricted file, so the
		// refusals below are about writing it and not about finding it.
		const read = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(readerKey),
			body: JSON.stringify({ path: "/shared/notes.md" }),
		});
		expect(read.status).toBe(200);

		// The touch route's already-exists shortcut answers without staging anything, so it has to
		// ask the node itself. Answering 200 here while /write answers 403 is the contradiction.
		const touched = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(readerKey),
			body: JSON.stringify({ paths: ["/shared/notes.md"] }),
		});
		expect(touched.status).toBe(403);

		// publish_file_fill re-asks at commit time: an editable file is written in place.
		const filled = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(readerKey),
			body: JSON.stringify({ path: "/shared/notes.md", content: "# Mine now\n", overwrite: "replace" }),
		});
		expect(filled.status).toBe(403);

		// The unchanged skip must not answer where the publish would refuse: identical content
		// with the flag still gets the same 403, so the unchanged marker cannot confirm a
		// restricted file's exact content to a caller who may read but not write it.
		const skipped = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(readerKey),
			body: JSON.stringify({ path: "/shared/notes.md", content: "# Owner only", skipIfUnchanged: true }),
		});
		expect(skipped.status).toBe(403);
		expect(await skipped.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });

		// publish_file_write asks before archiving what is already there.
		const replaced = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(readerKey),
			body: JSON.stringify({ path: "/shared/box/legacy.md", content: "# Mine now\n", overwrite: "replace" }),
		});
		expect(replaced.status).toBe(403);

		// Somebody with no grant cannot even see the file, so the route stages a create and
		// publish_file_touch is the one that finds the node and refuses.
		const { credential: outsiderKey } = await seed_member_key({
			clerkUserId: "clerk-public-api-sharee-outsider",
			subject: "public-api-sharee-outsider",
			readGrantNodeIds: [],
		});
		const collided = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(outsiderKey),
			body: JSON.stringify({ paths: ["/shared/notes.md"] }),
		});
		expect(collided.status).toBe(403);

		// A refusal must not be a write: both files are untouched and no stage is left behind.
		await t.run(async (ctx) => {
			expect(await ctx.db.get("files_nodes", notesId).then((node) => node?.archiveOperationId)).toBeNull();
			expect(await ctx.db.get("files_nodes", legacyId).then((node) => node?.archiveOperationId)).toBeNull();
			expect(await ctx.db.query("public_api_file_write_stages").collect()).toEqual([]);
		});
	});

	test("touches empty Markdown files and fills them in place", async () => {
		vi.useFakeTimers();
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-touch" });

		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-touch",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Files toucher",
			scopes: ["files:read", "files:write"],
		});
		expect(created._nay).toBeUndefined();
		const credential = created._yay!.credential;

		for (const body of [
			{ paths: [] },
			{ paths: ["meetings/video.mp4.transcript.md"] },
			{ paths: ["/meetings/Video Transcript.txt"] },
			{ paths: ["/meetings/video.mp4.transcript.md", "/meetings/video.mp4.transcript.md"] },
		]) {
			const response = await t.fetch("/api/v1/files/touch", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify(body),
			});
			expect(response.status).toBe(400);
		}

		const touched = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ paths: ["/meetings/video.mp4.transcript.md", "/meetings/video.mp4.summary.md"] }),
		});
		expect(touched.status).toBe(200);
		const touchedBody = (await touched.json()) as {
			files: Array<{ path: string; nodeId: string; created: boolean }>;
		};
		expect(touchedBody.files).toEqual([
			{ path: "/meetings/video.mp4.transcript.md", nodeId: expect.any(String), created: true },
			{ path: "/meetings/video.mp4.summary.md", nodeId: expect.any(String), created: true },
		]);

		// Touched files read back as empty editable Markdown files.
		const readEmpty = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/meetings/video.mp4.transcript.md" }),
		});
		expect(readEmpty.status).toBe(200);
		expect(await readEmpty.text()).toBe("");

		// Producer shape pair for the empty-document case: the node has a shape and the document
		// has no root at all (an empty root is never encoded), and that pair is legal.
		const touchedNodeId = touchedBody.files[0]!.nodeId as Id<"files_nodes">;
		const touchedYjsSnapshotBytes = await t.run(async (ctx) => {
			const fileNode = await ctx.db.get("files_nodes", touchedNodeId);
			expect(fileNode?.textKind).toBe("rich_text");
			if (!fileNode?.yjsSnapshotId) {
				throw new Error("Expected the touched node to hold a Yjs snapshot pointer");
			}
			const yjsSnapshotDoc = await ctx.db.get("files_yjs_snapshots", fileNode.yjsSnapshotId);
			const yjsSnapshotAsset = yjsSnapshotDoc ? await ctx.db.get("files_r2_assets", yjsSnapshotDoc.assetId) : null;
			return yjsSnapshotAsset?.r2Key ? r2Objects.get(yjsSnapshotAsset.r2Key) : undefined;
		});
		if (!(touchedYjsSnapshotBytes instanceof ArrayBuffer)) {
			throw new Error("Expected the touched Yjs snapshot bytes to be captured as an ArrayBuffer");
		}
		const touchedSnapshotYjsDoc = files_yjs_doc_create_from_array_buffer_update(touchedYjsSnapshotBytes);
		expect([...touchedSnapshotYjsDoc.share.keys()]).toEqual([]);

		// A repeated touch is an idempotent no-op returning the same nodes.
		const repeated = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ paths: ["/meetings/video.mp4.transcript.md", "/meetings/video.mp4.summary.md"] }),
		});
		expect(repeated.status).toBe(200);
		const repeatedBody = (await repeated.json()) as {
			files: Array<{ path: string; nodeId: string; created: boolean }>;
		};
		expect(repeatedBody.files).toEqual([
			{ path: "/meetings/video.mp4.transcript.md", nodeId: touchedBody.files[0]!.nodeId, created: false },
			{ path: "/meetings/video.mp4.summary.md", nodeId: touchedBody.files[1]!.nodeId, created: false },
		]);

		// Writing to a touched path fills the placeholder node instead of replacing it.
		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/meetings/video.mp4.transcript.md", content: "# Transcript\n\nHello there\n" }),
		});
		expect(written.status).toBe(200);
		expect(((await written.json()) as { nodeId: string }).nodeId).toBe(touchedBody.files[0]!.nodeId);

		await finish_saved_file_content(t, touchedNodeId);
		const readFilled = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/meetings/video.mp4.transcript.md" }),
		});
		expect(readFilled.status).toBe(200);
		expect(await readFilled.text()).toContain("Hello there");

		// The fill appended a non-user Yjs update that open editor sessions apply as a remote change.
		const transcriptNodeId = touchedBody.files[0]!.nodeId as Id<"files_nodes">;
		const yjsUpdates = await t.run(
			async (ctx) =>
				await ctx.db
					.query("files_yjs_updates")
					.withIndex("by_organization_workspace_fileNode_sequence", (q) =>
						q
							.eq("organizationId", db.organizationId)
							.eq("workspaceId", db.workspaceId)
							.eq("fileNodeId", transcriptNodeId),
					)
					.collect(),
		);
		expect(yjsUpdates).toEqual([expect.objectContaining({ origin: { type: "USER_AI_EDIT" } })]);

		// The fill points the node at a new content snapshot, so the node byte size must follow it.
		const filledSize = await t.run(async (ctx) => {
			const fileNode = await ctx.db.get("files_nodes", transcriptNodeId);
			const asset = fileNode?.assetId ? await ctx.db.get("files_r2_assets", fileNode.assetId) : null;
			return { contentByteSize: fileNode?.contentByteSize, assetSize: asset?.size };
		});
		expect(filledSize.assetSize).toBeGreaterThan(0);
		expect(filledSize.contentByteSize).toBe(filledSize.assetSize);

		// A path blocked by an existing file at an intermediate segment conflicts.
		const blocked = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ paths: ["/meetings/video.mp4.transcript.md/inner.md"] }),
		});
		expect(blocked.status).toBe(409);

		// Every touch consumed or skipped its stage; nothing is left for the cleanup cron.
		const stages = await t.run(async (ctx) => await ctx.db.query("public_api_file_write_stages").collect());
		expect(stages).toEqual([]);
	});

	test("suppresses a signed url when its user API key is revoked during signing", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-signing-revoke" });
		const nodeId = await seed_markdown_file({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			path: "/revoked.md",
			committedMarkdown: "# Revoke during signing\n",
		});
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-signing-revoke",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Signing revoke",
			scopes: ["files:download"],
		});
		if (created._nay) throw new Error(created._nay.message);
		const signing = defer_download_url();

		const responsePromise = t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: auth_headers(created._yay.credential),
			body: JSON.stringify({ fileNodeIds: [nodeId] }),
		});
		await signing.started;
		await t.run((ctx) => ctx.db.patch("api_credentials", created._yay.credentialId, { revokedAt: Date.now() }));
		signing.release();

		const response = await responsePromise;
		expect(response.status).toBe(401);
		expect(await response.json()).toEqual({ message: "Unauthenticated", errorCode: "unauthenticated" });
	});

	test("keeps public file routes scoped to tenant files and excludes reserved GLOBAL/GITHUB mounts", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-mount-isolation" });
		const mountSentinel = "reserved mount sentinel Zorptelemetry\n";

		await seed_markdown_file({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			path: "/tenant-visible.md",
			committedMarkdown: "tenant visible content\n",
		});
		const mounted = await t.action(internal.files_nodes_content.create_file_node_internal, {
			workspaceId: organizations_GLOBAL_GITHUB_WORKSPACE_ID,
			path: "/t3-chat/README.md",
			rawText: mountSentinel,
		});
		if (mounted._nay) {
			throw new Error(`Expected reserved mount fixture to materialize: ${mounted._nay.message}`);
		}

		const reservedRead = await t.query(internal.files_nodes.read_file_content_from_chunks, {
			subject: { kind: "user" as const, userId: db.userId, plugin: null },
			organizationId: organizations_GLOBAL_ORGANIZATION_ID,
			workspaceId: organizations_GLOBAL_GITHUB_WORKSPACE_ID,
			userId: db.userId,
			path: "/t3-chat/README.md",
			mode: { kind: "full", maxBytes: 1_000_000 },
		});
		expect(reservedRead?.content).toBe(mountSentinel);

		const token = "8".repeat(64);
		await seed_public_api_grant({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			token,
		});

		const listRoot = await t.fetch("/api/v1/files/list", {
			method: "POST",
			headers: auth_headers(token),
			body: JSON.stringify({ path: "/", recursive: true }),
		});
		expect(listRoot.status).toBe(200);
		const listRootBody = (await listRoot.json()) as { items: Array<{ path: string }> };
		expect(listRootBody.items.map((item) => item.path)).toEqual(["/tenant-visible.md"]);

		for (const path of ["/t3-chat", "/.mounts/t3-chat"]) {
			const listMount = await t.fetch("/api/v1/files/list", {
				method: "POST",
				headers: auth_headers(token),
				body: JSON.stringify({ path, recursive: true }),
			});
			expect(listMount.status).toBe(404);
			expect(await listMount.json()).toEqual({ message: `Folder not found: ${path}`, errorCode: "not_found" });
		}

		for (const path of ["/t3-chat/README.md", "/.mounts/t3-chat/README.md"]) {
			const readMount = await t.fetch("/api/v1/files/read", {
				method: "POST",
				headers: auth_headers(token),
				body: JSON.stringify({ path }),
			});
			expect(readMount.status).toBe(404);
		}

		const saved = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(token),
			body: JSON.stringify({ path: "/tenant-visible.md" }),
		});
		expect(saved.status).toBe(200);
		const content = await saved.text();
		expect(content).toContain("tenant visible");
		expect(content).not.toContain("Zorptelemetry");
	});

	test("rotates an API credential and refuses to rotate revoked credentials", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-rotate" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-rotate",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Rotating key",
			scopes: ["files:list", "ai_chat:read"],
		});
		expect(created._nay).toBeUndefined();

		const rotated = await asUser.mutation(api.public_api.api_credential_rotate, {
			membershipId: db.membershipId,
			credentialId: created._yay!.credentialId,
		});
		expect(rotated._nay).toBeUndefined();
		expect(rotated._yay!.credentialId).not.toBe(created._yay!.credentialId);
		expect(rotated._yay!.credential).not.toBe(created._yay!.credential);
		const storedCredentials = await t.run(async (ctx) =>
			Promise.all([
				ctx.db.get("api_credentials", created._yay!.credentialId),
				ctx.db.get("api_credentials", rotated._yay!.credentialId),
			]),
		);
		expect(storedCredentials.map((credential) => credential?.serviceAccountId)).toEqual([null, null]);
		expect(storedCredentials.map((credential) => credential?.scopes)).toEqual([
			["files:list", "ai_chat:read"],
			["files:list", "ai_chat:read"],
		]);
		const quotaAfterRotate = await asUser.query(api.quotas.get, {
			quotaName: "active_api_credentials",
			membershipId: db.membershipId,
		});
		expect(quotaAfterRotate?.usedCount).toBe(1);

		const oldKeyResponse = await t.fetch("/api/v1/files/list", {
			method: "POST",
			headers: auth_headers(created._yay!.credential),
			body: JSON.stringify({ path: "/" }),
		});
		expect(oldKeyResponse.status).toBe(401);

		const newKeyResponse = await t.fetch("/api/v1/files/list", {
			method: "POST",
			headers: auth_headers(rotated._yay!.credential),
			body: JSON.stringify({ path: "/" }),
		});
		expect(newKeyResponse.status).toBe(200);

		const rotateRevoked = await asUser.mutation(api.public_api.api_credential_rotate, {
			membershipId: db.membershipId,
			credentialId: created._yay!.credentialId,
		});
		expect(rotateRevoked._nay?.message).toBe("Not found");
	});

	test("lets an active workspace member manage their own API credentials", async () => {
		const t = test_convex();
		const owner = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-permission-owner" });
		const member = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", {
				clerkUserId: "clerk-public-api-permission-member",
			});
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: owner.organizationId,
				workspaceId: owner.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await quotas_db_ensure(ctx, {
				quotaName: "active_api_credentials",
				userId,
				organizationId: owner.organizationId,
				workspaceId: owner.workspaceId,
				now: Date.now(),
			});
			return { userId, membershipId };
		});
		const asMember = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-permission-member",
			external_id: member.userId,
		});

		const created = await asMember.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: member.membershipId,
			name: "  Member key  ",
			scopes: ["ai_chat:read"],
		});
		expect(created._nay).toBeUndefined();
		expect(created._yay?.credential).toMatch(/^pk_[0-9a-f]{32}\.[0-9a-f]{64}$/u);

		const listed = await asMember.query(api.public_api.api_credentials_list, {
			membershipId: member.membershipId,
		});
		expect(listed._yay).toEqual([expect.objectContaining({ name: "Member key", scopes: ["ai_chat:read"] })]);
		const verified = await t.fetch("/api/v1/auth/verify", {
			method: "POST",
			headers: auth_headers(created._yay!.credential),
		});
		expect(verified.status).toBe(200);
		expect(await verified.json()).toMatchObject({ scopes: ["ai_chat:read"] });

		const revoked = await asMember.mutation(api.public_api.api_credential_revoke, {
			membershipId: member.membershipId,
			credentialId: created._yay!.credentialId,
		});
		expect(revoked._nay).toBeUndefined();
	});

	test("keeps personal API credentials private from other active members", async () => {
		const t = test_convex();
		const owner = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-private-owner" });
		const member = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", {
				clerkUserId: "clerk-public-api-private-member",
			});
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: owner.organizationId,
				workspaceId: owner.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await quotas_db_ensure(ctx, {
				quotaName: "active_api_credentials",
				userId,
				organizationId: owner.organizationId,
				workspaceId: owner.workspaceId,
				now: Date.now(),
			});
			return { userId, membershipId };
		});
		const asMember = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-private-member",
			external_id: member.userId,
		});
		const asOwner = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-private-owner",
			external_id: owner.userId,
		});

		const created = await asMember.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: member.membershipId,
			name: "Member key",
			scopes: ["files:list"],
		});
		expect(created._nay).toBeUndefined();

		const listed = await asOwner.query(api.public_api.api_credentials_list, {
			membershipId: owner.membershipId,
		});
		expect(listed._yay).toEqual([]);

		const rotated = await asOwner.mutation(api.public_api.api_credential_rotate, {
			membershipId: owner.membershipId,
			credentialId: created._yay!.credentialId,
		});
		expect(rotated._nay?.message).toBe("Not found");

		const revoked = await asOwner.mutation(api.public_api.api_credential_revoke, {
			membershipId: owner.membershipId,
			credentialId: created._yay!.credentialId,
		});
		expect(revoked._nay?.message).toBe("Not found");

		const memberList = await asMember.query(api.public_api.api_credentials_list, {
			membershipId: member.membershipId,
		});
		expect(memberList._yay).toEqual([expect.objectContaining({ credentialId: created._yay!.credentialId })]);
	});

	test("validates API credential name boundaries", async () => {
		const blankTest = test_convex();
		const blankDb = await seed_signed_in_membership({
			t: blankTest,
			clerkUserId: "clerk-public-api-name-blank",
		});
		const asBlankUser = blankTest.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-name-blank",
			external_id: blankDb.userId,
		});
		const blank = await asBlankUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: blankDb.membershipId,
			name: "   ",
			scopes: ["files:list"],
		});
		expect(blank._nay?.message).toBe("API key name is required");

		const lengthTest = test_convex();
		const lengthDb = await seed_signed_in_membership({
			t: lengthTest,
			clerkUserId: "clerk-public-api-name-length",
		});
		const asLengthUser = lengthTest.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-name-length",
			external_id: lengthDb.userId,
		});
		const maximumLength = await asLengthUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: lengthDb.membershipId,
			name: "a".repeat(80),
			scopes: ["files:list"],
		});
		expect(maximumLength._nay).toBeUndefined();

		const tooLong = await asLengthUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: lengthDb.membershipId,
			name: "a".repeat(81),
			scopes: ["files:list"],
		});
		expect(tooLong._nay?.message).toBe("API key name must be 80 characters or fewer");
	});

	test("uses the active API credential quota counter when creating keys", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-active-cap" });
		await t.run(async (ctx) => {
			for (let index = 0; index < 19; index += 1) {
				const keyId = `pk_${index.toString(16).padStart(32, "0")}`;
				await ctx.db.insert("api_credentials", {
					serviceAccountId: null,
					organizationId: db.organizationId,
					workspaceId: db.workspaceId,
					userId: db.userId,
					name: `Active ${index}`,
					keyId,
					obfuscatedValue: `${keyId}.****0000`,
					secretHash: `hash-${index}`,
					scopes: ["files:list"],
					createdAt: index,
					revokedAt: null,
					lastUsedAt: null,
				});
			}

			const quota = await quotas_db_get(ctx, {
				quotaName: "active_api_credentials",
				userId: db.userId,
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
			});
			await ctx.db.patch("quotas", quota._id, {
				usedCount: 19,
				updatedAt: Date.now(),
			});
		});
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-active-cap",
			external_id: db.userId,
		});

		const twentieth = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Active 20",
			scopes: ["files:list"],
		});
		expect(twentieth._nay).toBeUndefined();

		const overLimit = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Active 21",
			scopes: ["files:list"],
		});
		expect(overLimit._nay?.message).toBe("You can have up to 20 active API keys in this workspace");

		const credentials = await asUser.query(api.public_api.api_credentials_list, {
			membershipId: db.membershipId,
		});
		expect(credentials._nay).toBeUndefined();
		expect(credentials._yay?.filter((credential) => credential.revokedAt === null)).toHaveLength(20);
		expect(credentials._yay?.some((credential) => credential.name === "Active 21")).toBe(false);

		const quota = await asUser.query(api.quotas.get, {
			quotaName: "active_api_credentials",
			membershipId: db.membershipId,
		});
		expect(quota).toMatchObject({
			quotaName: "active_api_credentials",
			usedCount: 20,
			maxCount: 20,
		});
	});

	test("enforces scopes and accepts public API grants on public routes", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-scope" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-scope",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "List only",
			scopes: ["files:list"],
		});
		expect(created._nay).toBeUndefined();

		// Keep wrong-scope calls from refilling the principal budget on a slow machine.
		vi.spyOn(Date, "now").mockReturnValue(Date.now());
		const readResponse = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(created._yay!.credential),
			body: JSON.stringify({ path: "/anything.md" }),
		});
		expect(readResponse.status).toBe(403);
		let lastWrongScopeStatus = readResponse.status;
		for (let index = 0; index < 20; index += 1) {
			const response = await t.fetch("/api/v1/files/read", {
				method: "POST",
				headers: auth_headers(created._yay!.credential),
				body: JSON.stringify({ path: "/anything.md" }),
			});
			lastWrongScopeStatus = response.status;
		}
		expect(lastWrongScopeStatus).toBe(429);

		const publicApiGrantToken = "3".repeat(64);
		await seed_public_api_grant({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			token: publicApiGrantToken,
		});

		const publicListWithGrantToken = await t.fetch("/api/v1/files/list", {
			method: "POST",
			headers: auth_headers(publicApiGrantToken),
			body: JSON.stringify({ path: "/" }),
		});
		expect(publicListWithGrantToken.status).toBe(200);
	});

	test("refuses writes and download URLs without the matching scope or principal kind", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-write-scope" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-write-scope",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Read only",
			scopes: ["files:list", "files:read"],
		});
		expect(created._nay).toBeUndefined();

		const grantToken = "9".repeat(64);
		await seed_public_api_grant({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			token: grantToken,
		});

		// Read-only credentials miss the scope; grants are the wrong principal kind entirely.
		for (const token of [created._yay!.credential, grantToken]) {
			const writeResponse = await t.fetch("/api/v1/files/write", {
				method: "POST",
				headers: auth_headers(token),
				body: JSON.stringify({ path: "/blocked.md", content: "# Blocked" }),
			});
			expect(writeResponse.status).toBe(403);

			const downloadResponse = await t.fetch("/api/v1/files/download-urls", {
				method: "POST",
				headers: auth_headers(token),
				body: JSON.stringify({ fileNodeIds: ["some-node"] }),
			});
			expect(downloadResponse.status).toBe(403);
		}
	});

	test("files/query refuses an old folder cursor scoped to kind", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-old-folder-cursor" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const key = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Folder cursor",
			scopes: ["files:read", "files:list"],
		});
		if (key._nay) throw new Error(key._nay.message);
		const principal = await t.query(internal.public_api.resolve_principal, { presented: key._yay.credential });
		if (principal._nay) throw new Error(principal._nay.message);
		const membership = await t.mutation(internal.public_api.pin_file_list_membership, {
			membershipId: db.membershipId,
		});
		const body = { mode: "folder", field: "metadata.status" };
		const page = async (kind?: "file") => {
			const request = JSON.stringify([
				principal._yay.principalKey,
				db.userId,
				principal._yay.subject,
				"/",
				body.field,
				{ mode: "folder", match: null, order: "asc", kind },
			]);
			const cursor = await crypto_seal_cursor({
				purpose: "files_query",
				scope: JSON.stringify([request, membership, null]),
				payload: { lastKey: ["open", "a.md", "a.md", "previous"] },
			});
			return await t.fetch("/api/v1/files/query", {
				method: "POST",
				headers: auth_headers(key._yay.credential),
				body: JSON.stringify({ ...body, cursor }),
			});
		};
		// The same signed cursor without kind must work, or an unrelated scope mismatch could pass this test.
		expect((await page()).status).toBe(200);
		const old = await page("file");
		expect(old.status).toBe(400);
		expect(await old.json()).toMatchObject({ errorCode: "invalid_cursor" });
	});

	test("files/query returns all twelve previews on a full page of large fields and continues at file 51", async () => {
		vi.useFakeTimers();
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-large-field-page" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const key = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Large fields",
			scopes: ["files:read", "files:list"],
		});
		if (key._nay) throw new Error(key._nay.message);
		const ids: Id<"files_nodes">[] = [];
		const fields = Array.from({ length: 12 }, (_, i) => `metadata.key${i}`);
		const previews = [];
		for (let index = 0; index < 51; index++) {
			const entries = fields.map((field, i) => ({
				key: field.slice("metadata.".length),
				value: String(index).padStart(2, "0") + String(i).padStart(2, "0") + "🍏".repeat(i === 0 ? 8191 : 2047),
			}));
			expect(files_get_utf8_byte_size(entries[0]!.value)).toBe(files_metadata_MAX_STRING_VALUE_BYTES);
			expect(files_metadata_validate_entries(entries)._nay).toBeUndefined();
			previews.push(
				Object.fromEntries(
					entries.map(({ value }, i) => [
						fields[i]!,
						{ value: Array.from(value).slice(0, 256).join(""), isPreview: true },
					]),
				),
			);
			const id = await test_run_with_flush(t, async (ctx) => {
				const created = await files_nodes_db_create_node_recursively_at_path(ctx, {
					organizationId: db.organizationId,
					workspaceId: db.workspaceId,
					userId: db.userId,
					parentId: "root",
					path: `file-${50 - index}.md`,
					kind: "file",
					contentType: "text/markdown",
					now: Date.now(),
				});
				if (created._nay) throw new Error(created._nay.message);
				await files_metadata_db_write_entries(ctx, {
					fileNode: (await ctx.db.get("files_nodes", created._yay))!,
					entries,
				});
				return created._yay;
			});
			await test_finish_file_index(t, id);
			ids.push(id);
		}
		const read = async (cursor: string | null) => {
			const response = await t.fetch("/api/v1/files/query", {
				method: "POST",
				headers: auth_headers(key._yay.credential),
				body: JSON.stringify({ mode: "folder", field: fields[0], fields, limit: 50, cursor }),
			});
			expect(response.status).toBe(200);
			return (await response.json()) as api_schemas_Main["/api/v1/files/query"]["POST"]["response"][200]["body"];
		};
		const first = await read(null);
		expect(first.items.map((item) => item.nodeId)).toEqual(ids.slice(0, 50));
		expect(new Set(first.items.map((item) => item.nodeId)).size).toBe(50);
		expect(first.cursor).not.toBeNull();
		const next = await read(first.cursor);
		expect(next.items.map((item) => item.nodeId)).toEqual([ids[50]]);
		expect(next.isDone).toBe(true);
		for (const [i, item] of [...first.items, ...next.items].entries()) expect(item.fields).toEqual(previews[i]);
	}, 120_000);

	test("files/query needs both the files:read and the files:list scope", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-query-scopes" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });

		// The shared scope check covers `files:read`. The route itself must refuse a key without `files:list`.
		for (const [scopes, status] of [
			[["files:read"], 403],
			[["files:read", "files:list"], 200],
		] as const) {
			const key = await asUser.mutation(api.public_api.api_credential_create, {
				serviceAccountId: null,
				membershipId: db.membershipId,
				name: `Query ${scopes.join(" ")}`,
				scopes: [...scopes],
			});
			if (key._nay) throw new Error(key._nay.message);
			const response = await t.fetch("/api/v1/files/query", {
				method: "POST",
				headers: auth_headers(key._yay.credential),
				body: JSON.stringify({ mode: "folder", field: "metadata.status" }),
			});
			expect(response.status, scopes.join(" ")).toBe(status);
			if (status === 403) {
				expect(await response.json()).toEqual({
					message: "Permission denied: this caller needs the files:list scope.",
					errorCode: "permission_denied",
				});
			}
		}
	});

	test("files/query explains how to narrow a folder search with a long index key", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-query-long-bound" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const key = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Query",
			scopes: ["files:read", "files:list"],
		});
		if (key._nay) throw new Error(key._nay.message);
		const folder = await test_run_with_flush(t, (ctx) =>
			files_nodes_db_create_node_recursively_at_path(ctx, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: db.userId,
				parentId: "root",
				path: "notes",
				kind: "folder",
				now: Date.now(),
			}),
		);
		expect(folder._nay).toBeUndefined();
		const response = await t.fetch("/api/v1/files/query", {
			method: "POST",
			headers: auth_headers(key._yay.credential),
			body: JSON.stringify({
				mode: "search",
				field: "metadata.status",
				match: { eq: "界".repeat(900) },
				path: "/notes",
			}),
		});
		const body = await response.json();
		expect(response.status, JSON.stringify(body)).toBe(400);
		expect(body).toMatchObject({ errorCode: "invalid_input", message: expect.stringContaining("/notes") });
		expect(body.message).toContain("shorter value");
		const searchBox = await asUser.action(api.files_nodes.search_saved_metadata, {
			membershipId: db.membershipId,
			plan: { op: "eq", fieldPath: "metadata.status", value: "界".repeat(900) },
			folderPath: "/notes",
			numItems: 1,
			cursor: null,
		});
		expect(searchBox._nay?.message).toBe(body.message);
		expect(body.message).not.toContain("grep");
	});

	test("files/query search pages use the person's own search bucket, and folder pages do not", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-query-search-bucket" });
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const key = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Query",
			scopes: ["files:read", "files:list"],
		});
		if (key._nay) throw new Error(key._nay.message);

		// Freeze the limiter clock, so the drained bucket does not refill on a slow machine.
		vi.spyOn(Date, "now").mockReturnValue(Date.now());
		const drained = await t.run(async (ctx) =>
			rate_limiter_limit_by_key(ctx, { name: "files_query_search", key: db.userId, count: 20 }),
		);
		expect(drained).toBeNull();

		const query = async (body: Record<string, unknown>) => {
			const response = await t.fetch("/api/v1/files/query", {
				method: "POST",
				headers: auth_headers(key._yay.credential),
				body: JSON.stringify({ field: "metadata.status", ...body }),
			});
			return { status: response.status, body: (await response.json()) as Record<string, unknown> };
		};
		const search = await query({ mode: "search", match: { exists: true } });
		expect(search.status).toBe(429);
		expect(search.body).toMatchObject({ errorCode: "rate_limited", retryAfterMs: expect.any(Number) });
		const folder = await query({ mode: "folder" });
		expect(folder.status, JSON.stringify(folder.body)).toBe(200);
	});

	test("a key of a member without workspace read opens no open file", async () => {
		const t = test_convex();
		const owner = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-owner" });
		const keyId = `pk_${"4".repeat(32)}`;
		const secret = "5".repeat(64);
		const credential = `${keyId}.${secret}`;
		await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", {
				clerkUserId: "clerk-public-api-no-read",
			});
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: owner.organizationId,
				workspaceId: owner.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await ctx.db.insert("api_credentials", {
				serviceAccountId: null,
				organizationId: owner.organizationId,
				workspaceId: owner.workspaceId,
				userId,
				name: "No read permission",
				keyId,
				obfuscatedValue: `${keyId}.****${secret.slice(-4)}`,
				secretHash: await crypto_sha256_hex(secret),
				scopes: ["files:list", "files:read", "files:download"],
				createdAt: Date.now(),
				revokedAt: null,
				lastUsedAt: null,
			});
		});

		for (const request of [
			{ path: "/api/v1/files/list", body: { path: "/" } },
			{ path: "/api/v1/files/read", body: { path: "/notes.md" } },
			{ path: "/api/v1/files/query", body: { mode: "folder", field: "metadata.status" } },
			{ path: "/api/v1/files/query", body: { mode: "search", field: "metadata.status", match: { prefix: "o" } } },
		] as const) {
			const response = await t.fetch(request.path, {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify(request.body),
			});
			// The scopes pass. The root is locked for this member, so each path answers 403.
			expect(response.status, request.path).toBe(403);
		}
		const download = await t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ fileNodeIds: ["missing-node"] }),
		});
		expect(await download.json()).toMatchObject({ items: [], errors: [{ fileNodeId: "missing-node" }] });
	});

	/**
	 * An owner and a guest with a `files/query` key. The guest is a member without workspace read, who
	 * opens only what they were added to. `/notes` holds a.md, b.md and c.md, each with `status: open`.
	 * The guest was added to `/notes` after b.md was written, and the scope job has not reached b.md.
	 * So b.md stays locked for the guest for now, and a.md and c.md are readable.
	 */
	async function seed_query_guest(t: ReturnType<typeof test_convex>) {
		const owner = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-query-owner" });
		const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: owner.userId });
		const keyId = `pk_${"6".repeat(32)}`;
		const secret = "7".repeat(64);
		const credential = `${keyId}.${secret}`;
		// A guest: a member without workspace read, who opens only what they were added to.
		const guestUserId = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-public-query-guest" });
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: owner.organizationId,
				workspaceId: owner.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await ctx.db.insert("api_credentials", {
				serviceAccountId: null,
				organizationId: owner.organizationId,
				workspaceId: owner.workspaceId,
				userId,
				name: "Guest query",
				keyId,
				obfuscatedValue: `${keyId}.****${secret.slice(-4)}`,
				secretHash: await crypto_sha256_hex(secret),
				scopes: ["files:list", "files:read"],
				createdAt: Date.now(),
				revokedAt: null,
				lastUsedAt: null,
			});
			return userId;
		});
		const write = async (path: string) => {
			const nodeId = await test_run_with_flush(t, async (ctx) => {
				const created = await files_nodes_db_create_node_recursively_at_path(ctx, {
					organizationId: owner.organizationId,
					workspaceId: owner.workspaceId,
					userId: owner.userId,
					parentId: "root",
					path,
					kind: "file",
					contentType: "text/markdown",
					now: Date.now(),
				});
				if (created._nay) throw new Error(created._nay.message);
				await files_metadata_db_write_entries(ctx, {
					fileNode: (await ctx.db.get("files_nodes", created._yay))!,
					entries: [{ key: "status", value: "open" }],
				});
				return created._yay;
			});
			await test_finish_file_index(t, nodeId);
			return nodeId;
		};
		const bId = await write("notes/b.md");
		// The guest was added to `/notes`, like the "Add people" tests in `files_nodes.tree_locked_rows.test.ts`.
		// The scope job has not reached `b.md`, which was already inside, so it stays locked for them for now.
		await t.run(async (ctx) => {
			const notes = (await ctx.db.query("files_nodes").collect()).find((node) => node.path === "/notes")!;
			await ctx.db.patch("files_nodes", notes._id, { extendedScopeNodeId: notes._id, parentExtendedScopeNodeId: null });
			await ctx.db.insert("access_control_permission_grants", {
				organizationId: owner.organizationId,
				workspaceId: owner.workspaceId,
				resourceKind: "file",
				resourceId: String(notes._id),
				principalKind: "user",
				userId: guestUserId,
				permission: "content.read",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			});
		});
		await write("notes/a.md");
		const cId = await write("notes/c.md");
		return { owner, asOwner, credential, guestUserId, bId, cId };
	}

	test("files/query never shows a file the caller cannot open, and such a file never changes the page", async () => {
		// Scheduled index steps must not run on their own. The test runs them.
		vi.useFakeTimers();
		const t = test_convex();
		const { owner, asOwner, credential, guestUserId, bId, cId } = await seed_query_guest(t);
		const body = { mode: "folder", path: "/notes", field: "metadata.status", match: { eq: "open" } };

		const pages: string[][] = [];
		let cursor: string | null = null;
		do {
			const response = await t.fetch("/api/v1/files/query", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify({ ...body, limit: 1, cursor }),
			});
			const page = (await response.json()) as { items: Array<{ path: string }>; cursor: string | null };
			expect(response.status, JSON.stringify(page)).toBe(200);
			pages.push(page.items.map((item) => item.path));
			cursor = page.cursor;
			expect(pages.length).toBeLessThan(10);
		} while (cursor !== null);
		// Only the last request may be an empty page.
		expect(pages.at(-1)!.length === 0 ? pages.slice(0, -1) : pages).toEqual([["/notes/a.md"], ["/notes/c.md"]]);

		// Read one page. After the first index read, run `nodeId`'s new index until it has tagged its docs.
		// The guest cannot open that file, so its save must not add a round or change the rows.
		const page_with_locked_save = async (nodeId: Id<"files_nodes">, afterHold?: () => Promise<void>) => {
			await test_run_with_flush(t, async (ctx) =>
				files_metadata_db_write_entries(ctx, {
					fileNode: (await ctx.db.get("files_nodes", nodeId))!,
					// The extra entries make the run take the paged index steps, so it can stop at `publish`.
					entries: [{ key: "status", value: "open" }, { key: "color", value: "blue" }, ...test_paged_index_entries()],
				}),
			);
			let reads = 0;
			const page = await t.action(async (ctx) => {
				const response = await public_api_files_query_http({
					ctx: {
						...ctx,
						runQuery: async (...args) => {
							const listed = getFunctionName(args[0]) === "files_tree:list_children_by_field";
							if (listed) reads++;
							const result = await ctx.runQuery(...args);
							if (listed && reads === 1) {
								const hold = new Error("hold");
								await test_finish_file_index(t, nodeId, async (phase) => {
									if (phase === "publish") throw hold;
								}).catch((error: unknown) => {
									if (error !== hold) throw error;
								});
								await afterHold?.();
							}
							return result;
						},
					},
					request: new Request("https://api.test/api/v1/files/query", {
						method: "POST",
						headers: auth_headers(credential),
						body: JSON.stringify(body),
					}),
					path: "/api/v1/files/query",
				});
				return {
					status: response.status,
					paths: "items" in response.body ? (response.body.items ?? []).map((item) => item.path) : [],
				};
			});
			const tagged = await t.run(async (ctx) =>
				(await ctx.db.query("files_metadata_docs").collect()).some(
					(doc) => doc.fileNodeId === nodeId && doc.fieldPath === "metadata.status" && doc.moveView !== undefined,
				),
			);
			await test_finish_file_index(t, nodeId);
			return { ...page, reads, tagged };
		};
		expect(await page_with_locked_save(bId), "the grant job has not reached b.md").toEqual({
			status: 200,
			paths: ["/notes/a.md", "/notes/c.md"],
			reads: 1,
			tagged: true,
		});

		// A file that moves to a folder the caller cannot open after the folder read is left out too.
		// A file never has its own restriction, so a Move is how one file of the folder gets locked.
		const away = await asOwner.mutation(api.files_nodes.create_folder_node, {
			membershipId: owner.membershipId,
			parentId: "root",
			path: "/away",
		});
		if (away._nay) throw new Error(away._nay.message);
		let restricted = false;
		const afterFolderRead = await t.action(async (ctx) => {
			const response = await public_api_files_query_http({
				ctx: {
					...ctx,
					runQuery: async (...args) => {
						const result = await ctx.runQuery(...args);
						if (!restricted && getFunctionName(args[0]) === "files_tree:list_children_by_field") {
							restricted = true;
							const moved = await test_move_nodes(t, asOwner, {
								membershipId: owner.membershipId,
								itemIds: [cId],
								targetParentId: away._yay.nodeId,
							});
							expect(moved._nay).toBeUndefined();
						}
						return result;
					},
				},
				request: new Request("https://api.test/api/v1/files/query", {
					method: "POST",
					headers: auth_headers(credential),
					body: JSON.stringify(body),
				}),
				path: "/api/v1/files/query",
			});
			return {
				status: response.status,
				paths: "items" in response.body ? (response.body.items ?? []).map((item) => item.path) : [],
			};
		});
		expect(restricted).toBe(true);
		expect(afterFolderRead).toEqual({ status: 200, paths: ["/notes/a.md"] });
		expect(await page_with_locked_save(cId), "c.md moved away").toEqual({
			status: 200,
			paths: ["/notes/a.md"],
			reads: 1,
			tagged: true,
		});

		// b.md opens for the guest while its save is held, after the round read the folder without it.
		// The round must read again with the tagged docs, or b.md would be lost.
		expect(
			await page_with_locked_save(bId, async () => {
				await t.run((ctx) =>
					access_control_db_ensure_role_assignment(ctx, {
						organizationId: owner.organizationId,
						workspaceId: owner.workspaceId,
						userId: guestUserId,
						role: "viewer",
						now: Date.now(),
					}),
				);
			}),
			"b.md opens during the round",
		).toEqual({ status: 200, paths: ["/notes/a.md", "/notes/b.md"], reads: 3, tagged: true });

		// The guest loses `/notes` after the page read its details. The owner restricts it, and the
		// guest's workspace role no longer opens it, then removes the guest. The final check sees the
		// locked folder and answers "Permission denied" with no row.
		const notesId = (await t.run(async (ctx) =>
			(await ctx.db.query("files_nodes").collect()).find((node) => node.path === "/notes"),
		))!._id;
		let detailsRead = false;
		const afterDetails = await t.action(async (ctx) => {
			const response = await public_api_files_query_http({
				ctx: {
					...ctx,
					runQuery: async (...args) => {
						const result = await ctx.runQuery(...args);
						if (!detailsRead && getFunctionName(args[0]) === "files_metadata:get_query_items") {
							detailsRead = true;
							const args = { membershipId: owner.membershipId, nodeId: notesId };
							expect(await asOwner.mutation(api.files_sharing.restrict_node, args)).toEqual({ _yay: null });
							expect(
								await asOwner.mutation(api.files_sharing.remove_node_share_grant, {
									...args,
									principal: { kind: "user", userId: guestUserId },
								}),
							).toEqual({ _yay: null });
						}
						return result;
					},
				},
				request: new Request("https://api.test/api/v1/files/query", {
					method: "POST",
					headers: auth_headers(credential),
					body: JSON.stringify(body),
				}),
				path: "/api/v1/files/query",
			});
			return {
				status: response.status,
				paths: "items" in response.body ? (response.body.items ?? []).map((item) => item.path) : [],
			};
		});
		expect(detailsRead).toBe(true);
		expect(afterDetails).toEqual({ status: 403, paths: [] });
	});

	test("files/query pages with a cursor exactly while a locked file's save is held or aborts", async () => {
		// Scheduled index steps must not run on their own. The test runs them.
		vi.useFakeTimers();
		const t = test_convex();
		const { owner, asOwner, credential, bId } = await seed_query_guest(t);
		const body = { mode: "folder", path: "/notes", field: "metadata.status", match: { eq: "open" }, limit: 1 };

		// Walk the folder one row per page. Keep the rows, the folder reads of each page, and whether
		// the first page had a cursor and the last page was done.
		const walk_by_one = async () => {
			const paths: string[] = [];
			const reads: number[] = [];
			let firstHasCursor: boolean | null = null;
			let lastIsDone = false;
			let walkCursor: string | null = null;
			do {
				let pageReads = 0;
				const response = await t.action(async (ctx) =>
					public_api_files_query_http({
						ctx: {
							...ctx,
							runQuery: async (...args) => {
								if (getFunctionName(args[0]) === "files_tree:list_children_by_field") pageReads++;
								return await ctx.runQuery(...args);
							},
						},
						request: new Request("https://api.test/api/v1/files/query", {
							method: "POST",
							headers: auth_headers(credential),
							body: JSON.stringify({ ...body, cursor: walkCursor }),
						}),
						path: "/api/v1/files/query",
					}),
				);
				const page = response.body as { items: Array<{ path: string }>; cursor: string | null; isDone: boolean };
				expect(response.status, JSON.stringify(page)).toBe(200);
				paths.push(...page.items.map((item) => item.path));
				reads.push(pageReads);
				firstHasCursor ??= page.cursor !== null;
				lastIsDone = page.isDone;
				walkCursor = page.cursor;
				expect(reads.length).toBeLessThan(10);
			} while (walkCursor !== null);
			return { paths, reads, firstHasCursor, lastIsDone };
		};
		const idle = await walk_by_one();
		expect(idle).toMatchObject({ paths: ["/notes/a.md", "/notes/c.md"], firstHasCursor: true, lastIsDone: true });
		// A walk during b.md's work returns the same pages, and no page reads the folder more often. A
		// page can read less: while b.md's run holds its doc, the round does not read and drop it. This
		// is the accepted "Locked save" residual (access-control skill, "Locked, not hidden").
		const expect_like_idle = (walk: Awaited<ReturnType<typeof walk_by_one>>, message: string) => {
			expect({ ...walk, reads: walk.reads.length }, message).toEqual({ ...idle, reads: idle.reads.length });
			walk.reads.forEach((reads, index) =>
				expect(reads, `${message}: page ${index} reads no more than the idle walk`).toBeLessThanOrEqual(
					idle.reads[index]!,
				),
			);
		};

		// b.md sits between a.md and c.md. Its save copies its status doc into the index run's view.
		await test_run_with_flush(t, async (ctx) =>
			files_metadata_db_write_entries(ctx, {
				fileNode: (await ctx.db.get("files_nodes", bId))!,
				// The extra entries make the run take the paged index steps, so it can stop at `publish`.
				entries: [{ key: "status", value: "open" }, { key: "color", value: "red" }, ...test_paged_index_entries()],
			}),
		);
		const hold = new Error("hold");
		await test_finish_file_index(t, bId, async (phase) => {
			if (phase === "publish") throw hold;
		}).catch((error: unknown) => {
			if (error !== hold) throw error;
		});
		const heldDocs = await t.run(async (ctx) =>
			(await ctx.db.query("files_metadata_docs").collect()).filter(
				(doc) =>
					doc.fileNodeId === bId &&
					doc.docKind === "field" &&
					doc.fieldPath === "metadata.status" &&
					doc.moveView !== undefined,
			),
		);
		const notesId = (await t.run((ctx) => ctx.db.get("files_nodes", bId)))!.parentId;
		// The held docs (one per view) are in the open range of this folder's field, the range the walk
		// reads.
		expect(heldDocs.length, "the held save tagged b.md's status doc").toBeGreaterThan(0);
		for (const doc of heldDocs) {
			expect(
				doc.docKind === "field"
					? {
							sourceKind: doc.sourceKind,
							archiveOperationId: doc.archiveOperationId,
							parentId: doc.parentId,
							isRestrictedScopeRoot: doc.isRestrictedScopeRoot,
							restrictedScopeNodeId: doc.restrictedScopeNodeId,
						}
					: null,
			).toEqual({
				sourceKind: "committed",
				archiveOperationId: undefined,
				parentId: notesId,
				isRestrictedScopeRoot: false,
				restrictedScopeNodeId: null,
			});
		}
		expect_like_idle(await walk_by_one(), "b.md's save is held");

		// Moving b.md to the Trash changes its place, so its held run aborts. Walk while it aborts.
		let trashed = false;
		let abortWalks = 0;
		await test_finish_file_index(t, bId, async () => {
			if (!trashed) {
				trashed = true;
				const result = await asOwner.mutation(api.files_nodes.archive_nodes, {
					membershipId: owner.membershipId,
					nodeIds: [bId],
				});
				expect(result._nay, JSON.stringify(result._nay)).toBeUndefined();
			}
			const run = await t.run(async (ctx) =>
				(await ctx.db.query("files_index_runs").collect()).find((doc) => doc.fileNodeId === bId),
			);
			if (run?.aborting) {
				abortWalks++;
				expect_like_idle(await walk_by_one(), "b.md's run aborts");
			}
		});
		expect(abortWalks, "a walk ran while the run aborted").toBeGreaterThan(0);
		expect_like_idle(await walk_by_one(), "b.md is in the Trash");
	});

	test("refuses a write to a viewer's API key while still allowing it to read", async () => {
		const t = test_convex();
		const owner = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-viewer-owner" });

		// A normal member, not the organization owner. The permission check answers "yes" for the owner
		// before it even looks at a role, so a key created by the owner would prove nothing here.
		const viewer = await t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-public-api-viewer" });
			const organization = await ctx.db.get("organizations", owner.organizationId);
			const defaultWorkspaceId = organization!.defaultWorkspaceId!;

			for (const workspaceId of [defaultWorkspaceId, owner.workspaceId]) {
				await ctx.db.insert("organizations_workspaces_users", {
					organizationId: owner.organizationId,
					workspaceId,
					userId,
					active: true,
					pendingOrganizationRemoval: false,
					updatedAt: now,
					displayName: "",
					sortDisplayName: "",
				});
			}
			// The write route checks credits first, so the viewer pays and reaches the permission check.
			await test_mocks_fill_db_with.plan(ctx, { userId, plan: "Pay As You Go" });
			// The organization role is stored on the default workspace, the same way an invite
			// writes it.
			await access_control_db_ensure_role_assignment(ctx, {
				organizationId: owner.organizationId,
				workspaceId: defaultWorkspaceId,
				userId,
				role: "viewer",
				now,
			});

			await quotas_db_ensure(ctx, {
				quotaName: "active_api_credentials",
				userId,
				organizationId: owner.organizationId,
				workspaceId: owner.workspaceId,
				now,
			});

			const membershipId = await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_workspace_user_active", (q) => q.eq("workspaceId", owner.workspaceId).eq("userId", userId))
				.first()
				.then((membership) => membership!._id);

			return { userId, membershipId } as const;
		});

		const asViewer = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-viewer",
			external_id: viewer.userId,
		});

		// Creating a key checks nothing on purpose. API keys belong to one user, and a scope the owner
		// of the key cannot use is simply meant to answer 403 when it is used. That choice only works
		// because of the permission check made on every request, shown below. So this test also checks
		// that creating the key succeeds.
		const created = await asViewer.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: viewer.membershipId,
			name: "Viewer key",
			scopes: ["files:list", "files:read", "files:write"],
		});
		expect(created._nay).toBeUndefined();
		const credential = created._yay!.credential;

		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/notes/viewer.md", content: "# Nope\n" }),
		});
		expect(written.status).toBe(403);

		// Control: the same key works on a read route. Without this, a broken key, a wrong scope or a
		// missing membership would give the same 403 and the test would prove nothing.
		const listed = await t.fetch("/api/v1/files/list", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/" }),
		});
		expect(listed.status).toBe(200);
	});

	test("lists active and revoked API credentials newest first", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-list-active" });
		await t.run(async (ctx) => {
			for (let index = 0; index < 101; index += 1) {
				const keyId = `pk_${index.toString(16).padStart(32, "0")}`;
				await ctx.db.insert("api_credentials", {
					serviceAccountId: null,
					organizationId: db.organizationId,
					workspaceId: db.workspaceId,
					userId: db.userId,
					name: `Revoked ${index}`,
					keyId,
					obfuscatedValue: `${keyId}.****0000`,
					secretHash: `hash-${index}`,
					scopes: ["files:list"],
					createdAt: index,
					revokedAt: index + 1,
					lastUsedAt: null,
				});
			}
			await ctx.db.insert("api_credentials", {
				serviceAccountId: null,
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: db.userId,
				name: "Active older",
				keyId: `pk_${"a".repeat(32)}`,
				obfuscatedValue: `pk_${"a".repeat(32)}.****0000`,
				secretHash: "active-hash",
				scopes: ["files:list"],
				createdAt: 102,
				revokedAt: null,
				lastUsedAt: null,
			});
			await ctx.db.insert("api_credentials", {
				serviceAccountId: null,
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: db.userId,
				name: "Active newest",
				keyId: `pk_${"b".repeat(32)}`,
				obfuscatedValue: `pk_${"b".repeat(32)}.****0000`,
				secretHash: "active-newest-hash",
				scopes: ["files:list"],
				createdAt: 103,
				revokedAt: null,
				lastUsedAt: null,
			});
		});

		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-list-active",
			external_id: db.userId,
		});
		const listed = await asUser.query(api.public_api.api_credentials_list, {
			membershipId: db.membershipId,
		});
		expect(listed._nay).toBeUndefined();
		expect(listed._yay?.slice(0, 4)).toEqual([
			expect.objectContaining({ name: "Active newest", revokedAt: null }),
			expect.objectContaining({ name: "Active older", revokedAt: null }),
			expect.objectContaining({ name: "Revoked 100", revokedAt: 101 }),
			expect.objectContaining({ name: "Revoked 99", revokedAt: 100 }),
		]);
		expect(listed._yay).toHaveLength(100);
	});

	test("rate-limits repeated malformed bearer tokens by client and route", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-public-api-bad-token-rate" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "public-api-bad-token-rate",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Valid after bad tokens",
			scopes: ["files:list"],
		});
		expect(created._nay).toBeUndefined();

		let lastStatus = 0;
		for (let index = 0; index < 11; index += 1) {
			const response = await t.fetch("/api/v1/files/list", {
				method: "POST",
				headers: auth_headers(`bad-token-${index}`),
				body: JSON.stringify({ path: "/" }),
			});
			lastStatus = response.status;
		}

		expect(lastStatus).toBe(429);

		const validResponse = await t.fetch("/api/v1/files/list", {
			method: "POST",
			headers: auth_headers(created._yay!.credential),
			body: JSON.stringify({ path: "/" }),
		});
		expect(validResponse.status).toBe(200);
	});

	test("rate-limits repeated well-formed unknown public API grant tokens", async () => {
		const t = test_convex();
		let lastStatus = 0;
		for (let index = 0; index < 11; index += 1) {
			const token = index.toString(16).padStart(64, "0");
			const response = await t.fetch("/api/v1/files/list", {
				method: "POST",
				headers: auth_headers(token),
				body: JSON.stringify({ path: "/" }),
			});
			lastStatus = response.status;
		}

		expect(lastStatus).toBe(429);
	});

	test("returns 404 for the retired plugin host routes", async () => {
		const t = test_convex();
		for (const path of ["/api/plugins/v1/write-markdown", "/api/plugins/v1/source-temporary-url"]) {
			const response = await t.fetch(path, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			});
			expect(response.status).toBe(404);
		}
	});
});

describe("locked and missing paths", () => {
	/**
	 * `/secret` is a restricted folder with 12 files the member cannot read. `/box` is a restricted
	 * folder too, and the member was added on `/box/team` with edit. The scope job has not reached
	 * `/box/team/hidden.md` yet, so it is a locked file in a folder the member can open. The member can
	 * read `/b.md`, the empty `/notes`, and `/secret/shared`, which has its own grant. The owner
	 * passes every node check, so only the member proves a refusal.
	 */
	async function seed_hidden_folder(t: ReturnType<typeof test_convex>) {
		vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("work_list_hidden" as never);
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-list-hidden-owner" });
		const asOwner = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "list-hidden-owner",
			external_id: db.userId,
		});
		const create_folder = async (path: string) => {
			const created = await asOwner.mutation(api.files_nodes.create_folder_node, {
				membershipId: db.membershipId,
				parentId: files_ROOT_ID,
				path,
			});
			if (created._nay) throw new Error(created._nay.message);
			return created._yay.nodeId;
		};
		const create_file = (path: string) => seed_markdown_file({ t, ...db, path, committedMarkdown: `# ${path}` });

		const secretId = await create_folder("/secret");
		const sharedId = await create_folder("/secret/shared");
		await create_folder("/notes");
		await create_file("/b.md");
		const boxId = await create_folder("/box");
		const teamId = await create_folder("/box/team");
		const hiddenFileId = await create_file("/box/team/hidden.md");
		const hiddenIds = [secretId, boxId, hiddenFileId];
		for (let index = 1; index <= 12; index++) {
			hiddenIds.push(await create_file(`/secret/h${String(index).padStart(2, "0")}.md`));
		}
		const sharedFileId = await create_file("/secret/shared/ok.md");

		const member = await t.run(async (ctx) => {
			const now = Date.now();
			// Every node in a subtree carries the scope, the way `restrict_node` stamps it.
			for (const nodeId of hiddenIds) {
				const scopeId = nodeId === boxId || nodeId === hiddenFileId ? boxId : secretId;
				await ctx.db.patch("files_nodes", nodeId, { restrictedScopeNodeId: scopeId });
			}
			await ctx.db.patch("files_nodes", teamId, { restrictedScopeNodeId: boxId });
			for (const nodeId of [sharedId, sharedFileId]) {
				await ctx.db.patch("files_nodes", nodeId, { restrictedScopeNodeId: sharedId });
			}
			// The roots, with the area of their parent, so a recursive list meets them as boundaries.
			for (const [nodeId, parentScopeNodeId] of [
				[secretId, null],
				[boxId, null],
				[sharedId, secretId],
			] as const)
				await ctx.db.patch("files_nodes", nodeId, { isRestrictedScopeRoot: true, parentScopeNodeId });

			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-list-hidden-member" });
			// The write route's credit gate bills the acting member, so the fixture pays.
			await test_mocks_fill_db_with.plan(ctx, { userId, plan: "Pay As You Go" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: now,
				displayName: "",
				sortDisplayName: "",
			});
			await access_control_db_ensure_role_assignment(ctx, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId,
				role: "member",
				now,
			});
			await ctx.db.insert("access_control_permission_grants", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				resourceKind: "file",
				resourceId: String(sharedId),
				principalKind: "user",
				userId,
				permission: "content.read",
				createdAt: now,
				updatedAt: now,
			});
			await quotas_db_ensure(ctx, {
				quotaName: "active_api_credentials",
				userId,
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				now,
			});
			return { userId, membershipId };
		});
		await test_add_people_before_scope_job(t, {
			folderId: teamId,
			principal: { principalKind: "user", userId: member.userId },
			level: "write",
			reachedIds: [],
		});

		const create_key = async (asUser: typeof asOwner, membershipId: Id<"organizations_workspaces_users">) => {
			const created = await asUser.mutation(api.public_api.api_credential_create, {
				serviceAccountId: null,
				membershipId,
				name: "List reader",
				scopes: ["files:list", "files:read", "files:download", "files:write"],
			});
			if (created._nay) throw new Error(created._nay.message);
			return created._yay.credential;
		};
		const asMember = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "list-hidden-member",
			external_id: member.userId,
		});
		return {
			asOwner,
			db,
			secretId,
			sharedId,
			boxId,
			teamId,
			hiddenFileId,
			hiddenIds,
			lockedFolderFileId: hiddenIds[3]!,
			memberUserId: member.userId,
			memberMembershipId: member.membershipId,
			ownerCredential: await create_key(asOwner, db.membershipId),
			memberCredential: await create_key(asMember, member.membershipId),
		};
	}

	async function list(t: ReturnType<typeof test_convex>, credential: string, body: Record<string, unknown>) {
		const response = await t.fetch("/api/v1/files/list", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify(body),
		});
		return {
			status: response.status,
			body: (await response.json()) as {
				message?: string;
				items: Array<{ path: string; locked: boolean; contentVersion: string | null }>;
				cursor: string | null;
				isDone: boolean;
			},
		};
	}

	test("seals the cursor, so it never shows a hidden path or id", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		const walk = async (credential: string, limit: number) => {
			const paths: string[] = [];
			const cursors: string[] = [];
			for (let cursor: string | null = null; ;) {
				const page = await list(t, credential, { path: "/", recursive: true, limit, cursor });
				expect(page.status).toBe(200);
				paths.push(...page.body.items.map((item) => item.path));
				if (page.body.isDone) return { paths, cursors };
				const next = page.body.cursor;
				if (next === null) throw new Error("A page before the end has no cursor");
				cursors.push(next);
				cursor = next;
			}
		};

		const member = await walk(f.memberCredential, 1);
		// Locked items are listed, and the walk does not enter a locked folder, so the shares inside
		// `/box` and `/secret` are not listed (they open by path).
		expect(member.paths).toEqual(["/b.md", "/box", "/notes", "/secret"]);
		const cursors = member.cursors.join("\n");
		expect(cursors, "no cursor shows a hidden path").not.toContain("/secret/h");
		for (const id of f.hiddenIds) expect(cursors, "no cursor shows a hidden id").not.toContain(id);
		for (const cursor of member.cursors) expect(() => JSON.parse(cursor)).toThrow();
		// Control: the owner walks the same tree and reads every doc. Use big pages to stay under the
		// list rate limit.
		expect((await walk(f.ownerCredential, 100)).paths).toHaveLength(20);

		const cursor = member.cursors[0]!;
		const edited = `${cursor.slice(0, 10)}${cursor[10] === "A" ? "B" : "A"}${cursor.slice(11)}`;
		expect(await list(t, f.memberCredential, { path: "/", recursive: true, limit: 1, cursor: edited })).toEqual({
			status: 400,
			body: { message: "This list cursor changed. Start a new page.", errorCode: "invalid_cursor" },
		});
		// A plain JSON cursor from before the seal, like a caller may still hold after the deploy.
		const old = JSON.stringify({ scope: "[]", lastKey: { value: "/b.md", createdAt: 0, nodeId: "node" } });
		expect(await list(t, f.memberCredential, { path: "/", recursive: true, limit: 1, cursor: old })).toEqual({
			status: 400,
			body: { message: "This list cursor changed. Start a new page.", errorCode: "invalid_cursor" },
		});
		const huge = await list(t, f.memberCredential, { path: "/", cursor: `c1.${"A".repeat(16384)}` });
		expect(huge, "the body check refuses an over-long cursor before the server decodes it").toEqual({
			status: 400,
			body: { message: "Request body validation failed", errorCode: "invalid_input" },
		});
	});

	async function post(t: ReturnType<typeof test_convex>, route: string, credential: string, body: unknown) {
		const response = await t.fetch(route, {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify(body),
		});
		return {
			status: response.status,
			body:
				route === "/api/v1/files/read" && response.ok ? await response.text() : ((await response.json()) as unknown),
		};
	}

	test("list cursors continue after indexing and a whole Move between pages", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const f = await seed_hidden_folder(t);
		const written = await post(t, "/api/v1/files/write", f.ownerCredential, {
			path: "/index-cursor-note.md",
			content: "# Index a file outside the listed folder",
			nonCollaborative: true,
		});
		expect(written.status).toBe(200);
		const { nodeId } = written.body as { nodeId: Id<"files_nodes"> };
		const nextPages = await Promise.all(
			[false, true].map(async (recursive) => {
				const args = { path: "/secret", limit: 1, recursive };
				const first = await list(t, f.ownerCredential, args);
				expect(first).toMatchObject({
					status: 200,
					body: { items: [{ path: "/secret/h01.md" }], cursor: expect.any(String) },
				});
				return { ...args, cursor: first.body.cursor };
			}),
		);

		await test_finish_file_index(t, nodeId);
		for (const args of nextPages) {
			expect(await list(t, f.ownerCredential, args), "the same cursor works after unrelated indexing").toMatchObject({
				status: 200,
				body: { items: [{ path: "/secret/h02.md" }] },
			});
		}

		const move = await post(t, "/api/v1/files/move", f.ownerCredential, {
			from: ["/index-cursor-note.md"],
			to: "/notes",
			requestId: "list-cursor-move",
		});
		expect(move.status).toBe(200);
		const { jobId } = move.body as { jobId: Id<"activities"> };
		const activity = await t.run((ctx) => ctx.db.get("activities", jobId));
		if (activity?.source.kind !== "files_transfer_run") throw new Error("Expected a Move job");
		await test_finish_transfer_run(t, activity.source.id);
		expect(await t.run((ctx) => ctx.db.get("activities", jobId))).toMatchObject({ status: "succeeded" });
		for (const args of nextPages) {
			expect(
				await list(t, f.ownerCredential, args),
				"the original cursor still reaches the next sibling",
			).toMatchObject({
				status: 200,
				body: { items: [{ path: "/secret/h02.md" }] },
			});
		}
	});

	test("files list answers 403 for a locked path, 404 for a missing one and 400 for a readable file", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);

		for (const recursive of [false, true]) {
			// Git Bash turns `/c/...` arguments into Windows paths. The 404 shows the path the server read.
			expect(await list(t, f.memberCredential, { path: "C:/Program Files/Git/", recursive })).toEqual({
				status: 404,
				body: { message: "Folder not found: /C:/Program Files/Git", errorCode: "not_found" },
			});
			// A locked folder or file, and any path below a locked folder, is 403 with only a message and a code.
			for (const path of ["/secret", "/box/team/hidden.md", "/secret/h01.md", "/secret/nope"]) {
				expect(await list(t, f.memberCredential, { path, recursive })).toEqual({
					status: 403,
					body: { message: `Permission denied: ${path}`, errorCode: "permission_denied" },
				});
			}
			expect(await list(t, f.memberCredential, { path: "/notes/nope", recursive })).toEqual({
				status: 404,
				body: { message: "Folder not found: /notes/nope", errorCode: "not_found" },
			});
			expect(await list(t, f.memberCredential, { path: "/b.md", recursive })).toEqual({
				status: 400,
				body: { message: "Path must point to a folder: /b.md", errorCode: "invalid_input" },
			});
		}

		// Controls: the owner lists `/secret`, and the member lists the shared folder inside it, an
		// empty folder, and the root in every spelling.
		expect((await list(t, f.ownerCredential, { path: "/secret" })).status).toBe(200);
		expect(await list(t, f.memberCredential, { path: "/secret/shared" })).toMatchObject({
			status: 200,
			body: { items: [{ path: "/secret/shared/ok.md" }] },
		});
		expect(await list(t, f.memberCredential, { path: "/notes" })).toMatchObject({
			status: 200,
			body: { items: [], cursor: null, isDone: true },
		});
		for (const body of [{}, { path: "" }, { path: "/" }]) {
			expect((await list(t, f.memberCredential, body)).status).toBe(200);
		}
	});

	test("locked list and stat items have null readOnly", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		for (const nodeId of [f.hiddenFileId, f.secretId]) {
			expect(
				await f.asOwner.mutation(api.files_nodes.read_only_set, {
					membershipId: f.db.membershipId,
					nodeId,
					readOnly: true,
				}),
			).toEqual({ _yay: null });
		}

		const listed = await list(t, f.memberCredential, { path: "/" });
		expect(listed.status).toBe(200);
		// A locked item keeps its name and kind, with no asset state.
		expect.soft(listed.body.items).toMatchObject([
			{ path: "/b.md", locked: false, readOnly: false },
			{ path: "/box", kind: "folder", nodeId: f.boxId, locked: true, readOnly: null },
			{ path: "/notes", locked: false, readOnly: false },
			{ path: "/secret", kind: "folder", nodeId: f.secretId, locked: true, readOnly: null },
		]);
		// The member was added on `/box/team`, so its list shows the locked file.
		const team = await list(t, f.memberCredential, { path: "/box/team" });
		expect.soft(team.body.items).toMatchObject([
			{
				path: "/box/team/hidden.md",
				kind: "file",
				nodeId: f.hiddenFileId,
				locked: true,
				status: null,
				readOnly: null,
			},
		]);
		expect(
			await post(t, "/api/v1/files/stat", f.memberCredential, { paths: ["/box/team/hidden.md", "/secret"] }),
		).toMatchObject({
			status: 200,
			body: {
				items: [
					{ path: "/box/team/hidden.md", item: { locked: true, readOnly: null } },
					{ path: "/secret", item: { locked: true, readOnly: null } },
				],
			},
		});
	});

	test("a content version stays after a rename and changes after a save", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const f = await seed_hidden_folder(t);
		const write = async (path: string, content: string) => {
			const written = await post(t, "/api/v1/files/write", f.ownerCredential, { path, content });
			expect(written.status).toBe(200);
			return (written.body as { nodeId: Id<"files_nodes"> }).nodeId;
		};
		const nodeId = await write("/notes/plan.md", "# One\n");
		const read_version = async (folderPath: string, name: string) => {
			const listed = await list(t, f.ownerCredential, { path: folderPath });
			const contentVersion = listed.body.items.find((item) => item.path === `${folderPath}/${name}`)?.contentVersion;
			expect(contentVersion).toEqual(expect.any(String));
			expect(
				await post(t, "/api/v1/files/stat", f.ownerCredential, { paths: [`${folderPath}/${name}`] }),
				"stat has the version of the list",
			).toMatchObject({ body: { items: [{ status: "found", item: { contentVersion } }] } });
			expect(
				await post(t, "/api/v1/files/download-urls", f.ownerCredential, { fileNodeIds: [nodeId], savedOnly: true }),
				"download-urls has the version of the list",
			).toMatchObject({ body: { items: [{ fileNodeId: nodeId, contentVersion }] } });
			return contentVersion;
		};
		const first = await read_version("/notes", "plan.md");

		// The rename waits until the new text is indexed.
		await test_finish_file_index(t, nodeId);

		const notesId = (await t.run((ctx) => ctx.db.get("files_nodes", nodeId)))!.parentId as Id<"files_nodes">;
		for (const renamed of [
			{ nodeId, path: "renamed.md" },
			{ nodeId: notesId, path: "renamed" },
		]) {
			const result = await test_rename_node(t, f.asOwner, { membershipId: f.db.membershipId, ...renamed });
			expect(result._nay).toBeUndefined();
		}
		expect(await read_version("/renamed", "renamed.md"), "a rename keeps the version").toBe(first);

		await write("/renamed/renamed.md", "# Two\n");
		expect(await read_version("/renamed", "renamed.md"), "a save changes the version").not.toBe(first);
	});

	test("stat shows each caller versions and restricted flags only where they can open the item", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		const guestCredential = await seed_guest(t, f);
		const account = await f.asOwner.mutation(api.access_control.create_service_account, {
			membershipId: f.db.membershipId,
			name: "One file",
		});
		if (account._nay) throw new Error(account._nay.message);
		const { serviceAccountId } = account._yay;
		const granted = await f.asOwner.mutation(api.access_control.set_service_account_grant, {
			membershipId: f.db.membershipId,
			serviceAccountId,
			resource: { kind: "file", nodeId: f.lockedFolderFileId },
			level: "read",
		});
		if (granted._nay) throw new Error(granted._nay.message);
		const accountKey = await f.asOwner.mutation(api.public_api.api_credential_create, {
			membershipId: f.db.membershipId,
			serviceAccountId,
			name: "One file",
			scopes: ["files:list"],
		});
		if (accountKey._nay) throw new Error(accountKey._nay.message);

		const paths = [
			"/b.md",
			"/notes",
			"/secret",
			"/secret/h01.md",
			"/secret/shared",
			"/secret/shared/ok.md",
			"/box/team",
			"/box/team/hidden.md",
		];
		const read_stat = async (credential: string) => {
			const stat = await post(t, "/api/v1/files/stat", credential, { paths });
			expect(stat.status).toBe(200);
			const { items } = stat.body as api_schemas_Main["/api/v1/files/stat"]["POST"]["response"][200]["body"];
			expect(JSON.stringify(items), "stat never names a folder id").not.toContain("parentNodeId");
			return Object.fromEntries(
				items.map((entry) => [
					entry.path,
					entry.item
						? {
								locked: entry.item.locked,
								version: entry.item.contentVersion !== null,
								restricted: entry.item.restricted,
							}
						: entry.status,
				]),
			);
		};
		const allDenied = Object.fromEntries(paths.map((path) => [path, "denied"]));
		const file = { locked: false, version: true, restricted: null };
		const folder = { locked: false, version: false, restricted: false };
		const restrictedFolder = { locked: false, version: false, restricted: true };
		const locked = { locked: true, version: false, restricted: null };
		expect.soft(await read_stat(f.ownerCredential), "owner").toEqual({
			"/b.md": file,
			"/notes": folder,
			"/secret": restrictedFolder,
			"/secret/h01.md": file,
			"/secret/shared": restrictedFolder,
			"/secret/shared/ok.md": file,
			"/box/team": folder,
			"/box/team/hidden.md": file,
		});
		// The member was added on `/box/team`, which is inside the locked `/box`.
		expect.soft(await read_stat(f.memberCredential), "member").toEqual({
			"/b.md": file,
			"/notes": folder,
			"/secret": locked,
			"/secret/h01.md": "denied",
			"/secret/shared": restrictedFolder,
			"/secret/shared/ok.md": file,
			"/box/team": folder,
			"/box/team/hidden.md": locked,
		});
		expect.soft(await read_stat(guestCredential), "guest").toEqual({
			...allDenied,
			"/secret/shared": restrictedFolder,
			"/secret/shared/ok.md": file,
		});
		expect.soft(await read_stat(accountKey._yay.credential), "service account").toEqual({
			...allDenied,
			"/secret/h01.md": file,
		});
	});

	test("a locked item in a list shows its name, type, size, dates and ids, and nothing else", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		const guestCredential = await seed_guest(t, f);

		const root = await list(t, f.memberCredential, { path: "/" });
		expect(root.body.items.find((item) => item.path === "/secret")).toEqual({
			path: "/secret",
			name: "secret",
			kind: "folder",
			nodeId: f.secretId,
			parentNodeId: null,
			contentType: null,
			updatedAt: expect.any(Number),
			status: null,
			size: null,
			contentVersion: null,
			locked: true,
			readOnly: null,
			restricted: null,
		});
		const team = await list(t, f.memberCredential, { path: "/box/team" });
		expect(team.body.items).toEqual([
			{
				path: "/box/team/hidden.md",
				name: "hidden.md",
				kind: "file",
				nodeId: f.hiddenFileId,
				parentNodeId: f.teamId,
				contentType: "text/markdown;charset=utf-8",
				updatedAt: expect.any(Number),
				status: null,
				size: expect.any(Number),
				contentVersion: null,
				locked: true,
				readOnly: null,
				restricted: null,
			},
		]);
		expect(await list(t, guestCredential, { path: "/secret/shared" })).toMatchObject({
			body: { items: [{ parentNodeId: f.sharedId, contentVersion: expect.any(String), restricted: null }] },
		});
	});

	test("path policy calls preserve denied and missing answers", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		const member = t.withIdentity({ issuer: "https://clerk.test", external_id: f.memberUserId });
		const key = await member.mutation(api.public_api.api_credential_create, {
			membershipId: f.memberMembershipId,
			serviceAccountId: null,
			name: "Flags",
			scopes: ["files:read", "files:read-only"],
		});
		if (key._nay) throw new Error(key._nay.message);
		for (const action of ["get", "set"]) {
			const route = `/api/v1/files/read-only/${action}`;
			const flag = action === "set" ? { readOnly: true } : {};
			for (const path of ["/box/team/hidden.md", "/secret", "/secret/h01.md", "/secret/missing.md"]) {
				expect(await post(t, route, key._yay.credential, { path, ...flag }), path).toEqual({
					status: 403,
					body: { message: "Permission denied", errorCode: "permission_denied" },
				});
			}
			expect(await post(t, route, key._yay.credential, { path: "/notes/missing", ...flag })).toEqual({
				status: 404,
				body: { message: "Not found", errorCode: "not_found" },
			});
			expect(await post(t, route, key._yay.credential, { nodeId: f.hiddenFileId, ...flag })).toEqual({
				status: 404,
				body: { message: "Not found", errorCode: "not_found" },
			});
		}
		expect(
			await post(t, "/api/v1/files/read-only/set", key._yay.credential, {
				path: "/secret/shared/ok.md",
				readOnly: true,
			}),
		).toEqual({ status: 403, body: { message: "Permission denied", errorCode: "permission_denied" } });
		expect(
			(await post(t, "/api/v1/files/read-only/get", key._yay.credential, { path: "/secret/shared/ok.md" })).status,
		).toBe(200);
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
		expect(
			(
				await member.mutation(api.public_api.api_credential_revoke, {
					membershipId: f.memberMembershipId,
					credentialId: key._yay.credentialId,
				})
			)._nay,
		).toBeUndefined();
		expect((await post(t, "/api/v1/files/read-only/get", key._yay.credential, { path: "/b.md" })).status).toBe(401);
	});

	test('files list with order "desc" pages a folder in reverse name order, locked children included', async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);

		const paths: string[] = [];
		const locked: string[] = [];
		let firstCursor: string | null = null;
		for (let cursor: string | null = null; ;) {
			const page = await list(t, f.memberCredential, { path: "/", order: "desc", limit: 1, cursor });
			expect(page.status).toBe(200);
			for (const item of page.body.items) {
				paths.push(item.path);
				if (item.locked) locked.push(item.path);
			}
			if (page.body.isDone) break;
			firstCursor ??= page.body.cursor;
			cursor = page.body.cursor;
		}
		expect(paths).toEqual(["/secret", "/notes", "/box", "/b.md"]);
		expect(locked).toEqual(["/secret", "/box"]);

		// The cursor holds its order. "asc" and no order are the same order.
		expect(await list(t, f.memberCredential, { path: "/", limit: 1, cursor: firstCursor })).toEqual({
			status: 400,
			body: { message: "This list cursor changed. Start a new page.", errorCode: "invalid_cursor" },
		});
		const ascFirst = await list(t, f.memberCredential, { path: "/", limit: 1 });
		expect(
			(await list(t, f.memberCredential, { path: "/", order: "asc", limit: 1, cursor: ascFirst.body.cursor })).body
				.items,
		).toMatchObject([{ path: "/box" }]);
		expect(await list(t, f.memberCredential, { path: "/", order: "desc", recursive: true })).toEqual({
			status: 400,
			body: { message: 'order: "desc" needs a list without recursive.', errorCode: "invalid_input" },
		});
	});

	test("recursive list stops at a locked folder", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);

		// The locked items show like in a folder list. Nothing under a locked folder is listed, not
		// even the folders shared with the member inside it.
		const recursive = await list(t, f.memberCredential, { path: "/", recursive: true });
		expect(recursive.body.items).toMatchObject([
			{ path: "/b.md", locked: false },
			{ path: "/box", kind: "folder", nodeId: f.boxId, locked: true },
			{ path: "/notes", locked: false },
			{ path: "/secret", kind: "folder", nodeId: f.secretId, locked: true },
		]);
		expect(recursive.body.isDone).toBe(true);
		// The shared folder lists from its own path.
		const shared = await list(t, f.memberCredential, { path: "/secret/shared", recursive: true });
		expect(shared.body.items.map((item) => item.path)).toEqual(["/secret/shared/ok.md"]);
		// A filter lists only the locked items that match it.
		const files = await list(t, f.memberCredential, { path: "/", recursive: true, kind: "file" });
		expect(files.body.items.map((item) => item.path)).toEqual(["/b.md"]);
		const team = await list(t, f.memberCredential, { path: "/box/team", recursive: true, kind: "file" });
		expect(team.body.items).toMatchObject([{ path: "/box/team/hidden.md", nodeId: f.hiddenFileId, locked: true }]);
	});

	test("a list of the root a caller cannot open answers 403, like Bash ls /", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		// A service account has no workspace role, so it cannot open the root, even with a grant on
		// `/box/team/hidden.md`.
		const account = await f.asOwner.mutation(api.access_control.create_service_account, {
			membershipId: f.db.membershipId,
			name: "Root reader",
		});
		if (account._nay) throw new Error(account._nay.message);
		const granted = await f.asOwner.mutation(api.access_control.set_service_account_grant, {
			membershipId: f.db.membershipId,
			serviceAccountId: account._yay.serviceAccountId,
			resource: { kind: "file", nodeId: f.hiddenFileId },
			level: "read",
		});
		if (granted._nay) throw new Error(granted._nay.message);
		const key = await f.asOwner.mutation(api.public_api.api_credential_create, {
			membershipId: f.db.membershipId,
			serviceAccountId: account._yay.serviceAccountId,
			name: "Root reader",
			scopes: ["files:list"],
		});
		if (key._nay) throw new Error(key._nay.message);

		for (const recursive of [false, true]) {
			expect(await list(t, key._yay.credential, { path: "/", recursive })).toEqual({
				status: 403,
				body: { message: "Permission denied: /", errorCode: "permission_denied" },
			});
		}
	});

	test("a folder list of a folder the caller cannot open returns no locked rows", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);

		// The route looks the folder up in another query first. Call the list alone, like after a
		// restrict that lands between the two calls.
		const listed = await t.query(internal.files_nodes.list_subtree, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			visibilityUserId: f.memberUserId,
			subject: { kind: "user", userId: f.memberUserId, plugin: null },
			folderPath: "/secret",
			minDepth: 1,
			maxDepth: 1,
			numItems: 50,
			cursor: null,
			withLocked: true,
		});
		// Only the shared folder the member was given is left, and nothing is marked locked.
		expect(listed.page.map((node) => node.path)).toEqual(["/secret/shared"]);
		expect(listed).not.toHaveProperty("lockedIds");
	});

	test("answers 404 when the folder is archived between pages, and 400 when it is replaced", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		const first = await list(t, f.ownerCredential, { path: "/secret", limit: 1 });
		expect(first.body.isDone).toBe(false);
		const next = { path: "/secret", limit: 1, cursor: first.body.cursor };

		const archived = await f.asOwner.mutation(api.files_nodes.archive_nodes, {
			membershipId: f.db.membershipId,
			nodeIds: [f.secretId],
		});
		expect(archived._nay).toBeUndefined();
		expect(await list(t, f.ownerCredential, next)).toEqual({
			status: 404,
			body: { message: "Folder not found: /secret", errorCode: "not_found" },
		});

		// Finish moving the old folder's children to Trash before reusing its path.
		await test_finish_archive_jobs(t);
		const activity = await t.run((ctx) => ctx.db.get("activities", archived._yay!.activityId));
		expect.soft(activity, "archive job finishes").toMatchObject({
			status: "succeeded",
		});

		// A new folder at the same path is a different list, so the old cursor must not continue in it.
		const recreated = await f.asOwner.mutation(api.files_nodes.create_folder_node, {
			membershipId: f.db.membershipId,
			parentId: files_ROOT_ID,
			path: "/secret",
		});
		expect(recreated._nay, "the finished archive allows a replacement folder").toBeUndefined();
		expect(recreated._yay!.nodeId).not.toBe(f.secretId);
		expect(await list(t, f.ownerCredential, next)).toEqual({
			status: 400,
			body: { message: "This list cursor changed. Start a new page.", errorCode: "invalid_cursor" },
		});
		expect(await list(t, f.ownerCredential, { path: "/secret", limit: 1 })).toMatchObject({
			status: 200,
			body: { items: [], isDone: true },
		});
	});

	test("read answers 403 for a locked file, 404 for a missing one", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const f = await seed_hidden_folder(t);

		for (const path of ["/box/team/hidden.md", "/secret/h01.md", "/secret/nope.md"]) {
			const read = await post(t, "/api/v1/files/read", f.memberCredential, { path });
			expect(read.status, path).toBe(403);
			expect(read.body).toEqual({ message: `Permission denied: ${path}`, errorCode: "permission_denied" });
		}
		expect(await post(t, "/api/v1/files/read", f.memberCredential, { path: "/nope.md" })).toEqual({
			status: 404,
			body: { message: "File unavailable", errorCode: "not_found" },
		});
		// Control: the owner reads the locked file.
		expect((await post(t, "/api/v1/files/read", f.ownerCredential, { path: "/box/team/hidden.md" })).status).toBe(200);
	});

	test("download-urls reports a locked file or folder with the permission text", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const f = await seed_hidden_folder(t);
		const goneId = await seed_markdown_file({ t, ...f.db, path: "/gone.md", committedMarkdown: "# Gone" });
		await t.run(async (ctx) => await ctx.db.delete("files_nodes", goneId));
		// "Replace" moves the old file to the Trash and makes a new one at its path.
		const replacedId = await t.run(
			async (ctx) => (await ctx.db.query("files_nodes").collect()).find((node) => node.path === "/b.md")!._id,
		);
		const replaced = await post(t, "/api/v1/files/upload-urls", f.memberCredential, {
			files: [{ path: "/b.md", contentType: "application/pdf", size: 6 }],
			overwrite: "replace",
		});
		expect(replaced.status).toBe(200);
		const stat = await post(t, "/api/v1/files/stat", f.memberCredential, { paths: ["/b.md"] });
		expect(stat.body).toMatchObject({
			items: [{ status: "found", item: { nodeId: expect.not.stringMatching(replacedId) } }],
		});

		for (const savedOnly of [undefined, true]) {
			expect(
				await post(t, "/api/v1/files/download-urls", f.memberCredential, {
					fileNodeIds: [f.hiddenFileId, f.secretId, f.lockedFolderFileId, f.sharedId, replacedId, goneId],
					savedOnly,
				}),
			).toEqual({
				status: 200,
				body: {
					items: [],
					errors: [
						{ fileNodeId: f.hiddenFileId, message: "Permission denied", errorCode: "permission_denied" },
						{ fileNodeId: f.secretId, message: "Permission denied", errorCode: "permission_denied" },
						{ fileNodeId: f.lockedFolderFileId, message: "Permission denied", errorCode: "permission_denied" },
						// A folder that the caller can open has no bytes to sign.
						{ fileNodeId: f.sharedId, message: "Not found", errorCode: "not_found" },
						{ fileNodeId: replacedId, message: "Not found", errorCode: "not_found" },
						{ fileNodeId: goneId, message: "Not found", errorCode: "not_found" },
					],
					truncated: false,
				},
			});
		}
	});

	test("download-urls with savedOnly signs the saved bytes and saves nothing", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const f = await seed_hidden_folder(t);
		const written = await post(t, "/api/v1/files/write", f.ownerCredential, {
			path: "/notes/plan.md",
			content: "# Saved\n",
		});
		const { nodeId } = written.body as { nodeId: Id<"files_nodes"> };
		const read_stored = () =>
			t.run(async (ctx) => ({
				nodes: await ctx.db.query("files_nodes").collect(),
				heads: await ctx.db.query("files_saved_content_heads").collect(),
				assets: await ctx.db.query("files_r2_assets").collect(),
			}));
		const read_listed_version = async () =>
			(await list(t, f.ownerCredential, { path: "/notes" })).body.items[0]!.contentVersion;
		const download = async (savedOnly?: boolean) => {
			const response = await post(t, "/api/v1/files/download-urls", f.ownerCredential, {
				fileNodeIds: [nodeId],
				savedOnly,
			});
			const { items } =
				response.body as api_schemas_Main["/api/v1/files/download-urls"]["POST"]["response"][200]["body"];
			return { text: await (await fetch(items[0]!.url)).text(), contentVersion: items[0]!.contentVersion };
		};

		// Somebody types in the app. The text is in the collaboration log and not in the saved bytes yet.
		const typedDoc = files_yjs_doc_create_from_text({ rootKind: "rich_text", text: "Typed text" });
		if ("_nay" in typedDoc) throw new Error(typedDoc._nay.message);
		const pushed = await f.asOwner.mutation(api.files_nodes.yjs_push_update, {
			membershipId: f.db.membershipId,
			nodeId,
			expectedYjsLastSequenceId: (await test_get_file_yjs_pointers(t, nodeId)).yjsLastSequenceId,
			update: files_u8_to_array_buffer(encodeStateAsUpdate(typedDoc)),
			sessionId: "saved-only-session",
		});
		typedDoc.destroy();
		if (pushed._nay) throw new Error(pushed._nay.message);

		const storedBefore = await read_stored();
		const saved = await download(true);
		expect(saved, "the saved bytes with their own version").toEqual({
			text: "# Saved\n",
			contentVersion: await read_listed_version(),
		});
		expect(await read_stored(), "savedOnly saves nothing").toEqual(storedBefore);

		// Control: without the option the route saves the typed text first, and answers the new version.
		const latest = await download();
		expect(latest.text).toContain("Typed text");
		expect(latest.contentVersion).not.toBe(saved.contentVersion);
		expect(latest.contentVersion).toBe(await read_listed_version());
	});

	test("a save while download-urls signs keeps the version of the signed bytes", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const f = await seed_hidden_folder(t);
		const write = (content: string) =>
			post(t, "/api/v1/files/write", f.ownerCredential, { path: "/notes/plan.md", content });
		const { nodeId } = (await write("# One\n")).body as { nodeId: Id<"files_nodes"> };
		const signedVersion = (await list(t, f.ownerCredential, { path: "/notes" })).body.items[0]!.contentVersion;

		const deferred = defer_download_url();
		const pending = post(t, "/api/v1/files/download-urls", f.ownerCredential, {
			fileNodeIds: [nodeId],
			savedOnly: true,
		});
		await deferred.started;
		// The write below reads R2 too, so only the first link waits.
		vi.spyOn(R2.prototype, "getUrl").mockImplementation(
			async (key: string) => `https://r2.test/object?key=${encodeURIComponent(key)}`,
		);
		expect((await write("# Two\n")).status).toBe(200);
		deferred.release();

		const { items } = (await pending)
			.body as api_schemas_Main["/api/v1/files/download-urls"]["POST"]["response"][200]["body"];
		expect(await (await fetch(items[0]!.url)).text()).toBe("# One\n");
		expect(items[0]!.contentVersion).toBe(signedVersion);
	});

	test("an overwrite of a locked file says Permission denied", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);

		expect(
			await post(t, "/api/v1/files/write", f.memberCredential, {
				path: "/box/team/hidden.md",
				content: "# Mine",
				overwrite: "replace",
			}),
		).toEqual({ status: 403, body: { message: "Permission denied", errorCode: "permission_denied" } });
	});

	test("a create-only write onto a locked name says the file exists", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const f = await seed_hidden_folder(t);

		expect(
			await post(t, "/api/v1/files/write", f.memberCredential, {
				path: "/box/team/hidden.md",
				content: "# Mine",
				overwrite: "fail",
			}),
		).toEqual({ status: 409, body: { message: "A file already exists at this path", errorCode: "file_exists" } });
		expect(
			await post(t, "/api/v1/files/upload-urls", f.memberCredential, {
				files: [{ path: "/box/team/hidden.md", contentType: "text/markdown;charset=utf-8", size: 6 }],
				overwrite: "fail",
			}),
		).toEqual({
			status: 409,
			body: { message: "A file already exists at this path", errorCode: "file_exists", path: "/box/team/hidden.md" },
		});
		// Below a locked folder no name shows, so a create there stays Permission denied.
		expect(
			await post(t, "/api/v1/files/write", f.memberCredential, {
				path: "/secret/h01.md",
				content: "# Mine",
				overwrite: "fail",
			}),
		).toEqual({ status: 403, body: { message: "Permission denied", errorCode: "permission_denied" } });
	});

	/** A guest: an active member with no workspace role. `/secret/shared` is shared with them with write. */
	async function seed_guest(t: ReturnType<typeof test_convex>, f: Awaited<ReturnType<typeof seed_hidden_folder>>) {
		const guest = await t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-list-hidden-guest" });
			await test_mocks_fill_db_with.plan(ctx, { userId, plan: "Pay As You Go" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: now,
				displayName: "",
				sortDisplayName: "",
			});
			for (const permission of ["content.read", "content.write"] as const) {
				await ctx.db.insert("access_control_permission_grants", {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					resourceKind: "file",
					resourceId: String(f.sharedId),
					principalKind: "user",
					userId,
					permission,
					createdAt: now,
					updatedAt: now,
				});
			}
			await quotas_db_ensure(ctx, {
				quotaName: "active_api_credentials",
				userId,
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				now,
			});
			return { userId, membershipId };
		});
		const asGuest = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "list-hidden-guest",
			external_id: guest.userId,
		});
		const created = await asGuest.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: guest.membershipId,
			name: "Guest key",
			scopes: ["files:list", "files:read", "files:download", "files:write"],
		});
		if (created._nay) throw new Error(created._nay.message);
		return created._yay.credential;
	}

	test("a guest key reads a file shared with the guest by exact path", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const f = await seed_hidden_folder(t);
		const guestCredential = await seed_guest(t, f);

		const response = await post(t, "/api/v1/files/read", guestCredential, { path: "/secret/shared/ok.md" });
		expect(response.status).toBe(200);
		expect(response.body).toEqual(expect.stringContaining("/secret/shared/ok.md"));
		expect(await list(t, guestCredential, { path: "/secret/shared" })).toMatchObject({
			status: 200,
			body: { items: [{ path: "/secret/shared/ok.md", locked: false }] },
		});
	});

	test("a guest key gets 403 for /", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		const guestCredential = await seed_guest(t, f);

		for (const body of [{}, { path: "/" }, { path: "/", recursive: true }]) {
			expect(await list(t, guestCredential, body)).toEqual({
				status: 403,
				body: { message: "Permission denied: /", errorCode: "permission_denied" },
			});
		}
		// Control: a member with a role lists the root.
		expect((await list(t, f.memberCredential, { path: "/" })).status).toBe(200);
	});

	test("a guest key gets 403 for an open file", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const f = await seed_hidden_folder(t);
		const guestCredential = await seed_guest(t, f);
		const openFileId = await t.run(
			async (ctx) => (await ctx.db.query("files_nodes").collect()).find((node) => node.path === "/b.md")!._id,
		);

		// An open file, a locked file and a missing name at the root all get the same answer.
		for (const path of ["/b.md", "/box/team/hidden.md", "/nope.md"]) {
			expect(await post(t, "/api/v1/files/read", guestCredential, { path }), path).toEqual({
				status: 403,
				body: { message: `Permission denied: ${path}`, errorCode: "permission_denied" },
			});
		}
		expect(
			await post(t, "/api/v1/files/download-urls", guestCredential, { fileNodeIds: [openFileId, f.hiddenFileId] }),
		).toEqual({
			status: 200,
			body: {
				items: [],
				errors: [
					{ fileNodeId: openFileId, message: "Permission denied", errorCode: "permission_denied" },
					{ fileNodeId: f.hiddenFileId, message: "Permission denied", errorCode: "permission_denied" },
				],
				truncated: false,
			},
		});
		// Control: a member with a role reads the open file.
		expect((await post(t, "/api/v1/files/read", f.memberCredential, { path: "/b.md" })).status).toBe(200);
	});

	test("a guest key writes into a folder shared with write", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const f = await seed_hidden_folder(t);
		const guestCredential = await seed_guest(t, f);

		const written = await post(t, "/api/v1/files/write", guestCredential, {
			path: "/secret/shared/new.md",
			content: "# Guest",
		});
		expect(written.status).toBe(200);
		expect(await post(t, "/api/v1/files/read", guestCredential, { path: "/secret/shared/new.md" })).toMatchObject({
			status: 200,
			body: expect.stringContaining("Guest"),
		});
		// A replace of a file with no text checks the file and its folder, not the locked `/secret` above them.
		await t.run(async (ctx) => {
			const okId = (await ctx.db.query("files_nodes").collect()).find(
				(node) => node.path === "/secret/shared/ok.md",
			)!._id;
			await ctx.db.patch("files_nodes", okId, {
				contentType: "image/png",
				textKind: null,
				collaborationEnabled: null,
				yjsSnapshotId: null,
			});
		});
		expect(
			await post(t, "/api/v1/files/write", guestCredential, {
				path: "/secret/shared/ok.md",
				content: "# Replaced",
				overwrite: "replace",
			}),
		).toMatchObject({ status: 200 });
		expect(await post(t, "/api/v1/files/read", guestCredential, { path: "/secret/shared/ok.md" })).toMatchObject({
			status: 200,
			body: expect.stringContaining("Replaced"),
		});
		// The upload door checks the shared folder too, not the root.
		expect(
			await post(t, "/api/v1/files/upload-urls", guestCredential, {
				files: [{ path: "/secret/shared/new.png", contentType: "image/png", size: 4 }],
			}),
		).toMatchObject({ status: 200, body: { files: [{ path: "/secret/shared/new.png" }] } });
	});

	test("a guest key cannot write next to it", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const f = await seed_hidden_folder(t);
		const guestCredential = await seed_guest(t, f);

		// Beside the shared folder, in the open root, and over an open file.
		for (const path of ["/secret/new.md", "/new.md", "/b.md"]) {
			expect(await post(t, "/api/v1/files/write", guestCredential, { path, content: "# Guest" }), path).toEqual({
				status: 403,
				body: { message: "Permission denied", errorCode: "permission_denied" },
			});
		}
		expect(
			await post(t, "/api/v1/files/upload-urls", guestCredential, {
				files: [{ path: "/new.md", contentType: "text/markdown;charset=utf-8", size: 6 }],
			}),
		).toMatchObject({ status: 403 });
	});

	test("files stat answers found, locked, missing, and denied the same way files list does", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		const paths = [
			"/b.md",
			"/box/team/hidden.md",
			"/secret",
			"/secret/h01.md",
			"/secret/nope.md",
			"/secret/shared/ok.md",
			"/missing.md",
			"/notes/x/y.md",
		];

		expect(await post(t, "/api/v1/files/stat", f.memberCredential, { paths })).toMatchObject({
			status: 200,
			body: {
				items: [
					{ path: "/b.md", status: "found", item: { kind: "file", locked: false } },
					{
						path: "/box/team/hidden.md",
						status: "found",
						item: { kind: "file", locked: true, status: null, revision: null, editableText: null },
					},
					{
						path: "/secret",
						status: "found",
						item: { kind: "folder", locked: true, revision: null, editableText: null },
					},
					// Inside a locked folder, a file that exists and one that does not answer the same.
					{ path: "/secret/h01.md", status: "denied" },
					{ path: "/secret/nope.md", status: "denied" },
					{ path: "/secret/shared/ok.md", status: "found", item: { locked: false } },
					{ path: "/missing.md", status: "missing" },
					{ path: "/notes/x/y.md", status: "missing" },
				],
			},
		});
		// Control: the owner opens the file inside the locked folder.
		expect(await post(t, "/api/v1/files/stat", f.ownerCredential, { paths: ["/secret/h01.md"] })).toMatchObject({
			status: 200,
			body: { items: [{ path: "/secret/h01.md", status: "found", item: { locked: false } }] },
		});
	});

	test("files stat has the revision that a conditional write needs", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const f = await seed_hidden_folder(t);
		const write = async (content: string, expectedRevision?: string) =>
			(await post(t, "/api/v1/files/write", f.ownerCredential, { path: "/notes/plan.md", content, expectedRevision }))
				.body as { revision?: string; errorCode?: string };
		const read_revision = async () =>
			(
				(await post(t, "/api/v1/files/stat", f.ownerCredential, { paths: ["/notes/plan.md"] })).body as {
					items: Array<{ item: { revision: string } }>;
				}
			).items[0]!.item.revision;

		const { revision: first } = await write("# One\n");
		expect(await read_revision()).toBe(first);
		const { revision: second } = await write("# Two\n", await read_revision());
		expect(await read_revision()).toBe(second);
		expect(second).not.toBe(first);
		expect((await write("# Three\n", first)).errorCode).toBe("file_changed");
	});

	test("files stat refuses an overlong raw path before any path lookup", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		let pathCalls = 0;
		test_spy_handler(get_paths, async (handler, ctx, args) => {
			pathCalls++;
			return await handler(ctx, args);
		});
		// The second path normalizes to /notes, but the request check comes first.
		for (const rawPath of [`/${"a".repeat(4096)}`, `${"/".repeat(4092)}notes`]) {
			const result = await post(t, "/api/v1/files/stat", f.memberCredential, {
				paths: ["/notes", rawPath, "/missing"],
			});
			expect.soft(result.status, "an overlong raw path refuses the whole batch").toBe(400);
			expect.soft(result.body).toEqual({
				message: "Paths can have at most 1,024 characters.",
				errorCode: "invalid_input",
				path: rawPath,
			});
		}
		expect.soft(pathCalls, "overlong batches make no path query").toBe(0);
		expect(await post(t, "/api/v1/files/stat", f.memberCredential, { paths: ["/notes"] })).toMatchObject({
			status: 200,
			body: { items: [{ path: "/notes", status: "found" }] },
		});
		expect(pathCalls, "a valid batch reaches the path query").toBe(1);
	});

	test("files stat keeps the 4,096-character request allowance and normalizes valid paths", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		const paths = [`/${"a".repeat(4095)}`, `/${"é".repeat(4095)}`];
		expect(paths.every((path) => path.length === 4096)).toBe(true);
		expect(files_get_utf8_byte_size(paths[1]!)).toBeGreaterThan(4096);
		expect(await post(t, "/api/v1/files/stat", f.memberCredential, { paths: ["//notes///", ...paths] })).toMatchObject({
			status: 200,
			body: {
				items: [{ path: "/notes", status: "found" }, ...paths.map((path) => ({ path, status: "missing" }))],
			},
		});
	});

	test("files mkdir creates nested folders like mkdir -p, and a refusal rolls back the whole batch", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		const stat = async (paths: string[]) =>
			(
				(await post(t, "/api/v1/files/stat", f.memberCredential, { paths })).body as {
					items: Array<{ status: string }>;
				}
			).items.map((item) => item.status);

		// A locked folder in a readable folder already shows as a locked row, so it is an existing folder.
		expect(
			await post(t, "/api/v1/files/mkdir", f.memberCredential, { paths: ["/notes/a/b", "/notes", "/secret"] }),
		).toMatchObject({
			status: 200,
			body: {
				items: [
					{ path: "/notes/a/b", created: true },
					{ path: "/notes", created: false },
					{ path: "/secret", nodeId: f.secretId, created: false },
				],
			},
		});
		expect(await stat(["/notes/a", "/notes/a/b"])).toEqual(["found", "found"]);

		// The second path is refused, so the first one is not created either.
		expect(await post(t, "/api/v1/files/mkdir", f.memberCredential, { paths: ["/notes/c", "/secret/new"] })).toEqual({
			status: 403,
			body: { message: "Permission denied", errorCode: "permission_denied", path: "/secret/new" },
		});
		expect(await stat(["/notes/c"])).toEqual(["missing"]);

		expect(await post(t, "/api/v1/files/mkdir", f.memberCredential, { paths: ["/b.md"] })).toEqual({
			status: 409,
			body: {
				message: "A file already exists at this path. Pick another path.",
				errorCode: "file_exists",
				path: "/b.md",
			},
		});
		expect(await post(t, "/api/v1/files/mkdir", f.memberCredential, { paths: ["/b.md/x"] })).toEqual({
			status: 409,
			body: {
				message: "A file is in the way on this path. Rename or move it, or pick another path.",
				errorCode: "conflict",
				path: "/b.md/x",
			},
		});
	});

	test("files delete names the missing requestId before starting work", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		let deleteCalls = 0;
		test_spy_handler(delete_paths, async (handler, ctx, args) => {
			deleteCalls++;
			return await handler(ctx, args);
		});

		expect(await post(t, "/api/v1/files/delete", f.memberCredential, { paths: ["/b.md"] })).toEqual({
			status: 400,
			body: {
				message:
					"requestId is required. Use a unique ID for each new delete. If unsure, check the files and Trash first.",
				errorCode: "invalid_input",
			},
		});
		for (const requestId of [null, 1, "", "x".repeat(65)]) {
			expect(await post(t, "/api/v1/files/delete", f.memberCredential, { paths: ["/b.md"], requestId })).toEqual({
				status: 400,
				body: { message: "Request body validation failed", errorCode: "invalid_input" },
			});
		}
		expect(deleteCalls, "invalid requests never start the delete mutation").toBe(0);
		expect(await post(t, "/api/v1/files/stat", f.memberCredential, { paths: ["/b.md"] })).toMatchObject({
			body: { items: [{ status: "found" }] },
		});
		expect(
			await post(t, "/api/v1/files/delete", f.memberCredential, { paths: ["/missing.md"], requestId: "valid" }),
		).toMatchObject({ status: 200, body: { refused: [{ path: "/missing.md", message: "Not found" }] } });
		expect(deleteCalls, "a valid request reaches the delete mutation").toBe(1);
		expectTypeOf<api_schemas_Main["/api/v1/files/delete"]["POST"]["body"]["requestId"]>().toEqualTypeOf<string>();
	});

	test("files delete keeps each path's own reason when every path is refused", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		for (const path of ["/ro-a.md", "/ro-b.md"]) {
			const nodeId = await seed_markdown_file({ t, ...f.db, path, committedMarkdown: "# read-only" });
			await t.run((ctx) =>
				ctx.db.patch("files_nodes", nodeId, { readOnly: true, readOnlyDecisionId: crypto.randomUUID() }),
			);
		}

		expect(
			await post(t, "/api/v1/files/delete", f.memberCredential, {
				paths: ["/ro-a.md", "/ro-b.md", "/missing.md"],
				requestId: "all-refused",
			}),
		).toEqual({
			status: 200,
			body: {
				jobId: null,
				isDone: true,
				refused: [
					{ path: "/missing.md", message: "Not found", errorCode: "not_found" },
					// Not the general "None of these items can be archived…" message.
					{
						path: "/ro-a.md",
						message: "This item is Read-only. Turn off Read-only in its Properties, then try again.",
						errorCode: "read_only",
					},
					{
						path: "/ro-b.md",
						message: "This item is Read-only. Turn off Read-only in its Properties, then try again.",
						errorCode: "read_only",
					},
				],
			},
		});
	});

	test("files delete keeps each path's own reason when the job's check refuses every folder", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		// A restricted folder inside, which the member cannot change, sends the delete to the job's check
		// walk. Only that walk refuses each named folder.
		for (const folder of ["/dir-a", "/dir-b"]) {
			const keptId = await seed_markdown_file({ t, ...f.db, path: `${folder}/kept.md`, committedMarkdown: "# kept" });
			const fileId = await seed_markdown_file({ t, ...f.db, path: `${folder}/locked/z.md`, committedMarkdown: "# z" });
			await t.run(async (ctx) => {
				const folderId = (await ctx.db.get("files_nodes", keptId))!.parentId;
				const lockedId = (await ctx.db.get("files_nodes", fileId))!.parentId as Id<"files_nodes">;
				await ctx.db.patch("files_nodes", fileId, { restrictedScopeNodeId: lockedId });
				// The helper puts a new parent folder at the root, so move it under the named folder.
				await ctx.db.patch("files_nodes", lockedId, {
					parentId: folderId,
					restrictedScopeNodeId: lockedId,
					isRestrictedScopeRoot: true,
					parentScopeNodeId: null,
				});
			});
		}
		const deleteRefused = async (paths: string[]) => {
			// No job starts, so nothing is saved and the request id can be used again.
			const response = await post(t, "/api/v1/files/delete", f.memberCredential, { paths, requestId: "refused" });
			expect(response).toMatchObject({ status: 200, body: { jobId: null, isDone: true } });
			return (response.body as { refused: Array<{ path: string; message: string }> }).refused;
		};

		// Each path alone gets its own reason. Nothing is archived, so the paths can be asked again together.
		const alone = [...(await deleteRefused(["/dir-a"])), ...(await deleteRefused(["/dir-b"]))];
		expect(alone[0]!.message).not.toContain("None of these items");
		expect(await deleteRefused(["/dir-a", "/dir-b"])).toEqual(alone);
	});

	test("files delete archives what it can and refuses locked and missing paths alone", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		const readOnlyId = await seed_markdown_file({ t, ...f.db, path: "/ro.md", committedMarkdown: "# read-only" });
		await t.run((ctx) =>
			ctx.db.patch("files_nodes", readOnlyId, { readOnly: true, readOnlyDecisionId: crypto.randomUUID() }),
		);

		const body = {
			paths: ["/b.md", "/box/team/hidden.md", "/secret/h01.md", "/secret/nope.md", "/missing.md", "/ro.md"],
			requestId: "mixed",
		};
		const first = await post(t, "/api/v1/files/delete", f.memberCredential, body);
		expect(first).toEqual({
			status: 200,
			body: {
				// A delete from a key keeps its job, so a retry with the same request id finds it.
				jobId: expect.any(String),
				isDone: true,
				refused: [
					// A locked file, and a file that exists or not inside a locked folder, answer the same.
					{ path: "/box/team/hidden.md", message: "Permission denied", errorCode: "permission_denied" },
					{ path: "/secret/h01.md", message: "Permission denied", errorCode: "permission_denied" },
					{ path: "/secret/nope.md", message: "Permission denied", errorCode: "permission_denied" },
					{ path: "/missing.md", message: "Not found", errorCode: "not_found" },
					{
						path: "/ro.md",
						message: "This item is Read-only. Turn off Read-only in its Properties, then try again.",
						errorCode: "read_only",
					},
				],
			},
		});
		const deleted = first.body as { jobId: Id<"activities">; refused: Array<{ path: string; message: string }> };
		// The saved job keeps early refusals and lists the inline Read-only refusal only once.
		expect(await post(t, "/api/v1/files/jobs/get", f.memberCredential, { jobId: deleted.jobId })).toMatchObject({
			status: 200,
			body: { refused: deleted.refused },
		});
		expect(
			await post(t, "/api/v1/files/stat", f.ownerCredential, { paths: ["/b.md", "/box/team/hidden.md"] }),
		).toMatchObject({
			body: { items: [{ status: "missing" }, { status: "found" }] },
		});

		// A new file takes the deleted path. A retry answers like the first call and must not delete it.
		await seed_markdown_file({ t, ...f.db, path: "/b.md", committedMarkdown: "# new" });
		expect(await post(t, "/api/v1/files/delete", f.memberCredential, body)).toEqual(first);
		expect(await post(t, "/api/v1/files/stat", f.ownerCredential, { paths: ["/b.md"] })).toMatchObject({
			body: { items: [{ status: "found" }] },
		});
		expect(await post(t, "/api/v1/files/delete", f.memberCredential, { ...body, paths: ["/b.md"] })).toEqual({
			status: 409,
			body: {
				message:
					"This requestId belongs to another request. Check the original job, files and Trash before starting a new one.",
				errorCode: "request_id_reused",
			},
		});
	});

	test("files delete stays inside the Convex call limit at the largest batch", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		const paths = Array.from({ length: 200 }, (_, index) => `/bulk-${String(index).padStart(3, "0")}`);
		await t.run(async (ctx) => {
			for (const path of paths) {
				const name = path.slice(1);
				await ctx.db.insert("files_nodes", {
					...test_mocks.files.base(),
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					createdBy: f.db.userId,
					updatedBy: f.db.userId,
					parentId: files_ROOT_ID,
					name,
					sortName: files_sort_text_key(name),
					kind: "folder",
					path,
					treePath: `${path}/`,
					pathDepth: 1,
				});
			}
		});
		const queries: number[] = [];
		test_spy_handler(delete_paths, async (handler, ctx, args) => {
			const result = await handler(ctx, args);
			queries.push((await ctx.meta.getTransactionMetrics()).databaseQueries.used);
			return result;
		});

		// A member, not the owner, so every path pays the full access check.
		expect((await post(t, "/api/v1/files/delete", f.memberCredential, { paths, requestId: "bulk" })).status).toBe(200);
		expect(queries).toHaveLength(1);
		expect(queries[0]).toBeLessThan(4096 * 0.8);
	});

	test("a guest key makes folders only inside the folder shared with the guest", async () => {
		const t = test_convex();
		const f = await seed_hidden_folder(t);
		const guestCredential = await seed_guest(t, f);

		expect(await post(t, "/api/v1/files/mkdir", guestCredential, { paths: ["/secret/shared/new/deep"] })).toMatchObject(
			{ status: 200, body: { items: [{ path: "/secret/shared/new/deep", created: true }] } },
		);
		for (const path of ["/new", "/secret/other"]) {
			expect(await post(t, "/api/v1/files/mkdir", guestCredential, { paths: [path] }), path).toEqual({
				status: 403,
				body: { message: "Permission denied", errorCode: "permission_denied", path },
			});
		}
	});

	describe("files move and copy", () => {
		beforeEach(() => {
			// Fake timers and storage, so the transfer job's scheduled steps and copy workers can run here.
			mock_transfer_storage();
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		async function create_key(args: {
			asUser: ReturnType<ReturnType<typeof test_convex>["withIdentity"]>;
			membershipId: Id<"organizations_workspaces_users">;
			scopes: FunctionArgs<typeof api.public_api.api_credential_create>["scopes"];
		}) {
			// Key creation has a small rate bucket. Let it refill first.
			vi.advanceTimersByTime(60_000);
			const created = await args.asUser.mutation(api.public_api.api_credential_create, {
				serviceAccountId: null,
				membershipId: args.membershipId,
				name: `Organizer ${args.scopes.join(" ")}`,
				scopes: args.scopes,
			});
			if (created._nay) throw new Error(created._nay.message);
			return created._yay;
		}

		async function get_activity(t: ReturnType<typeof test_convex>, jobId: string) {
			return await t.run((ctx) => ctx.db.get("activities", jobId as Id<"activities">));
		}

		async function finish_move(t: ReturnType<typeof test_convex>, jobId: string) {
			const activity = (await get_activity(t, jobId))!;
			if (activity.source.kind !== "files_transfer_run") throw new Error("Not a transfer job");
			await test_finish_transfer_run(t, activity.source.id);
		}

		// Copy writes each file on a queued worker that the mocked Workpool never runs, so run each one here.
		async function finish_copy(t: ReturnType<typeof test_convex>, jobId: string) {
			for (let step = 0; step < 300; step++) {
				const activity = (await get_activity(t, jobId))!;
				if (activity.source.kind !== "files_transfer_run") throw new Error("Not a transfer job");
				if (!["queued", "running", "stopping"].includes(activity.status)) return;
				const runId = activity.source.id;
				const working = await t.run((ctx) =>
					ctx.db
						.query("files_transfer_items")
						.withIndex("by_run_order", (q) => q.eq("runId", runId))
						.filter((q) => q.neq(q.field("workId"), null))
						.first(),
				);
				if (!working) {
					await t.mutation(internal.files_transfer.advance, { runId });
					continue;
				}
				await t.action(internal.files_nodes_content.copy_transfer_file, {
					itemId: working._id,
					attempt: working.attempt,
				});
				await t.mutation(internal.files_transfer.handle_copy_complete, {
					workId: working.workId!,
					context: { itemId: working._id, attempt: working.attempt },
					result: { kind: "success", returnValue: null },
				});
			}
			throw new Error("Copy did not finish");
		}

		test("files move moves what it can, refuses missing and locked paths alone, and retries safely", async () => {
			const t = test_convex();
			const f = await seed_hidden_folder(t);
			await t.run(async (ctx) => {
				const credential = (await ctx.db.query("api_credentials").collect()).find(
					(key) => key.userId === f.memberUserId,
				)!;
				await ctx.db.patch("api_credentials", credential._id, { scopes: [...credential.scopes, "files:read-only"] });
			});
			expect((await post(t, "/api/v1/files/mkdir", f.memberCredential, { paths: ["/dest"] })).status).toBe(200);
			// A folder may end with "/", like in `mv`.
			const body = {
				from: ["/b.md", "/notes/", "/box/team/hidden.md", "/missing.md"],
				to: "/dest",
				requestId: "move-1",
			};
			const refused = [
				{ path: "/box/team/hidden.md", message: "Permission denied", errorCode: "permission_denied" },
				{ path: "/missing.md", message: "Not found", errorCode: "not_found" },
			];

			const started = await post(t, "/api/v1/files/move", f.memberCredential, body);
			expect(started).toEqual({ status: 200, body: { jobId: expect.any(String), isDone: false, refused } });
			const { jobId } = started.body as { jobId: string };
			const run = await t.run((ctx) => ctx.db.query("files_transfer_runs").first());
			expect(run?.origin).toMatchObject({
				kind: "api",
				inputHash: await crypto_sha256_hex(JSON.stringify(["move", body.from, body.to, "error"])),
			});
			// One transfer at a time per person and workspace. The answer does not name the other job.
			expect(
				await post(t, "/api/v1/files/move", f.memberCredential, { from: ["/b.md"], to: "/notes", requestId: "move-2" }),
			).toEqual({
				status: 409,
				body: {
					message: "A transfer is already running in this workspace. Wait for it to finish, then try again.",
					errorCode: "transfer_busy",
				},
			});

			await finish_move(t, jobId);
			expect(await post(t, "/api/v1/files/jobs/get", f.memberCredential, { jobId })).toEqual({
				status: 200,
				body: {
					jobId,
					kind: "move",
					status: "succeeded",
					progress: expect.objectContaining({ completed: 2, failed: 0 }),
					errorMessage: null,
					refused,
					renamed: [],
					refusedCursor: null,
				},
			});
			expect(
				await post(t, "/api/v1/files/stat", f.memberCredential, { paths: ["/dest/b.md", "/dest/notes", "/b.md"] }),
			).toMatchObject({ body: { items: [{ status: "found" }, { status: "found" }, { status: "missing" }] } });

			// The `from` paths are gone now, so a retry must find the job by its request id first.
			expect(await post(t, "/api/v1/files/move", f.memberCredential, body)).toEqual({
				status: 200,
				body: { jobId, isDone: true, refused },
			});
			expect(await post(t, "/api/v1/files/move", f.memberCredential, { ...body, force: false })).toEqual({
				status: 200,
				body: { jobId, isDone: true, refused },
			});
			expect(await post(t, "/api/v1/files/move", f.memberCredential, { ...body, force: true })).toEqual({
				status: 409,
				body: {
					message:
						"This requestId belongs to another request. Check the original job, files and Trash before starting a new one.",
					errorCode: "request_id_reused",
				},
			});
			expect(await post(t, "/api/v1/files/move", f.memberCredential, { ...body, to: "/notes" })).toEqual({
				status: 409,
				body: {
					message:
						"This requestId belongs to another request. Check the original job, files and Trash before starting a new one.",
					errorCode: "request_id_reused",
				},
			});
			// Another key of the same person cannot read this job.
			const otherKey = await create_key({
				asUser: t.withIdentity({
					issuer: "https://clerk.test",
					subject: "list-hidden-member",
					external_id: f.memberUserId,
				}),
				membershipId: f.memberMembershipId,
				scopes: ["files:list"],
			});
			expect(await post(t, "/api/v1/files/jobs/get", otherKey.credential, { jobId })).toEqual({
				status: 404,
				body: { message: "Job not found", errorCode: "not_found" },
			});
		});

		test("files move renames one path and needs the folder above `to`", async () => {
			const t = test_convex();
			const f = await seed_hidden_folder(t);

			const renamed = await post(t, "/api/v1/files/move", f.memberCredential, {
				from: ["/b.md"],
				to: "/notes/renamed.md",
				requestId: "rename-1",
			});
			expect(renamed).toMatchObject({ status: 200, body: { refused: [] } });
			await finish_move(t, (renamed.body as { jobId: string }).jobId);
			expect(await post(t, "/api/v1/files/stat", f.memberCredential, { paths: ["/notes/renamed.md"] })).toMatchObject({
				body: { items: [{ status: "found" }] },
			});

			// A missing `to` names the one item. With two paths it would be ambiguous, even when one is refused.
			expect(
				await post(t, "/api/v1/files/move", f.memberCredential, {
					from: ["/notes/renamed.md", "/missing.md"],
					to: "/new-name.md",
					requestId: "rename-2",
				}),
			).toEqual({
				status: 400,
				body: {
					message: "To move or copy several paths, `to` must be an existing folder.",
					errorCode: "invalid_input",
					path: "/new-name.md",
				},
			});
			expect(
				await post(t, "/api/v1/files/move", f.memberCredential, {
					from: ["/notes/renamed.md"],
					to: "/nope/renamed.md",
					requestId: "rename-3",
				}),
			).toEqual({
				status: 409,
				body: {
					message: "The folder above `to` does not exist. Make it with files/mkdir, then try again.",
					errorCode: "conflict",
					path: "/nope/renamed.md",
				},
			});
			// Like `mv`, a trailing "/" says `to` must be an existing folder. It never turns into a rename.
			expect(
				await post(t, "/api/v1/files/move", f.memberCredential, {
					from: ["/notes/renamed.md"],
					to: "/archive/",
					requestId: "rename-5",
				}),
			).toEqual({
				status: 409,
				body: {
					message: '`to` ends with "/", so it must be an existing folder.',
					errorCode: "conflict",
					path: "/archive/",
				},
			});
			// A trailing "/" on a `from` path refuses a file, like `mv file.md/ dest`.
			expect(
				await post(t, "/api/v1/files/move", f.memberCredential, {
					from: ["/notes/renamed.md/"],
					to: "/notes/other.md",
					requestId: "rename-7",
				}),
			).toEqual({
				status: 200,
				body: {
					jobId: null,
					isDone: true,
					refused: [{ path: "/notes/renamed.md/", message: "Not a folder", errorCode: "conflict" }],
				},
			});
			// The API never renames on its own, so a new name must already be clean.
			expect(
				await post(t, "/api/v1/files/move", f.memberCredential, {
					from: ["/notes/renamed.md"],
					to: "/notes/My Draft.md",
					requestId: "rename-6",
				}),
			).toMatchObject({ status: 400, body: { message: expect.stringContaining('Try "my-draft.md"') } });
			// Writing into a locked folder answers the same as for any locked path.
			expect(
				await post(t, "/api/v1/files/move", f.memberCredential, {
					from: ["/notes/renamed.md"],
					to: "/secret",
					requestId: "rename-4",
				}),
			).toEqual({
				status: 403,
				body: { message: "Permission denied", errorCode: "permission_denied", path: "/secret" },
			});
		});

		test("folder copy reports a moved child and keeps its other output", async () => {
			const t = test_convex();
			const f = await seed_hidden_folder(t);
			expect(
				(
					await post(t, "/api/v1/files/mkdir", f.memberCredential, {
						paths: ["/live", "/live/gone", "/live/gone/undiscovered", "/live/kept"],
					})
				).status,
			).toBe(200);
			const copy = await post(t, "/api/v1/files/copy", f.memberCredential, {
				from: ["/live"],
				to: "/notes/copied",
				requestId: "live-copy",
			});
			const { jobId } = copy.body as { jobId: string };
			const activity = await get_activity(t, jobId);
			if (activity?.source.kind !== "files_transfer_run") throw new Error("Expected Copy");
			const runId = activity.source.id;
			for (let step = 0; step < 10; step++) {
				await t.mutation(internal.files_transfer.advance, { runId });
				if ((await get_activity(t, jobId))?.progress?.discovered === 3) break;
			}
			expect((await get_activity(t, jobId))?.progress?.discovered).toBe(3);
			const move = await post(t, "/api/v1/files/move", f.ownerCredential, {
				from: ["/live/gone"],
				to: "/notes",
				requestId: "move-child",
			});
			await finish_move(t, (move.body as { jobId: string }).jobId);
			await finish_copy(t, jobId);
			expect(await post(t, "/api/v1/files/jobs/get", f.memberCredential, { jobId })).toMatchObject({
				body: {
					status: "partial",
					progress: { failed: 1, completed: 2, total: null },
					refused: [{ path: "/live/gone", message: "Source moved", errorCode: "conflict" }],
				},
			});
			expect(
				await post(t, "/api/v1/files/stat", f.memberCredential, {
					paths: ["/notes/copied/kept", "/notes/copied/gone"],
				}),
			).toMatchObject({
				body: { items: [{ status: "found" }, { status: "missing" }] },
			});
		});

		test("files copy skips the items the key cannot open and pages them", async () => {
			const t = test_convex();
			const f = await seed_hidden_folder(t);
			// The member can open `/box/team`, but not `hidden.md` in it.
			// A folder child copies with no file bytes, which this test does not need.
			expect((await post(t, "/api/v1/files/mkdir", f.memberCredential, { paths: ["/box/team/sub"] })).status).toBe(200);

			const started = await post(t, "/api/v1/files/copy", f.memberCredential, {
				from: ["/box/team"],
				to: "/notes/mix-copy",
				requestId: "copy-1",
			});
			expect(started).toMatchObject({ status: 200, body: { refused: [] } });
			const { jobId } = started.body as { jobId: string };
			await finish_copy(t, jobId);

			// The locked file is skipped like `cp -r` does. Its name shows, like a locked row in its folder.
			const first = await post(t, "/api/v1/files/jobs/get", f.memberCredential, { jobId });
			expect(first).toMatchObject({
				status: 200,
				body: { kind: "copy", status: "succeeded", refused: [], refusedCursor: "denied:-1" },
			});
			expect(await post(t, "/api/v1/files/jobs/get", f.memberCredential, { jobId, cursor: "denied:-1" })).toMatchObject(
				{
					status: 200,
					body: { refused: [{ path: "/box/team/hidden.md", message: "Permission denied" }], refusedCursor: null },
				},
			);
			expect(
				await post(t, "/api/v1/files/stat", f.memberCredential, {
					paths: ["/notes/mix-copy/sub", "/notes/mix-copy/hidden.md", "/box/team/sub"],
				}),
			).toMatchObject({ body: { items: [{ status: "found" }, { status: "missing" }, { status: "found" }] } });

			// A copy reads and writes bytes, so a key without download cannot copy.
			const writeOnly = await create_key({
				asUser: f.asOwner,
				membershipId: f.db.membershipId,
				scopes: ["files:list", "files:read", "files:write"],
			});
			expect(
				await post(t, "/api/v1/files/copy", writeOnly.credential, {
					from: ["/b.md"],
					to: "/notes",
					requestId: "copy-2",
				}),
			).toEqual({
				status: 403,
				body: {
					message: "Copy needs an API key with the files:read and files:download scopes.",
					errorCode: "permission_denied",
				},
			});
		});

		test("an API move needs files:permissions to cross a restricted folder boundary", async () => {
			const t = test_convex();
			const f = await seed_hidden_folder(t);
			const folders = (await post(t, "/api/v1/files/mkdir", f.ownerCredential, { paths: ["/team"] })).body as {
				items: Array<{ nodeId: Id<"files_nodes"> }>;
			};
			const [teamId] = folders.items.map((item) => item.nodeId);
			// Mark `/team` as an Add people root.
			await t.run((ctx) =>
				ctx.db.patch("files_nodes", teamId!, { extendedScopeNodeId: teamId, parentExtendedScopeNodeId: null }),
			);
			let requestCount = 0;
			const move = async (credential: string, from: string[], to: string) => {
				const started = await post(t, "/api/v1/files/move", credential, {
					from,
					to,
					requestId: `scope-${++requestCount}`,
				});
				expect(started.status, to).toBe(200);
				const { jobId } = started.body as { jobId: string };
				await finish_move(t, jobId);
				return (await post(t, "/api/v1/files/jobs/get", credential, { jobId })).body;
			};
			// The owner passes every app check, so only the key's scopes can refuse here.
			const writer = await create_key({
				asUser: f.asOwner,
				membershipId: f.db.membershipId,
				scopes: ["files:list", "files:write"],
			});

			expect(await move(writer.credential, ["/notes"], "/team")).toMatchObject({
				status: "succeeded",
				refused: [],
			});
			expect(
				await post(t, "/api/v1/files/stat", f.ownerCredential, { paths: ["/team/notes", "/notes"] }),
			).toMatchObject({ body: { items: [{ status: "found" }, { status: "missing" }] } });
			expect(await move(writer.credential, ["/team/notes"], "/secret")).toMatchObject({
				status: "failed",
				refused: [
					{
						path: "/team/notes",
						message:
							'Moving "notes" into or out of a restricted folder changes who can open it. That needs an API key with the files:permissions scope.',
					},
				],
			});
			expect(await post(t, "/api/v1/files/stat", f.ownerCredential, { paths: ["/team/notes"] })).toMatchObject({
				body: { items: [{ status: "found" }] },
			});

			// A key with the scope can move the item into `/secret`.
			const sharer = await create_key({
				asUser: f.asOwner,
				membershipId: f.db.membershipId,
				scopes: ["files:list", "files:write", "files:permissions"],
			});
			expect(await move(sharer.credential, ["/team/notes"], "/secret")).toMatchObject({ status: "succeeded" });
		});

		test("a job stops at its next step once its key is revoked", async () => {
			const t = test_convex();
			const f = await seed_hidden_folder(t);
			expect((await post(t, "/api/v1/files/mkdir", f.ownerCredential, { paths: ["/dest"] })).status).toBe(200);
			const revoke = (credentialId: Id<"api_credentials">) =>
				t.run((ctx) => ctx.db.patch("api_credentials", credentialId, { revokedAt: Date.now() }));

			// A copy has no Move steps, so the transfer job step must stop it.
			const copier = await create_key({
				asUser: f.asOwner,
				membershipId: f.db.membershipId,
				scopes: ["files:list", "files:read", "files:download", "files:write"],
			});
			const copy = await post(t, "/api/v1/files/copy", copier.credential, {
				from: ["/notes"],
				to: "/dest",
				requestId: "revoke-copy",
			});
			expect(copy.status).toBe(200);
			await revoke(copier.credentialId);
			await finish_copy(t, (copy.body as { jobId: string }).jobId);
			expect(await get_activity(t, (copy.body as { jobId: string }).jobId), "copy").toMatchObject({ status: "failed" });

			// Revoke a move only after its Move steps began, so the Move step must stop it. Keep each Move
			// step separate, so the move is not published in the same step that starts it.
			const overlay = await import("../server/files-pending-overlay.ts");
			vi.spyOn(overlay, "files_pending_overlay_db_can_join_step").mockResolvedValue(false);
			const mover = await create_key({
				asUser: f.asOwner,
				membershipId: f.db.membershipId,
				scopes: ["files:list", "files:write"],
			});
			const move = await post(t, "/api/v1/files/move", mover.credential, {
				from: ["/b.md"],
				to: "/dest",
				requestId: "revoke-move",
			});
			const moveActivity = (await get_activity(t, (move.body as { jobId: string }).jobId))!;
			if (moveActivity.source.kind !== "files_transfer_run") throw new Error("Not a transfer job");
			const runId = moveActivity.source.id;
			const get_cohort = () =>
				t.run((ctx) =>
					ctx.db
						.query("files_move_cohorts")
						.withIndex("by_origin_run", (q) => q.eq("origin.kind", "transfer").eq("origin.runId", runId))
						.first(),
				);
			for (let step = 0; step < 20 && !(await get_cohort()); step++) {
				await t.mutation(internal.files_transfer.advance, { runId });
			}
			expect(await get_cohort()).toMatchObject({ publishedAt: null });
			await revoke(mover.credentialId);
			await test_finish_transfer_run(t, runId);
			expect(await get_activity(t, moveActivity._id), "move").toMatchObject({ status: "failed" });
			expect(
				await post(t, "/api/v1/files/stat", f.ownerCredential, {
					paths: ["/notes", "/dest/notes", "/b.md", "/dest/b.md"],
				}),
			).toMatchObject({
				body: { items: [{ status: "found" }, { status: "missing" }, { status: "found" }, { status: "missing" }] },
			});
		});

		test("a job stops with the reason where an app job would wait for a choice", async () => {
			const t = test_convex();
			const f = await seed_hidden_folder(t);
			expect((await post(t, "/api/v1/files/mkdir", f.ownerCredential, { paths: ["/dest"] })).status).toBe(200);
			const notes = await t.run((ctx) =>
				ctx.db
					.query("files_nodes")
					.filter((q) => q.eq(q.field("path"), "/notes"))
					.first(),
			);
			const copier = await create_key({
				asUser: f.asOwner,
				membershipId: f.db.membershipId,
				scopes: ["files:list", "files:read", "files:download", "files:write"],
			});
			const copy = await post(t, "/api/v1/files/copy", copier.credential, {
				from: ["/notes"],
				to: "/dest",
				requestId: "source-changed",
			});
			const { jobId } = copy.body as { jobId: string };
			const activity = (await get_activity(t, jobId))!;
			if (activity.source.kind !== "files_transfer_run") throw new Error("Not a transfer job");
			const runId = activity.source.id;

			// Let the copy plan first, so it has read the source. Then rename the source in the app.
			for (
				let step = 0;
				step < 20 && (await t.run((ctx) => ctx.db.get("files_transfer_runs", runId)))!.step !== "apply";
				step++
			) {
				await t.mutation(internal.files_transfer.advance, { runId });
			}
			expect(
				(await test_rename_node(t, f.asOwner, { membershipId: f.db.membershipId, nodeId: notes!._id, path: "renamed" }))
					._nay,
			).toBeUndefined();

			await finish_copy(t, jobId);
			expect(await post(t, "/api/v1/files/jobs/get", copier.credential, { jobId })).toMatchObject({
				status: 200,
				body: { status: "failed", errorMessage: "Source changed" },
			});
			expect(await post(t, "/api/v1/files/stat", f.ownerCredential, { paths: ["/dest/notes"] })).toMatchObject({
				body: { items: [{ status: "missing" }] },
			});
		});

		describe("a key bound to a service account", () => {
			// The owner creates every account key, and the owner passes every app check. So each refusal
			// below comes from the account's own grants, never from the person behind the key.
			async function create_account_key(args: {
				f: Awaited<ReturnType<typeof seed_hidden_folder>>;
				grants: Array<Pick<FunctionArgs<typeof api.access_control.set_service_account_grant>, "resource" | "level">>;
				scopes: FunctionArgs<typeof api.public_api.api_credential_create>["scopes"];
			}) {
				const { f } = args;
				const account = await f.asOwner.mutation(api.access_control.create_service_account, {
					membershipId: f.db.membershipId,
					name: "Organizer bot",
				});
				if (account._nay) throw new Error(account._nay.message);
				const { serviceAccountId } = account._yay;
				for (const grant of args.grants) {
					const granted = await f.asOwner.mutation(api.access_control.set_service_account_grant, {
						membershipId: f.db.membershipId,
						serviceAccountId,
						...grant,
					});
					if (granted._nay) throw new Error(granted._nay.message);
				}
				// Key creation has a small rate bucket. Let it refill first.
				vi.advanceTimersByTime(60_000);
				const key = await f.asOwner.mutation(api.public_api.api_credential_create, {
					membershipId: f.db.membershipId,
					serviceAccountId,
					name: "Organizer bot",
					scopes: args.scopes,
				});
				if (key._nay) throw new Error(key._nay.message);
				return { ...key._yay, serviceAccountId };
			}

			test("files delete archives only what the account may change", async () => {
				const t = test_convex();
				const f = await seed_hidden_folder(t);
				const key = await create_account_key({
					f,
					grants: [
						{ resource: { kind: "workspace" }, level: "read" },
						{ resource: { kind: "file", nodeId: f.secretId }, level: "write" },
					],
					scopes: ["files:list", "files:write"],
				});

				// The account reads `/b.md` but cannot change it.
				expect(
					await post(t, "/api/v1/files/delete", key.credential, {
						paths: ["/b.md", "/secret/h01.md"],
						requestId: "one",
					}),
				).toEqual({
					status: 200,
					body: {
						jobId: expect.any(String),
						isDone: true,
						refused: [{ path: "/b.md", message: "Permission denied", errorCode: "permission_denied" }],
					},
				});
				expect(
					await post(t, "/api/v1/files/stat", f.ownerCredential, { paths: ["/b.md", "/secret/h01.md"] }),
				).toMatchObject({ body: { items: [{ status: "found" }, { status: "missing" }] } });

				// Removing `/secret` changes the workspace root list. The account can only read that list.
				const rootDelete = { paths: ["/secret"], requestId: "two" };
				expect(await post(t, "/api/v1/files/delete", key.credential, rootDelete)).toEqual({
					status: 200,
					body: {
						jobId: null,
						isDone: true,
						refused: [{ path: "/secret", message: "Permission denied", errorCode: "permission_denied" }],
					},
				});

				// Control: the person behind the key may delete both.
				expect(
					await post(t, "/api/v1/files/delete", f.ownerCredential, { paths: ["/b.md", "/secret"], requestId: "three" }),
				).toMatchObject({ status: 200, body: { refused: [] } });
				await test_finish_archive_jobs(t);
				expect(
					await post(t, "/api/v1/files/stat", f.ownerCredential, { paths: ["/b.md", "/secret/shared/ok.md"] }),
				).toMatchObject({ body: { items: [{ status: "missing" }, { status: "missing" }] } });
			});

			test("files move needs the account's own write on the destination and manage to leave a restricted folder", async () => {
				const t = test_convex();
				const f = await seed_hidden_folder(t);
				const reader = await create_account_key({
					f,
					grants: [{ resource: { kind: "workspace" }, level: "read" }],
					scopes: ["files:list", "files:write"],
				});
				expect(
					await post(t, "/api/v1/files/move", reader.credential, {
						from: ["/b.md"],
						to: "/notes",
						requestId: "read-1",
					}),
				).toEqual({ status: 403, body: { message: "Permission denied", errorCode: "permission_denied" } });

				// Write on `/secret` lets the account change what is inside, but taking an item out changes who
				// can open it, which needs Can manage there.
				const writer = await create_account_key({
					f,
					grants: [
						{ resource: { kind: "workspace" }, level: "write" },
						{ resource: { kind: "file", nodeId: f.secretId }, level: "write" },
					],
					scopes: ["files:list", "files:write", "files:permissions"],
				});
				const moved = await post(t, "/api/v1/files/move", writer.credential, {
					from: ["/b.md", "/secret/h01.md"],
					to: "/notes",
					requestId: "write-1",
				});
				expect(moved.status).toBe(200);
				const { jobId } = moved.body as { jobId: string };
				await finish_move(t, jobId);
				expect(await post(t, "/api/v1/files/jobs/get", writer.credential, { jobId })).toMatchObject({
					status: 200,
					body: {
						status: "partial",
						refused: [
							{
								path: "/secret/h01.md",
								message: "You need Can manage on the shared folder to move this out of it.",
								errorCode: "permission_denied",
							},
						],
					},
				});
				expect(
					await post(t, "/api/v1/files/stat", f.ownerCredential, { paths: ["/notes/b.md", "/secret/h01.md"] }),
				).toMatchObject({ body: { items: [{ status: "found" }, { status: "found" }] } });

				// The account reads `/notes/b.md` but cannot change it, so the job refuses it alone.
				const inside = await create_account_key({
					f,
					grants: [
						{ resource: { kind: "workspace" }, level: "read" },
						{ resource: { kind: "file", nodeId: f.secretId }, level: "manage" },
					],
					scopes: ["files:list", "files:write", "files:permissions"],
				});
				const intoSecret = await post(t, "/api/v1/files/move", inside.credential, {
					from: ["/notes/b.md"],
					to: "/secret",
					requestId: "inside-1",
				});
				expect(intoSecret.status).toBe(200);
				const intoSecretJobId = (intoSecret.body as { jobId: string }).jobId;
				await finish_move(t, intoSecretJobId);
				expect(await post(t, "/api/v1/files/jobs/get", inside.credential, { jobId: intoSecretJobId })).toMatchObject({
					status: 200,
					body: { refused: [{ path: "/notes/b.md", message: "Permission denied", errorCode: "permission_denied" }] },
				});

				// Control: the person behind the key may move it out.
				const sharer = await create_key({
					asUser: f.asOwner,
					membershipId: f.db.membershipId,
					scopes: ["files:list", "files:write", "files:permissions"],
				});
				const ownerMove = await post(t, "/api/v1/files/move", sharer.credential, {
					from: ["/secret/h01.md"],
					to: "/notes",
					requestId: "owner-1",
				});
				await finish_move(t, (ownerMove.body as { jobId: string }).jobId);
				expect(await post(t, "/api/v1/files/stat", f.ownerCredential, { paths: ["/notes/h01.md"] })).toMatchObject({
					body: { items: [{ status: "found" }] },
				});
			});

			test("files copy skips the items the account cannot open", async () => {
				const t = test_convex();
				const f = await seed_hidden_folder(t);
				expect((await post(t, "/api/v1/files/mkdir", f.ownerCredential, { paths: ["/box/team/sub"] })).status).toBe(
					200,
				);
				// The account is added on `/box/team` too, so it can open the folder, but not `hidden.md` in it.
				const key = await create_account_key({
					f,
					grants: [
						{ resource: { kind: "workspace" }, level: "write" },
						{ resource: { kind: "file", nodeId: f.teamId }, level: "read" },
					],
					scopes: ["files:list", "files:read", "files:download", "files:write"],
				});

				const copy = async (credential: string, to: string) => {
					const started = await post(t, "/api/v1/files/copy", credential, { from: ["/box/team"], to, requestId: to });
					expect(started.status, to).toBe(200);
					const { jobId } = started.body as { jobId: string };
					await finish_copy(t, jobId);
					const job = await post(t, "/api/v1/files/jobs/get", credential, { jobId, cursor: "denied:-1" });
					return job.body as { progress: { skipped: number }; refused: Array<{ path: string; message: string }> };
				};
				expect(await copy(key.credential, "/notes/bot-copy")).toMatchObject({
					progress: { skipped: 1 },
					refused: [{ path: "/box/team/hidden.md", message: "Permission denied" }],
				});
				// Control: the person behind the key may open the locked file, so the copy does not skip it.
				// It copies no file bytes here, like the tests above.
				expect(await copy(f.ownerCredential, "/notes/owner-copy")).toMatchObject({
					progress: { skipped: 0 },
					refused: [],
				});
			});

			test("a job stops at its next step once its account is revoked", async () => {
				const t = test_convex();
				const f = await seed_hidden_folder(t);
				const key = await create_account_key({
					f,
					grants: [{ resource: { kind: "workspace" }, level: "write" }],
					scopes: ["files:list", "files:write"],
				});
				const move = await post(t, "/api/v1/files/move", key.credential, {
					from: ["/b.md"],
					to: "/notes",
					requestId: "revoke-account",
				});
				expect(move.status).toBe(200);
				expect(
					await f.asOwner.mutation(api.access_control.revoke_service_account, {
						membershipId: f.db.membershipId,
						serviceAccountId: key.serviceAccountId,
					}),
				).toEqual({ _yay: null });

				const { jobId } = move.body as { jobId: string };
				await finish_move(t, jobId);
				// The step gate stops it. Without the gate, a later access check would stop it with another message.
				expect(await get_activity(t, jobId)).toMatchObject({ status: "failed", errorMessage: "Permission denied" });
				expect(await post(t, "/api/v1/files/stat", f.ownerCredential, { paths: ["/b.md"] })).toMatchObject({
					body: { items: [{ status: "found" }] },
				});
			});
		});

		test("files move stays inside the Convex call limit at the largest batch", async () => {
			const t = test_convex();
			const f = await seed_hidden_folder(t);
			const from = Array.from({ length: 100 }, (_, index) => `/bulk-${String(index).padStart(3, "0")}`);
			await t.run(async (ctx) => {
				for (const path of ["/dest", ...from]) {
					const name = path.slice(1);
					await ctx.db.insert("files_nodes", {
						...test_mocks.files.base(),
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						createdBy: f.db.userId,
						updatedBy: f.db.userId,
						parentId: files_ROOT_ID,
						name,
						sortName: files_sort_text_key(name),
						kind: "folder",
						path,
						treePath: `${path}/`,
						pathDepth: 1,
					});
				}
			});
			const queries: number[] = [];
			test_spy_handler(transfer_paths, async (handler, ctx, args) => {
				const result = await handler(ctx, args);
				queries.push((await ctx.meta.getTransactionMetrics()).databaseQueries.used);
				return result;
			});

			// A member, not the owner, so every path pays the full access check.
			expect(
				(await post(t, "/api/v1/files/move", f.memberCredential, { from, to: "/dest", requestId: "bulk" })).status,
			).toBe(200);
			expect(queries).toHaveLength(1);
			expect(queries[0]).toBeLessThan(4096 * 0.8);
		});
	});
});

describe("files upload-urls", () => {
	async function seed_write_credential(args: {
		t: ReturnType<typeof test_convex>;
		db: Awaited<ReturnType<typeof seed_signed_in_membership>>;
		clerkSubject: string;
	}) {
		const asUser = args.t.withIdentity({
			issuer: "https://clerk.test",
			subject: args.clerkSubject,
			external_id: args.db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: args.db.membershipId,
			name: "Uploader",
			scopes: ["files:list", "files:write"],
		});
		expect(created._nay).toBeUndefined();
		return { asUser, credential: created._yay!.credential, credentialId: created._yay!.credentialId };
	}

	async function post_r2_event_for_asset(args: {
		t: ReturnType<typeof test_convex>;
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		assetId: Id<"files_r2_assets">;
		bucket: string;
		size: number;
	}) {
		const liveKey = r2_create_asset_key({
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			assetId: args.assetId,
		});
		if (!r2Objects.has(liveKey)) {
			r2Objects.set(liveKey, "");
		}
		r2ObjectMetadata.set(liveKey, { size: args.size, etag: `etag_${args.assetId}` });
		return await args.t.fetch("/api/r2/event", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${process.env.CLOUDFLARE_EVENTS_SECRET}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				cloudflareMessageId: `message_${args.assetId}`,
				attempts: 1,
				event: {
					action: "PutObject",
					bucket: args.bucket,
					object: {
						key: liveKey,
						size: args.size,
						eTag: `etag_${args.assetId}`,
					},
					eventTime: "2026-08-02T00:00:00.000Z",
				},
			}),
		});
	}

	test("mints without counting bytes, then settles once without conversion when skipped", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const enqueueActionSpy = vi
			.spyOn(Workpool.prototype, "enqueueAction")
			.mockResolvedValue("work_upload_urls_test" as never);
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls" });
		const { asUser, credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls" });

		const response = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/imports/call-001.md", contentType: "text/markdown;charset=utf-8", size: 64 },
					{ path: "/imports/media/call-001.mp3", contentType: "audio/mpeg", size: 2048 },
				],
				skipProcessing: true,
			}),
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			files: Array<{ path: string; nodeId: string; uploadUrl: string; headers: Record<string, string> }>;
		};
		expect(body.files).toEqual([
			{
				path: "/imports/call-001.md",
				nodeId: expect.any(String),
				uploadUrl: expect.stringContaining("https://r2.test/upload"),
				headers: { "Content-Type": "text/markdown;charset=utf-8", "If-None-Match": "*" },
			},
			{
				path: "/imports/media/call-001.mp3",
				nodeId: expect.any(String),
				uploadUrl: expect.stringContaining("https://r2.test/upload"),
				headers: { "Content-Type": "audio/mpeg", "If-None-Match": "*" },
			},
		]);

		// Assets are born settled (processing skipped) and carry the orphan-sweep deadline.
		const assets = await t.run(async (ctx) => {
			const nodes = await Promise.all(
				body.files.map((file) => ctx.db.get("files_nodes", file.nodeId as Id<"files_nodes">)),
			);
			return await Promise.all(
				nodes.map((node) => (node?.assetId ? ctx.db.get("files_r2_assets", node.assetId) : Promise.resolve(null))),
			);
		});
		for (const asset of assets) {
			expect(asset?.kind).toBe("upload");
			expect(asset?.processingWorkId).toBeNull();
			expect(asset?.r2Key).toBeUndefined();
			expect(asset?.unfinalizedExpiresAt).toBeGreaterThan(Date.now());
		}

		// Minting does not seed or consume the published-byte counter.
		const quota = await asUser.query(api.quotas.get, {
			quotaName: "stored_file_bytes",
			membershipId: db.membershipId,
		});
		expect(quota).toBeNull();

		// The finalizer records the .md object without starting Markdown conversion.
		const mdAsset = assets[0]!;
		const eventResponse = await post_r2_event_for_asset({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			assetId: mdAsset._id,
			bucket: mdAsset.r2Bucket,
			size: 64,
		});
		expect(eventResponse.status).toBe(204);
		const finalized = await t.run(async (ctx) => ctx.db.get("files_r2_assets", mdAsset._id));
		expect(finalized?.r2Key).toBeDefined();
		expect(finalized?.unfinalizedExpiresAt).toBeUndefined();
		expect(finalized?.processingWorkId).toBeNull();
		expect(
			enqueueActionSpy.mock.calls.filter(
				(call) => getFunctionName(call[1] as never) === getFunctionName(internal.r2.finalize_uploaded_text_file),
			),
		).toHaveLength(0);
		expect(
			(await asUser.query(api.quotas.get, { quotaName: "stored_file_bytes", membershipId: db.membershipId }))
				?.usedCount,
		).toBe(64);
		await test_drain_billing_usage_event_outbox(t);
		const billingCalls = enqueueActionSpy.mock.calls.filter(
			(call) => getFunctionName(call[1] as never) === getFunctionName(internal.billing.ingest_events),
		);
		expect(billingCalls).toHaveLength(1);
		expect(billingCalls[0]![2]).toMatchObject({
			events: [{ name: "file_upload", metadata: { amount: 1, bytes: 64 } }],
		});
	});

	test("without skipProcessing an uploaded Markdown file starts conversion", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const enqueueActionSpy = vi
			.spyOn(Workpool.prototype, "enqueueAction")
			.mockResolvedValue("work_upload_urls_convert" as never);
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-convert" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls-convert" });

		const response = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [{ path: "/imports/editable.md", contentType: "text/markdown;charset=utf-8", size: 64 }],
			}),
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as { files: Array<{ nodeId: string }> };
		const asset = await t.run(async (ctx) => {
			const node = await ctx.db.get("files_nodes", body.files[0]!.nodeId as Id<"files_nodes">);
			return node?.assetId ? await ctx.db.get("files_r2_assets", node.assetId) : null;
		});
		// Not settled: the finalizer decides processing when the object lands.
		expect(asset?.processingWorkId).toBeUndefined();

		const eventResponse = await post_r2_event_for_asset({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			assetId: asset!._id,
			bucket: asset!.r2Bucket,
			size: 64,
		});
		expect(eventResponse.status).toBe(204);
		expect(enqueueActionSpy).toHaveBeenCalledWith(
			expect.anything(),
			internal.r2.finalize_uploaded_text_file,
			expect.objectContaining({ assetId: asset!._id }),
		);
	});

	// Objective 19(a): what makes /read work for a plain-text file is the upload conversion, so
	// this test pins the pre-conversion 404 and the post-conversion content together.
	test("an uploaded plain-text file becomes editable and /files/read returns its content", async () => {
		const t = test_convex();
		install_r2_object_reads();
		vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("work_upload_urls_read" as never);
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-read" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "upload-urls-read",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Upload reader",
			scopes: ["files:read", "files:write"],
		});
		expect(created._nay).toBeUndefined();
		const credential = created._yay!.credential;

		// The client sends a generic plain text type on purpose: the stored type is the caller's, and
		// the .yaml name is only a hint when no type is sent.
		const content = "key: value\nother: 2\n";
		const minted = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{
						path: "/imports/notes.yaml",
						contentType: "text/plain;charset=utf-8",
						size: files_get_utf8_byte_size(content),
					},
				],
			}),
		});
		expect(minted.status).toBe(200);
		const mintedBody = (await minted.json()) as { files: Array<{ nodeId: string }> };
		const asset = await t.run(async (ctx) => {
			const node = await ctx.db.get("files_nodes", mintedBody.files[0]!.nodeId as Id<"files_nodes">);
			return node?.assetId ? await ctx.db.get("files_r2_assets", node.assetId) : null;
		});

		// The pre-conversion pin: a stored upload is not readable, so /read answers 404.
		const readBefore = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/imports/notes.yaml" }),
		});
		expect(readBefore.status).toBe(404);

		r2Objects.set(
			r2_create_asset_key({
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				assetId: asset!._id,
			}),
			content,
		);
		const eventResponse = await post_r2_event_for_asset({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			assetId: asset!._id,
			bucket: asset!.r2Bucket,
			size: files_get_utf8_byte_size(content),
		});
		expect(eventResponse.status).toBe(204);
		// The Workpool enqueue is mocked, so run the conversion action directly.
		await asUser.action(internal.r2.finalize_uploaded_text_file, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			assetId: asset!._id,
			eventId: "event_upload_urls_read",
		});

		// The conversion made the node editable, so /read now serves the committed content.
		const readAfter = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/imports/notes.yaml" }),
		});
		expect(readAfter.status).toBe(200);
		expect(await readAfter.text()).toBe(content);
	});

	test("refuses read-only keys and grant tokens", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-scope" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "upload-urls-scope",
			external_id: db.userId,
		});
		const readOnly = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Reader",
			scopes: ["files:list", "files:read"],
		});
		expect(readOnly._nay).toBeUndefined();

		const requestBody = JSON.stringify({
			files: [{ path: "/imports/blocked.png", contentType: "image/png", size: 64 }],
		});
		const readOnlyResponse = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(readOnly._yay!.credential),
			body: requestBody,
		});
		expect(readOnlyResponse.status).toBe(403);

		// Grants can never carry write scopes, so the kind gate and the scope check both refuse them.
		const grantToken = "c".repeat(64);
		await seed_public_api_grant({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			token: grantToken,
		});
		const grantResponse = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(grantToken),
			body: requestBody,
		});
		expect(grantResponse.status).toBe(403);
	});

	test("rejects invalid batches and conflicting paths with the offending path", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-validation" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls-validation" });
		await seed_markdown_file({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			path: "/existing/report.md",
			committedMarkdown: "# Existing",
		});

		const post = async (body: unknown) =>
			await t.fetch("/api/v1/files/upload-urls", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify(body),
			});

		const nonCanonical = await post({ files: [{ path: "imports/x.png", contentType: "image/png", size: 1 }] });
		expect(nonCanonical.status).toBe(400);
		expect(await nonCanonical.json()).toEqual({
			message: "Path must be absolute and normalized",
			errorCode: "invalid_input",
			path: "imports/x.png",
		});

		const duplicate = await post({
			files: [
				{ path: "/imports/x.png", contentType: "image/png", size: 1 },
				{ path: "/imports/x.png", contentType: "image/png", size: 1 },
			],
		});
		expect(duplicate.status).toBe(400);
		expect(await duplicate.json()).toEqual({
			message: "Duplicate path in batch",
			errorCode: "invalid_input",
			path: "/imports/x.png",
		});

		const conflict = await post({
			files: [{ path: "/existing/report.md", contentType: "text/markdown;charset=utf-8", size: 1 }],
			overwrite: "fail",
		});
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toEqual({
			message: "A file already exists at this path",
			errorCode: "file_exists",
			path: "/existing/report.md",
		});

		const folderCollision = await post({ files: [{ path: "/existing", contentType: "image/png", size: 1 }] });
		expect(folderCollision.status).toBe(409);
		expect(await folderCollision.json()).toEqual({
			message: "The path cannot point to a folder",
			errorCode: "conflict",
			path: "/existing",
		});

		// All-or-nothing: none of the refused batches minted anything.
		const quota = await t.run(async (ctx) =>
			ctx.db
				.query("quotas")
				.withIndex("by_workspace_quotaName", (q) =>
					q.eq("workspaceId", db.workspaceId).eq("quotaName", "stored_file_bytes"),
				)
				.first(),
		);
		expect(quota).toBeNull();
	});

	test.each([
		["readme", "README.md"],
		["agents.md", "AGENTS.md"],
	])(
		"replaces an existing literal %s upload without changing its canonical sibling",
		async (literalName, canonicalName) => {
			for (const withCanonicalSibling of [false, true]) {
				const t = test_convex();
				install_r2_object_reads();
				const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-literal" });
				const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-literal" });
				const literalPath = `/${literalName}`;
				const canonicalPath = `/${canonicalName}`;
				// These saved names were accepted before conventional casing was added.
				const literalId = await seed_markdown_file({ t, ...db, path: literalPath, committedMarkdown: "Legacy text\n" });
				const canonicalId = withCanonicalSibling
					? await seed_markdown_file({ t, ...db, path: canonicalPath, committedMarkdown: "Canonical text\n" })
					: null;
				const canonicalBefore = canonicalId ? await t.run((ctx) => ctx.db.get("files_nodes", canonicalId)) : null;
				const files = [{ path: literalPath, contentType: "text/markdown", size: 1 }];
				const response = await t.fetch("/api/v1/files/upload-urls", {
					method: "POST",
					headers: auth_headers(credential),
					body: JSON.stringify({
						files: [...files, { path: "/fresh/readme", contentType: "text/markdown", size: 1 }],
						overwrite: "replace",
					}),
				});
				expect(response.status).toBe(200);
				expect(await response.json()).toMatchObject({ files: [{ path: literalPath }, { path: "/fresh/README.md" }] });
				await t.run(async (ctx) => {
					const nodes = (await ctx.db.query("files_nodes").collect()).filter(
						(node) => node.archiveOperationId === null,
					);
					const replacement = nodes.find((node) => node.path === literalPath);
					expect(replacement).toMatchObject({ name: literalName });
					expect(replacement?._id).not.toBe(literalId);
					expect((await ctx.db.get("files_nodes", literalId))?.archiveOperationId).not.toBeNull();
					expect(nodes.find((node) => node.path === canonicalPath) ?? null).toEqual(canonicalBefore);
				});
				const refused = await t.fetch("/api/v1/files/upload-urls", {
					method: "POST",
					headers: auth_headers(credential),
					body: JSON.stringify({ files, overwrite: "fail" }),
				});
				expect(refused.status).toBe(409);
				expect(await refused.json()).toEqual({
					message: "A file already exists at this path",
					errorCode: "file_exists",
					path: literalPath,
				});
			}
		},
	);

	test("upload target creation reads only active Move slots", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-move-slot-reads" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-move-slot-reads" });
		const upload = (paths: string[]) =>
			t.fetch("/api/v1/files/upload-urls", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify({
					files: paths.map((path) => ({ path, size: 1, contentType: "image/png" })),
					overwrite: "replace",
				}),
			});
		expect((await upload(["/old.png"])).status).toBe(200);
		await t.run((ctx) =>
			ctx.db.insert("files_move_workspace_slots", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				cohortId: null,
			}),
		);

		const slots: unknown[] = [];
		test_spy_handler(create_file_upload_targets, async (handler, ctx, args) => {
			const query = ctx.db.query.bind(ctx.db);
			vi.spyOn(ctx.db, "query").mockImplementation(<Table extends TableNames>(table: Table) => {
				const reader = query(table);
				if (table === "files_move_workspace_slots") {
					const withIndex = reader.withIndex.bind(reader);
					vi.spyOn(reader, "withIndex").mockImplementation((name, range) => {
						const indexed = withIndex(name, range);
						const unique = indexed.unique.bind(indexed);
						vi.spyOn(indexed, "unique").mockImplementation(async () => {
							const slot = await unique();
							slots.push(slot);
							return slot;
						});
						return indexed;
					});
				}
				return reader;
			});
			return await handler(ctx, args);
		});

		const response = await upload(["/folder/new.png", "/old.png"]);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			files: [{ path: "/folder/new.png" }, { path: "/old.png" }],
		});
		expect(new Set(slots), "upload must not read a slot without an active Move").toEqual(new Set([null]));
	});

	test("a folder a Move holds refuses the whole batch with 409 before any item is written", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-move-busy" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls-move-busy" });
		await t.run(async (ctx) => {
			const dirId = await ctx.db.insert("files_nodes", {
				...test_mocks.files.base(),
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				createdBy: db.userId,
				updatedBy: db.userId,
				parentId: files_ROOT_ID,
				name: "dir",
				sortName: files_sort_text_key("dir"),
				kind: "folder",
				path: "/dir",
				treePath: "/dir/",
				pathDepth: 1,
			});
			await test_db_hold_move_source(ctx, db, { kind: "saved", id: dirId });
		});
		const response = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/free.png", contentType: "image/png", size: 64 },
					{ path: "/dir/new.png", contentType: "image/png", size: 64 },
				],
			}),
		});
		expect(response.status, "upload-urls into a moved folder").toBe(409);
		expect(await response.json()).toEqual({
			message: "This item is being moved. Try again when the Move ends.",
			errorCode: "move_busy",
			path: "/dir/new.png",
		});
		const written = await t.run(async (ctx) => ({
			nodes: (await ctx.db.query("files_nodes").collect()).map((node) => node.path),
			assets: await ctx.db.query("files_r2_assets").collect(),
		}));
		expect(written).toEqual({ nodes: ["/dir"], assets: [] });
	});

	describe("folder limits under the real read limits, while another folder is in a Move", () => {
		async function seed_upload_during_move(clerkUserId: string) {
			const t = test_convex({ transactionLimits: true });
			install_r2_object_reads();
			const db = await seed_signed_in_membership({ t, clerkUserId });
			const { credential } = await seed_write_credential({ t, db, clerkSubject: clerkUserId });
			await t.run(async (ctx) => {
				const movingId = await ctx.db.insert("files_nodes", {
					...test_mocks.files.base(),
					organizationId: db.organizationId,
					workspaceId: db.workspaceId,
					createdBy: db.userId,
					updatedBy: db.userId,
					parentId: files_ROOT_ID,
					name: "moving",
					sortName: files_sort_text_key("moving"),
					kind: "folder",
					path: "/moving",
					treePath: "/moving/",
					pathDepth: 1,
				});
				await test_db_hold_move_source(ctx, db, { kind: "saved", id: movingId });
			});
			const post = (paths: string[]) =>
				t.fetch("/api/v1/files/upload-urls", {
					method: "POST",
					headers: auth_headers(credential),
					body: JSON.stringify({
						files: paths.map((path) => ({ path, contentType: "application/octet-stream", size: 1 })),
					}),
				});
			return { t, db, post };
		}

		// During a Move each path is found by name from the root, so the call must read each folder once.
		test("20 files fit into an existing folder about 500 levels deep", async () => {
			const { t, db, post } = await seed_upload_during_move("clerk-upload-urls-deep-folder");
			// The deepest chain of one-letter folders that still leaves room for a file name.
			const depth = Math.floor((files_PATH_MAX_LENGTH - "/19.bin".length) / 2);
			expect(depth, "deeper than one call may name").toBeGreaterThan(files_REQUEST_FOLDER_PREFIXES_MAX);
			const { path: deepPath } = await test_seed_folder_chain(t, {
				scope: db,
				createdBy: db.userId,
				parentId: files_ROOT_ID,
				parentPath: "",
				startDepth: 1,
				depth,
				restrictedScopeNodeId: null,
			});

			const response = await post(Array.from({ length: 20 }, (_, i) => `${deepPath}/${i}.bin`));
			expect(response.status, "20 files in the deep folder").toBe(200);
			expect(((await response.json()) as { files: unknown[] }).files).toHaveLength(20);
		});

		test("20 files in two new chains that use every folder slot fit", async () => {
			const { post } = await seed_upload_during_move("clerk-upload-urls-folder-slots");
			const chains = [
				test_folder_chain_path("p", files_NEW_FOLDER_DEPTH_MAX),
				test_folder_chain_path("q", files_NEW_FOLDER_DEPTH_MAX),
			];
			expect(chains.length * files_NEW_FOLDER_DEPTH_MAX).toBe(files_REQUEST_FOLDER_PREFIXES_MAX);
			const response = await post(Array.from({ length: 20 }, (_, i) => `${chains[i % 2]}/${i}.bin`));
			expect(response.status, "a batch at the folder limits").toBe(200);
			expect(((await response.json()) as { files: unknown[] }).files).toHaveLength(20);
		});

		test("the existing parents a batch finds count toward the folder limit", async () => {
			const { t, db, post } = await seed_upload_during_move("clerk-upload-urls-found-parents");
			const files = 20;
			const newFolders = 3;
			// The new folders alone fit, so only the found parents can push the batch over the limit.
			expect(files * newFolders).toBeLessThanOrEqual(files_REQUEST_FOLDER_PREFIXES_MAX);
			expect(files * (newFolders + 1)).toBeGreaterThan(files_REQUEST_FOLDER_PREFIXES_MAX);
			await t.run(async (ctx) => {
				for (let index = 0; index < files; index++) {
					const name = `e${index}`;
					await ctx.db.insert("files_nodes", {
						...test_mocks.files.base(),
						organizationId: db.organizationId,
						workspaceId: db.workspaceId,
						createdBy: db.userId,
						updatedBy: db.userId,
						parentId: files_ROOT_ID,
						name,
						sortName: files_sort_text_key(name),
						kind: "folder",
						path: `/${name}`,
						treePath: `/${name}/`,
						pathDepth: 1,
					});
				}
			});
			// The file after the one that reaches 64 folders goes over.
			const over = Math.floor(files_REQUEST_FOLDER_PREFIXES_MAX / (newFolders + 1));
			const response = await post(Array.from({ length: files }, (_, i) => `/e${i}/a/b/c/f.bin`));
			expect(response.status, "found parents count toward the limit").toBe(400);
			expect(await response.json()).toEqual({
				message: `This request uses too many folders (limit ${files_REQUEST_FOLDER_PREFIXES_MAX}). Send fewer files per request.`,
				errorCode: "too_many_folders",
				path: `/e${over}/a/b/c/f.bin`,
			});
		});

		test("too many folders answer 400 too_many_folders and write nothing", async () => {
			const { t, post } = await seed_upload_during_move("clerk-upload-urls-too-many-folders");
			const count = () =>
				t.run(async (ctx) => ({
					nodes: (await ctx.db.query("files_nodes").collect()).length,
					assets: (await ctx.db.query("files_r2_assets").collect()).length,
				}));
			const before = await count();

			// One folder more than a call may name. Each path stays under the new-folder cap, so only the
			// per-call folder cap can refuse this.
			const tooMany = await post([
				`${test_folder_chain_path("p", files_NEW_FOLDER_DEPTH_MAX)}/0.bin`,
				`${test_folder_chain_path("q", files_REQUEST_FOLDER_PREFIXES_MAX - files_NEW_FOLDER_DEPTH_MAX)}/1.bin`,
				`${test_folder_chain_path("r", 1)}/2.bin`,
			]);
			expect(tooMany.status).toBe(400);
			expect(await tooMany.json(), "too many folders in one batch").toEqual({
				message: `This request uses too many folders (limit ${files_REQUEST_FOLDER_PREFIXES_MAX}). Send fewer files per request.`,
				errorCode: "too_many_folders",
				path: "/r/2.bin",
			});

			const tooDeepPath = `${test_folder_chain_path("d", files_NEW_FOLDER_DEPTH_MAX + 1)}/f.bin`;
			const tooDeep = await post([tooDeepPath]);
			expect(tooDeep.status, "one path with one new folder too many").toBe(400);
			expect(await tooDeep.json()).toEqual({
				message: `This path creates too many new folders (limit ${files_NEW_FOLDER_DEPTH_MAX}).`,
				path: tooDeepPath,
				errorCode: "too_many_folders",
			});
			expect(await count()).toEqual(before);
		});
	});

	test("upload-urls refuses a path over 4,096 characters before any lookup, like any new path over the limit", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-body-bound" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls-body-bound" });
		const longPath = `/${"d/".repeat(files_STORED_PATH_MAX_LENGTH / 2)}f.png`;
		const response = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/short.png", contentType: "image/png", size: 64 },
					{ path: longPath, contentType: "image/png", size: 64 },
				],
			}),
		});
		expect(response.status).toBe(400);
		expect(await response.json(), "a path over the stored path cap").toEqual({
			message: "Paths can have at most 1,024 characters.",
			errorCode: "invalid_input",
			path: longPath,
		});
		// The refused batch took no slot from the upload bulk bucket, so all 20 are still free.
		const remaining = await t.run(async (ctx) =>
			rate_limiter_check_by_key(ctx, {
				name: "public_api_files_upload_bulk",
				key: `user_api_key:${credential.split(".")[0]}`,
				count: 20,
			}),
		);
		expect(remaining, "the refused batch takes no more rate limit slots").toBeNull();
	});

	test("a name over 255 characters refuses the whole batch with 400 before any item is written", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-long-name" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls-long-name" });
		const longPath = `/dir/${"n".repeat(252)}.png`;
		const response = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/free.png", contentType: "image/png", size: 64 },
					{ path: longPath, contentType: "image/png", size: 64 },
				],
			}),
		});
		expect(response.status, "upload-urls with a long name").toBe(400);
		expect(await response.json()).toEqual({
			message: "Names can have at most 255 characters.",
			errorCode: "invalid_input",
			path: longPath,
		});
		const written = await t.run(async (ctx) => ({
			nodes: await ctx.db.query("files_nodes").collect(),
			assets: await ctx.db.query("files_r2_assets").collect(),
		}));
		expect(written).toEqual({ nodes: [], assets: [] });
	});

	test("old names over the limit stay usable: replace a long-named file and upload into a long-named folder", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-old-long-name" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls-old-long-name" });
		// Names saved before the limit existed.
		const folderName = "f".repeat(files_NAME_MAX_LENGTH + 1);
		const fileName = `${"n".repeat(files_NAME_MAX_LENGTH)}.png`;
		const oldFileId = await test_run_with_flush(t, async (ctx) => {
			const insert_old = (name: string, kind: "file" | "folder") =>
				ctx.db.insert("files_nodes", {
					...test_mocks.files.base(),
					organizationId: db.organizationId,
					workspaceId: db.workspaceId,
					createdBy: db.userId,
					updatedBy: db.userId,
					parentId: files_ROOT_ID,
					name,
					sortName: files_sort_text_key(name),
					kind,
					path: `/${name}`,
					treePath: kind === "folder" ? `/${name}/` : `/${name}`,
					pathDepth: 1,
				});
			await insert_old(folderName, "folder");
			return await insert_old(fileName, "file");
		});
		const response = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: `/${fileName}`, contentType: "image/png", size: 64 },
					{ path: `/${folderName}/new.png`, contentType: "image/png", size: 64 },
				],
			}),
		});
		expect(response.status, "upload-urls under old long names").toBe(200);
		const nodes = await t.run((ctx) => ctx.db.query("files_nodes").collect());
		expect(
			nodes
				.filter((node) => node.archiveOperationId === null)
				.map((node) => node.path)
				.sort(),
		).toEqual([`/${fileName}`, `/${folderName}`, `/${folderName}/new.png`].sort());
		expect(nodes.find((node) => node._id === oldFileId)?.archiveOperationId, "the old file is replaced").not.toBeNull();
	});

	test("an old path over 1,024 characters stays replaceable, and a new one answers 400 with its path", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-old-long-path" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls-old-long-path" });
		// Folders saved before the limits existed. Their path alone is 1,024 characters.
		const folderName = "f".repeat(files_NAME_MAX_LENGTH);
		const { folderPath, oldFileId } = await test_run_with_flush(t, async (ctx) => {
			let parentId: Id<"files_nodes"> | typeof files_ROOT_ID = files_ROOT_ID;
			let path = "";
			const insert_old = (name: string, kind: "file" | "folder", pathDepth: number) =>
				ctx.db.insert("files_nodes", {
					...test_mocks.files.base(),
					organizationId: db.organizationId,
					workspaceId: db.workspaceId,
					createdBy: db.userId,
					updatedBy: db.userId,
					parentId,
					name,
					sortName: files_sort_text_key(name),
					kind,
					path: `${path}/${name}`,
					treePath: kind === "folder" ? `${path}/${name}/` : `${path}/${name}`,
					pathDepth,
				});
			for (let pathDepth = 1; pathDepth <= 4; pathDepth++) {
				parentId = await insert_old(folderName, "folder", pathDepth);
				path = `${path}/${folderName}`;
			}
			return { folderPath: path, oldFileId: await insert_old("old.png", "file", 5) };
		});
		expect(folderPath.length).toBe(files_PATH_MAX_LENGTH);
		const post = (path: string) =>
			t.fetch("/api/v1/files/upload-urls", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify({ files: [{ path, contentType: "image/png", size: 64 }] }),
			});

		const created = await post(`${folderPath}/new.png`);
		expect(created.status, "a new path over the limit").toBe(400);
		expect(await created.json()).toEqual({
			message: "Paths can have at most 1,024 characters.",
			errorCode: "invalid_input",
			path: `${folderPath}/new.png`,
		});
		const replaced = await post(`${folderPath}/old.png`);
		expect(replaced.status, "a replace keeps its old long path").toBe(200);
		expect((await t.run((ctx) => ctx.db.get("files_nodes", oldFileId)))?.archiveOperationId).not.toBeNull();
	});

	test("rejects an invalid content type before writing any upload files or assets", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-content-type" });
		const { credential, credentialId } = await seed_write_credential({
			t,
			db,
			clerkSubject: "upload-urls-content-type",
		});
		const items = [
			{ path: "/imports/valid.png", contentType: "image/png", size: 64 },
			{ path: "/imports/invalid.png", contentType: "not a type", size: 64 },
		];

		const refused = await t.mutation(internal.public_api.create_file_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			principalRef: { kind: "user_api_key", credentialId },
			items,
			skipProcessing: false,
			overwrite: "replace",
		});
		expect(refused._nay?.message).toBe(files_INVALID_CONTENT_TYPE_MESSAGE);
		expect(refused._nay?.data?.path).toBe("/imports/invalid.png");

		// The same bad type must reach the door through the HTTP body.
		const response = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ files: items }),
		});
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			message: files_INVALID_CONTENT_TYPE_MESSAGE,
			errorCode: "invalid_input",
			path: "/imports/invalid.png",
		});

		await t.run(async (ctx) => {
			expect(await ctx.db.query("files_nodes").collect()).toEqual([]);
			expect(await ctx.db.query("files_r2_assets").collect()).toEqual([]);
		});
	});

	test("checks restricted ancestor nodes before reporting their kind", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-restricted-owner" });
		const hiddenFileId = await seed_markdown_file({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			path: "/hidden-file.md",
			committedMarkdown: "# Hidden",
		});
		await seed_markdown_file({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			path: "/visible-file.md",
			committedMarkdown: "# Visible",
		});

		// A normal member, not the organization owner: the owner passes every node check by
		// definition, so an owner-held key would prove nothing here.
		const writer = await t.run(async (ctx) => {
			const now = Date.now();
			const outerId = await ctx.db.insert("files_nodes", {
				readOnly: false,
				readOnlyDecisionId: null,
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				parentId: files_ROOT_ID,
				name: "outer",
				sortName: files_sort_text_key("outer"),
				path: "/outer",
				treePath: "/outer/",
				pathDepth: 1,
				kind: "folder",
				lowercaseExtension: null,
				createdBy: db.userId,
				updatedBy: db.userId,
				updatedAt: now,
				contentType: null,
				assetId: null,
				pendingContentVersion: 1,
				contentByteSize: null,
				textKind: null,
				collaborationEnabled: null,
				yjsSnapshotId: null,
				yjsLastSequenceId: null,
				statsId: null,
				contentTooLargeByteSize: null,
				contentShapeMismatchAt: null,
				contentYjsStateTooLargeByteSize: null,
				restrictedScopeNodeId: null,
				extendedScopeNodeId: null,
				isRestrictedScopeRoot: false,
				archiveOperationId: null,
			});
			await ctx.db.patch("files_nodes", outerId, { restrictedScopeNodeId: outerId });
			// `/outer/team` is a folder in `/outer`. The writer is added on it below.
			const { _id, _creationTime, ...outerFields } = (await ctx.db.get("files_nodes", outerId))!;
			const teamId = await ctx.db.insert("files_nodes", {
				...outerFields,
				parentId: outerId,
				name: "team",
				sortName: files_sort_text_key("team"),
				path: "/outer/team",
				treePath: "/outer/team/",
				pathDepth: 2,
			});
			await ctx.db.patch("files_nodes", hiddenFileId, {
				parentId: teamId,
				path: "/outer/team/hidden-file.md",
				treePath: "/outer/team/hidden-file.md",
				pathDepth: 3,
				restrictedScopeNodeId: outerId,
			});

			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-upload-urls-restricted-writer" });
			// The key owner pays for this workspace, and uploads are closed to `Free`. This test wants
			// the permission answer, so put the owner on a paying plan.
			await test_mocks_fill_db_with.plan(ctx, { userId, plan: "Pay As You Go" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: now,
				displayName: "",
				sortDisplayName: "",
			});
			await access_control_db_ensure_role_assignment(ctx, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId,
				role: "member",
				now,
			});
			await quotas_db_ensure(ctx, {
				quotaName: "active_api_credentials",
				userId,
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				now,
			});
			return { userId, membershipId, teamId };
		});
		// The scope job has not reached `hidden-file.md`, so the writer can open `/outer/team` but not
		// the file in it.
		await test_add_people_before_scope_job(t, {
			folderId: writer.teamId,
			principal: { principalKind: "user", userId: writer.userId },
			level: "write",
			reachedIds: [],
		});

		const asWriter = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "upload-urls-restricted-writer",
			external_id: writer.userId,
		});
		const created = await asWriter.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: writer.membershipId,
			name: "Member uploader",
			scopes: ["files:write"],
		});
		expect(created._nay).toBeUndefined();
		const credential = created._yay!.credential;

		const refused = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [{ path: "/outer/media/photo.png", contentType: "image/png", size: 64 }],
			}),
		});
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({
			message: "Permission denied",
			errorCode: "permission_denied",
			path: "/outer/media/photo.png",
		});

		// A hidden intermediate file gets the same denial as a hidden folder. Its kind must not
		// turn the response into the visible structural 409 below.
		const hiddenFileRefused = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [{ path: "/outer/team/hidden-file.md/photo.png", contentType: "image/png", size: 64 }],
			}),
		});
		expect(hiddenFileRefused.status).toBe(403);
		expect(await hiddenFileRefused.json()).toEqual({
			message: "Permission denied",
			errorCode: "permission_denied",
			path: "/outer/team/hidden-file.md/photo.png",
		});

		// Control: an intermediate file the key owner may write still reports the structural
		// conflict importers use.
		const visibleFileConflict = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [{ path: "/visible-file.md/photo.png", contentType: "image/png", size: 64 }],
			}),
		});
		expect(visibleFileConflict.status).toBe(409);
		expect(await visibleFileConflict.json()).toEqual({
			message: "An intermediate segment is owned by a file",
			errorCode: "conflict",
			path: "/visible-file.md/photo.png",
		});

		// Control: the same key mints outside the restricted folder. Without this, a broken key or
		// missing membership would give the same 403 and the test would prove nothing.
		const allowed = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [{ path: "/open/photo.png", contentType: "image/png", size: 64 }],
			}),
		});
		expect(allowed.status).toBe(200);
	});

	test("files list reports a file as pending until its object is confirmed", async () => {
		const t = test_convex();
		install_r2_object_reads();
		vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("work_upload_urls_list" as never);
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-list" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls-list" });

		const minted = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [{ path: "/imports/pending.bin", contentType: "application/octet-stream", size: 512 }],
				skipProcessing: true,
			}),
		});
		expect(minted.status).toBe(200);
		await seed_markdown_file({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			path: "/imports/doc.md",
			committedMarkdown: "# Ready",
		});

		const list = async (path: string) => {
			const response = await t.fetch("/api/v1/files/list", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify({ path }),
			});
			expect(response.status).toBe(200);
			return (await response.json()) as {
				items: Array<{ path: string; kind: string; status: string | null; size: number | null }>;
			};
		};

		// Before the PUT lands: the minted file is pending and has no version, the seeded file is ready
		// with its size, and folders carry no status.
		const before = await list("/imports");
		expect(before.items).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ path: "/imports/pending.bin", status: "pending", size: 512, contentVersion: null }),
				expect.objectContaining({ path: "/imports/doc.md", status: "ready", size: expect.any(Number) }),
			]),
		);
		const rootList = await list("/");
		expect(rootList.items).toEqual([
			expect.objectContaining({ path: "/imports", kind: "folder", status: null, size: null }),
		]);

		const pendingAsset = await t.run(async (ctx) => {
			const node = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", db.organizationId)
						.eq("workspaceId", db.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/imports/pending.bin")
						.eq("archiveOperationId", null),
				)
				.first();
			return node?.assetId ? await ctx.db.get("files_r2_assets", node.assetId) : null;
		});
		const eventResponse = await post_r2_event_for_asset({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			assetId: pendingAsset!._id,
			bucket: pendingAsset!.r2Bucket,
			size: 512,
		});
		expect(eventResponse.status).toBe(204);

		const after = await list("/imports");
		expect(after.items).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					path: "/imports/pending.bin",
					status: "ready",
					size: 512,
					contentVersion: expect.any(String),
				}),
			]),
		);
	});

	test("refuses a batch that would cross the workspace upload byte budget", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-quota" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls-quota" });

		// Push the budget to 10 bytes below the cap, so a 64-byte file crosses it.
		await t.run(async (ctx) => {
			const now = Date.now();
			const quotaId = await quotas_db_ensure(ctx, {
				quotaName: "stored_file_bytes",
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				now,
			});
			const quota = await ctx.db.get("quotas", quotaId);
			await ctx.db.patch("quotas", quotaId, { usedCount: quota!.maxCount - 10, updatedAt: now });
		});

		// The small file fits alone, but the API batch stays all-or-nothing, unlike the app folder import.
		const refused = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/imports/small.bin", contentType: "application/octet-stream", size: 5 },
					{ path: "/imports/big.bin", contentType: "application/octet-stream", size: 64 },
				],
			}),
		});
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({
			message: "This workspace has reached its storage limit",
			errorCode: "storage_full",
		});

		// The refused batch neither minted a node nor consumed more budget.
		const after = await t.run(async (ctx) => {
			const nodes = await Promise.all(
				["/imports/small.bin", "/imports/big.bin"].map((path) =>
					ctx.db
						.query("files_nodes")
						.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
							q
								.eq("organizationId", db.organizationId)
								.eq("workspaceId", db.workspaceId)
								.eq("moveCohortId", undefined)
								.eq("path", path)
								.eq("archiveOperationId", null),
						)
						.first(),
				),
			);
			const quota = await ctx.db
				.query("quotas")
				.withIndex("by_workspace_quotaName", (q) =>
					q.eq("workspaceId", db.workspaceId).eq("quotaName", "stored_file_bytes"),
				)
				.first();
			return { nodes, quota };
		});
		expect(after.nodes).toEqual([null, null]);
		expect(after.quota!.usedCount).toBe(after.quota!.maxCount - 10);
	});

	test("refuses a batch when the payer is on Free, before the quota doc is seeded", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-plan" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls-plan" });
		await t.run(async (ctx) => test_mocks_fill_db_with.plan(ctx, { userId: db.userId, plan: "Free" }));

		const refused = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [{ path: "/imports/paid.bin", contentType: "application/octet-stream", size: 64 }],
			}),
		});
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ message: "File uploads need a paid plan", errorCode: "plan_required" });

		// A mutation that returns `_nay` still commits whatever it wrote first, so the plan door has to
		// come before the quota doc is created. No node and no quota doc means it did.
		const after = await t.run(async (ctx) => {
			const node = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", db.organizationId)
						.eq("workspaceId", db.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/imports/paid.bin")
						.eq("archiveOperationId", null),
				)
				.first();
			const quota = await ctx.db
				.query("quotas")
				.withIndex("by_workspace_quotaName", (q) =>
					q.eq("workspaceId", db.workspaceId).eq("quotaName", "stored_file_bytes"),
				)
				.first();
			return { node, quota };
		});
		expect(after.node).toBeNull();
		expect(after.quota).toBeNull();
	});

	test("refuses a batch over the item cap", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-cap" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls-cap" });

		const response = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: Array.from({ length: 21 }, (_, index) => ({
					path: `/cap/file-${index}.bin`,
					contentType: "application/octet-stream",
					size: 8,
				})),
			}),
		});
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ message: "Request body validation failed", errorCode: "invalid_input" });
	});

	test("refuses an unclean file or folder name with the rule and the clean name to send", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-name" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls-name" });
		const rule =
			'Use only lowercase letters, digits, and single "-", "_", or "." between them, with none of those at the start or end.';

		const badFile = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ files: [{ path: "/photos/My Photo.PNG", contentType: "image/png", size: 8 }] }),
		});
		expect(badFile.status).toBe(400);
		expect(await badFile.json()).toEqual({
			message: `File name "My Photo.PNG" is not allowed. ${rule} Try "my-photo.png".`,
			errorCode: "invalid_input",
			path: "/photos/My Photo.PNG",
		});

		const badFolder = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ files: [{ path: "/My Photos/a.png", contentType: "image/png", size: 8 }] }),
		});
		expect(badFolder.status).toBe(400);
		expect(await badFolder.json()).toEqual({
			message: `Folder name "My Photos" is not allowed. ${rule} Try "my-photos".`,
			errorCode: "invalid_input",
			path: "/My Photos/a.png",
		});
	});

	test("upload-urls charges its own bulk bucket, even for one file", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-upload-urls-charge" });
		const { credential } = await seed_write_credential({ t, db, clerkSubject: "upload-urls-charge" });

		// Freeze the limiter clock, so the drained bucket does not refill on a slow machine.
		vi.spyOn(Date, "now").mockReturnValue(Date.now());
		const drained = await t.run(async (ctx) =>
			rate_limiter_limit_by_key(ctx, {
				name: "public_api_files_upload_bulk",
				key: `user_api_key:${credential.split(".")[0]}`,
				count: 20,
			}),
		);
		expect(drained).toBeNull();

		const response = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [{ path: "/charge/a.bin", contentType: "application/octet-stream", size: 8 }],
			}),
		});
		expect(response.status).toBe(429);
	});
});

describe("files write-many", () => {
	async function seed_bulk_writer_credential(args: {
		t: ReturnType<typeof test_convex>;
		db: Awaited<ReturnType<typeof seed_signed_in_membership>>;
		clerkSubject: string;
	}) {
		const asUser = args.t.withIdentity({
			issuer: "https://clerk.test",
			subject: args.clerkSubject,
			external_id: args.db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: args.db.membershipId,
			name: "Bulk writer",
			scopes: ["files:read", "files:write"],
		});
		expect(created._nay).toBeUndefined();
		return { asUser, credential: created._yay!.credential, credentialId: created._yay!.credentialId };
	}

	async function find_active_node(args: {
		t: ReturnType<typeof test_convex>;
		db: Awaited<ReturnType<typeof seed_signed_in_membership>>;
		path: string;
	}) {
		return await args.t.run(async (ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", args.db.organizationId)
						.eq("workspaceId", args.db.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", args.path)
						.eq("archiveOperationId", null),
				)
				.first(),
		);
	}

	test("writes new files and fills existing ones with per-item results", async () => {
		vi.useFakeTimers();
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-write-many" });
		const { credential } = await seed_bulk_writer_credential({ t, db, clerkSubject: "write-many" });

		const first = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/bulk/existing.md", content: "# Existing\n\nFirst version\n" }),
		});
		expect(first.status).toBe(200);
		const firstBody = (await first.json()) as { nodeId: string };

		const response = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/bulk/new-1.md", content: "# New one\n" },
					{ path: "/bulk/nested/new-2.md", content: "# New two\n" },
					{ path: "/bulk/existing.md", content: "# Existing\n\nReplaced by the batch\n" },
				],
			}),
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			written: Array<{ path: string; nodeId: string; contentType: string }>;
			errors: Array<{ path: string; message: string; errorCode: string }>;
		};
		expect(body.errors).toEqual([]);
		expect(body.written).toEqual([
			{
				path: "/bulk/new-1.md",
				nodeId: expect.any(String),
				contentType: "text/markdown;charset=utf-8",
				revision: expect.any(String),
				size: expect.any(Number),
				contentChanged: false,
				normalizations: [],
				usedEditorText: false,
			},
			{
				path: "/bulk/nested/new-2.md",
				nodeId: expect.any(String),
				contentType: "text/markdown;charset=utf-8",
				revision: expect.any(String),
				size: expect.any(Number),
				contentChanged: false,
				normalizations: [],
				usedEditorText: false,
			},
			// Same fill-in-place behavior as the single route: the nodeId stays stable.
			{
				path: "/bulk/existing.md",
				nodeId: firstBody.nodeId,
				contentType: "text/markdown;charset=utf-8",
				revision: expect.any(String),
				size: expect.any(Number),
				contentChanged: false,
				normalizations: [],
				usedEditorText: false,
			},
		]);

		await finish_saved_file_content(t, firstBody.nodeId as Id<"files_nodes">);
		const readResponse = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/bulk/existing.md" }),
		});
		expect(readResponse.status).toBe(200);
		expect(await readResponse.text()).toContain("Replaced by the batch");

		// Every published write consumed its stage; nothing is left for the cleanup cron.
		const stages = await t.run(async (ctx) => await ctx.db.query("public_api_file_write_stages").collect());
		expect(stages).toEqual([]);

		// Publishing also cleared every sweep deadline: no finalized asset is left sweepable.
		const assets = await t.run(async (ctx) => await ctx.db.query("files_r2_assets").collect());
		const finalizedAssets = assets.filter((asset) => asset.r2Key !== undefined);
		expect(finalizedAssets.length).toBeGreaterThan(0);
		for (const asset of finalizedAssets) {
			expect(asset.unfinalizedExpiresAt).toBeUndefined();
		}
	});

	test("writing and overwriting a plain text file moves no shared clock", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-write-many-clocks" });
		const { credential } = await seed_bulk_writer_credential({ t, db, clerkSubject: "write-many-clocks" });
		// Parallel load-test writers in one workspace conflict on these docs when every write touches them.
		const clocks = () =>
			t.run(async (ctx) => ({
				media: await ctx.db.query("files_media_validation_versions").collect(),
				content: await ctx.db.query("files_content_versions").collect(),
				facts: await ctx.db.query("files_pending_review_fact_state").collect(),
			}));
		const before = await clocks();
		for (const content of ["First version\n", "Second version\n"]) {
			const response = await t.fetch("/api/v1/files/write-many", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify({ files: [{ path: "/load/notes.txt", content }] }),
			});
			expect(response.status).toBe(200);
			expect(((await response.json()) as { errors: unknown[] }).errors).toEqual([]);
		}
		expect((await find_active_node({ t, db, path: "/load/notes.txt" }))?.textKind).toBe("plain_text");
		expect(await clocks()).toEqual(before);
	});

	test("writes files of different folders at the same time, one per folder first", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-write-many-waves" });
		const { credential } = await seed_bulk_writer_credential({ t, db, clerkSubject: "write-many-waves" });
		const files = [
			{ path: "/a/1.md", content: "# a1\n" },
			{ path: "/a/2.md", content: "# a2\n" },
			{ path: "/b/1.md", content: "# b1\n" },
			{ path: "/b/2.md", content: "# b2\n" },
		];
		const pathByContent = new Map(files.map((file) => [file.content, file.path]));

		// Hold each file content PUT until a second file is in flight too, or a short while passed.
		// Record which files were in flight when each PUT started.
		const inFlight = new Set<string>();
		const startedWith: string[][] = [];
		let release = Promise.withResolvers<void>();
		const stubbedFetch = globalThis.fetch;
		vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
			const path = typeof init?.body === "string" ? pathByContent.get(init.body) : undefined;
			if (init?.method !== "PUT" || path === undefined) {
				return await stubbedFetch(url, init);
			}
			inFlight.add(path);
			startedWith.push([...inFlight].sort());
			if (inFlight.size >= 2) {
				release.resolve();
			}
			await Promise.race([release.promise, new Promise((resolve) => setTimeout(resolve, 2_000))]);
			try {
				return await stubbedFetch(url, init);
			} finally {
				inFlight.delete(path);
				if (inFlight.size === 0) {
					release = Promise.withResolvers<void>();
				}
			}
		});

		const response = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ files }),
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as { written: Array<{ path: string }>; errors: unknown[] };
		expect(body.errors).toEqual([]);
		expect(body.written.map((item) => item.path)).toEqual(files.map((file) => file.path));
		// Wave 1 writes one file per folder, both at once. Wave 2 writes the rest.
		expect(startedWith).toHaveLength(4);
		expect(startedWith[1]).toEqual(["/a/1.md", "/b/1.md"]);
		expect(startedWith[3]).toEqual(["/a/2.md", "/b/2.md"]);
		// Each new folder was created once.
		const folders = await t.run(async (ctx) =>
			(await ctx.db.query("files_nodes").collect()).filter(
				(node) => node.kind === "folder" && !node.archiveOperationId,
			),
		);
		expect(folders.map((folder) => folder.path).sort()).toEqual(["/a", "/b"]);
	});

	test("a file whose write throws fails alone and the batch still lists the written file", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-write-many-throw" });
		const { credential } = await seed_bulk_writer_credential({ t, db, clerkSubject: "write-many-throw" });
		// A busy server can time out one call of one file. Here the stage step of the nested file throws.
		test_spy_handler(prepare_file_write, async (handler, ctx, args) => {
			if ((args as { path: string }).path === "/thrown/s/b.md") {
				throw new Error("Function execution timed out (maximum duration: 2s)");
			}
			return await handler(ctx, args);
		});
		let pathLookups = 0;
		test_spy_handler(resolve_new_node_path, async (handler, ctx, args) => {
			pathLookups += 1;
			return await handler(ctx, args);
		});

		const response = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/thrown/a.md", content: "# a\n" },
					{ path: "/thrown/s/b.md", content: "# b\n" },
				],
			}),
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			written: Array<{ path: string }>;
			errors: Array<{ path: string; errorCode: string }>;
		};
		expect(body.written.map((item) => item.path)).toEqual(["/thrown/a.md"]);
		expect(body.errors).toEqual([
			{ path: "/thrown/s/b.md", message: expect.any(String), errorCode: "storage_failure" },
		]);
		expect(await find_active_node({ t, db, path: "/thrown/a.md" })).not.toBeNull();
		expect(pathLookups, "plain paths skip the path lookup query").toBe(0);
	});

	test("a new file with too many frontmatter fields is refused alone with a clear code", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-write-many-fields" });
		const { credential } = await seed_bulk_writer_credential({ t, db, clerkSubject: "write-many-fields" });
		const with_fields = (count: number) =>
			`---\n${Array.from({ length: count }, (_, index) => `field_${index}: ${index}`).join("\n")}\n---\n\n# Body\n`;

		const response = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/fields/full.md", content: with_fields(files_metadata_MAX_FRONTMATTER_FIELDS) },
					{ path: "/fields/over.md", content: with_fields(files_metadata_MAX_FRONTMATTER_FIELDS + 1) },
				],
			}),
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as { written: Array<{ path: string }>; errors: unknown[] };
		expect(body.errors).toEqual([
			{ path: "/fields/over.md", message: expect.any(String), errorCode: "too_many_fields" },
		]);
		expect(body.written.map((item) => item.path)).toEqual(["/fields/full.md"]);
	});

	test("overwrites existing files in parallel", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-write-many-fills" });
		const { credential } = await seed_bulk_writer_credential({ t, db, clerkSubject: "write-many-fills" });
		const paths = ["/x/old.md", "/y/old.md", "/z/old.md"];
		for (const path of paths) {
			const first = await t.fetch("/api/v1/files/write", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify({ path, content: "# Old\n" }),
			});
			expect(first.status).toBe(200);
		}
		const files = paths.map((path) => ({ path, content: `# New ${path}\n` }));
		const fillContents = new Set(files.map((file) => file.content));

		// Hold each fill's first content PUT until a second fill is in flight too, or a short while
		// passed. Later PUTs of the same text come from background materialization and pass through.
		let inFlight = 0;
		let maxInFlight = 0;
		let release = Promise.withResolvers<void>();
		const stubbedFetch = globalThis.fetch;
		vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
			if (init?.method !== "PUT" || typeof init.body !== "string" || !fillContents.delete(init.body)) {
				return await stubbedFetch(url, init);
			}
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			if (inFlight >= 2) {
				release.resolve();
			}
			await Promise.race([release.promise, new Promise((resolve) => setTimeout(resolve, 1_000))]);
			try {
				return await stubbedFetch(url, init);
			} finally {
				inFlight -= 1;
				if (inFlight === 0) {
					release = Promise.withResolvers<void>();
				}
			}
		});

		const response = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ files }),
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as { written: Array<{ path: string }>; errors: unknown[] };
		expect(body.errors).toEqual([]);
		expect(body.written.map((item) => item.path)).toEqual(paths);
		// A fill holds no private storage bytes, so parallel fills do not conflict on the quota docs.
		expect(maxInFlight).toBeGreaterThan(1);
		// No fill wrote a private byte counter.
		const privateQuotas = await t.run(async (ctx) =>
			(await ctx.db.query("quotas").collect()).filter((quota) => quota.quotaName.startsWith("files_private_")),
		);
		expect(privateQuotas.map((quota) => quota.usedCount)).toEqual(privateQuotas.map(() => 0));
	});

	test("an overwrite does not need free private storage and leaves the byte counters alone", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-fill-no-hold" });
		const { credential } = await seed_bulk_writer_credential({ t, db, clerkSubject: "fill-no-hold" });
		const created = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/fill-no-hold.md", content: "# Old\n" }),
		});
		expect(created.status).toBe(200);

		// Full private storage: a new hold would be refused.
		await t.run(async (ctx) => {
			for (const quotaName of ["files_private_user_bytes", "files_private_workspace_bytes"] as const) {
				const id = await quotas_db_ensure(ctx, { ...db, quotaName, now: Date.now() });
				await ctx.db.patch("quotas", id, { maxCount: 0 });
			}
		});
		const before = await t.run(async (ctx) =>
			(await ctx.db.query("quotas").collect()).filter((quota) => quota.quotaName.startsWith("files_private_")),
		);

		const overwritten = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/fill-no-hold.md", content: "# New\n", overwrite: "replace" }),
		});
		expect(overwritten.status).toBe(200);

		const after = await t.run(async (ctx) =>
			(await ctx.db.query("quotas").collect()).filter((quota) => quota.quotaName.startsWith("files_private_")),
		);
		expect(after).toEqual(before);
		expect(await t.run(async (ctx) => await ctx.db.query("files_private_storage_reservations").collect())).toEqual([]);
	});

	test("a fill publish refused during the write deletes its trusted fill stage", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-fill-refused" });
		const { credential } = await seed_bulk_writer_credential({ t, db, clerkSubject: "fill-refused" });
		const created = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/fill-refused.md", content: "# Old\n" }),
		});
		expect(created.status).toBe(200);
		const node = await find_active_node({ t, db, path: "/fill-refused.md" });

		// Turn collaboration off while the content PUT runs. The publish then refuses with "The file
		// changed during the write", after the fill update was already staged. The write tries again
		// and fills the file as a non-collaborative file.
		const stubbedFetch = globalThis.fetch;
		let changed = false;
		vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
			if (!changed && init?.method === "PUT" && init.body === "# New\n") {
				changed = true;
				await test_run_with_flush(t, async (ctx) => {
					await ctx.db.patch("files_nodes", node!._id, { collaborationEnabled: false });
				});
			}
			return await stubbedFetch(url, init);
		});

		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/fill-refused.md", content: "# New\n", overwrite: "replace" }),
		});
		expect(changed).toBe(true);
		expect(written.status).toBe(200);
		expect(await t.run(async (ctx) => await ctx.db.query("files_yjs_trusted_update_stages").collect())).toEqual([]);
	});

	test("refuses an oversized or overfull batch", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-write-many-limits" });
		const { credential } = await seed_bulk_writer_credential({ t, db, clerkSubject: "write-many-limits" });

		// One item over the 8 MB whole-request cap is refused without being buffered.
		const oversized = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ files: [{ path: "/big.md", content: "x".repeat(8_500_000) }] }),
		});
		expect(oversized.status).toBe(413);
		expect(await oversized.json()).toEqual({ message: "Request body is too large", errorCode: "request_too_large" });

		// One item over the batch item cap fails shape validation.
		const overfull = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: Array.from({ length: 21 }, (_, index) => ({ path: `/cap/file-${index}.md`, content: "# Cap\n" })),
			}),
		});
		expect(overfull.status).toBe(400);
		expect(await overfull.json()).toEqual({ message: "Request body validation failed", errorCode: "invalid_input" });

		for (const path of ["/big.md", "/cap/file-0.md"]) {
			expect(await find_active_node({ t, db, path })).toBeNull();
		}

		// A full batch passes as the first charge on this unused key. The sharded bulk bucket reads one
		// fresh shard on that charge, so a batch cap above capacity / shards would be refused here.
		install_r2_object_reads();
		const full = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: Array.from({ length: 20 }, (_, index) => ({ path: `/cap/file-${index}.md`, content: "# Cap\n" })),
			}),
		});
		expect(full.status).toBe(200);
	});

	test("a credential revoked mid-batch aborts the request with 401", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-write-many-revoked" });
		const { credential, credentialId } = await seed_bulk_writer_credential({
			t,
			db,
			clerkSubject: "write-many-revoked",
		});

		// Revoke the credential while the second file's staged objects upload, after the first
		// file already published. The publish revalidation then refuses every later item.
		const stubbedFetch = globalThis.fetch;
		let stagedPutCount = 0;
		vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
			const urlString = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
			if (urlString.startsWith("https://r2.test/upload?key=") && init?.method === "PUT") {
				stagedPutCount += 1;
				// Each created file PUTs two staged objects, so count 3 is the second file's first PUT.
				if (stagedPutCount === 3) {
					await t.run(async (ctx) => {
						await ctx.db.patch("api_credentials", credentialId, { revokedAt: Date.now() });
					});
				}
			}
			return await stubbedFetch(url, init);
		});

		const response = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/abort/first.md", content: "# First\n" },
					{ path: "/abort/second.md", content: "# Second\n" },
					{ path: "/abort/third.md", content: "# Third\n" },
				],
			}),
		});
		expect(response.status).toBe(401);
		expect(await response.json()).toEqual({ message: "Unauthenticated", errorCode: "unauthenticated" });

		// The first file survived; the aborted items were never published and left no stage.
		expect(await find_active_node({ t, db, path: "/abort/first.md" })).not.toBeNull();
		expect(await find_active_node({ t, db, path: "/abort/second.md" })).toBeNull();
		expect(await find_active_node({ t, db, path: "/abort/third.md" })).toBeNull();
		const stages = await t.run(async (ctx) => await ctx.db.query("public_api_file_write_stages").collect());
		expect(stages).toEqual([]);
	});

	test("refuses the whole batch when one item fails validation and writes nothing", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-write-many-validation" });
		const { credential } = await seed_bulk_writer_credential({ t, db, clerkSubject: "write-many-validation" });

		const invalid = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/ok/good.md", content: "# Good\n" },
					{ path: "/bad/Bad Report.txt", content: "# Bad\n" },
				],
			}),
		});
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toEqual({
			message:
				'File name "Bad Report.txt" is not allowed. Use only lowercase letters, digits, and single "-", "_", or "." between them, with none of those at the start or end. Try "bad-report.txt".',
			errorCode: "invalid_input",
			path: "/bad/Bad Report.txt",
		});

		const duplicate = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/dup/a.md", content: "# A\n" },
					{ path: "/dup/a.md", content: "# B\n" },
				],
			}),
		});
		expect(duplicate.status).toBe(400);
		expect(await duplicate.json()).toEqual({
			message: "Duplicate path in batch",
			errorCode: "invalid_input",
			path: "/dup/a.md",
		});

		// The refused batches wrote nothing: not even their valid items exist.
		for (const path of ["/ok/good.md", "/dup/a.md"]) {
			expect(await find_active_node({ t, db, path })).toBeNull();
		}
		const stages = await t.run(async (ctx) => await ctx.db.query("public_api_file_write_stages").collect());
		expect(stages).toEqual([]);
	});

	test("a per-item conflict leaves the other items written and reported", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-write-many-conflict" });
		const { credential } = await seed_bulk_writer_credential({ t, db, clerkSubject: "write-many-conflict" });

		const first = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/bulk-c/existing.md", content: "# Existing\n" }),
		});
		expect(first.status).toBe(200);

		const response = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/bulk-c/new-1.md", content: "# New one\n" },
					{ path: "/bulk-c/existing.md", content: "# Clobber\n", overwrite: "fail" },
					{ path: "/bulk-c/new-2.md", content: "# New two\n" },
				],
			}),
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			written: Array<{ path: string; nodeId: string; contentType: string }>;
			errors: Array<{ path: string; message: string; errorCode: string }>;
		};
		expect(body.written.map((file) => file.path)).toEqual(["/bulk-c/new-1.md", "/bulk-c/new-2.md"]);
		expect(body.errors).toEqual([
			{ path: "/bulk-c/existing.md", message: "A file already exists at this path", errorCode: "file_exists" },
		]);

		// The item after the conflict was still written.
		expect(await find_active_node({ t, db, path: "/bulk-c/new-2.md" })).not.toBeNull();
	});

	test("refuses read-only keys and public API grants", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-write-many-scope" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "write-many-scope",
			external_id: db.userId,
		});
		const readOnly = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Read only",
			scopes: ["files:list", "files:read"],
		});
		expect(readOnly._nay).toBeUndefined();

		const files = [{ path: "/refused/a.md", content: "# A\n" }];
		const readOnlyResponse = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(readOnly._yay!.credential),
			body: JSON.stringify({ files }),
		});
		expect(readOnlyResponse.status).toBe(403);

		const grantToken = "ab".repeat(32);
		await seed_public_api_grant({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			token: grantToken,
		});
		const grantResponse = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(grantToken),
			body: JSON.stringify({ files }),
		});
		expect(grantResponse.status).toBe(403);

		expect(await find_active_node({ t, db, path: "/refused/a.md" })).toBeNull();
	});

	test("skipIfUnchanged marks unchanged items and still writes changed ones", async () => {
		vi.useFakeTimers();
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-write-many-skip" });
		const { credential } = await seed_bulk_writer_credential({ t, db, clerkSubject: "write-many-skip" });

		const stable = "# Stable\n\nSame on both runs\n";
		const firstRun = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/rerun/stable.md", content: stable },
					{ path: "/rerun/changed.md", content: "# Before\n" },
				],
			}),
		});
		expect(firstRun.status).toBe(200);
		const firstBody = (await firstRun.json()) as { written: Array<{ path: string; nodeId: string }> };
		const stableNodeId = firstBody.written[0]!.nodeId;

		const count_stable_snapshots = async () =>
			await t.run(
				async (ctx) =>
					(await ctx.db.query("files_snapshots").collect()).filter((snapshot) => snapshot.fileNodeId === stableNodeId)
						.length,
			);
		const stableSnapshotsBefore = await count_stable_snapshots();

		const rerun = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/rerun/stable.md", content: stable },
					{ path: "/rerun/changed.md", content: "# After\n" },
				],
				skipIfUnchanged: true,
			}),
		});
		expect(rerun.status).toBe(200);
		const rerunBody = (await rerun.json()) as {
			written: Array<{ path: string; nodeId: string; contentType: string; unchanged?: boolean }>;
			errors: Array<unknown>;
		};
		expect(rerunBody.errors).toEqual([]);
		expect(rerunBody.written).toEqual([
			{
				path: "/rerun/stable.md",
				nodeId: stableNodeId,
				contentType: "text/markdown;charset=utf-8",
				revision: expect.any(String),
				size: expect.any(Number),
				contentChanged: false,
				normalizations: [],
				usedEditorText: false,
				unchanged: true,
			},
			{
				path: "/rerun/changed.md",
				nodeId: firstBody.written[1]!.nodeId,
				contentType: "text/markdown;charset=utf-8",
				revision: expect.any(String),
				size: expect.any(Number),
				contentChanged: false,
				normalizations: [],
				usedEditorText: false,
			},
		]);

		// The unchanged file gained no new version snapshot; the changed one was rewritten.
		expect(await count_stable_snapshots()).toBe(stableSnapshotsBefore);
		await finish_saved_file_content(t, firstBody.written[1]!.nodeId as Id<"files_nodes">);
		const readResponse = await t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/rerun/changed.md" }),
		});
		expect(readResponse.status).toBe(200);
		expect(await readResponse.text()).toContain("After");
	});

	test("an exhausted bulk bucket rejects the whole batch before any write", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-write-many-rate" });
		const { credential } = await seed_bulk_writer_credential({ t, db, clerkSubject: "write-many-rate" });

		// The bucket has 4 shards of 25 tokens. With a fixed `Math.random`, every charge reads the
		// same two shards, so two charges of 25 spend every token this key can reach.
		vi.spyOn(Math, "random").mockReturnValue(0);
		for (let index = 0; index < 2; index += 1) {
			const drained = await t.run(async (ctx) =>
				rate_limiter_limit_by_key(ctx, {
					name: "public_api_files_write_bulk",
					key: `user_api_key:${credential.split(".")[0]}`,
					count: 25,
				}),
			);
			expect(drained).toBeNull();
		}

		const blocked = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: Array.from({ length: 20 }, (_, index) => ({
					path: `/blocked/file-${index}.md`,
					content: "# Blocked\n",
				})),
			}),
		});
		expect(blocked.status).toBe(429);
		const blockedBody = (await blocked.json()) as { message: string; retryAfterMs: number };
		expect(typeof blockedBody.retryAfterMs).toBe("number");

		// The refused batch staged and wrote nothing.
		expect(await find_active_node({ t, db, path: "/blocked/file-0.md" })).toBeNull();
		const stages = await t.run(async (ctx) => await ctx.db.query("public_api_file_write_stages").collect());
		expect(stages).toEqual([]);
	});
});

/**
 * Push an empty editor update after each of the next `count` R2 uploads, like someone typing while
 * a write uploads its staged objects.
 */
function type_during_r2_uploads(args: {
	t: ReturnType<typeof test_convex>;
	db: Awaited<ReturnType<typeof seed_signed_in_membership>>;
	nodeId: Id<"files_nodes">;
	count: number;
}) {
	const upload = globalThis.fetch;
	let left = args.count;
	vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
		const response = await upload(url, init);
		if (init?.method === "PUT" && left > 0) {
			left--;
			await test_push_empty_yjs_update(args.t, { ...args.db, nodeId: args.nodeId });
		}
		return response;
	});
}

/**
 * A member with a personal key, and helpers that write and read one text file with it.
 */
async function seed_revision_writer(
	clerkUserId: string,
	scopes: Array<"files:read" | "files:write"> = ["files:read", "files:write"],
) {
	const t = test_convex();
	install_r2_object_reads();
	const db = await seed_signed_in_membership({ t, clerkUserId });
	const asUser = t.withIdentity({ issuer: "https://clerk.test", subject: clerkUserId, external_id: db.userId });
	const created = await asUser.mutation(api.public_api.api_credential_create, {
		serviceAccountId: null,
		membershipId: db.membershipId,
		name: "Revision writer",
		scopes,
	});
	if (created._nay) throw new Error(created._nay.message);
	const credential = created._yay.credential;
	const write = (body: Record<string, unknown>) =>
		t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/revision/notes.md", ...body }),
		});
	const read = (path = "/revision/notes.md") =>
		t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path }),
		});
	return { t, db, asUser, credential, credentialId: created._yay.credentialId, write, read };
}

describe("files write conflicts", () => {
	test("a write returns the revision and size that the next read shows", async () => {
		const { write, read } = await seed_revision_writer("clerk-revision-response");

		const written = await write({ content: String.fromCharCode(0xfeff) + "# Title\r\n\r\nCafé\r\n" });
		expect(written.status).toBe(200);
		const body = (await written.json()) as { revision: string; size: number; contentChanged: boolean };
		// The CRLF line endings are saved as LF and the BOM is removed. The answer names both rules.
		expect(body).toMatchObject({
			size: new TextEncoder().encode("# Title\n\nCafé\n").length,
			contentChanged: true,
			normalizations: ["line_endings", "bom_removed"],
			usedEditorText: false,
		});

		const response = await read();
		expect(response.headers.get("X-File-Revision")).toBe(body.revision);
		expect(response.headers.get("X-File-Is-Latest")).toBe("true");
		expect(await response.text()).toBe("# Title\n\nCafé\n");
	});

	test("a conditional write fills only the saved revision the caller read", async () => {
		const { t, db, write, read } = await seed_revision_writer("clerk-revision-conditional");
		const first = await write({ content: "# One\n" });
		const { nodeId, revision: firstRevision } = (await first.json()) as { nodeId: Id<"files_nodes">; revision: string };

		for (const extra of [{ expectedRevision: firstRevision, overwrite: "fail" }, { expectedRevision: null }]) {
			const refused = await write({ content: "# Bad\n", ...extra });
			expect(refused.status).toBe(400);
			expect(await refused.json()).toMatchObject({ errorCode: "invalid_input" });
		}

		const second = await write({ content: "# Two\n", expectedRevision: firstRevision });
		expect(second.status).toBe(200);
		const secondRevision = ((await second.json()) as { revision: string }).revision;
		expect(secondRevision).not.toBe(firstRevision);

		// A second writer with the same old revision loses, also when its text matches the saved text.
		for (const body of [{ content: "# Stale\n" }, { content: "# Two\n", skipIfUnchanged: true }]) {
			const stale = await write({ ...body, expectedRevision: firstRevision });
			expect(stale.status).toBe(409);
			expect(await stale.json()).toMatchObject({ errorCode: "file_changed" });
		}
		const skipped = await write({ content: "# Two\n", expectedRevision: secondRevision, skipIfUnchanged: true });
		expect(await skipped.json()).toMatchObject({ unchanged: true, revision: secondRevision });

		// A conditional write never creates a file.
		const missing = await write({ path: "/revision/missing.md", content: "# New\n", expectedRevision: secondRevision });
		expect(missing.status).toBe(409);
		expect(await missing.json()).toMatchObject({ errorCode: "file_changed" });
		expect((await read("/revision/missing.md")).status).toBe(404);

		// Someone types. The saved text is no longer the latest text, so even the new revision is refused.
		await test_push_empty_yjs_update(t, { ...db, nodeId });
		const typed = await read();
		expect(typed.headers.get("X-File-Is-Latest")).toBe("false");
		const typedRevision = typed.headers.get("X-File-Revision")!;
		expect(typedRevision).not.toBe(secondRevision);
		const notLatest = await write({ content: "# Three\n", expectedRevision: typedRevision });
		expect(notLatest.status).toBe(409);
		expect(await notLatest.json()).toMatchObject({ errorCode: "file_not_latest" });
		expect(await (await read()).text()).toBe("# Two\n");
	});

	test("the publish checks the revision again after prepare", async () => {
		const { t, db, credentialId, write } = await seed_revision_writer("clerk-revision-publish");
		const first = await write({ content: "# One\n" });
		const { nodeId, revision } = (await first.json()) as { nodeId: Id<"files_nodes">; revision: string };
		const sequenceId = await t.run(async (ctx) => (await ctx.db.get("files_nodes", nodeId))!.yjsLastSequenceId!);

		const prepared = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			principalRef: { kind: "user_api_key", credentialId },
			path: "/revision/notes.md",
			overwrite: "replace",
			contentType: "text/markdown;charset=utf-8",
			yjsRootKind: "rich_text",
			contentSize: 9,
			yjsSnapshotSize: 0,
			expectedRevision: revision,
		});
		if (prepared._nay) throw new Error(prepared._nay.message);

		// The file changes between prepare and publish.
		await test_push_empty_yjs_update(t, { ...db, nodeId });
		const published = await t.mutation(internal.public_api.publish_file_fill, {
			stageId: prepared._yay.stageId,
			content: "# Change\n",
			expectedNodeId: nodeId,
			expectedYjsLastSequenceId: sequenceId,
			expectedRevision: revision,
		});
		expect(published._nay?.name).toBe("file_changed");
	});

	test("a write to a file that needs repair answers file_needs_repair", async () => {
		const { t, write } = await seed_revision_writer("clerk-revision-repair");
		const first = await write({ content: "# One\n" });
		const { nodeId, revision } = (await first.json()) as { nodeId: Id<"files_nodes">; revision: string };
		await test_run_with_flush(t, async (ctx) => {
			await ctx.db.patch("files_nodes", nodeId, { contentShapeMismatchAt: Date.now() });
		});

		for (const body of [{ content: "# Two\n" }, { content: "# Two\n", expectedRevision: revision }]) {
			const refused = await write(body);
			expect(refused.status).toBe(409);
			expect(await refused.json()).toMatchObject({ errorCode: "file_needs_repair" });
		}

		// A document whose roots do not fit the file's shape cannot be rebuilt at all.
		const plain = await write({ path: "/revision/plain.txt", content: "one\n" });
		const plainNodeId = ((await plain.json()) as { nodeId: Id<"files_nodes"> }).nodeId;
		await test_run_with_flush(t, async (ctx) => {
			await ctx.db.patch("files_nodes", plainNodeId, { textKind: "rich_text", contentShapeMismatchAt: Date.now() });
		});
		const refused = await write({ path: "/revision/plain.txt", content: "two\n" });
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({ errorCode: "file_needs_repair" });
	});

	test("write-many checks each item's revision on its own", async () => {
		const { t, credential, write } = await seed_revision_writer("clerk-revision-many");
		const revisions: Record<string, string> = {};
		for (const path of ["/revision/a.md", "/revision/b.md"]) {
			const written = await write({ path, content: "# Before\n" });
			revisions[path] = ((await written.json()) as { revision: string }).revision;
		}
		await write({ path: "/revision/a.md", content: "# Changed\n" });
		const write_many = (files: Array<Record<string, unknown>>) =>
			t.fetch("/api/v1/files/write-many", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify({ files }),
			});

		const refused = await write_many([
			{ path: "/revision/a.md", content: "# A\n", expectedRevision: revisions["/revision/a.md"], overwrite: "fail" },
		]);
		expect(refused.status).toBe(400);

		const response = await write_many([
			{ path: "/revision/a.md", content: "# A\n", expectedRevision: revisions["/revision/a.md"] },
			{ path: "/revision/b.md", content: "# B\n", expectedRevision: revisions["/revision/b.md"] },
		]);
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			written: Array<{ path: string; revision: string }>;
			errors: Array<{ path: string; errorCode: string }>;
		};
		expect(body.errors).toEqual([expect.objectContaining({ path: "/revision/a.md", errorCode: "file_changed" })]);
		expect(body.written).toEqual([expect.objectContaining({ path: "/revision/b.md", revision: expect.any(String) })]);
	});

	test("a write tries again when someone types during it, and gives up after three attempts", async () => {
		const { t, db, write, read } = await seed_revision_writer("clerk-revision-retry");
		const first = await write({ content: "# One\n" });
		const { nodeId } = (await first.json()) as { nodeId: Id<"files_nodes"> };

		type_during_r2_uploads({ t, db, nodeId, count: 1 });
		const retried = await write({ content: "# Two\n" });
		expect(retried.status).toBe(200);
		expect(await (await read()).text()).toBe("# Two\n");

		type_during_r2_uploads({ t, db, nodeId, count: Number.POSITIVE_INFINITY });
		const busy = await write({ content: "# Three\n" });
		expect(busy.status).toBe(409);
		expect(await busy.json()).toMatchObject({ errorCode: "file_busy" });
		expect(await (await read()).text()).toBe("# Two\n");
		const stages = await t.run(async (ctx) => await ctx.db.query("public_api_file_write_stages").collect());
		expect(stages).toEqual([]);
	});

	test("a write over too many unsaved editor updates answers file_busy or file_needs_repair and leaves no stage", async () => {
		const { t, credential, write, read } = await seed_revision_writer("clerk-revision-budget");
		const first = await write({ content: "# One\n" });
		const { nodeId } = (await first.json()) as { nodeId: Id<"files_nodes"> };
		const set_budget = (budget: { unmaterializedUpdateCount: number; unmaterializedUpdateBytes: number }) =>
			t.run(async (ctx) => {
				const { db } = files_content_heads_db_wrap(ctx);
				const node = await db.get("files_nodes", nodeId);
				await db.patch("files_yjs_docs_last_sequences", node!.yjsLastSequenceId!, budget);
			});

		// Someone's typing filled the update budget, and the background save has not run yet.
		await set_budget({
			unmaterializedUpdateCount: files_MAX_UNMATERIALIZED_YJS_UPDATE_COUNT,
			unmaterializedUpdateBytes: 0,
		});
		const busy = await write({ content: "# Two\n" });
		expect(busy.status).toBe(409);
		expect(await busy.json()).toMatchObject({ errorCode: "file_busy" });
		expect(await (await read()).text()).toBe("# One\n");

		// The typed text is too large to save, so the background save can never free the budget. Only the
		// Yjs reserve gate sees a full byte budget, because it needs the size of the write's own update.
		await t.run(async (ctx) => {
			const { db } = files_content_heads_db_wrap(ctx);
			await db.patch("files_nodes", nodeId, { contentTooLargeByteSize: 1_000_000 });
		});
		await set_budget({
			unmaterializedUpdateCount: 0,
			unmaterializedUpdateBytes: files_MAX_UNMATERIALIZED_YJS_UPDATE_BYTES,
		});
		const refused = await write({ content: "# Two\n" });
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({ errorCode: "file_needs_repair" });
		expect(await (await read()).text()).toBe("# One\n");

		// The settle marker is still set from the step above. A full update count is known before the write,
		// so it is refused before any answer about the text.
		await set_budget({
			unmaterializedUpdateCount: files_MAX_UNMATERIALIZED_YJS_UPDATE_COUNT,
			unmaterializedUpdateBytes: 0,
		});
		const edited = await t.fetch("/api/v1/files/edit", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/revision/notes.md", oldText: "missing", newText: "x" }),
		});
		expect(edited.status).toBe(409);
		expect(await edited.json()).toMatchObject({ errorCode: "file_needs_repair" });

		const stages = await t.run(async (ctx) => await ctx.db.query("public_api_file_write_stages").collect());
		expect(stages).toEqual([]);
	});

	test("a write whose file moved away during the upload creates a new file at the path, not the moved file's repair state", async () => {
		const { t, db, asUser, write, read } = await seed_revision_writer("clerk-revision-moved-repair");
		const first = await write({ content: "A" });
		const { nodeId } = (await first.json()) as { nodeId: Id<"files_nodes"> };
		// The first write queues an index run before the rename below. The rename runs with fake timers,
		// so finish the index run here. Under load it is often not done yet.
		await test_finish_file_index(t, nodeId);

		// While the write uploads, the file is renamed away. It also can never be saved again. Its text
		// is too large, and its update count is full.
		const upload = globalThis.fetch;
		let moved = false;
		vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
			const response = await upload(url, init);
			if (init?.method === "PUT" && !moved) {
				moved = true;
				const renamed = await test_rename_node(t, asUser, { membershipId: db.membershipId, nodeId, path: "moved.md" });
				if (renamed._nay) throw new Error(renamed._nay.message);
				await t.run(async (ctx) => {
					const contentHeads = files_content_heads_db_wrap(ctx);
					await contentHeads.db.patch("files_nodes", nodeId, { contentTooLargeByteSize: 1_000_000 });
					const node = await contentHeads.db.get("files_nodes", nodeId);
					await contentHeads.db.patch("files_yjs_docs_last_sequences", node!.yjsLastSequenceId!, {
						unmaterializedUpdateCount: files_MAX_UNMATERIALIZED_YJS_UPDATE_COUNT,
					});
				});
			}
			return response;
		});
		const written = await write({ content: "B" });
		expect(written.status).toBe(200);
		expect(await (await read()).text()).toBe("B");
		expect(await (await read("/revision/moved.md")).text()).toBe("A");
	});
});

describe("files edit and append", () => {
	function change_file(
		writer: Awaited<ReturnType<typeof seed_revision_writer>>,
		route: "edit" | "append",
		body: Record<string, unknown>,
	) {
		return writer.t.fetch(`/api/v1/files/${route}`, {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({ path: "/revision/notes.md", ...body }),
		});
	}

	test("an edit or append changes only its own part of the saved bytes", async () => {
		const writer = await seed_revision_writer("clerk-edit-exact");
		// The app editor would save this with one blank line instead of three.
		await writer.write({ content: "# Title\n\n\n\nBody two\n" });

		const edited = await change_file(writer, "edit", { oldText: "two", newText: "three" });
		expect(edited.status).toBe(200);
		const editedBody = (await edited.json()) as { revision: string };
		expect(editedBody).toMatchObject({
			size: new TextEncoder().encode("# Title\n\n\n\nBody three\n").length,
			contentChanged: false,
		});
		expect(await (await writer.read()).text()).toBe("# Title\n\n\n\nBody three\n");

		const appended = await change_file(writer, "append", { content: "tail", expectedRevision: editedBody.revision });
		expect(appended.status).toBe(200);
		expect(await (await writer.read()).text()).toBe("# Title\n\n\n\nBody three\ntail");

		// A retry with the old revision cannot append twice.
		const retried = await change_file(writer, "append", { content: "tail", expectedRevision: editedBody.revision });
		expect(retried.status).toBe(409);
		expect(await retried.json()).toMatchObject({ errorCode: "file_changed" });

		const missing = await change_file(writer, "edit", { path: "/revision/missing.md", oldText: "a", newText: "b" });
		expect(missing.status).toBe(404);
		expect(await missing.json()).toMatchObject({ errorCode: "not_found" });
	});

	test("an edit refuses a missing or repeated match, and can empty the file", async () => {
		const writer = await seed_revision_writer("clerk-edit-match");
		await writer.write({ content: "aaa\n" });

		const notFound = await change_file(writer, "edit", { oldText: "b", newText: "c" });
		expect(notFound.status).toBe(409);
		expect(await notFound.json()).toMatchObject({ errorCode: "text_not_found" });
		// "aa" matches at the first and the second "a". Overlapping matches count.
		const notUnique = await change_file(writer, "edit", { oldText: "aa", newText: "b" });
		expect(notUnique.status).toBe(409);
		expect(await notUnique.json()).toMatchObject({ errorCode: "text_not_unique" });
		// A stale revision is refused before the match, like a save would refuse it.
		const stale = await change_file(writer, "edit", { oldText: "b", newText: "c", expectedRevision: "0".repeat(64) });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ errorCode: "file_changed" });

		for (const [route, body] of [
			["edit", { oldText: "aaa", newText: "aaa" }],
			["append", { content: "" }],
		] as const) {
			const same = await change_file(writer, route, body);
			expect(await same.json()).toMatchObject({ unchanged: true });
		}

		const emptied = await change_file(writer, "edit", { oldText: "aaa\n", newText: "" });
		expect(await emptied.json()).toMatchObject({ size: 0, contentChanged: false });
		expect(await (await writer.read()).text()).toBe("");
	});

	test("an edit while someone types starts from the editor text", async () => {
		const writer = await seed_revision_writer("clerk-edit-live");
		const written = await writer.write({ content: "# Title\n\n\n\nBody two\n" });
		const { nodeId } = (await written.json()) as { nodeId: Id<"files_nodes"> };
		await test_push_empty_yjs_update(writer.t, { ...writer.db, nodeId });

		const edited = await change_file(writer, "edit", { oldText: "two", newText: "three" });
		expect(edited.status).toBe(200);
		expect(await edited.json()).toMatchObject({ contentChanged: true, normalizations: [], usedEditorText: true });
		const text = await (await writer.read()).text();
		expect(text).toContain("three");
		expect(text).not.toBe("# Title\n\n\n\nBody three\n");
	});

	test("an edit keeps a save that lands while it uploads", async () => {
		const writer = await seed_revision_writer("clerk-edit-concurrent");
		await writer.write({ content: "# A\n\nBody two\n", nonCollaborative: true });

		// Another writer saves while the edit uploads its text. The edit then tries again on that save.
		const upload = globalThis.fetch;
		let saved = false;
		vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
			const response = await upload(url, init);
			if (init?.method === "PUT" && !saved) {
				saved = true;
				expect((await writer.write({ content: "# B\n\nBody two\n" })).status).toBe(200);
			}
			return response;
		});
		const edited = await change_file(writer, "edit", { oldText: "two", newText: "three" });
		expect(edited.status).toBe(200);
		expect(await (await writer.read()).text()).toBe("# B\n\nBody three\n");
	});

	test("two equal appends at the same time both land", async () => {
		const writer = await seed_revision_writer("clerk-append-twice");
		await writer.write({ content: "A" });

		// The first append reads the file, then the second one saves the same result. The first append's
		// later no-op check then finds its own result saved, but it still has to append.
		//
		// A request cannot run inside another one's query in convex-test, so replay the reads instead:
		// a no-op append records the two reads the first append makes before its no-op check.
		let mode: "record" | "replay" | "live" = "record";
		const recorded = new Map<unknown, unknown>();
		for (const registered of [get_file_content_materialization_state, read_file_content_from_chunks]) {
			test_spy_handler(registered, async (handler, ctx, args) => {
				if (mode === "replay" && recorded.has(registered)) {
					const result = recorded.get(registered);
					recorded.delete(registered);
					return result as null;
				}
				const result = await handler(ctx, args);
				if (mode === "record" && !recorded.has(registered)) recorded.set(registered, result);
				return result;
			});
		}
		expect(await (await change_file(writer, "append", { content: "" })).json()).toMatchObject({ unchanged: true });

		mode = "live";
		expect((await change_file(writer, "append", { content: "B" })).status).toBe(200);
		mode = "replay";
		expect((await change_file(writer, "append", { content: "B" })).status).toBe(200);
		expect(await (await writer.read()).text()).toBe("ABB");
	});

	test("an edit or append whose file moved after its lookup tries again on the file now there", async () => {
		// The lookup finds a file that is then no longer at the path, and the text read finds another file
		// there. A request cannot run inside another one's query in convex-test, so let the first lookup
		// return a file from another path instead.
		//
		// A plain file then has no old text, while a collaborative edit builds from the old file's
		// document and finds no match there. Both must try again instead of answering about the old file.
		for (const [nonCollaborative, route, body, expected] of [
			[true, "append", { content: "B" }, "AB"],
			[false, "edit", { oldText: "A", newText: "C" }, "C"],
		] as const) {
			const writer = await seed_revision_writer(`clerk-moved-${route}`);
			await writer.write({ path: "/revision/old.md", content: "old", nonCollaborative });
			await writer.write({ content: "A", nonCollaborative });

			let looked = false;
			test_spy_handler(get_by_path, async (handler, ctx, args) => {
				if (looked) return await handler(ctx, args);
				looked = true;
				return await handler(ctx, { ...(args as object), path: "/revision/old.md" });
			});
			const changed = await change_file(writer, route, body);
			expect(changed.status).toBe(200);
			expect(await (await writer.read()).text()).toBe(expected);
			expect(await (await writer.read("/revision/old.md")).text()).toBe("old");
		}
	});

	test("an append whose staged update another write replaced tries again", async () => {
		const writer = await seed_revision_writer("clerk-append-stage");
		await writer.write({ content: "A" });

		// Another write by the same user stages its own update for this file before this append
		// publishes. That deletes this append's staged update.
		let replaced = false;
		test_spy_handler(stage_trusted_yjs_update, async (handler, ctx, args) => {
			const staged = await handler(ctx, args);
			if (!replaced) {
				replaced = true;
				await handler(ctx, args);
			}
			return staged;
		});
		const appended = await change_file(writer, "append", { content: "B" });
		expect(appended.status).toBe(200);
		expect(await (await writer.read()).text()).toBe("AB");
	});

	test("an edit checks the current file and key after it reads the text", async () => {
		const writer = await seed_revision_writer("clerk-edit-after-read");
		const written = await writer.write({ content: "aaa\n" });
		const { nodeId } = (await written.json()) as { nodeId: Id<"files_nodes"> };

		// Change the file or the key while the edit reads the saved document from R2.
		const stubbedFetch = globalThis.fetch;
		let change: ((ctx: MutationCtx) => Promise<void>) | null = null;
		vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
			const urlString = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
			if (change && urlString.startsWith("https://r2.test/object?key=")) {
				const run = change;
				change = null;
				await writer.t.run(async (ctx) => await run(ctx));
			}
			return await stubbedFetch(url, init);
		});

		// Background work marks the document too large to save while the edit reads it.
		change = async (ctx) => {
			await files_content_heads_db_wrap(ctx).db.patch("files_nodes", nodeId, {
				contentYjsStateTooLargeByteSize: 5_000_000,
			});
		};
		const marked = await change_file(writer, "edit", { oldText: "b", newText: "c" });
		expect(marked.status).toBe(409);
		expect(await marked.json()).toMatchObject({ errorCode: "file_needs_repair" });
		await writer.t.run(async (ctx) => {
			await files_content_heads_db_wrap(ctx).db.patch("files_nodes", nodeId, { contentYjsStateTooLargeByteSize: null });
		});

		// A key revoked during the read gets the same answer whether or not the text matches.
		change = async (ctx) => {
			await ctx.db.patch("api_credentials", writer.credentialId, { revokedAt: Date.now() });
		};
		const revoked = await change_file(writer, "edit", { oldText: "b", newText: "c" });
		expect(revoked.status).toBe(401);
		expect(await revoked.json()).toMatchObject({ errorCode: "unauthenticated" });
	});

	test("an edit needs a key that can read the file", async () => {
		const writer = await seed_revision_writer("clerk-edit-scope", ["files:write"]);
		await writer.write({ content: "# One\n" });

		const refused = await change_file(writer, "append", { content: "tail" });
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({ errorCode: "permission_denied" });

		const noKey = await writer.t.fetch("/api/v1/files/append", {
			method: "POST",
			body: JSON.stringify({ path: "/revision/notes.md", content: "tail" }),
		});
		expect(noKey.status).toBe(401);
		expect(await noKey.json()).toMatchObject({ errorCode: "unauthenticated" });
	});
});

describe("files write billing", () => {
	async function seed_billing_writer(args: { t: ReturnType<typeof test_convex>; clerkSubject: string }) {
		const db = await seed_signed_in_membership({ t: args.t, clerkUserId: `clerk-${args.clerkSubject}` });
		const asUser = args.t.withIdentity({
			issuer: "https://clerk.test",
			subject: args.clerkSubject,
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Billing writer",
			scopes: ["files:list", "files:read", "files:write"],
		});
		expect(created._nay).toBeUndefined();
		return { db, credential: created._yay!.credential };
	}

	/**
	 * Move the payer to Free and empty the meter, which is the only state the credit gate refuses.
	 */
	async function drain_credits(args: { t: ReturnType<typeof test_convex>; userId: Id<"users"> }) {
		await args.t.run(async (ctx) => {
			await test_mocks_fill_db_with.plan(ctx, { userId: args.userId, plan: "Free" });
			const snapshot = await ctx.db
				.query("billing_usage_snapshots")
				.withIndex("by_user", (q) => q.eq("userId", args.userId))
				.first();
			if (!snapshot?.meter) {
				throw new Error("Expected a seeded usage snapshot");
			}
			await ctx.db.patch("billing_usage_snapshots", snapshot._id, {
				meter: { ...snapshot.meter, balance: 0 },
			});
		});
	}

	function spy_billing_enqueue() {
		const spy = vi
			.spyOn(Workpool.prototype, "enqueueAction")
			.mockResolvedValue("work_public_api_billing_test" as never);
		// Generated-API references are proxies without stable identity, so compare function names.
		const ingestName = getFunctionName(internal.billing.ingest_events);
		const file_save_events = () =>
			spy.mock.calls
				.filter((call) => getFunctionName(call[1] as never) === ingestName)
				.flatMap((call) => (call[2] as { events: Array<Record<string, unknown>> }).events);
		return { spy, file_save_events };
	}

	async function read_version_snapshot_asset_ids(args: {
		t: ReturnType<typeof test_convex>;
		db: Awaited<ReturnType<typeof seed_signed_in_membership>>;
		nodeId: string;
	}) {
		return await args.t.run(async (ctx) => {
			const snapshots = await ctx.db
				.query("files_snapshots")
				.withIndex("by_organization_workspace_fileNode_archivedAt", (q) =>
					q
						.eq("organizationId", args.db.organizationId)
						.eq("workspaceId", args.db.workspaceId)
						.eq("fileNodeId", args.nodeId as Id<"files_nodes">),
				)
				.order("asc")
				.collect();
			return snapshots.map((snapshot) => snapshot.assetId);
		});
	}

	test("the write route refuses with 402 when the payer has no credits and writes nothing", async () => {
		const t = test_convex();
		const { db, credential } = await seed_billing_writer({ t, clerkSubject: "write-billing-402" });
		await drain_credits({ t, userId: db.userId });

		const refused = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/billing/refused.md", content: "# Refused\n" }),
		});
		expect(refused.status).toBe(402);
		expect(await refused.json()).toEqual({ message: "Insufficient funds", errorCode: "insufficient_funds" });

		const node = await t.run(async (ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", db.organizationId)
						.eq("workspaceId", db.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/billing/refused.md")
						.eq("archiveOperationId", null),
				)
				.first(),
		);
		expect(node).toBeNull();
	});

	test("a create and a fill each emit one file_save with their content snapshot asset id", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const { db, credential } = await seed_billing_writer({ t, clerkSubject: "write-billing-emit" });
		const { file_save_events } = spy_billing_enqueue();

		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/billing/report.md", content: "# Report\n" }),
		});
		expect(written.status).toBe(200);
		const writtenBody = (await written.json()) as { nodeId: string };

		const filled = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/billing/report.md", content: "# Report\n\nFilled\n" }),
		});
		expect(filled.status).toBe(200);
		expect(((await filled.json()) as { nodeId: string }).nodeId).toBe(writtenBody.nodeId);

		// The create's version part is the staged content snapshot that became the first version
		// snapshot; the fill's is the snapshot its own publish stored. One version-snapshot row per
		// committed write, in order.
		const snapshotAssetIds = await read_version_snapshot_asset_ids({ t, db, nodeId: writtenBody.nodeId });
		expect(snapshotAssetIds).toHaveLength(2);
		await test_drain_billing_usage_event_outbox(t);
		const events = file_save_events();
		expect(events).toHaveLength(2);
		for (const [index, event] of events.entries()) {
			expect(event).toEqual(
				expect.objectContaining({
					name: "file_save",
					externalCustomerId: db.userId,
					externalMemberId: db.userId,
					externalId: `file_save::${db.userId}::${db.userId}::${db.organizationId}::${db.workspaceId}::${writtenBody.nodeId}::${snapshotAssetIds[index]}`,
					metadata: expect.objectContaining({
						amount: 1,
						actorUserId: db.userId,
						billedUserId: db.userId,
						version: String(snapshotAssetIds[index]),
					}),
				}),
			);
		}
	});

	test("a write that tries again saves one version and emits one file_save", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const { db, credential } = await seed_billing_writer({ t, clerkSubject: "write-billing-retry" });
		const { file_save_events } = spy_billing_enqueue();
		const write = (content: string) =>
			t.fetch("/api/v1/files/write", {
				method: "POST",
				headers: auth_headers(credential),
				body: JSON.stringify({ path: "/billing/retry.md", content }),
			});

		const written = await write("# One\n");
		const { nodeId } = (await written.json()) as { nodeId: Id<"files_nodes"> };
		type_during_r2_uploads({ t, db, nodeId, count: 1 });
		expect((await write("# Two\n")).status).toBe(200);

		expect(await read_version_snapshot_asset_ids({ t, db, nodeId })).toHaveLength(2);
		await test_drain_billing_usage_event_outbox(t);
		expect(file_save_events()).toHaveLength(2);
	});

	test("a skipIfUnchanged no-op emits nothing but is still gated", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const { db, credential } = await seed_billing_writer({ t, clerkSubject: "write-billing-skip" });
		const { file_save_events } = spy_billing_enqueue();

		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/billing/skip.md", content: "# Same\n" }),
		});
		expect(written.status).toBe(200);
		await test_drain_billing_usage_event_outbox(t);
		expect(file_save_events()).toHaveLength(1);

		const unchanged = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/billing/skip.md", content: "# Same\n", skipIfUnchanged: true }),
		});
		expect(unchanged.status).toBe(200);
		expect(((await unchanged.json()) as { unchanged?: boolean }).unchanged).toBe(true);
		// No publish happened, so no second event.
		await test_drain_billing_usage_event_outbox(t);
		expect(file_save_events()).toHaveLength(1);

		// The gate runs before the unchanged comparison: a broke Free payer is refused even for a
		// write that would have changed nothing.
		await drain_credits({ t, userId: db.userId });
		const refused = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/billing/skip.md", content: "# Same\n", skipIfUnchanged: true }),
		});
		expect(refused.status).toBe(402);
		expect(await refused.json()).toEqual({ message: "Insufficient funds", errorCode: "insufficient_funds" });
	});

	test("touch stays free: a broke payer still creates empty placeholders and no event is sent", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const { db, credential } = await seed_billing_writer({ t, clerkSubject: "write-billing-touch" });
		const { file_save_events } = spy_billing_enqueue();
		await drain_credits({ t, userId: db.userId });

		const touched = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ paths: ["/billing/placeholder.md"] }),
		});
		expect(touched.status).toBe(200);
		const touchedBody = (await touched.json()) as { files: Array<{ path: string; created: boolean }> };
		expect(touchedBody.files).toEqual([expect.objectContaining({ path: "/billing/placeholder.md", created: true })]);
		await test_drain_billing_usage_event_outbox(t);
		expect(file_save_events()).toHaveLength(0);
	});

	test("write-many refuses the whole batch with 402 and stages nothing", async () => {
		const t = test_convex();
		const { db, credential } = await seed_billing_writer({ t, clerkSubject: "write-many-billing-402" });
		await drain_credits({ t, userId: db.userId });

		const refused = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/billing/batch-1.md", content: "# One\n" },
					{ path: "/billing/batch-2.md", content: "# Two\n" },
				],
			}),
		});
		expect(refused.status).toBe(402);
		expect(await refused.json()).toEqual({ message: "Insufficient funds", errorCode: "insufficient_funds" });

		const after = await t.run(async (ctx) => {
			const nodes = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", db.organizationId)
						.eq("workspaceId", db.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/billing/batch-1.md")
						.eq("archiveOperationId", null),
				)
				.collect();
			const stages = await ctx.db.query("public_api_file_write_stages").collect();
			return { nodes, stages };
		});
		expect(after.nodes).toEqual([]);
		expect(after.stages).toEqual([]);
	});

	test("write-many emits one event per written item and none for a per-item conflict", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const { credential } = await seed_billing_writer({ t, clerkSubject: "write-many-billing-emit" });
		const { file_save_events } = spy_billing_enqueue();

		const first = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/billing/existing.md", content: "# Existing\n" }),
		});
		expect(first.status).toBe(200);
		await test_drain_billing_usage_event_outbox(t);
		expect(file_save_events()).toHaveLength(1);

		const response = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({
				files: [
					{ path: "/billing/new-1.md", content: "# New one\n" },
					{ path: "/billing/new-2.md", content: "# New two\n" },
					{ path: "/billing/existing.md", content: "# Conflict\n", overwrite: "fail" },
				],
			}),
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			written: Array<{ path: string }>;
			errors: Array<{ path: string; errorCode: string }>;
		};
		expect(body.written).toHaveLength(2);
		expect(body.errors).toEqual([expect.objectContaining({ path: "/billing/existing.md", errorCode: "file_exists" })]);

		// One event per committed item; the refused item emits nothing.
		await test_drain_billing_usage_event_outbox(t);
		expect(file_save_events()).toHaveLength(3);
	});

	test("an owner-billed organization charges the owner while the actor stays attributed", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const { db, credential } = await seed_billing_writer({ t, clerkSubject: "write-billing-owner" });
		const { file_save_events } = spy_billing_enqueue();

		// Rewire the seeded organization to owner billing with a different paying owner.
		const ownerId = await t.run(async (ctx) => {
			const owner = await ctx.db.insert("users", { clerkUserId: "clerk-write-billing-org-owner" });
			await test_mocks_fill_db_with.plan(ctx, { userId: owner, plan: "Pay As You Go" });
			await ctx.db.patch("organizations", db.organizationId, {
				default: false,
				billingMode: "organization_owner",
				ownerUserId: owner,
			});
			// The actor wrote through the organization-owner shortcut before the rewire, so give
			// the actor an explicit member role to keep write authority.
			await access_control_db_ensure_role_assignment(ctx, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: db.userId,
				role: "member",
				now: Date.now(),
			});
			return owner;
		});

		const written = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(credential),
			body: JSON.stringify({ path: "/billing/owner.md", content: "# Owner billed\n" }),
		});
		expect(written.status).toBe(200);

		await test_drain_billing_usage_event_outbox(t);
		const events = file_save_events();
		expect(events).toHaveLength(1);
		expect(events[0]).toEqual(
			expect.objectContaining({
				externalCustomerId: ownerId,
				externalMemberId: db.userId,
				metadata: expect.objectContaining({
					billedUserId: ownerId,
					actorUserId: db.userId,
				}),
			}),
		);
	});
});

describe("files read-only locks", () => {
	async function seed_locks_writer(args: { t: ReturnType<typeof test_convex>; clerkUserId: string }) {
		const db = await seed_signed_in_membership({ t: args.t, clerkUserId: args.clerkUserId });
		const asUser = args.t.withIdentity({
			issuer: "https://clerk.test",
			subject: args.clerkUserId,
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Lock writer",
			scopes: ["files:read", "files:write"],
		});
		expect(created._nay).toBeUndefined();
		return { db, asUser, credential: created._yay!.credential, credentialId: created._yay!.credentialId };
	}

	async function seed_locks_member_writer(args: { t: ReturnType<typeof test_convex>; clerkUserId: string }) {
		const db = await seed_signed_in_membership({ t: args.t, clerkUserId: `${args.clerkUserId}-owner` });
		const member = await args.t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: args.clerkUserId });
			// The write route's credit gate bills the acting member, so the fixture pays.
			await test_mocks_fill_db_with.plan(ctx, { userId, plan: "Pay As You Go" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: now,
				displayName: "",
				sortDisplayName: "",
			});
			await access_control_db_ensure_role_assignment(ctx, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId,
				role: "member",
				now,
			});
			await quotas_db_ensure(ctx, {
				quotaName: "active_api_credentials",
				userId,
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				now,
			});
			return { userId, membershipId };
		});

		const asUser = args.t.withIdentity({
			issuer: "https://clerk.test",
			subject: args.clerkUserId,
			external_id: member.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: member.membershipId,
			name: "Lock race writer",
			scopes: ["files:write"],
		});
		expect(created._nay).toBeUndefined();
		const owner = args.t.withIdentity({
			issuer: "https://clerk.test",
			subject: `${args.clerkUserId}-owner`,
			external_id: db.userId,
		});
		return {
			db,
			owner,
			userId: member.userId,
			credential: created._yay!.credential,
			credentialId: created._yay!.credentialId,
		};
	}

	async function find_active_node(args: {
		t: ReturnType<typeof test_convex>;
		db: Awaited<ReturnType<typeof seed_signed_in_membership>>;
		path: string;
	}) {
		return await args.t.run(async (ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", args.db.organizationId)
						.eq("workspaceId", args.db.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", args.path)
						.eq("archiveOperationId", null),
				)
				.first(),
		);
	}

	async function set_lock(args: {
		writer: Awaited<ReturnType<typeof seed_locks_writer>>;
		nodeId: Id<"files_nodes">;
		locked: boolean;
	}) {
		const result = args.locked
			? await args.writer.asUser.mutation(api.files_nodes.read_only_set, {
					readOnly: true,
					membershipId: args.writer.db.membershipId,
					nodeId: args.nodeId,
				})
			: await args.writer.asUser.mutation(api.files_nodes.read_only_set, {
					readOnly: false,
					membershipId: args.writer.db.membershipId,
					nodeId: args.nodeId,
				});
		expect(result._nay).toBeUndefined();
	}

	/**
	 * Keep every enqueued deletion-ledger job row visible to assertions: a rejected confirmed
	 * delete records a failed attempt instead of settling the job away.
	 */
	function stub_confirmed_deletes() {
		vi.spyOn(r2_confirmed_object_delete, "delete_object").mockRejectedValue(
			new Error("confirmed delete disabled in this test"),
		);
	}

	function defer_file_stage_puts() {
		const installedFetch = globalThis.fetch;
		let startedPutCount = 0;
		let markPutsStarted: () => void = () => {};
		let releasePuts: () => void = () => {};
		const putsStarted = new Promise<void>((resolve) => {
			markPutsStarted = resolve;
		});
		const putsReleased = new Promise<void>((resolve) => {
			releasePuts = resolve;
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url.startsWith("https://r2.test/upload?key=") && init?.method === "PUT") {
					startedPutCount += 1;
					if (startedPutCount === 2) {
						markPutsStarted();
					}
					await putsReleased;
				}
				return await installedFetch(input, init);
			}),
		);
		return { putsStarted, releasePuts };
	}

	async function seed_restricted_root_folder(args: {
		t: ReturnType<typeof test_convex>;
		db: Awaited<ReturnType<typeof seed_signed_in_membership>>;
		name: string;
	}) {
		return await args.t.run(async (ctx) => {
			const now = Date.now();
			const nodeId = await ctx.db.insert("files_nodes", {
				readOnly: false,
				readOnlyDecisionId: null,
				organizationId: args.db.organizationId,
				workspaceId: args.db.workspaceId,
				parentId: files_ROOT_ID,
				name: args.name,
				sortName: files_sort_text_key(args.name),
				path: `/${args.name}`,
				treePath: `/${args.name}/`,
				pathDepth: 1,
				kind: "folder",
				lowercaseExtension: null,
				createdBy: args.db.userId,
				updatedBy: args.db.userId,
				updatedAt: now,
				contentType: null,
				assetId: null,
				pendingContentVersion: 1,
				contentByteSize: null,
				textKind: null,
				collaborationEnabled: null,
				yjsSnapshotId: null,
				yjsLastSequenceId: null,
				statsId: null,
				contentTooLargeByteSize: null,
				contentShapeMismatchAt: null,
				contentYjsStateTooLargeByteSize: null,
				restrictedScopeNodeId: null,
				extendedScopeNodeId: null,
				isRestrictedScopeRoot: false,
				archiveOperationId: null,
			});
			await ctx.db.patch("files_nodes", nodeId, { restrictedScopeNodeId: nodeId });
			return nodeId;
		});
	}

	async function write_file(args: {
		t: ReturnType<typeof test_convex>;
		credential: string;
		path: string;
		content: string;
		overwrite?: "replace" | "fail";
		skipIfUnchanged?: boolean;
		nonCollaborative?: boolean;
	}) {
		return await args.t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(args.credential),
			body: JSON.stringify({
				path: args.path,
				content: args.content,
				...(args.overwrite ? { overwrite: args.overwrite } : {}),
				...(args.skipIfUnchanged === undefined ? {} : { skipIfUnchanged: args.skipIfUnchanged }),
				...(args.nonCollaborative ? { nonCollaborative: true } : {}),
			}),
		});
	}

	async function read_file_content(args: { t: ReturnType<typeof test_convex>; credential: string; path: string }) {
		const response = await args.t.fetch("/api/v1/files/read", {
			method: "POST",
			headers: auth_headers(args.credential),
			body: JSON.stringify({ path: args.path }),
		});
		expect(response.status).toBe(200);
		return await response.text();
	}

	test("force cannot move a writable child out of a view-only parent", async () => {
		const t = test_convex();
		const writer = await seed_locks_member_writer({ t, clerkUserId: "force-move-parent" });
		await t.run((ctx) =>
			ctx.db.patch("api_credentials", writer.credentialId, {
				scopes: ["files:list", "files:read", "files:write", "files:read-only"],
			}),
		);
		const create = async (path: string) => {
			const result = await writer.owner.mutation(api.files_nodes.create_folder_node, {
				membershipId: writer.db.membershipId,
				parentId: "root",
				path,
			});
			if (result._nay) throw new Error(result._nay.message);
			return result._yay.nodeId;
		};
		const parentId = await create("source");
		const childId = await create("source/child");
		await create("destination");
		for (const [nodeId, level] of [
			[parentId, "read"],
			[childId, "write"],
		] as const) {
			expect(
				await writer.owner.mutation(api.files_sharing.restrict_node, {
					membershipId: writer.db.membershipId,
					nodeId,
				}),
			).toEqual({ _yay: null });
			expect(
				await writer.owner.mutation(api.files_sharing.set_node_share_grant, {
					membershipId: writer.db.membershipId,
					nodeId,
					principal: { kind: "user", userId: writer.userId },
					level,
				}),
			).toEqual({ _yay: null });
		}
		const response = await t.fetch("/api/v1/files/move", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({ from: ["/source/child"], to: "/destination", requestId: "force-parent", force: true }),
		});
		expect(response.status).toBe(200);
		const { jobId } = (await response.json()) as { jobId: Id<"activities"> };
		const activity = await t.run((ctx) => ctx.db.get("activities", jobId));
		if (activity?.source.kind !== "files_transfer_run") throw new Error("Not a transfer job");
		await test_finish_transfer_run(t, activity.source.id);
		const finished = await t.fetch("/api/v1/files/jobs/get", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({ jobId }),
		});
		expect(finished.status).toBe(200);
		expect(await finished.json(), "force still requires Can edit on the direct source parent").toMatchObject({
			refused: [{ path: "/source/child", message: "Permission denied" }],
		});
		expect(await t.run((ctx) => ctx.db.get("files_nodes", childId))).toMatchObject({ parentId, path: "/source/child" });
	});

	test.each(["write", "write-many", "touch", "upload-urls"] as const)(
		"%s refuses a hidden literal target instead of changing its canonical sibling",
		async (door) => {
			const t = test_convex();
			install_r2_object_reads();
			const writer = await seed_locks_member_writer({ t, clerkUserId: `clerk-hidden-literal-${door}` });
			const folderIds: Array<Id<"files_nodes">> = [];
			for (const path of ["area", "area/team"]) {
				const created = await writer.owner.mutation(api.files_nodes.create_folder_node, {
					membershipId: writer.db.membershipId,
					parentId: "root",
					path,
				});
				if (created._nay) throw new Error(created._nay.message);
				folderIds.push(created._yay.nodeId);
			}
			const [areaId, teamId] = folderIds as [Id<"files_nodes">, Id<"files_nodes">];
			const literalPath = door === "upload-urls" ? "/area/team/readme" : "/area/team/agents.md";
			const canonicalPath = door === "upload-urls" ? "/area/team/README.md" : "/area/team/AGENTS.md";
			const literalId = await seed_markdown_file({
				t,
				...writer.db,
				path: literalPath,
				committedMarkdown: "Hidden legacy text\n",
			});
			const canonicalId = await seed_markdown_file({
				t,
				...writer.db,
				path: canonicalPath,
				committedMarkdown: "Visible canonical text\n",
			});
			// `/area` is restricted, and the writer is not in it.
			await t.run(async (ctx) => {
				await ctx.db.patch("files_nodes", areaId, {
					restrictedScopeNodeId: areaId,
					isRestrictedScopeRoot: true,
					parentScopeNodeId: null,
				});
				for (const nodeId of [teamId, literalId, canonicalId])
					await ctx.db.patch("files_nodes", nodeId, { restrictedScopeNodeId: areaId });
			});
			// The writer was added on `/area/team`, but the scope job has reached only the canonical file.
			await test_add_people_before_scope_job(t, {
				folderId: teamId,
				principal: { principalKind: "user", userId: writer.userId },
				level: "write",
				reachedIds: [canonicalId],
			});
			expect(
				await t.query(internal.files_nodes.get_by_path, {
					organizationId: writer.db.organizationId,
					workspaceId: writer.db.workspaceId,
					visibilityUserId: writer.userId,
					subject: { kind: "user" as const, userId: writer.userId, plugin: null },
					path: literalPath,
				}),
			).toBeNull();
			const body =
				door === "upload-urls"
					? { files: [{ path: literalPath, contentType: "text/markdown", size: 1 }], overwrite: "replace" }
					: door === "touch"
						? { paths: [literalPath] }
						: door === "write-many"
							? { files: [{ path: literalPath, content: "Changed\n" }] }
							: { path: literalPath, content: "Changed\n" };
			const refused = await t.fetch(`/api/v1/files/${door}`, {
				method: "POST",
				headers: auth_headers(writer.credential),
				body: JSON.stringify(body),
			});
			if (door === "write-many") {
				expect(refused.status).toBe(200);
				expect(await refused.json()).toMatchObject({
					written: [],
					errors: [{ path: literalPath, errorCode: "permission_denied" }],
				});
			} else expect(refused.status).toBe(403);
			for (const [path, nodeId, content] of [
				[literalPath, literalId, "Hidden legacy text\n"],
				[canonicalPath, canonicalId, "Visible canonical text\n"],
			] as const) {
				expect((await find_active_node({ t, db: writer.db, path }))?._id).toBe(nodeId);
				const read = await t.action(internal.files_nodes_content.get_file_last_available_text_content_by_path, {
					subject: { kind: "user" as const, userId: writer.db.userId, plugin: null },
					organizationId: writer.db.organizationId,
					workspaceId: writer.db.workspaceId,
					userId: writer.db.userId,
					path,
				});
				expect(read?.content).toBe(content);
			}
		},
	);

	test("upload-urls answers the same whether a name inside a hidden folder exists or not", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const writer = await seed_locks_member_writer({ t, clerkUserId: "clerk-hidden-folder-names" });
		const hiddenId = await seed_restricted_root_folder({ t, db: writer.db, name: "secret" });
		// Inside the hidden folder: a folder, and an old file whose path is over the length limit.
		const longFolder = "f".repeat(files_PATH_MAX_LENGTH);
		await test_run_with_flush(t, async (ctx) => {
			let parentId = hiddenId;
			let path = "/secret";
			for (const [name, kind] of [
				["known", "folder"],
				[longFolder, "folder"],
				["old.bin", "file"],
			] as const) {
				path = `${path}/${name}`;
				parentId = await ctx.db.insert("files_nodes", {
					...test_mocks.files.base(),
					organizationId: writer.db.organizationId,
					workspaceId: writer.db.workspaceId,
					createdBy: writer.db.userId,
					updatedBy: writer.db.userId,
					parentId,
					name,
					sortName: files_sort_text_key(name),
					kind,
					path,
					treePath: kind === "folder" ? `${path}/` : path,
					pathDepth: path.split("/").length - 1,
					restrictedScopeNodeId: hiddenId,
				});
			}
		});
		const answer = async (paths: string[]) => {
			const response = await t.fetch("/api/v1/files/upload-urls", {
				method: "POST",
				headers: auth_headers(writer.credential),
				body: JSON.stringify({
					files: paths.map((path) => ({ path, contentType: "application/octet-stream", size: 1 })),
				}),
			});
			const body = (await response.json()) as { message: string; errorCode?: string };
			return { status: response.status, message: body.message, errorCode: body.errorCode };
		};
		const newChain = (head: string, folders: number) => `/${[head, ...Array<string>(folders - 1).fill("a")].join("/")}`;
		// Each guess would pass a folder limit only when the guessed name exists.
		const guesses = async (name: string) => ({
			newFolders: await answer([
				`/secret/${name}/${Array<string>(files_NEW_FOLDER_DEPTH_MAX).fill("d").join("/")}/f.bin`,
			]),
			batch: await answer([
				`${newChain("p", files_NEW_FOLDER_DEPTH_MAX)}/0.bin`,
				`${newChain("q", files_REQUEST_FOLDER_PREFIXES_MAX - files_NEW_FOLDER_DEPTH_MAX - 1)}/1.bin`,
				`/secret/${name}/2.bin`,
			]),
			longPath: await answer([`/secret/${name}/${longFolder}/old.bin`]),
			// A hidden file that exists must not answer before a later item's error while a missing one does not.
			laterBadItem: await answer([`/secret/${name}/${longFolder}/old.bin`, "/dup.bin", "/dup.bin"]),
		});
		const denied = { status: 403, message: "Permission denied", errorCode: "permission_denied" };
		const known = await guesses("known");
		expect(known).toEqual({ newFolders: denied, batch: denied, longPath: denied, laterBadItem: denied });
		expect(await guesses("missing"), "a missing name inside a hidden folder answers like an existing one").toEqual(
			known,
		);
	});

	test("touch and unchanged write keep the published Move scope while an unrelated Restrict waits", async () => {
		vi.useFakeTimers();
		try {
			const t = test_convex();
			install_r2_object_reads();
			const writer = await seed_locks_member_writer({ t, clerkUserId: "clerk-move-live-parent-scope" });
			for (const path of ["/source/note.md", "/unrelated/note.md"]) {
				expect(
					(await write_file({ t, credential: writer.credential, path, content: "# Same\n", nonCollaborative: true }))
						.status,
				).toBe(200);
			}
			const source = (await find_active_node({ t, db: writer.db, path: "/source" }))!;
			const file = (await find_active_node({ t, db: writer.db, path: "/source/note.md" }))!;
			const unrelated = (await find_active_node({ t, db: writer.db, path: "/unrelated" }))!;
			const unrelatedFile = (await find_active_node({ t, db: writer.db, path: "/unrelated/note.md" }))!;
			const destination = await writer.owner.mutation(api.files_nodes.create_folder_node, {
				membershipId: writer.db.membershipId,
				parentId: files_ROOT_ID,
				path: "destination",
			});
			if (destination._nay) throw new Error(destination._nay.message);
			const destinationId = destination._yay.nodeId;
			expect(
				await writer.owner.mutation(api.files_sharing.restrict_node, {
					membershipId: writer.db.membershipId,
					nodeId: destinationId,
				}),
			).toEqual({ _yay: null });
			expect(
				await writer.owner.mutation(api.files_sharing.set_node_share_grant, {
					membershipId: writer.db.membershipId,
					nodeId: destinationId,
					principal: { kind: "user", userId: writer.userId },
					level: "read",
				}),
			).toEqual({ _yay: null });
			const before = await write_file({
				t,
				credential: writer.credential,
				path: "/source/note.md",
				content: "# Same\n",
				skipIfUnchanged: true,
			});
			expect(before.status, "the member can write the open source").toBe(200);
			expect(await before.json()).toMatchObject({ nodeId: file._id, unchanged: true });
			const started = await writer.owner.mutation(api.files_transfer.accept_input, {
				membershipId: writer.db.membershipId,
				requestId: "move-live-parent-scope",
				kind: "move",
				sourceIds: [source._id],
				expectedSourceCount: 1,
				targetParentId: destinationId,
			});
			if (started._nay) throw new Error(started._nay.message);
			expect(
				await writer.owner.mutation(api.files_transfer.seal, {
					membershipId: writer.db.membershipId,
					runId: started._yay.runId,
				}),
			).toEqual({ _yay: null });
			let checkedPublishedScope = false;
			await test_finish_transfer_run(writer.owner, started._yay.runId, async () => {
				if (checkedPublishedScope) return;
				const cohort = await t.run((ctx) =>
					ctx.db
						.query("files_move_cohorts")
						.withIndex("by_origin_run", (q) => q.eq("origin.kind", "transfer").eq("origin.runId", started._yay.runId))
						.order("desc")
						.first(),
				);
				if (!cohort || cohort.publishedAt === null) return;
				checkedPublishedScope = true;
				expect(
					await t.run((ctx) => ctx.db.get("files_nodes", source._id)),
					"the physical parent still has its before placement",
				).toMatchObject({ parentId: files_ROOT_ID, restrictedScopeNodeId: null, moveCohortId: cohort._id });
				expect(
					await t.query(internal.files_nodes.get_by_path, {
						organizationId: writer.db.organizationId,
						workspaceId: writer.db.workspaceId,
						visibilityUserId: writer.userId,
						subject: { kind: "user" as const, userId: writer.userId, plugin: null },
						path: "/destination/source/note.md",
					}),
					"the read-only member sees the selected after placement",
				).toMatchObject({
					_id: file._id,
					parentId: source._id,
					restrictedScopeNodeId: destinationId,
				});
				// Restrict is allowed here, but its descendant walk waits for the Move.
				expect(
					await writer.owner.mutation(api.files_sharing.restrict_node, {
						membershipId: writer.db.membershipId,
						nodeId: unrelated._id,
					}),
				).toEqual({ _yay: null });
				expect(
					await t.run((ctx) =>
						ctx.db
							.query("files_subtree_ops")
							.withIndex("by_organization_workspace_kind", (q) =>
								q
									.eq("organizationId", writer.db.organizationId)
									.eq("workspaceId", writer.db.workspaceId)
									.eq("kind", "scope"),
							)
							.first(),
					),
					"the unrelated scope job waits for Move cleanup",
				).toMatchObject({ status: "running", rootNodeIds: [unrelated._id] });
				expect(await t.run((ctx) => ctx.db.get("files_nodes", unrelatedFile._id))).toMatchObject({
					restrictedScopeNodeId: null,
				});
				const touched = await t.fetch("/api/v1/files/touch", {
					method: "POST",
					headers: auth_headers(writer.credential),
					body: JSON.stringify({ paths: ["/destination/source/note.md"] }),
				});
				const unchanged = await write_file({
					t,
					credential: writer.credential,
					path: "/destination/source/note.md",
					content: "# Same\n",
					skipIfUnchanged: true,
				});
				expect
					.soft(touched.status, "touch checks the selected parent scope while the unrelated scope job waits")
					.toBe(403);
				expect
					.soft(
						unchanged.status,
						"unchanged write checks the selected parent scope while the unrelated scope job waits",
					)
					.toBe(403);
				expect.soft(await touched.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
				expect.soft(await unchanged.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
			});
			expect(checkedPublishedScope, "the real worker reaches publication before physical repair").toBe(true);
			expect(
				await writer.owner.query(api.files_transfer_status.get, {
					membershipId: writer.db.membershipId,
					runId: started._yay.runId,
				}),
			).toMatchObject({ activity: { status: "succeeded" } });
			expect(await find_active_node({ t, db: writer.db, path: "/destination/source/note.md" })).toMatchObject({
				_id: file._id,
				restrictedScopeNodeId: destinationId,
			});
		} finally {
			vi.useRealTimers();
		}
	});

	test("write and touch below a file answer 409 and say a file is in the way", async () => {
		const t = test_convex();
		install_r2_object_reads();
		stub_confirmed_deletes();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-write-below-file" });
		expect((await write_file({ t, credential: writer.credential, path: "/a.md", content: "# A\n" })).status).toBe(200);
		const written = await write_file({ t, credential: writer.credential, path: "/a.md/b.md", content: "# B\n" });
		expect(written.status, "write").toBe(409);
		expect(await written.json(), "write message").toMatchObject({
			message: "An intermediate segment is owned by a file",
		});
		const touched = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({ paths: ["/a.md/b.md"] }),
		});
		expect(touched.status, "touch").toBe(409);
		expect(await touched.json(), "touch message").toMatchObject({
			message: "An intermediate segment is owned by a file",
		});
	});

	test("a Read-only file answers the public write with a 409 read_only", async () => {
		vi.useFakeTimers();
		const t = test_convex();
		install_r2_object_reads();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-write" });
		const nodeId = await seed_markdown_file({
			t,
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			path: "/locks/doc.md",
			committedMarkdown: "# Original\n",
		});

		await set_lock({ writer, nodeId, locked: true });

		const refused = await write_file({
			t,
			credential: writer.credential,
			path: "/locks/doc.md",
			content: "# Change\n",
		});
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });

		// The internal refusal uses the same `read_only` name as the public code.
		const prepared = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			principalRef: { kind: "user_api_key", credentialId: writer.credentialId },
			path: "/locks/doc.md",
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 9,
			yjsSnapshotSize: 0,
		});
		expect(prepared._nay).toMatchObject({ name: "read_only", message: "This item is read-only." });

		// The first check refused the write before it created temporary docs.
		expect(await t.run(async (ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
		expect(await read_file_content({ t, credential: writer.credential, path: "/locks/doc.md" })).toContain(
			"# Original",
		);

		// Unlock the file and prove the same write now works.
		await set_lock({ writer, nodeId, locked: false });
		const allowed = await write_file({
			t,
			credential: writer.credential,
			path: "/locks/doc.md",
			content: "# Change\n",
		});
		expect(allowed.status).toBe(200);
		await finish_saved_file_content(t, nodeId);
		expect(await read_file_content({ t, credential: writer.credential, path: "/locks/doc.md" })).toContain("# Change");
	});

	test("a locked destination folder refuses new files under it until unlocked", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-folder" });

		const seeded = await write_file({
			t,
			credential: writer.credential,
			path: "/locked-dir/seed.md",
			content: "# Seed\n",
		});
		expect(seeded.status).toBe(200);
		const folder = await find_active_node({ t, db: writer.db, path: "/locked-dir" });
		expect(folder).not.toBeNull();

		await set_lock({ writer, nodeId: folder!._id, locked: true });

		// Direct child, and a deeper path whose deepest existing ancestor is the locked folder.
		for (const path of ["/locked-dir/other.md", "/locked-dir/deep/nested.md"]) {
			const refused = await write_file({ t, credential: writer.credential, path, content: "# Nope\n" });
			expect(refused.status).toBe(409);
			expect(await refused.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });
		}
		expect(await find_active_node({ t, db: writer.db, path: "/locked-dir/other.md" })).toBeNull();
		expect(await t.run(async (ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
		// The refusal happened while preparing, before the stage uploaded anything. A refusal that
		// only came at publish time would have uploaded both R2 objects first and left cleanup jobs
		// for them behind.
		expect(await t.run(async (ctx) => ctx.db.query("files_r2_object_deletion_jobs").collect())).toEqual([]);

		// Unlock the folder and prove the same write now works.
		await set_lock({ writer, nodeId: folder!._id, locked: false });
		const allowed = await write_file({
			t,
			credential: writer.credential,
			path: "/locked-dir/other.md",
			content: "# Yes\n",
		});
		expect(allowed.status).toBe(200);
	});

	test("skipIfUnchanged on a locked file with collaboration off is refused, not skipped", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-skip-off" });

		const seeded = await write_file({
			t,
			credential: writer.credential,
			path: "/locks/off.md",
			content: "# Same\n",
			nonCollaborative: true,
		});
		expect(seeded.status).toBe(200);
		const node = await find_active_node({ t, db: writer.db, path: "/locks/off.md" });
		await set_lock({ writer, nodeId: node!._id, locked: true });

		// The probe finds the saved text equal. A 200 here would tell a caller who cannot write the
		// file what it holds, so the write check runs before the shortcut.
		const refused = await write_file({
			t,
			credential: writer.credential,
			path: "/locks/off.md",
			content: "# Same\n",
			skipIfUnchanged: true,
		});
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });
	});

	test("write-many reports a Read-only item as a per-item read_only and still writes the others", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-write-many" });

		const seeded = await write_file({
			t,
			credential: writer.credential,
			path: "/bulk-lock/locked.md",
			content: "# Keep\n",
		});
		expect(seeded.status).toBe(200);
		const lockedNode = await find_active_node({ t, db: writer.db, path: "/bulk-lock/locked.md" });
		await set_lock({ writer, nodeId: lockedNode!._id, locked: true });

		const response = await t.fetch("/api/v1/files/write-many", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({
				files: [
					{ path: "/bulk-lock/a.md", content: "# A\n" },
					{ path: "/bulk-lock/locked.md", content: "# Overwrite attempt\n" },
					{ path: "/bulk-lock/b.md", content: "# B\n" },
				],
			}),
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			written: Array<{ path: string; nodeId: string; contentType: string }>;
			errors: Array<{ path: string; message: string; errorCode: string }>;
		};
		// The locked item is a per-item read_only; the item after it still ran and succeeded.
		expect(body.errors).toEqual([
			{ path: "/bulk-lock/locked.md", message: "This item is read-only.", errorCode: "read_only" },
		]);
		expect(body.written).toEqual([
			{
				path: "/bulk-lock/a.md",
				nodeId: expect.any(String),
				contentType: "text/markdown;charset=utf-8",
				revision: expect.any(String),
				size: expect.any(Number),
				contentChanged: false,
				normalizations: [],
				usedEditorText: false,
			},
			{
				path: "/bulk-lock/b.md",
				nodeId: expect.any(String),
				contentType: "text/markdown;charset=utf-8",
				revision: expect.any(String),
				size: expect.any(Number),
				contentChanged: false,
				normalizations: [],
				usedEditorText: false,
			},
		]);
		expect(await read_file_content({ t, credential: writer.credential, path: "/bulk-lock/locked.md" })).toContain(
			"# Keep",
		);
	});

	test("skipIfUnchanged answers 409 on a locked target instead of confirming the content", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-skip" });

		const seeded = await write_file({
			t,
			credential: writer.credential,
			path: "/skip-lock/doc.md",
			content: "# Same\n",
		});
		expect(seeded.status).toBe(200);

		// First prove an unchanged write returns 200 while the file is writable.
		const skipped = await write_file({
			t,
			credential: writer.credential,
			path: "/skip-lock/doc.md",
			content: "# Same\n",
			skipIfUnchanged: true,
		});
		expect(skipped.status).toBe(200);
		expect(((await skipped.json()) as { unchanged?: boolean }).unchanged).toBe(true);

		const node = await find_active_node({ t, db: writer.db, path: "/skip-lock/doc.md" });
		await set_lock({ writer, nodeId: node!._id, locked: true });

		// A 200 here would confirm the exact content of a file the caller cannot write.
		const refused = await write_file({
			t,
			credential: writer.credential,
			path: "/skip-lock/doc.md",
			content: "# Same\n",
			skipIfUnchanged: true,
		});
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });
		expect(await t.run(async (ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
	});

	test("touch refuses locked targets and locked destinations and keeps earlier touches committed", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-touch" });

		// Read-only existing target: the already-exists shortcut answers the read_only refusal itself.
		const seeded = await write_file({
			t,
			credential: writer.credential,
			path: "/touch-locked.md",
			content: "# Hold\n",
		});
		expect(seeded.status).toBe(200);
		const lockedFile = await find_active_node({ t, db: writer.db, path: "/touch-locked.md" });
		await set_lock({ writer, nodeId: lockedFile!._id, locked: true });
		const refusedExisting = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({ paths: ["/touch-locked.md"] }),
		});
		expect(refusedExisting.status).toBe(409);
		expect(await refusedExisting.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });

		// Locked destination folder: the batch refuses at the locked path, but the touch a loop
		// turn earlier already committed and stays.
		const dirSeed = await write_file({
			t,
			credential: writer.credential,
			path: "/touch-dir/seed.md",
			content: "# S\n",
		});
		expect(dirSeed.status).toBe(200);
		const folder = await find_active_node({ t, db: writer.db, path: "/touch-dir" });
		await set_lock({ writer, nodeId: folder!._id, locked: true });
		const refusedBatch = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({ paths: ["/touch-fresh.md", "/touch-dir/new.md"] }),
		});
		expect(refusedBatch.status).toBe(409);
		expect(await refusedBatch.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });
		expect(await find_active_node({ t, db: writer.db, path: "/touch-fresh.md" })).not.toBeNull();
		expect(await find_active_node({ t, db: writer.db, path: "/touch-dir/new.md" })).toBeNull();
		expect(await t.run(async (ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);

		// Unlock the folder and prove the same touch now works.
		await set_lock({ writer, nodeId: folder!._id, locked: false });
		const allowed = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({ paths: ["/touch-dir/new.md"] }),
		});
		expect(allowed.status).toBe(200);
		const allowedBody = (await allowed.json()) as { files: Array<{ path: string; created: boolean }> };
		expect(allowedBody.files).toEqual([{ path: "/touch-dir/new.md", nodeId: expect.any(String), created: true }]);
	});

	test("upload-urls refuses a locked occupant or ancestor before minting anything", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-upload-urls" });

		const seeded = await write_file({ t, credential: writer.credential, path: "/up/occupied.md", content: "# Keep\n" });
		expect(seeded.status).toBe(200);
		const occupant = await find_active_node({ t, db: writer.db, path: "/up/occupied.md" });
		await set_lock({ writer, nodeId: occupant!._id, locked: true });

		const countsBefore = await t.run(async (ctx) => ({
			assets: (await ctx.db.query("files_r2_assets").collect()).length,
			nodes: (await ctx.db.query("files_nodes").collect()).length,
		}));

		// One locked replacement occupant refuses the whole batch and names the offending path.
		const refusedOccupant = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({
				files: [
					{ path: "/up/fresh.bin", contentType: "application/octet-stream", size: 10 },
					{ path: "/up/occupied.md", contentType: "text/markdown;charset=utf-8", size: 5 },
				],
			}),
		});
		expect(refusedOccupant.status).toBe(409);
		expect(await refusedOccupant.json()).toEqual({
			message: "This item is read-only.",
			errorCode: "read_only",
			path: "/up/occupied.md",
		});

		// A locked ancestor folder refuses the batch the same way.
		const folder = await find_active_node({ t, db: writer.db, path: "/up" });
		await set_lock({ writer, nodeId: folder!._id, locked: true });
		const refusedAncestor = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({
				files: [{ path: "/up/sub/data.bin", contentType: "application/octet-stream", size: 7 }],
			}),
		});
		expect(refusedAncestor.status).toBe(409);
		expect(await refusedAncestor.json()).toEqual({
			message: "This item is read-only.",
			errorCode: "read_only",
			path: "/up/sub/data.bin",
		});

		// Nothing was minted: no asset docs, no nodes, no quota consumption.
		const countsAfter = await t.run(async (ctx) => ({
			assets: (await ctx.db.query("files_r2_assets").collect()).length,
			nodes: (await ctx.db.query("files_nodes").collect()).length,
		}));
		expect(countsAfter).toEqual(countsBefore);
		expect(await find_active_node({ t, db: writer.db, path: "/up/fresh.bin" })).toBeNull();
		// No quota doc was even seeded: the refusal ran before the quota ensure/charge step.
		const quota = await t.run(async (ctx) =>
			(await ctx.db.query("quotas").collect()).find((doc) => doc.quotaName === "stored_file_bytes"),
		);
		expect(quota?.usedCount ?? 0).toBe(0);

		// Unlock the folder and prove a create-only upload can be accepted.
		await set_lock({ writer, nodeId: folder!._id, locked: false });
		const allowed = await t.fetch("/api/v1/files/upload-urls", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({
				files: [{ path: "/up/fresh.bin", contentType: "application/octet-stream", size: 10 }],
			}),
		});
		expect(allowed.status).toBe(200);
		const allowedBody = (await allowed.json()) as {
			files: Array<{ path: string; nodeId: string; headers: Record<string, string> }>;
		};
		const mintedAsset = await t.run(async (ctx) => {
			const node = await ctx.db.get("files_nodes", allowedBody.files[0]!.nodeId as Id<"files_nodes">);
			return node?.assetId ? await ctx.db.get("files_r2_assets", node.assetId) : null;
		});
		expect(allowedBody.files[0]!.headers["If-None-Match"]).toBe("*");
		expect(mintedAsset?.r2Key).toBeUndefined();
		expect(mintedAsset?.uploadUrlExpiresAt).toBeGreaterThan(Date.now());
	});

	test("a lock taken while a write is staged refuses the publish and ledgers the staged objects", async () => {
		const t = test_convex();
		install_r2_object_reads();
		stub_confirmed_deletes();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-stage-race" });

		// A stored (non-editable) Markdown occupant keeps the write on the archive-and-recreate
		// door, which is the door this stage publishes through.
		const occupant = await writer.asUser.mutation(api.files_nodes.create_upload_node, {
			membershipId: writer.db.membershipId,
			parentId: "root",
			filename: "race.md",
			contentType: "text/markdown;charset=utf-8",
			size: 3,
		});
		expect(occupant._nay).toBeUndefined();
		const occupantNodeId = occupant._yay!.nodeId;

		const prepared = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			principalRef: { kind: "user_api_key", credentialId: writer.credentialId },
			path: "/race.md",
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 7,
			yjsSnapshotSize: 7,
		});
		expect(prepared._nay).toBeUndefined();
		expect(prepared._yay!.targetAnchor).toEqual({
			kind: "existing",
			nodeId: occupantNodeId,
		});

		// The race: the lock lands after staging, before publication.
		await set_lock({ writer, nodeId: occupantNodeId, locked: true });

		const published = await t.mutation(internal.public_api.publish_file_write, {
			stageId: prepared._yay!.stageId,
			content: "# New\n",
			targetAnchor: prepared._yay!.targetAnchor,
		});
		expect(published._nay).toMatchObject({ name: "read_only", message: "This item is read-only." });

		// The refusal abandoned the stage in the same transaction: staged keys are in the durable
		// deletion ledger, the stage and asset docs are gone, and the target is untouched.
		const stagedKeys = [prepared._yay!.yjsSnapshotAssetId, prepared._yay!.contentSnapshotAssetId].map((assetId) =>
			r2_create_asset_key({
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				assetId,
			}),
		);
		const jobs = await t.run(async (ctx) => ctx.db.query("files_r2_object_deletion_jobs").collect());
		expect(jobs.map((job) => job.r2Key).sort()).toEqual([...stagedKeys].sort());
		for (const job of jobs) {
			expect(job.reason).toBe("read_only_stage");
			expect(job.putMayArriveUntil).toBeUndefined();
		}
		await t.run(async (ctx) => {
			expect(await ctx.db.get("files_r2_assets", prepared._yay!.yjsSnapshotAssetId)).toBeNull();
			expect(await ctx.db.get("files_r2_assets", prepared._yay!.contentSnapshotAssetId)).toBeNull();
			expect(await ctx.db.query("public_api_file_write_stages").collect()).toEqual([]);
			const target = await ctx.db.get("files_nodes", occupantNodeId);
			expect(target?.archiveOperationId).toBeNull();
		});

		// Unlock the file and prove the same write now works.
		await set_lock({ writer, nodeId: occupantNodeId, locked: false });
		const prepared2 = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			principalRef: { kind: "user_api_key", credentialId: writer.credentialId },
			path: "/race.md",
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 7,
			yjsSnapshotSize: 7,
		});
		expect(prepared2._nay).toBeUndefined();
		expect(prepared2._yay!.targetAnchor).toMatchObject({ kind: "existing" });
		const published2 = await t.mutation(internal.public_api.publish_file_write, {
			stageId: prepared2._yay!.stageId,
			content: "# New\n",
			targetAnchor: prepared2._yay!.targetAnchor,
		});
		expect(published2._nay).toBeUndefined();
		const replaced = await find_active_node({ t, db: writer.db, path: "/race.md" });
		expect(replaced?._id).toBe(published2._yay!.nodeId);
	});

	test("a staged write publishes after the lock is removed", async () => {
		const t = test_convex();
		install_r2_object_reads();
		stub_confirmed_deletes();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-aba" });

		const occupant = await writer.asUser.mutation(api.files_nodes.create_upload_node, {
			membershipId: writer.db.membershipId,
			parentId: "root",
			filename: "aba.md",
			contentType: "text/markdown;charset=utf-8",
			size: 3,
		});
		expect(occupant._nay).toBeUndefined();
		const occupantNodeId = occupant._yay!.nodeId;

		const prepared = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			principalRef: { kind: "user_api_key", credentialId: writer.credentialId },
			path: "/aba.md",
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 7,
			yjsSnapshotSize: 7,
		});
		expect(prepared._nay).toBeUndefined();

		// Only the lock state in the final mutation matters.
		await set_lock({ writer, nodeId: occupantNodeId, locked: true });
		await set_lock({ writer, nodeId: occupantNodeId, locked: false });

		const published = await t.mutation(internal.public_api.publish_file_write, {
			stageId: prepared._yay!.stageId,
			content: "# New\n",
			targetAnchor: prepared._yay!.targetAnchor,
		});
		expect(published._nay).toBeUndefined();
		expect(await find_active_node({ t, db: writer.db, path: "/aba.md" })).toMatchObject({
			_id: published._yay!.nodeId,
		});
		expect(await t.run(async (ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
	});

	test("a lock taken while a fill is staged refuses publish_file_fill and ledgers only the content object", async () => {
		const t = test_convex();
		install_r2_object_reads();
		stub_confirmed_deletes();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-fill-race" });
		const nodeId = await seed_markdown_file({
			t,
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			path: "/fill-race/doc.md",
			committedMarkdown: "# Original\n",
		});

		const prepared = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			principalRef: { kind: "user_api_key", credentialId: writer.credentialId },
			path: "/fill-race/doc.md",
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 9,
			yjsSnapshotSize: 0,
		});
		expect(prepared._nay).toBeUndefined();
		expect(prepared._yay!.targetAnchor).toEqual({ kind: "existing", nodeId });

		await set_lock({ writer, nodeId, locked: true });

		const published = await t.mutation(internal.public_api.publish_file_fill, {
			stageId: prepared._yay!.stageId,
			content: "# Change\n",
			expectedNodeId: nodeId,
		});
		expect(published._nay).toMatchObject({ name: "read_only", message: "This item is read-only." });

		// The fill path wrote only the content snapshot to R2, so only that key needs a deletion job.
		// Both temporary asset docs and the stage are gone.
		const contentKey = r2_create_asset_key({
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			assetId: prepared._yay!.contentSnapshotAssetId,
		});
		await t.run(async (ctx) => {
			const jobs = await ctx.db.query("files_r2_object_deletion_jobs").collect();
			expect(jobs.map((job) => ({ r2Key: job.r2Key, reason: job.reason }))).toEqual([
				{ r2Key: contentKey, reason: "read_only_stage" },
			]);
			expect(await ctx.db.get("files_r2_assets", prepared._yay!.yjsSnapshotAssetId)).toBeNull();
			expect(await ctx.db.get("files_r2_assets", prepared._yay!.contentSnapshotAssetId)).toBeNull();
			expect(await ctx.db.query("public_api_file_write_stages").collect()).toEqual([]);
		});
		expect(await read_file_content({ t, credential: writer.credential, path: "/fill-race/doc.md" })).toContain(
			"# Original",
		);

		// Unlock the file and prove a new stage can publish.
		await set_lock({ writer, nodeId, locked: false });
		const prepared2 = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			principalRef: { kind: "user_api_key", credentialId: writer.credentialId },
			path: "/fill-race/doc.md",
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 9,
			yjsSnapshotSize: 0,
		});
		expect(prepared2._yay!.targetAnchor).toMatchObject({ kind: "existing" });
		const lineageIds = await test_run_with_flush(t, async (ctx) => {
			const node = await ctx.db.get("files_nodes", nodeId);
			if (!node?.yjsLastSequenceId) throw new Error("Expected the fill target to have a Yjs lineage");
			const oldLineageId = node.yjsLastSequenceId;
			const oldLineage = await ctx.db.get("files_yjs_docs_last_sequences", oldLineageId);
			if (!oldLineage) throw new Error("Expected the fill target lineage doc");
			const newLineageId = await ctx.db.insert("files_yjs_docs_last_sequences", {
				organizationId: oldLineage.organizationId,
				workspaceId: oldLineage.workspaceId,
				fileNodeId: oldLineage.fileNodeId,
				lastSequence: oldLineage.lastSequence,
				unmaterializedUpdateCount: oldLineage.unmaterializedUpdateCount,
				unmaterializedUpdateBytes: oldLineage.unmaterializedUpdateBytes,
				lineageGeneration: oldLineage.lineageGeneration,
			});
			await ctx.db.patch("files_nodes", nodeId, { yjsLastSequenceId: newLineageId });
			return { oldLineageId, newLineageId };
		});

		// Numeric sequence and generation can repeat after a document reset. The exact sequence-doc
		// id stops a staged fill from publishing into that new lineage.
		const staleLineage = await t.mutation(internal.public_api.publish_file_fill, {
			stageId: prepared2._yay!.stageId,
			content: "# Change\n",
			expectedNodeId: nodeId,
			expectedYjsLastSequenceId: lineageIds.oldLineageId,
		});
		expect(staleLineage._nay?.message).toBe("The file changed during the write");

		// A plugin write that keeps old file refs also pins the content it read them from.
		const pinned = await t.run(async (ctx) => ({
			assetId: (await ctx.db.get("files_nodes", nodeId))!.assetId!,
			lastSequence: (await ctx.db.get("files_yjs_docs_last_sequences", lineageIds.newLineageId))!.lastSequence,
		}));
		for (const stalePin of [
			{ expectedYjsLastSequence: pinned.lastSequence + 1 },
			{ expectedContentAssetId: prepared2._yay!.contentSnapshotAssetId },
		]) {
			const stale = await t.mutation(internal.public_api.publish_file_fill, {
				stageId: prepared2._yay!.stageId,
				content: "# Change\n",
				expectedNodeId: nodeId,
				expectedYjsLastSequenceId: lineageIds.newLineageId,
				...stalePin,
			});
			expect(stale._nay?.message).toBe("The file changed during the write");
		}

		const published2 = await t.mutation(internal.public_api.publish_file_fill, {
			stageId: prepared2._yay!.stageId,
			content: "# Change\n",
			expectedNodeId: nodeId,
			expectedYjsLastSequenceId: lineageIds.newLineageId,
			expectedContentAssetId: pinned.assetId,
			expectedYjsLastSequence: pinned.lastSequence,
		});
		expect(published2._nay).toBeUndefined();
	});

	test("a create stage anchors the deepest existing ancestor and refuses when the target appears", async () => {
		const t = test_convex();
		install_r2_object_reads();
		stub_confirmed_deletes();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-anchor" });

		const seeded = await write_file({ t, credential: writer.credential, path: "/anchor/seed.md", content: "# S\n" });
		expect(seeded.status).toBe(200);

		const prepared = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			principalRef: { kind: "user_api_key", credentialId: writer.credentialId },
			path: "/anchor/sub/new.md",
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 9,
			yjsSnapshotSize: 9,
		});
		expect(prepared._nay).toBeUndefined();
		// The target does not exist yet.
		expect(prepared._yay!.targetAnchor).toEqual({ kind: "create" });

		// The expected-absent target appears while the write is staged: the stale stage must not
		// clobber it.
		const winner = await write_file({
			t,
			credential: writer.credential,
			path: "/anchor/sub/new.md",
			content: "# Winner\n",
		});
		expect(winner.status).toBe(200);

		const published = await t.mutation(internal.public_api.publish_file_write, {
			stageId: prepared._yay!.stageId,
			content: "# Loser\n",
			targetAnchor: prepared._yay!.targetAnchor,
		});
		expect(published._nay).toMatchObject({ name: "stale_write" });
		expect(await read_file_content({ t, credential: writer.credential, path: "/anchor/sub/new.md" })).toContain(
			"# Winner",
		);
		await t.run(async (ctx) => {
			expect(await ctx.db.query("public_api_file_write_stages").collect()).toEqual([]);
			expect((await ctx.db.query("files_r2_object_deletion_jobs").collect()).length).toBe(2);
		});
	});

	test("a staged create refuses a current intermediate lock and succeeds after it is removed", async () => {
		const t = test_convex();
		install_r2_object_reads();
		stub_confirmed_deletes();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-epoch" });

		const seeded = await write_file({ t, credential: writer.credential, path: "/aba-dir/seed.md", content: "# S\n" });
		expect(seeded.status).toBe(200);
		const folder = await find_active_node({ t, db: writer.db, path: "/aba-dir" });

		const prepare_stage = async () =>
			await t.mutation(internal.public_api.prepare_file_write, {
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				userId: writer.db.userId,
				principalRef: { kind: "user_api_key", credentialId: writer.credentialId },
				path: "/aba-dir/mid/new.md",
				overwrite: "replace",
				contentType: "text/markdown",
				yjsRootKind: "rich_text",
				contentSize: 7,
				yjsSnapshotSize: 7,
			});
		// Two stages start while /aba-dir/mid does not exist.
		const stage1 = await prepare_stage();
		const stage3 = await prepare_stage();
		expect(stage1._nay).toBeUndefined();
		expect(stage3._nay).toBeUndefined();

		// The missing intermediate folder appears and locks while the writes are staged.
		const midId = await t.run(async (ctx) => {
			const now = Date.now();
			return await ctx.db.insert("files_nodes", {
				readOnly: false,
				readOnlyDecisionId: null,
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				parentId: folder!._id,
				name: "mid",
				sortName: files_sort_text_key("mid"),
				path: "/aba-dir/mid",
				treePath: "/aba-dir/mid/",
				pathDepth: 2,
				kind: "folder",
				lowercaseExtension: null,
				createdBy: writer.db.userId,
				updatedBy: writer.db.userId,
				updatedAt: now,
				contentType: null,
				assetId: null,
				pendingContentVersion: 1,
				contentByteSize: null,
				textKind: null,
				collaborationEnabled: null,
				yjsSnapshotId: null,
				yjsLastSequenceId: null,
				statsId: null,
				contentTooLargeByteSize: null,
				contentShapeMismatchAt: null,
				contentYjsStateTooLargeByteSize: null,
				restrictedScopeNodeId: null,
				extendedScopeNodeId: null,
				isRestrictedScopeRoot: false,
				archiveOperationId: null,
			});
		});
		await set_lock({ writer, nodeId: midId, locked: true });

		// Stage 1 sees the current lock and refuses.
		const published1 = await t.mutation(internal.public_api.publish_file_write, {
			stageId: stage1._yay!.stageId,
			content: "# One\n",
			targetAnchor: stage1._yay!.targetAnchor,
		});
		expect(published1._nay).toMatchObject({ name: "read_only" });

		// Stage 3 succeeds after the folder is unlocked and deleted.
		await set_lock({ writer, nodeId: midId, locked: false });
		await t.run(async (ctx) => ctx.db.delete("files_nodes", midId));

		const published3 = await t.mutation(internal.public_api.publish_file_write, {
			stageId: stage3._yay!.stageId,
			content: "# Three\n",
			targetAnchor: stage3._yay!.targetAnchor,
		});
		expect(published3._nay).toBeUndefined();
		expect(await find_active_node({ t, db: writer.db, path: "/aba-dir/mid/new.md" })).not.toBeNull();
	});

	test("write hides a restricted ancestor that appears while the stage uploads", async () => {
		const t = test_convex();
		install_r2_object_reads();
		stub_confirmed_deletes();
		const writer = await seed_locks_member_writer({ t, clerkUserId: "clerk-lock-write-hidden-ancestor" });
		const deferred = defer_file_stage_puts();

		const writePromise = write_file({
			t,
			credential: writer.credential,
			path: "/write-hidden/new.md",
			content: "# New\n",
		});
		await deferred.putsStarted;
		const stage = await t.run(async (ctx) => ctx.db.query("public_api_file_write_stages").first());
		expect(stage?.path).toBe("/write-hidden/new.md");
		const stagedKeys = [stage!.yjsSnapshotAssetId, stage!.contentSnapshotAssetId].map((assetId) =>
			r2_create_asset_key({
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				assetId,
			}),
		);

		const hiddenFolderId = await seed_restricted_root_folder({ t, db: writer.db, name: "write-hidden" });
		deferred.releasePuts();

		const response = await writePromise;
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
		expect(await find_active_node({ t, db: writer.db, path: "/write-hidden/new.md" })).toBeNull();
		await t.run(async (ctx) => {
			const hiddenFolder = await ctx.db.get("files_nodes", hiddenFolderId);
			expect(hiddenFolder?.archiveOperationId).toBeNull();
			expect(hiddenFolder?.restrictedScopeNodeId).toBe(hiddenFolderId);
			expect(await ctx.db.query("public_api_file_write_stages").collect()).toEqual([]);
			expect(await ctx.db.get("files_r2_assets", stage!.yjsSnapshotAssetId)).toBeNull();
			expect(await ctx.db.get("files_r2_assets", stage!.contentSnapshotAssetId)).toBeNull();
			const jobs = await ctx.db.query("files_r2_object_deletion_jobs").collect();
			expect(jobs.map((job) => job.r2Key).sort()).toEqual([...stagedKeys].sort());
			expect(jobs.every((job) => job.reason === "failed_create")).toBe(true);
		});
	});

	test("touch hides a restricted ancestor that appears while the stage uploads", async () => {
		const t = test_convex();
		install_r2_object_reads();
		stub_confirmed_deletes();
		const writer = await seed_locks_member_writer({ t, clerkUserId: "clerk-lock-touch-hidden-ancestor" });
		const deferred = defer_file_stage_puts();

		const touchPromise = t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({ paths: ["/touch-hidden/new.md"] }),
		});
		await deferred.putsStarted;
		const stage = await t.run(async (ctx) => ctx.db.query("public_api_file_write_stages").first());
		expect(stage?.path).toBe("/touch-hidden/new.md");
		const stagedKeys = [stage!.yjsSnapshotAssetId, stage!.contentSnapshotAssetId].map((assetId) =>
			r2_create_asset_key({
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				assetId,
			}),
		);

		const hiddenFolderId = await seed_restricted_root_folder({ t, db: writer.db, name: "touch-hidden" });
		deferred.releasePuts();

		const response = await touchPromise;
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
		expect(await find_active_node({ t, db: writer.db, path: "/touch-hidden/new.md" })).toBeNull();
		await t.run(async (ctx) => {
			const hiddenFolder = await ctx.db.get("files_nodes", hiddenFolderId);
			expect(hiddenFolder?.archiveOperationId).toBeNull();
			expect(hiddenFolder?.restrictedScopeNodeId).toBe(hiddenFolderId);
			expect(await ctx.db.query("public_api_file_write_stages").collect()).toEqual([]);
			expect(await ctx.db.get("files_r2_assets", stage!.yjsSnapshotAssetId)).toBeNull();
			expect(await ctx.db.get("files_r2_assets", stage!.contentSnapshotAssetId)).toBeNull();
			const jobs = await ctx.db.query("files_r2_object_deletion_jobs").collect();
			expect(jobs.map((job) => job.r2Key).sort()).toEqual([...stagedKeys].sort());
			expect(jobs.every((job) => job.reason === "failed_create")).toBe(true);
		});
	});

	test("touch succeeds when the current appeared target is writable", async () => {
		const t = test_convex();
		install_r2_object_reads();
		stub_confirmed_deletes();
		const writer = await seed_locks_member_writer({ t, clerkUserId: "clerk-lock-touch-revoked-ancestor" });
		const outerId = await t.run(async (ctx) => {
			const now = Date.now();
			const nodeId = await ctx.db.insert("files_nodes", {
				readOnly: false,
				readOnlyDecisionId: null,
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				parentId: files_ROOT_ID,
				name: "outer",
				sortName: files_sort_text_key("outer"),
				path: "/outer",
				treePath: "/outer/",
				pathDepth: 1,
				kind: "folder",
				lowercaseExtension: null,
				createdBy: writer.db.userId,
				updatedBy: writer.db.userId,
				updatedAt: now,
				contentType: null,
				assetId: null,
				pendingContentVersion: 1,
				contentByteSize: null,
				textKind: null,
				collaborationEnabled: null,
				yjsSnapshotId: null,
				yjsLastSequenceId: null,
				statsId: null,
				contentTooLargeByteSize: null,
				contentShapeMismatchAt: null,
				contentYjsStateTooLargeByteSize: null,
				restrictedScopeNodeId: null,
				extendedScopeNodeId: null,
				isRestrictedScopeRoot: false,
				archiveOperationId: null,
			});
			await ctx.db.patch("files_nodes", nodeId, { restrictedScopeNodeId: nodeId });
			await ctx.db.insert("access_control_permission_grants", {
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				resourceKind: "file",
				resourceId: String(nodeId),
				principalKind: "user",
				userId: writer.userId,
				permission: "content.write",
				createdAt: now,
				updatedAt: now,
			});
			return nodeId;
		});
		const deferred = defer_file_stage_puts();
		const touchPromise = t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({ paths: ["/outer/inner/new.md"] }),
		});
		await deferred.putsStarted;
		const stage = await t.run(async (ctx) => ctx.db.query("public_api_file_write_stages").first());
		expect(stage?.path).toBe("/outer/inner/new.md");
		const stagedKeys = [stage!.yjsSnapshotAssetId, stage!.contentSnapshotAssetId].map((assetId) =>
			r2_create_asset_key({
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				assetId,
			}),
		);

		const innerId = await t.run(async (ctx) => {
			const grants = await ctx.db.query("access_control_permission_grants").collect();
			for (const grant of grants) {
				if (grant.resourceId === String(outerId) && grant.userId === writer.userId) {
					await ctx.db.delete("access_control_permission_grants", grant._id);
				}
			}
			const now = Date.now();
			const nodeId = await ctx.db.insert("files_nodes", {
				readOnly: false,
				readOnlyDecisionId: null,
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				parentId: outerId,
				name: "inner",
				sortName: files_sort_text_key("inner"),
				path: "/outer/inner",
				treePath: "/outer/inner/",
				pathDepth: 2,
				kind: "folder",
				lowercaseExtension: null,
				createdBy: writer.db.userId,
				updatedBy: writer.db.userId,
				updatedAt: now,
				contentType: null,
				assetId: null,
				pendingContentVersion: 1,
				contentByteSize: null,
				textKind: null,
				collaborationEnabled: null,
				yjsSnapshotId: null,
				yjsLastSequenceId: null,
				statsId: null,
				contentTooLargeByteSize: null,
				contentShapeMismatchAt: null,
				contentYjsStateTooLargeByteSize: null,
				restrictedScopeNodeId: null,
				extendedScopeNodeId: null,
				isRestrictedScopeRoot: false,
				archiveOperationId: null,
			});
			await ctx.db.patch("files_nodes", nodeId, { restrictedScopeNodeId: nodeId });
			await ctx.db.insert("access_control_permission_grants", {
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				resourceKind: "file",
				resourceId: String(nodeId),
				principalKind: "user",
				userId: writer.userId,
				permission: "content.write",
				createdAt: now,
				updatedAt: now,
			});
			return nodeId;
		});
		const targetId = await seed_markdown_file({
			t,
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			path: "/outer/inner/new.md",
			committedMarkdown: "# Winner\n",
		});
		await t.run(async (ctx) => ctx.db.patch("files_nodes", targetId, { restrictedScopeNodeId: innerId }));
		const locked = await writer.owner.mutation(api.files_nodes.read_only_set, {
			readOnly: true,
			membershipId: writer.db.membershipId,
			nodeId: outerId,
		});
		expect(locked._nay).toBeUndefined();
		const unlocked = await writer.owner.mutation(api.files_nodes.read_only_set, {
			readOnly: false,
			membershipId: writer.db.membershipId,
			nodeId: outerId,
		});
		expect(unlocked._nay).toBeUndefined();
		deferred.releasePuts();

		const response = await touchPromise;
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			files: [{ path: "/outer/inner/new.md", nodeId: targetId, created: false }],
		});
		await t.run(async (ctx) => {
			expect((await ctx.db.get("files_nodes", targetId))?.archiveOperationId).toBeNull();
			expect(await ctx.db.query("public_api_file_write_stages").collect()).toEqual([]);
			expect(await ctx.db.get("files_r2_assets", stage!.yjsSnapshotAssetId)).toBeNull();
			expect(await ctx.db.get("files_r2_assets", stage!.contentSnapshotAssetId)).toBeNull();
			const jobs = await ctx.db.query("files_r2_object_deletion_jobs").collect();
			expect(jobs.map((job) => job.r2Key).sort()).toEqual([...stagedKeys].sort());
		});
	});

	test("publish_file_touch refuses a destination locked during staging and a locked appeared target", async () => {
		const t = test_convex();
		install_r2_object_reads();
		stub_confirmed_deletes();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-touch-publish" });

		const seeded = await write_file({ t, credential: writer.credential, path: "/tlock/seed.md", content: "# S\n" });
		expect(seeded.status).toBe(200);
		const folder = await find_active_node({ t, db: writer.db, path: "/tlock" });

		// Create branch: the destination folder locks between staging and publish.
		const prepared = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			principalRef: { kind: "user_api_key", credentialId: writer.credentialId },
			path: "/tlock/new.md",
			overwrite: "fail",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 0,
			yjsSnapshotSize: 7,
		});
		expect(prepared._nay).toBeUndefined();
		await set_lock({ writer, nodeId: folder!._id, locked: true });
		const published = await t.mutation(internal.public_api.publish_file_touch, {
			stageId: prepared._yay!.stageId,
			targetAnchor: prepared._yay!.targetAnchor,
		});
		expect(published._nay).toMatchObject({ name: "read_only", message: "This item is read-only." });
		expect(await find_active_node({ t, db: writer.db, path: "/tlock/new.md" })).toBeNull();
		await set_lock({ writer, nodeId: folder!._id, locked: false });

		// Exists branch: the target appears during staging and is locked. The touch must refuse
		// instead of answering satisfied on a locked file.
		const prepared2 = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			principalRef: { kind: "user_api_key", credentialId: writer.credentialId },
			path: "/tlock/appeared.md",
			overwrite: "fail",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 0,
			yjsSnapshotSize: 7,
		});
		expect(prepared2._nay).toBeUndefined();
		const appeared = await write_file({
			t,
			credential: writer.credential,
			path: "/tlock/appeared.md",
			content: "# Here\n",
		});
		expect(appeared.status).toBe(200);
		const appearedNode = await find_active_node({ t, db: writer.db, path: "/tlock/appeared.md" });
		await set_lock({ writer, nodeId: appearedNode!._id, locked: true });
		const published2 = await t.mutation(internal.public_api.publish_file_touch, {
			stageId: prepared2._yay!.stageId,
			targetAnchor: prepared2._yay!.targetAnchor,
		});
		expect(published2._nay).toMatchObject({ name: "read_only", message: "This item is read-only." });
		expect(await t.run(async (ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);

		// Unlock the folder and prove the same staged touch can create the file.
		const prepared3 = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			principalRef: { kind: "user_api_key", credentialId: writer.credentialId },
			path: "/tlock/new.md",
			overwrite: "fail",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 0,
			yjsSnapshotSize: 7,
		});
		const published3 = await t.mutation(internal.public_api.publish_file_touch, {
			stageId: prepared3._yay!.stageId,
			targetAnchor: prepared3._yay!.targetAnchor,
		});
		expect(published3._nay).toBeUndefined();
		expect(published3._yay).toMatchObject({ created: true });
	});

	test("touch succeeds when an appeared target is unlocked before publish", async () => {
		const t = test_convex();
		install_r2_object_reads();
		stub_confirmed_deletes();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-touch-appeared-aba" });

		// Hold both staged PUTs after prepare. This gives another writer time to create the target
		// and take it through a lock → unlock cycle before the touch publish transaction starts.
		const installedFetch = globalThis.fetch;
		let startedWriteCount = 0;
		let markWritesStarted: () => void = () => {};
		let releaseWrites: () => void = () => {};
		const writesStarted = new Promise<void>((resolve) => {
			markWritesStarted = resolve;
		});
		const writesReleased = new Promise<void>((resolve) => {
			releaseWrites = resolve;
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url.startsWith("https://r2.test/upload?key=") && init?.method === "PUT") {
					startedWriteCount += 1;
					if (startedWriteCount === 2) {
						markWritesStarted();
					}
					await writesReleased;
				}
				return await installedFetch(input, init);
			}),
		);

		const touchPromise = t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({ paths: ["/appeared-aba.md"] }),
		});
		await writesStarted;
		const stage = await t.run(async (ctx) =>
			ctx.db
				.query("public_api_file_write_stages")
				.withIndex("by_organization_workspace", (q) =>
					q.eq("organizationId", writer.db.organizationId).eq("workspaceId", writer.db.workspaceId),
				)
				.first(),
		);
		expect(stage?.path).toBe("/appeared-aba.md");
		const stagedKeys = [stage!.yjsSnapshotAssetId, stage!.contentSnapshotAssetId].map((assetId) =>
			r2_create_asset_key({
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				assetId,
			}),
		);

		const appearedNodeId = await seed_markdown_file({
			t,
			organizationId: writer.db.organizationId,
			workspaceId: writer.db.workspaceId,
			userId: writer.db.userId,
			path: "/appeared-aba.md",
			committedMarkdown: "# Winner\n",
		});
		await set_lock({ writer, nodeId: appearedNodeId, locked: true });
		await set_lock({ writer, nodeId: appearedNodeId, locked: false });
		releaseWrites();

		const response = await touchPromise;
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			files: [{ path: "/appeared-aba.md", nodeId: appearedNodeId, created: false }],
		});
		expect(await read_file_content({ t, credential: writer.credential, path: "/appeared-aba.md" })).toContain(
			"# Winner",
		);
		await t.run(async (ctx) => {
			const activeNodes = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", writer.db.organizationId)
						.eq("workspaceId", writer.db.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/appeared-aba.md")
						.eq("archiveOperationId", null),
				)
				.collect();
			expect(activeNodes.map((node) => node._id)).toEqual([appearedNodeId]);
			expect(await ctx.db.query("public_api_file_write_stages").collect()).toEqual([]);
			expect(await ctx.db.get("files_r2_assets", stage!.yjsSnapshotAssetId)).toBeNull();
			expect(await ctx.db.get("files_r2_assets", stage!.contentSnapshotAssetId)).toBeNull();
			const jobs = await ctx.db.query("files_r2_object_deletion_jobs").collect();
			expect(jobs.map((job) => job.r2Key).sort()).toEqual([...stagedKeys].sort());
		});
	});

	test("a locked stored file refuses overwrite=replace until unlocked", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-lock-replace" });

		// This stored Markdown file is not editable, so replace is its only write path.
		const occupant = await writer.asUser.mutation(api.files_nodes.create_upload_node, {
			membershipId: writer.db.membershipId,
			parentId: "root",
			filename: "stored.md",
			contentType: "text/markdown;charset=utf-8",
			size: 3,
		});
		expect(occupant._nay).toBeUndefined();
		const occupantNodeId = occupant._yay!.nodeId;
		await set_lock({ writer, nodeId: occupantNodeId, locked: true });

		const refused = await write_file({
			t,
			credential: writer.credential,
			path: "/stored.md",
			content: "# Replace\n",
			overwrite: "replace",
		});
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });
		await t.run(async (ctx) => {
			const target = await ctx.db.get("files_nodes", occupantNodeId);
			expect(target?.archiveOperationId).toBeNull();
		});

		// Unlock the stored file and prove the same replace can archive and recreate it.
		await set_lock({ writer, nodeId: occupantNodeId, locked: false });
		const allowed = await write_file({
			t,
			credential: writer.credential,
			path: "/stored.md",
			content: "# Replace\n",
			overwrite: "replace",
		});
		expect(allowed.status).toBe(200);
		const replaced = await find_active_node({ t, db: writer.db, path: "/stored.md" });
		expect(replaced).not.toBeNull();
		expect(replaced!._id).not.toBe(occupantNodeId);
	});

	test("overwrite=replace keeps an old stored file name over the limit", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-replace-old-long-name" });
		const occupant = await writer.asUser.mutation(api.files_nodes.create_upload_node, {
			membershipId: writer.db.membershipId,
			parentId: "root",
			filename: "stored.md",
			contentType: "text/markdown;charset=utf-8",
			size: 3,
		});
		if (occupant._nay) throw new Error(occupant._nay.message);
		// A name saved before the limit existed.
		const longName = `${"n".repeat(files_NAME_MAX_LENGTH)}.md`;
		await t.run((ctx) =>
			ctx.db.patch("files_nodes", occupant._yay.nodeId, {
				name: longName,
				sortName: files_sort_text_key(longName),
				path: `/${longName}`,
				treePath: `/${longName}`,
			}),
		);

		const written = await write_file({
			t,
			credential: writer.credential,
			path: `/${longName}`,
			content: "# Replace\n",
			overwrite: "replace",
		});
		expect(written.status, "replace of an old long-named stored file").toBe(200);
		const replaced = await find_active_node({ t, db: writer.db, path: `/${longName}` });
		expect(replaced?._id).not.toBe(occupant._yay.nodeId);
	});

	test("write and touch refuse a new name over the limit with 400, before any upload", async () => {
		const t = test_convex();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-write-new-long-name" });
		const path = `/${"n".repeat(files_NAME_MAX_LENGTH + 1)}.md`;

		const written = await write_file({ t, credential: writer.credential, path, content: "# Long\n" });
		expect(written.status, "a write of a new name over the limit").toBe(400);
		expect(await written.json()).toEqual({
			message: "Names can have at most 255 characters.",
			errorCode: "invalid_input",
		});
		const touched = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({ paths: [path] }),
		});
		expect(touched.status, "a touch of a new name over the limit").toBe(400);
		// The refusal comes before the stage and its R2 objects.
		expect(await t.run((ctx) => ctx.db.query("files_r2_assets").collect())).toEqual([]);
	});

	test("write and touch add new folders below an existing folder about 500 levels deep during a Move", async () => {
		const t = test_convex({ transactionLimits: true });
		install_r2_object_reads();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-write-deep-folder-move" });
		const newFolders = 8;
		// The deepest chain of one-letter folders that still leaves room for the new folders and a file name.
		const depth = Math.floor((files_PATH_MAX_LENGTH - "/w.md".length) / 2) - newFolders;
		const { path: deepPath } = await test_seed_folder_chain(t, {
			scope: writer.db,
			createdBy: writer.db.userId,
			parentId: files_ROOT_ID,
			parentPath: "",
			startDepth: 1,
			depth,
			restrictedScopeNodeId: null,
		});
		// Another folder is in a Move, so every path is found by name from the root.
		await t.run(async (ctx) => {
			const movingId = await ctx.db.insert("files_nodes", {
				...test_mocks.files.base(),
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				createdBy: writer.db.userId,
				updatedBy: writer.db.userId,
				parentId: files_ROOT_ID,
				name: "moving",
				sortName: files_sort_text_key("moving"),
				kind: "folder",
				path: "/moving",
				treePath: "/moving/",
				pathDepth: 1,
			});
			await test_db_hold_move_source(ctx, writer.db, { kind: "saved", id: movingId });
		});
		const below = (head: string) => `${deepPath}/${Array<string>(newFolders).fill(head).join("/")}`;

		const written = await write_file({
			t,
			credential: writer.credential,
			path: `${below("b")}/w.md`,
			content: "# Deep\n",
		});
		expect(written.status, "a write with new folders below the deep folder").toBe(200);
		const touched = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({ paths: [`${below("c")}/t.md`] }),
		});
		expect(touched.status, "a touch with new folders below the deep folder").toBe(200);
	});

	test("write prepare reads the same docs for any path depth during a Move, and checks names below the folder it finds", async () => {
		const t = test_convex();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-write-prepare-reads" });
		const reads: number[] = [];
		test_spy_handler(prepare_file_write, async (handler, ctx, args) => {
			const before = await ctx.meta.getTransactionMetrics();
			const result = await handler(ctx, args);
			reads.push((await ctx.meta.getTransactionMetrics()).documentsRead.used - before.documentsRead.used);
			return result;
		});
		await t.run(async (ctx) => {
			let parentId: Id<"files_nodes"> | typeof files_ROOT_ID = files_ROOT_ID;
			let path = "";
			for (let pathDepth = 1; pathDepth <= 100; pathDepth++) {
				path = `${path}/a`;
				parentId = await ctx.db.insert("files_nodes", {
					...test_mocks.files.base(),
					organizationId: writer.db.organizationId,
					workspaceId: writer.db.workspaceId,
					createdBy: writer.db.userId,
					updatedBy: writer.db.userId,
					parentId,
					name: "a",
					sortName: files_sort_text_key("a"),
					kind: "folder",
					path,
					treePath: `${path}/`,
					// The Move has not reached these folders yet, so each one keeps a deeper old depth.
					pathDepth: pathDepth + 10,
				});
			}
			// Another folder is in a Move, so path lookups use the Move's pinned view.
			const movingId = await ctx.db.insert("files_nodes", {
				...test_mocks.files.base(),
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				createdBy: writer.db.userId,
				updatedBy: writer.db.userId,
				parentId: files_ROOT_ID,
				name: "moving",
				sortName: files_sort_text_key("moving"),
				kind: "folder",
				path: "/moving",
				treePath: "/moving/",
				pathDepth: 1,
			});
			await test_db_hold_move_source(ctx, writer.db, { kind: "saved", id: movingId });
		});
		const prepare = (folders: number, name: string) =>
			t.mutation(internal.public_api.prepare_file_write, {
				organizationId: writer.db.organizationId,
				workspaceId: writer.db.workspaceId,
				userId: writer.db.userId,
				principalRef: { kind: "user_api_key", credentialId: writer.credentialId },
				path: `/${Array<string>(folders).fill("a").join("/")}/${name}`,
				overwrite: "fail",
				contentType: "text/markdown",
				yjsRootKind: "rich_text",
				contentSize: 4,
				yjsSnapshotSize: 7,
			});

		expect((await prepare(50, "f.md"))._nay).toBeUndefined();
		expect((await prepare(100, "f.md"))._nay).toBeUndefined();
		// During a Move, the path is found with exact path indexes, not by reading each folder by name.
		expect(reads[1], "50 more folders on the path cost no more reads").toBe(reads[0]);
		// The new name must be checked even though the folder's stored depth is deeper than the path.
		expect(
			await prepare(100, `${"n".repeat(files_NAME_MAX_LENGTH + 1)}.md`),
			"a new name over the limit",
		).toMatchObject({
			_nay: { name: "invalid_input", message: "Names can have at most 255 characters." },
		});
	});

	test("write and touch refuse a path with too many new folders with 400, before any upload", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const writer = await seed_locks_writer({ t, clerkUserId: "clerk-write-too-many-folders" });
		const folders = Array<string>(files_NEW_FOLDER_DEPTH_MAX + 1).fill("a");
		const path = `/${folders.join("/")}/f.md`;

		const written = await write_file({ t, credential: writer.credential, path, content: "# Deep\n" });
		expect(written.status, "a write that adds one new folder too many").toBe(400);
		expect(await written.json()).toEqual({
			message: `This path creates too many new folders (limit ${files_NEW_FOLDER_DEPTH_MAX}).`,
			errorCode: "invalid_input",
		});
		const touched = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: auth_headers(writer.credential),
			body: JSON.stringify({ paths: [path] }),
		});
		expect(touched.status, "a touch that adds one new folder too many").toBe(400);
		// The refusal comes before the stage and its R2 objects.
		expect(await t.run((ctx) => ctx.db.query("files_r2_assets").collect())).toEqual([]);
		expect(r2Objects.size, "the refusal comes before any R2 write").toBe(0);
	});
});

describe("service file writes", () => {
	const SERVICE_CAPABILITIES: plugins_Capability[] = [
		"plugin.service.connect",
		"workspace.files.write",
		"workspace.files.manage-read-only",
	];

	/**
	 * Seed the docs a sealed service holds after the real exchange-and-seal flow: a ready plugin
	 * version, an enabled installation, and a grant sealed to a destination. The exchange and seal
	 * routes themselves are covered by `public_api_service_uploads.test.ts`; these tests exercise
	 * the write door behind them.
	 */
	async function seed_sealed_service(args: {
		t: ReturnType<typeof test_convex>;
		db: Awaited<ReturnType<typeof seed_signed_in_membership>>;
		acceptedCapabilities?: plugins_Capability[];
		destinationPathPrefix?: string;
		phase?: "interactive" | "processing";
		actorUserId?: Id<"users">;
		/**
		 * A second plugin in the same workspace, for the tests about one plugin's lock.
		 */
		pluginName?: string;
	}) {
		const token = `psg_${crypto_random_hex(32)}`;
		const tokenHash = await crypto_sha256_hex(token);
		const seeded = await args.t.run(async (ctx) => {
			const now = Date.now();
			const capabilities = args.acceptedCapabilities ?? SERVICE_CAPABILITIES;
			const pluginName = args.pluginName ?? "council";
			const binding = await ctx.db
				.query("plugins_service_account_bindings")
				.withIndex("by_organization_workspace_pluginName_publisher_source", (q) =>
					q
						.eq("organizationId", args.db.organizationId)
						.eq("workspaceId", args.db.workspaceId)
						.eq("pluginName", pluginName)
						.eq("publisherUserId", args.db.userId)
						.eq("sourceRepositoryUrl", "https://github.com/bonobo/council-plugin"),
				)
				.first();
			const serviceAccountId =
				binding?.serviceAccountId ??
				(await ctx.db.insert("access_control_service_accounts", {
					organizationId: args.db.organizationId,
					workspaceId: args.db.workspaceId,
					name: pluginName,
					createdBy: args.db.userId,
					createdAt: now,
					updatedAt: now,
					revokedAt: null,
				}));
			if (!binding) {
				await ctx.db.insert("plugins_service_account_bindings", {
					organizationId: args.db.organizationId,
					workspaceId: args.db.workspaceId,
					pluginName,
					publisherUserId: args.db.userId,
					sourceRepositoryUrl: "https://github.com/bonobo/council-plugin",
					serviceAccountId,
				});
			}
			const pluginVersionId = await ctx.db.insert("plugins_versions", {
				name: pluginName,
				displayName: "Council",
				version: "0.1.0",
				description: "Meetings with named transcripts",
				reviewStatus: "passed",
				reviewId: null,
				isLatest: true,
				artifactHash: `sha256:${"a".repeat(64)}`,
				sourceRepositoryUrl: "https://github.com/bonobo/council-plugin",
				sourceOwner: "bonobo",
				sourceRepo: "council-plugin",
				sourceCommitSha: "1234567890abcdef1234567890abcdef12345678",
				manifestR2Key: "plugins/council/manifest.json",
				backendEntrypointFile: null,
				configuration: null,
				mounts: [],
				events: [],
				capabilities,
				pages: [],
				fileViews: [],
				outboundOrigins: [],
				uiOutboundOrigins: [],
				mcpServers: [],
				mcpServersFingerprint: "mcp-servers-hash",
				skills: [],
				files: [],
				sourceStatus: "ready",
				sourceLastError: null,
				createdBy: args.db.userId,
				updatedAt: now,
				secrets: [],
				endpoints: [],
				userWritableCollections: null,
			});
			const installationId = await ctx.db.insert("plugins_workspace_installations", {
				organizationId: args.db.organizationId,
				workspaceId: args.db.workspaceId,
				serviceAccountId,
				pluginVersionId,
				pluginName,
				status: "enabled",
				managementAccess: "selected",
				configurationYaml: null,
				acceptedCapabilities: capabilities,
				capabilitiesAcceptedAt: now,
				acceptedOutboundOrigins: [],
				acceptedUiOutboundOrigins: [],
				acceptedMcpServersFingerprint: "mcp-servers-hash",
				acceptedSkillNames: [],
				outboundOriginsAcceptedAt: now,
				installedBy: args.db.userId,
				updatedBy: args.db.userId,
				updatedAt: now,
			});
			const installation = (await ctx.db.get("plugins_workspace_installations", installationId))!;
			const membership = (await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_workspace_user_active", (q) =>
					q
						.eq("workspaceId", args.db.workspaceId)
						.eq("userId", args.actorUserId ?? args.db.userId)
						.eq("active", true),
				)
				.unique())!;
			const pair = await plugins_file_grants_db_ensure_pair(ctx, {
				installation,
				membership,
				membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, membership),
			});
			const grantId = await ctx.db.insert("plugin_service_grants", {
				organizationId: args.db.organizationId,
				workspaceId: args.db.workspaceId,
				serviceAccountId,
				installationId,
				pluginVersionId,
				pluginName,
				actorUserId: args.actorUserId ?? args.db.userId,
				tokenHash,
				scopes: ["plugin_data:read", "plugin_data:write", "files:write"],
				principalKey: `plugin_service:${args.db.organizationId}:${args.db.workspaceId}:${installationId}`,
				filePairId: pair._id,
				phase: args.phase ?? "processing",
				destinationPathPrefix: args.destinationPathPrefix ?? "/meetings",
				expiresAt: now + 60 * 60 * 1000,
				updatedAt: now,
			});
			return { pluginVersionId, installationId, grantId, serviceAccountId, membershipId: membership._id };
		});
		await grant_plugin_file_access({
			t: args.t,
			userId: args.actorUserId ?? args.db.userId,
			membershipId: seeded.membershipId,
			installationId: seeded.installationId,
			rootNodeId: null,
			level: "write",
		});
		return { token, ...seeded };
	}

	async function service_write(args: {
		t: ReturnType<typeof test_convex>;
		token: string;
		path: string;
		content: string;
		overwrite?: "replace" | "fail";
		skipIfUnchanged?: boolean;
		readOnly?: boolean;
		force?: boolean;
	}) {
		return await args.t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(args.token),
			body: JSON.stringify({
				path: args.path,
				content: args.content,
				...(args.overwrite ? { overwrite: args.overwrite } : {}),
				...(args.skipIfUnchanged === undefined ? {} : { skipIfUnchanged: args.skipIfUnchanged }),
				...(args.readOnly === undefined ? {} : { access: { readOnly: args.readOnly } }),
				...(args.force === undefined ? {} : { force: args.force }),
			}),
		});
	}

	async function find_active_node(args: {
		t: ReturnType<typeof test_convex>;
		db: Awaited<ReturnType<typeof seed_signed_in_membership>>;
		path: string;
	}) {
		return await args.t.run(async (ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", args.db.organizationId)
						.eq("workspaceId", args.db.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", args.path)
						.eq("archiveOperationId", null),
				)
				.first(),
		);
	}

	test("a sealed service write by a payer with no credits refuses with 402", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-write-broke" });
		const service = await seed_sealed_service({ t, db });
		// The grant's actor is the payer here (default-billed organization). Move them to Free with
		// an empty meter, the one state the credit gate refuses.
		await t.run(async (ctx) => {
			await test_mocks_fill_db_with.plan(ctx, { userId: db.userId, plan: "Free" });
			const snapshot = await ctx.db
				.query("billing_usage_snapshots")
				.withIndex("by_user", (q) => q.eq("userId", db.userId))
				.first();
			if (!snapshot?.meter) {
				throw new Error("Expected a seeded usage snapshot");
			}
			await ctx.db.patch("billing_usage_snapshots", snapshot._id, { meter: { ...snapshot.meter, balance: 0 } });
		});

		const refused = await service_write({
			t,
			token: service.token,
			path: "/meetings/meeting-broke/meeting.md",
			content: "# Meeting\n",
		});
		expect(refused.status).toBe(402);
		expect(await refused.json()).toEqual({ message: "Insufficient funds", errorCode: "insufficient_funds" });
		expect(await find_active_node({ t, db, path: "/meetings/meeting-broke/meeting.md" })).toBeNull();
	});

	test("labels every new file and folder and updates the file in place", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-write-create" });
		const service = await seed_sealed_service({ t, db });

		const written = await service_write({
			t,
			token: service.token,
			path: "/meetings/meeting-1/meeting.md",
			content: "# Meeting\n",
		});
		expect(written.status).toBe(200);
		const writtenBody = (await written.json()) as { path: string; nodeId: string; contentType: string };
		expect(writtenBody).toEqual({
			path: "/meetings/meeting-1/meeting.md",
			nodeId: expect.any(String),
			contentType: "text/markdown;charset=utf-8",
			revision: expect.any(String),
			size: expect.any(Number),
			contentChanged: false,
			normalizations: [],
			usedEditorText: false,
		});

		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "clerk-service-write-create",
			external_id: db.userId,
		});
		for (const path of ["/meetings", "/meetings/meeting-1", "/meetings/meeting-1/meeting.md"]) {
			const node = await find_active_node({ t, db, path });
			expect(
				await asUser.query(api.files_metadata.get_entries, {
					membershipId: db.membershipId,
					fileNodeId: node!._id,
				}),
			).toEqual([
				{ key: "source", value: "plugin" },
				{ key: "plugin-name", value: "council" },
			]);
		}

		const updated = await service_write({
			t,
			token: service.token,
			path: "/meetings/meeting-1/meeting.md",
			content: "# Meeting\n\nUpdated by the service\n",
		});
		expect(updated.status).toBe(200);
		expect(((await updated.json()) as { nodeId: string }).nodeId).toBe(writtenBody.nodeId);

		// Every published write consumed its stage; nothing is left for the cleanup cron.
		const stages = await t.run(async (ctx) => await ctx.db.query("public_api_file_write_stages").collect());
		expect(stages).toEqual([]);
	});

	test("refuses a path outside the seal and a grant that was never sealed", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-write-fence" });
		const service = await seed_sealed_service({ t, db });

		const outside = await service_write({ t, token: service.token, path: "/elsewhere/note.md", content: "# Out\n" });
		expect(outside.status).toBe(403);
		expect(await outside.json()).toEqual({
			message: "Path is outside this grant's destination",
			errorCode: "permission_denied",
		});

		// Forge the doc the exchange refuses to mint: an interactive grant that somehow carries the
		// write scope and a destination. Only the phase is wrong, so this pins the phase fence.
		const interactive = await seed_sealed_service({ t, db, phase: "interactive" });
		const unsealed = await service_write({
			t,
			token: interactive.token,
			path: "/meetings/note.md",
			content: "# Early\n",
		});
		expect(unsealed.status).toBe(403);
		expect(await unsealed.json()).toEqual({
			message: "Path is outside this grant's destination",
			errorCode: "permission_denied",
		});

		expect(await find_active_node({ t, db, path: "/elsewhere/note.md" })).toBeNull();
		expect(await find_active_node({ t, db, path: "/meetings/note.md" })).toBeNull();
	});

	test("requires the exact editable plugin label and never skips a plugin write", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-write-ownership" });
		const service = await seed_sealed_service({ t, db });
		const memberContent = "# Member notes\n";
		const nodeId = await seed_markdown_file({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			path: "/meetings/notes.md",
			committedMarkdown: memberContent,
		});

		// Equal bytes cannot bypass the label check.
		const probe = await service_write({
			t,
			token: service.token,
			path: "/meetings/notes.md",
			content: memberContent,
			skipIfUnchanged: true,
		});
		expect(probe.status).toBe(403);
		expect(await probe.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });

		const overwrite = await service_write({
			t,
			token: service.token,
			path: "/meetings/notes.md",
			content: "# Taken over\n",
		});
		expect(overwrite.status).toBe(403);

		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "clerk-service-write-ownership",
			external_id: db.userId,
		});
		expect(
			(
				await asUser.mutation(api.files_metadata.set_entries, {
					membershipId: db.membershipId,
					fileNodeId: nodeId,
					metadataYaml: "plugin-name: other-plugin\nsource: plugin",
				})
			)._nay,
		).toBeUndefined();
		const foreign = await service_write({
			t,
			token: service.token,
			path: "/meetings/notes.md",
			content: "# Taken over\n",
		});
		expect(foreign.status).toBe(403);

		// A member can opt in this file without labelling its parent. Source is only descriptive.
		expect(
			(
				await asUser.mutation(api.files_metadata.set_entries, {
					membershipId: db.membershipId,
					fileNodeId: nodeId,
					metadataYaml: "plugin-name: council\nsource: member",
				})
			)._nay,
		).toBeUndefined();
		const adopted = await service_write({
			t,
			token: service.token,
			path: "/meetings/notes.md",
			content: memberContent,
			skipIfUnchanged: true,
		});
		expect(adopted.status).toBe(200);
		expect(await adopted.json()).toEqual({
			path: "/meetings/notes.md",
			nodeId,
			contentType: "text/markdown;charset=utf-8",
			revision: expect.any(String),
			size: expect.any(Number),
			contentChanged: false,
			normalizations: [],
			usedEditorText: false,
		});
		expect(
			await asUser.query(api.files_metadata.get_entries, { membershipId: db.membershipId, fileNodeId: nodeId }),
		).toEqual([
			{ key: "plugin-name", value: "council" },
			{ key: "source", value: "member" },
		]);
		for (const metadataYaml of ["plugin-name: council", "plugin-name: Council", "plugin-name: 123", "source: plugin"]) {
			expect(
				(
					await asUser.mutation(api.files_metadata.set_entries, {
						membershipId: db.membershipId,
						fileNodeId: nodeId,
						metadataYaml,
					})
				)._nay,
			).toBeUndefined();
			const result = await service_write({
				t,
				token: service.token,
				path: "/meetings/notes.md",
				content: memberContent,
				skipIfUnchanged: true,
			});
			expect(result.status).toBe(metadataYaml === "plugin-name: council" ? 200 : 403);
		}
	});

	test("a grant revoked between prepare and publish refuses the publish and the stage can still be cleaned", async () => {
		const t = test_convex();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-write-revoked" });
		const service = await seed_sealed_service({ t, db });

		const prepared = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			principalRef: { kind: "plugin_service", grantId: service.grantId },
			path: "/meetings/report.md",
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 16,
			yjsSnapshotSize: 16,
		});
		expect(prepared._nay).toBeUndefined();
		const stage = prepared._yay!;

		await t.run(async (ctx) => {
			await ctx.db.patch("plugin_service_grants", service.grantId, { revokedAt: Date.now() });
		});

		const published = await t.mutation(internal.public_api.publish_file_write, {
			stageId: stage.stageId,
			content: "# Report\n",
			targetAnchor: stage.targetAnchor,
		});
		expect(published._nay?.message).toBe("Unauthenticated");
		expect(await find_active_node({ t, db, path: "/meetings/report.md" })).toBeNull();

		// The route's failure path runs this cleanup; after it nothing is left of the write.
		await t.mutation(internal.public_api.cleanup_file_write_stage, { stageId: stage.stageId });
		const stages = await t.run(async (ctx) => await ctx.db.query("public_api_file_write_stages").collect());
		expect(stages).toEqual([]);
		expect(await t.run(async (ctx) => ctx.db.get("files_r2_assets", stage.yjsSnapshotAssetId))).toBeNull();
		expect(await t.run(async (ctx) => ctx.db.get("files_r2_assets", stage.contentSnapshotAssetId))).toBeNull();
	});

	test("force preserves Read-only and an ordinary write respects a later member lock", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-write-lock" });
		const service = await seed_sealed_service({ t, db });

		const written = await service_write({
			t,
			token: service.token,
			path: "/meetings/meeting-1/transcript.md",
			content: "# Transcript\n",
			readOnly: true,
		});
		expect(written.status).toBe(200);
		const node = await find_active_node({ t, db, path: "/meetings/meeting-1/transcript.md" });
		const installation = await t.run((ctx) => ctx.db.get("plugins_workspace_installations", service.installationId));
		expect(installation?.serviceAccountId).toEqual(expect.any(String));
		expect(node).toMatchObject({
			readOnly: true,
		});

		// The caller must request force to write a Read-only file.
		const updated = await service_write({
			t,
			token: service.token,
			path: "/meetings/meeting-1/transcript.md",
			content: "# Transcript\n\nRevised\n",
			force: true,
		});
		expect(updated.status).toBe(200);

		// A later write keeps a member's unlocked flag.
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "clerk-service-write-lock",
			external_id: db.userId,
		});
		const unlocked = await asUser.mutation(api.files_nodes.read_only_set, {
			readOnly: false,
			membershipId: db.membershipId,
			nodeId: node!._id,
		});
		expect(unlocked._nay).toBeUndefined();
		const afterUnlock = await find_active_node({ t, db, path: "/meetings/meeting-1/transcript.md" });
		expect(afterUnlock?.readOnly).toBe(false);
		expect(
			(
				await service_write({
					t,
					token: service.token,
					path: "/meetings/meeting-1/transcript.md",
					content: "# Unlocked\n",
					readOnly: true,
				})
			).status,
		).toBe(200);
		expect((await find_active_node({ t, db, path: "/meetings/meeting-1/transcript.md" }))?.readOnly).toBe(false);

		// A new lock still refuses an ordinary write.
		const relocked = await asUser.mutation(api.files_nodes.read_only_set, {
			readOnly: true,
			membershipId: db.membershipId,
			nodeId: node!._id,
		});
		expect(relocked._nay).toBeUndefined();
		const refused = await service_write({
			t,
			token: service.token,
			path: "/meetings/meeting-1/transcript.md",
			content: "# Transcript\n\nAgain\n",
		});
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });
	});

	test("Read-only creation needs plugin consent and the actor's write permission", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-write-consent" });

		// Without the create-read-only consent the locked create refuses before writing anything.
		const unconsented = await seed_sealed_service({
			t,
			db,
			acceptedCapabilities: ["plugin.service.connect", "workspace.files.write"],
		});
		const refused = await service_write({
			t,
			token: unconsented.token,
			path: "/meetings/locked.md",
			content: "# Locked\n",
			readOnly: true,
		});
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
		expect(await find_active_node({ t, db, path: "/meetings/locked.md" })).toBeNull();

		// A member's write access allows setting Read-only on a new file.
		const member = await t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-service-write-consent-member" });
			// The write route's credit gate bills the acting member, so the fixture pays.
			await test_mocks_fill_db_with.plan(ctx, { userId, plan: "Pay As You Go" });
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: now,
				displayName: "",
				sortDisplayName: "",
			});
			await access_control_db_ensure_role_assignment(ctx, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId,
				role: "member",
				now,
			});
			return { userId };
		});
		const memberService = await seed_sealed_service({ t, db, actorUserId: member.userId });
		const memberPlain = await service_write({
			t,
			token: memberService.token,
			path: "/meetings/member-plain.md",
			content: "# Plain\n",
		});
		expect(memberPlain.status).toBe(200);
		const memberLocked = await service_write({
			t,
			token: memberService.token,
			path: "/meetings/member-locked.md",
			content: "# Locked\n",
			readOnly: true,
		});
		expect(memberLocked.status).toBe(200);
		expect(await find_active_node({ t, db, path: "/meetings/member-locked.md" })).toMatchObject({ readOnly: true });

		// The access option is a plugin feature: a user key holder locks files through the app.
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "clerk-service-write-consent",
			external_id: db.userId,
		});
		const created = await asUser.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: db.membershipId,
			name: "Files writer",
			scopes: ["files:write"],
		});
		expect(created._nay).toBeUndefined();
		const userKeyLocked = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: auth_headers(created._yay!.credential),
			body: JSON.stringify({ path: "/user-locked.md", content: "# Locked\n", access: { readOnly: true } }),
		});
		expect(userKeyLocked.status).toBe(403);
		expect(await userKeyLocked.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
	});

	// Replacing a stored file changes its sharing and needs Can manage. Personal plugin consent never gives it.
	test.each(["missing consent", "missing manage permission"] as const)(
		"replacement refuses %s before archiving the stored file",
		async (refusal) => {
			const t = test_convex();
			install_r2_object_reads();
			const db = await seed_signed_in_membership({ t, clerkUserId: "service-replacement-preflight" });
			const asUser = t.withIdentity({
				issuer: "https://clerk.test",
				subject: "service-replacement-preflight",
				external_id: db.userId,
			});
			const service = await seed_sealed_service({ t, db });
			expect(
				(await service_write({ t, token: service.token, path: "/meetings/keep.md", content: "# Keep\n" })).status,
			).toBe(200);
			const folder = await find_active_node({ t, db, path: "/meetings" });
			const upload = await asUser.mutation(api.files_nodes.create_upload_node, {
				membershipId: db.membershipId,
				parentId: folder!._id,
				filename: "stored.md",
				contentType: "text/markdown;charset=utf-8",
				size: 3,
			});
			if (upload._nay) throw new Error(upload._nay.message);
			expect(
				(
					await asUser.mutation(api.files_metadata.set_entries, {
						membershipId: db.membershipId,
						fileNodeId: upload._yay.nodeId,
						metadataYaml: "plugin-name: council\nmember-note: keep",
					})
				)._nay,
			).toBeUndefined();

			if (refusal === "missing consent") {
				await t.run((ctx) =>
					ctx.db.patch("plugins_workspace_installations", service.installationId, {
						acceptedCapabilities: ["plugin.service.connect", "workspace.files.write"],
					}),
				);
			}

			const beforeNode = await t.run((ctx) => ctx.db.get("files_nodes", upload._yay.nodeId));
			const response = await service_write({
				t,
				token: service.token,
				path: "/meetings/stored.md",
				content: "# Replace\n",
				readOnly: refusal === "missing consent",
			});
			expect(response.status, await response.clone().text()).toBe(403);
			expect(await find_active_node({ t, db, path: "/meetings/stored.md" })).toEqual(beforeNode);
			expect(
				await asUser.query(api.files_metadata.get_entries, {
					membershipId: db.membershipId,
					fileNodeId: upload._yay.nodeId,
				}),
			).toEqual([
				{ key: "plugin-name", value: "council" },
				{ key: "member-note", value: "keep" },
			]);
			expect(await t.run((ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
		},
	);

	test("forced plugin archive preserves Read-only", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-archive" });
		const service = await seed_sealed_service({ t, db });
		const archive = async (path: string, force = false) =>
			await t.fetch("/api/v1/files/plugin-archive", {
				method: "POST",
				headers: auth_headers(service.token),
				body: JSON.stringify({ requestId: crypto.randomUUID(), path, force }),
			});

		expect(
			(await service_write({ t, token: service.token, path: "/meetings/meeting-1/summary.md", content: "# S\n" }))
				.status,
		).toBe(200);
		const archived = await archive("/meetings/meeting-1/summary.md");
		expect(archived.status).toBe(200);
		expect(await archived.json()).toMatchObject({ archivedNodes: 1, complete: true, refused: [] });
		expect(await find_active_node({ t, db, path: "/meetings/meeting-1/summary.md" })).toBeNull();

		// The archived node keeps its flag and decision.
		expect(
			(
				await service_write({
					t,
					token: service.token,
					path: "/meetings/meeting-1/locked.md",
					content: "# L\n",
					readOnly: true,
				})
			).status,
		).toBe(200);
		const lockedNode = await find_active_node({ t, db, path: "/meetings/meeting-1/locked.md" });
		const lockedArchive = await archive("/meetings/meeting-1/locked.md", true);
		expect(lockedArchive.status).toBe(200);
		expect(await lockedArchive.json()).toMatchObject({ archivedNodes: 1, complete: true, refused: [] });
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", lockedNode!._id))).toMatchObject({
			archiveOperationId: expect.any(String),
		});
		expect((await t.run(async (ctx) => ctx.db.get("files_nodes", lockedNode!._id)))?.readOnly).toBe(true);

		// Archiving an absent path is satisfied by doing nothing.
		const absent = await archive("/meetings/meeting-1/never-existed.md");
		expect(absent.status).toBe(200);
		expect(await absent.json()).toMatchObject({ archivedNodes: 0, complete: true, refused: [] });
	});

	test("the plugin archive door archives a 1,500-chunk file at the longest path within 75% of the limits", async () => {
		const t = test_convex({ transactionLimits: test_LIMITS_AT_75_PERCENT });
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-archive-budget" });
		const service = await seed_sealed_service({ t, db });
		// The 900 KB file has about 1,500 packed search chunks.
		const folder = `/meetings/${["0", "1", "2"].map((digit) => digit.repeat(files_NAME_MAX_LENGTH)).join("/")}/`;
		const path = `${folder}${"a".repeat(files_PATH_MAX_LENGTH - folder.length - 3)}.md`;
		expect((await service_write({ t, token: service.token, path, content: "# S\n" })).status).toBe(200);
		const node = await find_active_node({ t, db, path });
		await test_finish_index_queue(t);
		expect(await test_fill_saved_file_with_max_chunks(t, node!._id)).toBe(1_493);

		const archived = await t.fetch("/api/v1/files/plugin-archive", {
			method: "POST",
			headers: auth_headers(service.token),
			body: JSON.stringify({ requestId: crypto.randomUUID(), path }),
		});
		expect(archived.status, await archived.clone().text()).toBe(200);
		expect(await archived.json()).toMatchObject({ archivedNodes: 1, complete: true, refused: [] });
		expect(await find_active_node({ t, db, path })).toBeNull();
	}, 120_000);

	test("the plugin archive door refuses everything that is not its own live file", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-archive-refusals" });
		const service = await seed_sealed_service({ t, db });
		const archive = async (path: string) =>
			await t.fetch("/api/v1/files/plugin-archive", {
				method: "POST",
				headers: auth_headers(service.token),
				body: JSON.stringify({ requestId: crypto.randomUUID(), path }),
			});

		// A member's file inside the destination carries no service provenance.
		await seed_markdown_file({
			t,
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			path: "/meetings/member.md",
			committedMarkdown: "# Member\n",
		});
		const memberFile = await archive("/meetings/member.md");
		expect(memberFile.status).toBe(403);
		expect(await memberFile.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });

		// A folder can never carry service write provenance, so the service branch refuses it.
		expect(
			(await service_write({ t, token: service.token, path: "/meetings/meeting-1/summary.md", content: "# S\n" }))
				.status,
		).toBe(200);
		const folder = await archive("/meetings/meeting-1");
		expect(folder.status).toBe(403);

		// A member lock on the service's own file wins: the archive refuses instead of releasing it.
		const node = await find_active_node({ t, db, path: "/meetings/meeting-1/summary.md" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "clerk-service-archive-refusals",
			external_id: db.userId,
		});
		const locked = await asUser.mutation(api.files_nodes.read_only_set, {
			readOnly: true,
			membershipId: db.membershipId,
			nodeId: node!._id,
		});
		expect(locked._nay).toBeUndefined();
		const memberLocked = await archive("/meetings/meeting-1/summary.md");
		expect(memberLocked.status).toBe(409);
		expect(await memberLocked.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });

		// The seal bounds this door the same way it bounds the write.
		const outside = await archive("/elsewhere/file.md");
		expect(outside.status).toBe(403);
		expect(await outside.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
	});

	test("forced destination archive and Restore keep the Read-only flag", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-archive-destination" });
		const service = await seed_sealed_service({ t, db });

		expect(
			(
				await service_write({
					t,
					token: service.token,
					path: "/meetings/meeting-1/transcript.md",
					content: "# T\n",
					readOnly: true,
				})
			).status,
		).toBe(200);
		const node = await find_active_node({ t, db, path: "/meetings/meeting-1/transcript.md" });

		// The destination archive is anchored to upload targets: one upload in the destination makes
		// the sealed folder archivable, and the sweep then has to get past the write-created lock too.
		const createdTarget = await t.fetch("/api/v1/files/service-uploads/create-target", {
			method: "POST",
			headers: auth_headers(service.token),
			body: JSON.stringify({
				idempotencyKey: "meeting-1",
				targetKey: "recording",
				path: "/meetings/meeting-1/recording.mp4",
				contentType: "video/mp4",
				size: 1024,
				readOnly: false,
				nonCollaborative: false,
			}),
		});
		expect(createdTarget.status).toBe(200);

		const archived = await t.fetch("/api/v1/files/service-uploads/archive-destination", {
			method: "POST",
			headers: auth_headers(service.token),
			body: JSON.stringify({ requestId: crypto.randomUUID(), force: true }),
		});
		expect(archived.status).toBe(200);

		// Force changes placement without clearing the flag.
		const after = await t.run(async (ctx) => ctx.db.get("files_nodes", node!._id));
		expect(after?.archiveOperationId).toEqual(expect.any(String));
		expect(after?.readOnly).toBe(true);
		expect(await find_active_node({ t, db, path: "/meetings" })).toBeNull();

		// Restore moves the same protected item out of Trash.
		const archivedRoot = await t.run(async (ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", db.organizationId)
						.eq("workspaceId", db.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/meetings"),
				)
				.first(),
		);
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "clerk-service-archive-destination",
			external_id: db.userId,
		});
		const restored = await asUser.mutation(api.files_nodes.unarchive_nodes, {
			membershipId: db.membershipId,
			nodeIds: [archivedRoot!._id],
		});
		expect(restored).toEqual({ _yay: null });
		const restoredFile = await find_active_node({ t, db, path: "/meetings/meeting-1/transcript.md" });
		expect(restoredFile?.readOnly).toBe(true);
	});

	test("another plugin's grant cannot archive through the lock this plugin created", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-foreign-lock" });
		const owner = await seed_sealed_service({ t, db });
		const foreign = await seed_sealed_service({ t, db, pluginName: "minutes" });

		expect(
			(
				await service_write({
					t,
					token: owner.token,
					path: "/meetings/meeting-1/transcript.md",
					content: "# T\n",
					readOnly: true,
				})
			).status,
		).toBe(200);

		// The second plugin seals the same destination, so it needs its own upload target there
		// before the destination is archivable for it at all.
		const createdTarget = await t.fetch("/api/v1/files/service-uploads/create-target", {
			method: "POST",
			headers: auth_headers(foreign.token),
			body: JSON.stringify({
				idempotencyKey: "meeting-1-foreign",
				targetKey: "recording",
				path: "/meetings/meeting-1/foreign.mp4",
				contentType: "video/mp4",
				size: 1024,
				readOnly: false,
				nonCollaborative: false,
			}),
		});
		expect(createdTarget.status).toBe(200);

		// A named lock is passable only by the plugin that owns the name. To another plugin it is
		// an ordinary member lock, and it stops the whole sweep.
		const archived = await t.fetch("/api/v1/files/service-uploads/archive-destination", {
			method: "POST",
			headers: auth_headers(foreign.token),
			body: JSON.stringify({ requestId: crypto.randomUUID() }),
		});
		expect(archived.status).toBe(409);
		expect(await archived.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });
		expect(await find_active_node({ t, db, path: "/meetings/meeting-1/transcript.md" })).not.toBeNull();
		expect(await find_active_node({ t, db, path: "/meetings" })).not.toBeNull();
	});

	test("a member lock on a folder above refuses the destination archive", async () => {
		const t = test_convex();
		install_r2_object_reads();
		const db = await seed_signed_in_membership({ t, clerkUserId: "clerk-service-member-lock-above" });
		const service = await seed_sealed_service({ t, db });

		expect(
			(
				await service_write({
					t,
					token: service.token,
					path: "/meetings/meeting-1/transcript.md",
					content: "# T\n",
					readOnly: true,
				})
			).status,
		).toBe(200);
		const createdTarget = await t.fetch("/api/v1/files/service-uploads/create-target", {
			method: "POST",
			headers: auth_headers(service.token),
			body: JSON.stringify({
				idempotencyKey: "meeting-1",
				targetKey: "recording",
				path: "/meetings/meeting-1/recording.mp4",
				contentType: "video/mp4",
				size: 1024,
				readOnly: false,
				nonCollaborative: false,
			}),
		});
		expect(createdTarget.status).toBe(200);

		const meetingFolder = await find_active_node({ t, db, path: "/meetings/meeting-1" });
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			subject: "clerk-service-member-lock-above",
			external_id: db.userId,
		});
		const locked = await asUser.mutation(api.files_nodes.read_only_set, {
			readOnly: true,
			membershipId: db.membershipId,
			nodeId: meetingFolder!._id,
		});
		expect(locked._nay).toBeUndefined();

		// The plugin may pass its own named lock on the transcript, but a member's lock on the
		// folder holding it carries no plugin name. "Leave this alone" wins over the sweep.
		const archived = await t.fetch("/api/v1/files/service-uploads/archive-destination", {
			method: "POST",
			headers: auth_headers(service.token),
			body: JSON.stringify({ requestId: crypto.randomUUID() }),
		});
		expect(archived.status).toBe(409);
		expect(await archived.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });
		expect(await find_active_node({ t, db, path: "/meetings/meeting-1" })).not.toBeNull();
		expect(await find_active_node({ t, db, path: "/meetings/meeting-1/transcript.md" })).not.toBeNull();
	});
});

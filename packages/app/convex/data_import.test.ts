import { Workpool } from "@convex-dev/workpool";
import { R2 } from "@convex-dev/r2";
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { files_nodes_db_create_node_recursively_at_path } from "./files_nodes_create_db.ts";
import {
	test_convex,
	test_finish_file_index,
	test_folder_chain_path,
	test_mocks,
	test_mocks_fill_db_with,
	test_run_with_flush,
} from "./setup.test.ts";
import { files_MAX_UPLOADS_BYTES, files_ROOT_ID } from "../server/files.ts";
import {
	files_NAME_MAX_LENGTH,
	files_NEW_FOLDER_DEPTH_MAX,
	files_REQUEST_FOLDER_PREFIXES_MAX,
	files_STORED_PATH_MAX_LENGTH,
} from "../shared/files.ts";
import { files_sort_text_key } from "../shared/files-sort.ts";

let enqueueActionSpy: MockInstance;
let generateUploadUrlSpy: ReturnType<typeof vi.fn<(customKey?: string) => Promise<{ key: string; url: string }>>>;

beforeEach(() => {
	enqueueActionSpy = vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("work_data_import_test" as never);
	vi.spyOn(Workpool.prototype, "cancel").mockResolvedValue(undefined as never);
	generateUploadUrlSpy = vi.fn(async (customKey?: string) => ({
		key: customKey ?? "test-upload-key",
		url: "https://r2.test/upload",
	}));
	vi.spyOn(R2.prototype, "generateUploadUrl").mockImplementation(generateUploadUrlSpy);
	vi.spyOn(R2.prototype, "syncMetadata").mockResolvedValue(undefined);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(null, { status: 200 })),
	);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("data_import.create_upload_targets", () => {
	test("a new name over the limit refuses the batch before any write", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));
		const longPath = `/docs/${"n".repeat(files_NAME_MAX_LENGTH)}.pdf`;

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [
				{ path: "/free.pdf", contentType: "application/pdf", size: 10 },
				{ path: longPath, contentType: "application/pdf", size: 10 },
			],
		});
		expect(created).toEqual({
			_nay: { message: "Names can have at most 255 characters.", data: { path: longPath } },
		});
		expect(
			await t.run(async (ctx) => ({
				nodes: await ctx.db.query("files_nodes").collect(),
				assets: await ctx.db.query("files_r2_assets").collect(),
			})),
		).toEqual({ nodes: [], assets: [] });
	});

	test("a folder whose old items still move to Trash refuses the batch before any write", async () => {
		// Hold the archive job's scheduled steps, so its items stay live.
		vi.useFakeTimers();
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const old = await t.mutation(internal.files_nodes.create_folder_node_by_path, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			path: "/busy/old",
		});
		if (old._nay) throw new Error(old._nay.message);
		const busyId = (await t.run((ctx) => ctx.db.get("files_nodes", old._yay.nodeId)))!.parentId as Id<"files_nodes">;
		// The request stamps only `/busy`. Its item `old` stays live under `/busy/` until the job.
		const archived = await asUser.mutation(api.files_nodes.archive_nodes, {
			membershipId: db.membershipId,
			nodeIds: [busyId],
		});
		if (archived._nay) throw new Error(archived._nay.message);

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [
				{ path: "/free.pdf", contentType: "application/pdf", size: 10 },
				{ path: "/busy/new.pdf", contentType: "application/pdf", size: 10 },
			],
		});
		expect(created._nay).toMatchObject({ name: "path_busy", data: { path: "/busy/new.pdf" } });
		expect(await t.run((ctx) => ctx.db.query("files_r2_assets").collect())).toEqual([]);
	});

	test("a path over 4,096 characters refuses the batch before any lookup, like any new path over the limit", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));
		const longPath = `/${"d/".repeat(files_STORED_PATH_MAX_LENGTH / 2)}f.pdf`;

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: longPath, contentType: "application/pdf", size: 10 }],
		});
		expect(created, "a path over the stored path cap").toEqual({
			_nay: { name: "path_too_long", message: "Paths can have at most 1,024 characters.", data: { path: longPath } },
		});
	});

	test("50 files that use every folder slot fit the real read limits, and one folder more refuses before any write", async () => {
		const t = test_convex({ transactionLimits: true });
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));
		const create = (paths: string[]) =>
			t.mutation(internal.data_import.create_upload_targets, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				createdBy: db.userId,
				items: paths.map((path) => ({ path, contentType: "application/pdf", size: 10 })),
			});

		// Each path stays under the new-folder cap, so only the per-call folder cap can refuse this.
		const tooMany = await create([
			`${test_folder_chain_path("p", files_NEW_FOLDER_DEPTH_MAX)}/0.pdf`,
			`${test_folder_chain_path("q", files_REQUEST_FOLDER_PREFIXES_MAX - files_NEW_FOLDER_DEPTH_MAX)}/1.pdf`,
			`${test_folder_chain_path("r", 1)}/2.pdf`,
		]);
		expect(tooMany._nay, "one folder more than a call may name").toMatchObject({ name: "too_many_folders" });
		expect(
			await t.run(async (ctx) => ({
				nodes: await ctx.db.query("files_nodes").collect(),
				assets: await ctx.db.query("files_r2_assets").collect(),
			})),
		).toEqual({ nodes: [], assets: [] });

		const chains = [
			test_folder_chain_path("p", files_NEW_FOLDER_DEPTH_MAX),
			test_folder_chain_path("q", files_NEW_FOLDER_DEPTH_MAX),
		];
		expect(chains.length * files_NEW_FOLDER_DEPTH_MAX).toBe(files_REQUEST_FOLDER_PREFIXES_MAX);
		const fits = await create(Array.from({ length: 50 }, (_, i) => `${chains[i % 2]}/${i}.pdf`));
		expect(fits._yay, "50 files at the folder limits").toHaveLength(50);

		// An existing chain four times deeper than a call may name. Only its deepest folder counts.
		const deepPath = await t.run(async (ctx) => {
			let parentId: Id<"files_nodes"> | typeof files_ROOT_ID = files_ROOT_ID;
			let path = "";
			for (let pathDepth = 1; pathDepth <= files_REQUEST_FOLDER_PREFIXES_MAX * 4; pathDepth++) {
				path = `${path}/e`;
				parentId = await ctx.db.insert("files_nodes", {
					...test_mocks.files.base(),
					organizationId: db.organizationId,
					workspaceId: db.workspaceId,
					createdBy: db.userId,
					updatedBy: db.userId,
					parentId,
					name: "e",
					sortName: files_sort_text_key("e"),
					kind: "folder",
					path,
					treePath: `${path}/`,
					pathDepth,
				});
			}
			return path;
		});
		const deep = await create(Array.from({ length: 50 }, (_, i) => `${deepPath}/${i}.pdf`));
		expect(deep._yay, "50 files in the deepest existing folder").toHaveLength(50);
	});

	test("old names over the limit stay usable: replace a long-named file and import into a long-named folder", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));
		// Names saved before the limit existed.
		const folderName = "f".repeat(files_NAME_MAX_LENGTH + 1);
		const fileName = `${"n".repeat(files_NAME_MAX_LENGTH)}.pdf`;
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

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [
				{ path: `/${fileName}`, contentType: "application/pdf", size: 10 },
				{ path: `/${folderName}/new.pdf`, contentType: "application/pdf", size: 10 },
			],
		});
		expect(created._nay, "import under old long names").toBeUndefined();
		const nodes = await t.run((ctx) => ctx.db.query("files_nodes").collect());
		expect(
			nodes
				.filter((node) => node.archiveOperationId === null)
				.map((node) => node.path)
				.sort(),
		).toEqual([`/${fileName}`, `/${folderName}`, `/${folderName}/new.pdf`].sort());
		expect(nodes.find((node) => node._id === oldFileId)?.archiveOperationId, "the old file is replaced").not.toBeNull();
	});

	test("creates nested nodes and suppressed assets with presigned urls", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [
				{ path: "/meetings/team-sync/video.mp4", contentType: "video/mp4", size: 1234 },
				{ path: "/documents/report.pdf", contentType: "application/pdf", size: 4321 },
			],
		});
		if (created._nay) {
			throw new Error(created._nay.message);
		}

		expect(created._yay).toHaveLength(2);
		expect(created._yay[0]).toMatchObject({
			path: "/meetings/team-sync/video.mp4",
			uploadUrl: "https://r2.test/upload",
			headers: { "Content-Type": "video/mp4", "If-None-Match": "*" },
		});

		const docs = await t.run(async (ctx) => {
			const video = await ctx.db.get("files_nodes", created._yay[0]!.nodeId);
			const videoAsset = await ctx.db.get("files_r2_assets", created._yay[0]!.assetId);
			const meetingsFolder = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", db.organizationId)
						.eq("workspaceId", db.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/meetings/team-sync")
						.eq("archiveOperationId", null),
				)
				.first();
			return { video, videoAsset, meetingsFolder };
		});
		expect(docs.video).toMatchObject({
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			path: "/meetings/team-sync/video.mp4",
			kind: "file",
			contentType: "video/mp4",
			assetId: created._yay[0]!.assetId,
			createdBy: db.userId,
		});
		expect(docs.meetingsFolder).toMatchObject({ kind: "folder" });
		expect(docs.videoAsset).toMatchObject({
			kind: "upload",
			size: 1234,
			createdBy: db.userId,
			processingWorkId: null,
			uploadBillingExempt: true,
		});
		expect(docs.videoAsset?.r2Key).toBeUndefined();
		expect(generateUploadUrlSpy).toHaveBeenCalledWith(
			`organizations/${db.organizationId}/workspaces/${db.workspaceId}/assets/${created._yay[0]!.assetId}`,
			{ createOnly: true, expiresIn: 15 * 60 },
		);
	});

	test("stamps the import source and the original name on every created file", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/meetings/team-sync/video.mp4", contentType: "video/mp4", size: 1234 }],
		});
		if (created._nay) {
			throw new Error(created._nay.message);
		}

		// The create saves the metadata map. A background index run writes the searchable docs.
		await test_finish_file_index(t, created._yay[0]!.nodeId);
		const metadataDocs = await t.run(async (ctx) =>
			ctx.db
				.query("files_metadata_docs")
				.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
					q
						.eq("organizationId", db.organizationId)
						.eq("workspaceId", db.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", created._yay[0]!.nodeId),
				)
				.collect(),
		);
		const stamps = Object.fromEntries(
			metadataDocs.filter((doc) => doc.docKind === "value").map((doc) => [doc.fieldPath, doc.searchValue]),
		);
		expect(stamps).toEqual({ "metadata.source": "import", "metadata.original-name": "video.mp4" });
	});

	test("finalizing an imported Markdown asset records the object without starting processing", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/documents/notes.md", contentType: "text/markdown;charset=utf-8", size: 64 }],
		});
		if (created._nay) {
			throw new Error(created._nay.message);
		}

		const assetId = created._yay[0]!.assetId;
		const asset = await t.run(async (ctx) => ctx.db.get("files_r2_assets", assetId));
		const assetR2Key = `organizations/${db.organizationId}/workspaces/${db.workspaceId}/assets/${assetId}`;
		vi.spyOn(R2.prototype, "getUrl").mockImplementation(
			async (key: string) => `https://r2.test/object?key=${encodeURIComponent(key)}`,
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (new URL(url).searchParams.get("key") === assetR2Key && init?.method !== "PUT") {
					return new Response(null, {
						status: 200,
						headers: { "Content-Length": "64", ETag: '"etag_data_import_1"' },
					});
				}
				return new Response(null, { status: 404 });
			}),
		);

		enqueueActionSpy.mockClear();
		const response = await t.fetch("/api/r2/event", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${process.env.CLOUDFLARE_EVENTS_SECRET}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				cloudflareMessageId: "data_import_event_1",
				attempts: 1,
				event: {
					action: "PutObject",
					bucket: asset!.r2Bucket,
					object: {
						key: assetR2Key,
						size: 64,
						eTag: "etag_data_import_1",
					},
					eventTime: "2026-08-01T00:00:00.000Z",
				},
			}),
		});
		expect(response.status).toBe(204);

		const finalized = await t.run(async (ctx) => ctx.db.get("files_r2_assets", assetId));
		expect(finalized?.r2Key).toBe(assetR2Key);
		expect(finalized?.processingWorkId).toBeNull();
		// With processingWorkId settled up front, the finalizer must not enqueue Markdown
		// conversion or any other processing work.
		expect(enqueueActionSpy).not.toHaveBeenCalled();
	});

	test("archives an existing file at the same path and replaces it", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));

		const first = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/documents/report.pdf", contentType: "application/pdf", size: 100 }],
		});
		if (first._nay) {
			throw new Error(first._nay.message);
		}

		const second = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/documents/report.pdf", contentType: "application/pdf", size: 200 }],
		});
		if (second._nay) {
			throw new Error(second._nay.message);
		}

		expect(second._yay[0]!.nodeId).not.toBe(first._yay[0]!.nodeId);
		const docs = await t.run(async (ctx) => {
			const oldNode = await ctx.db.get("files_nodes", first._yay[0]!.nodeId);
			const activeNode = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", db.organizationId)
						.eq("workspaceId", db.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/documents/report.pdf")
						.eq("archiveOperationId", null),
				)
				.first();
			return { oldNode, activeNode };
		});
		expect(docs.oldNode?.archiveOperationId).toBeDefined();
		expect(docs.activeNode?._id).toBe(second._yay[0]!.nodeId);
	});

	test("refuses a locked replacement occupant and imports again after unlock", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));

		const first = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/documents/report.pdf", contentType: "application/pdf", size: 100 }],
		});
		if (first._nay) {
			throw new Error(first._nay.message);
		}
		const occupantNodeId = first._yay[0]!.nodeId;

		await t.run(async (ctx) => {
			await ctx.db.patch("files_nodes", occupantNodeId, {
				readOnly: true,
				readOnlyDecisionId: crypto.randomUUID(),
			});
		});

		// This operator import has no bypass for read-only locks.
		const refused = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/documents/report.pdf", contentType: "application/pdf", size: 200 }],
		});
		expect(refused._nay).toMatchObject({
			name: "read_only",
			message: "This item is read-only.",
			data: { path: "/documents/report.pdf" },
		});

		const afterRefusal = await t.run(async (ctx) => {
			const occupant = await ctx.db.get("files_nodes", occupantNodeId);
			const assets = await ctx.db
				.query("files_r2_assets")
				.withIndex("by_organization_workspace", (q) =>
					q.eq("organizationId", db.organizationId).eq("workspaceId", db.workspaceId),
				)
				.collect();
			return { occupant, assetCount: assets.length };
		});
		// The refusal created no node or asset, and the old file stays active.
		expect(afterRefusal.occupant?.archiveOperationId).toBeNull();
		expect(afterRefusal.assetCount).toBe(1);

		// Unlocking allows the same import to replace the old file.
		await t.run(async (ctx) => {
			await ctx.db.patch("files_nodes", occupantNodeId, {
				readOnly: false,
				readOnlyDecisionId: null,
			});
		});
		const retried = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/documents/report.pdf", contentType: "application/pdf", size: 200 }],
		});
		if (retried._nay) {
			throw new Error(retried._nay.message);
		}
		expect(retried._yay).toHaveLength(1);
	});

	test("refuses importing under a locked destination folder", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));
		await t.run(async (ctx) => {
			const folder = await files_nodes_db_create_node_recursively_at_path(ctx, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: db.userId,
				parentId: files_ROOT_ID,
				path: "locked-dir",
				kind: "folder",
				now: Date.now(),
			});
			if (folder._nay) {
				throw new Error(folder._nay.message);
			}
			await ctx.db.patch("files_nodes", folder._yay, {
				readOnly: true,
				readOnlyDecisionId: crypto.randomUUID(),
			});
		});

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/locked-dir/nested/report.pdf", contentType: "application/pdf", size: 100 }],
		});

		expect(created._nay).toMatchObject({
			name: "read_only",
			message: "This item is read-only.",
			data: { path: "/locked-dir/nested/report.pdf" },
		});
		const after = await t.run(async (ctx) => {
			const assets = await ctx.db
				.query("files_r2_assets")
				.withIndex("by_organization_workspace", (q) =>
					q.eq("organizationId", db.organizationId).eq("workspaceId", db.workspaceId),
				)
				.collect();
			const nested = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", db.organizationId)
						.eq("workspaceId", db.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/locked-dir/nested")
						.eq("archiveOperationId", null),
				)
				.first();
			return { assetCount: assets.length, nested };
		});
		expect(after.assetCount).toBe(0);
		expect(after.nested).toBeNull();
	});

	test("rejects a folder occupying the target path before any write", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));
		await t.run(async (ctx) => {
			const folder = await files_nodes_db_create_node_recursively_at_path(ctx, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: db.userId,
				parentId: files_ROOT_ID,
				path: "report.pdf",
				kind: "folder",
				now: Date.now(),
			});
			if (folder._nay) {
				throw new Error(folder._nay.message);
			}
		});

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/report.pdf", contentType: "application/pdf", size: 100 }],
		});

		expect(created._nay).toMatchObject({
			message: "The path cannot point to a folder",
			data: { path: "/report.pdf" },
		});
		const assets = await t.run(async (ctx) =>
			ctx.db
				.query("files_r2_assets")
				.withIndex("by_organization_workspace", (q) =>
					q.eq("organizationId", db.organizationId).eq("workspaceId", db.workspaceId),
				)
				.collect(),
		);
		expect(assets).toHaveLength(0);
	});

	test("rejects a file occupying an ancestor of the target path", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));

		const blocker = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/archive.zip", contentType: "application/zip", size: 100 }],
		});
		if (blocker._nay) {
			throw new Error(blocker._nay.message);
		}

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/archive.zip/inner.pdf", contentType: "application/pdf", size: 100 }],
		});

		expect(created._nay).toMatchObject({
			message: "The path cannot point to a folder",
			data: { path: "/archive.zip/inner.pdf" },
		});
	});

	test("accepts a 100 MiB video and rejects a file over the upload cap", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));

		const accepted = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/meetings/big/video.mp4", contentType: "video/mp4", size: 100 * 1024 * 1024 }],
		});
		expect(accepted._yay).toHaveLength(1);

		const rejected = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/meetings/huge/video.mp4", contentType: "video/mp4", size: files_MAX_UPLOADS_BYTES + 1 }],
		});
		expect(rejected._nay).toMatchObject({
			message: "File too large",
			data: { path: "/meetings/huge/video.mp4" },
		});
	});

	test("rejects a createdBy that is not the organization owner", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));
		const otherUserId = await t.run(async (ctx) => ctx.db.insert("users", { clerkUserId: null }));

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: otherUserId,
			items: [{ path: "/documents/report.pdf", contentType: "application/pdf", size: 100 }],
		});

		expect(created._nay).toMatchObject({ message: "Unauthorized" });
	});

	test("rejects a workspace from another organization", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));
		const otherDb = await t.run(async (ctx) =>
			test_mocks_fill_db_with.membership(ctx, { organizationName: "other-org" }),
		);

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: otherDb.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/documents/report.pdf", contentType: "application/pdf", size: 100 }],
		});

		expect(created._nay).toMatchObject({ message: "Not found" });
	});

	test.each([
		["skill.md", "SKILL.md"],
		["readme", "README.md"],
	])("normalizes special name %s in operator imports", async (input, name) => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));
		const result = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: `/.AGENTS/skills/one/${input}`, contentType: "text/markdown", size: 1 }],
		});
		expect(result._nay).toBeUndefined();
		expect(result._yay?.[0]?.path).toBe(`/.agents/skills/one/${name}`);
	});

	test("rejects non-normalized paths and names", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));

		const doubleSlash = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/documents//report.pdf", contentType: "application/pdf", size: 100 }],
		});
		expect(doubleSlash._nay).toMatchObject({ message: "Path must be absolute and normalized" });

		const doubleUnderscore = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/documents/report__final.pdf", contentType: "application/pdf", size: 100 }],
		});
		expect(doubleUnderscore._nay).toMatchObject({ message: "Path ends in an invalid file name" });
	});

	test("rejects duplicate paths in one batch", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [
				{ path: "/documents/report.pdf", contentType: "application/pdf", size: 100 },
				{ path: "/documents/report.pdf", contentType: "application/pdf", size: 200 },
			],
		});

		expect(created._nay).toMatchObject({
			message: "Duplicate path in batch",
			data: { path: "/documents/report.pdf" },
		});
	});

	test("a late lock leaves the imported upload publishable", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [{ path: "/documents/report.pdf", contentType: "application/pdf", size: 100 }],
		});
		if (created._nay) {
			throw new Error(created._nay.message);
		}

		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
		const locked = await asUser.mutation(api.files_nodes.read_only_set, {
			membershipId: db.membershipId,
			nodeId: created._yay[0]!.nodeId,
			readOnly: true,
		});
		expect(locked._nay).toBeUndefined();

		// The lock applies, but nothing else is stored: an accepted upload always finishes.
		// The R2 event publish is covered in r2.test.ts.
		const docs = await t.run(async (ctx) => ({
			node: await ctx.db.get("files_nodes", created._yay[0]!.nodeId),
			asset: await ctx.db.get("files_r2_assets", created._yay[0]!.assetId),
		}));
		expect(docs.node?.readOnly).toBe(true);
		expect(docs.asset?.r2Key).toBeUndefined();
		expect(docs.asset?.unfinalizedExpiresAt).toEqual(expect.any(Number));
	});
});

describe("data_import.verify_run", () => {
	test("counts nodes, unfinalized assets, and plugin runs for the workspace", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));

		const created = await t.mutation(internal.data_import.create_upload_targets, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			createdBy: db.userId,
			items: [
				{ path: "/meetings/team-sync/video.mp4", contentType: "video/mp4", size: 1234 },
				{ path: "/documents/report.pdf", contentType: "application/pdf", size: 4321 },
			],
		});
		if (created._nay) {
			throw new Error(created._nay.message);
		}

		const before = await t.query(internal.data_import.verify_run, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
		});
		// 2 files + folders /meetings, /meetings/team-sync, /documents.
		expect(before).toMatchObject({
			nodes: { activeFiles: 2, activeFolders: 3, archived: 0 },
			assets: { total: 2, unfinalized: 2, unfinalizedActive: 2 },
			pluginEventRuns: 0,
		});

		// Simulate the R2 event finalizer confirming one uploaded object.
		await t.run(async (ctx) => {
			await ctx.db.patch("files_r2_assets", created._yay[0]!.assetId, {
				r2Key: `organizations/${db.organizationId}/workspaces/${db.workspaceId}/assets/${created._yay[0]!.assetId}`,
				updatedAt: Date.now(),
			});
		});

		const after = await t.query(internal.data_import.verify_run, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
		});
		expect(after.assets).toMatchObject({ total: 2, unfinalized: 1, unfinalizedActive: 1 });

		// An unfinalized asset that no active node references is workspace debris, not a
		// missing import: it must drop out of unfinalizedActive but stay in unfinalized.
		await t.run(async (ctx) => {
			await ctx.db.insert("files_r2_assets", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				kind: "yjs_snapshot",
				r2Bucket: "test-bucket",
				size: 10,
				createdBy: db.userId,
				updatedAt: Date.now(),
			});
		});
		const withOrphan = await t.query(internal.data_import.verify_run, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
		});
		expect(withOrphan.assets).toMatchObject({ total: 3, unfinalized: 2, unfinalizedActive: 1 });
	});
});

describe("data_import.verify_metadata", () => {
	test("counts committed metadata docs per path and returns null for missing paths", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));

		const nodeId = await test_run_with_flush(t, async (ctx) => {
			const created = await files_nodes_db_create_node_recursively_at_path(ctx, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: db.userId,
				parentId: files_ROOT_ID,
				path: "/emails/thread/message.md",
				kind: "file",
				now: Date.now(),
			});
			if (created._nay) {
				throw new Error(created._nay.message);
			}

			const node = await ctx.db.get("files_nodes", created._yay);
			for (const fieldPath of ["frontmatter.subject", "frontmatter.provider"]) {
				await ctx.db.insert("files_metadata_docs", {
					organizationId: db.organizationId,
					workspaceId: db.workspaceId,
					fileNodeId: created._yay,
					sourceKind: "committed",
					path: "/emails/thread/message.md",
					treePath: node!.treePath,
					restrictedScopeNodeId: node!.restrictedScopeNodeId,
					fieldPath,
					docKind: "field",
				});
			}
			return created._yay;
		});

		// A pending-source doc must not count as committed frontmatter.
		await t.run(async (ctx) => {
			const node = await ctx.db.get("files_nodes", nodeId);
			const pendingUpdateId = await ctx.db.insert("files_pending_updates", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: db.userId,
				target: { kind: "saved", id: nodeId },
				revision: 1,
				size: 0,
				updatedAt: Date.now(),
				expiresAt: Date.now() + 4 * 60 * 60 * 1000,
			});
			await ctx.db.insert("files_pending_metadata_docs", {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				sourceKind: "pending",
				target: { kind: "saved", id: nodeId },
				userId: db.userId,
				pendingUpdateId,
				proposalRevision: 1,
				path: "/emails/thread/message.md",
				treePath: node!.treePath,
				fieldPath: "frontmatter.subject",
				docKind: "field",
			});
		});

		const results = await t.query(internal.data_import.verify_metadata, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			paths: ["/emails/thread/message.md", "/emails/thread/other.md"],
		});
		expect(results).toEqual([
			{ path: "/emails/thread/message.md", metadataDocs: 2 },
			{ path: "/emails/thread/other.md", metadataDocs: null },
		]);
	});

	// The same table also holds the `metadata.` map a user or an agent wrote next to the file. If
	// those counted, this check would pass for a file whose frontmatter never indexed.
	test("counts frontmatter docs only, not the file metadata written next to the file", async () => {
		const t = test_convex();
		const db = await t.run(async (ctx) => test_mocks_fill_db_with.membership(ctx));

		await test_run_with_flush(t, async (ctx) => {
			const created = await files_nodes_db_create_node_recursively_at_path(ctx, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userId: db.userId,
				parentId: files_ROOT_ID,
				path: "/emails/thread/message.md",
				kind: "file",
				now: Date.now(),
			});
			if (created._nay) {
				throw new Error(created._nay.message);
			}

			const node = await ctx.db.get("files_nodes", created._yay);
			for (const fieldPath of ["frontmatter.subject", "metadata.created-by", "metadata.status"]) {
				await ctx.db.insert("files_metadata_docs", {
					organizationId: db.organizationId,
					workspaceId: db.workspaceId,
					fileNodeId: created._yay,
					sourceKind: "committed",
					path: "/emails/thread/message.md",
					treePath: node!.treePath,
					restrictedScopeNodeId: node!.restrictedScopeNodeId,
					fieldPath,
					docKind: "field",
				});
			}
		});

		const results = await t.query(internal.data_import.verify_metadata, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			paths: ["/emails/thread/message.md"],
		});
		expect(results).toEqual([{ path: "/emails/thread/message.md", metadataDocs: 1 }]);
	});
});

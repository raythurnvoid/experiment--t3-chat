import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { R2 } from "@convex-dev/r2";
import type { FunctionArgs } from "convex/server";
import { replace_file_content } from "./files_nodes_content.ts";
import { advance, stage_candidates, start as start_index } from "./files_index.ts";
import { api, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { fixture } from "./files_pending_overlay.setup.test.ts";
import { mock_nodes_content_storage, objects } from "./files_nodes_content.setup.test.ts";
import { test_retire_storage_head } from "./files_storage_budget.setup.test.ts";
import {
	test_create_saved_text_file,
	test_expect_index_handoff,
	test_finish_file_index,
	test_finish_saved_scope_jobs,
	test_move_nodes,
	test_parked_index_before_release,
	test_max_chunks_markdown,
	test_paged_index_entries,
	test_paged_index_text,
	test_spy_handler,
	test_create_space,
} from "./setup.test.ts";
import { search_saved_metadata_all, seed_billing_snapshot_for_user } from "./files_nodes.setup.test.ts";
import { upsert_file_pending_update_public_for_test } from "./files_pending_updates.setup.test.ts";
import { files_get_utf8_byte_size } from "../shared/files.ts";
import {
	files_index_db_release_ticket,
	files_index_db_request,
	files_index_RECOVER_MS,
} from "../server/files-index.ts";
import { files_move_reservations_db_find_blocker } from "../server/files-move-reservations.ts";
import { files_ROOT_ID } from "../server/files.ts";
import * as pending_overlay from "../server/files-pending-overlay.ts";
import * as markdown_chunks from "../server/files-markdown-chunking-mastra.ts";
import {
	files_metadata_MAX_FRONTMATTER_FIELDS,
	files_metadata_preflight_frontmatter,
} from "../shared/files-metadata.ts";

beforeEach(() => {
	vi.useFakeTimers();
	mock_nodes_content_storage();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function create_file(path = "/save.md", text = "Original text\n", privateSpace = false) {
	const f = await fixture(true);
	if (privateSpace) {
		const space = await test_create_space(f.t, f.db, "locked");
		await space.set(f.v.userId, "read");
	}
	const nodeId = await test_create_saved_text_file(f.t, {
		membershipId: f.db.membershipId,
		path,
		textContent: text,
	});
	expect(
		await f.asU.mutation(api.files_nodes_content.set_file_non_collaborative, {
			membershipId: f.db.membershipId,
			nodeId,
			acknowledgeDropCollaborativeHistory: true,
		}),
		"the native fixture reaches collaboration off before Save",
	).toHaveProperty("_yay");
	return { ...f, nodeId, path };
}

async function read_history(f: Awaited<ReturnType<typeof create_file>>) {
	return await f.t.run(async (ctx) => {
		const snapshots = await ctx.db
			.query("files_snapshots")
			.withIndex("by_organization_workspace_fileNode_archivedAt", (q) =>
				q.eq("organizationId", f.u.organizationId).eq("workspaceId", f.u.workspaceId).eq("fileNodeId", f.nodeId),
			)
			.collect();
		return await Promise.all(
			snapshots.map(async (snapshot) => ({
				snapshot,
				asset: await ctx.db.get("files_r2_assets", snapshot.assetId),
			})),
		);
	});
}

async function expect_saved_text(f: Awaited<ReturnType<typeof create_file>>, text: string) {
	const read = await f.asU.query(api.files_nodes_content.get_non_collaborative_file_content, {
		membershipId: f.db.membershipId,
		nodeId: f.nodeId,
	});
	expect(read._yay?.text, "reopening reads the complete saved source").toBe(text);
	const apiRead = await f.t.action(internal.files_nodes_content.get_file_last_available_text_content_by_path, {
		...f.u,
		subject: { kind: "user", userId: f.u.userId, plugin: null },
		path: f.path,
		includePending: false,
	});
	expect(apiRead?.content, "the file API reads the complete saved source").toBe(text);
	const node = await f.t.run((ctx) => ctx.db.get("files_nodes", f.nodeId));
	const asset = node?.assetId ? await f.t.run((ctx) => ctx.db.get("files_r2_assets", node.assetId!)) : null;
	expect(asset?.r2Key ? objects.get(asset.r2Key) : undefined, "the saved object holds the exact source bytes").toBe(
		text,
	);
}

test("Save stages source during upload and publishes only after both finish", async () => {
	const f = await create_file();
	const text = "Replacement text\n";
	const before = await f.t.run((ctx) => ctx.db.get("files_nodes", f.nodeId));
	const history = await read_history(f);
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const capturedFetch = fetch;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			if (init?.method === "PUT" && init.body === text) {
				entered.resolve();
				await resume.promise;
			}
			return await capturedFetch(input, init);
		}),
	);
	const saving = f.asU.action(api.files_nodes_content.replace_file_content, {
		membershipId: f.db.membershipId,
		nodeId: f.nodeId,
		requestId: "overlap-upload",
		text,
	});
	await entered.promise;
	try {
		let request: Doc<"files_content_save_requests"> | null = null;
		// Yield to the action without running unrelated scheduled jobs or expiry timers.
		for (let step = 0; step < 100; step++) {
			request = await f.t.run((ctx) =>
				ctx.db
					.query("files_content_save_requests")
					.withIndex("by_fileNode", (q) => q.eq("fileNodeId", f.nodeId))
					.unique(),
			);
			if (request?.progress.state === "preparing" && request.progress.nextChunkIndex > 0) break;
		}
		expect(
			request?.progress.state === "preparing" && request.progress.nextChunkIndex > 0,
			"source staging starts before upload finishes",
		).toBe(true);
		if (request?.progress.state !== "preparing") throw new Error("Expected an unpublished Save");
		const headId = request.progress.headId;
		expect(
			(await f.t.run((ctx) => ctx.db.get("files_saved_content_heads", headId)))?.ready,
			"the candidate stays unsealed while upload waits",
		).toBe(false);
		expect(await f.t.run((ctx) => ctx.db.get("files_nodes", f.nodeId))).toEqual(before);
		expect(await read_history(f)).toEqual(history);
		await expect_saved_text(f, "Original text\n");
		resume.resolve();
		expect(await saving).toHaveProperty("_yay");
		await expect_saved_text(f, text);
	} finally {
		resume.resolve();
		await saving;
	}
});

test.each(["upload", "staging"] as const)("Save waits for both branches after %s fails", async (failure) => {
	const f = await create_file();
	const text = "Replacement text\n";
	const before = await f.t.run((ctx) => ctx.db.get("files_nodes", f.nodeId));
	const history = await read_history(f);
	const uploadEntered = Promise.withResolvers<void>();
	const stagingEntered = Promise.withResolvers<void>();
	const uploadResume = Promise.withResolvers<void>();
	const stagingResume = Promise.withResolvers<void>();
	const capturedFetch = fetch;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			if (init?.method === "PUT" && init.body === text) {
				uploadEntered.resolve();
				await uploadResume.promise;
				if (failure === "upload") throw new Error("Upload failed for this test");
			}
			return await capturedFetch(input, init);
		}),
	);
	test_spy_handler(replace_file_content, async (handler, ctx, args) => {
		const runMutation = ctx.runMutation.bind(ctx);
		vi.spyOn(ctx, "runMutation").mockImplementation(async (...mutationArgs) => {
			if (mutationArgs[1] && "firstChunkIndex" in mutationArgs[1]) {
				stagingEntered.resolve();
				await stagingResume.promise;
				if (failure === "staging") throw new Error("Staging failed for this test");
			}
			return await runMutation(mutationArgs[0], mutationArgs[1], mutationArgs[2]);
		});
		return await handler(ctx, args);
	});
	let settled = false;
	const saving = f.asU
		.action(api.files_nodes_content.replace_file_content, {
			membershipId: f.db.membershipId,
			nodeId: f.nodeId,
			requestId: `failed-${failure}`,
			text,
		})
		.then(
			(result) => {
				settled = true;
				return { result };
			},
			(error: unknown) => {
				settled = true;
				return { error };
			},
		);
	try {
		await Promise.race([
			Promise.all([uploadEntered.promise, stagingEntered.promise]),
			saving.then((outcome) => {
				if ("error" in outcome && outcome.error instanceof Error) throw outcome.error;
				throw new Error("Save ended before staging started");
			}),
		]);
		if (failure === "upload") uploadResume.resolve();
		else stagingResume.resolve();
		for (let step = 0; step < 20; step++) await f.t.run((ctx) => ctx.db.get("files_nodes", f.nodeId));
		expect(settled, "a failed Save waits for the other started branch").toBe(false);
		uploadResume.resolve();
		stagingResume.resolve();
		const outcome = await saving;
		if (failure === "upload") expect(outcome).toMatchObject({ error: { message: "Upload failed for this test" } });
		else expect(outcome).toMatchObject({ error: { message: "Staging failed for this test" } });
		const request = await f.t.run((ctx) =>
			ctx.db
				.query("files_content_save_requests")
				.withIndex("by_fileNode", (q) => q.eq("fileNodeId", f.nodeId))
				.unique(),
		);
		expect(request?.progress.state, "a failed branch cannot seal or publish the Save").toBe("preparing");
		if (request?.progress.state !== "preparing") throw new Error("Expected an unpublished Save");
		expect(request.progress.nextChunkIndex, "started staging settles before Save returns").toBe(
			failure === "upload" ? 1 : 0,
		);
		const headId = request.progress.headId;
		expect((await f.t.run((ctx) => ctx.db.get("files_saved_content_heads", headId)))?.ready).toBe(false);
		expect(await f.t.run((ctx) => ctx.db.get("files_nodes", f.nodeId))).toEqual(before);
		expect(await read_history(f)).toEqual(history);
		await expect_saved_text(f, "Original text\n");
	} finally {
		uploadResume.resolve();
		stagingResume.resolve();
		await saving;
	}
});

test("Save publication rechecks a lock added during upload", async () => {
	const f = await create_file();
	const before = await f.t.run((ctx) => ctx.db.get("files_nodes", f.nodeId));
	const history = await read_history(f);
	const uploaded = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const capturedFetch = fetch;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const response = await capturedFetch(input, init);
			if (init?.method === "PUT" && init.body === "Replacement text\n") {
				uploaded.resolve();
				await resume.promise;
			}
			return response;
		}),
	);
	const saving = f.asU.action(api.files_nodes_content.replace_file_content, {
		membershipId: f.db.membershipId,
		nodeId: f.nodeId,
		requestId: "lock-during-upload",
		text: "Replacement text\n",
	});
	await uploaded.promise;
	try {
		expect(
			await f.asU.mutation(api.files_nodes.read_only_set, {
				membershipId: f.db.membershipId,
				nodeId: f.nodeId,
				readOnly: true,
			}),
		).toHaveProperty("_yay");
		resume.resolve();
		expect(await saving, "publication refuses the lock added after Save began").toMatchObject({
			_nay: { name: "read_only", message: "This item is read-only." },
		});
		const request = await f.t.run((ctx) =>
			ctx.db
				.query("files_content_save_requests")
				.withIndex("by_user_workspace_request", (q) =>
					q.eq("userId", f.u.userId).eq("workspaceId", f.u.workspaceId).eq("requestId", "lock-during-upload"),
				)
				.unique(),
		);
		if (request?.progress.state !== "ready") throw new Error("Expected a complete unpublished Save");
		expect(
			await f.t.mutation(internal.files_content_saves.publish, {
				saveId: request._id,
				generation: request.progress.generation,
			}),
			"repeating publication still checks the current lock",
		).toMatchObject({ _nay: { name: "read_only" } });
		const assetId = request.progress.assetId;
		const after = await f.t.run(async (ctx) => ({
			node: await ctx.db.get("files_nodes", f.nodeId),
			asset: await ctx.db.get("files_r2_assets", assetId),
		}));
		expect(after.node?.assetId).toBe(before?.assetId);
		expect(after.asset?.r2Key).toBeUndefined();
		expect(after.asset?.unfinalizedExpiresAt).toBeDefined();
		expect(await read_history(f)).toEqual(history);
		await expect_saved_text(f, "Original text\n");
	} finally {
		resume.resolve();
		await saving;
	}
});

test("retry after a lost reply keeps the newer Save and does not charge or write history twice", async () => {
	const f = await create_file();
	const firstArgs = { membershipId: f.db.membershipId, nodeId: f.nodeId, requestId: "save-a", text: "First Save\n" };
	const first = await f.asU.action(api.files_nodes_content.replace_file_content, firstArgs);
	expect(first._nay).toBeUndefined();
	const second = await f.asU.action(api.files_nodes_content.replace_file_content, {
		...firstArgs,
		requestId: "save-b",
		text: "Second Save\n",
	});
	expect(second._nay).toBeUndefined();
	expect(second._yay?.contentRevision).toBeGreaterThan(first._yay!.contentRevision);
	const before = await f.t.run(async (ctx) => ({
		node: await ctx.db.get("files_nodes", f.nodeId),
		charges: await ctx.db.query("billing_usage_event_outbox").collect(),
	}));
	const history = await read_history(f);
	const objectCount = objects.size;

	// The first reply never reached the editor. Its retry is still the same Save.
	const retry = await f.asU.action(api.files_nodes_content.replace_file_content, firstArgs);
	expect(retry, "a committed retry returns its original receipt").toEqual(first);
	await expect_saved_text(f, "Second Save\n");
	expect(await read_history(f), "a committed retry writes no new version").toEqual(history);
	expect(
		await f.t.run(async (ctx) => ({
			node: await ctx.db.get("files_nodes", f.nodeId),
			charges: await ctx.db.query("billing_usage_event_outbox").collect(),
		})),
		"a committed retry changes neither the current file nor billing",
	).toEqual(before);
	expect(objects.size, "a committed retry uploads no new object").toBe(objectCount);
});

test("a Save request cannot be reused for changed text or a different file", async () => {
	const f = await create_file();
	const otherNodeId = await test_create_saved_text_file(f.t, {
		membershipId: f.db.membershipId,
		path: "/other.md",
		textContent: "Other file\n",
	});
	expect(
		await f.asU.mutation(api.files_nodes_content.set_file_non_collaborative, {
			membershipId: f.db.membershipId,
			nodeId: otherNodeId,
			acknowledgeDropCollaborativeHistory: true,
		}),
	).toHaveProperty("_yay");
	const args = { membershipId: f.db.membershipId, nodeId: f.nodeId, requestId: "fixed-request", text: "Saved text\n" };
	expect(await f.asU.action(api.files_nodes_content.replace_file_content, args)).toHaveProperty("_yay");
	const history = await read_history(f);
	const objectCount = objects.size;
	for (const changed of [
		{ ...args, text: "Different text\n" },
		{ ...args, nodeId: otherNodeId },
	]) {
		const refused = await f.asU.action(api.files_nodes_content.replace_file_content, changed);
		expect(refused._nay, "a changed request is refused before publication").toBeDefined();
	}
	await expect_saved_text(f, "Saved text\n");
	expect(
		await f.asU.query(api.files_nodes_content.get_non_collaborative_file_content, {
			membershipId: f.db.membershipId,
			nodeId: otherNodeId,
		}),
	).toMatchObject({ _yay: { text: "Other file\n" } });
	expect(await read_history(f)).toEqual(history);
	expect(objects.size).toBe(objectCount);
});

test("overlapping retries publish one Save and cannot replace a later Save", async () => {
	const f = await create_file();
	const args = {
		membershipId: f.db.membershipId,
		nodeId: f.nodeId,
		requestId: "same-save",
		text: "First saved text\n",
	};
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const capturedFetch = fetch;
	let firstUpload = true;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			if (firstUpload && init?.method === "PUT" && init.body === args.text) {
				firstUpload = false;
				entered.resolve();
				await resume.promise;
			}
			return await capturedFetch(input, init);
		}),
	);
	const first = f.asU.action(api.files_nodes_content.replace_file_content, args);
	await entered.promise;
	try {
		const retry = await f.asU.action(api.files_nodes_content.replace_file_content, args);
		expect(retry._nay).toBeUndefined();
		expect(
			await f.asU.action(api.files_nodes_content.replace_file_content, {
				...args,
				requestId: "later-save",
				text: "Later saved text\n",
			}),
		).toHaveProperty("_yay");
		const history = await read_history(f);
		const charges = await f.t.run((ctx) => ctx.db.query("billing_usage_event_outbox").collect());
		resume.resolve();
		expect(await first, "the first upload returns the same receipt as its faster retry").toEqual(retry);
		await expect_saved_text(f, "Later saved text\n");
		expect(await read_history(f), "the delayed upload adds no second version").toEqual(history);
		expect(
			await f.t.run((ctx) => ctx.db.query("billing_usage_event_outbox").collect()),
			"the delayed upload adds no second charge",
		).toEqual(charges);
	} finally {
		resume.resolve();
		await first;
	}
});

test("two members using the same request string keep separate receipts", async () => {
	const f = await create_file();
	await f.t.run((ctx) => seed_billing_snapshot_for_user(ctx, f.v.userId));
	const firstArgs = {
		membershipId: f.db.membershipId,
		nodeId: f.nodeId,
		requestId: "same-string",
		text: "Owner text\n",
	};
	const first = await f.asU.action(api.files_nodes_content.replace_file_content, firstArgs);
	expect(first._nay).toBeUndefined();
	const second = await f.asV.action(api.files_nodes_content.replace_file_content, {
		...firstArgs,
		membershipId: f.vMember.membershipId,
		text: "Member text\n",
	});
	expect(second._nay).toBeUndefined();
	expect(second._yay?.contentRevision).toBeGreaterThan(first._yay!.contentRevision);
	expect(await f.asU.action(api.files_nodes_content.replace_file_content, firstArgs)).toEqual(first);
	await expect_saved_text(f, "Member text\n");
	const receipts = await f.t.run((ctx) =>
		ctx.db
			.query("files_content_save_requests")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", f.nodeId))
			.collect(),
	);
	expect(receipts.map((receipt) => receipt.userId).sort()).toEqual([f.u.userId, f.v.userId].sort());
});

test("Save is readable and silent while its search update waits", async () => {
	const oldText = "---\ntopic: before\n---\nOriginal text\n";
	const newText = "---\ntopic: after\n---\nSaved text\n";
	const f = await create_file("/search.md", oldText);
	await test_finish_file_index(f.t, f.nodeId);
	const before = await f.t.run(async (ctx) => ({
		node: await ctx.db.get("files_nodes", f.nodeId),
		activities: await ctx.db.query("activities").collect(),
	}));
	const metadataArgs = { ...f.u, subject: { kind: "user" as const, userId: f.u.userId, plugin: null }, path: f.path };
	const oldMetadata = await f.t.query(internal.files_metadata.get_index_values_by_path, metadataArgs);
	const saved = await f.asU.action(api.files_nodes_content.replace_file_content, {
		membershipId: f.db.membershipId,
		nodeId: f.nodeId,
		requestId: "paused-search",
		text: newText,
	});
	expect(saved._nay).toBeUndefined();
	await expect_saved_text(f, newText);
	const download = await f.asU.action(api.r2.create_signed_download_url, {
		membershipId: f.db.membershipId,
		fileNodeId: f.nodeId,
	});
	if (download._nay) throw new Error(download._nay.message);
	expect(await (await fetch(download._yay.url)).text(), "download is current before indexing runs").toBe(newText);
	const waiting = await f.t.run((ctx) =>
		ctx.db
			.query("files_index_states")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", f.nodeId))
			.first(),
	);
	expect(waiting?.requestedRevision, "Save leaves a durable request for background indexing").toBeGreaterThan(
		waiting!.publishedRevision,
	);
	expect(waiting?.publishedHeadId).toBe(before.node?.contentHeadId);
	expect(
		await f.t.query(internal.files_metadata.get_index_values_by_path, metadataArgs),
		"search keeps its last published result",
	).toEqual(oldMetadata);
	expect(await f.t.run((ctx) => ctx.db.query("activities").collect()), "indexing creates no Activity item").toEqual(
		before.activities,
	);
	await test_finish_file_index(f.t, f.nodeId);
	expect(await f.t.query(internal.files_metadata.get_index_values_by_path, metadataArgs)).toMatchObject({
		fields: ["frontmatter.topic"],
		values: [{ fieldPath: "frontmatter.topic", valueKind: "string", stringValue: "after" }],
	});
	expect(await f.t.run((ctx) => ctx.db.query("activities").collect())).toEqual(before.activities);
});

test("Save keeps and indexes every field beyond the old synchronous frontmatter cap", async () => {
	const f = await create_file();
	const fieldCount = files_metadata_MAX_FRONTMATTER_FIELDS + 5;
	const text = `---\n${Array.from({ length: fieldCount }, (_, index) => `field${index}: value${index}`).join("\n")}\n---\nBody\n`;
	expect(
		await f.asU.action(api.files_nodes_content.replace_file_content, {
			membershipId: f.db.membershipId,
			nodeId: f.nodeId,
			requestId: "all-frontmatter-fields",
			text,
		}),
	).toHaveProperty("_yay");
	await expect_saved_text(f, text);
	await test_finish_file_index(f.t, f.nodeId);
	const index = await f.t.query(internal.files_metadata.get_index_values_by_path, {
		...f.u,
		subject: { kind: "user", userId: f.u.userId, plugin: null },
		path: f.path,
	});
	expect(index?.fields, "all fields survive background indexing").toHaveLength(fieldCount);
	expect(index?.values, "all field values survive background indexing").toEqual(
		expect.arrayContaining(
			Array.from({ length: fieldCount }, (_, index) => ({
				fieldPath: `frontmatter.field${index}`,
				valueKind: "string",
				stringValue: `value${index}`,
			})),
		),
	);
	expect(index?.values).toHaveLength(fieldCount);
});

test("a receipt still prevents replay after its old history version is cleaned up", async () => {
	vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
	vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);
	const f = await create_file();
	const firstArgs = {
		membershipId: f.db.membershipId,
		nodeId: f.nodeId,
		requestId: "old-save",
		text: "First version\n",
	};
	const first = await f.asU.action(api.files_nodes_content.replace_file_content, firstArgs);
	expect(first._nay).toBeUndefined();
	await test_finish_file_index(f.t, f.nodeId);
	const firstHistory = (await read_history(f)).find(
		({ asset }) => asset?.r2Key && objects.get(asset.r2Key) === firstArgs.text,
	);
	if (!firstHistory) throw new Error("The first Save did not write history");
	const firstHeadId = await f.t.run(async (ctx) => (await ctx.db.get("files_nodes", f.nodeId))!.contentHeadId!);
	expect(
		await f.asU.action(api.files_nodes_content.replace_file_content, {
			...firstArgs,
			requestId: "new-save",
			text: "Newer version\n",
		}),
	).toHaveProperty("_yay");
	await test_finish_file_index(f.t, f.nodeId);
	await f.t.mutation(internal.files_content_saves.retire, { headId: firstHeadId });
	await f.t.mutation(internal.files_nodes.cleanup_old_snapshots, { now: Date.now() + 2 * 24 * 60 * 60 * 1000 });
	expect(
		await f.t.run((ctx) => ctx.db.get("files_snapshots", firstHistory.snapshot._id)),
		"history cleanup removed the old version before retry",
	).toBeNull();
	const history = await read_history(f);
	expect(
		await f.asU.action(api.files_nodes_content.replace_file_content, firstArgs),
		"history expiry keeps the original receipt",
	).toEqual(first);
	await expect_saved_text(f, "Newer version\n");
	expect(await read_history(f)).toEqual(history);
});

test("Save and index cleanup keep another member's complete draft", async () => {
	const f = await create_file();
	expect(
		await upsert_file_pending_update_public_for_test(f.asV, {
			membershipId: f.vMember.membershipId,
			nodeId: f.nodeId,
			stagedMarkdown: "Original text\n",
			unstagedMarkdown: "Another member's draft\n",
		}),
	).toHaveProperty("_yay");
	const readDraft = () =>
		f.t.run(async (ctx) => ({
			proposal: await ctx.db
				.query("files_pending_updates")
				.withIndex("by_user_target", (q) =>
					q.eq("userId", f.v.userId).eq("target.kind", "saved").eq("target.id", f.nodeId),
				)
				.first(),
			states: await ctx.db.query("files_pending_update_yjs_states").collect(),
			pages: await ctx.db.query("files_pending_update_yjs_state_pages").collect(),
		}));
	const before = await readDraft();
	expect(before.proposal).not.toBeNull();
	expect(before.pages.length).toBeGreaterThan(0);
	expect(
		await f.asU.action(api.files_nodes_content.replace_file_content, {
			membershipId: f.db.membershipId,
			nodeId: f.nodeId,
			requestId: "save-beside-draft",
			text: "New saved text\n",
		}),
	).toHaveProperty("_yay");
	await test_finish_file_index(f.t, f.nodeId);
	expect(await readDraft(), "source and index cleanup keep other members' draft bytes and owners").toEqual(before);
	await expect_saved_text(f, "New saved text\n");
});

async function index_run(f: Awaited<ReturnType<typeof create_file>>) {
	const run = await f.t.run(async (ctx) => {
		const state = await ctx.db
			.query("files_index_states")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", f.nodeId))
			.unique();
		return state?.activeRunId ? await ctx.db.get("files_index_runs", state.activeRunId) : null;
	});
	if (!run) throw new Error("Expected an active index run");
	return run;
}

async function index_until(f: Awaited<ReturnType<typeof create_file>>, phase: Doc<"files_index_runs">["phase"]) {
	await f.t.mutation(internal.files_index.start, { nodeId: f.nodeId });
	for (let step = 0; step < 100; step++) {
		const run = await index_run(f);
		if (run.phase === phase) return run;
		const args = { runId: run._id, step: run.step, generation: run.generation };
		if (run.phase === "prepare_candidates") await f.t.action(internal.files_index.prepare_candidates, args);
		else await f.t.mutation(internal.files_index.advance, args);
	}
	throw new Error(`The index did not reach ${phase}`);
}

test("an old source stays pinned until the new index finishes cleanup", async () => {
	const f = await create_file();
	const args = { membershipId: f.db.membershipId, nodeId: f.nodeId };
	expect(
		await f.asU.action(api.files_nodes_content.replace_file_content, {
			...args,
			requestId: "pin-first",
			text: "First source\n",
		}),
	).toHaveProperty("_yay");
	await test_finish_file_index(f.t, f.nodeId);
	const headId = await f.t.run(async (ctx) => (await ctx.db.get("files_nodes", f.nodeId))!.contentHeadId!);
	expect(
		await f.asU.action(api.files_nodes_content.replace_file_content, {
			...args,
			requestId: "pin-second",
			text: `Second source\n${test_paged_index_text()}`,
		}),
	).toHaveProperty("_yay");
	const publishing = await index_until(f, "publish");
	await f.t.mutation(internal.files_content_saves.retire, { headId });
	expect(
		await f.t.run((ctx) => ctx.db.get("files_saved_content_heads", headId)),
		"the published old source is still pinned before the flip",
	).toMatchObject({ retired: false });
	await f.t.mutation(internal.files_index.advance, {
		runId: publishing._id,
		step: publishing.step,
		generation: publishing.generation,
	});
	await f.t.mutation(internal.files_content_saves.retire, { headId });
	expect(
		await f.t.run((ctx) => ctx.db.get("files_saved_content_heads", headId)),
		"the cleanup run keeps its old source pinned after the flip",
	).toMatchObject({ retired: false });
	await test_finish_file_index(f.t, f.nodeId);
	await f.t.mutation(internal.files_content_saves.retire, { headId });
	expect(
		await f.t.run((ctx) => ctx.db.get("files_saved_content_heads", headId)),
		"the old source can retire only after cleanup releases it",
	).toMatchObject({ retired: true });
	await expect_saved_text(f, `Second source\n${test_paged_index_text()}`);
});

test("a busy file publishes its captured source before catching up to the latest Save", async () => {
	const f = await create_file();
	const args = { membershipId: f.db.membershipId, nodeId: f.nodeId };
	expect(
		await f.asU.action(api.files_nodes_content.replace_file_content, {
			...args,
			requestId: "captured-a",
			text: `---\ntopic: first\n---\nFirst saved text\n${test_paged_index_text()}`,
		}),
	).toHaveProperty("_yay");
	const firstRun = await index_until(f, "prepare_candidates");
	expect(
		await f.asU.action(api.files_nodes_content.replace_file_content, {
			...args,
			requestId: "captured-b",
			text: "---\ntopic: second\n---\nSecond saved text\n",
		}),
	).toHaveProperty("_yay");
	const publishing = await index_until(f, "publish");
	expect(publishing._id, "a newer Save does not restart the active build").toBe(firstRun._id);
	expect(publishing.contentHeadId).toBe(firstRun.contentHeadId);
	await f.t.mutation(internal.files_index.advance, {
		runId: publishing._id,
		step: publishing.step,
		generation: publishing.generation,
	});
	const published = await f.t.run((ctx) =>
		ctx.db
			.query("files_index_states")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", f.nodeId))
			.unique(),
	);
	expect(published?.publishedRevision, "the captured revision makes progress under continuous Saves").toBe(
		firstRun.indexRevision,
	);
	expect(published?.requestedRevision).toBeGreaterThan(firstRun.indexRevision);
	const metadataArgs = { ...f.u, subject: { kind: "user" as const, userId: f.u.userId, plugin: null }, path: f.path };
	expect(await f.t.query(internal.files_metadata.get_index_values_by_path, metadataArgs)).toMatchObject({
		values: [{ fieldPath: "frontmatter.topic", stringValue: "first" }],
	});
	await expect_saved_text(f, "---\ntopic: second\n---\nSecond saved text\n");
	await test_finish_file_index(f.t, f.nodeId);
	expect(await f.t.query(internal.files_metadata.get_index_values_by_path, metadataArgs)).toMatchObject({
		values: [{ fieldPath: "frontmatter.topic", stringValue: "second" }],
	});
});

test("old index callbacks cannot write after a step or recovery generation changes", async () => {
	const f = await create_file();
	// A small file prepares inside `start`. Use a bigger file, which prepares in the action.
	const text = `---\ntopic: current\n---\n${test_paged_index_text()}`;
	expect(
		await f.asU.action(api.files_nodes_content.replace_file_content, {
			membershipId: f.db.membershipId,
			nodeId: f.nodeId,
			requestId: "fenced-index",
			text,
		}),
	).toHaveProperty("_yay");
	await f.t.mutation(internal.files_index.start, { nodeId: f.nodeId });
	const firstRun = await index_run(f);
	const oldStep = { runId: firstRun._id, step: firstRun.step, generation: firstRun.generation };
	const chunks = await markdown_chunks.files_chunk_markdown(text);
	if (chunks._nay) throw new Error("Expected a searchable Markdown file");
	const { textChunk: _raw, ...first } = chunks._yay[0]!;
	const firstPage = {
		...oldStep,
		position: 0,
		done: false,
		values: [{ kind: "text" as const, value: { ...first, hasChunkBelow: chunks._yay.length > 1 } }],
	};
	await f.t.mutation(internal.files_index.stage_candidates, firstPage);
	const read = () =>
		f.t.run(async (ctx) => ({
			run: await ctx.db.get("files_index_runs", firstRun._id),
			candidates: await ctx.db
				.query("files_index_candidates")
				.withIndex("by_run", (q) => q.eq("runId", firstRun._id))
				.collect(),
		}));
	const afterStep = await read();
	expect(afterStep.candidates).toHaveLength(1);
	await f.t.mutation(internal.files_index.stage_candidates, firstPage);
	expect(await read(), "a duplicate step does not repeat candidate writes").toEqual(afterStep);
	const beforeRecovery = await index_until(f, "prepare_candidates");
	if (!beforeRecovery.scheduledId) throw new Error("Expected a scheduled index action");
	await f.t.run((ctx) => ctx.scheduler.cancel(beforeRecovery.scheduledId!));
	await f.t.mutation(internal.files_index.recover_page, {
		phase: "prepare_candidates",
		cutoff: beforeRecovery.nextAttemptAt + 1,
		cursor: null,
	});
	const recovered = await read();
	expect(recovered.run?.generation).toBe(beforeRecovery.generation + 1);
	await f.t.action(internal.files_index.prepare_candidates, {
		runId: beforeRecovery._id,
		step: beforeRecovery.step,
		generation: beforeRecovery.generation,
	});
	expect(await read(), "an old index action cannot write after recovery").toEqual(recovered);
	await test_finish_file_index(f.t, f.nodeId);
	const published = await f.t.run((ctx) => ctx.db.query("files_plain_text_chunks").collect());
	expect(published.map((row) => row.plainTextChunk)).toEqual(chunks._yay.map((chunk) => chunk.plainTextChunk));
});

test("ready index jobs share the workspace in their ready order", async () => {
	const f = await create_file();
	const secondNodeId = await test_create_saved_text_file(f.t, {
		membershipId: f.db.membershipId,
		path: "/second.md",
		textContent: "Second original\n",
	});
	expect(
		await f.asU.mutation(api.files_nodes_content.set_file_non_collaborative, {
			membershipId: f.db.membershipId,
			nodeId: secondNodeId,
			acknowledgeDropCollaborativeHistory: true,
		}),
	).toHaveProperty("_yay");
	const second = { ...f, nodeId: secondNodeId, path: "/second.md" };
	for (const file of [f, second])
		expect(
			await file.asU.action(api.files_nodes_content.replace_file_content, {
				membershipId: file.db.membershipId,
				nodeId: file.nodeId,
				requestId: `fair:${file.nodeId}`,
				text: `Saved text\n${test_paged_index_text()}`,
			}),
		).toHaveProperty("_yay");
	const firstReady = await index_until(f, "ready");
	const secondReady = await index_until(second, "ready");
	await f.t.mutation(internal.files_index.advance, {
		runId: secondReady._id,
		step: secondReady.step,
		generation: secondReady.generation,
	});
	expect((await index_run(second)).phase, "a later ready file cannot jump the queue").toBe("ready");
	await f.t.mutation(internal.files_index.advance, {
		runId: firstReady._id,
		step: firstReady.step,
		generation: firstReady.generation,
	});
	expect((await index_run(f)).phase).toBe("tag_text");
	await test_finish_file_index(f.t, f.nodeId);
	const next = await index_until(second, "tag_text");
	expect(next._id, "the next ready file progresses after the first releases its slot").toBe(secondReady._id);
	await test_finish_file_index(f.t, second.nodeId);
});

describe("publish_at_once", () => {
	/**
	 * Save `text`, run the index until it waits for its turn, then run that one step.
	 */
	async function save_and_take_turn(f: Awaited<ReturnType<typeof create_file>>, requestId: string, text: string) {
		expect(
			await f.asU.action(api.files_nodes_content.replace_file_content, {
				membershipId: f.db.membershipId,
				nodeId: f.nodeId,
				requestId,
				text,
			}),
		).toHaveProperty("_yay");
		const ready = await index_until(f, "ready");
		const jobs = () => f.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
		const before = new Set((await jobs()).map((job) => job._id));
		// Search cursors compare this number, so a cursor from before the publish is refused after it.
		const searchGeneration = () =>
			f.t.run(async (ctx) => (await ctx.db.query("files_move_search_generations").unique())?.searchGeneration ?? 0);
		const generationBefore = await searchGeneration();
		await f.t.mutation(internal.files_index.advance, {
			runId: ready._id,
			step: ready.step,
			generation: ready.generation,
		});
		const after = await f.t.run(async (ctx) => ({
			state: await ctx.db
				.query("files_index_states")
				.withIndex("by_fileNode", (q) => q.eq("fileNodeId", f.nodeId))
				.unique(),
			run: await ctx.db.get("files_index_runs", ready._id),
		}));
		// The ticket release always schedules a `wake`. Count only the index steps.
		const newSteps = (await jobs()).filter((job) => !before.has(job._id) && job.name === "files_index:advance").length;
		const generationGrew = (await searchGeneration()) > generationBefore;
		return { ready, newSteps, generationGrew, ...after };
	}

	test("a small Save publishes in one step at its turn", async () => {
		const f = await create_file();
		const { ready, newSteps, generationGrew, state, run } = await save_and_take_turn(
			f,
			"one-step",
			"---\ntopic: fast\n---\nFast text\n",
		);
		const left = await f.t.run(async (ctx) => {
			const slot = await ctx.db.query("files_move_workspace_slots").first();
			return {
				tickets: await ctx.db.query("files_index_tickets").collect(),
				slotRunId: slot && "indexRunId" in slot ? slot.indexRunId : null,
				tagged: [
					...(await ctx.db.query("files_metadata_docs").collect()),
					...(await ctx.db.query("files_plain_text_chunks").collect()),
				].filter((doc) => doc.moveView !== undefined),
			};
		});
		expect(
			{ run, publishedRevision: state?.publishedRevision, newSteps, generationGrew, ...left },
			"one step publishes, bumps the search generation, gives up the ticket and schedules no more index steps",
		).toEqual({
			run: null,
			publishedRevision: ready.indexRevision,
			newSteps: 0,
			generationGrew: true,
			tickets: [],
			slotRunId: null,
			tagged: [],
		});

		// Readers see the new values right after that step.
		const metadataArgs = { ...f.u, subject: { kind: "user" as const, userId: f.u.userId, plugin: null }, path: f.path };
		expect(await f.t.query(internal.files_metadata.get_index_values_by_path, metadataArgs)).toMatchObject({
			values: [{ fieldPath: "frontmatter.topic", stringValue: "fast" }],
		});
		const chunks = await f.t.run((ctx) => ctx.db.query("files_plain_text_chunks").collect());
		expect(chunks.filter((chunk) => chunk.fileNodeId === f.nodeId).map((chunk) => chunk.plainTextChunk)).toEqual([
			expect.stringContaining("Fast text"),
		]);
	});

	// `ONE_STEP_OLD_DOCS` in `files_index.ts` is 4. One page of new docs holds 64 docs.
	test.each([
		{ name: "4 old text docs", old: "word ".repeat(900), oldDocs: [4, 0], next: "Small text\n", oneStep: true },
		{ name: "5 old text docs", old: "word ".repeat(1100), oldDocs: [5, 0], next: "Small text\n", oneStep: false },
		{
			name: "6 old metadata docs",
			old: "---\na: 1\nb: 2\nc: 3\n---\nText\n",
			oldDocs: [1, 6],
			next: "Small text\n",
			oneStep: false,
		},
		{ name: "67 new text docs", old: null, oldDocs: null, next: test_paged_index_text(), oneStep: false },
	])("a Save with $name takes the one step only inside the bound", async (item) => {
		const f = await create_file();
		if (item.old !== null) {
			await save_and_take_turn(f, "old", item.old);
			await test_finish_file_index(f.t, f.nodeId);
			const docs = await f.t.run(async (ctx) => [
				(await ctx.db.query("files_plain_text_chunks").collect()).filter((doc) => doc.fileNodeId === f.nodeId).length,
				(await ctx.db.query("files_metadata_docs").collect()).filter(
					(doc) => doc.fileNodeId === f.nodeId && doc.fieldPath.startsWith("frontmatter"),
				).length,
			]);
			expect(docs, "old text and frontmatter docs").toEqual(item.oldDocs);
		}
		const { run } = await save_and_take_turn(f, "next", item.next);
		expect(run?.phase ?? "published", "a file over the bound starts the paged steps").toBe(
			item.oneStep ? "published" : "tag_text",
		);
		await test_finish_file_index(f.t, f.nodeId);
		await expect_saved_text(f, item.next);
	});

	test("a small file moved to the Trash before its turn publishes nothing", async () => {
		const f = await create_file();
		expect(
			await f.asU.action(api.files_nodes_content.replace_file_content, {
				membershipId: f.db.membershipId,
				nodeId: f.nodeId,
				requestId: "trashed",
				text: "---\ntopic: trashed\n---\nTrashed text\n",
			}),
		).toHaveProperty("_yay");
		const ready = await index_until(f, "ready");
		// The Trash keeps the file but changes its place, so the captured run is out of date.
		expect(
			await f.asU.mutation(api.files_nodes.archive_nodes, { membershipId: f.db.membershipId, nodeIds: [f.nodeId] }),
		).toHaveProperty("_yay");
		await f.t.mutation(internal.files_index.advance, {
			runId: ready._id,
			step: ready.step,
			generation: ready.generation,
		});
		const after = await f.t.run(async (ctx) => ({
			run: await ctx.db.get("files_index_runs", ready._id),
			state: await ctx.db
				.query("files_index_states")
				.withIndex("by_fileNode", (q) => q.eq("fileNodeId", f.nodeId))
				.unique(),
		}));
		expect(
			{ aborting: after.run?.aborting, publishedRevision: after.state?.publishedRevision },
			"the run stops without publishing",
		).toEqual({ aborting: true, publishedRevision: ready.indexRevision - 1 });
	});

	test("a Save while a small run waits publishes the captured revision first", async () => {
		const f = await create_file();
		expect(
			await f.asU.action(api.files_nodes_content.replace_file_content, {
				membershipId: f.db.membershipId,
				nodeId: f.nodeId,
				requestId: "captured-first",
				text: "---\ntopic: first\n---\nFirst text\n",
			}),
		).toHaveProperty("_yay");
		const ready = await index_until(f, "ready");
		expect(
			await f.asU.action(api.files_nodes_content.replace_file_content, {
				membershipId: f.db.membershipId,
				nodeId: f.nodeId,
				requestId: "captured-second",
				text: "---\ntopic: second\n---\nSecond text\n",
			}),
		).toHaveProperty("_yay");
		await f.t.mutation(internal.files_index.advance, {
			runId: ready._id,
			step: ready.step,
			generation: ready.generation,
		});
		const state = await f.t.run((ctx) =>
			ctx.db
				.query("files_index_states")
				.withIndex("by_fileNode", (q) => q.eq("fileNodeId", f.nodeId))
				.unique(),
		);
		expect(
			[state?.publishedRevision, state?.activeRunId, state?.needsRun],
			"the captured revision is published in one step, and a new run waits for the newer Save",
		).toEqual([ready.indexRevision, null, true]);
		expect(state!.requestedRevision).toBeGreaterThan(ready.indexRevision);
		const metadataArgs = { ...f.u, subject: { kind: "user" as const, userId: f.u.userId, plugin: null }, path: f.path };
		expect(await f.t.query(internal.files_metadata.get_index_values_by_path, metadataArgs)).toMatchObject({
			values: [{ fieldPath: "frontmatter.topic", stringValue: "first" }],
		});

		await test_finish_file_index(f.t, f.nodeId);
		expect(await f.t.query(internal.files_metadata.get_index_values_by_path, metadataArgs)).toMatchObject({
			values: [{ fieldPath: "frontmatter.topic", stringValue: "second" }],
		});
	});
});

/**
 * A first file that takes the paged index steps, so a test can stop it while it holds the slot.
 */
async function paged_first_file(f: Awaited<ReturnType<typeof fixture>>) {
	const nodeId = await test_create_saved_text_file(f.t, {
		membershipId: f.db.membershipId,
		path: "/first.md",
		textContent: test_paged_index_text(),
	});
	return { _id: nodeId, path: "/first.md" };
}

async function parked_index_queue() {
	const f = await fixture(true);
	const first = await paged_first_file(f);
	await f.t.run((ctx) => files_index_db_request(ctx, { nodeId: first._id }));
	const publisher = await index_until({ ...f, nodeId: first._id, path: first.path }, "tag_text");
	await f.t.run((ctx) => ctx.scheduler.cancel(publisher.scheduledId!));

	// Let each file try to publish while the first file holds the slot.
	const waiting = [];
	for (const name of ["second.md", "third.md"]) {
		const node = await f.saved(null, name);
		await f.t.run((ctx) => files_index_db_request(ctx, { nodeId: node._id }));
		await f.t.finishAllScheduledFunctions(vi.runAllTimers);
		const run = await index_run({ ...f, nodeId: node._id, path: node.path });
		expect(run).toMatchObject({ phase: "ready", scheduledId: null });
		waiting.push(run);
	}
	await test_finish_file_index(f.t, first._id);
	return { ...f, waiting };
}

async function busy_index_slot() {
	const f = await fixture(true);
	const first = await paged_first_file(f);
	// A small file prepares inside `start`. Use a bigger file, which prepares in the action. Save it
	// before the first file takes the slot: its Save waits in the same queue.
	const node = {
		_id: await test_create_saved_text_file(f.t, {
			membershipId: f.db.membershipId,
			path: "/second.md",
			textContent: test_paged_index_text(),
		}),
		path: "/second.md",
	};
	await f.t.run((ctx) => files_index_db_request(ctx, { nodeId: first._id }));
	const publisher = await index_until({ ...f, nodeId: first._id, path: first.path }, "tag_text");
	await f.t.run((ctx) => ctx.scheduler.cancel(publisher.scheduledId!));
	return { ...f, first, publisher, node, waiting: { ...f, nodeId: node._id, path: node.path } };
}

test.each([-3_000, 0, 10_000])("a file parks behind a busy slot with an order offset of %i ms", async (gap) => {
	const f = await busy_index_slot();
	vi.setSystemTime(Date.now() + gap);
	const jobs = () => f.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
	const before = new Set((await jobs()).map((job) => job._id));
	await f.t.run((ctx) => files_index_db_request(ctx, { nodeId: f.node._id }));
	// Running all timers here would jump to expiry jobs before the file takes its ticket.
	const ready = await index_until(f.waiting, "ready");
	const tickets = await f.t.run((ctx) => ctx.db.query("files_index_tickets").collect());
	const holder = tickets.find((ticket) => ticket.owner.runId === f.publisher._id);
	const follower = tickets.find((ticket) => ticket.owner.runId === ready._id);
	expect(follower!.order - holder!.order, "the follower joins at the chosen offset").toBe(gap);
	if (ready.scheduledId)
		await f.t.mutation(internal.files_index.advance, {
			runId: ready._id,
			step: ready.step,
			generation: ready.generation,
		});
	expect(
		(await jobs()).filter((job) => !before.has(job._id) && job.name.startsWith("files_index:")).map((job) => job.name),
		"only a file that cannot park early needs an admission step and none schedules a wake",
	).toEqual(["files_index:start", "files_index:prepare_candidates", ...(gap <= 0 ? ["files_index:advance"] : [])]);
	const parked = await test_parked_index_before_release(f.t, f.node._id);

	// Even a ticket that sorts before the slot holder must wait for its release.
	await test_finish_file_index(f.t, f.first._id);
	await test_expect_index_handoff(f.t, parked);

	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const state = await f.t.run((ctx) =>
		ctx.db
			.query("files_index_states")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", f.node._id))
			.unique(),
	);
	expect(state).toMatchObject({ publishedRevision: parked.indexRevision, activeRunId: null });
	expect(await f.t.run((ctx) => ctx.db.query("files_index_tickets").collect())).toEqual([]);
});

test("a file that parks while its preparation still runs is woken when the slot frees", async () => {
	const f = await busy_index_slot();
	vi.setSystemTime(Date.now() + 10_000);
	const lastPages: FunctionArgs<typeof internal.files_index.stage_candidates>[] = [];
	test_spy_handler(stage_candidates, async (handler, ctx, args) => {
		const page = args as FunctionArgs<typeof internal.files_index.stage_candidates>;
		if (page.done) lastPages.push(page);
		return await handler(ctx, args);
	});
	await f.t.run((ctx) => files_index_db_request(ctx, { nodeId: f.node._id }));
	await f.t.mutation(internal.files_index.start, { nodeId: f.node._id });
	// Run the preparation by hand. Its scheduled job stays pending, like an action that still runs.
	const preparing = await index_run(f.waiting);
	await f.t.action(internal.files_index.prepare_candidates, {
		runId: preparing._id,
		step: preparing.step,
		generation: preparing.generation,
	});
	expect(lastPages).toHaveLength(1);
	const ready = await index_run(f.waiting);
	expect(ready).toMatchObject({ phase: "ready", scheduledId: null });
	await f.t.mutation(internal.files_index.stage_candidates, lastPages[0]!);
	expect(await index_run(f.waiting), "a repeated final page keeps the same ready step").toEqual(ready);
	const tickets = await f.t.run((ctx) => ctx.db.query("files_index_tickets").collect());
	expect(
		tickets.filter((ticket) => ticket.owner.runId === ready._id),
		"the last page joins the queue once",
	).toHaveLength(1);
	await test_finish_file_index(f.t, f.first._id);
	const parked = await index_run(f.waiting);
	expect(parked.scheduledId, "the first file gives the parked file a job").not.toBeNull();
	expect(
		await f.t.run((ctx) => ctx.db.system.get(parked.scheduledId!)),
		"the first file schedules the parked file when it gives up its ticket",
	).toMatchObject({ name: "files_index:advance", state: { kind: "pending" } });
});

test("repeated wakes schedule only one job for the first waiting index run", async () => {
	const { t, u, waiting } = await parked_index_queue();
	for (let i = 0; i < 3; i++)
		await t.mutation(internal.files_index.wake, { organizationId: u.organizationId, workspaceId: u.workspaceId });
	const jobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
	const pending = jobs.filter((job) => job.state.kind === "pending" && job.args[0]?.runId === waiting[0]!._id);
	expect(pending, "the first waiting run has one pending job").toHaveLength(1);
});

test.each([0, 10_000])("a burst with %i ms between starts needs no preparation actions or wakes", async (gap) => {
	const f = await fixture(true);
	const files = [];
	for (const name of ["a.md", "b.md", "c.md", "d.md"]) {
		const node = await f.saved(null, name);
		files.push({ ...f, nodeId: node._id, path: node.path });
	}
	const jobs = () => f.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
	const before = new Set((await jobs()).map((job) => job._id));
	// Prepare all four files before the first publishes. Give every waiting step a chance to park.
	const runs = [];
	for (const file of files) {
		await f.t.run((ctx) => files_index_db_request(ctx, { nodeId: file.nodeId }));
		runs.push(await index_until(file, "ready"));
		vi.setSystemTime(Date.now() + gap);
	}
	expect(
		runs.map((run) => run.scheduledId === null),
		"only older tickets cause early parking",
	).toEqual(gap === 0 ? [false, false, false, false] : [false, true, true, true]);
	for (const run of runs.slice(1)) {
		if (run.scheduledId)
			await f.t.mutation(internal.files_index.advance, { runId: run._id, step: run.step, generation: run.generation });
	}
	expect(
		(await Promise.all(files.map(index_run))).map((run) => run.scheduledId === null),
		"each file after the first parks behind it",
	).toEqual([false, true, true, true]);
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);

	const states = await f.t.run((ctx) => ctx.db.query("files_index_states").collect());
	expect(
		states.map((state) => state.publishedRevision === state.requestedRevision && state.activeRunId === null),
	).toEqual([true, true, true, true]);
	expect(await f.t.run((ctx) => ctx.db.query("files_index_tickets").collect())).toEqual([]);
	const names = (await jobs()).filter((job) => !before.has(job._id)).map((job) => job.name);
	expect(names.filter((name) => name === "files_index:start")).toHaveLength(4);
	expect(
		names.filter((name) => name === "files_index:advance"),
		"one publish per file plus one step for each follower that had to check its turn",
	).toHaveLength(gap === 0 ? 7 : 4);
	expect(
		names.filter((name) => name === "files_index:prepare_candidates"),
		"each small file prepares inside its start",
	).toEqual([]);
	expect(
		names.filter((name) => name === "files_index:wake"),
		"no file schedules a wake: each publish gives the queue to the next file",
	).toEqual([]);
});

test("an index start checks only the newest ticket below the gap", async () => {
	// Every file of a write burst starts an index run, and each run takes its ticket at the end of the
	// queue at the same moment. A start that read the range just before its own ticket broke on each of
	// those tickets. A start that read the first ticket broke each time an `advance` deleted it. Either
	// way a long start retried again and again, and the scheduler waited up to a minute between tries.
	const f = await fixture(true);
	type QueueRead = {
		start: number;
		bounds: [string, unknown][];
		found: Id<"files_index_tickets"> | null | undefined;
	};
	const reads: QueueRead[] = [];
	let starts = 0;
	test_spy_handler(start_index, async (handler, ctx, args) => {
		starts += 1;
		const trackedDb = new Proxy(ctx.db, {
			get(target, key) {
				const member: unknown = Reflect.get(target, key);
				if (typeof member !== "function") return member;
				if (key !== "query") return member.bind(target);
				return (...queryArgs: unknown[]) => {
					const query = Reflect.apply(member, target, queryArgs) as object;
					if (queryArgs[0] !== "files_index_tickets") return query;
					return new Proxy(query, {
						get(queryTarget, queryKey) {
							const queryMember: unknown = Reflect.get(queryTarget, queryKey);
							if (typeof queryMember !== "function") return queryMember;
							if (queryKey !== "withIndex") return queryMember.bind(queryTarget);
							return (indexName: string, range: (q: object) => object) => {
								const ranged = Reflect.apply(queryMember, queryTarget, [indexName, range]) as object;
								if (indexName !== "by_organization_workspace_order") return ranged;
								const read: QueueRead = { start: starts, bounds: [], found: undefined };
								reads.push(read);
								// Run the range callback once more on a recorder that notes every bound below or above a key.
								const recorder: object = new Proxy(
									{},
									{
										get: (_target, op) => (field: string, value: unknown) => {
											if (op !== "eq") read.bounds.push([`${String(op)} ${field}`, value]);
											return recorder;
										},
									},
								);
								range(recorder);
								// Note the ticket that `first()` returns.
								const tracked = (inner: object): object =>
									new Proxy(inner, {
										get(innerTarget, innerKey) {
											const innerMember: unknown = Reflect.get(innerTarget, innerKey);
											if (typeof innerMember !== "function") return innerMember;
											if (innerKey === "order")
												return (order: unknown) => tracked(Reflect.apply(innerMember, innerTarget, [order]) as object);
											if (innerKey !== "first") return innerMember.bind(innerTarget);
											return async () => {
												const ticket = (await Reflect.apply(
													innerMember,
													innerTarget,
													[],
												)) as Doc<"files_index_tickets"> | null;
												read.found = ticket?._id ?? null;
												return ticket;
											};
										},
									});
								return tracked(ranged);
							};
						},
					});
				};
			},
		});
		return await handler({ ...ctx, db: trackedDb }, args);
	});

	const base = Date.now();
	const runs = [];
	for (const offset of [0, 0, 1_999, 2_000, 2_001]) {
		vi.setSystemTime(base + offset);
		const node = await f.saved(null, `file-${runs.length}.md`);
		await f.t.run((ctx) => files_index_db_request(ctx, { nodeId: node._id }));
		runs.push(await index_until({ ...f, nodeId: node._id, path: node.path }, "ready"));
	}
	expect(starts, "each file ran its start").toBe(5);
	const tickets = await f.t.run((ctx) => ctx.db.query("files_index_tickets").collect());
	expect(tickets.map((ticket) => ticket.owner.runId)).toEqual(runs.map((run) => run._id));
	expect(
		reads.filter((read) => read.start === 5).map((read) => read.found),
		"the last start reads the newest older ticket, not the first ticket of the queue",
	).toEqual([tickets[1]!._id]);
	expect(
		reads.map((read) => read.bounds),
		"each start excludes recent tickets with a strict upper bound",
	).toEqual(tickets.map((ticket) => [["lt order", ticket.order - 2_000]]));
	expect(
		runs.map((run) => run.scheduledId === null),
		"only a gap greater than two seconds parks a run early",
	).toEqual([false, false, false, false, true]);
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const states = await f.t.run((ctx) => ctx.db.query("files_index_states").collect());
	expect(
		states.map((state) => state.publishedRevision === state.requestedRevision && state.activeRunId === null),
		"every file is indexed",
	).toEqual([true, true, true, true, true]);
});

test.each([0, -3_000])("release keeps a pending advance when the next order differs by %i ms", async (offset) => {
	const f = await fixture(true);
	const first = await f.saved(null, "first.md");
	const second = await f.saved(null, "second.md");
	const files = [first, second].map((node) => ({ ...f, nodeId: node._id, path: node.path }));
	const base = Date.now();
	const runs = [];
	for (const file of files) {
		// A slower transaction can put an earlier order into the queue after a later one committed.
		vi.setSystemTime(base + (file.nodeId === first._id ? 0 : offset));
		await f.t.run((ctx) => files_index_db_request(ctx, { nodeId: file.nodeId }));
		runs.push(await index_until(file, "ready"));
		await f.t.mutation(internal.files_index.start, { nodeId: file.nodeId });
	}

	const head = offset === 0 ? 0 : 1;
	const next = runs[1 - head]!;
	const tickets = await f.t.run((ctx) =>
		ctx.db.query("files_index_tickets").withIndex("by_organization_workspace_order").collect(),
	);
	expect(
		tickets.map((ticket) => ticket.owner.runId),
		"repeated starts keep one ticket per run in order",
	).toEqual([runs[head]!._id, next._id]);
	expect(next.scheduledId, "the next run already has a step").not.toBeNull();

	await test_finish_file_index(f.t, files[head]!.nodeId);
	const jobs = await f.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
	expect(
		jobs.filter((job) => job.state.kind === "pending" && job.args[0]?.runId === next._id).map((job) => job._id),
		"release keeps the single pending advance",
	).toEqual([next.scheduledId]);

	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const states = await f.t.run((ctx) => ctx.db.query("files_index_states").collect());
	expect(
		states.map((state) => state.publishedRevision === state.requestedRevision && state.activeRunId === null),
	).toEqual([true, true]);
	expect(await f.t.run((ctx) => ctx.db.query("files_index_tickets").collect())).toEqual([]);
});

test("index recovery repairs a lost hand-off without retrying parked runs", async () => {
	const { t, waiting } = await parked_index_queue();
	// Lose the job that the first file gave the next file when it gave up its ticket.
	await t.run(async (ctx) => {
		for (const job of await ctx.db.system.query("_scheduled_functions").collect())
			if (job.state.kind === "pending" && job.name.startsWith("files_index:")) await ctx.scheduler.cancel(job._id);
	});
	vi.setSystemTime(Date.now() + files_index_RECOVER_MS + 1);
	await t.mutation(internal.files_index.recover, {});
	await t.finishAllScheduledFunctions(vi.runAllTimers);

	const jobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
	for (const [index, run] of waiting.entries()) {
		const state = await t.run((ctx) =>
			ctx.db
				.query("files_index_states")
				.withIndex("by_fileNode", (q) => q.eq("fileNodeId", run.fileNodeId))
				.unique(),
		);
		expect(state, "the queue publishes each waiting file after a lost hand-off").toMatchObject({
			publishedRevision: run.indexRevision,
			activeRunId: null,
		});
		// The first file gave its lost job to the first waiting run, so `recover_page` may retry that run.
		// A run that was still parked must never be retried: a retry changes the generation.
		if (index === 0) continue;
		const steps = jobs.filter(
			(job) => job.state.kind !== "canceled" && job.args[0]?.runId === run._id && job.args[0].step === run.step,
		);
		expect(
			steps.map((job) => job.args[0].generation),
			"only the queue wakes the parked step",
		).toEqual([run.generation]);
	}
});

test("index recovery repairs a lost wake after a stale first ticket", async () => {
	const f = await fixture(true);
	const stale = await f.saved(null, "stale.md");
	const parked = await f.saved(null, "parked.md");
	const staleFile = { ...f, nodeId: stale._id, path: stale.path };
	const parkedFile = { ...f, nodeId: parked._id, path: parked.path };
	await f.t.run((ctx) => files_index_db_request(ctx, { nodeId: stale._id }));
	const staleRun = await index_until(staleFile, "ready");
	await f.t.run((ctx) => files_index_db_request(ctx, { nodeId: parked._id }));
	const ready = await index_until(parkedFile, "ready");
	expect(ready.scheduledId, "the same-time follower gets an admission step").not.toBeNull();
	await f.t.mutation(internal.files_index.advance, {
		runId: ready._id,
		step: ready.step,
		generation: ready.generation,
	});
	const parkedRun = await index_run(parkedFile);
	expect(parkedRun, "the second file parks before the wake is lost").toMatchObject({
		phase: "ready",
		scheduledId: null,
	});
	// Leave a stale first ticket: its run is gone. A wake deletes it and schedules one more wake, which is lost.
	await f.t.run(async (ctx) => {
		await ctx.db.delete("files_index_runs", staleRun._id);
		const state = await ctx.db
			.query("files_index_states")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", stale._id))
			.unique();
		await ctx.db.patch("files_index_states", state!._id, { activeRunId: null, needsRun: false });
	});
	await f.t.mutation(internal.files_index.wake, { organizationId: f.u.organizationId, workspaceId: f.u.workspaceId });
	await f.t.run(async (ctx) => {
		for (const job of await ctx.db.system.query("_scheduled_functions").collect())
			if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
	});

	// The parked run has no job and recovery never retries a parked run, so only the cron's wake helps.
	vi.setSystemTime(Date.now() + files_index_RECOVER_MS + 1);
	await f.t.mutation(internal.files_index.recover, {});
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const state = await f.t.run((ctx) =>
		ctx.db
			.query("files_index_states")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", parked._id))
			.unique(),
	);
	expect(state, "the cron wake publishes the parked file after a lost wake").toMatchObject({
		publishedRevision: parkedRun.indexRevision,
		activeRunId: null,
	});
});

test.each(["canceled", "failed"])("a ticket release replaces a %s advance", async (state) => {
	const { t, u, waiting } = await parked_index_queue();
	const first = (await t.run((ctx) => ctx.db.get("files_index_runs", waiting[0]!._id)))!;
	const jobId = first.scheduledId!;
	if (state === "canceled") await t.run((ctx) => ctx.scheduler.cancel(jobId));
	else {
		const failure = new Error("Fail the scheduled advance");
		const logged = vi.spyOn(console, "error");
		test_spy_handler(advance, async (handler, ctx, args) => {
			if ((args as FunctionArgs<typeof internal.files_index.advance>).runId === first._id) throw failure;
			return await handler(ctx, args);
		});
		vi.advanceTimersByTime(0);
		await t.finishInProgressScheduledFunctions();
		expect(logged).toHaveBeenCalledWith("Error when running scheduled function files_index:advance", failure);
	}
	expect((await t.run((ctx) => ctx.db.system.get(jobId)))?.state.kind).toBe(state);

	// A later ticket leaves the queue, for example a Review that gives up.
	await t.run((ctx) =>
		files_index_db_release_ticket(ctx, {
			organizationId: u.organizationId,
			workspaceId: u.workspaceId,
			owner: { kind: "index", runId: waiting[1]!._id },
		}),
	);
	await test_expect_index_handoff(t, first);
});

test("a ticket release keeps a running advance", async () => {
	const { t, u, waiting } = await parked_index_queue();
	const first = (await t.run((ctx) => ctx.db.get("files_index_runs", waiting[0]!._id)))!;
	const jobId = first.scheduledId!;
	const releases: unknown[] = [];

	// A mutation holds the test runner's lock. Check the release inside that mutation.
	test_spy_handler(advance, async (handler, ctx, args) => {
		if ((args as FunctionArgs<typeof internal.files_index.advance>).runId === first._id) {
			const job = await ctx.db.system.get(jobId);
			await files_index_db_release_ticket(ctx, {
				organizationId: u.organizationId,
				workspaceId: u.workspaceId,
				owner: { kind: "index", runId: waiting[1]!._id },
			});
			const jobs = await ctx.db.system.query("_scheduled_functions").collect();
			releases.push({
				state: job?.state.kind,
				scheduledId: (await ctx.db.get("files_index_runs", first._id))?.scheduledId,
				pending: jobs.filter((row) => row.state.kind === "pending" && row.args[0]?.runId === first._id).length,
			});
		}
		return await handler(ctx, args);
	});
	vi.advanceTimersByTime(0);
	await t.finishInProgressScheduledFunctions();
	expect(releases, "release adds no job while the advance runs").toEqual([
		{ state: "inProgress", scheduledId: jobId, pending: 0 },
	]);
	expect((await t.run((ctx) => ctx.db.system.get(jobId)))?.state.kind).toBe("success");
});

test("index recovery wakes a parked run when the first upload was canceled before publication", async () => {
	const f = await fixture(true);
	const create = async (filename: string) => {
		const upload = await f.asU.mutation(api.files_nodes.create_upload_node, {
			membershipId: f.db.membershipId,
			parentId: files_ROOT_ID,
			filename,
			contentType: "text/plain",
			size: 10,
		});
		if (upload._nay) throw new Error(upload._nay.message);
		return await index_until({ ...f, nodeId: upload._yay.nodeId, path: "/" + filename }, "ready");
	};
	const first = await create("first.txt");
	const second = await create("second.txt");
	await f.t.mutation(internal.files_index.advance, {
		runId: second._id,
		step: second.step,
		generation: second.generation,
	});
	expect(
		await f.asU.mutation(api.files_nodes.discard_failed_upload_node, {
			membershipId: f.db.membershipId,
			nodeId: first.fileNodeId,
		}),
	).toEqual({ _yay: { removed: true } });
	await test_finish_file_index(f.t, first.fileNodeId);
	await f.t.run(async (ctx) => {
		expect(await ctx.db.query("files_move_workspace_slots").first()).toBeNull();
		expect((await ctx.db.query("files_index_tickets").unique())?.owner).toEqual({ kind: "index", runId: second._id });
		// Lose the wakes and discard stale steps and unrelated storage timers.
		for (const job of await ctx.db.system.query("_scheduled_functions").collect())
			if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
	});
	vi.setSystemTime(Date.now() + files_index_RECOVER_MS + 1);
	await f.t.mutation(internal.files_index.recover, {});
	await f.t.finishAllScheduledFunctions(vi.runAllTimers);
	const state = await f.t.run((ctx) =>
		ctx.db
			.query("files_index_states")
			.withIndex("by_fileNode", (q) => q.eq("fileNodeId", second.fileNodeId))
			.unique(),
	);
	expect(state, "recovery publishes the next file even if the workspace never had a slot").toMatchObject({
		publishedRevision: second.indexRevision,
		activeRunId: null,
	});
});

test("Properties and Save keep index rows for inputs that stayed the same", async () => {
	const f = await create_file();
	const save = (requestId: string, text: string) =>
		f.asU.action(api.files_nodes_content.replace_file_content, {
			membershipId: f.db.membershipId,
			nodeId: f.nodeId,
			requestId,
			text,
		});
	const read = () =>
		f.t.run(async (ctx) => {
			const properties = await ctx.db.query("files_metadata_docs").collect();
			return {
				textIds: (await ctx.db.query("files_plain_text_chunks").collect()).map((doc) => doc._id),
				properties: properties.filter((doc) => doc.fieldPath.startsWith("metadata.")).map((doc) => doc._id),
				frontmatter: properties.filter((doc) => doc.fieldPath.startsWith("frontmatter.")).map((doc) => doc._id),
				node: await ctx.db.get("files_nodes", f.nodeId),
			};
		});
	const initial = "---\ntopic: old\n---\nFirst text\n";
	expect(await save("initial", initial)).toHaveProperty("_yay");
	await test_finish_file_index(f.t, f.nodeId);
	const first = await read();
	expect(first.textIds.length).toBeGreaterThan(0);
	expect(first.frontmatter.length).toBeGreaterThan(0);
	expect(
		await f.asU.mutation(api.files_metadata.set_entries, {
			membershipId: f.db.membershipId,
			fileNodeId: f.nodeId,
			metadataYaml: "topic: property",
		}),
	).toHaveProperty("_yay");
	await test_finish_file_index(f.t, f.nodeId);
	const edited = await read();
	expect(edited.textIds, "Properties leave saved search rows in place").toEqual(first.textIds);
	expect(edited.frontmatter).toEqual(first.frontmatter);
	expect(edited.properties.length).toBeGreaterThan(0);
	const next = "---\ntopic: new\n---\nSecond text\n";
	const changed = await save("different", next);
	expect(changed).toHaveProperty("_yay");
	await test_finish_file_index(f.t, f.nodeId);
	const replaced = await read();
	expect(replaced.textIds).not.toEqual(first.textIds);
	expect(replaced.frontmatter).not.toEqual(first.frontmatter);
	expect(replaced.properties, "a content Save keeps the unchanged Properties rows").toEqual(edited.properties);
	const history = await read_history(f);
	const identical = await save("same", next);
	expect(identical._yay?.contentRevision).toBeGreaterThan(changed._yay!.contentRevision);
	const indexed = await f.t.run((ctx) =>
		ctx.db.query("files_index_states").withIndex("by_fileNode", (q) => q.eq("fileNodeId", f.nodeId)).unique(),
	);
	expect(indexed?.publishedRevision, "an idle identical Save completes without queuing an empty index run").toBe(
		indexed?.requestedRevision,
	);
	expect(indexed?.needsRun).toBe(false);
	await test_finish_file_index(f.t, f.nodeId);
	const last = await read();
	expect(last.node?.assetId, "a new Save has its own version").not.toBe(replaced.node?.assetId);
	expect(last.node?.contentHeadId, "saved-only search keeps the selected source").toBe(replaced.node?.contentHeadId);
	expect(last.textIds, "identical bytes keep their search rows").toEqual(replaced.textIds);
	expect(last.properties).toEqual(replaced.properties);
	expect(last.frontmatter).toEqual(replaced.frontmatter);
	expect(await read_history(f)).toHaveLength(history.length + 1);
	expect(await save("same", next)).toEqual(identical);
	expect(await read_history(f)).toHaveLength(history.length + 1);
	// Upload finalization can mark content changed without replacing its current head.
	await f.t.run((ctx) => files_index_db_request(ctx, { nodeId: f.nodeId }));
	await test_finish_file_index(f.t, f.nodeId);
	const refreshed = await read();
	expect(refreshed.node?.contentHeadId).toBe(last.node?.contentHeadId);
	expect(refreshed.textIds, "changed content on the same head rebuilds search").not.toEqual(last.textIds);
	expect(refreshed.properties).toEqual(last.properties);
});

test("a rebuilding source keeps the newer revision of an identical Save", async () => {
	const f = await create_file();
	const save = (requestId: string) =>
		f.asU.action(api.files_nodes_content.replace_file_content, {
			membershipId: f.db.membershipId,
			nodeId: f.nodeId,
			requestId,
			text: `searchable source\n\n${test_paged_index_text()}`,
		});
	expect(await save("first-in-flight")).toHaveProperty("_yay");
	const first = await index_until(f, "publish");
	const installed = await f.t.run(async (ctx) =>
		(await ctx.db.query("files_plain_text_chunks").collect())
			.filter((row) => row.moveView?.cohortId === first._id && row.moveView.view === "after")
			.map((row) => row._id),
	);
	expect(installed.length).toBeGreaterThan(0);
	expect(await save("second-in-flight")).toHaveProperty("_yay");
	await test_finish_file_index(f.t, f.nodeId);
	const visible = await f.t.run(async (ctx) =>
		(await ctx.db.query("files_plain_text_chunks").collect()).map((row) => row._id),
	);
	expect(visible, "the second Save keeps the first run's installed search rows").toEqual(installed);
	await (
		await saved_search(f)
	)(f.path, "searchable source");
});

test.each([
	["a queued Properties edit survives an identical Save", false],
	["a Properties run keeps the newer revision of an identical Save", true],
] as const)("%s", async (_title, started) => {
	const f = await create_file();
	const membershipId = f.db.membershipId;
	const save = (requestId: string) =>
		f.asU.action(api.files_nodes_content.replace_file_content, {
			membershipId,
			nodeId: f.nodeId,
			requestId,
			text: "same",
		});
	expect(await save("first")).toHaveProperty("_yay");
	await test_finish_file_index(f.t, f.nodeId);
	const ids = () =>
		f.t.run(async (ctx) => (await ctx.db.query("files_plain_text_chunks").collect()).map((row) => row._id));
	const before = await ids();
	expect(before.length).toBeGreaterThan(0);
	expect(
		await f.asU.mutation(api.files_metadata.set_entries, {
			membershipId,
			fileNodeId: f.nodeId,
			// The extra fields make this run take the paged index steps.
			metadataYaml: [
				"topic: paused",
				...test_paged_index_entries().map((entry) => `${entry.key}: ${entry.value}`),
			].join("\n"),
		}),
	).toHaveProperty("_yay");
	if (started) await index_until(f, "publish");
	expect(await save("same-during-properties")).toHaveProperty("_yay");
	await test_finish_file_index(f.t, f.nodeId);
	const hits = await search_saved_metadata_all({
		asWho: f.asU,
		membershipId,
		plan: { op: "eq", fieldPath: "metadata.topic", value: "paused" },
	});
	expect(hits, "the new Properties value reaches saved search").toMatchObject([{ nodeId: f.nodeId }]);
	expect(await ids(), "Properties publication keeps the newer identical revision without rewriting search").toEqual(
		before,
	);
});

async function saved_search(f: Awaited<ReturnType<typeof create_file>>) {
	await f.t.run((ctx) => ctx.db.patch("users", f.db.userId, { clerkUserId: "clerk-saved-search" }));
	const key = await f.asU.mutation(api.public_api.api_credential_create, {
		membershipId: f.db.membershipId,
		serviceAccountId: null,
		name: "Saved search",
		scopes: ["files:list", "files:read"],
	});
	if (key._nay) throw new Error(key._nay.message);
	return async (path: string, text: string) => {
		const items: unknown[] = [];
		let cursor: string | null = null;
		do {
			const response = await f.t.fetch("/api/v1/files/search", {
				method: "POST",
				headers: { Authorization: `Bearer ${key._yay.credential}`, "Content-Type": "application/json" },
				body: JSON.stringify({ query: "searchable", cursor: cursor ?? undefined }),
			});
			expect(response.status).toBe(200);
			const page = await response.json();
			items.push(...page.items);
			cursor = page.nextCursor;
		} while (cursor);
		expect(items).toEqual([{ path, snippet: text, lineStart: 1 }]);
	};
}

test.each(["same", "different", "restore"] as const)("an identical upload commits after a %s write", async (kind) => {
	const f = await create_file();
	const expectSearch = await saved_search(f);
	const text = "**searchable** native";
	const other = "**searchable** restored";
	const args = { membershipId: f.db.membershipId, nodeId: f.nodeId };
	const save = (requestId: string, bytes: string) =>
		f.asU.action(api.files_nodes_content.replace_file_content, { ...args, requestId, text: bytes });
	expect(await save("old-version", other)).toHaveProperty("_yay");
	const saved = (await f.t.run((ctx) => ctx.db.get("files_nodes", f.nodeId)))!;
	const snapshotId = (await read_history(f)).find((row) => row.asset?._id === saved.assetId)!.snapshot._id;
	expect(await save("original", text)).toHaveProperty("_yay");
	await test_finish_file_index(f.t, f.nodeId);
	const before = (await f.t.run((ctx) => ctx.db.get("files_nodes", f.nodeId)))!;
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const fetchObject = fetch;
	let first = true;
	vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
		if (first && init?.method === "PUT" && init.body === text) {
			first = false;
			entered.resolve();
			await resume.promise;
		}
		return fetchObject(input, init);
	});
	const slow = save("delayed", text);
	try {
		await Promise.race([
			entered.promise,
			slow.then(() => {
				throw new Error("Save stopped before upload");
			}),
		]);
		const content = kind === "same" ? text : other;
		if (kind === "restore") {
			const restored = await f.asU.action(api.files_nodes_content.restore_snapshot_r2, {
				...args,
				snapshotId,
				sessionId: "restore-during-upload",
			});
			expect(restored).toHaveProperty("_yay");
		} else expect(await save("faster", content)).toHaveProperty("_yay");
		await test_finish_file_index(f.t, f.nodeId);
		await expectSearch(f.path, content);
		const middle = (await f.t.run((ctx) => ctx.db.get("files_nodes", f.nodeId)))!;
		if (kind === "same") expect(middle.contentHeadId).toBe(before.contentHeadId);
		else expect(middle.contentHeadId).not.toBe(before.contentHeadId);
		resume.resolve();
		expect(await slow).toHaveProperty("_yay");
		await test_finish_file_index(f.t, f.nodeId);
		const after = (await f.t.run((ctx) => ctx.db.get("files_nodes", f.nodeId)))!;
		expect(after.assetId).not.toBe(middle.assetId);
		if (kind === "same") expect(after.contentHeadId).toBe(middle.contentHeadId);
		else expect(after.contentHeadId).not.toBe(middle.contentHeadId);
		const heads = await f.t.run((ctx) => ctx.db.query("files_saved_content_heads").collect());
		for (const head of heads) await test_retire_storage_head(f.t, head._id);
		expect(await f.t.run((ctx) => ctx.db.get("files_saved_content_heads", after.contentHeadId!))).toMatchObject({
			retired: false,
		});
		await expect_saved_text(f, text);
		await expectSearch(f.path, text);
	} finally {
		resume.resolve();
		await slow;
	}
});

test("saved-only search follows Move while Properties and identical Save race with publication", async () => {
	const f = await create_file("/source/note.md");
	const membershipId = f.db.membershipId;
	const text = "**searchable** source";
	const read = await saved_search(f);
	const expectSearch = (path: string) => read(path, text);
	const save = (requestId: string) =>
		f.asU.action(api.files_nodes_content.replace_file_content, { membershipId, nodeId: f.nodeId, requestId, text });
	const properties = (metadataYaml: string) =>
		f.asU.mutation(api.files_metadata.set_entries, { membershipId, fileNodeId: f.nodeId, metadataYaml });
	expect(await save("initial-move")).toHaveProperty("_yay");
	await test_finish_file_index(f.t, f.nodeId);
	expect(await properties("topic: first")).toHaveProperty("_yay");
	await test_finish_file_index(f.t, f.nodeId);
	await expectSearch(f.path);
	const destination = await f.saved(null, "destination", "folder");
	const parent = await f.t.run(async (ctx) => (await ctx.db.get("files_nodes", f.nodeId))?.parentId);
	if (!parent || parent === files_ROOT_ID) throw new Error("Expected the source folder");
	const movedPath = "/destination/source/note.md";
	// A small Move can finish publication in its first transaction. Exercise its paged path.
	vi.spyOn(pending_overlay, "files_pending_overlay_db_can_join_step").mockResolvedValue(false);
	let checkedBefore = false;
	let checkedAfter = false;
	const parked: Doc<"files_move_waiters">[] = [];
	const moved = await test_move_nodes(f.t, f.asU, {
		membershipId,
		itemIds: [parent],
		targetParentId: destination._id,
		onStep: async () => {
			if (checkedAfter) return;
			const cohort = await f.t.run(async (ctx) => {
				const owner = await files_move_reservations_db_find_blocker(ctx.db, {
					source: { kind: "saved", id: f.nodeId },
				});
				return owner && ctx.db.get("files_move_cohorts", owner);
			});
			if (!cohort) return;
			if (cohort.publishedAt === null) {
				if (checkedBefore) return;
				await expectSearch(f.path);
				expect(await properties("topic: busy")).toMatchObject({ _nay: { name: "move_busy" } });
				expect(await save("before-publication")).toMatchObject({ _nay: { name: "move_busy" } });
				await expectSearch(f.path);
				checkedBefore = true;
				return;
			}
			await expectSearch(movedPath);
			expect(await properties("topic: still-busy")).toMatchObject({ _nay: { name: "move_busy" } });
			const previousIds = new Set(
				await f.t.run(async (ctx) => (await ctx.db.query("files_saved_content_heads").collect()).map((row) => row._id)),
			);
			expect(await save("after-publication")).toHaveProperty("_yay");
			const candidate = await f.t.run(async (ctx) =>
				(await ctx.db.query("files_saved_content_heads").collect()).find((row) => !previousIds.has(row._id)),
			);
			if (!candidate) throw new Error("Expected an unused Save candidate");
			await expect(
				f.t.mutation(internal.files_content_saves.retire, { headId: candidate._id }),
				"retire can run while Move holds the saved node",
			).resolves.toBeNull();
			await expect(
				f.t.mutation(internal.files_content_saves.discard, { headId: candidate._id }),
				"discard can run while Move holds the saved node",
			).resolves.toBeNull();
			const waiter = await f.t.run((ctx) =>
				ctx.db
					.query("files_move_waiters")
					.withIndex("by_worker", (q) => q.eq("worker.kind", "discard_head").eq("worker.id", candidate._id))
					.unique(),
			);
			if (!waiter) throw new Error("The held cleanup must wait for Move");
			parked.push(waiter);
			await expectSearch(movedPath);
			checkedAfter = true;
		},
	});
	expect(moved).toEqual({ _yay: null });
	expect({ checkedBefore, checkedAfter }).toEqual({ checkedBefore: true, checkedAfter: true });
	const waiter = parked[0];
	if (waiter?.worker.kind !== "discard_head") throw new Error("The held cleanup was not captured");
	const headId = waiter.worker.id;
	await f.t.mutation(internal.files_move_cohorts.wake_waiters, { cohortId: waiter.cohortId });
	expect(await f.t.run((ctx) => ctx.db.get("files_move_waiters", waiter._id))).toBeNull();
	for (let step = 0; step < 6; step++) {
		await vi.advanceTimersByTimeAsync(1);
		await f.t.finishInProgressScheduledFunctions();
	}
	expect(
		await f.t.run((ctx) => ctx.db.get("files_saved_content_heads", headId)),
		"Move wakes cleanup of the unused candidate",
	).toBeNull();
	await test_finish_file_index(f.t, f.nodeId);
	expect(await properties("topic: after")).toHaveProperty("_yay");
	await test_finish_file_index(f.t, f.nodeId);
	await expectSearch(movedPath);
});

test("custom metadata is frozen during a build and catches up after clear and recreate", async () => {
	const f = await create_file("/save.md", test_paged_index_text());
	const metadataArgs = { membershipId: f.db.membershipId, fileNodeId: f.nodeId };
	expect(
		await f.asU.mutation(api.files_metadata.set_entries, { ...metadataArgs, metadataYaml: "topic: first" }),
	).toHaveProperty("_yay");
	const first = await index_until(f, "prepare_candidates");
	const captured = await f.t.run((ctx) =>
		ctx.db
			.query("files_index_inputs")
			.withIndex("by_run", (q) => q.eq("runId", first._id))
			.unique(),
	);
	expect(captured?.entries).toEqual([{ key: "topic", value: "first" }]);
	expect(await f.asU.mutation(api.files_metadata.set_entries, { ...metadataArgs, metadataYaml: "" })).toHaveProperty(
		"_yay",
	);
	expect(
		await f.asU.mutation(api.files_metadata.set_entries, { ...metadataArgs, metadataYaml: "topic: second" }),
	).toHaveProperty("_yay");
	const publishing = await index_until(f, "publish");
	await f.t.mutation(internal.files_index.advance, {
		runId: publishing._id,
		step: publishing.step,
		generation: publishing.generation,
	});
	const readArgs = { ...f.u, subject: { kind: "user" as const, userId: f.u.userId, plugin: null }, path: f.path };
	expect(
		await f.t.query(internal.files_metadata.get_index_values_by_path, readArgs),
		"the running build uses its frozen custom map",
	).toMatchObject({
		values: [{ fieldPath: "metadata.topic", stringValue: "first" }],
	});
	await test_finish_file_index(f.t, f.nodeId);
	expect(await f.t.query(internal.files_metadata.get_index_values_by_path, readArgs)).toMatchObject({
		values: [{ fieldPath: "metadata.topic", stringValue: "second" }],
	});
});

test.each([false, true])("space removal survives index publication and cleanup: after flip %s", async (afterFlip) => {
	const f = await create_file("/locked/save.md", undefined, true);
	const folderId = (await f.t.run((ctx) => ctx.db.get("files_nodes", f.nodeId)))!.parentId as Id<"files_nodes">;
	const text = `---\ntopic: secret\n---\nPrivate text\n${test_paged_index_text()}`;
	expect(
		await f.asU.action(api.files_nodes_content.replace_file_content, {
			membershipId: f.db.membershipId,
			nodeId: f.nodeId,
			requestId: "restricted-index",
			text,
		}),
	).toHaveProperty("_yay");
	const publishing = await index_until(f, "publish");
	if (afterFlip)
		await f.t.mutation(internal.files_index.advance, {
			runId: publishing._id,
			step: publishing.step,
			generation: publishing.generation,
		});
	expect(
		await f.asU.mutation(api.files_sharing.set_space_member, {
			userId: f.v.userId,
			level: null,
			membershipId: f.db.membershipId,
			nodeId: folderId,
		}),
	).toHaveProperty("_yay");
	expect(
		(
			await f.asV.query(api.files_nodes_content.get_non_collaborative_file_content, {
				membershipId: f.vMember.membershipId,
				nodeId: f.nodeId,
			})
		)._nay,
		"the member loses access as soon as they are removed",
	).toBeDefined();
	await test_finish_file_index(f.t, f.nodeId);
	await test_finish_saved_scope_jobs(f.t);
	await test_finish_file_index(f.t, f.nodeId);
	const docs = await f.t.run((ctx) =>
		ctx.db
			.query("files_metadata_docs")
			.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
				q
					.eq("organizationId", f.u.organizationId)
					.eq("workspaceId", f.u.workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", f.nodeId),
			)
			.collect(),
	);
	expect(docs.length).toBeGreaterThan(0);
	expect(
		docs.every((doc) => doc.sourceKind === "committed" && doc.restrictedScopeNodeId === folderId),
		"index cleanup never restores the old open scope",
	).toBe(true);
	expect(
		(
			await f.asV.query(api.files_nodes_content.get_non_collaborative_file_content, {
				membershipId: f.vMember.membershipId,
				nodeId: f.nodeId,
			})
		)._nay,
	).toBeDefined();
	await expect_saved_text(f, text);
});

const longestPath = `/${"a".repeat(255)}/${"b".repeat(255)}/${"c".repeat(255)}/${"n".repeat(252)}.md`;

function dense_frontmatter(prefix: string) {
	const value = `${"é".repeat(825)}${"値".repeat(201)}`;
	return `---\n${Array.from(
		{ length: 128 },
		(_, index) =>
			`${`${prefix}_${index}_`.padEnd(148, "k")}: [${[0, 1, 2].map((item) => JSON.stringify(`${item}${value}`)).join(", ")}]`,
	).join("\n")}\n---\nBody.\n`;
}

test(
	"public Save replaces the exact dense 886414-byte file at the maximum path",
	{ tags: ["full-size"], timeout: 300_000 },
	async () => {
		const oldText = dense_frontmatter("old");
		const newText = dense_frontmatter("new");
		expect(files_get_utf8_byte_size(oldText)).toBe(886_414);
		expect(files_get_utf8_byte_size(newText)).toBe(886_414);
		expect(longestPath).toHaveLength(1024);
		const metadata = files_metadata_preflight_frontmatter(oldText);
		if (metadata._nay) throw new Error(metadata._nay.message);
		expect(metadata._yay.metadata.fields).toHaveLength(128);
		expect(metadata._yay.metadata.values).toHaveLength(384);
		const f = await create_file(longestPath, oldText);
		await expect_saved_text(f, oldText);
		const saved = await f.asU
			.action(api.files_nodes_content.replace_file_content, {
				membershipId: f.db.membershipId,
				nodeId: f.nodeId,
				requestId: "dense-replacement",
				text: newText,
			})
			.catch((error: unknown) => ({ _nay: error }));
		expect(saved._nay, "native dense replacement completes under unchanged limits").toBeUndefined();
		await expect_saved_text(f, newText);
		const indexingError = await test_finish_file_index(f.t, f.nodeId).then(
			() => null,
			(error: unknown) => error,
		);
		expect(indexingError, "dense indexing completes under unchanged limits").toBeNull();
		const metadataDocs = await f.t.run((ctx) =>
			ctx.db
				.query("files_metadata_docs")
				.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
					q
						.eq("organizationId", f.u.organizationId)
						.eq("workspaceId", f.u.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", f.nodeId),
				)
				.collect(),
		);
		expect(metadataDocs, "all 128 fields and 384 values are indexed").toHaveLength(512);
		expect(
			metadataDocs.every((doc) => doc.fieldPath.startsWith("frontmatter.new_")),
			"no old frontmatter remains published",
		).toBe(true);
	},
);

test(
	"public Save replaces the exact high-chunk file at the maximum path",
	{ tags: ["full-size"], timeout: 300_000 },
	async () => {
		const oldText = test_max_chunks_markdown();
		expect(files_get_utf8_byte_size(oldText)).toBe(898_930);
		const chunks = await markdown_chunks.files_chunk_markdown(oldText);
		if (chunks._nay) throw new Error(chunks._nay.message);
		expect(chunks._yay).toHaveLength(1_493);
		expect(longestPath).toHaveLength(1024);
		const f = await create_file(longestPath, oldText);
		await expect_saved_text(f, oldText);
		const saved = await f.asU
			.action(api.files_nodes_content.replace_file_content, {
				membershipId: f.db.membershipId,
				nodeId: f.nodeId,
				requestId: "high-chunk-replacement",
				text: "Small replacement\n",
			})
			.catch((error: unknown) => ({ _nay: error }));
		expect(saved._nay, "native high-chunk replacement completes under unchanged limits").toBeUndefined();
		await expect_saved_text(f, "Small replacement\n");
		const indexingError = await test_finish_file_index(f.t, f.nodeId).then(
			() => null,
			(error: unknown) => error,
		);
		expect(indexingError, "high-chunk indexing completes under unchanged limits").toBeNull();
		const chunksAfter = await f.t.run((ctx) =>
			ctx.db
				.query("files_plain_text_chunks")
				.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
					q
						.eq("organizationId", f.u.organizationId)
						.eq("workspaceId", f.u.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", f.nodeId),
				)
				.collect(),
		);
		expect(
			chunksAfter.map((chunk) => chunk.plainTextChunk).join(""),
			"the old high-chunk search docs are replaced",
		).toBe("Small replacement");
	},
);

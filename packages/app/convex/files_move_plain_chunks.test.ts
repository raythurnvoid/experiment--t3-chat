import { organizations_membership_lifetimes_db_record } from "./organizations_membership_lifetimes.ts";
import { Workpool } from "@convex-dev/workpool";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { files_saved_content_db_text_chunks, files_saved_content_collect } from "../server/files-saved-content.ts";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { advance } from "./files_move_cohorts.ts";
import { files_nodes_db_get_content_version } from "./files_nodes_db.ts";
import { access_control_db_ensure_role_assignment } from "./access_control.ts";
import {
	test_create_saved_text_file,
	test_finish_file_index,
	test_finish_saved_scope_jobs,
	test_finish_transfer_run,
	test_move_nodes,
	test_mocks_fill_db_with,
	test_progress_guard,
	test_save_file_pending_update,
	test_spy_handler,
} from "./setup.test.ts";
import { create_fixture, create_folder, mock_move_scale_storage } from "./files_move_scale.setup.test.ts";
import { files_saved_placement_db_get_view } from "../server/files-saved-placement.ts";
import type { files_SavedStream } from "../shared/files.ts";
import type { files_metadata_SearchPlan } from "../shared/files-metadata.ts";
import { search_saved_metadata_all } from "./files_nodes.setup.test.ts";

const text = `movechunkneedle\n${"plain line with unchanged text ".repeat(40)}\n`.repeat(12);

beforeEach(() => {
	mock_move_scale_storage();
	vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("plain-chunk-test-work" as never);
	vi.spyOn(Workpool.prototype, "cancel").mockResolvedValue(undefined as never);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function fixture(privateSpace = false) {
	const f = await create_fixture();
	const folder = async (path: string) => {
		if (!privateSpace) return await create_folder(f, path);
		const created = await f.asUser.mutation(api.files_nodes.create_folder_node, {
			membershipId: f.db.membershipId,
			path,
			parentId: "root",
			privateSpace,
		});
		if (created._nay) throw new Error(created._nay.message);
		return { _id: created._yay.nodeId };
	};
	const source = await folder("/source");
	const target = await folder("/target");
	const nodeId = await test_create_saved_text_file(f.t, {
		membershipId: f.db.membershipId,
		path: "/source/note.txt",
		textContent: text,
	});
	expect(
		await f.asUser.mutation(api.files_metadata.set_entries, {
			membershipId: f.db.membershipId,
			fileNodeId: nodeId,
			// Real metadata pages keep a pause before publication, even when child pages join.
			metadataYaml: [
				"marker: yes",
				...Array.from({ length: 127 }, (_, index) => `property-${index}: value-${index}`),
			].join("\n"),
		}),
	).toEqual({ _yay: null });
	await test_finish_file_index(f.t, nodeId);
	await test_finish_saved_scope_jobs(f.t);
	return { ...f, sourceId: source._id, targetId: target._id, nodeId };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function chunks(f: Fixture, nodeId = f.nodeId) {
	return f.t.run((ctx) =>
		ctx.db
			.query("files_plain_text_chunks")
			.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
				q
					.eq("organizationId", f.db.organizationId)
					.eq("workspaceId", f.db.workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", nodeId),
			)
			.collect(),
	);
}

async function start_move(
	f: Fixture,
	sourceId = f.sourceId,
	targetParentId: Id<"files_nodes"> | "root" = f.targetId,
	replace = false,
) {
	const started = await f.asUser.mutation(api.files_transfer.accept_input, {
		membershipId: f.db.membershipId,
		requestId: crypto.randomUUID(),
		kind: "move",
		sourceIds: [sourceId],
		expectedSourceCount: 1,
		targetParentId,
	});
	if (started._nay) throw new Error(started._nay.message);
	expect(
		await f.asUser.mutation(api.files_transfer.seal, {
			membershipId: f.db.membershipId,
			runId: started._yay.runId,
		}),
	).toEqual({ _yay: null });
	const progress = test_progress_guard();
	while (true) {
		const cohort = await f.t.run((ctx) =>
			ctx.db
				.query("files_move_cohorts")
				.withIndex("by_origin_run", (q) => q.eq("origin.kind", "transfer").eq("origin.runId", started._yay.runId))
				.first(),
		);
		if (cohort) {
			expect(cohort.publishedAt, "metadata pages leave a pre-publication pause").toBeNull();
			return { ...started._yay, cohortId: cohort._id };
		}
		const run = await f.t.run((ctx) => ctx.db.get("files_transfer_runs", started._yay.runId));
		const activity = await f.t.run((ctx) => ctx.db.get("activities", started._yay.activityId));
		if (replace && activity?.status === "awaiting_input") {
			const page = await f.asUser.query(api.files_transfer_status.list_items, {
				membershipId: f.db.membershipId,
				runId: started._yay.runId,
				state: "conflict",
				paginationOpts: { cursor: null, numItems: 16 },
			});
			const item = page!.page[0]!;
			expect(
				await f.asUser.mutation(api.files_transfer.resolve_conflicts, {
					membershipId: f.db.membershipId,
					runId: started._yay.runId,
					revision: run!.revision,
					choices: [
						{
							itemId: item.itemId,
							choice: "replace",
							reviewedTarget: item.conflict!.target!,
							reviewedVersion: item.conflict!.version,
						},
					],
					applyToRemaining: { file: null, folder: null },
				}),
			).toEqual({ _yay: null });
		}
		progress(run, "start plain chunk Move");
		await f.t.mutation(internal.files_transfer.advance, { runId: started._yay.runId });
	}
}

type Move = Awaited<ReturnType<typeof start_move>>;

async function drive_to(
	f: Fixture,
	move: Move,
	workPhase: "sides" | "publish" | "finish_sides" | "finish_nodes" | "complete",
) {
	const progress = test_progress_guard();
	while (true) {
		const cohort = (await f.t.run((ctx) => ctx.db.get("files_move_cohorts", move.cohortId)))!;
		if (cohort.workPhase === workPhase) return cohort;
		if (cohort.phase === "complete") throw new Error(`Move ended before ${workPhase}: ${cohort.errorCode}`);
		progress(cohort, `plain chunk Move ${workPhase}`);
		const job = (await f.t.run((ctx) => ctx.db.system.get(cohort.runJob!.id)))!;
		await f.t.action(internal.files_move_run.run, {
			...(job.args[0] as FunctionArgs<typeof internal.files_move_run.run>),
			mode: "step",
		});
	}
}

async function saved_search(
	f: Fixture,
	clause:
		| FunctionArgs<typeof api.files_nodes.search_saved>["clause"]
		| { kind: "metadata"; plan: files_metadata_SearchPlan },
	folderPath?: string,
	member = { asUser: f.asUser, membershipId: f.db.membershipId },
) {
	// The custom-field search reads both saved streams itself.
	if (clause.kind === "metadata") {
		const found = await search_saved_metadata_all({
			asWho: member.asUser,
			membershipId: member.membershipId,
			plan: clause.plan,
			folderPath,
		});
		return found.map((row) => {
			if (row.kind === "problem") throw new Error(row.message);
			return { nodeId: row.nodeId, path: row.path };
		});
	}
	const view = await f.t.run((ctx) => files_saved_placement_db_get_view(ctx.db, f.db));
	const streams: files_SavedStream[] = [{ kind: "normal", generation: view.generation }];
	if (view.cohortId && view.view)
		streams.push({
			kind: "cohort",
			generation: view.generation,
			cohortId: view.cohortId,
			view: view.view,
		});
	const rows = new Map<string, { nodeId: string; path: string }>();
	for (const savedStream of streams) {
		let cursor: string | null = null;
		do {
			const page: FunctionReturnType<typeof api.files_nodes.search_saved> = await member.asUser.query(
				api.files_nodes.search_saved,
				{
					membershipId: member.membershipId,
					savedStream,
					clause,
					folderPath,
					paginationOpts: { cursor, numItems: 16 },
				},
			);
			for (const row of page.page) {
				if (row.kind === "problem") throw new Error(row.message);
				rows.set(row.nodeId, { nodeId: row.nodeId, path: row.path });
			}
			cursor = page.isDone ? null : page.continueCursor;
		} while (cursor !== null);
	}
	return [...rows.values()];
}

async function assert_reads(f: Fixture, path: string) {
	const content = await f.t.query(internal.files_nodes.read_file_content_from_chunks, {
		organizationId: f.db.organizationId,
		workspaceId: f.db.workspaceId,
		userId: f.db.userId,
		subject: { kind: "user", userId: f.db.userId, plugin: null },
		path,
		committedOnly: true,
		mode: { kind: "full", maxBytes: text.length + 100 },
	});
	expect(content).toMatchObject({ target: { kind: "saved", id: f.nodeId }, content: text });
	const matches = await f.t.query(internal.files_nodes.match_plain_text_file_lines, {
		organizationId: f.db.organizationId,
		workspaceId: f.db.workspaceId,
		userId: f.db.userId,
		target: { kind: "saved", id: f.nodeId },
		pattern: "movechunkneedle",
		ignoreCase: false,
		fixedStrings: true,
		invert: false,
	});
	expect(matches).toMatchObject({ target: { kind: "saved", id: f.nodeId }, selectedCount: 12, scanTruncated: false });
	expect(await saved_search(f, { kind: "content", text: "movechunkneedle" })).toEqual([{ nodeId: f.nodeId, path }]);
	const rows = [];
	let cursor: string | null = null;
	do {
		const page: FunctionReturnType<typeof internal.files_nodes.text_search_files> = await f.t.query(
			internal.files_nodes.text_search_files,
			{
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				userId: f.db.userId,
				subject: { kind: "user" as const, userId: f.db.userId, plugin: null },
				query: "movechunkneedle",
				numItems: 16,
				cursor,
			},
		);
		expect(page.retrySmaller).toBe(false);
		rows.push(...page.items);
		cursor = page.isDone ? null : page.continueCursor;
	} while (cursor !== null);
	expect(new Set(rows.map((row) => row.path))).toEqual(new Set([path]));
	expect(rows.every((row) => row.target.kind === "saved" && row.target.id === f.nodeId)).toBe(true);
}

async function assert_reused(f: Fixture, original: Awaited<ReturnType<typeof chunks>>) {
	const current = await chunks(f);
	expect(current.map((row) => row._id).sort(), "pure Move keeps original plain chunk IDs").toEqual(
		original.map((row) => row._id).sort(),
	);
	expect(
		current.every((row) => row.moveView === undefined),
		"pure Move leaves original chunks untagged",
	).toBe(true);
	const exact = await f.t.run((ctx) =>
		files_saved_content_collect(files_saved_content_db_text_chunks(ctx.db, { ...f.db, nodeId: f.nodeId })),
	);
	expect(exact.map((row) => row.textChunk).join("")).toBe(text);
}

async function finish(f: Fixture, move: Move) {
	await test_finish_transfer_run(f.asUser, move.runId);
	await test_finish_saved_scope_jobs(f.t);
	expect(
		await f.t.run((ctx) =>
			ctx.db
				.query("files_pending_overlay_jobs")
				.withIndex("by_kind_key", (q) => q.eq("kind", "saved_scope").eq("key", f.nodeId))
				.unique(),
		),
	).toBeNull();
}

async function add_member(f: Fixture, name: string, role: "viewer" | "member" = "viewer") {
	const member = await f.t.run(async (ctx) => {
		const userId = await ctx.db.insert("users", { clerkUserId: `plain-${name}` });
		const membershipId = await ctx.db.insert("organizations_workspaces_users", {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			userId,
			active: true,
			pendingOrganizationRemoval: false,
			updatedAt: Date.now(),
			displayName: "",
			sortDisplayName: "",
		});
		await access_control_db_ensure_role_assignment(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			userId,
			role,
			now: Date.now(),
		});
		return { userId, membershipId };
	});
	return { ...member, asUser: f.t.withIdentity({ issuer: "https://clerk.test", external_id: member.userId }) };
}

describe("Move unchanged plain chunks", () => {
	test("serves before and after paths without copying chunk payloads", async () => {
		const f = await fixture();
		const original = await chunks(f);
		expect(original.length, "the supported writer makes more than one chunk page").toBeGreaterThan(8);
		const version = await f.t.run(async (ctx) =>
			files_nodes_db_get_content_version(ctx, (await ctx.db.get("files_nodes", f.nodeId))!),
		);
		const owner = await add_member(f, "draft-owner", "member");
		const batch = await owner.asUser.mutation(api.files_pending_updates.create_file_pending_update_operation_batch, {
			membershipId: owner.membershipId,
			target: { kind: "saved", id: f.nodeId },
			expectedPendingContentVersion: (await owner.asUser.run((ctx) => ctx.db.get("files_nodes", f.nodeId)))!
				.pendingContentVersion,
		});
		if (batch._nay) throw new Error(batch._nay.message);
		for (const role of ["staged", "unstaged"] as const)
			expect(
				await owner.asUser.mutation(api.files_pending_updates.stage_file_pending_update_text_input, {
					membershipId: owner.membershipId,
					operationBatchId: batch._yay.operationBatchId,
					role,
					text: "privatebranchneedle",
				}),
			).toEqual({ _yay: null });
		const draft = await owner.asUser.action(api.ai_chat.upsert_file_pending_update, {
			membershipId: owner.membershipId,
			target: { kind: "saved", id: f.nodeId },
			operationBatchId: batch._yay.operationBatchId,
		});
		if (draft._nay) throw new Error(draft._nay.message);
		expect(
			await f.asUser.mutation(api.files_share_links.set_node_share_link, {
				membershipId: f.db.membershipId,
				nodeId: f.nodeId,
				enabled: true,
			}),
		).toEqual({ _yay: null });
		const token = (await f.asUser.query(api.files_sharing.get_node_share_state, {
			membershipId: f.db.membershipId,
			nodeId: f.nodeId,
		}))!.link!.token;
		expect(
			await f.t.query(api.files_share_links.get_share_link_view, { token }),
			"the original public token works",
		).not.toBeNull();
		let transactions = 0;
		let chunkWrites = 0;
		let writtenDocs = 0;
		test_spy_handler(advance, async (handler, ctx, args) => {
			const before = (await ctx.db.get(
				"files_move_cohorts",
				(args as { cohortId: Id<"files_move_cohorts"> }).cohortId,
			))!;
			const patch = vi.spyOn(ctx.db, "patch");
			const insert = vi.spyOn(ctx.db, "insert");
			try {
				const result = await handler(ctx, args);
				if (before.publishedAt === null) {
					transactions++;
					writtenDocs += (await ctx.meta.getTransactionMetrics()).documentsWritten.used;
					chunkWrites += patch.mock.calls.filter(
						([table, id]) => table === "files_plain_text_chunks" && original.some((row) => row._id === id),
					).length;
					chunkWrites += insert.mock.calls.filter(
						([table, row]) =>
							table === "files_plain_text_chunks" && "sourceKind" in row && row.sourceKind === "committed",
					).length;
				}
				return result;
			} finally {
				patch.mockRestore();
				insert.mockRestore();
			}
		});
		const move = await start_move(f);
		await drive_to(f, move, "publish");
		console.info(
			"Plain chunk Move publication work",
			JSON.stringify({ transactions, writtenDocs, chunkWrites, chunks: original.length }),
		);
		await assert_reused(f, original);
		expect(chunkWrites, "Move writes no reused committed plain chunks before publication").toBe(0);
		await assert_reads(f, "/source/note.txt");
		expect(
			await saved_search(
				f,
				{ kind: "metadata", plan: { op: "eq", fieldPath: "metadata.marker", value: "yes" } },
				"/source",
			),
		).toEqual([{ nodeId: f.nodeId, path: "/source/note.txt" }]);
		await drive_to(f, move, "finish_sides");
		await assert_reads(f, "/target/source/note.txt");
		await expect(
			saved_search(f, { kind: "metadata", plan: { op: "eq", fieldPath: "metadata.marker", value: "yes" } }, "/source"),
		).rejects.toThrow("Folder not found");
		expect(
			await saved_search(
				f,
				{ kind: "metadata", plan: { op: "eq", fieldPath: "metadata.marker", value: "yes" } },
				"/target/source",
			),
		).toEqual([{ nodeId: f.nodeId, path: "/target/source/note.txt" }]);
		expect(
			await f.t.query(api.files_share_links.get_share_link_view, { token }),
			"reparented public token ends at publication",
		).toBeNull();
		expect(
			(await f.asUser.query(api.files_sharing.get_node_share_state, {
				membershipId: f.db.membershipId,
				nodeId: f.nodeId,
			}))!.link,
			"the share dialog shows the ended link as off before cleanup removes it",
		).toBeNull();
		await drive_to(f, move, "finish_nodes");
		await assert_reused(f, original);
		await finish(f, move);
		await assert_reused(f, original);
		await assert_reads(f, "/target/source/note.txt");
		expect(
			await f.t.run(async (ctx) =>
				files_nodes_db_get_content_version(ctx, (await ctx.db.get("files_nodes", f.nodeId))!),
			),
		).toEqual(version);
		expect(await saved_search(f, { kind: "content", text: "privatebranchneedle" })).toEqual([]);
		expect(
			await owner.asUser.query(internal.files_nodes.read_file_content_from_chunks, {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				userId: owner.userId,
				subject: { kind: "user", userId: owner.userId, plugin: null },
				path: "/target/source/note.txt",
				overlayUserId: owner.userId,
				mode: { kind: "full", maxBytes: 100 },
			}),
		).toMatchObject({ target: { kind: "saved", id: f.nodeId }, content: "privatebranchneedle" });
		console.info(
			"Plain chunk Move work",
			JSON.stringify({ transactions, writtenDocs, chunkWrites, chunks: original.length }),
		);
	}, 120_000);

	test("replacement still stages changed archive membership", async () => {
		const f = await fixture();
		const replacedId = await test_create_saved_text_file(f.t, {
			membershipId: f.db.membershipId,
			path: "/target/note.txt",
			textContent: text,
		});
		const original = await chunks(f);
		const replacedChunks = await chunks(f, replacedId);
		const move = await start_move(f, f.nodeId, f.targetId, true);
		await drive_to(f, move, "publish");
		await assert_reused(f, original);
		const staged = await chunks(f, replacedId);
		const marks = await f.t.run((ctx) =>
			ctx.db
				.query("files_view_marks")
				.withIndex("by_cohort_table", (q) => q.eq("cohortId", move.cohortId).eq("rowTable", "files_plain_text_chunks"))
				.collect(),
		);
		expect(marks.map((mark) => mark.rowId).sort(), "every staged search row has a mark").toEqual(
			staged.map((row) => row._id).sort(),
		);
		expect(staged.filter((row) => row.moveView?.view === "before")).toHaveLength(replacedChunks.length);
		expect(staged.filter((row) => row.moveView?.view === "after")).toHaveLength(replacedChunks.length);
		expect(
			staged
				.filter((row) => row.moveView?.view === "after")
				.every((row) => row.archiveOperationId?.endsWith(`-${move.cohortId}`)),
			"changed archive membership gets search chunks for the after view",
		).toBe(true);
		await finish(f, move);
		const archived = await chunks(f, replacedId);
		expect(await f.t.run((ctx) => ctx.db.query("files_view_marks").first())).toBeNull();
		expect(archived).toHaveLength(replacedChunks.length);
		expect(
			archived.every((row) => row.moveView === undefined && row.archiveOperationId?.endsWith(`-${move.cohortId}`)),
		).toBe(true);
		await assert_reused(f, original);
		await assert_reads(f, "/target/note.txt");
	}, 120_000);

	test.each([false, true])(
		"Stop after publication=%s keeps shared chunks",
		async (published) => {
			const f = await fixture();
			const original = await chunks(f);
			const move = await start_move(f);
			await drive_to(f, move, published ? "finish_sides" : "publish");
			expect(
				await f.asUser.mutation(api.files_transfer.stop, {
					membershipId: f.db.membershipId,
					runId: move.runId,
				}),
			).toEqual({ _yay: null });
			await finish(f, move);
			expect(await f.t.run((ctx) => ctx.db.query("files_view_marks").first())).toBeNull();
			await assert_reused(f, original);
			await assert_reads(f, published ? "/target/source/note.txt" : "/source/note.txt");
		},
		120_000,
	);

	test("consecutive Moves show the current path without a search chunk repair", async () => {
		const f = await fixture();
		const original = await chunks(f);
		const first = await start_move(f);
		await drive_to(f, first, "complete");
		await f.t.mutation(internal.files_transfer.settle_cohort, { cohortId: first.cohortId });
		await f.t.mutation(internal.files_transfer.advance, { runId: first.runId });
		expect(await f.t.run((ctx) => ctx.db.get("activities", first.activityId))).toMatchObject({ status: "succeeded" });
		const cache = await f.t.run((ctx) =>
			ctx.db
				.query("files_pending_overlay_jobs")
				.withIndex("by_kind_key", (q) => q.eq("kind", "saved_scope").eq("key", f.nodeId))
				.unique(),
		);
		expect(cache, "the Move finishes without a search chunk repair").toBeNull();
		await assert_reads(f, "/target/source/note.txt");
		const second = await start_move(f, f.sourceId, "root");
		await drive_to(f, second, "complete");
		await finish(f, first);
		await finish(f, second);
		await assert_reused(f, original);
		await assert_reads(f, "/source/note.txt");
	}, 120_000);

	test("leaves a separately archived child's chunks as they were", async () => {
		const f = await fixture();
		expect(
			(
				await f.asUser.mutation(api.files_nodes.archive_nodes, {
					membershipId: f.db.membershipId,
					nodeIds: [f.nodeId],
				})
			)._nay,
		).toBeUndefined();
		await test_finish_saved_scope_jobs(f.t);
		const original = await chunks(f);
		expect(original[0]!.archiveOperationId).toBeDefined();
		// The Move does not take the Trash child along, so it has no metadata pages to pause for.
		const moved = await test_move_nodes(f.t, f.asUser, {
			membershipId: f.db.membershipId,
			itemIds: [f.sourceId],
			targetParentId: f.targetId,
		});
		expect(moved._nay).toBeUndefined();
		await test_finish_saved_scope_jobs(f.t);
		expect(await chunks(f), "the Trash child's chunks keep every field").toEqual(original);
		expect(await saved_search(f, { kind: "content", text: "movechunkneedle" })).toEqual([]);
		expect(
			(
				await f.asUser.mutation(api.files_nodes.unarchive_nodes, {
					membershipId: f.db.membershipId,
					nodeIds: [f.nodeId],
				})
			)._nay,
		).toBeUndefined();
		await test_finish_saved_scope_jobs(f.t);
		await assert_reads(f, "/target/source/note.txt");
	}, 120_000);

	test("spaces check a pending move to General again after removal", async () => {
		const f = await fixture(true);
		const member = await add_member(f, "draft-author", "member");
		const membershipId = member.membershipId;
		const set = (level: "write" | null) =>
			f.asUser.mutation(api.files_sharing.set_space_member, {
				membershipId: f.db.membershipId,
				nodeId: f.sourceId,
				userId: member.userId,
				level,
			});
		expect(await set("write")).toEqual({ _yay: null });
		const target = { kind: "saved" as const, id: f.nodeId };
		const proposed = await f.t.mutation(internal.files_pending_updates.upsert_file_pending_move_in_db, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			userId: member.userId,
			target,
			destParent: { kind: "root" },
			destName: "note.txt",
		});
		if (proposed._nay) throw new Error(proposed._nay.message);
		const read = () => member.asUser.query(api.files_pending_target.get_file_pending_update, { membershipId, target });
		const draft = await read();
		if (!draft) throw new Error("Missing proposal");
		expect(await set(null)).toEqual({ _yay: null });
		expect(await read()).toBeNull();
		const save = await test_save_file_pending_update(member.asUser, {
			membershipId,
			target,
			pendingUpdateId: draft._id,
			reviewedRevision: draft.revision,
		});
		expect(save._nay?.message).toBe("This draft cannot be saved here");
		expect(await f.t.run((ctx) => ctx.db.get("files_nodes", f.nodeId))).toMatchObject({
			path: "/source/note.txt",
			restrictedScopeNodeId: f.sourceId,
		});
	}, 120_000);

	test("spaces show a locked root in General name search", async () => {
		const f = await fixture(true);
		const member = await add_member(f, "finder");
		const result = await member.asUser.query(api.files_nodes.search_saved, {
			membershipId: member.membershipId,
			clause: { kind: "name", text: "source" },
			paginationOpts: { cursor: null, numItems: 10 },
		});
		expect(result.page).toMatchObject([{ nodeId: f.sourceId, locked: true }]);
		expect(await saved_search(f, { kind: "name", text: "source" })).toEqual([{ nodeId: f.sourceId, path: "/source" }]);
	});

	test("spaces require a new Move review when membership changes before publication", async () => {
		const f = await fixture(true);
		const member = await add_member(f, "reader");
		const set = (level: "read" | null) =>
			f.asUser.mutation(api.files_sharing.set_space_member, {
				membershipId: f.db.membershipId,
				nodeId: f.sourceId,
				userId: member.userId,
				level,
			});
		expect(await set("read")).toEqual({ _yay: null });
		const move = await start_move(f, f.nodeId);
		await drive_to(f, move, "publish");
		expect(await set(null)).toEqual({ _yay: null });
		await finish(f, move);
		expect(await f.t.run((ctx) => ctx.db.get("files_move_cohorts", move.cohortId))).toMatchObject({
			visibleView: "before",
			errorCode: "needs_review",
		});
	}, 120_000);

	test("spaces change name and content search at Move publication", async () => {
		const f = await fixture(true);
		const readers = [await add_member(f, "losing"), await add_member(f, "gaining")];
		for (const [index, nodeId] of [f.sourceId, f.targetId].entries()) {
			expect(
				await f.asUser.mutation(api.files_sharing.set_space_member, {
					membershipId: f.db.membershipId,
					nodeId,
					userId: readers[index]!.userId,
					level: "read",
				}),
			).toEqual({ _yay: null });
		}
		const read = (index: number) =>
			readers[index]!.asUser.query(api.files_tree.get_file_node_for_membership, {
				membershipId: readers[index]!.membershipId,
				fileNodeId: f.nodeId,
			});
		const content = { kind: "content" as const, text: "movechunkneedle" };
		const name = { kind: "name" as const, text: "note" };
		expect(await read(0)).not.toBeNull();
		expect(await read(1)).toBeNull();
		for (const clause of [content, name]) {
			expect(await saved_search(f, clause, "/source", readers[0]!)).toEqual([{ nodeId: f.nodeId, path: "/source/note.txt" }]);
			expect(await saved_search(f, clause, undefined, readers[0]!)).toEqual([]);
		}
		const move = await start_move(f, f.nodeId);
		await drive_to(f, move, "publish");
		expect(await read(0)).not.toBeNull();
		expect(await read(1)).toBeNull();
		await drive_to(f, move, "finish_sides");
		expect(await read(0), "old scope reader loses access at publication").toBeNull();
		expect(await read(1)).toMatchObject({ path: "/target/note.txt" });
		for (const clause of [content, name]) {
			expect(await saved_search(f, clause, "/source", readers[0]!)).toEqual([]);
			expect(await saved_search(f, clause, "/target", readers[1]!)).toEqual([{ nodeId: f.nodeId, path: "/target/note.txt" }]);
		}
		await finish(f, move);
		expect((await chunks(f)).map((row) => row.restrictedScopeNodeId)).toEqual(
			expect.arrayContaining([f.targetId]),
		);
		expect(await saved_search(f, content, "/target", readers[1]!)).toHaveLength(1);
	}, 120_000);

	test("spaces count only the reader's current grants and the owner's roots", async () => {
		const f = await fixture(true);
		const viewer = await add_member(f, "spaces-directory");
		const paginationOpts = { cursor: null, numItems: 1 };
		const exact = (folderPath?: string) =>
			f.asUser.query(api.files_nodes.search_saved, {
				membershipId: f.db.membershipId,
				clause: { kind: "exact_name", text: "note.txt" },
				folderPath,
				paginationOpts,
			});
		expect((await exact()).page).toEqual([]);
		expect((await exact("/source")).page).toMatchObject([{ nodeId: f.nodeId }]);
		const repeated = await f.asUser.query(api.files_nodes.search_saved, {
			membershipId: f.db.membershipId,
			clause: { kind: "content", text: "movechunkneedle" },
			folderPath: "/source",
			paginationOpts: { cursor: null, numItems: 10 },
		});
		expect(repeated.page).toHaveLength(1);
		expect(repeated).toMatchObject({ rawHits: 10 });
		const ownerPage = await f.asUser.query(api.files_tree.list_my_spaces, {
			membershipId: f.db.membershipId,
			paginationOpts,
		});
		expect(ownerPage).toMatchObject({ general: true, total: 3, isDone: false });
		const list = () =>
			viewer.asUser.query(api.files_tree.list_my_spaces, {
				membershipId: viewer.membershipId,
				paginationOpts,
			});
		const set = (level: "write" | "read" | null) =>
			f.asUser.mutation(api.files_sharing.set_space_member, {
				membershipId: f.db.membershipId,
				nodeId: f.sourceId,
				userId: viewer.userId,
				level,
			});
		expect(await list()).toMatchObject({ general: true, total: 1, page: [] });
		for (const level of ["read", "write"] as const) {
			expect(await set(level)).toEqual({ _yay: null });
			expect(await list()).toMatchObject({ total: 2, page: [{ _id: f.sourceId }], isDone: true });
		}
		expect(await set(null)).toEqual({ _yay: null });
		expect(await list()).toMatchObject({ total: 1, page: [] });
	});

	test("spaces refuse edits by viewers and revoke reads, searches and saves", async () => {
		const f = await fixture(true);
		const viewer = await add_member(f, "viewer", "member");
		await f.t.run((ctx) => test_mocks_fill_db_with.plan(ctx, { userId: viewer.userId, plan: "Pay As You Go" }));
		expect(
			await f.asUser.mutation(api.files_nodes_content.set_file_non_collaborative, {
				membershipId: f.db.membershipId,
				nodeId: f.nodeId,
				acknowledgeDropCollaborativeHistory: true,
			}),
		).toHaveProperty("_yay");
		const membershipId = viewer.membershipId;
		const set = (level: "read" | "write" | null) =>
			f.asUser.mutation(api.files_sharing.set_space_member, {
				membershipId: f.db.membershipId,
				nodeId: f.sourceId,
				userId: viewer.userId,
				level,
			});
		const read = () => viewer.asUser.query(api.files_tree.get_file_node_for_membership, { membershipId, fileNodeId: f.nodeId });
		const save = () => viewer.asUser.action(api.files_nodes_content.replace_file_content, {
			membershipId,
			nodeId: f.nodeId,
			requestId: crypto.randomUUID(),
			text: "updated content",
		});
		expect(await read()).toBeNull();
		expect(await set("read")).toEqual({ _yay: null });
		expect(await read()).toMatchObject({ _id: f.nodeId });
		expect((await save())._nay?.message).toBe("Permission denied");
		expect(await set("write")).toEqual({ _yay: null });
		expect((await save())._nay).toBeUndefined();
		expect(await set(null)).toEqual({ _yay: null });
		expect(await read()).toBeNull();
		for (const kind of ["name", "content"] as const) {
			const result = await viewer.asUser.query(api.files_nodes.search_saved, {
				membershipId,
				clause: { kind, text: kind === "name" ? "note" : "updated" },
				folderPath: "/source",
				paginationOpts: { cursor: null, numItems: 10 },
			});
			expect(result.page).toEqual([{ kind: "problem", message: "Folder not found" }]);
		}
		expect((await save())._nay?.message).toBe("Permission denied");
		expect(await set("read")).toEqual({ _yay: null });
		expect(await read()).not.toBeNull();
		for (const active of [false, true]) {
			await f.t.run(async (ctx) => {
				await ctx.db.patch("organizations_workspaces_users", membershipId, { active });
				const membership = (await ctx.db.get("organizations_workspaces_users", membershipId))!;
				await organizations_membership_lifetimes_db_record(ctx, [{ membership, active }]);
			});
			expect(await read(), "a prior lifetime cannot reopen a space").toBeNull();
			if (active) {
				expect(
					await viewer.asUser.query(api.files_tree.list_my_spaces, {
						membershipId,
						paginationOpts: { cursor: null, numItems: 20 },
					}),
				).toMatchObject({ total: 1, page: [] });
			}
		}
	}, 120_000);

	test("spaces keep one manager when two remove each other", async () => {
		const f = await fixture(true);
		const managers = [await add_member(f, "first"), await add_member(f, "second")];
		for (const manager of managers) {
			expect(await f.asUser.mutation(api.files_sharing.set_space_member, {
				membershipId: f.db.membershipId,
				nodeId: f.sourceId,
				userId: manager.userId,
				level: "manage",
			})).toEqual({ _yay: null });
		}
		const duplicate = await f.asUser.mutation(api.files_sharing.set_space_member, {
			membershipId: f.db.membershipId,
			nodeId: f.sourceId,
			userId: managers[0]!.userId,
			level: "read",
			addOnly: true,
		});
		expect(duplicate._nay?.message).toBe("This person already has access. Change their level in the member list.");
		const results = await Promise.all(managers.map((manager, i) =>
			manager.asUser.mutation(api.files_sharing.set_space_member, {
				membershipId: manager.membershipId,
				nodeId: f.sourceId,
				userId: managers[1 - i]!.userId,
				level: null,
			}),
		));
		expect(results.filter((result) => !result._nay)).toHaveLength(1);
		const members = await f.asUser.query(api.files_sharing.list_space_members, {
			membershipId: f.db.membershipId,
			nodeId: f.sourceId,
			paginationOpts: { cursor: null, numItems: 10 },
		});
		expect(members.page.map((member) => member.level)).toEqual(["manage"]);
		expect((await test_move_nodes(f.t, f.asUser, {
			membershipId: f.db.membershipId,
			itemIds: [f.sourceId],
			targetParentId: f.targetId,
		}))._nay).toBeDefined();
	}, 120_000);
});

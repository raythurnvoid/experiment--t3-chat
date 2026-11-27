import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { files_db_insert_pending_update } from "../server/files.ts";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { data_deletion_db_request } from "./data_deletion_requests.ts";
import {
	archive,
	fixture,
	purge,
	purge_job,
	run_to_end,
	seed_tree,
	type Fixture,
} from "./files_archive_runs.setup.test.ts";
import { test_mocks_fill_db_with } from "./setup.test.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function copied_draft(f: Fixture, id: Id<"files_nodes">) {
	const { organizationId, workspaceId, userId } = f.db;
	const target = { kind: "saved" as const, id };
	return await f.t.run(async (ctx) => {
		const node = await ctx.db.get("files_nodes", id);
		if (!node) throw Error("Missing saved file");
		const pendingUpdateId = await files_db_insert_pending_update(ctx, {
			organizationId,
			workspaceId,
			userId,
			target,
			revision: 1,
			size: 5,
			updatedAt: Date.now(),
		});
		const scope = {
			organizationId,
			workspaceId,
			userId,
			target,
			pendingUpdateId,
			sourceKind: "pending" as const,
			proposalRevision: 1,
		};
		const text = {
			...scope,
			chunkIndex: 0,
			plainTextChunk: "draft",
			startIndex: 0,
			endIndex: 5,
			lineStart: 1,
			lineEnd: 1,
			chunkFlags: 0,
			hasChunkAbove: false,
			hasChunkBelow: false,
		};
		const field = {
			...scope,
			path: node.path,
			treePath: node.treePath,
			fieldPath: "frontmatter.private",
			docKind: "field" as const,
		};
		const oldText = await ctx.db.insert("files_plain_text_chunks", text);
		const oldField = await ctx.db.insert("files_metadata_docs", field);
		const newText = await ctx.db.insert("files_pending_plain_text_chunks", { ...text, legacyId: oldText });
		const newField = await ctx.db.insert("files_pending_metadata_docs", { ...field, legacyId: oldField });
		return { pendingUpdateId, target, oldText, oldField, newText, newField };
	});
}

function read_copies(f: Fixture, draft: Awaited<ReturnType<typeof copied_draft>>) {
	return f.t.run((ctx) =>
		Promise.all([
			ctx.db.get("files_plain_text_chunks", draft.oldText),
			ctx.db.get("files_metadata_docs", draft.oldField),
			ctx.db.get("files_pending_plain_text_chunks", draft.newText),
			ctx.db.get("files_pending_metadata_docs", draft.newField),
		]),
	);
}

test.each(["file", "workspace"] as const)(
	"%s purge erases a discarded draft while migration is stopped",
	async (scope) => {
		const f = await fixture();
		const db =
			scope === "file"
				? f.db
				: await f.t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "retained" }));
		const other = { ...f, db };
		const victim = (await seed_tree(f, { name: "purge", folderCount: 1, filesPerFolder: 1 })).fileIds[0]!;
		const kept = (await seed_tree(other, { name: "keep", folderCount: 1, filesPerFolder: 1 })).fileIds[0]!;
		const draft = await copied_draft(f, victim);
		const control = await copied_draft(other, kept);
		const controlBefore = await read_copies(other, control);
		const runId = await f.t.run((ctx) =>
			ctx.db.insert("files_draft_split_runs", {
				phase: "prepare",
				pausedAt: null,
				auditedAt: null,
				startedAt: 1,
				step: 4,
				cursor: null,
				rows: 0,
				version: 0,
				auditVersion: 0,
			}),
		);
		const result = await f.asOwner.mutation(api.files_pending_updates.discard_file_pending_update, {
			membershipId: f.db.membershipId,
			target: draft.target,
			pendingUpdateId: draft.pendingUpdateId,
			reviewedRevision: 1,
		});
		if (result._nay) throw Error(result._nay.message);
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", draft.pendingUpdateId))).toBeNull();
		expect((await read_copies(f, draft)).map(Boolean)).toEqual([false, false, true, true]);
		if (scope === "workspace") {
			const requestId = await f.t.run((ctx) =>
				data_deletion_db_request(ctx, {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					userId: f.db.userId,
					scope,
					eligibleAt: Date.now(),
				}),
			);
			let done = false;
			for (let pass = 0; !done && pass < 200; pass++) {
				done = (
					await f.t.mutation(internal.data_deletion.process_workspace_deletion_request, {
						requestId,
						_test_batchSize: 2,
					})
				).done;
			}
			expect(done, "workspace deletion completes without the migration runner").toBe(true);
		} else {
			const archived = await archive(f, [victim]);
			if (archived._nay) throw Error(archived._nay.message);
			if (archived._yay) expect((await run_to_end(f, archived._yay)).activity.status).toBe("succeeded");
			const started = await purge(f, [victim]);
			if (started.runId) {
				const ended = await run_to_end(f, await purge_job(f, started.runId));
				expect(ended.activity.status).toBe("succeeded");
			}
		}
		expect(await f.t.run((ctx) => ctx.db.get("files_nodes", victim))).toBeNull();
		expect(await read_copies(f, draft), "physical deletion erases both stored copies").toEqual([
			null,
			null,
			null,
			null,
		]);
		expect(await read_copies(other, control), "the other file keeps both copies").toEqual(controlBefore);
		expect((await f.t.run((ctx) => ctx.db.get("files_draft_split_runs", runId)))?.step).toBe(4);
	},
);

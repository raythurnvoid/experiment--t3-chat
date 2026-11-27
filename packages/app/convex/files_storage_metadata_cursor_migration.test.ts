import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import { fixture, parent, target } from "./files_pending_overlay.setup.test.ts";
import { files_index_db_request } from "../server/files-index.ts";
import { mock_nodes_content_storage } from "./files_nodes_content.setup.test.ts";
import { test_create_saved_text_file, test_finish_file_index } from "./setup.test.ts";

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

test("cursor cleanup waits for active index runs and a queued Move", async () => {
	mock_nodes_content_storage();
	const f = await fixture();
	const nodeId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/cursor.md" });
	await test_finish_file_index(f.t, nodeId);
	const audit = () =>
		f.t.query(internal.migrations.audit_metadata_index_cursors, { table: "catalog", cursor: null, cutoff: null });
	await f.t.run((ctx) => files_index_db_request(ctx, { nodeId }));
	await f.t.mutation(internal.files_index.start, { nodeId });
	await expect(audit()).rejects.toThrow("Wait for active index runs");
	await test_finish_file_index(f.t, nodeId);
	const move = await f.asU.mutation(api.files_transfer.accept_input, {
		membershipId: f.db.membershipId,
		requestId: "s10-cursor-move",
		kind: "move",
		expectedSourceCount: 2,
		sourceIds: [nodeId],
		targetParentId: "root",
	});
	if (move._nay) throw new Error(move._nay.message);
	const cohorts = await f.t.run((ctx) => ctx.db.query("files_move_cohorts").collect());
	expect(cohorts.every((row) => row.phase === "complete")).toBe(true);
	expect(cohorts.some((row) => row.origin.kind === "transfer" && row.origin.runId === move._yay.runId)).toBe(false);
	await expect(audit()).rejects.toThrow("Wait for active Moves");
	await f.t.run((ctx) => ctx.db.patch("activities", move._yay.activityId, { status: "canceled" }));
	expect(await audit()).toMatchObject({ done: true, old: 0 });
});

test("old scope and place jobs resume their saved metadata page exactly once", async () => {
	const f = await fixture();
	const folder = await f.saved(null, "folder", "folder");
	const node = await f.saved(null, "note.md");
	await f.draft_move(target(node), parent(folder), "note.md");
	await f.settle();
	const place = (await f.overlay(target(node))).place!;
	const keys = ["metadata.z", "metadata.a", "metadata.r", "metadata.b"];
	const scope = { organizationId: node.organizationId, workspaceId: node.workspaceId };
	await f.t.run(async (ctx) => {
		for (const fieldPath of keys)
			await ctx.db.insert("files_metadata_docs", {
				...scope,
				sourceKind: "committed",
				fileNodeId: node._id,
				restrictedScopeNodeId: null,
				docKind: "field",
				fieldPath,
				treePath: "/old.md",
			});
	});
	const first = await f.t.run((ctx) =>
		ctx.db
			.query("files_metadata_docs")
			.withIndex("by_organization_workspace_source_fileNode", (q) =>
				q
					.eq("organizationId", node.organizationId)
					.eq("workspaceId", node.workspaceId)
					.eq("sourceKind", "committed")
					.eq("fileNodeId", node._id)
					.eq("moveView.cohortId", undefined)
					.eq("moveView.view", undefined),
			)
			.paginate({ cursor: null, numItems: 1 }),
	);
	expect(first.isDone).toBe(false);
	const row = first.page[0]!;
	await f.t.run(async (ctx) => {
		await ctx.db.patch("files_metadata_docs", row._id, { treePath: node.treePath });
		await ctx.db.insert("files_pending_place_fields", {
			organizationId: place.organizationId,
			workspaceId: place.workspaceId,
			userId: place.userId,
			target: place.target,
			placeId: place._id,
			docKind: row.docKind,
			fieldPath: row.fieldPath,
			parent: place.parent,
			ownerTreePath: place.ownerTreePath,
			isVisible: place.isVisible,
			accessNodeId: place.accessNodeId,
			fieldsVersion: place.fieldsVersion,
			fieldsRefreshId: "old-refresh",
		});
		for (const kind of ["saved_scope", "saved_places"] as const) {
			const nextAttemptAt = Date.now();
			const args = { kind, key: node._id, nextAttemptAt };
			const scheduledFunctionId = await ctx.scheduler.runAfter(60_000, internal.files_pending_overlay.run_job, args);
			const job = {
				organizationId: f.u.organizationId,
				workspaceId: f.u.workspaceId,
				savedNodeId: node._id,
				key: node._id,
				nextAttemptAt,
				scheduledFunctionId,
				attempts: 0,
			};
			if (kind === "saved_scope")
				await ctx.db.insert("files_pending_overlay_jobs", {
					...job,
					kind,
					cursor: JSON.stringify({ phase: 0, metadataOnly: true, page: first.continueCursor }),
				});
			else
				await ctx.db.insert("files_pending_overlay_jobs", {
					...job,
					kind,
					fieldsChanged: true,
					metadataRevision: 0,
					cursor: JSON.stringify({
						page: null,
						through: place._creationTime,
						isDone: true,
						place: {
							id: place._id,
							phase: "build",
							page: first.continueCursor,
							refreshId: "old-refresh",
							fieldsVersion: place.fieldsVersion,
							metadataRevision: 0,
						},
					}),
				});
		}
	});
	for (const table of ["saved_scope", "saved_places"] as const) {
		const args = { table, cursor: null, cutoff: Date.now() + 60_000 };
		expect((await f.t.query(internal.migrations.audit_metadata_index_cursors, args)).old).toBe(1);
		await f.run_job(table, node._id);
		expect((await f.t.query(internal.migrations.audit_metadata_index_cursors, args)).old).toBe(0);
	}
	await f.run_job("saved_places", node._id);
	const saved = await f.t.run((ctx) => ctx.db.query("files_metadata_docs").collect());
	expect(saved.map((row) => row.treePath)).toEqual(keys.map(() => node.treePath));
	const copied = await f.t.run((ctx) => ctx.db.query("files_pending_place_fields").collect());
	expect(
		copied
			.filter((field) => field.fieldsRefreshId === "old-refresh")
			.map((row) => row.fieldPath)
			.sort(),
	).toEqual(keys.toSorted());
});

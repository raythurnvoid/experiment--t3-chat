import { afterEach, expect, test, vi } from "vitest";
import { Workpool } from "@convex-dev/workpool";
import { api, internal } from "./_generated/api.js";
import { mock_nodes_content_storage } from "./files_nodes_content.setup.test.ts";
import {
	test_convex,
	test_create_saved_text_file,
	test_finish_file_index,
	test_mocks_fill_db_with,
} from "./setup.test.ts";
import { test_create_saved_placement_fixture } from "../server/files-saved-placement.test-fixtures.ts";
import { files_content_heads_db_wrap } from "../server/files-content-heads.ts";
import { files_metadata_preflight_frontmatter, files_metadata_validate_entries } from "../shared/files-metadata.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function finish_fixture_move(f: Awaited<ReturnType<typeof test_create_saved_placement_fixture>>) {
	await f.t.run(async (ctx) => {
		const cohort = await ctx.db.get("files_move_cohorts", f.cohortId);
		if (cohort?.origin.kind !== "transfer") throw new Error("Expected a transfer cohort");
		const runId = cohort.origin.runId;
		const activity = await ctx.db
			.query("activities")
			.withIndex("by_source_id", (q) => q.eq("source.id", runId))
			.unique();
		if (!activity) throw new Error("Expected the Move activity");
		await ctx.db.patch("activities", activity._id, { status: "canceled" });
		await ctx.db.patch("files_move_cohorts", f.cohortId, { phase: "complete" });
	});
}

test("the native cursor probe rolls back each supported boundary and reads one matching row", async ({ task }) => {
	vi.useFakeTimers();
	mock_nodes_content_storage();
	vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("test" as never);
	vi.spyOn(Workpool.prototype, "cancel").mockResolvedValue(undefined as never);
	const f = await test_create_saved_placement_fixture();
	const args = { fileNodeId: f.nodeId, cohortId: f.cohortId };
	expect(files_metadata_validate_entries([{ key: "界".repeat(128), value: false }])._nay).toBeFalsy();
	const ascii = "a".repeat(148);
	expect(files_metadata_preflight_frontmatter("---\n" + ascii + ": 0\n---")._yay?.metadata.fields).toEqual([
		"frontmatter." + ascii,
	]);
	await expect(
		f.t.query(internal.migrations.sample_metadata_page, { ...args, view: "normal", index: "short" }),
	).rejects.toThrow("Wait for active Moves");
	await finish_fixture_move(f);
	await f.t.run(async (ctx) => {
		for (const view of ["normal", "before", "after"] as const) {
			for (let i = 0; i < 3; i++)
				await ctx.db.insert("files_metadata_docs", {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					fileNodeId: f.nodeId,
					sourceKind: "committed",
					restrictedScopeNodeId: null,
					treePath: "/old.txt",
					docKind: "field",
					fieldPath: "metadata.a",
					moveView: view === "normal" ? undefined : { cohortId: f.cohortId, view },
				});
		}
	});
	const counts = () =>
		f.t.run(async (ctx) => [
			(await ctx.db.query("files_nodes").collect()).length,
			(await ctx.db.query("files_metadata_docs").collect()).length,
		]);
	const initial = await counts();
	const measured = [];
	for (const view of ["normal", "before", "after"] as const) {
		for (const index of ["short", "field"] as const) {
			const range = { ...args, view, index };
			expect(await f.t.query(internal.migrations.sample_metadata_page, range)).toMatchObject({
				rows: 1,
				more: true,
				documentsRead: 1,
			});
			for (const key of ["ascii", "unicode", "frontmatter"] as const) {
				let message = "";
				try {
					await f.t.mutation(internal.migrations.preview_metadata_cursor, { ...range, key });
				} catch (error) {
					message = String(error);
				}
				const match = /S10 native preview rolled back (\{[^\n]+?\})/.exec(message);
				expect(match, message).not.toBeNull();
				const proof = JSON.parse(match![1]!);
				expect(proof.fieldBytes).toBe({ ascii: 160, unicode: 393, frontmatter: 456 }[key]);
				expect(proof.keyBytes).toBeLessThan(2500);
				expect(proof.cursorBytes).toBeGreaterThan(0);
				measured.push({ view, index, key, ...proof });
			}
		}
	}
	expect(await counts(), "native size probes must roll back synthetic docs").toEqual(initial);
	Object.assign(task.meta, { measured });
});

test("native pages preserve maximum writer keys and a stored Unicode frontmatter field", async ({ task }) => {
	vi.useFakeTimers();
	mock_nodes_content_storage();
	const t = test_convex({ transactionLimits: true });
	const db = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
	const ascii = "z".repeat(148);
	const unicode = "界".repeat(148);
	const fileNodeId = await test_create_saved_text_file(t, {
		membershipId: db.membershipId,
		path: "/max.md",
		textContent: "---\n" + ascii + ": false\n" + unicode + ": false\n---\nNote",
	});
	await test_finish_file_index(t, fileNodeId);
	const fields = await t.run((ctx) => ctx.db.query("files_metadata_docs").collect());
	expect(fields.map((row) => row.fieldPath)).toEqual(["frontmatter." + ascii, "frontmatter." + ascii]);
	async function measure(fieldPath: string) {
		const audit = await t.query(internal.migrations.audit_metadata_paths, {
			table: "files_metadata_docs",
			cutoff: Date.now() + 60_000,
			cursor: null,
			digest: "",
		});
		expect(audit.maxSavedKeyBytes).toBeLessThan(2500);
		const page = await t.run((ctx) =>
			ctx.db
				.query("files_metadata_docs")
				.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
					q
						.eq("organizationId", db.organizationId)
						.eq("workspaceId", db.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", fileNodeId)
						.eq("moveView.cohortId", undefined)
						.eq("moveView.view", undefined)
						.eq("fieldPath", fieldPath),
				)
				.paginate({ cursor: null, numItems: 1 }),
		);
		expect(page.page).toHaveLength(1);
		expect(page.isDone).toBe(false);
		return {
			fieldBytes: audit.maxFieldBytes,
			keyBytes: audit.maxSavedKeyBytes,
			cursorBytes: new TextEncoder().encode(page.continueCursor).length,
		};
	}
	const frontmatter = await measure("frontmatter." + ascii);
	expect(frontmatter.fieldBytes).toBe(160);
	const property = "界".repeat(128);
	const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
	const set = await asUser.mutation(api.files_metadata.set_entries, {
		membershipId: db.membershipId,
		fileNodeId,
		metadataYaml: property + ": false",
	});
	expect(set).toHaveProperty("_yay");
	await test_finish_file_index(t, fileNodeId);
	const properties = await measure("metadata." + property);
	expect(properties.fieldBytes).toBe(393);
	// Older stored rows can use the full field length even when today's YAML writer skips their key.
	const legacyField = "frontmatter." + unicode;
	await t.run(async (ctx) => {
		for (const { _id, _creationTime, ...row } of fields)
			await ctx.db.insert("files_metadata_docs", { ...row, fieldPath: legacyField, path: "/max.md" });
	});
	const legacy = await measure(legacyField);
	expect(legacy.fieldBytes).toBe(456);
	Object.assign(task.meta, { frontmatter, properties, legacy });
});

test("stripping a saved path preserves the mark used by Move cleanup", async () => {
	vi.useFakeTimers();
	mock_nodes_content_storage();
	const f = await test_create_saved_placement_fixture();
	const view = { cohortId: f.cohortId, view: "before" } as const;
	await finish_fixture_move(f);
	const rowId = await f.t.run(async (ctx) => {
		const { db } = files_content_heads_db_wrap(ctx);
		return await db.insert("files_metadata_docs", {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			sourceKind: "committed",
			fileNodeId: f.nodeId,
			treePath: "/old.txt",
			path: "/old.txt",
			docKind: "field",
			fieldPath: "metadata.marker",
			restrictedScopeNodeId: null,
			moveView: view,
		});
	});
	const mark = () =>
		f.t.run((ctx) =>
			ctx.db
				.query("files_view_marks")
				.withIndex("by_row", (q) => q.eq("rowId", rowId))
				.unique(),
		);
	const before = await mark();
	expect(before).toMatchObject(view);
	await f.t.mutation(internal.migrations.strip_metadata_paths, {
		table: "files_metadata_docs",
		cutoff: Date.now() + 1000,
		cursor: null,
		preview: false,
	});
	expect(await mark()).toEqual(before);
	const cleanup = await f.t.query(internal.files_move_pages.side_cleanup, {
		...view,
		family: "files_metadata_docs",
		cursor: null,
	});
	const source = cleanup.page.find((row) => row._id === rowId);
	expect(source).toMatchObject({ treePath: "/old.txt", moveView: view });
	expect(source).not.toHaveProperty("path");
});

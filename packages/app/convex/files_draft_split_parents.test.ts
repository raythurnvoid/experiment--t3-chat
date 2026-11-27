import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import { fixture, seed_tree, type Fixture } from "./files_archive_runs.setup.test.ts";
import { create_private_text_for_test, mock_pending_updates_storage } from "./files_pending_updates.setup.test.ts";
import { test_save_file_pending_update } from "./setup.test.ts";

beforeEach(() => {
	vi.useFakeTimers();
	mock_pending_updates_storage();
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function prepare(f: Fixture) {
	const id = await f.t.mutation(internal.files_draft_split.begin, {});
	for (let i = 0; i < 100; i++) {
		const run = await f.t.query(internal.files_draft_split.status, {});
		if (!run) throw Error("Missing split run");
		if (run.step === 8) return;
		await f.t.mutation(internal.files_draft_split.page, { id, step: run.step, cursor: run.cursor });
	}
	throw Error("The preparation did not finish");
}

test.each(["exact", "text", "metadata", "valid"] as const)(
	"a nested private owner's %s data checks its published parent",
	async (family) => {
		const f = await fixture();
		const context = { t: f.t, membershipId: f.db.membershipId };
		const parent = await f.t.mutation(internal.files_nodes.create_private_node_by_path, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			userId: f.db.userId,
			path: "/published",
			kind: "folder",
		});
		if (parent._nay || parent._yay.target.kind !== "private" || !parent._yay.pendingUpdateId)
			throw Error("Missing private parent");
		const proposal = await f.t.run((ctx) => ctx.db.get("files_pending_updates", parent._yay.pendingUpdateId!));
		if (!proposal) throw Error("Missing parent proposal");
		const child = await create_private_text_for_test(
			{ path: "/published/nested/file.md", staged: "---\nkey: value\n---\nprivate bytes" },
			context,
		);
		const control = await create_private_text_for_test({ path: "/control.md", staged: "outside" }, context);
		const published = await test_save_file_pending_update(f.asOwner, {
			membershipId: f.db.membershipId,
			target: proposal.target,
			pendingUpdateId: proposal._id,
			reviewedRevision: proposal.revision,
		});
		if (published._nay || published._yay.target.kind !== "saved") throw Error("Expected a published folder");
		const savedId = published._yay.target.id;
		const privateParent = parent._yay.target;
		await f.t.run(async (ctx) => {
			const leaf = await ctx.db.get("files_pending_nodes", child.target.id);
			if (leaf?.parent.kind !== "private") throw Error("Expected a nested private file");
			expect((await ctx.db.get("files_pending_nodes", leaf.parent.id))?.parent).toEqual(privateParent);
			expect((await ctx.db.get("files_nodes", savedId))?.publishedFromPrivateNodeId).toBe(privateParent.id);
			if (family === "valid") return;
			for (const table of ["files_text_chunks", "files_plain_text_chunks"] as const) {
				const docs = await ctx.db
					.query(table)
					.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", child.pendingUpdateId))
					.collect();
				expect(docs.length).toBeGreaterThan(0);
				if (
					(table === "files_text_chunks" && family === "exact") ||
					(table === "files_plain_text_chunks" && family === "text")
				)
					continue;
				for (const doc of docs) {
					if ("textId" in doc) await ctx.db.delete("files_text_bodies", doc.textId);
					await ctx.db.delete(table, doc._id);
				}
			}
			const fields = await ctx.db
				.query("files_metadata_docs")
				.withIndex("by_pendingUpdate", (q) => q.eq("pendingUpdateId", child.pendingUpdateId))
				.collect();
			expect(fields.length).toBeGreaterThan(0);
			if (family !== "metadata") for (const field of fields) await ctx.db.delete("files_metadata_docs", field._id);
		});
		if (family === "valid") {
			await prepare(f);
			expect(
				await f.t.run((ctx) =>
					ctx.db
						.query("files_pending_plain_text_chunks")
						.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", child.pendingUpdateId))
						.first(),
				),
			).toBeTruthy();
			return;
		}
		// An earlier purge removed this saved folder while the private child still existed.
		await f.t.run((ctx) => ctx.db.delete("files_nodes", savedId));
		await expect(prepare(f)).rejects.toThrow(child.target.id);
		await expect(prepare(f)).rejects.toThrow(privateParent.id);
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", child.pendingUpdateId))).toBeTruthy();
		expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", control.pendingUpdateId))).toBeTruthy();
		expect(
			await f.t.run((ctx) =>
				ctx.db
					.query("files_pending_plain_text_chunks")
					.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", child.pendingUpdateId))
					.first(),
			),
		).toBeNull();
		expect(
			await f.t.run((ctx) =>
				ctx.db
					.query("files_pending_metadata_docs")
					.withIndex("by_pendingUpdate", (q) => q.eq("pendingUpdateId", child.pendingUpdateId))
					.first(),
			),
		).toBeNull();
	},
);

test.each([true, false])("a private owner checks that its saved parent exists (%s)", async (exists) => {
	const f = await fixture();
	const { topId } = await seed_tree(f, { name: "saved", folderCount: 0, filesPerFolder: 0 });
	const item = await create_private_text_for_test(
		{ path: "/saved/file.txt", staged: "private bytes" },
		{ t: f.t, membershipId: f.db.membershipId },
	);
	expect((await f.t.run((ctx) => ctx.db.get("files_pending_nodes", item.target.id)))?.parent).toEqual({
		kind: "saved",
		id: topId,
	});
	if (exists) await prepare(f);
	else {
		await f.t.run((ctx) => ctx.db.delete("files_nodes", topId));
		await expect(prepare(f)).rejects.toThrow(topId);
	}
	expect(await f.t.run((ctx) => ctx.db.get("files_pending_updates", item.pendingUpdateId))).toBeTruthy();
});

test("an exact-only orphan blocks preparation until its existing proposal drain finishes", async () => {
	const f = await fixture();
	const item = await create_private_text_for_test(
		{ path: "/gone.txt", staged: "private bytes" },
		{ t: f.t, membershipId: f.db.membershipId },
	);
	const closed = await f.asOwner.mutation(api.files_pending_updates.discard_file_pending_update, {
		membershipId: f.db.membershipId,
		target: item.target,
		pendingUpdateId: item.pendingUpdateId,
		reviewedRevision: item.proposal.revision,
	});
	if (closed._nay) throw Error(closed._nay.message);
	const body = await f.t.run(async (ctx) => {
		const exact = await ctx.db
			.query("files_text_chunks")
			.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", item.pendingUpdateId))
			.first();
		if (!exact) throw Error("Expected an exact page");
		for (const doc of await ctx.db
			.query("files_plain_text_chunks")
			.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", item.pendingUpdateId))
			.collect())
			await ctx.db.delete("files_plain_text_chunks", doc._id);
		for (const doc of await ctx.db
			.query("files_metadata_docs")
			.withIndex("by_pendingUpdate", (q) => q.eq("pendingUpdateId", item.pendingUpdateId))
			.collect())
			await ctx.db.delete("files_metadata_docs", doc._id);
		if (await ctx.db.get("files_pending_updates", item.pendingUpdateId))
			await ctx.db.delete("files_pending_updates", item.pendingUpdateId);
		await ctx.db.delete("files_pending_nodes", item.target.id);
		return exact.textId;
	});
	await expect(prepare(f)).rejects.toThrow(item.pendingUpdateId);
	expect((await f.t.run((ctx) => ctx.db.get("files_text_bodies", body)))?.text).toBe("private bytes");
	await f.t.mutation(internal.files_pending_updates.drain_pending_update_docs, {
		pendingUpdateId: item.pendingUpdateId,
	});
	expect(await f.t.run((ctx) => ctx.db.get("files_text_bodies", body))).toBeNull();
	await prepare(f);
	expect((await f.t.query(internal.files_draft_split.status, {}))?.step).toBe(8);
});

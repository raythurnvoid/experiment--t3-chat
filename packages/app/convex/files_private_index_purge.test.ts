import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import {
	archive,
	fixture,
	purge,
	purge_job,
	run_to_end,
	seed_tree,
	step,
	type Fixture,
} from "./files_archive_runs.setup.test.ts";
import { create_private_text_for_test, mock_pending_updates_storage } from "./files_pending_updates.setup.test.ts";
import { test_save_file_pending_update } from "./setup.test.ts";
import { files_content_heads_db_insert_text_page } from "../server/files-content-heads.ts";

beforeEach(() => {
	vi.useFakeTimers();
	mock_pending_updates_storage();
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function draft(f: Fixture, path: string) {
	const made = await create_private_text_for_test(
		{ path, staged: "---\nprivate: yes\n---\nprivate text\n", metadata: [{ key: "label", value: "private" }] },
		{ t: f.t, membershipId: f.db.membershipId },
	);
	await f.t.run(async (ctx) => {
		const text = await ctx.db
			.query("files_plain_text_chunks")
			.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", made.pendingUpdateId))
			.first();
		const field = await ctx.db
			.query("files_metadata_docs")
			.withIndex("by_pendingUpdate", (q) => q.eq("pendingUpdateId", made.pendingUpdateId))
			.first();
		if (text?.sourceKind !== "pending" || field?.sourceKind !== "pending")
			throw Error("Missing private text or metadata");
		const { _id: textId, _creationTime: textCreated, ...body } = text;
		const { _id: fieldId, _creationTime: fieldCreated, ...meta } = field;
		await ctx.db.insert("files_pending_plain_text_chunks", { ...body, legacyId: textId });
		await ctx.db.insert("files_pending_metadata_docs", { ...meta, legacyId: fieldId });
		// Publish can leave older revisions for its background drain.
		const exact = await ctx.db
			.query("files_text_chunks")
			.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", made.pendingUpdateId))
			.first();
		if (!exact || exact.sourceKind !== "pending") throw Error("Expected a private exact page");
		const { _id: exactId, _creationTime: exactTime, textId: bodyId, ...header } = exact;
		for (let i = 1; i <= 18; i++) {
			await files_content_heads_db_insert_text_page(ctx.db, {
				...header,
				chunkIndex: i,
				proposalRevision: 0,
				textChunk: "old private bytes",
			});
		}
		for (let i = 1; i <= 132; i++) {
			await ctx.db.insert("files_plain_text_chunks", { ...body, chunkIndex: i, proposalRevision: 0 });
			await ctx.db.insert("files_metadata_docs", { ...meta, fieldPath: "frontmatter.old" + i, proposalRevision: 0 });
		}
	});
	return made;
}

async function remaining(f: Fixture, id: Id<"files_pending_updates">) {
	return f.t.run(async (ctx) => {
		const counts = [];
		for (const table of ["files_plain_text_chunks", "files_pending_plain_text_chunks", "files_text_chunks"] as const) {
			const docs = await ctx.db
				.query(table)
				.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", id))
				.collect();
			counts.push(docs.length);
		}
		for (const table of ["files_metadata_docs", "files_pending_metadata_docs"] as const) {
			const docs = await ctx.db
				.query(table)
				.withIndex("by_pendingUpdate", (q) => q.eq("pendingUpdateId", id))
				.collect();
			counts.push(docs.length);
		}
		return counts;
	});
}

test.each(["discard before purge", "purge discards", "publish then purge", "discard worker finishes first"] as const)(
	"%s erases private index data before permanent deletion finishes",
	async (route) => {
		const f = await fixture();
		const tree = await seed_tree(f, { name: "victim", folderCount: 1, filesPerFolder: 0 });
		const item = await draft(f, "/victim/d0/private.md");
		const control = await draft(f, "/keep.md");
		const bodies = await f.t.run(async (ctx) =>
			(
				await ctx.db
					.query("files_text_chunks")
					.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", item.pendingUpdateId))
					.collect()
			).map((page) => page.textId),
		);
		const kept = await remaining(f, control.pendingUpdateId);
		expect(kept.every((n) => n > 0)).toBe(true);
		let victim = tree.topId;
		if (route === "publish then purge") {
			const saved = await test_save_file_pending_update(f.asOwner, {
				membershipId: f.db.membershipId,
				target: item.target,
				pendingUpdateId: item.pendingUpdateId,
				reviewedRevision: item.proposal.revision,
			});
			if (saved._nay || saved._yay.target.kind !== "saved")
				throw Error(saved._nay?.message ?? "Expected a published file");
			victim = saved._yay.target.id;
			expect((await f.t.run((ctx) => ctx.db.get("files_nodes", victim)))?.publishedFromPrivateNodeId).toBe(
				item.target.id,
			);
			expect((await remaining(f, item.pendingUpdateId)).some(Boolean), "Publish left old private index docs").toBe(
				true,
			);
		} else if (route !== "purge discards") {
			const closed = await f.asOwner.mutation(api.files_pending_updates.discard_file_pending_update, {
				membershipId: f.db.membershipId,
				target: item.target,
				pendingUpdateId: item.pendingUpdateId,
				reviewedRevision: item.proposal.revision,
			});
			if (closed._nay) throw Error(closed._nay.message);
			if (route === "discard worker finishes first") {
				for (let i = 0; i < 30; i++) {
					const task = await f.t.run((ctx) =>
						ctx.db
							.query("files_pending_node_cleanup_tasks")
							.withIndex("by_privateNode", (q) => q.eq("privateNodeId", item.target.id))
							.first(),
					);
					if (!task) break;
					vi.setSystemTime(Math.max(Date.now(), task.nextAttemptAt));
					await f.t.mutation(internal.files_pending_nodes.cleanup_discarded_node, { privateNodeId: item.target.id });
				}
				expect(
					(await remaining(f, item.pendingUpdateId)).some(Boolean),
					"private cleanup erases both families before releasing the identity",
				).toBe(false);
			}
		}
		const archived = await archive(f, [victim]);
		if (archived._nay) throw Error(archived._nay.message);
		if (archived._yay) expect((await run_to_end(f, archived._yay)).activity.status).toBe("succeeded");
		const started = await purge(f, [victim]);
		if (started.runId)
			expect((await run_to_end(f, await purge_job(f, started.runId))).activity.status).toBe("succeeded");
		expect(await f.t.run((ctx) => ctx.db.get("files_nodes", victim))).toBeNull();
		expect(
			(await remaining(f, item.pendingUpdateId)).some(Boolean),
			"permanent deletion erases the private target",
		).toBe(false);
		expect(await remaining(f, control.pendingUpdateId)).toEqual(kept);
		expect(
			await f.t.run(async (ctx) =>
				(await Promise.all(bodies.map((id) => ctx.db.get("files_text_bodies", id)))).some(Boolean),
			),
			"permanent deletion removes the exact bodies",
		).toBe(false);
	},
);

test("a published folder erases the child that still names its old private ID", async () => {
	const f = await fixture();
	const owner = await f.t.mutation(internal.files_nodes.create_private_node_by_path, {
		organizationId: f.db.organizationId,
		workspaceId: f.db.workspaceId,
		userId: f.db.userId,
		path: "/published",
		kind: "folder",
	});
	if (owner._nay || owner._yay.target.kind !== "private" || !owner._yay.pendingUpdateId)
		throw Error("Expected a private folder");
	const parent = owner._yay.target;
	const proposal = await f.t.run((ctx) => ctx.db.get("files_pending_updates", owner._yay.pendingUpdateId!));
	if (!proposal) throw Error("Expected a private proposal");
	const child = await draft(f, "/published/inside.md");
	const outside = await draft(f, "/outside.md");
	const kept = await remaining(f, outside.pendingUpdateId);
	const published = await test_save_file_pending_update(f.asOwner, {
		membershipId: f.db.membershipId,
		target: parent,
		pendingUpdateId: proposal._id,
		reviewedRevision: proposal.revision,
	});
	if (published._nay || published._yay.target.kind !== "saved") throw Error("Expected a saved folder");
	const folder = published._yay.target.id;
	expect((await f.t.run((ctx) => ctx.db.get("files_pending_nodes", child.target.id)))?.parent).toEqual(parent);
	const closed = await f.asOwner.mutation(api.files_pending_updates.discard_file_pending_update, {
		membershipId: f.db.membershipId,
		target: child.target,
		pendingUpdateId: child.pendingUpdateId,
		reviewedRevision: child.proposal.revision,
	});
	if (closed._nay) throw Error(closed._nay.message);
	const archived = await archive(f, [folder]);
	if (archived._nay) throw Error(archived._nay.message);
	if (archived._yay) expect((await run_to_end(f, archived._yay)).activity.status).toBe("succeeded");
	const started = await purge(f, [folder]);
	if (started.runId) expect((await run_to_end(f, await purge_job(f, started.runId))).activity.status).toBe("succeeded");
	expect(await f.t.run((ctx) => ctx.db.get("files_nodes", folder))).toBeNull();
	expect(
		(await remaining(f, child.pendingUpdateId)).some(Boolean),
		"purge follows the published parent to its private child",
	).toBe(false);
	expect(await remaining(f, outside.pendingUpdateId)).toEqual(kept);
});

test("purge resumes its folder page after Discard cleanup removes a later child", async () => {
	const f = await fixture();
	const tree = await seed_tree(f, { name: "victim", folderCount: 0, filesPerFolder: 0 });
	const kept = await draft(f, "/outside.md");
	const last = await draft(f, "/victim/zz-last.md");
	const keptBefore = await remaining(f, kept.pendingUpdateId);
	const scope = { organizationId: f.db.organizationId, workspaceId: f.db.workspaceId, userId: f.db.userId };
	for (let i = 0; i < 9; i++) {
		const folder = await f.t.mutation(internal.files_nodes.create_private_node_by_path, {
			...scope,
			path: "/victim/a" + i,
			kind: "folder",
		});
		if (folder._nay || !folder._yay.pendingUpdateId) throw Error("Expected a private folder");
		const proposal = await f.t.run((ctx) => ctx.db.get("files_pending_updates", folder._yay.pendingUpdateId!));
		if (!proposal || proposal.target.kind !== "private") throw Error("Expected private folder proposal");
		const closed = await f.asOwner.mutation(api.files_pending_updates.discard_file_pending_update, {
			membershipId: f.db.membershipId,
			target: proposal.target,
			pendingUpdateId: proposal._id,
			reviewedRevision: proposal.revision,
		});
		if (closed._nay) throw Error(closed._nay.message);
	}
	const removable = await f.t.mutation(internal.files_nodes.create_private_node_by_path, {
		...scope,
		path: "/victim/zy-removed",
		kind: "folder",
	});
	if (removable._nay || !removable._yay.pendingUpdateId || removable._yay.target.kind !== "private")
		throw Error("Expected a private folder");
	const gone = removable._yay.target;
	const goneProposal = await f.t.run((ctx) => ctx.db.get("files_pending_updates", removable._yay.pendingUpdateId!));
	if (!goneProposal) throw Error("Expected a folder proposal");
	await f.t.run(async (ctx) => {
		const row = await ctx.db
			.query("files_metadata_docs")
			.withIndex("by_pendingUpdate", (q) => q.eq("pendingUpdateId", kept.pendingUpdateId))
			.first();
		if (!row || row.sourceKind !== "pending") throw Error("Expected private properties");
		const { _id, _creationTime, ...value } = row;
		const field = {
			...value,
			target: gone,
			pendingUpdateId: goneProposal._id,
			proposalRevision: goneProposal.revision,
			path: "/victim/zy-removed",
			treePath: "/victim/zy-removed/",
		};
		const legacyIdForField = await ctx.db.insert("files_metadata_docs", field);
		await ctx.db.insert("files_pending_metadata_docs", { ...field, legacyId: legacyIdForField });
	});
	const closedLast = await f.asOwner.mutation(api.files_pending_updates.discard_file_pending_update, {
		membershipId: f.db.membershipId,
		target: last.target,
		pendingUpdateId: last.pendingUpdateId,
		reviewedRevision: last.proposal.revision,
	});
	if (closedLast._nay) throw Error(closedLast._nay.message);
	const closedGone = await f.asOwner.mutation(api.files_pending_updates.discard_file_pending_update, {
		membershipId: f.db.membershipId,
		target: gone,
		pendingUpdateId: goneProposal._id,
		reviewedRevision: goneProposal.revision,
	});
	if (closedGone._nay) throw Error(closedGone._nay.message);
	const archived = await archive(f, [tree.topId]);
	if (archived._nay) throw Error(archived._nay.message);
	if (archived._yay) await run_to_end(f, archived._yay);
	const started = await purge(f, [tree.topId]);
	const job = await purge_job(f, started.runId);
	const position = () =>
		f.t.run(async (ctx) =>
			(await ctx.db.query("files_subtree_op_nodes").collect())
				.find((row) => row.nodeId === tree.topId)
				?.privateIndexWalk?.find((frame) => frame.cursor && frame.children === "discarded"),
		);
	for (let i = 0; i < 30 && !(await position()); i++) await step(f, job.runId);
	expect(await position(), "the parent has saved its first page of discarded children").toBeTruthy();
	expect((await remaining(f, goneProposal._id)).some(Boolean), "the later child's properties still exist").toBe(true);
	for (let i = 0; i < 10 && (await f.t.run((ctx) => ctx.db.get("files_pending_nodes", gone.id))); i++) {
		await f.t.mutation(internal.files_pending_nodes.cleanup_discarded_node, { privateNodeId: gone.id });
	}
	expect((await remaining(f, goneProposal._id)).some(Boolean), "cleanup erased the later child's properties").toBe(
		false,
	);
	expect(
		await f.t.run((ctx) => ctx.db.get("files_pending_nodes", gone.id)),
		"the cleanup worker removed the later child",
	).toBeNull();
	expect((await run_to_end(f, job)).activity.status).toBe("succeeded");
	expect((await remaining(f, last.pendingUpdateId)).some(Boolean), "purge resumed past the first eight children").toBe(
		false,
	);
	expect(await remaining(f, kept.pendingUpdateId)).toEqual(keptBefore);
});

test("the bridge waits for an older private drain after its parent identity is gone", async () => {
	const f = await fixture();
	const item = await create_private_text_for_test(
		{ path: "/legacy.md", staged: "private bytes" },
		{ t: f.t, membershipId: f.db.membershipId },
	);
	const closed = await f.asOwner.mutation(api.files_pending_updates.discard_file_pending_update, {
		membershipId: f.db.membershipId,
		target: item.target,
		pendingUpdateId: item.pendingUpdateId,
		reviewedRevision: item.proposal.revision,
	});
	if (closed._nay) throw Error(closed._nay.message);
	// The earlier worker could reclaim this identity before its queued index drain ran.
	await f.t.run((ctx) => ctx.db.delete("files_pending_nodes", item.target.id));
	const id = await f.t.mutation(internal.files_draft_split.begin, {});
	await expect(f.t.mutation(internal.files_draft_split.page, { id, step: 0, cursor: null })).rejects.toThrow(
		"Wait for the old draft index cleanup",
	);
	expect(await f.t.run((ctx) => ctx.db.query("files_pending_plain_text_chunks").first())).toBeNull();
	expect(
		await f.t.run((ctx) =>
			ctx.db
				.query("files_plain_text_chunks")
				.withIndex("by_pendingUpdate_chunkIndex", (q) => q.eq("pendingUpdateId", item.pendingUpdateId))
				.first(),
		),
	).toBeTruthy();
});

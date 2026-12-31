import { expect, test } from "vitest";
import type { FunctionReturnType } from "convex/server";
import { api, internal } from "../convex/_generated/api.js";
import { access_control_db_ensure_role_assignment } from "../convex/access_control.ts";
import { reset_rate_limits } from "../convex/files_share_links.setup.test.ts";
import {
	test_convex,
	test_create_saved_text_file,
	test_finish_file_index,
	test_mocks_fill_db_with,
	test_move_nodes,
	test_save_file_pending_update,
} from "../convex/setup.test.ts";
import {
	create_bash_runner,
	drain_scheduled_continuations,
	function_name_of,
	get_private_entry,
	runner_as_user,
} from "./bash.setup.test.ts";

async function fixture() {
	const t = test_convex();
	const owner = await t.run((ctx) =>
		test_mocks_fill_db_with.membership(ctx, { organizationName: "studio", workspaceName: "home" }),
	);
	const { organizationId, workspaceId } = owner;
	const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: owner.userId });
	const userId = await t.run(async (ctx) => {
		const userId = await ctx.db.insert("users", { clerkUserId: "guest" });
		await test_mocks_fill_db_with.membership(ctx, { userId, organizationName: "personal", workspaceName: "home" });
		return userId;
	});
	const membershipId = await t.run((ctx) =>
		ctx.db.insert("organizations_workspaces_users", {
			organizationId,
			workspaceId,
			userId,
			active: true,
			pendingOrganizationRemoval: false,
			updatedAt: Date.now(),
			displayName: "Guest",
			sortDisplayName: "guest",
		}),
	);
	const runner = await create_bash_runner({
		initialCwd: "/home/cloud-usr/w/studio/home",
		shared: { t, seeded: { organizationId, workspaceId, userId, membershipId } },
	});
	const create = async (path: string) => {
		await reset_rate_limits(t, [owner.userId]);
		const created = await asOwner.mutation(api.files_nodes.create_folder_node, {
			membershipId: owner.membershipId,
			parentId: "root",
			path,
			privateSpace: true,
		});
		if (created._nay) throw new Error(created._nay.message);
		return created._yay.nodeId;
	};
	const spaceId = await create("/launch");
	const share = async (level: "write" | null, nodeId = spaceId) => {
		expect(
			await asOwner.mutation(api.files_sharing.set_space_member, {
				membershipId: owner.membershipId,
				nodeId,
				userId,
				level,
			}),
		).toEqual({ _yay: null });
	};
	await share("write");
	const save = async (path: string) => {
		const nodeId = await test_create_saved_text_file(t, {
			membershipId: owner.membershipId,
			path,
			textContent: "projectnote",
		});
		await test_finish_file_index(t, nodeId);
		return nodeId;
	};
	const nodeId = await save("/launch/projectnote.txt");
	return { t, runner, asOwner, owner, userId, membershipId, nodeId, spaceId, create, share, save };
}

test("guest chat finds saved and draft files only in its spaces and loses access without losing bytes", async () => {
	const { runner, t, membershipId, share, save, spaceId } = await fixture();
	await save("/projectnote.txt");
	const write = await runner.run({ command: "echo projectnote > launch/projectnote-draft.txt" });
	expect(write.metadata.exitCode, write.stderr).toBe(0);
	const draft = await get_private_entry(runner, "/launch/projectnote-draft.txt");
	const subject = { kind: "user" as const, userId: runner.seeded.userId, plugin: null };
	const search = (space: typeof spaceId | null, savedOnly = false) =>
		t.query(internal.files_nodes.text_search_files, {
			organizationId: runner.seeded.organizationId,
			workspaceId: runner.seeded.workspaceId,
			userId: runner.seeded.userId,
			subject,
			query: "projectnote",
			numItems: 10,
			cursor: null,
			spaceId: space,
			savedOnly,
		});
	expect.soft((await search(null)).isDone, "guest cannot start a General stream").toBe(true);
	const savedPaths = (await search(spaceId, true)).items.map((item) => item.path);
	expect.soft(savedPaths, "savedOnly can select a private space").toEqual(["/launch/projectnote.txt"]);
	const list = await runner.run({ command: "ls launch" });
	expect(list.stdout).toContain("projectnote.txt");
	expect(list.stdout).toContain("projectnote-draft.txt");
	for (const command of [
		"find -name projectnote",
		"search -l projectnote",
		"grep -Rl projectnote .",
		"textgrep -R -l projectnote .",
	]) {
		const found = await runner.run({ command });
		expect(found.stdout, command + found.stderr).toContain("/launch/projectnote.txt");
		expect(found.stdout, command).toContain("/launch/projectnote-draft.txt");
		expect(found.stdout, command).not.toContain("/home/projectnote.txt");
	}
	await share(null);
	const hidden = await runner.run({ command: "cat launch/projectnote-draft.txt" });
	expect(hidden.stdout).not.toContain("projectnote\n");
	expect.soft((await search(spaceId)).isDone, "removed guest cannot start even a draft stream").toBe(true);
	expect((await runner.run({ command: "search projectnote" })).stdout).not.toContain("/launch/");
	const saved = await test_save_file_pending_update(runner_as_user(runner), {
		membershipId,
		target: { kind: "private", id: draft.node._id },
		pendingUpdateId: draft.pendingUpdate._id,
		reviewedRevision: draft.pendingUpdate.revision,
	});
	expect(saved._nay).toBeDefined();
	await share("write");
	expect((await runner.run({ command: "cat launch/projectnote-draft.txt" })).stdout).toBe("projectnote\n");
});

test("the agent warns for a full raw window even with one visible file", async () => {
	const { runner } = await fixture();
	const read = runner.runQuery.getMockImplementation()!;
	runner.runQuery.mockImplementation(async (ref, args) => {
		const result = await read(ref, args);
		if (function_name_of(ref) === "files_nodes:text_search_files")
			return { ...(result as FunctionReturnType<typeof internal.files_nodes.text_search_files>), searchedTop: true };
		if (function_name_of(ref) === "files_visible:internal_search_name_saved") {
			const page = result as FunctionReturnType<typeof internal.files_visible.internal_search_name_saved>;
			return { _yay: { ...page._yay, scanned: 1024 } };
		}
		return result;
	});
	for (const command of ["find -name projectnote", "search -l projectnote"]) {
		const result = await runner.run({ command });
		expect(result.stdout).toContain("/launch/projectnote.txt");
		expect
			.soft(result.stderr, command + " warns at the raw limit")
			.toContain("Showing the best matches. Add another word to find more.");
	}
});

test("each space returns its own saved and draft matches once", async () => {
	const { runner, create, share, save } = await fixture();
	const other = await create("/other");
	await share("write", other);
	await save("/other/projectnote.txt");
	for (const space of ["launch", "other"]) {
		const write = await runner.run({ command: `echo projectnote > ${space}/projectnote-draft.txt` });
		expect(write.metadata.exitCode, write.stderr).toBe(0);
	}
	for (const command of ["find -name projectnote", "search -l projectnote"]) {
		const result = await runner.run({ command });
		const paths = result.stdout.trim().split("\n");
		expect
			.soft(
				paths.map((path) => path.split("/").at(-2)),
				command + " groups hits by space",
			)
			.toEqual(["launch", "launch", "other", "other"]);
		expect.soft(new Set(paths).size, command + " includes all four paths").toBe(4);
	}
});

test("a draft move to General stops showing its path when the author becomes a guest", async () => {
	const { runner, owner, t, userId, asOwner } = await fixture();
	await t.run((ctx) =>
		access_control_db_ensure_role_assignment(ctx, {
			organizationId: owner.organizationId,
			workspaceId: owner.workspaceId,
			userId,
			role: "member",
			now: Date.now(),
		}),
	);
	const moved = await runner.run({ command: "mv launch/projectnote.txt proposed.txt" });
	expect(moved.metadata.exitCode, moved.stderr).toBe(0);
	expect((await runner.run({ command: "cat proposed.txt" })).stdout).toContain("projectnote");
	const guest = await asOwner.mutation(api.access_control.create_role, {
		organizationId: owner.organizationId,
		name: "Guest",
		description: "",
		permissions: ["workspace.create"],
	});
	if (guest._nay) throw new Error(guest._nay.message);
	expect(
		await asOwner.mutation(api.access_control.set_user_role, {
			organizationId: owner.organizationId,
			workspaceId: owner.workspaceId,
			userId,
			role: guest._yay.roleId,
		}),
	).toEqual({ _yay: null });
	expect
		.soft((await runner.run({ command: "cat proposed.txt" })).stdout, "General path is hidden")
		.not.toContain("projectnote");
	expect
		.soft((await runner.run({ command: "find -name proposed" })).stdout, "General place is hidden")
		.not.toContain("proposed.txt");
});

test("chat searches 20 spaces per round and checks removal before the next round", async () => {
	const { runner, create, share, save } = await fixture();
	for (let i = 1; i < 20; i++) await share("write", await create("/group" + i));
	const last = await create("/last");
	await share("write", last);
	await save("/last/projectnote.txt");
	const first = await runner.run({ command: "search -l projectnote" });
	expect(first.stderr, "one round stops at 20 spaces").toContain("20 of 21 spaces searched.");
	expect(first.stdout).toContain("/launch/projectnote.txt");
	expect(first.stdout).not.toContain("/last/");
	const next = first.stderr.match(/Next page: (search .+)/u)?.[1];
	if (!next) throw new Error(first.stderr);
	const second = await runner.run({ command: next });
	expect(second.stdout, second.stderr).toContain("/last/projectnote.txt");
	expect(second.stderr).toContain("21 of 21 spaces searched.");
	await share(null, last);
	const removed = await runner.run({ command: next });
	expect(removed.stdout).not.toContain("/last/");
});

test("private moves and saved moves carry draft indexes into the new space", async () => {
	const { t, asOwner, owner, runner, create, share, nodeId } = await fixture();
	const other = await create("/other");
	await share("write", other);
	for (const command of [
		"echo privateword > launch/draft.txt",
		"mv launch/draft.txt other/draft.txt",
		"echo editedword > launch/projectnote.txt",
	]) {
		const result = await runner.run({ command });
		expect(result.metadata.exitCode, command + result.stderr).toBe(0);
	}
	await drain_scheduled_continuations(runner);
	await test_move_nodes(t, asOwner, { membershipId: owner.membershipId, itemIds: [nodeId], targetParentId: other });
	const indexes = await t.run(async (ctx) => ({
		names: await ctx.db.query("files_pending_places").collect(),
		chunks: await ctx.db.query("files_pending_plain_text_chunks").collect(),
	}));
	expect
		.soft(
			indexes.names.map((place) => place.restrictedScopeNodeId),
			"the new draft name follows the private move",
		)
		.toEqual([other]);
	expect
		.soft(
			indexes.chunks.find((chunk) => chunk.plainTextChunk.includes("privateword"))?.restrictedScopeNodeId,
			"private text follows the private move",
		)
		.toBe(other);
	expect
		.soft(
			indexes.chunks.find((chunk) => chunk.plainTextChunk.includes("editedword"))?.restrictedScopeNodeId,
			"draft text follows a saved move",
		)
		.toBe(other);
	expect((await runner.run({ command: "search -l editedword" })).stdout).toContain("/other/projectnote.txt");
});

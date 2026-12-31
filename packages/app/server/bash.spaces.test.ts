import { expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api.js";
import { access_control_db_ensure_role_assignment } from "../convex/access_control.ts";
import { reset_rate_limits } from "../convex/files_share_links.setup.test.ts";
import {
	test_convex,
	test_create_saved_text_file,
	test_finish_file_index,
	test_mocks,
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

async function fixture(generalFiles = 0) {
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
	if (generalFiles) {
		await t.run((ctx) =>
			access_control_db_ensure_role_assignment(ctx, {
				organizationId,
				workspaceId,
				userId,
				role: "member",
				now: Date.now(),
			}),
		);
	}
	const runner = await create_bash_runner({
		initialCwd: "/home/cloud-usr/w/studio/home",
		extraFiles: Array.from({ length: generalFiles }, (_, i) => ({
			path: i === 39 ? "/zzneedle.txt" : "/projectnote-" + i + ".txt",
			content: i === 39 ? "zzneedle" : "projectnote",
			nonCollaborative: true,
		})),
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

function searched_spaces(runner: Awaited<ReturnType<typeof create_bash_runner>>) {
	return runner.runQuery.mock.calls.flatMap(([ref, args]) => {
		const name = function_name_of(ref);
		return name === "files_visible:internal_search_name_saved" || name === "files_nodes:text_search_files"
			? [(args as { spaceId?: string | null }).spaceId]
			: [];
	});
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

test("the agent gives the same warning at 1,024 names or 1,024 hits in one file", async () => {
	const { runner, t, nodeId, spaceId, owner } = await fixture();
	await t.run(async (ctx) => {
		const chunk = await ctx.db.query("files_plain_text_chunks").first();
		if (chunk?.sourceKind !== "committed" || chunk.fileNodeId !== nodeId) throw new Error("Missing file index");
		const { _id, _creationTime, ...hit } = chunk;
		const base = test_mocks.files.base();
		for (let i = 1; i < 1024; i++) {
			await ctx.db.insert("files_plain_text_chunks", { ...hit, chunkIndex: i });
			const name = "projectnote-" + i;
			await ctx.db.insert("files_nodes", {
				...base,
				organizationId: owner.organizationId,
				workspaceId: owner.workspaceId,
				createdBy: owner.userId,
				updatedBy: owner.userId,
				parentId: spaceId,
				restrictedScopeNodeId: spaceId,
				nameSpaceId: spaceId,
				name,
				path: "/launch/" + name,
				treePath: "/launch/" + name + "/",
				pathDepth: 2,
				ancestor1: spaceId,
			});
		}
	});
	for (const first of ["find -name projectnote --limit 100", "search -l projectnote --limit 100"]) {
		let result = await runner.run({ command: first });
		while (!result.stderr.includes("Showing the best matches.")) {
			const next = result.stderr.match(/Next page: ((?:find|search) .+)/u)?.[1];
			if (!next) break;
			result = await runner.run({ command: next });
		}
		if (first.startsWith("search"))
			expect(result.stdout.trim().split("\n")).toEqual([expect.stringContaining("/launch/projectnote.txt")]);
		expect
			.soft(result.stderr, first + " warns at the raw limit")
			.toContain("Showing the best matches. Add another word to find more.");
		expect.soft(result.stderr, first + " has one warning").not.toContain("Only the top 1,024");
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
	for (const command of [
		"find last -name projectnote",
		"search -l --path last projectnote",
		"grep -Rl projectnote last",
		"textgrep -R -l projectnote last",
	]) {
		runner.runQuery.mockClear();
		const result = await runner.run({ command });
		expect.soft(result.stdout, command + result.stderr).toContain("/last/projectnote.txt");
		expect.soft(new Set(searched_spaces(runner)), command + " reads just the requested space").toEqual(new Set([last]));
	}
	const first = await runner.run({ command: "search -l projectnote" });
	expect(first.stderr, "one round stops at 20 spaces").toContain("20 of 21 spaces checked.");
	expect(first.stdout).toContain("/launch/projectnote.txt");
	expect(first.stdout).not.toContain("/last/");
	const next = first.stderr.match(/Next page: (search .+)/u)?.[1];
	if (!next) throw new Error(first.stderr);
	const second = await runner.run({ command: next });
	expect(second.stdout, second.stderr).toContain("/last/projectnote.txt");
	expect(second.stderr).toContain("21 of 21 spaces checked.");
	await share(null, last);
	const removed = await runner.run({ command: next });
	expect(removed.stdout).not.toContain("/last/");
});

test("a full General page leaves the 19 empty spaces for the next command", async () => {
	const { runner, create, share } = await fixture(30);
	await share(null);
	for (let i = 1; i <= 19; i++) await share("write", await create("/group" + i));
	for (const command of ["find -name projectnote --limit 20", "search -l projectnote --limit 20"]) {
		const first = await runner.run({ command });
		const paths = first.stdout.trim().split("\n");
		expect.soft(paths, command + " fills the page").toHaveLength(20);
		expect.soft(first.stderr, command + " counts only visited spaces").toContain("1 of 20 spaces checked.");
		const next = first.stderr.match(/Next page: ((?:find|search) .+)/u)?.[1];
		if (!next) throw new Error(first.stderr);
		const second = await runner.run({ command: next });
		expect.soft(new Set([...paths, ...second.stdout.trim().split("\n")]).size, command + " keeps all hits").toBe(30);
		expect.soft(second.stderr, command + " completes the round").toContain("20 of 20 spaces checked.");
	}
});

test("folder search follows draft Moves of saved files and folders only while both ends are readable", async () => {
	const { runner, create, share, save, spaceId } = await fixture();
	const other = await create("/other");
	await share("write", other);
	await share("write", await create("/unrelated"));
	await save("/launch/sub/projectnote-child.txt");
	for (const command of [
		"mv launch/projectnote.txt other/projectnote-moved.txt",
		"mv launch/sub other/sub",
		"echo projectnote > other/sub/projectnote-draft.txt",
	]) {
		const result = await runner.run({ command });
		expect(result.metadata.exitCode, command + result.stderr).toBe(0);
	}
	const commands = ["find other -name projectnote", "search -l --path other projectnote"];
	for (const command of commands) {
		runner.runQuery.mockClear();
		const result = await runner.run({ command });
		expect(result.stdout, command + result.stderr).toContain("/other/projectnote-moved.txt");
		expect(result.stdout).toContain("/other/sub/projectnote-child.txt");
		expect(result.stdout).toContain("/other/sub/projectnote-draft.txt");
		expect(result.stdout.trim().split("\n")).toHaveLength(3);
		if (command.startsWith("find")) {
			const nested = runner.runQuery.mock.calls.filter(
				([ref, args]) => function_name_of(ref) === "files_visible:internal_search_name_saved" && args.movedIn,
			);
			expect.soft(nested, "only the source opens the moved folder").toHaveLength(1);
		}
		expect
			.soft(new Set(searched_spaces(runner)), command + " searches the two ends")
			.toEqual(new Set([other, spaceId]));
	}
	for (const id of [spaceId, other]) {
		await share(null, id);
		for (const command of commands) {
			expect((await runner.run({ command })).stdout, command).not.toContain("projectnote-");
		}
		await share("write", id);
	}
});

test("40 Moves from General give one hit, an empty Next page with another cursor, then an empty end", async () => {
	const { runner, t } = await fixture(40);
	const sources = Array.from({ length: 40 }, (_, i) => (i === 39 ? "zzneedle.txt" : "projectnote-" + i + ".txt"));
	for (const batch of [sources.slice(0, 20), sources.slice(20)]) {
		const moved = await runner.run({ command: "mv " + batch.join(" ") + " launch/" });
		expect(moved.metadata.exitCode, moved.stderr).toBe(0);
	}
	const places = await t.run((ctx) => ctx.db.query("files_pending_places").collect());
	expect(
		places.filter(
			(p) =>
				p.isVisible && p.target.kind === "saved" && !p.restrictedScopeNodeId && p.ownerTreePath.startsWith("/launch/"),
		),
	).toHaveLength(40);
	for (const command of ["grep -R missingneedle launch", "textgrep -R missingneedle launch"]) {
		const page = await runner.run({ command });
		expect(page.stdout, page.stderr).toContain("Next page: search");
		expect(page.stdout).toContain("Nothing here yet. Search is not finished.");
	}
	for (const command of [
		"search -l --path launch zzneedle",
		"search --path launch zzneedle",
		"find launch -name zzneedle",
	]) {
		const first = await runner.run({ command });
		expect(first.stdout, first.stderr).toContain("/launch/zzneedle.txt");
		const next = first.stderr.match(/Next page: ((?:find|search) .+)/u)?.[1];
		if (!next) throw new Error(first.stderr);
		runner.runQuery.mockClear();
		const second = await runner.run({ command: next });
		if (command.startsWith("search --")) expect(second.stdout).toContain("more pages remain.");
		else expect(second.stdout).toBe("");
		expect(searched_spaces(runner), command + " no hit index read on page two").toEqual([]);
		if (command.startsWith("find")) expect(second.stderr).toContain("Nothing here yet. Search is not finished.");
		if (command.startsWith("search -l")) expect(second.stderr).toContain("more pages remain.");
		const again = second.stderr.match(/Next page: ((?:find|search) .+)/u)?.[1];
		if (!again) throw new Error(second.stderr);
		runner.runQuery.mockClear();
		const third = await runner.run({ command: again });
		expect(third.stdout).not.toContain("/launch/zzneedle.txt");
		expect(searched_spaces(runner), command + " no hit index read on page three").toEqual([]);
		expect(third.stderr).not.toContain("Next page:");
		expect(third.stderr).not.toContain("Search is not finished.");
	}
});

test("find checks all three folder places in each of three spaces, then opens only two", async () => {
	const { runner, save, create, share, spaceId } = await fixture();
	const other = await create("/other");
	const dest = await create("/dest");
	await share("write", other);
	await share("write", dest);
	await save("/launch/sub/projectnote.txt");
	await save("/other/sub2/projectnote.txt");
	for (const command of ["mv launch/sub other/sub2 dest/", "mkdir dest/own"]) {
		const result = await runner.run({ command });
		expect(result.metadata.exitCode, result.stderr).toBe(0);
	}
	runner.runQuery.mockClear();
	const page = await runner.run({ command: "find dest -name projectnote" });
	expect(page.stdout, page.stderr).toContain("/dest/sub/projectnote.txt");
	expect(page.stdout).toContain("/dest/sub2/projectnote.txt");
	const counts = [];
	for (const [i, [ref, args]] of runner.runQuery.mock.calls.entries()) {
		if (function_name_of(ref) !== "files_visible:internal_list_subtree_moved_in_folders") continue;
		const result = await runner.runQuery.mock.results[i]!.value;
		const { decided, rows, done } = result._yay;
		counts.push([args.spaceId, decided, rows.length, done]);
	}
	expect(counts).toEqual([
		[dest, 3, 0, true],
		[spaceId, 3, 1, true],
		[other, 3, 1, true],
	]);
});

test("a source with Moves on both pages opens once and the later source still contributes", async () => {
	const { runner, create, share, save, spaceId } = await fixture(20);
	const other = await create("/other");
	await share("write", other);
	await save("/other/zz-projectnote.txt");
	const sources = Array.from({ length: 20 }, (_, i) => "projectnote-" + i + ".txt");
	const moved = await runner.run({ command: "mv " + sources.join(" ") + " other/zz-projectnote.txt launch/" });
	expect(moved.metadata.exitCode, moved.stderr).toBe(0);
	const first = await runner.run({ command: "search -l --path launch projectnote --limit 50" });
	expect(first.stdout.trim().split("\n"), first.stderr).toHaveLength(21);
	const next = first.stderr.match(/Next page: (search .+)/u)?.[1];
	if (!next) throw new Error(first.stderr);
	runner.runQuery.mockClear();
	const second = await runner.run({ command: next });
	expect(new Set(searched_spaces(runner)), "page two skips General and the folder's own space").toEqual(
		new Set([other]),
	);
	expect(second.stdout.trim().split("\n")).toEqual([expect.stringContaining("/launch/zz-projectnote.txt")]);
	await share(null, spaceId);
	expect((await runner.run({ command: next })).stdout, "the old cursor cannot expose the destination").not.toContain(
		"/launch/",
	);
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

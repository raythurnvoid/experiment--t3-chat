import { R2 } from "@convex-dev/r2";
import { RateLimiter } from "@convex-dev/rate-limiter";
import { Workpool } from "@convex-dev/workpool";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel";
import { test_convex, test_create_saved_text_file, test_mocks_fill_db_with } from "./setup.test.ts";
import {
	ai_chat_context_create,
	ai_chat_context_discover_sources,
	ai_chat_context_read_instructions,
} from "../server/ai-chat-context.ts";
import { files_agent_write_file_text } from "../server/bash-utils.ts";
import { files_content_heads_db_wrap } from "../server/files-content-heads.ts";
import { files_ROOT_ID } from "../shared/files.ts";
import { files_sort_text_key } from "../shared/files-sort.ts";

beforeEach(() => {
	vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("work_context_test" as never);
	vi.spyOn(Workpool.prototype, "cancel").mockResolvedValue(undefined as never);
	const objects = new Map<string, BodyInit>();
	vi.spyOn(R2.prototype, "generateUploadUrl").mockImplementation(async (key) => ({
		key: key!,
		url: `https://r2.test/object?key=${encodeURIComponent(key!)}`,
	}));
	vi.spyOn(R2.prototype, "getUrl").mockImplementation(
		async (key) => `https://r2.test/object?key=${encodeURIComponent(key)}`,
	);
	vi.spyOn(R2.prototype, "syncMetadata").mockResolvedValue(undefined);
	vi.stubGlobal(
		"fetch",
		vi.fn<typeof fetch>(async (input, init) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
			const key = url.searchParams.get("key")!;
			if (init?.method === "PUT") {
				objects.set(key, init.body ?? "");
				return new Response(null);
			}
			const body = objects.get(key);
			return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
		}),
	);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function fixture(personal = false, transactionLimits = false) {
	const t = test_convex({ transactionLimits });
	const db = await t.run((ctx) =>
		test_mocks_fill_db_with.membership(
			ctx,
			personal ? { organizationName: "personal", workspaceName: "home" } : undefined,
		),
	);
	const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
	const thread = await asUser.mutation(api.ai_chat.thread_create, {
		membershipId: db.membershipId,
		clientGeneratedId: "context-write",
		lastMessageAt: Date.now(),
	});
	const captured = await t.mutation(internal.ai_chat_workspaces.capture, {
		membershipId: db.membershipId,
		userId: db.userId,
	});
	if (thread._nay || captured._nay) throw new Error("Expected source chat");
	const workspaces = captured._yay;
	const agentSource = { ...db, threadId: thread._yay.threadId, membershipLifetime: workspaces.membershipLifetime };
	const scope = { source: agentSource };
	async function create(args: { path: string; textContent: string; workspace?: "current" | "personal" }) {
		const { workspace = "current", path, textContent } = args;

		return await test_create_saved_text_file(t, {
			membershipId: workspaces[workspace].membershipId,
			path,
			textContent,
		});
	}

	async function member(read: boolean) {
		const { userId } = await t.run((ctx) =>
			test_mocks_fill_db_with.membership(ctx, {
				organizationName: "personal",
				workspaceName: "home",
			}),
		);
		expect(
			await asUser.mutation(api.organizations.invite_user_to_organization_workspace, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userIdToAdd: userId,
			}),
		).toEqual({ _yay: null });
		const other = await t.run(async (ctx) => {
			const membership = await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_workspace_user_active", (q) =>
					q.eq("workspaceId", db.workspaceId).eq("userId", userId).eq("active", true),
				)
				.first();
			return { userId, membershipId: membership!._id };
		});
		const created = await t
			.withIdentity({ issuer: "https://clerk.test", external_id: other.userId })
			.mutation(api.ai_chat.thread_create, {
				membershipId: other.membershipId,
				clientGeneratedId: "member-context",
				lastMessageAt: Date.now(),
			});
		const capturedOther = await t.mutation(internal.ai_chat_workspaces.capture, {
			userId: other.userId,
			membershipId: other.membershipId,
		});
		if (created._nay || capturedOther._nay) throw new Error("Expected member chat");
		if (!read)
			await t.run(async (ctx) => {
				const assignments = await ctx.db.query("access_control_role_assignments").collect();
				for (const assignment of assignments) {
					if (assignment.userId === other.userId && assignment.organizationId === db.organizationId)
						await ctx.db.delete("access_control_role_assignments", assignment._id);
				}
			});
		return {
			source: {
				...agentSource,
				userId: other.userId,
				membershipId: other.membershipId,
				threadId: created._yay.threadId,
				membershipLifetime: capturedOther._yay.membershipLifetime,
			},
		};
	}

	async function move(args: {
		nodeId: Id<"files_nodes">;
		destParentId: Id<"files_nodes"> | typeof files_ROOT_ID;
		destName: string;
	}) {
		const { nodeId, destParentId, destName } = args;

		const moved = await t.mutation(internal.files_pending_updates.upsert_file_pending_move_in_db, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId: db.userId,
			target: { kind: "saved", id: nodeId },
			destName,
			destParent: destParentId === files_ROOT_ID ? { kind: "root" } : { kind: "saved", id: destParentId },
		});
		if (moved._nay) throw new Error(moved._nay.message);
	}

	async function discover(args: typeof scope) {
		return await t.action((ctx) => ai_chat_context_discover_sources(ctx, args));
	}

	async function system() {
		return await t.action(async (ctx) => {
			const result = await ai_chat_context_create(ctx, scope);
			if (result._nay) throw new Error(result._nay.message);
			return result._yay.system;
		});
	}
	return { t, db, scope, agentSource, create, member, move, discover, system, asUser, captured: workspaces };
}

const skillText = "---\nname: example\ndescription: Saved description\n---\nSKILL_BODY\n";

describe("ai_chat_context_discover_sources", () => {
	test("discovers both roots but no third workspace or another user's home", async () => {
		const f = await fixture();
		const fileId = await f.create({ path: "/.agents/skills/example/SKILL.md", textContent: skillText });
		await f.create({
			path: "/.agents/skills/example/SKILL.md",
			textContent: skillText.replace("Saved description", "Home description"),
			workspace: "personal",
		});
		const third = await f.t.run((ctx) =>
			test_mocks_fill_db_with.membership(ctx, { userId: f.db.userId, organizationName: "third-team" }),
		);
		const other = await f.t.run((ctx) =>
			test_mocks_fill_db_with.membership(ctx, { organizationName: "personal", workspaceName: "home" }),
		);
		// Clone the saved skill's rows to `/.agents/skills/secret/SKILL.md` in each other workspace.
		// Discovery reads paths and access, not the content, and each real Save costs seconds.
		for (const membership of [third, other])
			await f.t.run(async (ctx) => {
				const chain = [(await ctx.db.get("files_nodes", fileId))!];
				while (chain[0]!.parentId !== files_ROOT_ID)
					chain.unshift((await ctx.db.get("files_nodes", chain[0]!.parentId))!);
				let parentId: Id<"files_nodes"> | typeof files_ROOT_ID = files_ROOT_ID;
				for (const { _id, _creationTime, ...node } of chain) {
					const name = node.name === "example" ? "secret" : node.name;
					const path = node.path.replace("/example", "/secret");
					parentId = await ctx.db.insert("files_nodes", {
						...node,
						organizationId: membership.organizationId,
						workspaceId: membership.workspaceId,
						createdBy: membership.userId,
						updatedBy: membership.userId,
						parentId,
						name,
						sortName: files_sort_text_key(name),
						path,
						treePath: node.treePath.replace("/example", "/secret"),
					});
				}
			});
		const found = await f.discover(f.scope);
		expect(found._yay?.workspaces.map((root) => root.workspaceId)).toEqual([
			f.db.workspaceId,
			f.captured.personal.workspaceId,
		]);
		expect(found._yay?.skills).toEqual([
			{ workspace: "current", path: "/.agents/skills/example/SKILL.md" },
			{ workspace: "personal", path: "/.agents/skills/example/SKILL.md" },
		]);
		const system = await f.system();
		expect(system).toContain("Saved description");
		expect(system).toContain("Home description");
		expect(system).not.toMatch(/secret/u);
	}, 60_000);

	test("scans personal home once when it is also current", async () => {
		const f = await fixture(true);
		await f.create({ path: "/.agents/skills/example/SKILL.md", textContent: skillText });
		await f.create({ path: "/AGENTS.md", textContent: "ONE-HOME-RULE" });
		const found = await f.discover(f.scope);
		expect(found._yay?.workspaces).toHaveLength(1);
		expect(found._yay?.skills).toEqual([{ workspace: "current", path: "/.agents/skills/example/SKILL.md" }]);
		expect((await f.system()).match(/ONE-HOME-RULE/gu)).toHaveLength(1);
	});

	test("refuses old source access to home after removal and re-invitation", async () => {
		vi.spyOn(RateLimiter.prototype, "limit").mockResolvedValue({ ok: true, retryAfter: 0 });
		const f = await fixture();
		const other = await f.member(true);
		const home = await f.t.query(internal.ai_chat_workspaces.resolve, { ...other, workspace: "personal" });
		if (home._nay) throw new Error(home._nay.message);
		await test_create_saved_text_file(f.t, {
			membershipId: home._yay.membershipId,
			path: "/.agents/skills/example/SKILL.md",
			textContent: skillText,
		});
		expect((await f.discover(other))._yay?.skills).toContainEqual({
			workspace: "personal",
			path: "/.agents/skills/example/SKILL.md",
		});
		expect(
			await f.asUser.mutation(api.organizations.remove_user_from_organization, {
				organizationId: f.db.organizationId,
				userIdToRemove: other.source.userId,
			}),
		).toEqual({ _yay: null });
		expect((await f.discover(other))._nay?.name).toBe("unavailable");
		expect(
			await f.asUser.mutation(api.organizations.invite_user_to_organization_workspace, {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				userIdToAdd: other.source.userId,
			}),
		).toEqual({ _yay: null });
		expect((await f.discover(other))._nay?.name).toBe("unavailable");
	});

	test("reads one SKILL.md path per skill folder, and caps the folders across both roots", async () => {
		const f = await fixture();
		const folderIds: Id<"files_nodes">[] = [];
		for (const workspace of ["current", "personal"] as const) {
			const skillId = await f.create({
				path: "/.agents/skills/z-late/SKILL.md",
				textContent: "---\nname: z-late\ndescription: Late\n---\n",
				workspace,
			});
			// Clone its folder as `example` with 201 noise files, more than the 4 catalog pages of 50 could list.
			// Discovery reads paths, not their content, and each real Save costs seconds.
			await f.t.run(async (ctx) => {
				const { _id, _creationTime, ...file } = (await ctx.db.get("files_nodes", skillId))!;
				const {
					_id: _folderId,
					_creationTime: _folderCreationTime,
					...folder
				} = (await ctx.db.get("files_nodes", file.parentId as Id<"files_nodes">))!;
				const parentId = await ctx.db.insert("files_nodes", {
					...folder,
					name: "example",
					sortName: files_sort_text_key("example"),
					path: "/.agents/skills/example",
					treePath: "/.agents/skills/example/",
				});
				folderIds.push(parentId);
				for (let index = 0; index < 201; index++) {
					const name = `noise-${String(index).padStart(4, "0")}.md`;
					const path = `/.agents/skills/example/${name}`;
					await ctx.db.insert("files_nodes", {
						...file,
						parentId,
						name,
						sortName: files_sort_text_key(name),
						path,
						treePath: path,
					});
				}
			});
		}
		// Files inside a skill folder cost nothing: each folder costs one exact path read.
		const found = await f.discover(f.scope);
		expect(found._yay?.skills).toEqual([
			{ workspace: "current", path: "/.agents/skills/z-late/SKILL.md" },
			{ workspace: "personal", path: "/.agents/skills/z-late/SKILL.md" },
		]);
		expect(found._yay?.warning).toBeUndefined();

		// 4 pages of 50 folders: 200 more folders in the current root leave the catalog incomplete.
		await f.t.run(async (ctx) => {
			const { _id, _creationTime, ...fields } = (await ctx.db.get("files_nodes", folderIds[0]!))!;
			for (let index = 0; index < 200; index++) {
				const name = `folder-${String(index).padStart(4, "0")}`;
				const path = `/.agents/skills/${name}`;
				await ctx.db.insert("files_nodes", { ...fields, name, path, treePath: `${path}/` });
			}
		});
		const capped = await f.discover(f.scope);
		expect(capped._yay?.skills).toEqual([{ workspace: "personal", path: "/.agents/skills/z-late/SKILL.md" }]);
		expect(capped._yay?.warning).toContain("incomplete");
	}, 120_000);

	test("discovers exact skill paths without scanning nested instructions or resources", async () => {
		const f = await fixture();
		const skillId = await f.create({ path: "/.agents/skills/example/SKILL.md", textContent: skillText });
		// Clone it as `/elsewhere/SKILL.md`: discovery reads paths, not content, and each real Save costs seconds.
		await f.t.run(async (ctx) => {
			const { _id, _creationTime, ...file } = (await ctx.db.get("files_nodes", skillId))!;
			const {
				_id: _folderId,
				_creationTime: _folderCreationTime,
				...folder
			} = (await ctx.db.get("files_nodes", file.parentId as Id<"files_nodes">))!;
			const parentId = await ctx.db.insert("files_nodes", {
				...folder,
				parentId: files_ROOT_ID,
				name: "elsewhere",
				sortName: files_sort_text_key("elsewhere"),
				path: "/elsewhere",
				treePath: "/elsewhere/",
				pathDepth: 1,
			});
			const path = "/elsewhere/SKILL.md";
			await ctx.db.insert("files_nodes", { ...file, parentId, path, treePath: path, pathDepth: 2 });
		});
		await f.create({ path: "/.agents/skills/example/references/details.md", textContent: "RESOURCE_BODY" });
		await f.create({ path: "/invoices/AGENTS.md", textContent: "SIBLING_BODY" });
		expect((await f.discover(f.scope))._yay?.skills).toEqual([
			{ workspace: "current", path: "/.agents/skills/example/SKILL.md" },
		]);
		expect(await f.system()).toContain("Saved description");
		expect(await f.system()).not.toMatch(/SKILL_BODY|RESOURCE_BODY|SIBLING_BODY/u);
	});

	test("finds an ordinary file renamed to SKILL.md before save", async () => {
		const f = await fixture();
		const nodeId = await f.create({ path: "/.agents/skills/example/draft.md", textContent: skillText });
		const node = await f.t.run((ctx) => ctx.db.get("files_nodes", nodeId));
		await f.move({ nodeId, destParentId: node!.parentId, destName: "SKILL.md" });
		expect((await f.discover(f.scope))._yay?.skills).toEqual([
			{ workspace: "current", path: "/.agents/skills/example/SKILL.md" },
		]);
		expect(await f.system()).toContain("Saved description");
	});

	test("projects skills when their parent folder moves into the catalog", async () => {
		const f = await fixture();
		const nodeId = await f.create({ path: "/outside/example/SKILL.md", textContent: skillText });
		const anchor = await f.create({ path: "/.agents/skills/anchor.txt", textContent: "anchor" });
		const [node, root] = await f.t.run(async (ctx) =>
			Promise.all([ctx.db.get("files_nodes", nodeId), ctx.db.get("files_nodes", anchor)]),
		);
		await f.move({ nodeId: node!.parentId as Id<"files_nodes">, destParentId: root!.parentId, destName: "example" });
		expect((await f.discover(f.scope))._yay?.skills).toEqual([
			{ workspace: "current", path: "/.agents/skills/example/SKILL.md" },
		]);
		expect(await f.system()).toContain("Saved description");
	});

	test("hides pending deletes and does not apply another user's pending move", async () => {
		const f = await fixture();
		const nodeId = await f.create({ path: "/.agents/skills/example/SKILL.md", textContent: skillText });
		await f.move({ nodeId, destParentId: files_ROOT_ID, destName: "other.md" });
		expect((await f.discover(f.scope))._yay?.skills).toEqual([]);
		const second = await f.member(true);
		expect((await f.discover(second))._yay?.skills).toEqual([
			{ workspace: "current", path: "/.agents/skills/example/SKILL.md" },
		]);
		await f.t.run(async (ctx) => {
			const pending = await ctx.db.query("files_pending_updates").first();
			await ctx.db.patch("files_pending_updates", pending!._id, {
				pendingMove: undefined,
				pendingArchive: {
					fromPath: "/.agents/skills/example/SKILL.md",
					parentId: (await ctx.db.get("files_nodes", nodeId))!.parentId,
					at: Date.now(),
				},
			});
		});
		expect((await f.discover(f.scope))._yay?.skills).toEqual([]);
	});

	test("a guest gets their home skills and none from team folders they cannot open", async () => {
		const f = await fixture();
		await f.create({ path: "/.agents/skills/example/SKILL.md", textContent: skillText });
		const guest = await f.member(false);
		const home = await f.t.run(async (ctx) =>
			(await ctx.db.query("organizations_workspaces_users").collect()).find(
				(membership) => membership.userId === guest.source.userId && membership.workspaceId !== f.db.workspaceId,
			),
		);
		await test_create_saved_text_file(f.t, {
			membershipId: home!._id,
			path: "/.agents/skills/mine/SKILL.md",
			textContent: skillText,
		});

		const found = await f.discover(guest);
		// The locked team folder has no skills for the guest, so the catalog is complete.
		expect(found._yay).toMatchObject({ skills: [{ workspace: "personal", path: "/.agents/skills/mine/SKILL.md" }] });
		expect(found._yay?.warning).toBeUndefined();
	});

	test("a guest gets no plugin skills", async () => {
		const f = await fixture();
		const guest = await f.member(false);
		const skill = { name: "triage", path: "dist/skills/triage/SKILL.md", description: "Plugin triage" };
		await f.t.run(async (ctx) => {
			const now = Date.now();
			const { organizationId, workspaceId, userId } = f.db;
			const pluginVersionId = await ctx.db.insert("plugins_versions", {
				name: "tracker",
				displayName: "tracker",
				version: "1.0.0",
				description: "",
				reviewStatus: "passed",
				reviewId: null,
				isLatest: true,
				artifactHash: "hash",
				sourceRepositoryUrl: "https://github.test/acme/tracker",
				sourceOwner: "acme",
				sourceRepo: "tracker",
				sourceCommitSha: "sha",
				manifestR2Key: "manifest",
				backendEntrypointFile: null,
				configuration: null,
				mounts: [],
				events: [],
				pages: [],
				fileViews: [],
				capabilities: ["agent.skills.contribute"],
				outboundOrigins: [],
				uiOutboundOrigins: [],
				mcpServers: [],
				mcpServersFingerprint: "mcp-servers-hash",
				skills: [skill],
				files: [],
				sourceStatus: "ready",
				sourceLastError: null,
				createdBy: userId,
				updatedAt: now,
				secrets: [],
				endpoints: [],
				userWritableCollections: null,
			});
			await ctx.db.insert("plugins_workspace_installations", {
				serviceAccountId: await ctx.db.insert("access_control_service_accounts", {
					organizationId,
					workspaceId,
					name: "tracker",
					createdBy: userId,
					createdAt: now,
					updatedAt: now,
					revokedAt: null,
				}),
				organizationId,
				workspaceId,
				pluginVersionId,
				pluginName: "tracker",
				status: "enabled",
				managementAccess: "selected",
				configurationYaml: null,
				acceptedCapabilities: ["agent.skills.contribute"],
				capabilitiesAcceptedAt: now,
				acceptedOutboundOrigins: [],
				acceptedUiOutboundOrigins: [],
				acceptedMcpServersFingerprint: "mcp-servers-hash",
				acceptedSkillNames: [skill.name],
				outboundOriginsAcceptedAt: now,
				installedBy: userId,
				updatedBy: userId,
				updatedAt: now,
			});
		});

		// The owner gets the skill. The guest has no workspace read, so it gets no plugins.
		expect((await f.discover(f.scope))._yay?.pluginSkills).toEqual([{ pluginName: "tracker", ...skill }]);
		expect((await f.discover(guest))._yay?.pluginSkills).toEqual([]);
	});

	test("refuses other memberships", async () => {
		const f = await fixture();
		const second = await f.member(false);
		expect(
			(
				await f.discover({
					source: { ...f.agentSource, userId: second.source.userId },
				})
			)._nay?.name,
		).toBe("unavailable");
	});

	test("does not let an organization owner use another person's chat as the source", async () => {
		const f = await fixture();
		await f.create({ path: "/.agents/skills/example/SKILL.md", textContent: skillText, workspace: "personal" });
		const other = await f.member(true);
		expect((await f.discover(f.scope))._yay?.skills).toHaveLength(1);
		const found = await f.discover({
			source: { ...f.agentSource, threadId: other.source.threadId },
		});
		expect(found._nay?.name).toBe("unavailable");
		expect(found._yay).toBeUndefined();
	});

	test("filters restricted file paths before exposing names or invalid-source warnings", async () => {
		const f = await fixture();
		const exampleId = await f.create({ path: "/.agents/skills/example/SKILL.md", textContent: skillText });
		// Clone it as `/.agents/skills/secret/SKILL.md`: discovery reads paths and access, not content.
		const secret = await f.t.run(async (ctx) => {
			// Give each cloned file its own content head, like a save does.
			ctx = { ...ctx, db: files_content_heads_db_wrap(ctx).db };
			const { _id, _creationTime, ...file } = (await ctx.db.get("files_nodes", exampleId))!;
			const {
				_id: _folderId,
				_creationTime: _folderCreationTime,
				...folder
			} = (await ctx.db.get("files_nodes", file.parentId as Id<"files_nodes">))!;
			const parentId = await ctx.db.insert("files_nodes", {
				...folder,
				name: "secret",
				sortName: files_sort_text_key("secret"),
				path: "/.agents/skills/secret",
				treePath: "/.agents/skills/secret/",
			});
			const path = "/.agents/skills/secret/SKILL.md";
			return await ctx.db.insert("files_nodes", { ...file, parentId, path, treePath: path });
		});
		// Restrict the `secret` folder. The second member is not in it.
		await f.t.run(async (ctx) => {
			const folderId = (await ctx.db.get("files_nodes", secret))!.parentId as Id<"files_nodes">;
			await ctx.db.patch("files_nodes", folderId, {
				restrictedScopeNodeId: folderId,
				isRestrictedScopeRoot: true,
				parentScopeNodeId: null,
			});
			await ctx.db.patch("files_nodes", secret, { restrictedScopeNodeId: folderId });
		});
		const second = await f.member(true);
		const found = await f.discover(second);
		expect(found._yay?.skills).toEqual([{ workspace: "current", path: "/.agents/skills/example/SKILL.md" }]);
		expect(JSON.stringify(found)).not.toContain("secret");
	});

	test("stops on the read budget over a huge hidden catalog instead of failing", async () => {
		const f = await fixture(false, true);
		const secret = await f.create({ path: "/.agents/skills/secret/SKILL.md", textContent: "PRIVATE" });
		const second = await f.member(true);
		const folderId = await f.t.run(async (ctx) => {
			const parentId = (await ctx.db.get("files_nodes", secret))!.parentId as Id<"files_nodes">;
			await ctx.db.patch("files_nodes", parentId, { restrictedScopeNodeId: parentId });
			return parentId;
		});
		// Folders the member cannot read, in batches that fit one transaction. Reading 12,000 of them is
		// about 13 MB, just past the 12 MiB list budget. 9,000 stay under it.
		for (let batch = 0; batch < 4; batch++) {
			await f.t.run(async (ctx) => {
				const { _id, _creationTime, ...fields } = (await ctx.db.get("files_nodes", folderId))!;
				for (let index = batch * 3_000; index < (batch + 1) * 3_000; index++) {
					const name = `hidden-${String(index).padStart(5, "0")}`;
					const path = `/.agents/skills/${name}`;
					await ctx.db.insert("files_nodes", { ...fields, name, path, treePath: `${path}/` });
				}
			});
		}
		const found = await f.discover(second);
		expect(found._yay?.skills).toEqual([]);
		expect(found._yay?.warning).toContain("incomplete");
	}, 300_000);

	test("reports one bounded catalog when more than 100 readable skills exist across both roots", async () => {
		const f = await fixture();
		// 60 + 41 = 101 skills, one past the catalog limit of 100. Save one real skill per root, then
		// clone its folder and SKILL.md rows: discovery reads paths and access, not the content.
		for (const [workspace, count] of [
			["current", 60],
			["personal", 41],
		] as const) {
			const fileId = await f.create({ path: "/.agents/skills/skill-0/SKILL.md", textContent: skillText, workspace });
			await f.t.run(async (ctx) => {
				// Give each cloned file its own content head, like a save does.
				ctx = { ...ctx, db: files_content_heads_db_wrap(ctx).db };
				const { _id, _creationTime, ...file } = (await ctx.db.get("files_nodes", fileId))!;
				const folder = (await ctx.db.get("files_nodes", file.parentId as Id<"files_nodes">))!;
				const { _id: _folderId, _creationTime: _folderCreationTime, ...folderFields } = folder;
				for (let index = 1; index < count; index++) {
					const name = `skill-${index}`;
					const path = `/.agents/skills/${name}`;
					const parentId = await ctx.db.insert("files_nodes", {
						...folderFields,
						name,
						sortName: files_sort_text_key(name),
						path,
						treePath: `${path}/`,
					});
					await ctx.db.insert("files_nodes", {
						...file,
						parentId,
						path: `${path}/SKILL.md`,
						treePath: `${path}/SKILL.md`,
					});
				}
			});
		}
		const found = await f.discover(f.scope);
		expect(found._yay?.skills).toHaveLength(100);
		expect(found._yay?.skills.some((skill) => skill.workspace === "personal")).toBe(true);
		expect(found._yay?.skills.some((skill) => skill.workspace === "current")).toBe(true);
		expect(found._yay?.warning).toContain("incomplete");
	}, 120_000);
});

describe("ai_chat_context_create", () => {
	test("uses pending skill text through the same reader as normal files", async () => {
		const f = await fixture();
		const nodeId = await f.create({ path: "/.agents/skills/example/SKILL.md", textContent: skillText });
		const pendingContentVersion = (await f.t.run((ctx) => ctx.db.get("files_nodes", nodeId)))!.pendingContentVersion;
		const written = await f.t.action((ctx) =>
			files_agent_write_file_text(ctx, {
				agentSource: f.agentSource,
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				userId: f.db.userId,
				target: { kind: "saved", id: nodeId },
				expectedPendingContentVersion: pendingContentVersion,
				unstagedText: skillText.replace("Saved description", "Pending description"),
			}),
		);
		expect(written._nay).toBeUndefined();
		expect(await f.system()).toContain("Pending description");
		expect(await f.system()).not.toContain("Saved description");
	});

	test("includes private skills and root rules before their first save", async () => {
		const f = await fixture();
		for (const [path, unstagedText] of [
			["/.agents/skills/example/SKILL.md", skillText],
			["/AGENTS.md", "PRIVATE-ROOT-RULE"],
		]) {
			const created = await f.t.mutation(internal.files_nodes.create_private_node_by_path, {
				agentSource: f.agentSource,
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				userId: f.db.userId,
				path: path!,
				kind: "file",
			});
			if (created._nay || !created._yay.operationBatchId) throw new Error("Expected a private file batch");
			const written = await f.t.action((ctx) =>
				files_agent_write_file_text(ctx, {
					agentSource: f.agentSource,
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					userId: f.db.userId,
					target: created._yay.target,
					expectedPendingContentVersion: null,
					operationBatchId: created._yay.operationBatchId!,
					unstagedText: unstagedText!,
				}),
			);
			expect(written._nay).toBeUndefined();
		}
		const system = await f.system();
		expect(system).toContain("Saved description");
		expect(system).toContain("PRIVATE-ROOT-RULE");
		expect(await f.t.run((ctx) => ctx.db.query("files_nodes").collect())).toEqual([]);
	});

	test("loads pending root instructions and only current visible ancestors", async () => {
		const f = await fixture();
		const rootId = await f.create({ path: "/AGENTS.md", textContent: "SAVED-ROOT\n" });
		const nestedId = await f.create({ path: "/old/AGENTS.md", textContent: "NESTED-RULE\n" });
		await f.create({ path: "/invoices/AGENTS.md", textContent: "SIBLING-RULE\n" });
		const pendingContentVersion = (await f.t.run((ctx) => ctx.db.get("files_nodes", rootId)))!.pendingContentVersion;
		const written = await f.t.action((ctx) =>
			files_agent_write_file_text(ctx, {
				agentSource: f.agentSource,
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				userId: f.db.userId,
				target: { kind: "saved", id: rootId },
				expectedPendingContentVersion: pendingContentVersion,
				unstagedText: "PENDING-ROOT\n",
			}),
		);
		expect(written._nay).toBeUndefined();
		const nested = await f.t.run((ctx) => ctx.db.get("files_nodes", nestedId));
		await f.move({ nodeId: nested!.parentId as Id<"files_nodes">, destParentId: files_ROOT_ID, destName: "new" });
		const result = await f.t.action(async (ctx) => {
			const created = await ai_chat_context_create(ctx, f.scope);
			if (created._nay) throw new Error(created._nay.message);
			return {
				system: created._yay.system,
				old: await ai_chat_context_read_instructions({
					ctx,
					context: created._yay.context,
					paths: [{ workspace: "current", path: "/old/file.md" }],
				}),
				current: await ai_chat_context_read_instructions({
					ctx,
					context: created._yay.context,
					paths: [{ workspace: "current", path: "/new/file.md" }],
				}),
			};
		});
		expect(result.system).toContain("PENDING-ROOT");
		expect(result.system).not.toMatch(/SAVED-ROOT|NESTED-RULE|SIBLING-RULE/u);
		expect(result.old).toBe("");
		expect(result.current).toContain("NESTED-RULE");
		expect(result.current).toContain("/new/AGENTS.md");
		expect(result.current).not.toContain("SIBLING-RULE");
	});
});

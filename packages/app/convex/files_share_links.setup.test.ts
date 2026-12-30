// Fixtures shared by the files_share_links test files.
import { expect, vi } from "vitest";
import { R2 } from "@convex-dev/r2";
import { api, components } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import {
	test_convex,
	test_create_saved_text_file,
	test_mocks,
	test_mocks_fill_db_with,
	test_run_with_flush,
} from "./setup.test.ts";
import { access_control_db_ensure_role_assignment } from "./access_control.ts";
import { files_subtree_ops_db_start_rebuild } from "./files_subtree_ops_rebuild.ts";
import { files_sort_text_key } from "../shared/files-sort.ts";
import { crypto_random_hex } from "../server/crypto-utils.ts";

// Each test file calls this in `beforeEach`.
export function mock_share_storage() {
	// Keep scheduled subtree op steps from running, so a test can look at a folder while its op runs.
	vi.useFakeTimers();
	vi.spyOn(R2.prototype, "generateUploadUrl").mockImplementation(async (key) => ({
		key: key ?? "test-upload-key",
		url: "https://r2.test/upload",
	}));
	vi.spyOn(R2.prototype, "syncMetadata").mockResolvedValue(undefined);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(null, { status: 200 })),
	);
}

export type TestConvex = ReturnType<typeof test_convex>;

/**
 * An organization owner with one saved Markdown file, plus a second member with the `member` role.
 */
export async function fixture(args: { memberRole?: "member" | "admin" } = {}) {
	const t = test_convex();
	const db = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
	const memberId = await t.run(async (ctx) => {
		const now = Date.now();
		const userId = await ctx.db.insert("users", { clerkUserId: null });
		await ctx.db.insert("organizations_workspaces_users", {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId,
			active: true,
			pendingOrganizationRemoval: false,
			updatedAt: now,
			displayName: "",
			sortDisplayName: "",
		});
		await access_control_db_ensure_role_assignment(ctx, {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			userId,
			role: args.memberRole ?? "member",
			now,
		});
		return userId;
	});
	const memberMembershipId = await t.run(async (ctx) => {
		const membership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_workspace_user_active", (q) => q.eq("workspaceId", db.workspaceId).eq("userId", memberId))
			.first();
		return membership!._id;
	});
	const nodeId = await test_create_saved_text_file(t, {
		membershipId: db.membershipId,
		path: "/doc.md",
		textContent: "Hi",
	});
	return {
		t,
		db,
		nodeId,
		memberId,
		memberMembershipId,
		asOwner: t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId }),
		asMember: t.withIdentity({ issuer: "https://clerk.test", external_id: memberId }),
	};
}

/**
 * Each refused call still costs a rate-limit token, so reset them between calls.
 */
export async function reset_rate_limits(t: TestConvex, userIds: Id<"users">[]) {
	await t.run(async (ctx) => {
		for (const userId of userIds) {
			for (const name of ["files_sharing_write", "files_tree_write", "roles_write"]) {
				await ctx.runMutation(components.rate_limiter.lib.resetRateLimit, { name, key: userId });
			}
		}
	});
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;

/**
 * A plugin installation in the fixture workspace.
 */
export async function insert_installation(f: {
	t: Fixture["t"];
	db: Pick<Fixture["db"], "organizationId" | "workspaceId" | "userId">;
}) {
	const installationId = await f.t.run(async (ctx) =>
		ctx.db.insert("plugins_workspace_installations", {
			serviceAccountId: await ctx.db.insert("access_control_service_accounts", {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				name: "Chat",
				createdBy: f.db.userId,
				createdAt: Date.now(),
				updatedAt: Date.now(),
				revokedAt: null,
			}),
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			pluginVersionId: await ctx.db.insert("plugins_versions", {
				name: "chat",
				displayName: "Chat",
				version: "1.0.0",
				description: "",
				reviewStatus: "passed",
				reviewId: null,
				isLatest: true,
				artifactHash: "hash",
				sourceRepositoryUrl: "https://github.test/acme/chat",
				sourceOwner: "acme",
				sourceRepo: "chat",
				sourceCommitSha: "sha",
				manifestR2Key: "manifest",
				backendEntrypointFile: null,
				configuration: null,
				mounts: [],
				events: [],
				pages: [],
				fileViews: [],
				capabilities: [],
				outboundOrigins: [],
				uiOutboundOrigins: [],
				mcpServers: [],
				mcpServersFingerprint: "mcp-servers-hash",
				skills: [],
				files: [],
				sourceStatus: "ready",
				sourceLastError: null,
				createdBy: f.db.userId,
				updatedAt: Date.now(),
				secrets: [],
				endpoints: [],
				userWritableCollections: null,
			}),
			pluginName: "chat",
			status: "enabled",
			managementAccess: "selected",
			configurationYaml: null,
			acceptedCapabilities: [],
			capabilitiesAcceptedAt: Date.now(),
			acceptedOutboundOrigins: [],
			acceptedUiOutboundOrigins: [],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
			outboundOriginsAcceptedAt: Date.now(),
			installedBy: f.db.userId,
			updatedBy: f.db.userId,
			updatedAt: Date.now(),
		}),
	);
	return installationId;
}

/**
 * A private space of the owner at `path`, with one file `notes.md` inside.
 */
export async function create_space(f: Fixture, path: string) {
	await reset_rate_limits(f.t, [f.db.userId]);
	const created = await f.asOwner.mutation(api.files_nodes.create_folder_node, {
		membershipId: f.db.membershipId,
		parentId: "root",
		path,
		privateSpace: true,
	});
	if (created._nay) throw new Error(created._nay.message);
	const fileId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: `${path}/notes.md` });
	return { fileId, folderId: created._yay.nodeId };
}

/**
 * Start a scope job on a folder and leave it running, like the cleanup of a large Move.
 */
export function start_scope_job(f: Fixture, folderId: Id<"files_nodes">) {
	return f.t.run(async (ctx) =>
		files_subtree_ops_db_start_rebuild(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			userId: f.db.userId,
			membership: null,
			roots: [(await ctx.db.get("files_nodes", folderId))!],
			budget: { nodes: 0, hasPaginated: false },
			deferWalk: true,
			now: Date.now(),
		}),
	);
}

/**
 * Make `/big/zz.md` with `siblingCount` sibling folders. The file sorts after every sibling, so a job
 * step that stops before the last sibling does not reach it.
 */
export async function seed_big_folder(f: Fixture, siblingCount: number) {
	const nodeId = await test_create_saved_text_file(f.t, { membershipId: f.db.membershipId, path: "/big/zz.md" });
	const node = await f.t.run((ctx) => ctx.db.get("files_nodes", nodeId));
	const folderId = node!.parentId as Id<"files_nodes">;
	await f.t.run(async (ctx) => {
		for (let index = 0; index < siblingCount; index++) {
			const name = `f${String(index).padStart(3, "0")}`;
			await ctx.db.insert("files_nodes", {
				...test_mocks.files.base(),
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				createdBy: f.db.userId,
				updatedBy: f.db.userId,
				parentId: folderId,
				name,
				sortName: files_sort_text_key(name),
				path: `/big/${name}`,
				treePath: `/big/${name}/`,
				pathDepth: 2,
			});
		}
	});
	return { nodeId, folderId };
}

export function read_links(t: TestConvex, nodeId: Id<"files_nodes">) {
	return t.run((ctx) =>
		ctx.db
			.query("files_share_links")
			.filter((q) => q.eq(q.field("nodeId"), nodeId))
			.collect(),
	);
}

export async function link_on(f: Fixture, nodeId: Id<"files_nodes">) {
	await reset_rate_limits(f.t, [f.db.userId]);
	expect(
		await f.asOwner.mutation(api.files_share_links.set_node_share_link, {
			membershipId: f.db.membershipId,
			nodeId,
			enabled: true,
		}),
	).toEqual({ _yay: null });
	const [link] = await read_links(f.t, nodeId);
	return link!;
}

/**
 * A live link of `nodeId`, seeded directly. Turning a link on in Sharing also makes the images and
 * videos of the file public, so use this when a test needs them to stay as they are.
 */
export async function insert_link(f: Fixture, nodeId: Id<"files_nodes">) {
	await f.t.run(async (ctx) => {
		const node = (await ctx.db.get("files_nodes", nodeId))!;
		await ctx.db.insert("files_share_links", {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			nodeId,
			token: crypto_random_hex(32),
			restrictedScopeNodeId: node.restrictedScopeNodeId,
			createdBy: f.db.userId,
			createdAt: Date.now(),
		});
	});
	const [link] = await read_links(f.t, nodeId);
	return link!;
}

/**
 * Turn the public flag of a file on or off as the owner.
 */
export async function set_public(f: Fixture, nodeId: Id<"files_nodes">, enabled = true) {
	await reset_rate_limits(f.t, [f.db.userId]);
	const result = await f.asOwner.mutation(api.files_sharing.set_node_public, {
		membershipId: f.db.membershipId,
		nodeId,
		enabled,
	});
	expect(result._nay).toBeUndefined();
	return result._yay!;
}

/**
 * A finished image or video file. Use the normal writer so the file owns its content.
 */
export function insert_media_file(
	f: Fixture,
	args: {
		parentId: Id<"files_nodes"> | "root";
		path: string;
		contentType: string;
		/** Make it public, like the public flag in Sharing. */
		public?: true;
	},
) {
	return test_run_with_flush(f.t, async (ctx) => {
		const name = args.path.split("/").at(-1)!;
		const assetId = await ctx.db.insert("files_r2_assets", {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			kind: "upload",
			r2Bucket: "test",
			r2Key: `test${args.path}`,
			size: 4,
			createdBy: f.db.userId,
			updatedAt: Date.now(),
		});
		const nodeId = await ctx.db.insert("files_nodes", {
			...test_mocks.files.base(),
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			createdBy: f.db.userId,
			updatedBy: f.db.userId,
			parentId: args.parentId,
			kind: "file",
			name,
			sortName: files_sort_text_key(name),
			path: args.path,
			treePath: args.path,
			pathDepth: args.path.split("/").length - 1,
			lowercaseExtension: name.split(".").at(-1)!,
			contentType: args.contentType,
			assetId,
			contentByteSize: 4,
		});
		if (args.public) {
			await ctx.db.patch("files_nodes", nodeId, { isPublic: true });
		}
		return nodeId;
	});
}

/**
 * A restricted folder at the workspace root. Seeded directly, so no restrict job runs.
 */
export function insert_restricted_folder(f: Fixture, name: string) {
	return f.t.run(async (ctx) => {
		const folderId = await ctx.db.insert("files_nodes", {
			...test_mocks.files.base(),
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			createdBy: f.db.userId,
			updatedBy: f.db.userId,
			parentId: "root",
			name,
			sortName: files_sort_text_key(name),
			path: `/${name}`,
			treePath: `/${name}/`,
			pathDepth: 1,
			isRestrictedScopeRoot: true,
		});
		await ctx.db.patch("files_nodes", folderId, { restrictedScopeNodeId: folderId });
		return folderId;
	});
}

export function view_of(f: Fixture, token: string) {
	return f.t.query(api.files_share_links.get_share_link_view, { token });
}

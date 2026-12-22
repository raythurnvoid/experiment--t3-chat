import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { R2 } from "@convex-dev/r2";
import { Workpool } from "@convex-dev/workpool";

import { api, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel";
import {
	access_control_db_ensure_role_assignment,
	access_control_db_set_service_account_grant,
} from "./access_control.ts";
import { files_metadata_db_read_entry } from "./files_metadata.ts";
import { files_nodes_db_create_node_recursively_at_path } from "./files_nodes_create_db.ts";
import {
	accept_through_review_run,
	mock_nodes_content_storage,
	objects,
	prepare_agent_replacement,
} from "./files_nodes_content.setup.test.ts";
import { r2_create_asset_key } from "./r2_assets.ts";
import { r2_confirmed_object_delete, r2_server_side_copy } from "./r2_client.ts";
import { quotas_db_ensure } from "./quotas.ts";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import { plugins_file_grants_db_ensure_pair } from "../server/plugins-file-grants.ts";
import { quotas } from "../shared/quotas.ts";
import { public_api_service_uploads_db_drain_batch } from "./public_api_service_uploads.ts";
import {
	test_convex,
	test_create_saved_text_file,
	test_run_with_flush,
	test_finish_file_index,
	test_finish_index_queue,
	test_finish_archive_jobs,
	test_finish_transfer_run,
	test_db_hold_move_slot,
	test_db_hold_move_source,
	test_fill_saved_file_with_max_chunks,
	test_LIMITS_AT_75_PERCENT,
	test_mocks,
	test_rename_node,
	test_mocks_fill_db_with,
	test_seed_folder_chain,
	test_spy_handler,
} from "./setup.test.ts";
import { billing_PRODUCTS } from "../shared/billing.ts";
import { files_MAX_UPLOADS_BYTES, files_ROOT_ID } from "../server/files.ts";
import { crypto_random_hex, crypto_sha256_hex } from "../server/crypto-utils.ts";
import type { plugins_Capability } from "../shared/plugins.ts";
import { files_sort_text_key } from "../shared/files-sort.ts";
import * as pending_overlay from "../server/files-pending-overlay.ts";
import * as move_reservations from "../server/files-move-reservations.ts";
import * as files_nodes_db from "./files_nodes_db.ts";
import { run as run_move } from "./files_move_run.ts";
import { files_move_content_PAGE_SIZE } from "./files_move_content_db.ts";
import { Result } from "common/errors-as-values-utils.ts";
import {
	files_NAME_MAX_LENGTH,
	files_NEW_FOLDER_DEPTH_MAX,
	files_PATH_MAX_LENGTH,
	files_STORED_PATH_MAX_LENGTH,
} from "../shared/files.ts";

const SEAL_PROCESSING_PATH = "/api/v1/plugins/service-grants/seal-processing";
const CREATE_TARGET_PATH = "/api/v1/files/service-uploads/create-target";
const REMINT_PATH = "/api/v1/files/service-uploads/remint";
const FINALIZE_PATH = "/api/v1/files/service-uploads/finalize";
const DELETE_PATH = "/api/v1/files/service-uploads/delete";
const ARCHIVE_PATH = "/api/v1/files/service-uploads/archive-destination";

/**
 * The secret the seeded registration's hash is made from.
 */
const EXCHANGE_SECRET = "SERVICE_EXCHANGE_SECRET_TEST";

const MIB = 1024 * 1024;

test("forced archive keeps blocked branches, replays its receipt, and pins a partial retry", async () => {
	const t = test_convex();
	const fixture = await seed_installation(t);
	const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
	expect((await write_note({ t, sealed, path: "/meetings/meeting-1/meeting.md" })).status).toBe(200);
	const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: fixture.userId });
	const destination = await t.run(async (ctx) =>
		(await ctx.db.query("files_nodes").collect()).find((node) => node.path === "/meetings/meeting-1")!,
	);
	const blocked = await asUser.mutation(api.files_nodes.create_folder_node, {
		membershipId: fixture.membershipId,
		parentId: destination._id,
		path: "member-folder",
	});
	if (blocked._nay) throw new Error(blocked._nay.message);
	const actorUserId = await t.run(async (ctx) => {
		const userId = await ctx.db.insert("users", { clerkUserId: null });
		await ctx.db.insert("organizations_workspaces_users", {
			organizationId: fixture.organizationId,
			workspaceId: fixture.workspaceId,
			userId,
			active: true,
			pendingOrganizationRemoval: false,
			updatedAt: Date.now(),
			displayName: "",
			sortDisplayName: "",
		});
		await access_control_db_ensure_role_assignment(ctx, { ...fixture, userId, role: "member", now: Date.now() });
		await ctx.db.patch("files_nodes", blocked._yay.nodeId, {
			restrictedScopeNodeId: blocked._yay.nodeId,
			isRestrictedScopeRoot: true,
		});
		return userId;
	});
	const memberGrant = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1", actorUserId });
	const body = { requestId: "partial-1", force: true };
	const response = await call({ t, path: ARCHIVE_PATH, bearer: memberGrant, body });
	expect(response.status, await response.clone().text()).toBe(200);
	const result = await response.json();
	expect(result).toMatchObject({ requestId: "partial-1", archivedNodes: 1, complete: false });
	expect(result.refused).toHaveLength(2);
	expect((await t.run((ctx) => ctx.db.get("files_nodes", destination._id)))?.archiveOperationId).toBeNull();
	expect((await t.run((ctx) => ctx.db.get("files_nodes", blocked._yay.nodeId)))?.archiveOperationId).toBeNull();
	// Its folder stays, so the note is in Trash on its own and the Trash list shows it.
	expect(
		await t.run(async (ctx) => {
			const entries = await ctx.db.query("files_trash_entries").collect();
			return Promise.all(entries.map(async (entry) => (await ctx.db.get("files_nodes", entry.nodeId))?.path));
		}),
	).toEqual(["/meetings/meeting-1/meeting.md"]);
	expect((await read_destination(t, fixture))?.closedEpoch ?? 0).toBe(0);
	expect(await (await call({ t, path: ARCHIVE_PATH, bearer: memberGrant, body })).json()).toEqual(result);

	// A partial retry cannot follow a different folder that now occupies the sealed path.
	await test_rename_node(t, asUser, { membershipId: fixture.membershipId, nodeId: destination._id, path: "moved" });
	const movedReplay = await call({ t, path: ARCHIVE_PATH, bearer: memberGrant, body });
	expect(movedReplay.status).toBe(200);
	expect((await movedReplay.json()).refused).toEqual([
		{ path: null, message: "Permission denied", errorCode: "permission_denied" },
		{ path: null, message: "Permission denied", errorCode: "permission_denied" },
	]);
	const replacement = await asUser.mutation(api.files_nodes.create_folder_node, {
		membershipId: fixture.membershipId,
		parentId: destination.parentId,
		path: "meeting-1",
	});
	if (replacement._nay) throw new Error(replacement._nay.message);
	const retry = await call({
		t,
		path: ARCHIVE_PATH,
		bearer: memberGrant,
		body: { requestId: "partial-2", previousRequestId: "partial-1", force: true },
	});
	expect(retry.status).toBe(409);
	expect((await t.run((ctx) => ctx.db.get("files_nodes", replacement._yay.nodeId)))?.archiveOperationId).toBeNull();
});

// These tests settle deletion jobs explicitly; do not let their scheduled R2 requests run.
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const SERVICE_CAPABILITIES: plugins_Capability[] = [
	"plugin.service.connect",
	"plugin.data.read",
	"plugin.data.write",
	"workspace.files.write",
	"workspace.files.manage-read-only",
];

/**
 * Insert a ready plugin version and one enabled installation directly, the same way
 * `plugins_service.test.ts` does. The publish pipeline is not what these tests exercise.
 */
async function seed_installation(
	t: ReturnType<typeof test_convex>,
	args: {
		acceptedCapabilities?: plugins_Capability[];
		organizationName?: string;
		workspaceName?: string;
		/**
		 * Service uploads are closed to `Free`, so the fixture pays by default. `null` leaves the
		 * payer with no billing state at all.
		 */
		plan?: keyof typeof billing_PRODUCTS | null;
	} = {},
) {
	const installation = await t.run(async (ctx) => {
		const now = Date.now();
		const membership = await test_mocks_fill_db_with.membership(ctx, {
			...(args.organizationName === undefined ? {} : { organizationName: args.organizationName }),
			...(args.workspaceName === undefined ? {} : { workspaceName: args.workspaceName }),
			plan: args.plan,
		});
		const capabilities = args.acceptedCapabilities ?? SERVICE_CAPABILITIES;
		const pluginName = "council";
		const serviceAccountId = await ctx.db.insert("access_control_service_accounts", {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			name: "Council worker",
			createdBy: membership.userId,
			createdAt: now,
			updatedAt: now,
			revokedAt: null,
		});
		await ctx.db.insert("plugins_service_account_bindings", {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			pluginName,
			publisherUserId: membership.userId,
			sourceRepositoryUrl: "https://github.com/bonobo/council-plugin",
			serviceAccountId,
		});
		const accountGrant = await access_control_db_set_service_account_grant(ctx, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			serviceAccountId,
			resource: { kind: "workspace" },
			level: "manage",
		});
		if (accountGrant._nay) {
			throw new Error(accountGrant._nay.message);
		}
		const pluginVersionId = await ctx.db.insert("plugins_versions", {
			name: pluginName,
			displayName: "Council",
			version: "0.1.0",
			description: "Meetings with named transcripts",
			reviewStatus: "passed",
			reviewId: null,
			isLatest: true,
			artifactHash: `sha256:${"a".repeat(64)}`,
			sourceRepositoryUrl: "https://github.com/bonobo/council-plugin",
			sourceOwner: "bonobo",
			sourceRepo: "council-plugin",
			sourceCommitSha: "1234567890abcdef1234567890abcdef12345678",
			manifestR2Key: "plugins/council/manifest.json",
			backendEntrypointFile: null,
			configuration: null,
			mounts: [],
			events: [],
			capabilities,
			pages: [],
			fileViews: [],
			outboundOrigins: [],
			uiOutboundOrigins: [],
			mcpServers: [],
			mcpServersFingerprint: "mcp-servers-hash",
			skills: [],
			files: [],
			sourceStatus: "ready",
			sourceLastError: null,
			createdBy: membership.userId,
			updatedAt: now,
			secrets: [],
			endpoints: [],
			userWritableCollections: null,
		});
		const installationId = await ctx.db.insert("plugins_workspace_installations", {
			serviceAccountId,
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			pluginVersionId,
			pluginName,
			status: "enabled",
			managementAccess: "selected",
			configurationYaml: null,
			acceptedCapabilities: capabilities,
			capabilitiesAcceptedAt: now,
			acceptedOutboundOrigins: [],
			acceptedUiOutboundOrigins: [],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
			outboundOriginsAcceptedAt: now,
			installedBy: membership.userId,
			updatedBy: membership.userId,
			updatedAt: now,
		});
		// The exchange proves the presented service secret against the plugin's registration row.
		await ctx.db.insert("plugins_service_registrations", {
			pluginName,
			exchangeSecretHash: await crypto_sha256_hex(EXCHANGE_SECRET),
			scopes: ["plugin_data:read", "plugin_data:write", "files:write"],
			createdBy: membership.userId,
			updatedAt: now,
		});
		const member = (await ctx.db.get("organizations_workspaces_users", membership.membershipId))!;
		const pair = await plugins_file_grants_db_ensure_pair(ctx, {
			installation: (await ctx.db.get("plugins_workspace_installations", installationId))!,
			membership: member,
			membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, member),
		});
		const consentId = await ctx.db.insert("plugins_file_consents", {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			pairId: pair._id,
			rootNodeId: null,
			requestedLevel: "write",
			appliedLevel: "write",
			open: true,
			revision: 1,
			state: "applied",
			endedReason: null,
			createdAt: now,
			updatedAt: now,
		});
		return {
			...membership,
			pluginVersionId,
			installationId,
			serviceAccountId,
			filePairId: pair._id,
			consentId,
		} as const;
	});

	return installation;
}

async function seed_page_token(args: {
	t: ReturnType<typeof test_convex>;
	fixture: Awaited<ReturnType<typeof seed_installation>>;
	actorUserId?: Id<"users">;
	filePairId?: Id<"plugins_file_pairs">;
}) {
	const { t, fixture, actorUserId = fixture.userId } = args;

	const token = `plu_${crypto_random_hex(32)}`;
	const now = Date.now();
	await t.run(async (ctx) => {
		let filePairId = args.filePairId ?? fixture.filePairId;
		if (args.filePairId === undefined && actorUserId !== fixture.userId) {
			const membership = (await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_active_user_organization_workspace", (q) =>
					q
						.eq("active", true)
						.eq("userId", actorUserId)
						.eq("organizationId", fixture.organizationId)
						.eq("workspaceId", fixture.workspaceId),
				)
				.first())!;
			const pair = await plugins_file_grants_db_ensure_pair(ctx, {
				installation: (await ctx.db.get("plugins_workspace_installations", fixture.installationId))!,
				membership,
				membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, membership),
			});
			filePairId = pair._id;
			await ctx.db.insert("plugins_file_consents", {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				pairId: pair._id,
				rootNodeId: null,
				requestedLevel: "write",
				appliedLevel: "write",
				open: true,
				revision: 1,
				state: "applied",
				endedReason: null,
				createdAt: now,
				updatedAt: now,
			});
		}
		await ctx.db.insert("plugins_ui_sessions", {
			serviceAccountId: fixture.serviceAccountId,
			organizationId: fixture.organizationId,
			workspaceId: fixture.workspaceId,
			installationId: fixture.installationId,
			pluginVersionId: fixture.pluginVersionId,
			userId: actorUserId,
			filePairId,
			tokenHash: await crypto_sha256_hex(token),
			createdAt: now,
			expiresAt: now + 30 * 60 * 1000,
		});
	});
	return token;
}

function service_headers(bearer: string) {
	return {
		"Content-Type": "application/json",
		Authorization: `Bearer ${bearer}`,
		"X-Bonobo-Service-Authorization": `Bearer ${EXCHANGE_SECRET}`,
	};
}

/**
 * Exchange a fresh page token for an interactive grant, failing loudly on refusal.
 */
async function exchange_token(args: {
	t: ReturnType<typeof test_convex>;
	fixture: Awaited<ReturnType<typeof seed_installation>>;
	actorUserId?: Id<"users">;
	filePairId?: Id<"plugins_file_pairs">;
}) {
	const { t, fixture, actorUserId = fixture.userId } = args;

	const pageToken = await seed_page_token({ t, fixture, actorUserId, filePairId: args.filePairId });
	const response = await t.fetch("/api/v1/plugins/service-grants/exchange", {
		method: "POST",
		headers: service_headers(pageToken),
		body: JSON.stringify({}),
	});
	if (response.status !== 200) {
		throw new Error(`Exchange failed with ${response.status}: ${await response.text()}`);
	}
	return ((await response.json()) as { token: string }).token;
}

/**
 * Seal a processing grant for the destination, failing loudly on refusal.
 */
async function seal_token(args: {
	t: ReturnType<typeof test_convex>;
	fixture: Awaited<ReturnType<typeof seed_installation>>;
	destinationPathPrefix?: string;
	actorUserId?: Id<"users">;
	filePairId?: Id<"plugins_file_pairs">;
}) {
	const { t, fixture, destinationPathPrefix = "/meetings", actorUserId = fixture.userId } = args;

	const interactive = await exchange_token({ t, fixture, actorUserId, filePairId: args.filePairId });
	const response = await t.fetch(SEAL_PROCESSING_PATH, {
		method: "POST",
		headers: service_headers(interactive),
		body: JSON.stringify({ destinationPathPrefix }),
	});
	if (response.status !== 200) {
		throw new Error(`Seal failed with ${response.status}: ${await response.text()}`);
	}
	return ((await response.json()) as { token: string }).token;
}

/**
 * The service upload routes are public API routes: bearer only, no service secret header.
 */
async function call(args: { t: ReturnType<typeof test_convex>; path: string; bearer: string; body: unknown }) {
	const { t, path, bearer, body } = args;

	return await t.fetch(path, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
		body: JSON.stringify(body),
	});
}

function target_body(
	args: {
		idempotencyKey?: string;
		targetKey?: string;
		path?: string;
		contentType?: string;
		size?: number;
		readOnly?: boolean;
		nonCollaborative?: boolean;
	} = {},
) {
	return {
		idempotencyKey: args.idempotencyKey ?? "meeting-1",
		targetKey: args.targetKey ?? "recording",
		path: args.path ?? "/meetings/meeting-1/recording.mp4",
		contentType: args.contentType ?? "video/mp4",
		size: args.size ?? 4 * MIB,
		readOnly: args.readOnly ?? false,
		nonCollaborative: args.nonCollaborative ?? false,
	};
}

async function read_quota(t: ReturnType<typeof test_convex>, fixture: Awaited<ReturnType<typeof seed_installation>>) {
	return await t.run(async (ctx) => {
		return await ctx.db
			.query("quotas")
			.withIndex("by_workspace_quotaName", (q) =>
				q.eq("workspaceId", fixture.workspaceId).eq("quotaName", "stored_file_bytes"),
			)
			.first();
	});
}

async function set_quota_used(args: {
	t: ReturnType<typeof test_convex>;
	fixture: Awaited<ReturnType<typeof seed_installation>>;
	usedCount: number;
}) {
	const { t, fixture, usedCount } = args;

	await t.run(async (ctx) => {
		const quotaId = await quotas_db_ensure(ctx, { ...fixture, quotaName: "stored_file_bytes", now: Date.now() });
		await ctx.db.patch("quotas", quotaId, { usedCount });
	});
}

async function read_targets(t: ReturnType<typeof test_convex>) {
	return await t.run(async (ctx) => await ctx.db.query("plugin_service_storage_targets").collect());
}

/**
 * The epoch record of the fixture installation's `/meetings/meeting-1` destination, or `null`.
 */
async function read_destination(
	t: ReturnType<typeof test_convex>,
	fixture: Awaited<ReturnType<typeof seed_installation>>,
) {
	return await t.run(async (ctx) =>
		ctx.db
			.query("plugin_service_storage_destinations")
			.withIndex("by_organization_workspace_installation_destinationPath", (q) =>
				q
					.eq("organizationId", fixture.organizationId)
					.eq("workspaceId", fixture.workspaceId)
					.eq("installationId", fixture.installationId)
					.eq("destinationPath", "/meetings/meeting-1"),
			)
			.first(),
	);
}

/**
 * The fixture payer is anonymous, so every billing charge lands on this snapshot meter.
 */
async function read_meter(t: ReturnType<typeof test_convex>, fixture: Awaited<ReturnType<typeof seed_installation>>) {
	return await t.run(async (ctx) => {
		const snapshot = await ctx.db
			.query("billing_usage_snapshots")
			.withIndex("by_user", (q) => q.eq("userId", fixture.userId))
			.first();
		if (!snapshot?.meter) {
			throw new Error("Expected a seeded usage snapshot");
		}
		return snapshot.meter;
	});
}

/**
 * Play the R2 finalizer after it confirmed the direct object's metadata.
 */
async function simulate_finalizer(args: {
	t: ReturnType<typeof test_convex>;
	fixture: Awaited<ReturnType<typeof seed_installation>>;
	target: Doc<"plugin_service_storage_targets">;
	size: number;
}) {
	const { t, fixture, target } = args;

	const canonicalKey = `organizations/${fixture.organizationId}/workspaces/${fixture.workspaceId}/assets/${target.assetId}`;
	await t.mutation(internal.r2.process_uploaded_asset_event, {
		assetId: target.assetId,
		r2Key: canonicalKey,
		size: args.size,
		etag: "etag-service-upload",
		eventId: `service-upload-test-${String(target._id)}`,
	});
	return canonicalKey;
}

/**
 * Write a meeting note through `files/write` with the sealed grant, the way Council does. The note
 * is a read-only, non-collaborative Markdown file. The write door uploads the file bytes to R2
 * before it publishes the node, so stub the upload URL and the PUT. No other service upload route
 * in this file reaches R2.
 */
async function write_note(args: { t: ReturnType<typeof test_convex>; sealed: string; path: string }) {
	const { t, sealed, path } = args;

	const generateUploadUrl = vi
		.spyOn(R2.prototype, "generateUploadUrl")
		.mockImplementation(async (customKey?: string) => ({
			key: customKey ?? "test-upload-key",
			url: "https://r2.test/upload",
		}));
	const syncMetadata = vi.spyOn(R2.prototype, "syncMetadata").mockResolvedValue(undefined);
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			const urlString = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
			return new Response(null, {
				status: urlString === "https://r2.test/upload" && init?.method === "PUT" ? 200 : 404,
			});
		}),
	);
	try {
		return await call({
			t,
			path: "/api/v1/files/write",
			bearer: sealed,
			body: {
				path,
				content: "# Meeting",
				nonCollaborative: true,
				access: { readOnly: true },
			},
		});
	} finally {
		vi.unstubAllGlobals();
		generateUploadUrl.mockRestore();
		syncMetadata.mockRestore();
	}
}

describe("service upload authorization", () => {
	test.each([CREATE_TARGET_PATH, REMINT_PATH, FINALIZE_PATH])(
		"a fresh pair cannot adopt a null target through %s",
		async (path) => {
			const t = test_convex();
			const fixture = await seed_installation(t);
			const sealed = await seal_token({ t, fixture });
			const body = target_body();
			expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body })).status).toBe(200);
			const target = (await read_targets(t))[0]!;
			await simulate_finalizer({ t, fixture, target, size: 2 * MIB });
			await t.run((ctx) =>
				ctx.db.patch("plugin_service_storage_targets", target._id, { filePairId: null, serviceAccountId: null }),
			);
			const retained = await read_targets(t);
			const fresh = await seal_token({ t, fixture });
			const retryBody = { idempotencyKey: body.idempotencyKey, targetKey: body.targetKey };
			expect(
				(await call({ t, path, bearer: fresh, body: path === CREATE_TARGET_PATH ? body : retryBody })).status,
				`a fresh pair cannot adopt a null target through ${path}`,
			).toBe(403);
			expect(await read_targets(t), "a refusal preserves the retained target").toEqual(retained);
			expect(
				(
					await call({
						t,
						path: CREATE_TARGET_PATH,
						bearer: fresh,
						body: target_body({ targetKey: "new", path: "/meetings/new.mp4" }),
					})
				).status,
				"current consent can still create a fresh target",
			).toBe(200);
		},
	);

	test.each([DELETE_PATH, ARCHIVE_PATH])(
		"current consent can manage saved null-pair output through %s",
		async (path) => {
			const t = test_convex();
			const fixture = await seed_installation(t);
			const sealed = await seal_token({ t, fixture });
			const body = target_body();
			expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body })).status).toBe(200);
			const target = (await read_targets(t))[0]!;
			await simulate_finalizer({ t, fixture, target, size: 2 * MIB });
			await t.run((ctx) =>
				ctx.db.patch("plugin_service_storage_targets", target._id, { filePairId: null, serviceAccountId: null }),
			);
			const beforeReplay = { targets: await read_targets(t), quota: await read_quota(t, fixture) };
			await simulate_finalizer({ t, fixture, target, size: 2 * MIB });
			expect(
				{ targets: await read_targets(t), quota: await read_quota(t, fixture) },
				"a late event keeps null target pins and charged bytes",
			).toEqual(beforeReplay);
			const fresh = await seal_token({ t, fixture });
			const response = await call({
				t,
				path,
				bearer: fresh,
				body:
					path === DELETE_PATH
						? { idempotencyKey: body.idempotencyKey, targetKey: body.targetKey }
						: { requestId: "old-output" },
			});
			expect(response.status, `current consent can manage saved null-pair output through ${path}`).toBe(200);
			expect((await t.run((ctx) => ctx.db.get("files_nodes", target.nodeId)))?.archiveOperationId).toBeTypeOf("string");
			expect((await read_targets(t))[0]).toMatchObject({ _id: target._id, filePairId: null, serviceAccountId: null });
		},
	);

	test("a narrow personal upload pins its pair and rechecks applied access on retries", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const personal = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: null });
			await test_mocks_fill_db_with.plan(ctx, { userId, plan: "Pro" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await access_control_db_ensure_role_assignment(ctx, { ...fixture, userId, role: "viewer", now: Date.now() });
			const membership = (await ctx.db.get("organizations_workspaces_users", membershipId))!;
			const installation = (await ctx.db.get("plugins_workspace_installations", fixture.installationId))!;
			const membershipLifetime = await organizations_membership_lifetimes_db_ensure(ctx, membership);
			const pair = await plugins_file_grants_db_ensure_pair(ctx, { installation, membership, membershipLifetime });
			const created = await files_nodes_db_create_node_recursively_at_path(ctx, {
				...fixture,
				parentId: files_ROOT_ID,
				path: "/meetings",
				kind: "folder",
				now: Date.now(),
			});
			if (created._nay) throw new Error(created._nay.message);
			const rootNodeId = created._yay;
			await ctx.db.patch("files_nodes", rootNodeId, { isRestrictedScopeRoot: true, restrictedScopeNodeId: rootNodeId });
			for (const permission of ["content.read", "content.write"] as const)
				await ctx.db.insert("access_control_permission_grants", {
					organizationId: fixture.organizationId,
					workspaceId: fixture.workspaceId,
					principalKind: "user",
					userId,
					resourceKind: "file",
					resourceId: rootNodeId,
					permission,
					createdAt: Date.now(),
					updatedAt: Date.now(),
				});
			const consentId = await ctx.db.insert("plugins_file_consents", {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				pairId: pair._id,
				rootNodeId,
				requestedLevel: "write",
				appliedLevel: "write",
				open: true,
				revision: 1,
				state: "applied",
				endedReason: null,
				createdAt: Date.now(),
				updatedAt: Date.now(),
			});
			return { userId, pair, consentId };
		});
		const sealed = await seal_token({ t, fixture, actorUserId: personal.userId, filePairId: personal.pair._id });
		const body = target_body();
		const created = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body });
		expect(created.status, `pair write uploads without human workspace write: ${await created.clone().text()}`).toBe(
			200,
		);
		expect((await read_targets(t))[0]!.filePairId, "the accepted upload keeps its credential pair").toBe(
			personal.pair._id,
		);
		expect((await read_targets(t))[0]!.serviceAccountId, "the accepted upload keeps its original account").toBe(
			fixture.serviceAccountId,
		);
		const retryBody = { idempotencyKey: body.idempotencyKey, targetKey: body.targetKey };
		await t.run((ctx) => ctx.db.patch("plugins_file_consents", personal.consentId, { appliedLevel: "read" }));
		for (const path of [CREATE_TARGET_PATH, REMINT_PATH, FINALIZE_PATH]) {
			expect(
				(await call({ t, path, bearer: sealed, body: path === CREATE_TARGET_PATH ? body : retryBody })).status,
				"applied read cannot continue an upload",
			).toBe(403);
		}
		await t.run(async (ctx) => {
			await ctx.db.patch("plugins_file_consents", personal.consentId, { appliedLevel: "write" });
			const target = (await ctx.db.query("plugin_service_storage_targets").collect())[0]!;
			await ctx.db.patch("plugin_service_storage_targets", target._id, { filePairId: null });
		});
		expect(
			(await call({ t, path: REMINT_PATH, bearer: sealed, body: retryBody })).status,
			"a personal grant cannot adopt an old target",
		).toBe(403);
	});

	test("refuses a page token on every service upload route", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const pageToken = await seed_page_token({ t, fixture });

		for (const [path, body] of [
			[CREATE_TARGET_PATH, target_body()],
			[REMINT_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
			[FINALIZE_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
			[DELETE_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
			[ARCHIVE_PATH, { requestId: crypto.randomUUID() }],
		] as const) {
			const response = await call({ t, path, bearer: pageToken, body });
			expect(response.status, path).toBe(403);
		}
		expect(await read_targets(t)).toHaveLength(0);
	});

	test("refuses an interactive grant even when it somehow carries files:write and a prefix", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		// Forge the exact doc the exchange refuses to mint: an interactive grant with the write scope
		// and a destination. Only the phase is wrong, so this pins the phase check itself rather than
		// the scope narrowing in front of it.
		const token = `psg_${crypto_random_hex(32)}`;
		await t.run(async (ctx) => {
			const now = Date.now();
			await ctx.db.insert("plugin_service_grants", {
				serviceAccountId: fixture.serviceAccountId,
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				installationId: fixture.installationId,
				pluginVersionId: fixture.pluginVersionId,
				pluginName: "council",
				actorUserId: fixture.userId,
				filePairId: fixture.filePairId,
				tokenHash: await crypto_sha256_hex(token),
				scopes: ["plugin_data:read", "plugin_data:write", "files:write"],
				principalKey: `plugin_service:${fixture.organizationId}:${fixture.workspaceId}:${fixture.installationId}`,
				phase: "interactive",
				destinationPathPrefix: "/meetings",
				expiresAt: now + 60 * 60 * 1000,
				updatedAt: now,
			});
		});

		const response = await call({ t, path: CREATE_TARGET_PATH, bearer: token, body: target_body() });
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
		expect(await read_targets(t)).toHaveLength(0);
	});

	test("refuses a processing grant once workspace.files.write is taken back", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		await t.run(async (ctx) => {
			await ctx.db.patch("plugins_workspace_installations", fixture.installationId, {
				acceptedCapabilities: ["plugin.service.connect", "plugin.data.read", "plugin.data.write"],
			});
		});

		const response = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() });
		expect(response.status).toBe(403);
		expect(await read_targets(t)).toHaveLength(0);
	});

	test("refuses a processing grant whose installation was disabled", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		await t.run(async (ctx) => {
			await ctx.db.patch("plugins_workspace_installations", fixture.installationId, { status: "disabled" });
		});

		const response = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() });
		expect(response.status).toBe(401);
		expect(await read_targets(t)).toHaveLength(0);
	});

	test.each(["revoked", "rebound"] as const)("refuses every target door after its account is %s", async (change) => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const targetsBefore = await read_targets(t);
		await t.run(async (ctx) => {
			if (change === "revoked") {
				await ctx.db.patch("access_control_service_accounts", fixture.serviceAccountId, { revokedAt: Date.now() });
			} else {
				const replacementId = await ctx.db.insert("access_control_service_accounts", {
					organizationId: fixture.organizationId,
					workspaceId: fixture.workspaceId,
					name: "Replacement worker",
					createdBy: fixture.userId,
					createdAt: Date.now(),
					updatedAt: Date.now(),
					revokedAt: null,
				});
				await ctx.db.patch("plugins_workspace_installations", fixture.installationId, {
					serviceAccountId: replacementId,
				});
			}
		});

		for (const [path, body] of [
			[CREATE_TARGET_PATH, target_body()],
			[REMINT_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
			[FINALIZE_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
			[DELETE_PATH, { idempotencyKey: "delete", targetKey: "recording" }],
			[ARCHIVE_PATH, { requestId: crypto.randomUUID() }],
		] as const) {
			expect((await call({ t, path, bearer: sealed, body })).status, path).toBe(401);
		}

		expect(await read_targets(t)).toEqual(targetsBefore);
		const grants = await t.run((ctx) => ctx.db.query("plugin_service_grants").collect());
		expect(grants.every((grant) => grant.serviceAccountId === fixture.serviceAccountId)).toBe(true);
	});

	test("requires current personal write consent but still settles an accepted upload", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		await t.run((ctx) => ctx.db.patch("plugins_file_consents", fixture.consentId, { appliedLevel: "read" }));

		for (const [path, body] of [
			[CREATE_TARGET_PATH, target_body({ targetKey: "next", path: "/meetings/meeting-1/next.mp4" })],
			[REMINT_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
			[FINALIZE_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
			[DELETE_PATH, { idempotencyKey: "delete", targetKey: "recording" }],
			[ARCHIVE_PATH, { requestId: crypto.randomUUID() }],
		] as const) {
			expect((await call({ t, path, bearer: sealed, body })).status, path).toBe(403);
		}

		expect(await read_targets(t)).toEqual([target]);

		await simulate_finalizer({ t, fixture, target, size: 2 * MIB });
		expect((await read_targets(t))[0]).toMatchObject({ state: "committed", actualBytes: 2 * MIB });
		expect((await read_quota(t, fixture))?.usedCount).toBe(2 * MIB);
	});

	test("refuses a processing grant after the actor loses the workspace", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		await t.run(async (ctx) => {
			await ctx.db.patch("organizations_workspaces_users", fixture.membershipId, { active: false });
		});

		const response = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() });
		expect(response.status).toBe(401);
		expect(await read_targets(t)).toHaveLength(0);
	});

	test("does not restore an old grant after hard deletion, same-email recovery, and reinvite", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const actor = await t.run(async (ctx) => {
			const seeded = await test_mocks_fill_db_with.membership(ctx, {
				organizationName: "deleted-actor",
			});
			const anagraphicId = await ctx.db.insert("users_anagraphics", {
				userId: seeded.userId,
				displayName: "Deleted Service Actor",
				email: "deleted-service-actor@test.local",
				updatedAt: Date.now(),
			});
			await ctx.db.patch("users", seeded.userId, {
				clerkUserId: "clerk-deleted-service-actor",
				anagraphic: anagraphicId,
			});
			return seeded;
		});
		const owner = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Service Owner",
		});
		expect(
			await owner.mutation(api.organizations.invite_user_to_organization_workspace, {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userIdToAdd: actor.userId,
			}),
		).toEqual({ _yay: null });

		const oldGrant = await seal_token({ t, fixture, destinationPathPrefix: "/meetings", actorUserId: actor.userId });
		const created = await call({ t, path: CREATE_TARGET_PATH, bearer: oldGrant, body: target_body() });
		expect(created.status).toBe(200);

		let prepared = false;
		for (let pass = 0; pass < 20 && !prepared; pass += 1) {
			prepared = await t.run((ctx) =>
				ctx.runMutation(internal.data_deletion.prepare_user_for_hard_deletion, {
					userId: actor.userId,
				}),
			);
		}
		expect(prepared).toBe(true);

		let finalized = false;
		for (let pass = 0; pass < 30 && !finalized; pass += 1) {
			finalized = await t.run((ctx) =>
				ctx.runMutation(internal.data_deletion.finalize_user_deletion_data, {
					userId: actor.userId,
					deleteUserAuth: true,
				}),
			);
		}
		expect(finalized).toBe(true);
		expect(
			await t.run(async (ctx) =>
				ctx.db
					.query("plugin_service_grants")
					.withIndex("by_actorUser", (q) => q.eq("actorUserId", actor.userId))
					.first(),
			),
		).toBeNull();

		const recovered = await t.run((ctx) =>
			ctx.runMutation(internal.users.resolve_user, {
				clerkUserId: "clerk-deleted-service-actor-again",
				email: "deleted-service-actor@test.local",
				displayName: "Deleted Service Actor Again",
			}),
		);
		expect(recovered._yay?.userId).toBe(actor.userId);
		expect(
			await owner.mutation(api.organizations.invite_user_to_organization_workspace, {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userIdToAdd: actor.userId,
			}),
		).toEqual({ _yay: null });

		const replay = await call({ t, path: CREATE_TARGET_PATH, bearer: oldGrant, body: target_body() });
		expect(replay.status).toBe(401);
	});

	test("refuses an expired processing grant", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		await t.run(async (ctx) => {
			const grants = await ctx.db.query("plugin_service_grants").collect();
			const processing = grants.find((grant) => grant.phase === "processing")!;
			await ctx.db.patch("plugin_service_grants", processing._id, { expiresAt: Date.now() - 1000 });
		});

		const response = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() });
		expect(response.status).toBe(401);
		expect(await read_targets(t)).toHaveLength(0);
	});

	test("refuses a target path outside the sealed destination", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });

		// Outside entirely, a sibling that only shares the prefix string, and the destination folder
		// itself. Each one must refuse and create nothing.
		for (const path of ["/elsewhere/recording.mp4", "/meetingsevil/recording.mp4", "/meetings"]) {
			const response = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ path }) });
			expect(response.status, path).toBe(403);
			expect(await response.json(), path).toEqual({
				message: "Path is outside this grant's destination",
				errorCode: "permission_denied",
			});
		}
		expect(await read_targets(t)).toHaveLength(0);
		const nodes = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		expect(nodes).toHaveLength(0);
	});

	test("a grant from workspace A cannot touch workspace B's upload target", async () => {
		const t = test_convex();
		const fixtureA = await seed_installation(t, { organizationName: "org-a", workspaceName: "ws-a" });
		const fixtureB = await seed_installation(t, { organizationName: "org-b", workspaceName: "ws-b" });
		const sealedA = await seal_token({ t, fixture: fixtureA });
		const sealedB = await seal_token({ t, fixture: fixtureB });

		const createdB = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealedB,
			body: target_body({ idempotencyKey: "meeting-b" }),
		});
		expect(createdB.status).toBe(200);

		// A's grant naming B's keys finds nothing: targets are keyed inside A's own installation, so
		// B's file is not reachable, let alone reusable.
		const crossRemint = await call({
			t,
			path: REMINT_PATH,
			bearer: sealedA,
			body: { idempotencyKey: "meeting-b", targetKey: "recording" },
		});
		expect(crossRemint.status).toBe(404);
		const crossDelete = await call({
			t,
			path: DELETE_PATH,
			bearer: sealedA,
			body: { idempotencyKey: "meeting-b", targetKey: "recording" },
		});
		expect(crossDelete.status).toBe(404);

		// B's stored bytes are charged to B alone, and B still holds its one file.
		await simulate_finalizer({ t, fixture: fixtureB, target: (await read_targets(t))[0]!, size: 3 * MIB });
		const quotaA = await read_quota(t, fixtureA);
		const quotaB = await read_quota(t, fixtureB);
		expect(quotaA?.usedCount ?? 0).toBe(0);
		expect(quotaB?.usedCount).toBe(3 * MIB);
		expect(await read_targets(t)).toHaveLength(1);
	});

	test("a grant for another destination cannot remint or inspect a target in the same installation", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const meetingGrant = await seal_token({ t, fixture, destinationPathPrefix: "/meetings" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: meetingGrant, body: target_body() })).status).toBe(200);
		const otherGrant = await seal_token({ t, fixture, destinationPathPrefix: "/exports" });

		for (const [path, body] of [
			[REMINT_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
			[FINALIZE_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
		] as const) {
			const response = await call({ t, path, bearer: otherGrant, body });
			expect(response.status, path).toBe(404);
			expect(await response.json(), path).toEqual({ message: "Not found", errorCode: "not_found" });
		}
	});

	test("an archived placeholder cannot receive a fresh URL or expose target state", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		expect(
			(await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } })).status,
		).toBe(200);

		for (const [path, body] of [
			[CREATE_TARGET_PATH, target_body()],
			[REMINT_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
			[FINALIZE_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
		] as const) {
			const response = await call({ t, path, bearer: sealed, body });
			expect(response.status, path).toBe(404);
			expect(await response.json(), path).toEqual({ message: "Not found", errorCode: "not_found" });
		}
	});
});

describe("service upload plan gate", () => {
	const PLAN_REFUSAL = "File uploads need a paid plan";

	test("refuses a target when the payer is on Free, and writes nothing", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t, { plan: "Free" });
		const sealed = await seal_token({ t, fixture });

		const refused = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() });
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ message: PLAN_REFUSAL, errorCode: "plan_required" });

		// A refusing mutation still commits whatever it wrote before returning, so the gate has to run
		// before the quota doc is seeded and before any file exists.
		expect(await read_targets(t)).toHaveLength(0);
		expect(await read_quota(t, fixture)).toBeNull();
		expect(await t.run(async (ctx) => ctx.db.query("files_r2_assets").collect())).toHaveLength(0);
		expect(
			await t.run(async (ctx) =>
				ctx.db
					.query("files_nodes")
					.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
						q
							.eq("organizationId", fixture.organizationId)
							.eq("workspaceId", fixture.workspaceId)
							.eq("moveCohortId", undefined)
							.eq("path", "/meetings/meeting-1/recording.mp4")
							.eq("archiveOperationId", null),
					)
					.first(),
			),
		).toBeNull();
	});

	test("refuses a target when the payer has no billing state at all", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t, { plan: null });
		const sealed = await seal_token({ t, fixture });

		const refused = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() });
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ message: PLAN_REFUSAL, errorCode: "plan_required" });
		expect(await read_targets(t)).toHaveLength(0);
	});

	test("refuses a target for an anonymous payer's synthetic Free snapshot", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t, { plan: null });
		// An anonymous user carries the real Free product id with null Polar ids. Seed that exact shape
		// instead of the signed-in one, because it is the only billing state an anonymous payer has.
		await t.run(async (ctx) => test_mocks_fill_db_with.plan(ctx, { userId: fixture.userId, plan: "Free" }));
		await t.run(async (ctx) => {
			const snapshot = await ctx.db
				.query("billing_usage_snapshots")
				.withIndex("by_user", (q) => q.eq("userId", fixture.userId))
				.first();
			await ctx.db.patch("billing_usage_snapshots", snapshot!._id, {
				polarCustomerId: null,
				subscription: { ...snapshot!.subscription!, id: null },
				meter: { ...snapshot!.meter!, id: null },
			});
		});
		const sealed = await seal_token({ t, fixture });

		const refused = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() });
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ message: PLAN_REFUSAL, errorCode: "plan_required" });
		expect(await read_targets(t)).toHaveLength(0);
	});

	test("an owner-billed organization reads the owner's plan, not the acting member's", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t, { plan: "Free" });
		const ownerUserId = await t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: null });
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			// Ownership carries every permission, so the acting member needs a role of their own once the
			// organization belongs to someone else. `admin` is the role that has everything except billing.
			await access_control_db_ensure_role_assignment(ctx, {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId: fixture.userId,
				role: "admin",
				now,
			});
			await ctx.db.patch("organizations", fixture.organizationId, {
				billingMode: "organization_owner",
				ownerUserId: userId,
			});
			return userId;
		});
		await t.run(async (ctx) => test_mocks_fill_db_with.plan(ctx, { userId: ownerUserId, plan: "Pro" }));
		const sealed = await seal_token({ t, fixture });

		// The member is on Free and the owner pays, so the upload is allowed.
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);

		// Move the owner to Free. The member's own plan never changed, so a refusal here can only come
		// from reading the owner.
		await t.run(async (ctx) => test_mocks_fill_db_with.plan(ctx, { userId: ownerUserId, plan: "Free" }));
		const refused = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({
				targetKey: "slides",
				path: "/meetings/meeting-1/slides.pdf",
				contentType: "application/pdf",
			}),
		});
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ message: PLAN_REFUSAL, errorCode: "plan_required" });
		expect(await read_targets(t)).toHaveLength(1);
	});

	test("an accepted upload finalizes after a downgrade, while remint needs a paid plan", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);

		// Creating the target accepted the upload. A later downgrade must not strand a half-written
		// file, the same way a later read-only lock does not cancel it.
		await t.run(async (ctx) => test_mocks_fill_db_with.plan(ctx, { userId: fixture.userId, plan: "Free" }));
		expect(
			(
				await call({
					t,
					path: REMINT_PATH,
					bearer: sealed,
					body: { idempotencyKey: "meeting-1", targetKey: "recording" },
				})
			).status,
		).toBe(403);
		const target = (await read_targets(t))[0]!;
		await simulate_finalizer({ t, fixture, target, size: 3 * MIB });
		const finalized = await call({
			t,
			path: FINALIZE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "meeting-1", targetKey: "recording" },
		});
		expect(finalized.status).toBe(200);
		expect(await finalized.json()).toMatchObject({ state: "committed", actualBytes: 3 * MIB });
		expect((await read_quota(t, fixture))?.usedCount).toBe(3 * MIB);

		// A new target under the same grant is a new upload, so it answers to the current plan.
		const refused = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({
				targetKey: "slides",
				path: "/meetings/meeting-1/slides.pdf",
				contentType: "application/pdf",
			}),
		});
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ message: PLAN_REFUSAL, errorCode: "plan_required" });
	});
});

describe("service upload quota", () => {
	test("releases an oversized target without charging and allows a fresh key", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		const body = target_body({ size: MIB });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		const meterBefore = await read_meter(t, fixture);
		const key = await simulate_finalizer({ t, fixture, target, size: 2 * MIB });
		expect((await read_targets(t))[0]).toMatchObject({
			state: "released",
			releaseReason: "oversized",
			chargedBytes: 0,
			actualBytes: null,
		});
		expect(await t.run((ctx) => ctx.db.get("files_nodes", target.nodeId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("files_r2_assets", target.assetId))).toBeNull();
		expect(
			await t.run((ctx) =>
				ctx.db
					.query("files_r2_object_deletion_jobs")
					.withIndex("by_r2_key", (q) => q.eq("r2Key", key))
					.first(),
			),
		).toMatchObject({ reason: "untracked_asset_event", putMayArriveUntil: expect.any(Number) });
		expect(await read_quota(t, fixture)).toBeNull();
		expect(await read_meter(t, fixture)).toEqual(meterBefore);
		for (let replay = 0; replay < 2; replay += 1) {
			const finalized = await call({
				t,
				path: FINALIZE_PATH,
				bearer: sealed,
				body: { idempotencyKey: body.idempotencyKey, targetKey: body.targetKey },
			});
			expect(finalized.status).toBe(409);
			expect(await finalized.json()).toEqual({
				message: "The stored file is larger than declared",
				errorCode: "oversized_upload",
			});
		}
		expect(
			(
				await call({
					t,
					path: REMINT_PATH,
					bearer: sealed,
					body: { idempotencyKey: body.idempotencyKey, targetKey: body.targetKey },
				})
			).status,
		).toBe(409);
		expect(
			(
				await call({
					t,
					path: CREATE_TARGET_PATH,
					bearer: sealed,
					body: { ...body, idempotencyKey: "corrected-size", size: 2 * MIB },
				})
			).status,
		).toBe(200);
		const fresh = (await read_targets(t)).find((item) => item.idempotencyKey === "corrected-size")!;
		await simulate_finalizer({ t, fixture, target: fresh, size: 2 * MIB });
		expect((await read_quota(t, fixture))?.usedCount).toBe(2 * MIB);
		expect((await read_meter(t, fixture)).balance).toBe(meterBefore.balance - 1);
	});

	test("creating a target charges nothing and refuses a size that would cross the cap", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		// Mint checks capacity without creating a counter or billing event.
		expect(await read_quota(t, fixture)).toBeNull();

		const ceiling = quotas.stored_file_bytes.maxCount;
		await set_quota_used({ t, fixture, usedCount: ceiling - 1 });
		expect(
			(
				await call({
					t,
					path: CREATE_TARGET_PATH,
					bearer: sealed,
					body: target_body({
						targetKey: "slides",
						path: "/meetings/meeting-1/slides.pdf",
						contentType: "application/pdf",
						size: MIB,
					}),
				})
			).status,
		).toBe(403);

		await set_quota_used({ t, fixture, usedCount: ceiling });
		const refused = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({
				targetKey: "notes",
				path: "/meetings/meeting-1/notes.pdf",
				contentType: "application/pdf",
				size: MIB,
			}),
		});
		expect(refused.status).toBe(403);
		// Council's `convex-api.ts` matches this exact text by equality to tell the storage ceiling
		// apart from other 403s and stop retrying, so a reword here would break its fail-fast.
		expect(await refused.json()).toEqual({
			message: "This workspace has reached its storage limit",
			errorCode: "storage_full",
		});
		expect(await read_targets(t)).toHaveLength(1);
		expect((await read_quota(t, fixture))?.usedCount).toBe(ceiling);
	});

	test("an accepted object settles once even after another upload fills the cap", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ size: 6 * MIB }) })).status,
		).toBe(200);
		const target = (await read_targets(t))[0]!;

		// Capacity is checked at mint. Accepted bytes can settle after the cap fills.
		const ceiling = quotas.stored_file_bytes.maxCount;
		await set_quota_used({ t, fixture, usedCount: ceiling - 1 });
		const meterBefore = await read_meter(t, fixture);
		const canonicalKey = await simulate_finalizer({ t, fixture, target, size: 6 * MIB });

		// The R2 event owns settlement. The service does not need to make another API call for the
		// target or quota to become correct.
		expect((await read_targets(t))[0]).toMatchObject({ state: "committed", actualBytes: 6 * MIB });
		expect(await t.run(async (ctx) => ctx.db.get("files_r2_assets", target.assetId))).toMatchObject({
			r2Key: canonicalKey,
			size: 6 * MIB,
		});
		expect((await read_quota(t, fixture))?.usedCount).toBe(ceiling - 1 + 6 * MIB);
		const meterSettled = await read_meter(t, fixture);
		expect(meterSettled.balance).toBe(meterBefore.balance - 1);

		// A repeated finalization cannot change an already published object's metadata or charges.
		await simulate_finalizer({ t, fixture, target, size: 9 * MIB });
		expect((await read_targets(t))[0]).toMatchObject({ state: "committed", actualBytes: 6 * MIB });
		expect(await t.run(async (ctx) => ctx.db.get("files_r2_assets", target.assetId))).toMatchObject({
			r2Key: canonicalKey,
			size: 6 * MIB,
		});
		expect((await read_quota(t, fixture))?.usedCount).toBe(ceiling - 1 + 6 * MIB);
		expect(await read_meter(t, fixture)).toEqual(meterSettled);

		const settled = await call({
			t,
			path: FINALIZE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "meeting-1", targetKey: "recording" },
		});
		expect(settled.status).toBe(200);
		expect(await settled.json()).toMatchObject({ state: "committed", actualBytes: 6 * MIB });
		expect((await read_quota(t, fixture))?.usedCount).toBe(ceiling - 1 + 6 * MIB);
	});
});

describe("service upload drain", () => {
	test("uninstalling the plugin leaves every service-uploaded file alone", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });

		// One committed file, one placeholder whose upload never finished, and one placeholder a
		// member locked. Uninstalling must leave all three exactly where they are.
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		for (const targetKey of ["slides", "notes"]) {
			const created = await call({
				t,
				path: CREATE_TARGET_PATH,
				bearer: sealed,
				body: target_body({
					targetKey,
					path: `/meetings/meeting-1/${targetKey}.pdf`,
					contentType: "application/pdf",
				}),
			});
			expect(created.status, targetKey).toBe(200);
		}
		const targets = await read_targets(t);
		expect(targets).toHaveLength(3);
		const committed = targets.find((target) => target.targetKey === "recording")!;
		const locked = targets.find((target) => target.targetKey === "notes")!;
		await simulate_finalizer({ t, fixture, target: committed, size: 4 * MIB });
		expect(
			(
				await call({
					t,
					path: FINALIZE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "meeting-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);
		await t.run(async (ctx) => {
			await ctx.db.patch("files_nodes", locked.nodeId, {
				readOnly: true,
			});
		});
		// Count jobs now so the check below measures only what the drain adds.
		const jobsBefore = await t.run(async (ctx) => ctx.db.query("files_r2_object_deletion_jobs").collect());

		let passes = 0;
		for (;;) {
			const drained = await t.mutation(internal.plugins_data.drain_uninstalled_installation, {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				installationId: fixture.installationId,
				_test_disableReschedule: true,
			});
			if (drained.done) {
				break;
			}

			passes += 1;
			if (passes > 20) {
				throw new Error("The drain never finished");
			}
		}

		// Uninstalling a plugin is not a workspace deletion: the files belong to the workspace, so
		// every node, target and stored object survives, locked or not.
		for (const target of targets) {
			expect(await t.run(async (ctx) => ctx.db.get("files_nodes", target.nodeId)), target.targetKey).not.toBeNull();
		}
		expect(await read_targets(t)).toHaveLength(3);
		expect(await t.run(async (ctx) => ctx.db.query("files_r2_object_deletion_jobs").collect())).toHaveLength(
			jobsBefore.length,
		);

		// Positive control: the drain really ran. It deletes the installation's service grants, so an
		// empty grant table is what proves the assertions above are not just a no-op that never fired.
		expect(await t.run(async (ctx) => ctx.db.query("plugin_service_grants").collect())).toHaveLength(0);
	});
});

describe("service upload targets", () => {
	test.each([
		["skill.md", "SKILL.md"],
		["readme", "README.md"],
	])("normalizes special name %s before target identity and path checks", async (input, name) => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		const response = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({
				path: `/meetings/.AGENTS/skills/one/${input}`,
				contentType: "text/markdown",
				size: 1,
			}),
		});
		expect(response.status, await response.clone().text()).toBe(200);
		expect(await response.json()).toMatchObject({ path: `/meetings/.agents/skills/one/${name}` });
	});

	test("refuses a declared size over the 2 GiB upload cap and accepts the cap itself", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });

		// Pin the number the host and Council both name. A silent revert to 500 MiB would pass
		// every other size test, because those tests read this constant instead of 2 GiB.
		expect(files_MAX_UPLOADS_BYTES).toBe(2 * 1024 * 1024 * 1024);
		// The service upload path is one signed PUT. R2 refuses a single PUT above 5 GiB.
		expect(files_MAX_UPLOADS_BYTES).toBeLessThanOrEqual(5 * 1024 * 1024 * 1024);

		const atCap = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({ size: files_MAX_UPLOADS_BYTES }),
		});
		expect(atCap.status, await atCap.clone().text()).toBe(200);

		const overCap = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({
				targetKey: "too-large",
				path: "/meetings/meeting-1/too-large.mp4",
				size: files_MAX_UPLOADS_BYTES + 1,
			}),
		});
		expect(overCap.status).toBe(400);
		expect(await overCap.json()).toEqual({ message: "File too large", errorCode: "file_too_large" });
		expect(await read_targets(t)).toHaveLength(1);
	});

	test("a destination a Move holds answers 409 and writes nothing", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		await test_run_with_flush(t, async (ctx) => {
			const created = await files_nodes_db_create_node_recursively_at_path(ctx, {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId: fixture.userId,
				parentId: files_ROOT_ID,
				path: "/meetings",
				kind: "folder",
				now: Date.now(),
			});
			if (created._nay) {
				throw new Error(created._nay.message);
			}
			await test_db_hold_move_source(ctx, fixture, { kind: "saved", id: created._yay });
		});
		const response = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() });
		expect(response.status, "a service upload into a moved folder").toBe(409);
		expect(await response.json()).toEqual({
			message: "This item is being moved. Try again when the Move ends.",
			errorCode: "move_busy",
		});
		expect(await read_targets(t)).toHaveLength(0);
		expect(await t.run(async (ctx) => await ctx.db.query("files_r2_assets").collect())).toHaveLength(0);
	});

	test("an old folder name over the limit still takes new uploads", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		// A folder name saved before the limit existed.
		const longName = "n".repeat(files_NAME_MAX_LENGTH + 1);
		await test_run_with_flush(t, async (ctx) => {
			const created = await files_nodes_db_create_node_recursively_at_path(ctx, {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId: fixture.userId,
				parentId: files_ROOT_ID,
				path: "/meetings/old",
				kind: "folder",
				now: Date.now(),
			});
			if (created._nay) {
				throw new Error(created._nay.message);
			}
			await ctx.db.patch("files_nodes", created._yay, {
				name: longName,
				sortName: files_sort_text_key(longName),
				path: `/meetings/${longName}`,
				treePath: `/meetings/${longName}/`,
			});
		});
		const response = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({ path: `/meetings/${longName}/recording.mp4` }),
		});
		expect(response.status, "a service upload into an old long-named folder").toBe(200);
		expect(await read_targets(t)).toHaveLength(1);
	});

	test("folder limits: 32 new folders fit during a Move, one more answers 400 and writes nothing", async () => {
		const t = test_convex({ transactionLimits: true });
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		// Another folder is in a Move, so every write guard runs.
		await test_run_with_flush(t, async (ctx) => {
			for (const path of ["/meetings/base", "/moving"]) {
				const created = await files_nodes_db_create_node_recursively_at_path(ctx, {
					organizationId: fixture.organizationId,
					workspaceId: fixture.workspaceId,
					userId: fixture.userId,
					parentId: files_ROOT_ID,
					path,
					kind: "folder",
					now: Date.now(),
				});
				if (created._nay) {
					throw new Error(created._nay.message);
				}
				if (path === "/moving") {
					await test_db_hold_move_source(ctx, fixture, { kind: "saved", id: created._yay });
				}
			}
		});
		const path = (newFolders: number) =>
			`/meetings/base/${Array<string>(newFolders).fill("a").join("/")}/recording.mp4`;

		const tooDeep = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({ path: path(files_NEW_FOLDER_DEPTH_MAX + 1) }),
		});
		expect(tooDeep.status, "one new folder too many").toBe(400);
		expect(await tooDeep.json()).toEqual({
			message: `This path creates too many new folders (limit ${files_NEW_FOLDER_DEPTH_MAX}).`,
			errorCode: "too_many_folders",
		});
		expect(await read_targets(t)).toHaveLength(0);
		expect(
			await t.run(async (ctx) => await ctx.db.query("files_r2_assets").collect()),
			"a refused path writes no asset",
		).toHaveLength(0);

		const fits = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({ path: path(files_NEW_FOLDER_DEPTH_MAX) }),
		});
		expect(fits.status, "the most new folders a path may add").toBe(200);
		expect(await read_targets(t)).toHaveLength(1);
	});

	test("folder limits: a Move allows a path through 64 folders and refuses a path over 1,024 characters", async () => {
		const t = test_convex({ transactionLimits: true });
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		// Another folder is in a Move, so every write guard runs.
		const meetingsId = await test_run_with_flush(t, async (ctx) => {
			const ids: Id<"files_nodes">[] = [];
			for (const path of ["/meetings", "/moving"]) {
				const created = await files_nodes_db_create_node_recursively_at_path(ctx, {
					organizationId: fixture.organizationId,
					workspaceId: fixture.workspaceId,
					userId: fixture.userId,
					parentId: files_ROOT_ID,
					path,
					kind: "folder",
					now: Date.now(),
				});
				if (created._nay) {
					throw new Error(created._nay.message);
				}
				ids.push(created._yay);
			}
			await test_db_hold_move_source(ctx, fixture, { kind: "saved", id: ids[1]! });
			return ids[0]!;
		});
		// Keep all test paths within 64 folders from workspace root.
		const depth = 64 - files_NEW_FOLDER_DEPTH_MAX;
		const { path: deepPath } = await test_seed_folder_chain(t, {
			scope: fixture,
			createdBy: fixture.userId,
			parentId: meetingsId,
			parentPath: "/meetings",
			startDepth: 2,
			depth,
			restrictedScopeNodeId: null,
		});

		const fits = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({ path: `${deepPath}/x.mp4` }),
		});
		expect(fits.status, "a file in the deep folder").toBe(200);
		const newFolders = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({
				targetKey: "new-folders",
				path: `${deepPath}/${Array<string>(files_NEW_FOLDER_DEPTH_MAX).fill("b").join("/")}/y.mp4`,
			}),
		});
		expect(newFolders.status, "32 new folders below the deep folder").toBe(200);
		expect(await read_targets(t)).toHaveLength(2);
		const tooLong = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({
				targetKey: "long",
				path: `${deepPath}/${Array<string>(4).fill("l".repeat(240)).join("/")}/x.mp4`,
			}),
		});
		expect(tooLong.status, "a new path over the limit").toBe(400);
		expect(await tooLong.json()).toEqual({
			message: "Paths can have at most 1,024 characters.",
			errorCode: "invalid_input",
		});
		expect(await read_targets(t), "a refused path adds no target").toHaveLength(2);
	});

	// A member grant on /meetings. /meetings/secret is restricted, and /meetings/secret/known is inside it.
	async function seed_hidden_folder_grant(t: ReturnType<typeof test_convex>) {
		const fixture = await seed_installation(t);
		const memberUserId = await t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: null });
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: now,
				displayName: "",
				sortDisplayName: "",
			});
			await access_control_db_ensure_role_assignment(ctx, {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId,
				role: "member",
				now,
			});
			// The member cannot see /meetings/secret or the folder inside it.
			let parentId: Id<"files_nodes"> | typeof files_ROOT_ID = files_ROOT_ID;
			let path = "";
			let hiddenId: Id<"files_nodes"> | null = null;
			for (const name of ["meetings", "secret", "known"]) {
				path = `${path}/${name}`;
				parentId = await ctx.db.insert("files_nodes", {
					...test_mocks.files.base(),
					organizationId: fixture.organizationId,
					workspaceId: fixture.workspaceId,
					createdBy: fixture.userId,
					updatedBy: fixture.userId,
					parentId,
					name,
					sortName: files_sort_text_key(name),
					kind: "folder",
					path,
					treePath: `${path}/`,
					pathDepth: path.split("/").length - 1,
				});
				if (name === "secret") hiddenId = parentId;
				if (hiddenId) await ctx.db.patch("files_nodes", parentId, { restrictedScopeNodeId: hiddenId });
			}
			return userId;
		});
		return await seal_token({ t, fixture, destinationPathPrefix: "/meetings", actorUserId: memberUserId });
	}

	test("folder limits answer the same whether a name inside a hidden folder exists or not", async () => {
		const t = test_convex();
		const memberGrant = await seed_hidden_folder_grant(t);
		const guess = async (name: string) => {
			const response = await call({
				t,
				path: CREATE_TARGET_PATH,
				bearer: memberGrant,
				body: target_body({
					targetKey: name,
					// 32 new folders fit below an existing name, and one too many below a missing one.
					path: `/meetings/secret/${name}/${Array<string>(files_NEW_FOLDER_DEPTH_MAX).fill("d").join("/")}/f.mp4`,
				}),
			});
			return { status: response.status, body: await response.json() };
		};
		const known = await guess("known");
		expect(known).toEqual({ status: 403, body: { message: "Permission denied", errorCode: "permission_denied" } });
		expect(await guess("missing"), "a missing name inside a hidden folder answers like an existing one").toEqual(known);
		expect(await read_targets(t)).toHaveLength(0);
	});

	test("refuses a path over 4,096 characters before any lookup, like any new path over the limit", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		const response = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({ path: `/meetings/${"d/".repeat(files_STORED_PATH_MAX_LENGTH / 2)}f.mp4` }),
		});
		expect(response.status).toBe(400);
		expect(await response.json(), "a path over the stored path cap").toEqual({
			message: "Paths can have at most 1,024 characters.",
			errorCode: "invalid_input",
		});
	});

	test("requires both mode flags and rejects non-collaborative binary targets", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		const { readOnly: _readOnly, nonCollaborative: _nonCollaborative, ...missingFlags } = target_body();

		const missing = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: missingFlags });
		expect(missing.status).toBe(400);
		const binary = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({ nonCollaborative: true }),
		});
		expect(binary.status).toBe(400);
		expect(await binary.json()).toEqual({
			message: "Only editable text files can be non-collaborative",
			errorCode: "invalid_input",
		});
		expect(await read_targets(t)).toHaveLength(0);
	});

	test("creates a target for its selected account and fingerprints both mode flags", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		const body = target_body({ readOnly: true });
		const created = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body });
		expect(created.status).toBe(200);

		const target = (await read_targets(t))[0]!;
		expect(target).toMatchObject({ readOnly: true, nonCollaborative: false });
		expect(target.requestFingerprint).toBe(
			JSON.stringify({
				path: body.path,
				contentType: body.contentType,
				size: body.size,
				readOnly: true,
				nonCollaborative: false,
			}),
		);
		for (const force of [undefined, false, true]) {
			const repeated = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: { ...body, force } });
			expect(repeated.status, await repeated.clone().text()).toBe(force === true ? 409 : 200);
		}
		const installation = await t.run((ctx) => ctx.db.get("plugins_workspace_installations", fixture.installationId));
		expect(installation?.serviceAccountId).toEqual(expect.any(String));
		const grants = await t.run((ctx) => ctx.db.query("plugin_service_grants").collect());
		expect(grants).toHaveLength(2);
		expect(grants.map((grant) => grant.serviceAccountId)).toEqual([
			installation?.serviceAccountId,
			installation?.serviceAccountId,
		]);
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", target.nodeId))).toMatchObject({
			readOnly: true,
		});
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body })).status).toBe(200);
		await simulate_finalizer({ t, fixture, target, size: 2 * MIB });
		expect(
			(
				await call({
					t,
					path: FINALIZE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "meeting-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);

		const changedMode = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: { ...body, readOnly: false } });
		expect(changedMode.status).toBe(409);
		expect(await read_targets(t)).toHaveLength(1);
	});

	test("uses restricted destination consent without requiring workspace consent", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const destinationId = await test_run_with_flush(t, async (ctx) => {
			const created = await files_nodes_db_create_node_recursively_at_path(ctx, {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId: fixture.userId,
				parentId: files_ROOT_ID,
				path: "/meetings",
				kind: "folder",
				now: Date.now(),
			});
			if (created._nay) {
				throw new Error(created._nay.message);
			}
			await ctx.db.patch("files_nodes", created._yay, { restrictedScopeNodeId: created._yay });
			await ctx.db.patch("plugins_file_consents", fixture.consentId, { rootNodeId: created._yay });
			return created._yay;
		});
		const sealed = await seal_token({ t, fixture });

		const response = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ readOnly: true }) });
		expect(response.status, await response.clone().text()).toBe(200);
		const target = (await read_targets(t))[0]!;
		expect(await t.run((ctx) => ctx.db.get("files_nodes", target.nodeId))).toMatchObject({
			restrictedScopeNodeId: destinationId,
			readOnly: true,
		});

		expect(
			(await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID(), force: true } }))
				.status,
		).toBe(200);
	});

	test("Can edit can create a flag, while ordinary cleanup still respects it", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ readOnly: true }) })).status,
		).toBe(200);
		const protectedTarget = (await read_targets(t))[0]!;
		await simulate_finalizer({ t, fixture, target: protectedTarget, size: MIB });
		await t.run(async (ctx) => {
			expect(
				await access_control_db_set_service_account_grant(ctx, {
					organizationId: fixture.organizationId,
					workspaceId: fixture.workspaceId,
					serviceAccountId: fixture.serviceAccountId,
					resource: { kind: "workspace" },
					level: "write",
				}),
			).toMatchObject({ _yay: { changed: true } });
		});

		expect(
			(
				await call({
					t,
					path: CREATE_TARGET_PATH,
					bearer: sealed,
					body: target_body({
						targetKey: "protected",
						path: "/meetings/meeting-1/protected.mp4",
						readOnly: true,
					}),
				})
			).status,
		).toBe(200);
		expect(
			(await call({ t, path: DELETE_PATH, bearer: sealed, body: { idempotencyKey: "delete", targetKey: "recording" } }))
				.status,
		).toBe(409);
		expect(
			(await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } })).status,
		).toBe(409);
		expect((await t.run((ctx) => ctx.db.get("files_nodes", protectedTarget.nodeId)))?.readOnly).toBe(true);

		expect(
			(
				await call({
					t,
					path: CREATE_TARGET_PATH,
					bearer: sealed,
					body: target_body({
						targetKey: "plain",
						path: "/meetings/meeting-1/plain.mp4",
					}),
				})
			).status,
		).toBe(200);
		expect(
			(
				await call({
					t,
					path: DELETE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "delete-plain", targetKey: "plain" },
				})
			).status,
		).toBe(200);
	});

	test("member policy changes replace the local writer without changing the service target", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ readOnly: true }) })).status,
		).toBe(200);
		const target = (await read_targets(t))[0]!;
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: fixture.userId });
		const args = { membershipId: fixture.membershipId, nodeId: target.nodeId };
		const before = await t.run((ctx) => ctx.db.get("files_nodes", target.nodeId));

		expect(
			await asUser.mutation(api.files_nodes.read_only_set, {
				...args,
				readOnly: true,
			}),
		).toEqual({ _yay: null });
		expect(await t.run((ctx) => ctx.db.get("files_nodes", target.nodeId))).toEqual(before);

		expect(await asUser.mutation(api.files_nodes.read_only_set, { ...args, readOnly: false })).toEqual({
			_yay: null,
		});
		expect(await t.run((ctx) => ctx.db.get("files_nodes", target.nodeId))).toMatchObject({
			readOnly: false,
		});

		expect(await asUser.mutation(api.files_nodes.read_only_set, { ...args, readOnly: true })).toEqual({ _yay: null });
		expect(
			(await call({ t, path: DELETE_PATH, bearer: sealed, body: { idempotencyKey: "delete", targetKey: "recording" } }))
				.status,
		).toBe(409);
		expect(await t.run((ctx) => ctx.db.get("plugin_service_storage_targets", target._id))).toEqual(target);
	});

	test("an accepted upload finishes after label removal and a later member lock", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: fixture.userId, name: "Test User" });
		expect(
			await asUser.query(api.files_metadata.get_entries, {
				membershipId: fixture.membershipId,
				fileNodeId: target.nodeId,
			}),
		).toEqual([
			{ key: "source", value: "plugin" },
			{ key: "plugin-name", value: "council" },
			{ key: "original-name", value: "recording.mp4" },
		]);
		expect(
			await asUser.mutation(api.files_metadata.set_entries, {
				membershipId: fixture.membershipId,
				fileNodeId: target.nodeId,
				metadataYaml: "source: member",
			}),
		).toEqual({ _yay: null });
		expect(
			await asUser.mutation(api.files_nodes.read_only_set, {
				readOnly: true,
				membershipId: fixture.membershipId,
				nodeId: target.nodeId,
			}),
		).toEqual({ _yay: null });
		expect(
			(
				await call({
					t,
					path: REMINT_PATH,
					bearer: sealed,
					body: { idempotencyKey: "meeting-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);
		const newest = (await read_targets(t))[0]!;
		await simulate_finalizer({ t, fixture, target: newest, size: 2 * MIB });
		const finalized = await call({
			t,
			path: FINALIZE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "meeting-1", targetKey: "recording" },
		});
		expect(finalized.status).toBe(200);
		expect((await read_targets(t))[0]).toMatchObject({ state: "committed", actualBytes: 2 * MIB });
		const node = await t.run((ctx) => ctx.db.get("files_nodes", target.nodeId));
		expect(node?.assetId).toBe(newest.assetId);
		expect(node?.readOnly).toBe(true);
		expect(
			await asUser.query(api.files_metadata.get_entries, {
				membershipId: fixture.membershipId,
				fileNodeId: target.nodeId,
			}),
		).toEqual([{ key: "source", value: "member" }]);

		expect(
			await asUser.mutation(api.files_nodes.read_only_set, {
				readOnly: false,
				membershipId: fixture.membershipId,
				nodeId: target.nodeId,
			}),
		).toEqual({ _yay: null });
		expect(
			(await call({ t, path: DELETE_PATH, bearer: sealed, body: { idempotencyKey: "delete", targetKey: "recording" } }))
				.status,
		).toBe(200);
		expect((await t.run((ctx) => ctx.db.get("files_nodes", target.nodeId)))?.archiveOperationId).toBeDefined();
	});

	test("requires the Read-only capability and Can edit before writing a target", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		await t.run(async (ctx) => {
			await ctx.db.patch("plugins_workspace_installations", fixture.installationId, {
				acceptedCapabilities: SERVICE_CAPABILITIES.filter(
					(capability) => capability !== "workspace.files.manage-read-only",
				),
			});
		});
		const missingCapability = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({ readOnly: true }),
		});
		expect(missingCapability.status).toBe(403);
		expect(await read_targets(t)).toHaveLength(0);

		await t.run(async (ctx) => {
			await ctx.db.patch("plugins_workspace_installations", fixture.installationId, {
				acceptedCapabilities: SERVICE_CAPABILITIES,
			});
		});
		const memberUserId = await t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: null });
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await access_control_db_ensure_role_assignment(ctx, {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId,
				role: "member",
				now,
			});
			return userId;
		});
		await t.run(async (ctx) => test_mocks_fill_db_with.plan(ctx, { userId: memberUserId, plan: "Pro" }));
		const memberSealed = await seal_token({
			t,
			fixture,
			destinationPathPrefix: "/meetings",
			actorUserId: memberUserId,
		});
		const writable = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: memberSealed,
			body: target_body({ readOnly: false }),
		});
		expect(writable.status, await writable.clone().text()).toBe(200);
		expect(await read_targets(t)).toHaveLength(1);

		const editorCreate = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: memberSealed,
			body: target_body({ path: "/meetings/meeting-1/locked.mp4", targetKey: "locked", readOnly: true }),
		});
		expect(editorCreate.status).toBe(200);

		expect(await read_targets(t)).toHaveLength(2);
		await t.run(async (ctx) => {
			await ctx.db.patch("plugins_workspace_installations", fixture.installationId, {
				acceptedCapabilities: SERVICE_CAPABILITIES.filter(
					(capability) => capability !== "workspace.files.manage-read-only",
				),
			});
		});
		// Neither management nor the policy capability is needed to delete an unprotected target.
		expect(
			(
				await call({
					t,
					path: DELETE_PATH,
					bearer: memberSealed,
					body: { idempotencyKey: "delete", targetKey: "recording" },
				})
			).status,
		).toBe(200);
	});

	test("a selected account on an ancestor above the destination folder does not block create below it", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: fixture.userId });
		const readOnly = true;
		// destinationNodeId is the sealed /meetings folder. The new file's parent is
		// /meetings/meeting-1, so this ancestor lock does not block create.
		expect(
			await asUser.mutation(api.files_nodes.read_only_set, {
				membershipId: fixture.membershipId,
				nodeId: target.destinationNodeId,
				readOnly,
			}),
		).toEqual({ _yay: null });

		const created = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({
				targetKey: "next",
				path: "/meetings/meeting-1/next.mp4",
			}),
		});
		expect(created.status).toBe(200);
		expect(await read_targets(t)).toHaveLength(2);

		// Creating a child still checks the destination folder itself. A matching selected
		// account still refuses a direct-only service: the parent rule is not the new child's
		// own rule.
		const meetingFolderId = await t.run(async (ctx) => {
			const nodes = await ctx.db.query("files_nodes").collect();
			const meeting = nodes.find((node) => node.path === "/meetings/meeting-1");
			if (!meeting) {
				throw new Error("Expected the meeting folder");
			}
			return meeting._id;
		});
		expect(
			await asUser.mutation(api.files_nodes.read_only_set, {
				membershipId: fixture.membershipId,
				nodeId: meetingFolderId,
				readOnly,
			}),
		).toEqual({ _yay: null });
		const refused = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({
				targetKey: "later",
				path: "/meetings/meeting-1/later.mp4",
			}),
		});
		expect(refused.status).toBe(409);
		expect(await read_targets(t)).toHaveLength(2);
	});

	test("allows 16 targets per upload run, including exact replays, and refuses a seventeenth", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		const bodies = Array.from({ length: 16 }, (_, index) =>
			target_body({
				targetKey: `file-${index}`,
				path: `/meetings/meeting-1/file-${index}.bin`,
				contentType: "application/octet-stream",
				size: 1,
			}),
		);

		for (const body of bodies) {
			expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body })).status).toBe(200);
		}
		expect(await read_targets(t)).toHaveLength(16);
		expect(await read_quota(t, fixture)).toBeNull();

		// The limit bounds new targets, not idempotent retries of a target already inside the run.
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: bodies[15] })).status).toBe(200);
		expect(await read_quota(t, fixture)).toBeNull();

		const refused = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({
				targetKey: "file-16",
				path: "/meetings/meeting-1/file-16.bin",
				contentType: "application/octet-stream",
				size: 1,
			}),
		});
		expect(refused.status).toBe(400);
		expect(await refused.json()).toEqual({
			message: "An upload run holds at most 16 targets",
			errorCode: "invalid_input",
		});
		expect(await read_targets(t)).toHaveLength(16);
		expect(await read_quota(t, fixture)).toBeNull();
		expect(await t.run(async (ctx) => ctx.db.query("files_r2_assets").collect())).toHaveLength(16);
		expect(
			await t.run(async (ctx) =>
				ctx.db
					.query("files_nodes")
					.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
						q
							.eq("organizationId", fixture.organizationId)
							.eq("workspaceId", fixture.workspaceId)
							.eq("moveCohortId", undefined)
							.eq("path", "/meetings/meeting-1/file-16.bin")
							.eq("archiveOperationId", null),
					)
					.first(),
			),
		).toBeNull();
	});

	test("creates a target with a forced-skipProcessing asset and answers a replay with the same file", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });

		const body = target_body();
		const first = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body });
		expect(first.status).toBe(200);
		const firstBody = (await first.json()) as {
			state: string;
			path: string;
			nodeId: string;
			uploadUrl: string;
			headers: Record<string, string>;
		};
		expect(firstBody.state).toBe("pending");
		expect(firstBody.uploadUrl).toContain("/assets/");
		expect(firstBody.headers).toEqual({ "Content-Type": "video/mp4", "If-None-Match": "*" });

		// The conversion/plugin pipeline is suppressed at the asset itself, not by a caller flag.
		const targets = await read_targets(t);
		expect(targets).toHaveLength(1);
		expect(targets[0]).toMatchObject({
			destinationPath: "/meetings",
			destinationNodeId: expect.any(String),
		});
		const asset = await t.run(async (ctx) => await ctx.db.get("files_r2_assets", targets[0]!.assetId));
		expect(asset?.processingWorkId).toBeNull();

		expect(await read_quota(t, fixture)).toBeNull();

		const replay = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body });
		expect(replay.status).toBe(200);
		const replayBody = (await replay.json()) as { state: string; nodeId: string };
		expect(replayBody.state).toBe("pending");
		expect(replayBody.nodeId).toBe(firstBody.nodeId);
		expect(await read_targets(t)).toHaveLength(1);
		expect(await read_quota(t, fixture)).toBeNull();

		// The same target key describing a different file is a conflict, not a second file.
		const conflicting = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: { ...body, size: 5 * MIB } });
		expect(conflicting.status).toBe(409);
	});

	test("stamps the plugin source, the original name and the plugin name on a created target", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);

		const target = (await read_targets(t))[0]!;
		await test_finish_file_index(t, target.nodeId);
		const metadataDocs = await t.run(async (ctx) =>
			ctx.db
				.query("files_metadata_docs")
				.withIndex("by_organization_workspace_source_fileNode_fieldPath", (q) =>
					q
						.eq("organizationId", fixture.organizationId)
						.eq("workspaceId", fixture.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", target.nodeId),
				)
				.collect(),
		);
		expect(
			Object.fromEntries(
				metadataDocs.filter((doc) => doc.docKind === "value").map((doc) => [doc.fieldPath, doc.searchValue]),
			),
		).toEqual({
			"metadata.source": "plugin",
			"metadata.original-name": "recording.mp4",
			"metadata.plugin-name": "council",
		});
	});

	test("a markdown target runs the upload conversion and still settles committed", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });

		const created = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({
				targetKey: "transcript_markdown",
				path: "/meetings/meeting-1/transcript.md",
				contentType: "text/markdown",
				size: 1024,
			}),
		});
		expect(created.status).toBe(200);

		// The editable-text name leaves the processing marker unset, so the R2 event finalizer
		// starts the same conversion a member upload gets. Non-text targets stay forced to null.
		const target = (await read_targets(t))[0]!;
		const asset = await t.run(async (ctx) => await ctx.db.get("files_r2_assets", target.assetId));
		expect(asset?.processingWorkId).toBeUndefined();

		const enqueueActionSpy = vi
			.spyOn(Workpool.prototype, "enqueueAction")
			.mockResolvedValue("work_service_transcript" as never);
		try {
			await simulate_finalizer({ t, fixture, target, size: 1024 });
			expect(enqueueActionSpy).toHaveBeenCalledTimes(1);
			expect(enqueueActionSpy.mock.calls[0]![2]).toMatchObject({ assetId: target.assetId });
		} finally {
			enqueueActionSpy.mockRestore();
		}
		const converting = await t.run(async (ctx) => await ctx.db.get("files_r2_assets", target.assetId));
		expect(converting?.processingWorkId).toBe("work_service_transcript");

		// The books do not wait for the conversion: finalize answers committed from the canonical
		// object alone.
		const finalized = await call({
			t,
			path: FINALIZE_PATH,
			bearer: sealed,
			body: {
				idempotencyKey: "meeting-1",
				targetKey: "transcript_markdown",
			},
		});
		expect(finalized.status).toBe(200);
		expect(await finalized.json()).toMatchObject({ state: "committed", actualBytes: 1024 });
	});

	test("remint keeps the file and target but creates a new attempt before retiring the old key", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const targetBefore = (await read_targets(t))[0]!;
		const assetBefore = await t.run(async (ctx) => await ctx.db.get("files_r2_assets", targetBefore.assetId));

		const response = await call({
			t,
			path: REMINT_PATH,
			bearer: sealed,
			body: { idempotencyKey: "meeting-1", targetKey: "recording" },
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as { state: string; nodeId: string; uploadUrl: string };
		expect(body.state).toBe("pending");
		expect(body.nodeId).toBe(String(targetBefore.nodeId));
		const targetAfter = (await read_targets(t))[0]!;
		expect(targetAfter._id).toBe(targetBefore._id);
		expect(targetAfter.assetId).not.toBe(targetBefore.assetId);
		expect(body.uploadUrl).toContain(targetAfter.assetId);
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", targetBefore.nodeId))).toMatchObject({
			assetId: targetAfter.assetId,
		});

		// Only the newest asset stays live. The old receipt and deletion job outlive its asset doc.
		expect(await read_targets(t)).toHaveLength(1);
		const assets = await t.run(async (ctx) => await ctx.db.query("files_r2_assets").collect());
		expect(assets).toHaveLength(1);
		expect(assets[0]!._id).toBe(targetAfter.assetId);
		expect(await t.run(async (ctx) => ctx.db.query("plugin_service_storage_attempts").collect())).toHaveLength(2);
		expect(await t.run(async (ctx) => ctx.db.query("files_r2_object_deletion_jobs").collect())).toEqual([
			expect.objectContaining({
				r2Key: `organizations/${fixture.organizationId}/workspaces/${fixture.workspaceId}/assets/${targetBefore.assetId}`,
				putMayArriveUntil: assetBefore!.uploadUrlExpiresAt! + 5 * 60 * 1000,
			}),
		]);
		expect(await read_quota(t, fixture)).toBeNull();
		// The URL window moved forward so the next PUT fits inside it.
		expect(assets[0]!.uploadUrlExpiresAt).toBeGreaterThanOrEqual(assetBefore!.uploadUrlExpiresAt!);
	});

	test("pending retry waits for its Move capture without changing the accepted attempt", async () => {
		const t = test_convex({ transactionLimits: true });
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: fixture.userId });
		const destination = await asOwner.mutation(api.files_nodes.create_folder_node, {
			membershipId: fixture.membershipId,
			parentId: target.destinationNodeId,
			path: "moved",
		});
		if (destination._nay) throw new Error(destination._nay.message);
		const started = await asOwner.mutation(api.files_transfer.accept_input, {
			membershipId: fixture.membershipId,
			requestId: crypto.randomUUID(),
			kind: "move",
			expectedSourceCount: 1,
			sourceIds: [target.nodeId],
			targetParentId: destination._yay.nodeId,
		});
		if (started._nay) throw new Error(started._nay.message);
		expect(
			await asOwner.mutation(api.files_transfer.seal, {
				membershipId: fixture.membershipId,
				runId: started._yay.runId,
			}),
		).toEqual({ _yay: null });
		const readAttempt = () =>
			t.run(async (ctx) => ({
				target: await ctx.db.get("plugin_service_storage_targets", target._id),
				assets: await ctx.db.query("files_r2_assets").collect(),
				attempts: await ctx.db.query("plugin_service_storage_attempts").collect(),
				deletions: await ctx.db.query("files_r2_object_deletion_jobs").collect(),
			}));
		let checked = false;
		await test_finish_transfer_run(asOwner, started._yay.runId, async () => {
			if (checked) return;
			const captured = await t.run((ctx) =>
				ctx.db
					.query("files_move_source_reservations")
					.withIndex("by_source", (q) => q.eq("source.kind", "saved").eq("source.id", target.nodeId))
					.first(),
			);
			if (!captured) return;
			const before = await readAttempt();
			for (const path of [CREATE_TARGET_PATH, REMINT_PATH]) {
				await expect(
					call({
						t,
						path,
						bearer: sealed,
						body: path === CREATE_TARGET_PATH ? target_body() : { idempotencyKey: "meeting-1", targetKey: "recording" },
					}),
					"a captured retry returns a typed busy reply",
				).resolves.toMatchObject({ status: 409 });
			}
			expect(await readAttempt(), "busy retries leave the accepted attempt intact").toEqual(before);
			checked = true;
		});
		expect(checked, "the real Move captured the pending upload").toBe(true);
		const resumed = await call({
			t,
			path: REMINT_PATH,
			bearer: sealed,
			body: { idempotencyKey: "meeting-1", targetKey: "recording" },
		});
		expect(resumed.status, await resumed.clone().text()).toBe(200);
		expect(await resumed.json()).toMatchObject({ state: "pending", nodeId: String(target.nodeId) });
		expect((await read_targets(t))[0]?.assetId).not.toBe(target.assetId);
	});

	test.each(["before", "after", "oversized", "missing", "delete", "retire", "discard"] as const)(
		"upload holds: %s",
		async (mode) => {
			const t = test_convex({ transactionLimits: true });
			const fixture = await seed_installation(t);
			const sealed = await seal_token({ t, fixture });
			expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
			const target = (await read_targets(t))[0]!;
			const node = await t.run((ctx) => ctx.db.get("files_nodes", target.nodeId));
			if (!node || node.parentId === "root") throw new Error("Expected a meeting folder");
			const parentId = node.parentId;
			if (mode === "missing") await t.run((ctx) => ctx.db.delete("files_r2_assets", target.assetId));
			const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: fixture.userId });
			// Yield at each real transaction so both sides of capture can be tested.
			const join = vi.spyOn(pending_overlay, "files_pending_overlay_db_can_join_step").mockResolvedValue(false);
			onTestFinished(() => join.mockRestore());
			const destination = await asOwner.mutation(api.files_nodes.create_folder_node, {
				membershipId: fixture.membershipId,
				parentId: target.destinationNodeId,
				path: "moved",
			});
			if (destination._nay) throw new Error(destination._nay.message);
			const started = await asOwner.mutation(api.files_transfer.accept_input, {
				membershipId: fixture.membershipId,
				requestId: crypto.randomUUID(),
				kind: "move",
				expectedSourceCount: 1,
				sourceIds: [parentId],
				targetParentId: destination._yay.nodeId,
			});
			if (started._nay) throw new Error(started._nay.message);
			expect(
				await asOwner.mutation(api.files_transfer.seal, {
					membershipId: fixture.membershipId,
					runId: started._yay.runId,
				}),
			).toEqual({ _yay: null });
			const actualBytes = mode === "oversized" ? 5 * MIB : 3 * MIB;
			const event = {
				assetId: target.assetId,
				r2Key: `organizations/${fixture.organizationId}/workspaces/${fixture.workspaceId}/assets/${target.assetId}`,
				size: actualBytes,
				etag: "etag-service-upload",
				eventId: `service-upload-test-${String(target._id)}`,
			};
			const cleanupNow = Date.now() + 9 * 24 * 60 * 60 * 1000;
			const snapshot = () =>
				t.run(async (ctx) => ({
					target: await ctx.db.get("plugin_service_storage_targets", target._id),
					asset: await ctx.db.get("files_r2_assets", target.assetId),
					node: await ctx.db.get("files_nodes", target.nodeId),
					deletions: await ctx.db.query("files_r2_object_deletion_jobs").collect(),
				}));
			let checked = false;
			await test_finish_transfer_run(
				asOwner,
				started._yay.runId,
				async () => {
					if (checked) return;
					const holds = await t.run(async (ctx) => ({
						parent: await ctx.db
							.query("files_move_source_reservations")
							.withIndex("by_source", (q) => q.eq("source.kind", "saved").eq("source.id", parentId))
							.first(),
						child: await ctx.db
							.query("files_move_source_reservations")
							.withIndex("by_source", (q) => q.eq("source.kind", "saved").eq("source.id", node._id))
							.first(),
					}));
					if (holds.parent?.mode !== "children" || Boolean(holds.child) !== (mode === "after" || mode === "retire"))
						return;
					const before = await snapshot();
					if (mode === "missing" || mode === "delete") {
						for (const path of mode === "missing" ? [CREATE_TARGET_PATH, REMINT_PATH, FINALIZE_PATH] : [DELETE_PATH]) {
							await expect(
								call({
									t,
									path,
									bearer: sealed,
									body:
										path === CREATE_TARGET_PATH
											? target_body()
											: { idempotencyKey: "meeting-1", targetKey: "recording" },
								}),
								"membership changes return typed busy",
							).resolves.toMatchObject({ status: 409 });
						}
						expect(await snapshot(), "busy membership changes write nothing").toEqual(before);
					} else if (mode === "discard") {
						await expect(
							asOwner.mutation(api.files_nodes.discard_failed_upload_node, {
								membershipId: fixture.membershipId,
								nodeId: target.nodeId,
							}),
							"failed-upload discard returns typed busy",
						).resolves.toMatchObject({ _nay: { name: "move_busy" } });
						expect(await snapshot(), "busy discard writes nothing").toEqual(before);
					} else if (mode === "retire") {
						await expect(
							t.mutation(internal.r2.retire_missing_upload, { assetId: target.assetId, _test_now: cleanupNow }),
							"cleanup waits without throwing",
						).resolves.toBeNull();
						expect(await snapshot(), "busy retirement writes nothing").toEqual(before);
					} else {
						await expect(
							t.mutation(internal.r2.process_uploaded_asset_event, event),
							"accepted completion returns normally",
						).resolves.toEqual({ _yay: null });
						const waiters = await t.run((ctx) => ctx.db.query("files_move_waiters").collect());
						if (mode === "before") {
							expect(waiters, "valid completion does not inherit the parent hold").toHaveLength(0);
							expect((await snapshot()).asset).toMatchObject({ size: actualBytes, r2Key: event.r2Key });
						} else {
							expect(waiters, "blocked completion keeps its event bytes").toEqual([
								expect.objectContaining({
									worker: {
										kind: "upload",
										id: target.assetId,
										resume: {
											kind: "event",
											r2Key: event.r2Key,
											size: actualBytes,
											etag: event.etag,
											eventId: event.eventId,
										},
									},
								}),
							]);
							expect(await snapshot(), "paused completion writes no content or deletion").toEqual(before);
							expect(await read_quota(t, fixture)).toBeNull();
						}
					}
					checked = true;
				},
				{ stepwise: true },
			);
			expect(checked, "the real Move reached the requested hold boundary").toBe(true);
			if (mode === "missing" || mode === "delete") {
				const response = await call({
					t,
					path: mode === "missing" ? FINALIZE_PATH : DELETE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "meeting-1", targetKey: "recording" },
				});
				expect(response.status, await response.clone().text()).toBe(200);
				expect((await snapshot()).node).toBeNull();
			} else if (mode === "discard") {
				expect(
					await asOwner.mutation(api.files_nodes.discard_failed_upload_node, {
						membershipId: fixture.membershipId,
						nodeId: target.nodeId,
					}),
				).toEqual({ _yay: { removed: true } });
			} else if (mode === "retire") {
				await t.mutation(internal.r2.retire_missing_upload, { assetId: target.assetId, _test_now: cleanupNow });
				expect((await snapshot()).asset).toMatchObject({ uploadRetiredAt: cleanupNow });
			} else {
				if (mode !== "before") {
					const scheduled = await t.run(async (ctx) =>
						(await ctx.db.system.query("_scheduled_functions").collect()).filter(
							(job) => job.name === "r2:process_uploaded_asset_event",
						),
					);
					expect(
						scheduled.map((job) => job.args),
						"wake preserves the complete event",
					).toEqual([[event]]);
				}
				await t.mutation(internal.r2.process_uploaded_asset_event, event);
				await t.mutation(internal.r2.process_uploaded_asset_event, event);
				expect((await read_quota(t, fixture))?.usedCount ?? 0, "replay charges actual bytes once").toBe(
					mode === "oversized" ? 0 : actualBytes,
				);
				const after = await snapshot();
				expect(after.target?.state).toBe(mode === "oversized" ? "released" : "committed");
				if (mode === "oversized") expect(after.node).toBeNull();
				else
					expect(after.node).toMatchObject({
						contentByteSize: actualBytes,
						path: "/meetings/moved/meeting-1/recording.mp4",
					});
			}
		},
	);

	test("remint sets the file byte size to the new attempt's declared size", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const targetBefore = (await read_targets(t))[0]!;
		// Model an R2 event that set the old asset's real size. A new file already holds the declared
		// size, so only a different value shows whether remint writes the new asset's size.
		await t.run(async (ctx) => ctx.db.patch("files_nodes", targetBefore.nodeId, { contentByteSize: 1 }));

		const response = await call({
			t,
			path: REMINT_PATH,
			bearer: sealed,
			body: { idempotencyKey: "meeting-1", targetKey: "recording" },
		});
		expect(response.status).toBe(200);
		const sized = await t.run(async (ctx) => {
			const node = await ctx.db.get("files_nodes", targetBefore.nodeId);
			const asset = node?.assetId ? await ctx.db.get("files_r2_assets", node.assetId) : null;
			return { assetId: node?.assetId, contentByteSize: node?.contentByteSize, assetSize: asset?.size };
		});
		expect(sized.assetId).not.toBe(targetBefore.assetId);
		expect(sized.assetSize).toBe(targetBefore.declaredBytes);
		expect(sized.contentByteSize).toBe(sized.assetSize);
	});

	test.each(["before", "after"] as const)(
		"keeps the newer file when the larger old attempt arrives %s it",
		async (order) => {
			const t = test_convex();
			const fixture = await seed_installation(t);
			const sealed = await seal_token({ t, fixture });
			const body = target_body();
			expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body })).status).toBe(200);
			const first = (await read_targets(t))[0]!;
			const firstAsset = await t.run(async (ctx) => ctx.db.get("files_r2_assets", first.assetId));
			const meterBefore = await read_meter(t, fixture);

			expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body })).status).toBe(200);
			const newest = (await read_targets(t))[0]!;
			expect(newest.assetId).not.toBe(first.assetId);
			const lateEvent = {
				bucket: firstAsset!.r2Bucket,
				key: `organizations/${fixture.organizationId}/workspaces/${fixture.workspaceId}/assets/${first.assetId}`,
				size: 12 * MIB,
				eventId: "older-service-attempt",
			};
			if (order === "before") {
				await t.mutation(internal.r2.record_untracked_asset_event, lateEvent);
				expect((await read_targets(t))[0]).toMatchObject({
					state: "pending",
					assetId: newest.assetId,
					actualBytes: null,
					chargedBytes: 0,
				});
			}
			await simulate_finalizer({ t, fixture, target: newest, size: 3 * MIB });
			if (order === "after") {
				await t.mutation(internal.r2.record_untracked_asset_event, lateEvent);
			}
			await t.mutation(internal.r2.record_untracked_asset_event, lateEvent);

			expect((await read_targets(t))[0]).toMatchObject({
				_id: first._id,
				nodeId: first.nodeId,
				assetId: newest.assetId,
				state: "committed",
				actualBytes: 3 * MIB,
				chargedBytes: 3 * MIB,
			});
			expect(await t.run(async (ctx) => ctx.db.get("files_nodes", first.nodeId))).toMatchObject({
				assetId: newest.assetId,
			});
			expect((await read_quota(t, fixture))?.usedCount).toBe(3 * MIB);
			expect((await read_meter(t, fixture)).balance).toBe(meterBefore.balance - 1);
			const finalized = await call({
				t,
				path: FINALIZE_PATH,
				bearer: sealed,
				body: {
					idempotencyKey: body.idempotencyKey,
					targetKey: body.targetKey,
				},
			});
			expect(await finalized.json()).toMatchObject({ state: "committed", actualBytes: 3 * MIB });

			// Deleting the older object cannot retire the target that now owns the newer file.
			const oldJob = await t.run(async (ctx) =>
				ctx.db
					.query("files_r2_object_deletion_jobs")
					.withIndex("by_r2_key", (q) => q.eq("r2Key", lateEvent.key))
					.first(),
			);
			await t.mutation(internal.r2_client.settle_object_deletion_job, {
				jobId: oldJob!._id,
				generation: oldJob!.generation,
				deletedAt: oldJob!.putMayArriveUntil!,
			});
			expect((await read_targets(t))[0]).toMatchObject({ state: "committed", assetId: newest.assetId });
			expect(await t.run(async (ctx) => ctx.db.query("plugin_service_storage_attempts").collect())).toHaveLength(2);
		},
	);

	test("finalize reports the R2 event settlement and replays it without another charge", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);

		const early = await call({
			t,
			path: FINALIZE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "meeting-1", targetKey: "recording" },
		});
		expect(early.status).toBe(200);
		expect(((await early.json()) as { state: string }).state).toBe("pending");

		// The finalizer confirms a 3 MiB object against a 4 MiB declaration.
		const target = (await read_targets(t))[0]!;
		const meterBefore = await read_meter(t, fixture);
		await simulate_finalizer({ t, fixture, target, size: 3 * MIB });

		const settled = await call({
			t,
			path: FINALIZE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "meeting-1", targetKey: "recording" },
		});
		expect(settled.status).toBe(200);
		expect(await settled.json()).toMatchObject({ state: "committed", actualBytes: 3 * MIB });

		// The stored size is charged, not the 4 MiB the service declared. The guess never reaches the
		// books; only what R2 confirmed does.
		expect((await read_quota(t, fixture))?.usedCount).toBe(3 * MIB);

		// The commit also billed one file save. The anonymous meter stores no externalId, so the
		// event's externalId grammar is pinned in billing.test.ts instead.
		const meterSettled = await read_meter(t, fixture);
		expect(meterSettled.balance).toBe(meterBefore.balance - 1);
		expect(meterSettled.consumedUnits).toBe(meterBefore.consumedUnits + 1);

		// A finalize replay answers the same, moves no bytes, and charges nothing again.
		const replay = await call({
			t,
			path: FINALIZE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "meeting-1", targetKey: "recording" },
		});
		expect(replay.status).toBe(200);
		expect(await replay.json()).toMatchObject({ state: "committed", actualBytes: 3 * MIB });
		expect((await read_quota(t, fixture))?.usedCount).toBe(3 * MIB);
		expect(await read_meter(t, fixture)).toEqual(meterSettled);

		// Remint after canonicalization also answers committed instead of minting a useless URL.
		const remint = await call({
			t,
			path: REMINT_PATH,
			bearer: sealed,
			body: { idempotencyKey: "meeting-1", targetKey: "recording" },
		});
		expect(remint.status).toBe(200);
		expect(await remint.json()).toMatchObject({ state: "committed", actualBytes: 3 * MIB });
	});

	test("a purged payer makes the R2 settlement reject instead of committing for free", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;

		// Deleting the payer between create-target and the R2 event models a purge race. The billing
		// emit throws, which rolls back the whole settlement so the R2 event retries instead of
		// committing a save nobody paid for.
		await t.run(async (ctx) => {
			await ctx.db.delete("users", fixture.userId);
		});

		await expect(simulate_finalizer({ t, fixture, target, size: 3 * MIB })).rejects.toThrow("Upload payer not found");

		expect((await read_targets(t))[0]).toMatchObject({ state: "pending", actualBytes: null });
		expect(await read_quota(t, fixture)).toBeNull();
	});

	describe("published upload history", () => {
		async function stage_replacement() {
			vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
			const t = test_convex();
			const fixture = await seed_installation(t);
			const { membershipId, organizationId, workspaceId } = fixture;
			const bearer = await seal_token({ t, fixture });
			const body = target_body({ path: "/meetings/original.txt", contentType: "text/plain", size: 12 });
			expect((await call({ t, path: CREATE_TARGET_PATH, bearer, body })).status).toBe(200);
			const target = (await read_targets(t))[0]!;
			const { nodeId, assetId } = target;
			const owner = t.withIdentity({ issuer: "https://clerk.test", external_id: fixture.userId });
			mock_nodes_content_storage();
			onTestFinished(() => {
				vi.restoreAllMocks();
				vi.unstubAllGlobals();
			});
			const source = await test_create_saved_text_file(t, {
				membershipId,
				path: "/copy.txt",
				textContent: "Saved copy",
			});
			const staged = await prepare_agent_replacement({ t, db: fixture, nodeId }, source);
			const key = r2_create_asset_key({ organizationId, workspaceId, assetId });
			const bytes = "prior bytes";
			return { t, fixture, owner, body, target, key, bytes, source, staged };
		}

		test.each(["no PUT", "missing event"])("refuses an unfinished original and allows retry (%s)", async (mode) => {
			const { t, fixture, owner, target, key, bytes, staged } = await stage_replacement();
			const { membershipId, organizationId, workspaceId } = fixture;
			const { assetId, nodeId } = target;
			const read = () =>
				t.run(async (ctx) => ({
					node: await ctx.db.get("files_nodes", nodeId),
					proposal: await ctx.db.get("files_pending_updates", staged._id),
					target: await ctx.db.get("plugin_service_storage_targets", target._id),
					assets: await ctx.db.query("files_r2_assets").collect(),
					jobs: await ctx.db.query("files_r2_object_deletion_jobs").collect(),
					history: await ctx.db.query("files_snapshots").collect(),
					holds: await ctx.db.query("files_private_storage_reservations").collect(),
					quotas: await ctx.db.query("quotas").collect(),
				}));
			const before = await read();
			const meter = await read_meter(t, fixture);
			const message =
				"The original upload hasn't finished. Wait for it, then accept again. If the copy is still refused, discard it and copy again.";
			const accept = () =>
				owner.action(api.files_pending_updates.accept_file_pending_replacement, {
					membershipId,
					target: { kind: "saved", id: nodeId },
					pendingUpdateId: staged._id,
					reviewedRevision: staged.revision,
				});
			const review = () => accept_through_review_run({ asUser: owner, db: fixture }, staged);
			if (mode === "no PUT") {
				const result = await review();
				const items = await owner.query(api.files_pending_update_runs.list_items, {
					membershipId,
					runId: result!.run._id,
					paginationOpts: { cursor: null, numItems: 1 },
				});
				expect(items.page, "Review keeps the unfinished replacement pending").toMatchObject([
					{ status: "needs_review", message },
				]);
			} else {
				objects.set(key, bytes);
				expect((await accept())._nay?.message, "missing event keeps the original recoverable").toBe(message);
			}
			expect(await read()).toEqual(before);
			expect(await read_meter(t, fixture)).toEqual(meter);

			if (mode === "no PUT") {
				objects.set(key, bytes);
				await simulate_finalizer({ t, fixture, target, size: bytes.length });
				expect((await review())?.activity.progress?.completed).toBe(1);
			} else {
				vi.mocked(fetch).mockResolvedValueOnce(
					new Response(bytes, { headers: { "Content-Length": String(bytes.length), ETag: "prior" } }),
				);
				await t.action(internal.r2.recover_unfinalized_upload_publication, { organizationId, workspaceId, assetId });
				expect((await accept())._nay).toBeUndefined();
			}
			const after = await read();
			expect(after.proposal).toBeNull();
			expect(after.node?.assetId).toBe(staged.pendingReplacement!.assetId);
			expect(after.target).toMatchObject({ state: "committed", chargedBytes: bytes.length });
			expect(after.history.filter((row) => row.assetId === assetId)).toHaveLength(1);
			expect(after.jobs.some((job) => job.r2Key === key)).toBe(false);
			const settled = await read_meter(t, fixture);
			expect(settled.consumedUnits, "one upload and one text save").toBe(meter.consumedUnits + 2);
			await simulate_finalizer({ t, fixture, target, size: bytes.length });
			expect(await read_meter(t, fixture)).toEqual(settled);
			expect((await read_quota(t, fixture))?.usedCount).toBe(bytes.length);
		});

		test("a Review group from before the upload check refuses in its last step and keeps the draft and the upload event", async () => {
			const { t, fixture, owner, target, key, bytes, staged } = await stage_replacement();
			// The older code prepared and validated a group without this check.
			const check = vi.spyOn(files_nodes_db, "files_nodes_db_check_replacement_upload").mockResolvedValue(null);
			let waiting: Doc<"files_move_waiters">[] = [];
			test_spy_handler(run_move, async (handler, ctx, args) => {
				const { cohortId } = args as { cohortId: Id<"files_move_cohorts"> };
				const cohort = await t.run((ctx) => ctx.db.get("files_move_cohorts", cohortId));
				if (cohort?.workPhase === "publish" && waiting.length === 0) {
					check.mockRestore();
					objects.set(key, bytes);
					await simulate_finalizer({ t, fixture, target, size: bytes.length });
					waiting = await t.run((ctx) => ctx.db.query("files_move_waiters").collect());
				}
				return await handler(ctx, { ...(args as object), mode: "step" });
			});
			const review = () => accept_through_review_run({ asUser: owner, db: fixture }, staged);
			const refused = await review();
			expect(waiting, "the Move holds the file, so the upload event waits").toMatchObject([
				{ worker: { kind: "upload", id: target.assetId } },
			]);
			const items = await owner.query(api.files_pending_update_runs.list_items, {
				membershipId: fixture.membershipId,
				runId: refused!.run._id,
				paginationOpts: { cursor: null, numItems: 1 },
			});
			expect(items.page, "the last step checks the original again").toMatchObject([
				{
					status: "needs_review",
					message:
						"The original upload hasn't finished. Wait for it, then accept again. If the copy is still refused, discard it and copy again.",
				},
			]);
			expect(await t.run((ctx) => ctx.db.get("files_pending_updates", staged._id))).toEqual(staged);

			// Finish every job that is due now, so no leftover job runs during the second Review.
			await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(0));
			expect((await read_targets(t))[0], "the waiting event finishes the upload").toMatchObject({
				state: "committed",
				chargedBytes: bytes.length,
			});
			expect((await review())?.activity.progress?.completed).toBe(1);
			const after = await t.run((ctx) => ctx.db.get("files_nodes", target.nodeId));
			expect(after?.assetId).toBe(staged.pendingReplacement!.assetId);
		});

		test("the last step of a Review checks the originals past the first page", async () => {
			const { t, fixture, owner, target, staged } = await stage_replacement();
			const check = vi.spyOn(files_nodes_db, "files_nodes_db_check_replacement_upload").mockResolvedValue(null);
			let publishSteps = 0;
			let added: Id<"files_move_cohort_content">[] = [];
			test_spy_handler(run_move, async (handler, ctx, args) => {
				const { cohortId } = args as { cohortId: Id<"files_move_cohorts"> };
				const step = () => handler(ctx, { ...(args as object), mode: "step" });
				const read_phase = () => t.run(async (ctx) => (await ctx.db.get("files_move_cohorts", cohortId))?.workPhase);
				if ((await read_phase()) !== "publish") return await step();
				publishSteps++;
				check.mockRestore();
				// Fill the first page with docs that sort before the real one.
				if (publishSteps === 1)
					added = await t.run(async (ctx) => {
						const { _id, _creationTime, ...content } = (await ctx.db
							.query("files_move_cohort_content")
							.withIndex("by_cohort_node", (q) => q.eq("cohortId", cohortId))
							.unique())!;
						const ids: Id<"files_move_cohort_content">[] = [];
						for (let index = 0; index < files_move_content_PAGE_SIZE; index++)
							ids.push(
								await ctx.db.insert("files_move_cohort_content", {
									...content,
									nodeId: target.nodeId.replace(/^\d+/, (digits) =>
										String(index).padStart(digits.length, "0"),
									) as Id<"files_nodes">,
									prepared: null,
								}),
							);
						return ids;
					});
				const result = await step();
				// Keep them for the second step, so it must start after the first page. The cleanup must not see them.
				if (publishSteps === 2 || (await read_phase()) !== "publish")
					await t.run(async (ctx) => {
						for (const id of added.splice(0)) await ctx.db.delete("files_move_cohort_content", id);
					});
				return result;
			});
			await accept_through_review_run({ asUser: owner, db: fixture }, staged);
			expect(publishSteps, "a full page takes one more step").toBe(2);
			expect(await t.run((ctx) => ctx.db.get("files_pending_updates", staged._id))).toEqual(staged);
			expect((await t.run((ctx) => ctx.db.get("files_nodes", target.nodeId)))?.assetId).toBe(target.assetId);
		});

		test("Review keeps the proposal without suggesting retry for an expired original", async () => {
			const { t, fixture, owner, target, staged } = await stage_replacement();
			await t.mutation(internal.r2.retire_missing_upload, {
				assetId: target.assetId,
				_test_now: Date.now() + 8 * 24 * 60 * 60 * 1000,
			});
			const result = await accept_through_review_run({ asUser: owner, db: fixture }, staged);
			const items = await owner.query(api.files_pending_update_runs.list_items, {
				membershipId: fixture.membershipId,
				runId: result!.run._id,
				paginationOpts: { cursor: null, numItems: 1 },
			});
			expect(items.page, "expired uploads cannot finish").toMatchObject([
				{ status: "needs_review", message: "The original upload expired. This copy can't replace it." },
			]);
			expect(await t.run((ctx) => ctx.db.get("files_pending_updates", staged._id))).toEqual(staged);
		});

		async function accept_replacement(publication: "event" | "recovery" = "event") {
			const { t, fixture, owner, body, target, key, bytes, source, staged } = await stage_replacement();
			const { membershipId, organizationId, workspaceId } = fixture;
			const { nodeId, assetId } = target;
			objects.set(key, bytes);
			if (publication === "recovery") {
				vi.mocked(fetch).mockResolvedValueOnce(
					new Response(bytes, { headers: { "Content-Length": String(bytes.length), ETag: "prior" } }),
				);
				await t.action(internal.r2.recover_unfinalized_upload_publication, { organizationId, workspaceId, assetId });
			} else {
				await simulate_finalizer({ t, fixture, target, size: bytes.length });
			}
			expect((await read_targets(t))[0]).toMatchObject({ state: "committed", chargedBytes: bytes.length });
			const accepted = await owner.action(api.files_pending_updates.accept_file_pending_replacement, {
				membershipId,
				target: { kind: "saved", id: nodeId },
				pendingUpdateId: staged._id,
				reviewedRevision: staged.revision,
			});
			expect(accepted._nay).toBeUndefined();
			await test_finish_index_queue(t);
			const heads = await t.run((ctx) =>
				ctx.db
					.query("files_saved_content_heads")
					.withIndex("by_asset_retired", (q) => q.eq("assetId", assetId))
					.collect(),
			);
			for (const head of heads) {
				await t.mutation(internal.files_content_saves.retire, { headId: head._id });
				await t.mutation(internal.files_content_saves.discard, { headId: head._id });
			}
			const read = () =>
				t.run(async (ctx) => ({
					node: await ctx.db.get("files_nodes", nodeId),
					asset: await ctx.db.get("files_r2_assets", assetId),
					versions: await ctx.db
						.query("files_snapshots")
						.withIndex("by_asset", (q) => q.eq("assetId", assetId))
						.collect(),
					jobs: await ctx.db
						.query("files_r2_object_deletion_jobs")
						.withIndex("by_r2_key", (q) => q.eq("r2Key", key))
						.collect(),
				}));
			const directDelete = vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);
			await t.mutation(internal.files_nodes.cleanup_old_snapshots, {});
			const before = await read();
			expect(before.node?.assetId).not.toBe(assetId);
			expect(before.asset).toMatchObject({ kind: "upload", r2Key: key });
			expect(before.jobs).toHaveLength(0);
			expect(before.versions).toHaveLength(1);
			const version = before.versions[0]!;
			const args = { membershipId, nodeId, snapshotId: version._id };
			const download = await owner.action(api.files_nodes.create_file_snapshot_content_url, args);
			expect(await (await fetch(download!.url)).text()).toBe(bytes);
			return { t, fixture, owner, body, source, key, bytes, read, directDelete, before, version, args };
		}

		test("restores a retained original into a new object", async () => {
			const { owner, bytes, read, before, args, fixture } = await accept_replacement();
			const { membershipId, nodeId } = args;
			const { organizationId, workspaceId } = fixture;
			if (before.node?.collaborationEnabled) {
				const off = await owner.mutation(api.files_nodes_content.set_file_non_collaborative, {
					membershipId,
					nodeId,
					acknowledgeDropCollaborativeHistory: true,
				});
				expect(off._nay).toBeUndefined();
			}
			vi.spyOn(r2_server_side_copy, "copy_object").mockImplementation(async (_ctx, copy) => {
				objects.set(copy.destinationKey, objects.get(copy.sourceKey)!);
				return { outcome: "copied", size: bytes.length, etag: "copy" };
			});
			const restored = await owner.action(api.files_nodes_content.restore_snapshot_r2, {
				...args,
				sessionId: "restore",
			});
			expect(restored._nay).toBeUndefined();
			const current = await read();
			expect(current.node?.assetId).not.toBe(before.asset!._id);
			expect(current.node?.assetId).not.toBe(before.node!.assetId);
			expect(objects.get(r2_create_asset_key({ organizationId, workspaceId, assetId: current.node!.assetId! }))).toBe(
				bytes,
			);
			expect(current.asset).toEqual(before.asset);
			expect(current.jobs).toHaveLength(0);
		});

		test("keeps a Move's claim", async () => {
			const { t, fixture, read, before, version } = await accept_replacement();
			vi.setSystemTime(new Date("2026-01-10T12:00:00Z"));
			await t.run(async (ctx) => {
				const cohortId = await test_db_hold_move_slot(ctx, fixture);
				await ctx.db.insert("files_move_asset_claims", { cohortId, assetId: version.assetId });
			});
			await t.mutation(internal.files_nodes.cleanup_old_snapshots, {});
			expect(await read()).toEqual(before);
		});

		test("defers upload history while a Move holds just the file", async () => {
			const { t, fixture, read, before, args, directDelete } = await accept_replacement();
			vi.setSystemTime(new Date("2026-01-10T12:00:00Z"));
			await t.run((ctx) => test_db_hold_move_source(ctx, fixture, { kind: "saved", id: args.nodeId }));
			await expect(t.mutation(internal.files_nodes.cleanup_old_snapshots, {})).resolves.toEqual({
				deletedCount: 0,
				done: true,
			});
			expect(await read()).toEqual(before);
			expect(directDelete).not.toHaveBeenCalled();

			await t.run(async (ctx) => {
				const reservation = await ctx.db.query("files_move_source_reservations").unique();
				await ctx.db.delete("files_move_source_reservations", reservation!._id);
			});
			await t.mutation(internal.files_nodes.cleanup_old_snapshots, {});
			expect((await read()).jobs).toHaveLength(1);
		});

		test("rejects an upload pointing at the replacement key", async () => {
			const { t, version, before, read, directDelete, fixture } = await accept_replacement();
			const { organizationId, workspaceId } = fixture;
			vi.setSystemTime(new Date("2026-01-10T12:00:00Z"));
			const currentKey = r2_create_asset_key({ organizationId, workspaceId, assetId: before.node!.assetId! });
			await t.run((ctx) => ctx.db.patch("files_r2_assets", version.assetId, { r2Key: currentKey }));
			await expect(t.mutation(internal.files_nodes.cleanup_old_snapshots, {})).rejects.toThrow(
				"Snapshot does not match a published upload",
			);
			expect((await read()).versions).toEqual(before.versions);
			expect(directDelete).not.toHaveBeenCalled();
		});

		test.each(["another version", "another file"])("keeps the object used by %s", async (mode) => {
			const { t, before, read, version, source, directDelete } = await accept_replacement();
			if (mode === "another version") {
				vi.setSystemTime(new Date("2026-01-03T12:00:00Z"));
				const { _id, _creationTime, ...fields } = version;
				await t.run((ctx) => ctx.db.insert("files_snapshots", fields));
			} else {
				await t.run((ctx) => ctx.db.patch("files_nodes", source, { assetId: version.assetId }));
			}
			vi.setSystemTime(new Date("2026-01-10T12:00:00Z"));
			await t.mutation(internal.files_nodes.cleanup_old_snapshots, {});
			const after = await read();
			expect(after.versions).toHaveLength(mode === "another version" ? 1 : 0);
			expect(after.versions).not.toContainEqual(version);
			expect(after.asset).toEqual(before.asset);
			expect(after.jobs).toHaveLength(0);
			expect(directDelete).not.toHaveBeenCalled();
		});

		test.each(["event", "recovery"] as const)("expires only the original after %s", async (publication) => {
			const { t, fixture, owner, body, key, bytes, read, directDelete, before, args } =
				await accept_replacement(publication);
			const { membershipId, nodeId } = args;
			vi.setSystemTime(new Date("2026-01-10T12:00:00Z"));
			await expect(
				t.mutation(internal.files_nodes.cleanup_old_snapshots, {}),
				"expired upload history",
			).resolves.toMatchObject({
				deletedCount: 1,
			});
			const after = await read();
			expect(after.node).toEqual(before.node);
			expect(directDelete).not.toHaveBeenCalledWith(expect.anything(), key);
			expect((await read_targets(t))[0]?.state).toBe("committed");
			expect(after.versions).toHaveLength(0);
			expect(after.asset).toBeNull();
			expect(after.jobs).toHaveLength(1);
			const job = after.jobs[0]!;
			vi.spyOn(r2_confirmed_object_delete, "delete_object").mockImplementation(async (_ctx, deletedKey) => {
				objects.delete(deletedKey);
			});
			await t.action(internal.r2_client.process_object_deletion_job, { jobId: job._id, generation: job.generation });
			expect(objects.has(key)).toBe(false);
			expect((await read_targets(t))[0]).toMatchObject({ state: "released", chargedBytes: bytes.length });
			expect((await read_quota(t, fixture))?.usedCount).toBe(bytes.length);
			const deleted = await call({
				t,
				path: DELETE_PATH,
				bearer: await seal_token({ t, fixture }),
				body: { targetKey: body.targetKey, idempotencyKey: body.idempotencyKey },
			});
			expect(deleted.status).toBe(200);
			expect((await read()).node).toEqual(before.node);
			const current = await owner.action(api.r2.create_signed_download_url, { membershipId, fileNodeId: nodeId });
			if (current._nay) throw new Error(current._nay.message);
			expect(await (await fetch(current._yay.url)).text()).toBe("Saved copy");
		});
	});

	test("deleting the stored object retires the target and keeps its bytes charged", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		const canonicalKey = await simulate_finalizer({ t, fixture, target, size: 3 * MIB });
		expect(
			(
				await call({
					t,
					path: FINALIZE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "meeting-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);
		expect((await read_quota(t, fixture))?.usedCount).toBe(3 * MIB);

		// R2 confirms the canonical object is gone. Its receipt and target keep the charged history.
		const jobId = await t.run(async (ctx) => {
			return await ctx.db.insert("files_r2_object_deletion_jobs", {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				r2Key: canonicalKey,
				reason: "untracked_asset_event",
				generation: 1,
				failureCount: 0,
				nextAttemptAt: Date.now(),
			});
		});
		await t.mutation(internal.r2_client.settle_object_deletion_job, {
			jobId,
			generation: 1,
			deletedAt: Date.now(),
		});

		expect((await read_quota(t, fixture))?.usedCount).toBe(3 * MIB);
		expect((await read_targets(t))[0]).toMatchObject({ state: "released", chargedBytes: 3 * MIB });
		expect(await t.run(async (ctx) => ctx.db.query("plugin_service_storage_attempts").collect())).toHaveLength(1);
	});

	test("a pending target whose asset is missing is released and charges nothing", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		// Simulate a pending target whose associated asset no longer exists.
		await t.run(async (ctx) => {
			await ctx.db.delete("files_r2_assets", target.assetId);
		});

		const finalized = await call({
			t,
			path: FINALIZE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "meeting-1", targetKey: "recording" },
		});
		expect(finalized.status).toBe(200);
		expect(((await finalized.json()) as { state: string }).state).toBe("released");
		// The upload never produced a file and no bytes reached R2, so this target charged nothing.
		expect(await read_quota(t, fixture)).toBeNull();

		const reminted = await call({
			t,
			path: REMINT_PATH,
			bearer: sealed,
			body: { idempotencyKey: "meeting-1", targetKey: "recording" },
		});
		expect(reminted.status).toBe(409);
	});

	test("keeps a retired placeholder and remints while its old object is being deleted", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		const assetBefore = await t.run(async (ctx) => ctx.db.get("files_r2_assets", target.assetId));
		if (assetBefore?.uploadUrlExpiresAt === undefined) {
			throw new Error("Expected a service upload URL deadline");
		}
		const recoveryStartedAt = assetBefore.uploadUrlExpiresAt - 15 * 60 * 1000;
		const cleanupNow = recoveryStartedAt + 8 * 24 * 60 * 60 * 1000;

		await t.mutation(internal.r2.retire_missing_upload, {
			assetId: target.assetId,
			_test_now: cleanupNow,
		});
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", target.nodeId))).not.toBeNull();
		expect(await t.run(async (ctx) => ctx.db.get("files_r2_assets", target.assetId))).toMatchObject({
			uploadRetiredAt: cleanupNow,
		});
		expect((await read_targets(t))[0]).toMatchObject({ state: "pending" });
		// No bytes ever reached R2, so this target never charged anything.
		expect(await read_quota(t, fixture)).toBeNull();

		const jobs = await t.run(async (ctx) => ctx.db.query("files_r2_object_deletion_jobs").collect());
		expect(jobs).toHaveLength(1);
		expect(jobs[0]).toMatchObject({
			r2Key: `organizations/${fixture.organizationId}/workspaces/${fixture.workspaceId}/assets/${target.assetId}`,
			reason: "untracked_asset_event",
			assetId: target.assetId,
		});

		const reminted = await call({
			t,
			path: REMINT_PATH,
			bearer: sealed,
			body: {
				idempotencyKey: "meeting-1",
				targetKey: "recording",
			},
		});
		expect(reminted.status).toBe(200);
		const targetAfterRemint = (await read_targets(t))[0]!;
		const assetAfterRemint = await t.run(async (ctx) => ctx.db.get("files_r2_assets", targetAfterRemint.assetId));
		expect(targetAfterRemint.assetId).not.toBe(target.assetId);
		expect(assetAfterRemint).toMatchObject({
			unfinalizedExpiresAt: expect.any(Number),
		});
		expect(assetAfterRemint?.uploadRetiredAt).toBeUndefined();
		expect(targetAfterRemint).toMatchObject({ state: "pending", actualBytes: null });
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", target.nodeId))).toMatchObject({
			assetId: targetAfterRemint.assetId,
		});
		const oldJob = await t.run(async (ctx) => ctx.db.get("files_r2_object_deletion_jobs", jobs[0]!._id));
		expect(oldJob).not.toBeNull();
		await t.mutation(internal.r2_client.settle_object_deletion_job, {
			jobId: oldJob!._id,
			generation: oldJob!.generation,
			deletedAt: Math.max(cleanupNow, oldJob!.putMayArriveUntil ?? 0),
		});
		expect(await t.run(async (ctx) => ctx.db.get("files_r2_assets", targetAfterRemint.assetId))).toEqual(
			assetAfterRemint,
		);

		// The retry finishes. The stored size R2 confirmed is charged once, here.
		await simulate_finalizer({ t, fixture, target: targetAfterRemint, size: 3 * MIB });
		expect((await read_targets(t))[0]).toMatchObject({ state: "committed", actualBytes: 3 * MIB });
		expect((await read_quota(t, fixture))?.usedCount).toBe(3 * MIB);

		// Workspace deletion drains both attempt receipts before destination and target docs.
		const drainResults = [];
		for (let pass = 0; pass < 5; pass += 1) {
			drainResults.push(
				await t.run(async (ctx) =>
					public_api_service_uploads_db_drain_batch(ctx, {
						organizationId: fixture.organizationId,
						workspaceId: fixture.workspaceId,
						batchSize: 1,
					}),
				),
			);
		}
		expect(drainResults).toEqual([
			{ done: false, deletedCount: 1 },
			{ done: false, deletedCount: 1 },
			{ done: false, deletedCount: 1 },
			{ done: false, deletedCount: 1 },
			{ done: true, deletedCount: 0 },
		]);
		expect(await t.run(async (ctx) => ctx.db.query("plugin_service_storage_destinations").collect())).toEqual([]);
		expect(await t.run(async (ctx) => ctx.db.query("plugin_service_storage_attempts").collect())).toEqual([]);
		expect(await read_targets(t)).toEqual([]);
	});

	test("retires a dead service attempt even while its placeholder is read-only", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		const asset = await t.run(async (ctx) => ctx.db.get("files_r2_assets", target.assetId));
		if (asset?.uploadUrlExpiresAt === undefined) {
			throw new Error("Expected a service upload URL deadline");
		}
		await t.run(async (ctx) => {
			await ctx.db.patch("files_nodes", target.nodeId, {
				readOnly: true,
			});
		});

		const recoveryStartedAt = asset.uploadUrlExpiresAt - 15 * 60 * 1000;
		const retireNow = recoveryStartedAt + 8 * 24 * 60 * 60 * 1000;
		await t.mutation(internal.r2.retire_missing_upload, {
			assetId: target.assetId,
			_test_now: retireNow,
		});
		// No bytes ever arrived, so the old attempt retires. The lock stops new writes,
		// not cleanup of a dead attempt. The target stays pending, so remint can revive it.
		expect(await t.run(async (ctx) => ctx.db.get("files_r2_assets", target.assetId))).toMatchObject({
			uploadRetiredAt: retireNow,
		});
		expect(await t.run(async (ctx) => ctx.db.query("files_r2_object_deletion_jobs").collect())).toHaveLength(1);
		expect((await read_targets(t))[0]).toMatchObject({ state: "pending" });

		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		expect(
			(
				await call({
					t,
					path: REMINT_PATH,
					bearer: sealed,
					body: {
						idempotencyKey: "meeting-1",
						targetKey: "recording",
					},
				})
			).status,
		).toBe(200);
		const newest = (await read_targets(t))[0]!;
		expect(newest.assetId).not.toBe(target.assetId);
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", target.nodeId))).toMatchObject({
			assetId: newest.assetId,
		});
	});
});

describe("service upload delete", () => {
	test("force still validates the exact upload target", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ readOnly: true }) })).status,
		).toBe(200);
		const target = (await read_targets(t))[0]!;

		await t.run((ctx) =>
			ctx.db.patch("plugin_service_storage_targets", target._id, { destinationNodeId: target.nodeId }),
		);
		expect(
			(await call({ t, path: DELETE_PATH, bearer: sealed, body: { idempotencyKey: "delete", targetKey: "recording" } }))
				.status,
		).toBe(409);

		await t.run((ctx) =>
			ctx.db.patch("plugin_service_storage_targets", target._id, { destinationNodeId: target.destinationNodeId }),
		);
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: fixture.userId });
		const args = { membershipId: fixture.membershipId, nodeId: target.nodeId };
		expect(await asUser.mutation(api.files_nodes.read_only_set, { ...args, readOnly: true })).toEqual({ _yay: null });
		expect(
			(await call({ t, path: DELETE_PATH, bearer: sealed, body: { idempotencyKey: "delete", targetKey: "recording" } }))
				.status,
		).toBe(409);

		expect(
			await asUser.mutation(api.files_nodes.read_only_set, {
				...args,
				readOnly: true,
			}),
		).toEqual({ _yay: null });
		expect(
			(
				await call({
					t,
					path: DELETE_PATH,
					bearer: sealed,
					body: { force: true, idempotencyKey: "delete", targetKey: "recording" },
				})
			).status,
		).toBe(200);
		expect(await t.run((ctx) => ctx.db.get("files_nodes", target.nodeId))).toBeNull();
	});

	test("refuses the read-only cleanup exception after the capability is removed", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ readOnly: true }) })).status,
		).toBe(200);
		const target = (await read_targets(t))[0]!;
		await t.run(async (ctx) => {
			await ctx.db.patch("plugins_workspace_installations", fixture.installationId, {
				acceptedCapabilities: SERVICE_CAPABILITIES.filter(
					(capability) => capability !== "workspace.files.manage-read-only",
				),
			});
		});

		const refused = await call({
			t,
			path: DELETE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "delete", targetKey: "recording" },
		});
		expect(refused.status).toBe(409);
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", target.nodeId))).not.toBeNull();
	});

	test("refuses the read-only cleanup exception after its destination epoch closes", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ readOnly: true }) })).status,
		).toBe(200);
		const target = (await read_targets(t))[0]!;
		await t.run(async (ctx) => {
			const destination = await ctx.db
				.query("plugin_service_storage_destinations")
				.withIndex("by_organization_workspace_installation_destinationPath", (q) =>
					q
						.eq("organizationId", fixture.organizationId)
						.eq("workspaceId", fixture.workspaceId)
						.eq("installationId", fixture.installationId)
						.eq("destinationPath", target.destinationPath),
				)
				.unique();
			if (!destination) {
				throw new Error("Expected a service destination epoch");
			}
			await ctx.db.patch("plugin_service_storage_destinations", destination._id, {
				closedEpoch: target.destinationEpoch ?? 1,
			});
		});

		const refused = await call({
			t,
			path: DELETE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "delete", targetKey: "recording" },
		});
		expect(refused.status).toBe(404);
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", target.nodeId))).not.toBeNull();
	});

	test("archives a committed file under a newly sealed grant and keeps its content and bytes", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		const canonicalKey = await simulate_finalizer({ t, fixture, target, size: 3 * MIB });
		expect(
			(
				await call({
					t,
					path: FINALIZE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "meeting-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);
		expect((await read_quota(t, fixture))?.usedCount).toBe(3 * MIB);
		const metadataId = await t.run((ctx) =>
			ctx.db.insert("files_metadata_docs", {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				fileNodeId: target.nodeId,
				sourceKind: "committed",
				yjsSequence: 0,
				treePath: target.path,
				restrictedScopeNodeId: null,
				fieldPath: "service.recording",
				docKind: "field",
			}),
		);

		// Days later the meeting is deleted under a brand new grant sealed to the same destination.
		const laterSealed = await seal_token({ t, fixture });
		const body = { idempotencyKey: "delete-meeting-1", targetKey: "recording" };
		const first = await call({ t, path: DELETE_PATH, bearer: laterSealed, body });
		expect(first.status).toBe(200);
		expect(await first.json()).toEqual({ state: "deleted", paths: ["/meetings/meeting-1/recording.mp4"] });

		// A committed upload is a real member file. Delete archives it and preserves every dependent
		// row instead of running the placeholder-only hard delete helper over normal file history.
		const archived = await t.run(async (ctx) => ({
			node: await ctx.db.get("files_nodes", target.nodeId),
			asset: await ctx.db.get("files_r2_assets", target.assetId),
			metadata: await ctx.db.get("files_metadata_docs", metadataId),
			canonicalJob: await ctx.db
				.query("files_r2_object_deletion_jobs")
				.withIndex("by_r2_key", (q) => q.eq("r2Key", canonicalKey))
				.first(),
		}));
		expect(archived.node?.archiveOperationId).toBeTypeOf("string");
		expect(archived.asset).toMatchObject({ r2Key: canonicalKey, size: 3 * MIB });
		expect(archived.metadata).not.toBeNull();
		expect(archived.canonicalJob).toBeNull();
		expect((await read_quota(t, fixture))?.usedCount).toBe(3 * MIB);
		const marked = (await read_targets(t))[0]!;
		expect(marked).toMatchObject({ state: "released", actualBytes: 3 * MIB });
		expect(marked.deleteRequestedAt).toBeTypeOf("number");

		// Create and remint must not claim the archived file is still committed. Finalize reports the
		// released API state while the ordinary Files restore door still owns the archived node.
		const createDuringDelete = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() });
		expect(createDuringDelete.status).toBe(409);
		expect(await createDuringDelete.json()).toEqual({
			message: "This target was already released",
			errorCode: "upload_released",
		});
		const remintDuringDelete = await call({
			t,
			path: REMINT_PATH,
			bearer: sealed,
			body: {
				idempotencyKey: "meeting-1",
				targetKey: "recording",
			},
		});
		expect(remintDuringDelete.status).toBe(409);
		expect(await remintDuringDelete.json()).toEqual({
			message: "This target was already released",
			errorCode: "upload_released",
		});
		const finalizeDuringDelete = await call({
			t,
			path: FINALIZE_PATH,
			bearer: sealed,
			body: {
				idempotencyKey: "meeting-1",
				targetKey: "recording",
			},
		});
		expect(finalizeDuringDelete.status).toBe(200);
		expect(await finalizeDuringDelete.json()).toMatchObject({ state: "released", actualBytes: 3 * MIB });

		// A repeated R2 finalization cannot replace or rebill the archived committed object.
		await t.mutation(internal.r2.process_uploaded_asset_event, {
			assetId: target.assetId,
			r2Key: canonicalKey,
			size: 8 * MIB,
			etag: "late-event-after-archive",
			eventId: "late_event_after_committed_delete",
		});
		expect((await read_targets(t))[0]).toMatchObject({ state: "released", actualBytes: 3 * MIB });
		expect((await read_quota(t, fixture))?.usedCount).toBe(3 * MIB);
		const afterLateEvent = await t.run(async (ctx) => ({
			asset: await ctx.db.get("files_r2_assets", target.assetId),
			canonicalJob: await ctx.db
				.query("files_r2_object_deletion_jobs")
				.withIndex("by_r2_key", (q) => q.eq("r2Key", canonicalKey))
				.first(),
		}));
		expect(afterLateEvent.asset).toMatchObject({ r2Key: canonicalKey, size: 3 * MIB });
		expect(afterLateEvent.canonicalJob).toBeNull();

		// A replay answers the same without archiving the node again.
		const archiveOperationId = archived.node!.archiveOperationId;
		const replay = await call({ t, path: DELETE_PATH, bearer: laterSealed, body });
		expect(replay.status).toBe(200);
		expect(await replay.json()).toEqual({ state: "deleted", paths: ["/meetings/meeting-1/recording.mp4"] });
		expect((await t.run((ctx) => ctx.db.get("files_nodes", target.nodeId)))?.archiveOperationId).toBe(
			archiveOperationId,
		);
	});

	test("forced delete keeps the flag through Restore", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ readOnly: true }) })).status,
		).toBe(200);
		const target = (await read_targets(t))[0]!;
		await simulate_finalizer({ t, fixture, target, size: 3 * MIB });
		expect(
			(
				await call({
					t,
					path: FINALIZE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "meeting-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);

		const deleted = await call({
			t,
			path: DELETE_PATH,
			bearer: sealed,
			body: { force: true, idempotencyKey: "delete-meeting-1", targetKey: "recording" },
		});
		expect(deleted.status).toBe(200);

		// A committed match is archived, not hard-deleted, so it must stay restorable. `unarchive_nodes`
		// keeps the source flag when restoring the node.
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		expect(
			await asUser.mutation(api.files_nodes.unarchive_nodes, {
				membershipId: fixture.membershipId,
				nodeIds: [String(target.nodeId)],
			}),
		).toEqual({ _yay: null });

		const restored = await t.run(async (ctx) => await ctx.db.get("files_nodes", target.nodeId));
		expect(restored?.archiveOperationId).toBeNull();
		expect(restored?.readOnly).toBe(true);
	});

	test("force passes the file and parent flags without clearing them", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ readOnly: true }) })).status,
		).toBe(200);
		const target = (await read_targets(t))[0]!;
		await simulate_finalizer({ t, fixture, target, size: 3 * MIB });
		expect(
			(
				await call({
					t,
					path: FINALIZE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "meeting-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);

		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		// A lock on the file itself still refuses. Delete checks in-scope nodes, not a parent above
		// the delete set.
		expect(
			await asUser.mutation(api.files_nodes.read_only_set, {
				readOnly: true,
				membershipId: fixture.membershipId,
				nodeId: target.nodeId,
			}),
		).toEqual({ _yay: null });
		const refused = await call({
			t,
			path: DELETE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "delete-meeting-1", targetKey: "recording" },
		});
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });
		expect(await t.run(async (ctx) => (await ctx.db.get("files_nodes", target.nodeId))?.archiveOperationId)).toBeNull();

		// Put the service writer back so the service can pass the file's own lock.
		expect(
			await asUser.mutation(api.files_nodes.read_only_set, {
				readOnly: true,
				membershipId: fixture.membershipId,
				nodeId: target.nodeId,
			}),
		).toEqual({ _yay: null });

		const meetingsNodeId = await t.run(async (ctx) => {
			const nodes = await ctx.db.query("files_nodes").collect();
			const meetings = nodes.find((node) => node.path === "/meetings");
			if (!meetings) {
				throw new Error("Expected the sealed destination folder");
			}
			return meetings._id;
		});
		expect(
			await asUser.mutation(api.files_nodes.read_only_set, {
				readOnly: true,
				membershipId: fixture.membershipId,
				nodeId: meetingsNodeId,
			}),
		).toEqual({ _yay: null });
		expect(
			(
				await call({
					t,
					path: DELETE_PATH,
					bearer: sealed,
					body: { force: true, idempotencyKey: "delete-meeting-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);
		expect(await t.run(async (ctx) => (await ctx.db.get("files_nodes", target.nodeId))?.archiveOperationId)).toBeTypeOf(
			"string",
		);
	});

	test.each(["alone", "after another pending upload"])(
		"keeps an accepted replacement on service delete (%s)",
		async (order) => {
			const t = test_convex();
			const fixture = await seed_installation(t);
			const bearer = await seal_token({ t, fixture });
			if (order !== "alone") {
				const body = target_body({ idempotencyKey: "first" });
				expect((await call({ t, path: CREATE_TARGET_PATH, bearer, body })).status).toBe(200);
			}
			const body = target_body({ path: "/meetings/meeting-1/waiting.txt", contentType: "text/plain", size: 12 });
			expect((await call({ t, path: CREATE_TARGET_PATH, bearer, body })).status).toBe(200);
			const target = (await read_targets(t)).at(-1)!;
			expect(target.path).toBe(body.path);

			mock_nodes_content_storage();
			onTestFinished(() => {
				vi.restoreAllMocks();
				vi.unstubAllGlobals();
			});
			const { membershipId } = fixture;
			const source = await test_create_saved_text_file(t, {
				membershipId,
				path: "/copy.txt",
				textContent: "Saved copy",
			});
			const staged = await prepare_agent_replacement({ t, db: fixture, nodeId: target.nodeId }, source);
			const owner = t.withIdentity({ issuer: "https://clerk.test", external_id: fixture.userId });
			// Recreate the old pending target with an accepted file. Only expose the key during Accept.
			const r2Key = r2_create_asset_key({ ...fixture, assetId: target.assetId });
			await t.run((ctx) => ctx.db.patch("files_r2_assets", target.assetId, { r2Key }));
			const accepted = await owner.action(api.files_pending_updates.accept_file_pending_replacement, {
				membershipId,
				target: { kind: "saved", id: target.nodeId },
				pendingUpdateId: staged._id,
				reviewedRevision: staged.revision,
			});
			expect(accepted._nay).toBeUndefined();
			await t.run((ctx) => ctx.db.patch("files_r2_assets", target.assetId, { r2Key: undefined }));
			const read = () =>
				t.run(async (ctx) => ({
					targets: await ctx.db.query("plugin_service_storage_targets").collect(),
					nodes: await ctx.db.query("files_nodes").collect(),
					assets: await ctx.db.query("files_r2_assets").collect(),
					jobs: await ctx.db.query("files_r2_object_deletion_jobs").collect(),
					holds: await ctx.db.query("files_private_storage_reservations").collect(),
					quotas: await ctx.db.query("quotas").collect(),
				}));
			const before = await read();
			expect(before.targets.at(-1)).toMatchObject({ state: "pending", assetId: target.assetId });
			const saved = before.nodes.find((node) => node._id === target.nodeId)!;
			expect(saved.assetId).not.toBe(target.assetId);
			const response = await call({
				t,
				path: DELETE_PATH,
				bearer,
				body: { idempotencyKey: "delete", targetKey: body.targetKey },
			});
			const after = await read();
			expect(after.nodes, "the accepted file survives service delete").toContainEqual(saved);
			expect(after).toEqual(before);
			expect(response.status).toBe(409);
			expect(await response.json()).toEqual({ message: "This file's content changed", errorCode: "conflict" });
		},
	);

	test("cancels a target that is still uploading and deletes its empty placeholder", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;

		const response = await call({
			t,
			path: DELETE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "delete-1", targetKey: "recording" },
		});
		expect(response.status).toBe(200);
		// An unfinished upload has no confirmed object to wait for, so the cancel is done right away.
		expect(await response.json()).toEqual({ state: "deleted", paths: ["/meetings/meeting-1/recording.mp4"] });

		expect(await t.run(async (ctx) => await ctx.db.get("files_nodes", target.nodeId))).toBeNull();
		expect(await t.run(async (ctx) => await ctx.db.get("files_r2_assets", target.assetId))).toBeNull();
		expect((await read_targets(t))[0]).toMatchObject({ state: "released" });
		// The upload never finished, so there are no stored bytes to charge.
		expect(await read_quota(t, fixture)).toBeNull();
		// The direct key the signed URL could still create has a deletion job.
		expect(
			(await t.run(async (ctx) => await ctx.db.query("files_r2_object_deletion_jobs").collect())).length,
		).toBeGreaterThanOrEqual(1);
	});

	test("bounds cross-run cleanup and ignores released history when a later run creates the same key", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		for (let index = 0; index < 16; index += 1) {
			const response = await call({
				t,
				path: CREATE_TARGET_PATH,
				bearer: sealed,
				body: target_body({
					idempotencyKey: `run-${index}`,
					path: `/meetings/meeting-1/recording-${index}.mp4`,
					size: 1,
				}),
			});
			expect(response.status).toBe(200);
		}

		// Exact replay wins before the live-group cap, just like it wins before the per-run cap.
		expect(
			(
				await call({
					t,
					path: CREATE_TARGET_PATH,
					bearer: sealed,
					body: target_body({ idempotencyKey: "run-0", path: "/meetings/meeting-1/recording-0.mp4", size: 1 }),
				})
			).status,
		).toBe(200);
		const refused = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({ idempotencyKey: "run-16", path: "/meetings/meeting-1/recording-16.mp4", size: 1 }),
		});
		expect(refused.status).toBe(400);
		expect(await refused.json()).toEqual({
			message: "A destination holds at most 16 live targets under one target key",
			errorCode: "invalid_input",
		});
		expect((await read_targets(t)).length).toBe(16);
		expect(await read_quota(t, fixture)).toBeNull();

		const deleted = await call({
			t,
			path: DELETE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "cleanup", targetKey: "recording" },
		});
		expect(deleted.status).toBe(200);
		const deletedBody = (await deleted.json()) as { state: string; paths: string[] };
		expect(deletedBody).toMatchObject({ state: "deleted", paths: expect.any(Array) });
		expect(deletedBody.paths).toHaveLength(16);
		expect((await read_targets(t)).every((target) => target.state === "released")).toBe(true);

		// Released tombstones do not grow the live lookup or block a later processing run.
		const afterHistory = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({ idempotencyKey: "run-17", path: "/meetings/meeting-1/recording-17.mp4", size: 1 }),
		});
		expect(afterHistory.status).toBe(200);
		expect((await read_targets(t)).filter((target) => target.state === "pending")).toHaveLength(1);
	});

	test("deletes a late R2 object after a pending target was cancelled without charging", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		const asset = await t.run(async (ctx) => ctx.db.get("files_r2_assets", target.assetId));
		if (!asset) {
			throw new Error("Expected a service upload asset");
		}

		expect(
			(
				await call({
					t,
					path: DELETE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "delete-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);
		expect((await read_targets(t))[0]).toMatchObject({ state: "released", actualBytes: null });
		const canonicalKey = `organizations/${fixture.organizationId}/workspaces/${fixture.workspaceId}/assets/${target.assetId}`;
		const firstCanonicalJob = await t.run(async (ctx) =>
			ctx.db
				.query("files_r2_object_deletion_jobs")
				.withIndex("by_r2_key", (q) => q.eq("r2Key", canonicalKey))
				.first(),
		);
		if (!firstCanonicalJob) {
			throw new Error("Expected the pending cancel's canonical cleanup job");
		}
		if (!firstCanonicalJob.putMayArriveUntil) {
			throw new Error("Expected the pending cancel's canonical cleanup window");
		}
		expect(firstCanonicalJob.putMayArriveUntil).toBeGreaterThan(Date.now());
		// An early delete can see no object before the signed PUT finishes.
		await t.mutation(internal.r2_client.settle_object_deletion_job, {
			jobId: firstCanonicalJob._id,
			generation: firstCanonicalJob.generation,
			deletedAt: firstCanonicalJob.putMayArriveUntil - 1,
		});
		expect(
			await t.run(async (ctx) =>
				ctx.db
					.query("files_r2_object_deletion_jobs")
					.withIndex("by_r2_key", (q) => q.eq("r2Key", canonicalKey))
					.first(),
			),
		).toMatchObject({
			generation: firstCanonicalJob.generation,
			nextAttemptAt: firstCanonicalJob.putMayArriveUntil,
		});

		const meterBefore = await read_meter(t, fixture);
		await t.mutation(internal.r2.record_untracked_asset_event, {
			bucket: asset.r2Bucket,
			key: canonicalKey,
			size: 6 * MIB,
			eventId: "late_service_upload_1",
		});
		expect((await read_targets(t))[0]).toMatchObject({ state: "released", actualBytes: null, chargedBytes: 0 });
		expect(await read_quota(t, fixture)).toBeNull();
		const refreshedCanonicalJob = await t.run(async (ctx) =>
			ctx.db
				.query("files_r2_object_deletion_jobs")
				.withIndex("by_r2_key", (q) => q.eq("r2Key", canonicalKey))
				.first(),
		);
		expect(refreshedCanonicalJob).toMatchObject({
			reason: "untracked_asset_event",
			generation: firstCanonicalJob.generation + 1,
			lastR2EventId: "late_service_upload_1",
		});
		expect(refreshedCanonicalJob!.putMayArriveUntil).toBeGreaterThanOrEqual(firstCanonicalJob.putMayArriveUntil);

		// Duplicate and larger late PUTs only refresh cleanup.
		await t.mutation(internal.r2.record_untracked_asset_event, {
			bucket: asset.r2Bucket,
			key: canonicalKey,
			size: 6 * MIB,
			eventId: "late_service_upload_1",
		});
		await t.mutation(internal.r2.record_untracked_asset_event, {
			bucket: asset.r2Bucket,
			key: canonicalKey,
			size: 8 * MIB,
			eventId: "late_service_upload_2",
		});
		expect((await read_targets(t))[0]).toMatchObject({ state: "released", actualBytes: null, chargedBytes: 0 });
		expect(await read_quota(t, fixture)).toBeNull();

		// Late bytes on a released target never became a saved file, so no charge lands on the meter.
		expect(await read_meter(t, fixture)).toEqual(meterBefore);
	});

	test("deletes a late R2 object after the member discarded the pending placeholder without charging", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		const asset = await t.run(async (ctx) => ctx.db.get("files_r2_assets", target.assetId));
		if (!asset) {
			throw new Error("Expected a service upload asset");
		}

		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		expect(
			await asUser.mutation(api.files_nodes.discard_failed_upload_node, {
				membershipId: fixture.membershipId,
				nodeId: target.nodeId,
			}),
		).toEqual({ _yay: { removed: true } });
		expect((await read_targets(t))[0]).toMatchObject({ state: "released", actualBytes: null });
		const canonicalKey = `organizations/${fixture.organizationId}/workspaces/${fixture.workspaceId}/assets/${target.assetId}`;
		const canonicalJob = await t.run(async (ctx) =>
			ctx.db
				.query("files_r2_object_deletion_jobs")
				.withIndex("by_r2_key", (q) => q.eq("r2Key", canonicalKey))
				.first(),
		);
		expect(canonicalJob?.putMayArriveUntil).toBeGreaterThan(Date.now());

		const meterBefore = await read_meter(t, fixture);
		await t.mutation(internal.r2.record_untracked_asset_event, {
			bucket: asset.r2Bucket,
			key: canonicalKey,
			size: 6 * MIB,
			eventId: "late_after_member_discard",
		});
		expect((await read_targets(t))[0]).toMatchObject({ state: "released", actualBytes: null, chargedBytes: 0 });
		expect(await read_quota(t, fixture)).toBeNull();

		// Late bytes on a released target never became a saved file, so no charge lands on the meter.
		expect(await read_meter(t, fixture)).toEqual(meterBefore);
	});

	test("a read-only placeholder refuses the cancel and keeps the pending target", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		await t.run(async (ctx) => {
			await ctx.db.patch("files_nodes", target.nodeId, {
				readOnly: true,
			});
		});

		const refused = await call({
			t,
			path: DELETE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "delete-1", targetKey: "recording" },
		});
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });
		expect((await read_targets(t))[0]).toMatchObject({ state: "pending" });
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", target.nodeId))).not.toBeNull();
		expect(await t.run(async (ctx) => ctx.db.get("files_r2_assets", target.assetId))).not.toBeNull();

		// Positive control: unlock the placeholder and the same call goes through, so the refusal came
		// from the lock and not from something else about a pending target.
		await t.run(async (ctx) => {
			await ctx.db.patch("files_nodes", target.nodeId, { readOnly: false });
		});
		expect(
			(
				await call({
					t,
					path: DELETE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "delete-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);
	});

	test("a read-only file refuses the hard delete and keeps the node", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		await simulate_finalizer({ t, fixture, target, size: 3 * MIB });
		expect(
			(
				await call({
					t,
					path: FINALIZE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "meeting-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);

		await t.run(async (ctx) => {
			await ctx.db.patch("files_nodes", target.nodeId, {
				readOnly: true,
			});
		});

		const laterSealed = await seal_token({ t, fixture });
		const response = await call({
			t,
			path: DELETE_PATH,
			bearer: laterSealed,
			body: {
				idempotencyKey: "delete-1",
				targetKey: "recording",
			},
		});
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });
		expect(await t.run(async (ctx) => await ctx.db.get("files_nodes", target.nodeId))).not.toBeNull();
		expect((await read_targets(t))[0]!.deleteRequestedAt).toBeUndefined();
	});

	test("a file in a restricted folder the grant actor cannot write refuses replay, remint, finalize, and delete", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const ownerGrant = await seal_token({ t, fixture });
		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: ownerGrant, body: target_body({ readOnly: true }) })).status,
		).toBe(200);
		const target = (await read_targets(t))[0]!;

		const memberUserId = await t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: null });
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await access_control_db_ensure_role_assignment(ctx, {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId,
				role: "member",
				now,
			});
			// Restrict the target's folder. The member is not in it.
			const { parentId } = (await ctx.db.get("files_nodes", target.nodeId))!;
			if (parentId === "root") throw new Error("Expected the target inside a folder");
			await ctx.db.patch("files_nodes", parentId, {
				restrictedScopeNodeId: parentId,
				isRestrictedScopeRoot: true,
				parentScopeNodeId: null,
			});
			await ctx.db.patch("files_nodes", target.nodeId, { restrictedScopeNodeId: parentId });
			return userId;
		});
		const memberGrant = await seal_token({ t, fixture, destinationPathPrefix: "/meetings", actorUserId: memberUserId });
		const jobsBefore = await t.run(async (ctx) => await ctx.db.query("files_r2_object_deletion_jobs").collect());

		for (const [path, body] of [
			[CREATE_TARGET_PATH, target_body({ readOnly: true })],
			[REMINT_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
			[FINALIZE_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
		] as const) {
			const refused = await call({ t, path, bearer: memberGrant, body });
			expect(refused.status, path).toBe(403);
			expect(await refused.json(), path).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
		}

		const response = await call({
			t,
			path: DELETE_PATH,
			bearer: memberGrant,
			body: {
				idempotencyKey: "delete-1",
				targetKey: "recording",
			},
		});
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", target.nodeId))).not.toBeNull();
		expect(await t.run(async (ctx) => ctx.db.get("files_r2_assets", target.assetId))).not.toBeNull();
		expect((await read_targets(t))[0]!.state).toBe("pending");
		expect((await read_targets(t))[0]!.deleteRequestedAt).toBeUndefined();
		expect(await t.run(async (ctx) => await ctx.db.query("files_r2_object_deletion_jobs").collect())).toEqual(
			jobsBefore,
		);
	});

	test("a target moved outside the sealed prefix cannot be replayed, finalized, or deleted", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		const meetingsFolder = await t.run(async (ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", fixture.organizationId)
						.eq("workspaceId", fixture.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/meetings")
						.eq("archiveOperationId", null),
				)
				.first(),
		);
		if (!meetingsFolder) {
			throw new Error("Expected the service upload's parent folder");
		}
		expect(
			await test_rename_node(t, asUser, {
				membershipId: fixture.membershipId,
				nodeId: meetingsFolder._id,
				path: "private",
			}),
		).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });

		// Let the R2 event be the first service-side observer of the move. It must set the sticky fence
		// while it commits and charges the accepted upload.
		await simulate_finalizer({ t, fixture, target, size: 3 * MIB });
		expect((await read_targets(t))[0]).toMatchObject({
			state: "committed",
			actualBytes: 3 * MIB,
			movedOutAt: expect.any(Number),
		});
		expect((await read_quota(t, fixture))?.usedCount).toBe(3 * MIB);

		for (const [path, body] of [
			[CREATE_TARGET_PATH, target_body()],
			[REMINT_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
			[FINALIZE_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
		] as const) {
			const refused = await call({ t, path, bearer: sealed, body });
			expect(refused.status, path).toBe(404);
			expect(await refused.json(), path).toEqual({ message: "Not found", errorCode: "not_found" });
		}

		const response = await call({
			t,
			path: DELETE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "delete-1", targetKey: "recording" },
		});
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ message: "Not found", errorCode: "not_found" });
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", target.nodeId))).toMatchObject({
			path: "/private/meeting-1/recording.mp4",
		});
		expect(await t.run(async (ctx) => ctx.db.get("files_r2_assets", target.assetId))).not.toBeNull();
		expect((await read_targets(t))[0]).toMatchObject({ state: "committed", movedOutAt: expect.any(Number) });
		expect((await read_targets(t))[0]!.deleteRequestedAt).toBeUndefined();
		expect(
			await test_rename_node(t, asUser, {
				membershipId: fixture.membershipId,
				nodeId: meetingsFolder._id,
				path: "meetings",
			}),
		).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });
		const replayAfterMoveBack = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() });
		expect(replayAfterMoveBack.status).toBe(404);
		expect(await replayAfterMoveBack.json()).toEqual({ message: "Not found", errorCode: "not_found" });
	});

	test("a moved-out target stays hidden after the member discards its placeholder", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		const meetingsFolder = await t.run(async (ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", fixture.organizationId)
						.eq("workspaceId", fixture.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/meetings")
						.eq("archiveOperationId", null),
				)
				.first(),
		);
		if (!meetingsFolder) {
			throw new Error("Expected the service upload's parent folder");
		}
		expect(
			await test_rename_node(t, asUser, {
				membershipId: fixture.membershipId,
				nodeId: meetingsFolder._id,
				path: "private",
			}),
		).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(404);

		expect(
			await asUser.mutation(api.files_nodes.discard_failed_upload_node, {
				membershipId: fixture.membershipId,
				nodeId: target.nodeId,
			}),
		).toEqual({ _yay: { removed: true } });
		expect((await read_targets(t))[0]).toMatchObject({ state: "released", movedOutAt: expect.any(Number) });

		for (const [path, body] of [
			[CREATE_TARGET_PATH, target_body()],
			[REMINT_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
			[FINALIZE_PATH, { idempotencyKey: "meeting-1", targetKey: "recording" }],
			[DELETE_PATH, { idempotencyKey: "delete-1", targetKey: "recording" }],
		] as const) {
			const refused = await call({ t, path, bearer: sealed, body });
			expect(refused.status, path).toBe(404);
			expect(await refused.json(), path).toEqual({ message: "Not found", errorCode: "not_found" });
		}
	});

	test("an archived outside node records the sticky fence before returning not found", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		const meetingsFolder = await t.run(async (ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", fixture.organizationId)
						.eq("workspaceId", fixture.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/meetings")
						.eq("archiveOperationId", null),
				)
				.first(),
		);
		if (!meetingsFolder) {
			throw new Error("Expected the service upload's parent folder");
		}
		expect(
			await test_rename_node(t, asUser, {
				membershipId: fixture.membershipId,
				nodeId: meetingsFolder._id,
				path: "private",
			}),
		).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });
		expect(
			await asUser.mutation(api.files_nodes.archive_nodes, {
				membershipId: fixture.membershipId,
				nodeIds: [String(meetingsFolder._id)],
			}),
		).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });
		await test_finish_archive_jobs(t);

		const observedOutside = await call({
			t,
			path: REMINT_PATH,
			bearer: sealed,
			body: {
				idempotencyKey: "meeting-1",
				targetKey: "recording",
			},
		});
		expect(observedOutside.status).toBe(404);
		expect((await read_targets(t))[0]).toMatchObject({ movedOutAt: expect.any(Number) });

		expect(
			await asUser.mutation(api.files_nodes.unarchive_nodes, {
				membershipId: fixture.membershipId,
				nodeIds: [String(meetingsFolder._id)],
			}),
		).toEqual({ _yay: null });
		expect(
			await test_rename_node(t, asUser, {
				membershipId: fixture.membershipId,
				nodeId: meetingsFolder._id,
				path: "meetings",
			}),
		).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });
		const replayAfterRestore = await call({
			t,
			path: REMINT_PATH,
			bearer: sealed,
			body: {
				idempotencyKey: "meeting-1",
				targetKey: "recording",
			},
		});
		expect(replayAfterRestore.status).toBe(404);
		expect(await replayAfterRestore.json()).toEqual({ message: "Not found", errorCode: "not_found" });
	});

	test("reconciles moved-out targets before enforcing the live-group cap", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		for (let index = 0; index < 16; index += 1) {
			const created = await call({
				t,
				path: CREATE_TARGET_PATH,
				bearer: sealed,
				body: target_body({
					idempotencyKey: `old-run-${index}`,
					path: `/meetings/old-${index}.mp4`,
					size: 1,
				}),
			});
			expect(created.status).toBe(200);
		}
		const oldTargets = await read_targets(t);
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		const meetingsFolder = await t.run(async (ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", fixture.organizationId)
						.eq("workspaceId", fixture.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/meetings")
						.eq("archiveOperationId", null),
				)
				.first(),
		);
		if (!meetingsFolder) {
			throw new Error("Expected the service upload's destination folder");
		}
		expect(
			await test_rename_node(t, asUser, {
				membershipId: fixture.membershipId,
				nodeId: meetingsFolder._id,
				path: "private",
			}),
		).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });

		// No replay observed the old rows. The new create must reconcile the bounded group itself,
		// free the moved slots, and recreate the old destination.
		const replacement = await call({
			t,
			path: CREATE_TARGET_PATH,
			bearer: sealed,
			body: target_body({ idempotencyKey: "replacement", path: "/meetings/replacement.mp4", size: 1 }),
		});
		expect(replacement.status).toBe(200);
		expect((await read_targets(t)).filter((candidate) => candidate.movedOutAt !== undefined)).toHaveLength(16);
		expect((await read_targets(t)).filter((candidate) => candidate.movedOutAt === undefined)).toHaveLength(1);

		const deleted = await call({
			t,
			path: DELETE_PATH,
			bearer: sealed,
			body: {
				idempotencyKey: "cleanup",
				targetKey: "recording",
			},
		});
		expect(deleted.status).toBe(200);
		expect(await deleted.json()).toEqual({ state: "deleted", paths: ["/meetings/replacement.mp4"] });
		for (const target of oldTargets) {
			expect(await t.run(async (ctx) => ctx.db.get("files_nodes", target.nodeId))).toMatchObject({
				path: expect.stringMatching(/^\/private\//u),
			});
			expect(await t.run(async (ctx) => ctx.db.get("files_r2_assets", target.assetId))).not.toBeNull();
		}
	});

	test("a grant sealed to another destination cannot see the target", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		await simulate_finalizer({ t, fixture, target, size: 3 * MIB });
		expect(
			(
				await call({
					t,
					path: FINALIZE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "meeting-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);

		// The stored path is under /meetings, so a grant sealed to /other must not even learn that the
		// target key exists.
		const foreign = await seal_token({ t, fixture, destinationPathPrefix: "/other" });
		const response = await call({
			t,
			path: DELETE_PATH,
			bearer: foreign,
			body: { idempotencyKey: "delete-1", targetKey: "recording" },
		});
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ message: "Not found", errorCode: "not_found" });
		expect(await t.run(async (ctx) => await ctx.db.get("files_nodes", target.nodeId))).not.toBeNull();
		expect((await read_targets(t))[0]!.deleteRequestedAt).toBeUndefined();
	});

	test("an unknown target key answers not found", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture });

		const response = await call({
			t,
			path: DELETE_PATH,
			bearer: sealed,
			body: { idempotencyKey: "delete-1", targetKey: "recording" },
		});
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ message: "Not found", errorCode: "not_found" });
	});
});

describe("service upload archive", () => {
	test("archives the remaining files after a committed target was deleted", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		for (const targetKey of ["first", "second"]) {
			expect(
				(
					await call({
						t,
						path: CREATE_TARGET_PATH,
						bearer: sealed,
						body: target_body({ targetKey, path: `/meetings/meeting-1/${targetKey}.mp4`, readOnly: true }),
					})
				).status,
			).toBe(200);
		}
		const targets = await read_targets(t);
		const first = targets.find((target) => target.targetKey === "first")!;
		const second = targets.find((target) => target.targetKey === "second")!;
		for (const target of targets) {
			await simulate_finalizer({ t, fixture, target, size: MIB });
		}

		expect(
			(
				await call({
					t,
					path: DELETE_PATH,
					bearer: sealed,
					body: { force: true, idempotencyKey: "delete-first", targetKey: "first" },
				})
			).status,
		).toBe(200);
		const deleted = await t.run(async (ctx) => ({
			target: await ctx.db.get("plugin_service_storage_targets", first._id),
			node: await ctx.db.get("files_nodes", first.nodeId),
			asset: await ctx.db.get("files_r2_assets", first.assetId),
			snapshots: await ctx.db.query("files_snapshots").collect(),
			attempts: await ctx.db.query("plugin_service_storage_attempts").collect(),
		}));
		expect(deleted.target).toMatchObject({ state: "released", deleteRequestedAt: expect.any(Number) });
		expect(deleted.node).toMatchObject({ archiveOperationId: expect.any(String), readOnly: true });
		expect(deleted.asset).toMatchObject({ _id: first.assetId, size: MIB });
		expect(deleted.attempts).toHaveLength(2);

		const response = await call({
			t,
			path: ARCHIVE_PATH,
			bearer: sealed,
			body: { requestId: crypto.randomUUID(), force: true },
		});
		expect(response.status, await response.clone().text()).toBe(200);
		expect(await response.json()).toMatchObject({ archivedNodes: 2, complete: true });

		const after = await t.run(async (ctx) => ({
			target: await ctx.db.get("plugin_service_storage_targets", first._id),
			node: await ctx.db.get("files_nodes", first.nodeId),
			asset: await ctx.db.get("files_r2_assets", first.assetId),
			snapshots: await ctx.db.query("files_snapshots").collect(),
			attempts: await ctx.db.query("plugin_service_storage_attempts").collect(),
		}));
		expect(after).toEqual(deleted);

		const archived = await t.run(async (ctx) => ({
			destination: await ctx.db.get("files_nodes", second.destinationNodeId),
			remaining: await ctx.db.get("files_nodes", second.nodeId),
		}));
		expect(archived.destination?.archiveOperationId).toBeTypeOf("string");
		expect(archived.remaining).toMatchObject({
			archiveOperationId: archived.destination?.archiveOperationId,
			readOnly: true,
		});
		expect(archived.destination?.archiveOperationId).not.toBe(deleted.node?.archiveOperationId);
	});

	test("refuses an active node with a released target before changing the destination", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		await simulate_finalizer({ t, fixture, target, size: MIB });
		expect(
			(await call({ t, path: DELETE_PATH, bearer: sealed, body: { idempotencyKey: "delete", targetKey: "recording" } }))
				.status,
		).toBe(200);

		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: fixture.userId });
		expect(
			await asUser.mutation(api.files_nodes.unarchive_nodes, {
				membershipId: fixture.membershipId,
				nodeIds: [target.nodeId],
			}),
		).toEqual({ _yay: null });

		const before = await t.run(async (ctx) => ({
			nodes: await ctx.db.query("files_nodes").collect(),
			targets: await ctx.db.query("plugin_service_storage_targets").collect(),
			destinations: await ctx.db.query("plugin_service_storage_destinations").collect(),
		}));
		const response = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({
			message: "This upload target is no longer available",
			errorCode: "conflict",
		});
		expect(
			await t.run(async (ctx) => ({
				nodes: await ctx.db.query("files_nodes").collect(),
				targets: await ctx.db.query("plugin_service_storage_targets").collect(),
				destinations: await ctx.db.query("plugin_service_storage_destinations").collect(),
			})),
		).toEqual(before);
	});

	test("force archives flagged targets and keeps their identity", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ readOnly: true }) })).status,
		).toBe(200);

		const response = await call({
			t,
			path: ARCHIVE_PATH,
			bearer: sealed,
			body: { requestId: crypto.randomUUID(), force: true },
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ archivedNodes: 2, complete: true });
		const target = (await read_targets(t))[0]!;
		expect((await t.run(async (ctx) => ctx.db.get("files_nodes", target.nodeId)))?.archiveOperationId).toBeTypeOf(
			"string",
		);
	});

	test("ends the public link of a file inside the destination", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ readOnly: true }) })).status,
		).toBe(200);
		const target = (await read_targets(t))[0]!;
		// Seeded directly, because only the archive matters here.
		await t.run((ctx) =>
			ctx.db.insert("files_share_links", {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				nodeId: target.nodeId,
				token: "0".repeat(64),
				restrictedScopeNodeId: null,
				createdBy: fixture.userId,
				createdAt: Date.now(),
			}),
		);

		const response = await call({
			t,
			path: ARCHIVE_PATH,
			bearer: sealed,
			body: { requestId: crypto.randomUUID(), force: true },
		});
		expect(response.status).toBe(200);
		expect(await t.run((ctx) => ctx.db.query("files_share_links").collect())).toEqual([]);
	});

	test("forced archive keeps flags while members can restore the whole set", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ readOnly: true }) })).status,
		).toBe(200);
		const target = (await read_targets(t))[0]!;

		const response = await call({
			t,
			path: ARCHIVE_PATH,
			bearer: sealed,
			body: { requestId: crypto.randomUUID(), force: true },
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ archivedNodes: 2, complete: true });

		// Restore preserves the flags of archived nodes.
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		expect(
			await asUser.mutation(api.files_nodes.unarchive_nodes, {
				membershipId: fixture.membershipId,
				nodeIds: [String(target.destinationNodeId)],
			}),
		).toEqual({ _yay: null });

		const restored = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		expect(restored.every((node) => node.archiveOperationId === null)).toBe(true);
		const restoredFile = restored.find((node) => node._id === target.nodeId);
		expect(restoredFile?.readOnly).toBe(true);
	});

	test("forced archive names an item that a Move holds as move_busy", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await write_note({ t, sealed, path: "/meetings/meeting-1/meeting.md" })).status).toBe(200);
		const note = await t.run(async (ctx) =>
			(await ctx.db.query("files_nodes").collect()).find((node) => node.path === "/meetings/meeting-1/meeting.md")!,
		);
		// A real Move needs a whole Move job. Answer the Move check for the note instead, and run the real
		// check for every other node.
		const checkNodeWrite = move_reservations.files_move_reservations_db_check_node_write;
		const moveCheck = vi
			.spyOn(move_reservations, "files_move_reservations_db_check_node_write")
			.mockImplementation(async (db, args) =>
				args.target.kind === "saved" && args.target.id === note._id
					? Result({ _nay: { name: "move_busy", message: "This item is being moved. Try again when the Move ends." } })
					: await checkNodeWrite(db, args),
			);
		// Later tests get the same node ids, so the spy must not outlive this test.
		onTestFinished(() => moveCheck.mockRestore());

		const response = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: "busy", force: true } });
		expect(response.status, await response.clone().text()).toBe(200);
		expect((await response.json()).refused).toEqual([
			{
				path: "/meetings/meeting-1/meeting.md",
				message: "This item is being moved. Try again when the Move ends.",
				errorCode: "move_busy",
			},
			{
				path: "/meetings/meeting-1",
				message: "This folder still holds items that could not be moved to Trash.",
				errorCode: "conflict",
			},
		]);
	});

	test("force passes the direct parent flag while ordinary archive refuses the item", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ readOnly: true }) })).status,
		).toBe(200);
		const target = (await read_targets(t))[0]!;

		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		// A lock on an in-scope node still refuses. The destination folder is part of the archive set.
		expect(
			await asUser.mutation(api.files_nodes.read_only_set, {
				readOnly: true,
				membershipId: fixture.membershipId,
				nodeId: target.destinationNodeId,
			}),
		).toEqual({ _yay: null });
		const refused = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });
		expect(
			(await t.run(async (ctx) => await ctx.db.query("files_nodes").collect())).every(
				(node) => node.archiveOperationId === null,
			),
		).toBe(true);

		expect(
			await asUser.mutation(api.files_nodes.read_only_set, {
				readOnly: false,
				membershipId: fixture.membershipId,
				nodeId: target.destinationNodeId,
			}),
		).toEqual({ _yay: null });

		const meetingsNodeId = await t.run(async (ctx) => {
			const nodes = await ctx.db.query("files_nodes").collect();
			const meetings = nodes.find((node) => node.path === "/meetings");
			if (!meetings) {
				throw new Error("Expected the folder above the destination");
			}
			return meetings._id;
		});
		// /meetings sits above the in-scope set. That ancestor lock does not block this archive.
		expect(
			await asUser.mutation(api.files_nodes.read_only_set, {
				readOnly: true,
				membershipId: fixture.membershipId,
				nodeId: meetingsNodeId,
			}),
		).toEqual({ _yay: null });
		const response = await call({
			t,
			path: ARCHIVE_PATH,
			bearer: sealed,
			body: { requestId: crypto.randomUUID(), force: true },
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ archivedNodes: 2, complete: true });
		const nodes = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		expect(nodes.find((node) => node._id === target.destinationNodeId)?.archiveOperationId).toBeTypeOf("string");
		expect(nodes.find((node) => node._id === target.nodeId)?.archiveOperationId).toBeTypeOf("string");
		expect(nodes.find((node) => node._id === meetingsNodeId)?.archiveOperationId).toBeNull();
	});

	test("archives the destination folder with its whole subtree and keeps the stored bytes charged", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		const canonicalKey = await simulate_finalizer({ t, fixture, target, size: 3 * MIB });
		expect(
			(
				await call({
					t,
					path: FINALIZE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "meeting-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);
		expect((await read_quota(t, fixture))?.usedCount).toBe(3 * MIB);

		// A member put their own notes in the meeting folder. The archive sweeps the subtree, so their
		// file and its folder travel with the meeting folder instead of being left behind.
		await test_run_with_flush(t, async (ctx) => {
			await files_nodes_db_create_node_recursively_at_path(ctx, {
				userId: fixture.userId,
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				parentId: files_ROOT_ID,
				path: "/meetings/meeting-1/notes/member.txt",
				kind: "file",
				contentType: "text/plain",
				now: Date.now(),
			});
		});

		const response = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ archivedNodes: 4, complete: true });

		// One operation id covers the folder and everything under it, which is what lets a member
		// restore the exact set this call took.
		const nodes = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		const archived = nodes.filter((node) => node.archiveOperationId !== null);
		expect(archived.map((node) => node.path).sort()).toEqual([
			"/meetings/meeting-1",
			"/meetings/meeting-1/notes",
			"/meetings/meeting-1/notes/member.txt",
			"/meetings/meeting-1/recording.mp4",
		]);
		expect(new Set(archived.map((node) => node.archiveOperationId)).size).toBe(1);
		// The folder above the destination is not this grant's to touch. Check it is still there and
		// active: a door that deleted it would pass an `undefined` read just as well.
		const parent = nodes.find((node) => node.path === "/meetings");
		expect(parent).toBeDefined();
		expect(parent?.archiveOperationId).toBeNull();

		// The files still exist, so the books do not move and no object is deleted.
		expect((await read_quota(t, fixture))?.usedCount).toBe(3 * MIB);
		expect((await read_targets(t))[0]!.state).toBe("committed");
		expect((await read_targets(t))[0]!.deleteRequestedAt).toBeUndefined();
		expect(
			await t.run(
				async (ctx) =>
					await ctx.db
						.query("files_r2_object_deletion_jobs")
						.withIndex("by_r2_key", (q) => q.eq("r2Key", canonicalKey))
						.first(),
			),
		).toBeNull();

		// A replay finds nothing active at the destination and archives nothing more. Read the nodes
		// again: the first call's operation id must survive, so a member restoring the set still gets
		// exactly what the delete took.
		const replay = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(replay.status).toBe(200);
		expect(await replay.json()).toMatchObject({ archivedNodes: 0, complete: true });
		const afterReplay = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		expect(
			afterReplay
				.filter((node) => node.archiveOperationId !== null)
				.map((node) => node.path)
				.sort(),
		).toEqual(archived.map((node) => node.path).sort());
		expect(new Set(afterReplay.map((node) => node.archiveOperationId).filter(Boolean)).size).toBe(1);
	});

	test("a grant archives its own destination and leaves the sibling meeting alone", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const first = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: first, body: target_body() })).status).toBe(200);

		// A second meeting, stored the same way. Both folders exist, so the refusal below cannot come
		// from an empty path — only the seal decides which one this grant reaches.
		const second = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-2" });
		expect(
			(
				await call({
					t,
					path: CREATE_TARGET_PATH,
					bearer: second,
					body: target_body({ idempotencyKey: "meeting-2", path: "/meetings/meeting-2/recording.mp4" }),
				})
			).status,
		).toBe(200);

		const response = await call({ t, path: ARCHIVE_PATH, bearer: second, body: { requestId: crypto.randomUUID() } });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ archivedNodes: 2, complete: true });

		const nodes = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		expect(
			nodes
				.filter((node) => node.archiveOperationId !== null)
				.map((node) => node.path)
				.sort(),
		).toEqual(["/meetings/meeting-2", "/meetings/meeting-2/recording.mp4"]);
	});

	test("archives a destination again after a later run recreates the same path", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const firstTarget = (await read_targets(t))[0]!;
		expect(
			(await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } })).status,
		).toBe(200);

		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ idempotencyKey: "meeting-2" }) }))
				.status,
		).toBe(200);
		const secondTarget = (await read_targets(t)).find((target) => target.idempotencyKey === "meeting-2");
		if (!firstTarget.destinationNodeId || !secondTarget?.destinationNodeId) {
			throw new Error("Expected both upload runs to keep their destination folder ids");
		}
		expect(secondTarget.destinationNodeId).not.toBe(firstTarget.destinationNodeId);

		const secondArchive = await call({
			t,
			path: ARCHIVE_PATH,
			bearer: sealed,
			body: { requestId: crypto.randomUUID() },
		});
		expect(secondArchive.status).toBe(200);
		expect(await secondArchive.json()).toMatchObject({ archivedNodes: 2, complete: true });
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", secondTarget.destinationNodeId!))).toMatchObject({
			archiveOperationId: expect.any(String),
		});

		const replay = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(replay.status).toBe(200);
		expect(await replay.json()).toMatchObject({ archivedNodes: 0, complete: true });
	});

	test("opens a new destination epoch when archive and recreate share one clock tick", async () => {
		const dateNow = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
		try {
			const t = test_convex();
			const fixture = await seed_installation(t);
			const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
			expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
			expect(
				(await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } })).status,
			).toBe(200);
			expect(
				(
					await call({
						t,
						path: CREATE_TARGET_PATH,
						bearer: sealed,
						body: target_body({ idempotencyKey: "meeting-2" }),
					})
				).status,
			).toBe(200);

			const targets = await read_targets(t);
			expect(targets.map((target) => target.destinationEpoch)).toEqual([1, 2]);
			const remint = await call({
				t,
				path: REMINT_PATH,
				bearer: sealed,
				body: {
					idempotencyKey: "meeting-2",
					targetKey: "recording",
				},
			});
			expect(remint.status).toBe(200);
		} finally {
			dateNow.mockRestore();
		}
	});

	test("does not archive a service-archived destination after a member restores it", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		expect(
			(await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } })).status,
		).toBe(200);
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		expect(
			await asUser.mutation(api.files_nodes.unarchive_nodes, {
				membershipId: fixture.membershipId,
				nodeIds: [String(target.destinationNodeId)],
			}),
		).toEqual({ _yay: null });

		const replay = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(replay.status).toBe(200);
		expect(await replay.json()).toMatchObject({ archivedNodes: 0, complete: true });
		const restoredDestination = await t.run(async (ctx) => ctx.db.get("files_nodes", target.destinationNodeId));
		expect(restoredDestination).not.toBeNull();
		expect(restoredDestination?.archiveOperationId).toBeNull();
	});

	test("archives an older destination generation after a member restores it", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const firstTarget = (await read_targets(t))[0]!;
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		expect(
			await asUser.mutation(api.files_nodes.archive_nodes, {
				membershipId: fixture.membershipId,
				nodeIds: [String(firstTarget.destinationNodeId)],
			}),
		).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });
		await test_finish_archive_jobs(t);

		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ idempotencyKey: "meeting-2" }) }))
				.status,
		).toBe(200);
		const secondTarget = (await read_targets(t)).find((target) => target.idempotencyKey === "meeting-2");
		if (!secondTarget) {
			throw new Error("Expected the recreated destination target");
		}
		expect(
			await asUser.mutation(api.files_nodes.archive_nodes, {
				membershipId: fixture.membershipId,
				nodeIds: [String(secondTarget.destinationNodeId)],
			}),
		).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });
		await test_finish_archive_jobs(t);
		expect(
			await asUser.mutation(api.files_nodes.unarchive_nodes, {
				membershipId: fixture.membershipId,
				nodeIds: [String(firstTarget.destinationNodeId)],
			}),
		).toEqual({ _yay: null });

		const response = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ archivedNodes: 2, complete: true });
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", firstTarget.destinationNodeId))).toMatchObject({
			archiveOperationId: expect.any(String),
		});
	});

	test("service archive closes targets from member-archived destination generations", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const firstTarget = (await read_targets(t))[0]!;
		expect(
			(
				await call({
					t,
					path: CREATE_TARGET_PATH,
					bearer: sealed,
					body: target_body({
						idempotencyKey: "meeting-release",
						targetKey: "obsolete",
						path: "/meetings/meeting-1/obsolete.mp4",
					}),
				})
			).status,
		).toBe(200);
		expect(
			(
				await call({
					t,
					path: DELETE_PATH,
					bearer: sealed,
					body: {
						idempotencyKey: "delete-obsolete",
						targetKey: "obsolete",
					},
				})
			).status,
		).toBe(200);
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		expect(
			await asUser.mutation(api.files_nodes.archive_nodes, {
				membershipId: fixture.membershipId,
				nodeIds: [String(firstTarget.destinationNodeId)],
			}),
		).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });
		await test_finish_archive_jobs(t);

		expect(
			(await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body({ idempotencyKey: "meeting-2" }) }))
				.status,
		).toBe(200);
		const archived = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(archived.status).toBe(200);
		expect(await archived.json()).toMatchObject({ archivedNodes: 2, complete: true });
		expect(
			await asUser.mutation(api.files_nodes.unarchive_nodes, {
				membershipId: fixture.membershipId,
				nodeIds: [String(firstTarget.destinationNodeId)],
			}),
		).toEqual({ _yay: null });

		const remint = await call({
			t,
			path: REMINT_PATH,
			bearer: sealed,
			body: {
				idempotencyKey: "meeting-1",
				targetKey: "recording",
			},
		});
		expect(remint.status).toBe(404);
		expect(await remint.json()).toEqual({ message: "Not found", errorCode: "not_found" });
		const createReplay = await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() });
		expect(createReplay.status).toBe(404);
		expect(await createReplay.json()).toEqual({ message: "Not found", errorCode: "not_found" });
		const finalize = await call({
			t,
			path: FINALIZE_PATH,
			bearer: sealed,
			body: {
				idempotencyKey: "meeting-1",
				targetKey: "recording",
			},
		});
		expect(finalize.status).toBe(404);
		expect(await finalize.json()).toEqual({ message: "Not found", errorCode: "not_found" });
		const deleteReplay = await call({
			t,
			path: DELETE_PATH,
			bearer: sealed,
			body: {
				idempotencyKey: "delete-obsolete-again",
				targetKey: "obsolete",
			},
		});
		expect(deleteReplay.status).toBe(404);
		expect(await deleteReplay.json()).toEqual({ message: "Not found", errorCode: "not_found" });
	});

	test("service-archived destinations do not consume the live target cap", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });

		for (let index = 0; index < 17; index += 1) {
			const created = await call({
				t,
				path: CREATE_TARGET_PATH,
				bearer: sealed,
				body: target_body({ idempotencyKey: `meeting-${index}` }),
			});
			expect(created.status).toBe(200);
			if (index < 16) {
				const archived = await call({
					t,
					path: ARCHIVE_PATH,
					bearer: sealed,
					body: { requestId: crypto.randomUUID() },
				});
				expect(archived.status).toBe(200);
				expect(await archived.json()).toMatchObject({ archivedNodes: 2, complete: true });
			}
		}

		const targets = await read_targets(t);
		expect(targets.filter((target) => target.movedOutAt !== undefined)).toHaveLength(16);
		expect(targets.filter((target) => target.movedOutAt === undefined)).toHaveLength(1);
	});

	test("refuses a destination moved away from its exact seal", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		if (!target.destinationNodeId) {
			throw new Error("Expected the upload target to keep its destination folder id");
		}
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		const renamed = await test_rename_node(t, asUser, {
			membershipId: fixture.membershipId,
			nodeId: target.destinationNodeId,
			path: "renamed-meeting",
		});
		expect(renamed).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });

		const response = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ message: "This destination folder changed", errorCode: "conflict" });
		const destination = await t.run(async (ctx) => ctx.db.get("files_nodes", target.destinationNodeId!));
		expect(destination).toMatchObject({ path: "/meetings/renamed-meeting", archiveOperationId: null });
	});

	test("keeps the destination identity after cancelling a pending upload", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		if (!target.destinationNodeId) {
			throw new Error("Expected the upload target to keep its destination folder id");
		}

		expect(
			(
				await call({
					t,
					path: DELETE_PATH,
					bearer: sealed,
					body: { idempotencyKey: "delete-1", targetKey: "recording" },
				})
			).status,
		).toBe(200);
		expect((await read_targets(t))[0]).toMatchObject({
			state: "released",
			destinationNodeId: target.destinationNodeId,
		});
		const asUser = t.withIdentity({
			issuer: "https://clerk.test",
			external_id: fixture.userId,
			name: "Test User",
		});
		expect(
			await test_rename_node(t, asUser, {
				membershipId: fixture.membershipId,
				nodeId: target.destinationNodeId,
				path: "renamed-after-cancel",
			}),
		).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });

		const response = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ message: "This destination folder changed", errorCode: "conflict" });
		expect(await t.run(async (ctx) => ctx.db.get("files_nodes", target.destinationNodeId!))).toMatchObject({
			path: "/meetings/renamed-after-cancel",
			archiveOperationId: null,
		});
	});

	test("archived history does not consume the active archive limit", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		if (!target.destinationNodeId) {
			throw new Error("Expected the upload target to keep its destination folder id");
		}
		await t.run(async (ctx) => {
			const now = Date.now();
			for (let index = 0; index < 255; index += 1) {
				const path = `/meetings/meeting-1/old-${index}`;
				await ctx.db.insert("files_nodes", {
					organizationId: fixture.organizationId,
					workspaceId: fixture.workspaceId,
					path,
					treePath: `${path}/`,
					pathDepth: 3,
					lowercaseExtension: null,
					name: `old-${index}`,
					sortName: files_sort_text_key(`old-${index}`),
					kind: "folder",
					archiveOperationId: "older-archive",
					parentId: target.destinationNodeId!,
					createdBy: fixture.userId,
					updatedBy: fixture.userId,
					updatedAt: now,
					contentType: null,
					assetId: null,
					pendingContentVersion: 1,
					contentByteSize: null,
					textKind: null,
					collaborationEnabled: null,
					yjsSnapshotId: null,
					yjsLastSequenceId: null,
					statsId: null,
					contentTooLargeByteSize: null,
					contentShapeMismatchAt: null,
					contentYjsStateTooLargeByteSize: null,
					restrictedScopeNodeId: null,
					extendedScopeNodeId: null,
					isRestrictedScopeRoot: false,
					readOnly: false,
					readOnlyDecisionId: null,
				});
			}
		});

		const response = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ archivedNodes: 2, complete: true });
	});

	test("a destination the grant never created archives nothing", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const owned = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: owned, body: target_body() })).status).toBe(200);

		// The seal names a folder nobody made. It must not fall back to anything that does exist.
		const foreign = await seal_token({ t, fixture, destinationPathPrefix: "/other" });
		const response = await call({ t, path: ARCHIVE_PATH, bearer: foreign, body: { requestId: crypto.randomUUID() } });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ archivedNodes: 0, complete: true });

		const nodes = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		expect(nodes.every((node) => node.archiveOperationId === null)).toBe(true);
	});

	test("archives a folder that only a note write by this grant created", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		// A meeting closed before any recording has no upload target. Its folder exists only because
		// the grant wrote the meeting note.
		expect((await write_note({ t, sealed, path: "/meetings/meeting-1/meeting.md" })).status).toBe(200);
		expect(await read_targets(t)).toEqual([]);
		const before = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		expect(before.find((node) => node.path === "/meetings/meeting-1/meeting.md")?.readOnly).toBe(true);

		const response = await call({
			t,
			path: ARCHIVE_PATH,
			bearer: sealed,
			body: { requestId: crypto.randomUUID(), force: true },
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ archivedNodes: 2, complete: true });

		const nodes = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		const archived = nodes.filter((node) => node.archiveOperationId !== null);
		expect(archived.map((node) => node.path).sort()).toEqual(["/meetings/meeting-1", "/meetings/meeting-1/meeting.md"]);
		expect(new Set(archived.map((node) => node.archiveOperationId)).size).toBe(1);
		expect(nodes.find((node) => node.path === "/meetings")?.archiveOperationId).toBeNull();
		// Archive keeps the flag; Restore keeps it too.
		expect(nodes.find((node) => node.path === "/meetings/meeting-1/meeting.md")?.readOnly).toBe(true);
		// The archive closes the destination the same way a target-based archive does.
		expect(await read_destination(t, fixture)).toMatchObject({ currentEpoch: 1, closedEpoch: 1 });

		// A replay finds nothing active at the destination and archives nothing more.
		const replay = await call({
			t,
			path: ARCHIVE_PATH,
			bearer: sealed,
			body: { requestId: crypto.randomUUID(), force: true },
		});
		expect(replay.status).toBe(200);
		expect(await replay.json()).toMatchObject({ archivedNodes: 0, complete: true });
	});

	test("archives 1,500-chunk notes at the longest path within 75% of the limits", async () => {
		const t = test_convex({ transactionLimits: test_LIMITS_AT_75_PERCENT });
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		// Each 900 KB note has about 1,500 packed search chunks.
		const folder = `/meetings/meeting-1/${["0", "1", "2"].map((digit) => digit.repeat(files_NAME_MAX_LENGTH)).join("/")}/`;
		const paths = ["a", "b"].map((letter) => `${folder}${letter.repeat(files_PATH_MAX_LENGTH - folder.length - 3)}.md`);
		for (const path of paths) expect((await write_note({ t, sealed, path })).status).toBe(200);
		const notes = (await t.run(async (ctx) => await ctx.db.query("files_nodes").collect())).filter((node) =>
			paths.includes(node.path),
		);
		expect(notes).toHaveLength(2);
		for (const note of notes) expect(await test_fill_saved_file_with_max_chunks(t, note._id)).toBe(1_493);

		const response = await call({
			t,
			path: ARCHIVE_PATH,
			bearer: sealed,
			body: { requestId: crypto.randomUUID(), force: true },
		});
		expect(response.status, await response.clone().text()).toBe(200);
		for (const note of notes)
			expect((await t.run(async (ctx) => await ctx.db.get("files_nodes", note._id)))?.archiveOperationId).toBeTypeOf(
				"string",
			);
	}, 120_000);

	test("does not archive a folder a member or another plugin made at the destination", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });

		// A member made the folder at the destination. It has no label, so there is nothing to archive.
		await test_run_with_flush(t, async (ctx) => {
			await files_nodes_db_create_node_recursively_at_path(ctx, {
				userId: fixture.userId,
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				parentId: files_ROOT_ID,
				path: "/meetings/meeting-1/notes.txt",
				kind: "file",
				contentType: "text/plain",
				now: Date.now(),
			});
		});
		const memberResponse = await call({
			t,
			path: ARCHIVE_PATH,
			bearer: sealed,
			body: { requestId: crypto.randomUUID() },
		});
		expect(memberResponse.status).toBe(200);
		expect(await memberResponse.json()).toMatchObject({ archivedNodes: 0, complete: true });
		const nodes = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		expect(nodes.every((node) => node.archiveOperationId === null)).toBe(true);

		// Another plugin's label is not this plugin's label either. Archive the member folder first
		// so the path is free for the labelled one.
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: fixture.userId, name: "Test User" });
		const memberFolder = nodes.find((node) => node.path === "/meetings/meeting-1")!;
		expect(
			await asUser.mutation(api.files_nodes.archive_nodes, {
				membershipId: fixture.membershipId,
				nodeIds: [String(memberFolder._id)],
			}),
		).toMatchObject({ _yay: { runId: expect.any(String), activityId: expect.any(String) } });
		await test_finish_archive_jobs(t);
		await test_run_with_flush(t, async (ctx) => {
			await files_nodes_db_create_node_recursively_at_path(ctx, {
				userId: fixture.userId,
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				parentId: files_ROOT_ID,
				path: "/meetings/meeting-1/notes.txt",
				kind: "file",
				contentType: "text/plain",
				createdNodesMetadata: [
					{ key: "source", value: "plugin" },
					{ key: "plugin-name", value: "other-plugin" },
				],
				now: Date.now(),
			});
		});
		const otherResponse = await call({
			t,
			path: ARCHIVE_PATH,
			bearer: sealed,
			body: { requestId: crypto.randomUUID() },
		});
		expect(otherResponse.status).toBe(200);
		expect(await otherResponse.json()).toMatchObject({ archivedNodes: 0, complete: true });
		const afterOther = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		expect(
			afterOther
				.filter((node) => node.archiveOperationId === null)
				.map((node) => node.path)
				.sort(),
		).toEqual(["/meetings", "/meetings/meeting-1", "/meetings/meeting-1/notes.txt"]);
		// A zero answer from the label lookup leaves no destination record behind.
		expect(await read_destination(t, fixture)).toBeNull();
	});

	test("leaves a note the grant wrote inside a member-made folder", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		await test_run_with_flush(t, async (ctx) => {
			await files_nodes_db_create_node_recursively_at_path(ctx, {
				userId: fixture.userId,
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				parentId: files_ROOT_ID,
				path: "/meetings/meeting-1/notes.txt",
				kind: "file",
				contentType: "text/plain",
				now: Date.now(),
			});
		});
		// The label lands only on nodes the write creates. The member's folder stays unlabelled, so
		// the door does not follow it, and the note inside it stays where the member can see it.
		expect((await write_note({ t, sealed, path: "/meetings/meeting-1/meeting.md" })).status).toBe(200);

		const response = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ archivedNodes: 0, complete: true });
		const nodes = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		expect(nodes.map((node) => node.path).sort()).toEqual([
			"/meetings",
			"/meetings/meeting-1",
			"/meetings/meeting-1/meeting.md",
			"/meetings/meeting-1/notes.txt",
		]);
		expect(nodes.every((node) => node.archiveOperationId === null)).toBe(true);
	});

	test("does not archive a restored note folder after a service archive", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await write_note({ t, sealed, path: "/meetings/meeting-1/meeting.md" })).status).toBe(200);
		const archive = await call({
			t,
			path: ARCHIVE_PATH,
			bearer: sealed,
			body: { requestId: crypto.randomUUID(), force: true },
		});
		expect(archive.status).toBe(200);
		expect(await archive.json()).toMatchObject({ archivedNodes: 2, complete: true });

		// The member brings the folder back. It still carries the plugin label, but the service
		// closed this destination, so the service cannot take it again.
		const folder = (await t.run(async (ctx) => await ctx.db.query("files_nodes").collect())).find(
			(node) => node.path === "/meetings/meeting-1",
		)!;
		const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: fixture.userId, name: "Test User" });
		expect(
			await asUser.mutation(api.files_nodes.unarchive_nodes, {
				membershipId: fixture.membershipId,
				nodeIds: [String(folder._id)],
			}),
		).toEqual({ _yay: null });
		expect(
			await t.run(async (ctx) =>
				files_metadata_db_read_entry(ctx, {
					organizationId: fixture.organizationId,
					workspaceId: fixture.workspaceId,
					fileNodeId: folder._id,
					key: "plugin-name",
				}),
			),
		).toBe("council");

		const replay = await call({
			t,
			path: ARCHIVE_PATH,
			bearer: sealed,
			body: { requestId: crypto.randomUUID(), force: true },
		});
		expect(replay.status).toBe(200);
		expect(await replay.json()).toMatchObject({ archivedNodes: 0, complete: true });
		expect((await t.run(async (ctx) => ctx.db.get("files_nodes", folder._id)))?.archiveOperationId).toBeNull();
	});

	test("a restricted destination the actor was never granted refuses the archive", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const owned = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: owned, body: target_body() })).status).toBe(200);

		// The organization owner passes every restricted scope, so this refusal only means something
		// with a plain member as the actor. Give the workspace a second member: they hold workspace
		// `content.write` like everyone else, and nobody granted them this folder.
		const memberUserId = await t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: null });
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await access_control_db_ensure_role_assignment(ctx, {
				organizationId: fixture.organizationId,
				workspaceId: fixture.workspaceId,
				userId,
				role: "member",
				now,
			});

			return userId;
		});

		const sealed = await seal_token({
			t,
			fixture,
			destinationPathPrefix: "/meetings/meeting-1",
			actorUserId: memberUserId,
		});
		// Restrict the destination after the seal. Workspace consent cannot enter it.
		await t.run(async (ctx) => {
			const nodes = await ctx.db.query("files_nodes").collect();
			const destination = nodes.find((node) => node.path === "/meetings/meeting-1")!;
			for (const node of nodes.filter((node) => node.path.startsWith("/meetings/meeting-1"))) {
				await ctx.db.patch("files_nodes", node._id, { restrictedScopeNodeId: destination._id });
			}
		});
		const response = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });

		const nodes = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		expect(nodes.every((node) => node.archiveOperationId === null)).toBe(true);
	});

	test("a read-only file inside the destination refuses the whole archive", async () => {
		const t = test_convex();
		const fixture = await seed_installation(t);
		const sealed = await seal_token({ t, fixture, destinationPathPrefix: "/meetings/meeting-1" });
		expect((await call({ t, path: CREATE_TARGET_PATH, bearer: sealed, body: target_body() })).status).toBe(200);
		const target = (await read_targets(t))[0]!;
		await t.run(async (ctx) => {
			await ctx.db.patch("files_nodes", target.nodeId, {
				readOnly: true,
			});
		});

		const response = await call({ t, path: ARCHIVE_PATH, bearer: sealed, body: { requestId: crypto.randomUUID() } });
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });

		// All or nothing: the lock keeps the folder above it active too.
		const nodes = await t.run(async (ctx) => await ctx.db.query("files_nodes").collect());
		expect(nodes.every((node) => node.archiveOperationId === null)).toBe(true);
	});
});

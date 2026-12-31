// The publish, uninstall, Bash mount, run on files and backend invoke tests are in plugins.publish.test.ts, so the
// two files can run at the same time.
import { R2 } from "@convex-dev/r2";
import { Workpool, type WorkId } from "@convex-dev/workpool";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api, components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import { plugins_file_grants_db_ensure_pair } from "../server/plugins-file-grants.ts";
import { plugins_runtime_db_enqueue_upload_completed_runs } from "./plugins_runtime.ts";
import * as activities from "./activities_db.ts";
import { plugins_db_get_live_service_account } from "./plugins_service_accounts.ts";
import { plugins_mcp_destination_fingerprint } from "./plugins_mcp.ts";
import { rate_limiter_limit_by_key } from "./rate_limiter.ts";
import {
	test_convex,
	test_create_saved_text_file,
	test_finish_index_queue,
	test_mocks_fill_db_with,
	test_push_empty_yjs_update,
	test_run_with_flush,
} from "./setup.test.ts";
import {
	plugins_REVIEW_POLICY_VERSION,
	plugins_validate_manifest,
	type plugins_Capability,
} from "../shared/plugins.ts";
import type { access_control_Permission } from "../shared/access-control.ts";
import { crypto_sha256_hex } from "../server/crypto-utils.ts";
import { path_tree_prefix_upper_bound } from "../server/server-utils.ts";
import { files_ROOT_ID } from "../server/files.ts";
import { r2_confirmed_object_delete } from "./r2_client.ts";
import { r2_create_asset_key } from "./r2_assets.ts";
import {
	organizations_GLOBAL_ORGANIZATION_ID,
	organizations_GLOBAL_PLUGINS_WORKSPACE_ID,
} from "../shared/organizations.ts";
import { files_sort_text_key } from "../shared/files-sort.ts";
import { files_media_validation_db_capture_versions } from "./files_media_validation.ts";
import { files_saved_placement_db_bump_search_generation } from "../server/files-saved-placement.ts";
import {
	mock_plugins_review,
	user_identity,
	insert_plugin_run,
	runner_response_headers,
	runner_success_response,
	register_media_plugin,
	media_plugin_consent,
	grant_plugin_file_access,
	drain_scheduled_work,
	drain_plugin_registry_delete,
} from "./plugins.setup.test.ts";

beforeEach(mock_plugins_review);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function reset_plugin_limit(t: ReturnType<typeof test_convex>, userId: Id<"users">) {
	await t.run((ctx) =>
		ctx.runMutation(components.rate_limiter.lib.resetRateLimit, { name: "plugins_manage", key: userId }),
	);
}

// Give raw run fixtures the same member pair as the real dispatcher.
async function insert_personal_plugin_run(
	ctx: MutationCtx,
	args: Omit<Parameters<typeof insert_plugin_run>[1], "filePairId">,
) {
	const installation = (await ctx.db.get("plugins_workspace_installations", args.installationId))!;
	const membership = await ctx.db
		.query("organizations_workspaces_users")
		.withIndex("by_workspace_user_active", (q) =>
			q.eq("workspaceId", args.workspaceId).eq("userId", args.actorUserId).eq("active", true),
		)
		.unique();
	if (!membership) throw new Error("Expected active membership");
	const pair = await plugins_file_grants_db_ensure_pair(ctx, {
		installation,
		membership,
		membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, membership),
	});
	return await insert_plugin_run(ctx, { ...args, filePairId: pair._id });
}

describe("install_version service accounts", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	test("keeps grants removed across update and reinstall, and requires an explicit revoked-account replacement", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const firstVersion = await register_media_plugin({ t, userId: membership.userId, events: [] });
		const nextVersion = await register_media_plugin({ t, userId: membership.userId, version: "0.2.0", events: [] });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const first = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: firstVersion.pluginVersionId,
			...media_plugin_consent,
		});
		if (first._nay) {
			throw new Error(first._nay.message);
		}
		const installation = (await t.run((ctx) =>
			ctx.db.get("plugins_workspace_installations", first._yay.installationId),
		))!;
		const serviceAccountId = installation.serviceAccountId;
		expect(
			await asOwner.mutation(api.access_control.set_service_account_grant, {
				membershipId: membership.membershipId,
				serviceAccountId,
				resource: { kind: "workspace" },
				level: "write",
			}),
		).toEqual({ _yay: null });

		expect(
			(
				await asOwner.mutation(api.access_control.remove_service_account_grant, {
					membershipId: membership.membershipId,
					serviceAccountId,
					resource: { kind: "workspace" },
				})
			)._nay,
		).toBeUndefined();

		const updated = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: nextVersion.pluginVersionId,
			...media_plugin_consent,
		});
		expect(updated).toEqual(first);
		expect(await t.run((ctx) => ctx.db.query("access_control_permission_grants").collect())).toEqual([]);

		await asOwner.mutation(api.access_control.revoke_service_account, {
			membershipId: membership.membershipId,
			serviceAccountId,
		});

		const beforeRebind = (await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installation._id)))!;
		const revoked = await t.run((ctx) => ctx.db.get("access_control_service_accounts", serviceAccountId));
		vi.advanceTimersByTime(60_000);
		expect(
			(
				await asOwner.mutation(api.plugins.install_version, {
					membershipId: membership.membershipId,
					pluginVersionId: nextVersion.pluginVersionId,
					...media_plugin_consent,
				})
			)._nay?.message,
		).toBe("Choose an active service account");
		expect(await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installation._id))).toEqual(beforeRebind);

		const replacement = await asOwner.mutation(api.access_control.create_service_account, {
			membershipId: membership.membershipId,
			name: "Replacement",
		});
		if (replacement._nay) {
			throw new Error(replacement._nay.message);
		}
		expect(
			(
				await asOwner.mutation(api.plugins.set_installation_service_account, {
					membershipId: membership.membershipId,
					installationId: installation._id,
					serviceAccountId: replacement._yay.serviceAccountId,
				})
			)._nay,
		).toBeUndefined();

		const rebound = (await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installation._id)))!;
		expect(rebound).toEqual({ ...beforeRebind, serviceAccountId: replacement._yay.serviceAccountId });
		expect(
			await t.run((ctx) => plugins_db_get_live_service_account(ctx, { installation: rebound, serviceAccountId })),
		).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("access_control_service_accounts", serviceAccountId))).toEqual(revoked);

		vi.advanceTimersByTime(60_000);
		await asOwner.mutation(api.plugins.uninstall_version, {
			membershipId: membership.membershipId,
			installationId: installation._id,
		});

		const reinstalled = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: nextVersion.pluginVersionId,
			...media_plugin_consent,
		});
		if (reinstalled._nay) {
			throw new Error(reinstalled._nay.message);
		}

		expect(
			await t.run((ctx) => ctx.db.get("plugins_workspace_installations", reinstalled._yay.installationId)),
		).toMatchObject({ serviceAccountId: replacement._yay.serviceAccountId });
		expect(await t.run((ctx) => ctx.db.query("access_control_permission_grants").collect())).toEqual([]);
	});

	test("plugin management alone cannot manage accounts or grants but can update an existing binding", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const version = await register_media_plugin({ t, userId: membership.userId, events: [] });
		const operator = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-plugin-operator" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			return { userId, membershipId };
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const folder = await asOwner.mutation(api.files_nodes.create_folder_node, {
			membershipId: membership.membershipId,
			parentId: files_ROOT_ID,
			path: "shared",
			privateSpace: true,
		});
		if (folder._nay) {
			throw new Error(folder._nay.message);
		}
		expect(
			(
				await asOwner.mutation(api.plugins_access.update_workspace_install_access, {
					membershipId: membership.membershipId,
					mode: "selected",
					principals: [{ kind: "user", userId: operator.userId }],
				})
			)._nay,
		).toBeUndefined();
		const asOperator = t.withIdentity(user_identity(operator.userId));
		const args = {
			membershipId: operator.membershipId,
			pluginVersionId: version.pluginVersionId,
			...media_plugin_consent,
		};

		expect(
			(
				await asOperator.mutation(api.access_control.create_service_account, {
					membershipId: operator.membershipId,
					name: "General account",
				})
			)._nay?.message,
		).toBe("Permission denied");
		expect(await t.run((ctx) => ctx.db.query("access_control_service_accounts").collect())).toEqual([]);
		expect(await t.run((ctx) => ctx.db.query("plugins_service_account_bindings").collect())).toEqual([]);

		const installed = await t.withIdentity(user_identity(membership.userId)).mutation(api.plugins.install_version, {
			...args,
			membershipId: membership.membershipId,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const installation = (await t.run((ctx) =>
			ctx.db.get("plugins_workspace_installations", installed._yay.installationId),
		))!;
		for (const grant of [
			{ resource: { kind: "workspace" as const }, level: "write" as const },
			{ resource: { kind: "file" as const, nodeId: folder._yay.nodeId }, level: "read" as const },
		])
			expect(
				await asOwner.mutation(api.access_control.set_service_account_grant, {
					membershipId: membership.membershipId,
					serviceAccountId: installation.serviceAccountId,
					...grant,
				}),
			).toEqual({ _yay: null });
		vi.advanceTimersByTime(60_000);
		expect(
			(
				await asOwner.mutation(api.plugins_access.update_installation_access, {
					membershipId: membership.membershipId,
					installationId: installed._yay.installationId,
					mode: "selected",
					principals: [{ kind: "user", userId: operator.userId }],
				})
			)._nay,
		).toBeUndefined();
		expect(await asOperator.mutation(api.plugins.install_version, args)).toEqual(installed);

		vi.advanceTimersByTime(60_000);
		const before = await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installed._yay.installationId));
		expect(
			(
				await asOperator.mutation(api.plugins.install_version, {
					...args,
					serviceAccountId: before!.serviceAccountId,
				})
			)._nay?.message,
		).toBe("Permission denied");
		expect(
			(
				await asOperator.mutation(api.plugins.set_installation_service_account, {
					membershipId: operator.membershipId,
					installationId: installed._yay.installationId,
					serviceAccountId: before!.serviceAccountId,
				})
			)._nay?.message,
		).toBe("Permission denied");
		expect(await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installed._yay.installationId))).toEqual(
			before,
		);

		const beforeUninstall = await t.run(async (ctx) => ({
			accounts: await ctx.db.query("access_control_service_accounts").collect(),
			bindings: await ctx.db.query("plugins_service_account_bindings").collect(),
			grants: await ctx.db.query("access_control_permission_grants").collect(),
			members: await ctx.db.query("files_space_members").collect(),
		}));
		expect(beforeUninstall.grants).toContainEqual(
			expect.objectContaining({
				resourceKind: "plugin_installation",
				resourceId: installed._yay.installationId,
				principalKind: "user",
				userId: operator.userId,
				permission: "workspace.plugins.manage",
			}),
		);
		expect(beforeUninstall.members).toContainEqual(
			expect.objectContaining({
				spaceId: folder._yay.nodeId,
				principal: { kind: "service_account", id: before!.serviceAccountId },
				level: "read",
			}),
		);
		// Uninstall removes this installation's access. The account keeps General and its spaces.
		const retained = {
			...beforeUninstall,
			grants: beforeUninstall.grants.filter(
				(grant) => grant.resourceKind !== "plugin_installation" || grant.resourceId !== installed._yay.installationId,
			),
		};
		expect(
			await asOwner.mutation(api.plugins.uninstall_version, {
				membershipId: membership.membershipId,
				installationId: installed._yay.installationId,
			}),
		).toEqual({ _yay: null });
		await t.finishAllScheduledFunctions(() => vi.runAllTimers());

		vi.advanceTimersByTime(60_000);
		expect((await asOperator.mutation(api.plugins.install_version, args))._nay?.message).toBe("Permission denied");
		expect(await t.run((ctx) => ctx.db.query("plugins_workspace_installations").collect())).toEqual([]);
		expect(
			await t.run(async (ctx) => ({
				accounts: await ctx.db.query("access_control_service_accounts").collect(),
				bindings: await ctx.db.query("plugins_service_account_bindings").collect(),
				grants: await ctx.db.query("access_control_permission_grants").collect(),
				members: await ctx.db.query("files_space_members").collect(),
			})),
		).toEqual(retained);

		const reinstalled = await asOwner.mutation(api.plugins.install_version, {
			...args,
			membershipId: membership.membershipId,
		});
		expect(reinstalled._nay).toBeUndefined();
		expect(
			await t.run((ctx) => ctx.db.get("plugins_workspace_installations", reinstalled._yay!.installationId)),
		).toMatchObject({ serviceAccountId: before!.serviceAccountId });
		expect(await t.run((ctx) => ctx.db.query("access_control_permission_grants").collect())).toEqual(retained.grants);
	});

	test("keeps an account's space when an authorized manager chooses the account", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const version = await register_media_plugin({ t, userId: membership.userId, events: [] });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const folder = await asOwner.mutation(api.files_nodes.create_folder_node, {
			membershipId: membership.membershipId,
			parentId: files_ROOT_ID,
			path: "private",
			privateSpace: true,
		});
		if (folder._nay) {
			throw new Error(folder._nay.message);
		}
		const nodeId = folder._yay.nodeId;

		const operator = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-account-operator" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await ctx.db.insert("access_control_permission_grants", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				resourceKind: "workspace",
				resourceId: membership.workspaceId,
				principalKind: "user",
				userId,
				permission: "workspace.service_accounts.manage",
				createdAt: 1,
				updatedAt: 1,
			});
			return { userId, membershipId };
		});
		expect(
			await asOwner.mutation(api.files_sharing.set_space_member, {
				membershipId: membership.membershipId,
				nodeId,
				userId: operator.userId,
				level: "manage",
			}),
		).toEqual({ _yay: null });
		expect(
			(
				await asOwner.mutation(api.plugins_access.update_workspace_install_access, {
					membershipId: membership.membershipId,
					mode: "selected",
					principals: [{ kind: "user", userId: operator.userId }],
				})
			)._nay,
		).toBeUndefined();
		const asOperator = t.withIdentity(user_identity(operator.userId));
		const args = {
			membershipId: operator.membershipId,
			pluginVersionId: version.pluginVersionId,
			...media_plugin_consent,
		};

		const account = await asOperator.mutation(api.access_control.create_service_account, {
			membershipId: operator.membershipId,
			name: "Space-only account",
		});
		if (account._nay) throw new Error(account._nay.message);
		const serviceAccountId = account._yay.serviceAccountId;
		expect(
			(
				await asOperator.mutation(api.access_control.set_service_account_grant, {
					membershipId: operator.membershipId,
					serviceAccountId,
					resource: { kind: "workspace" },
					level: "read",
				})
			)._nay,
			"a manager of one space cannot open General for an account",
		).toBeDefined();
		vi.advanceTimersByTime(60_000);
		expect(
			await asOperator.mutation(api.access_control.set_service_account_grant, {
				membershipId: operator.membershipId,
				serviceAccountId,
				resource: { kind: "file", nodeId },
				level: "read",
			}),
		).toEqual({ _yay: null });
		const before = await t.run((ctx) => ctx.db.query("access_control_permission_grants").collect());
		const members = await t.run((ctx) => ctx.db.query("files_space_members").collect());
		const installed = await asOperator.mutation(api.plugins.install_version, { ...args, serviceAccountId });
		if (installed._nay) throw new Error(installed._nay.message);
		expect(
			await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installed._yay.installationId)),
		).toMatchObject({
			serviceAccountId,
		});
		expect(
			await t.run((ctx) => ctx.db.query("access_control_permission_grants").collect()),
			"install must preserve all grants and add only its manager",
		).toEqual([
			...before,
			expect.objectContaining({
				resourceKind: "plugin_installation",
				resourceId: installed._yay.installationId,
				principalKind: "user",
				userId: operator.userId,
				permission: "workspace.plugins.manage",
			}),
		]);
		expect(await t.run((ctx) => ctx.db.query("files_space_members").collect())).toEqual(members);
		expect(members).toContainEqual(
			expect.objectContaining({
				spaceId: nodeId,
				principal: { kind: "service_account", id: serviceAccountId },
				level: "read",
			}),
		);
	});

	test.each(["publisher", "source", "tenant"] as const)(
		"does not reuse an account after the %s changes",
		async (changed) => {
			const t = test_convex();
			const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
			const firstVersion = await register_media_plugin({ t, userId: membership.userId });
			const asOwner = t.withIdentity(user_identity(membership.userId));
			const first = await asOwner.mutation(api.plugins.install_version, {
				membershipId: membership.membershipId,
				pluginVersionId: firstVersion.pluginVersionId,
				...media_plugin_consent,
			});
			if (first._nay) {
				throw new Error(first._nay.message);
			}
			const firstInstallation = await t.run((ctx) =>
				ctx.db.get("plugins_workspace_installations", first._yay.installationId),
			);
			if (!firstInstallation?.serviceAccountId) {
				throw new Error("Expected first account");
			}

			const targetMembership =
				changed === "tenant"
					? await t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "other-organization" }))
					: membership;
			if (changed !== "tenant") {
				expect(
					await asOwner.mutation(api.plugins.uninstall_version, {
						membershipId: membership.membershipId,
						installationId: first._yay.installationId,
					}),
				).toEqual({ _yay: null });
				vi.advanceTimersByTime(60_000);
			}
			const publisherId =
				changed === "publisher"
					? await t.run((ctx) => ctx.db.insert("users", { clerkUserId: null }))
					: membership.userId;
			if (changed === "publisher") {
				// A new publisher can claim the name only after its old registry versions are removed.
				await drain_plugin_registry_delete({ t, pluginName: "media" });
				await t.mutation(internal.plugins.clear_plugin_registry_deletion_fence, { pluginName: "media" });
			}

			const replacementVersion =
				changed === "tenant"
					? firstVersion
					: await register_media_plugin({
							t,
							userId: publisherId,
							version: "0.2.0",
							...(changed === "source"
								? {
										sourceRepositoryUrl: "https://github.com/other/media-plugin",
										sourceOwner: "other",
										sourceRepo: "media-plugin",
									}
								: {}),
						});
			const replacement = await t
				.withIdentity(user_identity(targetMembership.userId))
				.mutation(api.plugins.install_version, {
					membershipId: targetMembership.membershipId,
					pluginVersionId: replacementVersion.pluginVersionId,
					...media_plugin_consent,
				});
			if (replacement._nay) {
				throw new Error(replacement._nay.message);
			}

			const nextInstallation = await t.run((ctx) =>
				ctx.db.get("plugins_workspace_installations", replacement._yay.installationId),
			);
			expect(nextInstallation?.serviceAccountId).toBeDefined();
			expect(nextInstallation?.serviceAccountId).not.toBe(firstInstallation.serviceAccountId);
			expect(await t.run((ctx) => ctx.db.query("plugins_service_account_bindings").collect())).toHaveLength(2);
		},
	);
});

describe("install_version", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	test("a second install in the same millisecond still raises capabilitiesAcceptedAt", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const version = await register_media_plugin({ t, userId: membership.userId, events: [] });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const install = async () => {
			const installed = await asOwner.mutation(api.plugins.install_version, {
				membershipId: membership.membershipId,
				pluginVersionId: version.pluginVersionId,
				...media_plugin_consent,
			});
			if (installed._nay) throw new Error(installed._nay.message);
			return (await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installed._yay.installationId)))!;
		};

		const first = await install();
		const second = await install();
		expect(second._id).toBe(first._id);
		// Fake timers keep the clock still, so both installs run in the same millisecond. A plugin restore
		// job saves this value to notice an upgrade A -> B -> A, so it must change even then.
		expect(second.capabilitiesAcceptedAt, "each install raises the acceptance time").toBe(
			first.capabilitiesAcceptedAt + 1,
		);
	});
});

describe("plugins Phase 0", () => {
	async function install_plugin_with_upload_asset(
		t: ReturnType<typeof test_convex>,
		capabilities: plugins_Capability[] = media_plugin_consent.acceptedCapabilities,
	) {
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId, capabilities });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
			acceptedCapabilities: capabilities,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "expired.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		const installation = await t.run((ctx) =>
			ctx.db.get("plugins_workspace_installations", installed._yay.installationId),
		);
		if (!installation) {
			throw new Error("Expected installation");
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		return { membership, installationId: installed._yay.installationId, installation, upload: upload._yay };
	}

	function insert_event_run(args: {
		t: ReturnType<typeof test_convex>;
		fixture: Awaited<ReturnType<typeof install_plugin_with_upload_asset>>;
		eventId: string;
		status: "queued" | "running" | "succeeded" | "failed";
		expiresAt: number;
		finishedAt?: number;
	}) {
		const { t, fixture } = args;

		return t.run(async (ctx) =>
			insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", fixture.installationId))!
					.serviceAccountId,
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				assetId: fixture.upload.assetId,
				fileNodeId: fixture.upload.nodeId,
				actorUserId: fixture.membership.userId,
				installationId: fixture.installationId,
				pluginVersionId: fixture.installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: args.eventId,
				status: args.status,
				acceptedCapabilities: fixture.installation.acceptedCapabilities,
				deadlineAt: args.expiresAt,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
				...(args.finishedAt === undefined ? {} : { finishedAt: args.finishedAt }),
			}),
		);
	}

	// Upload-run fixture with workspace consent for root-level sibling writes.
	// A running run reachable through the host/public API with a live `plr_` token. `tokenSeed` is a
	// single hex char repeated to a valid 64-hex token, so a test needing two runs passes distinct seeds.
	async function start_running_plugin_run(
		t: ReturnType<typeof test_convex>,
		args?: {
			acceptedCapabilities?: plugins_Capability[];
			tokenSeed?: string;
			filename?: string;
			contentType?: string;
			expiresInMs?: number;
		},
	) {
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: args?.filename ?? "photo.png",
			contentType: args?.contentType ?? "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) =>
			insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: registered.pluginVersionId,
				event: "files.upload.completed",
				eventId: `plugin:run-${args?.tokenSeed ?? "e"}`,
				status: "queued",
				acceptedCapabilities: args?.acceptedCapabilities ?? ["plugin.secrets.read", "outbound.fetch"],
				deadlineAt: Date.now() + (args?.expiresInMs ?? 30 * 60 * 1000),
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			}),
		);
		const apiToken = `plr_${(args?.tokenSeed ?? "e").repeat(64)}`;
		const started = await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});
		// A refused start would leave the run token-less and make 401 assertions pass vacuously.
		if (started._nay) {
			throw new Error(started._nay.message);
		}
		return { membership, asOwner, installed, upload: upload._yay, runId, apiToken };
	}

	const runner_host_headers = (apiToken: string) => ({
		Authorization: `Bearer ${apiToken}`,
		"X-Bonobo-Runner-Authorization": `Bearer ${process.env.PLUGIN_RUNNER_HOST_SECRET}`,
		"Content-Type": "application/json",
	});

	test("rejects unsupported backend limit fields in manifests", () => {
		const manifest = {
			schemaVersion: 1,
			name: "media",
			displayName: "Media",
			version: "0.1.0",
			description: "Image and video markdown generation",
			compatibility: { bonoboPluginRuntime: "1" },
			backend: {
				entry: "dist/backend/worker.js",
				moduleName: "plugin.js",
				compatibilityDate: "2026-07-01",
				compatibilityFlags: ["nodejs_compat"],
				limits: { cpuMs: 500 },
			},
			events: [{ type: "files.upload.completed", contentTypes: ["image/png"] }],
			pages: [],
			capabilities: ["plugin.secrets.read"],
			outboundOrigins: [],
			uiOutboundOrigins: [],
			files: [],
		};

		expect(plugins_validate_manifest(manifest)).toMatchObject({ _nay: { message: expect.any(String) } });
	});

	test("keeps an immutable ready version unchanged for the same artifact", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));

		const first = await register_media_plugin({ t, userId: membership.userId });
		const rerun = await register_media_plugin({ t, userId: membership.userId });
		expect(rerun.pluginVersionId).toBe(first.pluginVersionId);

		// A same-artifact publish from a new commit reuses the immutable ready version.
		const second = await register_media_plugin({
			t,
			userId: membership.userId,
			sourceRepositoryUrl: "https://github.com/example-org/media-plugin",
			sourceOwner: "example-org",
			sourceRepo: "media-plugin",
			sourceCommitSha: "abcdefabcdefabcdefabcdefabcdefabcdefabcd",
		});
		expect(second.pluginVersionId).toBe(first.pluginVersionId);
		expect(second.sourceCommitSha).toBe("1234567890abcdef1234567890abcdef12345678");
		const version = await t.run((ctx) => ctx.db.get("plugins_versions", first.pluginVersionId));
		expect(version?.sourceRepositoryUrl).toBe("https://github.com/bonobo/media-plugin");
		expect(version?.sourceOwner).toBe("bonobo");
		expect(version?.sourceCommitSha).toBe("1234567890abcdef1234567890abcdef12345678");
		expect(version).toMatchObject({
			sourceStatus: "ready",
			sourceLastError: null,
		});

		// One shared tree: exactly one source file node exists under the version root.
		const sourceNodes = await t.run((ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_treePath", (q) =>
					q
						.eq("organizationId", organizations_GLOBAL_ORGANIZATION_ID)
						.eq("workspaceId", organizations_GLOBAL_PLUGINS_WORKSPACE_ID)
						.eq("moveCohortId", undefined)
						.gte("treePath", `/${first.pluginVersionId}/`)
						.lt("treePath", path_tree_prefix_upper_bound(`/${first.pluginVersionId}/`)),
				)
				.collect(),
		);
		expect(sourceNodes.filter((node) => node.kind === "file")).toHaveLength(1);
	});

	test("persists the manifest secrets declaration on the version doc", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));

		const declared = await register_media_plugin({
			t,
			userId: membership.userId,
			secrets: [{ name: "OPENAI_API_KEY", description: "OpenAI key used for transcription.", optional: false }],
		});
		const declaredVersion = await t.run((ctx) => ctx.db.get("plugins_versions", declared.pluginVersionId));
		expect(declaredVersion?.secrets).toEqual([
			{ name: "OPENAI_API_KEY", description: "OpenAI key used for transcription.", optional: false },
		]);

		// A version that declares no secrets stores an empty list.
		const undeclared = await register_media_plugin({
			t,
			userId: membership.userId,
			name: "media-plain",
			version: "0.1.0",
		});
		const undeclaredVersion = await t.run((ctx) => ctx.db.get("plugins_versions", undeclared.pluginVersionId));
		expect(undeclaredVersion?.secrets).toEqual([]);
	});

	test("rechecks plugin-name ownership after a successful publish preflight", async () => {
		const t = test_convex();
		const publisherA = await t.run((ctx) => ctx.db.insert("users", { clerkUserId: null }));
		const publisherB = await t.run((ctx) => ctx.db.insert("users", { clerkUserId: null }));
		const artifactHash = `sha256:${"a".repeat(64)}`;
		expect(
			await t.query(internal.plugins.preflight_publish_plugin_version, {
				userId: publisherA,
				name: "media",
				version: "0.1.0",
				artifactHash,
			}),
		).toEqual({ _yay: { existingReady: null } });

		await register_media_plugin({ t, userId: publisherB });
		await expect(register_media_plugin({ t, userId: publisherA })).rejects.toThrow(
			"Plugin name is already owned by another publisher",
		);
	});

	test("keeps an incomplete source snapshot hidden until a retry finalizes it", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const previous = await register_media_plugin({ t, userId: membership.userId });
		let uploadCount = 0;
		vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
			if (String(input) === "https://r2.test/source-upload") {
				uploadCount += 1;
				// A 4xx is not resent by `r2_put_object`, so the second file fails for good.
				return new Response(null, { status: uploadCount === 2 ? 403 : 200 });
			}
			return new Response(null, { status: 200 });
		});

		await expect(
			register_media_plugin({
				t,
				userId: membership.userId,
				version: "0.2.0",
				artifactHash: `sha256:${"d".repeat(64)}`,
				sourceFiles: [
					{ path: "dist/backend/worker.js", rawText: "export default {};" },
					{ path: "dist/page/index.html", rawText: "<main>Media</main>" },
				],
			}),
		).rejects.toThrow("Failed to create external source file");

		const failed = await t.run((ctx) =>
			ctx.db
				.query("plugins_versions")
				.withIndex("by_name_version", (q) => q.eq("name", "media").eq("version", "0.2.0"))
				.unique(),
		);
		if (!failed) {
			throw new Error("Expected the failed version");
		}
		expect(failed).toMatchObject({ sourceStatus: "failed", isLatest: false });
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", previous.pluginVersionId))).toMatchObject({
			sourceStatus: "ready",
			isLatest: true,
		});
		const installFailed = await t.withIdentity(user_identity(membership.userId)).mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: failed._id,
			...media_plugin_consent,
		});
		expect(installFailed).toEqual({
			_nay: { message: "Plugin version is not ready and cannot be installed" },
		});

		vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 200 }));
		const retried = await register_media_plugin({
			t,
			userId: membership.userId,
			version: "0.2.0",
			artifactHash: `sha256:${"d".repeat(64)}`,
			sourceFiles: [
				{ path: "dist/backend/worker.js", rawText: "export default {};" },
				{ path: "dist/page/index.html", rawText: "<main>Media</main>" },
			],
		});
		expect(retried.pluginVersionId).toBe(failed._id);
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", retried.pluginVersionId))).toMatchObject({
			sourceStatus: "ready",
			isLatest: true,
		});
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", previous.pluginVersionId))).toMatchObject({
			isLatest: false,
		});
	});

	test("registers, installs, and materializes handlers and source tree", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));

		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		const listed = await asOwner.query(api.plugins.list_installations, { membershipId: membership.membershipId });
		expect(listed).toHaveLength(1);
		expect(listed[0]!.installation.pluginName).toBe("media");
		expect(listed[0]!.handlers.map((handler: { contentType?: string }) => handler.contentType).sort()).toEqual([
			"image/png",
			"video/mp4",
		]);
		const source = await t.query(internal.files_nodes.read_file_content_from_chunks, {
			organizationId: organizations_GLOBAL_ORGANIZATION_ID,
			workspaceId: organizations_GLOBAL_PLUGINS_WORKSPACE_ID,
			userId: membership.userId,
			subject: { kind: "user", userId: membership.userId, plugin: null },
			path: `/${registered.pluginVersionId}/dist/backend/worker.js`,
			mode: { kind: "full", maxBytes: 100_000 },
		});
		expect(source?.content).toBe("export const plugin = 'media';");
	});

	test("rejects same-name plugin installs from a different source repository", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const first = await register_media_plugin({
			t,
			userId: membership.userId,
			sourceRepositoryUrl: "https://github.com/example-org/media-plugin",
			sourceOwner: "example-org",
			sourceRepo: "media-plugin",
		});
		const replacement = await register_media_plugin({
			t,
			userId: membership.userId,
			version: "0.2.0",
			sourceRepositoryUrl: "https://github.com/other/media-plugin",
			sourceOwner: "other",
			sourceRepo: "media-plugin",
			sourceCommitSha: "abcdefabcdefabcdefabcdefabcdefabcdefabcd",
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: first.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		const rejected = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: replacement.pluginVersionId,
			...media_plugin_consent,
		});

		expect(rejected).toEqual({ _nay: { message: "Plugin name already installed from a different source" } });
	});

	test("stores installation secrets encrypted and lists only redacted metadata", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		const saved = await asOwner.mutation(api.plugins.save_installation_secrets, {
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-plugin-secret" }],
			deleteNames: [],
		});
		if (saved._nay) {
			throw new Error(saved._nay.message);
		}

		const listed = await asOwner.query(api.plugins.list_installation_secrets, {
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
		});
		expect(listed).toEqual([
			expect.objectContaining({
				name: "OPENAI_API_KEY",
				valuePreview: "configured",
			}),
		]);
		expect(JSON.stringify(listed)).not.toContain("sk-plugin-secret");

		const resolved = await t.mutation(internal.plugins.get_secret_for_runtime, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			installationId: installed._yay.installationId,
			name: "OPENAI_API_KEY",
		});
		if (!resolved) {
			throw new Error("Expected secret doc");
		}
		expect(resolved.tier).toBe("installation");
		expect(new TextDecoder().decode(resolved.secret.ciphertext)).not.toContain("sk-plugin-secret");

		const decrypted = await t.action(internal.plugins.decrypt_secret_for_runtime, { resolved });
		expect(decrypted).toEqual({ _yay: "sk-plugin-secret" });

		await t.run((ctx) =>
			ctx.db.patch("organizations_workspaces", membership.workspaceId, {
				pluginDataPurgeStartedAt: Date.now(),
			}),
		);
		expect(
			await t.mutation(internal.plugins.get_secret_for_runtime, {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installed._yay.installationId,
				name: "OPENAI_API_KEY",
			}),
		).toBeNull();
	});

	test("stores .env secret batches with a single plugin-management mutation", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		const saved = await asOwner.mutation(api.plugins.save_installation_secrets, {
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			secrets: [
				{ name: "CLOUDFLARE_MEDIA_TRANSFORMER_URL", value: "https://media-transformer.test" },
				{ name: "CLOUDFLARE_MEDIA_TRANSFORMER_SECRET", value: "media-secret" },
				{ name: "OPENAI_API_KEY", value: "sk-batch-secret" },
			],
			deleteNames: [],
		});
		if (saved._nay) {
			throw new Error(saved._nay.message);
		}
		expect(saved._yay.count).toBe(3);

		const listed = await asOwner.query(api.plugins.list_installation_secrets, {
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
		});
		expect(listed.map((secret: { name: string }) => secret.name).sort()).toEqual([
			"CLOUDFLARE_MEDIA_TRANSFORMER_SECRET",
			"CLOUDFLARE_MEDIA_TRANSFORMER_URL",
			"OPENAI_API_KEY",
		]);
		expect(JSON.stringify(listed)).not.toContain("sk-batch-secret");
	});

	test("one save writes and deletes installation secrets together", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const target = { membershipId: membership.membershipId, installationId: installed._yay.installationId };
		// Insert the existing secrets directly, so the test spends one plugins_manage rate-limit token on the save.
		await t.run(async (ctx) => {
			const installation = (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!;
			for (const name of ["OLD_KEY", "KEPT_KEY"]) {
				await ctx.db.insert("plugins_workspace_installation_secrets", {
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					installationId: installation._id,
					pluginName: installation.pluginName,
					name,
					ciphertext: new ArrayBuffer(1),
					nonce: new ArrayBuffer(12),
					valuePreview: "configured",
					createdBy: membership.userId,
					updatedBy: membership.userId,
					updatedAt: Date.now(),
				});
			}
		});

		const saved = await asOwner.mutation(api.plugins.save_installation_secrets, {
			...target,
			secrets: [{ name: "NEW_KEY", value: "new" }],
			deleteNames: ["OLD_KEY"],
		});
		expect(saved).toEqual({ _yay: { count: 1 } });

		const listed = await asOwner.query(api.plugins.list_installation_secrets, target);
		expect(listed.map((secret: { name: string }) => secret.name)).toEqual(["KEPT_KEY", "NEW_KEY"]);
	});

	test("refuses an oversized value in a .env secret batch and writes none of the batch", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		const rejected = await asOwner.mutation(api.plugins.save_installation_secrets, {
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			secrets: [
				{ name: "QA_SMALL", value: "small-ok" },
				{ name: "QA_BIG", value: "x".repeat(16 * 1024 + 1) },
			],
			deleteNames: [],
		});

		// The whole batch shares one transaction, so a refused batch must leave no sibling behind.
		expect(
			await asOwner.query(api.plugins.list_installation_secrets, {
				membershipId: membership.membershipId,
				installationId: installed._yay.installationId,
			}),
		).toEqual([]);
		expect(rejected).toEqual({ _nay: { message: "Secret values must be at most 16 KiB" } });
	});

	test("serves installation secrets through the host secret endpoint with a running plugin token", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const saved = await asOwner.mutation(api.plugins.save_installation_secrets, {
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-runtime-secret" }],
			deleteNames: [],
		});
		if (saved._nay) {
			throw new Error(saved._nay.message);
		}

		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "secret.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:secret-test",
				status: "queued",
				acceptedCapabilities: installation.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		const apiToken = `plr_${"a".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});

		const response = await t.fetch("/api/internal/plugins/host/secret-get", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"X-Bonobo-Runner-Authorization": `Bearer ${process.env.PLUGIN_RUNNER_HOST_SECRET}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				name: "OPENAI_API_KEY",
			}),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ value: "sk-runtime-secret" });

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(run?.apiCallCount).toBe(1);
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			sequence: 1,
			kind: "api_request",
			route: "/api/internal/plugins/host/secret-get",
			status: "succeeded",
			responseStatus: 200,
			errorMessage: null,
		});
		// Calls carry route-level telemetry only: no secret names, values, or tokens.
		expect(JSON.stringify(calls)).not.toContain("sk-runtime-secret");
		expect(JSON.stringify(calls)).not.toContain("OPENAI_API_KEY");
		expect(JSON.stringify(calls)).not.toContain(apiToken);
	});

	test("records runner-local host call telemetry without storing raw payloads", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "audio.mp4",
			contentType: "video/mp4",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:runner-call-test",
				status: "queued",
				acceptedCapabilities: ["outbound.fetch"],
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		const apiToken = `plr_${"b".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});

		// Dual auth: the plugin bearer alone can never reach runner-internal routes.
		const forged = await t.fetch("/api/internal/plugins/host/claim-runner-call", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ requestBytes: 3 }),
		});
		expect(forged.status).toBe(401);
		const wrongRunnerSecret = await t.fetch("/api/internal/plugins/host/claim-runner-call", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"X-Bonobo-Runner-Authorization": "Bearer not-the-runner-secret",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ requestBytes: 3 }),
		});
		expect(wrongRunnerSecret.status).toBe(401);
		// The runner secret alone is equally useless without the run's bearer.
		const missingBearer = await t.fetch("/api/internal/plugins/host/claim-runner-call", {
			method: "POST",
			headers: {
				"X-Bonobo-Runner-Authorization": `Bearer ${process.env.PLUGIN_RUNNER_HOST_SECRET}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ requestBytes: 3 }),
		});
		expect(missingBearer.status).toBe(401);
		// The Bearer scheme itself is part of both doors: `get_runner_authorization_token` and
		// `get_bearer_token` in plugins_runtime.ts return null for any other scheme, so the raw
		// runner secret and a Basic-scheme bearer must both stay refused.
		const rawSchemeRunnerSecret = await t.fetch("/api/internal/plugins/host/claim-runner-call", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"X-Bonobo-Runner-Authorization": `${process.env.PLUGIN_RUNNER_HOST_SECRET}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ requestBytes: 3 }),
		});
		expect(rawSchemeRunnerSecret.status).toBe(401);
		const basicSchemeBearer = await t.fetch("/api/internal/plugins/host/claim-runner-call", {
			method: "POST",
			headers: {
				Authorization: `Basic ${apiToken}`,
				"X-Bonobo-Runner-Authorization": `Bearer ${process.env.PLUGIN_RUNNER_HOST_SECRET}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ requestBytes: 3 }),
		});
		expect(basicSchemeBearer.status).toBe(401);

		const claimed = await t.fetch("/api/internal/plugins/host/claim-runner-call", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"X-Bonobo-Runner-Authorization": `Bearer ${process.env.PLUGIN_RUNNER_HOST_SECRET}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				requestBytes: 3,
			}),
		});
		expect(claimed.status).toBe(200);
		const claimedBody = (await claimed.json()) as { callId: string };
		const finished = await t.fetch("/api/internal/plugins/host/finish-runner-call", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"X-Bonobo-Runner-Authorization": `Bearer ${process.env.PLUGIN_RUNNER_HOST_SECRET}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				callId: claimedBody.callId,
				status: "succeeded",
				errorMessage: null,
				requestBytes: 3,
				responseBytes: 23,
				responseStatus: 200,
			}),
		});
		expect(finished.status).toBe(200);
		// A duplicate finish settles idempotently instead of erroring or rewriting the doc.
		const finishedAgain = await t.fetch("/api/internal/plugins/host/finish-runner-call", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"X-Bonobo-Runner-Authorization": `Bearer ${process.env.PLUGIN_RUNNER_HOST_SECRET}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				callId: claimedBody.callId,
				status: "failed",
				errorMessage: "late duplicate",
			}),
		});
		expect(finishedAgain.status).toBe(200);

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		// The failed forgeries consumed nothing; only the real claim burned a quota slot.
		expect(run?.apiCallCount).toBe(1);
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			sequence: 1,
			kind: "outbound_fetch",
			route: "outbound",
			status: "succeeded",
			requestBytes: 3,
			responseBytes: 23,
			responseStatus: 200,
			errorMessage: null,
		});
		expect(JSON.stringify(calls)).not.toContain("AQID");
		expect(JSON.stringify(calls)).not.toContain(apiToken);
		const visibleCalls = await asOwner.query(api.plugins.list_run_calls, {
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			runId,
		});
		expect(visibleCalls).toHaveLength(1);
		expect(visibleCalls[0]).toMatchObject({
			sequence: 1,
			kind: "outbound_fetch",
			route: "outbound",
			status: "succeeded",
			requestBytes: 3,
			responseBytes: 23,
			responseStatus: 200,
		});
		expect(JSON.stringify(visibleCalls)).not.toContain("AQID");
	});

	test("rejects host API calls once the shared 20-call run quota is exhausted", async () => {
		const t = test_convex();
		const { runId, apiToken } = await start_running_plugin_run(t, {
			acceptedCapabilities: ["outbound.fetch"],
			tokenSeed: "a",
		});
		// Drive the run to the ceiling; the 21st call is refused before it can allocate a sequence
		// or insert a call, so nothing about the quota can be bypassed by racing routes.
		await t.run((ctx) => ctx.db.patch("plugins_event_runs", runId, { apiCallCount: 20 }));

		const rejected = await t.fetch("/api/internal/plugins/host/claim-runner-call", {
			method: "POST",
			headers: runner_host_headers(apiToken),
			body: JSON.stringify({ requestBytes: 1 }),
		});
		expect(rejected.status).toBe(429);

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(run?.apiCallCount).toBe(20);
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls).toHaveLength(0);
	});

	test("denies secret-get to a plugin run without the secrets.read capability", async () => {
		const t = test_convex();
		const { runId, apiToken } = await start_running_plugin_run(t, {
			acceptedCapabilities: ["outbound.fetch"],
			tokenSeed: "b",
		});
		const response = await t.fetch("/api/internal/plugins/host/secret-get", {
			method: "POST",
			headers: runner_host_headers(apiToken),
			body: JSON.stringify({ name: "OPENAI_API_KEY" }),
		});
		expect(response.status).toBe(403);

		// A disallowed call still burns a quota slot and leaves exactly one settled, failed call.
		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(run?.apiCallCount).toBe(1);
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			status: "failed",
			responseStatus: 403,
			route: "/api/internal/plugins/host/secret-get",
		});
	});

	test("denies an outbound claim to a plugin run without the outbound.fetch capability", async () => {
		const t = test_convex();
		const { runId, apiToken } = await start_running_plugin_run(t, {
			acceptedCapabilities: ["plugin.secrets.read"],
			tokenSeed: "c",
		});
		const response = await t.fetch("/api/internal/plugins/host/claim-runner-call", {
			method: "POST",
			headers: runner_host_headers(apiToken),
			body: JSON.stringify({ requestBytes: 1 }),
		});
		expect(response.status).toBe(403);

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(run?.apiCallCount).toBe(1);
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ status: "failed", responseStatus: 403, route: "outbound" });
	});

	test("rejects a user API key presented to the runner-internal host routes", async () => {
		const t = test_convex();
		const { membership, asOwner } = await start_running_plugin_run(t, { tokenSeed: "d" });
		// Credential management requires a Clerk-backed user; the base membership mock leaves it null.
		await t.run((ctx) => ctx.db.patch("users", membership.userId, { clerkUserId: `clerk-${membership.userId}` }));
		const created = await asOwner.mutation(api.public_api.api_credential_create, {
			serviceAccountId: null,
			membershipId: membership.membershipId,
			name: "Files key",
			scopes: ["files:read"],
		});
		if (created._nay) {
			throw new Error(created._nay.message);
		}
		// A valid runner secret plus a real user API key still fails: only `plugin_run` principals may
		// reach these routes, so a user key can never resolve secrets or claim outbound accounting.
		const response = await t.fetch("/api/internal/plugins/host/secret-get", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${created._yay.credential}`,
				"X-Bonobo-Runner-Authorization": `Bearer ${process.env.PLUGIN_RUNNER_HOST_SECRET}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ name: "OPENAI_API_KEY" }),
		});
		expect(response.status).toBe(401);
	});

	test("rejects a well-formed but unknown plugin run token", async () => {
		const t = test_convex();
		await start_running_plugin_run(t, { tokenSeed: "e" });
		// Same shape as a real token (plr_ + 64 hex) but no matching run hash: 401, not a 500.
		const unknownToken = `plr_${"f".repeat(64)}`;
		const response = await t.fetch("/api/internal/plugins/host/secret-get", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${unknownToken}`,
				"X-Bonobo-Runner-Authorization": `Bearer ${process.env.PLUGIN_RUNNER_HOST_SECRET}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ name: "OPENAI_API_KEY" }),
		});
		expect(response.status).toBe(401);
	});

	test("revokes a run token when its triggering upload is archived", async () => {
		const t = test_convex();
		const { runId, upload, apiToken } = await start_running_plugin_run(t, { tokenSeed: "1" });
		// Deleting the source folder/file archives the node; a run whose authority outlived its
		// upload must not keep writing, or publishing beside it would resurrect the deleted parent.
		await t.run((ctx) => ctx.db.patch("files_nodes", upload.nodeId, { archiveOperationId: "op_test_archive" }));

		const response = await t.fetch("/api/internal/plugins/host/secret-get", {
			method: "POST",
			headers: runner_host_headers(apiToken),
			body: JSON.stringify({ name: "OPENAI_API_KEY" }),
		});
		expect(response.status).toBe(401);

		// The rejection happens at principal resolution, before any quota slot is consumed.
		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(run?.apiCallCount).toBe(0);
	});

	test("refuses an upload run archiving a member's file that merely sits beside its upload", async () => {
		const t = test_convex();
		const { membership, upload, apiToken } = await start_running_plugin_run(t, { tokenSeed: "6" });

		// A member's own file in the same folder as the triggering upload. The run holds no file
		// capability at all — the sibling-write baseline gives it `files:write` just because a
		// source file exists, so the archive door is the only thing standing between the plugin
		// and this file.
		const memberFileId = await t.run(async (ctx) => {
			const now = Date.now();
			return await ctx.db.insert("files_nodes", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				parentId: "root",
				name: "board-minutes.md",
				sortName: files_sort_text_key("board-minutes.md"),
				path: "/board-minutes.md",
				treePath: "/board-minutes.md",
				pathDepth: 1,
				kind: "file",
				contentType: "text/markdown;charset=utf-8",
				lowercaseExtension: "md",
				createdBy: membership.userId,
				updatedBy: membership.userId,
				updatedAt: now,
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
				archiveOperationId: null,
			});
		});
		expect(upload.nodeId).not.toBe(memberFileId);

		const refused = await t.fetch("/api/v1/files/plugin-archive", {
			method: "POST",
			headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
			body: JSON.stringify({ path: "/board-minutes.md" }),
		});
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });

		// The file is still there. Archiving is how a delete looks in this product, so a passing
		// status alone would not prove the member kept their work.
		const stillActive = await t.run((ctx) => ctx.db.get("files_nodes", memberFileId));
		expect(stillActive?.archiveOperationId).toBeNull();
	});

	test("stops authenticating a run token after the run reaches a terminal state", async () => {
		const t = test_convex();
		const { runId, apiToken } = await start_running_plugin_run(t, { tokenSeed: "2" });
		await t.mutation(internal.plugins_runtime.finish_event_run, {
			runId,
			outcome: {
				kind: "runner_response",
				runnerOk: true,
				runnerHttpStatus: 200,
				bodyStatus: "succeeded",
				runnerErrorMessage: null,
				pluginStatus: 200,
			},
		});

		// The terminal transition clears the token hash/expiry, so the same bearer no longer resolves.
		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(run?.apiTokenHash).toBeUndefined();
		expect(run?.apiTokenExpiresAt).toBeUndefined();

		const reuse = await t.fetch("/api/internal/plugins/host/secret-get", {
			method: "POST",
			headers: runner_host_headers(apiToken),
			body: JSON.stringify({ name: "OPENAI_API_KEY" }),
		});
		expect(reuse.status).toBe(401);
	});

	test("refuses a download URL when the run token is in its final second", async () => {
		const t = test_convex();
		const { runId, upload, apiToken } = await start_running_plugin_run(t, { tokenSeed: "3" });
		await t.run((ctx) => ctx.db.patch("files_r2_assets", upload.assetId, { r2Key: "plugins/test/final-second.png" }));
		// Alive enough to authenticate, but under the 1s signing granularity: any URL would
		// have to outlive the token, so the route must refuse instead of flooring the TTL up.
		await t.run((ctx) => ctx.db.patch("plugins_event_runs", runId, { apiTokenExpiresAt: Date.now() + 900 }));
		const response = await t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
			body: JSON.stringify({ fileNodeIds: [String(upload.nodeId)] }),
		});
		expect(response.status).toBe(401);
	});

	test("settles the run call when the download bulk bucket refuses", async () => {
		const t = test_convex();
		const { runId, upload, apiToken } = await start_running_plugin_run(t, { tokenSeed: "5" });
		// Freeze the limiter clock, so the drained bucket does not refill on a slow machine.
		vi.spyOn(Date, "now").mockReturnValue(Date.now());
		const drained = await t.run((ctx) =>
			rate_limiter_limit_by_key(ctx, {
				name: "public_api_files_download_bulk",
				key: `plugin_run:plugin_run:${runId}`,
				count: 20,
			}),
		);
		expect(drained).toBeNull();

		const response = await t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
			body: JSON.stringify({ fileNodeIds: [String(upload.nodeId)] }),
		});
		expect(response.status).toBe(429);
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ status: "failed", responseStatus: 429, errorCode: "rate_limited" });
	});

	test("suppresses a signed source url when the plugin run becomes terminal during signing", async () => {
		const t = test_convex();
		const { runId, upload, apiToken } = await start_running_plugin_run(t, { tokenSeed: "4" });
		await t.run((ctx) =>
			ctx.db.patch("files_r2_assets", upload.assetId, { r2Key: "plugins/test/terminal-during-signing.png" }),
		);
		const signingStarted = Promise.withResolvers<void>();
		const signingGate = Promise.withResolvers<void>();
		vi.spyOn(R2.prototype, "getUrl").mockImplementation(async () => {
			signingStarted.resolve();
			await signingGate.promise;
			return "https://r2.test/object";
		});

		const responsePromise = t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
			body: JSON.stringify({ fileNodeIds: [String(upload.nodeId)] }),
		});
		await signingStarted.promise;
		await t.mutation(internal.plugins_runtime.finish_event_run, {
			runId,
			outcome: {
				kind: "runner_response",
				runnerOk: true,
				runnerHttpStatus: 200,
				bodyStatus: "succeeded",
				runnerErrorMessage: null,
				pluginStatus: 200,
			},
		});
		signingGate.resolve();

		const response = await responsePromise;
		expect(response.status).toBe(401);
		expect(await response.json()).toEqual({ message: "Unauthenticated", errorCode: "unauthenticated" });
	});

	test("enqueues multiple upload plugins without storing plugin work ids on the source asset", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const media = await register_media_plugin({ t, userId: membership.userId, name: "media" });
		const alternate = await register_media_plugin({
			t,
			userId: membership.userId,
			name: "media-alt",
			displayName: "Media Alt",
			contentTypes: ["image/png"],
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));
		for (const plugin of [media, alternate]) {
			const installed = await asOwner.mutation(api.plugins.install_version, {
				membershipId: membership.membershipId,
				pluginVersionId: plugin.pluginVersionId,
				...media_plugin_consent,
			});
			if (installed._nay) {
				throw new Error(installed._nay.message);
			}
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "multi.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await t.run((ctx) => ctx.db.patch("files_r2_assets", upload._yay.assetId, { r2Key: "uploads/multi.png" }));

		const enqueued = await t.run(async (ctx) => {
			const asset = await ctx.db.get("files_r2_assets", upload._yay.assetId);
			const fileNode = await ctx.db.get("files_nodes", upload._yay.nodeId);
			if (!asset || !fileNode) {
				throw new Error("Expected upload fixture docs");
			}
			return await plugins_runtime_db_enqueue_upload_completed_runs(ctx, {
				asset,
				fileNode,
				eventId: "r2:multi",
			});
		});

		expect(enqueued).toEqual({ enqueued: 2 });
		const asset = await t.run((ctx) => ctx.db.get("files_r2_assets", upload._yay.assetId));
		expect(asset?.processingWorkId).toBeUndefined();
		const runs = await t.run((ctx) => ctx.db.query("plugins_event_runs").collect());
		expect(runs).toHaveLength(2);
		expect(runs.every((run) => run.workId !== undefined)).toBe(true);
		expect(new Set(runs.map((run) => run.installationId)).size).toBe(2);
		for (const run of runs) {
			const installation = await t.run((ctx) => ctx.db.get("plugins_workspace_installations", run.installationId));
			expect(run.serviceAccountId).toBeDefined();
			expect(run.serviceAccountId).toBe(installation?.serviceAccountId);
		}

		await drain_scheduled_work(t);
	});

	test("an upload with a service attempt receipt never dispatches upload runs", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId, contentTypes: ["image/png"] });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "meetings/meeting-1/service-artifact.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await t.run((ctx) => ctx.db.patch("files_r2_assets", upload._yay.assetId, { r2Key: "uploads/service.png" }));

		// The receipt keeps this file's service origin separate from the target's current pointer.
		const targetId = await t.run(async (ctx) => {
			const now = Date.now();
			const destination = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", membership.organizationId)
						.eq("workspaceId", membership.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/meetings/meeting-1")
						.eq("archiveOperationId", null),
				)
				.first();
			if (!destination) {
				throw new Error("Expected the service target destination folder");
			}
			const targetId = await ctx.db.insert("plugin_service_storage_targets", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installed._yay.installationId,
				filePairId: null,
				serviceAccountId: null,
				idempotencyKey: "meeting-1",
				targetKey: "artifact",
				requestFingerprint: "{}",
				destinationPath: destination.path,
				destinationNodeId: destination._id,
				path: "/meetings/meeting-1/service-artifact.png",
				contentType: "image/png",
				declaredBytes: 1024,
				actualBytes: null,
				chargedBytes: 0,
				nodeId: upload._yay.nodeId,
				assetId: upload._yay.assetId,
				state: "pending",
				createdBy: membership.userId,
				updatedAt: now,
				readOnly: false,
				force: false,
				nonCollaborative: false,
				destinationEpoch: 1,
			});
			await ctx.db.insert("plugin_service_storage_attempts", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				targetId,
				assetId: upload._yay.assetId,
			});
			return targetId;
		});

		const gated = await t.run(async (ctx) => {
			const asset = await ctx.db.get("files_r2_assets", upload._yay.assetId);
			const fileNode = await ctx.db.get("files_nodes", upload._yay.nodeId);
			if (!asset || !fileNode) {
				throw new Error("Expected upload fixture docs");
			}
			return await plugins_runtime_db_enqueue_upload_completed_runs(ctx, {
				asset,
				fileNode,
				eventId: "r2:service-artifact",
			});
		});
		expect(gated).toEqual({ enqueued: 0 });
		expect(await t.run((ctx) => ctx.db.query("plugins_event_runs").collect())).toHaveLength(0);

		// Positive control: the same asset dispatches once its service ownership docs are gone, so the
		// refusal above came from the gate and not from some other eligibility check.
		await t.run(async (ctx) => {
			const receipt = await ctx.db
				.query("plugin_service_storage_attempts")
				.withIndex("by_asset", (q) => q.eq("assetId", upload._yay.assetId))
				.first();
			await ctx.db.delete("plugin_service_storage_attempts", receipt!._id);
			await ctx.db.delete("plugin_service_storage_targets", targetId);
		});
		const ungated = await t.run(async (ctx) => {
			const asset = await ctx.db.get("files_r2_assets", upload._yay.assetId);
			const fileNode = await ctx.db.get("files_nodes", upload._yay.nodeId);
			if (!asset || !fileNode) {
				throw new Error("Expected upload fixture docs");
			}
			return await plugins_runtime_db_enqueue_upload_completed_runs(ctx, {
				asset,
				fileNode,
				eventId: "r2:service-artifact-control",
			});
		});
		expect(ungated).toEqual({ enqueued: 1 });

		await drain_scheduled_work(t);
	});

	test("dispatches automatic runs only for files in the configured folders", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId, contentTypes: ["image/png"] });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		const configured = await asOwner.mutation(api.plugins.update_installation_configuration, {
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			configurationYaml: ["triggers:", "  files.upload.completed:", "    folders:", "      - /meetings"].join("\n"),
		});
		if (configured._nay) {
			throw new Error(configured._nay.message);
		}

		async function enqueue_at_path(filePath: string, index: number) {
			const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
				membershipId: membership.membershipId,
				parentId: "root",
				filename: `folder-policy-${index}.png`,
				contentType: "image/png",
				size: 1024,
			});
			if (upload._nay) {
				throw new Error(upload._nay.message);
			}
			return await t.run(async (ctx) => {
				await Promise.all([
					ctx.db.patch("files_r2_assets", upload._yay.assetId, {
						r2Key: `uploads/folder-policy-${index}.png`,
					}),
					ctx.db.patch("files_nodes", upload._yay.nodeId, { path: filePath, treePath: filePath }),
				]);
				const asset = await ctx.db.get("files_r2_assets", upload._yay.assetId);
				const fileNode = await ctx.db.get("files_nodes", upload._yay.nodeId);
				if (!asset || !fileNode) {
					throw new Error("Expected upload fixture docs");
				}
				return await plugins_runtime_db_enqueue_upload_completed_runs(ctx, {
					asset,
					fileNode,
					eventId: `r2:folder-policy-${index}`,
				});
			});
		}

		expect(await enqueue_at_path("/meetings/photo.png", 1)).toEqual({ enqueued: 1 });
		expect(await enqueue_at_path("/meetings/customer-calls/photo.png", 2)).toEqual({ enqueued: 1 });
		expect(await enqueue_at_path("/meetings-old/photo.png", 3)).toEqual({ enqueued: 0 });
		expect(await enqueue_at_path("/Meetings/photo.png", 4)).toEqual({ enqueued: 0 });

		await t.run((ctx) =>
			ctx.db.patch("plugins_workspace_installations", installed._yay.installationId, {
				configurationYaml: "triggers:\n  files.upload.completed:\n    folders: []\n",
			}),
		);
		expect(await enqueue_at_path("/meetings/disabled.png", 5)).toEqual({ enqueued: 0 });

		const runs = await t.run((ctx) => ctx.db.query("plugins_event_runs").collect());
		expect(runs).toHaveLength(2);

		await drain_scheduled_work(t);
	});

	test("keeps automatic folder policies isolated between subscribed installations", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const meetingsPlugin = await register_media_plugin({
			t,
			userId: membership.userId,
			name: "meetings-media",
			displayName: "Meetings Media",
			contentTypes: ["image/png"],
		});
		const documentsPlugin = await register_media_plugin({
			t,
			userId: membership.userId,
			name: "documents-media",
			displayName: "Documents Media",
			contentTypes: ["image/png"],
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const meetingsInstalled = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: meetingsPlugin.pluginVersionId,
			...media_plugin_consent,
		});
		const documentsInstalled = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: documentsPlugin.pluginVersionId,
			...media_plugin_consent,
		});
		if (meetingsInstalled._nay || documentsInstalled._nay) {
			throw new Error(meetingsInstalled._nay?.message ?? documentsInstalled._nay?.message);
		}

		await t.run(async (ctx) => {
			await Promise.all([
				ctx.db.patch("plugins_workspace_installations", meetingsInstalled._yay.installationId, {
					configurationYaml: "triggers:\n  files.upload.completed:\n    folders:\n      - /meetings\n",
				}),
				ctx.db.patch("plugins_workspace_installations", documentsInstalled._yay.installationId, {
					configurationYaml: "triggers:\n  files.upload.completed:\n    folders:\n      - /documents\n",
				}),
			]);
			return null;
		});

		async function upload_and_dispatch(args: { filename: string; path: string; eventId: string }) {
			const { path, eventId, filename } = args;

			const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
				membershipId: membership.membershipId,
				parentId: "root",
				filename,
				contentType: "image/png",
				size: 1024,
			});
			if (upload._nay) {
				throw new Error(upload._nay.message);
			}
			await t.run((ctx) => ctx.db.patch("files_nodes", upload._yay.nodeId, { path, treePath: path }));
			const processed = await t.mutation(internal.r2.process_uploaded_asset_event, {
				assetId: upload._yay.assetId,
				r2Key: r2_create_asset_key({
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					assetId: upload._yay.assetId,
				}),
				size: 1024,
				eventId,
			});
			expect(processed).toEqual({ _yay: null });
			return upload._yay.nodeId;
		}

		const meetingsNodeId = await upload_and_dispatch({
			filename: "meeting.png",
			path: "/meetings/meeting.png",
			eventId: "r2:meeting",
		});
		let runs = await t.run((ctx) => ctx.db.query("plugins_event_runs").collect());
		expect(runs.map((run) => ({ fileNodeId: run.fileNodeId, installationId: run.installationId }))).toEqual([
			{ fileNodeId: meetingsNodeId, installationId: meetingsInstalled._yay.installationId },
		]);

		const documentsNodeId = await upload_and_dispatch({
			filename: "document.png",
			path: "/documents/document.png",
			eventId: "r2:document",
		});
		runs = await t.run((ctx) => ctx.db.query("plugins_event_runs").collect());
		expect(runs.map((run) => ({ fileNodeId: run.fileNodeId, installationId: run.installationId }))).toEqual([
			{ fileNodeId: meetingsNodeId, installationId: meetingsInstalled._yay.installationId },
			{ fileNodeId: documentsNodeId, installationId: documentsInstalled._yay.installationId },
		]);

		await drain_scheduled_work(t);
	});

	test("dispatches upload events for any handler-subscribed content type", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({
			t,
			userId: membership.userId,
			name: "notes-blob",
			displayName: "Notes Blob",
			contentTypes: ["application/x-notes"],
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		// The stored type decides what an upload becomes. A text type would turn into an editable
		// document and never dispatch. A type the app does not edit stays a stored blob, and the
		// type the client declared drives dispatch, whatever the name says.
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "notes.dat",
			contentType: "application/x-notes",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}

		const processed = await t.mutation(internal.r2.process_uploaded_asset_event, {
			assetId: upload._yay.assetId,
			r2Key: r2_create_asset_key({
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
			}),
			size: 1024,
			eventId: "r2:notes",
		});
		expect(processed).toEqual({ _yay: null });
		const runs = await t.run((ctx) => ctx.db.query("plugins_event_runs").collect());
		expect(runs).toHaveLength(1);
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, runs[0]!._id))).toMatchObject({
			status: "queued",
		});
		expect(runs[0]).toMatchObject({ installationId: installed._yay.installationId, event: "files.upload.completed" });
		const asset = await t.run((ctx) => ctx.db.get("files_r2_assets", upload._yay.assetId));
		expect(asset?.processingWorkId).toBeNull();

		const unsubscribed = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "archive.zip",
			contentType: "application/zip",
			size: 1024,
		});
		if (unsubscribed._nay) {
			throw new Error(unsubscribed._nay.message);
		}
		const processedUnsubscribed = await t.mutation(internal.r2.process_uploaded_asset_event, {
			assetId: unsubscribed._yay.assetId,
			r2Key: r2_create_asset_key({
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: unsubscribed._yay.assetId,
			}),
			size: 1024,
			eventId: "r2:archive",
		});
		expect(processedUnsubscribed).toEqual({ _yay: null });
		const runsAfterUnsubscribed = await t.run((ctx) => ctx.db.query("plugins_event_runs").collect());
		expect(runsAfterUnsubscribed).toHaveLength(1);
		const unsubscribedAsset = await t.run((ctx) => ctx.db.get("files_r2_assets", unsubscribed._yay.assetId));
		expect(unsubscribedAsset?.processingWorkId).toBeNull();

		await drain_scheduled_work(t);
	});

	test("rejects markdown output conflicts when overwrite is fail", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "conflict.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		const conflict = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "existing.md",
			contentType: "text/markdown;charset=utf-8",
			size: 3,
		});
		if (conflict._nay) {
			throw new Error(conflict._nay.message);
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:overwrite-test",
				status: "queued",
				acceptedCapabilities: installation.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		const apiToken = `plr_${"c".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});

		const response = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				path: "/existing.md",
				content: "# New",
				overwrite: "fail",
			}),
		});

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ message: "A file already exists at this path", errorCode: "file_exists" });
		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		// The failed constraint still burned a quota slot.
		expect(run?.apiCallCount).toBe(1);
		expect(run?.outputWriteCount).toBe(0);
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			sequence: 1,
			kind: "api_request",
			route: "/api/v1/files/write",
			status: "failed",
			responseStatus: 409,
			errorCode: "file_exists",
			errorMessage: "A file already exists at this path",
		});
		expect(calls[0]?.finishedAt).toBeDefined();
		// No unpublished stage survives a conflict rejection.
		expect(await t.run((ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
	});

	test("refuses plugin output into a locked destination and records the refusal without content", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const folderId = await t.run(async (ctx) => {
			const now = Date.now();
			return await ctx.db.insert("files_nodes", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				parentId: files_ROOT_ID,
				name: "media",
				sortName: files_sort_text_key("media"),
				path: "/media",
				treePath: "/media/",
				pathDepth: 1,
				kind: "folder",
				lowercaseExtension: null,
				createdBy: membership.userId,
				updatedBy: membership.userId,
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
				archiveOperationId: null,
			});
		});
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: folderId,
			filename: "trigger.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:locked-destination-test",
				status: "queued",
				acceptedCapabilities: installation.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		const apiToken = `plr_${"9".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});

		// First prove that the plugin can write before the folder is locked.
		const allowed = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ path: "/media/note.md", content: "# Note\n" }),
		});
		expect(allowed.status).toBe(200);

		const locked = await asOwner.mutation(api.files_nodes.read_only_set, {
			readOnly: true,
			membershipId: membership.membershipId,
			nodeId: folderId,
		});
		expect(locked._nay).toBeUndefined();

		// A plugin cannot bypass the lock. It gets the same read_only refusal as any other writer.
		const refused = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ path: "/media/locked-note.md", content: "SECRET-PLUGIN-OUTPUT\n" }),
		});
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(run?.apiCallCount).toBe(2);
		// Only the pre-lock control counted as output.
		expect(run?.outputWriteCount).toBe(1);
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls).toHaveLength(2);
		expect(calls[1]).toMatchObject({
			sequence: 2,
			kind: "api_request",
			route: "/api/v1/files/write",
			status: "failed",
			responseStatus: 409,
			errorCode: "read_only",
			errorMessage: "This item is read-only.",
		});
		// Telemetry records that the write was refused, never what it tried to write.
		expect(JSON.stringify(calls)).not.toContain("SECRET-PLUGIN-OUTPUT");
		expect(await t.run((ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
		const refusedNode = await t.run((ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", membership.organizationId)
						.eq("workspaceId", membership.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/media/locked-note.md")
						.eq("archiveOperationId", null),
				)
				.first(),
		);
		expect(refusedNode).toBeNull();
	});

	test("a locked triggering file still lets the plugin write a sibling output", async () => {
		const t = test_convex();
		const fixture = await start_running_plugin_run(t, { tokenSeed: "b", filename: "locked-source.png" });

		// Only the source file is read-only. The destination folder stays writable.
		const locked = await fixture.asOwner.mutation(api.files_nodes.read_only_set, {
			readOnly: true,
			membershipId: fixture.membership.membershipId,
			nodeId: fixture.upload.nodeId,
		});
		expect(locked._nay).toBeUndefined();

		const response = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${fixture.apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ path: "/locked-source-summary.md", content: "# Summary\n" }),
		});
		expect(response.status).toBe(200);

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", fixture.runId));
		expect(run?.outputWriteCount).toBe(1);
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", fixture.runId))
				.collect(),
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ status: "succeeded", responseStatus: 200 });
		const written = await t.run((ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", fixture.membership.organizationId)
						.eq("workspaceId", fixture.membership.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/locked-source-summary.md")
						.eq("archiveOperationId", null),
				)
				.first(),
		);
		expect(written).not.toBeNull();
	});

	test("rejects plugin markdown outputs outside a simple markdown filename", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "unsafe.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:unsafe-output-test",
				status: "queued",
				acceptedCapabilities: installation.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		const apiToken = `plr_${"d".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});

		const relativeTraversal = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				path: "../escaped/unsafe.md",
				content: "# New",
				overwrite: "replace",
			}),
		});
		expect(relativeTraversal.status).toBe(400);
		expect(await relativeTraversal.json()).toEqual({ message: "Path must be absolute.", errorCode: "invalid_input" });

		// An absolute path outside the source file's parent violates the sibling constraint.
		const escapedSibling = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				path: "/escaped/unsafe.md",
				content: "# New",
				overwrite: "replace",
			}),
		});
		expect(escapedSibling.status).toBe(403);
		expect(await escapedSibling.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		// Both rejected attempts burned quota slots.
		expect(run?.apiCallCount).toBe(2);
		expect(run?.outputWriteCount).toBe(0);
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls).toHaveLength(2);
		expect(calls[0]).toMatchObject({
			sequence: 1,
			kind: "api_request",
			route: "/api/v1/files/write",
			status: "failed",
			responseStatus: 400,
			errorCode: "invalid_input",
			errorMessage: "Path must be absolute.",
		});
		expect(calls[1]).toMatchObject({
			sequence: 2,
			kind: "api_request",
			route: "/api/v1/files/write",
			status: "failed",
			responseStatus: 403,
			errorCode: "permission_denied",
			errorMessage: "Permission denied",
		});
	});

	test("requires already-normalized plugin markdown output names", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "plugin-live-image-20260702t011841z.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:normalized-output-test",
				status: "queued",
				acceptedCapabilities: installation.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		const apiToken = `plr_${"e".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});

		// The public write API never rewrites names: a non-normalized basename is rejected instead
		// of silently slugified, so the path a plugin requests is exactly the path that exists.
		const rejected = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				path: "/Plugin Live Image 20260702T011841Z.png.description.md",
				content: "# Description",
				overwrite: "replace",
			}),
		});
		expect(rejected.status).toBe(400);
		expect(await rejected.json()).toEqual({
			message:
				'File name "Plugin Live Image 20260702T011841Z.png.description.md" is not allowed. Use only lowercase letters, digits, and single "-", "_", or "." between them, with none of those at the start or end. Try "plugin-live-image-20260702t011841z.png.description.md".',
			errorCode: "invalid_input",
		});

		const response = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				path: "/plugin-live-image-20260702t011841z.png.description.md",
				content: "# Description",
				overwrite: "replace",
			}),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			path: "/plugin-live-image-20260702t011841z.png.description.md",
			contentType: "text/markdown;charset=utf-8",
		});
		const output = await t.run((ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_parent_name_archiveOperation", (q) =>
					q
						.eq("organizationId", membership.organizationId)
						.eq("workspaceId", membership.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("parentId", "root")
						.eq("name", "plugin-live-image-20260702t011841z.png.description.md")
						.eq("archiveOperationId", null),
				)
				.unique(),
		);
		expect(output?.name).toBe("plugin-live-image-20260702t011841z.png.description.md");
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls).toHaveLength(2);
		expect(calls[0]).toMatchObject({
			sequence: 1,
			kind: "api_request",
			route: "/api/v1/files/write",
			status: "failed",
			responseStatus: 400,
			errorCode: "invalid_input",
		});
		expect(calls[1]).toMatchObject({
			sequence: 2,
			kind: "api_request",
			route: "/api/v1/files/write",
			status: "succeeded",
			responseStatus: 200,
			requestBytes: 13,
			errorMessage: null,
		});
	});

	test("allows one plugin run to write multiple markdown outputs", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "video.mp4",
			contentType: "video/mp4",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:multiple-output-test",
				status: "queued",
				acceptedCapabilities: installation.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		const apiToken = `plr_${"f".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});

		for (const output of [
			{ path: "/video.transcript.md", content: "# Transcript\n\nHello from the transcript." },
			{ path: "/video.summary.md", content: "# Summary\n\nThe video is summarized here." },
		]) {
			const response = await t.fetch("/api/v1/files/write", {
				method: "POST",
				headers: {
					Authorization: `Bearer ${apiToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					path: output.path,
					content: output.content,
					overwrite: "replace",
				}),
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				path: output.path,
				contentType: "text/markdown;charset=utf-8",
			});
		}

		const transcript = await t.query(internal.files_nodes.read_file_content_from_chunks, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			userId: membership.userId,
			subject: { kind: "user", userId: membership.userId, plugin: null },
			path: "/video.transcript.md",
			mode: { kind: "full", maxBytes: 100_000 },
		});
		expect(transcript?.content).toBe("# Transcript\n\nHello from the transcript.");
		const summary = await t.query(internal.files_nodes.read_file_content_from_chunks, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			userId: membership.userId,
			subject: { kind: "user", userId: membership.userId, plugin: null },
			path: "/video.summary.md",
			mode: { kind: "full", maxBytes: 100_000 },
		});
		expect(summary?.content).toBe("# Summary\n\nThe video is summarized here.");

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(run?.apiCallCount).toBe(2);
		expect(run?.outputWriteCount).toBe(2);
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls.map((call) => [call.sequence, call.kind, call.status])).toEqual([
			[1, "api_request", "succeeded"],
			[2, "api_request", "succeeded"],
		]);
		expect(calls.map((call) => call.route)).toEqual(["/api/v1/files/write", "/api/v1/files/write"]);
		expect(calls.map((call) => call.requestBytes)).toEqual([40, 40]);
		expect(calls.every((call) => call.finishedAt !== undefined && call.elapsedMs !== undefined)).toBe(true);
		expect(JSON.stringify(calls)).not.toContain("Hello from the transcript");
		expect(JSON.stringify(calls)).not.toContain("The video is summarized here");

		// The run may embed the file it was started for, even though this install reaches no folder.
		// Any other file needs the plugin's own read access.
		for (const [src, status] of [
			[`bonobo-file://${upload._yay.nodeId}`, 200],
			["bonobo-file://missing", 403],
		] as const) {
			const embedded = await t.fetch("/api/v1/files/write", {
				method: "POST",
				headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
				body: JSON.stringify({ path: "/video.poster.md", content: `![poster](${src})`, overwrite: "replace" }),
			});
			expect(embedded.status, src).toBe(status);
		}
		// Every stage was published; none remain to reap.
		expect(await t.run((ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
	});

	test("charges the anonymous workspace payer one cent for each plugin output write", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "billed.mp4",
			contentType: "video/mp4",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:billing-charge-test",
				status: "queued",
				acceptedCapabilities: installation.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		const apiToken = `plr_${"b".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});

		const read_meter = async () =>
			await t.run(async (ctx) => {
				const snapshot = await ctx.db
					.query("billing_usage_snapshots")
					.withIndex("by_user", (q) => q.eq("userId", membership.userId))
					.first();
				if (!snapshot?.meter) {
					throw new Error("Expected a seeded usage snapshot");
				}
				return snapshot.meter;
			});
		const before = await read_meter();

		const response = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				path: "/billed.transcript.md",
				content: "# Transcript\n",
				overwrite: "replace",
			}),
		});
		expect(response.status).toBe(200);

		// The payer is anonymous, so the charge lands on the snapshot meter in the same commit.
		const after = await read_meter();
		expect(after.balance).toBe(before.balance - 1);
		expect(after.consumedUnits).toBe(before.consumedUnits + 1);
	});

	test("refuses a plugin output write with 402 and settles the call as insufficient_funds", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "broke.mp4",
			contentType: "video/mp4",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:billing-refusal-test",
				status: "queued",
				acceptedCapabilities: installation.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		const apiToken = `plr_${"e".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});

		// Move the payer to Free and empty the meter, which is the only state the credit gate refuses.
		await t.run(async (ctx) => {
			await test_mocks_fill_db_with.plan(ctx, { userId: membership.userId, plan: "Free" });
			const snapshot = await ctx.db
				.query("billing_usage_snapshots")
				.withIndex("by_user", (q) => q.eq("userId", membership.userId))
				.first();
			if (!snapshot?.meter) {
				throw new Error("Expected a seeded usage snapshot");
			}
			await ctx.db.patch("billing_usage_snapshots", snapshot._id, {
				meter: { ...snapshot.meter, balance: 0 },
			});
		});

		const response = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				path: "/broke.transcript.md",
				content: "# Transcript\n",
				overwrite: "replace",
			}),
		});
		expect(response.status).toBe(402);
		expect(await response.json()).toEqual({ message: "Insufficient funds", errorCode: "insufficient_funds" });

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		// The refused call still burned a quota slot but wrote nothing.
		expect(run?.apiCallCount).toBe(1);
		expect(run?.outputWriteCount).toBe(0);
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			sequence: 1,
			kind: "api_request",
			route: "/api/v1/files/write",
			status: "failed",
			responseStatus: 402,
			errorCode: "insufficient_funds",
			errorMessage: "Insufficient funds",
		});
		expect(await t.run((ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
	});

	test("marks a run failed when the runner reports a non-2xx plugin status", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "failed.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await t.run((ctx) => ctx.db.patch("files_r2_assets", upload._yay.assetId, { r2Key: "uploads/failed.png" }));
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:failed-status-test",
				status: "queued",
				acceptedCapabilities: installation.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 1,
				outputWriteCount: 1,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		vi.mocked(fetch).mockImplementation(async () =>
			runner_success_response({ kind: "event", runId, pluginStatus: 500, elapsedMs: 12, output: "Plugin failed" }),
		);

		await t.action(internal.plugins_runtime.execute_upload_completed_event_run, { runId });

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, run!._id))).toMatchObject({
			status: "failed",
			errorMessage: "Plugin returned status 500",
		});
		expect(run).toMatchObject({
			runnerHttpStatus: 200,
			pluginStatus: 500,
			runnerElapsedMs: 12,
			runnerOutputBytes: 13,
			runnerOutputTruncated: false,
		});
	});

	test("marks a run failed when the plugin runner responds with an error status", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:runner-error-status-test",
			status: "queued",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		vi.mocked(fetch).mockImplementation(
			async () =>
				new Response(JSON.stringify({ _nay: { name: "internal_error", message: "Runner exploded" } }), {
					status: 500,
					headers: { "Content-Type": "application/json" },
				}),
		);

		await t.action(internal.plugins_runtime.execute_upload_completed_event_run, { runId });

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, run!._id))).toMatchObject({
			status: "failed",
			errorMessage: "Plugin runner returned an invalid response",
		});
		expect(run).toMatchObject({ runnerHttpStatus: 500 });
	});

	test("marks a run timed_out when the runner request times out", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:runner-timeout-test",
			status: "queued",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		vi.mocked(fetch).mockImplementation(async () => {
			const error = new Error("This operation was aborted");
			error.name = "AbortError";
			throw error;
		});

		await t.action(internal.plugins_runtime.execute_upload_completed_event_run, { runId });

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, run!._id))).toMatchObject({
			status: "timed_out",
			errorMessage: "Plugin runner request timed out",
		});
	});

	test("refuses to publish a staged write once the run is terminal", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:publish-terminal-run-test",
			status: "running",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		await t.run(async (ctx) =>
			ctx.db.patch("plugins_event_runs", runId, {
				apiTokenHash: await crypto_sha256_hex(`plr_${"2".repeat(64)}`),
				apiTokenExpiresAt: Date.now() + 30 * 60 * 1000,
			}),
		);
		const consumed = await t.mutation(internal.plugins_runtime.consume_run_api_call, {
			runId,
			kind: "api_request",
			route: "/api/v1/files/write",
		});
		if (consumed._nay) {
			throw new Error(consumed._nay.message);
		}
		const prepared = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: fixture.membership.organizationId,
			workspaceId: fixture.membership.workspaceId,
			userId: fixture.membership.userId,
			principalRef: { kind: "plugin_run", runId, callId: consumed._yay.callId },
			path: "/expired.png.md",
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 5,
			yjsSnapshotSize: 5,
		});
		if (prepared._nay) {
			throw new Error(prepared._nay.message);
		}

		// The run dies between staging and publishing: the output must never become visible.
		await t.run(async (ctx) =>
			ctx.db.patch("activities", (await activities.activities_db_require_by_source_id(ctx, runId))._id, {
				status: "failed",
				updatedAt: Date.now(),
			}),
		);
		const published = await t.mutation(internal.public_api.publish_file_write, {
			stageId: prepared._yay.stageId,
			content: "# New",
			targetAnchor: prepared._yay.targetAnchor,
		});
		expect(published).toMatchObject({ _nay: { message: "Unauthenticated" } });

		// Atomicity: the staged path never became a visible node — no placeholder is left behind.
		const stagedNode = await t.run((ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", fixture.membership.organizationId)
						.eq("workspaceId", fixture.membership.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", "/expired.png.md")
						.eq("archiveOperationId", null),
				)
				.unique(),
		);
		expect(stagedNode).toBeNull();

		await t.mutation(internal.public_api.cleanup_file_write_stage, { stageId: prepared._yay.stageId });
		expect(await t.run((ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
		// Cleanup settled the consumed call as failed.
		const call = await t.run((ctx) => ctx.db.get("plugins_event_run_calls", consumed._yay.callId));
		expect(call).toMatchObject({ status: "failed", errorCode: "unpublished_write" });
	});

	test("a create-only write answers file_exists when another write takes the name after staging", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:publish-file-exists-race-test",
			status: "running",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		await t.run(async (ctx) =>
			ctx.db.patch("plugins_event_runs", runId, {
				apiTokenHash: await crypto_sha256_hex(`plr_${"3".repeat(64)}`),
				apiTokenExpiresAt: Date.now() + 30 * 60 * 1000,
			}),
		);
		const stage_write = async (overwrite: "replace" | "fail") => {
			const consumed = await t.mutation(internal.plugins_runtime.consume_run_api_call, {
				runId,
				kind: "api_request",
				route: "/api/v1/files/write",
			});
			if (consumed._nay) throw new Error(consumed._nay.message);
			const prepared = await t.mutation(internal.public_api.prepare_file_write, {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				userId: fixture.membership.userId,
				principalRef: { kind: "plugin_run", runId, callId: consumed._yay.callId },
				path: "/expired.png.md",
				overwrite,
				contentType: "text/markdown",
				yjsRootKind: "rich_text",
				contentSize: 5,
				yjsSnapshotSize: 5,
			});
			if (prepared._nay) throw new Error(prepared._nay.message);
			return prepared._yay;
		};

		// The create-only write stages while the name is free. Another write then creates the file.
		const createOnly = await stage_write("fail");
		const other = await stage_write("replace");
		const created = await t.mutation(internal.public_api.publish_file_write, {
			stageId: other.stageId,
			content: "# Old",
			targetAnchor: other.targetAnchor,
			addedFileRefs: [],
		});
		expect(created._nay).toBeUndefined();

		const published = await t.mutation(internal.public_api.publish_file_write, {
			stageId: createOnly.stageId,
			content: "# New",
			targetAnchor: createOnly.targetAnchor,
			addedFileRefs: [],
		});
		expect(published).toMatchObject({ _nay: { name: "file_exists", message: "A file already exists at this path" } });
	});

	test("a write's plugin call stays open until the route settles it with the caller's answer", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		// Keep R2 objects in memory. Someone types while some uploads run, and the last upload fails.
		const objects = new Map<string, BodyInit>();
		let typeDuringUpload: { nodeId: Id<"files_nodes">; count: number } | null = null;
		let failUploads = false;
		vi.spyOn(R2.prototype, "generateUploadUrl").mockImplementation(async (key = "test-upload-key") => ({
			key,
			url: `https://r2.test/object?key=${encodeURIComponent(key)}`,
		}));
		vi.spyOn(R2.prototype, "getUrl").mockImplementation(
			async (key) => `https://r2.test/object?key=${encodeURIComponent(key)}`,
		);
		vi.mocked(fetch).mockImplementation(async (input, init) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
			if (url.origin !== "https://r2.test") return new Response(null, { status: 200 });
			const key = url.searchParams.get("key")!;
			if (init?.method === "PUT") {
				if (failUploads) return new Response(null, { status: 500 });
				objects.set(key, init.body ?? "");
				if (typeDuringUpload && typeDuringUpload.count > 0) {
					typeDuringUpload.count--;
					await test_push_empty_yjs_update(t, { ...fixture.membership, nodeId: typeDuringUpload.nodeId });
				}
				return new Response(null);
			}
			const body = objects.get(key);
			return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
		});
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:settle-with-answer-test",
			status: "queued",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		const apiToken = `plr_${"3".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});
		const write = (content: string) =>
			t.fetch("/api/v1/files/write", {
				method: "POST",
				headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
				body: JSON.stringify({ path: "/expired.png.description.md", content }),
			});
		const created = await write("# One");
		expect(created.status).toBe(200);
		const { nodeId } = (await created.json()) as { nodeId: Id<"files_nodes"> };

		typeDuringUpload = { nodeId, count: 1 };
		const filled = await write("# Two");
		expect(filled.status).toBe(200);
		expect(typeDuringUpload.count).toBe(0);

		// Someone types during every attempt. The call records the answer the caller got.
		typeDuringUpload = { nodeId, count: Number.POSITIVE_INFINITY };
		const busy = await write("# Three");
		expect(busy.status).toBe(409);

		// The upload fails. The call records the same storage failure the caller got.
		typeDuringUpload = null;
		failUploads = true;
		const failed = await write("# Four");
		expect(failed.status).toBe(500);

		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls.map((call) => call.status)).toEqual(["succeeded", "succeeded", "failed", "failed"]);
		expect(calls[2]).toMatchObject({ responseStatus: 409, errorCode: "file_busy" });
		expect(calls[3]).toMatchObject({ responseStatus: 500, errorCode: "storage_failure" });
	});

	test("a destination locked between staging and publish settles the plugin call as read_only", async () => {
		const t = test_convex();
		// Keep deletion jobs in the database so this test can check them.
		vi.spyOn(r2_confirmed_object_delete, "delete_object").mockRejectedValue(
			new Error("confirmed delete disabled in this test"),
		);
		const fixture = await start_running_plugin_run(t, { tokenSeed: "7" });

		// A stored Markdown occupant at the trigger's sibling path; the staged write replaces it.
		const occupant = await fixture.asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: fixture.membership.membershipId,
			parentId: "root",
			filename: "occupied.md",
			contentType: "text/markdown;charset=utf-8",
			size: 3,
		});
		if (occupant._nay) {
			throw new Error(occupant._nay.message);
		}
		const consumed = await t.mutation(internal.plugins_runtime.consume_run_api_call, {
			runId: fixture.runId,
			kind: "api_request",
			route: "/api/v1/files/write",
		});
		if (consumed._nay) {
			throw new Error(consumed._nay.message);
		}
		const prepared = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: fixture.membership.organizationId,
			workspaceId: fixture.membership.workspaceId,
			userId: fixture.membership.userId,
			principalRef: { kind: "plugin_run", runId: fixture.runId, callId: consumed._yay.callId },
			path: "/occupied.md",
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 6,
			yjsSnapshotSize: 6,
		});
		if (prepared._nay) {
			throw new Error(prepared._nay.message);
		}

		// The race: the lock lands after staging, before publication.
		const locked = await fixture.asOwner.mutation(api.files_nodes.read_only_set, {
			readOnly: true,
			membershipId: fixture.membership.membershipId,
			nodeId: occupant._yay.nodeId,
		});
		expect(locked._nay).toBeUndefined();

		const published = await t.mutation(internal.public_api.publish_file_write, {
			stageId: prepared._yay.stageId,
			content: "# New\n",
			targetAnchor: prepared._yay.targetAnchor,
		});
		expect(published._nay).toMatchObject({ name: "read_only", message: "This item is read-only." });

		// The Read-only check marks the plugin call as a 409 read_only, like the route answer. Later
		// cleanup must not replace this with an unpublished-write 500 error.
		const call = await t.run((ctx) => ctx.db.get("plugins_event_run_calls", consumed._yay.callId));
		expect(call).toMatchObject({
			status: "failed",
			errorCode: "read_only",
			responseStatus: 409,
			errorMessage: "This item is read-only.",
		});
		expect(call?.finishedAt).toBeDefined();
		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", fixture.runId));
		expect(run?.outputWriteCount).toBe(0);

		// The temporary docs are gone, and deletion jobs now own their R2 keys.
		expect(await t.run((ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
		const stagedKeys = [prepared._yay.yjsSnapshotAssetId, prepared._yay.contentSnapshotAssetId].map((assetId) =>
			r2_create_asset_key({
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				assetId,
			}),
		);
		const jobs = await t.run((ctx) => ctx.db.query("files_r2_object_deletion_jobs").collect());
		expect(jobs.map((job) => job.r2Key).sort()).toEqual([...stagedKeys].sort());
		for (const job of jobs) {
			expect(job.reason).toBe("read_only_stage");
		}
		const target = await t.run((ctx) => ctx.db.get("files_nodes", occupant._yay.nodeId));
		expect(target?.archiveOperationId).toBeNull();
	});

	test("refuses to stage a write once the run's actor lost write access", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);

		// A run writes as the person whose upload started it. That person is a plain member here, not
		// the organization owner: an owner is allowed everything and would hide the check.
		const actorUserId = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: "clerk_plugin_actor_lost_access" });
			const now = Date.now();
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: now,
				displayName: "",
				sortDisplayName: "",
			});
			await ctx.db.insert("access_control_role_assignments", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				userId,
				role: "member",
				createdAt: now,
				updatedAt: now,
			});
			return userId;
		});
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:actor-lost-access-test",
			status: "running",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		const actorMembership = await t.run((ctx) =>
			ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_workspace_user_active", (q) =>
					q.eq("workspaceId", fixture.membership.workspaceId).eq("userId", actorUserId).eq("active", true),
				)
				.unique(),
		);
		if (!actorMembership) throw new Error("Expected actor membership");
		const actorConsent = await grant_plugin_file_access({
			t,
			userId: actorUserId,
			membershipId: actorMembership._id,
			installationId: fixture.installationId,
			rootNodeId: null,
			level: "write",
		});
		await t.run(async (ctx) =>
			ctx.db.patch("plugins_event_runs", runId, {
				actorUserId,
				filePairId: actorConsent.pairId,
				apiTokenHash: await crypto_sha256_hex(`plr_${"7".repeat(64)}`),
				apiTokenExpiresAt: Date.now() + 30 * 60 * 1000,
			}),
		);
		const stage_a_write = async () => {
			const consumed = await t.mutation(internal.plugins_runtime.consume_run_api_call, {
				runId,
				kind: "api_request",
				route: "/api/v1/files/write",
			});
			if (consumed._nay) {
				throw new Error(consumed._nay.message);
			}
			return await t.mutation(internal.public_api.prepare_file_write, {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				userId: actorUserId,
				principalRef: { kind: "plugin_run", runId, callId: consumed._yay.callId },
				path: "/expired.png.md",
				overwrite: "replace",
				contentType: "text/markdown",
				yjsRootKind: "rich_text",
				contentSize: 5,
				yjsSnapshotSize: 5,
			});
		};

		const allowed = await stage_a_write();
		expect(allowed._nay).toBeUndefined();
		if (allowed._yay) {
			await t.mutation(internal.public_api.cleanup_file_write_stage, { stageId: allowed._yay.stageId });
		}

		// The run outlives the actor's role: they are demoted to viewer while it is still going.
		expect(
			await t.withIdentity(user_identity(fixture.membership.userId)).mutation(api.access_control.set_user_role, {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				userId: actorUserId,
				role: "viewer",
			}),
		).toEqual({ _yay: null });
		await drain_scheduled_work(t);
		expect((await t.run((ctx) => ctx.db.get("plugins_file_consents", actorConsent._id)))?.appliedLevel).toBe("read");

		const refused = await stage_a_write();
		expect(refused).toMatchObject({ _nay: { message: "Permission denied" } });
		expect(await t.run((ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
	});

	test("reaps only expired staged writes and their orphaned asset docs", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:reap-expired-stage-test",
			status: "running",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		await t.run(async (ctx) =>
			ctx.db.patch("plugins_event_runs", runId, {
				apiTokenHash: await crypto_sha256_hex(`plr_${"5".repeat(64)}`),
				apiTokenExpiresAt: Date.now() + 30 * 60 * 1000,
			}),
		);
		const consumed = await t.mutation(internal.plugins_runtime.consume_run_api_call, {
			runId,
			kind: "api_request",
			route: "/api/v1/files/write",
		});
		if (consumed._nay) {
			throw new Error(consumed._nay.message);
		}
		const prepared = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: fixture.membership.organizationId,
			workspaceId: fixture.membership.workspaceId,
			userId: fixture.membership.userId,
			principalRef: { kind: "plugin_run", runId, callId: consumed._yay.callId },
			path: "/expired.png.md",
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 5,
			yjsSnapshotSize: 5,
		});
		if (prepared._nay) {
			throw new Error(prepared._nay.message);
		}

		// A not-yet-expired stage is left alone: the cron only reaps past-TTL stages.
		const notYet = await t.mutation(internal.public_api.cleanup_expired_file_write_stages, {
			_test_now: Date.now(),
			_test_disableReschedule: true,
		});
		expect(notYet).toMatchObject({ deletedCount: 0, done: true });
		expect(await t.run((ctx) => ctx.db.query("public_api_file_write_stages").collect())).toHaveLength(1);

		// A crashed action leaves the stage past its TTL; the cron reaps the stage and its asset docs.
		await t.run((ctx) =>
			ctx.db.patch("public_api_file_write_stages", prepared._yay.stageId, { expiresAt: Date.now() - 1000 }),
		);
		const reaped = await t.mutation(internal.public_api.cleanup_expired_file_write_stages, {
			_test_now: Date.now(),
			_test_disableReschedule: true,
		});
		expect(reaped).toMatchObject({ deletedCount: 1, done: true });
		expect(await t.run((ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
		const assets = await t.run((ctx) =>
			Promise.all([
				ctx.db.get("files_r2_assets", prepared._yay.yjsSnapshotAssetId),
				ctx.db.get("files_r2_assets", prepared._yay.contentSnapshotAssetId),
			]),
		);
		expect(assets).toEqual([null, null]);
		const call = await t.run((ctx) => ctx.db.get("plugins_event_run_calls", consumed._yay.callId));
		expect(call).toMatchObject({ status: "failed", errorCode: "unpublished_write" });
	});

	test("returns 404 when a plugin requests a download URL for a node other than its source", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:download-foreign-node-test",
			status: "running",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		const apiToken = `plr_${"6".repeat(64)}`;
		await t.run(async (ctx) =>
			ctx.db.patch("plugins_event_runs", runId, {
				apiTokenHash: await crypto_sha256_hex(apiToken),
				apiTokenExpiresAt: Date.now() + 30 * 60 * 1000,
			}),
		);

		// A sibling upload in the same workspace the plugin was never triggered for.
		const asOwner = t.withIdentity(user_identity(fixture.membership.userId));
		const foreign = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: fixture.membership.membershipId,
			parentId: "root",
			filename: "other.png",
			contentType: "image/png",
			size: 1024,
		});
		if (foreign._nay) {
			throw new Error(foreign._nay.message);
		}

		const auth_headers = { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" };
		const foreignDownload = await t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: auth_headers,
			body: JSON.stringify({ fileNodeIds: [foreign._yay.nodeId] }),
		});
		expect(foreignDownload.status).toBe(404);

		const multipleDownloads = await t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: auth_headers,
			body: JSON.stringify({ fileNodeIds: [fixture.upload.nodeId, foreign._yay.nodeId] }),
		});
		expect(multipleDownloads.status).toBe(404);

		const unknownDownload = await t.fetch("/api/v1/files/download-urls", {
			method: "POST",
			headers: auth_headers,
			body: JSON.stringify({ fileNodeIds: ["not-a-real-node"] }),
		});
		expect(unknownDownload.status).toBe(404);
		// The exact-source 200 path (which signs a real R2 URL) is covered hermetically in r2.test.ts.
	});

	test("refuses plugin API calls once the run token expires", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:expired-api-token-test",
			status: "running",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		const apiToken = `plr_${"1".repeat(64)}`;
		await t.run(async (ctx) =>
			ctx.db.patch("plugins_event_runs", runId, {
				apiTokenHash: await crypto_sha256_hex(apiToken),
				apiTokenExpiresAt: Date.now() - 1000,
			}),
		);

		const consumed = await t.mutation(internal.plugins_runtime.consume_run_api_call, {
			runId,
			kind: "api_request",
			route: "/api/v1/files/write",
		});
		expect(consumed).toMatchObject({ _nay: { message: "Unauthenticated" } });

		// The expired bearer is equally dead at the HTTP surface.
		const response = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ path: "/expired.png.md", content: "# New" }),
		});
		expect(response.status).toBe(401);
	});

	test("accepts an empty event response without a file write", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "no-output.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:no-output-test",
				status: "queued",
				acceptedCapabilities: installation.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		vi.mocked(fetch).mockImplementation(async () =>
			runner_success_response({ kind: "event", runId, pluginStatus: 204, elapsedMs: 12, output: "" }),
		);

		await t.action(internal.plugins_runtime.execute_upload_completed_event_run, { runId });

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, run!._id))).toMatchObject({
			status: "succeeded",
			errorMessage: null,
		});
		expect(run).toMatchObject({ runnerHttpStatus: 200, pluginStatus: 204, outputWriteCount: 0 });
	});

	test.each([204, 500, "broken stream"] as const)(
		"keeps event store writes after a %s response without requiring files",
		async (outcome) => {
			const t = test_convex();
			const fixture = await install_plugin_with_upload_asset(t, ["plugin.data.read", "plugin.data.write"]);
			const runId = await insert_event_run({
				t,
				fixture,
				eventId: "plugin:data-only",
				status: "queued",
				expiresAt: Date.now() + 30 * 60_000,
			});
			vi.mocked(fetch).mockImplementation(async (_input, init) => {
				const wire = JSON.parse(String(init?.body)) as {
					responseMode: string;
					timeoutMs: number;
					host: { token: string };
				};
				expect(wire.responseMode).toBe("event");
				expect(wire.timeoutMs).toBe(180_000);
				const written = await t.fetch("/api/v1/plugin-data/write", {
					method: "POST",
					headers: { Authorization: `Bearer ${wire.host.token}`, "Content-Type": "application/json" },
					body: JSON.stringify({ collection: "results", key: "saved", value: { done: true } }),
				});
				expect(written.status).toBe(200);
				const response = runner_success_response({
					kind: "event",
					runId,
					pluginStatus: outcome === "broken stream" ? 200 : outcome,
					elapsedMs: 1,
					output: "",
				});
				if (outcome !== "broken stream") return response;
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.error(new Error("Stream broke after write"));
						},
					}),
					{ headers: response.headers },
				);
			});

			await t.action(internal.plugins_runtime.execute_upload_completed_event_run, { runId });
			const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
			expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, run!._id))).toMatchObject({
				status: outcome === 204 ? "succeeded" : "failed",
			});
			expect(run).toMatchObject({ apiCallCount: 1, outputWriteCount: 0 });
			expect(run?.apiTokenHash).toBeUndefined();
			expect(await t.run((ctx) => ctx.db.query("plugins_data").collect())).toMatchObject([
				{ collection: "results", key: "saved", value: { done: true }, revision: 1 },
			]);
			expect(await t.run((ctx) => ctx.db.query("plugins_event_run_calls").collect())).toMatchObject([
				{ route: "/api/v1/plugin-data/write", status: "succeeded" },
			]);
		},
	);

	test("fails a run with an unpublished write stage and schedules cleanup once", async () => {
		const t = test_convex();
		const fixture = await start_running_plugin_run(t);
		const claimed = await t.mutation(internal.plugins_runtime.consume_run_api_call, {
			runId: fixture.runId,
			kind: "api_request",
			route: "/api/v1/files/write",
		});
		if (claimed._nay) throw new Error(claimed._nay.message);
		const prepared = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: fixture.membership.organizationId,
			workspaceId: fixture.membership.workspaceId,
			userId: fixture.membership.userId,
			principalRef: { kind: "plugin_run", runId: fixture.runId, callId: claimed._yay.callId },
			path: "/photo.png.md",
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 5,
			yjsSnapshotSize: 5,
		});
		if (prepared._nay) throw new Error(prepared._nay.message);
		await t.mutation(internal.plugins_runtime.finish_run_call, {
			callId: claimed._yay.callId,
			status: "failed",
			errorCode: "conflict",
			errorMessage: "Handled conflict",
			responseStatus: 409,
		});

		const result = await t.mutation(internal.plugins_runtime.finish_event_run, {
			runId: fixture.runId,
			outcome: {
				kind: "runner_response",
				runnerOk: true,
				runnerHttpStatus: 200,
				bodyStatus: "succeeded",
				runnerErrorMessage: null,
				pluginStatus: 200,
			},
		});
		expect(result).toEqual({
			_yay: { status: "failed", errorMessage: "Plugin left an output write unpublished", canRelayResponse: false },
		});

		const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
		const cleanup = scheduled.filter((job) => job.name === "public_api:cleanup_file_write_stage");
		expect(cleanup).toHaveLength(1);
		const before = await t.run((ctx) => ctx.db.get("plugins_event_runs", fixture.runId));
		expect(before?.apiTokenHash).toBeUndefined();

		await t.mutation(internal.plugins_runtime.finish_event_run, {
			runId: fixture.runId,
			outcome: { kind: "failed", errorMessage: "Late failure" },
		});
		expect(await t.run((ctx) => ctx.db.get("plugins_event_runs", fixture.runId))).toEqual(before);
		expect(await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).toEqual(scheduled);

		await t.mutation(internal.public_api.cleanup_file_write_stage, { stageId: prepared._yay.stageId });
		expect(await t.run((ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);

		expect(await t.run((ctx) => ctx.db.get("plugins_event_run_calls", claimed._yay.callId))).toMatchObject({
			status: "failed",
			errorCode: "conflict",
			errorMessage: "Handled conflict",
		});
	});

	test("marks a run failed when API calls are left unfinished", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:unfinished-api-call-test",
			status: "queued",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		const callId = await t.run(async (ctx) => {
			const now = Date.now();
			return await ctx.db.insert("plugins_event_run_calls", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				runId,
				installationId: fixture.installationId,
				pluginVersionId: fixture.installation.pluginVersionId,
				sequence: 1,
				kind: "outbound_fetch",
				route: "outbound",
				status: "started",
				errorMessage: null,
				startedAt: now,
				updatedAt: now,
			});
		});
		vi.mocked(fetch).mockImplementation(async () =>
			runner_success_response({ kind: "event", runId, pluginStatus: 200, elapsedMs: 12, output: "" }),
		);

		await t.action(internal.plugins_runtime.execute_upload_completed_event_run, { runId });

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, run!._id))).toMatchObject({
			status: "failed",
			errorMessage: "Plugin left API calls unfinished",
		});
		expect(run).toMatchObject({ runnerHttpStatus: 200 });
		// Terminalization settles the dangling call with a curated literal.
		const call = await t.run((ctx) => ctx.db.get("plugins_event_run_calls", callId));
		expect(call).toMatchObject({
			status: "failed",
			errorCode: "run_ended",
			errorMessage: "Run ended before the call finished",
		});
	});

	test("persists bounded runner error messages and refuses oversized messages", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "secret-error.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:secret-error-test",
				status: "queued",
				acceptedCapabilities: installation.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		vi.mocked(fetch).mockImplementation(async () => {
			const body = JSON.stringify({
				_nay: {
					code: "execution_failed",
					name: "Error",
					message: "Plugin failed: [redacted]",
					data: { pluginRunId: runId, elapsedMs: 12 },
				},
			});
			return new Response(body, {
				status: 200,
				headers: runner_response_headers({
					kind: "error",
					runId,
					elapsedMs: 12,
					bodyBytes: new TextEncoder().encode(body).byteLength,
				}),
			});
		});

		await t.action(internal.plugins_runtime.execute_upload_completed_event_run, { runId });

		// The outer runner masks and bounds errors before the host accepts them.
		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, run!._id))).toMatchObject({
			status: "failed",
			errorMessage: "Plugin failed: [redacted]",
		});
		expect(run).toMatchObject({ runnerHttpStatus: 200 });

		// A runner message outside that contract is a protocol failure.
		const longRunId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:long-error-test",
				status: "queued",
				acceptedCapabilities: installation.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		vi.mocked(fetch).mockImplementation(async () => {
			const body = JSON.stringify({
				_nay: {
					code: "execution_failed",
					name: "Error",
					message: "x".repeat(600),
					data: { pluginRunId: longRunId, elapsedMs: 12 },
				},
			});
			return new Response(body, {
				status: 200,
				headers: runner_response_headers({
					kind: "error",
					runId: longRunId,
					elapsedMs: 12,
					bodyBytes: new TextEncoder().encode(body).byteLength,
				}),
			});
		});

		await t.action(internal.plugins_runtime.execute_upload_completed_event_run, { runId: longRunId });

		const longRunActivity = await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, longRunId));
		expect(longRunActivity?.errorMessage).toBe("Plugin runner returned an invalid response");
	});

	test("times out expired queued and running runs", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const expiredQueuedRunId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:expiry-expired-queued",
			status: "queued",
			expiresAt: Date.now() - 1000,
		});
		const expiredRunningRunId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:expiry-expired-running",
			status: "running",
			expiresAt: Date.now() - 1000,
		});
		const freshRunId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:expiry-fresh",
			status: "queued",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});

		const result = await t.mutation(internal.activities.recover_expired, {});

		expect(result).toEqual({ processedCount: 2, done: true });
		const [expiredQueued, expiredRunning, fresh] = await t.run((ctx) =>
			Promise.all([
				ctx.db.get("plugins_event_runs", expiredQueuedRunId),
				ctx.db.get("plugins_event_runs", expiredRunningRunId),
				ctx.db.get("plugins_event_runs", freshRunId),
			]),
		);
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, expiredQueued!._id))).toMatchObject({
			status: "timed_out",
			errorMessage: "Run expired",
		});
		expect(
			(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, expiredQueuedRunId))).finishedAt,
		).toBeDefined();
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, expiredRunning!._id))).toMatchObject(
			{ status: "timed_out", errorMessage: "Run expired" },
		);
		expect(
			(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, expiredRunningRunId))).finishedAt,
		).toBeDefined();
		// Terminal runs must not authenticate.
		expect(expiredRunning?.apiTokenHash).toBeUndefined();
		expect(expiredRunning?.apiTokenExpiresAt).toBeUndefined();
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, fresh!._id))).toMatchObject({
			status: "queued",
			errorMessage: null,
		});
	});

	test("shared recovery cancels work and fences late output in one transaction", async () => {
		const t = test_convex();
		const fixture = await start_running_plugin_run(t);
		const consumed = await t.mutation(internal.plugins_runtime.consume_run_api_call, {
			runId: fixture.runId,
			kind: "api_request",
			route: "/api/v1/files/write",
		});
		if (consumed._nay) throw new Error(consumed._nay.message);
		const prepared = await t.mutation(internal.public_api.prepare_file_write, {
			organizationId: fixture.membership.organizationId,
			workspaceId: fixture.membership.workspaceId,
			userId: fixture.membership.userId,
			principalRef: { kind: "plugin_run", runId: fixture.runId, callId: consumed._yay.callId },
			path: "/photo.png.md",
			overwrite: "replace",
			contentType: "text/markdown",
			yjsRootKind: "rich_text",
			contentSize: 5,
			yjsSnapshotSize: 5,
		});
		if (prepared._nay) throw new Error(prepared._nay.message);
		const workId = "work_expired_output" as WorkId;
		await t.run(async (ctx) => {
			await ctx.db.patch("plugins_event_runs", fixture.runId, { workId });
			const activity = await activities.activities_db_require_by_source_id(ctx, fixture.runId);
			await ctx.db.patch("activities", activity._id, { deadlineAt: Date.now() - 1 });
		});
		const before = await t.run((ctx) => ctx.db.get("plugins_event_runs", fixture.runId));
		const cancel = vi.spyOn(Workpool.prototype, "cancel").mockRejectedValueOnce(new Error("Cancel failed"));
		await expect(t.mutation(internal.activities.recover_expired, {})).rejects.toThrow("Cancel failed");
		expect(await t.run((ctx) => ctx.db.get("plugins_event_runs", fixture.runId))).toEqual(before);
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, fixture.runId))).toMatchObject({
			status: "running",
		});
		expect(await t.run((ctx) => ctx.db.get("plugins_event_run_calls", consumed._yay.callId))).toMatchObject({
			status: "started",
		});

		cancel.mockResolvedValue(undefined);
		expect(await t.mutation(internal.activities.recover_expired, {})).toEqual({ processedCount: 1, done: true });
		expect(cancel).toHaveBeenLastCalledWith(expect.anything(), workId);
		const ended = await t.run((ctx) => ctx.db.get("plugins_event_runs", fixture.runId));
		expect(ended?.apiTokenHash).toBeUndefined();
		expect(ended?.apiTokenExpiresAt).toBeUndefined();
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, fixture.runId))).toMatchObject({
			status: "timed_out",
		});
		expect(await t.run((ctx) => ctx.db.get("plugins_event_run_calls", consumed._yay.callId))).toMatchObject({
			status: "failed",
			errorCode: "run_ended",
		});
		const published = await t.mutation(internal.public_api.publish_file_write, {
			stageId: prepared._yay.stageId,
			content: "# New",
			targetAnchor: prepared._yay.targetAnchor,
		});
		expect(published._nay?.message).toBe("Unauthenticated");
		await drain_scheduled_work(t);
		expect(await t.run((ctx) => ctx.db.query("public_api_file_write_stages").collect())).toEqual([]);
	});

	test("does not restart an expired run when its executor fires", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:expired-then-executed",
			status: "queued",
			expiresAt: Date.now() - 1000,
		});
		await t.mutation(internal.activities.recover_expired, {});
		const expiredRun = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, expiredRun!._id))).toMatchObject({
			status: "timed_out",
			errorMessage: "Run expired",
		});
		const expiredActivity = await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, runId));
		expect(expiredActivity.finishedAt).toBeDefined();

		// The timed-out run is terminal: start refuses it, the executor reports the refusal as a
		// "failed" finish, and the terminal gate must drop that duplicate without touching the doc.
		await t.action(internal.plugins_runtime.execute_upload_completed_event_run, { runId });

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(run).toEqual(expiredRun);
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, runId))).toEqual(expiredActivity);
	});

	test("expiry batch reschedule stops when disabled", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		for (const suffix of ["a", "b", "c"]) {
			await insert_event_run({
				t,
				fixture,
				eventId: `plugin:expiry-batch-${suffix}`,
				status: "queued",
				expiresAt: Date.now() - 1000,
			});
		}

		const first = await t.mutation(internal.activities.recover_expired, {
			batchSize: 2,
			_test_disableReschedule: true,
		});
		expect(first).toEqual({ processedCount: 2, done: false });
		const activitiesAfterFirst = await t.run((ctx) => ctx.db.query("activities").collect());
		expect(activitiesAfterFirst.filter((activity) => activity.status === "queued")).toHaveLength(1);

		const second = await t.mutation(internal.activities.recover_expired, { batchSize: 2 });
		expect(second).toEqual({ processedCount: 1, done: true });
	});

	test("expiry sweep continues through the backlog via reschedule", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		for (const suffix of ["a", "b", "c"]) {
			await insert_event_run({
				t,
				fixture,
				eventId: `plugin:expiry-backlog-${suffix}`,
				status: "queued",
				expiresAt: Date.now() - 1000,
			});
		}

		const first = await t.mutation(internal.activities.recover_expired, { batchSize: 2 });
		expect(first).toEqual({ processedCount: 2, done: false });
		await drain_scheduled_work(t);

		const runs = await t.run((ctx) => ctx.db.query("plugins_event_runs").collect());
		expect(runs).toHaveLength(3);
		for (const run of runs) {
			expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, run!._id))).toMatchObject({
				status: "timed_out",
				errorMessage: "Run expired",
			});
		}
	});

	test("cleans up old terminal runs and their calls without changing active runs", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const oldRunId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:cleanup-old",
			status: "failed",
			expiresAt: Date.now() - 31 * 24 * 60 * 60 * 1000,
			finishedAt: Date.now() - 31 * 24 * 60 * 60 * 1000,
		});
		await t.run(async (ctx) => {
			const now = Date.now();
			for (const sequence of [1, 2]) {
				await ctx.db.insert("plugins_event_run_calls", {
					organizationId: fixture.membership.organizationId,
					workspaceId: fixture.membership.workspaceId,
					runId: oldRunId,
					installationId: fixture.installationId,
					pluginVersionId: fixture.installation.pluginVersionId,
					sequence,
					kind: "api_request",
					route: "/api/v1/files/write",
					status: "failed",
					errorMessage: null,
					startedAt: now,
					updatedAt: now,
				});
			}
		});
		const recentRunId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:cleanup-recent",
			status: "succeeded",
			expiresAt: Date.now(),
		});
		const runningRunId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:cleanup-running",
			status: "running",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		const cleaned = await t.mutation(internal.activities.cleanup_history, {});
		expect(cleaned).toEqual({ deletedCount: 4, done: true });
		expect(await t.run((ctx) => ctx.db.get("plugins_event_runs", oldRunId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.query("plugins_event_run_calls").collect())).toEqual([]);
		const recent = await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, recentRunId));
		expect(recent?.status).toBe("succeeded");

		await t.mutation(internal.plugins_runtime.finish_event_run, {
			runId: runningRunId,
			outcome: { kind: "failed", errorMessage: "Finished after cleanup" },
		});
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, runningRunId))).toMatchObject({
			status: "failed",
			errorMessage: "Finished after cleanup",
		});
	});

	test("lets a plugin run opt into the activity feed and closes it with the run", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:activity-happy",
			status: "queued",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		const apiToken = `plr_${"a".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});
		const hiddenActivity = await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, runId));
		expect(hiddenActivity).toMatchObject({ feedVisible: false, status: "running", targets: [] });
		const touched = await t.fetch("/api/v1/files/touch", {
			method: "POST",
			headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
			body: JSON.stringify({ paths: ["/expired.png.description.md"] }),
		});
		expect(touched.status).toBe(200);
		const touchedBody = await touched.json();
		expect(await t.run((ctx) => ctx.db.get("activities", hiddenActivity._id))).toMatchObject({
			feedVisible: false,
			targets: [
				{ kind: "file_node", id: touchedBody.files[0].nodeId, path: "/expired.png.description.md", message: "" },
			],
		});

		const response = await t.fetch("/api/v1/activities/start", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ title: "", timeoutMs: 60_000 }),
		});
		expect(response.status).toBe(200);
		const responseBody = await response.json();
		const activityId: Id<"activities"> = responseBody.activityId;
		expect(activityId).toBe(hiddenActivity._id);
		expect(await t.run((ctx) => ctx.db.get("activities", activityId))).toMatchObject({
			status: "running",
			feedVisible: true,
			spaceId: null,
			deadlineAt: hiddenActivity.deadlineAt,
			expectedFinishAt: expect.any(Number),
			// Empty title in the request: the host composes it from the plugin and the triggering file.
			title: "Media plugin · expired.png",
			errorMessage: null,
			// The triggering file is a target from the start, so the feed can hide the activity when that
			// file is restricted. The title names it, so an activity naming nothing would leak the name.
			targets: [
				{ kind: "file_node", id: fixture.upload.nodeId, path: "/expired.png", message: "" },
				{ kind: "file_node", id: touchedBody.files[0].nodeId, path: "/expired.png.description.md", message: "" },
			],
			userId: fixture.membership.userId,
			source: {
				kind: "plugin_run",
				id: runId,
				installationId: fixture.installationId,
				pluginName: "media",
			},
		});

		// A touch then a fill of the same output must surface as ONE activity target.
		const filled = await t.fetch("/api/v1/files/write", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ path: "/expired.png.description.md", content: "# Description", overwrite: "replace" }),
		});
		expect(filled.status).toBe(200);
		const withTargets = await t.run((ctx) => ctx.db.get("activities", activityId));
		expect(withTargets?.targets).toEqual([
			{ kind: "file_node", id: fixture.upload.nodeId, path: "/expired.png", message: "" },
			{ kind: "file_node", id: touchedBody.files[0].nodeId, path: "/expired.png.description.md", message: "" },
		]);

		await t.mutation(internal.plugins_runtime.finish_event_run, {
			runId,
			outcome: {
				kind: "runner_response",
				runnerOk: true,
				runnerHttpStatus: 200,
				bodyStatus: "succeeded",
				runnerErrorMessage: null,
				pluginStatus: 200,
			},
		});
		const finished = await t.run((ctx) => ctx.db.get("activities", activityId));
		expect(finished).toMatchObject({ status: "succeeded", errorMessage: null });
		expect(finished?.finishedAt).toBeDefined();

		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls[1]).toMatchObject({
			sequence: 2,
			kind: "api_request",
			route: "/api/v1/activities/start",
			status: "succeeded",
			responseStatus: 200,
		});
	});

	test.each([
		"installation is uninstalled",
		"installation is disabled",
		"installation version changes",
		"source is archived",
		"actor is removed",
		"service account is revoked",
		"service account is replaced",
		"file consent is withdrawn",
	] as const)("rejects a durable activity write after the %s", async (change) => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: `plugin:activity-revoked-${change}`,
			status: "queued",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(`plr_${"e".repeat(64)}`),
		});
		const replacementVersion =
			change === "installation version changes"
				? await register_media_plugin({
						t,
						userId: fixture.membership.userId,
						version: "0.1.1",
						artifactHash: `sha256:${"c".repeat(64)}`,
						sourceCommitSha: "abcdef1234567890abcdef1234567890abcdef12",
					})
				: null;

		if (change === "service account is revoked" || change === "service account is replaced") {
			const asOwner = t.withIdentity(user_identity(fixture.membership.userId));
			const membershipId = fixture.membership.membershipId;
			if (change === "service account is revoked") {
				const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
				const result = await asOwner.mutation(api.access_control.revoke_service_account, {
					membershipId,
					serviceAccountId: run!.serviceAccountId,
				});
				expect(result._nay).toBeUndefined();
			} else {
				const account = await asOwner.mutation(api.access_control.create_service_account, {
					membershipId,
					name: "Replacement",
				});
				const result = await asOwner.mutation(api.plugins.set_installation_service_account, {
					membershipId,
					installationId: fixture.installationId,
					serviceAccountId: account._yay!.serviceAccountId,
				});
				expect(result._nay).toBeUndefined();
			}
		}
		if (change === "file consent is withdrawn") {
			const consent = await t.run((ctx) => ctx.db.query("plugins_file_consents").unique());
			const revoked = await t
				.withIdentity(user_identity(fixture.membership.userId))
				.mutation(api.plugins_access.revoke_file_access_as_me, {
					membershipId: fixture.membership.membershipId,
					installationId: fixture.installationId,
					consentId: consent!._id,
				});
			expect(revoked._nay).toBeUndefined();
		}
		// Reproduce an authority or access change after the route consumes the API call but before
		// the separate activity mutation writes the activity.
		await t.run(async (ctx) => {
			switch (change) {
				case "installation is uninstalled":
					await ctx.db.delete("plugins_workspace_installations", fixture.installationId);
					break;
				case "installation is disabled":
					await ctx.db.patch("plugins_workspace_installations", fixture.installationId, {
						status: "disabled",
					});
					break;
				case "installation version changes":
					if (!replacementVersion) {
						throw new Error("Expected a replacement plugin version");
					}
					await ctx.db.patch("plugins_workspace_installations", fixture.installationId, {
						pluginVersionId: replacementVersion.pluginVersionId,
					});
					break;
				case "source is archived":
					await ctx.db.patch("files_nodes", fixture.upload.nodeId, { archiveOperationId: "activity-race" });
					break;
				case "actor is removed":
					await ctx.db.delete("organizations_workspaces_users", fixture.membership.membershipId);
					break;
			}
		});
		const result = await t.mutation(internal.public_api.start_run_activity, {
			runId,
			title: "",
			timeoutMs: 60_000,
		});

		const lostAccess = change === "actor is removed" || change === "file consent is withdrawn";
		expect(result._nay?.message).toBe(lostAccess ? "Permission denied" : "Unauthenticated");
		expect(await t.run((ctx) => ctx.db.query("activities").collect())).toMatchObject([{ feedVisible: false }]);
	});

	test("rejects invalid activity input and a second activity for the same run", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:activity-conflict",
			status: "queued",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		const apiToken = `plr_${"b".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});
		const start_activity = (body: unknown) =>
			t.fetch("/api/v1/activities/start", {
				method: "POST",
				headers: {
					Authorization: `Bearer ${apiToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
			});

		const invalid = await start_activity({ title: "x".repeat(121), timeoutMs: 60_000 });
		expect(invalid.status).toBe(400);
		// title and timeoutMs are both mandatory; timeoutMs is capped at 5 minutes.
		const missingTimeout = await start_activity({ title: "Describing expired.png" });
		expect(missingTimeout.status).toBe(400);
		const missingTitle = await start_activity({ timeoutMs: 60_000 });
		expect(missingTitle.status).toBe(400);
		const timeoutTooLong = await start_activity({ title: "", timeoutMs: 5 * 60 * 1000 + 1 });
		expect(timeoutTooLong.status).toBe(400);
		expect(await t.run((ctx) => ctx.db.query("activities").collect())).toMatchObject([{ feedVisible: false }]);

		const created = await start_activity({ title: "  Describing expired.png  ", timeoutMs: 60_000 });
		expect(created.status).toBe(200);
		const activityId: Id<"activities"> = (await created.json()).activityId;
		expect(await t.run((ctx) => ctx.db.get("activities", activityId))).toMatchObject({
			status: "running",
			title: "Describing expired.png",
		});

		const duplicate = await start_activity({ title: "", timeoutMs: 60_000 });
		expect(duplicate.status).toBe(409);
		expect(await duplicate.json()).toEqual({
			message: "An activity already exists for this run",
			errorCode: "conflict",
		});
		expect(await t.run((ctx) => ctx.db.query("activities").collect())).toHaveLength(1);

		await t.mutation(internal.plugins_runtime.finish_event_run, {
			runId,
			outcome: { kind: "failed", errorMessage: "Plugin returned status 500" },
		});
		expect(await t.run((ctx) => ctx.db.get("activities", activityId))).toMatchObject({
			status: "failed",
			errorMessage: "Plugin returned status 500",
		});

		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", runId))
				.collect(),
		);
		expect(calls.map((call) => [call.sequence, call.status, call.responseStatus, call.errorCode])).toEqual([
			[1, "failed", 400, "invalid_input"],
			[2, "failed", 400, "invalid_input"],
			[3, "failed", 400, "invalid_input"],
			[4, "failed", 400, "invalid_input"],
			[5, "succeeded", 200, undefined],
			[6, "failed", 409, "conflict"],
		]);
	});

	test("expiry sweep closes an opted-in activity as timed_out", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:activity-expired",
			status: "queued",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		const apiToken = `plr_${"c".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});
		const response = await t.fetch("/api/v1/activities/start", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ title: "", timeoutMs: 60_000 }),
		});
		expect(response.status).toBe(200);
		const activityId: Id<"activities"> = (await response.json()).activityId;
		await t.run(async (ctx) =>
			ctx.db.patch("activities", (await activities.activities_db_require_by_source_id(ctx, runId))._id, {
				deadlineAt: Date.now() - 1000,
			}),
		);

		await t.mutation(internal.activities.recover_expired, {});

		expect(await t.run((ctx) => ctx.db.get("activities", activityId))).toMatchObject({
			status: "timed_out",
			errorMessage: "Run expired",
		});
	});

	test("an overdue estimate stays running until the run finishes", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:activity-timeout",
			status: "queued",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		const apiToken = `plr_${"d".repeat(64)}`;
		await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});
		const response = await t.fetch("/api/v1/activities/start", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ title: "", timeoutMs: 60_000 }),
		});
		expect(response.status).toBe(200);
		const activityId: Id<"activities"> = (await response.json()).activityId;

		// Not overdue yet: the sweep leaves it running.
		await t.mutation(internal.activities.recover_expired, {});
		expect(await t.run((ctx) => ctx.db.get("activities", activityId))).toMatchObject({ status: "running" });

		await t.run((ctx) => ctx.db.patch("activities", activityId, { expectedFinishAt: Date.now() - 1000 }));
		await t.mutation(internal.activities.recover_expired, {});
		expect(await t.run((ctx) => ctx.db.get("activities", activityId))).toMatchObject({ status: "running" });
		await t.mutation(internal.plugins_runtime.finish_event_run, {
			runId,
			outcome: {
				kind: "runner_response",
				runnerOk: true,
				runnerHttpStatus: 200,
				bodyStatus: "succeeded",
				runnerErrorMessage: null,
				pluginStatus: 200,
			},
		});
		const finished = await t.run((ctx) => ctx.db.get("activities", activityId));
		expect(finished).toMatchObject({ status: "succeeded", errorMessage: null });
		expect(finished?.finishedAt).toBeDefined();
	});

	test("run retention drains viewer state before deleting the Activity and run together", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const oldRunId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:activity-retention",
			status: "failed",
			expiresAt: Date.now() - 31 * 24 * 60 * 60 * 1000,
			finishedAt: Date.now() - 31 * 24 * 60 * 60 * 1000,
		});
		const activityId = await t.run(async (ctx) => {
			const activity = await activities.activities_db_require_by_source_id(ctx, oldRunId);
			await ctx.db.patch("activities", activity._id, {
				feedVisible: true,
				title: "Media plugin · expired.png",
				errorMessage: "Run expired",
			});
			for (let index = 0; index < 51; index += 1) {
				const userId = await ctx.db.insert("users", { clerkUserId: `plugin-history-viewer-${index}` });
				await ctx.db.insert("activities_user_states", { activityId: activity._id, userId, dismissedAt: Date.now() });
			}
			return activity._id;
		});

		const first = await t.mutation(internal.activities.cleanup_history, { _test_disableReschedule: true });
		expect(first).toEqual({ deletedCount: 50, done: false });
		expect(await t.run((ctx) => ctx.db.get("plugins_event_runs", oldRunId))).not.toBeNull();
		expect(await t.run((ctx) => ctx.db.get("activities", activityId))).not.toBeNull();
		expect(await t.run((ctx) => ctx.db.query("activities_user_states").collect())).toHaveLength(1);
		const cleaned = await t.mutation(internal.activities.cleanup_history, {});

		expect(cleaned).toEqual({ deletedCount: 3, done: true });
		expect(await t.run((ctx) => ctx.db.get("plugins_event_runs", oldRunId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("activities", activityId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.query("activities_user_states").collect())).toEqual([]);
		expect(await t.run((ctx) => ctx.db.get("files_nodes", fixture.upload.nodeId))).not.toBeNull();
	});

	test("does not overwrite a terminal run on duplicate finish", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:duplicate-finish",
			status: "succeeded",
			expiresAt: Date.now() + 30 * 60 * 1000,
			finishedAt: Date.now(),
		});
		const before = await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, runId));

		await t.mutation(internal.plugins_runtime.finish_event_run, {
			runId,
			outcome: { kind: "failed", errorMessage: "late duplicate" },
		});

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(run).not.toBeNull();
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, runId))).toEqual(before);
	});

	test("API token stays valid for the life of the run", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const expiresAt = Date.now() + 30 * 60 * 1000;
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:api-token-ttl",
			status: "queued",
			expiresAt,
		});

		const started = await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(`plr_${"3".repeat(64)}`),
		});
		if (started._nay) {
			throw new Error(started._nay.message);
		}

		const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
		expect(run?.apiTokenExpiresAt).toBe(expiresAt);
		expect(run?.serviceAccountId).toBe(fixture.installation.serviceAccountId);
	});

	describe("start_event_run", () => {
		test("settles a queued run from an older installation version without calling the runner", async () => {
			const t = test_convex();
			const fixture = await install_plugin_with_upload_asset(t);
			const runId = await insert_event_run({
				t,
				fixture,
				eventId: "plugin:old-queued-version",
				status: "queued",
				expiresAt: Date.now() + 60_000,
			});
			const updated = await register_media_plugin({ t, userId: fixture.membership.userId, version: "0.2.0" });
			const installed = await t
				.withIdentity(user_identity(fixture.membership.userId))
				.mutation(api.plugins.install_version, {
					membershipId: fixture.membership.membershipId,
					pluginVersionId: updated.pluginVersionId,
					...media_plugin_consent,
				});
			expect(installed._nay).toBeUndefined();
			vi.mocked(fetch).mockClear();
			await t.action(internal.plugins_runtime.execute_upload_completed_event_run, { runId });
			expect(fetch).not.toHaveBeenCalled();
			const run = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
			expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, run!._id))).toMatchObject({
				status: "failed",
				errorMessage: "Plugin version changed before the run started",
			});
			expect(run?.apiTokenHash).toBeUndefined();
			expect(run?.pluginVersionId).toBe(fixture.installation.pluginVersionId);
		});

		test("refuses a queued run after account rebind and preserves its original pin", async () => {
			const t = test_convex();
			const fixture = await install_plugin_with_upload_asset(t);
			const runId = await insert_event_run({
				t,
				fixture,
				eventId: "plugin:original-account",
				status: "queued",
				expiresAt: Date.now() + 30 * 60 * 1000,
			});
			const before = await t.run((ctx) => ctx.db.get("plugins_event_runs", runId));
			const asOwner = t.withIdentity(user_identity(fixture.membership.userId));
			const replacement = await asOwner.mutation(api.access_control.create_service_account, {
				membershipId: fixture.membership.membershipId,
				name: "Replacement",
			});
			if (replacement._nay) {
				throw new Error(replacement._nay.message);
			}
			expect(
				(
					await asOwner.mutation(api.plugins.set_installation_service_account, {
						membershipId: fixture.membership.membershipId,
						installationId: fixture.installationId,
						serviceAccountId: replacement._yay.serviceAccountId,
					})
				)._nay,
			).toBeUndefined();
			expect(
				await t.mutation(internal.plugins_runtime.start_event_run, {
					runId,
					apiTokenHash: await crypto_sha256_hex(`plr_${"6".repeat(64)}`),
				}),
			).toEqual({ _nay: { message: "Not found" } });
			expect(await t.run((ctx) => ctx.db.get("plugins_event_runs", runId))).toEqual(before);
		});
	});

	test("refuses a queued run after its installation is disabled", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:disabled-before-start",
			status: "queued",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		await t.run((ctx) =>
			ctx.db.patch("plugins_workspace_installations", fixture.installationId, {
				status: "disabled",
			}),
		);

		const started = await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(`plr_${"9".repeat(64)}`),
		});

		expect(started).toEqual({ _nay: { message: "Not found" } });
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, runId))).toMatchObject({
			status: "queued",
		});
	});

	test("marks a retried run as interrupted", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		const runId = await insert_event_run({
			t,
			fixture,
			eventId: "plugin:retried-run",
			status: "running",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});

		const started = await t.mutation(internal.plugins_runtime.start_event_run, {
			runId,
			apiTokenHash: await crypto_sha256_hex(`plr_${"4".repeat(64)}`),
		});

		expect(started).toEqual({ _nay: { message: "Run was interrupted" } });
	});

	test("denies install for a workspace member without plugin management permission", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const memberUserId = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: null });
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await ctx.db.insert("access_control_role_assignments", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				userId,
				role: "member",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			});
			return userId;
		});
		const memberMembershipId = await t.run(async (ctx) => {
			const member = await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_workspace_user_active", (q) =>
					q.eq("workspaceId", membership.workspaceId).eq("userId", memberUserId).eq("active", true),
				)
				.first();
			if (!member) {
				throw new Error("Expected member membership");
			}
			return member._id;
		});

		const asOwner = t.withIdentity(user_identity(membership.userId));
		const ownerInstalled = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (ownerInstalled._nay) {
			throw new Error(ownerInstalled._nay.message);
		}

		const asMember = t.withIdentity(user_identity(memberUserId));
		const listed = await asMember.query(api.plugins.list_installations, { membershipId: memberMembershipId });
		expect(listed).toEqual([]);

		const installed = await asMember.mutation(api.plugins.install_version, {
			membershipId: memberMembershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		expect(installed).toEqual({ _nay: { message: "Permission denied" } });
	});

	test("hides run file details from a plugin manager who cannot read content", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		await insert_event_run({
			t,
			fixture,
			eventId: "plugin:run-file-visibility",
			status: "succeeded",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});

		// Installation management grants do not give content.read.
		async function seed_plugin_manager(args: { clerkUserId: string; permissions: access_control_Permission[] }) {
			const userId = await t.run(async (ctx) => {
				const now = Date.now();
				const userId = await ctx.db.insert("users", { clerkUserId: args.clerkUserId });
				await ctx.db.insert("organizations_workspaces_users", {
					organizationId: fixture.membership.organizationId,
					workspaceId: fixture.membership.workspaceId,
					userId,
					active: true,
					pendingOrganizationRemoval: false,
					updatedAt: now,
					displayName: "",
					sortDisplayName: "",
				});
				const roleId = await ctx.db.insert("access_control_roles", {
					organizationId: fixture.membership.organizationId,
					name: args.clerkUserId,
					normalizedName: args.clerkUserId,
					description: "",
					permissions: args.permissions,
					createdBy: fixture.membership.userId,
					createdAt: now,
					updatedAt: now,
				});
				await ctx.db.insert("access_control_role_assignments", {
					organizationId: fixture.membership.organizationId,
					workspaceId: fixture.membership.workspaceId,
					userId,
					role: roleId,
					createdAt: now,
					updatedAt: now,
				});
				return userId;
			});
			const membershipId = await t.run(async (ctx) => {
				const member = await ctx.db
					.query("organizations_workspaces_users")
					.withIndex("by_workspace_user_active", (q) =>
						q.eq("workspaceId", fixture.membership.workspaceId).eq("userId", userId).eq("active", true),
					)
					.first();
				if (!member) {
					throw new Error("Expected seeded membership");
				}
				return member._id;
			});
			return { userId, membershipId };
		}

		const operator = await seed_plugin_manager({
			clerkUserId: "plugin-operator",
			permissions: ["workspace.members.manage"],
		});
		const reader = await seed_plugin_manager({
			clerkUserId: "plugin-reader",
			permissions: ["workspace.members.manage", "content.read"],
		});
		expect(
			(
				await t
					.withIdentity(user_identity(fixture.membership.userId))
					.mutation(api.plugins_access.update_installation_access, {
						membershipId: fixture.membership.membershipId,
						installationId: fixture.installationId,
						mode: "selected",
						principals: [
							{ kind: "user", userId: operator.userId },
							{ kind: "user", userId: reader.userId },
						],
					})
			)._nay,
		).toBeUndefined();

		const operatorRuns = await t.withIdentity(user_identity(operator.userId)).query(api.plugins.list_recent_runs, {
			membershipId: operator.membershipId,
			installationId: fixture.installationId,
		});
		expect(operatorRuns).toHaveLength(1);
		expect(operatorRuns[0]!.file).toBeNull();

		// The control user is NOT the owner, on purpose. The permission check answers "yes" for an owner
		// immediately, so an owner would see the file even if this query asked for the wrong permission,
		// the wrong resource, or the wrong workspace. Only a non-owner proves the arguments are right.
		const readerRuns = await t.withIdentity(user_identity(reader.userId)).query(api.plugins.list_recent_runs, {
			membershipId: reader.membershipId,
			installationId: fixture.installationId,
		});
		expect(readerRuns[0]!.file).toMatchObject({ name: "expired.png" });

		// Workspace `content.read` is not the whole answer: the run's file can sit in a restricted folder,
		// and the same reader holds nothing on it. Patched straight into the docs, because this test is
		// about the query and not about the sharing or move mutations.
		const locked = await t
			.withIdentity(user_identity(fixture.membership.userId))
			.mutation(api.files_nodes.create_folder_node, {
				membershipId: fixture.membership.membershipId,
				parentId: "root",
				path: "/locked",
			});
		if (locked._nay) throw new Error(locked._nay.message);
		const lockedId = locked._yay.nodeId;
		await t.run(async (ctx) => {
			await ctx.db.patch("files_nodes", lockedId, { restrictedScopeNodeId: lockedId, isRestrictedScopeRoot: true });
			await ctx.db.patch("files_nodes", fixture.upload.nodeId, {
				parentId: lockedId,
				path: "/locked/expired.png",
				treePath: "/locked/expired.png",
				pathDepth: 2,
				restrictedScopeNodeId: lockedId,
			});
		});

		const restrictedRuns = await t.withIdentity(user_identity(reader.userId)).query(api.plugins.list_recent_runs, {
			membershipId: reader.membershipId,
			installationId: fixture.installationId,
		});
		expect(restrictedRuns).toHaveLength(1);
		expect(restrictedRuns[0]!.file).toBeNull();

		// And a grant on that folder brings it back, so the line above is the restriction and not the
		// query having quietly stopped returning files at all.
		await t.run(async (ctx) => {
			const now = Date.now();
			await ctx.db.insert("access_control_permission_grants", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				resourceKind: "file",
				resourceId: String(lockedId),
				principalKind: "user",
				userId: reader.userId,
				permission: "content.read",
				createdAt: now,
				updatedAt: now,
			});
		});

		const grantedRuns = await t.withIdentity(user_identity(reader.userId)).query(api.plugins.list_recent_runs, {
			membershipId: reader.membershipId,
			installationId: fixture.installationId,
		});
		expect(grantedRuns[0]!.file).toMatchObject({ name: "expired.png" });
	});

	// A published Move shows its after view before cleanup moves the raw node. Run history must follow it.
	test("hides run file details after a published Move into a folder the manager cannot read", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);
		await insert_event_run({
			t,
			fixture,
			eventId: "plugin:run-file-cohort",
			status: "succeeded",
			expiresAt: Date.now() + 30 * 60 * 1000,
		});
		const reader = await t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: "plugin-reader-cohort" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: now,
				displayName: "",
				sortDisplayName: "",
			});
			const roleId = await ctx.db.insert("access_control_roles", {
				organizationId: fixture.membership.organizationId,
				name: "reader-cohort",
				normalizedName: "reader-cohort",
				description: "",
				permissions: ["workspace.members.manage", "content.read"],
				createdBy: fixture.membership.userId,
				createdAt: now,
				updatedAt: now,
			});
			await ctx.db.insert("access_control_role_assignments", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				userId,
				role: roleId,
				createdAt: now,
				updatedAt: now,
			});
			return { userId, membershipId };
		});
		const asOwner = t.withIdentity(user_identity(fixture.membership.userId));
		expect(
			(
				await asOwner.mutation(api.plugins_access.update_installation_access, {
					membershipId: fixture.membership.membershipId,
					installationId: fixture.installationId,
					mode: "selected",
					principals: [{ kind: "user", userId: reader.userId }],
				})
			)._nay,
		).toBeUndefined();
		const asReader = t.withIdentity(user_identity(reader.userId));
		const readRecent = () =>
			asReader.query(api.plugins.list_recent_runs, {
				membershipId: reader.membershipId,
				installationId: fixture.installationId,
			});
		const readHistory = () =>
			asReader.query(api.plugins.list_run_history, {
				membershipId: reader.membershipId,
				installationId: fixture.installationId,
				paginationOpts: { numItems: 10, cursor: null },
			});
		// Control: before any Move the reader sees the file.
		expect((await readRecent())[0]!.file).toMatchObject({ name: "expired.png", path: "/expired.png" });

		// A restricted folder the reader holds no grant on.
		const locked = await asOwner.mutation(api.files_nodes.create_folder_node, {
			membershipId: fixture.membership.membershipId,
			parentId: "root",
			path: "/locked",
		});
		if (locked._nay) throw new Error(locked._nay.message);
		const lockedId = locked._yay.nodeId;
		await t.run((ctx) =>
			ctx.db.patch("files_nodes", lockedId, { restrictedScopeNodeId: lockedId, isRestrictedScopeRoot: true }),
		);

		// Seed a Move cohort that is published (visible view = after) but not finished: the raw node
		// still holds its before header, like files_move_cohorts.ts db_publish -> db_cleanup_nodes.
		await t.run(async (ctx) => {
			const node = (await ctx.db.get("files_nodes", fixture.upload.nodeId))!;
			const pins = await files_media_validation_db_capture_versions(ctx, {
				userId: fixture.membership.userId,
				scopes: [fixture.membership],
			});
			const cohortId = await ctx.db.insert("files_move_cohorts", {
				...fixture.membership,
				membershipLifetime: 0,
				// Placement reads never load the origin, so these IDs only need the right table.
				origin: {
					kind: "transfer",
					runId: "999999files_transfer_runs" as Id<"files_transfer_runs">,
					itemId: "999999files_transfer_items" as Id<"files_transfer_items">,
				},
				fence: 1,
				attemptFence: 1,
				workId: null,
				deadlineAt: Date.now() + 60_000,
				reviewDeadlineAt: Date.now() + 60_000,
				phase: "published",
				visibleView: "after",
				step: 0,
				workPhase: "items",
				operationTime: Date.now(),
				publishedAt: Date.now(),
				itemCount: 1,
				stagedItemCount: 1,
				validatedItemCount: 1,
				pendingWorkCount: 0,
				affectedNodeCount: 1,
				materializedNodeCount: 0,
				proofEpoch: 1,
				clockPins: {
					organization: pins.versions[0] as Doc<"files_move_cohorts">["clockPins"]["organization"],
					workspace: pins.versions[1] as Doc<"files_move_cohorts">["clockPins"]["workspace"],
					review: pins.pendingVersions[0]!,
				},
				billedUserId: fixture.membership.userId,
				contentCostCents: 0,
				storedByteDelta: 0,
				storedFileCount: 0,
				privateByteDelta: 0,
				privateNodeDelta: 0,
				privateAccountingApplied: false,
				billingApplied: true,
				planningCursor: null,
				stagingCursor: null,
				validationCursor: null,
				cleanupCursor: null,
				errorCode: null,
				errorMessage: null,
				conflictItemId: null,
			});
			const slot = await ctx.db
				.query("files_move_workspace_slots")
				.withIndex("by_workspace", (q) =>
					q.eq("organizationId", fixture.membership.organizationId).eq("workspaceId", fixture.membership.workspaceId),
				)
				.unique();
			if (slot)
				await ctx.db.patch("files_move_workspace_slots", slot._id, {
					cohortId,
					visibleView: "after",
					migrationDirection: "to_normal",
				});
			else
				await ctx.db.insert("files_move_workspace_slots", {
					organizationId: fixture.membership.organizationId,
					workspaceId: fixture.membership.workspaceId,
					cohortId,
					visibleView: "after",
					migrationDirection: "to_normal",
				});
			await files_saved_placement_db_bump_search_generation(ctx, fixture.membership);
			const {
				_id: _nodeId,
				_creationTime: _nodeCreationTime,
				organizationId: _org,
				workspaceId: _ws,
				createdBy: _createdBy,
				readOnly: _readOnly,
				readOnlyDecisionId: _readOnlyDecisionId,
				moveCohortId: _moveCohortId,
				archivedPathLength: _archivedPathLength,
				...header
			} = node;
			const before = {
				cohortId,
				view: "before" as const,
				nodeId: node._id,
				nodeCreationTime: node._creationTime,
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				...header,
				contentId: null,
			};
			await ctx.db.insert("files_saved_places", before);
			await ctx.db.insert("files_saved_places", {
				...before,
				view: "after",
				parentId: lockedId,
				path: "/locked/expired.png",
				treePath: "/locked/expired.png",
				pathDepth: 2,
				ancestor1: lockedId,
				restrictedScopeNodeId: lockedId,
			});
			await ctx.db.patch("files_nodes", node._id, { moveCohortId: cohortId });
		});

		// After publish the file sits in /locked for everyone. The reader has no grant there.
		const recent = await readRecent();
		const history = await readHistory();
		expect({ recent: recent[0]!.file, history: history.page[0]!.file }).toEqual({ recent: null, history: null });
	});

	test("does not hand the publisher's source and storage keys to an installer", async () => {
		const t = test_convex();
		const fixture = await install_plugin_with_upload_asset(t);

		const listed = await t
			.withIdentity(user_identity(fixture.membership.userId))
			.query(api.plugins.list_installations, { membershipId: fixture.membership.membershipId });
		expect(listed).toHaveLength(1);

		// Installing a plugin does not mean the publisher trusts you. Everyone owns their personal
		// organization, so everyone passes the plugin-management check somewhere, and anyone can install
		// a published plugin only to read what this query returns.
		for (const field of [
			"sourceRepositoryUrl",
			"sourceOwner",
			"sourceRepo",
			"manifestR2Key",
			"backendEntrypointFile",
			"files",
			"sourceLastError",
			"createdBy",
		]) {
			expect(listed[0]!.version).not.toHaveProperty(field);
		}

		// Control: the fields the install UI needs are still there after we cut the doc down.
		expect(listed[0]!.version.name).toBeTruthy();
		expect(listed[0]!.version.capabilities).toBeDefined();
		expect(listed[0]!.version.pages).toBeDefined();
		expect(listed[0]!.version.fileViews).toBeDefined();
	});
});

describe("plugins publisher", () => {
	async function create_publisher_user(t: ReturnType<typeof test_convex>) {
		return await t.run((ctx) => ctx.db.insert("users", { clerkUserId: null }));
	}

	test("list_user_published_repositories is empty when signed out and sorts repositories by URL", async () => {
		const t = test_convex();
		const userId = await create_publisher_user(t);
		const asUser = t.withIdentity(user_identity(userId));

		expect(await t.query(api.plugins.list_user_published_repositories, {})).toEqual([]);
		expect(await asUser.query(api.plugins.list_user_published_repositories, {})).toEqual([]);

		await t.run(async (ctx) => {
			await ctx.db.insert("plugins_publisher_repositories", {
				ownerUserId: userId,
				repositoryUrl: "https://github.com/bonobo/zeta-plugin",
				owner: "bonobo",
				repo: "zeta-plugin",
			});
			await ctx.db.insert("plugins_publisher_repositories", {
				ownerUserId: userId,
				repositoryUrl: "https://github.com/bonobo/alpha-plugin",
				owner: "bonobo",
				repo: "alpha-plugin",
			});
		});

		const mine = await asUser.query(api.plugins.list_user_published_repositories, {});
		expect(mine.map((item) => item.repository.repositoryUrl)).toEqual([
			"https://github.com/bonobo/alpha-plugin",
			"https://github.com/bonobo/zeta-plugin",
		]);
		expect(mine.map((item) => item.readyVersions)).toEqual([[], []]);
	});

	test("claims a repository with a normalized URL and is idempotent for the same user", async () => {
		const t = test_convex();
		const userId = await create_publisher_user(t);
		const asUser = t.withIdentity(user_identity(userId));

		const claimed = await asUser.mutation(api.plugins.claim_repository, {
			repositoryUrl: "git@github.com:bonobo/pdf-plugin.git",
		});
		if (claimed._nay) {
			throw new Error(claimed._nay.message);
		}
		expect(claimed._yay.repositoryUrl).toBe("https://github.com/bonobo/pdf-plugin");

		const repository = await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", claimed._yay.repositoryId));
		expect(repository).toMatchObject({
			ownerUserId: userId,
			repositoryUrl: "https://github.com/bonobo/pdf-plugin",
			owner: "bonobo",
			repo: "pdf-plugin",
		});

		const reclaimed = await asUser.mutation(api.plugins.claim_repository, {
			repositoryUrl: "https://github.com/bonobo/pdf-plugin.git",
		});
		expect(reclaimed).toEqual({
			_yay: { repositoryId: claimed._yay.repositoryId, repositoryUrl: "https://github.com/bonobo/pdf-plugin" },
		});

		const repositories = await t.run((ctx) =>
			ctx.db
				.query("plugins_publisher_repositories")
				.withIndex("by_ownerUser_repositoryUrl", (q) => q.eq("ownerUserId", userId))
				.collect(),
		);
		expect(repositories).toHaveLength(1);
	});

	test("rejects claims for repositories claimed by another user and invalid repository URLs", async () => {
		const t = test_convex();
		const firstUserId = await create_publisher_user(t);
		const secondUserId = await create_publisher_user(t);

		const claimed = await t.withIdentity(user_identity(firstUserId)).mutation(api.plugins.claim_repository, {
			repositoryUrl: "https://github.com/bonobo/media-plugin",
		});
		if (claimed._nay) {
			throw new Error(claimed._nay.message);
		}

		const asSecondUser = t.withIdentity(user_identity(secondUserId));
		const alreadyClaimed = await asSecondUser.mutation(api.plugins.claim_repository, {
			repositoryUrl: "git@github.com:bonobo/media-plugin.git",
		});
		expect(alreadyClaimed).toEqual({ _nay: { message: "Repository is already claimed by another user" } });

		const invalidUrl = await asSecondUser.mutation(api.plugins.claim_repository, {
			repositoryUrl: "not-a-url",
		});
		expect(invalidUrl).toEqual({ _nay: { message: "Repository URL must be a GitHub URL" } });
	});

	test("removes a repository claim only for the owning user", async () => {
		const t = test_convex();
		const ownerUserId = await create_publisher_user(t);
		const otherUserId = await create_publisher_user(t);
		const repositoryId = await t.run((ctx) =>
			ctx.db.insert("plugins_publisher_repositories", {
				ownerUserId,
				repositoryUrl: "https://github.com/bonobo/media-plugin",
				owner: "bonobo",
				repo: "media-plugin",
			}),
		);
		const asOwner = t.withIdentity(user_identity(ownerUserId));

		const notOwned = await t.withIdentity(user_identity(otherUserId)).mutation(api.plugins.remove_repository, {
			repositoryId,
		});
		expect(notOwned).toEqual({ _nay: { message: "Unauthorized" } });

		const removed = await asOwner.mutation(api.plugins.remove_repository, { repositoryId });
		expect(removed).toEqual({ _yay: null });
		const repository = await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", repositoryId));
		expect(repository).toBeNull();

		const missing = await asOwner.mutation(api.plugins.remove_repository, { repositoryId });
		expect(missing).toEqual({ _nay: { message: "Not found" } });
	});

	test("rejects anonymous users for publisher management and publish authorization", async () => {
		const t = test_convex();
		const ownerUserId = await create_publisher_user(t);
		const repositoryId = await t.run((ctx) =>
			ctx.db.insert("plugins_publisher_repositories", {
				ownerUserId,
				repositoryUrl: "https://github.com/bonobo/media-plugin",
				owner: "bonobo",
				repo: "media-plugin",
			}),
		);
		// Same user id as the repository owner: even the owner is rejected while authenticated anonymously.
		const asAnonymous = t.withIdentity({
			issuer: process.env.VITE_CONVEX_HTTP_URL!,
			subject: ownerUserId,
			name: "Anonymous Publisher",
		});

		const claimed = await asAnonymous.mutation(api.plugins.claim_repository, {
			repositoryUrl: "https://github.com/bonobo/other-plugin",
		});
		expect(claimed).toEqual({ _nay: { message: "Sign in to publish plugins" } });

		const removed = await asAnonymous.mutation(api.plugins.remove_repository, { repositoryId });
		expect(removed).toEqual({ _nay: { message: "Sign in to publish plugins" } });

		const published = await asAnonymous.action(api.plugins.publish_version, {
			repositoryId,
			expectedSourceCommitSha: "fedcba9876543210fedcba9876543210fedcba98",
		});
		expect(published).toEqual({ _nay: { message: "Sign in to publish plugins" } });

		const authorizedSignedIn = await t.query(internal.plugins.get_owned_publisher_repository, {
			userId: ownerUserId,
			repositoryId,
		});
		if (authorizedSignedIn._nay) {
			throw new Error(authorizedSignedIn._nay.message);
		}
		expect(authorizedSignedIn._yay).toMatchObject({ userId: ownerUserId, owner: "bonobo", repo: "media-plugin" });
	});
});

describe("plugins publisher secrets", () => {
	// plugins_manage is a token bucket with capacity 2; refill a token before each extra write.
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function refill_manage_rate_limit() {
		vi.advanceTimersByTime(60_000);
	}

	async function create_publisher_user(t: ReturnType<typeof test_convex>) {
		return await t.run((ctx) => ctx.db.insert("users", { clerkUserId: null }));
	}

	async function insert_claimed_repository(
		t: ReturnType<typeof test_convex>,
		args: { ownerUserId: Id<"users">; owner?: string; repo?: string },
	) {
		const owner = args.owner ?? "bonobo";
		const repo = args.repo ?? "media-plugin";
		return await t.run((ctx) =>
			ctx.db.insert("plugins_publisher_repositories", {
				ownerUserId: args.ownerUserId,
				repositoryUrl: `https://github.com/${owner}/${repo}`,
				owner,
				repo,
			}),
		);
	}

	async function get_publisher_repository_secret_doc(args: {
		t: ReturnType<typeof test_convex>;
		repositoryId: Id<"plugins_publisher_repositories">;
		name: string;
	}) {
		const { t, repositoryId, name } = args;

		return await t.run(async (ctx) => {
			const secret = await ctx.db
				.query("plugins_publisher_repository_secrets")
				.withIndex("by_repository_name", (q) => q.eq("repositoryId", repositoryId).eq("name", name))
				.first();
			if (!secret) {
				throw new Error("Expected publisher secret doc");
			}
			return secret;
		});
	}

	test("stores publisher secrets encrypted and lists only redacted metadata", async () => {
		const t = test_convex();
		const ownerUserId = await create_publisher_user(t);
		const otherUserId = await create_publisher_user(t);
		const repositoryId = await insert_claimed_repository(t, { ownerUserId });
		const asOwner = t.withIdentity(user_identity(ownerUserId));

		const saved = await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-publisher-secret" }],
			deleteNames: [],
		});
		if (saved._nay) {
			throw new Error(saved._nay.message);
		}

		const listed = await asOwner.query(api.plugins.list_publisher_repository_secrets, { repositoryId });
		expect(listed).toEqual([
			expect.objectContaining({
				name: "OPENAI_API_KEY",
				valuePreview: "configured",
				lastUsedAt: null,
			}),
		]);
		expect(JSON.stringify(listed)).not.toContain("sk-publisher-secret");

		const secret = await get_publisher_repository_secret_doc({ t, repositoryId, name: "OPENAI_API_KEY" });
		expect(new TextDecoder().decode(secret.ciphertext)).not.toContain("sk-publisher-secret");

		// Secrets are scoped to the claim owner; another user asking for this repository sees nothing.
		expect(
			await t
				.withIdentity(user_identity(otherUserId))
				.query(api.plugins.list_publisher_repository_secrets, { repositoryId }),
		).toEqual([]);
	});

	test("rejects secret mutations for repositories that are missing or claimed by another publisher", async () => {
		const t = test_convex();
		const ownerUserId = await create_publisher_user(t);
		const otherUserId = await create_publisher_user(t);
		const foreignRepositoryId = await insert_claimed_repository(t, { ownerUserId: otherUserId, owner: "gorilla" });
		const asOwner = t.withIdentity(user_identity(ownerUserId));

		expect(
			await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
				repositoryId: foreignRepositoryId,
				secrets: [{ name: "OPENAI_API_KEY", value: "sk-publisher-secret" }],
				deleteNames: [],
			}),
		).toEqual({ _nay: { message: "Unauthorized" } });
		expect(
			await asOwner.query(api.plugins.list_publisher_repository_secrets, { repositoryId: foreignRepositoryId }),
		).toEqual([]);

		const removedRepositoryId = await insert_claimed_repository(t, { ownerUserId });
		await t.run((ctx) => ctx.db.delete("plugins_publisher_repositories", removedRepositoryId));
		refill_manage_rate_limit();
		expect(
			await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
				repositoryId: removedRepositoryId,
				secrets: [{ name: "OPENAI_API_KEY", value: "sk-publisher-secret" }],
				deleteNames: [],
			}),
		).toEqual({ _nay: { message: "Not found" } });
		expect(
			await asOwner.query(api.plugins.list_publisher_repository_secrets, { repositoryId: removedRepositoryId }),
		).toEqual([]);
	});

	test("rejects publisher secret mutations from anonymous users", async () => {
		const t = test_convex();
		const ownerUserId = await create_publisher_user(t);
		const repositoryId = await insert_claimed_repository(t, { ownerUserId });
		const asAnonymous = t.withIdentity({
			issuer: process.env.VITE_CONVEX_HTTP_URL!,
			subject: ownerUserId,
			name: "Anonymous Publisher",
		});

		expect(
			await asAnonymous.mutation(api.plugins.save_publisher_repository_secrets, {
				repositoryId,
				secrets: [{ name: "OPENAI_API_KEY", value: "sk-publisher-secret" }],
				deleteNames: [],
			}),
		).toEqual({ _nay: { message: "Sign in to publish plugins" } });

		const secrets = await t.run((ctx) =>
			ctx.db
				.query("plugins_publisher_repository_secrets")
				.withIndex("by_ownerUser", (q) => q.eq("ownerUserId", ownerUserId))
				.take(10),
		);
		expect(secrets).toEqual([]);
	});

	test(".env batch upsert updates values and creates missing secrets", async () => {
		const t = test_convex();
		const ownerUserId = await create_publisher_user(t);
		const repositoryId = await insert_claimed_repository(t, { ownerUserId });
		const asOwner = t.withIdentity(user_identity(ownerUserId));

		const saved = await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-old-secret" }],
			deleteNames: [],
		});
		if (saved._nay) {
			throw new Error(saved._nay.message);
		}

		const batch = await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId,
			secrets: [
				{ name: "OPENAI_API_KEY", value: "sk-new-secret" },
				{ name: "MODAL_TOKEN", value: "modal-secret" },
			],
			deleteNames: [],
		});
		if (batch._nay) {
			throw new Error(batch._nay.message);
		}
		expect(batch._yay.count).toBe(2);

		const listed = await asOwner.query(api.plugins.list_publisher_repository_secrets, { repositoryId });
		expect(listed.map((secret) => secret.name)).toEqual(["MODAL_TOKEN", "OPENAI_API_KEY"]);

		const secret = await get_publisher_repository_secret_doc({ t, repositoryId, name: "OPENAI_API_KEY" });
		const decrypted = await t.action(internal.plugins.decrypt_secret_for_runtime, {
			resolved: { tier: "publisher", secret },
		});
		expect(decrypted).toEqual({ _yay: "sk-new-secret" });
	});

	test("refuses an oversized value in a publisher .env batch and writes none of the batch", async () => {
		const t = test_convex();
		const ownerUserId = await create_publisher_user(t);
		const repositoryId = await insert_claimed_repository(t, { ownerUserId });
		const asOwner = t.withIdentity(user_identity(ownerUserId));

		const rejected = await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId,
			secrets: [
				{ name: "QA_SMALL", value: "small-ok" },
				{ name: "QA_BIG", value: "x".repeat(16 * 1024 + 1) },
			],
			deleteNames: [],
		});

		// The whole batch shares one transaction, so a refused batch must leave no sibling behind.
		expect(await asOwner.query(api.plugins.list_publisher_repository_secrets, { repositoryId })).toEqual([]);
		expect(rejected).toEqual({ _nay: { message: "Secret values must be at most 16 KiB" } });
	});

	test("caps the total publisher secrets across repeated writes", async () => {
		const t = test_convex();
		const ownerUserId = await create_publisher_user(t);
		const repositoryId = await insert_claimed_repository(t, { ownerUserId });
		const asOwner = t.withIdentity(user_identity(ownerUserId));
		await t.run(async (ctx) => {
			for (let index = 0; index < 63; index++) {
				await ctx.db.insert("plugins_publisher_repository_secrets", {
					ownerUserId,
					repositoryId,
					name: `SECRET_${index}`,
					ciphertext: new ArrayBuffer(1),
					nonce: new ArrayBuffer(12),
					valuePreview: "configured",
					updatedAt: Date.now(),
				});
			}
		});

		const atLimit = await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId,
			secrets: [{ name: "SECRET_63", value: "at-limit" }],
			deleteNames: [],
		});
		expect(atLimit).toEqual({ _yay: { count: 1 } });
		const before = await get_publisher_repository_secret_doc({ t, repositoryId, name: "SECRET_0" });
		const overLimit = await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId,
			secrets: [
				{ name: "SECRET_0", value: "must-not-update" },
				{ name: "SECRET_64", value: "over-limit" },
			],
			deleteNames: [],
		});
		expect(overLimit).toEqual({
			_nay: { message: "Publisher repositories can store at most 64 secrets" },
		});
		const after = await get_publisher_repository_secret_doc({ t, repositoryId, name: "SECRET_0" });
		expect(after.ciphertext).toEqual(before.ciphertext);
		expect(
			await t.run((ctx) =>
				ctx.db
					.query("plugins_publisher_repository_secrets")
					.withIndex("by_repository_name", (q) => q.eq("repositoryId", repositoryId))
					.collect(),
			),
		).toHaveLength(64);
	});

	test("binds publisher secret ciphertext to the owning user and name", async () => {
		const t = test_convex();
		const ownerUserId = await create_publisher_user(t);
		const otherUserId = await create_publisher_user(t);
		const repositoryId = await insert_claimed_repository(t, { ownerUserId });
		const asOwner = t.withIdentity(user_identity(ownerUserId));

		const saved = await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-publisher-secret" }],
			deleteNames: [],
		});
		if (saved._nay) {
			throw new Error(saved._nay.message);
		}
		const secret = await get_publisher_repository_secret_doc({ t, repositoryId, name: "OPENAI_API_KEY" });

		const decrypted = await t.action(internal.plugins.decrypt_secret_for_runtime, {
			resolved: { tier: "publisher", secret },
		});
		expect(decrypted).toEqual({ _yay: "sk-publisher-secret" });

		const wrongName = await t.action(internal.plugins.decrypt_secret_for_runtime, {
			resolved: { tier: "publisher", secret: { ...secret, name: "MODAL_TOKEN" } },
		});
		expect(wrongName._nay).toBeDefined();

		const wrongOwner = await t.action(internal.plugins.decrypt_secret_for_runtime, {
			resolved: { tier: "publisher", secret: { ...secret, ownerUserId: otherUserId } },
		});
		expect(wrongOwner._nay).toBeDefined();
	});

	test("resolves installation secrets before publisher secrets", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const repositoryId = registered.repositoryId;
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		const savedInstallation = await asOwner.mutation(api.plugins.save_installation_secrets, {
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-installation-secret" }],
			deleteNames: [],
		});
		if (savedInstallation._nay) {
			throw new Error(savedInstallation._nay.message);
		}
		refill_manage_rate_limit();
		const savedPublisher = await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-publisher-secret" }],
			deleteNames: [],
		});
		if (savedPublisher._nay) {
			throw new Error(savedPublisher._nay.message);
		}

		const resolved = await t.mutation(internal.plugins.get_secret_for_runtime, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			installationId: installed._yay.installationId,
			name: "OPENAI_API_KEY",
		});
		if (!resolved) {
			throw new Error("Expected secret doc");
		}
		expect(resolved.tier).toBe("installation");

		const decrypted = await t.action(internal.plugins.decrypt_secret_for_runtime, { resolved });
		expect(decrypted).toEqual({ _yay: "sk-installation-secret" });
	});

	test("falls through to publisher secrets and stamps lastUsedAt", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const repositoryId = registered.repositoryId;
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const savedPublisher = await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-publisher-secret" }],
			deleteNames: [],
		});
		if (savedPublisher._nay) {
			throw new Error(savedPublisher._nay.message);
		}

		const resolved = await t.mutation(internal.plugins.get_secret_for_runtime, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			installationId: installed._yay.installationId,
			name: "OPENAI_API_KEY",
		});
		if (!resolved) {
			throw new Error("Expected secret doc");
		}
		expect(resolved.tier).toBe("publisher");

		const decrypted = await t.action(internal.plugins.decrypt_secret_for_runtime, { resolved });
		expect(decrypted).toEqual({ _yay: "sk-publisher-secret" });

		const secret = await get_publisher_repository_secret_doc({ t, repositoryId, name: "OPENAI_API_KEY" });
		expect(typeof secret.lastUsedAt).toBe("number");
	});

	test("does not rebind a historical version to a foreign repository claimant", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const publisherB = await create_publisher_user(t);
		const asPublisherA = t.withIdentity(user_identity(membership.userId));
		const asPublisherB = t.withIdentity(user_identity(publisherB));
		const repositoryA = registered.repositoryId;
		const installed = await asPublisherA.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const savedA = await asPublisherA.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId: repositoryA,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-publisher-a" }],
			deleteNames: [],
		});
		if (savedA._nay) {
			throw new Error(savedA._nay.message);
		}
		refill_manage_rate_limit();
		expect(await asPublisherA.mutation(api.plugins.remove_repository, { repositoryId: repositoryA })).toEqual({
			_yay: null,
		});

		const claimedB = await asPublisherB.mutation(api.plugins.claim_repository, {
			repositoryUrl: "https://github.com/bonobo/media-plugin",
		});
		if (claimedB._nay) {
			throw new Error(claimedB._nay.message);
		}
		const savedB = await asPublisherB.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId: claimedB._yay.repositoryId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-publisher-b" }],
			deleteNames: [],
		});
		if (savedB._nay) {
			throw new Error(savedB._nay.message);
		}
		expect(
			await t.mutation(internal.plugins.get_secret_for_runtime, {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installed._yay.installationId,
				name: "OPENAI_API_KEY",
			}),
		).toBeNull();
		expect(await asPublisherB.query(api.plugins.get_publisher_plugin, { pluginName: "media" })).toBeNull();
		const repositoriesB = await asPublisherB.query(api.plugins.list_user_published_repositories, {});
		expect(repositoriesB).toMatchObject([{ readyVersions: [] }]);

		refill_manage_rate_limit();
		await asPublisherB.mutation(api.plugins.remove_repository, { repositoryId: claimedB._yay.repositoryId });
		refill_manage_rate_limit();
		const reclaimedA = await asPublisherA.mutation(api.plugins.claim_repository, {
			repositoryUrl: "https://github.com/bonobo/media-plugin",
		});
		if (reclaimedA._nay) {
			throw new Error(reclaimedA._nay.message);
		}
		const restoredA = await asPublisherA.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId: reclaimedA._yay.repositoryId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-publisher-a-restored" }],
			deleteNames: [],
		});
		if (restoredA._nay) {
			throw new Error(restoredA._nay.message);
		}
		const resolved = await t.mutation(internal.plugins.get_secret_for_runtime, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			installationId: installed._yay.installationId,
			name: "OPENAI_API_KEY",
		});
		if (!resolved) {
			throw new Error("Expected the original publisher secret after reclaim");
		}
		expect(await t.action(internal.plugins.decrypt_secret_for_runtime, { resolved })).toEqual({
			_yay: "sk-publisher-a-restored",
		});
	});

	test("does not serve secrets from unrelated repositories", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		// Another publisher's claim on a different repository holds the same secret name.
		const otherUserId = await create_publisher_user(t);
		const otherRepositoryId = await insert_claimed_repository(t, {
			ownerUserId: otherUserId,
			owner: "gorilla",
			repo: "other-plugin",
		});
		const savedOther = await t
			.withIdentity(user_identity(otherUserId))
			.mutation(api.plugins.save_publisher_repository_secrets, {
				repositoryId: otherRepositoryId,
				secrets: [{ name: "OPENAI_API_KEY", value: "sk-unrelated-secret" }],
				deleteNames: [],
			});
		if (savedOther._nay) {
			throw new Error(savedOther._nay.message);
		}

		const resolved = await t.mutation(internal.plugins.get_secret_for_runtime, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			installationId: installed._yay.installationId,
			name: "OPENAI_API_KEY",
		});
		expect(resolved).toBeNull();
	});

	test("one save deletes publisher secrets, and the freed slots count toward the cap", async () => {
		const t = test_convex();
		const ownerUserId = await create_publisher_user(t);
		const repositoryId = await insert_claimed_repository(t, { ownerUserId });
		const asOwner = t.withIdentity(user_identity(ownerUserId));
		await t.run(async (ctx) => {
			for (let index = 0; index < 64; index++) {
				await ctx.db.insert("plugins_publisher_repository_secrets", {
					ownerUserId,
					repositoryId,
					name: `SECRET_${index}`,
					ciphertext: new ArrayBuffer(1),
					nonce: new ArrayBuffer(12),
					valuePreview: "configured",
					updatedAt: Date.now(),
				});
			}
		});

		// The repository is full, so the new secret fits only because the same save deletes one.
		const saved = await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId,
			secrets: [{ name: "NEW_SECRET", value: "new" }],
			deleteNames: ["SECRET_0"],
		});
		expect(saved).toEqual({ _yay: { count: 1 } });

		const names = (await asOwner.query(api.plugins.list_publisher_repository_secrets, { repositoryId })).map(
			(secret) => secret.name,
		);
		expect(names).toHaveLength(64);
		expect(names).toContain("NEW_SECRET");
		expect(names).not.toContain("SECRET_0");
	});

	test("removing a repository claim deletes its secrets", async () => {
		const t = test_convex();
		const ownerUserId = await create_publisher_user(t);
		const repositoryId = await insert_claimed_repository(t, { ownerUserId });
		const otherRepositoryId = await insert_claimed_repository(t, { ownerUserId, repo: "other-plugin" });
		const asOwner = t.withIdentity(user_identity(ownerUserId));

		const saved = await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-publisher-secret" }],
			deleteNames: [],
		});
		if (saved._nay) {
			throw new Error(saved._nay.message);
		}
		const savedOther = await asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId: otherRepositoryId,
			secrets: [{ name: "MODAL_TOKEN", value: "modal-secret" }],
			deleteNames: [],
		});
		if (savedOther._nay) {
			throw new Error(savedOther._nay.message);
		}

		refill_manage_rate_limit();
		const removed = await asOwner.mutation(api.plugins.remove_repository, { repositoryId });
		expect(removed).toEqual({ _yay: null });

		const secrets = await t.run((ctx) =>
			ctx.db
				.query("plugins_publisher_repository_secrets")
				.withIndex("by_ownerUser", (q) => q.eq("ownerUserId", ownerUserId))
				.take(10),
		);
		expect(secrets.map((secret) => ({ name: secret.name, repositoryId: secret.repositoryId }))).toEqual([
			{ name: "MODAL_TOKEN", repositoryId: otherRepositoryId },
		]);
	});
});

describe("plugins get_installation_health", () => {
	// plugins_manage is a token bucket with capacity 2; refill a token before each extra write.
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function refill_manage_rate_limit() {
		vi.advanceTimersByTime(60_000);
	}

	async function install_plugin_for_health(
		t: ReturnType<typeof test_convex>,
		args: { secrets?: Array<{ name: string; description: string; optional: boolean }> } = {},
	) {
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId, secrets: args.secrets });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		return {
			membership,
			asOwner,
			repositoryId: registered.repositoryId,
			installationId: installed._yay.installationId,
		};
	}

	test("reports each declared required secret without a value and recovers once it is set", async () => {
		const t = test_convex();
		const fixture = await install_plugin_for_health(t, {
			secrets: [
				{ name: "OPENAI_API_KEY", description: "OpenAI key used for transcription.", optional: false },
				{ name: "WEBHOOK_TOKEN", description: "", optional: true },
			],
		});

		// Only the required secret is an issue; the optional one and the capability notice stay out.
		const missing = await fixture.asOwner.query(api.plugins.get_installation_health, {
			membershipId: fixture.membership.membershipId,
			pluginName: "media",
		});
		expect(missing).toEqual({
			issues: [{ kind: "missing_secret", name: "OPENAI_API_KEY", description: "OpenAI key used for transcription." }],
		});

		refill_manage_rate_limit();
		const saved = await fixture.asOwner.mutation(api.plugins.save_installation_secrets, {
			membershipId: fixture.membership.membershipId,
			installationId: fixture.installationId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-health-secret" }],
			deleteNames: [],
		});
		if (saved._nay) {
			throw new Error(saved._nay.message);
		}

		const healthy = await fixture.asOwner.query(api.plugins.get_installation_health, {
			membershipId: fixture.membership.membershipId,
			pluginName: "media",
		});
		expect(healthy).toEqual({ issues: [] });
		expect(JSON.stringify(healthy)).not.toContain("sk-health-secret");
	});

	test("counts a publisher default only while the repository is claimed by the version creator", async () => {
		const t = test_convex();
		const fixture = await install_plugin_for_health(t, {
			secrets: [{ name: "OPENAI_API_KEY", description: "", optional: false }],
		});

		refill_manage_rate_limit();
		const saved = await fixture.asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId: fixture.repositoryId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-publisher-default" }],
			deleteNames: [],
		});
		if (saved._nay) {
			throw new Error(saved._nay.message);
		}
		expect(
			await fixture.asOwner.query(api.plugins.get_installation_health, {
				membershipId: fixture.membership.membershipId,
				pluginName: "media",
			}),
		).toEqual({ issues: [] });

		// Someone else re-claims the repository URL: the runtime read would return null now, so
		// health must report the secret as missing again.
		await t.run(async (ctx) => {
			const claimerUserId = await ctx.db.insert("users", { clerkUserId: null });
			await ctx.db.patch("plugins_publisher_repositories", fixture.repositoryId, { ownerUserId: claimerUserId });
		});
		expect(
			await fixture.asOwner.query(api.plugins.get_installation_health, {
				membershipId: fixture.membership.membershipId,
				pluginName: "media",
			}),
		).toEqual({
			issues: [{ kind: "missing_secret", name: "OPENAI_API_KEY", description: "" }],
		});
	});

	test("evaluates the installed version's manifest, not the latest published one", async () => {
		const t = test_convex();
		const fixture = await install_plugin_for_health(t);

		// A newer version declares a required secret, but the workspace still runs the old one.
		await register_media_plugin({
			t,
			userId: fixture.membership.userId,
			version: "0.2.0",
			artifactHash: `sha256:${"c".repeat(64)}`,
			secrets: [{ name: "OPENAI_API_KEY", description: "", optional: false }],
		});

		const health = await fixture.asOwner.query(api.plugins.get_installation_health, {
			membershipId: fixture.membership.membershipId,
			pluginName: "media",
		});
		expect(health).toEqual({ issues: [{ kind: "secrets_capability_unconfigured" }] });
	});

	test("keys the capability notice to installation-tier rows only", async () => {
		const t = test_convex();
		const fixture = await install_plugin_for_health(t);

		// A publisher-tier row must not clear the notice: that would tell a workspace manager
		// whether the publisher keeps secrets on this repository.
		refill_manage_rate_limit();
		const publisherSaved = await fixture.asOwner.mutation(api.plugins.save_publisher_repository_secrets, {
			repositoryId: fixture.repositoryId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-publisher-default" }],
			deleteNames: [],
		});
		if (publisherSaved._nay) {
			throw new Error(publisherSaved._nay.message);
		}
		expect(
			await fixture.asOwner.query(api.plugins.get_installation_health, {
				membershipId: fixture.membership.membershipId,
				pluginName: "media",
			}),
		).toEqual({ issues: [{ kind: "secrets_capability_unconfigured" }] });

		refill_manage_rate_limit();
		const installationSaved = await fixture.asOwner.mutation(api.plugins.save_installation_secrets, {
			membershipId: fixture.membership.membershipId,
			installationId: fixture.installationId,
			secrets: [{ name: "OPENAI_API_KEY", value: "sk-workspace-secret" }],
			deleteNames: [],
		});
		if (installationSaved._nay) {
			throw new Error(installationSaved._nay.message);
		}
		expect(
			await fixture.asOwner.query(api.plugins.get_installation_health, {
				membershipId: fixture.membership.membershipId,
				pluginName: "media",
			}),
		).toEqual({ issues: [] });
	});

	test("stays healthy for a version that declares only optional secrets", async () => {
		const t = test_convex();
		const fixture = await install_plugin_for_health(t, {
			secrets: [{ name: "WEBHOOK_TOKEN", description: "", optional: true }],
		});

		// Declaring secrets, even all-optional ones, also keeps the capability notice out.
		expect(
			await fixture.asOwner.query(api.plugins.get_installation_health, {
				membershipId: fixture.membership.membershipId,
				pluginName: "media",
			}),
		).toEqual({ issues: [] });
	});

	test("flags an installation whose last five finished runs all failed", async () => {
		const t = test_convex();
		const fixture = await install_plugin_for_health(t, {
			secrets: [{ name: "WEBHOOK_TOKEN", description: "", optional: true }],
		});
		const upload = await fixture.asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: fixture.membership.membershipId,
			parentId: "root",
			filename: "photo.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		const uploadedFile = upload._yay;

		const installation = await t.run((ctx) => ctx.db.get("plugins_workspace_installations", fixture.installationId));
		if (!installation) {
			throw new Error("Expected installation");
		}
		const installedVersionId = installation.pluginVersionId;
		const acceptedCapabilities = installation.acceptedCapabilities;
		let nextUpdatedAt = Date.now();
		function insert_run(args: { status: "queued" | "running" | "succeeded" | "failed"; errorMessage?: string }) {
			nextUpdatedAt += 1000;
			const updatedAt = nextUpdatedAt;
			return t.run(async (ctx) =>
				insert_personal_plugin_run(ctx, {
					serviceAccountId: (await ctx.db.get("plugins_workspace_installations", fixture.installationId))!
						.serviceAccountId,
					organizationId: fixture.membership.organizationId,
					workspaceId: fixture.membership.workspaceId,
					assetId: uploadedFile.assetId,
					fileNodeId: uploadedFile.nodeId,
					actorUserId: fixture.membership.userId,
					installationId: fixture.installationId,
					pluginVersionId: installedVersionId,
					event: "files.upload.completed",
					eventId: `plugin:health-run-${updatedAt}`,
					status: args.status,
					acceptedCapabilities,
					deadlineAt: updatedAt + 30 * 60 * 1000,
					apiCallCount: 0,
					outputWriteCount: 0,
					errorMessage: args.errorMessage ?? null,
					updatedAt,
				}),
			);
		}

		for (let i = 0; i < 4; i++) {
			await insert_run({ status: "failed", errorMessage: "earlier failure" });
		}
		await insert_run({ status: "failed", errorMessage: "missing WEBHOOK_TOKEN" });
		// Queued and running rows are not finished runs, so they must not dilute the window.
		await insert_run({ status: "queued" });
		expect(
			await fixture.asOwner.query(api.plugins.get_installation_health, {
				membershipId: fixture.membership.membershipId,
				pluginName: "media",
			}),
		).toEqual({
			issues: [{ kind: "recent_runs_failing", failedCount: 5, latestErrorMessage: "missing WEBHOOK_TOKEN" }],
		});

		// One new success breaks the streak.
		await insert_run({ status: "succeeded" });
		expect(
			await fixture.asOwner.query(api.plugins.get_installation_health, {
				membershipId: fixture.membership.membershipId,
				pluginName: "media",
			}),
		).toEqual({ issues: [] });
	});

	test("refuses non-managers, forged memberships, signed-out callers, and unknown plugins", async () => {
		const t = test_convex();
		const fixture = await install_plugin_for_health(t, {
			secrets: [{ name: "OPENAI_API_KEY", description: "", optional: false }],
		});

		const memberUserId = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: null });
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await ctx.db.insert("access_control_role_assignments", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				userId,
				role: "member",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			});
			return userId;
		});
		const memberMembershipId = await t.run(async (ctx) => {
			const member = await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_workspace_user_active", (q) =>
					q.eq("workspaceId", fixture.membership.workspaceId).eq("userId", memberUserId).eq("active", true),
				)
				.first();
			if (!member) {
				throw new Error("Expected member membership");
			}
			return member._id;
		});

		// A member without installation management access gets nothing.
		const asMember = t.withIdentity(user_identity(memberUserId));
		expect(
			await asMember.query(api.plugins.get_installation_health, {
				membershipId: memberMembershipId,
				pluginName: "media",
			}),
		).toBeNull();

		// A forged membershipId belonging to another user gets nothing.
		expect(
			await asMember.query(api.plugins.get_installation_health, {
				membershipId: fixture.membership.membershipId,
				pluginName: "media",
			}),
		).toBeNull();

		// Signed-out callers get the normal auth refusal.
		await expect(
			t.query(api.plugins.get_installation_health, {
				membershipId: fixture.membership.membershipId,
				pluginName: "media",
			}),
		).rejects.toThrow("Unauthenticated");

		// A plugin that is not installed in this workspace gets nothing.
		expect(
			await fixture.asOwner.query(api.plugins.get_installation_health, {
				membershipId: fixture.membership.membershipId,
				pluginName: "not-installed",
			}),
		).toBeNull();
	});
});

describe("plugins get_installation_storage_usage", () => {
	// These callers are not owners. Exact management grants must let them read the totals.
	async function seed_member_with_role(
		t: ReturnType<typeof test_convex>,
		args: {
			organizationId: Id<"organizations">;
			workspaceId: Id<"organizations_workspaces">;
			creatorUserId: Id<"users">;
			clerkUserId: string;
			permissions: access_control_Permission[];
		},
	) {
		return await t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: args.clerkUserId });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: now,
				displayName: "",
				sortDisplayName: "",
			});
			const roleId = await ctx.db.insert("access_control_roles", {
				organizationId: args.organizationId,
				name: args.clerkUserId,
				normalizedName: args.clerkUserId,
				description: "",
				permissions: args.permissions,
				createdBy: args.creatorUserId,
				createdAt: now,
				updatedAt: now,
			});
			await ctx.db.insert("access_control_role_assignments", {
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				userId,
				role: roleId,
				createdAt: now,
				updatedAt: now,
			});
			return { userId, membershipId };
		});
	}

	test("reports the installation's stored bytes to a manager and refuses everyone else", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const installed = await t.withIdentity(user_identity(membership.userId)).mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		// The accounting doc a real write would leave behind. This query reads the counters, not the
		// documents, so seeding the doc is what the query actually consumes.
		await t.run(async (ctx) => {
			await ctx.db.insert("plugins_data_usage", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installed._yay.installationId,
				pluginName: "media",
				usedBytes: 4242,
				reservedBytes: 1000,
				usedDocuments: 3,
				reservedDocuments: 2,
				tombstoneDocuments: 1,
				collectionNames: ["meetings", "notes"],
				updatedAt: Date.now(),
			});
		});

		const manager = await seed_member_with_role(t, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			creatorUserId: membership.userId,
			clerkUserId: "storage-manager",
			permissions: ["workspace.members.manage"],
		});
		expect(
			(
				await t.withIdentity(user_identity(membership.userId)).mutation(api.plugins_access.update_installation_access, {
					membershipId: membership.membershipId,
					installationId: installed._yay.installationId,
					mode: "selected",
					principals: [{ kind: "user", userId: manager.userId }],
				})
			)._nay,
		).toBeUndefined();
		expect(
			await t.withIdentity(user_identity(manager.userId)).query(api.plugins.get_installation_storage_usage, {
				membershipId: manager.membershipId,
				installationId: installed._yay.installationId,
			}),
		).toEqual({
			usedBytes: 4242,
			documents: 3,
			liveReservations: 2,
			tombstones: 1,
			collectionNames: ["meetings", "notes"],
		});

		// Reading a workspace is not managing its plugins. The share docs carry user ids, and the
		// counters say how much each installation is holding, so this stays behind the manage gate.
		const reader = await seed_member_with_role(t, {
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			creatorUserId: membership.userId,
			clerkUserId: "storage-reader",
			permissions: ["content.read"],
		});
		expect(
			await t.withIdentity(user_identity(reader.userId)).query(api.plugins.get_installation_storage_usage, {
				membershipId: reader.membershipId,
				installationId: installed._yay.installationId,
			}),
		).toBeNull();

		// A manager of another installation cannot read this workspace's totals.
		// The positive control below proves that person's own management grant is live.
		const foreign = await t.run((ctx) =>
			test_mocks_fill_db_with.membership(ctx, {
				organizationName: "other-organization",
				workspaceName: "other-workspace",
			}),
		);
		const foreignManager = await seed_member_with_role(t, {
			organizationId: foreign.organizationId,
			workspaceId: foreign.workspaceId,
			creatorUserId: foreign.userId,
			clerkUserId: "storage-foreign-manager",
			permissions: ["workspace.members.manage"],
		});
		const asForeignOwner = t.withIdentity(user_identity(foreign.userId));
		const foreignInstalled = await asForeignOwner.mutation(api.plugins.install_version, {
			membershipId: foreign.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (foreignInstalled._nay) throw new Error(foreignInstalled._nay.message);
		expect(
			(
				await asForeignOwner.mutation(api.plugins_access.update_installation_access, {
					membershipId: foreign.membershipId,
					installationId: foreignInstalled._yay.installationId,
					mode: "selected",
					principals: [{ kind: "user", userId: foreignManager.userId }],
				})
			)._nay,
		).toBeUndefined();
		expect(
			await t.withIdentity(user_identity(foreignManager.userId)).query(api.plugins.get_installation_storage_usage, {
				membershipId: foreignManager.membershipId,
				installationId: foreignInstalled._yay.installationId,
			}),
		).not.toBeNull();
		expect(
			await t.withIdentity(user_identity(foreignManager.userId)).query(api.plugins.get_installation_storage_usage, {
				membershipId: foreignManager.membershipId,
				installationId: installed._yay.installationId,
			}),
		).toBeNull();
	});
});

describe("plugins update_installation_configuration", () => {
	// plugins_manage is a token bucket with capacity 2; refill a token before each extra write.
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function refill_manage_rate_limit() {
		vi.advanceTimersByTime(60_000);
	}

	test("stores null and rejects edits when a plugin does not declare configuration", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId, configurable: false });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		expect(
			await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installed._yay.installationId)),
		).toMatchObject({ configurationYaml: null });
		expect(
			await asOwner.mutation(api.plugins.update_installation_configuration, {
				membershipId: membership.membershipId,
				installationId: installed._yay.installationId,
				configurationYaml: "pluginSetting: true",
			}),
		).toEqual({ _nay: { message: "Plugin does not declare configuration" } });
	});

	test("preserves configuration while upgrading the version and handlers", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		const defaultInstallation = await t.run((ctx) =>
			ctx.db.get("plugins_workspace_installations", installed._yay.installationId),
		);
		expect(defaultInstallation).toMatchObject({
			configurationYaml: "triggers:\n  files.upload.completed:\n    folders:\n      - /\n",
		});

		const configurationYaml = [
			"triggers:",
			"  files.upload.completed:",
			"    folders:",
			"      - /meetings",
			"      - /customer-calls",
		].join("\n");
		const updated = await asOwner.mutation(api.plugins.update_installation_configuration, {
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			configurationYaml,
		});
		expect(updated).toEqual({ _yay: null });
		expect(
			await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installed._yay.installationId)),
		).toMatchObject({
			configurationYaml,
			updatedBy: membership.userId,
		});

		const upgraded = await register_media_plugin({
			t,
			userId: membership.userId,
			version: "0.2.0",
			contentTypes: ["application/pdf"],
			artifactHash: `sha256:${"d".repeat(64)}`,
			sourceCommitSha: "abcdefabcdefabcdefabcdefabcdefabcdefabcd",
		});
		refill_manage_rate_limit();
		const upgradedInstallation = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: upgraded.pluginVersionId,
			...media_plugin_consent,
		});
		if (upgradedInstallation._nay) {
			throw new Error(upgradedInstallation._nay.message);
		}
		expect(upgradedInstallation._yay.installationId).toBe(installed._yay.installationId);
		expect(
			await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installed._yay.installationId)),
		).toMatchObject({
			pluginVersionId: upgraded.pluginVersionId,
			configurationYaml,
		});
		const handlers = await t.run((ctx) =>
			ctx.db
				.query("plugins_workspace_event_handlers")
				.withIndex("by_installation", (q) => q.eq("installationId", installed._yay.installationId))
				.collect(),
		);
		expect(handlers).toMatchObject([
			{
				pluginVersionId: upgraded.pluginVersionId,
				contentType: "application/pdf",
			},
		]);
	});

	test("rejects invalid YAML and unauthorized callers without changing the stored configuration", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		const invalid = await asOwner.mutation(api.plugins.update_installation_configuration, {
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			configurationYaml: "triggers: []",
		});
		expect(invalid).toMatchObject({ _nay: { message: expect.any(String) } });

		const unauthenticated = await t.mutation(api.plugins.update_installation_configuration, {
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			configurationYaml: "triggers: []",
		});
		expect(unauthenticated).toEqual({ _nay: { message: "Unauthenticated" } });

		const strangerUserId = await t.run((ctx) => ctx.db.insert("users", { clerkUserId: null }));
		const unauthorized = await t
			.withIdentity(user_identity(strangerUserId))
			.mutation(api.plugins.update_installation_configuration, {
				membershipId: membership.membershipId,
				installationId: installed._yay.installationId,
				configurationYaml: "triggers: []",
			});
		expect(unauthorized).toEqual({ _nay: { message: "Unauthorized" } });

		expect(
			await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installed._yay.installationId)),
		).toMatchObject({
			configurationYaml: "triggers:\n  files.upload.completed:\n    folders:\n      - /\n",
		});
	});

	test("rejects another workspace installation and a member without plugin management permission", async () => {
		const t = test_convex();
		const membershipA = await t.run((ctx) =>
			test_mocks_fill_db_with.membership(ctx, {
				organizationName: "config-org-a",
				workspaceName: "config-space-a",
			}),
		);
		const membershipB = await t.run((ctx) =>
			test_mocks_fill_db_with.membership(ctx, {
				organizationName: "config-org-b",
				workspaceName: "config-space-b",
			}),
		);
		const registered = await register_media_plugin({ t, userId: membershipA.userId });
		const asOwnerA = t.withIdentity(user_identity(membershipA.userId));
		const asOwnerB = t.withIdentity(user_identity(membershipB.userId));
		const installedA = await asOwnerA.mutation(api.plugins.install_version, {
			membershipId: membershipA.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		const installedB = await asOwnerB.mutation(api.plugins.install_version, {
			membershipId: membershipB.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
		});
		if (installedA._nay || installedB._nay) {
			throw new Error(installedA._nay?.message ?? installedB._nay?.message);
		}

		const configurationYaml = ["triggers:", "  files.upload.completed:", "    folders:", "      - /meetings"].join(
			"\n",
		);
		const wrongWorkspace = await asOwnerA.mutation(api.plugins.update_installation_configuration, {
			membershipId: membershipA.membershipId,
			installationId: installedB._yay.installationId,
			configurationYaml,
		});
		expect(wrongWorkspace).toEqual({ _nay: { message: "Not found" } });

		const member = await t.run(async (ctx) => {
			const userId = await ctx.db.insert("users", { clerkUserId: null });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: membershipA.organizationId,
				workspaceId: membershipA.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: Date.now(),
				displayName: "",
				sortDisplayName: "",
			});
			await ctx.db.insert("access_control_role_assignments", {
				organizationId: membershipA.organizationId,
				workspaceId: membershipA.workspaceId,
				userId,
				role: "member",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			});
			return { userId, membershipId };
		});
		const permissionDenied = await t
			.withIdentity(user_identity(member.userId))
			.mutation(api.plugins.update_installation_configuration, {
				membershipId: member.membershipId,
				installationId: installedA._yay.installationId,
				configurationYaml,
			});
		expect(permissionDenied).toEqual({ _nay: { message: "Permission denied" } });

		const [installationA, installationB] = await t.run(async (ctx) =>
			Promise.all([
				ctx.db.get("plugins_workspace_installations", installedA._yay.installationId),
				ctx.db.get("plugins_workspace_installations", installedB._yay.installationId),
			]),
		);
		expect(installationA).toMatchObject({
			configurationYaml: "triggers:\n  files.upload.completed:\n    folders:\n      - /\n",
		});
		expect(installationB).toMatchObject({
			configurationYaml: "triggers:\n  files.upload.completed:\n    folders:\n      - /\n",
		});
	});
});

describe("plugins outbound origins consent", () => {
	// plugins_manage is a token bucket with capacity 2; refill a token before each extra write.
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function refill_manage_rate_limit() {
		vi.advanceTimersByTime(60_000);
	}

	test("rejects installs whose consent does not exactly cover the declared surface", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({
			t,
			userId: membership.userId,
			outboundOrigins: ["https://api.openai.com"],
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));

		const partialCapabilities = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			acceptedCapabilities: ["plugin.secrets.read"],
			acceptedOutboundOrigins: ["https://api.openai.com"],
			acceptedUiOutboundOrigins: [],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
		});
		expect(partialCapabilities).toEqual({
			_nay: { message: "Install must accept exactly the capabilities the plugin declares" },
		});

		const missingOrigin = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
			acceptedOutboundOrigins: [],
			acceptedUiOutboundOrigins: [],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
		});
		expect(missingOrigin).toEqual({
			_nay: { message: "Install must accept exactly the outbound origins the plugin declares" },
		});

		refill_manage_rate_limit();
		const excessOrigin = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
			acceptedOutboundOrigins: ["https://api.openai.com", "https://example.com"],
			acceptedUiOutboundOrigins: [],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
		});
		expect(excessOrigin).toEqual({
			_nay: { message: "Install must accept exactly the outbound origins the plugin declares" },
		});

		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
			acceptedOutboundOrigins: ["https://api.openai.com"],
			acceptedUiOutboundOrigins: [],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const installation = await t.run((ctx) =>
			ctx.db.get("plugins_workspace_installations", installed._yay.installationId),
		);
		expect(installation?.acceptedOutboundOrigins).toEqual(["https://api.openai.com"]);
		expect(typeof installation?.outboundOriginsAcceptedAt).toBe("number");
	});

	test("rejects an install that does not accept exactly the declared UI outbound origins", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({
			t,
			userId: membership.userId,
			capabilities: ["plugin.secrets.read", "ui.outbound.fetch"],
			uiOutboundOrigins: ["https://council.example.com"],
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const consent = {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			acceptedCapabilities: ["plugin.secrets.read", "ui.outbound.fetch"] as plugins_Capability[],
			acceptedOutboundOrigins: [],
		};

		// Accepting the backend surface is not consent for the UI frames: an installer who says nothing
		// about UI origins must not end up with a page or file view that may call one.
		const missingOrigin = await asOwner.mutation(api.plugins.install_version, {
			...consent,
			acceptedUiOutboundOrigins: [],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
		});
		expect(missingOrigin).toEqual({
			_nay: { message: "Install must accept exactly the UI outbound origins the plugin declares" },
		});

		refill_manage_rate_limit();
		const excessOrigin = await asOwner.mutation(api.plugins.install_version, {
			...consent,
			acceptedUiOutboundOrigins: ["https://council.example.com", "https://elsewhere.example.com"],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
		});
		expect(excessOrigin).toEqual({
			_nay: { message: "Install must accept exactly the UI outbound origins the plugin declares" },
		});

		// Nothing was installed by either refusal.
		expect(await t.run((ctx) => ctx.db.query("plugins_workspace_installations").collect())).toHaveLength(0);

		refill_manage_rate_limit();
		const installed = await asOwner.mutation(api.plugins.install_version, {
			...consent,
			acceptedUiOutboundOrigins: ["https://council.example.com"],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const installation = await t.run((ctx) =>
			ctx.db.get("plugins_workspace_installations", installed._yay.installationId),
		);
		expect(installation?.acceptedUiOutboundOrigins).toEqual(["https://council.example.com"]);
	});

	test("requires fresh consent only when an upgrade adds outbound origins", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const first = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: first.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		const upgraded = await register_media_plugin({
			t,
			userId: membership.userId,
			version: "0.2.0",
			outboundOrigins: ["https://api.openai.com"],
		});
		const staleConsent = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: upgraded.pluginVersionId,
			...media_plugin_consent,
		});
		expect(staleConsent).toEqual({
			_nay: { message: "Install must accept exactly the outbound origins the plugin declares" },
		});

		refill_manage_rate_limit();
		const freshConsent = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: upgraded.pluginVersionId,
			...media_plugin_consent,
			acceptedOutboundOrigins: ["https://api.openai.com"],
			acceptedUiOutboundOrigins: [],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
		});
		if (freshConsent._nay) {
			throw new Error(freshConsent._nay.message);
		}
		expect(freshConsent._yay.installationId).toBe(installed._yay.installationId);

		refill_manage_rate_limit();
		const unchanged = await register_media_plugin({
			t,
			userId: membership.userId,
			version: "0.3.0",
			outboundOrigins: ["https://api.openai.com"],
		});
		const sameConsent = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: unchanged.pluginVersionId,
			...media_plugin_consent,
			acceptedOutboundOrigins: ["https://api.openai.com"],
			acceptedUiOutboundOrigins: [],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
		});
		if (sameConsent._nay) {
			throw new Error(sameConsent._nay.message);
		}
		const installation = await t.run((ctx) =>
			ctx.db.get("plugins_workspace_installations", installed._yay.installationId),
		);
		expect(installation?.pluginVersionId).toBe(unchanged.pluginVersionId);
		expect(installation?.acceptedOutboundOrigins).toEqual(["https://api.openai.com"]);
	});

	test("sends the runner exactly the consented outbound origins", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({
			t,
			userId: membership.userId,
			outboundOrigins: ["https://api.openai.com", "https://transformer.example.com"],
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
			acceptedOutboundOrigins: ["https://api.openai.com", "https://transformer.example.com"],
			acceptedUiOutboundOrigins: [],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "allowlist.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await t.run((ctx) => ctx.db.patch("files_r2_assets", upload._yay.assetId, { r2Key: "uploads/allowlist.png" }));
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) => {
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			return await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: installation.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:allowlist-test",
				status: "queued",
				acceptedCapabilities: installation.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			});
		});
		vi.mocked(fetch).mockImplementation(async () =>
			runner_success_response({ kind: "event", runId, pluginStatus: 500, elapsedMs: 12, output: "" }),
		);

		await t.action(internal.plugins_runtime.execute_upload_completed_event_run, { runId });

		const runnerCall = vi
			.mocked(fetch)
			.mock.calls.find(([url]) => String(url).startsWith(process.env.PLUGIN_RUNNER_URL ?? ""));
		if (!runnerCall) {
			throw new Error("Expected a runner fetch call");
		}
		const body = JSON.parse(String(runnerCall[1]?.body)) as {
			outboundOrigins: string[];
			input: { configuration: unknown };
		};
		expect(body.outboundOrigins.toSorted()).toEqual(["https://api.openai.com", "https://transformer.example.com"]);
		expect(body.input.configuration).toEqual({
			triggers: { "files.upload.completed": { folders: ["/"] } },
		});
	});
});

describe("plugins mcp servers install", () => {
	// plugins_manage is a token bucket with capacity 2; refill a token before each extra write.
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function refill_manage_rate_limit() {
		vi.advanceTimersByTime(60_000);
	}

	function oauth_server(id: string, url: string): Doc<"plugins_versions">["mcpServers"][number] {
		return {
			id,
			title: id,
			transport: "http",
			url,
			headers: [],
			auth: { kind: "oauth", issuer: "https://auth.example.com", resource: null, scopes: ["read"] },
			tools: null,
		};
	}

	const mcp_capabilities: plugins_Capability[] = [
		"plugin.secrets.read",
		"outbound.fetch",
		"agent.mcp.connect",
		"agent.skills.contribute",
	];

	test("rejects installs whose MCP servers or skill names do not match the version", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const tracker = oauth_server("tracker", "https://mcp.example.com/mcp");
		const registered = await register_media_plugin({
			t,
			userId: membership.userId,
			capabilities: mcp_capabilities,
			mcpServers: [tracker],
			mcpServersFingerprint: "sha256:tracker-v1",
			skills: [{ name: "triage", path: "skills/triage/SKILL.md", description: "Sort new issues." }],
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const consent = {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
			acceptedCapabilities: mcp_capabilities,
		};

		const staleServers = await asOwner.mutation(api.plugins.install_version, {
			...consent,
			acceptedMcpServersFingerprint: "sha256:tracker-v0",
			acceptedSkillNames: ["triage"],
		});
		expect(staleServers).toEqual({
			_nay: { message: "Install must accept exactly the MCP servers the plugin declares" },
		});

		const missingSkill = await asOwner.mutation(api.plugins.install_version, {
			...consent,
			acceptedMcpServersFingerprint: "sha256:tracker-v1",
			acceptedSkillNames: [],
		});
		expect(missingSkill).toEqual({
			_nay: { message: "Install must accept exactly the skills the plugin declares" },
		});
		expect(await t.run((ctx) => ctx.db.query("plugins_workspace_installations").collect())).toEqual([]);
		expect(await t.run((ctx) => ctx.db.query("plugins_mcp_servers").collect())).toEqual([]);

		refill_manage_rate_limit();
		const installed = await asOwner.mutation(api.plugins.install_version, {
			...consent,
			acceptedMcpServersFingerprint: "sha256:tracker-v1",
			acceptedSkillNames: ["triage"],
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const installation = await t.run((ctx) =>
			ctx.db.get("plugins_workspace_installations", installed._yay.installationId),
		);
		expect(installation).toMatchObject({
			acceptedMcpServersFingerprint: "sha256:tracker-v1",
			acceptedSkillNames: ["triage"],
		});
		expect(await t.run((ctx) => ctx.db.query("plugins_mcp_servers").collect())).toEqual([
			expect.objectContaining({
				installationId: installed._yay.installationId,
				serverId: "tracker",
				toolPrefix: "tracker",
				destinationFingerprint: await plugins_mcp_destination_fingerprint(tracker),
				failures: 0,
				unhealthyUntil: null,
			}),
		]);
	});

	test("gives servers with the same id in one workspace different tool prefixes", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const servers = [
			oauth_server("github", "https://mcp.github.example.com/mcp"),
			oauth_server("abcdefghijklmnopqrst", "https://long.example.com/mcp"),
		];
		const asOwner = t.withIdentity(user_identity(membership.userId));
		for (const name of ["media", "media-alt"]) {
			const registered = await register_media_plugin({
				t,
				userId: membership.userId,
				name,
				capabilities: mcp_capabilities,
				mcpServers: servers,
			});
			const installed = await asOwner.mutation(api.plugins.install_version, {
				membershipId: membership.membershipId,
				pluginVersionId: registered.pluginVersionId,
				...media_plugin_consent,
				acceptedCapabilities: mcp_capabilities,
			});
			if (installed._nay) {
				throw new Error(installed._nay.message);
			}
		}

		const rows = await t.run((ctx) => ctx.db.query("plugins_mcp_servers").collect());
		// The id is cut to 17 characters before the suffix, so the prefix stays at 20 characters.
		expect(rows.map((row) => row.toolPrefix).toSorted()).toEqual([
			"abcdefghijklmnopq-2",
			"abcdefghijklmnopqrst",
			"github",
			"github-2",
		]);
	});

	test("an upgrade that moves a server needs a new accept and deletes the grants for it", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const docs = oauth_server("docs", "https://docs.example.com/mcp");
		const first = await register_media_plugin({
			t,
			userId: membership.userId,
			capabilities: mcp_capabilities,
			mcpServers: [oauth_server("tracker", "https://mcp.example.com/mcp"), docs],
			mcpServersFingerprint: "sha256:v1",
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: first.pluginVersionId,
			...media_plugin_consent,
			acceptedCapabilities: mcp_capabilities,
			acceptedMcpServersFingerprint: "sha256:v1",
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const installationId = installed._yay.installationId;
		const rowsBefore = await t.run((ctx) => ctx.db.query("plugins_mcp_servers").collect());
		const docsGrantId = await t.run(async (ctx) => {
			await test_mocks_fill_db_with.mcp_oauth_grant(ctx, {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				userId: membership.userId,
				target: { kind: "plugin", installationId, serverId: "tracker" },
			});
			return await test_mocks_fill_db_with.mcp_oauth_grant(ctx, {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				userId: membership.userId,
				target: { kind: "plugin", installationId, serverId: "docs" },
			});
		});

		refill_manage_rate_limit();
		const movedTracker = oauth_server("tracker", "https://mcp.example.com/v2/mcp");
		const upgraded = await register_media_plugin({
			t,
			userId: membership.userId,
			version: "0.2.0",
			capabilities: mcp_capabilities,
			mcpServers: [movedTracker, docs],
			mcpServersFingerprint: "sha256:v2",
		});
		const staleConsent = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: upgraded.pluginVersionId,
			...media_plugin_consent,
			acceptedCapabilities: mcp_capabilities,
			acceptedMcpServersFingerprint: "sha256:v1",
		});
		expect(staleConsent).toEqual({
			_nay: { message: "Install must accept exactly the MCP servers the plugin declares" },
		});

		refill_manage_rate_limit();
		const freshConsent = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: upgraded.pluginVersionId,
			...media_plugin_consent,
			acceptedCapabilities: mcp_capabilities,
			acceptedMcpServersFingerprint: "sha256:v2",
		});
		if (freshConsent._nay) {
			throw new Error(freshConsent._nay.message);
		}
		await t.finishAllScheduledFunctions(() => vi.runAllTimers());

		// The rows are updated in place, so the tool prefixes stay the same.
		const rowsAfter = await t.run((ctx) => ctx.db.query("plugins_mcp_servers").collect());
		expect(rowsAfter.map((row) => ({ _id: row._id, toolPrefix: row.toolPrefix }))).toEqual(
			rowsBefore.map((row) => ({ _id: row._id, toolPrefix: row.toolPrefix })),
		);
		expect(rowsAfter.find((row) => row.serverId === "tracker")?.destinationFingerprint).toBe(
			await plugins_mcp_destination_fingerprint(movedTracker),
		);
		// Only the moved server's grant is gone. The grant for the unchanged server stays.
		expect(
			(await t.run((ctx) => ctx.db.query("plugins_mcp_oauth_grants").collect())).map((grant) => grant._id),
		).toEqual([docsGrantId]);
		// `revoke_one` ran once for the deleted grant's token, then deleted its revocation doc.
		expect(await t.run((ctx) => ctx.db.query("plugins_mcp_oauth_revocations").collect())).toEqual([]);
		const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
		expect(scheduled.filter((task) => task.name.endsWith("revoke_one"))).toHaveLength(1);
	});

	test("the status query shows the policy and the caller's own sign-in, never a token", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({
			t,
			userId: membership.userId,
			capabilities: mcp_capabilities,
			mcpServers: [oauth_server("tracker", "https://mcp.example.com/mcp")],
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			...media_plugin_consent,
			acceptedCapabilities: mcp_capabilities,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const installationId = installed._yay.installationId;
		const other = await t.run((ctx) =>
			test_mocks_fill_db_with.membership(ctx, { organizationName: "personal", workspaceName: "home" }),
		);
		const readStatus = () =>
			asOwner.query(api.plugins_mcp.get_installation_mcp_status, {
				membershipId: membership.membershipId,
				installationId,
			});

		// Another member's grant must not show as the caller's sign-in.
		await t.run((ctx) =>
			test_mocks_fill_db_with.mcp_oauth_grant(ctx, {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				userId: other.userId,
				target: { kind: "plugin", installationId, serverId: "tracker" },
			}),
		);
		expect(await readStatus()).toMatchObject([{ serverId: "tracker", connection: null }]);

		await t.run((ctx) =>
			test_mocks_fill_db_with.mcp_oauth_grant(ctx, {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				userId: membership.userId,
				target: { kind: "plugin", installationId, serverId: "tracker" },
				connectedAt: 2,
			}),
		);
		const status = await readStatus();
		expect(status).toEqual([
			{
				serverId: "tracker",
				health: "healthy",
				policy: "allowed",
				connection: { status: "connected", scopes: ["read"], authorizationHost: "auth.example.com", connectedAt: 2 },
			},
		]);
		expect(JSON.stringify(status)).not.toMatch(/token/i);

		// A stricter policy keeps the grant but marks the server blocked.
		await t.run(async (ctx) => {
			const policy = await ctx.db
				.query("organizations_integration_policies")
				.withIndex("by_organization", (q) => q.eq("organizationId", membership.organizationId))
				.first();
			await ctx.db.patch("organizations_integration_policies", policy!._id, {
				plugins: { mode: "allowlist", allowlist: [] },
			});
		});
		expect(await readStatus()).toMatchObject([{ serverId: "tracker", policy: "blocked" }]);
	});
});

describe("plugins manifest limits", () => {
	function manifest_file(index: number, overrides: Record<string, unknown> = {}) {
		return {
			path: `dist/file-${index}.js`,
			sha256: `sha256:${"a".repeat(64)}`,
			bytes: 1,
			contentType: "application/javascript",
			...overrides,
		};
	}

	function manifest_page(index: number, overrides: Record<string, unknown> = {}) {
		return { id: `page-${index}`, title: `Page ${index}`, entry: "dist/ui/index.html", ...overrides };
	}

	function manifest_json(overrides: { files?: unknown[]; pages?: unknown[]; capabilities?: string[] } = {}) {
		return {
			schemaVersion: 1,
			name: "media",
			displayName: "Media",
			version: "0.1.0",
			description: "Image and video markdown generation",
			compatibility: { bonoboPluginRuntime: "1" },
			events: [{ type: "files.upload.completed", contentTypes: ["image/png"] }],
			capabilities: overrides.capabilities ?? ["plugin.secrets.read"],
			outboundOrigins: [],
			uiOutboundOrigins: [],
			files: overrides.files ?? [manifest_file(0)],
			...(overrides.pages ? { pages: overrides.pages } : {}),
		};
	}

	const html_file = manifest_file(99, { path: "dist/ui/index.html", contentType: "text/html" });

	test("accepts 64 listed files and rejects 65", () => {
		const files = (count: number) => Array.from({ length: count }, (_, index) => manifest_file(index));
		expect(plugins_validate_manifest(manifest_json({ files: files(64) }))).toMatchObject({ _yay: expect.any(Object) });
		expect(plugins_validate_manifest(manifest_json({ files: files(65) }))).toMatchObject({
			_nay: { message: expect.any(String) },
		});
	});

	test("accepts a 512-char file path and rejects 513", () => {
		const path_of = (length: number) => `dist/${"a".repeat(length - "dist/".length)}`;
		expect(
			plugins_validate_manifest(manifest_json({ files: [manifest_file(0, { path: path_of(512) })] })),
		).toMatchObject({ _yay: expect.any(Object) });
		expect(
			plugins_validate_manifest(manifest_json({ files: [manifest_file(0, { path: path_of(513) })] })),
		).toMatchObject({ _nay: { message: expect.any(String) } });
	});

	test("accepts a 255-char content type and rejects 256", () => {
		expect(
			plugins_validate_manifest(manifest_json({ files: [manifest_file(0, { contentType: "a".repeat(255) })] })),
		).toMatchObject({ _yay: expect.any(Object) });
		expect(
			plugins_validate_manifest(manifest_json({ files: [manifest_file(0, { contentType: "a".repeat(256) })] })),
		).toMatchObject({ _nay: { message: expect.any(String) } });
	});

	test("accepts 1000000 declared bytes per file and rejects 1000001", () => {
		expect(plugins_validate_manifest(manifest_json({ files: [manifest_file(0, { bytes: 1_000_000 })] }))).toMatchObject(
			{
				_yay: expect.any(Object),
			},
		);
		expect(plugins_validate_manifest(manifest_json({ files: [manifest_file(0, { bytes: 1_000_001 })] }))).toMatchObject(
			{
				_nay: { message: expect.any(String) },
			},
		);
	});

	test("accepts exactly 16 MiB of declared artifact bytes and rejects one more byte", () => {
		const files_summing_to = (target: number) => {
			const files: Array<Record<string, unknown>> = [];
			let remaining = target;
			for (let index = 0; remaining > 0; index += 1) {
				const bytes = Math.min(remaining, 900_000);
				files.push(manifest_file(index, { bytes }));
				remaining -= bytes;
			}
			return files;
		};
		expect(plugins_validate_manifest(manifest_json({ files: files_summing_to(16 * 1024 * 1024) }))).toMatchObject({
			_yay: expect.any(Object),
		});
		expect(plugins_validate_manifest(manifest_json({ files: files_summing_to(16 * 1024 * 1024 + 1) }))).toEqual({
			_nay: { message: "Plugin manifest declares more than 16 MiB of artifact bytes" },
		});
	});

	test("accepts 16 pages and rejects 17", () => {
		const pages = (count: number) => Array.from({ length: count }, (_, index) => manifest_page(index));
		expect(plugins_validate_manifest(manifest_json({ files: [html_file], pages: pages(16) }))).toMatchObject({
			_yay: expect.any(Object),
		});
		expect(plugins_validate_manifest(manifest_json({ files: [html_file], pages: pages(17) }))).toMatchObject({
			_nay: { message: expect.any(String) },
		});
	});

	test("accepts 8 nav items and rejects 9", () => {
		const pages = (navCount: number) =>
			Array.from({ length: 16 }, (_, index) =>
				manifest_page(index, index < navCount ? { navItem: { label: `Nav ${index}` } } : {}),
			);
		expect(plugins_validate_manifest(manifest_json({ files: [html_file], pages: pages(8) }))).toMatchObject({
			_yay: expect.any(Object),
		});
		expect(plugins_validate_manifest(manifest_json({ files: [html_file], pages: pages(9) }))).toEqual({
			_nay: { message: "Plugin manifest declares more than 8 nav items" },
		});
	});

	test("rejects duplicate capabilities", () => {
		expect(
			plugins_validate_manifest(manifest_json({ capabilities: ["plugin.secrets.read", "outbound.fetch"] })),
		).toMatchObject({ _yay: expect.any(Object) });
		expect(
			plugins_validate_manifest(manifest_json({ capabilities: ["plugin.secrets.read", "plugin.secrets.read"] })),
		).toEqual({ _nay: { message: 'Plugin manifest has duplicate capability "plugin.secrets.read"' } });
	});
});

describe("plugins metadata file doors", () => {
	beforeEach(() => {
		const objects = new Map<string, BodyInit>();
		vi.spyOn(R2.prototype, "generateUploadUrl").mockImplementation(async (key = "test-upload-key") => ({
			key,
			url: `https://r2.test/object?key=${encodeURIComponent(key)}`,
		}));
		vi.spyOn(R2.prototype, "getUrl").mockImplementation(
			async (key) => `https://r2.test/object?key=${encodeURIComponent(key)}`,
		);
		vi.mocked(fetch).mockImplementation(async (input, init) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
			if (url.origin !== "https://r2.test") return new Response(null, { status: 200 });
			const key = url.searchParams.get("key")!;
			if (init?.method === "PUT") {
				objects.set(key, init.body ?? "");
				return new Response(null);
			}
			const body = objects.get(key);
			return body === undefined
				? new Response(null, { status: 404 })
				: new Response(body, { headers: { ETag: '"saved-file"' } });
		});
	});
	const FILE_CAPABILITIES: plugins_Capability[] = [
		"plugin.backend.invoke",
		"workspace.files.write",
		"workspace.files.own-write",
		"workspace.files.manage-read-only",
	];

	async function install_file_doors_plugin(
		t: ReturnType<typeof test_convex>,
		capabilities: plugins_Capability[] = FILE_CAPABILITIES,
		selectWorkspace = true,
	) {
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({
			t,
			userId: membership.userId,
			name: "probe",
			displayName: "Probe",
			capabilities,
			configurable: false,
			endpoints: [{ id: "echo", path: "/echo", serialization: "installation" }],
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: registered.pluginVersionId,
			acceptedCapabilities: capabilities,
			acceptedOutboundOrigins: [],
			acceptedUiOutboundOrigins: [],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const installation = (await t.run((ctx) =>
			ctx.db.get("plugins_workspace_installations", installed._yay.installationId),
		))!;
		if (selectWorkspace) {
			await grant_plugin_file_access({
				t,
				userId: membership.userId,
				membershipId: membership.membershipId,
				installationId: installation._id,
				rootNodeId: null,
				level: "write",
			});
		}
		return {
			t,
			membership,
			asOwner,
			installationId: installed._yay.installationId,
			pluginVersionId: registered.pluginVersionId,
			serviceAccountId: (await t.run((ctx) =>
				ctx.db.get("plugins_workspace_installations", installed._yay.installationId),
			))!.serviceAccountId,
		};
	}

	async function grant_file_selection(
		fixture: Awaited<ReturnType<typeof install_file_doors_plugin>>,
		member: Awaited<ReturnType<typeof seed_file_member>>,
		nodeId: Id<"files_nodes">,
		level: "read" | "write" = "write",
	) {
		await reset_plugin_limit(fixture.t, member.userId);
		const consent = await grant_plugin_file_access({
			t: fixture.t,
			userId: member.userId,
			membershipId: member.membershipId,
			installationId: fixture.installationId,
			rootNodeId: nodeId,
			level,
		});
		await reset_plugin_limit(fixture.t, member.userId);
		return consent;
	}

	/**
	 * Start a live invoke run and mint the API token its file-door calls present.
	 */
	async function start_file_invoke_run(args: {
		t: ReturnType<typeof test_convex>;
		fixture: Awaited<ReturnType<typeof install_file_doors_plugin>>;
		/**
		 * The member who pressed the button. A run reads files with this person's eyes.
		 */
		userId?: Id<"users">;
		tokenSeed?: string;
		filePairId?: Id<"plugins_file_pairs">;
	}) {
		const { t, fixture } = args;
		const userId = args.userId ?? fixture.membership.userId;
		const member = await t.run((ctx) =>
			ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_workspace_user_active", (q) =>
					q.eq("workspaceId", fixture.membership.workspaceId).eq("userId", userId).eq("active", true),
				)
				.unique(),
		);
		if (!member) throw new Error("Expected active membership");
		if (args.userId && !args.filePairId) {
			await reset_plugin_limit(t, userId);
			await grant_plugin_file_access({
				t,
				userId,
				membershipId: member._id,
				installationId: fixture.installationId,
				rootNodeId: null,
				level: "write",
			});
			await reset_plugin_limit(t, userId);
		}
		const pair = await t.run(async (ctx) => {
			const installation = (await ctx.db.get("plugins_workspace_installations", fixture.installationId))!;
			return await plugins_file_grants_db_ensure_pair(ctx, {
				installation,
				membership: member,
				membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, member),
			});
		});
		const apiToken = `plr_${(args.tokenSeed ?? "d").repeat(64)}`;
		const serviceAccountId = (await t.run((ctx) =>
			ctx.db.get("plugins_workspace_installations", fixture.installationId),
		))!.serviceAccountId;
		const sessionId = await t.run((ctx) =>
			ctx.db.insert("plugins_ui_sessions", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				installationId: fixture.installationId,
				pluginVersionId: fixture.pluginVersionId,
				serviceAccountId,
				userId: args.userId ?? fixture.membership.userId,
				filePairId: args.filePairId ?? pair._id,
				tokenHash: "file-invoke-frame-hash",
				createdAt: Date.now(),
				expiresAt: Date.now() + 30 * 60_000,
			}),
		);
		const started = await t.mutation(internal.plugins_runtime.start_invoke_run, {
			sessionId,
			sessionTokenHash: "file-invoke-frame-hash",
			serviceAccountId,
			organizationId: fixture.membership.organizationId,
			workspaceId: fixture.membership.workspaceId,
			installationId: fixture.installationId,
			pluginVersionId: fixture.pluginVersionId,
			userId: args.userId ?? fixture.membership.userId,
			endpointId: "echo",
			callerSerializationKey: null,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		});
		if (started._nay) {
			throw new Error(started._nay.message);
		}
		return { apiToken, runId: started._yay.pluginRun._id };
	}

	async function door_call(args: { t: ReturnType<typeof test_convex>; path: string; apiToken: string; body: unknown }) {
		const { t, path, apiToken, body } = args;

		return await t.fetch(path, {
			method: "POST",
			headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	async function find_active_node(args: {
		t: ReturnType<typeof test_convex>;
		fixture: Awaited<ReturnType<typeof install_file_doors_plugin>>;
		path: string;
	}) {
		const { t, fixture, path } = args;

		return await t.run(async (ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", fixture.membership.organizationId)
						.eq("workspaceId", fixture.membership.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", path)
						.eq("archiveOperationId", null),
				)
				.first(),
		);
	}

	async function seed_member_folder(args: {
		t: ReturnType<typeof test_convex>;
		fixture: Awaited<ReturnType<typeof install_file_doors_plugin>>;
		name: string;
	}) {
		const { t, fixture, name } = args;

		return await t.run(async (ctx) => {
			const now = Date.now();
			return await ctx.db.insert("files_nodes", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				parentId: files_ROOT_ID,
				name,
				sortName: files_sort_text_key(name),
				path: `/${name}`,
				treePath: `/${name}/`,
				pathDepth: 1,
				kind: "folder",
				lowercaseExtension: null,
				createdBy: fixture.membership.userId,
				updatedBy: fixture.membership.userId,
				updatedAt: now,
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
				archiveOperationId: null,
				contentType: null,
			});
		});
	}

	async function seed_file_member(
		t: ReturnType<typeof test_convex>,
		fixture: Awaited<ReturnType<typeof install_file_doors_plugin>>,
	) {
		const member = await t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: "file-door-member" });
			const membershipId = await ctx.db.insert("organizations_workspaces_users", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: now,
				displayName: "",
				sortDisplayName: "",
			});
			await ctx.db.insert("access_control_role_assignments", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				userId,
				role: "member",
				createdAt: now,
				updatedAt: now,
			});
			return { userId, membershipId };
		});
		return { ...member, asUser: t.withIdentity(user_identity(member.userId)) };
	}

	test("the folder ensure labels each new folder once and refuses an unlabelled occupant", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const run = await start_file_invoke_run({ t, fixture });

		const ensured = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: {
				path: "/probe/output",
			},
		});
		expect(ensured.status).toBe(200);
		const ensuredBody = (await ensured.json()) as { nodeId: string; path: string; created: boolean };
		expect(ensuredBody).toEqual({ nodeId: expect.any(String), path: "/probe/output", created: true });

		// Every new folder gets editable metadata, including the root.
		const root = await find_active_node({ t, fixture, path: "/probe" });
		const output = await find_active_node({ t, fixture, path: "/probe/output" });
		for (const node of [root, output]) {
			expect(node).toMatchObject({ kind: "folder" });
			expect(
				await fixture.asOwner.query(api.files_metadata.get_entries, {
					membershipId: fixture.membership.membershipId,
					fileNodeId: node!._id,
				}),
			).toEqual([
				{ key: "source", value: "plugin" },
				{ key: "plugin-name", value: "probe" },
			]);
		}
		expect(String(output!._id)).toBe(ensuredBody.nodeId);

		const replay = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: {
				path: "/probe/output",
			},
		});
		expect(replay.status).toBe(200);
		expect(await replay.json()).toEqual({ nodeId: ensuredBody.nodeId, path: "/probe/output", created: false });

		// A member's folder on the path is a conflict the plugin resolves by picking another name.
		await seed_member_folder({ t, fixture, name: "member-zone" });
		const occupied = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: {
				path: "/member-zone/sub",
			},
		});
		expect(occupied.status).toBe(409);
		expect(await occupied.json()).toEqual({
			message: "This path is used by an item without this plugin's label",
			errorCode: "conflict",
		});

		// Every door call consumed and settled one plugin call.
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", run.runId))
				.collect(),
		);
		expect(calls.map((call) => call.status)).toEqual(["succeeded", "succeeded", "failed"]);
	});

	test.each([
		["both grants", "/a/b/new", 200],
		["both grants", "/a/b/new/deeper", 200],
		["no actor grant", "/a/b/new", 403],
		["no personal grant", "/a/b/new", 403],
	] as const)("the folder ensure uses the deepest stored scope with %s at %s", async (access, path, expectedStatus) => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const ownerRun = await start_file_invoke_run({ t, fixture });
		const member = await seed_file_member(t, fixture);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: ownerRun.apiToken,
					body: { path: "/a/b" },
				})
			).status,
		).toBe(200);
		const outer = (await find_active_node({ t, fixture, path: "/a" }))!;
		const parent = (await find_active_node({ t, fixture, path: "/a/b" }))!;
		// The caller gets access to the nested scope, but cannot read the outer folder.
		for (const nodeId of [outer._id, parent._id]) {
			expect(
				await fixture.asOwner.mutation(api.files_sharing.restrict_node, {
					membershipId: fixture.membership.membershipId,
					nodeId,
				}),
			).toEqual({ _yay: null });
		}
		expect(
			await fixture.asOwner.mutation(api.files_sharing.set_node_share_grant, {
				membershipId: fixture.membership.membershipId,
				nodeId: parent._id,
				principal: { kind: "user", userId: member.userId },
				level: "write",
			}),
		).toEqual({ _yay: null });
		if (access !== "no personal grant") {
			await grant_file_selection(fixture, member, parent._id);
		}
		if (access === "no actor grant") {
			expect(
				await fixture.asOwner.mutation(api.files_sharing.remove_node_share_grant, {
					membershipId: fixture.membership.membershipId,
					nodeId: parent._id,
					principal: { kind: "user", userId: member.userId },
				}),
			).toEqual({ _yay: null });
		}
		expect(
			await fixture.asOwner.mutation(api.files_metadata.set_entries, {
				membershipId: fixture.membership.membershipId,
				fileNodeId: outer._id,
				metadataYaml: "",
			}),
		).toEqual({ _yay: null });
		expect(
			await fixture.asOwner.mutation(api.files_metadata.set_entries, {
				membershipId: fixture.membership.membershipId,
				fileNodeId: parent._id,
				metadataYaml: "plugin-name: probe\nsource: member\nnote: keep",
			}),
		).toEqual({ _yay: null });
		await t.run(async (ctx) =>
			ctx.db.patch("activities", (await activities.activities_db_require_by_source_id(ctx, ownerRun.runId))._id, {
				status: "succeeded",
			}),
		);
		const run = await start_file_invoke_run({ t, fixture, userId: member.userId, tokenSeed: "e" });
		expect(
			await member.asUser.query(api.files_tree.get_file_node_for_membership, {
				membershipId: member.membershipId,
				fileNodeId: outer._id,
			}),
		).toBeNull();
		if (access !== "no actor grant") {
			expect(
				await member.asUser.query(api.files_tree.get_file_node_for_membership, {
					membershipId: member.membershipId,
					fileNodeId: parent._id,
				}),
			).toMatchObject({ _id: parent._id, canWrite: true });
		}
		const before = await t.run(async (ctx) => ({
			outer: await ctx.db.get("files_nodes", outer._id),
			parent: await ctx.db.get("files_nodes", parent._id),
			grants: await ctx.db.query("access_control_permission_grants").collect(),
		}));
		expect(before.parent).toMatchObject({ restrictedScopeNodeId: parent._id, isRestrictedScopeRoot: true });
		expect(before.outer).toMatchObject({ restrictedScopeNodeId: outer._id, isRestrictedScopeRoot: true });

		const ensured = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: { path },
		});
		expect(ensured.status, "ensure creates under the allowed deepest stored scope").toBe(expectedStatus);
		const created = await find_active_node({ t, fixture, path });
		if (expectedStatus === 200) {
			const firstCreated = (await find_active_node({ t, fixture, path: "/a/b/new" }))!;
			expect(firstCreated, "the child keeps the deepest folder's stored scope").toMatchObject({
				parentId: parent._id,
				name: "new",
				path: "/a/b/new",
				treePath: "/a/b/new/",
				pathDepth: 3,
				kind: "folder",
				createdBy: member.userId,
				restrictedScopeNodeId: parent._id,
				isRestrictedScopeRoot: false,
			});
			if (path === "/a/b/new/deeper") {
				expect(created).toMatchObject({
					parentId: firstCreated._id,
					name: "deeper",
					path,
					treePath: `${path}/`,
					pathDepth: 4,
					kind: "folder",
					createdBy: member.userId,
					restrictedScopeNodeId: parent._id,
					isRestrictedScopeRoot: false,
				});
			}
			expect(await ensured.json()).toEqual({ nodeId: created!._id, path, created: true });
			for (const nodeId of new Set([firstCreated._id, created!._id])) {
				expect(
					await fixture.asOwner.query(api.files_metadata.get_entries, {
						membershipId: fixture.membership.membershipId,
						fileNodeId: nodeId,
					}),
				).toEqual([
					{ key: "source", value: "plugin" },
					{ key: "plugin-name", value: "probe" },
				]);
			}
		} else {
			expect(created).toBeNull();
			expect(await ensured.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
		}
		expect(
			await t.run(async (ctx) => ({
				outer: await ctx.db.get("files_nodes", outer._id),
				parent: await ctx.db.get("files_nodes", parent._id),
				grants: await ctx.db.query("access_control_permission_grants").collect(),
			})),
		).toEqual(before);
		expect(
			await fixture.asOwner.query(api.files_metadata.get_entries, {
				membershipId: fixture.membership.membershipId,
				fileNodeId: parent._id,
			}),
		).toEqual([
			{ key: "plugin-name", value: "probe" },
			{ key: "source", value: "member" },
			{ key: "note", value: "keep" },
		]);
	});

	test.each([
		["source only", "source: plugin", true],
		["wrong string", "plugin-name: other", true],
		["different case", "plugin-name: Probe", true],
		["trailing space", 'plugin-name: "probe "', true],
		["number", "plugin-name: 42", true],
		["boolean", "plugin-name: true", true],
		["null", "plugin-name: null", false],
	] as const)("folder selection refuses %s metadata", async (_name, metadataYaml, valid) => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t, FILE_CAPABILITIES, false);
		const nodeId = await seed_member_folder({ t, fixture, name: "member-folder" });
		const consent = await grant_plugin_file_access({
			t,
			userId: fixture.membership.userId,
			membershipId: fixture.membership.membershipId,
			installationId: fixture.installationId,
			rootNodeId: nodeId,
			level: "write",
		});
		const run = await start_file_invoke_run({ t, fixture, filePairId: consent.pairId });
		const edited = await fixture.asOwner.mutation(api.files_metadata.set_entries, {
			membershipId: fixture.membership.membershipId,
			fileNodeId: nodeId,
			metadataYaml,
		});
		expect(edited._nay === undefined).toBe(valid);
		const before = await t.run((ctx) => ctx.db.get("files_nodes", nodeId));
		const refused = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: {
				path: "/member-folder/new",
			},
		});
		expect(refused.status).toBe(409);
		expect(await find_active_node({ t, fixture, path: "/member-folder/new" })).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("files_nodes", nodeId))).toEqual(before);
	});

	test("a member can opt a selected folder in using an exact plugin-name label", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t, FILE_CAPABILITIES, false);
		const nodeId = await seed_member_folder({ t, fixture, name: "member-folder" });
		const consent = await grant_plugin_file_access({
			t,
			userId: fixture.membership.userId,
			membershipId: fixture.membership.membershipId,
			installationId: fixture.installationId,
			rootNodeId: nodeId,
			level: "write",
		});
		const run = await start_file_invoke_run({ t, fixture, filePairId: consent.pairId });

		expect(
			await fixture.asOwner.mutation(api.files_metadata.set_entries, {
				membershipId: fixture.membership.membershipId,
				fileNodeId: nodeId,
				metadataYaml: "plugin-name: probe",
			}),
		).toEqual({ _yay: null });

		const ensured = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: {
				path: "/member-folder",
			},
		});
		expect(ensured.status).toBe(200);
		expect(await ensured.json()).toMatchObject({ nodeId, created: false });

		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: {
						path: "/member-folder/member-opted-in.md",
						content: "Allowed",
					},
				})
			).status,
		).toBe(200);

		expect(
			await fixture.asOwner.query(api.files_metadata.get_entries, {
				membershipId: fixture.membership.membershipId,
				fileNodeId: nodeId,
			}),
		).toEqual([{ key: "plugin-name", value: "probe" }]);
	});

	test("ensure preserves member metadata, unlocks, and sharing, then obeys a member relock", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const run = await start_file_invoke_run({ t, fixture });
		const member = await seed_file_member(t, fixture);

		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: {
						path: "/probe",
						access: { readOnly: true },
					},
				})
			).status,
		).toBe(200);

		const node = (await find_active_node({ t, fixture, path: "/probe" }))!;
		expect(
			await fixture.asOwner.mutation(api.files_nodes.read_only_set, {
				readOnly: false,
				membershipId: fixture.membership.membershipId,
				nodeId: node._id,
			}),
		).toEqual({ _yay: null });
		expect(
			await fixture.asOwner.mutation(api.files_metadata.set_entries, {
				membershipId: fixture.membership.membershipId,
				fileNodeId: node._id,
				metadataYaml: "plugin-name: probe\nsource: member\nnote: keep",
			}),
		).toEqual({ _yay: null });
		expect(
			await fixture.asOwner.mutation(api.files_sharing.set_node_share_grant, {
				membershipId: fixture.membership.membershipId,
				nodeId: node._id,
				principal: { kind: "user", userId: member.userId },
				level: "read",
			}),
		).toEqual({ _yay: null });

		const before = await t.run(async (ctx) => ({
			node: await ctx.db.get("files_nodes", node._id),
			grants: await ctx.db.query("access_control_permission_grants").collect(),
		}));

		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: {
						path: "/probe",
						access: { readOnly: true },
					},
				})
			).status,
		).toBe(200);

		expect(
			await t.run(async (ctx) => ({
				node: await ctx.db.get("files_nodes", node._id),
				grants: await ctx.db.query("access_control_permission_grants").collect(),
			})),
		).toEqual(before);
		expect(
			await fixture.asOwner.query(api.files_metadata.get_entries, {
				membershipId: fixture.membership.membershipId,
				fileNodeId: node._id,
			}),
		).toEqual([
			{ key: "plugin-name", value: "probe" },
			{ key: "source", value: "member" },
			{ key: "note", value: "keep" },
		]);

		expect(
			await fixture.asOwner.mutation(api.files_nodes.read_only_set, {
				readOnly: true,
				membershipId: fixture.membership.membershipId,
				nodeId: node._id,
			}),
		).toEqual({ _yay: null });
		const relocked = await find_active_node({ t, fixture, path: "/probe" });
		expect(relocked?.readOnly).toBe(true);

		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: {
						path: "/probe",
						access: { readOnly: false },
					},
				})
			).status,
		).toBe(409);
		expect(await find_active_node({ t, fixture, path: "/probe" })).toEqual(relocked);
	});

	test("the folder ensure locks a folder under the plugin's own locked root", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const run = await start_file_invoke_run({ t, fixture });

		// The shape every plugin with a locked root uses: lock the root, then build subfolders inside it.
		const root = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: {
				path: "/probe",
				access: { readOnly: true },
			},
		});
		expect(root.status).toBe(200);

		// Creating a direct child needs explicit force when its parent is Read-only.
		const nested = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: {
				path: "/probe/private",
				force: true,
				access: { readOnly: true },
			},
		});
		expect(nested.status).toBe(200);

		const scoped = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: {
				path: "/probe/private/channel-a",
				force: true,
				access: { readOnly: true },
			},
		});
		expect(scoped.status).toBe(200);

		const scopedNode = await find_active_node({ t, fixture, path: "/probe/private/channel-a" });
		const rootNode = await find_active_node({ t, fixture, path: "/probe" });
		const installation = await t.run((ctx) => ctx.db.get("plugins_workspace_installations", fixture.installationId));
		const pinnedRun = await t.run((ctx) => ctx.db.get("plugins_event_runs", run.runId));
		expect(pinnedRun?.serviceAccountId).toBe(installation?.serviceAccountId);
		expect(rootNode).toMatchObject({
			readOnly: true,
			readOnlyDecisionId: expect.any(String),
		});
		expect(scopedNode).toMatchObject({
			readOnly: true,
			readOnlyDecisionId: expect.any(String),
		});
	});

	test("an invoke run reads and lists workspace files through the public doors", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t, [...FILE_CAPABILITIES, "workspace.files.read"]);
		const run = await start_file_invoke_run({ t, fixture });

		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: { path: "/probe/tail.md", content: "# Tail\n" },
				})
			).status,
		).toBe(200);

		// An invoke run has no source file, so these reads prove the workspace.files.read consent
		// path: the run principal holds files:read and files:list, and both routes accept plugin_run.
		const read = await door_call({
			t,
			path: "/api/v1/files/read",
			apiToken: run.apiToken,
			body: { path: "/probe/tail.md" },
		});
		expect(read.status).toBe(200);
		expect(await read.text()).toBe("# Tail\n");

		const listed = await door_call({ t, path: "/api/v1/files/list", apiToken: run.apiToken, body: { path: "/probe" } });
		expect(listed.status).toBe(200);
		const listedBody = (await listed.json()) as { items: { path: string }[] };
		expect(listedBody.items.map((item) => item.path)).toContain("/probe/tail.md");
	});

	test("the read door settles the call slot it consumed, on both the found and the missing path", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t, [...FILE_CAPABILITIES, "workspace.files.read"]);
		const run = await start_file_invoke_run({ t, fixture });
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: { path: "/probe/tail.md", content: "# Tail\n" },
				})
			).status,
		).toBe(200);

		expect(
			(await door_call({ t, path: "/api/v1/files/read", apiToken: run.apiToken, body: { path: "/probe/tail.md" } }))
				.status,
		).toBe(200);
		expect(
			(await door_call({ t, path: "/api/v1/files/read", apiToken: run.apiToken, body: { path: "/probe/gone.md" } }))
				.status,
		).toBe(404);

		// Authorizing consumes one call slot per request. A run that ends with any call still
		// "started" is failed as "Plugin left API calls unfinished", even though every request here
		// answered, so the read door has to settle its own slot the way the write door does.
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", run.runId))
				.collect(),
		);
		expect(calls.map((call) => call.route)).toEqual([
			"/api/v1/files/plugin-folders/ensure",
			"/api/v1/files/write",
			"/api/v1/files/read",
			"/api/v1/files/read",
		]);
		expect(calls.map((call) => call.status)).toEqual(["succeeded", "succeeded", "succeeded", "failed"]);
	});

	test("the list door settles the call slot it consumed, on both the listed and the rejected path", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t, [...FILE_CAPABILITIES, "workspace.files.read"]);
		const run = await start_file_invoke_run({ t, fixture });
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);

		expect(
			(await door_call({ t, path: "/api/v1/files/list", apiToken: run.apiToken, body: { path: "/probe" } })).status,
		).toBe(200);
		expect(
			(await door_call({ t, path: "/api/v1/files/list", apiToken: run.apiToken, body: { path: "/probe", limit: 0 } }))
				.status,
		).toBe(400);
		expect(
			(await door_call({ t, path: "/api/v1/files/list", apiToken: run.apiToken, body: { path: "/missing" } })).status,
		).toBe(404);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: { path: "/probe/tail.md", content: "# Tail\n" },
				})
			).status,
		).toBe(200);
		const listFile = await door_call({
			t,
			path: "/api/v1/files/list",
			apiToken: run.apiToken,
			body: { path: "/probe/tail.md" },
		});
		expect([listFile.status, await listFile.json()]).toEqual([
			400,
			{ message: "Path must point to a folder: /probe/tail.md", errorCode: "invalid_input" },
		]);

		// Same slot accounting as the read door above. The list door admits plugin_run, so authorizing
		// consumes a slot here too, and the door owns settling it on the success path as well.
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", run.runId))
				.collect(),
		);
		expect(calls.map((call) => call.route)).toEqual([
			"/api/v1/files/plugin-folders/ensure",
			"/api/v1/files/list",
			"/api/v1/files/list",
			"/api/v1/files/list",
			"/api/v1/files/write",
			"/api/v1/files/list",
		]);
		expect(calls.map((call) => [call.status, call.errorCode])).toEqual([
			["succeeded", undefined],
			["succeeded", undefined],
			["failed", "invalid_input"],
			["failed", "not_found"],
			["succeeded", undefined],
			["failed", "invalid_input"],
		]);
	});

	test("the query door settles the call slot it consumed, on both the answered and the rejected path", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t, [...FILE_CAPABILITIES, "workspace.files.read"]);
		const run = await start_file_invoke_run({ t, fixture });
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);

		const query = (body: Record<string, unknown>) =>
			door_call({
				t,
				path: "/api/v1/files/query",
				apiToken: run.apiToken,
				body: { mode: "folder", field: "metadata.status", ...body },
			});
		expect((await query({ path: "/probe" })).status).toBe(200);
		expect((await query({ path: "/probe", match: { exists: true } })).status).toBe(200);
		expect((await query({ path: "/probe", match: { range: { gte: 1 } } })).status).toBe(400);
		expect((await query({ path: "/missing" })).status).toBe(404);

		// A run that ends with an open call fails as "Plugin left API calls unfinished". So the door
		// must settle its slot on every path.
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", run.runId))
				.collect(),
		);
		expect(calls.map((call) => [call.route, call.status, call.errorCode])).toEqual([
			["/api/v1/files/plugin-folders/ensure", "succeeded", undefined],
			["/api/v1/files/query", "succeeded", undefined],
			["/api/v1/files/query", "succeeded", undefined],
			["/api/v1/files/query", "failed", "invalid_input"],
			["/api/v1/files/query", "failed", "not_found"],
		]);
	});

	test("a run without workspace.files.read is refused the read doors it just wrote through", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const run = await start_file_invoke_run({ t, fixture });
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: { path: "/probe/tail.md", content: "# Tail\n" },
				})
			).status,
		).toBe(200);

		// The workspace never accepted workspace.files.read, so the resolver granted no files:read
		// and no files:list. Writing its own file is not the same consent as reading the workspace.
		for (const [route, body] of [
			["/api/v1/files/read", { path: "/probe/tail.md" }],
			["/api/v1/files/list", { path: "/probe" }],
			["/api/v1/files/query", { mode: "folder", path: "/probe", field: "metadata.status" }],
		] as const) {
			const refused = await door_call({ t, path: route, apiToken: run.apiToken, body });
			expect([route, refused.status]).toEqual([route, 403]);
			expect([route, await refused.json()]).toEqual([
				route,
				{ message: "Permission denied", errorCode: "permission_denied" },
			]);
		}
	});

	test("the removed bulk read route returns 404", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t, [...FILE_CAPABILITIES, "workspace.files.read"]);
		const run = await start_file_invoke_run({ t, fixture });
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: { path: "/probe/tail.md", content: "# Tail\n" },
				})
			).status,
		).toBe(200);
		expect(
			(await door_call({ t, path: "/api/v1/files/read", apiToken: run.apiToken, body: { path: "/probe/tail.md" } }))
				.status,
		).toBe(200);

		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/read-many",
					apiToken: run.apiToken,
					body: { paths: ["/probe/tail.md"] },
				})
			).status,
		).toBe(404);
	});

	test("a run reads with its actor's eyes, so a restricted folder stays locked", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t, [...FILE_CAPABILITIES, "workspace.files.read"]);

		// The owner's run writes a real file first. Without this control the outsider's refusals
		// below could just as well mean an empty workspace or a file with no content.
		const ownerRun = await start_file_invoke_run({ t, fixture });
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: ownerRun.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: ownerRun.apiToken,
					body: { path: "/probe/tail.md", content: "# Tail\n" },
				})
			).status,
		).toBe(200);
		const ownerRead = await door_call({
			t,
			path: "/api/v1/files/read",
			apiToken: ownerRun.apiToken,
			body: { path: "/probe/tail.md" },
		});
		expect(ownerRead.status).toBe(200);
		const ownerListed = await door_call({
			t,
			path: "/api/v1/files/list",
			apiToken: ownerRun.apiToken,
			body: { path: "/" },
		});
		expect(((await ownerListed.json()) as { items: { path: string }[] }).items.map((item) => item.path)).toContain(
			"/probe",
		);

		// Restrict the subtree the way `restrict_node` stamps it, then settle the run so the
		// installation lock frees for the second one.
		const probeRoot = await find_active_node({ t, fixture, path: "/probe" });
		const tailFile = await find_active_node({ t, fixture, path: "/probe/tail.md" });
		await t.run(async (ctx) => {
			await ctx.db.patch("files_nodes", probeRoot!._id, { restrictedScopeNodeId: probeRoot!._id });
			await ctx.db.patch("files_nodes", tailFile!._id, { restrictedScopeNodeId: probeRoot!._id });
			await ctx.db.patch("activities", (await activities.activities_db_require_by_source_id(ctx, ownerRun.runId))._id, {
				status: "succeeded",
			});
		});

		// A second member who was never let into that folder presses the plugin's button.
		const memberUserId = await t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: "file-doors-outsider" });
			await ctx.db.insert("organizations_workspaces_users", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				userId,
				active: true,
				pendingOrganizationRemoval: false,
				updatedAt: now,
				displayName: "",
				sortDisplayName: "",
			});
			await ctx.db.insert("access_control_role_assignments", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				userId,
				role: "member",
				createdAt: now,
				updatedAt: now,
			});
			return userId;
		});
		const outsiderRun = await start_file_invoke_run({ t, fixture, userId: memberUserId, tokenSeed: "e" });

		// Installing a plugin must not become a way around a restriction: the run sees exactly what
		// the member who invoked it sees, so it cannot open this folder or its files.
		const listed = await door_call({
			t,
			path: "/api/v1/files/list",
			apiToken: outsiderRun.apiToken,
			body: { path: "/" },
		});
		expect(listed.status).toBe(200);
		// The folder is listed, but locked.
		const listedBody = (await listed.json()) as { items: { path: string; locked: boolean }[] };
		expect(listedBody.items.find((item) => item.path === "/probe")?.locked).toBe(true);

		const read = await door_call({
			t,
			path: "/api/v1/files/read",
			apiToken: outsiderRun.apiToken,
			body: { path: "/probe/tail.md" },
		});
		expect(read.status).toBe(403);
		expect(await read.json()).toEqual({ message: "Permission denied: /probe/tail.md", errorCode: "permission_denied" });
	});

	test("invoke writes label every new node and require a matching target or folder", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const run = await start_file_invoke_run({ t, fixture });
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);

		const written = await door_call({
			t,
			path: "/api/v1/files/write",
			apiToken: run.apiToken,
			body: {
				path: "/probe/notes/data.md",
				content: "# Data\n",
			},
		});
		expect(written.status).toBe(200);

		// Each new folder needs its label for later writes below it.
		const notes = await find_active_node({ t, fixture, path: "/probe/notes" });
		const data = await find_active_node({ t, fixture, path: "/probe/notes/data.md" });
		expect(notes).toMatchObject({ kind: "folder" });
		expect(data).toMatchObject({ kind: "file" });
		for (const node of [notes, data]) {
			expect(
				await fixture.asOwner.query(api.files_metadata.get_entries, {
					membershipId: fixture.membership.membershipId,
					fileNodeId: node!._id,
				}),
			).toEqual([
				{ key: "source", value: "plugin" },
				{ key: "plugin-name", value: "probe" },
			]);
		}

		const sibling = await door_call({
			t,
			path: "/api/v1/files/write",
			apiToken: run.apiToken,
			body: {
				path: "/probe/notes/second.md",
				content: "# Second\n",
			},
		});
		expect(sibling.status).toBe(200);

		// A create needs a matching existing ancestor. Neither path below has one.
		await seed_member_folder({ t, fixture, name: "member-zone" });
		for (const path of ["/elsewhere/loose.md", "/member-zone/steal.md"]) {
			const refused = await door_call({
				t,
				path: "/api/v1/files/write",
				apiToken: run.apiToken,
				body: { path, content: "# No\n" },
			});
			expect(refused.status).toBe(403);
			expect(await refused.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
			expect(await find_active_node({ t, fixture, path })).toBeNull();
		}

		// The access option sets Read-only on the new file.
		const locked = await door_call({
			t,
			path: "/api/v1/files/write",
			apiToken: run.apiToken,
			body: {
				path: "/probe/locked.md",
				content: "# Locked\n",
				access: { readOnly: true },
			},
		});
		expect(locked.status).toBe(200);
		const lockedNode = await find_active_node({ t, fixture, path: "/probe/locked.md" });
		expect(lockedNode).toMatchObject({
			readOnly: true,
			readOnlyDecisionId: expect.any(String),
		});
	});

	test("an invoke write may add a file ref only to a file the plugin can read", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t, [...FILE_CAPABILITIES, "workspace.files.read"]);
		const run = await start_file_invoke_run({ t, fixture });
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);
		await test_finish_index_queue(t);
		const membershipId = fixture.membership.membershipId;
		const shared = await test_create_saved_text_file(t, { membershipId, path: "/shared/a.md", textContent: "a" });
		const sharedOther = await test_create_saved_text_file(t, { membershipId, path: "/shared/b.md", textContent: "b" });
		// The member can read this file. The plugin reaches the open workspace, not a restricted folder.
		const locked = await test_create_saved_text_file(t, { membershipId, path: "/locked/secret.md", textContent: "s" });
		expect(
			await fixture.asOwner.mutation(api.files_sharing.restrict_node, {
				membershipId,
				nodeId: (await find_active_node({ t, fixture, path: "/locked" }))!._id,
			}),
		).toEqual({ _yay: null });
		const write = (content: string) =>
			door_call({ t, path: "/api/v1/files/write", apiToken: run.apiToken, body: { path: "/probe/doc.md", content } });
		const read_doc = async () =>
			(
				await door_call({ t, path: "/api/v1/files/read", apiToken: run.apiToken, body: { path: "/probe/doc.md" } })
			).text();

		const kept = `![a](bonobo-file://${shared})\n`;
		expect((await write(kept)).status).toBe(200);

		// A locked file, a missing one, and an escaped ref all get the same refusal, and nothing is written.
		for (const src of [`bonobo-file://${locked}`, "bonobo-file://missing", `bonobo\\-file://${locked}`]) {
			const refused = await write(`${kept}\n![b](${src})\n`);
			expect(refused.status).toBe(403);
			expect(await refused.json()).toEqual({
				message: `This write adds a reference to a file this plugin cannot read: ${src.replace("\\", "")}`,
				errorCode: "file_reference_denied",
			});
		}
		// An `<image>` tag, which a browser reads as an image.
		expect((await write(`${kept}\nHello <image src="bonobo-file://${locked}"> there\n`)).status).toBe(403);
		expect(await read_doc()).toBe(kept);
		// A new file is refused at publish, after its upload. Its plugin call keeps the answer the caller got.
		const refusedCreate = await door_call({
			t,
			path: "/api/v1/files/write",
			apiToken: run.apiToken,
			body: { path: "/probe/new.md", content: `![b](bonobo-file://${locked})\n` },
		});
		expect(refusedCreate.status).toBe(403);
		expect(await find_active_node({ t, fixture, path: "/probe/new.md" })).toBeNull();
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", run.runId))
				.collect(),
		);
		expect(calls.at(-1)).toMatchObject({ status: "failed", responseStatus: 403, errorCode: "file_reference_denied" });
		// A ref inside a code block stays code text, also after the saved text is rebuilt from the document.
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: {
						path: "/probe/code.md",
						content: `\`\`\`\`\n\`\`\`\n![b](bonobo-file://${locked})\n\`\`\`\n\`\`\`\`\n`,
					},
				})
			).status,
		).toBe(200);

		// A ref the file already has stays, even after the plugin loses access to it. This file has no
		// document, so its old text is the saved text. Tests store no R2 objects to rebuild a document from.
		const write_plain = (content: string) =>
			door_call({
				t,
				path: "/api/v1/files/write",
				apiToken: run.apiToken,
				body: { path: "/probe/plain.md", content, nonCollaborative: true },
			});
		expect((await write_plain(kept)).status).toBe(200);
		expect(
			await fixture.asOwner.mutation(api.files_sharing.restrict_node, {
				membershipId,
				nodeId: (await find_active_node({ t, fixture, path: "/shared" }))!._id,
			}),
		).toEqual({ _yay: null });
		expect((await write_plain(`${kept}\nMore text.\n`)).status).toBe(200);
		expect((await write_plain(`${kept}\n![b](bonobo-file://${sharedOther})\n`)).status).toBe(403);

		// A write with too many new refs is refused before any check.
		const many = Array.from({ length: 51 }, (_, index) => `![x](bonobo-file://many${index})`).join("\n\n");
		const tooMany = await write(many);
		expect(tooMany.status).toBe(400);
		expect(await tooMany.json()).toEqual({
			message: "This write adds more than 50 new file references",
			errorCode: "file_reference_limit",
		});
	});

	test("the archive door keeps Read-only and retains a branch without the plugin label", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const run = await start_file_invoke_run({ t, fixture });
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);
		for (const [path, readOnly] of [
			["/probe/a/one.md", true],
			["/probe/a/two.md", false],
		] as const) {
			const written = await door_call({
				t,
				path: "/api/v1/files/write",
				apiToken: run.apiToken,
				body: {
					path,
					content: "# A\n",
					...(readOnly ? { access: { readOnly: true } } : {}),
				},
			});
			expect(written.status).toBe(200);
		}
		const lockedNode = await find_active_node({ t, fixture, path: "/probe/a/one.md" });
		expect(lockedNode).toMatchObject({
			readOnly: true,
			readOnlyDecisionId: expect.any(String),
		});

		const archived = await door_call({
			t,
			path: "/api/v1/files/plugin-archive",
			apiToken: run.apiToken,
			body: { path: "/probe/a", requestId: "archive-a", force: true },
		});
		expect(archived.status).toBe(200);
		expect(await archived.json()).toEqual({ requestId: "archive-a", archivedNodes: 3, complete: true, refused: [] });
		expect(await find_active_node({ t, fixture, path: "/probe/a" })).toBeNull();
		expect(await find_active_node({ t, fixture, path: "/probe/a/one.md" })).toBeNull();

		// Force keeps the flag and its decision, including through a later Restore.
		const afterArchive = await t.run(async (ctx) => ctx.db.get("files_nodes", lockedNode!._id));
		expect(afterArchive?.readOnly).toBe(true);
		expect(afterArchive?.readOnlyDecisionId).toBe(lockedNode?.readOnlyDecisionId);

		// A member's file stays, while the labelled sibling reaches Trash.
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: { path: "/probe/keep.md", content: "# K\n" },
				})
			).status,
		).toBe(200);
		const probeRoot = await find_active_node({ t, fixture, path: "/probe" });
		await test_run_with_flush(t, async (ctx) => {
			const now = Date.now();
			await ctx.db.insert("files_nodes", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				parentId: probeRoot!._id,
				name: "mine.md",
				sortName: files_sort_text_key("mine.md"),
				path: "/probe/mine.md",
				treePath: "/probe/mine.md",
				pathDepth: 2,
				kind: "file",
				contentType: "text/markdown;charset=utf-8",
				lowercaseExtension: "md",
				createdBy: fixture.membership.userId,
				updatedBy: fixture.membership.userId,
				updatedAt: now,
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
				archiveOperationId: null,
			});
		});
		const refused = await door_call({
			t,
			path: "/api/v1/files/plugin-archive",
			apiToken: run.apiToken,
			body: { path: "/probe", requestId: "archive-probe", force: true },
		});
		expect(refused.status).toBe(200);
		expect(await refused.json()).toMatchObject({ archivedNodes: 1, complete: false });
		expect(await find_active_node({ t, fixture, path: "/probe" })).not.toBeNull();
		expect(await find_active_node({ t, fixture, path: "/probe/keep.md" })).toBeNull();

		// A partial archive is a completed call with per-item refusals.
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", run.runId))
				.collect(),
		);
		expect(calls.map((call) => call.status)).toEqual([
			"succeeded",
			"succeeded",
			"succeeded",
			"succeeded",
			"succeeded",
			"succeeded",
		]);
	});

	test("the archive door ends the public link of a file inside the folder", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const run = await start_file_invoke_run({ t, fixture });
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: { path: "/probe/a/one.md", content: "# A\n" },
				})
			).status,
		).toBe(200);
		const fileNode = await find_active_node({ t, fixture, path: "/probe/a/one.md" });
		// Seeded directly, because only the archive matters here.
		await t.run((ctx) =>
			ctx.db.insert("files_share_links", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				nodeId: fileNode!._id,
				token: "0".repeat(64),
				restrictedScopeNodeId: null,
				createdBy: fixture.membership.userId,
				createdAt: Date.now(),
			}),
		);
		expect(await t.run((ctx) => ctx.db.query("files_share_links").collect())).toHaveLength(1);

		const archived = await door_call({
			t,
			path: "/api/v1/files/plugin-archive",
			apiToken: run.apiToken,
			body: { path: "/probe/a", requestId: "archive-link" },
		});
		expect(archived.status).toBe(200);
		expect(await t.run((ctx) => ctx.db.query("files_share_links").collect())).toEqual([]);
	});

	test("the access door changes plugin locks and a member can unlock them", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const run = await start_file_invoke_run({ t, fixture });
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: { path: "/probe/report.md", content: "# R\n" },
				})
			).status,
		).toBe(200);
		const reportNode = await find_active_node({ t, fixture, path: "/probe/report.md" });

		const lock = await door_call({
			t,
			path: "/api/v1/files/plugin-access/set",
			apiToken: run.apiToken,
			body: {
				path: "/probe/report.md",
				access: { readOnly: true },
			},
		});
		expect(lock.status).toBe(200);
		expect(await lock.json()).toEqual({ nodeId: String(reportNode!._id) });
		expect(await find_active_node({ t, fixture, path: "/probe/report.md" })).toMatchObject({
			readOnly: true,
			readOnlyDecisionId: expect.any(String),
		});

		// Anyone with Can edit can clear the flag through the ordinary Files control.
		expect(
			await fixture.asOwner.mutation(api.files_nodes.read_only_set, {
				readOnly: false,
				membershipId: fixture.membership.membershipId,
				nodeId: reportNode!._id,
			}),
		).toEqual({ _yay: null });

		const unlock = await door_call({
			t,
			path: "/api/v1/files/plugin-access/set",
			apiToken: run.apiToken,
			body: {
				path: "/probe/report.md",
				access: { readOnly: false },
			},
		});
		expect(unlock.status).toBe(200);
		expect(await find_active_node({ t, fixture, path: "/probe/report.md" })).toMatchObject({
			readOnly: false,
			readOnlyDecisionId: null,
		});

		// A folder's flag leaves existing child flags unchanged.
		const folderLock = await door_call({
			t,
			path: "/api/v1/files/plugin-access/set",
			apiToken: run.apiToken,
			body: {
				path: "/probe",
				access: { readOnly: true },
			},
		});
		expect(folderLock.status).toBe(200);
		expect(await find_active_node({ t, fixture, path: "/probe" })).toMatchObject({
			readOnly: true,
			readOnlyDecisionId: expect.any(String),
		});

		// Repeating true keeps the same decision.
		const folderBefore = (await find_active_node({ t, fixture, path: "/probe" }))!;
		expect(
			await fixture.asOwner.mutation(api.files_nodes.read_only_set, {
				readOnly: true,
				membershipId: fixture.membership.membershipId,
				nodeId: folderBefore._id,
			}),
		).toEqual({ _yay: null });
		const folderRelock = await door_call({
			t,
			path: "/api/v1/files/plugin-access/set",
			apiToken: run.apiToken,
			body: {
				path: "/probe",
				access: { readOnly: true },
			},
		});
		expect(folderRelock.status).toBe(200);
		expect(await find_active_node({ t, fixture, path: "/probe" })).toMatchObject({
			readOnly: true,
			readOnlyDecisionId: folderBefore.readOnlyDecisionId,
		});
		expect(await find_active_node({ t, fixture, path: "/probe/report.md" })).toMatchObject({
			readOnly: false,
			readOnlyDecisionId: null,
		});
		const throughLock = await door_call({
			t,
			path: "/api/v1/files/write",
			apiToken: run.apiToken,
			body: {
				path: "/probe/still-mine.md",
				content: "# Mine\n",
				force: true,
			},
		});
		expect(throughLock.status).toBe(200);

		// Not the plugin's node: refused without revealing more; an absent path answers not found.
		await seed_member_folder({ t, fixture, name: "member-zone" });
		const foreign = await door_call({
			t,
			path: "/api/v1/files/plugin-access/set",
			apiToken: run.apiToken,
			body: {
				path: "/member-zone",
				access: { readOnly: true },
			},
		});
		expect(foreign.status).toBe(403);
		expect(await foreign.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
		const absent = await door_call({
			t,
			path: "/api/v1/files/plugin-access/set",
			apiToken: run.apiToken,
			body: {
				path: "/probe/ghost.md",
				access: { readOnly: true },
			},
		});
		expect(absent.status).toBe(404);
		expect(await absent.json()).toEqual({ message: "Not found", errorCode: "not_found" });

		// Every door call above consumed and settled one plugin call, both refusals included.
		const calls = await t.run((ctx) =>
			ctx.db
				.query("plugins_event_run_calls")
				.withIndex("by_run_sequence", (q) => q.eq("runId", run.runId))
				.collect(),
		);
		expect(calls.map((call) => call.status)).toEqual([
			"succeeded",
			"succeeded",
			"succeeded",
			"succeeded",
			"succeeded",
			"succeeded",
			"succeeded",
			"failed",
			"failed",
		]);
	});

	test("touch creates an empty file inside the labelled area and refuses one outside it", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const run = await start_file_invoke_run({ t, fixture });
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);

		// Invoke touch checks the target or nearest existing ancestor, as `/api/v1/files/write` does.
		const inside = await door_call({
			t,
			path: "/api/v1/files/touch",
			apiToken: run.apiToken,
			body: { paths: ["/probe/empty.md"] },
		});
		expect(inside.status).toBe(200);
		expect(await find_active_node({ t, fixture, path: "/probe/empty.md" })).toMatchObject({ kind: "file" });

		// Touch labels each new node, so the later fill can match the file's own label.
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: { path: "/probe/empty.md", content: "# Filled\n" },
				})
			).status,
		).toBe(200);

		// A create at workspace root has no matching existing ancestor.
		const outside = await door_call({
			t,
			path: "/api/v1/files/touch",
			apiToken: run.apiToken,
			body: { paths: ["/loose.md"] },
		});
		expect(outside.status).toBe(403);
		expect(await outside.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });
		expect(await find_active_node({ t, fixture, path: "/loose.md" })).toBeNull();

		// An unlabeled member file is refused the same way. The route answers an already-existing file by
		// itself and never reaches the publish mutation, so the label check has to be asked there too.
		// Otherwise the status alone tells the plugin which paths exist anywhere in the workspace.
		await test_run_with_flush(t, async (ctx) => {
			const now = Date.now();
			await ctx.db.insert("files_nodes", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				parentId: files_ROOT_ID,
				name: "board-minutes.md",
				sortName: files_sort_text_key("board-minutes.md"),
				path: "/board-minutes.md",
				treePath: "/board-minutes.md",
				pathDepth: 1,
				kind: "file",
				contentType: "text/markdown;charset=utf-8",
				lowercaseExtension: "md",
				createdBy: fixture.membership.userId,
				updatedBy: fixture.membership.userId,
				updatedAt: now,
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
				archiveOperationId: null,
			});
		});
		const existing = await door_call({
			t,
			path: "/api/v1/files/touch",
			apiToken: run.apiToken,
			body: { paths: ["/board-minutes.md"] },
		});
		expect(existing.status).toBe(403);
		expect(await existing.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });

		// A plugin that locked its own folder still creates inside it, the same way the write door
		// lets it. Otherwise a machine-managed area could take writes but no touches.
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-access/set",
					apiToken: run.apiToken,
					body: {
						path: "/probe",
						access: { readOnly: true },
					},
				})
			).status,
		).toBe(200);
		const throughLock = await door_call({
			t,
			path: "/api/v1/files/touch",
			apiToken: run.apiToken,
			body: { paths: ["/probe/through-lock.md"], force: true },
		});
		expect(throughLock.status).toBe(200);
		expect(await find_active_node({ t, fixture, path: "/probe/through-lock.md" })).toMatchObject({ kind: "file" });
	});

	test("the access door locks an unrestricted node it may change", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const member = await seed_file_member(t, fixture);
		const nodeId = await seed_member_folder({ t, fixture, name: "member-folder" });
		expect(
			await member.asUser.mutation(api.files_metadata.set_entries, {
				membershipId: member.membershipId,
				fileNodeId: nodeId,
				metadataYaml: "plugin-name: probe",
			}),
		).toEqual({ _yay: null });
		const run = await start_file_invoke_run({ t, fixture, userId: member.userId });
		expect((await t.run((ctx) => ctx.db.get("files_nodes", nodeId)))?.readOnly).toBe(false);
		const locked = await door_call({
			t,
			path: "/api/v1/files/plugin-access/set",
			apiToken: run.apiToken,
			body: {
				path: "/member-folder",
				access: { readOnly: true },
			},
		});
		expect(locked.status).toBe(200);
		expect(await t.run((ctx) => ctx.db.get("files_nodes", nodeId))).toMatchObject({ readOnly: true });
	});

	test("the Read-only door requires live Can edit on the target folder", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const ownerRun = await start_file_invoke_run({ t, fixture });
		const member = await seed_file_member(t, fixture);

		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: ownerRun.apiToken,
					body: {
						path: "/probe",
					},
				})
			).status,
		).toBe(200);
		const root = (await find_active_node({ t, fixture, path: "/probe" }))!;

		expect(
			await fixture.asOwner.mutation(api.files_sharing.restrict_node, {
				membershipId: fixture.membership.membershipId,
				nodeId: root._id,
			}),
		).toEqual({ _yay: null });
		expect(
			await fixture.asOwner.mutation(api.files_sharing.set_node_share_grant, {
				membershipId: fixture.membership.membershipId,
				nodeId: root._id,
				principal: { kind: "user", userId: member.userId },
				level: "read",
			}),
		).toEqual({ _yay: null });
		await grant_file_selection(fixture, member, root._id, "read");

		await t.run(async (ctx) =>
			ctx.db.patch("activities", (await activities.activities_db_require_by_source_id(ctx, ownerRun.runId))._id, {
				status: "succeeded",
			}),
		);
		const run = await start_file_invoke_run({ t, fixture, userId: member.userId, tokenSeed: "e" });
		const before = await t.run((ctx) => ctx.db.get("files_nodes", root._id));

		const refused = await door_call({
			t,
			path: "/api/v1/files/plugin-access/set",
			apiToken: run.apiToken,
			body: {
				path: "/probe",
				access: { readOnly: true },
			},
		});
		expect(refused.status).toBe(403);
		expect(await t.run((ctx) => ctx.db.get("files_nodes", root._id))).toEqual(before);

		expect(
			await fixture.asOwner.mutation(api.files_sharing.set_node_share_grant, {
				membershipId: fixture.membership.membershipId,
				nodeId: root._id,
				principal: { kind: "user", userId: member.userId },
				level: "write",
			}),
		).toEqual({ _yay: null });
		await grant_file_selection(fixture, member, root._id);

		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-access/set",
					apiToken: run.apiToken,
					body: {
						path: "/probe",
						access: { readOnly: true },
					},
				})
			).status,
		).toBe(200);
	});

	// A folder's flag changes only the folder, so the member needs Can edit on the folder only, like the
	// Properties setter. A binding decides the readers of the whole folder, so it refuses a folder that holds
	// a restricted item.
	test("the access door locks a folder over a nested restricted folder", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const ownerRun = await start_file_invoke_run({ t, fixture });
		const member = await seed_file_member(t, fixture);

		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: ownerRun.apiToken,
					body: {
						path: "/probe/sub/nested",
					},
				})
			).status,
		).toBe(200);
		const root = (await find_active_node({ t, fixture, path: "/probe" }))!;
		const sub = (await find_active_node({ t, fixture, path: "/probe/sub" }))!;
		const nested = (await find_active_node({ t, fixture, path: "/probe/sub/nested" }))!;

		for (const [nodeId, level] of [
			[root._id, "manage"],
			[nested._id, "write"],
		] as const) {
			expect(
				await fixture.asOwner.mutation(api.files_sharing.restrict_node, {
					membershipId: fixture.membership.membershipId,
					nodeId,
				}),
			).toEqual({ _yay: null });
			expect(
				await fixture.asOwner.mutation(api.files_sharing.set_node_share_grant, {
					membershipId: fixture.membership.membershipId,
					nodeId,
					principal: { kind: "user", userId: member.userId },
					level,
				}),
			).toEqual({ _yay: null });
			await grant_file_selection(fixture, member, nodeId);
		}

		await t.run(async (ctx) =>
			ctx.db.patch("activities", (await activities.activities_db_require_by_source_id(ctx, ownerRun.runId))._id, {
				status: "succeeded",
			}),
		);
		const run = await start_file_invoke_run({ t, fixture, userId: member.userId, tokenSeed: "e" });
		const nestedBefore = await t.run(async (ctx) => ({
			node: await ctx.db.get("files_nodes", nested._id),
			grants: await ctx.db
				.query("access_control_permission_grants")
				.collect()
				.then((grants) => grants.filter((grant) => grant.resourceId === nested._id)),
		}));

		const response = await door_call({
			t,
			path: "/api/v1/files/plugin-access/set",
			apiToken: run.apiToken,
			body: {
				path: "/probe/sub",
				access: { readOnly: true },
			},
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ nodeId: sub._id });
		expect((await t.run((ctx) => ctx.db.get("files_nodes", sub._id)))?.readOnly).toBe(true);
		expect(
			await t.run(async (ctx) => ({
				node: await ctx.db.get("files_nodes", nested._id),
				grants: await ctx.db
					.query("access_control_permission_grants")
					.collect()
					.then((grants) => grants.filter((grant) => grant.resourceId === nested._id)),
			})),
		).toEqual(nestedBefore);
	});

	test("an outer member lock does not block nested plugin doors", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const run = await start_file_invoke_run({ t, fixture });

		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: {
						path: "/outer/plugin",
						access: { readOnly: true },
					},
				})
			).status,
		).toBe(200);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: {
						path: "/outer/plugin/file.md",
						content: "Keep",
						force: true,
					},
				})
			).status,
		).toBe(200);
		const outer = (await find_active_node({ t, fixture, path: "/outer" }))!;

		expect(
			await fixture.asOwner.mutation(api.files_nodes.read_only_set, {
				readOnly: true,
				membershipId: fixture.membership.membershipId,
				nodeId: outer._id,
			}),
		).toEqual({ _yay: null });

		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/outer/plugin", force: true },
				})
			).status,
		).toBe(200);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/outer/plugin/new", force: true },
				})
			).status,
		).toBe(200);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-access/set",
					apiToken: run.apiToken,
					body: {
						path: "/outer/plugin",
						access: { readOnly: false },
					},
				})
			).status,
		).toBe(200);

		// Creating beside the plugin folder still checks the locked parent.
		const refused = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: {
				path: "/outer/sibling",
			},
		});
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({ message: "This item is read-only.", errorCode: "read_only" });

		const archived = await door_call({
			t,
			path: "/api/v1/files/plugin-archive",
			apiToken: run.apiToken,
			body: { path: "/outer/plugin", requestId: "archive-plugin", force: true },
		});
		expect(archived.status).toBe(200);
	});

	test.each(["label", "permission", "lock"] as const)(
		"a descendant %s refusal keeps its branch; force keeps successful siblings",
		async (reason) => {
			const t = test_convex();
			const fixture = await install_file_doors_plugin(t);
			const ownerRun = await start_file_invoke_run({ t, fixture });

			expect(
				(
					await door_call({
						t,
						path: "/api/v1/files/plugin-folders/ensure",
						apiToken: ownerRun.apiToken,
						body: { path: "/probe" },
					})
				).status,
			).toBe(200);
			for (const [path, readOnly] of [
				["/probe/a.md", false],
				["/probe/z.md", false],
			] as const) {
				expect(
					(
						await door_call({
							t,
							path: "/api/v1/files/write",
							apiToken: ownerRun.apiToken,
							body: {
								path,
								content: "Keep",
								...(readOnly ? { access: { readOnly: true } } : {}),
							},
						})
					).status,
				).toBe(200);
			}
			// A file always follows its folder, so the permission case blocks a restricted folder.
			if (reason === "permission")
				expect(
					(
						await door_call({
							t,
							path: "/api/v1/files/plugin-folders/ensure",
							apiToken: ownerRun.apiToken,
							body: { path: "/probe/z" },
						})
					).status,
				).toBe(200);
			const blocked = (await find_active_node({
				t,
				fixture,
				path: reason === "permission" ? "/probe/z" : "/probe/z.md",
			}))!;

			let token = ownerRun.apiToken;
			if (reason === "label") {
				expect(
					await fixture.asOwner.mutation(api.files_metadata.set_entries, {
						membershipId: fixture.membership.membershipId,
						fileNodeId: blocked._id,
						metadataYaml: "source: plugin",
					}),
				).toEqual({ _yay: null });
			} else if (reason === "lock") {
				expect(
					await fixture.asOwner.mutation(api.files_nodes.read_only_set, {
						readOnly: true,
						membershipId: fixture.membership.membershipId,
						nodeId: blocked._id,
					}),
				).toEqual({ _yay: null });
			} else {
				const member = await seed_file_member(t, fixture);
				expect(
					await fixture.asOwner.mutation(api.files_sharing.restrict_node, {
						membershipId: fixture.membership.membershipId,
						nodeId: blocked._id,
					}),
				).toEqual({ _yay: null });
				expect(
					await fixture.asOwner.mutation(api.files_sharing.set_node_share_grant, {
						membershipId: fixture.membership.membershipId,
						nodeId: blocked._id,
						principal: { kind: "user", userId: member.userId },
						level: "read",
					}),
				).toEqual({ _yay: null });
				await t.run(async (ctx) =>
					ctx.db.patch("activities", (await activities.activities_db_require_by_source_id(ctx, ownerRun.runId))._id, {
						status: "succeeded",
					}),
				);
				token = (await start_file_invoke_run({ t, fixture, userId: member.userId, tokenSeed: "e" })).apiToken;
			}

			const before = await t.run((ctx) => ctx.db.get("files_nodes", blocked._id));
			const refused = await door_call({
				t,
				path: "/api/v1/files/plugin-archive",
				apiToken: token,
				body: { path: "/probe", requestId: "archive-partial", force: reason !== "lock" },
			});
			if (reason === "lock") {
				expect(refused.status).toBe(409);
				expect(await t.run((ctx) => ctx.db.get("files_nodes", blocked._id))).toEqual(before);
				expect(await find_active_node({ t, fixture, path: "/probe/a.md" })).not.toBeNull();
				return;
			}
			expect(refused.status).toBe(200);
			// The permission case also archives `/probe/z.md`, because only the folder `/probe/z` is blocked.
			expect(await refused.json()).toMatchObject({ archivedNodes: reason === "permission" ? 2 : 1, complete: false });
			expect(await t.run((ctx) => ctx.db.get("files_nodes", blocked._id))).toEqual(before);
			expect(await find_active_node({ t, fixture, path: "/probe/a.md" })).toBeNull();
			expect(await find_active_node({ t, fixture, path: "/probe" })).not.toBeNull();
		},
	);

	test("upload runs can update labelled siblings but cannot ensure, archive, or change access", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const run = await start_file_invoke_run({ t, fixture });

		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: {
						path: "/probe/source.md",
						content: "Source",
					},
				})
			).status,
		).toBe(200);
		const source = (await find_active_node({ t, fixture, path: "/probe/source.md" }))!;
		await t.run((ctx) =>
			ctx.db.patch("plugins_event_runs", run.runId, {
				event: "files.upload.completed",
				fileNodeId: source._id,
			}),
		);

		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: {
						path: "/probe/result.md",
						content: "First",
					},
				})
			).status,
		).toBe(200);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/write",
					apiToken: run.apiToken,
					body: {
						path: "/probe/result.md",
						content: "Second",
					},
				})
			).status,
		).toBe(200);
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/touch",
					apiToken: run.apiToken,
					body: {
						paths: ["/probe/result.md", "/probe/empty.md"],
					},
				})
			).status,
		).toBe(200);

		await drain_scheduled_work(t);
		const before = await t.run((ctx) => ctx.db.query("files_nodes").collect());

		for (const [route, body, status] of [
			["/api/v1/files/plugin-folders/ensure", { path: "/probe/new" }, 401],
			["/api/v1/files/plugin-archive", { path: "/probe/result.md" }, 403],
			["/api/v1/files/plugin-access/set", { path: "/probe/result.md", access: { readOnly: true } }, 403],
		] as const) {
			const refused = await door_call({ t, path: route, apiToken: run.apiToken, body });
			expect(refused.status, route).toBe(status);
			expect(await t.run((ctx) => ctx.db.query("files_nodes").collect())).toEqual(before);
		}
	});

	test("the doors refuse a non-invoke run, a finished run, and withdrawn consent", async () => {
		const t = test_convex();
		const fixture = await install_file_doors_plugin(t);
		const run = await start_file_invoke_run({ t, fixture });
		expect(
			(
				await door_call({
					t,
					path: "/api/v1/files/plugin-folders/ensure",
					apiToken: run.apiToken,
					body: { path: "/probe" },
				})
			).status,
		).toBe(200);

		// The plugin policy doors belong to invoke runs. A sourceless non-invoke run already loses the
		// write scope at resolve time.
		await t.run((ctx) => ctx.db.patch("plugins_event_runs", run.runId, { event: "files.upload.completed" }));
		const sourcelessRun = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: {
				path: "/probe/more",
			},
		});
		expect(sourcelessRun.status).toBe(403);
		expect(await sourcelessRun.json()).toEqual({ message: "Permission denied", errorCode: "permission_denied" });

		// An upload run with a source holds files:write for its sibling rule, so it reaches the
		// door itself — and the door's own event gate refuses it.
		const sourceNodeId = await test_run_with_flush(t, async (ctx) => {
			const now = Date.now();
			return await ctx.db.insert("files_nodes", {
				organizationId: fixture.membership.organizationId,
				workspaceId: fixture.membership.workspaceId,
				parentId: files_ROOT_ID,
				name: "source.png",
				sortName: files_sort_text_key("source.png"),
				path: "/source.png",
				treePath: "/source.png",
				pathDepth: 1,
				kind: "file",
				contentType: "image/png",
				lowercaseExtension: "png",
				createdBy: fixture.membership.userId,
				updatedBy: fixture.membership.userId,
				updatedAt: now,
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
				archiveOperationId: null,
			});
		});
		await t.run((ctx) => ctx.db.patch("plugins_event_runs", run.runId, { fileNodeId: sourceNodeId }));
		const uploadRun = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: {
				path: "/probe/more",
			},
		});
		expect(uploadRun.status).toBe(401);
		expect(await uploadRun.json()).toEqual({ message: "Unauthenticated", errorCode: "unauthenticated" });
		await t.run((ctx) =>
			ctx.db.patch("plugins_event_runs", run.runId, { event: "ui.invoke.requested", fileNodeId: undefined }),
		);

		// Consent can be taken back while a run is live: dropping the Read-only consent closes the lock
		// doors, then dropping own-write closes the rest.
		await t.run((ctx) =>
			ctx.db.patch("plugins_workspace_installations", fixture.installationId, {
				acceptedCapabilities: ["plugin.backend.invoke", "workspace.files.write", "workspace.files.own-write"],
			}),
		);
		const noAccessConsent = await door_call({
			t,
			path: "/api/v1/files/plugin-access/set",
			apiToken: run.apiToken,
			body: {
				path: "/probe",
				access: { readOnly: true },
			},
		});
		expect(noAccessConsent.status).toBe(403);
		await t.run((ctx) =>
			ctx.db.patch("plugins_workspace_installations", fixture.installationId, {
				acceptedCapabilities: ["plugin.backend.invoke", "workspace.files.write"],
			}),
		);
		const noWriteConsent = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: {
				path: "/probe/more",
			},
		});
		expect(noWriteConsent.status).toBe(403);
		const noWriteWrite = await door_call({
			t,
			path: "/api/v1/files/write",
			apiToken: run.apiToken,
			body: {
				path: "/probe/late.md",
				content: "# Late\n",
			},
		});
		expect(noWriteWrite.status).toBe(403);
		await t.run((ctx) =>
			ctx.db.patch("plugins_workspace_installations", fixture.installationId, {
				acceptedCapabilities: FILE_CAPABILITIES,
			}),
		);

		// A settled run is dead for every door.
		await t.run(async (ctx) =>
			ctx.db.patch("activities", (await activities.activities_db_require_by_source_id(ctx, run.runId))._id, {
				status: "succeeded",
			}),
		);
		const finishedRun = await door_call({
			t,
			path: "/api/v1/files/plugin-folders/ensure",
			apiToken: run.apiToken,
			body: {
				path: "/probe/more",
			},
		});
		expect(finishedRun.status).toBe(401);
	});
});

describe("plugins users.account.deleted dispatch", () => {
	test("fans out one run per workspace the deleted member belonged to, and nowhere else", async () => {
		const t = test_convex();

		// Three separate tenants, each with its own owner. One owner installing everywhere would meet
		// the plugins_manage rate limit, and the point here is the fan-out, not the limiter.
		const tenantA = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const tenantB = await t.run((ctx) =>
			test_mocks_fill_db_with.membership(ctx, { organizationName: "second-org", workspaceName: "second-ws" }),
		);
		const tenantC = await t.run((ctx) =>
			test_mocks_fill_db_with.membership(ctx, { organizationName: "third-org", workspaceName: "third-ws" }),
		);

		const chat = await register_media_plugin({
			t,
			userId: tenantA.userId,
			name: "chat",
			displayName: "Chat",
			configurable: false,
			events: [{ type: "users.account.deleted", contentTypes: [], filters: [] }],
		});
		for (const tenant of [tenantA, tenantB, tenantC]) {
			const installed = await t.withIdentity(user_identity(tenant.userId)).mutation(api.plugins.install_version, {
				membershipId: tenant.membershipId,
				pluginVersionId: chat.pluginVersionId,
				...media_plugin_consent,
			});
			if (installed._nay) {
				throw new Error(installed._nay.message);
			}
		}

		// An event with no content type still registers a handler row, and dispatch finds it by the
		// absence of one. A row carrying a content type here would never be found.
		const chatHandlers = await t.run((ctx) =>
			ctx.db
				.query("plugins_workspace_event_handlers")
				.withIndex("by_installation")
				.filter((q) => q.eq(q.field("pluginName"), "chat"))
				.collect(),
		);
		expect(chatHandlers.map((handler) => handler.contentType)).toEqual([undefined, undefined, undefined]);

		// A plugin installed in the same workspace that subscribes to a different event must stay out
		// of this fan-out.
		const media = await register_media_plugin({ t, userId: tenantA.userId, contentTypes: ["image/png"] });
		const installedMedia = await t.withIdentity(user_identity(tenantA.userId)).mutation(api.plugins.install_version, {
			membershipId: tenantA.membershipId,
			pluginVersionId: media.pluginVersionId,
			...media_plugin_consent,
		});
		if (installedMedia._nay) {
			throw new Error(installedMedia._nay.message);
		}

		// The departing member. They belong to A and B, and never to C.
		const departingUserId = await t.run(async (ctx) => {
			const now = Date.now();
			const userId = await ctx.db.insert("users", { clerkUserId: "clerk-departing-member" });
			for (const tenant of [tenantA, tenantB]) {
				await ctx.db.insert("organizations_workspaces_users", {
					organizationId: tenant.organizationId,
					workspaceId: tenant.workspaceId,
					userId,
					active: true,
					pendingOrganizationRemoval: false,
					updatedAt: now,
					displayName: "",
					sortDisplayName: "",
				});
			}
			return userId;
		});

		let done = false;
		for (let attempt = 0; attempt < 10 && !done; attempt += 1) {
			done = await t.mutation(internal.data_deletion.prepare_user_for_hard_deletion, { userId: departingUserId });
		}
		expect(done).toBe(true);
		await drain_scheduled_work(t);

		const runs = await t.run((ctx) => ctx.db.query("plugins_event_runs").collect());
		const accountRuns = runs.filter((run) => run.event === "users.account.deleted");
		expect(accountRuns.map((run) => run.workspaceId).sort()).toEqual([tenantA.workspaceId, tenantB.workspaceId].sort());
		// C has the same plugin installed and produced nothing: the fan-out follows the member, not the
		// installation.
		expect(accountRuns.map((run) => run.actorUserId)).toEqual([departingUserId, departingUserId]);
		for (const run of accountRuns) {
			const installation = await t.run((ctx) => ctx.db.get("plugins_workspace_installations", run.installationId));
			expect(run.serviceAccountId).toBeDefined();
			expect(run.serviceAccountId).toBe(installation?.serviceAccountId);
			expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, run._id))).toMatchObject({
				feedVisible: false,
				resultKind: "plugin_result",
				userId: departingUserId,
				source: { kind: "plugin_run", id: run._id, event: "users.account.deleted" },
			});
		}
		// The event fires on a user, so the run names no file. Every file door reads these two fields.
		expect(accountRuns.every((run) => run.assetId === undefined && run.fileNodeId === undefined)).toBe(true);
		expect(runs.filter((run) => run.event !== "users.account.deleted")).toEqual([]);
	});
});

describe("delete_replaced_source_tree", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubEnv("PLUGIN_VERSIONS_KEEP_COUNT", "1");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.useRealTimers();
	});

	async function fixture() {
		const t = test_convex();
		const db = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const publish = async (version: string, artifactHash: string) =>
			(
				await register_media_plugin({
					t,
					userId: db.userId,
					version,
					artifactHash,
					sourceFiles: [{ path: "src/index.ts", rawText: "export const value = 1;" }],
				})
			).pluginVersionId;
		const install = async (pluginVersionId: Id<"plugins_versions">) =>
			await t.withIdentity(user_identity(db.userId)).mutation(api.plugins.install_version, {
				membershipId: db.membershipId,
				pluginVersionId,
				...media_plugin_consent,
			});
		const has_tree = async (pluginVersionId: Id<"plugins_versions">) =>
			await t.run(async (ctx) =>
				(await ctx.db.query("files_nodes").collect()).some((node) => node.path.startsWith(`/${pluginVersionId}`)),
			);
		const wait = async (minutes: number) => {
			for (let minute = 0; minute < minutes; minute++) {
				vi.advanceTimersByTime(60_000);
				await t.finishInProgressScheduledFunctions();
			}
		};
		return { t, db, publish, install, has_tree, wait };
	}

	test("waits for the last upgrade and for running chats, then deletes the old tree and refuses its install", async () => {
		const f = await fixture();
		const first = await f.publish("0.1.0", `sha256:${"a".repeat(64)}`);
		expect((await f.install(first))._nay).toBeUndefined();
		const second = await f.publish("0.2.0", `sha256:${"b".repeat(64)}`);
		await f.wait(15);
		expect(await f.has_tree(first), "an installed version keeps its tree").toBe(true);

		expect((await f.install(second))._nay).toBeUndefined();
		await f.wait(1);
		// Another workspace that upgraded at the same moment asks once more.
		await f.t.mutation(internal.plugins.delete_replaced_source_tree, { pluginVersionId: first });
		await f.wait(4);
		expect(await f.has_tree(first), "a running chat can still read the old tree").toBe(true);
		expect((await f.install(first))._nay?.message).toBe("This plugin version was replaced. Install the newest version");

		await f.wait(10);
		expect(await f.has_tree(first)).toBe(false);
		expect(await f.has_tree(second)).toBe(true);
	});

	test("keeps the newest, the last created, an unready and an unpassed version", async () => {
		const f = await fixture();
		const first = await f.publish("0.1.0", `sha256:${"a".repeat(64)}`);
		const second = await f.publish("0.2.0", `sha256:${"b".repeat(64)}`);
		const is_marked = async (
			pluginVersionId: Id<"plugins_versions">,
			fields: Partial<Pick<Doc<"plugins_versions">, "isLatest" | "sourceStatus" | "reviewStatus" | "updatedAt">>,
		) => {
			await f.t.run((ctx) => ctx.db.patch("plugins_versions", pluginVersionId, fields));
			await f.t.mutation(internal.plugins.delete_replaced_source_tree, { pluginVersionId });
			const version = await f.t.run((ctx) => ctx.db.get("plugins_versions", pluginVersionId));
			return version?.sourceTreeDeletedAt !== undefined;
		};

		expect(await is_marked(first, { isLatest: true }), "newest").toBe(false);
		expect(await is_marked(first, { isLatest: false, sourceStatus: "failed" }), "unready").toBe(false);
		expect(await is_marked(first, { sourceStatus: "ready", reviewStatus: "rejected" }), "unpassed").toBe(false);
		// Control: the same version goes when no reason is left.
		expect(await is_marked(first, { reviewStatus: "passed" })).toBe(true);
		// An older version can get ready later than the last created one. Then the count alone does not keep it.
		expect(await is_marked(second, { isLatest: false, updatedAt: 0 }), "last created").toBe(false);
	});

	test("keeps the newest versions of the count, and a publish deletes only the one that it pushes out", async () => {
		const f = await fixture();
		vi.stubEnv("PLUGIN_VERSIONS_KEEP_COUNT", undefined);
		const first = await f.publish("0.1.0", `sha256:${"a".repeat(64)}`);
		const second = await f.publish("0.2.0", `sha256:${"b".repeat(64)}`);
		const third = await f.publish("0.3.0", `sha256:${"c".repeat(64)}`);
		const list_trees = async () =>
			await Promise.all([first, second, third].map((pluginVersionId) => f.has_tree(pluginVersionId)));

		vi.stubEnv("PLUGIN_VERSIONS_KEEP_COUNT", "2");
		await f.wait(15);
		expect(await list_trees(), "a new count alone").toEqual([true, true, true]);

		await f.publish("0.4.0", `sha256:${"d".repeat(64)}`);
		await f.wait(15);
		expect(await list_trees(), "a publish").toEqual([true, false, true]);

		for (const pluginVersionId of [first, third]) {
			await f.t.mutation(internal.plugins.delete_replaced_source_tree, { pluginVersionId });
		}
		await f.wait(15);
		expect(await list_trees(), "a request by hand").toEqual([false, false, true]);
	});

	test.each([undefined, "", "0", "-2", "1.5", "two", "101"])("deletes nothing when the count is %j", async (count) => {
		const f = await fixture();
		vi.stubEnv("PLUGIN_VERSIONS_KEEP_COUNT", count);
		const first = await f.publish("0.1.0", `sha256:${"a".repeat(64)}`);
		await f.publish("0.2.0", `sha256:${"b".repeat(64)}`);
		await f.t.mutation(internal.plugins.delete_replaced_source_tree, { pluginVersionId: first });
		await f.wait(15);
		expect(await f.has_tree(first)).toBe(true);
	});
});

describe("plugins admin hard delete", () => {
	test.each(["😀", "\uffff"])("counts and deletes every %s source node", async (suffix) => {
		const t = test_convex();
		const db = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({
			t,
			userId: db.userId,
			name: "unicode-source",
			sourceFiles: [{ path: `${suffix}folder/needle.ts`, rawText: "export const value = 1;" }],
		});

		const nodes = await t.run(async (ctx) =>
			(await ctx.db.query("files_nodes").collect()).filter((node) =>
				node.path.startsWith(`/${registered.pluginVersionId}`),
			),
		);
		expect(nodes).toHaveLength(3);
		expect(nodes.map((node) => node.path)).toContain(`/${registered.pluginVersionId}/${suffix}folder/needle.ts`);

		const preview = await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
			pluginName: "unicode-source",
		});
		expect(preview.previewTruncated).toBe(false);
		expect(preview.sourceFileNodes).toBe(nodes.length);

		let done = false;
		for (let pass = 0; pass < 10 && !done; pass++) {
			const batch = await t.mutation(internal.plugins.delete_plugin_source_tree_batch, {
				pluginVersionId: registered.pluginVersionId,
				_test_batchSize: 2,
			});
			expect(batch.deletedCount).toBeLessThanOrEqual(2);
			done = batch.done;
		}
		expect(done).toBe(true);

		// Read saved ids so the check cannot hide a node with the same broken range.
		const remaining = await t.run((ctx) => Promise.all(nodes.map((node) => ctx.db.get("files_nodes", node._id))));
		expect(remaining).toEqual([null, null, null]);
	});

	test("hard-deletes a rejected first publish with no registered version", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const seeded = await t.run(async (ctx) => {
			const now = Date.now();
			const targetRepositoryId = await ctx.db.insert("plugins_publisher_repositories", {
				ownerUserId: membership.userId,
				repositoryUrl: "https://github.com/bonobo/rejected-only",
				owner: "bonobo",
				repo: "rejected-only",
			});
			const otherRepositoryId = await ctx.db.insert("plugins_publisher_repositories", {
				ownerUserId: membership.userId,
				repositoryUrl: "https://github.com/bonobo/rejected-other",
				owner: "bonobo",
				repo: "rejected-other",
			});
			const targetSecretId = await ctx.db.insert("plugins_publisher_repository_secrets", {
				ownerUserId: membership.userId,
				repositoryId: targetRepositoryId,
				name: "OPENAI_API_KEY",
				ciphertext: new TextEncoder().encode("target").buffer,
				nonce: new TextEncoder().encode("nonce").buffer,
				valuePreview: "configured",
				updatedAt: now,
			});
			const otherSecretId = await ctx.db.insert("plugins_publisher_repository_secrets", {
				ownerUserId: membership.userId,
				repositoryId: otherRepositoryId,
				name: "OPENAI_API_KEY",
				ciphertext: new TextEncoder().encode("other").buffer,
				nonce: new TextEncoder().encode("nonce").buffer,
				valuePreview: "configured",
				updatedAt: now,
			});
			const targetReviewId = await ctx.db.insert("plugins_version_reviews", {
				createdBy: membership.userId,
				artifactHash: `sha256:${"1".repeat(64)}`,
				reviewSubjectHash: `subject:${"1".repeat(64)}`,
				reviewPolicyVersion: "1",
				pluginName: "rejected-only",
				version: "0.1.0",
				status: "rejected",
				mechanicalFindings: ["Rejected before registration"],
				mechanicalAdvisoryFindings: [],
				aiFindings: [],
				capabilityMap: [],
				model: "none",
				updatedAt: now,
			});
			const otherReviewId = await ctx.db.insert("plugins_version_reviews", {
				createdBy: membership.userId,
				artifactHash: `sha256:${"2".repeat(64)}`,
				reviewSubjectHash: `subject:${"2".repeat(64)}`,
				reviewPolicyVersion: "1",
				pluginName: "rejected-other",
				version: "0.1.0",
				status: "rejected",
				mechanicalFindings: ["Other rejection"],
				mechanicalAdvisoryFindings: [],
				aiFindings: [],
				capabilityMap: [],
				model: "none",
				updatedAt: now,
			});
			return {
				targetRepositoryId,
				targetSecretId,
				targetReviewId,
				otherRepositoryId,
				otherSecretId,
				otherReviewId,
			};
		});

		const before = await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
			pluginName: "rejected-only",
		});
		expect(before.versions).toBe(0);
		expect(before.versionReviews).toBe(1);

		await drain_plugin_registry_delete({ t, pluginName: "rejected-only" });
		expect(await t.run((ctx) => ctx.db.get("plugins_version_reviews", seeded.targetReviewId))).toBeNull();
		expect(
			await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", seeded.targetRepositoryId)),
		).not.toBeNull();

		await t.mutation(internal.plugins.hard_delete_publisher_repository_now, {
			repositoryId: seeded.targetRepositoryId,
		});
		await t.mutation(internal.plugins.hard_delete_publisher_repository_now, {
			repositoryId: seeded.targetRepositoryId,
		});
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", seeded.targetRepositoryId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repository_secrets", seeded.targetSecretId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", seeded.otherRepositoryId))).not.toBeNull();
		expect(
			await t.run((ctx) => ctx.db.get("plugins_publisher_repository_secrets", seeded.otherSecretId)),
		).not.toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_version_reviews", seeded.otherReviewId))).not.toBeNull();
	});

	test("waits for an interrupted upload lease before deleting its review or keys", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const seeded = await t.run(async (ctx) => {
			const now = Date.now();
			const targetRepositoryId = await ctx.db.insert("plugins_publisher_repositories", {
				ownerUserId: membership.userId,
				repositoryUrl: "https://github.com/bonobo/interrupted-only",
				owner: "bonobo",
				repo: "interrupted-only",
			});
			const otherRepositoryId = await ctx.db.insert("plugins_publisher_repositories", {
				ownerUserId: membership.userId,
				repositoryUrl: "https://github.com/bonobo/interrupted-other",
				owner: "bonobo",
				repo: "interrupted-other",
			});
			const keys = ["plugins/interrupted-only/a", "plugins/interrupted-only/b"];
			const targetReviewId = await ctx.db.insert("plugins_version_reviews", {
				createdBy: membership.userId,
				artifactHash: `sha256:${"3".repeat(64)}`,
				reviewSubjectHash: `subject:${"3".repeat(64)}`,
				reviewPolicyVersion: "1",
				pluginName: "interrupted-only",
				version: "0.1.0",
				status: "passed",
				mechanicalFindings: [],
				mechanicalAdvisoryFindings: [],
				aiFindings: [],
				capabilityMap: [],
				model: "none",
				updatedAt: now,
			});
			const targetAttemptId = await ctx.db.insert("plugins_publish_artifact_cleanup_attempts", {
				repositoryId: targetRepositoryId,
				pluginName: "interrupted-only",
				version: "0.1.0",
				artifactHash: `sha256:${"3".repeat(64)}`,
				uploadId: "interrupted-target",
				r2Keys: keys,
				cleanupAt: now + 60 * 60 * 1000,
				updatedAt: now,
			});
			const otherAttemptId = await ctx.db.insert("plugins_publish_artifact_cleanup_attempts", {
				repositoryId: otherRepositoryId,
				pluginName: "interrupted-other",
				version: "0.1.0",
				artifactHash: `sha256:${"4".repeat(64)}`,
				uploadId: "interrupted-other",
				r2Keys: ["plugins/interrupted-other/a"],
				cleanupAt: now + 60 * 60 * 1000,
				updatedAt: now,
			});
			return { keys, targetReviewId, targetAttemptId, otherAttemptId };
		});
		const deleteObject = vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);

		const before = await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
			pluginName: "interrupted-only",
		});
		expect(before.publishCleanupAttempts).toBe(1);
		expect(before.r2ObjectKeys).toBe(2);
		expect(
			await t.mutation(internal.plugins.hard_delete_plugin_from_registry, { pluginName: "interrupted-only" }),
		).toEqual({ done: false, deleted: 0 });
		expect(
			(
				await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
					pluginName: "interrupted-only",
				})
			).deletionFenced,
		).toBe(true);
		expect(deleteObject).not.toHaveBeenCalled();
		expect(
			(await t.run((ctx) => ctx.db.get("plugins_publish_artifact_cleanup_attempts", seeded.targetAttemptId)))?.r2Keys,
		).toEqual(seeded.keys);
		expect(await t.run((ctx) => ctx.db.get("plugins_version_reviews", seeded.targetReviewId))).not.toBeNull();

		await t.run((ctx) =>
			ctx.db.patch("plugins_publish_artifact_cleanup_attempts", seeded.targetAttemptId, { cleanupAt: 0 }),
		);
		expect(
			await t.mutation(internal.plugins.run_publish_artifact_cleanup_attempt, {
				attemptId: seeded.targetAttemptId,
			}),
		).toEqual({ done: true, deletedCount: 2 });
		await drain_plugin_registry_delete({ t, pluginName: "interrupted-only" });
		expect(
			await t.run((ctx) => ctx.db.get("plugins_publish_artifact_cleanup_attempts", seeded.targetAttemptId)),
		).toBeNull();
		expect(
			await t.run((ctx) => ctx.db.get("plugins_publish_artifact_cleanup_attempts", seeded.otherAttemptId)),
		).not.toBeNull();
		for (const key of seeded.keys) {
			expect(deleteObject).toHaveBeenCalledWith(expect.anything(), key);
		}
		expect(await t.run((ctx) => ctx.db.get("plugins_version_reviews", seeded.targetReviewId))).toBeNull();
	});

	test("finds an active upload lease without scanning expired attempts", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const seeded = await t.run(async (ctx) => {
			const now = Date.now();
			const repositoryId = await ctx.db.insert("plugins_publisher_repositories", {
				ownerUserId: membership.userId,
				repositoryUrl: "https://github.com/bonobo/many-expired-attempts",
				owner: "bonobo",
				repo: "many-expired-attempts",
			});
			const reviewId = await ctx.db.insert("plugins_version_reviews", {
				createdBy: membership.userId,
				artifactHash: `sha256:${"5".repeat(64)}`,
				reviewSubjectHash: `subject:${"5".repeat(64)}`,
				reviewPolicyVersion: "1",
				pluginName: "many-expired-attempts",
				version: "0.1.0",
				status: "passed",
				mechanicalFindings: [],
				mechanicalAdvisoryFindings: [],
				aiFindings: [],
				capabilityMap: [],
				model: "none",
				updatedAt: now,
			});
			for (let index = 0; index < 150; index += 1) {
				await ctx.db.insert("plugins_publish_artifact_cleanup_attempts", {
					repositoryId,
					pluginName: "many-expired-attempts",
					version: "0.1.0",
					artifactHash: `sha256:${"6".repeat(64)}`,
					uploadId: `expired-${index}`,
					r2Keys: [`plugins/many-expired-attempts/expired-${index}`],
					cleanupAt: now - 1,
					updatedAt: now,
				});
			}
			const activeAttemptId = await ctx.db.insert("plugins_publish_artifact_cleanup_attempts", {
				repositoryId,
				pluginName: "many-expired-attempts",
				version: "0.1.0",
				artifactHash: `sha256:${"7".repeat(64)}`,
				uploadId: "active",
				r2Keys: ["plugins/many-expired-attempts/active"],
				cleanupAt: now + 60 * 60 * 1000,
				updatedAt: now,
			});
			return { activeAttemptId, reviewId };
		});

		expect(
			await t.mutation(internal.plugins.hard_delete_plugin_from_registry, {
				pluginName: "many-expired-attempts",
			}),
		).toEqual({ done: false, deleted: 0 });
		expect(await t.run((ctx) => ctx.db.get("plugins_version_reviews", seeded.reviewId))).not.toBeNull();

		await t.run((ctx) =>
			ctx.db.patch("plugins_publish_artifact_cleanup_attempts", seeded.activeAttemptId, { cleanupAt: 0 }),
		);
		expect(
			await t.mutation(internal.plugins.hard_delete_plugin_from_registry, {
				pluginName: "many-expired-attempts",
			}),
		).toEqual({ done: false, deleted: 1 });
		expect(await t.run((ctx) => ctx.db.get("plugins_version_reviews", seeded.reviewId))).toBeNull();
	});

	test("keeps a preparing version and source tree while its upload lease is live", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const registered = await register_media_plugin({ t, userId: membership.userId, name: "preparing-lease" });
		const uploadId = "preparing-lease-upload";
		const manifestR2Key = `plugins/preparing-lease/0.1.0/${uploadId}/dist/bonobo.plugin.json`;
		const seeded = await t.run(async (ctx) => {
			const version = await ctx.db.get("plugins_versions", registered.pluginVersionId);
			if (!version) {
				throw new Error("Expected preparing version fixture");
			}
			const r2Keys = [manifestR2Key, ...version.files.map((file) => file.r2Key)];
			await ctx.db.patch("plugins_versions", version._id, {
				manifestR2Key,
				isLatest: false,
				sourceStatus: "preparing",
				sourceLastError: null,
			});
			const attemptId = await ctx.db.insert("plugins_publish_artifact_cleanup_attempts", {
				repositoryId: registered.repositoryId,
				pluginName: "preparing-lease",
				version: "0.1.0",
				artifactHash: version.artifactHash,
				uploadId,
				r2Keys,
				cleanupAt: Date.now() + 60 * 60 * 1000,
				updatedAt: Date.now(),
			});
			const sourceNodeIds = (
				await ctx.db
					.query("files_nodes")
					.withIndex("by_organization_workspace_treePath", (q) =>
						q
							.eq("organizationId", organizations_GLOBAL_ORGANIZATION_ID)
							.eq("workspaceId", organizations_GLOBAL_PLUGINS_WORKSPACE_ID)
							.eq("moveCohortId", undefined)
							.gte("treePath", `/${version._id}/`)
							.lt("treePath", path_tree_prefix_upper_bound(`/${version._id}/`)),
					)
					.collect()
			).map((node) => node._id);
			return { attemptId, sourceNodeIds };
		});
		expect(seeded.sourceNodeIds.length).toBeGreaterThan(0);
		const deleteObject = vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);

		expect(
			await t.mutation(internal.plugins.hard_delete_plugin_from_registry, { pluginName: "preparing-lease" }),
		).toEqual({ done: false, deleted: 0 });
		expect(deleteObject).not.toHaveBeenCalled();
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", registered.pluginVersionId))).not.toBeNull();
		expect(
			await t.run((ctx) => ctx.db.get("plugins_publish_artifact_cleanup_attempts", seeded.attemptId)),
		).not.toBeNull();
		expect(
			await t.run(async (ctx) =>
				(
					await ctx.db
						.query("files_nodes")
						.withIndex("by_organization_workspace_treePath", (q) =>
							q
								.eq("organizationId", organizations_GLOBAL_ORGANIZATION_ID)
								.eq("workspaceId", organizations_GLOBAL_PLUGINS_WORKSPACE_ID)
								.eq("moveCohortId", undefined)
								.gte("treePath", `/${registered.pluginVersionId}/`)
								.lt("treePath", path_tree_prefix_upper_bound(`/${registered.pluginVersionId}/`)),
						)
						.collect()
				).map((node) => node._id),
			),
		).toEqual(seeded.sourceNodeIds);

		await t.run((ctx) => ctx.db.patch("plugins_publish_artifact_cleanup_attempts", seeded.attemptId, { cleanupAt: 0 }));
		expect(
			await t.mutation(internal.plugins.run_publish_artifact_cleanup_attempt, {
				attemptId: seeded.attemptId,
			}),
		).toMatchObject({ deletedCount: 2 });
		// The source tree takes more than one bounded run. Let the scheduled runs finish.
		await drain_scheduled_work(t);
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", registered.pluginVersionId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_publish_artifact_cleanup_attempts", seeded.attemptId))).toBeNull();
		expect(
			await t.run((ctx) =>
				ctx.db
					.query("files_nodes")
					.withIndex("by_organization_workspace_treePath", (q) =>
						q
							.eq("organizationId", organizations_GLOBAL_ORGANIZATION_ID)
							.eq("workspaceId", organizations_GLOBAL_PLUGINS_WORKSPACE_ID)
							.eq("moveCohortId", undefined)
							.gte("treePath", `/${registered.pluginVersionId}/`)
							.lt("treePath", path_tree_prefix_upper_bound(`/${registered.pluginVersionId}/`)),
					)
					.collect(),
			),
		).toEqual([]);
	});

	test("does not delete a repository claim reclaimed by another user", async () => {
		const t = test_convex();
		const originalPublisher = await t.run((ctx) => ctx.db.insert("users", { clerkUserId: null }));
		const newPublisher = await t.run((ctx) => ctx.db.insert("users", { clerkUserId: null }));
		const registered = await register_media_plugin({ t, userId: originalPublisher, name: "reclaimed-plugin" });
		const reclaimed = await t.run(async (ctx) => {
			await ctx.db.delete("plugins_publisher_repositories", registered.repositoryId);
			const repositoryId = await ctx.db.insert("plugins_publisher_repositories", {
				ownerUserId: newPublisher,
				repositoryUrl: "https://github.com/bonobo/reclaimed-plugin-plugin",
				owner: "bonobo",
				repo: "reclaimed-plugin-plugin",
			});
			const secretId = await ctx.db.insert("plugins_publisher_repository_secrets", {
				ownerUserId: newPublisher,
				repositoryId,
				name: "OPENAI_API_KEY",
				ciphertext: new TextEncoder().encode("new-owner").buffer,
				nonce: new TextEncoder().encode("nonce").buffer,
				valuePreview: "configured",
				updatedAt: Date.now(),
			});
			return { repositoryId, secretId };
		});

		const preview = await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
			pluginName: "reclaimed-plugin",
		});
		expect(preview.publisherRepositoryClaims).toBe(0);
		expect(preview.publisherSecrets).toBe(0);

		vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);
		await drain_plugin_registry_delete({ t, pluginName: "reclaimed-plugin" });
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", registered.pluginVersionId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", reclaimed.repositoryId))).not.toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repository_secrets", reclaimed.secretId))).not.toBeNull();
	});

	test("keeps a shared repository claim until its last plugin name is deleted", async () => {
		const t = test_convex();
		const publisher = await t.run((ctx) => ctx.db.insert("users", { clerkUserId: null }));
		const sourceRepositoryUrl = "https://github.com/bonobo/shared-plugin-repository";
		const first = await register_media_plugin({
			t,
			userId: publisher,
			name: "shared-name-one",
			sourceRepositoryUrl,
			sourceRepo: "shared-plugin-repository",
		});
		const second = await register_media_plugin({
			t,
			userId: publisher,
			repositoryId: first.repositoryId,
			name: "shared-name-two",
			sourceRepositoryUrl,
			sourceRepo: "shared-plugin-repository",
			artifactHash: `sha256:${"5".repeat(64)}`,
		});
		const seeded = await t.run(async (ctx) => {
			const secretId = await ctx.db.insert("plugins_publisher_repository_secrets", {
				ownerUserId: publisher,
				repositoryId: first.repositoryId,
				name: "OPENAI_API_KEY",
				ciphertext: new TextEncoder().encode("shared").buffer,
				nonce: new TextEncoder().encode("nonce").buffer,
				valuePreview: "configured",
				updatedAt: Date.now(),
			});
			const reviewId = await ctx.db.insert("plugins_version_reviews", {
				createdBy: publisher,
				artifactHash: `sha256:${"4".repeat(64)}`,
				reviewSubjectHash: `subject:${"4".repeat(64)}`,
				reviewPolicyVersion: "3",
				pluginName: "shared-name-one",
				version: "0.1.0",
				status: "passed",
				mechanicalFindings: [],
				mechanicalAdvisoryFindings: [],
				aiFindings: [],
				capabilityMap: [],
				model: "gpt-6-luna",
				updatedAt: Date.now(),
			});
			await Promise.all([
				ctx.db.patch("plugins_versions", first.pluginVersionId, { reviewId }),
				ctx.db.patch("plugins_publisher_repositories", first.repositoryId, {
					lastPublishAttempt: {
						at: Date.now(),
						pluginName: "shared-name-one",
						status: "succeeded",
						message: "Published shared-name-one",
						commitSha: "1234567890abcdef1234567890abcdef12345678",
						artifactHash: `sha256:${"4".repeat(64)}`,
						reviewId,
					},
				}),
			]);
			return { reviewId, secretId };
		});

		const firstPreview = await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
			pluginName: "shared-name-one",
		});
		expect(firstPreview.publisherRepositoryClaims).toBe(0);
		expect(firstPreview.publisherSecrets).toBe(0);

		vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);
		await drain_plugin_registry_delete({ t, pluginName: "shared-name-one" });
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", first.pluginVersionId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", second.pluginVersionId))).not.toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", first.repositoryId))).not.toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repository_secrets", seeded.secretId))).not.toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_version_reviews", seeded.reviewId))).toBeNull();
		expect(
			(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", first.repositoryId)))?.lastPublishAttempt,
		).toBeUndefined();

		const secondPreview = await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
			pluginName: "shared-name-two",
		});
		expect(secondPreview.publisherRepositoryClaims).toBe(1);
		expect(secondPreview.publisherSecrets).toBe(1);
		await drain_plugin_registry_delete({ t, pluginName: "shared-name-two" });
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", first.repositoryId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repository_secrets", seeded.secretId))).toBeNull();
	});

	test("keeps a repository claim for another plugin name's active publish", async () => {
		const t = test_convex();
		const publisher = await t.run((ctx) => ctx.db.insert("users", { clerkUserId: null }));
		const sourceRepositoryUrl = "https://github.com/bonobo/shared-active-publish";
		const registered = await register_media_plugin({
			t,
			userId: publisher,
			name: "published-name",
			sourceRepositoryUrl,
			sourceRepo: "shared-active-publish",
		});
		const seeded = await t.run(async (ctx) => {
			const secretId = await ctx.db.insert("plugins_publisher_repository_secrets", {
				ownerUserId: publisher,
				repositoryId: registered.repositoryId,
				name: "OPENAI_API_KEY",
				ciphertext: new TextEncoder().encode("shared").buffer,
				nonce: new TextEncoder().encode("nonce").buffer,
				valuePreview: "configured",
				updatedAt: Date.now(),
			});
			const attemptId = await ctx.db.insert("plugins_publish_artifact_cleanup_attempts", {
				repositoryId: registered.repositoryId,
				pluginName: "publishing-name",
				version: "0.1.0",
				artifactHash: `sha256:${"9".repeat(64)}`,
				uploadId: "publishing-name-upload",
				r2Keys: ["plugins/publishing-name/pending"],
				cleanupAt: Date.now() + 60 * 60 * 1000,
				updatedAt: Date.now(),
			});
			return { attemptId, secretId };
		});

		vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);
		await drain_plugin_registry_delete({ t, pluginName: "published-name" });
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", registered.pluginVersionId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", registered.repositoryId))).not.toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repository_secrets", seeded.secretId))).not.toBeNull();
		expect(
			await t.run((ctx) => ctx.db.get("plugins_publish_artifact_cleanup_attempts", seeded.attemptId)),
		).not.toBeNull();

		await t.mutation(internal.plugins.update_last_publish_attempt, {
			repositoryId: registered.repositoryId,
			pluginName: "publishing-name",
			status: "failed",
			message: "The active publish still owns this repository",
			commitSha: null,
			artifactHash: `sha256:${"9".repeat(64)}`,
			reviewId: null,
		});
		expect(
			(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", registered.repositoryId)))?.lastPublishAttempt,
		).toMatchObject({ pluginName: "publishing-name" });
	});

	test("clears a deleted name's pre-review failure from a shared repository claim", async () => {
		const t = test_convex();
		const publisher = await t.run((ctx) => ctx.db.insert("users", { clerkUserId: null }));
		const sourceRepositoryUrl = "https://github.com/bonobo/shared-attempt-repository";
		const first = await register_media_plugin({
			t,
			userId: publisher,
			name: "shared-attempt-one",
			sourceRepositoryUrl,
			sourceRepo: "shared-attempt-repository",
		});
		const second = await register_media_plugin({
			t,
			userId: publisher,
			repositoryId: first.repositoryId,
			name: "shared-attempt-two",
			sourceRepositoryUrl,
			sourceRepo: "shared-attempt-repository",
			artifactHash: `sha256:${"6".repeat(64)}`,
		});
		await t.run((ctx) =>
			ctx.db.patch("plugins_publisher_repositories", first.repositoryId, {
				lastPublishAttempt: {
					at: Date.now(),
					pluginName: "shared-attempt-one",
					status: "failed",
					message: "Failed before review",
					commitSha: null,
					artifactHash: `sha256:${"7".repeat(64)}`,
					reviewId: null,
				},
			}),
		);

		vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);
		let firstVersion = await t.run((ctx) => ctx.db.get("plugins_versions", first.pluginVersionId));
		for (let step = 0; step < 20 && firstVersion !== null; step += 1) {
			await t.mutation(internal.plugins.hard_delete_plugin_from_registry, { pluginName: "shared-attempt-one" });
			firstVersion = await t.run((ctx) => ctx.db.get("plugins_versions", first.pluginVersionId));
		}
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", first.pluginVersionId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", second.pluginVersionId))).not.toBeNull();
		await expect(
			t.mutation(internal.plugins.clear_plugin_registry_deletion_fence, { pluginName: "shared-attempt-one" }),
		).rejects.toThrow("Plugin registry deletion is not complete");
		expect(
			await t.mutation(internal.plugins.hard_delete_plugin_from_registry, { pluginName: "shared-attempt-one" }),
		).toEqual({ done: false, deleted: 1 });
		expect(
			await t.mutation(internal.plugins.hard_delete_plugin_from_registry, { pluginName: "shared-attempt-one" }),
		).toEqual({ done: true, deleted: 0 });
		expect(
			(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", first.repositoryId)))?.lastPublishAttempt,
		).toBeUndefined();

		await t.mutation(internal.plugins.update_last_publish_attempt, {
			repositoryId: first.repositoryId,
			pluginName: "shared-attempt-two",
			status: "failed",
			message: "Second name feedback",
			commitSha: null,
			artifactHash: `sha256:${"8".repeat(64)}`,
			reviewId: null,
		});
		expect(
			(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", first.repositoryId)))?.lastPublishAttempt,
		).toMatchObject({ pluginName: "shared-attempt-two", message: "Second name feedback" });
	});

	test("keeps the version and repository owner when R2 deletion fails, then retries idempotently", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const fixture = await t.run(async (ctx) => {
			const repositoryUrl = "https://github.com/bonobo/r2-retry-plugin";
			const repositoryId = await ctx.db.insert("plugins_publisher_repositories", {
				ownerUserId: membership.userId,
				repositoryUrl,
				owner: "bonobo",
				repo: "r2-retry-plugin",
			});
			const pluginVersionId = await ctx.db.insert("plugins_versions", {
				name: "r2-retry",
				displayName: "R2 Retry",
				version: "1.0.0",
				description: "Hard-delete retry fixture.",
				reviewStatus: "passed",
				reviewId: null,
				isLatest: true,
				artifactHash: `sha256:${"7".repeat(64)}`,
				sourceRepositoryUrl: repositoryUrl,
				sourceOwner: "bonobo",
				sourceRepo: "r2-retry-plugin",
				sourceCommitSha: "7777777777777777777777777777777777777777",
				manifestR2Key: "plugins/r2-retry/manifest.json",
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
				files: [
					{
						path: "dist/page.js",
						sha256: `sha256:${"8".repeat(64)}`,
						bytes: 10,
						contentType: "text/javascript",
						r2Key: "plugins/r2-retry/page.js",
					},
				],
				sourceStatus: "ready",
				sourceLastError: null,
				createdBy: membership.userId,
				updatedAt: Date.now(),
				secrets: [],
				endpoints: [],
				userWritableCollections: null,
			});
			return { repositoryId, pluginVersionId };
		});
		const deleteObject = vi.spyOn(R2.prototype, "deleteObject").mockRejectedValueOnce(new Error("R2 unavailable"));

		await expect(
			t.mutation(internal.plugins.hard_delete_plugin_from_registry, { pluginName: "r2-retry" }),
		).rejects.toThrow("R2 unavailable");
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", fixture.pluginVersionId))).not.toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", fixture.repositoryId))).not.toBeNull();

		deleteObject.mockResolvedValue(undefined);
		for (let step = 0; step < 5; step += 1) {
			const result = await t.mutation(internal.plugins.hard_delete_plugin_from_registry, {
				pluginName: "r2-retry",
			});
			if (result.done) break;
		}
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", fixture.pluginVersionId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", fixture.repositoryId))).toBeNull();
		expect(deleteObject).toHaveBeenCalledWith(expect.anything(), "plugins/r2-retry/manifest.json");
		expect(deleteObject).toHaveBeenCalledWith(expect.anything(), "plugins/r2-retry/page.js");
	});

	test("drains repository secrets before deleting each final-version R2 key once", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const fixture = await t.run(async (ctx) => {
			const repositoryUrl = "https://github.com/bonobo/secret-batch-plugin";
			const repositoryId = await ctx.db.insert("plugins_publisher_repositories", {
				ownerUserId: membership.userId,
				repositoryUrl,
				owner: "bonobo",
				repo: "secret-batch-plugin",
			});
			for (const name of ["FIRST_TOKEN", "SECOND_TOKEN", "THIRD_TOKEN"]) {
				await ctx.db.insert("plugins_publisher_repository_secrets", {
					ownerUserId: membership.userId,
					repositoryId,
					name,
					ciphertext: new ArrayBuffer(1),
					nonce: new ArrayBuffer(1),
					valuePreview: "configured",
					updatedAt: Date.now(),
				});
			}
			const pluginVersionId = await ctx.db.insert("plugins_versions", {
				name: "secret-batch",
				displayName: "Secret Batch",
				version: "1.0.0",
				description: "Repository secret hard-delete fixture.",
				reviewStatus: "passed",
				reviewId: null,
				isLatest: true,
				artifactHash: `sha256:${"5".repeat(64)}`,
				sourceRepositoryUrl: repositoryUrl,
				sourceOwner: "bonobo",
				sourceRepo: "secret-batch-plugin",
				sourceCommitSha: "5555555555555555555555555555555555555555",
				manifestR2Key: "plugins/secret-batch/manifest.json",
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
				files: [
					{
						path: "dist/page.js",
						sha256: `sha256:${"6".repeat(64)}`,
						bytes: 10,
						contentType: "text/javascript",
						r2Key: "plugins/secret-batch/page.js",
					},
				],
				sourceStatus: "ready",
				sourceLastError: null,
				createdBy: membership.userId,
				updatedAt: Date.now(),
				secrets: [],
				endpoints: [],
				userWritableCollections: null,
			});
			return { pluginVersionId, repositoryId };
		});
		const deleteObject = vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);

		await drain_plugin_registry_delete({ t, pluginName: "secret-batch" });

		expect(deleteObject).toHaveBeenCalledTimes(2);
		expect(deleteObject).toHaveBeenCalledWith(expect.anything(), "plugins/secret-batch/manifest.json");
		expect(deleteObject).toHaveBeenCalledWith(expect.anything(), "plugins/secret-batch/page.js");
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", fixture.pluginVersionId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", fixture.repositoryId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.query("plugins_publisher_repository_secrets").collect())).toEqual([]);
	});

	test("deletes more than 100 versions and installations through bounded resumable passes", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		for (let offset = 0; offset < 101; offset += 20) {
			await t.run(async (ctx) => {
				for (let index = offset; index < Math.min(offset + 20, 101); index += 1) {
					const pluginVersionId = await ctx.db.insert("plugins_versions", {
						name: "large-delete",
						displayName: "Large Delete",
						version: `1.0.${index}`,
						description: "Bounded deletion fixture.",
						reviewStatus: "passed",
						reviewId: null,
						isLatest: index === 100,
						artifactHash: `artifact-${index}`,
						sourceRepositoryUrl: "https://github.com/bonobo/large-delete",
						sourceOwner: "bonobo",
						sourceRepo: "large-delete",
						sourceCommitSha: String(index).padStart(40, "0"),
						manifestR2Key: `plugins/large-delete/${index}/manifest.json`,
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
						createdBy: membership.userId,
						updatedAt: Date.now(),
						secrets: [],
						endpoints: [],
						userWritableCollections: null,
					});
					await ctx.db.insert("plugins_workspace_installations", {
						serviceAccountId: await ctx.db.insert("access_control_service_accounts", {
							organizationId: membership.organizationId,
							workspaceId: membership.workspaceId,
							name: "Large delete",
							createdBy: membership.userId,
							createdAt: Date.now(),
							updatedAt: Date.now(),
							revokedAt: null,
						}),
						organizationId: membership.organizationId,
						workspaceId: membership.workspaceId,
						pluginVersionId,
						pluginName: "large-delete",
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
						installedBy: membership.userId,
						updatedBy: membership.userId,
						updatedAt: Date.now(),
					});
				}
			});
		}
		vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);
		const firstPass = await t.mutation(internal.plugins.hard_delete_plugin_from_registry, {
			pluginName: "large-delete",
			_test_batchSize: 10,
		});
		expect(firstPass).toEqual({ done: false, deleted: 10 });
		const afterFirstPass = await t.run((ctx) => ctx.db.query("plugins_workspace_installations").collect());
		// A partial quiesce pass must not drain one version while another installation can still write.
		expect(afterFirstPass).toHaveLength(101);
		expect(afterFirstPass.filter((installation) => installation.status === "disabled")).toHaveLength(10);

		let done = false;
		for (let step = 0; step < 250 && !done; step += 1) {
			done = (
				await t.mutation(internal.plugins.hard_delete_plugin_from_registry, {
					pluginName: "large-delete",
				})
			).done;
		}
		expect(done).toBe(true);
		expect(
			await t.run((ctx) =>
				ctx.db
					.query("plugins_versions")
					.withIndex("by_name", (q) => q.eq("name", "large-delete"))
					.first(),
			),
		).toBeNull();
		expect(await t.run((ctx) => ctx.db.query("plugins_workspace_installations").first())).toBeNull();
	}, 30_000);

	test("keeps installs and publishing fenced until explicit recovery", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const otherMembership = await t.run((ctx) =>
			test_mocks_fill_db_with.membership(ctx, {
				organizationName: "fence-other",
				workspaceName: "fence-other",
			}),
		);
		const media = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const asOtherOwner = t.withIdentity(user_identity(otherMembership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: media.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		expect(
			(await t.query(internal.plugins.preview_hard_delete_registered_plugin, { pluginName: "media" })).deletionFenced,
		).toBe(false);

		vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);
		const firstDelete = await t.mutation(internal.plugins.hard_delete_plugin_from_registry, {
			pluginName: "media",
			_test_batchSize: 1,
		});
		expect(firstDelete.done).toBe(false);
		expect(
			(await t.query(internal.plugins.preview_hard_delete_registered_plugin, { pluginName: "media" })).deletionFenced,
		).toBe(true);
		await expect(
			t.mutation(internal.plugins.clear_plugin_registry_deletion_fence, { pluginName: "media" }),
		).rejects.toThrow("Plugin registry deletion is not complete");

		// The old installation still exists, but the fence must stop install_version from enabling it.
		expect(
			(
				await asOwner.mutation(api.plugins.install_version, {
					membershipId: membership.membershipId,
					pluginVersionId: media.pluginVersionId,
					...media_plugin_consent,
				})
			)._nay?.message,
		).toBe("Plugin registry deletion is in progress");
		expect(
			await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installed._yay.installationId)),
		).toMatchObject({ status: "disabled" });

		let installationDeleted = false;
		for (let step = 0; step < 20 && !installationDeleted; step += 1) {
			const result = await t.mutation(internal.plugins.hard_delete_plugin_from_registry, {
				pluginName: "media",
			});
			if (result.done) {
				throw new Error("Hard delete finished before the installation interleaving check");
			}
			installationDeleted =
				(await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installed._yay.installationId))) === null;
		}
		expect(installationDeleted).toBe(true);
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", media.pluginVersionId))).not.toBeNull();

		// With the old installation gone, the same call would create a fresh one without the fence.
		expect(
			(
				await asOtherOwner.mutation(api.plugins.install_version, {
					membershipId: otherMembership.membershipId,
					pluginVersionId: media.pluginVersionId,
					...media_plugin_consent,
				})
			)._nay?.message,
		).toBe("Plugin registry deletion is in progress");
		expect(await t.run((ctx) => ctx.db.query("plugins_workspace_installations").collect())).toEqual([]);

		expect(
			(
				await t.query(internal.plugins.preflight_publish_plugin_version, {
					userId: membership.userId,
					name: "media",
					version: "0.2.0",
					artifactHash: `sha256:${"c".repeat(64)}`,
				})
			)._nay?.message,
		).toBe("Plugin registry deletion is in progress");
		expect(
			(
				await t.mutation(internal.plugins.upsert_version_review, {
					createdBy: membership.userId,
					repositoryId: media.repositoryId,
					reviewPolicyVersion: plugins_REVIEW_POLICY_VERSION,
					artifactHash: `sha256:${"c".repeat(64)}`,
					reviewSubjectHash: `sha256:${"d".repeat(64)}`,
					pluginName: "media",
					version: "0.2.0",
					status: "passed",
					mechanicalFindings: [],
					mechanicalAdvisoryFindings: [],
					aiFindings: [],
					capabilityMap: [],
					model: "gpt-6-luna",
				})
			)._nay?.message,
		).toBe("Plugin registry deletion is in progress");
		await t.mutation(internal.plugins.update_last_publish_attempt, {
			repositoryId: media.repositoryId,
			pluginName: "media",
			status: "failed",
			message: "Late fenced publish",
			commitSha: null,
			artifactHash: `sha256:${"c".repeat(64)}`,
			reviewId: null,
		});
		expect(
			(await t.run((ctx) => ctx.db.get("plugins_publisher_repositories", media.repositoryId)))?.lastPublishAttempt,
		).toBeUndefined();
		await expect(
			t.mutation(internal.plugins.create_publish_artifact_cleanup_attempt, {
				repositoryId: media.repositoryId,
				pluginName: "media",
				version: "0.2.0",
				artifactHash: `sha256:${"c".repeat(64)}`,
				uploadId: "delete-fence-upload",
				r2Keys: ["plugins/media/delete-fence/manifest.json"],
			}),
		).rejects.toThrow("Plugin registry deletion is in progress");
		await expect(
			t.mutation(internal.plugins.finalize_plugin_version, {
				repositoryId: media.repositoryId,
				pluginVersionId: media.pluginVersionId,
			}),
		).rejects.toThrow("Plugin registry deletion is in progress");
		await expect(
			register_media_plugin({
				t,
				userId: membership.userId,
				name: "media",
				version: "0.2.0",
				artifactHash: `sha256:${"c".repeat(64)}`,
			}),
		).rejects.toThrow("Plugin registry deletion is in progress");

		await drain_plugin_registry_delete({ t, pluginName: "media" });
		expect(
			(await t.query(internal.plugins.preview_hard_delete_registered_plugin, { pluginName: "media" })).deletionFenced,
		).toBe(true);
		await expect(
			register_media_plugin({
				t,
				userId: membership.userId,
				name: "media",
				version: "0.2.0",
				artifactHash: `sha256:${"c".repeat(64)}`,
			}),
		).rejects.toThrow("Plugin registry deletion is in progress");
		expect(await t.mutation(internal.plugins.clear_plugin_registry_deletion_fence, { pluginName: "media" })).toEqual({
			cleared: true,
		});
		expect(
			(await t.query(internal.plugins.preview_hard_delete_registered_plugin, { pluginName: "media" })).deletionFenced,
		).toBe(false);
		expect(await t.run((ctx) => ctx.db.query("plugins_registry_deletion_fences").collect())).toEqual([]);

		// Clearing the fence is the recovery point. The same name may now start a new lifecycle.
		const replacement = await register_media_plugin({
			t,
			userId: membership.userId,
			name: "media",
			version: "0.2.0",
			artifactHash: `sha256:${"c".repeat(64)}`,
		});
		expect(
			(
				await asOtherOwner.mutation(api.plugins.install_version, {
					membershipId: otherMembership.membershipId,
					pluginVersionId: replacement.pluginVersionId,
					...media_plugin_consent,
				})
			)._nay,
		).toBeUndefined();
	}, 30_000);

	test("refuses producers after hard deletion starts so the drain can finish", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const capabilities = [
			"plugin.data.read",
			"plugin.data.write",
			"plugin.data.user-write",
			"plugin.service.connect",
		] satisfies plugins_Capability[];
		const media = await register_media_plugin({
			t,
			userId: membership.userId,
			capabilities,
			pages: [{ id: "main", title: "Media", entry: "dist/page.html", navItem: null }],
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: media.pluginVersionId,
			acceptedCapabilities: capabilities,
			acceptedOutboundOrigins: [],
			acceptedUiOutboundOrigins: [],
			acceptedMcpServersFingerprint: "mcp-servers-hash",
			acceptedSkillNames: [],
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const pageSession = await asOwner.action(api.plugins_ui.mint_page_session, {
			membershipId: membership.membershipId,
			pluginName: "media",
		});
		if (pageSession._nay) {
			throw new Error(pageSession._nay.message);
		}
		const asPage = t.withIdentity({
			issuer: `${process.env.VITE_CONVEX_HTTP_URL!}/plugins-ui`,
			subject: pageSession._yay.sessionId,
		});
		const serviceSecretHash = await crypto_sha256_hex("delete-plugin-service-test");
		await t.run((ctx) =>
			ctx.db.insert("plugins_service_registrations", {
				pluginName: "media",
				exchangeSecretHash: serviceSecretHash,
				scopes: ["plugin_data:read", "plugin_data:write"],
				createdBy: membership.userId,
				updatedAt: Date.now(),
			}),
		);
		const serviceGrant = await t.mutation(internal.public_api.create_plugin_service_grant, {
			lifecycle: { presented: pageSession._yay.token, serviceSecretHash },
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			installationId: installed._yay.installationId,
			actorUserId: membership.userId,
			requestedScopes: ["plugin_data:read", "plugin_data:write"],
			destinationPathPrefix: null,
			phase: "interactive",
			now: Date.now(),
		});
		if (serviceGrant._nay) {
			throw new Error(serviceGrant._nay.message);
		}
		const servicePrincipal = {
			kind: "plugin_service" as const,
			organizationId: membership.organizationId,
			workspaceId: membership.workspaceId,
			installationId: installed._yay.installationId,
			actorUserId: membership.userId,
			principalKey: serviceGrant._yay.principalKey,
			credentialRef: { kind: "plugin_service" as const, grantId: serviceGrant._yay.grantId },
		};
		const pageWrite = await asPage.mutation(api.plugins_data.user_append_document, {
			collection: "messages",
			keyPrefix: "general:",
			value: { text: "before deletion" },
			clientRequestId: "before-delete-page",
		});
		if (pageWrite._nay) {
			throw new Error(pageWrite._nay.message);
		}
		const serviceWrite = await t.mutation(internal.plugins_data.write_document, {
			principal: servicePrincipal,
			collection: "messages",
			key: "service-before-delete",
			value: { text: "before deletion" },
		});
		if (serviceWrite._nay) {
			throw new Error(serviceWrite._nay.message);
		}

		const firstDelete = await t.mutation(internal.plugins.hard_delete_plugin_from_registry, {
			pluginName: "media",
			_test_batchSize: 1,
		});
		expect(firstDelete).toEqual({ done: false, deleted: 1 });
		expect(
			await t.run((ctx) => ctx.db.get("plugins_workspace_installations", installed._yay.installationId)),
		).toMatchObject({ status: "disabled" });
		expect(
			(
				await asOwner.action(api.plugins_ui.mint_page_session, {
					membershipId: membership.membershipId,
					pluginName: "media",
				})
			)._nay?.message,
		).toBe("Not found");
		expect(
			(
				await asPage.mutation(api.plugins_data.user_append_document, {
					collection: "messages",
					keyPrefix: "general:",
					value: { text: "after deletion started" },
					clientRequestId: "after-delete-page",
				})
			)._nay?.message,
		).toBe("Unauthorized");
		expect(
			(
				await t.mutation(internal.public_api.create_plugin_service_grant, {
					lifecycle: { presented: pageSession._yay.token, serviceSecretHash },
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					installationId: installed._yay.installationId,
					actorUserId: membership.userId,
					requestedScopes: ["plugin_data:read", "plugin_data:write"],
					destinationPathPrefix: null,
					phase: "interactive",
					now: Date.now(),
				})
			)._nay?.message,
		).toBe("Unauthenticated");
		expect(
			(
				await t.mutation(internal.public_api.rotate_plugin_service_grant, {
					presented: serviceGrant._yay.token,
					lifecycle: { serviceSecretHash },
					now: Date.now(),
				})
			)._nay?.message,
		).toBe("Unauthenticated");
		expect(
			(
				await t.mutation(internal.plugins_data.write_document, {
					principal: servicePrincipal,
					collection: "messages",
					key: "service-after-delete",
					value: { text: "after deletion started" },
				})
			)._nay?.message,
		).toBe("Not found");

		vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);
		let done = false;
		for (let step = 0; step < 1_000 && !done; step += 1) {
			// Keep both producers active between every drain pass. They must never replace rows that a
			// previous pass removed, or the registry delete could run forever.
			expect(
				await asPage.mutation(api.plugins_data.user_append_document, {
					collection: "messages",
					keyPrefix: "general:",
					value: { step },
					clientRequestId: `delete-page-${step}`,
				}),
			).toHaveProperty("_nay");
			expect(
				await t.mutation(internal.plugins_data.write_document, {
					principal: servicePrincipal,
					collection: "messages",
					key: `delete-service-${step}`,
					value: { step },
				}),
			).toHaveProperty("_nay");
			done = (
				await t.mutation(internal.plugins.hard_delete_plugin_from_registry, {
					pluginName: "media",
					// An asset and its file node are one indivisible two-unit delete.
					_test_batchSize: 3,
				})
			).done;
		}
		expect(done).toBe(true);
		expect(await t.run((ctx) => ctx.db.query("plugins_data").collect())).toEqual([]);
		expect(await t.run((ctx) => ctx.db.query("plugins_workspace_installations").collect())).toEqual([]);
	}, 30_000);

	test("refuses executor work but lets terminal bookkeeping drain while hard deletion waits", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const media = await register_media_plugin({ t, userId: membership.userId });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: media.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "running-delete.png",
			contentType: "image/png",
			size: 100,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await reset_plugin_limit(t, membership.userId);
		await grant_plugin_file_access({
			t,
			userId: membership.userId,
			membershipId: membership.membershipId,
			installationId: installed._yay.installationId,
			rootNodeId: null,
			level: "write",
		});
		await reset_plugin_limit(t, membership.userId);
		const runId = await t.run(async (ctx) =>
			insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installed._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installed._yay.installationId,
				pluginVersionId: media.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:running-hard-delete",
				status: "running",
				workId: "work_running_hard_delete" as WorkId,
				acceptedCapabilities: media_plugin_consent.acceptedCapabilities,
				deadlineAt: Date.now() + 30 * 60 * 1000,
				apiTokenExpiresAt: Date.now() + 30 * 60 * 1000,
				apiCallCount: 0,
				outputWriteCount: 0,
				errorMessage: null,
				updatedAt: Date.now(),
			}),
		);
		const cancelSpy = vi.spyOn(Workpool.prototype, "cancel").mockResolvedValue(undefined);
		const waiting = await t.mutation(internal.plugins.hard_delete_plugin_from_registry, {
			pluginName: "media",
		});
		expect(waiting.done).toBe(false);
		expect(waiting.deleted).toBe(0);
		expect(cancelSpy).toHaveBeenCalledTimes(1);
		expect(await t.run((ctx) => ctx.db.get("plugins_event_runs", runId))).not.toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", media.pluginVersionId))).not.toBeNull();
		const consumed = await t.mutation(internal.plugins_runtime.consume_run_api_call, {
			runId,
			kind: "api_request",
			route: "/api/v1/files/list",
		});
		expect(consumed._nay?.message).toBe("Unauthenticated");

		await t.mutation(internal.plugins_runtime.finish_event_run, {
			runId,
			outcome: { kind: "failed", errorMessage: "Stopped before deletion" },
		});
		expect(await t.run((ctx) => activities.activities_db_require_by_source_id(ctx, runId))).toMatchObject({
			status: "failed",
		});
		vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);
		await drain_plugin_registry_delete({ t, pluginName: "media" });
		expect(await t.run((ctx) => ctx.db.get("plugins_event_runs", runId))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get("plugins_versions", media.pluginVersionId))).toBeNull();
	});

	test("hard-deletes one plugin's rows, R2 artifacts, and repository secrets while other plugins stay intact", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const media = await register_media_plugin({ t, userId: membership.userId, name: "media" });
		const alternate = await register_media_plugin({
			t,
			userId: membership.userId,
			name: "media-alt",
			displayName: "Media Alt",
			contentTypes: ["image/png"],
		});
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installedMedia = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: media.pluginVersionId,
			...media_plugin_consent,
		});
		if (installedMedia._nay) {
			throw new Error(installedMedia._nay.message);
		}
		const installedAlternate = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: alternate.pluginVersionId,
			...media_plugin_consent,
		});
		if (installedAlternate._nay) {
			throw new Error(installedAlternate._nay.message);
		}
		const upload = await asOwner.mutation(api.files_nodes.create_upload_node, {
			membershipId: membership.membershipId,
			parentId: "root",
			filename: "hard-delete.png",
			contentType: "image/png",
			size: 1024,
		});
		if (upload._nay) {
			throw new Error(upload._nay.message);
		}
		await t.run(async (ctx) => {
			const now = Date.now();
			for (const name of ["media", "media-alt"]) {
				const repositoryUrl = `https://github.com/bonobo/${name}-plugin`;
				const repository = await ctx.db
					.query("plugins_publisher_repositories")
					.withIndex("by_ownerUser_repositoryUrl", (q) =>
						q.eq("ownerUserId", membership.userId).eq("repositoryUrl", repositoryUrl),
					)
					.unique();
				if (!repository) throw new Error("Expected the registration repository claim");
				// Each repository claim owns one secret; deleting "media" must cascade only its own.
				await ctx.db.insert("plugins_publisher_repository_secrets", {
					ownerUserId: membership.userId,
					repositoryId: repository._id,
					name: "OPENAI_API_KEY",
					ciphertext: new TextEncoder().encode(`${name}-publisher-cipher`).buffer,
					nonce: new TextEncoder().encode("nonce").buffer,
					valuePreview: "configured",
					updatedAt: now,
				});
				await ctx.db.insert("plugins_version_reviews", {
					createdBy: membership.userId,
					artifactHash: `sha256:${(name === "media" ? "a" : "d").repeat(64)}`,
					reviewSubjectHash: `subject:${(name === "media" ? "a" : "d").repeat(64)}`,
					reviewPolicyVersion: "1",
					pluginName: name,
					version: "0.1.0",
					status: "passed",
					mechanicalFindings: [],
					mechanicalAdvisoryFindings: [],
					aiFindings: [],
					capabilityMap: [],
					model: "none",
					updatedAt: now,
				});
			}
			await ctx.db.insert("plugins_workspace_installation_secrets", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedMedia._yay.installationId,
				pluginName: "media",
				name: "OPENAI_API_KEY",
				ciphertext: new TextEncoder().encode("cipher").buffer,
				nonce: new TextEncoder().encode("nonce").buffer,
				valuePreview: "configured",
				createdBy: membership.userId,
				updatedBy: membership.userId,
				updatedAt: now,
			});
			const installation = (await ctx.db.get("plugins_workspace_installations", installedMedia._yay.installationId))!;
			const member = (await ctx.db.get("organizations_workspaces_users", membership.membershipId))!;
			const pair = await plugins_file_grants_db_ensure_pair(ctx, {
				installation,
				membership: member,
				membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, member),
			});
			await ctx.db.insert("plugins_ui_sessions", {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installedMedia._yay.installationId))!
					.serviceAccountId,
				filePairId: pair._id,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedMedia._yay.installationId,
				pluginVersionId: media.pluginVersionId,
				userId: membership.userId,
				tokenHash: "e".repeat(64),
				createdAt: now,
				expiresAt: now + 30 * 60 * 1000,
			});
			// The plugin's document store. The counters live in the accounting doc, and the preview
			// reports them from there, so seed both together the way a real write would leave them.
			await ctx.db.insert("plugins_data", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedMedia._yay.installationId,
				pluginName: "media",
				collection: "meetings",
				key: "meeting-1",
				value: { title: "Weekly sync" },
				byteSize: 24,
				revision: 1,
				writeMode: "normal",
				ownership: "shared",
				createdBy: membership.userId,
				updatedBy: membership.userId,
				updatedAt: now,
				machineBytes: 0,
			});
			await ctx.db.insert("plugins_data_usage", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedMedia._yay.installationId,
				pluginName: "media",
				usedBytes: 24,
				reservedBytes: 1000,
				usedDocuments: 1,
				reservedDocuments: 1,
				tombstoneDocuments: 1,
				collectionNames: ["meetings"],
				updatedAt: now,
			});
			// Two members' share rows. They carry a user id, so the operator must see them counted in
			// the readback before an irreversible delete. Two rows for two members, so a preview that
			// counted installations instead of rows would report 1 here.
			const secondMemberId = await ctx.db.insert("users", { clerkUserId: null });
			for (const memberId of [membership.userId, secondMemberId]) {
				await ctx.db.insert("plugins_data_member_usage", {
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					installationId: installedMedia._yay.installationId,
					userId: memberId,
					usedBytes: 12,
					usedDocuments: 1,
					machineBytes: 0,
					collectionNames: ["meetings"],
				});
			}
			await ctx.db.insert("plugins_data_reservations", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedMedia._yay.installationId,
				pluginName: "media",
				collection: "meetings",
				key: "meeting-2",
				ownerPrincipalKey: "plugin_service:hard-delete-test",
				maximumBytes: 1000,
				remainingBytes: 1000,
				state: "live",
				holdsUsageTombstoneSlot: false,
				idempotencyKey: "reserve-1",
				requestFingerprint: "f".repeat(64),
				expiresAt: now + 60_000,
				retryHorizonExpiresAt: now + 24 * 60 * 60 * 1000,
				updatedAt: now,
			});
			await ctx.db.insert("plugins_data_revision_tombstones", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedMedia._yay.installationId,
				pluginName: "media",
				collection: "meetings",
				key: "meeting-3",
				revision: 4,
				producerPrincipalKey: "plugin_service:hard-delete-test",
				deletedAt: now,
				expiresAt: now + 24 * 60 * 60 * 1000,
			});
			await ctx.db.insert("plugin_service_grants", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedMedia._yay.installationId,
				filePairId: pair._id,
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installedMedia._yay.installationId))!
					.serviceAccountId,
				pluginVersionId: media.pluginVersionId,
				pluginName: "media",
				actorUserId: membership.userId,
				tokenHash: "d".repeat(64),
				scopes: ["plugin_data:read", "plugin_data:write"],
				principalKey: "plugin_service:hard-delete-test",
				phase: "interactive",
				destinationPathPrefix: null,
				expiresAt: now + 60 * 60 * 1000,
				updatedAt: now,
			});
			await ctx.db.insert("plugins_mcp_servers", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedMedia._yay.installationId,
				serverId: "tracker",
				toolPrefix: "tracker",
				destinationFingerprint: "sha256:tracker",
				failures: 0,
				unhealthyUntil: null,
			});
			await test_mocks_fill_db_with.mcp_oauth_grant(ctx, {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				userId: membership.userId,
				target: { kind: "plugin", installationId: installedMedia._yay.installationId, serverId: "tracker" },
			});
			await ctx.db.insert("access_control_permission_grants", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				resourceKind: "plugin_scope",
				resourceId: `${installedMedia._yay.installationId}:hard-delete-scope`,
				principalKind: "user",
				userId: membership.userId,
				permission: "content.read",
				createdAt: now,
				updatedAt: now,
			});
			await ctx.db.insert("plugins_data_scopes", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedMedia._yay.installationId,
				scopeId: "hard-delete-scope",
				collection: "meetings",
				keyPrefix: "private/",
				createdByUserId: membership.userId,
				createdAt: now,
				updatedAt: now,
				lastAppend: null,
				appendSequence: 0,
			});
			await ctx.db.insert("plugins_data_released_scope_ranges", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedMedia._yay.installationId,
				scopeId: "released-hard-delete-scope",
				collectionName: "meetings",
				keyPrefix: "released/",
			});
			await ctx.db.insert("access_control_permission_grants", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				resourceKind: "plugin_scope",
				resourceId: `${installedAlternate._yay.installationId}:hard-delete-sibling`,
				principalKind: "user",
				userId: membership.userId,
				permission: "content.read",
				createdAt: now,
				updatedAt: now,
			});
			await ctx.db.insert("plugins_data_scopes", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedAlternate._yay.installationId,
				scopeId: "hard-delete-sibling",
				collection: "meetings",
				keyPrefix: "sibling-private/",
				createdByUserId: membership.userId,
				createdAt: now,
				updatedAt: now,
				lastAppend: null,
				appendSequence: 0,
			});
			await ctx.db.insert("plugins_data_released_scope_ranges", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedAlternate._yay.installationId,
				scopeId: "released-hard-delete-sibling",
				collectionName: "meetings",
				keyPrefix: "sibling-released/",
			});
			const runId = await insert_personal_plugin_run(ctx, {
				serviceAccountId: (await ctx.db.get("plugins_workspace_installations", installedMedia._yay.installationId))!
					.serviceAccountId,
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				assetId: upload._yay.assetId,
				fileNodeId: upload._yay.nodeId,
				actorUserId: membership.userId,
				installationId: installedMedia._yay.installationId,
				pluginVersionId: media.pluginVersionId,
				event: "files.upload.completed",
				eventId: "plugin:hard-delete-test",
				status: "succeeded",
				acceptedCapabilities: media_plugin_consent.acceptedCapabilities,
				deadlineAt: now + 30 * 60 * 1000,
				apiCallCount: 2,
				outputWriteCount: 1,
				errorMessage: null,
				updatedAt: now,
			});
			for (const sequence of [1, 2]) {
				await ctx.db.insert("plugins_event_run_calls", {
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					runId,
					installationId: installedMedia._yay.installationId,
					pluginVersionId: media.pluginVersionId,
					sequence,
					kind: "api_request",
					route: "/api/v1/files/write",
					status: "succeeded",
					errorMessage: null,
					startedAt: now,
					updatedAt: now,
				});
			}
			// The run's activity. Nothing but the by_source_id index links the two, so if the delete
			// removed the run first this row would stay in the feed with no producer to clean it up.
			const activity = await activities.activities_db_require_by_source_id(ctx, runId);
			await ctx.db.patch("activities", activity._id, {
				feedVisible: true,
				title: "Media plugin · upload.mp4",
			});
		});

		const previewBefore = await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
			pluginName: "media",
		});
		expect(previewBefore).toEqual({
			deletionFenced: false,
			previewTruncated: false,
			versions: 1,
			versionReviews: 1,
			// Version root folder + dist + dist/backend + worker.js in GLOBAL/PLUGINS.
			sourceFileNodes: 4,
			installations: 1,
			eventHandlers: 2,
			installationSecrets: 1,
			mcpServers: 1,
			mcpOAuthGrants: 1,
			uiSessions: 1,
			pluginMounts: 0,
			pluginVolumes: 0,
			pluginVolumeGenerations: 0,
			pluginVolumeUsageDocs: 0,
			volumeFileNodes: 0,
			volumeR2Assets: 0,
			pluginInstallationGrants: 0,
			pluginDataUsageDocs: 1,
			pluginDataDocuments: 1,
			pluginDataLiveReservations: 1,
			pluginDataTombstones: 1,
			pluginDataMemberUsage: 2,
			pluginDataMemberUsageTruncated: false,
			pluginServiceGrants: 1,
			pluginServiceGrantsTruncated: false,
			pluginScopeGrants: 1,
			pluginScopeGrantsTruncated: false,
			pluginDataScopeRows: 1,
			pluginDataScopeRowsTruncated: false,
			releasedScopeRangeRows: 1,
			releasedScopeRangeRowsTruncated: false,
			eventRuns: 1,
			eventRunCalls: 2,
			runActivities: 1,
			publisherRepositoryClaims: 1,
			publisherSecrets: 1,
			publishCleanupAttempts: 0,
			r2ObjectKeys: 2,
		});
		const alternateScopePreviewBefore = await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
			pluginName: "media-alt",
		});
		expect(alternateScopePreviewBefore).toMatchObject({
			pluginScopeGrants: 1,
			pluginScopeGrantsTruncated: false,
			pluginDataScopeRows: 1,
			pluginDataScopeRowsTruncated: false,
			releasedScopeRangeRows: 1,
			releasedScopeRangeRowsTruncated: false,
		});

		const deleteObjectSpy = vi.spyOn(R2.prototype, "deleteObject").mockResolvedValue(undefined);
		// A tiny batch size forces multiple mutation calls.
		await drain_plugin_registry_delete({ t, pluginName: "media", testBatchSize: 3 });

		const previewAfter = await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
			pluginName: "media",
		});
		expect(previewAfter).toEqual({
			deletionFenced: true,
			previewTruncated: false,
			versions: 0,
			versionReviews: 0,
			sourceFileNodes: 0,
			installations: 0,
			eventHandlers: 0,
			installationSecrets: 0,
			mcpServers: 0,
			mcpOAuthGrants: 0,
			uiSessions: 0,
			pluginMounts: 0,
			pluginVolumes: 0,
			pluginVolumeGenerations: 0,
			pluginVolumeUsageDocs: 0,
			volumeFileNodes: 0,
			volumeR2Assets: 0,
			pluginInstallationGrants: 0,
			pluginDataUsageDocs: 0,
			pluginDataDocuments: 0,
			pluginDataLiveReservations: 0,
			pluginDataTombstones: 0,
			pluginDataMemberUsage: 0,
			pluginDataMemberUsageTruncated: false,
			pluginServiceGrants: 0,
			pluginServiceGrantsTruncated: false,
			pluginScopeGrants: 0,
			pluginScopeGrantsTruncated: false,
			pluginDataScopeRows: 0,
			pluginDataScopeRowsTruncated: false,
			releasedScopeRangeRows: 0,
			releasedScopeRangeRowsTruncated: false,
			eventRuns: 0,
			eventRunCalls: 0,
			runActivities: 0,
			publisherRepositoryClaims: 0,
			publisherSecrets: 0,
			publishCleanupAttempts: 0,
			r2ObjectKeys: 0,
		});
		const alternateScopePreviewAfter = await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
			pluginName: "media-alt",
		});
		expect(alternateScopePreviewAfter).toMatchObject({
			pluginScopeGrants: 1,
			pluginScopeGrantsTruncated: false,
			pluginDataScopeRows: 1,
			pluginDataScopeRowsTruncated: false,
			releasedScopeRangeRows: 1,
			releasedScopeRangeRowsTruncated: false,
		});

		const versions = await t.run((ctx) => ctx.db.query("plugins_versions").collect());
		expect(versions.map((version) => version.name)).toEqual(["media-alt"]);
		const reviews = await t.run((ctx) => ctx.db.query("plugins_version_reviews").collect());
		expect(reviews.map((review) => review.pluginName)).toEqual(["media-alt"]);
		// The preview walks runs, so it reports zero once the runs are gone whether or not their
		// activities went with them. Read the feed itself.
		expect(await t.run((ctx) => ctx.db.query("activities").collect())).toEqual([]);
		// The deleted plugin's source tree is swept; the other plugin's tree stays whole.
		const remainingSourceNodes = await t.run((ctx) =>
			ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_treePath", (q) =>
					q
						.eq("organizationId", organizations_GLOBAL_ORGANIZATION_ID)
						.eq("workspaceId", organizations_GLOBAL_PLUGINS_WORKSPACE_ID)
						.eq("moveCohortId", undefined),
				)
				.collect(),
		);
		expect(remainingSourceNodes.length).toBeGreaterThan(0);
		expect(remainingSourceNodes.every((node) => node.treePath.startsWith(`/${alternate.pluginVersionId}/`))).toBe(true);
		const installations = await t.run((ctx) => ctx.db.query("plugins_workspace_installations").collect());
		expect(installations.map((installation) => installation.pluginName)).toEqual(["media-alt"]);
		const handlers = await t.run((ctx) => ctx.db.query("plugins_workspace_event_handlers").collect());
		expect(handlers.map((handler) => handler.pluginName)).toEqual(["media-alt"]);
		expect(await t.run((ctx) => ctx.db.query("plugins_workspace_installation_secrets").collect())).toEqual([]);
		expect(await t.run((ctx) => ctx.db.query("plugins_ui_sessions").collect())).toEqual([]);
		expect(await t.run((ctx) => ctx.db.query("plugins_mcp_servers").collect())).toEqual([]);
		expect(await t.run((ctx) => ctx.db.query("plugins_mcp_oauth_grants").collect())).toEqual([]);
		// The deleted grant leaves its refresh token behind for one revoke attempt at the sign-in server.
		expect(
			(await t.run((ctx) => ctx.db.query("plugins_mcp_oauth_revocations").collect())).map((row) => ({
				tokenTypeHint: row.tokenTypeHint,
				revocationEndpoint: row.revocationEndpoint,
			})),
		).toEqual([{ tokenTypeHint: "refresh_token", revocationEndpoint: "https://auth.example.com/revoke" }]);
		// The preview walks installations, so it reports zero once the installation is gone whether or
		// not its rows went with it. Read the five tables themselves.
		expect(await t.run((ctx) => ctx.db.query("plugins_data").collect())).toEqual([]);
		expect(await t.run((ctx) => ctx.db.query("plugins_data_usage").collect())).toEqual([]);
		expect(await t.run((ctx) => ctx.db.query("plugins_data_reservations").collect())).toEqual([]);
		expect(await t.run((ctx) => ctx.db.query("plugins_data_revision_tombstones").collect())).toEqual([]);
		expect(await t.run((ctx) => ctx.db.query("plugin_service_grants").collect())).toEqual([]);
		expect(
			(await t.run((ctx) => ctx.db.query("access_control_permission_grants").collect()))
				.filter((grant) => grant.resourceKind === "plugin_scope")
				.map((grant) => grant.resourceId),
		).toEqual([`${installedAlternate._yay.installationId}:hard-delete-sibling`]);
		expect((await t.run((ctx) => ctx.db.query("plugins_data_scopes").collect())).map((scope) => scope.scopeId)).toEqual(
			["hard-delete-sibling"],
		);
		expect(
			(await t.run((ctx) => ctx.db.query("plugins_data_released_scope_ranges").collect())).map(
				(scope) => scope.scopeId,
			),
		).toEqual(["released-hard-delete-sibling"]);
		expect(await t.run((ctx) => ctx.db.query("plugins_event_runs").collect())).toEqual([]);
		expect(await t.run((ctx) => ctx.db.query("plugins_event_run_calls").collect())).toEqual([]);
		const claims = await t.run((ctx) => ctx.db.query("plugins_publisher_repositories").collect());
		expect(claims.map((claim) => claim.repositoryUrl)).toEqual(["https://github.com/bonobo/media-alt-plugin"]);

		// The deleted claim's secret cascades with it; the other repository's secret stays.
		const publisherSecrets = await t.run((ctx) => ctx.db.query("plugins_publisher_repository_secrets").collect());
		expect(publisherSecrets).toHaveLength(1);
		expect(publisherSecrets[0]).toMatchObject({
			ownerUserId: membership.userId,
			name: "OPENAI_API_KEY",
		});
		expect(new TextDecoder().decode(publisherSecrets[0].ciphertext)).toBe("media-alt-publisher-cipher");

		expect(deleteObjectSpy).toHaveBeenCalledWith(expect.anything(), "plugins/media/manifest.json");
		expect(deleteObjectSpy).toHaveBeenCalledWith(expect.anything(), "plugins/media/backend/worker.js");
		expect(deleteObjectSpy).not.toHaveBeenCalledWith(expect.anything(), "plugins/media-alt/manifest.json");
	});

	test.each([100, 101])("bounds scope rows in the registry preview at %i per installation", async (rowCount) => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const media = await register_media_plugin({ t, userId: membership.userId, name: "media" });
		const alternate = await register_media_plugin({ t, userId: membership.userId, name: "media-alt" });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installedMedia = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: media.pluginVersionId,
			...media_plugin_consent,
		});
		const installedAlternate = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: alternate.pluginVersionId,
			...media_plugin_consent,
		});
		if (installedMedia._nay) {
			throw new Error(installedMedia._nay.message);
		}
		if (installedAlternate._nay) {
			throw new Error(installedAlternate._nay.message);
		}
		await t.run(async (ctx) => {
			const now = Date.now();
			for (let index = 0; index < rowCount; index += 1) {
				await ctx.db.insert("access_control_permission_grants", {
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					resourceKind: "plugin_scope",
					resourceId: `${installedMedia._yay.installationId}:scope-${index}`,
					principalKind: "user",
					userId: membership.userId,
					permission: "content.read",
					createdAt: now,
					updatedAt: now,
				});
				await ctx.db.insert("plugins_data_scopes", {
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					installationId: installedMedia._yay.installationId,
					scopeId: `scope-${index}`,
					collection: "messages",
					keyPrefix: `scope/${index}/`,
					createdByUserId: membership.userId,
					createdAt: now,
					updatedAt: now,
					lastAppend: null,
					appendSequence: 0,
				});
				await ctx.db.insert("plugins_data_released_scope_ranges", {
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					installationId: installedMedia._yay.installationId,
					scopeId: `released-${index}`,
					collectionName: "messages",
					keyPrefix: `released/${index}/`,
				});
			}
			await ctx.db.insert("access_control_permission_grants", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				resourceKind: "plugin_scope",
				resourceId: `${installedAlternate._yay.installationId}:sibling`,
				principalKind: "user",
				userId: membership.userId,
				permission: "content.read",
				createdAt: now,
				updatedAt: now,
			});
			await ctx.db.insert("plugins_data_scopes", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedAlternate._yay.installationId,
				scopeId: "sibling",
				collection: "messages",
				keyPrefix: "sibling/",
				createdByUserId: membership.userId,
				createdAt: now,
				updatedAt: now,
				lastAppend: null,
				appendSequence: 0,
			});
			await ctx.db.insert("plugins_data_released_scope_ranges", {
				organizationId: membership.organizationId,
				workspaceId: membership.workspaceId,
				installationId: installedAlternate._yay.installationId,
				scopeId: "sibling",
				collectionName: "messages",
				keyPrefix: "sibling/",
			});
		});

		const expectedCount = Math.min(rowCount, 100);
		const truncated = rowCount > 100;
		const preview = await t.query(internal.plugins.preview_hard_delete_registered_plugin, { pluginName: "media" });
		expect(preview).toMatchObject({
			pluginScopeGrants: expectedCount,
			pluginScopeGrantsTruncated: truncated,
			pluginDataScopeRows: expectedCount,
			pluginDataScopeRowsTruncated: truncated,
			releasedScopeRangeRows: expectedCount,
			releasedScopeRangeRowsTruncated: truncated,
		});
		const siblingPreview = await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
			pluginName: "media-alt",
		});
		expect(siblingPreview).toMatchObject({
			pluginScopeGrants: 1,
			pluginScopeGrantsTruncated: false,
			pluginDataScopeRows: 1,
			pluginDataScopeRowsTruncated: false,
			releasedScopeRangeRows: 1,
			releasedScopeRangeRowsTruncated: false,
		});
	});

	test("bounds the full registry preview when one plugin has a long release history", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const media = await register_media_plugin({ t, userId: membership.userId, name: "media" });

		await t.run(async (ctx) => {
			const baseVersion = await ctx.db.get("plugins_versions", media.pluginVersionId);
			if (!baseVersion) {
				throw new Error("registered plugin version missing");
			}
			const { _id: _baseId, _creationTime: _baseCreationTime, ...versionFields } = baseVersion;
			for (let index = 1; index <= 100; index += 1) {
				await ctx.db.insert("plugins_versions", {
					...versionFields,
					version: `preview-${index}`,
					isLatest: false,
				});
			}
		});

		const preview = await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
			pluginName: "media",
		});
		expect(preview.versions).toBe(50);
		expect(preview.previewTruncated).toBe(true);
	});

	test("says the service-grant count is a lower bound when one installation holds more than the preview reads", async () => {
		const t = test_convex();
		const membership = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
		const media = await register_media_plugin({ t, userId: membership.userId, name: "media" });
		const asOwner = t.withIdentity(user_identity(membership.userId));
		const installed = await asOwner.mutation(api.plugins.install_version, {
			membershipId: membership.membershipId,
			pluginVersionId: media.pluginVersionId,
			...media_plugin_consent,
		});
		if (installed._nay) {
			throw new Error(installed._nay.message);
		}

		// More grants than the count helper reads. An outside service decides how many it mints, so
		// the read is bounded and the preview can only report "this many or more".
		await t.run(async (ctx) => {
			const now = Date.now();
			const installation = await ctx.db.get("plugins_workspace_installations", installed._yay.installationId);
			if (!installation) {
				throw new Error("Expected installation");
			}
			const member = (await ctx.db.get("organizations_workspaces_users", membership.membershipId))!;
			const pair = await plugins_file_grants_db_ensure_pair(ctx, {
				installation,
				membership: member,
				membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, member),
			});
			for (let index = 0; index < 101; index += 1) {
				await ctx.db.insert("plugin_service_grants", {
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					installationId: installed._yay.installationId,
					filePairId: pair._id,
					serviceAccountId: installation.serviceAccountId,
					pluginVersionId: media.pluginVersionId,
					pluginName: "media",
					actorUserId: membership.userId,
					tokenHash: `truncation-${index}`,
					scopes: ["plugin_data:read"],
					principalKey: "plugin_service:truncation-test",
					phase: "interactive",
					destinationPathPrefix: null,
					expiresAt: now + 60 * 60 * 1000,
					updatedAt: now,
				});
			}
		});

		const preview = await t.query(internal.plugins.preview_hard_delete_registered_plugin, {
			pluginName: "media",
		});
		// The operator runs this preview as the first step of registry deletion, so a capped 100 must
		// not read as exactly 100.
		expect(preview.pluginServiceGrants).toBe(100);
		expect(preview.pluginServiceGrantsTruncated).toBe(true);
		expect(preview.previewTruncated).toBe(true);
	});
});

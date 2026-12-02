import { v } from "convex/values";
import { doc } from "convex-helpers/validators";
import { query } from "./_generated/server.js";
import { activities_is_active } from "./activities_db.ts";
import app_convex_schema from "./schema.ts";
import { plugins_parse_installation_configuration_yaml, type plugins_Capability } from "../shared/plugins.ts";
import { convex_error } from "../server/convex-utils.ts";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";
import { access_control_db_has_permission } from "./access_control.ts";
import { rate_limiter_get_plugin_volume_daily_files_left } from "./rate_limiter.ts";
import { plugins_access_db_authorize_management, plugins_access_db_authorize_membership } from "./plugins_access.ts";
import {
	plugins_scheduled_access_db_authorize_assignment,
	plugins_scheduled_access_db_validate_grant,
} from "./plugins_scheduled_access.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). No mutable module-level state allowed here.
export const experimental_reuseContext = true;

export const get_installation_schedule = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		installationId: v.id("plugins_workspace_installations"),
	},
	returns: v.union(
		v.null(),
		v.object({
			status: doc(app_convex_schema, "plugins_workspace_installations").fields.status,
			intervalMinutes: v.union(v.number(), v.null()),
			nextRunAt: v.union(v.number(), v.null()),
			userId: v.union(v.id("users"), v.null()),
			grantId: v.union(v.id("access_control_permission_grants"), v.null()),
			userName: v.union(v.string(), v.null()),
			payerUserId: v.id("users"),
			payerName: v.string(),
			assignmentError: v.union(v.string(), v.null()),
			lastRun: v.union(
				v.null(),
				v.object({
					runId: v.id("plugins_event_runs"),
					status: doc(app_convex_schema, "activities").fields.status,
					updatedAt: v.number(),
					errorMessage: v.union(v.string(), v.null()),
				}),
			),
		}),
	),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) throw convex_error({ message: "Unauthenticated" });
		const context = await plugins_access_db_authorize_management(ctx, { ...args, userId: userAuth.id });
		if (context._nay?.message === "Unauthenticated") throw convex_error(context._nay);
		if (context._nay || !context._yay.installation) return null;
		const { installation, organization } = context._yay;
		const version = await ctx.db.get("plugins_versions", installation.pluginVersionId);
		if (!version?.events.some((event) => event.type === "schedule.interval.elapsed")) return null;
		const configuration =
			installation.configurationYaml === null
				? null
				: plugins_parse_installation_configuration_yaml({
						configurationYaml: installation.configurationYaml,
						events: version.events,
						mounts: version.mounts,
					});
		const [handler, user, payer, lastActivity] = await Promise.all([
			ctx.db
				.query("plugins_workspace_event_handlers")
				.withIndex("by_installation", (q) => q.eq("installationId", installation._id))
				.filter((q) => q.eq(q.field("event"), "schedule.interval.elapsed"))
				.first(),
			installation.scheduledRunUserId ? ctx.db.get("users", installation.scheduledRunUserId) : null,
			ctx.db.get("users", organization.ownerUserId),
			ctx.db
				.query("activities")
				.withIndex("by_source_installation_event_updatedAt", (q) =>
					q.eq("source.installationId", installation._id).eq("source.event", "schedule.interval.elapsed"),
				)
				.order("desc")
				.first(),
		]);
		const [userAnagraphic, payerAnagraphic] = await Promise.all([
			user?.anagraphic && user.deletedAt === undefined ? ctx.db.get("users_anagraphics", user.anagraphic) : null,
			payer?.anagraphic && payer.deletedAt === undefined ? ctx.db.get("users_anagraphics", payer.anagraphic) : null,
		]);
		const assignment =
			installation.status === "disabled" && installation.scheduledRunUserId && installation.scheduledRunGrantId
				? await plugins_scheduled_access_db_validate_grant(ctx, {
						installation,
						userId: installation.scheduledRunUserId,
						grantId: installation.scheduledRunGrantId,
					})
				: await plugins_scheduled_access_db_authorize_assignment(ctx, { installation });
		return {
			status: installation.status,
			intervalMinutes: configuration?._yay?.scheduleIntervalMinutes ?? null,
			nextRunAt: handler?.nextRunAt ?? null,
			userId: installation.scheduledRunUserId ?? null,
			grantId: installation.scheduledRunGrantId ?? null,
			userName: installation.scheduledRunUserId
				? !user || user.deletedAt !== undefined
					? "Deleted user"
					: (userAnagraphic?.displayName ?? "Workspace member")
				: null,
			payerUserId: organization.ownerUserId,
			payerName:
				!payer || payer.deletedAt !== undefined ? "Deleted user" : (payerAnagraphic?.displayName ?? "Workspace owner"),
			assignmentError: configuration?._nay?.message ?? assignment._nay?.message ?? null,
			lastRun:
				lastActivity?.source.kind === "plugin_run"
					? {
							runId: lastActivity.source.id,
							status: lastActivity.status,
							updatedAt: lastActivity.updatedAt,
							errorMessage: lastActivity.errorMessage,
						}
					: null,
		};
	},
});

const PLUGIN_HEALTH_FAILING_RUN_COUNT = 5;

export const get_installation_health = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		pluginName: v.string(),
	},
	returns: v.union(
		v.object({
			issues: v.array(
				v.union(
					v.object({
						kind: v.literal("missing_secret"),
						name: v.string(),
						description: v.string(),
					}),
					v.object({
						kind: v.literal("secrets_capability_unconfigured"),
					}),
					v.object({
						kind: v.literal("recent_runs_failing"),
						failedCount: v.number(),
						latestErrorMessage: v.union(v.string(), v.null()),
					}),
				),
			),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			throw convex_error({ message: "Unauthenticated" });
		}

		const authorization = await plugins_access_db_authorize_membership(ctx, {
			userId: userAuth.id,
			membershipId: args.membershipId,
		});
		if (authorization._nay?.message === "Unauthenticated") throw convex_error(authorization._nay);
		if (authorization._nay) {
			return null;
		}

		const installation = await ctx.db
			.query("plugins_workspace_installations")
			.withIndex("by_organization_workspace_pluginName", (q) =>
				q
					.eq("organizationId", authorization._yay.membership.organizationId)
					.eq("workspaceId", authorization._yay.membership.workspaceId)
					.eq("pluginName", args.pluginName),
			)
			.first();
		if (!installation) {
			return null;
		}
		const allowed = await access_control_db_has_permission(ctx, {
			organizationId: installation.organizationId,
			workspaceId: installation.workspaceId,
			defaultWorkspaceId: authorization._yay.defaultWorkspaceId,
			organizationOwnerUserId: authorization._yay.organization.ownerUserId,
			resource: { kind: "plugin_installation", id: installation._id },
			permission: "workspace.plugins.manage",
			userId: userAuth.id,
		});
		if (!allowed) return null;

		// Health must describe the manifest that is actually running, so read the installed
		// version, not the latest published one.
		const version = await ctx.db.get("plugins_versions", installation.pluginVersionId);
		if (!version) {
			return null;
		}

		const issues: Array<
			| { kind: "missing_secret"; name: string; description: string }
			| { kind: "secrets_capability_unconfigured" }
			| { kind: "recent_runs_failing"; failedCount: number; latestErrorMessage: string | null }
		> = [];

		// Versions published before the secrets field exist without it; absent means "declares no
		// secrets" and routes to the capability notice below, never to a false missing_secret.
		const declaredSecrets = version.secrets;
		const requiredSecrets = declaredSecrets.filter((secret) => !secret.optional);
		if (requiredSecrets.length > 0) {
			// Only row existence leaves this block; the encrypted docs never reach the response.
			const installationRowExists = (
				await Promise.all(
					requiredSecrets.map((secret) =>
						ctx.db
							.query("plugins_workspace_installation_secrets")
							.withIndex("by_installation_name", (q) =>
								q.eq("installationId", installation._id).eq("name", secret.name),
							)
							.first(),
					),
				)
			).map((row) => row !== null);
			const unconfiguredSecrets = requiredSecrets.filter((_, index) => !installationRowExists[index]);

			// Publisher defaults stay bound to the immutable version creator, even if someone else
			// later claims the URL — same rule as get_secret_for_runtime, so health never says
			// "configured" where the runtime read would return null.
			let publisherRowExists = unconfiguredSecrets.map(() => false);
			if (unconfiguredSecrets.length > 0) {
				const repository = await ctx.db
					.query("plugins_publisher_repositories")
					.withIndex("by_repositoryUrl", (q) => q.eq("repositoryUrl", version.sourceRepositoryUrl))
					.first();
				if (repository && repository.ownerUserId === version.createdBy) {
					publisherRowExists = (
						await Promise.all(
							unconfiguredSecrets.map((secret) =>
								ctx.db
									.query("plugins_publisher_repository_secrets")
									.withIndex("by_repository_name", (q) => q.eq("repositoryId", repository._id).eq("name", secret.name))
									.first(),
							),
						)
					).map((row) => row !== null);
				}
			}
			for (const [index, secret] of unconfiguredSecrets.entries()) {
				if (!publisherRowExists[index]) {
					issues.push({ kind: "missing_secret", name: secret.name, description: secret.description });
				}
			}
		}

		// The notice is only for versions that declare no secrets[] but accepted the read
		// capability. Check installation-tier rows only: a publisher-tier check would tell a
		// workspace manager whether the publisher keeps secrets on this repo, an existence
		// oracle no manager-reachable surface exposes today.
		if (
			declaredSecrets.length === 0 &&
			installation.acceptedCapabilities.includes("plugin.secrets.read" satisfies plugins_Capability)
		) {
			const anyInstallationSecret = await ctx.db
				.query("plugins_workspace_installation_secrets")
				.withIndex("by_installation_name", (q) => q.eq("installationId", installation._id))
				.first();
			if (anyInstallationSecret === null) {
				issues.push({ kind: "secrets_capability_unconfigured" });
			}
		}

		// Flag only when the last PLUGIN_HEALTH_FAILING_RUN_COUNT finished runs all failed.
		// Queued and running rows must not count as finished, so take a larger slice and keep
		// the first finished ones.
		const recentActivities = await ctx.db
			.query("activities")
			.withIndex("by_source_installation_updatedAt", (q) => q.eq("source.installationId", installation._id))
			.order("desc")
			.take(PLUGIN_HEALTH_FAILING_RUN_COUNT * 4);
		const finishedActivities = recentActivities
			.filter((activity) => !activities_is_active(activity.status))
			.slice(0, PLUGIN_HEALTH_FAILING_RUN_COUNT);
		if (
			finishedActivities.length === PLUGIN_HEALTH_FAILING_RUN_COUNT &&
			finishedActivities.every((activity) => activity.status !== "succeeded")
		) {
			// Same audience and gate as list_recent_runs' errorMessage; no file details, so the
			// per-node content.read carve-out stays intact.
			issues.push({
				kind: "recent_runs_failing",
				failedCount: finishedActivities.length,
				latestErrorMessage: finishedActivities[0]!.errorMessage,
			});
		}

		return { issues };
	},
});

export const get_installation_mounts = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		installationId: v.id("plugins_workspace_installations"),
	},
	returns: v.union(
		v.null(),
		v.object({
			mounts: v.array(v.object({ mountId: v.string(), name: v.string() })),
			volumes: v.array(
				v.object({
					volumeId: v.id("plugins_volumes"),
					mountId: v.string(),
					mountName: v.union(v.string(), v.null()),
					volumeKey: v.string(),
					deleting: v.boolean(),
					published: v.union(
						v.null(),
						v.object({
							revision: v.union(v.string(), v.null()),
							publishedAt: v.union(v.number(), v.null()),
							fileCount: v.number(),
							bytes: v.number(),
						}),
					),
					staging: v.union(
						v.null(),
						v.object({
							stagingId: v.id("plugins_volume_generations"),
							revision: v.union(v.string(), v.null()),
							expiresAt: v.union(v.number(), v.null()),
							fileCount: v.number(),
							bytes: v.number(),
						}),
					),
				}),
			),
			usage: v.object({ fileCount: v.number(), bytes: v.number(), dailyFilesLeft: v.number() }),
			limits: v.object({
				copyFiles: v.number(),
				copyBytes: v.number(),
				installationFiles: v.number(),
				installationBytes: v.number(),
				dailyFiles: v.number(),
				volumesPerMount: v.number(),
				volumesPerInstallation: v.number(),
			}),
		}),
	),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) throw convex_error({ message: "Unauthenticated" });
		const context = await plugins_access_db_authorize_management(ctx, { ...args, userId: userAuth.id });
		if (context._nay?.message === "Unauthenticated") throw convex_error(context._nay);
		if (context._nay || !context._yay.installation) return null;
		const { installation, organization, workspace, defaultWorkspaceId } = context._yay;
		const [mounts, volumes, usage, dailyFilesLeft, canReadContent] = await Promise.all([
			ctx.db
				.query("plugins_mounts")
				.withIndex("by_installation_mountId", (q) => q.eq("installationId", installation._id))
				.collect(),
			ctx.db
				.query("plugins_volumes")
				.withIndex("by_organization_workspace_installation", (q) =>
					q
						.eq("organizationId", organization._id)
						.eq("workspaceId", workspace._id)
						.eq("installationId", installation._id),
				)
				.take(128),
			ctx.db
				.query("plugins_volume_usage")
				.withIndex("by_organization_workspace_installation", (q) =>
					q
						.eq("organizationId", organization._id)
						.eq("workspaceId", workspace._id)
						.eq("installationId", installation._id),
				)
				.unique(),
			rate_limiter_get_plugin_volume_daily_files_left(ctx, {
				key: `${organization._id}:${workspace._id}:${installation.pluginName}`,
				now: Date.now(),
			}),
			access_control_db_has_permission(ctx, {
				organizationId: organization._id,
				workspaceId: workspace._id,
				defaultWorkspaceId,
				organizationOwnerUserId: organization.ownerUserId,
				resource: { kind: "workspace", id: workspace._id },
				permission: "content.read",
				userId: userAuth.id,
			}),
		]);
		const mountNames = new Map(mounts.map((mount) => [mount.mountId, mount.name]));
		const copies = await Promise.all(
			volumes.map(async (volume) => {
				const [published, staging] = await Promise.all([
					volume.publishedGenerationId ? ctx.db.get("plugins_volume_generations", volume.publishedGenerationId) : null,
					ctx.db
						.query("plugins_volume_generations")
						.withIndex("by_volume_status", (q) => q.eq("volumeId", volume._id).eq("status", "staging"))
						.unique(),
				]);
				return {
					volumeId: volume._id,
					mountId: volume.mountId,
					mountName: mountNames.get(volume.mountId) ?? null,
					volumeKey: volume.volumeKey,
					deleting: volume.deleteRequestedAt !== null,
					published: published
						? {
								revision: canReadContent ? published.revision : null,
								publishedAt: published.publishedAt,
								fileCount: published.fileCount,
								bytes: published.bytes,
							}
						: null,
					staging:
						staging && staging.expiresAt !== null && staging.expiresAt > Date.now()
							? {
									stagingId: staging._id,
									revision: canReadContent ? staging.revision : null,
									expiresAt: staging.expiresAt,
									fileCount: staging.fileCount,
									bytes: staging.bytes,
								}
							: null,
				};
			}),
		);
		return {
			mounts: mounts.map((mount) => ({ mountId: mount.mountId, name: mount.name })),
			volumes: copies,
			usage: { fileCount: usage?.fileCount ?? 0, bytes: usage?.bytes ?? 0, dailyFilesLeft },
			limits: {
				copyFiles: 5_000,
				copyBytes: 30_000_000,
				installationFiles: 20_000,
				installationBytes: 200_000_000,
				dailyFiles: 10_000,
				volumesPerMount: 32,
				volumesPerInstallation: 128,
			},
		};
	},
});

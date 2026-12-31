// Event runs enter the workpool and are claimed by start_event_run.
// Invoke runs start directly in the HTTP request through start_invoke_run.
// Both call the plugin runner and settle through finish_event_run. During a run,
// the plugin uses its per-run `plr_` token to call allowed file and plugin-data APIs.
// A clean response may succeed without writing a file.
//
// Three credentials: PLUGIN_RUNNER_SECRET authenticates Convex → runner requests; the per-run
// `plr_` token (stored hashed on the run) authenticates plugin → public API calls; and the
// runner-internal /api/internal/plugins/host/* routes below additionally require
// PLUGIN_RUNNER_HOST_SECRET, so plugin code can never forge the runner-only secret and outbound
// telemetry calls.

import { Workpool } from "@convex-dev/workpool";
import { doc } from "convex-helpers/validators";
import type { RegisteredMutation } from "convex/server";
import { v } from "convex/values";
import { z } from "zod";

import { components, internal } from "./_generated/api.js";
import { internalAction, type ActionCtx, type MutationCtx } from "./_generated/server.js";
import { internalMutation } from "./functions.ts";
import type { Doc, Id } from "./_generated/dataModel.js";
import app_convex_schema from "./schema.ts";
import { type pluginRunnerApiSchema } from "common/api-schemas.ts";
import { Result } from "common/errors-as-values-utils.ts";
import { composite_id, should_never_happen, text_head } from "../shared/shared-utils.ts";
import { v_result } from "../server/convex-utils.ts";
import { files_get_utf8_byte_size, files_node_has_editable_text_content } from "../server/files.ts";
import { server_request_json_parse_and_validate } from "../server/server-utils.ts";
import { crypto_random_hex, crypto_sha256_hex, crypto_timing_safe_equal } from "../server/crypto-utils.ts";
import {
	activities_db_delete,
	activities_db_finish,
	activities_db_require_by_source_id,
	activities_db_start,
	activities_is_active,
} from "./activities_db.ts";
import { plugins_db_get_live_service_account } from "./plugins_service_accounts.ts";
import { access_control_create_file_checker, access_control_db_authorize_membership } from "./access_control.ts";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import {
	plugins_file_grants_db_ensure_pair,
	plugins_file_grants_db_validate_pair,
} from "../server/plugins-file-grants.ts";
import { plugins_scheduled_access_db_authorize_assignment } from "./plugins_scheduled_access.ts";
import { plugins_scheduled_runs_workpool } from "./plugins_schedules_db.ts";
import type { public_api_Scope } from "../shared/public-api.ts";
import type { plugins_decrypt_secret_for_runtime_Result } from "./plugins.ts";
// Type-only import: public_api.ts value-imports this module, so a value import here would be a
// runtime cycle.
import type { public_api_resolve_principal_Result } from "./public_api.ts";
import {
	type plugins_ConfigurationValue,
	plugins_event_matches_configuration,
	plugins_parse_installation_configuration_yaml,
	plugins_validate_secret_name,
} from "../shared/plugins.ts";
import { organizations_GLOBAL_ORGANIZATION_ID } from "../shared/organizations.ts";
import { users_SYSTEM_AUTHOR } from "../shared/users.ts";
import { files_db_resolve_scope } from "./files_scopes.ts";
import { files_saved_placement_db_get_node } from "../server/files-saved-placement.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). Do not keep request state in module-level values.
export const experimental_reuseContext = true;

// 10 minutes. The real execution ceiling is the Convex action timeout plus the runner request
// timeout below; the TTL only needs to cover queue wait on top of that. Runs past it are
// refused at start or timed out by shared Activity recovery.
const RUN_TTL_MS = 10 * 60 * 1000;
// 3 minutes.
const RUNNER_REQUEST_TIMEOUT_MS = 3 * 60 * 1000;
// 60 seconds: an invoke run is a synchronous request/response held open by a page, not queued
// work. The Activity holds the serialization lock, so a short TTL also bounds how long a
// crashed invoke can keep an endpoint busy before shared recovery frees it.
const INVOKE_RUN_TTL_MS = 60 * 1000;
// Mirror of the runner's LIMITS.bodyBytes. The exact wire body is measured before the fetch so
// an oversized invoke fails with a labeled error instead of a generic runner 413.
const RUNNER_BODY_MAX_BYTES = 64_000;
// The runner encodes the public JSON once; keep it as bytes below Convex's HTTP response limit.
const RUNNER_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
const RUNNER_SMALL_RESPONSE_MAX_BYTES = 8 * 1024;
const RUNNER_METADATA_MAX_BYTES = 2 * 1024;
const RUNNER_RESPONSE_BLOCK_BYTES = 64 * 1024;
// One shared transactional quota across every plugin-consuming call, whatever the route.
const MAX_API_CALLS = 20;
const MAX_CHAIN_RUNS = 20;
const CHAIN_TTL_MS = 30 * 60 * 1000;
const FOLLOW_UP_STATE_MAX_BYTES = 16 * 1024;
const RUNNER_ERROR_MESSAGE_MAX_CHARS = 500;

const UPLOAD_COMPLETED_EVENT_TYPE = "files.upload.completed" as const;
const RUN_REQUESTED_EVENT_TYPE = "files.run.requested" as const;
const ACCOUNT_DELETED_EVENT_TYPE = "users.account.deleted" as const;
const UI_INVOKE_EVENT_TYPE = "ui.invoke.requested" as const;
const SCHEDULE_EVENT_TYPE = "schedule.interval.elapsed" as const;
const FILELESS_EVENTS: ReadonlySet<Doc<"plugins_event_runs">["event"]> = new Set([
	ACCOUNT_DELETED_EVENT_TYPE,
	SCHEDULE_EVENT_TYPE,
]);

async function db_plugin_workspace_is_live(
	ctx: MutationCtx,
	args: { organizationId: Id<"organizations">; workspaceId: Id<"organizations_workspaces"> },
) {
	const workspace = await ctx.db.get("organizations_workspaces", args.workspaceId);
	return workspace?.organizationId === args.organizationId && workspace.pluginDataPurgeStartedAt === undefined;
}

async function db_ensure_file_pair(
	ctx: MutationCtx,
	args: { installation: Doc<"plugins_workspace_installations">; userId: Id<"users"> },
) {
	const { installation, userId } = args;
	const membership = await ctx.db
		.query("organizations_workspaces_users")
		.withIndex("by_user_organization_workspace_active", (q) =>
			q
				.eq("userId", userId)
				.eq("organizationId", installation.organizationId)
				.eq("workspaceId", installation.workspaceId)
				.eq("active", true),
		)
		.first();
	if (!membership || membership.pendingOrganizationRemoval) return Result({ _nay: { message: "Unauthorized" } });
	const authorized = await access_control_db_authorize_membership(ctx, {
		userAuth: { id: userId },
		membership,
		permission: null,
	});
	if (authorized._nay) return authorized;
	const pair = await plugins_file_grants_db_ensure_pair(ctx, {
		installation,
		membership,
		membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, membership),
	});
	return Result({ _yay: pair._id });
}

/**
 * Finite attempts on purpose: the executor catches everything and finishes the run failed, so a
 * retry only fires on a genuine crash (OOM/timeout) — the retried attempt then fails fast because
 * start_event_run refuses a run that is already "running".
 */
const plugin_event_execution_workpool = new Workpool(components.plugins_runtime_workpool, {
	maxParallelism: 4,
	retryActionsByDefault: true,
	defaultRetryBehavior: {
		initialBackoffMs: 10 * 1000,
		base: 2,
		maxAttempts: 3,
	} as const,
});

if (!process.env.PLUGIN_RUNNER_URL) {
	throw new Error("PLUGIN_RUNNER_URL is not set in Convex env");
}
const PLUGIN_RUNNER_URL = process.env.PLUGIN_RUNNER_URL;

if (!process.env.PLUGIN_RUNNER_SECRET) {
	throw new Error("PLUGIN_RUNNER_SECRET is not set in Convex env");
}
const PLUGIN_RUNNER_SECRET = process.env.PLUGIN_RUNNER_SECRET;

// Distinct from PLUGIN_RUNNER_SECRET on purpose: this one proves a host call came from the
// trusted runner shell (not from plugin code holding only its run token), so the two secrets
// must be rotatable independently.
if (!process.env.PLUGIN_RUNNER_HOST_SECRET) {
	throw new Error("PLUGIN_RUNNER_HOST_SECRET is not set in Convex env");
}
const PLUGIN_RUNNER_HOST_SECRET = process.env.PLUGIN_RUNNER_HOST_SECRET;

if (!process.env.VITE_CONVEX_HTTP_URL) {
	throw new Error("VITE_CONVEX_HTTP_URL is not set in Convex env");
}
const HOST_ORIGIN = process.env.VITE_CONVEX_HTTP_URL;

function get_bearer_token(request: Request) {
	const header = request.headers.get("Authorization");
	const prefix = "Bearer ";
	if (!header?.startsWith(prefix)) {
		return null;
	}
	return header.slice(prefix.length);
}

/**
 * Cached SHA-256 of the secret: the auth check compares this fixed-length digest against the
 * digest of the presented token so the constant-time compare leaks nothing about secret length.
 */
const get_plugin_runner_host_secret_hash = ((/* iife */) => {
	let hashPromise: Promise<string> | undefined;

	return function get_plugin_runner_host_secret_hash() {
		hashPromise ??= crypto_sha256_hex(PLUGIN_RUNNER_HOST_SECRET);
		return hashPromise;
	};
})();

/**
 * Convex db.patch treats an explicit `undefined` value as "unset this field", so an optional
 * patch field that may already hold a value written earlier must be omitted entirely rather
 * than passed as undefined. Inserts and function args don't need this: the serializer drops
 * undefined fields there.
 */
function pick_defined_props<T extends Record<string, unknown>>(obj: T) {
	return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined)) as {
		[K in keyof T]?: Exclude<T[K], undefined>;
	};
}

/**
 * The single decision point for plugin dispatch on a finalized upload: checks eligibility itself
 * and enqueues one run per enabled installation subscribed to the upload's content type.
 * Ineligible uploads (non-file node, reserved tenant scope, missing content type, nothing
 * subscribed, already-dispatched event) are a normal `enqueued: 0` outcome, not an error. The
 * upload's own pipeline state (`processingWorkId`) is the caller's concern, not this function's.
 */
export async function plugins_runtime_db_enqueue_upload_completed_runs(
	ctx: MutationCtx,
	args: {
		asset: Doc<"files_r2_assets">;
		fileNode: Doc<"files_nodes">;
		eventId: string;
	},
) {
	if (
		args.fileNode.assetId !== args.asset._id ||
		args.fileNode.kind !== "file" ||
		files_node_has_editable_text_content(args.fileNode)
	) {
		return { enqueued: 0 };
	}

	if (!args.asset.r2Key) {
		const errorMessage = "asset.r2Key is not set for plugin upload event";
		console.error(errorMessage, { assetId: args.asset._id });
		throw should_never_happen(errorMessage, { assetId: args.asset._id });
	}

	// Global, mount, and system assets are not user uploads.
	const { organizationId, createdBy } = args.asset;
	const scope = files_db_resolve_scope(ctx, args.asset.workspaceId);
	if (
		organizationId === organizations_GLOBAL_ORGANIZATION_ID ||
		scope.kind !== "workspace" ||
		createdBy === users_SYSTEM_AUTHOR
	) {
		return { enqueued: 0 };
	}
	const workspaceId = scope.workspaceId;
	if (!(await db_plugin_workspace_is_live(ctx, { organizationId, workspaceId }))) {
		return { enqueued: 0 };
	}

	// A file a plugin service stored is not a member upload: it must not fan out into other
	// plugins' backends. Editable-text service uploads reach here only when their conversion fell
	// back to a stored blob, and non-text ones only after a rename raced the R2 event.
	const serviceAttempt = await ctx.db
		.query("plugin_service_storage_attempts")
		.withIndex("by_asset", (q) => q.eq("assetId", args.asset._id))
		.first();
	if (serviceAttempt) {
		return { enqueued: 0 };
	}

	const contentType = args.fileNode.contentType;
	if (!contentType) {
		return { enqueued: 0 };
	}

	// Check what installed plugins can be triggered on this upload.
	const handlers = await ctx.db
		.query("plugins_workspace_event_handlers")
		.withIndex("by_scope_event_contentType_createdAt_name", (q) =>
			q
				.eq("organizationId", organizationId)
				.eq("workspaceId", workspaceId)
				.eq("event", UPLOAD_COMPLETED_EVENT_TYPE)
				.eq("contentType", contentType),
		)
		.collect();

	// Load each handler's installation and version. The version owns the generic filters that the
	// host applies to plugin-owned YAML before it creates a run.
	const candidateReads = await Promise.all(
		handlers.map(async (handler) => {
			const [installation, version] = await Promise.all([
				ctx.db.get("plugins_workspace_installations", handler.installationId),
				ctx.db.get("plugins_versions", handler.pluginVersionId),
			]);
			return { handler, installation, version };
		}),
	);

	const candidates: Array<{
		installation: Doc<"plugins_workspace_installations">;
		version: Doc<"plugins_versions">;
	}> = [];
	for (const { handler, installation, version } of candidateReads) {
		if (!installation || !version || installation.status !== "enabled" || !version.backendEntrypointFile) {
			continue;
		}

		const event = version.events.find(
			(versionEvent) => versionEvent.type === handler.event && versionEvent.contentTypes.includes(contentType),
		);
		if (!event) {
			continue;
		}

		let configuration: plugins_ConfigurationValue = null;
		if (installation.configurationYaml !== null) {
			const parsed = plugins_parse_installation_configuration_yaml({
				configurationYaml: installation.configurationYaml,
				events: version.events,
				mounts: version.mounts,
			});
			// Supported writes validate this YAML against the immutable version. Keep an unreachable
			// bad installation isolated so it cannot block upload finalization or other plugins.
			if (parsed._nay) {
				console.error("Installed plugin configuration is invalid", {
					installationId: installation._id,
					pluginVersionId: version._id,
					message: parsed._nay.message,
				});
				continue;
			}
			configuration = parsed._yay.configuration;
		}
		if (
			!plugins_event_matches_configuration({
				configuration,
				event,
				source: { path: args.fileNode.path },
			})
		) {
			continue;
		}
		candidates.push({ installation, version });
	}

	const now = Date.now();
	let enqueued = 0;

	for (const candidate of candidates) {
		if (
			!(await plugins_db_get_live_service_account(ctx, {
				installation: candidate.installation,
				serviceAccountId: candidate.installation.serviceAccountId,
			}))
		) {
			continue;
		}
		// Skip if this installation already ran for this upload: an asset is uploaded only once, so
		// a second upload-completed event can only be an R2 redelivery (with a fresh event id).
		// Note: this dedupe on (asset, installation) only works for once-per-asset events; a
		// repeatable event (e.g. a future file edit) must dedupe on a per-occurrence key instead.
		const existingPluginRun = await ctx.db
			.query("plugins_event_runs")
			.withIndex("by_asset_event_installation", (q) =>
				q
					.eq("assetId", args.asset._id)
					.eq("event", UPLOAD_COMPLETED_EVENT_TYPE)
					.eq("installationId", candidate.installation._id),
			)
			.first();
		if (existingPluginRun) {
			continue;
		}
		const filePair = await db_ensure_file_pair(ctx, { installation: candidate.installation, userId: createdBy });
		if (filePair._nay) continue;

		// Create a run with a work id that allows the queued work to be cancelled later.
		const runId = await ctx.db.insert("plugins_event_runs", {
			organizationId,
			workspaceId,
			assetId: args.asset._id,
			fileNodeId: args.fileNode._id,
			actorUserId: createdBy,
			filePairId: filePair._yay,
			installationId: candidate.installation._id,
			serviceAccountId: candidate.installation.serviceAccountId,
			pluginVersionId: candidate.version._id,
			event: UPLOAD_COMPLETED_EVENT_TYPE,
			eventId: composite_id("plugin", "upload_completed", args.eventId, String(candidate.installation._id)),
			acceptedCapabilities: candidate.installation.acceptedCapabilities,
			apiCallCount: 0,
			outputWriteCount: 0,
		});
		await activities_db_start(ctx, {
			organizationId,
			workspaceId,
			userId: createdBy,
			startedByUserId: createdBy,
			source: {
				kind: "plugin_run",
				id: runId,
				installationId: candidate.installation._id,
				pluginName: candidate.version.name,
				event: UPLOAD_COMPLETED_EVENT_TYPE,
			},
			title: candidate.version.displayName,
			targets: [],
			visibility: "shared",
			feedVisible: false,
			status: "queued",
			resultKind: "plugin_result",
			deadlineAt: now + RUN_TTL_MS,
			now,
		});

		const workId = await plugin_event_execution_workpool.enqueueAction(
			ctx,
			internal.plugins_runtime.execute_upload_completed_event_run,
			{
				runId,
			},
		);
		await ctx.db.patch("plugins_event_runs", runId, {
			workId,
		});

		enqueued += 1;
	}

	return { enqueued };
}

export async function plugins_runtime_db_enqueue_manual_run(
	ctx: MutationCtx,
	args: {
		startedByUserId?: Id<"users">;
		asset: Doc<"files_r2_assets">;
		fileNode: Doc<"files_nodes">;
		installation: Doc<"plugins_workspace_installations">;
	},
) {
	if (
		args.installation.status !== "enabled" ||
		!(await db_plugin_workspace_is_live(ctx, args.installation)) ||
		!(await plugins_db_get_live_service_account(ctx, {
			installation: args.installation,
			serviceAccountId: args.installation.serviceAccountId,
		}))
	) {
		return Result({ _nay: { message: "Not found" } });
	}
	const version = await ctx.db.get("plugins_versions", args.installation.pluginVersionId);
	if (!version) {
		return Result({ _nay: { message: "Not found" } });
	}
	if (!version.backendEntrypointFile) {
		return Result({ _nay: { message: "Plugin cannot process files" } });
	}

	// Manual runs never dedupe by eventId, but at most one live run may exist per
	// installation+file across both trigger sources. Expired queued/running docs
	// (start_event_run refuses them) must not block a re-run forever.
	const now = Date.now();
	for (const event of [UPLOAD_COMPLETED_EVENT_TYPE, RUN_REQUESTED_EVENT_TYPE] as const) {
		const recentPluginRuns = await ctx.db
			.query("plugins_event_runs")
			.withIndex("by_asset_event_installation", (q) =>
				q.eq("assetId", args.asset._id).eq("event", event).eq("installationId", args.installation._id),
			)
			.order("desc")
			.take(5);
		const recentActivities = await Promise.all(
			recentPluginRuns.map((pluginRun) => activities_db_require_by_source_id(ctx, pluginRun._id)),
		);
		if (recentActivities.some((activity) => activities_is_active(activity.status) && activity.deadlineAt > now)) {
			return Result({ _nay: { message: "A run for this plugin is already pending for this file" } });
		}
	}

	const filePair = await db_ensure_file_pair(ctx, {
		installation: args.installation,
		userId: args.installation.installedBy,
	});
	if (filePair._nay) return filePair;
	const runId = await ctx.db.insert("plugins_event_runs", {
		organizationId: args.installation.organizationId,
		workspaceId: args.installation.workspaceId,
		assetId: args.asset._id,
		fileNodeId: args.fileNode._id,
		// Unlike the upload path (asset creator), admin-triggered manual runs attribute output writes
		// to the plugin's installer.
		actorUserId: args.installation.installedBy,
		filePairId: filePair._yay,
		installationId: args.installation._id,
		serviceAccountId: args.installation.serviceAccountId,
		pluginVersionId: version._id,
		event: RUN_REQUESTED_EVENT_TYPE,
		eventId: composite_id("plugin", "run_requested", crypto.randomUUID(), String(args.installation._id)),
		acceptedCapabilities: args.installation.acceptedCapabilities,
		apiCallCount: 0,
		outputWriteCount: 0,
	});
	await activities_db_start(ctx, {
		organizationId: args.installation.organizationId,
		workspaceId: args.installation.workspaceId,
		userId: args.installation.installedBy,
		startedByUserId: args.startedByUserId,
		source: {
			kind: "plugin_run",
			id: runId,
			installationId: args.installation._id,
			pluginName: version.name,
			event: RUN_REQUESTED_EVENT_TYPE,
		},
		title: version.displayName,
		targets: [],
		visibility: "shared",
		feedVisible: false,
		status: "queued",
		resultKind: "plugin_result",
		deadlineAt: now + RUN_TTL_MS,
		now,
	});

	const workId = await plugin_event_execution_workpool.enqueueAction(
		ctx,
		internal.plugins_runtime.execute_upload_completed_event_run,
		{
			runId,
		},
	);
	await ctx.db.patch("plugins_event_runs", runId, {
		workId,
	});

	return Result({ _yay: { runId } });
}

/**
 * Tell every plugin that stores this user's id that the account is gone.
 *
 * Runs after the user is tombstoned and while the user doc still exists, so a handler can still read
 * them. It is scheduled rather than run inside the deletion mutation: the deletion path is a
 * user-facing transaction, and the fan-out size is one run per workspace the user belonged to that
 * has a subscribed plugin installed. One workspace is one run; a user in 50 such workspaces is 50.
 *
 * The plugin's own documents keep the user's id. This event only says the id no longer resolves to a
 * user, so the plugin can render them as deleted without rewriting its whole store.
 */
export const enqueue_account_deleted_runs = internalMutation({
	args: {
		userId: v.id("users"),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// Memberships are deactivated by the same mutation that schedules this, so read them by user
		// rather than by active membership.
		const memberships = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_user_organization_workspace_active", (q) => q.eq("userId", args.userId))
			.collect();

		const now = Date.now();
		for (const membership of memberships) {
			if (!(await db_plugin_workspace_is_live(ctx, membership))) {
				continue;
			}
			// The event carries no file, so its handler rows carry no content type. That is an ordinary
			// equality on the same dispatch index, not a scan.
			const handlers = await ctx.db
				.query("plugins_workspace_event_handlers")
				.withIndex("by_scope_event_contentType_createdAt_name", (q) =>
					q
						.eq("organizationId", membership.organizationId)
						.eq("workspaceId", membership.workspaceId)
						.eq("event", ACCOUNT_DELETED_EVENT_TYPE)
						.eq("contentType", undefined),
				)
				.collect();

			for (const handler of handlers) {
				const [installation, version] = await Promise.all([
					ctx.db.get("plugins_workspace_installations", handler.installationId),
					ctx.db.get("plugins_versions", handler.pluginVersionId),
				]);
				if (!installation || !version || installation.status !== "enabled" || !version.backendEntrypointFile) {
					continue;
				}
				if (
					!(await plugins_db_get_live_service_account(ctx, {
						installation,
						serviceAccountId: installation.serviceAccountId,
					}))
				) {
					continue;
				}

				const runId = await ctx.db.insert("plugins_event_runs", {
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					actorUserId: args.userId,
					filePairId: null,
					installationId: installation._id,
					serviceAccountId: installation.serviceAccountId,
					pluginVersionId: version._id,
					event: ACCOUNT_DELETED_EVENT_TYPE,
					eventId: composite_id("plugin", "account_deleted", String(args.userId), String(installation._id)),
					acceptedCapabilities: installation.acceptedCapabilities,
					apiCallCount: 0,
					outputWriteCount: 0,
				});
				await activities_db_start(ctx, {
					organizationId: membership.organizationId,
					workspaceId: membership.workspaceId,
					userId: args.userId,
					source: {
						kind: "plugin_run",
						id: runId,
						installationId: installation._id,
						pluginName: version.name,
						event: ACCOUNT_DELETED_EVENT_TYPE,
					},
					title: version.displayName,
					targets: [],
					visibility: "shared",
					feedVisible: false,
					status: "queued",
					resultKind: "plugin_result",
					deadlineAt: now + RUN_TTL_MS,
					now,
				});

				const workId = await plugin_event_execution_workpool.enqueueAction(
					ctx,
					internal.plugins_runtime.execute_upload_completed_event_run,
					{ runId },
				);
				await ctx.db.patch("plugins_event_runs", runId, {
					workId,
				});
			}
		}

		return null;
	},
});

async function db_enqueue_scheduled_run(
	ctx: MutationCtx,
	args: {
		installation: Doc<"plugins_workspace_installations">;
		version: Doc<"plugins_versions">;
		membership: Doc<"organizations_workspaces_users">;
		grant: Doc<"access_control_permission_grants">;
		intervalMinutes: number;
		dueAt: number;
		now: number;
		parent?: Doc<"plugins_event_runs">;
	},
) {
	const { installation, version, membership, grant, parent, now } = args;
	// A follow-up keeps its parent's pin. Queued work never adopts a new pair.
	const filePairId = parent
		? parent.filePairId
		: (
				await plugins_file_grants_db_ensure_pair(ctx, {
					installation,
					membership,
					membershipLifetime: grant.runAs!.membershipLifetime,
				})
			)._id;
	const runId = await ctx.db.insert("plugins_event_runs", {
		organizationId: installation.organizationId,
		workspaceId: installation.workspaceId,
		actorUserId: membership.userId,
		filePairId,
		installationId: installation._id,
		serviceAccountId: installation.serviceAccountId,
		pluginVersionId: version._id,
		event: SCHEDULE_EVENT_TYPE,
		eventId: parent ? `follow_up:${parent._id}` : `schedule:${installation._id}:${args.dueAt}`,
		serializationKey: "schedule",
		acceptedCapabilities: parent?.acceptedCapabilities ?? installation.acceptedCapabilities,
		runAsGrantId: grant._id,
		runAsMembershipId: membership._id,
		runAsMembershipLifetime: grant.runAs!.membershipLifetime,
		scheduleIntervalMinutes: args.intervalMinutes,
		scheduleDueAt: args.dueAt,
		chainRootRunId: parent?.chainRootRunId,
		chainIndex: parent ? parent.chainIndex! + 1 : 0,
		chainStartedAt: parent?.chainStartedAt,
		chainInputState: parent ? parent.followUpState : null,
		apiCallCount: 0,
		outputWriteCount: 0,
	});
	if (!parent) await ctx.db.patch("plugins_event_runs", runId, { chainRootRunId: runId });
	await activities_db_start(ctx, {
		organizationId: installation.organizationId,
		workspaceId: installation.workspaceId,
		userId: membership.userId,
		membershipId: membership._id,
		membershipLifetime: grant.runAs!.membershipLifetime,
		source: {
			kind: "plugin_run",
			id: runId,
			installationId: installation._id,
			pluginName: version.name,
			event: SCHEDULE_EVENT_TYPE,
			serializationKey: "schedule",
		},
		title: version.displayName,
		targets: [],
		visibility: "requester",
		feedVisible: false,
		status: "queued",
		resultKind: "plugin_result",
		deadlineAt: Math.min(now + RUN_TTL_MS, parent ? parent.chainStartedAt! + CHAIN_TTL_MS : Infinity),
		now,
	});
	const workId = await plugins_scheduled_runs_workpool.enqueueAction(
		ctx,
		internal.plugins_runtime.execute_upload_completed_event_run,
		{ runId },
	);
	await ctx.db.patch("plugins_event_runs", runId, { workId });
	return runId;
}

export const dispatch_due_schedules = internalMutation({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		const now = Date.now();
		const [handlers, livePages] = await Promise.all([
			ctx.db
				.query("plugins_workspace_event_handlers")
				.withIndex("by_event_nextRunAt", (q) =>
					q.eq("event", SCHEDULE_EVENT_TYPE).gt("nextRunAt", undefined).lte("nextRunAt", now),
				)
				.take(20),
			Promise.all(
				(["queued", "running", "stopping"] as const).map((status) =>
					ctx.db
						.query("activities")
						.withIndex("by_source_kind_event_status_deadline_organization", (q) =>
							q
								.eq("source.kind", "plugin_run")
								.eq("source.event", SCHEDULE_EVENT_TYPE)
								.eq("status", status)
								.gt("deadlineAt", now),
						)
						.take(5),
				),
			),
		]);
		const liveActivities = livePages.flat();
		let liveCount = liveActivities.length;
		const busyOrganizations = new Set(liveActivities.map((activity) => activity.organizationId));
		const busyInstallations = new Set(
			liveActivities.map((activity) =>
				activity.source.kind === "plugin_run" ? activity.source.installationId : undefined,
			),
		);
		for (const handler of handlers) {
			const [installation, version] = await Promise.all([
				ctx.db.get("plugins_workspace_installations", handler.installationId),
				ctx.db.get("plugins_versions", handler.pluginVersionId),
			]);
			const configuration =
				version && installation?.configurationYaml
					? plugins_parse_installation_configuration_yaml({
							configurationYaml: installation.configurationYaml,
							events: version.events,
							mounts: version.mounts,
						})
					: null;
			// Invalid or removed settings still leave the due page for the next tick.
			const intervalMinutes = configuration?._yay?.scheduleIntervalMinutes ?? 15;
			const assignment =
				installation &&
				version?.backendEntrypointFile &&
				configuration?._yay?.scheduleIntervalMinutes &&
				installation.pluginVersionId === version._id &&
				installation.organizationId === handler.organizationId &&
				installation.workspaceId === handler.workspaceId
					? await plugins_scheduled_access_db_authorize_assignment(ctx, { installation })
					: null;
			if (!assignment?._yay) {
				await ctx.db.patch("plugins_workspace_event_handlers", handler._id, {
					nextRunAt: now + intervalMinutes * 60_000,
				});
				continue;
			}
			if (busyInstallations.has(installation!._id)) {
				await ctx.db.patch("plugins_workspace_event_handlers", handler._id, { nextRunAt: now + 60_000 });
				continue;
			}
			// A full deployment keeps the oldest valid due handler first in the queue.
			if (liveCount >= 4) break;
			if (busyOrganizations.has(handler.organizationId)) {
				await ctx.db.patch("plugins_workspace_event_handlers", handler._id, { nextRunAt: now + 60_000 });
				continue;
			}
			await db_enqueue_scheduled_run(ctx, {
				installation: installation!,
				...assignment._yay,
				intervalMinutes,
				dueAt: handler.nextRunAt!,
				now,
			});
			const jitter = Math.floor(Math.random() * Math.min(intervalMinutes * 6_000, 5 * 60_000));
			await ctx.db.patch("plugins_workspace_event_handlers", handler._id, {
				nextRunAt: now + intervalMinutes * 60_000 + jitter,
			});
			liveCount += 1;
			busyOrganizations.add(handler.organizationId);
			busyInstallations.add(installation!._id);
		}
		return null;
	},
});

export const start_event_run = internalMutation({
	args: {
		runId: v.id("plugins_event_runs"),
		apiTokenHash: v.string(),
	},
	returns: v_result({
		_yay: v.object({
			pluginRun: doc(app_convex_schema, "plugins_event_runs"),
			asset: v.union(doc(app_convex_schema, "files_r2_assets"), v.null()),
			fileNode: v.union(doc(app_convex_schema, "files_nodes"), v.null()),
			installation: doc(app_convex_schema, "plugins_workspace_installations"),
			version: doc(app_convex_schema, "plugins_versions"),
			outboundOrigins: v.array(v.string()),
		}),
	}),
	handler: async (ctx, args) => {
		const pluginRun = await ctx.db.get("plugins_event_runs", args.runId);
		if (!pluginRun) {
			return Result({ _nay: { message: "Not found" } });
		}
		const activity = await activities_db_require_by_source_id(ctx, pluginRun._id);
		if (activity.status !== "queued") {
			// A "running" run here means a previous executor attempt crashed mid-run and the
			// workpool retried; the retry must not restart the run.
			return Result({ _nay: { message: activity.status === "running" ? "Run was interrupted" : "Not found" } });
		}
		if (activity.deadlineAt <= Date.now()) {
			return Result({ _nay: { message: "Run expired" } });
		}

		const [asset, fileNode, installation, version, workspace] = await Promise.all([
			pluginRun.assetId ? ctx.db.get("files_r2_assets", pluginRun.assetId) : null,
			pluginRun.fileNodeId ? files_saved_placement_db_get_node(ctx.db, pluginRun.fileNodeId) : null,
			ctx.db.get("plugins_workspace_installations", pluginRun.installationId),
			ctx.db.get("plugins_versions", pluginRun.pluginVersionId),
			ctx.db.get("organizations_workspaces", pluginRun.workspaceId),
		]);
		if (
			!installation ||
			!workspace ||
			workspace.organizationId !== pluginRun.organizationId ||
			workspace.pluginDataPurgeStartedAt !== undefined ||
			installation.status !== "enabled" ||
			!version ||
			!version.backendEntrypointFile
		) {
			return Result({ _nay: { message: "Not found" } });
		}
		// Queued code must not use a newer installation's settings or consent.
		if (installation.pluginVersionId !== pluginRun.pluginVersionId) {
			return Result({ _nay: { message: "Plugin version changed before the run started" } });
		}
		// A file event whose file is gone has nothing to run on. An event that never named a file is
		// not missing anything.
		if (!FILELESS_EVENTS.has(pluginRun.event) && (!asset || !fileNode)) {
			return Result({ _nay: { message: "Not found" } });
		}
		if (
			!(await plugins_db_get_live_service_account(ctx, { installation, serviceAccountId: pluginRun.serviceAccountId }))
		) {
			return Result({ _nay: { message: "Not found" } });
		}
		// Account-deleted callbacks carry no Files authority. Every other run keeps its queued pair.
		if (pluginRun.event !== ACCOUNT_DELETED_EVENT_TYPE) {
			if (!pluginRun.filePairId) {
				return Result({ _nay: { message: "File access changed. Start a new plugin run." } });
			}
			if (
				!(await plugins_file_grants_db_validate_pair(ctx, {
					pairId: pluginRun.filePairId,
					installationId: installation._id,
					userId: pluginRun.actorUserId,
				}))
			) {
				return Result({ _nay: { message: "Unauthorized" } });
			}
			// The runner receives source metadata before it makes a Files API call.
			if (fileNode) {
				const checker = access_control_create_file_checker(ctx, {
					organizationId: pluginRun.organizationId,
					workspaceId: pluginRun.workspaceId,
					subject: { kind: "plugin_pair", pairId: pluginRun.filePairId },
				});
				if (!(await checker.can(fileNode, "content.read"))) {
					return Result({
						_nay: {
							message: `The plugin cannot read ${fileNode.path}. Choose this file or its folder in My file permissions.`,
						},
					});
				}
			}
		}

		const now = Date.now();
		let deadlineAt = activity.deadlineAt;
		let chainStartedAt = pluginRun.chainStartedAt;
		if (pluginRun.event === SCHEDULE_EVENT_TYPE) {
			const assignment = await plugins_scheduled_access_db_authorize_assignment(ctx, { installation, run: pluginRun });
			if (assignment._nay) return assignment;
			chainStartedAt ??= now;
			if (pluginRun.chainIndex! >= MAX_CHAIN_RUNS || chainStartedAt + CHAIN_TTL_MS <= now)
				return Result({ _nay: { message: "Plugin run chain limit exceeded" } });
			deadlineAt = Math.min(deadlineAt, chainStartedAt + CHAIN_TTL_MS);
		}
		await ctx.db.patch("plugins_event_runs", pluginRun._id, {
			apiTokenHash: args.apiTokenHash,
			// The API token stays valid for the life of the run; a shorter TTL would silently cut
			// off API access mid-run for plugins that outlive it.
			apiTokenExpiresAt: deadlineAt,
			...(pluginRun.event === SCHEDULE_EVENT_TYPE ? { chainStartedAt } : {}),
		});
		await ctx.db.patch("activities", activity._id, {
			status: "running",
			startedAt: now,
			deadlineAt,
			updatedAt: now,
		});

		const patchedPluginRun = await ctx.db.get("plugins_event_runs", pluginRun._id);
		if (!patchedPluginRun) {
			// Unreachable: the run was patched in this same transaction.
			throw should_never_happen("plugins_event_runs doc missing right after patch", { runId: pluginRun._id });
		}

		return Result({
			_yay: {
				pluginRun: patchedPluginRun,
				asset,
				fileNode,
				installation,
				version,
				// The origins the installer consented to are the only ones the plugin may fetch from;
				// a version can only change them through a new install/update consent.
				outboundOrigins: installation.acceptedOutboundOrigins,
			},
		});
	},
});

type start_event_run_Result =
	typeof start_event_run extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

// Caller serialization keys share the endpoint path character rule: visible ASCII (no spaces),
// bounded.
const INVOKE_CALLER_KEY_REGEX = /^[\x21-\x7E]{1,128}$/u;

/**
 * Claims the serialization lock and creates a running invoke run in one transaction. Its
 * Activity holds the lock, so no separate lock table is needed. A second invoke with the same
 * live key finds this doc and answers busy. Two invokes racing on the same key conflict on
 * Convex's transaction retry. The loser re-runs and finds the winner's doc.
 *
 * Everything the plugin_ui token proved at mint time is revalidated here because consent,
 * enablement, or the installed version can change between mint and invoke.
 */
export const start_invoke_run = internalMutation({
	args: {
		sessionId: v.id("plugins_ui_sessions"),
		sessionTokenHash: v.string(),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		serviceAccountId: v.id("access_control_service_accounts"),
		installationId: v.id("plugins_workspace_installations"),
		pluginVersionId: v.id("plugins_versions"),
		userId: v.id("users"),
		endpointId: v.string(),
		callerSerializationKey: v.union(v.string(), v.null()),
		apiTokenHash: v.string(),
	},
	returns: v_result({
		_yay: v.object({
			pluginRun: doc(app_convex_schema, "plugins_event_runs"),
			installation: doc(app_convex_schema, "plugins_workspace_installations"),
			version: doc(app_convex_schema, "plugins_versions"),
			outboundOrigins: v.array(v.string()),
			endpointPath: v.string(),
		}),
		_nay: {
			data: v.object({ retryAfterMs: v.number() }),
		},
	}),
	handler: async (ctx, args) => {
		if (!(await db_plugin_workspace_is_live(ctx, args))) {
			return Result({ _nay: { message: "Not found" } });
		}

		const installation = await ctx.db.get("plugins_workspace_installations", args.installationId);
		if (
			!installation ||
			installation.organizationId !== args.organizationId ||
			installation.workspaceId !== args.workspaceId ||
			installation.status !== "enabled" ||
			// The session was minted against one version; an upgrade in between must not let the
			// old page invoke the new version's endpoints.
			installation.pluginVersionId !== args.pluginVersionId
		) {
			return Result({ _nay: { message: "Not found" } });
		}
		if (!installation.acceptedCapabilities.includes("plugin.backend.invoke")) {
			return Result({ _nay: { message: "Permission denied" } });
		}
		if (!(await plugins_db_get_live_service_account(ctx, { installation, serviceAccountId: args.serviceAccountId }))) {
			return Result({ _nay: { message: "Not found" } });
		}
		const session = await ctx.db.get("plugins_ui_sessions", args.sessionId);
		if (
			!session ||
			session.tokenHash !== args.sessionTokenHash ||
			session.expiresAt <= Date.now() ||
			session.organizationId !== args.organizationId ||
			session.workspaceId !== args.workspaceId ||
			session.installationId !== installation._id ||
			session.pluginVersionId !== args.pluginVersionId ||
			session.serviceAccountId !== args.serviceAccountId ||
			session.userId !== args.userId
		) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}
		if (
			!(await plugins_file_grants_db_validate_pair(ctx, {
				pairId: session.filePairId,
				installationId: installation._id,
				userId: args.userId,
			}))
		) {
			return Result({ _nay: { message: "Unauthorized" } });
		}

		const version = await ctx.db.get("plugins_versions", installation.pluginVersionId);
		if (!version || !version.backendEntrypointFile) {
			return Result({ _nay: { message: "Not found" } });
		}
		const endpoint = version.endpoints.find((entry) => entry.id === args.endpointId);
		if (!endpoint) {
			return Result({ _nay: { message: "Endpoint not found" } });
		}

		// The run reads and writes with the invoking member's eyes, so that member must still be
		// a live member of the workspace.
		const membership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_user_organization_workspace_active", (q) =>
				q
					.eq("userId", args.userId)
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId)
					.eq("active", true),
			)
			.first();
		if (!membership || membership.pendingOrganizationRemoval) {
			return Result({ _nay: { message: "Permission denied" } });
		}
		const authorized = await access_control_db_authorize_membership(ctx, {
			userAuth: { id: args.userId },
			membership,
			permission: "content.write",
		});
		if (authorized._nay) return authorized;

		let lockKey: string;
		if (endpoint.serialization === "caller-key") {
			if (args.callerSerializationKey === null) {
				return Result({ _nay: { message: "This endpoint requires a serialization key" } });
			}
			if (!INVOKE_CALLER_KEY_REGEX.test(args.callerSerializationKey)) {
				return Result({
					_nay: { message: "Serialization keys must be visible ASCII (no spaces) up to 128 characters" },
				});
			}
			lockKey = `${endpoint.id}:${args.callerSerializationKey}`;
		} else {
			lockKey = "installation";
		}

		// The deadline releases an expired lock before the recovery cron settles its run.
		const now = Date.now();
		for (const status of ["queued", "running", "stopping"] as const) {
			const recentActivities = await ctx.db
				.query("activities")
				.withIndex("by_source_installation_serializationKey_status", (q) =>
					q.eq("source.installationId", installation._id).eq("source.serializationKey", lockKey).eq("status", status),
				)
				.order("desc")
				.take(5);
			const liveActivity = recentActivities.find((activity) => activity.deadlineAt > now);
			if (liveActivity) {
				return Result({
					_nay: {
						name: "busy",
						message: "Another invoke is already running for this endpoint",
						data: { retryAfterMs: Math.max(0, liveActivity.deadlineAt - now) },
					},
				});
			}
		}

		// Invoke runs skip the queue: the caller is holding an open HTTP request, so the run
		// starts running in the same transaction that claims the lock.
		const runId = await ctx.db.insert("plugins_event_runs", {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			actorUserId: args.userId,
			filePairId: session.filePairId,
			installationId: installation._id,
			serviceAccountId: installation.serviceAccountId,
			pluginVersionId: version._id,
			event: UI_INVOKE_EVENT_TYPE,
			eventId: composite_id("plugin", "ui_invoke", crypto.randomUUID(), String(installation._id)),
			endpointId: endpoint.id,
			serializationKey: lockKey,
			apiTokenHash: args.apiTokenHash,
			apiTokenExpiresAt: now + INVOKE_RUN_TTL_MS,
			acceptedCapabilities: installation.acceptedCapabilities,
			apiCallCount: 0,
			outputWriteCount: 0,
		});
		await activities_db_start(ctx, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			userId: args.userId,
			startedByUserId: args.userId,
			source: {
				kind: "plugin_run",
				id: runId,
				installationId: installation._id,
				pluginName: version.name,
				event: UI_INVOKE_EVENT_TYPE,
				serializationKey: lockKey,
			},
			title: version.displayName,
			targets: [],
			visibility: "shared",
			feedVisible: false,
			status: "running",
			resultKind: "plugin_result",
			deadlineAt: now + INVOKE_RUN_TTL_MS,
			now,
		});

		const pluginRun = await ctx.db.get("plugins_event_runs", runId);
		if (!pluginRun) {
			// Unreachable: the run was inserted in this same transaction.
			throw should_never_happen("plugins_event_runs doc missing right after insert", { runId });
		}

		return Result({
			_yay: {
				pluginRun,
				installation,
				version,
				// The origins the installer consented to are the only ones the plugin may fetch from.
				outboundOrigins: installation.acceptedOutboundOrigins,
				endpointPath: endpoint.path,
			},
		});
	},
});

export type start_invoke_run_Result =
	typeof start_invoke_run extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * Terminalization side effects shared by finish_event_run and Activity recovery: any call the
 * plugin left started is settled failed, and any write stage it left unpublished is scheduled for
 * cleanup. Bounded by the 20-call invariant (calls and stages both descend from consumed
 * call slots).
 */
async function db_terminalize_run_leftovers(ctx: MutationCtx, args: { runId: Id<"plugins_event_runs">; now: number }) {
	const [calls, stages] = await Promise.all([
		ctx.db
			.query("plugins_event_run_calls")
			.withIndex("by_run_sequence", (q) => q.eq("runId", args.runId))
			.take(MAX_API_CALLS),
		ctx.db
			.query("public_api_file_write_stages")
			.withIndex("by_run", (q) => q.eq("runId", args.runId))
			.collect(),
	]);
	await Promise.all([
		...calls
			.filter((call) => call.status === "started")
			.map((call) =>
				ctx.db.patch("plugins_event_run_calls", call._id, {
					status: "failed",
					errorCode: "run_ended",
					errorMessage: "Run ended before the call finished",
					finishedAt: args.now,
					elapsedMs: args.now - call.startedAt,
					updatedAt: args.now,
				}),
			),
		...stages.map((stage) =>
			ctx.scheduler.runAfter(0, internal.public_api.cleanup_file_write_stage, { stageId: stage._id }),
		),
	]);
}

export const finish_event_run = internalMutation({
	args: {
		runId: v.id("plugins_event_runs"),
		// "failed" or "timed_out" reports a failure the executor already classified (start refused, backend
		// missing, runner unreachable). "runner_response" hands over the raw runner outcome and the
		// success/failure classification happens here, in the same transaction that reads the run's
		// calls — the executor must not classify from a completion-state query that can go
		// stale between read and write.
		outcome: v.union(
			v.object({
				kind: v.union(v.literal("failed"), v.literal("timed_out")),
				errorMessage: v.string(),
			}),
			v.object({
				kind: v.literal("runner_response"),
				runnerOk: v.boolean(),
				runnerHttpStatus: v.number(),
				bodyStatus: v.union(v.literal("succeeded"), v.literal("errored")),
				runnerErrorMessage: v.union(v.string(), v.null()),
				pluginStatus: v.optional(v.number()),
				runnerElapsedMs: v.optional(v.number()),
				// New runs record raw response bytes consumed. Older stored metrics keep their meaning.
				runnerOutputBytes: v.optional(v.number()),
				runnerOutputTruncated: v.optional(v.boolean()),
			}),
		),
	},
	returns: v_result({
		_yay: v.object({
			status: doc(app_convex_schema, "activities").fields.status,
			errorMessage: v.union(v.string(), v.null()),
			canRelayResponse: v.boolean(),
		}),
	}),
	handler: async (ctx, args) => {
		const pluginRun = await ctx.db.get("plugins_event_runs", args.runId);
		if (!pluginRun) {
			return Result({ _nay: { message: "Not found" } });
		}
		const activity = await activities_db_require_by_source_id(ctx, pluginRun._id);
		// A late response cannot replace history or repeat cleanup after another finish won.
		if (!activities_is_active(activity.status)) {
			return Result({
				_yay: {
					status: activity.status,
					errorMessage: activity.errorMessage,
					canRelayResponse: false,
				},
			});
		}

		const now = Date.now();
		const outcome = args.outcome;
		let succeeded = false;
		let timedOut = false;
		let errorMessage: string | null = null;
		let canRelayResponse = false;

		if (activity.deadlineAt <= now) {
			timedOut = true;
			errorMessage = "Run expired";
		} else if (outcome.kind !== "runner_response") {
			timedOut = outcome.kind === "timed_out";
			errorMessage = outcome.errorMessage;
		} else if (!outcome.runnerOk || outcome.bodyStatus !== "succeeded" || outcome.pluginStatus === undefined) {
			errorMessage = outcome.runnerErrorMessage ?? `Plugin runner failed with status ${outcome.runnerHttpStatus}`;
		} else {
			const [calls, stages] = await Promise.all([
				ctx.db
					.query("plugins_event_run_calls")
					.withIndex("by_run_sequence", (q) => q.eq("runId", pluginRun._id))
					.take(MAX_API_CALLS),
				ctx.db
					.query("public_api_file_write_stages")
					.withIndex("by_run", (q) => q.eq("runId", pluginRun._id))
					.collect(),
			]);
			const startedCallCount = calls.filter((call) => call.status === "started").length;
			// File writes are optional. Only unfinished host work prevents a complete reply.
			canRelayResponse = startedCallCount === 0 && stages.length === 0;
			succeeded = canRelayResponse && outcome.pluginStatus >= 200 && outcome.pluginStatus < 300;
			errorMessage = startedCallCount
				? "Plugin left API calls unfinished"
				: stages.length
					? "Plugin left an output write unpublished"
					: succeeded
						? null
						: `Plugin returned status ${outcome.pluginStatus}`;
		}

		if (succeeded && pluginRun.event === SCHEDULE_EVENT_TYPE && pluginRun.followUpState != null) {
			const installation = await ctx.db.get("plugins_workspace_installations", pluginRun.installationId);
			const assignment = installation
				? await plugins_scheduled_access_db_authorize_assignment(ctx, { installation, run: pluginRun })
				: null;
			if (!pluginRun.filePairId) {
				succeeded = false;
				errorMessage = "File access changed. Start a new plugin run.";
			} else if (
				!(await plugins_file_grants_db_validate_pair(ctx, {
					pairId: pluginRun.filePairId,
					installationId: pluginRun.installationId,
					userId: pluginRun.actorUserId,
				}))
			) {
				succeeded = false;
				errorMessage = "Unauthorized";
			} else if (!assignment?._yay) {
				succeeded = false;
				errorMessage = assignment?._nay?.message ?? "The scheduled assignment changed";
			} else if (pluginRun.chainIndex! + 1 >= MAX_CHAIN_RUNS || pluginRun.chainStartedAt! + CHAIN_TTL_MS <= now) {
				succeeded = false;
				errorMessage = "Plugin run chain limit exceeded";
			} else {
				await db_enqueue_scheduled_run(ctx, {
					installation: installation!,
					...assignment._yay,
					intervalMinutes: pluginRun.scheduleIntervalMinutes!,
					dueAt: pluginRun.scheduleDueAt!,
					now,
					parent: pluginRun,
				});
			}
		}

		if (!succeeded) {
			console.error("Plugin event run failed", { runId: pluginRun._id, errorMessage });
		}

		const status = succeeded ? "succeeded" : timedOut ? "timed_out" : "failed";
		await Promise.all([
			ctx.db.patch("plugins_event_runs", pluginRun._id, {
				// Terminal runs must not authenticate: explicit undefined unsets both token fields.
				apiTokenHash: undefined,
				apiTokenExpiresAt: undefined,
				chainInputState: undefined,
				followUpState: undefined,
				...(outcome.kind === "runner_response"
					? {
							runnerHttpStatus: outcome.runnerHttpStatus,
							runnerElapsedMs: outcome.runnerElapsedMs,
							pluginStatus: outcome.pluginStatus,
							runnerOutputBytes: outcome.runnerOutputBytes,
							runnerOutputTruncated: outcome.runnerOutputTruncated,
						}
					: {}),
			}),
			activities_db_finish(ctx, {
				sourceId: pluginRun._id,
				status,
				errorMessage,
				errorCode: timedOut ? (activity.deadlineAt <= now ? "run_expired" : "runner_timeout") : undefined,
				now,
			}),
			db_terminalize_run_leftovers(ctx, { runId: pluginRun._id, now }),
		]);

		return Result({
			_yay: { status, errorMessage, canRelayResponse },
		});
	},
});

export type finish_event_run_Result =
	typeof finish_event_run extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * Shared Activity recovery calls this only for an expired active run.
 */
export async function plugins_runtime_db_timeout_run(
	ctx: MutationCtx,
	args: { runId: Id<"plugins_event_runs">; now: number },
) {
	const pluginRun = await ctx.db.get("plugins_event_runs", args.runId);
	if (!pluginRun) {
		const errorMessage = "activity.source.id points to a missing plugins_event_runs doc";
		console.error(errorMessage, { runId: args.runId });
		throw should_never_happen(errorMessage, { runId: args.runId });
	}
	// Fence API writes and cancel queued work before recording the terminal outcome.
	await ctx.db.patch("plugins_event_runs", pluginRun._id, {
		apiTokenHash: undefined,
		apiTokenExpiresAt: undefined,
		chainInputState: undefined,
		followUpState: undefined,
	});
	if (pluginRun.workId) {
		const pool =
			pluginRun.event === SCHEDULE_EVENT_TYPE ? plugins_scheduled_runs_workpool : plugin_event_execution_workpool;
		await pool.cancel(ctx, pluginRun.workId);
	}
	await db_terminalize_run_leftovers(ctx, args);
	await activities_db_finish(ctx, {
		sourceId: pluginRun._id,
		status: "timed_out",
		errorMessage: "Run expired",
		errorCode: "run_expired",
		now: args.now,
	});
}

/**
 * Shared Activity retention has already checked that this history expired.
 */
export async function plugins_runtime_db_delete_run_history(
	ctx: MutationCtx,
	args: { runId: Id<"plugins_event_runs">; activityId: Id<"activities"> },
) {
	// Every call consumes one of twenty slots, so this reads the whole call ledger.
	const calls = await ctx.db
		.query("plugins_event_run_calls")
		.withIndex("by_run_sequence", (q) => q.eq("runId", args.runId))
		.take(MAX_API_CALLS);
	await Promise.all(calls.map((call) => ctx.db.delete("plugins_event_run_calls", call._id)));
	const activityDeletion = await activities_db_delete(ctx, args.activityId);
	const deletedCount = calls.length + activityDeletion.deletedCount;
	// Keep the producer until its Activity and the last viewer-state page can be deleted together.
	if (!activityDeletion.done) return { done: false, deletedCount };
	await ctx.db.delete("plugins_event_runs", args.runId);
	return { done: true, deletedCount: deletedCount + 1 };
}

const runner_count_validator = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const runner_header_count_validator = z
	.string()
	.regex(/^(0|[1-9]\d*)$/)
	.transform(Number)
	.pipe(runner_count_validator);
const runner_metadata_validator = z.object({
	kind: z.enum(["invoke", "event", "error"]),
	runId: z.string().min(1).max(128).optional(),
	pluginStatus: runner_header_count_validator.pipe(z.number().min(200).max(599)).optional(),
	elapsedMs: runner_header_count_validator.optional(),
	outputBytes: runner_header_count_validator.optional(),
	bodyBytes: runner_header_count_validator,
});

// Only events and safe errors are parsed here. Invoke replies stay encoded through this runtime.
const runner_response_body_validator = z.union([
	z.object({
		_yay: z.object({
			pluginRunId: z.string().min(1).max(128),
			pluginStatus: z.number().int().min(200).max(599),
			elapsedMs: runner_count_validator,
			outputBytes: runner_count_validator,
		}),
		_nay: z.undefined().optional(),
	}),
	z.object({
		_yay: z.undefined().optional(),
		_nay: z.object({
			code: z.enum(["response_too_large", "response_timeout", "execution_failed", "runner_refused"]),
			name: z.string().max(200),
			message: z.string().max(RUNNER_ERROR_MESSAGE_MAX_CHARS),
			data: z
				.object({
					pluginRunId: z.string().min(1).max(128),
					pluginStatus: z.number().int().min(200).max(599).optional(),
					elapsedMs: runner_count_validator.optional(),
					outputBytes: runner_count_validator.optional(),
				})
				.optional(),
		}),
	}),
]);

async function read_runner_response(
	response: Response,
	args: { runId: string; responseMode: "invoke" | "event"; signal: AbortSignal },
) {
	// Result() keeps only its standard error fields; preserve the runner-owned wire code here.
	const invalidResponse = {
		_yay: undefined,
		_nay: {
			code: "invalid_response" as const,
			name: "invalid_response",
			message: "Plugin runner returned an invalid response",
			data: undefined,
		},
	} as const;
	const tooLarge = {
		_yay: undefined,
		_nay: {
			code: "response_too_large" as const,
			name: "response_too_large",
			message: "Plugin response was too large",
			data: undefined,
		},
	} as const;

	const reader = response.body?.getReader();
	const cancel = () => {
		if (reader) void reader.cancel().catch(() => {});
	};
	args.signal.addEventListener("abort", cancel, { once: true });
	let complete = false;
	try {
		args.signal.throwIfAborted();
		let metadataBytes = 0;
		for (const [name, value] of response.headers) {
			if (!name.startsWith("x-bonobo-runner-")) continue;
			metadataBytes += name.length + value.length + 4;
			if (metadataBytes > RUNNER_METADATA_MAX_BYTES || !/^[\x20-\x7E]*$/.test(value)) return invalidResponse;
		}
		const parsedMetadata = runner_metadata_validator.safeParse({
			kind: response.headers.get("X-Bonobo-Runner-Kind"),
			runId: response.headers.get("X-Bonobo-Runner-Run-Id") ?? undefined,
			pluginStatus: response.headers.get("X-Bonobo-Runner-Plugin-Status") ?? undefined,
			elapsedMs: response.headers.get("X-Bonobo-Runner-Elapsed-Ms") ?? undefined,
			outputBytes: response.headers.get("X-Bonobo-Runner-Output-Bytes") ?? undefined,
			bodyBytes: response.headers.get("X-Bonobo-Runner-Body-Bytes"),
		});
		if (!parsedMetadata.success) return invalidResponse;
		const metadata = parsedMetadata.data;
		if (metadata.runId !== undefined && metadata.runId !== args.runId) return invalidResponse;
		if (metadata.kind === "error") {
			if (![200, 400, 401, 404, 413, 503].includes(response.status)) return invalidResponse;
		} else if (
			response.status !== 200 ||
			metadata.kind !== args.responseMode ||
			metadata.runId !== args.runId ||
			metadata.pluginStatus === undefined ||
			metadata.elapsedMs === undefined ||
			metadata.outputBytes === undefined ||
			metadata.outputBytes > RUNNER_RESPONSE_MAX_BYTES
		) {
			return invalidResponse;
		}
		const maxBytes = metadata.kind === "invoke" ? RUNNER_RESPONSE_MAX_BYTES : RUNNER_SMALL_RESPONSE_MAX_BYTES;
		if (metadata.bodyBytes > maxBytes) return tooLarge;

		// Repack tiny input chunks into fixed blocks so their count cannot exhaust the heap.
		const blocks: Uint8Array[] = [];
		let block = new Uint8Array(Math.min(RUNNER_RESPONSE_BLOCK_BYTES, maxBytes));
		let used = 0;
		let byteLength = 0;
		if (reader) {
			for (;;) {
				const { value, done } = await reader.read();
				args.signal.throwIfAborted();
				if (done) break;
				byteLength += value.byteLength;
				if (byteLength > maxBytes) return tooLarge;
				if (byteLength > metadata.bodyBytes) return invalidResponse;
				let offset = 0;
				while (offset < value.byteLength) {
					const size = Math.min(block.byteLength - used, value.byteLength - offset);
					block.set(value.subarray(offset, offset + size), used);
					used += size;
					offset += size;
					if (used === block.byteLength) {
						blocks.push(block);
						block = new Uint8Array(Math.min(RUNNER_RESPONSE_BLOCK_BYTES, maxBytes));
						used = 0;
					}
				}
			}
		}
		complete = true;
		if (byteLength !== metadata.bodyBytes) return invalidResponse;

		if (used > 0) blocks.push(block.subarray(0, used));
		const bytes = new Uint8Array(byteLength);
		let offset = 0;
		for (const retained of blocks) {
			bytes.set(retained, offset);
			offset += retained.byteLength;
		}
		blocks.length = 0;

		if (
			metadata.kind === "invoke" &&
			metadata.pluginStatus !== undefined &&
			metadata.elapsedMs !== undefined &&
			metadata.outputBytes !== undefined
		) {
			return Result({
				_yay: {
					kind: "invoke" as const,
					pluginStatus: metadata.pluginStatus,
					elapsedMs: metadata.elapsedMs,
					outputBytes: metadata.outputBytes,
					body: bytes,
				},
			});
		}

		let json: unknown;
		try {
			json = JSON.parse(new TextDecoder().decode(bytes));
		} catch {
			return invalidResponse;
		}
		const parsed = runner_response_body_validator.safeParse(json);
		if (!parsed.success) return invalidResponse;
		if (parsed.data._nay) {
			if (metadata.kind !== "error") return invalidResponse;
			const bodyMetrics = parsed.data._nay.data;
			if (
				bodyMetrics?.pluginRunId !== metadata.runId ||
				bodyMetrics?.pluginStatus !== metadata.pluginStatus ||
				bodyMetrics?.elapsedMs !== metadata.elapsedMs ||
				bodyMetrics?.outputBytes !== metadata.outputBytes
			)
				return invalidResponse;
			return { _yay: undefined, _nay: parsed.data._nay };
		}

		const bodyMetrics = parsed.data._yay;
		if (
			metadata.kind !== "event" ||
			bodyMetrics.pluginRunId !== metadata.runId ||
			bodyMetrics.pluginStatus !== metadata.pluginStatus ||
			bodyMetrics.elapsedMs !== metadata.elapsedMs ||
			bodyMetrics.outputBytes !== metadata.outputBytes
		)
			return invalidResponse;
		return Result({
			_yay: {
				kind: "event" as const,
				pluginStatus: bodyMetrics.pluginStatus,
				elapsedMs: bodyMetrics.elapsedMs,
				outputBytes: bodyMetrics.outputBytes,
				body: null,
			},
		});
	} finally {
		args.signal.removeEventListener("abort", cancel);
		// A stalled cancellation must not extend the response deadline.
		if (!complete) cancel();
	}
}

/**
 * One runner round trip shared by event runs and invoke runs. Builds the exact wire body,
 * refuses one the runner would reject as too large, sends it, and validates the response
 * shape. Network errors and timeouts propagate as exceptions to the caller's catch.
 */
export async function plugins_runtime_execute_runner_request(args: {
	timeoutMs: number;
	responseMode: "invoke" | "event";
	requestPath?: string;
	version: Doc<"plugins_versions">;
	backendEntrypointFile: NonNullable<Doc<"plugins_versions">["backendEntrypointFile"]>;
	pluginRunId: Id<"plugins_event_runs">;
	apiToken: string;
	acceptedCapabilities: Doc<"plugins_event_runs">["acceptedCapabilities"];
	outboundOrigins: string[];
	input: unknown;
}) {
	// One exact body string: the size refusal below must judge the same bytes the runner would.
	const body = JSON.stringify({
		responseMode: args.responseMode,
		timeoutMs: args.timeoutMs,
		// Runner wire fields; the plugin's name doubles as its id.
		pluginId: args.version.name,
		pluginName: args.version.name,
		pluginVersion: args.version.version,
		pluginRunId: String(args.pluginRunId),
		artifactKey: args.backendEntrypointFile.r2Key,
		// Runner wire field; must be the backend entrypoint file's pinned sha256 (runner
		// re-hashes the downloaded dist and refuses on mismatch), never version.artifactHash.
		artifactHash: args.backendEntrypointFile.sha256,
		// Where the plugin calls back into this host's public API, and the plaintext token it
		// must present there. This is the token's only copy outside the runner; Convex keeps
		// just its hash.
		host: {
			origin: HOST_ORIGIN,
			token: args.apiToken,
		},
		// The rules the runner enforces while the plugin executes: what it may do, and the
		// only origins it may fetch from.
		acceptedCapabilities: args.acceptedCapabilities,
		outboundOrigins: args.outboundOrigins,
		// Absent for host event runs; JSON.stringify drops the undefined key, so the runner
		// keeps its reserved default path.
		requestPath: args.requestPath,
		input: args.input,
	} satisfies pluginRunnerApiSchema["/internal/plugin-runner/run"]["POST"]["body"]);

	const bodyBytes = new TextEncoder().encode(body).byteLength;
	if (bodyBytes > RUNNER_BODY_MAX_BYTES) {
		return Result({
			_nay: {
				name: "body_too_large" as const,
				message: "Plugin request is too large",
			},
		});
	}

	// The runner downloads the plugin bundle, executes it, and only then responds: this one
	// request spans the whole plugin execution, and its response body is the run's result.
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			const error = new Error("Plugin runner request timed out");
			error.name = "TimeoutError";
			controller.abort(error);
			reject(error);
		}, args.timeoutMs);
	});
	try {
		const runnerResponse = await Promise.race([
			fetch(`${PLUGIN_RUNNER_URL}/internal/plugin-runner/run`, {
				method: "POST",
				// A hung runner request would otherwise hold the action until the Convex action timeout
				// kills it, which reads as a crash (workpool retry + expiry cron) instead of a labeled failure.
				signal: controller.signal,
				headers: {
					Authorization: `Bearer ${PLUGIN_RUNNER_SECRET}`,
					"Content-Type": "application/json",
				},
				body,
			}).then((response) => {
				if (controller.signal.aborted) {
					if (response.body) void response.body.cancel().catch(() => {});
					controller.signal.throwIfAborted();
				}
				return response;
			}),
			deadline,
		]);
		const runnerResult = await Promise.race([
			read_runner_response(runnerResponse, {
				runId: String(args.pluginRunId),
				responseMode: args.responseMode,
				signal: controller.signal,
			}),
			deadline,
		]);

		return Result({
			_yay: {
				runnerOk: runnerResponse.ok,
				runnerHttpStatus: runnerResponse.status,
				runnerResult,
			},
		});
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Executes both upload-triggered and manually requested runs.
 */
export const execute_upload_completed_event_run = internalAction({
	args: {
		runId: v.id("plugins_event_runs"),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// The `plr_` prefix routes the token to the plugin-run arm of the public API resolver; the
		// complete token is hashed, so a leaked hash is useless without the prefix-bearing original.
		const apiToken = `plr_${crypto_random_hex(32)}`;
		const startResult = (await ctx.runMutation(internal.plugins_runtime.start_event_run, {
			runId: args.runId,
			apiTokenHash: await crypto_sha256_hex(apiToken),
		})) as start_event_run_Result;
		if (startResult._nay) {
			await ctx.runMutation(internal.plugins_runtime.finish_event_run, {
				runId: args.runId,
				outcome: { kind: "failed", errorMessage: startResult._nay.message },
			});
			return null;
		}

		const backendEntrypointFile = startResult._yay.version.backendEntrypointFile;
		if (!backendEntrypointFile) {
			await ctx.runMutation(internal.plugins_runtime.finish_event_run, {
				runId: args.runId,
				outcome: { kind: "failed", errorMessage: "Plugin backend is missing" },
			});
			return null;
		}
		let configuration: plugins_ConfigurationValue = null;
		if (startResult._yay.installation.configurationYaml !== null) {
			const parsed = plugins_parse_installation_configuration_yaml({
				configurationYaml: startResult._yay.installation.configurationYaml,
				events: startResult._yay.version.events,
				mounts: startResult._yay.version.mounts,
			});
			if (parsed._nay) {
				await ctx.runMutation(internal.plugins_runtime.finish_event_run, {
					runId: args.runId,
					outcome: { kind: "failed", errorMessage: parsed._nay.message },
				});
				return null;
			}
			configuration = parsed._yay.configuration;
		}

		try {
			const runner = await plugins_runtime_execute_runner_request({
				timeoutMs: RUNNER_REQUEST_TIMEOUT_MS,
				responseMode: "event",
				version: startResult._yay.version,
				backendEntrypointFile,
				pluginRunId: startResult._yay.pluginRun._id,
				apiToken,
				acceptedCapabilities: startResult._yay.pluginRun.acceptedCapabilities,
				outboundOrigins: startResult._yay.outboundOrigins,
				// The event as the plugin sees it. Source carries metadata only: the plugin downloads
				// the file content itself through a host call.
				input: {
					event: startResult._yay.pluginRun.event,
					eventId: startResult._yay.pluginRun.eventId,
					organizationId: String(startResult._yay.pluginRun.organizationId),
					workspaceId: String(startResult._yay.pluginRun.workspaceId),
					actorUserId: String(startResult._yay.pluginRun.actorUserId),
					configuration,
					...(startResult._yay.pluginRun.event === SCHEDULE_EVENT_TYPE
						? {
								schedule: {
									intervalMinutes: startResult._yay.pluginRun.scheduleIntervalMinutes,
									dueAt: startResult._yay.pluginRun.scheduleDueAt,
								},
								chain: {
									rootRunId: startResult._yay.pluginRun.chainRootRunId,
									index: startResult._yay.pluginRun.chainIndex,
									state: JSON.parse(startResult._yay.pluginRun.chainInputState ?? "null") as unknown,
								},
							}
						: {}),
					source:
						startResult._yay.fileNode && startResult._yay.asset
							? {
									fileNodeId: String(startResult._yay.fileNode._id),
									assetId: String(startResult._yay.asset._id),
									name: startResult._yay.fileNode.name,
									// Absolute path so plugins can construct exact sibling output paths for
									// /api/v1/files/write.
									path: startResult._yay.fileNode.path,
									contentType: startResult._yay.fileNode.contentType ?? null,
									size: startResult._yay.asset.size,
								}
							: null,
				},
			});
			// Only body_too_large: the request never reached the runner. Host-built event bodies
			// are small, so this branch is effectively unreachable here; it exists for the shared
			// helper's contract.
			if (runner._nay) {
				await ctx.runMutation(internal.plugins_runtime.finish_event_run, {
					runId: args.runId,
					outcome: { kind: "failed", errorMessage: runner._nay.message },
				});
				return null;
			}

			const runnerResult = runner._yay.runnerResult;
			const runMetrics = runnerResult._nay ? runnerResult._nay.data : runnerResult._yay;

			// Hand over the raw facts; finish_event_run classifies success or failure.
			await ctx.runMutation(internal.plugins_runtime.finish_event_run, {
				runId: args.runId,
				outcome: {
					kind: "runner_response",
					runnerOk: runner._yay.runnerOk,
					runnerHttpStatus: runner._yay.runnerHttpStatus,
					bodyStatus: runnerResult._nay ? "errored" : "succeeded",
					// The outer runner bounds and masks error text before it reaches run history.
					runnerErrorMessage: runnerResult._nay
						? text_head(runnerResult._nay.message, RUNNER_ERROR_MESSAGE_MAX_CHARS)
						: null,
					pluginStatus: runMetrics?.pluginStatus,
					runnerElapsedMs: runMetrics?.elapsedMs,
					runnerOutputBytes: runMetrics?.outputBytes,
					runnerOutputTruncated: false,
				},
			});
			return null;
		} catch (error) {
			// A network error or our timeout still settles the run. Only a crash of this action
			// leaves the run live for the workpool retry
			// and, failing that, the expiry cron.
			// The deadline uses TimeoutError; a fetch abort may surface as AbortError.
			const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
			console.error("Plugin event run threw", {
				runId: args.runId,
				errorMessage: error instanceof Error ? error.message : String(error),
			});
			await ctx.runMutation(internal.plugins_runtime.finish_event_run, {
				runId: args.runId,
				outcome: {
					kind: timedOut ? "timed_out" : "failed",
					errorMessage: timedOut ? "Plugin runner request timed out" : "Plugin runner request failed",
				},
			});
			return null;
		}
	},
});

// #region run calls

/**
 * The single transactional gate for the shared 20-call plugin quota: revalidates the live run and
 * its installation, allocates the next sequence, and inserts the started call atomically, so
 * concurrent mixed-route calls can never exceed the quota or reuse a sequence.
 *
 * Source-node archival is deliberately NOT rechecked here (resolve_principal covers it): an
 * archive landing in the resolve→consume gap lets at most one in-flight ephemeral call through.
 * Only durable output needs the transactional archival recheck. The publish mutations
 * (`publish_file_write`, `publish_file_fill`, `publish_file_touch`) and `start_run_activity`
 * each perform it in the mutation that writes the durable output.
 */
export const consume_run_api_call = internalMutation({
	args: {
		runId: v.id("plugins_event_runs"),
		kind: doc(app_convex_schema, "plugins_event_run_calls").fields.kind,
		route: v.string(),
		requestBytes: v.optional(v.number()),
		requiredScope: v.optional(
			v.union(
				v.literal("files:list" satisfies public_api_Scope),
				v.literal("files:read" satisfies public_api_Scope),
				v.literal("files:write" satisfies public_api_Scope),
				v.literal("files:download" satisfies public_api_Scope),
				v.literal("files:permissions" satisfies public_api_Scope),
				v.literal("files:publish" satisfies public_api_Scope),
				v.literal("files:restore" satisfies public_api_Scope),
				v.literal("ai_chat:read" satisfies public_api_Scope),
				v.literal("volumes:write" satisfies public_api_Scope),
				v.literal("runs:follow_up" satisfies public_api_Scope),
				v.literal("secrets:read" satisfies public_api_Scope),
				v.literal("outbound:fetch" satisfies public_api_Scope),
				v.literal("activities:write" satisfies public_api_Scope),
				v.literal("plugin_data:read" satisfies public_api_Scope),
				v.literal("plugin_data:write" satisfies public_api_Scope),
				v.literal("backend:invoke" satisfies public_api_Scope),
			),
		),
	},
	returns: v_result({
		_yay: v.object({
			callId: v.id("plugins_event_run_calls"),
			sequence: v.number(),
		}),
	}),
	handler: async (ctx, args) => {
		const now = Date.now();
		const pluginRun = await ctx.db.get("plugins_event_runs", args.runId);
		if (!pluginRun || !pluginRun.apiTokenExpiresAt || pluginRun.apiTokenExpiresAt <= now) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}
		const activity = await activities_db_require_by_source_id(ctx, pluginRun._id);
		if (activity.status !== "running" || activity.deadlineAt <= now) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const [installation, workspace] = await Promise.all([
			ctx.db.get("plugins_workspace_installations", pluginRun.installationId),
			ctx.db.get("organizations_workspaces", pluginRun.workspaceId),
		]);
		if (
			!installation ||
			!workspace ||
			workspace.organizationId !== pluginRun.organizationId ||
			workspace.pluginDataPurgeStartedAt !== undefined ||
			installation.status !== "enabled" ||
			installation.pluginVersionId !== pluginRun.pluginVersionId
		) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		if (pluginRun.event === SCHEDULE_EVENT_TYPE) {
			const requiredScope = args.requiredScope;
			// Restore asks for `files:write` or `files:restore`. Give it the same clear refusal as the Trash lists.
			if (args.route === "/api/v1/files/restore")
				return Result({ _nay: { name: "permission_denied", message: "Scheduled plugin runs cannot use Trash yet." } });
			if (
				requiredScope !== "runs:follow_up" &&
				requiredScope !== "files:list" &&
				requiredScope !== "files:read" &&
				requiredScope !== "plugin_data:read" &&
				requiredScope !== "plugin_data:write" &&
				requiredScope !== "volumes:write" &&
				requiredScope !== "secrets:read" &&
				requiredScope !== "outbound:fetch"
			)
				return Result({ _nay: { message: "Permission denied" } });
			// Scheduled read rechecks support only the active Files routes.
			if (
				(requiredScope === "files:list" || requiredScope === "files:read") &&
				args.route !== "/api/v1/files/list" &&
				args.route !== "/api/v1/files/read" &&
				args.route !== "/api/v1/files/query"
			)
				return Result({ _nay: { name: "permission_denied", message: "Scheduled plugin runs cannot use Trash yet." } });
			const assignment = await plugins_scheduled_access_db_authorize_assignment(ctx, {
				installation,
				run: pluginRun,
				requiredScope: requiredScope === "runs:follow_up" ? undefined : requiredScope,
			});
			if (assignment._nay) return assignment;
		}

		if (pluginRun.apiCallCount >= MAX_API_CALLS) {
			return Result({ _nay: { message: "Plugin API call limit exceeded" } });
		}

		const sequence = pluginRun.apiCallCount + 1;
		const callId = await ctx.db.insert("plugins_event_run_calls", {
			organizationId: pluginRun.organizationId,
			workspaceId: pluginRun.workspaceId,
			runId: pluginRun._id,
			installationId: pluginRun.installationId,
			pluginVersionId: pluginRun.pluginVersionId,
			sequence,
			kind: args.kind,
			route: args.route,
			status: "started",
			...(args.requestBytes === undefined ? {} : { requestBytes: args.requestBytes }),
			errorMessage: null,
			startedAt: now,
			updatedAt: now,
		});
		await ctx.db.patch("plugins_event_runs", pluginRun._id, {
			apiCallCount: sequence,
		});
		await ctx.db.patch("activities", activity._id, { updatedAt: now });

		return Result({ _yay: { callId, sequence } });
	},
});

export type plugins_runtime_consume_run_api_call_Result =
	typeof consume_run_api_call extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

export const request_follow_up = internalMutation({
	args: {
		runId: v.id("plugins_event_runs"),
		callId: v.id("plugins_event_run_calls"),
		apiTokenHash: v.string(),
		state: v.string(),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const now = Date.now();
		const [run, call] = await Promise.all([
			ctx.db.get("plugins_event_runs", args.runId),
			ctx.db.get("plugins_event_run_calls", args.callId),
		]);
		if (!run || run.apiTokenHash !== args.apiTokenHash || !run.apiTokenExpiresAt || run.apiTokenExpiresAt <= now)
			return Result({ _nay: { message: "Unauthenticated" } });
		if (run.event !== SCHEDULE_EVENT_TYPE) return Result({ _nay: { message: "Permission denied" } });
		const activity = await activities_db_require_by_source_id(ctx, run._id);
		if (
			activity.status !== "running" ||
			activity.deadlineAt <= now ||
			!call ||
			call.runId !== run._id ||
			call.status !== "started" ||
			call.kind !== "api_request" ||
			call.route !== "/api/v1/plugin-runs/follow-up"
		)
			return Result({ _nay: { message: "Unauthenticated" } });
		const installation = await ctx.db.get("plugins_workspace_installations", run.installationId);
		if (!installation) return Result({ _nay: { message: "Unauthenticated" } });
		if (!run.filePairId) {
			return Result({ _nay: { message: "File access changed. Start a new plugin run." } });
		}
		if (
			!(await plugins_file_grants_db_validate_pair(ctx, {
				pairId: run.filePairId,
				installationId: installation._id,
				userId: run.actorUserId,
			}))
		) {
			return Result({ _nay: { message: "Unauthorized" } });
		}
		const assignment = await plugins_scheduled_access_db_authorize_assignment(ctx, { installation, run });
		if (assignment._nay) return assignment;
		if (run.chainIndex! + 1 >= MAX_CHAIN_RUNS || run.chainStartedAt! + CHAIN_TTL_MS <= now)
			return Result({ _nay: { message: "Plugin run chain limit exceeded" } });
		if (run.followUpState != null) return Result({ _nay: { message: "A follow-up is already requested" } });
		if (files_get_utf8_byte_size(args.state) > FOLLOW_UP_STATE_MAX_BYTES)
			return Result({ _nay: { message: "Follow-up state must be at most 16 KiB" } });
		try {
			JSON.parse(args.state);
		} catch {
			return Result({ _nay: { message: "Follow-up state must be valid JSON" } });
		}
		await ctx.db.patch("plugins_event_runs", run._id, { followUpState: args.state });
		await ctx.db.patch("plugins_event_run_calls", call._id, {
			status: "succeeded",
			responseStatus: 200,
			errorMessage: null,
			finishedAt: now,
			elapsedMs: now - call.startedAt,
			updatedAt: now,
		});
		return Result({ _yay: null });
	},
});

export type plugins_runtime_request_follow_up_Result =
	typeof request_follow_up extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

// The runner checks again after I/O. Secret success settles in this same transaction.
export const validate_runner_host_call = internalMutation({
	args: {
		runId: v.id("plugins_event_runs"),
		callId: v.id("plugins_event_run_calls"),
		apiTokenHash: v.string(),
		requiredScope: v.union(v.literal("secrets:read"), v.literal("outbound:fetch")),
		finish: v.boolean(),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const now = Date.now();
		const [run, call] = await Promise.all([
			ctx.db.get("plugins_event_runs", args.runId),
			ctx.db.get("plugins_event_run_calls", args.callId),
		]);
		if (!run || !call || call.runId !== run._id || call.status !== "started")
			return Result({ _nay: { message: "Unauthenticated" } });
		if (run.event === SCHEDULE_EVENT_TYPE) {
			const activity = await activities_db_require_by_source_id(ctx, run._id);
			if (
				run.apiTokenHash !== args.apiTokenHash ||
				!run.apiTokenExpiresAt ||
				run.apiTokenExpiresAt <= now ||
				activity.status !== "running" ||
				activity.deadlineAt <= now
			)
				return Result({ _nay: { message: "Unauthenticated" } });
			const installation = await ctx.db.get("plugins_workspace_installations", run.installationId);
			if (!installation) return Result({ _nay: { message: "Unauthenticated" } });
			const assignment = await plugins_scheduled_access_db_authorize_assignment(ctx, {
				installation,
				run,
				requiredScope: args.requiredScope,
			});
			if (assignment._nay) return assignment;
		}
		if (args.finish)
			await ctx.db.patch("plugins_event_run_calls", call._id, {
				status: "succeeded",
				responseStatus: 200,
				errorMessage: null,
				finishedAt: now,
				elapsedMs: now - call.startedAt,
				updatedAt: now,
			});
		return Result({ _yay: null });
	},
});

type validate_runner_host_call_Result =
	typeof validate_runner_host_call extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/** Trusted-caller settle for call ids this backend minted itself (no run binding check). */
export const finish_run_call = internalMutation({
	args: {
		callId: v.id("plugins_event_run_calls"),
		status: v.union(v.literal("succeeded"), v.literal("failed")),
		errorCode: v.optional(v.string()),
		errorMessage: v.union(v.string(), v.null()),
		responseStatus: v.optional(v.number()),
		requestBytes: v.optional(v.number()),
		responseBytes: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const call = await ctx.db.get("plugins_event_run_calls", args.callId);
		// A late or duplicate finish is a no-op: only a started call settles.
		if (!call || call.status !== "started") {
			return null;
		}

		const now = Date.now();
		await ctx.db.patch("plugins_event_run_calls", call._id, {
			status: args.status,
			errorMessage: args.errorMessage,
			...pick_defined_props({
				errorCode: args.errorCode,
				responseStatus: args.responseStatus,
				requestBytes: args.requestBytes,
				responseBytes: args.responseBytes,
			}),
			finishedAt: now,
			elapsedMs: now - call.startedAt,
			updatedAt: now,
		});

		return null;
	},
});

/** Wire-facing settle: the call id arrives from the runner, so it must belong to the run. */
export const finish_runner_call = internalMutation({
	args: {
		runId: v.id("plugins_event_runs"),
		callId: v.string(),
		status: v.union(v.literal("succeeded"), v.literal("failed")),
		errorMessage: v.union(v.string(), v.null()),
		requestBytes: v.optional(v.number()),
		responseBytes: v.optional(v.number()),
		responseStatus: v.optional(v.number()),
	},
	returns: v_result({ _yay: v.null() }),
	handler: async (ctx, args) => {
		const callId = ctx.db.normalizeId("plugins_event_run_calls", args.callId);
		if (!callId) {
			return Result({ _nay: { message: "Not found" } });
		}
		const call = await ctx.db.get("plugins_event_run_calls", callId);
		if (!call || call.runId !== args.runId) {
			return Result({ _nay: { message: "Not found" } });
		}

		// A late or duplicate finish is a no-op: only a started call settles.
		if (call.status === "started") {
			const now = Date.now();
			await ctx.db.patch("plugins_event_run_calls", call._id, {
				status: args.status,
				errorMessage: args.errorMessage,
				...pick_defined_props({
					responseStatus: args.responseStatus,
					requestBytes: args.requestBytes,
					responseBytes: args.responseBytes,
				}),
				finishedAt: now,
				elapsedMs: now - call.startedAt,
				updatedAt: now,
			});
		}

		return Result({ _yay: null });
	},
});

type finish_runner_call_Result =
	typeof finish_runner_call extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

// #endregion run calls

// #region runner host routes

/** Route label persisted on outbound-fetch calls (there is no public API path to record). */
const OUTBOUND_CALL_ROUTE = "outbound";

function get_runner_authorization_token(request: Request) {
	const header = request.headers.get("X-Bonobo-Runner-Authorization");
	const prefix = "Bearer ";
	if (!header?.startsWith(prefix)) {
		return null;
	}
	const token = header.slice(prefix.length).trim();
	return token.length > 0 ? token : null;
}

/**
 * Dual auth for the runner-internal host routes: the trusted runner shell proves itself with
 * PLUGIN_RUNNER_HOST_SECRET — checked in constant time BEFORE the plugin bearer is resolved, so
 * plugin code holding only its run token can neither reach these routes nor probe them — and the
 * `plr_` bearer identifies the plugin_run principal through the shared public API resolver.
 * Every auth failure is the fixed "Unauthorized" literal; any other `_nay` message is a
 * body-validation error. Callers own the status mapping (401 / 400).
 */
async function authorize_runner_host_request<Body>(args: {
	ctx: ActionCtx;
	request: Request;
	bodyValidator: z.ZodSchema<Body>;
}) {
	const { ctx, request, bodyValidator } = args;

	const runnerToken = get_runner_authorization_token(request);
	if (
		!runnerToken ||
		!crypto_timing_safe_equal(await crypto_sha256_hex(runnerToken), await get_plugin_runner_host_secret_hash())
	) {
		return Result({ _nay: { message: "Unauthorized" } });
	}

	const token = get_bearer_token(request);
	if (!token) {
		return Result({ _nay: { message: "Unauthorized" } });
	}
	const resolved: public_api_resolve_principal_Result = await ctx.runQuery(
		internal.public_api_principal.resolve_principal,
		{
			presented: token,
		},
	);
	if (resolved._nay || resolved._yay.kind !== "plugin_run") {
		return Result({ _nay: { message: "Unauthorized" } });
	}
	// Expiry verdict applied inline (the import-cycle note above rules out
	// public_api_resolve_live_principal here); this route only accepts plugin_run.
	if (resolved._yay.apiTokenExpiresAt <= Date.now()) {
		return Result({ _nay: { message: "Unauthorized" } });
	}

	const body = await server_request_json_parse_and_validate(request, bodyValidator);
	if (body._nay) {
		return Result({ _nay: { message: body._nay.message } });
	}

	return Result({ _yay: { principal: resolved._yay, body: body._yay } });
}

// Runner-internal routes are callable only by the runner shell. They use dual auth:
// PLUGIN_RUNNER_HOST_SECRET plus the run's `plr_` bearer. Plugins use the public /api/v1/* routes.
// These three routes bracket outbound fetches for telemetry and resolve secrets that never leave
// the runner shell. Claim consumes the quota slot before the shell fetches, so plugin code cannot
// race past the limit. Finish then saves the outcome in the ledger doc.
const claim_runner_call_body_validator = z
	.object({
		requestBytes: z.number().int().min(0).optional(),
	})
	.strict();

export type plugins_runtime_http_claim_runner_call_Body = z.infer<typeof claim_runner_call_body_validator>;

export async function plugins_runtime_http_claim_runner_call(ctx: ActionCtx, request: Request) {
	const auth = await authorize_runner_host_request({ ctx, request, bodyValidator: claim_runner_call_body_validator });
	if (auth._nay) {
		if (auth._nay.message === "Unauthorized") {
			return { status: 401, body: { message: auth._nay.message } } as const;
		}
		return { status: 400, body: { message: auth._nay.message } } as const;
	}

	const consumed: plugins_runtime_consume_run_api_call_Result = await ctx.runMutation(
		internal.plugins_runtime.consume_run_api_call,
		{
			runId: auth._yay.principal.runId,
			kind: "outbound_fetch",
			route: OUTBOUND_CALL_ROUTE,
			requestBytes: auth._yay.body.requestBytes,
			requiredScope: "outbound:fetch",
		},
	);
	if (consumed._nay) {
		if (consumed._nay.message === "Plugin API call limit exceeded") {
			return { status: 429, body: { message: consumed._nay.message } } as const;
		}
		if (consumed._nay.message === "Permission denied")
			return { status: 403, body: { message: consumed._nay.message } } as const;
		return { status: 401, body: { message: consumed._nay.message } } as const;
	}

	if (!auth._yay.principal.scopes.includes("outbound:fetch")) {
		await ctx.runMutation(internal.plugins_runtime.finish_run_call, {
			callId: consumed._yay.callId,
			status: "failed",
			errorCode: "permission_denied",
			errorMessage: "Permission denied",
			responseStatus: 403,
		});
		return { status: 403, body: { message: "Permission denied" } } as const;
	}

	const checked = (await ctx.runMutation(internal.plugins_runtime.validate_runner_host_call, {
		runId: auth._yay.principal.runId,
		callId: consumed._yay.callId,
		apiTokenHash: await crypto_sha256_hex(get_bearer_token(request)!),
		requiredScope: "outbound:fetch",
		finish: false,
	})) as validate_runner_host_call_Result;
	if (checked._nay) {
		await ctx.runMutation(internal.plugins_runtime.finish_run_call, {
			callId: consumed._yay.callId,
			status: "failed",
			responseStatus: 403,
			errorCode: "permission_denied",
			errorMessage: "Permission denied",
		});
		return { status: 403, body: { message: "Permission denied" } } as const;
	}
	return { status: 200, body: { callId: String(consumed._yay.callId) } } as const;
}

const finish_runner_call_body_validator = z
	.object({
		callId: z.string().min(1),
		status: z.union([z.literal("succeeded"), z.literal("failed")]),
		errorMessage: z.string().max(1000).nullable().optional(),
		requestBytes: z.number().int().min(0).optional(),
		responseBytes: z.number().int().min(0).optional(),
		responseStatus: z.number().int().min(100).max(599).optional(),
	})
	.strict();

export type plugins_runtime_http_finish_runner_call_Body = z.infer<typeof finish_runner_call_body_validator>;

export async function plugins_runtime_http_finish_runner_call(ctx: ActionCtx, request: Request) {
	const auth = await authorize_runner_host_request({ ctx, request, bodyValidator: finish_runner_call_body_validator });
	if (auth._nay) {
		if (auth._nay.message === "Unauthorized") {
			return { status: 401, body: { message: auth._nay.message } } as const;
		}
		return { status: 400, body: { message: auth._nay.message } } as const;
	}

	// Settling an already-claimed call consumes no quota slot.
	const result: finish_runner_call_Result = await ctx.runMutation(internal.plugins_runtime.finish_runner_call, {
		runId: auth._yay.principal.runId,
		callId: auth._yay.body.callId,
		status: auth._yay.body.status,
		errorMessage: auth._yay.body.errorMessage ?? null,
		requestBytes: auth._yay.body.requestBytes,
		responseBytes: auth._yay.body.responseBytes,
		responseStatus: auth._yay.body.responseStatus,
	});
	if (result._nay) {
		return { status: 404, body: { message: result._nay.message } } as const;
	}

	return { status: 200, body: { ok: true } } as const;
}

const get_secret_body_validator = z
	.object({
		name: z.string().min(1).max(128),
	})
	.strict();

export type plugins_runtime_http_get_secret_Body = z.infer<typeof get_secret_body_validator>;

export async function plugins_runtime_http_get_secret(args: {
	ctx: ActionCtx;
	request: Request;
	path: "/api/internal/plugins/host/secret-get";
}) {
	const { ctx, request, path } = args;

	const auth = await authorize_runner_host_request({ ctx, request, bodyValidator: get_secret_body_validator });
	if (auth._nay) {
		if (auth._nay.message === "Unauthorized") {
			return { status: 401, body: { message: auth._nay.message } } as const;
		}
		return { status: 400, body: { message: auth._nay.message } } as const;
	}

	const consumed: plugins_runtime_consume_run_api_call_Result = await ctx.runMutation(
		internal.plugins_runtime.consume_run_api_call,
		{
			runId: auth._yay.principal.runId,
			kind: "api_request",
			route: path,
			requiredScope: "secrets:read",
		},
	);
	if (consumed._nay) {
		if (consumed._nay.message === "Plugin API call limit exceeded") {
			return { status: 429, body: { message: consumed._nay.message } } as const;
		}
		if (consumed._nay.message === "Permission denied")
			return { status: 403, body: { message: consumed._nay.message } } as const;
		return { status: 401, body: { message: consumed._nay.message } } as const;
	}

	const finish = async (finishArgs: {
		status: "succeeded" | "failed";
		responseStatus: number;
		errorCode?: string;
		errorMessage: string | null;
	}) => {
		await ctx.runMutation(internal.plugins_runtime.finish_run_call, {
			callId: consumed._yay.callId,
			status: finishArgs.status,
			errorCode: finishArgs.errorCode,
			errorMessage: finishArgs.errorMessage,
			responseStatus: finishArgs.responseStatus,
		});
	};

	if (!auth._yay.principal.scopes.includes("secrets:read")) {
		await finish({
			status: "failed",
			responseStatus: 403,
			errorCode: "permission_denied",
			errorMessage: "Permission denied",
		});
		return { status: 403, body: { message: "Permission denied" } } as const;
	}

	const name = plugins_validate_secret_name(auth._yay.body.name);
	if (name._nay) {
		await finish({
			status: "failed",
			responseStatus: 400,
			errorCode: "invalid_input",
			errorMessage: name._nay.message,
		});
		return { status: 400, body: { message: name._nay.message } } as const;
	}

	const resolved = await ctx.runMutation(internal.plugins.get_secret_for_runtime, {
		organizationId: auth._yay.principal.organizationId,
		workspaceId: auth._yay.principal.workspaceId,
		installationId: auth._yay.principal.installationId,
		name: name._yay,
		runId: auth._yay.principal.runId,
		callId: consumed._yay.callId,
		tokenHash: await crypto_sha256_hex(get_bearer_token(request)!),
	});
	let value: string | null = null;
	if (resolved) {
		const decrypted = (await ctx.runAction(internal.plugins.decrypt_secret_for_runtime, {
			resolved,
		})) as plugins_decrypt_secret_for_runtime_Result;
		if (decrypted._nay) {
			// Raw decrypt errors never reach the call or the plugin.
			await finish({
				status: "failed",
				responseStatus: 500,
				errorCode: "storage_failure",
				errorMessage: "Failed to read secret",
			});
			return { status: 500, body: { message: "Failed to read secret" } } as const;
		}
		value = decrypted._yay;
	}

	const checked = (await ctx.runMutation(internal.plugins_runtime.validate_runner_host_call, {
		runId: auth._yay.principal.runId,
		callId: consumed._yay.callId,
		apiTokenHash: await crypto_sha256_hex(get_bearer_token(request)!),
		requiredScope: "secrets:read",
		finish: true,
	})) as validate_runner_host_call_Result;
	if (checked._nay) {
		await finish({
			status: "failed",
			responseStatus: 403,
			errorCode: "permission_denied",
			errorMessage: "Permission denied",
		});
		return { status: 403, body: { message: "Permission denied" } } as const;
	}
	return { status: 200, body: { value } } as const;
}

// #endregion runner host routes

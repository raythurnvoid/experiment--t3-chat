import { v, type Infer } from "convex/values";
import { internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import type { Doc, Id } from "./_generated/dataModel";
import type { RegisteredQuery } from "convex/server";
import { doc } from "convex-helpers/validators";
import app_convex_schema from "./schema.ts";
import { ai_chat_workspaces_db_authorize_file_scope } from "./ai_chat_workspaces.ts";
import {
	access_control_db_has_permission,
	access_control_subject_validator,
	type access_control_Subject,
} from "./access_control.ts";
import { activities_db_require_by_source_id } from "./activities_db.ts";
import { v_result } from "../server/convex-utils.ts";
import { crypto_sha256_hex, crypto_timing_safe_equal } from "../server/crypto-utils.ts";
import { server_path_parent_of } from "../server/server-utils.ts";
import { Result } from "common/errors-as-values-utils.ts";
import { files_ROOT_ID } from "../shared/files.ts";
import { files_saved_placement_db_get_node } from "../server/files-saved-placement.ts";
import {
	public_api_PLUGIN_RUN_TOKEN_REGEX,
	public_api_PLUGIN_SERVICE_TOKEN_REGEX,
	public_api_PLUGIN_UI_TOKEN_REGEX,
	type public_api_Scope,
} from "../shared/public-api.ts";
import { plugins_db_get_live_service_account } from "./plugins_service_accounts.ts";
import { plugins_file_grants_db_validate_pair } from "../server/plugins-file-grants.ts";
import { plugins_scheduled_access_db_authorize_assignment } from "./plugins_scheduled_access.ts";
import { public_api_credentials_db_has_live_account } from "./public_api_credentials_db.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). Do not keep request state in module-level values.
export const experimental_reuseContext = true;

export const CREDENTIAL_KEY_PREFIX = "pk_";

export const grant_scopes_validator = v.array(
	v.union(
		v.literal("files:list" satisfies public_api_Scope),
		v.literal("files:read" satisfies public_api_Scope),
		v.literal("files:download" satisfies public_api_Scope),
	),
);

export const user_credential_scopes_validator = v.array(
	v.union(
		v.literal("files:list" satisfies public_api_Scope),
		v.literal("files:read" satisfies public_api_Scope),
		v.literal("files:write" satisfies public_api_Scope),
		v.literal("files:download" satisfies public_api_Scope),
		v.literal("files:permissions" satisfies public_api_Scope),
		v.literal("files:read-only" satisfies public_api_Scope),
		v.literal("files:publish" satisfies public_api_Scope),
		v.literal("ai_chat:read" satisfies public_api_Scope),
		v.literal("plugin_data:read" satisfies public_api_Scope),
		v.literal("plugin_data:write" satisfies public_api_Scope),
	),
);

const plugin_run_scopes_validator = v.array(
	v.union(
		v.literal("files:list" satisfies public_api_Scope),
		v.literal("files:read" satisfies public_api_Scope),
		v.literal("files:write" satisfies public_api_Scope),
		v.literal("files:download" satisfies public_api_Scope),
		v.literal("files:restore" satisfies public_api_Scope),
		v.literal("volumes:write" satisfies public_api_Scope),
		v.literal("runs:follow_up" satisfies public_api_Scope),
		v.literal("secrets:read" satisfies public_api_Scope),
		v.literal("outbound:fetch" satisfies public_api_Scope),
		v.literal("activities:write" satisfies public_api_Scope),
		v.literal("plugin_data:read" satisfies public_api_Scope),
		v.literal("plugin_data:write" satisfies public_api_Scope),
	),
);

// Read-only by design: UI sessions never get write, secrets, or outbound scopes. Plugin data
// writes never use this token: a frame calls the `user_*` mutations in plugins_data.ts, which
// write as the acting member and check both the `plugin.data.user-write` capability and the
// member's own workspace content.write permission.
//
// `backend:invoke` is not a write scope on the frame itself: it only lets the frame start a plugin
// run, and that run's own token is what the backend writes with.
const plugin_ui_scopes_validator = v.array(
	v.union(
		v.literal("files:list" satisfies public_api_Scope),
		v.literal("files:read" satisfies public_api_Scope),
		v.literal("files:download" satisfies public_api_Scope),
		v.literal("plugin_data:read" satisfies public_api_Scope),
		v.literal("backend:invoke" satisfies public_api_Scope),
	),
);

export const plugin_service_scopes_validator = v.array(
	v.union(
		v.literal("plugin_data:read" satisfies public_api_Scope),
		v.literal("plugin_data:write" satisfies public_api_Scope),
		v.literal("files:write" satisfies public_api_Scope),
	),
);

/** A key bound to a service account acts as the account alone. Its user only sponsors the key. */
export function credential_subject(credential: Doc<"api_credentials">): access_control_Subject {
	return credential.serviceAccountId
		? { kind: "service_account", serviceAccountId: credential.serviceAccountId }
		: { kind: "user", userId: credential.userId, plugin: null };
}

/**
 * Reads both content permissions at once. `resolve_principal` returns them instead of deciding the
 * route's app permission itself, so its answer depends only on the token and can be cached per token.
 * The required scope maps to one permission later, in `public_api_resolve_live_principal`. Because
 * this is a Convex query, taking a role away updates the cached answer right away.
 */
async function get_workspace_content_permissions(
	ctx: QueryCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		subject: access_control_Subject;
	},
) {
	const { subject } = args;
	// Personal plugin selections give no workspace-wide permission.
	if (subject.kind === "plugin_pair") return { read: false, write: false };
	if (subject.kind === "service_account") {
		// An account can have General, private spaces, or both. The route needs to know only that the
		// account reaches some file. Each file check then decides with the account's own access.
		const has_general = async (permission: "content.read" | "content.write") =>
			(await ctx.db
				.query("access_control_permission_grants")
				.withIndex("by_organization_workspace_resource_serviceAccount_permission", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("resourceKind", "workspace")
						.eq("resourceId", args.workspaceId)
						.eq("principalKind", "service_account")
						.eq("serviceAccountId", subject.serviceAccountId)
						.eq("permission", permission),
				)
				.first()) !== null;
		// Ask the index for one space at each level. So the cost stays the same for an account in many spaces.
		const has_space = async (level: "read" | "write" | "manage") =>
			(await ctx.db
				.query("files_space_members")
				.withIndex("by_workspace_principal_lifetime_level", (q) =>
					q
						.eq("workspaceId", args.workspaceId)
						.eq("principal.id", subject.serviceAccountId)
						// An account row has no membership lifetime.
						.eq("principal.lifetime", undefined)
						.eq("level", level),
				)
				.first()) !== null;
		const [generalRead, generalWrite, spaceRead, spaceWrite, spaceManage] = await Promise.all([
			has_general("content.read"),
			has_general("content.write"),
			has_space("read"),
			has_space("write"),
			has_space("manage"),
		]);
		const write = generalWrite || spaceWrite || spaceManage;
		return { read: generalRead || spaceRead || write, write };
	}

	// The route gate asks about the person. The grants of a plugin's service account limit each file
	// check later.
	const [organization, workspace] = await Promise.all([
		ctx.db.get("organizations", args.organizationId),
		ctx.db.get("organizations_workspaces", args.workspaceId),
	]);
	if (
		!organization ||
		!workspace ||
		!organization.defaultWorkspaceId ||
		workspace.organizationId !== organization._id
	) {
		return { read: false, write: false };
	}
	const permissionArgs = {
		organizationId: organization._id,
		workspaceId: workspace._id,
		defaultWorkspaceId: organization.defaultWorkspaceId,
		organizationOwnerUserId: organization.ownerUserId,
		resource: { kind: "workspace" as const, id: String(workspace._id) },
		userId: subject.userId,
	};
	const [read, write] = await Promise.all([
		access_control_db_has_permission(ctx, { ...permissionArgs, permission: "content.read" }),
		access_control_db_has_permission(ctx, { ...permissionArgs, permission: "content.write" }),
	]);
	return { read, write };
}

export async function read_code_grant_budget(ctx: QueryCtx | MutationCtx, grant: Doc<"public_api_grants">) {
	if (grant.agentSource === null || grant.codeReadBudgetId === null) return null;
	const allowed = await ai_chat_workspaces_db_authorize_file_scope(ctx, {
		agentSource: grant.agentSource,
		organizationId: grant.organizationId,
		workspaceId: grant.workspaceId,
		userId: grant.userId,
	});
	if (allowed._nay) return null;
	return await ctx.db.get("ai_chat_code_read_budgets", grant.codeReadBudgetId);
}

// Principal resolution

/**
 * Facts only, keyed on the presented token alone so Convex can cache the result: identity,
 * tenancy, scopes, expiry timestamps, and content permissions. The two verdicts that depend on the
 * caller's clock and route — token expiry and the app permission mapped from its scope — are applied by
 * public_api_resolve_live_principal; never call this directly from a route. Liveness checks
 * (revocation, disable, uninstall, membership loss) are writes, so they invalidate the cache.
 */
export const resolve_principal = internalQuery({
	args: {
		presented: v.string(),
	},
	returns: v_result({
		_yay: v.union(
			v.object({
				kind: v.literal("public_api_grant"),
				agentSource: doc(app_convex_schema, "public_api_grants").fields.agentSource,
				serviceAccountId: v.null(),
				/** Who file checks act as. */
				subject: access_control_subject_validator,
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				userId: v.id("users"),
				expiresAt: v.number(),
				contentPermissions: v.object({ read: v.boolean(), write: v.boolean() }),
				scopes: grant_scopes_validator,
				principalKey: v.string(),
				credentialId: v.null(),
				pathPrefix: v.union(v.string(), v.null()),
			}),
			v.object({
				kind: v.literal("user_api_key"),
				serviceAccountId: v.union(v.id("access_control_service_accounts"), v.null()),
				/** Who file checks act as. */
				subject: access_control_subject_validator,
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				userId: v.id("users"),
				contentPermissions: v.object({ read: v.boolean(), write: v.boolean() }),
				scopes: user_credential_scopes_validator,
				principalKey: v.string(),
				credentialId: v.id("api_credentials"),
				pathPrefix: v.null(),
			}),
			v.object({
				kind: v.literal("plugin_run"),
				serviceAccountId: v.id("access_control_service_accounts"),
				/** Who file checks act as. */
				subject: access_control_subject_validator,
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				runId: v.id("plugins_event_runs"),
				installationId: v.id("plugins_workspace_installations"),
				pluginVersionId: v.id("plugins_versions"),
				/**
				 * The person whose upload started this run, or, on an invoke run, the invoking member,
				 * host-verified from the `plu_` session that called the invoke route. Used for file
				 * authorship, and as the eyes the run reads and writes files with: a run has no user of
				 * its own, so without that it would be a way around a restricted folder. See
				 * `public_api_visibility_user_id`.
				 */
				actorUserId: v.id("users"),
				/**
				 * The file the event fired for. All three are null for an event that fires on no file,
				 * including every invoke run.
				 */
				sourceFileNodeId: v.union(v.id("files_nodes"), v.null()),
				sourceAssetId: v.union(v.id("files_r2_assets"), v.null()),
				/** Current path of the source node's parent; plugin writes must land exactly here. */
				outputParentPath: v.union(v.string(), v.null()),
				apiTokenExpiresAt: v.number(),
				scopes: plugin_run_scopes_validator,
				principalKey: v.string(),
				/**
				 * Always null: a plugin run has no destination seal. The read routes call
				 * `public_api_is_path_inside_prefix(path, principal.pathPrefix)`, which treats null as
				 * "anywhere" — right here, because the run's personal file consent bounds its `subject`.
				 */
				pathPrefix: v.null(),
			}),
			v.object({
				kind: v.literal("plugin_ui"),
				serviceAccountId: v.id("access_control_service_accounts"),
				/** Who file checks act as. */
				subject: access_control_subject_validator,
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				userId: v.id("users"),
				installationId: v.id("plugins_workspace_installations"),
				pluginVersionId: v.id("plugins_versions"),
				sessionId: v.id("plugins_ui_sessions"),
				sessionExpiresAt: v.number(),
				contentPermissions: v.object({ read: v.boolean(), write: v.boolean() }),
				scopes: plugin_ui_scopes_validator,
				principalKey: v.string(),
				credentialId: v.null(),
				pathPrefix: v.null(),
			}),
			v.object({
				kind: v.literal("plugin_service"),
				serviceAccountId: v.id("access_control_service_accounts"),
				/** Who file checks act as. */
				subject: access_control_subject_validator,
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				grantId: v.id("plugin_service_grants"),
				installationId: v.id("plugins_workspace_installations"),
				pluginVersionId: v.id("plugins_versions"),
				/**
				 * The member whose plugin frame asked for this grant. The service has no user of its own,
				 * so this is the authorship it writes with and the eyes it reads with, the same way a
				 * plugin run uses the person whose upload started it.
				 */
				actorUserId: v.id("users"),
				/**
				 * Which phase the grant is in. `seal-processing` refuses a grant that is already
				 * `processing`, `verify-live` refuses a phase the service did not expect, and only a
				 * `processing` grant may upload files. Permissions are not one of those differences:
				 * both phases resolve with the actor's live membership and permissions below.
				 */
				phase: v.union(v.literal("interactive"), v.literal("processing")),
				expiresAt: v.number(),
				contentPermissions: v.object({ read: v.boolean(), write: v.boolean() }),
				scopes: plugin_service_scopes_validator,
				principalKey: v.string(),
				credentialId: v.null(),
				pathPrefix: v.union(v.string(), v.null()),
			}),
		),
	}),
	handler: async (ctx, args) => {
		if (public_api_PLUGIN_RUN_TOKEN_REGEX.test(args.presented)) {
			const apiTokenHash = await crypto_sha256_hex(args.presented);
			const pluginRun = await ctx.db
				.query("plugins_event_runs")
				.withIndex("by_apiTokenHash", (q) => q.eq("apiTokenHash", apiTokenHash))
				.unique();
			if (!pluginRun || !pluginRun.filePairId || !pluginRun.apiTokenExpiresAt) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			const activity = await activities_db_require_by_source_id(ctx, pluginRun._id);
			if (activity.status !== "running") {
				return Result({ _nay: { message: "Unauthenticated" } });
			}

			// A run's authority dies with its installation. Uninstalling deletes the installation doc,
			// upgrading writes a different pluginVersionId, and workspace purge disables the installation.
			// Keep all three checks in this live-token door.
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
				installation.pluginVersionId !== pluginRun.pluginVersionId ||
				installation.organizationId !== pluginRun.organizationId ||
				installation.workspaceId !== pluginRun.workspaceId
			) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			if (
				!(await plugins_db_get_live_service_account(ctx, {
					installation,
					serviceAccountId: pluginRun.serviceAccountId,
				}))
			) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			const [actor, membership] = await Promise.all([
				ctx.db.get("users", pluginRun.actorUserId),
				ctx.db
					.query("organizations_workspaces_users")
					.withIndex("by_active_user_organization_workspace", (q) =>
						q
							.eq("active", true)
							.eq("userId", pluginRun.actorUserId)
							.eq("organizationId", pluginRun.organizationId)
							.eq("workspaceId", pluginRun.workspaceId),
					)
					.first(),
			]);
			if (!actor || actor.deletedAt != null || !membership || membership.pendingOrganizationRemoval) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			if (
				!(await plugins_file_grants_db_validate_pair(ctx, {
					pairId: pluginRun.filePairId,
					installationId: installation._id,
					userId: pluginRun.actorUserId,
				}))
			) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			const scheduledAssignment =
				pluginRun.event === "schedule.interval.elapsed"
					? await plugins_scheduled_access_db_authorize_assignment(ctx, { installation, run: pluginRun })
					: null;
			if (scheduledAssignment?._nay) return Result({ _nay: { message: "Unauthenticated" } });
			const acceptedCapabilities = pluginRun.acceptedCapabilities.filter((capability) =>
				installation.acceptedCapabilities.includes(capability),
			);

			// Archived counts as missing: a run's authority dies with its triggering upload, and a
			// write authorized past this point would resurrect the archived parent folder as a new
			// active node (the download path already fails closed on archived sources in r2.ts).
			// A run that fired on no file has no source to lose, so it skips this check instead of
			// failing it.
			const sourceFileNode = pluginRun.fileNodeId
				? await files_saved_placement_db_get_node(ctx.db, pluginRun.fileNodeId)
				: null;
			if (
				pluginRun.fileNodeId &&
				(!sourceFileNode ||
					sourceFileNode.archiveOperationId !== null ||
					sourceFileNode.organizationId !== pluginRun.organizationId ||
					sourceFileNode.workspaceId !== pluginRun.workspaceId)
			) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			const outputParentPath = sourceFileNode
				? sourceFileNode.parentId === files_ROOT_ID
					? "/"
					: server_path_parent_of(sourceFileNode.path)
				: null;

			// Platform baseline: download the exact triggering asset, write Markdown siblings, and
			// opt into the workspace activity feed (self-disclosure, so no extra consent).
			// A run that fired on no file gets neither file door: it has nothing to download, and no
			// place a sibling write could land.
			// Scheduled runs start with no baseline scopes. Their user's grant supplies consent below.
			const scopes: Infer<typeof plugin_run_scopes_validator> = scheduledAssignment
				? []
				: sourceFileNode
					? ["files:download", "files:write", "activities:write"]
					: ["activities:write"];
			if (acceptedCapabilities.includes("plugin.secrets.read")) {
				scopes.push("secrets:read");
			}
			if (acceptedCapabilities.includes("outbound.fetch")) {
				scopes.push("outbound:fetch");
			}
			// Plugin-data access is never part of the baseline. An installation that predates the store
			// consented to a plugin that could persist nothing, and it keeps that deal until an upgrade
			// makes the workspace accept the new capability.
			if (acceptedCapabilities.includes("plugin.data.read")) {
				scopes.push("plugin_data:read");
			}
			if (acceptedCapabilities.includes("plugin.data.write")) {
				scopes.push("plugin_data:write");
			}
			if (acceptedCapabilities.includes("workspace.volumes.write")) {
				const organization = await ctx.db.get("organizations", pluginRun.organizationId);
				if (
					organization?.defaultWorkspaceId &&
					(await access_control_db_has_permission(ctx, {
						organizationId: organization._id,
						workspaceId: workspace._id,
						defaultWorkspaceId: organization.defaultWorkspaceId,
						organizationOwnerUserId: organization.ownerUserId,
						userId: actor._id,
						resource: { kind: "plugin_installation", id: installation._id },
						permission: "workspace.plugins.manage",
					}))
				) {
					scopes.push("volumes:write");
				}
			}
			// Runs and frames use the same personal file consent. `files:download` stays source-only.
			if (acceptedCapabilities.includes("workspace.files.read")) {
				scopes.push("files:read", "files:list");
			}
			// An invoke run has no source, so the sibling-write baseline above gave it no `files:write`.
			// Own-write is its one write consent, bounded by editable plugin labels in the write
			// doors.
			if (
				pluginRun.event === "ui.invoke.requested" &&
				acceptedCapabilities.includes("workspace.files.own-write") &&
				!scopes.includes("files:write")
			) {
				scopes.push("files:write");
			}
			// Restore is its own consent, so `files:write` alone never restores. Scheduled runs have no
			// Trash access, so they never get it.
			if (!scheduledAssignment && acceptedCapabilities.includes("workspace.files.restore")) {
				scopes.push("files:restore");
			}

			const consentScopes: readonly public_api_Scope[] = scheduledAssignment?._yay?.grant.runAs?.scopes ?? [];
			const effectiveScopes: Infer<typeof plugin_run_scopes_validator> = scheduledAssignment
				? [...scopes.filter((scope) => consentScopes.includes(scope)), "runs:follow_up"]
				: scopes;
			return Result({
				_yay: {
					kind: "plugin_run" as const,
					serviceAccountId: pluginRun.serviceAccountId,
					subject: { kind: "plugin_pair" as const, pairId: pluginRun.filePairId },
					organizationId: pluginRun.organizationId,
					workspaceId: pluginRun.workspaceId,
					runId: pluginRun._id,
					installationId: pluginRun.installationId,
					pluginVersionId: pluginRun.pluginVersionId,
					actorUserId: pluginRun.actorUserId,
					// An invoke run stores no source fields at all, and the validator wants explicit null.
					sourceFileNodeId: pluginRun.fileNodeId ?? null,
					sourceAssetId: pluginRun.assetId ?? null,
					outputParentPath,
					// The HTTP layer checks this clock after cache retrieval. Never cache a live-time verdict.
					apiTokenExpiresAt: Math.min(pluginRun.apiTokenExpiresAt, activity.deadlineAt),
					scopes: effectiveScopes,
					principalKey: `plugin_run:${pluginRun._id}`,
					pathPrefix: null,
				},
			});
		}

		if (public_api_PLUGIN_UI_TOKEN_REGEX.test(args.presented)) {
			// A page and a file view both get their `plu_` token from the same table, and nothing on this
			// path can tell the two apart: the lookup below is by token hash alone, and the principal this
			// branch returns carries no frame kind at all. So read every rule here as a rule for both.
			//
			// The file-view row keeps one extra field, `fileNodeId`, and the token-refresh route in
			// `plugins_ui.ts` is the only place in the backend that reads it.
			const tokenHash = await crypto_sha256_hex(args.presented);
			const session = await ctx.db
				.query("plugins_ui_sessions")
				.withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash))
				.unique();
			if (!session) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}

			// A UI session is only valid while its installation stays as it was. Uninstalling deletes the
			// installation doc, upgrading writes a different pluginVersionId, and workspace purge disables
			// the installation. Keep all three checks in this live-token door.
			const [installation, workspace] = await Promise.all([
				ctx.db.get("plugins_workspace_installations", session.installationId),
				ctx.db.get("organizations_workspaces", session.workspaceId),
			]);
			if (
				!installation ||
				!workspace ||
				workspace.organizationId !== session.organizationId ||
				workspace.pluginDataPurgeStartedAt !== undefined ||
				installation.status !== "enabled" ||
				installation.pluginVersionId !== session.pluginVersionId ||
				installation.organizationId !== session.organizationId ||
				installation.workspaceId !== session.workspaceId
			) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			if (
				!(await plugins_db_get_live_service_account(ctx, { installation, serviceAccountId: session.serviceAccountId }))
			) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}

			// The frame acts on behalf of the minting user: it can never read what that user cannot.
			const user = await ctx.db.get("users", session.userId);
			if (!user || user.deletedAt != null) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			const membership = await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_active_user_organization_workspace", (q) =>
					q
						.eq("active", true)
						.eq("userId", session.userId)
						.eq("organizationId", session.organizationId)
						.eq("workspaceId", session.workspaceId),
				)
				.first();
			if (!membership || membership.pendingOrganizationRemoval) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			if (
				!(await plugins_file_grants_db_validate_pair(ctx, {
					pairId: session.filePairId,
					installationId: installation._id,
					userId: session.userId,
				}))
			) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			const contentPermissions = await get_workspace_content_permissions(ctx, {
				organizationId: session.organizationId,
				workspaceId: session.workspaceId,
				subject: { kind: "user", userId: session.userId, plugin: null },
			});

			// Workspace file reads are consent-gated; UI sessions never get secrets or outbound scopes.
			const scopes: Infer<typeof plugin_ui_scopes_validator> = installation.acceptedCapabilities.includes(
				"workspace.files.read",
			)
				? ["files:list", "files:read", "files:download"]
				: [];
			// A frame may show what its plugin stored, but never write it. A UI session can belong to an
			// anonymous identity, and a frame is the surface an XSS reaches first, so a stored write from
			// here would become injected input that the plugin's backend later acts on with its secrets.
			if (installation.acceptedCapabilities.includes("plugin.data.read")) {
				scopes.push("plugin_data:read");
			}
			// The invoke route also maps this scope to content.write, so a workspace viewer's frame
			// carries the scope and is still refused there.
			if (installation.acceptedCapabilities.includes("plugin.backend.invoke")) {
				scopes.push("backend:invoke");
			}

			return Result({
				_yay: {
					kind: "plugin_ui" as const,
					serviceAccountId: session.serviceAccountId,
					subject: { kind: "plugin_pair" as const, pairId: session.filePairId },
					organizationId: session.organizationId,
					workspaceId: session.workspaceId,
					userId: session.userId,
					installationId: session.installationId,
					pluginVersionId: session.pluginVersionId,
					sessionId: session._id,
					sessionExpiresAt: session.expiresAt,
					contentPermissions,
					scopes,
					// Keep one rate-limit identity across token rotation and fresh iframe sessions.
					principalKey: `plugin_ui:${session.organizationId}:${session.workspaceId}:${session.userId}:${session.installationId}`,
					credentialId: null,
					pathPrefix: null,
				},
			});
		}

		if (public_api_PLUGIN_SERVICE_TOKEN_REGEX.test(args.presented)) {
			const tokenHash = await crypto_sha256_hex(args.presented);
			const grant = await ctx.db
				.query("plugin_service_grants")
				.withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash))
				.unique();
			if (!grant || !grant.filePairId || grant.revokedAt != null) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}

			// The grant belongs to the installation, so it dies with it. Uninstalling deletes the
			// installation doc, and upgrading to another version writes a different pluginVersionId. The
			// check below sees either change and refuses the grant on its next call.
			//
			// Workspace purge writes `disabled` before it drains grants and installations, so reject that
			// state here even while the grant doc still exists.
			//
			// The connect capability is rechecked for the same reason the scopes are below: taking it
			// away on upgrade must stop the outside server now, not when the grant expires.
			const [installation, workspace] = await Promise.all([
				ctx.db.get("plugins_workspace_installations", grant.installationId),
				ctx.db.get("organizations_workspaces", grant.workspaceId),
			]);
			if (
				!installation ||
				!workspace ||
				workspace.organizationId !== grant.organizationId ||
				workspace.pluginDataPurgeStartedAt !== undefined ||
				installation.status !== "enabled" ||
				installation.pluginVersionId !== grant.pluginVersionId ||
				installation.organizationId !== grant.organizationId ||
				installation.workspaceId !== grant.workspaceId ||
				!installation.acceptedCapabilities.includes("plugin.service.connect")
			) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			if (
				!(await plugins_db_get_live_service_account(ctx, { installation, serviceAccountId: grant.serviceAccountId }))
			) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}

			const actor = await ctx.db.get("users", grant.actorUserId);
			if (!actor || actor.deletedAt != null) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			const membership = await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_active_user_organization_workspace", (q) =>
					q
						.eq("active", true)
						.eq("userId", grant.actorUserId)
						.eq("organizationId", grant.organizationId)
						.eq("workspaceId", grant.workspaceId),
				)
				.first();
			// A grant acts for its actor, so the actor has to still be a member. Both phases need that,
			// including `processing`. Being sealed to one destination path prefix bounds where a grant
			// writes, not whether its member may still write, so it earns no exemption here.
			if (!membership || membership.pendingOrganizationRemoval) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			if (
				!(await plugins_file_grants_db_validate_pair(ctx, {
					pairId: grant.filePairId,
					installationId: installation._id,
					userId: grant.actorUserId,
				}))
			) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			const contentPermissions = await get_workspace_content_permissions(ctx, {
				organizationId: grant.organizationId,
				workspaceId: grant.workspaceId,
				subject: { kind: "user", userId: grant.actorUserId, plugin: null },
			});

			// The grant is issued with the scopes the exchange asked for, but the installation's accepted
			// capabilities are still the ceiling. An upgrade never reaches this point. It replaces
			// `pluginVersionId`, and the version check above refuses the grant, so an upgrade revokes it
			// instead of narrowing it. Install acceptance is all-or-nothing today, and the only two writers
			// of `acceptedCapabilities` set it from the version they are installing, so a version change is
			// the only way a capability can disappear.
			//
			// Keep the rechecks below as defence in depth: they are cheap, and they still hold the ceiling
			// if someone later writes `acceptedCapabilities` without moving the version.
			const scopes: Infer<typeof plugin_service_scopes_validator> = [];
			if (grant.scopes.includes("plugin_data:read") && installation.acceptedCapabilities.includes("plugin.data.read")) {
				scopes.push("plugin_data:read");
			}
			if (
				grant.scopes.includes("plugin_data:write") &&
				installation.acceptedCapabilities.includes("plugin.data.write")
			) {
				scopes.push("plugin_data:write");
			}
			// A file write must land somewhere the grant was told to write. A grant without a destination
			// prefix loses the scope, so the "no prefix means anywhere" reading of `pathPrefix` below can
			// never be reached from here. The capability recheck is the same defence in depth as above.
			if (
				grant.scopes.includes("files:write") &&
				installation.acceptedCapabilities.includes("workspace.files.write") &&
				grant.destinationPathPrefix != null
			) {
				scopes.push("files:write");
			}

			return Result({
				_yay: {
					kind: "plugin_service" as const,
					serviceAccountId: grant.serviceAccountId,
					subject: { kind: "plugin_pair" as const, pairId: grant.filePairId },
					organizationId: grant.organizationId,
					workspaceId: grant.workspaceId,
					grantId: grant._id,
					installationId: grant.installationId,
					pluginVersionId: grant.pluginVersionId,
					actorUserId: grant.actorUserId,
					phase: grant.phase,
					expiresAt: grant.expiresAt,
					contentPermissions,
					scopes,
					principalKey: grant.principalKey,
					credentialId: null,
					pathPrefix: grant.destinationPathPrefix,
				},
			});
		}

		if (args.presented.startsWith(CREDENTIAL_KEY_PREFIX)) {
			const separatorIndex = args.presented.indexOf(".");
			if (separatorIndex <= 0 || separatorIndex === args.presented.length - 1) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}

			const keyId = args.presented.slice(0, separatorIndex);
			const secret = args.presented.slice(separatorIndex + 1);
			const credentials = await ctx.db
				.query("api_credentials")
				.withIndex("by_keyId", (q) => q.eq("keyId", keyId))
				.take(2);
			if (credentials.length !== 1) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}

			const credential = credentials[0];
			if (credential.revokedAt != null) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}

			const secretHash = await crypto_sha256_hex(secret);
			if (!crypto_timing_safe_equal(secretHash, credential.secretHash)) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			if (!(await public_api_credentials_db_has_live_account(ctx, credential))) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}

			const user = await ctx.db.get("users", credential.userId);
			if (!user || user.deletedAt != null) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}

			const membership = await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_active_user_organization_workspace", (q) =>
					q
						.eq("active", true)
						.eq("userId", credential.userId)
						.eq("organizationId", credential.organizationId)
						.eq("workspaceId", credential.workspaceId),
				)
				.first();
			if (!membership) {
				return Result({ _nay: { message: "Unauthenticated" } });
			}
			const subject = credential_subject(credential);
			const contentPermissions = await get_workspace_content_permissions(ctx, {
				organizationId: credential.organizationId,
				workspaceId: credential.workspaceId,
				subject,
			});

			return Result({
				_yay: {
					kind: "user_api_key" as const,
					serviceAccountId: credential.serviceAccountId,
					subject,
					organizationId: credential.organizationId,
					workspaceId: credential.workspaceId,
					userId: credential.userId,
					contentPermissions,
					scopes: credential.scopes,
					principalKey: credential.keyId,
					credentialId: credential._id,
					pathPrefix: null,
				},
			});
		}

		const tokenHash = await crypto_sha256_hex(args.presented);
		const grant = await ctx.db
			.query("public_api_grants")
			.withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash))
			.first();
		if (!grant) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}
		if (grant.agentSource !== null && !(await read_code_grant_budget(ctx, grant))) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}
		const user = await ctx.db.get("users", grant.userId);
		if (!user || user.deletedAt !== undefined) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const membership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_active_user_organization_workspace", (q) =>
				q
					.eq("active", true)
					.eq("userId", grant.userId)
					.eq("organizationId", grant.organizationId)
					.eq("workspaceId", grant.workspaceId),
			)
			.first();
		if (!membership) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}
		const contentPermissions = await get_workspace_content_permissions(ctx, {
			organizationId: grant.organizationId,
			workspaceId: grant.workspaceId,
			subject: { kind: "user", userId: grant.userId, plugin: null },
		});

		return Result({
			_yay: {
				kind: "public_api_grant" as const,
				agentSource: grant.agentSource,
				serviceAccountId: null,
				subject: { kind: "user" as const, userId: grant.userId, plugin: null },
				organizationId: grant.organizationId,
				workspaceId: grant.workspaceId,
				userId: grant.userId,
				expiresAt: grant.expiresAt,
				contentPermissions,
				scopes: grant.scopes,
				principalKey: grant.principalKey,
				credentialId: null,
				pathPrefix: grant.pathPrefix,
			},
		});
	},
});

export type public_api_resolve_principal_Result =
	typeof resolve_principal extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

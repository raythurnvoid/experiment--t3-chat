// The `/api/v1/plugins/service-grants/*` routes.
//
// A service exchanges a plugin frame's short-lived `plu_` token for its own `psg_` grant, renews
// that grant, and checks whether it may still act. Plugin pages and file views use the same flow.
//
// Each call needs the bearer token and the publisher's registered service secret. The bearer names
// the installation and member. The secret is checked against its hash in `plugins_service_registrations`
// for that plugin name. A frame token alone cannot authorize a service call.
//
// `public_api.ts` owns grant storage, token formats, and resolution. This module owns the grant lifecycle.
import type { RegisteredQuery } from "convex/server";
import { v } from "convex/values";
import { doc } from "convex-helpers/validators";
import { z } from "zod";

import { internal } from "./_generated/api.js";
import { internalQuery, type ActionCtx, type QueryCtx } from "./_generated/server.js";
import type { Doc, Id } from "./_generated/dataModel";
import type {
	public_api_create_plugin_service_grant_Result,
	public_api_resolve_principal_Result,
	public_api_rotate_plugin_service_grant_Result,
} from "./public_api.ts";
import app_convex_schema from "./schema.ts";
import { rate_limiter_http_client_key, rate_limiter_limit_by_key } from "./rate_limiter.ts";
import { crypto_sha256_hex, crypto_timing_safe_equal } from "../server/crypto-utils.ts";
import { v_result } from "../server/convex-utils.ts";
import { Result } from "common/errors-as-values-utils.ts";
import { server_path_normalize, server_request_json_parse_and_validate } from "../server/server-utils.ts";
import { files_normalize_name } from "../shared/files.ts";
import { path_extract_segments_from } from "../shared/paths.ts";
import type { plugins_Capability } from "../shared/plugins.ts";
import { public_api_PLUGIN_SERVICE_TOKEN_REGEX, public_api_PLUGIN_UI_TOKEN_REGEX } from "../shared/public-api.ts";
import { access_control_db_can_act_on_file_node } from "./access_control.ts";
import { plugins_db_get_live_service_account } from "./plugins_service_accounts.ts";
import { files_db_create_path_lookups } from "../server/files.ts";
import { plugins_file_grants_db_validate_pair } from "../server/plugins-file-grants.ts";

// #region shared

/**
 * The workspace capability that gates each registered scope at the exchange and the seal.
 *
 * `plugin.service.connect` is always required on top of these: it is the one the install dialog
 * warns about. Asking for every gating capability up front means a half-consented install fails
 * at the exchange instead of halfway through the service's work.
 *
 * Read-only changes and force check `workspace.files.manage-read-only` at each final write.
 * The exchange itself grants no authority to bypass a file's flag.
 */
const SCOPE_GATING_CAPABILITY = {
	"plugin_data:read": "plugin.data.read",
	"plugin_data:write": "plugin.data.write",
	"files:write": "workspace.files.write",
} as const satisfies Record<Doc<"plugins_service_registrations">["scopes"][number], plugins_Capability>;

function get_service_secret(request: Request) {
	const header = request.headers.get("X-Bonobo-Service-Authorization");
	const prefix = "Bearer ";
	if (!header?.startsWith(prefix)) {
		return null;
	}
	const secret = header.slice(prefix.length).trim();
	return secret.length > 0 ? secret : null;
}

function get_bearer_token(request: Request) {
	const header = request.headers.get("Authorization");
	const prefix = "Bearer ";
	if (!header?.startsWith(prefix)) {
		return null;
	}
	const token = header.slice(prefix.length).trim();
	return token.length > 0 ? token : null;
}

/**
 * The shared shape of all four routes: both credentials are parsed, the bearer is resolved, and
 * then the presented secret is proven against the plugin's registration.
 *
 * Every authentication failure answers with the same `Unauthorized` literal, so a caller cannot tell
 * a wrong secret from a wrong token from a token that expired a minute ago. Any other `_nay` is a
 * body problem. Callers own the status mapping.
 *
 * The bearer token is looked up BEFORE the secret is proven, because the registration that holds
 * the secret's hash belongs to the installation the token points at. That lookup is the same work
 * `/api/v1/*` already does for any caller, so it adds no new cost. And an attacker still learns
 * nothing from it: every failure answers the same word, and the `public_api_auth` rate bucket
 * limits how fast they can try.
 *
 * The registration lookup is also what binds the secret to ONE plugin. Every plugin frame is
 * served from the same asset origin, so one frame can read another frame's `plu_` token; a service
 * that presented a stolen token from another plugin finds that plugin's registration — a hash its
 * own secret does not match.
 */
async function authorize_service_request<Body>(args: {
	ctx: ActionCtx;
	request: Request;
	tokenRegex: RegExp;
	bodyValidator: z.ZodSchema<Body>;
}) {
	const { ctx, request } = args;

	const presentedSecret = get_service_secret(request);
	if (!presentedSecret) {
		return Result({ _nay: { message: "Unauthorized" } });
	}

	const token = get_bearer_token(request);
	if (!token || !args.tokenRegex.test(token)) {
		return Result({ _nay: { message: "Unauthorized" } });
	}
	const resolved: public_api_resolve_principal_Result = await ctx.runQuery(
		internal.public_api_principal.resolve_principal,
		{
			presented: token,
		},
	);
	if (resolved._nay) {
		return Result({ _nay: { message: "Unauthorized" } });
	}
	// The token regexes only match UI tokens and service grants, so any other principal kind is a
	// resolver surprise. Refuse it the flat way; the routes still narrow to the one kind they take.
	const principal = resolved._yay;
	if (principal.kind !== "plugin_ui" && principal.kind !== "plugin_service") {
		return Result({ _nay: { message: "Unauthorized" } });
	}

	const installation: get_installation_capabilities_Result = await ctx.runQuery(
		internal.plugins_service.get_installation_capabilities,
		{
			organizationId: principal.organizationId,
			workspaceId: principal.workspaceId,
			installationId: principal.installationId,
		},
	);
	// A dead installation and a missing registration answer like a wrong secret. Nothing before
	// this line has proven the caller is anyone, so a distinct status would hand out state.
	if (installation._nay || !installation._yay.registration) {
		return Result({ _nay: { message: "Unauthorized" } });
	}
	// The digests are compared instead of the secrets themselves so the constant-time compare
	// cannot leak the secret's length.
	if (!crypto_timing_safe_equal(await crypto_sha256_hex(presentedSecret), installation._yay.registration.hash)) {
		return Result({ _nay: { message: "Unauthorized" } });
	}

	const body = await server_request_json_parse_and_validate(request, args.bodyValidator);
	if (body._nay) {
		return Result({ _nay: { message: body._nay.message } });
	}

	return Result({
		_yay: {
			principal,
			presentedToken: token,
			body: body._yay,
			pluginName: installation._yay.pluginName,
			acceptedCapabilities: installation._yay.acceptedCapabilities,
			registeredScopes: installation._yay.registration.scopes,
			serviceSecretHash: installation._yay.registration.hash,
		},
	});
}

/**
 * The capabilities the exchange and the seal require: the connect consent plus the gate for each
 * registered scope. Returns the missing ones, so the caller can log them before refusing.
 */
function missing_service_capabilities(args: {
	acceptedCapabilities: readonly plugins_Capability[];
	registeredScopes: Doc<"plugins_service_registrations">["scopes"];
}) {
	const required: plugins_Capability[] = [
		"plugin.service.connect",
		...args.registeredScopes.map((scope) => SCOPE_GATING_CAPABILITY[scope]),
	];
	return required.filter((capability) => !args.acceptedCapabilities.includes(capability));
}

/**
 * The capabilities the workspace accepted for one installation, plus the plugin's service
 * registration when one exists.
 *
 * The mint refuses a disabled or foreign installation itself, but it narrows a missing scope
 * capability away instead of refusing, and it would have already written the grant doc by the time
 * the caller saw the narrowed list. So the exchange asks first and refuses without writing anything.
 *
 * This query also returns the registration, so proving the secret needs no second query. The hash
 * stays inside this internal boundary; the publisher-facing query never returns it.
 */
export const get_installation_capabilities = internalQuery({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
	},
	returns: v_result({
		_yay: v.object({
			pluginName: v.string(),
			acceptedCapabilities: doc(app_convex_schema, "plugins_workspace_installations").fields.acceptedCapabilities,
			registration: v.union(
				v.object({
					hash: v.string(),
					scopes: doc(app_convex_schema, "plugins_service_registrations").fields.scopes,
				}),
				v.null(),
			),
		}),
	}),
	handler: async (ctx, args) => {
		const [installation, workspace] = await Promise.all([
			ctx.db.get("plugins_workspace_installations", args.installationId),
			ctx.db.get("organizations_workspaces", args.workspaceId),
		]);
		if (
			!installation ||
			!workspace ||
			workspace.organizationId !== args.organizationId ||
			workspace.pluginDataPurgeStartedAt !== undefined ||
			installation.status !== "enabled" ||
			installation.organizationId !== args.organizationId ||
			installation.workspaceId !== args.workspaceId
		) {
			return Result({ _nay: { message: "Not found" } });
		}

		const registration = await ctx.db
			.query("plugins_service_registrations")
			.withIndex("by_pluginName", (q) => q.eq("pluginName", installation.pluginName))
			.first();

		return Result({
			_yay: {
				pluginName: installation.pluginName,
				acceptedCapabilities: installation.acceptedCapabilities,
				registration: registration ? { hash: registration.exchangeSecretHash, scopes: registration.scopes } : null,
			},
		});
	},
});

type get_installation_capabilities_Result =
	typeof get_installation_capabilities extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

export async function plugins_service_db_can_write_destination(
	ctx: QueryCtx,
	args: {
		installation: Doc<"plugins_workspace_installations">;
		actorUserId: Id<"users">;
		filePairId: Id<"plugins_file_pairs">;
		destinationPathPrefix: string;
	},
) {
	if (
		!(await plugins_file_grants_db_validate_pair(ctx, {
			pairId: args.filePairId,
			installationId: args.installation._id,
			userId: args.actorUserId,
		}))
	)
		return false;
	const lookups = await files_db_create_path_lookups(ctx, args.installation);
	const node =
		(await lookups.get(args.destinationPathPrefix)) ??
		(await lookups.find_existing_parent(args.destinationPathPrefix)).node;
	if (node && node.kind !== "folder") return false;
	return await access_control_db_can_act_on_file_node(ctx, {
		organizationId: args.installation.organizationId,
		workspaceId: args.installation.workspaceId,
		subject: { kind: "plugin_pair", pairId: args.filePairId },
		fileNode: node,
		permission: "content.write",
	});
}

/**
 * The refusals the grant mutations can return, and the status each one is.
 */
function grant_failure(message: string) {
	if (message === "Unauthorized") {
		return { status: 401, body: { message, errorCode: "unauthenticated" } } as const;
	}
	// What rotation returns for every liveness failure. The route resolved the same grant a moment
	// earlier, so this only happens when the world changed in between — the installation uninstalled
	// or upgraded, or the actor removed, between the query and the mutation.
	if (message === "Unauthenticated") {
		return { status: 401, body: { message, errorCode: "unauthenticated" } } as const;
	}
	if (message === "Permission denied") {
		return { status: 403, body: { message, errorCode: "permission_denied" } } as const;
	}
	if (message === "Not found") {
		return { status: 404, body: { message, errorCode: "not_found" } } as const;
	}
	// The only refusal that is not about the caller: two 32-byte random tokens would have to collide.
	if (message === "Failed to mint a unique grant token") {
		return { status: 500, body: { message, errorCode: "internal_error" } } as const;
	}

	return { status: 400, body: { message, errorCode: "invalid_input" } } as const;
}

// #endregion shared

// #region exchange

/**
 * Only an optional retry ID comes from the body. The tenant, installation, plugin, scopes,
 * and the destination all come from the live installation the UI token points at, so a service
 * that asked for more than its workspace agreed to would be asking a field that does not exist.
 */
const exchange_body_validator = z.object({ requestId: z.string().min(1).max(128).optional() }).strict();

export type plugins_service_http_exchange_Body = z.infer<typeof exchange_body_validator>;

export async function plugins_service_http_exchange(ctx: ActionCtx, request: Request) {
	const auth = await authorize_service_request({
		ctx,
		request,
		tokenRegex: public_api_PLUGIN_UI_TOKEN_REGEX,
		bodyValidator: exchange_body_validator,
	});
	if (auth._nay) {
		if (auth._nay.message === "Unauthorized") {
			return { status: 401, body: { message: auth._nay.message, errorCode: "unauthenticated" } } as const;
		}
		return { status: 400, body: { message: auth._nay.message, errorCode: "invalid_input" } } as const;
	}

	// Only a UI token starts a grant, and a page and a file view both carry one. A grant that could
	// exchange itself would keep a service alive forever without a member ever opening one of the
	// plugin's frames again, and a leaked exchange secret would then be enough on its own. The regex
	// has already refused every other format; this narrows the union.
	const principal = auth._yay.principal;
	if (principal.kind !== "plugin_ui") {
		return { status: 401, body: { message: "Unauthorized", errorCode: "unauthenticated" } } as const;
	}

	const now = Date.now();
	// `resolve_principal` proves the session exists and its installation is still live, but it does
	// not judge the clock. Every caller applies that verdict itself.
	if (principal.sessionExpiresAt <= now) {
		return { status: 401, body: { message: "Unauthorized", errorCode: "unauthenticated" } } as const;
	}

	const missing = missing_service_capabilities(auth._yay);
	if (missing.length > 0) {
		console.warn("Plugin service grant exchange refused for missing capabilities", {
			installationId: principal.installationId,
			missing,
		});
		return { status: 403, body: { message: "Permission denied", errorCode: "permission_denied" } } as const;
	}

	// No file-write scope is asked for here even when the registration holds one. It only exists
	// together with a destination prefix, and the destination is chosen when the work starts, not
	// when the service connects. The seal route below is what trades this grant for a processing
	// one that carries `files:write` and the exact prefix.
	const minted: public_api_create_plugin_service_grant_Result = await ctx.runMutation(
		internal.public_api.create_plugin_service_grant,
		{
			organizationId: principal.organizationId,
			workspaceId: principal.workspaceId,
			installationId: principal.installationId,
			actorUserId: principal.userId,
			requestedScopes: auth._yay.registeredScopes.filter((scope) => scope !== "files:write"),
			destinationPathPrefix: null,
			// The service holds this one while a member is watching the frame. A `processing` grant is
			// what outlives them, and it is minted by the seal flow, not by an exchange.
			phase: "interactive",
			lifecycle: {
				presented: auth._yay.presentedToken,
				requestId: auth._yay.body.requestId,
				serviceSecretHash: auth._yay.serviceSecretHash,
			},
			now,
		},
	);
	if (minted._nay) {
		return grant_failure(minted._nay.message);
	}

	return {
		status: 200,
		body: {
			token: minted._yay.token,
			expiresAt: minted._yay.expiresAt,
			scopes: minted._yay.scopes,
			principalKey: minted._yay.principalKey,
			actorUserId: String(principal.userId),
			organizationId: String(principal.organizationId),
			workspaceId: String(principal.workspaceId),
			installationId: String(principal.installationId),
		},
	} as const;
}

// #endregion exchange

// #region renew

/**
 * Renewal takes only an optional retry ID. Authority still comes from the presented grant.
 */
const renew_body_validator = z.object({ requestId: z.string().min(1).max(128).optional() }).strict();

export type plugins_service_http_renew_Body = z.infer<typeof renew_body_validator>;

/**
 * Give the presented grant a new raw token and another day.
 *
 * This can never create a grant. A service that let its grant die has to wait for a member to open
 * one of the plugin's frames again, because only a live `plu_` token can start a new one. That is
 * what stops a leaked exchange secret from being enough to reach a workspace's data on its own.
 */
export async function plugins_service_http_renew(ctx: ActionCtx, request: Request) {
	const auth = await authorize_service_request({
		ctx,
		request,
		tokenRegex: public_api_PLUGIN_SERVICE_TOKEN_REGEX,
		bodyValidator: renew_body_validator,
	});
	if (auth._nay) {
		if (auth._nay.message === "Unauthorized") {
			return { status: 401, body: { message: auth._nay.message, errorCode: "unauthenticated" } } as const;
		}
		return { status: 400, body: { message: auth._nay.message, errorCode: "invalid_input" } } as const;
	}

	const principal = auth._yay.principal;
	if (principal.kind !== "plugin_service") {
		return { status: 401, body: { message: "Unauthorized", errorCode: "unauthenticated" } } as const;
	}

	const now = Date.now();
	if (principal.expiresAt <= now) {
		return { status: 401, body: { message: "Unauthorized", errorCode: "unauthenticated" } } as const;
	}

	// The raw token goes to the mutation, never the grant id: looking the doc up by the hash of what
	// the caller presented is what proves it still holds the token it is renewing.
	const rotated: public_api_rotate_plugin_service_grant_Result = await ctx.runMutation(
		internal.public_api.rotate_plugin_service_grant,
		{
			presented: auth._yay.presentedToken,
			lifecycle: { requestId: auth._yay.body.requestId, serviceSecretHash: auth._yay.serviceSecretHash },
			now,
		},
	);
	if (rotated._nay) {
		return grant_failure(rotated._nay.message);
	}

	return {
		status: 200,
		body: {
			token: rotated._yay.token,
			expiresAt: rotated._yay.expiresAt,
			scopes: rotated._yay.scopes,
		},
	} as const;
}

// #endregion renew

// #region seal processing

/**
 * The one field the seal takes from the caller: where the meeting's files will land. Everything
 * else — tenant, installation, actor, scopes — comes from the presented interactive grant.
 */
const seal_processing_body_validator = z
	.object({
		destinationPathPrefix: z.string().min(1),
		requestId: z.string().min(1).max(128).optional(),
	})
	.strict();

export type plugins_service_http_seal_processing_Body = z.infer<typeof seal_processing_body_validator>;

/**
 * Trade a live interactive grant for a processing grant sealed to one destination.
 *
 * A meeting just closed and the service now has files to upload. The member who opened the frame may
 * leave before the uploads finish, so the sealed grant gets the six-day recovery window instead of
 * the interactive day, and renewal never extends it. In exchange it is bound to one exact path
 * prefix, and the upload routes refuse everything outside it.
 *
 * Only an interactive grant may seal. If a processing grant could seal again, each window could mint
 * the next one and the six-day deadline would mean nothing.
 */
export async function plugins_service_http_seal_processing(ctx: ActionCtx, request: Request) {
	const auth = await authorize_service_request({
		ctx,
		request,
		tokenRegex: public_api_PLUGIN_SERVICE_TOKEN_REGEX,
		bodyValidator: seal_processing_body_validator,
	});
	if (auth._nay) {
		if (auth._nay.message === "Unauthorized") {
			return { status: 401, body: { message: auth._nay.message, errorCode: "unauthenticated" } } as const;
		}
		return { status: 400, body: { message: auth._nay.message, errorCode: "invalid_input" } } as const;
	}

	const principal = auth._yay.principal;
	if (principal.kind !== "plugin_service") {
		return { status: 401, body: { message: "Unauthorized", errorCode: "unauthenticated" } } as const;
	}

	const now = Date.now();
	if (principal.expiresAt <= now) {
		return { status: 401, body: { message: "Unauthorized", errorCode: "unauthenticated" } } as const;
	}

	if (principal.phase !== "interactive") {
		return { status: 403, body: { message: "Permission denied", errorCode: "permission_denied" } } as const;
	}

	// The prefix must already be the canonical absolute form, because the upload routes and
	// `verify-live` compare it exactly. Accepting `/meetings/` here and storing `/meetings` would
	// leave the service holding a value its own grant refuses. `/` is refused because a grant sealed
	// to the whole workspace is not sealed to anything.
	const destinationPathPrefix = auth._yay.body.destinationPathPrefix;
	if (
		!destinationPathPrefix.startsWith("/") ||
		destinationPathPrefix === "/" ||
		server_path_normalize(destinationPathPrefix) !== destinationPathPrefix
	) {
		return {
			status: 400,
			body: { message: "destinationPathPrefix must be a normalized absolute path", errorCode: "invalid_input" },
		} as const;
	}
	// Every segment must already be a canonical folder name, the same rule the upload routes apply
	// to target paths. A prefix like `/Meetings` would seal a destination no upload can ever land
	// under, and the service would only learn that at its first upload instead of here.
	for (const segment of path_extract_segments_from(destinationPathPrefix)) {
		const normalizedSegment = files_normalize_name("folder", segment);
		if (normalizedSegment._nay || normalizedSegment._yay !== segment) {
			return {
				status: 400,
				body: { message: "destinationPathPrefix contains an invalid folder name", errorCode: "invalid_input" },
			} as const;
		}
	}

	// The same pre-check the exchange does, for the same reason: the mint narrows a missing scope
	// capability away instead of refusing, so ask first. The mint also refuses on its own through
	// `requireAllRequestedScopes` in case a capability disappears between this query and the mutation.
	const missing = missing_service_capabilities(auth._yay);
	if (missing.length > 0) {
		console.warn("Plugin service grant seal refused for missing capabilities", {
			installationId: principal.installationId,
			missing,
		});
		return { status: 403, body: { message: "Permission denied", errorCode: "permission_denied" } } as const;
	}

	const minted: public_api_create_plugin_service_grant_Result = await ctx.runMutation(
		internal.public_api.create_plugin_service_grant,
		{
			organizationId: principal.organizationId,
			workspaceId: principal.workspaceId,
			installationId: principal.installationId,
			actorUserId: principal.actorUserId,
			// Exactly the registered scopes. A processing grant with fewer scopes than promised
			// would fail after the member left, so the mint refuses instead of narrowing.
			requestedScopes: auth._yay.registeredScopes,
			requireAllRequestedScopes: true,
			destinationPathPrefix,
			phase: "processing",
			lifecycle: {
				presented: auth._yay.presentedToken,
				requestId: auth._yay.body.requestId,
				serviceSecretHash: auth._yay.serviceSecretHash,
			},
			now,
		},
	);
	if (minted._nay) {
		return grant_failure(minted._nay.message);
	}

	return {
		status: 200,
		body: {
			token: minted._yay.token,
			expiresAt: minted._yay.expiresAt,
			scopes: minted._yay.scopes,
			principalKey: minted._yay.principalKey,
			destinationPathPrefix,
			actorUserId: String(principal.actorUserId),
			organizationId: String(principal.organizationId),
			workspaceId: String(principal.workspaceId),
			installationId: String(principal.installationId),
		},
	} as const;
}

// #endregion seal processing

// #region recover

const recover_body_validator = z
	.object({
		operation: z.enum(["exchange", "renew", "seal"]),
		requestId: z.string().min(1).max(128),
		destinationPathPrefix: z.string().optional(),
	})
	.strict();

export type plugins_service_http_recover_Body = z.infer<typeof recover_body_validator>;

/**
 * The old bearer can recover only its exact saved response. It cannot authorize another operation.
 */
export async function plugins_service_http_recover(ctx: ActionCtx, request: Request) {
	const limited = await rate_limiter_limit_by_key(ctx, {
		name: "public_api_auth",
		key: `${rate_limiter_http_client_key(request)}:service-grant-recovery`,
	});
	if (limited) {
		return {
			status: 429,
			body: { message: limited.message, errorCode: "rate_limited", retryAfterMs: limited.retryAfterMs },
		} as const;
	}

	const presented = get_bearer_token(request);
	const secret = get_service_secret(request);
	if (
		!presented ||
		!secret ||
		(!public_api_PLUGIN_SERVICE_TOKEN_REGEX.test(presented) && !public_api_PLUGIN_UI_TOKEN_REGEX.test(presented))
	) {
		return { status: 401, body: { message: "Unauthorized", errorCode: "unauthenticated" } } as const;
	}

	const body = await server_request_json_parse_and_validate(request, recover_body_validator);
	if (body._nay) return { status: 400, body: { message: body._nay.message, errorCode: "invalid_input" } } as const;

	if ((body._yay.operation === "seal") !== (body._yay.destinationPathPrefix !== undefined)) {
		return {
			status: 400,
			body: { message: "Only seal recovery needs a destination", errorCode: "invalid_input" },
		} as const;
	}

	const result = await ctx.runMutation(internal.plugins_service_grant_requests.recover, {
		presented,
		operation: body._yay.operation,
		requestId: body._yay.requestId,
		fingerprint:
			body._yay.operation === "seal"
				? JSON.stringify({ destinationPathPrefix: body._yay.destinationPathPrefix })
				: "{}",
		serviceSecretHash: await crypto_sha256_hex(secret),
	});
	if (result._nay) return grant_failure(result._nay.message);
	if (!result._yay)
		return { status: 404, body: { message: "No saved grant response", errorCode: "not_found" } } as const;

	return { status: 200, body: result._yay, headers: { "Cache-Control": "no-store" } } as const;
}

// #endregion recover

// #region verify live

export const can_write_destination = internalQuery({
	args: { grantId: v.id("plugin_service_grants"), tokenHash: v.string() },
	returns: v.boolean(),
	handler: async (ctx, args) => {
		const grant = await ctx.db.get("plugin_service_grants", args.grantId);
		if (
			!grant?.filePairId ||
			grant.revokedAt != null ||
			grant.expiresAt <= Date.now() ||
			grant.tokenHash !== args.tokenHash ||
			!grant.scopes.includes("files:write") ||
			!grant.destinationPathPrefix
		)
			return false;
		const installation = await ctx.db.get("plugins_workspace_installations", grant.installationId);
		if (
			!installation ||
			installation.status !== "enabled" ||
			installation.pluginVersionId !== grant.pluginVersionId ||
			!installation.acceptedCapabilities.includes("plugin.service.connect") ||
			!installation.acceptedCapabilities.includes("workspace.files.write") ||
			!(await plugins_db_get_live_service_account(ctx, { installation, serviceAccountId: grant.serviceAccountId }))
		)
			return false;
		return await plugins_service_db_can_write_destination(ctx, {
			installation,
			actorUserId: grant.actorUserId,
			filePairId: grant.filePairId,
			destinationPathPrefix: grant.destinationPathPrefix,
		});
	},
});

/**
 * What the service believes about its own grant. Each field is compared with what the grant really
 * says, and any difference refuses the call.
 *
 * These are claims to check, not authority to hand out: a wrong value can only turn a yes into a no.
 * That is the point. The service asks before it mints a guest token or starts a recording, so a grant
 * that quietly changed under it stops the meeting instead of producing work nobody may keep.
 *
 * Every field is required. If one were optional, a service that forgot to send it would silently lose
 * that check and still get a 200, which is the opposite of failing closed.
 */
const verify_live_body_validator = z
	.object({
		installationId: z.string().min(1),
		phase: z.union([z.literal("interactive"), z.literal("processing")]),
		destinationPathPrefix: z.string().nullable(),
		/**
		 * The scopes the service is about to rely on. The checks below only ask whether every claimed
		 * scope is still in the grant's live set and still allowed to the member behind it, so this claim
		 * can refuse a call but never widen one. It catches a service asserting a scope it never held, a
		 * service still acting on a stale exchange response, and a member who lost the permission the
		 * scope needs, before it starts the work that scope was for.
		 */
		scopes: z.array(z.union([z.literal("plugin_data:read"), z.literal("plugin_data:write"), z.literal("files:write")])),
	})
	.strict();

export type plugins_service_http_verify_live_Body = z.infer<typeof verify_live_body_validator>;

/**
 * Keep plugin-data gates in step with REQUIRED_APP_PERMISSION_BY_SCOPE in public_api_http_auth.ts.
 * A member can lose a role while a service runs, so verify-live repeats those human checks.
 * Plugin runs check their store access in plugins_data.ts instead of using this service route.
 * Personal Files access is checked on the sealed destination, also when it is in a private space.
 */
const REQUIRED_CONTENT_PERMISSION_BY_SCOPE = {
	"plugin_data:read": "read",
	"plugin_data:write": "write",
} as const satisfies Record<
	Exclude<plugins_service_http_verify_live_Body["scopes"][number], "files:write">,
	"read" | "write"
>;

export async function plugins_service_http_verify_live(ctx: ActionCtx, request: Request) {
	const auth = await authorize_service_request({
		ctx,
		request,
		tokenRegex: public_api_PLUGIN_SERVICE_TOKEN_REGEX,
		bodyValidator: verify_live_body_validator,
	});
	if (auth._nay) {
		if (auth._nay.message === "Unauthorized") {
			return { status: 401, body: { message: auth._nay.message, errorCode: "unauthenticated" } } as const;
		}
		return { status: 400, body: { message: auth._nay.message, errorCode: "invalid_input" } } as const;
	}

	const principal = auth._yay.principal;
	if (principal.kind !== "plugin_service") {
		return { status: 401, body: { message: "Unauthorized", errorCode: "unauthenticated" } } as const;
	}

	const now = Date.now();
	if (principal.expiresAt <= now) {
		return { status: 401, body: { message: "Unauthorized", errorCode: "unauthenticated" } } as const;
	}

	const expected = auth._yay.body;
	// Every claim that no longer matches answers 409 `conflict`. The service stops in each case, and the
	// message says which claim changed.
	if (expected.installationId !== String(principal.installationId)) {
		return { status: 409, body: { message: "This grant is for another installation", errorCode: "conflict" } } as const;
	}
	if (expected.phase !== principal.phase) {
		return { status: 409, body: { message: "This grant is in another phase", errorCode: "conflict" } } as const;
	}
	// Compared exactly. The mint stored a normalized path, so a service that sends `/Meetings/` for a
	// grant that says `/Meetings` is refused. `seal-processing` above validates a real prefix and
	// stores it, so a processing grant always carries one. The service must send back the value it
	// was given, never one it rebuilt from a meeting title.
	if (expected.destinationPathPrefix !== principal.pathPrefix) {
		return {
			status: 409,
			body: { message: "This grant writes to another destination", errorCode: "conflict" },
		} as const;
	}
	const liveScopes: readonly string[] = principal.scopes;
	if (expected.scopes.some((scope) => !liveScopes.includes(scope))) {
		return {
			status: 409,
			body: { message: "This grant no longer has the scopes it needs", errorCode: "conflict" },
		} as const;
	}
	const filesAllowed =
		!expected.scopes.includes("files:write") ||
		(await ctx.runQuery(internal.plugins_service.can_write_destination, {
			grantId: principal.grantId,
			tokenHash: await crypto_sha256_hex(auth._yay.presentedToken),
		}));
	if (
		!filesAllowed ||
		expected.scopes.some(
			(scope) => scope !== "files:write" && !principal.contentPermissions[REQUIRED_CONTENT_PERMISSION_BY_SCOPE[scope]],
		)
	) {
		return {
			status: 409,
			body: { message: "This grant's member can no longer use the scopes it needs", errorCode: "conflict" },
		} as const;
	}

	return {
		status: 200,
		body: {
			installationId: String(principal.installationId),
			phase: principal.phase,
			// Already narrowed to what the installation still accepts. A call is checked again anyway,
			// so this says what the grant may attempt, not what it is guaranteed to be allowed.
			scopes: principal.scopes,
			destinationPathPrefix: principal.pathPrefix,
			expiresAt: principal.expiresAt,
			// What the member behind the grant may still do with workspace content. Reported so the
			// service can stop before a meeting instead of failing on the write at the end of one.
			contentPermissions: principal.contentPermissions,
		},
	} as const;
}

// #endregion verify live

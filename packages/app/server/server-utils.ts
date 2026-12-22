import type { GenericActionCtx, GenericMutationCtx, GenericQueryCtx } from "convex/server";
import { Result, Result_try_promise } from "common/errors-as-values-utils.ts";
import type z from "zod";
import type { Id } from "../convex/_generated/dataModel";
import { users_create_anonymouse_user_display_name, users_create_fallback_display_name } from "../shared/users.ts";
import { should_never_happen } from "../shared/shared-utils.ts";
import { path_extract_segments_from } from "../shared/paths.ts";

export * from "../shared/shared-utils.ts";
export * from "../shared/paths.ts";

if (!process.env.ALLOWED_ORIGINS) {
	throw new Error("`ALLOWED_ORIGINS` env var is not set");
}
const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS;

if (!process.env.VITE_CONVEX_HTTP_URL) {
	throw new Error("`VITE_CONVEX_HTTP_URL` env var is not set");
}
const ANONYMOUS_USERS_JWT_ISSUER = process.env.VITE_CONVEX_HTTP_URL;

/**
 * Issuer of plugin-session JWTs (the third provider in auth.config.ts). The path suffix is what
 * separates plugin identities from anonymous ones: both are signed with the same key, and `aud`
 * is never exposed to app code, so the issuer string is the only discriminator.
 */
export const PLUGINS_UI_SESSIONS_JWT_ISSUER = `${process.env.VITE_CONVEX_HTTP_URL}/plugins-ui`;

type ConvexCtx = GenericMutationCtx<any> | GenericQueryCtx<any> | GenericActionCtx<any>;

export const allowed_origins = ((/* iife */) => {
	function value() {
		const allowedOrigins: string[] = [];

		for (const part of ALLOWED_ORIGINS.split(",")) {
			try {
				allowedOrigins.push(new URL(part).origin);
			} catch {}
		}

		return allowedOrigins;
	}

	let cache: ReturnType<typeof value> | undefined;

	return function allowed_origins() {
		return (cache ??= value());
	};
})();

/**
 * Resolve the current auth state from `ctx.auth.getUserIdentity()`.
 *
 * - Return `null` when Convex reports no identity or when `getUserIdentity()` throws in an HTTP action.
 * - Return `null` for plugin-session JWTs: a plugin frame is never a user to member functions. This covers
 *   both frame kinds. A plugin page and a file view mint from the same `plugins_ui_sessions` table and carry
 *   the same issuer, so this classifier cannot tell them apart. Only the plugin-facing doors resolve that
 *   identity, through `server_convex_get_plugin_session`.
 * - Return `kind: "anonymous"` for authenticated anonymous JWTs. `id` and `subject` are both the Convex
 *   `users` id in that branch.
 * - Return `kind: "signed_in"` for authenticated Clerk users only when the JWT includes a valid `external_id`
 *   and email. `subject` is the Clerk user id and `id` is the Convex `users` id from `external_id`.
 *
 * Does not load the `users` table or assert the row exists: a verified token is treated as enough to trust
 * `subject` / `external_id`. If a signed-in token is missing `external_id`, treat it as unauthenticated. If a
 * signed-in token is missing email, throw because that auth state should never happen. If a flow must reject
 * soft-deleted accounts or missing profiles, query `users` in that handler and enforce `deletedAt` / presence there.
 */
export async function server_convex_get_user_fallback_to_anonymous(ctx: ConvexCtx) {
	const userIdentityResult = await Result_try_promise(ctx.auth.getUserIdentity());
	if (userIdentityResult._nay || !userIdentityResult._yay) {
		return null;
	}

	const identity = userIdentityResult._yay;

	const isAnonymous = identity.issuer === ANONYMOUS_USERS_JWT_ISSUER;

	if (isAnonymous) {
		const userId = identity.subject as Id<"users">;

		return {
			kind: "anonymous",
			isAnonymous: true,
			id: userId,
			subject: userId,
			name: users_create_anonymouse_user_display_name(userId),
			email: null,
		} as const;
	}

	// A plugin-session JWT identifies a person with fewer permissions. Member functions must
	// refuse it, so this helper answers null and only the plugin-facing doors resolve it.
	if (identity.issuer === PLUGINS_UI_SESSIONS_JWT_ISSUER) {
		return null;
	}

	// Convex only verifies tokens that match a provider in auth.config.ts, and both custom
	// issuers are handled above, so any issuer that reaches this point is the Clerk provider.
	//
	// If a fourth provider is ever added, extend this classifier first: a new provider whose
	// tokens carry `external_id` would otherwise be accepted here as a signed-in member.
	const userId = (identity["external_id"] as Id<"users"> | undefined) ?? null;
	if (!userId) {
		return null;
	}
	if (identity.email == null) {
		throw should_never_happen("Email required for signed-in users", {
			userId,
			subject: identity.subject,
		});
	}

	return {
		kind: "signed_in",
		isAnonymous: false,
		id: userId,
		subject: identity.subject,
		name: identity.name || identity.nickname || users_create_fallback_display_name(userId ?? identity.subject),
		email: identity.email,
	} as const;
}

/**
 * Resolve a plugin-session identity from `ctx.auth`.
 *
 * Returns the `plugins_ui_sessions` id carried in the JWT `sub`, or null when the caller is not
 * authenticated with a plugin-session JWT. The id is only a lookup key: the plugin-facing doors
 * load the session doc on every run and refuse when it is gone, so a revoked or expired session
 * dies even while its JWT is still signed-valid.
 */
export async function server_convex_get_plugin_session(ctx: ConvexCtx) {
	const userIdentityResult = await Result_try_promise(ctx.auth.getUserIdentity());
	if (userIdentityResult._nay || !userIdentityResult._yay) {
		return null;
	}

	const identity = userIdentityResult._yay;
	if (identity.issuer !== PLUGINS_UI_SESSIONS_JWT_ISSUER) {
		return null;
	}

	return { sessionId: identity.subject as Id<"plugins_ui_sessions"> } as const;
}

export function server_path_normalize(path: string): string {
	return `/${path_extract_segments_from(path.trim()).join("/")}`;
}

export function server_path_parent_of(path: string): string {
	const segments = path_extract_segments_from(path);
	if (segments.length === 0) return "/";
	return `/${segments.slice(0, -1).join("/")}`;
}

export function path_join(parentPath: string, pathSegment: string): string {
	return parentPath === "/" ? `/${pathSegment}` : `${parentPath}/${pathSegment}`;
}

/**
 * Exclusive upper bound for a tree prefix ending in `/`, including the root `/`.
 * Replacing `/` with `0` includes all Unicode descendants and excludes sibling prefixes.
 */
export function path_tree_prefix_upper_bound(treePathPrefix: string) {
	return `${treePathPrefix.slice(0, -1)}0`;
}

/**
 * Fold each character separately so a prefix stays a prefix, even for Greek sigma and digit runs.
 */
export function files_sort_invitation_key(text: string) {
	return Array.from(text, (char) => char.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()).join("");
}

/**
 * Exclusive upper bound for a valid Unicode prefix in UTF-8 order.
 * Skip the surrogate range and carry past trailing U+10FFFF characters.
 * Empty prefixes and prefixes made only of U+10FFFF have no upper bound.
 * Use join instead of spreading code points into a call, which fails on long strings.
 */
export function string_prefix_upper_bound(prefix: string) {
	const chars = [...prefix];
	while (chars.length > 0) {
		const last = chars.pop()!.codePointAt(0)!;
		if (last < 0x10ffff) {
			const next = last + 1 === 0xd800 ? 0xe000 : last + 1;
			return chars.join("") + String.fromCodePoint(next);
		}
	}
	return null;
}

export function json_parse_and_validate<T>(json: string, schema: z.ZodSchema<T>) {
	try {
		const value = JSON.parse(json);
		return Result({ _yay: schema.parse(value) });
	} catch (error) {
		return Result({
			_nay: {
				message: "Failed to parse JSON string",
				cause: error as Error,
			},
		});
	}
}

/**
 * Build the public 400 message for a request body that failed its schema.
 *
 * Name an unknown field, so a caller with a typo (`expectedRevison`) learns what to fix. Without
 * this, a strict schema refuses the field with only the generic message. Other failures keep the
 * stable generic message.
 */
export function server_request_body_issue_message(error: z.ZodError) {
	const issue = error.issues.find((item) => item.code === "unrecognized_keys");
	if (issue?.code !== "unrecognized_keys" || !issue.keys[0]) {
		return "Request body validation failed";
	}

	// Cut a very long key so the message stays small.
	const field = JSON.stringify(issue.keys[0].slice(0, 100));
	return issue.path.length === 0
		? `Unknown request field ${field}. Remove it.`
		: `Unknown request field ${field} in "${issue.path.map(String).join(".")}". Remove it.`;
}

export async function server_request_json_parse_and_validate<T>(request: Request, schema: z.ZodSchema<T>) {
	try {
		const json = await request.json();
		const parseResult = schema.safeParse(json);
		if (parseResult.error) {
			return Result({
				_nay: {
					message: server_request_body_issue_message(parseResult.error),
					cause: parseResult.error,
				},
			});
		}

		return Result({ _yay: parseResult.data });
	} catch (error) {
		return Result({
			_nay: {
				message: "Failed to parse request body as JSON",
				cause: error as Error,
			},
		});
	}
}

export function encode_path_segment(segment: string) {
	return segment.replaceAll("/", "\\/");
}

export function decode_path_segment(segment: string) {
	return segment.replaceAll("\\/", "/");
}

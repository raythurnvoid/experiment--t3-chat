import { importPKCS8 } from "jose";
import { convex_error } from "../server/convex-utils.ts";

if (!process.env.ANONYMOUS_USERS_JWT_PRIVATE_KEY_PEM) {
	throw convex_error({ message: "ANONYMOUS_USERS_JWT_PRIVATE_KEY_PEM is not set in Convex env" });
}

/** Private key for signing anonymous users JWT */
const ANONYMOUS_USERS_JWT_PRIVATE_KEY_PEM = process.env.ANONYMOUS_USERS_JWT_PRIVATE_KEY_PEM;

/**
 * List of kids for the anonymous users JWT.
 *
 * The first kid is the default kid (most recent).
 **/
export const ANONYMOUS_USERS_JWT_KID_LIST = ["anonymous-user-jwt-2025-12"];

/**
 * Default (most recent) kid. Also used by the plugin-session JWT signer in plugins_ui.ts: both
 * custom providers sign with the same key pair and publish the same JWKS; only the issuer differs.
 */
export const users_ANONYMOUS_JWT_DEFAULT_KID = ANONYMOUS_USERS_JWT_KID_LIST[0];

/**
 * Also used by the plugin-session JWT signer in plugins_ui.ts (see the kid comment above).
 */
export const users_get_anonymous_jwt_private_key = ((/* iife */) => {
	function value() {
		return importPKCS8(ANONYMOUS_USERS_JWT_PRIVATE_KEY_PEM, "ES256");
	}

	let cache: ReturnType<typeof value> | undefined;

	return function anon_jwt_private_key() {
		return (cache ??= value());
	};
})();

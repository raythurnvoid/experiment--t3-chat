import { ConvexError } from "convex/values";
import { type ActionCtx } from "./_generated/server.js";
import { internal } from "./_generated/api.js";
import { allowed_origins } from "../server/server-utils.ts";
import { r2, r2_fetch_object_from_bucket } from "./r2_client.ts";

if (!process.env.R2_ENDPOINT) {
	throw new Error("R2_ENDPOINT is not set in Convex env");
}

// Signed download URLs point at the R2 S3 endpoint, and the S3 client may put the bucket in the
// URL path or in the hostname — so allow exactly those two origins. Allowing all of https:
// instead would let a page leak data to any server through img/media loads.
const R2_ENDPOINT_URL = new URL(process.env.R2_ENDPOINT);

const R2_MEDIA_ORIGINS = `${R2_ENDPOINT_URL.origin} ${R2_ENDPOINT_URL.protocol}//${r2.config.bucket}.${R2_ENDPOINT_URL.host}`;

if (!process.env.CONVEX_CLOUD_URL) {
	throw new Error("CONVEX_CLOUD_URL is not set in Convex env");
}
// The SDK runs its own ConvexClient inside the iframe, and that client talks to the deployment's
// cloud origin over a WebSocket. `https:` in connect-src never authorizes `wss:`, so the CSP must
// list both schemes. The other way round works under CSP3: a `wss:` source also allows `https:` to the
// same host. So a plugin's `wss://` entry in `uiOutboundOrigins` also opens `https://` on that host.
const CONVEX_CLOUD_ORIGIN = new URL(process.env.CONVEX_CLOUD_URL).origin;

const CONVEX_CLOUD_WS_ORIGIN = CONVEX_CLOUD_ORIGIN.replace(/^https:/, "wss:");

/**
 * The frame keeps this asset origin so its public API calls stay same-origin and skip CORS
 * preflights. The host app has a different origin and remains outside the sandbox. The Convex
 * cloud origins let the frame's own ConvexClient connect (https for the client's HTTP calls,
 * wss for the sync WebSocket).
 *
 * `uiOutboundOrigins` are the extra destinations the plugin version declared and the workspace
 * accepted at install. They widen `connect-src` only. A validated wildcard like `https://*.example.com`
 * is already a valid CSP host source, so every entry goes in unchanged. An asset request carries a
 * plugin version and a path and nothing else, so the response cannot know which installation is
 * looking at it — which is why the list lives on the immutable version and not on the installation.
 */
function plugin_page_csp(uiOutboundOrigins: readonly string[]) {
	return [
		"default-src 'none'",
		"script-src 'self'",
		"style-src 'self' 'unsafe-inline'",
		`img-src ${R2_MEDIA_ORIGINS} data: blob:`,
		`media-src ${R2_MEDIA_ORIGINS} blob:`,
		`connect-src ${["'self'", CONVEX_CLOUD_ORIGIN, CONVEX_CLOUD_WS_ORIGIN, ...uiOutboundOrigins].join(" ")}`,
		"font-src 'self'",
		"base-uri 'none'",
		"form-action 'none'",
		`frame-ancestors ${allowed_origins().join(" ")}`,
	].join("; ");
}

/**
 * Serves published plugin dist files to the iframe. Registered on the plain router because asset
 * GETs are navigations/subresources that need no CORS, and the CORS wrapper must not touch their
 * headers.
 */
export async function plugins_ui_http_handle_request(args: {
	ctx: ActionCtx;
	request: Request;
	pathPrefix: "/plugins-ui/";
}) {
	const { ctx, request, pathPrefix } = args;

	const pathname = new URL(request.url).pathname;
	const rest = pathname.slice(pathPrefix.length);
	const slashIndex = rest.indexOf("/");
	if (slashIndex <= 0) {
		return Response.json({ message: "Not found" }, { status: 404 });
	}
	const pluginVersionId = rest.slice(0, slashIndex);
	let filePath: string;
	try {
		filePath = decodeURIComponent(rest.slice(slashIndex + 1));
	} catch {
		// Malformed percent-encoding is a caller error, not an internal one.
		return Response.json({ message: "Not found" }, { status: 404 });
	}
	// Paths were validated at publish; re-check cheaply before matching anyway.
	if (
		!filePath.startsWith("dist/") ||
		filePath.split("/").some((segment) => !segment || segment === "." || segment === "..")
	) {
		return Response.json({ message: "Not found" }, { status: 404 });
	}

	const asset = await ctx.runQuery(internal.plugins_ui.get_ui_asset, { pluginVersionId, path: filePath });
	if (!asset) {
		return Response.json({ message: "Not found" }, { status: 404 });
	}

	// Only the object fetch gets a try/catch: the path checks and get_ui_asset misses above
	// already return clean 404s, and anything else that throws here is a bug that should
	// surface.
	let object: Response;
	try {
		object = await r2_fetch_object_from_bucket({ key: asset.r2Key });
	} catch (error) {
		// ConvexError's constructor stringifies the whole data payload into .message, and
		// r2_fetch_object_from_bucket puts the R2 key in data.cause — log only the short
		// data.message, never the full error or its cause. Plain errors (network-level fetch
		// failures) can embed the signed R2 URL in .message, so log only their name.
		const sanitizedMessage =
			error instanceof ConvexError
				? typeof error.data === "object" &&
					error.data !== null &&
					"message" in error.data &&
					typeof error.data.message === "string"
					? error.data.message
					: "ConvexError"
				: error instanceof Error
					? error.name
					: String(error);
		console.error("Failed to fetch plugin ui asset object", {
			pluginVersionId,
			path: filePath,
			errorName: error instanceof Error ? error.name : "Error",
			errorMessage: sanitizedMessage,
		});
		// no-store stops Cloudflare from caching this outage response under the immutable
		// version URL. The 200 path below is cached forever, so a cached 502 would never go
		// away.
		return Response.json(
			{ message: "Temporarily unavailable" },
			{ status: 502, headers: { "Cache-Control": "no-store", "Retry-After": "3" } },
		);
	}
	const headers = new Headers({
		"Content-Type": asset.contentType,
		"X-Content-Type-Options": "nosniff",
		// The URL embeds the immutable version id, so content never changes under it.
		"Cache-Control": "public, max-age=31536000, immutable",
		"Cross-Origin-Resource-Policy": "cross-origin",
	});
	// CSP only matters when a resource is rendered as a document, so setting it on every
	// response costs nothing for subresources and makes sure no document slips through
	// without a policy. Without it, a "text/html;charset=..." content type or a scriptable
	// type like SVG would render with no policy when opened directly.
	headers.set("Content-Security-Policy", plugin_page_csp(asset.uiOutboundOrigins));
	return new Response(object.body, { status: 200, headers });
}

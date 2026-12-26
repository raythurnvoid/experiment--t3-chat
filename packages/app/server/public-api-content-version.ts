import type { Id } from "../convex/_generated/dataModel.js";
import { crypto_sha256_hex } from "./crypto-utils.ts";

/**
 * The public version of a file's saved bytes. Every save stores a new asset, so the version changes
 * with the bytes and never with the name or the place of the file. It can also change while the
 * bytes stay the same, for example when collaboration is turned on. It is a hash, so no client can
 * depend on our asset ids.
 *
 * Do not call it for a file that is still uploading: a finished upload keeps its asset, so the
 * version would be the same before and after. Do not call it for a locked item either: a locked
 * item shows only its name, type, size and dates.
 */
export async function public_api_get_content_version(args: {
	nodeId: Id<"files_nodes">;
	assetId: Id<"files_r2_assets">;
}) {
	return await crypto_sha256_hex(JSON.stringify([args.nodeId, args.assetId]));
}

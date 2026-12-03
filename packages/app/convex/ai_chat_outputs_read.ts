// The chat UI reads stored outputs here. This is the only output function that needs the S3 client.
// Keep it apart, so ai_chat_outputs.ts, and the run code in ai_chat_runs.ts that imports it, load
// without S3. After a backend restart, the first query in a module must load all its imports, and
// that load counts against the 1 s query limit.

import { v } from "convex/values";
import { Result } from "common/errors-as-values-utils.ts";
import { internal } from "./_generated/api.js";
import { action } from "./_generated/server.js";
import type { ai_chat_outputs_get_human_readable_object_Result } from "./ai_chat_outputs.ts";
import { r2_fetch_object_range_from_bucket } from "./r2_client.ts";
import { v_result } from "../server/convex-utils.ts";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";
import { ai_chat_tool_output_char_boundary } from "../server/ai-chat-tool-output.ts";

// Make Convex reuse the loaded module between calls, so warm calls skip the module load cost.
// Does NOT work for http actions (see http.ts). No mutable module-level state allowed here.
export const experimental_reuseContext = true;

const PAGE_MAX_BYTES = 64 * 1024;

const decoder = new TextDecoder();

/**
 * Read one page of a stored output for the chat UI. The bytes are read on the server, and the
 * checks run again after the R2 read, so no URL reaches the browser and access lost during the
 * read returns nothing. A page ends on a whole UTF-8 character.
 */
export const read_page = action({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		threadId: v.string(),
		outputId: v.string(),
		offset: v.number(),
		limit: v.number(),
	},
	returns: v_result({
		_yay: v.object({ text: v.string(), offset: v.number(), nextOffset: v.number(), totalBytes: v.number() }),
	}),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		if (!userAuth) {
			return Result({ _nay: { message: "Unauthenticated" } });
		}

		const notFound = Result({ _nay: { message: "Not found" } });
		const limit = Math.min(Math.max(Math.floor(args.limit), 1), PAGE_MAX_BYTES);
		const target = {
			userId: userAuth.id,
			membershipId: args.membershipId,
			threadId: args.threadId,
			outputId: args.outputId,
		};
		const readable = (await ctx.runQuery(
			internal.ai_chat_outputs.get_human_readable_object,
			target,
		)) as ai_chat_outputs_get_human_readable_object_Result;
		if (!readable || !Number.isSafeInteger(args.offset) || args.offset < 0 || args.offset > readable.byteCount) {
			return notFound;
		}
		if (args.offset === readable.byteCount) {
			return Result({
				_yay: { text: "", offset: args.offset, nextOffset: args.offset, totalBytes: readable.byteCount },
			});
		}

		// Read 3 more bytes than the page, so a character split at the page end can be finished.
		const endInclusive = Math.min(args.offset + limit + 3, readable.byteCount) - 1;
		const response = await r2_fetch_object_range_from_bucket({
			key: readable.r2Key,
			start: args.offset,
			endInclusive,
		});
		const window = new Uint8Array(await response.arrayBuffer());
		const bytes = response.status === 206 ? window : window.subarray(args.offset, endInclusive + 1);

		// Start on a whole character, then end on one.
		let start = 0;
		while (start < bytes.byteLength && (bytes[start]! & 0xc0) === 0x80) start += 1;
		const end =
			args.offset + start + limit >= readable.byteCount
				? bytes.byteLength
				: ai_chat_tool_output_char_boundary(bytes, start + limit);

		const stillReadable = (await ctx.runQuery(
			internal.ai_chat_outputs.get_human_readable_object,
			target,
		)) as ai_chat_outputs_get_human_readable_object_Result;
		if (!stillReadable) return notFound;

		return Result({
			_yay: {
				text: decoder.decode(bytes.subarray(start, end)),
				offset: args.offset + start,
				nextOffset: args.offset + end,
				totalBytes: readable.byteCount,
			},
		});
	},
});

// Temporary operator tool for a backend that was filled from another deployment. No app code calls it.
//
// The import keeps the bucket name of the other deployment in `files_r2_assets.r2Bucket`. Correct it right after
// the deploy, or a late upload event for such a row is dropped (`get_asset_by_r2_event_key` in `r2.ts`).
//
// Delete this file and its test after the switch, then regenerate `_generated/api.d.ts`.

import type { RegisteredMutation, RegisteredQuery } from "convex/server";
import { v } from "convex/values";
import { doc } from "convex-helpers/validators";

import { internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { internalAction, internalQuery } from "./_generated/server.js";
import { internalMutation } from "./functions.ts";
import { r2_BUCKET_FILES } from "./r2_assets.ts";
import { r2 } from "./r2_client.ts";
import app_convex_schema from "./schema.ts";
import { convex_error } from "../server/convex-utils.ts";

const PAGE_SIZE = 200;

const asset_fields = doc(app_convex_schema, "files_r2_assets").fields;

export const list_page = internalQuery({
	args: { cursor: v.union(v.string(), v.null()) },
	returns: v.object({
		checkedCount: v.number(),
		assets: v.array(
			v.object({ assetId: v.id("files_r2_assets"), r2Bucket: asset_fields.r2Bucket, r2Key: asset_fields.r2Key }),
		),
		cursor: v.union(v.string(), v.null()),
	}),
	handler: async (ctx, args) => {
		// No index holds the name, so this walks the whole table in pages. Only an operator waits for it.
		const page = await ctx.db.query("files_r2_assets").paginate({ cursor: args.cursor, numItems: PAGE_SIZE });
		return {
			checkedCount: page.page.length,
			assets: page.page
				.filter((asset) => asset.r2Bucket !== r2_BUCKET_FILES)
				.map(({ _id, r2Bucket, r2Key }) => ({ assetId: _id, r2Bucket, r2Key })),
			cursor: page.isDone ? null : page.continueCursor,
		};
	},
});

type list_page_Result =
	typeof list_page extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

export const set_names = internalMutation({
	args: {
		assets: v.array(v.object({ assetId: v.id("files_r2_assets"), r2Bucket: v.string(), r2Key: v.string() })),
	},
	returns: v.number(),
	handler: async (ctx, args) => {
		let correctedCount = 0;
		for (const { assetId, r2Bucket, r2Key } of args.assets) {
			const asset = await ctx.db.get("files_r2_assets", assetId);
			// The row changed after its object was checked. The next run looks at it again.
			if (asset?.r2Bucket !== r2Bucket || asset.r2Key !== r2Key) continue;
			await ctx.db.patch("files_r2_assets", assetId, { r2Bucket: r2_BUCKET_FILES });
			correctedCount++;
		}
		return correctedCount;
	},
});

type set_names_Result =
	typeof set_names extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * Correct one page. Run it from a null cursor until the cursor is null again. A second full run must
 * correct nothing.
 *
 * A row changes only when its object is in this deployment's own bucket under the same key. `others` lists
 * each remaining row. Never change those by hand without an answer for each one.
 */
export const correct = internalAction({
	args: { cursor: v.union(v.string(), v.null()) },
	returns: v.object({
		/**
		 * The bucket of the deployment that answered. Check it, because a run on the wrong deployment also looks clean.
		 */
		bucket: v.string(),
		checkedCount: v.number(),
		correctedCount: v.number(),
		others: v.array(
			v.object({
				assetId: v.id("files_r2_assets"),
				reason: v.union(v.literal("no_key"), v.literal("not_in_bucket")),
			}),
		),
		cursor: v.union(v.string(), v.null()),
	}),
	handler: async (ctx, args) => {
		const page = (await ctx.runQuery(internal.files_r2_bucket_names.list_page, args)) as list_page_Result;

		const found: { assetId: Id<"files_r2_assets">; r2Bucket: string; r2Key: string }[] = [];
		const others: { assetId: Id<"files_r2_assets">; reason: "no_key" | "not_in_bucket" }[] = [];
		await Promise.all(
			page.assets.map(async ({ assetId, r2Bucket, r2Key }) => {
				if (r2Key === undefined) {
					others.push({ assetId, reason: "no_key" });
					return;
				}
				// The signed URL always names this deployment's own bucket.
				const response = await fetch(await r2.getUrl(r2Key, { expiresIn: 60 }));
				await response.body?.cancel();
				if (response.status === 404) others.push({ assetId, reason: "not_in_bucket" });
				else if (response.ok) found.push({ assetId, r2Bucket, r2Key });
				// Any other answer says nothing about the object, so stop this page before it writes.
				else throw convex_error({ message: "Failed to check R2 object", cause: { assetId, status: response.status } });
			}),
		);

		const correctedCount = (await ctx.runMutation(internal.files_r2_bucket_names.set_names, {
			assets: found,
		})) as set_names_Result;
		return { bucket: r2_BUCKET_FILES, checkedCount: page.checkedCount, correctedCount, others, cursor: page.cursor };
	},
});

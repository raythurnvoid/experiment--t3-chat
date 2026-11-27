// The app's mutation builders. Every `convex/` module imports `mutation` and `internalMutation`
// from here, never from `_generated/server`, so one wrapper runs around every mutation.
// `functions.test.ts` checks both rules.
//
// Keep value imports here to `_generated`, npm packages and leaf modules. Each mutation module
// imports this file, so an app module imported here would be imported by all of them.

import { customMutation } from "convex-helpers/server/customFunctions";
import {
	internalMutation as raw_internal_mutation,
	mutation as raw_mutation,
	type MutationCtx,
} from "./_generated/server.js";
import { files_pending_overlay_db_flush, files_pending_overlay_db_wrap } from "../server/files-pending-overlay.ts";
import { files_move_reservations_db_wrap } from "../server/files-move-reservations.ts";
import { files_access_version_db_wrap } from "../server/files-access-version.ts";
import { files_content_heads_db_wrap } from "../server/files-content-heads.ts";

/**
 * One customization for both builders. It captures writes to the pending overlay's source tables
 * and flushes the overlay before the mutation ends, in the same transaction.
 */
const customization = {
	args: {},
	input: async (ctx: MutationCtx) => {
		const content = files_content_heads_db_wrap(ctx);
		const access = files_access_version_db_wrap({ ...ctx, db: content.db });
		const guarded = files_move_reservations_db_wrap({ ...ctx, runMutation: content.runMutation, db: access.db });
		const wrapped = files_pending_overlay_db_wrap({ ...ctx, ...guarded });
		return {
			ctx: { ...guarded, ...wrapped },
			args: {},
			// `onSuccess` gets the raw ctx, so flush the wrapped one that holds the captured writes.
			onSuccess: async () => {
				await files_pending_overlay_db_flush({ ...ctx, ...wrapped });
				await access.flush();
			},
		};
	},
};

export const mutation = customMutation(raw_mutation, customization);

export const internalMutation = customMutation(raw_internal_mutation, customization);

// The strip changes only a display path. The native cursor probe rolls back every write.
// Neither operation should schedule work or change the metadata catalog.
export const metadataMigrationMutation = raw_internal_mutation;

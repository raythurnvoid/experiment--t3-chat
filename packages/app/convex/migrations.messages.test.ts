import { expect, test } from "vitest";
import { api, internal } from "./_generated/api.js";
import {
	test_convex,
	test_LIMITS_AT_75_PERCENT,
	test_mocks,
	test_mocks_fill_db_with,
	test_run_with_flush,
} from "./setup.test.ts";
import {
	channels_notifications_db_apply,
	channels_notifications_db_ensure_summary,
} from "../server/channels-notifications.ts";

test("fill_messages preserves old choices and counts each live notification once", async () => {
	const t = test_convex({ transactionLimits: test_LIMITS_AT_75_PERCENT });
	const f = await test_run_with_flush(t, async (ctx) => {
		const owner = await test_mocks_fill_db_with.membership(ctx);
		const { organizationId, workspaceId, userId, membershipId } = owner;
		await ctx.db.patch("users", userId, { clerkUserId: "messages-migration" });
		const membership = (await ctx.db.get("organizations_workspaces_users", membershipId))!;
		const summary = await channels_notifications_db_ensure_summary(ctx, membership);
		const fileNodeId = await ctx.db.insert("files_nodes", {
			...test_mocks.files.base(),
			organizationId,
			workspaceId,
			kind: "file",
			createdBy: userId,
			updatedBy: userId,
		});
		const { channelId } = await test_mocks_fill_db_with.file_comment(ctx, { ...owner, fileNodeId, body: "Old" });
		const member = (await ctx.db.query("channels_members").unique())!;
		await ctx.db.patch("channels_members", member._id, {
			notify: "none",
			muted: undefined,
			deliveryAfterChannelSequence: undefined,
		});
		const follower = (await ctx.db.query("channels_thread_followers").unique())!;
		await ctx.db.patch("channels_thread_followers", follower._id, {
			optedOut: undefined,
			deliveryAfterReplySequence: undefined,
		});
		// The only reply was deleted, but the old counter still used the high sequence.
		await ctx.db.patch("channels_threads", follower.threadId, { lastReplySequence: 1 });
		await channels_notifications_db_apply(ctx, follower, true);
		const item = (await ctx.db.query("channels_inbox").unique())!;
		await ctx.db.patch("channels_inbox", item._id, { reasons: undefined, postSequence: undefined });
		const { _id, _creationTime, ...receipt } = item;
		const duplicate = await ctx.db.insert("channels_inbox", {
			...receipt,
			kind: "reply",
			reasons: undefined,
			postSequence: undefined,
		});
		await channels_notifications_db_apply(ctx, item, true);
		await channels_notifications_db_apply(ctx, (await ctx.db.get("channels_inbox", duplicate))!, true);
		return { ...owner, channelId, summaryId: summary._id };
	});
	const asOwner = t.withIdentity({ issuer: "https://clerk.test", external_id: f.userId });
	const state = await asOwner.query(api.channels.get_channel_state, {
		membershipId: f.membershipId,
		channelId: f.channelId,
	});
	expect(state?.member).toMatchObject({ notify: "mentions", muted: true });
	const args = { oneBatchOnly: true, dryRun: false, cursor: null };
	for (let pass = 0; pass < 2; pass++) {
		await t.mutation(internal.migrations.fill_channel_members, args);
		await t.mutation(internal.migrations.fill_channel_followers, args);
		await t.mutation(internal.migrations.fill_channel_inbox, args);
		await t.run(async (ctx) => {
			expect(await ctx.db.query("channels_members").unique(), "delivery starts at the saved head").toMatchObject({
				notify: "mentions",
				muted: true,
				deliveryAfterChannelSequence: 1,
			});
			expect(await ctx.db.query("channels_thread_followers").unique()).toMatchObject({
				optedOut: false,
				deliveryAfterReplySequence: 0,
				countedUnread: false,
			});
			expect(await ctx.db.query("channels_inbox").unique()).toMatchObject({
				kind: "mention",
				reasons: ["mention", "reply"],
				postSequence: null,
			});
			expect(await ctx.db.get("channels_summaries", f.summaryId)).toMatchObject({
				unreadThreads: 0,
				unreadInbox: 1,
			});
		});
	}
});

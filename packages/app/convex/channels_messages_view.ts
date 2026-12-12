// The message view reads thread state, reactions and mention checks while it loads. Keep these reads
// out of channels_messages.ts: that module loads the Files editor to turn reply Markdown into text.
// After a backend restart, loading those imports counts against the query time limit.

import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel.js";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { convex_error } from "../server/convex-utils.ts";
import { access_control_db_authorize_node } from "./access_control.ts";
import { channels_db_get_access } from "./channels.ts";
import { channels_LIMITS } from "../shared/channels.ts";
import { channels_inbox_db_has_unread_replies, get_context, get_message_context, get_name } from "./channels_inbox.ts";

// Make Convex reuse the loaded module between calls. No mutable module state is allowed here.
export const experimental_reuseContext = true;

export async function channels_messages_db_can_mention(
	ctx: QueryCtx | MutationCtx,
	args: {
		membership: Pick<Doc<"organizations_workspaces_users">, "organizationId" | "workspaceId">;
		channel: Doc<"channels"> | null;
		fileNodeId: Id<"files_nodes"> | null;
		userId: Id<"users">;
		workspaceMembershipId?: Id<"organizations_workspaces_users">;
	},
) {
	const membership = args.workspaceMembershipId
		? await ctx.db.get("organizations_workspaces_users", args.workspaceMembershipId)
		: await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_workspace_user_active", (q) =>
					q.eq("workspaceId", args.membership.workspaceId).eq("userId", args.userId).eq("active", true),
				)
				.unique();
	if (
		!membership?.active ||
		membership.userId !== args.userId ||
		membership.workspaceId !== args.membership.workspaceId ||
		membership.organizationId !== args.membership.organizationId
	)
		return null;
	if (args.channel) {
		const access = await channels_db_get_access(ctx, {
			channel: args.channel,
			membership,
			userAuth: { id: args.userId },
		});
		return !access._nay &&
			((args.channel.kind !== "private" && args.channel.kind !== "direct") || access._yay.member !== null)
			? membership
			: null;
	}
	const read = await access_control_db_authorize_node(ctx, {
		userAuth: { id: args.userId },
		membership,
		nodeId: args.fileNodeId!,
		permission: "content.read",
	});
	return read._nay ? null : membership;
}

export const channels_messages_follower_view_validator = v.object({
	_id: v.id("channels_thread_followers"),
	threadId: v.id("channels_threads"),
	rootMessageId: v.id("channels_messages"),
	channelId: v.id("channels"),
	readReplySequence: v.number(),
	following: v.boolean(),
	pendingRootMention: v.boolean(),
});

export function channels_messages_follower_view(follower: Doc<"channels_thread_followers">) {
	return {
		_id: follower._id,
		threadId: follower.threadId,
		rootMessageId: follower.rootMessageId,
		channelId: follower.channelId,
		readReplySequence: follower.readReplySequence,
		following: follower.following,
		pendingRootMention: follower.pendingRootMention,
	};
}

export const get_thread_state = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		rootMessageId: v.id("channels_messages"),
	},
	returns: v.union(
		v.null(),
		v.object({
			follower: v.union(channels_messages_follower_view_validator, v.null()),
			unreadReplies: v.boolean(),
			canNotify: v.boolean(),
		}),
	),
	handler: async (ctx, args) => {
		const context = await get_context(ctx, args.membershipId);
		if (context._nay) {
			if (context._nay.message === "Unauthenticated") throw convex_error({ message: "Unauthenticated" });
			return null;
		}
		const target = await get_message_context(ctx, {
			...context._yay,
			messageId: args.rootMessageId,
		});
		if (target._nay || target._yay.message.threadRootId !== null) return null;
		const { thread, channel, access } = target._yay;
		const follower = thread
			? await ctx.db
					.query("channels_thread_followers")
					.withIndex("by_workspaceMembership_thread", (q) =>
						q.eq("workspaceMembershipId", context._yay.membership._id).eq("threadId", thread._id),
					)
					.unique()
			: null;
		const participant = (channel.kind !== "private" && channel.kind !== "direct") || !!access.member;
		return {
			follower: follower ? channels_messages_follower_view(follower) : null,
			canNotify: participant && !(thread?.anchor && thread.anchor.confirmedAt === null),
			unreadReplies:
				!!thread && participant && (await channels_inbox_db_has_unread_replies(ctx, args.rootMessageId, follower)),
		};
	},
});

export const get_attachable_files = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		fileNodeIds: v.array(v.id("files_nodes")),
	},
	returns: v.array(v.id("files_nodes")),
	handler: async (ctx, args) => {
		const context = await get_context(ctx, args.membershipId);
		if (context._nay) {
			if (context._nay.message === "Unauthenticated") throw convex_error({ message: "Unauthenticated" });
			return [];
		}
		if (args.fileNodeIds.length > channels_LIMITS.page) return [];
		const ready: Id<"files_nodes">[] = [];
		for (const fileNodeId of args.fileNodeIds) {
			const read = await access_control_db_authorize_node(ctx, {
				...context._yay,
				nodeId: fileNodeId,
				permission: "content.read",
			});
			if (read._nay || read._yay.fileNode.kind !== "file" || read._yay.fileNode.archiveOperationId !== null) continue;
			const asset = read._yay.fileNode.assetId ? await ctx.db.get("files_r2_assets", read._yay.fileNode.assetId) : null;
			if (asset?.kind === "upload" && !asset.r2Key) continue;
			ready.push(fileNodeId);
		}
		return ready;
	},
});

export const get_mentionable_users = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		target: v.union(v.object({ channelId: v.id("channels") }), v.object({ fileNodeId: v.id("files_nodes") })),
		userIds: v.array(v.id("users")),
	},
	returns: v.array(v.id("users")),
	handler: async (ctx, args) => {
		const context = await get_context(ctx, args.membershipId);
		if (context._nay) {
			if (context._nay.message === "Unauthenticated") throw convex_error({ message: "Unauthenticated" });
			return [];
		}
		if (args.userIds.length > channels_LIMITS.page) return [];
		const channel = "channelId" in args.target ? await ctx.db.get("channels", args.target.channelId) : null;
		const fileNodeId =
			"fileNodeId" in args.target ? args.target.fileNodeId : channel?.kind === "file" ? channel.fileNodeId : null;
		if ("channelId" in args.target) {
			if (!channel || (await channels_db_get_access(ctx, { ...context._yay, channel }))._nay) return [];
		} else {
			const read = await access_control_db_authorize_node(ctx, {
				...context._yay,
				nodeId: args.target.fileNodeId,
				permission: "content.read",
			});
			if (read._nay || read._yay.fileNode.kind !== "file") return [];
		}
		const userIds: Id<"users">[] = [];
		for (const userId of new Set(args.userIds)) {
			if (
				await channels_messages_db_can_mention(ctx, {
					membership: context._yay.membership,
					channel,
					fileNodeId,
					userId,
				})
			)
				userIds.push(userId);
		}
		return userIds;
	},
});

export const list_message_reactions = query({
	args: {
		membershipId: v.id("organizations_workspaces_users"),
		messageId: v.id("channels_messages"),
	},
	returns: v.array(
		v.object({
			emoji: v.string(),
			count: v.number(),
			mine: v.boolean(),
			names: v.array(v.string()),
		}),
	),
	handler: async (ctx, args) => {
		const context = await get_context(ctx, args.membershipId);
		if (context._nay) {
			if (context._nay.message === "Unauthenticated") throw convex_error({ message: "Unauthenticated" });
			return [];
		}
		const target = await get_message_context(ctx, {
			...context._yay,
			messageId: args.messageId,
		});
		if (target._nay || target._yay.message.deletedAt !== null) return [];
		const counts = await ctx.db
			.query("channels_reaction_counts")
			.withIndex("by_message_emoji", (q) => q.eq("messageId", args.messageId))
			.take(channels_LIMITS.emoji);
		return Promise.all(
			counts.map(async (count) => {
				const mine = await ctx.db
					.query("channels_reactions")
					.withIndex("by_message_emoji_user", (q) =>
						q.eq("messageId", args.messageId).eq("emoji", count.emoji).eq("userId", context._yay.userAuth.id),
					)
					.unique();
				const reactions = await ctx.db
					.query("channels_reactions")
					.withIndex("by_message_emoji_user", (q) => q.eq("messageId", args.messageId).eq("emoji", count.emoji))
					.take(10);
				return {
					emoji: count.emoji,
					count: count.count,
					mine: !!mine,
					names: await Promise.all(reactions.map((item) => get_name(ctx, item.userId))),
				};
			}),
		);
	},
});

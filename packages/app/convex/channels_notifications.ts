import { v } from "convex/values";
import { query, type MutationCtx } from "./_generated/server.js";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { internalMutation } from "./functions.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { convex_error } from "../server/convex-utils.ts";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";
import {
	channels_notifications_JOB_WATCHDOG_MS,
	channels_notifications_authority_matches,
	channels_notifications_db_get_scope,
	channels_notifications_db_get_authority_pins,
	channels_notifications_db_has_sources,
	channels_notifications_db_advance_member_authority,
	channels_notifications_db_ensure_summary,
	channels_notifications_db_apply,
	channels_notifications_db_delete_source,
	channels_notifications_db_start_repair,
} from "../server/channels-notifications.ts";
import {
	channels_db_get_access,
	channels_db_reconcile_member,
	channels_db_reconcile_member_by_channel,
} from "./channels.ts";
import {
	channels_inbox_db_has_unread_replies,
	channels_messages_db_is_visible,
	get_thread,
	inbox_unread,
} from "./channels_inbox.ts";
import { channels_messages_db_can_mention } from "./channels_messages_view.ts";

export const experimental_reuseContext = true;
const BATCH_SIZE = 50;

export async function channels_messages_db_reconcile_follower(
	ctx: MutationCtx,
	follower: Doc<"channels_thread_followers">,
) {
	const membership = await ctx.db.get("organizations_workspaces_users", follower.workspaceMembershipId);
	if (!membership?.active || membership.userId !== follower.userId) return;
	const channel = await ctx.db.get("channels", follower.channelId);
	if (!channel) {
		await channels_notifications_db_delete_source(ctx, follower);
		return;
	}
	const access = await channels_db_get_access(ctx, { membership, channel, userAuth: { id: follower.userId } });
	if (access._nay) {
		await channels_notifications_db_apply(ctx, follower, false);
		return;
	}
	const thread = await ctx.db.get("channels_threads", follower.threadId);
	const root = thread ? await ctx.db.get("channels_messages", thread.rootMessageId) : null;
	if (!thread || !root || !(await channels_messages_db_is_visible(ctx, root, follower.userId))) {
		await channels_notifications_db_delete_source(ctx, follower);
		await channels_db_reconcile_member_by_channel(ctx, membership._id, channel._id);
		return;
	}
	const fields = { feedVisible: follower.following, threadLastActivityAt: thread.lastActivityAt };
	await ctx.db.patch("channels_thread_followers", follower._id, fields);
	await channels_notifications_db_apply(
		ctx,
		{ ...follower, ...fields },
		follower.following &&
			(follower.pendingRootMention ||
				(await channels_inbox_db_has_unread_replies(ctx, thread.rootMessageId, follower))),
	);
	await channels_db_reconcile_member_by_channel(ctx, membership._id, channel._id);
}

export async function channels_messages_db_reconcile_inbox(ctx: MutationCtx, item: Doc<"channels_inbox">) {
	const membership = await ctx.db.get("organizations_workspaces_users", item.workspaceMembershipId);
	if (!membership?.active || membership.userId !== item.recipientUserId) return;
	const channel = await ctx.db.get("channels", item.channelId);
	if (!channel) {
		await channels_notifications_db_delete_source(ctx, item);
		return;
	}
	const access = await channels_db_get_access(ctx, { membership, channel, userAuth: { id: item.recipientUserId } });
	if (access._nay) {
		await channels_notifications_db_apply(ctx, item, false);
		return;
	}
	const message = item.retired ? null : await ctx.db.get("channels_messages", item.messageId);
	if (
		!message ||
		message.deletedAt !== null ||
		!(await channels_messages_db_is_visible(ctx, message, item.recipientUserId))
	)
		await channels_notifications_db_delete_source(ctx, item);
	else await channels_notifications_db_apply(ctx, item, await inbox_unread(ctx, item));
	await channels_db_reconcile_member_by_channel(ctx, membership._id, channel._id);
}

type ReceiptKind = Doc<"channels_inbox">["kind"];
const priority: ReceiptKind[] = ["mention", "reply", "direct", "threadReply", "post"];

// Old sends could write one mention and one reply for the same person.
export async function channels_db_upgrade_receipt(
	ctx: MutationCtx,
	messageId: Id<"channels_messages">,
	workspaceMembershipId: Id<"organizations_workspaces_users">,
) {
	const [first, second] = await ctx.db
		.query("channels_inbox")
		.withIndex("by_message_membership", (q) =>
			q.eq("messageId", messageId).eq("workspaceMembershipId", workspaceMembershipId),
		)
		.take(2);
	if (!first || (!second && first.reasons !== undefined && first.postSequence !== undefined)) return first;
	const rows = second ? [first, second] : [first];
	const keep = first.retired && second ? second : first;
	const reasons = priority.filter((reason) =>
		rows.some((row) => !row.retired && (row.reasons ?? [row.kind]).includes(reason)),
	);
	const fields = {
		reasons,
		kind: reasons[0] ?? keep.kind,
		retired: !reasons.length,
		mainSequence: keep.threadSequence === 0 ? null : keep.mainSequence,
		postSequence: keep.postSequence ?? null,
	};
	await ctx.db.patch("channels_inbox", keep._id, fields);
	if (second) await channels_notifications_db_delete_source(ctx, keep === first ? second : first);
	return { ...keep, ...fields };
}

export async function channels_notifications_db_receipt(
	ctx: MutationCtx,
	args: {
		channel: Doc<"channels">;
		message: Doc<"channels_messages">;
		workspaceMembershipId: Id<"organizations_workspaces_users">;
		userId: Id<"users">;
		publishedAt: number;
		reasons: ReceiptKind[];
		removeMention?: boolean;
	},
) {
	const { message, channel, workspaceMembershipId, userId } = args;
	const existing = await channels_db_upgrade_receipt(ctx, message._id, workspaceMembershipId);
	if (args.removeMention && existing?.kind !== "mention") return;
	const reasons = priority.filter(
		(reason) =>
			!(args.removeMention && reason === "mention") &&
			(args.reasons.includes(reason) || (!existing?.retired && existing?.reasons?.includes(reason))),
	);
	const kind = reasons[0];
	if (!kind) {
		if (existing) {
			await ctx.db.patch("channels_inbox", existing._id, { retired: true, reasons: [] });
			await channels_messages_db_reconcile_inbox(ctx, { ...existing, retired: true, reasons: [] });
		}
		return;
	}
	const posts = channel.kind === "file" || (channel.kind !== "direct" && channel.layout === "posts");
	const rootMention = posts && !message.threadRootId && kind === "mention";
	const fields = {
		kind,
		reasons,
		retired: false,
		postSequence: posts && kind === "post" ? message.channelSequence : null,
		mainSequence: posts ? null : message.mainSequence,
		threadRootId: rootMention ? message._id : message.threadRootId,
		threadSequence: rootMention ? 0 : message.threadSequence,
	};
	if (existing) {
		await ctx.db.patch("channels_inbox", existing._id, fields);
		await channels_messages_db_reconcile_inbox(ctx, { ...existing, ...fields });
		return;
	}
	const inboxId = await ctx.db.insert("channels_inbox", {
		...fields,
		workspaceMembershipId,
		countSummaryId: null,
		countGeneration: 0,
		countedUnread: false,
		recipientUserId: userId,
		organizationId: message.organizationId,
		workspaceId: message.workspaceId,
		channelId: message.channelId,
		messageId: message._id,
		createdAt: args.publishedAt,
	});
	// Read the new receipt by _id to count it in the same mutation.
	await channels_messages_db_reconcile_inbox(ctx, (await ctx.db.get("channels_inbox", inboxId))!);
}

export async function channels_notifications_db_enqueue_delivery(
	ctx: MutationCtx,
	message: Doc<"channels_messages">,
	phase: Doc<"channels_delivery_jobs">["phase"],
	publishedAt: number,
) {
	// by_message lets deletion invalidate a pending page in the same transaction.
	const existing = await ctx.db
		.query("channels_delivery_jobs")
		.withIndex("by_message", (q) => q.eq("messageId", message._id))
		.unique();
	const revision = (existing?.revision ?? 0) + 1;
	const fields = {
		organizationId: message.organizationId,
		workspaceId: message.workspaceId,
		channelId: message.channelId,
		messageId: message._id,
		publishedAt,
		phase,
		revision,
		cursor: null,
		scheduledId: null,
		dueAt: Date.now() + channels_notifications_JOB_WATCHDOG_MS,
	};
	const jobId = existing?._id ?? (await ctx.db.insert("channels_delivery_jobs", fields));
	const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_delivery_job, {
		jobId,
		expectedPhase: phase,
		expectedRevision: revision,
		expectedCursor: null,
	});
	await ctx.db.patch("channels_delivery_jobs", jobId, { ...fields, scheduledId });
}

export const drain_delivery_job = internalMutation({
	args: {
		jobId: v.id("channels_delivery_jobs"),
		expectedPhase: v.union(v.literal("members"), v.literal("thread"), v.literal("retire")),
		expectedRevision: v.number(),
		expectedCursor: v.union(v.string(), v.null()),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// Job, message, channel and user reads use their saved _id values.
		const job = await ctx.db.get("channels_delivery_jobs", args.jobId);
		if (
			!job ||
			job.revision !== args.expectedRevision ||
			job.cursor !== args.expectedCursor ||
			job.phase !== args.expectedPhase
		)
			return null;
		const message = await ctx.db.get("channels_messages", job.messageId);
		const channel = await ctx.db.get("channels", job.channelId);
		if (!channel || !message || (job.phase !== "retire" && message.deletedAt !== null)) {
			await ctx.db.delete("channels_delivery_jobs", job._id);
			return null;
		}
		// Old members have no muted key. Move them into the delivery index before starting a page.
		if (job.phase === "members" && job.cursor === null) {
			const old = await ctx.db
				.query("channels_members")
				.withIndex("by_channel_notify_muted_after", (q) =>
					q.eq("channelId", job.channelId).eq("notify", "all").eq("muted", undefined),
				)
				.take(BATCH_SIZE);
			for (const member of old)
				await ctx.db.patch("channels_members", member._id, { muted: false, deliveryAfterChannelSequence: 0 });
			if (old.length === BATCH_SIZE) {
				await channels_notifications_db_enqueue_delivery(ctx, message, job.phase, job.publishedAt);
				return null;
			}
		}
		const options = { cursor: job.cursor, numItems: args._test_batchSize ?? BATCH_SIZE };
		let page: { isDone: boolean; continueCursor: string };
		if (job.phase === "retire") {
			// by_message drains every receipt, including locked ones.
			const receipts = await ctx.db
				.query("channels_inbox")
				.withIndex("by_message", (q) => q.eq("messageId", job.messageId))
				.paginate(options);
			for (const item of receipts.page) {
				await ctx.db.patch("channels_inbox", item._id, { retired: true });
				await channels_messages_db_reconcile_inbox(ctx, { ...item, retired: true });
			}
			page = receipts;
		} else {
			// by_rootMessage is unique. The two delivery indexes exclude people who enabled too late.
			const thread =
				job.phase === "thread" && message.threadRootId ? await get_thread(ctx, message.threadRootId) : null;
			if (job.phase === "thread" && !thread) {
				await ctx.db.delete("channels_delivery_jobs", job._id);
				return null;
			}
			// by_thread_enabled_after and by_channel_notify_muted_after each serve one native page.
			const recipients = thread
				? await ctx.db
						.query("channels_thread_followers")
						.withIndex("by_thread_enabled_after", (q) =>
							q
								.eq("threadId", thread._id)
								.eq("following", true)
								.lt("deliveryAfterReplySequence", message.threadSequence!),
						)
						.paginate(options)
				: await ctx.db
						.query("channels_members")
						.withIndex("by_channel_notify_muted_after", (q) =>
							q
								.eq("channelId", job.channelId)
								.eq("notify", "all")
								.eq("muted", false)
								.lt("deliveryAfterChannelSequence", message.channelSequence),
						)
						.paginate(options);
			for (const { userId, workspaceMembershipId } of recipients.page) {
				if (userId === message.authorUserId) continue;
				const user = await ctx.db.get("users", userId);
				if (!user || user.deletedAt != null) continue;
				const membership = await channels_messages_db_can_mention(ctx, {
					membership: message,
					channel,
					fileNodeId: null,
					userId,
					workspaceMembershipId,
				});
				if (!membership || !(await channels_messages_db_is_visible(ctx, message, userId))) continue;
				await channels_notifications_db_ensure_summary(ctx, membership);
				await channels_notifications_db_receipt(ctx, {
					message,
					channel,
					userId,
					workspaceMembershipId,
					publishedAt: job.publishedAt,
					reasons: [thread ? "threadReply" : "post"],
				});
			}
			page = recipients;
		}
		if (page.isDone && !(job.phase === "members" && message.threadRootId)) {
			await ctx.db.delete("channels_delivery_jobs", job._id);
			return null;
		}
		const phase = page.isDone ? "thread" : job.phase;
		const cursor = page.isDone ? null : page.continueCursor;
		const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_delivery_job, {
			jobId: job._id,
			expectedPhase: phase,
			expectedRevision: job.revision,
			expectedCursor: cursor,
			_test_batchSize: args._test_batchSize,
		});
		await ctx.db.patch("channels_delivery_jobs", job._id, {
			phase,
			cursor,
			scheduledId,
			dueAt: Date.now() + channels_notifications_JOB_WATCHDOG_MS,
		});
		return null;
	},
});

export const get_summary = query({
	args: { membershipId: v.id("organizations_workspaces_users") },
	returns: v.union(
		v.null(),
		v.object({ state: v.literal("updating"), accessScopeKey: v.string() }),
		v.object({
			state: v.literal("delayed"),
			accessScopeKey: v.string(),
			mentionChannels: v.number(),
			unreadInbox: v.number(),
			unreadThreads: v.number(),
		}),
	),
	handler: async (ctx, args) => {
		const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
		const user = userAuth ? await ctx.db.get("users", userAuth.id) : null;
		if (!userAuth || !user || user.deletedAt != null) throw convex_error({ message: "Unauthenticated" });
		const membership = await organizations_db_get_membership(ctx, {
			membershipId: args.membershipId,
			userId: userAuth.id,
		});
		if (!membership) return null;
		const { pins, summary, accessScopeKey } = await channels_notifications_db_get_scope(ctx, membership);
		if (!summary)
			return (await channels_notifications_db_has_sources(ctx.db, membership._id))
				? { state: "updating" as const, accessScopeKey }
				: { state: "delayed" as const, accessScopeKey, mentionChannels: 0, unreadInbox: 0, unreadThreads: 0 };
		if (!summary.ready || !channels_notifications_authority_matches(summary, pins))
			return { state: "updating" as const, accessScopeKey };
		return {
			state: "delayed" as const,
			accessScopeKey,
			mentionChannels: summary.mentionChannels,
			unreadInbox: summary.unreadInbox,
			unreadThreads: summary.unreadThreads,
		};
	},
});

export const repair_summary = internalMutation({
	args: { membershipId: v.id("organizations_workspaces_users") },
	returns: v.null(),
	handler: async (ctx, args) => {
		const membership = await ctx.db.get("organizations_workspaces_users", args.membershipId);
		if (!membership?.active) return null;
		const user = await ctx.db.get("users", membership.userId);
		if (!user || user.deletedAt != null) return null;
		const summary = await channels_notifications_db_ensure_summary(ctx, membership);
		await channels_notifications_db_start_repair(ctx, summary);
		return null;
	},
});

export const drain_sidebar_job = internalMutation({
	args: {
		jobId: v.id("channels_sidebar_jobs"),
		expectedCursor: v.optional(v.union(v.string(), v.null())),
		expectedRevision: v.optional(v.number()),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const job = await ctx.db.get("channels_sidebar_jobs", args.jobId);
		if (
			!job ||
			(args.expectedCursor !== undefined && job.cursor !== args.expectedCursor) ||
			(args.expectedRevision !== undefined && job.passRevision !== args.expectedRevision)
		)
			return null;
		const page = await ctx.db
			.query("channels_members")
			.withIndex("by_channel_user", (q) => q.eq("channelId", job.channelId))
			.paginate({ cursor: job.cursor, numItems: args._test_batchSize ?? BATCH_SIZE });
		for (const member of page.page) await channels_db_reconcile_member(ctx, member);
		if (page.isDone && job.requestedRevision === job.passRevision) {
			await ctx.db.delete("channels_sidebar_jobs", job._id);
			return null;
		}
		const cursor = page.isDone ? null : page.continueCursor;
		const passRevision = page.isDone ? job.requestedRevision : job.passRevision;
		const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_sidebar_job, {
			jobId: job._id,
			expectedCursor: cursor,
			expectedRevision: passRevision,
			_test_batchSize: args._test_batchSize,
		});
		await ctx.db.patch("channels_sidebar_jobs", job._id, {
			cursor,
			passRevision,
			scheduledId,
			dueAt: Date.now() + channels_notifications_JOB_WATCHDOG_MS,
		});
		return null;
	},
});

export const drain_access_job = internalMutation({
	args: {
		jobId: v.id("channels_access_jobs"),
		expectedCursor: v.optional(v.union(v.string(), v.null())),
		expectedPhase: v.optional(v.union(v.literal("members"), v.literal("inbox"), v.literal("followers"))),
		expectedRevision: v.optional(v.number()),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const job = await ctx.db.get("channels_access_jobs", args.jobId);
		if (
			!job ||
			(args.expectedCursor !== undefined && job.cursor !== args.expectedCursor) ||
			(args.expectedPhase !== undefined && job.phase !== args.expectedPhase) ||
			(args.expectedRevision !== undefined && job.passRevision !== args.expectedRevision)
		)
			return null;
		// A file write can queue a job after the channel purge deleted the old one. Then the channel can
		// be gone before the job runs, so delete the job.
		if (!(await ctx.db.get("channels", job.channelId))) {
			await ctx.db.delete("channels_access_jobs", job._id);
			return null;
		}
		const options = { cursor: job.cursor, numItems: args._test_batchSize ?? BATCH_SIZE };
		let page: { isDone: boolean; continueCursor: string };
		if (job.phase === "members") {
			const members = await ctx.db
				.query("channels_members")
				.withIndex("by_channel_user", (q) => q.eq("channelId", job.channelId))
				.paginate(options);
			for (const member of members.page) await channels_db_reconcile_member(ctx, member);
			page = members;
		} else if (job.phase === "inbox") {
			const inbox = await ctx.db
				.query("channels_inbox")
				.withIndex("by_channel", (q) => q.eq("channelId", job.channelId))
				.paginate(options);
			for (const item of inbox.page) await channels_messages_db_reconcile_inbox(ctx, item);
			page = inbox;
		} else {
			const followers = await ctx.db
				.query("channels_thread_followers")
				.withIndex("by_channel", (q) => q.eq("channelId", job.channelId))
				.paginate(options);
			for (const follower of followers.page) await channels_messages_db_reconcile_follower(ctx, follower);
			page = followers;
		}
		const passDone = page.isDone && job.phase === "followers";
		if (passDone && job.requestedRevision === job.passRevision) {
			await ctx.db.delete("channels_access_jobs", job._id);
			return null;
		}
		// A change during the pass may come after items it already checked, so start one more pass.
		const phase = page.isDone
			? job.phase === "members"
				? "inbox"
				: job.phase === "inbox"
					? "followers"
					: "members"
			: job.phase;
		const cursor = page.isDone ? null : page.continueCursor;
		const passRevision = passDone ? job.requestedRevision : job.passRevision;
		const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_access_job, {
			jobId: job._id,
			expectedCursor: cursor,
			expectedPhase: phase,
			expectedRevision: passRevision,
			_test_batchSize: args._test_batchSize,
		});
		await ctx.db.patch("channels_access_jobs", job._id, {
			phase,
			cursor,
			passRevision,
			scheduledId,
			dueAt: Date.now() + channels_notifications_JOB_WATCHDOG_MS,
		});
		return null;
	},
});

export const drain_thread_job = internalMutation({
	args: {
		jobId: v.id("channels_thread_jobs"),
		expectedCursor: v.optional(v.union(v.string(), v.null())),
		expectedRevision: v.optional(v.number()),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const job = await ctx.db.get("channels_thread_jobs", args.jobId);
		if (
			!job ||
			(args.expectedCursor !== undefined && job.cursor !== args.expectedCursor) ||
			(args.expectedRevision !== undefined && job.passRevision !== args.expectedRevision)
		)
			return null;
		const page = await ctx.db
			.query("channels_thread_followers")
			.withIndex("by_thread", (q) => q.eq("threadId", job.threadId))
			.paginate({ cursor: job.cursor, numItems: args._test_batchSize ?? BATCH_SIZE });
		for (const follower of page.page) await channels_messages_db_reconcile_follower(ctx, follower);
		if (page.isDone && job.requestedRevision === job.passRevision) {
			await ctx.db.delete("channels_thread_jobs", job._id);
			return null;
		}
		const cursor = page.isDone ? null : page.continueCursor;
		const passRevision = page.isDone ? job.requestedRevision : job.passRevision;
		const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_thread_job, {
			jobId: job._id,
			expectedCursor: cursor,
			expectedRevision: passRevision,
			_test_batchSize: args._test_batchSize,
		});
		await ctx.db.patch("channels_thread_jobs", job._id, {
			cursor,
			passRevision,
			scheduledId,
			dueAt: Date.now() + channels_notifications_JOB_WATCHDOG_MS,
		});
		return null;
	},
});

export const drain_inbox_job = internalMutation({
	args: {
		jobId: v.id("channels_inbox_jobs"),
		expectedCursor: v.optional(v.union(v.string(), v.null())),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const job = await ctx.db.get("channels_inbox_jobs", args.jobId);
		if (!job || (args.expectedCursor !== undefined && job.cursor !== args.expectedCursor)) return null;
		const range =
			// by_m_channel_postSequence uses the file visit cursor. Replies use by_m_root_threadSequence.
			job.kind === "post"
				? ctx.db
						.query("channels_inbox")
						.withIndex("by_m_channel_postSequence", (q) =>
							q
								.eq("workspaceMembershipId", job.workspaceMembershipId)
								.eq("channelId", job.channelId)
								.gt("postSequence", job.lowerExclusive)
								.lte("postSequence", job.upperInclusive),
						)
				: job.kind === "main"
					? ctx.db
							.query("channels_inbox")
							.withIndex("by_m_channel_mainSequence", (q) =>
								q
									.eq("workspaceMembershipId", job.workspaceMembershipId)
									.eq("channelId", job.channelId)
									.gt("mainSequence", job.lowerExclusive)
									.lte("mainSequence", job.upperInclusive),
							)
					: ctx.db
							.query("channels_inbox")
							.withIndex("by_m_root_threadSequence", (q) =>
								q
									.eq("workspaceMembershipId", job.workspaceMembershipId)
									.eq("threadRootId", job.rootMessageId)
									.gt("threadSequence", job.lowerExclusive)
									.lte("threadSequence", job.upperInclusive),
							);
		const page = await range.paginate({ cursor: job.cursor, numItems: args._test_batchSize ?? BATCH_SIZE });
		for (const item of page.page) await channels_messages_db_reconcile_inbox(ctx, item);
		if (page.isDone) await ctx.db.delete("channels_inbox_jobs", job._id);
		else {
			const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_inbox_job, {
				jobId: job._id,
				expectedCursor: page.continueCursor,
				_test_batchSize: args._test_batchSize,
			});
			await ctx.db.patch("channels_inbox_jobs", job._id, {
				cursor: page.continueCursor,
				scheduledId,
				dueAt: Date.now() + channels_notifications_JOB_WATCHDOG_MS,
			});
		}
		return null;
	},
});

export const drain_summary_job = internalMutation({
	args: {
		jobId: v.id("channels_summary_jobs"),
		expectedCursor: v.optional(v.union(v.string(), v.null())),
		expectedPhase: v.optional(v.union(v.literal("members"), v.literal("inbox"), v.literal("followers"))),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const job = await ctx.db.get("channels_summary_jobs", args.jobId);
		if (
			!job ||
			(args.expectedCursor !== undefined && job.cursor !== args.expectedCursor) ||
			(args.expectedPhase !== undefined && job.phase !== args.expectedPhase)
		)
			return null;
		const membership = await ctx.db.get("organizations_workspaces_users", job.workspaceMembershipId);
		const summary = await ctx.db.get("channels_summaries", job.summaryId);
		const user = membership ? await ctx.db.get("users", membership.userId) : null;
		if (
			!membership?.active ||
			!user ||
			user.deletedAt != null ||
			!summary ||
			summary.workspaceMembershipId !== job.workspaceMembershipId ||
			summary.generation !== job.generation
		) {
			await ctx.db.delete("channels_summary_jobs", job._id);
			return null;
		}
		const pins = await channels_notifications_db_get_authority_pins(ctx.db, summary);
		if (!channels_notifications_authority_matches(summary, pins)) {
			await channels_notifications_db_start_repair(ctx, summary);
			return null;
		}
		const options = { cursor: job.cursor, numItems: args._test_batchSize ?? BATCH_SIZE };
		let page: { isDone: boolean; continueCursor: string };
		if (job.phase === "members") {
			const members = await ctx.db
				.query("channels_members")
				.withIndex("by_workspaceMembership_channelKind_channel", (q) => q.eq("workspaceMembershipId", membership._id))
				.paginate(options);
			for (const member of members.page) await channels_db_reconcile_member(ctx, member);
			page = members;
		} else if (job.phase === "inbox") {
			const inbox = await ctx.db
				.query("channels_inbox")
				.withIndex("by_workspaceMembership_createdAt", (q) => q.eq("workspaceMembershipId", membership._id))
				.paginate(options);
			for (const item of inbox.page) await channels_messages_db_reconcile_inbox(ctx, item);
			page = inbox;
		} else {
			const followers = await ctx.db
				.query("channels_thread_followers")
				.withIndex("by_workspaceMembership_thread", (q) => q.eq("workspaceMembershipId", membership._id))
				.paginate(options);
			for (const follower of followers.page) await channels_messages_db_reconcile_follower(ctx, follower);
			page = followers;
		}
		if (page.isDone && job.phase === "followers") {
			const current = (await ctx.db.get("channels_summaries", summary._id))!;
			const currentPins = await channels_notifications_db_get_authority_pins(ctx.db, current);
			if (current.generation !== job.generation) return null;
			if (!channels_notifications_authority_matches(current, currentPins))
				await channels_notifications_db_start_repair(ctx, current);
			else {
				await ctx.db.patch("channels_summaries", current._id, { ready: true });
				await ctx.db.delete("channels_summary_jobs", job._id);
			}
			return null;
		}
		const phase = page.isDone ? (job.phase === "members" ? "inbox" : "followers") : job.phase;
		const cursor = page.isDone ? null : page.continueCursor;
		const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_summary_job, {
			jobId: job._id,
			expectedCursor: cursor,
			expectedPhase: phase,
			_test_batchSize: args._test_batchSize,
		});
		await ctx.db.patch("channels_summary_jobs", job._id, {
			phase,
			cursor,
			scheduledId,
			dueAt: Date.now() + channels_notifications_JOB_WATCHDOG_MS,
		});
		return null;
	},
});

export const drain_authority_job = internalMutation({
	args: {
		jobId: v.id("channels_authority_jobs"),
		expectedCursor: v.optional(v.union(v.string(), v.null())),
		expectedRevision: v.optional(v.number()),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const job = await ctx.db.get("channels_authority_jobs", args.jobId);
		if (
			!job ||
			(args.expectedCursor !== undefined && job.cursor !== args.expectedCursor) ||
			(args.expectedRevision !== undefined && job.passRevision !== args.expectedRevision)
		)
			return null;
		const page = await ctx.db
			.query("channels_summaries")
			.withIndex("by_organization_workspace_membership", (q) => {
				const organization = q.eq("organizationId", job.organizationId);
				return job.workspaceId === null ? organization : organization.eq("workspaceId", job.workspaceId);
			})
			.paginate({ cursor: job.cursor, numItems: args._test_batchSize ?? BATCH_SIZE });
		for (const summary of page.page) {
			const membership = await ctx.db.get("organizations_workspaces_users", summary.workspaceMembershipId);
			const user = membership ? await ctx.db.get("users", membership.userId) : null;
			if (membership?.active && user && user.deletedAt == null)
				await channels_notifications_db_ensure_summary(ctx, membership);
		}
		if (page.isDone && job.requestedRevision === job.passRevision)
			await ctx.db.delete("channels_authority_jobs", job._id);
		else {
			const cursor = page.isDone ? null : page.continueCursor;
			const passRevision = page.isDone ? job.requestedRevision : job.passRevision;
			const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_authority_job, {
				jobId: job._id,
				expectedCursor: cursor,
				expectedRevision: passRevision,
				_test_batchSize: args._test_batchSize,
			});
			await ctx.db.patch("channels_authority_jobs", job._id, {
				cursor,
				passRevision,
				scheduledId,
				dueAt: Date.now() + channels_notifications_JOB_WATCHDOG_MS,
			});
		}
		return null;
	},
});

export const drain_member_authority_job = internalMutation({
	args: {
		jobId: v.id("channels_member_authority_jobs"),
		expectedCursor: v.optional(v.union(v.string(), v.null())),
		expectedRevision: v.optional(v.number()),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const job = await ctx.db.get("channels_member_authority_jobs", args.jobId);
		if (
			!job ||
			(args.expectedCursor !== undefined && job.cursor !== args.expectedCursor) ||
			(args.expectedRevision !== undefined && job.passRevision !== args.expectedRevision)
		)
			return null;
		const page = await ctx.db
			.query("channels_summaries")
			.withIndex("by_organization_user", (q) => q.eq("organizationId", job.organizationId).eq("userId", job.userId))
			.paginate({ cursor: job.cursor, numItems: args._test_batchSize ?? BATCH_SIZE });
		for (const summary of page.page) {
			const membership = await ctx.db.get("organizations_workspaces_users", summary.workspaceMembershipId);
			const user = membership ? await ctx.db.get("users", membership.userId) : null;
			if (membership?.active && user && user.deletedAt == null)
				await channels_notifications_db_advance_member_authority(ctx, membership);
		}
		if (page.isDone && job.requestedRevision === job.passRevision)
			await ctx.db.delete("channels_member_authority_jobs", job._id);
		else {
			const cursor = page.isDone ? null : page.continueCursor;
			const passRevision = page.isDone ? job.requestedRevision : job.passRevision;
			const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_member_authority_job, {
				jobId: job._id,
				expectedCursor: cursor,
				expectedRevision: passRevision,
				_test_batchSize: args._test_batchSize,
			});
			await ctx.db.patch("channels_member_authority_jobs", job._id, {
				cursor,
				passRevision,
				scheduledId,
				dueAt: Date.now() + channels_notifications_JOB_WATCHDOG_MS,
			});
		}
		return null;
	},
});

const job_kind_validator = v.union(
	v.literal("sidebar"),
	v.literal("delivery"),
	v.literal("thread"),
	v.literal("inbox"),
	v.literal("summary"),
	v.literal("authority"),
	v.literal("access"),
	v.literal("member_authority"),
);
const JOB_KINDS = [
	"sidebar",
	"delivery",
	"thread",
	"inbox",
	"summary",
	"authority",
	"access",
	"member_authority",
] as const;

export const retry_due_jobs = internalMutation({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		await ctx.scheduler.runAfter(0, internal.channels_notifications.recover_jobs_page, {
			kind: "sidebar",
			cutoff: Date.now(),
			cursor: null,
		});
		return null;
	},
});

async function retry_job(ctx: MutationCtx, kind: (typeof JOB_KINDS)[number], id: string) {
	const dueAt = Date.now() + channels_notifications_JOB_WATCHDOG_MS;
	if (kind === "sidebar") {
		const job = (await ctx.db.get("channels_sidebar_jobs", id as Id<"channels_sidebar_jobs">))!;
		const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_sidebar_job, {
			jobId: job._id,
			expectedCursor: job.cursor,
			expectedRevision: job.passRevision,
		});
		await ctx.db.patch("channels_sidebar_jobs", job._id, { scheduledId, dueAt });
	} else if (kind === "thread") {
		const job = (await ctx.db.get("channels_thread_jobs", id as Id<"channels_thread_jobs">))!;
		const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_thread_job, {
			jobId: job._id,
			expectedCursor: job.cursor,
			expectedRevision: job.passRevision,
		});
		await ctx.db.patch("channels_thread_jobs", job._id, { scheduledId, dueAt });
	} else if (kind === "delivery") {
		// Retry the exact job by _id from the by_dueAt page.
		const job = (await ctx.db.get("channels_delivery_jobs", id as Id<"channels_delivery_jobs">))!;
		const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_delivery_job, {
			jobId: job._id,
			expectedPhase: job.phase,
			expectedRevision: job.revision,
			expectedCursor: job.cursor,
		});
		await ctx.db.patch("channels_delivery_jobs", job._id, { scheduledId, dueAt });
	} else if (kind === "inbox") {
		const job = (await ctx.db.get("channels_inbox_jobs", id as Id<"channels_inbox_jobs">))!;
		const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_inbox_job, {
			jobId: job._id,
			expectedCursor: job.cursor,
		});
		await ctx.db.patch("channels_inbox_jobs", job._id, { scheduledId, dueAt });
	} else if (kind === "summary") {
		const job = (await ctx.db.get("channels_summary_jobs", id as Id<"channels_summary_jobs">))!;
		const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_summary_job, {
			jobId: job._id,
			expectedCursor: job.cursor,
			expectedPhase: job.phase,
		});
		await ctx.db.patch("channels_summary_jobs", job._id, { scheduledId, dueAt });
	} else if (kind === "access") {
		const job = (await ctx.db.get("channels_access_jobs", id as Id<"channels_access_jobs">))!;
		const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_access_job, {
			jobId: job._id,
			expectedCursor: job.cursor,
			expectedPhase: job.phase,
			expectedRevision: job.passRevision,
		});
		await ctx.db.patch("channels_access_jobs", job._id, { scheduledId, dueAt });
	} else if (kind === "member_authority") {
		const job = (await ctx.db.get("channels_member_authority_jobs", id as Id<"channels_member_authority_jobs">))!;
		const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_member_authority_job, {
			jobId: job._id,
			expectedCursor: job.cursor,
			expectedRevision: job.passRevision,
		});
		await ctx.db.patch("channels_member_authority_jobs", job._id, { scheduledId, dueAt });
	} else {
		const job = (await ctx.db.get("channels_authority_jobs", id as Id<"channels_authority_jobs">))!;
		const scheduledId = await ctx.scheduler.runAfter(0, internal.channels_notifications.drain_authority_job, {
			jobId: job._id,
			expectedCursor: job.cursor,
			expectedRevision: job.passRevision,
		});
		await ctx.db.patch("channels_authority_jobs", job._id, { scheduledId, dueAt });
	}
}

export const recover_jobs_page = internalMutation({
	args: {
		kind: job_kind_validator,
		cutoff: v.number(),
		cursor: v.union(v.string(), v.null()),
		_test_batchSize: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// by_dueAt includes interrupted delivery jobs alongside the other queues.
		const table = `channels_${args.kind}_jobs` as const;
		const page = await ctx.db
			.query(table)
			.withIndex("by_dueAt", (q) => q.lte("dueAt", args.cutoff))
			.paginate({ cursor: args.cursor, numItems: args._test_batchSize ?? BATCH_SIZE });
		for (const job of page.page) {
			const scheduled = job.scheduledId ? await ctx.db.system.get(job.scheduledId) : null;
			if (scheduled?.state.kind === "pending" || scheduled?.state.kind === "inProgress") continue;
			if (scheduled?.state.kind === "failed")
				console.error("Retrying Messages job", {
					kind: args.kind,
					jobId: job._id,
					organizationId: job.organizationId,
					// A member job covers one user in the whole organization, so it has no workspace.
					workspaceId: "workspaceId" in job ? job.workspaceId : null,
					phase: "phase" in job ? job.phase : null,
					hasCursor: job.cursor !== null,
					error: "Scheduled mutation failed",
				});
			await retry_job(ctx, args.kind, job._id);
		}
		const nextKind = page.isDone ? JOB_KINDS[JOB_KINDS.indexOf(args.kind) + 1] : args.kind;
		if (nextKind)
			await ctx.scheduler.runAfter(0, internal.channels_notifications.recover_jobs_page, {
				kind: nextKind,
				cutoff: args.cutoff,
				cursor: page.isDone ? null : page.continueCursor,
				_test_batchSize: args._test_batchSize,
			});
		return null;
	},
});

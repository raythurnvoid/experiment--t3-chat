import { v, type Infer } from "convex/values";
import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { doc } from "convex-helpers/validators";
import { Result } from "common/errors-as-values-utils.ts";
import type { Doc, Id } from "./_generated/dataModel.js";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import app_convex_schema, { channels_inbox_kind_validator } from "./schema.ts";
import { convex_error } from "../server/convex-utils.ts";
import { server_convex_get_user_fallback_to_anonymous } from "../server/server-utils.ts";
import { organizations_db_get_membership } from "./organizations_memberships_db.ts";
import { text_head } from "../shared/shared-utils.ts";
import { channels_db_get_access } from "./channels.ts";
import { access_control_db_authorize_node } from "./access_control.ts";
import { channels_LIMITS } from "../shared/channels.ts";
import { file_quotes_db_shape } from "./file_quotes.ts";
import type { files_tiptap_markdown_to_plain_text } from "../shared/files-tiptap.ts";

// Make Convex reuse the loaded module between calls. No mutable module state is allowed here.
export const experimental_reuseContext = true;

const shaped_file_reference_validator = v.union(
	v.object({ kind: v.literal("file"), fileNodeId: v.id("files_nodes"), name: v.string(), path: v.string() }),
	v.object({ kind: v.literal("unavailable") }),
);

const {
	authorWorkspaceMembershipId: _authorMembership,
	mentionWorkspaceMembershipIds: _mentionMemberships,
	...message_view_fields
} = doc(app_convex_schema, "channels_messages").fields;
export const shaped_message_validator = v.object({
	message: v.object(message_view_fields),
	authorName: v.string(),
	mentionNames: v.array(v.string()),
	fileMentions: v.array(shaped_file_reference_validator),
	attachments: v.array(
		v.union(
			shaped_file_reference_validator,
			v.object({
				kind: v.literal("upload"),
				uploadId: v.id("channels_uploads"),
				name: v.string(),
				contentType: v.string(),
				size: v.number(),
			}),
		),
	),
	replyPreview: v.union(
		v.null(),
		v.object({
			authorName: v.string(),
			excerpt: v.string(),
			targetDeleted: v.boolean(),
			targetThreadRootId: v.union(v.id("channels_messages"), v.null()),
		}),
	),
	thread: v.union(doc(app_convex_schema, "channels_threads"), v.null()),
});

export async function get_context(ctx: QueryCtx | MutationCtx, membershipId: Id<"organizations_workspaces_users">) {
	const userAuth = await server_convex_get_user_fallback_to_anonymous(ctx);
	if (!userAuth) return Result({ _nay: { message: "Unauthenticated" } });
	const user = await ctx.db.get("users", userAuth.id);
	if (!user || user.deletedAt != null) return Result({ _nay: { message: "Unauthenticated" } });
	const membership = await organizations_db_get_membership(ctx, {
		membershipId,
		userId: userAuth.id,
	});
	if (!membership) return Result({ _nay: { message: "Not found" } });
	return Result({ _yay: { userAuth, membership } });
}

export async function get_name(ctx: QueryCtx | MutationCtx, userId: Id<"users">) {
	const user = await ctx.db.get("users", userId);
	if (!user || user.deletedAt != null) return "Deleted user";
	const profile = user.anagraphic ? await ctx.db.get("users_anagraphics", user.anagraphic) : null;
	return profile?.displayName ?? "User";
}

export async function get_thread(ctx: QueryCtx | MutationCtx, rootMessageId: Id<"channels_messages">) {
	return ctx.db
		.query("channels_threads")
		.withIndex("by_rootMessage", (q) => q.eq("rootMessageId", rootMessageId))
		.unique();
}

export async function shape_file_mentions(
	ctx: QueryCtx | MutationCtx,
	args: { membership: Doc<"organizations_workspaces_users">; fileMentionIds: readonly Id<"files_nodes">[] },
) {
	return await Promise.all(
		args.fileMentionIds.map(async (fileNodeId) => {
			const read = await access_control_db_authorize_node(ctx, {
				membership: args.membership,
				userAuth: { id: args.membership.userId },
				nodeId: fileNodeId,
				permission: "content.read",
			});
			return read._nay || read._yay.fileNode.archiveOperationId !== null
				? { kind: "unavailable" as const }
				: { kind: "file" as const, fileNodeId, name: read._yay.fileNode.name, path: read._yay.fileNode.path };
		}),
	);
}

export async function channels_messages_db_is_visible(
	ctx: QueryCtx | MutationCtx,
	message: Doc<"channels_messages">,
	userId: Id<"users">,
) {
	const thread = await get_thread(ctx, message.threadRootId ?? message._id);
	if (thread?.anchor && thread.anchor.confirmedAt === null && message.authorUserId !== userId) return false;
	return message.deletedAt === null || (message.threadRootId === null && (thread?.replyCount ?? 0) > 0);
}

export async function get_message_context(
	ctx: QueryCtx | MutationCtx,
	args: {
		userAuth: { id: Id<"users"> };
		membership: Doc<"organizations_workspaces_users">;
		messageId: Id<"channels_messages">;
	},
) {
	const message = await ctx.db.get("channels_messages", args.messageId);
	if (!message) return Result({ _nay: { message: "Not found" } });
	const channel = await ctx.db.get("channels", message.channelId);
	if (!channel) return Result({ _nay: { message: "Not found" } });
	const access = await channels_db_get_access(ctx, { ...args, channel });
	if (access._nay) return access;
	if (!(await channels_messages_db_is_visible(ctx, message, args.userAuth.id)))
		return Result({ _nay: { message: "Not found" } });
	const thread = await get_thread(ctx, message.threadRootId ?? message._id);
	return Result({ _yay: { message, channel, access: access._yay, thread } });
}

export async function channels_inbox_db_has_unread_replies(
	ctx: QueryCtx,
	rootMessageId: Id<"channels_messages">,
	follower: Doc<"channels_thread_followers"> | null,
) {
	const cursor = Math.max(
		follower?.readReplySequence ?? 0,
		follower?.following ? follower.deliveryAfterReplySequence : 0,
	);
	// by_threadRoot_listed_threadSequence skips deleted replies without walking gaps.
	return !!(await ctx.db
		.query("channels_messages")
		.withIndex("by_threadRoot_listed_threadSequence", (q) =>
			q.eq("threadRootId", rootMessageId).eq("listed", true).gt("threadSequence", cursor),
		)
		.first());
}

export async function inbox_unread(ctx: QueryCtx, item: Doc<"channels_inbox">) {
	const read = await ctx.db
		.query("channels_read_states")
		.withIndex("by_workspaceMembership_channel", (q) =>
			q.eq("workspaceMembershipId", item.workspaceMembershipId).eq("channelId", item.channelId),
		)
		.unique();
	if (item.postSequence !== null) return item.postSequence > (read?.readSequence ?? 0);
	const thread = item.threadRootId ? await get_thread(ctx, item.threadRootId) : null;
	const follower = thread
		? await ctx.db
				.query("channels_thread_followers")
				.withIndex("by_workspaceMembership_thread", (q) =>
					q.eq("workspaceMembershipId", item.workspaceMembershipId).eq("threadId", thread._id),
				)
				.unique()
		: null;
	const mainUnread = item.mainSequence !== null && item.mainSequence > (read?.readSequence ?? 0);
	const threadUnread =
		item.threadSequence === 0
			? (follower?.pendingRootMention ?? false)
			: item.threadSequence !== null && item.threadSequence > (follower?.readReplySequence ?? 0);
	return item.threadSequence === 0
		? threadUnread
		: item.threadSequence === null
			? mainUnread
			: item.mainSequence === null
				? threadUnread
				: mainUnread && threadUnread;
}

type GetPlainText = (
	ctx: QueryCtx,
	message: Doc<"channels_messages">,
	membership: Doc<"organizations_workspaces_users">,
) => Promise<ReturnType<typeof files_tiptap_markdown_to_plain_text>>;

export async function channels_inbox_db_shape_message(
	ctx: QueryCtx,
	args: {
		message: Doc<"channels_messages">;
		userAuth: { id: Id<"users"> };
		membership: Doc<"organizations_workspaces_users">;
	},
	getPlainText?: GetPlainText,
) {
	const { message } = args;
	if (!(await channels_messages_db_is_visible(ctx, message, args.userAuth.id))) return null;
	const attachments: Infer<typeof shaped_message_validator.fields.attachments> = [];
	for (const attachment of message.attachments) {
		if (attachment.kind === "upload") {
			const upload = await ctx.db.get("channels_uploads", attachment.uploadId);
			const asset = upload ? await ctx.db.get("files_r2_assets", upload.assetId) : null;
			attachments.push(
				upload &&
					upload.messageId === message._id &&
					upload.channelId === message.channelId &&
					upload.organizationId === message.organizationId &&
					upload.workspaceId === message.workspaceId &&
					asset?.kind === "channel_upload" &&
					asset.r2Key !== undefined &&
					message.deletedAt === null
					? {
							kind: "upload",
							uploadId: upload._id,
							name: upload.name,
							contentType: upload.contentType,
							size: asset.size,
						}
					: { kind: "unavailable" },
			);
			continue;
		}
		const read = await access_control_db_authorize_node(ctx, {
			...args,
			nodeId: attachment.fileNodeId,
			permission: "content.read",
		});
		attachments.push(
			read._nay || read._yay.fileNode.archiveOperationId !== null
				? { kind: "unavailable" }
				: {
						kind: "file",
						fileNodeId: attachment.fileNodeId,
						name: read._yay.fileNode.name,
						path: read._yay.fileNode.path,
					},
		);
	}
	let replyPreview: {
		authorName: string;
		excerpt: string;
		targetDeleted: boolean;
		targetThreadRootId: Id<"channels_messages"> | null;
	} | null = null;
	if (message.replyTo && getPlainText) {
		const target = await ctx.db.get("channels_messages", message.replyTo.messageId);
		if (target && target.channelId === message.channelId) {
			const plain = target.deletedAt === null ? await getPlainText(ctx, target, args.membership) : null;
			const quote = message.replyTo.quote;
			replyPreview = {
				authorName: await get_name(ctx, target.authorUserId),
				excerpt: plain?._yay ? (quote && plain._yay.includes(quote) ? quote : text_head(plain._yay, 140)) : "",
				targetDeleted: target.deletedAt !== null,
				targetThreadRootId: target.threadRootId,
			};
		}
	}
	// Raw attachment ids and stale inline quotes must not bypass the shaped fields.
	const {
		authorWorkspaceMembershipId: _authorMembership,
		mentionWorkspaceMembershipIds: _mentionMemberships,
		...visibleMessage
	} = message;
	return {
		message: {
			...visibleMessage,
			fileMentionIds: [],
			fileQuotes: await file_quotes_db_shape(ctx, { membership: args.membership, quotes: message.fileQuotes }),
			attachments: [],
			replyTo: message.replyTo
				? {
						...message.replyTo,
						quote: replyPreview?.targetDeleted
							? null
							: replyPreview?.excerpt === message.replyTo.quote
								? message.replyTo.quote
								: null,
					}
				: null,
		},
		authorName: await get_name(ctx, message.authorUserId),
		mentionNames: await Promise.all(message.mentionUserIds.map((userId) => get_name(ctx, userId))),
		fileMentions: await shape_file_mentions(ctx, {
			membership: args.membership,
			fileMentionIds: message.fileMentionIds,
		}),
		attachments,
		replyPreview,
		thread: message.threadRootId === null ? await get_thread(ctx, message._id) : null,
	};
}

export function channels_inbox_query(getPlainText?: GetPlainText) {
	return query({
		args: {
			membershipId: v.id("organizations_workspaces_users"),
			paginationOpts: paginationOptsValidator,
		},
		returns: paginationResultValidator(
			v.union(
				v.object({
					state: v.literal("readable"),
					item: v.object({
						_id: v.id("channels_inbox"),
						channelId: v.id("channels"),
						messageId: v.id("channels_messages"),
						kind: channels_inbox_kind_validator,
						createdAt: v.number(),
						mainSequence: v.union(v.number(), v.null()),
						threadRootId: v.union(v.id("channels_messages"), v.null()),
						threadSequence: v.union(v.number(), v.null()),
					}),
					message: shaped_message_validator,
					unread: v.boolean(),
				}),
				v.object({
					state: v.literal("locked"),
					inboxId: v.id("channels_inbox"),
					kind: channels_inbox_kind_validator,
				}),
				v.object({
					state: v.literal("unavailable"),
					inboxId: v.id("channels_inbox"),
					kind: channels_inbox_kind_validator,
				}),
			),
		),
		handler: async (ctx, args) => {
			const context = await get_context(ctx, args.membershipId);
			if (context._nay) {
				if (context._nay.message === "Unauthenticated") throw convex_error({ message: "Unauthenticated" });
				return { page: [], isDone: true, continueCursor: "" };
			}
			const { membership } = context._yay;
			const rows = await ctx.db
				.query("channels_inbox")
				.withIndex("by_workspaceMembership_createdAt", (q) => q.eq("workspaceMembershipId", membership._id))
				.order("desc")
				.paginate({
					...args.paginationOpts,
					numItems: Math.min(channels_LIMITS.page, args.paginationOpts.numItems),
					maximumRowsRead: channels_LIMITS.page,
					maximumBytesRead: channels_LIMITS.pageBytes,
				});
			const page = [];
			for (const item of rows.page) {
				const channel = await ctx.db.get("channels", item.channelId);
				if (!channel) {
					page.push({ state: "unavailable" as const, inboxId: item._id, kind: item.kind });
					continue;
				}
				const access = await channels_db_get_access(ctx, { ...context._yay, channel });
				if (access._nay) {
					page.push({ state: "locked" as const, inboxId: item._id, kind: item.kind });
					continue;
				}
				const target = await get_message_context(ctx, {
					...context._yay,
					messageId: item.messageId,
				});
				if (item.retired || target._nay || target._yay.message.deletedAt !== null) {
					page.push({ state: "unavailable" as const, inboxId: item._id, kind: item.kind });
					continue;
				}
				const message = await channels_inbox_db_shape_message(
					ctx,
					{ ...context._yay, message: target._yay.message },
					getPlainText,
				);
				if (!message) {
					page.push({ state: "unavailable" as const, inboxId: item._id, kind: item.kind });
					continue;
				}
				page.push({
					state: "readable" as const,
					item: {
						_id: item._id,
						channelId: item.channelId,
						messageId: item.messageId,
						kind: item.kind,
						createdAt: item.createdAt,
						mainSequence: item.mainSequence,
						threadRootId: item.threadRootId,
						threadSequence: item.threadSequence,
					},
					message,
					unread: await inbox_unread(ctx, item),
				});
			}
			return { ...rows, page };
		},
	});
}

// Feed cards render the message body, attachments and mentions. Only the full message view shows reply previews.
export const list_my_inbox = channels_inbox_query();

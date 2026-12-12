import { memo } from "react";
import { Bell, BellOff, Check, Plus } from "lucide-react";
import { toast } from "sonner";
import { MyIconButton } from "@/components/my-icon-button.tsx";
import {
	MyMenu,
	MyMenuItem,
	MyMenuItemSubMenuIndicator,
	MyMenuPopover,
	MyMenuRadioItem,
	MyMenuTrigger,
} from "@/components/my-menu.tsx";
import {
	app_convex,
	app_convex_api,
	type app_convex_Doc,
	type app_convex_FunctionReturnType,
} from "@/lib/app-convex-client.ts";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { useFn } from "@/hooks/utils-hooks.ts";

export const ChannelsNotifications = memo(function ChannelsNotifications(props: {
	channel: app_convex_Doc<"channels">;
	member: NonNullable<app_convex_FunctionReturnType<typeof app_convex_api.channels.get_channel_state>>["member"];
	submenu?: boolean;
}) {
	const { channel, member, submenu } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const file = channel.kind === "file";
	const change = useFn(async (action: "join" | "leave" | "mute" | "unmute" | "all" | "mentions") => {
		const args = { membershipId, channelId: channel._id };
		try {
			const result =
				action === "join" || action === "leave"
					? await app_convex.mutation(
							action === "join" ? app_convex_api.channels.join_channel : app_convex_api.channels.leave_channel,
							args,
						)
					: action === "mute" || action === "unmute"
						? await app_convex.mutation(app_convex_api.channels.set_channel_muted, {
								...args,
								muted: action === "mute",
							})
						: await app_convex.mutation(app_convex_api.channels.set_channel_notify, { ...args, notify: action });
			if (result._nay) toast.error(result._nay.message);
		} catch (error) {
			console.error("[ChannelsNotifications] Cannot change notifications", { action, error });
			if (action === "join" || action === "leave")
				toast.error(`Couldn't ${action} ${file ? "file comments" : "this channel"}. Try again.`);
			else if (action === "mute" || action === "unmute")
				toast.error(`Couldn't ${action} this conversation. Try again.`);
			else
				toast.error(
					`Couldn't update notifications for this ${file ? "file" : channel.kind === "direct" ? "conversation" : "channel"}. Try again.`,
				);
		}
	});
	if (!member) {
		if (!file && (channel.kind !== "public" || channel.archived)) return null;
		return (
			<MyIconButton
				variant="ghost"
				tooltip={file ? "Join file comments" : "Join channel"}
				onClick={() => change("join")}
			>
				<Plus />
			</MyIconButton>
		);
	}
	const icon = member.muted ? <BellOff /> : <Bell />;
	return (
		<MyMenu>
			<MyMenuTrigger>
				{submenu ? (
					<MyMenuItem>
						{icon} Notifications <MyMenuItemSubMenuIndicator />
					</MyMenuItem>
				) : (
					<MyIconButton variant="ghost" tooltip="Notifications">
						{icon}
					</MyIconButton>
				)}
			</MyMenuTrigger>
			<MyMenuPopover aria-label="Notifications">
				{(channel.kind !== "direct" || channel.participantUserIds.length !== 2) && (
					<>
						<MyMenuRadioItem checked={member.notify === "all"} onClick={() => change("all")}>
							All new posts {member.notify === "all" && <Check size={16} />}
						</MyMenuRadioItem>
						<MyMenuRadioItem checked={member.notify === "mentions"} onClick={() => change("mentions")}>
							Just mentions {member.notify === "mentions" && <Check size={16} />}
						</MyMenuRadioItem>
					</>
				)}
				<MyMenuItem onClick={() => change(member.muted ? "unmute" : "mute")}>
					{member.muted ? "Unmute" : "Mute and hide"}
				</MyMenuItem>
				{!member.muted && <p>Mentions and direct messages still show a badge.</p>}
				{file && !submenu && <MyMenuItem onClick={() => change("leave")}>Leave file comments</MyMenuItem>}
			</MyMenuPopover>
		</MyMenu>
	);
});

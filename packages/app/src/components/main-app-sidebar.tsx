import "./main-app-sidebar.css";

import { memo } from "react";
import type { Ref } from "react";
import type { LucideIcon } from "lucide-react";
import {
	FileText,
	Film,
	GalleryVerticalEnd,
	Globe,
	Image,
	Images,
	KeyRound,
	Mail,
	MessageSquare,
	MessagesSquare,
	Monitor,
	Moon,
	PanelLeftClose,
	PanelLeftOpen,
	Puzzle,
	Server,
	ShieldCheck,
	Sun,
	UserRoundCog,
	Users,
} from "lucide-react";
import { Link, useRouterState, type RegisteredRouter } from "@tanstack/react-router";
import { useQuery } from "convex/react";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { AppChannelsProvider } from "@/lib/app-channels-context.tsx";
import { app_convex_api } from "@/lib/app-convex-client.ts";
import {
	url_path_api_keys,
	url_path_browser,
	url_path_chat,
	url_path_files,
	url_path_mcp_servers,
	url_path_messages,
	url_path_plugin_page,
	url_path_plugins,
	url_path_roles,
	url_path_service_accounts,
	url_path_users,
} from "@/lib/urls.ts";

import { cn, compute_fallback_user_name } from "@/lib/utils.ts";
import type { AppClassName } from "@/lib/dom-utils.ts";
import { useFn } from "@/hooks/utils-hooks.ts";
import { useAppLocalStorageStateValue } from "@/lib/storage.ts";
import { AppHotkeysProvider } from "@/components/app-hotkeys.tsx";
import { app_presence_GLOBAL_ROOM_ID } from "../../shared/shared-presence-constants.ts";
import { plugins_PAGE_NAV_ICON_NAMES } from "../../shared/plugins.ts";
import { app_presence_set_enabled, usePresence, usePresenceEnabled, usePresenceList } from "@/hooks/presence-hooks.ts";
import { useThemeContext } from "@/components/theme-provider.tsx";
import { AppAuthProvider } from "@/components/app-auth.tsx";
import { Logo } from "@/components/logo.tsx";
import { MainAppSidebarAccountControl } from "@/components/main-app-sidebar-account-control.tsx";
import { MyAvatar, MyAvatarFallback, MyAvatarImage } from "@/components/my-avatar.tsx";
import { MyButton } from "@/components/my-button.tsx";
import { MyIconButton, MyIconButtonIcon } from "@/components/my-icon-button.tsx";
import { MyHoverCard, MyHoverCardArrow, MyHoverCardContent } from "@/components/my-hovercard.tsx";
import {
	MySidebar,
	MySidebarFooter,
	MySidebarHeader,
	MySidebarHovercardAction,
	MySidebarList,
	MySidebarListItem,
	MySidebarListItemIcon,
	MySidebarPrimaryAction,
	MySidebarScrollableArea,
	MySidebarSection,
	MySidebarListItemPrimaryAction,
	MySidebarListItemPrimaryActionLink,
	MySidebarListItemTitle,
	type MySidebar_Props,
} from "@/components/my-sidebar.tsx";

// #region theme toggle item
type ThemeToggleMenuItem_Props = {
	tooltip?: string;
};

const ThemeToggleMenuItem = memo(function ThemeToggleMenuItem(props: ThemeToggleMenuItem_Props) {
	const { tooltip } = props;

	const { mode, resolved_theme, set_mode } = useThemeContext();

	const get_theme_icon = () => {
		if (mode === "system") {
			return <Monitor />;
		}
		return resolved_theme === "dark" ? <Moon /> : <Sun />;
	};

	const handleCycleTheme = useFn(() => {
		switch (mode) {
			case "light":
				set_mode("dark");
				break;
			case "dark":
				set_mode("system");
				break;
			case "system":
				set_mode("light");
				break;
			default:
				set_mode("system");
		}
	});

	// Reuse the MainAppSidebarItem DOM/class contract so the collapsed icon-size
	// rule (`.MainAppSidebarItem-trigger > .MySidebarListItemIcon { font-size: 24px }`)
	// applies to the theme toggle too.
	return (
		<MySidebarListItem className={"MainAppSidebarItem" satisfies MainAppSidebarItem_ClassNames}>
			<MySidebarListItemPrimaryAction
				variant="button"
				className={"MainAppSidebarItem-trigger" satisfies MainAppSidebarItem_ClassNames}
				tooltip={tooltip}
				tooltipPlacement={tooltip ? "right" : undefined}
				onClick={handleCycleTheme}
			>
				<MySidebarListItemIcon>{get_theme_icon()}</MySidebarListItemIcon>
				<MySidebarListItemTitle className={"MainAppSidebarItem-title" satisfies MainAppSidebarItem_ClassNames}>
					Theme
				</MySidebarListItemTitle>
			</MySidebarListItemPrimaryAction>
		</MySidebarListItem>
	);
});
// #endregion theme toggle item

// #region profile section
type MainAppSidebarProfileSection_ClassNames = "MainAppSidebarProfileSection";

const ProfileSection = memo(function ProfileSection() {
	return (
		<div className={"MainAppSidebarProfileSection" satisfies MainAppSidebarProfileSection_ClassNames}>
			<MainAppSidebarAccountControl />
		</div>
	);
});
// #endregion profile section

// #region item
type MainAppSidebarItem_ClassNames =
	| "MainAppSidebarItem"
	| "MainAppSidebarItem-trigger"
	| "MainAppSidebarItem-title"
	| "MainAppSidebarItem-unread";
type MainAppSidebarItem_CustomAttributes = {
	"data-unread": string | undefined;
	"data-messages-status": string | undefined;
};

type MainAppSidebarItem_Props = {
	to: string;
	label: string;
	icon: LucideIcon;
	tooltip?: string;
	unread?: boolean;
	messagesStatus?: string;
	/** Subpaths matching this do not make the item active — used when a descendant route has its own nav item. */
	subpathExcludePattern?: RegExp;
};

const MainAppSidebarItem = memo(function MainAppSidebarItem(props: MainAppSidebarItem_Props) {
	const { to, label, icon: Icon, tooltip, unread, messagesStatus, subpathExcludePattern } = props;

	const pathname = useRouterState<RegisteredRouter, string>({
		select: (state) => state.location.pathname,
	});

	const isActive =
		to === "/"
			? pathname === "/"
			: pathname === to ||
				// Only test the part of the path after `to`: org/workspace names may legitimately
				// contain the excluded pattern themselves.
				(pathname.startsWith(`${to}/`) &&
					!(subpathExcludePattern && subpathExcludePattern.test(pathname.slice(to.length))));

	return (
		<MySidebarListItem className={"MainAppSidebarItem" satisfies MainAppSidebarItem_ClassNames}>
			<MySidebarListItemPrimaryActionLink
				variant="button"
				to={to}
				className={"MainAppSidebarItem-trigger" satisfies MainAppSidebarItem_ClassNames}
				data-selected={isActive ? "true" : undefined}
				{...({
					"data-unread": unread === undefined ? undefined : String(unread),
					"data-messages-status": messagesStatus,
				} satisfies MainAppSidebarItem_CustomAttributes)}
				tooltip={tooltip}
				aria-label={label}
				tooltipPlacement={tooltip ? "right" : undefined}
			>
				<MySidebarListItemIcon>
					<Icon />
				</MySidebarListItemIcon>
				<MySidebarListItemTitle className={"MainAppSidebarItem-title" satisfies MainAppSidebarItem_ClassNames}>
					{label}
				</MySidebarListItemTitle>
				{unread && (
					<span className={"MainAppSidebarItem-unread" satisfies MainAppSidebarItem_ClassNames} title="Unread mentions">
						•
					</span>
				)}
			</MySidebarListItemPrimaryActionLink>
		</MySidebarListItem>
	);
});
// #endregion item

// #region presence users
type MainAppSidebarPresenceUsers_ClassNames =
	| "MainAppSidebarPresenceUsers-list"
	| "MainAppSidebarPresenceUsers-item"
	| "MainAppSidebarPresenceUsers-item-label";

type MainAppSidebarPresenceUsers_User = {
	userId: string;
	anagraphic: { avatarUrl?: string; displayName: string };
};

type MainAppSidebarPresenceUsers_Props = {
	users: MainAppSidebarPresenceUsers_User[];
};

const MainAppSidebarPresenceUsers = memo(function MainAppSidebarPresenceUsers(
	props: MainAppSidebarPresenceUsers_Props,
) {
	const { users } = props;

	return (
		<div className={cn("MainAppSidebarPresenceUsers-list" satisfies MainAppSidebarPresenceUsers_ClassNames)}>
			{users.map((user) => (
				<div
					key={user.userId}
					className={cn("MainAppSidebarPresenceUsers-item" satisfies MainAppSidebarPresenceUsers_ClassNames)}
				>
					<MyAvatar size="24px">
						<MyAvatarImage src={user.anagraphic.avatarUrl} alt={user.anagraphic.displayName} />
						<MyAvatarFallback>{compute_fallback_user_name(user.userId)}</MyAvatarFallback>
					</MyAvatar>
					<span
						className={cn("MainAppSidebarPresenceUsers-item-label" satisfies MainAppSidebarPresenceUsers_ClassNames)}
					>
						{user.anagraphic.displayName}
					</span>
				</div>
			))}
		</div>
	);
});
// #endregion presence users

// #region presence control
type MainAppSidebarPresenceControl_ClassNames =
	| "MainAppSidebarPresenceControl"
	| "MainAppSidebarPresenceControl-state-disabled"
	| "MainAppSidebarPresenceControl-state-enabled"
	| "MainAppSidebarPresenceControl-primary-action"
	| "MainAppSidebarPresenceControl-primary-action-content"
	| "MainAppSidebarPresenceControl-online-label"
	| "MainAppSidebarPresenceControl-actions"
	| "MainAppSidebarPresenceControl-actions-online-count"
	| "MainAppSidebarPresenceControl-disable"
	| "MainAppSidebarPresenceControl-hovercard";

type MainAppSidebarPresenceControl_Props = {
	sidebarCollapsed: boolean;
};

const MainAppSidebarPresenceControl = memo(function MainAppSidebarPresenceControl(
	props: MainAppSidebarPresenceControl_Props,
) {
	const { sidebarCollapsed } = props;

	const authenticated = AppAuthProvider.useAuthenticated();
	const presenceEnabled = usePresenceEnabled();
	const presence = usePresence({
		roomId: app_presence_GLOBAL_ROOM_ID,
		userId: authenticated.userId,
		disconnectOnDocumentHidden: false,
	});
	const presenceList = usePresenceList({
		roomToken: presence.roomToken,
		userId: authenticated.userId,
	});

	const onlineUsers = (presenceList?.users ?? []).filter((user) => user.online !== false);
	const onlineCount = onlineUsers.length;

	const handleEnable = useFn(() => {
		app_presence_set_enabled(true);
	});
	const handleDisable = useFn(() => {
		app_presence_set_enabled(false);
	});

	const disableButton = (
		<MyButton
			variant="ghost-highlightable"
			className={cn("MainAppSidebarPresenceControl-disable" satisfies MainAppSidebarPresenceControl_ClassNames)}
			onClick={handleDisable}
		>
			Disable
		</MyButton>
	);

	return (
		<div
			className={cn(
				"MainAppSidebarPresenceControl" satisfies MainAppSidebarPresenceControl_ClassNames,
				presenceEnabled
					? ("MainAppSidebarPresenceControl-state-enabled" satisfies MainAppSidebarPresenceControl_ClassNames)
					: ("MainAppSidebarPresenceControl-state-disabled" satisfies MainAppSidebarPresenceControl_ClassNames),
			)}
		>
			{presenceEnabled ? (
				<MyHoverCard showTimeout={0} placement="right-start">
					<MySidebarHovercardAction
						variant="button"
						className={cn(
							"MainAppSidebarPresenceControl-primary-action" satisfies MainAppSidebarPresenceControl_ClassNames,
						)}
						aria-label={`Show details about ${onlineCount} online users`}
					>
						<div
							className={cn(
								"MainAppSidebarPresenceControl-primary-action-content" satisfies MainAppSidebarPresenceControl_ClassNames,
							)}
						>
							<MySidebarListItemIcon>
								<Users />
							</MySidebarListItemIcon>
							<MySidebarListItemTitle
								className={cn(
									"MainAppSidebarPresenceControl-online-label" satisfies MainAppSidebarPresenceControl_ClassNames,
								)}
							>
								{onlineCount} Online
							</MySidebarListItemTitle>
						</div>
					</MySidebarHovercardAction>
					<MyHoverCardContent
						gutter={4}
						aria-label="Presence: online users and options"
						className={cn("MainAppSidebarPresenceControl-hovercard" satisfies MainAppSidebarPresenceControl_ClassNames)}
					>
						<MyHoverCardArrow />
						<div
							hidden={!sidebarCollapsed}
							className={cn("MainAppSidebarPresenceControl-actions" satisfies MainAppSidebarPresenceControl_ClassNames)}
						>
							<span
								className={cn(
									"MainAppSidebarPresenceControl-actions-online-count" satisfies MainAppSidebarPresenceControl_ClassNames,
								)}
							>
								{onlineCount} Online
							</span>
							{disableButton}
						</div>
						<MainAppSidebarPresenceUsers users={onlineUsers} />
					</MyHoverCardContent>
					<div
						hidden={sidebarCollapsed}
						className={cn("MainAppSidebarPresenceControl-actions" satisfies MainAppSidebarPresenceControl_ClassNames)}
					>
						{disableButton}
					</div>
				</MyHoverCard>
			) : (
				<MySidebarPrimaryAction
					variant="button"
					onClick={handleEnable}
					className={"MainAppSidebarPresenceControl-primary-action" satisfies MainAppSidebarPresenceControl_ClassNames}
					tooltip={sidebarCollapsed ? "Enable presence" : undefined}
					tooltipPlacement={sidebarCollapsed ? "right" : undefined}
				>
					<MySidebarListItemIcon>
						<Users />
					</MySidebarListItemIcon>
					<MySidebarListItemTitle>Enable presence</MySidebarListItemTitle>
				</MySidebarPrimaryAction>
			)}
		</div>
	);
});
// #endregion presence control

// #region presence section
type MainAppSidebarPresenceSection_ClassNames = "MainAppSidebarPresenceSection";

type MainAppSidebarPresenceSection_Props = {
	sidebarCollapsed: boolean;
};

const MainAppSidebarPresenceSection = memo(function MainAppSidebarPresenceSection(
	props: MainAppSidebarPresenceSection_Props,
) {
	const { sidebarCollapsed } = props;

	return (
		<MySidebarSection
			aria-label="Presence"
			className={"MainAppSidebarPresenceSection" satisfies MainAppSidebarPresenceSection_ClassNames}
		>
			<MainAppSidebarPresenceControl sidebarCollapsed={sidebarCollapsed} />
		</MySidebarSection>
	);
});
// #endregion presence section

// #region root
type MainAppSidebar_ClassNames =
	| "MainAppSidebar"
	| "MainAppSidebar-state-collapsed"
	| "MainAppSidebar-header"
	| "MainAppSidebar-header-width-toggle"
	| "MainAppSidebar-logo-section"
	| "MainAppSidebar-logo-link"
	| "MainAppSidebar-logo"
	| "MainAppSidebar-nav-list"
	| "MainAppSidebarPresenceSection"
	| "MainAppSidebar-footer"
	| "MainAppSidebar-footer-menu";

type MainAppSidebar_Props = {
	ref?: Ref<HTMLDivElement>;
	id?: string;
	className?: string;
};

// Plugin nav items may only use these lucide icons; anything else (or null) falls back to
// Puzzle. `satisfies` keeps this in exact sync with the SDK-documented name list.
const PLUGIN_PAGE_NAV_ICONS: Record<string, LucideIcon> = {
	images: Images,
	image: Image,
	film: Film,
	"gallery-vertical-end": GalleryVerticalEnd,
	mail: Mail,
} satisfies Record<(typeof plugins_PAGE_NAV_ICON_NAMES)[number], LucideIcon>;

// Plugin pages have their own nav items, so they must not make the Plugins item active.
const PLUGIN_PAGE_SUBPATH_REGEX = /\/pages\//;

export const MainAppSidebar = memo(function MainAppSidebar(props: MainAppSidebar_Props) {
	const { ref, id, className } = props;

	const { membershipId, organizationId, organizationName, workspaceId, workspaceName } = AppTenantProvider.useContext();
	const { inboxUnreadCount, status: messagesStatus } = AppChannelsProvider.useContext();
	const organizationList = useQuery(app_convex_api.organizations_directory.list);
	const pluginPages = useQuery(app_convex_api.plugins_ui_installed.list_ui_pages, { membershipId });
	const organization = organizationList?.organizations.find((organization) => organization._id === organizationId);
	const showUsersNavigation = organization?.default === false;
	const workspacePermissions = organizationList?.workspaceIdsPermissionsDict[workspaceId];
	const canUseBrowser =
		workspacePermissions === "all" || workspacePermissions?.includes("workspace.browser.use") === true;
	// The query also checks the feature flag. Free plans still see the item, so they can find the feature.
	const webBrowserAvailable = useQuery(
		app_convex_api.files_browser_availability.web_browser_available,
		canUseBrowser ? { membershipId } : "skip",
	);
	// A saved remote connection keeps Disconnect reachable after access or the flag changes.
	const remoteBrowserAvailable = useQuery(app_convex_api.files_browser_availability.remote_browser_available, {
		membershipId,
	});
	// Ask for every member, not only those with `workspace.mcp.use`: the query checks that permission
	// itself (`canUse`). A member who lost it but still has a saved server or sign-in
	// (`hasSavedData`) must reach the page to delete them.
	const mcpAvailable = useQuery(app_convex_api.plugins_mcp.mcp_available, { membershipId });

	const chatPath = url_path_chat({ organizationName, workspaceName });
	const messagesPath = url_path_messages({ organizationName, workspaceName });
	const filesPath = url_path_files({ organizationName, workspaceName });
	const browserPath = url_path_browser({ organizationName, workspaceName });
	const apiKeysPath = url_path_api_keys({ organizationName, workspaceName });
	const serviceAccountsPath = url_path_service_accounts({ organizationName, workspaceName });
	const usersPath = url_path_users({ organizationName, workspaceName });
	const rolesPath = url_path_roles({ organizationName, workspaceName });
	const pluginsPath = url_path_plugins({ organizationName, workspaceName });
	const mcpServersPath = url_path_mcp_servers({ organizationName, workspaceName });

	const [isOpen, setIsOpen] = useAppLocalStorageStateValue("app_state::sidebar::main_app_open");
	const [mainAppSidebarCollapsed, setMainAppSidebarCollapsed] = useAppLocalStorageStateValue(
		"app_state::sidebar::main_app_collapsed",
	);

	const sidebarState: MySidebar_Props["state"] = !isOpen ? "closed" : "expanded";

	const handleSidebarWidthToggleClick = useFn(() => {
		setMainAppSidebarCollapsed((value) => !value);
	});

	AppHotkeysProvider.useHotkey({
		hotkey: "Mod+B",
		callback: useFn(() => {
			setIsOpen((value) => !value);
		}),
	});

	return (
		<MySidebar
			ref={ref}
			id={id}
			className={cn(
				"MainAppSidebar" satisfies MainAppSidebar_ClassNames,
				"app-marble" satisfies AppClassName,
				mainAppSidebarCollapsed && ("MainAppSidebar-state-collapsed" satisfies MainAppSidebar_ClassNames),
				className,
			)}
			state={sidebarState}
			inert={sidebarState === "closed" ? true : undefined}
			aria-hidden={sidebarState === "closed" ? true : undefined}
			aria-label="Main"
		>
			<MySidebarHeader className={"MainAppSidebar-header" satisfies MainAppSidebar_ClassNames}>
				<MyIconButton
					className={cn("MainAppSidebar-header-width-toggle" satisfies MainAppSidebar_ClassNames)}
					variant="ghost-highlightable"
					tooltip={mainAppSidebarCollapsed ? "Expand sidebar" : "Minimize sidebar"}
					onClick={handleSidebarWidthToggleClick}
				>
					<MyIconButtonIcon>{mainAppSidebarCollapsed ? <PanelLeftOpen /> : <PanelLeftClose />}</MyIconButtonIcon>
				</MyIconButton>
			</MySidebarHeader>

			<div className={"MainAppSidebar-logo-section" satisfies MainAppSidebar_ClassNames}>
				<Link to="/" className={"MainAppSidebar-logo-link" satisfies MainAppSidebar_ClassNames}>
					<Logo className={"MainAppSidebar-logo" satisfies MainAppSidebar_ClassNames} />
				</Link>
			</div>

			<MainAppSidebarPresenceSection sidebarCollapsed={mainAppSidebarCollapsed} />

			<MySidebarScrollableArea>
				<MySidebarList
					className={"MainAppSidebar-nav-list" satisfies MainAppSidebar_ClassNames}
					aria-label="Main navigation"
				>
					<MainAppSidebarItem
						to={chatPath}
						label="Chat"
						icon={MessageSquare}
						tooltip={mainAppSidebarCollapsed ? "AI Chat" : undefined}
					/>
					<MainAppSidebarItem
						to={messagesPath}
						label={messagesStatus === "updating" ? "Messages Updating…" : "Messages"}
						icon={MessagesSquare}
						tooltip={
							messagesStatus === "delayed"
								? "Messages · Counts may be delayed"
								: mainAppSidebarCollapsed
									? messagesStatus === "updating"
										? "Messages Updating…"
										: "Messages"
									: undefined
						}
						unread={inboxUnreadCount !== null && inboxUnreadCount > 0}
						messagesStatus={messagesStatus}
					/>
					<MainAppSidebarItem
						to={filesPath}
						label="Files"
						icon={FileText}
						tooltip={mainAppSidebarCollapsed ? "Files" : undefined}
					/>
					{(canUseBrowser && webBrowserAvailable?.enabled) ||
					remoteBrowserAvailable?.enabled ||
					remoteBrowserAvailable?.hasSavedConnection ? (
						<MainAppSidebarItem
							to={browserPath}
							label="Browser"
							icon={Globe}
							tooltip={mainAppSidebarCollapsed ? "Browser" : undefined}
						/>
					) : null}
					<MainAppSidebarItem
						to={apiKeysPath}
						label="API keys"
						icon={KeyRound}
						tooltip={mainAppSidebarCollapsed ? "API keys" : undefined}
					/>
					<MainAppSidebarItem
						to={pluginsPath}
						label="Plugins"
						icon={Puzzle}
						tooltip={mainAppSidebarCollapsed ? "Plugins" : undefined}
						subpathExcludePattern={PLUGIN_PAGE_SUBPATH_REGEX}
					/>
					{mcpAvailable?.canUse || mcpAvailable?.hasSavedData ? (
						<MainAppSidebarItem
							to={mcpServersPath}
							label="MCP servers"
							icon={Server}
							tooltip={mainAppSidebarCollapsed ? "MCP servers" : undefined}
						/>
					) : null}
					{(pluginPages ?? []).flatMap((plugin) =>
						plugin.pages.map((page) =>
							page.navItem ? (
								<MainAppSidebarItem
									key={`${plugin.pluginName}/${page.id}`}
									to={url_path_plugin_page({
										organizationName,
										workspaceName,
										pluginName: plugin.pluginName,
										pageId: page.id,
									})}
									label={page.navItem.label}
									icon={page.navItem.icon ? (PLUGIN_PAGE_NAV_ICONS[page.navItem.icon] ?? Puzzle) : Puzzle}
									tooltip={mainAppSidebarCollapsed ? page.title : undefined}
								/>
							) : null,
						),
					)}
					{workspacePermissions === "all" || workspacePermissions?.includes("workspace.service_accounts.manage") ? (
						<MainAppSidebarItem
							to={serviceAccountsPath}
							label="Service accounts"
							icon={ShieldCheck}
							tooltip={mainAppSidebarCollapsed ? "Service accounts" : undefined}
						/>
					) : null}
					{/* Personal organizations keep member and role management out of main nav; direct URLs stay guarded/read-only. */}
					{showUsersNavigation ? (
						<>
							<MainAppSidebarItem
								to={usersPath}
								label="Users"
								icon={UserRoundCog}
								tooltip={mainAppSidebarCollapsed ? "Users" : undefined}
							/>
							<MainAppSidebarItem
								to={rolesPath}
								label="Roles"
								icon={ShieldCheck}
								tooltip={mainAppSidebarCollapsed ? "Roles" : undefined}
							/>
						</>
					) : null}
				</MySidebarList>
			</MySidebarScrollableArea>

			<MySidebarFooter className={"MainAppSidebar-footer" satisfies MainAppSidebar_ClassNames}>
				<MySidebarList className={"MainAppSidebar-footer-menu" satisfies MainAppSidebar_ClassNames}>
					<ThemeToggleMenuItem tooltip={mainAppSidebarCollapsed ? "Theme" : undefined} />
				</MySidebarList>
				<ProfileSection />
			</MySidebarFooter>
		</MySidebar>
	);
});
// #endregion root

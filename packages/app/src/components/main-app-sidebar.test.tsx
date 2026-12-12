import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { AppTenantContextValue } from "@/lib/app-tenant-context.tsx";

const { tenantContextMock, localStorageSetterMock, useQueryMock, pathnameMock, channelContextMock } = vi.hoisted(
	() => ({
		tenantContextMock: vi.fn(),
		localStorageSetterMock: vi.fn(),
		useQueryMock: vi.fn(),
		pathnameMock: vi.fn(),
		channelContextMock: vi.fn(() => ({ inboxUnreadCount: 0 as number | null, status: "delayed" })),
	}),
);

vi.mock("@tanstack/react-router", () => ({
	Link: function Link(props: { to: string; className?: string; children?: ReactNode }) {
		return (
			<a href={props.to} className={props.className}>
				{props.children}
			</a>
		);
	},
	useRouterState: (args: { select: (state: { location: { pathname: string } }) => string }) =>
		args.select({ location: { pathname: pathnameMock() } }),
}));

vi.mock("@/lib/app-tenant-context.tsx", () => ({
	AppTenantProvider: {
		useContext: () => tenantContextMock(),
	},
}));

vi.mock("@/lib/app-channels-context.tsx", () => ({ AppChannelsProvider: { useContext: () => channelContextMock() } }));

vi.mock("convex/react", () => ({
	useQuery: (...args: unknown[]) => useQueryMock(...args),
}));

vi.mock("@/lib/app-convex-client.ts", () => ({
	app_convex_api: {
		organizations_directory: {
			list: "organizations_directory.list",
		},
		plugins_ui_installed: {
			list_ui_pages: "plugins_ui_installed.list_ui_pages",
		},
		files_browser_availability: {
			web_browser_available: "files_browser_availability.web_browser_available",
			remote_browser_available: "files_browser_availability.remote_browser_available",
		},
		plugins_mcp: {
			mcp_available: "plugins_mcp.mcp_available",
		},
	},
}));

vi.mock("@/lib/storage.ts", () => ({
	useAppLocalStorageStateValue: (key: string) => {
		if (key === "app_state::sidebar::main_app_open") {
			return [true, localStorageSetterMock] as const;
		}

		return [false, localStorageSetterMock] as const;
	},
}));

vi.mock("@/hooks/utils-hooks.ts", () => ({
	useFn: <T,>(fn: T) => fn,
}));

vi.mock("@/components/app-hotkeys.tsx", () => ({
	AppHotkeysProvider: {
		useHotkey: vi.fn(),
	},
}));

vi.mock("@/hooks/presence-hooks.ts", () => ({
	app_presence_set_enabled: vi.fn(),
	usePresence: () => ({ roomToken: "room-token" }),
	usePresenceEnabled: () => false,
	usePresenceList: () => ({ users: [] }),
}));

vi.mock("@/components/theme-provider.tsx", () => ({
	useThemeContext: () => ({
		mode: "system",
		resolved_theme: "light",
		set_mode: vi.fn(),
	}),
}));

vi.mock("@/components/app-auth.tsx", () => ({
	AppAuthProvider: {
		useAuthenticated: () => ({ userId: "user_1" }),
	},
}));

vi.mock("@/components/logo.tsx", () => ({
	Logo: function Logo(props: { className?: string }) {
		return <div className={props.className}>Logo</div>;
	},
}));

vi.mock("@/components/main-app-sidebar-account-control.tsx", () => ({
	MainAppSidebarAccountControl: function MainAppSidebarAccountControl() {
		return <div>Account</div>;
	},
}));

vi.mock("@/components/my-button.tsx", () => ({
	MyButton: function MyButton(props: { children?: ReactNode; className?: string; onClick?: () => void }) {
		return (
			<button type="button" className={props.className} onClick={props.onClick}>
				{props.children}
			</button>
		);
	},
}));

vi.mock("@/components/my-icon-button.tsx", () => ({
	MyIconButton: function MyIconButton(props: { children?: ReactNode; className?: string; onClick?: () => void }) {
		return (
			<button type="button" className={props.className} onClick={props.onClick}>
				{props.children}
			</button>
		);
	},
	MyIconButtonIcon: function MyIconButtonIcon(props: { children?: ReactNode }) {
		return <span>{props.children}</span>;
	},
}));

vi.mock("@/components/my-hovercard.tsx", () => ({
	MyHoverCard: function MyHoverCard(props: { children?: ReactNode }) {
		return <>{props.children}</>;
	},
	MyHoverCardArrow: function MyHoverCardArrow() {
		return null;
	},
	MyHoverCardContent: function MyHoverCardContent(props: { children?: ReactNode }) {
		return <div>{props.children}</div>;
	},
}));

vi.mock("@/components/my-sidebar.tsx", () => ({
	MySidebar: function MySidebar(props: { children?: ReactNode; className?: string }) {
		return <aside className={props.className}>{props.children}</aside>;
	},
	MySidebarFooter: function MySidebarFooter(props: { children?: ReactNode; className?: string }) {
		return <div className={props.className}>{props.children}</div>;
	},
	MySidebarHeader: function MySidebarHeader(props: { children?: ReactNode; className?: string }) {
		return <header className={props.className}>{props.children}</header>;
	},
	MySidebarHovercardAction: function MySidebarHovercardAction(props: { children?: ReactNode; className?: string }) {
		return <div className={props.className}>{props.children}</div>;
	},
	MySidebarList: function MySidebarList(props: { children?: ReactNode; className?: string; "aria-label"?: string }) {
		return (
			<ul className={props.className} aria-label={props["aria-label"]}>
				{props.children}
			</ul>
		);
	},
	MySidebarListItem: function MySidebarListItem(props: { children?: ReactNode; className?: string }) {
		return <li className={props.className}>{props.children}</li>;
	},
	MySidebarListItemIcon: function MySidebarListItemIcon(props: { children?: ReactNode }) {
		return <span>{props.children}</span>;
	},
	MySidebarPrimaryAction: function MySidebarPrimaryAction(props: {
		children?: ReactNode;
		className?: string;
		onClick?: () => void;
	}) {
		return (
			<button type="button" className={props.className} onClick={props.onClick}>
				{props.children}
			</button>
		);
	},
	MySidebarScrollableArea: function MySidebarScrollableArea(props: { children?: ReactNode }) {
		return <div>{props.children}</div>;
	},
	MySidebarSection: function MySidebarSection(props: { children?: ReactNode; className?: string }) {
		return <section className={props.className}>{props.children}</section>;
	},
	MySidebarListItemPrimaryAction: function MySidebarListItemPrimaryAction(props: {
		children?: ReactNode;
		className?: string;
		onClick?: () => void;
	}) {
		return (
			<button type="button" className={props.className} onClick={props.onClick}>
				{props.children}
			</button>
		);
	},
	MySidebarListItemPrimaryActionLink: function MySidebarListItemPrimaryActionLink(props: {
		children?: ReactNode;
		className?: string;
		to: string;
		"data-selected"?: string;
		"data-unread"?: string;
	}) {
		return (
			<a
				href={props.to}
				className={props.className}
				data-selected={props["data-selected"]}
				data-unread={props["data-unread"]}
			>
				{props.children}
			</a>
		);
	},
	MySidebarListItemTitle: function MySidebarListItemTitle(props: { children?: ReactNode; className?: string }) {
		return <span className={props.className}>{props.children}</span>;
	},
}));

import { MainAppSidebar } from "./main-app-sidebar.tsx";

function createTenantContext() {
	return {
		userId: "user_1" as AppTenantContextValue["userId"],
		membershipId: "membership_1" as AppTenantContextValue["membershipId"],
		workspaceId: "workspace_1" as AppTenantContextValue["workspaceId"],
		workspaceName: "home",
		organizationId: "organization_1" as AppTenantContextValue["organizationId"],
		organizationName: "team",
	} satisfies AppTenantContextValue;
}

function createOrganizationList(args: { organizationIsDefault: boolean; canUseBrowser: boolean }) {
	return {
		organizations: [
			{
				_id: "organization_1",
				default: args.organizationIsDefault,
			},
		],
		workspaceIdsPermissionsDict: {
			workspace_1: ["content.read", ...(args.canUseBrowser ? ["workspace.browser.use"] : [])],
		},
	};
}

function createPluginPages() {
	return [
		{
			pluginName: "gallery",
			displayName: "Gallery",
			pluginVersionId: "version_1",
			pages: [
				{
					id: "gallery",
					title: "Gallery",
					entry: "dist/frontend/index.html",
					navItem: { label: "Gallery", icon: "images" },
				},
			],
		},
	];
}

function mockQueries(args: {
	organizationIsDefault: boolean;
	pluginPages?: ReturnType<typeof createPluginPages>;
	canUseBrowser?: boolean;
	webBrowserEnabled?: boolean;
	remoteBrowser?: { enabled: boolean; hasSavedConnection: boolean };
	mcpAvailable?: { canUse: boolean; hasSavedData: boolean };
}) {
	useQueryMock.mockImplementation((query: unknown, queryArgs: unknown) => {
		if (query === "organizations_directory.list") {
			return createOrganizationList({
				organizationIsDefault: args.organizationIsDefault,
				canUseBrowser: args.canUseBrowser ?? false,
			});
		}
		if (query === "plugins_ui_installed.list_ui_pages") {
			return args.pluginPages ?? [];
		}
		if (query === "files_browser_availability.web_browser_available" && queryArgs !== "skip") {
			return { enabled: args.webBrowserEnabled ?? true, paidPlan: false };
		}
		if (query === "plugins_mcp.mcp_available") {
			return args.mcpAvailable;
		}
		if (query === "files_browser_availability.remote_browser_available")
			return args.remoteBrowser ?? { enabled: false, hasSavedConnection: false };
		return undefined;
	});
}

describe("MainAppSidebar", () => {
	test("keeps the Messages Activity dot live on Files", () => {
		channelContextMock.mockReturnValueOnce({ inboxUnreadCount: 2, status: "delayed" });
		pathnameMock.mockReturnValueOnce("/w/team/home/files");
		render(<MainAppSidebar />);
		expect(screen.getByRole("link", { name: /Messages/ }).getAttribute("data-unread")).toBe("true");
	});
	test("replaces the Messages dot with Updating during access repair", () => {
		channelContextMock.mockReturnValueOnce({ inboxUnreadCount: null, status: "updating" });
		render(<MainAppSidebar />);
		const link = screen.getByRole("link", { name: /Messages Updating/ });
		expect(link.getAttribute("data-unread")).toBe("false");
		expect(link.textContent).not.toContain("•");
	});
	beforeEach(() => {
		tenantContextMock.mockReturnValue(createTenantContext());
		pathnameMock.mockReturnValue("/w/team/home/files");
		mockQueries({ organizationIsDefault: false });
	});

	afterEach(() => {
		cleanup();
		vi.clearAllMocks();
	});

	test("hides Users navigation in the personal organization", () => {
		mockQueries({ organizationIsDefault: true });

		render(<MainAppSidebar />);

		expect(screen.getByText("Chat")).not.toBeNull();
		expect(screen.getByText("Files")).not.toBeNull();
		expect(screen.getByText("API keys")).not.toBeNull();
		expect(screen.queryByText("Users")).toBeNull();
	});

	test("shows Users navigation in non-default organizations", () => {
		render(<MainAppSidebar />);

		expect(screen.getByText("API keys")).not.toBeNull();
		expect(screen.getByText("Users")).not.toBeNull();
	});

	test("links to and selects API keys for the current workspace", () => {
		pathnameMock.mockReturnValue("/w/team/home/api-keys");

		render(<MainAppSidebar />);

		const apiKeysLink = screen.getByText("API keys").closest("a");
		expect(apiKeysLink?.getAttribute("href")).toBe("/w/team/home/api-keys");
		expect(apiKeysLink?.getAttribute("data-selected")).toBe("true");
		expect(screen.getByText("Files").closest("a")?.getAttribute("data-selected")).toBeNull();
	});

	test("shows Browser next to Files with the permission and web mode on, even on a Free plan", () => {
		mockQueries({ organizationIsDefault: false, canUseBrowser: true });

		render(<MainAppSidebar />);

		const links = screen.getAllByRole("link").map((link) => link.textContent);
		expect(links.indexOf("Browser")).toBe(links.indexOf("Files") + 1);
		expect(screen.getByText("Browser").closest("a")?.getAttribute("href")).toBe("/w/team/home/browser");
	});

	test("hides Browser without the permission or when web mode is off", () => {
		mockQueries({ organizationIsDefault: false, canUseBrowser: false });
		const { unmount } = render(<MainAppSidebar />);
		expect(screen.queryByText("Browser")).toBeNull();
		expect(useQueryMock).toHaveBeenCalledWith("files_browser_availability.web_browser_available", "skip");
		unmount();

		mockQueries({ organizationIsDefault: false, canUseBrowser: true, webBrowserEnabled: false });
		render(<MainAppSidebar />);
		expect(screen.queryByText("Browser")).toBeNull();
	});

	test("shows Browser for remote access on a Free plan and for cleanup while off", () => {
		mockQueries({
			organizationIsDefault: false,
			canUseBrowser: false,
			remoteBrowser: { enabled: true, hasSavedConnection: false },
		});
		const first = render(<MainAppSidebar />);
		expect(screen.getByText("Browser")).toBeTruthy();
		first.unmount();
		mockQueries({
			organizationIsDefault: false,
			canUseBrowser: false,
			remoteBrowser: { enabled: false, hasSavedConnection: true },
		});
		render(<MainAppSidebar />);
		expect(screen.getByText("Browser")).toBeTruthy();
	});

	test("shows Plugins and MCP servers without a broad plugin role permission", () => {
		mockQueries({
			organizationIsDefault: false,
			mcpAvailable: { canUse: true, hasSavedData: false },
		});

		render(<MainAppSidebar />);

		expect(screen.getByText("Plugins").closest("a")?.getAttribute("href")).toBe("/w/team/home/plugins");
		expect(screen.getByText("MCP servers").closest("a")?.getAttribute("href")).toBe("/w/team/home/mcp-servers");
		expect(useQueryMock).toHaveBeenCalledWith("plugins_mcp.mcp_available", { membershipId: "membership_1" });
	});

	test("keeps Plugins available to a viewer without MCP access", () => {
		mockQueries({
			organizationIsDefault: false,
			mcpAvailable: { canUse: false, hasSavedData: false },
		});

		render(<MainAppSidebar />);

		expect(screen.getByText("Plugins")).not.toBeNull();
		expect(screen.queryByText("MCP servers")).toBeNull();
	});

	test("shows MCP servers without the permission only while the member has saved data", () => {
		mockQueries({
			organizationIsDefault: false,
			mcpAvailable: { canUse: false, hasSavedData: true },
		});
		const { unmount } = render(<MainAppSidebar />);
		expect(screen.getByText("MCP servers")).not.toBeNull();
		unmount();

		mockQueries({
			organizationIsDefault: false,
			mcpAvailable: { canUse: false, hasSavedData: false },
		});
		render(<MainAppSidebar />);
		expect(screen.queryByText("MCP servers")).toBeNull();
	});

	test("renders a nav item for plugin pages that declare one", () => {
		mockQueries({ organizationIsDefault: false, pluginPages: createPluginPages() });

		render(<MainAppSidebar />);

		const pageLink = screen.getByText("Gallery").closest("a");
		expect(pageLink?.getAttribute("href")).toBe("/w/team/home/plugins/gallery/pages/gallery");
	});

	test("keeps the catalog and installed plugin pages without broad management", () => {
		mockQueries({
			organizationIsDefault: false,
			pluginPages: createPluginPages(),
		});

		render(<MainAppSidebar />);

		expect(screen.getByText("Plugins")).not.toBeNull();
		expect(screen.getByText("Gallery").closest("a")?.getAttribute("href")).toBe(
			"/w/team/home/plugins/gallery/pages/gallery",
		);
	});

	test("selects only the plugin page item on its route, not Plugins", () => {
		mockQueries({ organizationIsDefault: false, pluginPages: createPluginPages() });
		pathnameMock.mockReturnValue("/w/team/home/plugins/gallery/pages/gallery");

		render(<MainAppSidebar />);

		const pageLink = screen.getByText("Gallery").closest("a");
		const pluginsLink = screen.getByText("Plugins").closest("a");
		expect(pageLink?.getAttribute("data-selected")).toBe("true");
		expect(pluginsLink?.getAttribute("data-selected")).toBeNull();
	});

	test("keeps Plugins selected on the plugin detail route", () => {
		mockQueries({ organizationIsDefault: false, pluginPages: createPluginPages() });
		pathnameMock.mockReturnValue("/w/team/home/plugins/gallery");

		render(<MainAppSidebar />);

		const pluginsLink = screen.getByText("Plugins").closest("a");
		expect(pluginsLink?.getAttribute("data-selected")).toBe("true");
	});

	test("keeps Plugins selected when the workspace itself is named pages", () => {
		tenantContextMock.mockReturnValue({ ...createTenantContext(), workspaceName: "pages" });
		pathnameMock.mockReturnValue("/w/team/pages/plugins/gallery");

		render(<MainAppSidebar />);

		const pluginsLink = screen.getByText("Plugins").closest("a");
		expect(pluginsLink?.getAttribute("data-selected")).toBe("true");
	});
});

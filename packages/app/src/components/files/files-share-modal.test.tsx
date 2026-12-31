import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ConvexError } from "convex/values";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { app_convex_Id } from "@/lib/app-convex-client.ts";

const { queryMock, pageMock, mutationMock, watchRunMock, openRunMock, toastSuccessMock, toastErrorMock } = vi.hoisted(
	() => ({
		queryMock: vi.fn(),
		pageMock: vi.fn(),
		mutationMock: vi.fn(),
		watchRunMock: vi.fn(),
		openRunMock: vi.fn(),
		toastSuccessMock: vi.fn(),
		toastErrorMock: vi.fn(),
	}),
);

vi.mock("convex/react", () => ({
	useQuery: (...args: unknown[]) => queryMock(...args),
	usePaginatedQuery: (...args: unknown[]) => pageMock(...args),
}));

vi.mock("sonner", () => ({
	toast: { success: toastSuccessMock, error: toastErrorMock },
}));

vi.mock("@/components/my-link.tsx", () => ({
	MyLink: (props: { params: { userId: string }; onClick: () => void; children: ReactNode }) => (
		<a href={`#${props.params.userId}`} onClick={props.onClick}>
			{props.children}
		</a>
	),
}));

vi.mock("@/components/files/files-clipboard.tsx", () => ({
	FilesClipboardProvider: { useContext: () => ({ watchRun: watchRunMock, openRun: openRunMock }) },
}));

vi.mock("@/lib/app-tenant-context.tsx", () => ({
	AppTenantProvider: {
		useContext: () => ({
			membershipId: "membership_1",
			organizationId: "organization_1",
			workspaceId: "workspace_1",
			organizationName: "acme",
			workspaceName: "home",
		}),
	},
}));

vi.mock("@/lib/app-convex-client.ts", () => ({
	app_convex: {
		mutation: (...args: unknown[]) => mutationMock(...args),
	},
	app_convex_api: {
		files_sharing: {
			get_node_share_state: "sharing",
			list_space_members: "space_members",
			set_space_member: "set_member",
			leave_space: "leave",
			create_space_from_node: "create_space",
			set_node_public: "set_public",
		},
		files_transfer_status: { get: "run" },
		files_share_links: { set_node_share_link: "set_link", list_space_links: "space_links" },
		organizations_member_names: { search_workspace_members: "members" },
		access_control: { search_service_accounts: "accounts" },
		users_anagraphics: { get_anagraphic: "anagraphic" },
	},
}));

import { FilesShareModal } from "./files-share-modal.tsx";

/**
 * A file in General, seen by a person who manages its sharing.
 */
const FILE_SHARE = {
	nodeId: "node_1",
	nodeName: "notes.md",
	nodePath: "/notes.md",
	nodeKind: "file",
	space: null as {
		nodeId: string;
		name: string;
		callerLevel: "read" | "write" | "manage" | null;
		leaveNeedsManager: boolean;
	} | null,
	inTrash: false,
	canManage: true,
	canCreateSpace: true,
	callerUserId: "user_1",
	organizationOwnerUserId: "owner_1",
	link: null as { token: string; createdBy: string; createdAt: number } | null,
	public: null as { isPublic: boolean; canChange: boolean; mediaKind: "image" | "video" } | null,
};

const IMAGE_SHARE = {
	...FILE_SHARE,
	nodeName: "photo.png",
	nodePath: "/photo.png",
	public: { isPublic: false, canChange: true, mediaKind: "image" as const },
};

/**
 * A file in the private space "team", seen by one of its managers.
 */
const SPACE_SHARE = {
	...FILE_SHARE,
	nodePath: "/team/notes.md",
	space: { nodeId: "space_1", name: "team", callerLevel: "manage" as const, leaveNeedsManager: false },
};

const SPACE_MEMBERS = [
	{ userId: "user_1", name: "Ada", level: "manage" },
	{ userId: "user_2", name: "Ben", level: "read" },
	{ userId: "user_3", name: null, level: "write" },
];

// Midday UTC, so the date reads the same in every time zone the tests may run in.
const LINK = { token: "token_1", createdBy: "user_1", createdAt: Date.UTC(2026, 8, 27, 12) };

const NAMES: Record<string, string> = { owner_1: "Owner", user_1: "Ada", user_2: "Ben", user_3: "Cleo", user_4: "Dan" };

function mockShareState(shareState: object) {
	queryMock.mockImplementation((query: string, args: { userId: string } | "skip") => {
		if (args === "skip") return undefined;
		return query === "sharing" ? shareState : { displayName: NAMES[args.userId] };
	});
}

function linkSection() {
	return document.querySelector("[data-share-link]") as HTMLElement | null;
}

function memberRow(userId: string) {
	return within(document.querySelector(`[data-share-principal="user:${userId}"]`) as HTMLElement);
}

/**
 * Wait until the dialog has moved focus inside itself. A list opened before that closes again when
 * the focus moves to the first control, such as the add picker.
 */
async function waitForDialogFocus() {
	await waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
}

function renderModal(props: { startWithNewSpace?: boolean; onClose?: () => void } = {}) {
	return render(<FilesShareModal nodeId={"node_1" as app_convex_Id<"files_nodes">} onClose={() => {}} {...props} />);
}

beforeEach(() => {
	queryMock.mockReset();
	mockShareState(SPACE_SHARE);
	// Like Convex's own hook, a skipped list has no rows and stays at "LoadingFirstPage".
	pageMock.mockReset().mockImplementation((query: string, args: unknown) => ({
		results:
			args === "skip"
				? []
				: query === "space_members"
					? SPACE_MEMBERS
					: query === "space_links"
						? [{ nodeId: "node_9", name: "a.md", path: "/team/a.md", createdBy: "user_2", createdAt: LINK.createdAt }]
						: query === "members"
							? Object.entries(NAMES).map(([userId, displayName]) => ({ userId, displayName, avatarUrl: null }))
							: [],
		status: args === "skip" ? "LoadingFirstPage" : "Exhausted",
		loadMore: vi.fn(),
	}));
	mutationMock.mockReset().mockResolvedValue({ _yay: null });
	watchRunMock.mockReset();
	openRunMock.mockReset();
	toastSuccessMock.mockReset();
	toastErrorMock.mockReset();
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("FilesShareModal", () => {
	test("on a file inside a space, reads and changes the list of the whole space", async () => {
		renderModal();
		expect(pageMock).toHaveBeenCalledWith(
			"space_members",
			{ membershipId: "membership_1", nodeId: "space_1" },
			expect.anything(),
		);
		await waitForDialogFocus();
		fireEvent.click(memberRow("user_2").getByRole("combobox", { name: "Access level for Ben" }));
		fireEvent.click(await screen.findByRole("option", { name: "Can edit" }));

		await waitFor(() =>
			expect(mutationMock).toHaveBeenCalledWith("set_member", {
				membershipId: "membership_1",
				nodeId: "space_1",
				userId: "user_2",
				level: "write",
				addOnly: false,
			}),
		);
	});

	test("your own row has no control, and a person who left can only be removed", async () => {
		renderModal();
		expect(memberRow("user_1").queryByRole("combobox")).toBeNull();
		expect(memberRow("user_1").queryByRole("button")).toBeNull();
		expect(memberRow("user_3").queryByRole("combobox")).toBeNull();

		await waitForDialogFocus();
		fireEvent.click(memberRow("user_3").getByRole("button", { name: "Remove Former member" }));
		await waitFor(() =>
			expect(mutationMock).toHaveBeenCalledWith(
				"set_member",
				expect.objectContaining({ userId: "user_3", level: null }),
			),
		);
	});

	test("the picker blocks people on the list, but not a person who left and came back", async () => {
		renderModal();
		await waitForDialogFocus();
		fireEvent.click(screen.getByRole("combobox", { name: "Person to add to the space" }));
		expect((await screen.findByRole("option", { name: /Ben/ })).getAttribute("aria-disabled")).toBe("true");
		fireEvent.click(screen.getByRole("option", { name: /Cleo/ }));
		fireEvent.click(screen.getByRole("button", { name: "Add" }));

		await waitFor(() =>
			expect(mutationMock).toHaveBeenCalledWith("set_member", {
				membershipId: "membership_1",
				nodeId: "space_1",
				userId: "user_3",
				level: "read",
				addOnly: true,
			}),
		);
	});

	test("a person who does not manage the space asks for no list and can still leave", async () => {
		mockShareState({
			...SPACE_SHARE,
			canManage: false,
			canCreateSpace: false,
			space: { ...SPACE_SHARE.space, callerLevel: "read", leaveNeedsManager: false },
		});
		const onClose = vi.fn();
		renderModal({ onClose });
		expect(pageMock.mock.calls.filter(([, args]) => args !== "skip")).toEqual([]);

		await waitForDialogFocus();
		fireEvent.click(screen.getByRole("button", { name: "Leave" }));
		// The first click only asks.
		expect(mutationMock).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Leave space" }));
		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(mutationMock).toHaveBeenCalledWith("leave", {
			membershipId: "membership_1",
			nodeId: "space_1",
			otherManagerUserId: null,
		});
	});

	test("a manager leaves only once the loaded list has another current manager, and names that person", async () => {
		mockShareState({ ...SPACE_SHARE, space: { ...SPACE_SHARE.space, leaveNeedsManager: true } });
		const loadMore = vi.fn();
		// Ada is the caller. A former member and a service account can have a Can manage row. Neither counts.
		let loaded: object[] = [
			...SPACE_MEMBERS,
			{ userId: "user_5", name: null, level: "manage" },
			{ serviceAccountId: "account_1", name: "Build bot", level: "manage" },
		];
		pageMock.mockImplementation((query: string) => ({
			results: query === "space_members" ? loaded : [],
			status: "CanLoadMore",
			loadMore,
		}));
		const { rerender } = renderModal();
		await waitForDialogFocus();
		fireEvent.click(screen.getByRole("button", { name: "Leave" }));
		expect(screen.getByRole("button", { name: "Leave space" }).hasAttribute("disabled")).toBe(true);
		fireEvent.click(screen.getByRole("button", { name: "Load more people" }));
		expect(loadMore).toHaveBeenCalled();

		loaded = [...loaded, { userId: "user_4", name: "Dan", level: "manage" }];
		rerender(<FilesShareModal nodeId={"node_1" as app_convex_Id<"files_nodes">} onClose={vi.fn()} />);
		expect(screen.getByRole("group", { name: "Leave this space" }).textContent).toContain("Dan stays as a manager.");
		fireEvent.click(screen.getByRole("button", { name: "Leave space" }));
		await waitFor(() =>
			expect(mutationMock).toHaveBeenCalledWith("leave", {
				membershipId: "membership_1",
				nodeId: "space_1",
				otherManagerUserId: "user_4",
			}),
		);
	});

	test("a chosen person, level and Leave question do not follow the item into another space", async () => {
		const { rerender } = renderModal();
		await waitForDialogFocus();
		fireEvent.click(screen.getByRole("combobox", { name: "Person to add to the space" }));
		fireEvent.click(await screen.findByRole("option", { name: /Cleo/ }));
		fireEvent.click(screen.getByRole("combobox", { name: "New member access" }));
		fireEvent.click(await screen.findByRole("option", { name: "Can manage" }));
		fireEvent.click(screen.getByRole("button", { name: "Leave" }));
		expect(screen.getByRole("button", { name: "Add" }).hasAttribute("disabled")).toBe(false);

		// Another manager moves the file while the dialog stays open.
		mockShareState({ ...SPACE_SHARE, space: { ...SPACE_SHARE.space, nodeId: "space_2", name: "plans" } });
		rerender(<FilesShareModal nodeId={"node_1" as app_convex_Id<"files_nodes">} onClose={vi.fn()} />);

		expect(screen.getByRole("heading", { name: "Who has access to “plans”" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Add" }).hasAttribute("disabled")).toBe(true);
		expect(screen.getByRole("combobox", { name: "New member access" }).dataset.shareLevel).toBe("read");
		expect(screen.queryByRole("button", { name: "Leave space" })).toBeNull();
	});

	test("the dialog stays open when Leave is refused, and when the organization owner leaves", async () => {
		const onClose = vi.fn();
		mutationMock.mockResolvedValue({ _nay: { message: "You are the last manager of this space." } });
		renderModal({ onClose });
		await waitForDialogFocus();
		fireEvent.click(screen.getByRole("button", { name: "Leave" }));
		fireEvent.click(screen.getByRole("button", { name: "Leave space" }));
		await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("You are the last manager of this space."));
		cleanup();

		mutationMock.mockResolvedValue({ _yay: null });
		mockShareState({ ...SPACE_SHARE, callerUserId: "owner_1" });
		renderModal({ onClose });
		await waitForDialogFocus();
		fireEvent.click(screen.getByRole("button", { name: "Leave" }));
		fireEvent.click(screen.getByRole("button", { name: "Leave space" }));
		await waitFor(() => expect(toastSuccessMock).toHaveBeenCalled());
		expect(onClose).not.toHaveBeenCalled();
	});

	test("New space from this shows the new path first, then the member list only after the Move published", async () => {
		type Run = { activity: { status: string; finishedAt?: number }; movedNodeIds: string[] };
		// The new space already exists, so only the run says whether the item is in it.
		const show = (run: Run | null | undefined) =>
			queryMock.mockImplementation((query: string, args: { nodeId?: string; userId: string } | "skip") => {
				if (args === "skip") return undefined;
				if (query === "run") return run;
				if (query !== "sharing") return { displayName: NAMES[args.userId] };
				return args.nodeId === "space_2"
					? { ...SPACE_SHARE, space: { ...SPACE_SHARE.space, nodeId: "space_2", name: "big-plan" } }
					: { ...SPACE_SHARE, nodePath: "/team/notes.md" };
			});
		const node = (
			<FilesShareModal nodeId={"node_1" as app_convex_Id<"files_nodes">} startWithNewSpace onClose={vi.fn()} />
		);
		const moveState = () => document.querySelector<HTMLElement>("[data-share-move]")?.dataset.shareMove ?? null;
		const canEditAccess = () => screen.queryByRole("button", { name: "Add" }) !== null;

		show(undefined);
		mutationMock.mockResolvedValue({ _yay: { spaceId: "space_2", runId: "run_1" } });
		const { rerender } = render(node);
		await waitForDialogFocus();
		fireEvent.change(screen.getByRole("textbox", { name: "Space name" }), { target: { value: "Big Plan" } });
		expect(screen.getByRole("region", { name: "New space" }).textContent).toContain(
			"“notes.md” moves from /team/notes.md to /big-plan/notes.md.",
		);
		expect(mutationMock).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Create space and move" }));

		await waitFor(() => expect(moveState()).toBe("running"));
		expect(mutationMock).toHaveBeenCalledWith("create_space", {
			membershipId: "membership_1",
			nodeId: "node_1",
			name: "big-plan",
			requestId: expect.any(String),
		});
		expect(watchRunMock).toHaveBeenCalledWith(expect.objectContaining({ runId: "run_1", kind: "move" }));
		// Only the run may say that the Move ended.
		expect(toastSuccessMock.mock.calls).toEqual([["Space created"]]);
		// No list can change now, not the one of the old space either: that would stop the Move.
		expect(canEditAccess()).toBe(false);

		show({ activity: { status: "awaiting_input" }, movedNodeIds: [] });
		rerender(<FilesShareModal {...node.props} onClose={vi.fn()} />);
		expect([moveState(), canEditAccess()]).toEqual(["paused", false]);
		fireEvent.click(screen.getByRole("button", { name: "Open the Move" }));
		expect(openRunMock).toHaveBeenCalledWith("run_1");

		// A skipped item ends the run as "succeeded", but nothing moved.
		show({ activity: { status: "succeeded", finishedAt: 1 }, movedNodeIds: [] });
		rerender(<FilesShareModal {...node.props} onClose={vi.fn()} />);
		expect([moveState(), canEditAccess()]).toEqual(["stopped", false]);
		expect(screen.getByRole("button", { name: "Back to “notes.md”" })).toBeTruthy();

		show({ activity: { status: "running" }, movedNodeIds: ["node_1"] });
		rerender(<FilesShareModal {...node.props} onClose={vi.fn()} />);
		expect(screen.getByRole("heading", { name: "Who has access to “big-plan”" })).toBeTruthy();
		expect([moveState(), canEditAccess()]).toEqual([null, true]);
	});

	test("a Move that cannot start shows its reason in the form and keeps the item open", async () => {
		mockShareState(FILE_SHARE);
		mutationMock.mockRejectedValue(new ConvexError({ message: "Wait for the current file operation to finish." }));
		renderModal({ startWithNewSpace: true });
		await waitForDialogFocus();
		fireEvent.click(screen.getByRole("button", { name: "Create space and move" }));

		const section = within(screen.getByRole("region", { name: "New space" }));
		expect((await section.findByRole("alert")).textContent).toBe("Wait for the current file operation to finish.");
		expect(watchRunMock).not.toHaveBeenCalled();
		expect(queryMock.mock.lastCall).toBeDefined();
		expect(queryMock).not.toHaveBeenCalledWith("sharing", { membershipId: "membership_1", nodeId: "space_2" });
	});

	test("the link list of the space turns off the link of the listed file", async () => {
		renderModal();
		await waitForDialogFocus();
		fireEvent.click(screen.getByRole("button", { name: "Show all public links in “team”" }));
		expect(pageMock).toHaveBeenCalledWith(
			"space_links",
			{ membershipId: "membership_1", spaceId: "space_1" },
			expect.anything(),
		);
		fireEvent.click(screen.getByRole("button", { name: "Turn off the public link of /team/a.md" }));

		await waitFor(() => expect(toastSuccessMock).toHaveBeenCalledWith("Public link turned off"));
		expect(mutationMock).toHaveBeenCalledWith("set_link", {
			membershipId: "membership_1",
			nodeId: "node_9",
			enabled: false,
		});
	});

	test("an item in Trash has no control", async () => {
		mockShareState({ ...SPACE_SHARE, inTrash: true, canCreateSpace: false });
		renderModal();
		await waitForDialogFocus();
		expect(pageMock.mock.calls.filter(([, args]) => args !== "skip")).toEqual([]);
		expect(screen.queryByRole("button", { name: "Leave" })).toBeNull();
		expect(linkSection()).toBeNull();
	});

	test("shows the public link section to a manager of a file, and the flag alone to an image editor", () => {
		mockShareState({ ...FILE_SHARE, nodeKind: "folder" });
		renderModal();
		expect(linkSection()).toBeNull();
		cleanup();

		mockShareState({ ...FILE_SHARE, canManage: false });
		renderModal();
		expect(linkSection()).toBeNull();
		cleanup();

		mockShareState(FILE_SHARE);
		renderModal();
		expect(linkSection()?.dataset.shareLink).toBe("off");
		// A file that is not an image or video has no flag.
		expect(document.querySelector("[data-share-public]")).toBeNull();
		cleanup();

		// An editor who does not manage the image changes only the flag.
		mockShareState({ ...IMAGE_SHARE, canManage: false });
		renderModal();
		expect(linkSection()?.dataset.shareLink).toBe("hidden");
		expect(screen.queryByRole("switch", { name: "Public link" })).toBeNull();
		expect(screen.getByRole("combobox", { name: "Inside public documents" })).toBeTruthy();
	});

	test("turns the public link on", async () => {
		mockShareState(FILE_SHARE);
		renderModal();
		await waitForDialogFocus();
		fireEvent.click(screen.getByRole("switch", { name: "Public link" }));

		await waitFor(() => expect(toastSuccessMock).toHaveBeenCalledWith("Public link created"));
		expect(mutationMock).toHaveBeenCalledWith("set_link", {
			membershipId: "membership_1",
			nodeId: "node_1",
			enabled: true,
		});
		expect(mutationMock).toHaveBeenCalledTimes(1);
	});

	test("shows a refused link beside the control instead of in a toast", async () => {
		mutationMock.mockResolvedValue({ _nay: { message: "One workspace can have at most 500 public links." } });
		mockShareState(FILE_SHARE);
		renderModal();
		await waitForDialogFocus();
		fireEvent.click(screen.getByRole("switch", { name: "Public link" }));

		const alert = await within(linkSection()!).findByRole("alert");
		expect(alert.textContent).toBe("One workspace can have at most 500 public links.");
		expect(toastErrorMock).not.toHaveBeenCalled();
		expect(linkSection()?.dataset.shareLink).toBe("off");
	});

	test("names the creator, copies the full link, and turns the link off", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
		mockShareState({ ...FILE_SHARE, link: LINK });
		renderModal();
		await waitForDialogFocus();

		expect(linkSection()?.dataset.shareLink).toBe("on");
		expect(linkSection()?.textContent).toContain("Link created by Ada on Sep 27, 2026.");

		fireEvent.click(within(linkSection()!).getByRole("button", { name: "Copy public link" }));
		await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/share/token_1`));

		fireEvent.click(screen.getByRole("switch", { name: "Public link" }));

		await waitFor(() => expect(toastSuccessMock).toHaveBeenCalledWith("Public link turned off"));
		expect(mutationMock).toHaveBeenCalledWith("set_link", {
			membershipId: "membership_1",
			nodeId: "node_1",
			enabled: false,
		});
	});

	test("shows an image inside public documents and shows a refusal beside the control", async () => {
		mockShareState(IMAGE_SHARE);
		mutationMock.mockResolvedValue({ _yay: { public: true } });
		renderModal();
		await waitForDialogFocus();
		fireEvent.click(screen.getByRole("combobox", { name: "Inside public documents" }));
		fireEvent.click(await screen.findByRole("option", { name: "Shown" }));

		await waitFor(() => expect(toastSuccessMock).toHaveBeenCalledWith("Shown inside public documents"));
		expect(mutationMock).toHaveBeenCalledWith("set_public", {
			membershipId: "membership_1",
			nodeId: "node_1",
			enabled: true,
		});
		cleanup();

		mutationMock.mockResolvedValue({ _nay: { message: "This item is being moved. Try again when the Move ends." } });
		renderModal();
		await waitForDialogFocus();
		fireEvent.click(screen.getByRole("combobox", { name: "Inside public documents" }));
		fireEvent.click(await screen.findByRole("option", { name: "Shown" }));

		const section = screen.getByRole("region", { name: "Public link" });
		expect((await within(section).findByRole("alert")).textContent).toBe(
			"This item is being moved. Try again when the Move ends.",
		);
		expect(toastErrorMock).not.toHaveBeenCalled();
	});

	test("shows the flag without a select to a manager who cannot edit the image", () => {
		mockShareState({ ...IMAGE_SHARE, public: { ...IMAGE_SHARE.public, isPublic: true, canChange: false } });
		renderModal();
		const flag = document.querySelector("[data-share-public]") as HTMLElement;
		expect(flag.dataset.sharePublic).toBe("on");
		expect(flag.textContent).toContain("Public documents that use this image show it.");
		expect(screen.queryByRole("combobox", { name: "Inside public documents" })).toBeNull();
	});
});

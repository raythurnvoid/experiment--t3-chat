import "@/app.css";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import { getFunctionName } from "convex/server";
import { convexToJson } from "convex/values";
import { createContext, createRef, useContext } from "react";
import { createPortal } from "react-dom";
import { MyContextMenuPopover } from "@/components/my-context-menu.tsx";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { ConvexQueryCacheProvider } from "@/hooks/convex-hooks.ts";
import { MyMenuItem, MyMenuPopoverContent } from "@/components/my-menu.tsx";
import { FilesInvitations } from "./files-invitations.tsx";

const Tenant = createContext({ membershipId: "member", owner: false });
vi.mock("@/lib/app-tenant-context.tsx", () => ({
	AppTenantProvider: { useContext: () => ({ ...useContext(Tenant), organizationId: "org", workspaceId: "work" }) },
}));
vi.mock("@/lib/files-tree-context.tsx", () => ({ FilesTreeProvider: { useIsOwner: () => useContext(Tenant).owner } }));
vi.mock("@/lib/app-convex-client.ts", () => import("../../../shared/app-convex.ts"));

type Watch = {
	name: string;
	args: {
		workspaceId?: string;
		paginationOpts?: { cursor: string | null; endCursor?: string; id: number };
	};
	listeners: Set<() => void>;
	value?: unknown;
};
const watches = new Map<string, Watch>();
const opening = createRef<HTMLButtonElement>();
const onOpen = vi.fn();
const menuAction = vi.fn();
const openInvitation = vi.fn();
let client: ConvexReactClient;

beforeEach(() => {
	client = new ConvexReactClient("http://127.0.0.1:1");
	vi.spyOn(client, "query").mockImplementation(openInvitation.mockReset().mockResolvedValue(null));
	// Drive the real Convex hooks. Keep each session and each saved range separate.
	vi.spyOn(client, "watchQuery").mockImplementation((ref, args?, _options?) => {
		const name = getFunctionName(ref);
		const key = JSON.stringify(convexToJson({ name, args }));
		const watch: Watch = watches.get(key) ?? { name, args: args ?? {}, listeners: new Set() };
		watches.set(key, watch);
		return {
			onUpdate: (notify) => {
				watch.listeners.add(notify);
				return () => {
					watch.listeners.delete(notify);
				};
			},
			localQueryResult: () => watch.value as never,
			localQueryLogs: () => undefined,
			journal: () => undefined,
		};
	});
});

afterEach(async () => {
	cleanup();
	await client.close();
	watches.clear();
	onOpen.mockClear();
	menuAction.mockClear();
});

function active(name = "files_tree:list_invitations") {
	return [...watches.values()].filter((watch) => watch.name === name && watch.listeners.size);
}

function range(cursor: string | null = null, end?: string) {
	const match = active().find(
		({ args: { paginationOpts: opts } }) => opts?.cursor === cursor && opts.endCursor === end,
	);
	if (!match) throw Error("Missing range " + JSON.stringify([cursor, end]));
	return match;
}

function answer(watch: Watch, value: unknown) {
	act(() => {
		watch.value = value;
		watch.listeners.forEach((notify) => notify());
	});
}

function page(labels: string[], isDone = true, continueCursor = "end") {
	return {
		page: labels.map((label) => ({ id: "grant-" + label, label, date: 1700000000000 })),
		isDone,
		continueCursor,
	};
}

function role(workspaceId = "work") {
	return active("access_control:get_current_user_role").find((watch) => watch.args.workspaceId === workspaceId)!;
}

const editor = { kind: "custom", name: "Editors", roleId: "role1" };
function sidebar(membershipId = "member", owner = false, selectedNodeId: string | null = null) {
	return (
		<Tenant value={{ membershipId, owner }}>
			<div style={{ width: 220, height: 640 }}>
				<ConvexProvider client={client}>
					<ConvexQueryCacheProvider maxIdleEntries={0}>
						<FilesInvitations
							selectedNodeId={selectedNodeId}
							openingRef={opening}
							onOpen={onOpen}
							renderMenu={(node, _button, host) =>
								createPortal(
									<MyContextMenuPopover>
										<MyMenuPopoverContent>
											<MyMenuItem disabled>Cut</MyMenuItem>
											<MyMenuItem onClick={menuAction}>{node.name}</MyMenuItem>
										</MyMenuPopoverContent>
									</MyContextMenuPopover>,
									host,
								)
							}
						/>
					</ConvexQueryCacheProvider>
				</ConvexProvider>
			</div>
		</Tenant>
	);
}

function mount() {
	const result = render(sidebar());
	answer(active("organizations_directory:list")[0]!, {
		organizations: [{ _id: "org", defaultWorkspaceId: "home" }],
		workspaceIdsPermissionsDict: { work: "some" },
	});
	answer(role(), editor);
	answer(role("home"), { kind: "custom", name: "Readers", roleId: "role2" });
	return result;
}

test("keyboard paging keeps saved ranges through a reconnect and focuses the next row after revocation", async () => {
	mount();
	expect(range().args).toMatchObject({
		membershipId: "member",
		role: null,
		prefix: "",
		paginationOpts: { numItems: 50 },
	});
	expect(screen.getByText("Loading invitations…")).toBeTruthy();
	answer(range(), page(["One"], false, "pivot"));
	const more = screen.getByRole("button", { name: "Show more" });
	more.focus();
	await userEvent.keyboard("{Enter}");
	answer(range("pivot"), page(["Two", "Three"]));
	expect(document.activeElement).toBe(screen.getByText("Two").closest("button"));
	// The native journal restores the same subscriptions. Replay their refreshed results.
	const saved = range();
	answer(saved, { ...page([], false, "pivot"), pageStatus: "SplitRequired", splitCursor: "mid" });
	answer(range(null, "mid"), page(["New"], false, "mid"));
	expect(screen.queryByText("New")).toBeNull();
	answer(range("mid", "pivot"), page(["One"], false, "pivot"));
	expect(active()).toHaveLength(3);
	expect(
		screen
			.getAllByRole("button")
			.filter((row) => row.hasAttribute("data-shared-row-id"))
			.map((row) => row.dataset.sharedRowId),
	).toEqual(["grant-New", "grant-One", "grant-Two", "grant-Three"]);
	expect(document.activeElement).toBe(screen.getByText("Two").closest("button"));
	answer(range("pivot"), page(["Three"]));
	expect(document.activeElement).toBe(screen.getByText("Three").closest("button"));
	expect(active("files_tree:open_invitation")).toHaveLength(0);
});

test("roles use exact references and loss and return start over after two pages", async () => {
	mount();
	const personal = screen.getByRole("tab", { name: "Personal" });
	personal.focus();
	await userEvent.keyboard("{ArrowRight}");
	expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Roles" }));
	expect(range().args).toMatchObject({ role: "role1" });
	fireEvent.click(screen.getByRole("combobox", { name: "Invitation role" }));
	fireEvent.click(await screen.findByRole("option", { name: "Readers" }));
	expect(range().args).toMatchObject({ role: "role2" });
	await userEvent.keyboard("{Escape}");
	answer(role("home"), null);
	await userEvent.keyboard("{End}");
	fireEvent.click(screen.getByRole("tab", { name: "Roles" }));
	const first = range();
	expect(first.args).toMatchObject({ role: "role1" });
	answer(first, page(["Shared item"], false, "p"));
	fireEvent.click(screen.getByText("Show more"));
	answer(range("p"), page(["Another"]));
	expect(screen.getByText("Another")).toBeTruthy();
	answer(role(), null);
	expect(screen.queryByText("Another")).toBeNull();
	fireEvent.click(screen.getByRole("tab", { name: "Roles" }));
	expect(screen.getByText("No roles assigned.")).toBeTruthy();
	expect(active()).toHaveLength(0);
	answer(role(), editor);
	screen.getByRole("tab", { name: "Personal" }).focus();
	await userEvent.keyboard("{End}");
	expect(range().args.paginationOpts!.id).not.toBe(first.args.paginationOpts!.id);
	expect(active()).toHaveLength(1);
	expect(screen.queryByText("Shared item")).toBeNull();
	await userEvent.keyboard("{Home}");
	expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Personal" }));
});

test("prefix changes cancel a split and ignore late opens, even on a return to the same prefix", async () => {
	mount();
	const pending = Promise.withResolvers<{ nodeId: string; kind: string }>();
	openInvitation.mockReturnValueOnce(pending.promise);
	answer(range(), page(["Old"]));
	screen.getByText("Old").closest("button")!.focus();
	await userEvent.keyboard(" ");
	expect(openInvitation).toHaveBeenCalledWith(expect.anything(), {
		membershipId: "member",
		grantId: "grant-Old",
		role: null,
	});
	answer(range(), { ...page(["Old"]), pageStatus: "SplitRecommended", splitCursor: "mid" });
	const child = range("mid", "end");
	const search = screen.getByRole("searchbox");
	fireEvent.change(search, { target: { value: "Ab" } });
	expect(range().args).toMatchObject({ prefix: "Ab" });
	expect(active()).toHaveLength(1);
	answer(child, page(["Stale"]));
	answer(range(), page([]));
	expect(screen.getByText("No matching invitations.")).toBeTruthy();
	fireEvent.change(search, { target: { value: "" } });
	await act(async () => {
		pending.resolve({ nodeId: "wrong", kind: "file" });
	});
	expect(onOpen).not.toHaveBeenCalled();
	expect(screen.queryByText("Stale")).toBeNull();
	expect(screen.queryByText("Old")).toBeNull();
});

test("empty continuations, invalid cursors, denied grants and retry use the current grant", async () => {
	mount();
	const first = range();
	answer(first, page([], false, "p"));
	fireEvent.click(screen.getByText("Show more"));
	answer(range("p"), new Error("InvalidCursor"));
	expect(range()).not.toBe(first);
	answer(range(), page(["Report"]));
	screen.getByText("Report").closest("button")!.focus();
	await userEvent.keyboard("{Enter}");
	expect(await screen.findByText("Unavailable")).toBeTruthy();
	expect(onOpen).not.toHaveBeenCalled();
	openInvitation.mockResolvedValueOnce({ nodeId: "current", kind: "folder" });
	fireEvent.click(screen.getByText("Retry"));
	await waitFor(() => expect(onOpen).toHaveBeenCalledWith("current", "folder"));
	expect(openInvitation).toHaveBeenLastCalledWith(expect.anything(), {
		membershipId: "member",
		role: null,
		grantId: "grant-Report",
	});
});

test("owner and membership changes discard the old subscriptions and open response", async () => {
	const { rerender } = mount();
	const pending = Promise.withResolvers<{ nodeId: string; kind: string }>();
	openInvitation.mockReturnValueOnce(pending.promise);
	answer(range(), page(["Before"]));
	fireEvent.click(screen.getByText("Before"));
	rerender(sidebar("other"));
	expect(range().args).toMatchObject({ membershipId: "other" });
	expect(screen.queryByText("Before")).toBeNull();
	answer(range(), page(["After"]));
	rerender(sidebar("other", true));
	expect(active()).toHaveLength(0);
	expect(screen.queryByText("Shared with you")).toBeNull();
	await act(async () => {
		pending.resolve({ nodeId: "wrong", kind: "file" });
	});
	expect(onOpen).not.toHaveBeenCalled();
	rerender(sidebar("other"));
	expect(screen.queryByText("After")).toBeNull();
	answer(range(), page([]));
	expect(screen.getByText("No invitations yet.")).toBeTruthy();
});

test("Retry replaces the failed page session", () => {
	mount();
	const first = range();
	answer(first, new Error("Could not read the page"));
	expect(screen.getByRole("alert").textContent).toContain("Could not load invitations");
	fireEvent.click(screen.getByText("Retry"));
	expect(range().args.paginationOpts!.id).not.toBe(first.args.paginationOpts!.id);
	answer(range(), page(["Recovered"]));
	expect(screen.getByText("Recovered")).toBeTruthy();
});

test.each(["first", "last"])("only the latest invitation opens when the older reply comes %s", async (order) => {
	mount();
	const older = Promise.withResolvers<{ nodeId: string; kind: string }>();
	const newer = Promise.withResolvers<{ nodeId: string; kind: string }>();
	openInvitation.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
	answer(range(), page(["One", "Two"]));
	fireEvent.click(screen.getByText("One"));
	fireEvent.click(screen.getByText("Two"));
	await act(async () => {
		if (order === "first") older.resolve({ nodeId: "one", kind: "file" });
		newer.resolve({ nodeId: "two", kind: "folder" });
		if (order === "last") older.resolve({ nodeId: "one", kind: "file" });
	});
	expect(onOpen.mock.calls).toEqual([["two", "folder"]]);
	expect(screen.queryByText("Opening…")).toBeNull();
});

test("a later tree selection cancels a pending open without clearing the list", async () => {
	const { rerender } = mount();
	const pending = Promise.withResolvers<{ nodeId: string; kind: string }>();
	openInvitation.mockReturnValueOnce(pending.promise);
	answer(range(), page(["Waiting"]));
	fireEvent.click(screen.getByText("Waiting"));
	rerender(sidebar("member", false, "tree-file"));
	await act(async () => {
		pending.resolve({ nodeId: "old", kind: "file" });
	});
	expect(onOpen).not.toHaveBeenCalled();
	expect(screen.getByText("Waiting")).toBeTruthy();
});

test("a required split keeps a later row and its open until both halves arrive", async () => {
	mount();
	const pending = Promise.withResolvers<{ nodeId: string; kind: string }>();
	openInvitation.mockReturnValueOnce(pending.promise);
	answer(range(), page(["One"], false, "pivot"));
	fireEvent.click(screen.getByText("Show more"));
	answer(range("pivot"), page(["Two"]));
	const row = screen.getByText("Two").closest("button")!;
	fireEvent.click(row);
	answer(range(), { ...page([], false, "pivot"), pageStatus: "SplitRequired", splitCursor: "mid" });
	answer(range(null, "mid"), page(["New"], false, "mid"));
	expect(row.isConnected).toBe(true);
	expect(screen.queryByText("New")).toBeNull();
	answer(range("mid", "pivot"), page(["One"], false, "pivot"));
	await act(async () => {
		pending.resolve({ nodeId: "two", kind: "file" });
	});
	expect(onOpen).toHaveBeenCalledWith("two", "file");
	answer(range("pivot"), new Error("InvalidCursor"));
	expect(screen.queryByText("Two")).toBeNull();
});

test("role loss moves focus back to the Personal tab", () => {
	mount();
	fireEvent.click(screen.getByRole("tab", { name: "Roles" }));
	answer(range(), page(["Shared item"]));
	screen.getByText("Shared item").closest("button")!.focus();
	answer(role(), null);
	expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Personal" }));
});

test("retry restores keyboard focus to the invitation", async () => {
	mount();
	answer(range(), page(["Report"]));
	const row = screen.getByText("Report").closest("button")!;
	fireEvent.click(row);
	(await screen.findByText("Retry")).focus();
	await userEvent.keyboard("{Enter}");
	expect(document.activeElement).toBe(row);
});

test("a delayed keyboard menu activates its first action and Enter runs it", async () => {
	mount();
	answer(range(), page(["Report"]));
	screen.getByText("Report").closest("button")!.focus();
	await userEvent.keyboard("{Shift>}{F10}{/Shift}");
	await waitFor(() => expect(document.activeElement?.getAttribute("role")).toBe("menu"));
	answer(active("files_tree:open_invitation")[0]!, { nodeId: "node", kind: "file" });
	answer(active("files_tree:get_file_node_for_membership")[0]!, {
		_id: "node",
		name: "Current",
		archiveOperationId: null,
	});
	await waitFor(() => expect(screen.getByText("Current").hasAttribute("data-active-item")).toBe(true));
	await userEvent.keyboard("{Enter}");
	expect(menuAction).toHaveBeenCalledOnce();
});

test("a pointer menu keeps no active action and Escape returns to its row", async () => {
	mount();
	answer(range(), page(["Report"]));
	const row = screen.getByText("Report").closest("button")!;
	row.focus();
	fireEvent.contextMenu(row, { button: 2, clientX: 35, clientY: 82 });
	await waitFor(() => expect(document.activeElement?.getAttribute("role")).toBe("menu"));
	answer(active("files_tree:open_invitation")[0]!, { nodeId: "node", kind: "file" });
	answer(active("files_tree:get_file_node_for_membership")[0]!, {
		_id: "node",
		name: "Current",
		archiveOperationId: null,
	});
	await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menu")));
	expect(screen.getByText("Current").hasAttribute("data-active-item")).toBe(false);
	await userEvent.keyboard("{Escape}");
	expect(document.activeElement).toBe(row);
	expect(active("files_tree:open_invitation")).toHaveLength(0);
});

test("the invitation date uses the stronger foreground when focused", async () => {
	mount();
	answer(range(), page(["Report"]));
	const row = screen.getByText("Report").closest("button")!;
	row.focus();
	const date = row.querySelector("time")!;
	const sample = document.createElement("span");
	sample.style.color = "var(--color-fg-09)";
	row.append(sample);
	await waitFor(() => expect(getComputedStyle(date).color).toBe(getComputedStyle(sample).color));
});

test("a narrow sidebar shows menu actions only for the current authorized target", async () => {
	const { container } = mount();
	const label = "A".repeat(150);
	answer(range(), page([label]));
	const section = container.querySelector("section")!;
	section.style.zoom = "2";
	expect(screen.getByRole("searchbox", { name: "Search invitations" }).getAttribute("placeholder")).toBe("Search");
	expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth);
	section.style.zoom = "";
	expect(active("files_tree:get_file_node_for_membership")).toHaveLength(0);
	const row = screen.getByText(label).closest("button")!;
	row.focus();
	await userEvent.keyboard("{Shift>}{F10}{/Shift}");
	await waitFor(() => expect(active("files_tree:open_invitation")).toHaveLength(1));
	const grant = active("files_tree:open_invitation")[0]!;
	expect(grant.args).toMatchObject({ membershipId: "member", role: null, grantId: "grant-" + label });
	answer(grant, { nodeId: "node", kind: "file" });
	const target = active("files_tree:get_file_node_for_membership")[0]!;
	expect(target.args).toEqual({ membershipId: "member", fileNodeId: "node" });
	answer(target, { _id: "node", name: "Current", archiveOperationId: null });
	expect(await screen.findByText("Current")).toBeTruthy();
	answer(grant, null);
	expect(screen.queryByText("Current")).toBeNull();
	expect(screen.getByText("Unavailable")).toBeTruthy();
});

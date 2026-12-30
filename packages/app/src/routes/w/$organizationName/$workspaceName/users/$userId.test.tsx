/**
 * @vitest-environment happy-dom
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentType, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const { queryMock, pageMock, mutationMock, authMock } = vi.hoisted(() => ({
	queryMock: vi.fn(),
	pageMock: vi.fn(),
	mutationMock: vi.fn(),
	authMock: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
	createFileRoute: (_path: string) => (options: unknown) => ({ options, useParams: () => ({ userId: "user_1" }) }),
}));

vi.mock("convex/react", () => ({
	useQuery: (...args: unknown[]) => queryMock(...args),
	usePaginatedQuery: (...args: unknown[]) => pageMock(...args),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@/components/app-auth.tsx", () => ({ AppAuthProvider: { useAuth: () => authMock() } }));

vi.mock("@/components/my-link.tsx", () => ({
	MyLink: (props: { children: ReactNode }) => <a href="#link">{props.children}</a>,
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
	app_convex: { mutation: (...args: unknown[]) => mutationMock(...args) },
	app_convex_api: {
		files_sharing: { get_people_view: "view", list_person_spaces: "spaces", set_space_member: "set_member" },
		users_anagraphics: { get_workspace_member_anagraphic: "person" },
	},
}));

import { Route } from "./$userId.tsx";

const Page = (Route as unknown as { options: { component: ComponentType } }).options.component;

function mockView(view: object | null) {
	queryMock.mockImplementation((query: string, args: unknown) =>
		args === "skip" ? undefined : query === "view" ? view : { displayName: "Ada", email: "ada@example.com" },
	);
}

beforeEach(() => {
	queryMock.mockReset();
	mockView({ kind: "managed", organizationOwnerUserId: "owner_1", personUserId: "user_1" });
	pageMock.mockReset().mockImplementation((_query: string, args: unknown) => ({
		results:
			args === "skip"
				? []
				: [
						{ spaceId: "space_1", name: "team", inTrash: false, level: "read" },
						{ spaceId: "space_2", name: "plans", inTrash: false, level: null },
						{ spaceId: "space_3", name: "old", inTrash: true, level: "write" },
					],
		status: args === "skip" ? "LoadingFirstPage" : "Exhausted",
		loadMore: vi.fn(),
	}));
	mutationMock.mockReset().mockResolvedValue({ _yay: null });
	authMock.mockReturnValue({ userId: "manager_1" });
});

afterEach(cleanup);

describe("RouteUserSpaces", () => {
	test("removes a person from one space and adds them to another, but not to one in Trash", async () => {
		render(<Page />);
		expect(screen.getAllByRole("combobox")).toHaveLength(2);

		fireEvent.click(screen.getByRole("combobox", { name: "Access of Ada to team" }));
		fireEvent.click(await screen.findByRole("option", { name: "No access" }));
		await waitFor(() =>
			expect(mutationMock).toHaveBeenLastCalledWith("set_member", {
				membershipId: "membership_1",
				nodeId: "space_1",
				userId: "user_1",
				level: null,
			}),
		);

		await waitFor(() =>
			expect(screen.getByRole("combobox", { name: "Access of Ada to plans" }).hasAttribute("disabled")).toBe(false),
		);
		fireEvent.click(screen.getByRole("combobox", { name: "Access of Ada to plans" }));
		fireEvent.click(await screen.findByRole("option", { name: "Can edit" }));
		await waitFor(() =>
			expect(mutationMock).toHaveBeenLastCalledWith(
				"set_member",
				expect.objectContaining({ nodeId: "space_2", level: "write" }),
			),
		);
	});

	test("your own page has no control", () => {
		authMock.mockReturnValue({ userId: "user_1" });
		render(<Page />);
		expect(screen.queryByRole("combobox")).toBeNull();
	});

	test("a URL without a real user id shows a message and sends the text to no typed query", () => {
		mockView({ kind: "all", organizationOwnerUserId: "owner_1", personUserId: null });
		render(<Page />);
		expect(screen.getByRole("status").textContent).toBe("This person is not in this workspace.");
		expect(queryMock.mock.calls.filter(([query, args]) => query === "person" && args !== "skip")).toEqual([]);
		expect(pageMock.mock.calls.every(([, args]) => args === "skip")).toBe(true);
	});

	test("asks for no spaces when the caller manages none, and for the organization owner", () => {
		for (const view of [null, { kind: "all", organizationOwnerUserId: "user_1", personUserId: "user_1" }]) {
			mockView(view);
			render(<Page />);
			cleanup();
		}
		expect(pageMock.mock.calls.every(([, args]) => args === "skip")).toBe(true);
	});
});

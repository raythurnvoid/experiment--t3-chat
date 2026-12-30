import { cleanup, fireEvent, render } from "@testing-library/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, expect, test, vi } from "vitest";
import { FilesSidebarArchive } from "./files-sidebar-archive.tsx";

vi.mock("@/lib/app-tenant-context.tsx", () => ({
	AppTenantProvider: { useContext: () => ({ membershipId: "membership" }) },
}));
vi.mock("./files-purge-modal.tsx", () => ({ FilesPurgeModal: () => null }));
vi.mock("convex/react", async (importOriginal) => ({
	...(await importOriginal<typeof import("convex/react")>()),
	useQuery: () => false,
	useQueries: () => ({}),
}));

// Keep the real pager. Trash returns the access decision on the first page.
vi.mock("@/hooks/convex-hooks.ts", () => ({
	useCachedQueries: (queries: Record<number, { query: FunctionReference<"query">; args: { spaceId?: string } }>) => {
		const first = queries[0];
		if (!first) return {};
		const empty = { page: [], isDone: true, continueCursor: "" };
		switch (getFunctionName(first.query)) {
			case "files_tree:list_trash_entries":
				return { 0: { ...empty, status: "ok" } };
			case "files_tree:list_my_spaces":
				return { 0: { ...empty, total: 1, page: [{ _id: "launch", name: "Launch" }] } };
			case "files_tree:list_all_trash_entries":
				return { 0: { ...empty, refused: first.args.spaceId === "launch", spaceName: null, canManage: false } };
		}
	},
}));

afterEach(cleanup);

test("Trash shows Permission denied when access is lost after listing the space", () => {
	const view = render(
		<FilesSidebarArchive
			folderId={null}
			selectedNodeId={null}
			onFolderChange={vi.fn()}
			onOpen={vi.fn()}
			onRestore={vi.fn()}
			onDeleted={vi.fn()}
			onExit={vi.fn()}
		/>,
	);
	expect(view.getByRole("status").textContent).toBe("Trash is empty.");
	fireEvent.click(view.getByRole("button", { name: "Trash by space" }));
	fireEvent.click(view.getByRole("button", { name: "Launch" }));
	expect(view.getByRole("status").textContent).toBe("Permission denied");
});

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { getFunctionName, type FunctionArgs, type FunctionReference, type FunctionReturnType } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { app_local_storage_set_value } from "@/lib/storage.ts";
import { AppHotkeysProvider } from "@/components/app-hotkeys.tsx";
import type { app_convex_api } from "@/lib/app-convex-client.ts";
import { FilesSearchPalette } from "./files-search-palette.tsx";

type SavedArgs = FunctionArgs<typeof app_convex_api.files_nodes.search_saved>;
type SavedRow = FunctionReturnType<typeof app_convex_api.files_nodes.search_saved>["page"][number];

// `savedPages` answers `search_saved` by its clause and folder: each entry is one server page, and
// `undefined` keeps the first page loading. A query with no entry is empty and done. A metadata clause
// answers `search_saved_metadata` with all its pages at once.
const { savedArgsSeen, savedPages, queryPushListeners, navigateMock } = vi.hoisted(() => ({
	savedArgsSeen: [] as SavedArgs[],
	savedPages: new Map<string, SavedRow[][] | undefined>(),
	queryPushListeners: new Set<() => void>(),
	navigateMock: vi.fn().mockResolvedValue(undefined),
}));

const spaces = vi.hoisted(() => ({ general: true, names: [] as string[], rawHits: 0 }));

const saved_key = (
	clause:
		| SavedArgs["clause"]
		| { kind: "metadata"; plan: FunctionArgs<typeof app_convex_api.files_nodes.search_saved_metadata>["plan"] },
	folderPath?: string,
) => JSON.stringify([clause, folderPath ?? null, { kind: "normal", generation: 0 }, 0]);

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => navigateMock,
}));
vi.mock("@/lib/app-tenant-context.tsx", () => ({
	AppTenantProvider: {
		useContext: () => ({
			membershipId: "membership_1",
			workspaceId: "workspace_1",
			organizationName: "team",
			workspaceName: "home",
		}),
	},
}));

// Keep the real palette, filters, and loading UI. Replace only the query boundary.
// Keep the fixed pager results used by this component test.
vi.mock("@/hooks/files-paginated-query-hooks.ts", async () => {
	const { usePaginatedQuery } = await import("convex/react");
	return { useFilesPaginatedQuery: usePaginatedQuery };
});

vi.mock("convex/react", async (importOriginal) => {
	const { useEffect, useState } = await import("react");
	return {
		...(await importOriginal<typeof import("convex/react")>()),
		useConvex: () => ({
			query: async () => [],
			action: async (
				_action: unknown,
				args: FunctionArgs<typeof app_convex_api.files_nodes.search_saved_metadata>,
			) => ({
				_yay: {
					page: (savedPages.get(saved_key({ kind: "metadata", plan: args.plan }, args.folderPath)) ?? []).flat(),
					cursor: null,
					isDone: true,
				},
			}),
		}),
		useQuery: (query: FunctionReference<"query">, args: Record<string, unknown> | "skip") => {
			if (args === "skip") return undefined;
			const name = getFunctionName(query);
			if (name === "files_tree:get_workspace_move_view" || name === "files_metadata:get_workspace_index_view") {
				return { cohortId: null, view: null, generation: 0, searchGeneration: 0 };
			}
			if (name === "organizations_directory:list") return { workspaceIdsPermissionsDict: { workspace_1: "all" } };
			if (name === "files_metadata:get_search_field") return null;
			throw new Error(`Unexpected query: ${name}`);
		},
		useQueries: (queries: Record<string, unknown>) =>
			Object.fromEntries(
				Object.keys(queries).map((id) => [
					id,
					spaces.names.includes(id)
						? { _id: id, name: id, path: "/" + id, archiveOperationId: null, restrictedScopeNodeId: id }
						: [],
				]),
			),
		usePaginatedQuery: (query: FunctionReference<"query">, args: SavedArgs | "skip") => {
			const [, forceRender] = useState(0);
			useEffect(() => {
				const listener = () => forceRender((count) => count + 1);
				queryPushListeners.add(listener);
				return () => {
					queryPushListeners.delete(listener);
				};
			}, []);
			const key =
				args === "skip"
					? "skip"
					: JSON.stringify([args.clause, args.folderPath ?? null, args.savedStream, args.searchGeneration]);
			const [loaded, setLoaded] = useState({ key, pageCount: 1 });
			const pageCount = loaded.key === key ? loaded.pageCount : 1;
			// The input's key and value suggestions page the metadata catalog. They stay empty.
			const name = getFunctionName(query);
			if (name === "files_tree:list_my_spaces") {
				const rows = spaces.names.map((name) => ({ name, _id: name, path: "/" + name, archiveOperationId: null }));
				return {
					firstPage: { general: spaces.general, total: rows.length + Number(spaces.general) },
					results: rows.slice(0, pageCount * 20),
					status: rows.length > pageCount * 20 ? "CanLoadMore" : "Exhausted",
					loadMore: () => setLoaded({ key, pageCount: pageCount + 1 }),
				};
			}
			if (name === "files_metadata:list_search_fields" || name === "files_metadata:list_search_values") {
				return {
					results: [],
					status: args === "skip" ? "LoadingFirstPage" : "Exhausted",
					isLoading: args === "skip",
					loadMore: () => {},
				};
			}
			if (name !== "files_nodes:search_saved") throw new Error(`Unexpected paginated query: ${name}`);
			if (args === "skip") {
				return { results: [], status: "LoadingFirstPage", isLoading: true, loadMore: () => {} };
			}
			savedArgsSeen.push(args);
			const pages = savedPages.has(key) ? savedPages.get(key) : [[]];
			if (pages === undefined) {
				return { results: [], status: "LoadingFirstPage", isLoading: true, loadMore: () => {} };
			}
			return {
				rawHits: args.clause.kind === "content" && spaces.rawHits ? spaces.rawHits : undefined,
				results: pages.slice(0, pageCount).flat(),
				status: pageCount >= pages.length ? "Exhausted" : "CanLoadMore",
				isLoading: false,
				loadMore: () => setLoaded({ key, pageCount: pageCount + 1 }),
			};
		},
	};
});

const saved_row = (path: string, extra: Partial<{ textChunk: string; lineStart: number; locked: boolean }> = {}) =>
	({ kind: "file", nodeId: `node${path}`, path, ...extra }) as SavedRow;

async function open_search(query: string) {
	render(
		<AppHotkeysProvider>
			<FilesSearchPalette />
		</AppHotkeysProvider>,
	);
	fireEvent.click(screen.getByRole("button", { name: "Search files (Ctrl+Shift+F)" }));
	fireEvent.change(await screen.findByRole("combobox"), { target: { value: query } });
}

beforeEach(() => {
	app_local_storage_set_value("app_state::files_spaces::scope::membership_1", { pinned: [], recent: [] });
	spaces.general = true;
	spaces.names = [];
	spaces.rawHits = 0;
	savedArgsSeen.length = 0;
	savedPages.clear();
	queryPushListeners.clear();
	navigateMock.mockClear();
});

afterEach(cleanup);

describe("FilesSearchPalette", () => {
	test("searches 57 spaces in rounds and loads more only in the selected space", async () => {
		spaces.names = Array.from({ length: 56 }, (_, i) => "Space" + (i + 1));
		const clause = { kind: "name", text: "project" } as const;
		savedPages.set(saved_key(clause, "/Space19"), [
			[saved_row("/Space19/project.md")],
			[saved_row("/Space19/project2.md")],
		]);
		savedPages.set(saved_key(clause, "/Space56"), [[saved_row("/Space56/project.md")]]);
		await open_search("project");
		await screen.findByText("20 of 57 spaces searched");
		expect(savedArgsSeen.some((args) => args.folderPath === "/Space20")).toBe(false);
		fireEvent.click(screen.getByRole("button", { name: "More in Space19" }));
		await screen.findByText("/Space19/project2.md");
		fireEvent.click(screen.getByRole("button", { name: "Search next 20 spaces" }));
		await screen.findByText("40 of 57 spaces searched");
		expect(savedArgsSeen.some((args) => args.folderPath === "/Space56")).toBe(false);
		fireEvent.click(screen.getByRole("button", { name: "Search next 17 spaces" }));
		await screen.findByText("57 of 57 spaces searched");
		expect(screen.getByText("/Space56/project.md")).toBeTruthy();
	});

	test("searches pinned spaces before recent ones and drops stale pins", async () => {
		spaces.names = Array.from({ length: 25 }, (_, i) => "Space" + (i + 1));
		app_local_storage_set_value("app_state::files_spaces::scope::membership_1", {
			pinned: ["Gone", "Space25"],
			recent: ["Space24", "Space25"],
		});
		await open_search("project");
		await screen.findByText("20 of 26 spaces searched");
		const paths = [
			...new Set(savedArgsSeen.filter((args) => args.clause.kind === "name").map((args) => args.folderPath)),
		];
		expect(paths.slice(0, 4)).toEqual([undefined, "/Space25", "/Space24", "/Space1"]);
		expect(paths).toHaveLength(20);
		expect(paths).not.toContain("/Gone");
	});

	test("ten pieces from one file prompt one more lookup", async () => {
		spaces.names = ["Launch"];
		spaces.rawHits = 10;
		savedPages.set(saved_key({ kind: "content", text: "project" }, "/Launch"), [
			[saved_row("/Launch/records.txt")],
			[saved_row("/Launch/brief.txt"), saved_row("/Launch/minutes.txt")],
		]);
		await open_search("project");
		await screen.findByText("/Launch/minutes.txt");
		expect(screen.getByText("/Launch/brief.txt")).toBeTruthy();
	});

	test("Enter waits for General even when a private result arrives first", async () => {
		spaces.names = ["Launch"];
		savedPages.set(saved_key({ kind: "name", text: "budget" }), undefined);
		savedPages.set(saved_key({ kind: "name", text: "budget" }, "/Launch"), [[saved_row("/Launch/budget.md")]]);
		await open_search("budget");
		await screen.findByText("/Launch/budget.md");
		fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
		expect(navigateMock).not.toHaveBeenCalled();
	});

	test("a guest can find a space by its own name", async () => {
		spaces.general = false;
		spaces.names = ["Launch"];
		await open_search("launch");
		expect(await screen.findByText("/Launch")).toBeTruthy();
	});

	test("a change to recent spaces keeps loaded results in place", async () => {
		spaces.names = ["Alpha", "Launch"];
		const clause = { kind: "name", text: "budget" } as const;
		for (const name of spaces.names)
			savedPages.set(saved_key(clause, "/" + name), [[saved_row("/" + name + "/budget.md")]]);
		await open_search("budget");
		await screen.findByText("3 of 3 spaces searched");
		act(() =>
			app_local_storage_set_value("app_state::files_spaces::scope::membership_1", { pinned: [], recent: ["Launch"] }),
		);
		expect(screen.getAllByText(/\/budget.md$/).map((el) => el.textContent)).toEqual([
			"/Alpha/budget.md",
			"/Launch/budget.md",
		]);
	});

	test("a guest sees only their spaces and loses a search group with its grant", async () => {
		spaces.general = false;
		spaces.names = ["Launch"];
		spaces.rawHits = 1024;
		savedPages.set(saved_key({ kind: "content", text: "project" }, "/Launch"), [[saved_row("/Launch/records.txt")]]);
		await open_search("project");
		await screen.findByText("1 of 1 spaces searched");
		await waitFor(() =>
			expect(screen.getByRole("group", { name: "Search results" }).getAttribute("aria-busy")).toBe("false"),
		);
		expect(savedArgsSeen.every((args) => args.folderPath === "/Launch")).toBe(true);
		expect(screen.getByText("/Launch/records.txt")).toBeTruthy();
		expect(screen.getByText("Showing the best matches. Add another word to find more.")).toBeTruthy();
		act(() => {
			spaces.names = [];
			queryPushListeners.forEach((listener) => listener());
		});
		await screen.findByText("0 of 0 spaces searched");
		expect(screen.queryByText("/Launch/records.txt")).toBeNull();
	});

	test("plain text shows a Names list and a Contents list, each with its count", async () => {
		savedPages.set(saved_key({ kind: "name", text: "budget" }), [
			[saved_row("/a/budget.md"), saved_row("/b/budget-2026.md")],
			[saved_row("/c/budget-old.md")],
		]);
		savedPages.set(saved_key({ kind: "content", text: "budget" }), [
			[saved_row("/notes.md", { textChunk: "The budget is ready.", lineStart: 4 })],
		]);
		await open_search("budget");

		const names = await screen.findByRole("group", { name: "Names" });
		const contents = screen.getByRole("group", { name: "Contents" });
		expect(within(names).getByText("2+ matches")).toBeTruthy();
		expect(within(names).getByRole("button", { name: /budget\.md/ })).toBeTruthy();
		expect(within(contents).getByText("1 match")).toBeTruthy();
		expect(within(contents).getByText("The budget is ready.")).toBeTruthy();
		expect(screen.getByText("More matches may be available · Add more words to narrow the search")).toBeTruthy();

		// Show more loads the next page. When it is the last one, focus moves to the first new row.
		const showMore = within(names).getByRole("button", { name: "Show more" });
		act(() => showMore.focus());
		fireEvent.click(showMore);
		await waitFor(() => expect(within(names).getByText("3 matches")).toBeTruthy());
		expect(within(names).queryByRole("button", { name: "Show more" })).toBeNull();
		expect(document.activeElement).toBe(within(names).getByRole("button", { name: /budget-old\.md/ }));
		expect(screen.getByText("↑ ↓ Navigate · Enter Open · Esc Close")).toBeTruthy();
	});

	test("counts a file that matches by name and by contents once", async () => {
		savedPages.set(saved_key({ kind: "name", text: "budget" }), [
			[saved_row("/a/budget.md"), saved_row("/b/budget.md")],
		]);
		savedPages.set(saved_key({ kind: "content", text: "budget" }), [
			[saved_row("/a/budget.md", { textChunk: "budget" }), saved_row("/notes.md", { textChunk: "budget" })],
		]);
		await open_search("budget");
		await screen.findByRole("group", { name: "Names" });

		// The status shows in the input and to screen readers.
		expect(screen.getAllByText("3 matches").length).toBeGreaterThan(0);
	});

	test("Enter opens the first Names row", async () => {
		savedPages.set(saved_key({ kind: "name", text: "budget" }), [
			[saved_row("/a/budget.md"), saved_row("/b/budget.md")],
		]);
		savedPages.set(saved_key({ kind: "content", text: "budget" }), [[saved_row("/notes.md", { textChunk: "budget" })]]);
		await open_search("budget");
		await screen.findByRole("button", { name: /\/a\/budget\.md/ });

		fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
		expect(navigateMock.mock.calls.at(-1)?.[0].search({ q: "budget" })).toEqual({
			q: "budget",
			nodeId: "node/a/budget.md",
		});
	});

	test("a locked hit shows the lock and muted text, has no snippet, and opens its page", async () => {
		savedPages.set(saved_key({ kind: "name", text: "plan" }), [[saved_row("/team/plan.md", { locked: true })]]);
		await open_search("plan");

		const row = await screen.findByRole("button", { name: /\/team\/plan\.md/ });
		expect(row.classList.contains("FilesSearchPaletteGroup-item-locked")).toBe(true);
		expect(row.getAttribute("title")).toBe("You don't have access");
		expect(row.querySelector(".lucide-lock")).toBeTruthy();
		expect(row.querySelector(".FilesSearchPaletteGroup-item-snippet")).toBeNull();
		fireEvent.click(row);
		expect(navigateMock.mock.calls.at(-1)?.[0].search({ q: "plan" })).toEqual({
			q: "plan",
			nodeId: "node/team/plan.md",
		});
	});

	test("Use filters in sidebar keeps the words next to a folder", async () => {
		savedPages.set(saved_key({ kind: "name", text: "plan" }, "/docs"), [[saved_row("/docs/plan.md")]]);
		await open_search("file.path:/docs/** plan");
		await screen.findByRole("button", { name: /plan\.md/ });

		// A folder glob alone is refused, so the sidebar needs the words too.
		fireEvent.click(screen.getByRole("button", { name: "Use filters in sidebar" }));
		expect(navigateMock.mock.calls.at(-1)?.[0].search({})).toMatchObject({ q: "file.path:/docs/** plan" });
	});

	test("a private space scopes both name and content hits", async () => {
		savedPages.set(saved_key({ kind: "name", text: "plan" }, "/docs"), [[saved_row("/docs/plan.md")]]);
		await open_search("file.path:/docs/** plan");
		await screen.findByRole("button", { name: /plan\.md/ });
		expect(savedArgsSeen.some((args) => args.clause.kind === "content" && args.folderPath === "/docs")).toBe(true);
	});

	test("shows the problem the search answered for its list", async () => {
		savedPages.set(saved_key({ kind: "name", text: "plan" }, "/missing"), [
			[{ kind: "problem", message: "Folder not found" }],
		]);
		await open_search("file.path:/missing/** plan");

		const names = await screen.findByRole("group", { name: "Names" });
		expect(await within(names).findByText("Folder not found")).toBeTruthy();
		expect(within(names).queryByText(/match/)).toBeNull();
	});

	test("a pasted draft link says how to open it, and Enter opens the draft", async () => {
		await open_search("http://localhost/w/team/home/files?pendingNodeId=draft_1");

		expect(await screen.findByText("This is a link to a draft. Press Enter to open it.")).toBeTruthy();
		expect(savedArgsSeen).toEqual([]);
		fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
		expect(navigateMock.mock.calls.at(-1)?.[0].search({ q: "old" })).toEqual({ q: "old", pendingNodeId: "draft_1" });
	});

	test("an exact path shows its one row", async () => {
		savedPages.set(saved_key({ kind: "path", path: "/docs/plan.md" }), [[saved_row("/docs/plan.md")]]);
		await open_search("/docs/plan.md");

		const matches = await screen.findByRole("group", { name: "Matches" });
		expect(within(matches).getByText("1 match")).toBeTruthy();
		expect(screen.queryByRole("group", { name: "Contents" })).toBeNull();
	});

	test("Enter right after pasting a path or a draft link opens it at once, and a node id link waits", async () => {
		await open_search("/docs/plan.md");
		fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
		expect(navigateMock.mock.calls.at(-1)?.[0]).toMatchObject({
			to: "/w/$organizationName/$workspaceName/files/$",
			params: { _splat: "/docs/plan.md" },
		});
		cleanup();

		await open_search("http://localhost/w/team/home/files?pendingNodeId=draft_1");
		fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
		expect(navigateMock.mock.calls.at(-1)?.[0].search({})).toEqual({ q: undefined, pendingNodeId: "draft_1" });
		cleanup();

		// The node may be in another workspace, so Enter waits for the search, which checks it.
		await open_search("http://localhost/w/team/home/files?nodeId=node_1");
		fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
		expect(navigateMock).toHaveBeenCalledTimes(2);
		expect(screen.getByText(/Still searching/)).toBeTruthy();
	});

	test("a metadata filter shows one list and keeps Use filters in sidebar", async () => {
		const filterRows = [saved_row("/tasks/a.md")];
		savedPages.set(saved_key({ kind: "metadata", plan: { op: "eq", fieldPath: "metadata.status", value: "open" } }), [
			filterRows,
		]);
		await open_search("metadata.status:open");
		// The first Enter turns the typed filter into a chip.
		fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });

		const matches = await screen.findByRole("group", { name: "Matches" });
		expect(await within(matches).findByRole("button", { name: /a\.md/ })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Use filters in sidebar" })).toBeTruthy();
	});

	test("a date in a folder says it matches only the same text", async () => {
		savedPages.set(
			saved_key({ kind: "metadata", plan: { op: "eq", fieldPath: "metadata.due", value: "2026-09-04" } }, "/docs"),
			[[saved_row("/docs/a.md")]],
		);
		await open_search("file.path:/docs/** metadata.due:2026-09-04");
		fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });

		const matches = await screen.findByRole("group", { name: "Matches" });
		expect(await within(matches).findByRole("button", { name: /a.md/ })).toBeTruthy();
		expect(within(matches).getByText("In a folder, a date matches only values written the same way.")).toBeTruthy();
	});

	test("a finished list at the index limit says it shows the top matches", async () => {
		savedPages.set(saved_key({ kind: "name", text: "log" }), [
			Array.from({ length: 1024 }, (_, index) => saved_row(`/logs/log-${index}.txt`)),
		]);
		await open_search("log");

		const names = await screen.findByRole("group", { name: "Names" });
		expect(within(names).getByText("1024 matches")).toBeTruthy();
		expect(within(names).getByText("Showing the best matches. Add another word to find more.")).toBeTruthy();
	});

	test("waits for the names before Enter opens a row", async () => {
		savedPages.set(saved_key({ kind: "name", text: "budget" }), undefined);
		await open_search("budget");
		const names = await screen.findByRole("group", { name: "Names" });
		expect(names.getAttribute("aria-busy")).toBe("true");

		fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
		expect(navigateMock).not.toHaveBeenCalled();
		expect(screen.getByText(/Still searching/)).toBeTruthy();
		act(() => {
			savedPages.set(saved_key({ kind: "name", text: "budget" }), [[saved_row("/budget.md")]]);
			queryPushListeners.forEach((listener) => listener());
		});
		await within(names).findByRole("button", { name: /budget\.md/ });
		fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
		expect(navigateMock).toHaveBeenCalledTimes(1);
	});
});

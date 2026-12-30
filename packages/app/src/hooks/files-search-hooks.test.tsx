import { act, cleanup, renderHook } from "@testing-library/react";
import { getFunctionName, type FunctionArgs, type FunctionReference, type FunctionReturnType } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { app_convex_api, app_convex_Id } from "@/lib/app-convex-client.ts";
import {
	files_sort_text_key,
	type files_sort_Key,
	type files_sort_RowKey,
	type files_sort_Sort,
} from "../../shared/files-sort.ts";
import type { files_table_Filter } from "../../shared/files-table.ts";
import type { files_DirectoryView, files_IndexDirectoryView } from "../../shared/files.ts";
import {
	useFilesSearchSaved,
	useFilesSortedChildren,
	type useFilesSortedChildren_Wanted,
} from "./files-search-hooks.ts";
import { useState } from "react";

type SortedPage = FunctionReturnType<typeof app_convex_api.files_tree.list_tree_children_sorted>;
type SortedRow = SortedPage["page"][number];
type SavedArgs = FunctionArgs<typeof app_convex_api.files_nodes.search_saved>;
type SavedRow = FunctionReturnType<typeof app_convex_api.files_nodes.search_saved>["page"][number];
type MetadataArgs = FunctionArgs<typeof app_convex_api.files_nodes.search_saved_metadata>;

// `sorted.rows` holds every row of each stream, keyed by its full folder, sort and stream scope.
// `paginatedArgsSeen` records the args of every active paginated query.
// `loadingFields` keeps every query of a sort loading. `loadingKeys` keeps one stream loading.
// `pages` gives a stream fixed server pages instead of `rows`. `splitting` keeps a stream past its first
// page in "LoadingMore", like a page that answered SplitRequired. `loadMoreCalls` counts each stream's calls.
// `saved` answers `search_saved` by clause: `argsSeen` records its args, and a clause with no
// answer is empty and done. `search_saved_metadata` answers by `{ kind: "metadata", plan }` with all
// its rows at once ("CanLoadMore" adds a next page), and `metadataArgsSeen` records its args.
// `metadataFails` makes its first page or its next pages fail.
const { paginatedArgsSeen, sorted, saved } = vi.hoisted(() => ({
	paginatedArgsSeen: [] as SortedArgs[],
	sorted: {
		view: { cohortId: null, view: null, generation: 0, searchGeneration: 0 } as
			| FunctionReturnType<typeof app_convex_api.files_tree.get_workspace_move_view>
			| undefined,
		indexView: null as FunctionReturnType<typeof app_convex_api.files_metadata.get_workspace_index_view>,
		rows: new Map<string, SortedRow[]>(),
		loadingFields: new Set<string>(),
		loadingKeys: new Set<string>(),
		pages: new Map<string, SortedRow[][]>(),
		splitting: new Set<string>(),
		refused: new Set<string>(),
		loadMoreCalls: new Map<string, number>(),
		directoryViews: new Map<string, files_IndexDirectoryView>(),
		revision: 0,
		listeners: new Set<() => void>(),
	},
	saved: {
		argsSeen: [] as SavedArgs[],
		metadataArgsSeen: [] as MetadataArgs[],
		metadataFails: null as "first" | "more" | null,
		answers: new Map<
			string,
			{ results: SavedRow[]; status: "LoadingFirstPage" | "LoadingMore" | "CanLoadMore" | "Exhausted" }
		>(),
	},
}));

type SortedArgs = {
	stream: "normal" | "cohort";
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	parentId: app_convex_Id<"files_nodes"> | "root";
	kind: "file" | "folder";
	segment: "value" | "missing";
	restricted: boolean;
	sort: files_sort_Sort;
	filter: files_table_Filter | null;
	namePrefix: string | null;
};

const sorted_key = (args: SortedArgs, directoryView: files_DirectoryView = null) =>
	JSON.stringify([
		args.membershipId,
		args.parentId,
		args.kind,
		args.segment,
		args.restricted,
		args.sort,
		args.filter,
		args.namePrefix,
		args.stream,
		directoryView,
	]);
const sorted_fixture_key = (args: {
	kind: "folder" | "file";
	segment: "value" | "missing";
	field: string;
	direction: "asc" | "desc";
	restricted?: boolean;
	folderId?: typeof FOLDER_ID | "root";
	filter?: files_table_Filter | null;
	namePrefix?: string | null;
	stream?: "normal" | "cohort";
	directoryView?: files_DirectoryView;
}) => {
	const {
		direction,
		field,
		kind,
		segment,
		restricted = false,
		folderId = FOLDER_ID,
		filter = null,
		namePrefix = null,
		stream = "normal",
		directoryView = null,
	} = args;

	return sorted_key(
		{
			membershipId: MEMBERSHIP_ID,
			parentId: folderId,
			kind,
			segment,
			restricted,
			sort: [{ field, direction }],
			filter,
			namePrefix,
			stream,
		},
		directoryView,
	);
};
const notify_sorted = () => {
	sorted.revision++;
	for (const listener of sorted.listeners) listener();
};

// This file tests stream merging with fixed pager results.
vi.mock("./files-paginated-query-hooks.ts", async () => {
	const { usePaginatedQuery } = await import("convex/react");
	return { useFilesPaginatedQuery: usePaginatedQuery };
});

// The cached hooks use the `convex/react` mock below.
vi.mock("@/hooks/convex-hooks.ts", async (importOriginal) => {
	const { useQueries, useQuery } = await import("convex/react");
	return {
		...(await importOriginal<typeof import("@/hooks/convex-hooks.ts")>()),
		useCachedQueries: useQueries,
		useCachedQuery: useQuery,
	};
});

// Answer each query at once from the fixtures.
vi.mock("convex/react", async (importOriginal) => {
	const { useState, useSyncExternalStore } = await import("react");
	const subscribe = (listener: () => void) => {
		sorted.listeners.add(listener);
		return () => sorted.listeners.delete(listener);
	};
	return {
		...(await importOriginal<typeof import("convex/react")>()),
		useQuery: (query: FunctionReference<"query">) => {
			useSyncExternalStore(subscribe, () => sorted.revision);
			if (getFunctionName(query) === "files_metadata:get_workspace_index_view") return sorted.indexView ?? sorted.view;
			return sorted.view;
		},
		useConvex: () => ({
			action: async (_action: unknown, args: MetadataArgs) => {
				saved.metadataArgsSeen.push(args);
				if (saved.metadataFails === (args.cursor === null ? "first" : "more")) throw new Error("Server error");
				const answer = saved.answers.get(JSON.stringify({ kind: "metadata", plan: args.plan }));
				const more = args.cursor === null && answer?.status === "CanLoadMore";
				return { _yay: { page: answer?.results ?? [], cursor: more ? "next" : null, isDone: !more } };
			},
		}),
		usePaginatedQuery: (
			query: FunctionReference<"query">,
			args: SortedArgs | "skip",
			options: { initialNumItems: number },
		) => {
			useSyncExternalStore(subscribe, () => sorted.revision);
			const isSaved = getFunctionName(query) === "files_nodes:search_saved";
			const directoryView: files_DirectoryView = sorted.view?.cohortId
				? { cohortId: sorted.view.cohortId, view: sorted.view.view! }
				: null;
			const key = args === "skip" ? "skip" : sorted_key(args, directoryView);
			const reportedView = sorted.directoryViews.has(key) ? sorted.directoryViews.get(key)! : directoryView;
			const firstPage = { directoryView: reportedView };
			const [loaded, setLoaded] = useState({ key, numItems: options.initialNumItems, pageCount: 1 });
			if (getFunctionName(query) === "files_tree:list_my_spaces")
				return { firstPage: { general: true, total: 1 }, results: [], status: "Exhausted", loadMore: () => {} };
			if (args !== "skip" && !isSaved) paginatedArgsSeen.push(args);
			if (args !== "skip" && isSaved) {
				const savedArgs = args as unknown as SavedArgs;
				saved.argsSeen.push(savedArgs);
				return {
					...(saved.answers.get(JSON.stringify([savedArgs.clause, savedArgs.savedStream])) ??
						saved.answers.get(JSON.stringify(savedArgs.clause)) ?? { results: [], status: "Exhausted" }),
					loadMore: () => {},
				};
			}
			if (sorted.refused.has(key)) {
				return { results: [], status: "LoadingFirstPage", directoryView: undefined, refused: true, loadMore: () => {} };
			}
			const numItems = loaded.key === key ? loaded.numItems : options.initialNumItems;
			const pageCount = loaded.key === key ? loaded.pageCount : 1;
			if (args === "skip" || sorted.loadingFields.has(args.sort[0].field) || sorted.loadingKeys.has(key)) {
				return { results: [], status: "LoadingFirstPage", directoryView: undefined, loadMore: () => {} };
			}

			const countLoadMore = () => sorted.loadMoreCalls.set(key, (sorted.loadMoreCalls.get(key) ?? 0) + 1);
			const loadMore = (more: number) => {
				countLoadMore();
				setLoaded({ key, numItems: numItems + more, pageCount: pageCount + 1 });
			};
			const pages = sorted.pages.get(key);
			if (pages) {
				// Convex keeps the pages before a split page and reports "LoadingMore" until the split ends.
				// It ignores loadMore then.
				if (pageCount > 1 && sorted.splitting.has(key)) {
					return {
						results: pages.slice(0, pageCount - 1).flat(),
						firstPage,
						status: "LoadingMore",
						directoryView: undefined,
						loadMore: countLoadMore,
					};
				}
				return {
					results: pages.slice(0, pageCount).flat(),
					firstPage,
					status: pageCount >= pages.length ? "Exhausted" : "CanLoadMore",
					directoryView: reportedView,
					loadMore,
				};
			}

			// A stream with no fixture is empty and done, like the restricted stream of a member.
			const rows = sorted.rows.get(key) ?? [];
			return {
				results: rows.slice(0, numItems),
				firstPage,
				status: numItems >= rows.length ? "Exhausted" : "CanLoadMore",
				directoryView: reportedView,
				loadMore,
			};
		},
	};
});

const MEMBERSHIP_ID = "membership_1" as app_convex_Id<"organizations_workspaces_users">;
const FOLDER_ID = "folder_1" as app_convex_Id<"files_nodes">;
const NAME_ASC: files_sort_Sort = [{ field: "name", direction: "asc" }];
const NAME_FILTER: files_table_Filter = { kind: "name", field: "name", op: "starts_with", value: "match" };

const row_key = (name: string, part: files_sort_Key | null = [name]): files_sort_RowKey => {
	const nameKey: [string, string] = [files_sort_text_key(name), name];
	return {
		parts: [
			part === null
				? null
				: part[0] === name
					? nameKey
					: part.length > 1 && part.at(-1) === name
						? [part[0], ...nameKey]
						: part,
		],
		nameKey,
	};
};

const saved_row = (args: { kind: "file" | "folder"; name: string; part?: files_sort_Key | null }) => {
	const { kind, name, part = [name] } = args;

	return {
		_id: `node_${name}` as app_convex_Id<"files_nodes">,
		_creationTime: 2,
		name,
		kind,
		updatedAt: 1,
		contentByteSize: kind === "file" ? 42 : null,
		updatedBy: "user_1" as app_convex_Id<"users">,
		contentType: kind === "file" ? "text/markdown" : null,
		sortKey: row_key(name, part),
	} as SortedRow;
};

const locked_row = (args: { kind: "file" | "folder"; name: string; part?: files_sort_Key | null }) => {
	const { updatedBy: _updatedBy, ...row } = saved_row(args) as Extract<SortedRow, { locked: false }>;
	return { ...row, locked: true } as SortedRow;
};

const file_names = (count: number, prefix = "file") =>
	Array.from({ length: count }, (_, index) => `${prefix}-${String(index).padStart(3, "0")}.md`);

beforeEach(() => {
	paginatedArgsSeen.length = 0;
	sorted.view = { cohortId: null, view: null, generation: 0, searchGeneration: 0 };
	sorted.indexView = null;
	sorted.rows.clear();
	sorted.loadingFields.clear();
	sorted.loadingKeys.clear();
	sorted.pages.clear();
	sorted.splitting.clear();
	sorted.loadMoreCalls.clear();
	sorted.directoryViews.clear();
	sorted.refused.clear();
	saved.argsSeen.length = 0;
	saved.metadataArgsSeen.length = 0;
	saved.metadataFails = null;
	saved.answers.clear();
});

afterEach(() => {
	cleanup();
});

/**
 * Keep the wanted counts the way the folder view does: outside the hook.
 */
function useTestWanted() {
	const [wanted, setWanted] = useState<useFilesSortedChildren_Wanted>({ main: null, folders: null });
	return {
		wanted,
		onWantedChange: (next: Partial<useFilesSortedChildren_Wanted>) => setWanted((current) => ({ ...current, ...next })),
	};
}

describe("useFilesSortedChildren", () => {
	const render_sorted = (sort: files_sort_Sort | null) =>
		renderHook(
			(props: { sort: files_sort_Sort | null }) =>
				useFilesSortedChildren({
					membershipId: MEMBERSHIP_ID,
					folderId: FOLDER_ID,
					sort: props.sort,
					filter: null,
					namePrefix: null,
					sortRefused: false,
					...useTestWanted(),
				}),
			{ initialProps: { sort } },
		);
	const render_filtered = (
		sort = NAME_ASC,
		filter: files_table_Filter | null = NAME_FILTER,
		namePrefix: string | null = null,
	) =>
		renderHook(
			(props: {
				membershipId: typeof MEMBERSHIP_ID;
				folderId: typeof FOLDER_ID;
				sort: files_sort_Sort;
				filter: files_table_Filter | null;
				namePrefix: string | null;
			}) => useFilesSortedChildren({ ...props, sortRefused: false, ...useTestWanted() }),
			{
				initialProps: {
					membershipId: MEMBERSHIP_ID,
					folderId: FOLDER_ID,
					sort,
					filter: filter as files_table_Filter | null,
					namePrefix,
				},
			},
		);

	test("starts directory pages before the workspace Move view answers", () => {
		sorted.view = undefined;
		render_sorted(NAME_ASC);
		expect(paginatedArgsSeen.length, "directory pages do not wait for the workspace Move view").toBeGreaterThan(0);
	});

	test("merges matching directory views and holds rows until publication reaches every stream", () => {
		const cohortId = "cohort_1" as app_convex_Id<"files_move_cohorts">;
		sorted.view = { cohortId, view: "before", generation: "cohort_1:before:to_cohort", searchGeneration: 1 };
		const before = { cohortId, view: "before" } as const;
		const after = { cohortId, view: "after" } as const;
		const fixture = { kind: "file", segment: "value", field: "name", direction: "asc" } as const;
		sorted.rows.set(sorted_fixture_key({ ...fixture, directoryView: before }), [
			saved_row({ kind: "file", name: "b.md" }),
		]);
		sorted.rows.set(sorted_fixture_key({ ...fixture, stream: "cohort", directoryView: before }), [
			saved_row({ kind: "file", name: "a.md" }),
		]);
		const afterKey = sorted_fixture_key({ ...fixture, stream: "cohort", directoryView: after });
		sorted.rows.set(afterKey, [saved_row({ kind: "file", name: "c.md" })]);
		sorted.rows.set(sorted_fixture_key({ ...fixture, directoryView: after }), [
			saved_row({ kind: "file", name: "b.md" }),
		]);
		const { result } = render_sorted(NAME_ASC);
		expect(result.current.rows?.map((row) => row.name)).toEqual(["a.md", "b.md"]);
		act(() => {
			sorted.directoryViews.set(afterKey, before);
			sorted.view = { cohortId, view: "after", generation: "cohort_1:after:to_normal", searchGeneration: 2 };
			notify_sorted();
		});
		expect(
			result.current.rows?.map((row) => row.name),
			"different directory views never form one table",
		).toEqual(["a.md", "b.md"]);
		expect(result.current).toMatchObject({ isBusy: true, isDone: false });

		// Both open file streams agree, but the other pairs are already on the next view.
		sorted.directoryViews.set(sorted_fixture_key({ ...fixture, directoryView: after }), before);
		act(notify_sorted);
		expect(result.current.rows?.map((row) => row.name)).toEqual(["a.md", "b.md"]);
		expect(result.current).toMatchObject({ isBusy: true, isDone: false });
		sorted.directoryViews.clear();
		act(notify_sorted);
		expect(result.current.rows?.map((row) => row.name)).toEqual(["b.md", "c.md"]);
		expect(result.current).toMatchObject({ isBusy: false, isDone: true });
	});

	test.each(["before", "after", "idle"] as const)("keeps Show more rows while a Move %s view refills", (view) => {
		const cohortId = "cohort_1" as app_convex_Id<"files_move_cohorts">;
		const initialView =
			view === "before" ? null : { cohortId, view: view === "after" ? ("before" as const) : ("after" as const) };
		const nextView = view === "idle" ? null : { cohortId, view };
		sorted.view =
			initialView === null
				? { cohortId: null, view: null, generation: 0, searchGeneration: 0 }
				: { ...initialView, generation: `cohort_1:${initialView.view}`, searchGeneration: 0 };
		const fixture = { kind: "file", segment: "value", field: "name", direction: "asc" } as const;
		const rows = file_names(150).map((name) => saved_row({ kind: "file", name }));
		sorted.rows.set(sorted_fixture_key({ ...fixture, directoryView: initialView }), rows);
		const { result } = render_sorted(NAME_ASC);
		act(() => result.current.loadMore());
		expect(result.current.rows).toHaveLength(150);

		const nextKey = sorted_fixture_key({ ...fixture, directoryView: nextView });
		sorted.pages.set(nextKey, [rows.slice(0, 100), rows.slice(100)]);
		sorted.splitting.add(nextKey);
		act(() => {
			sorted.view =
				nextView === null
					? { cohortId: null, view: null, generation: 0, searchGeneration: 1 }
					: { ...nextView, generation: `cohort_1:${nextView.view}`, searchGeneration: 1 };
			notify_sorted();
		});
		expect(result.current.rows, "Show more keeps all loaded rows while the Move pages refill").toHaveLength(150);
		expect(result.current.isBusy).toBe(true);
		expect(sorted.loadMoreCalls.get(nextKey)).toBe(1);

		act(() => {
			sorted.splitting.delete(nextKey);
			notify_sorted();
		});
		expect(result.current.rows?.map((row) => row.name)).toEqual(file_names(150));
		expect(result.current.isBusy).toBe(false);
	});

	test("puts folders first and holds a locked row until the loaded rows reach it", () => {
		// Only a folder can be restricted, so the locked rows come from the folders' restricted stream.
		sorted.rows.set(
			sorted_fixture_key({ kind: "folder", segment: "value", field: "name", direction: "asc" }),
			file_names(150).map((name) => saved_row({ kind: "folder", name })),
		);
		const locked = [
			locked_row({ kind: "folder", name: "file-005b.md" }),
			locked_row({ kind: "folder", name: "zz.md" }),
		];
		sorted.rows.set(
			sorted_fixture_key({ kind: "folder", segment: "value", field: "name", direction: "asc", restricted: true }),
			locked,
		);
		sorted.rows.set(sorted_fixture_key({ kind: "file", segment: "value", field: "name", direction: "asc" }), [
			saved_row({ kind: "file", name: "a.md" }),
		]);
		const { result } = render_sorted(NAME_ASC);

		const firstPage = file_names(100);
		firstPage.splice(firstPage.indexOf("file-005.md") + 1, 0, "file-005b.md");
		expect(result.current.rows?.map((row) => row.name)).toEqual(firstPage);
		expect(result.current.rows?.find((row) => row.name === "file-000.md")).toMatchObject({ createdAt: 2 });
		// A locked row has no "Updated by".
		expect(result.current.rows?.find((row) => row.name === "zz.md")).toBeUndefined();
		expect(result.current.rows?.find((row) => row.name === "file-005b.md")).toMatchObject({ updatedBy: null });
		expect(result.current).toMatchObject({ isBusy: false, isDone: false, fieldMode: false, folders: null });

		act(() => result.current.loadMore());
		expect(result.current.rows?.map((row) => row.name)).toEqual([
			...firstPage,
			...file_names(150).slice(100),
			"zz.md",
			"a.md",
		]);
		expect(result.current.isDone).toBe(true);
	});

	test("merges an owner's restricted rows spread by name, two pages per stream, with no repeat or gap", () => {
		const open = file_names(150, "b");
		const restricted = [...file_names(75, "a"), ...file_names(75, "c")];
		sorted.rows.set(
			sorted_fixture_key({ kind: "folder", segment: "value", field: "name", direction: "asc" }),
			open.map((name) => saved_row({ kind: "folder", name })),
		);
		sorted.rows.set(
			sorted_fixture_key({ kind: "folder", segment: "value", field: "name", direction: "asc", restricted: true }),
			restricted.map((name) => saved_row({ kind: "folder", name })),
		);
		const all = [...open, ...restricted].sort();
		const shown: string[][] = [];
		const { result } = renderHook(() => {
			const children = useFilesSortedChildren({
				membershipId: MEMBERSHIP_ID,
				folderId: FOLDER_ID,
				sort: NAME_ASC,
				filter: null,
				namePrefix: null,
				sortRefused: false,
				...useTestWanted(),
			});
			if (children.rows) shown.push(children.rows.map((row) => row.name));
			return children;
		});

		// The first pages end at b-099 and at c-024. The rows past b-099 must wait for the next open page.
		expect(result.current.rows?.map((row) => row.name)).toEqual(all.slice(0, 175));
		act(() => result.current.loadMore());
		expect(result.current.rows?.map((row) => row.name)).toEqual(all);
		expect(result.current.isDone).toBe(true);
		// Every list shown on the way is the start of the full order: no gap and no repeat.
		for (const names of shown) expect(names).toEqual(all.slice(0, names.length));
	});

	test("merges two streams in desc order with equal keys: ties keep the stream order, with no repeat or gap", () => {
		// file.created keeps equal-time ties, so rows of both streams share keys. 50 rows per time.
		const sort: files_sort_Sort = [{ field: "created", direction: "desc" }];
		const time = (index: number) => 100 - Math.floor(index / 50);
		const open = file_names(150, "o");
		const restricted = file_names(150, "r");
		sorted.rows.set(
			sorted_fixture_key({ kind: "folder", segment: "value", field: "created", direction: "desc" }),
			open.map((name, index) => saved_row({ kind: "folder", name, part: [time(index)] })),
		);
		sorted.rows.set(
			sorted_fixture_key({ kind: "folder", segment: "value", field: "created", direction: "desc", restricted: true }),
			restricted.map((name, index) => saved_row({ kind: "folder", name, part: [time(index)] })),
		);
		// Newest first. On a tie the open stream comes first, because it ranks first.
		const all = [0, 1, 2].flatMap((block) => [
			...open.slice(block * 50, block * 50 + 50),
			...restricted.slice(block * 50, block * 50 + 50),
		]);
		const shown: string[][] = [];
		const { result } = renderHook(() => {
			const children = useFilesSortedChildren({
				membershipId: MEMBERSHIP_ID,
				folderId: FOLDER_ID,
				sort,
				filter: null,
				namePrefix: null,
				sortRefused: false,
				...useTestWanted(),
			});
			if (children.rows) shown.push(children.rows.map((row) => row.name));
			return children;
		});

		// Both first pages end on time 99. The restricted rows of time 99 wait: the next open page could
		// still hold open rows of time 99, which come first.
		expect(result.current.rows?.map((row) => row.name)).toEqual(all.slice(0, 150));
		act(() => result.current.loadMore());
		expect(result.current.rows?.map((row) => row.name)).toEqual(all);
		expect(result.current.isDone).toBe(true);
		for (const names of shown) expect(names).toEqual(all.slice(0, names.length));
	});

	test("reads the locked rows in the missing segment of an extension sort", () => {
		const sort: files_sort_Sort = [{ field: "extension", direction: "asc" }];
		const fixture = (kind: "file" | "folder", segment: "value" | "missing", restricted = false) =>
			sorted_fixture_key({ kind, segment, field: "extension", direction: "asc", restricted });
		sorted.rows.set(fixture("folder", "missing"), [saved_row({ kind: "folder", name: "docs", part: null })]);
		sorted.rows.set(fixture("folder", "missing", true), [locked_row({ kind: "folder", name: "beta", part: null })]);
		sorted.rows.set(fixture("file", "value"), [saved_row({ kind: "file", name: "a.md", part: ["md", "a.md"] })]);
		sorted.rows.set(fixture("file", "missing"), [saved_row({ kind: "file", name: "c", part: null })]);
		const { result } = render_sorted(sort);

		// Folders have no extension, so they all sit in the missing segment, by name.
		expect(result.current.rows?.map((row) => row.name)).toEqual(["beta", "docs", "a.md", "c"]);
		expect(result.current.isDone).toBe(true);
		expect(
			paginatedArgsSeen.some(
				(args) => args.kind === "folder" && args.segment === "missing" && args.restricted === true,
			),
		).toBe(true);
		// A file always follows its folder, so files read no restricted stream.
		expect(paginatedArgsSeen.some((args) => args.kind === "file" && args.restricted === true)).toBe(false);
	});

	test("merges the locked rows in a desc sort", () => {
		const sort: files_sort_Sort = [{ field: "name", direction: "desc" }];
		sorted.rows.set(
			sorted_fixture_key({ kind: "folder", segment: "value", field: "name", direction: "desc" }),
			["d.md", "b.md"].map((name) => saved_row({ kind: "folder", name })),
		);
		sorted.rows.set(
			sorted_fixture_key({ kind: "folder", segment: "value", field: "name", direction: "desc", restricted: true }),
			["e.md", "c.md", "a.md"].map((name) => locked_row({ kind: "folder", name })),
		);
		const { result } = render_sorted(sort);

		expect(result.current.rows?.map((row) => row.name)).toEqual(["e.md", "d.md", "c.md", "b.md", "a.md"]);
		expect(result.current.isDone).toBe(true);
	});

	test("keeps loading a stream whose pages are empty but not done, and still fills the page", () => {
		// The restricted stream's first two pages are empty, like pages left empty by access checks. Its
		// rows sort first, so no open row may show before them.
		const open = file_names(150, "b");
		const restricted = file_names(30, "a");
		sorted.pages.set(sorted_fixture_key({ kind: "folder", segment: "value", field: "name", direction: "asc" }), [
			open.slice(0, 100).map((name) => saved_row({ kind: "folder", name })),
			open.slice(100).map((name) => saved_row({ kind: "folder", name })),
		]);
		const restrictedKey = sorted_fixture_key({
			kind: "folder",
			segment: "value",
			field: "name",
			direction: "asc",
			restricted: true,
		});
		sorted.pages.set(restrictedKey, [[], [], restricted.map((name) => saved_row({ kind: "folder", name }))]);
		const { result } = render_sorted(NAME_ASC);

		expect(result.current.rows?.map((row) => row.name)).toEqual([...restricted, ...open.slice(0, 100)]);
		expect(result.current).toMatchObject({ isBusy: false, isDone: false });
		// One call per empty page, and no more.
		expect(sorted.loadMoreCalls.get(restrictedKey)).toBe(2);
	});

	test("waits through a page split with no extra loads, then fills the page", () => {
		const fileKey = sorted_fixture_key({ kind: "file", segment: "value", field: "name", direction: "asc" });
		const names = file_names(150);
		sorted.pages.set(fileKey, [
			names.slice(0, 60).map((name) => saved_row({ kind: "file", name })),
			names.slice(60).map((name) => saved_row({ kind: "file", name })),
		]);
		// The second page answers SplitRequired, so Convex reports "LoadingMore" until the split ends.
		sorted.splitting.add(fileKey);
		const { result } = render_sorted(NAME_ASC);

		// The first 60 rows are fewer than a page, so the hook asks for the next page once and waits.
		expect(result.current.rows?.map((row) => row.name)).toEqual(names.slice(0, 60));
		expect(result.current).toMatchObject({ isBusy: true, isDone: false });
		expect(sorted.loadMoreCalls.get(fileKey)).toBe(1);

		act(() => {
			sorted.splitting.delete(fileKey);
			notify_sorted();
		});
		expect(result.current.rows?.map((row) => row.name)).toEqual(names);
		expect(result.current).toMatchObject({ isBusy: false, isDone: true });
		expect(sorted.loadMoreCalls.get(fileKey)).toBe(1);
	});

	test("shows no files while more folders can load", () => {
		sorted.rows.set(
			sorted_fixture_key({ kind: "folder", segment: "value", field: "name", direction: "asc" }),
			file_names(150, "folder").map((name) => saved_row({ kind: "folder", name })),
		);
		sorted.rows.set(sorted_fixture_key({ kind: "file", segment: "value", field: "name", direction: "asc" }), [
			saved_row({ kind: "file", name: "a.md" }),
		]);
		const { result } = render_sorted(NAME_ASC);

		expect(result.current.rows?.map((row) => row.name)).toEqual(file_names(100, "folder"));

		act(() => result.current.loadMore());
		expect(result.current.rows?.map((row) => row.name)).toEqual([...file_names(150, "folder"), "a.md"]);
	});

	test("keeps folders A to Z when sorting by size, because folders have no size", () => {
		sorted.pages.set(sorted_fixture_key({ kind: "folder", segment: "value", field: "size", direction: "desc" }), [
			[saved_row({ kind: "folder", name: "a", part: null })],
			[saved_row({ kind: "folder", name: "c", part: null })],
		]);
		const files = file_names(101);
		sorted.rows.set(
			sorted_fixture_key({ kind: "file", segment: "value", field: "size", direction: "desc" }),
			files.map((name, i) => saved_row({ kind: "file", name, part: [101 - i, name] })),
		);
		sorted.rows.set(
			sorted_fixture_key({ kind: "folder", segment: "value", field: "size", direction: "desc", restricted: true }),
			[locked_row({ kind: "folder", name: "b", part: null })],
		);
		const { result } = render_sorted([{ field: "size", direction: "desc" }]);

		// The missing segment has not started yet. Its absent reply must not block these pages.
		expect(paginatedArgsSeen.some((args) => args.segment === "missing")).toBe(false);
		expect(result.current.rows?.map((row) => row.name)).toEqual(["a", "b", "c", ...files.slice(0, 100)]);
		expect(result.current).toMatchObject({ isBusy: false, isDone: false });
		act(() => result.current.loadMore());
		expect(result.current.rows?.map((row) => row.name)).toEqual(["a", "b", "c", ...files]);
		expect(result.current).toMatchObject({ isBusy: false, isDone: true });
	});

	test("keeps the last rows while a new sort loads", () => {
		sorted.rows.set(sorted_fixture_key({ kind: "file", segment: "value", field: "name", direction: "asc" }), [
			saved_row({ kind: "file", name: "a.md" }),
			saved_row({ kind: "file", name: "b.md" }),
		]);
		sorted.rows.set(sorted_fixture_key({ kind: "file", segment: "value", field: "updated", direction: "desc" }), [
			saved_row({ kind: "file", name: "b.md", part: [2] }),
			saved_row({ kind: "file", name: "a.md", part: [1] }),
		]);
		const { result, rerender } = render_sorted(NAME_ASC);
		expect(result.current.rows?.map((row) => row.name)).toEqual(["a.md", "b.md"]);

		// A row changes without joining or leaving. The held rows must be the new ones.
		sorted.rows.set(sorted_fixture_key({ kind: "file", segment: "value", field: "name", direction: "asc" }), [
			{ ...saved_row({ kind: "file", name: "a.md" }), updatedAt: 5 },
			saved_row({ kind: "file", name: "b.md" }),
		]);
		act(notify_sorted);
		rerender({ sort: NAME_ASC });

		sorted.loadingFields.add("updated");
		act(notify_sorted);
		rerender({ sort: [{ field: "updated", direction: "desc" }] });
		expect(result.current.rows?.map((row) => row.name)).toEqual(["a.md", "b.md"]);
		expect(result.current.rows?.[0]?.updatedAt).toBe(5);
		expect(result.current.isBusy).toBe(true);
		// The held rows' sort keys belong to the old sort, so the table must label them with it.
		expect(result.current.rowsSort).toEqual(NAME_ASC);

		sorted.loadingFields.clear();
		act(notify_sorted);
		rerender({ sort: [{ field: "updated", direction: "desc" }] });
		expect(result.current.rows?.map((row) => row.name)).toEqual(["b.md", "a.md"]);
		expect(result.current.isBusy).toBe(false);
		expect(result.current.rowsSort).toEqual([{ field: "updated", direction: "desc" }]);
	});

	test("Show more adds a page to the wanted count during a refill", () => {
		const fixture = { kind: "file", segment: "value", field: "name", direction: "asc" } as const;
		const rows = file_names(450).map((name) => saved_row({ kind: "file", name }));
		sorted.rows.set(sorted_fixture_key(fixture), rows);
		const { result } = render_sorted(NAME_ASC);
		act(() => result.current.loadMore());
		act(() => result.current.loadMore());
		expect(result.current.rows).toHaveLength(300);

		const directoryView = { cohortId: "move" as app_convex_Id<"files_move_cohorts">, view: "before" } as const;
		sorted.view = { ...directoryView, generation: "move:before", searchGeneration: 1 };
		const key = sorted_fixture_key({ ...fixture, directoryView });
		sorted.pages.set(key, [
			rows.slice(0, 100),
			rows.slice(100, 200),
			rows.slice(200, 300),
			rows.slice(300, 400),
			rows.slice(400),
		]);
		sorted.splitting.add(key);
		act(notify_sorted);
		expect(result.current.isBusy).toBe(true);
		expect(result.current.rows).toHaveLength(300);
		act(() => result.current.loadMore());
		sorted.splitting.clear();
		act(notify_sorted);
		expect(result.current.rows?.map((row) => row.name)).toEqual(file_names(400));
		expect(result.current).toMatchObject({ isBusy: false, isDone: false });
	});

	test("waits for a sort before it loads anything", () => {
		const { result } = render_sorted(null);

		expect(result.current).toMatchObject({ rows: undefined, isBusy: true, isDone: false });
	});

	test("a field filter reads both folders by name and only matching files by field", () => {
		const filter: files_table_Filter = { kind: "text", field: "metadata.status", op: "is", value: "open" };
		const fixture = { segment: "value", field: "name", direction: "asc" } as const;
		const byField = { ...fixture, filter, namePrefix: "re" };
		const byName = { ...fixture, filter: { ...NAME_FILTER, value: "re" } };
		const match = saved_row({ kind: "folder", name: "reports" });
		// The old field request would miss the folder without the field.
		sorted.rows.set(sorted_fixture_key({ ...byField, kind: "folder" }), [match]);
		sorted.rows.set(sorted_fixture_key({ ...byName, kind: "folder" }), [
			saved_row({ kind: "folder", name: "receipts" }),
			match,
		]);
		const file = { ...byField, kind: "file" } as const;
		sorted.rows.set(sorted_fixture_key(file), [saved_row({ kind: "file", name: "readme.md" })]);
		const { result } = render_filtered(NAME_ASC, filter, "re");

		expect(result.current.fieldMode).toBe(true);
		expect(result.current.rows?.map((row) => row.name)).toEqual(["readme.md"]);
		expect(result.current.folders?.rows?.map((row) => row.name)).toEqual(["receipts", "reports"]);
		const expected = (["normal", "cohort"] as const).flatMap((stream) => [
			sorted_fixture_key({ ...file, stream }),
			sorted_fixture_key({ ...byName, kind: "folder", stream }),
			sorted_fixture_key({ ...byName, kind: "folder", stream, restricted: true }),
		]);
		expect(new Set(paginatedArgsSeen.map((args) => sorted_key(args)))).toEqual(new Set(expected));
	});

	test("keeps held rows in their own list when switching between name and a field", () => {
		const field = { field: "metadata.priority", direction: "desc" } as const;
		const folder = saved_row({ kind: "folder", name: "docs" });
		const file = saved_row({ kind: "file", name: "a.md", part: [1] });
		sorted.rows.set(sorted_fixture_key({ kind: "folder", segment: "value", ...NAME_ASC[0]! }), [folder]);
		sorted.rows.set(sorted_fixture_key({ kind: "file", segment: "value", ...field }), [file]);
		const { result, rerender } = render_sorted(NAME_ASC);
		expect(result.current.rows?.map((row) => row.target.id)).toEqual([folder._id]);

		sorted.loadingFields.add(field.field);
		rerender({ sort: [field] });
		expect.soft(result.current).toMatchObject({ rows: undefined, isBusy: true, isShowingHeldRows: false });
		expect(result.current.folders?.rows?.map((row) => row.target.id)).toEqual([folder._id]);
		sorted.loadingFields.clear();
		act(notify_sorted);
		expect(result.current.rows?.map((row) => row.target.id)).toEqual([file._id]);

		sorted.loadingFields.add("name");
		rerender({ sort: NAME_ASC });
		expect(result.current).toMatchObject({ rows: undefined, folders: null, isBusy: true, isShowingHeldRows: false });
	});

	test("a descending field sort keeps open and locked folders A to Z across pages", () => {
		const folders = { kind: "folder", segment: "value", field: "name", direction: "asc" } as const;
		const names = file_names(220, "folder");
		sorted.rows.set(
			sorted_fixture_key(folders),
			names.filter((_, i) => i % 2 === 0).map((name) => saved_row({ kind: "folder", name })),
		);
		sorted.rows.set(
			sorted_fixture_key({ ...folders, restricted: true }),
			names.filter((_, i) => i % 2 === 1).map((name) => locked_row({ kind: "folder", name })),
		);
		const field = { field: "metadata.priority", direction: "desc" } as const;
		sorted.rows.set(sorted_fixture_key({ ...field, kind: "file", segment: "value" }), [
			saved_row({ kind: "file", name: "z.md", part: [2] }),
			saved_row({ kind: "file", name: "a.md", part: [1] }),
		]);
		const { result } = render_sorted([field]);
		expect(result.current.rows?.map((row) => row.name)).toEqual(["z.md", "a.md"]);
		expect(result.current.folders?.rows?.map((row) => row.name)).toEqual(names.slice(0, 199));
		expect(result.current.folders?.isDone).toBe(false);

		act(() => result.current.folders!.loadMore());
		expect(sorted.loadMoreCalls.get(sorted_fixture_key(folders))).toBe(1);
		expect(result.current.folders?.rows?.map((row) => row.target.id)).toEqual(names.map((name) => "node_" + name));
		expect(result.current.folders).toMatchObject({ isBusy: false, isDone: true });
	});

	test("field pages wait for their own matching views while folders stay ready", () => {
		const field = { field: "metadata.priority", direction: "desc" } as const;
		const file = { ...field, kind: "file", segment: "value" } as const;
		const normal = sorted_fixture_key(file);
		const cohort = sorted_fixture_key({ ...file, stream: "cohort" });
		const cohortId = "index_run" as app_convex_Id<"files_index_runs">;
		const tag = { cohortId, view: "before" } as const;
		sorted.rows.set(normal, [saved_row({ kind: "file", name: "old.md", part: [1] })]);
		sorted.loadingKeys.add(cohort);
		const { result } = render_sorted([field]);
		expect(result.current).toMatchObject({ rows: undefined, isBusy: true, isDone: false });
		expect(result.current.folders).toMatchObject({ rows: [], isBusy: false, isDone: true });

		// An exhausted empty cohort is a reply. The skipped twin never answers.
		sorted.loadingKeys.clear();
		act(notify_sorted);
		expect(result.current).toMatchObject({ rows: [{ name: "old.md" }], isBusy: false, isDone: true });

		sorted.rows.set(normal, [saved_row({ kind: "file", name: "new.md", part: [2] })]);
		sorted.directoryViews.set(normal, tag);
		act(notify_sorted);
		expect(result.current).toMatchObject({ rows: [{ name: "old.md" }], isBusy: true, isDone: false });
		sorted.directoryViews.set(cohort, { cohortId, view: "after" });
		act(notify_sorted);
		expect(result.current).toMatchObject({ rows: [{ name: "old.md" }], isBusy: true, isDone: false });

		sorted.directoryViews.set(cohort, tag);
		act(notify_sorted);
		expect(result.current).toMatchObject({ rows: [{ name: "new.md" }], isBusy: false, isDone: true });
		expect(result.current.folders).toMatchObject({ rows: [], isBusy: false, isDone: true });
	});

	test.each(["root", FOLDER_ID] as const)(
		"clears both lists in %s before the new page answers and refills each to its own count",
		(folderId) => {
			const field = { field: "metadata.priority", direction: "desc" } as const;
			const scope = { folderId, segment: "value" } as const;
			const file = sorted_fixture_key({ ...scope, kind: "file", ...field });
			const folder = sorted_fixture_key({ ...scope, kind: "folder", field: "name", direction: "asc" });
			const files = file_names(350).map((name, i) => saved_row({ kind: "file", name, part: [350 - i] }));
			const folders = file_names(250, "folder").map((name) => saved_row({ kind: "folder", name }));
			sorted.rows.set(file, files);
			sorted.rows.set(folder, folders);
			const { result } = renderHook(() =>
				useFilesSortedChildren({
					membershipId: MEMBERSHIP_ID,
					folderId,
					sort: [field],
					filter: null,
					namePrefix: null,
					sortRefused: false,
					...useTestWanted(),
				}),
			);
			sorted.loadingKeys.add(folder);
			act(notify_sorted);
			act(() => result.current.loadMore());
			act(() => result.current.loadMore());
			expect(result.current.rows).toHaveLength(300);
			expect(result.current.folders?.rows).toHaveLength(100);
			expect(result.current.folders?.isBusy).toBe(true);

			sorted.loadingKeys.clear();
			sorted.loadingKeys.add(file);
			act(notify_sorted);
			act(() => result.current.folders!.loadMore());
			expect(result.current.folders?.rows).toHaveLength(200);
			expect(result.current.rows).toHaveLength(300);
			expect(result.current.isBusy).toBe(true);

			sorted.refused.add(folderId === "root" ? folder : file);
			act(notify_sorted);
			const cleared = { rows: [], isShowingHeldRows: false, isBusy: false, isDone: true };
			expect(result.current).toMatchObject(cleared);
			expect(result.current.folders).toMatchObject(cleared);

			// A new view starts the pagers over. No held file may return while its first page is missing.
			const cohortId = "move" as app_convex_Id<"files_move_cohorts">;
			const directoryView = { cohortId, view: "after" } as const;
			sorted.view = { ...directoryView, generation: "move:after", searchGeneration: 1 };
			const newFile = sorted_fixture_key({ ...scope, kind: "file", ...field, directoryView });
			const newFolder = sorted_fixture_key({
				...scope,
				kind: "folder",
				field: "name",
				direction: "asc",
				directoryView,
			});
			sorted.rows.set(newFile, files);
			sorted.rows.set(newFolder, folders);
			sorted.refused.clear();
			sorted.loadingKeys.add(newFile);
			act(notify_sorted);
			expect(result.current.rows).toBeUndefined();
			expect(result.current.folders?.rows?.map((row) => row.target.id)).toEqual(
				folders.slice(0, 200).map((row) => row._id),
			);
			sorted.loadingKeys.clear();
			act(notify_sorted);
			expect(result.current.rows?.map((row) => row.target.id)).toEqual(files.slice(0, 300).map((row) => row._id));
		},
	);

	test("a built-in filter reads value segments with the name prefix, and the twin", () => {
		const filter: files_table_Filter = { kind: "extension", field: "extension", op: "is", value: "md" };
		sorted.rows.set(
			sorted_fixture_key({ kind: "file", segment: "value", field: "name", direction: "asc", filter, namePrefix: "re" }),
			[saved_row({ kind: "file", name: "report.md" })],
		);
		const { result } = render_filtered(NAME_ASC, filter, "re");

		expect(result.current.rows?.map((row) => row.name)).toEqual(["report.md"]);
		expect(result.current.isDone).toBe(true);
		expect(paginatedArgsSeen.every((args) => args.segment === "value" && args.namePrefix === "re")).toBe(true);
		expect(new Set(paginatedArgsSeen.map((args) => args.restricted))).toEqual(new Set([false, true]));
	});

	test("holds the old filter label while applying and clears rows on a folder or membership change", () => {
		const nextFilter: files_table_Filter = { kind: "name", field: "name", op: "starts_with", value: "later" };
		sorted.rows.set(
			sorted_fixture_key({ kind: "file", segment: "value", field: "name", direction: "asc", filter: NAME_FILTER }),
			file_names(5, "match").map((name) => saved_row({ kind: "file", name })),
		);
		sorted.loadingKeys.add(
			sorted_fixture_key({ kind: "file", segment: "value", field: "name", direction: "asc", filter: nextFilter }),
		);
		const { result, rerender } = render_filtered();
		expect(result.current.rows).toHaveLength(5);
		rerender({
			membershipId: MEMBERSHIP_ID,
			folderId: FOLDER_ID,
			sort: NAME_ASC,
			filter: nextFilter,
			namePrefix: null,
		});
		expect(result.current.rowsFilter).toEqual(NAME_FILTER);
		expect(result.current.rows).toHaveLength(5);
		expect(result.current.isBusy).toBe(true);
		// The new folder is still loading, so nothing of the old folder may show.
		sorted.loadingFields.add("name");
		rerender({
			membershipId: MEMBERSHIP_ID,
			folderId: "folder_2" as typeof FOLDER_ID,
			sort: NAME_ASC,
			filter: nextFilter,
			namePrefix: null,
		});
		expect(result.current.rows).toBeUndefined();
	});

	test("holds the old name prefix while only the prefix changes", () => {
		const filter: files_table_Filter = { kind: "extension", field: "extension", op: "is", value: "md" };
		sorted.rows.set(
			sorted_fixture_key({ kind: "file", segment: "value", field: "name", direction: "asc", filter, namePrefix: "re" }),
			[saved_row({ kind: "file", name: "report.md" })],
		);
		sorted.loadingKeys.add(
			sorted_fixture_key({
				kind: "file",
				segment: "value",
				field: "name",
				direction: "asc",
				filter,
				namePrefix: "rep",
			}),
		);
		const { result, rerender } = render_filtered(NAME_ASC, filter, "re");
		expect(result.current.rowsNamePrefix).toBe("re");

		rerender({ membershipId: MEMBERSHIP_ID, folderId: FOLDER_ID, sort: NAME_ASC, filter, namePrefix: "rep" });
		// The filter and the sort did not change, so only the prefix tells the table these rows are held.
		expect(result.current).toMatchObject({
			rowsFilter: filter,
			rowsSort: NAME_ASC,
			rowsNamePrefix: "re",
			isBusy: true,
		});
		expect(result.current.rows?.map((row) => row.name)).toEqual(["report.md"]);
	});
});

describe("useFilesSearchSaved", () => {
	const render_search = (searchQuery: string, withContents = true) =>
		renderHook(() => useFilesSearchSaved({ membershipId: MEMBERSHIP_ID, searchQuery, withContents }));
	const saved_match = (path: string, extra: Record<string, unknown> = {}) =>
		({ kind: "file", nodeId: `node_${path}`, path, ...extra }) as SavedRow;

	test("content search follows index publication while name search keeps the tree view", () => {
		const cohortId = "index_search" as app_convex_Id<"files_index_runs">;
		const before = "index_search:before:to_cohort";
		const after = "index_search:after:to_normal";
		sorted.indexView = { cohortId, view: "before", generation: before, searchGeneration: 6 };
		const clause = { kind: "content", text: "plan" };
		for (const view of ["before", "after"] as const)
			saved.answers.set(
				JSON.stringify([clause, { kind: "cohort", cohortId, view, generation: view === "before" ? before : after }]),
				{
					results: [saved_match(view === "before" ? "/old.md" : "/new.md")],
					status: "Exhausted",
				},
			);
		const { result } = render_search("plan");
		expect(saved.argsSeen.filter((args) => args.clause.kind === "name").map((args) => args.savedStream)).toEqual([
			{ kind: "normal", generation: 0 },
		]);
		expect(
			result.current.contents,
			"content search reads the complete selected index before publication",
		).toMatchObject({
			rows: [{ path: "/old.md" }],
			status: "done",
		});
		act(() => {
			sorted.indexView = { cohortId, view: "after", generation: after, searchGeneration: 7 };
			notify_sorted();
		});
		expect(result.current.contents).toMatchObject({ rows: [{ path: "/new.md" }], status: "done" });
	});

	test("keeps selected saved matches and restarts search at publication", () => {
		const cohortId = "cohort_search" as app_convex_Id<"files_move_cohorts">;
		const before = "cohort_search:before:to_cohort";
		const after = "cohort_search:after:to_normal";
		sorted.view = { cohortId, view: "before", generation: before, searchGeneration: 4 };
		const clause = { kind: "name", text: "plan" };
		saved.answers.set(JSON.stringify([clause, { kind: "normal", generation: before }]), {
			results: [saved_match("/normal-plan.md")],
			status: "Exhausted",
		});
		saved.answers.set(JSON.stringify([clause, { kind: "cohort", cohortId, view: "before", generation: before }]), {
			results: [saved_match("/old-plan.md")],
			status: "Exhausted",
		});
		const { result } = render_search("plan", false);
		expect(
			result.current.names.rows.map((row) => row.path),
			"selected saved matches remain visible during a linked move",
		).toEqual(["/normal-plan.md", "/old-plan.md"]);
		saved.answers.set(JSON.stringify([clause, { kind: "cohort", cohortId, view: "after", generation: after }]), {
			results: [saved_match("/new-plan.md")],
			status: "Exhausted",
		});
		act(() => {
			sorted.view = { cohortId, view: "after", generation: after, searchGeneration: 5 };
			notify_sorted();
		});
		expect(result.current.names.rows.map((row) => row.path)).toEqual(["/new-plan.md"]);
		expect(saved.argsSeen.at(-1)).toMatchObject({
			searchGeneration: 5,
			savedStream: { kind: "cohort", view: "after", generation: after },
		});
	});

	test("waits for the saved view and ends a refused search", () => {
		sorted.view = undefined;
		const { result } = render_search("plan");
		expect(result.current.names.status).toBe("loading");
		expect(saved.argsSeen).toEqual([]);
		act(() => {
			sorted.view = null;
			notify_sorted();
		});
		expect(result.current.names).toMatchObject({ rows: [], status: "done" });
	});

	test("plain text asks for names and contents in two lists", () => {
		saved.answers.set(JSON.stringify({ kind: "name", text: "readme" }), {
			results: [saved_match("/a/readme.md")],
			status: "CanLoadMore",
		});
		saved.answers.set(JSON.stringify({ kind: "content", text: "README.md" }), {
			results: [
				saved_match("/b/notes.md", { textChunk: "see README.md", lineStart: 3 }),
				saved_match("/b/notes.md", { textChunk: "README.md again", lineStart: 9 }),
			],
			status: "Exhausted",
		});
		const { result } = render_search("README.md");

		expect(saved.argsSeen.map((args) => args.clause)).toEqual([
			{ kind: "exact_name", text: "README.md" },
			{ kind: "name", text: "readme" },
			{ kind: "content", text: "README.md" },
		]);
		expect(result.current).toMatchObject({ mode: "search", isExact: false });
		expect(result.current.names).toMatchObject({
			rows: [{ path: "/a/readme.md" }],
			status: "more",
			isLoadingMore: false,
			problem: null,
		});
		// A file shows once in the contents list, with its first chunk.
		expect(result.current.contents).toMatchObject({
			rows: [{ path: "/b/notes.md", lineStart: 3 }],
			status: "done",
		});
	});

	test("a space scopes names and contents, and shows the folder problem", () => {
		saved.answers.set(JSON.stringify({ kind: "name", text: "plan" }), {
			results: [{ kind: "problem", message: "Folder not found" }],
			status: "Exhausted",
		});
		const { result } = render_search("file.path:/docs/** plan");

		expect(saved.argsSeen).toEqual([
			{
				membershipId: MEMBERSHIP_ID,
				clause: { kind: "name", text: "plan" },
				folderPath: "/docs",
				savedStream: { kind: "normal", generation: 0 },
				searchGeneration: 0,
			},
			{
				membershipId: MEMBERSHIP_ID,
				clause: { kind: "content", text: "plan" },
				folderPath: "/docs",
				savedStream: { kind: "normal", generation: 0 },
				searchGeneration: 0,
			},
		]);
		expect(result.current.contents).not.toBe("folder");
		expect(result.current.names).toMatchObject({ rows: [], status: "done", problem: "Folder not found" });
		// The sidebar asks for no contents list.
		expect(render_search("plan", false).result.current.contents).toBeNull();

		// `/*` asks for the folder's direct children only.
		saved.argsSeen.length = 0;
		render_search("file.path:/docs/* plan");
		expect(saved.argsSeen.map((args) => [args.clause, args.folderPath])).toEqual([
			[{ kind: "name", text: "plan", childrenOnly: true }, "/docs"],
		]);
	});

	test("a file.content chip runs the contents search as its only list", () => {
		saved.answers.set(JSON.stringify({ kind: "content", text: "annual report" }), {
			results: [saved_match("/notes.md")],
			status: "Exhausted",
		});
		const { result } = render_search('file.content:"annual report"', false);

		expect(saved.argsSeen.map((args) => args.clause)).toEqual([{ kind: "content", text: "annual report" }]);
		expect(result.current.contentText).toBe("annual report");
		expect(result.current.names.rows.map((row) => row.path)).toEqual(["/notes.md"]);
		expect(result.current.contents).toBeNull();
	});

	test("a path or id asks for that node with no folder", () => {
		const { result } = render_search("file.path:/docs/** /Notes/a.md");

		expect(saved.argsSeen).toEqual([
			{
				membershipId: MEMBERSHIP_ID,
				clause: { kind: "path", path: "/Notes/a.md" },
				savedStream: { kind: "normal", generation: 0 },
				searchGeneration: 0,
			},
		]);
		expect(result.current.isExact).toBe(true);
		expect(result.current.contents).toBeNull();
	});

	test("a metadata chip merges its plans into one list", async () => {
		const { result } = render_search("file.path:/docs/** metadata.count:3");
		await act(async () => {});

		expect(saved.argsSeen).toEqual([]);
		expect(saved.metadataArgsSeen.map((args) => [args.plan.op, args.folderPath])).toEqual([
			["eq", "/docs"],
			["eq", "/docs"],
		]);
		expect(result.current.contents).toBeNull();
		expect(result.current.names.status).toBe("done");
	});

	test("a draft link and an invalid filter ask for nothing", () => {
		expect(render_search("http://localhost/w/org/ws/files?pendingNodeId=draft_1").result.current).toMatchObject({
			mode: "draft",
		});
		expect(render_search("metadata.:x").result.current.mode).toBe("invalid");
		expect(saved.argsSeen).toEqual([]);
	});

	test("a finished list at the index limit says it shows the top matches", () => {
		saved.answers.set(JSON.stringify({ kind: "name", text: "log" }), {
			results: Array.from({ length: 1024 }, (_, index) => saved_match(`/logs/log-${index}.txt`)),
			status: "Exhausted",
		});

		expect(render_search("log").result.current.names.isTopMatches).toBe(true);
	});

	test("a metadata list has no index limit, so it never says it shows the top matches", async () => {
		saved.answers.set(
			JSON.stringify({ kind: "metadata", plan: { op: "eq", fieldPath: "metadata.status", value: "open" } }),
			{
				results: Array.from({ length: 1024 }, (_, index) => saved_match(`/tasks/task-${index}.md`)),
				status: "Exhausted",
			},
		);

		const { result } = render_search("metadata.status:open");
		await act(async () => {});
		expect(result.current.names).toMatchObject({ status: "done", isTopMatches: false });
		expect(result.current.names.rows).toHaveLength(1024);
	});

	test("a failed metadata search ends with a problem instead of loading forever", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		saved.metadataFails = "first";

		const { result } = render_search("metadata.status:open");
		await act(async () => {});
		expect(result.current.names).toMatchObject({
			rows: [],
			status: "done",
			isLoadingMore: false,
			problem: "The search failed. Search again.",
		});
		consoleError.mockRestore();
	});

	test("a failed next metadata page keeps the rows and stops loading more", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		saved.answers.set(
			JSON.stringify({ kind: "metadata", plan: { op: "eq", fieldPath: "metadata.status", value: "open" } }),
			{ results: [saved_match("/tasks/a.md")], status: "CanLoadMore" },
		);
		saved.metadataFails = "more";

		const { result } = render_search("metadata.status:open");
		await act(async () => {});
		expect(result.current.names).toMatchObject({ status: "more", isLoadingMore: false });
		await act(async () => result.current.names.loadMore());
		expect(result.current.names).toMatchObject({
			status: "done",
			isLoadingMore: false,
			problem: "The search failed. Search again.",
		});
		expect(result.current.names.rows.map((row) => row.path)).toEqual(["/tasks/a.md"]);
		consoleError.mockRestore();
	});

	test("a list says when its next page is loading", () => {
		saved.answers.set(JSON.stringify({ kind: "name", text: "plan" }), {
			results: [saved_match("/plan.md")],
			status: "LoadingMore",
		});

		expect(render_search("plan").result.current.names).toMatchObject({ status: "more", isLoadingMore: true });
	});

	test("a date in a folder asks for the typed text only and says so", () => {
		const { result } = render_search("file.path:/docs/** metadata.due:2026-09-04");

		// A folder cannot scope the range plan that finds dates stored with a time.
		expect(saved.metadataArgsSeen.map((args) => [args.plan, args.folderPath])).toEqual([
			[{ op: "eq", fieldPath: "metadata.due", value: "2026-09-04" }, "/docs"],
		]);
		expect(result.current.isFolderDate).toBe(true);

		saved.metadataArgsSeen.length = 0;
		expect(render_search("metadata.due:2026-09-04").result.current.isFolderDate).toBe(false);
		expect(saved.metadataArgsSeen.map((args) => args.plan.op)).toEqual(["eq", "range"]);
	});

	test("the root folder scopes nothing, so a range and a date run in full", () => {
		const range = render_search("file.path:/** metadata.priority:>2").result.current;
		const date = render_search("file.path:/** metadata.due:2026-09-04").result.current;

		expect(range.mode).toBe("search");
		expect(date.isFolderDate).toBe(false);
		expect(saved.metadataArgsSeen.map((args) => args.plan.op)).toEqual(["range", "eq", "range"]);
	});
});

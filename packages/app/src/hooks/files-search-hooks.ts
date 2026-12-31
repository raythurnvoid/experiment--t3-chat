import { useEffect, useMemo, useState } from "react";
import { app_local_storage_get_value } from "@/lib/storage.ts";
import { useConvex, useQueries, type UsePaginatedQueryResult } from "convex/react";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { useFn } from "./utils-hooks.ts";
import { useFilesSavedIndexView, useFilesSavedView } from "./files-saved-view-hooks.ts";
import { useFilesPaginatedQuery } from "./files-paginated-query-hooks.ts";
import { app_convex_api, type app_convex_Doc, type app_convex_Id } from "@/lib/app-convex-client.ts";
import { detect_search_query_mode, search_free_text, search_path_filter } from "@/lib/files-search.ts";
import {
	files_TEXT_SEARCH_MAX_RESULTS,
	type files_IndexDirectoryView,
	type files_IndexStream,
} from "../../shared/files.ts";
import {
	files_search_query_folder_path,
	files_search_query_parse,
	files_search_query_to_plans,
} from "../../shared/files-search-query.ts";
import { files_sort_compare, type files_sort_RowKey, type files_sort_Sort } from "../../shared/files-sort.ts";
import { files_table_metadata_field, type files_table_Filter } from "../../shared/files-table.ts";

const FILES_SEARCH_SAVED_PAGE_SIZE = 50;
const FILES_SEARCH_ROUND_SIZE = 20;

/**
 * Pick the spaces that one search reads. A search across spaces goes in rounds of 20 spaces: General
 * first, then the pinned spaces, then the ones opened last, then the others. `next` adds a round.
 */
export function useFilesSearchRound(args: {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	directory: ReturnType<typeof useFilesSearchSaved>["directory"];
	scope: string;
}) {
	const { membershipId, directory, scope } = args;

	const [round, setRound] = useState({ scope, wanted: FILES_SEARCH_ROUND_SIZE });
	const wanted = round.scope === scope ? round.wanted : FILES_SEARCH_ROUND_SIZE;

	// Keep the order while a person opens hits. Recheck access separately, even for pinned spaces.
	const [selection, setSelection] = useState(() => ({
		scope,
		membershipId,
		preferences: app_local_storage_get_value(`app_state::files_spaces::scope::${membershipId}`),
	}));
	if (selection.scope !== scope || selection.membershipId !== membershipId) {
		setSelection({
			scope,
			membershipId,
			preferences: app_local_storage_get_value(`app_state::files_spaces::scope::${membershipId}`),
		});
	}
	const preferences = selection.preferences;

	const enabled = !!directory.firstPage;
	const preferred = useMemo(
		() => (enabled ? [...new Set([...preferences.pinned, ...preferences.recent])].slice(0, wanted) : []),
		[preferences, wanted, enabled],
	);

	// Stored IDs are only hints. Resolve each through the current membership before showing a name.
	const priority = useQueries(
		useMemo(
			() =>
				Object.fromEntries(
					preferred.map((fileNodeId) => [
						fileNodeId,
						{ query: app_convex_api.files_tree.get_file_node_for_membership, args: { membershipId, fileNodeId } },
					]),
				),
			[preferred, membershipId],
		),
	) as Record<
		string,
		FunctionReturnType<typeof app_convex_api.files_tree.get_file_node_for_membership> | undefined | Error
	>;

	const first = directory.firstPage;
	const hasGeneral = first?.general === true;
	const total = first?.total ?? 0;

	const byId = new Map<
		string,
		{ _id: app_convex_Id<"files_nodes">; name: string; path: string; archiveOperationId: string | null }
	>();
	for (const id of preferred) {
		const node = priority[id];
		if (node && !(node instanceof Error) && node.restrictedScopeNodeId === id && node._id === id) byId.set(id, node);
	}
	for (const row of directory.results) byId.set(row._id, row);
	const spaces = [...byId].slice(0, wanted - Number(hasGeneral));
	const loading = !first || preferred.some((id) => priority[id] === undefined);
	const count = Math.min(wanted, total);

	const next = () => setRound({ scope, wanted: wanted + FILES_SEARCH_ROUND_SIZE });

	useEffect(() => {
		if (spaces.length + Number(hasGeneral) < count && directory.status === "CanLoadMore")
			directory.loadMore(FILES_SEARCH_ROUND_SIZE);
	}, [spaces.length, hasGeneral, count, directory]);

	return {
		spaces,
		loading,
		count,
		total,
		hasGeneral,
		next,
		nextCount: Math.min(FILES_SEARCH_ROUND_SIZE, total - count),
	};
}

type FilesSearchSavedResult = FunctionReturnType<typeof app_convex_api.files_nodes.search_saved>["page"][number];

// The inferred return type merges the row shapes of the handler branches and drops the optional
// content fields, so they are added back here. Only content rows have them.
export type FilesSearchSavedRow = Exclude<FilesSearchSavedResult, { kind: "problem" }> & {
	textChunk?: string;
	lineStart?: number;
};

/**
 * One search list: its rows once each by node id, how far it loaded, and the problem the server
 * answered instead of rows (a folder that is missing or too deep, a guest's search of the whole
 * workspace), or null.
 */
export type FilesSearchSavedList = {
	rows: FilesSearchSavedRow[];
	status: "loading" | "more" | "done";
	/**
	 * The next page is loading after Show more.
	 */
	isLoadingMore: boolean;
	problem: string | null;
	/**
	 * A text search list (names or contents) is done at the most matches the search index returns, so
	 * more matches may exist. Other lists have no such cap and are never at it.
	 */
	isTopMatches: boolean;
	loadMore: () => void;
};

/**
 * Merge the pages of some `search_saved` queries into one list. `isTextSearch` is set for a names or
 * contents list, which the search index caps.
 */
function files_merge_search_lists(
	results: Array<UsePaginatedQueryResult<FilesSearchSavedResult> & { rawHits?: number }>,
	isTextSearch: boolean,
	loading = false,
) {
	const rows: FilesSearchSavedRow[] = [];
	const seenNodeIds = new Set<string>();
	let problem: string | null = null;
	for (const result of results) {
		for (const row of result.results) {
			if (row.kind === "problem") {
				problem = row.message;
			} else if (!seenNodeIds.has(row.nodeId)) {
				seenNodeIds.add(row.nodeId);
				rows.push(row);
			}
		}
	}

	const status =
		loading || results.some((result) => result.status === "LoadingFirstPage")
			? "loading"
			: results.some((result) => result.status !== "Exhausted")
				? "more"
				: "done";

	return {
		rows,
		status,
		isLoadingMore: results.some((result) => result.status === "LoadingMore"),
		problem,
		isTopMatches:
			isTextSearch &&
			results.some((result) => (result.rawHits ?? result.results.length) >= files_TEXT_SEARCH_MAX_RESULTS),
		loadMore: () => {
			for (const result of results) {
				if (result.status === "CanLoadMore") result.loadMore(FILES_SEARCH_SAVED_PAGE_SIZE);
			}
		},
	} satisfies FilesSearchSavedList;
}

type FilesSearchSavedMetadataPlan = FunctionArgs<typeof app_convex_api.files_nodes.search_saved_metadata>["plan"];

type FilesSearchSavedMetadataPage = {
	rows: FilesSearchSavedRow[];
	cursor: string | null;
	isDone: boolean;
	problem: string | null;
};

/**
 * Run the plans of a custom-field chip on the `files_nodes.search_saved_metadata` action, as one
 * list. The rows are a snapshot: the search runs again when its input changes.
 */
function useFilesSearchSavedMetadata(args: {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	plans: FilesSearchSavedMetadataPlan[];
	folderPath: string | undefined;
	searchGeneration: number | null;
}): FilesSearchSavedList {
	const { membershipId, plans, folderPath, searchGeneration } = args;
	const convex = useConvex();
	const searchKey =
		plans.length === 0 || searchGeneration === null
			? null
			: JSON.stringify([membershipId, plans, folderPath, searchGeneration]);
	const [loaded, setLoaded] = useState<{
		searchKey: string;
		pages: FilesSearchSavedMetadataPage[];
		isLoadingMore: boolean;
	} | null>(null);
	const shown = searchKey !== null && loaded?.searchKey === searchKey ? loaded : null;

	const load_page = useFn(
		async (plan: FilesSearchSavedMetadataPlan, cursor: string | null): Promise<FilesSearchSavedMetadataPage> => {
			const result = await convex
				.action(app_convex_api.files_nodes.search_saved_metadata, {
					membershipId,
					plan,
					folderPath,
					searchGeneration: searchGeneration!,
					numItems: FILES_SEARCH_SAVED_PAGE_SIZE,
					cursor,
				})
				.catch((error: unknown) => {
					console.error("[useFilesSearchSavedMetadata.load_page] Unexpected async error", { error });
					// A failed page ends the list with a problem, so it never stays loading.
					return { _nay: { message: "The search failed. Search again." } };
				});
			if (result._nay) return { rows: [], cursor: null, isDone: true, problem: result._nay.message };
			const rows: FilesSearchSavedRow[] = [];
			let problem: string | null = null;
			for (const row of result._yay.page) {
				if (row.kind === "problem") problem = row.message;
				else rows.push(row);
			}
			return { rows, cursor: result._yay.cursor, isDone: result._yay.isDone, problem };
		},
	);

	useEffect(() => {
		if (searchKey === null) return;
		// A newer search replaces this one, so its late answer is dropped.
		let cancelled = false;
		void Promise.all(plans.map((plan) => load_page(plan, null))).then((pages) => {
			if (!cancelled) setLoaded({ searchKey, pages, isLoadingMore: false });
		});
		return () => {
			cancelled = true;
		};
	}, [searchKey]);

	const loadMore = useFn(() => {
		if (!shown || shown.isLoadingMore || shown.pages.every((page) => page.isDone)) return;
		setLoaded({ ...shown, isLoadingMore: true });
		void Promise.all(
			shown.pages.map(async (page, index) => {
				if (page.isDone) return page;
				const next = await load_page(plans[index]!, page.cursor);
				return { ...next, rows: [...page.rows, ...next.rows] };
			}),
		).then((pages) => {
			setLoaded((current) =>
				current?.searchKey === shown.searchKey ? { ...current, pages, isLoadingMore: false } : current,
			);
		});
	});

	const rows: FilesSearchSavedRow[] = [];
	const seenNodeIds = new Set<string>();
	for (const row of shown?.pages.flatMap((page) => page.rows) ?? []) {
		if (seenNodeIds.has(row.nodeId)) continue;
		seenNodeIds.add(row.nodeId);
		rows.push(row);
	}
	return {
		rows,
		status: !shown ? "loading" : shown.pages.every((page) => page.isDone) ? "done" : "more",
		isLoadingMore: shown?.isLoadingMore ?? false,
		problem: shown?.pages.find((page) => page.problem !== null)?.problem ?? null,
		isTopMatches: false,
		loadMore,
	};
}

/**
 * Run a search box query on `files_nodes.search_saved`: saved and active rows only, 50 per page.
 *
 * The query is one clause plus an optional folder (`files_search_query_parse`). The free text keeps
 * its shape rules (`detect_search_query_mode`): a path or a node id asks for that one node, a pasted
 * draft link asks for nothing (`mode: "draft"`), and other text searches name words.
 *
 * `names` is the name list, or the only list of a path, a `file.content` chip, a metadata chip or
 * `file.link:public`. A metadata chip runs on `useFilesSearchSavedMetadata` and can make two plans,
 * so its list merges two searches. `contents` is the contents list
 * of plain text when `withContents` is set, "folder" when a folder chip blocks it, and null otherwise.
 */
export function useFilesSearchSaved(args: {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	searchQuery: string;
	withContents: boolean;
	spacePath?: string;
	picker?: "file" | "folder";
	guestSpaceId?: app_convex_Id<"files_nodes">;
}) {
	const { membershipId, searchQuery, withContents } = args;

	type SearchArgs = Omit<FunctionArgs<typeof app_convex_api.files_nodes.search_saved>, "paginationOpts">;

	const parsed = files_search_query_parse(args.picker ? "" : searchQuery);
	const isInvalid = parsed.filters.some((filter) => filter.problem !== null);
	const pathFilter = search_path_filter(parsed.filters);
	// A glob scopes the clause, and `/**` at the root scopes nothing. An exact path is its own clause:
	// the parser refuses it next to another clause.
	const folderPath =
		args.spacePath ??
		(pathFilter === null || pathFilter.depth === "exact" || (pathFilter.depth === "all" && pathFilter.path === "/")
			? undefined
			: pathFilter.path);
	const childrenOnly = pathFilter?.depth === "children";
	const hasFolder = folderPath !== undefined;
	const canSearchContents = !hasFolder || (!childrenOnly && /^\/[^/]+$/.test(folderPath));
	// The parser keeps at most one chip next to the folder.
	const clauseFilter = parsed.filters.find(
		(filter) => filter.problem === null && !(filter.key.namespace === "file" && filter.key.name === "path"),
	);
	const contentText =
		clauseFilter?.key.namespace === "file" && clauseFilter.key.name === "content" && clauseFilter.match.op === "eq"
			? clauseFilter.match.value
			: null;
	const text = args.picker ? searchQuery : search_free_text(parsed.text);
	const detected = isInvalid || text.length === 0 ? null : detect_search_query_mode(text);
	const textQuery = args.picker && detected && detected.mode !== "name" ? { mode: "name", value: text } : detected;
	const isText = textQuery?.mode === "name";

	let first: SearchArgs | null = null;
	let second: SearchArgs | null = null;
	let metadataPlans: FilesSearchSavedMetadataPlan[] = [];
	let isFolderDate = false;
	if (isInvalid || textQuery?.mode === "private") {
		// Nothing to search.
	} else if (textQuery?.mode === "node" || textQuery?.mode === "path") {
		// An exact path or id is exact anywhere, so it takes no folder.
		const path = textQuery.mode === "path" ? files_search_query_folder_path(textQuery.value) : textQuery.value;
		first = { membershipId, clause: { kind: "path", path } };
	} else if (textQuery) {
		first = {
			membershipId,
			clause: {
				kind: "name",
				text: textQuery.value,
				...(childrenOnly ? { childrenOnly } : {}),
				...(args.picker === "folder" ? { nodeKind: "folder" as const } : {}),
			},
			folderPath,
		};
		second = withContents && canSearchContents ? { membershipId, clause: { kind: "content", text }, folderPath } : null;
	} else if (contentText !== null) {
		first = { membershipId, clause: { kind: "content", text: contentText }, folderPath };
	} else if (clauseFilter?.key.namespace === "file") {
		first = { membershipId, clause: { kind: "link" }, folderPath };
	} else if (clauseFilter) {
		const [firstPlan, secondPlan] = files_search_query_to_plans(clauseFilter);
		// A folder cannot scope a range, so a date `eq` in a folder asks for the typed text only.
		isFolderDate = hasFolder && secondPlan?.op === "range";
		metadataPlans = [firstPlan, isFolderDate ? undefined : secondPlan].filter((plan) => plan !== undefined);
	} else if (pathFilter?.depth === "exact") {
		first = { membershipId, clause: { kind: "path", path: pathFilter.path } };
	}

	const savedView = useFilesSavedView(membershipId, first !== null || second !== null || metadataPlans.length > 0);
	const indexView = useFilesSavedIndexView(
		membershipId,
		first?.clause.kind === "content" || second?.clause.kind === "content" || metadataPlans.length > 0,
	);
	const firstView = first?.clause.kind === "content" ? indexView : savedView;
	const secondView = second?.clause.kind === "content" ? indexView : savedView;
	const source_args = (query: SearchArgs | null, savedStream: files_IndexStream | null) =>
		query === null ||
		savedStream === null ||
		(query.clause.kind === "path" && savedStream.kind === "cohort") ||
		(acrossSpaces && directory.firstPage?.general === false)
			? ("skip" as const)
			: {
					...query,
					savedStream,
					searchGeneration: (query.clause.kind === "content" ? indexView : savedView).searchGeneration!,
				};
	const acrossSpaces = !hasFolder && (first?.clause.kind === "name" || first?.clause.kind === "content");
	const directory = useFilesPaginatedQuery(
		app_convex_api.files_tree.list_my_spaces,
		acrossSpaces ? { membershipId } : "skip",
		{ initialNumItems: FILES_SEARCH_ROUND_SIZE },
	);
	const grouped = acrossSpaces && !(directory.firstPage?.general && directory.firstPage.total === 1);
	const preview = grouped || (args.spacePath !== undefined && !args.picker);
	const options = { initialNumItems: preview ? 10 : FILES_SEARCH_SAVED_PAGE_SIZE };
	const exact: SearchArgs | null =
		isText &&
		(acrossSpaces || args.spacePath !== undefined) &&
		(!args.picker || (args.picker === "file" && (!hasFolder || canSearchContents)))
			? { membershipId, folderPath, clause: { kind: "exact_name", text } }
			: null;
	const exactNormal = useFilesPaginatedQuery(
		app_convex_api.files_nodes.search_saved,
		source_args(exact, savedView.normal),
		options,
	);
	const exactCohort = useFilesPaginatedQuery(
		app_convex_api.files_nodes.search_saved,
		source_args(exact, savedView.cohort),
		options,
	);
	const firstResult = useFilesPaginatedQuery(
		app_convex_api.files_nodes.search_saved,
		source_args(first, firstView.normal),
		options,
	);
	const secondResult = useFilesPaginatedQuery(
		app_convex_api.files_nodes.search_saved,
		source_args(second, secondView.normal),
		options,
	);
	const firstCohort = useFilesPaginatedQuery(
		app_convex_api.files_nodes.search_saved,
		source_args(first, firstView.cohort),
		options,
	);
	const secondCohort = useFilesPaginatedQuery(
		app_convex_api.files_nodes.search_saved,
		source_args(second, secondView.cohort),
		options,
	);
	const firstResults =
		first === null || firstView.normal === null
			? []
			: [
					...(exact ? [exactNormal, ...(savedView.cohort ? [exactCohort] : [])] : []),
					firstResult,
					...(firstView.cohort === null || first.clause.kind === "path" ? [] : [firstCohort]),
				];
	const secondResults =
		second === null || secondView.normal === null
			? []
			: [secondResult, ...(secondView.cohort === null ? [] : [secondCohort])];
	// Ten text hits can all belong to one file. Read the next ten once before showing More.
	useEffect(() => {
		if (!preview) return;
		const pages = first?.clause.kind === "content" ? firstResults : secondResults;
		for (const result of pages) {
			if (result.status === "CanLoadMore" && result.rawHits === 10 && result.results.length < 3) result.loadMore(10);
		}
	}, [preview, first, firstResults, secondResults]);
	const metadataList = useFilesSearchSavedMetadata({
		membershipId,
		plans: metadataPlans,
		folderPath,
		searchGeneration: indexView.searchGeneration,
	});

	const [finished, setFinished] = useState<string | null>(null);
	const onRoundReady = useFn((ready: boolean) => setFinished(ready ? searchQuery : null));
	const names =
		metadataPlans.length > 0
			? metadataList
			: files_merge_search_lists(
					[...firstResults, ...(isText ? [] : secondResults)],
					isText || contentText !== null,
					firstView.loading || (second !== null && secondView.loading),
				);
	// A guest cannot search General, where the space folder's own name is indexed.
	if (args.guestSpaceId && isText && folderPath && folderPath.slice(1).toLowerCase().startsWith(text.toLowerCase())) {
		names.rows.unshift({
			nodeId: args.guestSpaceId,
			path: folderPath,
			kind: "folder",
			contentType: null,
			locked: false,
		});
	}
	return {
		acrossSpaces: grouped,
		roundLoading: finished !== searchQuery,
		onRoundReady,
		directory,
		mode:
			searchQuery.trim().length === 0
				? ("idle" as const)
				: isInvalid
					? ("invalid" as const)
					: textQuery?.mode === "private"
						? ("draft" as const)
						: ("search" as const),
		/**
		 * The query names one node: Enter opens the match.
		 */
		isExact: first?.clause.kind === "path",
		/**
		 * A date chip inside a folder: it matches only values stored with the same text.
		 */
		isFolderDate,
		/**
		 * The words of a `file.content` chip, or null. With a chip the `names` rows are contents matches,
		 * each with a text chunk.
		 */
		contentText,
		names,
		contents:
			isText && withContents
				? !canSearchContents
					? ("folder" as const)
					: files_merge_search_lists(secondResults, true, secondView.loading)
				: null,
	};
}

const FILES_SORTED_CHILDREN_PAGE_SIZE = 100;

type FilesSortedChildrenRow = {
	target: { kind: "saved"; id: app_convex_Id<"files_nodes"> };
	name: string;
	kind: app_convex_Doc<"files_nodes">["kind"];
	createdAt: number;
	updatedAt: number;
	contentByteSize: number | null;
	/**
	 * Null for a locked row: it shows only its name, type, size and dates.
	 */
	updatedBy: app_convex_Id<"users"> | null;
	contentType: app_convex_Doc<"files_nodes">["contentType"];
	treeRow: FunctionReturnType<typeof app_convex_api.files_tree.list_tree_children_sorted>["page"][number];
	sortKey: files_sort_RowKey;
	segment: "value" | "missing";
};

/**
 * The state of one stream. `inactive` is a stream that has not started, so it is not loading.
 */
type FilesSortedChildrenStreamStatus = "inactive" | "loading" | "more" | "done";

type FilesSortedChildrenStream = {
	rows: FilesSortedChildrenRow[];
	status: FilesSortedChildrenStreamStatus;
	firstPageView: files_IndexDirectoryView | undefined;
	directoryView: files_IndexDirectoryView | undefined;
	refused: boolean;
	loadMore: () => void;
};

/**
 * Merge sorted streams into one sorted list. A row shows only when every other stream that is not
 * done has loaded strictly past it. Otherwise the next page of that stream could still hold a row
 * that sorts before it. Rows with the same key keep the stream order: a stream's index is its rank.
 *
 * With `key`, rows with the same key show once, in the first place. A node shared to the member and
 * to their role is in two streams, and a node can be in two streams for a moment, for example right
 * after it became restricted.
 *
 * Returns the rows to show, and the index of the stream that holds the merge back: the stream that
 * is not done and whose loaded rows end first. Its next page lets more rows show.
 */
export function files_merge_sorted_streams<Row>(args: {
	streams: Array<{ rows: Row[]; isDone: boolean }>;
	compare: (a: Row, b: Row) => number;
	key?: (row: Row) => string;
}) {
	const { streams, compare, key } = args;

	type RankedRow = { row: Row; rank: number };
	const compareRanked = (a: RankedRow, b: RankedRow) => compare(a.row, b.row) || a.rank - b.rank;
	const openStreams = streams.flatMap((stream, rank) =>
		stream.isDone
			? []
			: [{ rank, last: stream.rows.length === 0 ? null : { row: stream.rows[stream.rows.length - 1]!, rank } }],
	);

	const rows = streams
		.flatMap((stream, rank) => stream.rows.map((row): RankedRow => ({ row, rank })))
		.filter((entry) =>
			openStreams.every(
				// A stream's own next page sorts after its loaded rows, so only the other streams hold a row back.
				(stream) => stream.rank === entry.rank || (stream.last !== null && compareRanked(stream.last, entry) > 0),
			),
		)
		.sort(compareRanked)
		.map((entry) => entry.row);
	const seenKeys = new Set<string>();
	const shownRows = key
		? rows.filter((row) => {
				const rowKey = key(row);
				if (seenKeys.has(rowKey)) return false;
				seenKeys.add(rowKey);
				return true;
			})
		: rows;

	// A stream with no loaded rows holds back every other row.
	const blocking = openStreams.reduce<(typeof openStreams)[number] | null>(
		(min, stream) =>
			min === null || (min.last !== null && (stream.last === null || compareRanked(stream.last, min.last) < 0))
				? stream
				: min,
		null,
	);

	return { rows: shownRows, blockingRank: blocking?.rank ?? null };
}

type useFilesSortedChildren_Props = {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	folderId: app_convex_Doc<"files_nodes">["parentId"];
	/**
	 * The order of the table, one clause. While a filter is on it must be the filter's order
	 * (`files_table_filter_order_field`), because the filter picks the index and the index fixes the
	 * order. Null waits, for example for the folder's saved sort.
	 */
	sort: files_sort_Sort | null;
	filter: files_table_Filter | null;
	/**
	 * The `file.name` prefix, like `report` for `file.name:report*`, that joins an "is" filter, or null.
	 */
	namePrefix: string | null;
	/**
	 * True when the folder's sort query says the reader cannot open the folder. It can arrive in the
	 * same update that changes the sort, before the new list requests answer.
	 */
	sortRefused: boolean;
	/**
	 * How many rows each list asks for. The caller keeps it, so Show more survives when the folder view
	 * mounts again. Null in a list means one page.
	 */
	wanted: useFilesSortedChildren_Wanted;
	onWantedChange: (wanted: Partial<useFilesSortedChildren_Wanted>) => void;
};

type FilesSortedChildrenWanted = {
	/**
	 * The list's request scope. A count of another scope does not count.
	 */
	wantedScope: string;
	count: number;
};

export type useFilesSortedChildren_Wanted = {
	main: FilesSortedChildrenWanted | null;
	folders: FilesSortedChildrenWanted | null;
};

type FilesSortedChildrenSegment_Props = {
	fieldMode: boolean;
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	folderId: app_convex_Doc<"files_nodes">["parentId"];
	sort: files_sort_Sort | null;
	filter: files_table_Filter | null;
	namePrefix: string | null;
	kind: app_convex_Doc<"files_nodes">["kind"];
	segment: FilesSortedChildrenRow["segment"];
	active: boolean;
};

/**
 * The streams of one kind and one segment of the folder table: the open rows and, for folders, the
 * restricted twin. The twin gives each child the user cannot open as a locked row. A file is never
 * its own restricted root, so a file segment reads no twin.
 */
function useFilesSortedChildrenSource(
	props: FilesSortedChildrenSegment_Props & { stream: "normal" | "cohort"; pageView?: files_IndexDirectoryView },
): FilesSortedChildrenStream[] {
	const { membershipId, folderId, sort, filter, namePrefix, kind, segment, active, stream } = props;
	const withTwin = kind === "folder";
	const sortedArgs = (restricted: boolean) =>
		!active || sort === null || (restricted && !withTwin)
			? ("skip" as const)
			: {
					membershipId,
					parentId: folderId,
					kind,
					sort,
					filter,
					namePrefix,
					restricted,
					segment,
					stream,
					...(!props.fieldMode && { reportViewChange: true as const }),
					...(props.pageView && { pageView: props.pageView }),
				};
	const options = { initialNumItems: FILES_SORTED_CHILDREN_PAGE_SIZE };

	const open = useFilesPaginatedQuery(app_convex_api.files_tree.list_tree_children_sorted, sortedArgs(false), options);
	const restricted = useFilesPaginatedQuery(
		app_convex_api.files_tree.list_tree_children_sorted,
		sortedArgs(true),
		options,
	);

	return (withTwin ? [open, restricted] : [open]).map((result) => ({
		rows: result.results.map((row): FilesSortedChildrenRow => ({
			target: { kind: "saved", id: row._id },
			name: row.name,
			kind: row.kind,
			createdAt: row._creationTime,
			updatedAt: row.updatedAt,
			contentByteSize: row.contentByteSize,
			updatedBy: row.locked ? null : row.updatedBy,
			contentType: row.contentType,
			treeRow: row,
			segment,
			sortKey: row.sortKey,
		})),
		// A skipped query reports LoadingFirstPage, so an unstarted segment counts as inactive.
		status: !active
			? "inactive"
			: result.status === "Exhausted"
				? "done"
				: result.status === "CanLoadMore"
					? "more"
					: "loading",
		firstPageView: result.firstPage?.directoryView,
		directoryView: result.directoryView,
		refused: result.refused,
		loadMore: () => result.loadMore(FILES_SORTED_CHILDREN_PAGE_SIZE),
	}));
}

/**
 * The streams of one segment, in pair order: the normal open stream and its twin, then the cohort
 * open stream and its twin.
 */
function useFilesSortedChildrenSegment(props: FilesSortedChildrenSegment_Props) {
	const normal = useFilesSortedChildrenSource({ ...props, stream: "normal" });
	// A live Move page can replay old bounds. Field lists use their own index view.
	const pageView = props.fieldMode ? undefined : normal[0]!.firstPageView;
	const active = props.active && (props.fieldMode || !!pageView);
	const cohort = useFilesSortedChildrenSource({ ...props, stream: "cohort", pageView, active });
	return active ? [...normal, ...cohort] : normal;
}

/**
 * One list of the folder table. A segment shows only once every segment before it is done, so the
 * next page of an earlier segment cannot push later rows down.
 *
 * While a page or a new sort loads, `rows` keeps the last settled rows and `isBusy` is true. A
 * refusal clears the rows at once and keeps the wanted count, so the rows come back after access
 * returns.
 *
 * The wanted count changes only on Show more. Page loads are the same for the same count, so a
 * refill or a new mount with that count loads the same rows again.
 */
function useFilesSortedChildrenList(props: {
	/**
	 * The folder and the list type. Held rows show only in the same scope, so a list of folders and
	 * files never stands in for a list of files only.
	 */
	listScope: string;
	/**
	 * A new value starts the list again from one page. Move view changes keep Show more.
	 */
	wantedScope: string;
	/**
	 * The order of this list, or null to wait.
	 */
	sort: files_sort_Sort | null;
	filter: files_table_Filter | null;
	namePrefix: string | null;
	segments: FilesSortedChildrenStream[][];
	refused: boolean;
	wanted: FilesSortedChildrenWanted | null;
	onWantedChange: (wanted: FilesSortedChildrenWanted) => void;
}) {
	const { listScope, wantedScope, sort, filter, namePrefix, segments, refused, wanted, onWantedChange } = props;

	const wantedCount = wanted?.wantedScope === wantedScope ? wanted.count : FILES_SORTED_CHILDREN_PAGE_SIZE;

	// Every active stream of the list must report the same view, null included, and a stream with no
	// reply yet is not settled. A list holds either Move view reads (names, dates, sizes) or the two
	// sources of one field range, never both, so one rule covers both kinds of list.
	const activeStreams = segments.flat().filter((stream) => stream.status !== "inactive");
	const viewKey = JSON.stringify(activeStreams[0]?.directoryView);
	const viewsMatch = activeStreams.every(
		(stream) => stream.directoryView !== undefined && JSON.stringify(stream.directoryView) === viewKey,
	);

	const openSegmentIndex = segments.findIndex((streams) => streams.some((stream) => stream.status !== "done"));
	const shownSegments = openSegmentIndex === -1 ? segments : segments.slice(0, openSegmentIndex + 1);
	const merges = shownSegments.map((streams) => {
		const merge = files_merge_sorted_streams({
			streams: streams.map((stream) => ({ rows: stream.rows, isDone: stream.status === "done" })),
			compare: (a, b) => files_sort_compare({ a: a.sortKey, b: b.sortKey, sort: sort! }),
			key: (row) => `${row.target.kind}:${row.target.id}`,
		});
		return { rows: merge.rows, blocking: merge.blockingRank === null ? null : streams[merge.blockingRank]! };
	});
	const mergedRows = merges.flatMap((merge) => merge.rows);
	const blockingStream = merges.at(-1)?.blocking ?? null;
	const isDone =
		viewsMatch && sort !== null && segments.every((streams) => streams.every((stream) => stream.status === "done"));
	const streamsSettled =
		viewsMatch && sort !== null && segments.every((streams) => streams.every((stream) => stream.status !== "loading"));

	// Load the next page of the stream that holds the merge back, until the list has the rows it wants.
	useEffect(() => {
		if (!refused && viewsMatch && mergedRows.length < wantedCount && blockingStream?.status === "more") {
			blockingStream.loadMore();
		}
	});

	// Keep the last settled rows of this list, to show while a new sort or a page loads. Compare by
	// the rows and the sort, not by array identity, so storing them cannot loop the render. Compare the
	// whole rows, so a renamed or updated row is not shown stale while the next page loads.
	const heldKey = JSON.stringify([wantedScope, mergedRows]);
	const [heldRows, setHeldRows] = useState<{
		listScope: string;
		key: string;
		sort: files_sort_Sort | null;
		filter: files_table_Filter | null;
		namePrefix: string | null;
		rows: FilesSortedChildrenRow[];
	} | null>(null);
	// Never keep rows of a folder the reader cannot open.
	if (refused && heldRows !== null) {
		setHeldRows(null);
	}
	const shownHeldRows = !refused && heldRows?.listScope === listScope ? heldRows : null;
	// Show the first rows at startup. A refreshed view keeps the old rows until it refills.
	const isSettled =
		!refused && streamsSettled && (shownHeldRows === null || isDone || mergedRows.length >= wantedCount);
	if (isSettled && heldRows?.key !== heldKey) {
		setHeldRows({ listScope, key: heldKey, sort, filter, namePrefix, rows: mergedRows });
	}

	// Show more asks for one more page of rows. The effect above loads them. A click during a refill
	// must not shrink a wanted count that is still loading.
	const loadMore = useFn(() => {
		onWantedChange({ wantedScope, count: Math.max(wantedCount, mergedRows.length) + FILES_SORTED_CHILDREN_PAGE_SIZE });
	});

	if (refused) {
		return {
			rows: [],
			rowsSort: sort,
			rowsFilter: filter,
			rowsNamePrefix: namePrefix,
			isShowingHeldRows: false,
			isBusy: false,
			isDone: true,
			loadMore,
		};
	}
	// Held rows keep their old sort keys, header arrows and table sort attributes.
	const rowsSort = isSettled ? sort : (shownHeldRows?.sort ?? null);
	const rowsFilter = isSettled ? filter : (shownHeldRows?.filter ?? null);
	const rowsNamePrefix = isSettled ? namePrefix : (shownHeldRows?.namePrefix ?? null);
	return {
		rows: isSettled ? mergedRows : shownHeldRows?.rows,
		rowsSort,
		rowsFilter,
		rowsNamePrefix,
		/**
		 * The list shows held rows of another sort, filter or name prefix while the new ones load.
		 */
		isShowingHeldRows:
			!isSettled &&
			shownHeldRows !== null &&
			(JSON.stringify(rowsFilter) !== JSON.stringify(filter) ||
				rowsNamePrefix !== namePrefix ||
				JSON.stringify(rowsSort) !== JSON.stringify(sort)),
		isBusy: !isSettled,
		isDone,
		loadMore,
	};
}

/**
 * The saved children of one folder for the folder table. The table is saved-only on purpose: drafts
 * show in the Pending tab and to the agent. See "Saved-only lists" in
 * `.agents/skills/files-explorer-tree/SKILL.md`.
 *
 * In ordinary mode (name, dates, size, extension) the table is one list, in the order of `sort`, with
 * folders first. Each kind reads a value segment and, for file.extension and file.size with no filter,
 * a missing segment with the rows that have no value. A missing segment starts only after its value
 * segment is done.
 *
 * A custom field (`metadata.*`, `frontmatter.*`) sorts and filters files only, for every reader. Then
 * the table has two lists: `rows` holds the files in the field order, and `folders` holds every folder
 * by name, A to Z, locked ones too. A `file.name` prefix applies to folders too. The lists page apart,
 * so a matching file never waits behind thousands of folders.
 *
 * While a page or a new sort loads, a list keeps its last settled rows and `isBusy` is true. `sort:
 * null` waits. When the reader can no longer open the folder, both lists clear at once, whether the
 * list or the folder's sort says so first.
 */
export function useFilesSortedChildren(props: useFilesSortedChildren_Props) {
	const { membershipId, folderId, sort, filter, namePrefix, sortRefused, wanted, onWantedChange } = props;
	const field = sort?.[0]?.field ?? null;
	const fieldMode = files_table_metadata_field({ sort: sort?.[0] ?? null, filter }) !== null;
	// No folder has a file.extension. A file.size sort keeps folders in the value segment, by name. A
	// metadata sort has no missing segment: rows without the key are hidden.
	const hasFolderMissing = filter === null && field === "extension";
	const hasFileMissing = filter === null && (field === "extension" || field === "size");
	// Folders in field mode: by name, A to Z, with the name prefix as a name filter.
	const folderSort: files_sort_Sort | null = sort !== null && fieldMode ? [{ field: "name", direction: "asc" }] : sort;
	const folderFilter: files_table_Filter | null = !fieldMode
		? filter
		: namePrefix === null
			? null
			: { kind: "name", field: "name", op: "starts_with", value: namePrefix };
	const folderNamePrefix = fieldMode ? null : namePrefix;

	// Load the first folders page and the first files page together, like the Files tree, so a normal
	// folder needs one round trip.
	const segmentProps = { membershipId, folderId, fieldMode, segment: "value" as const, active: sort !== null };
	const folderValue = useFilesSortedChildrenSegment({
		...segmentProps,
		kind: "folder",
		sort: folderSort,
		filter: folderFilter,
		namePrefix: folderNamePrefix,
	});
	const fileValue = useFilesSortedChildrenSegment({
		...segmentProps,
		kind: "file",
		sort,
		filter,
		namePrefix,
	});
	const wantedScope = JSON.stringify([membershipId, folderId, sort, filter, namePrefix]);
	const sortScope = JSON.stringify([wantedScope, folderValue[0]?.directoryView]);
	const [startedMissing, setStartedMissing] = useState({ sortScope, folder: false, file: false });
	const started = startedMissing.sortScope === sortScope ? startedMissing : { sortScope, folder: false, file: false };
	const missingProps = {
		membershipId,
		folderId,
		fieldMode,
		sort,
		filter,
		namePrefix,
		segment: "missing" as const,
	};
	const folderMissing = useFilesSortedChildrenSegment({
		...missingProps,
		kind: "folder",
		active: hasFolderMissing && started.folder,
	});
	const fileMissing = useFilesSortedChildrenSegment({
		...missingProps,
		kind: "file",
		active: hasFileMissing && started.file,
	});

	// Keep a missing segment started once its value segment was exhausted. A page split briefly turns the
	// value segment back to loading, and stopping the missing segment then would throw its pages away.
	const folderValuesDone = sort !== null && folderValue.every((stream) => stream.status === "done");
	const fileValuesDone = sort !== null && fileValue.every((stream) => stream.status === "done");
	if (
		(hasFolderMissing && !started.folder && folderValuesDone) ||
		(hasFileMissing && !started.file && fileValuesDone)
	) {
		setStartedMissing({
			sortScope,
			folder: started.folder || folderValuesDone,
			file: started.file || fileValuesDone,
		});
	}

	const refused =
		sortRefused || [...folderValue, ...fileValue, ...folderMissing, ...fileMissing].some((stream) => stream.refused);
	// Display order in ordinary mode: folders, then files, each value segment before its missing segment.
	const main = useFilesSortedChildrenList({
		listScope: JSON.stringify([membershipId, folderId, fieldMode ? "files" : "folders and files"]),
		wantedScope,
		sort,
		filter,
		namePrefix,
		segments: fieldMode
			? [fileValue]
			: [
					folderValue,
					...(hasFolderMissing ? [folderMissing] : []),
					fileValue,
					...(hasFileMissing ? [fileMissing] : []),
				],
		refused,
		wanted: wanted.main,
		onWantedChange: (main) => onWantedChange({ main }),
	});
	const folders = useFilesSortedChildrenList({
		listScope: JSON.stringify([membershipId, folderId, "folders"]),
		wantedScope: JSON.stringify([membershipId, folderId, "folders", folderFilter]),
		sort: fieldMode ? folderSort : null,
		filter: folderFilter,
		namePrefix: null,
		segments: fieldMode ? [folderValue] : [],
		refused,
		wanted: wanted.folders,
		onWantedChange: (folders) => onWantedChange({ folders }),
	});

	return {
		...main,
		/**
		 * True when a custom field sorts or filters the table. The view then says that folders are
		 * listed by name and that custom fields sort and filter files only.
		 */
		fieldMode,
		/**
		 * The folders by name in field mode, else null.
		 */
		folders: fieldMode ? folders : null,
	};
}

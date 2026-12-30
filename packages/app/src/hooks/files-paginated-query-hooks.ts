import { useMemo, useState } from "react";
import {
	useQueries,
	type PaginatedQueryArgs,
	type PaginatedQueryItem,
	type PaginatedQueryReference,
	type UsePaginatedQueryResult,
} from "convex/react";
import {
	getFunctionName,
	makeFunctionReference,
	type FunctionReference,
	type FunctionReturnType,
	type paginationOptsValidator,
	type PaginationResult,
} from "convex/server";
import { ConvexError, convexToJson, jsonToConvex, type Infer, type Value } from "convex/values";
import type { files_DirectoryView, files_IndexDirectoryView } from "../../shared/files.ts";
import { useCachedQueries } from "./convex-hooks.ts";
import { useFn } from "./utils-hooks.ts";

// Adapted from Convex 1.46.0 src/react/use_paginated_query.ts.
// Global saved views and pinned cohorts wait for new args. Normal directory pages reset locally.

type PageQuery = {
	query: FunctionReference<"query">;
	args: Record<string, Value> & { paginationOpts: Infer<typeof paginationOptsValidator> };
};

type QueryDirectoryView<Query extends PaginatedQueryReference> =
	FunctionReturnType<Query> extends {
		directoryView: infer View extends files_IndexDirectoryView;
	}
		? View
		: files_DirectoryView;

type PageState = {
	query: FunctionReference<"query">;
	args: Record<string, Value>;
	id: number;
	requestedItems: number;
	refilling: boolean;
	nextPageKey: number;
	pageKeys: number[];
	queries: Record<number, PageQuery>;
	/**
	 * The pages that replace a page once they have all loaded: two halves of a split, or one pinned copy.
	 */
	ongoingSplits: Record<number, number[]>;
	skip: boolean;
	/**
	 * True from a refusal until a first page answers without one. The caller clears its rows meanwhile.
	 */
	refused: boolean;
};

// SDK pagers use nonnegative IDs, so Files pagers use negative ones. The ID is part of the query args.
// Every pager starts with the same ID, so an unbound first page can use the query cache on a revisit.
// Cursor errors and mixed directory views need a new ID, or the cache returns the same broken page.
const FIRST_PAGINATION_ID = -1;
let paginationId = FIRST_PAGINATION_ID;

function next_pagination_id() {
	paginationId -= 1;
	return paginationId;
}

function split_page(
	key: number,
	splitCursor: string,
	continueCursor: string,
	directoryView?: files_IndexDirectoryView,
) {
	return (state: PageState) => {
		const queries = { ...state.queries };
		const firstKey = state.nextPageKey;
		const secondKey = firstKey + 1;
		queries[firstKey] = {
			query: state.query,
			args: {
				...state.args,
				...(directoryView === undefined ? {} : { pageView: directoryView }),
				paginationOpts: { ...state.queries[key]!.args.paginationOpts, endCursor: splitCursor },
			},
		};
		queries[secondKey] = {
			query: state.query,
			args: {
				...state.args,
				...(directoryView === undefined ? {} : { pageView: directoryView }),
				paginationOpts: {
					...state.queries[key]!.args.paginationOpts,
					cursor: splitCursor,
					endCursor: continueCursor,
				},
			},
		};
		return {
			...state,
			queries,
			nextPageKey: firstKey + 2,
			ongoingSplits: { ...state.ongoingSplits, [key]: [firstKey, secondKey] },
		};
	};
}

function complete_split(key: number) {
	return (state: PageState) => {
		const split = state.ongoingSplits[key];
		if (!split) return state;
		const queries = { ...state.queries };
		delete queries[key];
		const ongoingSplits = { ...state.ongoingSplits };
		delete ongoingSplits[key];
		const index = state.pageKeys.indexOf(key);
		return {
			...state,
			queries,
			ongoingSplits,
			pageKeys:
				index < 0 ? state.pageKeys : [...state.pageKeys.slice(0, index), ...split, ...state.pageKeys.slice(index + 1)],
		};
	};
}

/**
 * Add the next page after the last one. With `pinPageEnds`, also load a copy of the last page that ends
 * where the new page starts. It replaces the page once it has loaded, like the halves of a split, so the
 * rows do not blink. A page that already has an end, or is being split, needs no copy.
 *
 * The copy asks with the new page's view, `null` included. The server refuses a page with an end but no
 * view. Only an unpinned first page asks without one.
 */
function add_page(
	previous: PageState,
	args: {
		numItems: number;
		continueCursor: string;
		directoryView: files_IndexDirectoryView | undefined;
		pinPageEnds: boolean;
	},
): PageState {
	const { numItems, continueCursor, directoryView, pinPageEnds } = args;
	const key = previous.nextPageKey;
	const next = {
		...previous,
		nextPageKey: key + 1,
		pageKeys: [...previous.pageKeys, key],
		queries: {
			...previous.queries,
			[key]: {
				query: previous.query,
				args: {
					...previous.args,
					...(directoryView === undefined ? {} : { pageView: directoryView }),
					paginationOpts: { numItems, cursor: continueCursor, id: previous.id },
				},
			},
		},
	};

	const lastKey = previous.pageKeys.at(-1)!;
	const lastPage = previous.queries[lastKey]!;
	if (!pinPageEnds || lastPage.args.paginationOpts.endCursor != null || previous.ongoingSplits[lastKey]) {
		return next;
	}
	const pinKey = key + 1;
	return {
		...next,
		nextPageKey: pinKey + 1,
		queries: {
			...next.queries,
			[pinKey]: {
				query: lastPage.query,
				args: {
					...lastPage.args,
					...(directoryView === undefined ? {} : { pageView: directoryView }),
					paginationOpts: { ...lastPage.args.paginationOpts, endCursor: continueCursor },
				},
			},
		},
		ongoingSplits: { ...previous.ongoingSplits, [lastKey]: [pinKey] },
	};
}

/**
 * Page a Files saved stream. Keep native cursors beside the directory view that made them.
 */
export function useFilesPaginatedQuery<Query extends PaginatedQueryReference>(
	query: Query,
	args: PaginatedQueryArgs<Query> | "skip",
	options: {
		initialNumItems: number;
		/**
		 * A new invitation subject or search must not reuse a previous first page or its error.
		 */
		fresh?: boolean;
		/**
		 * Let the first page of a `savedStream` use the query cache too. Pass it only for a few queries
		 * per stream, like the page a menu shows when it closes. Each old Move generation then stays
		 * idle in the cache for up to 5 minutes.
		 */
		cacheSavedStreamFirstPage?: boolean;
	},
): UsePaginatedQueryResult<PaginatedQueryItem<Query>> & {
	firstPage: FunctionReturnType<Query> | undefined;
	rawHits: number;
	directoryView: QueryDirectoryView<Query> | undefined;
	splitting: boolean;
	/**
	 * True while the caller cannot open the listed folder: from the refusal until a first page answers
	 * without one. Clear the rows of the folder then, and keep the wanted row count.
	 */
	refused: boolean;
} {
	if (typeof options?.initialNumItems !== "number" || options.initialNumItems < 0)
		throw new Error("initialNumItems must be a positive number.");
	const skip = args === "skip";
	const queryName = getFunctionName(query);
	const argsJson = JSON.stringify(convexToJson((skip ? {} : args) as Record<string, Value>));
	const argsObject = useMemo(() => jsonToConvex(JSON.parse(argsJson)) as Record<string, Value>, [argsJson]);
	const directory = argsObject.stream === "normal" || argsObject.stream === "cohort";
	const queryReference = useMemo(() => makeFunctionReference<"query">(queryName), [queryName]);
	const createInitialState = useMemo(
		() =>
			(id: number, requestedItems?: number, refilling = false, refused = false): PageState => {
				return {
					query: queryReference,
					args: argsObject,
					id,
					requestedItems: requestedItems ?? options.initialNumItems,
					refilling,
					nextPageKey: 1,
					pageKeys: skip ? [] : [0],
					queries: skip
						? {}
						: {
								0: {
									query: queryReference,
									args: { ...argsObject, paginationOpts: { numItems: options.initialNumItems, cursor: null, id } },
								},
							},
					ongoingSplits: {},
					skip,
					refused,
				};
			},
		[argsObject, queryReference, options.initialNumItems, skip],
	);
	const [state, setState] = useState<PageState>(() =>
		createInitialState(options.fresh ? next_pagination_id() : FIRST_PAGINATION_ID),
	);
	let current = state;
	if (
		getFunctionName(query) !== getFunctionName(state.query) ||
		argsJson !== JSON.stringify(convexToJson(state.args)) ||
		skip !== state.skip
	) {
		current = createInitialState(options.fresh ? next_pagination_id() : FIRST_PAGINATION_ID);
		setState(current);
	}
	// Keep reusable first pages in the idle cache. Old view and cursor queries must stop with their pager.
	const cacheSavedStreamFirstPage = options.cacheSavedStreamFirstPage ?? false;
	const [cachedQueries, liveQueries] = useMemo(() => {
		const cached: Record<number, PageQuery> = {};
		const live: Record<number, PageQuery> = {};
		for (const [key, page] of Object.entries(current.queries)) {
			const paginationOpts = page.args.paginationOpts;
			const queries =
				("savedStream" in page.args && !cacheSavedStreamFirstPage) ||
				"pageView" in page.args ||
				paginationOpts.cursor !== null ||
				paginationOpts.endCursor != null ||
				paginationOpts.id !== FIRST_PAGINATION_ID
					? live
					: cached;
			queries[Number(key)] = page;
		}
		return [cached, live];
	}, [current.queries, cacheSavedStreamFirstPage]);
	const cachedResults = useCachedQueries(cachedQueries);
	const liveResults = useQueries(liveQueries);
	const resultsObject = useMemo(() => ({ ...cachedResults, ...liveResults }), [cachedResults, liveResults]) as Record<
		number,
		| (PaginationResult<PaginatedQueryItem<Query>> & { directoryView?: files_IndexDirectoryView; viewChanged?: true })
		| Error
		| undefined
	>;
	const [results, lastResult, nextState, directoryView, refused, splitting = false] = useMemo<
		[
			PaginatedQueryItem<Query>[],
			(PaginationResult<PaginatedQueryItem<Query>> & { directoryView?: files_IndexDirectoryView }) | undefined,
			PageState | "reset" | "refuse" | null,
			files_IndexDirectoryView | undefined,
			boolean,
			boolean?,
		]
	>(() => {
		let waitingForView = false;
		let invalidCursor = false;
		let refusal = false;
		const pinnedCohort =
			current.args.reportViewChange === true && current.args.stream === "cohort" && current.args.pageView != null;
		let directoryView: files_IndexDirectoryView | undefined;
		// A failed split child is defined too. Check all pages before showing rows or swapping a split.
		for (const key of [...current.pageKeys, ...Object.values(current.ongoingSplits).flat()]) {
			const result = resultsObject[key];
			if (!(result instanceof Error)) {
				if (current.args.reportViewChange === true && result?.viewChanged) {
					// Only the normal directory stream can refresh its own view.
					if (directory && !pinnedCohort) invalidCursor = true;
					else waitingForView = true;
					continue;
				}
				if (directory && result !== undefined) {
					if ("refused" in result && result.refused === true) refusal = true;
					const view = result.directoryView;
					if (directoryView === undefined) directoryView = view;
					else if (directoryView?.cohortId !== view?.cohortId || directoryView?.view !== view?.view)
						invalidCursor = true;
				}
				continue;
			}
			const data = result instanceof ConvexError ? result.data : null;
			if (directory && data !== null && typeof data === "object" && "reason" in data) {
				if (data.reason === "listed_folder_refused") {
					refusal = true;
					continue;
				}
			}
			if (
				data !== null &&
				typeof data === "object" &&
				"reason" in data &&
				(data.reason === "saved_move_view_changed" ||
					(pinnedCohort && data.reason === "saved_directory_view_changed") ||
					data.reason === "saved_search_view_changed" ||
					(!directory && data.reason === "saved_index_view_changed")) &&
				"paginationError" in data &&
				data.paginationError === "InvalidCursor"
			) {
				waitingForView = true;
				continue;
			}
			if (
				result.message.includes("InvalidCursor") ||
				(data !== null &&
					typeof data === "object" &&
					"isConvexSystemError" in data &&
					data.isConvexSystemError === true &&
					"paginationError" in data &&
					data.paginationError === "InvalidCursor")
			) {
				invalidCursor = true;
				continue;
			}
			throw result;
		}
		// The caller cannot open the folder. Drop every later page and pending split, and keep one open
		// first page that answers again when access comes back. A lone open first page that is refused
		// stays as it is, so a refusal never loops.
		if (refusal) {
			const first = current.queries[0];
			const firstResult = resultsObject[0];
			if (
				current.pageKeys.length === 1 &&
				current.pageKeys[0] === 0 &&
				Object.keys(current.ongoingSplits).length === 0 &&
				first?.args.paginationOpts.endCursor == null &&
				firstResult !== undefined &&
				!(firstResult instanceof Error)
			) {
				return [[], firstResult, current.refused ? null : { ...current, refused: true }, null, true];
			}
			return [[], undefined, "refuse", undefined, true];
		}
		// A cursor reset still has old view args. Wait first, but never hide another error.
		if (waitingForView) return [[], undefined, null, undefined, current.refused];
		if (invalidCursor) return [[], undefined, "reset", undefined, current.refused];
		// Join two pages only when the first ends where the second starts. A page whose saved end was lost
		// (it was refused, then access came back) can end at a new row, and a row between the two pages
		// would never show. Start again from page 1 then, like a cursor error.
		const pagesJoin =
			!directory ||
			current.pageKeys.every((key, index) => {
				const previous = index === 0 ? undefined : resultsObject[current.pageKeys[index - 1]!];
				return (
					previous === undefined ||
					previous instanceof Error ||
					previous.continueCursor === current.queries[key]?.args.paginationOpts.cursor
				);
			});
		if (!pagesJoin) return [[], undefined, "reset", undefined, current.refused];
		const rows: PaginatedQueryItem<Query>[] = [];
		let result: PaginationResult<PaginatedQueryItem<Query>> | undefined;
		let next: PageState | null = null;
		for (const key of current.pageKeys) {
			const page = resultsObject[key];
			if (page === undefined) return [rows, undefined, next, undefined, current.refused];
			if (page instanceof Error) throw page;
			if (!result && current.refused) next = { ...(next ?? current), refused: false };
			result = page;
			const split = current.ongoingSplits[key];
			if (split) {
				if (split.every((splitKey) => resultsObject[splitKey] !== undefined))
					next = complete_split(key)(next ?? current);
			} else if (
				page.splitCursor &&
				(page.pageStatus === "SplitRecommended" ||
					page.pageStatus === "SplitRequired" ||
					page.page.length > options.initialNumItems * 2)
			)
				next = split_page(key, page.splitCursor, page.continueCursor, page.directoryView)(next ?? current);
			// The caller keeps its previous complete display while a required split loads.
			if (page.pageStatus === "SplitRequired") return [rows, undefined, next, undefined, false, true];
			rows.push(...page.page);
		}
		// A directory reset refills the requested rows before it settles.
		if (current.refilling && result) {
			if (rows.length < current.requestedItems && !result.isDone) {
				return [
					[],
					undefined,
					add_page(next ?? current, {
						numItems: options.initialNumItems,
						continueCursor: result.continueCursor,
						directoryView,
						// Only a directory pager refills, and it always saves page ends.
						pinPageEnds: true,
					}),
					undefined,
					false,
				];
			}
			next = { ...(next ?? current), refilling: false };
		}
		return [rows, result, next, directoryView, false];
	}, [resultsObject, current, options.initialNumItems, directory]);
	// Keep the page calculation pure. Apply only its derived transition during render.
	if (nextState === "reset")
		setState(createInitialState(next_pagination_id(), directory ? current.requestedItems : undefined, directory));
	else if (nextState === "refuse")
		setState(createInitialState(next_pagination_id(), current.requestedItems, true, true));
	else if (nextState !== null) setState(nextState);
	const status = useMemo(() => {
		if (!lastResult)
			return {
				status: current.nextPageKey === 1 ? ("LoadingFirstPage" as const) : ("LoadingMore" as const),
				isLoading: true as const,
				loadMore: (_numItems: number) => {},
			};
		if (lastResult.isDone)
			return { status: "Exhausted" as const, isLoading: false as const, loadMore: (_numItems: number) => {} };
		let loadingMore = false;
		return {
			status: "CanLoadMore" as const,
			isLoading: false as const,
			loadMore: (numItems: number) => {
				if (loadingMore) return;
				// Block a second call before the next render, like Convex's usePaginatedQuery.
				// Each new status object gets a fresh flag, so this reassignment is safe.
				// oxlint-disable-next-line react/immutability
				loadingMore = true;
				setState((previous) => {
					// New args can reuse the same ID, so check the args too.
					if (previous.id !== current.id || previous.args !== current.args) return previous;
					return add_page(
						{ ...previous, requestedItems: previous.requestedItems + numItems },
						{
							numItems,
							continueCursor: lastResult.continueCursor,
							directoryView: lastResult.directoryView,
							// Save each page's end when the next page loads. A refused page loses its saved
							// end, so without this a row could fall between two pages after access comes back.
							pinPageEnds: directory,
						},
					);
				});
			},
		};
	}, [lastResult, current.id, current.args, current.nextPageKey, directory]);
	// The tree can retain an older result and its button while this view waits.
	const loadMore = useFn(status.loadMore);
	const firstPage = resultsObject[current.pageKeys[0]!];
	return {
		rawHits: current.pageKeys.reduce((count, key) => {
			const page = resultsObject[key];
			return count + (page && "rawHits" in page && typeof page.rawHits === "number" ? page.rawHits : 0);
		}, 0),
		firstPage:
			firstPage instanceof Error || (current.args.reportViewChange === true && firstPage?.viewChanged)
				? undefined
				: (firstPage as FunctionReturnType<Query> | undefined),
		results,
		splitting,
		...status,
		loadMore,
		directoryView: directoryView as QueryDirectoryView<Query> | undefined,
		refused,
	};
}

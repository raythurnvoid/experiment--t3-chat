import "./files-search-spaces.css";
import { memo, useEffect, useState, type ReactNode } from "react";
import { useFilesSearchRound, useFilesSearchSaved, type FilesSearchSavedList } from "@/hooks/files-search-hooks.ts";
import { useFn } from "@/hooks/utils-hooks.ts";
import type { app_convex_Id } from "@/lib/app-convex-client.ts";
import { MyButton } from "../my-button.tsx";

/**
 * How many matches of one list a space shows before Show more.
 */
const PREVIEW_MAX_ROWS = 3;

type FilesSpaceSearch = ReturnType<typeof useFilesSearchSaved>;

function search_lists(search: FilesSpaceSearch) {
	return !search.contents || search.contents === "folder" ? [search.names] : [search.names, search.contents];
}

function preview_list(list: FilesSearchSavedList, expanded: boolean, expand: () => void): FilesSearchSavedList {
	if (expanded || list.rows.length <= PREVIEW_MAX_ROWS) return list;
	return { ...list, rows: list.rows.slice(0, PREVIEW_MAX_ROWS), status: "more", loadMore: expand };
}

type FilesSpaceResults_Props = {
	id: string;
	name: string;
	search: FilesSpaceSearch;
	render: FilesSearchSpaces_Props["render"];
	onReady: (id: string, ready: boolean) => void;
};

/**
 * The results of one space, or nothing when it has no match. It reports when its first page is ready.
 */
const FilesSpaceResults = memo(function FilesSpaceResults(props: FilesSpaceResults_Props) {
	const { id, name, search, render, onReady } = props;

	const [expanded, setExpanded] = useState(false);

	const ready = search_lists(search).every((list) => list.status !== "loading");
	const isEmpty = search_lists(search).every(
		(list) => !list.problem && list.status === "done" && !list.rows.length && !list.isTopMatches,
	);

	const expand = () => setExpanded(true);

	useEffect(() => {
		onReady(id, ready);
		return () => onReady(id, false);
	}, [id, ready, onReady]);

	if (!ready || isEmpty) {
		return null;
	}

	return render(
		{
			...search,
			names: preview_list(search.names, expanded, expand),
			contents:
				!search.contents || search.contents === "folder"
					? search.contents
					: preview_list(search.contents, expanded, expand),
		},
		name,
	);
});

type FilesPrivateSpace_Props = Pick<
	FilesSearchSpaces_Props,
	"membershipId" | "searchQuery" | "withContents" | "render"
> & {
	id: string;
	name: string;
	path: string;
	/**
	 * The space's node id when the reader is a guest, or null.
	 */
	guestSpaceId: app_convex_Id<"files_nodes"> | null;
	onReady: FilesSpaceResults_Props["onReady"];
};

/**
 * Search one private space. Each space owns its search cursors.
 */
const FilesPrivateSpace = memo(function FilesPrivateSpace(props: FilesPrivateSpace_Props) {
	const { id, membershipId, searchQuery, withContents, name, path, guestSpaceId, render, onReady } = props;

	const search = useFilesSearchSaved({
		membershipId,
		searchQuery,
		withContents,
		spacePath: path,
		guestSpaceId: guestSpaceId ?? undefined,
	});

	return <FilesSpaceResults id={id} name={name} search={search} render={render} onReady={onReady} />;
});

type FilesSearchSpaces_ClassNames = "FilesSearchSpaces-status";

type FilesSearchSpaces_CustomAttributes = {
	/**
	 * `done` when every space of the shown rounds has answered.
	 */
	"data-search-state": "searching" | "done";
};

type FilesSearchSpaces_Props = {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	searchQuery: string;
	withContents: boolean;
	/**
	 * The search of General. It also holds the list of spaces.
	 */
	general: FilesSpaceSearch;
	render: (search: FilesSpaceSearch, space: string) => ReactNode;
};

/**
 * Search General and the private spaces the reader can open, some spaces per round, with one result
 * group per space. The space list and every visible result stay subscribed, so an access change shows
 * at once.
 */
export const FilesSearchSpaces = memo(function FilesSearchSpaces(props: FilesSearchSpaces_Props) {
	const { membershipId, searchQuery, withContents, general, render } = props;
	const { onRoundReady } = general;

	const [ready, setReady] = useState(new Set<string>());
	const { spaces, loading, count, total, hasGeneral, next, nextCount } = useFilesSearchRound({
		membershipId,
		directory: general.directory,
		scope: searchQuery,
	});

	const searched =
		Number(hasGeneral && ready.has("general")) +
		spaces.filter(([id, row]) => row.archiveOperationId !== null || ready.has(id)).length;
	const skipped = spaces.filter(([, row]) => row.archiveOperationId !== null).length;
	const complete = !loading && searched === count;

	const handleReady = useFn<FilesSpaceResults_Props["onReady"]>((id, value) => {
		setReady((previous) => {
			if (previous.has(id) === value) return previous;
			const next = new Set(previous);
			if (value) next.add(id);
			else next.delete(id);
			return next;
		});
	});

	useEffect(() => {
		onRoundReady(complete);
		return () => onRoundReady(false);
	}, [complete, onRoundReady]);

	if (loading && !ready.size) {
		return <p className={"FilesSearchSpaces-status" satisfies FilesSearchSpaces_ClassNames}>Loading spaces…</p>;
	}

	return (
		<>
			{hasGeneral && (
				<FilesSpaceResults id="general" name="General" search={general} render={render} onReady={handleReady} />
			)}
			{spaces.map(
				([id, row]) =>
					row.archiveOperationId === null && (
						<FilesPrivateSpace
							key={id}
							id={id}
							membershipId={membershipId}
							searchQuery={searchQuery}
							withContents={withContents}
							name={row.name}
							path={row.path}
							guestSpaceId={hasGeneral ? null : row._id}
							render={render}
							onReady={handleReady}
						/>
					),
			)}
			<p
				role="status"
				className={"FilesSearchSpaces-status" satisfies FilesSearchSpaces_ClassNames}
				{...({ "data-search-state": complete ? "done" : "searching" } satisfies FilesSearchSpaces_CustomAttributes)}
			>
				{complete ? `${searched - skipped} of ${total} spaces searched` : `Searching spaces… ${searched} of ${total}`}
				{complete && skipped > 0 && ` · ${skipped} in Trash skipped`}
			</p>
			{count < total && (
				<MyButton variant="ghost" disabled={searched < count} onClick={next}>
					Search next {nextCount} spaces
				</MyButton>
			)}
		</>
	);
});

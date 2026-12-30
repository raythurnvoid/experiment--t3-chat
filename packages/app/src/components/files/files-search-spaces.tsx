import "./files-search-spaces.css";
import { memo, useEffect, useState, type ReactNode } from "react";
import { useFilesSearchRound, useFilesSearchSaved, type FilesSearchSavedList } from "@/hooks/files-search-hooks.ts";
import { useFn } from "@/hooks/utils-hooks.ts";
import type { app_convex_Id } from "@/lib/app-convex-client.ts";
import { MyButton } from "../my-button.tsx";

type FilesSpaceSearch = ReturnType<typeof useFilesSearchSaved>;
type FilesSearchSpaces_ClassNames = "FilesSearchSpaces-status";
type FilesSearchSpaces_Props = {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	searchQuery: string;
	withContents: boolean;
	render: (search: FilesSpaceSearch, space?: string) => ReactNode;
};

function lists(search: FilesSpaceSearch) {
	return !search.contents || search.contents === "folder" ? [search.names] : [search.names, search.contents];
}

function preview(list: FilesSearchSavedList, expanded: boolean, expand: () => void): FilesSearchSavedList {
	if (expanded || list.rows.length <= 3) return list;
	return { ...list, rows: list.rows.slice(0, 3), status: "more", loadMore: expand };
}

type FilesSpaceResults_Props = {
	search: FilesSpaceSearch;
	name: string;
	render: FilesSearchSpaces_Props["render"];
	id: string;
	onReady: (id: string, ready: boolean) => void;
};
const FilesSpaceResults = memo(function FilesSpaceResults(props: FilesSpaceResults_Props) {
	const { search, name, render, id, onReady } = props;
	const [expanded, setExpanded] = useState(false);
	const ready = lists(search).every((list) => list.status !== "loading");
	useEffect(() => {
		onReady(id, ready);
		return () => onReady(id, false);
	}, [id, ready, onReady]);
	if (
		!ready ||
		lists(search).every((list) => !list.problem && list.status === "done" && !list.rows.length && !list.isTopMatches)
	)
		return null;
	const expand = () => setExpanded(true);
	return render(
		{
			...search,
			names: preview(search.names, expanded, expand),
			contents:
				!search.contents || search.contents === "folder" ? search.contents : preview(search.contents, expanded, expand),
		},
		name,
	);
});

type FilesPrivateSpace_Props = FilesSearchSpaces_Props & {
	path: string;
	name: string;
	id: string;
	guestSpaceId?: app_convex_Id<"files_nodes">;
	onReady: (id: string, ready: boolean) => void;
};
const FilesPrivateSpace = memo(function FilesPrivateSpace(props: FilesPrivateSpace_Props) {
	const search = useFilesSearchSaved({
		membershipId: props.membershipId,
		searchQuery: props.searchQuery,
		withContents: props.withContents,
		spacePath: props.path,
		guestSpaceId: props.guestSpaceId,
	});
	return (
		<FilesSpaceResults id={props.id} search={search} name={props.name} render={props.render} onReady={props.onReady} />
	);
});

// Each space owns its search cursors. The directory and every visible result stay subscribed to access changes.
export const FilesSearchSpaces = memo(function FilesSearchSpaces(
	props: FilesSearchSpaces_Props & { general: FilesSpaceSearch },
) {
	const { membershipId, general, render } = props;
	const [ready, setReady] = useState(new Set<string>());
	const { spaces, loading, count, total, hasGeneral, next, nextCount } = useFilesSearchRound({
		membershipId,
		directory: general.directory,
		scope: props.searchQuery,
	});
	const update = useFn((id: string, value: boolean) => {
		setReady((previous) => {
			if (previous.has(id) === value) return previous;
			const next = new Set(previous);
			if (value) next.add(id);
			else next.delete(id);
			return next;
		});
	});
	const searched =
		Number(hasGeneral && ready.has("general")) +
		spaces.filter(([id, row]) => row.archiveOperationId !== null || ready.has(id)).length;
	const skipped = spaces.filter(([, row]) => row.archiveOperationId !== null).length;
	const complete = !loading && searched === count;
	const { onRoundReady } = general;
	useEffect(() => {
		onRoundReady(complete);
		return () => onRoundReady(false);
	}, [complete, onRoundReady]);
	if (loading && !ready.size)
		return <p className={"FilesSearchSpaces-status" satisfies FilesSearchSpaces_ClassNames}>Loading spaces…</p>;

	return (
		<>
			{hasGeneral && (
				<FilesSpaceResults search={general} id="general" name="General" render={render} onReady={update} />
			)}
			{spaces.map(
				([id, row]) =>
					row.archiveOperationId === null && (
						<FilesPrivateSpace
							key={id}
							{...props}
							guestSpaceId={hasGeneral ? undefined : row._id}
							name={row.name}
							path={row.path}
							id={id}
							onReady={update}
						/>
					),
			)}
			<p role="status" className={"FilesSearchSpaces-status" satisfies FilesSearchSpaces_ClassNames}>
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

import { useEffect, useState, type ReactNode } from "react";
import { useFilesSearchRound, useFilesSearchSaved, type FilesSearchSavedList } from "@/hooks/files-search-hooks.ts";
import { useFn } from "@/hooks/utils-hooks.ts";
import type { app_convex_Id } from "@/lib/app-convex-client.ts";
import { MyButton } from "../my-button.tsx";

type Search = ReturnType<typeof useFilesSearchSaved>;
type Props = {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	searchQuery: string;
	withContents: boolean;
	render: (search: Search, space?: string) => ReactNode;
};

function lists(search: Search) {
	return !search.contents || search.contents === "folder" ? [search.names] : [search.names, search.contents];
}

function preview(list: FilesSearchSavedList, expanded: boolean, expand: () => void): FilesSearchSavedList {
	if (expanded || list.rows.length <= 3) return list;
	return { ...list, rows: list.rows.slice(0, 3), status: "more", loadMore: expand };
}

function SpaceResults(props: {
	search: Search;
	name: string;
	render: Props["render"];
	id: string;
	onReady: (id: string, ready: boolean) => void;
}) {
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
}

function PrivateSpace(
	props: Props & { path: string; name: string; id: string; onReady: (id: string, ready: boolean) => void },
) {
	const search = useFilesSearchSaved({
		membershipId: props.membershipId,
		searchQuery: props.searchQuery,
		withContents: props.withContents,
		spacePath: props.path,
	});
	return <SpaceResults id={props.id} search={search} name={props.name} render={props.render} onReady={props.onReady} />;
}


// Each space owns its search cursors. The directory and every visible result stay subscribed to access changes.
export function FilesSearchSpaces(props: Props & { general: Search }) {
	const { membershipId, general, render } = props;
	const [ready, setReady] = useState(new Set<string>());
	const { spaces, loading, count, total, hasGeneral, next, nextCount } = useFilesSearchRound(
		membershipId,
		general.directory,
		props.searchQuery,
	);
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
	if (loading) return <p>Loading spaces…</p>;
	const complete = searched === count;

	return (
		<>
			{hasGeneral && <SpaceResults search={general} id="general" name="General" render={render} onReady={update} />}
			{spaces.map(
				([id, row]) =>
					row.archiveOperationId === null && (
						<PrivateSpace key={id} {...props} name={row.name} path={row.path} id={id} onReady={update} />
					),
			)}
			<p role="status">
				{complete ? `${searched} of ${total} spaces searched` : `Searching spaces… ${searched} of ${total}`}
			</p>
			{count < total && (
				<MyButton variant="ghost" disabled={searched < count} onClick={next}>
					Search next {nextCount} spaces
				</MyButton>
			)}
		</>
	);
}

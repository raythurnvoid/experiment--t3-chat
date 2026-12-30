import { useQueries } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useFilesSearchSaved, type FilesSearchSavedList } from "@/hooks/files-search-hooks.ts";
import { useFn } from "@/hooks/utils-hooks.ts";
import { app_convex_api, type app_convex_Id } from "@/lib/app-convex-client.ts";
import { useAppLocalStorageValue } from "@/lib/storage.ts";
import { MyButton } from "../my-button.tsx";

const ROUND = 20;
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
	const [wanted, setWanted] = useState(ROUND);
	const [ready, setReady] = useState(new Set<string>());
	const directory = general.directory;
	const preferences = useAppLocalStorageValue(`app_state::files_spaces::scope::${membershipId}`);
	const preferred = useMemo(
		() => [...new Set([...preferences.pinned, ...preferences.recent])].slice(0, wanted),
		[preferences, wanted],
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
	const byId = new Map<string, { name: string; path: string; archiveOperationId: string | null }>();
	for (const id of preferred) {
		const node = priority[id];
		if (node && !(node instanceof Error) && node.restrictedScopeNodeId === id && node._id === id) byId.set(id, node);
	}
	for (const row of directory.results) byId.set(row._id, row);
	const spaces = [...byId].slice(0, wanted - Number(hasGeneral));
	const loading = !first || preferred.some((id) => priority[id] === undefined);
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
	const count = Math.min(wanted, total);
	useEffect(() => {
		if (spaces.length + Number(hasGeneral) < count && directory.status === "CanLoadMore") directory.loadMore(ROUND);
	}, [spaces.length, hasGeneral, count, directory]);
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
				<MyButton variant="ghost" disabled={searched < count} onClick={() => setWanted(wanted + ROUND)}>
					Search next {Math.min(ROUND, total - count)} spaces
				</MyButton>
			)}
		</>
	);
}

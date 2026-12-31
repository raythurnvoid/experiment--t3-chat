import { useSyncExternalStore } from "react";
import {
	app_convex,
	app_convex_api,
	type app_convex_FunctionReturnType,
	type app_convex_Id,
} from "@/lib/app-convex-client.ts";

// Share the first active and history pages for My jobs and the open space, sliced per target file.
// The bell can load older pages. File badges stay bounded to these recent pages.

type Activity = app_convex_FunctionReturnType<typeof app_convex_api.activities_feed.list_page>["page"][number];
type activities_NodeSlice = Extract<Activity, { targets: unknown }>[];

type ActivitiesFeed = {
	dispose: () => void;
	listenerCount: number;
	/** Cached per-node slices; the fingerprint keeps snapshot references stable across feed updates. */
	slicesByNodeId: Map<string, { fingerprint: string; snapshot: activities_NodeSlice }>;
	listenersByNodeId: Map<string, Set<() => void>>;
};

const feeds_by_space = new Map<string, ActivitiesFeed>();

const EMPTY_NODE_SLICE: activities_NodeSlice = [];

function apply_feed_result(feed: ActivitiesFeed, result: activities_NodeSlice | undefined) {
	if (result === undefined) {
		return;
	}

	// Group the feed by target node; feed order (newest first) carries over into each slice.
	const nextSlicesByNodeId = new Map<string, activities_NodeSlice>();
	for (const activity of result) {
		for (const target of activity.targets) {
			if (target.kind !== "file_node") {
				continue;
			}
			const slice = nextSlicesByNodeId.get(target.id);
			if (slice) {
				slice.push(activity);
			} else {
				nextSlicesByNodeId.set(target.id, [activity]);
			}
		}
	}

	// Every activity write bumps `updatedAt`, so it is enough as the per-slice change signal.
	const changedNodeIds: string[] = [];
	for (const [nodeId, slice] of nextSlicesByNodeId) {
		const fingerprint = slice.map((activity) => `${activity._id}:${activity.updatedAt}`).join("\n");
		const previous = feed.slicesByNodeId.get(nodeId);
		if (previous && previous.fingerprint === fingerprint) {
			continue;
		}
		feed.slicesByNodeId.set(nodeId, { fingerprint, snapshot: slice });
		changedNodeIds.push(nodeId);
	}
	for (const nodeId of feed.slicesByNodeId.keys()) {
		if (!nextSlicesByNodeId.has(nodeId)) {
			feed.slicesByNodeId.delete(nodeId);
			changedNodeIds.push(nodeId);
		}
	}

	for (const nodeId of changedNodeIds) {
		const listeners = feed.listenersByNodeId.get(nodeId);
		if (!listeners) {
			continue;
		}
		for (const listener of listeners) {
			listener();
		}
	}
}

function get_or_create_feed(
	key: string,
	membershipId: app_convex_Id<"organizations_workspaces_users">,
	spaceId: app_convex_Id<"files_nodes"> | null,
) {
	const existing = feeds_by_space.get(key);
	if (existing) {
		return existing;
	}

	const watchers = (["active", "history"] as const).flatMap((section) =>
		[spaceId, undefined].map((spaceId) =>
			app_convex.watchQuery(app_convex_api.activities_feed.list_page, {
				membershipId,
				spaceId,
				section,
				paginationOpts: { cursor: null, numItems: 50 },
			}),
		),
	);

	const feed: ActivitiesFeed = {
		dispose: () => {},
		listenerCount: 0,
		slicesByNodeId: new Map(),
		listenersByNodeId: new Map(),
	};

	// `localQueryResult` throws when the server returned an error for the query (e.g. auth loss).
	const read_local_result = () => {
		try {
			const pages = watchers.map((watcher) => watcher.localQueryResult());
			if (pages.some((page) => page === undefined)) return undefined;
			const jobs = new Map<string, activities_NodeSlice[number]>();
			for (const page of pages) {
				for (const activity of page?.page ?? []) {
					if ("targets" in activity) jobs.set(activity._id, activity);
				}
			}
			return [...jobs.values()].sort((a, b) =>
				a.finishedAt === b.finishedAt
					? b.updatedAt - a.updatedAt
					: (b.finishedAt ?? Infinity) - (a.finishedAt ?? Infinity),
			);
		} catch (error) {
			console.error("[activities] Failed to read the activities feed", { error });
			return undefined;
		}
	};

	const disposers = watchers.map((watcher) =>
		watcher.onUpdate(() => {
			apply_feed_result(feed, read_local_result());
		}),
	);
	feed.dispose = () => disposers.forEach((dispose) => dispose());
	// Seed from the local cache.
	apply_feed_result(feed, read_local_result());

	feeds_by_space.set(key, feed);
	return feed;
}

/**
 * Recent, undismissed activities targeting one file node, active jobs first.
 *
 * Re-renders only when that node's slice changes; nodes without activities share one
 * stable empty array. Pass `nodeId: null` when no file is viewed (no subscription).
 */
export function useFileNodeActivities(args: {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	nodeId: app_convex_Id<"files_nodes"> | null;
	spaceId: app_convex_Id<"files_nodes"> | null;
}) {
	const { membershipId, nodeId, spaceId } = args;
	const key = `${membershipId}:${spaceId}`;

	return useSyncExternalStore(
		(onStoreChange) => {
			if (nodeId === null) {
				return () => {};
			}
			const feed = get_or_create_feed(key, membershipId, spaceId);
			let listeners = feed.listenersByNodeId.get(nodeId);
			if (!listeners) {
				listeners = new Set();
				feed.listenersByNodeId.set(nodeId, listeners);
			}
			listeners.add(onStoreChange);
			feed.listenerCount += 1;

			return () => {
				listeners.delete(onStoreChange);
				if (listeners.size === 0) {
					feed.listenersByNodeId.delete(nodeId);
				}
				feed.listenerCount -= 1;
				if (feed.listenerCount === 0) {
					feed.dispose();
					feeds_by_space.delete(key);
				}
			};
		},
		() =>
			nodeId === null
				? EMPTY_NODE_SLICE
				: (feeds_by_space.get(key)?.slicesByNodeId.get(nodeId)?.snapshot ?? EMPTY_NODE_SLICE),
		() => EMPTY_NODE_SLICE,
	);
}

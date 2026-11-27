import { compareValues, type Value } from "convex/values";
import type { Doc, Id } from "../convex/_generated/dataModel.js";
import type { QueryCtx } from "../convex/_generated/server.js";
import { should_never_happen } from "../shared/shared-utils.ts";
import { files_saved_content_db_get_head } from "./files-saved-content-head.ts";
import { files_saved_index_db_get_view } from "./files-saved-index.ts";
import {
	files_saved_placement_db_get_proposal,
	type files_saved_placement_FixedView,
} from "./files-saved-placement.ts";

type Scope = Pick<Doc<"files_nodes">, "organizationId" | "workspaceId">;
type Source =
	| { nodeId: Id<"files_nodes">; pendingUpdateId?: never }
	| { pendingUpdateId: Id<"files_pending_updates">; proposalRevision: number; nodeId?: never };

export async function files_saved_content_db_get_tags(
	db: QueryCtx["db"],
	args: {
		pendingUpdateId: Id<"files_pending_updates">;
		fixedView?: files_saved_placement_FixedView;
		proposal?: Doc<"files_pending_updates">;
	},
) {
	let tag: files_saved_placement_FixedView | undefined;
	const proposal = args.proposal ?? (await db.get("files_pending_updates", args.pendingUpdateId));
	// Unselected proposals keep their header while their scope docs move.
	const reservation =
		proposal && !proposal.moveCohortId
			? await db
					.query("files_move_source_reservations")
					.withIndex("by_source", (q) => q.eq("source.kind", "proposal").eq("source.id", proposal._id))
					.unique()
			: null;
	const cohortId = proposal?.moveCohortId ?? reservation?.cohortId;
	if (proposal && cohortId) {
		const cohort = await db.get("files_move_cohorts", cohortId);
		if (
			!cohort ||
			cohort.organizationId !== proposal.organizationId ||
			cohort.workspaceId !== proposal.workspaceId ||
			(args.fixedView && args.fixedView.cohortId !== cohort._id)
		)
			throw should_never_happen("Pending content cohort is missing or changed", {
				pendingUpdateId: args.pendingUpdateId,
			});
		tag = { cohortId: cohort._id, view: args.fixedView?.view ?? cohort.visibleView };
	}
	return tag ? [undefined, tag] : [undefined];
}

function compare_keys(left: Array<Value | undefined>, right: Array<Value | undefined>) {
	for (let index = 0; index < left.length; index++) {
		const compared = compareValues(left[index], right[index]);
		if (compared !== 0) return compared;
	}
	return 0;
}

/**
 * Before reads merge original normal/before docs. After reads merge promoted normal/after docs.
 * Replaced docs leave normal before the switch. Unchanged docs can serve both views.
 * Every after doc must seal before the switch.
 * Both ranges belong to one proposal or selected content head. Selected docs win a duplicate stable key.
 */
async function* merge<T>(
	sources: AsyncIterable<T>[],
	key: (doc: T) => Array<Value | undefined>,
	order: "asc" | "desc",
) {
	const iterators = sources.map((source) => source[Symbol.asyncIterator]());
	const heads = await Promise.all(iterators.map((iterator) => iterator.next()));
	try {
		while (heads.some((head) => !head.done)) {
			let winner = -1;
			for (let index = 0; index < heads.length; index++) {
				const head = heads[index]!;
				if (head.done) continue;
				if (winner < 0 || compare_keys(key(head.value), key(heads[winner]!.value!)) * (order === "asc" ? 1 : -1) <= 0)
					winner = index;
			}
			const doc = heads[winner]!.value!;
			const duplicateIndexes = heads.flatMap((head, index) =>
				!head.done && compare_keys(key(head.value), key(doc)) === 0 ? [index] : [],
			);
			yield doc;
			await Promise.all(
				duplicateIndexes.map(async (index) => {
					heads[index] = await iterators[index]!.next();
				}),
			);
		}
	} finally {
		await Promise.all(
			iterators.map(async (iterator) => {
				await iterator.return?.();
			}),
		);
	}
}

/**
 * Collect one write-bounded file or proposal. Workspace lists must use native pagination.
 */
export async function files_saved_content_collect<T>(source: AsyncIterable<T>) {
	const docs: T[] = [];
	for await (const doc of source) docs.push(doc);
	return docs;
}

type TextSource = Scope &
	Source & {
		fixedView?: files_saved_placement_FixedView;
		order?: "asc" | "desc";
		startLine?: number;
		startIndex?: number;
		yjsSequence?: number;
		head?: Doc<"files_saved_content_heads">;
		proposal?: Doc<"files_pending_updates">;
	};

export async function* files_saved_content_db_text_headers(db: QueryCtx["db"], args: TextSource) {
	const order = args.order ?? "asc";
	if (args.nodeId !== undefined) {
		const head = args.head ?? (await files_saved_content_db_get_head(db, args.nodeId, args.fixedView));
		if (
			!head ||
			head.fileNodeId !== args.nodeId ||
			head.organizationId !== args.organizationId ||
			head.workspaceId !== args.workspaceId
		)
			return;
		const chunks =
			args.startLine !== undefined
				? db
						.query("files_text_chunks")
						.withIndex("by_contentHead_lineEnd_chunk", (q) =>
							q.eq("contentHeadId", head._id).eq("pageLayout", head.pageLayout).gte("lineEnd", args.startLine!),
						)
				: args.startIndex !== undefined
					? db
							.query("files_text_chunks")
							.withIndex("by_contentHead_endIndex_chunk", (q) =>
								q.eq("contentHeadId", head._id).eq("pageLayout", head.pageLayout).gte("endIndex", args.startIndex!),
							)
					: db.query("files_text_chunks").withIndex("by_contentHead_yjsSeq_chunk", (q) => {
							const source = q.eq("contentHeadId", head._id).eq("pageLayout", head.pageLayout);
							return args.yjsSequence === undefined ? source : source.eq("yjsSequence", args.yjsSequence);
						});
		yield* chunks.order(order);
		return;
	}
	const proposal =
		args.proposal ?? (await files_saved_placement_db_get_proposal(db, args.pendingUpdateId, args.fixedView));
	if (!proposal || proposal.organizationId !== args.organizationId || proposal.workspaceId !== args.workspaceId) return;
	const layout =
		proposal.pagedTextRevision === args.proposalRevision
			? true
			: proposal.migratedTextRevision === args.proposalRevision
				? "migration"
				: undefined;
	const tags = await files_saved_content_db_get_tags(db, {
		pendingUpdateId: args.pendingUpdateId,
		fixedView: args.fixedView,
		proposal,
	});
	const sources = tags.map((tag) => {
		const chunks =
			args.startLine !== undefined
				? db
						.query("files_text_chunks")
						.withIndex("by_pendingUpdate_lineEnd_chunkIndex", (q) =>
							q
								.eq("pendingUpdateId", args.pendingUpdateId)
								.eq("moveView.cohortId", tag?.cohortId)
								.eq("moveView.view", tag?.view)
								.eq("proposalRevision", args.proposalRevision)
								.eq("pageLayout", layout)
								.gte("lineEnd", args.startLine!),
						)
				: args.startIndex !== undefined
					? db
							.query("files_text_chunks")
							.withIndex("by_pendingUpdate_endIndex_chunkIndex", (q) =>
								q
									.eq("pendingUpdateId", args.pendingUpdateId)
									.eq("moveView.cohortId", tag?.cohortId)
									.eq("moveView.view", tag?.view)
									.eq("proposalRevision", args.proposalRevision)
									.eq("pageLayout", layout)
									.gte("endIndex", args.startIndex!),
							)
					: db
							.query("files_text_chunks")
							.withIndex("by_pendingUpdate_chunkIndex", (q) =>
								q
									.eq("pendingUpdateId", args.pendingUpdateId)
									.eq("moveView.cohortId", tag?.cohortId)
									.eq("moveView.view", tag?.view)
									.eq("proposalRevision", args.proposalRevision)
									.eq("pageLayout", layout),
							);
		return chunks.order(order);
	});
	yield* merge(
		sources,
		(doc) =>
			args.startLine !== undefined
				? [doc.lineEnd, doc.chunkIndex]
				: args.startIndex !== undefined
					? [doc.endIndex, doc.chunkIndex]
					: [doc.chunkIndex],
		order,
	);
}

export async function files_saved_content_db_hydrate_text_chunk(
	db: QueryCtx["db"],
	header: Doc<"files_text_chunks">,
	bodies?: Map<Id<"files_text_bodies">, Promise<string>>,
) {
	if (!header.textId) {
		if (header.textChunk === undefined) throw should_never_happen("Exact text header has no body", { id: header._id });
		return { ...header, textChunk: header.textChunk };
	}
	let text = bodies?.get(header.textId);
	if (!text) {
		text = db.get("files_text_bodies", header.textId).then((body) => {
			if (!body) throw should_never_happen("Exact text body is missing", { id: header._id });
			return body.text;
		});
		bodies?.set(header.textId, text);
	}
	return { ...header, textChunk: await text };
}

export async function* files_saved_content_db_text_chunks(db: QueryCtx["db"], args: TextSource) {
	for await (const header of files_saved_content_db_text_headers(db, args)) {
		yield await files_saved_content_db_hydrate_text_chunk(db, header);
	}
}

export async function* files_saved_content_db_plain_text_chunks(
	db: QueryCtx["db"],
	args: Scope & Source & { fixedView?: files_saved_placement_FixedView },
): AsyncGenerator<Doc<"files_plain_text_chunks">> {
	if (args.nodeId !== undefined) {
		const node = await db.get("files_nodes", args.nodeId);
		if (!node || node.organizationId !== args.organizationId || node.workspaceId !== args.workspaceId) return;
		// Search may still show the complete index from before the latest source Save.
		const view = args.fixedView ?? (await files_saved_index_db_get_view(db, args));
		const tags = view.cohortId && view.view ? [undefined, { cohortId: view.cohortId, view: view.view }] : [undefined];
		const sources = tags.map((tag) =>
			db
				.query("files_plain_text_chunks")
				.withIndex("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("sourceKind", "committed")
						.eq("fileNodeId", args.nodeId!)
						.eq("moveView.cohortId", tag?.cohortId)
						.eq("moveView.view", tag?.view),
				),
		);
		yield* merge(
			sources,
			(doc) => [doc.sourceKind === "committed" ? doc.yjsSequence : undefined, doc.chunkIndex],
			"asc",
		);
		return;
	}
	const tags = await files_saved_content_db_get_tags(db, {
		pendingUpdateId: args.pendingUpdateId,
		fixedView: args.fixedView,
	});
	const sources = tags.map((tag) =>
		db
			.query("files_plain_text_chunks")
			.withIndex("by_pendingUpdate_chunkIndex", (q) =>
				q
					.eq("pendingUpdateId", args.pendingUpdateId)
					.eq("moveView.cohortId", tag?.cohortId)
					.eq("moveView.view", tag?.view)
					.eq("proposalRevision", args.proposalRevision),
			),
	);
	yield* merge(sources, (doc) => [doc.chunkIndex], "asc");
}

export async function* files_saved_content_db_yjs_updates(
	db: QueryCtx["db"],
	args: Scope & {
		nodeId: Id<"files_nodes">;
		fixedView?: files_saved_placement_FixedView;
		order?: "asc" | "desc";
		afterSequence?: number;
		throughSequence?: number;
	},
): AsyncGenerator<Doc<"files_yjs_updates">> {
	const organizationId = db.normalizeId("organizations", args.organizationId);
	const workspaceId = db.normalizeId("organizations_workspaces", args.workspaceId);
	if (!organizationId || !workspaceId) return;
	const head = await files_saved_content_db_get_head(db, args.nodeId, args.fixedView);
	if (!head || head.organizationId !== organizationId || head.workspaceId !== workspaceId) return;
	if (!head.yjsLastSequenceId) return;
	const logOwner = head.yjsContentHeadId;
	if (!logOwner) throw should_never_happen("Yjs content owner is missing", { headId: head._id });
	yield* db
		.query("files_yjs_updates")
		.withIndex("by_contentHead_sequence", (q) => {
			const source = q.eq("contentHeadId", logOwner);
			const after = args.afterSequence === undefined ? source : source.gt("sequence", args.afterSequence);
			return args.throughSequence === undefined ? after : after.lte("sequence", args.throughSequence);
		})
		.order(args.order ?? "asc");
}

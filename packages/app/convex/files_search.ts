import type { Doc, Id } from "./_generated/dataModel.js";
import type { QueryCtx } from "./_generated/server.js";
import type { Infer } from "convex/values";
import type { ai_chat_workspaces_source_validator } from "./schema.ts";
import {
	access_control_create_file_checker,
	access_control_db_filter_readable_file_nodes,
	type access_control_Subject,
} from "./access_control.ts";
import { access_control_subject_reads_drafts } from "../shared/access-control.ts";
import { files_visible_db_create_reader } from "./files_visible_db.ts";
import { files_db_resolve_scope } from "./files_scopes.ts";
import { files_db_authorize_volume_read } from "./files_volume_access.ts";
import {
	files_pending_update_has_pending_chunks,
	files_pending_update_index_revision,
	files_ROOT_ID,
	type files_VisibleEntry,
} from "../shared/files.ts";
import { organizations_is_global_organization_id } from "../shared/organizations.ts";
import { files_saved_placement_db_get_node } from "../server/files-saved-placement.ts";

/**
 * Reuse access and ancestor reads across one page of indexed results.
 */
export async function files_search_db_create_reader(
	ctx: QueryCtx,
	args: {
		organizationId: Doc<"files_nodes">["organizationId"];
		workspaceId: Doc<"files_nodes">["workspaceId"];
		userId: Id<"users">;
		agentSource?: Infer<typeof ai_chat_workspaces_source_validator>;
		savedOnly?: boolean;
		/** Who the access checks act as. `userId` only picks drafts. */
		subject: access_control_Subject;
	},
) {
	const scope = files_db_resolve_scope(ctx, args.workspaceId);
	let active = true;
	if (scope.kind === "volume") {
		if (organizations_is_global_organization_id(args.organizationId)) active = false;
		else {
			const authorized = await files_db_authorize_volume_read(ctx, {
				organizationId: args.organizationId,
				volumeId: scope.volumeId,
				readerUserId: args.userId,
				agentSource: args.agentSource,
			});
			active = !authorized._nay;
		}
	}
	const ownerReader =
		!args.savedOnly &&
		access_control_subject_reads_drafts(args.subject) &&
		!organizations_is_global_organization_id(args.organizationId) &&
		scope.kind === "workspace"
			? await files_visible_db_create_reader(ctx, {
					organizationId: args.organizationId,
					workspaceId: scope.workspaceId,
					userId: args.userId,
					// Leave the reader most of the read budget, like `find -name`: one deep file reads every
					// folder above it.
					readLimit: 2_000,
				})
			: null;
	const entries = new Map<string, files_VisibleEntry | null>();

	async function resolveDocument(
		document: Doc<
			| "files_metadata_docs"
			| "files_pending_metadata_docs"
			| "files_plain_text_chunks"
			| "files_pending_plain_text_chunks"
		>,
	) {
		if (!active) return null;
		// A pending index doc belongs to one owner. Hide it from every other member, and from callers
		// that read without an owner overlay, such as service accounts and reserved scopes.
		if (document.sourceKind === "pending" && (document.userId !== args.userId || !ownerReader)) return null;

		const target =
			document.sourceKind === "committed" ? { kind: "saved" as const, id: document.fileNodeId } : document.target;
		const key = `${target.kind}:${target.id}`;
		let entry = entries.get(key);
		if (entry === undefined) {
			entry = ownerReader ? await ownerReader.resolveTarget(target) : null;

			// An archive stamps a folder first and the items inside it in later steps. The owner reader
			// drops an item whose folder is stamped. Search keeps that item and the path from its saved placement
			// until the job stamps it too, like a search without an owner overlay does.
			let hasArchivedAncestor = false;
			if (ownerReader && !entry && target.kind === "saved") {
				const node = await files_saved_placement_db_get_node(ctx.db, target.id);
				let parentId = node?.archiveOperationId === null ? node.parentId : files_ROOT_ID;
				while (parentId !== files_ROOT_ID) {
					const parent = await files_saved_placement_db_get_node(ctx.db, parentId);
					if (!parent) break;
					if (parent.archiveOperationId !== null) {
						hasArchivedAncestor = true;
						break;
					}
					parentId = parent.parentId;
				}
			}

			if (!ownerReader || hasArchivedAncestor) {
				if (target.kind === "private") return null;
				const node = await files_saved_placement_db_get_node(ctx.db, target.id);
				const readable =
					node?.archiveOperationId === null &&
					node.organizationId === args.organizationId &&
					node.workspaceId === args.workspaceId
						? await access_control_db_filter_readable_file_nodes(ctx, {
								organizationId: args.organizationId,
								workspaceId: args.workspaceId,
								subject: args.subject,
								nodes: [node],
							})
						: [];
				entry = readable.length > 0 && node ? { kind: "saved", node, pendingUpdate: null, path: node.path } : null;
			}
			entries.set(key, entry);
		}
		if (entry === null) return null;

		// The index can still serve the previous save while it builds the next one.
		// API keys may read snippets only from the file's current saved text.
		if (
			args.savedOnly &&
			(entry.kind !== "saved" ||
				entry.node.kind !== "file" ||
				entry.node.textKind === null ||
				document.sourceKind !== "committed" ||
				document.contentHeadId !== entry.node.contentHeadId)
		)
			return null;

		// A private draft becomes searchable only after its creation intent and its text are sealed.
		if (
			entry.kind === "private" &&
			(entry.pendingUpdate.preparation ||
				!entry.pendingUpdate.createIntent ||
				(entry.pendingUpdate.createIntent.kind === "text" && !entry.pendingUpdate.content))
		)
			return null;

		const pendingUpdate = entry.pendingUpdate;
		const isMetadata = "fieldPath" in document && document.fieldPath.startsWith("metadata.");
		const hasPendingContent =
			pendingUpdate !== null && !pendingUpdate.preparation && files_pending_update_has_pending_chunks(pendingUpdate);

		// Drop an indexed pending doc once its proposal is gone or its revision moved on. A pending
		// metadata doc belongs to a private draft only, and a pending content doc needs current
		// pending chunks. A saved content doc is hidden while the owner has pending content, so one
		// search never returns both copies of the same file.
		if (document.sourceKind === "pending") {
			if (
				!pendingUpdate ||
				pendingUpdate._id !== document.pendingUpdateId ||
				files_pending_update_index_revision(pendingUpdate) !== document.proposalRevision
			)
				return null;
			if (isMetadata ? entry.kind !== "private" : !hasPendingContent) return null;
		} else if (!isMetadata && hasPendingContent) return null;

		return { target, path: entry.path, pendingUpdate };
	}

	return {
		active,
		readsDrafts: ownerReader !== null,
		async canSearchSpace(spaceId: Id<"files_nodes"> | null) {
			if (ownerReader) return await ownerReader.canSearchSpace(spaceId);
			const space = spaceId && (await files_saved_placement_db_get_node(ctx.db, spaceId));
			if (
				spaceId &&
				(!space ||
					space.workspaceId !== args.workspaceId ||
					space.organizationId !== args.organizationId ||
					!space.isRestrictedScopeRoot ||
					space.archiveOperationId !== null)
			)
				return false;
			return await access_control_create_file_checker(ctx, args).can(space, "content.read");
		},
		resolveDocument,
		get exhausted() {
			return ownerReader?.exhausted ?? false;
		},
	};
}

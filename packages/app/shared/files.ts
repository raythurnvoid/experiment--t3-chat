// Lean, cross-runtime file helpers: constants, name/path normalization, and byte helpers.
// Keep this module free of heavy runtime imports (@tiptap/* runtime, yjs,
// marked): Convex evaluates a function module's full static import graph on cold
// start, and many consumers only need these pure helpers. Type-only imports are fine. Yjs helpers
// live in `shared/files-yjs.ts`; Tiptap/Markdown helpers live in `shared/files-tiptap.ts`.

import stringByteLength from "string-byte-length";
import type { JSONContent as TiptapJSONContent } from "@tiptap/core";
import { composite_id } from "../shared/shared-utils.ts";
import { path_extract_segments_from } from "../shared/paths.ts";
import { Result } from "common/errors-as-values-utils.ts";
import type { app_convex_Doc, app_convex_Id } from "./app-convex.ts";
import type { Merge } from "type-fest";

export const files_ROOT_ID = "root" as const;

// The wire field is also read by older open tabs. Active views use their exact owner and read order.
export function files_saved_view_key(ownerId: string, view: "before" | "after", direction: "to_cohort" | "to_normal") {
	return `${ownerId}:${view}:${direction}`;
}

export type files_SavedStream =
	| { kind: "normal"; generation: string | 0 }
	| {
			kind: "cohort";
			cohortId: app_convex_Id<"files_move_cohorts">;
			view: "before" | "after";
			generation: string | 0;
	  };

export type files_IndexStream =
	| { kind: "normal"; generation: string | 0 }
	| {
			kind: "cohort";
			cohortId: app_convex_Id<"files_move_cohorts"> | app_convex_Id<"files_index_runs">;
			view: "before" | "after";
			generation: string | 0;
	  };

export type files_DirectoryView = {
	cohortId: app_convex_Id<"files_move_cohorts">;
	view: "before" | "after";
} | null;

export type files_IndexDirectoryView = {
	cohortId: app_convex_Id<"files_move_cohorts"> | app_convex_Id<"files_index_runs">;
	view: "before" | "after";
} | null;

export type files_PendingTarget = app_convex_Doc<"files_pending_updates">["target"];
export type files_PendingParent = app_convex_Doc<"files_pending_nodes">["parent"];
export type files_VisibleEntry =
	| {
			kind: "saved";
			node: app_convex_Doc<"files_nodes">;
			pendingUpdate: app_convex_Doc<"files_pending_updates"> | null;
			path: string;
	  }
	| {
			kind: "private";
			node: app_convex_Doc<"files_pending_nodes">;
			pendingUpdate: app_convex_Doc<"files_pending_updates">;
			path: string;
	  };

export type files_VisibleTreeNode = Omit<
	app_convex_Doc<"files_nodes">,
	// The public node queries leave out the internal Read-only decision. They also leave out `sortName`,
	// `isRestrictedScopeRoot` and `extendedScopeNodeId`: only the server reads them.
	| "organizationId"
	| "workspaceId"
	| "createdBy"
	| "updatedBy"
	| "readOnlyDecisionId"
	| "sortName"
	| "nameSpaceId"
	| "isRestrictedScopeRoot"
	| "extendedScopeNodeId"
> & {
	organizationId: app_convex_Id<"organizations">;
	workspaceId: app_convex_Id<"organizations_workspaces">;
	createdBy: app_convex_Id<"users">;
	updatedBy: app_convex_Id<"users">;
	canWrite: boolean;
	writeBlockedReason: "permission" | "read_only" | "in_trash" | null;
	// Local flag only. A parent flag never marks a child.
	readOnly: boolean;
};

export const files_SYNTHETIC_ROOT_FOLDER = {
	_id: files_ROOT_ID,
	_creationTime: 0,
	organizationId: "",
	workspaceId: "",
	path: "/",
	treePath: "/",
	pathDepth: 0,
	lowercaseExtension: null,
	name: "",
	kind: "folder",
	contentType: null,
	statsId: null,
	assetId: null,
	pendingContentVersion: 1,
	contentByteSize: null,
	textKind: null,
	collaborationEnabled: null,
	archiveOperationId: null,
	yjsLastSequenceId: null,
	yjsSnapshotId: null,
	contentTooLargeByteSize: null,
	contentShapeMismatchAt: null,
	contentYjsStateTooLargeByteSize: null,
	restrictedScopeNodeId: null,
	parentId: "",
	updatedBy: "",
	createdBy: "",
	updatedAt: 0,
	// Root actions use the live workspace permission query.
	canWrite: false,
	writeBlockedReason: null,
	readOnly: false,
} as const satisfies Merge<
	files_VisibleTreeNode,
	{
		_id: typeof files_ROOT_ID;
		organizationId: "";
		workspaceId: "";
		parentId: "";
		name: "";
		path: "/";
		treePath: "/";
		updatedBy: "";
		updatedAt: 0;
		createdBy: "";
		_creationTime: 0;
	}
>;

/**
 * A new archive operation id. It starts with the time, so ids sort by when the items were archived.
 * The Trash view lists the newest first, and Empty Trash deletes only ids from before it started.
 */
export function files_archive_operation_id_new(now: number, uniquePart: string = crypto.randomUUID()) {
	return `${files_archive_operation_id_cutoff(now)}-${uniquePart}`;
}

/**
 * The start of every id made in the millisecond `now`. An id that sorts below it was made earlier. The
 * random part does not follow time, so ids of the same millisecond never count as earlier.
 */
export function files_archive_operation_id_cutoff(now: number) {
	return `t${String(now).padStart(15, "0")}`;
}

/**
 * When the items of an archive operation were archived, read from its id.
 */
export function files_archive_operation_id_time(archiveOperationId: string) {
	return Number(archiveOperationId.slice(1, 16));
}

/**
 * Require Can manage when a child leaves its restricted scope.
 * Moving the scope folder itself keeps the restriction with it.
 *
 * Frontend mirror of `authorize_leaving_restricted_scope` in `convex/files_nodes.ts`. The backend
 * check is the authority; keep the two rules identical.
 */
export function files_can_move_node_between_restricted_scopes(args: {
	nodeId: app_convex_Id<"files_nodes">;
	sourceRestrictedScopeNodeId: app_convex_Id<"files_nodes"> | null;
	targetRestrictedScopeNodeId: app_convex_Id<"files_nodes"> | null;
	canManageRestrictedScope: (scopeNodeId: app_convex_Id<"files_nodes">) => boolean;
}) {
	return (
		!args.sourceRestrictedScopeNodeId ||
		args.sourceRestrictedScopeNodeId === args.nodeId ||
		args.sourceRestrictedScopeNodeId === args.targetRestrictedScopeNodeId ||
		args.canManageRestrictedScope(args.sourceRestrictedScopeNodeId)
	);
}

/**
 * Find every visible node that holds a visible protected descendant. Deleting such a node
 * removes protected items too, so the UI can explain the refusal. Rename and move never
 * consult this set: protected descendants travel along and keep their rules.
 *
 * Run this once for the whole visible tree instead of searching again for every row.
 */
export function files_collect_protected_descendant_ids(
	nodes: Array<Pick<files_VisibleTreeNode, "_id" | "parentId" | "canWrite">>,
) {
	// The map also accepts "root", which has no node.
	const nodesById = new Map<files_VisibleTreeNode["parentId"], (typeof nodes)[number]>();
	for (const node of nodes) {
		nodesById.set(node._id, node);
	}

	const holderIds = new Set<files_VisibleTreeNode["_id"]>();
	for (const node of nodes) {
		if (node.canWrite) {
			continue;
		}

		// Walk toward the root. Stop at a parent that was already handled.
		let parent = nodesById.get(node.parentId);
		while (parent && !holderIds.has(parent._id)) {
			holderIds.add(parent._id);
			parent = nodesById.get(parent.parentId);
		}
	}

	return holderIds;
}

/**
 * Get the protection label and tooltip for one file-tree row. Return null when no label is needed.
 *
 * A selected-writer rule shows even when the current writer can edit. A plain folder that
 * holds protected children shows no lock; only the protected rows carry one.
 */
export function files_get_read_only_row_labels(args: {
	canWrite: boolean;
	writeBlockedReason: files_VisibleTreeNode["writeBlockedReason"];
	readOnly: boolean;
}) {
	if (args.writeBlockedReason === "in_trash") {
		return { description: "In Trash", tooltip: "This item is in Trash. Restore it to edit." };
	}
	if (args.readOnly) {
		return { description: "Read-only", tooltip: "This item is Read-only." };
	}
	if (!args.canWrite) {
		return args.writeBlockedReason === "read_only"
			? { description: "Read-only", tooltip: "This item is read-only." }
			: { description: "View only", tooltip: "You need Can edit permission to change this item." };
	}

	return null;
}

/**
 * Use the server's write answer for this user plus the parent's answer.
 *
 * Rename and move need both the named item and its immediate parent. A folder with a
 * protected child can still be renamed or moved; the children keep their rules. Delete
 * and archive need every removed item, so a visible protected descendant only warns: the
 * server still checks locked descendants and refuses there.
 */
export function files_get_read_only_capabilities(args: {
	canWrite: boolean;
	parentCanWrite: boolean;
	hasVisibleProtectedDescendant: boolean;
}) {
	const canRelocateOrRename = args.canWrite && args.parentCanWrite;

	return {
		canEditContent: args.canWrite,
		canReceiveChildren: args.canWrite,
		canRelocateOrRename,
		canArchiveOrRestore: args.canWrite && !args.hasVisibleProtectedDescendant,
	};
}

/**
 * Say why one item cannot move to Trash, for the tooltip on the disabled menu item. Return null
 * when it can. It follows `canArchiveOrRestore` above.
 */
export function files_get_archive_disabled_reason(args: {
	canWrite: boolean;
	writeBlockedReason: files_VisibleTreeNode["writeBlockedReason"];
	readOnly: boolean;
	hasVisibleProtectedDescendant: boolean;
}) {
	const readOnlyLabels = files_get_read_only_row_labels(args);
	if (!args.canWrite && readOnlyLabels) {
		return readOnlyLabels.tooltip;
	}
	if (args.hasVisibleProtectedDescendant) {
		return "This folder contains items you cannot change.";
	}

	return null;
}

export const files_YJS_DOC_KEYS = {
	richText: "default",
	plainText: "plain_text",
};

export const files_INITIAL_CONTENT = `\
# Welcome

You can start editing your document here.`;

export type files_ContentType =
	| `text/${"markdown" | "plain" | "html"}${"" | `;charset=${"utf-8"}`}`
	| "application/json"
	| "application/yaml"
	| "application/toml"
	| "text/csv"
	| "text/tab-separated-values"
	| "text/css"
	| "text/javascript"
	| "text/typescript"
	| "application/x-sh"
	| "application/sql"
	| "application/octet-stream";

/**
 * The shape of a file's Yjs document. Markdown files keep the rich text
 * (ProseMirror) document; every other editable text file gets a plain `Y.Text` document.
 */
export type files_YjsRootKind = "rich_text" | "plain_text";

export type files_SpecialFileName = "README.md" | "AGENTS.md" | "SKILL.md";

/**
 * Refusal for a writer rule that lists no writer or the same writer twice.
 */
export const files_WRITE_POLICY_INVALID_WRITERS_MESSAGE = "Choose at least one writer, and each writer only once.";

export const files_MAX_TEXT_CONTENT_BYTES = 900_000;

/**
 * Max bytes for one transported Yjs value: one `files_yjs_updates.update` and one pending state
 * page. Convex rejects values close to 1 MiB, so this cap keeps headroom above the visible
 * 900,000-byte text cap.
 */
export const files_MAX_YJS_WIRE_BYTES = 930_000;

/**
 * Max total bytes of not-yet-materialized update docs per file. This bounds the work one
 * materialization run has to merge. Enforcement starts in the shape-bridge slice; until then the
 * counters are only maintained.
 */
export const files_MAX_UNMATERIALIZED_YJS_UPDATE_BYTES = 8 * 1024 * 1024;

/**
 * Max count of not-yet-materialized update docs per file. Same contract as the byte budget above.
 */
export const files_MAX_UNMATERIALIZED_YJS_UPDATE_COUNT = 256;

/**
 * Max bytes of a whole reconstructed Yjs document state (snapshot plus updates), and of a sealed
 * pending full state. A legal full state can be much larger than one wire value because of
 * tombstones, so this is a separate limit from `files_MAX_YJS_WIRE_BYTES`.
 */
export const files_MAX_YJS_RECONSTRUCTED_STATE_BYTES = 4 * 1024 * 1024;

/**
 * Operator-only ceiling for the Yjs repair action. Normal reads and writes never use this limit.
 */
export const files_MAX_YJS_REPAIR_RECONSTRUCTED_STATE_BYTES = 16 * 1024 * 1024;

// #region content type policy
// `files_nodes.contentType` says what a file is. It picks the document shape of a text file,
// the editor language, and how a download is served. The file NAME is only a hint for creating
// a file when no type is known yet. A rename never changes the stored type.

/**
 * Canonical content type for each supported editable text type, keyed by the lowercase
 * `type/subtype` essence. Common aliases that browsers and tools send map to the same canonical
 * value, so `text/x-yaml` and `application/yaml` become one stored type.
 */
const FILES_EDITABLE_TEXT_CONTENT_TYPE_BY_ESSENCE = new Map<string, files_ContentType>([
	["text/markdown", "text/markdown;charset=utf-8"],
	["text/x-markdown", "text/markdown;charset=utf-8"],
	["text/plain", "text/plain;charset=utf-8"],
	["text/html", "text/html;charset=utf-8"],
	["application/json", "application/json"],
	["application/yaml", "application/yaml"],
	["application/x-yaml", "application/yaml"],
	["text/yaml", "application/yaml"],
	["text/x-yaml", "application/yaml"],
	["application/toml", "application/toml"],
	["text/csv", "text/csv"],
	["text/tab-separated-values", "text/tab-separated-values"],
	["text/css", "text/css"],
	["text/javascript", "text/javascript"],
	["application/javascript", "text/javascript"],
	["application/x-javascript", "text/javascript"],
	["text/typescript", "text/typescript"],
	["application/typescript", "text/typescript"],
	["application/x-sh", "application/x-sh"],
	["text/x-shellscript", "application/x-sh"],
	["application/sql", "application/sql"],
]);

/**
 * The content type a file name hints at. Only file creation reads this, and only when the caller
 * supplied no type of its own.
 */
const FILES_CONTENT_TYPE_HINT_BY_EXTENSION = new Map<string, files_ContentType>([
	["md", "text/markdown;charset=utf-8"],
	["txt", "text/plain;charset=utf-8"],
	["log", "text/plain;charset=utf-8"],
	["html", "text/html;charset=utf-8"],
	["htm", "text/html;charset=utf-8"],
	["json", "application/json"],
	["jsonc", "application/json"],
	["yaml", "application/yaml"],
	["yml", "application/yaml"],
	["toml", "application/toml"],
	["ini", "text/plain;charset=utf-8"],
	["csv", "text/csv"],
	["tsv", "text/tab-separated-values"],
	["css", "text/css"],
	["js", "text/javascript"],
	["mjs", "text/javascript"],
	["cjs", "text/javascript"],
	["jsx", "text/javascript"],
	["ts", "text/typescript"],
	["tsx", "text/typescript"],
	["sh", "application/x-sh"],
	["sql", "application/sql"],
]);

/**
 * Monaco language id per canonical editable text type. Anything unmapped renders as plain text.
 */
const FILES_MONACO_LANGUAGE_ID_BY_CONTENT_TYPE = new Map<files_ContentType, string>([
	["text/markdown;charset=utf-8", "markdown"],
	["text/html;charset=utf-8", "html"],
	["application/json", "json"],
	["application/yaml", "yaml"],
	["text/css", "css"],
	["text/javascript", "javascript"],
	["text/typescript", "typescript"],
	["application/x-sh", "shell"],
	["application/sql", "sql"],
]);

/**
 * Content types a signed download may serve inline. Everything else, `image/svg+xml` and
 * `text/html` included, must download as an attachment so hostile bytes cannot run on the R2
 * origin.
 */
const FILES_INLINE_SERVED_MEDIA_CONTENT_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"video/mp4",
	"video/webm",
]);

/**
 * A `type/subtype` essence: RFC 7231 token characters, lowercase, no spaces.
 */
const FILES_CONTENT_TYPE_ESSENCE_REGEX = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/**
 * The `type` part of an essence alone, like `image`.
 */
const FILES_CONTENT_TYPE_FAMILY_REGEX = /^[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/**
 * Keep a stored type short enough for one header value. It also refuses junk that only looks
 * like a type.
 */
const FILES_CONTENT_TYPE_MAX_LENGTH = 255;

/**
 * The extension rule of the indexed `lowercaseExtension` field, used by `files_lowercase_extension`
 * too: a leading-dot name like `.gitignore` and a trailing-dot name have no extension. Any other
 * rule would let the content type hint and the index disagree.
 */
function files_extension_of(fileName: string) {
	const dotIndex = fileName.lastIndexOf(".");
	if (dotIndex <= 0 || dotIndex === fileName.length - 1) {
		return null;
	}
	return fileName.slice(dotIndex + 1).toLowerCase();
}

/**
 * The indexed `lowercaseExtension` of a node. Folders and extensionless files have none.
 */
export function files_lowercase_extension(path: string, kind: app_convex_Doc<"files_nodes">["kind"]) {
	if (kind !== "file") {
		return null;
	}
	return files_extension_of(path_extract_segments_from(path).at(-1) ?? "");
}

/**
 * Parse a content type. Return the lowercase `type/subtype` essence and the charset parameter
 * when one is present, or `null` when the value is not a valid `type/subtype`. Every parameter must
 * have the `name=value` form, so a broken value is refused instead of stored.
 */
export function files_parse_content_type(value: string) {
	if (value.length > FILES_CONTENT_TYPE_MAX_LENGTH) {
		return null;
	}

	const [rawEssence, ...rawParameters] = value.split(";");
	const essence = rawEssence.trim().toLowerCase();
	if (!FILES_CONTENT_TYPE_ESSENCE_REGEX.test(essence)) {
		return null;
	}

	let charset: string | null = null;
	for (const rawParameter of rawParameters) {
		const separatorIndex = rawParameter.indexOf("=");
		if (separatorIndex === -1) {
			return null;
		}
		const name = rawParameter.slice(0, separatorIndex).trim().toLowerCase();
		const parameterValue = rawParameter
			.slice(separatorIndex + 1)
			.trim()
			// A parameter value may be quoted (`charset="utf-8"`). Store it without the quotes.
			.replace(/^"(.*)"$/, "$1")
			.toLowerCase();
		if (!name || !parameterValue) {
			return null;
		}
		if (name === "charset") {
			charset = parameterValue;
		}
	}

	return { essence, charset };
}

/**
 * The indexed `contentTypeEssence` and `contentTypeFamily` of a stored content type. Every write
 * that sets `contentType` on `files_nodes` or `files_saved_places` spreads this in the same object.
 * Folders and types that do not parse get nulls, so they never match a type filter.
 */
export function files_content_type_index_fields(contentType: string | null) {
	const essence = contentType === null ? null : (files_parse_content_type(contentType)?.essence ?? null);
	return {
		contentTypeEssence: essence,
		contentTypeFamily: essence === null ? null : essence.slice(0, essence.indexOf("/")),
	};
}

/**
 * Parse one `contentTypePrefixes` value of the public files list: a whole family like `image/`, or
 * an exact type like `image/png`. Return the indexed field and the value it must equal, or `null`
 * for anything else, like `image`, `ima` or `image/png;charset=utf-8`. A value is never a partial
 * prefix: `image/p` is the exact type `image/p`.
 */
export function files_parse_content_type_prefix(value: string) {
	const prefix = value.trim().toLowerCase();
	if (prefix.endsWith("/")) {
		const family = prefix.slice(0, -1);
		return FILES_CONTENT_TYPE_FAMILY_REGEX.test(family) ? { field: "contentTypeFamily" as const, value: family } : null;
	}
	return FILES_CONTENT_TYPE_ESSENCE_REGEX.test(prefix) ? { field: "contentTypeEssence" as const, value: prefix } : null;
}

/**
 * Normalize a content type before storing it: a supported editable text type becomes its
 * canonical value, any other type keeps its lowercase essence plus the charset parameter when
 * one was given. Return `null` for invalid syntax.
 */
export function files_normalize_content_type(value: string) {
	const parsed = files_parse_content_type(value);
	if (parsed === null) {
		return null;
	}

	const editableTextContentType = FILES_EDITABLE_TEXT_CONTENT_TYPE_BY_ESSENCE.get(parsed.essence);
	if (editableTextContentType !== undefined) {
		return editableTextContentType;
	}

	return parsed.charset === null ? parsed.essence : `${parsed.essence};charset=${parsed.charset}`;
}

/**
 * Return the canonical editable text type for a stored or declared content type, or `null`
 * when that type is not editable text. Only the mapped types are text; other `application/*`
 * types stay stored bytes.
 */
export function files_editable_text_content_type_of(contentType: string | null | undefined) {
	if (contentType == null) {
		return null;
	}

	const parsed = files_parse_content_type(contentType);
	if (parsed === null) {
		return null;
	}
	return FILES_EDITABLE_TEXT_CONTENT_TYPE_BY_ESSENCE.get(parsed.essence) ?? null;
}

/**
 * Return the Yjs document shape a content type gets, or `null` when the type is not editable
 * text. Markdown keeps the rich text editor and its ProseMirror document. Every other editable
 * text type is a plain text document.
 */
export function files_yjs_root_kind_of_content_type(contentType: string | null | undefined): files_YjsRootKind | null {
	return files_editable_text_shape_of(contentType)?.rootKind ?? null;
}

/**
 * The canonical content type and its document shape (root kind) for a content type. `null` when
 * the type is not editable text, so a stored-bytes type can never become a text document.
 */
export function files_editable_text_shape_of(
	contentType: string | null | undefined,
): { contentType: files_ContentType; rootKind: files_YjsRootKind } | null {
	const editableTextContentType = files_editable_text_content_type_of(contentType);
	if (editableTextContentType === null) {
		return null;
	}
	return {
		contentType: editableTextContentType,
		rootKind: editableTextContentType === "text/markdown;charset=utf-8" ? "rich_text" : "plain_text",
	};
}

/**
 * The content type and its document shape (root kind) a new text file gets when the caller named
 * no type: the name's hint, else plain text. Always a text shape, so there is no file name a text
 * write refuses.
 */
export function files_default_text_shape_for_name(fileName: string): {
	contentType: files_ContentType;
	rootKind: files_YjsRootKind;
} {
	const hint = files_guess_content_type_from_name(fileName);
	return {
		contentType: hint ?? "text/plain;charset=utf-8",
		rootKind: hint === "text/markdown;charset=utf-8" ? "rich_text" : "plain_text",
	};
}

/**
 * Return the Monaco language id for a content type. Unmapped types render as plain text.
 */
export function files_monaco_language_id_of_content_type(contentType: string | null | undefined) {
	const editableTextContentType = files_editable_text_content_type_of(contentType);
	if (editableTextContentType === null) {
		return "plaintext";
	}
	return FILES_MONACO_LANGUAGE_ID_BY_CONTENT_TYPE.get(editableTextContentType) ?? "plaintext";
}

/**
 * Guess a content type from a file name. Use it only when a file is created and the caller
 * supplied no type. Return `null` for an unknown or missing extension.
 */
export function files_guess_content_type_from_name(fileName: string) {
	const extension = files_extension_of(fileName);
	if (extension === null) {
		return null;
	}
	return FILES_CONTENT_TYPE_HINT_BY_EXTENSION.get(extension) ?? null;
}

/**
 * The message every write door returns for a content type that does not parse.
 */
export const files_INVALID_CONTENT_TYPE_MESSAGE = "Invalid content type";

/**
 * The type an upload stores. The caller's type wins when it is valid, `application/octet-stream`
 * included. The name is only a hint when the caller sent no type, and a file with neither is
 * stored bytes. Return `null` for a broken type, so the caller refuses instead of guessing.
 */
export function files_resolve_upload_content_type(args: { contentType: string | undefined; fileName: string }) {
	if (args.contentType !== undefined) {
		return files_normalize_content_type(args.contentType);
	}
	return files_guess_content_type_from_name(args.fileName) ?? ("application/octet-stream" satisfies files_ContentType);
}

/**
 * Build a Content-Disposition value with the file name encoded per RFC 5987, so any Unicode
 * name survives the header without breaking it.
 */
function files_content_disposition(kind: "inline" | "attachment", fileName: string) {
	const encoded = encodeURIComponent(fileName).replace(
		/['()*]/g,
		(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return `${kind}; filename*=UTF-8''${encoded}`;
}

/**
 * Whether a signed download may serve this content type inline, as an image or a video.
 */
export function files_is_inline_media_content_type(contentType: string | null | undefined) {
	const essence = contentType == null ? null : (files_parse_content_type(contentType)?.essence ?? null);
	return essence !== null && FILES_INLINE_SERVED_MEDIA_CONTENT_TYPES.has(essence);
}

/**
 * The response headers every signed R2 download URL must pin, derived from the stored content
 * type. The name only fills the disposition file name. `download` forces media to download too.
 *
 * A presigned R2 GET carries no `nosniff` and no CSP. The signer can set only
 * `responseContentType` and `responseContentDisposition`, so this pinned type plus the
 * disposition is the whole defense against hostile bytes running on the shared R2 origin. Only
 * the literal media set above may serve `inline`. Everything else, editable text, `svg`,
 * `html`, and unknown types, downloads as an attachment. The stored type is client input at
 * upload time, and that is fine here: the inline set holds only types a browser never runs as
 * a page, whatever bytes sit behind them.
 */
export function files_get_signed_download_serving(args: {
	contentType: string | null | undefined;
	fileName: string;
	download?: boolean;
}) {
	const essence = args.contentType == null ? null : (files_parse_content_type(args.contentType)?.essence ?? null);
	if (essence !== null && FILES_INLINE_SERVED_MEDIA_CONTENT_TYPES.has(essence)) {
		return {
			responseContentType: essence,
			responseContentDisposition: files_content_disposition(args.download ? "attachment" : "inline", args.fileName),
		};
	}

	// Editable text keeps its canonical type so a saved download opens in the right app, but it
	// never serves inline: `text/html`-adjacent sniffing is exactly what the attachment blocks.
	const textContentType = files_editable_text_content_type_of(args.contentType);
	return {
		responseContentType: textContentType ?? ("application/octet-stream" satisfies files_ContentType),
		responseContentDisposition: files_content_disposition("attachment", args.fileName),
	};
}
// #endregion content type policy

export function files_get_utf8_byte_size(content: string) {
	return stringByteLength(content);
}

export function files_normalize_lf_newlines(content: string) {
	return content.replace(/\r\n?/g, "\n");
}

/**
 * The one normalization every string→document producer runs at its request boundary, BEFORE any
 * byte count or fan-out: drop one leading U+FEFF (the BOM policy — stored text never begins with
 * a BOM, so Monaco's silent BOM strip cannot make a file dirty-on-open) and normalize CRLF and
 * lone CR to LF. The setter and getter below this line stay byte-transparent and normalize
 * nothing; normalizing only inside the setter would give one file different truths in the
 * document, the R2 snapshot, the chunks, and the stored size.
 */
export function files_normalize_text_document_input(content: string) {
	return files_normalize_lf_newlines(content.charCodeAt(0) === 0xfeff ? content.slice(1) : content);
}

/**
 * Align proposed content's trailing-newline shape to the baseline so AI edits
 * do not flip the file's trailing-newline style.
 */
export function files_normalize_ai_edit_content(content: string, baselineContent: string) {
	if (content.length === 0) {
		return content;
	}

	const baselineHasTrailingNewline = baselineContent.endsWith("\n");
	const contentHasTrailingNewline = content.endsWith("\n");

	if (baselineHasTrailingNewline && !contentHasTrailingNewline) {
		return `${content}\n`;
	}

	if (!baselineHasTrailingNewline && contentHasTrailingNewline) {
		return content.replace(/\n+$/g, "");
	}

	return content;
}

/**
 * 2 GiB. Raw uploads are stored in R2 as-is with one signed PUT.
 *
 * R2 accepts a single PUT up to 5 GiB, so this cap stays under that limit. The
 * Modal file converter `maxBytes` contract stays at 50 MiB, so consumers that
 * route uploads to the converter must enforce their own smaller cap.
 **/
export const files_MAX_UPLOADS_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * How many files one bulk-import mutation or conflict pre-check call accepts.
 * The client chunks to this size and the server rejects bigger calls, so both
 * sides must read the same number.
 */
export const files_IMPORT_MAX_ITEMS_PER_CALL = 50;

/**
 * How many sources one transfer selection page accepts. Paste, Bash `cp`, and the Bash job
 * checkpoint split their sources into pages of this size, and the server refuses bigger pages.
 */
export const files_TRANSFER_SELECTION_PAGE_SIZE = 100;

/**
 * The Activity `errorCode` of a published Move whose cleanup keeps failing. The files already
 * moved, and the server keeps trying.
 */
export const files_MOVE_REPAIR_STUCK_CODE = "move_repair_stuck";

/**
 * The Activity `errorCode` while a Move or Paste waits for another Move in the workspace.
 */
export const files_MOVE_WAIT_CODE = "waiting_for_move";

/**
 * The Activity `errorCode` while a Move or Paste waits for search indexing in the workspace to finish.
 */
export const files_INDEX_WAIT_CODE = "waiting_for_index";

/**
 * What `files_nodes.create_upload_node` answers when the target path is taken and the caller
 * asked it to fail instead of replacing.
 *
 * A caller that picks its own name reads this exact message to decide it should try the next
 * name. Any other refusal (no write access to the parent, file too large) is not fixed by
 * renaming, so it must stop instead.
 */
export const files_UPLOAD_PATH_TAKEN_MESSAGE = "This file already exists.";

/**
 * Turning collaboration on refuses when a save changed the content asset while the new Yjs
 * document was uploading. Whole-text saves with collaboration off do not use this check.
 */
export const files_REPLACE_FILE_CONTENT_STALE_MESSAGE =
	"This file changed while you were saving. Copy your local changes before reloading, then try again.";

/**
 * What the pending doors answer when a content proposal on a file with collaboration off is out
 * of date: a member saved the file after the agent made the change. The Pending changes row, the
 * diff view, and the server all show this one sentence, so it lives in one place.
 */
export const files_PENDING_UPDATE_STALE_BASE_MESSAGE =
	"This file changed. Open Review to update the proposal, or discard it.";

/**
 * A pending row's own view stops when its path is too deep for the read limit. The Pending changes
 * panel matches this message to show a "too deep" row instead of a generic error.
 */
export const files_PENDING_PATH_TOO_DEEP_MESSAGE = "Pending path lookup exceeded its read limit.";

/**
 * A new path goes below a file. The create doors in `public_api.ts` answer it with 409.
 */
export const files_PATH_BELOW_FILE_MESSAGE = "An intermediate segment is owned by a file";

export function files_create_tree_items_list_from_nodes(nodes: files_VisibleTreeNode[]) {
	return [files_SYNTHETIC_ROOT_FOLDER, ...nodes];
}

export type files_TreeItem = ReturnType<typeof files_create_tree_items_list_from_nodes>[number];

export function files_is_node(item: files_TreeItem): item is files_VisibleTreeNode {
	return item._id !== files_ROOT_ID;
}

/**
 * The indexed `treePath` of a node: its path, plus a trailing `/` for a folder other than root.
 */
export function files_derive_tree_path_for_file_node(path: string, kind: app_convex_Doc<"files_nodes">["kind"]) {
	return kind === "folder" && path !== "/" ? `${path}/` : path;
}

/**
 * Convex text search returns at most this many rows for one search, over all its pages.
 */
export const files_TEXT_SEARCH_MAX_RESULTS = 1024;

/**
 * How many folders above a saved node it keeps in `ancestor1` to `ancestor11`.
 */
export const files_ANCESTOR_FIELD_COUNT = 11;

type files_AncestorField = Extract<keyof app_convex_Doc<"files_nodes">, `ancestor${number}`>;

export function files_is_ancestor_field(field: string) {
	return /^ancestor\d+$/.test(field);
}

/**
 * A saved node's stored ancestor ids, top-level folder first.
 */
export function files_ancestor_ids(node: Pick<app_convex_Doc<"files_nodes">, files_AncestorField>) {
	const ids: app_convex_Id<"files_nodes">[] = [];
	for (let index = 1; index <= files_ANCESTOR_FIELD_COUNT; index++) {
		const id = node[`ancestor${index}` as files_AncestorField];
		if (id) ids.push(id);
	}
	return ids;
}

/**
 * Every ancestor field for these ids, top-level folder first. Fields past the last id are
 * `undefined`, so a patch clears them.
 */
export function files_ancestor_fields(ids: app_convex_Id<"files_nodes">[]) {
	const fields = {} as Record<files_AncestorField, app_convex_Id<"files_nodes"> | undefined>;
	for (let index = 1; index <= files_ANCESTOR_FIELD_COUNT; index++)
		fields[`ancestor${index}` as files_AncestorField] = ids[index - 1];
	return fields;
}

export function files_create_room_id(args: { organizationId: string; workspaceId: string; nodeId: string }) {
	const { organizationId, workspaceId, nodeId } = args;

	return composite_id("rooms", "files_nodes", organizationId, workspaceId, nodeId);
}

/**
 * Return the end index of the file stem. The file name is the full leaf name;
 * the stem is the part before the final extension separator.
 */
export function files_find_file_stem_end_index(args: { fileName: string }) {
	const extensionSeparatorIndex = args.fileName.lastIndexOf(".");
	if (extensionSeparatorIndex > 0) {
		return extensionSeparatorIndex;
	}

	return args.fileName.length;
}

export function files_format_size(size: number | undefined) {
	if (size === undefined) {
		return "Unknown";
	}
	if (size < 1024) {
		return `${size} bytes`;
	}
	if (size < 1024 * 1024) {
		return `${(size / 1024).toFixed(1)} KB`;
	}

	return new Intl.NumberFormat(undefined, {
		maximumFractionDigits: 1,
		style: "unit",
		unit: "megabyte",
		unitDisplay: "short",
	}).format(size / (1024 * 1024));
}

export type files_UploadPipelineState =
	| "not_applicable"
	| "waiting_for_upload"
	| "pending_processing"
	| "processing"
	| "terminal";

type files_UploadPipelineAsset = Pick<app_convex_Doc<"files_r2_assets">, "kind" | "r2Key"> & {
	processingWorkId?: app_convex_Doc<"files_r2_assets">["processingWorkId"] | null;
};

// Use asset conversion state as the pipeline signal; editor availability is a separate Yjs outcome.
export function files_get_upload_pipeline_state(
	asset: files_UploadPipelineAsset | null | undefined,
): files_UploadPipelineState {
	if (!asset) {
		return "not_applicable";
	}
	if (asset.processingWorkId === null) {
		return "terminal";
	}
	if (asset.processingWorkId !== undefined) {
		return "processing";
	}
	if (asset.kind === "upload" && !asset.r2Key) {
		return "waiting_for_upload";
	}

	return asset.kind === "upload" ? "pending_processing" : "not_applicable";
}

type FileNodeFieldsForEditability = Pick<app_convex_Doc<"files_nodes">, "kind" | "assetId" | "textKind">;

/**
 * True when the node is a text file the app can read and write, whether or not it is collaborative.
 *
 * Use this for anything that works on the text: reading the committed chunks, replacing the content,
 * choosing the editor, deciding which renames are legal, indexing frontmatter. Use
 * `files_node_has_editable_yjs_state` instead for anything that touches the Yjs document itself.
 *
 * `textKind` is the marker, not the Yjs pointers. Stored upload blobs and read-only mount files
 * also have an `assetId` but keep `textKind` null, so they stay out.
 */
export function files_node_has_editable_text_content<Node extends FileNodeFieldsForEditability | null | undefined>(
	node: Node,
): node is NonNullable<Node> & {
	kind: "file";
	assetId: NonNullable<FileNodeFieldsForEditability["assetId"]>;
	textKind: NonNullable<FileNodeFieldsForEditability["textKind"]>;
} {
	return node?.kind === "file" && node.assetId !== null && node.textKind !== null;
}

export function files_node_has_editable_yjs_state<
	Node extends
		| (FileNodeFieldsForEditability & Pick<app_convex_Doc<"files_nodes">, "yjsSnapshotId" | "yjsLastSequenceId">)
		| null
		| undefined,
>(
	node: Node,
): node is NonNullable<Node> & {
	kind: "file";
	assetId: NonNullable<FileNodeFieldsForEditability["assetId"]>;
	yjsSnapshotId: app_convex_Id<"files_yjs_snapshots">;
	yjsLastSequenceId: app_convex_Id<"files_yjs_docs_last_sequences">;
	textKind: NonNullable<FileNodeFieldsForEditability["textKind"]>;
} {
	// Treat Yjs pointers as the editor-ready signal instead of inferring readiness from MIME metadata.
	// A non-collaborative file is editable text but has no Yjs document, so it fails this on purpose
	// and every Yjs door refuses it.
	return files_node_has_editable_text_content(node) && node.yjsSnapshotId !== null && node.yjsLastSequenceId !== null;
}

type FilePendingUpdateFieldsForContent = Pick<app_convex_Doc<"files_pending_updates">, "content">;
type FilePendingUpdateContent = NonNullable<FilePendingUpdateFieldsForContent["content"]>;

/**
 * Narrow a pending update doc to a content proposal on a collaborative file (Yjs base).
 * Use `files_pending_update_has_content` when only the three branch ids are needed.
 */
export function files_pending_update_has_yjs_content<Row extends FilePendingUpdateFieldsForContent | null | undefined>(
	row: Row,
): row is NonNullable<Row> & {
	content: FilePendingUpdateContent & { base: Extract<FilePendingUpdateContent["base"], { kind: "yjs" }> };
} {
	return row?.content?.base.kind === "yjs";
}

/**
 * Narrow a pending update doc to branches built from a saved content asset.
 */
export function files_pending_update_has_asset_content<
	Row extends FilePendingUpdateFieldsForContent | null | undefined,
>(
	row: Row,
): row is NonNullable<Row> & {
	content: FilePendingUpdateContent & { base: Extract<FilePendingUpdateContent["base"], { kind: "asset" }> };
} {
	return row?.content?.base.kind === "asset";
}

/**
 * Narrow a pending update doc to its content proposal, including a new private file.
 * The schema keeps its base and all three branch ids together.
 */
export function files_pending_update_has_content<Row extends FilePendingUpdateFieldsForContent | null | undefined>(
	row: Row,
): row is NonNullable<Row> & {
	content: FilePendingUpdateContent;
} {
	return row?.content !== undefined;
}

/**
 * The bytes the draft's author reads: a new stored file, the draft text, or a whole-file replacement.
 *
 * Undefined when the draft does not change the content, like a move-only draft. Then the saved size
 * applies. Also undefined for a new file that is still preparing.
 */
export function files_pending_update_content_size(
	update:
		| Pick<app_convex_Doc<"files_pending_updates">, "content" | "size" | "pendingReplacement" | "createIntent">
		| null
		| undefined,
) {
	if (update?.createIntent?.kind === "stored") return update.createIntent.size;
	return files_pending_update_has_content(update) ? update.size : update?.pendingReplacement?.size;
}

/**
 * Return the proposal's base and three branch ids, or null for a structural-only doc.
 * Load branch bytes with `files_db_load_pending_update_yjs_state_bytes` or the one-page queries.
 */
export function files_pending_update_content_of(pendingUpdate: FilePendingUpdateFieldsForContent) {
	return pendingUpdate.content ?? null;
}

/**
 * Whether the pending update doc owns pending chunk docs: a content proposal, or a whole-file
 * copy of a text file (its staged text is chunked too). A move-only doc and a copy of a stored
 * file have none, so their file's committed chunks stay the ones to read and search.
 */
export function files_pending_update_has_pending_chunks(
	pendingUpdate: Pick<app_convex_Doc<"files_pending_updates">, "content" | "pendingReplacement">,
) {
	return pendingUpdate.content !== undefined || pendingUpdate.pendingReplacement?.yjsRootKind !== undefined;
}

/**
 * The `proposalRevision` of the proposal's current pending chunk and metadata docs. Docs with
 * another value are old: readers skip them and a background drain deletes them.
 */
export function files_pending_update_index_revision(
	pendingUpdate: Pick<app_convex_Doc<"files_pending_updates">, "revision" | "indexRevision">,
) {
	return pendingUpdate.indexRevision?.proposal === pendingUpdate.revision
		? pendingUpdate.indexRevision.docs
		: pendingUpdate.revision;
}

/**
 * Restore and replacement keep readable drafts on their original base. Review must prepare
 * an old draft before Save. With collaboration off, a later Save also changes its asset.
 */
export function files_pending_update_content_is_stale(
	row: FilePendingUpdateFieldsForContent,
	node: Pick<app_convex_Doc<"files_nodes">, "assetId" | "pendingContentVersion">,
) {
	const base = row.content?.base;
	return (
		base !== undefined &&
		base.kind !== "new" &&
		(base.pendingContentVersion !== node.pendingContentVersion ||
			(base.kind === "asset" && base.assetId !== node.assetId))
	);
}

// #region file name normalization
const FILES_NORMALIZED_DOTTED_NAME_REGEX = /^(?!.*[._-]{2})[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const FILES_DIACRITIC_MARKS_REGEX = /\p{Mark}/gu;
const FILES_UNSUPPORTED_NAME_PART_CHARACTERS_REGEX = /[^a-z0-9_-]+/g;
const FILES_UNSUPPORTED_DOTTED_NAME_CHARACTERS_REGEX = /[^a-z0-9._-]+/g;
const FILES_REPEATED_DASH_REGEX = /-+/g;
const FILES_REPEATED_UNDERSCORE_REGEX = /_+/g;
const FILES_MIXED_SEPARATOR_SEQUENCE_REGEX = /[._-]{2,}/g;
const FILES_EDGE_SEPARATOR_REGEX = /^[._-]+|[._-]+$/g;
const FILES_PATH_SEPARATOR_REGEX = /[\\/]+/g;
const FILES_TRAILING_DOTS_REGEX = /\.+$/g;
const FILES_NAME_INPUT_ALPHANUMERIC_REGEX = /^[a-z0-9]$/;
const FILES_FILE_NAME_INPUT_SEPARATOR_REGEX = /^[/._-]$/;
const FILES_FOLDER_NAME_INPUT_SEPARATOR_REGEX = /^[/._-]$/;
// Keep special Markdown file basenames in their conventional case after the general lowercase normalization.
type files_SpecialFileBaseName = files_SpecialFileName extends `${infer BaseName}.${string}`
	? BaseName
	: files_SpecialFileName;
const FILES_SPECIAL_UPPERCASE_FILE_BASE_NAMES = new Set<string>([
	"readme",
	"agents",
	"skill",
] satisfies Lowercase<files_SpecialFileBaseName>[]);

/**
 * Limits for a new or renamed node. A normalized name is ASCII, so 255 characters are 255 bytes and
 * the name survives an export to disk. Each node, draft and index doc stores its full path, and some
 * stored cursors keep a few copies of it, so the path limit keeps those docs small. A full-size text
 * file has about 750 plain text chunks, each with the path, and some writes patch them all in one
 * transaction. 1,024 keeps those writes well under the 16 MiB read limit.
 */
export const files_NAME_MAX_LENGTH = 255;
export const files_PATH_MAX_LENGTH = 1024;
/**
 * The path cap before it was lowered to 1,024. Older paths can be this long, so a request may still name
 * one to replace it.
 */
export const files_STORED_PATH_MAX_LENGTH = 4096;

/**
 * Refuse a name or a path over the limits. Pass only the names and the path a write sets: an old
 * node may keep a longer name, so lookups and unchanged names are never checked.
 * Pass `oldPathLength` when a node moves or is renamed. A path over the limit is then refused only when
 * it gets longer, so an older long path can always get shorter. The refusal names the item.
 */
export function files_check_name_and_path_length(args: { names?: string[]; path?: string; oldPathLength?: number }) {
	if (args.names?.some((name) => name.length > files_NAME_MAX_LENGTH)) {
		return Result({
			_nay: { name: "name_too_long", message: `Names can have at most ${files_NAME_MAX_LENGTH} characters.` },
		});
	}
	if (
		args.path !== undefined &&
		args.path.length > files_PATH_MAX_LENGTH &&
		(args.oldPathLength === undefined || args.path.length > args.oldPathLength)
	) {
		if (args.oldPathLength !== undefined) {
			const name = args.path.slice(args.path.lastIndexOf("/") + 1);
			return Result({
				_nay: {
					name: "path_too_long",
					message: `…/${name} would have a path of ${args.path.length.toLocaleString("en-US")} characters. Paths can have at most ${files_PATH_MAX_LENGTH.toLocaleString("en-US")} characters. Shorten a folder name or move it higher.`,
				},
			});
		}
		return Result({
			_nay: {
				name: "path_too_long",
				message: `Paths can have at most ${files_PATH_MAX_LENGTH.toLocaleString("en-US")} characters.`,
			},
		});
	}
	return Result({ _yay: null });
}

/**
 * Refuse a request path over 4,096 characters before any lookup, so the work for each path stays bounded.
 * It gets the same answer as a new path over the current cap. Paths had no cap before the 4,096 one, so an
 * older stored path can be longer. A request cannot name such a path.
 */
export function files_check_request_path_length(path: string) {
	if (path.length > files_STORED_PATH_MAX_LENGTH) return files_check_name_and_path_length({ path });
	return Result({ _yay: null });
}

/**
 * Folder limits for one create call. Each folder on a path costs database reads, and each new
 * folder costs about 17 index reads, so these keep one call well under the 4,096 index reads a
 * mutation may do. The app folder import, volumes, and Move parents stay within the new folder limit.
 */
export const files_NEW_FOLDER_DEPTH_MAX = 32;
export const files_REQUEST_FOLDER_PREFIXES_MAX = 64;

/**
 * Refuse a call whose paths name too many distinct folders. It reads only the strings, so callers run
 * it before any database read. Pass paths relative to the parent the call starts from, since it walks
 * every folder on them. Doors that take absolute paths count with `files_check_request_folder_count`.
 */
export function files_check_request_folder_prefixes(paths: string[]) {
	const prefixes = new Set<string>();
	for (const path of paths) {
		let prefix = "";
		for (const segment of path_extract_segments_from(path).slice(0, -1)) {
			prefix += `/${segment}`;
			prefixes.add(prefix);
			// Stop early, so a huge request does not build a huge set.
			const folderCount = files_check_request_folder_count(prefixes.size);
			if (folderCount._nay) return folderCount;
		}
	}
	return Result({ _yay: null });
}

/**
 * Refuse a call that names too many distinct folders: the new ones plus the existing parents it found.
 */
export function files_check_request_folder_count(count: number) {
	if (count > files_REQUEST_FOLDER_PREFIXES_MAX) {
		return Result({
			_nay: {
				name: "too_many_folders",
				message: `This request uses too many folders (limit ${files_REQUEST_FOLDER_PREFIXES_MAX}). Send fewer files per request.`,
			},
		});
	}
	return Result({ _yay: null });
}

/**
 * Refuse a path that adds too many new folders. Count only the missing folders, so a file can still go
 * into an existing deeper folder.
 */
export function files_check_new_folder_count(count: number) {
	if (count > files_NEW_FOLDER_DEPTH_MAX) {
		return Result({
			_nay: {
				name: "too_many_folders",
				message: `This path creates too many new folders (limit ${files_NEW_FOLDER_DEPTH_MAX}).`,
			},
		});
	}
	return Result({ _yay: null });
}

export function files_normalize_name_input(args: {
	kind: app_convex_Doc<"files_nodes">["kind"];
	previousText: string;
	insertedText: string;
	nextText: string;
}) {
	// Normalize the inserted fragment before checking adjacency so pasted text,
	// IME output, and direct keystrokes go through the same draft rules.
	const normalizedInsertedText = args.insertedText
		.normalize("NFKD")
		.replace(FILES_DIACRITIC_MARKS_REGEX, "")
		.toLowerCase();

	// Track the characters around the edit so we can block separator sequences
	// without needing to normalize the full input value on every keystroke.
	let previousCharacter = args.previousText.at(-1) ?? "";
	const nextCharacter = args.nextText.at(0) ?? "";
	let normalizedText = "";

	for (const character of normalizedInsertedText) {
		// Convert each incoming character to the live draft alphabet for the node kind.
		const normalizedCharacter = files_normalize_name_input_character(args.kind, character);
		if (files_is_name_input_separator(args.kind, normalizedCharacter)) {
			// A leading dot stays in the draft so `.agents` and `.system` can be typed one letter at a time.
			const isLeadingDot = normalizedCharacter === "." && (!previousCharacter || previousCharacter === "/");
			if (!isLeadingDot && (!previousCharacter || files_is_name_input_separator(args.kind, previousCharacter))) {
				continue;
			}
		}

		// Keep accepted characters in order and update adjacency state for the next one.
		normalizedText += normalizedCharacter;
		previousCharacter = normalizedCharacter;
	}

	if (
		normalizedText &&
		files_is_name_input_separator(args.kind, normalizedText.at(-1) ?? "") &&
		files_is_name_input_separator(args.kind, nextCharacter)
	) {
		// Avoid creating a separator pair across the insertion boundary.
		normalizedText = normalizedText.slice(0, -1);
	}

	return normalizedText;
}

export function files_normalize_name(kind: app_convex_Doc<"files_nodes">["kind"], name: string) {
	if (name.includes("..")) {
		// Reject double dots because their basename/extension intent is ambiguous.
		return files_invalid_name_result(kind);
	}

	if (kind === "folder") {
		// Keep the leading dot of the special `.agents` and `.system` folders.
		const specialName = name.trim().toLowerCase();
		if (specialName === ".agents" || specialName === ".system") {
			return Result({ _yay: specialName });
		}
		// Keep already-canonical folder names on a cheap fast path; pasted path-like names take the slower cleanup route.
		if (FILES_NORMALIZED_DOTTED_NAME_REGEX.test(name)) {
			return Result({ _yay: name });
		}

		// Treat dots as regular internal separators for folders, but keep path separators as cleanup input.
		const normalizedName = name
			.normalize("NFKD")
			.replace(FILES_DIACRITIC_MARKS_REGEX, "")
			.toLowerCase()
			.replace(FILES_UNSUPPORTED_DOTTED_NAME_CHARACTERS_REGEX, "-")
			.replace(FILES_REPEATED_DASH_REGEX, "-")
			.replace(FILES_REPEATED_UNDERSCORE_REGEX, "_")
			.replace(FILES_MIXED_SEPARATOR_SEQUENCE_REGEX, "-")
			.replace(FILES_EDGE_SEPARATOR_REGEX, "");

		return Result({ _yay: normalizedName || "untitled" });
	}

	return files_normalize_markdown_name(name);
}

export function files_normalize_markdown_name(name: string) {
	if (name.includes("..")) {
		// Reject double dots because their basename/extension intent is ambiguous.
		return files_invalid_name_result("file");
	}

	const trimmedName = name.trim();
	if (trimmedName === ".") {
		return files_invalid_name_result("file");
	}

	if (trimmedName.endsWith(".")) {
		// Treat a trailing dot as a missing Markdown extension.
		const fileNameParts = files_normalize_file_name_parts({
			fileName: trimmedName.replace(FILES_TRAILING_DOTS_REGEX, ""),
			pathSeparators: "dash",
			fallbackBaseName: "untitled",
		});

		if (!fileNameParts.baseName) {
			return files_invalid_name_result("file");
		}

		return Result({ _yay: files_normalize_special_file_name(`${fileNameParts.baseName}.md`) });
	}

	const fileNameParts = files_normalize_file_name_parts({
		fileName: name,
		pathSeparators: "dash",
		fallbackBaseName: "untitled",
	});
	if (fileNameParts.extension && fileNameParts.extension !== "md") {
		return files_invalid_name_result("file");
	}

	return Result({ _yay: files_normalize_special_file_name(`${fileNameParts.baseName}.md`) });
}

/**
 * File name normalizer for renames and for files the agent creates: clean the characters but
 * keep the typed extension, except bare README becomes README.md. Renames never change the
 * stored content type.
 */
export function files_normalize_file_rename_name(name: string) {
	if (name.includes("..")) {
		// Reject double dots because their basename/extension intent is ambiguous.
		return files_invalid_name_result("file");
	}

	const trimmedName = name.trim();
	if (trimmedName === ".") {
		return files_invalid_name_result("file");
	}

	const fileNameParts = files_normalize_file_name_parts({
		fileName: trimmedName.replace(FILES_TRAILING_DOTS_REGEX, ""),
		pathSeparators: "dash",
		fallbackBaseName: "untitled",
	});
	return Result({
		_yay: files_normalize_special_file_name(
			fileNameParts.extension ? `${fileNameParts.baseName}.${fileNameParts.extension}` : fileNameParts.baseName,
		),
	});
}

// Normalize browser File.name for an app node while preserving non-Markdown extensions.
export function files_normalize_upload_file_name(fileName: string) {
	const fileNameParts = files_normalize_file_name_parts({
		fileName,
		pathSeparators: "leaf",
		fallbackBaseName: "upload",
	});
	return files_normalize_special_file_name(
		fileNameParts.extension ? `${fileNameParts.baseName}.${fileNameParts.extension}` : fileNameParts.baseName,
	);
}

/**
 * Normalize the raw name of a browser download for a node in `/.system/downloads/`. A web page
 * picks this name, so it must not create a README, AGENTS, or SKILL file that the agent would
 * read as instructions. Those names get `-download` after the base name, for example
 * `agents-download.md`.
 */
export function files_normalize_browser_download_name(rawName: string) {
	const name = files_normalize_upload_file_name(rawName);
	const extensionSeparatorIndex = name.lastIndexOf(".");
	const baseName = (extensionSeparatorIndex === -1 ? name : name.slice(0, extensionSeparatorIndex)).toLowerCase();
	if (!FILES_SPECIAL_UPPERCASE_FILE_BASE_NAMES.has(baseName)) {
		return name;
	}

	const extension = extensionSeparatorIndex === -1 ? "" : name.slice(extensionSeparatorIndex);
	return `${baseName}-download${extension}`;
}

/**
 * Apply conventional spelling and the bare README extension. Other names keep strict validation.
 */
export function files_normalize_special_node_path(kind: "file" | "folder", path: string) {
	// Keep empty segments and escaped slashes so this never repairs an invalid path.
	const segments = path.split(/(?<!\\)\//);
	return segments
		.map((segment, index) =>
			kind === "file" && index === segments.length - 1
				? files_normalize_special_file_name(segment)
				: segment.toLowerCase() === ".agents" || segment.toLowerCase() === ".system"
					? segment.toLowerCase()
					: segment,
		)
		.join("/");
}

function files_normalize_file_name_parts(args: {
	fileName: string;
	pathSeparators: "dash" | "leaf";
	fallbackBaseName: string;
}) {
	const name =
		args.pathSeparators === "leaf"
			? (args.fileName.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? args.fallbackBaseName)
			: args.fileName;
	const normalizedName = name
		.normalize("NFKD")
		.replace(FILES_DIACRITIC_MARKS_REGEX, "")
		.toLowerCase()
		.trim()
		.replace(FILES_PATH_SEPARATOR_REGEX, args.pathSeparators === "dash" ? "-" : "/");
	const parts = normalizedName.split(".").map(files_normalize_file_name_part);

	if (parts.length === 0) {
		return { baseName: args.fallbackBaseName, extension: null };
	}
	if (parts.length === 1) {
		return { baseName: parts[0] || args.fallbackBaseName, extension: null };
	}

	const extension = parts.at(-1) || null;
	const baseName = parts.slice(0, -1).filter(Boolean).join(".") || args.fallbackBaseName;
	if (!extension) {
		return { baseName, extension: null };
	}

	return {
		baseName,
		extension,
	};
}

function files_normalize_file_name_part(part: string) {
	return part
		.replace(FILES_UNSUPPORTED_NAME_PART_CHARACTERS_REGEX, "-")
		.replace(FILES_REPEATED_DASH_REGEX, "-")
		.replace(FILES_REPEATED_UNDERSCORE_REGEX, "_")
		.replace(FILES_MIXED_SEPARATOR_SEQUENCE_REGEX, "-")
		.replace(FILES_EDGE_SEPARATOR_REGEX, "");
}

export function files_get_normalized_node_path_segments(args: {
	kind: app_convex_Doc<"files_nodes">["kind"] | null;
	nameOrPath: string;
	/**
	 * How a file leaf's extension is handled. The default keeps the Markdown-only UI rule for
	 * the sidebar's "New Markdown file" flow. With "keep_extension", renames
	 * and agent-created files keep the typed extension, except bare README becomes README.md.
	 * Renames never change the stored content type. Folder segments ignore this.
	 */
	fileNamePolicy?: "markdown" | "keep_extension";
}) {
	if (!args.kind) {
		return null;
	}

	const trimmedNameOrPath = args.nameOrPath.trim();
	if (!trimmedNameOrPath) {
		return null;
	}

	const pathSegments = path_extract_segments_from(trimmedNameOrPath);
	if (pathSegments.length === 0) {
		return null;
	}

	const normalizedPathSegments: string[] = [];
	for (const [index, pathSegment] of pathSegments.entries()) {
		const isLeaf = index === pathSegments.length - 1;
		const pathSegmentKind = isLeaf ? args.kind : "folder";
		const normalizedName =
			pathSegmentKind === "file" && args.fileNamePolicy === "keep_extension"
				? files_normalize_file_rename_name(pathSegment)
				: files_normalize_name(pathSegmentKind, pathSegment);
		if (normalizedName._nay) {
			return { validationMessage: normalizedName._nay.message };
		}

		normalizedPathSegments.push(normalizedName._yay);
	}

	return { normalizedPathSegments };
}

function files_invalid_name_result(kind: app_convex_Doc<"files_nodes">["kind"]) {
	// Keep the visible message kind-specific while preserving the shared Result shape.
	return Result({
		_nay: {
			name: "nay",
			message: kind === "folder" ? "Invalid folder name" : "Invalid file name",
		},
	});
}

function files_normalize_name_input_character(kind: app_convex_Doc<"files_nodes">["kind"], character: string) {
	if (FILES_NAME_INPUT_ALPHANUMERIC_REGEX.test(character)) {
		// Accept lowercase ASCII letters and digits as valid draft characters.
		return character;
	}

	if (character === "/" || character === "\\") {
		// Keep path separators in create/rename drafts so the submit path can create missing folders.
		return "/";
	}

	if (character === ".") {
		// Allow dots as ordinary filename and folder-name separators.
		return character;
	}

	if (character === "-" || character === "_") {
		// Keep supported separators and let the caller handle adjacency rules.
		return character;
	}

	// Unsupported characters become dashes so live typing can recover when possible.
	return "-";
}

function files_is_name_input_separator(kind: app_convex_Doc<"files_nodes">["kind"], character: string) {
	// Treat dots as regular separators for both files and folders.
	return kind === "file"
		? FILES_FILE_NAME_INPUT_SEPARATOR_REGEX.test(character)
		: FILES_FOLDER_NAME_INPUT_SEPARATOR_REGEX.test(character);
}

function files_normalize_special_file_name(name: string) {
	const extensionSeparatorIndex = name.lastIndexOf(".");
	const baseName = (extensionSeparatorIndex === -1 ? name : name.slice(0, extensionSeparatorIndex)).toLowerCase();
	// Give bare README the .md extension at new file destinations.
	if (baseName === "readme" && extensionSeparatorIndex === -1) return "README.md";
	if (!FILES_SPECIAL_UPPERCASE_FILE_BASE_NAMES.has(baseName)) {
		return name;
	}

	// Preserve the normalized extension and uppercase only the special basename.
	const extension = extensionSeparatorIndex === -1 ? "" : name.slice(extensionSeparatorIndex).toLowerCase();
	return `${baseName.toUpperCase()}${extension}`;
}
// #endregion file name normalization

/**
 * Convert a Uint8Array to an ArrayBuffer.
 */
export function files_u8_to_array_buffer(u8: Uint8Array) {
	// Zero-copy if view covers entire buffer
	if (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength) {
		return u8.buffer as ArrayBuffer;
	}
	// Copy only if partial view (handles both cases safely)
	return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
}

/**
 * Compare two Uint8Arrays for byte-level equality.
 */
export function files_u8_equals(a: Uint8Array, b: Uint8Array) {
	if (a.byteLength !== b.byteLength) return false;
	for (let i = 0; i < a.byteLength; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

const files_yjs_encoded_empty_diff_update = new Uint8Array([0, 0]);

/**
 * Returns whether a Yjs diff update encodes no content changes.
 *
 * Yjs may encode an empty diff as either an empty update (`byteLength === 0`)
 * or the canonical 2-byte marker `[0, 0]`.
 *
 * @param diffUpdate - Diff update bytes produced by Yjs.
 *
 * @returns `true` when the update does not contain operations.
 */
export function files_yjs_doc_is_diff_update_empty(diffUpdate: Uint8Array) {
	return diffUpdate.byteLength === 0 || files_u8_equals(diffUpdate, files_yjs_encoded_empty_diff_update);
}

export const files_tiptap_empty_doc_json = ((/* iife */) => {
	function value(): TiptapJSONContent {
		return { type: "doc", content: [{ type: "paragraph" }] };
	}

	let cache: ReturnType<typeof value>;

	return function files_tiptap_empty_doc_json() {
		return (cache ??= value());
	};
})();
